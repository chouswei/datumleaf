import net from 'node:net';

/**
 * How the client reaches MemNet: the MemNet product gateway over TCP (docs/BACKEND-MEMNET.md section 3). The gateway
 * forwards a MemNet command's `args` and `stdin`, refuses `serve` and `admin`, and checks one bearer credential per
 * product. TCP only: `memnet serve --ipc` was removed in MemNet 0.22.0.
 *
 * Framing (to confirm against MemNet's docs/operations/product-gateway-contract.md at the pinned version; it is kept
 * to `encodeRequest` and `decodeReply` so a change is one place): one JSON object per line each way, over one
 * persistent connection. Request `{"id", "auth": "Bearer <credential>", "args": [...], "stdin": "..."}`; reply
 * `{"id", "exit", "stdout", "stderr"}`, or `{"id", "error"}` when the gateway refused the request itself.
 *
 * The credential comes from an environment variable and is never logged: no error, message or `toString` here
 * contains it.
 */

export interface GatewayReply {
  /** the MemNet command's exit code; 0 is success */
  exit: number;
  stdout: string;
  stderr: string;
}

/** Anything that can run one MemNet command. The TCP gateway in production; tests may use a fake. */
export interface MemnetTransport {
  call(args: string[], stdin?: string): Promise<GatewayReply>;
  close(): Promise<void>;
}

export class GatewayError extends Error {
  constructor(readonly code: 'unreachable' | 'refused' | 'timeout' | 'protocol' | 'closed', message: string) {
    super(message);
  }
}

export interface TcpGatewayOptions {
  host: string;
  port: number;
  /** the product credential itself (read it with `credentialFromEnv`) */
  credential: string;
  timeoutMs?: number;
}

/** Read the product credential from `envName`. Throws, naming the variable but never a value, when it is unset. */
export function credentialFromEnv(envName: string, env: NodeJS.ProcessEnv = process.env): string {
  const v = env[envName];
  if (!v || !v.trim()) throw new GatewayError('refused', `the MemNet product credential is not set: put it in the ${envName} environment variable`);
  return v.trim();
}

export function encodeRequest(id: number, credential: string, args: string[], stdin?: string): string {
  return JSON.stringify({ id, auth: `Bearer ${credential}`, args, ...(stdin === undefined ? {} : { stdin }) }) + '\n';
}

export function decodeReply(line: string): { id: number } & ({ reply: GatewayReply } | { error: string }) {
  let o: any;
  try {
    o = JSON.parse(line);
  } catch {
    throw new GatewayError('protocol', 'the MemNet gateway sent a line that is not JSON');
  }
  if (!o || typeof o !== 'object' || !Number.isInteger(o.id)) throw new GatewayError('protocol', 'the MemNet gateway sent a reply without an id');
  if (typeof o.error === 'string') return { id: o.id, error: o.error };
  if (!Number.isInteger(o.exit) || typeof o.stdout !== 'string' || typeof o.stderr !== 'string') {
    throw new GatewayError('protocol', 'the MemNet gateway sent a reply without exit, stdout and stderr');
  }
  return { id: o.id, reply: { exit: o.exit, stdout: o.stdout, stderr: o.stderr } };
}

interface Pending {
  resolve: (r: GatewayReply) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/** One persistent TCP connection to the product gateway, opened on first use and reopened after it drops. */
export class TcpGatewayTransport implements MemnetTransport {
  private socket: net.Socket | undefined;
  private connecting: Promise<net.Socket> | undefined;
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private closed = false;
  private readonly host: string;
  private readonly port: number;
  private readonly timeoutMs: number;
  // Kept out of enumerable properties so a logged or inspected transport never shows it.
  readonly #credential: string;

  constructor(opts: TcpGatewayOptions) {
    if (!opts.credential) throw new GatewayError('refused', 'the MemNet product credential is empty');
    this.host = opts.host;
    this.port = opts.port;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.#credential = opts.credential;
  }

  toString(): string {
    return `TcpGatewayTransport(${this.host}:${this.port})`;
  }

  /** Strip the credential from any text before it goes into an error. */
  private redact(text: string): string {
    return text.split(this.#credential).join('[credential]');
  }

  private failAll(err: Error) {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  private connect(): Promise<net.Socket> {
    if (this.socket && !this.socket.destroyed) return Promise.resolve(this.socket);
    if (this.connecting) return this.connecting;
    this.connecting = new Promise<net.Socket>((resolve, reject) => {
      const s = net.createConnection({ host: this.host, port: this.port });
      s.setEncoding('utf8');
      s.setNoDelay(true);
      const onError = (e: Error) => {
        this.connecting = undefined;
        reject(new GatewayError('unreachable', `cannot reach the MemNet gateway at ${this.host}:${this.port}: ${this.redact(e.message)}`));
      };
      s.once('error', onError);
      s.once('connect', () => {
        s.off('error', onError);
        this.socket = s;
        this.connecting = undefined;
        this.buffer = '';
        s.on('data', (chunk: string) => this.onData(chunk));
        s.on('error', () => undefined); // reported through 'close'
        s.on('close', () => {
          if (this.socket === s) this.socket = undefined;
          this.failAll(new GatewayError('unreachable', `the connection to the MemNet gateway at ${this.host}:${this.port} closed`));
        });
        resolve(s);
      });
    });
    return this.connecting;
  }

  private onData(chunk: string) {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = decodeReply(line);
      } catch (e) {
        this.failAll(e as Error);
        this.socket?.destroy();
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) continue;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if ('error' in msg) p.reject(new GatewayError('refused', `the MemNet gateway refused the request: ${this.redact(msg.error)}`));
      else p.resolve(msg.reply);
    }
  }

  async call(args: string[], stdin?: string): Promise<GatewayReply> {
    if (this.closed) throw new GatewayError('closed', 'the MemNet transport is closed');
    const s = await this.connect();
    const id = this.nextId++;
    return new Promise<GatewayReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new GatewayError('timeout', `the MemNet gateway did not answer \`${args[0] ?? ''}\` within ${this.timeoutMs} ms`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      s.write(encodeRequest(id, this.#credential, args, stdin));
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.failAll(new GatewayError('closed', 'the MemNet transport is closed'));
    const s = this.socket;
    this.socket = undefined;
    if (s && !s.destroyed) await new Promise<void>((r) => s.end(r));
  }
}

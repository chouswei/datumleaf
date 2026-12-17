import http from 'node:http';

/**
 * How the client reaches MemNet: the shared MemNet front desk (the product gateway, `memnet-mcp --transport gateway`),
 * over HTTP. One `POST <path>` (default `/gateway`) per MemNet command, `Content-Type: application/json` and
 * `Authorization: Bearer <product credential>`, body `{"args": [...], "stdin": "..."}`. The desk forwards only `args` and
 * `stdin` to the MemNet service that owns the session, and refuses `serve` and `admin`. Reply body (always JSON, whatever
 * the status): `{"exit_code", "stdout", "stderr"}`. The HTTP status is a hint: a MemNet engine error stays 200 with its
 * own `exit_code`; the desk's own refusals are 400, 401, 403, 404, 409, 413 and 502, with `exit_code` 2 and a
 * `gateway_...` code line on stderr. Contract: the product gateway contract in MemNet's docs (the front desk).
 * `statusError` below sorts them: 400, 401, 403, 409 and 413 are `refused`; 502 (the service behind the desk is down) is
 * `unreachable`; 404 (`gateway_bad_request`, a method or path that is not `POST <path>`) means `gateway.path` is wrong
 * in our config, not that the desk refused the command, so it is `protocol`, like any other unexpected status.
 *
 * The wire shape is kept to `encodeRequest` and `decodeReply` so a change is one place.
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

/** Anything that can run one MemNet command. The HTTP front desk in production; tests may use a fake. */
export interface MemnetTransport {
  call(args: string[], stdin?: string): Promise<GatewayReply>;
  close(): Promise<void>;
}

export class GatewayError extends Error {
  constructor(readonly code: 'unreachable' | 'refused' | 'timeout' | 'protocol' | 'closed', message: string) {
    super(message);
  }
}

export const DEFAULT_GATEWAY_PATH = '/gateway';

export interface HttpGatewayOptions {
  host: string;
  port: number;
  /** the desk's route; `/gateway` unless the desk is configured otherwise */
  path?: string;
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

/** The JSON body of one POST: `args`, and `stdin` when there is some. The credential goes in the header, not here. */
export function encodeRequest(args: string[], stdin?: string): string {
  return JSON.stringify({ args, ...(stdin === undefined ? {} : { stdin }) });
}

/** The `gateway_...` code the desk put on stderr of a refusal, if any. */
function gatewayCode(stderr: string): string | undefined {
  return /\bgateway_[a-z_]+/.exec(stderr)?.[0];
}

/** Parse the body of a 200 reply. */
export function decodeReply(body: string): GatewayReply {
  let o: any;
  try {
    o = JSON.parse(body);
  } catch {
    throw new GatewayError('protocol', 'the MemNet gateway sent a body that is not JSON');
  }
  if (!o || typeof o !== 'object' || !Number.isInteger(o.exit_code) || typeof o.stdout !== 'string' || typeof o.stderr !== 'string') {
    throw new GatewayError('protocol', 'the MemNet gateway sent a reply without exit_code, stdout and stderr');
  }
  return { exit: o.exit_code, stdout: o.stdout, stderr: o.stderr };
}

/**
 * Map a non-200 status to a GatewayError. 400, 401, 403, 409 and 413 are the desk refusing this request (`refused`: bad
 * request, credential, session or command, version pin, size). 502 is the MemNet service behind the desk being down
 * (`unreachable`). Anything else (404 wrong path, other 5xx, a proxy page) is `protocol`. The message carries the status
 * and the desk's `gateway_...` code, never the body.
 */
export function statusError(status: number, body: string): GatewayError {
  let code: string | undefined;
  try {
    const o = JSON.parse(body);
    if (o && typeof o.stderr === 'string') code = gatewayCode(o.stderr);
  } catch {
    // not the desk's envelope: say only the status
  }
  const what = `HTTP ${status}${code ? ` ${code}` : ''}`;
  if (status === 502) return new GatewayError('unreachable', `the MemNet front desk could not reach its MemNet service (${what})`);
  if ([400, 401, 403, 409, 413].includes(status)) return new GatewayError('refused', `the MemNet gateway refused the request (${what})`);
  return new GatewayError('protocol', `the MemNet gateway answered with an unexpected status (${what})`);
}

/** The MemNet front desk over HTTP: one POST per command. */
export class HttpGatewayTransport implements MemnetTransport {
  private closed = false;
  private readonly host: string;
  private readonly port: number;
  private readonly path: string;
  private readonly timeoutMs: number;
  private readonly agent = new http.Agent({ keepAlive: true });
  private readonly inflight = new Set<http.ClientRequest>();
  // Kept out of enumerable properties so a logged or inspected transport never shows it.
  readonly #credential: string;

  constructor(opts: HttpGatewayOptions) {
    if (!opts.credential) throw new GatewayError('refused', 'the MemNet product credential is empty');
    this.host = opts.host;
    this.port = opts.port;
    this.path = opts.path ?? DEFAULT_GATEWAY_PATH;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.#credential = opts.credential;
  }

  toString(): string {
    return `HttpGatewayTransport(${this.host}:${this.port}${this.path})`;
  }

  /** Strip the credential from any text before it goes into an error. */
  private redact(text: string): string {
    return text.split(this.#credential).join('[credential]');
  }

  call(args: string[], stdin?: string): Promise<GatewayReply> {
    if (this.closed) return Promise.reject(new GatewayError('closed', 'the MemNet transport is closed'));
    const payload = Buffer.from(encodeRequest(args, stdin), 'utf8');
    return new Promise<GatewayReply>((resolve, reject) => {
      let done = false;
      const finish = (f: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.inflight.delete(req);
        f();
      };
      const req = http.request(
        {
          host: this.host,
          port: this.port,
          path: this.path,
          method: 'POST',
          agent: this.agent,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': payload.length,
            Authorization: `Bearer ${this.#credential}`,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('error', (e) => finish(() => reject(new GatewayError('unreachable', `the MemNet gateway connection failed: ${this.redact(e.message)}`))));
          res.on('end', () => finish(() => {
            const body = Buffer.concat(chunks).toString('utf8');
            if (res.statusCode !== 200) return reject(statusError(res.statusCode ?? 0, body));
            try {
              resolve(decodeReply(body));
            } catch (e) {
              reject(e);
            }
          }));
        },
      );
      const timer = setTimeout(() => {
        finish(() => reject(new GatewayError('timeout', `the MemNet gateway did not answer \`${args[0] ?? ''}\` within ${this.timeoutMs} ms`)));
        req.destroy();
      }, this.timeoutMs);
      this.inflight.add(req);
      req.on('error', (e) => finish(() => {
        reject(this.closed
          ? new GatewayError('closed', 'the MemNet transport is closed')
          : new GatewayError('unreachable', `cannot reach the MemNet gateway at ${this.host}:${this.port}: ${this.redact(e.message)}`));
      }));
      req.end(payload);
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const r of this.inflight) r.destroy();
    this.agent.destroy();
  }
}

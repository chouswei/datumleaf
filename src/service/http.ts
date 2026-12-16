// Hosted MCP over HTTP (#21). createHostedHandler serves one stateless streamable-HTTP MCP endpoint (POST /mcp, a fresh
// McpServer and transport per request) with the 9 read tools and the hosted write tools (prepare_write, submit_write),
// never the local write tools; GET /healthz answers from a health callback. startHosted wires the stores: SQLite as the
// primary, a GitStore on the snapshot checkout as the read-only fallback, both under a DegradedStore that a timer checks;
// with MemNet on, a Mirror to MemNet that each commit reloads and that catches up when MemNet comes back. No credential
// is read here except through the MemNet config's own environment variable, and none is stored or printed.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { GitStore, PACKAGE_ROOT, type StorePort } from '../core/index.js';
import { MemnetClient } from '../memnet/client.js';
import { loadMemnetConfig } from '../memnet/config.js';
import { memnetHealth } from '../memnet/health.js';
import { MemnetMirrorTarget } from '../memnet/mirror-target.js';
import { HttpGatewayTransport, credentialFromEnv } from '../memnet/transport.js';
import { registerReadTools } from '../server/tools.js';
import type { Json } from '../server/view.js';
import { SqliteStore } from '../sqlite/store.js';
import { hostedConfigFromEnv, type HostedConfig } from './config.js';
import { DegradedStore, type CheckResult } from './degraded.js';
import { registerHostedWriteTools } from './hosted-tools.js';
import { Mirror } from './mirror.js';
import { hostedCtx, type HostedCtx } from './prepare.js';

export interface HostedHandlerOptions {
  /** the data root: config/ and vocab/ come from here */
  root: string;
  store: StorePort;
  hosted: HostedCtx;
  maxBodyBytes: number;
  health: () => Promise<Json>;
}

const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).version as string;
  } catch {
    return '0.0.0';
  }
})();

const INSTRUCTIONS =
  'Datumleaf (hosted): cited electronic part specifications with evidence states (extracted, checked, verified) and a disputed overlay. States are evidence levels, not guarantees; the manufacturer datasheet governs. Never returns distributor data; follow the `related` block to pcbparts. Writes are two steps: prepare_write returns the exact text to sign, you sign it with your own enrolled key, and submit_write sends the signature. The service never holds your key. A reply marked degraded is true as of the audit seq it names, and writes are refused until the store is back.';

class BodyTooLarge extends Error {}

function sendJson(res: http.ServerResponse, status: number, body: Json, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...headers });
  res.end(text);
}

const jsonRpcError = (code: number, message: string): Json => ({ jsonrpc: '2.0', error: { code, message }, id: null });

const tooLarge = (res: http.ServerResponse) => sendJson(res, 413, { ok: false, error: 'request_too_large', retryable: false }, { connection: 'close' });

/** Read the whole body, refusing it as soon as it passes `limit` bytes. */
function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const onData = (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        chunks.length = 0;
        req.off('data', onData);
        req.resume(); // drain the rest without keeping it
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.once('end', () => {
      if (!done) {
        done = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.once('error', (e) => {
      if (!done) {
        done = true;
        reject(e);
      }
    });
  });
}

async function handleMcpPost(o: HostedHandlerOptions, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const declared = req.headers['content-length'];
  if (declared !== undefined && Number(declared) > o.maxBodyBytes) {
    tooLarge(res);
    req.resume();
    return;
  }
  let raw: Buffer;
  try {
    raw = await readBody(req, o.maxBodyBytes);
  } catch (e) {
    if (e instanceof BodyTooLarge) tooLarge(res);
    else sendJson(res, 400, jsonRpcError(-32700, 'Parse error: the request body could not be read'));
    return;
  }
  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    sendJson(res, 400, jsonRpcError(-32700, 'Parse error: the request body is not JSON'));
    return;
  }

  const server = new McpServer({ name: 'datumleaf', version: VERSION }, { instructions: INSTRUCTIONS });
  registerReadTools(server, { root: o.root, store: o.store });
  registerHostedWriteTools(server, o.hosted);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    void transport.close().catch(() => undefined);
    void server.close().catch(() => undefined);
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

/** The request handler for the hosted service: POST /mcp, GET /healthz; everything else is refused with JSON. */
export function createHostedHandler(o: HostedHandlerOptions): (req: http.IncomingMessage, res: http.ServerResponse) => void {
  return (req, res) => {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      pathname = '';
    }
    const method = req.method ?? 'GET';
    const run = async () => {
      if (pathname === '/mcp') {
        if (method === 'POST') return handleMcpPost(o, req, res);
        req.resume();
        return sendJson(res, 405, jsonRpcError(-32000, 'Method not allowed: this stateless endpoint takes POST only'), { allow: 'POST' });
      }
      if (pathname === '/healthz') {
        req.resume();
        if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { allow: 'GET' });
        let body: Json;
        try {
          body = await o.health();
        } catch {
          return sendJson(res, 503, { ok: false, error: 'health_unavailable' });
        }
        return sendJson(res, 200, body);
      }
      req.resume();
      return sendJson(res, 404, { ok: false, error: 'not_found' });
    };
    run().catch(() => {
      if (!res.headersSent) sendJson(res, 500, jsonRpcError(-32603, 'Internal error'));
      else res.end();
    });
  };
}

/** The MemNet client from config/memnet.json; the credential comes from its environment variable and is never printed. */
function memnetClient(): { client: MemnetClient; close(): Promise<void> } {
  const c = loadMemnetConfig();
  const transport = new HttpGatewayTransport({
    host: c.gateway.host,
    port: c.gateway.port,
    path: c.gateway.path,
    credential: credentialFromEnv(c.gateway.credential_env),
    timeoutMs: c.gateway.timeout_ms,
  });
  const client = new MemnetClient({ transport, ttlMinutes: c.session_ttl_minutes, pageSize: c.read_page_size });
  return { client, close: () => transport.close() };
}

/** How long close() waits for requests in flight and the write queue before it cuts connections. */
const CLOSE_DRAIN_MS = 10_000;

const SEED_COMMAND = 'npx tsx src/cli/rebuild.ts --from-snapshot <dir> --db <file>';

/**
 * Refuse a database that was never seeded: SQLite would create an empty one and the service would take writes from seq 1,
 * forking the chain. The file must exist (checked before opening, so nothing is created) and hold audit events.
 */
function missingDbError(dbFile: string): Error {
  return new Error(`the SQLite database ${dbFile} does not exist; seed it first with ${SEED_COMMAND}`);
}
async function refuseUnseeded(dbFile: string, primary: SqliteStore): Promise<void> {
  const head = await primary.head();
  if (head.last_seq === 0) throw new Error(`the SQLite database ${dbFile} holds no audit events; seed it first with ${SEED_COMMAND}`);
}

/** Start the hosted service on config.bind:config.port; url carries the real port (port 0 picks a free one). */
export async function startHosted(config: HostedConfig): Promise<{ url: string; close(): Promise<void> }> {
  const root = path.resolve(config.dataDir);
  if (config.dbFile !== ':memory:' && !existsSync(config.dbFile)) throw missingDbError(config.dbFile);
  let mirror: Mirror | undefined;
  let memnet: { client: MemnetClient; close(): Promise<void> } | undefined;
  let primary: SqliteStore | undefined;
  let timer: NodeJS.Timeout | undefined;
  let store: DegradedStore;
  let hosted: HostedCtx;
  let server: http.Server;
  let stopped = false;
  let active = 0; // requests whose response has not closed
  const whenIdle: (() => void)[] = [];
  try {
    if (config.memnet) memnet = memnetClient();
    primary = SqliteStore.open(config.dbFile, memnet
      ? {
        // each commit reloads the parts it touched in MemNet; a failed reload leaves them pending for catchUp
        onCommitted: async (c) => {
          if (!mirror) return;
          const failed: string[] = [];
          for (const id of c.partIds) {
            const r = await mirror.ensureLoaded(id);
            if (!r.ok) failed.push(r.error);
          }
          if (failed.length) throw new Error(failed.join('; '));
        },
      }
      : {});
    await refuseUnseeded(config.dbFile, primary);
    const fallback = new GitStore(path.resolve(config.snapshotDir));
    if (memnet) {
      const client = memnet.client;
      mirror = new Mirror(primary, new MemnetMirrorTarget(client));
      store = new DegradedStore(primary, fallback, { mirror, memnet: () => memnetHealth(client) });
    } else {
      store = new DegradedStore(primary, fallback);
    }
    const checked = store;
    hosted = hostedCtx({ root, store });

    let last: CheckResult = await store.check();
    const runCheck = () =>
      checked.check().then((r) => {
        if (!stopped) last = r;
        return r;
      }, () => last);
    timer = setInterval(() => void runCheck(), config.checkEveryMs);
    timer.unref();

    const withMemnet = memnet !== undefined;
    const health = async (): Promise<Json> => {
      const h = await checked.health();
      const mode = h.degraded ? 'degraded' : 'normal';
      // /healthz is public: a fixed reason only, never the SQLite error text (it can name files and paths)
      const sqliteOk = mode === 'normal' && last.sqlite.ok;
      const out: Json = {
        ok: true,
        mode,
        sqlite: sqliteOk ? { ok: true } : { ok: false, error: 'sqlite_unavailable' },
        memnet: withMemnet ? { up: last.memnet?.up === true } : null,
        head: h.head,
      };
      if (h.degraded) {
        out.degraded = true;
        out.as_of = h.degraded.as_of;
      }
      return out;
    };

    const handler = createHostedHandler({ root, store, hosted, maxBodyBytes: config.maxBodyBytes, health });
    const listening = http.createServer((req, res) => {
      active++;
      res.once('close', () => {
        active--;
        if (active === 0) for (const f of whenIdle.splice(0)) f();
      });
      handler(req, res);
    });
    server = listening;
    await new Promise<void>((resolve, reject) => {
      listening.once('error', reject);
      listening.listen(config.port, config.bind, () => {
        listening.off('error', reject);
        resolve();
      });
    });
  } catch (e) {
    // setup failed before the service listened: release what was opened, then rethrow
    if (timer) clearInterval(timer);
    primary?.close();
    await memnet?.close().catch(() => undefined);
    throw e;
  }
  const db = primary;
  const { port } = server.address() as AddressInfo;
  const host = config.bind.includes(':') ? `[${config.bind}]` : config.bind;
  const url = `http://${host}:${port}`;

  const ctx = hosted;
  const noActive = () => (active === 0 ? Promise.resolve() : new Promise<void>((resolve) => whenIdle.push(resolve)));
  /** Until no request is open and the write queue has settled (a submit whose client went away still runs), or `ms` pass. */
  const drain = async (ms: number): Promise<void> => {
    let timedOut = false;
    let t: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => {
      t = setTimeout(() => { timedOut = true; resolve(); }, ms);
      t.unref();
    });
    try {
      for (;;) {
        const tail = ctx.queue;
        await Promise.race([Promise.all([noActive(), tail]), deadline]);
        if (timedOut || (active === 0 && ctx.queue === tail)) return;
      }
    } finally {
      clearTimeout(t);
    }
  };

  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= (async () => {
      stopped = true;
      clearInterval(timer);
      // stop accepting (idle keep-alive connections close now), let requests in flight and the write queue settle, bounded,
      // then cut what is left; only then close the stores, so no write meets a closed database
      const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
      await drain(CLOSE_DRAIN_MS);
      server.closeAllConnections();
      await serverClosed;
      await store.check().catch(() => undefined); // let a check in flight settle before the database closes
      db.close();
      await memnet?.close().catch(() => undefined);
    })();
    return closing;
  };
  return { url, close };
}

/** `node dist/service/http.js`: read the environment, print only the URL (or the problems' names) and serve. */
async function main(): Promise<void> {
  const r = hostedConfigFromEnv(process.env);
  if (!r.ok) {
    for (const p of r.problems) console.error(`datumleaf-hosted: ${p}`);
    process.exit(2);
  }
  let h: { url: string; close(): Promise<void> };
  try {
    h = await startHosted(r.config);
  } catch (e) {
    // the messages here name variables and files, never a credential (credentialFromEnv and the transport redact)
    console.error(`datumleaf-hosted: could not start: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  console.log(h.url);
  const stop = () => {
    void h.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

const isMain = (() => {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) await main();

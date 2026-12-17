// Hosted MCP over HTTP (#21). Probe written before the code: it runs against the hosted API (src/service/http.ts:
// createHostedHandler and startHosted; src/service/hosted-tools.ts: registerHostedWriteTools and HOSTED_WRITE_TOOL_NAMES;
// src/server/tools.ts: READ_TOOL_NAMES and registerTools(server, ctx, { localWrites: false })).
//
// Every server listens on 127.0.0.1 port 0 and is closed after each test; the data repo, the snapshot copy and the
// SQLite file are temp dirs, removed after each test. No network beyond loopback, no MemNet (memnet off). Fake data and
// the deterministic test keys (test/fixtures/keys.ts) only.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitStore, loadData } from '../src/core/index.js';
import type { Json } from '../src/server/view.js';
import { READ_TOOL_NAMES } from '../src/server/tools.js';
import { HOSTED_WRITE_TOOL_NAMES } from '../src/service/hosted-tools.js';
import { createHostedHandler, startHosted } from '../src/service/http.js';
import { DegradedStore } from '../src/service/degraded.js';
import { hostedCtx } from '../src/service/prepare.js';
import { SqliteStore } from '../src/sqlite/store.js';
import { keyIdFor, signerFor } from './fixtures/keys.js';
import { REC0, bob, ids, makeStore } from './fixtures/store.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const FIXTURE_HEAD = 3; // the fixture holds 3 audit events (test/fixtures/store.ts)
const READS = ['resolve_part', 'get_specs', 'compare_parts', 'search_by_spec', 'cite', 'list_parameters', 'get_source', 'explain_discrepancy', 'get_history'];
const LOCAL_WRITES = ['edit_spec', 'add_part', 'add_source', 'check_record', 'verify_record', 'dispute', 'revert_edit', 'resolve_dispute'];
const LIMIT = 64 * 1024;

let dir: string;
let tmp: string;
const cleanup: (() => unknown)[] = [];

beforeEach(() => {
  dir = makeStore();
  tmp = mkdtempSync(path.join(os.tmpdir(), 'datumleaf-http-'));
});
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) {
    try { await f(); } catch { /* already closed */ }
  }
  rmSync(dir, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

/** createHostedHandler on a plain node http server over a GitStore on the fixture repo. */
async function serveHandler(o: { health?: () => Promise<Json>; store?: GitStore } = {}) {
  const store = o.store ?? new GitStore(dir);
  const hosted = hostedCtx({ root: dir, store, ttlMs: 60_000 });
  const handler = createHostedHandler({ root: dir, store, hosted, maxBodyBytes: LIMIT, health: o.health ?? (async () => ({ ok: true, mode: 'normal' })) });
  const srv = http.createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise<void>((resolve) => { srv.closeAllConnections(); srv.close(() => resolve()); }));
  const { port } = srv.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, hosted };
}

/** An SDK client over streamable HTTP, with no credentials of any kind. */
async function connect(base: string) {
  const client = new Client({ name: 'http-test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base)));
  cleanup.push(() => client.close());
  const call = async (name: string, args: Record<string, unknown>): Promise<any> => {
    const res: any = await client.callTool({ name, arguments: args });
    const text = res.content?.[0]?.text ?? '';
    try {
      return JSON.parse(text);
    } catch {
      return { ok: false, protocol_error: text, isError: res.isError };
    }
  };
  return { client, call };
}

/** A raw POST /mcp: the request's own headers, and the body written in chunks (none: the body never comes). */
function rawPost(base: string, headers: Record<string, string>, chunks: Buffer[] | undefined, timeoutMs = 3000): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL('/mcp', base);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers } });
    const timer = setTimeout(() => { req.destroy(); reject(new Error(`no answer within ${timeoutMs} ms`)); }, timeoutMs);
    req.on('response', (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => { clearTimeout(timer); req.destroy(); resolve({ status: res.statusCode ?? 0, body }); });
    });
    req.on('error', () => undefined); // the server may close the socket while chunks are still being written
    if (chunks === undefined) {
      req.flushHeaders();
      return;
    }
    for (const c of chunks) req.write(c);
    req.end();
  });
}

/**
 * prepare_write arguments. ASSUMPTION (the fact row says only "HostedWriteRequest fields, zod-validated"): the request's
 * own fields (tool, key_id and the common write fields) sit at the top level and the tool's own arguments, which the
 * service turns into the plan's build, sit under `args`. Every call goes through here, so one change aligns the probe.
 */
const prepareArgs = (tool: string, toolArgs: Record<string, unknown>, keyName = 'bob') => ({ tool, key_id: keyIdFor(keyName), ...ids(bob), args: toolArgs });
const disputeRec0 = { target: { spec_id: REC0.spec_id }, reason: 'vandalism' };

describe('hosted MCP over HTTP: createHostedHandler', () => {
  it('lists exactly the 9 read tools plus prepare_write and submit_write', async () => {
    const { base } = await serveHandler();
    const { client } = await connect(base);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect([...READ_TOOL_NAMES].sort()).toEqual([...READS].sort());
    expect([...HOSTED_WRITE_TOOL_NAMES]).toEqual(['prepare_write', 'submit_write']);
    expect(names).toEqual([...READS, 'prepare_write', 'submit_write'].sort());
    for (const local of LOCAL_WRITES) expect(names).not.toContain(local);
  });

  it('does not run a local write tool such as edit_spec', async () => {
    const { base } = await serveHandler();
    const { client } = await connect(base);
    let refused = false;
    try {
      const res: any = await client.callTool({ name: 'edit_spec', arguments: {} });
      refused = res.isError === true;
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);
    expect((await new GitStore(dir).head()).last_seq).toBe(FIXTURE_HEAD);
  });

  it('answers a read with no credentials', async () => {
    const { base } = await serveHandler();
    const { call } = await connect(base);
    const r = await call('get_specs', { part: 'EX1000' });
    expect(r.protocol_error).toBeUndefined();
    expect(r.ok).not.toBe(false);
    expect(JSON.stringify(r)).toContain(REC0.spec_id);
    const h = await call('get_history', { spec_id: REC0.spec_id });
    expect(h.events.length).toBeGreaterThan(0);
  });

  it('refuses prepare_write with a key that is not enrolled (unknown_key), writing nothing', async () => {
    const { base } = await serveHandler();
    const { call } = await connect(base);
    const r = await call('prepare_write', prepareArgs('dispute', disputeRec0, 'stranger'));
    expect(r).toMatchObject({ ok: false, error: 'unknown_key' });
    expect((await new GitStore(dir).head()).last_seq).toBe(FIXTURE_HEAD);
  });

  it('refuses submit_write with a bad signature (bad_signature), writing nothing', async () => {
    const { base } = await serveHandler();
    const { call } = await connect(base);
    const p = await call('prepare_write', prepareArgs('dispute', disputeRec0));
    expect(p, JSON.stringify(p)).toMatchObject({ ok: true, effect: 'prepared' });
    // another key's signature over the same text, and a signature that is not base64
    expect(await call('submit_write', { prepare_id: p.prepare_id, key_id: p.key_id, signature: signerFor('carol').sign(p.signing_text) }))
      .toMatchObject({ ok: false, error: 'bad_signature' });
    expect(await call('submit_write', { prepare_id: p.prepare_id, key_id: p.key_id, signature: 'not base64!' }))
      .toMatchObject({ ok: false, error: 'bad_signature' });
    // the right key over altered text
    expect(await call('submit_write', { prepare_id: p.prepare_id, key_id: p.key_id, signature: signerFor('bob').sign(p.signing_text + ' ') }))
      .toMatchObject({ ok: false, error: 'bad_signature' });
    expect((await new GitStore(dir).head()).last_seq).toBe(FIXTURE_HEAD);
  });

  it('applies a full prepare, sign (test key), submit, and a second submit of the same prepare is refused', async () => {
    const { base } = await serveHandler();
    const { call } = await connect(base);
    const p = await call('prepare_write', prepareArgs('dispute', disputeRec0));
    expect(p, JSON.stringify(p)).toMatchObject({ ok: true, effect: 'prepared', key_id: keyIdFor('bob') });
    expect(typeof p.signing_text).toBe('string');
    const s = { prepare_id: p.prepare_id, key_id: p.key_id, signature: signerFor('bob').sign(p.signing_text) };
    const r = await call('submit_write', s);
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true, effect: 'applied' });
    expect((await new GitStore(dir).head()).last_seq).toBe(FIXTURE_HEAD + 1);
    const h = await call('get_history', { spec_id: REC0.spec_id });
    expect(h.events.map((e: any) => e.type)).toContain('dispute');
    expect(await call('submit_write', s)).toMatchObject({ ok: false, error: 'prepare_reused' });
  });

  it('refuses prepare_write args that the named tool\'s schema refuses with invalid_request, preparing nothing', async () => {
    const { base, hosted } = await serveHandler();
    const { call } = await connect(base);
    const refused: [string, Record<string, unknown>][] = [
      ['a reason outside the dispute enum', { ...disputeRec0, reason: 'not_a_dispute_reason' }],
      ['the required target missing', { reason: 'vandalism' }],
      ['a target of the wrong type', { target: 'not an object', reason: 'vandalism' }],
    ];
    for (const [what, toolArgs] of refused) {
      const r = await call('prepare_write', { ...prepareArgs('dispute', toolArgs), idempotency_key: `bad-args-${what.replace(/\W+/g, '-')}` });
      expect(r, `${what}: ${JSON.stringify(r)}`).toMatchObject({ ok: false, error: 'invalid_request', retryable: false });
      expect(r, what).not.toHaveProperty('prepare_id');
      expect(r, what).not.toHaveProperty('signing_text');
      expect(r.effect, what).toBe('rejected');
      expect(r.validation.errors.join(' '), what).toMatch(/\bargs\./); // the issue names the refused argument under args
    }
    expect(hosted.pending.size).toBe(0);
    expect((await new GitStore(dir).head()).last_seq).toBe(FIXTURE_HEAD);
    // the same call with valid args is prepared: the refusals above came from the args alone
    const ok = await call('prepare_write', prepareArgs('dispute', disputeRec0));
    expect(ok, JSON.stringify(ok)).toMatchObject({ ok: true, effect: 'prepared' });
    expect(hosted.pending.size).toBe(1);
  });

  it('answers an unexpected tool failure with a generic internal error, the detail on stderr only', async () => {
    const store = new GitStore(dir);
    const secret = '/srv/secret/datumleaf/store.db';
    store.health = async () => { throw new Error(`EACCES: permission denied, open '${secret}'`); };
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    cleanup.push(() => errSpy.mockRestore());
    const { base } = await serveHandler({ store });
    const { call } = await connect(base);
    const r = await call('prepare_write', prepareArgs('dispute', disputeRec0));
    expect(r).toMatchObject({ ok: false, error: 'internal', retryable: false });
    expect(JSON.stringify(r)).not.toContain(secret);
    expect(JSON.stringify(r)).not.toContain('EACCES');
    expect(errSpy.mock.calls.flat().join(' ')).toContain(secret);
  });

  it('serves /healthz from the health callback', async () => {
    const { base } = await serveHandler({ health: async () => ({ ok: true, mode: 'normal', sqlite: { ok: true }, memnet: null }) });
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, mode: 'normal', sqlite: { ok: true }, memnet: null });
  });

  it('answers a body over maxBodyBytes with 413 request_too_large', async () => {
    const { base } = await serveHandler();
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(LIMIT + 1024) } });
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: big });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ ok: false, error: 'request_too_large', retryable: false });
  });

  it('answers an oversized chunked body with no content-length with 413 request_too_large', async () => {
    const { base } = await serveHandler();
    const prefix = Buffer.from('{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"pad":"');
    const chunks = [prefix, ...Array.from({ length: 4 }, () => Buffer.from('x'.repeat(LIMIT / 2))), Buffer.from('"}}')];
    const res = await rawPost(base, { 'transfer-encoding': 'chunked' }, chunks);
    expect(res.status).toBe(413);
    expect(JSON.parse(res.body)).toEqual({ ok: false, error: 'request_too_large', retryable: false });
  });

  it('answers a declared content-length over the limit with 413 before reading the body', async () => {
    const { base } = await serveHandler();
    const res = await rawPost(base, { 'content-length': String(LIMIT + 1) }, undefined); // the body never comes
    expect(res.status).toBe(413);
    expect(JSON.parse(res.body)).toEqual({ ok: false, error: 'request_too_large', retryable: false });
  });

  it('answers /healthz with 503 health_unavailable when the health callback throws, with no detail', async () => {
    const { base } = await serveHandler({ health: async () => { throw new Error("SQLITE_IOERR: disk I/O error at '/srv/secret/datumleaf.db'"); } });
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: false, error: 'health_unavailable' });
    expect(text).not.toContain('/srv/secret');
  });

  it('answers an internal error with a bare JSON-RPC 500: no stack trace, no file path, no message', async () => {
    const store = new GitStore(dir);
    const secret = '/srv/secret/datumleaf/config';
    const handler = createHostedHandler({
      get root(): string { throw new Error(`ENOENT: no such file or directory, open '${secret}'`); },
      store, hosted: hostedCtx({ root: dir, store }), maxBodyBytes: LIMIT, health: async () => ({ ok: true }),
    });
    const srv = http.createServer(handler);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>((resolve) => { srv.closeAllConnections(); srv.close(() => resolve()); }));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    expect(text).not.toContain(secret);
    expect(text).not.toContain('ENOENT');
    expect(text).not.toMatch(/\bat .*\.(ts|js):\d+/);
  });

  it('answers an unknown path with 404 not_found', async () => {
    const { base } = await serveHandler();
    for (const [method, p] of [['GET', '/nope'], ['POST', '/mcp/extra'], ['GET', '/']] as const) {
      const res = await fetch(`${base}${p}`, { method, ...(method === 'POST' ? { body: '{}', headers: { 'content-type': 'application/json' } } : {}) });
      expect(res.status, `${method} ${p}`).toBe(404);
      expect(await res.json()).toMatchObject({ ok: false, error: 'not_found' });
    }
  });

  it('answers GET and DELETE /mcp with 405 and a JSON-RPC error', async () => {
    const { base } = await serveHandler();
    for (const method of ['GET', 'DELETE']) {
      const res = await fetch(`${base}/mcp`, { method, headers: { accept: 'application/json, text/event-stream' } });
      expect(res.status, method).toBe(405);
      const body = await res.json();
      expect(body.jsonrpc).toBe('2.0');
      expect(typeof body.error?.code).toBe('number');
      expect(typeof body.error?.message).toBe('string');
    }
  });
});

describe('hosted MCP over HTTP: startHosted', () => {
  let dbFile: string;
  let snapshotDir: string;

  beforeEach(async () => {
    // SQLite holds the fixture data; the fallback snapshot is a separate checkout of the same fixture
    dbFile = path.join(tmp, 'datumleaf.db');
    const s = SqliteStore.open(dbFile);
    try {
      await s.importData(loadData(dir));
    } finally {
      s.close();
    }
    snapshotDir = makeStore();
    cleanup.push(() => rmSync(snapshotDir, { recursive: true, force: true }));
  });

  async function start() {
    const h = await startHosted({ port: 0, bind: '127.0.0.1', dataDir: dir, dbFile, snapshotDir, memnet: false, maxBodyBytes: LIMIT, checkEveryMs: 25 } as any);
    cleanup.push(() => h.close());
    expect(h.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);
    expect(h.url).not.toMatch(/:0(\/|$)/); // the real port, not the requested 0
    return h;
  }

  /** Another connection to the database file that refuses every write to the meta table, so the SQLite probe fails. */
  function refuseMetaWrites() {
    const db = new DatabaseSync(dbFile);
    cleanup.push(() => db.close());
    db.exec(`CREATE TRIGGER outage_no_insert BEFORE INSERT ON meta BEGIN SELECT RAISE(ABORT, 'disk unavailable (fake outage)'); END;
             CREATE TRIGGER outage_no_update BEFORE UPDATE ON meta BEGIN SELECT RAISE(ABORT, 'disk unavailable (fake outage)'); END;`);
    return { restore: () => db.exec('DROP TRIGGER outage_no_insert; DROP TRIGGER outage_no_update;') };
  }

  const healthz = async (url: string) => {
    const res = await fetch(new URL('/healthz', url));
    return { status: res.status, body: (await res.json()) as any };
  };

  it('serves the hosted tool set and a read over SQLite', async () => {
    const h = await start();
    const { client, call } = await connect(h.url);
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual([...READS, 'prepare_write', 'submit_write'].sort());
    const r = await call('get_history', { spec_id: REC0.spec_id });
    expect(r.events.length).toBeGreaterThan(0);
    expect(r).not.toHaveProperty('degraded');
  });

  it('applies a full prepare, sign, submit into SQLite', async () => {
    const h = await start();
    const { call } = await connect(h.url);
    const p = await call('prepare_write', prepareArgs('dispute', disputeRec0));
    expect(p, JSON.stringify(p)).toMatchObject({ ok: true, effect: 'prepared' });
    const r = await call('submit_write', { prepare_id: p.prepare_id, key_id: p.key_id, signature: signerFor('bob').sign(p.signing_text) });
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true, effect: 'applied' });
    const check = SqliteStore.open(dbFile);
    try {
      expect((await check.head()).last_seq).toBe(FIXTURE_HEAD + 1);
    } finally {
      check.close();
    }
    expect((await new GitStore(snapshotDir).head()).last_seq).toBe(FIXTURE_HEAD); // the fallback snapshot is not written
  });

  it('/healthz reports mode normal, then degraded with as_of when SQLite fails, then normal again', async () => {
    const h = await start();
    const first = await healthz(h.url);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ ok: true, mode: 'normal', sqlite: { ok: true }, memnet: null, head: { last_seq: FIXTURE_HEAD } });
    expect(first.body).not.toHaveProperty('as_of');

    const fault = refuseMetaWrites();
    await vi.waitFor(async () => expect((await healthz(h.url)).body.mode).toBe('degraded'), { timeout: 3000, interval: 25 });
    const down = (await healthz(h.url)).body;
    expect(down).toMatchObject({ mode: 'degraded', degraded: true, as_of: FIXTURE_HEAD, sqlite: { ok: false }, memnet: null });
    expect(down.sqlite).toEqual({ ok: false, error: 'sqlite_unavailable' }); // a fixed reason: no raw SQLite text in public
    expect(JSON.stringify(down)).not.toContain('fake outage');

    fault.restore();
    await vi.waitFor(async () => expect((await healthz(h.url)).body.mode).toBe('normal'), { timeout: 3000, interval: 25 });
  });

  it('/healthz takes sqlite from the periodic check: a check that sees SQLite fail is recorded', async () => {
    const h = await start();
    // The store's own health keeps answering normal here (the primary's health, as if the mode had not moved), so the
    // public sqlite field can only come from the result the timer's check recorded, degraded results included.
    let store: DegradedStore | undefined;
    const healthSpy = vi.spyOn(DegradedStore.prototype, 'health').mockImplementation(async function (this: DegradedStore) {
      store = this;
      return this.primary.health();
    });
    cleanup.push(() => healthSpy.mockRestore());
    expect((await healthz(h.url)).body).toMatchObject({ ok: true, mode: 'normal', sqlite: { ok: true }, memnet: null });
    expect(store).toBeDefined();

    const fault = refuseMetaWrites();
    // the timer's check sees the outage (it moves the store to degraded) ...
    await vi.waitFor(() => expect(store!.mode()).toBe('degraded'), { timeout: 3000, interval: 25 });
    // ... and /healthz reports what that check found, with the fixed public reason
    await vi.waitFor(async () => expect((await healthz(h.url)).body.sqlite).toEqual({ ok: false, error: 'sqlite_unavailable' }), { timeout: 3000, interval: 25 });
    const down = (await healthz(h.url)).body;
    expect(down).toMatchObject({ ok: true, sqlite: { ok: false, error: 'sqlite_unavailable' }, memnet: null });
    expect(JSON.stringify(down)).not.toContain('fake outage');

    fault.restore();
    await vi.waitFor(async () => expect((await healthz(h.url)).body.sqlite).toEqual({ ok: true }), { timeout: 3000, interval: 25 });
  });

  it('refuses a write over HTTP while SQLite is failing with store_unavailable, retryable', async () => {
    const h = await start();
    const { call } = await connect(h.url);
    const before = await call('prepare_write', prepareArgs('dispute', disputeRec0));
    expect(before, JSON.stringify(before)).toMatchObject({ ok: true, effect: 'prepared' });

    refuseMetaWrites();
    await vi.waitFor(async () => expect((await healthz(h.url)).body.mode).toBe('degraded'), { timeout: 3000, interval: 25 });
    const p = await call('prepare_write', { ...prepareArgs('dispute', disputeRec0), idempotency_key: 'outage-prepare' });
    expect(p, JSON.stringify(p)).toMatchObject({ ok: false, error_code: 'store_unavailable', retryable: true });
    expect(p).not.toHaveProperty('error');
    const s = await call('submit_write', { prepare_id: before.prepare_id, key_id: before.key_id, signature: signerFor('bob').sign(before.signing_text) });
    expect(s, JSON.stringify(s)).toMatchObject({ ok: false, error_code: 'store_unavailable', retryable: true });
    expect(s).not.toHaveProperty('error');
    const check = new DatabaseSync(dbFile, { readOnly: true });
    try {
      expect((check.prepare('SELECT count(*) AS n FROM events').get() as { n: number }).n).toBe(FIXTURE_HEAD);
    } finally {
      check.close();
    }
  });

  it('refuses to start on a db file that does not exist, naming the seed command, and creates no file', async () => {
    const missing = path.join(tmp, 'missing.db');
    await expect(startHosted({ port: 0, bind: '127.0.0.1', dataDir: dir, dbFile: missing, snapshotDir, memnet: false, maxBodyBytes: LIMIT, checkEveryMs: 25 } as any))
      .rejects.toThrow(/rebuild\.ts --from-snapshot <dir> --db <file>/);
    expect(existsSync(missing)).toBe(false);
  });

  it('refuses to start on a db that holds no audit events, and closes the store it opened', async () => {
    const empty = path.join(tmp, 'empty.db');
    SqliteStore.open(empty).close();
    const closeSpy = vi.spyOn(SqliteStore.prototype, 'close');
    cleanup.push(() => closeSpy.mockRestore());
    await expect(startHosted({ port: 0, bind: '127.0.0.1', dataDir: dir, dbFile: empty, snapshotDir, memnet: false, maxBodyBytes: LIMIT, checkEveryMs: 25 } as any))
      .rejects.toThrow(/no audit events.*rebuild\.ts --from-snapshot <dir> --db <file>/s);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('closes the store it opened when setup fails before listen', async () => {
    const checkSpy = vi.spyOn(DegradedStore.prototype, 'check').mockRejectedValueOnce(new Error('setup failed (fake)'));
    const closeSpy = vi.spyOn(SqliteStore.prototype, 'close');
    cleanup.push(() => { checkSpy.mockRestore(); closeSpy.mockRestore(); });
    await expect(startHosted({ port: 0, bind: '127.0.0.1', dataDir: dir, dbFile, snapshotDir, memnet: false, maxBodyBytes: LIMIT, checkEveryMs: 25 } as any))
      .rejects.toThrow('setup failed (fake)');
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('close() lets a write in flight finish before it closes the stores', async () => {
    const h = await start();
    const { call } = await connect(h.url);
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const orig = DegradedStore.prototype.health;
    const spy = vi.spyOn(DegradedStore.prototype, 'health').mockImplementationOnce(async function (this: DegradedStore) {
      entered();
      await gate;
      return orig.call(this);
    });
    cleanup.push(() => spy.mockRestore());
    const pending = call('prepare_write', prepareArgs('dispute', disputeRec0));
    await inside; // the prepare holds the write queue
    const closed = h.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    expect(await pending).toMatchObject({ ok: true, effect: 'prepared' });
    await closed;
    await expect(fetch(new URL('/healthz', h.url))).rejects.toThrow();
  });

  it('close() stops the listener', async () => {
    const h = await start();
    expect((await healthz(h.url)).status).toBe(200);
    await h.close();
    await expect(fetch(new URL('/healthz', h.url))).rejects.toThrow();
  });
});

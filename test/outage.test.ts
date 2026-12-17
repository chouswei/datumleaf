// Outage (#20): what the service does when MemNet is down and when SQLite is unavailable. Probe written before the code:
// it runs against the Outage API (DegradedStore in src/service/degraded.ts, memnetHealth in src/memnet/health.ts,
// SqliteStore.probe, StoreHealth.degraded, the error code 'store_unavailable').
//
// MemNet down: a FakeGateway (test/fixtures/fake-memnet.ts) is stopped; SQLite keeps answering every read and taking
// every write, nothing reports degraded, and when MemNet comes back DegradedStore.check() runs the Mirror's catchUp.
// SQLite unavailable: a real SqliteStore whose probe fails, either because its database is closed or because another
// connection installed triggers that refuse every write to its meta table; reads come from the fallback GitStore with
// degraded and as_of, writes are refused with store_unavailable (retryable) and neither store changes.
// No real network: MemNet is the fake gateway on loopback. Fake data only.
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitStore, loadData, type Principal, type StorePort } from '../src/core/index.js';
import { memnetHealth } from '../src/memnet/health.js';
import { MemnetClient, HttpGatewayTransport, type GatewayReply, type MemnetTransport } from '../src/memnet/index.js';
import { MemnetMirrorTarget } from '../src/memnet/mirror-target.js';
import type { Plan } from '../src/server/apply.js';
import { createServer } from '../src/server/server.js';
import { DegradedStore } from '../src/service/degraded.js';
import { Mirror } from '../src/service/mirror.js';
import { hostedCtx, prepare, type HostedCtx, type PreparedResult } from '../src/service/prepare.js';
import { submit } from '../src/service/submit.js';
import { SqliteStore, type SqliteStoreOptions } from '../src/sqlite/store.js';
import { SHA2, citation } from './fixtures/factory.js';
import { FakeGateway } from './fixtures/fake-memnet.js';
import { keyFileFor, keyIdFor, signerFor } from './fixtures/keys.js';
import { REC0, REC1100, auditLines, bob, checkArgs, commitCount, dirty, ids, makeStore } from './fixtures/store.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const CRED = 'fake-product-credential-outage';
const FIXTURE_HEAD = 3; // the fixture holds 3 audit events (test/fixtures/store.ts); the fallback GitStore stays there

let dir: string;
let dbDir: string;
let dbFile: string;
const cleanup: (() => unknown)[] = [];

beforeEach(() => {
  dir = makeStore();
  dbDir = mkdtempSync(path.join(os.tmpdir(), 'datumleaf-outage-'));
  dbFile = path.join(dbDir, 'datumleaf.db');
});
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) {
    try { await f(); } catch { /* already closed */ }
  }
  for (const d of [dir, dbDir]) rmSync(d, { recursive: true, force: true });
});

async function openPrimary(opts: SqliteStoreOptions = {}): Promise<SqliteStore> {
  const s = SqliteStore.open(dbFile, opts);
  cleanup.push(() => s.close());
  await s.importData(loadData(dir));
  return s;
}

/** An MCP server over `store` (config/ and vocab/ from the fixture repo), signing with bob's key, and a client on it. */
async function serve(store: StorePort) {
  const keyFile = keyFileFor('bob');
  cleanup.push(() => rmSync(path.dirname(keyFile), { recursive: true, force: true }));
  const server = createServer({ dataDir: dir, keyFile, store });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'outage-test', version: '0.0.0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  cleanup.push(async () => { await client.close(); await server.close(); });
  const call = async (name: string, args: Record<string, unknown>): Promise<any> => {
    const res: any = await client.callTool({ name, arguments: args });
    const text = res.content?.[0]?.text ?? '';
    try {
      return JSON.parse(text);
    } catch {
      return { ok: false, protocol_error: text };
    }
  };
  const tools = (await client.listTools()).tools;
  return {
    call,
    readTools: tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name),
    writeTools: tools.filter((t) => t.annotations?.readOnlyHint === false).map((t) => t.name),
  };
}

/** One call per read tool; every read tool the server lists must be here. */
const READ_ARGS: Record<string, Record<string, unknown>> = {
  resolve_part: { mpn: 'EX1000-H' },
  get_specs: { part: 'EX1000' },
  compare_parts: { parts: ['EX1000', 'EX1100'], parameters: ['vref.tempco'] },
  search_by_spec: { filters: [{ parameter: 'vref.tempco', op: '<=', value: 6, unit: '[ppm]/Cel' }] },
  cite: { spec_id: REC0.spec_id },
  list_parameters: {},
  get_source: { document_id: 'ex-ds-1' },
  explain_discrepancy: { spec_id: REC0.spec_id },
  get_history: { spec_id: REC0.spec_id },
};

const cond25 = { table_defaults: { ambient_temperature: { value: 25, unit_ucum: 'Cel' } }, condition_text: 'TA = 25 C (fake)' };
/** edit_spec creating a new record on ex.ex1000 (a record write) */
const newRec = (over: Record<string, unknown> = {}) => ({
  part_id: 'ex.ex1000', parameter_id: 'vref.tempco', grade: 'high', condition_summary: 'ta25b', base_version: 0, citation: citation({ row_label: 'Fake drift, second row' }),
  change: { values: { typ: { value: 2, unit: '[ppm]/Cel' }, max: { value: 4, unit: '[ppm]/Cel' }, limit_kind: { typ: 'typical', max: 'guaranteed' } }, conditions: cond25 }, ...ids(bob), ...over,
});
/** add_source registering a second fake datasheet */
const newSource = (over: Record<string, unknown> = {}) => ({
  url: 'https://www.example.com/ds/ex2000.pdf', manufacturer: 'Example Corp', title: 'EX2000 fake test datasheet', document_type: 'datasheet', revision: 'Rev. A (fake)', doc_date: '2026-02-01',
  sha256: SHA2, byte_size: 2000, page_count: 8, access_declaration: { public_manufacturer_url: true, no_login: true, no_nda: true }, ...ids(bob), ...over,
});
/** Arguments that pass the common write checks for every local write tool (fresh idempotency keys each call). */
const writeArgs = (): Record<string, Record<string, unknown>> => ({
  edit_spec: newRec(),
  add_part: { manufacturer: 'Example Corp', family: 'EX3000', category: 'vref', grades: [], orderables: [], ...ids(bob) },
  add_source: newSource(),
  check_record: checkArgs(bob),
  verify_record: { spec_id: REC0.spec_id, record_version: 1, ...ids(bob) },
  dispute: { target: { spec_id: REC0.spec_id }, reason: 'vandalism', ...ids(bob) },
  revert_edit: { spec_id: REC0.spec_id, record_version: 1, reason: 'outage probe', ...ids(bob) },
  resolve_dispute: { spec_id: REC0.spec_id, ref: 1, resolution: 'other', reason: 'outage probe', ...ids(bob) },
});

/** Hosted dispute on one record: one event, as the dispute tool plans it. */
const disputePlan = (specId: string) => (_v: unknown, _who: Principal): Plan => ({
  events: [{ type: 'dispute', payload: { target: { spec_id: specId }, reason: 'vandalism' } }], specId, summary: `dispute ${specId} (vandalism)`,
});
const hosted = (store: StorePort): HostedCtx => hostedCtx({ root: dir, store, ttlMs: 60_000, now: () => Date.now() });
const hostedRequest = (specId: string) => ({ tool: 'dispute', key_id: keyIdFor('bob'), build: disputePlan(specId), ...ids(bob) });
const signAndSubmit = (ctx: HostedCtx, p: PreparedResult) => submit(ctx, { prepare_id: p.prepare_id, key_id: p.key_id, signature: signerFor('bob').sign(p.signing_text) });

/** Heads of both stores, read without the DegradedStore: SQLite from a fresh connection to the file, git from the repo. */
async function heads() {
  const sqlite = SqliteStore.open(dbFile);
  try {
    return {
      sqlite: await sqlite.head(), sqliteEvents: (await sqlite.readEvents()).length,
      git: await new GitStore(dir).head(), commits: commitCount(dir), auditLines: auditLines(dir), dirty: dirty(dir),
    };
  } finally {
    sqlite.close();
  }
}

/** Another connection to the database file that refuses every write to the meta table (the probe's write test fails). */
function refuseMetaWrites() {
  const db = new DatabaseSync(dbFile);
  cleanup.push(() => db.close());
  db.exec(`CREATE TRIGGER outage_no_insert BEFORE INSERT ON meta BEGIN SELECT RAISE(ABORT, 'disk unavailable (fake outage)'); END;
           CREATE TRIGGER outage_no_update BEFORE UPDATE ON meta BEGIN SELECT RAISE(ABORT, 'disk unavailable (fake outage)'); END;`);
  return { restore: () => db.exec('DROP TRIGGER outage_no_insert; DROP TRIGGER outage_no_update;') };
}

// ---------------------------------------------------------------------------------------------------------------------

describe('health: SqliteStore.probe', () => {
  it('is ok on a working database, writes the health_probe meta key and leaves the head alone', async () => {
    const s = await openPrimary();
    const before = await s.head();
    const r = await s.probe();
    expect(r).toEqual({ ok: true });
    expect(await s.head()).toEqual(before);
    const other = new DatabaseSync(dbFile);
    try {
      expect(other.prepare("SELECT value FROM meta WHERE key = 'health_probe'").get()).toBeDefined();
    } finally {
      other.close();
    }
    expect((await s.health()).degraded).toBeUndefined(); // only a store answering from a fallback sets degraded
  });

  it('is not ok, with the error, and does not throw when the database is closed', async () => {
    const s = await openPrimary();
    s.close();
    const r = await s.probe();
    expect(r.ok).toBe(false);
    expect(typeof r.error).toBe('string');
    expect(r.error!.length).toBeGreaterThan(0);
  });

  it('is not ok when the write test fails, and leaves no transaction open', async () => {
    const s = await openPrimary();
    const before = await s.head();
    const fault = refuseMetaWrites();
    const r = await s.probe();
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/disk unavailable \(fake outage\)/);
    fault.restore();
    expect(await s.probe()).toEqual({ ok: true });
    expect(await s.head()).toEqual(before);
  });
});

/** A transport whose gateway can be swapped: MemNet killed and back on another port. */
class SwitchTransport implements MemnetTransport {
  constructor(public inner: MemnetTransport) {}
  call(args: string[], stdin?: string): Promise<GatewayReply> {
    return this.inner.call(args, stdin);
  }
  close(): Promise<void> {
    return this.inner.close();
  }
}
const tcp = (gw: FakeGateway) => new HttpGatewayTransport({ host: '127.0.0.1', port: gw.port, credential: CRED, timeoutMs: 2000 });

describe('health: memnetHealth', () => {
  let gw: FakeGateway;
  let client: MemnetClient;
  beforeEach(async () => {
    gw = await new FakeGateway(CRED).start();
    client = new MemnetClient({ transport: tcp(gw) });
    cleanup.push(() => gw.stop(), () => client.close());
  });

  it('is up when MemNet answers (the probe session is unknown: session_not_found)', async () => {
    const r = await memnetHealth(client);
    expect(r.up).toBe(true);
    expect(typeof r.ms).toBe('number');
    expect(gw.memnet.calls.some((c) => c.args[0] === 'session' && c.args[1] === 'limits')).toBe(true);
  });

  it('is up when MemNet answers session_expired', async () => {
    gw.memnet.failNext((a) => a[0] === 'session' && a[1] === 'limits', 'error: session_expired');
    expect((await memnetHealth(client)).up).toBe(true);
  });

  it('is down, with the error, when the gateway is stopped', async () => {
    await gw.stop();
    const r = await memnetHealth(client);
    expect(r.up).toBe(false);
    expect(typeof r.error).toBe('string');
  });

  it('is down after the timeout when MemNet never answers, and does not wait longer', async () => {
    const hanging = new MemnetClient({ transport: { call: () => new Promise<GatewayReply>(() => undefined), close: async () => undefined } });
    const t0 = Date.now();
    const r = await memnetHealth(hanging, 50);
    expect(r.up).toBe(false);
    expect(typeof r.error).toBe('string');
    expect(r.ms).toBeGreaterThanOrEqual(40);
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it('never throws: a transport that throws or rejects is down', async () => {
    const throwing = new MemnetClient({ transport: { call: () => { throw new Error('transport broke (fake)'); }, close: async () => undefined } });
    const rejecting = new MemnetClient({ transport: { call: () => Promise.reject(new Error('transport rejected (fake)')), close: async () => undefined } });
    expect(await memnetHealth(throwing, 100)).toMatchObject({ up: false });
    expect(await memnetHealth(rejecting, 100)).toMatchObject({ up: false });
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('MemNet stopped', () => {
  let gw: FakeGateway;
  let transport: SwitchTransport;
  let client: MemnetClient;
  let target: MemnetMirrorTarget;
  let mirror: Mirror;
  let primary: SqliteStore;
  let deg: DegradedStore;

  beforeEach(async () => {
    gw = await new FakeGateway(CRED).start();
    transport = new SwitchTransport(tcp(gw));
    client = new MemnetClient({ transport });
    cleanup.push(() => gw.stop(), () => client.close());
    target = new MemnetMirrorTarget(client);
    // the mirror hook: reload every part a commit touched; a failed reload fails the hook (the parts stay pending)
    primary = await openPrimary({
      onCommitted: async (c) => {
        const failed: string[] = [];
        for (const id of c.partIds) {
          const r = await mirror.ensureLoaded(id);
          if (!r.ok) failed.push(r.error);
        }
        if (failed.length) throw new Error(failed.join('; '));
      },
    });
    mirror = new Mirror(primary, target);
    deg = new DegradedStore(primary, new GitStore(dir), { mirror, memnet: () => memnetHealth(client, 500) });
    // both parts are hot before the outage
    for (const id of ['ex.ex1000', 'ex.ex1100']) expect(await mirror.ensureLoaded(id)).toMatchObject({ ok: true });
  });

  /** Stop MemNet; make one local record write, one add_source and one hosted write through the DegradedStore. */
  async function outage() {
    const srv = await serve(deg);
    const reference = await serve(primary); // the same SQLite store, without the DegradedStore
    await gw.stop();

    const r1 = await srv.call('edit_spec', newRec());
    expect(r1, JSON.stringify(r1.validation)).toMatchObject({ ok: true, effect: 'applied' });
    const r2 = await srv.call('add_source', newSource());
    expect(r2, JSON.stringify(r2.validation)).toMatchObject({ ok: true, effect: 'applied' });

    const ctx = hosted(deg);
    const p = await prepare(ctx, hostedRequest(REC1100.spec_id));
    expect(p, JSON.stringify(p.validation)).toMatchObject({ ok: true, effect: 'prepared' });
    const s = await signAndSubmit(ctx, p as PreparedResult);
    expect(s, JSON.stringify(s.validation)).toMatchObject({ ok: true, effect: 'applied' });

    // the writes went to SQLite, not to the fallback
    expect((await primary.head()).last_seq).toBe(FIXTURE_HEAD + 3);
    expect((await new GitStore(dir).head()).last_seq).toBe(FIXTURE_HEAD);
    // the failed mirror hooks left both touched parts pending
    await vi.waitFor(async () => expect(await primary.pendingMirror()).toEqual(expect.arrayContaining(['ex.ex1000', 'ex.ex1100'])));
    return { srv, reference, specId: r1.spec_id as string };
  }

  it('every read tool answers from SQLite without degraded', async () => {
    const { srv, reference, specId } = await outage();
    expect(srv.readTools.sort()).toEqual(Object.keys(READ_ARGS).sort());
    for (const name of srv.readTools) {
      const got = await srv.call(name, READ_ARGS[name]);
      expect(got, name).not.toHaveProperty('degraded');
      expect(got, name).not.toHaveProperty('as_of');
      expect(got, name).toEqual(await reference.call(name, READ_ARGS[name]));
    }
    // and SQLite holds the outage's write
    expect((await srv.call('get_history', { spec_id: specId })).events).toHaveLength(1);
  });

  it('a MemNet outage alone never sets degraded: check() stays normal and the store stays writable', async () => {
    await outage();
    const c = await deg.check();
    expect(c).toMatchObject({ mode: 'normal', sqlite: { ok: true }, memnet: { up: false } });
    expect(c.caught_up).toBeUndefined();
    expect(deg.mode()).toBe('normal');
    const h = await deg.health();
    expect(h).toMatchObject({ readable: true, writable: true });
    expect(h.degraded).toBeUndefined();
    expect(h.head).toEqual(await primary.head());
    expect(deg.kind).toBe('sqlite');
  });

  it('MemNet back: check() runs catchUp and MemNet holds every write made in the outage', async () => {
    const { specId } = await outage();
    expect(await deg.check()).toMatchObject({ mode: 'normal', memnet: { up: false } }); // MemNet seen down

    await gw.start(); // back, on a new port
    const old = transport.inner;
    transport.inner = tcp(gw);
    await old.close();

    const c = await deg.check();
    expect(c).toMatchObject({ mode: 'normal', sqlite: { ok: true }, memnet: { up: true } });
    expect(c.caught_up).toBeDefined();
    expect(c.caught_up!.failed).toEqual([]);
    expect([...c.caught_up!.reloaded].sort()).toEqual(['ex.ex1000', 'ex.ex1100']);
    expect(c.caught_up!.mirrored_seq).toBe((await primary.head()).last_seq);
    expect(await primary.pendingMirror()).toEqual([]);

    for (const id of ['ex.ex1000', 'ex.ex1100']) {
      const m = await primary.mirrorOf(id);
      expect(m, id).toBeDefined();
      const back = await target.readBack(m!.session_id, id);
      expect(back.rev, id).toBe(await primary.partRev(id));
      expect(back.rev, id).toBeGreaterThan(1);
      expect(back.part, id).toEqual(await primary.readPart(id));
    }
    const ex1000 = await target.readBack((await primary.mirrorOf('ex.ex1000'))!.session_id, 'ex.ex1000');
    expect(ex1000.part.data.records.map((r) => r.spec_id)).toContain(specId);
    const ex1100 = await target.readBack((await primary.mirrorOf('ex.ex1100'))!.session_id, 'ex.ex1100');
    expect(ex1100.part.data.records.find((r) => r.spec_id === REC1100.spec_id)?.disputed).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('SQLite unavailable (database closed)', () => {
  let primary: SqliteStore;
  let deg: DegradedStore;
  let srv: Awaited<ReturnType<typeof serve>>;
  let fallbackView: Awaited<ReturnType<typeof serve>>;

  beforeEach(async () => {
    primary = await openPrimary();
    deg = new DegradedStore(primary, new GitStore(dir));
    srv = await serve(deg);
    fallbackView = await serve(new GitStore(dir)); // what the fallback answers, without the DegradedStore
    // one write while SQLite works, so SQLite is ahead of the fallback (as_of must name the fallback's seq)
    const w = await srv.call('edit_spec', newRec());
    expect(w, JSON.stringify(w.validation)).toMatchObject({ ok: true, effect: 'applied' });
    expect((await primary.head()).last_seq).toBe(FIXTURE_HEAD + 1);
  });

  async function failSqlite() {
    primary.close();
    const c = await deg.check();
    expect(c.mode).toBe('degraded');
    expect(c.sqlite.ok).toBe(false);
    expect(typeof c.sqlite.error).toBe('string');
    expect(deg.mode()).toBe('degraded');
  }

  it('check() reports degraded and health() answers for the fallback: not writable, store_unavailable, degraded as_of', async () => {
    await failSqlite();
    const h = await deg.health();
    expect(h).toMatchObject({ readable: true, writable: false, degraded: { as_of: FIXTURE_HEAD } });
    expect(h.reason).toMatch(/^store_unavailable: /);
    expect(h.head).toEqual(await new GitStore(dir).head());
  });

  it('every read tool answers from the fallback GitStore with degraded true and as_of the fallback\'s last seq', async () => {
    await failSqlite();
    expect(srv.readTools.sort()).toEqual(Object.keys(READ_ARGS).sort());
    for (const name of srv.readTools) {
      const got = await srv.call(name, READ_ARGS[name]);
      expect(got, name).toEqual({ ...(await fallbackView.call(name, READ_ARGS[name])), degraded: true, as_of: FIXTURE_HEAD });
    }
  });

  it('a read that throws in normal mode switches to degraded and is answered from the fallback', async () => {
    primary.close(); // no check() first: the read finds out
    const got = await srv.call('get_specs', READ_ARGS.get_specs);
    expect(got).toEqual({ ...(await fallbackView.call('get_specs', READ_ARGS.get_specs)), degraded: true, as_of: FIXTURE_HEAD });
    expect(deg.mode()).toBe('degraded');
  });

  it('every local write tool returns store_unavailable, retryable, and neither store changes', async () => {
    const before = { head: await primary.head(), events: (await primary.readEvents()).length };
    const gitBefore = { head: await new GitStore(dir).head(), commits: commitCount(dir), lines: auditLines(dir) };
    await failSqlite();
    const args = writeArgs();
    expect(srv.writeTools.sort()).toEqual(Object.keys(args).sort());
    for (const name of srv.writeTools) {
      const r = await srv.call(name, args[name]);
      expect(r, name).toMatchObject({ ok: false, effect: 'rejected', error_code: 'store_unavailable', retryable: true });
      expect(r, name).not.toHaveProperty('error');
      expect(r.validation.errors.join(), name).toMatch(/store_unavailable/);
    }
    const after = await heads();
    expect({ head: after.sqlite, events: after.sqliteEvents }).toEqual(before);
    expect({ head: after.git, commits: after.commits, lines: after.auditLines }).toEqual(gitBefore);
    expect(after.dirty).toBe('');
  });

  it('hosted prepare and submit return store_unavailable, retryable, and neither store changes', async () => {
    const ctx = hosted(deg);
    const p = await prepare(ctx, hostedRequest(REC0.spec_id)); // prepared while SQLite works
    expect(p, JSON.stringify(p.validation)).toMatchObject({ ok: true, effect: 'prepared' });
    const sqliteBefore = { head: await primary.head(), events: (await primary.readEvents()).length };
    const gitBefore = { head: await new GitStore(dir).head(), commits: commitCount(dir), lines: auditLines(dir) };
    await failSqlite();

    const p2 = await prepare(ctx, hostedRequest(REC1100.spec_id));
    expect(p2).toMatchObject({ ok: false, error_code: 'store_unavailable', retryable: true });
    expect(p2).not.toHaveProperty('error');
    expect(p2.validation.errors.join()).toMatch(/store_unavailable/);
    const s = await signAndSubmit(ctx, p as PreparedResult);
    expect(s).toMatchObject({ ok: false, error_code: 'store_unavailable', retryable: true });
    expect(s).not.toHaveProperty('error');
    expect(s.validation.errors.join()).toMatch(/store_unavailable/);

    const after = await heads();
    expect({ head: after.sqlite, events: after.sqliteEvents }).toEqual(sqliteBefore);
    expect({ head: after.git, commits: after.commits, lines: after.auditLines }).toEqual(gitBefore);
    expect(after.dirty).toBe('');
  });

  it('append in degraded mode is refused with store_unavailable and writes nothing anywhere', async () => {
    const expected = await primary.head();
    const sqliteBefore = { head: expected, events: (await primary.readEvents()).length };
    const gitBefore = { head: await new GitStore(dir).head(), commits: commitCount(dir), lines: auditLines(dir) };
    await failSqlite();
    const r = await deg.append({ events: [], expected, meta: { tool: 'outage-test', summary: 'refused write', operator_id: 'bob', run_id: 'run-bob' } });
    expect(r.ok).toBe(false);
    expect((r as { errors: string[] }).errors[0]).toMatch(/^store_unavailable: /);
    const after = await heads();
    expect({ head: after.sqlite, events: after.sqliteEvents }).toEqual(sqliteBefore);
    expect({ head: after.git, commits: after.commits, lines: after.auditLines }).toEqual(gitBefore);
  });
});

describe('SQLite unavailable, then back (writes to the database refused, then allowed)', () => {
  it('check() goes degraded and back to normal; reads lose degraded; refused writes are never queued', async () => {
    const primary = await openPrimary();
    const deg = new DegradedStore(primary, new GitStore(dir));
    const srv = await serve(deg);
    const fallbackView = await serve(new GitStore(dir));
    const reference = await serve(primary);
    const w = await srv.call('edit_spec', newRec());
    expect(w, JSON.stringify(w.validation)).toMatchObject({ ok: true, effect: 'applied' });
    const sqliteBefore = { head: await primary.head(), events: (await primary.readEvents()).length };

    const fault = refuseMetaWrites();
    const down = await deg.check();
    expect(down).toMatchObject({ mode: 'degraded', sqlite: { ok: false } });
    expect(down.sqlite.error).toMatch(/disk unavailable \(fake outage\)/);
    expect(await srv.call('get_specs', READ_ARGS.get_specs)).toEqual({ ...(await fallbackView.call('get_specs', READ_ARGS.get_specs)), degraded: true, as_of: FIXTURE_HEAD });
    const local = await srv.call('add_source', newSource());
    expect(local).toMatchObject({ ok: false, error_code: 'store_unavailable', retryable: true });
    expect(local).not.toHaveProperty('error');
    const ctx = hosted(deg);
    const refused = await prepare(ctx, hostedRequest(REC1100.spec_id));
    expect(refused).toMatchObject({ ok: false, error_code: 'store_unavailable', retryable: true });
    expect(refused).not.toHaveProperty('error');

    fault.restore();
    const up = await deg.check();
    expect(up).toMatchObject({ mode: 'normal', sqlite: { ok: true } });
    expect(deg.mode()).toBe('normal');
    const h = await deg.health();
    expect(h).toMatchObject({ readable: true, writable: true });
    expect(h.degraded).toBeUndefined();
    for (const name of srv.readTools) {
      const got = await srv.call(name, READ_ARGS[name]);
      expect(got, name).not.toHaveProperty('degraded');
      expect(got, name).toEqual(await reference.call(name, READ_ARGS[name]));
    }
    // nothing refused during the outage was queued and written later
    expect({ head: await primary.head(), events: (await primary.readEvents()).length }).toEqual(sqliteBefore);
    // and writes work again
    expect(await srv.call('add_source', newSource())).toMatchObject({ ok: true, effect: 'applied' });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Review h_00ShqT14VY2E (#20): the degraded mark comes from the source that answered, and a write that passed the
// health gate and then meets a failing SQLite reports store_unavailable (retryable) on both the local and hosted sides.

/** A latch: `entered` resolves when the held call starts; `release()` lets it go on. */
function latch() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((r) => { enter = r; });
  const released = new Promise<void>((r) => { release = r; });
  return { entered, released, enter, release };
}

/** A GitStore fallback whose next snapshot() can be held on a latch. */
class HeldFallback implements StorePort {
  readonly kind = 'git';
  hold: ReturnType<typeof latch> | undefined;
  constructor(private readonly inner: StorePort) {}
  readCatalog() { return this.inner.readCatalog(); }
  readPart(id: string) { return this.inner.readPart(id); }
  readEvents(id?: string) { return this.inner.readEvents(id); }
  head(id?: string) { return this.inner.head(id); }
  health() { return this.inner.health(); }
  append(w: Parameters<StorePort['append']>[0]) { return this.inner.append(w); }
  async snapshot() {
    const h = this.hold;
    this.hold = undefined;
    if (h) {
      h.enter();
      await h.released;
    }
    return this.inner.snapshot();
  }
}

describe('degraded mark and late store_unavailable (review of #20)', () => {
  let primary: SqliteStore;
  let fallback: HeldFallback;
  let deg: DegradedStore;
  let srv: Awaited<ReturnType<typeof serve>>;
  let specId: string;

  beforeEach(async () => {
    primary = await openPrimary();
    fallback = new HeldFallback(new GitStore(dir));
    deg = new DegradedStore(primary, fallback);
    srv = await serve(deg);
    // one write while SQLite works, so SQLite (FIXTURE_HEAD + 1) is ahead of the fallback (FIXTURE_HEAD)
    const w = await srv.call('edit_spec', newRec());
    expect(w, JSON.stringify(w.validation)).toMatchObject({ ok: true, effect: 'applied' });
    specId = w.spec_id;
    expect((await primary.head()).last_seq).toBe(FIXTURE_HEAD + 1);
  });

  it('a read answered from the fallback keeps degraded and as_of when check() goes back to normal before it returns', async () => {
    const fallbackView = await serve(new GitStore(dir));
    const fault = refuseMetaWrites();
    expect(await deg.check()).toMatchObject({ mode: 'degraded' });

    const held = latch();
    fallback.hold = held;
    const pending = srv.call('get_history', { spec_id: REC0.spec_id });
    await held.entered; // the view is being built from the fallback
    fault.restore();
    expect(await deg.check()).toMatchObject({ mode: 'normal' }); // SQLite back while the read is in flight
    held.release();

    const got = await pending;
    expect(got).toEqual({ ...(await fallbackView.call('get_history', { spec_id: REC0.spec_id })), degraded: true, as_of: FIXTURE_HEAD });
  });

  it('a read answered from SQLite is never marked, even when check() goes degraded before it returns', async () => {
    const own = primary.snapshot.bind(primary);
    const held = latch();
    let first = true;
    const spy = vi.spyOn(primary, 'snapshot').mockImplementation(async () => {
      if (!first) return own();
      first = false;
      const data = await own(); // read from SQLite, then held
      held.enter();
      await held.released;
      return data;
    });
    try {
      const pending = srv.call('get_history', { spec_id: specId });
      await held.entered;
      refuseMetaWrites();
      expect(await deg.check()).toMatchObject({ mode: 'degraded' }); // SQLite fails while the read is in flight
      held.release();

      const got = await pending;
      expect(got).not.toHaveProperty('degraded');
      expect(got).not.toHaveProperty('as_of');
      expect(got.events).toHaveLength(1); // SQLite's answer: the fallback has no event for this record
    } finally {
      spy.mockRestore();
    }
  });

  it('a local write that passes the gate and meets a failing SQLite at append returns store_unavailable, retryable', async () => {
    const sqliteBefore = { head: await primary.head(), events: (await primary.readEvents()).length };
    const gitBefore = { head: await new GitStore(dir).head(), commits: commitCount(dir), lines: auditLines(dir) };
    const fault = refuseMetaWrites(); // no check(): the health gate still says normal and writable
    expect(deg.mode()).toBe('normal');

    const r = await srv.call('add_source', newSource());
    expect(r).toMatchObject({ ok: false, effect: 'rejected', error_code: 'store_unavailable', retryable: true });
    expect(r).not.toHaveProperty('error');
    expect(r.validation.errors.join()).toMatch(/store_unavailable/);

    fault.restore(); // heads() opens the file again, which writes meta
    const after = await heads();
    expect({ head: after.sqlite, events: after.sqliteEvents }).toEqual(sqliteBefore);
    expect({ head: after.git, commits: after.commits, lines: after.auditLines }).toEqual(gitBefore);
  });

  it('a hosted submit that passes the gate and meets a failing SQLite returns store_unavailable, keeps the prepare, and applies once SQLite is back', async () => {
    const ctx = hosted(deg);
    const p = await prepare(ctx, hostedRequest(REC1100.spec_id));
    expect(p, JSON.stringify(p.validation)).toMatchObject({ ok: true, effect: 'prepared' });
    const sqliteBefore = { head: await primary.head(), events: (await primary.readEvents()).length };
    const fault = refuseMetaWrites(); // no check(): the health gate still says normal and writable
    expect(deg.mode()).toBe('normal');

    const s = await signAndSubmit(ctx, p as PreparedResult);
    expect(s).toMatchObject({ ok: false, effect: 'rejected', error_code: 'store_unavailable', retryable: true });
    expect(s).not.toHaveProperty('error');
    expect(s.validation.errors.join()).toMatch(/store_unavailable/);
    expect(s).not.toHaveProperty('prepared'); // not handled as chain_moved: no fresh prepare
    expect({ head: await primary.head(), events: (await primary.readEvents()).length }).toEqual(sqliteBefore);

    fault.restore();
    expect(await deg.check()).toMatchObject({ mode: 'normal' });
    const again = await signAndSubmit(ctx, p as PreparedResult); // the same prepare_id, signed again
    expect(again, JSON.stringify(again.validation)).toMatchObject({ ok: true, effect: 'applied' });
    expect((await primary.head()).last_seq).toBe(sqliteBefore.head.last_seq + 1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('MemNet catchUp runs only on the down-to-up change (#80)', () => {
  it('runs catchUp once when MemNet comes back, and not on checks that see MemNet already up', async () => {
    const primary = await openPrimary();
    let memnetUp = true;
    const catchUp = vi.fn(async () => ({ reloaded: [], failed: [], mirrored_seq: (await primary.head()).last_seq }));
    const mirror = { catchUp } as unknown as Mirror;
    const deg = new DegradedStore(primary, new GitStore(dir), { mirror, memnet: async () => ({ up: memnetUp }) });

    // up at the first check: nothing came back, so no catchUp
    const first = await deg.check();
    expect(first).toMatchObject({ mode: 'normal', memnet: { up: true } });
    expect(first.caught_up).toBeUndefined();
    expect(catchUp).toHaveBeenCalledTimes(0);

    // still up: no catchUp
    const steady = await deg.check();
    expect(steady.caught_up).toBeUndefined();
    expect(catchUp).toHaveBeenCalledTimes(0);

    // down: no catchUp
    memnetUp = false;
    expect(await deg.check()).toMatchObject({ memnet: { up: false } });
    expect(catchUp).toHaveBeenCalledTimes(0);

    // down to up: catchUp runs once
    memnetUp = true;
    const back = await deg.check();
    expect(back).toMatchObject({ mode: 'normal', memnet: { up: true } });
    expect(back.caught_up).toBeDefined();
    expect(catchUp).toHaveBeenCalledTimes(1);

    // a second check with MemNet still up does not run catchUp again
    const again = await deg.check();
    expect(again).toMatchObject({ mode: 'normal', memnet: { up: true } });
    expect(again.caught_up).toBeUndefined();
    expect(catchUp).toHaveBeenCalledTimes(1);
  });
});

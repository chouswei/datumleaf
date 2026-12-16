// The MemNet client and MemnetStore (issue #17) against a fake MemNet behind a fake product gateway on a loopback TCP
// port (test/fixtures/fake-memnet.ts). MemNet itself is not installed here. Fake data only.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadData, nextEvent, type LoadedFile, type PartFile } from '../src/core/index.js';
import {
  GatewayError, MemnetClient, MemnetConfigError, MemnetError, MemnetStore, PART_SESSION_MAP, PERSIST_OFF_REASON, HttpGatewayTransport,
  b64, create, credentialFromEnv, loadMemnetConfig, matchSet, memnetConfigProblems, pinProblems, plainDecimal, readMemnetConfig, readQuery, str,
  type MemnetConfig,
} from '../src/memnet/index.js';
import { SessionMap } from '../src/service/session-map.js';
import { edit, principal } from './fixtures/factory.js';
import { FakeGateway } from './fixtures/fake-memnet.js';
import { signerFor } from './fixtures/keys.js';
import { REC0, makeStore } from './fixtures/store.js';

const CRED = 'fake-product-credential-1234';

describe('GQL values', () => {
  it('writes numbers as plain decimals, never scientific notation', () => {
    expect(plainDecimal(2e-5)).toBe('0.00002');
    expect(plainDecimal(4e-6)).toBe('0.000004');
    expect(plainDecimal(-3.5e-7)).toBe('-0.00000035');
    expect(plainDecimal(1.25e-10)).toBe('0.000000000125');
    expect(plainDecimal(1e21)).toBe('1000000000000000000000');
    expect(plainDecimal(1.5e22)).toBe('15000000000000000000000');
    expect(plainDecimal(2.5)).toBe('2.5');
    expect(plainDecimal(-0)).toBe('0');
    expect(plainDecimal(42)).toBe('42');
    for (const x of [2e-5, 4e-6, -3.5e-7, 1.25e-10, 1e21, 123.456, 6e-6]) expect(Number(plainDecimal(x))).toBe(x);
    for (const x of [Infinity, NaN]) expect(() => plainDecimal(x)).toThrow(/finite/);
  });

  it('escapes quotes and backslashes and refuses line breaks and control characters', () => {
    expect(str("it's \\ ok")).toBe("'it\\'s \\\\ ok'");
    for (const bad of ['a\nCREATE (:HEAD {})', 'a\rb', 'tab\there', 'nul\u0000', 'ls ']) expect(() => str(bad)).toThrow(/control character/);
    expect(() => create('PART', { 'bad key': 1 })).toThrow(/key/);
    expect(() => create('PART)-[:x]->(', { a: 1 })).toThrow(/label/);
  });

  it('bounds gql_read with LIMIT 1 to 500', () => {
    expect(readQuery({ label: 'EVT', orderBy: 'seq', fields: ['hash'], limit: 5, after: 3 })).toBe('MATCH (n:EVT) WHERE n.seq > 3 RETURN n.seq, n.hash ORDER BY n.seq LIMIT 5');
    for (const limit of [0, 501, 2.5]) expect(() => readQuery({ label: 'EVT', orderBy: 'seq', fields: [], limit })).toThrow(/LIMIT/);
  });
});

describe('config/memnet.json', () => {
  const pinned = (over: Partial<MemnetConfig['version_pin']> = {}): MemnetConfig => ({
    ...readMemnetConfig(),
    gateway: { host: '100.64.0.5', port: 7411, credential_env: 'DATUMLEAF_MEMNET_CREDENTIAL', timeout_ms: 10000 },
    version_pin: { kind: 'commit', ref: 'f'.repeat(40), requires: [343, 344, 346], evidence: 'gh api repos/chouswei/MemNet/compare/...: behind_by 0', ...over },
  });

  it('records the required server settings, durable writes and TCP', () => {
    const c = readMemnetConfig();
    expect(c.server_settings).toEqual({ MEMNET_PERSIST: 'full', MEMNET_SAVE_ON_EXPIRE: '1', MEMNET_RELOAD_EXPIRED: '1' });
    expect(c).toMatchObject({ durable_writes: true, transport: 'http', gateway: { host: '127.0.0.1', port: 18770, path: '/gateway' } });
    expect(c.version_pin.requires).toEqual([343, 344, 346]);
  });

  it('is refused loudly while the version pin is a placeholder', () => {
    const c = readMemnetConfig();
    if (c.version_pin.kind !== 'UNSET') return; // once the pin is set, the checks below cover it
    expect(() => loadMemnetConfig()).toThrow(MemnetConfigError);
    expect(() => loadMemnetConfig()).toThrow(/version pin is not set yet/);
  });

  it('accepts a set pin with evidence, and refuses a malformed one', () => {
    expect(memnetConfigProblems(pinned())).toEqual([]);
    expect(memnetConfigProblems(pinned({ kind: 'release', ref: 'v0.23.0' }))).toEqual([]);
    expect(pinProblems(pinned({ kind: 'release', ref: 'master' }).version_pin).join()).toMatch(/release tag/);
    expect(pinProblems(pinned({ ref: 'abc123' }).version_pin).join()).toMatch(/40-digit/);
    expect(pinProblems(pinned({ requires: [343, 346] }).version_pin).join()).toMatch(/#344/);
    expect(pinProblems(pinned({ evidence: null }).version_pin).join()).toMatch(/evidence/);
    expect(memnetConfigProblems({ ...pinned(), durable_writes: false }).join()).toMatch(/durable/);
    expect(memnetConfigProblems({ ...pinned(), server_settings: { MEMNET_PERSIST: 'off' } }).join()).toMatch(/MEMNET_PERSIST.*MEMNET_SAVE_ON_EXPIRE.*MEMNET_RELOAD_EXPIRED/);
  });

  it('refuses any transport but HTTP, and a gateway path without a leading slash', () => {
    expect(memnetConfigProblems({ ...pinned(), transport: 'tcp' as MemnetConfig['transport'] }).join()).toMatch(/transport must be "http"/);
    expect(memnetConfigProblems(pinned()).join()).not.toMatch(/transport/);
    const c = pinned();
    expect(memnetConfigProblems({ ...c, gateway: { ...c.gateway, path: 'gateway' } }).join()).toMatch(/gateway.path/);
  });
});

describe('product gateway transport', () => {
  let gw: FakeGateway;
  beforeEach(async () => { gw = await new FakeGateway(CRED).start(); });
  afterEach(async () => gw.stop());

  it('reads the credential from the environment and names only the variable when it is missing', () => {
    expect(credentialFromEnv('X_CRED', { X_CRED: ' s3cret ' })).toBe('s3cret');
    expect(() => credentialFromEnv('X_CRED', {})).toThrow(/X_CRED/);
  });

  it('refuses a wrong credential without ever showing a credential', async () => {
    const t = new HttpGatewayTransport({ host: '127.0.0.1', port: gw.port, credential: 'wrong-credential-xyz' });
    const err = await t.call(['session', 'limits', '--session', 'mn_00000000']).catch((e) => e);
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.code).toBe('refused');
    expect(`${err.message} ${String(t)} ${JSON.stringify(t)}`).not.toMatch(/wrong-credential-xyz|fake-product-credential/);
    await t.close();
  });

  it('is refused serve and admin by the gateway', async () => {
    const t = new HttpGatewayTransport({ host: '127.0.0.1', port: gw.port, credential: CRED });
    for (const cmd of ['serve', 'admin']) await expect(t.call([cmd])).rejects.toThrow(/refused/);
    await t.close();
  });

  it('sends one HTTP POST /gateway with a JSON content type, the bearer header, and only args and stdin in the body', async () => {
    const t = new HttpGatewayTransport({ host: '127.0.0.1', port: gw.port, credential: CRED });
    await t.call(['session', 'limits', '--session', 'mn_00000000']);
    await t.call(['mutate', '--session', 'mn_00000000', '--stdin'], 'CREATE (:A {id: 1})\n');
    await t.close();
    expect(gw.seen).toHaveLength(2);
    const [a, b] = gw.seen;
    expect(a).toMatchObject({ method: 'POST', url: '/gateway' });
    expect(a.headers['content-type']).toBe('application/json');
    expect(a.headers.authorization).toBe(`Bearer ${CRED}`);
    expect(JSON.parse(a.body)).toEqual({ args: ['session', 'limits', '--session', 'mn_00000000'] });
    expect(JSON.parse(b.body)).toEqual({ args: ['mutate', '--session', 'mn_00000000', '--stdin'], stdin: 'CREATE (:A {id: 1})\n' });
    expect(a.body).not.toContain(CRED);
    expect(b.body).not.toMatch(/auth|Bearer/);
  });

  it('uses the configured path', async () => {
    const t = new HttpGatewayTransport({ host: '127.0.0.1', port: gw.port, path: '/elsewhere', credential: CRED });
    await expect(t.call(['version'])).rejects.toMatchObject({ code: 'protocol', message: expect.stringContaining('HTTP 404') });
    expect(gw.seen[0].url).toBe('/elsewhere');
    await t.close();
  });

  it('returns the engine exit code and lines as they are, also when the exit code is not 0', async () => {
    const t = new HttpGatewayTransport({ host: '127.0.0.1', port: gw.port, credential: CRED });
    const r = await t.call(['session', 'limits', '--session', 'mn_00000000']);
    expect(r.exit).toBe(1);
    expect(r.stderr).toMatch(/session_not_found/);
    await t.close();
  });

  it('maps the desk refusals and statuses to errors without showing the body or the credential', async () => {
    const t = new HttpGatewayTransport({ host: '127.0.0.1', port: gw.port, credential: CRED });
    const cases: Array<[number, string, string]> = [
      [400, 'refused', 'gateway_bad_request'],
      [401, 'refused', 'gateway_auth'],
      [403, 'refused', 'gateway_forbidden_session'],
      [409, 'refused', 'gateway_backend_version_mismatch'],
      [413, 'refused', 'gateway_body_too_large'],
      [502, 'unreachable', 'gateway_backend_unreachable'],
    ];
    for (const [status, code, gcode] of cases) {
      gw.forceStatus = { status, body: JSON.stringify({ exit_code: 2, stdout: '', stderr: `${gcode}|SECRET-DETAIL ${CRED}\n` }) };
      const err = await t.call(['version']).catch((e) => e);
      expect(err).toBeInstanceOf(GatewayError);
      expect(err.code).toBe(code);
      expect(err.message).toContain(`HTTP ${status} ${gcode}`);
      expect(err.message).not.toMatch(/SECRET-DETAIL|fake-product-credential/);
    }
    for (const status of [404, 500, 503]) {
      gw.forceStatus = { status, body: '<html>proxy page</html>' };
      await expect(t.call(['version'])).rejects.toMatchObject({ code: 'protocol', message: expect.stringContaining(`HTTP ${status}`) });
    }
    gw.forceStatus = { status: 200, body: 'not json' };
    await expect(t.call(['version'])).rejects.toMatchObject({ code: 'protocol' });
    gw.forceStatus = { status: 200, body: JSON.stringify({ exit: 0, stdout: '', stderr: '' }) };
    await expect(t.call(['version'])).rejects.toMatchObject({ code: 'protocol' });
    await t.close();
  });

  it('times out when the desk does not answer, and refuses calls after close', async () => {
    const stalled = http.createServer(() => undefined);
    await new Promise<void>((r) => stalled.listen(0, '127.0.0.1', r));
    const t = new HttpGatewayTransport({ host: '127.0.0.1', port: (stalled.address() as AddressInfo).port, credential: CRED, timeoutMs: 100 });
    await expect(t.call(['version'])).rejects.toMatchObject({ code: 'timeout' });
    await t.close();
    await expect(t.call(['version'])).rejects.toMatchObject({ code: 'closed' });
    stalled.closeAllConnections();
    await new Promise<void>((r) => stalled.close(() => r()));
  });

  it('reconnects after the connection drops, and reports an unreachable gateway', async () => {
    const t = new HttpGatewayTransport({ host: '127.0.0.1', port: gw.port, credential: CRED });
    expect((await t.call(['session', 'limits', '--session', 'mn_00000000'])).stderr).toMatch(/session_not_found/);
    gw.dropConnections();
    await new Promise((r) => setTimeout(r, 20));
    expect((await t.call(['session', 'limits', '--session', 'mn_00000000'])).exit).toBe(1);
    await t.close();
    await gw.stop();
    const t2 = new HttpGatewayTransport({ host: '127.0.0.1', port: gw.port, credential: CRED, timeoutMs: 500 });
    await expect(t2.call(['session', 'limits'])).rejects.toMatchObject({ code: 'unreachable' });
    await t2.close();
    gw = await new FakeGateway(CRED).start();
  });
});

describe('MemnetClient', () => {
  let gw: FakeGateway;
  let client: MemnetClient;
  beforeEach(async () => {
    gw = await new FakeGateway(CRED).start();
    client = new MemnetClient({ transport: new HttpGatewayTransport({ host: '127.0.0.1', port: gw.port, credential: CRED }), pageSize: 2 });
  });
  afterEach(async () => { await client.close(); await gw.stop(); });

  it('opens a session and gets the id MemNet minted', async () => {
    const sid = await client.openSession(PART_SESSION_MAP);
    expect(sid).toMatch(/^mn_[0-9a-f]{8}$/);
    expect(await client.rowCount(sid)).toBe(0);
  });

  it('sends every write as mutate --durable and resolves once it is acknowledged', async () => {
    const sid = await client.openSession(PART_SESSION_MAP);
    await client.mutate(sid, [create('EVT', { seq: 1, type: 'create', ts: 't', key_id: '', hash: 'h1', prev_hash: 'p', ev_b64: b64({ a: 1 }) })]);
    const call = gw.memnet.calls.at(-1)!;
    expect(call.args).toEqual(['mutate', '--session', sid, '--stdin', '--durable']);
    expect(await client.rowCount(sid)).toBe(1);
  });

  it('treats durable_failed as a failure even when the reply exits 0', async () => {
    // the fake gateway always exits 1 with durable_failed; a stub transport shows the stderr check on its own
    const stub = new MemnetClient({ transport: { call: async () => ({ exit: 0, stdout: '', stderr: 'error: durable_failed (in RAM, not on disk)\n' }), close: async () => undefined } as unknown as HttpGatewayTransport });
    const line = create('EVT', { seq: 1, type: 'x', ts: 't', key_id: '', hash: 'h', prev_hash: 'p', ev_b64: '' });
    await expect(stub.mutate('mn_00000000', [line])).rejects.toMatchObject({ code: 'durable_failed' });
  });

  it('treats durable_failed and durable_unavailable as failures', async () => {
    const sid = await client.openSession(PART_SESSION_MAP);
    const line = create('EVT', { seq: 1, type: 'x', ts: 't', key_id: '', hash: 'h', prev_hash: 'p', ev_b64: '' });
    gw.memnet.failNext((a) => a[0] === 'mutate', 'error: durable_failed (in RAM, not on disk)');
    await expect(client.mutate(sid, [line])).rejects.toMatchObject({ code: 'durable_failed' });
    gw.memnet.persist = false;
    await expect(client.mutate(sid, [line])).rejects.toMatchObject({ code: 'durable_unavailable' });
  });

  it('runs a bounded gql_read that returns the chosen fields, and pages through every row', async () => {
    const sid = await client.openSession(PART_SESSION_MAP);
    await client.mutate(sid, [1, 2, 3, 4, 5].map((seq) => create('EVT', { seq, type: `t${seq}`, ts: 't', key_id: 'k', hash: `h${seq}`, prev_hash: 'p', ev_b64: '' })));
    const rows = await client.gqlRead(sid, { label: 'EVT', orderBy: 'seq', fields: ['hash'], limit: 2, after: 1 });
    expect(rows).toEqual([{ seq: 2, hash: 'h2' }, { seq: 3, hash: 'h3' }]);
    expect(gw.memnet.calls.at(-1)!.stdin).toMatch(/LIMIT 2\n$/);
    expect((await client.readAll(sid, { label: 'EVT', orderBy: 'seq', fields: ['type'] })).map((r) => r.type)).toEqual(['t1', 't2', 't3', 't4', 't5']);
  });

  it('refuses a batch whose guard matches nothing, writing nothing', async () => {
    const sid = await client.openSession(PART_SESSION_MAP);
    await client.mutate(sid, [create('HEAD', { part_id: 'ex.ex1', n_events: 0, last_seq: 0, last_hash: 'z', n_writes: 1, n_current: 0 })]);
    const err = await client.mutate(sid, [
      create('EVT', { seq: 9, type: 'x', ts: 't', key_id: '', hash: 'h', prev_hash: 'p', ev_b64: '' }),
      matchSet('HEAD', { part_id: 'ex.ex1', n_writes: 7 }, { n_writes: 8 }),
    ]).catch((e) => e);
    expect(err).toBeInstanceOf(MemnetError);
    expect(await client.rowCount(sid)).toBe(1);
  });

  it('gets a parse error from MemNet for a number in scientific notation (the fake behaves like MemNet here)', async () => {
    const sid = await client.openSession(PART_SESSION_MAP);
    await expect(client.mutate(sid, ["CREATE (:EVT {seq:2e-05,type:'x'})"])).rejects.toMatchObject({ code: 'parse_error' });
    await client.mutate(sid, [create('EVT', { seq: 2e-5, type: 'x' })]);
    expect(await client.gqlRead(sid, { label: 'EVT', orderBy: 'seq', fields: ['type'], limit: 1 })).toEqual([{ seq: 0.00002, type: 'x' }]);
  });

  it('reports a missing session', async () => {
    await expect(client.rowCount('mn_0000abcd')).rejects.toMatchObject({ code: 'session_not_found' });
    await expect(client.mutate('not-a-session', ['x'])).rejects.toThrow(/session id/);
  });
});

describe('MemnetStore', () => {
  let dir: string;
  let mapDir: string;
  let gw: FakeGateway;
  let client: MemnetClient;
  let map: SessionMap;
  let s: MemnetStore;
  beforeEach(async () => {
    dir = makeStore();
    mapDir = mkdtempSync(path.join(os.tmpdir(), 'datumleaf-memnet-'));
    gw = await new FakeGateway(CRED).start();
    client = new MemnetClient({ transport: new HttpGatewayTransport({ host: '127.0.0.1', port: gw.port, credential: CRED }) });
    map = SessionMap.open(path.join(mapDir, 'sessions.json'));
    s = new MemnetStore(client, map);
    await s.importData(loadData(dir));
  });
  afterEach(async () => {
    await client.close();
    await gw.stop();
    for (const d of [dir, mapDir]) rmSync(d, { recursive: true, force: true });
  });

  const mutateText = () => gw.memnet.calls.filter((c) => c.args[0] === 'mutate').map((c) => c.stdin ?? '').join('');

  it('loads one session per part plus one catalog session, and records them in the session map', async () => {
    expect(gw.memnet.sessions.size).toBe(4);
    expect(map.list().map((e) => e.part_id)).toEqual(['ex.ex1000', 'ex.ex1100', 'ex.ex2000']);
    expect(map.getCatalog()?.session_id).toMatch(/^mn_[0-9a-f]{8}$/);
    expect(JSON.parse(readFileSync(path.join(mapDir, 'sessions.json'), 'utf8')).parts['ex.ex1000'].last_seq).toBe(2);
    expect(mutateText()).not.toMatch(/-\[|\]->/); // no edges
    expect(gw.memnet.calls.filter((c) => c.args[0] === 'mutate').every((c) => c.args.includes('--durable'))).toBe(true);
  });

  it('reads a part back byte-identical to its file', async () => {
    for (const file of ['data/parts/ex/ex1000.json', 'data/parts/ex/ex1100.json', 'data/parts/ex/ex2000.json']) {
      const text = readFileSync(path.join(dir, file), 'utf8');
      const id = JSON.parse(text).part.id;
      const back = await s.readPart(id);
      expect(back?.file).toBe(file);
      expect(JSON.stringify(back!.data, null, 2) + '\n').toBe(text);
    }
  });

  it('lists the parts and sources from the catalog session', async () => {
    const c = await s.readCatalog();
    expect(c.parts.map((p) => [p.part_id, p.file])).toEqual([['ex.ex1000', 'data/parts/ex/ex1000.json'], ['ex.ex1100', 'data/parts/ex/ex1100.json'], ['ex.ex2000', 'data/parts/ex/ex2000.json']]);
    expect(c.sources.map((x) => [x.file, x.data.document_id])).toEqual([['data/sources/ex-ds-1.json', 'ex-ds-1']]);
    expect(JSON.stringify(c.sources[0].data, null, 2) + '\n').toBe(readFileSync(path.join(dir, 'data/sources/ex-ds-1.json'), 'utf8'));
  });

  it('writes SI values as plain decimals and keeps free text out of the statements', async () => {
    const text = mutateText();
    expect(text).toMatch(/typ_si:0\.000004,/); // REC1100 typ 4 ppm/K
    expect(text).not.toMatch(/[:,=] ?-?\d+(\.\d+)?[eE][-+]?\d/); // no scientific notation in any value
    const file = (await s.readPart('ex.ex1000'))!;
    const nasty = "it's a note'}) CREATE (:HEAD {part_id:'x'}) //\\";
    const rec2 = { ...REC0, version: 2, notes: [nasty] };
    const ev = nextEvent((await s.readEvents()).at(-1), { ...edit(principal('bob', 'gpt'), REC0, 1), ts: new Date().toISOString() }, signerFor('bob'));
    const part: LoadedFile<PartFile> = { file: file.file, data: { ...file.data, records: [rec2] } };
    const r = await s.append({ events: [ev], parts: [part], expected: await s.head(), meta: { tool: 't', summary: 's', operator_id: 'bob', run_id: 'r' } });
    expect(r.ok).toBe(true);
    expect((await s.readPart('ex.ex1000'))!.data.records[0].notes).toEqual([nasty]);
    expect(mutateText()).not.toContain('CREATE (:HEAD {part_id:\'x\'})');
    // the old version stays as a REC row that is no longer current
    const sid = map.get('ex.ex1000')!.session_id;
    const recs = await client.readAll(sid, { label: 'REC', orderBy: 'rid', fields: ['version', 'current'] });
    expect(recs.map((x) => [x.version, x.current])).toEqual([[1, 'no'], [2, 'yes']]);
    expect(map.get('ex.ex1000')!.last_seq).toBe(4);
    expect(map.getCatalog()!.last_seq).toBe(4);
  });

  it('treats a part in the catalog without a session as a miss', async () => {
    await map.delete('ex.ex1100');
    await expect(s.readPart('ex.ex1100')).rejects.toMatchObject({ code: 'session_not_found' });
    expect(await s.readPart('ex.nope')).toBeUndefined();
  });

  it('stops taking writes when a part session falls behind the catalog', async () => {
    const file = (await s.readPart('ex.ex1000'))!;
    const ev = nextEvent((await s.readEvents()).at(-1), { ...edit(principal('bob', 'gpt'), REC0, 1), ts: new Date().toISOString() }, signerFor('bob'));
    const partSid = map.get('ex.ex1000')!.session_id;
    gw.memnet.failNext((a) => a[0] === 'mutate' && a.includes(partSid), 'error: durable_failed');
    const r = await s.append({ events: [ev], parts: [{ file: file.file, data: { ...file.data, records: [{ ...REC0, version: 2 }] } }], expected: await s.head(), meta: { tool: 't', summary: 's', operator_id: 'bob', run_id: 'r' } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toMatch(/catalog took audit #4.*rebuild.*part ex\.ex1000/);
    const h = await s.health();
    expect(h).toMatchObject({ readable: true, writable: false });
    expect(h.reason).toMatch(/ex\.ex1000 is behind the catalog/);
  });

  it('reports a MemNet without persistence as not writable', async () => {
    gw.memnet.persist = false;
    expect(await s.health()).toMatchObject({ readable: true, writable: false, reason: PERSIST_OFF_REASON });
  });

  const meta = { tool: 't', summary: 's', operator_id: 'bob', run_id: 'r' };

  /** The audit log as MemNet holds it, read by a fresh store on its own connection. */
  async function heldEvents() {
    const c = new MemnetClient({ transport: new HttpGatewayTransport({ host: '127.0.0.1', port: gw.port, credential: CRED }) });
    try { return await new MemnetStore(c, map).readEvents(); } finally { await c.close(); }
  }

  it('lets exactly one of two stores planned on one head write, across processes (catalog HEAD guard)', async () => {
    const before = await s.readEvents();
    const expected = await s.head();
    const file = (await s.readPart('ex.ex1000'))!;
    const evA = nextEvent(before.at(-1), { ...edit(principal('alice', 'claude'), REC0, 1), ts: new Date().toISOString() }, signerFor('alice'));
    const evB = nextEvent(before.at(-1), { ...edit(principal('bob', 'gpt'), REC0, 1), ts: new Date().toISOString() }, signerFor('bob'));
    const clientB = new MemnetClient({ transport: new HttpGatewayTransport({ host: '127.0.0.1', port: gw.port, credential: CRED }) });
    const b = new MemnetStore(clientB, map);
    // B passes its own stale-head check on the old head; A then writes before B's catalog batch is sent, as another
    // process would. Only the guard in B's catalog batch can refuse B now.
    const send = clientB.mutate.bind(clientB);
    let raced = false;
    clientB.mutate = async (sid, lines) => {
      if (!raced && sid === map.getCatalog()!.session_id) {
        raced = true;
        const ra = await s.append({ events: [evA], parts: [{ file: file.file, data: { ...file.data, records: [{ ...REC0, version: 2 }] } }], expected, meta });
        expect(ra.ok).toBe(true);
      }
      return send(sid, lines);
    };
    try {
      const rb = await b.append({ events: [evB], parts: [{ file: file.file, data: { ...file.data, records: [{ ...REC0, version: 2, notes: ['b'] }] } }], expected, meta });
      expect(raced).toBe(true);
      expect(rb.ok).toBe(false);
      if (!rb.ok) expect(rb.errors.join()).toMatch(/changed since this write was planned/);
    } finally {
      await clientB.close();
    }
    const after = await heldEvents();
    expect(after).toHaveLength(before.length + 1);
    expect(after.at(-1)!.hash).toBe(evA.hash);
    expect(await s.head()).toEqual({ last_seq: evA.seq, last_hash: evA.hash });
  });

  it('runs two overlapping appends on one store in call order, with a continuous chain', async () => {
    const before = await s.readEvents();
    const file = (await s.readPart('ex.ex1000'))!;
    const ev1 = nextEvent(before.at(-1), { ...edit(principal('bob', 'gpt'), REC0, 1), ts: new Date().toISOString() }, signerFor('bob'));
    const ev2 = nextEvent(ev1, { ...edit(principal('bob', 'gpt'), { ...REC0, version: 2 }, 2), ts: new Date().toISOString() }, signerFor('bob'));
    const p1 = s.append({ events: [ev1], parts: [{ file: file.file, data: { ...file.data, records: [{ ...REC0, version: 2 }] } }], expected: await s.head(), meta });
    // planned on the head the first write will produce, and sent before the first has finished
    const p2 = s.append({ events: [ev2], parts: [{ file: file.file, data: { ...file.data, records: [{ ...REC0, version: 3 }] } }], expected: { last_seq: ev1.seq, last_hash: ev1.hash }, meta });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toMatchObject({ ok: true });
    expect(r2).toMatchObject({ ok: true });
    const after = await heldEvents();
    expect(after.map((e) => e.seq)).toEqual([...before.map((e) => e.seq), ev1.seq, ev2.seq]);
    after.forEach((e, i) => {
      expect(e.seq).toBe(i + 1);
      if (i > 0) expect(e.prev_hash).toBe(after[i - 1].hash);
    });
    expect((await s.readPart('ex.ex1000'))!.data.records.map((r) => r.version)).toEqual([3]);
  });

  it('never shows session ids to callers', async () => {
    const out = JSON.stringify([await s.health(), await s.readCatalog(), await s.snapshot()]);
    expect(out).not.toMatch(/mn_[0-9a-f]{8}/);
  });
});


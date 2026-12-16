// Mirror (#19, revised: hybrid SQLite+MemNet, design PR 55): SQLite is the authority; MemNet holds hot parts as a
// cache. ensureLoaded reloads a part from SQLite when it has no mirror row, when the mirror's rev is behind SQLite's, or
// when the session is gone; catchUp reloads hot pending parts. Cases with a fake MirrorTarget, then MemnetMirrorTarget
// against the fake MemNet gateway (test/fixtures/fake-memnet.ts). MemNet itself is not installed here. Fake data only.
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  loadData, nextEvent,
  type EventBody, type HistoryEvent, type LoadedFile, type PartFile, type SpecRecord, type StoreWrite,
} from '../src/core/index.js';
import { MemnetClient, PART_SESSION_MAP, HttpGatewayTransport, unb64, type GatewayReply, type MemnetTransport } from '../src/memnet/index.js';
import { MemnetMirrorTarget } from '../src/memnet/mirror-target.js';
import { partSessionBatch, readPartSession } from '../src/memnet/store.js';
import { Mirror, type EnsureResult, type MirrorTarget } from '../src/service/mirror.js';
import { SqliteStore } from '../src/sqlite/store.js';
import { edit, principal } from './fixtures/factory.js';
import { FakeGateway } from './fixtures/fake-memnet.js';
import { signerFor } from './fixtures/keys.js';
import { REC0, REC1100, makeStore } from './fixtures/store.js';

const CRED = 'fake-product-credential-mirror';
const T0 = Date.parse('2030-01-01T09:00:00.000Z'); // later than the fixture's events
const FIXTURE_HEAD = 3; // the fixture holds 3 audit events (test/fixtures/store.ts)
const PARTS = ['ex.ex1000', 'ex.ex1100', 'ex.ex2000'];
const bobP = principal('bob', 'gpt');
const meta = { tool: 'mirror-test', summary: 'mirror test write', operator_id: 'bob', run_id: 'run-bob' };

let dir: string;
let dbDir: string;
let store: SqliteStore;

beforeEach(async () => {
  dir = makeStore();
  dbDir = mkdtempSync(path.join(os.tmpdir(), 'datumleaf-mirror-'));
  store = SqliteStore.open(path.join(dbDir, 'datumleaf.db'));
  await store.importData(loadData(dir));
});
afterEach(() => {
  try { store.close(); } catch { /* already closed */ }
  for (const d of [dir, dbDir]) rmSync(d, { recursive: true, force: true });
});

/** A committed write that edits `rec` (the only record of `partId`) to its next version, on the current head. */
async function editPart(partId: string, rec: SpecRecord, note: string): Promise<void> {
  const file = (await store.readPart(partId))!;
  const base = file.data.records[0].version;
  const part: LoadedFile<PartFile> = { file: file.file, data: { ...file.data, records: [{ ...rec, version: base + 1, notes: [note] }] } };
  const last: HistoryEvent | undefined = (await store.readEvents()).at(-1);
  const body: EventBody = { ...edit(bobP, { ...rec, version: base }, base), ts: new Date(T0).toISOString() };
  const w: StoreWrite = { events: [nextEvent(last, body, signerFor('bob'))], parts: [part], expected: await store.head(), meta };
  const r = await store.append(w);
  expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
}
const editEx1000 = (note = 'edited by the mirror suite') => editPart('ex.ex1000', REC0, note);
const editEx1100 = (note = 'edited by the mirror suite') => editPart('ex.ex1100', REC1100, note);

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** A fake MemNet side: mints session ids, holds what it loaded, can fail or hold a load. */
class FakeTarget implements MirrorTarget {
  readonly loaded: { partId: string; sid: string; part: LoadedFile<PartFile>; events: HistoryEvent[]; rev: number }[] = [];
  readonly held = new Set<string>();
  readonly holdsCalls: string[] = [];
  /** part ids whose load rejects */
  readonly failFor = new Set<string>();
  /** when set, holds() rejects with this error */
  holdsError: Error | undefined;
  /** when set, each load waits for it before answering */
  gate: Promise<void> | undefined;
  private n = 0;

  async load(part: LoadedFile<PartFile>, events: HistoryEvent[], rev: number): Promise<string> {
    const partId = part.data.part.id;
    if (this.gate) await this.gate;
    if (this.failFor.has(partId)) throw new Error(`fake MemNet refused the load of ${partId}`);
    const sid = `fake-session-${++this.n}`;
    this.loaded.push({ partId, sid, part: structuredClone(part), events: structuredClone(events), rev });
    this.held.add(sid);
    return sid;
  }

  async holds(sessionId: string): Promise<boolean> {
    this.holdsCalls.push(sessionId);
    if (this.holdsError) throw this.holdsError;
    return this.held.has(sessionId);
  }
}

const okResult = (r: EnsureResult) => {
  expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
  return r as Extract<EnsureResult, { ok: true }>;
};

describe('Mirror.ensureLoaded (fake target)', () => {
  let target: FakeTarget;
  let mirror: Mirror;
  beforeEach(() => {
    target = new FakeTarget();
    mirror = new Mirror(store, target);
  });

  it('loads a part with no mirror row from SQLite: the part, its events and its rev, and records the mirror', async () => {
    expect(await store.mirrorOf('ex.ex1000')).toBeUndefined();
    const r = okResult(await mirror.ensureLoaded('ex.ex1000'));
    expect(r).toEqual({ ok: true, session_id: 'fake-session-1', rev: 1, loaded: true });
    expect(mirror.loads).toBe(1);
    expect(target.loaded).toHaveLength(1);
    const l = target.loaded[0];
    expect(l.part).toEqual(await store.readPart('ex.ex1000'));
    expect(l.events).toEqual(await store.readEvents('ex.ex1000'));
    expect(l.rev).toBe(await store.partRev('ex.ex1000'));
    expect(await store.mirrorOf('ex.ex1000')).toEqual({ session_id: 'fake-session-1', rev: 1 });
    expect(await store.hot()).toEqual(['ex.ex1000']);
  });

  it('does not load again while the target holds the session at the current rev', async () => {
    okResult(await mirror.ensureLoaded('ex.ex1100'));
    const again = okResult(await mirror.ensureLoaded('ex.ex1100'));
    expect(again).toEqual({ ok: true, session_id: 'fake-session-1', rev: 1, loaded: false });
    expect(mirror.loads).toBe(1);
    expect(target.holdsCalls).toContain('fake-session-1');
  });

  it('reloads when the target no longer holds the session (expired or evicted)', async () => {
    okResult(await mirror.ensureLoaded('ex.ex1000'));
    target.held.delete('fake-session-1');
    const r = okResult(await mirror.ensureLoaded('ex.ex1000'));
    expect(r).toEqual({ ok: true, session_id: 'fake-session-2', rev: 1, loaded: true });
    expect(mirror.loads).toBe(2);
    expect(await store.mirrorOf('ex.ex1000')).toEqual({ session_id: 'fake-session-2', rev: 1 });
  });

  it('gives two concurrent misses for one part one load', async () => {
    const gate = deferred();
    target.gate = gate.promise;
    const a = mirror.ensureLoaded('ex.ex1000');
    const b = mirror.ensureLoaded('ex.ex1000');
    await new Promise((res) => setTimeout(res, 20));
    gate.resolve();
    const [ra, rb] = (await Promise.all([a, b])).map(okResult);
    expect(target.loaded).toHaveLength(1);
    expect(mirror.loads).toBe(1);
    expect(ra.session_id).toBe('fake-session-1');
    expect(rb.session_id).toBe('fake-session-1');
    expect(ra.rev).toBe(1);
    expect(rb.rev).toBe(1);
    // once it has landed, a third call finds it loaded
    target.gate = undefined;
    expect(okResult(await mirror.ensureLoaded('ex.ex1000')).loaded).toBe(false);
    expect(mirror.loads).toBe(1);
  });

  it('loads two different parts missed at once separately', async () => {
    const [a, b] = await Promise.all([mirror.ensureLoaded('ex.ex1000'), mirror.ensureLoaded('ex.ex1100')]);
    okResult(a);
    okResult(b);
    expect(target.loaded.map((l) => l.partId).sort()).toEqual(['ex.ex1000', 'ex.ex1100']);
    expect(mirror.loads).toBe(2);
  });

  it('reloads before answering when a write bumped the part rev past the mirror rev, even though the session is held', async () => {
    okResult(await mirror.ensureLoaded('ex.ex1000'));
    await editEx1000();
    expect(await store.partRev('ex.ex1000')).toBe(2);
    const r = okResult(await mirror.ensureLoaded('ex.ex1000'));
    expect(r).toEqual({ ok: true, session_id: 'fake-session-2', rev: 2, loaded: true });
    expect(mirror.loads).toBe(2);
    const l = target.loaded.at(-1)!;
    expect(l.rev).toBe(2);
    expect(l.part).toEqual(await store.readPart('ex.ex1000'));
    expect(l.part.data.records[0].version).toBe(2);
    expect(l.events).toEqual(await store.readEvents('ex.ex1000'));
    expect(await store.mirrorOf('ex.ex1000')).toEqual({ session_id: 'fake-session-2', rev: 2 });
  });

  it('a target error on load gives ok false, retryable true, and records nothing', async () => {
    target.failFor.add('ex.ex1000');
    const r = await mirror.ensureLoaded('ex.ex1000');
    expect(r).toMatchObject({ ok: false, retryable: true });
    if (!r.ok) expect(r.error).toMatch(/refused the load/);
    expect(await store.mirrorOf('ex.ex1000')).toBeUndefined();
    expect(await store.hot()).toEqual([]);
  });

  it('a target error on a reload keeps the old mirror row; the next call loads once the target is back', async () => {
    okResult(await mirror.ensureLoaded('ex.ex1000'));
    await editEx1000();
    target.failFor.add('ex.ex1000');
    expect(await mirror.ensureLoaded('ex.ex1000')).toMatchObject({ ok: false, retryable: true });
    expect(await store.mirrorOf('ex.ex1000')).toEqual({ session_id: 'fake-session-1', rev: 1 });
    target.failFor.clear();
    expect(okResult(await mirror.ensureLoaded('ex.ex1000'))).toMatchObject({ rev: 2, loaded: true });
    expect(await store.mirrorOf('ex.ex1000')).toMatchObject({ rev: 2 });
  });

  it('a target error from holds gives ok false, retryable true, and records nothing', async () => {
    okResult(await mirror.ensureLoaded('ex.ex1100'));
    target.holdsError = new Error('fake MemNet unreachable');
    const r = await mirror.ensureLoaded('ex.ex1100');
    expect(r).toMatchObject({ ok: false, retryable: true });
    expect(await store.mirrorOf('ex.ex1100')).toEqual({ session_id: 'fake-session-1', rev: 1 });
  });

  it('a caller that joins a load started before a write gets ok at the new rev, never the older one', async () => {
    const gate = deferred();
    target.gate = gate.promise;
    const a = mirror.ensureLoaded('ex.ex1000'); // reads rev 1, then waits in load
    await new Promise((res) => setTimeout(res, 20));
    expect(target.loaded).toHaveLength(0);
    await editEx1000('written while the load was in flight');
    expect(await store.partRev('ex.ex1000')).toBe(2);
    const b = mirror.ensureLoaded('ex.ex1000'); // starts after the write, while the rev-1 load is in flight
    gate.resolve();
    target.gate = undefined;
    const rb = okResult(await b);
    expect(rb.rev).toBe(2);
    const held = target.loaded.find((l) => l.sid === rb.session_id)!;
    expect(held, 'the session b names was loaded').toBeDefined();
    expect(held.rev).toBe(2);
    expect(held.part).toEqual(await store.readPart('ex.ex1000'));
    expect(held.part.data.records[0].notes).toEqual(['written while the load was in flight']);
    expect(held.events).toEqual(await store.readEvents('ex.ex1000'));
    // the caller that started first may answer at the rev it read, but only with what that rev holds
    const ra = okResult(await a);
    const heldA = target.loaded.find((l) => l.sid === ra.session_id)!;
    expect(heldA.rev).toBe(ra.rev);
    expect(await store.mirrorOf('ex.ex1000')).toEqual({ session_id: rb.session_id, rev: 2 });
  });

  /** Make the first call of `method` for ex.ex1000 commit a write before it reads, as if the write landed between reads. */
  function writeBefore(method: 'readPart' | 'readEvents', note: string) {
    const orig = store[method].bind(store) as (id?: string) => Promise<unknown>;
    let fired = false;
    (store as any)[method] = async (id?: string) => {
      if (!fired && id === 'ex.ex1000') {
        fired = true;
        await editEx1000(note);
      }
      return orig(id);
    };
    return () => fired;
  }

  for (const method of ['readPart', 'readEvents'] as const) {
    it(`a write that lands before ${method} is not loaded under the older rev: the loaded rev matches the part and events read`, async () => {
      const fired = writeBefore(method, `written before ${method}`);
      const r = okResult(await mirror.ensureLoaded('ex.ex1000'));
      expect(fired()).toBe(true);
      expect(await store.partRev('ex.ex1000')).toBe(2);
      expect(r.rev).toBe(2);
      for (const l of target.loaded) {
        // every load sent the part and events that its rev holds
        expect(l.part.data.records[0].version, `load ${l.sid}`).toBe(l.rev);
        expect(l.events.length, `load ${l.sid}`).toBe((await store.readEvents('ex.ex1000')).length - (2 - l.rev));
      }
      const l = target.loaded.find((x) => x.sid === r.session_id)!;
      expect(l.part).toEqual(await store.readPart('ex.ex1000'));
      expect(l.events).toEqual(await store.readEvents('ex.ex1000'));
      expect(await store.mirrorOf('ex.ex1000')).toEqual({ session_id: r.session_id, rev: 2 });
    });
  }

  it('answers ok false for a part SQLite does not hold, loading nothing', async () => {
    const r = await mirror.ensureLoaded('ex.nope');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/unknown part/);
    expect(mirror.loads).toBe(0);
    expect(await store.mirrorOf('ex.nope')).toBeUndefined();
  });
});

describe('Mirror.catchUp (fake target)', () => {
  let target: FakeTarget;
  let mirror: Mirror;
  beforeEach(async () => {
    target = new FakeTarget();
    mirror = new Mirror(store, target);
    await store.setMirroredSeq(FIXTURE_HEAD);
  });

  it('reloads hot pending parts, leaves cold parts alone, and advances mirroredSeq to the head', async () => {
    okResult(await mirror.ensureLoaded('ex.ex1000')); // hot; ex.ex1100 stays cold
    await editEx1000();
    await editEx1100();
    expect(await store.pendingMirror()).toEqual(['ex.ex1000', 'ex.ex1100']);
    const before = mirror.loads;
    const r = await mirror.catchUp();
    expect(r).toEqual({ reloaded: ['ex.ex1000'], failed: [], mirrored_seq: FIXTURE_HEAD + 2 });
    expect(mirror.loads).toBe(before + 1);
    expect(target.loaded.at(-1)).toMatchObject({ partId: 'ex.ex1000', rev: 2 });
    expect(await store.mirroredSeq()).toBe(FIXTURE_HEAD + 2);
    expect(await store.pendingMirror()).toEqual([]);
    expect(await store.mirrorOf('ex.ex1000')).toMatchObject({ rev: 2 });
    expect(await store.mirrorOf('ex.ex1100')).toBeUndefined();
    expect(target.loaded.some((l) => l.partId === 'ex.ex1100')).toBe(false);
  });

  it('with nothing pending reloads nothing', async () => {
    okResult(await mirror.ensureLoaded('ex.ex1000'));
    const before = mirror.loads;
    expect(await mirror.catchUp()).toEqual({ reloaded: [], failed: [], mirrored_seq: FIXTURE_HEAD });
    expect(mirror.loads).toBe(before);
  });

  it('keeps a failed hot part pending and does not advance mirroredSeq past it; a later catchUp finishes', async () => {
    okResult(await mirror.ensureLoaded('ex.ex1000'));
    okResult(await mirror.ensureLoaded('ex.ex1100'));
    await editEx1000();
    await editEx1100();
    target.failFor.add('ex.ex1100');
    const r = await mirror.catchUp();
    expect(r.reloaded).toEqual(['ex.ex1000']);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0].part_id).toBe('ex.ex1100');
    expect(r.failed[0].error).toMatch(/refused the load/);
    expect(r.mirrored_seq).toBe(FIXTURE_HEAD);
    expect(await store.mirroredSeq()).toBe(FIXTURE_HEAD);
    expect(await store.pendingMirror()).toContain('ex.ex1100');
    expect(await store.mirrorOf('ex.ex1100')).toEqual({ session_id: 'fake-session-2', rev: 1 });

    target.failFor.clear();
    const r2 = await mirror.catchUp();
    expect(r2.failed).toEqual([]);
    expect(r2.reloaded).toContain('ex.ex1100');
    expect(r2.mirrored_seq).toBe(FIXTURE_HEAD + 2);
    expect(await store.mirroredSeq()).toBe(FIXTURE_HEAD + 2);
    expect(await store.pendingMirror()).toEqual([]);
    expect(await store.mirrorOf('ex.ex1100')).toMatchObject({ rev: 2 });
  });
});

/** A transport whose gateway can be swapped, as when MemNet is killed and comes back on another port. */
class SwitchTransport implements MemnetTransport {
  constructor(public inner: HttpGatewayTransport) {}
  call(args: string[], stdin?: string): Promise<GatewayReply> {
    return this.inner.call(args, stdin);
  }
  close(): Promise<void> {
    return this.inner.close();
  }
}

const tcp = (gw: FakeGateway) => new HttpGatewayTransport({ host: '127.0.0.1', port: gw.port, credential: CRED, timeoutMs: 2000 });

describe('MemnetMirrorTarget against the fake MemNet', () => {
  let gw: FakeGateway;
  let transport: SwitchTransport;
  let client: MemnetClient;
  let target: MemnetMirrorTarget;
  let mirror: Mirror;
  beforeEach(async () => {
    gw = await new FakeGateway(CRED).start();
    transport = new SwitchTransport(tcp(gw));
    client = new MemnetClient({ transport, pageSize: 2 });
    target = new MemnetMirrorTarget(client);
    mirror = new Mirror(store, target);
  });
  afterEach(async () => {
    await client.close();
    await gw.stop();
  });

  /** What MemNet holds for the part, read back from the session the mirror recorded. */
  async function memnetHolds(partId: string) {
    const m = await store.mirrorOf(partId);
    expect(m, `${partId} has a mirror row`).toBeDefined();
    return target.readBack(m!.session_id, partId);
  }

  const sqliteHolds = async (partId: string) => ({ part: await store.readPart(partId), rev: await store.partRev(partId) });

  async function eventsInSession(sid: string): Promise<HistoryEvent[]> {
    const rows = await client.readAll(sid, { label: 'EVT', orderBy: 'seq', fields: ['ev_b64'] });
    return rows.map((r) => unb64<HistoryEvent>(r.ev_b64));
  }

  it('partSessionBatch and readPartSession round-trip a part and its rev', async () => {
    const data = loadData(dir);
    for (const [i, f] of data.parts.entries()) {
      const id = f.data.part.id;
      const events = await store.readEvents(id);
      const sid = await client.openSession(PART_SESSION_MAP);
      await client.mutate(sid, partSessionBatch(f, events, 7 + i));
      expect(await readPartSession(client, sid, id)).toEqual({ part: f, rev: 7 + i });
    }
    // rev defaults to 1
    const f = data.parts[0];
    const sid = await client.openSession(PART_SESSION_MAP);
    await client.mutate(sid, partSessionBatch(f, await store.readEvents(f.data.part.id)));
    expect(await readPartSession(client, sid, f.data.part.id)).toEqual({ part: f, rev: 1 });
  });

  it('loads a part with no mirror row into a new part session, and MemNet then holds what SQLite holds', async () => {
    for (const id of PARTS) {
      const r = okResult(await mirror.ensureLoaded(id));
      expect(r.loaded).toBe(true);
      expect(r.session_id).toMatch(/^mn_[0-9a-f]{8}$/);
      expect(await memnetHolds(id)).toEqual(await sqliteHolds(id));
      expect(await eventsInSession(r.session_id)).toEqual(await store.readEvents(id));
    }
    const opens = gw.memnet.calls.filter((c) => c.args[0] === 'session' && c.args[1] === 'open');
    expect(opens).toHaveLength(PARTS.length);
    for (const o of opens) expect(o.stdin).toBe(PART_SESSION_MAP.join('\n') + '\n');
    // a second call finds them held
    for (const id of PARTS) expect(okResult(await mirror.ensureLoaded(id)).loaded).toBe(false);
    expect(mirror.loads).toBe(PARTS.length);
  });

  it('holds is true for a live session, false for a missing or expired one, and rethrows other errors', async () => {
    const r = okResult(await mirror.ensureLoaded('ex.ex1000'));
    expect(await target.holds(r.session_id)).toBe(true);
    expect(await target.holds('mn_0000abcd')).toBe(false);
    gw.memnet.failNext((a) => a.includes(r.session_id), 'error: session_expired');
    expect(await target.holds(r.session_id)).toBe(false);
    gw.memnet.failNext((a) => a.includes(r.session_id), 'error: parse_error (fake)');
    await expect(target.holds(r.session_id)).rejects.toThrow();
  });

  it('reloads an expired session on the next ensureLoaded, and MemNet then holds the same records and rev', async () => {
    const first = okResult(await mirror.ensureLoaded('ex.ex1000'));
    gw.memnet.failNext((a) => a.includes(first.session_id), 'error: session_expired');
    const r = okResult(await mirror.ensureLoaded('ex.ex1000'));
    expect(r.loaded).toBe(true);
    expect(r.session_id).not.toBe(first.session_id);
    expect(await store.mirrorOf('ex.ex1000')).toEqual({ session_id: r.session_id, rev: 1 });
    expect(await memnetHolds('ex.ex1000')).toEqual(await sqliteHolds('ex.ex1000'));
  });

  it('reloads an evicted session (MemNet dropped it) on the next ensureLoaded', async () => {
    const first = okResult(await mirror.ensureLoaded('ex.ex1100'));
    gw.memnet.sessions.delete(first.session_id);
    const r = okResult(await mirror.ensureLoaded('ex.ex1100'));
    expect(r.loaded).toBe(true);
    expect(r.session_id).not.toBe(first.session_id);
    expect(await memnetHolds('ex.ex1100')).toEqual(await sqliteHolds('ex.ex1100'));
  });

  it('reloads a part whose MemNet rev is behind SQLite before answering', async () => {
    okResult(await mirror.ensureLoaded('ex.ex1000'));
    await editEx1000();
    const r = okResult(await mirror.ensureLoaded('ex.ex1000'));
    expect(r).toMatchObject({ rev: 2, loaded: true });
    const back = await memnetHolds('ex.ex1000');
    expect(back).toEqual(await sqliteHolds('ex.ex1000'));
    expect(back.part.data.records[0].version).toBe(2);
    expect(await eventsInSession(r.session_id)).toEqual(await store.readEvents('ex.ex1000'));
  });

  it('a MemNet error on load gives ok false, retryable true, and records nothing', async () => {
    gw.memnet.failNext((a) => a[0] === 'mutate', 'error: durable_failed (fake)');
    const r = await mirror.ensureLoaded('ex.ex1000');
    expect(r).toMatchObject({ ok: false, retryable: true });
    expect(await store.mirrorOf('ex.ex1000')).toBeUndefined();
  });

  it('loads with MemNet persistence off: the cache batch is not durable, and MemNet then holds what SQLite holds', async () => {
    gw.memnet.persist = false;
    for (const id of PARTS) {
      const r = okResult(await mirror.ensureLoaded(id));
      expect(r.loaded).toBe(true);
      expect(await memnetHolds(id)).toEqual(await sqliteHolds(id));
      expect(await eventsInSession(r.session_id)).toEqual(await store.readEvents(id));
    }
    const mutates = gw.memnet.calls.filter((c) => c.args[0] === 'mutate');
    expect(mutates).toHaveLength(PARTS.length);
    for (const m of mutates) expect(m.args).not.toContain('--durable');
    // a write moves the rev; the reload also goes through with persistence off
    await editEx1000('written with persistence off');
    const r = okResult(await mirror.ensureLoaded('ex.ex1000'));
    expect(r).toMatchObject({ rev: 2, loaded: true });
    expect(await memnetHolds('ex.ex1000')).toEqual(await sqliteHolds('ex.ex1000'));
  });

  it('the client batch other callers use stays durable: mutate --durable, refused when persistence is off', async () => {
    const sid = await client.openSession(PART_SESSION_MAP);
    const f = (await store.readPart('ex.ex1000'))!;
    await client.mutate(sid, partSessionBatch(f, await store.readEvents('ex.ex1000')));
    expect(gw.memnet.calls.at(-1)!.args).toContain('--durable');
    gw.memnet.persist = false;
    const sid2 = await client.openSession(PART_SESSION_MAP);
    await expect(client.mutate(sid2, partSessionBatch(f, await store.readEvents('ex.ex1000')))).rejects.toMatchObject({ code: 'durable_unavailable' });
  });

  it('after MemNet is killed and restarted, parts reload from SQLite on first use and hold every committed write', async () => {
    for (const id of PARTS) okResult(await mirror.ensureLoaded(id));
    await editEx1000('before the kill');
    okResult(await mirror.ensureLoaded('ex.ex1000'));
    const before = new Map(await Promise.all(PARTS.map(async (id) => [id, (await store.mirrorOf(id))!.session_id] as const)));

    // kill MemNet: every session is gone; SQLite keeps taking writes
    await gw.stop();
    await editEx1100('while MemNet was down');
    await editEx1000('while MemNet was down, again');

    // restart: a new, empty MemNet
    gw = await new FakeGateway(CRED).start();
    const old = transport.inner;
    transport.inner = tcp(gw);
    await old.close();
    expect(gw.memnet.sessions.size).toBe(0);

    for (const id of PARTS) {
      const r = okResult(await mirror.ensureLoaded(id));
      expect(r.loaded, id).toBe(true);
      expect(r.session_id).not.toBe(before.get(id));
      expect(r.rev).toBe(await store.partRev(id));
      expect(await memnetHolds(id)).toEqual(await sqliteHolds(id));
      expect(await eventsInSession(r.session_id)).toEqual(await store.readEvents(id));
    }
    expect((await memnetHolds('ex.ex1000')).part.data.records[0].notes).toEqual(['while MemNet was down, again']);
    expect((await memnetHolds('ex.ex1000')).rev).toBe(3);
    expect((await memnetHolds('ex.ex1100')).part.data.records[0].notes).toEqual(['while MemNet was down']);
    expect(gw.memnet.sessions.size).toBe(PARTS.length);
  });
});

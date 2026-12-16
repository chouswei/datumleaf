// SqliteStore write path (#18, design note docs: PR 55 section 3): one SQLite transaction per write, the global head
// check, the per-part rev check (partRevs), and the mirror hook after commit. Hosted writes go through prepare, the
// contributor signs (test/fixtures/keys.ts), submit, as in test/service-hosted-writes.test.ts. Fake data and test keys only.
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  conditionsHash, loadData, nextEvent, verifyChain,
  type EventBody, type HistoryEvent, type LoadedFile, type PartFile, type Principal, type StoreData, type StoreWrite,
} from '../src/core/index.js';
import type { Plan } from '../src/server/apply.js';
import type { View } from '../src/server/view.js';
import { hostedCtx, prepare, type HostedCtx, type PreparedResult } from '../src/service/prepare.js';
import { submit, type SubmitResult } from '../src/service/submit.js';
import { SqliteStore, type MirrorCommit } from '../src/sqlite/store.js';
import { edit, principal, record, stripState } from './fixtures/factory.js';
import { keyIdFor, signerFor } from './fixtures/keys.js';
import { REC0, REC1100, ids, makeStore, type Who } from './fixtures/store.js';

// as in src/sqlite/store.ts: vitest cannot load a static import of node:sqlite
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const T0 = Date.parse('2030-01-01T09:00:00.000Z'); // later than the fixture's events
const FIXTURE_HEAD = 3; // the fixture holds 3 audit events (test/fixtures/store.ts)
const WRITERS: Who[] = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'mallory', 'o1', 'o2', 'o3'].map((op) => ({ op }));

let dir: string;
let dbDir: string;
let dbFile: string;
let s: SqliteStore;
let ctx: HostedCtx;

async function openStore(opts?: Parameters<typeof SqliteStore.open>[1]): Promise<SqliteStore> {
  const store = SqliteStore.open(dbFile, opts);
  await store.importData(loadData(dir));
  return store;
}

beforeEach(async () => {
  dir = makeStore();
  dbDir = mkdtempSync(path.join(os.tmpdir(), 'datumleaf-sqlite-'));
  dbFile = path.join(dbDir, 'datumleaf.db');
});
afterEach(() => {
  try { s?.close(); } catch { /* already closed */ }
  for (const d of [dir, dbDir]) rmSync(d, { recursive: true, force: true });
});

/** Rows of `sql` read on a second connection to the store's database file, as plain objects. */
function dbRows(sql: string, ...params: (string | number)[]): Record<string, unknown>[] {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}

/** A promise the test settles by hand. */
function deferred() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Let every pending promise callback run (one macrotask turn; no timer). */
const flush = () => new Promise<void>((r) => setImmediate(r));

function useStore(store: SqliteStore) {
  s = store;
  ctx = hostedCtx({ root: dir, store: s, ttlMs: 60_000, now: () => T0 });
}

/** A plan that adds one new record (its own conditions, so its own spec id) to `partId`, on the view it is given. */
const addRecordPlan = (partId: string, tempC: number) => (v: View, who: Principal): Plan => {
  const pf = v.store.parts.find((p) => p.data.part.id === partId)!;
  const c = { table_defaults: { ambient_temperature: { value: tempC, unit_ucum: 'Cel' } }, row: {}, by_statistic_overrides: {}, condition_text: `TA = ${tempC} C (fake)` };
  const rec = record({ spec_id: `${partId}/high/vref.tempco/ta${tempC}@${conditionsHash(c)}`, conditions: c }, who);
  return {
    events: [{ type: 'create', payload: { spec_id: rec.spec_id, record: stripState(rec) } }],
    parts: new Map([[pf.file, { ...pf.data, records: [...pf.data.records, rec] }]]),
    specId: rec.spec_id, summary: `create ${rec.spec_id} v1`, extra: { spec_id: rec.spec_id },
  };
};

async function prepared(w: Who, build: (v: View, who: Principal) => Plan, key?: string): Promise<PreparedResult> {
  const r = await prepare(ctx, { tool: 'edit_spec', key_id: keyIdFor(w.op), build, ...ids(w, key) });
  expect(r, JSON.stringify(r.validation)).toMatchObject({ ok: true, effect: 'prepared' });
  return r as PreparedResult;
}

const signAndSubmit = (w: Who, p: PreparedResult): Promise<SubmitResult> =>
  submit(ctx, { prepare_id: p.prepare_id, key_id: p.key_id, signature: signerFor(w.op).sign(p.signing_text) });

/** One hosted writer: prepare, sign, submit; on chain_moved, sign the freshly prepared event and submit again. */
async function hostedWrite(w: Who, build: (v: View, who: Principal) => Plan, key: string, maxTries = 30): Promise<{ result: SubmitResult; tries: number }> {
  let p = await prepared(w, build, key);
  for (let tries = 1; ; tries++) {
    const r: any = await signAndSubmit(w, p);
    if (r.error !== 'chain_moved' || tries >= maxTries) return { result: r, tries };
    p = r.prepared;
  }
}

/** what a reader can see; equal before and after a refused write */
async function observed(store: SqliteStore) {
  return {
    head: await store.head(), events: await store.readEvents(), snapshot: await store.snapshot(), catalog: await store.readCatalog(),
    revs: await Promise.all(['ex.ex1000', 'ex.ex1100', 'ex.ex2000', 'ex.ex3000'].map((id) => store.partRev(id))),
    found: await store.findParts('EX3000'),
  };
}

const bobP = principal('bob', 'gpt');
const meta = { tool: 'sqlite-test', summary: 'sqlite store test write', operator_id: 'bob', run_id: 'run-bob' };

/** An edit of `rec` (the only record of `partId`) to version 2, planned on the current head (store level, no service). */
async function editRecord(store: SqliteStore, partId: string, rec: typeof REC0, note: string): Promise<StoreWrite> {
  const file = (await store.readPart(partId))!;
  const part: LoadedFile<PartFile> = { file: file.file, data: { ...file.data, records: [{ ...rec, version: 2, notes: [note] }] } };
  const last: HistoryEvent | undefined = (await store.readEvents()).at(-1);
  const body: EventBody = { ...edit(bobP, rec, 1), ts: new Date(T0).toISOString() };
  return { events: [nextEvent(last, body, signerFor('bob'))], parts: [part], expected: await store.head(), meta };
}

/** An edit of REC0 to version 2, planned on the current head (store level, no service). */
const editRec0 = (store: SqliteStore, note = 'edited by the sqlite suite') => editRecord(store, 'ex.ex1000', REC0, note);
/** An edit of REC1100 (part ex.ex1100) to version 2, planned on the current head. */
const editRec1100 = (store: SqliteStore, note = 'edited by the sqlite suite') => editRecord(store, 'ex.ex1100', REC1100, note);

/** A write that adds a new part ex.ex3000 (a catalogue change) and edits REC0. */
async function withNewPart(store: SqliteStore): Promise<StoreWrite> {
  const w = await editRec0(store);
  const ex = (await store.readPart('ex.ex2000'))!;
  const newPart: LoadedFile<PartFile> = {
    file: ex.file.replace('ex2000', 'ex3000'),
    data: { ...ex.data, part: { ...ex.data.part, id: 'ex.ex3000', family: 'EX3000' } },
  };
  const add = nextEvent(w.events[0], {
    type: 'add_part', principal: bobP, ts: new Date(T0).toISOString(),
    payload: { part_id: 'ex.ex3000', manufacturer: 'Example Corp', family: 'EX3000', category: 'vref', added_grades: [], added_orderables: [] },
  }, signerFor('bob'));
  return { ...w, events: [...w.events, add], parts: [...w.parts!, newPart] };
}

describe('SqliteStore: hosted writes (prepare, sign, submit)', () => {
  beforeEach(async () => useStore(await openStore()));

  it('lands 10 concurrent hosted writers to one part as consecutive seqs after the fixture head, with an intact chain', async () => {
    expect(await s.partRev('ex.ex1000')).toBe(1);
    const temps = WRITERS.map((_, i) => 30 + i);
    const outcomes = await Promise.all(WRITERS.map((w, i) => hostedWrite(w, addRecordPlan('ex.ex1000', temps[i]), `sqlite-writer-${i}`)));
    for (const o of outcomes) expect(o.result, JSON.stringify(o.result)).toMatchObject({ ok: true, effect: 'applied' });
    expect(outcomes.some((o) => o.tries > 1)).toBe(true); // they did collide on the global chain

    const seqs = outcomes.map((o) => (o.result as any).audit_id as number).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 10 }, (_, i) => FIXTURE_HEAD + 1 + i));
    const events = await s.readEvents();
    expect(events.map((e) => e.seq)).toEqual(Array.from({ length: FIXTURE_HEAD + 10 }, (_, i) => i + 1));
    expect(verifyChain(events)).toEqual([]);
    expect(await s.head()).toEqual({ last_seq: FIXTURE_HEAD + 10, last_hash: events.at(-1)!.hash });
    expect(new Set(events.slice(FIXTURE_HEAD).map((e) => e.idempotency_key)).size).toBe(10);

    const part = (await s.readPart('ex.ex1000'))!;
    expect(part.data.records).toHaveLength(11);
    expect(new Set(part.data.records.map((r) => r.spec_id)).size).toBe(11);
    expect(await s.partRev('ex.ex1000')).toBe(11);
    expect(await s.partRev('ex.ex1100')).toBe(1);
  });

  it('gives exactly 1 success among 3 submits prepared on one head; the others get chain_moved and nothing more is stored', async () => {
    const three = WRITERS.slice(0, 3);
    const ps: PreparedResult[] = [];
    for (const [i, w] of three.entries()) ps.push(await prepared(w, addRecordPlan('ex.ex1000', 40 + i), `same-head-${i}`));
    expect(new Set(ps.map((p) => p.event.seq))).toEqual(new Set([FIXTURE_HEAD + 1]));
    const results: any[] = await Promise.all(three.map((w, i) => signAndSubmit(w, ps[i])));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const moved = results.filter((r) => !r.ok);
    expect(moved).toHaveLength(2);
    for (const r of moved) expect(r).toMatchObject({ ok: false, error: 'chain_moved', retryable: true });
    const events = await s.readEvents();
    expect(events).toHaveLength(FIXTURE_HEAD + 1);
    expect(verifyChain(events)).toEqual([]);
    expect((await s.readPart('ex.ex1000'))!.data.records).toHaveLength(2);
    expect(await s.partRev('ex.ex1000')).toBe(2);
  });

  it('gives writes to two parts distinct consecutive seqs and bumps each part rev once', async () => {
    const [a, b] = await Promise.all([
      hostedWrite(WRITERS[0], addRecordPlan('ex.ex1000', 50), 'two-parts-a'),
      hostedWrite(WRITERS[1], addRecordPlan('ex.ex1100', 51), 'two-parts-b'),
    ]);
    expect(a.result).toMatchObject({ ok: true });
    expect(b.result).toMatchObject({ ok: true });
    const seqs = [(a.result as any).audit_id, (b.result as any).audit_id].sort((x, y) => x - y);
    expect(seqs).toEqual([FIXTURE_HEAD + 1, FIXTURE_HEAD + 2]);
    expect(verifyChain(await s.readEvents())).toEqual([]);
    expect((await s.readEvents('ex.ex1000')).at(-1)!.seq).toBe((a.result as any).audit_id);
    expect((await s.readEvents('ex.ex1100')).at(-1)!.seq).toBe((b.result as any).audit_id);
    expect((await s.head('ex.ex1000')).last_seq).not.toBe((await s.head('ex.ex1100')).last_seq);
    expect(await s.partRev('ex.ex1000')).toBe(2);
    expect(await s.partRev('ex.ex1100')).toBe(2);
    expect(await s.partRev('ex.ex2000')).toBe(1);
  });
});

describe('SqliteStore: append is one transaction', () => {
  beforeEach(async () => useStore(await openStore()));

  it('refuses a write whose partRevs are stale, writing nothing, even on the current global head', async () => {
    const w = await editRec0(s);
    const before = await observed(s);
    const stale = await s.append({ ...w, partRevs: { 'ex.ex1000': 0 } });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.errors.join()).toMatch(/ex\.ex1000/);
    expect(await observed(s)).toEqual(before);
    // the same write with the current part rev applies
    const r = await s.append({ ...w, partRevs: { 'ex.ex1000': (await s.partRev('ex.ex1000'))! } });
    expect(r.ok).toBe(true);
    expect(await s.partRev('ex.ex1000')).toBe(2);
  });

  it('a verify error leaves no event, record, part or catalogue change', async () => {
    const w = await withNewPart(s);
    const before = await observed(s);
    let seen: StoreData | undefined;
    const r = await s.append({ ...w, verify: (stored: StoreData) => { seen = stored; return ['rejected by verify']; } });
    expect(r).toEqual({ ok: false, errors: ['rejected by verify'] });
    expect(seen?.parts.map((p) => p.data.part.id)).toContain('ex.ex3000'); // verify saw the data as it would be stored
    expect(await observed(s)).toEqual(before);
    expect(await s.partRev('ex.ex3000')).toBeUndefined();
    expect(await s.findParts('EX3000')).toEqual([]);
  });

  it('a throw inside the transaction leaves no event, record, part or catalogue change', async () => {
    const w = await withNewPart(s);
    const before = await observed(s);
    const r = await s.append({ ...w, verify: () => { throw new Error('boom inside the transaction'); } }).catch((e: unknown) => ({ threw: e }));
    expect('ok' in r ? r.ok : false).toBe(false);
    expect(await observed(s)).toEqual(before);
    // the store still takes writes afterwards
    expect((await s.append(await withNewPart(s))).ok).toBe(true);
    expect(await s.partRev('ex.ex3000')).toBe(1);
    expect(await s.findParts('EX3000')).toEqual(['ex.ex3000']);
  });

  it('findParts resolves a part by an orderable MPN', async () => {
    expect(await s.findParts('EX1100-H')).toEqual(['ex.ex1100']);
    expect(await s.findParts('EX1000-H')).toEqual(['ex.ex1000']);
  });

  it('a file db runs in WAL mode with synchronous FULL', () => {
    expect(s.pragmas()).toEqual({ journal_mode: 'wal', synchronous: 2 });
  });
});

describe('SqliteStore: the mirror hook after commit', () => {
  it('when onCommitted throws, the write still returns ok, pendingMirror lists the part and health says why', async () => {
    useStore(await openStore({ onCommitted: () => { throw new Error('mirror down (fake)'); } }));
    await s.setMirroredSeq(FIXTURE_HEAD);
    expect(await s.pendingMirror()).toEqual([]);
    const r = await s.append(await editRec0(s));
    expect(r.ok).toBe(true);
    await vi.waitFor(async () => expect(String((await s.health()).detail.mirror_error ?? '')).toMatch(/mirror down/));
    expect(await s.mirroredSeq()).toBe(FIXTURE_HEAD);
    expect(await s.pendingMirror()).toEqual(['ex.ex1000']);
    expect((await s.health()).writable).toBe(true);
  });

  it('when onCommitted rejects, the write still returns ok and the part stays pending', async () => {
    useStore(await openStore({ onCommitted: async () => { throw new Error('mirror rejected (fake)'); } }));
    await s.setMirroredSeq(FIXTURE_HEAD);
    const r = await s.append(await editRec0(s));
    expect(r.ok).toBe(true);
    await vi.waitFor(async () => expect(String((await s.health()).detail.mirror_error ?? '')).toMatch(/mirror rejected/));
    expect(await s.pendingMirror()).toEqual(['ex.ex1000']);
  });

  it('when onCommitted resolves, mirroredSeq advances to the head and nothing is pending', async () => {
    const commits: MirrorCommit[] = [];
    useStore(await openStore({ onCommitted: async (c) => { commits.push(c); } }));
    await s.setMirroredSeq(FIXTURE_HEAD);
    const r = await s.append(await editRec0(s));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    await vi.waitFor(async () => expect(await s.mirroredSeq()).toBe(r.head.last_seq));
    expect(commits).toEqual([{ partIds: ['ex.ex1000'], head: r.head }]);
    expect(await s.pendingMirror()).toEqual([]);
    expect((await s.health()).detail.mirror_error).toBeUndefined();
  });

  /** A hook that rejects on its first call only and counts its calls. */
  const failFirst = () => {
    let calls = 0;
    return { calls: () => calls, hook: async () => { if (++calls === 1) throw new Error('mirror down on call 1 (fake)'); } };
  };

  /** Write A (ex.ex1000) with the hook failing, then B (ex.ex1100) with it succeeding; wait for both to be booked. */
  async function failThenSucceed(): Promise<void> {
    const a = await s.append(await editRec0(s));
    expect(a.ok).toBe(true);
    await vi.waitFor(async () => expect(String((await s.health()).detail.mirror_error ?? '')).toMatch(/mirror down on call 1/));
    expect(await s.pendingMirror()).toEqual(['ex.ex1000']);
    const b = await s.append(await editRec1100(s));
    expect(b.ok).toBe(true);
    // B's success is booked once B leaves pendingMirror
    await vi.waitFor(async () => expect(await s.pendingMirror()).not.toContain('ex.ex1100'));
  }

  it('a later successful mirror of part B does not hide the failed mirror of part A', async () => {
    const f = failFirst();
    useStore(await openStore({ onCommitted: f.hook }));
    await s.setMirroredSeq(FIXTURE_HEAD);
    await failThenSucceed();
    expect(f.calls()).toBe(2);
    expect(await s.pendingMirror()).toEqual(['ex.ex1000']);
    const why = String((await s.health()).detail.mirror_error ?? '');
    expect(why).toMatch(/mirror down on call 1/);
    expect(why).toMatch(/ex\.ex1000/);
    expect(await s.mirrorOf('ex.ex1000')).toBeUndefined();

    // A leaves pendingMirror only once setMirror records it at its current rev or later
    const revA = (await s.partRev('ex.ex1000'))!;
    expect(revA).toBe(2);
    await s.setMirror('ex.ex1000', 'session-a (fake)', revA - 1);
    expect(await s.pendingMirror()).toEqual(['ex.ex1000']);
    expect(String((await s.health()).detail.mirror_error ?? '')).toMatch(/ex\.ex1000/);
    await s.setMirror('ex.ex1000', 'session-a (fake)', revA);
    expect(await s.pendingMirror()).toEqual([]);
    expect((await s.health()).detail.mirror_error).toBeUndefined();
  });

  it('a failed mirror of part A is still pending after a later success and a restart', async () => {
    const f = failFirst();
    useStore(await openStore({ onCommitted: f.hook }));
    await s.setMirroredSeq(FIXTURE_HEAD);
    await failThenSucceed();
    s.close();
    useStore(SqliteStore.open(dbFile));
    expect(await s.pendingMirror()).toEqual(['ex.ex1000']);
    expect(String((await s.health()).detail.mirror_error ?? '')).toMatch(/ex\.ex1000/);
    await s.setMirror('ex.ex1000', 'session-a (fake)', (await s.partRev('ex.ex1000'))!);
    expect(await s.pendingMirror()).toEqual([]);
    expect((await s.health()).detail.mirror_error).toBeUndefined();
  });

  it("mirroredSeq does not pass commit A while its hook runs, though B's hook settles first; when A then fails, A stays pending", async () => {
    const hooks = new Map<string, ReturnType<typeof deferred>>();
    useStore(await openStore({ onCommitted: (c) => { const d = deferred(); hooks.set(c.partIds.join(), d); return d.promise; } }));
    await s.setMirroredSeq(FIXTURE_HEAD);
    const a = await s.append(await editRec0(s)); // commit A: audit #4
    const b = await s.append(await editRec1100(s)); // commit B: audit #5
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect([a.head.last_seq, b.head.last_seq]).toEqual([FIXTURE_HEAD + 1, FIXTURE_HEAD + 2]);
    await vi.waitFor(() => expect([...hooks.keys()].sort()).toEqual(['ex.ex1000', 'ex.ex1100']));

    hooks.get('ex.ex1100')!.resolve(); // B's hook settles while A's is still running
    await flush();
    expect(await s.mirroredSeq()).toBe(FIXTURE_HEAD);
    expect(await s.pendingMirror()).toEqual(['ex.ex1000', 'ex.ex1100']);
    expect((await s.health()).detail.mirror_error).toBeUndefined();

    hooks.get('ex.ex1000')!.reject(new Error('mirror down for commit A (fake)'));
    await vi.waitFor(async () => expect(String((await s.health()).detail.mirror_error ?? '')).toMatch(/mirror down for commit A/));
    // A's part is kept in mirror_failed, so B's success now moves mirroredSeq, and A alone is pending
    expect(await s.mirroredSeq()).toBe(b.head.last_seq);
    expect(await s.pendingMirror()).toEqual(['ex.ex1000']);
    s.close();
    useStore(SqliteStore.open(dbFile));
    expect(await s.mirroredSeq()).toBe(b.head.last_seq);
    expect(await s.pendingMirror()).toEqual(['ex.ex1000']);
  });
});

describe('SqliteStore: what a rewrite leaves in the tables, and what it refuses', () => {
  beforeEach(async () => useStore(await openStore()));

  it('after a record goes to a new version, only the newest version has records.current = 1', async () => {
    const versions = () => dbRows('SELECT version, current FROM records WHERE spec_id = ? ORDER BY version', REC0.spec_id);
    expect(versions()).toEqual([{ version: 1, current: 1 }]);
    expect((await s.append(await editRec0(s))).ok).toBe(true);
    expect(versions()).toEqual([{ version: 1, current: 0 }, { version: 2, current: 1 }]);
    // every spec id has exactly one current version
    expect(dbRows('SELECT spec_id FROM records GROUP BY spec_id HAVING sum(current) <> 1')).toEqual([]);
  });

  it('after a part is rewritten, catalog_fts holds exactly one row for it', async () => {
    const ftsRows = (id: string) => dbRows('SELECT part_id, family FROM catalog_fts WHERE part_id = ?', id);
    expect(ftsRows('ex.ex1000')).toEqual([{ part_id: 'ex.ex1000', family: 'EX1000' }]);
    expect((await s.append(await editRec0(s))).ok).toBe(true);
    expect((await s.append(await editRec0(s, 'edited again'))).ok).toBe(true);
    expect(ftsRows('ex.ex1000')).toEqual([{ part_id: 'ex.ex1000', family: 'EX1000' }]);
    expect(dbRows('SELECT count(*) AS n FROM catalog_fts')).toEqual([{ n: 3 }]); // one row for each of the 3 parts
  });

  it('refuses a part or source file path outside data/parts/ or data/sources/, or with .., and writes nothing', async () => {
    const src = (await s.readCatalog()).sources[0];
    expect(src.file).toBe('data/sources/ex-ds-1.json');
    const badParts = ['data/sources/ex/ex1000.json', 'data/parts/../parts/ex/ex1000.json', 'data/parts/ex/../../ex1000.json', 'elsewhere/ex/ex1000.json', '/tmp/data/parts/ex/ex1000.json'];
    const badSources = ['data/parts/ex-ds-1.json', 'data/sources/../sources/ex-ds-1.json', 'docs/ex-ds-1.json'];
    const before = await observed(s);
    const fileRows = () => [...dbRows('SELECT file FROM parts ORDER BY file'), ...dbRows('SELECT file FROM sources ORDER BY file')];
    const filesBefore = fileRows();
    for (const [kind, file] of [...badParts.map((f) => ['parts', f] as const), ...badSources.map((f) => ['sources', f] as const)]) {
      const w = await editRec0(s);
      const write: StoreWrite = kind === 'parts'
        ? { ...w, parts: [{ ...w.parts![0], file }] }
        : { ...w, sources: [{ file, data: src.data }] };
      const r = await s.append(write);
      expect(r.ok, `${kind} ${file}`).toBe(false);
      if (!r.ok) expect(r.errors).toEqual([`${file}: not a path under data/${kind}/ ending in .json`]);
      expect(await observed(s)).toEqual(before);
      expect(fileRows()).toEqual(filesBefore);
    }
    // the same write with the part's own path applies
    expect((await s.append(await editRec0(s))).ok).toBe(true);
  });

  it('importData into a store that already holds data throws and changes nothing', async () => {
    const before = await observed(s);
    const ex = (await s.readPart('ex.ex2000'))!;
    // data that does not clash with what is stored: only an empty-store check can refuse it
    const fresh: StoreData = {
      parts: [{ file: 'data/parts/ex/ex3000.json', data: { ...ex.data, part: { ...ex.data.part, id: 'ex.ex3000', family: 'EX3000' } } }],
      sources: [], events: [], loadErrors: [],
    };
    await expect(s.importData(fresh)).rejects.toThrow(/not empty/);
    expect(await observed(s)).toEqual(before);
    await expect(s.importData(loadData(dir))).rejects.toThrow(/not empty/);
    expect(await observed(s)).toEqual(before);
  });
});

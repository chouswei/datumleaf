// The write guard (issue #18): one queue per part (and one for the catalog), a revision check against the journal,
// journal first, then MemNet. Runs a GuardedStore over a MemnetStore that talks to the fake MemNet on loopback
// (test/fixtures/fake-memnet.ts), with a Journal in a temp directory outside git. Fake data only.
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventHash, loadData, type EventBody, type HistoryEvent } from '../src/core/index.js';
import type { StoreHead, StorePort, StoreWrite } from '../src/core/store-port.js';
import { MemnetClient, MemnetStore, TcpGatewayTransport } from '../src/memnet/index.js';
import { Journal, JournalError } from '../src/service/journal.js';
import { SessionMap } from '../src/service/session-map.js';
import { CATALOG_LANE, GuardedStore, type GuardedAppendResult } from '../src/service/write-guard.js';
import { chain, principal } from './fixtures/factory.js';
import { FakeGateway } from './fixtures/fake-memnet.js';
import { testRegistry } from './fixtures/keys.js';
import { makeStore } from './fixtures/store.js';

const CRED = 'fake-product-credential-1234';
const P1 = 'ex.ex1000';
const P2 = 'ex.ex1100';

const headOfEvent = (e: HistoryEvent): StoreHead => ({ last_seq: e.seq, last_hash: e.hash });
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe('write guard', () => {
  let dir: string;
  let stateDir: string;
  let gw: FakeGateway;
  let client: MemnetClient;
  let map: SessionMap;
  let inner: MemnetStore;
  let journal: Journal;
  let g: GuardedStore;
  /** the last event of the git snapshot: the journal's base and the head every first write is planned on */
  let base: HistoryEvent;
  let t0: number;
  let n: number;

  beforeEach(async () => {
    dir = makeStore();
    stateDir = mkdtempSync(path.join(os.tmpdir(), 'datumleaf-guard-'));
    gw = await new FakeGateway(CRED).start();
    client = new MemnetClient({ transport: new TcpGatewayTransport({ host: '127.0.0.1', port: gw.port, credential: CRED }) });
    map = SessionMap.open(path.join(stateDir, 'sessions.json'));
    inner = new MemnetStore(client, map);
    const data = loadData(dir);
    await inner.importData(data);
    base = data.events.at(-1)!;
    journal = await Journal.open(path.join(stateDir, 'journal', 'journal.jsonl'), { registry: testRegistry(), base: { seq: base.seq, hash: base.hash, ts: base.ts } });
    g = new GuardedStore({ journal, store: inner });
    t0 = Math.max(Date.now(), Date.parse(base.ts)) + 1000;
    n = 0;
  });

  afterEach(async () => {
    await journal.close();
    await client.close();
    await gw.stop();
    for (const d of [dir, stateDir]) rmSync(d, { recursive: true, force: true });
  });

  /** A fake signed write body to `part`; ts rises with every call so any chain of them is in time order. */
  function body(part: string, who = 'alice'): EventBody {
    n += 1;
    return { type: 'edit', principal: principal(who), payload: { part_id: part, n }, ts: new Date(t0 + n * 1000).toISOString() };
  }
  /** One signed event to `part` that continues `prev`. */
  const eventAfter = (prev: HistoryEvent, part: string, who = 'alice') => chain([body(part, who)], prev)[0];
  const write = (events: HistoryEvent[], expected: StoreHead): StoreWrite => ({
    events, expected, meta: { tool: 'test', summary: 'guarded write', operator_id: 'alice', run_id: 'run-guard' },
  });
  const mutates = () => gw.memnet.calls.filter((c) => c.args[0] === 'mutate').length;

  it('runs 10 concurrent appends to one part in order, with a continuous chain in the journal and the store', async () => {
    const events: HistoryEvent[] = [];
    let prev = base;
    for (let i = 0; i < 10; i++) events.push((prev = eventAfter(prev, P1)));
    // each write planned on the head the one before it will produce, all sent at once
    const results = await Promise.all(events.map((e, i) => g.append(write([e], headOfEvent(i ? events[i - 1] : base)))));
    for (const r of results) expect(r).toMatchObject({ ok: true });
    expect(results.map((r) => (r.ok ? r.head.last_seq : -1))).toEqual(events.map((e) => e.seq));

    expect(journal.events()).toEqual(events);
    expect(journal.events().map((e) => e.seq)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    const stored = await g.readEvents();
    expect(stored.map((e) => e.seq)).toEqual(Array.from({ length: 13 }, (_, i) => i + 1));
    for (let i = 1; i < stored.length; i++) expect(stored[i].prev_hash).toBe(stored[i - 1].hash);
    expect(stored.slice(3)).toEqual(events);
    expect(await g.head()).toEqual(headOfEvent(events[9]));
    expect((await inner.head(P1)).last_seq).toBe(13);
    expect(g.needsRebuild()).toEqual([]);
  });

  it('gives exactly 1 success to 3 writers with the same expected head; the other 2 are retryable and write nothing', async () => {
    const evs = ['alice', 'bob', 'carol'].map((who) => eventAfter(base, P1, who));
    const results: GuardedAppendResult[] = await Promise.all(evs.map((e) => g.append(write([e], headOfEvent(base)))));
    const won = results.filter((r) => r.ok);
    const lost = results.filter((r) => !r.ok);
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(2);
    for (const r of lost) expect(r.retryable).toBe(true);

    const winner = evs[results.findIndex((r) => r.ok)];
    expect(journal.events()).toEqual([winner]);
    expect((await g.readEvents()).slice(3)).toEqual([winner]);
    expect(await g.head()).toEqual(headOfEvent(winner));
    expect(g.needsRebuild()).toEqual([]);
  });

  it('writes nothing to MemNet and nothing to the journal for a stale expected head', async () => {
    const first = eventAfter(base, P1);
    expect(await g.append(write([first], headOfEvent(base)))).toMatchObject({ ok: true });
    const before = mutates();
    const journalBefore = journal.events();

    // planned on the snapshot head, but the head has moved to #4
    const stale = eventAfter(base, P1, 'bob');
    const r = await g.append(write([stale], headOfEvent(base)));
    expect(r).toMatchObject({ ok: false, retryable: true });
    // planned on a head that does not exist yet
    const ahead = eventAfter(eventAfter(first, P1), P1);
    const r2 = await g.append(write([ahead], headOfEvent(eventAfter(first, P1, 'carol'))));
    expect(r2).toMatchObject({ ok: false, retryable: true });

    expect(mutates()).toBe(before);
    expect(journal.events()).toEqual(journalBefore);
    expect(await g.head()).toEqual(headOfEvent(first));
    expect(g.needsRebuild()).toEqual([]);
  });

  it.each([
    ['part', () => map.get(P1)!.session_id],
    ['catalog', () => map.getCatalog()!.session_id],
  ])('keeps the event in the journal and marks the part for rebuild when the %s mutate fails after the journal append', async (_which, sid) => {
    const target = sid();
    gw.memnet.failNext((a) => a[0] === 'mutate' && a.includes(target), 'error: durable_failed');
    const ev = eventAfter(base, P1);
    const r = await g.append(write([ev], headOfEvent(base)));
    expect(r.ok).toBe(false);
    expect(r.retryable).toBe(true);
    expect(r.rebuild).toEqual([P1]);
    expect(ev.seq).toBe(4);
    if (!r.ok) expect(r.errors.join('\n')).toMatch(new RegExp(`\\bseqs? ${ev.seq}\\b`)); // names the journaled seq
    // the store refused the mutate, so the seq is in the journal but not in the store, and was not applied
    const errs = r.ok ? '' : r.errors.join('\n');
    expect(errs).toContain(`journaled seq ${ev.seq} is in the journal but not in the store`);
    expect(errs).not.toMatch(/was applied/);
    const h = await g.health();
    expect(h.reason ?? '').toContain(`journaled seq ${ev.seq} did not reach the store`);
    expect(h.reason ?? '').not.toMatch(/was applied/);

    expect(journal.events()).toEqual([ev]);
    expect(g.needsRebuild()).toEqual([P1]);
    expect(await g.health()).toMatchObject({ writable: false });

    // the next write to that part is refused, writing nothing, even though it is planned on the journal head
    const before = mutates();
    const next = eventAfter(ev, P1);
    const again = await g.append(write([next], headOfEvent(ev)));
    expect(again).toMatchObject({ ok: false, retryable: true });
    expect(journal.events()).toEqual([ev]);
    expect(mutates()).toBe(before);
    expect(g.needsRebuild()).toEqual([P1]);
  });

  /** An event like `e` but with `over` applied; the hash is recomputed unless `over` sets it. */
  const altered = (e: HistoryEvent, over: Partial<HistoryEvent>): HistoryEvent => {
    const x = { ...e, ...over };
    return 'hash' in over ? x : { ...x, hash: eventHash(x) };
  };

  it.each([
    ['seq', (e: HistoryEvent) => altered(e, { seq: e.seq + 1 }), /event #5: expected seq 4/],
    ['prev_hash', (e: HistoryEvent) => altered(e, { prev_hash: 'c'.repeat(64) }), /event #4: prev_hash does not continue the log/],
    ['hash', (e: HistoryEvent) => altered(e, { hash: 'd'.repeat(64) }), /event #4: hash does not match its content/],
  ])('refuses an event whose %s does not continue the journal head, with nothing journaled and nothing sent', async (_which, breakIt, want) => {
    const appendSpy = vi.spyOn(journal, 'append');
    const before = mutates();
    const ev = breakIt(eventAfter(base, P1));
    const r = await g.append(write([ev], headOfEvent(base)));
    expect(r.ok).toBe(false);
    expect(r.retryable).toBeUndefined(); // a broken chain is not fixed by reading again
    expect(r.ok ? '' : r.errors.join('\n')).toMatch(want);
    expect(appendSpy).not.toHaveBeenCalled();
    expect(journal.events()).toEqual([]);
    expect(mutates()).toBe(before);
    expect(await g.head()).toEqual(headOfEvent(base));
    expect(g.needsRebuild()).toEqual([]);
    vi.restoreAllMocks();
  });

  it('refuses a write whose verify returns errors, with nothing journaled and nothing sent', async () => {
    const appendSpy = vi.spyOn(journal, 'append');
    const before = mutates();
    const ev = eventAfter(base, P1);
    const seen: HistoryEvent[][] = [];
    const w: StoreWrite = { ...write([ev], headOfEvent(base)), verify: (stored) => { seen.push(stored.events); return ['the write breaks a rule (test seam)']; } };
    const r = await g.append(w);
    expect(r).toEqual({ ok: false, errors: ['the write breaks a rule (test seam)'] });
    expect(seen).toHaveLength(1);
    expect(seen[0].at(-1)).toEqual(ev); // verify saw the store as it would be after the write
    expect(appendSpy).not.toHaveBeenCalled();
    expect(journal.events()).toEqual([]);
    expect(mutates()).toBe(before);
    expect(await g.head()).toEqual(headOfEvent(base));
    expect(g.needsRebuild()).toEqual([]);
    vi.restoreAllMocks();
  });

  it('runs writes to two parts one after the other on the global commit lane; both succeed with distinct seqs', async () => {
    const a = eventAfter(base, P1);
    const b = eventAfter(a, P2);
    const [ra, rb] = await Promise.all([g.append(write([a], headOfEvent(base))), g.append(write([b], headOfEvent(a)))]);
    expect(ra).toMatchObject({ ok: true, head: headOfEvent(a) });
    expect(rb).toMatchObject({ ok: true, head: headOfEvent(b) });
    expect(a.seq).not.toBe(b.seq);
    expect(journal.events()).toEqual([a, b]);
    expect(journal.eventsForPart(P1)).toEqual([a]);
    expect(journal.eventsForPart(P2)).toEqual([b]);
    expect((await inner.head(P1)).last_seq).toBe(a.seq);
    expect((await inner.head(P2)).last_seq).toBe(b.seq);
  });

  it('delays a write to a part until runExclusive on that part returns', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let exclusiveDone = false;
    const held = g.runExclusive(P1, async () => { await gate; exclusiveDone = true; return 'held'; });

    const ev = eventAfter(base, P1);
    let settled = false;
    const pending = g.append(write([ev], headOfEvent(base))).then((r) => { settled = true; expect(exclusiveDone).toBe(true); return r; });
    await tick(50);
    expect(settled).toBe(false);
    expect(journal.events()).toEqual([]);

    release();
    expect(await held).toBe('held');
    expect(await pending).toMatchObject({ ok: true });
    expect(journal.events()).toEqual([ev]);
  });

  it('journals before it calls the store: a journal that refuses the append leaves MemNet untouched', async () => {
    const spy = vi.spyOn(journal, 'append').mockRejectedValueOnce(new JournalError('failed', ['fsync failed (test seam)']));
    const before = mutates();
    const ev = eventAfter(base, P1);
    const r = await g.append(write([ev], headOfEvent(base)));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ ok: false, retryable: true });
    expect(mutates()).toBe(before); // no mutate at all reached MemNet
    expect(journal.events()).toEqual([]);
    expect(await g.head()).toEqual(headOfEvent(base));
    expect(g.needsRebuild()).toEqual([]);
  });

  it('marks the part for rebuild, without claiming the write missed the store, when the store head disagrees with the journal', async () => {
    // the inner store applies the write, but then reports a part head one seq behind the journal
    const lagging: StorePort = {
      kind: inner.kind,
      readCatalog: () => inner.readCatalog(),
      readPart: (id) => inner.readPart(id),
      readEvents: (id) => inner.readEvents(id),
      head: async (id) => {
        const h = await inner.head(id);
        return id === undefined ? h : { ...h, last_seq: h.last_seq - 1 };
      },
      snapshot: () => inner.snapshot(),
      health: () => inner.health(),
      append: (w) => inner.append(w),
    };
    const lg = new GuardedStore({ journal, store: lagging });
    const ev = eventAfter(base, P1);
    const r = await lg.append(write([ev], headOfEvent(base)));
    expect(r.ok).toBe(false);
    expect(r.retryable).toBe(true);
    expect(r.rebuild).toEqual([P1]);
    expect(lg.needsRebuild()).toEqual([P1]);
    expect(journal.events()).toEqual([ev]);
    expect((await inner.readEvents()).at(-1)).toEqual(ev); // the write did reach the store

    // the store did take the write, so no message may say it did not reach / is not in the store
    const falseClaim = /did not reach the store|not in the store/;
    const errs = r.ok ? '' : r.errors.join('\n');
    expect(errs).toMatch(/does not match the journal/);
    expect(errs).not.toMatch(falseClaim);
    const h = await lg.health();
    expect(h.writable).toBe(false);
    expect(h.reason ?? '').not.toMatch(falseClaim);
    const again = await lg.append(write([eventAfter(ev, P1)], headOfEvent(ev)));
    expect(again).toMatchObject({ ok: false, retryable: true });
    expect(again.ok ? '' : again.errors.join('\n')).not.toMatch(falseClaim);
  });

  it('refuses with nothing journaled and nothing sent when the journal is not writable', async () => {
    // the journal itself would still accept the append: only the guard's writable check can refuse this
    vi.spyOn(journal, 'writable', 'get').mockReturnValue({ ok: false, code: 'failed', reason: 'disk full (test seam)' });
    const appendSpy = vi.spyOn(journal, 'append');
    const before = mutates();
    const ev = eventAfter(base, P1);
    const r = await g.append(write([ev], headOfEvent(base)));
    expect(r).toMatchObject({ ok: false, retryable: true });
    expect(r.ok ? '' : r.errors.join('\n')).toMatch(/journal is not writable: disk full \(test seam\)/);
    expect(appendSpy).not.toHaveBeenCalled();
    expect(mutates()).toBe(before);
    expect(journal.events()).toEqual([]);
    expect(g.needsRebuild()).toEqual([]);
    vi.restoreAllMocks();
  });

  it('names the catalog lane and reports its kind', () => {
    expect(CATALOG_LANE).toBe('@catalog');
    expect(g.kind).toBe(`guarded-${inner.kind}`);
  });
});

// The StorePort contract: every store implementation runs this one suite (docs/BACKEND-MEMNET.md section 7).
// To add a store, add an entry to IMPLEMENTATIONS that returns a fresh store holding the fixture of test/fixtures/store.ts
// (3 parts, 1 source, 3 audit events). Fake data only.
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EMPTY_HEAD, GitStore, ZERO_HASH, nextEvent, partOfEvent, verifyChain,
  type EventBody, type HistoryEvent, type LoadedFile, type PartFile, type Source, type StoreData, type StorePort, type StoreWrite,
  loadData,
} from '../src/core/index.js';
import { MemnetClient, MemnetStore, HttpGatewayTransport } from '../src/memnet/index.js';
import { SessionMap } from '../src/service/session-map.js';
import { SqliteStore } from '../src/sqlite/store.js';
import { FakeGateway } from './fixtures/fake-memnet.js';
import { SHA2, edit, principal, source } from './fixtures/factory.js';
import { signerFor } from './fixtures/keys.js';
import { REC0, REC1100, commitCount, dirty, makeStore, sh } from './fixtures/store.js';

interface Harness {
  store: StorePort;
  /** make the store refuse writes (the git store: put the working tree on main) */
  makeReadOnly: () => Promise<void>;
  cleanup: () => void;
}

const IMPLEMENTATIONS: { name: string; make: () => Promise<Harness> }[] = [
  {
    name: 'GitStore',
    make: async () => {
      const dir = makeStore();
      return { store: new GitStore(dir), makeReadOnly: async () => void sh(dir, 'branch', '-m', 'main'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
    },
  },
  {
    // a fake MemNet behind a fake product gateway on a loopback TCP port (test/fixtures/fake-memnet.ts)
    name: 'MemnetStore',
    make: async () => {
      const dir = makeStore();
      const mapDir = mkdtempSync(path.join(os.tmpdir(), 'datumleaf-memnet-map-'));
      const gw = await new FakeGateway('test-credential').start();
      const client = new MemnetClient({ transport: new HttpGatewayTransport({ host: '127.0.0.1', port: gw.port, credential: 'test-credential' }) });
      const store = new MemnetStore(client, SessionMap.open(path.join(mapDir, 'sessions.json')));
      await store.importData(loadData(dir));
      return {
        store,
        // MemNet without persistence refuses every mutate --durable
        makeReadOnly: async () => void (gw.memnet.persist = false),
        cleanup: async () => {
          await client.close();
          await gw.stop();
          for (const d of [dir, mapDir]) rmSync(d, { recursive: true, force: true });
        },
      };
    },
  },
  {
    // a temp file database (WAL), loaded from the fixture (src/sqlite/store.ts)
    name: 'SqliteStore',
    make: async () => {
      const dir = makeStore();
      const dbDir = mkdtempSync(path.join(os.tmpdir(), 'datumleaf-sqlite-contract-'));
      const store = SqliteStore.open(path.join(dbDir, 'datumleaf.db'));
      await store.importData(loadData(dir));
      return {
        store,
        makeReadOnly: async () => store.setWritable(false, 'the sqlite store is read-only for this test'),
        cleanup: () => {
          store.close();
          for (const d of [dir, dbDir]) rmSync(d, { recursive: true, force: true });
        },
      };
    },
  },
];

const bob = principal('bob', 'gpt');
const PART_IDS = ['ex.ex1000', 'ex.ex1100', 'ex.ex2000'];

/** chain and sign `bodies` after `after` (the last event of the log) */
function chained(after: HistoryEvent | undefined, ...bodies: EventBody[]): HistoryEvent[] {
  const out: HistoryEvent[] = [];
  let prev = after;
  for (const b of bodies) out.push((prev = nextEvent(prev, { ...b, ts: new Date().toISOString() }, signerFor('bob'))));
  return out;
}

const tail = async (s: StorePort) => (await s.readEvents()).at(-1);
const meta = { tool: 'contract', summary: 'contract test write', operator_id: 'bob', run_id: 'run-bob' };

/** An edit of REC0 to version 2: one event plus the part file with the new version. */
async function editRec0(s: StorePort, note = 'edited by the contract suite'): Promise<StoreWrite> {
  const file = (await s.readPart('ex.ex1000'))!;
  const rec2 = { ...REC0, version: 2, notes: [note] };
  const part: LoadedFile<PartFile> = { file: file.file, data: { ...file.data, records: [rec2] } };
  return { events: chained(await tail(s), edit(bob, REC0, 1)), parts: [part], expected: await s.head(), meta };
}

/** what a reader can see; equal before and after a refused write */
async function observed(s: StorePort) {
  return { head: await s.head(), events: await s.readEvents(), snapshot: await s.snapshot(), catalog: await s.readCatalog() };
}

describe.each(IMPLEMENTATIONS)('StorePort contract: $name', ({ make }) => {
  let h: Harness;
  let s: StorePort;
  beforeEach(async () => {
    h = await make();
    s = h.store;
  });
  afterEach(() => h.cleanup());

  describe('reads', () => {
    it('reports itself readable and writable, with the head at the end of the log', async () => {
      const health = await s.health();
      expect(health).toMatchObject({ readable: true, writable: true });
      expect(health.head.last_seq).toBe(3);
      expect(health.head).toEqual(await s.head());
      expect(typeof s.kind).toBe('string');
    });

    it('lists every part and source in the catalog', async () => {
      const c = await s.readCatalog();
      expect(c.parts.map((p) => p.part_id).sort()).toEqual(PART_IDS);
      const ex1100 = c.parts.find((p) => p.part_id === 'ex.ex1100')!;
      expect(ex1100).toMatchObject({ manufacturer: 'Example Corp', family: 'EX1100', category: 'vref', mpns: ['EX1100-H'] });
      expect(c.parts.find((p) => p.part_id === 'ex.ex2000')).toMatchObject({ coverage: 'no_source', grades: [], mpns: [] });
      expect(c.sources.map((x) => x.data.document_id)).toEqual(['ex-ds-1']);
    });

    it('reads one part with its records, and nothing for an unknown part', async () => {
      const p = await s.readPart('ex.ex1000');
      expect(p?.data.part.id).toBe('ex.ex1000');
      expect(p?.data.records.map((r) => r.spec_id)).toEqual([REC0.spec_id]);
      expect(p?.file).toBe((await s.readCatalog()).parts.find((x) => x.part_id === 'ex.ex1000')!.file);
      expect(await s.readPart('ex.nope')).toBeUndefined();
    });

    it('reads the global log in seq order with an intact chain, and the events of one part', async () => {
      const all = await s.readEvents();
      expect(all.map((e) => [e.seq, e.type])).toEqual([[1, 'add_source'], [2, 'create'], [3, 'create']]);
      expect(verifyChain(all)).toEqual([]);
      expect((await s.readEvents('ex.ex1000')).map((e) => e.seq)).toEqual([2]);
      expect((await s.readEvents('ex.ex1100')).map((e) => e.payload.spec_id)).toEqual([REC1100.spec_id]);
      expect(await s.readEvents('ex.ex2000')).toEqual([]);
      for (const e of await s.readEvents('ex.ex1000')) expect(partOfEvent(e)).toBe('ex.ex1000');
    });

    it('gives the global head and each part head', async () => {
      const all = await s.readEvents();
      expect(await s.head()).toEqual({ last_seq: 3, last_hash: all[2].hash });
      expect(await s.head('ex.ex1000')).toEqual({ last_seq: 2, last_hash: all[1].hash });
      expect(await s.head('ex.ex2000')).toEqual(EMPTY_HEAD);
      expect(EMPTY_HEAD.last_hash).toBe(ZERO_HASH);
    });

    it('takes a snapshot that agrees with the catalog, the parts and the log', async () => {
      const snap: StoreData = await s.snapshot();
      const c = await s.readCatalog();
      expect(snap.loadErrors).toEqual([]);
      expect(snap.events).toEqual(await s.readEvents());
      expect(snap.sources).toEqual(c.sources);
      expect(snap.parts.map((p) => p.data.part.id).sort()).toEqual(PART_IDS);
      for (const id of PART_IDS) expect(snap.parts.find((p) => p.data.part.id === id)).toEqual(await s.readPart(id));
    });
  });

  describe('append', () => {
    it('appends the events and puts the part file, and every read sees it', async () => {
      const w = await editRec0(s);
      const r = await s.append(w);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.events.map((e) => e.seq)).toEqual([4]);
      expect(r.head).toEqual({ last_seq: 4, last_hash: w.events[0].hash });
      expect(await s.head()).toEqual(r.head);
      expect(await s.head('ex.ex1000')).toEqual(r.head);
      expect(await s.head('ex.ex1100')).toEqual({ last_seq: 3, last_hash: (await s.readEvents())[2].hash });
      expect((await s.readEvents('ex.ex1000')).map((e) => e.seq)).toEqual([2, 4]);
      expect((await s.readEvents()).at(-1)).toEqual(w.events[0]);
      expect(verifyChain(await s.readEvents())).toEqual([]);
      expect((await s.readPart('ex.ex1000'))!.data.records[0]).toMatchObject({ version: 2, notes: ['edited by the contract suite'] });
      expect((await s.snapshot()).events).toHaveLength(4);
    });

    it('appends several events in one write, in order', async () => {
      const w = await editRec0(s);
      const second = chained(w.events[0], { type: 'attest_source', principal: bob, payload: { document_id: 'ex-ds-1', sha256: SHA2 } });
      const r = await s.append({ ...w, events: [...w.events, ...second] });
      expect(r.ok).toBe(true);
      expect((await s.readEvents()).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
      expect(await s.head()).toEqual({ last_seq: 5, last_hash: second[0].hash });
      expect(verifyChain(await s.readEvents())).toEqual([]);
    });

    it('creates a new part and updates a source', async () => {
      const cur = (await s.readCatalog()).sources[0];
      const src: LoadedFile<Source> = { file: cur.file, data: { ...cur.data, attestations: [...cur.data.attestations, { operator_id: 'bob', at: '2026-02-01T00:00:00.000Z' }] } };
      const ex = (await s.readPart('ex.ex2000'))!;
      const newPart: LoadedFile<PartFile> = { file: ex.file.replace('ex2000', 'ex3000'), data: { ...ex.data, part: { ...ex.data.part, id: 'ex.ex3000', family: 'EX3000' } } };
      const events = chained(await tail(s),
        { type: 'attest_source', principal: bob, payload: { document_id: 'ex-ds-1', sha256: source().sha256 } },
        { type: 'add_part', principal: bob, payload: { part_id: 'ex.ex3000', manufacturer: 'Example Corp', family: 'EX3000', category: 'vref', added_grades: [], added_orderables: [] } });
      const r = await s.append({ events, parts: [newPart], sources: [src], expected: await s.head(), meta });
      expect(r.ok).toBe(true);
      const c = await s.readCatalog();
      expect(c.parts.map((p) => p.part_id).sort()).toEqual([...PART_IDS, 'ex.ex3000']);
      expect(c.sources[0].data.attestations.map((a) => a.operator_id)).toEqual(['seed', 'bob']);
      expect((await s.readPart('ex.ex3000'))?.data.part.family).toBe('EX3000');
      expect((await s.readEvents('ex.ex3000')).map((e) => e.seq)).toEqual([5]);
    });

    it('refuses a write planned on a stale head, and changes nothing', async () => {
      const first = await editRec0(s, 'first');
      const second = await editRec0(s, 'second'); // planned on the same head
      expect((await s.append(first)).ok).toBe(true);
      const before = await observed(s);
      const r = await s.append(second);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errors.join()).toMatch(/changed|stale|head|retry/i);
      expect(await observed(s)).toEqual(before);
      expect((await s.readPart('ex.ex1000'))!.data.records[0].notes).toEqual(['first']);
    });

    it('lets exactly one of two writers planned on the same head win', async () => {
      const a = await editRec0(s, 'a');
      const b = await editRec0(s, 'b');
      const results = await Promise.all([s.append(a), s.append(b)]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(await s.head()).toMatchObject({ last_seq: 4 });
      expect(verifyChain(await s.readEvents())).toEqual([]);
    });

    it('refuses events that do not continue the chain, and changes nothing', async () => {
      const before = await observed(s);
      const w = await editRec0(s);
      const wrongPrev = chained((await s.readEvents())[1], edit(bob, REC0, 1)); // seq 3, after event #2
      const broken = { ...w.events[0], prev_hash: ZERO_HASH }; // right seq, wrong prev_hash, stale hash
      const altered = { ...w.events[0], payload: { ...w.events[0].payload, rationale: 'changed after signing' } };
      for (const events of [wrongPrev, [broken], [altered]]) {
        const r = await s.append({ ...w, events });
        expect(r.ok).toBe(false);
        expect(await observed(s)).toEqual(before);
      }
    });

    it('undoes the write when verify reports errors, and passes verify the data as stored', async () => {
      const before = await observed(s);
      const w = await editRec0(s);
      let seen: StoreData | undefined;
      const r = await s.append({ ...w, verify: (stored) => { seen = stored; return ['rejected by verify']; } });
      expect(r).toEqual({ ok: false, errors: ['rejected by verify'] });
      expect(seen?.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
      expect(seen?.parts.find((p) => p.data.part.id === 'ex.ex1000')?.data.records[0].version).toBe(2);
      expect(await observed(s)).toEqual(before);
      expect((await s.append(w)).ok).toBe(true); // the same write still applies afterwards
    });

    it('refuses every write while the store is not writable, and says why', async () => {
      const w = await editRec0(s);
      await h.makeReadOnly();
      const health = await s.health();
      expect(health.writable).toBe(false);
      expect(health.reason).toBeTruthy();
      const before = await observed(s);
      const r = await s.append(w);
      expect(r).toEqual({ ok: false, errors: [health.reason] });
      expect(await observed(s)).toEqual(before);
    });
  });
});

describe('GitStore', () => {
  let dir: string;
  let s: GitStore;
  beforeEach(() => {
    dir = makeStore();
    s = new GitStore(dir);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('makes one commit per write on the work branch, with the audit id and operator in the message', async () => {
    const before = commitCount(dir);
    const r = await s.append(await editRec0(s));
    expect(r.ok && r.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(commitCount(dir)).toBe(before + 1);
    expect(dirty(dir)).toBe('');
    expect(sh(dir, 'log', '-1', '--format=%an%n%B')).toBe('bob\ncontract: contract test write\n\naudit: #4\noperator: bob\nrun_id: run-bob\n\n');
    expect(sh(dir, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('work');
    expect((await s.health()).detail).toMatchObject({ branch: 'work' });
  });

  it('refuses a file path outside data/parts or data/sources', async () => {
    const w = await editRec0(s);
    for (const file of ['../escape.json', 'data/parts/../../config/trust.json', 'config/trust.json', 'data/sources/x.json']) {
      const r = await s.append({ ...w, parts: [{ ...w.parts![0], file }] });
      expect(r.ok, file).toBe(false);
    }
    expect(commitCount(dir)).toBe(1);
    expect(dirty(dir)).toBe('');
  });

  it('refuses a write that would touch a file with uncommitted changes', async () => {
    const w = await editRec0(s);
    appendFileSync(`${dir}/${w.parts![0].file}`, ' ');
    const r = await s.append(w);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toMatch(/uncommitted changes in files this write would touch/);
    expect((await s.readEvents()).length).toBe(3);
  });

  it('refuses writes on a detached HEAD and outside a git working tree', async () => {
    sh(dir, 'checkout', '-q', '--detach');
    expect((await s.health()).reason).toMatch(/detached HEAD/);
    rmSync(`${dir}/.git`, { recursive: true, force: true });
    const h = await s.health();
    expect(h).toMatchObject({ readable: true, writable: false });
    expect(h.reason).toMatch(/not inside a git working tree/);
  });
});

// The rebuild CLI (#19, revised: hybrid SQLite+MemNet, design PR 55): `--db <file> --part <id>` and `--db <file> --hot`
// reload parts from SQLite into MemNet through Mirror (here an injected fake MirrorTarget, no network);
// `--from-snapshot <dir> --db <file>` rebuilds SQLite itself from a git data checkout and runs the replay check.
// Temp dirs only; fake data (test/fixtures/store.ts) and a copy of the repository's own data/.
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GitStore, PACKAGE_ROOT, loadData, nextEvent, verifyChain,
  type EventBody, type HistoryEvent, type LoadedFile, type PartFile, type StoreWrite,
} from '../src/core/index.js';
import { rebuildCli, rebuildFromSnapshot } from '../src/cli/rebuild.js';
import type { MirrorTarget } from '../src/service/mirror.js';
import { SqliteStore } from '../src/sqlite/store.js';
import { edit, principal } from './fixtures/factory.js';
import { signerFor } from './fixtures/keys.js';
import { REC0, makeStore } from './fixtures/store.js';

const T0 = Date.parse('2030-01-01T09:00:00.000Z');
const bobP = principal('bob', 'gpt');
const meta = { tool: 'rebuild-test', summary: 'rebuild test write', operator_id: 'bob', run_id: 'run-bob' };

const tmp: string[] = [];
const tempDir = (prefix: string) => {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmp.push(d);
  return d;
};
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A fake MemNet side that mints session ids and holds only the sessions it minted. */
class FakeTarget implements MirrorTarget {
  readonly loaded: { partId: string; rev: number; part: LoadedFile<PartFile>; events: HistoryEvent[] }[] = [];
  readonly held = new Set<string>();
  readonly failFor = new Set<string>();
  private n = 0;
  async load(part: LoadedFile<PartFile>, events: HistoryEvent[], rev: number): Promise<string> {
    const partId = part.data.part.id;
    if (this.failFor.has(partId)) throw new Error(`fake MemNet refused the load of ${partId}`);
    this.loaded.push({ partId, rev, part: structuredClone(part), events: structuredClone(events) });
    const sid = `fake-session-${++this.n}`;
    this.held.add(sid);
    return sid;
  }
  async holds(sessionId: string): Promise<boolean> {
    return this.held.has(sessionId);
  }
}

function capture(target?: MirrorTarget) {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (s: string) => { out.push(s); }, err: (s: string) => { err.push(s); }, ...(target ? { target } : {}) } };
}

/** A db built from the fixture store (store level, no CLI), closed again; `prepare` may change it first. */
async function fixtureDb(prepare?: (s: SqliteStore) => Promise<void>): Promise<string> {
  const dir = makeStore();
  tmp.push(dir);
  const dbFile = path.join(tempDir('datumleaf-rebuild-db-'), 'datumleaf.db');
  const s = SqliteStore.open(dbFile);
  try {
    await s.importData(loadData(dir));
    await prepare?.(s);
  } finally {
    s.close();
  }
  return dbFile;
}

async function withDb<T>(dbFile: string, fn: (s: SqliteStore) => Promise<T>): Promise<T> {
  const s = SqliteStore.open(dbFile);
  try {
    return await fn(s);
  } finally {
    s.close();
  }
}

/** A write that edits REC0 (part ex.ex1000) to the next version: one audit event and the part. */
async function editEx1000Write(s: SqliteStore): Promise<StoreWrite> {
  const file = (await s.readPart('ex.ex1000'))!;
  const cur = file.data.records[0];
  const part: LoadedFile<PartFile> = { file: file.file, data: { ...file.data, records: [{ ...cur, version: cur.version + 1, notes: ['edited by the rebuild suite'] }] } };
  const last: HistoryEvent | undefined = (await s.readEvents()).at(-1);
  const body: EventBody = { ...edit(bobP, REC0, cur.version), ts: new Date(T0).toISOString() };
  return { events: [nextEvent(last, body, signerFor('bob'))], parts: [part], expected: await s.head(), meta };
}

/** A committed edit of REC0 (part ex.ex1000) to version 2. */
async function editEx1000(s: SqliteStore): Promise<void> {
  expect((await s.append(await editEx1000Write(s))).ok).toBe(true);
}

describe('rebuild --db --part', () => {
  it('reloads one part from SQLite through the injected target and records the mirror', async () => {
    const dbFile = await fixtureDb();
    const target = new FakeTarget();
    const c = capture(target);
    expect(await rebuildCli(['--db', dbFile, '--part', 'ex.ex1000'], c.io), c.err.join('\n')).toBe(0);
    expect(target.loaded.map((l) => [l.partId, l.rev])).toEqual([['ex.ex1000', 1]]);
    await withDb(dbFile, async (s) => {
      expect(target.loaded[0].part).toEqual(await s.readPart('ex.ex1000'));
      expect(target.loaded[0].events).toEqual(await s.readEvents('ex.ex1000'));
      expect(await s.mirrorOf('ex.ex1000')).toEqual({ session_id: 'fake-session-1', rev: 1 });
      expect(await s.hot()).toEqual(['ex.ex1000']);
    });
  });

  it('reloads a part whose mirror rev is behind SQLite', async () => {
    const dbFile = await fixtureDb(async (s) => {
      await s.setMirror('ex.ex1000', 'old-session', 1);
      await editEx1000(s);
    });
    const target = new FakeTarget();
    target.held.add('old-session');
    const c = capture(target);
    expect(await rebuildCli(['--db', dbFile, '--part', 'ex.ex1000'], c.io), c.err.join('\n')).toBe(0);
    expect(target.loaded.map((l) => [l.partId, l.rev])).toEqual([['ex.ex1000', 2]]);
    await withDb(dbFile, async (s) => expect(await s.mirrorOf('ex.ex1000')).toEqual({ session_id: 'fake-session-1', rev: 2 }));
  });

  it('exits 1 for a part SQLite does not hold, loading nothing', async () => {
    const dbFile = await fixtureDb();
    const target = new FakeTarget();
    const c = capture(target);
    expect(await rebuildCli(['--db', dbFile, '--part', 'ex.nope'], c.io)).toBe(1);
    expect(c.err.join('\n')).not.toBe('');
    expect(target.loaded).toEqual([]);
  });

  it('exits 1 when the target fails, recording nothing', async () => {
    const dbFile = await fixtureDb();
    const target = new FakeTarget();
    target.failFor.add('ex.ex1000');
    const c = capture(target);
    expect(await rebuildCli(['--db', dbFile, '--part', 'ex.ex1000'], c.io)).toBe(1);
    expect(c.err.join('\n')).toMatch(/ex\.ex1000/);
    await withDb(dbFile, async (s) => expect(await s.mirrorOf('ex.ex1000')).toBeUndefined());
  });
});

describe('rebuild --db --hot', () => {
  /** ex.ex1000 and ex.ex1100 hot in sessions the target does not hold (MemNet restarted), ex.ex1000 at rev 2. */
  const hotDb = () => fixtureDb(async (s) => {
    await s.setMirror('ex.ex1000', 'gone-session-a', 1);
    await s.setMirror('ex.ex1100', 'gone-session-b', 1);
    await editEx1000(s);
  });

  it('reloads every hot part and leaves cold parts alone', async () => {
    const dbFile = await hotDb();
    const target = new FakeTarget();
    const c = capture(target);
    expect(await rebuildCli(['--db', dbFile, '--hot'], c.io), c.err.join('\n')).toBe(0);
    expect([...new Set(target.loaded.map((l) => l.partId))].sort()).toEqual(['ex.ex1000', 'ex.ex1100']);
    await withDb(dbFile, async (s) => {
      for (const id of ['ex.ex1000', 'ex.ex1100']) {
        const m = (await s.mirrorOf(id))!;
        expect(target.held.has(m.session_id), id).toBe(true);
        expect(m.rev).toBe(await s.partRev(id));
        const last = target.loaded.filter((l) => l.partId === id).at(-1)!;
        expect(last.part).toEqual(await s.readPart(id));
        expect(last.rev).toBe(await s.partRev(id));
      }
      expect(await s.mirrorOf('ex.ex2000')).toBeUndefined();
      expect(await s.hot()).toEqual(['ex.ex1000', 'ex.ex1100']);
    });
  });

  it('exits 1 when a hot part fails to load, and still reloads the others', async () => {
    const dbFile = await hotDb();
    const target = new FakeTarget();
    target.failFor.add('ex.ex1100');
    const c = capture(target);
    expect(await rebuildCli(['--db', dbFile, '--hot'], c.io)).toBe(1);
    expect(c.err.join('\n')).toMatch(/ex\.ex1100/);
    await withDb(dbFile, async (s) => {
      expect(target.held.has((await s.mirrorOf('ex.ex1000'))!.session_id)).toBe(true);
      expect(await s.mirrorOf('ex.ex1100')).toEqual({ session_id: 'gone-session-b', rev: 1 });
    });
  });
});

describe('rebuild reload modes keep the store read-only', () => {
  /** Every SqliteStore the CLI opens, so a fake target can try a write through the CLI's own store. */
  function captureOpens(): SqliteStore[] {
    const opened: SqliteStore[] = [];
    const open = SqliteStore.open.bind(SqliteStore);
    vi.spyOn(SqliteStore, 'open').mockImplementation((file, opts) => {
      const s = open(file, opts);
      opened.push(s);
      return s;
    });
    return opened;
  }

  /** A fake target that, on each load, tries to append an audit event through the store the CLI opened. */
  class WritingTarget extends FakeTarget {
    readonly attempts: { ok: boolean; errors?: string[] }[] = [];
    constructor(private readonly opened: SqliteStore[]) {
      super();
    }
    override async load(part: LoadedFile<PartFile>, events: HistoryEvent[], rev: number): Promise<string> {
      const s = this.opened.at(-1)!;
      const r = await s.append(await editEx1000Write(s));
      this.attempts.push(r.ok ? { ok: true } : { ok: false, errors: r.errors });
      return super.load(part, events, rev);
    }
  }

  for (const mode of [['--part', 'ex.ex1000'], ['--hot']]) {
    it(`${mode.join(' ')} cannot write audit events through its store`, async () => {
      const dbFile = await fixtureDb(async (s) => {
        await s.setMirror('ex.ex1000', 'gone-session', 1);
      });
      const before = await withDb(dbFile, async (s) => ({ head: await s.head(), events: await s.readEvents(), part: await s.readPart('ex.ex1000') }));
      const opened = captureOpens();
      const target = new WritingTarget(opened);
      const c = capture(target);
      expect(await rebuildCli(['--db', dbFile, ...mode], c.io), c.err.join('\n')).toBe(0);
      expect(opened).toHaveLength(1);
      expect(target.attempts.length).toBeGreaterThan(0);
      for (const a of target.attempts) expect(a).toEqual({ ok: false, errors: ['rebuild: reloading mirrors only'] });
      vi.restoreAllMocks();
      const after = await withDb(dbFile, async (s) => ({ head: await s.head(), events: await s.readEvents(), part: await s.readPart('ex.ex1000') }));
      expect(after).toEqual(before);
    });
  }
});

/** readPart for every part, readEvents in all and per part, and the head of a db equal those of GitStore(dir). */
async function expectSameAsGit(dir: string, dbFile: string): Promise<void> {
  const git = new GitStore(dir);
  const catalog = await git.readCatalog();
  await withDb(dbFile, async (s) => {
    expect((await s.readCatalog()).parts.map((p) => p.part_id)).toEqual(catalog.parts.map((p) => p.part_id));
    for (const p of catalog.parts) {
      expect(await s.readPart(p.part_id), p.part_id).toEqual(await git.readPart(p.part_id));
      expect(await s.readEvents(p.part_id), p.part_id).toEqual(await git.readEvents(p.part_id));
      expect(await s.partRev(p.part_id)).toBe(1);
    }
    const events = await s.readEvents();
    expect(events).toEqual(await git.readEvents());
    expect(verifyChain(events)).toEqual([]);
    expect(await s.head()).toEqual(await git.head());
    expect((await s.snapshot()).sources).toEqual((await git.snapshot()).sources);
  });
}

/** A temp copy of the repository's own data/, with the schema, vocab and config the replay check reads. */
function repoCopy(): string {
  const root = tempDir('datumleaf-rebuild-repo-');
  for (const d of ['data', 'schema', 'vocab', 'config']) cpSync(path.join(PACKAGE_ROOT, d), path.join(root, d), { recursive: true });
  return root;
}

/** The db file and its WAL sidecars that exist. */
const dbFilesLeft = (dbFile: string): string[] => [dbFile, `${dbFile}-wal`, `${dbFile}-shm`].filter((f) => existsSync(f));

/** A fixture store whose ex.ex1000 record is changed by `change` in its part file (the log is left alone). */
function storeWithRecord(change: (rec: PartFile['records'][number]) => PartFile['records'][number]): string {
  const dir = makeStore();
  tmp.push(dir);
  const file = path.join(dir, 'data/parts/ex/ex1000.json');
  const pf = JSON.parse(readFileSync(file, 'utf8')) as PartFile;
  pf.records[0] = change(pf.records[0]);
  writeFileSync(file, JSON.stringify(pf, null, 2) + '\n');
  return dir;
}

const newDbFile = () => path.join(tempDir('datumleaf-rebuild-db-'), 'datumleaf.db');

describe('rebuild --from-snapshot', () => {
  it('builds a new db from the fixture store whose parts and events equal GitStore, and the replay check passes', async () => {
    const dir = makeStore();
    tmp.push(dir);
    const dbFile = path.join(tempDir('datumleaf-rebuild-db-'), 'datumleaf.db');
    const c = capture();
    expect(await rebuildCli(['--from-snapshot', dir, '--db', dbFile], c.io), c.err.join('\n')).toBe(0);
    await expectSameAsGit(dir, dbFile);
  });

  it('rebuildFromSnapshot reports the counts and no errors', async () => {
    const dir = makeStore();
    tmp.push(dir);
    const dbFile = path.join(tempDir('datumleaf-rebuild-db-'), 'datumleaf.db');
    expect(await rebuildFromSnapshot(dir, dbFile)).toEqual({ parts: 3, events: 3, errors: [] });
    await expectSameAsGit(dir, dbFile);
  });

  it('builds a db from a copy of the repository data/ that equals GitStore, and the replay check passes', async () => {
    const root = repoCopy();
    const dbFile = path.join(tempDir('datumleaf-rebuild-db-'), 'datumleaf.db');
    const d = loadData(root);
    expect(d.loadErrors).toEqual([]);
    const r = await rebuildFromSnapshot(root, dbFile);
    expect(r).toEqual({ parts: d.parts.length, events: d.events.length, errors: [] });
    expect(r.parts).toBeGreaterThan(0);
    await expectSameAsGit(root, dbFile);
  });

  it('accepts an existing empty (zero-byte) db file', async () => {
    const dir = makeStore();
    tmp.push(dir);
    const dbFile = path.join(tempDir('datumleaf-rebuild-db-'), 'datumleaf.db');
    writeFileSync(dbFile, '');
    const c = capture();
    expect(await rebuildCli(['--from-snapshot', dir, '--db', dbFile], c.io), c.err.join('\n')).toBe(0);
    await expectSameAsGit(dir, dbFile);
  });

  it('refuses an existing non-empty db and leaves it as it was', async () => {
    const dbFile = await fixtureDb(editEx1000);
    const before = await withDb(dbFile, async (s) => ({ head: await s.head(), events: await s.readEvents(), part: await s.readPart('ex.ex1000') }));
    const dir = makeStore();
    tmp.push(dir);
    const c = capture();
    expect(await rebuildCli(['--from-snapshot', dir, '--db', dbFile], c.io)).toBe(1);
    expect(c.err.join('\n')).not.toBe('');
    await expect(rebuildFromSnapshot(dir, dbFile).then((r: { errors: string[] }) => r.errors.length > 0, () => true)).resolves.toBe(true);
    const after = await withDb(dbFile, async (s) => ({ head: await s.head(), events: await s.readEvents(), part: await s.readPart('ex.ex1000') }));
    expect(after).toEqual(before);
  });

  it('fails the replay check when a stored record does not match what its events give', async () => {
    const dir = makeStore();
    tmp.push(dir);
    const file = path.join(dir, 'data/parts/ex/ex1000.json');
    const pf = JSON.parse(readFileSync(file, 'utf8')) as PartFile;
    pf.records[0] = { ...pf.records[0], values: { ...pf.records[0].values, typ: { ...pf.records[0].values.typ!, value: 9, si_value: 9e-6 } } };
    writeFileSync(file, JSON.stringify(pf, null, 2) + '\n');
    const dbFile = path.join(tempDir('datumleaf-rebuild-db-'), 'datumleaf.db');
    const c = capture();
    expect(await rebuildCli(['--from-snapshot', dir, '--db', dbFile], c.io)).toBe(1);
    expect(c.err.join('\n')).toMatch(/ex\.ex1000/);
    expect(dbFilesLeft(dbFile)).toEqual([]);
  });

  it('a failed replay check removes the db it made, with its -wal and -shm', async () => {
    const dir = storeWithRecord((r) => ({ ...r, state: 'verified' }));
    const dbFile = newDbFile();
    const made: string[][] = [];
    const orig = SqliteStore.prototype.importData;
    vi.spyOn(SqliteStore.prototype, 'importData').mockImplementation(async function (this: SqliteStore, d) {
      await orig.call(this, d);
      made.push(dbFilesLeft(dbFile));
    });
    const c = capture();
    expect(await rebuildCli(['--from-snapshot', dir, '--db', dbFile], c.io)).toBe(1);
    // the import did make the db (and the WAL sidecars), so their absence afterwards is the removal
    expect(made).toEqual([[dbFile, `${dbFile}-wal`, `${dbFile}-shm`]]);
    expect(dbFilesLeft(dbFile)).toEqual([]);
  });

  it('a failed import removes the db it made, with its -wal and -shm', async () => {
    const dir = makeStore();
    tmp.push(dir);
    const dbFile = newDbFile();
    vi.spyOn(SqliteStore.prototype, 'importData').mockImplementation(async function (this: SqliteStore) {
      expect(existsSync(dbFile)).toBe(true);
      throw new Error('import refused (fake)');
    });
    const r = await rebuildFromSnapshot(dir, dbFile);
    expect(r.errors).toEqual(['import failed: import refused (fake)']);
    expect(dbFilesLeft(dbFile)).toEqual([]);
  });

  it('builds the db read-only: no audit event can be written through it during the rebuild', async () => {
    const dir = makeStore();
    tmp.push(dir);
    const dbFile = newDbFile();
    const attempts: { ok: boolean; errors?: string[] }[] = [];
    const orig = SqliteStore.prototype.importData;
    vi.spyOn(SqliteStore.prototype, 'importData').mockImplementation(async function (this: SqliteStore, d) {
      await orig.call(this, d);
      const r = await this.append(await editEx1000Write(this));
      attempts.push(r.ok ? { ok: true } : { ok: false, errors: r.errors });
    });
    expect(await rebuildFromSnapshot(dir, dbFile)).toEqual({ parts: 3, events: 3, errors: [] });
    expect(attempts).toEqual([{ ok: false, errors: ['rebuild: the db is being built from a snapshot'] }]);
    vi.restoreAllMocks();
    await expectSameAsGit(dir, dbFile);
  });

  it('fails the replay check when a stored part differs from the snapshot outside its records (the part header)', async () => {
    const dir = makeStore();
    tmp.push(dir);
    const dbFile = newDbFile();
    // the store gives back a part whose header is not the one it imported; its records are untouched
    const orig = SqliteStore.prototype.readPart;
    vi.spyOn(SqliteStore.prototype, 'readPart').mockImplementation(async function (this: SqliteStore, id: string) {
      const f = await orig.call(this, id);
      return f && id === 'ex.ex1000' ? { ...f, data: { ...f.data, part: { ...f.data.part, family: 'EX1000-CHANGED' } } } : f;
    });
    const r = await rebuildFromSnapshot(dir, dbFile);
    expect(r.errors).toEqual(['ex.ex1000: stored part differs from the snapshot']);
    expect(dbFilesLeft(dbFile)).toEqual([]);
  });

  it('fails the replay check when a stored record version differs from the replayed version', async () => {
    const dir = storeWithRecord((r) => ({ ...r, version: 2 }));
    const dbFile = newDbFile();
    const r = await rebuildFromSnapshot(dir, dbFile);
    expect(r.errors).toContain(`ex.ex1000: ${REC0.spec_id}: stored version 2 differs from replayed version 1`);
    expect(dbFilesLeft(dbFile)).toEqual([]);
  });

  it('fails the replay check when a stored record state differs from the replayed state, and through that alone', async () => {
    const dir = storeWithRecord((r) => ({ ...r, state: 'verified' }));
    const dbFile = newDbFile();
    const r = await rebuildFromSnapshot(dir, dbFile);
    expect(r.errors).toEqual([`ex.ex1000: ${REC0.spec_id}: stored state "verified" differs from replayed state "extracted"`]);
    expect(dbFilesLeft(dbFile)).toEqual([]);
  });

  it('fails the replay check when a stored disputed overlay differs from the replayed overlay, and through that alone', async () => {
    const dir = storeWithRecord((r) => ({ ...r, disputed: true }));
    const dbFile = newDbFile();
    const r = await rebuildFromSnapshot(dir, dbFile);
    expect(r.errors).toEqual([`ex.ex1000: ${REC0.spec_id}: stored disputed overlay true differs from replayed overlay false`]);
    expect(dbFilesLeft(dbFile)).toEqual([]);
  });

  it('fails when the audit log does not chain', async () => {
    const dir = makeStore();
    tmp.push(dir);
    const audit = path.join(dir, 'data/history/audit.jsonl');
    const lines = readFileSync(audit, 'utf8').split('\n').filter(Boolean);
    const e = JSON.parse(lines[1]) as HistoryEvent;
    lines[1] = JSON.stringify({ ...e, prev_hash: 'f'.repeat(e.prev_hash.length) });
    writeFileSync(audit, lines.join('\n') + '\n');
    const dbFile = path.join(tempDir('datumleaf-rebuild-db-'), 'datumleaf.db');
    const c = capture();
    expect(await rebuildCli(['--from-snapshot', dir, '--db', dbFile], c.io)).toBe(1);
    expect(c.err.join('\n')).not.toBe('');
  });
});

describe('rebuild usage', () => {
  it('exits 2 on bad arguments', async () => {
    const dbFile = path.join(tempDir('datumleaf-rebuild-db-'), 'datumleaf.db');
    const dir = tempDir('datumleaf-rebuild-snap-');
    const bad: string[][] = [
      [],
      ['--db'],
      ['--db', dbFile],
      ['--part', 'ex.ex1000'],
      ['--hot'],
      ['--db', dbFile, '--part', 'ex.ex1000', '--hot'],
      ['--from-snapshot', dir],
      ['--db', dbFile, '--from-snapshot', dir, '--hot'],
      ['--db', dbFile, '--bogus'],
    ];
    for (const argv of bad) {
      const c = capture(new FakeTarget());
      expect(await rebuildCli(argv, c.io), argv.join(' ')).toBe(2);
      expect(c.err.join('\n'), argv.join(' ')).not.toBe('');
    }
    // usage errors create no db
    expect(existsSync(dbFile) && statSync(dbFile).size > 0).toBe(false);
  });
});

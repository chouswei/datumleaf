// The rebuild CLI (#19, revised: hybrid SQLite+MemNet, design PR 55): `--db <file> --part <id>` and `--db <file> --hot`
// reload parts from SQLite into MemNet through Mirror (here an injected fake MirrorTarget, no network);
// `--from-snapshot <dir> --db <file>` rebuilds SQLite itself from a git data checkout and runs the replay check.
// Temp dirs only; fake data (test/fixtures/store.ts) and a copy of the repository's own data/.
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

/** A committed edit of REC0 (part ex.ex1000) to version 2. */
async function editEx1000(s: SqliteStore): Promise<void> {
  const file = (await s.readPart('ex.ex1000'))!;
  const part: LoadedFile<PartFile> = { file: file.file, data: { ...file.data, records: [{ ...REC0, version: 2, notes: ['edited by the rebuild suite'] }] } };
  const last: HistoryEvent | undefined = (await s.readEvents()).at(-1);
  const body: EventBody = { ...edit(bobP, REC0, 1), ts: new Date(T0).toISOString() };
  const w: StoreWrite = { events: [nextEvent(last, body, signerFor('bob'))], parts: [part], expected: await s.head(), meta };
  expect((await s.append(w)).ok).toBe(true);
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

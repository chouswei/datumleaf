import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PACKAGE_ROOT, ZERO_HASH, eventHash, nextEvent, type EventBody, type HistoryEvent } from '../src/core/index.js';
import { Journal, JournalError, chainProblems, defaultJournalFile, dirSyncUnsupported, dirsToSync, readJournal, syncDir, type JournalBase } from '../src/service/journal.js';
import { chain, principal } from './fixtures/factory.js';
import { signerFor, testRegistry } from './fixtures/keys.js';

const registry = testRegistry();
const T0 = Date.parse('2026-12-15T00:00:00.000Z');
const ts = (i: number) => new Date(T0 + i * 1000).toISOString();

/** A fake hosted write to `part` by `who` at second `i`. */
function body(i: number, part = 'ex.ex1000', who = 'alice'): EventBody {
  return { type: 'edit', principal: principal(who), payload: { part_id: part, n: i }, ts: ts(i) };
}

/** The git snapshot: three events. Its last event is the base the journal continues. */
const snapshot = chain([body(1), body(2), body(3)]);
const baseOf = (e: HistoryEvent): JournalBase => ({ seq: e.seq, hash: e.hash, ts: e.ts });
const base = baseOf(snapshot[2]);

/** `n` events that continue `start`, at seconds from..from+n-1. */
function next(start: HistoryEvent, n: number, from = start.seq + 1, part = 'ex.ex1000'): HistoryEvent[] {
  return chain(Array.from({ length: n }, (_, i) => body(from + i, part)), start);
}

function tmpFile(): string {
  return path.join(mkdtempSync(path.join(os.tmpdir(), 'dl-journal-')), 'state', 'journal.jsonl');
}

async function rejection(p: Promise<unknown>): Promise<JournalError> {
  const e = await p.then(() => undefined, (x) => x);
  expect(e).toBeInstanceOf(JournalError);
  return e as JournalError;
}

/** Every journal a test opens, so afterEach can close its file handle (issue #94). */
const opened: Journal[] = [];

/** Journal.open, remembering the journal so it is closed after the test. */
async function openJournal(...args: Parameters<typeof Journal.open>): Promise<Journal> {
  const j = await Journal.open(...args);
  opened.push(j);
  return j;
}

afterEach(async () => {
  // close() is safe on a journal that is already closed or never opened its file.
  await Promise.all(opened.splice(0).map((j) => j.close()));
});

const lines = (file: string) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as HistoryEvent);

describe('write journal', () => {
  it('appends, fsyncs and keeps every event across a reopen, with the chain and signatures checked', async () => {
    const file = tmpFile();
    const j = await openJournal(file, { registry, base });
    expect(j.events()).toEqual([]);
    expect(j.head()).toEqual({ last_seq: 3, last_hash: base.hash, last_ts: base.ts });

    const evs = next(snapshot[2], 4);
    for (const e of evs) expect(await j.append(e)).toEqual(e);
    expect(j.head()).toEqual({ last_seq: 7, last_hash: evs[3].hash, last_ts: evs[3].ts });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(lines(file)).toEqual(evs);
    await j.close();

    const again = await openJournal(file, { registry, base });
    expect(again.events()).toEqual(evs);
    expect(again.torn).toBeUndefined();
    expect(again.head()).toEqual(j.head());
    // The reopened journal continues where the old one stopped.
    const more = next(evs[3], 1);
    await again.append(more[0]);
    expect((await readJournal(file, { registry, base })).events.map((e) => e.seq)).toEqual([4, 5, 6, 7, 8]);
  });

  it('stores events frozen, so a caller cannot change the record', async () => {
    const j = await openJournal(tmpFile(), { registry, base });
    const [e] = next(snapshot[2], 1);
    const stored = await j.append(e);
    expect(Object.isFrozen(stored)).toBe(true);
    expect(Object.isFrozen(stored.payload)).toBe(true);
    expect(() => {
      (j.events()[0] as any).payload.n = 99;
    }).toThrow();
  });

  it('refuses an event that breaks the chain and writes nothing', async () => {
    const file = tmpFile();
    const j = await openJournal(file, { registry, base });
    const [e4, e5] = next(snapshot[2], 2);
    await j.append(e4);
    const before = readFileSync(file);

    const brokenPrev = nextEvent({ ...e4, hash: 'f'.repeat(64) }, body(5), signerFor('alice'));
    expect((await rejection(j.append(brokenPrev))).problems.join()).toMatch(/prev_hash does not match/);

    const repeated = nextEvent(snapshot[2], body(5), signerFor('alice')); // seq 4 again
    const r = await rejection(j.append(repeated));
    expect(r.code).toBe('refused');
    expect(r.problems.join()).toMatch(/seq 4 is already used; expected 5/);

    const skipped = nextEvent(e5, body(6), signerFor('alice')); // seq 6 before 5
    expect((await rejection(j.append(skipped))).problems.join()).toMatch(/seq 6 skips ahead/);

    const earlier = nextEvent(e4, { ...body(5), ts: ts(3) }, signerFor('alice'));
    expect((await rejection(j.append(earlier))).problems.join()).toMatch(/ts .* is earlier than the previous event/);

    const sameTs = nextEvent(e4, { ...body(5), ts: e4.ts }, signerFor('alice'));
    expect(chainProblems({ seq: 4, hash: e4.hash, ts: e4.ts }, sameTs, registry)).toEqual([]); // an equal ts is allowed

    expect(readFileSync(file)).toEqual(before);
    expect(j.head().last_seq).toBe(4);
    await j.append(e5);
    expect(j.head().last_seq).toBe(5);
  });

  it('refuses an altered, unsigned or unknown-key event', async () => {
    const file = tmpFile();
    const j = await openJournal(file, { registry: testRegistry(['alice']), base: null });

    const unsigned = nextEvent(undefined, body(1));
    expect((await rejection(j.append(unsigned))).problems.join()).toMatch(/unsigned event/);

    const unknown = nextEvent(undefined, body(1, 'ex.ex1000', 'bob'), signerFor('bob'));
    expect((await rejection(j.append(unknown))).problems.join()).toMatch(/unknown key/);

    const good = nextEvent(undefined, body(1), signerFor('alice'));
    const altered = { ...good, payload: { part_id: 'ex.ex1000', n: 2 } };
    expect((await rejection(j.append(altered))).problems.join()).toMatch(/hash does not match/);
    const rehashed = { ...altered, hash: eventHash(altered) };
    expect((await rejection(j.append(rehashed))).problems.join()).toMatch(/signature does not verify/);

    expect(existsSync(file)).toBe(false); // nothing was ever written
    await j.append(good);
    expect(lines(file)).toEqual([good]);
  });

  it('checks the hash chain and signatures on open', async () => {
    const file = tmpFile();
    const j = await openJournal(file, { registry, base });
    const evs = next(snapshot[2], 3);
    for (const e of evs) await j.append(e);
    await j.close();

    const text = readFileSync(file, 'utf8');
    writeFileSync(file, text.replace('"n":5', '"n":50'));
    const e = await rejection(openJournal(file, { registry, base }));
    expect(e.code).toBe('corrupt');
    expect(e.problems.join()).toMatch(/event #5: hash does not match/);

    const altered = { ...evs[1], payload: { part_id: 'ex.ex1000', n: 50 } };
    const rehashed = { ...altered, hash: eventHash(altered) };
    writeFileSync(file, [evs[0], rehashed, evs[2]].map((x) => JSON.stringify(x) + '\n').join(''));
    const e2 = await rejection(openJournal(file, { registry, base }));
    expect(e2.problems.join()).toMatch(/event #5: signature does not verify/);
    expect(e2.problems.join()).toMatch(/event #6: prev_hash does not match/);

    writeFileSync(file, JSON.stringify(evs[0]) + '\nnot json\n' + JSON.stringify(evs[1]) + '\n');
    expect((await rejection(openJournal(file, { registry, base }))).problems.join()).toMatch(/line 2: not valid JSON/);
  });

  it('continues the snapshot base and refuses a journal that does not', async () => {
    const file = tmpFile();
    const evs = next(snapshot[2], 3); // seq 4..6
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, evs.map((x) => JSON.stringify(x) + '\n').join(''));

    // The nightly snapshot has taken in seq 4 and 5: the base lies inside the journal and must match it.
    const later = await openJournal(file, { registry, base: baseOf(evs[1]) });
    expect(later.head().last_seq).toBe(6);
    expect(later.eventsForPart('ex.ex1000', 5).map((e) => e.seq)).toEqual([6]);

    const other = chain([body(1), body(2), body(3), body(4, 'ex.other')]);
    const mismatch = await rejection(openJournal(file, { registry, base: baseOf(other[3]) }));
    expect(mismatch.problems.join()).toMatch(/event #4 in the journal differs from event #4 in the snapshot/);

    const otherAt3 = chain([body(1), body(2), body(3, 'ex.other')])[2];
    expect((await rejection(openJournal(file, { registry, base: baseOf(otherAt3) }))).problems.join()).toMatch(/prev_hash does not match the snapshot's last event #3/);
    expect((await rejection(openJournal(file, { registry, base: baseOf(snapshot[1]) }))).problems.join()).toMatch(/events 3 to 3 are missing/);
    const ahead = next(evs[2], 1)[0];
    expect((await rejection(openJournal(file, { registry, base: baseOf(ahead) }))).problems.join()).toMatch(/snapshot \(seq 7\) is ahead of the journal/);
    expect((await rejection(openJournal(file, { registry, base: null }))).problems.join()).toMatch(/events 1 to 3 are missing/);

    // An empty journal on an empty chain starts at seq 1 with the zero hash.
    const empty = await openJournal(tmpFile(), { registry, base: null });
    expect(empty.head()).toEqual({ last_seq: 0, last_hash: ZERO_HASH });
    await empty.append(snapshot[0]);
    expect(empty.head().last_seq).toBe(1);
  });

  it('refuses a first event that does not continue the base, and one earlier than the base ts', async () => {
    const j = await openJournal(tmpFile(), { registry, base });
    const notLinked = chain([body(1), body(2), body(3), body(4)])[3];
    expect((await rejection(j.append({ ...notLinked, seq: 4, prev_hash: '1'.repeat(64) }))).problems.join()).toMatch(/prev_hash does not match the hash of event #3/);
    const early = nextEvent(snapshot[2], { ...body(4), ts: ts(2) }, signerFor('alice'));
    expect((await rejection(j.append(early))).problems.join()).toMatch(/is earlier than the previous event/);
  });

  it('reports a torn last line on open, refuses appends until it is repaired, and keeps its bytes', async () => {
    const file = tmpFile();
    const j = await openJournal(file, { registry, base });
    const evs = next(snapshot[2], 3);
    await j.append(evs[0]);
    await j.append(evs[1]);
    await j.close();
    const whole = statSync(file).size;
    const third = JSON.stringify(evs[2]) + '\n';
    const partial = third.slice(0, 40);
    appendFileSync(file, partial); // a crash in the middle of the third append

    const read = await readJournal(file, { registry, base });
    expect(read.torn).toEqual({ offset: whole, bytes: Buffer.byteLength(partial) });
    expect(read.events.map((e) => e.seq)).toEqual([4, 5]);

    const t = await openJournal(file, { registry, base });
    expect(t.torn).toEqual({ offset: whole, bytes: Buffer.byteLength(partial) });
    expect(t.events().map((e) => e.seq)).toEqual([4, 5]);
    expect(t.head().last_seq).toBe(5);
    expect(t.writable).toMatchObject({ ok: false, code: 'torn' });
    const refused = await rejection(t.append(evs[2]));
    expect(refused.code).toBe('torn');
    expect(statSync(file).size).toBe(whole + Buffer.byteLength(partial)); // never silently dropped

    const side = await t.repairTornTail(new Date('2026-12-15T01:02:03.004Z'));
    expect(side).toBe(`${file}.torn-${whole}-20261215T010203004Z`);
    expect(readFileSync(side!, 'utf8')).toBe(partial);
    expect(statSync(file).size).toBe(whole);
    expect(t.torn).toBeUndefined();
    expect(await t.repairTornTail()).toBeUndefined();

    await t.append(evs[2]);
    await t.close();
    const clean = await openJournal(file, { registry, base });
    expect(clean.torn).toBeUndefined();
    expect(clean.events()).toEqual(evs);
  });

  it('treats a whole event without its newline as torn, because its append never returned', async () => {
    const file = tmpFile();
    const evs = next(snapshot[2], 2);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(evs[0]) + '\n' + JSON.stringify(evs[1]));
    const j = await openJournal(file, { registry, base });
    expect(j.torn).toEqual({ offset: JSON.stringify(evs[0]).length + 1, bytes: JSON.stringify(evs[1]).length });
    expect(j.events()).toEqual([evs[0]]);

    // A file that is only a torn line (the very first append crashed).
    writeFileSync(file, '{"seq":4,"ts"');
    const k = await openJournal(file, { registry, base });
    expect(k.torn).toEqual({ offset: 0, bytes: 13 });
    expect(k.events()).toEqual([]);
    expect(k.head().last_seq).toBe(3);
  });

  it('keeps seq order when appends overlap', async () => {
    const file = tmpFile();
    const j = await openJournal(file, { registry, base });
    const evs = next(snapshot[2], 30);
    const stored = await Promise.all(evs.map((e) => j.append(e)));
    expect(stored.map((e) => e.seq)).toEqual(evs.map((e) => e.seq));
    expect(lines(file).map((e) => e.seq)).toEqual(evs.map((e) => e.seq));
    await j.close();
    expect((await openJournal(file, { registry, base })).events()).toEqual(evs);
  });

  it('lets exactly one of two events with the same seq in', async () => {
    const file = tmpFile();
    const j = await openJournal(file, { registry, base });
    const a = nextEvent(snapshot[2], body(4, 'ex.ex1000', 'alice'), signerFor('alice'));
    const b = nextEvent(snapshot[2], body(4, 'ex.ex1000', 'bob'), signerFor('bob'));
    const results = await Promise.allSettled([j.append(a), j.append(b)]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(((results[1] as PromiseRejectedResult).reason as JournalError).code).toBe('refused');
    expect(lines(file)).toEqual([a]);
  });

  it('refuses to write after another writer changed the file', async () => {
    const file = tmpFile();
    const first = await openJournal(file, { registry, base });
    const second = await openJournal(file, { registry, base });
    const evs = next(snapshot[2], 2);
    await first.append(evs[0]);
    const e = await rejection(second.append(evs[0]));
    expect(e.code).toBe('conflict');
    expect(lines(file)).toEqual([evs[0]]);
  });

  it('refuses every later append after a failed fsync, and reopening shows what is on disk', async () => {
    const file = tmpFile();
    let fail = false;
    const j = await openJournal(file, {
      registry, base, sync: {
        file: async (fh) => {
          if (fail) throw new Error('EIO: simulated fsync failure');
          await fh.sync();
        },
      },
    });
    const evs = next(snapshot[2], 3);
    await j.append(evs[0]);
    fail = true;
    expect((await rejection(j.append(evs[1]))).code).toBe('failed');
    fail = false;
    const after = await rejection(j.append(evs[2]));
    expect(after.code).toBe('failed');
    expect(after.problems.join()).toMatch(/reopen the journal/);
    expect(j.head().last_seq).toBe(4);
    await j.close();
    // The line reached the file before the fsync failed, so the reopened journal holds it.
    expect((await openJournal(file, { registry, base })).events().map((e) => e.seq)).toEqual([4, 5]);
  });

  it('resolves an append only after the file fsync has finished, with the line written before it', async () => {
    const file = tmpFile();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const syncStarted = new Promise<string>((r) => (started = () => r('sync started')));
    const order: string[] = [];
    const j = await openJournal(file, {
      registry, base, sync: {
        file: async (fh) => {
          order.push(`sync start, file has ${lines(file).length} line(s)`);
          started();
          await gate;
          await fh.sync();
          order.push('sync end');
        },
      },
    });
    const [e] = next(snapshot[2], 1);
    let settled = false;
    const p = j.append(e).then((x) => {
      settled = true;
      order.push('append resolved');
      return x;
    });

    // The fsync is reached before the append resolves, and the append waits for it.
    expect(await Promise.race([syncStarted, p.then(() => 'append resolved')])).toBe('sync started');
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    expect(j.head().last_seq).toBe(3);
    expect(j.events()).toEqual([]);

    release();
    expect(await p).toEqual(e);
    expect(j.head().last_seq).toBe(4);
    expect(order).toEqual(['sync start, file has 1 line(s)', 'sync end', 'append resolved']);
  });

  it('fsyncs a new journal\'s directory and every directory created for it, deepest first, once', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'dl-journal-dirs-'));
    const file = path.join(root, 'state', 'datumleaf', 'journal.jsonl');
    const dirs: string[] = [];
    const sync = { dir: (d: string) => { dirs.push(d); syncDir(d); } };
    const j = await openJournal(file, { registry, base, sync });
    const evs = next(snapshot[2], 3);
    await j.append(evs[0]);
    // datumleaf/ holds the file, state/ holds datumleaf/, and root (which existed) holds state/.
    expect(dirs).toEqual([path.join(root, 'state', 'datumleaf'), path.join(root, 'state'), root]);
    await j.append(evs[1]);
    expect(dirs).toHaveLength(3);
    await j.close();

    // Reopening an existing file fsyncs no directory.
    const again = await openJournal(file, { registry, base, sync });
    await again.append(evs[2]);
    expect(dirs).toHaveLength(3);

    // A new file in a directory that already exists: only that directory.
    const flat: string[] = [];
    const k = await openJournal(path.join(root, 'state', 'other.jsonl'), { registry, base, sync: { dir: (d) => { flat.push(d); syncDir(d); } } });
    await k.append(evs[0]);
    expect(flat).toEqual([path.join(root, 'state')]);
  });

  it('fails the first append when a directory fsync fails, and refuses every later append', async () => {
    const file = tmpFile();
    let fileSyncs = 0;
    const j = await openJournal(file, {
      registry, base, sync: {
        dir: () => {
          throw Object.assign(new Error('EIO: simulated directory fsync failure'), { code: 'EIO' });
        },
        file: async (fh) => {
          fileSyncs++;
          await fh.sync();
        },
      },
    });
    const evs = next(snapshot[2], 2);
    const e = await rejection(j.append(evs[0]));
    expect(e.code).toBe('failed');
    expect(e.problems.join()).toMatch(/fsyncing its directories failed \(EIO/);
    expect(fileSyncs).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(''); // nothing was written
    expect(j.head().last_seq).toBe(3);
    expect((await rejection(j.append(evs[0]))).code).toBe('failed');
    await j.close();
  });

  it('reads all events, a part\'s events above a seq, and the head', async () => {
    const j = await openJournal(tmpFile(), { registry, base });
    const evs = chain([body(4, 'ex.a'), body(5, 'ex.b'), body(6, 'ex.a'), { type: 'add_source', principal: principal('alice'), payload: { document_id: 'ex-ds-1' }, ts: ts(7) }, body(8, 'ex.a')], snapshot[2]);
    for (const e of evs) await j.append(e);
    expect(j.events().map((e) => e.seq)).toEqual([4, 5, 6, 7, 8]);
    expect(j.eventsForPart('ex.a').map((e) => e.seq)).toEqual([4, 6, 8]);
    expect(j.eventsForPart('ex.a', 4).map((e) => e.seq)).toEqual([6, 8]);
    expect(j.eventsForPart('ex.a', 8)).toEqual([]);
    expect(j.eventsForPart('ex.c')).toEqual([]);
    expect(j.head()).toEqual({ last_seq: 8, last_hash: evs[4].hash, last_ts: evs[4].ts });
  });

  it('refuses appends after close', async () => {
    const j = await openJournal(tmpFile(), { registry, base });
    await j.close();
    expect((await rejection(j.append(next(snapshot[2], 1)[0]))).code).toBe('closed');
  });
});

describe('directory fsync', () => {
  it('lists the directory, each new directory and the one above the topmost new one, deepest first', () => {
    expect(dirsToSync('/a/b/c', undefined)).toEqual(['/a/b/c']);
    expect(dirsToSync('/a/b/c', '/a/b/c')).toEqual(['/a/b/c', '/a/b']);
    expect(dirsToSync('/a/b/c', '/a/b')).toEqual(['/a/b/c', '/a/b', '/a']);
    expect(dirsToSync('/a', '/a')).toEqual(['/a', '/']);
  });

  it('fsyncs a real directory and throws on an error, skipping only what Windows cannot do', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'dl-journal-sync-'));
    expect(() => syncDir(dir)).not.toThrow();
    expect(() => syncDir(path.join(dir, 'missing'), 'linux')).toThrow(/ENOENT/);
    expect(() => syncDir(path.join(dir, 'missing'), 'win32')).toThrow(/ENOENT/);
    expect(dirSyncUnsupported('EISDIR', 'win32')).toBe(true);
    expect(dirSyncUnsupported('EPERM', 'win32')).toBe(true);
    expect(dirSyncUnsupported('EIO', 'win32')).toBe(false);
    expect(dirSyncUnsupported('EISDIR', 'linux')).toBe(false);
    expect(dirSyncUnsupported('EPERM', 'darwin')).toBe(false);
  });
});

describe('journal path', () => {
  it('comes from DATUMLEAF_JOURNAL_FILE, else ~/.local/state/datumleaf/journal.jsonl', () => {
    expect(defaultJournalFile({ DATUMLEAF_JOURNAL_FILE: '/var/lib/datumleaf/journal.jsonl' }, '/home/u')).toBe('/var/lib/datumleaf/journal.jsonl');
    expect(defaultJournalFile({ DATUMLEAF_JOURNAL_FILE: '  ' }, '/home/u')).toBe('/home/u/.local/state/datumleaf/journal.jsonl');
    expect(defaultJournalFile({}, '/home/u')).toBe('/home/u/.local/state/datumleaf/journal.jsonl');
  });

  it('refuses a file inside a git working tree', async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), 'dl-journal-git-'));
    mkdirSync(path.join(repo, '.git'));
    const e = await rejection(openJournal(path.join(repo, 'state', 'journal.jsonl'), { registry, base }));
    expect(e.code).toBe('path');
  });

  it.skipIf(!existsSync(path.join(PACKAGE_ROOT, '.git')))('can never append to the repo\'s audit log', async () => {
    const audit = path.join(PACKAGE_ROOT, 'data', 'history', 'audit.jsonl');
    const before = readFileSync(audit);
    expect((await rejection(openJournal(audit, { registry, base }))).code).toBe('path');
    expect(readFileSync(audit)).toEqual(before);
  });
});

import { existsSync, mkdirSync, openSync, closeSync, fsyncSync } from 'node:fs';
import { open, readFile, type FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ZERO_HASH } from '../core/canonical.js';
import { eventHash } from '../core/history.js';
import { verifyIdentity, type OperatorRegistry } from '../core/identity.js';
import { partOfEvent } from '../core/store-port.js';
import type { HistoryEvent } from '../core/types.js';

/**
 * Write journal: the append-only record of every accepted hosted write (docs/BACKEND-MEMNET.md sections 3, 5, 7
 * and 8; issue #15).
 *
 * MemNet's own persistence can lose acknowledged writes, so every write is appended here and fsynced before it is
 * applied to the part's session. The journal plus the git snapshot are the truth; a session is a copy that may vanish.
 *
 * Format: the same as data/history/audit.jsonl, one signed event per line. The journal continues the one global hash
 * chain from the last event of the git snapshot (the `base`): its first event has seq base.seq + 1 and
 * prev_hash = base.hash. Once the nightly snapshot has taken in some journal events, the base lies inside the journal
 * and must match the journal event with the same seq.
 *
 * Rules:
 * - Append only. An event is refused, with nothing written, when its seq, prev_hash or ts breaks the chain
 *   (ts must not decrease), when its hash does not match its content, or when it is not validly signed by a key in
 *   the operator registry.
 * - `append` resolves only after the line is written and the file is fsynced. Appends run one at a time, in call order.
 * - Creating the file fsyncs its directory, and every directory created for it plus the one above the topmost new
 *   directory, deepest first, so a new journal survives a power loss right after its first append. A directory fsync
 *   error fails the append, except where the platform cannot fsync a directory at all (Windows).
 * - A torn last line (a crash in the middle of an append) is found on open and reported in `torn`; it is never dropped
 *   silently. While it is there, appends are refused. `repairTornTail` moves its bytes to a side file and cuts them off.
 *   A torn line was never acknowledged, because `append` had not resolved.
 * - One writer. One Journal object in one process writes the file. Before each append it checks that the file still
 *   has the size it left it at, so a second writer is noticed and refused rather than interleaved.
 * - The file lives outside git (default ~/.local/state/datumleaf/journal.jsonl, or DATUMLEAF_JOURNAL_FILE). A path
 *   inside a git working tree is refused, so the journal can never be the repo's data/history/audit.jsonl.
 */

/** The last event of the git snapshot's audit log: the point the journal continues from. */
export interface JournalBase {
  seq: number;
  hash: string;
  ts: string;
}

/** The last global seq and hash: the last journal event, or the base when the journal has none after it. */
export interface JournalHead {
  last_seq: number;
  last_hash: string;
  /** ts of that event; absent only for the empty chain (no base, no events) */
  last_ts?: string;
}

/** A last line with no newline at its end: the bytes of an append that did not finish. */
export interface TornTail {
  /** byte offset where the torn line starts (the file is whole up to here) */
  offset: number;
  /** how many bytes the torn line has */
  bytes: number;
}

export type JournalErrorCode =
  /** the event does not continue the chain, or its hash or signature is wrong; nothing was written */
  | 'refused'
  /** the file ends in a torn line; repair it before appending */
  | 'torn'
  /** the file on open has a bad line, a broken chain or does not continue the base */
  | 'corrupt'
  /** the file changed under this writer (another process or another Journal object wrote it) */
  | 'conflict'
  /** an earlier write or fsync failed; reopen the journal to see what is on disk */
  | 'failed'
  /** the path is not allowed (inside a git working tree) */
  | 'path'
  | 'closed';

export class JournalError extends Error {
  constructor(readonly code: JournalErrorCode, readonly problems: string[]) {
    super(`journal ${code}: ${problems.join('; ')}`);
    this.name = 'JournalError';
  }
}

export interface JournalOptions {
  /** operator keys; every event must be signed by a key in it */
  registry: OperatorRegistry;
  /** the last event of the git snapshot's audit log, or null when the chain is empty */
  base: JournalBase | null;
  /** test hook: replaces the file and directory fsyncs (see JournalSync); a throw simulates a failed fsync */
  sync?: Partial<JournalSync>;
}

/** The fsyncs the journal makes. Every fsync goes through these two, so a test can watch or delay them. */
export interface JournalSync {
  /** fsync the journal file; default `fh.sync()` */
  file(fh: FileHandle): Promise<void>;
  /** fsync a directory, so its entries (a new file or a new subdirectory) are durable; default `syncDir` */
  dir(dir: string): void;
}

/** What a journal file holds, read and checked but not opened for writing. */
export interface JournalRead {
  events: HistoryEvent[];
  head: JournalHead;
  torn?: TornTail;
  /** bytes of the file up to the torn line (or the whole file) */
  size: number;
}

/** DATUMLEAF_JOURNAL_FILE, else ~/.local/state/datumleaf/journal.jsonl. */
export function defaultJournalFile(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return env.DATUMLEAF_JOURNAL_FILE?.trim() || path.join(home, '.local', 'state', 'datumleaf', 'journal.jsonl');
}

/** The nearest directory at or above `file`'s directory that holds a `.git` entry, or undefined. */
export function gitRootAbove(file: string): string | undefined {
  let dir = path.dirname(path.resolve(file));
  for (;;) {
    if (existsSync(path.join(dir, '.git'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

function assertOutsideGit(file: string): void {
  const root = gitRootAbove(file);
  if (root) throw new JournalError('path', [`journal file ${file} is inside the git working tree ${root}; the journal lives outside git (set DATUMLEAF_JOURNAL_FILE)`]);
}

type Tip = { seq: number; hash: string; ts?: string } | null;

const HEX64 = /^[0-9a-f]{64}$/;

/** Why `e` cannot follow `prev` in the chain, as one-line problems (empty when it can). */
export function chainProblems(prev: Tip, e: unknown, registry: OperatorRegistry): string[] {
  const ev = e as HistoryEvent;
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return ['event is not an object'];
  const shape: string[] = [];
  if (!Number.isSafeInteger(ev.seq)) shape.push('seq is not a whole number');
  if (typeof ev.ts !== 'string' || Number.isNaN(Date.parse(ev.ts))) shape.push('ts is not a date-time');
  if (typeof ev.type !== 'string' || !ev.type) shape.push('type is missing');
  if (!ev.principal || typeof ev.principal !== 'object') shape.push('principal is missing');
  if (typeof ev.prev_hash !== 'string' || !HEX64.test(ev.prev_hash)) shape.push('prev_hash is not a sha256 hex');
  if (typeof ev.hash !== 'string' || !HEX64.test(ev.hash)) shape.push('hash is not a sha256 hex');
  if (shape.length) return shape.map((p) => `event${Number.isSafeInteger(ev.seq) ? ` #${ev.seq}` : ''}: ${p}`);

  const out: string[] = [];
  const at = `event #${ev.seq}`;
  const wantSeq = (prev?.seq ?? 0) + 1;
  if (ev.seq !== wantSeq) out.push(ev.seq <= (prev?.seq ?? 0) ? `${at}: seq ${ev.seq} is already used; expected ${wantSeq}` : `${at}: seq ${ev.seq} skips ahead; expected ${wantSeq}`);
  if (ev.prev_hash !== (prev?.hash ?? ZERO_HASH)) out.push(`${at}: prev_hash does not match the hash of event #${prev?.seq ?? 0}`);
  if (prev?.ts !== undefined && Date.parse(ev.ts) < Date.parse(prev.ts)) out.push(`${at}: ts ${ev.ts} is earlier than the previous event's ts ${prev.ts}`);
  if (eventHash(ev) !== ev.hash) out.push(`${at}: hash does not match its content`);
  const id = verifyIdentity(ev, registry);
  if (id.kind === 'invalid') out.push(`${at}: ${id.error}`);
  else if (id.kind !== 'signed') out.push(`${at}: unsigned event; every journal event is signed`);
  return out;
}

/** Check that the journal's first event and the base belong to one chain. */
function baseProblems(base: JournalBase | null, events: HistoryEvent[]): string[] {
  if (!events.length) return [];
  const first = events[0];
  const last = events[events.length - 1];
  const b = base ?? { seq: 0, hash: ZERO_HASH, ts: undefined as string | undefined };
  if (b.seq < first.seq - 1) return [`the journal starts at seq ${first.seq} but the snapshot ends at seq ${b.seq}: events ${b.seq + 1} to ${first.seq - 1} are missing`];
  if (b.seq > last.seq) return [`the snapshot (seq ${b.seq}) is ahead of the journal (last seq ${last.seq}): this journal is older than the snapshot`];
  if (b.seq === first.seq - 1) {
    const out: string[] = [];
    if (first.prev_hash !== b.hash) out.push(`event #${first.seq}: prev_hash does not match the snapshot's last event #${b.seq}`);
    if (b.ts !== undefined && Date.parse(first.ts) < Date.parse(b.ts)) out.push(`event #${first.seq}: ts ${first.ts} is earlier than the snapshot's last event ts ${b.ts}`);
    return out;
  }
  const same = events[b.seq - first.seq];
  return same.hash === b.hash ? [] : [`event #${b.seq} in the journal differs from event #${b.seq} in the snapshot`];
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v as object)) deepFreeze(x);
  }
  return v;
}

/**
 * Parse and check journal file bytes. Throws JournalError('corrupt') on a bad complete line, a broken chain, a bad
 * signature or a journal that does not continue the base. A torn last line is returned in `torn`, not thrown.
 */
export function parseJournal(buf: Buffer, opts: Pick<JournalOptions, 'registry' | 'base'>): JournalRead {
  const nl = buf.lastIndexOf(0x0a);
  const size = nl + 1;
  const torn = size < buf.length ? { offset: size, bytes: buf.length - size } : undefined;
  const problems: string[] = [];
  const events: HistoryEvent[] = [];
  const lines = size ? buf.subarray(0, size - 1).toString('utf8').split('\n') : [];
  lines.forEach((line, i) => {
    let e: HistoryEvent;
    try {
      e = JSON.parse(line);
    } catch {
      problems.push(`line ${i + 1}: not valid JSON`);
      return;
    }
    if (events.length) problems.push(...chainProblems(events[events.length - 1], e, opts.registry));
    else {
      // The first event links to the base (checked below); here only its own content, hash and signature.
      problems.push(...chainProblems({ seq: (e as any)?.seq - 1, hash: (e as any)?.prev_hash, ts: undefined }, e, opts.registry));
    }
    events.push(deepFreeze(e));
  });
  if (!problems.length) problems.push(...baseProblems(opts.base, events));
  if (problems.length) throw new JournalError('corrupt', problems);
  const last = events[events.length - 1];
  const b = opts.base;
  const head: JournalHead = last && (!b || last.seq >= b.seq)
    ? { last_seq: last.seq, last_hash: last.hash, last_ts: last.ts }
    : b ? { last_seq: b.seq, last_hash: b.hash, last_ts: b.ts } : { last_seq: 0, last_hash: ZERO_HASH };
  return { events, head, torn, size };
}

/** Read and check a journal file without opening it for writing. A missing file is an empty journal. */
export async function readJournal(file: string, opts: Pick<JournalOptions, 'registry' | 'base'>): Promise<JournalRead> {
  let buf: Buffer;
  try {
    buf = await readFile(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    buf = Buffer.alloc(0);
  }
  return parseJournal(buf, opts);
}

/**
 * Whether a directory fsync error only says the platform cannot fsync a directory: on Windows, opening a directory
 * gives EISDIR and fsyncing one gives EPERM. Anywhere else every error is real.
 */
export function dirSyncUnsupported(code: string | undefined, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && (code === 'EISDIR' || code === 'EPERM');
}

/** fsync a directory, so its entries are durable. Throws on an error, unless dirSyncUnsupported says to skip it. */
export function syncDir(dir: string, platform: NodeJS.Platform = process.platform): void {
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    if (!dirSyncUnsupported((e as NodeJS.ErrnoException).code, platform)) throw e;
  }
}

/**
 * The directories to fsync after creating a file in `dir`, deepest first: `dir` itself, and when mkdir created
 * `firstCreated` (the topmost new directory) and the ones below it, each of those and the directory above
 * `firstCreated`, which holds its entry.
 */
export function dirsToSync(dir: string, firstCreated: string | undefined): string[] {
  let d = path.resolve(dir);
  const out = [d];
  if (firstCreated === undefined) return out;
  const top = path.resolve(firstCreated);
  while (d !== top && path.dirname(d) !== d) {
    d = path.dirname(d);
    out.push(d);
  }
  const above = path.dirname(top);
  if (above !== top) out.push(above);
  return out;
}

export class Journal {
  private state: JournalRead;
  private handle: FileHandle | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private failure: string | undefined;
  private closed = false;
  private readonly sync: JournalSync;

  private constructor(readonly file: string, private readonly opts: JournalOptions, state: JournalRead) {
    this.state = state;
    this.sync = { file: (fh) => fh.sync(), dir: (d) => syncDir(d), ...opts.sync };
  }

  /**
   * Open the journal at `file`: read it, check every line, the chain, the signatures and the link to `base`.
   * A missing file is an empty journal; it is created on the first append. Throws JournalError('corrupt') when the
   * file is damaged anywhere but its last line, and JournalError('path') when the file is inside a git working tree.
   * A torn last line is reported in `torn` and blocks appends until `repairTornTail`.
   */
  static async open(file: string, opts: JournalOptions): Promise<Journal> {
    assertOutsideGit(file);
    return new Journal(file, opts, await readJournal(file, opts));
  }

  /** The torn last line found on open, until it is repaired. */
  get torn(): TornTail | undefined {
    return this.state.torn;
  }

  /** Whether an append can be tried now, and why not. */
  get writable(): { ok: true } | { ok: false; code: JournalErrorCode; reason: string } {
    if (this.closed) return { ok: false, code: 'closed', reason: 'the journal is closed' };
    if (this.failure) return { ok: false, code: 'failed', reason: this.failure };
    const t = this.state.torn;
    if (t) return { ok: false, code: 'torn', reason: `the journal ends in a torn line (${t.bytes} bytes at offset ${t.offset}); repair it before appending` };
    return { ok: true };
  }

  /** Every journal event, in seq order. Events are frozen. */
  events(): HistoryEvent[] {
    return [...this.state.events];
  }

  /** The journal events that touch `partId` with seq above `afterSeq` (see partOfEvent), in seq order. */
  eventsForPart(partId: string, afterSeq = 0): HistoryEvent[] {
    return this.state.events.filter((e) => e.seq > afterSeq && partOfEvent(e) === partId);
  }

  /** The last global seq and hash: the last journal event, or the base when there is none after it. */
  head(): JournalHead {
    return { ...this.state.head };
  }

  /**
   * Append one signed event and fsync the file. Resolves with the stored event once it is on disk. Rejects with
   * JournalError('refused') and writes nothing when the event does not continue the head. Appends run one at a time in
   * call order, so events appended in seq order land in seq order even when the calls overlap.
   *
   * When a write or fsync fails the promise rejects with JournalError('failed') and the journal refuses every later
   * append: the line may or may not be on disk, and only reopening the file tells which.
   */
  append(event: HistoryEvent): Promise<HistoryEvent> {
    return this.enqueue(async () => {
      const w = this.writable;
      if (!w.ok) throw new JournalError(w.code, [w.reason]);
      const h = this.state.head;
      const problems = chainProblems({ seq: h.last_seq, hash: h.last_hash, ts: h.last_ts }, event, this.opts.registry);
      if (problems.length) throw new JournalError('refused', problems);

      const line = JSON.stringify(event) + '\n';
      const stored = deepFreeze(JSON.parse(line) as HistoryEvent);
      const buf = Buffer.from(line, 'utf8');
      const fh = await this.fileHandle();
      const { size } = await fh.stat();
      if (size !== this.state.size) {
        throw new JournalError('conflict', [`the journal file is ${size} bytes but this writer left it at ${this.state.size}; another writer changed it (reopen the journal)`]);
      }
      try {
        let off = 0;
        while (off < buf.length) off += (await fh.write(buf, off, buf.length - off)).bytesWritten;
        await this.sync.file(fh);
      } catch (e) {
        this.failure = `an append of event #${event.seq} failed (${(e as Error).message}); reopen the journal to see whether it is on disk`;
        throw new JournalError('failed', [this.failure]);
      }
      this.state = {
        events: [...this.state.events, stored],
        head: { last_seq: stored.seq, last_hash: stored.hash, last_ts: stored.ts },
        size: this.state.size + buf.length,
      };
      return stored;
    });
  }

  /**
   * Move a torn last line out of the way: copy its bytes to `<file>.torn-<offset>-<time>` (fsynced), then cut the
   * journal back to its last whole line (fsynced). Resolves with the side file, or undefined when there was no torn
   * line. The torn line was never acknowledged, so the chain loses nothing; the side file keeps it for inspection.
   */
  repairTornTail(now: Date = new Date()): Promise<string | undefined> {
    return this.enqueue(async () => {
      if (this.closed) throw new JournalError('closed', ['the journal is closed']);
      const t = this.state.torn;
      if (!t) return undefined;
      const fh = await this.fileHandle();
      const { size } = await fh.stat();
      if (size !== t.offset + t.bytes) {
        throw new JournalError('conflict', [`the journal file is ${size} bytes but was ${t.offset + t.bytes} when opened; another writer changed it (reopen the journal)`]);
      }
      const bytes = Buffer.alloc(t.bytes);
      await fh.read(bytes, 0, t.bytes, t.offset);
      const side = `${this.file}.torn-${t.offset}-${now.toISOString().replace(/[-:.]/g, '')}`;
      const sh = await open(side, 'wx', 0o600);
      try {
        await sh.write(bytes, 0, bytes.length);
        await sh.sync();
      } finally {
        await sh.close();
      }
      try {
        this.sync.dir(path.dirname(path.resolve(this.file)));
      } catch (e) {
        throw new JournalError('failed', [`the torn line was copied to ${side}, but fsyncing its directory failed (${(e as Error).message}); the journal is unchanged, so repair again`]);
      }
      await fh.truncate(t.offset);
      await fh.sync();
      this.state = { ...this.state, torn: undefined, size: t.offset };
      return side;
    });
  }

  /** Wait for pending appends, then close the file. Later appends are refused. */
  close(): Promise<void> {
    return this.enqueue(async () => {
      this.closed = true;
      const fh = this.handle;
      this.handle = undefined;
      await fh?.close();
    });
  }

  private async fileHandle(): Promise<FileHandle> {
    if (this.handle) return this.handle;
    const dir = path.dirname(path.resolve(this.file));
    // The topmost directory mkdir created, or undefined when `dir` already existed.
    const created = mkdirSync(dir, { recursive: true, mode: 0o700 });
    const existed = existsSync(this.file);
    // 'a+': O_APPEND, so every write goes to the end and nothing is rewritten in place; reads are for repairTornTail.
    this.handle = await open(this.file, 'a+', 0o600);
    if (!existed) {
      try {
        for (const d of dirsToSync(dir, created)) this.sync.dir(d);
      } catch (e) {
        this.failure = `the journal file was created but fsyncing its directories failed (${(e as Error).message}); reopen the journal`;
        throw new JournalError('failed', [this.failure]);
      }
    }
    return this.handle;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

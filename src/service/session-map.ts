import { execFileSync } from 'node:child_process';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';

/**
 * Session map: part id -> current MemNet session id (docs/BACKEND-MEMNET.md sections 1, 3 and 6).
 *
 * MemNet mints session ids (`mn_` plus 8 hex digits); the caller cannot choose one. The stable id is the part id
 * (`ti.ref50`), so the service keeps this map. Clients never see session ids. The map is a cache, not a store: when
 * its file is missing or corrupt the service starts empty, and `rebuildMapFromGit` lists every part id from git so
 * the service knows every part even with an empty map. Refilling entries on a miss is not built (see below).
 *
 * On disk it is one JSON file on the service host, written atomically: a temp file in the same directory, fsync,
 * rename over the old file, fsync the directory. A crash at any point leaves either the old file or the new one.
 *
 * One writer. One process owns the map file, and the service keeps one `SessionMap` per file. Each instance writes
 * its own in-memory copy, so two instances on one file lose each other's updates. Opening the map is safe while
 * another writer is mid-write: only temp files that are stale (see `removeLeftoverTemps`) are removed.
 *
 * Refilling the map. Git gives the part ids (`rebuildMapFromGit`, the part files in the snapshot). The journal gives
 * each part's events after the snapshot, and so its latest seq (`Journal.eventsForPart`, `Journal.head`). Neither
 * holds session ids: MemNet mints them, so a new session id can only come from a new session made for the part.
 * Entries are meant to be refilled on demand, one entry when a part misses. That follows issue #16 ("entries are
 * refilled as parts are rebuilt on a miss"); #16 does not rule out prefilling at startup, and no owner decision on that
 * is recorded, so change this if the owner decides. The #19 reload (PR 75) goes through the SQLite `mirror` table and
 * does not write this map (src/memnet/mirror-target.ts). Nothing refills this map yet: today a miss throws `session_not_found`
 * (`MemnetStore.partSid` in src/memnet/store.ts), and only a whole load (`MemnetStore.importData`) fills entries. In the
 * design note of PR 55 (merged; the note itself is still a design proposal, docs/design/storage-hybrid-sqlite-memnet.md,
 * section 3.1) the SQLite `mirror` table (part id, session id, rev) takes this map's role.
 */

/** A MemNet session id as MemNet mints it. */
export const SESSION_ID_PATTERN = /^mn_[0-9a-f]{8}$/;
/** A part id (manufacturer slug, a dot, family slug), as in schema/part-file.schema.json. */
export const PART_ID_PATTERN = /^[a-z0-9-]+\.[a-z0-9-]+$/;
/** The `format` field of the map file. */
export const SESSION_MAP_FORMAT = 'datumleaf-session-map';
export const SESSION_MAP_VERSION = 1;

/** The session of one part. */
export interface PartSessionEntry {
  part_id: string;
  session_id: string;
  /** the last global audit seq applied to the session (the part's HEAD.last_seq) */
  last_seq: number;
  /** when this entry was last set (ISO 8601, UTC) */
  updated_at: string;
}

/** The one catalog session (part index rows and sources). */
export interface CatalogSessionEntry {
  session_id: string;
  /** the last global audit seq applied to the catalog session */
  last_seq: number;
  updated_at: string;
}

/** The map file as written to disk. */
export interface SessionMapFile {
  format: typeof SESSION_MAP_FORMAT;
  version: typeof SESSION_MAP_VERSION;
  catalog: CatalogSessionEntry | null;
  /** keyed by part id, written in sorted key order */
  parts: Record<string, Omit<PartSessionEntry, 'part_id'>>;
}

export interface SessionMapOptions {
  /** clock for `updated_at` (tests) */
  now?: () => Date;
  /** called after the temp file is written and synced, before the rename (tests use it to simulate a crash) */
  beforeRename?: (tempFile: string) => void;
}

interface State {
  catalog: CatalogSessionEntry | null;
  parts: Map<string, Omit<PartSessionEntry, 'part_id'>>;
}

export function assertSessionId(sessionId: unknown): asserts sessionId is string {
  if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error(`invalid MemNet session id ${JSON.stringify(sessionId)}: expected mn_ and 8 lowercase hex digits`);
  }
}

export function assertPartId(partId: unknown): asserts partId is string {
  if (typeof partId !== 'string' || !PART_ID_PATTERN.test(partId)) {
    throw new Error(`invalid part id ${JSON.stringify(partId)}: expected manufacturer.family, e.g. ti.ref50`);
  }
}

function assertSeq(lastSeq: unknown): asserts lastSeq is number {
  if (typeof lastSeq !== 'number' || !Number.isSafeInteger(lastSeq) || lastSeq < 0) {
    throw new Error(`invalid last_seq ${JSON.stringify(lastSeq)}: expected a whole number of 0 or more`);
  }
}

function isIsoTime(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && !Number.isNaN(Date.parse(v));
}

/** Check one stored entry, throwing on anything malformed. */
function checkStored(where: string, e: any): { session_id: string; last_seq: number; updated_at: string } {
  if (!e || typeof e !== 'object' || Array.isArray(e)) throw new Error(`${where}: not an object`);
  assertSessionId(e.session_id);
  assertSeq(e.last_seq);
  if (!isIsoTime(e.updated_at)) throw new Error(`${where}: invalid updated_at`);
  return { session_id: e.session_id, last_seq: e.last_seq, updated_at: e.updated_at };
}

/** Parse the map file text. Throws on anything that is not a well-formed map file. */
export function parseSessionMap(text: string): State {
  const doc = JSON.parse(text);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('not a JSON object');
  if (doc.format !== SESSION_MAP_FORMAT) throw new Error(`format is not ${SESSION_MAP_FORMAT}`);
  if (doc.version !== SESSION_MAP_VERSION) throw new Error(`unsupported version ${JSON.stringify(doc.version)}`);
  const catalog = doc.catalog === null ? null : checkStored('catalog', doc.catalog);
  if (!doc.parts || typeof doc.parts !== 'object' || Array.isArray(doc.parts)) throw new Error('parts is not an object');
  const parts = new Map<string, Omit<PartSessionEntry, 'part_id'>>();
  for (const [partId, e] of Object.entries(doc.parts)) {
    assertPartId(partId);
    parts.set(partId, checkStored(`parts.${partId}`, e));
  }
  return { catalog, parts };
}

/** Serialise the map: stable key order, two-space indent, trailing newline. */
export function formatSessionMap(state: State): string {
  const parts: SessionMapFile['parts'] = {};
  for (const id of [...state.parts.keys()].sort()) {
    const e = state.parts.get(id)!;
    parts[id] = { session_id: e.session_id, last_seq: e.last_seq, updated_at: e.updated_at };
  }
  const c = state.catalog;
  const file: SessionMapFile = {
    format: SESSION_MAP_FORMAT,
    version: SESSION_MAP_VERSION,
    catalog: c ? { session_id: c.session_id, last_seq: c.last_seq, updated_at: c.updated_at } : null,
    parts,
  };
  return JSON.stringify(file, null, 2) + '\n';
}

function tempPrefix(file: string): string {
  return `.${path.basename(file)}.`;
}

/** Write `text` to `file` atomically: temp file in the same directory, fsync, rename, fsync the directory. */
export function writeFileAtomic(file: string, text: string, beforeRename?: (tempFile: string) => void): void {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `${tempPrefix(file)}${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`);
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    const buf = Buffer.from(text, 'utf8');
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  beforeRename?.(tmp);
  renameSync(tmp, file);
  // Make the rename itself durable. Some platforms cannot open a directory for fsync; the rename still happened.
  try {
    const dfd = openSync(dir, 'r');
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch {
    /* best effort */
  }
}

/** A temp file older than this is never part of a live write (a write holds its temp file for well under a second). */
export const STALE_TEMP_MS = 10 * 60 * 1000;

/** Whether a process with this pid is running on this host. */
function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but belongs to another user.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Remove temp files left by a crash between the temp write and the rename. A temp file is removed only when it is
 * stale: the process named in its file name is gone, or the file is older than STALE_TEMP_MS (which also covers a
 * crashed writer whose pid was reused, as in a container restart). The temp file of a write still in progress, by
 * this process or another one, is left alone.
 */
function removeLeftoverTemps(file: string): void {
  const dir = path.dirname(file);
  const prefix = tempPrefix(file);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    if (!n.startsWith(prefix) || !n.endsWith('.tmp')) continue;
    const full = path.join(dir, n);
    const pid = /^(\d+)\./.exec(n.slice(prefix.length))?.[1];
    try {
      const old = Date.now() - statSync(full).mtimeMs > STALE_TEMP_MS;
      const ownerGone = pid !== undefined && !processAlive(Number(pid));
      if (old || ownerGone) unlinkSync(full);
    } catch {
      /* another process may have removed it */
    }
  }
}

export class SessionMap {
  /** Why the file on disk was not used, when it was corrupt (the map then starts empty). Undefined when it loaded or was missing. */
  readonly loadProblem: string | undefined;
  private state: State;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly now: () => Date;
  private readonly beforeRename?: (tempFile: string) => void;

  private constructor(readonly file: string, state: State, loadProblem: string | undefined, opts: SessionMapOptions) {
    this.state = state;
    this.loadProblem = loadProblem;
    this.now = opts.now ?? (() => new Date());
    this.beforeRename = opts.beforeRename;
  }

  /**
   * Open the map at `file`. A missing file gives an empty map. A corrupt file also gives an empty map, never an
   * error, with the reason in `loadProblem`; the next write replaces it. Stale temp files left by a crash are removed;
   * a write in progress keeps its temp file. Open each map file once per process (see the single-writer rule above).
   */
  static open(file: string, opts: SessionMapOptions = {}): SessionMap {
    removeLeftoverTemps(file);
    let text: string | undefined;
    try {
      text = readFileSync(file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        return new SessionMap(file, emptyState(), `could not read ${file}: ${(e as Error).message}`, opts);
      }
    }
    if (text === undefined) return new SessionMap(file, emptyState(), undefined, opts);
    try {
      return new SessionMap(file, parseSessionMap(text), undefined, opts);
    } catch (e) {
      return new SessionMap(file, emptyState(), `corrupt session map ${file}: ${(e as Error).message}`, opts);
    }
  }

  /** The entry of one part, or undefined when the map has none (a miss). */
  get(partId: string): PartSessionEntry | undefined {
    const e = this.state.parts.get(partId);
    return e ? { part_id: partId, ...e } : undefined;
  }

  /** Every part entry, sorted by part id. */
  list(): PartSessionEntry[] {
    return [...this.state.parts.keys()].sort().map((id) => this.get(id)!);
  }

  get size(): number {
    return this.state.parts.size;
  }

  /** Record the current session of a part and persist the map. Rejects an invalid part id, session id or seq. */
  set(partId: string, sessionId: string, lastSeq: number): Promise<PartSessionEntry> {
    assertPartId(partId);
    assertSessionId(sessionId);
    assertSeq(lastSeq);
    return this.commit((s) => {
      const e = { session_id: sessionId, last_seq: lastSeq, updated_at: this.now().toISOString() };
      s.parts.set(partId, e);
      return { part_id: partId, ...e };
    });
  }

  /** Drop a part's entry (its session is gone). Resolves false when there was none, without writing. */
  delete(partId: string): Promise<boolean> {
    return this.commit((s) => (s.parts.delete(partId) ? true : NO_WRITE(false)));
  }

  /** The catalog session's entry, or undefined. */
  getCatalog(): CatalogSessionEntry | undefined {
    return this.state.catalog ? { ...this.state.catalog } : undefined;
  }

  setCatalog(sessionId: string, lastSeq: number): Promise<CatalogSessionEntry> {
    assertSessionId(sessionId);
    assertSeq(lastSeq);
    return this.commit((s) => {
      s.catalog = { session_id: sessionId, last_seq: lastSeq, updated_at: this.now().toISOString() };
      return { ...s.catalog };
    });
  }

  deleteCatalog(): Promise<boolean> {
    return this.commit((s) => {
      if (!s.catalog) return NO_WRITE(false);
      s.catalog = null;
      return true;
    });
  }

  /** Resolves once every write started before this call is on disk. */
  flush(): Promise<void> {
    return this.after(() => undefined);
  }

  /**
   * Writes run one at a time, in call order. Each applies its change to a copy, writes the copy atomically, and only
   * then makes it the map's state, so a failed write leaves both the file and the in-memory map as they were.
   */
  private commit<T>(change: (draft: State) => T | NoWrite<T>): Promise<T> {
    return this.after(() => {
      const draft: State = { catalog: this.state.catalog, parts: new Map(this.state.parts) };
      const result = change(draft);
      if (result instanceof NoWrite) return result.value;
      writeFileAtomic(this.file, formatSessionMap(draft), this.beforeRename);
      this.state = draft;
      return result;
    });
  }

  private after<T>(fn: () => T): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

/** A change that turned out to change nothing: resolve with `value` and skip the write. */
class NoWrite<T> {
  constructor(readonly value: T) {}
}
const NO_WRITE = <T>(value: T) => new NoWrite(value);

function emptyState(): State {
  return { catalog: null, parts: new Map() };
}

/** Part id of a part file path (`data/parts/ti/ref50.json` -> `ti.ref50`), or undefined for any other path. */
export function partIdFromPath(file: string): string | undefined {
  const m = /^data\/parts\/([a-z0-9-]+)\/([a-z0-9-]+)\.json$/.exec(file);
  if (!m) return undefined;
  const id = `${m[1]}.${m[2]}`;
  return PART_ID_PATTERN.test(id) ? id : undefined;
}

export interface RebuildFromGitOptions {
  /** the git revision to read, e.g. `snapshot` or `origin/snapshot` (default HEAD) */
  ref?: string;
}

/**
 * Every part id in git at `ref`, sorted: one per part file `data/parts/<manufacturer>/<family>.json` (the path the
 * validator requires for each part id). Reads the committed tree with `git ls-tree`, not the working copy, so
 * uncommitted or untracked files are not listed. Session ids are not in git: an empty or lost map is refilled as
 * parts are rebuilt on a miss.
 */
export function rebuildMapFromGit(repoRoot: string, opts: RebuildFromGitOptions = {}): string[] {
  const ref = opts.ref ?? 'HEAD';
  if (ref.startsWith('-')) throw new Error(`invalid git ref ${JSON.stringify(ref)}`);
  const out = execFileSync('git', ['-C', repoRoot, 'ls-tree', '-r', '-z', '--name-only', ref, '--', 'data/parts'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const ids = new Set<string>();
  for (const f of out.split('\0')) {
    const id = f ? partIdFromPath(f) : undefined;
    if (id) ids.add(id);
  }
  return [...ids].sort();
}

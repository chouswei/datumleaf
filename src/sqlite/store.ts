import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { eventHash } from '../core/history.js';
import type { LoadedFile, StoreData } from '../core/store.js';
import {
  EMPTY_HEAD, headOf, indexEntry, partOfEvent,
  type StoreAppendResult, type StoreCatalog, type StoreHead, type StoreHealth, type StorePort, type StoreWrite,
} from '../core/store-port.js';
import type { HistoryEvent, PartFile, Source, SpecRecord } from '../core/types.js';

// vitest 2.1.9 cannot load a static `import ... from 'node:sqlite'`, so the module is required at run time; node:sqlite
// needs Node 22.13 or later without a flag, and DatabaseSync.isTransaction (used for rollback) needs 22.16, which is what
// package.json engines asks for.
const { DatabaseSync: Database } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

/** What a commit hands the mirror hook: the parts the write touched and the head it left. */
export interface MirrorCommit {
  partIds: string[];
  head: StoreHead;
}

export interface SqliteStoreOptions {
  /**
   * Called after each commit, not awaited: the write's result never waits on it or fails for it. When it resolves the
   * store's mirroredSeq moves to the head it was given (once every earlier commit's hook has settled); when it throws or
   * rejects, the commit's parts are kept in the mirror_failed table, so pendingMirror lists them and
   * health().detail.mirror_error says why, until setMirror records each at its current rev. A later success never
   * clears them.
   */
  onCommitted?: (c: MirrorCommit) => void | Promise<void>;
}

const SCHEMA_VERSION = 1;

/** PR 55 section 3.1. Vocabulary, units, policy, trust and operator keys stay files in git. */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS parts (
  part_id TEXT PRIMARY KEY,
  file TEXT NOT NULL UNIQUE,
  manufacturer TEXT NOT NULL,
  manufacturer_slug TEXT NOT NULL,
  family TEXT NOT NULL,
  category TEXT NOT NULL,
  coverage TEXT NOT NULL,
  grades TEXT NOT NULL,
  orderables TEXT NOT NULL,
  rev INTEGER NOT NULL,
  last_seq INTEGER NOT NULL,
  json TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS records (
  part_id TEXT NOT NULL,
  spec_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  state TEXT,
  disputed INTEGER NOT NULL,
  param_id TEXT,
  grade TEXT,
  min_si REAL,
  typ_si REAL,
  max_si REAL,
  unit TEXT,
  source_id TEXT,
  sha256 TEXT,
  pdf_page INTEGER,
  table_id TEXT,
  current INTEGER NOT NULL,
  json TEXT NOT NULL,
  PRIMARY KEY (spec_id, version)
) STRICT;
CREATE INDEX IF NOT EXISTS records_part_current ON records (part_id, current);
CREATE INDEX IF NOT EXISTS records_param_typ ON records (param_id, typ_si);
CREATE TABLE IF NOT EXISTS sources (
  file TEXT PRIMARY KEY,
  document_id TEXT NOT NULL,
  sha256 TEXT,
  revision TEXT,
  attestations TEXT NOT NULL,
  json TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY,
  part_id TEXT,
  hash TEXT NOT NULL,
  json TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS events_part_seq ON events (part_id, seq);
CREATE TABLE IF NOT EXISTS mirror (part_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, rev INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS mirror_failed (part_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, error TEXT NOT NULL) STRICT;
CREATE VIRTUAL TABLE IF NOT EXISTS catalog_fts USING fts5 (part_id, family, manufacturer, mpns);
`;

/** The text a file would have in git, as GitStore writes it; reads parse it back, so a round trip is exact. */
const fileText = (data: unknown) => JSON.stringify(data, null, 2) + '\n';

const sameHead = (a: StoreHead, b: StoreHead) => a.last_seq === b.last_seq && a.last_hash === b.last_hash;

/** Problems with the events of a write: each must continue the one before it, starting from `from`. */
function chainErrors(from: StoreHead, events: HistoryEvent[]): string[] {
  const errors: string[] = [];
  let prev = from;
  for (const e of events) {
    if (e.seq !== prev.last_seq + 1) errors.push(`event #${e.seq}: expected seq ${prev.last_seq + 1}`);
    if (e.prev_hash !== prev.last_hash) errors.push(`event #${e.seq}: prev_hash does not continue the log`);
    if (eventHash(e) !== e.hash) errors.push(`event #${e.seq}: hash does not match its content`);
    prev = { last_seq: e.seq, last_hash: e.hash };
  }
  return errors;
}

const DATA_FILE = /^data\/(parts|sources)\/[A-Za-z0-9._/-]+\.json$/;
/** The same file names GitStore takes, so the store can be exported back to git. */
const fileErrors = (files: LoadedFile<unknown>[], kind: 'parts' | 'sources') =>
  files.filter((f) => !DATA_FILE.test(f.file) || f.file.split('/').includes('..') || !f.file.startsWith(`data/${kind}/`))
    .map((f) => `${f.file}: not a path under data/${kind}/ ending in .json`);

/** FTS5 query for `q` as one phrase, so `EX1100-H` matches the tokens `ex1100 h` in order. */
const ftsPhrase = (q: string) => `"${q.replace(/"/g, '""')}"`;

/**
 * The SQLite store (#18, design PR 55 section 3): the authority for part files, source files and the global audit log,
 * in one database. Every write is one `BEGIN IMMEDIATE` transaction: the global head check, the per-part rev check,
 * the chain check and `verify` on the data as it would be stored all run inside it, and any refusal or throw rolls it
 * back. One process, one writer connection.
 */
export class SqliteStore implements StorePort {
  readonly kind = 'sqlite';
  private writable = true;
  private readOnlyReason = 'the sqlite store is read-only';
  /** A failure of the mirror bookkeeping itself (the database may be closed); hook failures are kept in mirror_failed. */
  private bookkeepingError: string | undefined;
  /** First audit seq of each commit whose hook has not settled yet; mirroredSeq never passes one. */
  private readonly inFlight = new Set<number>();
  /** The highest head a hook has resolved for, in this process. */
  private succeededSeq = 0;

  private constructor(private readonly db: DatabaseSync, readonly file: string, readonly opts: SqliteStoreOptions) {}

  /** Open (and create) the database at `file`; ':memory:' is allowed. A file db runs in WAL mode with synchronous FULL. */
  static open(file: string, opts: SqliteStoreOptions = {}): SqliteStore {
    const db = new Database(file);
    try {
      if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA synchronous = FULL');
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec(SCHEMA);
      db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION));
    } catch (e) {
      db.close();
      throw e;
    }
    return new SqliteStore(db, file, opts);
  }

  close(): void {
    this.db.close();
  }

  pragmas(): { journal_mode: string; synchronous: number } {
    const j = this.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    const s = this.db.prepare('PRAGMA synchronous').get() as { synchronous: number };
    return { journal_mode: j.journal_mode, synchronous: Number(s.synchronous) };
  }

  /** false: every append refuses with [reason], health says so, reads still work. */
  setWritable(writable: boolean, reason?: string): void {
    this.writable = writable;
    if (!writable) this.readOnlyReason = reason ?? 'the sqlite store is read-only';
  }

  // ---- reads -------------------------------------------------------------------------------------------------------

  async readCatalog(): Promise<StoreCatalog> {
    return { parts: this.allParts().map(indexEntry), sources: this.allSources() };
  }

  async readPart(partId: string): Promise<LoadedFile<PartFile> | undefined> {
    const row = this.db.prepare('SELECT file, json FROM parts WHERE part_id = ?').get(partId) as { file: string; json: string } | undefined;
    return row ? { file: row.file, data: JSON.parse(row.json) as PartFile } : undefined;
  }

  async readEvents(partId?: string): Promise<HistoryEvent[]> {
    const rows = (partId === undefined
      ? this.db.prepare('SELECT json FROM events ORDER BY seq').all()
      : this.db.prepare('SELECT json FROM events WHERE part_id = ? ORDER BY seq').all(partId)) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as HistoryEvent);
  }

  async head(partId?: string): Promise<StoreHead> {
    if (partId === undefined) return this.globalHead();
    const row = this.db.prepare('SELECT seq, hash FROM events WHERE part_id = ? ORDER BY seq DESC LIMIT 1').get(partId) as { seq: number; hash: string } | undefined;
    return row ? { last_seq: Number(row.seq), last_hash: row.hash } : { ...EMPTY_HEAD };
  }

  async snapshot(): Promise<StoreData> {
    return this.snapshotNow();
  }

  /** The part's revision: 1 when it was first stored, plus one for each write that touched it; undefined when unknown. */
  async partRev(partId: string): Promise<number | undefined> {
    return this.partRevNow(partId);
  }

  /** Part ids whose id, family, manufacturer or an orderable MPN matches `q` as a phrase (catalog_fts). */
  async findParts(q: string): Promise<string[]> {
    if (!q.trim()) return [];
    const rows = this.db.prepare('SELECT DISTINCT part_id FROM catalog_fts WHERE catalog_fts MATCH ? ORDER BY part_id').all(ftsPhrase(q)) as { part_id: string }[];
    return rows.map((r) => r.part_id);
  }

  async health(): Promise<StoreHealth> {
    const head = this.globalHead();
    const detail: Record<string, string | number | boolean> = { file: this.file, journal_mode: this.pragmas().journal_mode };
    const mirrorError = this.failedMirrorText() ?? this.bookkeepingError;
    if (mirrorError !== undefined) detail.mirror_error = mirrorError;
    if (!this.writable) return { readable: true, writable: false, reason: this.readOnlyReason, head, detail };
    return { readable: true, writable: true, head, detail };
  }

  /**
   * A read and write test for health checks (#20): a read on meta, then one `BEGIN IMMEDIATE` transaction that upserts
   * the meta key 'health_probe' with the time and commits. Any throw (the database closed, a write refused) rolls back
   * and gives ok false with the message. Never throws; never changes the head, mirroredSeq or any data row.
   */
  async probe(): Promise<{ ok: boolean; error?: string }> {
    try {
      this.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
          .run('health_probe', new Date().toISOString());
        this.db.exec('COMMIT');
      } catch (e) {
        try {
          if (this.db.isTransaction) this.db.exec('ROLLBACK');
        } catch { /* the database may be closed; the probe still answers */ }
        throw e;
      }
      return { ok: true };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { ok: false, error: msg || 'sqlite probe failed' };
    }
  }

  // ---- writes ------------------------------------------------------------------------------------------------------

  /** Load a whole data set into an empty store, in one transaction; each part starts at rev 1. */
  async importData(d: StoreData): Promise<void> {
    if (d.loadErrors.length) throw new Error(`importData: the data has load errors: ${d.loadErrors.map((e) => `${e.file}: ${e.message}`).join('; ')}`);
    const broken = chainErrors(EMPTY_HEAD, d.events);
    if (broken.length) throw new Error(`importData: the log does not chain: ${broken.join('; ')}`);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const n = this.db.prepare('SELECT (SELECT count(*) FROM parts) + (SELECT count(*) FROM events) + (SELECT count(*) FROM sources) AS n').get() as { n: number };
      if (Number(n.n) !== 0) throw new Error('importData: the store is not empty');
      this.insertEvents(d.events);
      const lastSeq = new Map<string, number>();
      for (const e of d.events) {
        const p = partOfEvent(e);
        if (p !== undefined) lastSeq.set(p, e.seq);
      }
      for (const p of d.parts) {
        this.putPart(p);
        this.db.prepare('UPDATE parts SET rev = 1, last_seq = ? WHERE part_id = ?').run(lastSeq.get(p.data.part.id) ?? 0, p.data.part.id);
      }
      for (const s of d.sources) this.putSource(s);
      this.setHead(headOf(d.events));
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /**
   * One transaction: writable check, global head check, partRevs check, chain check, insert the events, put the part
   * and source rows, bump the rev of each part touched, verify on the data as stored, commit. Any refusal or throw rolls
   * back, so nothing of a refused write is ever seen.
   *
   * Scaling debt (stated in PR 55): verify reads every row of the store inside the transaction.
   */
  async append(w: StoreWrite): Promise<StoreAppendResult> {
    if (!this.writable) return { ok: false, errors: [this.readOnlyReason] };
    const parts = w.parts ?? [];
    const sources = w.sources ?? [];
    const bad = [...fileErrors(parts, 'parts'), ...fileErrors(sources, 'sources')];
    if (bad.length) return { ok: false, errors: bad };

    this.db.exec('BEGIN IMMEDIATE');
    const refuse = (errors: string[]): StoreAppendResult => {
      this.db.exec('ROLLBACK');
      return { ok: false, errors };
    };
    try {
      const current = this.globalHead();
      if (!sameHead(current, w.expected)) {
        return refuse([`the store changed since this write was planned (planned on audit #${w.expected.last_seq}, the log is at #${current.last_seq}); read again and retry`]);
      }
      const moved = Object.entries(w.partRevs ?? {}).flatMap(([id, planned]) => {
        const rev = this.partRevNow(id) ?? 0;
        return rev === planned ? [] : [`part ${id} changed since this write was planned (planned on rev ${planned}, it is at rev ${rev}); read again and retry`];
      });
      if (moved.length) return refuse(moved);
      const broken = chainErrors(current, w.events);
      if (broken.length) return refuse(broken);

      this.insertEvents(w.events);
      for (const p of parts) this.putPart(p);
      for (const s of sources) this.putSource(s);
      const touched = new Map<string, number | undefined>(parts.map((p) => [p.data.part.id, undefined]));
      for (const e of w.events) {
        const id = partOfEvent(e);
        if (id !== undefined) touched.set(id, e.seq);
      }
      const bump = this.db.prepare('UPDATE parts SET rev = rev + 1, last_seq = coalesce(?, last_seq) WHERE part_id = ?');
      for (const [id, seq] of touched) bump.run(seq ?? null, id);
      const head = w.events.length ? headOf(w.events) : current;
      this.setHead(head);

      const errors = w.verify ? w.verify(this.snapshotNow()) : [];
      if (errors.length) return refuse(errors);
      this.db.exec('COMMIT');
      this.committed({ partIds: [...touched.keys()], head }, current.last_seq + 1);
      return { ok: true, head, events: w.events };
    } catch (e) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      return { ok: false, errors: [`write failed and was rolled back: ${(e as Error).message}`] };
    }
  }

  // ---- mirror bookkeeping (part 6b) --------------------------------------------------------------------------------

  /** The last audit seq the mirror is known to hold; 0 before anything was mirrored. */
  async mirroredSeq(): Promise<number> {
    return this.mirroredSeqNow();
  }

  async setMirroredSeq(seq: number): Promise<void> {
    if (!Number.isInteger(seq) || seq < 0) throw new Error(`setMirroredSeq: not a seq: ${seq}`);
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run('mirrored_seq', String(seq));
  }

  /**
   * The distinct part ids touched by events above mirroredSeq, plus the parts of commits whose hook failed and that
   * setMirror has not recorded at their current rev since, in the order of the first such seq of each.
   */
  async pendingMirror(): Promise<string[]> {
    const rows = this.db.prepare(`SELECT part_id FROM (
        SELECT part_id, min(seq) AS s FROM events WHERE seq > ? AND part_id IS NOT NULL GROUP BY part_id
        UNION ALL SELECT part_id, seq AS s FROM mirror_failed)
      GROUP BY part_id ORDER BY min(s), part_id`).all(this.mirroredSeqNow()) as { part_id: string }[];
    return rows.map((r) => r.part_id);
  }

  /** The mirror session holding the part and the part rev it was loaded at; undefined when the part is not mirrored. */
  async mirrorOf(partId: string): Promise<{ session_id: string; rev: number } | undefined> {
    const row = this.db.prepare('SELECT session_id, rev FROM mirror WHERE part_id = ?').get(partId) as { session_id: string; rev: number } | undefined;
    return row ? { session_id: row.session_id, rev: Number(row.rev) } : undefined;
  }

  /** Record the part as mirrored at `rev`; at the part's current rev or later this also ends a failed mirror of it. */
  async setMirror(partId: string, sessionId: string, rev: number): Promise<void> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`INSERT INTO mirror (part_id, session_id, rev) VALUES (?, ?, ?)
        ON CONFLICT (part_id) DO UPDATE SET session_id = excluded.session_id, rev = excluded.rev`).run(partId, sessionId, rev);
      this.db.prepare('DELETE FROM mirror_failed WHERE part_id = ? AND ? >= (SELECT rev FROM parts WHERE part_id = ?)').run(partId, rev, partId);
      this.db.exec('COMMIT');
    } catch (e) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw e;
    }
  }

  async dropMirror(partId: string): Promise<void> {
    this.db.prepare('DELETE FROM mirror WHERE part_id = ?').run(partId);
  }

  /** The part ids that have a mirror row. */
  async hot(): Promise<string[]> {
    const rows = this.db.prepare('SELECT part_id FROM mirror ORDER BY part_id').all() as { part_id: string }[];
    return rows.map((r) => r.part_id);
  }

  // ---- internals ---------------------------------------------------------------------------------------------------

  /**
   * Hand a commit to onCommitted without awaiting it. A sync throw and a rejection are caught alike: the commit's parts
   * go into mirror_failed (durable) with the reason, and stay there until setMirror records each at its current rev. On
   * success mirroredSeq moves to the head (never back, and never past a commit whose hook has not settled). `start` is
   * the commit's first audit seq.
   */
  private committed(c: MirrorCommit, start: number): void {
    const hook = this.opts.onCommitted;
    if (!hook) return;
    const hasEvents = c.head.last_seq >= start;
    if (hasEvents) this.inFlight.add(start);
    Promise.resolve()
      .then(() => hook(c))
      .then(
        () => {
          this.inFlight.delete(start);
          this.succeededSeq = Math.max(this.succeededSeq, c.head.last_seq);
          this.advanceMirroredSeq();
          this.bookkeepingError = undefined;
        },
        (e: unknown) => {
          this.inFlight.delete(start);
          const why = e instanceof Error ? e.message : String(e);
          const put = this.db.prepare(`INSERT INTO mirror_failed (part_id, seq, error) VALUES (?, ?, ?)
            ON CONFLICT (part_id) DO UPDATE SET error = excluded.error`);
          this.db.exec('BEGIN IMMEDIATE');
          try {
            for (const id of c.partIds) put.run(id, c.head.last_seq, `after audit #${c.head.last_seq}: ${why}`);
            this.db.exec('COMMIT');
          } catch (err) {
            if (this.db.isTransaction) this.db.exec('ROLLBACK');
            throw err;
          }
          // this commit's parts are kept above, so later successes it held back may now move mirroredSeq
          this.advanceMirroredSeq();
        },
      )
      .catch((e: unknown) => {
        // the database may be closed by now; the write already returned ok
        this.bookkeepingError = `mirror bookkeeping after audit #${c.head.last_seq} failed: ${e instanceof Error ? e.message : String(e)}`;
      });
  }

  /** Move mirroredSeq up to the highest resolved head, but not past a commit whose hook has not settled. */
  private advanceMirroredSeq(): void {
    const target = Math.min(this.succeededSeq, ...[...this.inFlight].map((s) => s - 1));
    if (target > this.mirroredSeqNow()) {
      this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
        .run('mirrored_seq', String(target));
    }
  }

  /** mirror_error for health: the parts whose mirror failed and is not yet recorded, with the reason; undefined when none. */
  private failedMirrorText(): string | undefined {
    const rows = this.db.prepare('SELECT part_id, error FROM mirror_failed ORDER BY seq, part_id').all() as { part_id: string; error: string }[];
    if (!rows.length) return undefined;
    const shown = rows.slice(0, 5).map((r) => `${r.part_id} ${r.error}`);
    const more = rows.length > shown.length ? `; and ${rows.length - shown.length} more` : '';
    return `mirror failed for ${rows.length} part(s): ${shown.join('; ')}${more}`;
  }

  private mirroredSeqNow(): number {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'mirrored_seq'").get() as { value: string } | undefined;
    return row ? Number(row.value) : 0;
  }

  private globalHead(): StoreHead {
    const rows = this.db.prepare("SELECT key, value FROM meta WHERE key IN ('head_seq', 'head_hash')").all() as { key: string; value: string }[];
    const m = new Map(rows.map((r) => [r.key, r.value]));
    return m.has('head_seq') ? { last_seq: Number(m.get('head_seq')), last_hash: m.get('head_hash')! } : { ...EMPTY_HEAD };
  }

  private setHead(h: StoreHead): void {
    const put = this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value');
    put.run('head_seq', String(h.last_seq));
    put.run('head_hash', h.last_hash);
  }

  private partRevNow(partId: string): number | undefined {
    const row = this.db.prepare('SELECT rev FROM parts WHERE part_id = ?').get(partId) as { rev: number } | undefined;
    return row ? Number(row.rev) : undefined;
  }

  private allParts(): LoadedFile<PartFile>[] {
    const rows = this.db.prepare('SELECT file, json FROM parts ORDER BY file').all() as { file: string; json: string }[];
    return rows.map((r) => ({ file: r.file, data: JSON.parse(r.json) as PartFile }));
  }

  private allSources(): LoadedFile<Source>[] {
    const rows = this.db.prepare('SELECT file, json FROM sources ORDER BY file').all() as { file: string; json: string }[];
    return rows.map((r) => ({ file: r.file, data: JSON.parse(r.json) as Source }));
  }

  private snapshotNow(): StoreData {
    const events = (this.db.prepare('SELECT json FROM events ORDER BY seq').all() as { json: string }[]).map((r) => JSON.parse(r.json) as HistoryEvent);
    return { parts: this.allParts(), sources: this.allSources(), events, loadErrors: [] };
  }

  private insertEvents(events: HistoryEvent[]): void {
    const ins = this.db.prepare('INSERT INTO events (seq, part_id, hash, json) VALUES (?, ?, ?, ?)');
    for (const e of events) ins.run(e.seq, partOfEvent(e) ?? null, e.hash, JSON.stringify(e));
  }

  /** Put a whole part file: the part row (a new part at rev 0, bumped by the caller), its records and its catalog_fts row. */
  private putPart(f: LoadedFile<PartFile>): void {
    const p = f.data.part;
    const json = fileText(f.data);
    const grades = JSON.stringify((p.grades ?? []).map((g) => g.id));
    const orderables = JSON.stringify(p.orderables ?? []);
    const exists = this.partRevNow(p.id) !== undefined;
    if (exists) {
      this.db.prepare(`UPDATE parts SET file = ?, manufacturer = ?, manufacturer_slug = ?, family = ?, category = ?, coverage = ?,
        grades = ?, orderables = ?, json = ? WHERE part_id = ?`)
        .run(f.file, p.manufacturer, p.manufacturer_slug, p.family, p.category, p.coverage, grades, orderables, json, p.id);
    } else {
      this.db.prepare(`INSERT INTO parts (part_id, file, manufacturer, manufacturer_slug, family, category, coverage, grades, orderables, rev, last_seq, json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)`)
        .run(p.id, f.file, p.manufacturer, p.manufacturer_slug, p.family, p.category, p.coverage, grades, orderables, json);
    }
    this.db.prepare('UPDATE records SET current = 0 WHERE part_id = ? AND current = 1').run(p.id);
    const rec = this.db.prepare(`INSERT INTO records (part_id, spec_id, version, state, disputed, param_id, grade, min_si, typ_si, max_si, unit,
        source_id, sha256, pdf_page, table_id, current, json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT (spec_id, version) DO UPDATE SET part_id = excluded.part_id, state = excluded.state, disputed = excluded.disputed,
        param_id = excluded.param_id, grade = excluded.grade, min_si = excluded.min_si, typ_si = excluded.typ_si, max_si = excluded.max_si,
        unit = excluded.unit, source_id = excluded.source_id, sha256 = excluded.sha256, pdf_page = excluded.pdf_page,
        table_id = excluded.table_id, current = 1, json = excluded.json`);
    for (const r of f.data.records ?? []) rec.run(...recordRow(p.id, r));
    this.db.prepare('DELETE FROM catalog_fts WHERE part_id = ?').run(p.id);
    this.db.prepare('INSERT INTO catalog_fts (part_id, family, manufacturer, mpns) VALUES (?, ?, ?, ?)')
      .run(p.id, p.family, p.manufacturer, (p.orderables ?? []).map((o) => o.mpn).join(' '));
  }

  private putSource(f: LoadedFile<Source>): void {
    const s = f.data;
    this.db.prepare(`INSERT INTO sources (file, document_id, sha256, revision, attestations, json) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (file) DO UPDATE SET document_id = excluded.document_id, sha256 = excluded.sha256, revision = excluded.revision,
        attestations = excluded.attestations, json = excluded.json`)
      .run(f.file, s.document_id, s.sha256 ?? null, s.revision ?? null, JSON.stringify(s.attestations ?? []), fileText(s));
  }
}

type SqlValue = string | number | null;

/** The indexed columns of one record version; the record itself is kept whole in `json`. */
function recordRow(partId: string, r: SpecRecord): SqlValue[] {
  const v = r.values;
  const si = (q: { si_value?: number | null } | null | undefined) => (typeof q?.si_value === 'number' ? q.si_value : null);
  const unit = v?.typ?.si_unit ?? v?.max?.si_unit ?? v?.min?.si_unit ?? null;
  return [
    partId, r.spec_id, r.version, r.state ?? null, r.disputed ? 1 : 0, r.parameter?.id ?? null, r.grade ?? null,
    si(v?.min), si(v?.typ), si(v?.max), unit ?? null,
    r.citation?.source_id ?? null, r.citation?.sha256 ?? null, typeof r.citation?.pdf_page === 'number' ? r.citation.pdf_page : null,
    r.citation?.table_id ?? null, JSON.stringify(r),
  ];
}

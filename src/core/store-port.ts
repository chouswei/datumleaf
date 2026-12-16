import { ZERO_HASH } from './canonical.js';
import type { LoadedFile, StoreData } from './store.js';
import type { HistoryEvent, PartFile, Source } from './types.js';

/**
 * StorePort: the one interface between the Datumleaf service and wherever the data lives (docs/BACKEND-MEMNET.md
 * section 7). The git store (GitStore) implements it today; the MemNet store will implement the same interface and run
 * the same contract suite (test/store-contract.test.ts).
 *
 * What the store holds: part files, source files and the global audit log. What it does not hold: vocabulary, units,
 * policy, trust and operator keys, which are files in git loaded by the service (loadConfig). The store never
 * validates, runs promotion or signs: the service does, and hands the store events that are already chained and signed.
 *
 * Every method is async because the MemNet store answers over the network.
 */
export interface StorePort {
  /** short name of the implementation, e.g. "git" */
  readonly kind: string;
  /** The catalog: one index entry per part, and every source (sources are shared by many parts). */
  readCatalog(): Promise<StoreCatalog>;
  /** One part file with all its records, or undefined when the store has no part with that id. */
  readPart(partId: string): Promise<LoadedFile<PartFile> | undefined>;
  /**
   * Audit events in seq order. Without a part id: the whole global log (the chain is global, one seq and one
   * prev_hash). With one: only the events that touch that part (see partOfEvent).
   */
  readEvents(partId?: string): Promise<HistoryEvent[]>;
  /**
   * The head: the last global seq and its hash. With a part id, the last global seq that touched that part
   * (last_seq 0 and the zero hash when none). This is the revision a write is planned on (the service's ifRev).
   */
  head(partId?: string): Promise<StoreHead>;
  /**
   * Everything at one point: every part file, every source, the global log and the problems met while reading.
   * The local server builds its view from this on every call; the hosted service builds its read index from it.
   * A store that answered from a fallback says so on the data itself (StoreSnapshot.degraded).
   */
  snapshot(): Promise<StoreSnapshot>;
  /**
   * Apply one write atomically: append the events, then put the part and source files. Refused, with nothing changed,
   * when the store is not writable, when `expected` is not the current global head, or when the events do not continue
   * the chain from it. When `verify` returns errors the write is undone and refused.
   */
  append(write: StoreWrite): Promise<StoreAppendResult>;
  /** Whether the store can be read and written now, and why not. */
  health(): Promise<StoreHealth>;
}

/**
 * StoreData as snapshot() returns it. `degraded` is set only by a store whose snapshot came from a fallback (#20: the
 * primary is unavailable); as_of is the last global seq of that same data. It travels with the data, so a reader marks
 * its answer from the source that actually answered, not from a later health() call.
 */
export interface StoreSnapshot extends StoreData {
  degraded?: { as_of: number };
}

export interface StoreHead {
  last_seq: number;
  last_hash: string;
}

/** The empty head: no events yet. */
export const EMPTY_HEAD: StoreHead = { last_seq: 0, last_hash: ZERO_HASH };

/** One part in the catalog: enough to resolve and list parts without reading every part file. */
export interface PartIndexEntry {
  part_id: string;
  /** where the part file lives in the store (repo-relative path for the git store) */
  file: string;
  manufacturer: string;
  manufacturer_slug: string;
  family: string;
  category: PartFile['part']['category'];
  coverage: PartFile['part']['coverage'];
  grades: string[];
  mpns: string[];
}

export interface StoreCatalog {
  parts: PartIndexEntry[];
  sources: LoadedFile<Source>[];
}

export interface StoreWrite {
  /** chained and signed by the service; the first continues `expected` (seq + 1, prev_hash = its hash) */
  events: HistoryEvent[];
  /** whole part files to put, keyed by their `file` */
  parts?: LoadedFile<PartFile>[];
  /** whole source files to put, keyed by their `file` */
  sources?: LoadedFile<Source>[];
  /** the global head this write was planned on; a different current head refuses the write */
  expected: StoreHead;
  /**
   * The rev each named part had when this write was planned. A store that keeps part revs refuses the write, with
   * nothing changed, when one differs; other stores ignore it.
   */
  partRevs?: Record<string, number>;
  /** who and why, for the store's own record (the git store puts it in the commit message) */
  meta: { tool: string; summary: string; operator_id: string; run_id: string };
  /** Called with the data as stored, before the write is made final; any error undoes the write. */
  verify?: (stored: StoreData) => string[];
}

export type StoreAppendResult =
  | { ok: true; head: StoreHead; events: HistoryEvent[]; /** the git commit of this write, when the store is git */ commit?: string }
  | {
    ok: false;
    errors: string[];
    /** set when the store refused because its primary is unavailable (#20); the caller may retry later, nothing was written */
    code?: 'store_unavailable';
  };

export interface StoreHealth {
  readable: boolean;
  writable: boolean;
  /** why the store is not writable (or not readable), in words a caller can act on */
  reason?: string;
  head: StoreHead;
  /**
   * Set only by a store that is answering reads from a fallback (#20: the primary is unavailable). It always comes with
   * writable false and a reason. as_of is the fallback's last global seq: the reads are true as of that audit event.
   */
  degraded?: { as_of: number };
  /** implementation details, e.g. { branch: "work" } */
  detail: Record<string, string | number | boolean>;
}

const partOfSpec = (specId: unknown) => (typeof specId === 'string' && specId.includes('/') ? specId.split('/')[0] : undefined);

/**
 * The part an event belongs to, or undefined for a catalog-only event (add_source, attest_source, a dispute on a source).
 * Spec ids start with the part id (`ti.ref50/...`).
 */
export function partOfEvent(e: Pick<HistoryEvent, 'payload'>): string | undefined {
  const p = e.payload ?? {};
  return p.part_id ?? p.target?.part_id ?? partOfSpec(p.spec_id) ?? partOfSpec(p.target?.spec_id) ?? partOfSpec(p.record?.spec_id);
}

export function headOf(events: HistoryEvent[]): StoreHead {
  const last = events[events.length - 1];
  return last ? { last_seq: last.seq, last_hash: last.hash } : { ...EMPTY_HEAD };
}

export function indexEntry(f: LoadedFile<PartFile>): PartIndexEntry {
  const p = f.data.part;
  return {
    part_id: p.id, file: f.file, manufacturer: p.manufacturer, manufacturer_slug: p.manufacturer_slug, family: p.family,
    category: p.category, coverage: p.coverage, grades: (p.grades ?? []).map((g) => g.id), mpns: (p.orderables ?? []).map((o) => o.mpn),
  };
}

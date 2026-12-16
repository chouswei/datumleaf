import { eventHash } from '../core/history.js';
import type { LoadedFile, StoreData } from '../core/store.js';
import {
  headOf, partOfEvent,
  type StoreAppendResult, type StoreCatalog, type StoreHead, type StoreHealth, type StorePort, type StoreWrite,
} from '../core/store-port.js';
import type { HistoryEvent, PartFile } from '../core/types.js';
import type { Journal } from './journal.js';

/**
 * The write guard (issue #18, docs/BACKEND-MEMNET.md section 5): a StorePort that wraps another store (the
 * MemnetStore) and puts the journal in front of it.
 *
 * MemnetStore already refuses a write planned on a stale head, using WHERE-CAS on the catalog HEAD and on each part's
 * HEAD. The guard adds four things on top of that:
 * - Journal first. A write is checked against the journal head, appended to the journal and fsynced, and only then
 *   sent to the store. Nothing is reported as written unless it is both journaled and applied.
 * - Lanes. One promise queue per part id, and one for the catalog (CATALOG_LANE) when a write touches no part. A write
 *   takes the slot of every lane it touches, in sorted order, so writes to one part run one at a time in call order.
 *   runExclusive gives the same slot to other work, so a rebuild (#19) can hold a part while it runs.
 * - Retryable errors. Every refusal resolves ok false and never throws; a refusal a caller can retry after reading
 *   again (a stale head, a lane waiting for rebuild, a store that fell behind) says retryable true.
 * - Rebuild marks. When the store refuses or fails after the journal append, or its part head does not match the
 *   journal afterwards, every lane the write touched is marked for rebuild. Writes to a marked lane are refused, and
 *   health() reports not writable, until #19 rebuilds it and calls clearRebuild. The messages say which case it was:
 *   after a store refusal or throw the journaled seqs are not applied; after a head mismatch the store did apply the
 *   write, but its part head disagrees with the journal.
 *
 * add_part writes a part file, so it takes that part's lane, not CATALOG_LANE. Issue #18 asks for the catalog queue
 * there; this is flagged for the owner to confirm in review.
 *
 * The audit chain is global (one seq, one prev_hash), so after its lanes a write also takes one global commit lane
 * for the journal and store step. That step is serial across all parts; writes to other parts queue only on it, and a
 * part held by runExclusive does not block the others. When every lane is free a write takes its slots at once, so
 * writes reach the commit lane in call order. Making the commit step serial is a decision for the owner to confirm in
 * review: MemNet has no transaction across sessions, and one seq allocator cannot hand out seqs in parallel safely.
 */

/** The lane of a write that touches no part (add_source, attest_source, a dispute on a source). */
export const CATALOG_LANE = '@catalog';

/** The lane every write takes last, for the journal and store step. Not a part id, so it never clashes with one. */
const COMMIT_LANE = '@commit';

export interface WriteGuardOptions {
  journal: Journal;
  store: StorePort;
}

export type GuardedAppendResult = StoreAppendResult & { retryable?: boolean; rebuild?: string[] };

interface Claim {
  /** resolves when the slot is ours; undefined when the lane was free and the slot was taken at once */
  wait: Promise<void> | undefined;
  release: () => void;
}

const sameHead = (a: StoreHead, b: StoreHead) => a.last_seq === b.last_seq && a.last_hash === b.last_hash;

/** Why `events` do not continue `from` in seq, prev_hash and hash (signatures are the journal's check). */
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

/** What the store would hold after the write: the data `verify` checks. */
function applyInMemory(d: StoreData, w: StoreWrite): StoreData {
  const parts = new Map(d.parts.map((p) => [p.file, p]));
  for (const p of w.parts ?? []) parts.set(p.file, p);
  const sources = new Map(d.sources.map((s) => [s.file, s]));
  for (const s of w.sources ?? []) sources.set(s.file, s);
  const byFile = <T>(m: Map<string, LoadedFile<T>>) => [...m.values()].sort((a, b) => a.file.localeCompare(b.file));
  return { parts: byFile(parts), sources: byFile(sources), events: [...d.events, ...w.events], loadErrors: [...d.loadErrors] };
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class GuardedStore implements StorePort {
  readonly kind: string;
  private readonly journal: Journal;
  private readonly store: StorePort;
  /** the last queued slot of each lane; a lane with no entry is free */
  private readonly tails = new Map<string, Promise<void>>();
  /** lanes marked for rebuild, with the reason */
  private readonly rebuild = new Map<string, string>();

  constructor(o: WriteGuardOptions) {
    this.journal = o.journal;
    this.store = o.store;
    this.kind = `guarded-${o.store.kind}`;
  }

  // ---------- reads, delegated ----------

  readCatalog(): Promise<StoreCatalog> {
    return this.store.readCatalog();
  }

  readPart(partId: string): Promise<LoadedFile<PartFile> | undefined> {
    return this.store.readPart(partId);
  }

  readEvents(partId?: string): Promise<HistoryEvent[]> {
    return this.store.readEvents(partId);
  }

  head(partId?: string): Promise<StoreHead> {
    return this.store.head(partId);
  }

  snapshot(): Promise<StoreData> {
    return this.store.snapshot();
  }

  /** The inner store's health, but not writable while the journal is not writable or any lane needs rebuild. */
  async health(): Promise<StoreHealth> {
    const h = await this.store.health();
    const j = this.journal.writable;
    const marked = this.needsRebuild();
    const detail = { ...h.detail, journal_seq: this.journal.head().last_seq, rebuild: marked.length };
    if (!j.ok) return { ...h, writable: false, reason: `the write journal is not writable: ${j.reason}`, detail };
    if (marked.length) return { ...h, writable: false, reason: this.rebuildReason(marked), detail };
    return { ...h, detail };
  }

  // ---------- rebuild marks ----------

  /** Part ids (or CATALOG_LANE) marked for rebuild, sorted. */
  needsRebuild(): string[] {
    return [...this.rebuild.keys()].sort();
  }

  /** Take the rebuild mark off a lane; #19 calls this after a rebuild checks out. */
  clearRebuild(lane: string): void {
    this.rebuild.delete(lane);
  }

  private rebuildReason(lanes: string[]): string {
    return `${lanes.join(', ')} must be rebuilt from the journal before writing again: ${lanes.map((l) => this.rebuild.get(l)).join('; ')}`;
  }

  // ---------- lanes ----------

  /**
   * Queue for one lane's slot. The claim is registered at once, so claims on one lane are served in call order; `wait`
   * is undefined when the lane was free.
   */
  private claim(lane: string): Claim {
    const prev = this.tails.get(lane);
    let open!: () => void;
    const done = new Promise<void>((r) => { open = r; });
    const tail = prev ? prev.then(() => done) : done;
    this.tails.set(lane, tail);
    const release = () => {
      open();
      if (this.tails.get(lane) === tail) this.tails.delete(lane);
    };
    return { wait: prev, release };
  }

  /**
   * Take every lane in order and return one function that releases them all, last taken first. It waits only on a
   * busy lane, so when all are free every slot is taken before this returns its first promise turn.
   */
  private async take(lanes: string[]): Promise<() => void> {
    const held: (() => void)[] = [];
    const releaseAll = () => { for (const r of held.reverse()) r(); };
    for (const lane of lanes) {
      const c = this.claim(lane);
      held.push(c.release);
      if (c.wait) await c.wait;
    }
    return releaseAll;
  }

  /** Run `fn` holding one lane's queue slot (a part id or CATALOG_LANE); the #19 rebuild uses it. */
  async runExclusive<T>(lane: string, fn: () => Promise<T>): Promise<T> {
    const release = await this.take([lane]);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** The lanes a write touches: the sorted part ids of its part files and events, or CATALOG_LANE when none. */
  private lanesOf(w: StoreWrite): string[] {
    const ids = new Set<string>();
    for (const p of w.parts ?? []) {
      const id = p.data?.part?.id;
      if (typeof id === 'string') ids.add(id);
    }
    for (const e of w.events) {
      const id = partOfEvent(e);
      if (id !== undefined) ids.add(id);
    }
    return ids.size ? [...ids].sort() : [CATALOG_LANE];
  }

  // ---------- append ----------

  /**
   * Apply one write: take its lanes and the commit lane, check it against the journal, journal it, then apply it to
   * the inner store. Resolves ok true only when the write is journaled and applied. Never rejects.
   */
  async append(w: StoreWrite): Promise<GuardedAppendResult> {
    let lanes: string[];
    try {
      lanes = this.lanesOf(w);
    } catch (e) {
      return { ok: false, errors: [`the write cannot be read: ${message(e)}`] };
    }
    const release = await this.take([...lanes, COMMIT_LANE]);
    try {
      return await this.appendNow(w, lanes);
    } catch (e) {
      return { ok: false, retryable: true, errors: [`the write guard failed: ${message(e)}`] };
    } finally {
      release();
    }
  }

  private async appendNow(w: StoreWrite, lanes: string[]): Promise<GuardedAppendResult> {
    // refusals that write nothing: no journal append and no store call
    const marked = lanes.filter((l) => this.rebuild.has(l));
    if (marked.length) return { ok: false, retryable: true, rebuild: marked, errors: [this.rebuildReason(marked)] };
    const j = this.journal.writable;
    if (!j.ok) return { ok: false, retryable: true, errors: [`the write journal is not writable: ${j.reason}`] };
    const jh = this.journal.head();
    const current: StoreHead = { last_seq: jh.last_seq, last_hash: jh.last_hash };
    if (!sameHead(current, w.expected)) {
      return { ok: false, retryable: true, errors: [`the store changed since this write was planned (planned on audit #${w.expected.last_seq}, the journal is at #${current.last_seq}); read again and retry`] };
    }
    const broken = chainErrors(current, w.events);
    if (broken.length) return { ok: false, errors: broken };

    if (w.verify) {
      const errors = w.verify(applyInMemory(await this.store.snapshot(), w));
      if (errors.length) return { ok: false, errors };
    }

    // journal first; an event the journal refuses before any is written leaves nothing behind
    const journaled: HistoryEvent[] = [];
    for (const e of w.events) {
      try {
        journaled.push(await this.journal.append(e));
      } catch (err) {
        if (!journaled.length) return { ok: false, retryable: true, errors: [`the journal refused event #${e.seq}: ${message(err)}`] };
        return this.fail(lanes, journaled, `the journal refused event #${e.seq} after earlier events of the write: ${message(err)}`);
      }
    }

    let applied: StoreAppendResult;
    try {
      applied = await this.store.append({ ...w, verify: undefined });
    } catch (err) {
      return this.fail(lanes, journaled, `the store failed: ${message(err)}`);
    }
    if (!applied.ok) return this.fail(lanes, journaled, `the store refused the write: ${applied.errors.join('; ')}`);

    // the store's head of each part must be the journal's last event for that part
    const behind: string[] = [];
    for (const lane of lanes) {
      if (lane === CATALOG_LANE) continue;
      const want = this.journal.eventsForPart(lane).at(-1);
      if (!want) continue;
      try {
        const got = await this.store.head(lane);
        if (got.last_seq !== want.seq) behind.push(`${lane} is at seq ${got.last_seq} in the store, the journal at ${want.seq}`);
      } catch (err) {
        behind.push(`${lane}: the store head cannot be read: ${message(err)}`);
      }
    }
    if (behind.length) return this.fail(lanes, journaled, `the store does not match the journal: ${behind.join('; ')}`, true);

    return { ...applied, head: journaled.length ? headOf(journaled) : applied.head, events: journaled.length ? journaled : applied.events };
  }

  /**
   * After the journal append: mark every lane the write touched for rebuild and say which seqs the journal holds.
   * `applied` is true when the store took the write but its part head then disagreed with the journal; false when the
   * store refused or threw, so the journaled seqs were not applied.
   */
  private fail(lanes: string[], journaled: HistoryEvent[], why: string, applied = false): GuardedAppendResult {
    const seqs = journaled.map((e) => e.seq);
    const held = seqs.length === 0 ? 'the write (no events)' : seqs.length === 1 ? `journaled seq ${seqs[0]}` : `journaled seqs ${seqs.join(', ')}`;
    const reason = applied
      ? `${held} was applied, but the store head disagrees with the journal (${why})`
      : `${held} did not reach the store (${why})`;
    for (const lane of lanes) if (!this.rebuild.has(lane)) this.rebuild.set(lane, reason);
    const what = applied
      ? `${held} was applied to the store, but its part head disagrees with the journal`
      : `${held} is in the journal but not in the store`;
    return { ok: false, retryable: true, rebuild: [...lanes], errors: [`${what}; ${lanes.join(', ')} marked for rebuild: ${why}`] };
  }
}

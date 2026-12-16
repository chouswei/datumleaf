// Mirror (#19): SQLite is the authority; a MirrorTarget (MemNet in production) holds hot parts as a cache. ensureLoaded
// reloads a part from SQLite when it has no mirror row, when the mirror's rev is behind the part's rev, or when the
// target no longer holds the session. Concurrent calls for one part share one in-flight load. catchUp reloads the hot
// parts that SQLite lists as pending and advances mirroredSeq only when every one of them made it.
import type { LoadedFile } from '../core/store.js';
import type { HistoryEvent, PartFile } from '../core/types.js';
import type { SqliteStore } from '../sqlite/store.js';

/** Where mirrored parts live. load returns the session id that now holds the part at `rev`. */
export interface MirrorTarget {
  load(part: LoadedFile<PartFile>, events: HistoryEvent[], rev: number): Promise<string>;
  /** false when the session is gone (expired or evicted); rejects when the target cannot answer. */
  holds(sessionId: string): Promise<boolean>;
}

/**
 * ok: the target holds the part at `rev` in `session_id`; `loaded` says whether this call (or the in-flight call it
 * joined) loaded it. Not ok: nothing was recorded; retryable is true for target errors and false for an unknown part.
 */
export type EnsureResult =
  | { ok: true; session_id: string; rev: number; loaded: boolean }
  | { ok: false; error: string; retryable: boolean };

export interface CatchUpResult {
  reloaded: string[];
  failed: { part_id: string; error: string }[];
  mirrored_seq: number;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class Mirror {
  private readonly inFlight = new Map<string, Promise<EnsureResult>>();
  private loadCount = 0;

  constructor(private readonly store: SqliteStore, private readonly target: MirrorTarget) {}

  /** How many times target.load was called. */
  get loads(): number {
    return this.loadCount;
  }

  /** Make sure the target holds the part at its current rev, loading it from SQLite when it does not. */
  ensureLoaded(partId: string): Promise<EnsureResult> {
    const running = this.inFlight.get(partId);
    if (running) return running;
    const p = this.ensureNow(partId).finally(() => {
      if (this.inFlight.get(partId) === p) this.inFlight.delete(partId);
    });
    this.inFlight.set(partId, p);
    return p;
  }

  /**
   * Reload each pending part that is hot (has a mirror row); cold parts load on first use. mirroredSeq moves to the
   * head read at the start only when no hot part failed, so failed parts stay pending for the next catchUp.
   */
  async catchUp(): Promise<CatchUpResult> {
    const head = (await this.store.head()).last_seq;
    const pending = await this.store.pendingMirror();
    const hot = new Set(await this.store.hot());
    const reloaded: string[] = [];
    const failed: { part_id: string; error: string }[] = [];
    for (const partId of pending) {
      if (!hot.has(partId)) continue;
      const r = await this.ensureLoaded(partId);
      if (!r.ok) failed.push({ part_id: partId, error: r.error });
      else if (r.loaded) reloaded.push(partId);
    }
    if (failed.length === 0 && head > (await this.store.mirroredSeq())) await this.store.setMirroredSeq(head);
    return { reloaded, failed, mirrored_seq: await this.store.mirroredSeq() };
  }

  private async ensureNow(partId: string): Promise<EnsureResult> {
    try {
      const rev = await this.store.partRev(partId);
      if (rev === undefined) return { ok: false, error: `unknown part: ${partId}`, retryable: false };
      const m = await this.store.mirrorOf(partId);
      if (m && m.rev >= rev && (await this.target.holds(m.session_id))) {
        return { ok: true, session_id: m.session_id, rev: m.rev, loaded: false };
      }
      const part = await this.store.readPart(partId);
      if (!part) return { ok: false, error: `unknown part: ${partId}`, retryable: false };
      const events = await this.store.readEvents(partId);
      this.loadCount++;
      const sid = await this.target.load(part, events, rev);
      await this.store.setMirror(partId, sid, rev);
      return { ok: true, session_id: sid, rev, loaded: true };
    } catch (e) {
      return { ok: false, error: `mirror of ${partId} failed: ${message(e)}`, retryable: true };
    }
  }
}

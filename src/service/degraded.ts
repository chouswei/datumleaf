// DegradedStore (#20): the StorePort the service runs on when SQLite may become unavailable. SQLite (the primary) is the
// authority; the fallback is a read-only store on the latest snapshot (a GitStore on the local checkout of the snapshot
// branch). Only SQLite decides the mode: check() probes it (a read and a write test), ok gives normal, not ok gives
// degraded. In normal mode every read goes to SQLite; a read that throws runs check() and is answered from the fallback.
// In degraded mode reads go to the fallback, health() says so (not writable, store_unavailable, degraded as_of the
// fallback's last seq), and every append is refused with nothing written anywhere and nothing queued. MemNet is only
// watched: a MemNet outage never makes the store degraded, and when MemNet comes back (down, then up) check() runs the
// mirror's catchUp so MemNet gets every write made while it was down.
import type { LoadedFile } from '../core/store.js';
import { headOf, type StoreAppendResult, type StoreCatalog, type StoreHead, type StoreHealth, type StorePort, type StoreSnapshot, type StoreWrite } from '../core/store-port.js';
import type { HistoryEvent, PartFile } from '../core/types.js';
import type { SqliteStore } from '../sqlite/store.js';
import type { CatchUpResult, Mirror } from './mirror.js';

export type StoreMode = 'normal' | 'degraded';

export interface DegradedStoreOptions {
  /** run catchUp on it when MemNet goes from down to up */
  mirror?: Mirror;
  /** MemNet health (memnetHealth bound to a client); never decides the mode */
  memnet?: () => Promise<{ up: boolean }>;
}

export interface CheckResult {
  mode: StoreMode;
  sqlite: { ok: boolean; error?: string };
  memnet?: { up: boolean };
  /** set only when this check saw MemNet come back and a mirror was given */
  caught_up?: CatchUpResult;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)) || 'unknown error';

export class DegradedStore implements StorePort {
  readonly kind = 'sqlite';
  private current: StoreMode = 'normal';
  private sqliteError: string | undefined;
  /** MemNet's state at the last check; undefined before the first check that asked */
  private memnetUp: boolean | undefined;
  private checking: Promise<CheckResult> | undefined;

  constructor(readonly primary: SqliteStore, readonly fallback: StorePort, private readonly o: DegradedStoreOptions = {}) {}

  mode(): StoreMode {
    return this.current;
  }

  /** Probe SQLite (and MemNet when given); concurrent calls share one check. */
  check(): Promise<CheckResult> {
    if (!this.checking) {
      this.checking = this.checkNow().finally(() => {
        this.checking = undefined;
      });
    }
    return this.checking;
  }

  private async checkNow(): Promise<CheckResult> {
    const sqlite = await this.probeSqlite();
    const result: CheckResult = { mode: this.current, sqlite };

    if (this.o.memnet) {
      let up: boolean;
      try {
        up = (await this.o.memnet()).up === true;
      } catch {
        up = false;
      }
      const cameBack = this.memnetUp === false && up;
      this.memnetUp = up;
      result.memnet = { up };
      // catchUp reads and writes SQLite, so it runs only while SQLite works; otherwise the next check retries it
      if (cameBack && this.o.mirror) {
        try {
          if (this.current !== 'normal') throw new Error('sqlite unavailable');
          result.caught_up = await this.o.mirror.catchUp();
        } catch {
          this.memnetUp = false; // not caught up: the next check that sees MemNet up tries again
        }
      }
    }
    return result;
  }

  /** Probe SQLite alone and set the mode from it. */
  private async probeSqlite(): Promise<{ ok: boolean; error?: string }> {
    let r: { ok: boolean; error?: string };
    try {
      r = await this.primary.probe();
    } catch (e) {
      r = { ok: false, error: message(e) }; // probe never throws; this is a second guard
    }
    if (r.ok) {
      this.current = 'normal';
      this.sqliteError = undefined;
      return { ok: true };
    }
    this.current = 'degraded';
    this.sqliteError = r.error || 'sqlite probe failed';
    return { ok: false, error: this.sqliteError };
  }

  // ---- reads -------------------------------------------------------------------------------------------------------

  /**
   * Normal mode: the primary; if it throws, check() and answer from the fallback. Degraded mode: the fallback. `f` is
   * told whether it runs on the fallback.
   */
  private async read<T>(f: (s: StorePort, fromFallback: boolean) => Promise<T>): Promise<T> {
    if (this.current === 'normal') {
      try {
        return await f(this.primary, false);
      } catch (e) {
        const c = await this.check();
        if (c.mode === 'normal') throw e; // SQLite works: the error is the read's own, not an outage
      }
    }
    return f(this.fallback, true);
  }

  readCatalog(): Promise<StoreCatalog> {
    return this.read((s) => s.readCatalog());
  }

  readPart(partId: string): Promise<LoadedFile<PartFile> | undefined> {
    return this.read((s) => s.readPart(partId));
  }

  readEvents(partId?: string): Promise<HistoryEvent[]> {
    return this.read((s) => s.readEvents(partId));
  }

  head(partId?: string): Promise<StoreHead> {
    return this.read((s) => s.head(partId));
  }

  /**
   * A snapshot from the fallback carries degraded, as_of the last seq of that same data, so the mark goes with the
   * source that answered whatever the mode is by the time the caller looks. A snapshot from SQLite carries none.
   */
  snapshot(): Promise<StoreSnapshot> {
    return this.read(async (s, fromFallback) => {
      const data = await s.snapshot();
      if (!fromFallback) return data;
      return { ...data, degraded: { as_of: headOf(data.events).last_seq } };
    });
  }

  async health(): Promise<StoreHealth> {
    if (this.current === 'normal') {
      try {
        return await this.primary.health();
      } catch {
        await this.check();
        if (this.current === 'normal') return this.primary.health();
      }
    }
    return this.degradedHealth();
  }

  private async degradedHealth(): Promise<StoreHealth> {
    const head = await this.fallback.head();
    let detail: Record<string, string | number | boolean> = {};
    try {
      detail = { ...(await this.fallback.health()).detail };
    } catch { /* the head is enough */ }
    detail.mode = 'degraded';
    detail.fallback = this.fallback.kind;
    return {
      readable: true,
      writable: false,
      reason: this.unavailable(),
      head,
      degraded: { as_of: head.last_seq },
      detail,
    };
  }

  // ---- writes ------------------------------------------------------------------------------------------------------

  /**
   * Refused in degraded mode, or when SQLite fails its probe at write time: code 'store_unavailable' and errors
   * ['store_unavailable: ...'], nothing written to either store, nothing queued (the caller retries). Otherwise the
   * primary's append.
   */
  async append(write: StoreWrite): Promise<StoreAppendResult> {
    if (this.current === 'degraded') return this.refused();
    if (!(await this.probeSqlite()).ok) return this.refused();
    try {
      return await this.primary.append(write);
    } catch (e) {
      if (!(await this.probeSqlite()).ok) return this.refused();
      return { ok: false, errors: [`write failed: ${message(e)}`] };
    }
  }

  private refused(): StoreAppendResult {
    return { ok: false, errors: [this.unavailable()], code: 'store_unavailable' };
  }

  private unavailable(): string {
    return `store_unavailable: ${this.sqliteError ?? 'the sqlite store is unavailable'}`;
  }
}

import type { LoadedFile } from '../core/store.js';
import type { HistoryEvent, PartFile } from '../core/types.js';
import type { MirrorTarget } from '../service/mirror.js';
import { MemnetError, type MemnetClient } from './client.js';
import { PART_SESSION_MAP, partSessionBatch, readPartSession } from './store.js';

/**
 * MemnetMirrorTarget (#19): MemNet as the Mirror's cache. Each load opens a new part session in the PART_SESSION_MAP
 * layout and sends the part, its events and its rev in one batch, exactly as MemnetStore creates a part session. The
 * session is a cache that SQLite can rebuild at any time (design s.4: not durable, may be evicted at any time): it gets
 * the client's ordinary session and a non-durable batch (plain `mutate`, no `--durable`), so loads work with MemNet
 * persistence off, and it is never written to the session map.
 *
 * Old cache sessions are not closed: when a reload opens a new session, or a failed batch leaves an empty one, the old
 * session is left to expire by its TTL, because the measured MemNet command set has no session close.
 */
export class MemnetMirrorTarget implements MirrorTarget {
  constructor(readonly client: MemnetClient) {}

  async load(part: LoadedFile<PartFile>, events: HistoryEvent[], rev: number): Promise<string> {
    const sid = await this.client.openSession(PART_SESSION_MAP);
    await this.client.mutate(sid, partSessionBatch(part, events, rev), { durable: false });
    return sid;
  }

  /** false when MemNet no longer has the session (not found or expired); other errors are rethrown. */
  async holds(sessionId: string): Promise<boolean> {
    try {
      await this.client.rowCount(sessionId);
      return true;
    } catch (e) {
      if (e instanceof MemnetError && (e.code === 'session_not_found' || e.code === 'session_expired')) return false;
      throw e;
    }
  }

  /** The part and its rev as the session holds them. */
  readBack(sessionId: string, partId: string): Promise<{ part: LoadedFile<PartFile>; rev: number }> {
    return readPartSession(this.client, sessionId, partId);
  }
}

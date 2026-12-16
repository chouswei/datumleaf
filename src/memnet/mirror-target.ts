import type { LoadedFile } from '../core/store.js';
import type { HistoryEvent, PartFile } from '../core/types.js';
import type { MirrorTarget } from '../service/mirror.js';
import { MemnetError, type MemnetClient } from './client.js';
import { PART_SESSION_MAP, PERSIST_OFF_REASON, partSessionBatch, readPartSession } from './store.js';

/**
 * MemnetMirrorTarget (#19): MemNet as the Mirror's cache. Each load opens a new part session in the PART_SESSION_MAP
 * layout and sends the part, its events and its rev in one batch, exactly as MemnetStore creates a part session. The
 * session is a cache that SQLite can rebuild at any time: it gets the client's ordinary session and batch, nothing
 * more (no longer TTL, no extra persistence), and it is never written to the session map. When MemNet runs without
 * persistence the client's batch is refused with durable_unavailable; that is reported with MemnetStore's
 * PERSIST_OFF_REASON, and the Mirror treats it as a retryable target error.
 */
export class MemnetMirrorTarget implements MirrorTarget {
  constructor(readonly client: MemnetClient) {}

  async load(part: LoadedFile<PartFile>, events: HistoryEvent[], rev: number): Promise<string> {
    const sid = await this.client.openSession(PART_SESSION_MAP);
    try {
      await this.client.mutate(sid, partSessionBatch(part, events, rev));
    } catch (e) {
      if (e instanceof MemnetError && e.code === 'durable_unavailable') throw new MemnetError('durable_unavailable', PERSIST_OFF_REASON, e.detail);
      throw e;
    }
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

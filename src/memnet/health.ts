import { MEMNET_ERROR_CODES, MemnetError, type MemnetClient } from './client.js';

/**
 * Whether MemNet answers, for the Outage checks (#20). It asks `session limits` (rowCount) for a probe session id that
 * no real session uses. A MemnetError carrying one of MemNet's own codes (session_not_found, session_expired, ...)
 * means MemNet ran the command and answered: up. A transport error, a gateway that is down or refuses, or no answer
 * within `timeoutMs` means down, with the error. Never throws; the timer is always cleared.
 */
export const PROBE_SESSION_ID = 'mn_00000000';

export interface MemnetHealth {
  up: boolean;
  error?: string;
  ms: number;
}

const memnetCodes: readonly string[] = MEMNET_ERROR_CODES;

export async function memnetHealth(client: MemnetClient, timeoutMs = 2000): Promise<MemnetHealth> {
  const t0 = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`MemNet did not answer within ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    // the call is wrapped so a transport that throws synchronously becomes a rejection here
    const probe = Promise.resolve().then(() => client.rowCount(PROBE_SESSION_ID));
    probe.catch(() => undefined); // a late rejection after the timeout is not unhandled
    await Promise.race([probe, timeout]);
    return { up: true, ms: Date.now() - t0 };
  } catch (e) {
    if (e instanceof MemnetError && memnetCodes.includes(e.code)) return { up: true, ms: Date.now() - t0 };
    const error = e instanceof Error ? e.message : String(e);
    return { up: false, error, ms: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
  }
}

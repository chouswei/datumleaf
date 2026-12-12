import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { canonicalJson, sha256Hex, ZERO_HASH } from './canonical.js';
import type { EventType, HistoryEvent, Principal } from './types.js';

export const AUDIT_PATH = path.join('data', 'history', 'audit.jsonl');

export function eventHash(e: Omit<HistoryEvent, 'hash'> | HistoryEvent): string {
  const { hash: _h, ...rest } = e as HistoryEvent;
  return sha256Hex(canonicalJson(rest));
}

export interface EventBody {
  type: EventType;
  principal: Principal;
  payload: any;
  ts?: string;
  idempotency_key?: string;
}

/** Build the next event of a chain. `prev` is the previous event or undefined for the first line. */
export function nextEvent(prev: HistoryEvent | undefined, body: EventBody): HistoryEvent {
  const base = {
    seq: (prev?.seq ?? 0) + 1,
    ts: body.ts ?? new Date().toISOString(),
    type: body.type,
    principal: body.principal,
    ...(body.idempotency_key ? { idempotency_key: body.idempotency_key } : {}),
    payload: body.payload,
    prev_hash: prev?.hash ?? ZERO_HASH,
  };
  return { ...base, hash: eventHash(base as any) };
}

/** Chain a list of bodies into events (used by tests and importers). */
export function chain(bodies: EventBody[], start?: HistoryEvent): HistoryEvent[] {
  const out: HistoryEvent[] = [];
  let prev = start;
  for (const b of bodies) {
    prev = nextEvent(prev, b);
    out.push(prev);
  }
  return out;
}

export function parseAudit(text: string): { events: HistoryEvent[]; errors: string[] } {
  const events: HistoryEvent[] = [];
  const errors: string[] = [];
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    try {
      events.push(JSON.parse(line));
    } catch {
      errors.push(`line ${i + 1}: not valid JSON`);
    }
  });
  return { events, errors };
}

/** Verify seq numbering and the hash chain. Returns one-line errors. */
export function verifyChain(events: HistoryEvent[]): string[] {
  const errors: string[] = [];
  let prevHash = ZERO_HASH;
  events.forEach((e, i) => {
    if (e.seq !== i + 1) errors.push(`event #${i + 1}: seq is ${e.seq}, expected ${i + 1}`);
    if (e.prev_hash !== prevHash) errors.push(`event #${e.seq}: prev_hash does not match the previous event (chain broken or log edited)`);
    if (eventHash(e) !== e.hash) errors.push(`event #${e.seq}: hash does not match its content (event was altered)`);
    prevHash = e.hash;
  });
  return errors;
}

export function readAudit(root: string): HistoryEvent[] {
  const p = path.join(root, AUDIT_PATH);
  if (!existsSync(p)) return [];
  return parseAudit(readFileSync(p, 'utf8')).events;
}

/** Append one event to data/history/audit.jsonl (O_APPEND; never rewrites). Returns the stored event. */
export function appendEvent(root: string, body: EventBody): HistoryEvent {
  const events = readAudit(root);
  const e = nextEvent(events[events.length - 1], body);
  const p = path.join(root, AUDIT_PATH);
  mkdirSync(path.dirname(p), { recursive: true });
  appendFileSync(p, JSON.stringify(e) + '\n');
  return e;
}

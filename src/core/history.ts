import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { canonicalJson, sha256Hex, ZERO_HASH } from './canonical.js';
import { signingText, type Signer } from './identity.js';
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

/**
 * Build the next event of a chain. `prev` is the previous event or undefined for the first line.
 * With a signer the event carries key_id and an ed25519 signature over everything but hash and signature
 * (so it binds seq and prev_hash); the hash then covers the signature too. Without one it is a legacy-shaped
 * unsigned event, which validation only accepts at or below the legacy cutoff. Every write path passes a signer.
 */
export function nextEvent(prev: HistoryEvent | undefined, body: EventBody, signer?: Signer): HistoryEvent {
  const base = {
    seq: (prev?.seq ?? 0) + 1,
    ts: body.ts ?? new Date().toISOString(),
    type: body.type,
    principal: body.principal,
    ...(body.idempotency_key ? { idempotency_key: body.idempotency_key } : {}),
    payload: body.payload,
    prev_hash: prev?.hash ?? ZERO_HASH,
    ...(signer ? { key_id: signer.key_id } : {}),
  };
  const signed = signer ? { ...base, signature: signer.sign(signingText(base as any)) } : base;
  return { ...signed, hash: eventHash(signed as any) } as HistoryEvent;
}

/** Chain a list of bodies into events (used by tests and importers). */
export function chain(bodies: EventBody[], start?: HistoryEvent, signerFor?: (b: EventBody) => Signer | undefined): HistoryEvent[] {
  const out: HistoryEvent[] = [];
  let prev = start;
  for (const b of bodies) {
    prev = nextEvent(prev, b, signerFor?.(b));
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
    if (i > 0 && Date.parse(e.ts) < Date.parse(events[i - 1].ts)) errors.push(`event #${e.seq}: ts is earlier than the previous event (a revoked key could otherwise backdate)`);
    prevHash = e.hash;
  });
  return errors;
}

export function readAudit(root: string): HistoryEvent[] {
  const p = path.join(root, AUDIT_PATH);
  if (!existsSync(p)) return [];
  return parseAudit(readFileSync(p, 'utf8')).events;
}

/** Append one signed event to data/history/audit.jsonl (O_APPEND; never rewrites). Returns the stored event. */
export function appendEvent(root: string, body: EventBody, signer: Signer): HistoryEvent {
  const events = readAudit(root);
  const e = nextEvent(events[events.length - 1], body, signer);
  const p = path.join(root, AUDIT_PATH);
  mkdirSync(path.dirname(p), { recursive: true });
  appendFileSync(p, JSON.stringify(e) + '\n');
  return e;
}

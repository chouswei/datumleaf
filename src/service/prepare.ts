import { generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  credentialOf, headOf, nextEvent, signerOf, signingText,
  type HistoryEvent, type OperatorRegistry, type Principal, type ResolvedKey, type StoreHead, type StorePort,
} from '../core/index.js';
import { reject, replayOf, serial, stagePlan, storeUnavailable, type Built, type Envelope, type Plan, type StoreUnavailable } from '../server/apply.js';
import { loadView, ToolError, type Json, type View } from '../server/view.js';
import { commonErrors, type WriteCommon } from '../server/write.js';

/**
 * Hosted writes, step 1 of 3: prepare (issue #13, decision docs/decisions/wiki-abuse-controls.md).
 *
 * On the hosted service each contributor signs their own events with their own key; the private key never reaches the
 * service. The signature binds seq, prev_hash and ts (DESIGN section 13), so the service first gives the event its place
 * in the chain, then the contributor signs exactly that event:
 *
 *   1. prepare (here): validate the request through src/core, allocate seq, prev_hash and ts, and return the canonical
 *      signing text plus a prepare_id that expires;
 *   2. sign (the contributor, off the service): an ed25519 signature over the UTF-8 bytes of `signing_text`;
 *   3. submit (src/service/submit.ts): `{ prepare_id, key_id, signature }`; the service verifies it and stores the event.
 *
 * Access control lives here, in the API: only an enrolled, non-revoked contributor key may prepare or submit. No role is
 * added to config/trust.json. Rate limits are #21's (the decision doc, section 3). The local stdio server keeps signing
 * with its local key file (src/server/apply.ts) and does not use this module.
 *
 * Pending prepares live in memory: after a restart an outstanding prepare_id is unknown and the contributor prepares again.
 * Nothing about a prepare is stored until its submit succeeds.
 */

export const DEFAULT_PREPARE_TTL_MS = 5 * 60_000;

/** A hosted write: the common write fields, the contributor key that will sign, and the tool logic that plans the write. */
export interface HostedWriteRequest extends WriteCommon {
  /** tool name, for the store's record (e.g. "edit_spec") */
  tool: string;
  /** key_id (hex sha256 of the raw public key) of the enrolled contributor key that will sign the event */
  key_id: string;
  /** plans the write on the current view, as the local tools do (src/server/write.ts) */
  build: (view: View, who: Principal) => Built;
}

/** The prepared event: the whole event except `signature` and `hash`. `signing_text` is canonicalJson of exactly this. */
export type UnsignedEvent = Omit<HistoryEvent, 'signature' | 'hash'>;

export interface PreparedResult extends Json {
  ok: true;
  effect: 'prepared';
  prepare_id: string;
  /** ISO time after which submit refuses this prepare_id */
  expires_at: string;
  key_id: string;
  event: UnsignedEvent;
  /** the exact text to sign: ed25519 over its UTF-8 bytes, sent back base64 */
  signing_text: string;
  validation: { errors: string[]; warnings: string[] };
  record_version: number | null;
  state_after: string | null;
  disputed: boolean | null;
  diff: unknown;
}

/**
 * A rejected hosted write: the usual rejected envelope plus a machine-readable `error` and whether a retry can succeed.
 * The one exception is store_unavailable (#20), which carries `error_code` (not `error`) and `retryable: true`, the same
 * shape the local write tools return.
 */
export type HostedReject = (Envelope & { error: HostedErrorCode; retryable: boolean }) | StoreUnavailable;

export type HostedErrorCode =
  | 'invalid_request' | 'unknown_key' | 'key_revoked' | 'service_key' | 'store_not_writable' | 'rejected'
  | 'prepare_unknown' | 'prepare_expired' | 'prepare_reused' | 'wrong_key' | 'bad_signature' | 'chain_moved' | 'internal';

export type PrepareResult = PreparedResult | HostedReject | Envelope;

export interface Pending {
  prepare_id: string;
  key_id: string;
  operator_id: string;
  idempotency_key: string;
  /** kept so that a chain that moved can be prepared again for the contributor to re-sign */
  request: HostedWriteRequest;
  plan: Plan;
  event: UnsignedEvent;
  signing_text: string;
  /** the global head the event continues */
  expected: StoreHead;
  /** ms since the epoch */
  expires_at: number;
  /** set once a submit stored the event or found the chain moved; a used prepare_id is never accepted again */
  used: boolean;
  result: PreparedResult;
}

export interface HostedCtx {
  /** the data root: config/ (operators.json, trust.json) and vocab/ are read from here */
  root: string;
  store: StorePort;
  /** tail of the write queue: prepares and submits run one at a time */
  queue: Promise<unknown>;
  /** pending prepares by prepare_id */
  pending: Map<string, Pending>;
  /** results of stored writes by operator|idempotency_key (a retry returns the original) */
  cache: Map<string, Json>;
  ttlMs: number;
  /** clock in ms since the epoch (tests move it) */
  now: () => number;
}

export function hostedCtx(o: { root: string; store: StorePort; ttlMs?: number; now?: () => number }): HostedCtx {
  return { root: o.root, store: o.store, queue: Promise.resolve(), pending: new Map(), cache: new Map(), ttlMs: o.ttlMs ?? DEFAULT_PREPARE_TTL_MS, now: o.now ?? Date.now };
}

export function hostedReject(error: HostedErrorCode, errors: string[], o: { retryable?: boolean; extra?: Json; warnings?: string[] } = {}): Envelope & { error: HostedErrorCode; retryable: boolean } {
  return { ...reject(errors, o.extra ?? {}, o.warnings ?? []), error, retryable: o.retryable ?? false };
}

/**
 * The one place a hosted write looks up a contributor key. Only an enrolled (config/operators.json), non-revoked key that
 * is not a service key may write. If self-serve enrolment is added later (decision doc, section 2 B), its pending list
 * joins this lookup and nothing else changes.
 */
export function contributorKey(reg: OperatorRegistry, keyId: string, now: number): { ok: true; key: ResolvedKey } | { ok: false; error: HostedErrorCode; message: string } {
  const key = typeof keyId === 'string' ? reg.keys.get(keyId) : undefined;
  if (!key) return { ok: false, error: 'unknown_key', message: `key ${String(keyId).slice(0, 12)}… is not enrolled in config/operators.json; a maintainer enrols a key by a reviewed PR` };
  if (key.revoked_at !== undefined && now >= Date.parse(key.revoked_at)) return { ok: false, error: 'key_revoked', message: `key ${keyId.slice(0, 12)}… was revoked at ${key.revoked_at}` };
  if (reg.serviceKeys.has(keyId)) return { ok: false, error: 'service_key', message: 'a service key signs only service events, never a contributor write' };
  return { ok: true, key };
}

/**
 * A registry that lets the core validator check the prepared event before the contributor has signed it.
 *
 * The prepared event is validated as an event signed by a throwaway key the service makes for this one check and then
 * drops: it is registered under its own key_id but resolves to the contributor's key entry (same key_id inside, so the
 * same operator, credential, created, revoked_at and service-key status). Every other event, including earlier ones by
 * the same contributor key, still verifies against the real registry. Replay and promotion therefore see exactly the
 * principal and credential of the real event. The real, contributor-signed event is validated again at submit with the
 * real registry before anything is stored.
 */
function probeFor(reg: OperatorRegistry, key: ResolvedKey) {
  const { privateKey } = generateKeyPairSync('ed25519');
  const signer = signerOf(privateKey);
  const keys = new Map(reg.keys);
  keys.set(signer.key_id, { ...key, publicKey: signer.publicKey });
  return { signer, registry: { ...reg, keys } as OperatorRegistry };
}

const sameHead = (a: StoreHead, b: StoreHead) => a.last_seq === b.last_seq && a.last_hash === b.last_hash;

/** Drop prepares that expired more than one ttl ago (until then submit still says "expired" or "reused", not "unknown"). */
export function sweep(ctx: HostedCtx): void {
  const now = ctx.now();
  for (const [id, p] of ctx.pending) if (now > p.expires_at + ctx.ttlMs) ctx.pending.delete(id);
}

/** Prepare a hosted write (one at a time with submits). */
export function prepare(ctx: HostedCtx, req: HostedWriteRequest): Promise<PrepareResult> {
  return serial(ctx, () => prepareNow(ctx, req));
}

/** Prepare without queueing: for callers already in the queue (submit, when the chain moved). */
export async function prepareNow(ctx: HostedCtx, req: HostedWriteRequest): Promise<PrepareResult> {
  sweep(ctx);
  const errors = commonErrors(req);
  if (typeof req.idempotency_key !== 'string' || !req.idempotency_key) errors.push('idempotency_key is required');
  if (errors.length) return hostedReject('invalid_request', errors);

  // a write reads health once, before the view: a store answering from a fallback (#20) refuses at once, retryably
  const h = req.dry_run ? undefined : await ctx.store.health();
  if (h?.degraded) return storeUnavailable([h.reason ?? `store_unavailable: the ${ctx.store.kind} store is answering from a fallback`]);

  const view = await loadView(ctx);
  const reg = view.store.registry;
  const found = contributorKey(reg, req.key_id, ctx.now());
  if (!found.ok) return hostedReject(found.error, [found.message]);
  const key = found.key;
  if (req.agent_attestation.operator_id !== key.operator_id) {
    return hostedReject('invalid_request', [`agent_attestation.operator_id (${req.agent_attestation.operator_id}) differs from the operator of key ${key.key_id.slice(0, 12)}… (${key.operator_id}); the operator id comes from the key, not from the call`]);
  }
  const who: Principal = { operator_id: key.operator_id, credential: credentialOf(key.key_id), run_id: req.run_id, agent_attestation: req.agent_attestation };

  if (h) {
    if (!h.writable) return hostedReject('store_not_writable', [h.reason ?? `the ${ctx.store.kind} store is not writable`], { retryable: true });
    // idempotency: a stored write with this key returns its original result; a live prepare for it is handed out again
    const again = replayOf(ctx, view, who.operator_id, req.idempotency_key);
    if (again) return again;
    const head = headOf(view.store.events);
    const now = ctx.now();
    for (const p of ctx.pending.values()) {
      if (!p.used && now < p.expires_at && p.operator_id === who.operator_id && p.idempotency_key === req.idempotency_key && p.key_id === key.key_id && sameHead(p.expected, head)) return p.result;
    }
  }

  let built: Built;
  try {
    built = req.build(view, who);
  } catch (e) {
    if (e instanceof ToolError) return hostedReject('rejected', [e.message]);
    throw e;
  }
  if ('reject' in built) return hostedReject('rejected', built.reject, { extra: built.extra, warnings: built.warnings });
  const plan = built;
  if (plan.events.length > 1) return hostedReject('rejected', [`a hosted write signs one event; this plan has ${plan.events.length}`]);
  if (!plan.events.length) {
    // nothing to sign: a no-op (e.g. already present). A file change with no signed event is never stored.
    if (plan.parts?.size || plan.sources?.size) return hostedReject('rejected', ['a hosted write that changes files must carry a signed event']);
    const staged = stagePlan(view, plan, []);
    return { ok: true, effect: req.dry_run ? 'dry_run' : 'applied', validation: { errors: [], warnings: staged.warnings }, audit_id: null, ...staged.outcome } as Envelope;
  }

  // the event's place in the chain: next seq, prev_hash of the head, and a ts no earlier than the head's
  const last = view.store.events[view.store.events.length - 1];
  const ts = new Date(Math.max(ctx.now(), last ? Date.parse(last.ts) : 0)).toISOString();
  const body = { ...plan.events[0], principal: who, ts, idempotency_key: req.idempotency_key };

  // validate it through src/core as the event the contributor will sign (see probeFor)
  const probe = probeFor(reg, key);
  const staged = stagePlan(view, plan, [nextEvent(last, body, probe.signer)], probe.registry);
  if (staged.errors.length) return hostedReject('rejected', staged.errors, { extra: plan.extra, warnings: staged.warnings });
  if (req.dry_run) return { ok: true, effect: 'dry_run', validation: { errors: [], warnings: staged.warnings }, audit_id: null, ...staged.outcome } as Envelope;

  const { signature: _s, hash: _h, ...rest } = staged.newEvents[0];
  const event: UnsignedEvent = { ...rest, key_id: key.key_id };
  const text = signingText(event);
  const prepare_id = randomBytes(16).toString('hex');
  const expires_at = ctx.now() + ctx.ttlMs;
  const result: PreparedResult = {
    ok: true, effect: 'prepared', prepare_id, expires_at: new Date(expires_at).toISOString(), key_id: key.key_id, event, signing_text: text,
    validation: { errors: [], warnings: staged.warnings }, ...staged.outcome,
  };
  ctx.pending.set(prepare_id, {
    prepare_id, key_id: key.key_id, operator_id: key.operator_id, idempotency_key: req.idempotency_key, request: req, plan, event, signing_text: text,
    expected: headOf(view.store.events), expires_at, used: false, result,
  });
  return result;
}

import { verify as edVerify } from 'node:crypto';
import { headOf, nextEvent, signingText, verifyIdentity, type HistoryEvent } from '../core/index.js';
import { commitStaged, serial, stagePlan, type Envelope } from '../server/apply.js';
import { loadView } from '../server/view.js';
import { contributorKey, hostedReject, prepareNow, sweep, type HostedCtx, type HostedReject, type Pending } from './prepare.js';

/**
 * Hosted writes, step 3 of 3: submit (issue #13). See src/service/prepare.ts for the flow.
 *
 * The contributor sends the prepare_id, the key_id that signed and the base64 ed25519 signature over `signing_text`.
 * The service checks the prepare (known, not expired, not used), the key (the one prepared for, still enrolled and not
 * revoked, from config/operators.json), the signature (over exactly the prepared bytes) and the chain (still at the head
 * the event was prepared on), validates the signed event again through src/core with the real registry, and only then
 * stores it. The service never sees or keeps a private key.
 *
 * A failed signature does not use up the prepare_id, so the contributor can sign again until it expires. A stored write,
 * and a chain that moved, use it up.
 */

export interface SubmitRequest {
  prepare_id: string;
  key_id: string;
  /** base64 ed25519 signature over the UTF-8 bytes of the prepared `signing_text` */
  signature: string;
}

export type SubmitResult = Envelope | HostedReject;

export function submit(ctx: HostedCtx, req: SubmitRequest): Promise<SubmitResult> {
  return serial(ctx, () => submitNow(ctx, req));
}

/** The chain moved since the prepare: nothing is written; prepare again so the contributor can re-sign. */
async function chainMoved(ctx: HostedCtx, p: Pending): Promise<SubmitResult> {
  p.used = true;
  const fresh = await prepareNow(ctx, p.request);
  if (fresh.effect !== 'prepared') return fresh as SubmitResult; // the write no longer applies, or was stored under its idempotency key
  return hostedReject('chain_moved', [`another write took seq ${p.event.seq} first; sign the freshly prepared event and submit it`], {
    retryable: true, extra: { prepared: fresh },
  });
}

async function submitNow(ctx: HostedCtx, req: SubmitRequest): Promise<SubmitResult> {
  sweep(ctx);
  const p = typeof req?.prepare_id === 'string' ? ctx.pending.get(req.prepare_id) : undefined;
  if (!p) return hostedReject('prepare_unknown', ['unknown prepare_id (never issued, or expired long ago, or the service restarted); prepare again']);
  if (p.used) return hostedReject('prepare_reused', ['this prepare_id was already used; prepare again']);
  if (ctx.now() >= p.expires_at) return hostedReject('prepare_expired', [`this prepare_id expired at ${new Date(p.expires_at).toISOString()}; prepare again`], { retryable: true });
  if (req.key_id !== p.key_id) return hostedReject('wrong_key', [`this prepare_id was prepared for key ${p.key_id.slice(0, 12)}…, not ${String(req.key_id).slice(0, 12)}…`]);

  // health once, before the view: a store answering from a fallback (#20) refuses at once, retryably; the prepare stays usable
  const h = await ctx.store.health();
  if (h.degraded) return hostedReject('store_unavailable', [h.reason ?? `store_unavailable: the ${ctx.store.kind} store is answering from a fallback`], { retryable: true });

  const view = await loadView(ctx);
  const reg = view.store.registry;
  const found = contributorKey(reg, p.key_id, ctx.now());
  if (!found.ok) return hostedReject(found.error, [found.message]);
  const key = found.key;

  const sig = typeof req.signature === 'string' ? Buffer.from(req.signature, 'base64') : Buffer.alloc(0);
  let good = false;
  try {
    good = sig.length === 64 && sig.toString('base64') === req.signature && edVerify(null, Buffer.from(p.signing_text, 'utf8'), key.publicKey, sig);
  } catch {
    good = false;
  }
  if (!good) return hostedReject('bad_signature', ['the signature does not verify against this key over the prepared signing_text (altered bytes or another key)']);

  if (!h.writable) return hostedReject('store_not_writable', [h.reason ?? `the ${ctx.store.kind} store is not writable`], { retryable: true });
  if (!sameHead(headOf(view.store.events), p.expected)) return chainMoved(ctx, p);

  // the signed event: the prepared event as it was, with the contributor's signature and the hash over both
  const last: HistoryEvent | undefined = view.store.events[view.store.events.length - 1];
  const { seq: _q, prev_hash: _p, key_id: _k, ...body } = p.event;
  const event = nextEvent(last, body as any, { key_id: key.key_id, publicKey: key.publicKey, sign: () => req.signature });
  const { signature: _s, hash: _h, ...unsigned } = event;
  if (signingText(unsigned) !== p.signing_text) return hostedReject('rejected', ['internal: the rebuilt event differs from the prepared one; prepare again']);
  const id = verifyIdentity(event, reg);
  if (id.kind !== 'signed') return hostedReject('rejected', [`identity: ${id.kind === 'invalid' ? id.error : 'not a signed event'}`]);

  // validate again with the real registry, then store
  const staged = stagePlan(view, p.plan, [event]);
  if (staged.errors.length) return hostedReject('rejected', staged.errors, { extra: p.plan.extra, warnings: staged.warnings });
  const res = await commitStaged(ctx.store, view, staged, { tool: p.request.tool, summary: p.plan.summary, operator_id: key.operator_id, run_id: p.request.run_id });
  if (!res.ok) {
    // #20: the store's primary failed after the health gate passed; nothing was written, so the prepare stays usable and
    // the head is not compared (it would be the fallback's and read as a moved chain)
    if (res.code === 'store_unavailable') return hostedReject('store_unavailable', res.errors, { retryable: true, extra: p.plan.extra, warnings: staged.warnings });
    if (!sameHead(await ctx.store.head(), p.expected)) return chainMoved(ctx, p); // another process wrote first
    return hostedReject('rejected', res.errors, { extra: p.plan.extra, warnings: staged.warnings });
  }
  p.used = true;
  const env = {
    ok: true, effect: 'applied', validation: { errors: [], warnings: staged.warnings }, audit_id: res.events[0]?.seq ?? null, ...staged.outcome,
    ...(res.commit ? { commit: res.commit } : {}),
  } as Envelope;
  ctx.cache.set(`${key.operator_id}|${p.idempotency_key}`, env);
  return env;
}

const sameHead = (a: { last_seq: number; last_hash: string }, b: { last_seq: number; last_hash: string }) => a.last_seq === b.last_seq && a.last_hash === b.last_hash;

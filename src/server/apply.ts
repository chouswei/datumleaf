import {
  canonicalJson, currentVersion, formatIssue, headOf, nextEvent, stateView, validateStore, verifyChain,
  type EventBody, type HistoryEvent, type Issue, type LoadedFile, type PartFile, type Principal, type Signer, type Source, type State, type Store, type StoreAppendResult, type StorePort,
} from '../core/index.js';
import { ToolError, viewOf, type Json, type View } from './view.js';

export interface Ctx {
  /** the data root: config/ and vocab/ are read from here (falling back to the bundled copies) */
  root: string;
  /** where parts, sources and the audit log live (a GitStore on root for the local server) */
  store: StorePort;
  /** tail of the write queue: writes run one at a time, as they did when every tool call was synchronous */
  queue: Promise<unknown>;
  /** private key file that signs every event this server writes (DATUMLEAF_KEY_FILE or ~/.config/datumleaf/operator.key) */
  keyFile: string;
  /** original envelopes by operator|idempotency_key (a retry returns the original, with no second event) */
  cache: Map<string, Json>;
}

export interface Plan {
  /** events to append, in order; principal set, ts and idempotency_key filled in by apply */
  events: Pick<EventBody, 'type' | 'payload'>[];
  parts?: Map<string, PartFile>;
  sources?: Map<string, Source>;
  specId?: string;
  diff?: unknown;
  extra?: Json;
  summary: string;
  warnings?: string[];
}

export interface Reject {
  reject: string[];
  extra?: Json;
  warnings?: string[];
}

export type Built = Plan | Reject;

export interface Envelope extends Json {
  ok: boolean;
  record_version: number | null;
  effect: 'applied' | 'rejected' | 'dry_run';
  state_after: State | null;
  disputed: boolean | null;
  validation: { errors: string[]; warnings: string[] };
  diff: unknown;
  audit_id: number | null;
}

/** Run `f` after every write queued before it (one write at a time per server). */
export function serial<T>(ctx: { queue: Promise<unknown> }, f: () => Promise<T>): Promise<T> {
  const run = ctx.queue.then(f, f);
  ctx.queue = run.catch(() => undefined);
  return run;
}

function syncStates(parts: { data: PartFile }[], v: View): void {
  for (const f of parts) {
    for (const rec of f.data.records) {
      const cur = currentVersion(v.R, rec.spec_id);
      if (!cur) continue;
      const sv = stateView(cur);
      rec.state = sv.state;
      if (sv.disputed) rec.disputed = true;
      else delete rec.disputed;
    }
  }
}

const key = (i: Issue) => `${i.severity}|${i.file}|${i.spec_id ?? ''}|${i.message}`;

function newIssues(before: Issue[], after: Issue[]): { errors: string[]; warnings: string[] } {
  const seen = new Set(before.map(key));
  const fresh = after.filter((i) => !seen.has(key(i)));
  return {
    errors: fresh.filter((i) => i.severity === 'error').map(formatIssue),
    warnings: fresh.filter((i) => i.severity === 'warning').map(formatIssue),
  };
}

export function reject(errors: string[], extra: Json = {}, warnings: string[] = []): Envelope {
  return { ok: false, record_version: null, effect: 'rejected', state_after: null, disputed: null, validation: { errors, warnings }, diff: null, audit_id: null, ...extra };
}

/** A write refused because the store is answering from its fallback or its primary failed (#20): retryable, nothing written. */
export type StoreUnavailable = Envelope & { error_code: 'store_unavailable'; retryable: true };

/** The one shape of a store_unavailable refusal, local and hosted: `error_code` (never `error`) and `retryable: true`. */
export function storeUnavailable(errors: string[], extra: Json = {}, warnings: string[] = []): StoreUnavailable {
  return { ...reject(errors, extra, warnings), error_code: 'store_unavailable', retryable: true };
}

function stateFor(view: View, specId: string | undefined): { record_version: number | null; state_after: State | null; disputed: boolean | null } {
  const cur = specId ? currentVersion(view.R, specId) : undefined;
  if (!cur) return { record_version: null, state_after: null, disputed: null };
  const sv = stateView(cur);
  return { record_version: cur.version, state_after: sv.state, disputed: sv.disputed };
}

/** Original result of an earlier write with the same idempotency key, rebuilt from the log when the process restarted. */
export function replayOf(ctx: Pick<Ctx, 'cache'>, view: View, operator: string, idemKey: string): Envelope | undefined {
  const ck = `${operator}|${idemKey}`;
  const cached = ctx.cache.get(ck);
  if (cached) return { ...(cached as Envelope), idempotent_replay: true };
  const e = view.store.events.find((x) => x.idempotency_key === idemKey && x.principal.operator_id === operator);
  if (!e) return undefined;
  const specId = e.payload?.spec_id ?? e.payload?.target?.spec_id;
  return { ok: true, ...stateFor(view, specId), effect: 'applied', validation: { errors: [], warnings: [] }, diff: null, audit_id: e.seq, idempotent_replay: true };
}

/** A plan with its events, built into the next store in memory and validated, not yet stored. */
export interface Staged {
  newEvents: HistoryEvent[];
  /** the next store, as validated */
  next: Store;
  /** issues of the store before the write (only issues the write adds count against it) */
  before: Issue[];
  /** errors this write introduces; empty when the write may be stored */
  errors: string[];
  warnings: string[];
  /** record_version, state_after, disputed, diff and the plan's extra fields */
  outcome: Json & { record_version: number | null; state_after: State | null; disputed: boolean | null; diff: unknown };
  /** part files to put: those named by the plan plus any part whose replayed state changed */
  changedParts: LoadedFile<PartFile>[];
  sources: LoadedFile<Source>[];
}

/**
 * Build the next store in memory from a plan and its events (already chained and signed) and validate it with the core
 * validator. `registry` replaces the operator registry for the next store only (the hosted prepare step validates an
 * event that is not signed yet this way, src/service/prepare.ts); the store before the write keeps its own.
 */
export function stagePlan(view: View, plan: Plan, newEvents: HistoryEvent[], registry = view.store.registry): Staged {
  const parts = view.store.parts.map((p) => ({ file: p.file, data: structuredClone(p.data) }));
  for (const [file, data] of plan.parts ?? []) {
    const i = parts.findIndex((p) => p.file === file);
    if (i >= 0) parts[i] = { file, data };
    else parts.push({ file, data });
  }
  const sources = view.store.sources.map((s) => ({ file: s.file, data: s.data }));
  for (const [file, data] of plan.sources ?? []) {
    const i = sources.findIndex((s) => s.file === file);
    if (i >= 0) sources[i] = { file, data };
    else sources.push({ file, data });
  }
  const next: Store = { ...view.store, registry, events: [...view.store.events, ...newEvents], parts, sources };
  const nv = viewOf(next);
  syncStates(parts, nv);

  const before = validateStore(view.store, { skipSysml: true });
  const after = validateStore(next, { skipSysml: true });
  const fresh = newIssues(before, after);
  const changedParts = parts.filter((p) => {
    const old = view.store.parts.find((x) => x.file === p.file);
    return plan.parts?.has(p.file) || !old || canonicalJson(old.data) !== canonicalJson(p.data);
  });
  return {
    newEvents, next, before, errors: fresh.errors, warnings: [...(plan.warnings ?? []), ...fresh.warnings],
    outcome: { ...stateFor(nv, plan.specId), diff: plan.diff ?? null, ...plan.extra },
    changedParts, sources: [...(plan.sources ?? [])].map(([file, data]) => ({ file, data })),
  };
}

/** Hand a staged write to the store, which appends the events, puts the files, re-runs the core validation on what it stored, then makes it final. */
export function commitStaged(store: StorePort, view: View, staged: Staged, meta: { tool: string; summary: string; operator_id: string; run_id: string }): Promise<StoreAppendResult> {
  return store.append({
    events: staged.newEvents,
    parts: staged.changedParts,
    sources: staged.sources,
    expected: headOf(view.store.events),
    meta,
    verify: (stored) => {
      const disk: Store = { ...view.store, ...stored };
      return [...verifyChain(disk.events), ...newIssues(staged.before, validateStore(disk, { skipSysml: true })).errors];
    },
  });
}

/**
 * Validate the plan in memory, then hand it to the store, which re-validates what it stored (through `verify`) before
 * making it final. Any failure leaves the store as it was. Nothing is pushed.
 */
export async function applyPlan(ctx: Ctx, view: View, plan: Plan, o: { principal: Principal; signer: Signer; idempotencyKey: string; tool: string; dryRun: boolean }): Promise<Envelope> {
  const ts = new Date().toISOString();
  const bodies: EventBody[] = plan.events.map((e) => ({ ...e, principal: o.principal, ts, idempotency_key: o.idempotencyKey }));

  // 1. chain and sign the events here, not in the store, and build and validate the next store in memory
  let last: HistoryEvent | undefined = view.store.events[view.store.events.length - 1];
  const staged = stagePlan(view, plan, bodies.map((b) => (last = nextEvent(last, b, o.signer))));

  // 2. only problems this write introduces count against it
  if (staged.errors.length) return reject(staged.errors, plan.extra, staged.warnings);
  const { warnings, outcome } = staged;
  if (o.dryRun) return { ok: true, effect: 'dry_run', validation: { errors: [], warnings }, audit_id: null, ...outcome } as Envelope;
  if (!staged.newEvents.length && !plan.parts?.size && !plan.sources?.size) return { ok: true, effect: 'applied', validation: { errors: [], warnings }, audit_id: null, ...outcome } as Envelope;

  // 3. the store appends the events and puts the files, re-runs the core validation on what it stored, then makes it final
  const res = await commitStaged(ctx.store, view, staged, { tool: o.tool, summary: plan.summary, operator_id: o.principal.operator_id, run_id: o.principal.run_id });
  if (!res.ok) {
    // #20: the store's primary failed after the health gate passed; nothing was written and the caller may retry
    if (res.code === 'store_unavailable') return storeUnavailable(res.errors, plan.extra, warnings);
    return reject(res.errors, plan.extra, warnings);
  }
  const env = { ok: true, effect: 'applied', validation: { errors: [], warnings }, audit_id: res.events[0]?.seq ?? null, ...outcome, ...(res.commit ? { commit: res.commit } : {}) } as Envelope;
  ctx.cache.set(`${o.principal.operator_id}|${o.idempotencyKey}`, env);
  return env;
}

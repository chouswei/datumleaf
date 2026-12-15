import {
  canonicalJson, currentVersion, formatIssue, headOf, nextEvent, stateView, validateStore, verifyChain,
  type EventBody, type HistoryEvent, type Issue, type PartFile, type Principal, type Signer, type Source, type State, type Store, type StorePort,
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
export function serial<T>(ctx: Ctx, f: () => Promise<T>): Promise<T> {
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

function stateFor(view: View, specId: string | undefined): { record_version: number | null; state_after: State | null; disputed: boolean | null } {
  const cur = specId ? currentVersion(view.R, specId) : undefined;
  if (!cur) return { record_version: null, state_after: null, disputed: null };
  const sv = stateView(cur);
  return { record_version: cur.version, state_after: sv.state, disputed: sv.disputed };
}

/** Original result of an earlier write with the same idempotency key, rebuilt from the log when the process restarted. */
export function replayOf(ctx: Ctx, view: View, operator: string, idemKey: string): Envelope | undefined {
  const ck = `${operator}|${idemKey}`;
  const cached = ctx.cache.get(ck);
  if (cached) return { ...(cached as Envelope), idempotent_replay: true };
  const e = view.store.events.find((x) => x.idempotency_key === idemKey && x.principal.operator_id === operator);
  if (!e) return undefined;
  const specId = e.payload?.spec_id ?? e.payload?.target?.spec_id;
  return { ok: true, ...stateFor(view, specId), effect: 'applied', validation: { errors: [], warnings: [] }, diff: null, audit_id: e.seq, idempotent_replay: true };
}

/**
 * Validate the plan in memory, then hand it to the store, which re-validates what it stored (through `verify`) before
 * making it final. Any failure leaves the store as it was. Nothing is pushed.
 */
export async function applyPlan(ctx: Ctx, view: View, plan: Plan, o: { principal: Principal; signer: Signer; idempotencyKey: string; tool: string; dryRun: boolean }): Promise<Envelope> {
  const ts = new Date().toISOString();
  const bodies: EventBody[] = plan.events.map((e) => ({ ...e, principal: o.principal, ts, idempotency_key: o.idempotencyKey }));

  // 1. build the next store in memory: the events are chained and signed here, not by the store
  let last: HistoryEvent | undefined = view.store.events[view.store.events.length - 1];
  const newEvents = bodies.map((b) => (last = nextEvent(last, b, o.signer)));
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
  const next: Store = { ...view.store, events: [...view.store.events, ...newEvents], parts, sources };
  const nv = viewOf(next);
  syncStates(parts, nv);

  // 2. validate with the core validator; only problems this write introduces count against it
  const before = validateStore(view.store, { skipSysml: true });
  const after = validateStore(next, { skipSysml: true });
  const fresh = newIssues(before, after);
  const warnings = [...(plan.warnings ?? []), ...fresh.warnings];
  if (fresh.errors.length) return reject(fresh.errors, plan.extra, warnings);
  const outcome = { ...stateFor(nv, plan.specId), diff: plan.diff ?? null, ...plan.extra };
  if (o.dryRun) return { ok: true, effect: 'dry_run', validation: { errors: [], warnings }, audit_id: null, ...outcome } as Envelope;
  if (!newEvents.length && !plan.parts?.size && !plan.sources?.size) return { ok: true, effect: 'applied', validation: { errors: [], warnings }, audit_id: null, ...outcome } as Envelope;

  // 3. files to put: those named by the plan plus any part whose replayed state changed
  const changedParts = parts.filter((p) => {
    const old = view.store.parts.find((x) => x.file === p.file);
    return plan.parts?.has(p.file) || !old || canonicalJson(old.data) !== canonicalJson(p.data);
  });

  // 4. the store appends the events and puts the files, re-runs the core validation on what it stored, then makes it final
  const res = await ctx.store.append({
    events: newEvents,
    parts: changedParts,
    sources: [...(plan.sources ?? [])].map(([file, data]) => ({ file, data })),
    expected: headOf(view.store.events),
    meta: { tool: o.tool, summary: plan.summary, operator_id: o.principal.operator_id, run_id: o.principal.run_id },
    verify: (stored) => {
      const disk: Store = { ...view.store, ...stored };
      return [...verifyChain(disk.events), ...newIssues(before, validateStore(disk, { skipSysml: true })).errors];
    },
  });
  if (!res.ok) return reject(res.errors, plan.extra, warnings);
  const env = { ok: true, effect: 'applied', validation: { errors: [], warnings }, audit_id: res.events[0]?.seq ?? null, ...outcome, ...(res.commit ? { commit: res.commit } : {}) } as Envelope;
  ctx.cache.set(`${o.principal.operator_id}|${o.idempotencyKey}`, env);
  return env;
}

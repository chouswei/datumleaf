import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  AUDIT_PATH, appendEvent, canonicalJson, currentVersion, formatIssue, loadStore, nextEvent, stateView, validateStore, verifyChain,
  type EventBody, type HistoryEvent, type Issue, type PartFile, type Principal, type Signer, type Source, type State, type Store,
} from '../core/index.js';
import { ToolError, viewOf, type Json, type View } from './view.js';

export interface Ctx {
  root: string;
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

export const PROTECTED_BRANCHES = ['main', 'master'];

function git(root: string, args: string[], input?: string, env?: Record<string, string>): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], input, env: env ? { ...process.env, ...env } : undefined });
}

/** Current branch of the data directory's repository, or an error string when writes must be refused. */
export function writableBranch(root: string): { branch: string } | { error: string } {
  let branch: string;
  try {
    if (git(root, ['rev-parse', '--is-inside-work-tree']).trim() !== 'true') throw new Error();
  } catch {
    return { error: `${root} is not inside a git working tree; writes are committed to git, so run \`git init\` or point --data at a clone` };
  }
  try {
    branch = git(root, ['symbolic-ref', '--short', '-q', 'HEAD']).trim();
  } catch {
    return { error: 'the data directory has a detached HEAD; check out a work branch (git switch -c work/<topic>) before writing' };
  }
  if (PROTECTED_BRANCHES.includes(branch)) {
    return { error: `the data directory is on "${branch}"; writes are refused there. Create a work branch first (git switch -c work/<topic>), write, then open a pull request. This server never pushes.` };
  }
  return { branch };
}

const writeJson = (file: string, data: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
};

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
 * Validate the plan in memory, write it, re-validate from disk, then commit. Any failure restores the working tree.
 * Nothing is pushed.
 */
export function applyPlan(ctx: Ctx, view: View, plan: Plan, o: { principal: Principal; signer: Signer; idempotencyKey: string; tool: string; dryRun: boolean }): Envelope {
  const ts = new Date().toISOString();
  const bodies: EventBody[] = plan.events.map((e) => ({ ...e, principal: o.principal, ts, idempotency_key: o.idempotencyKey }));

  // 1. build the next store in memory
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

  // 3. working-tree files to touch: those named by the plan plus any part whose replayed state changed
  const changedParts = parts.filter((p) => {
    const old = view.store.parts.find((x) => x.file === p.file);
    return plan.parts?.has(p.file) || !old || canonicalJson(old.data) !== canonicalJson(p.data);
  });
  const rels = [AUDIT_PATH.split(path.sep).join('/'), ...changedParts.map((p) => p.file), ...[...(plan.sources?.keys() ?? [])]];
  const abs = (rel: string) => path.join(ctx.root, rel);
  try {
    const dirty = git(ctx.root, ['status', '--porcelain', '--', ...rels]).trim();
    if (dirty) return reject([`uncommitted changes in files this write would touch (${dirty.split('\n').map((l) => l.slice(3)).join(', ')}); commit or discard them first`], plan.extra, warnings);
  } catch (e) {
    return reject([`git status failed: ${(e as Error).message}`], plan.extra, warnings);
  }
  const snapshot = new Map(rels.map((r) => [r, existsSync(abs(r)) ? readFileSync(abs(r), 'utf8') : null] as const));
  const rollback = () => {
    for (const [rel, content] of snapshot) {
      if (content === null) {
        rmSync(abs(rel), { force: true });
      } else writeFileSync(abs(rel), content);
    }
    try { git(ctx.root, ['reset', '-q', '--', ...rels]); } catch { /* nothing staged */ }
  };

  // 4. apply: audit log through core (hash chain), then part and source files
  let stored: HistoryEvent[] = [];
  try {
    stored = bodies.map((b) => appendEvent(ctx.root, b, o.signer));
    for (const p of changedParts) writeJson(abs(p.file), p.data);
    for (const [file, data] of plan.sources ?? []) writeJson(abs(file), data);
    if (stored.some((e, i) => e.hash !== newEvents[i].hash)) throw new ToolError('internal: stored event hash differs from the planned one');

    // 5. re-run the core validation on what is now on disk
    const disk = loadStore(ctx.root);
    const chainErrors = verifyChain(disk.events);
    const post = newIssues(before, validateStore(disk, { skipSysml: true }));
    const errors = [...chainErrors, ...post.errors];
    if (errors.length) {
      rollback();
      return reject(errors, plan.extra, warnings);
    }
    // 6. commit on the current work branch (never pushed)
    const op = o.principal.operator_id;
    const email = `${op.replace(/[^A-Za-z0-9._-]/g, '-')}@datumleaf.invalid`;
    const first = stored[0]?.seq;
    git(ctx.root, ['add', '--', ...rels]);
    git(ctx.root, ['-c', `user.name=${op}`, '-c', `user.email=${email}`, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', `${o.tool}: ${plan.summary}\n\naudit: #${first ?? '-'}\noperator: ${op}\nrun_id: ${o.principal.run_id}`, '--', ...rels], undefined,
      { GIT_AUTHOR_NAME: op, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: op, GIT_COMMITTER_EMAIL: email });
  } catch (e) {
    rollback();
    return reject([`write failed and was rolled back: ${(e as Error).message}`], plan.extra, warnings);
  }
  const commit = git(ctx.root, ['rev-parse', 'HEAD']).trim();
  const env = { ok: true, effect: 'applied', validation: { errors: [], warnings }, audit_id: stored[0]?.seq ?? null, ...outcome, commit } as Envelope;
  ctx.cache.set(`${o.principal.operator_id}|${o.idempotencyKey}`, env);
  return env;
}

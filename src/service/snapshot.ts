import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalJson } from '../core/canonical.js';
import { AUDIT_PATH, parseAudit, verifyChain } from '../core/history.js';
import { verifyIdentity, type OperatorRegistry } from '../core/identity.js';
import { PROTECTED_BRANCHES } from '../core/git-store.js';
import { loadData, loadRegistry, type LoadedFile, type StoreData } from '../core/store.js';
import type { StorePort } from '../core/store-port.js';
import type { HistoryEvent } from '../core/types.js';
import { formatIssue, validateRepo } from '../core/validate.js';
import { JournalError, readJournal, type JournalBase } from './journal.js';

/**
 * Nightly CC0 snapshot (issue #22; docs/BACKEND-MEMNET.md sections 1, 7 and 11; docs/SNAPSHOT.md).
 *
 * Git is the published copy and the rebuild source. Once a day the service exports its current state in the repo
 * layout (part files, sources and the full audit log: the log of the `snapshot` branch plus the journal), checks the
 * export (hash chain, signatures, the same validation as `npm run validate`, which replays the exported events against
 * the exported data) and commits it on a working branch `snapshot-export-<date>` cut from `snapshot`. With `publish`
 * it pushes that one branch and opens or updates a pull request from it to `snapshot`.
 *
 * Never: a push to `main`, `master` or `snapshot`, a force push, a merge, a signed or appended `snapshot_marker`
 * (signing service events is on hold until a service key is enrolled; the marker is prepared and reported only).
 * Scheduling and the credentials for opening the PR are deployment work (docs/SNAPSHOT.md).
 */

/** The branch the nightly snapshot PR targets. */
export const SNAPSHOT_BRANCH = 'snapshot';
/** Working branches are `snapshot-export-<YYYY-MM-DD>`. */
export const EXPORT_BRANCH_PREFIX = 'snapshot-export-';
const EXPORT_BRANCH = /^snapshot-export-\d{4}-\d{2}-\d{2}$/;
const DATA_FILE = /^data\/(parts|sources)\/[A-Za-z0-9._/-]+\.json$/;
const AUDIT_REL = AUDIT_PATH.split(path.sep).join('/');

export type SnapshotErrorCode =
  /** the target branch is not allowed (main, master, a working branch) or does not exist */
  | 'target'
  /** bad options (date, repo path, publish without a PR client) */
  | 'options'
  /** the target branch's audit log is broken */
  | 'base'
  /** the journal is damaged or does not continue the target branch's log */
  | 'journal'
  /** the store cannot be read, or its log differs from the target's log plus the journal */
  | 'store'
  /** the export failed a check; nothing was committed */
  | 'verify'
  /** a git step failed */
  | 'git'
  /** the push or the pull request step failed */
  | 'publish';

export class SnapshotError extends Error {
  constructor(readonly code: SnapshotErrorCode, readonly problems: string[]) {
    super(`snapshot ${code}: ${problems.join('; ')}`);
    this.name = 'SnapshotError';
  }
}

/** An open pull request, as the PR client reports it. */
export interface SnapshotPullRequest {
  number: number;
  url: string;
  title: string;
  body: string;
}

/**
 * The pull request step. It can find, open and update a PR and nothing else: there is no merge and no close, so the
 * snapshot is merged only by the owner.
 */
export interface PullRequestClient {
  /** the open PR from `head` to `base`, if any */
  findOpen(head: string, base: string): Promise<SnapshotPullRequest | undefined>;
  create(pr: { head: string; base: string; title: string; body: string }): Promise<SnapshotPullRequest>;
  update(number: number, pr: { title: string; body: string }): Promise<SnapshotPullRequest>;
}

export interface SnapshotOptions {
  /** the service's current state: part files, sources and the global log */
  store: StorePort;
  /** a git clone of the repository; the export is made in a temporary worktree of it, so its checkout is untouched */
  repo: string;
  /** the write journal; null when there is none (the store must then equal the target branch) */
  journalFile: string | null;
  /** the service's operator keys, used to check the journal */
  registry: OperatorRegistry;
  /** the snapshot day, YYYY-MM-DD (the working branch's name) */
  date: string;
  /** default `snapshot`; `main` and `master` are refused */
  target?: string;
  /** default `origin`; when the repo has no such remote, local branches are used and nothing can be published */
  remote?: string;
  /** fetch the target and the working branch from the remote first (default true when the remote exists) */
  fetch?: boolean;
  /** push the working branch and open or update the PR (default false) */
  publish?: boolean;
  /** required with `publish` */
  pr?: PullRequestClient;
  /** commit author; default `Datumleaf snapshot <snapshot@datumleaf.invalid>` */
  author?: { name: string; email: string };
}

/** What a snapshot_marker would say about this export. It is never signed or appended in this build. */
export interface SnapshotMarkerPlan {
  status: 'off';
  reason: string;
  payload: { snapshot_commit: string; last_seq: number; last_hash: string; parts: number };
}

export interface SnapshotResult {
  target: string;
  branch: string;
  /** the target branch's commit the export is compared against, and the last seq of its log */
  base: { commit: string; last_seq: number };
  /** the exported log's last event */
  head: { last_seq: number; last_hash: string };
  /** journal events after the base that the export adds */
  journal_events: number;
  parts: number;
  sources: number;
  /** the working branch's commit after this run */
  commit: string;
  /** whether this run made a new commit (false when the branch already held this export) */
  committed: boolean;
  /** whether the working branch differs from the target (when it does not, there is nothing to propose) */
  differs: boolean;
  pushed: boolean;
  pr?: { action: 'created' | 'updated' | 'unchanged'; number: number; url: string };
  marker: SnapshotMarkerPlan;
  warnings: string[];
}

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], input, maxBuffer: 256 * 1024 * 1024 });
}

function tryGit(cwd: string, args: string[]): string | undefined {
  try {
    return git(cwd, args);
  } catch {
    return undefined;
  }
}

const gitError = (step: string, e: unknown) => {
  const err = e as { stderr?: string; message?: string };
  return new SnapshotError('git', [`${step}: ${(err.stderr || err.message || String(e)).trim().split('\n').slice(-3).join(' ')}`]);
};

/** Why `target` may not be the snapshot target, or undefined when it may. */
export function targetProblem(target: string): string | undefined {
  if (!target || target.startsWith('-') || /[\s~^:?*[\\]/.test(target)) return `"${target}" is not a branch name`;
  if (PROTECTED_BRANCHES.includes(target)) return `the snapshot never targets "${target}"; it lands on the "${SNAPSHOT_BRANCH}" branch through a pull request`;
  if (target.startsWith(EXPORT_BRANCH_PREFIX)) return `"${target}" is a working branch, not a snapshot target`;
  return undefined;
}

/** `snapshot-export-<date>` for a YYYY-MM-DD date. */
export function exportBranch(date: string): string {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const t = d ? Date.parse(`${date}T00:00:00Z`) : NaN;
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== date) throw new SnapshotError('options', [`date must be YYYY-MM-DD, got "${date}"`]);
  return `${EXPORT_BRANCH_PREFIX}${date}`;
}

/** Today's date in UTC, YYYY-MM-DD: the default snapshot day. */
export const snapshotDate = (now: Date = new Date()) => now.toISOString().slice(0, 10);

/** Bytes of a part or source file as the export writes it (the same format as the server's writes). */
const fileText = (data: unknown) => JSON.stringify(data, null, 2) + '\n';
const auditText = (events: HistoryEvent[]) => events.map((e) => JSON.stringify(e) + '\n').join('');

/** The exported log: the target's log plus the journal events after it. Checks both. */
async function exportedLog(baseEvents: HistoryEvent[], journalFile: string | null, registry: OperatorRegistry, warnings: string[]) {
  const last = baseEvents[baseEvents.length - 1];
  const base: JournalBase | null = last ? { seq: last.seq, hash: last.hash, ts: last.ts } : null;
  if (!journalFile) return { events: baseEvents, added: 0 };
  let read;
  try {
    read = await readJournal(journalFile, { registry, base });
  } catch (e) {
    if (e instanceof JournalError) throw new SnapshotError('journal', e.problems);
    throw e;
  }
  if (read.torn) warnings.push(`the journal ends in a torn line (${read.torn.bytes} bytes at offset ${read.torn.offset}); it was never acknowledged and is not exported`);
  const added = read.events.filter((e) => e.seq > (base?.seq ?? 0));
  return { events: [...baseEvents, ...added], added: added.length };
}

/** Where the store's log differs from the exported log, as one-line problems. */
function logDifferences(store: HistoryEvent[], expected: HistoryEvent[]): string[] {
  const n = Math.min(store.length, expected.length);
  for (let i = 0; i < n; i++) {
    if (store[i].seq !== expected[i].seq || store[i].hash !== expected[i].hash) {
      return [`the store's event #${store[i].seq} differs from event #${expected[i].seq} of the snapshot branch plus the journal`];
    }
  }
  if (store.length > n) return [`the store has events #${store[n].seq} to #${store[store.length - 1].seq} that are in neither the snapshot branch nor the journal`];
  if (expected.length > n) return [`the store lacks events #${expected[n].seq} to #${expected[expected.length - 1].seq} that the snapshot branch or the journal holds`];
  return [];
}

function checkFiles(files: LoadedFile<unknown>[], kind: 'parts' | 'sources'): string[] {
  return files
    .filter((f) => !DATA_FILE.test(f.file) || !f.file.startsWith(`data/${kind}/`) || f.file.split('/').includes('..'))
    .map((f) => `${f.file}: not a path under data/${kind}/ ending in .json`);
}

/** Put the store's data into the worktree: replace data/parts and data/sources whole, write the log. */
function writeExport(dir: string, data: StoreData, events: HistoryEvent[]): void {
  for (const sub of ['data/parts', 'data/sources']) rmSync(path.join(dir, sub), { recursive: true, force: true });
  for (const f of [...data.parts, ...data.sources]) {
    const p = path.join(dir, f.file);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, fileText(f.data));
  }
  const audit = path.join(dir, AUDIT_REL);
  mkdirSync(path.dirname(audit), { recursive: true });
  writeFileSync(audit, auditText(events));
}

/** The checks on the written export. Returns one-line errors (empty when the export is good). */
export function verifyExport(dir: string, store: StoreData, events: HistoryEvent[]): string[] {
  const errors: string[] = [];
  // 1. the log as written: parses, and the hash chain holds
  const parsed = parseAudit(readFileSync(path.join(dir, AUDIT_REL), 'utf8'));
  errors.push(...parsed.errors.map((m) => `${AUDIT_REL}: ${m}`));
  errors.push(...verifyChain(parsed.events).map((m) => `chain: ${m}`));
  if (canonicalJson(parsed.events) !== canonicalJson(events)) errors.push(`${AUDIT_REL}: the written log differs from the exported events`);
  // 2. every event is signed by a key in the export's own registry (or is legacy), as CI will see it
  const registry = loadRegistry(dir);
  errors.push(...registry.errors.map((m) => `config/operators.json: ${m}`));
  for (const e of parsed.events) {
    const id = verifyIdentity(e, registry);
    if (id.kind === 'invalid') errors.push(`signature: event #${e.seq}: ${id.error}`);
  }
  // 3. the written files equal the store's
  const back = loadData(dir);
  errors.push(...back.loadErrors.map((l) => `${l.file}: ${l.message}`));
  const key = (fs: LoadedFile<unknown>[]) => canonicalJson([...fs].sort((a, b) => a.file.localeCompare(b.file)));
  if (key(back.parts) !== key(store.parts)) errors.push('data/parts: the written part files differ from the store');
  if (key(back.sources) !== key(store.sources)) errors.push('data/sources: the written source files differ from the store');
  // 4. `npm run validate` on the export: schemas, chain, signatures, replay of the exported events against the
  //    exported data (stored state, version and content must equal the replay), tracked-file rules
  for (const i of validateRepo(dir)) if (i.severity === 'error') errors.push(`validate: ${formatIssue(i)}`);
  return errors;
}

function commitMessage(o: { date: string; target: string; baseCommit: string; baseSeq: number; events: HistoryEvent[]; added: number; parts: number; sources: number }): string {
  const last = o.events[o.events.length - 1];
  const fresh = o.events.slice(o.events.length - o.added);
  const byOperator = new Map<string, number>();
  for (const e of fresh) byOperator.set(e.principal?.operator_id ?? 'unknown', (byOperator.get(e.principal?.operator_id ?? 'unknown') ?? 0) + 1);
  const lines = [
    `Snapshot ${o.date}: audit log to #${last?.seq ?? 0}`,
    '',
    `Export of the service state for the CC0 snapshot: ${o.parts} part files, ${o.sources} sources, ${o.events.length} audit events.`,
    o.added ? `Adds journal events #${o.baseSeq + 1} to #${last.seq} to the ${o.target} branch's log (#${o.baseSeq}).` : `No journal events after the ${o.target} branch's log (#${o.baseSeq}).`,
    'Checked before commit: hash chain, signatures, npm run validate (replay of the exported events against the exported data).',
    '',
    `Snapshot-Base: ${o.baseCommit}`,
    `Snapshot-Last-Seq: ${last?.seq ?? 0}`,
    `Snapshot-Last-Hash: ${last?.hash ?? ''}`,
    ...[...byOperator.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([op, n]) => `Snapshot-Operator: ${op} (${n} event${n === 1 ? '' : 's'})`),
  ];
  return lines.join('\n') + '\n';
}

/** The PR title and body for one export. */
export function prText(r: Pick<SnapshotResult, 'target' | 'branch' | 'head' | 'base' | 'journal_events' | 'parts' | 'sources' | 'commit'>, date: string) {
  const title = `Snapshot ${date}: audit log to #${r.head.last_seq}`;
  const body = [
    `Nightly CC0 snapshot of the Datumleaf service state, from \`${r.branch}\` to \`${r.target}\`.`,
    '',
    `- Audit log: ${r.head.last_seq} events, last hash \`${r.head.last_hash}\``,
    `- Added since \`${r.target}\` (#${r.base.last_seq}, ${r.base.commit.slice(0, 12)}): ${r.journal_events} journal event${r.journal_events === 1 ? '' : 's'}`,
    `- Part files: ${r.parts}; sources: ${r.sources}`,
    `- Export commit: ${r.commit}`,
    '',
    'Checked before the commit: the hash chain, every signature, and `npm run validate` on the export (it replays the exported events against the exported data). CI runs the same checks on this PR.',
    '',
    'The owner merges this PR. The snapshot job never merges it and never pushes to `main` or `snapshot`. A newer export PR includes everything in an older one, so an older open one can be closed.',
    '',
    'No `snapshot_marker` is appended: signing service events is on hold until a service key is enrolled.',
  ].join('\n');
  return { title, body };
}

/**
 * Export, check, commit, and (with `publish`) push the working branch and open or update its PR. Running it again on
 * the same day with the same state changes nothing: no commit, no push, the PR left as it is.
 */
export async function runSnapshot(o: SnapshotOptions): Promise<SnapshotResult> {
  const target = o.target ?? SNAPSHOT_BRANCH;
  const bad = targetProblem(target);
  if (bad) throw new SnapshotError('target', [bad]);
  const branch = exportBranch(o.date);
  if (!EXPORT_BRANCH.test(branch) || PROTECTED_BRANCHES.includes(branch) || branch === target) throw new SnapshotError('target', [`refusing working branch ${branch}`]);
  if (o.publish && !o.pr) throw new SnapshotError('options', ['publish needs a pull request client']);
  const repo = path.resolve(o.repo);
  if (tryGit(repo, ['rev-parse', '--is-inside-work-tree'])?.trim() !== 'true') throw new SnapshotError('options', [`${repo} is not a git checkout`]);
  const remote = o.remote ?? 'origin';
  const hasRemote = tryGit(repo, ['remote', 'get-url', remote]) !== undefined;
  if (o.publish && !hasRemote) throw new SnapshotError('options', [`publish needs the remote "${remote}"`]);

  // 1. The target branch and the working branch, fresh from the remote.
  if (hasRemote && (o.fetch ?? true)) {
    try {
      git(repo, ['fetch', '--quiet', '--no-tags', remote, `+refs/heads/${target}:refs/remotes/${remote}/${target}`]);
    } catch (e) {
      throw new SnapshotError('target', [`could not fetch the "${target}" branch from ${remote}: it may not exist yet (the owner creates it once, from main)`, gitError('fetch', e).problems[0]]);
    }
    if (tryGit(repo, ['ls-remote', '--exit-code', '--heads', remote, branch]) !== undefined) {
      try {
        git(repo, ['fetch', '--quiet', '--no-tags', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`]);
      } catch (e) {
        throw gitError(`fetch ${branch}`, e);
      }
    }
  }
  const ref = (b: string) => {
    const r = hasRemote ? `refs/remotes/${remote}/${b}` : `refs/heads/${b}`;
    return tryGit(repo, ['rev-parse', '--verify', '--quiet', `${r}^{commit}`])?.trim() ? r : undefined;
  };
  const targetRef = ref(target);
  if (!targetRef) throw new SnapshotError('target', [`there is no "${target}" branch${hasRemote ? ` on ${remote}` : ''}; the owner creates it once, from main`]);
  const baseCommit = git(repo, ['rev-parse', targetRef]).trim();

  // 2. The exported log: the target's log plus the journal, both checked.
  const warnings: string[] = [];
  const baseText = tryGit(repo, ['show', `${baseCommit}:${AUDIT_REL}`]) ?? '';
  const base = parseAudit(baseText);
  const baseProblems = [...base.errors, ...verifyChain(base.events)];
  if (baseProblems.length) throw new SnapshotError('base', baseProblems.map((m) => `${target} ${AUDIT_REL}: ${m}`));
  const { events, added } = await exportedLog(base.events, o.journalFile, o.registry, warnings);

  // 3. The store's state, which must hold exactly that log.
  const health = await o.store.health();
  if (!health.readable) throw new SnapshotError('store', [health.reason ?? 'the store cannot be read']);
  const data = await o.store.snapshot();
  const storeProblems = [
    ...data.loadErrors.map((l) => `${l.file}: ${l.message}`),
    ...checkFiles(data.parts, 'parts'),
    ...checkFiles(data.sources, 'sources'),
    ...logDifferences(data.events, events),
  ];
  if (storeProblems.length) throw new SnapshotError('store', storeProblems);

  // 4. Write the export in a temporary worktree on the working branch, check it, commit it.
  const remoteOrLocal = ref(branch);
  const localOnly = remoteOrLocal ? undefined : tryGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])?.trim();
  const start = remoteOrLocal ?? (localOnly ? `refs/heads/${branch}` : baseCommit);
  const existed = Boolean(remoteOrLocal || localOnly);
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'datumleaf-snapshot-'));
  const wt = path.join(tmp, 'export');
  try {
    git(repo, ['worktree', 'add', '--quiet', '-B', branch, wt, start]);
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw gitError(`worktree for ${branch}`, e);
  }
  let commit: string;
  let committed = false;
  try {
    writeExport(wt, data, events);
    git(wt, ['add', '-A', '--', 'data']);
    const errors = verifyExport(wt, data, events);
    if (errors.length) throw new SnapshotError('verify', errors);
    const staged = tryGit(wt, ['diff', '--cached', '--quiet']) === undefined;
    if (staged) {
      const author = o.author ?? { name: 'Datumleaf snapshot', email: 'snapshot@datumleaf.invalid' };
      const msg = commitMessage({ date: o.date, target, baseCommit, baseSeq: base.events.length ? base.events[base.events.length - 1].seq : 0, events, added, parts: data.parts.length, sources: data.sources.length });
      try {
        git(wt, ['-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`, 'commit', '--quiet', '-F', '-'], msg);
      } catch (e) {
        throw gitError('commit', e);
      }
      committed = true;
    }
    commit = git(wt, ['rev-parse', 'HEAD']).trim();
  } catch (e) {
    tryGit(repo, ['worktree', 'remove', '--force', wt]);
    rmSync(tmp, { recursive: true, force: true });
    if (!existed) tryGit(repo, ['branch', '-D', branch]);
    throw e;
  }
  tryGit(repo, ['worktree', 'remove', '--force', wt]);
  rmSync(tmp, { recursive: true, force: true });
  tryGit(repo, ['worktree', 'prune']);

  const differs = tryGit(repo, ['diff', '--quiet', baseCommit, commit, '--', 'data']) === undefined;
  const last = events[events.length - 1];
  const result: SnapshotResult = {
    target, branch,
    base: { commit: baseCommit, last_seq: base.events.length ? base.events[base.events.length - 1].seq : 0 },
    head: { last_seq: last?.seq ?? 0, last_hash: last?.hash ?? '' },
    journal_events: added, parts: data.parts.length, sources: data.sources.length,
    commit, committed, differs, pushed: false,
    marker: {
      status: 'off',
      reason: 'signing service events is on hold until a service key is enrolled (config/operators.json service_keys); this build never signs or appends a snapshot_marker',
      payload: { snapshot_commit: commit, last_seq: last?.seq ?? 0, last_hash: last?.hash ?? '', parts: data.parts.length },
    },
    warnings,
  };

  // 5. Publish: push the working branch only (never forced), then open or update its PR to the target.
  if (o.publish) {
    if (!differs) {
      warnings.push(`the export equals the ${target} branch; nothing to propose, nothing pushed`);
      return result;
    }
    const remoteTip = ref(branch) ? git(repo, ['rev-parse', `refs/remotes/${remote}/${branch}`]).trim() : undefined;
    if (remoteTip !== commit) {
      if (!EXPORT_BRANCH.test(branch)) throw new SnapshotError('publish', [`refusing to push ${branch}`]);
      try {
        git(repo, ['push', '--quiet', remote, `refs/heads/${branch}:refs/heads/${branch}`]);
      } catch (e) {
        throw new SnapshotError('publish', [`push of ${branch} was refused (it is never forced)`, gitError('push', e).problems[0]]);
      }
      result.pushed = true;
    }
    const text = prText(result, o.date);
    try {
      const open = await o.pr!.findOpen(branch, target);
      if (!open) {
        const pr = await o.pr!.create({ head: branch, base: target, ...text });
        result.pr = { action: 'created', number: pr.number, url: pr.url };
      } else if (open.title !== text.title || open.body !== text.body) {
        const pr = await o.pr!.update(open.number, text);
        result.pr = { action: 'updated', number: pr.number, url: pr.url };
      } else {
        result.pr = { action: 'unchanged', number: open.number, url: open.url };
      }
    } catch (e) {
      throw new SnapshotError('publish', [`the pull request step failed: ${(e as Error).message}`]);
    }
  }
  return result;
}

/**
 * A PullRequestClient over the GitHub REST API (`fetch`, no dependency). It can list, open and edit pull requests,
 * nothing else. The token needs pull-request write access to `repo`; it is read by the caller, never logged.
 */
export function githubPullRequests(o: { repo: string; token: string; apiUrl?: string; fetch?: typeof fetch }): PullRequestClient {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(o.repo)) throw new SnapshotError('options', [`GitHub repository must be owner/name, got "${o.repo}"`]);
  const api = (o.apiUrl ?? 'https://api.github.com').replace(/\/$/, '');
  const f = o.fetch ?? fetch;
  const owner = o.repo.split('/')[0];
  const call = async (method: string, p: string, body?: unknown) => {
    const res = await f(`${api}/repos/${o.repo}${p}`, {
      method,
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${o.token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'datumleaf-snapshot', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`GitHub ${method} ${p.split('?')[0]}: HTTP ${res.status}`);
    return res.json() as Promise<any>;
  };
  const pr = (x: any): SnapshotPullRequest => ({ number: x.number, url: x.html_url, title: x.title ?? '', body: x.body ?? '' });
  return {
    async findOpen(head, base) {
      const list = await call('GET', `/pulls?state=open&head=${encodeURIComponent(`${owner}:${head}`)}&base=${encodeURIComponent(base)}&per_page=10`);
      return Array.isArray(list) && list.length ? pr(list[0]) : undefined;
    },
    async create(x) {
      return pr(await call('POST', '/pulls', { head: x.head, base: x.base, title: x.title, body: x.body, maintainer_can_modify: false }));
    },
    async update(number, x) {
      return pr(await call('PATCH', `/pulls/${number}`, { title: x.title, body: x.body }));
    },
  };
}

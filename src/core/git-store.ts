import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AUDIT_PATH, eventHash, readAudit } from './history.js';
import { loadData, type LoadedFile, type StoreData } from './store.js';
import {
  headOf, indexEntry, partOfEvent,
  type StoreAppendResult, type StoreCatalog, type StoreHead, type StoreHealth, type StorePort, type StoreWrite,
} from './store-port.js';
import type { HistoryEvent, PartFile } from './types.js';

/** Branches a write is never committed to. */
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

const AUDIT_REL = AUDIT_PATH.split(path.sep).join('/');
const DATA_FILE = /^data\/(parts|sources)\/[A-Za-z0-9._/-]+\.json$/;

const sameHead = (a: StoreHead, b: StoreHead) => a.last_seq === b.last_seq && a.last_hash === b.last_hash;

/** Problems with the events of a write: each must continue the one before it, starting from `from`. */
function chainErrors(from: StoreHead, events: HistoryEvent[]): string[] {
  const errors: string[] = [];
  let prev = from;
  for (const e of events) {
    if (e.seq !== prev.last_seq + 1) errors.push(`event #${e.seq}: expected seq ${prev.last_seq + 1}`);
    if (e.prev_hash !== prev.last_hash) errors.push(`event #${e.seq}: prev_hash does not continue the log`);
    if (eventHash(e) !== e.hash) errors.push(`event #${e.seq}: hash does not match its content`);
    prev = { last_seq: e.seq, last_hash: e.hash };
  }
  return errors;
}

const fileErrors = (files: LoadedFile<unknown>[], kind: 'parts' | 'sources') =>
  files.filter((f) => !DATA_FILE.test(f.file) || f.file.split('/').includes('..') || !f.file.startsWith(`data/${kind}/`))
    .map((f) => `${f.file}: not a path under data/${kind}/ ending in .json`);

/**
 * The file-based store: part and source JSON under data/, the audit log in data/history/audit.jsonl, in a git working
 * tree. Every write is one commit on the current branch, refused on main and master. Nothing is ever pushed.
 */
export class GitStore implements StorePort {
  readonly kind = 'git';
  readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  async readCatalog(): Promise<StoreCatalog> {
    const d = loadData(this.root);
    return { parts: d.parts.map(indexEntry), sources: d.sources };
  }

  async readPart(partId: string): Promise<LoadedFile<PartFile> | undefined> {
    return loadData(this.root).parts.find((p) => p.data.part?.id === partId);
  }

  async readEvents(partId?: string): Promise<HistoryEvent[]> {
    const all = readAudit(this.root);
    return partId === undefined ? all : all.filter((e) => partOfEvent(e) === partId);
  }

  async head(partId?: string): Promise<StoreHead> {
    return headOf(await this.readEvents(partId));
  }

  async snapshot(): Promise<StoreData> {
    return loadData(this.root);
  }

  async health(): Promise<StoreHealth> {
    const readable = existsSync(this.root);
    const b = writableBranch(this.root);
    const head = headOf(readAudit(this.root));
    if ('error' in b) return { readable, writable: false, reason: b.error, head, detail: { root: this.root } };
    return { readable, writable: true, head, detail: { root: this.root, branch: b.branch } };
  }

  /**
   * Check, write the audit lines and files, run `verify` on what is now on disk, then commit. Any failure restores the
   * working tree. Runs without awaiting, so two writes in one process cannot interleave.
   */
  async append(w: StoreWrite): Promise<StoreAppendResult> {
    const root = this.root;
    const b = writableBranch(root);
    if ('error' in b) return { ok: false, errors: [b.error] };
    const parts = w.parts ?? [];
    const sources = w.sources ?? [];
    const bad = [...fileErrors(parts, 'parts'), ...fileErrors(sources, 'sources')];
    if (bad.length) return { ok: false, errors: bad };
    const current = headOf(readAudit(root));
    if (!sameHead(current, w.expected)) {
      return { ok: false, errors: [`the store changed since this write was planned (planned on audit #${w.expected.last_seq}, the log is at #${current.last_seq}); read again and retry`] };
    }
    const broken = chainErrors(current, w.events);
    if (broken.length) return { ok: false, errors: broken };

    const rels = [...new Set([AUDIT_REL, ...parts.map((p) => p.file), ...sources.map((s) => s.file)])];
    const abs = (rel: string) => path.join(root, rel);
    try {
      const dirty = git(root, ['status', '--porcelain', '--', ...rels]).trim();
      if (dirty) return { ok: false, errors: [`uncommitted changes in files this write would touch (${dirty.split('\n').map((l) => l.slice(3)).join(', ')}); commit or discard them first`] };
    } catch (e) {
      return { ok: false, errors: [`git status failed: ${(e as Error).message}`] };
    }
    const before = new Map(rels.map((r) => [r, existsSync(abs(r)) ? readFileSync(abs(r), 'utf8') : null] as const));
    const rollback = () => {
      for (const [rel, content] of before) {
        if (content === null) rmSync(abs(rel), { force: true });
        else writeFileSync(abs(rel), content);
      }
      try { git(root, ['reset', '-q', '--', ...rels]); } catch { /* nothing staged */ }
    };
    const put = (rel: string, data: unknown) => {
      mkdirSync(path.dirname(abs(rel)), { recursive: true });
      writeFileSync(abs(rel), JSON.stringify(data, null, 2) + '\n');
    };

    try {
      if (w.events.length) {
        mkdirSync(path.dirname(abs(AUDIT_REL)), { recursive: true });
        appendFileSync(abs(AUDIT_REL), w.events.map((e) => JSON.stringify(e) + '\n').join(''));
      }
      for (const p of parts) put(p.file, p.data);
      for (const s of sources) put(s.file, s.data);
      const errors = w.verify ? w.verify(loadData(root)) : [];
      if (errors.length) {
        rollback();
        return { ok: false, errors };
      }
      const { tool, summary, operator_id: op, run_id } = w.meta;
      const email = `${op.replace(/[^A-Za-z0-9._-]/g, '-')}@datumleaf.invalid`;
      git(root, ['add', '--', ...rels]);
      git(root, ['-c', `user.name=${op}`, '-c', `user.email=${email}`, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', `${tool}: ${summary}\n\naudit: #${w.events[0]?.seq ?? '-'}\noperator: ${op}\nrun_id: ${run_id}`, '--', ...rels], undefined,
        { GIT_AUTHOR_NAME: op, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: op, GIT_COMMITTER_EMAIL: email });
    } catch (e) {
      rollback();
      return { ok: false, errors: [`write failed and was rolled back: ${(e as Error).message}`] };
    }
    const commit = git(root, ['rev-parse', 'HEAD']).trim();
    return { ok: true, head: w.events.length ? headOf(w.events) : current, events: w.events, commit };
  }
}

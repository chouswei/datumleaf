// Nightly snapshot (#22): export, checks, the working branch and the PR step, on temp git repos. Fake data and keys only.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitStore, loadRegistry, loadStore, parseAudit, replay, validateRepo, verifyChain, versionState, currentVersion, type HistoryEvent, type PartFile } from '../src/core/index.js';
import { snapshotCli } from '../src/cli/snapshot.js';
import { Journal } from '../src/service/journal.js';
import {
  SnapshotError, exportBranch, githubPullRequests, runSnapshot, targetProblem,
  type PullRequestClient, type SnapshotOptions, type SnapshotPullRequest,
} from '../src/service/snapshot.js';
import { bob, carol, checkArgs, connect, makeStore, sh } from './fixtures/store.js';

const DATE = '2026-12-15';
const BRANCH = 'snapshot-export-2026-12-15';
const tmp = (p: string) => mkdtempSync(path.join(os.tmpdir(), p));

/** An in-memory PR service that records every call. It has no merge, like the real client. */
function fakePrs() {
  const prs: (SnapshotPullRequest & { head: string; base: string })[] = [];
  const calls: string[] = [];
  const client: PullRequestClient = {
    async findOpen(head, base) {
      calls.push(`find ${head}->${base}`);
      return prs.find((p) => p.head === head && p.base === base);
    },
    async create(x) {
      calls.push(`create ${x.head}->${x.base}`);
      const pr = { ...x, number: prs.length + 1, url: `https://example.invalid/pr/${prs.length + 1}` };
      prs.push(pr);
      return pr;
    },
    async update(n, x) {
      calls.push(`update #${n}`);
      const pr = prs.find((p) => p.number === n)!;
      Object.assign(pr, x);
      return pr;
    },
  };
  return { client, prs, calls };
}

interface World {
  /** the service's data checkout (GitStore), on branch `work` */
  svc: string;
  /** the bare "GitHub" repository */
  origin: string;
  /** the snapshot job's clone */
  repo: string;
  journal: string;
  close: () => Promise<unknown>;
  call: (name: string, args: Record<string, unknown>) => Promise<any>;
}
const worlds: World[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

const refs = (bare: string) => sh(bare, 'for-each-ref', '--format=%(refname) %(objectname)').trim().split('\n').sort();
const svcEvents = (svc: string): HistoryEvent[] => parseAudit(readFileSync(path.join(svc, 'data/history/audit.jsonl'), 'utf8')).events;

/**
 * The fixture store (3 events) is committed and pushed as `main` and `snapshot`; then two hosted writes (checks by bob
 * and carol) land in the service's store and in the journal, which continues the snapshot branch's log.
 */
async function world(writes = 2): Promise<World> {
  const svc = makeStore('work');
  sh(svc, 'branch', 'snapshot');
  sh(svc, 'branch', 'main');
  const origin = path.join(tmp('dl-snap-origin-'), 'origin.git');
  execFileSync('git', ['clone', '--quiet', '--bare', svc, origin]);
  const repo = path.join(tmp('dl-snap-repo-'), 'repo');
  execFileSync('git', ['clone', '--quiet', '--branch', 'main', origin, repo]);
  const s = await connect(svc);
  const w: World = { svc, origin, repo, journal: path.join(tmp('dl-snap-journal-'), 'journal.jsonl'), close: s.close, call: s.call };
  worlds.push(w);
  for (const who of [bob, carol].slice(0, writes)) expect((await w.call('check_record', checkArgs(who))).ok).toBe(true);
  await syncJournal(w);
  return w;
}

/** Append to the journal every store event it does not hold yet (as the hosted service does on each write). */
async function syncJournal(w: World) {
  const all = svcEvents(w.svc);
  const j = await Journal.open(w.journal, { registry: loadRegistry(w.svc), base: { seq: all[2].seq, hash: all[2].hash, ts: all[2].ts } });
  for (const e of all.filter((x) => x.seq > j.head().last_seq)) await j.append(e);
  await j.close();
}

const opts = (w: World, over: Partial<SnapshotOptions> = {}): SnapshotOptions => ({
  store: new GitStore(w.svc), repo: w.repo, journalFile: w.journal, registry: loadRegistry(w.svc), date: DATE, ...over,
});

async function refusal(p: Promise<unknown>): Promise<SnapshotError> {
  const e = await p.then(() => undefined, (x) => x);
  expect(e).toBeInstanceOf(SnapshotError);
  return e as SnapshotError;
}

/** Check out a branch of the bare repository into a fresh directory. */
function checkout(bare: string, branch: string): string {
  const dir = path.join(tmp('dl-snap-check-'), 'c');
  execFileSync('git', ['clone', '--quiet', '--branch', branch, bare, dir]);
  return dir;
}

describe('snapshot export', () => {
  it('exports the replayed state to snapshot-export-<date>, checks it and opens one PR to snapshot', async () => {
    const w = await world();
    const before = refs(w.origin);
    const prs = fakePrs();
    const r = await runSnapshot(opts(w, { publish: true, pr: prs.client }));

    expect(r).toMatchObject({ target: 'snapshot', branch: BRANCH, journal_events: 2, parts: 3, sources: 1, committed: true, differs: true, pushed: true, warnings: [] });
    expect(r.base.last_seq).toBe(3);
    expect(r.head.last_seq).toBe(5);
    expect(r.pr).toMatchObject({ action: 'created', number: 1 });
    expect(prs.prs).toHaveLength(1);
    expect(prs.prs[0]).toMatchObject({ head: BRANCH, base: 'snapshot', title: 'Snapshot 2026-12-15: audit log to #5' });

    // Only the working branch was added on the remote; main and snapshot are untouched.
    const after = refs(w.origin);
    expect(after.filter((l) => !l.startsWith(`refs/heads/${BRANCH} `))).toEqual(before);
    expect(after.find((l) => l.startsWith(`refs/heads/${BRANCH} `))).toBe(`refs/heads/${BRANCH} ${r.commit}`);

    // The export equals the store, and the store equals the replay of the exported events.
    const out = checkout(w.origin, BRANCH);
    const exported = loadStore(out);
    expect(exported.events).toEqual(svcEvents(w.svc));
    expect(verifyChain(exported.events)).toEqual([]);
    for (const f of exported.parts) expect(f.data).toEqual(JSON.parse(readFileSync(path.join(w.svc, f.file), 'utf8')));
    const R = replay(exported.events, { units: exported.units, policy: exported.policy, trust: exported.trust, registry: exported.registry, sources: exported.sources.map((s) => s.data) });
    const records = exported.parts.flatMap((f) => (f.data as PartFile).records);
    for (const rec of records) expect(rec.state).toBe(versionState(currentVersion(R, rec.spec_id)!));
    expect(records.some((rec) => rec.state === 'checked')).toBe(true); // the journal's two checks moved REC0 on
    expect(validateRepo(out).filter((i) => i.severity === 'error')).toEqual([]);

    // The commit carries the attribution trailers; the marker is prepared and reported, never appended.
    const msg = sh(out, 'log', '-1', '--format=%B');
    expect(msg).toMatch(/Snapshot-Last-Seq: 5/);
    expect(msg).toMatch(/Snapshot-Operator: bob \(1 event\)/);
    expect(msg).toMatch(/Snapshot-Operator: carol \(1 event\)/);
    expect(r.marker).toMatchObject({ status: 'off', payload: { snapshot_commit: r.commit, last_seq: 5, last_hash: r.head.last_hash, parts: 3 } });
    expect(exported.events.some((e) => e.type === 'snapshot_marker')).toBe(false);
    // The job's own checkout was left as it was.
    expect(sh(w.repo, 'status', '--porcelain').trim()).toBe('');
    expect(sh(w.repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main');
  });

  it('is idempotent: a second run on the same day commits, pushes and opens nothing', async () => {
    const w = await world();
    const prs = fakePrs();
    const first = await runSnapshot(opts(w, { publish: true, pr: prs.client }));
    const refsAfterFirst = refs(w.origin);
    const second = await runSnapshot(opts(w, { publish: true, pr: prs.client }));
    expect(second).toMatchObject({ commit: first.commit, committed: false, pushed: false, pr: { action: 'unchanged', number: 1 } });
    expect(refs(w.origin)).toEqual(refsAfterFirst);
    expect(prs.prs).toHaveLength(1);
    expect(prs.calls.filter((c) => c.startsWith('create'))).toHaveLength(1);
    expect(prs.calls.some((c) => c.startsWith('update'))).toBe(false);
  });

  it('adds a later write of the same day as a new commit on the same branch and updates the PR', async () => {
    const w = await world(1);
    const prs = fakePrs();
    const first = await runSnapshot(opts(w, { publish: true, pr: prs.client }));
    expect(first.head.last_seq).toBe(4);
    expect((await w.call('check_record', checkArgs(carol))).ok).toBe(true);
    await syncJournal(w);
    const second = await runSnapshot(opts(w, { publish: true, pr: prs.client }));
    expect(second).toMatchObject({ committed: true, pushed: true, pr: { action: 'updated', number: 1 }, head: { last_seq: 5 } });
    // fast-forward only: the first commit is the parent of the second
    expect(sh(w.origin, 'rev-parse', `${second.commit}^`).trim()).toBe(first.commit);
    expect(prs.prs).toHaveLength(1);
    expect(prs.prs[0].title).toBe('Snapshot 2026-12-15: audit log to #5');
  });

  it('never forces the push: a remote working branch the export does not descend from is refused and left as it is (#43)', async () => {
    const w = await world(1);
    const prs = fakePrs();
    const first = await runSnapshot(opts(w, { publish: true, pr: prs.client }));
    expect(first).toMatchObject({ pushed: true, head: { last_seq: 4 } });

    // Someone else moves the remote working branch to a commit that does not descend from the job's export.
    const other = checkout(w.origin, 'snapshot');
    writeFileSync(path.join(other, 'NOTE.md'), 'A commit the snapshot job has not seen.\n');
    sh(other, 'add', 'NOTE.md');
    sh(other, '-c', 'user.name=someone', '-c', 'user.email=someone@example.invalid', 'commit', '-q', '-m', 'not from the job');
    const theirs = sh(other, 'rev-parse', 'HEAD').trim();
    sh(other, 'push', '--quiet', 'origin', 'HEAD:refs/heads/someone-else');
    sh(w.origin, 'update-ref', `refs/heads/${BRANCH}`, theirs, first.commit);
    sh(w.origin, 'branch', '-D', 'someone-else');
    expect(() => sh(w.origin, 'merge-base', '--is-ancestor', first.commit, theirs)).toThrow(); // not a fast-forward
    const before = refs(w.origin);
    const callsBefore = prs.calls.length;

    // A later write; the job's copy of the remote is stale (fetch: false stands in for a push that lands between the
    // job's fetch and its push), so it builds on its own first export and its push is not a fast-forward.
    expect((await w.call('check_record', checkArgs(carol))).ok).toBe(true);
    await syncJournal(w);
    const e = await refusal(runSnapshot(opts(w, { publish: true, pr: prs.client, fetch: false })));
    expect(e.code).toBe('publish');
    expect(e.problems[0]).toMatch(/was refused \(it is never forced\)/);

    // The remote is unchanged: the other commit is still the branch's tip, and no PR was opened or edited.
    expect(refs(w.origin)).toEqual(before);
    expect(sh(w.origin, 'rev-parse', `refs/heads/${BRANCH}`).trim()).toBe(theirs);
    expect(prs.calls.length).toBe(callsBefore);

    // With a fresh fetch the job builds on the other commit instead of replacing it.
    const again = await runSnapshot(opts(w, { publish: true, pr: prs.client }));
    expect(again).toMatchObject({ committed: true, pushed: true, head: { last_seq: 5 } });
    expect(sh(w.origin, 'rev-parse', `${again.commit}^`).trim()).toBe(theirs);
    expect(sh(w.origin, 'show', `${again.commit}:NOTE.md`)).toBe('A commit the snapshot job has not seen.\n');
  });

  it('leaves a torn last journal line out of the export and reports it', async () => {
    const w = await world();
    const whole = readFileSync(w.journal, 'utf8');
    const partial = '{"seq":6,"ts":"2026-12-15T09:00:00.000Z","type":"che'; // a crash in the middle of a third append
    writeFileSync(w.journal, whole + partial);
    const offset = Buffer.byteLength(whole);
    const bytes = Buffer.byteLength(partial);

    const r = await runSnapshot(opts(w, { publish: true, pr: fakePrs().client }));
    expect(r).toMatchObject({ journal_events: 2, head: { last_seq: 5 }, committed: true, pushed: true });
    expect(r.warnings).toEqual([`the journal ends in a torn line (${bytes} bytes at offset ${offset}); it was never acknowledged and is not exported`]);
    const out = checkout(w.origin, BRANCH);
    expect(loadStore(out).events).toEqual(svcEvents(w.svc));
    expect(readFileSync(path.join(out, 'data/history/audit.jsonl'), 'utf8')).not.toContain('"seq":6');
    // The job only reads the journal; repairing the torn line is the service's step.
    expect(readFileSync(w.journal, 'utf8')).toBe(whole + partial);
  });

  it('refuses main and master as the target and changes nothing', async () => {
    const w = await world();
    const before = refs(w.origin);
    const branches = sh(w.repo, 'branch', '--list').trim();
    for (const target of ['main', 'master']) {
      const e = await refusal(runSnapshot(opts(w, { target, publish: true, pr: fakePrs().client })));
      expect(e.code).toBe('target');
      expect(e.problems[0]).toMatch(/never targets/);
    }
    expect(refs(w.origin)).toEqual(before);
    expect(sh(w.repo, 'branch', '--list').trim()).toBe(branches);
    expect(targetProblem('snapshot')).toBeUndefined();
    expect(targetProblem(BRANCH)).toMatch(/working branch/);
    expect(() => exportBranch('2026-13-40')).toThrow(SnapshotError);
  });

  it('refuses when the snapshot branch does not exist yet', async () => {
    const w = await world();
    sh(w.origin, 'branch', '-D', 'snapshot');
    const e = await refusal(runSnapshot(opts(w)));
    expect(e.code).toBe('target');
    expect(e.problems.join(' ')).toMatch(/creates it once/);
  });

  it('refuses when the store and the journal disagree, and leaves no branch behind', async () => {
    const w = await world();
    // The journal lost its last event: the store holds an event the export cannot account for.
    const lines = readFileSync(w.journal, 'utf8').split('\n').filter(Boolean);
    writeFileSync(w.journal, lines.slice(0, -1).join('\n') + '\n');
    const e = await refusal(runSnapshot(opts(w, { publish: true, pr: fakePrs().client })));
    expect(e.code).toBe('store');
    expect(e.problems[0]).toMatch(/events #5 to #5 that are in neither/);
    expect(sh(w.repo, 'branch', '--list', BRANCH).trim()).toBe('');
    expect(refs(w.origin).some((l) => l.includes(BRANCH))).toBe(false);
  });

  it('refuses a journal whose signature does not verify', async () => {
    const w = await world();
    const lines = readFileSync(w.journal, 'utf8').split('\n').filter(Boolean);
    const e5 = JSON.parse(lines[1]);
    e5.signature = Buffer.alloc(64).toString('base64');
    writeFileSync(w.journal, [lines[0], JSON.stringify(e5)].join('\n') + '\n');
    const e = await refusal(runSnapshot(opts(w)));
    expect(e.code).toBe('journal');
  });

  it('refuses an export that fails validation (stored state differs from the replay) and commits nothing', async () => {
    const w = await world();
    const file = path.join(w.svc, 'data/parts/ex/ex1100.json');
    const part = JSON.parse(readFileSync(file, 'utf8'));
    part.records[0].state = 'verified';
    writeFileSync(file, JSON.stringify(part, null, 2) + '\n');
    const e = await refusal(runSnapshot(opts(w)));
    expect(e.code).toBe('verify');
    expect(e.problems.join('\n')).toMatch(/stored state "verified" differs from replayed state/);
    expect(sh(w.repo, 'branch', '--list', BRANCH).trim()).toBe('');
    expect(sh(w.repo, 'worktree', 'list').trim().split('\n')).toHaveLength(1);
  });

  it('without publish commits on a local branch only; nothing leaves the machine', async () => {
    const w = await world();
    const before = refs(w.origin);
    const r = await runSnapshot(opts(w));
    expect(r).toMatchObject({ committed: true, pushed: false });
    expect(r.pr).toBeUndefined();
    expect(refs(w.origin)).toEqual(before);
    expect(sh(w.repo, 'rev-parse', BRANCH).trim()).toBe(r.commit);
    // A later run with publish pushes that same commit.
    const prs = fakePrs();
    const p = await runSnapshot(opts(w, { publish: true, pr: prs.client }));
    expect(p).toMatchObject({ commit: r.commit, committed: false, pushed: true, pr: { action: 'created' } });
  });

  it('proposes nothing when the store equals the snapshot branch', async () => {
    const w = await world(0);
    const prs = fakePrs();
    const r = await runSnapshot(opts(w, { publish: true, pr: prs.client }));
    expect(r).toMatchObject({ journal_events: 0, committed: false, differs: false, pushed: false });
    expect(prs.calls).toEqual([]);
    expect(r.warnings.join(' ')).toMatch(/nothing to propose/);
  });
});

describe('snapshot CLI', () => {
  it('refuses main and needs --data and --repo; without --publish it never needs a token', async () => {
    const w = await world();
    const err: string[] = [];
    const log: string[] = [];
    const origErr = console.error;
    const origLog = console.log;
    console.error = (m: string) => err.push(m);
    console.log = (m: string) => log.push(m);
    try {
      expect(await snapshotCli(['--data', w.svc])).toBe(2);
      expect(await snapshotCli(['--data', w.svc, '--repo', w.repo, '--journal', w.journal, '--target', 'main'])).toBe(1);
      expect(err.join('\n')).toMatch(/refused \(target\)/);
      expect(await snapshotCli(['--data', w.svc, '--repo', w.repo, '--publish'], {})).toBe(2);
      expect(await snapshotCli(['--data', w.svc, '--repo', w.repo, '--journal', w.journal, '--date', DATE], {})).toBe(0);
      expect(JSON.parse(log.join('\n'))).toMatchObject({ branch: BRANCH, pushed: false, marker: { status: 'off' } });
    } finally {
      console.error = origErr;
      console.log = origLog;
    }
  });
});

describe('GitHub pull request client', () => {
  it('lists, opens and edits pull requests on the one repository, and has no merge', async () => {
    const seen: { url: string; method: string; body?: any; auth?: string }[] = [];
    const reply = (x: unknown) => new Response(JSON.stringify(x), { status: 200, headers: { 'Content-Type': 'application/json' } });
    const fakeFetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, method: init.method!, body: init.body ? JSON.parse(String(init.body)) : undefined, auth: (init.headers as Record<string, string>).Authorization });
      if (init.method === 'GET') return reply([]);
      return reply({ number: 7, html_url: 'https://example.invalid/pull/7', title: 'T', body: 'B' });
    }) as unknown as typeof fetch;
    const c = githubPullRequests({ repo: 'example/data', token: 'tok', fetch: fakeFetch });
    expect(await c.findOpen(BRANCH, 'snapshot')).toBeUndefined();
    expect(await c.create({ head: BRANCH, base: 'snapshot', title: 'T', body: 'B' })).toEqual({ number: 7, url: 'https://example.invalid/pull/7', title: 'T', body: 'B' });
    await c.update(7, { title: 'T2', body: 'B2' });
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      `GET https://api.github.com/repos/example/data/pulls?state=open&head=example%3A${BRANCH}&base=snapshot&per_page=10`,
      'POST https://api.github.com/repos/example/data/pulls',
      'PATCH https://api.github.com/repos/example/data/pulls/7',
    ]);
    expect(seen[1].body).toMatchObject({ head: BRANCH, base: 'snapshot' });
    expect(seen.every((s) => s.auth === 'Bearer tok')).toBe(true);
    expect(Object.keys(c).sort()).toEqual(['create', 'findOpen', 'update']);
    expect(() => githubPullRequests({ repo: 'not a repo', token: 't' })).toThrow(SnapshotError);
  });
});

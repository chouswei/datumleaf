import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { GitStore } from '../core/git-store.js';
import { loadRegistry } from '../core/store.js';
import { defaultJournalFile } from '../service/journal.js';
import { SNAPSHOT_BRANCH, SnapshotError, githubPullRequests, runSnapshot, snapshotDate } from '../service/snapshot.js';

const USAGE = `usage: npm run snapshot -- --data <dir> --repo <dir> [options]

Export the current state (part files, sources, the ${SNAPSHOT_BRANCH} branch's audit log plus the journal), check it
(hash chain, signatures, npm run validate) and commit it on the branch snapshot-export-<date>, cut from ${SNAPSHOT_BRANCH}.
Without --publish nothing leaves this machine. See docs/SNAPSHOT.md.

  --data <dir>         the service's data store (a git data checkout; GitStore)
  --repo <dir>         a git clone of the repository with the ${SNAPSHOT_BRANCH} branch (its checkout is not touched)
  --journal <file>     the write journal (default DATUMLEAF_JOURNAL_FILE or ~/.local/state/datumleaf/journal.jsonl)
  --no-journal         export without a journal (the store must equal the ${SNAPSHOT_BRANCH} branch)
  --date <YYYY-MM-DD>  the snapshot day (default: today in UTC)
  --target <branch>    default ${SNAPSHOT_BRANCH}; main and master are refused
  --remote <name>      default origin
  --no-fetch           use the branches already fetched
  --publish            push snapshot-export-<date> (never forced) and open or update its PR to the target;
                       needs --github-repo <owner/name> and DATUMLEAF_GITHUB_TOKEN
  --github-repo <o/n>  the GitHub repository for the PR step`;

export async function snapshotCli(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let a;
  try {
    a = parseArgs({
      args: argv,
      options: {
        data: { type: 'string' }, repo: { type: 'string' }, journal: { type: 'string' }, 'no-journal': { type: 'boolean' },
        date: { type: 'string' }, target: { type: 'string' }, remote: { type: 'string' }, 'no-fetch': { type: 'boolean' },
        publish: { type: 'boolean' }, 'github-repo': { type: 'string' }, help: { type: 'boolean', short: 'h' },
      },
    }).values;
  } catch (e) {
    console.error(`snapshot: ${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  if (a.help) {
    console.log(USAGE);
    return 0;
  }
  if (!a.data || !a.repo) {
    console.error(`snapshot: --data and --repo are required\n${USAGE}`);
    return 2;
  }
  if (a.journal && a['no-journal']) {
    console.error('snapshot: give --journal or --no-journal, not both');
    return 2;
  }
  let pr;
  if (a.publish) {
    const token = env.DATUMLEAF_GITHUB_TOKEN?.trim();
    if (!a['github-repo'] || !token) {
      console.error('snapshot: --publish needs --github-repo <owner/name> and DATUMLEAF_GITHUB_TOKEN');
      return 2;
    }
    pr = githubPullRequests({ repo: a['github-repo'], token });
  }
  const data = path.resolve(a.data);
  try {
    const r = await runSnapshot({
      store: new GitStore(data),
      repo: a.repo,
      journalFile: a['no-journal'] ? null : path.resolve(a.journal ?? defaultJournalFile(env)),
      registry: loadRegistry(data),
      date: a.date ?? snapshotDate(),
      target: a.target,
      remote: a.remote,
      fetch: !a['no-fetch'],
      publish: Boolean(a.publish),
      pr,
    });
    console.log(JSON.stringify(r, null, 2));
    return 0;
  } catch (e) {
    if (e instanceof SnapshotError) {
      console.error(`snapshot refused (${e.code}):`);
      for (const p of e.problems) console.error(`  ${p}`);
      return 1;
    }
    throw e;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(await snapshotCli(process.argv.slice(2)));

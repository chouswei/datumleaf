# Nightly CC0 snapshot (issue #22)

Git is the published copy and the rebuild source (`docs/BACKEND-MEMNET.md` sections 1 and 7). Once a day the service exports its state to a working branch and proposes it to the `snapshot` branch by pull request. It never lands on `main`, and the owner merges.

## What one run does

`npm run snapshot -- --data <dir> --repo <dir> [--journal <file>] [--date YYYY-MM-DD] [--publish --github-repo <owner/name>]` (code: `src/service/snapshot.ts`, CLI: `src/cli/snapshot.ts`).

1. Fetch `snapshot` (and today's working branch, if it exists) from `origin` into `--repo`, a clone the job owns. Its own checkout is never touched: the export is built in a temporary `git worktree`.
2. The exported audit log is the `snapshot` branch's `data/history/audit.jsonl` plus the journal events after its last seq. Both are checked: the base log's hash chain, and the journal's lines, chain, signatures and link to the base (`readJournal`). A torn last journal line was never acknowledged; it is left out and reported as a warning.
3. Part and source files come from the store (`StorePort.snapshot()`; today `GitStore` on `--data`, later the MemNet store). The store's log must equal the exported log exactly, or the run is refused: an event the journal lacks, or one the store lacks, is a fault to investigate, not something to paper over.
4. On branch `snapshot-export-<date>` (cut from `snapshot`, or the existing branch of that day): replace `data/parts/` and `data/sources/`, write the log, then check the export: it parses, the hash chain holds, every event verifies against the export's own `config/operators.json`, the written files equal the store's, and `validateRepo` (what `npm run validate` runs) passes. That validation replays the exported events against the exported data: every stored version, state, overlay and record content must equal the replay. Any failure: nothing is committed, and a branch created by this run is deleted.
5. Commit, with trailers `Snapshot-Base`, `Snapshot-Last-Seq`, `Snapshot-Last-Hash` and one `Snapshot-Operator: <id> (<n> events)` line per operator whose journal events are new in this export. When the branch already holds exactly this export, no commit is made.
6. Only with `--publish`: push `snapshot-export-<date>` to `origin` (that one ref, never forced), then open a PR from it to `snapshot`, or update the title and body of the one already open. If the export equals `snapshot`, nothing is pushed and no PR is opened.

Running it twice on one day with the same state changes nothing: no commit, no push, the PR left as it is. A later write on the same day becomes a new commit on the same branch (a fast-forward), and the PR is updated. A newer export PR contains everything in an older one, so an older open one can be closed.

## What it never does

- Target `main` or `master` (refused), push to `main`, `master` or `snapshot`, force-push, or merge. The PR client has no merge or close.
- Sign or append a `snapshot_marker`. Signing service events is on hold until a service key is enrolled in `config/operators.json` `service_keys`. The run reports the marker it would write (`marker.status: "off"` with its payload) and nothing more. When the hold is lifted, appending the marker to the journal, signed with the service key, is a separate change.
- Create the `snapshot` branch. The owner creates it once, from `main`; until then the run is refused with that message.

## CI

`.github/workflows/ci.yml` runs on every pull request, whatever its base, so the snapshot PR gets typecheck, tests, `npm run validate` (the replay of the exported events against the exported data) and the build. It also runs on pushes to `snapshot`, that is when the owner merges.

## Scheduling (Devicor, on the owner's yes)

Nothing here is scheduled or switched on. Scheduling on the droplet and the credentials are deployment work. Notes for it:

- Run once a day, after the quietest hour, as the service user, on the droplet that holds the journal. The date is the UTC day by default (`--date` to choose another).
- `--publish` needs `DATUMLEAF_GITHUB_TOKEN`: a fine-grained token for this repository only, with contents write (to push the working branch) and pull requests write. Branch protection on `main` and `snapshot` should refuse direct pushes from it, so a mistake cannot land there.
- The job's clone (`--repo`) is separate from the service's checkout, and the command never writes to the service's data.
- A systemd timer or cron line calls the command and keeps its JSON output; exit code 1 means a refusal, with the reasons on stderr, and should alert someone.

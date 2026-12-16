# Storage: a hybrid of SQLite and MemNet (design note)

Status: **design proposal, nothing built**. Written 2026-12-16 from the owner's decisions of that day: (1) storage is a hybrid of MemNet and SQLite (t35u); (2) the catalogue goes in SQLite too (t36u); (3) hard requirement: design for millions of parts (t37u). It changes the storage design in \`docs/BACKEND-MEMNET.md\` (merged in PR #6) and the plan in issues #18, #19 and #20. It builds nothing, deploys nothing and edits no model.

Labels: **[read]** = read in a cited file or in the code at main f03aa81. **[measured]** = measured on this box for this note (section 6). **[estimate]** = computed from measured values under stated assumptions. **[guess]** = judgement, not measured.

## 1. What changes

This **reverses the decision "MemNet is the engine, one session per part"** (owner t14u, 2026-12-13; \`docs/BACKEND-MEMNET.md\` section 1). The new split:

1. **SQLite, on the droplet beside the API, is the authority.** It holds the records, the revisions, the audit log (the journal) and the catalogue.
2. **The API stays the only writer.** It writes to SQLite only. Each write is one SQLite transaction.
3. **MemNet, on a Pi over Tailscale, becomes a working graph and cache.** It holds only the hot working set, loads a part from SQLite on demand and may evict any part at any time. It is never the source of truth and never on the write path.
4. **Git stays the published CC0 copy** and becomes the last-resort rebuild source, not the normal one.

\`docs/BACKEND-MEMNET.md\` stays as the record of the earlier design and its measurements. Where the two differ, this note is the proposal.

## 2. Why (facts from the earlier work)

- Atelier runs on SQLite in production, with MemNet as its design target only (\`docs/BACKEND-MEMNET.md\` section 2). [read]
- One MemNet session per part costs about 1 MB of RAM per part, so about 1 GB per 1,000 parts (\`docs/BACKEND-MEMNET.md\` sections 7 and 9, extrapolated from 16 sessions). At a million parts that shape cannot hold every part. [read]
- MemNet sessions expire after a sliding TTL of 60 minutes by default, at most 24 hours, and the default cap is 5,000 rows per session (\`docs/BACKEND-MEMNET.md\` sections 2 and 8). [read]
- MemNet has no transaction across sessions. In \`MemnetStore\` a part batch that fails after the catalog batch leaves that part behind, and writes stop until it is rebuilt (\`src/memnet/store.ts\`, header comment). [read]
- Loading 8 parts took 9.7 to 12.5 s through the CLI (\`docs/BACKEND-MEMNET.md\` section 8a). [read]

With SQLite as the authority, MemNet expiry, the row cap and the session count limit only how much of the cache is warm. They cannot lose data.

## 3. SQLite: the authority

### 3.1 What it holds

| Table (proposed) | Contents |
|---|---|
| \`parts\` | one row per part: part id, manufacturer, family, category, coverage, grades and orderables (as JSON), **\`rev\`** (the part's revision), \`last_seq\` (last global seq that touched the part). This is the catalogue's part index. |
| \`records\` | one row per record version: spec id, version, state (\`extracted\`, \`checked\`, \`verified\`), \`disputed\` (overlay flag, not a state), parameter id, grade, SI min/typ/max, unit, source id, **sha256, PDF page, table**, \`current\`, plus the full record JSON as stored today. |
| \`sources\` | one row per source document: document id, sha256, revision, attestations. Part of the catalogue. |
| \`events\` | the global audit log, one row per signed event, in seq order, with the event JSON exactly as in \`audit.jsonl\`. This is the journal. |
| \`mirror\` | for each part loaded in MemNet: the MemNet session id and the \`rev\` that MemNet holds. Replaces the session map (#16) as a durable table. |
| \`catalog_fts\` | an FTS5 index over part id, family, manufacturer and orderable MPNs, for \`resolve_part\` and catalogue search. |
| \`meta\` | schema version, global head (last seq and hash), the last seq mirrored to MemNet. |

Vocabulary, units, policy, trust and operator keys stay files in git, loaded by the service at start, as today (\`src/core/store-port.ts\`).

The SQLite driver can be Node's built-in \`node:sqlite\`. It is available on Node 22, which CI uses, and its build has FTS5. [measured: Node v22.24.0 and v24.22.3 on this box; SQLite 3.54.1] It prints an experimental warning on Node 22. Whether to use it or \`better-sqlite3\` is for the build issue.

### 3.2 Settings

- \`journal_mode = WAL\`: readers do not block the writer, and the writer does not block readers.
- \`synchronous = FULL\`: a commit is on disk before it is acknowledged, the same promise the file journal gives today by fsync (\`src/service/journal.ts\`).
- One API process, one writer connection. SQLite allows one writer at a time anyway.

### 3.3 A write

The contributor flow of #47 (PR #47) stays: **prepare, the contributor signs, submit**. The service never signs for a contributor, and service keys are refused.

1. \`prepare\`: the service plans the write and returns the event with its seq and prev_hash for the contributor to sign.
2. \`submit\`: verify the prepare, the key and the signature, as today.
3. In one transaction (\`BEGIN IMMEDIATE\`):
   - check the global head equals the head the event was prepared on; if not, return \`chain_moved\` (retryable, with a fresh prepare), as today;
   - for the part touched, \`UPDATE parts SET rev = rev + 1, last_seq = ? WHERE part_id = ? AND rev = ?\`; zero rows changed means the part moved, so refuse;
   - insert the event into \`events\`, and write the new record versions and the part row;
   - update the catalogue rows and \`catalog_fts\` if the write changes them;
   - commit. The commit is the acknowledgement.
4. After the commit, queue the part for mirroring to MemNet (section 4). A mirror failure never fails the write.

Because one transaction covers the log, the records and the catalogue, there is no window where the log and the data disagree. The file journal (\`src/service/journal.ts\`) is no longer needed as a separate truth; \`events\` holds the same signed, chained lines. Keeping the file as a second copy is an open question (section 10).

### 3.4 Concurrency: what replaces the per-part queue

#18 asked for a queue per part plus a revision check. Two facts shape this:

- The audit chain is **global**: one seq and one prev_hash, and the signature binds both (\`docs/BACKEND-MEMNET.md\` section 5). A write to any part takes the next seq. So today a submit returns \`chain_moved\` when **any** other write landed first, not only a write to the same part (\`src/service/submit.ts\`). [read]
- \`StorePort.append\` also checks the **global** head (\`src/core/store-port.ts\`). [read]

So in one process the writes are serial anyway, and a per-part queue adds nothing. The per-part \`rev\` check is still worth keeping: it lets a client say "I edited part P at rev N" and be refused only if P itself changed. At millions of parts, many writers will collide on the global chain even when they edit different parts. Whether to relax that (for example, let submit re-chain and ask for a re-sign only when the same part changed) is an open question; it changes what the signature covers in time, so it needs the owner's decision.

### 3.5 Reads and search

- \`get_specs\`, \`cite\`, \`get_history\`: from SQLite by part id, using the index on \`records(part_id, current)\` and \`events(part_id, seq)\`.
- \`resolve_part\`: \`catalog_fts\`.
- \`search_by_spec\`: the \`records\` table with an index on \`(param_id, typ_si)\` and the state filter. This replaces the in-memory read index proposed in \`docs/BACKEND-MEMNET.md\` section 4.
- MemNet answers graph-style queries over the hot set when it is up (section 4). Every answer from SQLite is authoritative.

## 4. MemNet: the working graph and cache

- \`MemnetStore\` (#48) becomes a **mirror**: it receives committed writes from SQLite and loads parts on demand. It no longer accepts writes from the service, and its catalog session is no longer needed, because the catalogue is in SQLite.
- **Load on demand**: a query that wants part P in MemNet checks \`mirror\`. If P is absent, or \`mirror.rev\` is behind \`parts.rev\`, load P from SQLite into a session (or replace its rows), then record the session id and rev.
- **Catch-up**: a background job applies committed writes with seq above the last mirrored seq, in order. After a MemNet outage it resumes from that seq, or reloads the touched parts.
- **Eviction**: MemNet may expire or evict any session. The next use reloads it from SQLite. \`mirror\` rows for vanished sessions are dropped lazily.
- **Shape**: one session per hot part can stay, or several parts can share a session. Either is safe now, because a lost session is reloaded. Which is better is for the build, measured on the Pi.
- **Version pin (#51)**: still needed before MemNet is used, but lower stakes: a MemNet fault now costs cache warmth, not data.

## 5. Rebuild and outage

| Case | Reads | Writes |
|---|---|---|
| Normal | SQLite (MemNet for graph queries over the hot set) | SQLite transaction (section 3.3) |
| Part missing from MemNet (#19) | load it from SQLite into MemNet; answer from SQLite meanwhile | unaffected |
| MemNet or tailnet down (#20) | SQLite, normal answers | SQLite, normal writes; MemNet catches up later |
| SQLite cannot be read or written, API up (#20) | degraded: the local checkout of the latest \`snapshot\` branch, marked \`degraded: true\` with \`as_of\` | refused with \`{ok: false, error_code: "store_unavailable", retryable: true}\`, nothing written, never queued |
| API or droplet down | nothing served until it returns; readers can use the public \`snapshot\` branch | nothing accepted |

Why refuse and never queue when SQLite is down: unchanged from \`docs/BACKEND-MEMNET.md\` section 7. A queued write is not yet chained or checked, and signed events carry a \`ts\` that must not decrease along the chain.

The git checkout can be behind SQLite by up to the time since the last snapshot. Degraded reads must say so (\`as_of\`).

Rebuilding SQLite itself (lost droplet disk) comes from the latest \`snapshot\` plus the off-droplet copies of the database and, if kept, the journal. The off-droplet backup is Devicor's backup plan, on the owner's yes.

## 6. Size at millions of parts

### 6.1 Measured today [measured, main f03aa81]

- 20 part files: 8 TI parts with records and 12 ADI parts with none. 260 records, all \`extracted\`. 288 audit events.
- Compact record JSON: mean 1,654 bytes (median 1,633).
- Audit event line: mean 2,217 bytes. The pretty-printed part files gzip to about 3.9 KB per TI part; \`audit.jsonl\` gzips from 638,736 to 42,210 bytes.

A test database was built with the tables and indexes of section 3.1, loading the real records, parts, sources and events, then loading copies of the 20 parts under new ids:

| Loaded | Parts | Records | File bytes | Bytes per record |
|---|---|---|---|---|
| real data | 20 | 260 | 1,892,352 | (events dominate) |
| x100 | 2,000 | 26,000 | 75,427,840 | about 2,900 |
| x1000 | 20,000 | 260,000 | 745,689,088 | about 2,870 |

Per table at x1000: \`records\` 685.7 MB, its primary-key index 29.1 MB, \`records(param_id, typ_si)\` 10.1 MB, \`records(part_id, current)\` 7.1 MB, \`parts\` 10.3 MB, \`catalog_fts\` about 1.8 MB. Per catalogue row (\`parts\` plus its index plus FTS): about 630 bytes.

Limits of this measurement: the copies repeat the same content, record versions and history do not grow with the copies, and the 12 empty ADI parts lower the records per part (13 on average, against 32.5 for a TI part with records). Treat the per-record figure as a guide for records like today's first slice.

### 6.2 Estimates [estimate]

Assumptions: 2,870 bytes per stored record version including indexes; 630 bytes per catalogue row; 32.5 records per part with records; history adds about 2.7 KB per event in \`events\` (the events table held 1,089,536 bytes for 288 events, about 3,780 bytes each, including its index); one event per record version at first.

| Case | Catalogue only | With records, current versions | Plus one event per record |
|---|---|---|---|
| 1M parts | about 0.6 GB | 32.5M records: about 93 GB | about 88 GB more: about 180 GB |
| 10M parts | about 6 GB | 325M records: about 930 GB | about 880 GB more: about 1.8 TB |

If only some parts have records, the size falls in proportion. Parts with fewer records, and compression of \`record_json\`, would lower it; neither is assumed. These are order-of-magnitude figures for choosing disk size, not a sizing.

Consequences:
- The droplet disk must be sized for the full database plus WAL plus a backup copy. Disk for 1M parts with records is tens to hundreds of GB.
- Pi RAM matters only for the hot set now, not for the part count.
- Rebuilding MemNet's whole cache is not needed; only hot parts are loaded.

## 7. Git at millions of parts

Today the snapshot writes one JSON file per part under \`data/parts/<manufacturer-slug>/\` (\`src/service/snapshot.ts\`, \`schema/part-file.schema.json\`). [read]

GitHub's limits [read: GitHub Docs, "Repository limits" and "About large files on GitHub", 2026-12-16]:
- files over 50 MiB get a warning; files over 100 MiB are blocked; the recommended maximum for one object is 1 MB;
- recommended directory width is 3,000 entries;
- recommended repository size is under 1 GB, strongly under 5 GB; recommended on-disk \`.git\` size is 10 GB;
- "Git is not designed to handle large SQL files."

So one file per part breaks the directory-width recommendation once a manufacturer has more than about 3,000 parts, and one database file breaks the 100 MiB block well before 1M parts.

Proposed layout for the \`snapshot\` branch (for decision):
- **Sharded files**: \`data/parts/<manufacturer-slug>/<shard>.jsonl\`, where \`<shard>\` is the first 2 or 3 hex digits of sha256(part id), and each line is one compact part file. Sources likewise under \`data/sources/\`. Keep each shard under 1 MB where possible, and split further when it grows.
- **Audit log in segments**: \`data/history/audit-<first seq>.jsonl\`, each segment under a fixed size, instead of one growing \`audit.jsonl\`.
- A \`MANIFEST.json\` with the layout version, shard list, last seq, last hash and sha256 of each file.
- Each nightly export still goes to a working branch and a PR to \`snapshot\`, never to \`main\`, never forced, as #22 built it.

Even sharded, the git history grows with every nightly change. At 1M parts with records, one full export is large [estimate: 32.5M records x 1,654 bytes is about 54 GB of compact JSON; today's pretty-printed part files gzip by about 19x, which would give a few GB packed, but the packed size at scale is not measured]. Where the published copy lives at that size (git, release assets, or object storage with hashes in git) is an open question for the owner.

The snapshot job reads from SQLite instead of \`StorePort.snapshot()\` loading everything into memory. It must stream shard by shard.

## 8. Issues affected

- **#18** write guard: becomes the SQLite transaction with the global-head check and the per-part \`rev\` check. No MemNet batch on the write path.
- **#19** rebuild on miss: becomes "load the part from SQLite into MemNet". Git is the last resort.
- **#20** outage: MemNet down changes nothing for reads or writes; SQLite down gives degraded reads from \`snapshot\` and refused writes.
- **#17 / #48** \`MemnetStore\`: becomes the mirror. **#51** pin: lower stakes.
- **#16** session map: becomes the \`mirror\` table.
- **#15** file journal: \`events\` in SQLite takes its role (open question on keeping the file).
- **#22** snapshot: reads from SQLite and writes the sharded layout.
- **#21** hosted MCP and **#23** runbook: the runbook gains SQLite file location, WAL, backup and disk sizing.

## 9. SysML desk changes needed (not made here)

The SysMLEdge desk is the working truth, and \`sysml-models/\` is its export backup. This note edits neither. The model export at main f03aa81 does not model the backend (\`sysml-models/models/datumleaf.sysml\` has no MemNet, session or store elements). [read] If the backend is modelled, the desk needs:
- a storage part for SQLite as the authority, holding records, revisions, the audit log and the catalogue;
- MemNet as a cache fed from SQLite, not as the engine;
- the write path: API to SQLite in one transaction, then mirror to MemNet;
- the outage behaviour of section 5.

Any such change is staged on the desk and Saved only on the owner's yes.

## 10. Open questions for the owner

1. Keep the file journal as a second copy beside \`events\`, or let \`events\` be the only journal?
2. Global chain contention at scale: keep \`chain_moved\` on any concurrent write, or re-chain on submit when the same part did not change?
3. Snapshot format and home at millions of parts: sharded JSONL in git, release assets, or object storage with hashes in git?
4. Disk size and droplet plan for the database and its backups.
5. Hot-set size and shape in MemNet (one session per part or shared sessions), measured on the chosen Pi.
6. SQLite driver: built-in \`node:sqlite\` (experimental on Node 22) or \`better-sqlite3\`.

## Sources

- Repo chouswei/datumleaf at main f03aa81: \`docs/BACKEND-MEMNET.md\`, \`docs/SNAPSHOT.md\`, \`docs/MEMNET-CLIENT.md\`, \`docs/decisions/wiki-abuse-controls.md\`, \`src/core/store-port.ts\`, \`src/memnet/store.ts\`, \`src/service/{journal,submit,snapshot}.ts\`, \`schema/*.json\`, \`data/\`, \`config/memnet.json\`, \`sysml-models/\`.
- Issues #18, #19, #20, #24, #51; PRs #47 and #48.
- GitHub Docs: https://docs.github.com/en/repositories/creating-and-managing-repositories/repository-limits and https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github
- Size measurement script: kept on the keeper's box, not committed.

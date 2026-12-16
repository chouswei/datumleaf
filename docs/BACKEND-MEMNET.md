# Datumleaf backend on MemNet (design)

Status: **design, with a local spike**. Nothing is built or deployed. Updated 2026-12-13 after the owner's decisions: t14u (10:21 Taipei) "Use the memnet service as the engine, each part a session"; t14s4 (hosting and D7); t15u "Wiki means everyone can edit." Updated 2026-12-15 with the MemNet 0.22.x findings (owner go, 2026-12-15). This replaces the Cloudflare D1 live store of SCOPE rev 3 (sections 8.4, 10.3, 10.5; the scope file is on the keeper's box, not in this repo).

Labels: **[read]** = read in a cited file. **[measured]** = printed by the spike (section 8). **[guess]** = my judgement, not measured.

## 1. The design in five lines

1. MemNet is the live engine. **One MemNet session per part**, plus one small **catalog session** for the shared things (part index, sources).
2. A Datumleaf service sits in front: it validates, runs the promotion engine, signs and chains events, and is the only MemNet client. MemNet is never public.
3. Every write is first appended to a **journal** (same format as `audit.jsonl`), then applied to the part's session. The journal and git are the truth; a session is a fast copy that may vanish.
4. A missing or expired session is rebuilt from the git snapshot plus the journal tail (section 6). Nothing is lost when a session is lost.
5. D1 is dropped. Git stays the published copy: a nightly PR to the `snapshot` branch, never to `main`.

## 2. Facts that shape the design

- **Atelier runs on SQLite in production.** MemNet is its design target only; its cutover is gated on MN-DURABLE, MN-ATOMIC, MN-AUTHZ, MN-GQL-READ and MN-CAPACITY (per the Atelier Keeper, 2026-12-13). [read: atelier `docs/memnet-single-store/design.md`] Datumleaf copies Atelier's shape (service, then the MemNet product gateway on loopback or tailnet, then MemNet), not a running system. This spike is evidence for Datumleaf, not a substitute for those gates.
- **TTL, verified.** The default session TTL is **60 minutes** (`config.py` `default_ttl_minutes`, `MEMNET_SESSION_TTL_MINUTES`, memnet-llm 0.21.4). It slides on every access, and the allowed range is 1 to 1440 minutes (`session.py` `_slide_expiry`, `bad_ttl`). [read] In the spike, sessions opened without `--ttl` listed 59 minutes left seconds later. An idle part is gone within 24 hours at most.
- **Session ids are minted** by MemNet as `mn_` plus 8 hex digits; the caller cannot choose one (`session.py`). [read] So the "stable id" is the **part id** (`ti.ref50`, manufacturer slug plus family slug, as today) and the service keeps a registry `part id -> current session id`. Clients never see session ids. If you want true caller-chosen ids, that is a MemNet change to ask its owner for.
- **MemNet versions.** The spike of 2026-12-13 used 0.21.4. Since then 0.21.5 (durable writes, reload on use), 0.22.0 and 0.22.1 are released, and fixes #343, #344 and #346 are merged on master but not released (section 8a). [read: MemNet CHANGELOG; PRs #314, #338, #343, #344, #346]
- **MemNet is working memory, not a database.** Durability is by snapshot (section 8 shows what survives a crash). The MemNet docs say "never one session per part or requirement" for Model Snap, so this use is outside its stated doctrine. Since 0.22.0 a durable configuration exists: the server runs with `MEMNET_PERSIST=full`, `MEMNET_SAVE_ON_EXPIRE=1` and `MEMNET_RELOAD_EXPIRED=1`, and every write that must survive is `mutate --durable` (MCP `durable=true`), which replies only once the write is on disk. A plain `mutate` is still applied in RAM only. [read: MemNet CHANGELOG 0.21.5; /workspace/memnet-gates-20261214/RESULT.md] [read: `docs/cap-contract.md`]
- MemNet has **no identity and no revision field** (no ifRev). Its ACL is off by default and session tokens are not shipped. [read: `docs/extras/memnet-security-multi-agent.md`] All authorisation, and the ifRev check, live in the service.
- MemNet is MIT, with GraphGlot (Apache-2.0) as a dependency, reached over a gateway, not linked. No conflict seen; it stays on the lawyer list. [read: `LICENSE`, `NOTICE`]

## 3. Architecture

```text
 agents / humans (anyone, people or agents) --HTTPS, MCP, contributor keys--> PUBLIC FACE (Datumleaf MCP)
                                                     |
                                           DATUMLEAF SERVICE (Node, src/core)
                   validate -> promotion -> verify contributor signature -> chain -> JOURNAL (fsync) -> MemNet
                   registry: part id -> session id        git checkout of `snapshot`
                                                     |  one product credential
                                          droplet: public face + service + journal        |  Tailscale only, never public
                                                     v
                           a Pi (host to be chosen with Devicor): MemNet product gateway + memnet serve
                           [part session x N]  [catalog session x 1]
  nightly: export -> PR to branch `snapshot` (git = published copy and rebuild source)
```

The gateway forwards only `args` and `stdin`, refuses `serve` and `admin`, and checks one bearer secret per product. [read: `docs/operations/product-gateway-contract.md`] No contributor string is ever pasted into GQL: the service builds statements from validated records only. [guess]

## 4. What lives in which session

| Session | Contents |
|---|---|
| **Part session** (one per part, about 90 to 170 rows today) | `PART` node; one `REC` node per record version (flat fields: spec_id, version, state, disputed yes/no, param_id, grade, SI min/typ/max, unit, sha256, pdf_page, plus the full record as base64 text); one `EVT` node per audit event of that part (seq, type, ts, key_id, hash, prev_hash, the full signed event as base64); one `HEAD` {part_id, n_events, last_seq, last_hash}. Disputes and resolves are `EVT` nodes; the overlay is the `disputed` field, rewritten in the same batch. |
| **Catalog session** (one) | `PART` index rows (id, manufacturer, family, category, coverage, grades), `SRC` rows (document_id, sha256, revision, page count, attestations). Sources are shared by many parts and promotion needs their hash consensus, so they cannot live in one part. [guess; not spiked] |
| **Not in MemNet** | vocabulary, units, policy, trust and operator keys: they are files in git, loaded by the service at start. |

Is the catalog needed? **Yes, but it is tiny.** Without it `resolve_part` and `search_by_spec` would have to open every part session. Even with it, a numeric range search across all parts is not something MemNet does, so the service keeps a derived read index in memory, rebuilt from the sessions at start. It is a cache, not a store. [guess]

No edges inside a part session: everything in the session belongs to the part, and `EVT` finds its record by `spec_id`. This is deliberate. MemNet cannot create a node and an edge to it in one batch (a `MATCH` cannot see nodes created earlier in the same batch). [read: `docs/LLM-GUIDE.md`] Edges would need a second batch, which is not atomic with the first. The spike's torn restore (section 8) shows the cost.

## 5. Tools, chain, concurrency

| MCP tool | Sessions touched |
|---|---|
| `get_specs`, `cite`, `get_history`, `explain_discrepancy` | the one part session |
| `compare_parts` | the 2 to 5 part sessions named |
| `resolve_part`, `get_source` | catalog |
| `search_by_spec` | the service's read index (fan-out to every part is too many calls) |
| `list_parameters` | none (vocabulary in git) |
| `add_part` | create the part session and registry entry, add a row to the catalog |
| `add_source`, source `dispute` | catalog |
| `edit_spec`, `check_record`, `verify_record`, `dispute`, `revert_edit`, `resolve_dispute` | the part session; the catalog is read for source consensus |

**The audit chain is global, one `audit.jsonl`.** One `seq`, one `prev_hash`, ed25519 signatures that bind seq and prev_hash (`docs/DESIGN.md` section 13), so replay and CI in git keep working unchanged. A part session holds copies of its own events with their hash and signature, so a part can check each event on its own, but chain continuity needs the global log, because an event's predecessor may belong to another part. A per-part chain is not added: it would not replace the global one and would duplicate it. Each part's `HEAD` records the last global seq it applied.

**A write**: take the part lock, allocate the next global seq and `prev_hash` in the service, verify the contributor's signature over the prepared event, append the event to the journal and fsync, then one MemNet batch to the part session: create the `EVT` and `REC` nodes and set `HEAD`, guarded by `MATCH (h:HEAD {last_seq: <expected>}) SET ...`. The expected value is the **part's ifRev**. MemNet has no ifRev itself; this is it. A stale value makes the whole batch fail and nothing is written [measured]. Writes to different parts only share the seq allocator, which is in memory. The service is a single process, so the lock does most of the work and the guard is the second line (retries, a second process). Who signs is in section 7a.

**Where the guard lives (split of work).** The Datumleaf API on the droplet is the **only writer** to MemNet. It owns the write guard: a queue for each part, so writes to one part run one at a time, plus a revision check against the journal, which is the last applied seq compared inside the write batch. That batch uses MemNet's conditional writes (`MATCH ... WHERE` with `SET`), which passed 15 of 15 two-writer runs in the gates rerun on 0.22.0. MemNet has no ifRev of its own. The API also owns access control: contributor signatures and roles (section 7a). MemNet is reachable only over Tailscale, and only from the API, so it needs no per-user authorisation of its own. We keep the part-number to `mn_` session-id map, and it is rebuildable from git plus the journal. Pi sizing (about 1 GB of RAM per 1,000 parts), the install and the TCP transport are deploy work for us and Devicor. [read: gates RESULT 2026-12-14, MN-ATOMIC]

> **Superseded (2026-12-16):** the write guard described here (per-part queues, journal first, then a MemNet batch) was built in PR #54 and is removed. Under `docs/design/storage-hybrid-sqlite-memnet.md` a write is one SQLite transaction in `src/sqlite/store.ts`, with the global head check and the per-part `rev` check. See `docs/decisions/write-guard-and-sqlite.md`.

## 6. Reload on miss (the explicit path)

1. A request for part P looks up P in the registry. No entry, or a MemNet error `session_not_found` or `session_expired`, means a miss.
2. Under the part lock (so two requests never rebuild twice):
   a. If MemNet says `snap_available` (save-on-expire wrote a file), run `session load --session <sid>`: same id, same rows [measured]. With `MEMNET_RELOAD_EXPIRED=1` (0.21.5 and later) MemNet does this by itself on the next use and keeps the same id, so the registry entry stays valid [measured on 0.22.0 and master].
   b. Otherwise rebuild: read P's file and events from the local checkout of the latest `snapshot` branch, open a new session, load the nodes in one batch, then **replay the journal for P with seq above the snapshot's last seq for P**. Record the new session id in the registry.
3. Check `HEAD.last_seq` equals the last journal seq for P. If not, refuse with a retry error. Never serve a half-built part.
4. Retry the original request once.

At startup the registry is empty: sessions are rebuilt lazily on first use, or eagerly for a hot list. If MemNet is down or restarted, every part takes this path, which is the same as a cold start. [guess] Rebuilding a part takes well under a second [measured].

## 7. Git, D1, hosting

- **Git snapshot**: still a nightly PR to `snapshot`, same layout as today, with per-operator attribution in trailers. It is the public CC0 copy and the rebuild source (`datumleaf rebuild`, which does not exist yet). CI replays the exported events against the exported data, which it already does. Built in #22 (`npm run snapshot`, `docs/SNAPSHOT.md`); scheduling it is deployment work.
- **D1**: dropped. Nothing was built on it. The service keeps its store behind a small interface (`StorePort`, a later PR) so the git store and the MemNet store run one test suite and another store could be added.
- **Hosting (decided 2026-12-13, owner card t14s4): droplet plus Pi over Tailscale.** The Datumleaf MCP server and API run on the DigitalOcean droplet. The MemNet engine runs on a Pi and is reached over Tailscale only, never exposed publicly. **Pi host to be chosen with Devicor**; it must **not** be the InstruMeasure lab Pi (Rpi5Syson). A **dedicated** `memnet serve` for Datumleaf, gateway bound to a tailnet address (`100.64.0.0/10`), one credential kept as a hash. Deploy, DNS, secrets and the Tailscale ACL go through Devicor on the owner's yes. Nothing is deployed now.

Consequences of this hosting:

1. **Tailnet latency [estimate, not measured].** The spike ran through the CLI on one machine: each call took roughly 8 to 20 ms, mostly process start-up [derived: 0.7 to 1.5 s per part load over about 90 to 170 CLI calls]. A hosted service uses one persistent connection, so per call the engine itself should cost a few milliseconds [guess]. A part read needs 1 to 3 round trips (limits or head, find, pin_map); a write needs 2 to 3 (head, one batch, sometimes a second). Add one tailnet round trip each: about 1 to 5 ms on a direct Tailscale path, 20 to 100 ms if relayed [guess]. So a part read or write adds roughly 3 to 15 ms direct and 60 to 300 ms relayed [estimate]. Keep the direct path. A rebuild after a miss adds about 0.7 s per part, mostly load (0.14 s) and replay. A durable write costs a little more than a plain one: on master, medians of 58 ms against 53 ms per CLI call for a small part session, mostly process start-up [measured].
2. **Pi or tailnet down [choice: reads continue from git plus the journal; writes are refused].** The droplet keeps the local checkout of the latest `snapshot` branch and the journal, so it serves reads by replaying them (read-through), with a `degraded` marker in the reply. The answer is as fresh as the last nightly snapshot plus the journal, so at most about a day behind the engine for anything not in the journal. Writes are refused with a retryable error and nothing is appended. Why not queue: a queued write is not yet chained or checked against the part's ifRev, so it would either be acknowledged before it is safe or held for later; signed events also carry a `ts` that must not decrease along the chain, so a queue that drains later can invalidate signatures. Refusing keeps "acknowledged" equal to "journaled and applied". Reads are the common case and stay up. When the Pi returns, sessions are rebuilt on miss (section 6). [guess: exact wording of the degraded reply is for the build]
3. **RAM headroom on a Pi.** About 1 MB per part, so about 1 GB per 1,000 parts [extrapolated from 16 sessions]. A 4 GB Pi would leave room for the OS and other services only up to a few thousand parts; an 8 GB Pi gives more. Idle parts leave RAM after the sliding TTL (up to 24 h), so the working set is smaller than the total. This is an open item (section 10).
4. **Journal on the droplet.** The journal file lives on the droplet, next to the service, and is fsynced before a write is applied to MemNet. A rebuild uses git (the latest `snapshot` branch) plus the journal tail, so losing the Pi loses nothing. Losing the droplet disk loses the journal since the last nightly snapshot, so the journal needs an off-droplet copy [guess: part of Devicor's backup plan].

## 7a. Who edits, and who signs (decided 2026-12-13, owner cards t14s4 and t15u)

**Hosted service only (D7).** Datumleaf does not promise or support self-hosting. The public repo and the CC0 snapshot stay public, so anyone can read and reuse the data and fork the code, but there is one place where the service runs.

**Wiki means everyone can edit.** Hosted only means one place to run the service, not one editor. Anyone, people or agents, can edit through the hosted service.

- **Each contributor signs their own events with their own key.** The private key stays with the contributor (or their agent) and is never held by the service. The service verifies the signature against the key registry and rejects anything it cannot verify, as today.
- **Proposal for self-serve enrolment (not built, not a decision).** Today a key enters `config/operators.json` by a maintainer PR (`docs/DESIGN.md` section 13). A self-serve path would let a newcomer register a public key themselves: generate the key locally, send the public key with a proof-of-possession signature over a challenge, get an operator id back, and start writing as `extracted`. It needs a rate limit and a probation limit, because it is the door for spam. It adds no role to `config/trust.json` and does not change PR #9. How it fits the git-reviewed registry is open.
- **The operator key** (the service's own key) signs only **service-level events**, such as snapshot and rebuild markers. Those event types do not exist yet and need a schema change. The service never signs on behalf of a contributor. This is possible: the service does not need to hold contributor keys, because the signature binds `seq` and `prev_hash`, so a contributor signs a prepared event after the service assigns its place in the chain, and re-signs if that place was taken first. [guess]
- **Trust comes from the states** `extracted`, `checked`, `verified`, reached through independent checks, not from who the editor is. A key proves who signed, not that the value is right.

## 8. Spike results (throwaway MemNet 0.21.4 on this box, deleted afterwards)

Data: main at c80a60c, the 8 TI parts (260 records, 268 events), loaded as 8 part sessions through the MemNet CLI. Scripts: `docs/spike/`. Numbers are from this box, a few runs each.

| Question | Result [measured] |
|---|---|
| Load time | **8.3 to 8.9 s** for all 8 parts (7 runs); 0.7 to 1.5 s per part through CLI calls |
| Rows per session | **91 to 171** (1,064 in total, about 4 per record); 134 to 253 KB each, 1.6 MB in total. The default cap is 5,000 rows, so one part could grow about 30 times |
| Memory | server 46 MB idle; the second batch of 8 parts added about 7.6 MB (**about 1 MB per part**); 50 empty sessions added about 0 |
| ifRev guard | stale value: batch refused, nothing written. Correct value: applied. 3 writers with the same expected value: **exactly 1 won** (two runs) |
| kill -9, default settings | **0 of 8 sessions survive** |
| kill -9, `MEMNET_PERSIST=full`, 5 s after the writes | 8 of 8 back; **4 of 8 missing the last 5 acknowledged writes** |
| kill -9, `MEMNET_PERSIST=full`, right after the writes | 8 of 8 back; **5 of 8 missing 5 writes**; one session restored **torn** (69 of 140 rows: nodes before the edge batch) |
| kill -9 after a checkpoint plus 3 more writes | 8 of 8 restored to the checkpoint (1.58 MB); **all 8 lost the 3 later writes** |
| Expiry, save-on-expire off (TTL 1 min, idle 80 s) | `session_not_found`. Rebuild from git data plus 10 journal events: **0.66 s** (0.14 s load, about 50 ms per event through the CLI), new session id |
| Expiry, save-on-expire on | snapshot written; `session load` restored the same id and the same rows and head in **0.08 s**. It ran at the next access; MemNet has no background timer [read: cap-contract], so a crash before any access would save nothing [guess] |
| Session count | with `MEMNET_MAX_SESSIONS=3`, a 4th open **succeeded** and the oldest-touched session was evicted to a snapshot file. `cap-contract.md` says a hard refusal. Set the limit well above the part count |
| Writing values | a number like `2e-05` is a parse error: write plain decimals. JSON text is stored exactly but `find` and `pin_map` re-render it, so the full record is stored as base64 |

What this means: on 0.21.4 MemNet's own persistence lost acknowledged writes in every mode, so **the journal is required, not optional**. With it, every loss above is repaired by replay. Without it, they are real data loss. Section 8a shows what changed in 0.22.x.

## 8a. MemNet 0.22.x: what changed, and a rerun (2026-12-14 and 2026-12-15)

**Durability settings.** The recommended server settings are `MEMNET_PERSIST=full`, `MEMNET_SAVE_ON_EXPIRE=1` and `MEMNET_RELOAD_EXPIRED=1`, with every write sent as `mutate --durable`. With persist off, `--durable` is refused (`durable_unavailable|persist_off`) and nothing is written. If a durable save cannot be confirmed, the reply is `durable_failed`: the batch is in RAM but not on disk, so the service must treat that as a failure and replay from the journal. [read: CHANGELOG 0.21.5]

**Rerun.** The spike scripts now use TCP on 127.0.0.1, because `memnet serve --ipc` was removed in 0.22.0. They ran in throwaway venvs and state dirs on free ports, with the same 8 TI parts from main c80a60c, against the released 0.22.1 and against master 446a70d. Each script kills only the pid it started.

| Question | 0.22.1 [measured] | master 446a70d [measured] |
|---|---|---|
| Load time, 8 parts | 9.8 to 10.1 s | 9.7 to 12.5 s |
| kill -9, default settings | 0 of 8 sessions survive | 0 of 8 survive |
| kill -9, persist full, plain writes, 5 s later | 8 of 8 back; 3 of 8 missing the last 5 writes | 8 of 8 back; 3 of 8 missing the last 5 writes |
| kill -9, persist full, `--durable` writes, killed right after | **8 of 8 kept every acknowledged write** | **8 of 8 kept every acknowledged write** |
| Expiry, save-on-expire and reload on | not rerun | the expired part came back under its own id on the next access |
| Session cap of 3 | not rerun | the 4th open evicted the oldest session to a snapshot |
| Raised row cap (`MEMNET_MAX_ROWS_RAISED=50000`, `session set-limits --raise-rows`) | not rerun | the session's cap became 50,000 |

Rows per session are unchanged (91 to 171).

**What this changes for the design.** Durable writes remove the loss that made MemNet's own persistence untrustworthy, but the journal on the droplet stays. It is the record of the signed, chained events, it covers the case where the Pi or its disk is lost, and it is what a rebuild replays. Durable writes are an extra layer, not a replacement.

**Raised row cap (0.22.1, #338, #337).** The operator may set `MEMNET_MAX_ROWS_RAISED`, and a session opts in with `session set-limits --raise-rows`. Other sessions keep the 5,000 default. A part with many records or a long event history can use it, and the byte cap should be raised in proportion. We do not need it for the first slice.

**Fixes merged on master, not released.** #343 tests a kill during the expiry snapshot write, confirms the write is atomic (after a kill the file is the old snapshot or the complete new one) and removes leftover temp files; it closes #340. #344 speeds up snapshot decoding: 8 loads went from 1.05 s to 0.20 s in process, and from 1.75 s to 0.86 s through the CLI; it closes #342. The maintainer could not reproduce our 10 to 12 s, which fits our figure: it is the load of 8 parts through many CLI calls, not a snapshot load. #346 adds a bounded `gql_read` with `RETURN`, `count`, `ORDER BY`, a required `LIMIT` of 1 to 500 and property-to-property `WHERE`; it closes #341. That could serve `search_by_spec` inside one part session, but a search across parts still needs the catalog or the read index. [read: PR descriptions] **Datumleaf should pin a MemNet release that contains these three fixes.** No such release exists yet. The open follow-ups #347 to #351 do not block us.

**Snapshot folder bound.** Since 0.21.5 the expire-snapshot folder is bounded by file count and bytes, and the oldest files are pruned (#322). An evicted or expired part can lose its snapshot that way, which is harmless because git plus the journal rebuild it.

## 9. Risks

1. **Purpose mismatch** (working memory used as a store): contained by the journal and git, which make any session disposable.
2. **One part per session**: 1,000 parts means about 1,000 sessions, about 1 GB of RAM [extrapolated, not tested] and a raised `MEMNET_MAX_SESSIONS`. Idle parts leave RAM after their TTL, so the working set is smaller.
3. **Single instance, no high availability**; an outage falls back to a read-only snapshot. [guess]
4. **Gates** shared with Atelier: the rerun of 2026-12-14 on 0.22.0 reports MN-DURABLE passing with the durable settings, MN-ATOMIC passing with reduced scope, MN-GQL-READ and MN-CAPACITY partial, and MN-AUTHZ not tested (out of scope by an owner ruling). [read: gates RESULT]
5. Spike limits: CLI latency, 8 parts, no catalog session, no network gateway, no load test.

## 10. Decisions and open items

**Decided 2026-12-13 (owner card t14s4, with the correction t15u):**
- Hosting: droplet plus Pi over Tailscale (section 7).
- D7: hosted service only, no self-hosting promise; repo and CC0 snapshot stay public; everyone can edit through the hosted service; contributors sign with their own keys (section 7a).

**Open items:**
- **Catalog and search spike**: the catalog session and the in-memory index behind `search_by_spec` are not spiked.
- **RAM at scale**: about 1 GB per 1,000 parts is extrapolated; measure it on the chosen Pi.
- **Spam and vandalism controls**: rate limits per key, and revert by event (`revert_edit` and `dispute` already exist; the limits do not).
- **Anonymous edits**: whether to allow them is not decided by the owner.
- **Legal**: licence and liability stay open items for the owner and a lawyer.

## 11. Phased plan (agent-days are guesses)

| Phase | Work |
|---|---|
| 1 (about 3) | `StorePort` in `src/core`; `MemnetStore`; journal; reload-on-miss; one test suite on both stores |
| 2 (about 4) | Remote service: streamable HTTP, operator keys, quotas, read index, `rebuild` command |
| 3 (about 2) | Nightly snapshot PR and the snapshot-versus-graph CI check |
| 4 | Hosting, secrets, DNS, Tailscale ACL, backups: Devicor, each on the owner's yes |
| 5 | Moderation tools, red-team, launch on the owner's go |

The SysML model lives on the SysMLEdge desk; `Backend` and `StorePort` are staged there after approval, not edited in `sysml-models/`.

## Sources read

- Datumleaf at main c80a60c: `docs/DESIGN.md` (sections 6, 7, 12, 13), `config/*.json`, `data/*`; scope `/workspace/spec-dict-scope-20261212/SCOPE.md` sections 8.4, 10.3, 10.5.
- MemNet (public, MIT) https://github.com/chouswei/MemNet at `fcfdd16` (0.21.4): `README.md`, `AGENTS.md`, `LICENSE`, `NOTICE`, `docs/cap-contract.md`, `docs/LLM-GUIDE.md`, `docs/operations/{product-gateway-contract,live-persist,backup}.md`, `docs/extras/memnet-security-multi-agent.md`, `parts/common/memnet/memnet/{config,session,snapshot}.py`.
- Atelier (private) chouswei/atelier: `docs/memnet-single-store/design.md`, `docs/project-memory/design.md`. SysMLEdge (private): `README.md`, skill `sysmledge` (face rule).
- MemNet releases 0.21.5, 0.22.0 and 0.22.1 (CHANGELOG), master 446a70d, and PRs #314, #338, #343, #344 and #346 on https://github.com/chouswei/MemNet.
- Atelier gate results on 0.22.0: /workspace/memnet-gates-20261214/RESULT.md (on the keeper's box).
- MCP tool lists of `user-atelier-local` and `user-memnet`, from their declarations; no tool was called.

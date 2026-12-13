# Datumleaf backend on MemNet (design)

Status: **design, with a local spike**. Nothing is built or deployed. Updated 2026-12-13 after the owner's decision (t14u, 10:21 Taipei): "Use the memnet service as the engine, each part a session." This replaces the Cloudflare D1 live store of SCOPE rev 3 (sections 8.4, 10.3, 10.5; the scope file is on the keeper's box, not in this repo).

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
- **MemNet is working memory, not a database.** Durability is by snapshot (section 8 shows what survives a crash). The MemNet docs say "never one session per part or requirement" for Model Snap, so this use is outside its stated doctrine. [read: `docs/cap-contract.md`]
- MemNet has **no identity and no revision field**. Its ACL is off by default and session tokens are not shipped. [read: `docs/extras/memnet-security-multi-agent.md`] All authorisation, and the ifRev check, live in the service.
- MemNet is MIT, with GraphGlot (Apache-2.0) as a dependency, reached over a gateway, not linked. No conflict seen; it stays on the lawyer list. [read: `LICENSE`, `NOTICE`]

## 3. Architecture

```text
 agents / humans --HTTPS, MCP, operator keys--> PUBLIC FACE (Datumleaf MCP)
                                                     |
                                           DATUMLEAF SERVICE (Node, src/core)
                   validate -> promotion -> sign + chain -> JOURNAL (fsync) -> MemNet
                   registry: part id -> session id        git checkout of `snapshot`
                                                     |  one product credential
                                    MEMNET PRODUCT GATEWAY (private: loopback / Tailscale)
                           memnet serve:  [part session x N]  [catalog session x 1]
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

**A write**: take the part lock, allocate the next global seq and `prev_hash` in the service, sign, append the event to the journal and fsync, then one MemNet batch to the part session: create the `EVT` and `REC` nodes and set `HEAD`, guarded by `MATCH (h:HEAD {last_seq: <expected>}) SET ...`. The expected value is the **part's ifRev**. MemNet has no ifRev itself; this is it. A stale value makes the whole batch fail and nothing is written [measured]. Writes to different parts only share the seq allocator, which is in memory. The service is a single process, so the lock does most of the work and the guard is the second line (retries, a second process). Whose key signs in a hosted service is an open point of PR #8, which assumes the server holds the key file; not decided here.

## 6. Reload on miss (the explicit path)

1. A request for part P looks up P in the registry. No entry, or a MemNet error `session_not_found` or `session_expired`, means a miss.
2. Under the part lock (so two requests never rebuild twice):
   a. If MemNet says `snap_available` (save-on-expire wrote a file), run `session load --session <sid>`: same id, same rows [measured].
   b. Otherwise rebuild: read P's file and events from the local checkout of the latest `snapshot` branch, open a new session, load the nodes in one batch, then **replay the journal for P with seq above the snapshot's last seq for P**. Record the new session id in the registry.
3. Check `HEAD.last_seq` equals the last journal seq for P. If not, refuse with a retry error. Never serve a half-built part.
4. Retry the original request once.

At startup the registry is empty: sessions are rebuilt lazily on first use, or eagerly for a hot list. If MemNet is down or restarted, every part takes this path, which is the same as a cold start. [guess] Rebuilding a part takes well under a second [measured].

## 7. Git, D1, hosting

- **Git snapshot**: still a nightly PR to `snapshot`, same layout as today, with per-operator attribution in trailers. It is the public CC0 copy and the rebuild source (`datumleaf rebuild`, which does not exist yet). CI replays the exported events against the exported data, which it already does.
- **D1**: dropped. Nothing was built on it. The service keeps its store behind a small interface (`StorePort`, a later PR) so the git store and the MemNet store run one test suite and another store could be added.
- **Hosting (named, not deployed)**: **A** droplet loopback, **B** droplet plus Pi over Tailscale, **C** all on the Pi. Option A is my lean [guess]. Any option: a **dedicated** `memnet serve` for Datumleaf, gateway bound to loopback or `100.64.0.0/10`, one credential kept as a hash. Deploys, DNS, secrets and Tailscale ACLs go through Devicor on the owner's yes.

## 8. Spike results (throwaway MemNet 0.21.4 on this box, private socket, deleted afterwards)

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

What this means: MemNet's own persistence loses acknowledged writes in every mode, so **the journal is required, not optional**. With it, every loss above is repaired by replay. Without it, they are real data loss.

## 9. Risks

1. **Purpose mismatch** (working memory used as a store): contained by the journal and git, which make any session disposable.
2. **One part per session**: 1,000 parts means about 1,000 sessions, about 1 GB of RAM [extrapolated, not tested] and a raised `MEMNET_MAX_SESSIONS`. Idle parts leave RAM after their TTL, so the working set is smaller.
3. **Single instance, no high availability**; an outage falls back to a read-only snapshot. [guess]
4. **Gates** shared with Atelier (atomicity, durability, capacity, authorisation) are not closed by this spike; another job is running them.
5. Spike limits: CLI latency, 8 parts, no catalog session, no network gateway, no load test.

## 10. Open questions for the owner

- **Hosting**: droplet loopback (my lean), droplet plus Pi over Tailscale, or Pi only?
- **D7, self-hosting**: do we promise anyone can run their own instance from the snapshot?

## 11. Phased plan (agent-days are guesses)

| Phase | Work |
|---|---|
| 1 (about 3) | `StorePort` in `src/core`; `MemnetStore`; journal; reload-on-miss; one test suite on both stores |
| 2 (about 4) | Remote service: streamable HTTP, operator keys, quotas, read index, `rebuild` command |
| 3 (about 2) | Nightly snapshot PR and the snapshot-versus-graph CI check |
| 4 | Hosting, secrets, DNS, Tailscale ACL, backups: Devicor, each on the owner's yes |
| 5 | Moderation tools, red-team, launch on the owner's go |

The SysML model lives on the SysMLEdge desk; `Backend` and `StorePort` are staged there after approval, not edited in `sysml/`.

## Sources read

- Datumleaf at main c80a60c: `docs/DESIGN.md` (sections 6, 7, 12, 13), `config/*.json`, `data/*`; scope `/workspace/spec-dict-scope-20261212/SCOPE.md` sections 8.4, 10.3, 10.5.
- MemNet (public, MIT) https://github.com/chouswei/MemNet at `fcfdd16` (0.21.4): `README.md`, `AGENTS.md`, `LICENSE`, `NOTICE`, `docs/cap-contract.md`, `docs/LLM-GUIDE.md`, `docs/operations/{product-gateway-contract,live-persist,backup}.md`, `docs/extras/memnet-security-multi-agent.md`, `parts/common/memnet/memnet/{config,session,snapshot}.py`.
- Atelier (private) chouswei/atelier: `docs/memnet-single-store/design.md`, `docs/project-memory/design.md`. SysMLEdge (private): `README.md`, skill `sysmledge` (face rule).
- MCP tool lists of `user-atelier-local` and `user-memnet`, from their declarations; no tool was called.

# Datumleaf backend on MemNet (design proposal)

Status: **design only**. Nothing here is built, deployed or configured. Date: 2026-12-13 (Asia/Taipei).
Owner ask (2026-12-13 08:08, card pt8u): "use memnet as the engine of platform like the atelier".
This replaces the Cloudflare D1 live store planned in the scope document (rev 3, sections 8.4, 10.3, 10.5). The scope file is not in this repo; the paths below are on the keeper's box.

Labels: **[read]** means I read it in the cited file (list at the end). **[guess]** means my judgement or an estimate that nobody has measured. A `GATE` is a test that must pass before the step after it.

## 1. The design in five lines

1. Public face: the Datumleaf MCP over streamable HTTP with operator keys or sign-in (the mechanism is the v0.2 identity PR, not decided here). MemNet is never on a public face.
2. Datumleaf service: the existing `src/core` validator, promotion engine and hash chain, running as one service. It is the only client of MemNet.
3. MemNet: a private engine holding the live graph of parts, records, sources and audit events, reached only through MemNet's product gateway on loopback or Tailscale.
4. Git stays the published copy and the rebuild source: a nightly pull request to a `snapshot` branch. `main` is never written by a bot.
5. D1 is dropped from the plan. The store sits behind an interface, so a different store could be swapped in if MemNet fails its gates.

## 2. What "like Atelier" really means (read this first)

- **Atelier does not run on MemNet today.** Its authoritative store is SQLite inside the account server. "Atelier on MemNet as the one graph store" is a design that was merged as documents (atelier PRs #33 and #34; owner ruling 2026-11-10). Its cutover is held on MemNet gates for atomic batches, durability, authorisation and capacity. [read: atelier `docs/memnet-single-store/design.md` sections 1, 4, 10]
- What Datumleaf can copy is Atelier's **shape**: an adapter inside a product server that talks to MemNet only through the product gateway, on loopback or the tailnet. [read: same file, section 5; MemNet `docs/operations/product-gateway-contract.md`]
- SysMLEdge already works this way: a public streamable-HTTP face in front, MemNet's TCP serve behind it on the Pi. "MemNet is never exposed on a public face" is a hard rule there, and the MemNet docs say "no unauthenticated MemNet MCP on the public internet". [read: SysMLEdge `README.md`; MemNet `docs/operations/memnet-lan-mcp-front.md`; skill `sysmledge`, Face rule]
- **MemNet says it is working memory, not a corpus or a database.** Sessions have a time to live (default 60 minutes), a row cap (default 5,000 rows, nodes and edges together) and a byte cap. A refused write at the cap is hard, nothing is evicted. [read: MemNet `README.md`; `docs/cap-contract.md`] Atelier's project-memory design says a durable hosted graph is "not an engine feature today". [read: atelier `docs/project-memory/design.md`, section 2.1] Datumleaf is a long-lived public dataset, so it sits on the edge of what MemNet is for. That is the main risk (section 9), and it is why git remains the rebuild source.

## 3. Architecture

```text
  agents / humans (anywhere)
          |  HTTPS, MCP streamable HTTP, sign-in or operator key
          v
  +-------------------------+   PUBLIC FACE (Datumleaf MCP)
  | read tools: open, rate-limited     write tools: operator key
  +-------------------------+
          |  in-process calls
          v
  +-------------------------+   DATUMLEAF SERVICE (Node, src/core reused)
  | validate -> promotion engine -> hash-chained audit event
  | quotas, independence rules, operator identity, journal file
  +-------------------------+
          |  one product credential, loopback or Tailscale only
          v
  +-------------------------+   MEMNET PRODUCT GATEWAY (private)
  |  memnet serve: one dedicated instance, live persist + checkpoints
  +-------------------------+
          ^
          |  nightly export (data files + audit log) -> PR to branch `snapshot`
       git repo chouswei/datumleaf (public)  <- also the rebuild source
```

Why the service sits in the middle [read: gateway contract]: the gateway forwards only `args` and `stdin`, refuses `serve` and `admin` commands, and checks one bearer secret per product, stored as a SHA-256 digest. MemNet has no notion of a Datumleaf user. Its identity field is an optional `--agent` label for attribution only, and the fuller session ACL is off by default and its session-token part is not shipped. [read: MemNet `docs/extras/memnet-security-multi-agent.md`; `AGENTS.md` policy 5] So **all authorisation (roles, quotas, independence) must live in the service.**

## 4. How the data maps onto MemNet [guess unless marked]

MemNet holds nodes with a label and properties, plus typed edges, written with GQL `mutate` and read with `pin_map`, `find` and `typed_walk`. [read: MemNet `README.md`] Flags use the strings `yes`/`no`, because Atelier's design records that boolean values are not evidenced in MemNet. [read: atelier design section 3]

| Datumleaf thing | MemNet form |
|---|---|
| Part (`ti.ref50`) | node `Part` {part_id, manufacturer, family, category, coverage}; `Orderable` nodes {mpn, grade} linked to it |
| Parameter (vocabulary) | node `Param` {id, domain, dimension}, loaded from `vocab/parameters.json` |
| Source datasheet | node `Source` {document_id, sha256, revision, page_count, authoritative}; metadata only, never the PDF |
| Record version | node `RecordVersion` {spec_id, version, state, disputed, SI and original min/typ/max, unit, limit kinds, conditions as one JSON text, quote}. One node per version; edges `OF_PART`, `FOR_PARAM`, `CITES` (properties pdf_page, table_id, row_label) and `SUPERSEDES` |
| Audit event | node `Event` {seq, ts, type, hash, prev_hash, payload as JSON text}; edges `ON` (to the record version) and `BY` (to the operator). The hash chain is the one in `src/core/history.ts`, unchanged |
| Chain head | one node `Head` {seq, hash}. Every write compares the expected `seq` and then bumps it, the same guard Atelier uses on its counter [read: atelier design section 4] |
| Operator | node `Operator` {operator_id, key_fingerprint_hash, trust}; trust itself stays in `config/trust.json` in git (human-owned, changed by PR), read by the service at start |
| Disputed overlay | node `Dispute` {state open or closed, reason} with `TARGETS`; the `disputed` property on the record version is rewritten in the same batch, as Atelier does for its derived task state. It stays an overlay, never a state |
| Promotion state | stored on `RecordVersion.state`; computed by the engine in `src/core/promotion.ts`, never by MemNet. A `check` or `verify` is one batch: the `Event`, the state change and the `Head` bump, all or nothing [read: cap-contract, "a refused write is all-or-nothing"] |
| Operator identity and independence | checked in the service before any write. MemNet only ever sees the service |

Sessions: start with **one MemNet session** for the whole dataset. A record costs roughly three rows (node plus edges) and its events about two more. Main today has 20 parts, 146 records and 171 events, about 1,000 rows by my count. The 20-part slice should land near 4,000 rows. That is under the default cap of 5,000, but a few hundred parts would not be. So the instance needs a higher `MEMNET_MAX_ROWS` and byte cap set before the session is opened [read: cap-contract], and we must test at 100,000 rows and above. Live persist skips sessions over 20,000 rows, so large sessions rely on checkpoints. [read: MemNet `README.md`, Durability] If one session cannot hold the load, shard by manufacturer. Cross-session edges are not followed by `pin_map`, so the service would then answer cross-manufacturer queries itself.

Reads: `get_specs`, `cite`, `get_history` and `compare_parts` map to `find` plus a bounded neighbourhood. `search_by_spec` (a numeric range over many parts) is the awkward one, because MemNet has no search or range tool. [read: MemNet `README.md`, Known limits] I expect the service to keep a derived read index in memory, rebuilt from the graph at start. It is a cache, not a second store.

## 5. Write path and durability

Each accepted write: validate with `src/core` -> run the promotion engine -> append the event to a **journal file** on the service's disk and fsync it -> one `mutate` batch to MemNet -> reply. The journal is the same `audit.jsonl` format. It is not a second copy of the truth, it is the log itself: state is a function of the events (`replay`), and MemNet holds that function's result for fast reads. After a crash, the service replays the journal tail into the graph, keyed on `seq` and the idempotency key, so it is safe to repeat.

Why add a journal: MemNet saves sessions by snapshot, not on every write. Live persist waits about 99 times a save's duration between saves of one busy session, and a checkpoint is manual or hourly. [read: MemNet `README.md`; `docs/operations/live-persist.md`; `docs/operations/backup.md`] Without a journal, an acknowledged write could be lost in a crash, and a public audit log must not lose events. [guess: a decision for the owner, see D2]

Expiry: sessions expire from RAM after their time to live but stay on disk if `MEMNET_SAVE_ON_EXPIRE` and an expire directory are set, and `session_load` brings them back. [read: MemNet `README.md`, Configuration] The service must handle `session_expired` by reloading, and never log a session id (a session id is a capability). [read: cap-contract] Whether there is a "no expiry" setting is **not verified**.

## 6. The git snapshot

- Still a **nightly pull request to a `snapshot` branch**, never to `main`, using the same data layout as today (`data/parts`, `data/sources`, `data/history/audit.jsonl`). The PR carries per-operator attribution in commit trailers.
- It is the **public offline copy** (CC0) and the **rebuild source**: `datumleaf rebuild --from <ref>` replays `audit.jsonl` into a fresh MemNet session. A community member can do the same on their own machine with `pip install memnet-llm` (MIT). [guess: the command does not exist yet]
- It is also a **check**: CI replays the exported events and compares the result to the exported data. The check already exists in v0.1.
- Cadence is nightly, so git alone loses up to a day. The journal (section 5) and hourly checkpoints with an off-box backup close that gap. [read: `docs/operations/backup.md` uses restic to an R2 bucket; whether to use R2 is an owner call]
- Takedown: git history cannot be purged easily. That is unchanged from rev 3 and stays a lawyer item. In MemNet, a `hide` marker on a node is easy, a purge is an operation on the graph and the snapshot branch together. [guess]

## 7. What happens to D1

Dropped as the live store. It was never built. Cloudflare may still serve **static** public snapshot JSON from R2 or Pages as a read-only mirror, with no write path and no secrets [guess, optional]. The store is put behind a small interface (`StorePort`) with the git store and the MemNet store as two implementations running one shared test suite. D1 could be a third if MemNet fails its gates. That refactor is a later PR, after the v0.2 PRs land. This PR does not touch `src/` or `data/`.

## 8. Where it runs (named, not deployed)

| Option | For | Against |
|---|---|---|
| **A. Service and a dedicated MemNet on the existing InkMirage droplet, over loopback** [guess: my lean for v0.x] | one machine, no network hop, public TLS already there | shares RAM and disk with other products; the droplet's size is unknown to me |
| **B. Service on the droplet, MemNet on the Pi (Rpi5Syson) over Tailscale** | isolates engine RAM; matches how Atelier and SysMLEdge reach their engines; the Pi has the memory cgroup enabled, so `MemoryMax` is enforced [read: the keeper's own notes of owner card t210s1226, 2026-12-08, not a repo file] | the face depends on the Pi and the tailnet being up; Pi power and SD or NVMe risk |
| C. Both on the Pi | cheapest | public service on a home-class host |

Rules for any option [read: gateway contract]: a **dedicated** `memnet serve` instance and state directory for Datumleaf, never sharing a backend or session store with Atelier, SysMLEdge or Endleaf; the gateway binds to loopback or a tailnet address (`100.64.0.0/10`), never `0.0.0.0`; one product credential, kept as a hash in the gateway config and as a secret in the service's environment. Deploys, DNS, secrets and the Tailscale ACL go through **Devicor on the owner's yes**. Nothing is created by this PR.

## 9. Risks

1. **Purpose mismatch.** MemNet calls itself working memory. We would use it as a durable store. Mitigation: journal plus git rebuild, so a lost graph is a rebuild, not a loss. The same engine gaps hold Atelier's cutover, so the gate evidence can be shared. [read: atelier design section 10]
2. **Atomic batches.** The Head guard needs conditional multi-statement writes. Atelier lists these as not yet proven in MemNet (`MN-ATOMIC`). With one writer process the exposure is small, but it must be tested, not assumed. [read: atelier design section 4]
3. **Capacity.** Row cap 5,000 by default; live persist skips sessions over 20,000 rows. See section 4.
4. **Single instance.** One session lives on one server, and joining servers is open work (MemNet issue #47). No high availability. [read: MemNet `README.md`, Known limits] A read-only fallback from the latest snapshot is the answer for outages. [guess]
5. **Public abuse reaching the engine.** The service must cap GQL: the public never sends GQL; only the service builds statements, from validated records. No string from a contributor is ever concatenated into a query. [guess]
6. **Licences.** MemNet is MIT; it depends on GraphGlot (Apache-2.0). [read: MemNet `LICENSE`, `NOTICE`] Datumleaf code (Apache-2.0) talks to it over a network gateway and does not link or bundle it. The CC0 data is exported as plain JSON and carries no MemNet code. I see no conflict; a lawyer should still confirm, and it stays in the lawyer list.
7. **Version drift.** The gateway refuses a backend whose version differs from the pin (`gateway_backend_version_mismatch`). Upgrades follow MemNet's safe-upgrade guide. [read: gateway contract; `docs/operations/safe-upgrade.md`]
8. **Two "memnet" names.** `memnet-lite` is a separate solo plugin, not this engine. Use `memnet-llm` only. [read: repo list description]

## 10. Open questions and decisions for the owner

- **D1. Truth.** Is the MemNet graph the live truth with git as the published copy (my proposal, the same stance as SysMLEdge mode), or is git still the truth and MemNet only a fast index?
- **D2. Journal.** Keep a journal file on the service disk (recommended), or rely on MemNet persist and checkpoints alone and accept losing the last seconds to minutes?
- **D3. Hosting.** Option A, B or C in section 8, and whether a dedicated Datumleaf MemNet may be started on that host.
- **D4. Gate before build.** Approve a **local spike** with a throwaway `memnet serve` (no deploy, no data leaves the box) that must show: the 20-part load; 100,000 rows; the atomic Head guard; kill and restore from checkpoint plus journal; rebuild from git. Pass or fail decides the rest.
- **D5. D1 fate.** Drop (recommended) or keep as a named fallback behind `StorePort`.
- **D6. Session shape.** One session first (recommended) or shard by manufacturer from the start.
- **D7. Self-hosting.** Do we promise that anyone can run their own instance from the snapshot?
- Unverified: a no-expiry session setting; whether MemNet range queries on numbers are usable at scale; droplet and Pi headroom; the exact GQL for every write above.

## 11. Phased plan (agent-day figures are guesses)

| Phase | Work | Exit |
|---|---|---|
| 0 | This design PR; owner answers D1 to D7 | owner merge and answers |
| 1 (about 2 days) | Local spike on the keeper's box, scripts only, throwaway MemNet; report numbers | the D4 checks pass, or we stop and take D5 |
| 2 (about 3) | `StorePort` in `src/core`; `MemnetStore`; one conformance suite for both stores | suite green on both |
| 3 (about 4) | Remote service: streamable HTTP, operator keys from v0.2, quotas, journal, rebuild command, read index | local end-to-end test |
| 4 (about 2) | Snapshot publisher (nightly PR to `snapshot`) and the snapshot-vs-graph CI check | one dry run |
| 5 | Hosting, secrets, DNS, Tailscale ACL, backups: Devicor, each on the owner's yes | live, read-only first |
| 6 | Moderation tools, red-team, public launch | owner go |

Model: the SysML model now lives on the SysMLEdge desk (SysMLEdge mode). If this design is approved, the `Backend` parts and the `StorePort` interface are staged on the desk, not edited in `sysml/` here.

## Sources read

- Datumleaf: `docs/DESIGN.md`, `config/*.json`, `data/history/audit.jsonl`, `data/parts/*` at main c242e0a; scope `/workspace/spec-dict-scope-20261212/SCOPE.md` sections 8.4, 10.3, 10.5.
- MemNet (public, MIT): https://github.com/chouswei/MemNet at the clone head: `README.md`, `AGENTS.md`, `LICENSE`, `NOTICE`, `docs/cap-contract.md`, `docs/operations/product-gateway-contract.md`, `live-persist.md`, `backup.md`, `memnet-lan-mcp-front.md`, `tip-memnet-access-portal.md`, `docs/extras/memnet-security-multi-agent.md`.
- Atelier (private repo chouswei/atelier): `README.md`, `docs/memnet-single-store/design.md`, `docs/project-memory/design.md`, `docs/tool-redesign/architecture.md`.
- SysMLEdge (private repo chouswei/SysMLEdge): `README.md`; skill `sysmledge` (Face rule, source-of-truth modes).
- Tool lists of the `user-atelier-local` and `user-memnet` connectors, read from their declarations only; no tool was called.

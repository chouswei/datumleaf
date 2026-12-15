# Datumleaf v0.1 design contract

This file is the contract that the data job (records) and the MCP server job build on. Source of design: the scope document (sections 2, 5.3, 8.1, 10). Where this file and the code disagree, the code in `src/core/` and the files under `schema/`, `vocab/`, `config/` win; fix this file.

States are **evidence levels, not guarantees**. The manufacturer's datasheet governs. No warranty.

## 1. Repository layout

```
sysml-models/models/datumleaf.sysml  SysML v2 textual model: export backup of the SysMLEdge desk `datumleaf` (the desk is the working truth)
schema/*.schema.json         JSON Schema 2020-12: common, spec-record, part-file, source, history-event
vocab/parameters.json        controlled parameter vocabulary (ids <domain>.<name>)
vocab/units.json             offline UCUM unit table (factor, offset, dimension)
config/policy.json           promotion thresholds and limits (starting values, human-owned)
config/trust.json            maintainers[] and trusted_operators[] (roles of operator ids)
config/operators.json        operator ed25519 public keys, legacy-unsigned cutoff (section 13)
config/hosts.json            distributor blocklist, manufacturer host allowlist
data/parts/<mfr>/<part>.json one file per part
data/sources/<id>.json       one file per exact datasheet file (metadata only)
data/history/audit.jsonl     append-only, hash-chained audit log
src/core/                    shared library (validator, store, history, promotion engine)
src/cli/validate.ts          `npm run validate`
src/cli/append.ts            `npm run history:append -- <event-body.json>`
src/cli/snapshot.ts          `npm run snapshot`: nightly export to a PR on the `snapshot` branch (docs/SNAPSHOT.md)
test/                        vitest; fixtures under test/fixtures are fake ("Example Corp", example.com)
```

Never in git: PDFs and other binaries (CI rejects any tracked `*.pdf`, images, archives), datasheet prose, distributor or aggregator data (Digi-Key, Octopart/Nexar, Mouser, LCSC/JLCPCB/EasyEDA, SnapEDA and similar).

**SysML note.** `sysml-models/models/datumleaf.sysml` (exported from the desk) was written by hand in SysML v2 textual notation. It has **not** been run through a SysML v2 parser or validator (none is available in this build); a SysMLEdge desk should run `validateModel` on it. What CI does check: the enum literals of `CommonParameter`, `VrefParameter`, `AdcParameter`, `PowerMonitorParameter` equal the names in `vocab/parameters.json` per domain (both directions), and `VerificationState`, `LimitKind`, `Statistic` equal the enums in `schema/common.schema.json`.

## 2. Ids

- Part id: `<manufacturer-slug>.<family-slug>`, e.g. `ti.ref50`. Part file: `data/parts/<manufacturer-slug>/<family-slug>.json`. Slugs are lowercase `[a-z0-9-]`.
- Source id (`document_id`): a slug, equal to the file name in `data/sources/`.
- `spec_id`: `<part id>/<grade or all>/<parameter id>/<condition summary>@<hash>`, e.g. `ti.ref50/high/vref.tempco/ta-40..125@c7f1a9`. The grade segment equals the record's `grade` (`all` when null). The summary is free text `[a-z0-9.+_-]`. The hash is the first 6 hex of sha256 over canonical JSON of `{t: table_defaults, r: row, s: by_statistic_overrides}` at creation. It is a disambiguator; the validator only warns if it no longer matches (a corrected condition keeps its spec_id).
- Parameter id: `<domain>.<name>` with domain `vref`, `adc`, `pm` or `common`. A part's category (`vref`, `adc`, `power_monitor`) allows its own domain plus `common`.
- Audit events are referenced by `seq` (1-based, equals line number in `audit.jsonl`).

## 3. Records

A `SpecRecord` (`schema/spec-record.schema.json`) is one stated value-set for one parameter of one part (and grade) under one set of conditions, from one table row of one document revision. It carries `version` (integer, starts at 1), `state`, `grade`, `parameter{id, symbol_in_datasheet, name_in_datasheet}`, `values{min, typ, max, symmetric, measure?, scales_with?, limit_kind}`, `conditions`, `citation`, `provenance.extracted_by` (the principal), `notes[]` (short, own words), `supersedes`.

Rules enforced by `src/core/validate.ts`:

- schema valid; parameter id in the vocabulary and in the part's domain; each statistic allowed for the parameter;
- unit in `vocab/units.json`, in the parameter's `allowed_units`, and its dimension equals the parameter's dimension;
- `si_value` equals `value * si_factor + si_offset` within relative 1e-9; `si_unit` equals the table's;
- `min <= typ <= max` on SI values; at least one of the three present;
- `symmetric: true` means stored values are magnitudes standing for plus/minus the value; allowed only where the parameter says `symmetric_allowed`; magnitudes must be >= 0;
- ratiometric parameters (`scales_with` in the vocabulary, e.g. `vout`) must set `values.scales_with` equally and are dimensionless; the stored value is never multiplied silently; parameters with `measures` need `values.measure` of `rms` or `pp` (that is not part of the unit);
- citation: `sha256` is 64 hex and equals the source's `sha256`; `1 <= pdf_page <= page_count`; `table_id` and `row_label` non-empty; `row_label` <= 120 characters; `quote` <= 200 characters; a prose-copy heuristic (>= 30 words or >= 3 sentences) warns on `row_label`, notes and long quotes; notes over 200 characters warn;
- the grade is listed in the part's `grades` and at least one orderable maps to it (the orderable MPN -> grade map, each entry cited);
- a `coverage: "no_source"` part is a shell: no records, no orderables;
- stored `version`, `state` and content equal the replayed history (section 7).

The datasheet's mistakes stay visible: store `condition_text` as printed and add a note instead of silently fixing it.

## 4. Units policy

`vocab/units.json` is the offline authority. No UCUM library validates codes; the table does.

- `si_value = value * si_factor + si_offset`; the offset exists only on `K` and `Cel` (absolute temperature). Temperature differences use `K{delta}` and `Cel{delta}` (UCUM annotation, no offset).
- Dimensionless units (`%`, `[ppm]`, `[ppb]`, `V/V`, `uV/V`, ...) keep their original unit in the record; `dB` and `bit` have their own dimensions (`level_db`, `bits`) and are never rescaled.
- `rms` and `pp` are **not** in the unit; they are `values.measure`.
- Sample rates use the annotation `{S}`: `{S}/s`, `10*3{S}/s` (kilo-samples), `10*6{S}/s`.
- ppm per 1000 hours is `[ppm]/(1000.h)`.
- Per-temperature units: `[ppm]/Cel`, `[ppm]/K`, `%/Cel`, `uV/Cel`, `nV/Cel`, `uA/Cel`; per-voltage `[ppm]/V`.

## 5. Sources and hosts

A source file holds metadata only: `document_id, url, manufacturer, title, document_type, revision, doc_date, sha256, byte_size, page_count, text_layer_sha256?, attestations[], authoritative`. The URL must be https and a manufacturer URL: distributor hosts are an **error** (labels such as `digikey`, `mouser`, `octopart`, `nexar`, `lcsc`, `jlcpcb`, `easyeda`, `snapeda`, `arrow`, `avnet`, `farnell`, `newark`, `rs-online`, `tme`), an unknown host is a **warning**. A second registration of the same sha256 is an attestation of the existing source, not a new file. A source has **hash consensus** when >= 2 distinct operators attested the same sha256 (computed from the audit log); a maintainer may mark it `authoritative`.

## 6. Audit log and events

`data/history/audit.jsonl`: one JSON object per line, never rewritten. Fields: `seq`, `ts`, `type`, `principal{operator_id, credential, run_id, agent_attestation?}`, `idempotency_key?`, `payload`, `prev_hash`, `key_id`, `signature`, `hash`. `signature` = ed25519 over `canonicalJson(event without hash and signature)` (so it binds seq, prev_hash, ts, type, principal, key_id and payload); `hash = sha256(canonicalJson(event without hash))`, so the hash covers the signature (section 13) (sorted keys, no whitespace); the first event has `prev_hash` of 64 zeros. Helpers: `nextEvent`, `appendEvent`, `chain`, `verifyChain` in `src/core/history.ts`.

| type | payload | effect |
|---|---|---|
| `add_source` | `{document_id, sha256}` | registers the source and the principal's attestation of the hash |
| `attest_source` | `{document_id, sha256}` | another operator attests the same hash |
| `add_part` | `{part_id, ...}` | informational (parts live in part files) |
| `create` | `{spec_id, record}` | version 1 at `extracted`; `record` is the full record without `state` |
| `edit` | `{spec_id, base_version, record}` | new version (`base_version + 1`) at `extracted`; the previous version is superseded; a stale `base_version` is invalid |
| `check` | `{spec_id, record_version, mode: "check"\|"mismatch", re_extracted{values, conditions, grade?}, citation{source_id, sha256, pdf_page, table_id, row_label}, note?}` | an independent re-reading; verdict recomputed by the engine |
| `verify` | `{spec_id, record_version, justification?}` | `checked` -> `verified` when the rules hold; an event whose conditions are unmet is invalid |
| `dispute` | `{target{spec_id, record_version?} or {source_id} or {part_id}, reason, evidence?}` | opens a dispute; a record dispute sets the `disputed` overlay on the record version |
| `resolve` | `{ref: <seq of a dissenting check or dispute>, outcome, reason?, spec_id?, record_version?, ref_kind?}` | maintainer only (`maintainers[]` in `config/trust.json`; replay rejects anyone else); closes one dissent or dispute. `outcome` is the resolution kind: `dissent_withdrawn`, `dispute_rejected`, `dispute_upheld_value_corrected` or `other`. The `resolve_dispute` tool always writes `reason` (1 to 500 chars), `spec_id`, `record_version` and `ref_kind` (`dissenting_check` or `dispute`); older events may carry only `ref` and `outcome` |
| `revert` | `{spec_id, restore_version, reason, record}` | maintainer, or trusted operator on their own edit; a NEW version with the restored content and restored evidence state; nothing is rewritten |
| `snapshot_marker` | `{snapshot_commit, last_seq, last_hash, parts}` | **service event** (section 13): a snapshot commit (40 or 64 hex) contains the log up to `last_seq`, whose event hash is `last_hash`, and `parts` part files; `last_seq` must be earlier than the marker; no effect on any record |
| `rebuild_marker` | `{part_id, from_snapshot_commit, replayed_from_seq, replayed_to_seq, reason}` | **service event**: a part's working copy was rebuilt from a snapshot commit plus the journal seqs `replayed_from_seq..replayed_to_seq` (inclusive; `from = to + 1` means nothing was replayed; `to` is earlier than the marker); `reason` 1 to 200 chars; no effect on any record |

Nothing is ever deleted. (A legal takedown purge is an owner decision outside this design.)

## 7. States and promotion (the engine)

`replay(events, ctx)` in `src/core/promotion.ts` recomputes every version's state. CI fails if a stored `state`, `version` or record content differs from the replay, if a record has no `create` event, or if a history record is missing from the data.

States: `extracted`, `checked`, `verified`. `disputed` is **not a state** but an overlay flag on a record version (SCOPE 8.1; SCOPE 10's contested/disputed): `disputed: true` while the version has an open dissenting check or open dispute. The evidence state is kept and reported separately (`state` plus `disputed` in the stored record; `disputed` absent means false). While the overlay is open nothing is promoted: a matching check does not move `extracted` to `checked`, and `verify` is rejected. When a maintainer `resolve`s the last open dissent or dispute the overlay lifts and the version continues from its kept state. States never move forward without evidence.

- **extracted**: on `create`, `edit`, and `revert` of an `extracted` version. The record's own extraction never counts as a check.
- **checked**: >= 1 independent matching check, no open dissenting check, no open dispute. Matching = same sha256, same pdf page and table, same values after unit normalisation (relative 1e-9 on SI values), same symmetric/measure, same conditions (table defaults, row, per-statistic overrides compared after normalisation; `condition_text` is ignored), same grade if given. A different page or table, or a differing reading, is a **mismatch**; mode `mismatch` is always a dissent. A check citing another sha256 is invalid and counts for nothing.
- **independent** (`counted`): different `operator_id`, different `credential`, different `run_id` from the author **and** from every earlier check on the version (so one operator cannot check twice), and the version is current. A non-independent check is kept in the log, produces a warning and counts for nothing.
- **verified, path A** (`config/policy.json`: 3 checks, 3 operators, 2 declared model families): >= 3 agreeing independent checks from >= 3 distinct operators and >= 2 distinct declared model families, the source has hash consensus or is authoritative, no open dissent or dispute.
- **verified, path B**: the caller is a trusted operator (`config/trust.json`: `maintainers` or `trusted_operators`); the author or a matching checker is trusted; >= 1 independent matching check; the source hash is confirmed (consensus, authoritative, or attested by a trusted operator).
- **disputed overlay** (a flag, not a state): set by a dissenting check or a `dispute` event. Only a maintainer `resolve` closes it. Auto-restore after re-checks, canary scores and sampling from SCOPE 10.2.5 are not implemented in v0.1.
- **edit**: a new version at `extracted`; the old one is `superseded` (kept in history).
- **revert**: a new event and version restoring a prior version's content and its prior evidence state (its recorded checks are carried along).

`evaluateVerify` returns `{ok, path, unmet[]}`; the server uses it to answer `verify_record` with the unmet conditions. Trust changes are read from the current `config/trust.json`; revoking trust should be paired with a `dispute` or `revert`, because replay re-evaluates old `verify` events against the current file.

**Trust boundary.** Since v0.2 `operator_id` and `credential` are not declared by the caller: they come from the ed25519 key that signed the event (section 13). The independence rules therefore run on verified identities. Still a claim: the model family and the run id (a label), and one human can hold several operators. Treat `checked` and `verified` as evidence levels with an enforced operator separation, not as proof of truth.

## 8. Thresholds and policy

`config/policy.json` holds N = 3, 3 operators, 2 model families, and limits (quote 200, row label 120, SI tolerance 1e-9). These are **starting values to tune**, owned by humans along with the vocabulary, units and schema.

## 9. The core library (`src/core`, imported by the MCP server and CI)

`loadStore(root)`, `validateStore/validateRepo`, `validateRecord`, `validateCitation`, `schemaErrors(kind, data)`, `UnitTable.toSI/quantity`, `classifyHost`, `replay`, `evaluateVerify`, `versionState`, `currentVersion`, `nextEvent/appendEvent/verifyChain`, `canonicalJson`, `conditionsHash`. Config, vocabulary and units are read from the data root and fall back to the bundled copies; schemas are always the bundled ones. A writer (the server) must: validate with `validateRecord`, append the event with `appendEvent`, write the part file with the replayed state, then re-run replay to confirm.

## 10. pcbparts boundary

Datumleaf stores what a datasheet **guarantees**, under which conditions, on which page. It never stores or returns distributor or JLC data: price, stock, lifecycle status (except a cited datasheet status statement), pinout, footprint, alternates, board usage. Join key is manufacturer + MPN family (+ grade); an LCSC code may be accepted as an alias that is only passed through. Every read response carries a `related` block that **names** the pcbparts call to make next (`jlc_get_part`, `part_lifecycle`, `board_search`) with the arguments to use. Datumleaf never calls pcbparts.

## 11. Not in v0.1

Canary sets, reputation scores, rate limits, scheduled tallies, source `possibly_superseded` demotion, per-orderable state, remote service and hosted authentication (sign-in, OAuth).

## 12. MCP server (`src/server`)

Local stdio server (`datumleaf --data <dir>`), built on `@modelcontextprotocol/sdk` with zod input schemas. It reuses `src/core` for the validator, hash-chained log and promotion engine; `src/core/confidence.ts` derives the per-record confidence block. Each call reloads the store from disk, so it always sees the current working tree.

**Read tools** (all take `min_state`, default `extracted`): `resolve_part`, `get_specs`, `compare_parts`, `search_by_spec`, `cite`, `list_parameters`, `get_source`, `explain_discrepancy`, `get_history`. Records carry `state`, the `disputed` overlay and `confidence` (independent checks, operator and model-family spread, source hash consensus). `no_source` shells answer "not covered". Differing conditions are flagged in comparisons, not hidden. A `related` block names pcbparts calls without making them.

**Write tools**: `edit_spec`, `add_part`, `add_source`, `check_record`, `verify_record`, `dispute`, `revert_edit`, `resolve_dispute` (8 write tools; 17 tools in all). Every write carries `idempotency_key`, `agent_attestation`, `run_id` (equal to the attestation's) and `declaration` (`facts_only`, `no_distributor_data`, both true). The envelope is `{ok, record_version, effect, state_after, disputed, validation{errors,warnings}, diff, audit_id}`; a retry with the same key returns the original result and no second event. Nothing deletes: `revert_edit` (maintainer, or trusted operator on their own edit, per `config/trust.json`) restores an earlier version as a new one.

**`resolve_dispute`** (`spec_id`, `ref`, `resolution`, `reason`, `dry_run?`) is maintainer only: the principal's operator must be in `maintainers[]` of `config/trust.json`, else the envelope has `error_code: "not_maintainer"` and nothing is written (replay enforces the same rule on the log). `ref` is the audit id of an open dissenting check or dispute on the record's current version; otherwise `ref_not_open` or `already_resolved` (with `open_items`). It appends one `resolve` event and leaves the evidence state alone: the envelope's `state_after` equals `state_before`, except that the engine's existing rule applies when the overlay lifts (an `extracted` version that already holds an independent matching check settles to `checked`, as `replay` always did). The overlay lifts only when no other open item remains; `remaining_open` lists the rest and `overlay_lifted` says which case it was. Dissent or disputes on sources and parts carry no record overlay and are not resolved by this tool.

**Apply flow** (`src/server/apply.ts`): the service builds the next store in memory, chaining and signing the new events itself, and validates it with the core validator (only new problems count; a dry run stops here). It then calls `StorePort.append` with the events, the changed part and source files, the head it planned on (`expected`) and a `verify` callback that re-checks the chain and re-validates what was stored. The store never validates or signs on its own. The local server's store is `GitStore` (`src/core/git-store.ts`). It refuses outside a git working tree, on `main`/`master`/detached HEAD, on a stale `expected` head, on events that do not continue the chain, on a path outside `data/parts/` or `data/sources/`, and on uncommitted changes in the files it would touch. Otherwise it appends the audit lines, writes the files, runs `verify` on what is now on disk, and makes one `git commit` on the current branch. Any failure rolls the files back. The server never pushes.

`StorePort` (`src/core/store-port.ts`) is the one interface between the service and wherever the data lives; every store implementation runs the contract suite `test/store-contract.test.ts`.

**Limits**: operator identity is enforced by signatures, but enrolling is a maintainer PR (section 13); no D1 or remote store; no network access of any kind; PDFs are never fetched, so hashes come from the caller's `accessed_pdf_sha256`.

## 13. Operator identity (v0.2): signed events

**Mechanism.** Operators hold ed25519 keys. `config/operators.json` lists them: `{operator_id, public_key (raw 32 bytes base64 or SPKI PEM), created, revoked_at?}`; an operator may have several keys. Roles (`maintainer`, `trusted`) stay in `config/trust.json`. `key_id` = hex sha256 of the raw public key. Every audit event carries `key_id` and `signature`. Only `node:crypto` is used, so any log can be verified offline with no dependency (`src/core/identity.ts`).

**What is signed.** `signingText(event)` = canonical JSON of the event without `hash` and `signature`: seq, prev_hash, ts, type, principal, idempotency_key, key_id and payload. The signature therefore cannot be moved to another position of the chain. The hash is computed over the event *including* the signature (body plus signature), so altering or swapping a signature also breaks the chain. Replay (`verifyIdentity`, called for every event in `replay`) requires: the key is in the registry, the signature verifies, `principal.operator_id` is the key's operator, `principal.credential` is `key:<key_id>`, an attestation `operator_id` equals it, and the event `ts` is not before the key's `created` and is before `revoked_at`; the chain check also requires `ts` never to go backwards. An invalid event is an error and has no effect on record state. Every event type, a future `resolve` included, goes through the same `nextEvent(prev, body, signer)` and `verifyIdentity` path; `appendEvent` requires a signer, so there is no unsigned append.

**Server.** The key file is `DATUMLEAF_KEY_FILE` or `~/.config/datumleaf/operator.key` (PKCS#8 PEM, mode 0600 enforced, read at write time, never logged or echoed, never in the repo). The operator is the registry owner of that key; an `agent_attestation.operator_id` that differs is rejected; a key that is not in the registry or is revoked is rejected before anything is written. `DATUMLEAF_OPERATOR_ID` and `config.json` are gone. Create a key with `npm run keygen -- --operator <id>` (or `datumleaf keygen`), which prints only the public registry entry. `npm run history:append` signs the same way.

**Independence.** The operator, credential lineage (`key:<key_id>`) and run id rules are unchanged but now use verified values: two keys of one operator share the operator, so they are not independent.

**Legacy migration.** History written by job runs before signing is unsigned. `config/operators.json` `legacy: {until_seq, operator_id}` (now 288, `op-chouswei-local`, the last seq of main after #7) accepts unsigned events with `seq <= until_seq` by that operator. They count as extracted-origin only: a legacy event is never a counted independent check and cannot verify, resolve or revert. An unsigned event beyond the cutoff, or by anyone else, is a validation error (the default CI behaviour). Raising `until_seq` is a maintainer-approved config change; anyone appending new events must sign them.

**Service events and service keys (#12).** `snapshot_marker` and `rebuild_marker` are service-level events (see `docs/BACKEND-MEMNET.md` section 7a). `config/operators.json` `service_keys: [key_id, ...]` lists the service keys; each must be a key in `operators` (chosen over a separate file so the key and its role are reviewed in one place, like `legacy`). `verifyIdentity` adds two rules after the signature checks: a service event signed by a key not in `service_keys` is invalid, and a key in `service_keys` signing any other event type is invalid, so the service never signs for a contributor. A service event is never legacy, so an unsigned one is invalid whatever the cutoff. Replay applies no service event to record state: no record, evidence state, check or disputed overlay changes. The schema checks the two payload shapes exactly (no extra fields). `service_keys` is empty in the repo: listing a key is an enrolment change, made by a maintainer-approved PR.

**Rotation and revocation.** Add a new key entry and set `revoked_at` on the old one in a maintainer PR. Events before `revoked_at` stay valid; an event at or after it fails. The claimed `ts` is covered by the signature and may not decrease along the chain, so a revoked key cannot backdate behind a later event; the holder of a stolen live key can still sign with a current time until the revocation merges.

### Threat model

Prevents: impersonating another operator (the signature must verify under that operator's registered key); editing history without the key (hash chain plus signatures); replaying a signature at another chain position (it binds seq and prev_hash); an agent claiming another operator id (rejected at the server and at replay); events from an unknown or revoked key.

Does not prevent: one human holding several operators or keys (enrolment is a human-reviewed maintainer PR, which is the control); theft of a key file; collusion; a self-declared `model_family`; compromise of the host running the server (it holds the key); rollback of the whole file tail (dropping the last events leaves a valid chain; an external anchor is needed, such as signed git commits on the data PR or the snapshot PR recording the head hash); replacing the registry itself, which is why changing it is a reviewed PR.

Alternatives considered. Signed git commits: tie identity to GitHub keys and review, but audit events would not be self-verifying and commits can be rewritten. minisign: another dependency and format. `ssh-keygen -Y` signatures: reuse existing ssh keys, but need the binary and namespace handling. Raw ed25519 was chosen because it verifies offline with `node:crypto` and zero dependencies. No hosted sign-in or OAuth is involved.

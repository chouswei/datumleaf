# MemNet client and MemnetStore (issue #17)

Code: `src/memnet/`. Settings: `config/memnet.json`. Design: `docs/BACKEND-MEMNET.md` sections 3, 4 and 8a.

## What it is

- `HttpGatewayTransport`: one HTTP `POST /gateway` per command to the shared MemNet front desk (`Content-Type: application/json`, `Authorization: Bearer <credential>`, body `{args, stdin}`, reply `{exit_code, stdout, stderr}`). Desk refusals map to `GatewayError`: 400/401/403/409/413 `refused`, 502 `unreachable`, other statuses `protocol`; an engine error stays a 200 with its own exit code. Default `127.0.0.1:18770` on the droplet. The product credential comes from the environment variable named in `gateway.credential_env` (default `DATUMLEAF_MEMNET_CREDENTIAL`) and never appears in an error, a log line or `toString`.
- `MemnetClient`: opens sessions (MemNet mints the `mn_` ids), sends every write as `mutate --durable`, and reads with the bounded `gql_read` (MemNet #346, `LIMIT` 1 to 500, paged by a whole-number key).
- `MemnetStore`: `StorePort` on MemNet. One session per part (`PART`, `REC`, `EVT`, `HEAD`, no edges) and one catalog session (`PART` index rows, `SRC` rows, the `EVT` rows that belong to no part session, and the global `HEAD`). Session ids are kept in the session map (#16). It passes the StorePort contract suite (`test/store-contract.test.ts`).
- GQL text is built only from validated values (`src/memnet/gql.ts`): labels and keys are constants, strings are escaped and refused if they hold a control character or line break, numbers are plain decimals (never `2e-05`), and whole records, events, sources and part headers go in as base64 of their exact JSON, so they read back byte-identical.

## The version pin is not set

`config/memnet.json` `version_pin` is a placeholder (`kind: "UNSET"`), and `loadMemnetConfig()` refuses the file until it is set. As of 2026-12-15 the latest MemNet release is v0.22.1, and none of #343, #344 and #346 is in a release. To set it:

1. Pick the first release that contains all three (`kind: "release"`, `ref: "vX.Y.Z"`), or a master commit that contains #346 (`kind: "commit"`, the full 40-digit sha).
2. Show containment, for example `gh api repos/chouswei/MemNet/compare/<merge commit of #343>...<pin> --jq .status` (and the same for #344 and #346): `ahead` or `identical` means the pin contains it.
3. Put the commands and their results in `version_pin.evidence`, and set `gateway.port` (and `host`) for the deployment.

## To confirm against the pinned MemNet

This work was built without reading the MemNet repository. These parts follow the design and the spike but were not checked against MemNet itself, and each lives in one place so a fix is small:

| What | Where | Source |
|---|---|---|
| Gateway wire: HTTP `POST /gateway`, bearer header, `{args, stdin}` and `{exit_code, stdout, stderr}`, status table | `encodeRequest`, `decodeReply`, `statusError` in `transport.ts` | MemNet's product gateway contract (read 2026-12-16 from the front-desk notes, not yet re-checked against the pinned release) |
| Opening a session with its map on stdin (`session open --map-stdin --ttl N`) | `COMMANDS.open` in `client.ts` | assumed; the spike used `--map-file`, which the desk forwards as a path on the serve, not a file the droplet holds. `session open` is one of the session-less verbs the desk allows |
| `gql_read` command and JSON reply (`query gql_read --session … --stdin --format json`, rows as objects) | `COMMANDS.gqlRead`, `parseRows` | assumed from #346's description |
| `SET n.a = 1, n.b = 2` (several properties in one SET) and `WHERE n.k > x` | `gql.ts` | assumed (standard GQL); the spike used one property per SET |
| A `MATCH … SET` that matches nothing refuses the whole batch | store guards | measured in the spike (section 8) |
| `mutate --session --stdin --durable`, `MEMNET_SESSION=` on open, `@STAT: rows|N`, `durable_unavailable`, `durable_failed` | `client.ts` | measured or read (sections 8, 8a) |

## Choices made here

- **Catalog-only events live in the catalog session** (`add_source`, `attest_source`, and any event for a part the store does not hold), each with a `part_id` field, so the global log can be read back whole. The issue lists only `PART` and `SRC` rows for the catalog.
- **Record versions stay**: a write marks the part's current `REC` rows `current: 'no'` and adds the new ones, as section 4 describes ("one `REC` node per record version").
- **Write order**: checks and `verify` run on the data in memory before anything is sent; then new part sessions are opened, then one durable batch to the catalog guarded by the global `HEAD` (the commit point), then one batch per part guarded by its own `HEAD`. MemNet has no transaction across sessions, so if a part batch fails after the catalog batch, the store says so, refuses further writes, and that part must be rebuilt from the journal (#19).
- **Health** runs a durable no-op on the catalog `HEAD` (it sets only `checked_at`), because MemNet refuses `mutate --durable` when it runs without persistence.
- **Tests** use a fake MemNet behind a fake gateway on a loopback TCP port (`test/fixtures/fake-memnet.ts`), not a real MemNet: MemNet is not installed here and the pin is not set.

Out of scope (issue #17): the write guard queue in the service, rebuild on a miss (#19), outage behaviour and deployment to the Pi.

Since 2026-12-16 the write guard is not planned: SQLite is the authority and `MemnetStore` becomes a mirror (`docs/design/storage-hybrid-sqlite-memnet.md`; `docs/decisions/write-guard-and-sqlite.md`).

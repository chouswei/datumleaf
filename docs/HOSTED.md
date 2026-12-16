# Hosted service: run it locally (issue #21)

Code: `src/service/http.ts` (server), `src/service/config.ts` (settings), `src/service/hosted-tools.ts`, `prepare.ts`, `submit.ts` (writes), `src/service/degraded.ts` (outages). Storage design: `docs/design/storage-hybrid-sqlite-memnet.md`.

## What it is

One HTTP server with two routes:

- `POST /mcp`: MCP over stateless streamable HTTP. Each request gets a fresh server and transport; there is no session id, and `GET` or `DELETE /mcp` is refused.
- `GET /healthz` (or `HEAD`): a JSON health report (below).

Tools:

- The 9 read tools, public, no credentials: `resolve_part`, `get_specs`, `compare_parts`, `search_by_spec`, `cite`, `list_parameters`, `get_source`, `explain_discrepancy`, `get_history`.
- Two write tools, signed by the contributor: `prepare_write` and `submit_write`. Only a key enrolled in `config/operators.json` that is not revoked (and is not a service key) may write. The service never holds a contributor's private key.

The local write tools (`edit_spec`, `add_part`, and the rest) are not exposed. `prepare_write` takes their names and arguments instead.

Storage: SQLite (`DATUMLEAF_DB`) is the primary store. A git checkout of the snapshot (`DATUMLEAF_SNAPSHOT_DIR`) is the read-only fallback. With MemNet on, each commit is mirrored to MemNet. Writes go to SQLite only, never to the snapshot checkout.

## Run it locally

Needs Node 22.16 or later (`package.json` engines): `node:sqlite` loads without a flag from 22.13, and the store uses `isTransaction`, added in 22.16. It prints an ExperimentalWarning, which is harmless.

```sh
npm ci
npm run build

# throwaway paths
T=$(mktemp -d /tmp/datumleaf-hosted-XXXX)

# seed SQLite from a git data checkout (this repo works); refuses a non-empty db
npx tsx src/cli/rebuild.ts --from-snapshot . --db "$T/datumleaf.db"

DATUMLEAF_DATA_DIR=. \
DATUMLEAF_SNAPSHOT_DIR=. \
DATUMLEAF_DB="$T/datumleaf.db" \
DATUMLEAF_PORT=0 \
node dist/service/http.js
```

It prints only its URL (port `0` picks a free port), for example `http://127.0.0.1:38643`. Stop it with Ctrl-C (SIGINT or SIGTERM): it stops accepting, lets requests in flight and queued writes finish (up to 10 seconds), then closes the stores.

The service refuses to start (exit 1) when `DATUMLEAF_DB` does not exist or holds no audit events: an empty database would take writes from seq 1 and fork the chain. Seed it first with `npx tsx src/cli/rebuild.ts --from-snapshot <dir> --db <file>`, as above. A missing file is not created. (The tests seed SQLite with `SqliteStore.importData` directly; the rebuild CLI does the same import and then checks that the log chains and replays.)

Settings (environment only; a bad value is reported by variable name and the process exits 2):

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `DATUMLEAF_DATA_DIR` | yes | | data root: `config/` (except `memnet.json`) and `vocab/` are read from here |
| `DATUMLEAF_DB` | yes | | SQLite file (the primary store) |
| `DATUMLEAF_SNAPSHOT_DIR` | yes | | git checkout of the snapshot, the read-only fallback |
| `DATUMLEAF_PORT` | no | `8787` | port, 0 to 65535 |
| `DATUMLEAF_BIND` | no | `127.0.0.1` | address to listen on |
| `DATUMLEAF_MAX_BODY_BYTES` | no | `1048576` (1 MiB) | largest request body |
| `DATUMLEAF_CHECK_EVERY_MS` | no | `10000` | how often the store health check runs |
| `DATUMLEAF_MEMNET` | no | off | `1` mirrors to MemNet, `0` or unset leaves it off |

A quick call (the reply comes as a server-sent event, so send both accept types):

```sh
curl -s -X POST "$URL/mcp" -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## A throwaway MemNet

`DATUMLEAF_MEMNET=1` reads `config/memnet.json` from the package root (the checkout or install the service runs from), not from `DATUMLEAF_DATA_DIR`. It holds the gateway host and port, and the name of the environment variable that holds the credential, `DATUMLEAF_MEMNET_CREDENTIAL`. Set that variable in your shell; the service never prints it, and this doc gives no value.

Today MemNet cannot be switched on: `version_pin` in `config/memnet.json` is `UNSET`, and `loadMemnetConfig()` refuses the file until it is set, so the service exits at start. How to set the pin, and what of the gateway is still to confirm against MemNet, is in `docs/MEMNET-CLIENT.md`. The spike scripts in `docs/spike/` started a throwaway `memnet serve` on 127.0.0.1 with a private state dir; they were not written for this service. Leave MemNet off for local runs; a MemNet outage never makes the service degraded.

## Writing: prepare, sign, submit

1. `prepare_write` validates one write and gives the event its place in the chain (seq, prev_hash, ts). Nothing is stored.

   ```json
   {
     "tool": "dispute",
     "key_id": "<hex sha256 of your enrolled public key>",
     "idempotency_key": "dispute-0001",
     "agent_attestation": { "operator_id": "...", "agent_label": "...", "model_family": "...", "model_id": "...",
                            "client_version": "...", "run_id": "run-1", "accessed_pdf_sha256": "<64 hex>" },
     "run_id": "run-1",
     "declaration": { "facts_only": true, "no_distributor_data": true },
     "dry_run": false,
     "args": { "target": { "spec_id": "..." }, "reason": "vandalism" }
   }
   ```

   `tool` is one of the local write tool names, and `args` are that tool's own arguments without the common fields. `dry_run: true` only validates and previews. The answer has `prepare_id`, `expires_at` (5 minutes by default), `key_id`, `event` and `signing_text`.

2. Sign the UTF-8 bytes of `signing_text` with your own ed25519 key, off the service, and encode the 64-byte signature as base64. With the PEM key file that `npm run keygen` writes:

   ```js
   import { createPrivateKey, sign } from 'node:crypto';
   const signature = sign(null, Buffer.from(signing_text, 'utf8'), createPrivateKey(pemText)).toString('base64');
   ```

3. `submit_write` with `{ "prepare_id": "...", "key_id": "...", "signature": "<base64>" }`. On success: `ok: true`, `effect: "applied"`, `audit_id` (the event's seq).

A rejected write has `ok: false`, `effect: "rejected"`, the messages in `validation.errors`, and two more fields: `error` (a code) and `retryable`. The one exception is `store_unavailable`, whose code is in `error_code` instead of `error` (the same field the local write tools use for it). `retryable: true` means the same step can succeed later without changing the request; `false` means something must change first (the request, the key, the signature, or a new prepare).

- `chain_moved` (retryable): another write took the seq first. Nothing was written. The reply carries `prepared`, a freshly prepared event: sign its `signing_text` and submit its `prepare_id`.
- `store_unavailable` (retryable, in `error_code`: `{"ok": false, "error_code": "store_unavailable", "retryable": true}`): SQLite is down and the service is degraded. Nothing was written or queued, and the prepare stays usable until it expires; try again later.
- `internal` (not retryable): an unexpected failure in the service. The reply says only `internal error`; the detail goes to the service's stderr, never to the client.
- Others: `invalid_request`, `unknown_key`, `key_revoked`, `service_key`, `wrong_key`, `bad_signature` (the prepare stays usable), `prepare_unknown` (never issued, long expired, or the service restarted: prepares live in memory), `prepare_expired` (retryable: prepare again), `prepare_reused`, `store_not_writable` (retryable), `rejected`.

The same `idempotency_key` from the same operator returns the original result and writes no second event.

## Degraded mode

A timer probes SQLite every `DATUMLEAF_CHECK_EVERY_MS`. If SQLite fails, the service is degraded until the probe passes again:

- Reads are answered from the snapshot checkout, and each answer carries `degraded: true` and `as_of` (the last seq of that snapshot).
- Every write is refused with `error_code: "store_unavailable"`, `retryable: true`.
- `/healthz` says so. Its fields: `ok`, `mode` (`normal` or `degraded`), `sqlite` (`{ ok: true }` or `{ ok: false, error: "sqlite_unavailable" }`, a fixed reason: the SQLite error text is never shown), `memnet` (`null` when MemNet is off, else `{ up }`), `head` (`last_seq`, `last_hash`), and, only when degraded, `degraded: true` and `as_of`.

```json
{"ok":true,"mode":"normal","sqlite":{"ok":true},"memnet":null,"head":{"last_seq":288,"last_hash":"26c5..."}}
```

If the health report itself fails, `/healthz` answers 503 with `{ "ok": false, "error": "health_unavailable" }`.

## HTTP errors

| Case | Status | Body |
|---|---|---|
| Body larger than `DATUMLEAF_MAX_BODY_BYTES` | 413 | `{ "ok": false, "error": "request_too_large", "retryable": false }` |
| Any other path | 404 | `{ "ok": false, "error": "not_found" }` |
| `GET`, `DELETE` (any method but `POST`) on `/mcp` | 405 | JSON-RPC error, code -32000, header `allow: POST` |
| A method other than `GET` or `HEAD` on `/healthz` | 405 | `{ "ok": false, "error": "method_not_allowed" }` |
| Body that is not JSON | 400 | JSON-RPC error -32700 |
| `accept` without both `application/json` and `text/event-stream` (from the MCP SDK) | 406 | JSON-RPC error -32000 |
| `content-type` other than `application/json` (from the MCP SDK) | 415 | JSON-RPC error -32000 |
| `/healthz` when the health report itself fails | 503 | `{ "ok": false, "error": "health_unavailable" }` |
| Internal error | 500 | JSON-RPC error -32603, message `Internal error` only (no detail) |

## Out of scope here

- Deploy, DNS, TLS and secrets: these go through Devicor on the owner's yes; see the deploy runbook once it lands.
- Rate limits: waiting on the #11 decision.

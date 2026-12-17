# Deploy runbook: droplet with the shared MemNet front desk (issue #23)

Status: **runbook text only. Nothing here has been run, and nothing is deployed.**

- **Every deploy, DNS, secret and Tailscale step in this file is done by Devicor, on the owner's yes.** Each step is written as what Devicor would run. No one else runs them, and agents never do.
- **No secret values appear here.** Variables are named, never given. Hosts and paths are placeholders such as `<domain>`; the `/srv/...` paths are suggestions.
- **Datumleaf runs no MemNet of its own.** It uses the **one MemNet front desk on the droplet** (the product gateway, `memnet-mcp --transport gateway`, shared by InkMirage products), and the MemNet services on the Pi(s) work behind that desk as a cluster. Datumleaf's client speaks HTTP to the desk only: it never connects to a Pi.
- It describes the service as built in **#19** (rebuild, PR #75), **#20** (outage, PR #76) and **#21** (hosted HTTP, PR #77). All three PRs are **merged into main**. Check every name below against the code on main before use.
- The nightly snapshot (**#22**) is still open: steps that depend on it are marked **PENDING #22**.

Storage model (`docs/design/storage-hybrid-sqlite-memnet.md`): **SQLite on the droplet is the authority**. Its `events` table is the journal: the signed, chained audit log, written in the same transaction as the records. **MemNet (behind the shared front desk) is a hot cache**, never on the write path: losing it costs warmth, not data, and it is refilled from SQLite. **Git (`snapshot` branch) is the published copy** and the last-resort rebuild source.

## 1. Droplet

### 1.1 Layout (suggested)

| Path | What | Variable |
|---|---|---|
| `/srv/datumleaf/app` | checkout of `main` at the release commit; holds `config/` and `vocab/`; built with `npm ci && npm run build` | `DATUMLEAF_DATA_DIR` |
| `/var/lib/datumleaf/datumleaf.db` (plus `-wal`, `-shm`) | the SQLite database: records, catalogue, revisions, and the journal (`events`) | `DATUMLEAF_DB` |
| `/srv/datumleaf/snapshot` | local checkout of the `snapshot` branch: the read-only fallback when SQLite is unavailable (degraded reads, writes refused) | `DATUMLEAF_SNAPSHOT_DIR` |
| `/srv/datumleaf/snapshot-job` | the nightly job's own clone, separate from the above (`docs/SNAPSHOT.md`) | PENDING #22 |
| `/var/backups/datumleaf` | local staging for backups before they go off the droplet (section 4) | |
| `/etc/datumleaf/env` | environment file, mode `0600`, owner root; values set by Devicor | |

Runtime: Node 22.16 or later, as `package.json` engines says (the SQLite store uses the built-in `node:sqlite`; CI uses Node 22). One dedicated system user, `<service-user>`, owns `/var/lib/datumleaf` and reads the rest. The disk must hold the database, its WAL and a backup copy; see the size estimates in the design note, section 6.

### 1.2 Environment (names only)

| Variable | Use |
|---|---|
| `DATUMLEAF_DATA_DIR` | required: the app checkout (config and vocab) |
| `DATUMLEAF_DB` | required: the SQLite file |
| `DATUMLEAF_SNAPSHOT_DIR` | required: the `snapshot` checkout |
| `DATUMLEAF_PORT` | default `8787` |
| `DATUMLEAF_BIND` | default `127.0.0.1`; keep it on loopback, behind the proxy |
| `DATUMLEAF_MAX_BODY_BYTES` | default 1 MiB |
| `DATUMLEAF_CHECK_EVERY_MS` | default `10000`: how often the store health check runs |
| `DATUMLEAF_MEMNET` | `1` turns the MemNet mirror on (needs `config/memnet.json`); `0` or unset runs on SQLite alone |
| `DATUMLEAF_MEMNET_CREDENTIAL` | the MemNet product credential in plain text; the name comes from `config/memnet.json` `gateway.credential_env`. Secret: only in `/etc/datumleaf/env` |
| `DATUMLEAF_GITHUB_TOKEN` | for `snapshot --publish` only, as `docs/SNAPSHOT.md` describes. Secret. PENDING #22 |

`config/memnet.json` already points the client at the front desk: `gateway.host` `127.0.0.1`, `gateway.port` `18770`, `gateway.path` `/gateway` (loopback on the droplet; the desk is never published). Before `DATUMLEAF_MEMNET=1`, `version_pin` must be set with evidence (`docs/MEMNET-CLIENT.md`). That is a PR the owner merges, not an edit on the droplet. The service refuses to start a MemNet client while the pin is `UNSET`. The desk has its own pin, `pinned_version` for the `datumleaf` product in the desk's `gateway.json`; the desk refuses Datumleaf with HTTP 409 if the MemNet services' version differs from it.

### 1.3 Service

Runbook text for Devicor:

```sh
# as <service-user>, in /srv/datumleaf/app, at the release commit
npm ci && npm run build
```

A systemd unit, `/etc/systemd/system/datumleaf.service` (outline):

```ini
[Service]
User=<service-user>
WorkingDirectory=/srv/datumleaf/app
EnvironmentFile=/etc/datumleaf/env
ExecStart=/usr/bin/node dist/service/http.js
Restart=on-failure
RestartPreventExitStatus=2
NoNewPrivileges=true
ProtectSystem=strict
PrivateTmp=true
ReadWritePaths=/var/lib/datumleaf
```

The service listens on `DATUMLEAF_BIND:DATUMLEAF_PORT` and serves `POST /mcp` and `GET /healthz`. A start with a missing or bad variable prints only the variable's name and exits with status 2; `RestartPreventExitStatus=2` stops systemd from restart-looping on a config error that a restart cannot fix. `ProtectSystem=strict` makes the file system read-only, so `PrivateTmp=true` gives the service a writable private `/tmp` for SQLite's temporary files, and `ReadWritePaths` opens the database directory (the `-wal` and `-shm` files sit beside the database).

The hosted service (#21, once merged) refuses to start on a missing or empty database file. Seed a new database first, as `<service-user>`: `npx tsx src/cli/rebuild.ts --from-snapshot /srv/datumleaf/snapshot --db "$DATUMLEAF_DB"`, or restore a backup (section 4). Note the seq of the last event in the seeded or restored database; section 5 checks it.

### 1.4 Reverse proxy and TLS (outline)

- DNS: an `A` (and `AAAA` if used) record for `<domain>` to the droplet. Devicor, on the owner's yes.
- A proxy (Caddy or nginx) on 443 terminates TLS with an ACME certificate (Let's Encrypt) and forwards `/mcp` and `/healthz` to `http://127.0.0.1:8787`. Everything else: 404. Port 80 only redirects to 443.
- Proxy body limit no larger than `DATUMLEAF_MAX_BODY_BYTES`; do not buffer or rewrite the streamable-HTTP response.
- Firewall: inbound 443 and 80 only, plus Devicor's own admin access. `8787` is never open to the internet.
- Rate limits at the proxy are advisable (the wiki is open to writes); their values are the owner's choice.

## 2. MemNet: the shared front desk and the cluster

Datumleaf does not install, run or bind any MemNet process. There is no dedicated `memnet serve` and no product gateway on a separate Pi. What exists, run by Devicor for all InkMirage products:

- **The front desk** on the droplet: `memnet-mcp --transport gateway`, listening on `127.0.0.1:18770`, route `POST /gateway`. It is configured by the desk's `gateway.json` (root, mode `0600`, not in git). Datumleaf's client calls it with `Content-Type: application/json`, `Authorization: Bearer <credential>` and a body `{args, stdin}`.
- **The MemNet services on the Pi(s)**, a cluster behind the desk. The desk picks the backend for each new Datumleaf session and keeps that session on it. Datumleaf never names a Pi.

Datumleaf's part, all Devicor's step on the owner's yes:

- A `products.datumleaf` entry in the desk's `gateway.json`: its backends (the cluster), a `pinned_version` equal to the MemNet services' version, and one credential entry holding only the **SHA-256 digest** of the bearer. One gateway restart picks it up. The entry is inert until Datumleaf switches on.
- The plain bearer in `/etc/datumleaf/env` as `DATUMLEAF_MEMNET_CREDENTIAL` (mode `0600`, owner root), and nowhere else: not in git, a log or a PR.
- The MemNet services need `MEMNET_PERSIST=full`, `MEMNET_SAVE_ON_EXPIRE=1` and `MEMNET_RELOAD_EXPIRED=1` (`config/memnet.json` `server_settings`; `docs/BACKEND-MEMNET.md` sections 8 and 8a). They are set once for the shared services; check that they hold before Datumleaf switches on. `MEMNET_MAX_SESSIONS` is shared too: it must stay well above the part count, and at the cap an old session may be evicted or a new one refused. In the hybrid that costs a reload or a refused open, not data.
- The desk owns sessions it placed. Datumleaf opens its own sessions through it (`session open`), and sees only those in `session list`. Another product's session is refused to it with HTTP 403.
- Exact `gateway.json` fields and the hash format: the desk's `product-gateway-contract.md` in MemNet. This runbook does not guess them.

The MemNet state on the Pi(s) is a cache: it is not backed up (section 4).

## 3. Network

- The desk binds the droplet's loopback; Datumleaf reaches it at `127.0.0.1:18770`. No Tailscale rule is needed for Datumleaf, and nothing of Datumleaf's opens a port to a Pi. The desk's own link to the Pi(s) (tailnet, its ACL) is the desk owner's.
- Datumleaf's client is never given a Pi address, so it cannot bypass the desk.

## 4. Backups

| What | How | Where |
|---|---|---|
| **SQLite database** (`DATUMLEAF_DB`; includes the journal, the `events` table) | an online, consistent copy, never a plain file copy of a live WAL database | off the droplet |
| file journal | only if the owner keeps one beside `events` (design note, open question 1); copy the same way | off the droplet |
| MemNet state on the Pi | **not backed up**: a cache, rebuilt from SQLite (section 6) | |
| `snapshot` checkout, app checkout | not backed up: re-cloned from GitHub | |

Runbook text, at least daily and before every deploy (frequency is the owner's choice; a lost droplet disk loses the writes since the last off-droplet copy):

```sh
sqlite3 "$DATUMLEAF_DB" ".backup '/var/backups/datumleaf/datumleaf-<utc-date>.db'"
sqlite3 /var/backups/datumleaf/datumleaf-<utc-date>.db "PRAGMA integrity_check;"   # expect: ok
sha256sum /var/backups/datumleaf/datumleaf-<utc-date>.db > /var/backups/datumleaf/datumleaf-<utc-date>.db.sha256
# then copy both files, encrypted, to <backup-target> (off the droplet; Devicor's choice), and prune old copies
```

`VACUUM INTO '<file>'` is an alternative to `.backup`. A DigitalOcean volume or droplet snapshot is an extra layer, not a replacement. **Restore drill**, once after the first deploy and then regularly: fetch a copy, check its sha256 and `integrity_check`, make a scratch copy of it, start a second instance against the scratch copy with `DATUMLEAF_MEMNET=0` on another port, and read `/healthz` (`head.last_seq` should match the backup's last event). MemNet must be off and the file must be a scratch copy because the health probe writes to the database's `meta` table, and with MemNet on that instance would mirror into the production Pi.

Nightly snapshot to `snapshot`: **PENDING #22**. The command exists (`npm run snapshot`, `docs/SNAPSHOT.md`) but reads the git store, not SQLite; scheduling it and refreshing `/srv/datumleaf/snapshot` (`git pull --ff-only` after each owner merge) wait for #22.

## 5. Checks after deploy

1. `systemctl status datumleaf` is active; the log shows the URL and no problems. Node's `ExperimentalWarning` for `node:sqlite` is expected and harmless.
2. `curl -s http://127.0.0.1:8787/healthz` returns `ok: true`, `mode: "normal"`, `sqlite.ok: true`, a `head` whose `last_seq` equals the seq expected from the seeded or restored database (section 1.3; a low or zero value means the service opened the wrong or an empty file), and `memnet.up: true` when `DATUMLEAF_MEMNET=1` (`null` when off).
3. `curl -s https://<domain>/healthz` gives the same through the proxy, with a valid certificate. Any other path gives 404; `GET /mcp` gives 405.
4. An MCP client lists tools on `https://<domain>/mcp`: the read tools plus `prepare_write` and `submit_write`, and no local write tools.
5. From outside: `<domain>:8787` and `<domain>:18770` do not connect. From the droplet, a `POST http://127.0.0.1:18770/gateway` without a bearer gives HTTP 401, and with the Datumleaf bearer a `version` call answers.
6. MemNet is a cache: stopping the front desk briefly (or making it refuse Datumleaf) leaves `mode: "normal"` with `memnet.up: false`, and reads and writes still work. After it is back, `memnet.up` returns to `true` (catch-up), or Devicor runs `npx tsx src/cli/rebuild.ts --db "$DATUMLEAF_DB" --hot`. That needs `tsx`, a devDependency (installed by a plain `npm ci`, not by `npm ci --omit=dev`), and the MemNet credential variable loaded in the operator's shell.
7. The first backup ran, reached `<backup-target>`, and passed the restore drill (section 4).

## 6. Rollback

Take a backup (section 4) **before** every deploy; it is the rollback point for data.

- **Code**: check out the previous release commit in `/srv/datumleaf/app`, `npm ci && npm run build`, restart. If the new release changed the SQLite schema, the old code may not read it: restore the pre-deploy backup instead, and tell the owner which writes since then are lost before doing so.
- **MemNet** (bad pin, desk refusing with 409, Pi fault, Pi lost): set `DATUMLEAF_MEMNET=0` and restart; the service runs on SQLite alone. When the desk and its cluster are healthy again (Devicor's side), set `DATUMLEAF_MEMNET=1`, restart, and refill with `rebuild.ts --hot` or let parts load on demand. No data is lost.
- **SQLite lost or corrupt**: the service turns degraded by itself (reads from the `snapshot` checkout with `degraded: true` and `as_of`; writes refused with `store_unavailable`). Stop it, restore the newest off-droplet copy to a new file, check sha256 and `integrity_check`, point `DATUMLEAF_DB` at it, start, run section 5. With no usable copy, last resort: `npx tsx src/cli/rebuild.ts --from-snapshot /srv/datumleaf/snapshot --db <new-file>`, which loses every event after the last merged snapshot. That choice is the owner's.
- **Front desk entry**: remove or revoke `products.datumleaf` in the desk's `gateway.json` (restart the desk); the service falls back as for MemNet above. **DNS or proxy**: restore the previous record or proxy config.

## 7. Not decided here

Disk size and droplet plan; backup frequency and target; whether a file journal is kept beside `events`; MemNet hot-set size against the shared cluster's `MEMNET_MAX_SESSIONS`; the `version_pin` (issue #51; no evidence in this repo that any MemNet release contains #343, #344 and #346, so it stays `UNSET`); proxy rate limits. All are the owner's, with Devicor. The 2026-12-13 plan (MemNet on a Pi over Tailscale, reached directly) is replaced by the shared front desk on the droplet.

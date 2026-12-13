# Datumleaf

Datumleaf is a free, open, community- and agent-editable dictionary of cited electronic part specifications, served over MCP: every value carries min/typ/max with units, its test conditions, and the manufacturer datasheet it came from (sha256, page and table), and records move from `extracted` to `checked` to `verified` through independent checks. **No warranty:** a state such as "verified" is an evidence level, not a guarantee, and the manufacturer's datasheet always governs. Code is Apache-2.0 (`LICENSE`) and data is CC0-1.0 (`LICENSE-DATA`); both licence choices are pending legal review.

## Layout

- `sysml-models/` SysML v2 model, export backup of the SysMLEdge desk `datumleaf` (the desk is the working truth), `schema/` JSON Schema, `vocab/` parameters and units, `config/` policy, trust and host lists
- `data/` parts, sources and the hash-chained audit log (facts only, never PDFs)
- `src/core/` validator and promotion engine, `src/cli/` `npm run validate`
- `docs/DESIGN.md` is the contract for data and server jobs

```
npm ci && npm run typecheck && npm test && npm run validate
```

## Run locally (MCP server)

A local stdio MCP server: 9 read tools and 8 write tools (7 agent tools plus the maintainer-only `resolve_dispute`) over a Datumleaf data directory. It never touches the network and never pushes.

```
npx datumleaf --data .          # --data defaults to the current directory
npx tsx src/server/index.ts --data /path/to/clone   # from a source checkout
```

Claude Code (`.mcp.json`) or Cursor (`.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "datumleaf": {
      "command": "npx",
      "args": ["datumleaf", "--data", "/path/to/datumleaf-clone"],
      "env": { "DATUMLEAF_KEY_FILE": "/home/you/.config/datumleaf/operator.key" }
    }
  }
}
```

- Reads work on any branch. Every record carries `state`, the `disputed` overlay and a confidence block; `related` names the pcbparts calls to make next (`jlc_get_part`, `part_lifecycle`, `board_search`). The server does not call them and returns no distributor data.
- Writes are refused while the data directory is on `main`/`master` or a detached HEAD: `git switch -c work/<topic>` first. Each write appends a hash-chained event to `data/history/audit.jsonl`, updates the part/source file, re-validates with the core validator (rolling back if invalid) and makes one local git commit. Open a pull request yourself; the server never pushes.
- **Operator identity is a signing key, not a setting.** Create one: `npm run keygen -- --operator <your-id>` (writes `~/.config/datumleaf/operator.key`, mode 600, or the file in `DATUMLEAF_KEY_FILE`; prints only the public entry). Add that entry to `operators` in `config/operators.json` in a pull request; a maintainer approves it, so enrolling is not self-service. Every write is signed with your key and your operator id is the key's owner; an `agent_attestation.operator_id` that differs is rejected, and independence checks use the verified identity. Never commit the key file. See `docs/DESIGN.md` section 13.


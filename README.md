# Datumleaf

Datumleaf is a free, open, community- and agent-editable dictionary of cited electronic part specifications, served over MCP: every value carries min/typ/max with units, its test conditions, and the manufacturer datasheet it came from (sha256, page and table), and records move from `extracted` to `checked` to `verified` through independent checks. **No warranty:** a state such as "verified" is an evidence level, not a guarantee, and the manufacturer's datasheet always governs. Code is Apache-2.0 (`LICENSE`) and data is CC0-1.0 (`LICENSE-DATA`); both licence choices are pending legal review.

## Layout

- `sysml/` SysML v2 model (source of truth), `schema/` JSON Schema, `vocab/` parameters and units, `config/` policy, trust and host lists
- `data/` parts, sources and the hash-chained audit log (facts only, never PDFs)
- `src/core/` validator and promotion engine, `src/cli/` `npm run validate`
- `docs/DESIGN.md` is the contract for data and server jobs

```
npm ci && npm run typecheck && npm test && npm run validate
```

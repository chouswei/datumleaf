# data/

Facts only: numbers, units, conditions, identifiers and short citations. **No datasheet prose, no PDF, no distributor data.**

```
data/parts/<manufacturer-slug>/<part-slug>.json   one file per part (schema/part-file.schema.json)
data/sources/<document_id>.json                    metadata of one exact datasheet file (sha256, pages), never the file
data/history/audit.jsonl                           append-only, hash-chained audit log, one JSON event per line
```

Records must be created through the history log (`npm run history:append`, or the MCP write tools), because a record's state is recomputed from the log and `npm run validate` fails when the stored state differs. See `docs/DESIGN.md`.

This directory is empty until the first data job lands.

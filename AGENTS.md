# Agent rules: SysMLEdge mode

- The SysMLEdge desk `datumleaf` is the working truth for the SysML model. `sysml-models/` is the export backup of that desk.
- PRs never edit the model directly: not `sysml-models/`, and there is no `sysml/` copy any more.
- Model changes are staged on the desk and Saved only on the owner's yes. The backup is refreshed by an export PR (a byte-identical export of `models/datumleaf.sysml`).
- A code PR that needs a model change writes the delta to `docs/sysml-delta-*.md` (headed "SysML delta for the desk (not applied)") for the Keeper to stage. Do not apply it.
- Known wrinkle: the header comment inside `sysml-models/models/datumleaf.sysml` still says "SOURCE OF TRUTH for the model". That is outdated; fix it on the desk (a later staged change), then re-export. Do not edit it here.
- The validator reads `sysml-models/models/datumleaf.sysml`. Pending desk literals are tolerated with a warning (`PENDING_DESK_LITERALS` in `src/core/validate.ts`).
- Never commit anything under `ds/`, PDFs or other binaries.

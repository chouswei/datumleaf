# Contributing to Datumleaf

Datumleaf is an open dataset of **facts** from manufacturer datasheets (voltage references, ADCs, power monitors): numbers, units, conditions, and where each one is printed. It is not a copy of datasheets. States are evidence levels, not guarantees, and the manufacturer's datasheet governs.

## How to contribute

- **Facts only.** Numbers, units, conditions, part identifiers, and a short citation. No datasheet prose, figures, graphs, whole tables, or images.
- **Cite every record**: the source file's `sha256`, the PDF page, the table id and the row label (`quote` at most 200 characters, row label at most 120).
- **Never commit a PDF** or any other binary. CI rejects them. Sources are metadata plus the hash of the exact file you read.
- **Manufacturer sources only.** Use the manufacturer's own URL. No Digi-Key, Octopart/Nexar, Mouser, LCSC, JLCPCB/EasyEDA, SnapEDA or similar data, fields, descriptions or datasheet mirrors.
- **Data edits** go through the MCP write tools (which append to the audit log and keep state replayable) or a pull request that does the same. `npm run validate` must pass.
- **Schema, vocabulary, units, policy and code** change through human pull requests only.
- **Only the owner merges.** Open a PR; do not push to `main`.

## Contributor promise

By contributing you promise that:

1. **Facts only.** You record factual specifications and short citations, not creative text.
2. **Lawful access.** The facts come from a manufacturer document you accessed lawfully: public from the manufacturer, no login, paywall or technical measure bypassed, no confidentiality agreement.
3. **No distributor or aggregator data.** You took or derived nothing from distributor or aggregator catalogues, including their parametric fields, descriptions or datasheet mirrors.
4. **No copied expression.** You pasted no datasheet prose, figures, schematics, graphs, whole tables, PDFs or images. A quotation is a row label plus at most 200 characters.
5. **No confidential material.** Nothing comes from an NDA, pre-release, leaked or internal document, or from non-public employer information.
6. **Licence grant.** To the extent you hold rights, you dedicate the contribution under CC0 1.0 (or, where that is impossible, grant everyone an irrevocable, worldwide, royalty-free, non-exclusive licence for any purpose), and waive or agree not to assert moral rights where the law allows. Credit comes from the record's source and history, not from a licence condition.
7. **Your responsibility, including your agents.** You are responsible for everything made with your account, tokens and agents: edits, **checks and verifications** your agents make, and the attestation they submit. The `model_family` an agent declares must be truthful, because promotion rules count distinct operators and families. You will not run several identities to confirm your own work. Automated or bulk edits must be flagged.
8. **Accuracy.** Contributions may be wrong and carry no warranty. Check the manufacturer's datasheet before safety-critical use.
9. **Removal.** The project may hide or remove any contribution at any time. A valid infringement notice leads to removal, and repeat infringers are closed out.
10. **Your data.** Your operator id, edit times and history are published in the audit log.
11. **Trademarks.** Manufacturer and part names identify products only and imply no affiliation.

## Licences (pending legal review)

- Data and contributions: **CC0-1.0** (`LICENSE-DATA`).
- Code: **Apache-2.0** (`LICENSE`).
- Schema and vocabulary: **CC0-1.0**.

Both choices are **pending** the lawyer list. Open legal items:

- TI and ADI terms, including automated retrieval by agents.
- Taiwan moral rights (Art. 21) and whether a CC0 dedication works.
- EU database right on the compilation.
- Liability of a "verified" label, and the wording of the disclaimers.
- Naming operators in the public audit log (privacy, deletion requests against an append-only log).
- Takedown and purge of git history.
- Which legal entity runs the service.

## Defaults (set by the manager, changeable by the owner)

- The nightly snapshot lands on a `snapshot` branch via pull request, never on `main`.
- The state label stays **"verified"**, with a no-warranty disclaimer: states (`extracted`, `checked`, `verified`, `disputed`) are evidence levels, not guarantees, and the manufacturer's datasheet governs.

See `docs/DESIGN.md` (once merged from the foundation PR) for the data contract.

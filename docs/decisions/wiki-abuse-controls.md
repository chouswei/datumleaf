# Decision: anonymous edits, and spam and vandalism controls for the hosted wiki

Issue: #11. Decided by the owner on 2026-12-15, who took the recommended option for each question below.

Context: `docs/BACKEND-MEMNET.md` section 7a says anyone, people or agents, edits through the hosted service, and each contributor signs their own events with their own key. `docs/DESIGN.md` section 13 says a key enters `config/operators.json` only by a maintainer-approved PR, and the threat model relies on that review. This document records the choices that the hosted write path (#13) and the hosted transport (#21) build on. It builds nothing.

## Summary

| Question | Decision |
|---|---|
| 1. Anonymous edits | Not allowed. Every write is signed by an enrolled, non-revoked key. |
| 2. Key enrolment | Maintainer PR only at launch. Self-serve enrolment with probation is a later follow-up. |
| 3. Rate limits | Caps by role on untrusted keys; trusted operators and maintainers are exempt. The values are still to be set by the owner. |
| 4. Revert | A maintainer may revert any edit; a trusted operator may revert their own edits and edits by untrusted keys. Mass revert is maintainer only and comes later. |
| 5. Enrolment and the git registry | `config/operators.json` stays the only registry, changed by reviewed PRs. |

What this means for the dependent issues: #13 and #21 can be built as written, since both already accept only enrolled, non-revoked keys. #21 gains the caps in section 3. The revert change in section 4 is a separate small code change.

## 1. Anonymous edits

**Decision: not allowed. A write needs a signature from an enrolled, non-revoked key.**

Options considered:

- **A. Key required (chosen).** Every event stays signed, so the hash chain, the independence rules and the threat model in `DESIGN.md` section 13 hold unchanged. Newcomers need a key first, which slows the very first edit.
- **B. Unsigned proposals.** Anyone could submit an unsigned proposal, shown only as `unverified` until a signed editor adopts it. This needs a second write path outside the signed chain, a review queue and its own storage, and it is the cheapest route for spam. It would add work to #13 and #21.

Why A: the evidence states and the independence rules assume that every event has a verified signer. Self-serve enrolment (section 2, later) is the intended way to lower the barrier, rather than unsigned edits.

## 2. Key enrolment

**Decision: maintainer PR only at launch. Self-serve enrolment is a follow-up and needs its own issue.**

Options considered:

- **A. Maintainer PR only (chosen for launch).** Today's rule (`DESIGN.md` section 13). It keeps one human review per key, which is the control the threat model names against one person holding many keys. It is slow for a wiki.
- **B. Self-serve with probation (follow-up).** A newcomer generates a key locally and sends the public key with a proof-of-possession signature over a challenge from the API. The key is accepted under probation limits (section 3) into a pending list kept by the service. The nightly snapshot PR (#22) carries the new keys into `config/operators.json` together with the events they signed, so CI replays them against the registry they need, and the owner reviews both in one PR. The API would read keys through one lookup that covers both the registry and the pending list, so #13 needs no rework if lookups go through a single function.
- **C. Invite codes.** A maintainer hands out one-time codes that enrol a key on use. It is lighter than a PR per key, but every newcomer still waits on a maintainer.

Why A now: it unblocks #13 and #21 with no new work. B can be added later without changing them.

## 3. Rate limits

**Decision: caps by role. They apply to keys that are neither trusted operators nor maintainers in `config/trust.json`.**

Values: the owner said the caps can be higher than the first proposal (about 60 writes an hour per key and about 30 edits a day per part). The numbers are placeholders until the owner sets them:

| Limit | Untrusted key | Probation key (only if self-serve enrolment is added) | Trusted operator or maintainer |
|---|---|---|---|
| Writes per key per hour | `TBD` (above 60) | `TBD`, lower than an untrusted key | no cap |
| Writes per key per day | `TBD` | `TBD`, lower than an untrusted key | no cap |
| Edits on one part per day, from all untrusted keys together | `TBD` (above 30) | counted in the same total | no cap |

Once set, they are starting values to tune from the journal when real traffic exists.

Options considered:

- **A. No caps at launch.** Enrolment by PR is the only control. A runaway agent or a stolen key could flood a part before anyone notices.
- **B. Caps by role (chosen).** Catches runaway agents and stolen keys without slowing trusted bulk work, such as imports.
- **C. The same caps for everyone.** Simpler, but slows the owner and trusted imports for no gain in safety.

Where it lives: the API (#21) enforces the caps, counting accepted writes per key and per part from the journal, so the counts survive a restart. A capped write is refused before anything is prepared or journaled, with a retryable error that says when to try again. #13 needs no change.

## 4. Revert and vandalism

**Decision: a maintainer may revert any edit. A trusted operator may revert their own edits and edits made by untrusted keys. Mass revert by key and time window is maintainer only and comes with the moderation tools (phase 5 of `BACKEND-MEMNET.md` section 11).**

Options considered:

- **A. Today's rule.** A maintainer reverts anything, and a trusted operator reverts only their own edit (`src/server/write.ts` `revertEdit`, `src/core/promotion.ts` replay check).
- **B. Trusted operators also revert untrusted edits (chosen).** It spreads cleanup beyond maintainers while keeping a trusted operator's edits revertible only by themselves or a maintainer.
- **C. Anyone reverts.** Wiki style, but it invites revert wars and lets a single key undo checked values.

`dispute` stays open to every enrolled key, as now, so anyone can flag vandalism (`reason: vandalism`) for a maintainer or trusted operator to act on.

Follow-up work, not in this document:

- The revert rule changes in two places that must agree: `revertEdit` in `src/server/write.ts` and the revert check in `src/core/promotion.ts` replay.
- Mass revert: a maintainer-only tool that emits one `revert` event per affected record for a given key and time window, used together with revoking that key in `config/operators.json`.

Note: `config/trust.json` lists no maintainers or trusted operators yet, so at present nobody can revert an edit or resolve a dispute. Adding the owner's operator is a separate config PR.

## 5. How enrolment fits the git-reviewed registry

`config/operators.json` stays the only key registry, and it changes only through reviewed PRs. With maintainer-PR enrolment nothing changes. If self-serve enrolment is added later, keys accepted by the service are written into the registry through the nightly snapshot PR (section 2, option B), so the registry in git always holds every key that signed an event in the published log. Roles in `config/trust.json` are still granted only by a maintainer PR.

## Model

No model change. This document records a policy; the code changes it leads to will say whether they need a desk delta.

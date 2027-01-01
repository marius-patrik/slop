# Paper fix 6 — DF scope model: decision page (P0-2)

Date: 2026-12-28. Source: `slop-approval-packet-r5-2026-12-27-2346.md`
§3 item 6; `slop-df-harmonization-r4.md` §0.2 / P0-2.
Status: **awaiting Patrik tap. No silent default** — until tapped,
neither model wins and DF P0 scaffold stays blocked. Paper cannot
decide this; it can only make the choice exact. One page, then tap.

## The decision

DarkFactory-new's truth kernel currently exists as two different
designs under one name. Pick which one is real:

- **Option A (recommended): ADR-01 model wins.**
  `dfnew-adr-01-truth-kernel.md` DF-001/DF-003 is canonical;
  `dfnew-contracts.md` is regenerated from it.
- **Option B: contracts model wins.**
  `dfnew-contracts.md` §2/§4 is canonical; ADR-01 DF-001/DF-003 is
  rewritten down to it.
- **Amend:** name the change; a hybrid is a third model and must be
  written as one before it can be tapped — it does not inherit
  either doc's acceptance tests by default.

## The four divergences (all four, not just the name)

| Axis | A: ADR-01 | B: contracts |
|---|---|---|
| Scope label | five: `packaging-only \| local-verified \| fleet-live \| governed-live \| web-live`, structured `ClaimScope{label, environment, coverage, exclusions}` | binary: `Scope = "packaging-only" \| "live"`, no coverage/exclusions fields on the claim |
| Subject | 7-variant union: `repo_commit \| artifact \| deployment \| fleet \| prd \| run \| system`, each with its own binding fields (fleet carries n/N counts) | single repo subject: `{repo, head_sha, tree_sha, artifact_digests[]}` for every claim |
| P0 gate category | `kernel`, label `local-verified` | `kernel-internal`, label `packaging-only` |
| Freshness | `kernel` 7d, `packaging` 30d, `fleet`/`governed-e2e`/`web-ux` 24h | all rows 7d except `kernel-internal` 30d |

The dfnew alignment index flags only the category name (and caps);
it understates the divergence. Whichever option wins, the index's
harmonization list is corrected to name all four axes.

Knock-on, stated not hidden: evidence slots also differ per category
(e.g. ADR-01 `packaging` = `local-suite`+`sbom`; contracts =
`actions-run`+`sbom`+any-of registry/consumer readback; `governed-e2e`
slots differ likewise). The winning doc's slot table wins with it;
the regeneration below must diff slots explicitly, not carry them
over silently.

## Consequences

**Option A — five labels.**
- "Live" can never hide *which* live property was proven: fleet,
  governed, and web are different labels with different evidence.
  Binary scope is the exact mechanism ADR-01 identifies as causing
  #2718 (a name read as proof of a live property never established).
- Coverage + exclusions travel inside the claim record, so no
  projection can widen scope by rendering less (INV-F3); partial
  fleet convergence (`17/20`) is representable, binary green is not.
- Subjects match what claims are actually about: a deployment claim
  binds URL + deployed digest, a fleet claim binds counts +
  manifest digest — not a repo SHA standing in for both.
- P0's own gate is claimed truthfully as `local-verified`, never
  dressed as packaging. Freshness matches blast radius: live claims
  stale in 24h, local kernel evidence in 7d.
- Cost: more schema and verifier surface in P0 (structured scope,
  union subjects, per-category freshness); contracts §2/§4/§5.2
  regenerated; category table is versioned data either way, so the
  ongoing cost is small. No claims exist yet — migration cost is
  zero now and grows with every issued claim.

**Option B — binary.**
- Smaller P0: one scope enum, one subject shape, uniform freshness.
  Faster to scaffold; fewer verifier branches.
- `live` conflates fleet/governed/web into one word on every
  surface — the #2718 pattern rebuilt into the kernel that exists
  to prevent it. Coverage/exclusions would live in prose (`note`,
  gaps) that projections may drop.
- Deployment/fleet/PRD claims must be squeezed into a repo-SHA
  subject or wait for a schema change after claims exist — at which
  point old claims pin the old shape forever.
- P0 gate claimed as `packaging-only` though nothing is packaged:
  the kernel's first claim is a scope lie of exactly the kind it
  polices (ADR-01 DF-003 rejected this explicitly).
- 30d freshness on local kernel evidence vs 7d on live rows is
  backwards relative to how fast each goes stale.

## Recommendation

**Option A.** The five-label model is the reason the truth kernel
exists; binary scope saves days in P0 and reintroduces the failure
the whole design is built against, in the one component that must
not have it. Harmonization r4 (C6, P0-2) and ADR-01 both recommend
A; no source recommends B — B survives only as an unregenerated
snapshot. If P0 size is the concern, cut categories (defer
`web-ux`/`fleet` rows), not label precision.

## Tap wording (r5 packet §5 tap 6, this page is its brief)

> DF scope model: **approve** = Option A, ADR-01 five labels +
> structured scope + subject union + `kernel` 7d canonical,
> contracts regenerated from it. **Amend** = state the change.
> **Reject** = Option B, contracts binary canonical, ADR-01
> rewritten down. Until tapped: no DF P0 scaffold, neither doc
> cited as canonical.

## On tap, paper changes (same lane, before scaffold)

1. Losing doc amended/regenerated; winner marked canonical with
   tap date. Slot-table diff shown explicitly (see knock-on above).
2. `dfnew-alignment-index.md` harmonization item 1 corrected to
   all four axes and marked resolved; open decision 2 closed.
3. Category table v1 frozen as tapped (names, labels, freshness,
   subject kinds) — later changes are new table versions, old
   claims judged under their pinned version.
4. A8 wording lock (`slop-paper-fix5-p0a-amendments-2026-12-28.md`)
   reads its unissuable list from the tapped category table.
5. Grep done-test: no remaining `kernel-internal` (if A) or no
   remaining five-label/`ClaimScope` text (if B) outside this page
   and supersession notes.

Not decided here: P0 storage mode (PGlite vs server Postgres),
cap numbers, hardware path — separate taps (r5 §5 taps 6/15);
this page unblocks only the scope model.

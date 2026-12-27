# darkfactory-new — pre-build alignment index (2026-12-27)

Status: **proposed, pending Patrik ADR approval. No build started.**
Plan: `docs/PLAN.md` (P0 truth → P1 PRD/gates → P2 sandbox → P3 fleet/Dockflow → P4 self-hosting).

## Documents (8,464 lines)
- `dfnew-prd.md` (757) — 60 testable requirements, non-goals, cut order, maturita
- `dfnew-contracts.md` (1,052) — exact schemas, 25-function registry, 47 error codes
- `dfnew-adr-01-truth-kernel.md` (2,216) — DF-001..021 claim/evidence/verifier/ledger/identity/registry/Postgres
- `dfnew-adr-02-prd-gates.md` (1,318) — DF-101..113 PRD compiler, G0–G3, derivers, reconciler
- `dfnew-adr-03-execution.md` (1,234) — DF-201..209 sandbox, local-only gateway, caps, secrets, egress
- `dfnew-adr-04-surfaces-selfhost.md` (989) — DF-301..307 surfaces, Dockflow, slop seams, fleet, self-hosting
- `dfnew-scaffold-agent-rules.md` (468) — Bun/TS stack, repo layout, agent lanes, CI gates
- `dfnew-risks-spikes.md` (430) — 12 kill risks, falsifiable spikes S0.1–S5.1

Total ADRs: 21+13+9+7 = **50**.

## Locked (not re-asked)
Containers; local-only models (no silent API fallback, unrepresentable in schema);
reuse GitHub identity; factory inside Dockflow; all surfaces one registry;
caps default adjustable hard-stop; seed = factory builds itself;
factory writes gated (dashboard expose-all D4 does not transfer);
merge/publish/spend human-only — no such registry function exists.

## Cross-track harmonization (proposed, pending ratification)
1. P0 gate category: ADR-01 names it `kernel`, contracts `kernel-internal`.
   Canonical proposed: **`kernel`**; contracts rename on ratification. Same semantics:
   local-verified only, never dressed as packaging/live.
2. Cap defaults: ADR-01 1800s/200k tokens/2 retries/2 parallel/net-none;
   ADR-03 tokens_in 400k. Proposed harmonized default: **1800s, 200k total tokens,
   2 retries, 2 parallel, network none** — Patrik numbers still open, blocks P2 not P0/P1.
3. `governed-e2e` unissuable under reused identity (independence) until second
   identity/GitHub App — stated scope, not hidden. App trigger in DF-202/DF-007.
4. Stack Bun/TS now, executor isolated for Rust port; trigger defined, not date.
5. Slop seams conditional on slop ADR approval; P0 does not depend on slop.

## Approval order for Patrik — SUPERSEDED list

**SUPERSEDED as a tap list (2026-12-28, r5 §3 fix 1): do not tap from here. The one canonical tap list is `slop-alignment-index.md` §2 (20 taps, build gate = tap 14).** Below is provenance only.

Dfnew groups map to canonical taps 6 (DF-001..021), 15
(DF-101..113 + wholesale), 16 (DF-201..209), 7/12/17 (DF-301/302/
304–307), 18 (DF-303 last). Original groups, provenance only:
1. DF-001..021 truth kernel (blocks P0) — esp. categories+freshness, scope labels
2. DF-101..113 PRD/gates — esp. seed PRD scope P0–P1 exact + STAGE (recommended)
3. DF-201..209 execution — esp. local-model hardware (s002 no-POST), cap numbers
4. DF-301 surfaces; **DF-302/304/305/306/307 PROVISIONAL-UNTIL-P0-EVIDENCE**
   (rot freeze 2026-12-28, paper fix 7 — banner + unfreeze gate in
   `dfnew-adr-04-surfaces-selfhost.md`; re-tap only against P0 as-built.
   Hidden_files only until Patrik-approved repo sync.)
5. DF-303 slop seams last, with slop approval
6. PRD + contracts + scaffold wholesale after ADRs

## Open decisions (inventory; tap order = canonical index §2)
1. Claim categories v1 incl. `kernel`? freshness 7d/30d/24h? (P0)
2. Scope labels: five vs binary packaging/live (P0)
3. Seed PRD scope (P1)
4. Local-model hardware: fix s002 / qualify desktop-Mac / revisit local-only (P2 entry)
5. Cap numbers (P2)
6. Dockflow = target or parallel (P3, already open)
7. Maturita demo lock date; CERMAT dates/subjects unverified
8. Non-blocking: Docker vs Podman, GitHub App timing, ledger anchor home,
   PGlite vs server Postgres day one, vault, designated humans beyond Patrik

## Impasse
Alignment done to design level. Next step is Patrik tapping the
canonical list (`slop-alignment-index.md` §2); no build before that,
mirroring slop gate.

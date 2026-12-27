# slop + darkfactory-new — r6 paper fixes synthesis (2026-12-28)

Status: **paper only, no build, nothing presented to Patrik.**
Gate unchanged: no build either project until Patrik explicitly
approves every ADR (per-ADR recorded sub-taps) + separate build-gate
tap per project, last. Verdict unchanged in strength: **no known
blocker in read set ≠ can't-do-better**; ADR bodies not all re-read,
same-model review only (TAP-01).

## Lanes (exclusive scopes, all landed)
- A slop packet: `slop-r6-canonical-tap-list-2026-12-28.md` (440) —
  TAP-01..35 one numbering, T1–T5 first-class, surfaces/eject before
  gates, tomorrow re-priced (Sitting 1 TAP-01..07, 60–90 min),
  checker≠author+evidence+repo-sync per item, self-certifiable
  done-tests downgraded to "drafted", 10 sittings ≈10–13 h,
  security ADRs split, count proof 29+1 slop / 50 DF = 80, ID sets
  identical to source headings. r5 packet supersession pointer added.
- B df truth: `dfnew-r6-truth-fix-report.md`; contracts regenerated
  to ADR-01 (1132), ADR-01 amended (2742). P0-1,2,3,5–8,10–15 fixed
  on paper (identity-bound verifier, producer derivation, category/
  policy pinning, verdict recomputed, full-event digest, canonical
  bytes stored, five scope labels, `kernel` canonical, NT-49..86).
  P0-4 live issuability = Patrik tap, not scoped down. P0-9 anchor
  signing holder = tap.
- C df execution: `dfnew-r6-execution-fix-report.md`; ADR-03 R6-1..13,
  ADR-02 DF-109. B-P0-1..9,11 fixed on paper (digest-bound manifest,
  mount no-widening, argv verify fresh container, allow_read restored,
  actor classes + MCP read-only P0–P2, local defined+pinned, one Caps
  schema aggregate, exfil combination law, GitHub resource-bound,
  host git sandboxed). B-P0-10 issuability tap; B-P0-12 closed by B.
- D df schedule: `dfnew-r6-schedule-fix-report.md` (321); scaffold
  contradictions fixed (611), maturita retimed honestly (Tier A/B
  10/7 only, 5:00 live withdrawn, Tier C paper-only honest 5:00),
  packet proof 50/50 DF-301 restored, cap = per-task aggregate,
  no durations ⇒ no date licensed.

## Cross-lane residuals (next paper round, bounded)
1. DF build-gate tap missing from canonical index — lane A TAP-35
   covers it; `dfnew-alignment-index.md` still needs insertion/renumber
   pointer to TAP list (index lane, not done r6).
2. Cap definition propagation: ADR-03/PRD/alignment must match
   per-task-aggregate (lane D) + one Caps schema (lane C); numbers
   placeholder-unratified, probe-gated, block P2.
3. ADR-04/DF-301 mirror actor-class R6-5; PRD §11 16-min arc →
   reference; fallback arc §3 5:00 withdrawal; maturita §0/§8.2 +
   Q&A re-check; DF-only arc unwritten.
4. Durations still nonexistent — next paper step before any date.
5. Repo copies: r6 docs pushed this round (see push record below);
   checker≠author must verify blob match, authors don't self-certify.

## Patrik taps (in order, from TAP list)
TAP-01 same-model review accept/name external · TAP-02 gate
definition (blocks collecting approvals) · TAP-03 spike charter ·
TAP-04 repo-copy sync rule · TAP-05 tier-C pre-accept · then
staffing/priority/arc/rung/annex/ADR sub-taps · TAP-34 slop build
gate · TAP-35 DF build gate. Plus issuability (identity/App vs
scope-down) inside truth taps. Nothing here authorizes build.

## Push record
Filled by integrator after push; blob-match verified per file.

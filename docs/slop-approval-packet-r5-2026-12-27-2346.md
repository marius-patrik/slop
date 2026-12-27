> **SUPERSESSION POINTER (2026-12-28, r6 fix lane A) — read first.**
> Tap list, tap numbering, sitting/tomorrow pricing, and §3
> done-test wording in this file are superseded by the single
> canonical list: `slop-r6-canonical-tap-list-2026-12-28.md`
> (TAP-01..35; T1–T5 = TAP-01..05; build gates TAP-34/35 last,
> separate per project; 10 sittings, 90-min cap). Do not tap or
> present from this file, from `slop-alignment-index.md` §2, or
> from public repo copies until repo-copy sync (canonical TAP-04)
> is tapped, executed, and checked by a lane ≠ author. §3 items
> 1, 2, 5, 7 below are downgraded to "drafted" (self-certifiable
> done-tests, r6 P0-5); item 8 is not closed by its findings list
> (r6 P1.8 closure rule in canonical §6). Coverage claim is "no
> known blocker in the read set", not can't-do-better. Body below
> is provenance, unchanged. Verdict unchanged: **not ready to
> present as can't-do-better; no build authorized.**

# slop (+dfnew) approval packet r5 — 2026-12-27 23:46

Status: **NOT READY TO SHOW AS CAN'T-DO-BETTER. No build authorized.**
Gate (Patrik): no slop build until he explicitly approves every ADR;
don't present until genuinely can't do better. This packet is the
internal readiness audit for that presentation, not the presentation.

Sources read (only these five, per assignment):
`slop-alignment-index.md` (599 lines), `slop-df-harmonization-r4.md`
(503), `slop-df-adversarial-r4.md` (254), `maturita-arc-unified-r4.md`
(426), `dfnew-alignment-index.md` (58). Total 1,840 lines.
Coverage limit: r2/r3 docs, contracts, and the 78 ADR bodies were
**not** re-read; claims about them are as reported by the five above.
Counts below grep-verified where noted.

Headline (as written 2026-12-27): design is close; approval surface
is not. Three tap lists disagree, substrate words still diverge
between slop/dfnew, staffing and preflight arithmetic are unresolved,
and the slop index itself declares itself superseded in part.
Presenting now would make Patrik ratify contradictions unseen —
approval theatre (harmonization K4).

**Update 2026-12-28 — §3 fixes 1–2 applied:** one canonical tap list
now lives in `slop-alignment-index.md` §2 (20 taps from §5 below,
DF-301 added to tap 7, reordered per r6 P0-2 so the build gate is
tap 14 after surfaces/deferrals — §5's gate-at-12 order below is
superseded too); synthesis/index/dfnew/
harmonization/adversarial/r3-grammar lists marked superseded in
place pointing there; r2/r3 delta folded into the index (header
supersession note deleted). §3 items 3–8 remain open — verdict
below unchanged: still NOT READY TO SHOW AS CAN'T-DO-BETTER.

---

## 1. ADR inventory — count, order, grouped by decision type

Verified totals: **80 decisions** = slop 30 + dfnew 50
(harmonization-r4:442). Slop: 28 existing ADRs + build gate + new
ADR-00 (slop-index:94-95). Dfnew: 21+13+9+7 = 50 (dfnew-index:16).
Harmonization bundles them into **16 bundles 0–15**
(harmonization-r4:451-466, grep-verified). Adversarial r4 proposes
an **11-tap** residual list instead (adversarial-r4:224ff).
Slop index §2 lists **30 one-by-one taps**; dfnew index lists 6
approval groups. Four orderings coexist — see §2.1.

### By decision type (grouping is this packet's; IDs as in sources)

| Type | Decisions | Count | Blocks |
|---|---|---:|---|
| Priority / build gate | slop build gate; harmonization bundle 0 (slop vs DF P0 vs Dockflow, builders, Percy, hard stop); adversarial tap 1 | 1+ | everything |
| Naming / public / license | ADR-04.10; bundle 1 (both repos) | 1+ | any push |
| Substrate (shared words) | bundle 2: annex C1–C8 `substrate/1` (hash, IR law, registry, envelope/exit, ledger, evidence, identity, daemon) | 8 clauses | both scaffolds |
| State ownership / storage | ADR-00 (new), ADR-03.5; DF-301 core, DF P0 storage mode | 3+ | slop scaffold, DF P0 |
| Kernel / DSL / IR | ADR-01.1, 01.3 (+r3 grammar C-EX), 01.2 | 3 | parser block |
| Exposure / registry / surfaces | ADR-04.6, 04.1, 04.7, 04.2, 04.3, 04.5, 04.4 (TUI out at L2), 04.8 eject; DF-302 | 9 | surface blocks |
| Verification / evidence / loss | ADR-03.0, 03.1, 03.2, 03.6; DF claim verifier, `slop-verify` reserved kind | 4+ | verify/claim code |
| Presets / adapters / seams (slop) | ADR-02.1, 02.2, 02.6, 02.7, 02.8 slice boundary; contracts amendments A1–A14 | 5+14 amdt | SnippetVault/lift |
| DF truth kernel | DF-001..021 | 21 | DF P0 |
| DF PRD / gates | DF-101..113 | 13 | DF P1 |
| DF execution | DF-201..209 (hardware, caps) | 9 | DF P2 entry only |
| DF fleet/self-host/migration | DF-304/305/306/307 | 4 | DF P3/P4 |
| Seams slop↔DF | DF-303 (last, rung-dependent) | 1 | seam code, not tomorrow |
| Scope-only deferrals | ADR-02.3, 02.4, 02.5, 03.3 Quint, 03.4 proof; DF P5 list | 5+ | nothing; anti-creep |
| Maturita | ADR-04.9; bundle 15; maturita-r4 §8 six open decisions | 1+6 | rehearsal scripting |

Order inside each track is dependency order (slop-index §2 #1–30;
dfnew-index approval order 1–6). Bundle order 0→15 preserves it.
Scope-only items (slop #26–30) ratify deferral, build nothing.

## 2. Remaining contradictions / impasses (r4 docs, cited)

### 2.1 Three tap lists contradict each other
Slop-index §2 + synthesis §4: build gate **first**. R3 preflight:
build gate **last**. Harmonization P0-6 + adversarial A5 both flag
it; adversarial says schedule wins, harmonization §6 supersedes.
Neither amendment has been applied to the source lists. Patrik
tapping from the wrong list approves build before priority/staffing.
(adversarial-r4:180-183; harmonization-r4 §3 P0-6.)

### 2.2 Slop index is partially superseded by its own header
"Read slop-r2-synthesis FIRST. It supersedes this index on schedule,
public repo, L2 expose, grammar, protocol naming, staffing"
(slop-index:3-6). So §2 defaults #8/#11/#20/#23 and §5 schedule
cannot be presented as current without the r2/r3 delta folded in.
This packet did not re-read r2/r3 — the fold-in is unverified here.

### 2.3 Substrate divergence (false harmonies, harmonization §0)
1. Hash: dfnew-contracts §0.3 claims "[shared with slop]" but
   specifies pre-r2 rules (generic `*_hash` removal, span-only
   semantic, `content_hash`). Same document, same field names,
   different digests possible. Fix = annex C1 + shared fixture.
2. DF truth scope: ADR-01 five labels + subject union + `kernel`
   7d vs contracts binary scope + repo-only subject +
   `kernel-internal` 30d. Dfnew-index flags only name+caps;
   understates four divergences. One DF doc is wrong; Patrik picks
   (P0-2). Until then "DF truth kernel" is not one design.
3. Evidence seam: `slop-verify` already in DF enum satisfying
   nothing vs DF-303 "add later as `verification-report`"; shapes
   don't map without a contract that doesn't exist yet (C6 draft).

Ledger genesis/digest/append law also diverge (C5 table);
DF `function.called` every-call contradicts its own registry table.

### 2.4 Staffing + schedule arithmetic (adversarial §2)
- Grammar: Annie+subagents, 2 tracks. Schedule: 4 builders +
  integrator. Both cannot be plan. Subagent lanes ≠ 4× throughput.
- Preflight "90 min" contains availability/trademark, license,
  1,271-line contracts freeze, naming sweep, F6 smoke, sealed
  fixtures, calendar — a prep day mislabelled (A2).
- Critical path (parser→kernel→store→daemon→CLI→GUI→MCP) has no
  cut; hard-10:00 cuts are all leaves. 11:15+preflight ≈ 12:45
  elapsed, fatigue unpriced.
- Dfnew: 50 ADRs, no per-phase duration; tap bottleneck is schedule.
- Three firsts: Dockflow (ratified) + DF P0 + slop day + museic
  ASAP, same builders/integrator/Patrik hours.

### 2.5 False-green residuals r3 created (adversarial §1)
Self-declared `slop.rung.json` (failure→plan by edit, badge green
with skipped-by-rung neutral); sealed-fixture independence theatre
(same model/prompts/integrator); count theatre (author-chosen
classes); GUI parity claim > gui-dom evidence; DF verifier checks
shape, producers supply truth, `governed-e2e` unissuable under
reused identity yet demo language implies governed-live; ledger
anchor proves post-anchor tampering only.

### 2.6 Security / public repo
First-push protection chicken-and-egg (hook arrives in push it
protects); repo state from earlier push attempt unknown in docs;
availability/license unchecked; dfnew has no LICENSE/SECURITY
decision; gitleaks ≠ PII/seed/path/token-fragment safety;
**stored prompt injection via SnippetVault MCP unaddressed** —
planted snippet + destructive opt-in tool in same session (A7).
DF: reused identity = full token scope, container ≠ boundary,
DNS exfiltration + host-gateway scope unspecified (B3).

### 2.7 Hardware / caps (blocks DF P2, not P0/P1)
Caps jointly impossible: 1800s × 20 tok/s = 36k output max vs
200k cap that can never bind; input re-send uncounted. Numbers
precede hardware. s002 no-POST since Oct 2026, repair unpriced;
desktop/Mac contention + Mac sleep; model provenance/digest
verification unverified. (adversarial §5, B1/B2.)

### 2.8 Maturita unknowns
Defense date/format/slot, subjects, submission deadline unverified
(CERMAT); arc timed 10:00→7:00→5:00 on assumed slot; Czech
narration + authorship sentence unapproved; demo-scope lock date
open; supervisor appendix decision open; packet public/private
open (maturita-r4 §0, §8). Combined arc needs both slop L2 and
factory beat; either slipping breaks it — slop-only fallback arc
not yet pre-written (adversarial P1).

## 3. What must still improve before "can't do better" (ranked, bounded)

Paper-only, no build. Each item has a done-test; stop when all pass.

1. **One tap list. — DONE 2026-12-28.** A5 applied: single ordered
   list in `slop-alignment-index.md` §2 (§5 below was its source;
   DF-301 added to tap 7); synthesis/index-round-1/dfnew/
   harmonization/adversarial/r3-grammar lists marked superseded in
   place, all pointing to index §2.
2. **Fold r2/r3 delta into slop index — DONE 2026-12-28** (schedule
   §5, public §3.3, expose §3.4, grammar/protocol/boundaries §3.12,
   staffing §3.2/§5 as unresolved tap 2). Header supersession note
   deleted because no longer true.
3. **Staffing truth (A1) + preflight re-price (A2) + critical-path
   cut (A3)** written into schedule; 11:15 claim kept or withdrawn
   explicitly. Done: named builders, prep day separated, slip rule.
4. **Substrate annex C1–C8 applied on paper**: DF contracts
   §0.3/§5/§6/§9 + slop ledger genesis amended; canonical fixture
   corpus with expected digests computed by throwaway script
   (labelled throwaway). Done: grep-clean, fixture digests exist.
5. **P0-A amendments A4/A6/A7/A8 drafted**: rung-change=Patrik tap
   + badge prints rung; first-push kit checklist (availability,
   LICENSE both repos, SECURITY, synthetic seed, local gitleaks
   pre-push, repo-state verified); MCP injection rule; DF claim
   wording lock. Done: each is a checkable line, not prose intent.
6. **DF scope model recommendation made tap-ready** (P0-2):
   five-label vs binary, one page, consequences. Patrik decides;
   paper can't. Done: decision page exists, no silent default.
7. **Slop-only fallback maturita arc pre-written** + P3/P4 ADRs
   marked provisional-until-P0-evidence (ADR rot freeze).
8. **Independent adversarial pass on the merged packet itself**
   (not by its author lane) — specifically hunting new false
   green in items 1–7. Done: findings list, P0s fixed or listed
   as Patrik taps.

Explicitly NOT required before presenting: spikes F6/F9/F1,
hardware probe, CERMAT dates, license choice itself — those are
taps/evidence after approval, and presenting them as open is
honest. Required is that nothing Patrik approves contradicts
another thing he approves in the same sitting.

## 4. Tomorrow-use (2026-12-28) vs quality — honest conflict

Patrik wants use tomorrow supporting maturita. Quality gate says
don't show until can't do better. Both cannot fully hold:

- **Minimal tomorrow path that doesn't break the gate:** decision +
  annex + spikes day (harmonization §5): taps block bundles 0–3
  only (~60–90 min), annex application on paper, F6/F9a/storage
  smokes, sealed fixtures committed, build-track choice last.
  Maturita support tomorrow = arc + metrics plan + Q&A bank
  (maturita-r4 §1/§3/§6) rehearsed as paper, numbers TO MEASURE.
  No scaffold, no push. This is usable tomorrow and honest.
- **Build tomorrow anyway:** hard-10:00 slop variant, preflight
  compressed into tap block, DF paper-only. Cost stated in docs:
  quality floor moved, 11:15 plan does not fit, critical-path slip
  eats rehearsal, rung/badge/injection P0s ship unfixed. That
  violates "approve every ADR first" unless Patrik taps all 30
  slop decisions + P0-A waivers explicitly, eyes open.
- **Parallel slop+DF build tomorrow:** the one option both r4 docs
  say falsifies both (same integrator/checkpoints, divergence
  baked into code). Not recommended at any quality level.

Recommendation: tomorrow = taps 0–3 + annex + spikes + maturita
paper rehearsal. Build day is the day after, chosen by tap.
If Patrik overrides, record quality-floor move in writing same day.

## 5. Exact tap-by-tap sequence — SUPERSEDED copy, canonical in index

**SUPERSEDED as a tap list (2026-12-28, r5 §3 fix 1): do not tap from here. The one canonical tap list is `slop-alignment-index.md` §2 (20 taps, build gate = tap 14).** Below is provenance only.

This section was the source of the canonical list (merges
harmonization bundles 0–15 + adversarial taps 1–11 + P0-A/B gates);
the index §2 copy governs, incl. DF-301 in tap 7. Original below,
provenance only. Each tap: **approve / amend / reject**.
Stop at first reject/amend invalidating downstream; don't collect
approvals past a broken dependency. Record each tap dated in the
track index (supersession, not edit). Estimated sitting: bundles
0–3 first (~60–90 min), rest can split across sittings; build
gate was tap 12 here; canonical index §2 moves it to tap 14,
after surfaces/eject + deferrals (r6 P0-2).

1. Priority this week: Dockflow vs slop day vs DF P0 (museic ASAP
   stands); Percy stays Dockflow? Builder count named.
2. Staffing truth A1: 4 named builders, or Annie+subagents 2-track
   re-priced schedule + independence claim downgraded.
3. Slop rung/day shape: L2 committed; prep-day + 11:15 vs
   hard-10:00 cuts incl. A3 critical-path cut; midpoint +
   rehearsal times booked.
4. Naming/public: `slop` (+`slop-lang` fallback), availability
   check, LICENSE MIT/Apache-2.0 for slop **and** dfnew,
   SECURITY stance, first-push kit A6.
5. Substrate annex C1–C8 as `substrate/1` (hash preimages, ledger
   genesis/digest/append, envelope/exit picks, `slop-verify`
   reserved-until-seam-1).
6. DF truth kernel DF-001..021: five scope labels vs binary,
   categories incl. `kernel`, freshness 7d/30d/24h, subject union,
   P0 storage mode (PGlite vs server Postgres).
7. Slop ADR-00 daemon + ADR-03.5 storage (as amended by annex).
8. Slop kernel/DSL/IR: ADR-01.1, 01.3+grammar C-EX, 01.2.
9. Exposure/registry: ADR-04.6/04.1/04.7; MCP destructive opt-in
   + injection rule A7; rung-change tap rule A4.
10. Verification/evidence: ADR-03.0/03.1/03.2/03.6 + honesty
    rules; DF claim wording lock A8.
11. Presets/adapters/seams: ADR-02.1/02.2 narrowed claim, 02.6,
    02.7, 02.8; contracts amendments A1–A14 freeze.
12. **BUILD GATE** (slop): scaffold authorized, rung L2, hard
    stop, publish per tap 4. Nothing builds before this tap.
13. Surfaces/eject: ADR-04.2 GUI floor, 04.3, 04.5, 04.4 TUI-out,
    04.8; DF-302 Dockflow contract.
14. DF PRD/gates DF-101..113: seed scope P0–P1 exact + STAGE.
15. DF execution DF-201..209 minus numbers: hardware path tap
    only with B1/B2 probe data; caps unnumbered until then.
16. Fleet/self-host/migration DF-304/305/306/307 (provisional
    until P0 evidence).
17. Seams DF-303 last, only with slop rung known.
18. Scope-only deferrals, one tap: ADR-02.3/02.4/02.5, 03.3,
    03.4; DF P5; framework/harness/model later-not-dead.
19. Maturita: one arc, Czech narration, authorship sentence,
    slop-only fallback, demo lock date when CERMAT known.
20. Dockflow target-vs-parallel + GitHub App timing (blocks P3).

Partial ratification = no scaffold for unratified track. Amend
inside a tap re-opens only dependent taps.

---

Verdict restated: **not ready to present as can't-do-better.**
§3 items 1–2 done 2026-12-28; items 3–8 are bounded paper work;
after them, index §2 is the presentation. Until then, tomorrow-use
= §4 minimal path only.

---

## Addendum 2026-12-28 — paper fixes 7–8 landed, verdict unchanged

- Item 7 DONE (paper): `slop-only-fallback-arc-r6-2026-12-28.md`
  (trigger/switch-back rules, 10/7/5 scripts, tier-C paper-only arc
  for correlated slop+factory slip). P3/P4 provisional marking DONE
  in hidden_files: DF-302/304/305/306/307
  PROVISIONAL-UNTIL-P0-EVIDENCE banners + unfreeze gate in
  `dfnew-adr-04-surfaces-selfhost.md`, `dfnew-alignment-index.md`,
  `dfnew-prd.md` §7.4/§7.5; DF-306 honesty rules excepted (adopted
  as maturita discipline). Public repo copies NOT yet marked —
  sync is Patrik tap T4 in the adversarial pass.
- Item 8 DONE as findings list: `slop-packet-adversarial-r6-2026-12-28.md`
  (independent lane, same model — declared). It finds new P0s in
  this packet itself: bundled taps vs "approve every ADR" gate,
  build gate before surfaces tap, §4 tomorrow arithmetic, unbounded
  pre-approval spikes, self-certifiable §3 done-tests. P0s fixed
  there where paper-only (fallback tier C, freeze scope) or listed
  as Patrik taps T1–T5 / presentation blockers.
- Verdict restated, unchanged: **not ready to present as
  can't-do-better; no build authorized** until §3 items 1–6 land
  and adversarial P0-1..P0-5 dispositions are resolved.

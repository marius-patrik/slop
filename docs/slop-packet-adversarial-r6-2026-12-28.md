# Independent adversarial pass on merged packet r5 — r6 (paper fix 8)

Date: 2026-12-28. Subject: `slop-approval-packet-r5-2026-12-27-2346.md`
(262 lines), specifically its §3 items 1–7 done-tests and §5 tap list.
Also read: `slop-df-adversarial-r4.md`, `slop-df-harmonization-r4.md`
§6–8, `maturita-arc-unified-r4.md`, `dfnew-alignment-index.md`,
dfnew-adr-04 headings/banners, master-checklist sync top.
**Not re-read:** the 78 ADR bodies, r2/r3 docs, contracts — same
coverage limit the packet declares for itself. Findings about ADR
*contents* are therefore out of scope; findings about the packet's
own logic, arithmetic, and done-tests are in scope and checked.

**Independence honesty (finding 0):** this pass is a different lane
from the packet author, but same model family, same prompts style,
same integrator — exactly the sealed-fixture weakness adversarial-r4
§1.2 names. It can find inconsistencies; it cannot certify
independence. Item 8's done-test ("findings list, P0s fixed or listed
as Patrik taps") is met by this file; the stronger claim "packet is
now can't-do-better" is **not** established by this pass and must not
be quoted as such. Residual: Patrik accepts same-model review, or a
genuinely external reviewer is named — that is a tap (T1 below), not
paperwork.

Verdict: packet's diagnosis is sound; its cure list (§3) and tap list
(§5) contain new false-green surfaces of the same kinds it flags.
**Still not ready to present as can't-do-better.** P0s below are
either fixed in this lane (marked FIXED-HERE) or listed as Patrik
taps / presentation blockers. Nothing here authorizes build.

---

## P0 — would make Patrik ratify a contradiction or a fiction

### P0-1. "Approve every ADR" vs 20 bundled taps — gate undefined
Packet gate (header): no build until Patrik "explicitly approves
every ADR". §5 then compresses 80 decisions into 20 taps; tap 6 alone
is DF-001..021 (21 ADRs), tap 14 is DF-101..113 (13), tap 11 includes
contracts amendments A1–A14, tap 5 annex C1–C8. Harmonization §6
says the opposite explicitly: "One-by-one tapping all 80 is approval
theatre; batch by dependency bundle." Both cannot be the gate. As
written, Patrik tapping §5 either violates his own gate or performs
21-ADR approvals in one tap — K4 approval theatre with better
numbering. **Disposition: Patrik tap T2** — define gate: bundle tap
with per-ADR checklist initialled (bundle = sitting grouping, each
ADR individually recorded approve/amend/reject), or amend the gate
wording. Until tapped, §5 must not be presented as satisfying
"every ADR".

### P0-2. Tap order builds before deciding what is built
§5 tap 12 is BUILD GATE; tap 13 (GUI floor, CLI, MCP, TUI-out, eject,
DF-302) comes **after** scaffold authorization. L2's defining surfaces
are undecided at build start — the Dash Live failure shape (build,
then discover surface expectations). Similarly tap 3 commits rung/day
shape before taps 5–11 define substrate/kernel/presets scope the day
must contain, and tap 1 chooses priority before tap 2 establishes
staffing capacity to execute any priority. Packet §2.1 correctly
killed build-gate-first; §5 reintroduces build-gate-before-surfaces.
**Disposition: presentation blocker** — reorder (surfaces/eject and
scope taps before build gate; staffing before priority, or merge
1+2) or explicitly scope tap 12 as "scaffold for taps 5–11 only,
surfaces unbuilt until tap 13". Paper fix, no Patrik decision needed
to reorder; the reordered list then needs his tap as a whole.

### P0-3. Tomorrow path arithmetic repeats the sin it flags
Packet §2.4/A2: 90-min preflight is really a prep day. Packet §4 then
offers "taps block bundles 0–3 only (~60–90 min)" — bundles 0–3
(harmonization §6) = priority + naming/public + substrate annex
C1–C8 + **truth kernel DF-001..021 incl. five-vs-binary scope model**.
That is the single hardest decision in the packet (§3 item 6 needs
its own one-pager) inside a 60–90 min block with three other bundles.
Either the estimate is fiction or bundle 3 gets rubber-stamped.
Also §4's "bundles 0–3" vs §5's tap numbering (taps 1–6 ≈ bundles
0–3 + staffing + rung) invites tapping from the wrong list — §2.1's
exact hazard, recreated inside the packet. **Disposition:
presentation blocker** — §4 re-priced honestly (bundles 0–2 tomorrow,
bundle 3 its own sitting; or state 3–4 h) and one numbering system
used throughout.

### P0-4. Spikes before approval = scaffold by accretion, unbounded
§4 minimal path runs "F6/F9a/storage smokes, sealed fixtures
committed" before build gate. Packet never defines spike boundaries:
where spike code lives, whether it may be kept, who deletes it, what
"throwaway" means when the spike passes. §3 item 4's fixture-digest
script is "labelled throwaway" — a label, not a mechanism; a passing
spike is the most keepable code there is. Without a pre-agreed
delete-or-adopt tap, tomorrow's spikes become the scaffold the gate
was meant to precede, with ADR approval retrofitted around running
code. **Disposition: Patrik tap T3** — spike charter (location
outside both repos, deletion date, adopt = explicit tap after ADR
approval, digests recomputed by kept code not inherited).

### P0-5. §3 done-tests are self-certifiable (items 1, 2, 4, 5)
- Item 1: "grep shows one canonical list" — grep proves text exists,
  not that presentation uses it, and not that **public repo copies**
  (slop/dfnew docs already pushed; harmonization pushed to both
  repos per checklist sync 2026-12-28) carry the supersession.
  Fixing hidden_files only manufactures a new divergence: canonical
  list in a private folder, stale lists public. Same for item 4
  (annex applied to hidden_files contracts ≠ repo contracts) and
  item 7's provisional banners (FIXED-HERE with repo-copy warning
  written into the banner itself).
- Item 2: done = "supersession header deleted". Deleting the warning
  is checkable; completeness of the r2/r3 fold is not — the folder
  can pass its own test by removing the evidence it was incomplete.
- Item 4: fixture digests computed by a throwaway script written by
  the spec's own lane prove the script agrees with itself. One
  implementation's output enshrined as golden vectors is how two
  divergent implementations later both "pass" against their own
  ancestor. Needs a second independent implementation or
  hand-computed minimal vectors, disagreeing-or-agreeing on record.
- Item 5: "each is a checkable line, not prose intent" — checkable
  ≠ checked; no checker, date, or evidence location named.
**Disposition: presentation blocker** — each §3 item gets
checker ≠ author lane + evidence location + repo-copy sync step, or
its done-test is downgraded in wording to "drafted".

### P0-6. Fallback arc correlated failure (item 7, this lane's own work)
Slop-only fallback assumed factory slips, slop stands. Likeliest slip
cause (staffing/integrator/Patrik-hours, adversarial §2) hits both.
**FIXED-HERE:** `slop-only-fallback-arc-r6-2026-12-28.md` §0/§6 adds
tier C paper-only arc + trigger/switch-back rules + forbidden
wording. Residual tap: Patrik pre-accepts tier C as acceptable
outcome (fallback §7.3), else lock-day pressure upgrades wording.

### P0-7. Provisional marking scope inconsistency (item 7)
Packet tap 16 freezes DF-304/305/306/307 but tap 13 ratifies DF-302
Dockflow contract — P3 work, same rot class, unfrozen; and DF-306
frozen wholesale would freeze the maturita honesty rules the arc
depends on. **FIXED-HERE:** freeze set = DF-302/304/305/306/307 with
DF-306 honesty-rules exception, unfreeze gate defined (P0 negative
tests + ledger replay + per-ADR re-tap), banners in
`dfnew-adr-04-surfaces-selfhost.md` (top + per-ADR),
`dfnew-alignment-index.md`, `dfnew-prd.md` §7.4/§7.5, pointer in
`maturita-arc-unified-r4.md`. Residual: public repo copies unmarked
until Patrik-approved sync push (P0-5).

## P1 — real, not presentation-blocking alone

1. **§1 table is not a partition.** Rows overlap (substrate 8 clauses
   + state 3+ + DF truth 21 double-count annex/kernel territory);
   counts sum past 80 with "+" everywhere. Fine as grouping, but
   presented beside "Verified totals: 80" it invites arithmetic the
   table can't support. Label rows overlapping.
2. **Item 3 "named builders" can be satisfied nominally.** Naming
   four subagent lanes creates names, not capacity (adversarial §2.7).
   Done-test should require measured throughput or the 2-track
   re-price, not a roster.
3. **Item 6 recommendation anchoring.** One-pager author = design
   lane that already recommended five-labels (harmonization §8.2);
   "consequences" framing will favour it. Mitigation: binary case
   written first / steelmanned, or Patrik reads contradiction table
   raw (K4 rule) before the recommendation.
4. **§5 sitting estimate unpriced.** "Bundles 0–3 first (~60–90 min),
   rest can split" — no total estimate for 20 taps/80 decisions;
   fatigue (adversarial §2.10) applies to tapping as much as
   building. State sittings + per-sitting cap.
5. **Tap 15 execution "minus numbers"** still bundles sandbox,
   identity, secrets, egress (DF-201..209) into one tap; B3/B4
   residuals hide inside it. Split security-bearing ADRs out.
6. **Tap 19 maturita last** but demo-lock/rung decisions (tap 3)
   depend on maturita slot/scope; circular dependency unmarked.
   Mark tap 3 provisional-until-tap-19 or move arc-shape earlier.
7. **Packet coverage limit vs verdict strength.** Packet read 5 docs,
   not 78 ADR bodies, yet §3 claims bounded completeness ("stop when
   all pass"). A contradiction inside an unread ADR body passes all
   eight items untouched. Wording should be "no known blocker in
   read set", not can't-do-better. This pass inherits the same limit.
8. **Item 8 recursion.** This file satisfies item 8's done-test while
   finding P0s in items 1–7 — proving the done-test was too weak:
   "findings listed" closes the item even when findings reopen the
   packet. Item 8 should close only when its P0s are fixed/tapped
   and a (same-model, declared) re-check confirms.

## Verified clean (checked, no finding)

- Line counts of the five source docs (599/503/254/426/58) exact.
- 80 = 30 slop (28 ADR headings grep-counted + ADR-00 + build gate)
  + 50 dfnew (21+13+9+7 headings grep-counted). "78 ADR bodies"
  consistent (28+50).
- 11:15 + 90 min ≈ 12:45 arithmetic correct.
- §2 contradiction citations spot-checked against adversarial-r4
  (A5 tap lists, P1 fallback/provisional) — accurate.

## Patrik taps created by this pass (in order)

- **T1.** Accept same-model adversarial review as item-8 evidence,
  or name external reviewer. (Blocks "can't-do-better" claim only.)
- **T2.** Gate definition: per-ADR recorded checklist inside bundle
  sittings, or amended gate wording. (P0-1)
- **T3.** Spike charter: location, deletion, adopt-by-tap. (P0-4)
- **T4.** Repo-copy sync: hidden_files fixes (canonical tap list,
  annex, provisional banners) pushed to public slop/dfnew repos, or
  repos explicitly labelled stale-until-sync. (P0-5/P0-7)
- **T5.** Tier-C paper-only arc pre-accepted as acceptable outcome.
  (P0-6)

Presentation blockers fixable on paper without Patrik: P0-2 reorder,
P0-3 re-price/renumber, P0-5 checker+evidence per §3 item, P1.1/1.4
labelling. Until P0-1..P0-5 dispositions land, packet verdict stands:
**not ready to present as can't-do-better; no build authorized.**

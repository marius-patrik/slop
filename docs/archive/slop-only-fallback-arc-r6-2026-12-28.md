# Slop-only fallback maturita arc r6 — pre-written (paper fix 7)

Status: **proposed, no build, nothing here is evidence yet** (2026-12-28).
Implements packet §3 item 7 (`slop-approval-packet-r5-2026-12-27-2346.md`
§2.8/§3.7) + adversarial-r4 P1. Companion to `maturita-arc-unified-r4.md`
(combined arc stays primary); this file is the pre-written switch, not a
second arc competing with it. Honesty rules inherited unchanged from
r4 §0/§4/§5: claim ladder, numbers = tool outputs, rung declared in
first minute, authorship sentence unprompted, recorded reality never
simulation.

## 0. When this arc fires (trigger, decided before it is needed)

Fire at **demo-scope lock** (date = Patrik tap, still open; CERMAT
date/format/slot/subjects still unverified) if **any** holds:

1. dfnew has not reached the phase the combined arc's never-cut beat
   needs (live negative test: mock/local evidence → typed refusal)
   in a rehearsal-measured run; or
2. dfnew beat exists but is unmeasured/unrehearsed (r4 rule:
   unmeasured beat does not go live — applies to the factory beat too); or
3. Patrik taps slop-only for scope/teachability reasons (F11 explain-back).

Non-triggers: a bad rehearsal day, a fixable bug inside the lock window,
preference for the simpler story after lock. Switching is a recorded
decision (date + which trigger + rung/phase at switch), not a drift.
Switch-back to combined arc after lock: only if factory beat passes
two clean timed rehearsals before defense **and** Patrik re-taps;
otherwise combined-arc wording stays retired for that defense.

**Correlated-failure warning (why tier C exists):** slop-only is not
independent insurance. The likeliest cause of the factory beat slipping
(staffing/integrator/Patrik-hours bottleneck, adversarial-r4 §2) hits
slop L2 with the same builders. If slop is below a demoable rung at
lock, tier C (§6, paper-only) fires — pre-written here so that outcome
is a plan, not an improvisation.

## 1. Thesis, re-framed without the factory beat

One sentence, said in minute one with the rung:

> DarkFactory (paper, pin `d576ec8f`) showed agents can build software
> inside deterministic process + human gates — and showed its own
> failure mode: a green claim the evidence didn't support (#2718).
> The factory successor that makes that lie unrepresentable is **not
> what I am demoing today** [say why, one clause, §5]; slop proves the
> same discipline at language level, where I can show it end-to-end:
> declare once, surfaces agree, loss is refused not hidden.

Boundaries, exact wording discipline:

- **Old DarkFactory** — paper subject, pin, not extended, not demoed
  live (records/screenshots only, dated, SHA visible).
- **darkfactory-new** — named as successor **design**, phase actually
  reached stated, no live claim, no "governed/live/self-hosting"
  wording (adversarial A8 lock applies verbatim in fallback). One
  bridge slide max (§2 beat 6); it earns no demo time it didn't build.
- **slop** — the demo. Standalone slice, own repo/daemon/ledger,
  plain-DOM GUI, declared rung (target L2 = GUI+CLI+MCP, no TUI,
  API off; actual rung at lock is the claim, lower rung = narrower
  wording same commit, never the L2 script read over an L1 system).
- **Dockflow** — cut entirely in fallback (≤20 s labelled bridge only
  if panel already exists; fixture panel as live = #2718 re-committed).
  Fallback exists to remove dependencies; Dockflow is one.

Forbidden in fallback (each would re-commit #2718): implying the
factory refusal was shown; showing dfnew screenshots/recordings as if
live; "the system" language blurring slop's ledger with dfnew's claim
kernel (shared concepts, not shared code — say so); any number not in
the evidence packet; rung/badge green without rung + skipped surfaces
printed (A4).

## 2. Demo script — 10:00 master (7:00 cuts ✂, 5:00 in §3)

Preconditions as r4 §1 (terminal+GUI open, synthetic seed only, packet
in second tab, offline beats first, fallback recording cued §5).
Every beat rehearsal-measured; unmeasured = recorded or cut.

| Time | Beat | On screen / action | Say (CZ draft) |
|---|---|---|---|
| 0:00–0:50 | Thesis + scope declaration — never cut | Title slide: paper title, pin `d576ec8f`, **fallback declaration line**: rung, "factory beat not demoed, důvod: …" | „Práce popisuje DarkFactory… měla jednu slabinu — žádná čísla. A systém jednu chybu, kterou jsem našel až auditem. Dnes ukazuju jazykovou úroveň téže disciplíny; nástupce továrny je návrh, ne dnešní demo." Authorship sentence here (r4 §0 draft, Patrik-approved wording). |
| 0:50–2:10 | **The lie (#2718)** — never cut | Records: acceptance jobs mock/local under live names; required checks before/after (`quality`, `verify-bound-issue`) | As r4 §1 beat 2, unchanged. This beat needs no successor code; it is the problem statement. |
| 2:10–3:20 | **Refusal as result, language level** — never cut (replaces factory negative test) | Live: `inc(by:-5)` refused identically on GUI/CLI/MCP, exit 3, typed reason on screen; SnippetVault empty-title refused exit 1 — two different refusal kinds, named | „V nástupci továrny má být živé tvrzení z mocku nevydatelné — to je návrh, dnes ho neukazuju. Co ukazuju: stejný princip v jazyce. Odmítnutí je typovaný výsledek se důvodem, ne tiché selhání ani falešná zelená." |
| 3:20–5:00 | **Declare once, surfaces agree** (Counter, declared rung) — never cut | `counter.slop` hand-declared, `expose=[gui,cli,mcp]` (or actual rung); `inc` via MCP → visible in already-open GUI; ledger line for the event shown | As r4 §1 beat 5 minus the refusal half (already shown): one declaration, three surfaces, one daemon, one ledger. |
| 5:00–6:20 | **Honest translation** (legacy.py) | Subset lifts bridged → emit TS; `eval`/named untranslatable refuses with loss report (construct+span+seam alternative); diacritic-drop sentence aloud if applicable | As r4 §1 beat 6, unchanged. |
| 6:20–7:20 | Dead knob + eject ✂eject live-build → recorded first | Unknown override refused (001) vs dead-knob fixture refused (002); ejected Counter builds/runs standalone, 0 slop imports, loss in `README.eject.md` | As r4 §1 beat 7, unchanged. |
| 7:20–8:00 | Bridge slide (only dfnew time) ✂to one sentence in 7-min | Pin → v0.291.x → successors diagram; dfnew phase reached + what its negative test *will* prove, labelled design | „Továrna je další krok: stejná vazba tvrzení–důkaz, o úroveň výš. Fáze dnes: X. Nic z toho dnes netvrdím jako hotové." |
| 8:00–10:00 | Limits + metrics + close — limits never zero | Limitations slide (§4); metrics one-pager (§3 metrics) left up for Q&A | „Co není dokázané: …" (§4). Close as r4: state/control outside model context was not enough; claims about state must bind to evidence — shown here at language level, factory level is the stated next step. |

Timing honesty: fallback is **not** the combined arc minus 90 s. The
refusal beat is weaker than the factory negative test (input refusal
≠ claim/evidence binding) and the script says so on stage (§2 beat 3
wording). Do not let rehearsal polish upgrade that sentence.

## 3. Cut orders + metrics subset

**10:00 → 7:00:** (1) eject live-build → recorded; (2) translation
traces → loss report only; (3) dead-knob 002 → 001 only; (4) bridge
slide → one sentence; (5) limits 120 s → 60 s (never zero).
**Never cut:** 0:50–3:20 (#2718 + refusal kinds) and 3:20–5:00
(surfaces agree).
**7:00 → 5:00:** translation → one sentence + loss-report screenshot;
eject → screenshot; bridge → dropped, dfnew named only in limits;
keep lie → refusals → Counter parity → limits. Below that: recorded
arc (§5) + live refusal beat only.
**Failure mid-demo:** r4 §2 rule verbatim (one 20 s retry narrated,
then recording, never debug live, never re-run-until-green).

Metrics: r4 §3.1 (old DarkFactory, descriptive) + §3.3 (slop, executed
values, per-class, seed+runtime paired) + §3.4 (rehearsal/F11)
unchanged. **§3.2 (dfnew) collapses to one line:** phase reached +
negative-test status `not demoed / not reached`, printed on the
one-pager — an absent row would hide exactly what fallback declares.
Targets are not results; `TO MEASURE` until executed; hand-typed
number = unverified number.

## 4. Limitations — fallback additions to r4 §4

Say r4 §4 items 1–5, 7, 8; item 6 (dfnew) replaced by:

6'. The factory successor is design at phase X; its central claim
(mock evidence cannot issue a live claim) is **argued, not
demonstrated**, in this defense. Slop demonstrates refusal/parity/loss
discipline at language level; that is evidence the discipline is
implementable, not evidence the factory kernel is correct. The two
share concepts, not code, so slop's green transfers nothing to dfnew.

Plus, unprompted if the switch was trigger 1/2: why the factory beat
is absent (schedule/scope, one clause, no blame theatre). Examiners
finding the absence themselves is the failure mode; declaring it in
minute one is the thesis working.

## 5. Recording, packet, Q&A deltas

Recording/packet: r4 §5 verbatim, with scope label
`slop-only-fallback / rung / date / SHA` on screen + filename; packet
contains no dfnew claim records (none demoed) and the §3 one-line
dfnew status; bridge diagram captioned design-not-demo.
Q&A: r4 §6 bank stands; answers 1, 5, 20, 21 change shape — own the
absence first ("factory refusal not shown today; here is the design
and the phase; slop refusal is what you saw"), never borrow the
combined arc's "you just saw the refusal live" line for the factory.
New hostile Q, pre-answered: „Didn't you just demo the easy half?" —
Yes, deliberately: scope = what is built, measured, and explainable
unaided (F11); the hard half is specified to ADR level, phase-gated,
and claiming it unbuilt would be #2718 again. That answer is only
available because the fallback was declared, not discovered.

## 6. Tier C — paper-only arc (neither beat demoable at lock)

Trigger: slop below demoable rung **or** F11 explain-back fails at
lock. Script (10:00, cuttable same ratios): thesis+pin (0:50) →
#2718 records (1:20) → old-DF metrics one-pager, window+n aloud
(2:30) → design response: claim/evidence binding + slop discipline as
**specified design**, diagrams labelled design, ADR counts stated as
specification size not achievement (2:30) → limitations r4 §4 full
(1:30) → roadmap with spike+kill criterion per item (1:20). No live
demo, no recording of unbuilt systems, screenshots only of real
records. Wording ceiling: "navrhl jsem a specifikoval", never
"postavil jsem" for successors. Tier C is a respectable defense of
the paper; pretending tier A/B from tier C evidence is not.

## 7. Open taps this file creates / depends on

1. Demo-scope lock date (needs CERMAT date/format first) — fires §0.
2. Fallback declaration wording (CZ) + authorship sentence — Patrik
   approves at rehearsal, script then exists in that language only.
3. Tier C acceptance in advance: Patrik taps that paper-only is an
   acceptable outcome, so lock-day pressure cannot upgrade wording.
4. Packet public/private + recording hosting (r4 §8.5, unchanged).

Nothing builds, records, or switches from this file alone.

# Maturita arc unified r4 — slop + darkfactory-new + Dockflow

Status: **proposed, no build, nothing here is evidence yet** (2026-12-27).
Supersedes competing arcs in slop ADR-04.9 / slop-r3 §4 / dfnew DF-306
where they conflict; keeps all three honesty rules.
Fallback: if the factory beat is absent/unmeasured at demo-scope lock,
`slop-only-fallback-arc-r6-2026-12-28.md` fires (pre-written, incl.
tier-C paper-only). DF-302/304/305/306/307 are
PROVISIONAL-UNTIL-P0-EVIDENCE from 2026-12-28 (rot freeze; DF-306
honesty rules adopted here regardless — see dfnew-adr-04 banner).
Sources: `slop-r2-synthesis.md`, `slop-r2-adversarial-audit.md` #11,
`slop-r2-verification-spikes.md` §6, `slop-r2-examples.md`,
`slop-r3-grammar-public-boundaries.md` §3–4, `slop-r3-schedule-scaffold.md`,
`dfnew-adr-04-surfaces-selfhost.md` DF-301…307, `maturita-plan.md`,
`maturita-strengthening.md`, `maturita-paper-extract.md`.

## 0. The one decision everything hangs on

**One arc. Thesis leads. Everything else is proof of one sentence.**

> DarkFactory (paper, pin `d576ec8f`) showed agents can build software
> inside deterministic process + human gates — and showed its own
> failure mode: a green claim the evidence didn't support (#2718).
> darkfactory-new makes that lie unrepresentable; slop proves the same
> discipline at language level (declare once, surfaces agree, loss is
> refused not hidden); Dockflow is only the window you look through.

Boundaries, said exactly this way if asked (r3 §3, DF-302/303):

- **Old DarkFactory** — paper subject, archived/survives untouched,
  not extended, not what is demoed live unless pin-reproduction chosen.
- **darkfactory-new** — factory successor, own substrate, phases P0–P5.
- **slop** — standalone slice, own public repo/daemon/ledger, plain-DOM
  GUI, committed rung **L2 = GUI+CLI+MCP** (no TUI, API off). Sibling,
  not factory component; adoption is a later spike, no mutual blocking.
- **Dockflow** — app/dashboard Patrik uses (React/Dockview, Percy
  builds, Annie coordinates only). Factory ships a *panel* into it
  (DF-302, last in P3). Dockflow is **never load-bearing for the
  thesis**: if panel is fixture/absent at defense, it gets ≤20 s as a
  labelled bridge or is cut. A fixture panel presented as live would
  re-commit #2718 in front of examiners.
- Shared today = shared **concepts** (one registry, ledger,
  claim/evidence, dead-knob/dead-surface refusal), **not shared code**.

Unknowns that must not be papered over: defense date/format/slot
length, chosen subjects, submission deadline — none verified in mined
sources (spring 2027 inferred). Script is built for **10:00, cuttable
to 7:00** (§2 cut order) and to 5:00 (§2.3). Narration: **Czech
recommended** (Czech gymnázium), English identifiers on screen, name
gloss once. Patrik/school confirm before rehearsal; script then exists
in that language only.

Authorship sentence, said unprompted, Patrik-approved wording at
rehearsal (draft): „Systémy vznikaly s AI agenty pod mým vedením;
návrh, rozhodnutí a obhajoba jsou moje, historie commitů a důkazů je
veřejná." Absence of the sentence is the risk, not its content.

**Claim ladder rule (DF-306.2 + slop-r2 §6):** every spoken/slide claim
carries scope + evidence ref on screen; numbers are tool outputs
captured at rehearsal, never hand-typed; if executed value misses
target, wording changes same commit. Scope at defense = whatever rung/
phase actually reached, declared in first minute. Slippage narrows
wording automatically — it never creates a credibility gap to hide.

---

## 1. Demo script — 10:00 master (7:00 cuts marked ✂)

Preconditions on screen before speaking: terminal + GUI already open,
seeded synthetic data only, evidence packet open in second tab,
network state known (offline-capable beats first, network beats last
and droppable). Every live beat measured in rehearsal; unmeasured
beat does not go live (r3 §4). Fallback recording cued (§5).

| Time | Beat | On screen / action | Say (CZ draft, ~words) |
|---|---|---|---|
| 0:00–0:50 | Thesis + gap | Title slide: paper title, pin `d576ec8f`, rung/phase declaration line | „Práce popisuje DarkFactory: agenti píšou kód, ale pořadí kroků, stav a schvalování drží deterministický proces a člověk. Práce měla jednu slabinu — žádná čísla. A systém jednu chybu, kterou jsem našel až auditem. Ukážu obojí." State rung/phase + authorship sentence here. |
| 0:50–2:10 | **The lie (#2718)** — never cut | Records, not memory: acceptance jobs mock/local under live names; required checks before/after (`quality`, `verify-bound-issue`) | „Tady systém tvrdil ,ověřeno živě', ale důkaz byl lokální mock. Jméno jobu neslo tvrzení, které důkaz neunesl. To je přesně selhání, před kterým měla práce varovat." |
| 2:10–3:40 | **Lie made unrepresentable** (dfnew) — never cut | Live negative test: issue live claim from mock/local evidence → typed refusal on screen; then same claim with real evidence ref + scope → accepted. Ledger replay line if time. | „V nástupci je tvrzení vázané na důkaz a rozsah. Zkusím vydat živé tvrzení z mocku — systém odmítne a řekne proč. Se skutečným důkazem projde. Zelená bez důkazu nejde zapsat." |
| 3:40–4:20 | Fleet honesty (#2727) ✂first in 7-min if dfnew <P1 | `n/N` report with ineligible breakdown (empty/archived/no-ref named, not silently skipped) | „Stejná disciplína na úrovni flotily: ne ,hotovo', ale n z N — a co je neeligible, je vypsané, ne schované." |
| 4:20–6:00 | **Declare once, surfaces agree** (slop Counter, L2) — never cut | `counter.slop` (hand-declared, `expose=[gui,cli,mcp]`); `inc` via MCP → visible in already-open GUI; `inc(by:-5)` refused identically exit 3; SnippetVault empty-title typed refusal exit 1; name the distinction | „Stejný princip o úroveň níž, v jazyce: jedna deklarace, tři povrchy — GUI, CLI, MCP — jeden daemon, jeden ledger. Agent přes MCP zvýší počítadlo, GUI to vidí. Záporný přírůstek odmítnou všechny povrchy stejně; prázdný titulek je jiný typ odmítnutí. Odmítnutí je výsledek, ne chyba navíc." |
| 6:00–7:10 | **Honest translation** (slop legacy.py) | Subset lifts bridged → emit TS; `eval` (or named untranslatable) refuses with loss report naming construct+span+seam alternative; diacritic-drop sentence out loud if applicable | „Překlad mezi jazyky: co jde, přeloží; co nejde, odmítne se zprávou o ztrátě. Nic se tiše neaproximuje — to by byl #2718 v jiném kabátě." |
| 7:10–8:00 | Dead knob + eject ✂eject live-build → recorded first | Unknown override refused (001) vs dead-knob fixture refused (002) — two different refusals; ejected Counter builds/runs standalone, 0 slop imports, loss declared in `README.eject.md` | „Parametr, který nic nedělá, je odmítnut stejně jako neznámý — ale jiným kódem. A výsledek jde vyhodit ven: samostatný kód bez slopu, ztráta deklarovaná." |
| 8:00–8:50 | Live loop / Dockflow bridge ✂whole beat if not earned | Only at earned rung: dfnew issue→interpretation→gates→plan→sandbox→draft PR→evidence→scoped claim (pre-run, gates clicked live), **or** Dockflow panel approving a plan against real daemon (DF-302 P3 gate). Fixture panel: show `source: fixture` label and say so, ≤20 s. Neither earned: bridge slide pin→v0.291.x→successors, 20 s. | „A takhle to vypadá jako celek — každá zelená má odkaz na důkaz a rozsah." / fixture variant: „Panel zatím běží na fixture datech, je to na něm napsané; smlouva je registr, ne panel." |
| 8:50–10:00 | Limits + roadmap + close | Limitations slide (§4, verbatim short form); metrics one-pager (§3) left on screen for Q&A | „Co není dokázané: …" (§4). Close: „Práce tvrdila: stav a kontrola patří mimo kontext modelu. Chyba #2718 ukázala, že to nestačí — i tvrzení o stavu musí být vázané na důkaz. To je to, co nástupci přidávají." |

## 2. Retime + cut orders (r6 retime, 2026-12-28 — supersedes r4 §2 and the §0 "cuttable to 5:00" line)

> History note (preserved, not deleted): r4 claimed this arc was
> "built for 10:00, cuttable to 7:00 and to 5:00", with a 7:00→5:00
> cut order keeping lie → negative test → Counter parity → limits.
> Adversarial r5 track C showed that 5:00 variant arithmetically
> impossible without cutting a never-cut beat or the limits floor.
> That claim is **withdrawn** below; the r4 text elsewhere (§0, §8.2)
> is superseded by this section until those lines are edited by
> their owner lane. PRD §11.1's separate ~16 min arc (1+2+1+3+2+5+2)
> is likewise superseded by this one arc; PRD must be replaced by a
> reference to here (noted in `dfnew-r6-schedule-fix-report.md` —
> this lane does not edit the PRD).

### 2.1 Tiers (consistent with `slop-only-fallback-arc-r6-2026-12-28.md`)

- **Tier A — combined** (this file §1): dfnew negative test (P0) +
  slop Counter L2 both rehearsal-measured. Real lengths: **10:00
  and 7:00 only. No 5:00 Tier A exists.**
- **Tier B — slop-only fallback** (fallback file §2): factory beat
  absent/unmeasured at scope lock. Real lengths: **10:00 and 7:00
  only** (its §3 5:00 line is subject to the same arithmetic —
  see §2.3; fallback file needs the same withdrawal by its owner).
- **Tier C — paper-only** (fallback file §6): neither beat demoable
  at lock. Real lengths: **10:00 / 7:00 / 5:00** (§2.4).
- No DF-only arc is pre-written yet: if slop slips but dfnew P0
  lands, that is an unwritten variant — residual, not a tier.
  Choosing a tier at scope lock is a Patrik tap; tier wording
  narrows same commit, never upgrades on rehearsal optimism.
- All beat durations below are **budget allocations from the §1
  master timings, not measurements**. A beat that runs longer in
  rehearsal eats support beats in cut order; it never eats
  never-cut beats or the 45 s limits floor. Unmeasured beat does
  not go live (r4 rule, unchanged).

### 2.2 Tier A arithmetic

Master 10:00 sums exactly: thesis/authorship 50 + lie 80 +
negative test 90 + fleet 40 + Counter 100 + translation 70 +
dead-knob/eject 50 + live-loop/bridge 50 + limits 70 = 600 s.

**Tier A 7:00 (420 s), explicit cut list** — never-cut beats stay
at master duration; support beats get only what is left:
thesis/authorship 50 + lie 80 + negative test 90 + Counter 100 +
limits floor 45 = 365 s, leaving **55 s total** for everything
else, allocated: translation loss-report only 25 + fleet one
sentence 15 + bridge slide 15. Cut entirely at 7:00: dead-knob/
eject live, live-loop/Dockflow beat beyond the bridge sentence,
translation traces, fleet report beyond one sentence. If rehearsal
shows any never-cut beat over master duration, the 55 s shrinks
first; below 0 s of support, 7:00 Tier A is also withdrawn rather
than compressed by assertion.

**Tier A 5:00: impossible, withdrawn.** Never-cut (lie 80 +
negative test 90 + Counter 100 = 270 s) + thesis/authorship/
rung declaration 50 + limits floor 45 = **365 s > 300 s**, before
any fleet/translation/eject/bridge narration. No cut order fixes
this without cutting a never-cut beat or the limits — the two
things this arc forbids.

### 2.3 Tier B arithmetic (slop-only)

Master 10:00 (fallback §2) sums: thesis/scope 50 + lie 80 +
refusal kinds 70 + Counter 100 + translation 80 + dead-knob/eject
60 + bridge 40 + limits/metrics 120 = 600 s.
**Tier B 7:00 (420 s):** thesis 50 + lie 80 + refusals 70 +
Counter 100 + limits 60 = 360 s, leaving 60 s: translation
loss-only 30 + eject screenshot 15 + bridge one sentence 15.
**Tier B 5:00: also impossible as a full arc** — thesis 50 + lie
80 + refusals 70 + Counter 100 + limits floor 45 = 345 s > 300 s.
Fallback §3's 7:00→5:00 line must be withdrawn by its owner lane;
until then this section governs.

### 2.4 Tier C 5:00 (the only honest 5:00) + emergency excerpt

Tier C 5:00 (300 s, no live demo): thesis/pin/authorship 40 +
#2718 records 70 + old-DF metrics (window+n aloud) 80 + design
response labelled design 60 + limits 50 = 300 s. Tier C 7:00/
10:00 scale per fallback §6.
If the verified slot is truly 5:00 and a live beat is required,
the only honest shape is a **degraded excerpt, not Tier A/B**:
thesis 30 + lie 60 + one live beat (negative test *or* Counter
refusal) 90 + recorded excerpt 60 + limits 45 + close 15 = 300 s,
with the dropped never-cut beat named on screen. That requires a
Patrik tap formally waiving the never-cut set for that slot;
without the tap, Tier C 5:00 is the 5-minute arc.

### 2.5 Per-beat phase map (lock decision names phase per beat)

| Beat | Needs | If absent at lock |
|---|---|---|
| Lie #2718 | records only | always available |
| Negative test | dfnew P0 | Tier A impossible → B/C |
| Fleet n/N | dfnew **P3** (not P1/P2) | fixture-labelled variant or cut; at <P3 fleet is absent, not "small" |
| Counter parity/refusals | slop L2 (declared rung) | Tier A/B impossible → C |
| Translation/eject | slop L2 | screenshot/loss-report only, labelled |
| Live loop | dfnew P2 | bridge slide |
| Dockflow panel | DF-302 P3 + Percy | ≤20 s labelled fixture bridge or cut |

Scope lock is therefore **not** "when P2 must be demoable": it is
the date each beat's phase/rung is declared earned, fixture, or
cut, and the tier is tapped. Defense date/format/slot remain
unverified (CERMAT/school) — every length above is conditional on
that verification; quality-first does not move CERMAT.

**Failure mid-demo:** one retry, max 20 s, narrated honestly
(„tohle mělo projít, neprošlo — přepínám na záznam z generálky,
datum a SHA jsou na něm"). Second failure → recording for remaining
beats. Never debug live, never re-run-until-green, never narrate a
result not on screen. Recording spec must include the partial-
recording variant (beats that never succeeded live are absent from
the recording and named so) — lock day must not pressure staging.

---

## 3. Quantitative metrics to collect

Rules for every row: value = tool output; record date, SHA/rung/phase,
seed, window, n; negative metrics same prominence as positive;
`TO MEASURE` until executed — targets below are **not results**;
hand-typed number in slides = unverified number (DF-306.2).
Deliverable: one-pager handout + evidence packet (§5.3), generated
from outputs, regenerated at scope lock and again pre-defense.

### 3.1 Old DarkFactory (fills paper's zero-numbers hole; descriptive, no control group)

Window declared up front (recommendation: all governed issues/PRs in
one named repo, last 90 days at measurement; state window + n aloud).

| Metric | Source |
|---|---|
| Issues entering pipeline / reaching draft PR / merged / abandoned; conversion % | GitHub state at pin + live, dated |
| Gate counts per issue: interpretation + plan approvals, rejections/feedback loops (median, max) | Issue/PR history |
| Review-loop iterations per PR (0/1/2/3 distribution; % ending without clean verdict — quantifies paper's own limitation) | PR history |
| Repair-step rate: % runs needing the one repair; % green after; % still red (quantifies no-re-verification limitation) | Actions logs |
| Wall-clock per phase (interpretation→plan→implementation→review→merge): median + p90 | Actions timestamps |
| CI runs, first-try vs after-repair pass rate, mean duration | Actions |
| Human touches per merged PR (gate clicks/comments) — HITL cost claim | Issue/PR history |
| Runs per harness/model + fallback-model invocations | `harnesses.py` registry + run logs |
| Cost/tokens per merged PR — **only if logged; else state „not instrumented" as finding, never estimate** | Run logs |
| Scale (cite audit date, say aloud LOC≠quality): 88.5k LOC, 229 test files, 19 CI workflows; fleet 68 repos | repo-integration-map audit 2026-12-26 |
| Truthful-state defects: #2718 (found, jobs removed, live proof absent, required checks now `quality`+`verify-bound-issue`), #2727 status at defense date TO VERIFY live, mcplex mock-completion default as same defect class in successor seed | core-code-audit; live check pre-defense |
| One traced demo run: timestamps/phase, gates, iterations, repair y/n, CI exit codes, final SHA | Rehearsal capture |

### 3.2 darkfactory-new (only at phase actually reached; unreached = named absent)

| Metric | Licensed wording |
|---|---|
| Negative tests: mock/local evidence cannot satisfy live claim, per surface; count + typed reasons | „živé tvrzení z mocku nejde vydat — N negativních testů" |
| Claim categories × evidence shapes present in ledger | per-category table only |
| Fleet convergence `n/N` + ineligible breakdown (#2727 regression) | „n z N, zbytek vypsaný" |
| Ledger replay: fresh DB, replay reconstructs state, hash-equal; event count; planted-gap downgrade test result | „replay je testovaná operace" |
| Parity trace (P3): same action via TUI/CLI/MCP/API, same guard/evidence/scope; dead-surface fixture refused | surfaces named exactly as shipped |
| Self-hosting rung (DF-305 ladder) + excluded set + window; invariant-mutation test caught y/n | rung word only, never binary „self-hosting" |
| Dockflow panel (P3): contract-test replay vs daemon, schema-hash mismatch refusal (both hashes shown), fixture-labelled build renders `source: fixture` | panel = client; fixture said aloud |
| Slop seam 1 if reached: factory verification calling `slop verify`, external-report evidence kind | seam named; beyond seam 1 = roadmap |

### 3.3 slop L2 (targets from slop-r2-verification §6; report executed values)

Surfaces with front-door parity = 3 (gui/cli/mcp; TUI/API named
absent/off) · parity cases executed (target 1,000 cases / 3,000
executions, seed 42, oracle interpreter named as oracle not surface) ·
coercion attacks refused identically (100, 0 kind mismatches) ·
shared-store Mode B ≥60 steps, concurrent 100+100=200 exact ·
trap corpus per-class table (target 10,000 total, 12/12 classes —
**per-class only, never bare „10k agree"**) · silently approximated
constructs 0 of ≥28 adversarial · planted fixtures caught (≥7
divergence, ≥2 dead-knob, sealed author ≠ lane author) · V0
pass/refused-with-reason both shown · V1 cases/property + seed
(„executed", never „proven") · ledger chain ok + rebuild hash-equal +
event count · eject independence (Counter builds/runs, 0 slop
imports; SnippetVault eject only if declared, else L6 wording —
exactly one wording) · effective parameters = manifest count, 0 dead
(`slop explain`) · verify wall time full + live small-N, counts always
paired with runtime+seed · **unverified lines printed (target 0,
never hidden), skipped/mock/waivers printed even when 0/0/0, refused
definitions counted+named, rung + fallbacks declared same commit as
any cut.**

### 3.4 Rehearsal / defendability (F11 + DF-306.6)

Arc timed ×2 clean at declared rung/phase, once network-disabled if
offline claimed · per-beat measured durations (unmeasured ≠ live) ·
Patrik live: change one parameter, add field/action from docs only,
explain one subsystem unaided, answer planted „where's the evidence
for that green?" per subsystem — observed times, pass/fail each ·
failure cuts scope to teachability, does not add theatre.
Re-rehearsal gate weeks before spring-2027 defense: deps pinned,
machine/OS/Bun/PGlite + public-repo state re-verified; 2026 rehearsals
do not cover 2027 drift.

---

## 4. Limitations — presented before examiners find them

Say these; do not wait to be asked. (Paper's own + successors'.)

1. Model review ≠ deterministic proof; review loop can end without
   clean verdict; no re-verification after the one repair step;
   scope can change without re-approval (old DF, paper §4).
2. One system, one pinned revision, descriptive case study — not a
   benchmark, no control group, generalisation corroborated by
   Stripe/Meta sources, not proven (paper §3.1).
3. #2718 happened in the system whose headline was truthful state;
   jobs removed, live replacement proof still absent at last audit —
   status re-verified at defense, stated either way. #2727 likewise.
4. Cost per change not instrumented in old DF (if still true).
5. slop: preset **engine** (expansion as pure data) designed, not
   proven — one preset, data manifest + hand-written expansion;
   dead-parameter detector = declared-observable + perturb fixture,
   undecidability acknowledged; expansion diff only, no reversible
   expansion claim; TUI/API absent/off at L2; no auth/multi-user,
   MCP destructive opt-in per action; no performance-equivalence
   claim; generated+regression traces only, no production-trace corpus.
6. dfnew: phase actually reached is the claim; self-hosting only at
   earned rung with excluded set; merge stays human, always;
   Dockflow panel quality bounded by Dockflow maturity + Percy
   dependency (R4); local-model hardware unverified (R2) if unreached.
7. Adoption figures (~28% vs ~0.36%, Gradually 2026-08-23) are cited
   estimates; point is the gap, not precision.
8. Authorship: agents implemented inside process Patrik designed/
   directed; commit/evidence history public. (Sentence in §0.)

Roadmap rule: every future item named (Rust kernel, Rune, Quint,
any-language presets, LSP, slop→factory adoption, P4/P5) paired in
same breath with its spike + kill criterion, or not named.

---

## 5. Fallback recording + evidence packet

### 5.1 Recording spec (DF-306.4: recorded reality, never simulation)

- Captured at **final rehearsal / demo-scope lock** (date = Patrik
  decision, still open), from actual run on actual system, labelled
  on-screen + filename with **date / SHA / rung-phase / scope**.
  Mocked or re-enacted „live" demo prohibited.
- Full arc at 10:00 and a 7:00 cut; chapter markers per beat so any
  single beat can be dropped in live (§2 failure rule).
- Offline-playable: local file on demo machine + USB copy + packet
  copy; no streaming dependency; test playback on defense-room-class
  hardware/projector resolution; audio narration recorded (Czech) so
  it works even if Patrik must narrate over failure.
- Synthetic seed data only; secret-pattern scan before any public
  hosting; hosting/size decided before it enters git history
  (audit P2 #16) — default: packet/private, public README links
  rung+limits+how-to-run, defense script private until after.
- Refresh trigger: any rung/phase/scope change after capture either
  re-records or narrows spoken wording to recording's label.

### 5.2 Live-demo preflight (day before + morning of)

Deps pinned + installed on demo machine (Bun/PGlite/MCP evidence =
F6/F9, not assumption) · daemon start/stop, kill-9 recovery, schema-
hash refusal smoke-tested · seed reset script one command · network-
disabled run of offline beats · GitHub/model-dependent beats have
recorded equivalents cued · charger, HDMI/USB-C adapters, clicker
tested · packet + one-pager printed (paper survives projector death).

### 5.3 Evidence packet (frozen before defense, DF-306.3)

Claim records + evidence digests for every demo assertion (unmapped
assertion removed/downgraded) · negative-test output · fleet report ·
ledger replay transcript · verify report (V0–V2 grammar, unverified/
skipped/mock lines printed) · metrics one-pager (§3, generated) ·
rehearsal recordings + timings + F11 outcomes · limitations page (§4)
reviewed against current rung/phase at scope lock · screenshots list
(maturita-strengthening §2: template issue, gates, branch/run exit
code, repair, draft PR review, merge+branch-delete, required checks,
self-hosting paper repo, `harnesses.py` excerpt, bridge diagram) —
each captioned, dated, SHA visible, tokens redacted.
Location/public-private split = Patrik decision; recommendation:
public packet with digests, private annex for sensitive fleet/repo
detail, secret scan before publish.

---

## 6. Defense Q&A — adversarial bank

Format: hostile question → answer shape (2–4 sentences in room;
numbers only from §3 packet; limitation owned first, then evidence).

**Truthfulness core**
1. „Your headline was truthful state, yet #2718 faked it. Why trust
   anything here?" — Yes, defect, found by own audit, jobs removed,
   live proof absent then. That's why successor binds claim→evidence
   +scope and refuses mock→live; you just saw refusal live. Trust
   the mechanism + packet, not my prose.
2. „Show me evidence for that green." (any beat) — Point to evidence
   ref + scope on screen / packet digest. If can't: „tohle je
   neověřené, je to v seznamu" — never improvise.
3. „Isn't claim/evidence just bureaucracy / types with extra steps?"
   — Types check shape; claim check provenance+scope (mock vs live,
   n vs N). #2718 passed every type/name check.
4. „Could you still fake it?" — Yes, by forging evidence at source;
   system makes faking require falsifying records, visible in ledger
   replay + digests, instead of naming a job well. Residual risk owned.
5. „Why is Dockflow panel fixture / absent? Isn't that the product?"
   — Panel is client, contract is registry (DF-302); panel last in
   P3 by design so factory is headless-provable first. Labelled
   fixture shown as fixture is the thesis working, not failing.

**Authorship / originality**
6. „Who actually wrote this — you or agents?" — §0 sentence; framing,
   architecture, gates, evaluation, paper mine; agents implemented
   inside process; public history; F11-style: I can change/explain live.
7. „What's novel vs LangGraph / Temporal / GitHub Actions / MCP
   itself?" — Components deliberately ordinary; claim is composition:
   state+control outside model context, gates, and (successors)
   evidence-bound claims + refusal-as-result. Novelty wording bounded
   (§4.5); no „reversible expansion", no proven preset engine.
8. „slop is just a transpiler / CRUD generator?" — Counter is
   hand-declared, SnippetVault preset proof; point is one registry →
   GUI/CLI/MCP parity + identical refusals + loss refusal + eject.
   CRUD is the subject, honesty is the claim.
9. „Dead-knob detection is undecidable." — Correct in general;
   detector = declared observable + perturb fixture, bounded claim,
   planted fixtures caught N/N. Said before you asked (§4.5).

**Method / numbers**
10. „No benchmark, no control group — what did you measure?" —
    Descriptive stats, one system/window/n stated (§3.1); methodology
    §3.1 explicitly not benchmark; numbers fill description, not
    generalisation. LOC≠quality, said aloud.
11. „10k traces agree — agree with what?" — Per-class table, oracle
    interpreter, seed, runtime; oracle is reference implementation,
    not ground truth; planted divergences prove harness can fail.
12. „Success rate of agents?" — Pipeline conversion + review/repair
    distributions from §3.1 window; no cherry-picked run; abandoned
    counted.
13. „Cost per change?" — §3.1 if instrumented; else „not instrumented,
    that's a finding; successor logs it" — no estimate.
14. Adoption 28%/0.36%, Stripe/Meta, Bemer 1968 — §4.7; factory idea
    old, new = model fills open-ended steps inside deterministic
    process; scale explicitly not comparable.

**System design**
15. „Why GitHub-native / why now own daemon+Postgres — contradiction?"
    — Pin: zero always-on infra, durable state where humans review.
    Successors: surfaces need one state owner (daemon, ADR-00/DF-301)
    or parity is discipline, not structure. Principle constant,
    substrate changed; bridge slide.
16. „Why not one big agent, long context?" — State in context fragile/
    uninspectable; durable state survives runs, same tools for human.
17. „Deterministic vs model — where's line, who drew it?" — Branch/
    test/format/state/claim-checks programmatic; interpretation/plan/
    implementation/review model. Verifiable→code, judgement→model.
18. „Prompt injection via issue text?" — Untrusted input; gates before
    branch/merge, isolated container, credential separation,
    deterministic checks; residual risk owned. MCP destructive
    opt-in, session in ledger.
19. „Review loop ends dirty / scope drifts / repair unverified —
    then?" — Paper limitations, quantified §3.1; human final gate;
    successor fixes named: re-approval on scope change, re-verify
    after repair, stricter deterministic gates.
20. „Self-hosting — did it build itself?" — Bootstrap honesty: agents
    built base in one continuous run under direction; self-hosting
    claim only at earned DF-305 rung + excluded set; merge human.
21. „Pin `d576ec8f` vs live v0.291.x vs three successors — what are
    you defending?" — Paper = pin case study (last revision calling
    production harnesses); demo = successors at declared rung/phase
    implementing fix; no retroactive claim paper's system had binding.
22. „Three systems, one student — scope fantasy?" — Boundaries §0:
    shared concepts not code, no mutual blocking, Dockflow Percy's,
    slop timeboxed slice, factory phased; cuts narrow claims same
    commit. Teachability gate: scope = what I can explain unaided.
23. „What breaks first at 10× repos/users?" — Fleet isolation fail-
    closed per repo, honest n/N (#2727 lesson); daemon single-owner
    is known bottleneck, multi-user/auth explicitly non-goal at rung.
24. „What would you do differently?" — Evidence-bound acceptance day
    one, metrics+cost instrumentation from start, re-approval on
    scope change, re-verify after repair. (Paper future work, now
    partly built — at stated rung.)

Theory bank (30 Q) already in `maturita-strengthening.md` §4 — this
bank replaces none of it; rehearse both, this one first.

---

## 7. Thesis amendments — needed / optional / forbidden

Paper is finished (33 pp, supervisor Michal Dočekal, structure
complete). Default: **paper untouched, strengthening lives in
handout/packet/demo.** Amendments only with supervisor approval
before submission; submission via Odevzdej.cz + similarity check;
deadline/print/signature requirements still unverified — confirm
with school, they gate everything below.

### 7.1 Needed regardless of paper edits (repo/hygiene, not claims)
- Declaration date/signature hand-completed; print requirements confirmed.
- Stale paper-repo docs cleaned before examiner browses: AGENTS.md
  (old pin `e9c10221…`, old title, nonexistent `index.typ`/`web/`),
  TRANSITION.md, duplicated stale `paper/bib` (26 vs 35 entries),
  fonts/img dupes, filename/heading mismatch 33/34/35-*.typ.
  Canonical source only; generated README/PDF never hand-edited.
- Bridge artefact exists somewhere examinable: pin→v0.291.x→
  successors diagram + rung/phase declaration (slide/handout counts).

### 7.2 Optional, supervisor-approved only (ranked)
1. **Metrics appendix** (§3.1 one-pager as numbered/captioned/referenced
   appendix, every number dated „stav k …") — highest value, fills
   zero-numbers hole without touching §4 claims.
2. **§2.2.2 completion** (~250–400 words, outline in strengthening §3:
   finish HITL bullet, orchestration failure modes, synthesis, bridge
   to §2.3; no new sources needed) — fixes abrupt ending.
3. **Screenshots figure(s)** from real runs (strengthening §2 list,
   captioned/dated/SHA) — paper currently has zero own-system screenshots.
4. Errata/future-work footnote pointing to successors **as future
   work at declared rung**, if supervisor wants continuity in-paper.

### 7.3 Forbidden (would re-commit the thesis's own failure)
- Retro-fitting successor capabilities (claim/evidence binding, slop,
  Dockflow) into paper's description of pin system.
- Inserting numbers into §4 that pin/window doesn't support; undated
  or hand-typed metrics; estimates presented as results.
- Rewriting limitations away because successors address them —
  limitations stay, successors answer them in demo.
- Changing pin, research question, or annotation claim to match demo.
- Any edit after submission/similarity check outside school process.

---

## 8. Open Patrik decisions (in order)

1. Arc as §0–1 + Czech narration + authorship sentence wording.
2. Defense format/dates/subjects/submission deadline from school
   (Bakaláři/gjkt mail) — slot length picks 10/7/5 variant.
3. Demo-scope lock date: when dfnew P2 live loop / slop L2 must be
   demoable or fallback capture (§5) triggers.
4. Supervisor: metrics appendix + §2.2.2 completion in paper, or
   handout-only (recommend handout-first, appendix if he invites).
5. Evidence packet location + public/private split; recording hosting.
6. Priority reality (r3 §3): Dockflow-first ratified vs factory P0 vs
   slop slice day — three firsts is zero firsts; Percy stays Dockflow
   unless explicitly reassigned (pause recorded).

Nothing builds, records, or amends from this file alone.

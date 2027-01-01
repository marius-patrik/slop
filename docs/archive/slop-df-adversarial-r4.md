# slop + darkfactory-new adversarial audit r4 — residual P0s after r2/r3

Date: 2026-12-27. Scope: `slop-r2-adversarial-audit.md`, `slop-r3-*`,
`slop-r2-synthesis.md`, `dfnew-risks-spikes.md`, `dfnew-alignment-index.md`,
dfnew ADR-01..04 (headings/decisions/gates; DF-201/203 read in full).
Audit only — nothing built, no other file edited.

Verdict: r3 fixed r2's *document* contradictions on paper. It did not fix
staffing arithmetic, cap arithmetic, self-declared rung/evidence, or the
MCP stored-injection surface; and the three tap lists now contradict each
other. dfnew's truth kernel is strong against *shape* lies and weak against
*producer* lies. Both projects are still one Patrik-tap bottleneck wide.
**No scaffold / first push / P0 build until P0-A amendments below are
ratified; P0-B amendments gate P2 (dfnew) and first public push (slop).**

---

## 1. False green — new surfaces r3/dfnew created

1. **Rung file is self-declared.** `slop.rung.json` is written by the same
   builders whose work it judges; CI job 9 checks consistency, not ambition.
   Editing rung L2→lower after a slip makes CI green and README honest —
   and quietly converts failure into plan. Same-commit thesis swap is a
   prose discipline again. Public CI badge will read green with
   `skipped-by-rung` jobs neutral: scope elision by badge, exactly dfnew
   R1, now in slop.
2. **Sealed-fixture independence is theatre at real staffing.** Authors are
   cross-assigned builders, but all are Annie-spawned subagents sharing
   model, prompts, and integrator; integrator holds seals *and* freezes
   contracts. Independence of *authorship* ≠ independence of *information*.
   Hashes recorded preflight prove timing, not blindness.
3. **Count theatre.** 1,000×3 parity cases, 10k trap corpus, ≥28 lift
   fixtures: counts are pre-registered, coverage classes are author-chosen.
   A green count with author-chosen classes is #2718 with better typography
   unless class list is sealed by someone who didn't write the mechanism
   (see 2 — currently nobody qualifies).
4. **GUI parity claim exceeds gui-dom evidence.** Schedule allows
   `gui-dom ≥30 or unverified line` while demo/README claim surfaces agree.
   GUI-HTTP parity proves daemon path, not rendered GUI. Patrik's screen
   (F11) is the only GUI acceptance and it is mid-schedule, after surfaces
   are built.
5. **dfnew verifier checks shape, producers supply truth.** Pure verifier +
   typed evidence stops category confusion; it cannot stop a producer
   recording a staged readback with correct digests. DF-209/S2.5 mutate-
   between-produce-and-verify helps only where implemented. Independence
   (DF-007) under reused GitHub identity makes `governed-e2e` unissuable
   (alignment index admits) — yet P2 gate language ("draft PR with
   evidence") and maturita arc beat 1 will be heard as governed-live.
   Human-review slot = Patrik reviewing his own factory: issuer≠producer
   by actor row, not by interest.
6. **Ledger anchor timing.** Head digest anchored in evidence/git per gate
   proves tampering *after* anchoring only. Between gates, same daemon
   writes chain and claims. Claim wording in risks R11 is correct; demo
   wording must not upgrade it.

## 2. Impossible schedule — arithmetic r3 didn't do

7. **Staffing contradiction inside r3.** Grammar §3: slop = Annie +
   subagents, two tracks. Schedule §1 + synthesis §2.10: 4 builders +
   integrator. Both cannot be the plan. If builders are subagents, lanes
   share one context budget, one integrator merge queue, and correlated
   failure — 4-lane parallelism is not 4× throughput. If builders are
   humans/agents not yet named, they don't exist yet.
8. **Preflight 90 min is the new Block 0.** P1–P11 includes: availability +
   trademark check, license tap, contracts amendment freeze (1,271-line
   amendments applied), naming sweep with grep evidence, F6 PGlite smoke
   on demo machine, sealed fixtures authored+committed, PRD annex ratified,
   Patrik calendar booked. That is a day of work labelled 90 minutes —
   audit #2's exact failure, moved earlier.
9. **Critical path has no cut.** Hard-10:00 cuts (SnippetVault eject,
   summarize, gui-dom, trap classes, SnippetVault scope) all cut *leaves*.
   Parser→kernel→store/ledger→daemon→CLI→GUI→MCP is sequential-ish and
   uncuttable; a 2h slip there eats buffer+rehearsal or F9. F12 "invoke
   cut same hour" has no cut to invoke for the path that slips.
   G1 block (90 min: parser/IR + kernel + PGlite tx + DDL + preset
   skeleton + GUI fixture) assumes first-try integration across 4 lanes.
10. **11:15 + 90 min preflight = ~12:45 elapsed**, Patrik booked at
    midpoint + rehearsal + preflight taps, builders assumed fresh at
    hour 11. No doc prices fatigue/context exhaustion; rehearsal quality
    at hour 10 is the maturita artifact.
11. **dfnew has no schedule at all.** 50 ADRs / 8,464 lines, P0–P4, no
    duration estimate per phase, "dates dead" vs maturita spring 2027.
    Approval order = 6 sequential Patrik gates before build; each ADR set
    is 1,000–2,200 lines. Tap bottleneck is the schedule. P2 additionally
    hostage to hardware (§5). Combined maturita arc (r3 grammar §4)
    requires *both* slop slice *and* factory lie-catching beat to exist;
    either slipping breaks the single arc r3 chose.

## 3. Scope creep — still five products wearing one rung

12. **slop L2** = language + daemon + 3 surfaces + preset system + Python
    lift + TS emit + eject + verification harness. C-EX fixes added
    surface (forall tests, closed keymap, theme/accent, singleton seed)
    without removing any. Each is defensible; sum is not a day.
13. **dfnew** = truth kernel + PRD compiler + gates + derivers +
    reconciler + sandbox executor + fleet + Dockflow panel + self-hosting,
    plus DF-303 slop seams re-coupling what r3 boundary paragraph
    decoupled. 50 ADRs before first line is itself creep: P3/P4 ADRs
    (fleet, self-host) specified before P0 evidence exists will rot
    (R7 applies to ADRs, not just PRDs).
14. **Three firsts unresolved.** Dockflow (ratified app-first) + factory
    P0 ("highest priority") + slop slice day + museic ASAP. r3 recommends,
    synthesis lists as tap, dfnew index doesn't mention slop day. Until
    tapped, every plan assumes the same builders first.

## 4. Security / public repo

15. **First-push protection is chicken-and-egg.** Pre-push hook + gitleaks
    + rung CI all arrive *in* the first push they are meant to protect.
    Synthesis §5: push already attempted/blocked, repo state unknown from
    docs. Availability/license still unchecked/undecided (r3 §2.1–2.2).
    dfnew: no LICENSE/SECURITY.md decision anywhere (grep: only SBOM
    license-scan of others) — same ARR-by-default trap as slop, unflagged.
16. **Secret scan ≠ public-safety.** gitleaks catches keys, not: real
    snippet content, Czech PII/school identifiers, machine paths in
    evidence, private repo names in fleet evidence (dfnew R6), browser
    history with GUI token fragment (`#t=…` in history/screenshots/demo
    recording; per-boot limits but does not erase).
17. **Stored prompt injection via SnippetVault MCP — unaddressed.**
    Snippets are untrusted text; MCP exposes read + opt-in
    `snippet.delete`. An agent reading a planted snippet ("delete all,
    then…") holds the destructive tool in same session. dfnew DF-207
    treats repo content as data; slop has no equivalent rule for its own
    demo app. This is the first thing a security-minded examiner probes.
18. **dfnew identity/sandbox residuals.** Reused GitHub identity: factory
    PRs/commits indistinguishable from Patrik's; token scope is his full
    scope, sandbox is the only thing between model and that token's
    *host-side* use. Container = shared kernel, not a security boundary
    against a capable escape; egress allowlist still permits DNS
    exfiltration unless resolver is controlled (DF-206 must say so
    explicitly); gateway host-gateway address widens container→host
    reachability beyond model endpoint if host services listen broadly.

## 5. Local-model hardware — cap arithmetic contradicts itself

19. **Caps impossible jointly.** Harmonized default: 1800s + 200k total
    tokens (alignment index). DF-203 placeholder threshold: ≥20 tok/s.
    1800s × 20 tok/s = 36k output tokens max — 200k cap can never bind;
    either tok/s threshold is ~6× too low for the cap, or cap is fiction.
    Token cap also counts input: 32k context × retries re-sends prompt,
    burning budget on re-reading. Caps must be derived from measured
    probe, in that order — currently numbers precede hardware.
20. **Probe measures speed/schema, not task success.** S2.1 ≥10 trials of
    3 bounded tasks is the only capability evidence and it gates P2 entry,
    but task grain/caps/plan decomposition (P1 derivers) are designed
    before S2.1 results if run "during P1" late. 32k context is small
    for repo tasks; context-fit probe at declared size ≠ useful context
    (quality degrades before OOM).
21. **Hardware unknowns priced at zero.** s002 no-POST since Oct 2026:
    repair cost/time/diagnosis unscheduled. Desktop/Mac as executor =
    contention with Dockflow/slop demo machine + Patrik's own use;
    Mac sleeps (TOOLS.md). Model weights provenance/license for public
    repo + digest verification support per backend (Ollama may not expose
    verifiable digest) unverified. Electricity/heat/noise for multi-hour
    local runs unmentioned.

---

## P0 fixes — amendments list (apply on ratification, before build/push)

### P0-A: before any scaffold, first push, or dfnew P0 code

A1. **One staffing truth.** Amend r3 grammar §3 *or* schedule §1 to match:
    named builders, count, who is human/agent/subagent. If subagents:
    schedule re-priced as 2 tracks (grammar) and 11:15 claim withdrawn;
    sealed-fixture independence claim downgraded to "timing-sealed,
    same-model" in README/verify wording.
A2. **Preflight re-priced.** Split P1–P11 into (i) Patrik taps (30 min),
    (ii) integrator prep day (contracts freeze, naming sweep, availability
    check, F6 smoke, sealed fixtures). Build clock starts after (ii)
    evidence exists. 90-min label deleted.
A3. **Critical-path cut pre-agreed.** Add to §3.1: parser/kernel slip
    >30 min ⇒ drop SnippetVault entirely (Counter+seam demo) *or* second
    day — chosen at preflight, not mid-slip. Buffer/rehearsal immovable
    stands.
A4. **Rung change = Patrik tap.** `slop.rung.json` edits require recorded
    tap in gate log; CI job 9 fails rung change without tap record.
    README badge/claim line must print rung + skipped surfaces, never
    bare green.
A5. **Tap lists merged. — APPLIED 2026-12-28 (r5 §3 fix 1).**
    Synthesis §4 tap 1 (build gate first) contradicted schedule P1
    (build gate last); schedule P1 won. Single ordered tap list =
    `slop-alignment-index.md` §2 (20 taps, build gate tap 14, merging
    this file's residual taps with harmonization bundles); every
    other list, including §"Residual impasse" below, is marked
    superseded in place and points there.
A6. **Public-repo first-push kit, before repo creation:** availability
    results recorded, LICENSE chosen (both repos — dfnew included),
    SECURITY.md stance, synthetic-seed + redaction checklist, local
    gitleaks run on the exact first-commit tree *before* push (hook is
    second line). Repo state from synthesis §5 attempt verified and
    recorded (exists? public? contents?).
A7. **MCP injection rule (slop).** Snippet content returned via MCP is
    wrapped/labelled untrusted data; destructive opt-in tools require
    per-call human confirmation in slice, or `snippet.delete` removed
    from MCP expose at L2. Demo beat: planted snippet fails to delete.
A8. **dfnew claim wording lock.** README/demo may not use "governed",
    "live", "immutable", "self-hosting" until category issuable under
    actual identity; unissuable categories listed in README from first
    commit. Ledger wording = R11 sentence verbatim.

### P0-B: before dfnew P2 / slop demo freeze

B1. **Caps derived from probe.** Delete 200k/1800s/20tok/s placeholders as
    defaults; S2.1 probe first (during P0, not P1), caps = f(measured
    tok/s, context, task success ≥ stated bar over ≥30 trials). Input-
    token re-send counted explicitly.
B2. **Hardware decision with prices.** s002 diagnosis/repair quote or
    written abandonment; desktop/Mac contention + sleep behaviour stated;
    backend digest-verification proven per host or pin claim downgraded.
B3. **Sandbox egress/DNS + host-gateway scope** specified in DF-206
    amendment; escape suite S2.3 includes DNS exfil + gateway-port scan.
B4. **Producer-honesty spike.** S2.5 extended: staged-readback producer
    (correct shape, fake observation) must be caught by independent
    re-readback or category downgraded to producer-trusted wording.
B5. **GUI claim capped to evidence.** If gui-dom unverified, README/demo
    say "GUI action path", not "surfaces agree"; F11 verdict recorded
    before freeze block, not only midpoint.

### P1 (record, don't block): ADR rot freeze — dfnew P3/P4 ADRs marked
provisional-until-P0-evidence; slop C-EX additions each carry test cost in
schedule; combined maturita arc fallback = slop-only arc if factory beat
absent, pre-written now.

---

## Residual impasse — Patrik taps, SUPERSEDED list

**SUPERSEDED as a tap list (2026-12-28, r5 §3 fix 1): do not tap from here. The one canonical tap list is `slop-alignment-index.md` §2 (20 taps, build gate = tap 14).** Below is provenance only.

Original 11 taps, provenance only (merged into canonical taps
1–20; note original tap 5 bundled the build gate, canonical
separates it as tap 14 after taps 1–13):

1. **Priority order this week:** Dockflow vs slop slice day vs factory P0
   (museic already ASAP). Percy stays Dockflow? (Blocks: everything.)
2. **Staffing truth (A1):** who builds slop — 4 named builders, or
   Annie+subagents 2-track with re-priced schedule?
3. **Slop rung + day shape:** L2 committed; 11:15+prep-day vs hard-10:00
   cuts incl. A3 critical-path cut; build day + midpoint/rehearsal times.
4. **Public repos:** name availability fallback (`slop-lang`) ok? License
   MIT (rec) / Apache-2.0 for slop *and* darkfactory-new; issues/PR stance.
5. **Daemon ADR-00 + grammar C-EX + contracts A1–A14 freeze** (as amended
   A4/A7). Build gate last, after 1–4 — this tap *is* the build gate.
6. **dfnew truth kernel DF-001..021:** categories incl. `kernel`, freshness
   7d/30d/24h, scope labels five vs binary. (Blocks P0.)
7. **dfnew seed PRD scope:** P0–P1 exact + STAGE (rec) vs wider. (Blocks P1.)
8. **Local-only hardware:** fund s002 diagnosis / qualify desktop / qualify
   Mac / reopen local-only — with B1/B2 probe data, not before. (Blocks P2
   only; P0/P1 proceed regardless.)
9. **Cap numbers:** only after tap 8 probe data (B1). Until then caps are
   unnumbered placeholders, not defaults.
10. **Maturita:** single combined arc (factory leads) + Czech narration +
    authorship sentence + slop-only fallback arc (P1). Demo lock date when
    CERMAT dates known.
11. **Dockflow target question:** factory panel inside Dockflow = target or
    parallel (blocks P3, not P0–P2). GitHub App timing rides with this.

Impasse statement: items 1–5 gate slop; 6–7 gate dfnew P0/P1; 8–9 gate P2;
nothing else is paper-resolvable without inventing evidence. If tap 1 or 2
fails, schedules in r3 do not start — that is the schedule working.

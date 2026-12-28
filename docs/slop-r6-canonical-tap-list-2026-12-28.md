# slop + darkfactory-new — canonical tap list r6 (2026-12-28)

Status: **paper only. No build authorized. Not a presentation.**
Gate (Patrik): no slop build until he explicitly approves every ADR;
same for darkfactory-new. Keep cooking until genuinely can't do
better. This file fixes presentation blockers from
`slop-packet-adversarial-r6-2026-12-28.md` that need no Patrik
decision (P0-2, P0-3, P0-5, P1.1, P1.4–P1.8). It does not resolve
P0-1/P0-4/P0-6/P0-7 — those are Patrik taps TAP-01..05 below.

**One numbering system (P0-3):** everything is `TAP-NN` in this
file. Old bundle numbers (harmonization 0–15), r5 §5 tap numbers,
adversarial tap numbers, and slop-index §2 numbers are superseded
for tapping; do not tap from any of them. The r6 adversarial taps
T1–T5 survive only as aliases on TAP-01..05. ADR IDs (ADR-xx.y,
DF-nnn) are decision IDs, not tap numbers.

**Canonical claim, honestly scoped (P0-5):** this file is the one
canonical tap list *in hidden_files*. `slop-alignment-index.md` §2
still carries the previous 20-tap list and public repo copies of
slop/dfnew docs still carry older lists/banners. Until TAP-04
(repo-copy sync) is tapped and executed and checked, presenting
from any other copy is tapping from a stale list. Checker ≠ author
must verify the sync; the author lane cannot certify it (see §6).

**Coverage wording (P1.7):** r5 read 5 docs, not the 78 ADR bodies;
r6 adversarial inherited that limit; this lane read r5 + r6 fully
and grep-checked ADR headings only. Correct claim is therefore
**"no known blocker in the read set"** — never "can't do better"
until ADR bodies are read and §6 items close under their rules.

**Overlapping rows (P1.1):** the decision-type table in r5 §1 is a
grouping with overlapping rows (substrate/state/truth-kernel rows
double-count territory); its counts must not be summed. The only
partition of the 80 decisions is the sub-tap lines in §4 below:
29 slop ADR lines + 1 slop build gate + 50 DF ADR lines = 80.
Annex clauses, contract amendments, and non-ADR taps are extra
recording lines, explicitly not part of the 80.

## 1. Recording format (per-ADR, inside bundle sittings)

Pending TAP-02, the assumed format — which TAP-02 must ratify or
amend before any ADR tap is collected — is: taps are sitting
groupings only; **every ADR gets its own recorded sub-tap**. A tap
is not approved by one gesture over its bundle.

Each sub-tap line is recorded in place, supersession not edit:

```
- [ ] <ID> <title> — approve / amend / reject — PM initials ____ date ____
      amend note (if any): ____  re-tap date (if amended): ____
```

Rules: (a) amend/reject on a sub-tap stops collection of dependent
downstream taps until re-tapped; (b) a tap header is signed only
when every sub-tap under it is recorded; (c) build gates (§5) are
recorded in a separate sitting from the last ADR tap; (d) partial
ratification = no scaffold for the unratified track; (e) recording
happens in this file first, then syncs per TAP-04 — a recording
that exists only in chat does not count.

## 2. Sittings and honest pricing (P0-3, P1.4)

Per-sitting cap: **90 minutes and one sitting's taps, whichever
ends first.** Fatigue applies to tapping as much as building;
exceeding the cap converts approval into rubber-stamping. Estimates
assume Patrik pre-reads the tap's ADRs; without pre-read, double
them and split the sitting. Total: **10 sittings, ≈10–13 h** of
tapping. This replaces r5 §4/§5 pricing: "bundles 0–3 in 60–90 min"
is withdrawn — it contained the DF truth kernel, the hardest
decision in the packet.

Tomorrow (2026-12-28) re-priced: **Sitting 1 only is the plan**
(TAP-01..07, 60–90 min). Sitting 2 same day only if fresh, not as
a commitment. Maturita paper rehearsal (arc, metrics plan, Q&A
bank, numbers TO MEASURE) is separate from tapping time. No
scaffold, no push, no spikes before TAP-03 is tapped. Build day is
chosen only after §5 gates, not tomorrow by default.

| Sitting | Taps | Content | Est. |
|---|---|---|---:|
| 1 | TAP-01..07 | Patrik taps T1–T5, staffing, priority | 60–90 min |
| 2 | TAP-08..11 | maturita arc-shape, rung/scope, naming, annex | 60–90 min |
| 3 | TAP-12..15 | slop daemon/kernel/exposure/surfaces+eject | 60–90 min |
| 4 | TAP-16..18 | slop verification/presets, amendments freeze | 60–90 min |
| 5 | TAP-19..20 | DF truth claims + identity/independence | 90 min |
| 6 | TAP-21..23 | DF ledger/machines/registry, secrets/auth | 60–90 min |
| 7 | TAP-24..25 | DF PRD/gates | 60–90 min |
| 8 | TAP-26..28 | DF execution, security split out | 60–90 min |
| 9 | TAP-29..33 | surfaces/seam, freeze, deferrals, finals | 60–90 min |
| 10 | TAP-34..35 | build gates only, separate per project | 30 min |

## 3. Order rationale (P0-2, P1.5, P1.6)

Staffing before priority (capacity before choosing what to spend
it on). Scope, surfaces, and eject before any build gate — the
gate is last, per project, in its own sitting. Security-bearing
ADRs are split into their own taps (TAP-20, TAP-23, TAP-26,
TAP-27), never bundled inside a general execution tap (P1.5).
Circular dependency marked (P1.6): TAP-08/TAP-09 (maturita
arc-shape, rung/demo-lock) depend on TAP-32 (maturita final,
CERMAT-dependent); TAP-08/09 approvals are therefore recorded as
**provisional-until-TAP-32** and must be re-confirmed there, not
treated as final.

## 4. The tap list

### Sitting 1 — Patrik taps first-class, then staffing, priority

**TAP-01 (alias T1) — Review independence.** Accept same-model
adversarial review (r6, declared) as item-8 evidence, or name a
genuinely external reviewer. Blocks only the "can't do better"
claim, not paper work. Record: accept / name reviewer ____ date ____

**TAP-02 (alias T2) — Gate definition (P0-1).** Ratify §1 format
(bundle = sitting grouping, each ADR individually recorded
approve/amend/reject), or amend the "approves every ADR" gate
wording. **No ADR sub-tap may be collected before this tap.**
Record: ratify / amend ____ date ____

**TAP-03 (alias T3) — Spike charter (P0-4).** Before any
F6/F9a/storage smoke or fixture work: spike location outside both
repos, deletion date, adopt = explicit tap after ADR approval,
digests recomputed by kept code, never inherited from spikes.
Record: charter text/date ____

**TAP-04 (alias T4) — Repo-copy sync (P0-5/P0-7).** hidden_files
fixes (this list, annex, provisional banners) pushed to public
slop/dfnew repos, or repos explicitly labelled stale-until-sync.
Until tapped+executed+checked, public copies are stale.
Record: push / label-stale ____ date ____

**TAP-05 (alias T5) — Tier-C fallback pre-acceptance (P0-6).**
Pre-accept the paper-only maturita arc
(`slop-only-fallback-arc-r6-2026-12-28.md`) as an acceptable
outcome, so lock-day pressure cannot upgrade wording.
Record: accept / reject ____ date ____

**TAP-06 — Staffing truth.** 4 named builders with measured
throughput, or Annie+subagents 2-track re-priced schedule with
independence claim downgraded. A roster of lane names is not
capacity (r6 P1.2); done requires throughput evidence or the
2-track re-price. Prep day separated from build day; 11:15 claim
kept or withdrawn explicitly. Record: model ____ date ____

**TAP-07 — Priority.** Dockflow vs slop day vs DF P0 this week
(museic ASAP stands); Percy stays Dockflow? Decided after TAP-06
capacity is known. Record: order ____ date ____

### Sitting 2 — arc-shape, scope, naming, substrate

**TAP-08 — Maturita arc-shape (early, provisional-until-TAP-32).**
One arc, slop-only fallback + tier-C, honesty rules. Final
slot/lock decisions wait for TAP-32; this tap fixes shape only.
  - [ ] SUBTAP-SLOP-ADR ADR-04.9 Maturita demo: live arc, recorded fallback, honest claims — approve / amend / reject — PM ____ date ____

**TAP-09 — Slop rung/day scope (provisional-until-TAP-32, P1.6).**
L2 committed or cut; prep-day + day shape incl. critical-path cut;
midpoint + rehearsal times. Demo-lock aspects re-confirmed at
TAP-32; do not treat as final before then.
  - [ ] SUBTAP-SLOP-ADR ADR-02.8 Slice boundary: what tomorrow proves vs what these ADRs defer — approve / amend / reject — PM ____ date ____

**TAP-10 — Naming / public / license.** `slop` (+ fallback),
availability check, LICENSE for slop **and** dfnew, SECURITY
stance, first-push kit. Availability/license are evidence to
gather after this tap, not assumed.
  - [ ] SUBTAP-SLOP-ADR ADR-04.10 Naming: slop — approve / amend / reject — PM ____ date ____

**TAP-11 — Substrate annex `substrate/1`.** Eight clauses, each
recorded; not part of the 80-decision count.
  - [ ] SUBTAP-ANNEX C1 hash preimages — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-ANNEX C2 IR law — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-ANNEX C3 registry — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-ANNEX C4 envelope/exit — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-ANNEX C5 ledger genesis/digest/append — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-ANNEX C6 evidence seam (`slop-verify` reserved-until-seam-1) — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-ANNEX C7 identity — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-ANNEX C8 daemon — approve / amend / reject — PM ____ date ____

### Sitting 3 — slop core, exposure, surfaces/eject

**TAP-12 — Slop daemon + storage** (as amended by TAP-11).
  - [ ] SUBTAP-SLOP-ADR ADR-00 State ownership: one local daemon owns kernel, PGlite, ledger — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-SLOP-ADR ADR-03.5 Storage: Postgres canonical, PGlite embedded, ledger sync — approve / amend / reject — PM ____ date ____

**TAP-13 — Slop kernel / DSL / IR.**
  - [ ] SUBTAP-SLOP-ADR ADR-01.1 Kernel language: TypeScript now, Rust later — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-SLOP-ADR ADR-01.3 DSL syntax: one narrow authoring syntax, preset-defined (incl. grammar C-EX) — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-SLOP-ADR ADR-01.2 IR layers and hashing — approve / amend / reject — PM ____ date ____

**TAP-14 — Slop exposure / registry (security-bearing).** Incl.
MCP destructive opt-in + stored-prompt-injection rule; rung-change
= Patrik tap + badge prints rung. Those rules are recorded once
as amendments under TAP-18, discussed here in context.
  - [ ] SUBTAP-SLOP-ADR ADR-04.6 API surface: first-class in the registry, off by default — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-SLOP-ADR ADR-04.1 One registry, surfaces are projections — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-SLOP-ADR ADR-04.7 Multicall entry point; mode orthogonal to surface — approve / amend / reject — PM ____ date ____

**TAP-15 — Slop surfaces / eject.** GUI floor, CLI, MCP, TUI-out
decision, eject — all decided before any build gate (P0-2).
  - [ ] SUBTAP-SLOP-ADR ADR-04.2 GUI surface: semantic view IR, DOM adapter first — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-SLOP-ADR ADR-04.3 CLI surface: schema-derived, scriptable, stable — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-SLOP-ADR ADR-04.5 MCP surface: agent parity with identical guards — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-SLOP-ADR ADR-04.4 TUI surface: honest v0, same keymap, first in cut order — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-SLOP-ADR ADR-04.8 Eject: readable standalone source, one-way, loss declared — approve / amend / reject — PM ____ date ____

### Sitting 4 — slop verification, presets, amendments

**TAP-16 — Slop verification / evidence / loss.** Incl. honesty
rules and DF claim wording lock (recorded under TAP-18).
  - [ ] SUBTAP-SLOP-ADR ADR-03.0 V0: static verification is the always-on floor — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-SLOP-ADR ADR-03.1 V1: definition-site tests, properties, contracts — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-SLOP-ADR ADR-03.2 V2: differential trace conformance is the workhorse — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-SLOP-ADR ADR-03.6 Loss-report algebra — approve / amend / reject — PM ____ date ____

**TAP-17 — Slop presets / adapters / seams.**
  - [ ] SUBTAP-SLOP-ADR ADR-02.1 Presets are data with a parameter manifest; one mechanism, four kinds — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-SLOP-ADR ADR-02.2 Preset expansion is reversible: provenance, structural override, undo, gated upgrade — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-SLOP-ADR ADR-02.6 Adapters lift/lower asymmetrically; T0/T1/T2; loss reports compose — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-SLOP-ADR ADR-02.7 Seams: stitch before transform; every boundary declared, contracted, costed — approve / amend / reject — PM ____ date ____

**TAP-18 — Contracts amendments freeze.** Each amendment recorded
once here (A4/A6/A7/A8 discussed in context at TAP-10/14/16 are
the same series, not separate decisions). Not part of the 80.
  - [ ] SUBTAP-AMEND A1 — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-AMEND A2 — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-AMEND A3 — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-AMEND A4 rung-change = Patrik tap, badge prints rung — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-AMEND A5 — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-AMEND A6 first-push kit checklist — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-AMEND A7 MCP stored-prompt-injection rule — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-AMEND A8 DF claim wording lock — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-AMEND A9 — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-AMEND A10 — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-AMEND A11 — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-AMEND A12 — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-AMEND A13 — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-AMEND A14 — approve / amend / reject — PM ____ date ____

### Sitting 5 — DF truth kernel I (hardest; own sitting)

Scope-model decision (five labels vs binary) is decided inside
this sitting from the one-pager; binary case read/steelmanned
before the recommendation (r6 P1.3). No silent default.

**TAP-19 — DF claims / verifier.**
  - [ ] SUBTAP-DF-ADR DF-001 Claim record: typed, scoped, supersedeable assertion — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-002 Evidence record: typed observation bound to subject and identity — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-003 Claim categories v1: versioned table, evidence slots — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-004 Verifier: pure, deterministic, fail-closed — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-005 Negative tests: the rejection catalogue is the contract — approve / amend / reject — PM ____ date ____

**TAP-20 — DF identity / independence (SECURITY, split out).**
  - [ ] SUBTAP-DF-ADR DF-006 Identity binding: pinned credential, no silent fallback — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-007 Independence: issuer ≠ producer for live claims — approve / amend / reject — PM ____ date ____

### Sitting 6 — DF truth kernel II

**TAP-21 — DF ledger / state machines.**
  - [ ] SUBTAP-DF-ADR DF-008 Ledger: append-only, hash-chained, gapless — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-009 Replay, projections, snapshots, anchors — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-010 State machine discipline — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-011 Lifecycle machines: PRD, node, plan, task, run, question, gate — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-012 Claim, fleet, job machines; partial convergence honesty — approve / amend / reject — PM ____ date ____

**TAP-22 — DF registry / daemon / storage / canonical forms.**
Incl. P0 storage mode decision.
  - [ ] SUBTAP-DF-ADR DF-013 One function registry; projections; gated writes — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-014 Daemon ownership, client handshake — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-015 Storage: Postgres 17 / PGlite, exact kernel schema — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-016 Canonical forms: IDs, JSON, digests, time — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-017 Invariants INV-F1..F12: enforcement map — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-018 Errors, idempotency, concurrency — approve / amend / reject — PM ____ date ____

**TAP-23 — DF secrets / authorization / bootstrap (SECURITY).**
  - [ ] SUBTAP-DF-ADR DF-019 Secrets: references only, boundary redaction — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-020 Authorization envelope and budget caps (kernel contract) — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-021 Bootstrap trust root and seed self-hosting boundary — approve / amend / reject — PM ____ date ____

### Sitting 7 — DF PRD / gates

**TAP-24 — DF PRD format / compiler / gates G0–G3.**
  - [ ] SUBTAP-DF-ADR DF-101 PRD format: markdown shell, typed blocks are the program — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-102 Compiler and IR: pure, deterministic, two hashes — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-103 Gate G0, well-formedness: exact pass/fail — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-104 Gate G1, traceability & completeness: exact pass/fail — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-105 Gate G2, ambiguity: questions, never silent defaults — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-106 Gate G3, contract completeness: definition sites or nothing — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-107 Clarification dialogs: tap-answerable, answer = DEC — approve / amend / reject — PM ____ date ____

**TAP-25 — DF derivers / decomposition / provenance.**
  - [ ] SUBTAP-DF-ADR DF-108 Derivers: skeleton, contracts, traceability — regenerable or conflict — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-109 Task decomposition: least-privilege tasks, human-approved plan — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-110 Reconciler: read-only diff, earns trust before repair — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-111 Provenance: verbatim request is the root of every trace — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-112 Scope labelling: scope in the record, projections never elide — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-113 Anti-false-green: claims bound to evidence, names prove nothing — approve / amend / reject — PM ____ date ____

### Sitting 8 — DF execution, security split out (P1.5)

Numbers (caps, hardware) are **not** approved in this sitting;
they require probe data first. Approving shape ≠ approving numbers.

**TAP-26 — DF execution identity / secrets / tool permissions
(SECURITY).** Reused-identity token scope stated explicitly.
  - [ ] SUBTAP-DF-ADR DF-202 Worktree / branch / PR lifecycle; GitHub adapter, reused identity, draft PR — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-205 Secrets: refs only, broker-injected, never in container by default — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-207 Tool permissions: capability grants, mediated tools, default-deny — approve / amend / reject — PM ____ date ____

**TAP-27 — DF execution sandbox / egress / model gateway
(SECURITY).** Container ≠ boundary; DNS/host-gateway scope stated.
  - [ ] SUBTAP-DF-ADR DF-201 Sandbox: container per run, allow_write enforced by mounts + diff — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-203 Model gateway: local-only, hardware gate, no silent API fallback — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-206 Network egress: default none, allowlist per capability — approve / amend / reject — PM ____ date ____

**TAP-28 — DF execution caps / failure / evidence (numbers
deferred until hardware probe).**
  - [ ] SUBTAP-DF-ADR DF-204 Budget caps: default-on, adjustable, hard stop — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-208 Failure, retry, idempotency, cancellation — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-209 Evidence producers and mock rejection — approve / amend / reject — PM ____ date ____

### Sitting 9 — surfaces/seam, freeze, deferrals, finals

**TAP-29 — DF surfaces + slop seam.** Seam approval is
conditional on slop rung known (TAP-09 re-confirmed at TAP-32);
record condition explicitly.
  - [ ] SUBTAP-DF-ADR DF-301 Surfaces and human/agent parity: one registry, seven projections, default-deny writes — approve / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-303 slop seams: sibling layers, shared substrate discipline, seams in fixed order — approve / amend / reject — PM ____ date ____

**TAP-30 — Provisional freeze (approve the freeze, not the
content).** These five are PROVISIONAL-UNTIL-P0-EVIDENCE; recording
here approves freezing them, not building them. Unfreeze gate:
P0 negative tests + ledger replay + per-ADR re-tap. The maturita
honesty rules inside DF-306 are excepted — adopted as discipline
now; the rest of DF-306 stays frozen.
  - [ ] SUBTAP-DF-ADR DF-302 Dockflow contract: panel as client, contract before code, coordinate-only — PROVISIONAL-FROZEN approve-freeze / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-304 Fleet isolation: per-repo fail-closed, honest n/N, no batch poisoning — PROVISIONAL-FROZEN approve-freeze / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-305 Self-hosting: definition, claim ladder, P4 gates — PROVISIONAL-FROZEN approve-freeze / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-306 Maturita evidence: demo arc, evidence packet, fallback honesty — PROVISIONAL-FROZEN (honesty rules excepted) approve-freeze / amend / reject — PM ____ date ____
  - [ ] SUBTAP-DF-ADR DF-307 Migration from old DarkFactory: keep / adapt / drop, no fork-and-patch — PROVISIONAL-FROZEN approve-freeze / amend / reject — PM ____ date ____

**TAP-31 — Scope-only deferrals.** Ratifies deferral, builds
nothing; anti-creep. Plus DF P5 list and framework/harness/model
later-not-dead, recorded in tap header.
  - [ ] SUBTAP-SLOP-ADR ADR-02.3 A language is a preset: mapping tables to/from L1, mandatory semantics, declarative first — approve-deferral / amend / reject — PM ____ date ____
  - [ ] SUBTAP-SLOP-ADR ADR-02.4 Preset composition and conformance levels P0–P3 gate what the planner may do — approve-deferral / amend / reject — PM ____ date ____
  - [ ] SUBTAP-SLOP-ADR ADR-02.5 LSP bootstrap: harvest proposals with provenance, never auto-trust; generate LSP in reverse — approve-deferral / amend / reject — PM ____ date ____
  - [ ] SUBTAP-SLOP-ADR ADR-03.3 V3: Quint scoped to declared abstractions and protocol invariants — approve-deferral / amend / reject — PM ____ date ____
  - [ ] SUBTAP-SLOP-ADR ADR-03.4 V4: proof hooks for named core definitions only — approve-deferral / amend / reject — PM ____ date ____

**TAP-32 — Maturita final.** CERMAT date/format/slot, subjects,
submission deadline, Czech narration + authorship sentence, demo
lock date, supervisor appendix, packet public/private. **Closes
the P1.6 circle:** TAP-08 and TAP-09 provisional approvals are
re-confirmed or amended here, on record. Record: ____ date ____

**TAP-33 — Dockflow relationship.** Target-vs-parallel decision +
GitHub App timing (blocks DF P3). Record: ____ date ____

## 5. Build gates — separate, last, per project

Neither gate may be tapped in the same sitting as ADR approvals,
and neither authorizes the other project. Precondition for both:
every sub-tap for that project recorded approve (or amend+re-tap),
TAP-02/TAP-03/TAP-04 resolved, §6 items for that track closed
under their checker rules.

**TAP-34 — BUILD GATE (slop only).** Scaffold authorized at the
rung recorded in TAP-09/TAP-32, hard stop as recorded, publish per
TAP-10. Nothing slop builds before this tap.
  - [ ] GATE-SLOP slop build gate (30th slop decision) — approve / amend / reject — PM ____ date ____

**TAP-35 — BUILD GATE (darkfactory-new only).** Scaffold
authorized for the phase recorded here (P0 first; P3/P4 remain
frozen per TAP-30). This gate is a tap, not one of the 50 DF ADRs.
  - [ ] GATE-DF darkfactory-new build gate — approve / amend / reject — PM ____ date ____

## 6. §3 done-tests restated with checker + evidence + repo-sync (P0-5)

Self-certifiable done-tests are downgraded to **drafted**. An item
closes only when: checker lane ≠ author lane (named in the
evidence, before checking), evidence location is a file/commit a
third party can open, and the repo-copy sync step (TAP-04) is done
or the stale-copy label is in place. Status below is as reported
by r5 + r6; parallel lanes may have moved items since — the
checker re-verifies current state, this table does not.

| §3 item | Status now | Checker ≠ author | Evidence location | Repo-sync step |
|---|---|---|---|---|
| 1 One tap list | **drafted** (this file; index §2 + repo copies stale) | lane ≠ this lane, named | this file §4 + §7 counts | TAP-04 push/label; index §2 replaced or pointed here |
| 2 r2/r3 fold into index | **drafted** (header deleted ≠ fold complete) | lane ≠ fold author | fold diff vs r2/r3 delta list | synced index copy checked |
| 3 Staffing/preflight/critical-path | open (TAP-06) | lane ≠ schedule author | schedule doc + throughput evidence | synced schedule copy |
| 4 Annex applied + fixture digests | open; digests from one throwaway script = **drafted** at best | second independent implementation or hand-computed minimal vectors, agree/disagree on record | fixture corpus + both digest sets | contracts in both repos amended, not hidden_files only |
| 5 P0-A amendments A4/A6/A7/A8 | **drafted** (checkable ≠ checked) | lane ≠ amendment author, checks each line | checklist with per-line check date | synced to both repos |
| 6 DF scope-model one-pager | **drafted** until TAP-19 sitting reads it | binary case steelmanned by non-recommending lane (P1.3) | one-pager + contradiction table | synced copy |
| 7 Fallback arc + provisional marking | **drafted** (hidden_files done; repo copies unmarked) | lane ≠ fallback/banner author | fallback file + banner locations | TAP-04; banners in public copies |
| 8 Adversarial pass on packet | findings listed; **not closed** | re-check lane ≠ fix author, same-model declared (TAP-01) | r6 file + re-check note | synced copies match checked state |

**Item-8 closure rule (P1.8):** item 8 closes only when (a) every
P0 it raised is fixed on paper or converted to a Patrik tap, **and**
(b) a declared re-check (same-model unless TAP-01 names external)
confirms each fix is actually in place in the files Patrik will
see, including repo copies. A findings list alone never closes it;
findings from the re-check reopen it. Recursion terminates only
at a re-check with no new P0s.

## 7. Count proof (grep, run on this file)

Expected partition: 29 slop ADR sub-taps + 1 slop gate = 30 slop
decisions; 50 DF ADR sub-taps; 80 total. Annex 8 and amendments 14
are recording lines outside the 80. Five DF lines carry the frozen
marker. Patterns below use bracket tricks so this section does not
match itself.

```
grep -c 'SUBTAP-SLOP-AD[R]' slop-r6-canonical-tap-list-2026-12-28.md   # expect 29
grep -c 'SUBTAP-DF-AD[R]'   slop-r6-canonical-tap-list-2026-12-28.md   # expect 50
grep -c 'GATE-SLO[P]'       slop-r6-canonical-tap-list-2026-12-28.md   # expect 1
grep -c 'GATE-D[F]'         slop-r6-canonical-tap-list-2026-12-28.md   # expect 1
grep -c 'SUBTAP-ANNE[X]'    slop-r6-canonical-tap-list-2026-12-28.md   # expect 8
grep -c 'SUBTAP-AMEN[D]'    slop-r6-canonical-tap-list-2026-12-28.md   # expect 14
grep -c 'PROVISIONAL-FROZE[N]' slop-r6-canonical-tap-list-2026-12-28.md # expect 5
# uniqueness: no ADR id recorded twice (anchored to recording lines
# only; prose mentions of ranges/ids are not recordings)
grep -E '^[[:space:]]+- \[ \] SUBTA[P]' slop-r6-canonical-tap-list-2026-12-28.md | grep -oE '(ADR-[0-9]+\.[0-9]+|ADR-0[0]|DF-[0-9]{3})' | sort | uniq -d  # expect empty
grep -E '^[[:space:]]+- \[ \] SUBTA[P]' slop-r6-canonical-tap-list-2026-12-28.md | grep -oE '(ADR-[0-9]+\.[0-9]+|ADR-0[0]|DF-[0-9]{3})' | sort -u | wc -l  # expect 79
```

Cross-check against sources (headings, 2026-12-28): slop ADR files
yield 28 headings ADR-01.1..ADR-04.10 set + ADR-00 = 29 lines
above; dfnew ADR files yield DF-001..021, DF-101..113, DF-201..209,
DF-301..307 = 21+13+9+7 = 50 lines above. Every ADR appears
exactly once; the five frozen DF ADRs appear once, marked frozen,
under TAP-30.

Residual Patrik taps: TAP-01..05 (T1–T5) block presentation
claims; TAP-02 blocks collecting any ADR approval; TAP-03 blocks
spikes; TAP-04 blocks trusting public copies; TAP-34/35 are the
only build authorizations and come last. **Verdict unchanged: not
ready to present as can't-do-better; no build authorized.**

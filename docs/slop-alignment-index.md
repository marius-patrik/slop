# slop — alignment index (all slop-*.md, 2026-12-27)

> ROUND 2/3 FOLDED IN (2026-12-28, r5 packet §3 fixes 1–2): the
> r2/r3 delta on schedule (§5), public repo (§3.3), L2 expose (§3.4),
> grammar (§3.12), protocol naming (§3.12), and staffing (§3.2, still a
> tap — see below) is now stated in this index; no section here is
> superseded by `slop-r2-synthesis.md`. That file is provenance only.
> **§2 is the one canonical tap list** for slop + dfnew (20 taps,
> build gate = tap 14, after every slop scope tap). Every other
> tap/approval list in the slop/dfnew docs is marked superseded in
> place and points here. Do not tap from any other list.

Status: **proposed alignment. Nothing built, nothing authorized.**
This file indexes the slop doc set (round 1 + r2/r3, §1), carries the
one canonical tap list (§2), resolves contradictions decisively, and
states what cannot be resolved on paper. Resolutions below supersede
the source docs **only once Patrik ratifies them** (§2 taps). Until
then they are recommendations with reasons, not silent edits.

Scope: round-1 files plus the r2/r3 delta as synthesized in
`slop-r2-synthesis.md` §2 and specified in the r2/r3 files (§1 rows
11–17); r4 harmonization/adversarial and the r5 approval packet
contribute the merged tap order and the still-open items named in
§2/§7. Upstream sources (FORGE, universal-transpiler design, decision
log, template-presets, IR/evidence schema spec, counter-fixture spec,
PRD schema) were not re-read; citations to them are as reported.
That is a stated coverage limit, not a claim of full audit.

---

## 1. Index of files

| # | File | Lines | Role | Authority after ratification |
|---|---|---:|---|---|
| 1 | `slop-vertical-slice-plan-2026-12-27.md` | 250 | One-day slice: thesis, scope, stack, schedule, acceptance, demo | Scope intent only. Schedule, Counter-via-CrudApp, cut order, and stack details superseded by §3/§4/§5 here |
| 2 | `slop-prd.md` | 707 | Requirements REQ-101…904, NFRs, acceptance AC-1…10, metrics, maturita | Requirement IDs stay canonical; individual REQs amended per §3 table |
| 3 | `slop-contracts.md` | 1,166 | Exact schemas: IR, preset, seam, loss, trace, params, diagnostics, INV-1…10 enforcement, validation order, examples | **Normative for wire/schema shapes**, with the amendments in §3.10. Beats ADR prose on any shape conflict |
| 4 | `slop-adr-01-kernel-ir-dsl.md` | 534 | ADR-01.1 TS-now/Rust-later · 01.2 IR layers + two hashes · 01.3 narrow DSL | Decision record; hash/optional/datetime details amended by contracts (§3.6) |
| 5 | `slop-adr-02-presets-adapters.md` | 599 | ADR-02.1…02.8 presets, reversibility, language presets, P0–P3, LSP, T0/T1/T2, seams, slice boundary | Full-framework shape; slice claims narrowed (§3.7). `fw/*` preset IDs superseded by `slop/*` |
| 6 | `slop-adr-03-verification-storage.md` | 976 | ADR-03.0…03.6 V0–V4, traces, Quint scope, Postgres/PGlite/ledger, loss algebra | Verification grammar canonical; storage amended by daemon decision (§3.1); loss cost/waiver amended by contracts (§3.10) |
| 7 | `slop-adr-04-surfaces-eject-maturita.md` | 1,039 | ADR-04.1…04.10 registry, GUI/CLI/TUI/MCP/API, multicall, eject, demo, naming | Surface decisions canonical with amendments: exposure default, exit codes/envelope, daemon verbs, TUI stretch (§3) |
| 8 | `slop-risks-spikes.md` | 485 | Adversarial review R1–R14, contradictions C1–C15, spikes F1–F12, degraded ladder sketch | Not a spec. Its findings are adopted/rejected explicitly in §3; spikes F9/F8/F1/F6/F11/F12 become build gates (§5) |
| 9 | `slop-scaffold-agent-rules.md` | 293 | Repo tree, package DAG, lanes A–F + integrator, evidence packets, CI gates | Build mechanics canonical; tree/schedule amended for daemon + revised blocks (§5) |
| 10 | `slop-alignment-index.md` (this file) | — | Index, **canonical tap list (§2)**, contradiction resolutions, degraded ladder, preflight, impasse | Proposed. Becomes the top slop doc only on Patrik ratification |
| 11 | `slop-r2-contracts-amendments.md` | 1,271 | Amendments A1–A14 to contracts (envelope/exit/loss/ledger/hash/effects/expose) | Normative amendments; freeze = tap 11. Beats ADR prose + §3.10 where finer |
| 12 | `slop-r2-adr00-daemon.md` | 1,060 | ADR-00 full: daemon lifecycle, `slop.rpc/1`, auth, concurrency, F9/F6 | Decision record for tap 7; §3.1 is its summary |
| 13 | `slop-r2-examples.md` | 1,842 | Counter/SnippetVault/legacy/eject written in full; C-EX register | Grammar existence proof; C-EX fixes in row 17 govern where they conflict |
| 14 | `slop-r2-verification-spikes.md` | 728 | Parity/traps/V-report, spikes F1–F12 exact procedures | Verification procedure canonical for tap 10 |
| 15 | `slop-r2-adversarial-audit.md` | 516 | P0/P1 findings that forced r3 | Evidence, never spec (like row 8) |
| 16 | `slop-r3-schedule-scaffold.md` | 335 | Staffing, preflight P1–P11, 11:15 schedule, hard-10:00 cuts, tree/DAG/lanes/CI, PRD amendments | Schedule/scaffold canonical (§5 summary); staffing + preflight pricing still taps 2–3 (r4 A1/A2) |
| 17 | `slop-r3-grammar-public-boundaries.md` | 539 | C-EX-01..13 grammar fixes, public-repo rules, slop/Dockflow/dfnew boundaries, maturita arc | Grammar/public/boundary canonical (§3.12 summary); freeze = taps 4/8/19 |
| — | `slop-r2-synthesis.md` (70), `slop-df-harmonization-r4.md`, `slop-df-adversarial-r4.md`, `slop-approval-packet-r5-2026-12-27-2346.md` | — | Round synthesis, cross-track harmonization, adversarial r4, r5 readiness audit | Provenance/evidence. Their tap lists are superseded by §2 here; r5 §3 items 3–8 remain open |

Proposed authority order once ratified:
Patrik live decision > this index (§2 taps, §3 resolutions) >
`slop-r2-contracts-amendments.md` A1–A14 + `slop-contracts.md`
(shapes) > ADR-00…04 + r3 grammar C-EX (decisions) > PRD as amended
(r3 schedule §7) > r3 schedule/scaffold (mechanics) > slice plan
(intent) > risks/audits/packets (evidence, never spec).

One structural finding before anything else: **there is no ADR for
state ownership**, the riskiest decision in the stack (risks R1).
ADR-03.5 gestures at it ("surfaces share the kernel process or go
through it — stated, not discovered") but no doc designs it, prices
it, or puts it in the schedule. §3.1 proposes it as new ADR-00 and
puts it in tap 7, before the kernel/surface decisions that depend
on it (taps 8–13).

---

## 2. Canonical tap list — THE one list (slop + dfnew)

**This is the only tap list. Tap from here, nowhere else.** It merges
harmonization-r4 bundles 0–15, adversarial-r4 taps 1–11 (A5: build
gate last, schedule P1 wins), synthesis §4, index round-1 §2,
dfnew-index approval groups, and r3-grammar §5, as assembled in the
r5 approval packet §5 (2026-12-28 fold-in; DF-301, missing there, is
in tap 7), reordered per r6 adversarial P0-2 (staffing before
priority; surfaces/eject + deferrals before the build gate — r5 had
the gate at 12, surfaces at 13). **Gate-definition caveat (r6 P0-1,
unresolved):** Patrik's gate is "explicitly approves every ADR";
these 20 taps bundle 80 decisions. Until Patrik taps the definition
(per-ADR recorded checklist inside bundle sittings — §2.1 is the
slop checklist — or amended gate wording), this list must not be
presented as satisfying "every ADR". R6 also created taps T1–T5
(`slop-packet-adversarial-r6-2026-12-28.md`); not yet folded into
this list — parent integration pending, do not tap them separately
without that fold. Each tap: **approve / amend / reject**. Stop at the first
reject/amend invalidating downstream; do not collect approvals past
a broken dependency. Record each tap dated here (supersession, not
edit). Estimated sitting: taps 1–5 first (duration unpriced until taps 1–2 land; r5's 60–90 min assumed bundles 0–3), rest can
split across sittings. Partial ratification = no scaffold for the
unratified track. Amend inside a tap re-opens only dependent taps.
Nothing builds before tap 14.

| Tap | Decision (approve / amend / reject) | Covers |
|---|---|---|
| 1 | Staffing truth (r4 A1): 4 named builders, or Annie+subagents 2-track re-priced schedule + independence claim downgraded. **Unresolved in sources** (r3 schedule §1 vs r3 grammar §3) — this tap decides, paper does not; before priority (tap 2) because capacity bounds it | A1; r3 staffing |
| 2 | Priority this week: Dockflow vs slop day vs DF P0 (museic ASAP stands); Percy stays Dockflow? | harmonization bundle 0; adversarial 1 |
| 3 | Slop rung/day shape: L2 committed, TUI out at preflight; prep-day + 11:15 elapsed vs hard-10:00 cuts incl. A3 critical-path cut; preflight re-priced (A2, 90-min label not trusted); midpoint (45 min) + rehearsal times booked | ADR-02.8; A2/A3; r3 schedule §§2–4 |
| 4 | Naming/public: `slop` (+`slop-lang` fallback), availability check before first push, LICENSE MIT/Apache-2.0 for slop **and** dfnew, SECURITY stance, first-push kit (A6: synthetic seed, local gitleaks pre-push, repo state verified) | ADR-04.10; r3 grammar §2; A6 |
| 5 | Substrate annex C1–C8 as `substrate/1` (hash preimages, ledger genesis/digest/append, envelope/exit picks, `slop-verify` reserved-until-seam-1). Paper application = r5 §3 item 4, not yet done | harmonization bundle 2 |
| 6 | DF truth kernel DF-001..021: five scope labels vs binary, categories incl. `kernel`, freshness 7d/30d/24h, subject union, P0 storage mode (PGlite vs server Postgres) | dfnew ADR-01; P0-2 |
| 7 | Slop ADR-00 daemon + ADR-03.5 storage (as amended by annex); DF-301 core | ADR-00 (r2 full text); §3.1 |
| 8 | Slop kernel/DSL/IR: ADR-01.1, 01.3 + r3 grammar C-EX-01..13 freeze, 01.2 | §3.12 |
| 9 | Exposure/registry: ADR-04.6/04.1/04.7 (L2 expose `[gui,cli,mcp]`, API off); MCP destructive opt-in + injection rule (A7); rung-change = Patrik tap + badge prints rung (A4) | §3.4/§3.5; A4/A7 |
| 10 | Verification/evidence: ADR-03.0/03.1/03.2/03.6 + honesty rules (front-door, trap classes, no waivers); DF claim wording lock (A8) | §3.8; r2 verification |
| 11 | Presets/adapters/seams: ADR-02.1/02.2 narrowed claim, 02.6, 02.7; contracts amendments A1–A14 freeze | §3.7/§3.9 |
| 12 | Surfaces/eject: ADR-04.2 GUI floor, 04.3, 04.5, 04.4 TUI-out-at-L2, 04.8; DF-302 Dockflow contract | §3.10; before build gate per r6 P0-2 |
| 13 | Scope-only deferrals, one tap: ADR-02.3/02.4/02.5, 03.3 Quint, 03.4 proof; DF P5; framework/harness/model later-not-dead | old §2 #26–30 |
| 14 | **BUILD GATE (slop)**: scaffold authorized, rung L2, hard stop, publish per tap 4. Nothing builds before this tap | old §2 #1; after all slop scope taps (A5/P1 + r6 P0-2) |
| 15 | DF PRD/gates DF-101..113: seed scope P0–P1 exact + STAGE; dfnew PRD/contracts/scaffold wholesale after its ADRs | dfnew ADR-02 |
| 16 | DF execution DF-201..209 minus numbers: hardware path tap only with B1/B2 probe data; caps unnumbered until then | dfnew ADR-03 |
| 17 | Fleet/self-host/migration DF-304/305/306/307 (provisional until P0 evidence) | dfnew ADR-04 |
| 18 | Seams DF-303 last, only with slop rung known | dfnew ADR-04 |
| 19 | Maturita: one arc (DarkFactory leads), Czech narration, authorship sentence, slop-only fallback, demo lock date when CERMAT known | ADR-04.9; r3 grammar §4 |
| 20 | Dockflow target-vs-parallel + GitHub App timing (blocks DF P3) | adversarial 11 |

### 2.1 Slop decision inventory (not a tap order)

The 30 slop decisions (28 ADRs + build gate + ADR-00), defaults
amended by the r2/r3 fold-in. **Inventory only** — approval order is
the tap table above; `#` numbers are kept because §3 cross-refers
to them. Dfnew's 50 ADRs are inventoried in `dfnew-alignment-index.md`.

| # | Decision | Recommendation (default tap) | If rejected |
|---|---|---|---|
| 1 | **Build gate** (not an ADR) — **tap 14, not first** | Approve only after taps 1–13: scaffold authorized, rung L2, hard stop, public per tap 4; framework phase not reopened | No scaffold; docs park as design |
| 2 | **ADR-04.10 Naming + public repo** (r3 grammar §2) | Approve amended: `slop` everywhere (CLI, `.slop`, repo, `slop/*` preset IDs, `slop.lock`); FORGE/`fw` retired; **public repo per Patrik order**, availability + license + secret scan in preflight before first push, fallback `slop-lang` | Rename now, before scaffold multiplies identifiers; downstream docs re-spell |
| 3 | **NEW ADR-00 State ownership** (§3.1) | Approve: one local daemon owns PGlite + ledger + kernel; GUI/CLI/TUI/MCP are clients | Must pick Postgres-server or single-process demo instead (§7 impasse). No fourth option exists |
| 4 | **ADR-03.5 Storage** | Approve amended: Postgres canonical, PGlite embedded inside daemon, ledger single-writer, SQLite export-only, JSON fallback = degraded rung L4 only | Store story and demo clause rewritten before kernel work |
| 5 | **ADR-01.1 Kernel language** | Approve: Bun+TS slice kernel, Rust later behind parity gate, anti-leak rules binding | Rust day-one = slice day almost certainly fails; say so and re-plan |
| 6 | **ADR-01.3 DSL syntax** | Approve: narrow frozen `.slop` subset first; TSX/Rust/Python equal frontends later via presets; body language = contracts §1.5 exactly | Authoring story reopens; parser block cannot start |
| 7 | **ADR-01.2 IR layers + hash** | Approve amended (§3.6): L0–L3, L1 truth, `semantic_hash` excludes all `origin`, `artifact_hash` includes it | Identity/round-trip claim undefined; F1 cannot pass |
| 8 | **ADR-04.6 API + exposure default** | Approve amended (§3.4): explicit per-surface, API off/opt-in, no slice API adapter, at L2 both apps `expose=[gui,cli,mcp]`, no `tui`/`api` anywhere (r3 P9, §3.4) | Expose-all transfers dashboard D4 to a framework; INV-3 story dies in defense |
| 9 | **ADR-04.1 One registry** | Approve: surfaces are projections, exposure is data, legality computed, no hand glue | Parity claim becomes discipline; thesis clause 2 false |
| 10 | **ADR-04.7 Multicall** | Approve amended: one dispatcher, `slop <app> …` slice shape, `./<app>` shim later, reserved verbs + `run` escape, daemon verbs added, mode explicit | Invocation shapes collide mid-build (action named `verify`) |
| 11 | **ADR-02.8 Slice boundary** | Approve amended (§4): committed target rung L2 (GUI+CLI+MCP, TUI out decided at preflight, not midpoint), L0 stretch, r3 hard-10:00 cut order | Original cut order falsifies thesis silently when TUI drops |
| 12 | **ADR-02.1 Presets as data** | Approve as full-shape; slice claim narrowed: manifest data + expansion **function**, engine designed not proven (§3.7) | Claiming preset-as-data proven by slice = false green R8 |
| 13 | **ADR-02.2 Reversible expansion** | Approve slice subset: provenance, structural override, diff, dead/unknown refusal; undo/upgrade deferred; layers = preset < app < CLI only | Dead-knob demo and explain lose their mechanism |
| 14 | **ADR-03.0 V0** | Approve: static floor, refusal not warning, dead-param + loss-presence are load errors | Honesty machinery becomes lint; INV-1/4 unenforced |
| 15 | **ADR-03.1 V1** | Approve: definition-site tests/properties/contracts, seeded, shrinking, executed counts only | No oracle anchor for V2; mutual agreement ≠ correctness |
| 16 | **ADR-03.2 V2 traces** | Approve amended (§3.8): front-door traces mandatory, oracle named, contracts trace format normative, "proven/identical" banned | Parity test tautological (R4); examiners/Patrik will find it |
| 17 | **ADR-03.6 Loss algebra** | Approve amended (§3.10): lattice + composition; contracts cost tuple; `kind` field added; **no waivers in slice** | Multi-step transform claims unaggregated vibes |
| 18 | **ADR-02.6 Adapters T0/T1/T2** | Approve: asymmetric lift/lower, per-definition-per-target tiers, refusal + seam offer | "Any language to anything" overclaim returns |
| 19 | **ADR-02.7 Seams** | Approve slice subset: one sidecar seam, typed JSON-lines, timeout/cancel; summarize = deterministic extractive, effect `compute:local` (§3.9) | Stub behind `ai:local` = mocked-live (R11) |
| 20 | **ADR-04.2 GUI** | Approve amended: semantic view IR, **plain TS+DOM+CSS primary** (no React/Vite/Tailwind day one), OLED, adjustable floor params, Patrik live view = acceptance (midpoint F11, 45 min booked) | React route reopens scaffold risk; GUI block re-estimated |
| 21 | **ADR-04.3 CLI** | Approve amended: schema-derived flags, contracts exit codes + envelope normative (§3.10), idempotency keys | Two exit-code tables ship; scripts/agents break |
| 22 | **ADR-04.5 MCP** | Approve amended: generated tools, identical guards, stdio proxy to daemon, destructive actions opt-in per action, actor in ledger | MCP = privileged backdoor (R12), INV-3/8 false |
| 23 | **ADR-04.4 TUI** | Approve amended: raw-ANSI v0, same keymap, labelled; **out at L2, decided at preflight** (r3); any later TUI = new rung decision with own verify/rehearsal | TUI committed = schedule must find ~1h elsewhere (§7) |
| 24 | **ADR-04.8 Eject** | Approve amended: readable codegen for demo-class apps (GUI+CLI+schema+DDL+tests), loss declared, spike at hour ~1, no interpreter-in-trench-coat | Eject tier relabelled in thesis (rung L6) or eject blocks demo |
| 25 | **ADR-04.9 Maturita demo** | Approve amended (r3 grammar §4): one combined arc, DarkFactory thesis leads, slop honesty beats, Czech narration recommended, authorship sentence, recorded fallback, rehearsal ×2 + spring-2027 re-rehearsal | Demo script drifts from build reality |
| 26 | **ADR-02.3 Language presets** | Approve scope, defer build: mapping tables + mandatory semantics; slice authors minimal real `slop/python` + `slop/typescript` manifests (implemented constructs only, P1) | Full preset engine enters slice = day dies |
| 27 | **ADR-02.4 Composition + P0–P3** | Approve scope, defer enforcement; CrudApp conformance corrected P2→P1 in contracts example | Planner rights ungraded; overclaim by default |
| 28 | **ADR-02.5 LSP bootstrap** | Approve scope, defer build: harvest = proposals with provenance, never auto-trust; reverse LSP later | Roadmap claim without trust model |
| 29 | **ADR-03.3 Quint V3** | Approve scope, defer build: protocol invariants only, declared finite abstraction, counterexample replay mandatory | Quint logo in diagram without slice reality = claim cut |
| 30 | **ADR-03.4 Proof V4** | Approve scope, no build: named core definitions only, solver assumptions stated | V4 vapor inflates V2/V3 wording |

All 28 existing ADRs appear exactly once above (01.1–01.3, 02.1–02.8,
03.0–03.6, 04.1–04.10), plus the build gate and new ADR-00.
Tap coverage: #1→14, #2→4, #3–4→7, #5–7→8, #8–10→9, #11→3,
#12–13→11, #14–17→10, #18–19→11, #20–24→12, #25→19, #26–30→13.

---

## 3. Contradictions — resolved / proposed resolution

### 3.1 State ownership + PGlite multi-process (R1, the big one) — RESOLVED by new ADR-00

The contradiction: GUI server, CLI invocation, MCP stdio server, and
TUI are separate processes (slice §1.6, scaffold lanes); the store is
embedded PGlite (slice §1.5, ADR-03.5); embedded DB per process means
divergent databases — MCP increments a counter the GUI never sees,
and the demo opener fails live. Shared on-disk PGlite files have no
specified locking/concurrency story. The hash-chained ledger likewise
needs a single writer; "supersede, never overwrite" is not a
concurrency protocol. No doc prices the fix.

**Resolution — local daemon, decided:**
- One long-lived `slop serve <app>` daemon process owns the kernel,
  PGlite store, ledger (single writer, mutations serialized in one
  transaction with the entity write), and sidecar supervision.
- GUI is served by the daemon. CLI, TUI, and the MCP stdio server are
  thin clients: they send action/query calls to the daemon and render
  results. No surface opens PGlite. No surface executes action bodies.
- Transport: loopback TCP (`127.0.0.1`, ephemeral port) + JSON-lines,
  reusing the seam wire discipline (contracts §4.1): hello with
  schema-hash handshake, typed errors, trace IDs. A random token in
  `.slop-data/<app>/daemon.json` (mode 0600) authenticates clients.
  This internal RPC is **not** the API surface (§3.5): no OpenAPI, no
  non-loopback bind, no claim.
- Lifecycle: `slop <app> gui|tui|<action>` auto-starts the daemon if
  absent, connects if present; `slop <app> status|stop` manage it
  (new reserved verbs, §3.10). Schema-hash mismatch on connect =
  refusal naming both hashes + `stop` instruction; never silent drift,
  never silent restart under a running GUI.
- Concurrency: daemon serializes mutations; concurrent CLI+MCP
  increments both land, ledger chain verifies. This is spike F9's
  falsifier, run in block 0–1 before kernel features (§5).
- Honest labelling: this is brainless mode's embryo and the docs must
  say so. Slice claims **local daemon only** — no offline outbox, no
  hybrid sync, no SSH transport (F5 unchanged, still deferred).
- Eject consequence: ejected app ships its own small server process
  (GUI+CLI over the same store file); eject README states it.

Rejected alternatives: Postgres server for the demo (install friction,
kills embedded/offline story, contradicts ADR-03.5 mode design);
shared PGlite files (unspecified locking = corruption risk discovered
live); in-process surfaces only (parity demo becomes one process
wearing four hats — the tautology R4 warns about).

Cost, priced in: daemon + client RPC is real work (~400–600 lines
incl. lifecycle/token/handshake) that no schedule block contains.
It is paid for by the L2 committed target (§4): TUI stretch,
emit-Python cut first, plain-DOM GUI. There is no version of the day
that adds the daemon and keeps every original line item.

### 3.2 Schedule arithmetic + TUI cut (R2, C15) — RESOLVED by re-targeting

The contradiction: ~4–6k tested lines in 10h across six subsystems,
gates and rehearsal in "buffer"; cut order starts with TUI, which is
one of the four surfaces in the thesis sentence — cutting it falsifies
the claim while the plan calls it a mitigation. Dates-dead/quality-first
(ratified) vs fixed 10h schedule (slice §6) is the same contradiction
one level up.

**Resolution:**
- Committed target = **rung L2** (§4). L0 (full thesis incl. TUI +
  emit-Python) is stretch, entered only if gates run ahead (F12).
- Cut order replaced: r3 schedule §3.1 hard-10:00 cuts in order
  (SnippetVault eject → summarize seam → gui-dom unverified line →
  trap classes unverified → SnippetVault reduced); §4 ladder governs
  claim wording at whatever rung is reached.
- **TUI is out at L2, decided at preflight** (r3, audit #2: midpoint
  TUI-in invalidates verify/README; TUI-out forces dead-exposure
  edits). Midpoint is F11 only (45 min booked, T+5:15): GUI live
  view, parameter change, explain-back, burn-rate/rung confirmation.
  Any later TUI = new rung decision, own verify/rehearsal.
- Buffer (45 min) + rehearsal ×2 are fixed-position, never absorb
  feature overrun (r3 §4). Overrun triggers cuts/rung swap same hour.
- Staffing, **unresolved — tap 2 decides**: r3 schedule §1 assumes
  4 builders + non-feature integrator (11:15 elapsed; 2 builders =
  2 days, 1 = pre-cut); r3 grammar §3 maps lanes onto Annie +
  subagents as 2 tracks. Both cannot be the plan (r4 A1). Until
  tap 2, the 11:15 claim is conditional on 4 named builders, and
  sealed-fixture independence is at most timing-sealed/same-model
  if subagents build it. Percy stays Dockflow unless Patrik
  reassigns him and records the Dockflow pause.
- Quality floor redefined explicitly for ratification: quality =
  thesis clauses true at the declared rung + evidence + GUI Patrik
  accepts live. Feature count flexes; truth does not. This ratifies
  slice §9's redefinition instead of smuggling it.

### 3.3 Naming (C2, R13) — RESOLVED

`fw` (transpiler placeholder) vs FORGE (blueprint codename, collides
with DarkFactory/factory) vs `slop` (slice/PRD/ADR-04.10). ADR-02
still writes preset IDs `fw/python`, `fw.lock`; contracts already use
`slop/crud-app`, `slop/python`.

**Resolution:** `slop` everywhere new — CLI, `.slop`, repo, preset IDs
`slop/*`, `slop.lock`, `.slop-data/`, diagnostic codes (`SLOP-*`).
`SLOP_` env prefix dropped — no env config layer (r3 P6). FORGE/`fw`
survive only as historical references; naming sweep to `slop` is
preflight P6, grep-verified in normative positions. **Public repo**
(Patrik order 2026-12-27 supersedes every local/private/
publish-closed statement in round-1 docs; r3 grammar §2): opens
exactly create + make-public; registry publish, outside merge, spend,
and post-push license change stay closed until tapped. Before first
push, in preflight: availability recorded (GitHub `marius-patrik/slop`,
npm incl. `@marius-patrik/slop` fallback, trademark sanity —
currently unchecked, no doc may assert otherwise), LICENSE tapped
(MIT recommended, Apache-2.0 the other eject-clean option; dfnew
included, tap 4), `SECURITY.md` stance, synthetic seed only (real
snippets local/gitignored), local gitleaks on the exact first-commit
tree before push (CI scan is second line), `MATURITA.md` defense
material stays private until after the defense. If collision blocks
the name: qualified repo `slop-lang`, CLI stays `slop` only if tapped.
Demo script explains the name once, including the Czech gloss
("slop" = nekvalitní AI-generovaný obsah), then uses it plainly.
Tone rule from ADR-04.10 stands: joke in the name, never in errors
or claims.

### 3.4 Exposure (C5) — RESOLVED

Dashboard D4 expose-all/no-gates (Patrik tap, for his own dashboard)
vs framework explicit per-surface vs slice `expose=[gui,tui,cli,mcp]`
with api off — the slice silently resolved an open tap. ADR-04.6
resolves it for slop but sets CrudApp default to `[gui,tui,cli,mcp]`,
which makes SnippetVault's `expose` override identical to the default:
a no-op override in the demo whose point is that overrides are
observable (INV-4). Contracts §11.2/§11.6 still show the old default
including `api`.

**Resolution:**
- Explicit per-surface exposure; nothing exposed until declared.
  D4 does not transfer from a single-operator dashboard to a
  framework that projects authority to agents.
- **At committed L2: Counter and SnippetVault both
  `expose = [gui, cli, mcp]`; no `tui`/`api` anywhere** — override,
  defaults, verify counts, README (synthesis §2.3, r3 P9, frozen in
  the rung file). This supersedes round-1's CrudApp `[gui,cli]`
  default + SnippetVault `[gui,tui,cli,mcp]` override: at L2 that
  override names a dead surface. Observable-override proof moves to
  the parameter fixtures (unknown override `SLOP-PARAM-001`,
  dead-knob fixture `SLOP-PARAM-002`, C-EX-08).
- App `expose` is a ceiling; per-definition exposure is a subset and
  any narrowing needs a stated reason — silent per-surface absence
  is not allowed. `snippet.summarize` at L2 is `[cli,gui,mcp]`,
  matching the app ceiling, no TUI degradation to declare.
- Destructive actions (delete/reset) require per-action opt-in for
  MCP exposure, on top of app exposure (R12). `secrets:*` effects
  block MCP/API projection without guard + redaction (V0 refusal,
  already fixtured in contracts INV-3).
- Dead-exposure rule: `expose` naming a surface with no adapter
  (api in slice, tui if cut) = INV-4 load error, not a no-op.
  Corollary for parameters: `layout.ratio` overridden while `gui`
  and `tui` are both unexposed = dead override error. A parameter is
  live iff at least one **exposed** surface observes it.

### 3.5 API off (ADR-04.6 vs "every surface" claim) — RESOLVED

**Resolution:** ADR-04.6 stands as written, with §3.4's default
amendment. API is in the registry vocabulary, L2 legality, and
`explain` output from day one; no HTTP adapter in the slice;
`expose` containing `api` = dead-surface refusal; post-slice contract
(GET queries / POST actions + idempotency-key / OpenAPI / typed-error
mapping / schema-hash header) fixed now. No unauthenticated
non-loopback bind ever by default; `serve` inherits the rule.
The daemon's internal loopback RPC (§3.1) is not the API and must
never be demoed or counted as one. README/demo wording: "four
surfaces (three at L2) + a specified fifth, off" — never "every
surface" unqualified.

### 3.6 Hash / origin / canonical form (C9, R14) — RESOLVED, contracts amended

Three variants exist. ADR-01.2: `semantic_hash` excludes all `origin`;
`artifact_hash` includes it. ADR-02.2: hash excludes span, includes
preset identity. Contracts §0.3: `semantic_hash` excludes only
`origin.span` (preset/layer/parameter stay in); `content_hash`
includes everything. Also: ADR-01.2 optional-absent = `null`;
contracts: optional fields absent, never `null`, except whole-argument
optional. ADR-01.2 datetime = schema type with explicit timezone;
contracts: RFC 3339 UTC string. ADR-01.2 int beyond safe range =
bigint/string encoding; contracts: int64 checked overflow, typed error.

**Resolution — one pair of names, ADR-01.2 semantics, contracts precision:**
- `semantic_hash`: canonical L1 excluding **entire `origin`** (and any
  `doc` field, test results, evidence). Identity of meaning: moving
  code, reformatting, re-expanding from another preset layer, or
  hand-authoring what a preset generated all keep it. Changing body,
  effects, guard, contracts, tests, or tier changes it.
- `artifact_hash`: canonical L1 including `origin`. Provenance/build
  identity; detects hand-edited generated output and preset drift.
  Contracts `content_hash` is renamed `artifact_hash` everywhere
  (pre-build rename is free; post-build it is a schema bump).
  Schema-hash handshake (daemon, seams) uses `artifact_hash` of the
  exposed schema.
- DSL ≡ JSON, hash-equal means exactly: `parse(print(L1))` has equal
  `semantic_hash`; printer idempotent. It never means DSL bytes hash
  to JSON bytes. Author formatting/comments are L0 trivia, not
  preserved through L1 — stated limitation. No `doc` field in slice
  v1; CLI/MCP descriptions generate from signature + effects +
  contracts (ADR-04.3/04.5 already allow this). Doc comments are a
  schema-bump decision later, not a silent slice feature.
- Contracts win on: absent-not-null, UTC-only datetime in v1,
  int64 checked overflow (never wrap, never bigint-promote, never
  JS `number` beyond safe range — range-checked at the boundary),
  canonical JSON byte rules (§0.3), one absent representation.
- F1 fixture must include: comments, Czech diacritics + non-BMP
  strings, floats, defaults, preset-expanded defs, CRLF file,
  renamed field, span-only edit (semantic stable, artifact changes),
  effect-row edit (both change). Determinism claimed only for
  platforms actually run; single-platform evidence labelled as such.

### 3.7 Preset-as-data vs preset-as-code (R8, C6, C12) — RESOLVED by honest claim

INV-9/ADR-02.1: presets are data. Slice §1.3/PRD REQ-301: CrudApp =
manifest JSON + expansion **function**. Contracts `ExpandRule` carries
only `id_template` + `when` — it cannot express action bodies, views,
or keymaps, so the manifest alone provably does not determine the
expansion. The slice therefore does not prove the preset mechanism,
while the demo arc implies it does. Parameter count is likewise
unsettled (FORGE's illustrative 47 vs contracts' 4 abridged vs
ADR-04.2's GUI params).

**Resolution:**
- Slice claim, verbatim for README/demo: "one app preset with a data
  manifest (parameters, provenance, dead-knob refusal) and a
  hand-written expansion function; the preset **engine** — expansion
  and language mapping as pure data — is designed (ADR-02) and gated
  by spike F2-full, not proven by this slice."
- Manifest frozen in preflight with the real parameter list, no
  "abridged": `expose`, `layout.ratio`, `keymap.profile`,
  `theme.accent`, `storage.mode`. `density` is **not** a parameter
  unless the GUI implements it — a declared-but-unimplemented knob is
  the exact Dash Live failure INV-4 exists to kill. Search limit 50
  stays a query-body literal + property, not a parameter.
- Dead-parameter detector claim bounded honestly: declared
  `observable` targets + perturb-and-observe conformance fixture
  (contracts §3.1) + per-exposed-surface liveness (§3.4). It does not
  prove unobservability in general (undecidable, R7); planted fixture
  is read-but-ignored style, authored independently of the detector.
- `.df` does not exist in the slice. Parameters live in `.slop`
  overrides + manifest JSON. Layers are exactly preset-default <
  app-override < CLI (contracts §7); ADR-02.2's user/env layers are
  deferred — an env layer is ambient config and contradicts INV-3
  until designed. `.df` syntax (TOML vs DF-JSON) stays an open tap
  for the framework phase.
- Language presets in slice: minimal **real** manifests for
  `slop/python` and `slop/typescript` — semantics section + node_map
  entries for exactly the constructs the lift/emit implements,
  conformance P1. The lift consults the refuse entries at minimum.
  A preset hash in a loss report must hash a manifest that exists;
  stub manifests with invented hashes are false green. CrudApp
  conformance in contracts example corrected P2 → P1.

### 3.8 Verification honesty (C10, C11, R4, R5) — RESOLVED

- **Parity traces enter through real front doors** (R4): HTTP request
  to the daemon-served GUI action path, argv to CLI, JSON-RPC to MCP,
  keystrokes to TUI if present. In-process interpreter is the oracle,
  never counted as a surface. Type-coercion attacks (`"2"`, `2.5`,
  `-1`, huge int, unicode title) are in the trace generator; error
  kind + exit/envelope equivalence asserted, not just success values.
  Planted-divergence and dead-knob fixtures are authored by someone
  who did not write the harness, sealed until verify runs.
- **Translation traces report per trap class** (R5), not one 10k
  number: negative floor-div/mod, 2^53±1, bigint clamp, Czech
  diacritics + non-BMP length/index/split, empty/whitespace strings,
  dict ordering, truthiness edges, float formatting. Generator seeded
  with edge values. A trap class with zero generated cases reads
  `unverified` in the report, not silently absent.
- **Effect checking, slice truth** (C10): declared rows + static
  composition check over core calls/builtins (contracts §1.3/§10) +
  runtime `ctx` enforcement. No inference from Python/native bodies;
  foreign effects are declared-only. Docs say exactly that; "inference
  checks declarations" is the full-shape claim, not the slice claim.
- **V3/V4 absent means absent** (C11): Quint/proof appear in demo only
  as roadmap + spike + kill criterion. No architecture-diagram logos
  without "not in slice" labels. Selection invariant
  (`selected ∈ list ∨ null`) is a V1 stateful-sequence property over
  the view model in the slice — it is view state, not store state,
  and must not be dressed as model checking.
- Trace format: contracts §6 normative (fixed clock, seeded IDs,
  exact float compare). ADR-03.2 normalization rules apply to
  recorded traces later, under a trace-format version bump that
  invalidates prior V2 claims. Verify runtime: evidence cached with
  hashes + live small-N run in demo; counts always executed counts.

### 3.9 Demo apps, bodies, sidecar, eject (R3, R6, R9, R11) — RESOLVED

- **Counter is hand-declared, not `CrudApp<Counter>`** (R9). A preset
  expanding to create/update/delete/list/search over a singleton
  counter is semantically wrong and lets `update value=-5` bypass
  `inc`'s contract. Counter = hand entity + store + actions + view;
  SnippetVault = the preset proof. Slice §5/PRD §9.1 examples amended.
- **Body language frozen = contracts §1.5** (R3): `Expr`/`Stmt`, no
  loops, closed builtin registry. Counter and SnippetVault `.slop`
  sources written out in full, no ellipses, reviewed before parser
  work — they are the grammar's existence proof. Two contract gaps
  closed by amendment: add builtin `list.take` (search limit; result
  order = store insertion order, declared) and `clock.now` (created
  timestamp; `create` carries `clock` effect — contracts example
  currently never sets `created`). No sort builtin in v1; claiming
  sorted search would need one plus stability semantics.
- **Summarize is real or absent** (R11): deterministic extractive
  summarizer in Python (first-N-lines/keyword), effect renamed
  `compute:local` (effect vocabulary amended, §3.10). No stub, no
  model, no `ai:local` label on non-AI code. Seam contract
  (timeout/cancel/typed errors) is still fully exercised — that was
  always the point. If a local model is ever wired, effect becomes
  `ai:local` in the same commit, labelled in UI.
- **Eject = codegen, scoped** (R6): readable TS handlers for
  demo-class apps (entities/actions/queries, GUI+CLI, schema, DDL,
  definition tests as ordinary tests), built and run in a clean dir
  with no slop present. Not an interpreter + IR-JSON bundle. TUI/MCP
  emission and ledger history are declared loss in `README.eject.md`;
  sidecar copied with seam contract documented; data export is a
  separate explicit operation. F8 spike on Counter skeleton at
  hour ~1, before features exist to eject. If codegen scope fails,
  rung L6 relabels the claim — it does not quietly ship the trench
  coat.

### 3.10 Shape conflicts inside the docs — RESOLVED, contracts win + amendments

| Conflict | Resolution |
|---|---|
| Exit codes: ADR-04.3 (0/2/3/4/5/6/70) vs contracts §8 (0/1/2/3/4/5/6, different meanings) | Contracts table normative. ADR-04.3 amended. Runtime guard refusal = typed error, exit 1. Add `SLOP-STORE-003` daemon/store unavailable, exit 4 |
| CLI envelope: ADR-04.3 `{ok,result,meta}` vs contracts `{ok,value}` / `{ok:false,diagnostics}` | One shape: success `{ok:true, value, meta:{ir_hash, ledger_event}}`; failure `{ok:false, diagnostics:[…]}`. Contracts §8 amended to add `meta` |
| Loss cost: ADR-03.6 lexicographic (refused, worst verdict, shim, seam, runtime) vs contracts `[refused, tier_rank_sum, shim, seam]` | Contracts tuple normative for slice. Runtime weight joins by schema bump when a planner actually searches |
| Loss entry `kind`: ADR-03.6 enumerated kinds vs contracts entry with `code`/`construct`, no kind | Add `kind` enum (ADR-03.6 vocabulary) to contracts `LossEntry`; unknown kind = V0 error |
| Waivers: ADR-03.6 waiver record vs contracts silent | **No waivers in slice.** Refused ships only via a different plan (seam). Waiver = later schema bump |
| Ledger event: ADR-03.5 (delta, idempotency_key, schema_hash) vs contracts §6.1 (args/result hashes, no delta) | Merge: contracts event + `delta` + `idempotency_key` + `schema_hash`. Rebuild-from-ledger is then a real tested operation, not a slogan |
| Effect vocabulary: `ai:local` for stub summarize | Add `compute:<scope>`; summarize uses `compute:local` (§3.9) |
| Reserved verbs: ADR-04.7 list vs daemon lifecycle + `graph`/`completion` unimplemented | Reserved: `gui tui serve status stop verify explain ir expand graph eject completion help version run`. `graph`/`completion` reserved-but-unimplemented in slice = roadmap diagnostic, never fake output; both cut from acceptance |
| `expand --undo`: contracts INV-2 fixture vs ADR-02.2 Full-only | Slice: diff only. Undo fixture removed from slice acceptance |
| Multicall shape (C13): `slop <app> <action>` vs `./<app> <action>` | Both, one dispatcher (ADR-04.7). Slice ships `slop <app> …`; app shim is stretch, labelled best-effort on Windows |
| GUI stack: React+Vite 30-min try (slice/PRD) vs plain DOM fallback | Plain TS+DOM+CSS is primary (§2.1 #20, tap 12). Removes Vite/Tailwind/React scaffold risk and one dependency class; view-IR proof gets cleaner, not weaker. GUI floor: OLED grayscale, split list/form, cmd+k palette, j/k/e, ratio/accent/keymap params live, one responsive tree, no page titles |
| Migrations claim (R14): generated DDL + reviewed diffs, one day | Claim DDL generation + initial migration only. A second migration is exercised only if a schema change actually happens during the day; otherwise "migrations" is roadmap wording |
| Kernel/authoring/renderer sequencing (C3, C4, C8) | ADR-01.1/01.3 + ADR-04.2/04.4 stand: TS kernel, `.slop` DSL, DOM GUI, raw-ANSI TUI now; Rust/TSX/Rune/ratatui later behind spikes. Sequencing, not hierarchy — demo says so |
| Stitch vs transform headline (C14) | Demo arc order fixed: surfaces/parity first, preset/refusal second, lift/emit third, seam (summarize) named as stitching proof, eject last. Transform does not headline over stitching |
| Store fallback (C7) | JSON file-ledger is rung L4 with thesis swap, never an equivalent mitigation. Fallback taken = claim downgraded same hour, same commit |

### 3.11 Remaining risks C1–C15 disposition

C1 order → §2 canonical taps (build gate = tap 14). C2 naming → §3.3. C3 kernel → ADR-01.1.
C4 authoring → ADR-01.3. C5 exposure → §3.4. C6 `.df` → §3.7.
C7 store → §3.10. C8 renderer → §3.10. C9 hash → §3.6.
C10 effects → §3.8. C11 verification → §3.8. C12 param count → §3.7.
C13 multicall → §3.10. C14 stitch → §3.10. C15 quality/date → §3.2.
R10 GUI quality → floor defined §3.10 + midpoint F11 checkpoint with
cut authority. R13 maturita → ADR-04.9 + F11 defendability test
(Patrik changes one parameter live, adds one field/action from docs,
explains one subsystem back; failure cuts scope to teachability).
R14 small items → §3.6/§3.8/§3.10; shell completion and `graph` cut.

---

### 3.12 Round 2/3 delta — folded in (grammar, protocol, boundaries, maturita)

Source: `slop-r2-synthesis.md` §2, specified in the r2/r3 files.
This subsection is the index-level statement; the r2/r3 files stay
normative for detail. Freeze taps: 4 (public), 8 (grammar), 11
(contracts A1–A14), 19 (maturita).

- **Protocol naming:** wire protocol `slop.rpc/1`; `daemon.json`
  schema `slop.daemon/1` (contracts' `slop-daemon/1` message naming
  renamed to rpc/1). Diagnostic codes = union, contracts ranges win;
  daemon adds `SLOP-DAEMON-001..008`, `SLOP-STORE-003..006`,
  `SLOP-CLI-001`, `SLOP-SURFACE-002`, `SLOP-LOSS-004`; no code reused
  with two meanings; integrator freezes the table in preflight.
- **Envelope/exit/loss/ledger/hash/effects:** r2 contracts amendments
  A1–A14 win over ADR prose and §3.10 where finer.
- **Grammar C-EX-01..13 normative** (r3 grammar §1): HandApp/PresetApp
  + expose ceiling; singleton store/seed/builtins; `fail` + `?`
  typed errors; view binding + real `theme.accent`; closed keymap
  intent set; test attachment/isolation/forall; slugify/word_count
  claim downgraded, builtin registry not grown; unknown-vs-dead
  param codes 001/002; `list.take`/`clock.now` registered,
  `compute:local`; search = case-sensitive contains, insertion
  order, limit 50 body literal; surface syntax frozen as one table
  (anything beyond examples + r3 does not parse in v1); eject runtime
  = PGlite declared dependency, loss declared. Until tap 8, no
  builder implements from the stale pre-C-EX examples.
- **Boundaries:** Dockflow = Percy app/dashboard; slop = standalone
  slice, own public repo/registry/daemon/ledger, plain-DOM GUI;
  darkfactory-new = factory successor; old DarkFactory archived,
  maturita paper subject only. Shared today = concepts, **not code**;
  no shared package/schema/versioning seam in the slice; factory
  adoption of slop = later spike, not a dependency either way.
  "DarkFactory absorption" / "factory builds itself with slop"
  wording is deleted from slop docs/demo.
- **Maturita:** one combined arc, DarkFactory thesis leads, slop
  honesty beats (r3 grammar §4 timed beats + cut order, honesty
  beats cut last); Czech narration recommended, name glossed once;
  authorship sentence said unprompted, wording Patrik-approved;
  recorded fallback from a real run; re-rehearsal spring 2027 on
  pinned deps. Slop-only fallback arc if the factory beat is absent:
  pre-written 2026-12-28 in `slop-only-fallback-arc-r6-2026-12-28.md`
  (r5 §3 item 7 lane) — tap 19 covers adopting it.
- **Push status (synthesis §5, unverified since):** public-repo push
  was blocked in that run; whether a `slop` repo now exists, is
  public, or holds anything must be verified and recorded in
  preflight (A6) — no doc here asserts its state.

---

## 4. Degraded thesis ladder

Rule: cutting scope without swapping the sentence is false green.
The integrator swaps thesis sentence in README + demo script +
`MATURITA.md` in the same commit as the cut/fallback. Rungs are
invoked by gate evidence (F12: any gate >50% over, or any block-0
fallback), not by optimism. Two gates over = Patrik decides same day:
second day, or scope halves.

**L0 — Full (stretch only).**
"Declare once in slop DSL → one canonical IR (L1 JSON, semantic-hash
equal to the DSL view) → same actions run in GUI, CLI, TUI, MCP with
identical guards/effects over one daemon-owned PGlite store → a pure
function lifts from Python, emits to TypeScript and Python, and
differential traces prove observable agreement per trap class →
anything untranslatable is refused with a loss report, never silently
approximated → the app ejects to readable standalone source."
Plus: preset manifest + expansion function (§3.7 wording), extractive
summarize seam, API specified and off.

**L1 — Drop emit-Python, completion, graph, GUI polish beyond floor.**
Thesis sentence unchanged (it never promised Python emission);
demo/README drop the round-trip-emit claim. First cut, always.

**L2 — Drop TUI. ← committed target**
"…same actions run in GUI, CLI, MCP…" (three surfaces everywhere:
thesis, V2 counts, demo arc, acceptance). TUI = roadmap with spike.
Everything else in L0 stands except emit-Python.

**L3 — Preset expansion weak.**
SnippetVault hand-declared or expansion diff/explain partial:
thesis drops the preset clause; demo shows parameters/provenance/
dead-knob refusal only to the extent actually working, labelled.
Declare-once and parity claims stand.

**L4 — PGlite fails, JSON file-ledger store.**
"…over one daemon-owned ledger store (JSON file, non-canonical;
Postgres DDL generated and shown, embedded Postgres not running)…"
Store clause swapped in thesis, UI, CLI, and defense answer
("why not SQLite" becomes "why Postgres, and what failed today").

**L5 — Polyglot emit fails.**
"…a pure function lifts from Python to L1; emission is unverified;
untranslatable code is refused with a loss report and stitched via
seam…" No agreement claim of any size. Refusal/seam demo stands.

**L6 — Eject narrowed.**
"…ejects Counter-class apps to readable standalone source;
SnippetVault eject is partial with declared loss…" or, if only a
runtime bundle works, the word "eject" leaves the thesis and is
replaced by "standalone bundle (interpreter included), readable
eject = roadmap spike F8". Never both wordings at once.

**Abort rung — no demo claim.**
State ownership (F9), round-trip (F1), refusal/loss, front-door
parity, or Patrik's live-view GUI acceptance fails and cannot be
fixed inside the day: the deliverable becomes a spike report with
evidence and kill criteria, presented as such. A convincing demo of
claims it does not prove is the one outcome worse than no demo —
it is slop in the bad sense, and it burns the maturita story.

Never cut at any rung: daemon state ownership, IR round-trip,
refusal/loss reports, V2 front-door traces, surface parity at the
declared surface count, tier-stamped claims, rehearsal.

---

## 5. Build order — r3 schedule folded in (summary; r3 file normative)

`slop-r3-schedule-scaffold.md` supersedes round-1 §5 blocks, the
scaffold tree/DAG/lanes/CI as previously written, and every
local/private statement. Summary only — implement from the r3 file:

- **Preflight before the build clock** (r3 §2, P1–P11): taps in §2
  order (build gate last), public-repo availability/license/scan,
  synthetic-seed rule, contracts A1–A14 applied + re-frozen, PRD
  amendment annex, naming sweep, F6 smoke, sealed fixtures committed,
  L2 expose sets frozen, maturita taps, Patrik time booked.
  **Pricing unresolved (tap 3):** r3 labels preflight 90 min; r4 A2
  says that is a prep day mislabelled — split into Patrik taps
  (~30 min) + integrator prep, build clock after prep evidence.
  Do not quote "90 min" as settled.
- **Elapsed 11:15** at 4-builder staffing (tap 2 conditional, §3.2),
  or hard-10:00 with r3 §3.1 pre-agreed cuts. Walking skeleton:
  scaffold/rung/CI → F9a daemon transport **stub** spike (labelled,
  handler throwaway, proves transport only) → parser/IR → kernel +
  store/ledger → daemon wraps real kernel → CLI → GUI (plain DOM) →
  MCP proxy last → **F9 real gate** (4:45–5:15) → midpoint F11
  (5:15–6:00, Patrik, 45 min) → SnippetVault/GUI floor/lift →
  verification block → feature freeze 8:30 → buffer 9:00–9:45 →
  rehearsal ×2 9:45–10:45 (second network-disabled) → tail buffer.
  No gate claims a surface/parity that does not exist yet; F12
  burn-rate at every gate, buffer/rehearsal never absorb overrun.
- **Lanes** A–F with exclusive write scopes (r3 §5); daemon owner =
  kernel lane (Builder 2), **not** the integrator; integrator
  (Annie, non-feature) owns contracts freeze, rung file, CI,
  evidence, gate log, seals. Import DAG CI-enforced. CI rung-aware
  from first commit (skipped-by-rung neutral — but rung change =
  Patrik tap and badge prints rung, tap 9/A4, not yet in r3 CI text).
- Commit per gate. Fallback taken in any block = rung/thesis swap
  same commit (§4).

---

## 6. Preflight decisions (before scaffold, Patrik)

Blocking — build clock does not start until §2 taps 1–14 land and
preflight P1–P11 evidence exists (or Patrik defers a row in writing).
The old hour-0 list is superseded: build go is tap 14 (after all
slop scope taps), rung is tap 3, daemon is tap 7, name/public-repo
is tap 4 (public, checks in preflight — not local/private, not
deferred), builder split is taps 1–2 (Percy stays Dockflow unless explicitly reassigned).

Decided by recommendation unless Patrik overrides (no tap beyond §2):
plain-DOM GUI; extractive summarize (`compute:local`); Counter
hand-declared; L2 `expose=[gui,cli,mcp]` both apps; contracts
amendments A1–A14 applied by integrator in preflight; sealed-fixture
authors cross-assigned (author ≠ mechanism author), integrator holds
seals, hashes committed before mechanisms freeze.

Needed during the day, not blocking preflight: synthetic demo seed
(real snippets local-only, §3.3); screenshot set; defense Q&A review
(private `MATURITA.md`, §3.12).

---

## 7. Impasse statement

Alignment can settle wording, order, and ownership. It cannot repeal
arithmetic or substitute for evidence. Genuinely stuck points:

1. **L-full + 10 hours + quality floor cannot all hold** — and the
   L2 arithmetic is conditional: 11:15 elapsed assumes 4 named
   builders (tap 2); Annie+subagents 2-track re-prices it, preflight
   is a prep day not 90 min (tap 3/A2), and the critical path has no
   cut unless A3 is pre-agreed. One of {scope, time, quality} yields;
   this index yields scope (L2 committed, TUI out). No doc edit
   changes this; only taps 1–3 do.
2. **State ownership has no free option.** Daemon (new work, brainless
   embryo, internal RPC to secure), Postgres server (install friction,
   embedded/offline story dies), or single-process demo (parity claim
   downgraded to in-process views). If Patrik rejects all three,
   multi-process parity as drawn is impossible and the slice must not
   be built in this form. This is the one decision where "decide
   later" equals "discover at hour 6".
3. **Preset-as-data cannot be proven in the slice.** Expansion as pure
   data + language mapping tables + planner is the framework's core
   novelty and a multi-day build by itself. Slice can prove manifest,
   provenance, refusal — not the engine. Anyone needing the engine
   proven tomorrow is asking for a different, longer project.
4. **GUI commercial polish vs one day.** Floor is defined and
   reachable; target-v2-grade adjustable-everything polish is not,
   in the same day as everything else. Patrik's live view is the
   acceptance test and it cannot be pre-passed by probes — midpoint
   checkpoint exists because this impasse is real, not procedural.
5. **Unverifiable on paper:** PGlite/MCP-SDK/Bun behavior on the demo
   machine, Python-lift semantic traps beyond the fixtured classes,
   eject codegen quality, name availability/license (unchecked),
   current public-repo state (§3.12), Patrik's defendability of
   agent-built subsystems, maturita date/format (not in mined
   sources). Spikes F9/F6/F8/F1/F11 and the preflight checks exist
   to convert these from argument to evidence; until they run, every
   related claim stays `unverified` and labelled. Still-open paper
   items beyond this fold-in: r5 packet §3 items 3–8 (staffing/
   preflight/critical-path pricing, substrate annex application,
   P0-A amendment drafts, DF scope decision page, slop-only fallback
   arc, independent adversarial pass on the merged packet).
6. **App-first vs slice tomorrow** is Patrik's values call, not an
   engineering one: the slice competes with Dockflow, museic, tax,
   and school even if it succeeds. Docs can timebox it; they cannot
   make the opportunity cost zero.

Bottom line: one canonical tap list (§2), r2/r3 delta folded into
this index — approval can no longer ratify the old contradictions
unseen. Still not buildable on paper alone: taps 1–14 unlanded,
staffing/preflight arithmetic is Patrik's call (taps 1–3), substrate
annex unapplied (tap 5). As originally written — L-full, 10h, eject
last, parity in-process, state ownership unasked, build gate first —
the most probable product was a convincing demo of claims it does
not prove. That outcome is worse than the abort rung.

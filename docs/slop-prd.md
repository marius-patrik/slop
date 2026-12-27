# slop — PRD (pre-build)

Status: **PRD only. Nothing built, nothing authorized to build.**
Date: 2026-12-27. Owner: Patrik Marius. CLI / product name: **slop**.

Sources (authority for this PRD, in order):

1. `slop-vertical-slice-plan-2026-12-27.md` — the buildable slice, scope, schedule, acceptance.
2. `forge-improved-design-2026-12-27.md` — FORGE after adversarial review; invariants INV-1…INV-10, verification tiers V0–V4, novel mechanisms, spikes F1–F8.
3. `framework-universal-transpiler-design-2026-12-27.md` — universal transpiler design; T0/T1/T2 tiers, L0/L1/L2/L3 IR, presets (§7A), seams, projections, risks, spikes S1–S9.
4. `design-prd-schema.md` — PRD conventions used here: immutable IDs, one testable claim per requirement, traceability requirement → acceptance, evidence before status, no silent guessing.
5. `counter-fixture-corpus-spec-2026-12-27-1146.md` — Counter fixture / counter-fixture conventions.

Where sources conflict, the slice plan wins for slice scope; FORGE wins
over the transpiler doc where FORGE explicitly marks `[fix] [kill] [new]`.
Standing order unchanged: **app/Dockflow first, framework later, not
dead**; media player side project ASAP. This PRD does not reorder that.
It specifies the slop vertical slice so that, if Patrik gives the go,
building starts from requirements — not from re-deriving design.

---

## 1. Problem

Every app is rebuilt per surface and per language: GUI, CLI, TUI, API,
MCP/agent surface, DB schema, validation, keybindings, tests. The same
action is re-implemented (or re-glued) in each place, guards drift,
agents get a second-class or differently-guarded API, and settings go
dead without anyone noticing.

Cross-language reuse has the symmetric problem. Transpilers that claim
"any language to anything, proven identical" silently approximate the
constructs that have no honest equivalent (`eval`, reflection, pointer
arithmetic, GC finalizers, prototype mutation). The result is false
green: code that looks translated and behaves differently.

AI-generated code ("slop") makes both worse: volume goes up, evidence
does not. There is no tier label on a claim, no loss report on a
transform, no refusal when a request cannot be done honestly.

slop's answer, in one sentence (the thesis the slice must prove):

> Declare once in slop DSL → one canonical IR (L1 JSON, hash-equal to
> DSL view) → same actions run in GUI, CLI, TUI, MCP with identical
> guards/effects → a pure function lifts from Python, emits to
> TypeScript, and differential traces prove observable agreement →
> anything untranslatable is refused with a loss report, never
> silently approximated.

If any clause is faked, the slice fails. The name is the joke and the
point: slop that prevents slop.

## 2. Users

| ID | User | Who | Primary need |
|---|---|---|---|
| U-1 | **Patrik (author/operator)** | Solo developer, final-year student, builds across desktop/Mac/iPhone; ADHD — dense text and dead settings are real costs | Declare an app once, get every surface, adjust every parameter, trust the status display, never repeat himself |
| U-2 | **Agent (Annie / any MCP client)** | AI agent acting on Patrik's behalf via MCP/CLI | Same actions, same guards, same log as the human GUI — parity by construction, not a parallel API to keep in sync |
| U-3 | **Maturita examiner** | Gymnázium J. K. Tyla defense, spring 2027; DarkFactory thesis already finished | A demonstrable artifact with honest scope, quantitative evidence, and defensible limitations — not a slideware claim |
| U-4 | **Future app end user** | Whoever uses an app built with slop (SnippetVault first) | A normal, polished app; slop is invisible except that CLI/TUI/agent access also exist |
| U-5 | **Preset / language author** *(later phase)* | Patrik or community contributor adding a language, app preset, keymap, theme | Add a language as data (preset), not by forking the compiler; conformance level displayed, not hidden |
| U-6 | **Legacy-code owner** *(later phase, slice proves the seam)* | Owner of existing Python (later TS/Rust/Go/…) code | Lift what is portable, stitch what is not, get a loss report either way — gradual migration, no big-bang rewrite |

Non-users for the slice: multi-user/team deployments, paying customers,
plugin marketplace consumers. Auth/multi-user is explicitly out (§5.2).

## 3. Jobs to be done

- **JTBD-1 (U-1):** "When I have an app idea, declare entities, actions,
  queries and views once, so I get GUI + CLI + TUI + MCP without
  writing four implementations or four guard layers."
- **JTBD-2 (U-1):** "When a preset makes choices for me, show me every
  effective parameter, which layer set it, and refuse overrides that do
  nothing, so I never debug a dead setting again."
- **JTBD-3 (U-1, U-2):** "When my agent acts on my app, let it use the
  exact actions I use, with the same validation and an audit ledger, so
  agent work is inspectable and reversible."
- **JTBD-4 (U-1, U-6):** "When I have code in another language, lift the
  portable part, emit it where I need it, and tell me precisely what
  could not move and why — offer a seam instead of lying."
- **JTBD-5 (U-1):** "When I check whether something works, show me the
  verification tier and the evidence (trace counts, surfaces agreeing),
  never a bare ✓."
- **JTBD-6 (U-1):** "If I ever leave slop, eject a readable standalone
  app that builds without it — framework as ratchet, not roach motel."
- **JTBD-7 (U-3):** "When I defend this at maturita, run a 7-minute
  live demo where each claim is exercised on screen, then state
  limitations and future work with kill criteria."
- **JTBD-8 (U-4):** "Use SnippetVault as a real snippet manager —
  create, search, summarize — on whichever surface is in front of me."

## 4. Goals and success definition

- **GOAL-1 — Thesis proven end-to-end.** Every clause of §1's thesis is
  exercised live by the slice demos (§9), with evidence attached.
  Success = acceptance checklist §8 fully checked, Patrik live-view
  confirmed.
- **GOAL-2 — Honesty machinery is structural.** Refusal, loss reports,
  dead-parameter detection, tier-stamped claims and eject are code
  paths with fixtures, not documentation promises (INV-1…INV-10).
- **GOAL-3 — Maturita-grade artifact.** Demo script, defense Q&A,
  limitations, quantitative results and screenshot set exist in
  `MATURITA.md` / README (§11). Slice = presentable artifact + defense
  material; it is not a thesis rewrite unless Patrik decides otherwise.
- **GOAL-4 — No throwaway.** L1 JSON is the language-neutral contract,
  so the Bun/TypeScript slice kernel can later be replaced (Rust
  kernel, Rune adapter) without invalidating definitions, presets or
  evidence formats.

Non-goals are §5.2. A goal is met only from observed evidence
(exit codes, trace counts, hashes, Patrik's screen), never from
builder assertion.

## 5. Scope

### 5.1 In scope — the vertical slice (one build day, gated blocks)

In build order (slice plan §1, §6):

1. **DSL parser, subset only.** `entity`, `action`, `query`, `view`
   (semantic list/form/split), `app = Preset<…> { overrides }`,
   `foreign action … via sidecar`, `test`, `property`; annotations
   `@primary @len @multiline @default @index`; effects `! { … }`;
   `requires/ensures` runtime-checked. Hand-written recursive descent
   (~600 lines). No macro system.
2. **L1 IR + provenance.** Canonical JSON (sorted keys), sha256 hash,
   `origin {preset, layer, span}` on every definition.
   `slop ir show|json|hash`, `slop expand --diff`, `slop explain`
   (effective parameters + provenance + dead-parameter check).
3. **One app preset: `CrudApp<T>`** as data (manifest JSON + expansion
   function): store, create/update/delete, list/search, list+form
   view, keymap, exposure. Overrides by parameter path; unknown path =
   error; dead override = error.
4. **Interpreter kernel.** Executes actions/queries against the store,
   enforces guards/effects/contracts at runtime, appends hash-chained
   ledger events (supersede, never overwrite). Interpret-dev only; no
   codegen for app logic in the slice.
5. **Store: PGlite embedded Postgres** (`@electric-sql/pglite`), DDL
   generated from entity schema, migrations as reviewed diff files.
   Fallback if install/platform fails: JSON-file ledger store behind
   the same interface, labelled non-canonical in UI/CLI, DDL still
   generated and shown. Postgres-server mode = same DDL, not run in
   the slice.
6. **Four surfaces from one registry** (action/query/view definitions):
   GUI (DOM adapter, Bun-served React, OLED grayscale, split list/form,
   cmd+k palette, keyboard j/k/e, accent parameter, one responsive
   tree, no page titles), CLI (`slop <app> <action> --flags --json`,
   schema-derived flags, stable exit codes, generated shell
   completion), TUI (raw ANSI/alt-screen list+detail, same keymap
   preset, labelled TUI v0), MCP (stdio server, tools = exposed
   actions/queries with JSON Schema from L1, same guards). Plus
   inspect surfaces `slop verify|explain|ir|graph|eject`.
7. **Verification V0–V2.** V0 types/effects/guards/loss reports at
   load, refusal fixtures. V1 definition-site `test` + `property`
   (seeded RNG generator from schema, 1k cases default), contracts
   runtime-checked. V2 differential traces (schema-generated +
   recorded) replayed GUI-action-path vs CLI vs MCP vs interpreter
   reference; divergence = minimal counterexample fixture.
   Tier-stamped output, never bare ✓.
8. **Polyglot proof, narrow and real.** Lift Python pure functions
   (subset: arithmetic, if/match, lists/dicts, string ops) via Python
   `ast` → L1 T0; `eval`, imports, I/O → T2 refusal + loss report +
   sidecar seam offer. Emit L1 T0 → idiomatic TypeScript + Python
   (round-trip). V2: 10k generated traces, original Python vs emitted
   TS agree; planted divergence caught. One
   `foreign action summarize via sidecar("python")`, typed JSON-lines
   IPC, timeout/cancel, effect `! { ai:local }` declared,
   stub-or-local model labelled honestly either way.
9. **Eject.** `slop eject` emits readable TS app + schema + DDL +
   README of decisions; ejected app builds/runs without slop.
10. **Demo apps.** Counter + SnippetVault + `legacy.py` (§9), in repo,
    surfaces-live, seed data included.

Stack (exact, chosen for one-day reliability): Bun + TypeScript;
React 19 + Tailwind via Vite or Bun HTML imports (30-min timebox, then
plain TS+DOM fallback, same view IR); `@electric-sql/pglite`;
`@modelcontextprotocol/sdk` stdio (fallback hand-rolled JSON-RPC);
`bun test`; system `python3`, stdlib `ast` only, no pip. New `slop`
repo, local first (publish = Patrik gate), single package.
Target size ~4–6k lines incl. tests/examples; bigger = scope leak.

### 5.2 Non-goals — explicitly not in the slice

Each is roadmap, named in the defense as future work with a spike and
kill criterion (FORGE F1–F8, transpiler S1–S9). Naming them is a
maturita strength, not a gap to hide.

- Rust kernel/compiler; Rune adapter (pre-release, pinned, isolated
  behind view IR — never load-bearing in the slice).
- TSX authoring syntax; Rust-function authoring; Go/Java/C# presets;
  full Python lift; arbitrary legacy-codebase conversion.
- Quint/TLA+ V3 model checking and V4 proof hooks (slice: V0–V2 only).
- WASM / C-ABI seams; containers/factory integration; DarkFactory
  absorption; Dockflow integration (coordinate via Percy; slice
  standalone, patterns harvestable later).
- Brainless RPC mode, hybrid sync, CRDTs, multi-writer convergence.
- Custom-language LSP generation; preset registry/community;
  LSP-bootstrap of presets.
- Auth / multi-user; mobile/native packaging.
- SQLite as canonical store (export/disposable cache only, labelled
  non-canonical). Postgres canonical, files for wiki — decided.
- "Proves identical" translation claims in general (undecidable, Rice);
  "no hidden IR" homoiconicity claims; "zero boilerplate" marketing.
  The true versions are REQ-2xx/REQ-6xx below.
- Building the app/dashboard target, framework, harness or model.
  This PRD authorizes none of that; build authorization is Patrik's go.

### 5.3 Later phases (context, not slice requirements)

Kernel (L1/L2, presets, interpreter, surfaces) → stitching (seams,
Python/TS) → transforms (emission, migration, eject at scale) →
self-hosting (slop + factory build themselves; factory seed builds
itself, decided). Language presets as data (2N tables, not N²
converters), P0–P3 conformance, app presets beyond `CrudApp`
(Dashboard, TradingTerminal, MediaLibrary), brainless/hybrid modes
with schema-hash handshake, V3 scoped to declared finite abstractions
(protocol/concurrency invariants), trace corpus as a growing asset,
preset-gap backlog generated from refusals. Nothing enters core until
its spike passes.

## 6. Invariants (violating any = bug, tested as counter fixtures)

From FORGE §2. These bind every requirement below.

- **INV-1** No silent semantic loss. Every transform: exact / bridged
  (shims listed) / refused (constructs listed). No fourth state.
- **INV-2** No uninspectable IR. DSL view ≡ JSON view, hash-equal,
  expansion provenance on every node, expansion reversible.
- **INV-3** No ambient authority. Effects declared, capabilities in
  `ctx`, attenuable/revocable/logged. Exposure derived, not assumed.
- **INV-4** No dead parameters. Declared-but-unobservable = error.
- **INV-5** No status without evidence. Claim tier + evidence bound
  before anything reads "done". Mock stamped, never live.
- **INV-6** Stitch before transform, interpret before compile, refuse
  before approximate.
- **INV-7** One canonical store per data kind. Postgres data, files
  wiki, ledger events. Projections generated, never hand-edited
  (hash-detected).
- **INV-8** Human/agent parity. Same actions, guards, log via GUI,
  CLI, MCP, headless snapshot.
- **INV-9** Presets are data. Kernel knows IR + preset schema + mapping
  engine + seams + evidence. Languages/surfaces/renderers are
  presets/adapters, pinned, conformance-graded.
- **INV-10** Eject always possible. Readable source + schema +
  migrations; framework is a ratchet, not a roach motel.

## 7. Requirements

Priority: **M** = must (slice fails without it), **S** = should (cut
order §8.3 applies), **C** = could (only if gates are green early).
Each requirement is one testable claim; acceptance evidence is §8.

### 7.1 DSL and authoring

- **REQ-101 (M)** The DSL parses exactly the §5.1.1 subset:
  `entity/action/query/view/app/foreign action/test/property`,
  annotations `@primary @len @multiline @default @index`, effect rows
  `! { … }`, `requires/ensures`. Anything outside the grammar is a
  refusal fixture with span + construct name, never silent lowering.
- **REQ-102 (M)** Annotations are schema, not comments: one annotation
  generates validation, DB constraint, form field, CLI flag and MCP
  JSON Schema.
- **REQ-103 (M)** Effect rows are mandatory on `action`/`query`;
  inference checks declarations, never invents them. Pure = `! {}`
  and enforced. Undeclared effect discovered = load error naming the
  call chain.
- **REQ-104 (M)** Views are semantic (list/form/split), never renderer
  widgets. Per-surface degradation is declared in the adapter and
  reported, never silent omission/overlap.
- **REQ-105 (M)** `test` and `property` live at the definition site in
  the same `.slop` file; there is no separate test graveyard.
- **REQ-106 (S)** Foreign definitions declare signature, effects,
  timeout and cancellation inline
  (`foreign action summarize … via sidecar("python") ! { ai:local }`);
  the body lives in its language, the contract lives in slop.

### 7.2 IR, provenance, inspectability

- **REQ-201 (M)** Every definition lowers to L1 canonical JSON
  (sorted keys, deterministic bytes, no timestamps/host data) with a
  sha256 hash over semantic content.
- **REQ-202 (M)** DSL → L1 → DSL round-trips hash-equal (F1 slice).
- **REQ-203 (M)** Every L1 node carries
  `origin {preset, layer, span}`; preset expansion is recorded and
  reversible, never destructive.
- **REQ-204 (M)** `slop ir show|json|hash` prints DSL form and
  canonical JSON form from one tree; `slop expand --diff` shows preset
  expansion as a readable diff before acceptance.
- **REQ-205 (M)** `slop explain <app>` lists all effective parameters,
  which layer set each, and runs the dead-parameter check (INV-4).
- **REQ-206 (M)** Unknown override path = compile error. Dead override
  (cannot affect any observable output) = INV-4 error. Two keybindings
  on one chord = error naming both, no silent last-wins.
- **REQ-207 (S)** Generated artifacts carry generator + IR hash;
  hand-editing a generated file is hash-detected (INV-7).

### 7.3 Presets

- **REQ-301 (M)** `CrudApp<T>` is data: manifest JSON (parameter
  names, types, defaults, observability) + expansion function. It
  expands to store, create/update/delete, list/search, list+form view,
  keymap, exposure.
- **REQ-302 (M)** Every preset default is a named parameter with
  provenance; there are no silent defaults. Boilerplate is reported
  measurably (lines authored vs parameters inherited vs overridden),
  not marketed.
- **REQ-303 (M)** Overrides address parameter paths structurally
  (replace subtree by path), e.g. `layout.ratio = [35%, 65%]`,
  `expose = [gui, tui, cli, mcp]`.
- **REQ-304 (C)** Preset upgrade path is specified (gated diff +
  conformance re-run + loss-report re-diff + rollback pointer) even
  though only one preset version ships in the slice.

### 7.4 Kernel, store, ledger

- **REQ-401 (M)** The interpreter executes actions/queries against the
  store and enforces guards, effects and contracts at runtime,
  identically regardless of calling surface.
- **REQ-402 (M)** Entity invariants (e.g. `value >= 0`,
  `title.trim() != ""`) cannot be violated via any surface; violation
  attempts are typed errors with definition ID + span.
- **REQ-403 (M)** Every mutation appends a hash-chained ledger event;
  events supersede, never overwrite; the chain verifies end-to-end.
- **REQ-404 (M)** Store is PGlite embedded Postgres with DDL generated
  from entity schema; migrations are reviewed diff files, never
  hand-edited. Fallback JSON-file ledger store sits behind the same
  interface, is labelled non-canonical in UI/CLI, and DDL is still
  generated and shown.
- **REQ-405 (M)** Capabilities are values passed in `ctx` (db, clock,
  log, ai, …), attenuable and logged on use; no ambient authority
  (globals/env/cwd) exists in L1 semantics (INV-3).
- **REQ-406 (S)** Contract violations (`requires/ensures`) are runtime
  errors in dev and sampled/property-checked in verification; same
  error shape on every surface.

### 7.5 Surfaces and parity

- **REQ-501 (M)** GUI, CLI, TUI and MCP are generated from one
  action/query/view registry. No hand-written per-surface glue for
  demo apps; divergence requiring glue is a slice failure (S4 logic).
- **REQ-502 (M)** GUI: Bun-served React (or plain TS+DOM fallback,
  same view IR), OLED grayscale, split list/form, cmd+k palette,
  keyboard j/k/e, accent as a parameter, one responsive component
  tree (mobile-first, reflows up; never separate mobile/desktop
  components), no page titles. Every UI element mentioned becomes
  adjustable (parameter + persistence), never hardcoded.
- **REQ-503 (M)** CLI: `slop <app> <action> --flags --json`,
  schema-derived flags, stable exit codes, generated shell
  completion. Multicall dispatch:
  `gui|tui|serve|verify|ir|explain|eject|<action>`.
- **REQ-504 (S)** TUI: raw ANSI/alt-screen list+detail, same keymap
  preset as GUI, honestly labelled TUI v0 (no ratatui/Rust in slice).
- **REQ-505 (M)** MCP: stdio server; tools = exposed actions/queries
  with JSON Schema derived from L1; same guards as GUI/CLI. An agent
  incrementing Counter via MCP is immediately visible in the GUI
  (INV-8, demonstrable live).
- **REQ-506 (M)** Exposure is explicit per app (`expose = […]`);
  a surface not listed does not exist for that app (SnippetVault:
  api deliberately off). Exposure legality is derived from
  effects + guard, with reason shown when refused/redacted.
- **REQ-507 (S)** Command palette auto-lists exposed actions,
  permission-filtered — the shared human/agent surface.

### 7.6 Verification

- **REQ-601 (M)** V0 at load: types, effects, guards, loss reports,
  refusal fixtures. Invalid programs that must be refused are tested
  like correctness (counter fixtures).
- **REQ-602 (M)** V1: definition-site `test` + `property` run with a
  seeded RNG generator derived from schema (1k cases default);
  contracts runtime-checked.
- **REQ-603 (M)** V2: differential traces (schema-generated +
  recorded) replayed across GUI-action-path, CLI, MCP and interpreter
  reference; all surfaces agree observably, or divergence produces a
  minimal counterexample fixture.
- **REQ-604 (M)** Every claim displays its tier with real counts,
  e.g. `create: V2 (traces 1000, surfaces 4 agree)`. Never a bare ✓.
  `unverified` is a visible state. Mock/stub is stamped, never live
  (INV-5).
- **REQ-605 (M)** `slop verify` prints the V0/V1/V2 tier report per
  definition with real executed counts; 0 executed tests = fail;
  skips enumerated, skip ≠ pass.
- **REQ-606 (S)** Canonical serialization and seam encodings are
  fuzz/property round-tripped; planner/expansion determinism checked
  (same inputs → same bytes).

### 7.7 Polyglot: lift, emit, seams, refusal

- **REQ-701 (M)** Tier model is machine-checked per definition:
  **T0** portable core (exact transform), **T1** bridged (shim,
  cost/constraints declared), **T2** native-only (stays in its
  language, called across a seam). Transforming T2 is a compile error
  naming the construct, with the seam alternative suggested.
- **REQ-702 (M)** Every transform emits a loss report: exact / bridged
  (shims listed) / refused (constructs listed). No fourth state
  (INV-1). Loss reports compose across chained transforms.
- **REQ-703 (M)** Lift: Python pure functions in the declared subset
  (arithmetic, if/match, lists/dicts, string ops) lift via Python
  `ast` to L1 T0. `eval`, imports and I/O are refused T2 with loss
  report + sidecar seam offer. No construct is silently approximated
  or dropped (F7 slice).
- **REQ-704 (M)** Emit: L1 T0 emits idiomatic TypeScript; Python
  round-trip emission is **S** (cut order). Emitted code is readable,
  formatted, naming/error idioms per target.
- **REQ-705 (M)** V2 translation proof: 10k generated traces, original
  Python vs emitted TS agree observably; a planted divergence fixture
  in the repo is caught with a minimal counterexample (F3 slice).
- **REQ-706 (M)** Seam contract for `summarize` sidecar: typed
  JSON-lines IPC, declared effect `! { ai:local }`, timeout,
  cooperative cancellation, typed errors. Stub vs local model is
  labelled honestly in UI/CLI either way.
- **REQ-707 (M)** Semantic-mismatch farm is fixtured, not hoped away:
  overflow, integer division, float, string encoding/indexing,
  null/None/undefined conflation, truthiness, sort stability,
  timezone — each named in preset semantics; undeclared semantics =
  invalid preset; differing semantics insert explicit conversion or
  refuse.
- **REQ-708 (C)** Preset-gap report: refusals aggregate into a ranked
  backlog (construct × frequency × tier unlock), generated from use.

### 7.8 Eject and lock-in

- **REQ-801 (M)** `slop eject` emits readable TS app + schema + DDL +
  README of decisions for SnippetVault.
- **REQ-802 (M)** The ejected app builds and runs without slop,
  checked in slice acceptance (INV-10, F8 slice). Eject needing hand
  fixes = failure.

### 7.9 Evidence, truthfulness, repo hygiene

- **REQ-901 (M)** Status moves only on evidence: test runs, exit
  codes, hashes, trace counts bound to the claim before it reads
  "done" (INV-5). Builder probes/screenshots are evidence, not
  acceptance; Patrik's live view is acceptance for UI.
- **REQ-902 (M)** Repo layout follows slice plan §4 (`src/dsl|ir|
  presets|kernel|store|surfaces|polyglot|verify`, `examples/`,
  `fixtures/`, `tests/`, `docs/`); `README.md` (thesis, architecture
  diagram, honest scope, roadmap spikes) and `MATURITA.md` (demo
  script, defense Q&A, limitations, future work) ship with the slice.
- **REQ-903 (M)** Commit per gate (§8.2). Fallback decisions
  (PGlite/MCP/GUI stack smoke) are written down when made.
- **REQ-904 (S)** Secrets are references only; no literal secret in
  `.slop`, IR, logs or projected responses. Transforms never phone
  home; toolchains pinned.

### 7.10 Non-functional requirements

- **NFR-1 (M) Determinism.** Same `.slop` + same pins → byte-identical
  L1, DDL, expansion diff and verify report structure.
- **NFR-2 (M) Size discipline.** ~4–6k lines incl. tests/examples.
  Exceeding it means scope leaked; cut per §8.3, don't grow.
- **NFR-3 (S) Responsiveness.** Demo interactions feel instant on
  Patrik's machines; interpreter speed is a named limitation, not a
  hidden one. (No numeric latency claim is made pre-build; measure
  during slice, report observed numbers only.)
- **NFR-4 (M) Offline-capable slice.** No network dependency for
  parse/verify/demo except the optional sidecar model, which degrades
  to a labelled stub.
- **NFR-5 (M) Honest labelling.** TUI v0, non-canonical fallback store,
  stub summarizer, unverified claims — each labelled where the user
  sees it.

## 8. Acceptance

### 8.1 Acceptance checklist (done = all, evidence attached)

- [ ] **AC-1** `slop verify` prints tier report V0/V1/V2 per
  definition, counts real (REQ-604, REQ-605).
- [ ] **AC-2** Counter + SnippetVault live on GUI, CLI, TUI, MCP from
  the same `.slop` files (REQ-501…REQ-505).
- [ ] **AC-3** DSL ⇄ L1 hash-equal; expand diff + explain provenance
  shown (REQ-202, REQ-204, REQ-205).
- [ ] **AC-4** Dead parameter, unknown override, `eval`-lift: all
  refused with reasons (REQ-206, REQ-703).
- [ ] **AC-5** Python → TS 10k traces agree; planted divergence
  caught, counterexample minimal (REQ-705).
- [ ] **AC-6** Ledger hash-chain verifies; invariant violation
  impossible via any surface, tested (REQ-402, REQ-403).
- [ ] **AC-7** Ejected SnippetVault builds + runs standalone
  (REQ-801, REQ-802).
- [ ] **AC-8** README: thesis, architecture diagram, honest scope,
  roadmap spikes (REQ-902).
- [ ] **AC-9** `MATURITA.md`: demo script, defense Q&A, limitations,
  future work (§11).
- [ ] **AC-10** Patrik live-view check — his screen is acceptance
  (REQ-901). No UI claim is "done" before this.

### 8.2 Build gates (evidence, not vibes; commit per gate)

| Block | Work | Exit gate |
|---|---|---|
| 0:00–0:30 | Scaffold, stack smoke: Bun, PGlite, MCP SDK, python3 | hello each; fallback decisions made, written down |
| 0:30–2:30 | DSL lexer/parser/printer + L1 canonical/hash/provenance | round-trip: DSL→L1→DSL hash-equal (F1 slice) |
| 2:30–4:00 | Kernel interpreter, effects/contracts/ledger, store+DDL | Counter actions pass V1, ledger chain verifies |
| 4:00–5:30 | CrudApp preset + explain/dead-param + SnippetVault | expand --diff readable; planted dead knob refused (F2 slice) |
| 5:30–7:30 | Surfaces GUI/CLI/TUI/MCP from registry | parity test: same trace, 4 surfaces agree (V2) |
| 7:30–9:00 | Lift Python subset, emit TS/Py, loss/refusal, sidecar | 10k traces agree; `eval` refused; planted divergence caught (F3/F7 slice) |
| 9:00–10:00 | Verify report, eject + ejected build, README/MATURITA | eject runs without slop (F8 slice); tier report printed |
| buffer | Polish demo seed, screenshots, rehearsal | demo script run twice clean, timed |

Parallelize surfaces vs polyglot after the kernel gate. Percy/Dockflow
untouched (coordination only).

### 8.3 Cut order if behind

TUI → sidecar model (keep seam + stub) → GUI polish → emit-Python.
**Never cut:** IR round-trip, refusal/loss, V2, parity, eject — those
are the thesis. Any cut is recorded in README/MATURITA limitations,
not silently dropped.

## 9. Demos (exact)

### 9.1 Counter — smallest proof, 60-second opener

```slop
entity Counter { value: int @default(0)
  invariant value >= 0 }
action inc(by: int = 1) -> int ! { db.write:counter }
  requires by > 0  ensures result == old(value) + by { … }
action reset() -> int ! { db.write:counter, log }
query get() -> int ! { db.read:counter }
view CounterView { state … layout split(…) { … } keymap { "+": inc, "r": reset } }
app CounterApp = CrudApp<Counter> { expose = [gui, tui, cli, mcp] }
test inc { expect inc(2) == 2 }  property never_negative { … }
```

Proves: declare-once; invariant enforced on every surface (try
`inc(by: -5)` in GUI, CLI and MCP — same typed refusal); MCP agent
increments what the GUI shows; CLI `--json` returns the same value;
one ledger event per mutation, chain verifiable.
Traces: JTBD-1, JTBD-3, JTBD-5; REQ-401, REQ-402, REQ-403, REQ-505.

### 9.2 SnippetVault — real app, main demo

Entity `Snippet` (title/lang/code/created, `@primary @len(1..200)`,
`lang: enum(Rust, Python, Bash)`, `code: text @multiline`,
`created: datetime @default(now) @index`,
`invariant title.trim() != ""`); create/search actions + query with
declared effects (`db.write:snippets, log` / `db.read:snippets`);
`CrudApp<Snippet>` expansion with exactly 2 overrides
(`layout.ratio = [35%, 65%]`, `expose = [gui, tui, cli, mcp]` — api
deliberately off); `foreign summarize via sidecar python`
(`! { ai:local }`, timeout 30s, cooperative cancel); definition tests
+ property (`search_never_panics`, `search(q).len <= 50`).

Proves: preset expansion diff readable; parameter provenance via
`slop explain`; dead override refused live (planted knob); search
identical in GUI/CLI/MCP; sidecar seam with declared effects; eject
produces a standalone app. Seed data: Patrik's real snippets preferred
(open decision §12.4).
Traces: JTBD-1, JTBD-2, JTBD-6, JTBD-8; REQ-301…REQ-303, REQ-706,
REQ-801, REQ-802.

### 9.3 legacy.py — translation proof

Pure helpers (word count, slugify, clamp) lift T0 → emit TS →
10k-trace V2 agree; an `eval`-using function is refused T2 with loss
report read aloud + seam offer. This is the "slop together any code,
honestly" moment. A planted-divergence fixture proves V2 catches
disagreement, not just confirms agreement.
Traces: JTBD-4, JTBD-5; REQ-701…REQ-705, REQ-707.

## 10. Metrics

Targets are pre-build commitments; results are reported only as
observed. No metric below is claimed met until §8 evidence exists.

### 10.1 Thesis metrics (slice pass/fail)

| Metric | Target | Evidence |
|---|---|---|
| Surfaces per demo app from one `.slop` | 4 (GUI/CLI/TUI/MCP), Counter + SnippetVault | parity test output (AC-2) |
| DSL ⇄ L1 round-trip | hash-equal, 100% of demo definitions | round-trip test (AC-3) |
| V2 surface parity traces | ≥1k traces, 4 surfaces agree, 0 unexplained divergences | verify report (AC-1) |
| V2 translation traces (Python vs emitted TS) | 10k agree; planted divergence caught, minimal counterexample | lift-emit test (AC-5) |
| Refusals correct | dead param, unknown override, `eval` lift: 3/3 refused with reasons | refusal fixtures (AC-4) |
| Invariant violations via any surface | 0 possible, tested per surface | surfaces-parity test (AC-6) |
| Ledger integrity | hash-chain verifies over full demo run | ledger check (AC-6) |
| Eject | ejected SnippetVault builds + runs, 0 hand fixes | eject test (AC-7) |
| Bare ✓ claims in verify/UI output | 0 — every claim tier-stamped with counts | verify report inspection |
| Slice size | ~4–6k lines incl. tests/examples | `wc -l` at acceptance |

### 10.2 Leverage metrics (reported, not pass/fail)

- Lines authored (`.slop` + `legacy.py`) vs lines generated/expanded
  (L1 definitions, DDL, surface code) per demo app.
- Parameters inherited vs overridden per preset expansion
  (SnippetVault target: 2 overrides).
- Time from empty file to 4-surface app for Counter (demo-timed).
- Property cases run (V1, default 1k) and definition tests executed,
  skips enumerated.

### 10.3 Quality / honesty metrics (ongoing after slice)

- Loss-report coverage: % of transforms with exact/bridged/refused
  verdict — must stay 100%; a transform without a verdict is a bug.
- Unverified-claim count in verify output: visible, trending to 0
  before any release claim.
- Preset-gap backlog size (refusals by construct) — growth is
  information, not failure; silent approximation count must stay 0.
- Trace corpus size (recorded + generated): verification improves
  with use; every bug becomes a trace fixture.
- Eject test in CI on every release (later phase): lock-in measured,
  kept at zero.

### 10.4 Maturita metrics

- Demo arc runs in 7 minutes, twice clean in rehearsal (§11).
- Quantitative results table in `MATURITA.md`: authored vs generated
  lines, trace counts, parity results, refusal fixtures, eject check.
- Screenshot set complete: GUI, expand diff, loss report, verify
  report, MCP session.

## 11. Maturita

Context: maturita spring 2027, Gymnázium J. K. Tyla; DarkFactory
thesis paper finished (supervisor Michal Dočekal). The slice gives
quantitative results the thesis lacked and a live artifact to defend.
It does not rewrite the paper unless Patrik decides.

### 11.1 Demo arc (7 minutes)

1. Problem — every app rebuilt per surface/language; AI slop
   unverifiable. Name joke lands here: slop that prevents slop.
2. Counter declared live; 4 surfaces, same state; MCP agent acts.
3. SnippetVault preset expansion diff; dead-knob refusal live.
4. `legacy.py` lift → emit → 10k traces; `eval` refused, loss report
   read aloud.
5. Verify tier report + eject standalone.
6. Roadmap: Rust kernel, Rune, Quint-scoped V3, presets/LSP for any
   language, factory/Dockflow/DarkFactory absorption — spikes with
   kill criteria.

### 11.2 Defense Q&A (short answers in `MATURITA.md`)

- *Why not just React + API?* Registry generates surfaces + guards +
  schemas; parity is structural, not discipline.
- *Is translation "proven"?* No — V2 differential conformance, tier
  labelled; equivalence is undecidable in general; refusal over lying.
- *Why an own DSL?* One authoring syntax over a neutral IR; TSX/Rust/
  Python are presets later; DSL round-trips; eject always possible.
- *Why Postgres/PGlite, not SQLite?* Canonical-store decision; same
  DDL embedded → server; SQLite export-only.
- *What's actually novel?* Loss-report algebra, reversible preset
  expansion with provenance, dead-parameter detector, trace corpus,
  tier-stamped claims. Prior art named honestly: Quint/TLA+, MCP,
  tree-sitter, WASM components — composition + honesty machinery.
- *Limitations?* Interpreter speed, Python subset, TUI v0, no auth,
  single-operator. Each with a planned spike.
- *Relation to DarkFactory?* DarkFactory = autonomous SWE platform;
  slop = language/framework layer it will build with; factory seed
  builds itself (decided), later phase.

### 11.3 Maturita risks

- Overclaiming ("proves identical", "any language") — mitigated by
  tier labels everywhere and a first-class limitations section.
- Demo fragility (PGlite/MCP install, GUI scaffold) — mitigated by
  30-min smoke gate, named fallbacks, rehearsal twice clean, seed
  data committed.
- Scope creep eating the day — grammar frozen (§5.1.1); anything else
  is a refusal fixture; cut order §8.3.

## 12. Open decisions (Patrik, before/during build)

1. Repo name/location: `slop` local only vs public (publish gate).
2. GUI: React+Vite vs plain DOM fallback threshold (rec: try Vite
   30 min).
3. Sidecar summarize: local model vs labelled stub in slice.
4. Demo seed snippets content (his real snippets = better defense).
5. Start time + who builds (Annie/Percy split) — coordination via
   Percy per current setup; build authorization itself is his go.
6. Carried from FORGE/transpiler docs, not blocking the slice:
   exposure default (explicit per-surface rec), Forge DSL as third
   authoring syntax (rec: yes, preset-defined), V3 Quint scope,
   brainless transport, `.df` syntax (TOML vs DF-JSON), community
   presets timing, app-preset catalogue priority.

Undetermined choices become decisions recorded here with rationale —
never invisible defaults in code (INV-P2 logic from PRD schema).

## 13. Risks

| Risk | Mitigation |
|---|---|
| PGlite / MCP SDK install friction | 30-min smoke gate; named fallbacks (JSON ledger store, hand JSON-RPC) |
| Parser scope creep | Grammar frozen §5.1.1; anything else = refusal fixture |
| GUI polish eating the day | View IR first, OLED minimal, cut order §8.3 |
| "Really good" vs one day | Quality = thesis clauses true + evidence, not feature count; no fake surfaces, no mocked-live (INV-5) |
| Dockflow collision | Standalone repo, coordinate via Percy, harvest later |
| Semantic mismatch farm (float/overflow/encoding/null/…) | Named fixtures per construct (REQ-707), differential testing, refusal over approximation |
| Effect inference unsound in dynamic code | Declared + runtime-enforced in slice; inference only where sound |
| Framework eats app schedule | Phase gate: app first; slice only on Patrik's explicit go |
| Maturita overclaim | Tier labels everywhere; limitations first-class (§11.3) |

## 14. Traceability

GOAL-1 → AC-1…AC-7, AC-10 · GOAL-2 → INV-1…INV-10, REQ-206,
REQ-604, REQ-702, REQ-802 · GOAL-3 → AC-8, AC-9, §10.4, §11 ·
GOAL-4 → REQ-201, REQ-202, §5.3.
JTBD-1 → REQ-101, REQ-301, REQ-501 · JTBD-2 → REQ-205, REQ-206,
REQ-302 · JTBD-3 → REQ-403, REQ-405, REQ-505 · JTBD-4 → REQ-701…707 ·
JTBD-5 → REQ-601…605 · JTBD-6 → REQ-801, REQ-802 · JTBD-7 → §9, §11 ·
JTBD-8 → §9.2.
Spike coverage in slice: F1 (REQ-202), F2 (REQ-205/206/301),
F3 (REQ-705), F7 (REQ-703), F8 (REQ-802). F4/F5/F6 and S5/S6/S8/S9
remain future spikes with kill criteria in source docs.

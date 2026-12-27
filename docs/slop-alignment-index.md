# slop — alignment index (all slop-*.md, 2026-12-27)

Status: **proposed alignment. Nothing built, nothing authorized.**
This file indexes the 9 `slop-*.md` files, orders every ADR for Patrik
approval one by one, resolves their contradictions decisively, and
states what cannot be resolved on paper. Resolutions below supersede
the source docs **only once Patrik ratifies them** (§2 order). Until
then they are recommendations with reasons, not silent edits.

Scope of this pass: the 9 slop files only. Their upstream sources
(FORGE, universal-transpiler design, decision log, template-presets,
IR/evidence schema spec, counter-fixture spec, PRD schema) were not
re-read here; where a slop file cites them, the citation is taken as
reported. That is a stated coverage limit, not a claim of full audit.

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
| 10 | `slop-alignment-index.md` (this file) | — | Index, approval order, contradiction resolutions, degraded ladder, hour-0 decisions, impasse | Proposed. Becomes the top slop doc only on Patrik ratification |

Proposed authority order once ratified:
Patrik live decision > this index > `slop-contracts.md` (shapes) >
ADR-01…04 (decisions) > PRD (requirements) > slice plan (intent) >
scaffold (mechanics) > risks (evidence, never spec).

One structural finding before anything else: **there is no ADR for
state ownership**, the riskiest decision in the stack (risks R1).
ADR-03.5 gestures at it ("surfaces share the kernel process or go
through it — stated, not discovered") but no doc designs it, prices
it, or puts it in the schedule. §3.1 proposes it as new ADR-00 and
puts it third in approval order, before every decision that depends
on it.

---

## 2. ADR approval order — Patrik, one by one

Present in this order, one tap each: **approve / amend / reject**.
Defaults are pre-filled with the recommendation so approval is fast.
Stop at the first reject/amend that invalidates downstream items;
do not collect approvals past a broken dependency. Items 26–30 are
scope-only approvals (deferral ratified, nothing built).

| # | Decision | Recommendation (default tap) | If rejected |
|---|---|---|---|
| 1 | **Build gate** (not an ADR): slop slice as explicit exception to app-first order, timeboxed, publish closed | Approve: one slice day, local repo only, framework phase not reopened | Nothing below matters; docs park as design |
| 2 | **ADR-04.10 Naming** | Approve amended: `slop` everywhere local (CLI, `.slop`, repo, `slop/*` preset IDs, `slop.lock`); FORGE/`fw` retired; publish + collision check separate gate | Rename now, before scaffold multiplies identifiers; downstream docs re-spell |
| 3 | **NEW ADR-00 State ownership** (§3.1) | Approve: one local daemon owns PGlite + ledger + kernel; GUI/CLI/TUI/MCP are clients | Must pick Postgres-server or single-process demo instead (§7 impasse). No fourth option exists |
| 4 | **ADR-03.5 Storage** | Approve amended: Postgres canonical, PGlite embedded inside daemon, ledger single-writer, SQLite export-only, JSON fallback = degraded rung L4 only | Store story and demo clause rewritten before kernel work |
| 5 | **ADR-01.1 Kernel language** | Approve: Bun+TS slice kernel, Rust later behind parity gate, anti-leak rules binding | Rust day-one = slice day almost certainly fails; say so and re-plan |
| 6 | **ADR-01.3 DSL syntax** | Approve: narrow frozen `.slop` subset first; TSX/Rust/Python equal frontends later via presets; body language = contracts §1.5 exactly | Authoring story reopens; parser block cannot start |
| 7 | **ADR-01.2 IR layers + hash** | Approve amended (§3.6): L0–L3, L1 truth, `semantic_hash` excludes all `origin`, `artifact_hash` includes it | Identity/round-trip claim undefined; F1 cannot pass |
| 8 | **ADR-04.6 API + exposure default** | Approve amended (§3.4): explicit per-surface, API off/opt-in, no slice API adapter, CrudApp default `expose=[gui,cli]` | Expose-all transfers dashboard D4 to a framework; INV-3 story dies in defense |
| 9 | **ADR-04.1 One registry** | Approve: surfaces are projections, exposure is data, legality computed, no hand glue | Parity claim becomes discipline; thesis clause 2 false |
| 10 | **ADR-04.7 Multicall** | Approve amended: one dispatcher, `slop <app> …` slice shape, `./<app>` shim later, reserved verbs + `run` escape, daemon verbs added, mode explicit | Invocation shapes collide mid-build (action named `verify`) |
| 11 | **ADR-02.8 Slice boundary** | Approve amended (§4): committed target is rung L2, L0 is stretch, cut order replaced | Original cut order falsifies thesis silently when TUI drops |
| 12 | **ADR-02.1 Presets as data** | Approve as full-shape; slice claim narrowed: manifest data + expansion **function**, engine designed not proven (§3.7) | Claiming preset-as-data proven by slice = false green R8 |
| 13 | **ADR-02.2 Reversible expansion** | Approve slice subset: provenance, structural override, diff, dead/unknown refusal; undo/upgrade deferred; layers = preset < app < CLI only | Dead-knob demo and explain lose their mechanism |
| 14 | **ADR-03.0 V0** | Approve: static floor, refusal not warning, dead-param + loss-presence are load errors | Honesty machinery becomes lint; INV-1/4 unenforced |
| 15 | **ADR-03.1 V1** | Approve: definition-site tests/properties/contracts, seeded, shrinking, executed counts only | No oracle anchor for V2; mutual agreement ≠ correctness |
| 16 | **ADR-03.2 V2 traces** | Approve amended (§3.8): front-door traces mandatory, oracle named, contracts trace format normative, "proven/identical" banned | Parity test tautological (R4); examiners/Patrik will find it |
| 17 | **ADR-03.6 Loss algebra** | Approve amended (§3.10): lattice + composition; contracts cost tuple; `kind` field added; **no waivers in slice** | Multi-step transform claims unaggregated vibes |
| 18 | **ADR-02.6 Adapters T0/T1/T2** | Approve: asymmetric lift/lower, per-definition-per-target tiers, refusal + seam offer | "Any language to anything" overclaim returns |
| 19 | **ADR-02.7 Seams** | Approve slice subset: one sidecar seam, typed JSON-lines, timeout/cancel; summarize = deterministic extractive, effect `compute:local` (§3.9) | Stub behind `ai:local` = mocked-live (R11) |
| 20 | **ADR-04.2 GUI** | Approve amended: semantic view IR, **plain TS+DOM+CSS primary** (no React/Vite/Tailwind day one), OLED, adjustable floor params, Patrik live view = acceptance | React route reopens scaffold risk; GUI block re-estimated |
| 21 | **ADR-04.3 CLI** | Approve amended: schema-derived flags, contracts exit codes + envelope normative (§3.10), idempotency keys | Two exit-code tables ship; scripts/agents break |
| 22 | **ADR-04.5 MCP** | Approve amended: generated tools, identical guards, stdio proxy to daemon, destructive actions opt-in per action, actor in ledger | MCP = privileged backdoor (R12), INV-3/8 false |
| 23 | **ADR-04.4 TUI** | Approve amended: raw-ANSI v0, same keymap, labelled; **stretch, not committed** — decided at midpoint gate, thesis swaps same commit if cut | TUI committed = schedule must find ~1h elsewhere (§7) |
| 24 | **ADR-04.8 Eject** | Approve amended: readable codegen for demo-class apps (GUI+CLI+schema+DDL+tests), loss declared, spike at hour ~1, no interpreter-in-trench-coat | Eject tier relabelled in thesis (rung L6) or eject blocks demo |
| 25 | **ADR-04.9 Maturita demo** | Approve: 7-min live arc matching actual rung, recorded fallback from real run, limitations first-class, rehearsal ×2 gate | Demo script drifts from build reality |
| 26 | **ADR-02.3 Language presets** | Approve scope, defer build: mapping tables + mandatory semantics; slice authors minimal real `slop/python` + `slop/typescript` manifests (implemented constructs only, P1) | Full preset engine enters slice = day dies |
| 27 | **ADR-02.4 Composition + P0–P3** | Approve scope, defer enforcement; CrudApp conformance corrected P2→P1 in contracts example | Planner rights ungraded; overclaim by default |
| 28 | **ADR-02.5 LSP bootstrap** | Approve scope, defer build: harvest = proposals with provenance, never auto-trust; reverse LSP later | Roadmap claim without trust model |
| 29 | **ADR-03.3 Quint V3** | Approve scope, defer build: protocol invariants only, declared finite abstraction, counterexample replay mandatory | Quint logo in diagram without slice reality = claim cut |
| 30 | **ADR-03.4 Proof V4** | Approve scope, no build: named core definitions only, solver assumptions stated | V4 vapor inflates V2/V3 wording |

All 28 existing ADRs appear exactly once above (01.1–01.3, 02.1–02.8,
03.0–03.6, 04.1–04.10), plus the build gate and new ADR-00.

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
- Cut order replaced (§4): emit-Python → GUI polish beyond floor →
  TUI → preset claim → store claim. TUI is no longer first, because
  emit-Python is not in the thesis sentence and TUI is.
- TUI in/out is decided at the **midpoint Patrik checkpoint**
  (F11, ~hour 5), not hour 0 and not in buffer. If cut, thesis
  sentence, README, demo script, and V2 surface count swap in the
  same commit (ADR-04.4 decision 4, now with a trigger and an owner:
  integrator).
- Demo rehearsed at midpoint on whatever exists, then twice at the
  end. Buffer is for rehearsal/evidence, not for features.
- Single builder ⇒ this is a two-day slice at L2. Parallel lanes
  (scaffold §3.1) are assumed in the §5 blocks; builder split is an
  hour-0 decision (§6), and if it comes back "one agent", the honest
  move is halving scope or doubling time, Patrik's call, same day.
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
`slop/*`, `slop.lock`, `.slop-data/`, `SLOP_` env prefix, diagnostic
codes (already `SLOP-*`). FORGE/`fw` survive only as historical
references in old docs; no rename sweep, no new use. Repo local/private
through the slice; publish is a separate Patrik gate preceded by a
recorded availability check (GitHub/registries/trademark sanity —
currently unchecked, and no doc may assert otherwise). If collision
blocks publish: qualified repo name (`slop-lang`), CLI stays `slop`.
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
- CrudApp default `expose = [gui, cli]` (safe local pair).
  SnippetVault's override to `[gui, tui, cli, mcp]` is then a real,
  observable widening — demo intact, dead-knob logic clean.
  Contracts examples amended to match.
- App `expose` is a ceiling; per-definition exposure is a subset and
  any narrowing needs a stated reason. Contracts example
  `snippet.summarize` exposed `[cli,gui,mcp]` (no tui) is amended to
  include `tui`, or the TUI degradation is declared in the loss
  report — silent per-surface absence is not allowed.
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
- Manifest frozen at hour 0 with the real parameter list, no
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
| GUI stack: React+Vite 30-min try (slice/PRD) vs plain DOM fallback | Plain TS+DOM+CSS is primary (§2 #20). Removes Vite/Tailwind/React scaffold risk and one dependency class; view-IR proof gets cleaner, not weaker. GUI floor: OLED grayscale, split list/form, cmd+k palette, j/k/e, ratio/accent/keymap params live, one responsive tree, no page titles |
| Migrations claim (R14): generated DDL + reviewed diffs, one day | Claim DDL generation + initial migration only. A second migration is exercised only if a schema change actually happens during the day; otherwise "migrations" is roadmap wording |
| Kernel/authoring/renderer sequencing (C3, C4, C8) | ADR-01.1/01.3 + ADR-04.2/04.4 stand: TS kernel, `.slop` DSL, DOM GUI, raw-ANSI TUI now; Rust/TSX/Rune/ratatui later behind spikes. Sequencing, not hierarchy — demo says so |
| Stitch vs transform headline (C14) | Demo arc order fixed: surfaces/parity first, preset/refusal second, lift/emit third, seam (summarize) named as stitching proof, eject last. Transform does not headline over stitching |
| Store fallback (C7) | JSON file-ledger is rung L4 with thesis swap, never an equivalent mitigation. Fallback taken = claim downgraded same hour, same commit |

### 3.11 Remaining risks C1–C15 disposition

C1 order → §2 #1 gate. C2 naming → §3.3. C3 kernel → ADR-01.1.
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

## 5. Revised build order (replaces slice §6 / scaffold §4 blocks)

Walking skeleton first: every thesis clause thin before any subsystem
thick. Lanes per scaffold §3.1; integrator owns daemon + contracts.

| Block | Work | Exit gate (evidence) |
|---|---|---|
| 0:00–0:30 | Hour-0 decisions (§6) locked; scaffold tree; stack smoke on demo machine: Bun, PGlite, MCP SDK, python3; contracts amendments (§3.10) applied and frozen | Smoke output committed; fallback verdicts written; contracts locked |
| 0:30–1:30 | Daemon skeleton + PGlite + ledger; CLI client; MCP stdio proxy stub. **F9 + F6 run here** | MCP increment visible via CLI + GUI server without restart; concurrent inc ×100+100 = 200, chain verifies. Fail = §7 impasse, stop |
| 1:30–3:00 | DSL parser/printer + L1 canonical/hash/provenance; Counter + SnippetVault sources full, no ellipses. **F1** | Round-trip semantic-hash equal; refusal fixtures refuse with span+reason |
| 3:00–4:00 | Kernel interpreter, effects/contracts, CrudApp expansion + explain/dead-param; **F8 eject skeleton on Counter** | Counter V1 green; planted dead knob + unknown override refused; ejected Counter builds/runs standalone |
| 4:00–5:30 | GUI (plain DOM) + CLI + MCP from registry, front-door parity harness. **F10** | Same trace via HTTP/argv/JSON-RPC agrees; invariant violation refused identically per surface |
| 5:30 | **Midpoint: Patrik live-view checkpoint (F11) + demo rehearsal on what exists + F12 burn-rate call** | GUI verdict recorded; TUI in/out decided; rung declared in writing |
| 5:30–7:00 | Python lift subset + emit TS + loss/refusal + extractive summarize seam. **F3/F7 trap corpus first** | Per-trap-class agreement; `eval` + adversarial constructs refused; sealed planted divergence caught, minimal counterexample |
| 7:00–8:00 | Eject SnippetVault + standalone check; `slop verify` tier report; README/MATURITA numbers from tool output | Eject runs without slop; tier lines carry real counts, oracle named |
| 8:00–9:00 | TUI (only if midpoint said in) or GUI polish to floor + docs/seed/screenshots | TUI keyboard create/search/select vs same store, terminal restored on all exits — or polish evidence |
| 9:00–10:00 | Rehearsal ×2 timed, once network-disabled; recorded fallback captured from real run; evidence packets complete | 7-min arc clean twice at declared rung; Patrik live-view requested last |

Commit per gate. Fallback taken in any block = rung swap same commit.

---

## 6. Hour-0 decisions (before scaffold, Patrik)

Blocking — build does not start until 1–5 land:

1. **Build go** as app-first exception; start time; hard stop time;
   midpoint checkpoint time (~hour 5) in his calendar, not "later".
2. **Target rung L2 committed, L0 stretch** (§4) — or explicitly
   choose two days / L0 committed with eyes open (§7).
3. **Daemon state ownership** (ADR-00, §3.1) approved — or pick the
   Postgres-server / single-process alternative and accept its claim.
4. **Name/repo**: `slop`, local/private, machine + path; publish
   closed. Availability check deferred to publish gate.
5. **Builder split**: lanes A–F + integrator assignment (Annie/Percy);
   single-builder ⇒ re-plan per §3.2 before starting.

Decided by recommendation unless Patrik overrides (no tap needed
beyond §2 approvals): plain-DOM GUI; extractive summarize
(`compute:local`); Counter hand-declared; CrudApp default
`expose=[gui,cli]`; contracts amendments §3.10 applied by integrator
in block 0; independent/sealed fixture authors named per F2/F3/F7/F10.

Needed during the day, not blocking hour 0: demo seed snippets
(Patrik's real snippets preferred — better defense, his call on
content); screenshot set; defense Q&A review in `MATURITA.md`.

---

## 7. Impasse statement

Alignment can settle wording, order, and ownership. It cannot repeal
arithmetic or substitute for evidence. Genuinely stuck points:

1. **L-full + 10 hours + quality floor cannot all hold.** Daemon
   (§3.1), front-door parity (§3.8), trap-class traces, codegen eject,
   four surfaces, preset expansion, lift/emit, GUI Patrik accepts,
   rehearsal ×2 — the honest sum exceeds one day even parallelized.
   One of {scope, time, quality} yields. This index yields scope
   (L2 committed). If Patrik wants L0 committed, the price is a
   second day or a GUI/parity quality cut he has historically
   rejected. No doc edit changes this; only his choice does.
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
   eject codegen quality, name collisions at publish, Patrik's
   defendability of agent-built subsystems, maturita date/format
   (not in mined sources). Spikes F9/F6/F8/F1/F11 and the publish
   check exist to convert these from argument to evidence; until
   they run, every related claim stays `unverified` and labelled.
6. **App-first vs slice tomorrow** is Patrik's values call, not an
   engineering one: the slice competes with Dockflow, museic, tax,
   and school even if it succeeds. Docs can timebox it; they cannot
   make the opportunity cost zero.

Bottom line: buildable tomorrow as L2 with daemon first, eject
skeleton early, front-door parity, midpoint Patrik checkpoint, and
thesis wording that matches the rung actually reached. As originally
written — L-full, 10h, eject last, parity in-process, state ownership
unasked — the most probable product is a convincing demo of claims it
does not prove. That outcome is worse than the abort rung, and
avoiding it is the entire point of this alignment pass.

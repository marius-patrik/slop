# slop ADR-02 — Presets (reversible), language presets + LSP bootstrap, adapters lift/lower T0/T1/T2, seams

Status of pack: **Proposed. Design only — nothing built, nothing authorized.**
Date: 2026-12-27. Deciders: Patrik (ratification pending), Annie (author).
Order unchanged: app/Dockflow first, framework/slop later, not dead;
tomorrow's vertical slice is the only near-term build candidate and needs
its own explicit go.

Sources (evidence, not authority — Patrik now > these):
`forge-improved-design-2026-12-27.md` (§5, §8, §9, INV-1..INV-10),
`framework-universal-transpiler-design-2026-12-27.md` (§5–§7A, §13, §15–§17),
`slop-vertical-slice-plan-2026-12-27.md` (§1.3, §1.6, §1.8, §2, §7),
`template-presets.md` (scaffold catalog, 18 README-only templates extracted).

How to read: each ADR is independently ratifiable/rejectable. "Slice" =
tomorrow's vertical slice subset; "Full" = framework-phase target. An ADR
deciding the Full shape does **not** pull it into the slice.

Invariants referenced (forge): INV-1 no silent semantic loss · INV-2 no
uninspectable IR · INV-3 no ambient authority · INV-4 no dead parameters ·
INV-5 no status without evidence · INV-6 stitch before transform,
interpret before compile, refuse before approximate · INV-7 one canonical
store per data kind · INV-8 human/agent parity · INV-9 presets are data ·
INV-10 eject always possible.

---

## ADR-02.1 — Presets are data with a parameter manifest; one mechanism, four kinds

**Status:** Proposed · **Slice:** app preset only (`CrudApp<T>`) · **Full:** all four kinds

### Context
Gemini FORGE's one real unification: app templates and widgets are the same
mechanism. Our prior design had components + packages but no app presets;
`template-presets.md` has a scaffold catalog (`cli/tui/api/lib/web/native/
monorepo/agent-plugin/agent-mcp/agent-monorepo/ml`) as `.df` blocks. Failure
mode to avoid is Patrik's recurring one: presets move complexity into
defaults nobody read — dead settings, knobs that do nothing (INV-4).

### Decision
A preset is a **versioned, hash-pinned data package**, never kernel code
(INV-9). Kernel knows only: L0/L1/L2 IR, preset schema, mapping/expansion
engine, seams, evidence. Four kinds, one schema family:

| Kind | Expands / maps to | Examples |
|---|---|---|
| Language | syntax ⇄ L1 (ADR-02.3) | `fw/python`, `fw/typescript`, TSX DSL, custom |
| App | entity+store+actions+views+keymap+exposure | `CrudApp<T>`, `Dashboard`, `MediaLibrary` |
| Surface-layer | view-node lowering, degradation, input model | Rune/DOM/ratatui adapters, keymap, theme, icon pack |
| Scaffold | new-package skeleton + defaults | template catalog above, regrouped by surface not ecosystem |

Every preset ships a **parameter manifest**: each parameter has name/path,
type, default, and an `observable` declaration (where its effect is
visible). `slop explain <app>` prints all effective parameters, which layer
set each, and the dead-parameter check. Scaffold defaults from the template
catalog (lint/format gate, tests day one, typed errors, strict typing,
config provenance, implementation checklist) are manifest parameters with
defaults, not invisible generator behavior.

### Alternatives considered
- **Presets as code/plugins in kernel** — rejected: every language/app
  becomes a compiler fork; planner cannot inspect/diff/explain mappings.
- **Scaffold-and-forget (create-react-app model)** — rejected: generated
  code diverges from preset, upgrades impossible, provenance dies day one.
- **No app presets, components only** — rejected: loses the declare-once
  app claim that is the maturita thesis; boilerplate returns per app.

### Consequences
+ One engine to build/test; languages, apps, keymaps, themes all inherit
  provenance, override, upgrade, conformance machinery.
+ "Zero boilerplate" becomes measurable: lines authored vs parameters
  inherited vs overridden — reported, not marketed.
− Preset schema is load-bearing; a bad schema taxes every kind. Mitigation:
  slice proves it on `CrudApp<T>` alone before generalizing (spike F2).
− Manifest authoring cost per preset; accepted — it is the anti-slop cost.

### Compliance / verification
F2 kill criterion: any silent default or undetected planted dead knob
kills the design as-is. Slice gate: `expand --diff` readable,
`explain` lists provenance, planted dead override refused live.

---

## ADR-02.2 — Preset expansion is reversible: provenance on every node, structural override, undo, gated upgrade

**Status:** Proposed · **Slice:** expansion diff + provenance + dead/unknown override refusal · **Full:** undo, upgrade diff, rollback

### Context
Macro/template expansion is normally destructive: output loses which
preset/layer/parameter produced what, so it cannot be undone, blamed, or
upgraded. Forge §1.2/§5.2, §9.2 require the opposite. This is also what
makes eject (INV-10) and preset upgrade possible at all.

### Decision
1. **Provenance is part of L1.** Every expanded node carries
   `origin {preset@version, layer, parameter path, span}`. DSL view ≡
   canonical JSON view, hash-equal (INV-2); expansion is recorded, never
   destructive. `slop expand --diff` shows the expansion before accept;
   `slop expand --undo <layer>` (Full) removes exactly one layer's nodes.
2. **Override is structural, by parameter path.**
   `app X = CrudApp<T> { layout.ratio = [35%,65%]; expose = [gui,tui,cli,mcp] }`
   — unknown path = compile error; override with no observable effect =
   INV-4 error; no deep-merge hand-waving, no silent last-wins (same rule
   for keymap chord conflicts and preset mixin conflicts, ADR-02.4).
3. **Layers are explicit and ordered** (defaults < preset < app < user <
   env < CLI, per `.df` design; exact set ratified with `.df` syntax tap).
   `explain` answers per-parameter "who set this, what did it shadow".
4. **Upgrade is a gated semantic diff.** Preset version bump ⇒ conformance
   re-run + loss-report re-diff + definition-level diff (what changed
   semantically, not text diff) + rollback pointer kept in lockfile.
   Pins (preset + toolchain + parser) live in `slop.lock`/`fw.lock`,
   generated, never hand-edited; hand-edit detected by hash.
5. **Eject is the terminal reversal.** `slop eject` lowers the expanded
   L1 to readable source + schema + DDL + README of decisions; ejected
   app builds/runs without slop, checked in CI per release (INV-10).
   Adopting generated code as owned source severs the IR link explicitly
   and is recorded — never a silent fork.

### Alternatives considered
- **Textual macro expansion (homoiconic DSL-as-IR)** — rejected (forge
  §1.2): provenance dies, schema evolution breaks stored IR, reparse cost.
- **Copy-on-scaffold, then hand-own** — rejected: no upgrade path, drift.
- **Deep-merge config with last-wins** — rejected: silent shadowing is
  exactly the dead-setting bug class.

### Consequences
+ Preset adoption is a ratchet, not a roach motel; blame/undo/upgrade are
  mechanical, agent-safe operations.
+ Demo-able: SnippetVault expansion diff + dead-knob refusal is a live
  maturita moment (slice §5).
− L1 nodes carry origin metadata forever; canonical hashing must exclude
  span but include preset identity — hash spec must say so explicitly.
− Undo of a layer whose nodes were overridden downstream is a conflict,
  not a deletion: must surface as competing claims, never silent merge
  (never-lose-data rule).

### Compliance / verification
F1: DSL⇄L1 hash-equal, provenance complete, deterministic Win/Linux —
provenance loss or non-determinism kills. F8: ejected reference app
builds+runs without slop; hand fixes needed = kill. Counter fixtures:
unknown override path, dead override, chord conflict, mixin conflict —
all must refuse naming both parties.

---

## ADR-02.3 — A language is a preset: mapping tables to/from L1, mandatory semantics, declarative first

**Status:** Proposed · **Slice:** none (Python lift is hand-scoped subset, ADR-02.6; no preset engine tomorrow) · **Full:** preset engine

### Context
Patrik 2026-12-27 21:32: support any language incl. non-existing ones,
built around presets mapping what to change to what, bootstrap from LSPs.
N languages with pairwise converters = N² liars. Transpiler §7A is the
design; this ADR ratifies its shape as decision, not exploration.

### Decision
A language preset is a versioned data package with these sections, all
required unless marked optional:

- **identity** — extensions/shebang, LSP command + pin (ADR-02.5).
- **syntax** — grammar (tree-sitter/PEG/EBNF in-preset, or real parser:
  Oxc, `syn`, Python `ast`; parsers reused, never rewritten) +
  **node_map**: syntax node → L1 node, field mapping, tier, refuse
  entries. `unmapped_default: refuse` — never guess.
- **semantics (mandatory)** — evaluation, truthiness, integer
  overflow/division, float, string encoding/indexing, null (and what it
  is distinct from), error model, async/cancellation, memory/finalizers,
  sort stability, timezone. **Undeclared = preset invalid.** This is the
  transpiler bug farm (§7.4) made declarative.
- **types** — type mapping table to the one schema type system; a mapping
  that cannot preserve range (e.g. schema `int` → TS `number` beyond
  safe-integer) is T1-with-check or refused, never silent truncation.
- **effects** — construct/API → effect inference map; unknown call =
  declared-only (must declare, else error). Inference checks declarations,
  never invents authority (INV-3).
- **idioms** — emission templates, naming, error/iteration style for
  source-mode lowering (ADR-02.6).
- **seams** — which seam kinds this language can participate in (ADR-02.7).
- **conformance** — corpus reference (ADR-02.4); tier_matrix is *derived*
  from node_map + semantics + conformance, never hand-asserted.

Transform A→B = A→L1 tables + L1→B tables. **2N tables, no A→B code.**
Declarative first: mappings are data the planner inspects/diffs/explains
(`slop preset explain fw/python` prints resolved tables with per-entry
provenance). Genuinely procedural lowering (macro expansion, weird
desugaring) goes in **sandboxed WASM hooks** with declared inputs/outputs
— preset-local, never kernel code. Differing semantics between source and
target presets insert explicit conversion nodes or refuse; sameness is
never assumed.

### Alternatives considered
- **Per-language frontend/backend code in toolchain** — rejected: kernel
  grows per language, custom languages wait on kernel releases.
- **Pairwise transpilers** — rejected: N², inconsistent loss semantics.
- **Semantics inferred from tests only** — rejected: undeclared semantics
  is how overflow/division/null bugs ship silently.

### Consequences
+ Adding a language = authoring/generating a preset + passing
  conformance. TSX/Rust/Python are presets like any other; first-party
  ones just carry deeper corpora.
+ Planner explanations cite mapping entries: debugging a transform =
  reading its tables, not compiler source.
− Expressiveness ceiling: some lowerings will not fit tables; WASM hooks
  are the pressure valve and must stay sandboxed/costed, or they become
  kernel code by the back door.
− Semantics section is real work per language; LSP cannot supply it
  (ADR-02.5). Budget honestly in preset authoring estimates.

### Compliance / verification
Preset validation: missing semantics key ⇒ invalid, fixture-tested.
Spike S9: toy custom language preset in one sitting emits CLI+MCP with no
kernel change; needing one kills the schema as designed.

---

## ADR-02.4 — Preset composition and conformance levels P0–P3 gate what the planner may do

**Status:** Proposed · **Slice:** none · **Full:** composition + levels enforced by planner

### Context
Presets must compose (dialects, mixins) and must not overclaim. A weekend
preset and a corpus-proven preset cannot have the same planner rights
(transpiler §7A.4–7A.5, forge §5.1).

### Decision
**Composition:**
- `extends`: child inherits all tables, overrides by key; override states
  tier delta. Tightening (T2→T0) requires fixtures; loosening always
  allowed, recorded.
- **Mixins**: orthogonal fragments (`mixin/async-await`, `mixin/gc-handles`,
  `mixin/jsx-components`, `mixin/sql-embedding`). Two entries, same key,
  different mapping = preset compile error naming both. No silent last-wins.
- **Pair presets** (A→B direct idiom entries bypassing L1, e.g. Rust
  `Result` ↔ Swift `Result`): rare, gated, allowed only with L1-path
  equivalence fixtures; planner prefers L1 path unless pair entry proves
  identical loss report.
- **Custom languages, three entry levels:** (1) dialect = extend +
  override (TSX DSL = `extends fw/typescript` + component node_map +
  subset refusals); (2) new syntax, known semantics = grammar + node_map,
  inherit semantics, immediately gets all backends/surfaces/seams +
  generated LSP (ADR-02.5); (3) new semantics = declare from scratch,
  inexpressible parts are T1/T2; IR extension proposals are gated/
  versioned, and a preset must work at T1/T2 before any IR extension is
  granted. No language waits on kernel.

**Conformance levels** — graded, displayed, planner-enforced:

| Level | Meaning | Planner may |
|---|---|---|
| P0 declared | tables written, no fixtures | parse to L0, stitch T2 only |
| P1 mapped | node/type tables fixture-tested per construct | lower T0 constructs, loss reports |
| P2 semantic | semantics fixtures pass + LSP diagnostic-clean emission | transform + emit source mode |
| P3 proven | round-trip + cross-language parity + real-codebase corpus | migration transforms, eject |

Fixtures per mapping entry: valid/invalid pairs + counter fixtures.
Unmapped construct in real code = refusal + **preset-gap report**
("preset lacks mapping for node Y — add entry or stitch"); refusals
aggregate into a ranked gap backlog (construct × frequency × tier
unlock), so language support grows from real demand, corpus-gated.
Registry entries *are* presets; capability/tier matrices derived, not
asserted. Community presets use the same contract (timing = open tap,
forge §11.9 / transpiler §17.8).

### Alternatives considered
- **Binary supported/unsupported per language** — rejected: hides exactly
  the maturity difference that causes false green.
- **Trust declared tier matrices** — rejected: claimed capability without
  passing fixtures does not exist; registry CI enforces.

### Consequences
+ Honest maturity is visible in every plan; a P0 preset cannot be used
  for migration no matter how confident its author is.
− Fixture authoring is the real cost of a preset; LSP harvest (ADR-02.5)
  exists to cut it, not eliminate it.

### Compliance / verification
Planner refusal fixtures: P0 preset asked to transform ⇒ refused citing
level. Gap report generated from slice `legacy.py` refusal is the seed
example. Corpus priority from Patrik's actual code (frozen repos, after
approval), not fashion.

---

## ADR-02.5 — LSP bootstrap: harvest proposals with provenance, never auto-trust; generate LSP in reverse

**Status:** Proposed · **Slice:** none (explicitly out, slice §2) · **Full:** harvest + evidence + reverse generation

### Context
Existing languages ship a machine-readable brain: their LSP server.
Hand-writing every mapping table wastes it; auto-trusting it imports its
lies. Transpiler §7A.3; spike S8 measures whether it pays.

### Decision
Three distinct uses, three trust levels:

1. **Harvest (preset generation, offline, reviewed).** `initialize`
   capabilities → capability-matrix draft; semantic-tokens legend +
   document symbols → node_map candidates; diagnostics over fixtures +
   real codebases → diagnostic vocabulary + tier evidence; hover/signature
   help over stdlib → type/effect mapping candidates. Every harvested
   entry carries provenance (`source: lsp-harvest, confirmed: no`) and is
   a **proposal** until a human/agent confirms it and fixtures pass.
   Harvest never writes a trusted entry directly.
2. **Transform evidence (runtime, per transform).** Rename/references
   prove symbol identity across a move; diagnostics before/after —
   emitted code must be diagnostic-clean in the target LSP or every
   diagnostic appears in the loss report; semantic-token diff catches
   "function became variable"; formatting request sets the idiomaticity
   floor. This evidence binds into the transform's evidence record
   (INV-5), tier-stamped like everything else.
3. **Reverse generation.** Preset → generated LSP server for custom
   languages: completion from L1 symbols, diagnostics from preset rules,
   rename via L1 identity, cross-language go-to-definition (TSX binding →
   Rust function → Python seam target). A non-existing language gets
   editor support the day its preset exists.

**Limit, stated in the preset schema docs:** LSP gives syntax/symbols/
diagnostics, not semantics. The semantics section (ADR-02.3) still needs
declaration + fixtures. An LSP that lies fails conformance like anything
else; LSP server version is pinned in the preset identity like any
toolchain.

### Alternatives considered
- **Hand-write all tables** — rejected as default: duplicates what LSP
  already knows; kept as fallback where no LSP exists.
- **Auto-trust harvest** — rejected: unconfirmed entries would silently
  set tiers; violates INV-1/INV-5.
- **No reverse LSP** — rejected: custom languages without editor support
  are second-class, contradicting ADR-02.4 entry levels.

### Consequences
+ Preset authoring cost drops where LSP is good; evidence quality rises
  (diagnostic-clean emission is cheap, strong, hard to fake).
− LSP variance (capability subsets, lying servers, version churn) is a
  permanent conformance tax; pins + fixtures contain it, not remove it.

### Compliance / verification
Spike S8: bootstrap Python preset from pyright LSP; kill criterion —
harvest saves <50% authoring effort vs hand-written tables. Harvest
provenance visible in `preset explain` output; unconfirmed entry used by
planner = fixture failure.

---

## ADR-02.6 — Adapters lift/lower asymmetrically; T0/T1/T2 per definition per target; loss reports compose

**Status:** Proposed · **Slice:** Python pure-subset lift → T0, emit TS+Python, T2 refusal, V2 traces · **Full:** planner + loss algebra over all presets/surfaces

### Context
Lift (legacy→IR) and lower (IR→language/surface) are not symmetric:
lowering T0 is exact, lifting arbitrary Python is archaeology. Pretending
symmetry is the classic transpiler lie (forge §1.6). Translation
equivalence is undecidable in general; "proves identical" is false
advertising. The honest guarantee is tier + loss report + differential
traces (V2), never a bare ✓.

### Decision
**Tiers, machine-checked per definition per target** (not per language,
not vibes):

| Tier | Meaning | Rule |
|---|---|---|
| T0 portable core | semantics defined by L1 core calculus (records, tagged unions, optionals, lists/maps, pattern match, structured control flow, closures over immutable captures, typed errors, explicit async, declared decimal/datetime) | transforms exact |
| T1 bridged | semantics preserved by declared shim/FFI (GC handle table, exception→typed-error mapping, async runtime mapping, range check) | cost + constraints declared in loss report |
| T2 native-only | no honest transform (`eval`, reflection over locals, pointer arithmetic, finalizers, prototype mutation, toolkit-specific widgets) | stays native, called across a seam (ADR-02.7); transforming it is a compile error naming the construct + suggesting the seam |

**Lift pipeline:** L0 parse → preset node_map → L1 candidate → tier
assignment per definition → effect inference vs declaration (mismatch =
error) → definition tests extracted or generated from traces → loss
report. Unmapped construct = refusal + preset-gap report (ADR-02.4).
Native bodies are first-class L1 citizens (signature/effects/contracts in
L1, body at home) — stitching is the design center, not a fallback.

**Lower pipeline:** L1 → planner → L3 (disposable target IR: Rune/DOM/
ratatui tree, SQL DDL, OpenAPI, MCP schemas, emitted source AST) →
artifact. Two emission modes, declared: `artifact` (ugly-but-correct OK:
WASM, SQL) vs `source` (idiomatic, formatter-clean, naming/error/iteration
idioms per preset; required for migration/eject). Generated code carries
generator + IR hash header, byte-deterministic for identical IR+pins,
hand-edit hash-detected.

**Loss reports:** every transform is exactly one of exact / bridged
(shims listed) / refused (constructs listed). No fourth state (INV-1).
Reports **compose**: A→B→C = tier lattice (exact < bridged < refused),
shim sets union, refusal reasons preserved. Planner searches paths over
preset conformance (P0–P3) + mapping loss + seam cost, optimizing
lexicographically: refusal count, tier, shim cost, seam count. Plan is
inspectable before execution (`slop plan --explain`), deterministic
(same inputs → same plan bytes, Win/Linux), cached by IR hash. Refusal is
a first-class plan outcome with alternatives ("keep native, stitch via
sidecar" is usually right).

**Surface adapters** are adapters like any other: declare capabilities,
view-node lowering table, degradation rules, input model, snapshot
format. Rune is adapter #1 behind one crate, DOM #2, ratatui #3; layout
is our constraint IR, renderer types never leak into L1. Degradation is
declared and reported in the loss report, rendered visibly in dev mode —
never silent omission. Keymap/theme/icon-pack are preset layers with
conflict detection (ADR-02.2). Canvas/GPU escape hatches must declare
input events, a11y summary, TUI/CLI fallback, agent-readable snapshot, or
they do not compile.

**Verification binding:** V0 types/effects/guards/loss at load · V1
definition-site tests/properties/contracts · V2 differential traces
(schema-generated + recorded, replayed against interpreter reference,
each backend, each seam, original legacy code; divergence = minimal
counterexample fixture, transform refused until resolved or tier
downgraded with loss note) · V3 Quint only over DSL-declared finite
abstractions with replayable counterexamples · V4 proof hooks, rare.
Claim display = tier reached with counts, e.g.
`create: V2 (traces 10000, surfaces 4 agree)`.

### Alternatives considered
- **Symmetric bidirectional adapters** — rejected above; asymmetry is real.
- **Best-effort approximation with warnings** — rejected: warning =
  silent in practice; refusal over approximation (INV-6).
- **Whole-codebase conversion tool** — rejected (non-goal): legacy enters
  as T2 seams first; migration is per-definition, gated, with evidence.
- **Quint as translation proof** — rejected (forge §1.1): checks a model,
  not code; V2 trace conformance touches reality, V3 scoped to protocols.

### Consequences
+ "Slop together any code, honestly": pure helpers lift T0 and emit
  elsewhere V2-verified; `eval` function refuses T2 with loss report +
  seam offer. That refusal is the feature and the demo.
+ Best path is a computation over loss algebra, not a vibe.
− Core calculus is deliberately small; rich code stays T1/T2 longer than
  users will want. Accepted: small core = exact, auditable transforms.
− V2 trace cost in CI; mitigated by schema-generated traces + recorded
  corpus accumulating from the ledger (verification improves with use).

### Compliance / verification
F3: Python T0 fn → TS/Rust emission, 10k traces agree, planted divergence
caught with minimal counterexample; missed divergence = kill.
F7: legacy module lift splits T0/T1/T2 + loss report + seam offer; any
silent approximation = kill. Slice: `legacy.py` word-count/slugify/clamp
lift→emit→10k traces; `refuse-eval.py` refused; `diverge-planted.ts`
caught. Semantic-mismatch fixtures named per construct (overflow, float,
encoding, timezone, null conflation, integer division, sort stability).

---

## ADR-02.7 — Seams: stitch before transform; every boundary declared, contracted, costed

**Status:** Proposed · **Slice:** one `foreign action … via sidecar("python")`, typed JSON-lines IPC, timeout/cancel · **Full:** five seam kinds + brainless protocol

### Context
Most real systems stitch: Rust core, Python ML, TS UI logic, SQL, C
library, each staying home. Gemini's `via python/wasm/c` blocks had no
ownership/cancellation/error/capability contract — encoding is the easy
10% (forge §1.7). INV-3/INV-6: no ambient authority, no hidden hops.

### Decision
**Seam kinds**, chosen per boundary, declared in `.df`/DSL, costed in the
plan; planner proposes from constraints (latency, trust, lifecycle,
platform), author overrides, choice + rationale recorded in build graph
and `explain`:

| Seam | When | Cost/limits |
|---|---|---|
| C ABI (in-process) | native↔native, same process | fast; unsafe boundary, ownership strict, audited |
| WASM component | sandboxed/portable, plugins, web | component-model types, no raw pointers, capability imports explicit |
| Sidecar IPC | GC runtimes (Python/Node/JVM), crash isolation | serialization cost; typed RPC from L1 signatures; supervised, restartable |
| Service RPC | deployed systems, factory workers, brainless client | timeouts/retries/idempotency mandatory; versioned wire protocol, capability negotiation, **schema-hash handshake** (mismatch = explicit upgrade/refuse, never silent drift), offline outbox with per-action conflict policy, backpressure; SSH transport = same protocol over stdio |
| Container | factory execution, untrusted/heavy toolchains | strongest isolation, slowest start; volume/secret policy declared (Docker/Podman, decided) |

**Every seam contract**, generated from L1 signature + effects:
- **Types:** schema types only; no native types leak. Encoding declared
  (copy / shared-memory / handle). Small values copy (canonical encoding);
  large/binary = content-addressed blob refs, never base64-in-JSON by
  default; streams = typed channels with backpressure, progress + cancel.
- **Ownership:** who allocates/frees; handle tables for GC objects;
  borrow-across-seam without handle = compile error; leak detection in dev.
- **Errors:** typed enums mapped both ways; exceptions/panics caught at
  boundary, converted, never unwind across ABI; unmapped error = seam
  bug surfaced, not swallowed.
- **Async:** one L1 model (structured concurrency, cancellation token in
  `ctx`, timeouts as data); each runtime maps native async at the seam;
  cancellation propagates or seam declares it cannot (loss report).
- **Effects/capabilities:** callee gets only declared, attenuated `ctx`;
  enforcement by sandbox (WASM imports / container policy / sidecar
  restrictions), not trust. Exposure legality computed surface × effects
  × guard → allowed/redacted/refused with reason.
- **Versioning:** seam schema versioned; breaking change = migration or
  major bump; mixed-version stitching is a declared, tested state.
- **Observability:** one trace ID crosses seams; unified structured log;
  `slop graph` shows every seam with kind; cross-language stack traces
  stitched by definition ID; payload hashes logged, payloads/secrets never.
- **No shared mutable state across seams.** State lives in stores; seams
  pass snapshots/commands. This is what keeps truthful state possible.

**Auto-wrap is gated:** wrapping foreign code as a definition requires
declared effect row + seam contract, else refusal with gap report.
Foreign definitions are written inline with their contract, e.g.
`foreign action summarize(code: text) -> text via sidecar("python") ! { ai:local } timeout 30s cancel cooperative`
— signature/effects/contracts live in L1, body lives at home.

### Alternatives considered
- **Transparent distributed objects / implicit closure serialization** —
  rejected (non-goal): hidden network hops, uninspectable authority.
- **One seam kind for everything (e.g. WASM-only)** — rejected: forces
  GC runtimes into ill-fitting subsets; planner-chosen kinds with
  declared costs beat uniformity. (GC-runtime default sidecar-vs-WASM
  remains an open tap, transpiler §17.4.)
- **Trust-based capability passing** — rejected: INV-3; sandbox-enforced
  or it does not count.

### Consequences
+ T2 code is usable day one without lying about translation; migration
  can proceed per-definition behind a stable seam.
+ Debugging as one system (trace/graph/inspector) is a design requirement,
  not an afterthought; if it cannot be debugged as one system, stitching
  has failed regardless of benchmarks.
− Seam boilerplate is generated but contracts are authored; effect rows
  on foreign actions are mandatory friction, deliberately.
− Brainless mode adds protocol/versioning surface; F5 gates it.

### Compliance / verification
S2: Rust action ↔ Python via sidecar + WASM variant, typed errors,
cancellation, capability attenuation; untyped payloads or ambient
authority leaking = kill. F5: brainless TUI over SSH, schema-hash
mismatch refused, offline outbox syncs via ledger; silent drift or lost
action = kill. Fuzz seam encodings + canonical serialization. Slice:
`summarize` sidecar with declared `! { ai:local }`, timeout/cancel,
stub-or-local model labelled honestly either way.

---

## ADR-02.8 — Slice boundary: what tomorrow proves vs what these ADRs defer

**Status:** Proposed · **Slice:** this ADR is the boundary

### Context
These ADRs describe the Full framework. Without an explicit boundary they
will be read as tomorrow's scope, and one day cannot build the framework
(slice §0). Quality = thesis clauses true + evidence, not feature count.

### Decision
Tomorrow's slice implements **only**: `CrudApp<T>` as data + expansion
function with manifest/explain/dead-param refusal (02.1/02.2 subset);
hand-scoped Python pure-subset lift → T0, emit TS+Python, T2 refusal +
loss report, 10k-trace V2 (02.6 subset, no preset engine, no planner
generality); one sidecar seam (02.7 subset); GUI/CLI/TUI/MCP surfaces from
one registry with declared degradation (TUI labelled v0); eject.
Explicitly **not** tomorrow: language-preset engine, LSP bootstrap or
generation, P0–P3 enforcement, preset registry/community, Go/Java/C#
presets, full Python lift, Rust kernel, Rune adapter, WASM/C-ABI seams,
Quint/V3, CRDTs, auth/multi-user. Each deferred item keeps its spike +
kill criterion (F1–F8, S6/S8/S9) and is named as future work in defense —
honesty as strength, not gap-hiding.

Cut order if behind (slice §6): TUI → sidecar model (keep seam+stub) →
GUI polish → emit-Python. Never cut: IR round-trip, refusal/loss, V2,
parity, eject.

### Alternatives considered
- **Build preset engine first, slice on top** — rejected: engine without
  a proven expansion/lift example is speculation; slice evidence feeds
  schema design.
- **Skip ADRs until after slice** — rejected: slice choices (manifest
  shape, origin fields, loss-report format) are ADR decisions whether
  written or not; writing them now prevents painting into a corner.

### Consequences
+ Slice stays buildable in a day (~4–6k lines); ADRs give maturita
  defense the roadmap with falsifiable spikes.
− Slice implementations (hand-scoped lift, single preset) will be
  partially thrown away when the preset engine lands; L1 JSON contract
  is the non-throwaway part, by design.

### Compliance / verification
Slice acceptance checklist (slice §7) unchanged; Patrik live-view check
is acceptance for UI. Any Full-scope item appearing in slice code without
a ratified scope change = scope leak, flagged in report.

---

## Open taps for Patrik (ratification)

1. Ratify/reject per ADR (02.1–02.8 independently), or ratify pack.
2. Exposure default: explicit per-surface (rec) vs expose-all (dashboard
   D4 precedent) vs dev-open/release-explicit — affects 02.7 legality.
3. `.df` syntax (TOML-based vs DF-JSON) — affects preset/layer spelling
   in 02.2/02.3; one grammar everywhere either way.
4. Community presets/adapters from day one vs core-only till Phase 3 (02.4).
5. GC-runtime seam default: sidecar vs WASM-only vs planner-chosen (rec) (02.7).
6. App-preset catalogue priority after CrudApp: Dashboard vs MediaLibrary (02.1).
7. Name/CLI: `slop` (slice) vs FORGE/`fw` (framework docs) — pick before
   scaffold templates multiply; preset IDs (`fw/python`) follow the name.

## Supersedes / related

Supersedes nothing ratified; consolidates forge §5/§8/§9 + transpiler
§5–§7A into decision form. Related: ADR-01 (IR/evidence, parallel track —
origin/hash fields in 02.2 must agree with it), slice plan §1/§6/§7,
template-presets catalog (02.1 scaffold kind). If ADR-01 defines origin
or loss-report schemas differently, this pack amends to match the
ratified schema, not vice versa.

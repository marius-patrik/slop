# FORGE, improved — verified polyglot declare-once meta-framework (2026-12-27)

Status: **design only. Nothing built, nothing authorized.**
Input: Gemini "FORGE" blueprint (Patrik, 2026-12-27 22:30, grain of salt),
merged with `framework-universal-transpiler-design-2026-12-27.md`
(presets/LSP/T0–T2, §7A), factory decisions, ratified app target order.
Order unchanged: **app/Dockflow first, framework later, not dead.**
This doc is what FORGE becomes after adversarial review. Where Gemini
and our design conflict, ours wins unless Gemini is demonstrably better;
every such call is marked **[keep] [fix] [kill] [new]**.

Verdict in one line: Gemini's *shape* is right (declare once, presets,
adapters both ways, multicall binary, verify by construction) and its
*claims* are inflated in exactly the places that would make it lie:
"proves identical", "no hidden IR", "compiles to Quint", "zero
boilerplate", "SQLite", "Rune everywhere". Kept the shape, replaced
the lies with mechanisms. The result is not a smaller vision — it is
the same vision with load-bearing honesty, plus five mechanisms Gemini
doesn't have (§9).

---

## 1. Adversarial critique of Gemini FORGE

### 1.1 "Compiles to Quint, proves identical state transitions" — [fix, scope collapse]

Quint/TLA+ model-checks *finite-state abstractions you wrote*, not
programs. Three fatal gaps:

1. **State explosion / abstraction gap.** An entity store with strings,
   lists, timestamps has no finite model until someone chooses bounds
   and abstractions. That choice is the entire verification problem;
   "compiles directly" hides it. Auto-abstraction that is sound
   (over-approximate) gives false alarms; unsound gives false green.
2. **Quint checks the model, not the code.** Model ≡ implementation
   requires refinement checking or trace conformance against the real
   engine. Gemini mentions trace replay once, as fuzzing. That is
   backwards: trace conformance is the only part that touches reality.
3. **Translation equivalence is undecidable in general** (Rice). "Proves
   identical" for arbitrary Python→Rust is false advertising; for T0
   core it is achievable by construction + differential testing, which
   is stronger in practice and honest about scope.

**Replacement (§6): verification tiers V0–V4**, Quint demoted to one
tier (V3, opt-in, bounded, abstraction declared in DSL), differential
trace conformance promoted to the workhorse (V2), property/contract
tests at definition (V1), types+effects+loss reports (V0). Every claim
carries its tier; UI/CLI show tier, never a bare ✓.

### 1.2 "Homoiconic, no hidden binary IR" — [fix]

Homoiconicity is a property of Lisp-like syntax, not a virtue in
itself. What Patrik actually needs: **inspectability, diffability,
round-trip, provenance**. A textual DSL-as-IR fails on: schema
evolution (renaming a field breaks every stored IR), performance
(reparsing text as IR), and ambiguity (macro-expanded text loses which
preset/layer produced what — provenance dies). Gemini's own example
already needs `EntityDef<T>` generics + invariants + storage engines:
that is a typed IR wearing DSL clothes.

**Replacement:** L0/L1/L2 layered IR (ours §3) where L1 is canonical
JSON (diffable, hashable, versioned) + binary cache, and the DSL is
*one authoring syntax that round-trips losslessly to L1* with
expansion provenance attached to every node (`origin: preset
fw/crud@x, layer 2, span …`). "No hidden IR" becomes the true version:
**no uninspectable IR** — `fw ir show <def>` prints DSL form,
`fw ir json` prints canonical form, both generated from one tree,
hash-equal by construction. Macro expansion is recorded, reversible
(`fw expand --undo`), never destructive.

### 1.3 SQLite vs Postgres — [kill SQLite-as-canonical]

Patrik decided: **Postgres canonical, files for wiki** (D3); Dockflow
stack: embedded Postgres. Gemini defaults SQLite + CRDT, which
contradicts the decision and the factory design (Postgres 17/PGlite,
SKIP LOCKED queue, hash-chained ledger). CRDT-everything is also
wrong for a single-operator system: CRDTs buy multi-writer convergence
Patrik doesn't need and cost query power, constraints, and truthful
ordering he does need.

**Replacement (§7):** one data model, three physical modes —
Postgres server (canonical), PGlite embedded (full/offline binary),
brainless (no DB, RPC). SQLite allowed only as an *export/interchange*
target and for genuinely disposable caches, labelled as such. Sync =
event ledger replication (append-only, supersede), not CRDT merge;
conflicts surface as claims to resolve, matching Patrik's
never-lose-data rule. CRDTs permitted per-field-type where semantics
are truly commutative (counters, LWW registers declared in schema),
never as default store.

### 1.4 Rune everywhere — [fix, isolate]

Rune is real, native GPU, pre-release, pinned, Windows unverified
(our rune-fact-checklist). Gemini makes it load-bearing for desktop/
web/mobile/WebGPU. One upstream breaking change or a missing platform
kills the framework. Also "inheriting headless PNG snapshot testing
automatically" — snapshots are evidence, not acceptance (Patrik's
screen is the test; standing rule).

**Replacement:** semantic view IR (ours) → renderer adapters; Rune is
adapter #1 behind one crate, DOM/WASM adapter #2, ratatui #3. Layout
is our own constraint IR, not Rune's `col()/row()` leaking into DSL.
Renderer swap = adapter swap; spike S6 kill criterion stands.

### 1.5 "Zero boilerplate / 5 lines → full app" — [fix, name the cost]

Presets don't delete complexity, they *move* it into defaults nobody
read. Failure mode Patrik already hit: dead settings, density knob
that does nothing, styling "meh". A CrudApp preset that silently
chooses storage, layout, keybindings, and invariants violates
**every parameter observable, everything adjustable**.

**Replacement:** presets are *parameterized definitions with a
manifest*: every default is a named parameter with provenance
(`fw explain app` lists all 47 effective parameters, which layer set
each, and which are dead). Preset expansion is a diff you can read
before accepting (`fw expand --diff`). Override at any layer is
structural (replace subtree by path), not "deep overrides" hand-waved.
Boilerplate claim becomes measurable: lines authored vs parameters
inherited vs parameters overridden — reported, not marketed.

### 1.6 Symmetric bidirectional adapters — [fix, asymmetry is real]

Lift (legacy→IR) and lower (IR→language) are not symmetric: lowering
T0 is exact; lifting arbitrary Python is T1/T2 archaeology. Pretending
symmetry produces the classic transpiler lie. Ours already handles
this: T0/T1/T2 per definition, loss reports, refusal as compile error.
Gemini's "gradual migration, auto-wrap as foreign call" is kept but
gated: auto-wrap requires declared effect row + seam contract, else
refusal with gap report.

### 1.7 Smaller flaws, each load-bearing

- **`via python/wasm/c` foreign blocks with MessagePack/Arrow:** no
  ownership, cancellation, error, or capability contract. Ours §6.2
  seam contracts replace this; encoding is the easy 10%.
- **Multicall binary:** good idea [keep], but `./vault tui` brainless
  "<2MB SSH client" ignores auth, version skew client↔server, and
  offline queueing. §7.3 specifies protocol versioning + capability
  negotiation + outbox.
- **No effect system:** Gemini actions can do anything; exposure to
  MCP/API then leaks authority. Ours L2 effects + guards are mandatory.
- **No preset/versioning story:** adapters "declarable in DSL" with no
  pinning, conformance, or upgrade diff. Ours §7A presets P0–P3 fill it.
- **No incremental compilation / dev loop:** full Quint + codegen per
  edit = dead iteration. Ours §12 interpret-dev/compile-release.
- **"Vim/Emacs navigation generated":** keybindings are parameters
  with conflicts to resolve, not magic. Keymap = preset layer with
  conflict detection (§5.4).
- **Name collision:** "Forge" vs DarkFactory/factory. Keep FORGE as
  framework codename only if Patrik wants; CLI name still open (§11).

### 1.8 What Gemini got right that we lacked — [keep + absorb]

1. **Preset-as-primitive unification**: app templates and widgets are
   the same mechanism. Ours had components + packages; FORGE adds
   *app presets* as first-class parameterized definitions (§5).
2. **Multicall unified binary** with full/brainless/hybrid modes as a
   deployment axis orthogonal to surface (§7).
3. **Trace-based verification** as named mechanism (promoted, §6 V2).
4. **DSL sketch concreteness**: entity/primitive/app in 7 lines is the
   right authoring feel; §4 makes it real without the lies.
5. **Verify as a surface**: `./app verify` alongside gui/tui/cli/serve.


---

## 2. Improved architecture

```
 authoring                FORGE kernel (Rust, one binary, name TBD)
 ┌──────────────┐  preset  ┌────────────────────────────────────────┐
 │ Forge DSL    │─────────▶│ L0 syntax (CST, spans, trivia)         │
 │ TSX DSL      │  mapping │   │ lower (preset node_map)            │
 │ Rust / Py /  │  engine  │ L1 semantic (definitions, types)       │
 │ Go / custom  │─────────▶│   │ analyze                            │
 │ legacy code  │  lift    │ L2 effect/capability/guard             │
 │ PRD / .df    │─────────▶│   │ plan (tiers, seams, loss reports)  │
 └──────────────┘          └──┬──────────┬──────────┬───────────────┘
                              │ verify   │ project  │ stitch/emit
                    ┌─────────▼───┐ ┌────▼─────┐ ┌──▼────────────────┐
                    │ V0–V4 tiers │ │ surfaces │ │ seams + backends  │
                    │ types/effects│ │ GUI Rune │ │ C ABI / WASM comp │
                    │ contracts   │ │ GUI DOM  │ │ sidecar / service │
                    │ diff traces │ │ TUI/CLI  │ │ container         │
                    │ Quint (opt) │ │ API/MCP  │ │ emit Py/TS/Go/Rs  │
                    │ proof hooks │ │ DB/worker│ │ eject             │
                    └─────────────┘ └──────────┘ └───────────────────┘
 data: Postgres canonical │ PGlite embedded │ brainless RPC │ ledger sync
 evidence: append-only, hash-chained, tier-stamped, bound before status
```

Invariants (violating any = bug, tested as counter fixtures):

- **INV-1** No silent semantic loss. Every transform: exact / bridged
  (shims listed) / refused (constructs listed). No fourth state.
- **INV-2** No uninspectable IR. DSL view ≡ JSON view, hash-equal,
  expansion provenance on every node, expansion reversible.
- **INV-3** No ambient authority. Effects declared, capabilities in
  `ctx`, attenuable/revocable/logged. Exposure derived, not assumed.
- **INV-4** No dead parameters. Declared-but-unobservable = error.
- **INV-5** No status without evidence. Claim tier + evidence hash
  bound before anything reads "done". Mock stamped, never live.
- **INV-6** Stitch before transform, interpret before compile,
  refuse before approximate.
- **INV-7** One canonical store per data kind. Postgres data, files
  wiki, ledger events. Projections are generated, never hand-edited
  (detected by hash if they are).
- **INV-8** Human/agent parity. Same actions, guards, log via GUI,
  CLI, MCP, headless snapshot.
- **INV-9** Presets are data. Kernel knows IR + preset schema +
  mapping engine + seams + evidence. Languages/surfaces/renderers are
  presets/adapters, pinned, conformance-graded P0–P3.
- **INV-10** Eject always possible. `fw eject` emits readable source
  + schema + migrations; framework is a ratchet, not a roach motel.

## 3. IR layers (exact)

### 3.1 L0 — syntax
Per-language CST (tree-sitter/Oxc/syn), spans, trivia, comments
attached. Purpose: round-trip formatting, rename identity, LSP
evidence. L0 never crosses a seam.

### 3.2 L1 — semantic (the core)
Definitions only, files are containers:

```jsonc
{ "def": "snippet.create", "kind": "action",       // entity|state|action|query|view|primitive|adapter|job|event
  "params": [{"name":"title","type":"string","constraints":{"len":[1,200]}}],
  "returns": "Result<Id<Snippet>, ValidationError>",
  "effects": ["db.write:snippets","log"],
  "guard": "auth.required",
  "body": { /* T0 core calculus tree, or {"native":"rust","ref":"…"} */ },
  "contracts": {"requires":"title.trim().len>0","ensures":"result.is_ok ⇒ exists(snippet)"},
  "tests": [ /* definition-site, §6 V1 */ ],
  "origin": {"preset":"fw/crud@1.4.0","layer":2,"span":"app.forge:12:3"},
  "tier": {"rust":"T0","python":"T0","wasm":"T0"} }
```

T0 core calculus: records, tagged unions, optionals, lists/maps,
pattern match, structured control flow, closures over immutable
captures, typed errors (no exceptions), explicit async (structured
concurrency, cancellation token in ctx), decimal/datetime with
declared semantics. Anything outside = T1 shim or T2 native body.
Native bodies are first-class L1 citizens with signature/effects/
contracts — stitching is not a fallback, it is the design center.

### 3.3 L2 — effect/capability/guard
Effect rows compose across calls and seams (minus attenuation).
Exposure legality computed: surface × effects × guard → allowed /
redacted / refused, with reason. Dashboard D4 expose-all precedent
vs framework explicit-exposure remains open decision (§11.2), not
silently resolved.

### 3.4 L3 — target IRs
Per-backend, disposable, never stored as truth: Rune tree, DOM tree,
ratatui tree, SQL DDL, OpenAPI, MCP tool schemas, Quint module,
emitted source ASTs. Regenerated deterministically; hash-checked.

## 4. DSL spec sketch

Forge DSL is *one* authoring syntax (TSX DSL and Rust fns remain
equal citizens). Grammar is a preset (`fw/forge-dsl`, extends nothing,
semantics = T0 core). Sketch, normative intent not final syntax:

```forge
entity Snippet {
  title: string @primary @len(1..200)
  lang: enum(Rust, Python, Bash)
  code: text @multiline
  created: datetime @default(now) @index
  invariant title.trim() != ""
}

store snippets: Store<Snippet> @postgres   // mode-resolved §7, not SQLite

action create(title: string, lang: Lang, code: text)
  -> Result<Id<Snippet>, ValidationError>
  ! { db.write:snippets, log }
  requires title.trim().len > 0
  ensures  result.is_ok => snippets.exists(result.id)
{
  snippets.insert(Snippet { title, lang, code, created: now() })
}

query search(q: string) -> list<Snippet> ! { db.read:snippets } {
  snippets.where(s => s.title.contains(q) || s.code.contains(q))
         .order_by(created desc).limit(50)
}

view Vault {
  state selected: Id<Snippet>?
  layout split(30%, 70%) {
    list(search(query)) { row(title, lang.badge) on_select: selected = id }
    form(selected) { field(title) field(code, editor) }
  }
  keymap { "j/k": move, "cmd+k": palette, "e": edit(selected) }
}

app SnippetVault = CrudApp<Snippet> {
  // every line here overrides a named preset parameter, provenance shown
  layout.ratio = [35%, 65%]
  storage.mode = postgres          // full|embedded|brainless resolved at build
  expose = [gui, tui, cli, mcp]    // api deliberately off
}
```

Rules that make it not-a-toy:

- `@annotations` are schema, not comments: they generate validation,
  DB constraints, form fields, CLI flags, MCP schema — once.
- `! { effects }` mandatory on action/query; inference checks, never
  invents. Pure = `! {}` and enforced.
- Views are semantic (list/form/split), never renderer widgets.
  Degradation per surface declared in adapter, reported in loss report.
- `app = Preset<…> { overrides }`: overrides address parameter paths;
  unknown path = compile error; dead override = INV-4 error.
- Foreign definitions inline with seam contract, not magic blocks:

```forge
foreign action summarize(code: text) -> text
  via sidecar("python", preset: fw/python@pin)
  ! { ai:local } timeout 30s cancel cooperative
  // body lives in summarize.py; signature/effects/contracts live here
```

- Tests at definition, same file:

```forge
test create { expect create("", Rust, "x").is_err(ValidationError) }
property search_never_panics { forall q: string => search(q).len <= 50 }
```

## 5. Presets and adapters

### 5.1 Language presets (unchanged from §7A, now load-bearing)
Preset = versioned data package: identity+LSP, grammar, node_map
(what→what, tier, refuse entries), mandatory semantics section
(overflow/division/truthiness/null/string/async/memory — undeclared
= invalid), type map, effect inference map, idiom templates, seams,
conformance corpus. A→B = A→L1 + L1→B tables; 2N not N². Declarative
first; procedural parts in sandboxed WASM hooks. P0 declared →
P1 mapped → P2 semantic → P3 proven; planner permissions per level.
LSP bootstrap harvests proposals with provenance, never auto-trusted;
reverse direction generates LSP server for custom languages.
Custom/non-existing languages: dialect / new-syntax-known-semantics /
new-semantics entry levels; first-class from minute one.

### 5.2 App presets [new, from Gemini, fixed]
`CrudApp<T>`, `Dashboard`, `TradingTerminal`, `MediaLibrary` are
parameterized definitions expanding to entity+store+actions+views+
keymap+exposure, with a **parameter manifest**:

```jsonc
{ "preset":"fw/crud-app@1.4.0",
  "params": {
    "layout.ratio": {"type":"[percent,percent]","default":[30,70],"observable":"view"},
    "storage.mode": {"type":"enum(postgres,embedded,brainless)","default":"postgres"},
    "keymap.profile": {"type":"enum(vim,emacs,arrows)","default":"vim"},
    "expose": {"type":"set(surface)","default":["gui","tui","cli","api","mcp"]} },
  "expands_to": ["entity","store","action.create|update|delete","query.list|search","view.*"],
  "invariants": ["selected ∈ list ∨ selected = null"] }
```

`fw explain app` prints effective parameters + provenance + dead
check. Expansion diff reviewable pre-accept. Preset upgrade = gated
diff + conformance re-run + loss-report re-diff + rollback pointer.

### 5.3 Surface adapters
Adapter declares: capabilities, view-node lowering table, degradation
rules, input model (keyboard/mouse/touch/agent), snapshot format.
Rune/DOM/ratatui/clap/axum+rmcp/Postgres/workers are adapters like
any other; none is privileged in L1. Adapter conformance = same
definition-site tests + render snapshots + parity harness (§6 V2).

### 5.4 Keymaps, themes, icons [new]
Keymap/theme/icon-pack are preset layers with conflict detection
(two bindings same chord = error naming both, no silent last-wins —
same rule as preset mixins). Tailwind-subset styling → style tokens
→ per-renderer; parametrized theming; OLED grayscale default per
Patrik's standard, accent parameter, no purple default. Every UI
element mentioned becomes adjustable (standing rule) — enforced by
parameter manifest + INV-4, not by reviewer vigilance.


## 6. Verification tiers (replaces "compiles to Quint, proves identical")

| Tier | Mechanism | Proves | Cost | Default |
|---|---|---|---|---|
| **V0** | Types + effects + guards + loss reports + preset conformance | Well-formed, authority-bounded, loss declared | compile-time | always |
| **V1** | Definition-site examples, properties, contracts (runtime dev / sampled CI) | Behavior on generated + authored cases | seconds | always |
| **V2** | **Differential trace conformance**: schema-generated + recorded traces replayed against interpreter (reference), each backend, each seam, original legacy code | Implementations agree observably | CI minutes | always for transforms |
| **V3** | Quint/TLA+ bounded model check of *declared abstractions* | Invariants over finite abstraction | opt-in, minutes–hours | per-entity/action opt-in |
| **V4** | Proof hooks (SMT/refinement) for core definitions | Contract for all inputs in scope | expensive | rare, named defs |

Rules:

- Claim display = tier reached, e.g. `create: V2 (trace 10k, backends
  rust/py/wasm agree)`, never bare ✓. `unverified` is a visible state.
- **V2 is the translation guarantee.** `forge translate app.py --to
  rust`: lift (T0/T1/T2 per def) → generate traces from schema +
  definition tests + recorded production traces → run original vs
  emitted → divergence = failing fixture with minimal counterexample,
  transform refused until resolved or tier downgraded with loss note.
  This is achievable, falsifiable, and stronger than a Quint model of
  an abstraction nobody validated.
- **V3 honesty contract:** abstraction must be declared in DSL
  (`abstract Snippet.title as enum(A,B,Other) bound list<=3`), Quint
  module is L3 generated + inspectable, counterexample traces replay
  against real engine (V2 harness) — model bug vs code bug decided by
  replay, not argument. Unbounded/unabstracted entity = V3 refused.
- Counter fixtures per preset/transform: invalid programs that must
  be refused; refusal quality tested like correctness.
- Fuzz seam encodings, canonical serialization, planner determinism
  (same inputs → same plan bytes, Win/Linux).
- UI: snapshots + a11y tree are evidence; acceptance = Patrik's live
  view. Headless agent snapshot from same tree (parity, INV-8).

Worked example — invariant `selected ∈ list ∨ null`: V0 types it,
V1 property test drives random select/delete sequences, V2 traces
agree GUI/TUI/CLI, V3 optional Quint with `list<=3, ids∈{a,b,c}`
explores all interleavings incl. concurrent delete-while-selected —
the one place model checking earns its keep: concurrency/protocol
invariants (factory job queue, ledger append, seam cancellation),
not CRUD field validation.

## 7. Execution modes and data (fixes SQLite/CRDT/multicall)

### 7.1 One binary, many invocations [keep Gemini, specify]
```
./vault                 GUI (Rune or DOM per build)
./vault tui             ratatui
./vault serve           API + MCP + workers + webhooks
./vault <action> …      CLI from schema, --json, stable exit codes
./vault verify          V0–V2 (+V3 opt-in), tier report
./vault explain|ir|graph|eject   inspectability surfaces
```
Mode orthogonal: `--mode full|embedded|brainless|hybrid` or build-time
profile. Full = Postgres server; embedded = PGlite in-process;
brainless = RPC/WebSocket/SSH client, no DB; hybrid = embedded +
ledger sync to server.

### 7.2 Data and sync
- Schema → Postgres DDL + migrations generated, reviewed as diffs,
  never hand-edited (hash-detected). PGlite runs same DDL subset;
  divergence Postgres↔PGlite is a conformance fixture, not a hope.
- Sync = append-only event ledger (hash-chained, supersede-not-
  overwrite), outbox/inbox tables, idempotent apply, conflict =
  competing claims surfaced for resolution. No silent merge.
- Per-field commutative types opt-in in schema (`counter`, `lww`)
  where semantics truly allow; everything else ledger-ordered.
- SQLite: export target + disposable cache only, labelled in UI/CLI
  as non-canonical. Brainless client caches are projections (INV-7).

### 7.3 Brainless protocol (the part Gemini skipped)
Versioned wire protocol, capability negotiation on connect, schema
hash handshake (mismatch = explicit upgrade/refuse, never silent
drift), auth via guard identity, offline outbox with declared
conflict policy per action, cancellation propagation, backpressure.
SSH transport = same protocol over stdio; no separate code path.

## 8. Adapters: lift / lower, seams

Lift pipeline: L0 parse → preset node_map → L1 candidate → tier
assignment per definition → effect inference vs declaration →
definition tests extracted or generated-from-traces → loss report.
Unmapped construct = refusal + preset-gap report (backlog generated
from use). LSP evidence: symbol identity (rename/refs), diagnostics
before/after (emitted must be clean or listed), semantic-token diff,
formatter canonicalization.

Lower pipeline: L1 → planner (path search over preset conformance +
mapping loss + seam costs) → L3 → emitted source (idiomatic templates,
naming/error/iteration idioms per preset) or native binary or WASM.
Eject = lower + schema/migrations + README of decisions; ejected code
must build without FORGE (tested in CI, INV-10).

Seam kinds, chosen per boundary, declared, costed in plan:
C ABI (in-process, unsafe audited), WASM component (sandboxed,
capability-scoped), sidecar IPC (typed MessagePack/Arrow + contract),
service RPC (brainless protocol), container (Docker/Podman, factory
decided). Every seam contract: types, ownership (copy/handle/borrow),
errors (typed, mapped), async/cancellation, capability attenuation,
timeout, observability (trace id crosses). Debugging: cross-language
stack traces stitched by definition id; `fw graph` shows every seam;
no hidden network hops (INV-3/6).

Worked translation: Python `summarize()` using `eval` + requests →
lift: `eval` T2 refused for transform, offered as sidecar seam with
`! {net:api.example, ai:local}` declared; pure parsing helpers T0 →
Rust emission V2-verified; result is a stitched system with one honest
seam, not a fake full translation. That refusal *is* the feature.

## 9. Novel mechanisms (beyond Gemini and beyond our prior doc)

1. **Loss-report algebra.** Loss reports compose: transform A→B→C
   report = composition with tier lattice (exact< bridged< refused),
   shim sets union, refusal reasons preserved. Planner optimizes
   lexicographically: refusal count, tier, shim cost, seam count.
   Makes "best path" a computation, not a vibe.
2. **Expansion provenance + reversible presets.** Every generated node
   knows preset/layer/parameter that made it; `fw expand --undo
   <layer>` and per-parameter blame. Preset upgrades show semantic
   diff (definitions changed), not text diff.
3. **Trace corpus as asset.** Recorded production traces (redacted,
   schema-typed) accumulate into V2 corpus; every bug becomes a trace
   fixture automatically. Verification improves with use — factory
   ledger already produces the raw material.
4. **Dead-parameter + dead-surface detector.** INV-4 generalized:
   parameters, keybindings, exposure entries, preset options that
   cannot affect any observable output are compile errors. Kills
   Patrik's recurring dead-setting bug class structurally.
5. **Abstraction-declared model checking.** V3 only over DSL-declared
   finite abstractions with replayable counterexamples (§6). Quint
   where it wins (protocols/concurrency), nowhere it lies.
6. **Preset gap backlog.** Refusals aggregate into ranked preset
   improvements (construct × frequency × tier unlock). Language
   support grows from real code demand, corpus-gated.
7. **Schema-hash handshake everywhere.** Client/server/seam/preset
   version skew detected by hash, resolved explicitly. No silent
   drift in brainless mode, plugins, or generated clients.
8. **Eject test in CI.** Every release ejects the reference app and
   builds it without FORGE. Lock-in measured, kept at zero.

## 10. Roadmap and spikes (kill criteria, falsifiable)

Phase order unchanged: app/Dockflow first; FORGE design + spikes only
until Patrik reopens framework build. Nothing enters core until its
spike passes.

| Spike | Question | Kill criterion |
|---|---|---|
| F1 DSL round-trip | Forge DSL ⇄ L1 JSON hash-equal, expansion provenance complete | provenance loss or non-determinism Win/Linux |
| F2 CrudApp preset | 7-line app → GUI/TUI/CLI/MCP, parameter manifest complete, dead-param detector catches planted dead knob | any silent default or dead parameter undetected |
| F3 V2 differential | Python T0 fn → Rust emission, 10k traces agree; planted divergence caught with minimal counterexample | divergence missed or counterexample unusable |
| F4 V3 Quint scoped | factory queue protocol abstraction model-checked, counterexample replays on engine | abstraction cost > value, or replay inconclusive |
| F5 Brainless | TUI client over SSH, schema-hash mismatch refused, offline outbox syncs via ledger | silent drift or lost action |
| F6 Embedded Postgres | same DDL on Postgres + PGlite, migration diff reviewable | semantic divergence unfixtured |
| F7 Lift honesty | legacy module lift: T0/T1/T2 split + loss report + seam offer, no silent drop | any construct silently approximated |
| F8 Eject | reference app ejected, builds+runs without FORGE | eject needs hand fixes |
| S6/S8/S9 (prior) | Rune pin reality; LSP preset bootstrap ≥50% effort saved; toy custom language in one sitting, no kernel change | as previously defined |

Phases after spikes: kernel (L1/L2, presets, interpreter, surfaces)
→ stitching (seams, Python/TS) → transforms (emission, migration,
eject) → self-hosting (FORGE + factory build themselves; seed =
factory builds itself, decided). Breadth registry-gated by corpus.

## 11. Open decisions (taps for Patrik)

1. Name: FORGE vs prior placeholder `fw` vs other; CLI name follows.
2. Exposure default: explicit per-surface (rec) vs expose-all
   (dashboard D4 precedent) vs dev-open/release-explicit.
3. Forge DSL as third authoring syntax alongside TSX+Rust (rec: yes,
   preset-defined) vs DSL-only vs no new syntax.
4. V3 Quint in scope for factory protocol invariants (rec: yes,
   scoped) vs defer entirely.
5. Brainless transport default: WebSocket vs SSH-stdio vs both (rec).
6. Embedded mode: PGlite (rec, decided stack) vs SQLite-embedded
   with Postgres server (divergence cost named §7.2).
7. Second language pair: Python (rec) vs full TS vs Go.
8. `.df` syntax: TOML-based vs DF-JSON; one grammar everywhere.
9. Community presets/adapters from day one vs core-only till Phase 3.
10. App preset catalogue priority: CrudApp vs Dashboard vs
    MediaLibrary first (Dockflow patterns harvested either way).

## 12. Summary

FORGE improved = Gemini's declare-once shape + our honesty machinery:
presets as data (languages, apps, keymaps, themes), L0/L1/L2 IR with
provenance, T0/T1/T2 transforms with loss-report algebra, V0–V4
verification with differential traces as workhorse and Quint scoped
to declared abstractions, Postgres/PGlite/brainless modes with ledger
sync, seams with contracts, multicall binary, eject-tested.
Impressive version and true version are the same document.

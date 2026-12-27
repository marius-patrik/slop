# Framework + universal transpiler — design (2026-12-27)

Status: **design only. Nothing built, nothing authorized to build.**
Order stands (Patrik, 2026-12-27): dashboard/app first, media side ASAP,
framework/harness/model later, not dead. This doc designs the later phase so
app work does not paint it into a corner.
Patrik's expansion (2026-12-27 21:03): not only TSX components + Rust
functions — stitching together and transforming **any language to anything**.
Patrik, 2026-12-27 21:32: general support incl. non-existing languages,
built around **presets mapping what to change to what**, bootstrap from
LSPs. See §7A — a language is data (a preset), not toolchain code.

Sources: `briefing-notes.md`, `design-sdk-tooling.md`, `design-stdlib.md`,
`tsx-dsl-grammar-spec-2026-12-27-1146.md`,
`ir-evidence-schema-spec-2026-12-27-1446.md`,
`df-spec-draft-2026-12-27-1446.md`,
`counter-fixture-corpus-spec-2026-12-27-1146.md`,
`rune-fact-checklist-2026-12-27-1446.md`, `decision-log-2026-12-27.md`,
`darkfactory-factory-design-2026-12-27.md`.

Decided already, not re-litigated: TSX = declarative DSL subset, logic in
functions; `.df` is framework-phase config, blocks = component parameters;
one package projects to GUI/CLI/API/DB/MCP/TUI; tests at definition site;
truthful state, evidence before status, fail closed; Rune pre-release,
pinned, isolated behind own IR; Tailwind syntax, parametrized theming;
composable apps (`.AppName/` code, `plugins/`, `.data/` runtime data);
factory: Docker/Podman containers, local models, reuse GitHub identity,
factory UI inside dashboard, caps default-adjustable, seed = factory builds
itself, surfaces GUI/CLI/TUI/MCP/API/DB/workers/webhooks.

Everything else below is proposal. Open decisions collected in §17 as taps.

---

## 1. Vision, and the honest version of "any language to anything"

### 1.1 Vision

One framework where a **package** is a set of typed definitions —
components, functions, schemas, state stores, workflows — written in
whatever language fits each definition, and the toolchain:

1. **Stitches** definitions across languages into one running system
   (call graph crosses language boundaries transparently, with declared
   ABI, ownership, error, and effect contracts at every seam).
2. **Transforms** definitions between languages and surfaces
   (TSX→Rune GUI, Rust fn→CLI/API/MCP, Python fn→WASM, schema→DB table,
   PRD→app) through shared intermediate representations, never
   language-to-language spaghetti converters.
3. **Projects** one package to every surface: native GUI, web GUI, TUI,
   CLI, HTTP API, DB server, MCP server, workers, webhooks.
4. **Proves** what it did: every transform emits evidence; semantic loss
   is declared, never silent.

TSX components + Rust functions are the **first instance**, not the
boundary. They are simply the first frontend pair and the reference
backend. The architecture must not know TSX or Rust exist outside their
adapters — same rule already applied to Rune.

### 1.2 The honest constraint

"Any language to anything" taken literally is impossible, and pretending
otherwise is how transpilers become liars:

- Languages differ in semantics that have no target equivalent: dynamic
  `eval`, reflection over locals, pointer arithmetic, GC finalizers,
  green threads, macro systems, prototype mutation, undefined behavior.
- A transform that silently drops or approximates those is a false-green
  generator — exactly what this system exists to prevent.

So the design splits every language feature into three tiers, and the
tier is **machine-checked per definition**, not vibes:

| Tier | Meaning | Example |
|---|---|---|
| **T0 portable core** | Semantics defined by our IR; transforms are exact | typed pure functions, records/unions, pattern match, structured control flow, declarative components |
| **T1 bridged** | Semantics preserved by a runtime shim/FFI boundary; cost + constraints declared | GC objects crossing to Rust via handle table, async across runtimes, exceptions→typed errors |
| **T2 native-only** | No honest transform; definition stays in its language, others call it across a seam | `eval`, unsafe pointer code, reflection-heavy frameworks, UI-toolkit-specific widgets |

Rules:

- A definition declares (or the frontend infers and the author confirms)
  its tier per target. Transforming T2→anything is a compile error naming
  the construct, with the seam alternative suggested. Fail closed.
- Every transform result carries a **loss report**: exact / bridged
  (shims listed) / refused (constructs listed). No fourth state.
- "Anything" means: any *surface* (GUI/TUI/CLI/API/MCP/DB/worker) and
  any *registered backend language/runtime* for T0, bridged for T1,
  seamed for T2. That is the strongest true version of the ask.

### 1.3 Non-goals

- Not a general-purpose "convert my whole legacy codebase" tool. Legacy
  code enters as T2 seams first; migration is per-definition, gated.
- Not a new programming language *in the kernel*. Authoring languages are
  existing ones plus preset-defined custom languages (§7A.2); IR is not
  hand-written except as escape hatch/debugging.
- Not runtime magic: no transparent distributed objects, no implicit
  serialization of closures, no hidden network hops. Every seam is in the
  graph, inspectable (`fw graph`, `fw explain`).
- Not framework-first: app/dashboard ships first; framework extracts from
  proven app patterns, then app re-platforms onto it (self-hosting seed).

---

## 2. Architecture overview

```
 authoring languages                toolchain (Rust, one binary `fw`)
 ┌────────────┐  frontend   ┌──────────────────────────────────────┐
 │ TSX DSL    │────────────▶│ L0 syntax IR (per-language CST/AST)  │
 │ Rust       │────────────▶│        │ lower                       │
 │ Python     │────────────▶│ L1 semantic IR (typed definitions)   │
 │ TS/JS, Go, │────────────▶│        │ analyze                     │
 │ C/C++, SQL,│             │ L2 effect/capability IR              │
 │ .df, PRD   │────────────▶│        │ plan                        │
 └────────────┘             │ transform planner + loss reports     │
                            └───────┬──────────────┬───────────────┘
                                    │ backends     │ stitcher
              ┌─────────────────────┼──────────────┼─────────────────┐
              ▼                     ▼              ▼                 ▼
        Rune GUI / web        ratatui TUI    CLI/API/MCP/DB    native/WASM
        (adapter)             (adapter)      (generated)       modules +
                                                                seam runtime
```

- **Frontends** parse a language into L0, lower to L1. A frontend is a
  plugin with a declared capability matrix (§5).
- **L1 semantic IR** is the single source of truth: definitions, types,
  components, stores, workflows. Renderer-free, language-free,
  deterministic bytes (per `ir-evidence-schema-spec`).
- **L2 effect IR** annotates every definition with effects/capabilities
  (§8). Exposure, sandboxing, and projection legality are decided here.
- **Transform planner** chooses paths frontend→IR→backend (or
  IR→IR rewrites), computes tier + loss report, refuses what it cannot
  do honestly.
- **Stitcher** links definitions that stay in different runtimes:
  generates seam code (FFI/WASM/IPC) from L1 signatures, owns the
  boundary contracts (§6).
- **Backends** emit target code/artifacts. Generated code is inspectable,
  deterministic, never hand-edited; hand-edit detected by hash.
- **Evidence** (§13) binds every claim — transform exactness, test pass,
  projection parity — to records. Status never moves on prose.

Two execution paths, one IR (decided): dev **interprets** L1 (hot reload,
runtime plugins, agent driving); release **compiles** L1 + functions to
native. Interpreter/codegen semantic divergence = CI failure, checked by
running the same definition-site tests through both paths.

---

## 3. IR layers

### 3.1 L0 — syntax IR (per language)

- Lossless concrete syntax tree: tokens, trivia, spans, comments.
  Purpose: diagnostics with exact spans, formatting, codemods,
  round-trip edits (agent rewrites a definition without reformatting the
  file), and frontend debugging.
- L0 is **not** shared across languages. Each frontend owns its L0
  schema; the toolchain only requires: node kinds enumerated, spans on
  every node, deterministic serialization, unknown construct = error.
- Parsers are reused, never rewritten: Oxc (TSX/TS/JS), `syn` (Rust),
  tree-sitter grammars where a real parser is unavailable, language's
  own compiler frontend where embeddable (e.g. Python `ast` via a
  sidecar, Go `go/parser`). Parser choice is per-frontend, recorded in
  the registry with version pins.

### 3.2 L1 — semantic IR (the core)

Typed, language-free definitions. Families (extending the existing
component/prd/function/schema envelope):

| Family | Contents |
|---|---|
| `component` | params (schema), layout/style-token tree, bindings, semantic roles, handler refs |
| `function` | kind (pure/query/action/stream/job/guard/migrate/event), signature (schema types), body in core calculus **or** native-body reference (T2/seam), contract (requires/ensures/examples) |
| `schema` | named types, constraints, version, migrations |
| `store` | state schema, persistence tier, transactions, invalidation, undo policy |
| `workflow` | steps, gates, fan-out, compensation (factory/harness) |
| `plugin` / `package` | manifest: definitions, dependencies, capabilities requested, exposure |
| `prd` | requirements nodes/edges, invariants (factory input) |

Core calculus for function bodies (T0): let-bindings, records, tagged
unions, pattern matching, lists/maps, arithmetic with defined overflow
semantics, string/text ops, option/result, recursion with termination
annotation, calls to other definitions, capability calls via `ctx`.
Deliberately small: anything richer is T1 (shim) or T2 (native body).
Small core = transforms stay exact and auditable.

Envelope rules carry over from the IR spec: `schema_version`, stable
definition IDs (package-qualified, never paths), canonical serialization
(sorted keys, LF, no timestamps/host data), `ir_hash` over semantic
content excluding source location, fail closed on unknown kinds,
versioned migrations with aliases.

### 3.3 L2 — effect/capability IR

Every definition annotated with an effect row (§8): reads/writes which
stores, network, fs, clock, random, AI, secrets, process spawn, UI.
L2 is derived (frontend inference + declared attributes, checked against
each other — mismatch is an error, not a warning) and is what makes
projection legal/illegal: a `pure` function can project anywhere; an
action touching `secrets` cannot project to MCP without a guard.

### 3.4 L3 — target IRs (per backend, disposable)

Rune builder tree, ratatui widget tree, SQL DDL, OpenAPI/MCP schemas,
WASM component model types, C ABI headers. L3 is generated, inspectable,
never a source of truth. If L3 and L1 disagree, L1 wins and the backend
has a bug — parity tests (§13) exist to catch exactly that.

### 3.5 Why layers, not one IR

One mega-IR either leaks language semantics (becomes "TypeScript with
extra steps") or leaks renderer semantics (becomes Rune-shaped). Layers
keep each concern replaceable: swap parser, swap renderer, swap runtime,
without touching definitions. Cost is more schemas to version; accepted,
mitigated by generating layer schemas from one registry (§5.3).

---

## 4. Component/function model — TSX + Rust as first instance

The model is language-agnostic; TSX/Rust is its first spelling.

### 4.1 Definitions, not files

Unit of everything: a **definition** with stable ID, schema signature,
contract, effects, tests at the definition site. One definition per file
is the convention (component name = file name; one Rust function per
file), because it makes ownership, diffs, and agent edits trivial — but
the IR does not care about files. A Python module with three functions is
three definitions; a Rust file with a helper is one definition + private
helpers (not addressable, not projectable).

### 4.2 Components (authored in TSX DSL first)

- Declarative tree as pure function of params + bound state + query
  results. No effects, no ambient authority in component code.
- Params are schema types; `.df` block schema is generated from params
  (decided). Every UI element Patrik mentions becomes a parameter —
  framework-level rule: a hardcoded visual value in stdlib is a bug.
- Layout/style via semantic tokens + Tailwind-subset syntax; theming is
  parametrized (profile/theme axes), tokens resolved per renderer.
- One responsive component tree, mobile-first, reflowing up — no separate
  mobile/desktop components (standing app standard, framework inherits).
- Canvas/GPU/media components are quarantined escape hatches: must
  declare input events, accessibility summary, TUI/CLI fallback, and
  agent-readable state snapshot, or they do not compile.

Other component frontends later (same L1 `component` family): e.g.
Rust macro components, Python declarative UI, Svelte/Vue subset
importers. They compete on ergonomics; IR identical.

### 4.3 Functions (authored in Rust first)

Kinds from `design-stdlib.md` §2, unchanged, now language-agnostic:
`pure` (compute), `query` (read), `action` (write, transactional,
idempotency key), `stream`, `job` (long-running, progress, cancel),
`guard` (policy), `migrate`, `event` handler. Context injected
(`ctx.db/user/capabilities/clock/log/secrets`), never global; `pure`
gets no ctx, enforced by signature. Errors are typed schema enums,
rendered identically on every surface.

A function body is one of:

- **Core body** (T0): written in / lowered to the L1 core calculus.
  Portable to every backend.
- **Native body** (T2): stays in its language/runtime; L1 holds
  signature + contract + seam description. Others call across the seam.
- **Bridged body** (T1): native body + declared shims (e.g. exception
  mapping, GC handle management) making it callable as if core.

Rust functions start mostly native/bridged (real Rust, real crates) with
`#[pure]` core-eligible subset growing over time. That is honest: Rust
is the performance/systems language here, not a transpilation target we
pretend is portable.

### 4.4 State

Declared stores (schema, persistence tier ephemeral/session/durable,
transactional updates, versioned), component-local ephemeral state for UI
trivia only, framework-owned query cache with declared invalidation,
derived values via `pure` functions only. Agent parity: store snapshot +
action list = what an agent sees and drives headlessly. Undo/redo from
the action log where declared.

### 4.5 Packages and plugins

Package = definitions + manifest (`.df`): dependencies (pinned, hashed),
capabilities requested, exposure defaults, parameters. App = composition
of plugins; composable apps nest (`.AppName/` precompiled, `plugins/`,
`.data/` runtime — code/data separation hard boundary). Plugin install =
source + precompiled + manifest + hashes; runtime loading in dev,
compiled-in for release, same IR both ways.

---

## 5. Language frontends/backends registry

### 5.1 Registry entry (one per language/runtime/surface)

```jsonc
{
  "id": "rust",                    // stable, namespaced: fw/rust, community/python
  "kind": "frontend" | "backend" | "runtime" | "surface",
  "version": "…",                  // registry entry version, semver
  "toolchain_pin": { "name": "rustc", "version": "…", "hash": "…" },
  "capabilities": {
    "parse": true, "lower_core": "partial",     // none|partial|full
    "emit": true, "emit_idiomatic": "partial",
    "seam": ["c-abi", "wasm-component", "ipc"],
    "effects_inference": "declared+checked",
    "tests_at_definition": true
  },
  "tier_matrix": { /* construct -> T0|T1|T2, machine-readable */ },
  "loss_kinds": [ /* enumerated loss report vocabulary */ ]
}
```

Rules:

- **Capability matrix is data, tested.** Each registry entry ships a
  conformance corpus (valid/invalid fixture pairs per construct, counter
  fixtures per `counter-fixture-corpus-spec`). A claimed capability
  without passing fixtures does not exist; registry CI enforces.
- **Pins everywhere.** Parser/compiler/runtime versions + hashes in
  `fw.lock`. Upgrading a frontend is a gated diff: corpus re-run, loss
  reports re-diffed, rollback pointer kept.
- **Community frontends** are plugins with the same contract; core team
  owns TSX, Rust, `.df`, PRD, SQL-schema first. Python/TS-full/Go/C are
  the obvious next ring (§15), ordered by Patrik's actual codebases
  (frozen repos are the corpus: what languages are actually in there
  decides priority, not fashion).

### 5.2 Frontend contract

Parse → L0 (lossless, spans) → validate against DSL/subset rules where
applicable → lower to L1 + infer effects → emit diagnostics (span,
construct name, tier, escape suggestion). Unsupported construct = error,
never silent lowering. Frontend must also provide: formatter (canonical),
definition-site test extraction, doc extraction, and incremental
reparse (§12).

### 5.3 Backend contract

L1+L2 → L3 → artifacts + evidence. Backend declares: which definition
kinds it consumes, tier requirements, determinism guarantees, parity
test hooks. Generated code carries a header (generator, IR hash, do-not-
edit) and is byte-deterministic for identical IR + pins.

### 5.4 Surface registry

Surfaces are backends with a UX contract: GUI (Rune adapter; web via
WASM/DOM adapter), TUI (ratatui), CLI, HTTP API, MCP, DB server,
workers, webhooks, mobile companion later. Each surface declares how
every stdlib component/function kind degrades (e.g. DataTable→TUI
stacked rows; Canvas→"not available, here is data"). Degradation is
declared in the registry, rendered in dev mode visibly, never silent
overlap/omission.

---

## 6. Stitching model — seams between languages/runtimes

Stitching is the primary mechanism; transforming is the optimization.
Most real systems will stitch: Rust core, Python ML, TS UI logic, SQL,
C library, each staying home, called through generated seams.

### 6.1 Seam kinds (choose per boundary, declared in `.df`)

| Seam | When | Cost/limits |
|---|---|---|
| **In-process native (C ABI)** | Same process, native languages (Rust↔C/C++/Go-cgo) | Fast; unsafe boundary, ownership rules strict (§6.2) |
| **WASM component** | Sandboxed/portable modules, plugins, web | Component-model types; no raw pointers; near-native speed; capability imports explicit |
| **Sidecar process (IPC)** | GC runtimes (Python/Node/JVM), crash isolation, different lifecycles | Serialization cost; typed RPC generated from L1 signatures; supervised, restartable |
| **Service (HTTP/queue)** | Already-deployed systems, factory workers | Network semantics explicit: timeouts, retries, idempotency mandatory |
| **Container** | Factory execution, untrusted/heavy toolchains (decided: Docker/Podman) | Strongest isolation; slowest start; volume/secret policy declared |

Planner proposes seam kind from constraints (latency, trust, lifecycle,
platform); author can override in `.df`; choice + rationale recorded in
build graph and `fw explain`. No seam is implicit: the call graph shows
every boundary with its kind.

### 6.2 Boundary contracts (generated, checked)

Every seam crossing carries, generated from L1 signature + effects:

- **Types**: schema types only across seams. No language-native types
  leak (no Rust `Vec` in a Python signature; it's `list<T>` with encoding
  declared: copy / shared-memory / handle).
- **Ownership**: who allocates/frees, handle tables for GC objects,
  reference counting or arena per call, leak detection in dev mode.
  Borrowed-across-seam without a handle = compile error.
- **Errors**: typed error enums mapped both ways; exceptions/panics
  caught at boundary, converted, never unwind across ABI. Unmapped error
  = seam bug, surfaced as such, not swallowed.
- **Async**: one async model in L1 (structured concurrency: tasks,
  cancellation, timeouts as data). Each runtime maps its native async
  (tokio, asyncio, promises) to it at the seam; cancellation propagates
  or the seam declares it cannot (loss report).
- **Effects/capabilities**: callee receives only declared capabilities
  (attenuated `ctx`); a Python function granted `fs.read:/data` cannot
  open sockets, enforced by sandbox (WASM imports / container policy /
  sidecar seccomp-or-equivalent where available), not by trust.
- **Versioning**: seam schema versioned; breaking change requires
  migration or major bump; mixed-version stitching during upgrade is a
  declared, tested state, not an accident.

### 6.3 Data across seams

- Small values: copy, canonical encoding (deterministic bytes, same
  canonicalization as IR).
- Large/binary: blob refs (content-addressed, in `.data/` or object
  store), never base64-in-JSON by default.
- Streams: typed channels with backpressure; `stream`/`job` kinds map
  to seam streaming, progress + cancel included.
- Shared mutable state across seams: **no**. State lives in stores;
  seams pass snapshots/commands. This is what keeps truthful state
  possible in a polyglot system.

### 6.4 Debugging stitched systems

One trace ID across seams; structured log unified; `fw trace` shows the
cross-language call tree with seam kinds, timings, payload hashes (not
payloads, secrets never logged). Dev mode: seam inspector — pause at
boundary, view typed values, replay call from log. If it cannot be
debugged as one system, stitching has failed regardless of benchmarks.

---

## 7. Transforms

### 7.1 Transform kinds

1. **Lowering**: frontend language → L1 (per §5.2).
2. **Emission**: L1 → backend language/surface (§5.3/5.4).
3. **IR rewrites**: optimization, desugaring, effect narrowing,
   component specialization per surface — each rewrite is a named,
   versioned pass with pre/post invariants and fixture corpus.
4. **Schema transforms**: schema→DB DDL+migrations, schema→form,
   schema→CLI flags, schema→MCP tool, schema→OpenAPI. One schema,
   generated views, drift impossible by construction.
5. **PRD transforms**: PRD→work graph→scaffold (factory; PRD→app is
   foundational, decided). PRD nodes trace to definitions; reconcile
   diffs declared vs actual.
6. **Migration transforms**: definition moved language A→B = lower A to
   L1, emit B, run definition-site tests in both, loss report attached,
   human/agent review gate. Migration is a workflow with evidence, not
   a button that rewrites a repo overnight.

### 7.2 Planner

Given source definitions + target (surface/language/runtime), planner
searches paths through registry capabilities, minimizing declared cost
(loss > seam count > runtime weight), and outputs a **plan**: steps,
tiers, shims, loss report, evidence required. Plan is inspectable before
execution (`fw plan --explain`), deterministic, and cached by IR hash.
Refusal is a first-class plan outcome with reasons + alternatives
("keep native, stitch via sidecar" is usually the right answer).

### 7.3 Idiomaticity

Emitted code should look hand-written in the target language (formatters
run, naming conventions per language, stdlib idioms) — because humans
and agents will read, review, and occasionally adopt it as source
(eject path: generated→owned, recorded, IR link severed explicitly).
Ugly-but-correct emission is acceptable for L3 artifacts nobody reads
(WASM, SQL); source emission (migration, eject) must pass idiomaticity
fixtures. Two emission modes, declared: `artifact` vs `source`.

### 7.4 What transforms must never do

- Silent semantic change (overflow, float, string encoding, timezone,
  null/undefined/None conflation, integer division, sort stability —
  the classic transpiler bug farm; each is a named conformance fixture).
- Drop tests/contracts/comments attached to definitions.
- Invent authority: emitted code gets exactly the capabilities L2
  declares, on every surface.
- Phone home: no telemetry, no network in transforms; toolchains pinned
  and vendored/cacheable offline.

---
---

## 7A. Preset system — any language, including ones that don't exist yet

Patrik, 2026-12-27 21:32: plan generally so it supports any language
including non-existing ones; build around **presets that map what to
change to what**; bootstrap from LSPs.

Consequence: a language is not code in the toolchain. A language is
**data** — a preset. Adding a language = authoring (or generating) a
preset + passing conformance, not forking the compiler. The kernel
knows only: L0/L1/L2 IR, the preset schema, the mapping engine, seams,
evidence. TSX, Rust, Python are presets like any other; first-party
presets just ship with deeper conformance corpora.

### 7A.1 Language preset schema

A preset is a versioned, hash-pinned package (`.df` + data files +
optional WASM hooks for the parts that are genuinely procedural):

```jsonc
{
  "id": "fw/python",              // namespaced; user: local/my-lang
  "version": "…", "preset_schema": 1,
  "extends": ["fw/c-family-ish"], // inheritance, §7A.4
  "identity": {
    "extensions": [".py"], "shebang": ["python3"],
    "lsp": { "command": "pyright-langserver", "pin": "…" }  // §7A.3
  },
  "syntax": {                     // L0: how text becomes tree
    "grammar": "tree-sitter:python@pin",   // or PEG/EBNF in-preset
    "node_map": {                 // THE mapping table: what -> what
      "function_definition": { "to": "L1.fn", "fields": {
        "name": "name", "parameters": "params", "body": "body" } },
      "if_statement":  { "to": "L1.if" },
      "call":          { "to": "L1.call" },
      "decorator":     { "to": "L1.annotation" },
      "lambda":        { "to": "L1.closure", "tier": "T1" },
      "exec_statement":{ "to": null, "tier": "T2",
                         "refuse": "dynamic exec; stitch as native" }
    },
    "unmapped_default": "refuse"  // never guess; §7A.5
  },
  "semantics": {                  // what constructs MEAN
    "evaluation": "strict", "truthiness": "python",
    "integer": { "overflow": "bigint", "division": "floor" },
    "string":  { "encoding": "unicode-scalar", "indexing": "codepoint" },
    "null":    { "name": "None", "distinct_from": ["false", "0", ""] },
    "errors":  { "model": "exceptions", "map_to": "L1.result" },
    "async":   { "model": "asyncio", "cancellation": "cooperative" },
    "memory":  { "model": "gc", "finalizers": "T2" }
  },
  "types": {                      // type mapping table
    "int": "i64|bigint(declared)", "str": "string", "bool": "bool",
    "list[T]": "list<T>", "dict[K,V]": "map<K,V>",
    "Optional[T]": "T?", "Any": { "tier": "T1", "via": "handle" }
  },
  "effects": {                    // construct/API -> effect inference
    "open(": "fs", "socket.": "net", "os.environ": "env.read",
    "unknown_call": "declared-only"   // unmapped effect = must declare
  },
  "idioms": {                     // emission: L1 -> this language, source mode
    "naming": "snake_case", "error_style": "exceptions",
    "iteration": "for-in", "null_check": "is None",
    "templates": { "L1.fn": "def {name}({params}):\n{body}" }
  },
  "seams": ["sidecar-ipc", "wasm-component"],
  "tier_matrix": { /* derived from node_map + semantics, checked */ },
  "conformance": "corpus/"        // §7A.5
}
```

Rules:

- **Mapping tables are the product.** Syntax node→L1, type→schema,
  API/construct→effect, L1→idiom template. Each mapping entry carries
  tier + loss note. A transform is: apply source preset mappings to
  L1, apply target preset mappings from L1. Language pair A→B needs no
  A→B code, ever — only A→L1 and L1→B tables. N languages = 2N tables,
  not N² converters.
- **Declarative first, hooks last.** Mappings are data the planner can
  inspect, diff, and explain (`fw explain` shows the exact mapping
  entries used). Genuinely procedural lowering (macro expansion, weird
  desugaring) goes in sandboxed WASM hooks with declared inputs/outputs
  — still preset-local, never kernel code.
- **Semantics section is mandatory.** Overflow, division, truthiness,
  string indexing, null, float, sort stability, timezone — the §7.4
  bug farm — must be declared per preset; undeclared = preset invalid.
  Transform between presets with differing semantics inserts explicit
  conversion nodes or refuses; never assumes sameness.
- **Presets are versioned + pinned** in `fw.lock` like toolchains.
  Preset upgrade = gated diff: conformance re-run, loss reports
  re-diffed across the workspace, rollback pointer kept.

### 7A.2 Custom / non-existing languages

Defining a new language = writing a preset. Three entry levels:

1. **Dialect**: extend an existing preset, override mapping entries
   (e.g. TSX DSL = `extends fw/typescript` + component node_map +
   subset refusals). Cheapest; how most "new languages" should start.
2. **New syntax, known semantics**: supply grammar (tree-sitter/PEG/
   EBNF in-preset) + node_map + type/effect tables, inherit semantics
   from a base preset. Immediately gets: L1 lowering, all backends,
   all surfaces, seams, tests-at-definition, LSP server generated
   from preset (§7A.3 reverse direction).
3. **New semantics**: declare semantics section from scratch; anything
   not expressible in L1 is T1 (shim) or T2 (native-only, stitch).
   New semantic primitives can be proposed as IR extensions — gated,
   versioned, with conformance — but a preset must work (at T1/T2)
   before any IR extension is granted. No language waits on kernel.

A custom language is a first-class citizen from minute one: same
planner, same loss reports, same evidence. Its conformance level
(§7A.5) is displayed, not hidden — a weekend preset says so.

### 7A.3 LSP bootstrap

Existing languages already ship a machine-readable brain: their LSP
server. Bootstrap a preset from it instead of hand-writing tables:

**Harvest (preset generation, offline, reviewed):**
- `initialize` capabilities → preset capability matrix draft
  (rename, references, semantic tokens, diagnostics, formatting,
  code actions, inlay hints…).
- Semantic tokens legend + document symbols → node_map candidates:
  token types/modifiers and symbol kinds map to L1 definition kinds;
  human/agent confirms each entry (proposed, never auto-trusted).
- Diagnostics corpus: run LSP over conformance fixtures + real
  codebases (frozen repos = corpus) → error codes become preset
  diagnostic vocabulary + tier evidence (constructs the language
  itself flags).
- Hover/signature help over stdlib surface → type mapping + effect
  inference candidates for common APIs.

**Transform evidence (runtime, per transform):**
- Rename/prepareRename + references: symbol identity across files —
  proves a transform renamed/moved exactly the right occurrences.
- Diagnostics before/after: emitted code must be diagnostic-clean in
  target LSP, or every diagnostic is in the loss report. This is
  cheap, strong evidence no hand-rolled checker matches.
- Semantic tokens diff: source vs emitted token classification —
  catches "function became variable" class errors.
- Formatting request: canonical format from the language's own tool,
  idiomaticity floor (§7.3).

**Reverse direction:** preset → generated LSP server for custom
languages (completion from L1 symbols, diagnostics from preset rules,
rename via L1 identity). A non-existing language gets editor support
the day its preset exists.

Limits, honest: LSP gives syntax/symbols/diagnostics, not semantics.
Semantics section (§7A.1) still needs declaration + conformance
fixtures; LSP-harvested entries are *proposals* with provenance
(`source: lsp-harvest, confirmed: no`) until fixtures pass. An LSP
that lies (some do) fails conformance like anything else.

### 7A.4 Preset composition and inheritance

- `extends`: child preset inherits all tables, overrides entries by
  key; override must state tier delta (tightening T2→T0 requires
  fixtures; loosening is always allowed, recorded).
- **Mixins**: orthogonal fragments composable into a preset —
  `mixin/async-await`, `mixin/gc-handles`, `mixin/jsx-components`,
  `mixin/sql-embedding`. A language = base + mixins + overrides.
  Mixin conflicts (two entries same key, different mapping) = preset
  compile error naming both, author resolves explicitly. No silent
  last-wins.
- **Pair presets** (rare, gated): A→B direct mapping entries that
  bypass L1 for a specific idiom both languages share (e.g.
  Rust `Result` ↔ Swift `Result`). Allowed only as optimization with
  L1-path equivalence fixtures; planner prefers L1 path unless pair
  entry proves identical loss report.
- Composition is data: `fw preset explain fw/python` prints the
  resolved tables with provenance per entry (which layer/mixin/LSP
  harvest supplied it). Debugging a transform = reading its mapping
  entries, not reading compiler source.

### 7A.5 Conformance levels

A preset's claims are graded, displayed, and enforced by planner:

| Level | Meaning | Planner may |
|---|---|---|
| **P0 declared** | Tables written, no fixtures | Parse to L0, stitch T2 only |
| **P1 mapped** | Node/type tables fixture-tested per construct | Lower T0 constructs, loss reports |
| **P2 semantic** | Semantics fixtures pass (overflow/division/null/…) + LSP diagnostic-clean emission | Transform + emit source mode |
| **P3 proven** | Round-trip + cross-language parity tests + real codebase corpus | Migration transforms, eject |

- Fixtures: per mapping entry, valid/invalid pairs + counter fixtures;
  unmapped construct in real code = refusal with preset-gap report
  ("preset fw/x lacks mapping for node Y — add entry or stitch"),
  which is also the preset improvement backlog, generated from use.
- Registry (§5) entries now *are* presets; capability matrix and tier
  matrix are derived from preset tables + conformance level, not
  hand-asserted. §5 contract unchanged, source of truth moved to data.

### 7A.6 What this changes elsewhere

- §5 registry: entry = preset package; frontend/backend = mapping
  engine + preset, not per-language code (hooks excepted).
- §7 planner: path search over preset conformance + mapping loss;
  refusal reasons cite mapping entries.
- §15 roadmap: spike S8 — bootstrap Python preset from pyright LSP,
  measure % node_map auto-proposed vs hand-confirmed; kill criterion:
  harvest saves <50% authoring effort vs hand-written tables.
  Spike S9 — define toy custom language preset in one sitting, emit
  CLI+MCP from it; kill: needs kernel change.
- §17 decisions add: preset format home (`.df` vs own files), LSP
  harvest trust policy, community preset registry timing.

## 8. Type and effect system

### 8.1 One schema type system

Shared by TSX props, function signatures in every language, `.df`
blocks, CLI args, HTTP/MCP schemas, DB columns, forms, seam encodings.
Types (from `design-stdlib.md` §3): bool, int (width/overflow declared),
float (precision declared), decimal, string, text, date, datetime
(timezone-explicit), duration, enum, list, map, record, optional,
tagged union, id/ref, file/blob ref, secret ref, color, quantity+unit.
Constraints in schema: range, length, pattern, required, default,
unique, indexed. Validation generated once, enforced identically at
every surface and seam boundary.

Language mapping tables are registry data with fixtures: e.g. schema
`int` → Rust `i64` (checked), Python `int` (range-checked at seam),
TS `number` only if range fits safe-integer else `bigint`/string —
mapping that cannot preserve range is T1 (check) or refused, never
silent truncation.

### 8.2 Effects and capabilities

Effect row per definition, e.g.
`fn save(doc) -> Result<Id, SaveError> ! { db.write:docs, log }`.
Effect vocabulary (extensible via registry, core fixed): `db.read/write:<store>`,
`fs.read/write:<path-scope>`, `net:<host-scope>`, `clock`, `random`,
`ai:<provider-scope>`, `secrets:<name-scope>`, `process.spawn`,
`ui`, `time.sleep`, `env.read`. Rules:

- `pure` = empty row, enforced. `query` = read-only subset. `action` =
  anything declared. Guards evaluate before exposure, never UI-only.
- Effects compose: calling a definition adds its row (minus capabilities
  attenuated at seam). Inference checks declarations; undeclared effect
  discovered = compile error naming the call chain.
- Exposure legality derived from effects + guard: e.g. `secrets` effect
  blocks MCP/API projection unless guard + redaction declared. (Note:
  dashboard D4 "expose all, no gates" was Patrik's call for the app;
  framework default remains explicit exposure — reconciling these is an
  open decision, §17, not silently resolved here.)
- Capabilities are values passed in `ctx`, attenuable, revocable,
  logged on use. Ambient authority (globals, env, cwd) does not exist
  in L1 semantics; frontends map native ambient access to declared
  effects or T2.

### 8.3 Contracts

Requires/ensures/invariants in a small contract language over schema
types (per TSX/contract spec G2), checked: statically where decidable,
runtime assertions in dev, sampled/property tests in CI, proof hooks
later (SMT) for core definitions. Contract violation = typed error with
definition ID + span, on every surface identically.

---

## 9. Projections — one package, every surface

From L1+L2, generated per surface registry (§5.4):

| Surface | Components become | Functions become | Notes |
|---|---|---|---|
| Native GUI | Rune tree (adapter) | bound actions/queries | headless snapshot from same tree |
| Web GUI | DOM/WASM tree | same bindings | one component tree, responsive |
| TUI | ratatui tree, declared degradation | same | keyboard-first, dense operator |
| CLI | — (forms→flags/prompts) | subcommands from schema | `--json` everywhere, stable exit codes |
| HTTP API | — | routes from query/action | OpenAPI generated, auth via guards |
| MCP server | — | tools/resources from exposure | rmcp; agent parity surface |
| DB server | DataTable schemas | query/action over stores | Postgres canonical; PGlite embedded option |
| Workers/webhooks | JobView | `job`/`event` handlers | factory execution, containers |
| Mobile companion | same tree, small viewport | same | later; museic lessons feed in |

Parity rule: a capability available on one surface is available on all
where the surface can express it, with declared degradation where it
cannot. Human/agent parity: agent drives the same actions via MCP/CLI/
headless snapshot that human drives via GUI — same guards, same log.
Command palette auto-lists exposed actions (permission-filtered): the
shared human/agent surface.

---

## 10. `.df` parameters

Framework-phase config (app phase uses app-internal parameters; no `.df`
in current dashboard build — decided). Design carries over from
`df-spec-draft` + briefing:

- `**/*.df` discovered, per-block validated, deep-merged with per-leaf
  provenance queryable (`fw explain config`). Blocks = component/
  package parameters; block schema generated from parameter schema.
  New plugin component = new config block automatically.
- Syntax: TOML-based was tapped then voided with the framework pause;
  DF-JSON draft also exists. **Undecided** — §17 tap. One grammar
  everywhere (files + PRD fences) is non-negotiable either way.
- Layers (proposed): defaults < plugin < app < user < env < CLI, each
  leaf provenance-tracked; week-1 subset to be ratified. Silent no-op
  config = bug class: unknown key, wrong type, dead parameter (declared
  but unobservable — Patrik's density-setting complaint, generalized)
  are all errors/warnings with spans. **Every parameter must be
  observable**; framework ships a dead-parameter detector.
- Secrets: `secret_ref` type only; values never in `.df`, logs, IR, or
  projected responses.
- Transpiler-relevant blocks: frontend/backend selection, seam kinds,
  tier overrides (with justification required), exposure, effect
  grants, toolchain pins (via `fw.lock`, generated, never hand-edited).

---

## 11. Tests at definition

- Contract + examples + property tests + invariants attached to the
  definition, in its authoring language, extracted by frontend into L1
  test IR. Runner reports per definition; no separate test graveyard.
- **Cross-language parity**: same definition-site tests execute against
  core interpretation, each backend emission, and each seam stitching.
  A transform that breaks a definition's own tests does not ship; loss
  report + failing fixture attached.
- Render tests: component snapshots (tree + a11y + pixels where
  deterministic) per surface; agent snapshot generated from same tree.
  UI done = exercised live on Patrik's screen; snapshots are evidence,
  not acceptance (standing rule).
- Counter fixtures: invalid programs that must be refused, per frontend
  and per transform (corpus spec exists). Refusal quality is tested
  like correctness.
- Fuzz/property: seam encodings round-trip; canonical serialization
  round-trip; planner determinism (same inputs → same plan bytes).
- `fw test --affected`: build graph selects definitions touched by diff
  + dependents, across languages. 0 executed tests = fail; skips
  enumerated, skip ≠ pass (contract §0 rules carry over).

---

## 12. Incremental compilation and dev loop

- **Definition-granular graph**: nodes = definitions, edges = calls/
  bindings/schema refs/seams. Content-addressed by IR hash; rebuild =
  changed definitions + dependents only, across all languages uniformly.
- **Frontend incrementality**: incremental reparse (tree-sitter/Oxc
  incremental where available), per-definition lowering cache keyed by
  L0 hash + frontend version.
- **Dev = interpret L1** with hot reload: edit component/function →
  re-lower one definition → swap in interpreter → state preserved via
  stores (state schema migration on the fly or explicit reset prompt,
  never silent state loss). Native-body functions hot-swap via seam
  restart (sidecar) or dylib/WASM reload; declared per runtime.
- **Release = compile**: generated cargo workspace (inspectable
  `.framework/gen`), native binaries per surface, deterministic,
  reproducible from `fw.lock` + sources; offline-capable with vendored
  toolchain cache.
- **Editor integration**: LSP from the same checker (diagnostics,
  go-to-definition across languages — TSX binding → Rust function →
  Python seam target), formatter per language, `.df` schema completion.
  Cross-language navigation is a headline feature, not a nicety: it is
  what makes stitching feel like one system.
- **Build truthfulness**: `fw explain build` — why rebuilt/cached, plan
  steps, loss reports, evidence links. Cache poisoning/corruption
  detected by hash; cache is an optimization, never a source of truth.

---

## 13. Correctness and evidence

- **Evidence records** (per IR/evidence spec): append-only, versioned,
  bound before status moves. Transform evidence: input IR hash, plan,
  loss report, fixture results, backend + pins. Test evidence: executed
  counts, skips enumerated, mode (`live` vs `mock` — mock stamped,
  never satisfies live gates).
- **Claim categories** for transforms: `exact` (T0, parity tests pass),
  `bridged` (shims listed, parity tests pass), `refused` (constructs
  listed), `unverified` (claimed, evidence missing — visible, counts
  against readiness). No other states; "probably fine" is not a state.
- **Differential testing**: core interpreter is the semantic reference;
  backends/seams differentially tested against it on generated inputs
  (schema-driven generators from definition-site examples).
- **Self-hosting gate**: framework builds/tests/documents/releases
  itself and the app; factory seed = factory builds itself. A feature
  not usable on ourselves is not done.
- **Provenance**: every artifact traces to definitions + plan + pins;
  every definition traces to PRD nodes where applicable. Reconcile
  (`fw reconcile`) diffs declared vs actual across files/plugins/data/
  GitHub/deploy and proposes gated repairs — never silent fixes.

---

## 14. Stack

Toolchain in Rust, one binary (`fw` placeholder name), leveraging
cargo/rustc underneath, never exposing them as primary interface.

| Layer | Choice | Why / rejected alternative |
|---|---|---|
| Toolchain | Rust, clap/tokio/notify | single binary, deterministic; Bun/Node rejected for core (runtime dependency, startup), allowed as sidecar frontend |
| TSX/TS parsing | Oxc (`oxc_parser`/`oxc_ast`) | real, fast, span-accurate; hand parser rejected |
| Rust analysis | `syn`/`quote`/`prettyplease` + rust-analyzer where needed | proc-macro attributes `#[pure]` etc. |
| Other frontends | tree-sitter + language parsers, sidecars for embeddable compilers | reuse, never rewrite parsers |
| IR storage | canonical JSON (diffable) + binary cache | JSON-only rejected for perf; binary-only rejected for auditability |
| GUI renderer | Rune (Anomaly), pinned rev, one adapter crate | native GPU, headless agent rendering; pre-release ⇒ isolated, replaceable; direct-Rune API rejected |
| TUI | ratatui/crossterm | same layout IR, declared degradation |
| Server/API/MCP | axum + rmcp, sqlx | generated from registry; hand-written routes rejected |
| DB | Postgres canonical, PGlite embedded | decided for app; SQLite-only rejected for server |
| Sandbox | Docker/Podman containers (factory, decided); WASM components (plugins) | worktree-only rejected for untrusted execution |
| Styling | Tailwind-subset parser → style tokens → per-renderer | lightningcss parses CSS not Tailwind semantics; subset defined + fixtured |
| Packages | cargo/crates.io/git first, own registry later | own registry day one rejected (empty-registry problem) |

Pins: Rune rev, Oxc, rmcp, parsers — exact versions in `fw.lock`,
bumped on cadence with corpus gates. Windows + Linux determinism is a
test, not a hope; macOS/iOS via same adapters where Rune supports.

---

## 15. Roadmap and spikes

Framework is later-phase; roadmap is sequenced so each step is falsifiable
and nothing enters core until its spike passes (standing spike gate).

### Phase 0 — now (app first, framework on paper)
- Dashboard/app at ratified target; museic side project. Framework work =
  design docs + spikes only, no build. App patterns that prove themselves
  (parameters, surfaces, stores, actions) are framework requirements
  harvested, not guessed.

### Spikes (each: question, kill criterion, evidence)
1. **S1 IR round-trip**: Counter fixture TSX+Rust → L1 → interpreter +
   Rune adapter; deterministic bytes Win/Linux. Kill: non-determinism
   or renderer types leaking into IR.
2. **S2 Seam proof**: Rust `action` ↔ Python function via sidecar +
   WASM variant; typed errors, cancellation, capability attenuation.
   Kill: untyped payloads or ambient authority leaking.
3. **S3 Core calculus emission**: one `pure` function authored in Rust
   subset, emitted to TS + Python + WASM, definition tests pass in all.
   Kill: semantic mismatch on overflow/float/string fixtures.
4. **S4 Projection parity**: one package → GUI/TUI/CLI/API/MCP; same
   action, same guard, same log, agent drives headlessly. Kill: surface
   divergence requiring hand-written glue.
5. **S5 Incremental loop**: edit one definition in a 1k-definition
   package, hot reload <1s, state preserved. Kill: full rebuild or
   silent state loss.
6. **S6 Rune pin reality**: build on Patrik's Windows + Mac at pinned
   rev, headless snapshot determinism. Kill: Windows broken upstream
   with no workaround → renderer adapter swaps, IR survives.
7. **S7 Legacy stitch**: one frozen-repo module (post-approval) stitched
   as T2 seam into app, no rewrite. Kill: seam contract cannot express
   its real interface honestly.

### Phase 1 — kernel
L1/L2 schemas + registry + TSX/Rust frontends + interpreter + Rune/TUI/
CLI/MCP projections + definition tests + evidence. Counter fixture and
one real app slice (dashboard component) as acceptance.

### Phase 2 — stitching
Seam runtime (C ABI, WASM, sidecar), Python + TS-full frontends,
cross-language LSP, planner v1 with loss reports, container execution
for factory.

### Phase 3 — transforms
Core-calculus emission to TS/Python/WASM, migration workflow, schema
transforms complete, Go/C frontends if corpus demands, idiomatic source
emission + eject.

### Phase 4 — self-hosting
Framework + factory built with framework; PRD→app loop closes; app
re-platforms; own registry if package volume justifies.

Ordering principle: stitch before transform, interpret before compile,
one language pair proven before registry breadth. Breadth without depth
is how universal transpilers die.

---

## 16. Risks

- **Scope explosion**: "any language" invites infinite frontends.
  Mitigation: registry + corpus gate; priority from Patrik's actual
  code; T2 seam is always an acceptable answer.
- **Semantic mismatch farm**: float/overflow/encoding/timezone/null.
  Mitigation: named fixtures per construct, differential testing,
  refusal over approximation.
- **Rune pre-release churn**: hundreds of commits/day upstream.
  Mitigation: pin, one adapter crate, IR isolation, S6 spike.
- **Rust compile latency vs hot reload**: mitigation is interpreter-first
  dev; release compile latency accepted + incremental graph.
- **Generated-code trust**: mitigation determinism + hashes + inspectable
  gen + eject path; never hand-edit generated, detected if done.
- **Effect inference unsoundness** in dynamic languages: declared +
  sandbox-enforced, inference only where sound; dynamic = container/
  WASM capability enforcement, not static promises.
- **Two type systems creeping back** (per-language escape types):
  schema types at every boundary, native types only inside native
  bodies.
- **Framework eats app schedule**: phase gate — app first, spikes only
  until Patrik reopens framework build explicitly.

---

## 17. Open decisions (taps for Patrik)

1. `.df` syntax: TOML-based vs DF-JSON (comments+trailing commas) vs
   other. One grammar everywhere either way.
2. Exposure default: explicit per-surface (framework rec) vs expose-all
   (dashboard D4 precedent) vs expose-all in dev, explicit in release.
3. Second language pair after TSX+Rust: Python (ML/scripts) vs full
   TS/JS (web code reuse) vs Go (services) — corpus-driven rec: Python.
4. Seam default for GC runtimes: sidecar process vs WASM-only (forces
   WASM-compilable subset) vs both planner-chosen (rec).
5. Core calculus authoring: subset-of-Rust spelling vs subset-of-TS
   spelling vs both lower to same core (rec: both, TSX/Rust symmetry).
6. `.data/` placement: sibling of `.AppName/` (rec) vs inside.
7. Framework name / CLI name (`fw` placeholder) — cosmetic, decide
   before scaffold templates multiply.
8. Registry: community frontends allowed from day one (plugin contract)
   vs core-only until Phase 3.
9. Migration policy: transform-on-demand per definition (rec) vs
   bulk-repo migration tooling.
10. Model/harness integration point: AI as capability in `ctx`
    (rec, provider-agnostic) vs dedicated definition kind.

---

## 18. Summary for the talk

Framework = typed definitions in any language, one semantic+effect IR,
stitch across seams honestly, transform where exact, refuse where not,
project to every surface, evidence for every claim. TSX+Rust first,
Python next, registry-gated breadth. App first; spikes falsify before
core commits; factory builds itself as acceptance.

# PRD — slop

> **Head — what this file is.** PRD.md is the normative specification
> of slop. The entire system has to be fully reconstructable from this
> PRD, and the repo contents have to match that PRD exactly. Owner:
> the agents. Edit rules: owned entirely by the agents, freely
> rewritten in any way at any point to improve the app, following
> VISION.md (which can only be edited with human instruction; Rommie
> holds Patrik's free-reign grant of 2027-01-01 until revoked).
> Root symlink: `PRD.md`. All other markdown in the repo was merged
> into this file and then scrapped and rewritten from scratch
> (2027-01-01); git history retains the originals. Data files
> (snapshots, trees, fixtures) stay as data and are referenced here.
>
> Governing principles (Patrik, 2027-01-01): the entire system has to
> be fully reconstructable from the PRD and the repo contents have to
> match that PRD exactly; the codebase should be as efficient as
> possible, it is entirely owned by the agents and should be rewritten
> freely to make it more DRY, run better, or contain less lines as
> long as there is no deviation from the PRD and no functionality is
> lost; the PRD should be freely rewritten to improve the app
> following VISION.md. TODO, GOAL, PRD, PLAN and AGENTS are owned
> entirely by the agents and freely rewritten at any point. Stop using
> PRs for slop; merge freely. Agents are free to make and improve
> skills as they want (`.agents/skills/`).

## 1. What slop is

slop is a verified, polyglot, declare-once meta-framework: a universal
transpiler and stitching system (VISION.md). A package is typed
definitions — components, functions, schemas, state, workflows —
written in whatever language fits each definition. slop:

1. **Stitches** definitions across languages into one running system,
   with declared ABI/ownership/error/effect contracts at every seam.
2. **Transforms** definitions between languages and surfaces through
   shared intermediate representations — any language to anything,
   including non-existing languages. A language is data (a preset),
   bootstrapped from its LSP, not toolchain code.
3. **Projects** one package to every surface: native GUI, web GUI,
   TUI, CLI, HTTP API, DB, MCP, workers, webhooks. Declare once;
   surfaces are projections of one registry.
4. **Proves** every transform: T0 exact / T1 bridged+reported /
   T2 refused. Semantic loss is declared, never silent.
5. **Ejects** any package to a standalone project with no slop runtime.
6. **Self-hosts**: slop rewrites itself into its targets (Rust, Blood)
   under the same proof bar.

Non-goals: being a single-language framework; silent best-effort
translation; hand-maintained parallel surface definitions; lock-in.

## 2. Repository layout (normative)

```
.agents/            governing documents + skills (only markdown in repo)
  VISION.md PRD.md PROGRAM.md AGENTS.md GOAL.md PLAN.md TODO.md
  skills/<name>/SKILL.md
README.md -> .agents/PRD.md        CONTRIBUTING.md -> .agents/VISION.md
SECURITY.md -> .agents/AGENTS.md       CODE_OF_CONDUCT.md -> .agents/PROGRAM.md
TODO.md GOAL.md PLAN.md -> .agents/<same name>  (no duplicate root
                   symlinks for files with a different root name)
LICENSE             AGPL-3.0
package.json        workspace root, name slop, bin slop ->
                    packages/kernel/src/cli.ts, type module,
                    scripts cli/test/typecheck, sole dependency
                    oxc-parser ^0.165.1
bun.lock tsconfig.json .gitignore
packages/           all code, as actual packages (one code home)
  kernel/src/       Bun + TypeScript kernel
    core/           generic core facade + architecture map as data
    langs/          language presets
    convert/        proof workload: whole-app TS/TSX -> Rust conversion
    tsx-rune/       proof workload: drop-in TSX -> Rune/Rust subset
    *.ts            kernel modules (enumerated in §5)
  sdk/              declare-once SDK spike + examples + gui
  surfaces/         Rust workspace: surface-node, surface-rune, surface-tui
  runtime/          Rust workspace: slop-runtime IR interpreter (verification)
  rust-frontend/    Rust crate: syn-based Rust parser lowering to IR
.dev/               development only, not shipped code
  tests/            bun test evidence suite
  scripts/          corpus-report.ts, lsp-bootstrap-proof.ts, toolchains.ts
  examples/         add.py/add.ts, tsx-rune Counter.tsx/.rs (dev demos,
                    not a package: nothing imports them as a library)
  snapshots/        convert snapshots (png/json/txt/mjs)
  trees/            commands.txt, files.txt
  fixtures/         substrate fixture corpus json, toolchains workflow yml
```

Architecture rule: **core ← presets/projections ← workloads**. Core
never imports a workload; tests enforce it
(`.dev/tests/vision-architecture.test.ts`). Generic mechanisms stay
language-agnostic; language knowledge lives in presets; app-specific
knowledge lives in host bindings and fixtures, never in core.
`packages/kernel/src/core/architecture.ts` is the architecture map as data and must
enumerate real paths.

## 3. Loss tiers and honesty contract

Every transform result carries losses. Three tiers, no fourth:

- **T0 exact** — semantics preserved.
- **T1 bridged+reported** — semantics bridged by a named mechanism
  (runtime helper, lowering, host binding); the loss record names
  construct, location and bridge.
- **T2 refused** — not transformed; refusal names the construct and
  what building support would take. Never emit wrong code instead.

A loss record is `{tier, construct, file?, line?, message}`.
`packages/kernel/src/loss.ts` defines `Losses`/`Refusal`; `packages/kernel/src/loss-algebra.ts`
merges, composes, explains and budgets loss reports (CLI `loss`).
Verification tiers V0..V4 (`packages/kernel/src/verify-tiers.ts`) grade evidence;
stub tiers never pass. Missing toolchains are skipped and named,
never passed. Bool printing canonicalises to `true`/`false` across
presets. Unsupported constructs refuse T2 per-preset; subset
translators are honest subsets, not full compilers.

## 4. The one canonical IR (`slop.ir/1`)

One IR, one definition: `packages/kernel/src/ir.ts`. The former
translator IR and convert IR merged 2027-01-02 (PLAN 1); the convert
vocabulary is the canonical node set because it is the exact superset
(patterns, JSX, hooks, classes, Rust/Blood constructs). Every frontend
lifts to it and every emitter emits from it or from a named projection
of it: 2N adapters, never N² pairs. A second IR is a second definition
and is forbidden; neither may a parallel sibling grow.

- Canonical nodes are tagged objects `{k: "...", ...}`; `EXPR_TAGS` /
  `STMT_TAGS` in `ir.ts` enumerate the set. The Rust runtime mirrors it
  (`packages/runtime/crates/slop-runtime/src/ir.rs`); changing a tag
  means changing that one definition and regenerating the mirror.
- `Module`: id, imports (resolved/host/asset/unresolved + bindings),
  exports, types, body statements, losses, lineCount, CSS data.
  `ConvertBundle` (`slop.convert/1`) is the whole-app document in this
  IR: modules, component/function indexes (projections of module
  bodies, not second definitions), procedures, losses, stats.
- Preset projection: preset lift/emit consume the `View*` subset types
  in the same file (decl/expr/stmt, class/try/throw/new/generics,
  async/await, imports, canonical string/collection methods).
  `IR_TAG_MAP` enumerates every projection tag and its canonical tag;
  `viewModuleToCanonical` / `canonicalModuleToView` are the only
  crossings and are total — whatever cannot cross exactly (JSX/hooks/
  match/patterns into the projection; multi-catch, generic bounds,
  kwargs out of it) is a named Loss, never silent. `translate()`
  crosses lift -> canonical -> projection -> emit and reports crossing
  losses; `TranslateResult.canonicalIr` exposes the canonical module.
- Doc/Template/Rune node trees (`doc-ir.ts`, `template-ir.ts`,
  `tsx-rune/ir.ts`) are format projections carried as projection
  payloads, not code IRs. Query, schema, config, build, shell, proof,
  hardware, diagram, regex, grammar, music and esoteric formats are
  taxonomy-registered with subset presets (§6).
- Driver/server loss and tier types derive from the canonical `Loss` /
  `Tier`; local mirrors were deleted in the merge.

Evidence (2027-01-02): core suite 23 pass incl. tag-map enumeration,
Counter canonical round-trip byte-identical body with zero crossing
losses across Python/Rust/Go/TypeScript emission, JSX projection named
loss; Rust->IR->Blood 5 pass (fixture path fixed en route);
convert-aot + convert-semantics 11 pass. Pre-existing failure named:
convert-frontend tailwind-unknown expectation also fails on main
aff4285. Range loops now project canonically (`for i in range(...)`
in Python where a while loop was emitted before).

## 5. Kernel modules (`packages/kernel/src/`)

Bun + TypeScript. Library entry `packages/kernel/src/index.ts` re-exports every module;
name collisions are aliased there (`Diagnostic` = file-api,
`PresetDiagnostic`; `ImportRef` = incremental, `EjectImportRef`).
CLI entry `packages/kernel/src/cli.ts`; `bun packages/kernel/src/cli.ts --help` is normative.

| Module | Responsibility |
|---|---|
| `core/architecture.ts`, `core/index.ts` | architecture map as data; core facade |
| `ir.ts` | the one canonical IR + preset projection (§4) |
| `doc-ir.ts`, `template-ir.ts` | markup/data and template IRs |
| `loss.ts`, `loss-algebra.ts` | loss tiers, refusal, report algebra |
| `preset.ts` | preset definition (`definePreset`), registry lookup |
| `spec.ts` | spec-driven presets: language as data (`presetFromSpec`) |
| `preset-registry.ts` | preset-registry packages for built-in presets |
| `taxonomy.ts` | 455-format registry (§6, appendix A) |
| `frameworks.ts`, `frameworks-data.ts` | 498 framework presets, 4,552 derived pair mappings from 64 category concept tables; unmapped names verbatim, reported T1 |
| `translate.ts`, `parse.ts`, `emit.ts` | lift/emit pipeline |
| `project.ts`, `github.ts`, `zip.ts`, `file-api.ts` | file/folder/zip/GitHub-repo translation, single-file API with diagnostics |
| `verify.ts`, `verify-tiers.ts`, `corpus.ts` | compile-verify + differential corpus; V0..V4 evidence tiers |
| `stitch.ts` | stitch planner: five seams, seam matrix, glue stubs, manifest |
| `lsp-bootstrap.ts` | LSP harvest -> draft preset package, proposals unconfirmed |
| `lsp-client.ts` | real LSP client (stdio JSON-RPC), diagnostics oracle |
| `preset-definition.ts`, `preset-definitions.ts` | declarative language definition (preset as data) + Rust/Blood/TS definitions |
| `eject.ts` | standalone project emission + `--check` |
| `params.ts` | dead-parameter report |
| `schema-hash.ts` | schema hashing, never silent drift |
| `incremental.ts` | incremental translation with cache |
| `langs/*.ts` (44 files) | language presets (§6) |
| `tsx-rune/` | drop-in TSX -> Rune IR / self-contained Rust subset |
| `convert/` | whole-app conversion proof workload (§8) |

## 6. Presets, taxonomy, frameworks

**455 presets any-to-any via IR** (453 hand + Kotlin/Swift spec-driven)
across code, markup/data/style (Doc IR), templates/components
(Template IR), query, schema, config, build, shell, proof, hardware,
diagram, regex, grammar, music and esoteric machine-model subsets.
Deep subsets lift+emit classes/OOP, async/await, generics, exceptions,
imports and canonical string/collection methods for TS/Python/Rust/
Go/Java/C#/PHP/Ruby/Kotlin/Swift. Honest limit: subset translators,
not full compilers.

**Taxonomy**: 455 formats known by name (`list --all`), appendix A.
Status per entry: `implemented` (hand preset), `spec` (spec-driven,
exactly Kotlin/Swift), `registered` (known, named, categorized, not
translatable — refusal names what building the preset takes; never
fake-translated). 0 registered-but-unimplemented in the current
registry: every known format has a subset preset. Extensions are
claims, not ownership; shared extensions (.m, .pl, .h, .v…) are
reported as conflicts, never silently resolved.

**Adding a language** — default path (2027-01-02, PLAN 2):
`add-language <name> [--lsp "cmd args"] [--ext ts] [--src fixture]`
harvests the language's own LSP server live and derives a draft
definition + registry package from the proposals
(`addLanguageViaLsp` / `definitionFromHarvest`); semantics (all
seven fields, no defaults), templates, proposal confirmation, and
conformance fixtures remain named author work — harvest never
supplies them. Builtin definitions (Rust, Blood, TypeScript,
Kotlin, Swift) supply server/extension defaults. Fallbacks:
spec preset (C-like, data only) and hand preset with
`definePreset` for named-subset lift/emit. Preset tables derive
from definitions: convert Rust/Blood presets are
`emitPresetFromDefinition(definition)` shims (byte-identical to
the former hand tables), Kotlin/Swift spec presets are
`presetFromSpec(specFromDefinition(definition))`; the definition
is the one canonical table. Declarative definition +
LSP harvest. A language definition (`preset-definition.ts`, schema
`slop.language-definition/1`: identity incl. LSP command+pin,
syntax.nodeMap, semantics, types, effects, idioms.templates, seams,
named hooks) derives registry package, mappings, template emission
(missing template/slot = named refusal), and coverage/gap report.
`lsp-client.ts` speaks real LSP over stdio; harvest
(`lsp-bootstrap.ts`) proposes mappings from symbols, semantic
tokens, completion, hover, signature help, diagnostics vocabulary,
and definition/references identity — unconfirmed, provenance-tagged,
never auto-trusted; semantics are never harvested, always authored.
Emitted code is verified by opening it in the target language's own
server (`checkWithLsp` diagnostics oracle; pull-model diagnostics
supported). Live proof `.dev/scripts/lsp-bootstrap-proof.ts all` (2027-01-02,
exit 0): Rust via rust-analyzer — 10 capabilities, 29 proposals,
harvested draft definition 18 nodeMap/1 type, oracle clean 0 /
broken syntax-error; Blood 0.0.30 (`blood lsp`) — 3 capabilities
(documentSymbol/hover/definition only upstream), 7 proposals,
draft 3 nodeMap/1 type, oracle clean 0 / broken unbound_name;
TypeScript via typescript-language-server 6.1.0 (pinned in the
definition; needs a workspace `typescript` install, proof pins
5.9.3) — 9 capabilities, 24 proposals, draft 14 nodeMap/0 types
(completion at probe evidences no keywords/types; named in
specMissing), oracle clean 0 / broken 2552 undefinedName.
Definitions: 371 lines data-only for 5 languages incl. the
convert emit tables they now canonically own. Deviations
from design §7A.1: semantics is the machine-checked 7-field block
(extras as uninterpreted `semanticsExtra`), single `extends` +
mixins, `{slot}` templates, TS data not `.df`. Retrofit boundary:
convert frontend / AOT emitter stay hand code (named hooks); their
tables are projected as definitions, not yet derived from them.
Generated LSP server for the IR: `lsp-server` CLI
(`createIrLspServer`/`serveIrLsp` in `lsp-client.ts`) serves
`slop.ir/1` JSON documents — documentSymbol/hover/definition/
references/semanticTokens/completion/diagnostic (push+pull),
all derived from `EXPR_TAGS`/`STMT_TAGS`/`IR_TAG_MAP`, unknown
tags are severity-1 diagnostics at the exact span. Live loop
verified 2027-01-02: harvesting slop's own IR server through
`harvestViaTransport` yields 12 proposals; a bogus tag returns
SLOP-LSP-201. Pattern-subtree tags are exempt from checking
(no exported PATTERN_TAGS table yet; named in code).
Not done: Blood signature-file parsing, definition -> executable
preset without spec/emit bridge, PATTERN_TAGS export.
Non-existing languages: definition + semantics, P0, no
server to harvest yet.
Frameworks/libraries: concept-table entries; pair mappings derive.

**Frameworks**: 498 presets, 4,552 ordered pair mappings derived from
64 category concept tables (incl. graphql/dbdriver/mocking/di/rpc/
serialization/compression/decimal) with alias rename maps.

## 7. CLI and API

`bun packages/kernel/src/cli.ts --help` is normative. Subcommands: `translate` (file /
folder / .zip / GitHub repo), `framework`, `verify`, `corpus`,
`list [--all]`, `presets [ref]`, `lsp-bootstrap <harvest.json>`,
`add-language <name> [--lsp ..] [--ext ..] [--src ..]`, `lsp-server`,
`stitch <app.json>|--capabilities`, `loss <report.json...>`,
`verify-tiers`, `eject <dir> --out <dir>` / `eject --check <dir>`,
`params <manifest.json> --src <dir>`, `schema-hash <value.json>`,
`incremental --to <lang> <dir> --out <dir> [--cache <file>]`,
`file --to <lang> <file>`, `tsx-rune <file.tsx> [--out <file.rs>]
[--ir]`, `convert <app> --out <dir> [--force] [--json] [--dry-run]`.
Exit codes: 0 ok · 1 usage/IO · 2 refused/invalid/dead/mismatch ·
verify 3 failed / 4 skipped-or-incomplete. Library API is
`packages/kernel/src/index.ts`. Scripts: `.dev/.dev/scripts/corpus-report.ts`,
`.dev/.dev/scripts/toolchains.ts` (toolchain specs for every preset; verify
uses strongest available checker, mode reported honestly).

## 8. Proof workload: whole-app conversion (`packages/kernel/src/convert/`)

Proof of the vision, not the product. One re-runnable command converts
a whole TS/TSX app to the Rust stack; input repo is read-only and
verified untouched (`git status` clean before/after); no
hand-maintained fork; no generated TypeScript app; no embedded JS
engine; existing TSX/TS stays as written, same look and behaviour is
the target, verified never asserted.

**Two workflows, one primitive.** The primitive is shared lowering:
TS/TSX -> canonical IR -> Rust emission.
- Workflow 1: all TS functions become Rust source; output tree is
  Rust functions (.rs) with TSX components (.tsx unchanged).
- Workflow 2: TSX components compile against those Rust functions to
  full Rust; no TS remains in the shipped app.
The IR interpreter (`packages/runtime/`) is a verification tool (differential
semantics), not the shipped product. AOT Rust emission is required.

**Layout.** Converted `.rs` replaces `.ts` in place (`foo.ts` ->
`foo.rs` same directory, `.tsx` unchanged beside it, one tree).
Generated support (crate facades, bin crates, registry, host
bindings, init tables) lives only under `__slop/` in the output tree;
root `Cargo.toml` is the converted app manifest (`lib` at
`__slop/lib.rs`). Bin crates under `__slop/crates/` declare in-place
modules flat with `#[path]` and re-export at canonical
`crate::<path>`; partitioning caps bins by module count and source
bytes so rustc fits memory. Stem collision (`foo.ts` + `foo.tsx`)
emits `<stem>.<ext>.rs` beside it, named `aot/inplace-collision`.

**One registry.** Rust functions and procedures register once (name,
schema, auth, effects, description; effects derived once in
`convert/server/types.ts`, schemas interned once in registry data,
never inlined per Rust row). Every procedure handler resolves by id
inside the converted router value; dispatch
(`__slop::registry::dispatch`) runs the real converted `.use()`
middleware chain (auth, host access, idempotency, RLS context) plus
input-schema validation plus handler, errors TRPCError-shaped.
axum API (`POST /rpc/<id>`, `POST /mcp` JSON-RPC with gated
`_confirm` two-call flow and `_idempotencyKey`), clap CLI
(`run_converted`) and MCP tools are derived projections of the same
rows; hand-maintained parallels are defects. Session resolution from
transport headers is the host auth obligation. CLI is
table-driven: registry as interned data + one generic builder, real
help from doc comments/schemas, `--json`/`--stdin`, `--output
table|json`, `--remote`, idempotency keys on mutations, completions,
exit codes by error kind. Same components compile to Rune GUI and
ratatui TUI from the one primitive, per-surface losses named.

**Frontend** (`convert/frontend/`): oxc-parser 0.165.1 behind one
adapter; lowers modules/components/hooks/effects/handlers/styles,
resolves imports incl. barrels/re-exports/defaults; Tailwind subset +
theme-token resolution to style declarations through one canonical
utility resolver (`frontend/tailwind-extra.ts` `resolveUtilityClass`);
rem base derived from the app, never hardcoded. Dynamic className and
dynamic inline style are not losses: the opaque expression is kept and
applied at render — className against the canonical utility table
emitted as data into the generated `support.rs` (every class-shaped
corpus string resolved by that same resolver, plus app CSS classes and
the theme/app custom-property table; `__rt_apply_classes` in
`aot/value.rs`, clsx semantics, unknown tokens land in `Style.extra`
as `class:<token>`), inline style objects entry-by-entry in source
order with React semantics (`__rt_apply_style_object`). Style values
that only resolve at render (custom properties defined by ancestors or
runtime style objects, container-relative calc) are carried verbatim
in `Style.extra` and resolved by the surface resolver, which inherits
custom properties down the tree; what still cannot resolve drops there
by name with the reason. **Emission** (`convert/aot/`,
`convert/aot-components/`): one canonical dynamic `Value` semantics
(`aot/value.rs`), shared expr/stmt emitter, typed wrappers where
annotations are simple, closures with captured environments, classes,
async promise state machine, real regex with JS->Rust translation,
module-init table, host bindings as one canonical registry
(`convert/host.ts`: provided = real semantics, partial = named
remainder, missing = named stub; icons carry real SVG path data
extracted at conversion time). Async suspension (both workflows, one
promise state machine in `aot/value.rs`): an async handler, effect,
local function or closure body runs on its own thread; the caller is
released at the first await with the pending promise (synchronous
prefix exact, handshake gate), await blocks that thread until the
host promise/thenable settles, and the body resumes with locals,
captures and hook state preserved. setState from a resumed body marks
the component dirty (`is_dirty`/`take_dirty`); dispatch returns the
handler promise, `run_effects` returns effect promises, and
`pending_async`/`wait_async` expose in-flight bodies per instance.
Known deviations, named not silent: continuation scheduling is a
thread wakeup, not a JS microtask queue (ordering against caller
sync code after a settled await can differ); unhandled rejections
are not reported; `await` in render/sync context cannot suspend and
is the T1 loss `wf2/await-outside-async` (Suspense not modelled);
async generators are `wf2/async-generator`. **Server** (`convert/server/`):
procedure extraction (router walk, Zod -> JSON Schema with inexact
parts named), registry data generation, axum/clap/MCP derivation.
**Driver** (`convert/driver/`): scan, safety refusals (output inside
or containing input, foreign non-empty dir), deterministic output
(sorted, no timestamps/abs paths, byte-identical re-runs), loss
report, self-verification, input-untouched proof.

**Fidelity bar.** Rune UI identical to React UI (layout, colours,
spacing, typography, borders, states), proven by screenshot +
element-tree diff on same screen/data; differences are defects or
named losses with counts. Ratatui as close as terminal cells allow
(structure, proportions, truecolor, borders, focus order, keyboard);
quantisation named per-surface.

**Status (2027-01-01).** Whole DockFlow converted read-only in one
command: 17,361 files, 3,238 components, 3,297 procedures, 9,592
named losses (T1 9,552 / T2 40), deterministic re-run byte-identical,
all 35 function bins + root facade cargo-check clean. Data:
`.dev/trees/{files,commands}.txt`,
`.dev/snapshots/` (React/Rune/TUI snapshots, pixel diff
PanelLoading 95.50% exact / 97.65% within 8/255, rest-vs-hover,
pre-type-scale-fix). Shell geometry4 (2027-01-02): matched
56/57 boxes vs React, dx mean 8.9, dy 13.15, pixel exact
27.11% — converging, not identical (TODO.md delta table).
Not verified: identical-to-React shell,
whole components crate compile (OOM in 6 GB VM, chunk evidence only),
Losses-zero round merged (2027-01-01): style-value/dynamic-class/
dynamic-style resolve at runtime, wf2 async suspension, canonical
component identity, zod transforms, animated-icon motion specs,
unresolved-name roots. Host losses (2027-01-01,
convert/losses-host): drizzle SQL/DDL builders + host-store
execution, motion/gsap clock playback, sharp PNG/BMP/PPM pipeline
+ JPEG encode, tiptap/monaco/xyflow/xterm/three/ogl embeds with
state, pdf-lib writer/loader, jszip/yaml/zlib/net/streams and
~80 further packages implemented in the canonical value.rs +
host.ts registry; import-stage recount over DockFlow:
host-import ~1,016 -> ~210 approx (sharp 61 partial libvips
formats, pg 17 + drizzle node-postgres 2 wire protocol,
node:crypto 9 asymmetric, embedded-postgres 6 native binary,
rest long tail), tsx host-binding import statements 240 -> 16.
whole-app link in this VM. Live dispatch proven on a converted tRPC
fixture (clap + axum + MCP execute real handlers, auth/host/effects/
validation enforced, e2e test in `.dev/tests/convert-server.test.ts`);
DockFlow: 3,297/3,297 procedures registered in the converted
registry. Stage recounts after losses-zero merge (2027-01-01): wf1 757 losses
(17,354 modules), wf2 769 losses / 3,238 components (scale.ts fresh
process; top unknown-classes 155, dynamic-component 136,
host-component-semantics 127, child-not-emitted 88, motion 86).
Losses iteration 2 (2027-01-02): emitJsx emitted children in both
node and value forms, re-registering subtree handlers/losses —
handlers 173,731 -> 14,076, emitted components 898 MB -> 212 MB
(scale.ts). Overload signatures are type-only (were ambient statics,
cargo E0428/E0618). Unknown classes resolve generically (Tailwind v4
families, selector-scoped CSS, cross-module class table), dynamic
components dispatch, motion props evaluate at render, literal dynamic
import resolves to the module namespace. Whole one-command conversion
on desktop (12 cores; VM OOMs) over a DockFlow snapshot
(ea9ebfe3e): 17,515 files, 3,478 components, 3,299 procedures,
**2,418 total losses** (trajectory 9,592 -> 3,060 -> 2,513 -> 2,418
after shell-iter2 merge). Losses iteration 3 (2027-01-02, desktop
recount over dockflow-snap, two runs byte-identical bundle sha
3219baa2): **1,050 total losses**. Eliminated: wf2/icon-paths 555
(package resolution mirrors app/bun: workspace, store, lockfile-
version cache; barrel/stub aliases, mapped-array geometry),
wf2/custom-hook-host 226 (React.* builtins resolve to provided host
bindings), top-level-destructure 132, tagged-template 129, regex
107 except v-flag/unsupported-\p named residuals (backtracking
fallback engine in value.rs). Reduced: host-import 195 -> 142
(named native/transport remainders, sharp 61/pg 17 dominant),
dynamic-import 294 counted-twice -> 91 across stages (once per site
frontend, deduped in driver), host-component-semantics 141 -> 127
(exact structural members expanded, remainder split by missing
behaviour). Components emission is bin-partitioned like functions
(55 bins, 400 modules / 4 MB caps, rt crate + root facade, emitted
code byte-identical); desktop cargo check of the bins found and
root-fixed __init-always and JSX tag/style captures, then desktop
SSH dropped mid-check with zero errors in the final run — whole
components workspace clean is NOT yet verified. Top remaining:
host-import 142, host-component-semantics 127, convert/class 80,
aot/unresolved-name 66, tailwind-unknown 63, dynamic-import 59+23+9,
aot/host-binding 58.
Losses iteration 3 track C (2027-01-02, frontend stage over current
DockFlow, 17,365 files): convert/host-import 190 -> 140 and
convert/dynamic-import 142 -> 57. Dynamic import losses are emitted
once per site by the frontend (non-literal, unresolved, or
partial/missing host namespace, remainder named); literal, const,
template-static, and concatenated specifiers fold to one canonical
specifier derivation shared by frontend, crate edges, and both
emitters, and provided host namespaces resolve in wf1 too. Host
bindings added with in-tree Rust semantics: node:crypto asymmetric
surface (Ed25519/X25519/EC P-256 keys, sign/verify, ECDH, AES
GCM/CBC/CTR/ECB, PBKDF2/scrypt/HKDF, SHA-1/224/384/MD5), cbor-x,
@noble hashes/ciphers, node:dns/dgram/async_hooks, simple-git,
matter-js, fast-check, @use-gesture/react, better-auth plugin/auth
descriptors + scrypt password hashing, config identity
(drizzle-kit/rsbuild), three examples loaders/controls, ai/ACP/MCP
pure helpers. Remaining host-import is dominated by named partial
remainders: sharp 61 (libvips formats), pg 17 (wire protocol),
embedded-postgres 6 (native binary); the rest are named
transport/native/browser remainders, never silent.
Losses iteration 4 (2027-01-02, VM recount workers=2 over DockFlow
a67d168d8, read-only verified, bundle sha e747208b): **720 total
losses** (1,050 -> 720). Root-fixed: convert/class 80 -> 2 (statics,
accessors, computed keys, static blocks, decorators, private storage
on one canonical class object per declaration; remainder member
decorators/#private brand), aot/host-binding 58 -> 0 (yaml/text data
modules, emitted only when imported), aot/unresolved-name 66 -> 1
(parameter-default captures, named-fn self cell, fnItems in closures,
platform globals implemented in value.rs), tailwind-unknown 63 -> 2
and wf2/unknown-classes 40 -> 0 (loss deferred until cross-module CSS
resolution; undefined unreferenced tokens are --marker, selector-
referenced stay named), host-component-semantics 127 -> 36 (generic
compound-primitive interpreter in surface-node: root state, activation,
open/value gating, portal hoist, cmdk filter, spread on* handlers;
remainder positioning/focus/roving/drag/toast), host-import 142 -> 137
(initTRPC/ripgrep/react-dom-client provided, duplicate registry keys
removed, zustand middleware unshadowed; sharp 61 + named DB/network/
browser/native remainders stay named), dynamic-import 91 -> 84 across
stages (wf1 host namespace resolves, no double count; remainder
non-literal plugin/playwright loading + named partial host). Top
remaining: host-import 137, aot/top-level-destructure 131,
host-component-semantics 36, zod-chain/refine 34, switch 29+29.
NOT verified then: determinism second run, whole bins cargo recheck
(both closed in iteration 5 below).
Losses iteration 5 (2027-01-02, VM recount workers=2 then 1 over
DockFlow a67d168d8, read-only verified, two runs byte-identical
bundle sha f09115bb): **483 total losses** (720 -> 483; T1 450,
T2 33). Root-fixed: aot/top-level-destructure 131 -> 0 (pattern
bound once via bindPattern in shared tmp, array/nested/default/rest/
computed exact, let/var mutex parity), switch 29+29 -> 0 (JS
fallthrough/default-middle/continue/shared CaseBlock scope in both
emitters, strict matching), zod-chain/refine 34 -> 13 (recognisable
predicates to exact JSON Schema; remainder byte-length/cross-field
arithmetic/multi-return validators, source carried, runtime refine
executes exactly), host-import 137 -> 118 (qrcode, ag-psd, exceljs,
cordis, ACP, MCP, pptxgenjs, zxcvbn provided with real semantics;
pdfjs text extraction provided, canvas/TextLayer rendering named;
remainder sharp 61, pg 17, embedded-postgres 6, DB/network/browser/
native named). Functions workspace cargo check clean on VM
(18m33s, -j1). NOT verified: whole components crate cargo check —
single wf2-components crate OOM-killed in 6 GB VM three times, zero
compile errors before kill, desktop SSH down; rerun owed.
Top remaining: host-import 118, dynamic-import 78 across stages,
host-component-semantics 36, wf2/host-binding 24, wf2/host-embed 23,
asset-import 18, namespace-value 17, assign-target 17,
suspense-fallback 16, super 15, zod refine 13, wf1-stub 13.
Losses iteration 6 (2027-01-02, VM recount workers=2 then 1 over
DockFlow a67d168d8, read-only verified, two runs byte-identical
bundle sha b5c8d96d): **346 total losses** (483 -> 346; T1 325,
T2 21). Root-fixed: namespace-value 17 -> 0, namespace-member
5 -> 0, convert/namespace 6 -> 0 (real namespace objects from
star-expanded export resolution; TS namespace objects with live
bindings), super 15 -> 0 (super(args) constructs base at call
point, merge + super member/getter dispatch, static super),
assign-target 17 -> 5 + update-target 7 -> 0 (module let/var
cells are the wf1 mutex statics; remainder closure-capture
assignment), suspense-fallback 16 -> 0 (fallback renders for
pending lazy/promise children; React.lazy cached/suspends),
asset-import 18 -> 0 (side-effect CSS provided as data: app scan
set or node_modules sheet parsed into class/selector tables),
wf1-stub 13 -> 0 (type-only exports erased in IR, no stub),
host-binding 24 -> 23 (provided import-then-export no loss),
dynamic-import 78 -> 52 (one site one loss across stages by
file+specifier; dynamic-imported data files are emitted modules —
the old file+line dedupe had hidden 96 yaml sites as 2).
Components partitioned like wf1 bins: topo-ordered wf2-bin-*
crates (module SCCs atomic, 400 modules / 2.5MB caps; 91 bins at
DockFlow scale) + wf2-rt (support/icons/stubs/child state, one
definition), root facade at the single-crate paths, cross-bin
refs name the owning bin. Driver peak memory: emitted wf2 code
dropped + gc before bundle emit. Whole components workspace
cargo check clean on VM (91 bins + wf2-rt + facade + functions
crates as deps, -j1, exit 0) — first verified whole-components
compile; it exposed and fixed snake-colliding module files
(GroupHeaderActions vs group-header-actions) and style-local
clones of closure-bound names.
Top remaining: host-import 118, dynamic-import 52,
host-component-semantics 36, wf2/host-binding 23, wf2/host-embed
23, zod refine 13, bigint 9, zod max 9, capture-mutation 7,
for-await 7, zod enum 6, instanceof 5, assign-target 5,
jsx-no-hook 5, rest <=2 each named in losses.json.
Losses iteration 7 (2027-01-02, VM recount workers=2 then 1 over
DockFlow a67d168d8, read-only verified, two runs byte-identical
bundle sha 53615e2f): **242 total losses** (346 -> 242; T1 237,
T2 5). Root-fixed: host-component-semantics 36 -> 5 (compound
interpreter owns anchor placement with collision flip/shift,
roving highlight/typeahead, modal focus trap + outside dismiss,
slider/scroll/resizable/dnd drag + keyboard sensors, toast
timer/swipe, form constraint validation, toolbar/menubar roving,
panel height-animation spec; TUI keydown routing + trap Tab +
outside-press; remainder dnd-kit SortableContext/DndContext
pointer sensors/collision 4 + cmdk root 1), host-embed 23 -> 15
(embed content expansion monaco/tiptap/xterm/xyflow lines/nodes;
remainder editor/canvas interaction chrome: monaco 11, xyflow 3,
tiptap 1), zod refine 13 -> 2 (byte-length, cross-field
arithmetic, multi-return validators exact; remainder bounded-JSON
walk x2), zod max 9 -> 0, zod enum 6 -> 0, bigint 9 -> 0
(arbitrary-precision Value::BigInt both emitters + zod),
capture-mutation 7 -> 0 + assign-target 5 -> 0 (capture cells
module-init/namespace/wf2 forward-capture), for-await 7 -> 0
(async iterator protocol, return() cleanup on break/throw),
instanceof 5 -> 0 (prototype chain), jsx-no-hook 5 -> 0
(parameter-default JSX element objects), unresolved-name 1 -> 0.
Functions workspace cargo check clean (10m14s -j1) and whole
components workspace cargo check clean (22m17s -j1), exit 0 both.
Named corners: for-await return() errors suppressed in Drop guard;
instanceof identity by class name/chain; Rune keydown routing is
a surface obligation (TUI implements it).
Remaining exact: host-import 118 (sharp 61 libvips formats, pg 17
wire protocol, embedded-postgres 6, DB/network/browser/native
named per package), dynamic-import 52 (19 non-literal specifiers,
33 partial host namespaces: clipper2 9, pg 6, sharp 5, tauri 7,
harfbuzz 2, seti 2, wisp/mermaid 1 each), wf2/host-binding 23
(vgpu 16 WebGPU, trpc/ai/shaka/jassub/pdfjs partials),
wf2/host-embed 15, host-component-semantics 5, rest <=2 each
(generator/hook-host/ambient-declare/class/tailwind-unknown/
unresolved-import/procedure-raw/zod refine+transform 2 each,
router/child/handler/import-meta/this/zod regex-cycle-lazy 1
each) named in losses.json.
Whole-app link (2027-01-02, VM jobs=1, desktop SSH down): fresh
conversion (17,361 files, 3,437 components in 93 bins, 3,297
procedures, 242 losses, bundle 53615e2f, DockFlow read-only
verified) builds/links one binary — generated `app/` wires
functions-rust + components-rust + server cli/axum surfaces
(clap default, `serve [addr]` axum /rpc + MCP, `procedures`
count; session via SLOP_SESSION_USER / x-slop-session-user,
host obligation). Binary 470,665,424 bytes debug profile
debug=0 at workspace root (without it: 2.54 GB binary, 41 GB
target, >15 min link). Live: `procedures` 3,297 registered /
3,297 mapped (11.1s incl. router-closure init; --help 0.22s,
3,297 procedures), clap `health --output json` executes real
handler (`database:not-configured, ok:false`), serve prints
3,297/3,297 mapped + 3,437 components, POST /rpc/health 64ms,
protected files.list unauthenticated 401 UNAUTHORIZED, unknown
procedure 404, MCP tools/list 3,289 tools, MCP files.delete
gated `_confirm` (not confirmed). Serve RSS 1.7 GB. Root fixes
en route: router()/registry() no longer init_all every module
(ESM closure only — unrelated .dev/client top-level side
effects deadlocked dispatch), driver/emitCrate peak-memory
drops (wf2 OOM), root debug=0 profile. Not verified: release
profile size/startup, confirmed destructive MCP at scale
(fixture proves), live DockFlow view.
Release-perf track (2027-01-02, PLAN.md table): MCP 3,289 vs
3,297 explained — exactly the 8 `mcp.*` transport-namespace
procedures excluded by named policy
(`MCP_TRANSPORT_NAMESPACE`, `mcpExcludedProcedures()` in
server/generate.ts; tools + excluded == procedures, tested),
mirroring the source app's own tool registry; axum/clap carry
all 3,297. `mcp-tools.json` hash-consed (`slop.mcp-tools/2`):
70 MB -> 2,323,170 B, binary 470,665,424 -> 399,967,544 B
(debug), tools/list first call 19.3 s -> 10.2 s, cached
85-102 ms (31.6 MB response). Conversion re-timed: 511.9 s
workers=1, peak RSS 5.05 GB, bundle sha identical
`53615e2f`, read-only verified. Serve ready 7.4 s, RSS
287 MB, /rpc/health median 1.62 ms p95 2.07 ms. Release
opt-level=3 build not completed on the 1.5-CPU-quota VM
(converted bins >10 min each, 198 crates; desktop SSH down);
exact rerun command in PLAN.md. Original runtime not
measurable same-host (incomplete node_modules in the VM
DockFlow checkout).

## 9. Surfaces (`packages/surfaces/`, Rust workspace)

One canonical surface-node tree (`surface-node`: kinds, style,
variants, motion specs, resolve cascade base < breakpoint/container <
dark < data/aria < state, descendant layers, named dropped layers;
one canonical CSS value parser in `resolve.rs` — var()/calc()/clamp()/
color-mix()/light-dark()/oklch()/hsl() — shared by extra-declaration
folding and the runtime inline-style applier, with custom-property
inheritance down the resolved tree).
`surface-rune` is the only crate depending on Rune (pinned rev);
headless snapshot + tree JSON. `surface-tui` renders the same tree in
ratatui (flex, borders, truecolor, focus order, keyboard/mouse
dispatch; px->cells quantisation named). Style mapping is defined in
code (`surface-node` Style + resolve); losses emitted per surface.
Snapshots: `packages/surfaces/snapshots/`.

## 10. Runtime (`packages/runtime/`, Rust workspace)

`slop-runtime`: IR interpreter for verification — dynamic values,
lexical environments, component instances keyed by tree path + hook
index, effects scheduler, dispatch, query cache, virtual timers, host
trait. Deps serde/serde_json only. Known limits named in code (async
suspension, RegExp subset, instanceof, Date). Not the shipped product.

## 11. SDK (`packages/sdk/`)

Declare-once spike: one definition (Counter) projected to five
surfaces; `.df` parameters with dead-parameter rule; tests at
definition; Rust functions; examples counter/counter-v2/todo-v2/
components with generated Rust crates; `packages/sdk/gui/` host/renderer.
No JSX runtime (Patrik 2027-01-01): views are declared as ViewNode
IR data (`packages/sdk/src/v2/view-ir.ts`, `el()`), compiled/projected
to Rust and surfaces via IR, never interpreted on a JS JSX runtime;
`jsx-runtime.ts`/`jsx-dev-runtime.ts` deleted, examples are `.ts`.
Declare-once real for Counter (2027-01-02, PLAN 5): one definition,
same sequence GUI/CLI/API/MCP/TUI trails identical [1,2,7,6], view IR
deep-equal, dead/unknown parameter fails loudly on every surface,
params (step/accent) live on every surface; SDK tests 178 pass.
Limits: gui/ host chrome still React/Vite (component views are IR),
GUI proof via rendered form + client request, not browser click.

## 12. Stitching, eject, incremental, params

Stitch planner + runner (`packages/kernel/src/stitch.ts`, 2027-01-02,
PLAN 4): five seams, capability matrix, seam plan, glue, manifest;
boundary types carry loss tiers; refusal when a seam cannot be
honoured. Runner executes the plan: writes deployment (manifest,
glue, handlers, run.json), spawns callees callee-first, health-checks,
wires seam env, calls through generated client glue, tears down
reverse-order; CLI `stitch run|deploy`. Live proof: TS host -> Python
sidecar/HTTP and Python -> TS, pids verified dead; 45 stitch tests.
Limits: live seams sidecar + service-http; FFI/wasm refuse by name
(built artifact required), container only via explicit command
(no isolation, flagged); generated glue TS/Python, others explicit
command. Eject emits
standalone project (package.json, README, run.sh, manifest) with
`--check`. Incremental translation caches per-file results. Params
reports dead parameters. Schema-hash prevents silent drift.

## 13. Verification and tests

`bun test` (111 test files) is the evidence suite: translator pairs,
taxonomy registry exactness (appendix A), frameworks, corpus,
convert frontend/driver/aot/wf2/host/semantics/clap/giant-compile,
vision architecture boundaries. Cargo tests: `packages/runtime/`,
`packages/surfaces/` crates. Compile-verify + differential corpus (`verify`):
strongest available toolchain checker wins, mode reported; missing
toolchain = skipped and named. Examples: `.dev/.dev/examples/add.py`/`add.ts`,
`.dev/.dev/examples/tsx-rune/Counter.tsx` -> `Counter.rs`.

## 14. Status and audit (2027-01-01)

| Vision element | Reality |
|---|---|
| Canonical IR, 2N adapters | Exists: one canonical IR (§4), PLAN 1 done 2027-01-02 |
| Language = preset (data) | 455 presets, mostly hand-written; spec data presets exist |
| LSP bootstrap | Default path 2027-01-02: add-language live harvest -> draft definition; Rust/Blood/TS proven; IR LSP server generated |
| Non-existing languages | Quire (lang/quire) shipped 2027-01-02: pure definition data, IR->Quire exact, declaration->IR, definition-generated LSP server harvested live via add-language; lexical only, P0 |
| Markup/data/style | Built: Doc IR, taxonomy 455 formats |
| Framework pairs | Built: 498 presets, 4,552 mappings, alias-level |
| Stitching | Planner + runner executed live two-language (sidecar/HTTP); FFI/wasm/container limits named §12 |
| Declare-once SDK | Counter parity GUI/CLI/API/MCP/TUI identical trails, dead-param failure every surface, 178 SDK tests |
| Surface projections | Real: Rune + ratatui same tree; registry -> axum/clap/MCP |
| Eject / incremental | CLI modules built; depth partially verified |
| Whole-app conversion | Proven proof workload (§8 status) |
| Rust/Blood targets | Preset engine + Rust/Blood presets as data; fixture Rust->IR->Blood check/test green (§15) |
| Self-hosting | Measured: self-conversion 472 losses / 3,134 functions, proof slice green (§16) |

Host bindings are preset data (2027-01-02, PLAN 3 partial):
223 packages / 1,252 symbols derived from 160 declarative rows via
generic host-preset engine, deep-equal + 1,923 probes byte-identical
to hand-written table; icon dispatch data, format parsers stay code.
TS/TSX + Rust deep frontends not yet behind preset interface.

Not verified: full test suite on every change (subsets named per
change), eject/incremental depth, pixel-identical shell.

## 15. Rust frontend, preset engine, Blood target

Rust is a source language into the one canonical IR (`slop.ir/1`,
`packages/kernel/src/ir.ts`); every target language is a declarative preset
interpreted by one generic engine. No bespoke per-language emitters.

- `packages/rust-frontend` — syn-based Rust parser lowering to IR
  JSON (full-fidelity typed AST with spans; tree-sitter-rust rejected:
  C grammar build, CST). `packages/kernel/src/convert/rust-frontend.ts` typed wrapper
  (`lowerRustFiles`).
- `packages/kernel/src/convert/preset/preset.ts` — `LanguagePreset`: syntax parameters,
  templates, type/name/derive/operator maps, unsupported constructs
  with reasons. This is the shape LSP bootstrap derives into;
  diagnostics from the target toolchain are the verification oracle.
- `packages/kernel/src/convert/preset/engine.ts` — the one generic emitter; constructs
  a preset cannot express become named losses (`preset/*`).
- `packages/kernel/src/convert/preset/presets/{rust,blood}.ts` — pure data; adding a
  language = a preset object in `preset/index.ts`.
- IR extensions for Rust, defined once in `ir.ts`: `match`, `ref`,
  `deref`, `propagate`, `tuple`, `structLit`, `range`, `cast`, `block`,
  `macro`; `structDecl`, `enumDecl`, `traitDecl`, `implDecl`,
  `typeAlias`, `constDecl`; variant/tuple/or/range/literal patterns;
  ownership (`borrow`/`mut`/`move`) on params; generics and effects
  (`needs`/`fails`).
- Macros (2027-01-02): `vec!`/`matches!`/`format!` expand to neutral
  IR (list literal incl. `vec![v; n]`, match-bool, template parts;
  format spec is T1 `rust/format-spec`); panic/assert family carries
  parsed args rendered by preset `macroMap` templates (Rust verbatim
  form, Blood `assert`/`assert false`, dropped message named
  `preset/macro-<name>`); every other macro classifies by name
  `rust/macro-<name>` (T1, tokens carried). Macro args split at
  top-level token separators, so deeply nested generated code parses;
  bare keyword path segments (`crate::box::`) rewrite to raw idents.
  Control-flow expressions (loop/while/for/break-value), if-let and
  while-let (match desugar, branch tails carried), slice/const
  patterns, union/extern-crate/trait-alias items lower; async/unsafe/
  try blocks, yield, let-in-value-position are T1 named
  (`rust/async-block`, `rust/unsafe`, `rust/try-block`, `rust/yield`,
  `rust/let-expr`). Empty statements (`;;`) lower to nothing.
- Named losses, never silent: `rust/lifetime` (erased, targets
  re-derive), `rust/macro-<name>`, `rust/let-else`,
  `rust/array-repeat`, `rust/mod-file`, `rust/pattern-macro-<name>`,
  `rust/expr-verbatim` / `rust/pattern-verbatim` /
  `rust/item-verbatim` / `rust/foreign-mod` (T2).
- Boundary: `packages/kernel/src/convert/aot/` is semantic lowering (dynamic `Value`)
  for untyped TS, not surface-syntax emission. Unifying = AOT emitter
  becomes Rust preset + named semantic-lowering layer. Future work,
  named so the two are not mistaken for one definition.

Blood (anomalyco/blood) is a preset, not a bespoke emitter. Toolchain
pin: Blood 0.0.30 (`#b47e811c`), linux-x86_64; install script inspected
before running (SHA-256 fail-closed), archive verified against
`SHA256SUMS.txt` before extraction; syntax from bundled guide/skill,
verified by probing `blood check`.

Rust -> Blood mapping (preset data): `a::b::C` -> `a.b.C`;
`let mut x` -> `let x`; `&T` param -> `T`, `&mut T` -> `mut x: T`,
`T` -> `move x: T`; `&self`/`&mut self` -> `self_: T`/`mut self_: T`
(`self` is a keyword); inherent impl -> `pub fn T.m(self_: T, ...)`;
`impl Trait for T` unchanged (verified 0.0.30); `String`/`&str` ->
`str`; `usize`/`isize`/`char` -> `u64`/`i64`/`u32`;
`HashMap`/`HashSet` -> `Map`/`Set`; `Some(x)`/`None` ->
`Option.Some(x)`/`Option.None`; derive Clone/Copy/Debug/PartialEq ->
`@derive(Copy, Show, Eq)`; `x as u64` -> `x.to_u64()`; lifetimes
erased (`rust/lifetime`), unexpanded macros `preset/macro-<name>`,
`dyn Trait` `preset/dyn-trait`, slice patterns
`preset/slice-pattern` (Blood has none). `use` paths qualify at use
sites from the module's use statements (Blood has no imports; Rust
re-emits the `use` line); glob/bare imports name `preset/use`.
Effects derivation (2027-01-02, from the canonical rustDefinition
rows in `rust-frontend.ts`): `Result<T, E>` return -> Blood
`-> T fails { E }` with `Ok(x)`/`Err(e)` returns unwrapped to
value/`fail e` and `?` propagating; host-prefix paths
(`std::fs::` etc.) -> `needs { std.sys.Fs }` via preset `needsMap`
(unmapped effect, e.g. `net`, names `preset/needs`). Syntactic only:
Result aliases and re-exported host paths are not seen. Async fns:
Rust re-emits `async`, Blood names `preset/async`.

Value/rt port slice (2027-01-02): the Blood preset carries a runtime
prelude as data (`prelude`/`preludeProvides` in the bloodDefinition
emit table), emitted only when a module references `Value`/`rt`.
Slice: `Value` enum (Undefined/Null/Bool/Num/Str/Array/Object),
constructors, `truthy`/`to_num`/`to_string_js`/`type_of`/`get`/`set`/
index/keys/iter/strict+loose eq, `Rt` arg/arithmetic/compare/global/
call_method (Math + Number dispatch)/call_value/await_value.
Named remainder: value semantics (Array/Object clone on assignment,
unlike Rust `Arc<Mutex>` shared mutation), no Func/Promise variants
(closures as values, `Value.call` traps), host dispatch beyond
Math/Number, `Value.from` f64 only, JSON/host surfaces absent.
Whole-app Blood still needs that remainder plus per-module
`blood check` as oracle.

Proof (2027-01-01, extended 2027-01-02, Blood 0.0.30): fixture
`.dev/tests/fixtures/rust-blood/shapes.rs` (struct, enum data, trait,
inherent + trait impl, match, borrow, `Option`, `Result`->fails,
vec/matches/format/assert_eq expansion, if-let, panic): Rust -> IR
zero losses -> Blood passes `blood check` + `blood test`, only loss
`preset/macro-panic` (message); Rust -> IR -> Rust compiles and
runs, identical assertions. A real converted runtime-dependent
module (DockFlow functions-rust `backoff_seconds.rs` body verbatim in
the test) lowers and emits with zero losses at both stages and
passes `blood check` + `blood test` against the prelude slice
(backoff 1->5, 3->20, 10->300). `.dev/tests/convert-rust-blood.test.ts`
(8 tests) reproduces all of it; Blood legs skip with named warning
when the toolchain is absent.

Corpus readiness (converted DockFlow Rust functions tree,
`.dev/scripts/corpus-rust.ts --jobs 2`, deterministic: identical
output on rerun). 2027-01-01 tree: 17,358 files, 83.2% zero T2.
2027-01-02 tree (functions-rust, `__slop/` excluded): 15,516 files;
before this slice 88.09% zero T2 (13,668), `rust/macro` 83,295,
`rust/expr` 5,511 T2; after: **99.98% zero T2 (15,513/15,516)**,
macros expanded vec 75,337 / matches 25,972 / format 777 / panic
4,483 with zero unexpanded, remaining unhandled only
`rust/mod-file` 15,516 (T1, corpus lowers each file as its own
module), `rust/lifetime` 4, `rust/parse-error` 3 (the 3 non-zero-T2
files). Handled-expression totals are not comparable across the
slice (macro arguments are now visited: 11,909,281 -> 13,877,666).
Next: prelude remainder (Func/Promise, shared mutation, host
dispatch), per-module `blood check` as oracle over the corpus.

## 16. Self-hosting (slop rewrites slop)

Inventory (2027-01-01, main `7aa5c80`): 492 tracked files, ~300k
lines incl. .dev data. `packages/kernel/src/langs` 48 files / 135,008 LOC (data
tables); `packages/kernel/src/convert` 57 / 22,498; translator core ~30 / 26,887;
`sdk` 111 / ~20,900; `runtime`+`surfaces` Rust 23 / 8,089; tests
~110 / ~24,000. TypeScript 307 files / 222,073 LOC, TSX 11 / 2,477,
Rust 42 / 18,147. Only runtime dependency `oxc-parser`. Host surface
used: `node:fs` (30 files), `node:path` (23), crypto/os/fs-promises/
readline/child_process/events/url; Bun APIs `Bun.spawn` (8),
`Bun.serve` (5), stdin/file/which; `process.*`. Hard parts:
`Bun.spawn`/`Bun.serve`, `oxc-parser` becoming a direct Rust crate
dependency, size of `packages/kernel/src/langs` tables.

Self-conversion measured (2027-01-01): slop converted a read-only
snapshot of itself, exit 2, 196 s, 79 MB output, 406 `.rs` files;
315 files / 224,989 lines in, 321 modules, 3,134 functions, 18
components; **472 losses (467 T1, 5 T2)**. Cargo check: converted
.dev/examples/sdk bins clean; scripts and kernel part bins (21 MB
converted `packages/kernel/src/langs` tables) timed out 240 s/bin under load, zero
error lines — whole converted slop cargo check not verified.

Gap list ranked: `aot/regex` 123, `aot/unresolved-name` 96,
`convert/class` 49, unknown Tailwind classes 83, `aot/super` 18,
host-import 15, accessor 15, switch-continue 12, dynamic-import 14,
for-await/generator 7, tagged-template 5, parse-error 4.
Proof slice: `.dev/tests/convert-selfhost.test.ts` converts real
`packages/kernel/src/schema-hash.ts` to Rust, cargo-runs it, `canonicalJson`/
`semanticHash`/`artifactHash` byte-identical to TS original — the
differential pattern every subsystem must pass before replacement.

Fixpoint plan (sequencing in PLAN item 7): stage 0 TS slop converts
slop snapshot; stage 1 converted Rust slop, same CLI, byte-identical
corpus outputs; stage 2 stage 1 converts same snapshot again,
fixpoint = byte-identical output. Prerequisites in order: host
bindings for `Bun.spawn`/`Bun.serve`/readline/streaming; oxc as
crate; loss classes closed (regex + unresolved-name first, 219/472);
data-table emission as static data; CLI parity (argv, exit codes
0/2/1, JSON summary byte-identical); differential corpus gate, no
test deleted to pass. Stage-1 Rust slop is exactly the Rust->Blood
workload; no separate mechanism.

## Appendix A. Taxonomy registry (455 formats)

Generated from `packages/kernel/src/taxonomy.ts`; test enforces exact coverage.

| id | name | category | status |
|---|---|---|---|
| typescript | TypeScript | language | implemented |
| javascript | JavaScript | language | implemented |
| python | Python | language | implemented |
| rust | Rust | language | implemented |
| go | Go | language | implemented |
| java | Java | language | implemented |
| csharp | C# | language | implemented |
| php | PHP | language | implemented |
| ruby | Ruby | language | implemented |
| haskell | Haskell | language | implemented |
| elixir | Elixir | language | implemented |
| lua | Lua | language | implemented |
| sql | SQL | query | implemented |
| c | C | language | implemented |
| cpp | C++ | language | implemented |
| zig | Zig | language | implemented |
| dart | Dart | language | implemented |
| scala | Scala | language | implemented |
| kotlin | Kotlin | language | spec |
| swift | Swift | language | spec |
| r | R | language | implemented |
| perl | Perl | language | implemented |
| julia | Julia | language | implemented |
| ocaml | OCaml | language | implemented |
| matlab | MATLAB | language | implemented |
| wolfram | Wolfram Language | language | implemented |
| prolog | Prolog | language | implemented |
| smalltalk | Smalltalk | language | implemented |
| apl | APL | language | implemented |
| graphql | GraphQL | schema | implemented |
| protobuf | Protocol Buffers | schema | implemented |
| thrift | Apache Thrift | schema | implemented |
| arm64 | ARM64 Assembly | hardware | implemented |
| riscv | RISC-V Assembly | hardware | implemented |
| x86-64 | x86-64 Assembly | hardware | implemented |
| rescript | ReScript | language | implemented |
| abap | ABAP | language | implemented |
| actionscript | ActionScript | language | implemented |
| ada | Ada | language | implemented |
| algol | ALGOL | language | implemented |
| angelscript | AngelScript | language | implemented |
| apex | Apex | language | implemented |
| applescript | AppleScript | language | implemented |
| assembly | Assembly | language | implemented |
| ats | ATS | language | implemented |
| austral | Austral | language | implemented |
| ballerina | Ballerina | language | implemented |
| basic | BASIC | language | implemented |
| bend | Bend | language | implemented |
| bqn | BQN | language | implemented |
| c3 | C3 | language | implemented |
| carbon | Carbon | language | implemented |
| carp | Carp | language | implemented |
| ceylon | Ceylon | language | implemented |
| chapel | Chapel | language | implemented |
| clarion | Clarion | language | implemented |
| clojure | Clojure | language | implemented |
| clojurescript | ClojureScript | language | implemented |
| cobol | COBOL | language | implemented |
| coffeescript | CoffeeScript | language | implemented |
| common-lisp | Common Lisp | language | implemented |
| cone | Cone | language | implemented |
| crystal | Crystal | language | implemented |
| cyclone | Cyclone | language | implemented |
| d | D | language | implemented |
| dbase | dBASE | language | implemented |
| delphi | Delphi / Object Pascal | language | implemented |
| dylan | Dylan | language | implemented |
| eiffel | Eiffel | language | implemented |
| elm | Elm | language | implemented |
| emacs-lisp | Emacs Lisp | language | implemented |
| erlang | Erlang | language | implemented |
| factor | Factor | language | implemented |
| flix | Flix | language | implemented |
| forth | Forth | language | implemented |
| fortran | Fortran | language | implemented |
| fsharp | F# | language | implemented |
| futhark | Futhark | language | implemented |
| gdscript | GDScript | language | implemented |
| gleam | Gleam | language | implemented |
| gml | GameMaker Language | language | implemented |
| grain | Grain | language | implemented |
| groovy | Groovy | language | implemented |
| hack | Hack | language | implemented |
| harbour | Harbour | language | implemented |
| hare | Hare | language | implemented |
| haxe | Haxe | language | implemented |
| holyc | HolyC | language | implemented |
| hy | Hy | language | implemented |
| inko | Inko | language | implemented |
| io | Io | language | implemented |
| j | J | language | implemented |
| jakt | Jakt | language | implemented |
| janet | Janet | language | implemented |
| k | K | language | implemented |
| kap | Kap | language | implemented |
| koka | Koka | language | implemented |
| livecode | LiveCode | language | implemented |
| livescript | LiveScript | language | implemented |
| lobster | Lobster | language | implemented |
| logo | Logo | language | implemented |
| llvm-ir | LLVM IR | language | implemented |
| mercury | Mercury | language | implemented |
| miranda | Miranda | language | implemented |
| mlir | MLIR | language | implemented |
| modula-2 | Modula-2 | language | implemented |
| modula-3 | Modula-3 | language | implemented |
| mojo | Mojo | language | implemented |
| moonscript | MoonScript | language | implemented |
| mumps | MUMPS / M | language | implemented |
| nemerle | Nemerle | language | implemented |
| newspeak | Newspeak | language | implemented |
| nim | Nim | language | implemented |
| oberon | Oberon | language | implemented |
| objective-c | Objective-C | language | implemented |
| objective-cpp | Objective-C++ | language | implemented |
| odin | Odin | language | implemented |
| onyx | Onyx | language | implemented |
| pascal | Pascal | language | implemented |
| pike | Pike | language | implemented |
| pl-i | PL/I | language | implemented |
| pony | Pony | language | implemented |
| postscript | PostScript | language | implemented |
| purescript | PureScript | language | implemented |
| q | q (kdb+) | language | implemented |
| racket | Racket | language | implemented |
| raku | Raku | language | implemented |
| reason | Reason | language | implemented |
| rebol | REBOL | language | implemented |
| red | Red | language | implemented |
| ring | Ring | language | implemented |
| roc | Roc | language | implemented |
| rpg | RPG | language | implemented |
| scheme | Scheme | language | implemented |
| scratch | Scratch | language | implemented |
| seed7 | Seed7 | language | implemented |
| self | Self | language | implemented |
| shen | Shen | language | implemented |
| simula | Simula | language | implemented |
| sml | Standard ML | language | implemented |
| snobol | SNOBOL | language | implemented |
| supercollider | SuperCollider | language | implemented |
| tcl | Tcl | language | implemented |
| terra | Terra | language | implemented |
| uiua | Uiua | language | implemented |
| unison | Unison | language | implemented |
| v | V | language | implemented |
| vala | Vala | language | implemented |
| vale | Vale | language | implemented |
| vba | VBA | language | implemented |
| verse | Verse | language | implemented |
| vimscript | Vimscript | language | implemented |
| visual-basic | Visual Basic | language | implemented |
| webassembly-text | WebAssembly Text | language | implemented |
| whiley | Whiley | language | implemented |
| wren | Wren | language | implemented |
| xojo | Xojo | language | implemented |
| xtend | Xtend | language | implemented |
| yorick | Yorick | language | implemented |
| ampl | AMPL | language | implemented |
| axiom | Axiom / FriCAS | language | implemented |
| gams | GAMS | language | implemented |
| gap | GAP | language | implemented |
| gauss | GAUSS | language | implemented |
| magma | Magma | language | implemented |
| maple | Maple | language | implemented |
| maxima | Maxima | language | implemented |
| minizinc | MiniZinc | language | implemented |
| opl | OPL | language | implemented |
| ox | Ox | language | implemented |
| pari-gp | PARI/GP | language | implemented |
| sage | SageMath | language | implemented |
| sas | SAS | language | implemented |
| scilab | Scilab | language | implemented |
| singular | Singular | language | implemented |
| spss | SPSS Syntax | language | implemented |
| stata | Stata | language | implemented |
| cuda | CUDA C++ | language | implemented |
| glsl | GLSL | language | implemented |
| hlsl | HLSL | language | implemented |
| metal | Metal Shading Language | language | implemented |
| opencl | OpenCL C | language | implemented |
| spir-v | SPIR-V | language | implemented |
| wgsl | WGSL | language | implemented |
| aiken | Aiken | language | implemented |
| cadence | Cadence | language | implemented |
| cairo | Cairo | language | implemented |
| clarity | Clarity | language | implemented |
| fe | Fe | language | implemented |
| func | FunC | language | implemented |
| huff | Huff | language | implemented |
| leo | Leo | language | implemented |
| michelson | Michelson | language | implemented |
| move | Move | language | implemented |
| noir | Noir | language | implemented |
| pact | Pact | language | implemented |
| scilla | Scilla | language | implemented |
| solidity | Solidity | language | implemented |
| tact | Tact | language | implemented |
| vyper | Vyper | language | implemented |
| yul | Yul | language | implemented |
| choicescript | ChoiceScript | language | implemented |
| dialog | Dialog | language | implemented |
| inform | Inform 7 | language | implemented |
| ink | Ink | language | implemented |
| renpy | Ren'Py | language | implemented |
| squirrel | Squirrel | language | implemented |
| tads | TADS | language | implemented |
| yarn | Yarn Spinner | language | implemented |
| zil | ZIL | language | implemented |
| abc-notation | ABC Notation | markup | implemented |
| asciidoc | AsciiDoc | markup | implemented |
| bbcode | BBCode | markup | implemented |
| creole | Creole | markup | implemented |
| dita | DITA | markup | implemented |
| docbook | DocBook | markup | implemented |
| graphviz-dot | Graphviz DOT | markup | implemented |
| html | HTML | markup | implemented |
| jupyter | Jupyter Notebook | markup | implemented |
| latex | LaTeX | markup | implemented |
| lilypond | LilyPond | markup | implemented |
| markdown | Markdown | markup | implemented |
| mathml | MathML | markup | implemented |
| mdx | MDX | markup | implemented |
| mermaid | Mermaid | markup | implemented |
| musicxml | MusicXML | markup | implemented |
| org | Org Mode | markup | implemented |
| plantuml | PlantUML | markup | implemented |
| pod | POD | markup | implemented |
| quarto | Quarto | markup | implemented |
| restructuredtext | reStructuredText | markup | implemented |
| rmarkdown | R Markdown | markup | implemented |
| rtf | Rich Text Format | markup | implemented |
| smil | SMIL | markup | implemented |
| svg | SVG | markup | implemented |
| tex | TeX | markup | implemented |
| textile | Textile | markup | implemented |
| typst | Typst | markup | implemented |
| wikitext | Wikitext | markup | implemented |
| xhtml | XHTML | markup | implemented |
| xml | XML | markup | implemented |
| astro | Astro | template | implemented |
| blade | Blade | template | implemented |
| ejs | EJS | template | implemented |
| erb | ERB | template | implemented |
| freemarker | FreeMarker | template | implemented |
| haml | Haml | template | implemented |
| handlebars | Handlebars | template | implemented |
| jinja | Jinja | template | implemented |
| liquid | Liquid | template | implemented |
| mustache | Mustache | template | implemented |
| nunjucks | Nunjucks | template | implemented |
| pug | Pug | template | implemented |
| razor | Razor | template | implemented |
| slim | Slim | template | implemented |
| smarty | Smarty | template | implemented |
| svelte | Svelte | template | implemented |
| thymeleaf | Thymeleaf | template | implemented |
| twig | Twig | template | implemented |
| velocity | Velocity | template | implemented |
| vue | Vue SFC | template | implemented |
| xslt | XSLT | template | implemented |
| bson | BSON | data | implemented |
| cbor | CBOR | data | implemented |
| csv | CSV | data | implemented |
| edn | EDN | data | implemented |
| hjson | HJSON | data | implemented |
| ini | INI | data | implemented |
| json | JSON | data | implemented |
| json5 | JSON5 | data | implemented |
| jsonc | JSONC | data | implemented |
| json-lines | JSON Lines | data | implemented |
| kdl | KDL | data | implemented |
| messagepack | MessagePack | data | implemented |
| properties | Java Properties | data | implemented |
| ron | RON | data | implemented |
| toml | TOML | data | implemented |
| tsv | TSV | data | implemented |
| yaml | YAML | data | implemented |
| asn1 | ASN.1 | schema | implemented |
| avro | Apache Avro | schema | implemented |
| capnproto | Cap'n Proto | schema | implemented |
| flatbuffers | FlatBuffers | schema | implemented |
| json-schema | JSON Schema | schema | implemented |
| openapi | OpenAPI | schema | implemented |
| relaxng | RELAX NG | schema | implemented |
| xml-schema | XML Schema | schema | implemented |
| cypher | Cypher | query | implemented |
| datalog | Datalog | query | implemented |
| flux | Flux | query | implemented |
| iso-gql | GQL (ISO graph query) | query | implemented |
| gremlin | Gremlin | query | implemented |
| hiveql | HiveQL | query | implemented |
| jmespath | JMESPath | query | implemented |
| jq | jq | query | implemented |
| jsonpath | JSONPath | query | implemented |
| kql | Kusto Query Language | query | implemented |
| logql | LogQL | query | implemented |
| lucene | Lucene Query Syntax | query | implemented |
| pig-latin | Pig Latin | query | implemented |
| pl-pgsql | PL/pgSQL | query | implemented |
| pl-sql | PL/SQL | query | implemented |
| promql | PromQL | query | implemented |
| soql | SOQL | query | implemented |
| sparql | SPARQL | query | implemented |
| t-sql | Transact-SQL | query | implemented |
| xpath | XPath | query | implemented |
| xquery | XQuery | query | implemented |
| mongodb-aggregation | MongoDB Aggregation | query | implemented |
| elasticsearch-dsl | Elasticsearch Query DSL | query | implemented |
| yq | yq | query | implemented |
| ansible | Ansible YAML | config | implemented |
| cedar | Cedar | config | implemented |
| cue | CUE | config | implemented |
| dhall | Dhall | config | implemented |
| dockerfile | Dockerfile | config | implemented |
| dotenv | dotenv | config | implemented |
| editorconfig | EditorConfig | config | implemented |
| gitignore | gitignore | config | implemented |
| hcl | HCL / Terraform | config | implemented |
| jsonnet | Jsonnet | config | implemented |
| nginx-config | nginx Configuration | config | implemented |
| nickel | Nickel | config | implemented |
| nix | Nix | config | implemented |
| pkl | Pkl | config | implemented |
| puppet | Puppet | config | implemented |
| rego | Rego | config | implemented |
| sentinel | Sentinel | config | implemented |
| ssh-config | SSH Config | config | implemented |
| systemd-unit | systemd Unit | config | implemented |
| bazel | Bazel BUILD | build | implemented |
| cmake | CMake | build | implemented |
| gradle | Gradle | build | implemented |
| just | justfile | build | implemented |
| makefile | Makefile | build | implemented |
| meson | Meson | build | implemented |
| ninja | Ninja | build | implemented |
| starlark | Starlark | build | implemented |
| awk | AWK | shell | implemented |
| bash | Bash | shell | implemented |
| batch | Batch / cmd.exe | shell | implemented |
| elvish | Elvish | shell | implemented |
| expect | Expect | shell | implemented |
| fish | fish | shell | implemented |
| ksh | KornShell | shell | implemented |
| nushell | Nushell | shell | implemented |
| oil | Oil / OSH | shell | implemented |
| posix-shell | POSIX Shell | shell | implemented |
| powershell | PowerShell | shell | implemented |
| sed | sed | shell | implemented |
| tcsh | tcsh | shell | implemented |
| xonsh | xonsh | shell | implemented |
| zsh | Zsh | shell | implemented |
| css | CSS | stylesheet | implemented |
| less | Less | stylesheet | implemented |
| postcss | PostCSS | stylesheet | implemented |
| sass | Sass (indented) | stylesheet | implemented |
| scss | SCSS | stylesheet | implemented |
| stylus | Stylus | stylesheet | implemented |
| amaranth | Amaranth HDL | hardware | implemented |
| bluespec | Bluespec SystemVerilog | hardware | implemented |
| chisel | Chisel | hardware | implemented |
| gdsii | GDSII | hardware | implemented |
| kicad | KiCad Schematic/PCB | hardware | implemented |
| lef | LEF | hardware | implemented |
| liberty | Liberty | hardware | implemented |
| sdc | Synopsys Design Constraints | hardware | implemented |
| spice | SPICE | hardware | implemented |
| spinalhdl | SpinalHDL | hardware | implemented |
| systemc | SystemC | hardware | implemented |
| systemverilog | SystemVerilog | hardware | implemented |
| verilog | Verilog | hardware | implemented |
| vhdl | VHDL | hardware | implemented |
| acl2 | ACL2 | proof | implemented |
| agda | Agda | proof | implemented |
| alloy | Alloy | proof | implemented |
| b-method | B Method | proof | implemented |
| boogie | Boogie | proof | implemented |
| coq | Coq / Rocq | proof | implemented |
| dafny | Dafny | proof | implemented |
| dedukti | Dedukti | proof | implemented |
| event-b | Event-B | proof | implemented |
| fstar | F* | proof | implemented |
| frama-c | Frama-C | proof | implemented |
| hol-light | HOL Light | proof | implemented |
| idris | Idris | proof | implemented |
| isabelle | Isabelle/HOL | proof | implemented |
| k-framework | K Framework | proof | implemented |
| lambdapi | Lambdapi | proof | implemented |
| lean | Lean | proof | implemented |
| liquid-haskell | Liquid Haskell | proof | implemented |
| maude | Maude | proof | implemented |
| prism | PRISM | proof | implemented |
| promela | Promela | proof | implemented |
| pvs | PVS | proof | implemented |
| smtlib | SMT-LIB | proof | implemented |
| smv | SMV | proof | implemented |
| spark | SPARK | proof | implemented |
| tla | TLA+ | proof | implemented |
| twelf | Twelf | proof | implemented |
| viper | Viper | proof | implemented |
| why3 | Why3 | proof | implemented |
| z-notation | Z Notation | proof | implemented |
| abe05 | 05AB1E | esoteric | implemented |
| arnoldc | ArnoldC | esoteric | implemented |
| befunge | Befunge | esoteric | implemented |
| binary-lambda | Binary Lambda Calculus | esoteric | implemented |
| brainfuck | Brainfuck | esoteric | implemented |
| chef | Chef | esoteric | implemented |
| chicken | Chicken | esoteric | implemented |
| cjam | CJam | esoteric | implemented |
| emojicode | Emojicode | esoteric | implemented |
| false | FALSE | esoteric | implemented |
| golfscript | GolfScript | esoteric | implemented |
| grass | Grass | esoteric | implemented |
| hq9 | HQ9+ | esoteric | implemented |
| husk | Husk | esoteric | implemented |
| intercal | INTERCAL | esoteric | implemented |
| jelly | Jelly | esoteric | implemented |
| kipple | Kipple | esoteric | implemented |
| lazy-k | Lazy K | esoteric | implemented |
| lolcode | LOLCODE | esoteric | implemented |
| ook | Ook! | esoteric | implemented |
| pyth | Pyth | esoteric | implemented |
| rockstar | Rockstar | esoteric | implemented |
| shakespeare | Shakespeare Programming Language | esoteric | implemented |
| snusp | SNUSP | esoteric | implemented |
| trumpscript | TrumpScript | esoteric | implemented |
| underload | Underload | esoteric | implemented |
| unlambda | Unlambda | esoteric | implemented |
| vyxal | Vyxal | esoteric | implemented |
| whitespace | Whitespace | esoteric | implemented |
| bibtex | BibTeX | markup | implemented |
| d2 | D2 | markup | implemented |
| plist | Property List | data | implemented |
| icalendar | iCalendar | data | implemented |
| vcard | vCard | data | implemented |
| geojson | GeoJSON | data | implemented |
| kml | KML | markup | implemented |
| gpx | GPX | markup | implemented |
| asyncapi | AsyncAPI | schema | implemented |
| parquet-schema | Parquet Schema | schema | implemented |
| regex-pcre | PCRE Regex | regex | implemented |
| regex-js | JavaScript RegExp | regex | implemented |
| regex-python | Python Regex | regex | implemented |
| regex-rust | Rust Regex | regex | implemented |
| regex-go | Go Regexp | regex | implemented |
| regex-re2 | RE2 Regex | regex | implemented |
| ebnf | EBNF | grammar | implemented |
| peg | PEG | grammar | implemented |
| antlr | ANTLR | grammar | implemented |
| tree-sitter | tree-sitter | grammar | implemented |
| midi | MIDI | markup | implemented |
| malbolge | Malbolge | esoteric | implemented |
| piet | Piet | esoteric | implemented |

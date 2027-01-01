# One conversion: DockFlow -> Rust stack via slop

Proof workload for the vision (docs/VISION.md), not the product.
DockFlow is the evidence; the generic core/presets/projections are slop.

Patrik, 2027-01-01: do not touch the DockFlow repo; slop may be touched.
Months-long phased migration is rejected. The deliverable is ONE conversion:
one command reads the whole DockFlow tree (read-only) and emits the Rust-stack
app. Re-running the command re-converts; there is no hand-maintained fork.

## Constraints carried from 2026-12-28 (still binding)
- Existing TSX/TS stays as written; minimal/ideally no rewrite; same look
  and behaviour is the target, verified, never asserted.
- Compiled app is Rust. No generated TypeScript app. No embedded JS engine.
- Unsupported constructs are named refusals/losses with file:line, never
  silent rewrites. A conversion with named losses must say so in its report;
  it must not claim parity it did not verify.

## Root design decision (Rommie, 2027-01-01)
Static per-component Rust codegen cannot carry DockFlow's closures, custom
hooks, external stores and 3,110 procedures in one conversion. So the
conversion target is a canonical IR bundle plus a Rust runtime:

- Front-end lowers every .ts/.tsx file once into IR: modules, components,
  expressions, statements, JSX trees, hooks, effects, handlers, styles.
  Closures become IR functions with captured environments. This is our IR,
  executed by our Rust runtime — not JavaScript and not a JS engine.
- One Rust runtime executes the bundle: dynamic values, component instances
  keyed by tree path + hook index, effects scheduler, dispatch.
- Surfaces render the same IR tree: Rune native/web GUI (one pinned adapter
  crate), ratatui TUI, clap CLI and MCP/API from the procedure registry,
  axum server executing procedure bodies through the same runtime with
  host bindings for DB/auth/fs.
- Host bindings are the only hand-written Rust surface: stores, tRPC/query
  cache, i18n, icons, embeds (Monaco/Tiptap/xterm/dockview/Three/xyflow as
  named embed nodes), DB, auth. Everything else is derived from the bundle.
- Pure functions may additionally static-codegen to Rust later; that is an
  optimisation, not a prerequisite, and not part of this conversion gate.

## Canonical IR (single definition; everything derives from it)
Schema `slop.convert/1`, JSON bundle:
- `modules[]`: id (path), imports[{name, from, kind}], exports[], body[]
- `components[]`: id, module, name, props[], hooks[], render (stmt/expr tree)
- `functions[]`: id, module, name, params[], body[], async, generator
- `procedures[]`: id (router path), kind query|mutation, input schema (from
  Zod), auth, body function id
- `styles`: resolved style declarations per node (Tailwind + inline + theme
  tokens); class strings do not survive as the source of truth
- `losses[]`: {tier, construct, file, line, message} — the refusal report
Expression/statement nodes are tagged objects `{k: "...", ...}`; the exact
tag set is defined once in `src/convert/ir.ts` (track A) and mirrored by the
Rust runtime's serde types (track B). Changing a tag means changing that one
definition and regenerating mirrors, never hand-editing both sides.

## Done means
1. `bun src/cli.ts convert <dockflow-path> --out <dir>` completes over the
   whole tree without hanging, in one run.
2. It emits: IR bundle, Rust workspace (runtime + surfaces + server + CLI),
   and a loss report naming every construct not converted exactly.
3. The emitted Rust builds (`cargo check` minimum, `cargo build` target).
4. At least one real DockFlow screen renders from the bundle (Rune headless
   snapshot or TUI snapshot) and is compared against the current client;
   differences are named, not hidden.
5. DockFlow repo untouched: verified by `git status` clean before/after.

## Two workflows, one primitive (Patrik, 2027-01-01)
The architecture is two workflows built on one primitive. The primitive is
the shared lowering: TS/TSX -> canonical IR -> Rust emission. Both workflows
are that primitive pointed at different inputs; neither is a separate system.

- Workflow 1 — functions to Rust: convert all TS functions to Rust source.
  Output is a repo/tree that is Rust functions (.rs) with TSX components
  (.tsx, unchanged). This is a source transformation, re-runnable, and the
  resulting tree is the new source of truth for functions.
- Workflow 2 — components to full Rust: compile the TSX components, against
  the Rust functions from workflow 1, to full Rust: component structs/state,
  handlers, Rune/TUI rendering, server/CLI/MCP from the same registry.
  Output is the shipped Rust app; no TS remains in it.

The IR interpreter runtime is a verification tool for both workflows
(differential semantics vs the original), not the shipped product.
AOT Rust emission is therefore required, not an optional optimisation.

## One registry for functions (Patrik, 2027-01-01)
Rust functions from Workflow 1 register once in one canonical registry
(name, input/output schema, auth, effects, description). Server API
(axum routes), MCP tools, and CLI commands (clap) are all derived
projections of that registry. A hand-maintained parallel list for any
surface is a second definition and a design defect. Same for components:
the same TSX components compile to Rune GUI and ratatui TUI from the one
primitive, with per-surface losses named.

## Fidelity bar (Patrik, 2027-01-01)
Rune UI must be identical to the React UI: same layout, colours, spacing,
typography, borders, states. Proof is screenshot + element-tree diff against
the current client on the same screen/data; differences are defects or named
losses with counts, never "close enough". Style losses (properties, values,
CSS variables, variants) are therefore conversion defects to close, ranked
by files/screens affected.
Ratatui TUI must be as close to the React UI as terminal cells allow: same
structure, proportions, colours (truecolor), borders, focus order and
keyboard behaviour; quantisation and dropped effects (shadow/blur/motion)
are named per-surface losses.

## Layout (Patrik, 2027-01-01 17:30 CET)
Converted `.rs` functions replace `.ts` in place: `foo.ts` becomes
`foo.rs` in the same directory, `.tsx` components stay unchanged beside
their emitted `.rs`, one tree. Generated support (crate facades, bin
crates, registry, host bindings, init tables) lives only under
`__slop/` at the converted tree root; the root `Cargo.toml` is the
converted app manifest (`lib` at `__slop/lib.rs`). Bin crates under
`__slop/crates/` declare in-place modules flat with `#[path]` and
re-export them at their canonical `crate::<path>`, so module paths are
unchanged by partitioning. The one exception is a stem collision
(`foo.ts` + `foo.tsx` in one directory cannot both be `foo.rs`): the
later module is emitted as `<stem>.<ext>.rs` beside it and named as an
`aot/inplace-collision` loss.

## Framing (Patrik, 2027-01-01 19:19 CET)
This conversion is the proof workload for the original vision —
universal transpiler, any language incl. non-existing, presets,
LSP bootstrap, declare-once IR, GUI/CLI/TUI/MCP/API parity — not the
product. Separation: generic core (canonical IR, lowering/emission
primitive, surface + registry derivation) must stay language-agnostic;
TS/TSX frontend and Rust/Rune/ratatui/clap/axum emitters are presets;
DockFlow-specific knowledge belongs in host bindings and fixtures,
never in the core. Anything that only works for DockFlow is a named
defect against that separation.

## Status (2027-01-01, integration round 4, on main)
One command converts whole DockFlow read-only: 17,361 files, 3,238
components, 3,297 procedures, 9,592 named losses (T1 9,552 / T2 40),
deterministic re-run byte-identical. All 35 function bins + root facade
cargo-check clean. Whole components crate OOMs rustc in the 6 GB VM
(chunk evidence only). Identical-to-React not yet proven: PanelLoading
pixel diff 95.50% exact / 97.65% within 8/255 (rest React vs hover
Rune, pre-type-scale-fix); same-state diff still owed. Remaining top
losses: style-value, dynamic-class, host-import (drizzle execution,
sharp, motion playback, embeds), host-binding, wf2 async suspension.

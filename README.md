# slop

Verified, polyglot, declare-once meta-framework. **Vision:
[docs/VISION.md](docs/VISION.md)** — stitch definitions across
languages into one system, transform any language to anything
(including non-existing languages: a language is a preset, data, not
toolchain code, bootstrapped from its LSP), project one package to
GUI/TUI/CLI/API/DB/MCP, and prove every transform: T0 exact /
T1 bridged+reported / T2 refused, never silent loss.

Architecture: `src/core/` (IR, loss, preset format, LSP bootstrap,
stitch) <- presets (`src/langs/`, frameworks, markup) + projections
(`surfaces/`, `sdk/`, registry surfaces) <- proof workloads
(`src/convert/`, `src/tsx-rune/`, `runtime/`). Core never imports a
workload; tests enforce it.

## Status

Translator engine core BUILT 2026-12-28 (Patrik order superseding ADR gate
for this slice; rest of slop design still gated). **455 presets any->any via
IR** (453 hand + Kotlin/Swift spec-driven) across code, markup/data/style
(Doc IR), templates/components (Template IR), query, schema, config, build,
shell, proof, hardware, diagram, regex, grammar, music and esoteric
machine-model subsets. Taxonomy registry
knows **455 formats** (`list --all`, docs/TAXONOMY.md): 0 registered-but-
unimplemented — every known format has a subset preset; native-only
constructs refuse T2 per-preset, never fake-translated.
**498 framework/lib presets, 4552 ordered pair mappings** (64 category concept tables incl. graphql/dbdriver/mocking/di/rpc/serialization/compression/decimal, docs/FRAMEWORKS.md) with alias rename maps; unmapped names stay verbatim, reported T1. T0 exact /
T1 bridged+reported / T2 refused, never silent loss. Compile-verify +
differential verify; missing toolchain = skipped and named (docs/VERIFY.md).
Deepened subsets (MEGACOOK track C): IR now carries class/try/throw/new/
generics; TS/Python/Rust/Go/Java/C#/PHP/Ruby/Kotlin/Swift lift+emit
classes/OOP, async/await, generics, exceptions, imports (aliases/namespace),
and canonical string/collection methods (upper/lower/trim/split/join/
contains/append...). Presets without native support get a reported
lowering (class -> struct + functions T1, try/throw T2) instead of
crashing or silently dropping. Bool print canonicalises to true/false.
Honest limit: subset
translators, not full compilers — unsupported constructs refuse (T2)
instead of emitting wrong code.

## CLI

`bun src/cli.ts --help` is normative. Subcommands: `translate` (file /
folder / .zip / GitHub repo), `framework`, `verify`, `corpus`, `list
[--all]`, plus the megacook modules wired in: `presets [ref]`
(preset-registry packages for every built-in preset), `lsp-bootstrap
<harvest.json>` (P0 draft package, proposals unconfirmed), `stitch
<app.json>|--capabilities` (seam plan / capability matrix), `loss
<report.json...>` (merge/compose/explain/budget), `verify-tiers`
(V0..V4 evidence, stub tiers never pass), `eject <dir> --out <dir>` /
`eject --check <dir>` (standalone project), `params <manifest.json>
--src <dir>` (dead-parameter report), `schema-hash <value.json>`,
`incremental --to <lang> <dir> --out <dir> [--cache <file>]`, and
`file --to <lang> <file>` (single-file API with diagnostics), and
`tsx-rune <file.tsx> [--out <file.rs>] [--ir]` (drop-in TSX -> Rune
IR / self-contained Rust: hooks state, Tailwind subset, pure TS
functions, Rust fn registry; docs/TSX-RUNE.md). Exit
codes: 0 ok · 1 usage/IO · 2 refused/invalid/dead/mismatch · verify
3 failed / 4 skipped-or-incomplete. Library entry `src/index.ts`
re-exports every module; name collisions are aliased there
(`Diagnostic` = file-api, `PresetDiagnostic`; `ImportRef` =
incremental, `EjectImportRef`).

## Proof workload: one conversion (DockFlow -> Rust stack)

`bun src/cli.ts convert <app> --out <dir>` converts a whole TS/TSX app
in one re-runnable command: TS functions become Rust in place
(`foo.ts` -> `foo.rs` beside unchanged `.tsx`), components compile to
Rust rendering the same tree on Rune GUI and ratatui TUI, and one
function registry derives the axum API, clap CLI and MCP tools.
Generated support lives under `__slop/` in the output tree.
Unsupported constructs are named losses, never silent rewrites.
Contract, fidelity bar and current status: docs/ONE-CONVERSION.md.

## Docs
- [Vision](docs/VISION.md) — canonical vision, architecture map, audit, roadmap
- [One conversion](docs/ONE-CONVERSION.md) — proof workload: two workflows, one primitive, fidelity bar, status

- [TSX -> Rune](docs/TSX-RUNE.md) — drop-in TSX transpiler subset, registry, refusals
- [Frameworks](docs/FRAMEWORKS.md) — 498 presets, 4552 pair mappings, concept-table derivation
- [Alignment index](docs/slop-alignment-index.md) — index, ADR approval order, contradictions resolved
- [PRD](docs/slop-prd.md)
- [Contracts](docs/slop-contracts.md) — exact schemas, normative for shapes
- [ADR-01 kernel / IR / DSL](docs/slop-adr-01-kernel-ir-dsl.md)
- [ADR-02 presets / adapters](docs/slop-adr-02-presets-adapters.md)
- [ADR-03 verification / storage](docs/slop-adr-03-verification-storage.md)
- [ADR-04 surfaces / eject / maturita](docs/slop-adr-04-surfaces-eject-maturita.md)
- [Scaffold + agent rules](docs/slop-scaffold-agent-rules.md)
- [Risks + spikes](docs/slop-risks-spikes.md)
- [Archive](docs/archive/) — superseded design rounds, provenance only
- [Universal transpiler design](docs/framework-universal-transpiler-design-2026-12-27.md)

## Stack (slice)

Bun + TypeScript kernel (IR neutral, Rust later behind parity gate),
daemon owns PGlite/Postgres + ledger, GUI/CLI/TUI/MCP as projections
of one registry, explicit exposure, eject to standalone.

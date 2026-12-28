# slop

Verified, polyglot, declare-once meta-framework.

Slop together any code — designed to prevent slop: declare once,
presets expand reversibly, any language in/out via presets + LSP
bootstrap, T0 exact / T1 bridged / T2 native-only, loss report or
refusal, never silent loss.

## Status

Translator engine core BUILT 2026-12-28 (Patrik order superseding ADR gate
for this slice; rest of slop design still gated). **93 presets any->any via
IR** (91 hand + Kotlin/Swift spec-driven): code (TS/JS/Python/Rust/Go/Java/
C#/PHP/Ruby/Haskell/Elixir/Lua/SQL/C/C++/Zig/Dart/Scala/R/Perl/Julia/OCaml/
F#/Erlang/Gleam/Elm/PureScript/Reason/ReScript/Lisp/Scheme/Racket/Clojure/
Nim/Crystal/D/V/Nix/Bash/PowerShell/Fish/ObjC/Pascal/Ada/Fortran/COBOL/VB/
Groovy/MATLAB/Wolfram/Prolog/Smalltalk/APL), markup/data/style via Doc IR
(Markdown/HTML/LaTeX/Typst/RST/AsciiDoc/Org/XML/CSS/SCSS/JSON/YAML/TOML),
proof (Lean4/Coq/Agda/Idris2/Isabelle/F*/Dafny), hardware/GPU/chain/HDL
(x86-64/ARM64/WAT/GLSL/HLSL/WGSL/CUDA/OpenCL/Metal/Solidity/Move/Cairo/
Verilog/VHDL/Chisel), schema (GraphQL/Protobuf/Thrift). Taxonomy registry
knows **422 formats** (`list --all`, docs/TAXONOMY.md): 329 registered-but-
unimplemented refuse T2 naming what a preset needs, never fake-translated.
Framework/lib presets + pair mappings with alias rename maps. T0 exact /
T1 bridged+reported / T2 refused, never silent loss. Compile-verify +
differential verify; missing toolchain = skipped and named (docs/VERIFY.md).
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
`file --to <lang> <file>` (single-file API with diagnostics). Exit
codes: 0 ok · 1 usage/IO · 2 refused/invalid/dead/mismatch · verify
3 failed / 4 skipped-or-incomplete. Library entry `src/index.ts`
re-exports every module; name collisions are aliased there
(`Diagnostic` = file-api, `PresetDiagnostic`; `ImportRef` =
incremental, `EjectImportRef`).

## Docs

- [Alignment index](docs/slop-alignment-index.md) — index, ADR approval order, contradictions resolved
- [PRD](docs/slop-prd.md)
- [Contracts](docs/slop-contracts.md) — exact schemas, normative for shapes
- [ADR-01 kernel / IR / DSL](docs/slop-adr-01-kernel-ir-dsl.md)
- [ADR-02 presets / adapters](docs/slop-adr-02-presets-adapters.md)
- [ADR-03 verification / storage](docs/slop-adr-03-verification-storage.md)
- [ADR-04 surfaces / eject / maturita](docs/slop-adr-04-surfaces-eject-maturita.md)
- [Scaffold + agent rules](docs/slop-scaffold-agent-rules.md)
- [Risks + spikes](docs/slop-risks-spikes.md)
- [Vertical slice plan](docs/slop-vertical-slice-plan-2026-12-27.md)
- [FORGE improved design](docs/forge-improved-design-2026-12-27.md)
- [Universal transpiler design](docs/framework-universal-transpiler-design-2026-12-27.md)

## Stack (slice)

Bun + TypeScript kernel (IR neutral, Rust later behind parity gate),
daemon owns PGlite/Postgres + ledger, GUI/CLI/TUI/MCP as projections
of one registry, explicit exposure, eject to standalone.

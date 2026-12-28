# slop

Verified, polyglot, declare-once meta-framework.

Slop together any code — designed to prevent slop: declare once,
presets expand reversibly, any language in/out via presets + LSP
bootstrap, T0 exact / T1 bridged / T2 native-only, loss report or
refusal, never silent loss.

## Status

Translator engine core BUILT 2026-12-28 (Patrik order superseding ADR gate
for this slice; rest of slop design still gated). **110 presets any->any via
IR** (108 hand + Kotlin/Swift spec-driven): code (TS/JS/Python/Rust/Go/Java/
for this slice; rest of slop design still gated). **133 presets any->any via
IR** (91 hand + Kotlin/Swift spec-driven): code (TS/JS/Python/Rust/Go/Java/
for this slice; rest of slop design still gated). **116 presets any->any via
IR** (114 hand + Kotlin/Swift spec-driven): code (TS/JS/Python/Rust/Go/Java/
for this slice; rest of slop design still gated). **114 presets any->any via
IR** (112 hand + Kotlin/Swift spec-driven): code (TS/JS/Python/Rust/Go/Java/
C#/PHP/Ruby/Haskell/Elixir/Lua/SQL/C/C++/Zig/Dart/Scala/R/Perl/Julia/OCaml/
F#/Erlang/Gleam/Elm/PureScript/Reason/ReScript/Lisp/Scheme/Racket/Clojure/
Nim/Crystal/D/V/Nix/Bash/PowerShell/Fish/ObjC/Pascal/Ada/Fortran/COBOL/VB/
Groovy/MATLAB/Wolfram/Prolog/Smalltalk/APL), markup/data/style via Doc IR
(Markdown/HTML/LaTeX/Typst/RST/AsciiDoc/Org/XML/CSS/SCSS/JSON/YAML/TOML),
proof (Lean4/Coq/Agda/Idris2/Isabelle/F*/Dafny), hardware/GPU/chain/HDL
(x86-64/ARM64/WAT/GLSL/HLSL/WGSL/CUDA/OpenCL/Metal/Solidity/Move/Cairo/
Verilog/VHDL/Chisel), schema (GraphQL/Protobuf/Thrift), esoteric machine-model subsets
(Brainfuck/Ook!/Whitespace/Befunge/FALSE/GolfScript/CJam/Chicken/Underload/
LOLCODE/ArnoldC/Rockstar/HQ9+/INTERCAL/Unlambda/Lazy K/Binary Lambda). Taxonomy registry
knows **422 formats** (`list --all`, docs/TAXONOMY.md): 312 registered-but-
Verilog/VHDL/Chisel), schema (GraphQL/Protobuf/Thrift). Taxonomy registry
knows **422 formats** (`list --all`, docs/TAXONOMY.md): 289 registered-but-
Verilog/VHDL/Chisel), schema (GraphQL/Protobuf/Thrift),
more-langs batch (Odin/Carbon/Jakt/Chapel/Haxe/ActionScript/Apex/Noir/Leo/
Tact/Cadence/FunC/Mojo/Vyper/CoffeeScript/LiveScript/Clarity/Pact/Delphi/
ABAP/Standard ML/Tcl/AWK). Taxonomy registry
knows **422 formats** (`list --all`, docs/TAXONOMY.md): 306 registered-but-
Verilog/VHDL/Chisel), schema (GraphQL/Protobuf/Thrift), templates/components via Template IR
(Jinja/Twig/Nunjucks/Liquid/Mustache/Handlebars/EJS/ERB/Blade/Smarty/
Velocity/FreeMarker/Razor/Thymeleaf/XSLT/Pug/Haml/Slim/Astro/Svelte/Vue). Taxonomy registry
knows **422 formats** (`list --all`, docs/TAXONOMY.md): 308 registered-but-
unimplemented refuse T2 naming what a preset needs, never fake-translated.
Framework/lib presets + pair mappings with alias rename maps. T0 exact /
T1 bridged+reported / T2 refused, never silent loss. Compile-verify +
differential verify; missing toolchain = skipped and named (docs/VERIFY.md).
Honest limit: subset
translators, not full compilers — unsupported constructs refuse (T2)
instead of emitting wrong code.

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

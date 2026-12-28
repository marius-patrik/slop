# slop

Verified, polyglot, declare-once meta-framework.

Slop together any code — designed to prevent slop: declare once,
presets expand reversibly, any language in/out via presets + LSP
bootstrap, T0 exact / T1 bridged / T2 native-only, loss report or
refusal, never silent loss.

## Status

Translator engine core BUILT 2026-12-28 (Patrik order superseding ADR gate
for this slice; rest of slop design still gated). **215 presets any->any via
IR** (213 hand + Kotlin/Swift spec-driven) across code, markup/data/style
(Doc IR), templates/components (Template IR), query, schema, config, build,
shell, proof, hardware and esoteric machine-model subsets. Taxonomy registry
knows **422 formats** (`list --all`, docs/TAXONOMY.md): 207 registered-but-
unimplemented refuse T2 naming what a preset needs, never fake-translated.
Framework/lib presets + pair mappings with alias rename maps. T0 exact /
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

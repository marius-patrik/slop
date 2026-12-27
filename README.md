# slop

Verified, polyglot, declare-once meta-framework.

Slop together any code — designed to prevent slop: declare once,
presets expand reversibly, any language in/out via presets + LSP
bootstrap, T0 exact / T1 bridged / T2 native-only, loss report or
refusal, never silent loss.

## Status

Design / pre-build alignment. No build code yet.
Build starts only after every ADR is explicitly approved.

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

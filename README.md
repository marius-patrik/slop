# slop

Verified, polyglot, declare-once meta-framework.

Slop together any code — designed to prevent slop: declare once,
presets expand reversibly, any language in/out via presets + LSP
bootstrap, T0 exact / T1 bridged / T2 native-only, loss report or
refusal, never silent loss.

## Status

Translator engine core BUILT 2026-12-28 (Patrik order superseding ADR gate
for this slice; rest of slop design still gated). 24 languages any->any via
IR presets: TypeScript, JavaScript, Python, Rust, Go, Java, C#, PHP, Ruby,
Haskell, Elixir, Lua, SQL, C, C++, Zig, Dart, Scala, Kotlin + Swift (spec-driven), R, Perl, Julia, OCaml. 48 framework/lib presets + 76 pair mappings with alias
rename maps (express/fastify/koa/fastapi/flask/django/gin/echo/fiber/axum/actix,
react/vue/svelte/angular, lodash/underscore, requests/httpx/axios, jest/vitest, prisma/drizzle, preact/solid, sqlalchemy/peewee, click/typer, puppeteer/playwright, moment/dayjs): import
specifiers, default aliases and use sites renamed together, unmapped names
reported T1, never silent. T0 exact / T1 bridged+reported /
T2 refused, never silent loss. Compile-verify emitted code with each
language's real toolchain + differential verify (run both, compare stdout);
missing toolchain = skipped and named, never a pass (docs/VERIFY.md).

```sh
bun src/cli.ts list
bun src/cli.ts translate --to rust examples/add.py
bun src/cli.ts translate --from python --to go - < examples/add.py
bun src/cli.ts framework --from express --to fastify app.ts
bun src/cli.ts verify --from python --to rust examples/add.py
bun src/cli.ts corpus            # fixed programs x every target language
bun src/cli.ts translate --to rust ./myproject --out ./myproject-rs  # folder
bun src/cli.ts translate --to go app.zip --out app-go.zip            # zip
bun src/cli.ts translate --to python owner/repo --out ./repo-py      # public GitHub repo
bun test   # 441 pass
```

API: `translate(src, from, to)`, `tryTranslate`, `translateFramework`,
`getAliasMap` / `applyAliasMap`,
`definePreset` (hand), `presetFromSpec` (new language as data),
`verifyTranslation`, `compileCheck`, `runCorpus`. Docs: [TRANSLATOR](docs/TRANSLATOR.md),
[VERIFY](docs/VERIFY.md), [PROJECTS](docs/PROJECTS.md),
[ADDING-A-LANGUAGE](docs/ADDING-A-LANGUAGE.md). Honest limit: subset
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

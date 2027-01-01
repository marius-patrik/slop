# Vision — slop

Canonical statement. Patrik, 2027-01-01: get fully back on the original
vision. DockFlow conversion is the proof workload, not the product.

## The vision

One framework where a package is typed definitions — components,
functions, schemas, state, workflows — written in whatever language fits
each definition, and the toolchain:

1. **Stitches** definitions across languages into one running system,
   with declared ABI/ownership/error/effect contracts at every seam.
2. **Transforms** definitions between languages and surfaces through
   shared intermediate representations — never language-to-language
   spaghetti. Any language to anything, **including non-existing
   languages**: a language is data (a preset), not toolchain code.
3. **Projects** one package to every surface: native GUI, web GUI, TUI,
   CLI, HTTP API, DB, MCP, workers, webhooks. Declare once; surfaces are
   projections of one registry, never hand-maintained parallels.
4. **Proves** what it did: T0 exact / T1 bridged+reported / T2 refused.
   Semantic loss is declared, never silent.

Presets map what to change to what. Adding a language is a declarative
definition bootstrapped from its LSP (symbols, types, signatures,
diagnostics as verification oracle), not hand-written frontend/emitter
code. Hand code remains only where derivation is impossible, named.

Sources: `framework-universal-transpiler-design-2026-12-27.md`,
`slop-adr-01..04`, `PRESETS-LSP.md`, `ADDING-A-LANGUAGE.md`,
`TRANSLATOR.md`, `STITCHING.md`, `TAXONOMY.md`, `FRAMEWORKS.md`,
`MARKUP.md`, `sdk/`.

## Architecture map

```
core        canonical IR + loss tiers + preset definition format +
            frontend/emitter interfaces + LSP-bootstrap interface +
            stitch planner + surface/registry projection contracts
            (src/ir.ts, src/loss.ts, src/preset.ts, src/spec.ts,
             src/preset-registry.ts, src/lsp-bootstrap.ts, src/stitch.ts,
             src/core/ — the map as data, tests enforce boundaries)
presets     languages/frameworks/markup as data + lift/emit
            (src/langs/, src/frameworks*.ts, src/doc-ir.ts,
             src/template-ir.ts, src/taxonomy.ts)
projections surfaces + registry surfaces derived from definitions
            (surfaces/ Rune+ratatui, sdk/ declare-once spike,
             src/convert/server registry -> axum/clap/MCP)
workloads   proof instances, never core dependencies
            (src/convert/ whole-app TS/TSX->Rust conversion,
             src/tsx-rune/, runtime/ IR interpreter for verification)
```

Rule: core never imports workloads. A workload proving the vision must
not become the vision. `tests/vision-architecture.test.ts` enforces the
import boundary and that this map enumerates the tree.

## Audit: vision vs reality (2027-01-01, main 3912b1a)

| Vision element | Reality | Evidence |
|---|---|---|
| Canonical IR, 2N adapters | Exists, but **two IRs**: translator IR and convert IR (`slop.convert/1`) | `src/ir.ts` 216 lines; `src/convert/ir.ts` 246 lines |
| Language = preset (data) | Partial: 455 presets, but most hand-written; spec-driven data presets exist (Kotlin/Swift ~15 lines) | README status; `src/spec.ts`; `src/langs/` 44 files |
| LSP bootstrap | Prototype: harvest -> draft package, proposals unconfirmed; not the default path for new languages | `src/lsp-bootstrap.ts` 596 lines; CLI `lsp-bootstrap` |
| Non-existing languages | Possible via spec preset + semantics block; no worked example shipped | `docs/ADDING-A-LANGUAGE.md` |
| Markup/data/style | Built: Doc IR, 13 markup presets, taxonomy 455 formats | `docs/MARKUP.md`, `docs/TAXONOMY.md` |
| Framework/lib pairs | Built: 498 presets, 4,552 derived pair mappings, alias-level only | `docs/FRAMEWORKS.md` |
| Stitching | Planner + seam matrix + glue/manifest; runner/deploy not proven | `src/stitch.ts` 1,168 lines; `docs/STITCHING.md` |
| Declare-once SDK parity | Spike: one Counter example, five surfaces, not a usable SDK | `sdk/README.md` honest limits |
| Surface projections | Real for converted apps: Rune GUI + ratatui TUI same tree; registry -> axum/clap/MCP | `surfaces/`, `src/convert/server/` |
| Eject / incremental | Built as CLI modules; depth unverified in this audit | `src/eject.ts`, `src/incremental.ts` |
| Whole-app conversion | Proven workload: DockFlow 17,361 files, losses named, modules cargo-check in bins | `docs/ONE-CONVERSION.md` |
| Rust/Blood presets | Rust subset preset exists; Blood preset in prep (parallel track), not on main | `src/langs/rust.ts` |

Drift found and corrected in this pass: DockFlow-specific naming in
generic code (`scan-dockflow`, `dockflow-like` example), README framing
conversion as co-headline instead of proof workload, stale synthesis
docs contradicting current state (moved to `docs/archive/`).

Not verified in this audit: full test suite run, eject/incremental
depth, stitch runner, SDK beyond spike, pixel-identical shell.

## Roadmap, ordered by vision

1. **One IR.** Merge translator IR and convert IR into one canonical
   definition; both frontends/emitters derive. Second IR = second
   definition = design wrong.
2. **LSP bootstrap as default.** New language = declarative definition +
   LSP harvest; prove on Blood and Rust; measure hand-written lines
   replaced. Diagnostics loop verifies emitted code.
3. **Preset-ify the deep frontends.** TS/TSX and Rust emission behind
   the preset interface; host bindings as preset data, not DockFlow code.
4. **Stitching runner.** Seams executed, not just planned; manifest
   deploys a two-language app end to end.
5. **SDK declare-once for real.** Definition -> GUI/TUI/CLI/API/MCP/DB
   parity with dead-parameter failure, beyond the Counter spike.
6. **Non-existing language example.** Invent one, preset it, translate
   to/from Rust and TS — proof the vision boundary holds.
7. **Proof workloads stay proof.** DockFlow shell pixel-diff, perf vs
   original, Rust->Blood: evidence for the above, never the roadmap.

# PLAN — slop

> **Head — what this file is.** PLAN.md is the roadmap: ordered work
> toward GOAL.md, following VISION.md. Owner: the agents. Edit rules:
> owned entirely by the agents, freely rewritten in any way at any
> point. Items live in TODO.md; definition in PRD.md. Proof workloads
> are evidence, never the roadmap.

## Roadmap, ordered by vision

1. **One IR.** Merge translator IR (`src/ir.ts`) and convert IR
   (`slop.convert/1`, `src/convert/ir.ts`) into one canonical
   definition; both frontends and all emitters derive from it.
   Second IR = second definition = design wrong.
2. **LSP bootstrap as default.** New language = declarative definition
   + LSP harvest (symbols, types, signatures; diagnostics as
   verification oracle). Prove on Blood (anomalyco/blood) and Rust;
   measure hand-written lines replaced. Rust frontend + preset engine
   + Blood preset landed as data (PRD §15); next macro expansion,
   Value/rt runtime port or typed emission, effects derivation.
3. **Preset-ify the deep frontends.** TS/TSX and Rust emission behind
   the preset interface; host bindings as preset data, not app code.
4. **Stitching runner.** Seams executed, not just planned; manifest
   deploys a two-language app end to end.
5. **SDK declare-once for real.** Definition -> GUI/TUI/CLI/API/MCP/DB
   parity with dead-parameter failure, beyond the Counter spike.
6. **Non-existing language example.** Invent one, preset it, translate
   to/from Rust and TS.
7. **Self-hosting.** slop rewrites slop into Rust (then Blood), module
   set by module set, same proof bar as any workload. Prep measured
   2027-01-01: self-conversion 472 losses / 3,134 functions, proof
   slice differential green (PRD §16: inventory, gap list, fixpoint
   plan). Order: host bindings Bun.spawn/Bun.serve, oxc as crate,
   regex + unresolved-name losses, static data-table emission,
   stage-1 CLI parity, stage-2 fixpoint byte-diff.
8. **Proof workloads stay proof.** Whole-app shell pixel-diff, perf vs
   original (build time, compiled size, RAM, execution speed,
   latency), Rust->Blood: evidence for the above.

## Parallel tracks (2027-01-01)

Integration/quality on main; full shell rendering; performance
comparison; Rust frontend + Blood preset; LSP bootstrap; vision
restructure (landed); agents-docs restructure (this change). Tracks
merge freely to main, no PRs. Coordinate through these files.

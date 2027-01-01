# PLAN — slop

> **Head — what this file is.** PLAN.md is the roadmap: ordered work
> toward GOAL.md, following VISION.md. Owner: the agents. Edit rules:
> owned entirely by the agents, freely rewritten in any way at any
> point. Items live in TODO.md; definition in PRD.md. Proof workloads
> are evidence, never the roadmap.

## Roadmap, ordered by vision

1. **One IR.** Merge translator IR (`packages/kernel/src/ir.ts`) and convert IR
   (`slop.convert/1`, `packages/kernel/src/convert/ir.ts`) into one canonical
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

## Perf vs original (measured 2027-01-01, contended VM)

Method: same VM (4 CPU, 8 GB), sequential, repetitions median/p95/min,
peak RSS via rusage/VmHWM. Reproduce: `bun .dev/scripts/corpus-report.ts
--perf` (bench sources embedded there; DockFlow read-only, scratch
output). **Load caveat, plainly:** parallel tracks held load average
10–30 during measurement, so absolute times are inflated several-fold
and variance is huge; mins are the least-contended estimates and
ratios are indicative only. Re-run on a quiet machine before quoting
absolutes. Workloads: real PanelLoading + ErrorDetails components
(original: DockFlow esbuild + React 19 production, i18n defaultValue
stub; converted: proof crate, release). Full DockFlow client build
(rsbuild) and whole converted-app codegen/link were NOT measured:
rsbuild writes dist/cache into the read-only DockFlow tree, and whole
converted codegen exceeds VM memory (cargo check in bins is proven;
codegen/link is not). Those are blockers, not numbers.

| Metric | Original | Converted Rust | Ratio / note |
|---|---|---|---|
| Build: component bundle/crate | esbuild browser bundle median 1.31 s (min 1.00 s, n=5); minified 1.88 s (min 0.68 s) | proof crate release clean 587–1,015 s under load (two runs); clap proof release 226 s wall / 42 s CPU | Rust build is minutes vs esbuild ~1 s; CPU time shows most wall was contention |
| Compiled size | browser bundle 792 KB, minified 265 KB (2 components + ReactDOM); client src 24.0 MB, server src 31.0 MB | proof binary 5.45 MB, stripped 4.19 MB (5 components + support + TUI); clap binary 1.69 MB + registry data 1.9 MB full / 6 KB fixture; converted whole-tree output ~745 MB source+bundle (round-1 tree) | native binary ~16x minified JS bundle for far less code; size optimisation not done |
| RAM runtime | Bun render process peak RSS ~102 MB; Chrome panel page ~106 MB | bench binary peak RSS 14–25 MB | ~4–7x less |
| RAM build | esbuild child peak within ~102 MB cumulative | rustc proof build peak child RSS ~425 MB cumulative; giant bins 0.85–1.31 GB/bin (giant-compile track) | Rust build RAM far higher |
| Render PanelLoading | renderToString median 1,026 µs, min 606 µs (500x10) | render median 787–1,729 µs, min 214 µs (500x10, 3 runs) | converted min ~2.8x faster; medians overlap under load |
| Render ErrorDetails | median 1,033 µs, min 480 µs | median 764–1,818 µs, min 177 µs | converted min ~2.7x faster |
| Interaction dispatch+render | not measured in-browser (no click bench landed) | ErrorDetails dispatch+render median 766–2,477 µs, min 180 µs | original side owed |
| TUI snapshot 80x24 | n/a (no TUI) | median 6.4–10.1 ms, min 1.0 ms | new surface, slow: layout per snapshot |
| JSON round-trip 50 items | median 208 µs, min 105 µs | median 1,011–1,846 µs, min 494 µs | converted ~5x slower (serde Value vs JS native) |
| Pure function backoffSeconds | median 0.49 µs, min 0.007 µs (JIT) | not measured (no wf1 module in proof crate) | owed |
| Cold start one render | Bun process median 544–1,412 ms, min 271 ms; Node median 2.0–3.7 s; Chrome page median 2.9–5.5 s | bench --once median 21–88 ms, min 5.5 ms | converted ~10–25x faster cold |
| CLI dispatch | no original CLI equivalent; Bun empty start median 17–59 ms, min 4–5 ms | clap files list median 72 ms, min 5.0 ms; --help median 88 ms, min 2.9 ms (stub dispatch, fixture registry) | process-start dominated; full-registry dispatch owed |
| Conversion one command | n/a | 133–166 s round 2, 610 s round 1 (prior tracks); this run exceeded 25 min under load 25 and was killed — not a conversion regression claim, contention | re-run quiet |

Not verified: quiet-machine absolutes, full rsbuild client build time/
bundle size, whole converted binary size/build, in-browser interaction
latency, procedure call p50/p95 against live tRPC vs converted
registry dispatch (clap dispatch is stub), shell (not component)
render/RSS both sides, incremental Rust rebuild (touch bench.rs)
timing. Next: quiet re-run, then optimise JSON/Value path and TUI
layout, which are the measured converted-side hot spots.

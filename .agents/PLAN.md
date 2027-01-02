# PLAN — slop

> **Head — what this file is.** PLAN.md is the roadmap: ordered work
> toward GOAL.md, following VISION.md. Owner: the agents. Edit rules:
> owned entirely by the agents, freely rewritten in any way at any
> point. Items live in TODO.md; definition in PRD.md. Proof workloads
> are evidence, never the roadmap.

## Roadmap, ordered by vision

1. **One IR — done 2027-01-02.** Translator + convert IRs merged into
   the one canonical definition (`slop.ir/1`, `packages/kernel/src/ir.ts`);
   preset projection (`View*`) derives via `IR_TAG_MAP` crossings,
   convert/Rust/Blood frontends and AOT emitters consume canonical
   nodes directly, driver/server mirrors deleted. Evidence in PRD §4.
2. **LSP bootstrap as default — done 2027-01-02.** `add-language`
   harvests the language's own LSP live -> draft definition +
   package, author work named. Proven Rust (29 proposals), Blood
   (7), TypeScript (24, typescript-language-server 6.1.0);
   diagnostics oracle clean/broken each. Preset tables derive
   from definitions (convert Rust/Blood emit, Kotlin/Swift spec;
   byte-identical). Generated IR LSP server (`lsp-server`)
   harvestable by the same client (12 proposals live).
   Remaining named: Blood signature parsing, definition ->
   executable preset without spec/emit bridge (PRD §6).
3. **Preset-ify the deep frontends.** Host bindings as preset data
   done 2027-01-02 (160 rows -> 223 packages, identity-proven).
   Remaining: TS/TSX and Rust emission behind the preset interface.
4. **Stitching runner.** Done 2027-01-02: seams executed live
   (sidecar/HTTP two-language), manifest deploys end to end;
   FFI/wasm/container limits named in PRD §12.
5. **SDK declare-once for real.** Done for Counter 2027-01-02:
   GUI/CLI/API/MCP/TUI identical trails, dead-parameter failure
   every surface, no JSX runtime. DB parity not claimed.
6. **Non-existing language example.** Done 2027-01-02: Quire,
   pure definition data, IR both directions, generated LSP server
   harvested live. Rust/TS via IR, not direct pair presets.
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

## Perf: whole converted app (measured 2027-01-02, this VM)

Host: 4 vCPU visible, 1.5 CPU quota, 8 GB RAM; parallel tracks
contending (load ~3), so walls are upper bounds, mins least-contended.
DockFlow read-only verified after every run (`git status` clean,
conversion `readOnlyVerified: true`).

| Metric | Original | Converted |
|---|---|---|
| Conversion one command | n/a | **511.9 s** wall, workers=1 (durationMs 501,341), peak child RSS 5.05 GB, exit 2, 242 losses, bundle sha `53615e2f` identical to whole-app-link run. Workers=2 attempt OOM-killed at 723 s / 4.8 GB under parallel-track contention |
| Whole-app build | client rsbuild not measured (writes into read-only tree); server deps incomplete in VM checkout (`@better-auth/passkey` missing), original runtime not measurable same-host without installing into the tree | debug (debug=0): ~1 h 47 m wall to binary (summary 14:51 -> binary 16:38 UTC, jobs=1). **Release (opt-level=3, codegen-units=4): not completed on this VM** — jobs=1 reached 20/198 crates in ~17 min, jobs=3 started 58 crates in ~25 min with converted bins taking >10 min each; desktop SSH down (`Connection closed by UNKNOWN port 65535`). Exact rerun: `CARGO_PROFILE_RELEASE_CODEGEN_UNITS=4 cargo build --release --offline -j3` in the conversion out dir, on desktop |
| Binary size | server src 35 MB + client src 37 MB (source only, no bundle measured) | debug 470,665,424 B; after MCP data interning (below) **399,967,544 B**; stripped copy of pre-interning binary 389,413,040 B. Release size not verified |
| Startup | Bun empty start ~7 ms; appRouter import not measurable (missing deps, above) | `--help` median 138 ms (min 128, n=5); `procedures` median 7.0 s (router-closure init, 3,297/3,297 mapped); `health --output json` median 7.0 s cold process; `serve` ready (first /rpc/health) 7.4 s |
| RAM | not measured same-host (above) | serve VmRSS/VmHWM 287 MB after ready; peak child RSS across CLI runs 0.82 GB (post-interning bench; 1.78 GB pre-interning, MCP parse) |
| Latency | not measured same-host (above) | POST /rpc/health median 1.62 ms, p95 2.07 ms, min 1.29 ms (n=50, warm serve). MCP tools/list: 3,289 tools, 31.6 MB response; first call 10.2 s (expand+serialize, debug), cached calls 85-102 ms |

MCP gap explained and fixed generically: 3,289 tools vs 3,297
procedures is exactly the 8 `mcp.*` transport-namespace procedures
(ackUiCommand, createToken, listGrants, listTokens,
pendingUiCommands, revokeGrant, revokeToken, status), excluded by
named policy `MCP_TRANSPORT_NAMESPACE` in
`packages/kernel/src/convert/server/generate.ts`, mirroring the
source app's own registry (`packages/server/src/mcp/
build-tool-registry.ts:80`) — token management is not exposed over
MCP itself. `mcpExcludedProcedures()` makes the set enumerable;
tools + excluded == procedures is tested. axum/clap carry all 3,297.

MCP data root fix en route: `mcp-tools.json` was 70 MB inlined
schemas embedded in the binary; now hash-consed
(`slop.mcp-tools/2`, same interning as cli-registry) at
**2,323,170 B**, Rust expands once and caches the serialized
tools/list array. Binary -70.7 MB, first tools/list 19.3 s -> 10.2 s
(debug), repeat 85-102 ms.

Not verified: release-profile size/startup/RSS/latency (build rate
above; needs desktop or a quiet many-core host), original-side
runtime numbers same-host (incomplete node_modules in VM checkout;
installing would write into the read-only tree), quiet-machine
absolutes.

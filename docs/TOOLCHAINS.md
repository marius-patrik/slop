# Toolchain differential coverage

Verify specs exist for all 455 presets (183 executable, 272 check-only),
counted through `src/index` — kotlin/swift presets register through
index's side-effect imports, not `src/langs/index`; an entry point that
imports only langs sees 453 presets and phantom-refuses kotlin/swift.
A spec only proves anything when its toolchain is present; otherwise the
entry is `skipped` and names the missing tool — never a pass.

## Running the corpus

- Local: `bun scripts/corpus-report.ts` — summary, toolchain honesty,
  refusals ranked by entries/targets/side, skipped-by-missing-tool,
  failures, slowest entries. Exit 3 on any
  mismatch/compile-failed/run-failed, 2 on usage error.
  Flags: `--json`, `--to rust,go`, `--case add-clamp-sum,...`,
  `--concurrency N` (default 4), `--timeout-ms N` (per process,
  default 30000), `--top N`, `--shard i/n`.
- Sharding: `--shard 0/4` … `--shard 3/4` partition all jobs
  round-robin (disjoint, union = full corpus, verdicts identical).
  Use shards in CI matrices or under a wall-clock budget instead of
  raising concurrency: on a loaded 1.5-CPU VM concurrency 8 gave no
  wall win over 4 and stretches per-compile latency toward the timeout.
- CI: `docs/toolchains-workflow.yml` is the CI workflow (manual + weekly,
  installs major toolchains, uploads JSON report) — copy to
  `.github/workflows/` to enable; the agent gh token lacks `workflow`
  scope, so it could not be pushed there directly.

## Timing (the old 60s flake)

Full corpus was 2267 entries / ~99s at concurrency 4: source
compile+run was re-executed per target and was ~90% of component time.
Source side is now cached per case (`VerifyOptions.sourceCache`,
created by `runCorpus`) and source/target compile+run run in parallel.
Measured after: 2273 entries, ~30s on the dev VM (54s under heavy
parallel-track load; slowest single entry g++ compile ~13s loaded vs
~2s idle — that variance, not the corpus size, is the timeout risk).
Verdicts were identical before/after except kotlin/swift moving from
fake crash-refusals to real skipped entries (see above).

## What "present" means (honesty rules)

`toolchainInventory` separates three things that used to blur into one
"present" count:

- `checkMode`/`checkTool`: strongest checker available now. `syntax`
  (php -l, python3 stdlib parsers) only proves the text parses.
- `runnable`: some runner tool set is fully present
  (`runnerToolSets`: any-of sets of all-required tools — java needs
  javac+java, typescript needs bun or node). Checkable ≠ runnable:
  ocamlc checks, ocaml runs. Check-only languages report `null`.
- `presetRegistered`: a translator preset exists for the spec.
  Spec-only languages never count toward coverage.

On the dev VM (2026-12-28): 73/455 checkable, but 43 of those only via
a python3 stdlib parser, and a differential verdict is possible for
only 16/183 executable languages (preset + checker + runner present).
rustc/go/javac/kotlinc/php/ruby/lua/zig/ghc/elixir/dart/scala/julia/
ocaml/R/swift are absent there, so their corpus entries skip honestly
until CI (or a tooled machine) runs them. The report's
skipped-by-missing-tool list ranks installs by entries unlocked
(pandoc 15, sqlfluff 12, clj-kondo/Rscript 10, fpc/scalac 9, then the
8-entry single-language toolchains).

## Corpus snapshot (dev VM, 2026-12-28)

2273 entries: verified 60, compile-failed 13, refused 1263,
skipped 937 (313 check-only by design, 569 missing tool, 55 other),
mismatch/run-failed 0. Exit 3 is the 13 compile-failures:
objective-cpp ×6 (clang present, Foundation headers absent — checker
environment, not proven emitter bugs), makefile ×3, systemd-unit ×3,
amaranth ×1.

Refusals: 907 distinct T2 constructs, 188 targets refused on every
case. Almost all are single-target emitter subsets (857 emit-side
constructs). The one high-leverage shared construct is `template/fn`
(63 entries, 21 template targets, 3 cases) — one fix there beats 21
subset widenings. Next shared: `chain/print` (6 entries, 2 targets).
No parse-side or crash refusals remain in the corpus.

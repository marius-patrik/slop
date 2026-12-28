# Toolchain differential coverage

Verify specs exist for all 455 presets (183 executable, 272 check-only),
counted through `src/index` — kotlin/swift presets register through
index's side-effect imports, not `src/langs/index`; an entry point that
imports only langs sees 453 presets and phantom-refuses kotlin/swift.
A spec only proves anything when its toolchain is present; otherwise the
entry is `skipped` and names the missing tool — never a pass.

## Running the corpus

- Local: `bun scripts/corpus-report.ts` — summary, toolchain honesty,
  refusals ranked by sole-blocker/entries/targets/side, per-tag
  counts, skipped detail + skipped-by-missing-tool, failures,
  slowest entries. Exit 3 on any
  mismatch/compile-failed/run-failed, 2 on usage error.
  Flags: `--json`, `--to rust,go`, `--case add-clamp-sum,...`,
  `--tag try,class,async,template-fn` (construct shard),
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
  scope, so it could not be pushed there directly. It stays in `docs/`
  until someone with `workflow` scope copies it over.

## Detection + install plan (`scripts/toolchains.ts`)

```sh
bun scripts/toolchains.ts                 # what's checkable/runnable here,
                                          # missing tools ranked by langs unlocked
bun scripts/toolchains.ts --install-plan  # + exact apt/brew command (dry run)
bun scripts/toolchains.ts --install       # run it (mapped tools only), then
                                          # re-inventory: PATH is the truth,
                                          # still-missing is reported, exit 4
bun scripts/toolchains.ts --check         # exit 4 if anything in scope is missing
bun scripts/toolchains.ts --lang rust,go --executable --json
bun scripts/toolchains.ts --core          # CORE_TARGETS only (13 core langs)
bun scripts/corpus-report.ts --core       # every case x core targets only
bun scripts/toolchains.ts --force-missing rustc,go   # simulate absence
```

Checkable-but-not-runnable languages (checker present, runner tool
missing — javac without java, ocamlc without ocaml) are reported
separately and their runner tools join the install plan: checkable
alone never differentially verifies anything. Tool resolution probes
well-known toolchain dirs + `$SLOP_TOOL_DIRS` after `PATH` (see
docs/VERIFY.md), so `--install` re-inventory finds user-local installs
too. One tool per uncheckable language in the plan (first checker with a
mapped package — csharp plans mono-mcs, not csc+mcs+dotnet all three).
Only tools whose apt/brew package really provides the named binary are
mapped; the rest are listed manual with a hint (npm/pipx/elan/Xcode…)
and never dropped. Notable non-mappings: apt `yq` is a different tool
than mikefarah/yq, `tsc`/`stylelint`/`elm` are npm, `sqlfluff` is pipx,
swift needs Xcode/swift.org, lean needs elan. `--install` never claims
success from the package manager's exit code alone: it re-runs the
inventory and exits 4 naming whatever is still not on PATH.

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

## Corpus snapshot (dev VM, 2026-12-28, megacook5-corpus)

3022 entries (14 cases): verified 79, mismatch 0, compile-failed 0,
run-failed 0, refused 1859, skipped 1084. Skipped detail:
check-only-checked 80, check-only-missing-checker 233, missing-tool
693, not-applicable 78 — the check-only split matters: 233 entries
are two gaps (no differential possible AND checker absent), not one.
Tag shard `--tag try,class,async,template-fn`: 1295 entries,
35 verified, 0 failures, 1008 refused, 252 skipped.

Refusals: 1034 distinct T2 constructs over 1859 refused entries
(sum of per-construct entries is larger; entries carry several),
191 targets refused on every case, 11/455 targets verified at
least once here. Ranked by sole-blocker entries, the one
high-leverage shared construct is still `template/fn` (84
sole-blocker entries, 21 template targets) — one fix there beats
21 subset widenings. Everything else in the top ranks is a
single-target emitter subset (9 sole-blocker entries each).

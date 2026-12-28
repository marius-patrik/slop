# Toolchain differential coverage

Verify specs exist for all 455 presets (183 executable, 272 check-only).
A spec only proves anything when its toolchain is present; otherwise the
entry is `skipped` and names the missing tool — never a pass.

- Local: `bun scripts/corpus-report.ts` — summary by status, toolchains
  present/missing, top refusal reasons, failures. Exit 3 on any
  mismatch/compile-failed/run-failed. `--json`, `--to rust,go`.
- CI: `docs/toolchains-workflow.yml` is the CI workflow (manual + weekly,
  installs major toolchains, uploads JSON report) — copy to
  `.github/workflows/` to enable; the agent gh token lacks `workflow`
  scope, so it could not be pushed there directly.
- On the dev VM only ~73/455 are checkable (bun/node/python3/perl/gcc/g++/
  clang/bash/zsh/sh/sed/jq/expect/gawk/sqlite3/make/cmake/ssh/systemd).
  rustc/go/javac/php/ruby/lua/zig/ghc/elixir/dart/scala/julia/ocaml/R/
  kotlin/swift are absent there, so their corpus entries skip honestly
  until CI (or a tooled machine) runs them.

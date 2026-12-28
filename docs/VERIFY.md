# slop verify — compile-verify + differential corpus

Emitted code is not trusted because it looks right. `src/verify.ts` checks
it with the target language's real toolchain and, where possible, runs the
source and the translation on the same stdin and compares stdout byte for
byte. `src/corpus.ts` runs fixed programs across the whole language matrix.

**Missing toolchain = `skipped`, tool named. Never a pass.** Nothing is
downloaded or installed; only binaries already on `PATH` are used
(`opts.tools` can inject/force-missing binaries, which is how the tests
stay deterministic on any machine).

## Statuses

| Status | Meaning |
|---|---|
| `verified` | Both sides compile-checked, both ran, stdout identical. |
| `compile-ok` | Compile-only mode: both sides pass their checker; **not executed**, `verified` stays `false`. |
| `mismatch` | Both ran, stdout differs (first differing line named) — or the emitted program has no entry point while the source printed output. |
| `compile-failed` | Source or emitted code failed its checker; stderr kept in the result. |
| `run-failed` | A side exited nonzero or timed out. |
| `skipped` | A needed toolchain is absent (named) or the code has no entry point and nothing demonstrably ran. Checks that did run are still in the result. |
| `refused` | Translation itself was T2-refused; no code emitted. |

## Checkers (strongest available wins, mode reported honestly)

| Language | Checker | Mode | Runner |
|---|---|---|---|
| TypeScript | `tsc --noEmit`, else `bun build` | typecheck / **transpile** | `bun run`, else `node` |
| JavaScript | `node --check`, else `bun build` | syntax / transpile | `bun run`, else `node` |
| Python | `python3 -m py_compile` | compile | `python3` |
| Go | `go build` (with `main`), else `go vet` | compile | `go run` |
| Rust | `rustc --edition=2021` (`--crate-type lib` without `main`) | compile | rustc + exec |
| Java | `javac` | compile | javac + `java` |
| C# | `csc` / `mcs` / `dotnet build` (scaffolded project) | compile | `dotnet` only |
| PHP | `php -l` | syntax | `php` |
| Ruby | `ruby -c` | syntax | `ruby` |
| Kotlin | `kotlinc -include-runtime` | compile | kotlinc + `java -jar` |
| Swift | `swiftc -typecheck` | typecheck | `swift` |
| C | `gcc -std=c11` (link with `main`, else `-c`) | compile | gcc + exec |
| C++ | `g++ -std=c++17` (link with `main`, else `-c`) | compile | g++ + exec |
| Zig | `zig build-exe` (with `main`), else `zig ast-check` | compile / **syntax** | build-exe + exec |
| Haskell | `ghc -fno-code` | typecheck | `runhaskell`, else ghc + exec |
| Elixir | `elixirc` (top-level runs at compile time), else `elixir` + `Code.string_to_quoted!` | compile / **syntax** | `elixir` |
| Lua | `luac -p`, else `lua` + `loadfile` | syntax | `lua` |
| SQL | `sqlite3 -bail :memory:` (plain SQL only, see below) | syntax | `sqlite3` (plain SQL only) |

## All 93 presets have a toolchain spec

54 executable (differential run possible), 39 check-only
(markup/data/schema/proof/hardware/shader/HDL, plus project-scaffold
languages — gleam/elm/rescript/chisel/move/cairo — where a bare temp dir
cannot run them). Check-only targets report `skipped` in differential
mode naming the reason, never `mismatch` for not printing; compile mode
is how they are checked. Data formats fall back to stdlib parsers
(python3 json/tomllib/xml, ruby YAML) labelled `syntax`. Some checkers
execute top-level code because the language has no parse-only mode
(elixir, perl `BEGIN`, APL, MATLAB/Octave, Smalltalk, F# fsi) — noted in
each spec's reason. Coverage is asserted in `tests/verify-all93.test.ts`:
every preset has a spec, and with all tools forced missing every
language reports `skipped` naming its tool.

| Language | Checker tool(s) | Differential |
|---|---|---|
| ada | `gnatmake` | run |
| agda | `agda` | check-only |
| apl | `apl` | run |
| arm64 | `clang` | check-only |
| asciidoc | `asciidoctor` | check-only |
| bash | `bash` | run |
| c | `gcc` | run |
| cairo | `cairo-compile` / `scarb` | check-only |
| chisel | `scalac` | check-only |
| clojure | `clj-kondo` | run |
| cobol | `cobc` | run |
| common-lisp | `sbcl` | run |
| coq | `coqc` | check-only |
| cpp | `g++` | run |
| crystal | `crystal` | run |
| csharp | `csc` / `mcs` / `dotnet` | run |
| css | `stylelint` | check-only |
| cuda | `nvcc` | run |
| d | `dmd` / `ldc2` | run |
| dafny | `dafny` | run |
| dart | `dart` | run |
| elixir | `elixirc` / `elixir` | run |
| elm | `elm` | check-only |
| erlang | `erlc` | run |
| fish | `fish` | run |
| fortran | `gfortran` | run |
| fsharp | `dotnet` | run |
| fstar | `fstar.exe` / `fstar` | check-only |
| gleam | `gleam` | check-only |
| glsl | `glslangValidator` | check-only |
| go | `go` | run |
| graphql | `graphql-inspector` | check-only |
| groovy | `groovyc` | run |
| haskell | `ghc` | run |
| hlsl | `dxc` | check-only |
| html | `tidy` | check-only |
| idris2 | `idris2` | run |
| isabelle | `isabelle` | check-only |
| java | `javac` | run |
| javascript | `node` / `bun` | run |
| json | `jq` / `python3` | check-only |
| julia | `julia` | run |
| kotlin | `kotlinc` | run |
| latex | `pdflatex` / `tectonic` | check-only |
| lean4 | `lean` | run |
| lua | `luac` / `lua` | run |
| markdown | `pandoc` | check-only |
| matlab | `octave-cli` / `octave` | run |
| metal | `xcrun` | check-only |
| move | `move` | check-only |
| nim | `nim` | run |
| nix | `nix-instantiate` | run |
| objective-c | `clang` | run |
| ocaml | `ocamlc` | run |
| opencl | `clang` | check-only |
| org | `pandoc` | check-only |
| pascal | `fpc` | run |
| perl | `perl` | run |
| php | `php` | run |
| powershell | `pwsh` | run |
| prolog | `swipl` | run |
| protobuf | `protoc` | check-only |
| purescript | `purs` | check-only |
| python | `python3` | run |
| r | `Rscript` | run |
| racket | `raco` | run |
| reason | `refmt` | check-only |
| rescript | `bsc` | check-only |
| rst | `pandoc` / `rst2html` | check-only |
| ruby | `ruby` | run |
| rust | `rustc` | run |
| scala | `scalac` | run |
| scheme | `guile` | run |
| scss | `sass` | check-only |
| smalltalk | `gst` | run |
| solidity | `solc` | check-only |
| sql | `sqlite3` | run |
| swift | `swiftc` / `swift` | run |
| thrift | `thrift` | check-only |
| toml | `taplo` / `python3` | check-only |
| typescript | `tsc` / `bun` | run |
| typst | `typst` | check-only |
| verilog | `iverilog` / `verilator` | check-only |
| vb | `vbnc` | run |
| verilog | `iverilog` / `verilator` | check-only |
| vhdl | `ghdl` | check-only |
| wat | `wat2wasm` | check-only |
| wgsl | `naga` | check-only |
| wolfram | `wolframscript` | run |
| x86_64 | `clang` | check-only |
| xml | `xmllint` / `python3` | check-only |
| yaml | `yq` / `ruby` | check-only |
| zig | `zig` | run |

SQL caveat: emitted SQL is PostgreSQL **plpgsql** (`CREATE OR REPLACE
FUNCTION ... $$ ... LANGUAGE plpgsql`, `DO`/`RAISE NOTICE`). sqlite3
cannot parse that, and there is no parse-only `psql` without a server, so
plpgsql emission is a **named skip** ("emitted SQL is PostgreSQL plpgsql
— sqlite3 cannot parse it..."), never a sqlite verdict. Plain
schema-free SQL is executed against an empty in-memory DB and labelled
`syntax`. A checker that cannot judge the code at all skips via
`applies`/`notApplicableReason` in `src/verify.ts` instead of running.

`syntax`/`transpile` only prove the text parses — the mode is in every
result so a parse-check is never mistaken for a typecheck. Per-process
timeout (default 30s), stdout/stderr capped at 64KiB, temp dirs removed.

## API

```ts
import { compileCheck, runCode, verifyTranslation, runCorpus, CORPUS,
         formatCorpusReport, toolchainInventory } from "./src/index";

await compileCheck(code, "rust");            // {status, mode, tool, stderr, ...}
await runCode(code, "python", { stdin });    // {status, stdout, exitCode, ...}
await verifyTranslation(src, "python", "go");            // differential
await verifyTranslation(src, "python", "go", { mode: "compile" });
const report = await runCorpus();            // built-in corpus x all targets
console.log(formatCorpusReport(report));
toolchainInventory();                        // what this machine can check
```

## CLI

```sh
bun src/cli.ts verify --from python --to rust examples/add.py [--compile-only] [--input text] [--json]
bun src/cli.ts corpus [--to rust,go] [--compile-only] [--fail-on-skip] [--json]
```

Exit codes — verify: `0` verified/compile-ok · `2` refused · `3`
mismatch/compile-/run-failed · `4` skipped. Corpus: `0` no failures
(skips printed) · `3` failures, or skips with `--fail-on-skip` (CI gate on
a machine that is supposed to have every toolchain).

## Corpus

`CORPUS` in `src/corpus.ts`: 9 cases. The original 4 (add/clamp/sum,
fib/classify/interp, arrays/while targeting every registered language;
TS gcd/strings restricted to JS — TS `number` is IR float and diverges
on typed targets) plus construct cases targeting the 54 executable
languages (`EXECUTABLE_TARGETS`, derived from the verify specs):
strings-concat, collections-dict-list, classes-counter,
errors-try-except, async-fetch (JS source). Classes/try currently
refuse on every target (Python parser has neither yet) — refused
entries, not hidden; they start verifying/mismatching when the parser
grows them. An emitter crash during translation is likewise reported
as `refused` naming the crash instead of crashing the corpus
(async JS -> bash stack-overflows today). Each case pins
`expectedStdout`; if the source stops printing it, the entry is a
mismatch, so the corpus cannot rot silently. Entries are in
deterministic (case, target) order; concurrency defaults to 4.

## Observed on the dev VM (2026-12-28, megacook-verify)

Toolchains present before: `bun`, `node`, `python3`, `perl`, `gcc`,
`g++`, `clang`, `bash`, `sqlite3`. Installed via apt during this track:
`lua5.4`/`luac`, `php-cli`, `ruby`, `jq`, `libxml2-utils` (`xmllint`) —
so PHP/Ruby/Lua/JSON/XML/YAML(ruby fallback) now really check+run.
`golang-go` + `rustc` install was attempted twice and OOM-killed under
parallel-track memory pressure; Go/Rust (and Java/Kotlin/Swift/Dart/
Scala/Haskell/Elixir/Zig/Julia/OCaml/R/C#/every check-only tool except
jq/xmllint/clang/stdlib parsers) remain **skipped, tool named** — their
argv wiring is fake-tool tested only, none are verified here.

Corpus is now 9 cases / 542 entries. Full-matrix counts, combining
real runs for every present-toolchain target (83 entries) with
deterministic refused/skipped accounting for missing-tool targets
(translate + entry-point check, no spawn): **28 verified, 9 mismatch,
10 compile-failed, 1 run-failed, 219 refused, 275 skipped.** A single
`runCorpus()` over all 542 was OOM-killed at concurrency 4 under
parallel-track load, hence the split method; the ts/js slice
(16 = 12 verified + 4 refused classes/errors) is asserted in tests.
Real bugs exposed: bash sum_to returns 15 not 55 and bash fib forks
exponentially (run timeout — and it wedged verify itself until timeout
learned to kill the process tree, see below); strings->Perl
`hello-slop` vs `0`; strings->C++ and collections->C compile-fail;
async->Python prints nothing; async->Bash emitter-crash refused;
arm64/x86-64/OpenCL/ObjC emitted code fails clang (ObjC: no Foundation
headers on Linux). Earlier in the track, before a VM restart dropped
the apt installs, strings/collections also verified to Ruby/Bash and
async to Lua/Ruby; strings/collections->Lua run-failed.

Suspected from reading emitted code, **not** compiler-observed (no
toolchain here) — the corpus will confirm or clear each on a full machine:

- Swift emit: `for (i in 1..<16)` and `${...}` interpolation are not valid
  Swift; `_main` also never called.
- Rust emit: a `Vec` passed by value then indexed afterwards
  (`count_even(nums)` then `nums[0]`) is a use-after-move.
- Go emit from TS: `const t = y` inside a loop is not a constant
  expression.
- Bool/float printing diverges (`True`/`true`, `2.0`/`2`) — asserted as
  mismatches in `tests/verify.test.ts`, not hidden.
- `len()`/`append()` emit untranslated (`len(nums)`, `nums.append(9)`)
  and run-fail on TS/JS/Perl — collections case avoids them on purpose.

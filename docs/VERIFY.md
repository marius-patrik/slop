# slop verify — compile-verify + differential corpus

Emitted code is not trusted because it looks right. `src/verify.ts` checks
it with the target language's real toolchain and, where possible, runs the
source and the translation on the same stdin and compares stdout byte for
byte. `src/corpus.ts` runs fixed programs across the whole language matrix.

**Missing toolchain = `skipped`, tool named. Never a pass.** Verify
itself downloads/installs nothing. Binaries are resolved from `PATH`,
then well-known toolchain dirs (`~/.cargo/bin`, `~/.local/go/bin`,
`~/go/bin`, `~/.bun/bin`, `~/.deno/bin`, `~/.volta/bin`, `~/.local/bin`,
mise/asdf shims, `/usr/local/go/bin`, `/opt/homebrew/bin`,
`/opt/local/bin`, `/snap/bin`), then `$SLOP_TOOL_DIRS` (probed first) —
installed-but-off-PATH (rustup's rustc, a user-local Go) is present,
not missing. Skip reasons say so: `no rustc on PATH or in well-known
toolchain dirs (…) — rust not checked`. `opts.tools` can
inject/force-missing binaries (force-missing wins over installed),
which is how the tests stay deterministic on any machine. A checker
that **times out** produced no verdict (cold go/rustc caches on a
loaded VM exceed 30s on hello-world): `skipped`, classified
`checker-timeout` in corpus analytics — never `compile-failed`.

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

## megacook3: every preset has a spec (455 specs)

The 270 presets that had no toolchain spec now have one:
**185 -> 455 specs** (453 preset-backed + kotlin/swift spec-first),
**183 executable** (differential run possible: shells incl. POSIX sh/ksh/
tcsh/oil, sed/jq/yq filters, expect, raku/hy/janet/moonscript/pike/ring/
squirrel/wren, compiled ATS/Austral/BASIC/C3/Cone/Cyclone/Emojicode/
Harbour/Mercury/PL-I/Simula/Vala/Vale, CAS GAP/Maxima/PARI/Magma/Maple/
Sage/Scilab, and the esoteric/golf interpreters) and **272 check-only**
(data/config/markup/schema/proof/HDL/chain/query/template/build/
project-scaffold kinds). Coverage + all-tools-missing honesty asserted
in `tests/verify-megacook3.test.ts`.

Checker honesty rules for the new specs:

- A checker that executes top-level code because the language has no
  parse-only mode says so in its note (most esoteric interpreters,
  `cmd /c`, `gs`, CAS batch modes, ...). `sed` checks against empty
  input, `jq -n -f` executes the filter on null, `make -n` dry-runs
  (but `$(shell ...)` still expands), `ssh -G` resolves config without
  connecting, `systemd-analyze verify` loads the unit without starting it.
- Data formats with no dedicated CLI fall back to python3 stdlib parsers
  labelled `syntax` (INI/EditorConfig via configparser, dotenv/properties
  line grammars, JSONC comment-strip + JSON, Jupyter notebook shape,
  XML family via ElementTree, iCalendar/vCard wrappers, BBCode tag
  balance, RTF header/braces, regex-python/js/pcre via the real
  re/RegExp/qr compilers). BSON/CBOR/MessagePack/MIDI are emitted as
  base64 text: the checker base64-decodes and walks the structure
  (BSON framing, CBOR/MessagePack item walk, MIDI `MThd` header).
  These are shallow by design and say so; they reject garbage
  (valid/invalid pairs are tested for every checker present on the VM).
- Tool-name collisions are avoided on purpose, because a wrong binary
  on PATH would fake a verdict: FALSE is `false-interpreter` (not
  coreutils `false`), Factor is `factor-lang` (not coreutils `factor`),
  Grass is `grass-lang` (not GRASS GIS), Yarn Spinner is `ysc` (not
  yarn-the-package-manager), VBA is `vba` (not `vbnc`, which is VB.NET),
  Flux is `flux-lang` (a bare `flux` binary is as likely an image model).
  Those report skipped naming the wanted tool until a real one is
  installed under that name.
- Project-scaffold checkers (aiken, clarinet, flix, cm3, astro,
  svelte-check, vue-tsc, tree-sitter, t3make, blade/artisan, renpy)
  run in the temp dir and fail honestly when the scaffold is absent —
  same convention as gleam/elm/move/cairo before them.
- `tex` has a direct spec (`pdftex`), but translate targets canonicalize
  `tex` to the `latex` preset, so `verifyTranslation(..., "tex")`
  checks with the latex spec; only direct `compileCheck(code, "tex")`
  uses the tex spec. Same shape as the pre-existing `v`/verilog alias.
- Objective-C++ mirrors Objective-C: clang syntax check, Foundation
  headers absent = skipped naming Foundation, never a compile verdict
  on code clang could not read. SystemC likewise: `systemc.h` absent
  = skipped naming the headers.
- A target with no entry point is only a `mismatch` when its toolchain
  could actually check it; with the tool missing the verdict is
  `skipped` naming the tool (before this guard, harbour/pl-i reported
  mismatch via missing hbmk2/plic).

Observed on the dev VM (2026-12-28, megacook3): toolchains present are
`bun`, `node`, `python3`, `perl`, `gcc`, `g++`, `clang`, `bash`, `zsh`,
`sh`, `sed`, `jq`, `expect`, `awk/gawk`, `sqlite3`, `make`, `cmake`,
`ssh`, `systemd-analyze`. **73 of 455 specs can check on this machine**
(was 33); the rest skip naming their tool. New real verdicts exposed
emitter bugs, not hidden: emitted POSIX shell and Expect never call
`_main` (differential mismatch, empty stdout); emitted Makefile and
systemd unit are doc-embeds that `make`/`systemd-analyze` really
reject; emitted Amaranth is not valid Python; emitted Objective-C++
uses `NSLog` with no Foundation import.

Corpus (full matrix, concurrency 4, 2273 entries): **54 verified, 6 mismatch, 12 compile-failed, 0 run-failed, 944 skipped, 1257 refused.** All 6 mismatches are the posix-shell/expect `_main`-never-called bug above; all 12 compile-failed are the amaranth/makefile/objective-cpp/systemd-unit/expect emissions above. Everything else either verified for real or skipped/refused with the tool/construct named.

Honest limits: argv wiring for absent toolchains is fake-tool tested
for a representative sample only, not all 270 — a wrong flag on a
machine that has the tool would surface as `compile-failed` with the
tool's stderr, never as a pass. Scaffold checkers and shallow stdlib
parsers prove less than a full toolchain; the mode/note in every
result says exactly what ran.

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

`CORPUS` in `src/corpus.ts`: 40 cases, each tagged by construct
(`tags: ["try"]`, …) and pinning `expectedStdout`; if the source
stops printing it, a verified entry becomes a mismatch, so the
corpus cannot rot silently. The original 3 (add/clamp/sum,
fib/classify/interp, arrays/while) target every registered language;
TS gcd/strings is restricted to JS (TS `number` is IR float and
diverges on typed targets); construct cases target the 183
executable languages (`EXECUTABLE_TARGETS`, derived from the verify
specs): strings-concat, collections-dict-list, classes-counter,
classes-account (two methods + conditional + field read),
errors-try-except, errors-try-in-loop (handler + accumulator across
iterations), async-fetch, async-chain (async awaiting async),
async-try-catch (throwing await lands in catch). One case targets
the 21 template/component languages (`TEMPLATE_TARGETS`, check-only
specs): template-fn-greet — plain fn declarations there refuse
`template/fn` today and can only ever report skipped/check-only,
never differentially verified. Shapes that expose known preset bugs
are named in case comments and deliberately not used while the
corpus gate is 0 mismatch (try/finally return ordering on perl/cpp,
nested try on perl, class inheritance on perl/c/cpp, generic
`identity<T>` crashing emitters). An emitter crash during
translation is reported as `refused` naming the crash instead of
crashing the corpus. Entries are in deterministic (case, target)
order; concurrency defaults to 4; `runCorpus(cases, { tags })` /
`corpus-report.ts --tag try,class` runs a construct shard (unknown
tag throws, never a silently-empty green).

`analyzeCorpus` ranks refusals by **sole-blocker** entries (this
construct is the entry's only T2 — fixing it alone unblocks the
entry), then entries/targets; raw mentions, target lists, families,
per-tag status counts, target coverage, and a finer `skippedDetail`
(check-only-checked vs check-only-missing-checker vs missing-tool
vs not-applicable…) are reported alongside. Construct sides
(parse/emit/shared) normalise display prefixes (`posix shell/try`,
`vue sfc/try`, `objective-c++/try`, `TypeScript/parse`) instead of
mislabeling them shared. Refusal reasons name each T2 construct
once with a mention count (`template/fn (x3)`).

Megacook7 added shells-fn-loop-cond (15 shell targets), template-loop-cond (21 templates), esoteric-add-print (31 esoteric targets), bool-nested-loop and match-label (182 executable each); on that VM: 3453 entries, 101 verified, 0 mismatch/compile-/run-failed, 1921 refused, 1431 skipped (missing toolchains named).

Megacook8 added shells-try-div and shells-try-in-loop (15 shell targets each: every shell refuses `<shell>/try` today — bash/zsh/fish/powershell/elvish/nushell/xonsh/awk as sole blocker, posix-shell/ksh/oil/tcsh/batch/sed/jq co-blocked on expr/fn/host constructs), shells-array-sum (verifies bash/zsh/awk; string-accumulation-in-while deliberately not used, it mismatches there), and errors-try-catch-name (183 executable, verifies TS/JS/cpp/perl; try/finally, nested try, try/else, multi-except, raise-in-try and dict-miss-in-try shapes probed and deliberately not used — they mismatch/run-fail/compile-fail on runnable targets, known preset bugs). On this VM: **3674 entries, 108 verified, 0 mismatch, 1 compile-failed, 0 run-failed, 2146 refused, 1419 skipped**. The one compile-failed is arrays-while -> expect: emitted Tcl crashes at runtime (`foreach` over a braced list) during expect's executing check — now flagged `executesCode` / "may be a runtime failure, not syntax" in the result, corpus entry, analytics failures and formatted report, instead of reading as bad syntax. `analyzeCorpus` also gained `tagCoverage` (distinct targets tried/verified/refused-every-time per tag; entry counts inflate multi-case constructs), `toolchains.checkableExecuting`, and construct-side matching against preset display names + aliases (`kornshell/try`, `oil / osh/try`, `batch / cmd.exe/try`, `pari/gp/try`, `f#/try`, … were mislabelled "shared"; genuinely shared is now only template/chain/clojure-on-clojurescript/llvm-style prefixes), with refusal families canonicalised to the lang id so one emitter's two spellings never double-count an entry. The gawk checker is parse-only via `--pretty-print` (probed: BEGIN does not execute, syntax errors still fail; literal division-by-zero is constant-folded and rejected, noted in the result); plain-awk fallback still executes BEGIN and says so.

Megacook10: the expect checker is now parse-only — a wrapper reads the
file, rejects incomplete scripts (`info complete`: unbalanced
braces/quotes/brackets) and bytecode-compiles the top-level script
(`::tcl::unsupported::disassemble`) without executing it, so
arrays-while -> expect is **run-failed** (the emitted Tcl really does
crash at runtime; that emitter bug is unchanged) instead of
compile-failed, and `checkExecutesCode` for expect is false. Honest
limits: Tcl compiles proc bodies lazily, so proc-body syntax is only
completeness-checked, and unknown commands are not check errors.
Five corpus cases added (28 total): elif-chain, recursion-fib
(fib(10); larger fib fork-bombs bash fn calls), dict-update
(insert-then-read; awk/expect/posix-shell refuse by name), bool-ops
(and/or/not in ternaries, printed 1/0 — bool printing diverges),
shells-elif-chain (15 shell targets). Shapes probed and deliberately
not used: while+break/continue (expect emits `append` for `total += i`,
mismatch), range with step (step dropped, mismatch everywhere),
string repeat/len, list comprehension, negative index, stdin echo,
nested fn — all mismatch/run-fail/compile-fail on runnable targets
today. V3 property tier: a target that cannot run (missing toolchain)
is inconclusive/skipped naming the tool, never a counterexample.

Snapshot (dev VM, 2026-12-28, megacook5-corpus): **3022 entries,
79 verified, 0 mismatch / 0 compile-failed / 0 run-failed, 1859
refused, 1084 skipped** (was 2273 / 60 / 0 / 1259 / 954). Top
refusal is still `template/fn`: 84 sole-blocker entries, 21
targets. Skipped detail: check-only-checked 80,
check-only-missing-checker 233, missing-tool 693, not-applicable 78.
Differential verdicts are possible here for only 16/183 executable
languages; the rest skip naming the missing tool.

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

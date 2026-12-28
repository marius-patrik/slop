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

`CORPUS` in `src/corpus.ts`: 4 cases (add/clamp/sum, fib/classify/interp,
arrays/while, TS gcd/strings restricted to JS — TS `number` is IR float and
diverges on typed targets). Python cases target every registered language.
Each case pins `expectedStdout`; if the source stops printing it, the entry
is a mismatch, so the corpus cannot rot silently. Entries are in
deterministic (case, target) order; concurrency defaults to 4.

## Observed on the dev VM (2026-12-28)

Toolchains present: `bun`, `node`, `python3`, `gcc`, `g++`, `sqlite3`.
All 18 languages now have a toolchain spec. Full corpus (52 entries):

- Compile-only: **13 compile-ok, 37 skipped, 2 refused** (was 7/43/2
  before C/C++/Zig/Haskell/Elixir/Lua/SQL specs; +6 = 3 Python cases ×
  C/C++ now really compiled by gcc/g++).
- Differential: **11 verified, 5 mismatch, 34 skipped, 2 refused.**
  Verified adds Python → C++ (all 3 cases) and Python → C
  (add-clamp-sum) on top of TypeScript/JavaScript.
- Mismatch (real bugs, exposed by actually running the C):
  Python → C fib-classify-interp prints a garbage integer instead of
  `fizzbuzz` (string result printed as `%lld`); arrays-while
  `count_even` returns 0. C++ passes both. Python → Kotlin still emits
  `fun _main()` which is never called (caught without kotlinc).
- Skipped, tool named: Zig/Haskell/Elixir/Lua (no `zig`/`ghc`/
  `elixirc`/`luac` here — argv wiring is fake-tool tested only),
  Go/Rust/Java/C#/PHP/Ruby/Swift/Kotlin, and SQL: sqlite3 is present
  but the emitted plpgsql is a named skip, **not** a pass. None of
  these are verified.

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

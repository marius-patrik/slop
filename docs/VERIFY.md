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

Toolchains present: `bun`, `node`, `python3` only. Full corpus:
**31 entries — 7 verified, 3 mismatch, 21 skipped.**

- Verified: all Python cases → TypeScript + JavaScript, TS case → JS.
- Mismatch (real bug, caught without kotlinc): Python → Kotlin emits
  `fun _main()` which is never called; the program prints nothing.
  Entry-point analysis catches this even when the compiler is absent.
- Skipped: Go/Rust/Java/C#/PHP/Ruby/Swift (+Kotlin compile) — no
  toolchain on this machine. These are **not** verified.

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

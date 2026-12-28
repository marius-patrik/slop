# slop translator — what actually works

Honest status, not the pitch. slop translates a **subset** of each language
through a shared IR (`src/ir.ts`): `lift(source) -> IR -> emit(target)`, so
N languages need 2N adapters, never N². Every translation produces a loss
report; nothing is dropped silently *by design* — known exceptions are
listed under [Known gaps](#known-gaps-verified) below, because pretending
otherwise would be exactly the silent failure this project exists to avoid.

Snapshot: 2026-12-28. Registries change as presets land; regenerate the
tables any time with `bun src/cli.ts list` (backed by `listPresets()` /
`listFrameworks()`).

## Tiers — exact, bridged, or refused. No fourth.

| Tier | Meaning | Behaviour |
|---|---|---|
| **T0** | Exact | Emitted, report has no entries. Typical for same-language translation. |
| **T1** | Bridged | Emitted, every bridge is a report entry (`SLOP-LOSS-001`): semantics deltas, idiom changes, import/call rewrites, `any`/`Any`, unknown framework pair. |
| **T2** | Native-only / unsupported | **Refused**: `translate()` throws `Refusal`, CLI exits `2`, no code on stdout. `--allow-lossy` / `allowLossy: true` emits anyway, but the T2 entries stay in the report. |

Unsupported input is T2, never a silent pass: a lift/parse failure becomes a
`<Language>/parse` T2 entry (e.g. `Python/parse`), not a crash and not
best-effort output. Unknown language/framework names are a hard error
(CLI exit `1`) naming the known alternatives.

Cross-language translations almost always report **T1 semantics entries**
(`semantics/intOverflow`, `semantics/division`, `semantics/truthiness`,
`semantics/null`, `semantics/string`, `semantics/async`, `semantics/memory`)
whenever the two presets declare different semantics — conservatively, even
if the snippet never divides or overflows. That is deliberate: the delta is
declared per preset (mandatory, see
[ADDING-A-LANGUAGE.md](ADDING-A-LANGUAGE.md)), never assumed away.

## CLI

```sh
bun src/cli.ts translate --from ts --to python file.ts [--allow-lossy] [--report]
bun src/cli.ts translate --to python examples/add.ts   # --from inferred from extension
bun src/cli.ts translate --from ts --to python - < examples/add.ts   # stdin
bun src/cli.ts framework --from express --to fastify file.ts [--allow-lossy] [--report]
bun src/cli.ts list
```

- Translated code → **stdout**; loss report JSON (`slop.loss/1`) → **stderr**,
  only with `--report` — except on refusal, where the report always goes to
  stderr. Stdout stays pipeable.
- Exit codes: `0` ok (T0/T1, or T2 with `--allow-lossy`) · `1`
  usage/IO/unknown name · `2` refused.
- `--from` accepts name, id, or extension (`ts`, `typescript`,
  `lang/typescript`, `tsx`). Inferred from the file extension if omitted;
  required for stdin (`-`) and for `framework`.
- `--from=x` / `--to=x` forms work too.

## API

```ts
import {
  translate, tryTranslate, translateFramework,
  listPresets, listFrameworks, getPreset, getFramework, Refusal,
} from "./src/index"; // package export "." -> src/index.ts

const r = translate("export function add(a: number, b: number): number { return a + b; }",
                    "ts", "python");
r.code;     // "def add(a: float, b: float) -> float:\n  return (a + b)\n"
r.ir;       // the lifted IR module
r.irHash;   // canonical-IR hash (8 hex chars), stable across round-trip cycles
r.report;   // { schema: "slop.loss/1", source, target, tier, refused, entries[] }

// Non-throwing variant: refusal comes back as data.
const t = tryTranslate('eval("1 + 1")\n', "python", "ts");
// t = { refused: true, report: { tier: "T2", entries: [{ construct: "python/eval", ... }] } }

translateFramework(src, "express", "fastify"); // import/call mapping preset on IR
```

`translate(source, from, to, { allowLossy?, quietSemantics? })`.
`quietSemantics` suppresses the automatic semantics-delta T1 entries —
framework translation uses it internally; prefer leaving it off.

## Languages (pairs matrix)

Any registered language translates to any other via the IR. Hand-written
presets: TypeScript, JavaScript (TS preset + annotation stripping), Python.
Spec-driven data presets (`presetFromSpec` in `src/spec.ts`, keyword-normalise
lift, template emit, reported T1): Kotlin, Swift — lower fidelity than the
hand presets.

| from \ to | JavaScript | Kotlin | Python | Swift | TypeScript |
|---|---|---|---|---|---|
| **JavaScript** `.js .mjs .jsx` | T0 | ✓ | ✓ | ✓ | ✓ |
| **Kotlin** `.kt .kts` | ✓ | T0 | ✓ | ✓ | ✓ |
| **Python** `.py` | ✓ | ✓ | T0 | ✓ | ✓ |
| **Swift** `.swift` | ✓ | ✓ | ✓ | T0 | ✓ |
| **TypeScript** `.ts .tsx .mts` | ✓ | ✓ | ✓ | ✓ | T0 |

✓ = runs through the IR; expect T1 semantics entries cross-language and T2
refusal for constructs outside the subset below. There are no Go, Rust,
Java, or PHP presets yet — those names appear only as framework host
languages (next section) and fail as `unknown language` today.

### Supported subset (hand presets)

Functions (incl. `async`, arrow/lambda), params with types + defaults,
`let/const/var` and Python assignments/annotations, `if/else`, `while`,
`for-of` / `for x in ...` / `for x in range(...)`, C-style `for` (TS),
`return`, `break`/`continue`, assignments (`= += -= *= /=`), binary/unary
ops, calls, member/index access, arrays, maps/objects, string interpolation
(template literals / f-strings), imports, interfaces/`type {…}` and Python
classes lowered to structs, enums, comments (TS), `console.log` ↔ `print`.
Types: `number/int/float`, `string/str`, `boolean/bool`, `void/None`,
`any/Any` (T1), arrays, `Map`/`Record`/`dict`, `Promise`, named/generic
types, `T | null` / `Optional[T]`.

Not in the IR, therefore refused or unhandled — **these are not full
compilers**: no type checking or name resolution, no classes with methods /
inheritance, no `try/catch`, `switch`, destructuring, decorators, macros,
generics beyond named type arguments, JSX (`.tsx` is a registered extension,
not a JSX parser), or stdlib beyond call renames. Names are not
case-converted (`sumTo` stays `sumTo` in Python, `sum_to` stays in TS).
Top-level statements lift into a synthetic `_main`: Python emit unwraps it,
TypeScript emit keeps `function _main() { … }`.
TypeScript `number` is IR `float`, Python `int` is IR `int`, so
`int -> number -> float` changes once across a Python-first round trip
(reported); a TypeScript-first cycle is hash-stable (see
`tests/core.test.ts`).

## Frameworks / libraries

A framework preset is a name + host language; a **pair preset** adds import
rewrites and dotted-call renames applied on the IR (`definePair`). Registered
frameworks: actix, angular, axios, axum, django, echo, express, fastapi,
fastify, fiber, flask, gin, httpx, koa, laravel, lodash, numpy, pandas,
react, requests, rocket, spring, svelte, underscore, vue.

Pair presets that **run today** (both host languages have presets):

| Pair | What it rewrites |
|---|---|
| express ↔ fastify, lodash ↔ underscore, fastapi → flask | import source only |
| express → koa | import; `res.json`/`res.send` → `ctx.body` |
| express → fastapi | import; `res.json` → `return` |
| flask → fastapi | import; `app.route` → `app.get` |
| react → vue | import; `useState`/`useRef` → `ref`, `useEffect` → `watchEffect`, `useMemo` → `computed` |
| vue → react | import; `ref` → `useState`, `computed` → `useMemo`, `watchEffect` → `useEffect` |
| react → svelte | import; `useState` → `state`, `useEffect` → `effect` |
| requests ↔ httpx, axios → requests, requests → axios | import; `.get`/`.post` calls |

Registered but **not runnable yet** — pair table exists, host preset doesn't,
so they fail as `unknown language` until Go/Rust presets land:
express → gin, gin → echo, express → axum. Frameworks whose host has no
preset at all (actix, axum, echo, fiber, gin, laravel, rocket, spring) are
names in the registry only.

**No pair preset is not a refusal.** `express -> vue` (or any unlisted pair
with runnable hosts) still translates the host language, keeps API calls
verbatim, and reports a T1 `fw/no-pair-preset` entry. Add a pair with
`definePair(from, to, calls, imports)` — see
[ADDING-A-LANGUAGE.md](ADDING-A-LANGUAGE.md).

Framework translation is shallow by design: it renames imports and calls,
it does not adapt handler signatures, middleware models, lifecycles, or
return conventions. `res.json -> return` is a call rename, not a proof the
result is idiomatic FastAPI. Every rewrite is a T1 entry; review the report.

## Known gaps (verified 2026-12-28)

Disclosed so nobody trusts output past them. Fixes belong in the presets,
not in callers working around them silently.

- **Python `#` comments hang the lift** (infinite loop, even a comment-only
  file). Do not feed commented Python until fixed; `examples/add.py` is
  comment-free for this reason.
- **Python `elif`** fails to lift → T2 `Python/parse` refusal. Use nested
  `else: if …:` (as in `examples/add.py`).
- **Python `eval`/`exec` are only flagged statement-initially.**
  `eval("…")` refuses (T2 `python/eval`); `x = eval("…")` and
  `return eval("…")` are **not** caught today.
- **Python classes** lower to structs from annotated fields; methods are
  dropped (T1 only when the class has no fields).
- **TS C-style `for` step** only accepts `i++`-style steps; `i += 1` or
  `i = i + 1` refuse as T2 `TypeScript/parse`.
- **JavaScript emit** strips parameter annotations by regex but a
  return-type annotation can survive (`function add(a, b): number { … }` —
  not valid JS). Interfaces/type aliases are removed. Reported T1
  `javascript/types`, but check the output.
- **Framework rewrites don't rename import aliases or named specifiers**:
  express → fastify yields `import express from "fastify"` and `express()`
  stays; react → vue keeps `useState` inside the import braces while calls
  become `ref(...)`. Rename by hand after translating.
- `--allow-lossy` emits T2 constructs verbatim-ish; the result is **not**
  guaranteed to be valid or equivalent target code. The report is the
  contract, not the output.

## Examples & tests

- `examples/add.ts` / `examples/add.py` — same functions, both presets:
  `bun src/cli.ts translate --to python examples/add.ts --report`,
  `bun src/cli.ts translate --to ts examples/add.py --report`.
- `tests/core.test.ts` — TS↔Python, round-trip IR hash, refusal, unknown
  language, preset semantics validation.
- `tests/frameworks.test.ts` — express→fastify, requests→httpx,
  react→vue, unknown-pair T1.

Run: `bun test tests/core.test.ts tests/frameworks.test.ts`.

## C / C++ / Zig presets (2026-12-28)

Hand presets: `src/langs/c.ts` (shared C-family core), `src/langs/cpp.ts`
(thin C++ config), `src/langs/zig.ts`. Registered as `lang/c` (`.c .h`),
`lang/cpp` (`.cpp .cc .cxx .hpp .hh`, name `C++`), `lang/zig` (`.zig`), so
they translate to/from every other registered language through the IR.

- **C lift:** `#include` -> import, literal `#define` -> const (function-like
  macros T2), fn/struct/union/enum/typedef, pointers bridged as `option`
  (T1), `printf`/`puts` <-> `print`, for/while/do-while. switch/goto/labels,
  malloc/free family, ternary, conditional compilation: T2.
- **C++ lift:** namespaces unwrapped (T1), classes -> struct +
  `Class_method(self, ...)` fns (ctor -> `Class_new` returning a value),
  `std::string/vector/map/optional/smart pointers`, references (T1),
  range-for, lambdas, `std::cout` <-> `print`. Templates, inheritance,
  `new`/`delete`, try/catch, operator overloads: T2.
- **Zig lift:** `const X = struct/enum { ... }` (+ methods ->
  `X_method`), `?T` optional, `[]const u8` string, slices/arrays,
  `std.ArrayList`/`StringHashMap`, captures (`for (xs) |x|`, `if (opt) |v|`),
  ranges, `std.debug.print` <-> `print`, `@import`. Error unions/sets,
  `try`/`catch` (except `catch unreachable`, T1), `defer`, `comptime`,
  switch, unknown `@builtins`: T2.
- **Emit:** C/C++ emit picks its own `#include`s from what the code uses;
  `_main` becomes `main`; IR `print` becomes `printf`/`puts` (C, format
  specifiers inferred, T1) or a `std::cout` chain (C++). Zig emit inserts
  `const std = @import("std");` only when used, marks never-mutated `var`
  as `const` and unused locals/params with `_ = x;` (both are Zig compile
  errors otherwise). Global mutability is not in the IR: ALL_CAPS globals
  emit as constants, others as mutable globals, in all three.
- **Verification:** `tests/c-cpp-zig.test.ts` compile+run checks emitted
  C/C++ with gcc/g++ when present (round-trip and Python->C/C++ programs,
  stdout asserted). **Zig emit is not compile-verified** — no zig compiler
  in the dev environment; it is textually tested only.

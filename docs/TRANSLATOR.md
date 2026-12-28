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

translateFramework(src, "express", "fastify"); // import/alias/call mapping preset on IR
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

### Haskell, Elixir, Lua, SQL (hand presets, 2026-12-28)

- **Haskell** `.hs .lhs`: equations + guards + literal-pattern equations
  (if chains), signatures, `data` record -> struct / payload-free sum ->
  enum, `do` blocks, tail `if`/`case`, list comprehensions/ranges, `let`/
  `where`, lambdas. Nested if/case expressions, constructor patterns,
  payload ADTs, typeclasses, monad operators: T2.
- **Elixir** `.ex .exs`: `defmodule` flattened (`defstruct` -> struct,
  `def`/`defp` -> fn, `@attr` -> const), `cond`/`case` (literal patterns),
  comprehensions -> forEach, pipe, maps/keyword lists/atoms/tuples,
  `IO.puts` -> print. Guards, multi-clause/pattern params, macros,
  processes: T2. Emit: while/break/continue T2 (recursion required).
- **Lua** `.lua`: `local function`/`function`, tables -> array/map,
  numeric + generic `for`, `elseif`, `while`/`repeat`, `require` ->
  import, `#xs` -> len, `..` -> +. Goto, metatables, coroutines,
  varargs, non-1 for-step: T2; emit `continue` T2. 1-based indexing is
  reported T1, not rebased.
- **SQL** `.sql` (Postgres-flavoured): `CREATE TABLE` -> struct,
  `CREATE TYPE AS ENUM` -> enum, `CREATE FUNCTION` (plpgsql/sql body) ->
  fn, view -> const. Queries/DML lift to structured IR calls
  (`select({columns, from, where, orderBy, limit})`, `insert`/`update`/
  `delete` likewise) and emit back to SQL; `CASE` -> `caseWhen(...)`.
  CTEs, subqueries, UNION, transactions, most other DDL: T2. NULL
  three-valued logic is not modelled.

## Frameworks / libraries

A framework preset is a name + host language; a **pair preset** adds import
rewrites, an **alias rename map**, and callee-only call renames applied on
the IR (`definePair(from, to, calls, imports, aliases)`). Registered
frameworks: actix, angular, axios, axum, django, echo, express, fastapi,
fastify, fiber, flask, gin, httpx, koa, laravel, lodash, numpy, pandas,
react, requests, rocket, spring, svelte, underscore, vue.

Alias renames apply in every position the name can appear — import
specifiers, the default-import alias (including user-chosen ones:
`import e from "express"` → `import fastify …; fastify()`), bare
references, member chains called or not (`React.useState`, `res.json`),
and named types — so the import and its use sites always agree.
`calls` renames apply in callee position only (`res.json` → `return` is
only valid as a call). Identity entries (`useId` → `useId`, `_` → `_`)
declare "same name in target". Map-literal keys, declaration names,
strings and comments are never renamed. A name bound locally anywhere
(let/const/fn/param) is not renamed as a bare reference — the IR has no
scope info, so shadowing is conservative — and the report says so
(`fw/alias-shadowed`); explicit dotted entries still apply. Imported
names with no alias stay verbatim with a `fw/alias-unmapped` entry, and a
rename target colliding with a top-level binding is `fw/alias-collision`.
Each distinct rename is one aggregated T1 entry: `fw/alias`
(`useState -> ref (2 uses)`), alongside `fw/import` for the source
rewrite. Inspect a map with `getAliasMap(from, to)`; apply one directly
with `applyAliasMap(module, aliases, { calls?, imports? })` (pure).

Pair presets (40; `bun src/cli.ts list` is canonical):

| Pair | Alias map (excerpt) |
|---|---|
| express ↔ fastify ↔ koa | `express`/`fastify`/`Koa` default alias; express→koa `res.json`/`res.send` → `ctx.body` |
| express ↔ fastapi, flask ↔ fastapi, django ↔ flask | `express`↔`FastAPI`, `Flask`↔`FastAPI`, `JsonResponse`↔`jsonify` |
| react → vue / svelte / angular | `useState`→`ref`/`state`/`signal`, `useEffect`→`watchEffect`/`effect`/`effect`, `useMemo`→`computed`/`derived`/`computed`, `useContext`→`inject`/`getContext`/`inject` (+ `React.*` forms) |
| vue → react / svelte / angular, svelte → react / vue, angular → react / vue | reverse maps (`ref`→`useState`/`state`/`signal`, `signal`→`useState`/`ref`, …) |
| requests ↔ httpx ↔ axios | module alias + `.get`/`.post` calls |
| lodash ↔ underscore | `_` identity, module alias |
| gin ↔ echo ↔ fiber, express → gin/axum, axum ↔ actix | route-call renames (`r.GET`→`e.GET`/`app.Get`), `Router`↔`App` |

**No pair preset is not a refusal.** `express -> vue` (or any unlisted pair
with runnable hosts) still translates the host language, keeps API calls
verbatim, and reports a T1 `fw/no-pair-preset` entry. Add a pair with
`definePair(from, to, calls, imports, aliases)` — see
[ADDING-A-LANGUAGE.md](ADDING-A-LANGUAGE.md).

Framework translation is shallow by design: it renames imports, aliases
and calls; it does not adapt handler signatures, middleware models,
lifecycles, or return conventions. `useState -> ref` is an alias rename,
not a proof the result is idiomatic Vue. Every rewrite is a T1 entry;
review the report.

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
- **Named-import `as` aliases are dropped by the TS/Python lift**
  (`import { useState as us }` keeps only `useState`), so alias renaming
  cannot follow a renamed specifier's local name. Default/module aliases
  (`import e from …`, `import requests as rq`) are kept and renamed.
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
  react→vue/svelte/angular, alias maps (unmapped/shadowed/collision), unknown-pair T1.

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

## Dart / Scala presets (2026-12-28)

Hand presets sharing one core: `src/langs/dart-scala.ts`, thin configs in
`src/langs/dart.ts` / `src/langs/scala.ts`. Registered as `lang/dart`
(`.dart`) and `lang/scala` (`.scala .sc`), so they translate to/from every
other registered language through the IR (20 languages total). Emit targets
idiomatic Dart and Scala 3 top-level `def`s (no wrapper object).

- **Semantics (both):** `wrap / trunc / strict-bool / null / utf16 /
  future / gc` — identical blocks, so Dart↔Scala reports no semantics
  delta. Width is not in the schema: Dart `int` is signed 64-bit, Scala
  `Int` is 32-bit (`Long` 64-bit), so overflow points differ. Dart integer
  division is `~/` (truncates, IR `//`); Dart `/` always yields `double`,
  so emitting IR `/` as Dart `/` is T1 `dart/float-division`. Dart `%` is
  Euclidean, Scala `%` truncating remainder: T1 `<lang>/modulo`.
- **Lift subset:** imports (`show`/`hide`/`as`, Scala braces/wildcard),
  classes + `case class` -> struct fields (primary-ctor/`this.x` params
  included), methods/getters -> `Class_method(self, ...)` fns with
  `this.x`/bare-field/sibling-call rewriting, statics/object members ->
  `Class_member`/`Object_member`, enums (Dart + Scala 3 `case`), typedef /
  type alias, functions (arrow/`=>`, defaults, Dart named/optional params
  positional-ised T1, Scala currying flattened T1), `var`/`final`/`const`
  and `val`/`var`, `if/else`, `while`, Dart C-style + for-in `for`, Scala
  `for (x <- xs)`, `0 until/to n`, `xs.foreach`, `return`, `break`/
  `continue` (Dart), arrays/maps/set literals (set T1 -> array),
  `List/Map/Set/Option` types, Dart `T?` nullable, string interpolation
  (`$x`, `${...}`, Scala `s`/`f` strings, raw + triple-quoted), lambdas
  (typed/untyped, Scala brace lambda), `print`/`println` -> `print`,
  `xs.length` -> `len(xs)`, `toString/toInt/toDouble` -> `str/int/float`,
  `getOrElse` -> `??`, `is`/`as` <-> `isInstanceOf`/`asInstanceOf`,
  Scala infix calls, `::` cons, `->` pairs.
- **Emit:** `_main`/parameterless `main` -> Dart `void main()` / Scala
  `def main(args: Array[String]): Unit`; struct -> Dart class with
  `this.`-ctor / Scala `class Name(val x: T, ...)`; index -> Dart `xs[i]`
  / Scala `xs(i)` (T1 `scala/index-apply`); multi-arg `print` joined into
  one interpolated string (T1). Round-trip `lift -> emit -> lift` IR hash
  is stable for the tested subset in both languages.
- **T2 (refused, never silent):** Dart async/await + generators, mixins
  (declaration and `with`), cascade `..`, extension methods, factory/
  redirecting constructors, records, collection if/for/spread, switch,
  try/catch, ternary; Scala implicits/`given`/`using` + context bounds,
  macros/`inline`/quoted, traits (with or without implementation),
  extension methods, opaque types, `match`, pattern bindings,
  placeholder lambdas, for-yield/multiple generators/guards, if-as-
  expression, enum payloads; async IR and `break`/`continue` on Scala
  emit. `--allow-lossy` emits anyway with the T2 entries kept.
- **Known gaps:** no type checking; inheritance/`implements`/`derives`/
  annotations/sealed-abstract modifiers dropped with T1 entries; field
  initializers dropped (T1, IR struct fields have no defaults); untyped
  params/fields emit as `dynamic`/`Any`; Scala indentation-based bodies
  (no braces) only lift as a single statement; nested block comments and
  Dart adjacent-string concatenation are not handled (parse refusal, T2);
  emitted code is textually tested only — no Dart/Scala compiler was run.

## Megacook track B (46 presets, `src/langs/megacook-b.ts`)

137 implemented presets + Kotlin/Swift spec = 139 total; taxonomy 429
formats, 290 registered-but-unimplemented. Families share engines because
the grammars genuinely share shape; per-language config carries keywords,
print, types, entry point and the T2 scan:

- Brace: Haxe, Odin, Hare, Carbon, Chapel (+ AWK variant, BEGIN block).
- Pony (actor/create, env print), Mojo + Starlark (Python-shaped lift,
  T1 reported), Bazel BUILD (rule calls with kwargs), ClojureScript
  (Clojure core, JS interop T2).
- Functional: Roc, Unison, Futhark, Dhall (juxtaposition calls,
  if-then-else expressions; Futhark/Dhall have no print and refuse it).
- Red/REBOL (left-to-right evaluation, arity-known calls), Io (method
  slots), Self/Newspeak (keyword selectors flattened to one IR name, T1).
- Keyword/end: Dylan, Eiffel (Result, from/until/loop), Oberon,
  Modula-2, Modula-3, Simula, ALGOL 68 subset.
- Array explicit subsets: J (`3 :` verbs), k, q, BQN (𝕨/𝕩 blocks), Uiua
  (single-operator tacit definitions). Tacit trains/modifiers refuse T2.
- Stack: Forth, Factor, PostScript — postfix bodies simulated over an
  expression stack; dup/drop/swap/over resolved in simulation, control
  words become IR if/while/forRange.
- Script/config: Tcl, sed (command-table data model), jq, yq (filter =
  main(input) return), HCL (blocks as const maps), Dockerfile
  (instruction table), Makefile (target maps), CMake (commands, set,
  function, message), CUE (definitions as structs), Jsonnet, Pkl.
  Config/data presets refuse fn bodies on emit; no-IO presets refuse
  print — never fake-emitted.

Tests: `tests/megacook-b.test.ts` — per language round-trip emit
idempotence, cross to Python, precise T2 refusal construct, and
Python->language emit-or-honest-refuse.

# Adding a language (or framework) to slop

A language is a **preset**: data + `lift` (source → IR) + `emit` (IR →
source). Register one preset and it translates to/from every other
registered language through the IR — 2N adapters, never N². There are two
ways in, cheapest first:

0. **LSP bootstrap** — declarative definition + harvest from the
   language's own LSP (`docs/LSP-BOOTSTRAP.md`). Cheapest for languages
   with a server; semantics still authored.
1. **Spec preset** — a C-like language as pure data (`presetFromSpec`,
   `src/spec.ts`). Kotlin and Swift shipped this way (~15 lines each).
2. **Hand preset** — `definePreset` with your own lift/emit
   (`src/langs/typescript.ts`, `src/langs/python.ts` are the references).

Either way the **semantics block is mandatory**. That is the whole point:
slop never guesses what your language does on overflow, division,
truthiness, null, strings, async, or memory. Undeclared = invalid preset =
`definePreset` throws `SLOP-PRESET-001 … semantics.<field> undeclared`
before registering anything.

## Semantics: all seven, no defaults

```ts
semantics: {
  intOverflow: "wrap" | "panic" | "bigint" | "float53",
  division:    "trunc" | "floor" | "float",
  truthiness:  "c-like" | "python" | "strict-bool",
  null:        "null" | "none" | "option" | "nil",
  string:      "utf8" | "utf16" | "bytes",
  async:       "promise" | "coroutine" | "future" | "goroutine" | "none",
  memory:      "gc" | "rc" | "manual" | "ownership",
}
```

Pick what the language actually does, not what you wish it did:

| Field | Why it matters | Examples |
|---|---|---|
| `intOverflow` | `MAX + 1` wraps, traps, grows, or loses precision | Go/Rust-release `wrap`, Swift `panic`, Python `bigint`, TS `float53` |
| `division` | `-7 / 2` is `-3` (trunc), `-4` (floor), or `-3.5` (float) | C/Go/Rust `trunc`, Python `floor`, TS `float` |
| `truthiness` | Is `if (0)` / `if ("")` / `if ([])` legal, and what does it mean? | TS `c-like`, Python `python`, Rust/Swift `strict-bool` |
| `null` | Absence is a value, `None`, an `Option`, or `nil` | TS `null`, Python `none`, Swift `option`, Go `nil` |
| `string` | Indexing/slicing/length semantics differ by encoding | Python/Rust `utf8`, TS/Kotlin `utf16` |
| `async` | The concurrency model code is written against | TS `promise`, Python/Kotlin `coroutine`, Rust/Swift `future`, Go `goroutine` |
| `memory` | Who frees, and what aliasing is legal | most `gc`, Swift `rc`, C `manual`, Rust `ownership` |

You don't write delta logic: `semanticsDelta()` compares your block with
the other preset's on every cross-language translation and emits a T1
`semantics/<field>` entry per difference. Declare honestly and the loss
report is honest for free. Declare wrong and every report involving your
language lies — this block is a contract, review it like one.

## Path 1: spec preset (C-like languages, data only)

If your language is brace-and-keywords shaped, start here. Lift
keyword-normalises to TypeScript shape and reuses the TS lift (reported
T1); emit is a template over the IR. Replace it with a hand preset later
under the same id when fidelity matters.

```ts
import { presetFromSpec } from "../src/index"; // src/spec.ts

presetFromSpec({
  name: "Kotlin", extensions: ["kt", "kts"],
  fn: "fun", letConst: "val", letVar: "var",
  print: "println", trueLit: "true", falseLit: "false", nullLit: "null",
  semi: false,
  types: { int: "Int", float: "Double", bool: "Boolean",
           string: "String", void: "Unit", any: "Any" },
  arrayOf: "List<{of}>",
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
               null: "null", string: "utf16", async: "coroutine", memory: "gc" },
});
```

`LanguageSpec` also takes `paramStyle: "name-type" | "type-name"` and
`retArrow`. Register the call where it will be imported (spec presets live
at the bottom of `src/spec.ts`, which `src/index.ts` re-exports).

## Path 2: hand preset with `definePreset`

```ts
// src/langs/go.ts
import type { Module } from "../ir";
import { Losses } from "../loss";
import { lex, Parser } from "../parse";          // shared lexer/parser
import { definePreset } from "../preset";
import { exprStr, indent, stmtsStr } from "../emit"; // shared emitters

export const go = definePreset({
  schema: "slop.preset/1",          // literal, required
  id: "lang/go",                    // ^[a-z][a-z0-9_-]*/[a-z][a-z0-9_-]*$
  name: "Go",
  extensions: ["go"],               // registry keys: id, name.toLowerCase(), each extension
  semantics: {                      // ALL SEVEN — see table above
    intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "nil", string: "utf8", async: "goroutine", memory: "gc",
  },
  lift(source) {
    const losses = new Losses();
    // Parse into IR decls (fn/struct/enum/const/import/alias/comment/native).
    // Anything you bridge: losses.t1("go/<construct>", "what changed and why").
    // Anything native-only: losses.t2("go/<construct>", "why it cannot leave")
    //   — translate() then refuses instead of emitting wrong code.
    // Never drop a construct without an entry. Ever.
    return { module: { decls: [] }, losses };
  },
  emit(module) {
    const losses = new Losses();
    // Render every IR decl kind; a `native` decl from another language is
    // losses.t2(`native/${d.lang}`, ...) plus a comment, never silent output.
    return { code: "", losses };
  },
});
```

Then register it for its side effect in `src/langs/index.ts`:

```ts
import "./typescript";
import "./python";
import "./go";        // <- one line; translate.ts imports langs/index
```

Notes that will save you an afternoon:

- **Registry keys collide silently.** `definePreset` registers `id`,
  lower-cased `name`, and each extension in one map. Don't claim an
  extension another preset owns (`.ts` is TypeScript's) unless you mean to
  replace it.
- **Reuse the shared frontend.** `lex`/`Parser` (`src/parse.ts`) and
  `exprStr`/`stmtStr`/`stmtsStr`/`renameCalls` (`src/emit.ts`) already
  handle expressions, statements, interpolation, and call renaming
  (`console.log` → IR `print` → your `print`). The TS/Python presets are
  mostly type tables + statement shapes on top of these.
- **Lift stdlib calls to IR-neutral names** (`print`, …) and rename back
  on emit, so other languages don't inherit your stdlib spelling.
- **Top-level statements** go into a synthetic `_main` fn decl (see both
  hand presets); decide whether your emit unwraps it (Python) or keeps it
  (TypeScript), and say so in `docs/TRANSLATOR.md`.
- **Losses are the API.** T1 = bridged, semantics kept, reported. T2 =
  refuse. If you're unsure whether a construct survives, it's T2 until a
  test proves T1. `--allow-lossy` exists for users who accept the risk;
  it does not make wrong output right.
- A lift that throws is caught by `translate()` and becomes a T2
  `<Name>/parse` refusal — safe, but a precise `t2` entry beats a parse
  error for constructs you recognise and reject on purpose (cf.
  `python/eval`).

## Adding a framework / library

Frameworks are names + host language; pair presets carry the rewrites
(`src/frameworks.ts`):

```ts
import { defineFramework, definePair } from "../src/index";

defineFramework({ id: "fw/gin", name: "gin", lang: "go", imports: {}, calls: {} });

// Ordered pair: dotted-call renames + import-source rewrites, applied on IR.
definePair("express", "gin",
  { "app.get": "r.GET", "app.post": "r.POST", "app.listen": "r.Run" },
  { express: "github.com/gin-gonic/gin" });
```

- The host `lang` must be a registered language preset for translation to
  run; a framework on an unregistered host is a registry entry only and
  fails as `unknown language` (gin/axum/spring today — add the language
  preset and they light up).
- No pair preset ≠ refusal: the host language still translates, API calls
  stay verbatim, and a T1 `fw/no-pair-preset` entry says so.
- Pair rewrites rename imports and calls only — not aliases, named
  specifiers, handler signatures, or lifecycles. If your pair needs more,
  it needs IR-level work, not a bigger rename table pretending otherwise.

## Checklist before you call it done

1. Semantics block complete and defensible field by field.
2. `bun src/cli.ts list` shows the language/framework; CLI round-trips a
   real file both ways (`--report` inspected, not just exit 0).
3. Tests: lift→emit→lift IR-hash stability (`irHash`), one T1 bridge, one
   T2 refusal, unknown-name error. Model on `tests/core.test.ts` /
   `tests/frameworks.test.ts`; run `bun test tests/core.test.ts tests/frameworks.test.ts`.
4. `docs/TRANSLATOR.md` updated: matrix row, subset, known gaps. If it
   isn't in the docs, it doesn't work — and if it doesn't work, the docs
   say that too.

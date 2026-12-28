# Incremental translation + individual file API

Two layers on top of `translate()` (`src/translate.ts`) and the project tree
(`src/project.ts`): translate **one file** with diagnostics and a line map
(`src/file-api.ts`), and translate **a file set incrementally** — only what
changed, plus whatever depends on it (`src/incremental.ts`). Neither is
re-exported from `src/index.ts` yet; import the modules directly.

## Individual file API (`src/file-api.ts`)

```ts
import { translateFile, translateText, lookupOutputLine } from "../src/file-api";

const r = translateText(source, { from: "python", to: "ts", path: "add.py" });
// r.ok, r.code, r.outPath ("add.ts"), r.ir, r.irHash, r.report (slop.loss/1),
// r.diagnostics, r.sourceMap (slop.sourcemap/1)

const f = translateFile("src/add.py", { to: "ts" });          // detects .py
const w = translateFile("src/add.py", { to: "ts", write: true }); // writes add.ts
```

Never throws for the expected failures — refusal (T2), unknown language,
undetectable source language, missing/binary/non-UTF-8 file, unwritable
output all return `ok: false` plus diagnostics. Nothing is written unless
`write: true`, and writing over the input file itself requires
`overwrite: true`. A file already in the target language returns its input
unchanged with `alreadyTarget: true`.

### Diagnostics

`{ severity, code, message, construct?, tier?, path?, span?, spanSource }`.
Loss entries map T2 → `error`, T1 → `warning`, keeping their
`SLOP-LOSS-001/002` codes; this layer adds `SLOP-FILE-001..006`
(read / unknown language / undetectable / translation failure / binary /
not written). Spans are 1-based line/column plus offsets, and `spanSource`
says how a span was obtained: `reported` (the preset attached one),
`located` (found by searching the source for the construct token, e.g.
`python/eval` → the `eval` on line 2), or `none` (whole-file deltas like
`semantics/*` get no fabricated span).

### Line map (source-map-ish)

`sourceMap.mappings` has one entry per output line:
`{ outputLine, inputLine, kind, outputText, inputText? }`, with
`lookupOutputLine(map, n)` for the common query. Presets emit plain text
and most IR nodes carry no span, so this is **not** a VLQ source map: each
output line is matched to the input line sharing the most identifiers /
literals, with IR declaration names as high-weight anchors (`kind:
"anchor"` vs `"token"`). Blank/punctuation-only output lines (closers)
inherit the previous mapped line as `"synthetic"`; lines with no token
overlap are `"unmapped"` with `inputLine: null` rather than guessed.
Good enough for "jump to the input line that produced this", not for
column-level debugging. Disable with `sourceMap: false`.

## Incremental translation (`src/incremental.ts`)

```ts
import { IncrementalTranslator } from "../src/incremental";
import { walkDirectory } from "../src/project";

const t = new IncrementalTranslator({ to: "ts" });   // holds cache + state
const { files } = walkDirectory("myproject");
let r = t.execute(files);        // translates everything, fills the cache
r = t.execute(files);            // unchanged: all cache hits, no retranslation
// edit src/c.py, which src/b.py imports and src/a.py imports transitively:
const plan = t.plan(edited);     // plan.changed / plan.invalidated / entries
r = t.execute(edited);           // retranslates c, b, a; everything else cached
```

Stateless equivalents: `planIncremental(files, opts)` and
`executeIncremental(files, opts)`, threading `result.state` back in as
`opts.previous` and sharing a `TranslationCache` via `opts.cache`.
`executeIncremental` returns the output tree (`files`, same shape as
`translateTree`), per-file `results` (status / reason / diagnostics / line
map / report), counts, the plan, the next state, and cache stats.

### Cache key

`cacheKeyFor({ content, from, to, ... })` =
hash of **content hash** (SHA-256) + **source and target preset versions**
+ **options** (mode, `allowLossy`, `quietSemantics`, `sourceMap`, and any
caller `extra` record, canonical-JSON hashed). A preset version is
`<id>@<caller version|auto>:<fingerprint>`, where the fingerprint covers
the preset's extensions, semantics, call-renaming tables and lift/emit
function sources — editing a preset invalidates its entries even without a
version bump. Callers can still pin/bump versions explicitly:
`presetVersion: "2"` (all presets) or `{ "lang/python": "2" }` (per preset).

`TranslationCache` is in-memory with hit/miss stats and
`serialize()` / `TranslationCache.deserialize()` (`slop.cache/1` JSON) for
caller-managed persistence; it touches no filesystem itself. Refusals are
never cached — they copy the original (like `translateTree`, never abort
the run) and retry next run, so fixing the source is picked up at once.

### Dependency graph + invalidation

`buildDependencyGraph(files)` → `slop.deps/1`: per file, its imports,
resolved local `dependencies`, reverse `dependents`, and `unresolved`
specifiers (stdlib/packages — listed, never silently dropped), plus edges
and import cycles. Imports come from the preset's IR lift when it succeeds
(`via: "ir"`), else a regex scan of the common static forms (`via:
"scan"`: `import … from`, bare `import`, re-export, `require("…")`, Python
`from x import` / `import x`, `#include "…"`, Rust `use`, Ruby/Lua
`require`). Resolution tries the specifier relative to the importer and to
the root, dotted/`::` paths as directories, then exact path, known
extensions, extension swap (`.js` → `.ts`), and `index.*` / `__init__.*`.
Not followed: dynamic `import()` / non-literal `require`, and anything
that does not resolve to a file in the set.

`invalidateDependents(graph, changed)` is the transitive reverse closure:
changed files plus everything that (transitively) imports them, cycle-safe.

### Planning rules

With previous state, a translatable file retranslates iff it is new, its
content hash changed, its cache key changed (options/preset version), it
transitively depends on such a file (`reason: "dependent-of-changed"`), or
the cache has no entry for it (`"cache-miss"` — previous state alone
cannot emit code). Removing a file invalidates its old dependents. Without
previous state, content-addressed cache hits are served as-is and the rest
translate. Unknown/binary/other-language and already-target files copy
unchanged. Every plan entry carries its action, reason, content hash,
cache key and graph neighbours; the plan itself is `slop.incremental-plan/1`
and records the mode. Output-path collisions refuse the later file and
copy its original — never overwrite, same as `translateTree`.

### Modes

`mode: "interpret-dev"` (default) vs `"compile-release"` is recorded in the
plan/result/state and is part of every cache key, so the modes never share
entries. Defaults differ, each overridable per option:

| | interpret-dev | compile-release |
|---|---|---|
| line maps | on | off (`sourceMap: true` to enable) |
| a refused file | reported, run `ok: true` | run `ok: false` |

Loss policy itself is unchanged by mode: `allowLossy` is explicit in both.

## Tests

`bun test tests/incremental.test.ts` — cache-key composition, graph
resolution/cycles, plan-only-changed, dependent invalidation, mode
behaviour, file-API diagnostics/spans/line map.

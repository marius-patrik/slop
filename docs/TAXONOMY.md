# Taxonomy — every known format, implemented or not

slop knows **455 formats by name**: 453 implemented presets,
2 spec-driven presets, 0 registered-but-unimplemented (megacook2 closed
the last 167; every entry now has a subset preset, native constructs
still refuse T2 per-preset).
Source of truth: `src/taxonomy.ts` (`TAXONOMY`, `lookupTaxonomy`,
`assertImplemented`, `extensionConflicts`). This file is generated from it;
`tests/taxonomy.test.ts` fails if the table below and the registry drift.

## Status contract

| status | meaning |
|---|---|
| `implemented` | hand preset exists (`preset` column, e.g. `lang/typescript`); translates any→any via IR within its named subset |
| `spec` | spec-driven preset exists (`presetFromSpec`, currently Kotlin + Swift); same translation contract, C-like subset |
| `registered` | known, categorized, **not translatable**. No preset is registered for it, so `translate()` cannot reach it. `assertImplemented(name)` and the CLI refuse T2 (`slop.loss/1`, `SLOP-LOSS-002`, exit 2) naming exactly what building the preset needs. Never fake-translated, never silently approximated. |

```sh
bun src/cli.ts list --all     # full taxonomy + extension conflicts
bun src/cli.ts translate --from malbolge --to python prog.mal   # T2 refusal, exit 2
bun src/cli.ts translate --from tla --to python spec.tla   # T2 refusal, exit 2
```

Lookup (`lookupTaxonomy`) resolves id, name, or alias (case/spacing/`-`/`_`
insensitive), or an **unambiguous** extension. Ambiguous extensions return
`undefined` on purpose — `.m` is MATLAB, Wolfram, Objective-C, Mercury,
Miranda, MUMPS and Magma; picking one silently would be a lie.
`findByExtension(ext)` lists every claimant; `extensionConflicts()`
reports all shared extensions (below). Which implemented preset an extension
resolves to for `--from` inference is a separate, explicit choice in the
preset registry (e.g. `.pl` → Perl, `.m` → MATLAB, `.h` → C; Prolog claims
`.pro`/`.prolog` only).

## Misc presets (this slice)

Eight presets in `src/langs/misc.ts`, same subset/T1/T2 contract as the rest:

| preset | subset | refuses (T2) |
|---|---|---|
| MATLAB / Octave (`lang/matlab`, `.m`, `--from octave`) | function/script/classdef, if/elseif, for-range, while, `disp`, matrix/cell literals, anonymous fns, 1-based indexing (T1) | switch/try/global, multiple outputs/assignment, transpose |
| Wolfram (`lang/wolfram`, `.wl`, `--from mathematica`) | `f[x_] := …`, Module, If/Do/While/For, lists, associations, Function | Which/Table/Fold, `#&` pure fns, Apply/Span, multiple definitions, bare rules |
| Prolog (`lang/prolog`, `.pro`) | one clause/predicate; `add(A,B,R) :- R is A+B` → fn returning a+b; facts (T1) | multiple clauses (backtracking), cut, assert/findall, DCG, head patterns; loops on emit (recursion required) |
| Smalltalk (`lang/smalltalk`, `.st`) | Tonel class/methods, scripts, unary/binary/keyword messages, `do:`/`to:do:`/`ifTrue:`/`whileTrue:`, Transcript | cascades, super/primitives, break/continue on emit |
| APL (`lang/apl`, `.apl`) | dfns `{⍺+⍵}`, tradfns, `:If/:While/:For`, strands, `+/` reduction, `⎕←` print | outer/inner product, each, goto, `⎕` system fns, reshape/index-of |
| GraphQL (`lang/graphql`, `.graphql`) | SDL: type/input/interface/enum/scalar; Query/Mutation fields → fn declarations | executable documents, unions/directives/extend, field args off-root, fn bodies on emit |
| Protobuf (`lang/protobuf`, `.proto`) | message/enum/service rpc → fn declarations, map/repeated/optional | oneof, streaming rpc, extend, fn bodies on emit |
| Thrift (`lang/thrift`, `.thrift`) | struct/union/exception/enum/typedef/const/service | senum, fn bodies on emit |

Schema honesty: GraphQL/Protobuf/Thrift declare shapes. A fn **with a body**
emitted to any of them is T2 (`<lang>/fn-body`) — the body is not hidden in a
comment/description pretending to be a translation. Declaration-only fns
(empty body, e.g. lifted rpc/Query fields) cross between schema languages
and emit as stubs (T1) in program languages.

Known consequence: `bun src/cli.ts corpus` defaults to every preset as a
target, so program corpus cases now **refuse** (honestly, counted as
`refused`) against the three schema presets and Prolog loops. Corpus target
selection is outside this slice's scope; use `corpus --to <langs>`.

## Query presets (this slice)

21 presets in `src/langs/query.ts`, same subset/T1/T2 contract. A query
lifts to one algebra call (`query({kind: ...})` in a `_main` fn), never
invented host control flow. Shared cores per family; cross-kind emit is
T2 except the named bridges (path↔path, graph↔graph, metrics↔metrics,
pipeline↔pipeline, pipeline↔select, select→graph).

| family | presets | subset | refuses (T2) |
|---|---|---|---|
| path | JSONPath, JMESPath, XPath, jq, XQuery | child/index/wildcard/flatten/recursive/filter/slice/union/project/call steps; XQuery FLWOR for/where/order/return | JSONPath script `[(...)]`, JMESPath `&` exprefs, jq def/if/try/reduce/$vars, XQuery prolog/element constructors |
| graph | Cypher, ISO GQL, Gremlin, SPARQL | MATCH patterns/WHERE/RETURN/ORDER/SKIP/LIMIT; Gremlin V/hasLabel/has/out/in/both/values/count/dedup/order/limit; SPARQL SELECT triples/FILTER/property paths | writes (CREATE/MERGE/DELETE/SET), WITH/NEXT, Gremlin repeat/choose/project/group, SPARQL ASK/CONSTRUCT/UNION/SERVICE/subquery |
| logic | Datalog | facts, rules, `?-` queries, negation (T1), comparisons | disjunction, directives/constraints |
| metrics | PromQL, LogQL | selectors+matchers, range/offset, rate/aggregate by/without, binary ops; LogQL line/label filters + parsers | subqueries, `@` modifier, vector matching; LogQL stages→PromQL |
| pipeline | KQL, Flux | where/project/extend/summarize/sort/take/count/distinct/join; Flux from/range/filter/aggregateWindow/group/sort/limit/keep/drop/rename | KQL let/evaluate/parse/mv-expand/union, Flux map/reduce/pivot/join |
| search/dataflow | Lucene, Pig Latin | Lucene term/phrase/range/wildcard/fuzzy/boost/must; Pig LOAD/FILTER/FOREACH/GROUP/JOIN/ORDER/LIMIT/DISTINCT/UNION/DUMP/STORE | Pig SPLIT/CROSS/STREAM/REGISTER/DEFINE |
| relational dialects | HiveQL, SOQL, PL/pgSQL, PL/SQL, T-SQL | SQL preset algebra behind a dialect transform (backticks/TOP/@vars/DBMS_OUTPUT/PRINT/GO...) | Hive LATERAL VIEW/TRANSFORM/INSERT OVERWRITE, SOQL JOIN/subquery/DML, PL/SQL cursors/%TYPE/EXCEPTION/SELECT INTO, T-SQL TRY/EXEC/MERGE/cursors |

Notes: `.gql` stays with GraphQL in the preset registry (ISO GQL is
`lang/iso-gql`); `.sql` stays with SQL (dialects are `lang/pl-pgsql` etc.,
aliases `plpgsql`/`plsql`/`tsql`). MongoDB query/MQL, InfluxQL, CQL and
NRQL are not in the taxonomy at all — adding them is a taxonomy change,
not part of this slice.
## Format presets (formats slice)

Forty presets in `src/langs/formats.ts`, same subset/T1/T2 contract, grouped
by shared core: doc IR (BBCode, Creole, Textile, Wikitext, POD), DocData
value (JSON5, JSONC, JSON Lines, INI, Java Properties, CSV, TSV, EDN,
dotenv, EditorConfig, Dockerfile, nginx, systemd unit), build shape
`{vars, targets:[{name,deps,commands}]}` (Makefile, CMake, Bazel, just),
decl IR (Avro, JSON Schema, OpenAPI, Cap'n Proto), shell subset
(Zsh, Nushell, Elvish, xonsh — pipelines/redirection T2), rule/var blocks
(Less, Sass, Stylus — mixins T2), module-as-fn (Amaranth, SpinalHDL,
Bluespec — rules/FSM/clocking T2 or T1), definitions (TLA+, Alloy, Why3,
K Framework — theorems/facts/lemmas/rules/configuration T2). String-valued
formats (INI family, CSV/TSV, dotenv) report type stringification T1;
schema fn bodies refuse T2 like GraphQL/Protobuf/Thrift.
## Markup/data/schema/diagram/regex/grammar presets (MEGACOOK track G)
37 presets in `src/langs/markup-data.ts`, five shared models, same
subset/T1/T2 contract. MIDI was registered then; megacook2 later shipped
a real SMF byte codec (base64 surface, T1-reported) in
`src/langs/megacook2-formats.ts`, so it is implemented now.
| model | presets | subset / refuses (T2) |
| data value (Doc IR) | BibTeX, CSV, TSV, INI, dotenv, properties, plist (XML), iCalendar, vCard, GeoJSON | header-row tables (strings only, no invented numbers); sections/flat keys (nested flattened T1); binary plist, ragged rows, shape mismatches |
| element tree (Doc IR) | SVG, KML, GPX | full element/attr/text tree; wrong root; KML/GPX also convert to/from GeoJSON features (Placemark/Point/LineString/Polygon, wpt/trk) |
| graph `{kind,nodes,edges}` | Mermaid, PlantUML, Graphviz DOT, D2 | flowchart + sequence (Mermaid/PlantUML); other diagram types, sequence control blocks |
| regex `{pattern,flags}` | PCRE, JS, Python, Rust, Go, RE2 | named groups/backrefs canonicalised; lookaround/backrefs/atomic/possessive/`\p{}` gated per flavor (linear-time engines refuse) |
| grammar `{name?,rules}` | EBNF, PEG, ANTLR, tree-sitter | seq/alt/opt/rep/term/ref/class expr AST; PEG predicates, ANTLR actions, tree-sitter JS helpers |
| schema decls (IR struct/enum/alias/fn) | JSON Schema, OpenAPI, AsyncAPI, Avro, Cap'n Proto, FlatBuffers, Parquet schema | same model as GraphQL/Protobuf/Thrift, so all ten cross; operations = fn declarations, fn bodies T2; width/logical types T1 |
| music `{notes:[{pitch,duration}]}` | ABC, LilyPond, MusicXML | single melodic line, duration in quarter notes; chords/tuplets/multi-voice T2 or T1-dropped chord tones |
## Template / query / esoteric presets (MEGACOOK track A)
30 presets: 17 templates, 8 query dialects (GraphQL already existed),
5 esoteric. Same subset/T1/T2 contract; native-only constructs refuse
by name (`jinja/block`, `kql/join`, `befunge/conditional`, …).
**Templates** (`src/langs/templates.ts`): Jinja, Twig, Nunjucks, Liquid,
Handlebars, Mustache, EJS, ERB, Smarty, Velocity, FreeMarker, Razor,
Blade, Thymeleaf, Pug, Haml, Slim. A template lifts to one `_render`
fn building `out` explicitly; escaping is in the IR
(`out += escapeHtml(x)` = escaped interpolation, bare `out += x` = raw),
filters lift to calls (`x|upper` → `upper(x)`, `x|length` → `len(x)`),
ternary/coalesce/range lift to `ifElse`/`coalesce`/`range` calls.
Subset: text, interpolation, if/elif/else, for (for/else via a
`len(iter) > 0` guard, T1), set, comments; while/break where the host
has them. Inheritance/include/block/macro/partial/component and
context-pushing sections (Handlebars `{{#with}}`) are T2. Liquid,
Velocity and Smarty do not autoescape, so their plain interpolation
lifts raw; Mustache is path-only on emit.
**Query** (`src/langs/query.ts`): Cypher, SPARQL, Gremlin, KQL, PromQL,
LogQL, MongoDB aggregation (`lang/mongodb-aggregation`, new taxonomy
entry), Elasticsearch Query DSL (`lang/elasticsearch-dsl`, new entry).
Shared algebra: source + ordered stages (filter/project/extend/sort/
limit/offset/aggregate/distinct/unwind/traverse/triple/line-filter/
parse/range/rate) as a structured `query({...})` call, mirroring SQL's
`select({...})` — simple tabular queries lift *as* `select({...})`, so
they cross into SQL, and SQL crosses back into every dialect here.
Relationship traversal and time-series (selector + range/rate) stages
refuse T2 into tabular dialects instead of flattening silently.
**Esoteric** (`src/langs/esoteric.ts`): Brainfuck (explicit tape/ptr
statements), Whitespace + Befunge-93 + Piet (explicit stack-machine
statements; Piet is ASCII PPM P3 in/out), Malbolge (explicit VM
interpreter lift over `malbolgeInit`/`crazy`/`rotr`/`xlat` helpers,
T1 shim — generating Malbolge from arbitrary IR refuses T2).
Conditional direction changes, self-modifying put/get, pointer/switch/
roll and loops in Befunge/Piet refuse T2 by name.

## What a registered entry needs (none left; contract for new formats)

Per category, `assertImplemented` names it concretely. In short: a lift
parser for a named subset, emit from IR, the full 7-field semantics block,
T1 bridges + T2 refusals for native-only constructs, round-trip/cross tests,
one import line in `src/langs/index.ts`, and flipping the entry here to
`implemented` with its preset id (the taxonomy test then checks the preset
really exists). Markup/template/data/config entries additionally need their
document/value model decided first — they do not fit the code IR
decl-for-decl, and the refusal says so.

## Megacook track B presets

46 more presets in `src/langs/megacook-b.ts` (137 implemented total):
brace family (Haxe/Odin/Hare/Carbon/Chapel), Pony, Mojo, Starlark, Bazel
BUILD, ClojureScript, functional (Roc/Unison/Futhark/Dhall), Red/REBOL, Io,
Self, Newspeak, keyword/end (Dylan/Eiffel/Oberon/Modula-2/Modula-3/Simula/
ALGOL), array explicit subsets (J/k/q/BQN/Uiua — tacit forms refuse T2),
stack (Forth/Factor/PostScript), AWK, Tcl, sed, jq, yq, and config/build
(HCL/Dockerfile/Makefile/CMake/CUE/Jsonnet/Pkl). Hare, Futhark, Newspeak,
Factor, PostScript, yq and Pkl were not in the registry before; they are
added as implemented entries (429 total). Config/data formats lift to
const/map/call decls and refuse fn bodies on emit; no-IO languages
(Futhark/Dhall/Jsonnet/jq/yq/Pkl) refuse print. Tests:
`tests/megacook-b.test.ts` (round-trip idempotence, cross to Python,
precise T2 refusal, Python->lang emit-or-refuse per language).

## Extension conflicts (34)

Reported, not resolved. `.ext — claimants`:

- `.adb` — ada, spark
- `.ads` — ada, spark
- `.as` — actionscript, angelscript
- `.asm` — assembly, x86-64
- `.bas` — basic, vba
- `.bf` — befunge, brainfuck
- `.bzl` — bazel, starlark
- `.cl` — common-lisp, opencl
- `.cls` — apex, latex, vba
- `.f` — false, fortran
- `.fs` — forth, fsharp
- `.gql` — graphql, iso-gql
- `.h` — c, objective-c
- `.hh` — cpp, hack
- `.i` — intercal, yorick
- `.k` — k, k-framework
- `.lisp` — acl2, common-lisp
- `.m` — magma, matlab, mercury, miranda, mumps, objective-c, wolfram
- `.mm` — objective-c, objective-cpp
- `.mod` — ampl, modula-2, opl
- `.pas` — delphi, pascal
- `.pl` — perl, prolog, raku
- `.pm` — perl, prism, raku
- `.pp` — pascal, puppet
- `.prg` — dbase, harbour
- `.r` — r, rebol
- `.sc` — scala, supercollider
- `.sh` — bash, posix-shell
- `.sql` — pl-pgsql, pl-sql, sql, t-sql
- `.sv` — systemverilog, verilog
- `.t` — tads, terra
- `.tex` — latex, tex
- `.v` — coq, v, verilog
- `.xml` — docbook, xml

## Full registry (443)
## Full registry (424)
## Full registry (429)
## Full registry (425)

### language

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| typescript | TypeScript | implemented | lang/typescript | .ts .tsx .mts | multi-paradigm |
| javascript | JavaScript | implemented | lang/javascript | .js .mjs .jsx | multi-paradigm |
| python | Python | implemented | lang/python | .py | multi-paradigm |
| rust | Rust | implemented | lang/rust | .rs | multi-paradigm/ownership |
| go | Go | implemented | lang/go | .go | imperative/concurrent |
| java | Java | implemented | lang/java | .java | object-oriented |
| csharp | C# | implemented | lang/csharp | .cs | object-oriented |
| php | PHP | implemented | lang/php | .php | multi-paradigm/web |
| ruby | Ruby | implemented | lang/ruby | .rb | object-oriented |
| haskell | Haskell | implemented | lang/haskell | .hs .lhs | functional/lazy |
| elixir | Elixir | implemented | lang/elixir | .ex .exs | functional/concurrent |
| lua | Lua | implemented | lang/lua | .lua | imperative/embeddable |

### query

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| sql | SQL | implemented | lang/sql | .sql | declarative/relational |

### language

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| c | C | implemented | lang/c | .c .h | imperative/systems |
| cpp | C++ | implemented | lang/cpp | .cpp .cc .cxx .hpp .hh | multi-paradigm/systems |
| zig | Zig | implemented | lang/zig | .zig | imperative/systems |
| dart | Dart | implemented | lang/dart | .dart | object-oriented |
| scala | Scala | implemented | lang/scala | .scala .sc | functional/object-oriented |
| kotlin | Kotlin | spec | lang/kotlin | .kt .kts | object-oriented/functional |
| swift | Swift | spec | lang/swift | .swift | multi-paradigm |
| r | R | implemented | lang/r | .r | statistical/array |
| perl | Perl | implemented | lang/perl | .pl .pm | multi-paradigm/scripting |
| julia | Julia | implemented | lang/julia | .jl | scientific/multiple-dispatch |
| ocaml | OCaml | implemented | lang/ocaml | .ml | functional/object-oriented |
| matlab | MATLAB | implemented | lang/matlab | .m | scientific/array |
| wolfram | Wolfram Language | implemented | lang/wolfram | .wl .wls .m | symbolic/functional |
| prolog | Prolog | implemented | lang/prolog | .pl .pro .prolog | logic |
| smalltalk | Smalltalk | implemented | lang/smalltalk | .st | object-oriented/message-passing |
| apl | APL | implemented | lang/apl | .apl | array/tacit |

### schema

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| graphql | GraphQL | implemented | lang/graphql | .graphql .gql | declarative/api-schema |
| protobuf | Protocol Buffers | implemented | lang/protobuf | .proto | declarative/serialization |
| thrift | Apache Thrift | implemented | lang/thrift | .thrift | declarative/serialization |

### hardware

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| arm64 | ARM64 Assembly | implemented | lang/arm64 | .arm64 .aarch64 | imperative/low-level |
| riscv | RISC-V Assembly | implemented | lang/riscv | .riscv | imperative/low-level |
| x86-64 | x86-64 Assembly | implemented | lang/x86_64 | .asm .x86 | imperative/low-level |

### language

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| rescript | ReScript | implemented | lang/rescript | .res .resi | functional |
| abap | ABAP | implemented | lang/abap | .abap | imperative/business |
| actionscript | ActionScript | implemented | lang/actionscript | .as | object-oriented |
| ada | Ada | implemented | lang/ada | .adb .ads | imperative/concurrent |
| algol | ALGOL | implemented | lang/algol | .alg .a68 | imperative |
| angelscript | AngelScript | implemented | lang/angelscript | .as | imperative/embeddable |
| apex | Apex | implemented | lang/apex | .cls .trigger | object-oriented/business |
| applescript | AppleScript | implemented | lang/applescript | .applescript .scpt | scripting |
| assembly | Assembly | implemented | lang/assembly | .asm .s | imperative/low-level |
| ats | ATS | implemented | lang/ats | .dats .sats | functional/dependent-types |
| austral | Austral | implemented | lang/austral | .aui | imperative/capability |
| ballerina | Ballerina | implemented | lang/ballerina | .bal | imperative/network |
| basic | BASIC | implemented | lang/basic | .bas | imperative |
| bend | Bend | implemented | lang/bend | .bend | functional/parallel |
| bqn | BQN | implemented | lang/bqn | .bqn | array/tacit |
| c3 | C3 | implemented | lang/c3 | .c3 | imperative/systems |
| carbon | Carbon | implemented | lang/carbon | .carbon | imperative/systems |
| carp | Carp | implemented | lang/carp | .carp | functional/lisp |
| ceylon | Ceylon | implemented | lang/ceylon | .ceylon | object-oriented |
| chapel | Chapel | implemented | lang/chapel | .chpl | parallel |
| clarion | Clarion | implemented | lang/clarion | .clw | imperative/business |
| clojure | Clojure | implemented | lang/clojure | .clj .cljc | functional/lisp |
| clojurescript | ClojureScript | implemented | lang/clojurescript | .cljs | functional/lisp |
| cobol | COBOL | implemented | lang/cobol | .cob .cbl | imperative/business |
| coffeescript | CoffeeScript | implemented | lang/coffeescript | .coffee | multi-paradigm |
| common-lisp | Common Lisp | implemented | lang/common-lisp | .lisp .cl | multi-paradigm/lisp |
| cone | Cone | implemented | lang/cone | .cone | imperative/systems |
| crystal | Crystal | implemented | lang/crystal | .cr | object-oriented |
| cyclone | Cyclone | implemented | lang/cyclone | .cyc | imperative/safe-c |
| d | D | implemented | lang/d | .d | multi-paradigm/systems |
| dbase | dBASE | implemented | lang/dbase | .prg .dbf | imperative/database |
| delphi | Delphi / Object Pascal | implemented | lang/delphi | .pas .dpr | object-oriented |
| dylan | Dylan | implemented | lang/dylan | .dylan .lid | object-oriented/functional |
| eiffel | Eiffel | implemented | lang/eiffel | .e | object-oriented/contracts |
| elm | Elm | implemented | lang/elm | .elm | functional/web |
| emacs-lisp | Emacs Lisp | implemented | lang/emacs-lisp | .el | functional/lisp |
| erlang | Erlang | implemented | lang/erlang | .erl .hrl | functional/concurrent |
| factor | Factor | implemented | lang/factor | .factor | stack/concatenative |
| flix | Flix | implemented | lang/flix | .flix | functional/logic |
| forth | Forth | implemented | lang/forth | .fs .fth .4th | stack/concatenative |
| fortran | Fortran | implemented | lang/fortran | .f90 .f95 .f03 .f | imperative/scientific |
| fsharp | F# | implemented | lang/fsharp | .fs .fsx | functional/object-oriented |
| futhark | Futhark | implemented | lang/futhark | .fut | functional/array |
| gdscript | GDScript | implemented | lang/gdscript | .gd | object-oriented/game |
| gleam | Gleam | implemented | lang/gleam | .gleam | functional/concurrent |
| gml | GameMaker Language | implemented | lang/gml | .gml | imperative/game |
| grain | Grain | implemented | lang/grain | .gr | functional |
| groovy | Groovy | implemented | lang/groovy | .groovy .gvy | object-oriented/scripting |
| hack | Hack | implemented | lang/hack | .hack .hh | object-oriented/web |
| harbour | Harbour | implemented | lang/harbour | .prg .hb | imperative/business |
| hare | Hare | implemented | lang/hare | .ha | imperative/systems |
| haxe | Haxe | implemented | lang/haxe | .hx | object-oriented |
| holyc | HolyC | implemented | lang/holyc | .hc | imperative/systems |
| hy | Hy | implemented | lang/hy | .hy | functional/lisp |
| inko | Inko | implemented | lang/inko | .inko | object-oriented/concurrent |
| io | Io | implemented | lang/io | .io | object-oriented/prototype |
| j | J | implemented | lang/j | .j .ijt | array/tacit |
| jakt | Jakt | implemented | lang/jakt | .jakt | imperative/systems |
| janet | Janet | implemented | lang/janet | .janet | functional/lisp |
| k | K | implemented | lang/k | .k | array/tacit |
| kap | Kap | implemented | lang/kap | .kap | array |
| koka | Koka | implemented | lang/koka | .kk | functional/effects |
| livecode | LiveCode | implemented | lang/livecode | .livecode | scripting |
| livescript | LiveScript | implemented | lang/livescript | .ls | functional |
| lobster | Lobster | implemented | lang/lobster | .lobster | imperative/game |
| logo | Logo | implemented | lang/logo | .lgo | functional/educational |
| llvm-ir | LLVM IR | implemented | lang/llvm-ir | .ll | imperative/low-level |
| mercury | Mercury | implemented | lang/mercury | .m | logic/functional |
| miranda | Miranda | implemented | lang/miranda | .m | functional/lazy |
| mlir | MLIR | implemented | lang/mlir | .mlir | imperative/compiler-ir |
| modula-2 | Modula-2 | implemented | lang/modula-2 | .mod .def | imperative/modular |
| modula-3 | Modula-3 | implemented | lang/modula-3 | .m3 .i3 | imperative/modular |
| mojo | Mojo | implemented | lang/mojo | .mojo | imperative/scientific |
| moonscript | MoonScript | implemented | lang/moonscript | .moon | object-oriented/scripting |
| mumps | MUMPS / M | implemented | lang/mumps | .m .cos | imperative/database |
| nemerle | Nemerle | implemented | lang/nemerle | .n | multi-paradigm |
| newspeak | Newspeak | implemented | lang/newspeak | .ns | object-oriented |
| nim | Nim | implemented | lang/nim | .nim | imperative/systems |
| oberon | Oberon | implemented | lang/oberon | .ob .lim | imperative/modular |
| objective-c | Objective-C | implemented | lang/objective-c | .m .mm .h | object-oriented |
| objective-cpp | Objective-C++ | implemented | lang/objective-cpp | .mm | object-oriented |
| odin | Odin | implemented | lang/odin | .odin | imperative/systems |
| onyx | Onyx | implemented | lang/onyx | .onyx | imperative/systems |
| pascal | Pascal | implemented | lang/pascal | .pas .pp | imperative |
| pike | Pike | implemented | lang/pike | .pike .pmod | object-oriented/scripting |
| pl-i | PL/I | implemented | lang/pl-i | .pli .pl1 | imperative/business |
| pony | Pony | implemented | lang/pony | .pony | object-oriented/concurrent |
| postscript | PostScript | implemented | lang/postscript | .ps .eps | stack/page-description |
| purescript | PureScript | implemented | lang/purescript | .purs | functional |
| q | q (kdb+) | implemented | lang/q | .q | array/query |
| racket | Racket | implemented | lang/racket | .rkt | functional/lisp |
| raku | Raku | implemented | lang/raku | .raku .rakumod .pl .pm | multi-paradigm |
| reason | Reason | implemented | lang/reason | .re .rei | functional/object-oriented |
| rebol | REBOL | implemented | lang/rebol | .r .reb | multi-paradigm |
| red | Red | implemented | lang/red | .red .reds | multi-paradigm |
| ring | Ring | implemented | lang/ring | .ring | multi-paradigm |
| roc | Roc | implemented | lang/roc | .roc | functional |
| rpg | RPG | implemented | lang/rpg | .rpgle .rpg | imperative/business |
| scheme | Scheme | implemented | lang/scheme | .scm .ss | functional/lisp |
| scratch | Scratch | implemented | lang/scratch | .sb3 | visual/block |
| seed7 | Seed7 | implemented | lang/seed7 | .sd7 .s7i | imperative/extensible |
| self | Self | implemented | lang/self | .self | object-oriented/prototype |
| shen | Shen | implemented | lang/shen | .shen | functional/lisp |
| simula | Simula | implemented | lang/simula | .sim | object-oriented |
| sml | Standard ML | implemented | lang/sml | .sml | functional |
| snobol | SNOBOL | implemented | lang/snobol | .sno | imperative/string |
| supercollider | SuperCollider | implemented | lang/supercollider | .sc .scd | object-oriented/audio |
| tcl | Tcl | implemented | lang/tcl | .tcl | scripting |
| terra | Terra | implemented | lang/terra | .t | imperative/systems |
| uiua | Uiua | implemented | lang/uiua | .ua | array/tacit |
| unison | Unison | implemented | lang/unison | .u | functional |
| v | V | implemented | lang/v | .v .vsh | imperative/systems |
| vala | Vala | implemented | lang/vala | .vala .vapi | object-oriented |
| vale | Vale | implemented | lang/vale | .vale | imperative/systems |
| vba | VBA | implemented | lang/vba | .bas .cls .frm | imperative/business |
| verse | Verse | implemented | lang/verse | .verse | functional/logic |
| vimscript | Vimscript | implemented | lang/vimscript | .vim | scripting/editor |
| visual-basic | Visual Basic | implemented | lang/vb | .vb | object-oriented |
| webassembly-text | WebAssembly Text | implemented | lang/wat | .wat | imperative/low-level |
| whiley | Whiley | implemented | lang/whiley | .whiley | imperative/verified |
| wren | Wren | implemented | lang/wren | .wren | object-oriented/embeddable |
| xojo | Xojo | implemented | lang/xojo | .xojo_code | object-oriented |
| xtend | Xtend | implemented | lang/xtend | .xtend | object-oriented |
| yorick | Yorick | implemented | lang/yorick | .i | scientific/array |
| ampl | AMPL | implemented | lang/ampl | .mod .dat | declarative/optimization |
| axiom | Axiom / FriCAS | implemented | lang/axiom | .input .spad | symbolic |
| gams | GAMS | implemented | lang/gams | .gms | declarative/optimization |
| gap | GAP | implemented | lang/gap | .g .gap | symbolic/algebra |
| gauss | GAUSS | implemented | lang/gauss | .gss | statistical/matrix |
| magma | Magma | implemented | lang/magma | .m .magma | symbolic/algebra |
| maple | Maple | implemented | lang/maple | .mpl .mw | symbolic |
| maxima | Maxima | implemented | lang/maxima | .mac .max | symbolic |
| minizinc | MiniZinc | implemented | lang/minizinc | .mzn | declarative/constraint |
| opl | OPL | implemented | lang/opl | .mod | declarative/optimization |
| ox | Ox | implemented | lang/ox | .ox | statistical/matrix |
| pari-gp | PARI/GP | implemented | lang/pari-gp | .gp | symbolic/number-theory |
| sage | SageMath | implemented | lang/sage | .sage | symbolic |
| sas | SAS | implemented | lang/sas | .sas | statistical |
| scilab | Scilab | implemented | lang/scilab | .sci .sce | scientific/array |
| singular | Singular | implemented | lang/singular | .sing | symbolic/algebra |
| spss | SPSS Syntax | implemented | lang/spss | .sps | statistical |
| stata | Stata | implemented | lang/stata | .do .ado | statistical |
| cuda | CUDA C++ | implemented | lang/cuda | .cu .cuh | imperative/gpu |
| glsl | GLSL | implemented | lang/glsl | .glsl .vert .frag | imperative/shader |
| hlsl | HLSL | implemented | lang/hlsl | .hlsl | imperative/shader |
| metal | Metal Shading Language | implemented | lang/metal | .metal | imperative/shader |
| opencl | OpenCL C | implemented | lang/opencl | .cl | imperative/gpu |
| spir-v | SPIR-V | implemented | lang/spir-v | .spv | imperative/low-level |
| wgsl | WGSL | implemented | lang/wgsl | .wgsl | imperative/shader |
| aiken | Aiken | implemented | lang/aiken | .ak | functional/smart-contract |
| cadence | Cadence | implemented | lang/cadence | .cdc | object-oriented/smart-contract |
| cairo | Cairo | implemented | lang/cairo | .cairo | imperative/smart-contract |
| clarity | Clarity | implemented | lang/clarity | .clar | functional/smart-contract |
| fe | Fe | implemented | lang/fe | .fe | imperative/smart-contract |
| func | FunC | implemented | lang/func | .fc .func | imperative/smart-contract |
| huff | Huff | implemented | lang/huff | .huff | imperative/smart-contract |
| leo | Leo | implemented | lang/leo | .leo | imperative/smart-contract |
| michelson | Michelson | implemented | lang/michelson | .tz | stack/smart-contract |
| move | Move | implemented | lang/move | .move | imperative/smart-contract |
| noir | Noir | implemented | lang/noir | .nr | imperative/smart-contract |
| pact | Pact | implemented | lang/pact | .pact | functional/smart-contract |
| scilla | Scilla | implemented | lang/scilla | .scilla | functional/smart-contract |
| solidity | Solidity | implemented | lang/solidity | .sol | object-oriented/smart-contract |
| tact | Tact | implemented | lang/tact | .tact | object-oriented/smart-contract |
| vyper | Vyper | implemented | lang/vyper | .vy | imperative/smart-contract |
| yul | Yul | implemented | lang/yul | .yul | imperative/smart-contract |
| choicescript | ChoiceScript | implemented | lang/choicescript | — | narrative |
| dialog | Dialog | implemented | lang/dialog | .dg | logic/interactive-fiction |
| inform | Inform 7 | implemented | lang/inform | .inform .ni .i7x | declarative/interactive-fiction |
| ink | Ink | implemented | lang/ink | .ink | narrative |
| renpy | Ren'Py | implemented | lang/renpy | .rpy | narrative |
| squirrel | Squirrel | implemented | lang/squirrel | .nut | imperative/embeddable |
| tads | TADS | implemented | lang/tads | .t | object-oriented/interactive-fiction |
| yarn | Yarn Spinner | implemented | lang/yarn | .yarn | narrative |
| zil | ZIL | implemented | lang/zil | .zil | functional/interactive-fiction |

### markup

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| abc-notation | ABC Notation | implemented | lang/abc-notation | .abc | music |
| asciidoc | AsciiDoc | implemented | lang/asciidoc | .adoc .asciidoc | document |
| bbcode | BBCode | implemented | lang/bbcode | — | document |
| creole | Creole | implemented | lang/creole | .creole | wiki |
| dita | DITA | implemented | lang/dita | .dita .ditamap | document |
| docbook | DocBook | implemented | lang/docbook | .dbk .xml | document |
| graphviz-dot | Graphviz DOT | implemented | lang/graphviz-dot | .gv .dot | graph |
| html | HTML | implemented | lang/html | .html .htm | document |
| jupyter | Jupyter Notebook | implemented | lang/jupyter | .ipynb | notebook |
| latex | LaTeX | implemented | lang/latex | .tex .latex .cls | document/typesetting |
| lilypond | LilyPond | implemented | lang/lilypond | .ly | music |
| markdown | Markdown | implemented | lang/markdown | .md .markdown | document |
| mathml | MathML | implemented | lang/mathml | .mml | math |
| mdx | MDX | implemented | lang/mdx | .mdx | document/component |
| mermaid | Mermaid | implemented | lang/mermaid | .mmd .mermaid | diagram |
| musicxml | MusicXML | implemented | lang/musicxml | .musicxml .mxl | music |
| org | Org Mode | implemented | lang/org | .org | document |
| plantuml | PlantUML | implemented | lang/plantuml | .puml .plantuml | diagram |
| pod | POD | implemented | lang/pod | .pod | document |
| quarto | Quarto | implemented | lang/quarto | .qmd | document |
| restructuredtext | reStructuredText | implemented | lang/rst | .rst | document |
| rmarkdown | R Markdown | implemented | lang/rmarkdown | .rmd | document |
| rtf | Rich Text Format | implemented | lang/rtf | .rtf | document |
| smil | SMIL | implemented | lang/smil | .smi .smil | multimedia |
| svg | SVG | implemented | lang/svg | .svg | vector-graphics |
| tex | TeX | implemented | lang/tex | .tex | document/typesetting |
| textile | Textile | implemented | lang/textile | .textile | document |
| typst | Typst | implemented | lang/typst | .typ | document/typesetting |
| wikitext | Wikitext | implemented | lang/wikitext | .wiki .mediawiki | wiki |
| xhtml | XHTML | implemented | lang/xhtml | .xhtml | document |
| xml | XML | implemented | lang/xml | .xml | document/data |

### template

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| astro | Astro | implemented | lang/astro | .astro | component |
| blade | Blade | implemented | lang/blade | — | web |
| ejs | EJS | implemented | lang/ejs | .ejs | web |
| erb | ERB | implemented | lang/erb | .erb | web |
| freemarker | FreeMarker | implemented | lang/freemarker | .ftl | web |
| haml | Haml | implemented | lang/haml | .haml | web |
| handlebars | Handlebars | implemented | lang/handlebars | .hbs .handlebars | web |
| jinja | Jinja | implemented | lang/jinja | .jinja .jinja2 .j2 | web |
| liquid | Liquid | implemented | lang/liquid | .liquid | web |
| mustache | Mustache | implemented | lang/mustache | .mustache | web |
| nunjucks | Nunjucks | implemented | lang/nunjucks | .njk | web |
| pug | Pug | implemented | lang/pug | .pug .jade | web |
| razor | Razor | implemented | lang/razor | .cshtml .razor | web |
| slim | Slim | implemented | lang/slim | .slim | web |
| smarty | Smarty | implemented | lang/smarty | .tpl | web |
| svelte | Svelte | implemented | lang/svelte | .svelte | component |
| thymeleaf | Thymeleaf | implemented | lang/thymeleaf | — | web |
| twig | Twig | implemented | lang/twig | .twig | web |
| velocity | Velocity | implemented | lang/velocity | .vm .vtl | web |
| vue | Vue SFC | implemented | lang/vue | .vue | component |
| xslt | XSLT | implemented | lang/xslt | .xsl .xslt | xml-transform |

### data

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| bson | BSON | implemented | lang/bson | .bson | binary-document |
| cbor | CBOR | implemented | lang/cbor | .cbor | binary |
| csv | CSV | implemented | lang/csv | .csv | tabular |
| edn | EDN | implemented | lang/edn | .edn | lisp-data |
| hjson | HJSON | implemented | lang/hjson | .hjson | document |
| ini | INI | implemented | lang/ini | .ini .cfg | key-value |
| json | JSON | implemented | lang/json | .json | document |
| json5 | JSON5 | implemented | lang/json5 | .json5 | document |
| jsonc | JSONC | implemented | lang/jsonc | .jsonc | document |
| json-lines | JSON Lines | implemented | lang/json-lines | .jsonl .ndjson | streaming-document |
| kdl | KDL | implemented | lang/kdl | .kdl | document |
| messagepack | MessagePack | implemented | lang/messagepack | .msgpack | binary |
| properties | Java Properties | implemented | lang/properties | .properties | key-value |
| ron | RON | implemented | lang/ron | .ron | document |
| toml | TOML | implemented | lang/toml | .toml | key-value |
| tsv | TSV | implemented | lang/tsv | .tsv | tabular |
| yaml | YAML | implemented | lang/yaml | .yaml .yml | document |

### schema

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| asn1 | ASN.1 | implemented | lang/asn1 | .asn | declarative/serialization |
| avro | Apache Avro | implemented | lang/avro | .avsc | declarative/serialization |
| capnproto | Cap'n Proto | implemented | lang/capnproto | .capnp | declarative/serialization |
| flatbuffers | FlatBuffers | implemented | lang/flatbuffers | .fbs | declarative/serialization |
| json-schema | JSON Schema | implemented | lang/json-schema | — | declarative/validation |
| openapi | OpenAPI | implemented | lang/openapi | — | declarative/api |
| relaxng | RELAX NG | implemented | lang/relaxng | .rng .rnc | declarative/xml |
| xml-schema | XML Schema | implemented | lang/xml-schema | .xsd | declarative/xml |

### query

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| cypher | Cypher | implemented | lang/cypher | .cypher .cyp | graph |
| datalog | Datalog | implemented | lang/datalog | .dl | logic |
| flux | Flux | implemented | lang/flux | .flux | time-series |
| iso-gql | GQL (ISO graph query) | implemented | lang/iso-gql | .gql | graph |
| gremlin | Gremlin | implemented | lang/gremlin | .gremlin | graph-traversal |
| hiveql | HiveQL | implemented | lang/hiveql | .hql | relational |
| jmespath | JMESPath | implemented | lang/jmespath | — | json-path |
| jq | jq | implemented | lang/jq | .jq | json-filter |
| jsonpath | JSONPath | implemented | lang/jsonpath | — | json-path |
| kql | Kusto Query Language | implemented | lang/kql | .kql .csl | log-analytics |
| logql | LogQL | implemented | lang/logql | — | log |
| lucene | Lucene Query Syntax | implemented | lang/lucene | — | search |
| pig-latin | Pig Latin | implemented | lang/pig-latin | .pig | dataflow |
| pl-pgsql | PL/pgSQL | implemented | lang/pl-pgsql | .sql | procedural-sql |
| pl-sql | PL/SQL | implemented | lang/pl-sql | .sql .pks .pkb | procedural-sql |
| promql | PromQL | implemented | lang/promql | .promql | time-series |
| soql | SOQL | implemented | lang/soql | .soql | relational |
| sparql | SPARQL | implemented | lang/sparql | .rq .sparql | rdf-graph |
| t-sql | Transact-SQL | implemented | lang/t-sql | .sql | procedural-sql |
| xpath | XPath | implemented | lang/xpath | — | xml-path |
| xquery | XQuery | implemented | lang/xquery | .xq .xquery | xml |
| mongodb-aggregation | MongoDB Aggregation | implemented | lang/mongodb-aggregation | — | document-pipeline |
| elasticsearch-dsl | Elasticsearch Query DSL | implemented | lang/elasticsearch-dsl | — | search-dsl |
| yq | yq | implemented | lang/yq | .yq | yaml-filter |

### config

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| ansible | Ansible YAML | implemented | lang/ansible | — | declarative/automation |
| cedar | Cedar | implemented | lang/cedar | .cedar | policy |
| cue | CUE | implemented | lang/cue | .cue | declarative/constraint |
| dhall | Dhall | implemented | lang/dhall | .dhall | functional |
| dockerfile | Dockerfile | implemented | lang/dockerfile | .dockerfile | container-build |
| dotenv | dotenv | implemented | lang/dotenv | .env | key-value |
| editorconfig | EditorConfig | implemented | lang/editorconfig | .editorconfig | key-value |
| gitignore | gitignore | implemented | lang/gitignore | .gitignore | path-patterns |
| hcl | HCL / Terraform | implemented | lang/hcl | .tf .hcl | declarative/infrastructure |
| jsonnet | Jsonnet | implemented | lang/jsonnet | .jsonnet .libsonnet | functional |
| nginx-config | nginx Configuration | implemented | lang/nginx-config | .conf | server |
| nickel | Nickel | implemented | lang/nickel | .ncl | functional |
| nix | Nix | implemented | lang/nix | .nix | functional |
| pkl | Pkl | implemented | lang/pkl | .pkl | declarative |
| puppet | Puppet | implemented | lang/puppet | .pp | declarative/automation |
| rego | Rego | implemented | lang/rego | .rego | policy |
| sentinel | Sentinel | implemented | lang/sentinel | .sentinel | policy |
| ssh-config | SSH Config | implemented | lang/ssh-config | — | key-value |
| systemd-unit | systemd Unit | implemented | lang/systemd-unit | .service .unit | service |

### build

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| bazel | Bazel BUILD | implemented | lang/bazel | .bazel .bzl | declarative |
| cmake | CMake | implemented | lang/cmake | .cmake | imperative |
| gradle | Gradle | implemented | lang/gradle | .gradle | imperative/dsl |
| just | justfile | implemented | lang/just | .just | imperative/recipes |
| makefile | Makefile | implemented | lang/makefile | .mk | declarative/rules |
| meson | Meson | implemented | lang/meson | — | declarative |
| ninja | Ninja | implemented | lang/ninja | .ninja | declarative/rules |
| starlark | Starlark | implemented | lang/starlark | .star .bzl | imperative/python-like |

### shell

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| awk | AWK | implemented | lang/awk | .awk | pattern-action |
| bash | Bash | implemented | lang/bash | .sh .bash | imperative |
| batch | Batch / cmd.exe | implemented | lang/batch | .bat .cmd | imperative |
| elvish | Elvish | implemented | lang/elvish | .elv | imperative/structured |
| expect | Expect | implemented | lang/expect | .exp | automation |
| fish | fish | implemented | lang/fish | .fish | imperative |
| ksh | KornShell | implemented | lang/ksh | .ksh | imperative |
| nushell | Nushell | implemented | lang/nushell | .nu | structured-pipeline |
| oil | Oil / OSH | implemented | lang/oil | .osh .oil | imperative |
| posix-shell | POSIX Shell | implemented | lang/posix-shell | .sh | imperative |
| powershell | PowerShell | implemented | lang/powershell | .ps1 .psm1 | object-pipeline |
| sed | sed | implemented | lang/sed | .sed | stream-editor |
| tcsh | tcsh | implemented | lang/tcsh | .tcsh .csh | imperative |
| xonsh | xonsh | implemented | lang/xonsh | .xsh | imperative/python-like |
| zsh | Zsh | implemented | lang/zsh | .zsh | imperative |

### stylesheet

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| css | CSS | implemented | lang/css | .css | declarative/cascade |
| less | Less | implemented | lang/less | .less | declarative/cascade |
| postcss | PostCSS | implemented | lang/postcss | .pcss | declarative/cascade |
| sass | Sass (indented) | implemented | lang/sass | .sass | declarative/cascade |
| scss | SCSS | implemented | lang/scss | .scss | declarative/cascade |
| stylus | Stylus | implemented | lang/stylus | .styl | declarative/cascade |

### hardware

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| amaranth | Amaranth HDL | implemented | lang/amaranth | .amaranth | python-embedded |
| bluespec | Bluespec SystemVerilog | implemented | lang/bluespec | .bsv | rule-based |
| chisel | Chisel | implemented | lang/chisel | — | scala-embedded |
| gdsii | GDSII | implemented | lang/gdsii | .gds | layout |
| kicad | KiCad Schematic/PCB | implemented | lang/kicad | .kicad_sch .kicad_pcb | eda |
| lef | LEF | implemented | lang/lef | .lef | eda |
| liberty | Liberty | implemented | lang/liberty | .lib | eda/timing |
| sdc | Synopsys Design Constraints | implemented | lang/sdc | .sdc | eda/timing |
| spice | SPICE | implemented | lang/spice | .cir .sp | analog-simulation |
| spinalhdl | SpinalHDL | implemented | lang/spinalhdl | .spinalhdl | scala-embedded |
| systemc | SystemC | implemented | lang/systemc | — | c++-embedded |
| systemverilog | SystemVerilog | implemented | lang/systemverilog | .sv .svh | imperative/concurrent |
| verilog | Verilog | implemented | lang/verilog | .v .sv | imperative/concurrent |
| vhdl | VHDL | implemented | lang/vhdl | .vhd .vhdl | imperative/concurrent |

### proof

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| acl2 | ACL2 | implemented | lang/acl2 | .lisp | theorem-proving/lisp |
| agda | Agda | implemented | lang/agda | .agda | dependent-types |
| alloy | Alloy | implemented | lang/alloy | .als | relational-model |
| b-method | B Method | implemented | lang/b-method | .mch .imp | refinement |
| boogie | Boogie | implemented | lang/boogie | .bpl | intermediate-verification |
| coq | Coq / Rocq | implemented | lang/coq | .v | theorem-proving |
| dafny | Dafny | implemented | lang/dafny | .dfy | verified-programming |
| dedukti | Dedukti | implemented | lang/dedukti | .dk | lambda-pi |
| event-b | Event-B | implemented | lang/event-b | .bum .buc | refinement |
| fstar | F* | implemented | lang/fstar | .fst .fstar | verified-programming |
| frama-c | Frama-C | implemented | lang/frama-c | .frama-c | verified-programming |
| hol-light | HOL Light | implemented | lang/hol-light | — | theorem-proving |
| idris | Idris | implemented | lang/idris2 | .idr .idris | dependent-types |
| isabelle | Isabelle/HOL | implemented | lang/isabelle | .thy | theorem-proving |
| k-framework | K Framework | implemented | lang/k-framework | .k | semantics |
| lambdapi | Lambdapi | implemented | lang/lambdapi | .lp | lambda-pi |
| lean | Lean | implemented | lang/lean4 | .lean | theorem-proving |
| liquid-haskell | Liquid Haskell | implemented | lang/liquid-haskell | — | refinement-types |
| maude | Maude | implemented | lang/maude | .maude | rewriting-logic |
| prism | PRISM | implemented | lang/prism | .pm .smg | probabilistic-model |
| promela | Promela | implemented | lang/promela | .pml | model-checking |
| pvs | PVS | implemented | lang/pvs | .pvs | theorem-proving |
| smtlib | SMT-LIB | implemented | lang/smtlib | .smt2 | smt-solver |
| smv | SMV | implemented | lang/smv | .smv | model-checking |
| spark | SPARK | implemented | lang/spark | .spark .ads .adb | verified-programming |
| tla | TLA+ | implemented | lang/tla | .tla | temporal-logic |
| twelf | Twelf | implemented | lang/twelf | .elf | logical-framework |
| viper | Viper | implemented | lang/viper | .vpr | intermediate-verification |
| why3 | Why3 | implemented | lang/why3 | .why .mlw | verified-programming |
| z-notation | Z Notation | implemented | lang/z-notation | .zed | specification |

### markup

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| bibtex | BibTeX | implemented | lang/bibtex | .bib | bibliography |
| d2 | D2 | implemented | lang/d2 | .d2 | diagram |

### data

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| plist | Property List | implemented | lang/plist | .plist | document |
| icalendar | iCalendar | implemented | lang/icalendar | .ics | calendar |
| vcard | vCard | implemented | lang/vcard | .vcf | contact |
| geojson | GeoJSON | implemented | lang/geojson | .geojson | geospatial |

### markup

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| kml | KML | implemented | lang/kml | .kml | geospatial |
| gpx | GPX | implemented | lang/gpx | .gpx | geospatial |

### schema

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| asyncapi | AsyncAPI | implemented | lang/asyncapi | — | declarative/api |
| parquet-schema | Parquet Schema | implemented | lang/parquet-schema | — | declarative/serialization |

### regex

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| regex-pcre | PCRE Regex | implemented | lang/regex-pcre | — | pattern/backtracking |
| regex-js | JavaScript RegExp | implemented | lang/regex-js | — | pattern/backtracking |
| regex-python | Python Regex | implemented | lang/regex-python | — | pattern/backtracking |
| regex-rust | Rust Regex | implemented | lang/regex-rust | — | pattern/linear-time |
| regex-go | Go Regexp | implemented | lang/regex-go | — | pattern/linear-time |
| regex-re2 | RE2 Regex | implemented | lang/regex-re2 | — | pattern/linear-time |

### grammar

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| ebnf | EBNF | implemented | lang/ebnf | .ebnf | grammar/iso-14977 |
| peg | PEG | implemented | lang/peg | .peg | grammar/parsing-expression |
| antlr | ANTLR | implemented | lang/antlr | .g4 | grammar/parser-generator |
| tree-sitter | tree-sitter | implemented | lang/tree-sitter | — | grammar/incremental-parser |

### markup

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| midi | MIDI | implemented | lang/midi | .mid .midi | music/binary |

### esoteric

17 of 31 implemented in `src/langs/esoteric.ts` as machine-model subsets
(tape: Brainfuck/Ook! exact both ways; stack+heap: Whitespace, tape IR
compiles to it; stack: Befunge-linear/FALSE/GolfScript/CJam/Chicken/
Underload; statement: LOLCODE/ArnoldC/Rockstar/INTERCAL/HQ9+; combinatory:
Unlambda/Lazy K/Binary Lambda). Outside each named subset = T2 refusal.
The 14 registered remainder (Malbolge, Piet, Shakespeare, Chef, Jelly,
05AB1E, Husk, Vyxal, Pyth, Grass, Kipple, Emojicode, SNUSP, TrumpScript)
each name their specific blocker in the registry `needs` field.


| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| abe05 | 05AB1E | implemented | lang/abe05 | .05ab1e | stack/golfing |
| arnoldc | ArnoldC | implemented | lang/arnoldc | .arnoldc | imperative |
| befunge | Befunge | implemented | lang/befunge | .bf .befunge | 2d-stack |
| binary-lambda | Binary Lambda Calculus | implemented | lang/binary-lambda | .blc | lambda |
| brainfuck | Brainfuck | implemented | lang/brainfuck | .bf .b | tape |
| chef | Chef | implemented | lang/chef | .chef | stack |
| chicken | Chicken | implemented | lang/chicken | .chicken | stack |
| cjam | CJam | implemented | lang/cjam | .cjam | stack/golfing |
| emojicode | Emojicode | implemented | lang/emojicode | .emojic | object-oriented |
| false | FALSE | implemented | lang/false | .f | stack |
| golfscript | GolfScript | implemented | lang/golfscript | .gs | stack/golfing |
| grass | Grass | implemented | lang/grass | .grass | lambda |
| hq9 | HQ9+ | implemented | lang/hq9 | .hq9 | imperative |
| husk | Husk | implemented | lang/husk | .husk | functional/golfing |
| intercal | INTERCAL | implemented | lang/intercal | .i | imperative |
| jelly | Jelly | implemented | lang/jelly | .jelly | tacit/golfing |
| kipple | Kipple | implemented | lang/kipple | .kip | stack |
| lazy-k | Lazy K | implemented | lang/lazy-k | .lazy | combinatory |
| lolcode | LOLCODE | implemented | lang/lolcode | .lol | imperative |
| malbolge | Malbolge | implemented | lang/malbolge | .mal | self-modifying |
| ook | Ook! | implemented | lang/ook | .ook | tape |
| piet | Piet | implemented | lang/piet | .piet .ppm | 2d-stack |
| pyth | Pyth | implemented | lang/pyth | .pyth | imperative/golfing |
| rockstar | Rockstar | implemented | lang/rockstar | .rock | imperative |
| shakespeare | Shakespeare Programming Language | implemented | lang/shakespeare | .spl | imperative |
| snusp | SNUSP | implemented | lang/snusp | .snusp | 2d-tape |
| trumpscript | TrumpScript | implemented | lang/trumpscript | .tr | imperative |
| underload | Underload | implemented | lang/underload | .ul | stack |
| unlambda | Unlambda | implemented | lang/unlambda | .unl | combinatory |
| vyxal | Vyxal | implemented | lang/vyxal | .vyxal | stack/golfing |
| whitespace | Whitespace | implemented | lang/whitespace | .ws | stack |

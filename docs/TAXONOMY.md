# Taxonomy — every known format, implemented or not

slop knows **443 formats by name**: 128 implemented presets,
2 spec-driven presets, 313 registered-but-unimplemented.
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
bun src/cli.ts translate --from brainfuck --to python prog.bf   # T2 refusal, exit 2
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

## Markup/data/schema/diagram/regex/grammar presets (MEGACOOK track G)

37 presets in `src/langs/markup-data.ts`, five shared models, same
subset/T1/T2 contract. MIDI stays registered: Standard MIDI Files are
binary and the preset surface is text; a hex/base64 wrapper would be
fake translation, so its registry entry names the binary channel it needs.

| model | presets | subset / refuses (T2) |
|---|---|---|
| data value (Doc IR) | BibTeX, CSV, TSV, INI, dotenv, properties, plist (XML), iCalendar, vCard, GeoJSON | header-row tables (strings only, no invented numbers); sections/flat keys (nested flattened T1); binary plist, ragged rows, shape mismatches |
| element tree (Doc IR) | SVG, KML, GPX | full element/attr/text tree; wrong root; KML/GPX also convert to/from GeoJSON features (Placemark/Point/LineString/Polygon, wpt/trk) |
| graph `{kind,nodes,edges}` | Mermaid, PlantUML, Graphviz DOT, D2 | flowchart + sequence (Mermaid/PlantUML); other diagram types, sequence control blocks |
| regex `{pattern,flags}` | PCRE, JS, Python, Rust, Go, RE2 | named groups/backrefs canonicalised; lookaround/backrefs/atomic/possessive/`\p{}` gated per flavor (linear-time engines refuse) |
| grammar `{name?,rules}` | EBNF, PEG, ANTLR, tree-sitter | seq/alt/opt/rep/term/ref/class expr AST; PEG predicates, ANTLR actions, tree-sitter JS helpers |
| schema decls (IR struct/enum/alias/fn) | JSON Schema, OpenAPI, AsyncAPI, Avro, Cap'n Proto, FlatBuffers, Parquet schema | same model as GraphQL/Protobuf/Thrift, so all ten cross; operations = fn declarations, fn bodies T2; width/logical types T1 |
| music `{notes:[{pitch,duration}]}` | ABC, LilyPond, MusicXML | single melodic line, duration in quarter notes; chords/tuplets/multi-voice T2 or T1-dropped chord tones |

## What a registered entry needs

Per category, `assertImplemented` names it concretely. In short: a lift
parser for a named subset, emit from IR, the full 7-field semantics block,
T1 bridges + T2 refusals for native-only constructs, round-trip/cross tests,
one import line in `src/langs/index.ts`, and flipping the entry here to
`implemented` with its preset id (the taxonomy test then checks the preset
really exists). Markup/template/data/config entries additionally need their
document/value model decided first — they do not fit the code IR
decl-for-decl, and the refusal says so.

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
| x86-64 | x86-64 Assembly | implemented | lang/x86_64 | .asm .x86 | imperative/low-level |

### language

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| rescript | ReScript | implemented | lang/rescript | .res .resi | functional |
| abap | ABAP | registered | — | .abap | imperative/business |
| actionscript | ActionScript | registered | — | .as | object-oriented |
| ada | Ada | implemented | lang/ada | .adb .ads | imperative/concurrent |
| algol | ALGOL | registered | — | .alg .a68 | imperative |
| angelscript | AngelScript | registered | — | .as | imperative/embeddable |
| apex | Apex | registered | — | .cls .trigger | object-oriented/business |
| applescript | AppleScript | registered | — | .applescript .scpt | scripting |
| assembly | Assembly | registered | — | .asm .s | imperative/low-level |
| ats | ATS | registered | — | .dats .sats | functional/dependent-types |
| austral | Austral | registered | — | .aui | imperative/capability |
| ballerina | Ballerina | registered | — | .bal | imperative/network |
| basic | BASIC | registered | — | .bas | imperative |
| bend | Bend | registered | — | .bend | functional/parallel |
| bqn | BQN | registered | — | .bqn | array/tacit |
| c3 | C3 | registered | — | .c3 | imperative/systems |
| carbon | Carbon | registered | — | .carbon | imperative/systems |
| carp | Carp | registered | — | .carp | functional/lisp |
| ceylon | Ceylon | registered | — | .ceylon | object-oriented |
| chapel | Chapel | registered | — | .chpl | parallel |
| clarion | Clarion | registered | — | .clw | imperative/business |
| clojure | Clojure | implemented | lang/clojure | .clj .cljc | functional/lisp |
| clojurescript | ClojureScript | registered | — | .cljs | functional/lisp |
| cobol | COBOL | implemented | lang/cobol | .cob .cbl | imperative/business |
| coffeescript | CoffeeScript | registered | — | .coffee | multi-paradigm |
| common-lisp | Common Lisp | implemented | lang/common-lisp | .lisp .cl | multi-paradigm/lisp |
| cone | Cone | registered | — | .cone | imperative/systems |
| crystal | Crystal | implemented | lang/crystal | .cr | object-oriented |
| cyclone | Cyclone | registered | — | .cyc | imperative/safe-c |
| d | D | implemented | lang/d | .d | multi-paradigm/systems |
| dbase | dBASE | registered | — | .prg .dbf | imperative/database |
| delphi | Delphi / Object Pascal | registered | — | .pas .dpr | object-oriented |
| dylan | Dylan | registered | — | .dylan .lid | object-oriented/functional |
| eiffel | Eiffel | registered | — | .e | object-oriented/contracts |
| elm | Elm | implemented | lang/elm | .elm | functional/web |
| emacs-lisp | Emacs Lisp | registered | — | .el | functional/lisp |
| erlang | Erlang | implemented | lang/erlang | .erl .hrl | functional/concurrent |
| flix | Flix | registered | — | .flix | functional/logic |
| forth | Forth | registered | — | .fs .fth .4th | stack/concatenative |
| fortran | Fortran | implemented | lang/fortran | .f90 .f95 .f03 .f | imperative/scientific |
| fsharp | F# | implemented | lang/fsharp | .fs .fsx | functional/object-oriented |
| gdscript | GDScript | registered | — | .gd | object-oriented/game |
| gleam | Gleam | implemented | lang/gleam | .gleam | functional/concurrent |
| gml | GameMaker Language | registered | — | .gml | imperative/game |
| grain | Grain | registered | — | .gr | functional |
| groovy | Groovy | implemented | lang/groovy | .groovy .gvy | object-oriented/scripting |
| hack | Hack | registered | — | .hack .hh | object-oriented/web |
| harbour | Harbour | registered | — | .prg .hb | imperative/business |
| haxe | Haxe | registered | — | .hx | object-oriented |
| holyc | HolyC | registered | — | .hc | imperative/systems |
| hy | Hy | registered | — | .hy | functional/lisp |
| inko | Inko | registered | — | .inko | object-oriented/concurrent |
| io | Io | registered | — | .io | object-oriented/prototype |
| j | J | registered | — | .j .ijt | array/tacit |
| jakt | Jakt | registered | — | .jakt | imperative/systems |
| janet | Janet | registered | — | .janet | functional/lisp |
| k | K | registered | — | .k | array/tacit |
| kap | Kap | registered | — | .kap | array |
| koka | Koka | registered | — | .kk | functional/effects |
| livecode | LiveCode | registered | — | .livecode | scripting |
| livescript | LiveScript | registered | — | .ls | functional |
| lobster | Lobster | registered | — | .lobster | imperative/game |
| logo | Logo | registered | — | .lgo | functional/educational |
| llvm-ir | LLVM IR | registered | — | .ll | imperative/low-level |
| mercury | Mercury | registered | — | .m | logic/functional |
| miranda | Miranda | registered | — | .m | functional/lazy |
| mlir | MLIR | registered | — | .mlir | imperative/compiler-ir |
| modula-2 | Modula-2 | registered | — | .mod .def | imperative/modular |
| modula-3 | Modula-3 | registered | — | .m3 .i3 | imperative/modular |
| mojo | Mojo | registered | — | .mojo | imperative/scientific |
| moonscript | MoonScript | registered | — | .moon | object-oriented/scripting |
| mumps | MUMPS / M | registered | — | .m .cos | imperative/database |
| nemerle | Nemerle | registered | — | .n | multi-paradigm |
| nim | Nim | implemented | lang/nim | .nim | imperative/systems |
| oberon | Oberon | registered | — | .ob .lim | imperative/modular |
| objective-c | Objective-C | implemented | lang/objective-c | .m .mm .h | object-oriented |
| objective-cpp | Objective-C++ | registered | — | .mm | object-oriented |
| odin | Odin | registered | — | .odin | imperative/systems |
| onyx | Onyx | registered | — | .onyx | imperative/systems |
| pascal | Pascal | implemented | lang/pascal | .pas .pp | imperative |
| pike | Pike | registered | — | .pike .pmod | object-oriented/scripting |
| pl-i | PL/I | registered | — | .pli .pl1 | imperative/business |
| pony | Pony | registered | — | .pony | object-oriented/concurrent |
| purescript | PureScript | implemented | lang/purescript | .purs | functional |
| q | q (kdb+) | registered | — | .q | array/query |
| racket | Racket | implemented | lang/racket | .rkt | functional/lisp |
| raku | Raku | registered | — | .raku .rakumod .pl .pm | multi-paradigm |
| reason | Reason | implemented | lang/reason | .re .rei | functional/object-oriented |
| rebol | REBOL | registered | — | .r .reb | multi-paradigm |
| red | Red | registered | — | .red .reds | multi-paradigm |
| ring | Ring | registered | — | .ring | multi-paradigm |
| roc | Roc | registered | — | .roc | functional |
| rpg | RPG | registered | — | .rpgle .rpg | imperative/business |
| scheme | Scheme | implemented | lang/scheme | .scm .ss | functional/lisp |
| scratch | Scratch | registered | — | .sb3 | visual/block |
| seed7 | Seed7 | registered | — | .sd7 .s7i | imperative/extensible |
| self | Self | registered | — | .self | object-oriented/prototype |
| shen | Shen | registered | — | .shen | functional/lisp |
| simula | Simula | registered | — | .sim | object-oriented |
| sml | Standard ML | registered | — | .sml | functional |
| snobol | SNOBOL | registered | — | .sno | imperative/string |
| supercollider | SuperCollider | registered | — | .sc .scd | object-oriented/audio |
| tcl | Tcl | registered | — | .tcl | scripting |
| terra | Terra | registered | — | .t | imperative/systems |
| uiua | Uiua | registered | — | .ua | array/tacit |
| unison | Unison | registered | — | .u | functional |
| v | V | implemented | lang/v | .v .vsh | imperative/systems |
| vala | Vala | registered | — | .vala .vapi | object-oriented |
| vale | Vale | registered | — | .vale | imperative/systems |
| vba | VBA | registered | — | .bas .cls .frm | imperative/business |
| verse | Verse | registered | — | .verse | functional/logic |
| vimscript | Vimscript | registered | — | .vim | scripting/editor |
| visual-basic | Visual Basic | implemented | lang/vb | .vb | object-oriented |
| webassembly-text | WebAssembly Text | implemented | lang/wat | .wat | imperative/low-level |
| whiley | Whiley | registered | — | .whiley | imperative/verified |
| wren | Wren | registered | — | .wren | object-oriented/embeddable |
| xojo | Xojo | registered | — | .xojo_code | object-oriented |
| xtend | Xtend | registered | — | .xtend | object-oriented |
| yorick | Yorick | registered | — | .i | scientific/array |
| ampl | AMPL | registered | — | .mod .dat | declarative/optimization |
| axiom | Axiom / FriCAS | registered | — | .input .spad | symbolic |
| gams | GAMS | registered | — | .gms | declarative/optimization |
| gap | GAP | registered | — | .g .gap | symbolic/algebra |
| gauss | GAUSS | registered | — | .gss | statistical/matrix |
| magma | Magma | registered | — | .m .magma | symbolic/algebra |
| maple | Maple | registered | — | .mpl .mw | symbolic |
| maxima | Maxima | registered | — | .mac .max | symbolic |
| minizinc | MiniZinc | registered | — | .mzn | declarative/constraint |
| opl | OPL | registered | — | .mod | declarative/optimization |
| ox | Ox | registered | — | .ox | statistical/matrix |
| pari-gp | PARI/GP | registered | — | .gp | symbolic/number-theory |
| sage | SageMath | registered | — | .sage | symbolic |
| sas | SAS | registered | — | .sas | statistical |
| scilab | Scilab | registered | — | .sci .sce | scientific/array |
| singular | Singular | registered | — | .sing | symbolic/algebra |
| spss | SPSS Syntax | registered | — | .sps | statistical |
| stata | Stata | registered | — | .do .ado | statistical |
| cuda | CUDA C++ | implemented | lang/cuda | .cu .cuh | imperative/gpu |
| glsl | GLSL | implemented | lang/glsl | .glsl .vert .frag | imperative/shader |
| hlsl | HLSL | implemented | lang/hlsl | .hlsl | imperative/shader |
| metal | Metal Shading Language | implemented | lang/metal | .metal | imperative/shader |
| opencl | OpenCL C | implemented | lang/opencl | .cl | imperative/gpu |
| spir-v | SPIR-V | registered | — | .spv | imperative/low-level |
| wgsl | WGSL | implemented | lang/wgsl | .wgsl | imperative/shader |
| aiken | Aiken | registered | — | .ak | functional/smart-contract |
| cadence | Cadence | registered | — | .cdc | object-oriented/smart-contract |
| cairo | Cairo | implemented | lang/cairo | .cairo | imperative/smart-contract |
| clarity | Clarity | registered | — | .clar | functional/smart-contract |
| fe | Fe | registered | — | .fe | imperative/smart-contract |
| func | FunC | registered | — | .fc .func | imperative/smart-contract |
| huff | Huff | registered | — | .huff | imperative/smart-contract |
| leo | Leo | registered | — | .leo | imperative/smart-contract |
| michelson | Michelson | registered | — | .tz | stack/smart-contract |
| move | Move | implemented | lang/move | .move | imperative/smart-contract |
| noir | Noir | registered | — | .nr | imperative/smart-contract |
| pact | Pact | registered | — | .pact | functional/smart-contract |
| scilla | Scilla | registered | — | .scilla | functional/smart-contract |
| solidity | Solidity | implemented | lang/solidity | .sol | object-oriented/smart-contract |
| tact | Tact | registered | — | .tact | object-oriented/smart-contract |
| vyper | Vyper | registered | — | .vy | imperative/smart-contract |
| yul | Yul | registered | — | .yul | imperative/smart-contract |
| choicescript | ChoiceScript | registered | — | — | narrative |
| dialog | Dialog | registered | — | .dg | logic/interactive-fiction |
| inform | Inform 7 | registered | — | .inform .ni .i7x | declarative/interactive-fiction |
| ink | Ink | registered | — | .ink | narrative |
| renpy | Ren'Py | registered | — | .rpy | narrative |
| squirrel | Squirrel | registered | — | .nut | imperative/embeddable |
| tads | TADS | registered | — | .t | object-oriented/interactive-fiction |
| yarn | Yarn Spinner | registered | — | .yarn | narrative |
| zil | ZIL | registered | — | .zil | functional/interactive-fiction |

### markup

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| abc-notation | ABC Notation | implemented | lang/abc-notation | .abc | music |
| asciidoc | AsciiDoc | implemented | lang/asciidoc | .adoc .asciidoc | document |
| bbcode | BBCode | registered | — | — | document |
| creole | Creole | registered | — | .creole | wiki |
| dita | DITA | registered | — | .dita .ditamap | document |
| docbook | DocBook | registered | — | .dbk .xml | document |
| graphviz-dot | Graphviz DOT | implemented | lang/graphviz-dot | .gv .dot | graph |
| html | HTML | implemented | lang/html | .html .htm | document |
| jupyter | Jupyter Notebook | registered | — | .ipynb | notebook |
| latex | LaTeX | implemented | lang/latex | .tex .latex .cls | document/typesetting |
| lilypond | LilyPond | implemented | lang/lilypond | .ly | music |
| markdown | Markdown | implemented | lang/markdown | .md .markdown | document |
| mathml | MathML | registered | — | .mml | math |
| mdx | MDX | registered | — | .mdx | document/component |
| mermaid | Mermaid | implemented | lang/mermaid | .mmd .mermaid | diagram |
| musicxml | MusicXML | implemented | lang/musicxml | .musicxml .mxl | music |
| org | Org Mode | implemented | lang/org | .org | document |
| plantuml | PlantUML | implemented | lang/plantuml | .puml .plantuml | diagram |
| pod | POD | registered | — | .pod | document |
| quarto | Quarto | registered | — | .qmd | document |
| restructuredtext | reStructuredText | implemented | lang/rst | .rst | document |
| rmarkdown | R Markdown | registered | — | .rmd | document |
| rtf | Rich Text Format | registered | — | .rtf | document |
| smil | SMIL | registered | — | .smi .smil | multimedia |
| svg | SVG | implemented | lang/svg | .svg | vector-graphics |
| tex | TeX | registered | — | .tex | document/typesetting |
| textile | Textile | registered | — | .textile | document |
| typst | Typst | implemented | lang/typst | .typ | document/typesetting |
| wikitext | Wikitext | registered | — | .wiki .mediawiki | wiki |
| xhtml | XHTML | registered | — | .xhtml | document |
| xml | XML | implemented | lang/xml | .xml | document/data |

### template

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| astro | Astro | registered | — | .astro | component |
| blade | Blade | registered | — | — | web |
| ejs | EJS | registered | — | .ejs | web |
| erb | ERB | registered | — | .erb | web |
| freemarker | FreeMarker | registered | — | .ftl | web |
| haml | Haml | registered | — | .haml | web |
| handlebars | Handlebars | registered | — | .hbs .handlebars | web |
| jinja | Jinja | registered | — | .jinja .jinja2 .j2 | web |
| liquid | Liquid | registered | — | .liquid | web |
| mustache | Mustache | registered | — | .mustache | web |
| nunjucks | Nunjucks | registered | — | .njk | web |
| pug | Pug | registered | — | .pug .jade | web |
| razor | Razor | registered | — | .cshtml .razor | web |
| slim | Slim | registered | — | .slim | web |
| smarty | Smarty | registered | — | .tpl | web |
| svelte | Svelte | registered | — | .svelte | component |
| thymeleaf | Thymeleaf | registered | — | — | web |
| twig | Twig | registered | — | .twig | web |
| velocity | Velocity | registered | — | .vm .vtl | web |
| vue | Vue SFC | registered | — | .vue | component |
| xslt | XSLT | registered | — | .xsl .xslt | xml-transform |

### data

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| bson | BSON | registered | — | .bson | binary-document |
| cbor | CBOR | registered | — | .cbor | binary |
| csv | CSV | implemented | lang/csv | .csv | tabular |
| edn | EDN | registered | — | .edn | lisp-data |
| hjson | HJSON | registered | — | .hjson | document |
| ini | INI | implemented | lang/ini | .ini .cfg | key-value |
| json | JSON | implemented | lang/json | .json | document |
| json5 | JSON5 | registered | — | .json5 | document |
| jsonc | JSONC | registered | — | .jsonc | document |
| json-lines | JSON Lines | registered | — | .jsonl .ndjson | streaming-document |
| kdl | KDL | registered | — | .kdl | document |
| messagepack | MessagePack | registered | — | .msgpack | binary |
| properties | Java Properties | implemented | lang/properties | .properties | key-value |
| ron | RON | registered | — | .ron | document |
| toml | TOML | implemented | lang/toml | .toml | key-value |
| tsv | TSV | implemented | lang/tsv | .tsv | tabular |
| yaml | YAML | implemented | lang/yaml | .yaml .yml | document |

### schema

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| asn1 | ASN.1 | registered | — | .asn | declarative/serialization |
| avro | Apache Avro | implemented | lang/avro | .avsc | declarative/serialization |
| capnproto | Cap'n Proto | implemented | lang/capnproto | .capnp | declarative/serialization |
| flatbuffers | FlatBuffers | implemented | lang/flatbuffers | .fbs | declarative/serialization |
| json-schema | JSON Schema | implemented | lang/json-schema | — | declarative/validation |
| openapi | OpenAPI | implemented | lang/openapi | — | declarative/api |
| relaxng | RELAX NG | registered | — | .rng .rnc | declarative/xml |
| xml-schema | XML Schema | registered | — | .xsd | declarative/xml |

### query

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| cypher | Cypher | registered | — | .cypher .cyp | graph |
| datalog | Datalog | registered | — | .dl | logic |
| flux | Flux | registered | — | .flux | time-series |
| iso-gql | GQL (ISO graph query) | registered | — | .gql | graph |
| gremlin | Gremlin | registered | — | .gremlin | graph-traversal |
| hiveql | HiveQL | registered | — | .hql | relational |
| jmespath | JMESPath | registered | — | — | json-path |
| jq | jq | registered | — | .jq | json-filter |
| jsonpath | JSONPath | registered | — | — | json-path |
| kql | Kusto Query Language | registered | — | .kql .csl | log-analytics |
| logql | LogQL | registered | — | — | log |
| lucene | Lucene Query Syntax | registered | — | — | search |
| pig-latin | Pig Latin | registered | — | .pig | dataflow |
| pl-pgsql | PL/pgSQL | registered | — | .sql | procedural-sql |
| pl-sql | PL/SQL | registered | — | .sql .pks .pkb | procedural-sql |
| promql | PromQL | registered | — | .promql | time-series |
| soql | SOQL | registered | — | .soql | relational |
| sparql | SPARQL | registered | — | .rq .sparql | rdf-graph |
| t-sql | Transact-SQL | registered | — | .sql | procedural-sql |
| xpath | XPath | registered | — | — | xml-path |
| xquery | XQuery | registered | — | .xq .xquery | xml |

### config

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| ansible | Ansible YAML | registered | — | — | declarative/automation |
| cedar | Cedar | registered | — | .cedar | policy |
| cue | CUE | registered | — | .cue | declarative/constraint |
| dhall | Dhall | registered | — | .dhall | functional |
| dockerfile | Dockerfile | registered | — | .dockerfile | container-build |
| dotenv | dotenv | implemented | lang/dotenv | .env | key-value |
| editorconfig | EditorConfig | registered | — | .editorconfig | key-value |
| gitignore | gitignore | registered | — | .gitignore | path-patterns |
| hcl | HCL / Terraform | registered | — | .tf .hcl | declarative/infrastructure |
| jsonnet | Jsonnet | registered | — | .jsonnet .libsonnet | functional |
| nginx-config | nginx Configuration | registered | — | .conf | server |
| nickel | Nickel | registered | — | .ncl | functional |
| nix | Nix | implemented | lang/nix | .nix | functional |
| puppet | Puppet | registered | — | .pp | declarative/automation |
| rego | Rego | registered | — | .rego | policy |
| sentinel | Sentinel | registered | — | .sentinel | policy |
| ssh-config | SSH Config | registered | — | — | key-value |
| systemd-unit | systemd Unit | registered | — | .service .unit | service |

### build

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| bazel | Bazel BUILD | registered | — | .bazel .bzl | declarative |
| cmake | CMake | registered | — | .cmake | imperative |
| gradle | Gradle | registered | — | .gradle | imperative/dsl |
| just | justfile | registered | — | .just | imperative/recipes |
| makefile | Makefile | registered | — | .mk | declarative/rules |
| meson | Meson | registered | — | — | declarative |
| ninja | Ninja | registered | — | .ninja | declarative/rules |
| starlark | Starlark | registered | — | .star .bzl | imperative/python-like |

### shell

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| awk | AWK | registered | — | .awk | pattern-action |
| bash | Bash | implemented | lang/bash | .sh .bash | imperative |
| batch | Batch / cmd.exe | registered | — | .bat .cmd | imperative |
| elvish | Elvish | registered | — | .elv | imperative/structured |
| expect | Expect | registered | — | .exp | automation |
| fish | fish | implemented | lang/fish | .fish | imperative |
| ksh | KornShell | registered | — | .ksh | imperative |
| nushell | Nushell | registered | — | .nu | structured-pipeline |
| oil | Oil / OSH | registered | — | .osh .oil | imperative |
| posix-shell | POSIX Shell | registered | — | .sh | imperative |
| powershell | PowerShell | implemented | lang/powershell | .ps1 .psm1 | object-pipeline |
| sed | sed | registered | — | .sed | stream-editor |
| tcsh | tcsh | registered | — | .tcsh .csh | imperative |
| xonsh | xonsh | registered | — | .xsh | imperative/python-like |
| zsh | Zsh | registered | — | .zsh | imperative |

### stylesheet

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| css | CSS | implemented | lang/css | .css | declarative/cascade |
| less | Less | registered | — | .less | declarative/cascade |
| postcss | PostCSS | registered | — | .pcss | declarative/cascade |
| sass | Sass (indented) | registered | — | .sass | declarative/cascade |
| scss | SCSS | implemented | lang/scss | .scss | declarative/cascade |
| stylus | Stylus | registered | — | .styl | declarative/cascade |

### hardware

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| amaranth | Amaranth HDL | registered | — | — | python-embedded |
| bluespec | Bluespec SystemVerilog | registered | — | .bsv | rule-based |
| chisel | Chisel | implemented | lang/chisel | — | scala-embedded |
| gdsii | GDSII | registered | — | .gds | layout |
| kicad | KiCad Schematic/PCB | registered | — | .kicad_sch .kicad_pcb | eda |
| lef | LEF | registered | — | .lef | eda |
| liberty | Liberty | registered | — | .lib | eda/timing |
| sdc | Synopsys Design Constraints | registered | — | .sdc | eda/timing |
| spice | SPICE | registered | — | .cir .sp | analog-simulation |
| spinalhdl | SpinalHDL | registered | — | — | scala-embedded |
| systemc | SystemC | registered | — | — | c++-embedded |
| systemverilog | SystemVerilog | registered | — | .sv .svh | imperative/concurrent |
| verilog | Verilog | implemented | lang/verilog | .v .sv | imperative/concurrent |
| vhdl | VHDL | implemented | lang/vhdl | .vhd .vhdl | imperative/concurrent |

### proof

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| acl2 | ACL2 | registered | — | .lisp | theorem-proving/lisp |
| agda | Agda | implemented | lang/agda | .agda | dependent-types |
| alloy | Alloy | registered | — | .als | relational-model |
| b-method | B Method | registered | — | .mch .imp | refinement |
| boogie | Boogie | registered | — | .bpl | intermediate-verification |
| coq | Coq / Rocq | implemented | lang/coq | .v | theorem-proving |
| dafny | Dafny | implemented | lang/dafny | .dfy | verified-programming |
| dedukti | Dedukti | registered | — | .dk | lambda-pi |
| event-b | Event-B | registered | — | .bum .buc | refinement |
| fstar | F* | implemented | lang/fstar | .fst .fstar | verified-programming |
| hol-light | HOL Light | registered | — | — | theorem-proving |
| idris | Idris | implemented | lang/idris2 | .idr .idris | dependent-types |
| isabelle | Isabelle/HOL | implemented | lang/isabelle | .thy | theorem-proving |
| k-framework | K Framework | registered | — | .k | semantics |
| lambdapi | Lambdapi | registered | — | .lp | lambda-pi |
| lean | Lean | implemented | lang/lean4 | .lean | theorem-proving |
| liquid-haskell | Liquid Haskell | registered | — | — | refinement-types |
| maude | Maude | registered | — | .maude | rewriting-logic |
| prism | PRISM | registered | — | .pm .smg | probabilistic-model |
| promela | Promela | registered | — | .pml | model-checking |
| pvs | PVS | registered | — | .pvs | theorem-proving |
| smv | SMV | registered | — | .smv | model-checking |
| spark | SPARK | registered | — | .ads .adb | verified-programming |
| tla | TLA+ | registered | — | .tla | temporal-logic |
| twelf | Twelf | registered | — | .elf | logical-framework |
| viper | Viper | registered | — | .vpr | intermediate-verification |
| why3 | Why3 | registered | — | .why .mlw | verified-programming |
| z-notation | Z Notation | registered | — | .zed | specification |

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
| midi | MIDI | registered | — | .mid .midi | music/binary |

### esoteric

| id | name | status | preset | extensions | paradigm |
|---|---|---|---|---|---|
| abe05 | 05AB1E | registered | — | .05ab1e | stack/golfing |
| arnoldc | ArnoldC | registered | — | .arnoldc | imperative |
| befunge | Befunge | registered | — | .bf .befunge | 2d-stack |
| binary-lambda | Binary Lambda Calculus | registered | — | .blc | lambda |
| brainfuck | Brainfuck | registered | — | .bf .b | tape |
| chef | Chef | registered | — | .chef | stack |
| chicken | Chicken | registered | — | .chicken | stack |
| cjam | CJam | registered | — | .cjam | stack/golfing |
| emojicode | Emojicode | registered | — | .emojic | object-oriented |
| false | FALSE | registered | — | .f | stack |
| golfscript | GolfScript | registered | — | .gs | stack/golfing |
| grass | Grass | registered | — | .grass | lambda |
| hq9 | HQ9+ | registered | — | .hq9 | imperative |
| husk | Husk | registered | — | .husk | functional/golfing |
| intercal | INTERCAL | registered | — | .i | imperative |
| jelly | Jelly | registered | — | .jelly | tacit/golfing |
| kipple | Kipple | registered | — | .kip | stack |
| lazy-k | Lazy K | registered | — | .lazy | combinatory |
| lolcode | LOLCODE | registered | — | .lol | imperative |
| malbolge | Malbolge | registered | — | .mal | self-modifying |
| ook | Ook! | registered | — | .ook | tape |
| piet | Piet | registered | — | .piet .ppm | 2d-stack |
| pyth | Pyth | registered | — | .pyth | imperative/golfing |
| rockstar | Rockstar | registered | — | .rock | imperative |
| shakespeare | Shakespeare Programming Language | registered | — | .spl | imperative |
| snusp | SNUSP | registered | — | .snusp | 2d-tape |
| trumpscript | TrumpScript | registered | — | .tr | imperative |
| underload | Underload | registered | — | .ul | stack |
| unlambda | Unlambda | registered | — | .unl | combinatory |
| vyxal | Vyxal | registered | — | .vyxal | stack/golfing |
| whitespace | Whitespace | registered | — | .ws | stack |

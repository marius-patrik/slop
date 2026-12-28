# Taxonomy — every known format, implemented or not

slop knows **419 formats by name**: 37 implemented presets,
2 spec-driven presets, 380 registered-but-unimplemented.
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

## What a registered entry needs

Per category, `assertImplemented` names it concretely. In short: a lift
parser for a named subset, emit from IR, the full 7-field semantics block,
T1 bridges + T2 refusals for native-only constructs, round-trip/cross tests,
one import line in `src/langs/index.ts`, and flipping the entry here to
`implemented` with its preset id (the taxonomy test then checks the preset
really exists). Markup/template/data/config entries additionally need their
document/value model decided first — they do not fit the code IR
decl-for-decl, and the refusal says so.

## Extension conflicts (32)

Reported, not resolved. `.ext — claimants`:

- `.adb` — ada, spark
- `.ads` — ada, spark
- `.as` — actionscript, angelscript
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
- `.t` — tads, terra
- `.tex` — latex, tex
- `.v` — coq, v, verilog
- `.xml` — docbook, xml

## Full registry (419)


### language

| id | name | aliases | extensions | paradigm | status | preset |
|---|---|---|---|---|---|---|
| typescript | TypeScript | ts | .ts .tsx .mts | multi-paradigm | implemented | lang/typescript |
| javascript | JavaScript | js, ecmascript | .js .mjs .jsx | multi-paradigm | implemented | lang/javascript |
| python | Python | py, python3 | .py | multi-paradigm | implemented | lang/python |
| rust | Rust | rs | .rs | multi-paradigm/ownership | implemented | lang/rust |
| go | Go | golang | .go | imperative/concurrent | implemented | lang/go |
| java | Java |  | .java | object-oriented | implemented | lang/java |
| csharp | C# | c-sharp | .cs | object-oriented | implemented | lang/csharp |
| php | PHP |  | .php | multi-paradigm/web | implemented | lang/php |
| ruby | Ruby | rb | .rb | object-oriented | implemented | lang/ruby |
| haskell | Haskell |  | .hs .lhs | functional/lazy | implemented | lang/haskell |
| elixir | Elixir |  | .ex .exs | functional/concurrent | implemented | lang/elixir |
| lua | Lua |  | .lua | imperative/embeddable | implemented | lang/lua |

### query

| id | name | aliases | extensions | paradigm | status | preset |
|---|---|---|---|---|---|---|
| sql | SQL | structured query language | .sql | declarative/relational | implemented | lang/sql |

### language

| id | name | aliases | extensions | paradigm | status | preset |
|---|---|---|---|---|---|---|
| c | C |  | .c .h | imperative/systems | implemented | lang/c |
| cpp | C++ | c-plus-plus, cplusplus | .cpp .cc .cxx .hpp .hh | multi-paradigm/systems | implemented | lang/cpp |
| zig | Zig |  | .zig | imperative/systems | implemented | lang/zig |
| dart | Dart |  | .dart | object-oriented | implemented | lang/dart |
| scala | Scala |  | .scala .sc | functional/object-oriented | implemented | lang/scala |
| kotlin | Kotlin | kt | .kt .kts | object-oriented/functional | spec | lang/kotlin |
| swift | Swift |  | .swift | multi-paradigm | spec | lang/swift |
| r | R | r-lang | .r | statistical/array | implemented | lang/r |
| perl | Perl |  | .pl .pm | multi-paradigm/scripting | implemented | lang/perl |
| julia | Julia |  | .jl | scientific/multiple-dispatch | implemented | lang/julia |
| ocaml | OCaml |  | .ml | functional/object-oriented | implemented | lang/ocaml |
| matlab | MATLAB | octave, gnu octave | .m | scientific/array | implemented | lang/matlab |
| wolfram | Wolfram Language | wolfram, mathematica | .wl .wls .m | symbolic/functional | implemented | lang/wolfram |
| prolog | Prolog | swi-prolog, iso prolog | .pl .pro .prolog | logic | implemented | lang/prolog |
| smalltalk | Smalltalk | smalltalk-80 | .st | object-oriented/message-passing | implemented | lang/smalltalk |
| apl | APL | dyalog apl | .apl | array/tacit | implemented | lang/apl |

### schema

| id | name | aliases | extensions | paradigm | status | preset |
|---|---|---|---|---|---|---|
| graphql | GraphQL |  | .graphql .gql | declarative/api-schema | implemented | lang/graphql |
| protobuf | Protocol Buffers | protobuf, proto | .proto | declarative/serialization | implemented | lang/protobuf |
| thrift | Apache Thrift | thrift | .thrift | declarative/serialization | implemented | lang/thrift |

### language

| id | name | aliases | extensions | paradigm | status | preset |
|---|---|---|---|---|---|---|
| abap | ABAP |  | .abap | imperative/business | registered |  |
| actionscript | ActionScript |  | .as | object-oriented | registered |  |
| ada | Ada |  | .adb .ads | imperative/concurrent | registered |  |
| algol | ALGOL |  | .alg .a68 | imperative | registered |  |
| angelscript | AngelScript |  | .as | imperative/embeddable | registered |  |
| apex | Apex |  | .cls .trigger | object-oriented/business | registered |  |
| applescript | AppleScript |  | .applescript .scpt | scripting | registered |  |
| assembly | Assembly | x86 assembly, nasm | .asm .s | imperative/low-level | registered |  |
| ats | ATS |  | .dats .sats | functional/dependent-types | registered |  |
| austral | Austral |  | .aui | imperative/capability | registered |  |
| ballerina | Ballerina |  | .bal | imperative/network | registered |  |
| basic | BASIC |  | .bas | imperative | registered |  |
| bend | Bend |  | .bend | functional/parallel | registered |  |
| bqn | BQN |  | .bqn | array/tacit | registered |  |
| c3 | C3 |  | .c3 | imperative/systems | registered |  |
| carbon | Carbon |  | .carbon | imperative/systems | registered |  |
| carp | Carp |  | .carp | functional/lisp | registered |  |
| ceylon | Ceylon |  | .ceylon | object-oriented | registered |  |
| chapel | Chapel |  | .chpl | parallel | registered |  |
| clarion | Clarion |  | .clw | imperative/business | registered |  |
| clojure | Clojure |  | .clj .cljc | functional/lisp | registered |  |
| clojurescript | ClojureScript |  | .cljs | functional/lisp | registered |  |
| cobol | COBOL |  | .cob .cbl | imperative/business | registered |  |
| coffeescript | CoffeeScript |  | .coffee | multi-paradigm | registered |  |
| common-lisp | Common Lisp |  | .lisp .cl | multi-paradigm/lisp | registered |  |
| cone | Cone |  | .cone | imperative/systems | registered |  |
| crystal | Crystal |  | .cr | object-oriented | registered |  |
| cyclone | Cyclone |  | .cyc | imperative/safe-c | registered |  |
| d | D |  | .d | multi-paradigm/systems | registered |  |
| dbase | dBASE |  | .prg .dbf | imperative/database | registered |  |
| delphi | Delphi / Object Pascal | object pascal | .pas .dpr | object-oriented | registered |  |
| dylan | Dylan |  | .dylan .lid | object-oriented/functional | registered |  |
| eiffel | Eiffel |  | .e | object-oriented/contracts | registered |  |
| elm | Elm |  | .elm | functional/web | registered |  |
| emacs-lisp | Emacs Lisp | elisp | .el | functional/lisp | registered |  |
| erlang | Erlang |  | .erl .hrl | functional/concurrent | registered |  |
| flix | Flix |  | .flix | functional/logic | registered |  |
| forth | Forth |  | .fs .fth .4th | stack/concatenative | registered |  |
| fortran | Fortran |  | .f90 .f95 .f03 .for .f | imperative/scientific | registered |  |
| fsharp | F# | f-sharp | .fs .fsx | functional/object-oriented | registered |  |
| gdscript | GDScript |  | .gd | object-oriented/game | registered |  |
| gleam | Gleam |  | .gleam | functional/concurrent | registered |  |
| gml | GameMaker Language | gml | .gml | imperative/game | registered |  |
| grain | Grain |  | .gr | functional | registered |  |
| groovy | Groovy |  | .groovy .gvy | object-oriented/scripting | registered |  |
| hack | Hack |  | .hack .hh | object-oriented/web | registered |  |
| harbour | Harbour |  | .prg .hb | imperative/business | registered |  |
| haxe | Haxe |  | .hx | object-oriented | registered |  |
| holyc | HolyC |  | .hc | imperative/systems | registered |  |
| hy | Hy |  | .hy | functional/lisp | registered |  |
| inko | Inko |  | .inko | object-oriented/concurrent | registered |  |
| io | Io |  | .io | object-oriented/prototype | registered |  |
| j | J | j-lang | .j .ijt | array/tacit | registered |  |
| jakt | Jakt |  | .jakt | imperative/systems | registered |  |
| janet | Janet |  | .janet | functional/lisp | registered |  |
| k | K | k-lang | .k | array/tacit | registered |  |
| kap | Kap |  | .kap | array | registered |  |
| koka | Koka |  | .kk | functional/effects | registered |  |
| livecode | LiveCode |  | .livecode | scripting | registered |  |
| livescript | LiveScript |  | .ls | functional | registered |  |
| lobster | Lobster |  | .lobster | imperative/game | registered |  |
| logo | Logo |  | .lgo | functional/educational | registered |  |
| llvm-ir | LLVM IR |  | .ll | imperative/low-level | registered |  |
| mercury | Mercury |  | .m | logic/functional | registered |  |
| miranda | Miranda |  | .m | functional/lazy | registered |  |
| mlir | MLIR |  | .mlir | imperative/compiler-ir | registered |  |
| modula-2 | Modula-2 |  | .mod .def | imperative/modular | registered |  |
| modula-3 | Modula-3 |  | .m3 .i3 | imperative/modular | registered |  |
| mojo | Mojo |  | .mojo | imperative/scientific | registered |  |
| moonscript | MoonScript |  | .moon | object-oriented/scripting | registered |  |
| mumps | MUMPS / M | mumps | .m .cos | imperative/database | registered |  |
| nemerle | Nemerle |  | .n | multi-paradigm | registered |  |
| nim | Nim |  | .nim | imperative/systems | registered |  |
| oberon | Oberon |  | .ob .lim | imperative/modular | registered |  |
| objective-c | Objective-C | objc | .m .mm .h | object-oriented | registered |  |
| objective-cpp | Objective-C++ |  | .mm | object-oriented | registered |  |
| odin | Odin |  | .odin | imperative/systems | registered |  |
| onyx | Onyx |  | .onyx | imperative/systems | registered |  |
| pascal | Pascal |  | .pas .pp | imperative | registered |  |
| pike | Pike |  | .pike .pmod | object-oriented/scripting | registered |  |
| pl-i | PL/I |  | .pli .pl1 | imperative/business | registered |  |
| pony | Pony |  | .pony | object-oriented/concurrent | registered |  |
| purescript | PureScript |  | .purs | functional | registered |  |
| q | q (kdb+) | kdb-q | .q | array/query | registered |  |
| racket | Racket |  | .rkt | functional/lisp | registered |  |
| raku | Raku | perl 6 | .raku .rakumod .pl .pm | multi-paradigm | registered |  |
| reason | Reason |  | .re .rei | functional/object-oriented | registered |  |
| rebol | REBOL |  | .r .reb | multi-paradigm | registered |  |
| red | Red |  | .red .reds | multi-paradigm | registered |  |
| ring | Ring |  | .ring | multi-paradigm | registered |  |
| roc | Roc |  | .roc | functional | registered |  |
| rpg | RPG |  | .rpgle .rpg | imperative/business | registered |  |
| scheme | Scheme |  | .scm .ss | functional/lisp | registered |  |
| scratch | Scratch |  | .sb3 | visual/block | registered |  |
| seed7 | Seed7 |  | .sd7 .s7i | imperative/extensible | registered |  |
| self | Self |  | .self | object-oriented/prototype | registered |  |
| shen | Shen |  | .shen | functional/lisp | registered |  |
| simula | Simula |  | .sim | object-oriented | registered |  |
| sml | Standard ML | standard ml | .sml | functional | registered |  |
| snobol | SNOBOL |  | .sno | imperative/string | registered |  |
| supercollider | SuperCollider |  | .sc .scd | object-oriented/audio | registered |  |
| tcl | Tcl |  | .tcl | scripting | registered |  |
| terra | Terra |  | .t | imperative/systems | registered |  |
| uiua | Uiua |  | .ua | array/tacit | registered |  |
| unison | Unison |  | .u | functional | registered |  |
| v | V |  | .v .vsh | imperative/systems | registered |  |
| vala | Vala |  | .vala .vapi | object-oriented | registered |  |
| vale | Vale |  | .vale | imperative/systems | registered |  |
| vba | VBA |  | .bas .cls .frm | imperative/business | registered |  |
| verse | Verse |  | .verse | functional/logic | registered |  |
| vimscript | Vimscript | viml | .vim | scripting/editor | registered |  |
| visual-basic | Visual Basic | vb.net | .vb .vbs | object-oriented | registered |  |
| webassembly-text | WebAssembly Text | wat, wasm | .wat .wast | imperative/low-level | registered |  |
| whiley | Whiley |  | .whiley | imperative/verified | registered |  |
| wren | Wren |  | .wren | object-oriented/embeddable | registered |  |
| xojo | Xojo |  | .xojo_code | object-oriented | registered |  |
| xtend | Xtend |  | .xtend | object-oriented | registered |  |
| yorick | Yorick |  | .i | scientific/array | registered |  |
| ampl | AMPL |  | .mod .dat | declarative/optimization | registered |  |
| axiom | Axiom / FriCAS | fricas | .input .spad | symbolic | registered |  |
| gams | GAMS |  | .gms | declarative/optimization | registered |  |
| gap | GAP |  | .g .gap | symbolic/algebra | registered |  |
| gauss | GAUSS |  | .gss | statistical/matrix | registered |  |
| magma | Magma |  | .m .magma | symbolic/algebra | registered |  |
| maple | Maple |  | .mpl .mw | symbolic | registered |  |
| maxima | Maxima |  | .mac .max | symbolic | registered |  |
| minizinc | MiniZinc |  | .mzn | declarative/constraint | registered |  |
| opl | OPL |  | .mod | declarative/optimization | registered |  |
| ox | Ox |  | .ox | statistical/matrix | registered |  |
| pari-gp | PARI/GP |  | .gp | symbolic/number-theory | registered |  |
| sage | SageMath |  | .sage | symbolic | registered |  |
| sas | SAS |  | .sas | statistical | registered |  |
| scilab | Scilab |  | .sci .sce | scientific/array | registered |  |
| singular | Singular |  | .sing | symbolic/algebra | registered |  |
| spss | SPSS Syntax |  | .sps | statistical | registered |  |
| stata | Stata |  | .do .ado | statistical | registered |  |
| cuda | CUDA C++ | cuda | .cu .cuh | imperative/gpu | registered |  |
| glsl | GLSL |  | .glsl .vert .frag | imperative/shader | registered |  |
| hlsl | HLSL |  | .hlsl .fx | imperative/shader | registered |  |
| metal | Metal Shading Language |  | .metal | imperative/shader | registered |  |
| opencl | OpenCL C | opencl | .cl | imperative/gpu | registered |  |
| spir-v | SPIR-V |  | .spv | imperative/low-level | registered |  |
| wgsl | WGSL |  | .wgsl | imperative/shader | registered |  |
| aiken | Aiken |  | .ak | functional/smart-contract | registered |  |
| cadence | Cadence |  | .cdc | object-oriented/smart-contract | registered |  |
| cairo | Cairo |  | .cairo | imperative/smart-contract | registered |  |
| clarity | Clarity |  | .clar | functional/smart-contract | registered |  |
| fe | Fe |  | .fe | imperative/smart-contract | registered |  |
| func | FunC |  | .fc .func | imperative/smart-contract | registered |  |
| huff | Huff |  | .huff | imperative/smart-contract | registered |  |
| leo | Leo |  | .leo | imperative/smart-contract | registered |  |
| michelson | Michelson |  | .tz | stack/smart-contract | registered |  |
| move | Move |  | .move | imperative/smart-contract | registered |  |
| noir | Noir |  | .nr | imperative/smart-contract | registered |  |
| pact | Pact |  | .pact | functional/smart-contract | registered |  |
| scilla | Scilla |  | .scilla | functional/smart-contract | registered |  |
| solidity | Solidity |  | .sol | object-oriented/smart-contract | registered |  |
| tact | Tact |  | .tact | object-oriented/smart-contract | registered |  |
| vyper | Vyper |  | .vy | imperative/smart-contract | registered |  |
| yul | Yul |  | .yul | imperative/smart-contract | registered |  |
| choicescript | ChoiceScript |  |  | narrative | registered |  |
| dialog | Dialog |  | .dg | logic/interactive-fiction | registered |  |
| inform | Inform 7 | inform 7 | .inform .ni .i7x | declarative/interactive-fiction | registered |  |
| ink | Ink |  | .ink | narrative | registered |  |
| renpy | Ren'Py | renpy | .rpy | narrative | registered |  |
| squirrel | Squirrel |  | .nut | imperative/embeddable | registered |  |
| tads | TADS |  | .t | object-oriented/interactive-fiction | registered |  |
| yarn | Yarn Spinner | yarn spinner | .yarn | narrative | registered |  |
| zil | ZIL |  | .zil | functional/interactive-fiction | registered |  |

### markup

| id | name | aliases | extensions | paradigm | status | preset |
|---|---|---|---|---|---|---|
| abc-notation | ABC Notation |  | .abc | music | registered |  |
| asciidoc | AsciiDoc |  | .adoc .asciidoc | document | registered |  |
| bbcode | BBCode |  |  | document | registered |  |
| creole | Creole |  | .creole | wiki | registered |  |
| dita | DITA |  | .dita .ditamap | document | registered |  |
| docbook | DocBook |  | .dbk .xml | document | registered |  |
| graphviz-dot | Graphviz DOT | dot | .gv .dot | graph | registered |  |
| html | HTML |  | .html .htm | document | registered |  |
| jupyter | Jupyter Notebook |  | .ipynb | notebook | registered |  |
| latex | LaTeX |  | .tex .sty .cls | document/typesetting | registered |  |
| lilypond | LilyPond |  | .ly | music | registered |  |
| markdown | Markdown | md | .md .markdown | document | registered |  |
| mathml | MathML |  | .mml | math | registered |  |
| mdx | MDX |  | .mdx | document/component | registered |  |
| mermaid | Mermaid |  | .mmd .mermaid | diagram | registered |  |
| musicxml | MusicXML |  | .musicxml .mxl | music | registered |  |
| org | Org Mode | org-mode | .org | document | registered |  |
| plantuml | PlantUML |  | .puml .plantuml | diagram | registered |  |
| pod | POD |  | .pod | document | registered |  |
| quarto | Quarto |  | .qmd | document | registered |  |
| restructuredtext | reStructuredText | rst | .rst | document | registered |  |
| rmarkdown | R Markdown |  | .rmd | document | registered |  |
| rtf | Rich Text Format | rtf | .rtf | document | registered |  |
| smil | SMIL |  | .smi .smil | multimedia | registered |  |
| svg | SVG |  | .svg | vector-graphics | registered |  |
| tex | TeX |  | .tex | document/typesetting | registered |  |
| textile | Textile |  | .textile | document | registered |  |
| typst | Typst |  | .typ | document/typesetting | registered |  |
| wikitext | Wikitext | mediawiki | .wiki .mediawiki | wiki | registered |  |
| xhtml | XHTML |  | .xhtml | document | registered |  |
| xml | XML |  | .xml | document/data | registered |  |

### template

| id | name | aliases | extensions | paradigm | status | preset |
|---|---|---|---|---|---|---|
| astro | Astro |  | .astro | component | registered |  |
| blade | Blade |  |  | web | registered |  |
| ejs | EJS |  | .ejs | web | registered |  |
| erb | ERB |  | .erb | web | registered |  |
| freemarker | FreeMarker |  | .ftl | web | registered |  |
| haml | Haml |  | .haml | web | registered |  |
| handlebars | Handlebars |  | .hbs .handlebars | web | registered |  |
| jinja | Jinja | jinja2 | .jinja .jinja2 .j2 | web | registered |  |
| liquid | Liquid |  | .liquid | web | registered |  |
| mustache | Mustache |  | .mustache | web | registered |  |
| nunjucks | Nunjucks |  | .njk | web | registered |  |
| pug | Pug | jade | .pug .jade | web | registered |  |
| razor | Razor |  | .cshtml .razor | web | registered |  |
| slim | Slim |  | .slim | web | registered |  |
| smarty | Smarty |  | .tpl | web | registered |  |
| svelte | Svelte |  | .svelte | component | registered |  |
| thymeleaf | Thymeleaf |  |  | web | registered |  |
| twig | Twig |  | .twig | web | registered |  |
| velocity | Velocity |  | .vm .vtl | web | registered |  |
| vue | Vue SFC | vue sfc | .vue | component | registered |  |
| xslt | XSLT |  | .xsl .xslt | xml-transform | registered |  |

### data

| id | name | aliases | extensions | paradigm | status | preset |
|---|---|---|---|---|---|---|
| bson | BSON |  | .bson | binary-document | registered |  |
| cbor | CBOR |  | .cbor | binary | registered |  |
| csv | CSV |  | .csv | tabular | registered |  |
| edn | EDN |  | .edn | lisp-data | registered |  |
| hjson | HJSON |  | .hjson | document | registered |  |
| ini | INI |  | .ini .cfg | key-value | registered |  |
| json | JSON |  | .json | document | registered |  |
| json5 | JSON5 |  | .json5 | document | registered |  |
| jsonc | JSONC |  | .jsonc | document | registered |  |
| json-lines | JSON Lines | ndjson | .jsonl .ndjson | streaming-document | registered |  |
| kdl | KDL |  | .kdl | document | registered |  |
| messagepack | MessagePack |  | .msgpack | binary | registered |  |
| properties | Java Properties |  | .properties | key-value | registered |  |
| ron | RON |  | .ron | document | registered |  |
| toml | TOML |  | .toml | key-value | registered |  |
| tsv | TSV |  | .tsv | tabular | registered |  |
| yaml | YAML | yml | .yaml .yml | document | registered |  |

### schema

| id | name | aliases | extensions | paradigm | status | preset |
|---|---|---|---|---|---|---|
| asn1 | ASN.1 | asn.1 | .asn | declarative/serialization | registered |  |
| avro | Apache Avro | avro | .avsc | declarative/serialization | registered |  |
| capnproto | Cap'n Proto | capnp | .capnp | declarative/serialization | registered |  |
| flatbuffers | FlatBuffers |  | .fbs | declarative/serialization | registered |  |
| json-schema | JSON Schema |  |  | declarative/validation | registered |  |
| openapi | OpenAPI | swagger |  | declarative/api | registered |  |
| relaxng | RELAX NG |  | .rng .rnc | declarative/xml | registered |  |
| xml-schema | XML Schema | xsd | .xsd | declarative/xml | registered |  |

### query

| id | name | aliases | extensions | paradigm | status | preset |
|---|---|---|---|---|---|---|
| cypher | Cypher |  | .cypher .cyp | graph | registered |  |
| datalog | Datalog |  | .dl | logic | registered |  |
| flux | Flux |  | .flux | time-series | registered |  |
| iso-gql | GQL (ISO graph query) | iso gql | .gql | graph | registered |  |
| gremlin | Gremlin |  | .gremlin | graph-traversal | registered |  |
| hiveql | HiveQL |  | .hql | relational | registered |  |
| jmespath | JMESPath |  |  | json-path | registered |  |
| jq | jq |  | .jq | json-filter | registered |  |
| jsonpath | JSONPath |  |  | json-path | registered |  |
| kql | Kusto Query Language | kql | .kql .csl | log-analytics | registered |  |
| logql | LogQL |  |  | log | registered |  |
| lucene | Lucene Query Syntax |  |  | search | registered |  |
| pig-latin | Pig Latin |  | .pig | dataflow | registered |  |
| pl-pgsql | PL/pgSQL | plpgsql | .sql | procedural-sql | registered |  |
| pl-sql | PL/SQL | plsql | .sql .pks .pkb | procedural-sql | registered |  |
| promql | PromQL |  | .promql | time-series | registered |  |
| soql | SOQL |  | .soql | relational | registered |  |
| sparql | SPARQL |  | .rq .sparql | rdf-graph | registered |  |
| t-sql | Transact-SQL | tsql | .sql | procedural-sql | registered |  |
| xpath | XPath |  |  | xml-path | registered |  |
| xquery | XQuery |  | .xq .xquery | xml | registered |  |

### config

| id | name | aliases | extensions | paradigm | status | preset |
|---|---|---|---|---|---|---|
| ansible | Ansible YAML |  |  | declarative/automation | registered |  |
| cedar | Cedar |  | .cedar | policy | registered |  |
| cue | CUE |  | .cue | declarative/constraint | registered |  |
| dhall | Dhall |  | .dhall | functional | registered |  |
| dockerfile | Dockerfile |  | .dockerfile | container-build | registered |  |
| dotenv | dotenv |  | .env | key-value | registered |  |
| editorconfig | EditorConfig |  | .editorconfig | key-value | registered |  |
| gitignore | gitignore |  | .gitignore | path-patterns | registered |  |
| hcl | HCL / Terraform | terraform | .tf .hcl | declarative/infrastructure | registered |  |
| jsonnet | Jsonnet |  | .jsonnet .libsonnet | functional | registered |  |
| nginx-config | nginx Configuration |  | .conf | server | registered |  |
| nickel | Nickel |  | .ncl | functional | registered |  |
| nix | Nix |  | .nix | functional | registered |  |
| puppet | Puppet |  | .pp | declarative/automation | registered |  |
| rego | Rego |  | .rego | policy | registered |  |
| sentinel | Sentinel |  | .sentinel | policy | registered |  |
| ssh-config | SSH Config |  |  | key-value | registered |  |
| systemd-unit | systemd Unit |  | .service .unit | service | registered |  |

### build

| id | name | aliases | extensions | paradigm | status | preset |
|---|---|---|---|---|---|---|
| bazel | Bazel BUILD |  | .bazel .bzl | declarative | registered |  |
| cmake | CMake |  | .cmake | imperative | registered |  |
| gradle | Gradle |  | .gradle | imperative/dsl | registered |  |
| just | justfile | justfile | .just | imperative/recipes | registered |  |
| makefile | Makefile | make | .mk | declarative/rules | registered |  |
| meson | Meson |  |  | declarative | registered |  |
| ninja | Ninja |  | .ninja | declarative/rules | registered |  |
| starlark | Starlark |  | .star .bzl | imperative/python-like | registered |  |

### shell

| id | name | aliases | extensions | paradigm | status | preset |
|---|---|---|---|---|---|---|
| awk | AWK |  | .awk | pattern-action | registered |  |
| bash | Bash |  | .sh .bash | imperative | registered |  |
| batch | Batch / cmd.exe | cmd | .bat .cmd | imperative | registered |  |
| elvish | Elvish |  | .elv | imperative/structured | registered |  |
| expect | Expect |  | .exp | automation | registered |  |
| fish | fish |  | .fish | imperative | registered |  |
| ksh | KornShell |  | .ksh | imperative | registered |  |
| nushell | Nushell |  | .nu | structured-pipeline | registered |  |
| oil | Oil / OSH |  | .osh .oil | imperative | registered |  |
| posix-shell | POSIX Shell | sh | .sh | imperative | registered |  |
| powershell | PowerShell |  | .ps1 .psm1 | object-pipeline | registered |  |
| sed | sed |  | .sed | stream-editor | registered |  |
| tcsh | tcsh |  | .tcsh .csh | imperative | registered |  |
| xonsh | xonsh |  | .xsh | imperative/python-like | registered |  |
| zsh | Zsh |  | .zsh | imperative | registered |  |

### stylesheet

| id | name | aliases | extensions | paradigm | status | preset |
|---|---|---|---|---|---|---|
| css | CSS |  | .css | declarative/cascade | registered |  |
| less | Less |  | .less | declarative/cascade | registered |  |
| postcss | PostCSS |  | .pcss | declarative/cascade | registered |  |
| sass | Sass (indented) |  | .sass | declarative/cascade | registered |  |
| scss | SCSS |  | .scss | declarative/cascade | registered |  |
| stylus | Stylus |  | .styl | declarative/cascade | registered |  |

### hardware

| id | name | aliases | extensions | paradigm | status | preset |
|---|---|---|---|---|---|---|
| amaranth | Amaranth HDL |  |  | python-embedded | registered |  |
| bluespec | Bluespec SystemVerilog |  | .bsv | rule-based | registered |  |
| chisel | Chisel |  |  | scala-embedded | registered |  |
| gdsii | GDSII |  | .gds | layout | registered |  |
| kicad | KiCad Schematic/PCB |  | .kicad_sch .kicad_pcb | eda | registered |  |
| lef | LEF |  | .lef | eda | registered |  |
| liberty | Liberty |  | .lib | eda/timing | registered |  |
| sdc | Synopsys Design Constraints | sdc | .sdc | eda/timing | registered |  |
| spice | SPICE |  | .cir .sp | analog-simulation | registered |  |
| spinalhdl | SpinalHDL |  |  | scala-embedded | registered |  |
| systemc | SystemC |  |  | c++-embedded | registered |  |
| systemverilog | SystemVerilog |  | .sv .svh | imperative/concurrent | registered |  |
| verilog | Verilog |  | .v .vh | imperative/concurrent | registered |  |
| vhdl | VHDL |  | .vhd .vhdl | imperative/concurrent | registered |  |

### proof

| id | name | aliases | extensions | paradigm | status | preset |
|---|---|---|---|---|---|---|
| acl2 | ACL2 |  | .lisp | theorem-proving/lisp | registered |  |
| agda | Agda |  | .agda | dependent-types | implemented | lang/agda |
| alloy | Alloy |  | .als | relational-model | registered |  |
| b-method | B Method |  | .mch .imp | refinement | registered |  |
| boogie | Boogie |  | .bpl | intermediate-verification | registered |  |
| coq | Coq / Rocq | rocq | .v | theorem-proving | implemented | lang/coq |
| dafny | Dafny |  | .dfy | verified-programming | implemented | lang/dafny |
| dedukti | Dedukti |  | .dk | lambda-pi | registered |  |
| event-b | Event-B |  | .bum .buc | refinement | registered |  |
| fstar | F* | f-star | .fst .fstar | verified-programming | implemented | lang/fstar |
| hol-light | HOL Light |  |  | theorem-proving | registered |  |
| idris | Idris | idris2 | .idr .idris | dependent-types | implemented | lang/idris2 |
| isabelle | Isabelle/HOL |  | .thy | theorem-proving | implemented | lang/isabelle |
| k-framework | K Framework |  | .k | semantics | registered |  |
| lambdapi | Lambdapi |  | .lp | lambda-pi | registered |  |
| lean | Lean | lean4 | .lean | theorem-proving | implemented | lang/lean4 |
| liquid-haskell | Liquid Haskell |  |  | refinement-types | registered |  |
| maude | Maude |  | .maude | rewriting-logic | registered |  |
| prism | PRISM |  | .pm .smg | probabilistic-model | registered |  |
| promela | Promela |  | .pml | model-checking | registered |  |
| pvs | PVS |  | .pvs | theorem-proving | registered |  |
| smv | SMV |  | .smv | model-checking | registered |  |
| spark | SPARK |  | .ads .adb | verified-programming | registered |  |
| tla | TLA+ | tla+ | .tla | temporal-logic | registered |  |
| twelf | Twelf |  | .elf | logical-framework | registered |  |
| viper | Viper |  | .vpr | intermediate-verification | registered |  |
| why3 | Why3 |  | .why .mlw | verified-programming | registered |  |
| z-notation | Z Notation |  | .zed | specification | registered |  |

### esoteric

| id | name | aliases | extensions | paradigm | status | preset |
|---|---|---|---|---|---|---|
| abe05 | 05AB1E | 05ab1e | .05ab1e | stack/golfing | registered |  |
| arnoldc | ArnoldC |  | .arnoldc | imperative | registered |  |
| befunge | Befunge |  | .bf .befunge | 2d-stack | registered |  |
| binary-lambda | Binary Lambda Calculus |  | .blc | lambda | registered |  |
| brainfuck | Brainfuck | bf | .bf .b | tape | registered |  |
| chef | Chef |  | .chef | stack | registered |  |
| chicken | Chicken |  | .chicken | stack | registered |  |
| cjam | CJam |  | .cjam | stack/golfing | registered |  |
| emojicode | Emojicode |  | .emojic | object-oriented | registered |  |
| false | FALSE |  | .f | stack | registered |  |
| golfscript | GolfScript |  | .gs | stack/golfing | registered |  |
| grass | Grass |  | .grass | lambda | registered |  |
| hq9 | HQ9+ | hq9+ | .hq9 | imperative | registered |  |
| husk | Husk |  | .husk | functional/golfing | registered |  |
| intercal | INTERCAL |  | .i | imperative | registered |  |
| jelly | Jelly |  | .jelly | tacit/golfing | registered |  |
| kipple | Kipple |  | .kip | stack | registered |  |
| lazy-k | Lazy K |  | .lazy | combinatory | registered |  |
| lolcode | LOLCODE |  | .lol | imperative | registered |  |
| malbolge | Malbolge |  | .mal | self-modifying | registered |  |
| ook | Ook! | ook! | .ook | tape | registered |  |
| piet | Piet |  | .piet .ppm | 2d-stack | registered |  |
| pyth | Pyth |  | .pyth | imperative/golfing | registered |  |
| rockstar | Rockstar |  | .rock | imperative | registered |  |
| shakespeare | Shakespeare Programming Language | shakespeare | .spl | imperative | registered |  |
| snusp | SNUSP |  | .snusp | 2d-tape | registered |  |
| trumpscript | TrumpScript |  | .tr | imperative | registered |  |
| underload | Underload |  | .ul | stack | registered |  |
| unlambda | Unlambda |  | .unl | combinatory | registered |  |
| vyxal | Vyxal |  | .vyxal | stack/golfing | registered |  |
| whitespace | Whitespace |  | .ws | stack | registered |  |

// Preset registry taxonomy: EVERY known language / markup / data / query /
// config / hardware / proof / esoteric format slop knows BY NAME, whether or
// not a translator preset exists for it yet.
//
// Honesty contract (.agents/PRD.md appendix A):
//   status "implemented" — a hand preset exists (preset: "lang/<id>").
//   status "spec"        — a spec-driven preset exists (presetFromSpec).
//   status "registered"  — known, named, categorized — and NOT translatable.
//                          assertImplemented() refuses T2-style and names
//                          exactly what building the preset would take.
//                          Registered entries never fake-translate: they are
//                          not in the preset registry, so translate() cannot
//                          reach them; the CLI checks here first so the
//                          refusal says why instead of "unknown language".
//
// Extensions are real-world claims, not ownership: several formats share an
// extension (.m, .pl, .h, .v, .fs, ...). extensionConflicts() reports every
// shared extension instead of silently picking a winner. The preset registry
// (src/preset.ts) separately decides which implemented preset an extension
// resolves to for --from inference.
import { Losses, Refusal } from "./loss";

export type TaxonomyCategory =
  | "language" | "markup" | "template" | "data" | "schema" | "query"
  | "config" | "build" | "shell" | "stylesheet" | "hardware" | "proof"
  | "esoteric" | "regex" | "grammar";

export type TaxonomyStatus = "implemented" | "spec" | "registered";

export type TaxonomyEntry = {
  /** slug, unique: "objective-c", "c-plus-plus" is NOT used (id "cpp") */
  id: string;
  name: string;
  aliases: string[];
  /** without dot, lower-case as commonly written; may be [] (no canonical ext) */
  extensions: string[];
  category: TaxonomyCategory;
  paradigm: string;
  status: TaxonomyStatus;
  /** preset id when status is implemented|spec, e.g. "lang/typescript" */
  preset?: string;
  /** registered only: what a real preset for this entry would need */
  needs?: string;
};

const NEEDS: Record<TaxonomyCategory, string> = {
  language:
    "a hand preset (src/langs/<id>.ts): lift parser for a named subset, " +
    "emit from IR, full 7-field semantics block, T1 bridges + T2 refusals " +
    "for native-only constructs, round-trip/cross tests, one import line " +
    "in src/langs/index.ts — or a presetFromSpec entry if it is C-like",
  markup:
    "a document-model decision first (markup does not fit the code IR " +
    "decl-for-decl): lift to a node tree decl set, emit back losslessly, " +
    "semantics block, tests; until then no translation is offered",
  template:
    "a template preset: split literal text from interpolations/control " +
    "tags, lift the embedded expressions to IR, emit both parts, " +
    "semantics block, tests",
  data:
    "a data preset: lift values to IR const/array/map decls with exact " +
    "number/string fidelity rules, emit back, semantics block, tests",
  schema:
    "a schema preset like GraphQL/Protobuf/Thrift in src/langs/misc.ts: " +
    "types -> IR struct/enum/alias, operations -> fn declarations, " +
    "bodies refused T2, semantics block, cross-schema tests",
  query:
    "a query preset: lift the query algebra (filter/project/join/aggregate) " +
    "to IR without inventing host-language control flow, emit back, " +
    "semantics block, tests",
  config:
    "a config preset: lift keys/values (and any embedded expressions) to " +
    "IR const/map decls preserving comments/order where the format has " +
    "them, emit back, semantics block, tests",
  build:
    "a build preset: lift targets/rules/dependencies to IR decls without " +
    "executing recipes, emit back, semantics block, tests",
  shell:
    "a shell preset: lift commands/pipelines/redirection as explicit IR " +
    "(never as plain function calls — quoting and word-splitting are the " +
    "semantics), emit back, semantics block, tests",
  stylesheet:
    "a stylesheet preset: lift selectors/declarations/cascade order to IR " +
    "decls, emit back preserving specificity order, semantics block, tests",
  hardware:
    "a hardware preset: lift modules/ports/processes with timing and " +
    "signal semantics explicit (the code IR has no clock), emit back, " +
    "semantics block, tests — sequential logic must refuse, not flatten",
  proof:
    "a proof preset: lift definitions/theorems and decide what a proof " +
    "term becomes in IR (it is not a function body); tactics/proof scripts " +
    "refuse T2 until that model exists, semantics block, tests",
  esoteric:
    "an esoteric preset: lift the machine model (tape/stack/grid) to IR " +
    "explicitly instead of pattern-matching idioms, emit back, semantics " +
    "block, tests",
  regex:
    "a regex preset: lift pattern+flags, gate flavor features " +
    "(lookaround/backrefs/atomic/unicode properties) T2 per engine, " +
    "semantics block, tests",
  grammar:
    "a grammar preset: lift rules to a shared expr AST " +
    "(seq/alt/opt/rep/term/ref), emit back, semantics block, tests",
};

type Raw = [
  id: string, name: string, category: TaxonomyCategory, paradigm: string,
  extensions: string[], aliases?: string[],
];
const reg = ([id, name, category, paradigm, extensions, aliases = []]: Raw,
    needs?: string): TaxonomyEntry =>
  ({ id, name, aliases, extensions, category, paradigm,
     status: "registered",
     needs: needs ? needs + " — plus the full 7-field semantics block, T1 bridges + T2 refusals, round-trip/cross tests, one import line in src/langs/index.ts"
                  : NEEDS[category] });
const impl = (r: Raw, preset: string): TaxonomyEntry =>
  ({ ...reg(r), status: "implemented", preset, needs: undefined });
const spec = (r: Raw, preset: string): TaxonomyEntry =>
  ({ ...reg(r), status: "spec", preset, needs: undefined });

export const TAXONOMY: TaxonomyEntry[] = [
  // ---- implemented / spec presets (must mirror src/langs + src/spec.ts) ----
  impl(["typescript", "TypeScript", "language", "multi-paradigm", ["ts", "tsx", "mts"], ["ts"]], "lang/typescript"),
  impl(["javascript", "JavaScript", "language", "multi-paradigm", ["js", "mjs", "jsx"], ["js", "ecmascript"]], "lang/javascript"),
  impl(["python", "Python", "language", "multi-paradigm", ["py"], ["py", "python3"]], "lang/python"),
  impl(["rust", "Rust", "language", "multi-paradigm/ownership", ["rs"], ["rs"]], "lang/rust"),
  impl(["go", "Go", "language", "imperative/concurrent", ["go"], ["golang"]], "lang/go"),
  impl(["java", "Java", "language", "object-oriented", ["java"]], "lang/java"),
  impl(["csharp", "C#", "language", "object-oriented", ["cs"], ["c-sharp"]], "lang/csharp"),
  impl(["php", "PHP", "language", "multi-paradigm/web", ["php"]], "lang/php"),
  impl(["ruby", "Ruby", "language", "object-oriented", ["rb"], ["rb"]], "lang/ruby"),
  impl(["haskell", "Haskell", "language", "functional/lazy", ["hs", "lhs"]], "lang/haskell"),
  impl(["elixir", "Elixir", "language", "functional/concurrent", ["ex", "exs"]], "lang/elixir"),
  impl(["lua", "Lua", "language", "imperative/embeddable", ["lua"]], "lang/lua"),
  impl(["sql", "SQL", "query", "declarative/relational", ["sql"], ["structured query language"]], "lang/sql"),
  impl(["c", "C", "language", "imperative/systems", ["c", "h"]], "lang/c"),
  impl(["cpp", "C++", "language", "multi-paradigm/systems", ["cpp", "cc", "cxx", "hpp", "hh"], ["c-plus-plus", "cplusplus"]], "lang/cpp"),
  impl(["zig", "Zig", "language", "imperative/systems", ["zig"]], "lang/zig"),
  impl(["dart", "Dart", "language", "object-oriented", ["dart"]], "lang/dart"),
  impl(["scala", "Scala", "language", "functional/object-oriented", ["scala", "sc"]], "lang/scala"),
  spec(["kotlin", "Kotlin", "language", "object-oriented/functional", ["kt", "kts"], ["kt"]], "lang/kotlin"),
  spec(["swift", "Swift", "language", "multi-paradigm", ["swift"]], "lang/swift"),
  impl(["r", "R", "language", "statistical/array", ["r"], ["r-lang"]], "lang/r"),
  impl(["perl", "Perl", "language", "multi-paradigm/scripting", ["pl", "pm"]], "lang/perl"),
  impl(["julia", "Julia", "language", "scientific/multiple-dispatch", ["jl"]], "lang/julia"),
  impl(["ocaml", "OCaml", "language", "functional/object-oriented", ["ml"]], "lang/ocaml"),
  impl(["matlab", "MATLAB", "language", "scientific/array", ["m"], ["octave", "gnu octave"]], "lang/matlab"),
  impl(["wolfram", "Wolfram Language", "language", "symbolic/functional", ["wl", "wls", "m"], ["wolfram", "mathematica"]], "lang/wolfram"),
  impl(["prolog", "Prolog", "language", "logic", ["pl", "pro", "prolog"], ["swi-prolog", "iso prolog"]], "lang/prolog"),
  impl(["smalltalk", "Smalltalk", "language", "object-oriented/message-passing", ["st"], ["smalltalk-80"]], "lang/smalltalk"),
  impl(["apl", "APL", "language", "array/tacit", ["apl"], ["dyalog apl"]], "lang/apl"),
  impl(["graphql", "GraphQL", "schema", "declarative/api-schema", ["graphql", "gql"]], "lang/graphql"),
  impl(["protobuf", "Protocol Buffers", "schema", "declarative/serialization", ["proto"], ["protobuf", "proto"]], "lang/protobuf"),
  impl(["thrift", "Apache Thrift", "schema", "declarative/serialization", ["thrift"], ["thrift"]], "lang/thrift"),

  impl(["arm64", "ARM64 Assembly", "hardware", "imperative/low-level", ["arm64", "aarch64"], ["aarch64"]], "lang/arm64"),
  impl(["riscv", "RISC-V Assembly", "hardware", "imperative/low-level", ["riscv"], ["risc-v"]], "lang/riscv"),
  impl(["x86-64", "x86-64 Assembly", "hardware", "imperative/low-level", ["asm", "x86"], ["x86_64", "x64"]], "lang/x86_64"),
  impl(["rescript", "ReScript", "language", "functional", ["res", "resi"]], "lang/rescript"),

  // ---- general-purpose / systems / scripting languages ----
  impl(["abap", "ABAP", "language", "imperative/business", ["abap"]], "lang/abap"),
  impl(["actionscript", "ActionScript", "language", "object-oriented", ["as"]], "lang/actionscript"),
  impl(["ada", "Ada", "language", "imperative/concurrent", ["adb", "ads"]], "lang/ada"),
  impl(["algol", "ALGOL", "language", "imperative", ["alg", "a68"]], "lang/algol"),
  impl(["angelscript", "AngelScript", "language", "imperative/embeddable", ["as"]], "lang/angelscript"),
  impl(["apex", "Apex", "language", "object-oriented/business", ["cls", "trigger"]], "lang/apex"),
  impl(["applescript", "AppleScript", "language", "scripting", ["applescript", "scpt"]], "lang/applescript"),
  impl(["assembly", "Assembly", "language", "imperative/low-level", ["asm", "s"], ["x86 assembly", "nasm"]], "lang/assembly"),
  impl(["ats", "ATS", "language", "functional/dependent-types", ["dats", "sats"]], "lang/ats"),
  impl(["austral", "Austral", "language", "imperative/capability", ["aui"]], "lang/austral"),
  impl(["ballerina", "Ballerina", "language", "imperative/network", ["bal"]], "lang/ballerina"),
  impl(["basic", "BASIC", "language", "imperative", ["bas"]], "lang/basic"),
  impl(["bend", "Bend", "language", "functional/parallel", ["bend"]], "lang/bend"),
  impl(["bqn", "BQN", "language", "array/tacit", ["bqn"]], "lang/bqn"),
  impl(["c3", "C3", "language", "imperative/systems", ["c3"]], "lang/c3"),
  impl(["carbon", "Carbon", "language", "imperative/systems", ["carbon"]], "lang/carbon"),
  impl(["carp", "Carp", "language", "functional/lisp", ["carp"]], "lang/carp"),
  impl(["ceylon", "Ceylon", "language", "object-oriented", ["ceylon"]], "lang/ceylon"),
  impl(["chapel", "Chapel", "language", "parallel", ["chpl"]], "lang/chapel"),
  impl(["clarion", "Clarion", "language", "imperative/business", ["clw"]], "lang/clarion"),
  impl(["clojure", "Clojure", "language", "functional/lisp", ["clj", "cljc"]], "lang/clojure"),
  impl(["clojurescript", "ClojureScript", "language", "functional/lisp", ["cljs"]], "lang/clojurescript"),
  impl(["cobol", "COBOL", "language", "imperative/business", ["cob", "cbl"]], "lang/cobol"),
  impl(["coffeescript", "CoffeeScript", "language", "multi-paradigm", ["coffee"]], "lang/coffeescript"),
  impl(["common-lisp", "Common Lisp", "language", "multi-paradigm/lisp", ["lisp", "cl"]], "lang/common-lisp"),
  impl(["cone", "Cone", "language", "imperative/systems", ["cone"]], "lang/cone"),
  impl(["crystal", "Crystal", "language", "object-oriented", ["cr"]], "lang/crystal"),
  impl(["cyclone", "Cyclone", "language", "imperative/safe-c", ["cyc"]], "lang/cyclone"),
  impl(["d", "D", "language", "multi-paradigm/systems", ["d"]], "lang/d"),
  impl(["dbase", "dBASE", "language", "imperative/database", ["prg", "dbf"]], "lang/dbase"),
  impl(["delphi", "Delphi / Object Pascal", "language", "object-oriented", ["pas", "dpr"], ["object pascal"]], "lang/delphi"),
  impl(["dylan", "Dylan", "language", "object-oriented/functional", ["dylan", "lid"]], "lang/dylan"),
  impl(["eiffel", "Eiffel", "language", "object-oriented/contracts", ["e"]], "lang/eiffel"),
  impl(["elm", "Elm", "language", "functional/web", ["elm"]], "lang/elm"),
  impl(["emacs-lisp", "Emacs Lisp", "language", "functional/lisp", ["el"], ["elisp"]], "lang/emacs-lisp"),
  impl(["erlang", "Erlang", "language", "functional/concurrent", ["erl", "hrl"]], "lang/erlang"),
  impl(["factor", "Factor", "language", "stack/concatenative", ["factor"]], "lang/factor"),
  impl(["flix", "Flix", "language", "functional/logic", ["flix"]], "lang/flix"),
  impl(["forth", "Forth", "language", "stack/concatenative", ["fs", "fth", "4th"]], "lang/forth"),
  impl(["fortran", "Fortran", "language", "imperative/scientific", ["f90", "f95", "f03", "f"]], "lang/fortran"),
  impl(["fsharp", "F#", "language", "functional/object-oriented", ["fs", "fsx"], ["f-sharp"]], "lang/fsharp"),
  impl(["futhark", "Futhark", "language", "functional/array", ["fut"]], "lang/futhark"),
  impl(["gdscript", "GDScript", "language", "object-oriented/game", ["gd"]], "lang/gdscript"),
  impl(["gleam", "Gleam", "language", "functional/concurrent", ["gleam"]], "lang/gleam"),
  impl(["gml", "GameMaker Language", "language", "imperative/game", ["gml"], ["gml"]], "lang/gml"),
  impl(["grain", "Grain", "language", "functional", ["gr"]], "lang/grain"),
  impl(["groovy", "Groovy", "language", "object-oriented/scripting", ["groovy", "gvy"]], "lang/groovy"),
  impl(["hack", "Hack", "language", "object-oriented/web", ["hack", "hh"]], "lang/hack"),
  impl(["harbour", "Harbour", "language", "imperative/business", ["prg", "hb"]], "lang/harbour"),
  impl(["hare", "Hare", "language", "imperative/systems", ["ha"]], "lang/hare"),
  impl(["haxe", "Haxe", "language", "object-oriented", ["hx"]], "lang/haxe"),
  impl(["holyc", "HolyC", "language", "imperative/systems", ["hc"]], "lang/holyc"),
  impl(["hy", "Hy", "language", "functional/lisp", ["hy"]], "lang/hy"),
  impl(["inko", "Inko", "language", "object-oriented/concurrent", ["inko"]], "lang/inko"),
  impl(["io", "Io", "language", "object-oriented/prototype", ["io"]], "lang/io"),
  impl(["j", "J", "language", "array/tacit", ["j", "ijt"], ["j-lang"]], "lang/j"),
  impl(["jakt", "Jakt", "language", "imperative/systems", ["jakt"]], "lang/jakt"),
  impl(["janet", "Janet", "language", "functional/lisp", ["janet"]], "lang/janet"),
  impl(["k", "K", "language", "array/tacit", ["k"], ["k-lang"]], "lang/k"),
  impl(["kap", "Kap", "language", "array", ["kap"]], "lang/kap"),
  impl(["koka", "Koka", "language", "functional/effects", ["kk"]], "lang/koka"),
  impl(["livecode", "LiveCode", "language", "scripting", ["livecode"]], "lang/livecode"),
  impl(["livescript", "LiveScript", "language", "functional", ["ls"]], "lang/livescript"),
  impl(["lobster", "Lobster", "language", "imperative/game", ["lobster"]], "lang/lobster"),
  impl(["logo", "Logo", "language", "functional/educational", ["lgo"]], "lang/logo"),
  impl(["llvm-ir", "LLVM IR", "language", "imperative/low-level", ["ll"]], "lang/llvm-ir"),
  impl(["mercury", "Mercury", "language", "logic/functional", ["m"]], "lang/mercury"),
  impl(["miranda", "Miranda", "language", "functional/lazy", ["m"]], "lang/miranda"),
  impl(["mlir", "MLIR", "language", "imperative/compiler-ir", ["mlir"]], "lang/mlir"),
  impl(["modula-2", "Modula-2", "language", "imperative/modular", ["mod", "def"]], "lang/modula-2"),
  impl(["modula-3", "Modula-3", "language", "imperative/modular", ["m3", "i3"]], "lang/modula-3"),
  impl(["mojo", "Mojo", "language", "imperative/scientific", ["mojo"]], "lang/mojo"),
  impl(["moonscript", "MoonScript", "language", "object-oriented/scripting", ["moon"]], "lang/moonscript"),
  impl(["mumps", "MUMPS / M", "language", "imperative/database", ["m", "cos"], ["mumps"]], "lang/mumps"),
  impl(["nemerle", "Nemerle", "language", "multi-paradigm", ["n"]], "lang/nemerle"),
  impl(["newspeak", "Newspeak", "language", "object-oriented", ["ns"]], "lang/newspeak"),
  impl(["nim", "Nim", "language", "imperative/systems", ["nim"]], "lang/nim"),
  impl(["oberon", "Oberon", "language", "imperative/modular", ["ob", "lim"]], "lang/oberon"),
  impl(["objective-c", "Objective-C", "language", "object-oriented", ["m", "mm", "h"], ["objc"]], "lang/objective-c"),
  impl(["objective-cpp", "Objective-C++", "language", "object-oriented", ["mm"]], "lang/objective-cpp"),
  impl(["odin", "Odin", "language", "imperative/systems", ["odin"]], "lang/odin"),
  impl(["onyx", "Onyx", "language", "imperative/systems", ["onyx"]], "lang/onyx"),
  impl(["pascal", "Pascal", "language", "imperative", ["pas", "pp"]], "lang/pascal"),
  impl(["pike", "Pike", "language", "object-oriented/scripting", ["pike", "pmod"]], "lang/pike"),
  impl(["pl-i", "PL/I", "language", "imperative/business", ["pli", "pl1"]], "lang/pl-i"),
  impl(["pony", "Pony", "language", "object-oriented/concurrent", ["pony"]], "lang/pony"),
  impl(["postscript", "PostScript", "language", "stack/page-description", ["ps", "eps"]], "lang/postscript"),
  impl(["purescript", "PureScript", "language", "functional", ["purs"]], "lang/purescript"),
  impl(["q", "q (kdb+)", "language", "array/query", ["q"], ["kdb-q"]], "lang/q"),
  impl(["racket", "Racket", "language", "functional/lisp", ["rkt"]], "lang/racket"),
  impl(["raku", "Raku", "language", "multi-paradigm", ["raku", "rakumod", "pl", "pm"], ["perl 6"]], "lang/raku"),
  impl(["reason", "Reason", "language", "functional/object-oriented", ["re", "rei"]], "lang/reason"),
  impl(["rebol", "REBOL", "language", "multi-paradigm", ["r", "reb"]], "lang/rebol"),
  impl(["red", "Red", "language", "multi-paradigm", ["red", "reds"]], "lang/red"),
  impl(["ring", "Ring", "language", "multi-paradigm", ["ring"]], "lang/ring"),
  impl(["roc", "Roc", "language", "functional", ["roc"]], "lang/roc"),
  impl(["rpg", "RPG", "language", "imperative/business", ["rpgle", "rpg"]], "lang/rpg"),
  impl(["scheme", "Scheme", "language", "functional/lisp", ["scm", "ss"]], "lang/scheme"),
  impl(["scratch", "Scratch", "language", "visual/block", ["sb3"]], "lang/scratch"),
  impl(["seed7", "Seed7", "language", "imperative/extensible", ["sd7", "s7i"]], "lang/seed7"),
  impl(["self", "Self", "language", "object-oriented/prototype", ["self"]], "lang/self"),
  impl(["shen", "Shen", "language", "functional/lisp", ["shen"]], "lang/shen"),
  impl(["simula", "Simula", "language", "object-oriented", ["sim"]], "lang/simula"),
  impl(["sml", "Standard ML", "language", "functional", ["sml"], ["standard ml"]], "lang/sml"),
  impl(["snobol", "SNOBOL", "language", "imperative/string", ["sno"]], "lang/snobol"),
  impl(["supercollider", "SuperCollider", "language", "object-oriented/audio", ["sc", "scd"]], "lang/supercollider"),
  impl(["tcl", "Tcl", "language", "scripting", ["tcl"]], "lang/tcl"),
  impl(["terra", "Terra", "language", "imperative/systems", ["t"]], "lang/terra"),
  impl(["uiua", "Uiua", "language", "array/tacit", ["ua"]], "lang/uiua"),
  impl(["unison", "Unison", "language", "functional", ["u"]], "lang/unison"),
  impl(["v", "V", "language", "imperative/systems", ["v", "vsh"]], "lang/v"),
  impl(["vala", "Vala", "language", "object-oriented", ["vala", "vapi"]], "lang/vala"),
  impl(["vale", "Vale", "language", "imperative/systems", ["vale"]], "lang/vale"),
  impl(["vba", "VBA", "language", "imperative/business", ["bas", "cls", "frm"]], "lang/vba"),
  impl(["verse", "Verse", "language", "functional/logic", ["verse"]], "lang/verse"),
  impl(["vimscript", "Vimscript", "language", "scripting/editor", ["vim"], ["viml"]], "lang/vimscript"),
  impl(["visual-basic", "Visual Basic", "language", "object-oriented", ["vb"], ["vb.net"]], "lang/vb"),
  impl(["webassembly-text", "WebAssembly Text", "language", "imperative/low-level", ["wat"], ["wat", "wasm"]], "lang/wat"),
  impl(["whiley", "Whiley", "language", "imperative/verified", ["whiley"]], "lang/whiley"),
  impl(["wren", "Wren", "language", "object-oriented/embeddable", ["wren"]], "lang/wren"),
  impl(["xojo", "Xojo", "language", "object-oriented", ["xojo_code"]], "lang/xojo"),
  impl(["xtend", "Xtend", "language", "object-oriented", ["xtend"]], "lang/xtend"),
  impl(["yorick", "Yorick", "language", "scientific/array", ["i"]], "lang/yorick"),

  // ---- scientific / symbolic / statistical (registered) ----
  impl(["ampl", "AMPL", "language", "declarative/optimization", ["mod", "dat"]], "lang/ampl"),
  impl(["axiom", "Axiom / FriCAS", "language", "symbolic", ["input", "spad"], ["fricas"]], "lang/axiom"),
  impl(["gams", "GAMS", "language", "declarative/optimization", ["gms"]], "lang/gams"),
  impl(["gap", "GAP", "language", "symbolic/algebra", ["g", "gap"]], "lang/gap"),
  impl(["gauss", "GAUSS", "language", "statistical/matrix", ["gss"]], "lang/gauss"),
  impl(["magma", "Magma", "language", "symbolic/algebra", ["m", "magma"]], "lang/magma"),
  impl(["maple", "Maple", "language", "symbolic", ["mpl", "mw"]], "lang/maple"),
  impl(["maxima", "Maxima", "language", "symbolic", ["mac", "max"]], "lang/maxima"),
  impl(["minizinc", "MiniZinc", "language", "declarative/constraint", ["mzn"]], "lang/minizinc"),
  impl(["opl", "OPL", "language", "declarative/optimization", ["mod"]], "lang/opl"),
  impl(["ox", "Ox", "language", "statistical/matrix", ["ox"]], "lang/ox"),
  impl(["pari-gp", "PARI/GP", "language", "symbolic/number-theory", ["gp"]], "lang/pari-gp"),
  impl(["sage", "SageMath", "language", "symbolic", ["sage"]], "lang/sage"),
  impl(["sas", "SAS", "language", "statistical", ["sas"]], "lang/sas"),
  impl(["scilab", "Scilab", "language", "scientific/array", ["sci", "sce"]], "lang/scilab"),
  impl(["singular", "Singular", "language", "symbolic/algebra", ["sing"]], "lang/singular"),
  impl(["spss", "SPSS Syntax", "language", "statistical", ["sps"]], "lang/spss"),
  impl(["stata", "Stata", "language", "statistical", ["do", "ado"]], "lang/stata"),

  // ---- GPU / shader (registered) ----
  impl(["cuda", "CUDA C++", "language", "imperative/gpu", ["cu", "cuh"], ["cuda"]], "lang/cuda"),
  impl(["glsl", "GLSL", "language", "imperative/shader", ["glsl", "vert", "frag"]], "lang/glsl"),
  impl(["hlsl", "HLSL", "language", "imperative/shader", ["hlsl"]], "lang/hlsl"),
  impl(["metal", "Metal Shading Language", "language", "imperative/shader", ["metal"]], "lang/metal"),
  impl(["opencl", "OpenCL C", "language", "imperative/gpu", ["cl"], ["opencl"]], "lang/opencl"),
  impl(["spir-v", "SPIR-V", "language", "imperative/low-level", ["spv"]], "lang/spir-v"),
  impl(["wgsl", "WGSL", "language", "imperative/shader", ["wgsl"]], "lang/wgsl"),

  // ---- smart contracts (registered) ----
  impl(["aiken", "Aiken", "language", "functional/smart-contract", ["ak"]], "lang/aiken"),
  impl(["cadence", "Cadence", "language", "object-oriented/smart-contract", ["cdc"]], "lang/cadence"),
  impl(["cairo", "Cairo", "language", "imperative/smart-contract", ["cairo"]], "lang/cairo"),
  impl(["clarity", "Clarity", "language", "functional/smart-contract", ["clar"]], "lang/clarity"),
  impl(["fe", "Fe", "language", "imperative/smart-contract", ["fe"]], "lang/fe"),
  impl(["func", "FunC", "language", "imperative/smart-contract", ["fc", "func"]], "lang/func"),
  impl(["huff", "Huff", "language", "imperative/smart-contract", ["huff"]], "lang/huff"),
  impl(["leo", "Leo", "language", "imperative/smart-contract", ["leo"]], "lang/leo"),
  impl(["michelson", "Michelson", "language", "stack/smart-contract", ["tz"]], "lang/michelson"),
  impl(["move", "Move", "language", "imperative/smart-contract", ["move"]], "lang/move"),
  impl(["noir", "Noir", "language", "imperative/smart-contract", ["nr"]], "lang/noir"),
  impl(["pact", "Pact", "language", "functional/smart-contract", ["pact"]], "lang/pact"),
  impl(["scilla", "Scilla", "language", "functional/smart-contract", ["scilla"]], "lang/scilla"),
  impl(["solidity", "Solidity", "language", "object-oriented/smart-contract", ["sol"]], "lang/solidity"),
  impl(["tact", "Tact", "language", "object-oriented/smart-contract", ["tact"]], "lang/tact"),
  impl(["vyper", "Vyper", "language", "imperative/smart-contract", ["vy"]], "lang/vyper"),
  impl(["yul", "Yul", "language", "imperative/smart-contract", ["yul"]], "lang/yul"),

  // ---- game / narrative / interactive fiction (registered) ----
  impl(["choicescript", "ChoiceScript", "language", "narrative", []], "lang/choicescript"),
  impl(["dialog", "Dialog", "language", "logic/interactive-fiction", ["dg"]], "lang/dialog"),
  impl(["inform", "Inform 7", "language", "declarative/interactive-fiction", ["inform", "ni", "i7x"], ["inform 7"]], "lang/inform"),
  impl(["ink", "Ink", "language", "narrative", ["ink"]], "lang/ink"),
  impl(["renpy", "Ren'Py", "language", "narrative", ["rpy"], ["renpy"]], "lang/renpy"),
  impl(["squirrel", "Squirrel", "language", "imperative/embeddable", ["nut"]], "lang/squirrel"),
  impl(["tads", "TADS", "language", "object-oriented/interactive-fiction", ["t"]], "lang/tads"),
  impl(["yarn", "Yarn Spinner", "language", "narrative", ["yarn"], ["yarn spinner"]], "lang/yarn"),
  impl(["zil", "ZIL", "language", "functional/interactive-fiction", ["zil"]], "lang/zil"),

  // ---- markup / document (registered) ----
  impl(["abc-notation", "ABC Notation", "markup", "music", ["abc"]], "lang/abc-notation"),
  impl(["asciidoc", "AsciiDoc", "markup", "document", ["adoc", "asciidoc"]], "lang/asciidoc"),
  impl(["bbcode", "BBCode", "markup", "document", []], "lang/bbcode"),
  impl(["creole", "Creole", "markup", "wiki", ["creole"]], "lang/creole"),
  impl(["dita", "DITA", "markup", "document", ["dita", "ditamap"]], "lang/dita"),
  impl(["docbook", "DocBook", "markup", "document", ["dbk", "xml"]], "lang/docbook"),
  impl(["graphviz-dot", "Graphviz DOT", "markup", "graph", ["gv", "dot"], ["dot"]], "lang/graphviz-dot"),
  impl(["html", "HTML", "markup", "document", ["html", "htm"]], "lang/html"),
  impl(["jupyter", "Jupyter Notebook", "markup", "notebook", ["ipynb"]], "lang/jupyter"),
  impl(["latex", "LaTeX", "markup", "document/typesetting", ["tex", "latex", "cls"]], "lang/latex"),
  impl(["lilypond", "LilyPond", "markup", "music", ["ly"]], "lang/lilypond"),
  impl(["markdown", "Markdown", "markup", "document", ["md", "markdown"], ["md"]], "lang/markdown"),
  impl(["mathml", "MathML", "markup", "math", ["mml"]], "lang/mathml"),
  impl(["mdx", "MDX", "markup", "document/component", ["mdx"]], "lang/mdx"),
  impl(["mermaid", "Mermaid", "markup", "diagram", ["mmd", "mermaid"]], "lang/mermaid"),
  impl(["musicxml", "MusicXML", "markup", "music", ["musicxml", "mxl"]], "lang/musicxml"),
  impl(["org", "Org Mode", "markup", "document", ["org"], ["org-mode"]], "lang/org"),
  impl(["plantuml", "PlantUML", "markup", "diagram", ["puml", "plantuml"]], "lang/plantuml"),
  impl(["pod", "POD", "markup", "document", ["pod"]], "lang/pod"),
  impl(["quarto", "Quarto", "markup", "document", ["qmd"]], "lang/quarto"),
  impl(["restructuredtext", "reStructuredText", "markup", "document", ["rst"], ["rst"]], "lang/rst"),
  impl(["rmarkdown", "R Markdown", "markup", "document", ["rmd"]], "lang/rmarkdown"),
  impl(["rtf", "Rich Text Format", "markup", "document", ["rtf"], ["rtf"]], "lang/rtf"),
  impl(["smil", "SMIL", "markup", "multimedia", ["smi", "smil"]], "lang/smil"),
  impl(["svg", "SVG", "markup", "vector-graphics", ["svg"]], "lang/svg"),
  impl(["tex", "TeX", "markup", "document/typesetting", ["tex"]], "lang/tex"),
  impl(["textile", "Textile", "markup", "document", ["textile"]], "lang/textile"),
  impl(["typst", "Typst", "markup", "document/typesetting", ["typ"]], "lang/typst"),
  impl(["wikitext", "Wikitext", "markup", "wiki", ["wiki", "mediawiki"], ["mediawiki"]], "lang/wikitext"),
  impl(["xhtml", "XHTML", "markup", "document", ["xhtml"]], "lang/xhtml"),
  impl(["xml", "XML", "markup", "document/data", ["xml"]], "lang/xml"),

  // ---- templates / component formats (src/langs/templates.ts) ----
  impl(["astro", "Astro", "template", "component", ["astro"]], "lang/astro"),
  impl(["blade", "Blade", "template", "web", []], "lang/blade"),
  // ---- templates / component formats (registered) ----
  impl(["ejs", "EJS", "template", "web", ["ejs"]], "lang/ejs"),
  impl(["erb", "ERB", "template", "web", ["erb"]], "lang/erb"),
  impl(["freemarker", "FreeMarker", "template", "web", ["ftl"]], "lang/freemarker"),
  impl(["haml", "Haml", "template", "web", ["haml"]], "lang/haml"),
  impl(["handlebars", "Handlebars", "template", "web", ["hbs", "handlebars"]], "lang/handlebars"),
  impl(["jinja", "Jinja", "template", "web", ["jinja", "jinja2", "j2"], ["jinja2"]], "lang/jinja"),
  impl(["liquid", "Liquid", "template", "web", ["liquid"]], "lang/liquid"),
  impl(["mustache", "Mustache", "template", "web", ["mustache"]], "lang/mustache"),
  impl(["nunjucks", "Nunjucks", "template", "web", ["njk"]], "lang/nunjucks"),
  impl(["pug", "Pug", "template", "web", ["pug", "jade"], ["jade"]], "lang/pug"),
  impl(["razor", "Razor", "template", "web", ["cshtml", "razor"]], "lang/razor"),
  impl(["slim", "Slim", "template", "web", ["slim"]], "lang/slim"),
  impl(["smarty", "Smarty", "template", "web", ["tpl"]], "lang/smarty"),
  impl(["svelte", "Svelte", "template", "component", ["svelte"]], "lang/svelte"),
  impl(["thymeleaf", "Thymeleaf", "template", "web", []], "lang/thymeleaf"),
  impl(["twig", "Twig", "template", "web", ["twig"]], "lang/twig"),
  impl(["velocity", "Velocity", "template", "web", ["vm", "vtl"]], "lang/velocity"),
  impl(["vue", "Vue SFC", "template", "component", ["vue"], ["vue sfc"]], "lang/vue"),
  impl(["xslt", "XSLT", "template", "xml-transform", ["xsl", "xslt"]], "lang/xslt"),

  // ---- data formats (registered) ----
  impl(["bson", "BSON", "data", "binary-document", ["bson"]], "lang/bson"),
  impl(["cbor", "CBOR", "data", "binary", ["cbor"]], "lang/cbor"),
  impl(["csv", "CSV", "data", "tabular", ["csv"]], "lang/csv"),
  impl(["edn", "EDN", "data", "lisp-data", ["edn"]], "lang/edn"),
  impl(["hjson", "HJSON", "data", "document", ["hjson"]], "lang/hjson"),
  impl(["ini", "INI", "data", "key-value", ["ini", "cfg"]], "lang/ini"),
  impl(["json", "JSON", "data", "document", ["json"]], "lang/json"),
  impl(["json5", "JSON5", "data", "document", ["json5"]], "lang/json5"),
  impl(["jsonc", "JSONC", "data", "document", ["jsonc"]], "lang/jsonc"),
  impl(["json-lines", "JSON Lines", "data", "streaming-document", ["jsonl", "ndjson"], ["ndjson"]], "lang/json-lines"),
  impl(["kdl", "KDL", "data", "document", ["kdl"]], "lang/kdl"),
  impl(["messagepack", "MessagePack", "data", "binary", ["msgpack"]], "lang/messagepack"),
  impl(["properties", "Java Properties", "data", "key-value", ["properties"]], "lang/properties"),
  impl(["ron", "RON", "data", "document", ["ron"]], "lang/ron"),
  impl(["toml", "TOML", "data", "key-value", ["toml"]], "lang/toml"),
  impl(["tsv", "TSV", "data", "tabular", ["tsv"]], "lang/tsv"),
  impl(["yaml", "YAML", "data", "document", ["yaml", "yml"], ["yml"]], "lang/yaml"),

  // ---- schemas / IDL (registered; GraphQL/Protobuf/Thrift above) ----
  impl(["asn1", "ASN.1", "schema", "declarative/serialization", ["asn"], ["asn.1"]], "lang/asn1"),
  impl(["avro", "Apache Avro", "schema", "declarative/serialization", ["avsc"], ["avro"]], "lang/avro"),
  impl(["capnproto", "Cap'n Proto", "schema", "declarative/serialization", ["capnp"], ["capnp"]], "lang/capnproto"),
  impl(["flatbuffers", "FlatBuffers", "schema", "declarative/serialization", ["fbs"]], "lang/flatbuffers"),
  impl(["json-schema", "JSON Schema", "schema", "declarative/validation", []], "lang/json-schema"),
  impl(["openapi", "OpenAPI", "schema", "declarative/api", [], ["swagger"]], "lang/openapi"),
  impl(["relaxng", "RELAX NG", "schema", "declarative/xml", ["rng", "rnc"]], "lang/relaxng"),
  impl(["xml-schema", "XML Schema", "schema", "declarative/xml", ["xsd"], ["xsd"]], "lang/xml-schema"),

  // ---- query languages (implemented in src/langs/query.ts; SQL above) ----
  impl(["cypher", "Cypher", "query", "graph", ["cypher", "cyp"]], "lang/cypher"),
  impl(["datalog", "Datalog", "query", "logic", ["dl"]], "lang/datalog"),
  impl(["flux", "Flux", "query", "time-series", ["flux"]], "lang/flux"),
  impl(["iso-gql", "GQL (ISO graph query)", "query", "graph", ["gql"], ["iso gql"]], "lang/iso-gql"),
  impl(["gremlin", "Gremlin", "query", "graph-traversal", ["gremlin"]], "lang/gremlin"),
  impl(["hiveql", "HiveQL", "query", "relational", ["hql"]], "lang/hiveql"),
  impl(["jmespath", "JMESPath", "query", "json-path", []], "lang/jmespath"),
  impl(["jq", "jq", "query", "json-filter", ["jq"]], "lang/jq"),
  impl(["jsonpath", "JSONPath", "query", "json-path", []], "lang/jsonpath"),
  impl(["kql", "Kusto Query Language", "query", "log-analytics", ["kql", "csl"], ["kql"]], "lang/kql"),
  impl(["logql", "LogQL", "query", "log", []], "lang/logql"),
  impl(["lucene", "Lucene Query Syntax", "query", "search", []], "lang/lucene"),
  impl(["pig-latin", "Pig Latin", "query", "dataflow", ["pig"]], "lang/pig-latin"),
  impl(["pl-pgsql", "PL/pgSQL", "query", "procedural-sql", ["sql"], ["plpgsql"]], "lang/pl-pgsql"),
  impl(["pl-sql", "PL/SQL", "query", "procedural-sql", ["sql", "pks", "pkb"], ["plsql"]], "lang/pl-sql"),
  impl(["promql", "PromQL", "query", "time-series", ["promql"]], "lang/promql"),
  impl(["soql", "SOQL", "query", "relational", ["soql"]], "lang/soql"),
  impl(["sparql", "SPARQL", "query", "rdf-graph", ["rq", "sparql"]], "lang/sparql"),
  impl(["t-sql", "Transact-SQL", "query", "procedural-sql", ["sql"], ["tsql"]], "lang/t-sql"),
  impl(["xpath", "XPath", "query", "xml-path", []], "lang/xpath"),
  impl(["xquery", "XQuery", "query", "xml", ["xq", "xquery"]], "lang/xquery"),
  // ---- query languages (registered; SQL above) ----
  impl(["mongodb-aggregation", "MongoDB Aggregation", "query", "document-pipeline", [], ["mongo", "mongodb", "mongo-agg", "mongodb aggregation"]], "lang/mongodb-aggregation"),
  impl(["elasticsearch-dsl", "Elasticsearch Query DSL", "query", "search-dsl", [], ["elastic", "elasticsearch", "es-dsl", "elasticsearch dsl"]], "lang/elasticsearch-dsl"),
  impl(["yq", "yq", "query", "yaml-filter", ["yq"]], "lang/yq"),

  // ---- config / policy (registered) ----
  impl(["ansible", "Ansible YAML", "config", "declarative/automation", []], "lang/ansible"),
  impl(["cedar", "Cedar", "config", "policy", ["cedar"]], "lang/cedar"),
  impl(["cue", "CUE", "config", "declarative/constraint", ["cue"]], "lang/cue"),
  impl(["dhall", "Dhall", "config", "functional", ["dhall"]], "lang/dhall"),
  impl(["dockerfile", "Dockerfile", "config", "container-build", ["dockerfile"]], "lang/dockerfile"),
  impl(["dotenv", "dotenv", "config", "key-value", ["env"]], "lang/dotenv"),
  impl(["editorconfig", "EditorConfig", "config", "key-value", ["editorconfig"]], "lang/editorconfig"),
  impl(["gitignore", "gitignore", "config", "path-patterns", ["gitignore"]], "lang/gitignore"),
  impl(["hcl", "HCL / Terraform", "config", "declarative/infrastructure", ["tf", "hcl"], ["terraform"]], "lang/hcl"),
  impl(["jsonnet", "Jsonnet", "config", "functional", ["jsonnet", "libsonnet"]], "lang/jsonnet"),
  impl(["nginx-config", "nginx Configuration", "config", "server", ["conf"]], "lang/nginx-config"),
  impl(["nickel", "Nickel", "config", "functional", ["ncl"]], "lang/nickel"),
  impl(["nix", "Nix", "config", "functional", ["nix"]], "lang/nix"),
  impl(["pkl", "Pkl", "config", "declarative", ["pkl"]], "lang/pkl"),
  impl(["puppet", "Puppet", "config", "declarative/automation", ["pp"]], "lang/puppet"),
  impl(["rego", "Rego", "config", "policy", ["rego"]], "lang/rego"),
  impl(["sentinel", "Sentinel", "config", "policy", ["sentinel"]], "lang/sentinel"),
  impl(["ssh-config", "SSH Config", "config", "key-value", []], "lang/ssh-config"),
  impl(["systemd-unit", "systemd Unit", "config", "service", ["service", "unit"]], "lang/systemd-unit"),

  // ---- build languages (registered) ----
  impl(["bazel", "Bazel BUILD", "build", "declarative", ["bazel", "bzl"]], "lang/bazel"),
  impl(["cmake", "CMake", "build", "imperative", ["cmake"]], "lang/cmake"),
  impl(["gradle", "Gradle", "build", "imperative/dsl", ["gradle"]], "lang/gradle"),
  impl(["just", "justfile", "build", "imperative/recipes", ["just"], ["justfile"]], "lang/just"),
  impl(["makefile", "Makefile", "build", "declarative/rules", ["mk"], ["make"]], "lang/makefile"),
  impl(["meson", "Meson", "build", "declarative", []], "lang/meson"),
  impl(["ninja", "Ninja", "build", "declarative/rules", ["ninja"]], "lang/ninja"),
  impl(["starlark", "Starlark", "build", "imperative/python-like", ["star", "bzl"]], "lang/starlark"),

  // ---- shell (registered) ----
  impl(["awk", "AWK", "shell", "pattern-action", ["awk"]], "lang/awk"),
  impl(["bash", "Bash", "shell", "imperative", ["sh", "bash"]], "lang/bash"),
  impl(["batch", "Batch / cmd.exe", "shell", "imperative", ["bat", "cmd"], ["cmd"]], "lang/batch"),
  impl(["elvish", "Elvish", "shell", "imperative/structured", ["elv"]], "lang/elvish"),
  impl(["expect", "Expect", "shell", "automation", ["exp"]], "lang/expect"),
  impl(["fish", "fish", "shell", "imperative", ["fish"]], "lang/fish"),
  impl(["ksh", "KornShell", "shell", "imperative", ["ksh"]], "lang/ksh"),
  impl(["nushell", "Nushell", "shell", "structured-pipeline", ["nu"]], "lang/nushell"),
  impl(["oil", "Oil / OSH", "shell", "imperative", ["osh", "oil"]], "lang/oil"),
  impl(["posix-shell", "POSIX Shell", "shell", "imperative", ["sh"], ["sh"]], "lang/posix-shell"),
  impl(["powershell", "PowerShell", "shell", "object-pipeline", ["ps1", "psm1"]], "lang/powershell"),
  impl(["sed", "sed", "shell", "stream-editor", ["sed"]], "lang/sed"),
  impl(["tcsh", "tcsh", "shell", "imperative", ["tcsh", "csh"]], "lang/tcsh"),
  impl(["xonsh", "xonsh", "shell", "imperative/python-like", ["xsh"]], "lang/xonsh"),
  impl(["zsh", "Zsh", "shell", "imperative", ["zsh"]], "lang/zsh"),

  // ---- stylesheet (registered) ----
  impl(["css", "CSS", "stylesheet", "declarative/cascade", ["css"]], "lang/css"),
  impl(["less", "Less", "stylesheet", "declarative/cascade", ["less"]], "lang/less"),
  impl(["postcss", "PostCSS", "stylesheet", "declarative/cascade", ["pcss"]], "lang/postcss"),
  impl(["sass", "Sass (indented)", "stylesheet", "declarative/cascade", ["sass"]], "lang/sass"),
  impl(["scss", "SCSS", "stylesheet", "declarative/cascade", ["scss"]], "lang/scss"),
  impl(["stylus", "Stylus", "stylesheet", "declarative/cascade", ["styl"]], "lang/stylus"),

  // ---- hardware description (registered) ----
  impl(["amaranth", "Amaranth HDL", "hardware", "python-embedded", ["amaranth"]], "lang/amaranth"),
  impl(["bluespec", "Bluespec SystemVerilog", "hardware", "rule-based", ["bsv"]], "lang/bluespec"),
  impl(["chisel", "Chisel", "hardware", "scala-embedded", []], "lang/chisel"),
  impl(["gdsii", "GDSII", "hardware", "layout", ["gds"]], "lang/gdsii"),
  impl(["kicad", "KiCad Schematic/PCB", "hardware", "eda", ["kicad_sch", "kicad_pcb"]], "lang/kicad"),
  impl(["lef", "LEF", "hardware", "eda", ["lef"]], "lang/lef"),
  impl(["liberty", "Liberty", "hardware", "eda/timing", ["lib"]], "lang/liberty"),
  impl(["sdc", "Synopsys Design Constraints", "hardware", "eda/timing", ["sdc"], ["sdc"]], "lang/sdc"),
  impl(["spice", "SPICE", "hardware", "analog-simulation", ["cir", "sp"]], "lang/spice"),
  impl(["spinalhdl", "SpinalHDL", "hardware", "scala-embedded", ["spinalhdl"]], "lang/spinalhdl"),
  impl(["systemc", "SystemC", "hardware", "c++-embedded", []], "lang/systemc"),
  impl(["systemverilog", "SystemVerilog", "hardware", "imperative/concurrent", ["sv", "svh"]], "lang/systemverilog"),
  impl(["verilog", "Verilog", "hardware", "imperative/concurrent", ["v", "sv"]], "lang/verilog"),
  impl(["vhdl", "VHDL", "hardware", "imperative/concurrent", ["vhd", "vhdl"]], "lang/vhdl"),

  // ---- proof / formal methods (registered) ----
  impl(["acl2", "ACL2", "proof", "theorem-proving/lisp", ["lisp"]], "lang/acl2"),
  impl(["agda", "Agda", "proof", "dependent-types", ["agda"]], "lang/agda"),
  impl(["alloy", "Alloy", "proof", "relational-model", ["als"]], "lang/alloy"),
  impl(["b-method", "B Method", "proof", "refinement", ["mch", "imp"]], "lang/b-method"),
  impl(["boogie", "Boogie", "proof", "intermediate-verification", ["bpl"]], "lang/boogie"),
  impl(["coq", "Coq / Rocq", "proof", "theorem-proving", ["v"], ["rocq"]], "lang/coq"),
  impl(["dafny", "Dafny", "proof", "verified-programming", ["dfy"]], "lang/dafny"),
  impl(["dedukti", "Dedukti", "proof", "lambda-pi", ["dk"]], "lang/dedukti"),
  impl(["event-b", "Event-B", "proof", "refinement", ["bum", "buc"]], "lang/event-b"),
  impl(["fstar", "F*", "proof", "verified-programming", ["fst", "fstar"], ["f-star"]], "lang/fstar"),
  impl(["frama-c", "Frama-C", "proof", "verified-programming", ["frama-c"], ["acsl"]], "lang/frama-c"),
  impl(["hol-light", "HOL Light", "proof", "theorem-proving", []], "lang/hol-light"),
  impl(["idris", "Idris", "proof", "dependent-types", ["idr", "idris"], ["idris2"]], "lang/idris2"),
  impl(["isabelle", "Isabelle/HOL", "proof", "theorem-proving", ["thy"]], "lang/isabelle"),
  impl(["k-framework", "K Framework", "proof", "semantics", ["k"]], "lang/k-framework"),
  impl(["lambdapi", "Lambdapi", "proof", "lambda-pi", ["lp"]], "lang/lambdapi"),
  impl(["lean", "Lean", "proof", "theorem-proving", ["lean"], ["lean4"]], "lang/lean4"),
  impl(["liquid-haskell", "Liquid Haskell", "proof", "refinement-types", []], "lang/liquid-haskell"),
  impl(["maude", "Maude", "proof", "rewriting-logic", ["maude"]], "lang/maude"),
  impl(["prism", "PRISM", "proof", "probabilistic-model", ["pm", "smg"]], "lang/prism"),
  impl(["promela", "Promela", "proof", "model-checking", ["pml"]], "lang/promela"),
  impl(["pvs", "PVS", "proof", "theorem-proving", ["pvs"]], "lang/pvs"),
  impl(["smtlib", "SMT-LIB", "proof", "smt-solver", ["smt2"], ["z3", "smt-lib"]], "lang/smtlib"),
  impl(["smv", "SMV", "proof", "model-checking", ["smv"]], "lang/smv"),
  impl(["spark", "SPARK", "proof", "verified-programming", ["spark", "ads", "adb"]], "lang/spark"),
  impl(["tla", "TLA+", "proof", "temporal-logic", ["tla"], ["tla+", "pluscal"]], "lang/tla"),
  impl(["twelf", "Twelf", "proof", "logical-framework", ["elf"]], "lang/twelf"),
  impl(["viper", "Viper", "proof", "intermediate-verification", ["vpr"]], "lang/viper"),
  impl(["why3", "Why3", "proof", "verified-programming", ["why", "mlw"]], "lang/why3"),
  impl(["z-notation", "Z Notation", "proof", "specification", ["zed"]], "lang/z-notation"),

  // ---- esoteric / golfing ----
  // Implemented in src/langs/esoteric.ts (machine-model subsets, T2 outside).
  // Registered remainder each names its specific blocker, not the generic one.
  impl(["abe05", "05AB1E", "esoteric", "stack/golfing", ["05ab1e"], ["05ab1e"]], "lang/abe05"),
  impl(["arnoldc", "ArnoldC", "esoteric", "imperative", ["arnoldc"]], "lang/arnoldc"),
  impl(["befunge", "Befunge", "esoteric", "2d-stack", ["bf", "befunge"]], "lang/befunge"),
  impl(["binary-lambda", "Binary Lambda Calculus", "esoteric", "lambda", ["blc"]], "lang/binary-lambda"),
  impl(["brainfuck", "Brainfuck", "esoteric", "tape", ["bf", "b"], ["bf"]], "lang/brainfuck"),
  impl(["chef", "Chef", "esoteric", "stack", ["chef"]], "lang/chef"),
  impl(["chicken", "Chicken", "esoteric", "stack", ["chicken"]], "lang/chicken"),
  impl(["cjam", "CJam", "esoteric", "stack/golfing", ["cjam"]], "lang/cjam"),
  impl(["emojicode", "Emojicode", "esoteric", "object-oriented", ["emojic"]], "lang/emojicode"),
  impl(["false", "FALSE", "esoteric", "stack", ["f"]], "lang/false"),
  impl(["golfscript", "GolfScript", "esoteric", "stack/golfing", ["gs"]], "lang/golfscript"),
  impl(["grass", "Grass", "esoteric", "lambda", ["grass"]], "lang/grass"),
  impl(["hq9", "HQ9+", "esoteric", "imperative", ["hq9"], ["hq9+"]], "lang/hq9"),
  impl(["husk", "Husk", "esoteric", "functional/golfing", ["husk"]], "lang/husk"),
  impl(["intercal", "INTERCAL", "esoteric", "imperative", ["i"]], "lang/intercal"),
  impl(["jelly", "Jelly", "esoteric", "tacit/golfing", ["jelly"]], "lang/jelly"),
  impl(["kipple", "Kipple", "esoteric", "stack", ["kip"]], "lang/kipple"),
  impl(["lazy-k", "Lazy K", "esoteric", "combinatory", ["lazy"]], "lang/lazy-k"),
  impl(["lolcode", "LOLCODE", "esoteric", "imperative", ["lol"]], "lang/lolcode"),
  impl(["ook", "Ook!", "esoteric", "tape", ["ook"], ["ook!"]], "lang/ook"),
  impl(["pyth", "Pyth", "esoteric", "imperative/golfing", ["pyth"]], "lang/pyth"),
  impl(["rockstar", "Rockstar", "esoteric", "imperative", ["rock"]], "lang/rockstar"),
  impl(["shakespeare", "Shakespeare Programming Language", "esoteric", "imperative", ["spl"], ["shakespeare"]], "lang/shakespeare"),
  impl(["snusp", "SNUSP", "esoteric", "2d-tape", ["snusp"]], "lang/snusp"),
  impl(["trumpscript", "TrumpScript", "esoteric", "imperative", ["tr"]], "lang/trumpscript"),
  impl(["underload", "Underload", "esoteric", "stack", ["ul"]], "lang/underload"),
  impl(["unlambda", "Unlambda", "esoteric", "combinatory", ["unl"]], "lang/unlambda"),
  impl(["vyxal", "Vyxal", "esoteric", "stack/golfing", ["vyxal"]], "lang/vyxal"),
  impl(["whitespace", "Whitespace", "esoteric", "stack", ["ws"]], "lang/whitespace"),
  // ---- markup/data/schema/diagram/regex/grammar (MEGACOOK track G) ----
  impl(["bibtex", "BibTeX", "markup", "bibliography", ["bib"]], "lang/bibtex"),
  impl(["d2", "D2", "markup", "diagram", ["d2"]], "lang/d2"),
  impl(["plist", "Property List", "data", "document", ["plist"]], "lang/plist"),
  impl(["icalendar", "iCalendar", "data", "calendar", ["ics"], ["ical"]], "lang/icalendar"),
  impl(["vcard", "vCard", "data", "contact", ["vcf"]], "lang/vcard"),
  impl(["geojson", "GeoJSON", "data", "geospatial", ["geojson"]], "lang/geojson"),
  impl(["kml", "KML", "markup", "geospatial", ["kml"]], "lang/kml"),
  impl(["gpx", "GPX", "markup", "geospatial", ["gpx"]], "lang/gpx"),
  impl(["asyncapi", "AsyncAPI", "schema", "declarative/api", []], "lang/asyncapi"),
  impl(["parquet-schema", "Parquet Schema", "schema", "declarative/serialization", []], "lang/parquet-schema"),
  impl(["regex-pcre", "PCRE Regex", "regex", "pattern/backtracking", [], ["pcre"]], "lang/regex-pcre"),
  impl(["regex-js", "JavaScript RegExp", "regex", "pattern/backtracking", [], ["js-regex", "ecmascript-regex"]], "lang/regex-js"),
  impl(["regex-python", "Python Regex", "regex", "pattern/backtracking", [], ["python-re"]], "lang/regex-python"),
  impl(["regex-rust", "Rust Regex", "regex", "pattern/linear-time", [], ["rust-regex"]], "lang/regex-rust"),
  impl(["regex-go", "Go Regexp", "regex", "pattern/linear-time", [], ["go-regexp"]], "lang/regex-go"),
  impl(["regex-re2", "RE2 Regex", "regex", "pattern/linear-time", [], ["re2"]], "lang/regex-re2"),
  impl(["ebnf", "EBNF", "grammar", "grammar/iso-14977", ["ebnf"]], "lang/ebnf"),
  impl(["peg", "PEG", "grammar", "grammar/parsing-expression", ["peg"]], "lang/peg"),
  impl(["antlr", "ANTLR", "grammar", "grammar/parser-generator", ["g4"]], "lang/antlr"),
  impl(["tree-sitter", "tree-sitter", "grammar", "grammar/incremental-parser", []], "lang/tree-sitter"),
  impl(["midi", "MIDI", "markup", "music/binary", ["mid", "midi"]], "lang/midi"),
  // ---- esoteric / golfing (registered) ----
  impl(["malbolge", "Malbolge", "esoteric", "self-modifying", ["mal"]], "lang/malbolge"),
  impl(["piet", "Piet", "esoteric", "2d-stack", ["piet", "ppm"]], "lang/piet"),
];

/** Normalize a query/key: case, spacing, -/_ and a leading dot never matter. */
const norm = (s: string) =>
  s.trim().toLowerCase().replace(/^\./, "").replace(/[\s_-]+/g, "");

const byKey = new Map<string, TaxonomyEntry>();
for (const e of TAXONOMY) {
  for (const k of [e.id, e.name, ...e.aliases]) {
    const n = norm(k);
    // First claim wins; tests assert no alias shadows another entry.
    if (!byKey.has(n)) byKey.set(n, e);
  }
}

/** Every entry claiming this extension (real-world conflicts included). */
export function findByExtension(ext: string): TaxonomyEntry[] {
  const n = ext.trim().toLowerCase().replace(/^\./, "");
  return TAXONOMY.filter((e) => e.extensions.includes(n));
}

/**
 * Resolve a name / id / alias, or an UNAMBIGUOUS extension.
 * Ambiguous extensions (.m, .pl, .h) return undefined here on purpose:
 * use findByExtension() / extensionConflicts() to see all claimants.
 */
export function lookupTaxonomy(query: string): TaxonomyEntry | undefined {
  const direct = byKey.get(norm(query));
  if (direct) return direct;
  const byExt = findByExtension(query);
  return byExt.length === 1 ? byExt[0] : undefined;
}

export function listTaxonomy(
  filter: { category?: TaxonomyCategory; status?: TaxonomyStatus } = {},
): TaxonomyEntry[] {
  return TAXONOMY.filter((e) =>
    (!filter.category || e.category === filter.category) &&
    (!filter.status || e.status === filter.status));
}

export function taxonomyStats(): {
  total: number; implemented: number; spec: number; registered: number;
  byCategory: Record<string, number>;
} {
  const byCategory: Record<string, number> = {};
  for (const e of TAXONOMY) byCategory[e.category] = (byCategory[e.category] ?? 0) + 1;
  return {
    total: TAXONOMY.length,
    implemented: TAXONOMY.filter((e) => e.status === "implemented").length,
    spec: TAXONOMY.filter((e) => e.status === "spec").length,
    registered: TAXONOMY.filter((e) => e.status === "registered").length,
    byCategory,
  };
}

/** Extensions claimed by >1 entry, ext -> entry ids (sorted, deterministic). */
export function extensionConflicts(): { extension: string; ids: string[] }[] {
  const claims = new Map<string, string[]>();
  for (const e of TAXONOMY)
    for (const ext of e.extensions)
      claims.set(ext, [...(claims.get(ext) ?? []), e.id]);
  return [...claims.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([extension, ids]) => ({ extension, ids: [...ids].sort() }))
    .sort((a, b) => a.extension.localeCompare(b.extension));
}

export const isImplemented = (e: TaxonomyEntry): boolean =>
  (e.status === "implemented" || e.status === "spec") && !!e.preset;

/**
 * The honest-refusal gate. Returns the entry when a preset exists;
 * otherwise throws a T2 Refusal (same shape translate() throws, report
 * schema slop.loss/1) naming what implementing it would need.
 * Unknown names throw a plain Error with near matches — unknown is not
 * the same as registered-but-unimplemented, and the messages say so.
 */
export function assertImplemented(query: string): TaxonomyEntry {
  const e = lookupTaxonomy(query);
  if (!e) {
    const q = norm(query);
    const near = TAXONOMY
      .filter((x) => norm(x.id).includes(q) || norm(x.name).includes(q) ||
        x.aliases.some((a) => norm(a).includes(q)))
      .slice(0, 8).map((x) => x.name);
    throw new Error(
      `unknown language "${query}" — not in the taxonomy (${TAXONOMY.length} entries, .agents/PRD.md appendix A)` +
      (near.length ? `; near matches: ${near.join(", ")}` : ""));
  }
  if (isImplemented(e)) return e;
  const losses = new Losses();
  losses.t2(
    `taxonomy/${e.id}`,
    `${e.name} is registered in the taxonomy (${e.category}, ${e.paradigm}) ` +
    `but has no translator preset yet — refusing instead of fake-translating. ` +
    `Needed: ${e.needs ?? NEEDS[e.category]}`,
  );
  throw new Refusal(losses.report(`taxonomy/${e.id}`, "preset", true));
}

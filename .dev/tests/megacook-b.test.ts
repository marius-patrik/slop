// MEGACOOK track B: 46 remaining mainstream languages (src/langs/megacook-b.ts).
// Per language: idiomatic sample round-trips (emit is idempotent), crosses to
// Python, and a native-only construct refuses T2 with a precise construct.
// Run: bun test tests/megacook-b.test.ts
import { describe, expect, test } from "bun:test";
import { listPresets, translate, tryTranslate } from "../../packages/kernel/src/index";

// [sample, pythonNeedle, refusalSample, refusalConstruct]
const SAMPLES: Record<string, [string, string, string, string]> = {
  haxe: [`class Main { static function add(a: Int, b: Int): Int { return a + b; } static function main() { trace(add(1, 2)); } }`, "def add", `class Main { static function main() { var f = macro x; } }`, "haxe/macro"],
  odin: [`package main\nimport "core:fmt"\nadd :: proc(a: int, b: int) -> int { return a + b }\nmain :: proc() { fmt.println(add(1, 2)) }`, "def add", `package main\nmain :: proc() { defer fmt.println(1) }`, "odin/defer"],
  hare: [`use fmt;\nfn add(a: i32, b: i32) i32 = { return a + b; };\nexport fn main() void = { fmt::println(add(1, 2))!; };`, "def add", `use fmt;\nexport fn main() void = { defer fmt::println(1)!; };`, "hare/defer"],
  carbon: [`fn Add(a: i32, b: i32) -> i32 { return a + b; }\nfn Main() -> i32 { Print("{0}", Add(1, 2)); return 0; }`, "def Add", `impl Add as Foo { }`, "carbon/impl"],
  chapel: [`proc add(a: int, b: int): int { return a + b; }\nproc main() { writeln(add(1, 2)); }`, "def add", `proc main() { forall i in 1..10 { writeln(i); } }`, "chapel/parallel-for"],
  pony: [`actor Main\n  new create(env: Env) =>\n    env.out.print("hi")\n  fun add(a: I64, b: I64): I64 =>\n    a + b\n`, "def add", `actor Main\n  new create(env: Env) =>\n    let x: iso String = "hi"\n`, "pony/capability"],
  mojo: [`def add(a: Int, b: Int) -> Int:\n    return a + b\n\ndef main():\n    print(add(1, 2))\n`, "def add", `struct Point:\n    var x: Int\n`, "mojo/struct"],
  starlark: [`def add(a, b):\n    return a + b\n\nprint(add(1, 2))\n`, "def add", `while True:\n    pass\n`, "starlark/while"],
  bazel: [`cc_binary(name = "app", srcs = ["main.cc"])\n`, "cc_binary", `cc_binary(name = "app", srcs = glob(["*.cc"]))\n`, "bazel/glob"],
  clojurescript: [`(ns app.core)\n(defn add [a b] (+ a b))\n(defn main [] (println (add 1 2)))\n`, "def add", `(ns app.core)\n(defn main [] (js/console.log "hi"))\n`, "clojurescript/js-interop"],
  roc: [`app [main] { pf: platform "x" }\nimport Stdout\n\nadd = |a, b| a + b\n\nmain = Stdout.line! (Num.toStr (add 1 2))\n`, "def add", `main = when x is\n    _ -> 1\n`, "roc/when"],
  unison: [`add : Nat -> Nat -> Nat\nadd a b = a + b\n\nmain : '{IO, Exception} ()\nmain = do\n  printLine (Nat.toText (add 1 2))\n`, "def add", `ability Store where\n  get : Nat\n`, "unison/ability"],
  futhark: [`let add (a: i32) (b: i32): i32 = a + b\nlet main = add 1 2\n`, "def add", `let main = loop s = 0 for i < 10 do s + i\n`, "futhark/loop"],
  dhall: [`let add = \\(a : Natural) -> \\(b : Natural) -> a + b\nin add 1 2\n`, "def add", `let x = merge { A = 1 } y\nin x\n`, "dhall/merge"],
  red: [`Red [Title: "x"]\nadd: func [a b] [return a + b]\nprint add 1 2\n`, "def add", `Red []\nparse "abc" [some "a"]\n`, "red/parse"],
  rebol: [`REBOL [Title: "x"]\nadd: func [a b] [a + b]\nprint add 1 2\n`, "def add", `REBOL []\nparse "abc" [some "a"]\n`, "rebol/parse"],
  io: [`add := method(a, b, a + b)\nwriteln(add(1, 2))\n`, "def add", `x := Object clone\n`, "io/clone"],
  self: [`(| add: a With: b = (a + b). main = ((add: 1 With: 2) printLine). |)`, "def addWith", `(| main = (x clone). |)`, "self/clone"],
  newspeak: [`class Main usingPlatform: platform = (\n) (\n  public add: a to: b = (^a + b)\n  public main = ((add: 1 to: 2) printString)\n)`, "def addTo", `class Main usingPlatform: platform = () ( private x = (1) )`, "newspeak/private"],
  oberon: [`MODULE Main;\nIMPORT Out;\nPROCEDURE Add(a, b: INTEGER): INTEGER;\nBEGIN RETURN a + b END Add;\nBEGIN Out.Int(Add(1, 2), 0) END Main.\n`, "def Add", `MODULE Main;\nBEGIN REPEAT x := 1 UNTIL TRUE END Main.\n`, "oberon/repeat"],
  "modula-2": [`MODULE Main;\nFROM InOut IMPORT WriteInt;\nPROCEDURE Add(a, b: INTEGER): INTEGER;\nBEGIN RETURN a + b END Add;\nBEGIN WriteInt(Add(1, 2), 0) END Main.\n`, "def Add", `MODULE Main;\nBEGIN CASE x OF 1: y := 1 END END Main.\n`, "modula-2/case"],
  "modula-3": [`MODULE Main;\nIMPORT IO;\nPROCEDURE Add(a, b: INTEGER): INTEGER = BEGIN RETURN a + b; END Add;\nBEGIN IO.PutInt(Add(1, 2)) END Main.\n`, "def Add", `MODULE Main;\nBEGIN TRY x := 1 EXCEPT END END Main.\n`, "modula-3/try"],
  dylan: [`define method add (a, b)\n  a + b\nend method;\n\ndefine function main ()\n  format-out("%d\\n", add(1, 2));\nend function;\n\nmain();\n`, "def add", `define macro foo () end macro;\n`, "dylan/macro"],
  eiffel: [`class MAIN\ncreate make\nfeature\n  add (a, b: INTEGER): INTEGER\n    do\n      Result := a + b\n    end\n  make\n    do\n      print (add (1, 2))\n    end\nend\n`, "def add", `class MAIN\ninherit ANY\ncreate make\nfeature\n  make do print (1) end\nend\n`, "eiffel/inherit"],
  simula: [`BEGIN\n  INTEGER PROCEDURE add(a, b); INTEGER a, b;\n  BEGIN add := a + b END;\n  OutInt(add(1, 2), 0);\nEND\n`, "def add", `BEGIN CLASS Foo; BEGIN END; END\n`, "simula/class"],
  algol: [`proc add = (int a, int b) int: a + b;\nprint((add(1, 2), newline))\n`, "def add", `union(int, real) x;\n`, "algol/union"],
  j: [`add =: 3 : 'x + y'\necho 1 add 2\n`, "def add", `add =: +\n`, "j/tacit"],
  k: [`add:{[a;b] a+b}\nshow add[1;2]\n`, "def add", "x:`sym\n", "k/symbol"],
  q: [`add:{[a;b] a+b}\nshow add[1;2]\n`, "def add", `select from t\n`, "q/qsql"],
  bqn: [`Add ← {𝕨+𝕩}\n•Show 1 Add 2\n`, "def Add", `F ← {𝕩>0 ? 1 ; 0}\n`, "bqn/guard"],
  uiua: [`Add ← +\n&p Add 1 2\n`, "def Add", `F ← ⊙+\n`, "uiua/modifier"],
  forth: [`: ADD ( a b -- c ) + ;\n1 2 ADD .\n`, "def add", `: X create 1 , ;\n`, "forth/create"],
  factor: [`USING: io math ;\nIN: main\n: add ( a b -- c ) + ;\n: main ( -- ) 1 2 add . ;\nMAIN: main\n`, "def add", `USING: kernel ;\nIN: main\n: f ( -- ) [ 1 ] dip ;\n`, "factor/combinator"],
  postscript: [`/plus { 3 dict begin /b exch def /a exch def a b add end } def\n1 2 plus ==\n`, "def plus", `100 100 moveto\n`, "postscript/graphics"],
  awk: [`function add(a, b) { return a + b; }\nBEGIN { print add(1, 2); }\n`, "def add", `BEGIN { print $1; }\n`, "awk/field"],
  tcl: [`proc add {a b} { return [expr {$a + $b}] }\nputs [add 1 2]\n`, "def add", `eval {puts hi}\n`, "tcl/eval"],
  sed: [`s/foo/bar/g\n1,5d\np\n`, "_sed", `h\n`, "sed/hold-space"],
  jq: [`def add(a; b): a + b;\n{name: .name, total: add(.a; .b)}\n`, "def add", `..\n`, "jq/recurse"],
  yq: [`.items[] | .name\n`, "iterate", `..\n`, "yq/recurse"],
  hcl: [`resource "aws_instance" "web" {\n  ami = "abc123"\n  replicas = 2\n}\n`, "resource__aws_instance__web", `resource "x" "y" {\n  count = 2\n}\n`, "hcl/meta-arg"],
  dockerfile: [`FROM node:20\nWORKDIR /app\nRUN npm ci\n`, "_dockerfile", `RUN --mount=type=cache npm ci\n`, "dockerfile/buildkit-mount"],
  makefile: [`CC = gcc\nall: build\nbuild: main.o\n\t$(CC) -o app main.o\n.PHONY: all\n`, "_target_build", `X := $(shell date)\nall:\n\techo hi\n`, "makefile/shell-fn"],
  cmake: [`cmake_minimum_required(VERSION 3.20)\nproject(app)\nadd_executable(app main.c)\nmessage(STATUS "done")\n`, "add_executable", `add_executable(app $<TARGET_FILE:x>)\n`, "cmake/genex"],
  cue: [`package main\n#Person: {\n  name: string\n  age: int\n}\nperson: {\n  name: "x"\n  age: 3\n}\n`, "class Person", `x: 1 & int\n`, "cue/unification"],
  jsonnet: [`local add(a, b) = a + b;\n{ result: add(1, 2) }\n`, "def add", `error "boom"\n`, "jsonnet/error"],
  pkl: [`function add(a: Int, b: Int): Int = a + b\nx = add(1, 2)\n`, "def add", `amends "base.pkl"\nx = 1\n`, "pkl/amends"],
};

const PY = `def add(a, b):\n    return a + b\n\nprint(add(1, 2))\n`;
// Python -> lang: code languages accept; data/config/no-IO languages refuse
// honestly (fn body / print has no form there) instead of fake-emitting.
const PY_REFUSES = new Set([
  "bazel", "sed", "dockerfile", "makefile", "hcl", "cue", // data/config: fn body
  "futhark", "dhall", "jsonnet", "jq", "yq", "pkl",       // no print/IO
]);

describe("megacook-b presets", () => {
  test("46 new presets registered", () => {
    const ids = new Set(listPresets().map((p) => p.id));
    for (const lang of Object.keys(SAMPLES))
      expect(ids.has(`lang/${lang}`), lang).toBe(true);
    expect(Object.keys(SAMPLES).length).toBe(46);
  });

  // Merge #31: these already had mainline presets (more-langs/formats/query)
  // which win registration; their behavior is covered by mainline tests.
  const MAINLINE = new Set(["carbon", "chapel", "mojo", "bazel", "jq",
    "dockerfile", "makefile", "cmake"]);
  for (const [lang, [sample, needle, refusal, construct]] of Object.entries(SAMPLES)) {
    if (MAINLINE.has(lang)) continue;
    test(`${lang}: round-trip emit is idempotent`, () => {
      const once = translate(sample, lang, lang).code;
      const twice = translate(once, lang, lang).code;
      expect(twice).toBe(once);
    });
    test(`${lang}: crosses to python`, () => {
      expect(translate(sample, lang, "python").code).toContain(needle);
    });
    test(`${lang}: native-only construct refuses T2 (${construct})`, () => {
      const r = tryTranslate(refusal, lang, "python");
      expect("refused" in r).toBe(true);
      if ("refused" in r)
        expect(r.report.entries.map((e) => e.construct)).toContain(construct);
    });
    test(`python -> ${lang}: ${PY_REFUSES.has(lang) ? "refuses honestly" : "emits"}`, () => {
      const r = tryTranslate(PY, "python", lang);
      if (PY_REFUSES.has(lang)) expect("refused" in r).toBe(true);
      else {
        expect("refused" in r).toBe(false);
        if (!("refused" in r)) expect(r.code.length).toBeGreaterThan(0);
      }
    });
  }

  test("control flow crosses: python if/while/for -> haxe/odin/tcl/awk", () => {
    const src = `def f(n):\n    total = 0\n    for i in range(0, n):\n        if i > 2:\n            total = total + i\n    while total < 100:\n        total = total + 1\n    return total\n`;
    for (const lang of ["haxe", "odin", "tcl", "awk", "chapel", "mojo"]) {
      const r = tryTranslate(src, "python", lang);
      expect("refused" in r, lang).toBe(false);
    }
  });

  test("array/stack explicit forms cross between each other", () => {
    const j = translate(SAMPLES.j![0], "j", "k").code;
    expect(j).toContain("add:{[x;y]");
    const forth = translate(SAMPLES.forth![0], "forth", "factor").code;
    expect(forth).toContain("add");
  });
});

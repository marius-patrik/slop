// MEGACOOK2 track lang-b: 29 languages (src/langs/megacook2-lang-b.ts).
// Per language: idiomatic sample -> Python, Python -> language, and a
// native-only construct refusing T2 with a precise construct.
// Run: bun test tests/megacook2-lang-b.test.ts
import { describe, expect, test } from "bun:test";
import { translate } from "../../packages/kernel/src/index";
import { MEGACOOK2_LANG_B } from "../../packages/kernel/src/langs/megacook2-lang-b";

// [sample, pythonNeedle, refusalSample, refusalConstruct]
const SAMPLES: Record<string, [string, string, string, string]> = {
  mercury: [`
:- module main.
:- interface.
:- import_module io.
:- pred main(io::di, io::uo) is det.
:- implementation.
:- import_module int.
:- pred add(int::in, int::in, int::out) is det.
add(A, B, C) :-
    C = A + B.
main(!IO) :-
    add(1, 2, R),
    io.write_int(R, !IO),
    io.nl(!IO).
`, "def add", `:- type color ---> red ; green.\n`, "mercury/type-decl"],
  miranda: [`add a b = a + b\n\nmain = show (add 1 2)\n`, "def add",
    `f xs = [x | x <- xs]\n`, "miranda/list-comp"],
  moonscript: [`add = (a, b) -> a + b\n\nprint add(1, 2)\n`, "def add",
    `class Foo\n  new: =>\n`, "moonscript/class"],
  mumps: [`add(a,b)\n quit a+b\nmain\n write $$add(1,2),!\n quit\n`.replace("$$add", "add"),
    "def add", `main\n set ^G(1)=2\n quit\n`, "mumps/global"],
  nemerle: [`class Program {\n  static add(a : int, b : int) : int {\n    a + b\n  }\n  static main() : void {\n    System.Console.WriteLine(add(1, 2));\n  }\n}\n`,
    "def add", `class Program { static main() : void { macro x; } }\n`, "nemerle/macro"],
  "objective-cpp": [`int add(int a, int b) { return a + b; }\nint main() { NSLog(@"%d", add(1, 2)); return 0; }\n`,
    "def add", `@interface Foo\n@end\n`, "objective-cpp/interface"],
  onyx: [`add :: (a: i32, b: i32) -> i32 {\n  return a + b;\n}\nmain :: () {\n  println(add(1, 2));\n}\n`,
    "def add", `main :: () {\n  defer println(1);\n}\n`, "onyx/defer"],
  pike: [`int add(int a, int b) { return a + b; }\nint main() { write("%d\\n", add(1, 2)); return 0; }\n`,
    "def add", `int main() { catch { write("x"); }; }\n`, "pike/catch"],
  "pl-i": [`ADD: PROC(A, B) RETURNS(FIXED BIN(31));\n  RETURN(A + B);\nEND ADD;\nMAIN: PROC OPTIONS(MAIN);\n  PUT SKIP LIST(ADD(1, 2));\nEND MAIN;\n`,
    "def ADD", `MAIN: PROC OPTIONS(MAIN);\n  ON ERROR BEGIN; END;\nEND MAIN;\n`, "pl-i/on-condition"],
  raku: [`sub add($a, $b) {\n  return $a + $b;\n}\nsay add(1, 2);\n`, "def add",
    `grammar G { token TOP { \\d+ } }\n`, "raku/grammar"],
  ring: [`func add(a, b)\n  return a + b\nend\nsee add(1, 2)\n`, "def add",
    `switch x\non 1\n  see 1\noff\n`, "ring/switch"],
  rpg: [`**FREE\ndcl-proc add;\n  dcl-pi *n int(10);\n    a int(10) value;\n    b int(10) value;\n  end-pi;\n  return a + b;\nend-proc;\ndsply add(1, 2);\n`,
    "def add", `**FREE\nmonitor;\n  dsply 1;\nendmon;\n`, "rpg/monitor"],
  scratch: [`define greet (name)\n  say (name)\nwhen green flag clicked\n  greet (hello)\n`,
    "def greet", `when space key pressed\n  say (hi)\n`, "scratch/event"],
  seed7: [`include "seed7_05.s7i";\nconst func integer: add (in integer: a, in integer: b) is func\n  result\n    var integer: result is 0;\n  begin\n    result := a + b;\n  end func;\nconst proc: main is func\n  begin\n    writeln(add(1, 2));\n  end func;\n`,
    "def add", `const type: color is new enum\n`, "seed7/type-decl"],
  shen: [`(define add\n  A B -> (+ A B))\n\n(output "~A~%" (add 1 2))\n`, "def add",
    `(datatype foo\n  X : number;\n  ________\n  X : foo;)\n`, "shen/datatype"],
  snobol: [`        DEFINE('ADD(A,B)')\n        ADD = A + B :(RETURN)\n        OUTPUT = ADD(1, 2)\nEND\n`,
    "def add", `        X = SPAN('abc')\nEND\n`, "snobol/pattern"],
  supercollider: [`~add = { |a, b|\n  ^a + b;\n};\n~add.(1, 2).postln;\n`, "def add",
    `SynthDef(\\sine, { Out.ar(0, SinOsc.ar) }).add;\n`, "supercollider/synth"],
  terra: [`terra add(a: int, b: int): int\n  return a + b\nend\nterra main()\n  C.printf("%d\\n", add(1, 2))\nend\n`,
    "def add", `terra main()\n  var q = quote 1 end\nend\n`, "terra/quote"],
  vala: [`int add(int a, int b) {\n  return a + b;\n}\nvoid main() {\n  stdout.printf("%d\\n", add(1, 2));\n}\n`,
    "def add", `class Foo {\n  public signal void changed();\n}\n`, "vala/signal"],
  vale: [`fn add(a i64, b i64) i64 {\n  return a + b;\n}\nfn main() {\n  println(add(1, 2));\n}\n`,
    "def add", `interface Foo {\n}\n`, "vale/interface"],
  vba: [`Function Add(a As Long, b As Long) As Long\n  Add = a + b\nEnd Function\nSub Main()\n  Debug.Print Add(1, 2)\nEnd Sub\n`,
    "def Add", `Sub Main()\n  On Error Resume Next\nEnd Sub\n`, "vba/on-error"],
  verse: [`add(a:int, b:int):int = a + b\n\nmain():void =\n    Print(add(1, 2))\n`,
    "def add", `f()<decides>:void =\n    Print("x")\n`, "verse/effect"],
  vimscript: [`function! Add(a, b) abort\n  return a:a + a:b\nendfunction\n\necho Add(1, 2)\n`,
    "def Add", `execute "echo 1"\n`, "vimscript/execute"],
  whiley: [`import std::io\nfunction add(int a, int b) -> int:\n    return a + b\n\nmethod main():\n    io::println(add(1, 2))\n`,
    "def add", `function f(int x) -> int\nrequires x > 0:\n    return x\n`, "whiley/contract"],
  wren: [`class Main {\n  static add(a, b) {\n    return a + b\n  }\n}\nSystem.print(Main.add(1, 2))\n`,
    "def add", `var f = Fiber.new { }\n`, "wren/fiber"],
  xojo: [`Function Add(a As Integer, b As Integer) As Integer\n  Return a + b\nEnd Function\nSub Main()\n  Print(Add(1, 2))\nEnd Sub\n`,
    "def Add", `Sub Main()\n  Try\n    Print(1)\n  Catch e As RuntimeException\n  End Try\nEnd Sub\n`, "xojo/try"],
  xtend: [`class Main {\n  def static int add(int a, int b) {\n    return a + b\n  }\n  def static void main() {\n    println(add(1, 2))\n  }\n}\n`,
    "def add", `class Main {\n  def dispatch void f(String s) {\n  }\n}\n`, "xtend/dispatch"],
  yorick: [`func add(a, b) {\n  return a + b;\n}\nwrite, add(1, 2);\n`, "def add",
    `window, 0;\nplg, [1, 2];\n`, "yorick/graphics"],
  assembly: [`    .text\n    .globl add\nadd:\n    movq %rdi, %rax\n    addq %rsi, %rax\n    ret\n`,
    "def add", `main:\n    syscall\n    ret\n`, "assembly/syscall"],
};

const PY = "def add(a, b):\n    return a + b\n\nprint(add(1, 2))\n";
const PY_PROC = "def greet(name):\n    print(name)\n\ngreet('hi')\n";
// languages where the generic PY sample honestly refuses on emit
const PY_REFUSES: Record<string, string> = {
  scratch: "scratch/no-return-value",
  assembly: "assembly/print",
};

describe("megacook2-lang-b", () => {
  test("all 29 ids registered in the batch map", () => {
    expect(Object.keys(MEGACOOK2_LANG_B).sort()).toEqual(Object.keys(SAMPLES).sort());
    expect(Object.keys(MEGACOOK2_LANG_B)).toHaveLength(29);
  });

  for (const [id, [sample, needle, refusal, construct]] of Object.entries(SAMPLES)) {
    const preset = MEGACOOK2_LANG_B[id]!;

    test(`${id}: sample -> python`, () => {
      const r = translate(sample, preset, "python");
      expect(r.code).toContain(needle);
      expect(r.report.refused).toBe(false);
    });

    test(`${id}: python -> ${id}`, () => {
      if (PY_REFUSES[id]) {
        let threw = "";
        try { translate(PY, "python", preset); } catch (e) {
          threw = JSON.stringify((e as { report?: unknown }).report ?? e);
        }
        expect(threw).toContain(PY_REFUSES[id]);
        const r = translate(id === "assembly" ? "def add(a, b):\n    return a + b\n" : PY_PROC, "python", preset);
        expect(r.code.toLowerCase()).toContain(id === "assembly" ? "add" : "greet");
      } else {
        const r = translate(PY, "python", preset);
        expect(r.code.toLowerCase()).toContain("add");
        expect(r.report.refused).toBe(false);
      }
    });

    test(`${id}: native construct refuses T2 (${construct})`, () => {
      let report = "";
      try {
        const r = translate(refusal, preset, "python");
        report = JSON.stringify(r.report);
      } catch (e) {
        report = JSON.stringify((e as { report?: unknown }).report ?? e);
      }
      expect(report).toContain(construct);
    });

    test(`${id}: semantics all seven declared`, () => {
      expect(Object.keys(preset.semantics).sort()).toEqual(
        ["async", "division", "intOverflow", "memory", "null", "string", "truthiness"]);
    });
  }

  test("typescript -> raku / wren crosses", () => {
    const ts = "function add(a: number, b: number): number {\n  return a + b;\n}\nconsole.log(add(1, 2));\n";
    expect(translate(ts, "typescript", MEGACOOK2_LANG_B["raku"]!).code).toContain("sub add");
    expect(translate(ts, "typescript", MEGACOOK2_LANG_B["wren"]!).code).toContain("static add");
  });

  test("scratch sb3 binary refuses", () => {
    let report = "";
    try { translate("PK\x03\x04binary", MEGACOOK2_LANG_B["scratch"]!, "python"); }
    catch (e) { report = JSON.stringify((e as { report?: unknown }).report ?? e); }
    expect(report).toContain("scratch/sb3-binary");
  });

  test("no claimed extension steals an owned one", () => {
    const claimed = Object.values(MEGACOOK2_LANG_B).flatMap((p) => p.extensions);
    for (const owned of ["m", "pl", "pm", "sc", "i", "asm"])
      expect(claimed).not.toContain(owned);
  });
});

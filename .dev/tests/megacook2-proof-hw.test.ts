// MEGACOOK-2 proof/hardware/esoteric remainder: 36 presets.
// Imports the track file directly (integrator wires index/taxonomy).
// Run: bun test tests/megacook2-proof-hw.test.ts
import { describe, expect, test } from "bun:test";
import { megacook2ProofHw } from "../../packages/kernel/src/langs/megacook2-proof-hw";
import { getPreset } from "../../packages/kernel/src/preset";
import type { LanguagePreset } from "../../packages/kernel/src/preset";

const byId = new Map(megacook2ProofHw.map((p) => [p.id.replace("lang/", ""), p]));
const t2s = (p: LanguagePreset, src: string) =>
  p.lift(src).losses.entries.filter((e) => e.tier === "T2").map((e) => e.construct);
const declNames = (p: LanguagePreset, src: string) =>
  p.lift(src).module.decls.map((d) => ("name" in d ? `${d.kind}:${d.name}` : d.kind));

// [id, subset sample (no T2), expected decls, emit marker,
//  native sample, expected T2 construct prefix]
const CASES: [string, string, string[], string, string, string][] = [
  ["acl2", `(defun add (a b) (+ a b))\n(defconst *answer* 42)`,
    ["fn:add", "const:answer"], "(defun add",
    `(defthm add-comm (equal (add a b) (add b a)))`, "acl2/defthm"],
  ["b-method", `MACHINE Counter\nVARIABLES count\nOPERATIONS\n  inc = BEGIN count := count + 1 END\nEND`,
    ["struct:Counter", "fn:inc"], "MACHINE Counter",
    `MACHINE C\nVARIABLES x\nINVARIANT x >= 0\nEND`, "b-method/invariant"],
  ["boogie", `function add(a: int, b: int): int { a + b }\nconst answer: int = 42;`,
    ["fn:add", "const:answer"], "function add",
    `procedure P(x: int) returns (y: int) requires x > 0; { y := x; }`, "boogie/requires"],
  ["dedukti", `def add : Int -> Int -> Int := a => b => a + b.\ndef answer : Int := 42.`,
    ["fn:add", "const:answer"], "def add",
    `theorem t : Int := 1.`, "dedukti/theorem"],
  ["event-b", `MACHINE Counter\nVARIABLES\n  count\nEVENTS\n  EVENT inc\n  THEN\n    count := count + 1\n  END\nEND`,
    ["struct:Counter", "fn:inc"], "EVENT inc",
    `MACHINE C\nVARIABLES\n  x\nINVARIANTS\n  x >= 0\nEND`, "event-b/invariant"],
  ["hol-light", `let add a b = a + b;;\nlet answer = 42;;`,
    ["fn:add", "const:answer"], "let add",
    "let thm = prove(`x = x`, REWRITE_TAC[]);;", "hol-light/theorem"],
  ["lambdapi", `def add : Int -> Int -> Int ≔ a => b => a + b;\ndef answer : Int ≔ 42;`,
    ["fn:add", "const:answer"], "def add",
    `theorem t : Int begin proof end;`, "lambdapi/theorem"],
  ["liquid-haskell", `add :: Int -> Int -> Int\nadd a b = a + b\nmain = putStrLn "hi"`,
    ["fn:add", "fn:_main"], "add :: Int",
    `{-@ type Pos = {v:Int | v > 0} @-}\nanswer = 42`, "liquid-haskell/refinement"],
  ["maude", `fmod SLOP is\n  sort Nat .\n  op add : Nat Nat -> Nat .\n  eq add(A, B) = A + B .\n  op answer : -> Nat .\n  eq answer = 42 .\nendfm`,
    ["alias:Nat", "fn:add", "const:answer"], "eq add",
    `fmod S is\n  rl [tick] : a => b .\nendfm`, "maude/rewrite-rule"],
  ["prism", `mdp\nconst int answer = 42;\nmodule Counter\n  x : [0..10] init 0;\nendmodule`,
    ["const:answer", "const:x"], "module Slop",
    `mdp\nmodule M\n  x : [0..10] init 0;\n  [inc] x < 10 -> (x' = x + 1);\nendmodule`,
    "prism/transition"],
  ["promela", `byte count = 0;\nproctype Counter() {\n  count = count + 1;\n  printf("hi\\n");\n}`,
    ["const:count", "fn:Counter"], "proctype Counter",
    `chan c = [1] of { byte };`, "promela/chan"],
  ["pvs", `slop: THEORY\nBEGIN\n  add(a: int, b: int): int = a + b;\n  answer: int = 42;\nEND slop`,
    ["fn:add", "const:answer"], "add(a: int",
    `s: THEORY\nBEGIN\n  lemma1: LEMMA 1 = 1;\nEND s`, "pvs/theorem"],
  ["smv", `MODULE main\nVAR\n  x : boolean;\n  count : 0..10;\nASSIGN\n  init(x) := FALSE;\n  init(count) := 0;`,
    ["const:x", "const:count"], "MODULE main",
    `MODULE main\nVAR\n  x : boolean;\nLTLSPEC G x;`, "smv/ltlspec"],
  ["twelf", `nat : type.\nanswer : int = 42.`,
    ["alias:nat", "const:answer"], "answer : int",
    `%mode +x -y.`, "twelf/mode"],
  ["viper", `method add(a: Int, b: Int) returns (res: Int)\n{\n  res := a + b\n}`,
    ["fn:add"], "method add",
    `method inc(x: Int) returns (res: Int)\n  requires x > 0\n{\n  res := x + 1\n}`,
    "viper/requires"],
  ["z-notation", `\\begin{schema}{Point}\nx : \\nat \\\\\ny : \\nat\n\\end{schema}\n\\begin{zed}\nanswer == 42\n\\end{zed}`,
    ["struct:Point", "const:answer"], "begin{schema}{Point}",
    `\\begin{schema}{P}\nx : \\nat\n\\where\nx > 0\n\\end{schema}`,
    "z-notation/schema-predicate"],
  ["gdsii", ``, [], "",
    `\x00\x06\x00\x02binary-layout`, "gdsii/binary-layout"],
  ["kicad", `(kicad_sch (version 20231120) (symbol (property "Reference" "R1") (property "Value" "10k")))`,
    ["struct:R1"], `(symbol (property "Reference" "R1")`,
    `(kicad_sch (wire (pts (xy 1 2) (xy 3 4))))`, "kicad/wire"],
  ["lef", `MACRO NAND2\n  CLASS CORE ;\n  PIN A\n    DIRECTION INPUT ;\n  END A\n  PIN Y\n    DIRECTION OUTPUT ;\n  END Y\nEND NAND2`,
    ["struct:NAND2"], "MACRO NAND2",
    `LAYER metal1\n  TYPE ROUTING ;\nEND metal1`, "lef/layer"],
  ["liberty", `library (slop) {\n  cell (NAND2) {\n    area : 2.5 ;\n    pin (A) { direction : input ; }\n  }\n}`,
    ["const:NAND2_area", "struct:NAND2"], "cell (NAND2)",
    `library (s) { cell (C) { pin (A) { direction : input ; timing () { } } } }`,
    "liberty/timing"],
  ["sdc", `create_clock -name clk -period 10 [get_ports clk]\nset_input_delay -clock clk 2 [get_ports din]`,
    ["fn:_main"], "create_clock",
    `foreach_in_collection p [all_inputs] { set_load 1 $p }`, "sdc/foreach_in_collection"],
  ["spice", `divider\nV1 vdd 0 5\nR1 vdd out 1k\nR2 out 0 1k\n.end`,
    ["const:V1", "const:R1", "const:R2"], "R1 vdd out 1000",
    `x\nR1 a b 1k\n.tran 1u 1m\n.end`, "spice/tran"],
  ["systemc", `SC_MODULE(Adder) {\n  sc_in<int> a;\n  sc_out<int> y;\n  void compute() { y = a + 1; }\n};`,
    ["class:Adder"], "SC_MODULE(Adder)",
    `SC_MODULE(M) {\n  void f() { }\n  SC_CTOR(M) { SC_METHOD(f); sensitive << a; }\n};`,
    "systemc/registration"],
  ["systemverilog", `module Adder(input logic a, output logic y);\n  assign y = a + 1;\n  function int inc(int x);\n    return x + 1;\n  endfunction\nendmodule`,
    ["class:Adder", "const:y"], "module Adder",
    `module M(input logic clk);\n  always_ff @(posedge clk) q <= d;\nendmodule`,
    "systemverilog/always_ff"],
  ["abe05", `12 30+,`, ["fn:_main"], "12 30+",
    `12 30+Q`, "abe05/builtin-Q"],
  ["chef", `Soup.\n\nIngredients.\n72 g flour\n10 g sugar\n\nMethod.\nPut flour into the mixing bowl. Add sugar to the mixing bowl. Pour contents of the mixing bowl into the baking dish.\n\nServes 1.`,
    ["fn:_main"], "Pour contents",
    `Soup.\n\nIngredients.\n72 g flour\n\nMethod.\nPut flour into the mixing bowl. Bake the flour until baked.\n\nServes 1.`,
    "chef/loop"],
  ["emojicode", `🏁 🍇\n  😀 🔤hi🔤❗️\n  🍦 x 5 ➕ 3❗️\n🍉`,
    ["fn:_main"], "😀 🔤hi🔤",
    `🐇 Foo 🍇 🍉`, "emojicode/class"],
  ["grass", ``, [], "", `WWw`, "grass/model"],
  ["husk", `+ 1 2`, ["fn:_main"], "+ 1 2",
    `ṁ f xs`, "husk/builtin-ṁ"],
  ["jelly", `1+2×3`, ["fn:_main"], "1+2×3",
    `1+2Ṅ`, "jelly/atom-Ṅ"],
  ["kipple", ``, [], "", `a<5`, "kipple/model"],
  ["pyth", `p + 1 2`, ["fn:_main"], "p + 1 2",
    `p Q`, "pyth/builtin-Q"],
  ["shakespeare", `Romeo, a young man.\nJuliet, a lady.\n\nAct I: Test.\nScene I: Test.\nRomeo: You are a beautiful flower. Open your heart.`,
    ["fn:_main"], "Open your heart",
    `Romeo, a man.\nJuliet, a lady.\nRomeo: Remember yourself.`,
    "shakespeare/sentence"],
  ["snusp", ``, [], "", `@+.@`, "snusp/model"],
  ["trumpscript", `x is 5 plus 3.\nsay x!\nAmerica is great.`,
    ["fn:_main"], "America is great.",
    `while x is 5, say x!\nAmerica is great.`, "trumpscript/sentence"],
  ["vyxal", `12 30+,`, ["fn:_main"], "12 30+",
    `12 30+λ`, "vyxal/builtin-λ"],
];

describe("megacook2 proof/hw/esoteric registry", () => {
  test("36 presets, unique ids, 7-field semantics, lookup by id", () => {
    expect(megacook2ProofHw.length).toBe(36);
    expect(new Set(megacook2ProofHw.map((p) => p.id)).size).toBe(36);
    for (const p of megacook2ProofHw) {
      expect(getPreset(p.id)).toBe(p);
      for (const k of ["intOverflow", "division", "truthiness", "null",
        "string", "async", "memory"] as const)
        expect(p.semantics[k]).toBeTruthy();
    }
  });
  test("does not steal owned extensions lisp/pm/sv", () => {
    for (const p of megacook2ProofHw)
      for (const e of p.extensions) expect(["lisp", "pm", "sv"]).not.toContain(e);
  });
});

for (const [id, sample, decls, marker, native, construct] of CASES) {
  describe(id, () => {
    const p = byId.get(id)!;
    test("subset lifts with no T2", () => {
      expect(p).toBeTruthy();
      expect(declNames(p, sample)).toEqual(decls);
      expect(t2s(p, sample)).toEqual([]);
    });
    test("emit contains marker, re-lift keeps decls", () => {
      const { module } = p.lift(sample);
      const out = p.emit(module);
      if (marker) expect(out.code).toContain(marker);
      if (decls.length && id !== "gdsii")
        expect(declNames(p, out.code).length).toBeGreaterThan(0);
    });
    test(`native construct refuses T2 ${construct}`, () => {
      expect(t2s(p, native)).toContain(construct);
    });
  });
}

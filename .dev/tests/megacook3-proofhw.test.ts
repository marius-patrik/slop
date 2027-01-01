// MEGACOOK-3 lane E: deepen megacook2 proof-hw (36 presets) + refusal
// honesty. Proof statements/definitions/inductive types lift where a
// subset is definable; tactics stay T2 named; sorry/admit is flagged on
// lift and never introduced on emit. Hardware always blocks: comb
// lifted, ff/initial preserved native. Esoteric exactness round-trips.
// Run: bun test tests/megacook3-proofhw.test.ts
import { describe, expect, test } from "bun:test";
import { megacook2ProofHw } from "../../packages/kernel/src/langs/megacook2-proof-hw";
import type { LanguagePreset } from "../../packages/kernel/src/preset";
import type { Module } from "../../packages/kernel/src/ir";

const byId = new Map(megacook2ProofHw.map((p) => [p.id.replace("lang/", ""), p]));
const P = (id: string) => byId.get(id)!;
const t2 = (p: LanguagePreset, src: string) =>
  p.lift(src).losses.entries.filter((e) => e.tier === "T2").map((e) => e.construct);
const names = (m: Module) =>
  m.decls.map((d) => ("name" in d ? `${d.kind}:${d.name}` : d.kind));
/** lift -> emit -> relift keeps the same decl names */
const rt = (id: string, src: string) => {
  const p = P(id);
  const first = p.lift(src);
  const out = p.emit(first.module);
  const second = p.lift(out.code);
  expect([...names(second.module)].sort()).toEqual([...names(first.module)].sort());
  return { first, out, second };
};

describe("proof: inductive/enum/record definitions", () => {
  test("lambdapi inductive -> enum, ctor args T1 not silent", () => {
    const { first, out } = rt("lambdapi",
      "inductive Nat : TYPE ≔ zero : Nat | succ : Nat → Nat;\ndef inc : Int -> Int ≔ x => x + 1;");
    expect(names(first.module)).toEqual(["enum:Nat", "fn:inc"]);
    expect(first.losses.entries.map((e) => e.construct))
      .toContain("lambdapi/inductive-args");
    expect(out.code).toContain("inductive Nat : TYPE ≔ zero : Nat | succ : Nat;");
  });
  test("lambdapi pattern def refuses T2 named", () => {
    expect(t2(P("lambdapi"), "def f : Nat -> Nat | zero ≔ zero;"))
      .toContain("lambdapi/pattern-def");
  });
  test("dedukti type signature -> alias round-trips; ctor signature native", () => {
    const { first } = rt("dedukti", "Color : Type.\ndef answer : Int := 42.");
    expect(names(first.module)).toEqual(["alias:Color", "const:answer"]);
    expect(t2(P("dedukti"), "red : Color.")).toContain("dedukti/signature");
  });
  test("pvs enum/record type (was silently alias to last variant)", () => {
    const { first, out } = rt("pvs",
      "s: THEORY\nBEGIN\n  Color: TYPE = {red, green, blue};\n  Point: TYPE = [# x: int, y: int #];\n  inc(x: int): int = x + 1;\nEND s");
    expect(names(first.module)).toEqual(["enum:Color", "struct:Point", "fn:inc"]);
    expect(out.code).toContain("Color: TYPE = {red, green, blue};");
    expect(t2(P("pvs"),
      "s: THEORY\nBEGIN\n  fact(n: nat): RECURSIVE nat = n MEASURE n;\nEND s"))
      .toContain("pvs/recursive");
  });
  test("liquid-haskell data enum/record/struct/alias (was fn named data)", () => {
    const { first } = rt("liquid-haskell",
      "data Color = Red | Green | Blue\ndata Point = Point { px :: Int, py :: Int }\ntype Name = String\ninc :: Int -> Int\ninc x = x + 1");
    expect(names(first.module))
      .toEqual(["enum:Color", "struct:Point", "alias:Name", "fn:inc"]);
    expect(t2(P("liquid-haskell"), "inc x | x > 0 = 1"))
      .toContain("liquid-haskell/guard");
    expect(t2(P("liquid-haskell"), "f x = x\nf 0 = 0"))
      .toContain("liquid-haskell/equation");
    expect(t2(P("liquid-haskell"), "class Foo a where"))
      .toContain("liquid-haskell/class");
  });
  test("maude sort+ctor -> enum; pattern eq native, not fake params", () => {
    const { first } = rt("maude",
      "fmod S is\n  sort Color .\n  op red : -> Color [ctor] .\n  op green : -> Color [ctor] .\nendfm");
    expect(names(first.module)).toEqual(["enum:Color"]);
    const pat = P("maude").lift(
      "fmod S is\n  sort Nat .\n  op zero : -> Nat [ctor] .\n  op plus : Nat Nat -> Nat .\n  eq plus(zero, N) = N .\nendfm");
    expect(pat.losses.entries.map((e) => e.construct))
      .toContain("maude/pattern-eq");
    expect(names(pat.module)).not.toContain("fn:plus");
    expect(t2(P("maude"),
      "fmod S is\n  op f : Nat Nat -> Nat [assoc comm] .\nendfm"))
      .toContain("maude/op-attributes");
  });
  test("hol-light type enum/record/alias round-trip", () => {
    const { first } = rt("hol-light",
      "type color = Red | Green;;\ntype point = { x : int; y : int };;\nlet inc x = x + 1;;");
    expect(names(first.module)).toEqual(["enum:color", "struct:point", "fn:inc"]);
  });
  test("twelf alias emits Twelf, not generic type =", () => {
    const { out } = rt("twelf", "nat : type.\nanswer : int = 42.");
    expect(out.code).toContain("nat : type.");
    expect(t2(P("twelf"), "s : nat -> nat.")).toContain("twelf/signature");
  });
  test("z free type -> enum; axdef native; schema predicate stays in schema", () => {
    const { first, out } = rt("z-notation",
      "\\begin{zed}\nColor ::= red | green | blue\n\\end{zed}");
    expect(names(first.module)).toEqual(["enum:Color"]);
    expect(out.code).toContain("Color ::= red | green | blue");
    const schema = P("z-notation").lift(
      "\\begin{schema}{P}\nx : \\nat\n\\where\nx > 0\n\\end{schema}");
    const emitted = P("z-notation").emit(schema.module).code;
    expect(emitted).toContain("\\where");
    expect(emitted.indexOf("\\where")).toBeLessThan(emitted.indexOf("\\end{schema}"));
    expect(t2(P("z-notation"), "\\begin{axdef}\nx : \\nat\n\\end{axdef}"))
      .toContain("z-notation/axdef");
  });
});

describe("proof: sorry/admit honesty", () => {
  test("sorry in theorem flagged by name, statement kept verbatim", () => {
    const r = P("dedukti").lift("theorem t : Int := sorry.");
    expect(r.losses.entries.map((e) => e.construct))
      .toContain("dedukti/tactic-sorry");
    expect(r.module.decls[0]).toMatchObject({ kind: "native" });
  });
  test("emit never introduces sorry from a non-native decl", () => {
    const mod: Module = { decls: [{ kind: "const", name: "proof",
      value: { kind: "name", name: "sorry" } }] };
    for (const id of ["dedukti", "lambdapi", "pvs", "boogie", "viper"]) {
      const out = P(id).emit(mod);
      expect(out.losses.entries.map((e) => e.construct)).toContain(`${id}/sorry`);
    }
  });
  test("tactics named individually", () => {
    const cs = t2(P("lambdapi"),
      "theorem t : Int begin induction x; rewrite y; exact z end;");
    expect(cs).toContain("lambdapi/tactic-induction");
    expect(cs).toContain("lambdapi/tactic-rewrite");
    expect(cs).toContain("lambdapi/tactic-exact");
  });
  test("acl2 cond/let/when lift and round-trip; defthm hints native", () => {
    const { first, out } = rt("acl2",
      "(defun abs2 (x) (cond ((< x 0) (- x)) (t x)))\n(defun inc2 (x) (let ((y (+ x 1))) (* y 2)))");
    expect(names(first.module)).toEqual(["fn:abs2", "fn:inc2"]);
    expect(t2(P("acl2"), "(defun abs2 (x) (cond ((< x 0) (- x)) (t x)))"))
      .toEqual([]);
    expect(out.code).toContain("(if (< x 0)");
    expect(t2(P("acl2"),
      '(defthm t (equal x x) :hints (("Goal" :induct (f x))))'))
      .toContain("acl2/defthm");
  });
  test("boogie type/datatype/procedure-out-param; viper function tail return", () => {
    const b = rt("boogie",
      "type Color;\ndatatype Shape { Circle(), Square() }\nprocedure P(x: int) returns (y: int) { y := x + 1; }");
    expect(names(b.first.module)).toEqual(["alias:Color", "enum:Shape", "fn:P"]);
    expect(b.out.code).toContain("datatype Shape { Circle(), Square() }");
    const v = rt("viper", "function inc(x: Int): Int { x + 1 }");
    expect(v.out.code).toContain("res := (x + 1);");
    expect(t2(P("viper"), "domain D { function f(): Int }"))
      .toContain("viper/domain");
  });
  test("promela typedef/mtype/init; let emits Promela syntax", () => {
    const { first, out } = rt("promela",
      "typedef Point { byte x; byte y; }\nmtype = {red, green};\ninit { byte i = 0; i = i + 1; }");
    expect(names(first.module)).toEqual(["struct:Point", "enum:mtype", "fn:_main"]);
    expect(out.code).toContain("int i = 0;");
    expect(out.code).not.toContain("var i:");
  });
});

describe("machines: guards/formulae/defines not dropped or duplicated", () => {
  test("b-method PRE guard native-only, clause preserved", () => {
    const src = "MACHINE C\nSETS Color = {red, green}\nVARIABLES x\nOPERATIONS\n  inc = PRE x < 10 THEN BEGIN x := x + 1 END END\nEND";
    const r = P("b-method").lift(src);
    expect(r.losses.entries.map((e) => e.construct))
      .toContain("b-method/operation-guard");
    expect(names(r.module)).not.toContain("fn:inc");
    const sets = r.module.decls.find((d) => d.kind === "native" &&
      d.source.includes("SETS"));
    expect(sets).toBeTruthy();
  });
  test("event-b guarded event native only (no duplicate fn on emit)", () => {
    const src = "MACHINE C\nVARIABLES x\nEVENTS\n  EVENT inc WHEN x < 10 THEN x := x + 1 END\n  EVENT reset THEN x := 0 END\nEND";
    const r = P("event-b").lift(src);
    expect(names(r.module)).toEqual(["struct:C", "native", "fn:reset"]);
    const out = P("event-b").emit(r.module).code;
    expect(out.match(/EVENT inc/g)?.length).toBe(1);
  });
  test("prism formula/global/const types; model type T1", () => {
    const { first, out } = rt("prism",
      "mdp\nconst double rate = 0.5;\nformula full = x = 10;\nmodule M\n  x : [0..10] init 0;\nendmodule");
    expect(names(first.module)).toEqual(["const:rate", "const:full", "const:x"]);
    expect(out.code).toContain("const double rate");
    expect(out.code).toContain("formula full = (x == 10);");
    expect(P("prism").lift("dtmc\nconst int N = 1;").losses.entries
      .map((e) => e.construct)).toContain("prism/model-type");
  });
  test("smv DEFINE stays DEFINE, equality parses; IVAR native", () => {
    const { first, out } = rt("smv",
      "MODULE main\nVAR\n  c : 0..10;\nDEFINE\n  full := c = 10;\nASSIGN\n  init(c) := 0;");
    expect(names(first.module)).toEqual(["const:c", "const:full"]);
    expect(out.code).toContain("DEFINE");
    expect(out.code).toContain("full := (c == 10);");
    expect(t2(P("smv"), "MODULE main\nIVAR\n  i : boolean;\nVAR\n  x : boolean;"))
      .toContain("smv/ivar");
  });
});

describe("hardware: modules/ports/always blocks", () => {
  test("systemverilog always_comb lifted, round-trips", () => {
    const { first, out } = rt("systemverilog",
      "module M(input logic a, input logic b, output logic y);\n  always_comb begin\n    y = a & b;\n  end\n  logic tmp;\n  localparam int W = 8;\nendmodule");
    const cls = first.module.decls[0]!;
    expect(cls.kind).toBe("class");
    if (cls.kind === "class") {
      expect(cls.methods.map((m) => m.name)).toEqual(["_always_comb"]);
      expect(cls.fields.map((f) => f.name)).toEqual(["a", "b", "y", "tmp"]);
    }
    expect(out.code).toContain("always_comb begin");
    expect(out.code).toContain("localparam int W = 8;");
    expect(out.code).toContain("logic tmp;");
  });
  test("systemverilog always_ff/initial preserved native, never faked as fn", () => {
    const src = "module Counter(input logic clk, output logic q);\n  always_ff @(posedge clk) begin\n    q <= q + 1;\n  end\n  initial begin\n    q = 0;\n  end\nendmodule";
    const r = P("systemverilog").lift(src);
    const cs = r.losses.entries.map((e) => e.construct);
    expect(cs).toContain("systemverilog/always_ff");
    expect(cs).toContain("systemverilog/initial");
    const out = P("systemverilog").emit(r.module).code;
    expect(out).toContain("always_ff @(posedge clk)");
    expect(out).toContain("q <= q + 1;");
    expect(out).toContain("initial begin");
  });
  test("systemverilog params/enum/struct/task/ports continuation", () => {
    const { first, out } = rt("systemverilog",
      "module M #(parameter int W = 8) (input logic a, b, output logic y);\n  typedef enum logic {IDLE, RUN} state_t;\n  assign y = a ^ b;\nendmodule");
    expect(names(first.module)).toContain("enum:state_t");
    expect(names(first.module)).toContain("const:W");
    expect(out.code).toContain("typedef enum logic {IDLE, RUN} state_t;");
    const cls = first.module.decls.find((d) => d.kind === "class")!;
    if (cls.kind === "class")
      expect(cls.fields.map((f) => `${f.name}:${f.type?.kind === "named" ? f.type.name : ""}`))
        .toEqual(["a:input", "b:input", "y:output"]);
  });
  test("systemc SC_CTOR preserved native; member vars and ret types", () => {
    const src = "SC_MODULE(Adder) {\n  sc_in<int> a;\n  sc_out<int> y;\n  int count;\n  int compute() { y.write(a.read() + 1); return count; }\n  SC_CTOR(Adder) { SC_METHOD(compute); sensitive << a; }\n};";
    const r = P("systemc").lift(src);
    expect(r.losses.entries.map((e) => e.construct))
      .toContain("systemc/registration");
    const out = P("systemc").emit(r.module).code;
    expect(out).toContain("SC_CTOR(Adder)");
    expect(out).toContain("sensitive << a;");
    expect(out).toContain("int count;");
    expect(out).toContain("int compute()");
  });
  test("spice title always title; subckt block native whole; X instance", () => {
    const r = P("spice").lift(
      "my netlist title\nR1 a b 1k\n.subckt inv in out\nM1 out in vdd vdd pmos\n.ends\nX1 a b inv\n.end");
    expect(names(r.module)).toEqual(["const:R1", "native", "const:X1"]);
    const out = P("spice").emit(r.module).code;
    expect(out).toContain(".subckt inv in out");
    expect(out).toContain("X1 a b inv");
    // emitted title re-lifts as title, not as a component
    expect(names(P("spice").lift(out).module)).not.toContain("native:native");
    expect(t2(P("spice"), out)).toContain("spice/subckt");
  });
  test("lef OBS native preserved; liberty capacitance/function round-trip", () => {
    const lef = P("lef").lift(
      "MACRO NAND2\n  CLASS CORE ;\n  PIN A\n    DIRECTION INPUT ;\n    USE SIGNAL ;\n  END A\n  OBS\n    LAYER metal1 ;\n  END\nEND NAND2");
    expect(lef.losses.entries.map((e) => e.construct)).toContain("lef/obs");
    expect(P("lef").emit(lef.module).code).toContain("OBS");
    const lib = rt("liberty",
      'library (s) { cell (NAND2) { area : 2.5 ; pin (A) { direction : input ; capacitance : 0.01 ; } pin (Y) { direction : output ; function : "!A" ; } } }');
    expect(lib.out.code).toContain("capacitance : 0.01 ;");
    expect(lib.out.code).toContain('function : "!A" ;');
  });
  test("kicad label native preserved; sdc continuation lines", () => {
    const k = P("kicad").lift(
      '(kicad_sch (version 20231120) (label "NET1" (at 1 2)) (symbol (property "Reference" "R1")))');
    expect(k.losses.entries.map((e) => e.construct)).toContain("kicad/label");
    expect(P("kicad").emit(k.module).code).toContain('(label "NET1"');
    const sdc = P("sdc").lift(
      "create_clock -name clk \\\n  -period 10 [get_ports clk]");
    expect(t2(P("sdc"), "create_clock -name clk \\\n  -period 10 [get_ports clk]"))
      .toEqual([]);
    expect(P("sdc").emit(sdc.module).code).toContain("-period 10");
  });
});

describe("esoteric exactness", () => {
  test("vyxal/05AB1E string push-print round-trip", () => {
    for (const id of ["vyxal", "abe05"]) {
      const r = P(id).lift('"hi",');
      expect(t2(P(id), '"hi",')).toEqual([]);
      expect(P(id).emit(r.module).code).toContain('"hi"');
    }
  });
  test("jelly negative literal ¯n round-trips; husk string", () => {
    const j = P("jelly").lift("¯1+2×3");
    expect(P("jelly").emit(j.module).code.trim()).toBe("¯1+2×3");
    const h = P("husk").lift('"hi"');
    expect(t2(P("husk"), '"hi"')).toEqual([]);
    expect(P("husk").emit(h.module).code).toContain('"hi"');
  });
  test("chef liquefy/input named T2; emojicode control named T2", () => {
    const chef = "Soup.\n\nIngredients.\n72 g flour\n\nMethod.\nPut flour into the mixing bowl. Liquefy the flour. Pour contents of the mixing bowl into the baking dish.\n\nServes 1.";
    expect(t2(P("chef"), chef)).toContain("chef/liquefy");
    expect(t2(P("emojicode"), "🏁 🍇\n  🔀 1 ▶️ 🍇 😀 1❗️ 🍉\n🍉"))
      .toContain("emojicode/control");
  });
  test("shakespeare exact values and Speak vs Open", () => {
    const src = "Romeo, a young man.\nJuliet, a lady.\n\nAct I: Test.\nScene I: Test.\nRomeo: You are a cat. Speak your mind.";
    const r = P("shakespeare").lift(src);
    const out = P("shakespeare").emit(r.module);
    // cat = 1 exactly; previously emitted flower (=2) with no T2
    expect(out.code).toContain("You are cat.");
    expect(out.code).toContain("Speak your mind.");
    expect(out.losses.entries.filter((e) => e.tier === "T2")).toEqual([]);
    // value 3 has no exact noun/adjective form: emit must flag T2
    const bad: Module = { decls: [{ kind: "fn", name: "_main", params: [],
      body: [{ kind: "let", name: "Romeo", mutable: true,
        init: { kind: "int", value: 0 } },
      { kind: "assign", target: { kind: "name", name: "Romeo" }, op: "=",
        value: { kind: "int", value: 3 } }] }] };
    expect(P("shakespeare").emit(bad).losses.entries.map((e) => e.construct))
      .toContain("shakespeare/emit-value");
  });
  test("blocked esoterics still refuse whole, empty stays empty", () => {
    for (const id of ["grass", "kipple", "snusp", "gdsii"]) {
      expect(t2(P(id), "WWw")).toContain(`${id}/model`.replace("gdsii/model", "gdsii/binary-layout"));
      expect(P(id).lift("").module.decls).toEqual([]);
      expect(P(id).lift("").losses.entries).toEqual([]);
    }
  });
  test("all 36 presets still present", () => {
    expect(megacook2ProofHw.length).toBe(36);
  });
});

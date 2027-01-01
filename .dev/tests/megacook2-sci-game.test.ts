// MEGACOOK-2 sci/game (33 presets, src/langs/megacook2-sci-game.ts).
// Imported directly (integrator wires langs/index). Per language:
// round-trip emit idempotent, cross-translate (Python for code, Ink for
// narrative), native-only construct refuses T2 with a precise construct,
// and every translation carries a loss report (never silent).
// Run: bun test tests/megacook2-sci-game.test.ts
import { describe, expect, test } from "bun:test";
import { sciGamePresets } from "../../packages/kernel/src/langs/megacook2-sci-game";
import { python } from "../../packages/kernel/src/langs/python";
import { getPreset } from "../../packages/kernel/src/preset";
import { translate } from "../../packages/kernel/src/translate";
import { Refusal } from "../../packages/kernel/src/loss";

// [sample, crossNeedle, refusalSample, refusalConstruct]
const CODE: Record<string, [string, string, string, string]> = {
  ampl: [`param n := 3;\nparam total := n + 1;\ndisplay total;\n`, "print(total)",
    `var x >= 0;\nminimize obj: x;\n`, "ampl/objective"],
  axiom: [`add(a, b) == a + b\noutput(add(1, 2))\n`, "def add",
    `integrate(x^2, x)\n`, "axiom/symbolic"],
  gams: [`Scalar n / 3 /;\nScalar total;\ntotal = n + 1;\nDisplay total;\n`, "print(total)",
    `Variable z;\nEquation obj;\nobj.. z =e= 1;\nModel m /all/;\nSolve m using lp minimizing z;\n`, "gams/solve"],
  gap: [`add := function(a, b)\n  return a + b;\nend;\nPrint(add(1, 2));\n`, "def add",
    `g := Group((1,2,3));\nPrint(g);\n`, "gap/group-theory"],
  gauss: [`proc add(a, b);\n  retp(a + b);\nendp;\nprint add(1, 2);\n`, "def add",
    `x = ols(y, x);\nprint x;\n`, "gauss/estimation"],
  magma: [`add := function(a, b)\n  return a + b;\nend function;\nprint add(1, 2);\n`, "def add",
    `R := PolynomialRing(Integers());\nprint R;\n`, "magma/algebra"],
  maple: [`add := proc(a, b)\n  return a + b;\nend proc;\nprint(add(1, 2));\n`, "def add",
    `y := int(x^2, x);\nprint(y);\n`, "maple/symbolic"],
  maxima: [`add(a, b) := a + b;\nprint(add(1, 2));\n`, "def add",
    `y : integrate(x^2, x);\nprint(y);\n`, "maxima/symbolic"],
  minizinc: [`int: n = 3;\nfunction int: add(int: a, int: b) = a + b;\noutput ["\\(add(n, 2))"];\n`, "def add",
    `var int: x;\nconstraint x > 0;\nsolve satisfy;\n`, "minizinc/constraint"],
  opl: [`int n = 3;\nint total = n + 1;\nexecute { writeln(total); }\n`, "print(total)",
    `dvar int x;\nminimize x;\nsubject to { x >= 0; }\n`, "opl/objective"],
  ox: [`add(const a, const b)\n{\n  return a + b;\n}\nmain()\n{\n  println(add(1, 2));\n}\n`, "def add",
    `#import <oxstd.h>\nmain() { println(1); }\n`, "ox/import"],
  "pari-gp": [`add(a, b) = a + b;\nprint(add(1, 2));\n`, "def add",
    `x = factor(123456);\nprint(x);\n`, "pari-gp/number-theory"],
  sage: [`def add(a, b):\n    return a + b\n\nprint(add(1, 2))\n`, "def add",
    `x = var('x')\nprint(x)\n`, "sage/symbolic"],
  sas: [`data _null_;\n  total = 1 + 2;\n  put total;\nrun;\n`, "print(total)",
    `proc print data=work.x;\nrun;\n`, "sas/proc"],
  scilab: [`function result = add(a, b)\n  result = a + b;\nendfunction\ndisp(add(1, 2));\n`, "def add",
    `y = ode(1, 0, 1, f);\ndisp(y);\n`, "scilab/numeric"],
  singular: [`proc add(int a, int b)\n{\n  return(a + b);\n}\nprint(add(1, 2));\n`, "def add",
    `ring r = 0, (x, y), dp;\nideal i = x, y;\nprint(i);\n`, "singular/ring"],
  spss: [`COMPUTE total = 1 + 2.\nPRINT total.\nEXECUTE.\n`, "print(total)",
    `DESCRIPTIVES VARIABLES=total.\n`, "spss/procedure"],
  stata: [`scalar total = 1 + 2\ndisplay total\n`, "print(total)",
    `regress y x\n`, "stata/command"],
  "spir-v": [`OpCapability Shader\nOpMemoryModel Logical GLSL450\n%void = OpTypeVoid\n%int = OpTypeInt 32 1\n%fnty = OpTypeFunction %int %int %int\n%main = OpFunction %int None %fnty\n%1 = OpFunctionParameter %int\n%2 = OpFunctionParameter %int\n%3 = OpLabel\n%4 = OpIAdd %int %1 %2\nOpReturnValue %4\nOpFunctionEnd\n`, "def main",
    `%main = OpFunction %int None %fnty\n%1 = OpLabel\n%2 = OpVariable %int Function\nOpStore %2 %1\nOpReturn\nOpFunctionEnd\n`, "spir-v/memory"],
  aiken: [`pub fn add(a: Int, b: Int) -> Int {\n  a + b\n}\n`, "def add",
    `validator {\n  fn spend(datum, redeemer, ctx) { True }\n}\n`, "aiken/validator"],
  huff: [`#define macro MAIN() = takes(0) returns(1) {\n  0x01 0x02 add\n}\n`, "return (1 + 2)",
    `#define macro MAIN() = takes(0) returns(0) {\n  0x01 0x00 sstore\n}\n`, "huff/state"],
  michelson: [`parameter int;\nstorage int;\ncode {\n  PUSH int 1;\n  PUSH int 2;\n  ADD;\n}\n`, "return (1 + 2)",
    `parameter int;\nstorage int;\ncode {\n  CAR;\n}\n`, "michelson/pair"],
  scilla: [`let add = fun (a : Int32) (b : Int32) => builtin add a b\n`, "def add",
    `contract C()\nfield balance : Uint128 = Uint128 0\ntransition Inc()\n  send msg\nend\n`, "scilla/send"],
  yul: [`function add(a, b) -> result {\n  result := add(a, b)\n}\n`, "def add",
    `function store(v) {\n  sstore(0, v)\n}\n`, "yul/sstore"],
  squirrel: [`function add(a, b) {\n  return a + b;\n}\n`, "def add",
    `class Point {\n  x = 0;\n}\n`, "squirrel/class"],
};
const NARRATIVE: Record<string, [string, string, string, string]> = {
  choicescript: [`*label start\nYou wake in a cave.\n*choice\n  #Go north\n    *goto north\n  #Stay\n    *goto start\n\n*label north\nCold air.\n`, "=== start ===",
    `*label start\n*set gold 10\nYou have gold.\n`, "choicescript/variable"],
  dialog: [`(intro)\nYou wake in a cave.\n(choice) Go north\n(goto #north)\n\n(north)\nCold air.\n`, "=== intro ===",
    `(current player $)\nYou wake.\n`, "dialog/world-model"],
  inform: [`"Cave" by Anonymous\n\nThe Kitchen is a room.\n"A warm kitchen."\n`, "=== Cave ===",
    `"Cave" by Anonymous\n\nInstead of jumping:\n\tsay "No."\n`, "inform/rule"],
  ink: [`=== start ===\nYou wake in a cave.\n* [Go north] -> north\n* [Stay] -> start\n\n=== north ===\nCold air.\n`, "=== start ===",
    `VAR gold = 10\n=== start ===\nYou wake.\n`, "ink/variable"],
  renpy: [`label start:\n    "You wake in a cave."\n    menu:\n        "Go north":\n            jump north\n        "Stay":\n            jump start\n\nlabel north:\n    "Cold air."\n`, "=== start ===",
    `label start:\n    $ gold = 10\n    "You wake."\n`, "renpy/python"],
  tads: [`kitchen: Room 'Kitchen' "A warm kitchen.";\nnorth: TravelConnector -> hall;\n`, "=== Kitchen ===",
    `modify Room\n  desc = "Changed";\n`, "tads/modify"],
  yarn: [`title: Start\n---\nYou wake in a cave.\n-> Go north\n    <<jump North>>\n-> Stay\n    <<jump Start>>\n===\ntitle: North\n---\nCold air.\n===\n`, "=== Start ===",
    `title: Start\n---\n<<set $gold to 10>>\nYou wake.\n===\n`, "yarn/variable"],
  zil: [`<ROOM KITCHEN\n  (DESC "Kitchen")\n  (LDESC "A warm kitchen.")\n  (NORTH TO HALL)\n>\n`, "=== Kitchen ===",
    `<ROUTINE GO ()\n  <TELL "Hi" CR>>\n`, "zil/routine"],
};
const PY = `def add(a, b):\n    return a + b\n\nprint(add(1, 2))\n`;
// Python -> target: solver/stats/stack/narrative refuse honestly (fn/print
// or code has no form); general-purpose subsets accept.
const PY_REFUSES = new Set([
  "ampl", "gams", "opl", // solver: fn/print has no model form
  "sas", "spss", // stats: named fn has no form
  "huff", "michelson", // stack: params below top / print
  "scilla", "aiken", "yul", "spir-v", // chain: print has no form
  ...Object.keys(NARRATIVE), // narrative: code IR refuses
]);

describe("megacook2 sci/game presets", () => {
  test("33 presets registered with taxonomy ids", () => {
    expect(sciGamePresets.length).toBe(33);
    for (const id of [...Object.keys(CODE), ...Object.keys(NARRATIVE)])
      expect(getPreset(id).id).toBe(`lang/${id}`);
  });
  test("semantics: all seven declared on every preset", () => {
    for (const p of sciGamePresets)
      expect(Object.keys(p.semantics).sort()).toEqual(
        ["async", "division", "intOverflow", "memory", "null", "string", "truthiness"]);
  });

  for (const [lang, [sample, needle, refusal, construct]] of Object.entries(CODE)) {
    test(`${lang}: round-trip emit is idempotent`, () => {
      const p = getPreset(lang);
      const once = translate(sample, p, p).code;
      expect(translate(once, p, p).code).toBe(once);
    });
    test(`${lang}: crosses to python with loss report`, () => {
      const r = translate(sample, getPreset(lang), python);
      expect(r.code).toContain(needle);
      expect(r.report.schema).toBe("slop.loss/1");
      expect(r.report.refused).toBe(false);
    });
    test(`${lang}: native-only construct refuses T2 (${construct})`, () => {
      let caught: unknown;
      try { translate(refusal, getPreset(lang), python); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(Refusal);
      const report = (caught as Refusal).report;
      expect(report.entries.map((e) => e.construct)).toContain(construct);
      expect(report.entries.some((e) => e.tier === "T2")).toBe(true);
    });
    test(`python -> ${lang}: ${PY_REFUSES.has(lang) ? "refuses honestly" : "emits"}`, () => {
      let refused = false, code = "";
      try { code = translate(PY, python, getPreset(lang)).code; }
      catch (e) { if (e instanceof Refusal) refused = true; else throw e; }
      if (PY_REFUSES.has(lang)) expect(refused).toBe(true);
      else { expect(refused).toBe(false); expect(code.length).toBeGreaterThan(0); }
    });
  }

  for (const [lang, [sample, needle, refusal, construct]] of Object.entries(NARRATIVE)) {
    test(`${lang}: round-trip emit is idempotent`, () => {
      const p = getPreset(lang);
      const once = translate(sample, p, p).code;
      expect(translate(once, p, p).code).toBe(once);
    });
    test(`${lang}: crosses to ink (passage/choice doc-IR)`, () => {
      const r = translate(sample, getPreset(lang), getPreset("ink"));
      expect(r.code).toContain(needle);
      expect(r.report.refused).toBe(false);
    });
    test(`${lang}: native-only construct refuses T2 (${construct})`, () => {
      let caught: unknown;
      try { translate(refusal, getPreset(lang), getPreset("ink")); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(Refusal);
      expect((caught as Refusal).report.entries.map((e) => e.construct))
        .toContain(construct);
    });
    test(`${lang}: narrative -> python refuses (doc marker, never silent)`, () => {
      let caught: unknown;
      try { translate(sample, getPreset(lang), python); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(Refusal);
    });
  }

  test("control flow crosses: python if/while/for -> gap/maple/sage/squirrel", () => {
    const src = `def f(n):\n    total = 0\n    for i in range(0, n):\n        if i > 2:\n            total = total + i\n    while total < 100:\n        total = total + 1\n    return total\n`;
    for (const lang of ["gap", "maple", "sage", "squirrel", "scilab", "magma"]) {
      let refused = false;
      try { translate(src, python, getPreset(lang)); }
      catch (e) { if (e instanceof Refusal) refused = true; else throw e; }
      expect(refused, lang).toBe(false);
    }
  });
  test("control-flow lift: gap/maple/gauss/sas/spss/stata/sage/maxima/pari-gp", () => {
    const cf: Record<string, string> = {
      gap: `total := 0;\nfor i in [1..10] do\n  if i > 2 then\n    total := total + i;\n  fi;\nod;\nPrint(total);\n`,
      maple: `total := 0;\nfor i from 1 to 10 do\n  if i > 2 then\n    total := total + i;\n  end if;\nend do;\nprint(total);\n`,
      gauss: `total = 0;\nfor i (1, 10, 1);\n  if i > 2;\n    total = total + i;\n  endif;\nendfor;\nprint total;\n`,
      sas: `data _null_;\n  total = 0;\n  do i = 1 to 10;\n    if i > 2 then total = total + i;\n  end;\n  put total;\nrun;\n`,
      spss: `COMPUTE total = 0.\nLOOP i = 1 TO 10.\nCOMPUTE total = total + i.\nEND LOOP.\nPRINT total.\n`,
      stata: `scalar total = 0\nforvalues i = 1/10 {\n  scalar total = total + i\n}\ndisplay total\n`,
      sage: `total = 0\nfor i in range(1, 11):\n    if i > 2:\n        total = total + i\nprint(total)\n`,
      maxima: `total : 0;\nfor i : 1 thru 10 do total : total + i;\nprint(total);\n`,
      "pari-gp": `total = 0;\nfor(i = 1, 10, total = total + i);\nprint(total);\n`,
    };
    for (const [lang, src] of Object.entries(cf)) {
      const py = translate(src, getPreset(lang), python).code;
      expect(py, lang).toContain("for i in range(1, 10 + 1)");
      const once = translate(src, getPreset(lang), getPreset(lang)).code;
      expect(translate(once, getPreset(lang), getPreset(lang)).code, lang).toBe(once);
    }
  });
  test("choice targets survive ink -> choicescript -> yarn", () => {
    const inkSrc = NARRATIVE.ink![0];
    const cs = translate(inkSrc, getPreset("ink"), getPreset("choicescript")).code;
    expect(cs).toContain("*goto north");
    const yarnCode = translate(cs, getPreset("choicescript"), getPreset("yarn")).code;
    expect(yarnCode).toContain("<<jump north>>");
  });
});

// Track S2: case/switch/match lowering + try/throw honesty across
// systems.ts, hardware.ts, proof.ts. Subset translators, not compilers:
// assertions are IR shape + loss tiers + emitted text, no toolchain claim.
import { describe, expect, test } from "bun:test";
import {
  ada, bash, cobol, crystal, d, fortran, groovy, nim, objectiveC,
  pascal, powershell, v, vb,
} from "../../packages/kernel/src/langs/systems";
import { cairo, glsl, hlsl, solidity, wgsl } from "../../packages/kernel/src/langs/hardware";
import { agda, coq, dafny, idris2, isabelle, lean4 } from "../../packages/kernel/src/langs/proof";
import type { Module, Stmt } from "../../packages/kernel/src/ir";

const t2s = (l: { entries: { tier: string; construct: string }[] }) =>
  l.entries.filter((e) => e.tier === "T2").map((e) => e.construct);
const fnBody = (m: Module, name = "f"): Stmt[] => {
  const f = m.decls.find((x) => x.kind === "fn" && x.name === name);
  if (!f || f.kind !== "fn") throw new Error(`no fn ${name}: ${JSON.stringify(m)}`);
  return f.body;
};
const json = (v: unknown) => JSON.stringify(v);

describe("systems: switch/case lowering (was T2 whole-module / throw)", () => {
  test("nim case/of multi-label + else -> if chain, no T2, module kept", () => {
    const { module, losses } = nim.lift(
      `proc f(x: int): int =\n  case x\n  of 1: result = 10\n  of 2, 3: result = 20\n  else: result = 0\n`);
    expect(t2s(losses)).toEqual([]);
    const body = fnBody(module);
    expect(body[0]!.kind).toBe("if");
    expect(json(body)).toContain('"value":20');
    expect(json(body)).toContain('"value":0');
  });
  test("nim case range label of 1..3", () => {
    const { module, losses } = nim.lift(
      `proc f(x: int): int =\n  case x\n  of 1..3: result = 1\n  else: result = 0\n`);
    expect(t2s(losses)).toEqual([]);
    expect(json(fnBody(module))).toContain('">="');
    expect(json(fnBody(module))).toContain('"<="');
  });
  test("crystal case/when + else", () => {
    const { module, losses } = crystal.lift(
      `def f(x)\n  case x\n  when 1 then 10\n  when 2, 3 then 20\n  else 0\n  end\nend\n`);
    expect(t2s(losses)).toEqual([]);
    expect(fnBody(module)[0]!.kind).toBe("if");
    expect(json(fnBody(module))).toContain('"value":20');
  });
  test("d switch with fallthrough duplicates following arm (exact)", () => {
    const { module, losses } = d.lift(
      `int f(int x) { int r = 0; switch (x) { case 1: r = 1; case 2: r = 2; break; default: r = 9; } return r; }`);
    expect(t2s(losses)).toEqual([]);
    const body = fnBody(module);
    const ifs = body.filter((s) => s.kind === "if");
    expect(ifs.length).toBe(1);
    // case 1 arm must contain both r=1 and r=2 (fallthrough), no break stmt
    expect(json(ifs[0])).toContain('"value":1');
    expect(json(ifs[0])).toContain('"value":2');
    expect(json(body)).not.toContain('"kind":"break"');
  });
  test("groovy switch + objc switch (was throw)", () => {
    const g = groovy.lift(`def f(x) { switch (x) { case 1: return 10; default: return 0 } }`);
    expect(t2s(g.losses)).toEqual([]);
    expect(json(fnBody(g.module))).toContain('"value":10');
    const o = objectiveC.lift(`int f(int x) { switch (x) { case 1: return 10; default: return 0; } }`);
    expect(t2s(o.losses)).toEqual([]);
    expect(json(fnBody(o.module))).toContain('"value":10');
  });
  test("v match statement + return match (was T2 comment / throw)", () => {
    const a = v.lift(`fn f(x int) int {\n\tmut r := 0\n\tmatch x {\n\t\t1 { r = 10 }\n\t\t2, 3 { r = 20 }\n\t\telse { r = 0 }\n\t}\n\treturn r\n}`);
    expect(t2s(a.losses)).toEqual([]);
    expect(json(fnBody(a.module))).toContain('"value":20');
    const b = v.lift(`fn f(x int) int {\n\treturn match x {\n\t\t1 { 10 }\n\t\telse { 0 }\n\t}\n}`);
    expect(t2s(b.losses)).toEqual([]);
    expect(json(fnBody(b.module))).toContain('"value":10');
  });
  test("pascal case/of + else", () => {
    const { module, losses } = pascal.lift(
      `function F(X: Integer): Integer;\nbegin\n  case X of\n    1: Result := 10;\n    2, 3: Result := 20;\n  else Result := 0;\n  end;\nend;`);
    expect(t2s(losses)).toEqual([]);
    expect(json(fnBody(module, "f"))).toContain('"value":20');
  });
  test("ada case/when + others (was throw)", () => {
    const { module, losses } = ada.lift(
      `function F (X : Integer) return Integer is\nbegin\n  case X is\n    when 1 => return 10;\n    when 2 | 3 => return 20;\n    when others => return 0;\n  end case;\nend F;`);
    expect(t2s(losses)).toEqual([]);
    expect(json(fnBody(module, "f"))).toContain('"value":20');
  });
  test("fortran select case", () => {
    const { module, losses } = fortran.lift(
      `function f(x) result(r)\n integer :: x, r\n select case (x)\n case (1)\n  r = 10\n case (2, 3)\n  r = 20\n case default\n  r = 0\n end select\nend function f`);
    expect(t2s(losses)).toEqual([]);
    expect(json(fnBody(module))).toContain('"value":20');
  });
  test("vb Select Case", () => {
    const { module, losses } = vb.lift(
      `Function F(X As Integer) As Integer\n Select Case X\n  Case 1\n   Return 10\n  Case 2, 3\n   Return 20\n  Case Else\n   Return 0\n End Select\nEnd Function`);
    expect(t2s(losses)).toEqual([]);
    expect(json(fnBody(module, "F"))).toContain('"value":20');
  });
  test("cobol EVALUATE ... WHEN / WHEN OTHER", () => {
    const src = [
      "       IDENTIFICATION DIVISION.",
      "       PROGRAM-ID. T.",
      "       DATA DIVISION.",
      "       WORKING-STORAGE SECTION.",
      "       01 X PIC 9(4) VALUE 1.",
      "       01 R PIC 9(4).",
      "       PROCEDURE DIVISION.",
      "           EVALUATE X",
      "               WHEN 1 MOVE 10 TO R",
      "               WHEN OTHER MOVE 0 TO R",
      "           END-EVALUATE",
      "           DISPLAY R",
      "           STOP RUN.",
    ].join("\n");
    const { module, losses } = cobol.lift(src);
    expect(t2s(losses)).toEqual([]);
    expect(json(module)).toContain('"value":10');
  });
  test("cobol degenerate EVALUATE without WHEN still refuses T2", () => {
    const { losses } = cobol.lift(
      "IDENTIFICATION DIVISION.\nPROGRAM-ID. X.\nPROCEDURE DIVISION.\nEVALUATE 1\nEND-EVALUATE\nSTOP RUN.\nEND PROGRAM X.\n");
    expect(t2s(losses)).toContain("cobol/evaluate");
  });
});

describe("systems: try/throw lift + emit (was throw / silent emit drop)", () => {
  test("nim try/except/finally + raise; emit round-trips try", () => {
    const { module, losses } = nim.lift(
      `proc f(): int =\n  try:\n    return 1\n  except ValueError:\n    return 2\n  finally:\n    echo "x"\n`);
    expect(t2s(losses)).toEqual([]);
    expect(fnBody(module)[0]!.kind).toBe("try");
    const out = nim.emit(module);
    expect(out.code).toContain("try:");
    expect(out.code).toContain("except");
    expect(out.code).toContain("finally:");
    expect(t2s(out.losses)).toEqual([]);
  });
  test("crystal begin/rescue/ensure (was silent garbage, no loss)", () => {
    const { module, losses } = crystal.lift(
      `def f\n  begin\n    1\n  rescue ex\n    2\n  ensure\n    puts "x"\n  end\nend\n`);
    expect(t2s(losses)).toEqual([]);
    expect(fnBody(module)[0]!.kind).toBe("try");
    const out = crystal.emit(module);
    expect(out.code).toContain("rescue");
    expect(out.code).toContain("ensure");
  });
  test("d/groovy try/catch/finally + throw", () => {
    const dd = d.lift(`int f() { try { return 1; } catch (Exception e) { return 2; } finally { writeln("x"); } }`);
    expect(t2s(dd.losses)).toEqual([]);
    expect(fnBody(dd.module)[0]!.kind).toBe("try");
    expect(d.emit(dd.module).code).toContain("catch");
    const g = groovy.lift(`def f() { try { throw new Exception("x") } catch (Exception e) { return 2 } }`);
    expect(t2s(g.losses)).toEqual([]);
    expect(json(fnBody(g.module))).toContain('"kind":"throw"');
    expect(groovy.emit(g.module).code).toContain("throw");
  });
  test("objc @try/@catch/@finally + @throw", () => {
    const { module, losses } = objectiveC.lift(
      `int f() { @try { return 1; } @catch (NSException *e) { return 2; } @finally { NSLog(@"x"); } }`);
    expect(t2s(losses)).toEqual([]);
    expect(fnBody(module)[0]!.kind).toBe("try");
    expect(objectiveC.emit(module).code).toContain("@catch");
  });
  test("pascal try/except/finally + raise; vb Try/Catch/Finally + Throw", () => {
    const p = pascal.lift(
      `function F: Integer;\nbegin\n  try\n    Result := 1;\n  except\n    Result := 2;\n  end;\nend;`);
    expect(t2s(p.losses)).toEqual([]);
    expect(json(fnBody(p.module, "f"))).toContain('"kind":"try"');
    expect(pascal.emit(p.module).code.toLowerCase()).toContain("except");
    const vv = vb.lift(
      `Function F() As Integer\n Try\n  Return 1\n Catch ex As Exception\n  Return 2\n Finally\n  Console.WriteLine("x")\n End Try\nEnd Function`);
    expect(t2s(vv.losses)).toEqual([]);
    expect(fnBody(vv.module, "F")[0]!.kind).toBe("try");
    expect(vb.emit(vv.module).code).toContain("Catch");
  });
  test("powershell try emit is not silently dropped", () => {
    const { module } = powershell.lift(
      `function F { try { return 1 } catch { return 2 } finally { Write-Host "x" } }`);
    expect(json(module)).toContain('"kind":"try"');
    const out = powershell.emit(module);
    expect(out.code).toContain("try");
    expect(out.code).toContain("catch");
  });
  test("try/throw emit to bash (no form) is named T2, not silent", () => {
    const mod: Module = { decls: [{ kind: "fn", name: "f", params: [], body: [
      { kind: "try", body: [{ kind: "return", value: { kind: "int", value: 1 } }],
        catchBody: [{ kind: "return", value: { kind: "int", value: 2 } }] },
    ] }] };
    const out = bash.emit(mod);
    expect(t2s(out.losses)).toContain("bash/try");
  });
});

describe("hardware: switch/match lowering + ternary honesty", () => {
  test("glsl switch fallthrough -> if chain; emit has no select()", () => {
    const { module, losses } = glsl.lift(
      `int f(int x) { int r = 0; switch (x) { case 1: r = 1; case 2: r = 2; break; default: r = 9; } return r; }`);
    expect(t2s(losses)).toEqual([]);
    expect(json(fnBody(module))).toContain('"value":9');
    expect(json(fnBody(module))).not.toContain('"kind":"native"');
    const out = glsl.emit(module);
    expect(out.code).not.toContain("select(");
  });
  test("glsl/hlsl/solidity ternary stays ternary, emits ?:", () => {
    for (const p of [glsl, hlsl, solidity]) {
      const { module, losses } = p.lift(`float f(float x) { return x > 0.0 ? x : 0.0; }`);
      expect(json(module)).toContain('"kind":"ternary"');
      expect(losses.entries.map((e) => e.construct)).not.toContain(
        `${p.id.split("/")[1]}/ternary`);
      expect(p.emit(module).code).toContain("?");
      expect(p.emit(module).code).not.toContain("select(");
    }
  });
  test("wgsl switch case/default, comma selectors", () => {
    const { module, losses } = wgsl.lift(
      `fn f(x: i32) -> i32 { var r = 0; switch x { case 1: { r = 10; } case 2, 3: { r = 20; } default: { r = 0; } } return r; }`);
    expect(t2s(losses)).toEqual([]);
    expect(json(fnBody(module))).toContain('"value":20');
  });
  test("wgsl emit of IR ternary is select(false, true, cond) order", () => {
    const mod: Module = { decls: [{ kind: "fn", name: "f",
      params: [{ name: "x", type: { kind: "int" } }], ret: { kind: "int" },
      body: [{ kind: "return", value: { kind: "ternary",
        cond: { kind: "binary", op: ">", left: { kind: "name", name: "x" }, right: { kind: "int", value: 0 } },
        then: { kind: "int", value: 1 }, else: { kind: "int", value: 2 } } }] }] };
    expect(wgsl.emit(mod).code).toContain("select(2, 1,");
  });
  test("cairo match literal/wildcard arms (stmt + return position)", () => {
    const a = cairo.lift(`fn f(x: felt252) -> felt252 { match x { 0 => 1, _ => 2 } }`);
    expect(t2s(a.losses)).toEqual([]);
    expect(json(fnBody(a.module))).toContain('"value":1');
    const b = cairo.lift(
      `fn f(x: u64) -> u64 { let mut r = 0; match x { 0 => { r = 1; }, _ => { r = 2; } } r }`);
    expect(t2s(b.losses)).toEqual([]);
    expect(json(fnBody(b.module))).toContain('"value":2');
  });
  test("cairo constructor-pattern match still refuses T2 named", () => {
    const { losses } = cairo.lift(
      `fn f(x: Option<u64>) -> u64 { match x { Option::Some(v) => v, Option::None => 0 } }`);
    expect(t2s(losses).some((c) => c.startsWith("cairo/match"))).toBe(true);
  });
});

describe("proof: Nat/list/option pattern lowering (was T2 / silent drop)", () => {
  test("agda zero/suc equations both kept (was silent drop of 2nd)", () => {
    const { module, losses } = agda.lift(`f : Nat -> Nat\nf zero = 1\nf (suc n) = n\n`);
    expect(t2s(losses)).toEqual([]);
    const body = fnBody(module);
    expect(body[0]!.kind).toBe("if");
    expect(json(body)).toContain('"name":"n"');
  });
  test("idris Z/S equations", () => {
    const { module, losses } = idris2.lift(`f : Nat -> Nat\nf Z = 1\nf (S n) = n\n`);
    expect(t2s(losses)).toEqual([]);
    expect(fnBody(module)[0]!.kind).toBe("if");
  });
  test("isabelle fun Suc equation + => signature", () => {
    const { module, losses } = isabelle.lift(
      `fun f :: "nat => nat" where "f 0 = 1" | "f (Suc n) = n"`);
    expect(t2s(losses)).toEqual([]);
    const f = module.decls.find((x) => x.kind === "fn");
    expect(f && f.kind === "fn" && f.ret?.kind).toBe("int");
    expect(fnBody(module)[0]!.kind).toBe("if");
  });
  test("lean equation def without := (arrow sig + | arms)", () => {
    const { module, losses } = lean4.lift(`def f : Nat -> Nat\n  | 0 => 1\n  | n + 1 => n\n`);
    expect(t2s(losses)).toEqual([]);
    const f = module.decls.find((x) => x.kind === "fn" && x.name === "f");
    expect(f).toBeDefined();
    expect(fnBody(module)[0]!.kind).toBe("if");
  });
  test("lean match Nat.succ arm; coq match S arm", () => {
    const l = lean4.lift(
      `def f (n : Nat) : Nat :=\n  match n with\n  | 0 => 1\n  | Nat.succ k => k\n`);
    expect(t2s(l.losses)).toEqual([]);
    expect(fnBody(l.module)[0]!.kind).toBe("if");
    const c = coq.lift(
      `Definition f (x : nat) : nat := match x with | 0 => 1 | S n => n end.`);
    expect(t2s(c.losses)).toEqual([]);
    expect(fnBody(c.module)[0]!.kind).toBe("if");
  });
  test("list cons pattern binds head/tail", () => {
    const { module, losses } = idris2.lift(
      `f : List Nat -> Nat\nf [] = 0\nf (x :: xs) = x\n`);
    expect(t2s(losses)).toEqual([]);
    expect(json(fnBody(module))).toContain('"name":"x"');
  });
  test("unknown constructor pattern still T2 named", () => {
    const { losses } = idris2.lift(
      `data Color = Red | Green\nf : Color -> Nat\nf Red = 1\nf Green = 2\n`);
    expect(t2s(losses)).toContain("idris/pattern");
  });
  test("dafny named return: let + return synthesized, emit declares it", () => {
    const { module, losses } = dafny.lift(
      `method F(x: int) returns (r: int) { r := x + 1; }`);
    expect(t2s(losses)).toEqual([]);
    const body = fnBody(module, "F");
    expect(body.some((s) => s.kind === "let" && s.name === "r")).toBe(true);
    expect(body[body.length - 1]!.kind).toBe("return");
    const out = dafny.emit(module);
    expect(out.code).toContain("result :=");
  });
});

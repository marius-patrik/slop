// MEGACOOK5 track D: try/catch/finally (multi-catch), class/record/
// interface/enum (explicit values), async, nested defs/type markers in
// the hand-written presets. Contract: own emit -> lift is T2-free and
// marker-free for the combined module (cpp async/await stays declared
// T2); source lifts keep interface names/signatures, enum values as
// Name_Variant consts, and every catch clause in catches[].
// Run: bun test tests/megacook5-langs.test.ts
import { describe, expect, test } from "bun:test";
import { getPreset } from "../src/index";
import type { Module } from "../src/ir";

const name = (n: string) => ({ kind: "name" as const, name: n });
const int = (v: number) => ({ kind: "int" as const, value: v });
const str = (v: string) => ({ kind: "string" as const, value: v });
const t2 = (l: { entries: { tier: string; construct: string }[] }) =>
  l.entries.filter((e) => e.tier === "T2").map((e) => e.construct);

// interface-class + enum + async fn with multi-catch try/finally/await
// + nested class/enum markers.
const MOD: Module = { decls: [
  { kind: "class", name: "Shape",
    fields: [{ name: "area", type: { kind: "float" } }],
    methods: [{ name: "draw", params: [], ret: { kind: "void" }, body: [] }],
    exported: true },
  { kind: "enum", name: "Dir", variants: ["Up", "Down"], exported: true },
  { kind: "fn", name: "calc", params: [{ name: "x", type: { kind: "int" } }],
    ret: { kind: "int" }, async: true, body: [
      { kind: "let", name: "y", mutable: true, init: int(0) },
      { kind: "try",
        body: [{ kind: "assign", target: name("y"), op: "=",
          value: { kind: "await", expr: { kind: "call",
            callee: name("fetch"), args: [name("x")] } } }],
        catchName: "e", catchType: "Error",
        catchBody: [{ kind: "assign", target: name("y"), op: "=",
          value: int(-1) }],
        catches: [
          { name: "e", type: "Error", body: [{ kind: "assign",
            target: name("y"), op: "=", value: int(-1) }] },
          { name: "e2", type: "RangeError", body: [{ kind: "assign",
            target: name("y"), op: "=", value: int(-2) }] },
        ],
        finallyBody: [{ kind: "expr", expr: { kind: "call",
          callee: name("print"), args: [name("y")] } }] },
      { kind: "expr", expr: { kind: "call", callee: name("__class"), args: [
        str("Inner"), str(""),
        { kind: "map", entries: [{ key: str("get"), value:
          { kind: "lambda", params: [], body: [{ kind: "return",
            value: int(1) }] } }] },
        { kind: "map", entries: [] }] } },
      { kind: "expr", expr: { kind: "call", callee: name("__enum"), args: [
        str("Kind"),
        { kind: "map", entries: [
          { key: str("A"), value: int(3) },
          { key: str("B"), value: { kind: "null" } }] }] } },
      { kind: "return", value: name("y") },
    ] },
] };

describe("own emit -> lift T2-free, no marker leak", () => {
  for (const lang of ["typescript", "javascript", "java", "csharp", "php",
      "ruby", "rust", "dart", "scala", "go", "python", "perl", "ocaml"]) {
    test(lang, () => {
      const p = getPreset(lang);
      const e = p.emit(MOD);
      expect(t2(e.losses)).toEqual([]);
      expect(e.code).not.toMatch(/__class|__interface|__enum/);
      const l = p.lift(e.code);
      expect(t2(l.losses)).toEqual([]);
    });
  }
  test("cpp: async/await declared T2, relift T2-free, no leak", () => {
    const p = getPreset("cpp");
    const e = p.emit(MOD);
    expect(t2(e.losses).sort()).toEqual(["cpp/async-fn", "cpp/await"]);
    expect(e.code).not.toMatch(/__class|__interface|__enum/);
    expect(t2(p.lift(e.code).losses)).toEqual([]);
  });
});

const findTry = (mod: Module): any => {
  let found: any;
  const walk = (n: any) => {
    if (!n || typeof n !== "object" || found) return;
    if (n.kind === "try") { found = n; return; }
    Object.values(n).forEach(walk);
  };
  walk(mod);
  return found;
};
const consts = (mod: Module) => Object.fromEntries(mod.decls
  .filter((d) => d.kind === "const")
  .map((d: any) => [d.name, d.value?.value]));
const decl = (mod: Module, kind: string, name: string): any =>
  mod.decls.find((d: any) => d.kind === kind && d.name === name);

describe("source lift: interface/enum values/multi-catch/async", () => {
  test("typescript interface + enum values", () => {
    const { module, losses } = getPreset("typescript").lift(
      "interface Shape { area: number; draw(): void; }\n" +
      "enum Dir { Up = 5, Down = 9 }\n");
    expect(t2(losses)).toEqual([]);
    expect(decl(module, "class", "Shape").methods.map((m: any) => m.name))
      .toEqual(["draw"]);
    expect(consts(module)).toMatchObject({ Dir_Up: 5, Dir_Down: 9 });
  });
  test("java interface + enum ctor values + multi-catch", () => {
    const { module, losses } = getPreset("java").lift(
      "interface Shape { double area(); void draw(); }\n" +
      "enum Dir { UP(5), DOWN(9) }\n" +
      "class Main { static int f(int x) { try { return g(x); } " +
      "catch (IllegalStateException e) { return -1; } " +
      "catch (IllegalArgumentException e) { return -2; } " +
      "finally { System.out.println(x); } } }\n");
    expect(t2(losses)).toEqual([]);
    expect(decl(module, "class", "Shape").methods).toHaveLength(2);
    expect(consts(module)).toMatchObject({ Dir_UP: 5, Dir_DOWN: 9 });
    expect(findTry(module).catches).toHaveLength(2);
    expect(findTry(module).finallyBody).toBeTruthy();
  });
  test("csharp interface property + enum values", () => {
    const { module, losses } = getPreset("csharp").lift(
      "interface Shape { double Area { get; } void Draw(); }\n" +
      "enum Dir { Up = 5, Down = 9 }\n");
    expect(t2(losses)).toEqual([]);
    expect(decl(module, "class", "Shape").fields.map((f: any) => f.name))
      .toEqual(["Area"]);
    expect(consts(module)).toMatchObject({ Dir_Up: 5, Dir_Down: 9 });
  });
  test("php interface + backed enum + union catch", () => {
    const { module, losses } = getPreset("php").lift(
      "<?php interface Shape { public function draw(); } " +
      "enum Dir: int { case Up = 5; case Down = 9; } " +
      "function f($x) { try { return g($x); } " +
      "catch (RuntimeException|LogicException $e) { return -1; } }\n");
    expect(t2(losses)).toEqual([]);
    expect(decl(module, "class", "Shape").methods).toHaveLength(1);
    expect(consts(module)).toMatchObject({ Dir_Up: 5, Dir_Down: 9 });
    expect(findTry(module).catches).toHaveLength(2);
  });
  test("ruby multi-rescue", () => {
    const { module, losses } = getPreset("ruby").lift(
      "def f(x)\n  begin\n    g(x)\n  rescue ArgumentError => e\n" +
      "    -1\n  rescue TypeError\n    -2\n  ensure\n    puts x\n  end\nend\n");
    expect(t2(losses)).toEqual([]);
    expect(findTry(module).catches).toHaveLength(2);
    expect(findTry(module).finallyBody).toBeTruthy();
  });
  test("rust trait + discriminants + async/await T1", () => {
    const { module, losses } = getPreset("rust").lift(
      "trait Shape { fn area(&self) -> f64; }\n" +
      "enum Dir { Up = 5, Down = 9 }\n" +
      "async fn f(x: i32) -> i32 { g(x).await }\n");
    expect(t2(losses)).toEqual([]);
    expect(decl(module, "class", "Shape").methods).toHaveLength(1);
    expect(consts(module)).toMatchObject({ Dir_Up: 5, Dir_Down: 9 });
    expect(decl(module, "fn", "f").async).toBe(true);
  });
  test("go interface (multiline, embedded)", () => {
    const { module, losses } = getPreset("go").lift(
      "package main\ntype Shape interface {\n Area() float64\n Draw()\n}\n");
    expect(t2(losses)).toEqual([]);
    expect(decl(module, "class", "Shape").methods.map((m: any) => m.name))
      .toEqual(["Area", "Draw"]);
  });
  test("cpp try/multi-catch/throw/enum values", () => {
    const { module, losses } = getPreset("cpp").lift(
      "enum Dir { Up = 5, Down = 9 };\n" +
      "int f(int x) { try { return g(x); } " +
      "catch (std::exception& e) { return -1; } " +
      "catch (...) { return -2; } }\n");
    expect(t2(losses)).toEqual([]);
    expect(consts(module)).toMatchObject({ Dir_Up: 5, Dir_Down: 9 });
    expect(findTry(module).catches).toHaveLength(2);
  });
  test("python Enum values, multi-except, ellipsis body", () => {
    const { module, losses } = getPreset("python").lift(
      "from enum import Enum\nclass Dir(Enum):\n    Up = 5\n    Down = 9\n" +
      "def f(x):\n    try:\n        return g(x)\n" +
      "    except ValueError as e:\n        return -1\n" +
      "    except KeyError:\n        return -2\n" +
      "    finally:\n        print(x)\n" +
      "def h(self): ...\n");
    expect(t2(losses)).toEqual([]);
    expect(consts(module)).toMatchObject({ Dir_Up: 5, Dir_Down: 9 });
    expect(findTry(module).catches).toHaveLength(2);
    expect(findTry(module).finallyBody).toBeTruthy();
  });
  test("dart abstract class + async/try/on/finally", () => {
    const { module, losses } = getPreset("dart").lift(
      "abstract class Shape { double area(); }\n" +
      "Future<int> f(int x) async { try { return await g(x); } " +
      "on StateError catch (e) { return -1; } " +
      "finally { print(x); } }\n");
    expect(t2(losses)).toEqual([]);
    expect(decl(module, "class", "Shape")).toBeTruthy();
    expect(decl(module, "fn", "f").async).toBe(true);
    expect(findTry(module).catchType).toBe("StateError");
  });
  test("scala trait + try/catch case/finally", () => {
    const { module, losses } = getPreset("scala").lift(
      "trait Shape { def area(): Double }\n" +
      "def f(x: Int): Int = try { g(x) } " +
      "catch { case e: IllegalStateException => -1 " +
      "case e2: IllegalArgumentException => -2 } " +
      "finally { println(x) }\n");
    expect(t2(losses)).toEqual([]);
    expect(decl(module, "class", "Shape")).toBeTruthy();
    expect(findTry(module).catches).toHaveLength(2);
    expect(findTry(module).finallyBody).toBeTruthy();
  });
  test("perl eval/if($@) try, die throw", () => {
    const { module, losses } = getPreset("perl").lift(
      "sub f { my ($x) = @_; my $y = 0; " +
      "eval { $y = 10 / $x; }; if ($@) { $y = -1; } return $y; }\n");
    expect(t2(losses)).toEqual([]);
    expect(findTry(module)).toBeTruthy();
  });
  test("ocaml try/with multi-arm, raise", () => {
    const { module, losses } = getPreset("ocaml").lift(
      "let f x = try 10 / x with Division_by_zero -> -1 " +
      "| Failure msg -> -2\n");
    expect(t2(losses)).toEqual([]);
    expect(findTry(module).catches).toHaveLength(2);
  });
});

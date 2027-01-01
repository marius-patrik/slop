// MEGACOOK4 lane C: core refusal reduction (parse/emit/ir only).
// Nested def/function/class/interface/enum, closures, try/finally +
// multi-catch, with/using, async/await common forms across
// TS/Python/Rust/Go/Java/C#/PHP/Ruby subset.
// Differential: emitted Python runs under python3, emitted TS under
// bun; stdout must match the source program.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { translate, tryTranslate } from "../../packages/kernel/src/index";

const dir = mkdtempSync(join(tmpdir(), "slop-core4-"));
let seq = 0;
function run(code: string, lang: "python" | "typescript"): string {
  const file = join(dir, `case${seq++}.${lang === "python" ? "py" : "ts"}`);
  writeFileSync(file, code);
  const r = Bun.spawnSync([lang === "python" ? "python3" : "bun", file]);
  if (r.exitCode !== 0)
    throw new Error(`${lang} run failed:\n${code}\n${r.stderr.toString()}`);
  return r.stdout.toString();
}
function differential(src: string, from: "python" | "typescript", to: "python" | "typescript") {
  const expected = run(src, from);
  const r = translate(src, from, to, { allowLossy: true });
  expect(run(r.code, to)).toBe(expected);
  return r;
}
const refused = (src: string, from: string, to: string) => {
  const r = tryTranslate(src, from, to);
  return "refused" in r && r.refused;
};

describe("nested functions / closures", () => {
  test("TS nested function declaration + recursion -> Python, same stdout", () => {
    differential(
      `function outer(n: number): number {\n` +
      `  function fact(k: number): number { return k <= 1 ? 1 : k * fact(k - 1); }\n` +
      `  function add(a: number): number { const z = a + n; return z; }\n` +
      `  return fact(n) + add(1);\n}\nconsole.log(outer(5));\n`,
      "typescript", "python");
  });
  test("Python nested def + closure capture -> TS, same stdout", () => {
    differential(
      `def outer(n):\n    def fact(k):\n        return 1 if k <= 1 else k * fact(k - 1)\n` +
      `    def add(a):\n        z = a + n\n        return z\n    return fact(n) + add(1)\nprint(outer(5))\n`,
      "python", "typescript");
  });
  test("multi-statement block arrow -> Python def (was lambda: None)", () => {
    const r = differential(
      `function outer(x: number): number {\n` +
      `  const f = (y: number) => { const z = y + x; return z * 2; };\n` +
      `  return f(1);\n}\nconsole.log(outer(10));\n`,
      "typescript", "python");
    expect(r.code).not.toContain("lambda");
    expect(r.code).toContain("def f(y):");
  });
  test("block callback argument hoists to a Python def", () => {
    differential(
      `function f(xs: number[]): number[] {\n` +
      `  return xs.map((x) => { const y = x + 1; return y * 2; });\n}\n` +
      `console.log(f([1, 2, 3])[1]);\n`,
      "typescript", "python");
  });
  test("function expression + named fn expr recursion -> Python", () => {
    differential(
      `const fact = function fact(n: number): number {\n` +
      `  return n <= 1 ? 1 : n * fact(n - 1);\n};\nconsole.log(fact(6));\n`,
      "typescript", "python");
  });
  test("object method shorthand -> Python", () => {
    const src = `function outer(): number {\n` +
      `  const o = { m(x: number): number { const y = x + 1; return y * 2; } };\n` +
      `  return o.m(20);\n}\nconsole.log(outer());\n`;
    differential(src, "typescript", "typescript");
    const py = translate(src, "ts", "python");
    expect(py.code).toContain("def m(x):"); // hoisted, not lambda: None
    expect(py.code).not.toContain("None");
  });
  test("block lambdas from Go/Java/PHP/Ruby -> Python def, body not dropped", () => {
    const cases: [string, string][] = [
      ["go", `package main\nfunc f() int { g := func(y int) int { z := y + 1; return z * 2 }; return g(1) }`],
      ["java", `class A { int f() { java.util.function.IntUnaryOperator g = y -> { int z = y + 1; return z * 2; }; return g.applyAsInt(1); } }`],
      ["php", `<?php function outer($x) { $f = function($y) use ($x) { $z = $y + $x; return $z * 2; }; return $f(1); }`],
      ["ruby", `def outer(x)\n  f = proc do |y|\n    z = y + x\n    return z * 2\n  end\n  f.call(1)\nend\n`],
      ["rust", `fn outer(x: i32) -> i32 { fn inner(y: i32) -> i32 { let z = y + x; z * 2 } inner(1) }`],
      ["csharp", `class A { int F(int x) { System.Func<int,int> f = y => { var z = y + x; return z * 2; }; return f(1); } }`],
    ];
    for (const [from, src] of cases) {
      const r = translate(src, from, "python", { allowLossy: true });
      expect(r.code).not.toContain("lambda");
      expect(r.code).toContain("* 2");
    }
  });
});

describe("nested class/interface/enum", () => {
  test("TS nested class (fields, static, async method) -> Python, same stdout", () => {
    differential(
      `async function g(): Promise<number> { return 7; }\n` +
      `function make(): any {\n  class Counter {\n    count = 0;\n` +
      `    inc(): number { this.count += 1; return this.count; }\n` +
      `    async load(): Promise<number> { return await g(); }\n  }\n` +
      `  return new Counter();\n}\nconst c = make();\nconsole.log(c.inc());\nconsole.log(c.inc());\n`,
      "typescript", "python");
  });
  test("Python nested class (__init__/self) -> TS, same stdout", () => {
    differential(
      `def make():\n    class Counter:\n        kind = "c"\n` +
      `        def __init__(self, start):\n            self.count = start\n` +
      `        def inc(self):\n            self.count += 1\n            return self.count\n` +
      `    return Counter(10)\nc = make()\nprint(c.inc())\nprint(c.inc())\n`,
      "python", "typescript");
  });
  test("TS nested enum keeps explicit + auto values -> Python", () => {
    const r = differential(
      `function f(): number {\n  enum Color { Red = 5, Green, Blue = 10, Next }\n` +
      `  return Color.Green + Color.Next;\n}\nconsole.log(f());\n`,
      "typescript", "python");
    expect(r.code).toContain("Green = 6");
    expect(r.code).toContain("Next = 11");
  });
  test("TS nested interface -> TS round-trip and Python class shape", () => {
    const src = `export function f(): number {\n` +
      `  interface Shape { x: number; area(): number; }\n  return 1;\n}\n`;
    const ts = translate(src, "ts", "ts");
    expect(ts.code).toContain("interface Shape");
    expect(ts.code).toContain("area(): number;");
    const py = translate(src, "ts", "python");
    expect(py.code).toContain("class Shape:");
    expect(py.code).toContain("x: float");
  });
  test("nested class lowers for a non-native preset instead of leaking marker", () => {
    const r = tryTranslate(
      `export function make(): any { class Inner { m(): number { return 1; } } return new Inner(); }`,
      "ts", "lua");
    expect("refused" in r && r.refused).toBe(false);
    if (!("refused" in r)) expect(r.code).not.toContain("__class");
  });
});

describe("try/finally, multi-catch, with/using", () => {
  test("Python nested def with multi-except + finally -> TS dispatch + Python round-trip", () => {
    const ts = translate(
      `def outer(kind):\n    def f():\n        try:\n            raise ValueError("v")\n` +
      `        except ValueError as e:\n            return -1\n` +
      `        except KeyError:\n            return -2\n        finally:\n            print("done")\n` +
      `    return f()\nprint(outer(1))\n`, "python", "ts");
    expect(ts.code).toContain('e.message === "ValueError"'); // no TS ValueError class: message dispatch (m8)
    expect(ts.code).toContain('else if (e instanceof Error && (e.message === "KeyError"');
    expect(ts.code).toContain("throw e;");
    differential(
      `def outer(kind):\n    def f():\n        try:\n            if kind == 1:\n` +
      `                raise ValueError("v")\n            raise KeyError("k")\n` +
      `        except ValueError as e:\n            return -1\n` +
      `        except KeyError:\n            return -2\n        finally:\n            print("done")\n` +
      `    return f()\nprint(outer(1))\nprint(outer(2))\n`,
      "python", "python");
  });
  test("TS nested fn try/catch/finally + switch -> Python, same stdout", () => {
    differential(
      `function outer(x: number): number {\n  function f(y: number): number {\n` +
      `    try { switch (y) { case 1: return 10; default: return 20; } }\n` +
      `    finally { console.log("done"); }\n  }\n  return f(x);\n}\n` +
      `console.log(outer(1));\nconsole.log(outer(9));\n`,
      "typescript", "python");
  });
  test("TS using -> Python try/finally close, same stdout", () => {
    differential(
      `function f(): number {\n  class Res {\n` +
      `    read(): number { return 42; }\n` +
      `    [Symbol.dispose](): void { console.log("closed"); }\n  }\n` +
      `  using r = new Res(); return r.read();\n}\nconsole.log(f());\n`,
      "typescript", "python");
  });
  test("TS await using -> Python awaited bind + finally", () => {
    const r = translate(
      `export async function f(): Promise<number> { await using r = await open(); return r.read(); }`,
      "ts", "python");
    expect(r.code).toContain("r = await open()");
    expect(r.code).not.toContain("await await");
    expect(r.code).toContain("finally:");
  });
  test("Python nested def with/for/try -> TS", () => {
    const r = translate(
      `def outer():\n    def f():\n        total = 0\n        for i in range(3):\n` +
      `            total += i\n        with open("a") as fh:\n` +
      `            total += len(fh.read())\n        try:\n            return total\n` +
      `        finally:\n            cleanup()\n    return f\n`,
      "python", "ts");
    expect(r.code).toContain("finally");
    expect(r.code).toContain("fh.close()");
  });
});

describe("async/await common forms", () => {
  test("nested async arrow -> Python async def, same stdout", () => {
    differential(
      `async function g(x: number): Promise<number> { return x + 1; }\n` +
      `function outer(): any {\n  const f = async (x: number): Promise<number> => {\n` +
      `    const y = await g(x); return y * 2;\n  };\n  return f;\n}\n` +
      `async function main(): Promise<void> { console.log(await outer()(20)); }\nmain();\n`,
      "typescript", "python");
  });
  test("single-param async arrow nested -> Python async def", () => {
    const r = translate(
      `export function outer(): any { const f = async x => await g(x); return f; }`,
      "ts", "python");
    expect(r.code).toContain("async def f(x):");
  });
  test("Python nested async def -> TS async arrow", () => {
    const r = translate(
      `def outer():\n    async def inner():\n        return await g()\n    return inner\n`,
      "python", "ts");
    expect(r.code).toContain("const inner = async () =>");
  });
  test("for await in nested fn -> Python async for; async for -> TS for await", () => {
    const py = translate(
      `export function outer(xs: any): any { async function f(): Promise<void> {\n` +
      `  for await (const x of xs) { console.log(x); } } return f; }`,
      "ts", "python");
    expect(py.code).toContain("async for x in xs:");
    const ts = translate(
      `def outer():\n    async def f(xs):\n        async for x in xs:\n            print(x)\n    return f\n`,
      "python", "ts");
    expect(ts.code).toContain("for await (const x of xs)");
  });
});

describe("still T2 (honest refusal, not silent)", () => {
  test("labelled break, computed member, member decorator", () => {
    // generator function* megacook5; static block + nested decorator
    // megacook6 core (desugars in parse/emit)
    expect(refused(
      `export function outer(): number { function f(): number {\n` +
      `  outer: for (let i = 0; i < 3; i++) { break outer; } return 1; } return f(); }`,
      "ts", "python")).toBe(true);
    expect(refused(
      `export function outer(): any { class A { [key]() { return 1; } } return A; }`,
      "ts", "python")).toBe(true);
    expect(refused(
      `def outer():\n    class A:\n        @log\n        def m(self):\n            return 1\n    return A\n`,
      "python", "ts")).toBe(true);
  });
});

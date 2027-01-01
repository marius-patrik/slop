// M10 core: generic bounds (nested fn/class/interface/method, TS<->PEP 695),
// recursive Python match patterns with guards, async generators.
// Bounds/defaults/variance were previously skipped silently in core
// nested declarations; sequence/mapping match arms matched str/dict
// subjects by length/key alone. T2 stays named, never faked.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { translate } from "../../packages/kernel/src/index";
import { lowerModule } from "../../packages/kernel/src/emit";
import { Losses } from "../../packages/kernel/src/loss";

const dir = mkdtempSync(join(tmpdir(), "slop-m10core-"));
let seq = 0;
function run(code: string, lang: "python" | "typescript"): string {
  const file = join(dir, `case${seq++}.${lang === "python" ? "py" : "ts"}`);
  writeFileSync(file, code);
  const r = Bun.spawnSync([lang === "python" ? "python3" : "bun", file]);
  if (r.exitCode !== 0)
    throw new Error(`${lang} run failed:\n${code}\n${r.stderr.toString()}`);
  return r.stdout.toString();
}
const nest = (body: string) =>
  `def outer():\n    def f(x):\n${body.split("\n").map((l) => "        " + l).join("\n")}\n    return f\n`;

describe("generic bounds in nested declarations", () => {
  test("TS nested fn bound -> PEP 695, runs", () => {
    const r = translate(
      "function outer() { function id<T extends string>(x: T): T { return x; } return id('a'); }\nconsole.log(outer());\n",
      "typescript", "python");
    expect(r.code).toContain("def id[T: str](x):");
    expect(run(r.code, "python")).toBe("a\n");
  });

  test("PEP 695 nested fn bound -> TS extends, runs", () => {
    const r = translate(
      "def outer():\n    def id[T: str](x: T) -> T:\n        return x\n    return id('a')\nprint(outer())\n",
      "python", "typescript");
    expect(r.code).toContain("function id<T extends string>(x: T): T");
    expect(run(r.code, "typescript")).toBe("a\n");
  });

  test("nested generic class both ways", () => {
    const py = translate(
      "function outer() { class Box<T extends object> { v: T; } return Box; }\n",
      "typescript", "python");
    expect(py.code).toContain("class Box[T: object]:");
    const ts = translate(
      "def outer():\n    class Box[T: object]:\n        v: T\n    return Box\n",
      "python", "typescript");
    expect(ts.code).toContain("class Box<T extends object>");
  });

  test("nested generic interface + generic method", () => {
    const py = translate(
      "function outer() { interface Box<T extends object> { v: T; } return 1; }\n",
      "typescript", "python");
    expect(py.code).toContain("class Box[T: object]:");
    const ts = translate(
      "def outer():\n    class A:\n        def id[T: str](self, x: T) -> T:\n            return x\n    return A\n",
      "python", "typescript");
    expect(ts.code).toContain("id<T extends string>(x: T): T");
  });

  test("default + variance dropped with visible T1 notes, not silent", () => {
    const r = translate(
      "function outer() { function f<const T extends string = string>(x: T): T { return x; } return f('a'); }\n",
      "typescript", "python");
    expect(r.code).toContain("slop T1 typescript/type-param-variance");
    expect(r.code).toContain("slop T1 typescript/type-param-default");
    expect(r.code).toContain("def f[T: str](x):");
  });

  test("base type arguments dropped with visible T1 note", () => {
    const r = translate(
      "function outer() { class B extends Array<string> { } return B; }\n",
      "typescript", "python");
    expect(r.code).toContain("slop T1 typescript/generics-extends-args");
  });

  test("lowerModule erases bounds with T1 generics loss", () => {
    const lifted = translate(
      "function outer() { function id<T extends string>(x: T): T { return x; } return id('a'); }\n",
      "typescript", "python");
    const losses = new Losses();
    lowerModule(lifted.ir, losses, "c");
    const report = losses.report("lang/typescript", "lang/c", false);
    expect(report.entries.some((e) => e.construct === "c/generics")).toBe(true);
  });
});

describe("recursive match patterns (nested def, core desugar)", () => {
  const src = nest(
    "match x:\n    case [a, b] if a > b:\n        return a\n    case [a, b]:\n        return b\n    case {'k': [v, *rest]}:\n        return v\n    case [a] | [a, _]:\n        return a\n    case _:\n        return 0");

  test("guard falls through to next arm; or-captures bind per arm (TS run)", () => {
    const ts = translate(src +
      "console.log(outer()([3, 1]));\nconsole.log(outer()([1, 3]));\n" +
      "console.log(outer()({k: [7, 8]}));\nconsole.log(outer()([9]));\nconsole.log(outer()(5));\n",
      "python", "typescript");
    expect(ts.code).toContain("Array.isArray(__match0)");
    expect(ts.code).toContain('"k" in __match0');
    expect(run(ts.code, "typescript")).toBe("3\n3\n7\n9\n0\n");
  });

  test("sequence arm does not match str/dict subject (Python run)", () => {
    const py = translate(src +
      "print(outer()('ab'))\nprint(outer()({'a': 1, 'b': 2}))\nprint(outer()([2, 1]))\n",
      "python", "python");
    expect(py.code).toContain("isinstance(__match0, (list, tuple))");
    expect(run(py.code, "python")).toBe("0\n0\n2\n");
  });

  test("class keyword subpatterns nest (Python run)", () => {
    const py = translate(nest(
      "match x:\n    case Point(x=px, y=[a, b]) if px > 0:\n        return a + b\n    case _:\n        return 0"),
      "python", "python");
    expect(run(py.code +
      "class Point:\n    def __init__(self, x, y):\n        self.x = x\n        self.y = y\n" +
      "print(outer()(Point(1, [2, 3])))\nprint(outer()(Point(-1, [2, 3])))\n",
      "python")).toBe("5\n0\n");
  });

  test("True pattern is identity, does not match 1", () => {
    const py = translate(nest(
      "match x:\n    case True:\n        return 1\n    case _:\n        return 0") +
      "print(outer()(1))\nprint(outer()(True))\n", "python", "python");
    expect(run(py.code, "python")).toBe("0\n1\n");
  });

  test("positional class subpattern is named T2 (needs __match_args__)", () => {
    let msg = "";
    try {
      translate(nest(
        "match x:\n    case Point(px):\n        return px\n    case _:\n        return 0"),
        "python", "typescript");
    } catch (e) { msg = JSON.stringify((e as { report?: unknown }).report); }
    expect(msg).toContain("match class positional subpattern");
    expect(msg).toContain('"tier":"T2"');
  });

  test("or-pattern binding different names is named T2", () => {
    let msg = "";
    try {
      translate(nest(
        "match x:\n    case [a] | [b, _]:\n        return a\n    case _:\n        return 0"),
        "python", "typescript");
    } catch (e) { msg = JSON.stringify((e as { report?: unknown }).report); }
    expect(msg).toContain("or-pattern alternatives bind different names");
  });

  test("lowerModule reports lost match type check as T1", () => {
    const lifted = translate(src, "python", "python");
    const losses = new Losses();
    const lowered = lowerModule(lifted.ir, losses, "c");
    const report = losses.report("lang/python", "lang/c", false);
    expect(report.entries.some((e) => e.construct === "c/match-pattern")).toBe(true);
    expect(JSON.stringify(lowered)).not.toContain("__isSeq");
  });
});

describe("async generators", () => {
  test("nested TS async generator with bound -> Python async def, runs", () => {
    const r = translate(
      "function outer() { async function* g<T extends number>(x: T) { yield x; yield x + 1; } return g; }\n",
      "typescript", "python");
    expect(r.code).toContain("async def g[T: float](x):");
    expect(run(r.code +
      "import asyncio\nasync def main():\n    print([v async for v in outer()(1)])\nasyncio.run(main())\n",
      "python")).toBe("[1, 2]\n");
  });

  test("nested Python async generator -> TS async function*, runs", () => {
    const r = translate(
      "def outer():\n    async def g():\n        yield 1\n        yield 2\n    return g\n",
      "python", "typescript");
    expect(r.code).toContain("async function* g()");
    expect(run(r.code +
      "for await (const v of outer()()) console.log(v);\n",
      "typescript")).toBe("1\n2\n");
  });
});

// megacook5 core: try/class/async deepening in shared parse/emit/ir.
// Nested bodies route through core grammar; top-level decls are lang files.
import { describe, expect, test } from "bun:test";
import { translate, tryTranslate } from "../../packages/kernel/src/index";

describe("generators / yield", () => {
  test("TS nested function* + async function* -> Python yield/async def", () => {
    const r = translate(
      `function outer(){ function* g(){ yield 1; const x = yield 2; } async function* h(){ yield await f(); } return g; }`,
      "typescript", "python");
    expect(r.code).toContain("def g():");
    expect(r.code).toContain("yield 1");
    expect(r.code).toContain("x = yield 2");
    expect(r.code).toContain("async def h():");
    expect(r.code).toContain("yield await f()");
  });

  test("Python nested generator + yield from -> TS function*/yield*", () => {
    const r = translate(
      `def outer():\n    def g(xs):\n        yield from xs\n        yield\n    return g\n`,
      "python", "typescript");
    expect(r.code).toContain("function* g(xs)");
    expect(r.code).toContain("yield* xs;");
    expect(r.code).toContain("yield;");
  });

  test("TS class generator/async-generator/static generator methods", () => {
    const src = `function f(){ class A { *items(){ yield 1; } async *aitems(){ yield* xs; } static *all(){ yield 2; } } return A; }`;
    const py = translate(src, "typescript", "python");
    expect(py.code).toContain("def items(self):");
    expect(py.code).toContain("async def aitems(self):");
    expect(py.code).toContain("yield from xs");
    expect(py.code).toContain("@staticmethod");
    const ts = translate(src, "typescript", "typescript");
    expect(ts.code).toContain("*items()");
    expect(ts.code).toContain("async *aitems()");
    expect(ts.code).toContain("static *all()");
  });

  test("object method generators keep function* spelling", () => {
    const r = translate(
      `const o = { async *aitems(){ yield 2; }, *items(){ yield 1; } };`,
      "typescript", "typescript");
    expect(r.code).toContain("async function* aitems()");
    expect(r.code).toContain("function* items()");
  });

  test("non-native target lowers yield to yield() call, reported T1", () => {
    const r = translate(
      `def outer():\n    def g():\n        yield 1\n    return g\n`, "python", "lua");
    expect(r.code).toContain("yield(1)");
    expect(r.report.entries.map((e) => e.construct)).toContain("lua/generator");
  });
});

describe("class accessors / static / super / abstract", () => {
  test("TS get/set do not collide; Python property/setter", () => {
    const src = `function f(){ class A { get v(){return 1;} set v(x:number){} static make(){return 1;} } return A; }`;
    const py = translate(src, "typescript", "python");
    expect(py.code).toContain("@property");
    expect(py.code).toContain("@v.setter");
    expect(py.code).toContain("@staticmethod");
    const ts = translate(src, "typescript", "typescript");
    expect(ts.code).toContain("get v()");
    expect(ts.code).toContain("set v(x: number)");
  });

  test("Python staticmethod/classmethod/property/setter -> TS", () => {
    const r = translate(
      `def f():\n    class A:\n        @classmethod\n        def make(cls):\n            return 1\n        @property\n        def v(self):\n            return 2\n        @v.setter\n        def v(self, x):\n            pass\n    return A\n`,
      "python", "typescript");
    expect(r.code).toContain("static make()");
    expect(r.code).toContain("get v()");
    expect(r.code).toContain("set v(x)");
  });

  test("cached_property supported since megacook6; generic member decorator T2", () => {
    const ok = translate(
      `def outer():\n    class A:\n        @cached_property\n        def v(self):\n            return 1\n    return A\n`,
      "python", "python");
    expect(ok.code).toContain("@cached_property");
    const r = tryTranslate(
      `def outer():\n    class A:\n        @log\n        def v(self):\n            return 1\n    return A\n`,
      "python", "typescript");
    expect("refused" in r && r.refused).toBe(true);
  });

  test("canonical super both directions", () => {
    const py = translate(
      `function f(){ class B extends A { constructor(){ super(1); } m(){ return super.m(); } } return B; }`,
      "typescript", "python");
    expect(py.code).toContain("super().__init__(1)");
    expect(py.code).toContain("return super().m()");
    const ts = translate(
      `def outer():\n    class B(A):\n        def __init__(self):\n            super().__init__(1)\n        def m(self):\n            return super().m()\n    return B\n`,
      "python", "typescript");
    expect(ts.code).toContain("super(1);");
    expect(ts.code).toContain("return super.m();");
    expect(ts.code).not.toContain("super()");
  });

  test("nested abstract class parses (abstract reported via onLoss sink)", () => {
    const r = translate(
      `function f(){ abstract class A { abstract m(): number; } return A; }`,
      "typescript", "python");
    expect(r.code).toContain("class A:");
    expect(r.code).not.toContain("abstract\n");
  });

  test("lowered target: get/set become distinct A_get_v/A_set_v, T1", () => {
    const r = translate(
      `function f(){ class A { get v(){return 1;} set v(x){} } return A; }`,
      "typescript", "lua");
    expect(r.code).toContain("A_get_v");
    expect(r.code).toContain("A_set_v");
    expect(r.report.entries.map((e) => e.construct)).toContain("lua/generator");
  });
});

describe("try/else and loop/else (Python nested, exact desugar)", () => {
  test("try/except/else/finally: else guarded, finally outermost", () => {
    const r = translate(
      `def outer():\n    def f():\n        try:\n            x = 1\n        except ValueError:\n            x = 2\n        else:\n            x = 3\n        finally:\n            x = 4\n        return x\n    return f\n`,
      "python", "typescript");
    expect(r.code).toContain("__tryElse0 = false");
    expect(r.code).toContain("if (__tryElse0)");
    expect(r.code.indexOf("finally")).toBeGreaterThan(r.code.indexOf("if (__tryElse0)"));
  });

  test("while/for else: break clears flag, nested loop break does not", () => {
    const r = translate(
      `def outer():\n    def f(xs):\n        for x in xs:\n            while x:\n                break\n            if x:\n                break\n        else:\n            y = 1\n        return y\n    return f\n`,
      "python", "typescript");
    const clears = r.code.match(/__loopElse0 = false/g) ?? [];
    expect(clears.length).toBe(1); // only the for-level break
    expect(r.code).toContain("if (__loopElse0)");
  });
});

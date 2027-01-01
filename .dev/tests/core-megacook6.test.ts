// MEGACOOK6 core: decorators, match, context managers, starred unpack
// fix, f-string specs, walrus, TS rest/#private/accessor/tagged/static
// block. Nested bodies route through core grammar; top level is lang files.
import { describe, expect, test } from "bun:test";
import { translate, tryTranslate } from "../../packages/kernel/src/index";

const refused = (src: string, from: string, to: string) => {
  const r = tryTranslate(src, from, to);
  return "refused" in r && r.refused;
};

describe("python decorators (exact name = deco(name) desugar)", () => {
  test("stacked + argument decorators on nested def, bottom-up", () => {
    const src = `def outer():\n    @cache\n    @wrap(1)\n    def g(x):\n        return x\n    return g\n`;
    const ts = translate(src, "python", "typescript");
    expect(ts.code).toContain("g = wrap(1)(g);");
    expect(ts.code).toContain("g = cache(g);");
    expect(ts.code.indexOf("wrap(1)(g)")).toBeLessThan(ts.code.indexOf("cache(g)"));
    expect(ts.code).not.toContain("const g");
    const py = translate(src, "python", "python");
    expect(py.code).toContain("g = cache(g)");
  });

  test("@dataclass(...) on nested class + docstring field", () => {
    const src = `def outer():\n    @dataclass(frozen=True)\n    class P:\n        """point"""\n        x: int = 0\n    return P\n`;
    const py = translate(src, "python", "python");
    expect(py.code).toContain('__doc__ = "point"');
    expect(py.code).toContain("P = dataclass(");
    expect(py.code).toContain(")(P)");
  });

  test("cached_property / deleter / abstract property round-trip", () => {
    const src = `def outer():\n    class P:\n        @cached_property\n        def v(self):\n            return 1\n        @v.deleter\n        def v(self):\n            pass\n        @property\n        @abstractmethod\n        def w(self):\n            ...\n    return P\n`;
    const py = translate(src, "python", "python");
    expect(py.code).toContain("@cached_property");
    expect(py.code).toContain("@v.deleter");
    expect(py.code).toContain("@abstractmethod");
    const ts = translate(src, "python", "typescript");
    expect(ts.code).toContain("get v()");
    expect(ts.code).toContain("delete_v()");
    expect(ts.code).toContain("abstract get w();");
    const lua = translate(src, "python", "lua");
    expect(lua.code).toContain("P_del_v");
    expect(lua.report.entries.map((e) => e.construct)).toContain("lua/abstract");
  });

  test("generic class-member decorator stays named T2", () => {
    expect(refused(
      `def outer():\n    class P:\n        @log\n        def m(self):\n            return 1\n    return P\n`,
      "python", "typescript")).toBe(true);
  });
});

describe("python match (if/else desugar over a temp)", () => {
  test("literal or-pattern, class pattern, capture+guard, wildcard", () => {
    const src = `def outer():\n    def f(x):\n        match x:\n            case 1 | 2:\n                return "small"\n            case str() as s:\n                return s\n            case y if y > 10:\n                return "big"\n            case _:\n                return "other"\n    return f\n`;
    const ts = translate(src, "python", "typescript");
    expect(ts.code).toContain("(__match0 == 1) || (__match0 == 2)");
    expect(ts.code).not.toContain("(1 | 2)");
    expect(ts.code).toContain('(typeof __match0 === "string")');
    expect(ts.code).toContain("let s = __match0;");
    expect(ts.code).toContain("let y = __match0;");
  });

  test("sequence + mapping patterns bind captures", () => {
    const src = `def outer():\n    def f(x):\n        match x:\n            case [1, second, *rest]:\n                return second\n            case {"k": v, **others}:\n                return v\n            case _:\n                return None\n    return f\n`;
    const ts = translate(src, "python", "typescript");
    expect(ts.code).toContain("__match0.length >= 2");
    expect(ts.code).toContain("let second = __match0[1];");
    expect(ts.code).toContain("let rest = __match0.slice(2);");
    expect(ts.code).toContain('let v = __match0["k"];');
    expect(ts.code).toContain("Object.fromEntries");
    const py = translate(src, "python", "python");
    expect(py.code).toContain("if k not in");
  });

  test("class subpatterns stay named T2", () => {
    expect(refused(
      `def outer():\n    def f(x):\n        match x:\n            case Point(x=1):\n                return 1\n    return f\n`,
      "python", "typescript")).toBe(true);
  });
});

describe("python with / del / starred / f-string / walrus", () => {
  test("parenthesised with items, reverse close order", () => {
    const src = `def outer():\n    def f():\n        with (open("a") as x, open("b") as y):\n            return x\n    return f\n`;
    const ts = translate(src, "python", "typescript");
    expect(ts.code.indexOf("y.close()")).toBeLessThan(ts.code.indexOf("x.close()"));
  });

  test("with no-as binds a temp and closes it (try gets a finally)", () => {
    const src = `def outer():\n    def f():\n        with lock():\n            return 1\n    return f\n`;
    const ts = translate(src, "python", "typescript");
    expect(ts.code).toContain("finally");
    expect(ts.code).toContain(".close()");
  });

  test("with tuple target unpacks the entered value", () => {
    const src = `def outer():\n    def f():\n        with ctx() as (a, *b):\n            return a\n    return f\n`;
    const ts = translate(src, "python", "typescript");
    expect(ts.code).toContain("let a =");
    expect(ts.code).toContain(".slice(1)");
  });

  test("del -> delete (TS) / del (Python) / null-assign T1 (lua)", () => {
    const src = `def outer():\n    def f(xs):\n        del xs[0]\n        return xs\n    return f\n`;
    expect(translate(src, "python", "typescript").code).toContain("delete xs[0];");
    expect(translate(src, "python", "python").code).toContain("del xs[0]");
    const lua = translate(src, "python", "lua");
    expect(lua.report.entries.map((e) => e.construct)).toContain("lua/del");
  });

  test("starred unpack: tail names index from the end (was silent wrong)", () => {
    const src = `def outer():\n    def f(xs):\n        a, *b, c = xs\n        return c\n    return f\n`;
    const ts = translate(src, "python", "typescript");
    expect(ts.code).toContain("b = __u0.slice(1, (__u0.length - 1))");
    expect(ts.code).toContain("c = __u0[(__u0.length - 1)]");
    expect(ts.code).not.toContain("c = __u0[2]");
  });

  test("f-string conversion + format spec + debug = survive", () => {
    const src = `def outer():\n    def f(x):\n        return f"{x!r:>10} {x=}"\n    return f\n`;
    const ts = translate(src, "python", "typescript");
    expect(ts.code).toContain('.padStart(10, " ")');
    expect(ts.code).not.toContain("format(repr(x)");
    expect(ts.code).toContain('"x=" + (typeof x === "string"');
  });

  test("annotated member assign + for member target + return starred", () => {
    const src = `def outer():\n    def f(xs):\n        self.x: int = 1\n        for self.y in xs:\n            print(self.y)\n        return *xs, 1\n    return f\n`;
    const ts = translate(src, "python", "typescript");
    expect(ts.code).toContain("self.x = 1;");
    expect(ts.code).toContain("self.y =");
    expect(ts.code).toContain("return [...xs, 1];");
  });
});

describe("typescript core deepenings", () => {
  test("object rest pattern excludes sibling keys (nested fn)", () => {
    const src = `function outer(){ function f(o:any){ const {a, b: c, ...rest} = o; return rest; } return f; }`;
    const ts = translate(src, "typescript", "typescript");
    expect(ts.code).toContain("Object.fromEntries(Object.entries(__d0)");
    expect(ts.code).toContain('!["a", "b"].includes(k)');
    const py = translate(src, "typescript", "python");
    expect(py.code).toContain("if k not in");
    const lua = translate(src, "typescript", "lua");
    expect(lua.report.entries.map((e) => e.construct)).toContain("lua/rest-pattern");
  });

  test("#private members rename consistently", () => {
    const src = `function f(){ class A { #x = 1; get(){ return this.#x; } #m(){ return 2; } } return A; }`;
    const ts = translate(src, "typescript", "typescript");
    expect(ts.code).toContain("_x = 1;");
    expect(ts.code).toContain("return this._x;");
    expect(ts.code).toContain("_m()");
    expect(ts.code).not.toContain("#x");
  });

  test("static initialization block runs after the class", () => {
    const src = `function f(){ class A { static n = 0; static { A.n = 1; } } return A; }`;
    const ts = translate(src, "typescript", "typescript");
    expect(ts.code).toContain("static __staticInit()");
    expect(ts.code).toContain("A.__staticInit();");
    const py = translate(src, "typescript", "python");
    expect(py.code).toContain("A.__staticInit()");
  });

  test("class decorators desugar bottom-up", () => {
    const src = `function f(){ @sealed @log(1) class A {} return A; }`;
    const ts = translate(src, "typescript", "typescript");
    expect(ts.code).toContain("A = log(1)(A);");
    expect(ts.code).toContain("A = sealed(A);");
    expect(ts.code.indexOf("log(1)(A)")).toBeLessThan(ts.code.indexOf("sealed(A)"));
  });

  test("auto-accessor becomes backing field + get/set", () => {
    const src = `function f(){ class A { accessor x = 1; } return A; }`;
    const ts = translate(src, "typescript", "typescript");
    expect(ts.code).toContain("__accessor_x = 1;");
    expect(ts.code).toContain("get x()");
    expect(ts.code).toContain("set x(value)");
    expect(ts.code).not.toContain("accessor;");
  });

  test("tagged template keeps the call and string parts", () => {
    const src = "function f(){ return tag`hi ${x}!`; }";
    const ts = translate(src, "typescript", "typescript");
    expect(ts.code).toContain('tag(["hi ", "!"], x)');
  });

  test("new X(...args) keeps spread; computed string member", () => {
    const ts = translate(
      `function f(args:any[]){ return new X(...args); }`, "typescript", "typescript");
    expect(ts.code).toContain("new X(...args)");
    const cls = translate(
      `function f(){ class A { ["m"](){ return 1; } } return A; }`,
      "typescript", "typescript");
    expect(cls.code).toContain("m()");
  });

  test("lowerModule does not crash on array types + spread (lua)", () => {
    const lua = translate(
      `function f(args:any[]){ return new X(...args); }`, "typescript", "lua");
    expect(lua.code).toContain("X_new");
  });
});

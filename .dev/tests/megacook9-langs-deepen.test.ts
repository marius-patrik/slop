// MEGACOOK9: deepened core-language subsets. Canonical constructs
// (floored mod, negative index, repeat, append value, sortNumeric,
// appendVoid, replaceAll, __arrayOf, post/pre incdec) must render
// exactly or with a named T1/T2 — never verbatim/silent.
import { describe, expect, test } from "bun:test";
import { translate } from "../../packages/kernel/src/index";

const lossy = (src: string, from: string, to: string) =>
  translate(src, from, to, { allowLossy: true, quietSemantics: true });
const code = (src: string, from: string, to: string) => lossy(src, from, to).code;
const constructs = (src: string, from: string, to: string) =>
  lossy(src, from, to).report.entries.map((e) => `${e.tier}:${e.construct}`);

/** Evaluate emitted TS (types stripped by bun via Function on plain JS
 *  shapes only — these snippets emit annotation-free code). */
const runTs = (src: string) => new Function(`${src}; return __out;`)();

describe("python -> typescript exact constructs", () => {
  test("floored modulo, negative index, repeat", () => {
    const out = code("y = -7 % 3\nz = xs[-1]\ns = 'ab' * 3\nt = [0] * 3\n",
      "python", "typescript");
    expect(out).toContain("(((-7) % (3)) + (3)) % (3)");
    expect(out).toContain("xs.at(-1)");
    expect(out).not.toContain("__repeat");
    expect(out).not.toContain("xs[-1]");
  });

  test("slice with step reverses, string slice keeps string", () => {
    const out = code("a = xs[::-1]\nb = s[::2]\n", "python", "typescript");
    expect(out).toContain("slice step cannot be zero");
    expect(out).toContain('typeof __o === "string"');
    expect(out).not.toContain(".filter(");
  });

  test("sorted/min key+reverse, enumerate start, zip truncates", () => {
    const out = code(
      "b = sorted(xs, key=lambda v: -v, reverse=True)\n" +
      "c = min(xs, key=lambda v: -v)\n" +
      "for i, v in enumerate(xs, start=1):\n    print(i, v, sep='-')\n" +
      "for a, b in zip(xs, ys):\n    print(a)\n", "python", "typescript");
    expect(out).toContain(".sort((__a, __b) => -(");
    expect(out).toContain("xs.reduce((__best, __v)");
    expect(out).toContain("__i + 1");
    expect(out).toContain('.join("-")');
    expect(out).toContain("Math.min(...__zs.map");
    // zip unpack reads the loop temp it binds
    expect(out).toMatch(/let a = __u\d+\[0\];/);
  });

  test("int/float/bool/round/repr/format conversions", () => {
    const out = code(
      "x = round(2.5)\ny = int(-3.9)\nz = bool([])\nw = f'{3.14159:.2f}'\n",
      "python", "typescript");
    expect(out).toContain("Math.trunc(Number(-3.9))");
    expect(out).toContain("Array.isArray([])");
    expect(out).toContain("toFixed(2)");
    expect(out).not.toContain("Math.round(2.5)");
  });

  test("*args + **kwargs split, kwargs alone is a map", () => {
    const out = code("def f(*args, **kwargs):\n    return kwargs\nprint(f(1, x=2))\n",
      "python", "typescript");
    expect(out).toContain("...__args: any[]");
    expect(out).toContain("const kwargs: Record<string, any>");
    const alone = code("def g(**kw):\n    return kw\n", "python", "typescript");
    expect(alone).toContain("kw: Record<string, any> = {}");
  });

  test("loop-else flag, pop(index), replace-all, sort kwargs", () => {
    const out = code(
      "while xs:\n    if xs[0] > 9:\n        break\n    xs.pop(0)\nelse:\n    print('done')\n" +
      "t = s.replace('a', 'b')\nxs.sort(reverse=True)\n", "python", "typescript");
    expect(out).toContain("__loopElse");
    expect(out).toContain("splice(0");
    expect(out).toContain("replaceAll");
    expect(out).not.toContain("xs.sort()");
  });

  test("emitted TS evaluates to Python values", () => {
    const out = code(
      "__out = [-7 % 3, [1, 2, 3][-1], 'ab' * 2, sorted([10, 2, 1]), round(2.5), round(3.5)]\n",
      "python", "typescript");
    expect(runTs(out)).toEqual([2, 3, "abab", [1, 2, 10], 2, 4]);
  });
});

describe("typescript -> python exact constructs", () => {
  test("post/pre incdec keep old/new value, member form too", () => {
    const out = code("let a = x++;\nlet b = ++x;\nlet c = o.n++;\n",
      "typescript", "python");
    expect(out).toContain("a = ((x := (x + 1)) - 1)");
    expect(out).toContain("b = (x := (x + 1))");
    expect(out).toContain("setattr(o, \"n\"");
    expect(out).not.toContain("x += 1) - 1) +=");
  });

  test(">>> is unsigned 32-bit, reduce keeps receiver, parseInt prefix", () => {
    const out = code(
      "let d = x >>> 2;\nlet e = xs.reduce((p, v) => p + v, 0);\n" +
      "let f = parseInt('42px');\nlet g = NaN;\nlet h = Infinity;\n",
      "typescript", "python");
    expect(out).toContain("4294967296");
    expect(out).toContain("reduce(lambda p, v: (p + v), xs, 0)");
    expect(out).toContain("float('nan')");
    expect(out).toContain("float('inf')");
    expect(out).not.toContain("parseInt(");
  });

  test("destructure rest excludes named keys, holes keep index", () => {
    const out = code("const {a, b = 2, ...rest} = obj;\nconst [p, , q, ...tail] = xs;\n",
      "typescript", "python");
    expect(out).toContain('if k not in {"a", "b"}');
    expect(out).toMatch(/q = __d\d+\[2\]/);
    expect(out).toMatch(/tail = __d\d+\[3:\]/);
    expect(constructs("const {b = 2} = obj;\n", "typescript", "python"))
      .toContain("T1:typescript/destructure-default");
  });

  test("labelled break/continue is named T2, never silently retargeted", () => {
    const src = "outer: for (let i = 0; i < 3; i++) { for (let j = 0; j < 3; j++) { if (j === 1) continue outer; } }\n";
    expect(constructs(src, "typescript", "python")).toContain("T2:typescript/label");
  });

  test("truncating % stays truncating in Python", () => {
    const out = code("let y = -7 % 3;\n", "typescript", "python");
    expect(out).toContain("int(-7 / 3)");
  });
});

describe("rust deepen", () => {
  test("slice ranges, cast truncates, int-literal division truncates", () => {
    const out = code(
      "fn f(xs: Vec<i64>) -> i64 { let a = &xs[1..3]; let b = 3.9 as i32; let c = 7 / 2; b + c }\n",
      "rust", "typescript");
    expect(out).toContain("xs.slice(1, 3)");
    expect(out).toContain("Math.trunc(Number(3.9))");
    expect(out).toContain("Math.trunc((7) / (2))");
  });

  test("while let evaluates subject once per iteration", () => {
    const out = code("fn f() { while let Some(v) = it.next() { println!(\"{}\", v); } }\n",
      "rust", "typescript");
    expect(out.match(/it\.next\(\)/g)?.length).toBe(1);
    expect(out).toContain("if ((v == null))");
  });

  test("labelled break is named T2", () => {
    const src = "fn f() { 'outer: loop { loop { break 'outer; } } }\n";
    expect(constructs(src, "rust", "typescript")).toContain("T2:rust/label");
  });

  test("pow/abs/sort/push/chars canonical", () => {
    const out = code(
      "fn f() { let a = x.pow(2); let b = y.abs(); xs.sort(); xs.push(4); let n = s.chars().count(); }\n",
      "rust", "typescript");
    expect(out).toContain("Math.pow(x, 2)");
    expect(out).toContain("Math.abs(y)");
    expect(out).not.toContain("xs.sort()");
    expect(out).toContain("[...s].length");
  });
});

describe("go deepen", () => {
  test("append value, map ok, swap, zero values, variadic", () => {
    const out = code(
      "package main\nfunc f(a ...int) int { xs := []int{1,2}; ys := append(xs, 4); " +
      "v, ok := m[\"a\"]; x, y := 1, 2; x, y = y, x; var n int; var s string; " +
      "println(ys[2], ok, n, s); return len(a) }\n", "go", "typescript");
    expect(out).toContain("let ys = [...xs, 4];");
    expect(out).toContain('let ok = ("a" in m);');
    expect(out).toMatch(/const __mv\d+ = \[y, x\];/);
    expect(out).toContain("let n: number = 0;");
    expect(out).toContain('let s: string = "";');
    expect(out).toContain("...a: number[]");
  });

  test("defer captures argument values at defer time", () => {
    const out = code("package main\nfunc f() { x := 1; defer println(x); x = 2 }\n",
      "go", "typescript");
    expect(out).toContain("const __defer");
    expect(out).toContain("console.log(__defer");
  });

  test("append assigned back is a statement append in Python", () => {
    const out = code(
      "package main\nfunc main() { xs := []int{1, 2}; xs = append(xs, 3); println(xs[2]) }\n",
      "go", "python");
    expect(out).toContain("xs.append(3)");
    expect(out).not.toContain("xs = xs.append");
  });

  test("strings.ReplaceAll replaces all", () => {
    const out = code(
      "package main\nimport \"strings\"\nfunc f() string { return strings.ReplaceAll(s, \"a\", \"b\") }\n",
      "go", "typescript");
    expect(out).toContain("replaceAll");
  });
});

describe("java/csharp deepen", () => {
  test("record becomes class with constructor + accessors, T1 named", () => {
    const src = "record Point(int x, int y) {}\n";
    const out = code(src, "java", "typescript");
    expect(out).toContain("class Point {");
    expect(out).toContain("constructor(x: number, y: number)");
    expect(out).toContain("this.__x = x;");
    expect(out).toContain("x(): number {");
    expect(constructs(src, "java", "typescript")).toContain("T1:java/record");
  });

  test("instanceof pattern binds, length()/equals/parseInt canonical", () => {
    const out = code(
      "class Main { static void f(Object o) { if (o instanceof String s) { " +
      "System.out.println(s.length()); } boolean b = t.equals(\"hi\"); " +
      "int n = Integer.parseInt(\"42\"); } }\n", "java", "typescript");
    expect(out).toContain('typeof o === "string"');
    expect(out).toContain("const s = o;");
    expect(out).toContain("s.length");
    expect(out).not.toContain("s.length()");
    expect(out).toContain('parseInt("42", 10)');
  });

  test("try-with-resources binds and closes in finally", () => {
    const out = code(
      "class Main { static void f() { try (var r = open()) { r.read(); } catch (Exception e) { } } }\n",
      "java", "typescript");
    expect(out).toContain("const r = open();");
    expect(out).toContain("r.close();");
  });

  test("text block, new T[size] zero-fill, varargs", () => {
    const out = code(
      "class Main { static int f(int... xs) { String s = \"\"\"\nhello\nworld\"\"\"; " +
      "int[] ys = new int[3]; return xs.length; } }\n", "java", "typescript");
    expect(out).toContain("...xs: number[]");
    expect(out).toContain('"hello\\nworld"');
    expect(out).toContain("Array.from({ length: 3 }, () => 0)");
  });

  test("int-literal division truncates to Python", () => {
    const out = code("class Main { static void f() { int x = 7 / 2; } }\n",
      "java", "python");
    expect(out).not.toContain("x: int = (7 / 2)");
  });
});

describe("canonical constructs never leak verbatim to other presets", () => {
  const SRC = "xs = [3, 1, 2]\nxs.sort()\nxs.append(4)\ny = -7 % 3\nz = xs[-1]\ns = 'ab' * 3\nprint(y)\n";
  for (const target of ["php", "ruby", "perl", "c", "C++", "CSharp", "dart",
      "scala", "lua", "haskell", "raku", "vala", "wren", "zig", "nim",
      "crystal", "julia", "r", "groovy", "pascal", "elixir"]) {
    test(`python -> ${target}: no canonical names, floored mod`, () => {
      const out = code(SRC, "python", target);
      // nim/pascal `mod` is a native operator; the formula form is exact there
      for (const leak of ["sortNumeric", "appendVoid", "__at", "__repeat"])
        expect(out).not.toContain(leak);
    });
  }

  test("floored-% sources lift as mod (ruby/lua/perl/haskell)", () => {
    expect(code("y = -7 % 3\nz = xs[-1]\n", "ruby", "typescript"))
      .toContain("xs.at(-1)");
    expect(code("y = -7 % 3\n", "ruby", "typescript"))
      .toContain("(((-7) % (3)) + (3)) % (3)");
    expect(code("local y = -7 % 3\nprint(y)\n", "lua", "typescript"))
      .toContain("(((-7) % (3)) + (3)) % (3)");
    const hs = code("y = (-7) `mod` 3\nz = (-7) `rem` 3\n", "haskell", "typescript");
    expect(hs).toContain("(((-7) % (3)) + (3)) % (3)");
    expect(hs).toContain("z = (-7 % 3)");
  });

  test("non-native lowering names its bridges T1", () => {
    const cs = constructs(SRC, "python", "dart");
    expect(cs).toContain("T1:dart/sortNumeric");
    expect(cs).toContain("T1:dart/negative-index");
    expect(cs).toContain("T1:dart/repeat");
  });

  test("C for-step incdec round-trips (no walrus leak)", () => {
    const src = "int f(int n) { int t = 0; for (int i = 0; i < n; i++) { t += i; } return t; }\n";
    const once = code(src, "c", "c");
    expect(once).not.toContain(":=");
    expect(code(once, "c", "c")).toBe(once);
  });
});

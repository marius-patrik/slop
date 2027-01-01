// S1 core: silent-mistranslation fixes in parse/emit/ir.
// Run: bun test tests/core-orch-s1.test.ts
import { describe, expect, test } from "bun:test";
import { translate, tryTranslate } from "../../packages/kernel/src/index";

describe("literal kinds are not silently erased", () => {
  test("python bytes literal is an honest T2, not a str", () => {
    const r = tryTranslate('x = b"hi"\nprint(x)\n', "python", "typescript");
    expect(r.refused).toBe(true);
    expect(r.report.entries[0]!.message).toContain("bytes literal");
  });
  test("python complex literal is T2, not its real part", () => {
    const r = tryTranslate("x = 3j\n", "python", "typescript");
    expect(r.refused).toBe(true);
    expect(r.report.entries[0]!.message).toContain("complex literal");
  });
  test("bigint within safe range lifts exact; beyond it T2", () => {
    expect(translate("export const x = 10n;\n", "typescript", "python").code)
      .toContain("x = 10");
    const r = tryTranslate("export const x = 12345678901234567890n;\n",
      "typescript", "python");
    expect(r.refused).toBe(true);
    expect(r.report.entries[0]!.message).toContain("bigint");
  });
  test("leading-zero octal keeps its octal value (C/Java/Go/PHP/Ruby)", () => {
    expect(translate("int f() { return 017; }\n", "c", "python").code)
      .toContain("return 15");
    expect(translate("class C { int f() { return 017; } }\n", "java", "python").code)
      .toContain("return 15");
    // Lua/C# read leading zero as decimal: unchanged
    expect(translate("function f() return 017 end\n", "lua", "python").code)
      .toContain("return 17");
  });
  test("python leading-zero integer is T2 (invalid source)", () => {
    expect(tryTranslate("x = 017\n", "python", "typescript").refused).toBe(true);
  });
  test("python Ellipsis lifts to the Ellipsis name", () => {
    expect(translate("x = ...\n", "python", "python").code).toContain("x = Ellipsis");
    expect(translate("x = ...\n", "python", "typescript").code).toContain("Ellipsis");
  });
});

describe("python matmul + generator expressions", () => {
  test("a @ b: verbatim for python, matmul() helper for brace targets", () => {
    const src = "def f(a, b):\n    return a @ b\n";
    expect(translate(src, "python", "python").code).toContain("(a @ b)");
    expect(translate(src, "python", "typescript").code).toContain("matmul(a, b)");
  });
  test("nested a @= b lowers through matmul()", () => {
    const src = "def f(a, b):\n    def g():\n        x = a\n        x @= b\n        return x\n    return g()\n";
    expect(translate(src, "python", "typescript").code)
      .toContain("x = matmul(x, b);");
  });
  test("bare genexp in call position: sum(x*x for x in xs)", () => {
    const r = translate("x = sum(i*i for i in range(5))\n", "python", "typescript");
    expect(r.code).toContain(".map((i) => (i * i))"); // range() expands on main
    expect(r.code).toContain(".reduce(");
  });
  test("genexp with condition, second clause and unpacking", () => {
    const r = translate(
      "x = sum(i*j for i in range(3) if i > 0 for j in range(3))\n",
      "python", "typescript");
    expect(r.code).toContain("filter((i) => (i > 0))");
    expect(r.code).toContain("flatMap");
    const u = translate("x = sum(k + v for k, v in items)\n", "python", "typescript");
    expect(u.code).toContain("[0] + ");
    expect(u.code).toContain("[1]");
  });
  test("f-string nested format spec keeps its fields", () => {
    const src = "def f(x, w, p):\n    return f'{x:>{w}.{p}f}'\n";
    expect(translate(src, "python", "python").code)
      .toContain('format(x, f">{w}.{p}f")');
    const ts = translate(src, "python", "typescript").code;
    expect(ts).not.toContain("String(x)`"); // spec not silently dropped
    expect(ts).toContain("padStart"); // dynamic width honoured at runtime
  });
});

describe("JS-only spellings do not emit invalid Python", () => {
  test("void x evaluates x and yields None", () => {
    const r = translate("export function f() { return void g(); }\n",
      "typescript", "python");
    expect(r.code).toContain("return (g(), None)[1]");
    expect(r.code).not.toContain("void");
  });
  test("delete o.b becomes __delete(o, \"b\")", () => {
    const r = translate("export function f(o: any) { return delete o.b; }\n",
      "typescript", "python");
    expect(r.code).toContain('__delete(o, "b")');
  });
  test("unsigned shift >>> lifts and lowers to the uint32 formula", () => {
    const src = "export function f(x: number) { return x >>> 1; }\n";
    expect(translate(src, "typescript", "typescript").code).toContain("(x >>> 1)");
    // main's generic uint32 formula (supersedes int() & mask form)
    expect(translate(src, "typescript", "python").code)
      .toContain("((x % 4294967296) + 4294967296) % 4294967296) >> (1 % 32)");
  });
  test("import.meta / dynamic import canonicalise and re-spell", () => {
    const meta = "export const u = import.meta.url;\n";
    expect(translate(meta, "typescript", "typescript").code)
      .toContain("import.meta.url");
    expect(translate(meta, "typescript", "python").code)
      .toContain("__importMeta.url");
    const dyn = "export async function f() { return import('x'); }\n";
    expect(translate(dyn, "typescript", "typescript").code)
      .toContain('import("x")');
    expect(translate(dyn, "typescript", "python").code)
      .toContain('__dynamicImport("x")');
  });
});

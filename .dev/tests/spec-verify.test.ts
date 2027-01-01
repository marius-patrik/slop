import { describe, expect, test } from "bun:test";
import { translate, verifyTranslation, presetFromSpec } from "../../packages/kernel/src/index";

describe("spec presets", () => {
  test("python -> kotlin (data-only preset)", () => {
    const r = translate("def add(a: int, b: int) -> int:\n    return a + b\n", "python", "kotlin");
    expect(r.code).toContain("fun add(a: Int, b: Int): Int");
  });
  test("kotlin -> python", () => {
    const r = translate("fun add(a: Int, b: Int): Int { return a + b }", "kotlin", "python");
    expect(r.code).toContain("def add");
    expect(r.report.entries.some((e) => e.construct.startsWith("spec/"))).toBe(true);
  });
  test("python -> kotlin: top-level prints land in fun main(), no _main", () => {
    const py = "def add(a: int, b: int) -> int:\n    return a + b\n\nprint(add(2, 3))\nprint(2 + 3)\n";
    const r = translate(py, "python", "kotlin");
    expect(r.code).toContain("fun add(a: Int, b: Int): Int");
    expect(r.code.match(/fun main\(\)/g)).toHaveLength(1);
    expect(r.code).not.toContain("_main");
    const main = r.code.slice(r.code.indexOf("fun main()"));
    expect(main).toContain("println(add(2, 3))");
    expect(main).toContain("println((2 + 3))");
  });
  test("python -> kotlin: no top-level stmts, no entry synthesized", () => {
    const r = translate("def add(a: int, b: int) -> int:\n    return a + b\n", "python", "kotlin");
    expect(r.code).not.toContain("fun main");
    expect(r.code).not.toContain("_main");
  });
  test("python -> kotlin: user main + top-level folds, never duplicates main", () => {
    const r = translate("def main():\n    print(1)\n\nprint(2)\n", "python", "kotlin");
    expect(r.code.match(/fun main\(\)/g)).toHaveLength(1);
    expect(r.code).not.toContain("_main");
    expect(r.code).toContain("println(2)");
    expect(r.code).toContain("println(1)");
  });
  test("python -> kotlin: split top-level stmts merge into one main", () => {
    const py = "print(1)\n\ndef f() -> int:\n    return 2\n\nprint(f())\n";
    const r = translate(py, "python", "kotlin");
    expect(r.code.match(/fun main\(\)/g)).toHaveLength(1);
    expect(r.code).not.toContain("_main");
    const main = r.code.slice(r.code.indexOf("fun main()"), r.code.indexOf("fun f()"));
    expect(main).toContain("println(1)");
    expect(main).toContain("println(f())");
  });
  test("python -> swift: top-level prints stay bare, no _main/main wrapper", () => {
    const py = "def add(a: int, b: int) -> int:\n    return a + b\n\nprint(add(2, 3))\n";
    const r = translate(py, "python", "swift");
    expect(r.code).toContain("func add(a: Int, b: Int) -> Int");
    expect(r.code).not.toContain("_main");
    expect(r.code).not.toContain("func main");
    expect(r.code).toContain("\nprint(add(2, 3))\n");
  });
  test("python -> swift: user main kept, top-level still bare", () => {
    const r = translate("def main():\n    print(1)\n\nprint(2)\n", "python", "swift");
    expect(r.code).toContain("func main()");
    expect(r.code).not.toContain("_main");
    expect(r.code).toContain("\nprint(2)\n");
  });
  test("kotlin main -> python still works (def main, print inside)", () => {
    const kt = "fun add(a: Int, b: Int): Int { return a + b }\nfun main() { println(add(2, 3)) }";
    const r = translate(kt, "kotlin", "python");
    expect(r.code).toContain("def add");
    expect(r.code).toContain("def main():");
    expect(r.code.slice(r.code.indexOf("def main():"))).toContain("print(add(2, 3))");
    expect(r.code).not.toContain("_main");
  });
  test("new language from spec at runtime", () => {
    presetFromSpec({
      name: "Ziglike", extensions: ["ziglike"], fn: "fn", letConst: "const", letVar: "var",
      print: "print", trueLit: "true", falseLit: "false", nullLit: "null",
      types: { int: "i64", float: "f64", bool: "bool", string: "str", void: "void", any: "any" },
      semantics: { intOverflow: "panic", division: "trunc", truthiness: "strict-bool", null: "option", string: "utf8", async: "none", memory: "manual" },
    });
    const r = translate("def f(a: int) -> int:\n    return a + 1\n", "python", "ziglike");
    expect(r.code).toContain("fn f(a: i64)");
  });
});

describe("differential verify", () => {
  test("python -> typescript stdout identical", async () => {
    const py = "def sum_to(n: int) -> int:\n    total = 0\n    for i in range(0, n):\n        total += i\n    return total\n\nprint(sum_to(10))\n";
    const r = await verifyTranslation(py, "python", "typescript");
    expect(r.verified).toBe(true);
    expect(r.sourceOut).toBe("45\n");
  });
  test("python -> kotlin/swift: entry present, skipped (not mismatch) sans toolchain", async () => {
    const noTools = { tools: { kotlinc: null, java: null, swiftc: null, swift: null } };
    const kt = await verifyTranslation("print(2 + 3)\n", "python", "kotlin", noTools);
    expect(kt.status).toBe("skipped");
    expect(kt.reason).toContain("kotlinc");
    expect(kt.code).toContain("fun main()");
    expect(kt.code).toContain("println((2 + 3))");
    const sw = await verifyTranslation("print(2 + 3)\n", "python", "swift", noTools);
    expect(sw.status).toBe("skipped");
    expect(sw.reason).toContain("swift");
    expect(sw.code).toBe("print((2 + 3))\n");
  });
});

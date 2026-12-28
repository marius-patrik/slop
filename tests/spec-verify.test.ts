import { describe, expect, test } from "bun:test";
import { translate, verifyTranslation, presetFromSpec } from "../src/index";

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
});

import { describe, expect, test } from "bun:test";
import "../../packages/kernel/src/langs/go"; // side-effect: registers lang/go
import { translate } from "../../packages/kernel/src/translate";
import { getPreset } from "../../packages/kernel/src/preset";

describe("go preset registration", () => {
  test("id/name/ext/semantics", () => {
    const p = getPreset("go");
    expect(p.id).toBe("lang/go");
    expect(p.name).toBe("Go");
    expect(p.extensions).toContain("go");
    expect(p.semantics).toEqual({
      intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
      null: "nil", string: "utf8", async: "goroutine", memory: "gc",
    });
  });
});

describe("Python -> Go", () => {
  test("annotated fn + print becomes package main + fmt.Println", () => {
    const { code } = translate(
      `def add(a: int, b: int) -> int:\n    return a + b\n\nprint(add(1, 2))\n`,
      "python", "go");
    expect(code).toContain("package main");
    expect(code).toContain(`import "fmt"`);
    expect(code).toContain("func add(a int64, b int64) int64 {");
    expect(code).toContain("return (a + b)");
    expect(code).toContain("func main() {");
    expect(code).toContain("fmt.Println(add(1, 2))");
  });

  test("list, for-each, range, if/else, reassignment", () => {
    const { code } = translate(
      [
        "xs = [1, 2, 3]",
        "total = 0",
        "for x in xs:",
        "    total = total + x",
        "for i in range(0, 3):",
        "    print(i)",
        "if total > 5:",
        "    print(total)",
        "else:",
        "    print(0)",
        "",
      ].join("\n"),
      "python", "go");
    expect(code).toContain("xs := []int64{1, 2, 3}");
    expect(code).toContain("for _, x := range xs {");
    expect(code).toContain("total = (total + x)"); // not total :=
    expect(code).toContain("for i := 0; i < 3; i++ {");
    expect(code).toContain("if (total > 5) {");
    expect(code).toContain("} else {");
  });

  test("no print -> no fmt import; dict -> map literal", () => {
    const { code } = translate(
      `def f() -> dict[str, int]:\n    return {"a": 1}\n`,
      "python", "go");
    expect(code).toContain("package main");
    expect(code).not.toContain(`"fmt"`);
    expect(code).toContain(`map[string]int64{"a": 1}`);
  });
});

describe("Go -> TypeScript", () => {
  const src = [
    "package main",
    "",
    `import "fmt"`,
    "",
    "type Point struct {",
    "\tX int64",
    "\tY int64",
    "}",
    "",
    "const Answer int64 = 42",
    "",
    "func add(a int64, b int64) int64 {",
    "\treturn a + b",
    "}",
    "",
    "func main() {",
    "\tvar total int64 = 0",
    "\txs := []int64{1, 2, 3}",
    "\tfor _, x := range xs {",
    "\t\ttotal += x",
    "\t}",
    "\tfor i := 0; i < 3; i++ {",
    "\t\ttotal += int64(i)",
    "\t}",
    "\tif total > Answer {",
    "\t\tfmt.Println(add(total, 1))",
    "\t} else {",
    "\t\tfmt.Println(total)",
    "\t}",
    "}",
    "",
  ].join("\n");

  test("func/struct/const/loops/print", () => {
    const { code } = translate(src, "go", "typescript");
    expect(code).toContain("export interface Point {");
    expect(code).toContain("X: number;");
    expect(code).toContain("export const Answer: number = 42;");
    expect(code).toContain("function add(a: number, b: number): number {");
    expect(code).toContain("return (a + b);");
    expect(code).toContain("let total: number = 0;");
    expect(code).toContain("let xs: number[] = [1, 2, 3];");
    expect(code).toContain("for (const x of xs) {");
    expect(code).toContain("for (let i = 0; (i < 3); i += 1) {");
    expect(code).toContain("console.log(add(total, 1));");
  });

  test("map literal, while-style for, grouped params, string/float/bool types", () => {
    const { code } = translate(
      [
        "package main",
        "",
        "func greet(name string, loud bool) string {",
        `\tif loud {`,
        `\t\treturn name + "!"`,
        "\t}",
        "\treturn name",
        "}",
        "",
        "func scale(a, b float64) float64 {",
        "\treturn a * b",
        "}",
        "",
        "func main() {",
        `\tm := map[string]int64{"a": 1, "b": 2}`,
        "\tn := 3",
        "\tfor n > 0 {",
        "\t\tn--",
        "\t}",
        "\tprintln(m)",
        "}",
        "",
      ].join("\n"),
      "go", "typescript");
    expect(code).toContain("function greet(name: string, loud: boolean): string {");
    expect(code).toContain("function scale(a: number, b: number): number {");
    expect(code).toContain("let m: Map<string, number> = { a: 1, b: 2 };");
    expect(code).toContain("while ((n > 0)) {");
    expect(code).toContain("console.log(m);");
  });
});

describe("Go -> Go roundtrip", () => {
  test("package/import/var/const/struct/loops preserved gofmt-ish", () => {
    const { code } = translate(
      [
        "package main",
        "",
        `import "fmt"`,
        "",
        "type Point struct {",
        "\tX int64",
        "\tY string",
        "}",
        "",
        "const Answer = 42",
        "",
        "func main() {",
        "\tvar x int64 = 1",
        "\ty := x + Answer",
        "\txs := []int64{1, 2}",
        `\tm := map[string]int64{"a": y}`,
        "\tfor i := 0; i < len(xs); i++ {",
        "\t\tfmt.Println(xs[i], m)",
        "\t}",
        "}",
        "",
      ].join("\n"),
      "go", "go");
    expect(code).toContain("package main");
    expect(code).toContain(`import "fmt"`);
    expect(code).toContain("type Point struct {");
    expect(code).toContain("\tX int64");
    expect(code).toContain("\tY string");
    expect(code).toContain("const Answer = 42");
    expect(code).toContain("var x int64 = 1");
    expect(code).toContain("y := (x + Answer)");
    expect(code).toContain("xs := []int64{1, 2}");
    expect(code).toContain(`m := map[string]int64{"a": y}`);
    expect(code).toContain("for i := 0; (i < len(xs)); i++ {");
    expect(code).toContain("fmt.Println(xs[i], m)");
  });
});

describe("losses", () => {
  const native = [
    "package main",
    "",
    `import "fmt"`,
    "",
    "func main() {",
    "\tch := make(chan int64)",
    "\tgo func() {",
    "\t\tch <- 1",
    "\t}()",
    `\tdefer fmt.Println("done")`,
    "\tv := <-ch",
    "\tfmt.Println(v)",
    "}",
    "",
  ].join("\n");

  test("goroutine/channel are T2 and refuse by default (defer now lowered)", () => {
    expect(() => translate(native, "go", "typescript")).toThrow(/refused/);
  });

  test("allowLossy reports each T2 construct", () => {
    const { report } = translate(native, "go", "typescript", { allowLossy: true });
    expect(report.tier).toBe("T2");
    const constructs = report.entries.filter((e) => e.tier === "T2").map((e) => e.construct);
    expect(constructs).toContain("go/goroutine");
    expect(constructs).toContain("go/channel");
    expect(constructs).not.toContain("go/defer"); // defer -> try/finally (megacook2-deepen)
  });

  test("pointer is T1, bridged as option", () => {
    const { code, report } = translate(
      "package main\n\nfunc inc(p *int64) int64 {\n\treturn *p + 1\n}\n",
      "go", "typescript");
    expect(report.entries.some((e) => e.tier === "T1" && e.construct === "go/pointer")).toBe(true);
    expect(code).toContain("function inc(p: number | null): number {");
  });
});

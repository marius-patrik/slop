import { describe, expect, test } from "bun:test";
import { translate } from "../../packages/kernel/src/translate";
import { php } from "../../packages/kernel/src/langs/php";
import { ruby } from "../../packages/kernel/src/langs/ruby";
import { python } from "../../packages/kernel/src/langs/python";
import { typescript } from "../../packages/kernel/src/langs/typescript";

describe("preset metadata", () => {
  test("php semantics", () => {
    expect(php.id).toBe("lang/php");
    expect(php.extensions).toContain("php");
    expect(php.semantics).toEqual({
      intOverflow: "float53", division: "float", truthiness: "c-like",
      null: "null", string: "utf8", async: "none", memory: "gc",
    });
  });

  test("ruby semantics", () => {
    expect(ruby.id).toBe("lang/ruby");
    expect(ruby.extensions).toContain("rb");
    expect(ruby.semantics).toEqual({
      intOverflow: "bigint", division: "floor", truthiness: "python",
      null: "nil", string: "utf8", async: "none", memory: "gc",
    });
  });
});

describe("Python -> PHP", () => {
  const src = [
    "class Point:",
    "    x: int",
    "    y: int",
    "",
    "def add(a: int, b: int) -> int:",
    "    total = a + b",
    '    print(f"hi {total}")',
    "    return total",
    "",
    "xs = [1, 2, 3]",
    'm = {"a": 1}',
    "for x in xs:",
    "    print(x)",
    "for i in range(0, 3):",
    "    print(i)",
    "if xs:",
    '    print("yes")',
    "elif m:",
    '    print("maybe")',
    "else:",
    '    print("no")',
    "",
  ].join("\n");
  const { code } = translate(src, python, php);

  test("emits idiomatic PHP", () => {
    expect(code).toContain("<?php");
    expect(code).toContain("class Point");
    expect(code).toContain("public int $x");
    expect(code).toContain("function add(int $a, int $b): int");
    expect(code).toContain("$total = ($a + $b);");
    expect(code).toContain('echo "hi {$total}"');
    expect(code).toContain("return $total;");
    expect(code).toContain("$xs = [1, 2, 3];");
    expect(code).toContain('$m = ["a" => 1];');
    expect(code).toContain("foreach ($xs as $x)");
    expect(code).toContain("for ($i = 0; $i < 3; $i++)");
    expect(code).toContain("elseif ($m)");
  });
});

describe("PHP -> TypeScript", () => {
  const src = [
    "<?php",
    "class Point {",
    "  public int $x;",
    "  public $y;",
    "}",
    "function add($a, $b) {",
    "  $total = $a + $b;",
    '  $name = "world";',
    '  echo "hi $name";',
    '  $m = ["a" => 1];',
    "  $xs = [1, 2];",
    "  foreach ($xs as $x) { echo $x; }",
    "  if ($total > 10) { return $total; }",
    "  elseif ($total > 0) { return 1; }",
    "  else { return 0; }",
    "}",
    "",
  ].join("\n");
  const { code } = translate(src, php, typescript);

  test("lifts $vars, echo, foreach, map, elseif", () => {
    expect(code).toContain("interface Point");
    expect(code).toContain("x: number;");
    expect(code).toContain("function add(a: any, b: any)");
    expect(code).toContain("let total = (a + b);");
    expect(code).toContain('let name = "world";');
    expect(code).toContain("console.log(`hi ${name}`)");
    expect(code).toContain("let m = { a: 1 };");
    expect(code).toContain("for (const x of xs)");
    expect(code).toContain("console.log(x);");
    expect(code).toContain("if ((total > 0))"); // TS emitter nests else { if ... }
    expect(code).toContain("return total;");
  });

  test("<?php tag is optional; while and {$interp} lift", () => {
    const out = translate([
      "function greet($name) {",
      '  echo "hi {$name}";',
      "  $i = 0;",
      "  while ($i < 3) { $i += 1; }",
      "  return $i;",
      "}",
    ].join("\n"), php, typescript).code;
    expect(out).toContain("function greet(name: any)");
    expect(out).toContain("console.log(`hi ${name}`)");
    expect(out).toContain("while ((i < 3))");
  });

  test("promoted constructor properties become struct fields", () => {
    const { module } = php.lift(
      "<?php class Point { public function __construct(private int $x, public string $y) {} }",
    );
    const struct = module.decls.find((d) => d.kind === "struct");
    expect(struct?.kind).toBe("struct");
    if (struct?.kind === "struct")
      expect(struct.fields.map((f) => f.name)).toEqual(["x", "y"]);
  });
});

describe("TypeScript -> Ruby", () => {
  const src = [
    "interface Point { x: number; y: number; }",
    "function add(a: number, b: number): number {",
    "  const total = a + b;",
    '  const name = "world";',
    "  console.log(`hi ${name}`);",
    "  const m = { a: 1 };",
    "  const xs = [1, 2];",
    "  for (const x of xs) { console.log(x); }",
    "  if (total > 10) { return total; }",
    "  else if (total > 0) { return 1; }",
    "  else { return 0; }",
    "}",
    "",
  ].join("\n");
  const { code } = translate(src, typescript, ruby);

  test("emits idiomatic Ruby", () => {
    expect(code).toContain("class Point");
    expect(code).toContain("attr_accessor :x, :y");
    expect(code).toContain("def initialize(x, y)");
    expect(code).toContain("@x = x");
    expect(code).toContain("def add(a, b)");
    expect(code).toContain("total = (a + b)");
    expect(code).toContain('puts "hi #{name}"');
    expect(code).toContain("m = {a: 1}");
    expect(code).toContain("xs.each do |x|");
    expect(code).toContain("puts x");
    expect(code).toContain("elsif (total > 0)");
    expect(code).toContain("return total");
    expect(code).toContain("end");
  });
});

describe("Ruby -> Python", () => {
  const src = [
    "class Point",
    "  attr_accessor :x, :y",
    "end",
    "",
    "def add(a, b)",
    "  total = a + b",
    '  name = "world"',
    '  puts "hi #{name}"',
    "  m = {a: 1}",
    "  xs = [1, 2]",
    "  xs.each do |x|",
    "    puts x",
    "  end",
    "  (0...3).each do |i|",
    "    puts i",
    "  end",
    "  if total > 10",
    "    return total",
    "  elsif total > 0",
    "    return 1",
    "  else",
    "    return 0",
    "  end",
    "end",
    "",
  ].join("\n");
  const { code } = translate(src, ruby, python);

  test("lifts def/puts/each/range/hash/elsif/class", () => {
    expect(code).toContain("class Point:");
    expect(code).toContain("x: Any");
    expect(code).toContain("def add(a, b):");
    expect(code).toContain("total = (a + b)");
    expect(code).toContain('print(f"hi {name}")');
    expect(code).toContain('m = {"a": 1}');
    expect(code).toContain("for x in xs:");
    expect(code).toContain("print(x)");
    expect(code).toContain("for i in range(0, 3):");
    expect(code).toContain("return total");
  });

  test("while, rocket hash, inclusive range, implicit return", () => {
    const out = translate([
      "def double(x)",
      "  x * 2",
      "end",
      "i = 0",
      "while i < 3",
      "  i += 1",
      "end",
      'm = {:a => 1, "b" => 2}',
      "(1..3).each do |n|",
      "  puts n",
      "end",
    ].join("\n"), ruby, python).code;
    expect(out).toContain("def double(x):");
    expect(out).toContain("return (x * 2)");
    expect(out).toContain("while (i < 3):");
    expect(out).toContain('{"a": 1, "b": 2}');
    expect(out).toContain("for n in range(1, (3 + 1)):");
  });

  test("initialize @fields become struct fields", () => {
    const { module } = ruby.lift([
      "class Point",
      "  def initialize(x, y)",
      "    @x = x",
      "    @y = y",
      "  end",
      "end",
    ].join("\n"));
    const struct = module.decls.find((d) => d.kind === "struct");
    expect(struct?.kind).toBe("struct");
    if (struct?.kind === "struct")
      expect(struct.fields.map((f) => f.name)).toEqual(["x", "y"]);
  });
});

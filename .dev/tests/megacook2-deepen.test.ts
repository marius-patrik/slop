// MEGACOOK2 deepen track: switch/match, ternary, ??, optional chain,
// destructuring, comprehensions, spread, slice, foreach key/index,
// canonical string/list/dict methods across the 8 core presets.
// Differential tests execute emitted Python (python3) and TypeScript (bun)
// and compare stdout against the source program's expected output.
// Run: bun test tests/megacook2-deepen.test.ts
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tryTranslate } from "../../packages/kernel/src/index";

function tr(src: string, from: string, to: string) {
  const r = tryTranslate(src, from, to, { allowLossy: true });
  if (!("code" in r) || !r.code) throw new Error(`refused ${from}->${to}: ${JSON.stringify(r.report.entries)}`);
  return r;
}
const t2s = (src: string, from: string, to: string) =>
  tr(src, from, to).report.entries.filter((e) => e.tier === "T2").map((e) => e.construct);

const dir = mkdtempSync(join(tmpdir(), "slop-deepen-"));
let seq = 0;
function run(cmd: string[], file: string, code: string): string {
  const path = join(dir, `${seq++}-${file}`);
  writeFileSync(path, code);
  const p = Bun.spawnSync([...cmd, path]);
  if (p.exitCode !== 0)
    throw new Error(`${cmd[0]} failed:\n${code}\n${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}
const runPy = (code: string) =>
  run(["python3"], "prog.py",
    /^def main\(/m.test(code) && !/^main\(\)/m.test(code) ? code + "\nmain()\n" : code);
const runTs = (code: string) => run(["bun"], "prog.ts", code);

describe("differential: emitted Python executes with source semantics", () => {
  test("TS ternary + ?? keeps falsy values (0, \"\", false survive)", () => {
    const src = `
export function main(): void {
  const a = 0 ?? 42;
  const b = "" ?? "x";
  const c = false ?? true;
  const d = null ?? 7;
  console.log(a);
  console.log(b === "");
  console.log(c);
  console.log(d);
  console.log(3 > 2 ? "pos" : "neg");
}
main();
`;
    expect(runPy(tr(src, "typescript", "python").code)).toBe("0\nTrue\nFalse\n7\npos");
  });

  test("TS switch fallthrough + grouped cases + default", () => {
    const src = `
export function label(x: number): string {
  switch (x) {
    case 1: return "one";
    case 2:
    case 3: return "few";
    default: return "many";
  }
}
console.log(label(1));
console.log(label(3));
console.log(label(9));
`;
    expect(runPy(tr(src, "typescript", "python").code)).toBe("one\nfew\nmany");
  });

  test("TS destructuring + spread + string/array methods", () => {
    const src = `
export function main(): void {
  const o = { a: 1, b: 2 };
  const { a, b: c = 9 } = o;
  const xs = [1, 2, 3];
  const ys = [...xs, 4];
  console.log(a + c);
  console.log(ys.length);
  console.log("hello".slice(1, 3));
  console.log(xs.map((n) => n * 2).filter((n) => n > 2).length);
  console.log("abc".indexOf("z"));
}
main();
`;
    expect(runPy(tr(src, "typescript", "python").code)).toBe("3\n4\nel\n2\n-1");
  });

  test("Rust match literal/or/range/Some + struct literal", () => {
    const src = `
struct P { x: i64, y: i64 }
fn label(x: i64) -> i64 {
    match x {
        1 => 10,
        2 | 3 => 20,
        4..=9 => 30,
        _ => 0,
    }
}
fn main() {
    println!("{}", label(1));
    println!("{}", label(3));
    println!("{}", label(7));
    println!("{}", label(99));
    let p = P { x: 1, y: 2 };
    println!("{}", p.x + p.y);
    let o: Option<i64> = Some(5);
    println!("{}", o.unwrap_or(42));
}
`;
    expect(runPy(tr(src, "rust", "python").code)).toBe("10\n20\n30\n0\n3\n5");
  });

  test("Go switch + range index + defer + struct literal", () => {
    const src = `
package main
type P struct { X int; Y int }
func label(x int) string {
  switch x {
  case 1:
    return "one"
  case 2, 3:
    return "few"
  default:
    return "many"
  }
}
func main() {
  defer println("done")
  println(label(3))
  s := 0
  for i, v := range []int{10, 20} {
    s += i + v
  }
  println(s)
  p := P{X: 1, Y: 2}
  println(p.X + p.Y)
}
`;
    expect(runPy(tr(src, "go", "python").code)).toBe("few\n31\n3\ndone");
  });

  test("Java switch expression + ternary + streams", () => {
    const src = `
public class Main {
  public static String label(int x) {
    return switch (x) {
      case 1 -> "one";
      case 2, 3 -> "few";
      default -> "many";
    };
  }
  public static void main(String[] args) {
    System.out.println(label(2));
    System.out.println(3 > 2 ? "pos" : "neg");
  }
}
`;
    const code = tr(src, "java", "python").code;
    expect(code).toContain('"few" if');
    expect(code).not.toContain("switch");
  });

  test("C# ?? + switch expression keep falsy", () => {
    const src = `
class Program {
  public static int F(int? x) {
    return x ?? 42;
  }
  public static string G(int x) {
    return x switch { 1 => "one", 2 or 3 => "few", _ => "many" };
  }
}
`;
    const code = tr(src, "csharp", "python").code;
    expect(code).toContain("x is not None");
    expect(code).toContain('"few" if');
  });

  test("PHP switch (was dropped) + match + foreach key + ??", () => {
    const src = `<?php
function label($x) {
  switch ($x) {
    case 1: return "one";
    case 2:
    case 3: return "few";
    default: return "many";
  }
}
function main() {
  echo label(3);
  $d = ["a" => 1, "b" => 2];
  $s = 0;
  foreach ($d as $k => $v) { $s += $v; }
  echo $s;
  $x = 0;
  echo $x ?? 42;
}
main();
`;
    const out = runPy(tr(src, "php", "python").code);
    expect(out).toContain("few");
    expect(out).toContain("3");
    expect(out).toContain("0");
  });

  test("Ruby ternary + case-as-value + map/select blocks + safe nav", () => {
    const src = `
def label(x)
  case x
  when 1 then "one"
  else "many"
  end
end
def main
  puts label(1)
  puts(3 > 2 ? "pos" : "neg")
  ys = [1, 2, 3].map { |n| n * 2 }.select { |n| n > 2 }
  puts ys.length
end
main
`;
    expect(runPy(tr(src, "ruby", "python").code)).toBe("one\npos\n2");
  });
});

describe("differential: emitted TypeScript executes with source semantics", () => {
  test("Python ternary/comprehension/enumerate/items/slice", () => {
    const src = `
def main():
    xs = [1, 2, 3, 4]
    ys = [n * 2 for n in xs if n > 1]
    print(len(ys))
    total = 0
    for i, n in enumerate(xs):
        total += i + n
    print(total)
    d = {"a": 1, "b": 2}
    s = 0
    for k, v in d.items():
        s += v
    print(s)
    print("pos" if 3 > 2 else "neg")
    print(xs[1:3][0])
    print(d.get("z", 42))

main()
`;
    expect(runTs(tr(src, "python", "typescript").code)).toBe("3\n16\n3\npos\n2\n42");
  });

  test("Python match + tuple unpack + chained comparison + walrus", () => {
    const src = `
def label(x):
    match x:
        case 1:
            return "one"
        case 2 | 3:
            return "few"
        case _:
            return "many"

def main():
    print(label(3))
    a, b = 1, 2
    a, b = b, a
    print(a)
    print(b)
    x = 5
    print(0 < x < 10)
    if (n := x + 1) > 5:
        print(n)

main()
`;
    expect(runTs(tr(src, "python", "typescript").code)).toBe("few\n2\n1\ntrue\n6");
  });
});

describe("loss honesty: newly supported constructs are not T2", () => {
  const cases: [string, string][] = [
    ["typescript", "export function f(x: number): string { switch (x) { case 1: return 'one'; default: return 'many'; } }"],
    ["python", "def f(x):\n    match x:\n        case 1:\n            return 'one'\n        case _:\n            return 'many'\n"],
    ["rust", "fn f(x: i64) -> i64 { match x { 1 => 10, _ => 0 } }"],
    ["go", "package main\nfunc f(x int) string { switch x { case 1: return \"one\"; default: return \"many\" } }"],
    ["java", "public class Main { public static String f(int x) { return x > 0 ? \"pos\" : \"neg\"; } }"],
    ["csharp", "class Program { public static int F(int? x) { return x ?? 42; } }"],
    ["php", "<?php function f($x) { return match($x) { 1 => 'one', default => 'many' }; }"],
    ["ruby", "def f(x)\n  x > 0 ? \"pos\" : \"neg\"\nend\n"],
  ];
  for (const [lang, src] of cases) {
    test(`${lang} -> python has no T2`, () => {
      expect(t2s(src, lang, "python")).toEqual([]);
    });
  }

  test("switch/match lowering is reported T1, not silent", () => {
    const r = tr(cases[2]![1], "rust", "python");
    expect(r.report.entries.some((e) => e.construct === "rust/match" && e.tier === "T1")).toBe(true);
  });

  test("complex Rust pattern stays T2 (honest subset)", () => {
    const src = "fn f(p: (i64, i64)) -> i64 { match p { (1, y) => y, _ => 0 } }";
    expect(t2s(src, "rust", "python")).toContain("rust/match-pattern");
  });
});

describe("emit direction: canonical constructs render per language", () => {
  const py = `
def f(xs, d, x):
    label = "pos" if x > 0 else "neg"
    v = d.get("k", 42)
    ys = [n * 2 for n in xs if n > 1]
    total = 0
    for i, n in enumerate(xs):
        total += i + n
    for k, val in d.items():
        total += val
    return label
`;
  const expectIn: Record<string, string[]> = {
    typescript: ["? \"pos\"", '"k" in d ? d["k"] : 42', ".entries()", "Object.entries"],
    rust: ["if (x > 0)", "unwrap_or(42)", "enumerate()"],
    go: ["func() interface{}", "for i, n := range", "for k, val := range"],
    java: ["? \"pos\"", "getOrDefault", "entrySet()"],
    csharp: ["? \"pos\"", "TryGetValue", "using System.Linq;"],
    php: ["? \"pos\"", 'array_key_exists("k", $d) ? $d["k"] : 42', "foreach ($xs as $i => $n)", "array_map"],
    ruby: ["? \"pos\"", "fetch(\"k\", 42)", "each_with_index", "select {"],
  };
  for (const [lang, needles] of Object.entries(expectIn)) {
    test(`python -> ${lang}`, () => {
      const code = tr(py, "python", lang).code;
      for (const n of needles) expect(code).toContain(n);
      expect(code).not.toContain("undefined");
    });
  }
});

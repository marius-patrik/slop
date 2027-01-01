// MEGACOOK track C: deepened subsets — classes/OOP, async/await, generics,
// exceptions, modules/imports, string methods, collections across
// TS/Python/Rust/Go/Java/C#/PHP/Ruby/Kotlin/Swift + known-bug regressions.
import { describe, expect, test } from "bun:test";
import { listPresets, translate, tryTranslate } from "../../packages/kernel/src/index";

const lossy = (src: string, from: string, to: string) =>
  translate(src, from, to, { allowLossy: true });

const TS_POINT = `class Point {
  x: number;
  constructor(x: number) { this.x = x; }
  greet(): string { return "hi"; }
}
const p = new Point(1);
console.log(p.greet());`;

describe("known bugs", () => {
  test("TS new X() survives lift+emit, lowers to call in Python", () => {
    expect(lossy("const x = new Date();\n", "typescript", "typescript").code)
      .toContain("new Date()");
    expect(lossy("const p = new Point(1);\n", "typescript", "python").code)
      .toContain("p = Point(1)");
  });

  test("bool print is true/false in C and Perl, never 1/0", () => {
    const src = "print(True)\nprint(False)\nprint(1 < 2)\n";
    const c = lossy(src, "python", "c").code;
    expect(c).toContain('"true"');
    expect(c).toContain('"false"');
    expect(c).not.toContain("%d");
    const pl = lossy(src, "python", "perl").code;
    expect(pl).toContain('"true"');
    expect(pl).toContain('"false"');
  });

  test("python split _main becomes exactly one C main and one Go main", () => {
    const src = "print(1)\n\ndef f():\n    return 2\n\nprint(f())\n";
    const c = lossy(src, "python", "c").code;
    expect(c.match(/int main/g)?.length).toBe(1);
    const go = lossy(src, "python", "go").code;
    expect(go.match(/func main/g)?.length).toBe(1);
  });
});

describe("classes/OOP across the ten", () => {
  test("TS class -> Python class with __init__/self", () => {
    const code = lossy(TS_POINT, "typescript", "python").code;
    expect(code).toContain("class Point:");
    expect(code).toContain("def __init__(self, x");
    expect(code).toContain("self.x = x");
    expect(code).toContain("p = Point(1)");
  });

  test("Python class -> TS class with constructor/new", () => {
    const src = `class Point:
    def __init__(self, x: int):
        self.x = x
    def greet(self) -> str:
        return "hi"
p = Point(1)
print(p.greet())
`;
    const code = lossy(src, "python", "typescript").code;
    expect(code).toContain("class Point");
    expect(code).toContain("constructor(x: number)");
    expect(code).toContain("this.x = x");
    expect(code).toContain("new Point(1)");
  });

  test("Java class + try -> Python; TS class -> Java sibling class", () => {
    const java = `class Point {
  int x;
  Point(int x) { this.x = x; }
  String greet() { return "hi"; }
}
class Main {
  public static void main(String[] args) {
    try { System.out.println(new Point(1).greet()); }
    catch (Exception e) { System.out.println(e); }
    finally { System.out.println("done"); }
  }
}`;
    const py = lossy(java, "java", "python").code;
    expect(py).toContain("class Point:");
    expect(py).toContain("try:");
    expect(py).toContain("except");
    expect(py).toContain("finally:");
    const back = lossy(TS_POINT, "typescript", "java").code;
    expect(back).toContain("class Point");
    expect(back).toContain("new Point(1)");
  });

  test("C# class -> TS; TS async/generic -> C# Task<T> once", () => {
    const cs = `class Point {
  public int X;
  public Point(int x) { X = x; }
  public string Greet() { return "hi"; }
}`;
    expect(lossy(cs, "csharp", "typescript").code).toContain("class Point");
    const back = lossy(
      "async function f(): Promise<number> { return await g(); }\n" +
      "function id<T>(x: T): T { return x; }\n",
      "typescript", "csharp").code;
    expect(back).toContain("Task<double>");
    expect(back).not.toContain("Task<Task");
    expect(back).toContain("id<T>");
  });

  test("PHP/Ruby classes -> TS; TS class -> PHP/Ruby", () => {
    const php = `<?php
class Point {
  public $x;
  public function __construct($x) { $this->x = $x; }
  public function greet() { return "hi"; }
}
$p = new Point(1);
echo $p->greet();`;
    expect(lossy(php, "php", "typescript").code).toContain("class Point");
    expect(lossy(TS_POINT, "typescript", "php").code).toContain("new Point(1)");

    const ruby = `class Point
  def initialize(x)
    @x = x
  end
  def greet
    "hi"
  end
end
p = Point.new(1)
puts p.greet`;
    const ts = lossy(ruby, "ruby", "typescript").code;
    expect(ts).toContain("class Point");
    expect(ts).toContain("new Point(1)");
    expect(lossy(TS_POINT, "typescript", "ruby").code).toContain("Point.new(1)");
  });

  test("Go receiver methods -> TS class; TS class -> Go struct+methods", () => {
    const go = `package main
type Point struct { X int }
func (p *Point) Greet() string { return "hi" }
func main() { p := &Point{X: 1}; println(p.Greet()) }`;
    expect(lossy(go, "go", "typescript").code).toContain("class Point");
    const back = lossy(TS_POINT, "typescript", "go").code;
    expect(back).toContain("type Point struct");
    expect(back).toContain("func (this *Point) greet()");
  });

  test("Rust impl -> TS class; TS class -> Rust struct+impl+Self", () => {
    const rust = `struct Point { x: i64 }
impl Point { fn greet(&self) -> String { "hi".to_string() } }
fn main() { let p = Point { x: 1 }; println!("{}", p.greet()); }`;
    expect(lossy(rust, "rust", "typescript").code).toContain("class Point");
    const back = lossy(TS_POINT, "typescript", "rust").code;
    expect(back).toContain("impl Point");
    expect(back).toContain("Self { x: x }");
    expect(back).toContain("Point::new(1)");
  });

  test("Kotlin/Swift classes -> TS; TS class -> Kotlin/Swift", () => {
    const kt = `class Point(val x: Int) { fun greet(): String { return "hi" } }
fun main() { val p = Point(1); println(p.greet()) }`;
    expect(lossy(kt, "kotlin", "typescript").code).toContain("class Point");
    expect(lossy(TS_POINT, "typescript", "kotlin").code).toContain("class Point");

    const sw = `class Point { var x: Int; init(x: Int) { self.x = x }; func greet() -> String { return "hi" } }
let p = Point(x: 1)
print(p.greet())`;
    expect(lossy(sw, "swift", "typescript").code).toContain("class Point");
    const back = lossy(TS_POINT, "typescript", "swift").code;
    expect(back).toContain("init(x: Double)");
    expect(back).toContain("self.x = x");
  });
});

describe("exceptions, generics, async, imports", () => {
  test("try/catch/finally + throw round-trip TS<->Python", () => {
    const ts = `try { f(); } catch (e) { console.log(e); } finally { console.log("done"); }
throw new Error("x");`;
    const py = lossy(ts, "typescript", "python").code;
    expect(py).toContain("try:");
    expect(py).toContain("finally:");
    expect(py).toContain("raise");
    const back = lossy(
      "try:\n    f()\nexcept Exception as e:\n    print(e)\nfinally:\n    print('done')\n",
      "python", "typescript").code;
    expect(back).toContain("try {");
    expect(back).toContain("catch");
    expect(back).toContain("finally");
  });

  test("generics: TS/Python/Java/Go/Rust/Kotlin/Swift keep type params", () => {
    expect(lossy("function id<T>(x: T): T { return x; }\n", "typescript", "python").code)
      .toContain("def id[T]");
    expect(lossy("def id[T](x: T) -> T:\n    return x\n", "python", "typescript").code)
      .toContain("id<T>");
    expect(lossy("package main\nfunc id[T any](x T) T { return x }\n", "go", "typescript").code)
      .toContain("id<T>");
    expect(lossy("fn id<T>(x: T) -> T { x }\n", "rust", "typescript").code)
      .toContain("id<T>");
    expect(lossy("func id<T>(_ x: T) -> T { return x }\n", "swift", "python").code)
      .toContain("def id[T]");
    expect(lossy("function id<T>(x: T): T { return x; }\n", "typescript", "kotlin").code)
      .toContain("<T>");
  });

  test("async: TS Promise unwraps; Kotlin suspend; Swift async", () => {
    const py = lossy(
      "async function f(): Promise<number> { return await g(); }\n",
      "typescript", "python").code;
    expect(py).toContain("async def f");
    expect(py).not.toContain("Promise");
    expect(lossy("async function f(): Promise<number> { return await g(); }\n",
      "typescript", "kotlin").code).toContain("suspend fun f");
    expect(lossy("async function f(): Promise<number> { return await g(); }\n",
      "typescript", "swift").code).toContain("async");
  });

  test("imports keep aliases/namespace", () => {
    const ts = `import { readFile as rf } from "fs";
import * as path from "path";
console.log(rf, path);`;
    const back = lossy(ts, "typescript", "typescript").code;
    expect(back).toContain("readFile as rf");
    expect(back).toContain("* as path");
    const py = lossy("from os import path as p\nimport sys\nprint(p, sys)\n",
      "python", "python").code;
    expect(py).toContain("path as p");
  });
});

describe("string methods + collections canonicalisation", () => {
  test("Go strings.* / append -> canonical; TS push -> Go assign-append", () => {
    const go = `package main
import "strings"
func main() {
  s := strings.Split("a,b", ",")
  t := strings.ToUpper(strings.TrimSpace(" x "))
  xs := []int{1, 2}
  xs = append(xs, 3)
  println(s[0], t, xs[2])
}`;
    const py = lossy(go, "go", "python").code;
    expect(py).toContain('"a,b".split(",")');
    expect(py).toContain("xs.append(3)");
    expect(py).not.toContain("xs = xs.append");
    const back = lossy("const xs = [1, 2];\nxs.push(3);\nconsole.log(xs[2]);\n",
      "typescript", "go").code;
    expect(back).toContain("xs = append(xs, 3)");
  });

  test("PHP explode/strtoupper/array_push and Ruby upcase/strip/push", () => {
    const php = `<?php
$s = explode(",", "a,b");
$t = strtoupper(trim(" x "));
$xs = [1, 2];
array_push($xs, 3);
echo $t;`;
    const py = lossy(php, "php", "python").code;
    expect(py).toContain('"a,b".split(",")');
    expect(py).toContain("xs.append(3)");

    const ruby = `s = "a,b".split(",")
t = " x ".strip.upcase
xs = [1, 2]
xs.push(3)
puts t`;
    const py2 = lossy(ruby, "ruby", "python").code;
    expect(py2).toContain("xs.append(3)");
  });

  test("TS string methods -> Python/Go/Kotlin spellings", () => {
    const ts = `const s = "a,b".split(",");
const t = " x ".trim().toUpperCase();
console.log(s, t);`;
    expect(lossy(ts, "typescript", "python").code).toContain(".strip().upper()");
    expect(lossy(ts, "typescript", "go").code).toContain("strings.Split");
    expect(lossy(ts, "typescript", "kotlin").code).toContain(".uppercase()");
  });
});

describe("all 93 presets: class/try/new never crash or emit undefined", () => {
  test("sweep TS class+try+throw+generics+async to every preset (213+ now)", () => {
    const src = `${TS_POINT}
function id<T>(v: T): T { return v; }
async function f(): Promise<number> { return await g(); }
try { console.log(p.greet()); } catch (e) { console.log(e); } finally { console.log("done"); }
throw new Error("x");`;
    const presets = listPresets();
    expect(presets.length).toBeGreaterThanOrEqual(93); // runtime spec tests may add
    for (const preset of presets) {
      const r = tryTranslate(src, "typescript", preset.name, { allowLossy: true });
      if ("refused" in r) throw new Error(`${preset.name}: refused even allowLossy`);
      // template/esoteric presets T2-refuse code modules; empty allowLossy
      // output is fine there, never for T0/T1.
      if (r.report.tier !== "T2") expect(r.code.length).toBeGreaterThan(0);
      // `undefined` is a real keyword in Zig/Haskell/etc, but a lowered
      // `p = undefined` means the new-expression was silently dropped.
      expect(r.code).not.toMatch(/=\s*undefined\s*[;\n]/);
    }
  });
});

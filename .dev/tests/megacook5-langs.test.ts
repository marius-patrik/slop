// MEGACOOK5 track D: try/catch/finally (multi-catch), class/record/
// interface/enum (explicit values), async, nested defs/type markers in
// the hand-written presets. Contract: own emit -> lift is T2-free and
// marker-free for the combined module (cpp async/await stays declared
// T2); source lifts keep interface names/signatures, enum values as
// Name_Variant consts, and every catch clause in catches[].
// Run: bun test tests/megacook5-langs.test.ts
import { describe, expect, test } from "bun:test";
import { getPreset } from "../../packages/kernel/src/index";
import type { Module } from "../../packages/kernel/src/ir";

const name = (n: string) => ({ kind: "name" as const, name: n });
const int = (v: number) => ({ kind: "int" as const, value: v });
const str = (v: string) => ({ kind: "string" as const, value: v });
const t2 = (l: { entries: { tier: string; construct: string }[] }) =>
  l.entries.filter((e) => e.tier === "T2").map((e) => e.construct);

// interface-class + enum + async fn with multi-catch try/finally/await
// + nested class/enum markers.
const MOD: Module = { decls: [
  { kind: "class", name: "Shape",
    fields: [{ name: "area", type: { kind: "float" } }],
    methods: [{ name: "draw", params: [], ret: { kind: "void" }, body: [] }],
    exported: true },
  { kind: "enum", name: "Dir", variants: ["Up", "Down"], exported: true },
  { kind: "fn", name: "calc", params: [{ name: "x", type: { kind: "int" } }],
    ret: { kind: "int" }, async: true, body: [
      { kind: "let", name: "y", mutable: true, init: int(0) },
      { kind: "try",
        body: [{ kind: "assign", target: name("y"), op: "=",
          value: { kind: "await", expr: { kind: "call",
            callee: name("fetch"), args: [name("x")] } } }],
        catchName: "e", catchType: "Error",
        catchBody: [{ kind: "assign", target: name("y"), op: "=",
          value: int(-1) }],
        catches: [
          { name: "e", type: "Error", body: [{ kind: "assign",
            target: name("y"), op: "=", value: int(-1) }] },
          { name: "e2", type: "RangeError", body: [{ kind: "assign",
            target: name("y"), op: "=", value: int(-2) }] },
        ],
        finallyBody: [{ kind: "expr", expr: { kind: "call",
          callee: name("print"), args: [name("y")] } }] },
      { kind: "expr", expr: { kind: "call", callee: name("__class"), args: [
        str("Inner"), str(""),
        { kind: "map", entries: [{ key: str("get"), value:
          { kind: "lambda", params: [], body: [{ kind: "return",
            value: int(1) }] } }] },
        { kind: "map", entries: [] }] } },
      { kind: "expr", expr: { kind: "call", callee: name("__enum"), args: [
        str("Kind"),
        { kind: "map", entries: [
          { key: str("A"), value: int(3) },
          { key: str("B"), value: { kind: "null" } }] }] } },
      { kind: "return", value: name("y") },
    ] },
] };

describe("own emit -> lift T2-free, no marker leak", () => {
  for (const lang of ["typescript", "javascript", "java", "csharp", "php",
      "ruby", "rust", "dart", "scala", "go", "python", "perl", "ocaml"]) {
    test(lang, () => {
      const p = getPreset(lang);
      const e = p.emit(MOD);
      expect(t2(e.losses)).toEqual([]);
      expect(e.code).not.toMatch(/__class|__interface|__enum/);
      const l = p.lift(e.code);
      expect(t2(l.losses)).toEqual([]);
    });
  }
  test("cpp: async/await declared T2, relift T2-free, no leak", () => {
    const p = getPreset("cpp");
    const e = p.emit(MOD);
    expect(t2(e.losses).sort()).toEqual(["cpp/async-fn", "cpp/await"]);
    expect(e.code).not.toMatch(/__class|__interface|__enum/);
    expect(t2(p.lift(e.code).losses)).toEqual([]);
  });
});

const findTry = (mod: Module): any => {
  let found: any;
  const walk = (n: any) => {
    if (!n || typeof n !== "object" || found) return;
    if (n.kind === "try") { found = n; return; }
    Object.values(n).forEach(walk);
  };
  walk(mod);
  return found;
};
const consts = (mod: Module) => Object.fromEntries(mod.decls
  .filter((d) => d.kind === "const")
  .map((d: any) => [d.name, d.value?.value]));
const decl = (mod: Module, kind: string, name: string): any =>
  mod.decls.find((d: any) => d.kind === kind && d.name === name);

describe("source lift: interface/enum values/multi-catch/async", () => {
  test("typescript interface + enum values", () => {
    const { module, losses } = getPreset("typescript").lift(
      "interface Shape { area: number; draw(): void; }\n" +
      "enum Dir { Up = 5, Down = 9 }\n");
    expect(t2(losses)).toEqual([]);
    expect(decl(module, "class", "Shape").methods.map((m: any) => m.name))
      .toEqual(["draw"]);
    expect(consts(module)).toMatchObject({ Dir_Up: 5, Dir_Down: 9 });
  });
  test("java interface + enum ctor values + multi-catch", () => {
    const { module, losses } = getPreset("java").lift(
      "interface Shape { double area(); void draw(); }\n" +
      "enum Dir { UP(5), DOWN(9) }\n" +
      "class Main { static int f(int x) { try { return g(x); } " +
      "catch (IllegalStateException e) { return -1; } " +
      "catch (IllegalArgumentException e) { return -2; } " +
      "finally { System.out.println(x); } } }\n");
    expect(t2(losses)).toEqual([]);
    expect(decl(module, "class", "Shape").methods).toHaveLength(2);
    expect(consts(module)).toMatchObject({ Dir_UP: 5, Dir_DOWN: 9 });
    expect(findTry(module).catches).toHaveLength(2);
    expect(findTry(module).finallyBody).toBeTruthy();
  });
  test("csharp interface property + enum values", () => {
    const { module, losses } = getPreset("csharp").lift(
      "interface Shape { double Area { get; } void Draw(); }\n" +
      "enum Dir { Up = 5, Down = 9 }\n");
    expect(t2(losses)).toEqual([]);
    expect(decl(module, "class", "Shape").fields.map((f: any) => f.name))
      .toEqual(["Area"]);
    expect(consts(module)).toMatchObject({ Dir_Up: 5, Dir_Down: 9 });
  });
  test("php interface + backed enum + union catch", () => {
    const { module, losses } = getPreset("php").lift(
      "<?php interface Shape { public function draw(); } " +
      "enum Dir: int { case Up = 5; case Down = 9; } " +
      "function f($x) { try { return g($x); } " +
      "catch (RuntimeException|LogicException $e) { return -1; } }\n");
    expect(t2(losses)).toEqual([]);
    expect(decl(module, "class", "Shape").methods).toHaveLength(1);
    expect(consts(module)).toMatchObject({ Dir_Up: 5, Dir_Down: 9 });
    expect(findTry(module).catches).toHaveLength(2);
  });
  test("ruby multi-rescue", () => {
    const { module, losses } = getPreset("ruby").lift(
      "def f(x)\n  begin\n    g(x)\n  rescue ArgumentError => e\n" +
      "    -1\n  rescue TypeError\n    -2\n  ensure\n    puts x\n  end\nend\n");
    expect(t2(losses)).toEqual([]);
    expect(findTry(module).catches).toHaveLength(2);
    expect(findTry(module).finallyBody).toBeTruthy();
  });
  test("rust trait + discriminants + async/await T1", () => {
    const { module, losses } = getPreset("rust").lift(
      "trait Shape { fn area(&self) -> f64; }\n" +
      "enum Dir { Up = 5, Down = 9 }\n" +
      "async fn f(x: i32) -> i32 { g(x).await }\n");
    expect(t2(losses)).toEqual([]);
    expect(decl(module, "class", "Shape").methods).toHaveLength(1);
    expect(consts(module)).toMatchObject({ Dir_Up: 5, Dir_Down: 9 });
    expect(decl(module, "fn", "f").async).toBe(true);
  });
  test("go interface (multiline, embedded)", () => {
    const { module, losses } = getPreset("go").lift(
      "package main\ntype Shape interface {\n Area() float64\n Draw()\n}\n");
    expect(t2(losses)).toEqual([]);
    expect(decl(module, "class", "Shape").methods.map((m: any) => m.name))
      .toEqual(["Area", "Draw"]);
  });
  test("cpp try/multi-catch/throw/enum values", () => {
    const { module, losses } = getPreset("cpp").lift(
      "enum Dir { Up = 5, Down = 9 };\n" +
      "int f(int x) { try { return g(x); } " +
      "catch (std::exception& e) { return -1; } " +
      "catch (...) { return -2; } }\n");
    expect(t2(losses)).toEqual([]);
    expect(consts(module)).toMatchObject({ Dir_Up: 5, Dir_Down: 9 });
    expect(findTry(module).catches).toHaveLength(2);
  });
  test("python Enum values, multi-except, ellipsis body", () => {
    const { module, losses } = getPreset("python").lift(
      "from enum import Enum\nclass Dir(Enum):\n    Up = 5\n    Down = 9\n" +
      "def f(x):\n    try:\n        return g(x)\n" +
      "    except ValueError as e:\n        return -1\n" +
      "    except KeyError:\n        return -2\n" +
      "    finally:\n        print(x)\n" +
      "def h(self): ...\n");
    expect(t2(losses)).toEqual([]);
    expect(consts(module)).toMatchObject({ Dir_Up: 5, Dir_Down: 9 });
    expect(findTry(module).catches).toHaveLength(2);
    expect(findTry(module).finallyBody).toBeTruthy();
  });
  test("dart abstract class + async/try/on/finally", () => {
    const { module, losses } = getPreset("dart").lift(
      "abstract class Shape { double area(); }\n" +
      "Future<int> f(int x) async { try { return await g(x); } " +
      "on StateError catch (e) { return -1; } " +
      "finally { print(x); } }\n");
    expect(t2(losses)).toEqual([]);
    expect(decl(module, "class", "Shape")).toBeTruthy();
    expect(decl(module, "fn", "f").async).toBe(true);
    expect(findTry(module).catchType).toBe("StateError");
  });
  test("scala trait + try/catch case/finally", () => {
    const { module, losses } = getPreset("scala").lift(
      "trait Shape { def area(): Double }\n" +
      "def f(x: Int): Int = try { g(x) } " +
      "catch { case e: IllegalStateException => -1 " +
      "case e2: IllegalArgumentException => -2 } " +
      "finally { println(x) }\n");
    expect(t2(losses)).toEqual([]);
    expect(decl(module, "class", "Shape")).toBeTruthy();
    expect(findTry(module).catches).toHaveLength(2);
    expect(findTry(module).finallyBody).toBeTruthy();
  });
  test("perl eval/if($@) try, die throw", () => {
    const { module, losses } = getPreset("perl").lift(
      "sub f { my ($x) = @_; my $y = 0; " +
      "eval { $y = 10 / $x; }; if ($@) { $y = -1; } return $y; }\n");
    expect(t2(losses)).toEqual([]);
    expect(findTry(module)).toBeTruthy();
  });
  test("ocaml try/with multi-arm, raise", () => {
    const { module, losses } = getPreset("ocaml").lift(
      "let f x = try 10 / x with Division_by_zero -> -1 " +
      "| Failure msg -> -2\n");
    expect(t2(losses)).toEqual([]);
    expect(findTry(module).catches).toHaveLength(2);
  });
});

// MEGACOOK6 langs deepen: constructs that were T2/crash/silent-drop now
// lower T1 (named delta) or exactly; own emit -> relift stays T2-free.
// Still-T2 constructs remain named refusals, never crashes.
describe("MEGACOOK6 deepenings", () => {
  const t1 = (l: { entries: { tier: string; construct: string }[] }) =>
    l.entries.filter((e) => e.tier === "T1").map((e) => e.construct);
  const liftOk = (lang: string, src: string, constructs: string[] = []) => {
    const preset = getPreset(lang);
    const { module, losses } = preset.lift(src);
    expect(t2(losses)).toEqual([]);
    for (const c of constructs) expect(t1(losses)).toContain(c);
    const emitted = preset.emit(module);
    expect(t2(preset.lift(emitted.code).losses)).toEqual([]);
    return { module, losses, code: emitted.code };
  };

  test("typescript: type alias / #private / label / generator", () => {
    liftOk("typescript",
      "type ID = string | number;\ntype Point = { x: number; y: number };\n" +
      "class C { #secret = 1; get() { return this.#secret; } }\n" +
      "function* gen() { yield 1; }\n" +
      "function f(xs: number[]) { outer: for (const x of xs) { break outer; } }",
      ["typescript/union", "typescript/private-name", "typescript/label",
       "typescript/generator"]);
  });
  test("python: semicolons / type alias / union", () => {
    liftOk("python",
      "x = 1; y = 2\ntype ID = int\ndef f(v: int | str):\n    a = 1; b = 2\n    return a + b\n",
      ["python/union"]);
  });
  test("rust: tuple/struct/slice destructure + enumerate", () => {
    liftOk("rust",
      "fn f(xs: Vec<i32>) -> i32 {\n" +
      "  let (a, mut b) = (1, 2);\n" +
      "  let [first, ..rest] = xs;\n" +
      "  let mut total = a + b + first;\n" +
      "  for (i, v) in xs.iter().enumerate() { total += v; }\n" +
      "  total\n}",
      ["rust/destructure"]);
  });
  test("go: variadic spread + type switch", () => {
    liftOk("go",
      "package main\nfunc sum(xs ...int) int { return len(xs) }\n" +
      "func f(xs []int, x interface{}) int {\n" +
      "  n := sum(xs...)\n" +
      "  switch v := x.(type) {\n" +
      "  case int: return n + v\n" +
      "  case string: return n\n" +
      "  default: return 0\n  }\n}",
      ["go/variadic-spread", "go/type-switch"]);
  });
  test("java: method references + empty interface", () => {
    liftOk("java",
      "interface Empty {}\nclass C {\n" +
      "  int f(String s) { java.util.function.ToIntFunction<String> g = String::length; return g.applyAsInt(s); }\n}",
      ["java/method-reference"]);
  });
  test("php: heredoc + spaceship", () => {
    liftOk("php",
      "<?php\n$s = <<<EOT\nhello $name\nEOT;\n" +
      "function cmp($a, $b) { return $a <=> $b; }",
      ["php/heredoc", "php/spaceship"]);
  });
  test("ruby: parallel assignment swap + splat", () => {
    liftOk("ruby",
      "a = 1\nb = 2\na, b = b, a\nfirst, *rest = [1, 2, 3]\n" +
      "head, *mid, tail = [1, 2, 3, 4]\n");
  });
  test("dart: ternary/switch/collection/mixin/factory/pattern", () => {
    liftOk("dart",
      "mixin M { void hi() {} }\n" +
      "class A with M { int x = 0; factory A.make() => A(); }\n" +
      "int f(bool c) => c ? 1 : 2;\n" +
      "void main() {\n  var ys = [1, 2];\n  var xs = [...ys, 3];\n" +
      "  var (a, b) = (1, 2);\n" +
      "  switch (a) { case 1: print(a); break; default: print(0); }\n}");
  });
  test("scala: match/placeholder/if-expr/for-guard/pattern", () => {
    liftOk("scala",
      "def f(x: Int): Int = x match { case 1 => 2; case n if n > 0 => n; case _ => 0 }\n" +
      "val doubled = List(1, 2).map(_ * 2)\n" +
      "val y = if (true) 1 else 2\n" +
      "def g(): Int = { val (a, b) = (1, 2); a + b }");
  });
  test("perl: regex/subst/heredoc/bless/package/while-decl", () => {
    liftOk("perl",
      "package Foo;\nmy $x = \"abc123\";\n" +
      "if ($x =~ /(\\d+)/) { print \"yes\\n\"; }\n" +
      "$x =~ s/\\d+/N/g;\n" +
      "sub new { my ($class) = @_; return bless {}, $class; }\n" +
      "while (my $line = <STDIN>) { chomp $line; print $line; }",
      ["perl/regex", "perl/bless", "perl/package", "perl/while-decl"]);
    liftOk("perl", "my $s = <<EOF;\nhello $name\nEOF\nprint $s;",
      ["perl/heredoc"]);
  });
  test("ocaml: match/function/cons/module/labeled/downto", () => {
    liftOk("ocaml",
      "let f x = match x with | 0 -> \"zero\" | n when n > 0 -> \"pos\" | _ -> \"neg\"\n" +
      "let g = function | [] -> 0 | head :: tail -> head\n" +
      "let xs = 1 :: 2 :: []\n" +
      "module M = struct let double x = x * 2 end\n" +
      "let greet ~name ~age = name\n" +
      "let a = greet ~name:\"bob\" ~age:3\n" +
      "let () = for i = 10 downto 1 do print_int i done",
      ["ocaml/match", "ocaml/cons", "ocaml/module", "ocaml/labeled-arg",
       "ocaml/downto"]);
  });
  test("c: switch fallthrough / ternary / union / variadic / fn-pointer", () => {
    const { code } = liftOk("c",
      "union U { int i; float f; };\n" +
      "int f(int x) { switch (x) { case 1: x += 10; case 2: x += 1; break; default: x = 0; } return x > 0 ? x : 0; }\n" +
      "int sum(int n, ...) { return n; }\n" +
      "int apply(int (*cb)(int), int v) { return cb(v); }",
      ["c/switch", "c/union", "c/variadic", "c/fn-pointer"]);
    expect(code).toContain("...");
  });

  test("still T2, named, never crash", () => {
    const cases: [string, string, string][] = [
      ["rust", "fn f() -> Result<i32, String> { let x = g()?; Ok(x) }", "rust/result"],
      ["go", "package main\nfunc main() { go f() }", "go/goroutine"],
      ["dart", "void main() { var xs = [1]; xs..add(2); }", "dart/cascade"],
      ["scala", "given ordering: Ordering[Int] = Ordering.Int", "scala/given"],
      ["perl", "goto END; print 1; END: print 2;", "perl/goto"],
      ["ocaml", "external foo : int -> int = \"foo\"", "ocaml/external"],
      ["c", "int f(void) { goto end; end: return 1; }", "c/goto"],
    ];
    for (const [lang, src, construct] of cases) {
      const { losses } = getPreset(lang).lift(src);
      expect(t2(losses)).toContain(construct);
    }
  });
});

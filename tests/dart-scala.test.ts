import { describe, expect, test } from "bun:test";
import { translate, tryTranslate, getPreset, irHash } from "../src/index";
import { dart } from "../src/langs/dart";
import { scala } from "../src/langs/scala";

const constructs = (r: ReturnType<typeof tryTranslate>) =>
  r.report.entries.map((e) => e.construct);
const t2s = (r: ReturnType<typeof tryTranslate>) =>
  r.report.entries.filter((e) => e.tier === "T2").map((e) => e.construct);

const DART_SRC = `
import 'dart:math';
class Point {
  int x;
  int y;
  Point(this.x, this.y);
  int sum() => x + y;
}
enum Color { red, green }
int add(int a, int b) {
  var total = a + b;
  print("hi $total");
  return total;
}
void main() {
  var xs = [1, 2, 3];
  var m = {"a": 1};
  for (var x in xs) { print(x); }
  for (var i = 0; i < 3; i++) { print(i); }
  var j = 0;
  while (j < 3) { j += 1; }
  if (j > 1) { print("yes"); } else { print("no"); }
  var f = (int x) => x * 2;
  print(f(add(1, 2)));
  print(7 ~/ 2);
}
`;

const SCALA_SRC = `
import scala.math._
class Point(val x: Int, val y: Int) {
  def sum(): Int = x + y
}
enum Color { case Red, Green }
def add(a: Int, b: Int): Int = {
  val total = a + b
  println(s"hi $total")
  total
}
def main(args: Array[String]): Unit = {
  val xs = List(1, 2, 3)
  val m = Map("a" -> 1)
  for (x <- xs) { println(x) }
  for (i <- 0 until 3) { println(i) }
  var j = 0
  while (j < 3) { j += 1 }
  if (j > 1) { println("yes") } else { println("no") }
  val f = (x: Int) => x * 2
  println(f(add(1, 2)))
}
`;

const PY_SRC = [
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
  "else:",
  '    print("no")',
  "",
].join("\n");

describe("preset metadata / registration", () => {
  test("dart semantics", () => {
    expect(dart.id).toBe("lang/dart");
    expect(dart.extensions).toContain("dart");
    // int: signed 64-bit native, wraps; ~/ truncates (/ is float division,
    // reported T1 on emit); strict-bool; null; UTF-16; Future; GC
    expect(dart.semantics).toEqual({
      intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
      null: "null", string: "utf16", async: "future", memory: "gc",
    });
  });

  test("scala semantics", () => {
    expect(scala.id).toBe("lang/scala");
    expect(scala.extensions).toContain("scala");
    expect(scala.extensions).toContain("sc");
    expect(scala.semantics).toEqual({
      intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
      null: "null", string: "utf16", async: "future", memory: "gc",
    });
  });

  test("registered by name, id and extension", () => {
    expect(getPreset("dart")).toBe(dart);
    expect(getPreset("lang/dart")).toBe(dart);
    expect(getPreset("scala")).toBe(scala);
    expect(getPreset("sc")).toBe(scala);
  });
});

describe("Dart lift + emit", () => {
  test("dart -> scala", () => {
    const { code, report } = translate(DART_SRC, "dart", "scala");
    expect(code).toContain("class Point(val x: Int, val y: Int)");
    expect(code).toContain("def Point_sum(self: Point): Int");
    expect(code).toContain("return (self.x + self.y)");
    expect(code).toContain("enum Color");
    expect(code).toContain("case red, green");
    expect(code).toContain("def add(a: Int, b: Int): Int");
    expect(code).toContain('println(s"hi ${total}")');
    expect(code).toContain("var xs = List(1, 2, 3)");
    expect(code).toContain('Map("a" -> 1)');
    expect(code).toContain("for (x <- xs)");
    expect(code).toContain("for (i <- 0 until 3)");
    expect(code).toContain("while ((j < 3))");
    expect(code).toContain("var f = (x: Int) => (x * 2)");
    // ~/ is truncating integer division; Scala Int / truncates too
    expect(code).toContain("(7 / 2)");
    expect(report.entries.some((e) => e.tier === "T2")).toBe(false);
  });

  test("dart -> dart round-trip IR hash is stable", () => {
    const first = dart.lift(DART_SRC);
    const emitted = dart.emit(first.module);
    const second = dart.lift(emitted.code);
    expect(irHash(second.module)).toBe(irHash(first.module));
    expect(translate(DART_SRC, "dart", "dart").irHash).toBe(irHash(first.module));
  });

  test("named/default params, getter, static, typedef, nullable", () => {
    const src = `
      typedef F = int Function(int);
      class C {
        static int count = 0;
        int _x;
        C(this._x);
        int get x => _x;
        static int twice(int v) => v * 2;
      }
      int f({required int a, int b = 2}) => a + b;
      int? maybe(int? x) { return x ?? 0; }
      void main() { print(f(a: 1)); }
    `;
    const { code, report } = translate(src, "dart", "scala");
    expect(code).toContain("type F = (Int) => Int");
    expect(code).toContain("val C_count: Int = 0");
    expect(code).toContain("def C_x(self: C): Int");
    expect(code).toContain("def C_twice(v: Int): Int");
    expect(code).toContain("def f(a: Int, b: Int = 2): Int");
    expect(code).toContain("def maybe(x: Option[Int]): Option[Int]");
    const cs = report.entries.map((e) => e.construct);
    expect(cs).toContain("dart/named-param");
    expect(cs).toContain("dart/named-arg");
  });

  test("string interpolation, raw and triple-quoted strings", () => {
    const src = "void main() { var a = r'hi $x'; var b = '''line $a'''; print(\"v=${a.length}\"); }";
    const { code } = translate(src, "dart", "scala");
    expect(code).toContain('var a = "hi $x"');
    expect(code).toContain('s"line ${a}"');
    expect(code).toContain('println(s"v=${a.length}")');
  });
});

describe("Scala lift + emit", () => {
  test("scala -> dart", () => {
    const { code, report } = translate(SCALA_SRC, "scala", "dart");
    expect(code).toContain("class Point {");
    expect(code).toContain("int x;");
    expect(code).toContain("Point(this.x, this.y);");
    expect(code).toContain("int Point_sum(Point self)");
    expect(code).toContain("return (self.x + self.y);");
    expect(code).toContain("enum Color { Red, Green }");
    expect(code).toContain("int add(int a, int b)");
    expect(code).toContain('print("hi ${total}");');
    expect(code).toContain("final xs = [1, 2, 3];");
    expect(code).toContain('final m = {"a": 1};');
    expect(code).toContain("for (var x in xs)");
    expect(code).toContain("for (var i = 0; i < 3; i++)");
    expect(code).toContain("while ((j < 3))");
    expect(code).toContain("final f = (int x) => (x * 2);");
    expect(report.entries.some((e) => e.tier === "T2")).toBe(false);
  });

  test("scala -> scala round-trip IR hash is stable", () => {
    const first = scala.lift(SCALA_SRC);
    const emitted = scala.emit(first.module);
    const second = scala.lift(emitted.code);
    expect(irHash(second.module)).toBe(irHash(first.module));
  });

  test("case class, object, alias, Option, currying, foreach, infix", () => {
    const src = `
      case class Point(x: Int, y: Int)
      object Util {
        val limit: Int = 10
        def twice(v: Int): Int = v * 2
        def use(): Int = twice(limit)
      }
      type Names = List[String]
      def f(x: Option[Int]): Int = x.getOrElse(0)
      def add(a: Int)(b: Int = 2): Int = a + b
      def g(xs: List[Int]): Unit = {
        xs.foreach(x => println(x))
        println(xs contains 1)
      }
    `;
    const { code, report } = translate(src, "scala", "dart");
    expect(code).toContain("class Point {");
    expect(code).toContain("final int Util_limit = 10;");
    expect(code).toContain("int Util_twice(int v)");
    expect(code).toContain("return Util_twice(Util_limit);");
    expect(code).toContain("typedef Names = List<String>;");
    expect(code).toContain("int f(int? x)");
    expect(code).toContain("return (x ?? 0);");
    expect(code).toContain("int add(int a, int b = 2)");
    expect(code).toContain("for (var x in xs)");
    expect(code).toContain("print(xs.contains(1));");
    const cs = report.entries.map((e) => e.construct);
    expect(cs).toContain("scala/object");
    expect(cs).toContain("scala/currying");
    expect(cs).toContain("scala/infix");
  });

  test("inclusive range and cons", () => {
    const src = "def f(xs: List[Int]): Unit = { for (i <- 0 to 3) { println(i) }; val ys = 1 :: xs; println(ys) }";
    const { code } = translate(src, "scala", "dart");
    expect(code).toContain("for (var i = 0; i <= 3; i++)");
    expect(code).toContain("[1, ...xs]");
  });
});

describe("cross-language", () => {
  test("python -> dart", () => {
    const { code } = translate(PY_SRC, "python", "dart");
    expect(code).toContain("class Point {");
    expect(code).toContain("int x;");
    expect(code).toContain("int add(int a, int b)");
    expect(code).toContain('print("hi ${total}");');
    expect(code).toContain("var xs = [1, 2, 3];");
    expect(code).toContain('var m = {"a": 1};');
    expect(code).toContain("for (var x in xs)");
    expect(code).toContain("for (var i = 0; i < 3; i++)");
    expect(code).toContain("void main()");
  });

  test("python -> scala", () => {
    const { code } = translate(PY_SRC, "python", "scala");
    expect(code).toContain("class Point(val x: Int, val y: Int)");
    expect(code).toContain("def add(a: Int, b: Int): Int");
    expect(code).toContain('println(s"hi ${total}")');
    expect(code).toContain("var xs = List(1, 2, 3)");
    expect(code).toContain('var m = Map("a" -> 1)');
    expect(code).toContain("for (x <- xs)");
    expect(code).toContain("for (i <- 0 until 3)");
    expect(code).toContain("def main(args: Array[String]): Unit");
  });

  test("dart <-> scala agree on semantics (no semantics delta)", () => {
    const r = translate("int add(int a, int b) => a + b;", "dart", "scala");
    expect(r.code).toContain("def add(a: Int, b: Int): Int");
    expect(r.report.entries.filter((e) => e.construct.startsWith("semantics/")))
      .toEqual([]);
    const back = translate(r.code, "scala", "dart");
    expect(back.code).toContain("int add(int a, int b)");
    expect(back.irHash).toBe(r.irHash);
  });

  test("dart/scala -> python", () => {
    const d = translate("int add(int a, int b) => a + b;", "dart", "python");
    expect(d.code).toContain("def add(a: int, b: int) -> int:");
    const s = translate("def add(a: Int, b: Int): Int = a + b", "scala", "python");
    expect(s.code).toContain("def add(a: int, b: int) -> int:");
  });

  test("T1 bridges are reported, not silent", () => {
    // Dart / always yields double
    const div = tryTranslate("double f(int a, int b) => a / b;", "dart", "dart");
    expect(constructs(div)).toContain("dart/float-division");
    // Euclidean vs truncating modulo
    const mod = tryTranslate("int f(int a, int b) => a % b;", "dart", "scala");
    expect(constructs(mod)).toContain("dart/modulo");
    // inheritance dropped
    const inh = tryTranslate(
      "class A { int x; } class B extends A { int y; }", "dart", "scala");
    expect(constructs(inh)).toContain("dart/inheritance");
    // set -> array
    const set = tryTranslate("void main() { var s = {1, 2}; }", "dart", "scala");
    expect(constructs(set)).toContain("dart/set");
    // index -> apply on Scala emit
    const idx = tryTranslate("void main() { var xs = [1]; print(xs[0]); }", "dart", "scala");
    expect(constructs(idx)).toContain("scala/index-apply");
  });
});

describe("T2 refusals (native-only, never silent/crash)", () => {
  const dartT2: [string, string][] = [
    ["mixin M { void hi() {} }", "dart/mixin"],
    ["class A with M { int x; }", "dart/mixin"],
    ["void main() { var xs = [1]; xs..add(2)..add(3); }", "dart/cascade"],
    ["extension E on String { int twice() => 2; }", "dart/extension"],
    ["void main() { var ys = [1]; var xs = [...ys, 2]; }", "dart/collection-spread"],
    ["int f(bool c) => c ? 1 : 2;", "dart/ternary"],
    ["void main() { switch (1) { case 1: print(1); break; default: print(0); } }", "dart/switch"],
  ];
  for (const [src, construct] of dartT2) {
    test(`dart refuses ${construct}`, () => {
      const r = tryTranslate(src, "dart", "scala");
      expect("refused" in r && r.refused).toBe(true);
      expect(t2s(r)).toContain(construct);
    });
  }

  const scalaT2: [string, string][] = [
    ["given ordering: Ordering[Int] = Ordering.Int", "scala/given"],
    ["implicit val x: Int = 1", "scala/implicit"],
    ["inline def f(x: Int): Int = x + 1", "scala/inline"],
    ["def f(x: Int): Int = x match { case 1 => 2; case _ => 0 }", "scala/match"],
    ["def f(): Int = { val (a, b) = (1, 2); a }", "scala/pattern"],
    ["val f = List(1, 2).map(_ + 1)", "scala/placeholder"],
    ["val x = if (true) 1 else 2", "scala/if-expr"],
    ["def f[T: Ordering](x: T): T = x", "scala/context-bound"],
    ["def f(x: Int)(using y: Int): Int = x + y", "scala/using"],
    ["extension (s: String) def twice: String = s + s", "scala/extension"],
  ];
  for (const [src, construct] of scalaT2) {
    test(`scala refuses ${construct}`, () => {
      const r = tryTranslate(src, "scala", "dart");
      expect("refused" in r && r.refused).toBe(true);
      expect(t2s(r)).toContain(construct);
    });
  }

  test("async IR emits on dart (async/Future) and scala (Future def), T1", () => {
    const ts = "export async function f(url: string): Promise<string> { return await get(url); }";
    const d = tryTranslate(ts, "ts", "dart");
    expect("refused" in d && d.refused).toBe(false);
    if (!("refused" in d)) {
      expect(d.code).toContain("async");
      // await itself is stripped by core lowerModule (dart/scala not in
      // translate.ts NATIVE set yet — core track); preset emit keeps it,
      // covered in tests/megacook5-langs.test.ts
      expect(d.code).toContain("Future<String>");
    }
    const sc = tryTranslate(ts, "ts", "scala");
    expect("refused" in sc && sc.refused).toBe(false);
    if (!("refused" in sc)) expect(sc.code).toContain("Future");
  });

  test("break refuses on scala emit", () => {
    const src = "void main() { while (true) { break; } }";
    const r = tryTranslate(src, "dart", "scala");
    expect("refused" in r && r.refused).toBe(true);
    expect(t2s(r)).toContain("scala/break");
  });

  test("allowLossy emits with the T2 entries kept", () => {
    const r = translate(
      "mixin M { void hi() {} }", "dart", "python",
      { allowLossy: true });
    expect(r.report.tier).toBe("T2");
    expect(r.report.entries.map((e) => e.construct)).toContain("dart/mixin");

    const s = translate(
      "given ordering: Ordering[Int] = Ordering.Int", "scala", "python",
      { allowLossy: true });
    expect(s.report.tier).toBe("T2");
    expect(s.report.entries.map((e) => e.construct)).toContain("scala/given");
  });

  test("unparseable input is a T2 parse refusal, not a crash", () => {
    const r = tryTranslate("int f( {", "dart", "scala");
    expect("refused" in r && r.refused).toBe(true);
    expect(t2s(r).some((c) => c.endsWith("/parse"))).toBe(true);
  });
});

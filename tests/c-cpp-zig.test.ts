// C / C++ / Zig preset tests: registration, lift+emit round-trips,
// cross-language, T1 bridges, T2 refusals, and (where a compiler exists)
// compile+run of emitted C/C++. Zig emit is textual only: no zig compiler
// in the dev environment, so Zig compile correctness is NOT verified here.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { translate, tryTranslate, getPreset, verifyTranslation, CORPUS } from "../src/index";

const C_SRC = `#include <stdio.h>
#define MAX 100
typedef struct { long long x; long long y; } Point;
enum Color { RED, GREEN, BLUE };
long long sum_to(long long n) {
  long long total = 0;
  for (long long i = 1; i <= n; i++) { total += i; }
  if (total > MAX) { puts("big"); } else { printf("total=%lld\\n", total); }
  return total;
}
int main(void) {
  Point p = {3, 4};
  enum Color c = GREEN;
  printf("%lld %lld\\n", sum_to(10), p.x + p.y + c);
  return 0;
}
`;

const CPP_SRC = `#include <iostream>
#include <string>
#include <vector>
namespace demo {
class Counter {
 public:
  long long value;
  Counter(long long start) { value = start; }
  long long bump(long long by) { value += by; return value; }
};
}
std::string greet(const std::string& name) { return "hi " + name; }
int main() {
  std::vector<long long> xs = {1, 2, 3};
  long long total = 0;
  for (auto x : xs) { total += x; }
  auto inc = [](long long x) -> long long { return x + 1; };
  std::cout << greet("patrik") << " " << inc(total) << std::endl;
  return 0;
}
`;

const ZIG_SRC = `const std = @import("std");
const MAX: i64 = 100;
const Point = struct { x: i64, y: i64 };
const Color = enum { red, green, blue };
fn sumTo(n: i64) i64 {
    var total: i64 = 0;
    var i: i64 = 1;
    while (i <= n) : (i += 1) { total += i; }
    const xs = [_]i64{ 1, 2, 3 };
    for (xs) |x| { std.debug.print("{d}\\n", .{x}); }
    if (total > MAX) { std.debug.print("big\\n", .{}); } else { std.debug.print("total={d}\\n", .{total}); }
    return total;
}
pub fn main() void {
    const p = Point{ .x = 3, .y = 4 };
    const c: Color = .green;
    _ = c;
    std.debug.print("{d} {d}\\n", .{ sumTo(10), p.x + p.y });
}
`;

const PY_SRC = `def add(a: int, b: int) -> int:
    return a + b
def show(n: int):
    total = 0
    for i in range(n):
        total += i
    print(f"total={total}")
    print(add(total, 1))
show(5)
`;

describe("registration", () => {
  test("C / C++ / Zig ids, names, extensions, semantics", () => {
    expect(getPreset("c").id).toBe("lang/c");
    expect(getPreset("h").id).toBe("lang/c");
    expect(getPreset("cpp").id).toBe("lang/cpp");
    expect(getPreset("c++").id).toBe("lang/cpp");
    expect(getPreset("cc").id).toBe("lang/cpp");
    expect(getPreset("lang/cpp").name).toBe("C++");
    expect(getPreset("zig").id).toBe("lang/zig");
    expect(getPreset("c").semantics).toEqual({
      intOverflow: "wrap", division: "trunc", truthiness: "c-like",
      null: "null", string: "bytes", async: "none", memory: "manual",
    });
    expect(getPreset("cpp").semantics.async).toBe("future");
    expect(getPreset("zig").semantics).toEqual({
      intOverflow: "panic", division: "trunc", truthiness: "strict-bool",
      null: "option", string: "bytes", async: "none", memory: "manual",
    });
  });
});

describe("C lift + emit", () => {
  const { code, report } = translate(C_SRC, "c", "c");
  test("include/define/struct/enum/fn/main survive", () => {
    expect(code).toContain("#include <stdio.h>");
    expect(code).toContain("const long long MAX = 100;");
    expect(code).toContain("typedef struct Point {");
    expect(code).toContain("typedef enum Color {");
    expect(code).toContain("long long sum_to(long long n) {");
    expect(code).toContain("int main(void) {");
    expect(report.entries.some((e) => e.construct === "c/macro")).toBe(true);
  });
  test("printf/puts <-> print round-trips through IR", () => {
    expect(code).toContain('puts("big");');
    expect(code).toContain('printf("total=%lld\\n", (long long)(total));');
  });
  test("second cycle is hash-stable", () => {
    const again = translate(code, "c", "c");
    expect(again.code).toBe(code);
    expect(again.irHash).toBe(translate(C_SRC, "c", "c").irHash);
  });
  test("C -> Python: def/print/f-string, semantics delta reported", () => {
    const r = translate(C_SRC, "c", "python");
    expect(r.code).toContain("def sum_to(n: int) -> int:");
    expect(r.code).toContain('print(f"total={total}")');
    expect(r.report.tier).toBe("T1");
    expect(r.report.entries.some((e) => e.construct === "semantics/memory")).toBe(true);
  });
  test("pointer bridged as option, reported T1", () => {
    const r = translate("int deref(int *p) { return *p; }", "c", "python");
    expect(r.code).toContain("def deref(p: Optional[int]) -> int:");
    expect(r.report.entries.some((e) => e.tier === "T1" && e.construct === "c/pointer")).toBe(true);
  });
  test("argv main", () => {
    const r = translate(
      'int main(int argc, char **argv) { printf("%s\\n", argv[0]); return 0; }', "c", "python");
    expect(r.code).toContain("def main(argc: int, argv: list[str]) -> int:");
  });
});

describe("C++ lift + emit", () => {
  const { code, report } = translate(CPP_SRC, "cpp", "cpp");
  test("namespace/class methods lowered with explicit self", () => {
    expect(code).toContain("typedef struct Counter {");
    expect(code).toContain("Counter Counter_new(long long start) {");
    expect(code).toContain("_self.value = start;");
    expect(code).toContain("long long Counter_bump(Counter self, long long by) {");
    expect(report.entries.some((e) => e.construct === "cpp/namespace")).toBe(true);
    expect(report.entries.some((e) => e.construct === "cpp/class-method")).toBe(true);
  });
  test("std::string/vector, range-for, lambda, cout", () => {
    expect(code).toContain("std::string greet(std::string name) {");
    expect(code).toContain("std::vector<long long> xs = {1, 2, 3};");
    expect(code).toContain("for (auto x : xs) {");
    expect(code).toContain("[&](long long x) -> long long {");
    expect(code).toContain(`std::cout << greet("patrik") << " " << inc(total) << '\\n';`);
    expect(code).toContain("#include <iostream>");
  });
  test("C++ -> Python", () => {
    const r = translate(CPP_SRC, "cpp", "python");
    expect(r.code).toContain("def greet(name: str) -> str:");
    expect(r.code).toContain("for x in xs:");
    expect(r.code).toContain('print(f"{greet(\"patrik\")} {inc(total)}")');
  });
  test("containers: map/optional types", () => {
    const r = translate(
      "std::optional<long long> find(std::map<std::string, long long> m) { return 42; }",
      "cpp", "python");
    expect(r.code).toContain("def find(m: dict[str, int]) -> Optional[int]:");
  });
});

describe("Zig lift + emit", () => {
  const { code, report } = translate(ZIG_SRC, "zig", "zig");
  test("const/struct/enum/fn/main survive", () => {
    expect(code).toContain('const std = @import("std");');
    expect(code).toContain("const MAX: i64 = 100;");
    expect(code).toContain("const Point = struct {");
    expect(code).toContain("const Color = enum {");
    expect(code).toContain("fn sumTo(n: i64) i64 {");
    expect(code).toContain("pub fn main() void {");
    expect(report.refused).toBe(false);
  });
  test("while continue-expr, for capture, std.debug.print", () => {
    expect(code).toContain("while ((i <= n)) : (i += 1) {");
    expect(code).toContain("for (xs) |x| {");
    expect(code).toContain('std.debug.print("total={any}\\n", .{total});');
    expect(code).toContain("const p = Point{ .x = 3, .y = 4 };");
    expect(code).toContain("const c: Color = .green;");
  });
  test("Zig -> Python", () => {
    const r = translate(ZIG_SRC, "zig", "python");
    expect(r.code).toContain("def sumTo(n: int) -> int:");
    expect(r.code).toContain('print(f"total={total}")');
    expect(r.code).toContain("for x in xs:");
  });
  test("optional + slice types", () => {
    const r = translate(
      "fn find(xs: []const i64) ?i64 { if (xs.len == 0) { return null; } return xs[0]; }",
      "zig", "python");
    expect(r.code).toContain("def find(xs: list[int]) -> Optional[int]:");
    expect(r.code).toContain("return None");
  });
  test("Python -> Zig: pub fn, var with type, debug.print, main", () => {
    const r = translate(PY_SRC, "python", "zig");
    expect(r.code).toContain('const std = @import("std");');
    expect(r.code).toContain("pub fn add(a: i64, b: i64) i64 {");
    expect(r.code).toContain("var total: i64 = 0;");
    expect(r.code).toContain('std.debug.print("total={any}\\n", .{total});');
    expect(r.code).toContain("pub fn main() void {");
    expect(r.code).toContain("show(5);");
  });
});

describe("Python -> C / C++", () => {
  test("C: printf, for loop, _main becomes main", () => {
    const r = translate(PY_SRC, "python", "c");
    expect(r.code).toContain("#include <stdio.h>");
    expect(r.code).toContain("long long add(long long a, long long b) {");
    expect(r.code).toContain("for (long long i = 0; i < n; i++) {");
    expect(r.code).toContain('printf("total=%lld\\n", (long long)(total));');
    expect(r.code).toContain("int main(void) {");
    expect(r.report.entries.some((e) => e.construct === "c/main")).toBe(true);
  });
  test("C++: cout chain", () => {
    const r = translate(PY_SRC, "python", "cpp");
    expect(r.code).toContain("#include <iostream>");
    expect(r.code).toContain(`std::cout << "total=" << total << '\\n';`);
    expect(r.code).toContain("int main() {");
  });
});

describe("T2 refusal (never silent, never crash)", () => {
  const cases: [string, string, string][] = [
    ["int f(int x){ switch(x){ case 1: return 10; default: return 0; } }", "c", "c/switch"],
    ["int f(void){ goto end; end: return 1; }", "c", "c/goto"],
    ["void f(void){ int *p = malloc(4); free(p); }", "c", "c/malloc"],
    ["int f(int x){ return x > 0 ? 1 : 2; }", "c", "c/ternary"],
    ["#define MAX(a, b) ((a) > (b) ? (a) : (b))\nint f(int x){ return MAX(x, 1); }", "c", "c/macro"],
    ["template <typename T> T id(T x) { return x; }", "cpp", "cpp/template"],
    ["class Base { public: int x; }; class D : public Base { public: int y; };", "cpp", "cpp/inheritance"],
    ["int f(void){ int *p = new int(3); delete p; return 0; }", "cpp", "cpp/new"],
    ["fn f() !i64 { return 1; }", "zig", "zig/error-union"],
    ["fn f(x: i64) i64 { return switch (x) { 1 => 10, else => 0 }; }", "zig", "zig/switch"],
    ["fn g() void {} fn f() void { defer g(); g(); }", "zig", "zig/defer"],
  ];
  for (const [src, from, construct] of cases) {
    test(`${construct} refused`, () => {
      const r = tryTranslate(src, from, "python");
      expect("refused" in r && r.refused).toBe(true);
      if ("refused" in r) {
        expect(r.report.tier).toBe("T2");
        expect(r.report.entries.some((e) => e.tier === "T2" && e.construct === construct)).toBe(true);
      }
    });
  }
  test("allowLossy switch emits if/else with T2 still reported", () => {
    const r = translate(
      "int f(int x){ switch(x){ case 1: case 2: return 10; default: return 0; } }",
      "c", "c", { allowLossy: true });
    expect(r.report.tier).toBe("T2");
    expect(r.code).toContain("if (((x == 1) || (x == 2))) {");
  });
});

// Compile+run emitted C/C++ where a compiler is available. This is the
// acceptance test that matters: emitted code must build and behave.
const cc = Bun.which("gcc") ?? Bun.which("cc");
const cxx = Bun.which("g++") ?? Bun.which("c++");
async function compileRun(compiler: string, file: string, code: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "slop-c-"));
  const src = join(dir, file);
  const bin = join(dir, "prog");
  await Bun.write(src, code);
  const build = Bun.spawnSync([compiler, "-Wall", "-o", bin, src]);
  if (build.exitCode !== 0)
    throw new Error(`compile failed:\n${build.stderr.toString()}\n--- code ---\n${code}`);
  const run = Bun.spawnSync([bin]);
  expect(run.exitCode).toBe(0);
  return run.stdout.toString();
}

describe.skipIf(!cc)("emitted C compiles and runs", () => {
  test("C -> C round-trip program", async () => {
    const out = await compileRun(cc!, "prog.c", translate(C_SRC, "c", "c").code);
    expect(out).toBe("total=55\n55 8\n");
  });
  test("Python -> C program", async () => {
    const out = await compileRun(cc!, "prog.c", translate(PY_SRC, "python", "c").code);
    expect(out).toBe("total=10\n11\n");
  });
});

describe.skipIf(!cxx)("emitted C++ compiles and runs", () => {
  test("C++ -> C++ round-trip program", async () => {
    const out = await compileRun(cxx!, "prog.cpp", translate(CPP_SRC, "cpp", "cpp").code);
    expect(out).toBe("hi patrik 7\n");
  });
  test("Python -> C++ program", async () => {
    const out = await compileRun(cxx!, "prog.cpp", translate(PY_SRC, "python", "cpp").code);
    expect(out).toBe("total=10\n11\n");
  });
});

// Regression: differential corpus found print(stringFn()) emitted %lld
// (pointer printed as a number) and array parameters lost their length
// (sizeof on a decayed pointer). Emit now tracks IR types + array
// lengths; unknown lengths / unprintable values are T2, never guessed.
const STR_PY = `def greet(name: str) -> str:
    msg = "hi " + name
    return msg
s = greet("patrik")
print(s)
print(len(s))
print(f"{greet("a")} / {greet("b")}")
print(greet("x") == "hi x")
`;

const ARR_PY = `def count_even(xs: list[int]) -> int:
    n = 0
    for x in xs:
        if x % 2 == 0:
            n += 1
    return n
def twice(xs: list[int]) -> int:
    return count_even(xs) * 2
nums = [3, 8, 15, 16, 23, 42]
print(count_even(nums))
print(twice(nums))
print(count_even([5, 6, 7]))
print(len(nums))
nums = [10, 20]
print(count_even(nums))
print(len(nums))
`;

const NESTED_PY = `def row_total(grid: list[list[int]]) -> int:
    n = 0
    for row in grid:
        for v in row:
            n += v
    return n
def show(words: list[str]) -> int:
    for w in words:
        print(w)
    return len(words)
grid = [[1, 2], [3, 4, 5]]
print(row_total(grid))
print(row_total([[7], [8, 9]]))
print(show(["a", "bb"]))
for row in grid:
    print(len(row))
`;

describe("C string/array type tracking (emitted code)", () => {
  test("print of string-returning call / string var is %s, not %lld", () => {
    const r = translate(STR_PY, "python", "c");
    expect(r.code).toContain('printf("%s\\n", (s));');
    expect(r.code).toContain('printf("%s / %s\\n", (greet("a")), (greet("b")));');
    expect(r.code).not.toContain("(long long)(greet");
    expect(r.code).toContain("strcmp(greet(\"x\"), \"hi x\")");
  });
  test("interp of string parameter is %s", () => {
    const r = translate(
      'export function greet(name: string): string { return `hello ${name}`; }\nconsole.log(greet("slop"));',
      "typescript", "c");
    expect(r.code).toContain('"hello %s"');
    expect(r.code).toContain('printf("%s\\n", (greet("slop")));');
  });
  test("array parameter carries hidden length, call sites fill it", () => {
    const r = translate(ARR_PY, "python", "c");
    expect(r.code).toContain("long long count_even(long long xs[], long long xs_len) {");
    expect(r.code).toContain("count_even(nums, nums_len)");
    expect(r.code).toContain("count_even(xs, xs_len)"); // forwarded parameter
    expect(r.code).toContain("count_even((long long[]){5, 6, 7}, 3)"); // literal
    expect(r.code).not.toContain("sizeof(xs)");
    expect(r.report.entries.some((e) => e.construct === "c/array-param")).toBe(true);
  });
  test("C++ array parameter stays std::vector, no hidden length", () => {
    const r = translate(ARR_PY, "python", "cpp");
    expect(r.code).toContain("std::vector<long long> xs");
    expect(r.code).not.toContain("xs_len");
  });
  test("C array-parameter round-trip is second-cycle stable", () => {
    const src = `#include <stdio.h>
long long total(long long xs[]) {
  long long n = 0;
  for (long long i = 0; i < 3; i++) { n += xs[i]; }
  return n;
}
int main(void) {
  long long nums[] = {1, 2, 3};
  printf("%lld\\n", total(nums));
  return 0;
}
`;
    const once = translate(src, "c", "c");
    expect(once.code).toContain("long long total(long long xs[], long long xs_len) {");
    expect(once.code).toContain("total(nums, nums_len)");
    const twice = translate(once.code, "c", "c");
    expect(twice.code).toBe(once.code);
    expect(twice.irHash).toBe(once.irHash);
  });
});

describe("C unknown length / unprintable value: T2 refusal", () => {
  const cases: [string, string][] = [
    ["def make() -> list[int]:\n    return [1, 2]\nfor x in make():\n    print(x)\n",
      "c/array-length"],
    ["def make() -> list[int]:\n    return [1, 2]\ndef total(xs: list[int]) -> int:\n    return len(xs)\nprint(total(make()))\n",
      "c/array-length"],
    ["def f(xs):\n    for x in xs:\n        print(x)\nf([1, 2])\n", "c/array-length"],
    ["xs = [1, 2]\nprint(xs)\n", "c/print-unsupported"],
    ['for ch in "abc":\n    print(ch)\n', "c/for-each-string"],
  ];
  for (const [src, construct] of cases) {
    test(`${construct} refused`, () => {
      const r = tryTranslate(src, "python", "c");
      expect("refused" in r && r.refused).toBe(true);
      if ("refused" in r)
        expect(r.report.entries.some(
          (e) => e.tier === "T2" && e.construct === construct)).toBe(true);
    });
  }
});

describe.skipIf(!cc)("C string/array differential (compile + run)", () => {
  test("string fn/var/concat/interp/eq/len", async () => {
    const out = await compileRun(cc!, "prog.c", translate(STR_PY, "python", "c").code);
    // bool print canonicalises to true/false (never C 1/0)
    expect(out).toBe("hi patrik\n9\nhi a / hi b\ntrue\n");
  });
  test("array param length: local, forwarded, literal, len, rebind", async () => {
    const out = await compileRun(cc!, "prog.c", translate(ARR_PY, "python", "c").code);
    expect(out).toBe("3\n6\n1\n6\n2\n2\n");
  });
  test("nested arrays + string array", async () => {
    const out = await compileRun(cc!, "prog.c", translate(NESTED_PY, "python", "c").code);
    expect(out).toBe("15\n24\na\nbb\n2\n2\n3\n");
  });
  test("built-in corpus: original cases verify python/ts -> c", async () => {
    // construct cases (classes/errors/async/...) are not claimed for C:
    // classes/try refuse at the Python parser, async is JS-sourced
    const original = ["add-clamp-sum", "fib-classify-interp", "arrays-while", "ts-gcd-strings"];
    for (const c of CORPUS.filter((x) => original.includes(x.name))) {
      const r = await verifyTranslation(c.source, c.from, "c");
      expect(`${c.name}:${r.status}`).toBe(`${c.name}:verified`);
      expect(r.targetOut).toBe(c.expectedStdout);
    }
  });
});

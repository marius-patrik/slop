// S1b (from PR #74 findings): typescript.ts lane.
// py slice [::-1] / xs[-1] -> TS, TS enum explicit values, destructure
// default null-vs-undefined, rest offset. Differential where runnable:
// emitted code executes under bun/python3, stdout must match source.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { translate } from "../../packages/kernel/src/index";

const dir = mkdtempSync(join(tmpdir(), "slop-s1b-"));
let seq = 0;
function run(code: string, lang: "python" | "typescript"): string {
  const file = join(dir, `case${seq++}.${lang === "python" ? "py" : "ts"}`);
  writeFileSync(file, code);
  const r = Bun.spawnSync([lang === "python" ? "python3" : "bun", file]);
  if (r.exitCode !== 0)
    throw new Error(`${lang} run failed:\n${code}\n${r.stderr.toString()}`);
  return r.stdout.toString();
}
function differential(src: string, from: "python" | "typescript", to: "python" | "typescript") {
  const expected = run(src, from);
  const r = translate(src, from, to, { allowLossy: true });
  expect(run(r.code, to)).toBe(expected);
  return r;
}

describe("python slice/index -> typescript", () => {
  test("negative-step slices reverse/step like Python (array + string)", () => {
    differential(
      `def j(ys):\n    s = ""\n    for y in ys:\n        s += str(y) + ","\n    return s\n` +
      `xs = [0, 1, 2, 3, 4, 5]\n` +
      `print(j(xs[::-1]))\nprint(j(xs[::-2]))\nprint(j(xs[3:0:-1]))\n` +
      `print(j(xs[:2:-1]))\nprint(j(xs[-2::-1]))\nprint(j(xs[8:2:-2]))\n` +
      `print(j(xs[::2]))\nprint(j(xs[1:5:2]))\nprint("abcdef"[::-1])\nprint("abcdef"[4:1:-1])\n`,
      "python", "typescript");
  });
  test("dynamic step sign and zero step", () => {
    const r = differential(
      `def j(ys):\n    s = ""\n    for y in ys:\n        s += str(y) + ","\n    return s\n` +
      `def f(xs, k):\n    return xs[::k]\n` +
      `print(j(f([0, 1, 2, 3], -1)))\nprint(j(f([0, 1, 2, 3], 2)))\n`,
      "python", "typescript");
    expect(r.code).toContain("slice step cannot be zero");
  });
  test("negative index reads and writes from the end", () => {
    differential(
      `xs = [10, 20, 30]\nprint(xs[-1])\nprint(xs[-3])\n` +
      `xs[-1] = 99\nprint(xs[0], xs[1], xs[2])\n` +
      `def g(ys, i):\n    return ys[-i]\nprint(g(xs, 2))\n`,
      "python", "typescript");
  });
});

describe("typescript enum explicit values", () => {
  test("numeric explicit + auto-increment round-trips, values not renumbered", () => {
    const r = differential(
      `enum Color { Red = 5, Green, Blue = 10, Next }\n` +
      `console.log(Color.Red, Color.Green, Color.Blue, Color.Next);\n`,
      "typescript", "typescript");
    expect(r.code).toContain("Red = 5");
    expect(r.code).toContain("Blue = 10");
    expect(r.code).not.toContain("Color_Red");
  });
  test("string enum and negative/shift initializers round-trip", () => {
    const r = differential(
      `enum S { A = "a", B = "b" }\nenum F { X = -1, Y = 1 << 4 }\n` +
      `console.log(S.A, S.B, F.X, F.Y);\n`,
      "typescript", "typescript");
    expect(r.code).toContain('A = "a"');
    expect(r.code).not.toContain("S_A");
  });
  test("python Enum values fold into the TS enum decl", () => {
    const r = translate(
      `from enum import Enum\nclass Color(Enum):\n    Red = 5\n    Green = 6\n`,
      "python", "typescript");
    expect(r.code).toContain("Red = 5");
    expect(r.code).toContain("Green = 6");
    expect(r.code).not.toContain("Color_Red");
  });
  test("ordinal enum unchanged; const enum reported T1", () => {
    const r = translate(`const enum E { A, B }\nconst v = E.B;\n`,
      "typescript", "typescript");
    expect(r.code).toContain("enum E { A, B }");
    expect(r.report.entries.map((e) => e.construct))
      .toContain("typescript/const-enum");
  });
});

describe("destructure defaults and rest", () => {
  test("default fires on undefined/missing, not on null", () => {
    differential(
      // NB: explicit `undefined` literal lifts to null in IR (known
      // conflation), so exercise undefined via missing key / hole.
      `const o: any = { a: null };\n` +
      `const { a = 1, b = 2, c = 3 } = o;\n` +
      `console.log(a, b, c);\n` +
      `const xs: any[] = [null];\nxs.length = 2;\n` +
      `const [x = 7, y = 8, z = 9] = xs;\n` +
      `console.log(x, y, z);\n`,
      "typescript", "typescript");
  });
  test("array rest starts at its own position (no off-by-one)", () => {
    const r = differential(
      `const [x, ...tail] = [1, 2, 3, 4];\n` +
      `const [p, , q, ...rest] = [1, 2, 3, 4, 5];\n` +
      `console.log(x, tail, p, q, rest);\n`,
      "typescript", "typescript");
    expect(r.code).toContain(".slice(1)");
    expect(r.code).toContain(".slice(3)");
  });
  test("object rest excludes sibling keys, incl. renamed", () => {
    differential(
      `const o = { a: 1, b: 2, c: 3, d: 4 };\n` +
      `const { a, b: renamed, ...rest } = o;\n` +
      `console.log(a, renamed, rest);\n`,
      "typescript", "typescript");
  });
  test("nested patterns with defaults and rest", () => {
    differential(
      `const o: any = { p: { q: null }, r: [1, 2, 3] };\n` +
      `const { p: { q = 4 }, r: [s, ...t] } = o;\n` +
      `const [m, [n, ...inner], ...outer] = [0, [1, 2, 3], 4, 5];\n` +
      `console.log(q, s, t, m, n, inner, outer);\n`,
      "typescript", "typescript");
  });
  test("for-of pattern defaults and rest", () => {
    differential(
      `for (const [k, v = 9, ...more] of [["a"], ["b", null, 1, 2]] as any[]) {\n` +
      `  console.log(k, v, more);\n}\n` +
      `for (const { a = 1, ...r } of [{ a: null, b: 2 }, { b: 3 }] as any[]) {\n` +
      `  console.log(a, r);\n}\n`,
      "typescript", "typescript");
  });
  test("destructure -> python keeps null, rest excludes keys, tail offset", () => {
    const r = translate(
      `function f(o: any) { const { a = 1, ...rest } = o; ` +
      `const [x, ...tail] = o.xs; return [a, rest, tail]; }\n`,
      "typescript", "python");
    expect(r.code).toContain('if k not in {"a"}');
    expect(r.code).toContain("[1:]");
    expect(r.code).not.toContain("is not None");
  });
});

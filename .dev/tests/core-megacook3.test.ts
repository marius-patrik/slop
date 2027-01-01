// MEGACOOK3 lane B: core parse/emit/ir deepening.
// Python bracket continuation, escapes, number literals, regex literals,
// optional chains, TS cast erasure, precedence fixes, comment handling,
// lambda-callee parenthesisation, float literals, map-spread lowering.
// Differential: emitted Python runs under python3, emitted TS under bun,
// emitted C/C++ under gcc/g++ when present; stdout must match the source.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { translate, tryTranslate } from "../../packages/kernel/src/index";
import { stmtsStr, type StmtOpts } from "../../packages/kernel/src/emit";
import type { Stmt } from "../../packages/kernel/src/ir";

const dir = mkdtempSync(join(tmpdir(), "slop-core3-"));
let seq = 0;
function run(code: string, lang: "python" | "typescript"): string {
  const file = join(dir, `case${seq++}.${lang === "python" ? "py" : "ts"}`);
  writeFileSync(file, code);
  const r = Bun.spawnSync([lang === "python" ? "python3" : "bun", file]);
  if (r.exitCode !== 0)
    throw new Error(`${lang} run failed:\n${code}\n${r.stderr.toString()}`);
  return r.stdout.toString();
}
/** Translate and check the emitted program prints the same as the source. */
function differential(src: string, from: "python" | "typescript", to: "python" | "typescript") {
  const expected = run(src, from);
  const r = translate(src, from, to, { allowLossy: true });
  expect(run(r.code, to)).toBe(expected);
  return r;
}
const has = (cmd: string) => Bun.spawnSync(["which", cmd]).exitCode === 0;

describe("python bracket continuation (was: parse refusal)", () => {
  test("multiline def/call/list/dict with comments -> TS, same stdout", () => {
    differential(
      `def add(\n    a: int,  # first\n    b: int = 2,\n) -> int:\n    return a + b\n\n` +
      `result = add(\n    40,\n    2,\n)\nprint(result)\n` +
      `config = {\n    "host": "localhost",\n    "ports": [\n        80,  # http\n        443,\n    ],\n}\n` +
      `print(config["ports"][1])\nprint(len([\n    1,\n    2,\n]))\n`,
      "python", "typescript");
  });
  test("backslash continuation and multiline condition", () => {
    differential(
      `x = 1 + \\\n    2\nprint(x)\nif (x > 0 and\n        x < 10):\n    print("in")\n`,
      "python", "typescript");
  });
  test("CRLF file with blank lines inside a function", () => {
    differential(
      "def f():\r\n    x = 1\r\n\r\n    return x + 1\r\nprint(f())\r\n",
      "python", "typescript");
  });
  test("slice with step lifts (xs[::-1] was a :: parse refusal)", () => {
    differential(
      `xs = [0, 1, 2, 3, 4, 5]\nprint(xs[::-1])\nprint(xs[::2])\nprint(xs[4:1:-1])\n`,
      "python", "python");
    const r = tryTranslate(`xs = [0, 1, 2]\nprint(xs[::-1])\n`, "python", "typescript");
    expect("refused" in r && r.refused).toBe(false);
  });
});

describe("string escapes (was: silent corruption)", () => {
  test("python escapes decode fully -> TS", () => {
    differential(
      `print("a\\rb")\nprint(len("x\\x41y"))\nprint("q\\"z")\nprint(len("\\u0041"))\n` +
      `print("tab\\there")\nprint(len("\\\\d+"))\n`,
      "python", "typescript");
  });
  test("python unknown escape keeps its backslash, raw strings stay raw", () => {
    const r = differential(
      `print(len("\\d+"))\nprint(len(r"a\\nb"))\nprint(r"\\d")\n`,
      "python", "python");
    expect(r.code).toContain("\\\\d");
  });
  test("adjacent string literals concatenate, not two statements", () => {
    differential(
      `s = "hello " "world"\nprint(s)\nname = "x"\nprint(f"hi {name}" "!")\n`,
      "python", "typescript");
  });
  test("f-string with a brace inside a quoted key", () => {
    differential(
      `d = {}\nd["}"] = 42\nprint(f"{d['}']}")\n`,
      "python", "typescript");
  });
  test("template literal with a brace inside a quoted string", () => {
    differential("console.log(`v=${\"}\"}`);\n", "typescript", "typescript");
  });
});

describe("number literals", () => {
  test("0b/0o/.5/5./underscores/exponent -> TS", () => {
    differential(
      `print(0b101)\nprint(0o17)\nprint(0xFF)\nprint(1_000_000)\nprint(.5 + 5.)\n`,
      "python", "typescript");
  });
  test("float literal keeps its type (5.0, not 5)", () => {
    const r = translate(`x = 5.0\nprint(x)\n`, "python", "typescript");
    expect(r.code).toContain("5.0");
    const back = translate(`console.log(5.0);\n`, "typescript", "python");
    expect(back.code).toContain("5.0");
    expect(run(back.code, "python")).toBe("5.0\n");
  });
});

describe("precedence (was: silent regrouping)", () => {
  test("python not binds looser than comparisons", () => {
    differential(
      `print("yes" if not 1 == 2 else "no")\nprint("yes" if not 1 in [1] else "no")\n` +
      `print("yes" if not True and False else "no")\n`,
      "python", "typescript");
  });
  test("python -2**2 is -(2**2); emitted TS is valid and equal", () => {
    differential(`print(-2 ** 2)\nprint(2 ** -2)\nprint((-2) ** 2)\n`, "python", "typescript");
  });
});

describe("regex literals vs division", () => {
  test("TS regex lifts to new RegExp and runs identically", () => {
    differential(
      `console.log(/ab+c/.test("abbbc"));\nconsole.log("a1b2".replace(/[0-9]/g, "#"));\n` +
      `console.log("hello".match(/l+/)[0]);\nif (/^a/.test("abc")) { console.log("yes"); }\n`,
      "typescript", "typescript");
  });
  test("division is never mistaken for regex", () => {
    differential(
      `let a = 20; let b = 4;\nconsole.log(a / b);\nconsole.log((a + b) / 3);\n` +
      `console.log(-a / b);\nconsole.log(a / b / 5);\nfunction f() { return 8; }\nconsole.log(f() / b);\n`,
      "typescript", "typescript");
  });
  test("regex to Python is an obvious named constructor, not a bare literal", () => {
    const r = translate(`console.log(/ab+c/.test("abbbc"));\n`, "typescript", "python");
    expect(r.code).toContain('RegExp("ab+c")');
    expect(r.code).not.toContain("/ab+c/");
  });
});

describe("optional chains", () => {
  test("optional call/index short-circuit -> TS and Python", () => {
    differential(
      `const f: any = (x: number) => x + 1;\nconsole.log(f?.(41));\n` +
      `const g: any = null;\nconsole.log(g?.(1) ?? "none");\n` +
      `const o: any = { arr: [10, 20] };\nconsole.log(o?.["arr"]?.[1]);\n`,
      "typescript", "typescript");
    differential(
      `const f: any = (x: number) => x + 1;\nconsole.log(f?.(41));\n` +
      `const g: any = null;\nconsole.log(g?.(1) ?? "none");\n`,
      "typescript", "python");
  });
  test("plain link after optional link short-circuits the whole chain", () => {
    differential(
      `class Inner { v = 7; }\nclass Outer { inner = new Inner(); }\n` +
      `const o: any = new Outer();\nconsole.log(o?.inner.v);\n` +
      `const n: any = null;\nconsole.log(n?.inner.v ?? "none");\n` +
      `console.log(o?.inner?.v);\nconsole.log(n?.inner?.v ?? "none2");\n`,
      "typescript", "python");
    differential(
      `const o: any = { a: { b: 7 } };\nconsole.log(o?.a.b);\n` +
      `const n: any = null;\nconsole.log(n?.a.b ?? "none");\n`,
      "typescript", "typescript");
  });
});

describe("TS cast erasure (was: parse refusal)", () => {
  test("as / satisfies / non-null assertion", () => {
    differential(
      `const x = 42 as number;\nconsole.log(x + 1);\n` +
      `const y = { a: 1 } as const;\nconsole.log(y["a"]);\n` +
      `const z = "hi" as unknown as string;\nconsole.log(z);\n` +
      `const xs = [1, 2] as Array<number>;\nconsole.log(xs.length);\n` +
      `const w = { a: 2 } satisfies Record<string, number>;\nconsole.log(w["a"]);\n` +
      `function f(v: any): number { return v! + 1; }\nconsole.log(f(41));\n`,
      "typescript", "python");
  });
  test("typeof is a word operator with separation", () => {
    differential(
      `console.log(typeof 42);\nconsole.log(typeof "hi");\n`,
      "typescript", "typescript");
  });
});

describe("comments and shebang", () => {
  test("comment mid-expression does not split the statement", () => {
    differential(
      `const x = 1 /* plus */ + 2;\nconsole.log(x);\n` +
      `function f(a: number, b: number) { return a + b; }\nconsole.log(f(1, /* two */ 2));\n`,
      "typescript", "python");
  });
  test("shebang line lifts in both directions", () => {
    differential(`#!/usr/bin/env bun\nconsole.log(42);\n`, "typescript", "python");
    differential(`#!/usr/bin/env python3\nprint(42)\n`, "python", "typescript");
  });
  test("unicode identifiers are not truncated", () => {
    differential(`café = 3\nprint(café)\n`, "python", "typescript");
  });
});

describe("emit parenthesisation", () => {
  test("lambda callee both directions", () => {
    differential(`print((lambda x: x + 1)(41))\n`, "python", "typescript");
    differential(`console.log(((x: number) => x + 1)(41));\n`, "typescript", "python");
  });
  test("nested-block re-binding dedupes like fn bodies", () => {
    const opts: StmtOpts = {
      expr: (e) => (e.kind === "int" ? String(e.value) : "x"),
      type: () => "", semi: ";",
      letDecl: (s) => `let ${s.name}${s.init ? " = 1" : ""};`,
      ifStmt: (c, t) => `if (${c}) {\n${t}\n}`,
      whileStmt: (c, b) => `while (${c}) {\n${b}\n}`,
      forRange: () => "", forEach: () => "", comment: (t) => `// ${t}`,
    };
    const stmts: Stmt[] = [
      { kind: "let", name: "x", mutable: true, init: { kind: "int", value: 1 } },
      { kind: "let", name: "x", mutable: true },
      { kind: "if", cond: { kind: "bool", value: true }, then: [
        { kind: "let", name: "y", mutable: true, init: { kind: "int", value: 1 } },
        { kind: "let", name: "y", mutable: true, init: { kind: "int", value: 2 } },
        { kind: "let", name: "y", mutable: true },
      ] },
    ];
    const out = stmtsStr(stmts, opts);
    expect(out.match(/let x/g)?.length).toBe(1);
    expect(out.match(/let y/g)?.length).toBe(1);
    expect(out).toContain("y = 1;");
  });
});

describe("lowering honesty", () => {
  test("map spread to a non-native preset is T1, never a __spread key", () => {
    const r = translate(
      `const m = { a: 1 };\nconst n = { ...m, b: 2 };\nconsole.log(n.a + n.b);\n`,
      "typescript", "lua", { allowLossy: true });
    expect(r.code).not.toContain("__spread");
    expect(r.report.entries.some((e) => e.tier === "T1" && e.construct.includes("spread"))).toBe(true);
  });
  test("python ljust/rjust canonicalise to padEnd/padStart and back", () => {
    differential(
      `print("hi".ljust(5, "-"))\nprint("hi".rjust(5, "-"))\n`,
      "python", "typescript");
    differential(
      `console.log("hi".padStart(5, "-"));\nconsole.log("hi".padEnd(5, "-"));\n`,
      "typescript", "python");
  });
});

describe("C/C++ differential (gcc/g++)", () => {
  const src =
    `def add(\n    a: int,\n    b: int,\n) -> int:\n    return a + b\n\n` +
    `print(add(40, 2))\nprint(0b101 + 0o17)\nprint("a\\tb")\n`;
  for (const [to, compiler, ext] of [["c", "gcc", "c"], ["cpp", "g++", "cpp"]] as const) {
    test(`python -> ${to} compiles and matches stdout`, () => {
      if (!has(compiler)) return; // toolchain absent: nothing claimed
      const expected = run(src, "python");
      const r = translate(src, "python", to, { allowLossy: true });
      const file = join(dir, `prog${seq}.${ext}`);
      const bin = join(dir, `prog${seq++}`);
      writeFileSync(file, r.code);
      const build = Bun.spawnSync([compiler, "-Wall", "-o", bin, file]);
      expect(build.stderr.toString()).toBe("");
      expect(build.exitCode).toBe(0);
      const out = Bun.spawnSync([bin]);
      expect(out.stdout.toString()).toBe(expected);
    });
  }
});

// MEGACOOK4 track D: nested def/interface/enum/record, nested
// collections/lambdas, compound assignment across lang-a/lang-b/sci/
// proof-hw (128 presets). Contract: emit -> lift own emit must not
// produce undeclared T2 refusals (explicit allowlist for model/data/
// golf presets whose emit is itself a declared refusal, plus
// objective-cpp owned by track B); unsupported lambda/map/array stays
// T2-declared but stubbed parseably; representative presets that claim
// the whole nested module execute identically via Python.
// Run: bun test tests/megacook4-langs.test.ts
import { describe, expect, test } from "bun:test";
import { MEGACOOK2_LANG_A } from "../../packages/kernel/src/langs/megacook2-lang-a";
import { MEGACOOK2_LANG_B } from "../../packages/kernel/src/langs/megacook2-lang-b";
import { sciGamePresets } from "../../packages/kernel/src/langs/megacook2-sci-game";
import { megacook2ProofHw } from "../../packages/kernel/src/langs/megacook2-proof-hw";
import { python } from "../../packages/kernel/src/langs/python";
import type { Module } from "../../packages/kernel/src/ir";
import type { LanguagePreset } from "../../packages/kernel/src/preset";

const ALL: LanguagePreset[] = [
  ...MEGACOOK2_LANG_A, ...Object.values(MEGACOOK2_LANG_B),
  ...sciGamePresets, ...megacook2ProofHw,
];
const byId = new Map(ALL.map((p) => [p.id.replace("lang/", ""), p]));

const name = (n: string) => ({ kind: "name" as const, name: n });
const int = (v: number) => ({ kind: "int" as const, value: v });
const str = (v: string) => ({ kind: "string" as const, value: v });
const bin = (op: string, l: any, r: any) =>
  ({ kind: "binary" as const, op, left: l, right: r });
const call = (f: any, args: any[]) => ({ kind: "call" as const, callee: f, args });
const idx = (o: any, i: any) => ({ kind: "index" as const, object: o, index: i });

// calc(10): total = 0*3 + add(10)(1) = 11; grid[0][1] = 2+10 = 12; sum 23.
const NESTED: Module = { decls: [
  { kind: "enum", name: "Color", variants: ["Red", "Green", "Blue"] },
  { kind: "struct", name: "Point", fields: [
    { name: "x", type: { kind: "int" } }, { name: "y", type: { kind: "int" } }] },
  { kind: "class", name: "Counter",
    fields: [{ name: "total", type: { kind: "int" }, init: int(0) }],
    methods: [{ name: "add", params: [{ name: "n", type: { kind: "int" } }],
      ret: { kind: "int" }, body: [
        { kind: "assign",
          target: { kind: "member", object: name("self"), name: "total" },
          op: "+=", value: name("n") },
        { kind: "return",
          value: { kind: "member", object: name("self"), name: "total" } },
      ] }] },
  { kind: "fn", name: "calc", params: [{ name: "x", type: { kind: "int" } }],
    ret: { kind: "int" }, body: [
      { kind: "let", name: "grid", mutable: true, init: { kind: "array", items: [
        { kind: "array", items: [int(1), int(2)] },
        { kind: "array", items: [int(3), int(4)] }] } },
      { kind: "let", name: "table", mutable: true, init: { kind: "map", entries: [
        { key: str("a"), value: { kind: "map", entries: [
          { key: str("b"), value: int(2) }] } },
        { key: str("c"), value: { kind: "array", items: [int(5), int(6)] } },
      ] } },
      { kind: "let", name: "add", mutable: true, init: {
        kind: "lambda", params: [{ name: "a" }],
        body: { kind: "lambda", params: [{ name: "b" }],
          body: bin("+", name("a"), name("b")) } } },
      { kind: "let", name: "fns", mutable: true, init: { kind: "array", items: [
        { kind: "lambda", params: [{ name: "y" }],
          body: bin("*", name("y"), int(2)) }] } },
      { kind: "assign", target: idx(idx(name("grid"), int(0)), int(1)),
        op: "+=", value: int(10) },
      { kind: "let", name: "total", mutable: true, init: int(0) },
      { kind: "assign", target: name("total"), op: "*=", value: int(3) },
      { kind: "assign", target: name("total"), op: "+=",
        value: call(call(name("add"), [name("x")]), [int(1)]) },
      { kind: "return",
        value: bin("+", name("total"), idx(idx(name("grid"), int(0)), int(1))) },
    ] },
  { kind: "fn", name: "_main", params: [], body: [
    { kind: "expr", expr: call(name("print"), [call(name("calc"), [int(10)])]) },
  ] },
] };

const fnMod = (body: any[]): Module => ({ decls: [
  { kind: "fn", name: "calc", params: [{ name: "x", type: { kind: "int" } }],
    ret: { kind: "int" }, body },
  { kind: "fn", name: "_main", params: [], body: [
    { kind: "expr", expr: call(name("print"), [call(name("calc"), [int(10)])]) },
  ] },
] });

const PIECES: Record<string, Module> = {
  nestArr: fnMod([
    { kind: "let", name: "g", mutable: true, init: { kind: "array", items: [
      { kind: "array", items: [int(1), int(2)] },
      { kind: "array", items: [int(3), int(4)] }] } },
    { kind: "return", value: bin("+",
      idx(idx(name("g"), int(0)), int(1)), idx(idx(name("g"), int(1)), int(0))) },
  ]),
  nestMap: fnMod([
    { kind: "let", name: "t", mutable: true, init: { kind: "map", entries: [
      { key: str("a"), value: { kind: "map", entries: [
        { key: str("b"), value: int(2) }] } },
      { key: str("c"), value: { kind: "array", items: [int(5), int(6)] } },
    ] } },
    { kind: "return", value: bin("+",
      idx(idx(name("t"), str("a")), str("b")),
      idx(idx(name("t"), str("c")), int(1))) },
  ]),
  nestLam: fnMod([
    { kind: "let", name: "add", mutable: true, init: {
      kind: "lambda", params: [{ name: "a" }],
      body: { kind: "lambda", params: [{ name: "b" }],
        body: bin("+", name("a"), name("b")) } } },
    { kind: "return", value: call(call(name("add"), [name("x")]), [int(1)]) },
  ]),
  lamBlock: fnMod([
    { kind: "let", name: "f", mutable: true, init: {
      kind: "lambda", params: [{ name: "a" }], body: [
        { kind: "let", name: "z", mutable: true, init: name("a") },
        { kind: "assign", target: name("z"), op: "+=", value: int(1) },
        { kind: "return", value: name("z") },
      ] } },
    { kind: "return", value: call(name("f"), [name("x")]) },
  ]),
  compNest: fnMod([
    { kind: "let", name: "g", mutable: true, init: { kind: "array", items: [
      { kind: "array", items: [int(1), int(2)] }] } },
    { kind: "assign", target: idx(idx(name("g"), int(0)), int(1)),
      op: "+=", value: int(10) },
    { kind: "let", name: "t", mutable: true, init: int(2) },
    { kind: "assign", target: name("t"), op: "**=", value: int(3) },
    { kind: "assign", target: name("t"), op: "%=", value: int(5) },
    { kind: "return", value: bin("+", name("t"),
      idx(idx(name("g"), int(0)), int(1))) },
  ]),
  enumUse: { decls: [
    { kind: "enum", name: "Color", variants: ["Red", "Green", "Blue"] },
    ...fnMod([{ kind: "return", value: bin("+",
      { kind: "member", object: name("Color"), name: "Green" }, name("x")) }]).decls,
  ] },
  structUse: { decls: [
    { kind: "struct", name: "Point", fields: [
      { name: "x", type: { kind: "int" } }, { name: "y", type: { kind: "int" } }] },
    ...fnMod([
      { kind: "let", name: "p", mutable: true,
        init: { kind: "new", callee: name("Point"), args: [int(3), int(4)] } },
      { kind: "return", value: bin("+",
        { kind: "member", object: name("p"), name: "x" },
        { kind: "member", object: name("p"), name: "y" }) },
    ]).decls,
  ] },
  iface: { decls: [
    { kind: "class", name: "Shape", fields: [], methods: [
      { name: "area", params: [], ret: { kind: "int" }, body: [] }] },
    ...fnMod([{ kind: "return", value: name("x") }]).decls,
  ] },
};

const t2 = (losses: { entries: { tier: string; construct: string }[] }) =>
  losses.entries.filter((e) => e.tier === "T2").map((e) => e.construct);

// Own-emit lift may still refuse only where emit itself is a declared
// refusal with no code subset to lift back (model/data/golf), plus
// objective-cpp (track B owns amaranth/makefile/systemd/objective-cpp).
const LIFT_ALLOW: Record<string, string> = {
  "objective-cpp": "track B owned preset, untouched by track D",
  husk: "prefix-golf: emit refuses whole module T2, empty code",
  pyth: "prefix-golf: emit refuses whole module T2, empty code",
  prism: "model checker: fn/struct emit T2, empty model lifts T2",
  smv: "model checker: fn/struct emit T2, empty model lifts T2",
  "z-notation": "spec notation: fn emit T2, no schema to lift",
  lef: "layout data: fn/enum emit T2, empty library lifts T2",
  liberty: "timing data: fn/enum emit T2, empty library lifts T2",
};

function runPython(code0: string): string {
  let code = code0.replace(/^import .*$/gm, "");
  if (/^def main\(/m.test(code)) code += "\nmain()\n";
  if (/^def Main\(/m.test(code)) code += "\nMain()\n";
  const r = Bun.spawnSync(["python3", "-c", code], { timeout: 5000 });
  if (r.exitCode !== 0)
    throw new Error(`python failed: ${r.stderr.toString()}\n---\n${code}`);
  return r.stdout.toString().trim();
}

describe("megacook4 langs nested (128 presets)", () => {
  test("128 presets present", () => {
    expect(ALL.length).toBe(128);
  });

  test("rich nested module: own-emit lift T2-free (allowlist only)", () => {
    const bad: string[] = [];
    for (const p of ALL) {
      const id = p.id.replace("lang/", "");
      const emitted = p.emit(NESTED);
      expect(emitted.code).not.toContain("undefined");
      const lifted = p.lift(emitted.code); // must not throw
      const lt = t2(lifted.losses);
      if (lt.length && !(id in LIFT_ALLOW))
        bad.push(`${id}: lift T2 ${lt.join(",")}`);
    }
    expect(bad).toEqual([]);
  });

  test("nested pieces: own-emit lift T2-free (allowlist only)", () => {
    const bad: string[] = [];
    for (const p of ALL) {
      const id = p.id.replace("lang/", "");
      for (const [piece, mod] of Object.entries(PIECES)) {
        const emitted = p.emit(mod);
        const lifted = p.lift(emitted.code); // must not throw
        const lt = t2(lifted.losses);
        if (lt.length && !(id in LIFT_ALLOW))
          bad.push(`${id}/${piece}: lift T2 ${lt.join(",")}`);
      }
    }
    expect(bad).toEqual([]);
  });

  // Verified representatives claiming the whole nested module with no
  // emit T2: emit -> lift -> Python executes to calc(10) = 23.
  for (const id of ["moonscript", "pike", "vimscript", "wren", "xtend"]) {
    test(`${id}: nested module executes to 23 via Python`, () => {
      const p = byId.get(id)!;
      const emitted = p.emit(NESTED);
      expect(t2(emitted.losses)).toEqual([]);
      const lifted = p.lift(emitted.code);
      expect(t2(lifted.losses)).toEqual([]);
      expect(runPython(python.emit(lifted.module).code)).toBe("23");
    });
  }

  test("enum/struct/class lower to consts + ctor/method fns", () => {
    for (const id of ["gap", "squirrel", "viper", "acl2"]) {
      const p = byId.get(id)!;
      const e = p.emit(NESTED);
      const code = e.code.toLowerCase();
      expect(code).toContain("color_green");
      expect(code).toContain("point_new");
      expect(code).toContain("counter_add");
      expect(code).toContain("counter_new");
    }
  });

  test("boogie keeps native datatype enum, lowers struct/class", () => {
    const e = byId.get("boogie")!.emit(NESTED);
    expect(e.code).toContain("datatype Color");
    expect(e.code).toContain("Point_new");
    expect(e.code).toContain("Counter_add");
  });

  test("interface (fieldless class, empty method) lowers, not T2", () => {
    for (const id of ["gap", "mercury", "miranda", "dedukti", "aiken"]) {
      const p = byId.get(id)!;
      const e = p.emit(PIECES.iface!);
      expect(t2(e.losses).filter((c) => /class|interface|struct/.test(c)))
        .toEqual([]);
      expect(e.code.toLowerCase()).toContain("shape_area");
    }
  });

  test("unsupported lambda/map stays T2-declared, stubbed parseably", () => {
    for (const [id, constructs] of [
      ["gap", ["gap/lambda", "gap/map"]],
      ["boogie", ["boogie/lambda", "boogie/map"]],
      ["mercury", ["mercury/lambda", "mercury/map"]],
    ] as const) {
      const p = byId.get(id)!;
      const e = p.emit(NESTED);
      for (const c of constructs) expect(t2(e.losses)).toContain(c);
      expect(t2(p.lift(e.code).losses)).toEqual([]);
    }
  });

  test("repr-none struct/class stays T2 (no fake representation)", () => {
    const ats = byId.get("ats")!;
    expect(t2(ats.emit(PIECES.structUse!).losses)).toContain("ats/struct");
    const kap = byId.get("kap")!;
    expect(t2(kap.emit(NESTED).losses)).toContain("kap/struct");
  });

  test("capturing block lambda is T2, capture-free hoists", () => {
    const capturing = fnMod([
      { kind: "let", name: "f", mutable: true, init: {
        kind: "lambda", params: [{ name: "a" }], body: [
          { kind: "let", name: "z", mutable: true,
            init: bin("+", name("a"), name("x")) },
          { kind: "return", value: name("z") },
        ] } },
      { kind: "return", value: call(name("f"), [int(1)]) },
    ]);
    // moonscript claims lambdas; a capturing block lambda cannot hoist
    const moon = byId.get("moonscript")!;
    const e = moon.emit(capturing);
    expect(t2(e.losses).some((c) => c.includes("lambda"))).toBe(true);
    expect(t2(moon.lift(e.code).losses)).toEqual([]);
    // capture-free block lambda (lamBlock piece) is not refused there
    expect(t2(moon.emit(PIECES.lamBlock!).losses)
      .filter((c) => c.includes("lambda"))).toEqual([]);
  });

  test("nested def + nested enum lift (brace family)", () => {
    const p = byId.get("angelscript")!;
    const def = p.lift(
      "int calc(int x) { function add(a) { return a + x; } return add(1); }");
    expect(t2(def.losses)).toEqual([]);
    expect(JSON.stringify(def.module)).toContain('"add"');
    const en = p.lift(
      "int calc(int x) { enum Color { Red, Green, Blue } " +
      "return Color_Green + x; }");
    expect(t2(en.losses)).toEqual([]);
    expect(JSON.stringify(en.module)).toContain("Color_Green");
  });

  test("compound assignment: nested index/member/**=/%= round-trip", () => {
    for (const id of ["moonscript", "pike", "wren", "gap", "squirrel"]) {
      const p = byId.get(id)!;
      const e = p.emit(PIECES.compNest!);
      expect(t2(p.lift(e.code).losses)).toEqual([]);
    }
    // execution: t = 2**3 % 5 = 3; g[0][1] = 12; calc prints 15
    const moon = byId.get("moonscript")!;
    const lifted = moon.lift(moon.emit(PIECES.compNest!).code);
    expect(runPython(python.emit(lifted.module).code)).toBe("15");
  });
});

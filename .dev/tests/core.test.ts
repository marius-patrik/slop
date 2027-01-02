// Core translator tests: language presets, IR round-trip, refusal, validation.
// Run: bun test tests/core.test.ts
import { describe, expect, test } from "bun:test";
import {
  Refusal,
  definePreset,
  getPreset,
  listPresets,
  translate,
  tryTranslate,
  type LanguagePreset,
} from "../../packages/kernel/src/index";

const TS_ADD = `export function add(a: number, b: number): number {
  return a + b;
}
`;

const PY_ADD = `def add(a: int, b: int) -> int:
    return a + b
`;

describe("TS -> Python", () => {
  test("function, params, return type and body survive", () => {
    const r = translate(TS_ADD, "ts", "python");
    expect(r.code).toContain("def add(a: float, b: float) -> float:");
    expect(r.code).toContain("return (a + b)");
    expect(r.report.schema).toBe("slop.loss/1");
    expect(r.report.source).toBe("lang/typescript");
    expect(r.report.target).toBe("lang/python");
    expect(r.report.refused).toBe(false);
  });

  test("semantics delta is reported T1, never silent", () => {
    const r = translate(TS_ADD, "typescript", "python");
    expect(r.report.tier).toBe("T1");
    const constructs = r.report.entries.map((e) => e.construct);
    expect(constructs).toContain("semantics/intOverflow"); // float53 -> bigint
    expect(constructs).toContain("semantics/division"); // float -> floor
    expect(r.report.entries.every((e) => e.code === "SLOP-LOSS-001")).toBe(true);
  });

  test("control flow + console.log -> print", () => {
    const src = `export function sumTo(n: number): number {
  let total = 0;
  for (let i = 1; i <= n; i++) {
    total += i;
  }
  return total;
}
console.log(sumTo(10));
`;
    const r = translate(src, "ts", "python");
    expect(r.code).toContain("def sumTo(n: float) -> float:");
    expect(r.code).toContain("for i in range(1, n + 1):"); // canonical range loop
    expect(r.code).toContain("print(sumTo(10))");
    expect(r.code).not.toContain("console.log");
  });

  test("names resolve by name, id and extension alike", () => {
    for (const from of ["ts", "typescript", "TypeScript", "lang/typescript", "tsx"])
      expect(translate(TS_ADD, from, "py").code).toContain("def add");
  });
});

describe("Python -> TS", () => {
  test("function, int -> number, body survives", () => {
    const r = translate(PY_ADD, "python", "ts");
    expect(r.code).toContain("export function add(a: number, b: number): number {");
    expect(r.code).toContain("return (a + b);");
    expect(r.report.source).toBe("lang/python");
    expect(r.report.target).toBe("lang/typescript");
    expect(r.report.tier).toBe("T1"); // semantics delta, reported
  });

  test("if/else, for-range and print -> console.log", () => {
    // NB: elif currently fails to lift (T2 Python/parse) — see .agents/PRD.md §6.
    const src = `def clamp(value: int, lo: int, hi: int) -> int:
    if value < lo:
        return lo
    else:
        if value > hi:
            return hi
    return value


def sum_to(n: int) -> int:
    total = 0
    for i in range(1, n + 1):
        total += i
    return total


print(clamp(5, 0, 10))
`;
    const r = translate(src, "py", "typescript");
    expect(r.code).toContain("export function clamp(value: number, lo: number, hi: number): number {");
    expect(r.code).toContain("else");
    expect(r.code).toContain("for (let i = 1; i < (n + 1); i++)");
    expect(r.code).toContain("console.log(clamp(5, 0, 10))");
  });
});

describe("round-trip IR hash stability", () => {
  test("TS -> Python -> TS -> Python: hash stable after the first cycle", () => {
    // TS number is IR float, Python int is IR int, so a Python-first round
    // trip legitimately changes type once (reported T1). From TS, the cycle
    // is closed: number -> float -> number -> float, same IR every lap.
    const py1 = translate(TS_ADD, "ts", "python");
    const ts2 = translate(py1.code, "python", "ts");
    const py2 = translate(ts2.code, "ts", "python");
    expect(ts2.code).toContain("export function add(a: number, b: number): number {");
    expect(py2.code).toBe(py1.code);
    expect(py2.irHash).toBe(py1.irHash);
  });

  test("same source lifts to the same hash deterministically", () => {
    expect(translate(TS_ADD, "ts", "python").irHash)
      .toBe(translate(TS_ADD, "ts", "python").irHash);
    expect(translate(PY_ADD, "python", "ts").irHash)
      .toMatch(/^[0-9a-f]{8}$/);
  });

  test("same-language translation is T0 with an empty report", () => {
    const r = translate(TS_ADD, "ts", "typescript");
    expect(r.report.tier).toBe("T0");
    expect(r.report.entries).toEqual([]);
    expect(r.code).toContain("function add");
  });
});

describe("refusal (T2, never silent)", () => {
  // Note: eval/exec are flagged when they head a statement (see
  // src/langs/python.ts parseStmt); `x = eval(...)` is not currently caught.
  const PY_EVAL = `eval("1 + 1")\n`;

  test("python eval -> TS throws Refusal carrying the report", () => {
    let caught: unknown;
    try { translate(PY_EVAL, "python", "ts"); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(Refusal);
    const report = (caught as Refusal).report;
    expect(report.tier).toBe("T2");
    expect(report.refused).toBe(true);
    expect(report.entries.some(
      (e) => e.tier === "T2" && e.construct === "python/eval" && e.code === "SLOP-LOSS-002",
    )).toBe(true);
  });

  test("tryTranslate returns refusal as data instead of throwing", () => {
    const r = tryTranslate(PY_EVAL, "python", "ts");
    expect("refused" in r && r.refused).toBe(true);
    if ("refused" in r) {
      expect(r.report.tier).toBe("T2");
      expect(r.report.entries.map((e) => e.construct)).toContain("python/eval");
    }
  });

  test("eval inside a function body is refused too", () => {
    const r = tryTranslate(`def run(code: str) -> None:\n    eval(code)\n`, "python", "ts");
    expect("refused" in r && r.refused).toBe(true);
  });

  test("--allow-lossy equivalent: emits, but T2 stays in the report", () => {
    const r = translate(PY_EVAL, "python", "ts", { allowLossy: true });
    expect(r.code).toContain(`eval("1 + 1")`);
    expect(r.report.tier).toBe("T2");
    expect(r.report.refused).toBe(false);
  });

  test("unparseable source refuses as T2 <lang>/parse, not a crash or silent pass", () => {
    const r = tryTranslate("def broken(:\n", "python", "ts");
    expect("refused" in r && r.refused).toBe(true);
    if ("refused" in r)
      expect(r.report.entries.some((e) => e.tier === "T2" && /\/parse$/.test(e.construct)))
        .toBe(true);
  });
});

describe("unknown language", () => {
  test("translate throws, naming the known languages", () => {
    expect(() => translate(TS_ADD, "klingon", "python")).toThrow(/unknown language "klingon"/);
    expect(() => translate(TS_ADD, "ts", "klingon")).toThrow(/known:.*TypeScript/);
    expect(() => getPreset("klingon")).toThrow(/definePreset/);
  });

  test("tryTranslate does not swallow unknown-language errors as refusals", () => {
    expect(() => tryTranslate(TS_ADD, "klingon", "python")).toThrow(/unknown language/);
  });
});

describe("preset semantics validation", () => {
  const base = {
    schema: "slop.preset/1",
    id: "lang/testlang",
    name: "TestLang",
    extensions: ["tl"],
    lift: () => { throw new Error("unused"); },
    emit: () => { throw new Error("unused"); },
  } as unknown as LanguagePreset;

  test("every semantics field is mandatory", () => {
    const full = {
      intOverflow: "wrap", division: "trunc", truthiness: "c-like",
      null: "null", string: "utf8", async: "none", memory: "gc",
    } as const;
    for (const key of Object.keys(full)) {
      const semantics = { ...full } as Record<string, string>;
      delete semantics[key];
      expect(() => definePreset({ ...base, semantics } as LanguagePreset))
        .toThrow(new RegExp(`SLOP-PRESET-001.*semantics\\.${key} undeclared`));
    }
    expect(() => definePreset({ ...base, semantics: undefined } as unknown as LanguagePreset))
      .toThrow(/SLOP-PRESET-001/);
  });

  test("bad preset id is rejected", () => {
    const semantics = {
      intOverflow: "wrap", division: "trunc", truthiness: "c-like",
      null: "null", string: "utf8", async: "none", memory: "gc",
    } as const;
    expect(() => definePreset({ ...base, id: "TestLang", semantics } as LanguagePreset))
      .toThrow(/SLOP-PRESET-001 bad preset id/);
  });

  test("failed validation registers nothing", () => {
    expect(listPresets().map((p) => p.id)).not.toContain("lang/testlang");
    expect(() => getPreset("testlang")).toThrow(/unknown language/);
  });

  test("built-in presets all declare full semantics", () => {
    const keys = ["intOverflow", "division", "truthiness", "null", "string", "async", "memory"];
    for (const p of listPresets())
      for (const k of keys)
        expect(p.semantics[k as keyof typeof p.semantics]).toBeTruthy();
    expect(listPresets().map((p) => p.name)).toContain("TypeScript");
    expect(listPresets().map((p) => p.name)).toContain("Python");
  });
});

describe("one canonical IR (PLAN 1)", () => {
  test("projection tags enumerate into canonical tags, one definition", async () => {
    const ir = await import("../../packages/kernel/src/ir");
    expect(ir.IR_SCHEMA).toBe("slop.ir/1");
    for (const tag of Object.values(ir.IR_TAG_MAP.expr))
      expect(ir.EXPR_TAGS).toContain(tag);
    for (const tag of Object.values(ir.IR_TAG_MAP.stmt))
      expect(ir.STMT_TAGS).toContain(tag);
    // no second IR definition file remains
    expect(await Bun.file("packages/kernel/src/convert/ir.ts").exists()).toBe(false);
  });

  test("Counter crosses canonical IR losslessly and emits identically", async () => {
    const { viewModuleToCanonical, canonicalModuleToView } =
      await import("../../packages/kernel/src/ir");
    const src = `export class Counter { count = 0;
      inc(): number { this.count += 1; return this.count; } }
      export function add(a: number, b = 2): number { return a + b; }`;
    for (const to of ["python", "rust", "go", "typescript"]) {
      const r = translate(src, "ts", to);
      expect(r.canonicalIr.body.map((s) => s.k)).toContain("classDecl");
      const back = canonicalModuleToView(r.canonicalIr);
      expect(back.losses).toEqual([]);
      const again = viewModuleToCanonical(back.module);
      expect(again.losses).toEqual([]);
      expect(JSON.stringify(again.module.body)).toBe(JSON.stringify(r.canonicalIr.body));
    }
  });

  test("canonical-only constructs project with named losses, never silent", async () => {
    const { canonicalModuleToView } = await import("../../packages/kernel/src/ir");
    const { convertSource } = await import("../../packages/kernel/src/convert/frontend");
    const { module } = convertSource("Panel.tsx",
      `export function Panel() { return <section className="flex">hi</section>; }`);
    const view = canonicalModuleToView(module);
    expect(view.losses.some((l) => l.construct === "ir/jsx")).toBe(true);
  });
});

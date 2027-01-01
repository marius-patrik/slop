// MEGACOOK4 track B: corpus compile-failed for the doc-embed /
// check-only targets amaranth, makefile, systemd-unit, objective-cpp.
// Before: 24 compile-failed / 12 refused of 36 (9 cases x 4 targets).
// Root causes: doc embeds rendered as invalid variables
// (`$slop = doc`, `blocks = [object Object]`, no make target / no
// ExecStart), amaranth empty __init__ + output signal = a param +
// print/fn-call/for-accumulate emitted as host Python, objective-cpp
// missing Foundation header (NSLog/NSString undeclared) plus
// NSString* concat / int-typed string/array lets / `int[]` params.
// After: 0 compile-failed; makefile/systemd check-ok (skipped
// differential, check-only), objective-cpp skipped naming the absent
// Foundation headers on non-macOS, amaranth honestly T2-refused.
// Run: bun test tests/megacook4-compilefix.test.ts
import { describe, expect, test } from "bun:test";
import {
  CORPUS, compileCheck, runCorpus, translate, tryTranslate,
  verifyTranslation,
} from "../../packages/kernel/src/index";

const TARGETS = ["amaranth", "makefile", "systemd-unit", "objective-cpp"];
const constructs = (r: { report: { entries: { tier: string; construct: string }[] } }) =>
  r.report.entries.map((e) => `${e.tier} ${e.construct}`);

describe("megacook4 compilefix: corpus targets", () => {
  test("no compile-failed for amaranth/makefile/systemd-unit/objective-cpp", async () => {
    const report = await runCorpus(CORPUS, { targets: TARGETS });
    expect(report.summary.total).toBe(CORPUS.length * 4);
    expect(report.summary["compile-failed"]).toBe(0);
    expect(report.summary.mismatch).toBe(0);
    expect(report.summary["run-failed"]).toBe(0);
    const byTarget = (to: string) =>
      report.entries.filter((e) => e.to === to).map((e) => e.status);
    // check-only: compile check passes, differential honestly skipped
    for (const to of ["makefile", "systemd-unit"]) {
      // every case skipped (check-only) or refused (no try form)
      expect(byTarget(to).filter((s) => s === "skipped" || s === "refused").length, to)
        .toBe(CORPUS.length);
      expect(byTarget(to).filter((s) => s === "refused").length, to)
        .toBeGreaterThan(0);
    }
    expect(byTarget("amaranth").every((s) => s === "refused")).toBe(true);
    // objective-cpp: skipped (Foundation env) or refused, never failed
    expect(byTarget("objective-cpp")
      .every((s) => s === "skipped" || s === "refused")).toBe(true);
  }, 120_000);
});

describe("makefile / systemd-unit doc embed", () => {
  const py = "def add(a: int, b: int) -> int:\n    return a + b\nprint(add(2, 3))\n";

  test("makefile: commented listing + no-op target, make -n passes", async () => {
    const r = translate(py, "python", "makefile", { quietSemantics: true });
    expect(r.code).toContain("# export function add");
    expect(r.code).toContain("all:");
    expect(r.code).not.toContain("$slop");
    expect(constructs(r)).toContain("T1 makefile/doc-embed");
    const check = await compileCheck(r.code, "makefile");
    if (check.tool) expect(check.status).toBe("ok");
  });

  test("makefile: vars-only and plain-object inputs get a default target", async () => {
    for (const [src, from] of [["FOO = bar\n", "makefile"],
                               ['{"a b": 1}', "json"]] as const) {
      const r = translate(src, from, "makefile", { quietSemantics: true });
      expect(r.code).toContain("all:");
      expect(constructs(r)).toContain("T1 makefile/default-target");
      const check = await compileCheck(r.code, "makefile");
      if (check.tool) expect(check.status, r.code).toBe("ok");
    }
  });

  test("systemd-unit: commented listing + loadable service", async () => {
    const r = translate(py, "python", "systemd-unit", { quietSemantics: true });
    expect(r.code).toContain("; export function add");
    expect(r.code).toContain("[Service]\nExecStart=/bin/true");
    expect(r.code).not.toContain("[object Object]");
    expect(constructs(r)).toContain("T1 systemd-unit/doc-embed");
    const check = await compileCheck(r.code, "systemd-unit");
    if (check.tool) expect(check.status).toBe("ok");
  });

  test("systemd-unit: flat keys and missing ExecStart are fixed with T1s", async () => {
    const flat = translate('{"a": 1}', "json", "systemd-unit",
      { quietSemantics: true });
    expect(flat.code).toContain("[Unit]\na = 1");
    expect(flat.code).toContain("ExecStart = /bin/true");
    expect(constructs(flat)).toContain("T1 systemd-unit/flat-keys");
    expect(constructs(flat)).toContain("T1 systemd-unit/exec-start-default");
    const check = await compileCheck(flat.code, "systemd-unit");
    if (check.tool) expect(check.status).toBe("ok");
    // a real unit keeps its ExecStart, no default invented
    const real = translate("[Service]\nExecStart=/bin/app\n",
      "systemd-unit", "systemd-unit");
    expect(real.code).toContain("ExecStart = /bin/app");
    expect(constructs(real)).not.toContain("T1 systemd-unit/exec-start-default");
  });
});

describe("amaranth emit", () => {
  test("clamp: fresh output signal, default-first conditional returns", async () => {
    const r = translate(
      "def clamp(value: int, lo: int, hi: int) -> int:\n" +
      "    if value < lo:\n        return lo\n" +
      "    elif value > hi:\n        return hi\n    return value\n",
      "python", "amaranth");
    expect(r.code).toContain("self.y = Signal(8)");
    expect(r.code).toContain("m.d.comb += self.y.eq(self.value)");
    expect(r.code).not.toContain("self.value.eq(self.lo)");
    const check = await compileCheck(r.code, "amaranth");
    if (check.tool) expect(check.status).toBe("ok");
  });

  test("empty __init__ gets pass (was IndentationError)", () => {
    const r = translate("def f() -> None:\n    pass\n", "python", "amaranth",
      { quietSemantics: true });
    expect(r.code).toContain("def __init__(self):\n        pass");
  });

  test("print / fn-call / signal-bound for-accumulate refuse T2", () => {
    const r = tryTranslate(CORPUS[0]!.source, "python", "amaranth",
      { quietSemantics: true });
    expect("refused" in r && r.refused).toBe(true);
    if ("report" in r) {
      expect(constructs(r)).toContain("T2 amaranth/print");
      expect(constructs(r)).toContain("T2 amaranth/for-generate-bound");
      expect(constructs(r)).toContain("T2 amaranth/for-accumulate");
    }
  });

  test("simple fn verifies as check-only with compile ok", async () => {
    const r = await verifyTranslation(
      "def add(a: int, b: int) -> int:\n    return a + b\n",
      "python", "amaranth");
    expect(r.status).toBe("skipped");
    expect(r.targetCompile?.status).toBe("ok");
  });
});

describe("objective-cpp emit", () => {
  test("Foundation header + helpers; no NSLog %O / NSString* concat", () => {
    const r = translate(CORPUS[4]!.source, CORPUS[4]!.from, "objective-cpp",
      { quietSemantics: true });
    expect(r.code).toStartWith("#import <Foundation/Foundation.h>");
    expect(r.code).toContain("std::string shout(std::string s)");
    expect(r.code).toContain("std::string name = \"slop\";");
    expect(r.code).toContain("slopPrint(");
    expect(r.code).not.toContain("NSLog");
    expect(r.code).not.toContain("NSString* shout");
  });

  test("collections: NSArray*/NSDictionary* lets, unboxed index/for-each", () => {
    const r = translate(CORPUS[5]!.source, CORPUS[5]!.from, "objective-cpp",
      { quietSemantics: true });
    expect(r.code).toContain("NSDictionary* counts = @{@\"a\": @(1)");
    expect(r.code).toContain("NSArray* nums = @[@(5)");
    expect(r.code).toContain("[(counts[@\"a\"]) intValue]");
    expect(r.code).toContain("for (NSNumber *n_ in nums)");
    const arr = translate(CORPUS[2]!.source, CORPUS[2]!.from, "objective-cpp",
      { quietSemantics: true });
    expect(arr.code).toContain("int count_even(NSArray* xs)");
    expect(arr.code).not.toContain("int[]");
  });

  test("class decl refuses T2 instead of emitting `Counter this`", () => {
    const c = CORPUS.find((x) => x.name === "classes-counter")!;
    const r = tryTranslate(c.source, c.from, "objective-cpp",
      { quietSemantics: true });
    expect("refused" in r && r.refused).toBe(true);
    if ("report" in r)
      expect(constructs(r)).toContain("T2 objective-cpp/class");
  });

  test("own emit lifts back without undeclared T2 (helpers stripped)", () => {
    const emitted = translate(CORPUS[1]!.source, CORPUS[1]!.from,
      "objective-cpp", { quietSemantics: true });
    const back = tryTranslate(emitted.code, "objective-cpp", "python",
      { quietSemantics: true, allowLossy: true });
    expect("code" in back && back.code).toContain("def fib");
    if ("report" in back)
      expect(constructs(back).filter((c) => c.startsWith("T2"))).toEqual([]);
  });
});

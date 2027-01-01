// Loss algebra + verify tiers (src/loss-algebra.ts, src/verify-tiers.ts).
import { describe, expect, test } from "bun:test";
import type { LossEntry, LossReport, Tier } from "../../packages/kernel/src/loss";
import {
  accumulateTier, assertBudget, assertNeverDowngrades, BudgetExceededError,
  ChainMismatchError, checkBudget, compareTier, composeChain, composeReports,
  constructCovers, countsByTier, dedupeEntries, dedupeWithCounts, diffReports,
  entryKey, explainDiff, explainReport, mergeEntries, mergeReports,
  normalizeEntries, normalizeReport, pruneSubsumed, subsumes, tierJoin,
  tierLeq, tierMeet, tierRank, worstTier,
} from "../../packages/kernel/src/loss-algebra";
import {
  checkTierClaim, generateFuzzInputs, highestContiguousPassed,
  modelCheckStub, replayCounterexample, runVerifyTiers, seededRandom,
  stampEvidence, summarizeEvidence,
} from "../../packages/kernel/src/verify-tiers";

const e = (tier: Tier, construct: string, message = "m",
  span?: LossEntry["span"]): LossEntry =>
  ({ code: tier === "T2" ? "SLOP-LOSS-002" : "SLOP-LOSS-001",
     tier, construct, message, span });

const report = (source: string, target: string, entries: LossEntry[],
  refused = entries.some((x) => x.tier === "T2")): LossReport => ({
  schema: "slop.loss/1", source, target, refused, entries,
  tier: worstTier(entries),
});

describe("tier lattice T0<T1<T2", () => {
  test("join is max, meet is min, order is total", () => {
    expect(tierJoin("T0", "T1")).toBe("T1");
    expect(tierJoin("T2", "T1")).toBe("T2");
    expect(tierJoin("T0", "T0")).toBe("T0");
    expect(tierMeet("T2", "T1")).toBe("T1");
    expect(tierMeet("T0", "T2")).toBe("T0");
    expect(tierLeq("T0", "T2")).toBe(true);
    expect(tierLeq("T2", "T1")).toBe(false);
    expect(compareTier("T1", "T2")).toBeLessThan(0);
    expect([tierRank("T0"), tierRank("T1"), tierRank("T2")]).toEqual([0, 1, 2]);
    for (const a of ["T0", "T1", "T2"] as Tier[])
      for (const b of ["T0", "T1", "T2"] as Tier[]) {
        expect(tierRank(tierJoin(a, b))).toBeGreaterThanOrEqual(tierRank(a));
        expect(tierRank(tierJoin(a, b))).toBeGreaterThanOrEqual(tierRank(b));
      }
  });

  test("worstTier / countsByTier", () => {
    expect(worstTier([])).toBe("T0");
    expect(worstTier([e("T1", "a/b")])).toBe("T1");
    expect(worstTier([e("T1", "a/b"), e("T2", "a/c")])).toBe("T2");
    expect(countsByTier([e("T1", "a/b"), e("T1", "a/c"), e("T2", "a/d")]))
      .toEqual({ T0: 0, T1: 2, T2: 1 });
  });
});

describe("dedupe + subsumption", () => {
  test("exact duplicates collapse with counts; span/message distinguish", () => {
    const a = e("T1", "python/eval", "bridged");
    expect(dedupeEntries([a, { ...a }, e("T1", "python/eval", "other")]))
      .toHaveLength(2);
    expect(dedupeWithCounts([a, { ...a }, { ...a }])[0]!.count).toBe(3);
    const spanned = e("T1", "python/eval", "bridged", { start: 0, end: 4, line: 1 });
    expect(entryKey(a)).not.toBe(entryKey(spanned));
    expect(entryKey(a, { ignoreSpan: true }))
      .toBe(entryKey(spanned, { ignoreSpan: true }));
    expect(dedupeEntries([a, spanned], { ignoreSpan: true })).toHaveLength(1);
  });

  test("constructCovers: exact, namespace, wildcard — nothing fuzzier", () => {
    expect(constructCovers("python/eval", "python/eval")).toBe(true);
    expect(constructCovers("python/", "python/eval")).toBe(true);
    expect(constructCovers("python/*", "python/eval")).toBe(true);
    expect(constructCovers("python/eval", "python/eval2")).toBe(false);
    expect(constructCovers("python/eval", "python/")).toBe(false);
  });

  test("stronger entry subsumes weaker same construct; weaker never does", () => {
    const t1 = e("T1", "python/eval", "bridged");
    const t2 = e("T2", "python/eval", "native only");
    expect(subsumes(t2, t1)).toBe(true);
    expect(subsumes(t1, t2)).toBe(false);
    expect(pruneSubsumed([t1, t2])).toEqual([t2]);
    // different constructs both survive
    expect(pruneSubsumed([t1, e("T2", "rust/borrow")])).toHaveLength(2);
    // equal tier, different messages: distinct losses, both survive
    expect(pruneSubsumed([t1, e("T1", "python/eval", "other")])).toHaveLength(2);
    // namespace T2 subsumes member T1
    expect(pruneSubsumed([t1, e("T2", "python/*", "all native")]))
      .toHaveLength(1);
    // mutually-subsuming pair (differ only by code): exactly one survives
    const codeA = { ...t1, code: "SLOP-LOSS-001" };
    const codeB = { ...t1, code: "SLOP-LOSS-099" };
    expect(pruneSubsumed([codeA, codeB])).toHaveLength(1);
    expect(normalizeEntries([codeA, codeB])).toHaveLength(1);
  });

  test("span scoping: unscoped covers scoped, narrow span does not cover wide", () => {
    const wide = e("T2", "python/eval", "x", { start: 0, end: 100, line: 1 });
    const narrowT1 = e("T1", "python/eval", "y", { start: 10, end: 20, line: 2 });
    const outsideT1 = e("T1", "python/eval", "z", { start: 200, end: 210, line: 9 });
    expect(subsumes(wide, narrowT1)).toBe(true);
    expect(subsumes(wide, outsideT1)).toBe(false);
    expect(subsumes(e("T2", "python/eval"), narrowT1)).toBe(true);
    expect(subsumes(narrowT1, e("T2", "python/eval"))).toBe(false);
  });

  test("normalize is tier-preserving and idempotent", () => {
    const entries = [e("T1", "a/b"), e("T1", "a/b"), e("T2", "a/b", "worse"),
      e("T1", "c/d")];
    const once = normalizeEntries(entries);
    expect(worstTier(once)).toBe(worstTier(entries));
    expect(normalizeEntries(once)).toEqual(once);
    expect(once).toHaveLength(2);
    const r = normalizeReport(report("python", "go", entries));
    expect(r.tier).toBe("T2");
    expect(r.entries).toHaveLength(2);
  });
});

describe("merge", () => {
  test("parallel reports: join tier, sticky refused, dedupe across inputs", () => {
    const a = report("python", "go", [e("T1", "python/eval")], false);
    const b = report("python", "go", [e("T1", "python/eval"), e("T1", "python/print")], false);
    const m = mergeReports([a, b]);
    expect(m.tier).toBe("T1");
    expect(m.entries).toHaveLength(2);
    expect(m.refused).toBe(false);
    const refused = report("python", "go", [e("T2", "python/eval", "no")]);
    expect(mergeReports([a, refused]).tier).toBe("T2");
    expect(mergeReports([a, refused]).refused).toBe(true);
    // allowLossy T2 (refused=false) merged with clean stays unrefused but T2
    const lossy = report("python", "go", [e("T2", "python/eval", "no")], false);
    const ml = mergeReports([a, lossy]);
    expect(ml.tier).toBe("T2");
    expect(ml.refused).toBe(false);
    expect(mergeReports([a], { source: "proj", target: "go" }).source).toBe("proj");
    expect(() => mergeReports([])).toThrow();
    expect(mergeEntries([[e("T1", "a/b")], [e("T1", "a/b")]])).toHaveLength(1);
  });
});

describe("compose / chain accumulation", () => {
  const ab = report("lang/python", "lang/go", [e("T1", "python/print")], false);
  const bc = report("lang/go", "lang/rust", [], false);
  const cd = report("lang/rust", "lang/c", [e("T2", "rust/borrow", "native")]);

  test("A->B->C: exact later hop never downgrades earlier loss", () => {
    const c = composeReports(ab, bc);
    expect(c.source).toBe("lang/python");
    expect(c.target).toBe("lang/rust");
    expect(c.tier).toBe("T1");
    expect(c.prefixTiers).toEqual(["T1", "T1"]);
    expect(c.entries[0]).toMatchObject({ step: 0, from: "lang/python", to: "lang/go" });
    expect(c.steps.map((s) => s.tier)).toEqual(["T1", "T0"]);
  });

  test("three hops accumulate to worst; refused sticky; prefixes monotonic", () => {
    const c = composeChain([ab, bc, cd]);
    expect(c.tier).toBe("T2");
    expect(c.refused).toBe(true);
    expect(c.prefixTiers).toEqual(["T1", "T1", "T2"]);
    expect(() => assertNeverDowngrades(c.prefixTiers)).not.toThrow();
    expect(() => assertNeverDowngrades(["T1", "T0"])).toThrow(/downgraded/);
    expect(accumulateTier("T2", "T0")).toBe("T2");
    expect(accumulateTier("T0", "T1")).toBe("T1");
  });

  test("same loss on two hops is kept twice (provenance), deduped within a hop", () => {
    const dup = report("go", "rust", [e("T1", "go/print"), e("T1", "go/print")], false);
    const first = report("python", "go", [e("T1", "go/print")], false);
    const c = composeChain([first, dup]);
    expect(c.entries).toHaveLength(2);
    expect(c.entries.map((x) => x.step)).toEqual([0, 1]);
  });

  test("mismatched chain throws; lang/ prefix is not a mismatch", () => {
    expect(() => composeReports(ab, cd)).toThrow(ChainMismatchError);
    const bare = report("go", "rust", [], false);
    expect(composeReports(ab, bare).target).toBe("rust");
    expect(composeChain([ab, cd], { allowMismatch: true }).tier).toBe("T2");
    expect(() => composeChain([])).toThrow();
  });
});

describe("budget", () => {
  const r = report("python", "go", [
    e("T1", "python/print"), e("T1", "python/eval"), e("T1", "python/eval"),
  ], false);

  test("within budget passes; each cap reports its own violation", () => {
    expect(checkBudget(r, { maxTier: "T1", maxEntries: 5 }).ok).toBe(true);
    // duplicates normalized before counting: 2 real entries, not 3
    expect(checkBudget(r, { maxEntries: 2 }).ok).toBe(true);
    const bad = checkBudget(r, {
      maxTier: "T0", maxT1: 1, forbiddenConstructs: ["python/eval"],
      allowedConstructs: ["python/print"], maxPerConstruct: 0,
    });
    expect(bad.ok).toBe(false);
    expect(bad.violations.map((v) => v.kind)).toContain("tier");
    expect(bad.violations.map((v) => v.kind)).toContain("t1-count");
    expect(bad.violations.map((v) => v.kind)).toContain("construct-forbidden");
    expect(bad.violations.map((v) => v.kind)).toContain("construct-not-allowed");
    expect(bad.violations.map((v) => v.kind)).toContain("per-construct");
    expect(() => assertBudget(r, { maxTier: "T0" })).toThrow(BudgetExceededError);
    expect(assertBudget(r, { maxTier: "T1" }).ok).toBe(true);
  });

  test("T2 caps and wildcard forbidden", () => {
    const t2 = report("python", "go", [e("T2", "python/eval", "no")]);
    expect(checkBudget(t2, { maxT2: 0 }).violations[0]!.kind).toBe("t2-count");
    expect(checkBudget(t2, { forbiddenConstructs: ["python/*"] }).ok).toBe(false);
    expect(checkBudget([], {}).ok).toBe(true);
  });
});

describe("explain / diff", () => {
  test("explainReport: header, worst-first, chain line", () => {
    const text = explainReport(report("python", "go",
      [e("T1", "python/print", "bridged"), e("T2", "python/eval", "native")]));
    expect(text).toContain("python -> go: tier T2 (REFUSED)");
    expect(text.indexOf("python/eval")).toBeLessThan(text.indexOf("python/print"));
    expect(explainReport(report("python", "go", []))).toContain("exact");
    const chain = composeChain([
      report("python", "go", [e("T1", "python/print")], false),
      report("go", "rust", [], false),
    ]);
    expect(explainReport(chain)).toContain("cumulative T1");
  });

  test("diffReports: added/removed/unchanged, tier delta both ways", () => {
    const before = report("python", "go", [e("T2", "python/eval", "no"),
      e("T1", "python/print")]);
    const after = report("python", "go", [e("T1", "python/print")], false);
    const d = diffReports(before, after);
    expect(d.removed.map((x) => x.construct)).toEqual(["python/eval"]);
    expect(d.added).toHaveLength(0);
    expect(d.unchanged).toHaveLength(1);
    expect(d.tierDelta).toBe("better");
    expect(d.refusedFrom).toBe(true);
    expect(d.refusedTo).toBe(false);
    expect(diffReports(after, before).tierDelta).toBe("worse");
    expect(diffReports(after, after).tierDelta).toBe("same");
    expect(explainDiff(before, after)).toContain("- [T2] python/eval");
  });
});

describe("verify tier evidence (pure)", () => {
  test("stamp + contiguous-passed + claim check", () => {
    const ev = [
      stampEvidence("V0", "pass", "parsed"),
      stampEvidence("V1", "skipped", "only transpile"),
      stampEvidence("V2", "pass", "trace ok"),
    ];
    expect(ev[0]!.passed).toBe(true);
    expect(ev[1]!.passed).toBe(false);
    expect(ev[1]!.label).toContain("SKIPPED");
    // V2 pass behind skipped V1 does not round up
    expect(highestContiguousPassed(ev)).toBe("V0");
    expect(checkTierClaim(ev, "V0").ok).toBe(true);
    expect(checkTierClaim(ev, "V2").ok).toBe(false);
    expect(checkTierClaim(ev, "V2").reason).toContain("V1");
    expect(checkTierClaim([], "V0").ok).toBe(false);
    expect(summarizeEvidence(ev)).toContain("highest contiguous passed tier: V0");
    expect(highestContiguousPassed([])).toBeNull();
  });

  test("V4 stub: never pass, claim always refused, scope recorded", () => {
    const stub = modelCheckStub({ stateVars: ["n"], properties: ["n >= 0"] });
    expect(stub.status).toBe("stub");
    expect(stub.passed).toBe(false);
    expect(stub.label).toContain("STUB");
    expect(stub.detail).toContain("NO model checker");
    expect((stub.data as any).scope.properties).toEqual(["n >= 0"]);
    const allPass = (["V0", "V1", "V2", "V3"] as const)
      .map((t) => stampEvidence(t, "pass", "ok"));
    expect(checkTierClaim([...allPass, stub], "V3").ok).toBe(true);
    expect(checkTierClaim([...allPass, stub], "V4").ok).toBe(false);
    expect(modelCheckStub().detail).toContain("no model scope");
  });

  test("fuzz inputs are deterministic per seed, edges first", () => {
    expect(generateFuzzInputs(7, 6)).toEqual(generateFuzzInputs(7, 6));
    expect(generateFuzzInputs(7, 6)).not.toEqual(generateFuzzInputs(8, 6));
    expect(generateFuzzInputs(1, 4)).toEqual(["0\n", "1\n", "-1\n", "0\n0\n"]);
    const r = seededRandom(3);
    const vals = [r(), r(), r()];
    expect(vals.every((v) => v >= 0 && v < 1)).toBe(true);
  });
});

describe("runVerifyTiers (real toolchains: python3 + bun)", () => {
  test("python->python stdin echo: V0..V3 pass, V4 stub", async () => {
    const r = await runVerifyTiers("x = input()\nprint(x)\n", "python", "python", {
      stdin: "hi\n", inputs: ["a\n", "42\n"], fuzzCount: 0,
      modelScope: { properties: ["echo preserves input"] },
    });
    expect(r.evidence.map((x) => x.tier)).toEqual(["V0", "V1", "V2", "V3", "V4"]);
    expect(r.passedTiers).toEqual(["V0", "V1", "V2", "V3"]);
    expect(r.highestContiguousPassed).toBe("V3");
    expect(r.evidence[4]!.status).toBe("stub");
    expect(r.verdict).toBe("passed-requested");
    expect(r.counterexamples).toHaveLength(0);
    expect(checkTierClaim(r.evidence, "V3").ok).toBe(true);
    expect(checkTierClaim(r.evidence, "V4").ok).toBe(false);
  }, 30_000);

  test("python->typescript: transpile-only check does not earn V1, V2 still runs", async () => {
    const r = await runVerifyTiers("print(1 + 2)\n", "python", "typescript", {
      upTo: "V2", tools: { tsc: null },
    });
    const v1 = r.evidence.find((x) => x.tier === "V1")!;
    expect(v1.status).toBe("skipped");
    expect(v1.detail).toContain("transpile");
    expect(v1.detail).toContain("lint: not run");
    expect(r.evidence.find((x) => x.tier === "V0")!.status).toBe("pass");
    expect(r.evidence.find((x) => x.tier === "V2")!.status).toBe("pass");
    expect(r.highestContiguousPassed).toBe("V0");
    expect(r.verdict).toBe("incomplete");
  }, 30_000);

  test("mismatch/failure records a replayable counterexample", async () => {
    // input() is not defined in emitted TS: V2 fails with a record.
    const r = await runVerifyTiers("x = input()\nprint(x)\n", "python", "typescript", {
      upTo: "V3", stdin: "hi\n", fuzzCount: 0, inputs: ["hi\n"],
      tools: { tsc: null },
    });
    const v2 = r.evidence.find((x) => x.tier === "V2")!;
    expect(v2.status).toBe("fail");
    expect(r.counterexamples).toHaveLength(1);
    const ce = r.counterexamples[0]!;
    expect(ce.schema).toBe("slop.counterexample/1");
    expect(ce.stdin).toBe("hi\n");
    expect(ce.sourceStdout).toBe("hi\n");
    expect(ce.replay).toEqual(
      { kind: "verifyTranslation", from: "python", to: "typescript", stdin: "hi\n" });
    // V3 not run after V2 fail (stamped skipped, reason named)
    expect(r.evidence.find((x) => x.tier === "V3")!.status).toBe("skipped");
    expect(r.verdict).toBe("failed");
    const replay = await replayCounterexample(ce, { tools: { tsc: null } });
    expect(replay.reproduced).toBe(true);
  }, 30_000);

  test("V3 property failure + generated inputs are stamped honestly", async () => {
    const r = await runVerifyTiers("print(7)\n", "python", "python", {
      upTo: "V3", fuzzCount: 2, fuzzSeed: 5,
      property: (_input, srcOut) => srcOut === "8\n" || "expected 8",
    });
    const v3 = r.evidence.find((x) => x.tier === "V3")!;
    expect(v3.status).toBe("fail");
    expect(v3.detail).toContain("property failed");
    expect(v3.counterexample!.reason).toContain("expected 8");
  }, 30_000);

  test("missing toolchain: V0 skipped, never a pass", async () => {
    const r = await runVerifyTiers("print(1)\n", "python", "typescript", {
      upTo: "V1",
      tools: { python3: null, tsc: null, bun: null, node: null },
    });
    expect(r.evidence[0]!.status).toBe("skipped");
    expect(r.passedTiers).toHaveLength(0);
    expect(r.highestContiguousPassed).toBeNull();
    expect(r.verdict).toBe("incomplete");
  }, 30_000);

  test("refused translation: V0 refused, later tiers stamped, V4 still stub", async () => {
    const r = await runVerifyTiers("def f(:\n", "python", "typescript", {});
    expect(r.evidence[0]!.status).toBe("refused");
    expect(r.evidence.map((x) => x.status))
      .toEqual(["refused", "skipped", "skipped", "skipped", "stub"]);
    expect(r.verdict).toBe("refused");
    expect(r.code).toBe("");
    expect(r.lossReport!.tier).toBe("T2");
  }, 30_000);
});

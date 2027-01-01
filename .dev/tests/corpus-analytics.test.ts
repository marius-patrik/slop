// megacook4 corpus/verify track: refusal analytics, shard partition,
// source-side caching (the 60s corpus flake), toolchain honesty
// (checkable ≠ runnable, spec-only ≠ coverage), timeout partial output.
import { describe, expect, test } from "bun:test";
import "../../packages/kernel/src/langs/index";
import {
  CORPUS, VERIFIABLE_LANGS, analyzeCorpus, runCode, runCorpus,
  toolchainInventory, verifyTranslation,
  type CorpusEntry, type CorpusReport,
} from "../../packages/kernel/src/index";

const PY = "print(1 + 2)\n";

function entry(partial: Partial<CorpusEntry>): CorpusEntry {
  return {
    case: "c1", from: "python", to: "rust", tags: [], status: "refused",
    reason: "", checkMode: null, checkTool: null, durationMs: 1,
    result: { verified: false, status: "refused", reason: "", code: "",
      from: "python", to: "rust" },
    ...partial,
  } as CorpusEntry;
}
function refusedWith(construct: string, to: string, caseName = "c1"): CorpusEntry {
  return entry({ to, case: caseName, result: {
    verified: false, status: "refused", reason: "", code: "", from: "python", to,
    report: { schema: "slop.loss/1", source: "python", target: to, tier: "T2",
      refused: true,
      entries: [{ code: "SLOP-LOSS-002", tier: "T2", construct, message: `no ${construct}` }] },
  } });
}
function fakeReport(entries: CorpusEntry[]): CorpusReport {
  const summary = { total: entries.length, verified: 0, "compile-ok": 0, mismatch: 0,
    "compile-failed": 0, "run-failed": 0, skipped: 0, refused: 0 } as CorpusReport["summary"];
  for (const e of entries) summary[e.status]++;
  const tc = (lang: string, executable: boolean, presetRegistered: boolean,
    checkMode: "compile" | "syntax" | null, runnable: boolean | null) => ({
    lang, executable, presetRegistered, checkMode,
    checkTool: checkMode ? "tool" : null, tools: [], runnerTools: null, runnable });
  return { entries, summary, toolchains: [
    tc("python", true, true, "compile", true),
    tc("kotlin", true, false, null, false),   // spec-only
    tc("json", false, true, "syntax", null),  // check-only
  ],
    durationMs: 1, totalJobs: entries.length, shard: null };
}

describe("analyzeCorpus", () => {
  test("shared construct ranks by entries and counts target leverage", () => {
    const a = analyzeCorpus(fakeReport([
      refusedWith("template/fn", "astro"), refusedWith("template/fn", "vue"),
      refusedWith("template/fn", "svelte", "c2"),
      refusedWith("rust/borrow", "rust"),
      refusedWith("python/eval", "go"),
    ]));
    expect(a.refusals[0]).toMatchObject({ construct: "template/fn", entries: 3, targets: 3, side: "shared" });
    expect(a.refusals[0]!.cases).toEqual(["c1", "c2"]);
    expect(a.refusals.find((r) => r.construct === "rust/borrow")!.side).toBe("emit");
    expect(a.refusals.find((r) => r.construct === "python/eval")!.side).toBe("parse");
    expect(a.fullyRefusedTargets).toContain("rust");
  });

  test("crash and no-preset refusals are classified, not lumped into T2", () => {
    const a = analyzeCorpus(fakeReport([
      entry({ to: "kotlin", reason: 'no preset registered for "kotlin" — verify spec exists' }),
      entry({ to: "bash", reason: "translation crashed (emitter bug, not T2): RangeError: x" }),
    ]));
    expect(a.refusals.find((r) => r.construct === "no-preset:kotlin")!.side).toBe("no-preset");
    expect(a.refusals.find((r) => r.construct === "crash:bash")!.side).toBe("crash");
  });

  test("skipped classified by kind and missing tool", () => {
    const a = analyzeCorpus(fakeReport([
      entry({ status: "skipped", to: "rust", reason: "no rustc on PATH — rust not checked" }),
      entry({ status: "skipped", to: "go", reason: "no go on PATH — go not checked" }),
      entry({ status: "skipped", to: "json", reason: "json is check-only (data); differential run impossible" }),
      entry({ status: "skipped", to: "sql", reason: "plpgsql not applicable" }),
    ]));
    expect(a.skippedByKind).toEqual({ "check-only": 1, "missing-tool": 2, other: 1 });
    expect(a.skippedByTool).toEqual([
      { tool: "go", entries: 1, targets: 1 }, { tool: "rustc", entries: 1, targets: 1 }]);
  });

  test("toolchain honesty: spec-only named, differential-possible is strict", () => {
    const a = analyzeCorpus(fakeReport([]));
    expect(a.toolchains.specOnly).toEqual(["kotlin"]);
    expect(a.toolchains.specs).toBe(3);
    // python: preset+checker+runner here; kotlin spec-only, json check-only
    expect(a.toolchains.differentialPossible).toBe(1);
  });
});

describe("toolchainInventory honesty", () => {
  test("checkable is not runnable: ocamlc present, ocaml absent", () => {
    const [info] = toolchainInventory(["ocaml"], { tools: { ocamlc: "/bin/true", ocaml: null } });
    expect(info!.checkMode).not.toBeNull();
    expect(info!.runnable).toBe(false);
    expect(info!.runnerTools).toEqual([{ name: "ocaml", path: null }]);
  });

  test("any-of runner sets: typescript runnable via bun alone or node alone", () => {
    expect(toolchainInventory(["typescript"], { tools: { bun: "/bin/true", node: null } })[0]!.runnable).toBe(true);
    expect(toolchainInventory(["typescript"], { tools: { bun: null, node: "/bin/true" } })[0]!.runnable).toBe(true);
    expect(toolchainInventory(["typescript"], { tools: { bun: null, node: null } })[0]!.runnable).toBe(false);
  });

  test("all-required runner sets: java needs javac AND java", () => {
    expect(toolchainInventory(["java"], { tools: { javac: "/bin/true", java: null } })[0]!.runnable).toBe(false);
    expect(toolchainInventory(["java"], { tools: { javac: "/bin/true", java: "/bin/true" } })[0]!.runnable).toBe(true);
  });

  test("every executable spec declares runner tools; check-only reports null", () => {
    for (const info of toolchainInventory(VERIFIABLE_LANGS)) {
      if (info.executable) expect(info.runnerTools, info.lang).not.toBeNull();
      else expect(info.runnable, info.lang).toBeNull();
    }
  });

  test("kotlin/swift are spec-only until a preset registers", () => {
    for (const lang of ["kotlin", "swift"]) {
      const [info] = toolchainInventory([lang]);
      // If a preset lands later this flips true — either way it must
      // agree with whether translation can start (next test).
      expect(typeof info!.presetRegistered).toBe("boolean");
    }
    expect(toolchainInventory(["python"])[0]!.presetRegistered).toBe(true);
    expect(toolchainInventory(["v"])[0]!.presetRegistered).toBe(true); // lang/v, not verilog
  });
});

describe("verifyTranslation corpus fixes", () => {
  test("spec-only target: named gap, not emitter crash", async () => {
    if (toolchainInventory(["kotlin"])[0]!.presetRegistered) return; // preset landed
    const r = await verifyTranslation(PY, "python", "kotlin");
    expect(r.status).toBe("refused");
    expect(r.reason).toContain('no preset registered for "kotlin"');
    expect(r.reason).not.toContain("emitter bug");
  });

  test("shared sourceCache: source compile/run happen once across targets", async () => {
    const sourceCache = new Map();
    const [a, b] = await Promise.all([
      verifyTranslation(PY, "python", "javascript", { sourceCache }),
      verifyTranslation(PY, "python", "typescript", { sourceCache }),
    ]);
    expect(a.status).toBe("verified");
    expect(b.status).toBe("verified");
    // Same promise result object = source side ran once, not per target.
    expect(a.sourceCompile).toBe(b.sourceCompile!);
    expect(a.sourceRun).toBe(b.sourceRun!);
    expect(sourceCache.size).toBe(1);
  });

  test("timeout returns partial stdout instead of discarding it", async () => {
    if (!toolchainInventory(["bash"])[0]!.checkTool) return;
    const t0 = Date.now();
    const r = await runCode("echo hi; sleep 30\n", "bash", { timeoutMs: 400 });
    expect(r.status).toBe("timeout");
    expect(r.stdout).toContain("hi");
    expect(Date.now() - t0).toBeLessThan(10_000);
  });
});

describe("exec timer hygiene", () => {
  test("CLI verify exits promptly after printing (no dangling deadline timer)", async () => {
    const proc = Bun.spawn(["bun", "packages/kernel/src/cli.ts", "verify", "--from", "python", "--to", "kotlin", "-"],
      { stdin: new TextEncoder().encode(PY), stdout: "pipe", stderr: "pipe" });
    const code = await Promise.race([
      proc.exited,
      new Promise<null>((r) => setTimeout(() => r(null), 20_000)),
    ]);
    if (code === null) proc.kill("SIGKILL");
    expect(code).not.toBeNull();
    expect(await new Response(proc.stdout).text()).toContain("kotlin");
  });
});

describe("runCorpus sharding", () => {
  const cases = CORPUS.filter((c) => ["add-clamp-sum", "strings-concat"].includes(c.name));
  const opts = { targets: ["javascript", "typescript", "python", "bash"] };

  test("shards partition the full corpus: disjoint, union complete", async () => {
    const full = await runCorpus(cases, opts);
    const shards = await Promise.all([0, 1, 2].map((index) =>
      runCorpus(cases, { ...opts, shard: { index, count: 3 } })));
    const key = (e: CorpusEntry) => `${e.case}->${e.to}`;
    const sharded = shards.flatMap((s) => s.entries.map(key));
    expect(new Set(sharded).size).toBe(sharded.length);
    expect(sharded.sort()).toEqual(full.entries.map(key).sort());
    for (const s of shards) expect(s.totalJobs).toBe(full.entries.length);
    // verdicts agree shard vs full
    const fullStatus = new Map(full.entries.map((e) => [key(e), e.status]));
    for (const s of shards) for (const e of s.entries)
      expect(e.status).toBe(fullStatus.get(key(e)));
  });

  test("invalid shard throws instead of silently running everything", async () => {
    await expect(runCorpus(cases, { ...opts, shard: { index: 3, count: 3 } })).rejects.toThrow(/invalid shard/);
    await expect(runCorpus(cases, { ...opts, shard: { index: 0, count: 0 } })).rejects.toThrow(/invalid shard/);
  });

  test("entries carry durationMs and progress fires per entry", async () => {
    let calls = 0;
    const report = await runCorpus(cases, { ...opts, onProgress: () => calls++ });
    expect(calls).toBe(report.entries.length);
    for (const e of report.entries) expect(e.durationMs).toBeGreaterThanOrEqual(0);
    // inventory is presets ∪ specs: kotlin present either way
    expect(report.toolchains.some((t) => t.lang === "kotlin")).toBe(true);
  });
});

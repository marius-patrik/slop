// megacook5 corpus/verify track: try/class/async/template-fn cases,
// sole-blocker refusal analytics, construct-side normalisation,
// skipped detail, tag filtering, deduped T2 refusal reasons.
import { describe, expect, test } from "bun:test";
import {
  CORPUS, TEMPLATE_TARGETS, analyzeCorpus, runCode, runCorpus,
  toolchainInventory, verifyTranslation,
  type CorpusEntry, type CorpusReport,
} from "../src/index";

const corpusCase = (name: string) => CORPUS.find((c) => c.name === name)!;
const NEW_CASES = [
  "errors-try-in-loop", "classes-account", "async-chain",
  "async-try-catch", "template-fn-greet",
];

function entry(partial: Partial<CorpusEntry>): CorpusEntry {
  return {
    case: "c1", from: "python", to: "rust", tags: [], status: "refused",
    reason: "", checkMode: null, checkTool: null, durationMs: 1,
    result: { verified: false, status: "refused", reason: "", code: "",
      from: "python", to: "rust" },
    ...partial,
  } as CorpusEntry;
}
function refusedWith(
  constructs: string[], to: string,
  opts: { caseName?: string; from?: string; tags?: string[] } = {},
): CorpusEntry {
  const from = opts.from ?? "python";
  return entry({ to, from, case: opts.caseName ?? "c1", tags: opts.tags ?? [],
    result: {
      verified: false, status: "refused", reason: "", code: "", from, to,
      report: { schema: "slop.loss/1", source: from, target: to, tier: "T2",
        refused: true,
        entries: constructs.map((construct) => ({
          code: "SLOP-LOSS-002", tier: "T2" as const, construct,
          message: `no ${construct}` })) },
    } });
}
function fakeReport(entries: CorpusEntry[]): CorpusReport {
  const summary = { total: entries.length, verified: 0, "compile-ok": 0, mismatch: 0,
    "compile-failed": 0, "run-failed": 0, skipped: 0, refused: 0 } as CorpusReport["summary"];
  for (const e of entries) summary[e.status]++;
  return { entries, summary, toolchains: [], durationMs: 1,
    totalJobs: entries.length, shard: null };
}

describe("megacook5 corpus cases", () => {
  test("try/class/async/template-fn cases present, tagged, stdout pinned", async () => {
    for (const name of NEW_CASES) {
      const c = corpusCase(name);
      expect(c.tags?.length, name).toBeGreaterThan(0);
      expect(c.expectedStdout, name).toBeTruthy();
      const r = await runCode(c.source, c.from);
      expect(r.status, name).toBe("ok");
      expect(r.stdout, name).toBe(c.expectedStdout);
    }
    expect(corpusCase("errors-try-in-loop").tags).toContain("try");
    expect(corpusCase("classes-account").tags).toContain("class");
    expect(corpusCase("async-chain").tags).toContain("async");
    expect(corpusCase("async-try-catch").tags).toEqual(["async", "try"]);
    expect(corpusCase("template-fn-greet").tags).toContain("template-fn");
    // every built-in case is tagged + pinned, so byTag has no gaps
    for (const c of CORPUS) {
      expect(c.tags?.length, c.name).toBeGreaterThan(0);
      expect(c.expectedStdout, c.name).toBeTruthy();
    }
    expect(new Set(CORPUS.map((c) => c.name)).size).toBe(CORPUS.length);
  }, 60_000);

  test("new construct cases verify where the toolchain is present", async () => {
    const checks: [string, string[]][] = [
      ["errors-try-in-loop", ["typescript", "javascript"]],
      ["classes-account", ["typescript", "javascript"]],
      ["async-chain", ["typescript", "python"]],
      ["async-try-catch", ["typescript", "python"]],
    ];
    for (const [name, targets] of checks) {
      const c = corpusCase(name);
      for (const to of targets) {
        const r = await verifyTranslation(c.source, c.from, to);
        expect(r.status, `${name} -> ${to}: ${r.reason}`).toBe("verified");
        expect(r.targetOut).toBe(c.expectedStdout);
      }
    }
    // class/try also verify on the compiled present toolchains
    for (const name of ["errors-try-in-loop", "classes-account"]) {
      const c = corpusCase(name);
      for (const to of ["cpp", "perl"]) {
        if (!toolchainInventory([to])[0]!.checkTool) continue;
        const r = await verifyTranslation(c.source, c.from, to);
        expect(r.status, `${name} -> ${to}: ${r.reason}`).toBe("verified");
      }
    }
  }, 60_000);

  test("template-fn case: 21 check-only targets, refuse or skip, never verify", async () => {
    expect(TEMPLATE_TARGETS.length).toBe(21);
    for (const info of toolchainInventory(TEMPLATE_TARGETS)) {
      expect(info.executable, info.lang).toBe(false);
      expect(info.presetRegistered, info.lang).toBe(true);
      expect(info.entryName, info.lang)
        .toMatch(/template|component framework|stylesheet/);
      expect(info.runnable, info.lang).toBeNull();
    }
    const report = await runCorpus([corpusCase("template-fn-greet")]);
    expect(report.entries.length).toBe(21);
    for (const e of report.entries) {
      // today: refused template/fn; after fn emission lands there:
      // skipped check-only. Either way never a differential verdict.
      expect(["refused", "skipped"], `${e.to}: ${e.reason}`).toContain(e.status);
      if (e.status === "refused")
        expect(e.reason, e.to).toContain("template/fn");
    }
    const a = analyzeCorpus(report);
    expect(a.byTag["template-fn"]!.refused ?? 0)
      .toBe(report.summary.refused);
    if (report.summary.refused > 0) {
      const g = a.refusals.find((r) => r.construct === "template/fn")!;
      expect(g.side).toBe("shared");
      expect(g.soleBlockerEntries).toBe(g.entries);
      expect(g.mentions).toBe(g.entries * 3); // greet + shout + _main
      expect(g.targetList).toEqual([...TEMPLATE_TARGETS].sort());
    }
  }, 60_000);
});

describe("refusal analytics deepen", () => {
  test("sole-blocker discounts co-occurring constructs", () => {
    const a = analyzeCorpus(fakeReport([
      // template/fn alone on 2 entries; async+try together on 3
      refusedWith(["template/fn", "template/fn", "template/fn"], "jinja"),
      refusedWith(["template/fn"], "vue"),
      refusedWith(["bash/async", "bash/try"], "bash"),
      refusedWith(["bash/async", "bash/try"], "bash", { caseName: "c2" }),
      refusedWith(["bash/async", "bash/try"], "bash", { caseName: "c3" }),
    ]));
    expect(a.refusedEntries).toBe(5);
    // ranked by sole-blocker: template/fn (2 sole) beats bash/async
    // (3 entries, 0 sole) — fixing async alone unblocks nothing here
    expect(a.refusals[0]!.construct).toBe("template/fn");
    expect(a.refusals[0]).toMatchObject({
      entries: 2, mentions: 4, soleBlockerEntries: 2, targets: 2 });
    const async = a.refusals.find((r) => r.construct === "bash/async")!;
    expect(async).toMatchObject({ entries: 3, soleBlockerEntries: 0, side: "emit" });
    expect(async.targetList).toEqual(["bash"]);
    expect(async.exampleEntry).toEqual({ case: "c1", from: "python", to: "bash" });
    const bash = a.refusalsByFamily.find((f) => f.family === "bash")!;
    expect(bash).toMatchObject({ entries: 3, soleBlockerEntries: 0, constructs: 2 });
    const tpl = a.refusalsByFamily.find((f) => f.family === "template")!;
    expect(tpl).toMatchObject({ entries: 2, soleBlockerEntries: 2, constructs: 1 });
  });

  test("construct side normalises display prefixes, not prefix-matching", () => {
    const a = analyzeCorpus(fakeReport([
      refusedWith(["posix shell/try"], "posix-shell"),
      refusedWith(["vue sfc/try"], "vue"),
      refusedWith(["objective-c++/try"], "objective-cpp"),
      refusedWith(["objc/async"], "objective-c"),
      refusedWith(["TypeScript/parse"], "python", { from: "typescript" }),
      // java construct aimed at javascript is NOT emit-side
      refusedWith(["java/try"], "javascript"),
      refusedWith(["template/fn"], "jinja"),
    ]));
    const side = (c: string) => a.refusals.find((r) => r.construct === c)!.side;
    expect(side("posix shell/try")).toBe("emit");
    expect(side("vue sfc/try")).toBe("emit");
    expect(side("objective-c++/try")).toBe("emit");
    expect(side("objc/async")).toBe("emit");
    expect(side("TypeScript/parse")).toBe("parse");
    expect(side("java/try")).toBe("shared");
    expect(side("template/fn")).toBe("shared");
  });

  test("byTag, skippedDetail, targetCoverage", () => {
    const a = analyzeCorpus(fakeReport([
      entry({ status: "verified", to: "typescript", tags: ["try"] }),
      refusedWith(["bash/try"], "bash", { tags: ["try", "async"] }),
      entry({ status: "skipped", to: "jinja", tags: ["template-fn"],
        reason: "jinja is check-only (template; needs a host app); " +
          "compile checks: python ok via python3, jinja skipped " +
          "(no jinja2 on PATH — jinja not checked); differential run impossible" }),
      entry({ status: "skipped", to: "json", tags: [],
        reason: "json is check-only (data); compile checks: python ok, json ok via jq" }),
      entry({ status: "skipped", to: "rust", tags: ["class"],
        reason: "no rustc on PATH — rust not checked" }),
      entry({ status: "skipped", to: "sql", tags: ["class"],
        reason: "emitted SQL is PostgreSQL plpgsql — sqlite3 cannot parse it" }),
    ]));
    expect(a.byTag["try"]).toEqual({ verified: 1, refused: 1 });
    expect(a.byTag["async"]).toEqual({ refused: 1 });
    expect(a.byTag["(untagged)"]).toEqual({ skipped: 1 });
    expect(a.skippedDetail["check-only-missing-checker"]).toBe(1);
    expect(a.skippedDetail["check-only-checked"]).toBe(1);
    expect(a.skippedDetail["missing-tool"]).toBe(1);
    expect(a.skippedDetail["not-applicable"]).toBe(1);
    expect(Object.values(a.skippedDetail).reduce((x, y) => x + y, 0)).toBe(4);
    // missing checker inside a check-only skip still counts as installable
    expect(a.skippedByTool).toContainEqual({ tool: "jinja2", entries: 1, targets: 1 });
    expect(a.skippedByTool).toContainEqual({ tool: "rustc", entries: 1, targets: 1 });
    expect(a.targetCoverage.verifiedAtLeastOnce).toEqual(["typescript"]);
    expect(a.targetCoverage.tried).toBe(6);
    expect(a.targetCoverage.neverVerified).toContain("bash");
    expect(a.fullyRefusedTargets).toEqual(["bash"]);
  });
});

describe("runCorpus tag filtering + validation", () => {
  test("tags select cases; unknown tag and duplicate names throw", async () => {
    const report = await runCorpus(CORPUS, {
      tags: ["template-fn"], targets: ["jinja", "vue"],
    });
    expect(report.entries.map((e) => e.case))
      .toEqual(["template-fn-greet", "template-fn-greet"]);
    expect(report.entries[0]!.tags).toContain("template-fn");
    await expect(runCorpus(CORPUS, { tags: ["no-such-tag"] }))
      .rejects.toThrow(/unknown corpus tag/);
    const dup = [corpusCase("async-chain"), corpusCase("async-chain")];
    await expect(runCorpus(dup)).rejects.toThrow(/duplicate corpus case/);
  }, 60_000);

  test("refusal reason names T2 constructs once, with mention count", async () => {
    const c = corpusCase("template-fn-greet");
    const r = await verifyTranslation(c.source, c.from, "jinja");
    if (r.status === "refused") {
      expect(r.reason).toBe("translation refused (T2): template/fn (x3)");
    } else {
      // fn emission landed: check-only skip, still never verified
      expect(r.status).toBe("skipped");
    }
    const inv = toolchainInventory(["jinja", "python"]);
    expect(inv[0]!.entryName).toContain("template");
    expect(inv[1]!.entryName).toBe("top-level");
  }, 60_000);
});

// megacook8 verify/corpus track: shells+try corpus cases (every shell
// refuses try today — the sole-blocker vs co-blocked split is the
// signal), shells-array, try-catch-name; construct-side analytics via
// preset display names (kornshell/oil/batch/pari-gp/… were mislabelled
// "shared"); executing-checker honesty (expect/jq/perl checkers run the
// code — a failure there may be runtime, not syntax); gawk checker is
// parse-only via --pretty-print instead of executing BEGIN.
import { describe, expect, test } from "bun:test";
import "../../packages/kernel/src/langs/index";
import {
  CORPUS, SHELL_TARGETS, analyzeCorpus, compileCheck, formatCorpusReport,
  runCode, runCorpus, toolchainInventory, verifyTranslation,
  type CorpusEntry, type CorpusReport,
} from "../../packages/kernel/src/index";

const corpusCase = (name: string) => CORPUS.find((c) => c.name === name)!;
const NEW_CASES = [
  "shells-try-div", "shells-try-in-loop", "shells-array-sum",
  "errors-try-catch-name",
];

function entry(partial: Partial<CorpusEntry>): CorpusEntry {
  return {
    case: "c1", from: "python", to: "rust", tags: [], status: "refused",
    reason: "", checkMode: null, checkTool: null, checkExecutesCode: null,
    durationMs: 1,
    result: { verified: false, status: "refused", reason: "", code: "",
      from: "python", to: "rust" },
    ...partial,
  } as CorpusEntry;
}
function refusedWith(construct: string, to: string): CorpusEntry {
  return entry({ to, result: {
    verified: false, status: "refused", reason: "", code: "",
    from: "python", to,
    report: { schema: "slop.loss/1", source: "python", target: to, tier: "T2",
      refused: true,
      entries: [{ code: "SLOP-LOSS-002", tier: "T2", construct,
        message: `no ${construct}` }] },
  } });
}
function fakeReport(entries: CorpusEntry[]): CorpusReport {
  const summary = { total: entries.length, verified: 0, "compile-ok": 0,
    mismatch: 0, "compile-failed": 0, "run-failed": 0, skipped: 0,
    refused: 0 } as CorpusReport["summary"];
  for (const e of entries) summary[e.status]++;
  return { entries, summary, toolchains: [], durationMs: 1,
    totalJobs: entries.length, shard: null };
}

describe("megacook8 corpus cases", () => {
  test("new cases present, tagged, source stdout pinned and true", async () => {
    expect(CORPUS.length).toBe(40); // orch-s3 +4 and trans-verify +5 core cases 2026-12-28
    for (const name of NEW_CASES) {
      const c = corpusCase(name);
      expect(c.tags?.length, name).toBeGreaterThan(0);
      expect(c.expectedStdout, name).toBeTruthy();
      const r = await runCode(c.source, c.from);
      expect(r.status, name).toBe("ok");
      expect(r.stdout, name).toBe(c.expectedStdout);
    }
    expect(corpusCase("shells-try-div").tags).toEqual(["shell", "try"]);
    expect(corpusCase("shells-try-in-loop").tags).toContain("try");
    expect(corpusCase("shells-array-sum").to).toEqual(SHELL_TARGETS);
  }, 60_000);

  test("shells+try: every shell refuses by name or verifies, never fails", async () => {
    for (const name of ["shells-try-div", "shells-try-in-loop"]) {
      const report = await runCorpus([corpusCase(name)]);
      expect(report.entries.length, name).toBe(SHELL_TARGETS.length);
      expect(report.summary.mismatch, name).toBe(0);
      expect(report.summary["compile-failed"], name).toBe(0);
      expect(report.summary["run-failed"], name).toBe(0);
      for (const e of report.entries) {
        // Today all 15 refuse <shell>/try; a landed try form flips an
        // entry to verified (present shell) or skipped (missing shell,
        // named) — both legitimate, an unnamed outcome is not.
        expect(["refused", "skipped", "verified"], `${name} ${e.to}: ${e.reason}`)
          .toContain(e.status);
        if (e.status === "refused")
          expect(e.reason, `${name} ${e.to}`).toContain("/try");
        if (e.status === "skipped")
          expect(e.reason, `${name} ${e.to}`).toMatch(/\bno [\w.+-]+ on PATH/);
      }
      // The discriminating split: some shells refuse try as the SOLE
      // blocker (one try-form from verifying), others co-block on
      // expr/fn/host constructs. Both sides non-empty or the case
      // stopped telling them apart.
      const a = analyzeCorpus(report);
      const tryGroups = a.refusals.filter((r) => r.construct.endsWith("/try"));
      expect(tryGroups.length, name).toBeGreaterThan(0);
      expect(tryGroups.every((r) => r.side === "emit"), name).toBe(true);
      expect(tryGroups.some((r) => r.soleBlockerEntries > 0), name).toBe(true);
      expect(report.summary.refused, name).toBeGreaterThan(0);
    }
  }, 60_000);

  test("shells-array-sum verifies on present bash/zsh/awk", async () => {
    const report = await runCorpus([corpusCase("shells-array-sum")]);
    expect(report.summary.mismatch).toBe(0);
    expect(report.summary["compile-failed"]).toBe(0);
    expect(report.summary["run-failed"]).toBe(0);
    for (const to of ["bash", "zsh", "awk"]) {
      if (toolchainInventory([to])[0]!.runnable !== true) continue;
      const e = report.entries.find((x) => x.to === to)!;
      expect(e.status, `${to}: ${e.reason}`).toBe("verified");
      expect(e.result.targetOut).toBe("26\n8\n");
    }
    for (const e of report.entries)
      if (e.status === "skipped")
        expect(e.reason, e.to).toMatch(/\bno [\w.+-]+ on PATH/);
  }, 60_000);

  test("errors-try-catch-name verifies where try exists and runs", async () => {
    const c = corpusCase("errors-try-catch-name");
    for (const to of ["typescript", "javascript", "cpp", "perl"]) {
      if (toolchainInventory([to])[0]!.runnable !== true) continue;
      const r = await verifyTranslation(c.source, c.from, to);
      expect(r.status, `${to}: ${r.reason}`).toBe("verified");
      expect(r.targetOut).toBe("caught\ndone\n");
    }
    // Shells refuse it by construct, never mismatch.
    const r = await verifyTranslation(c.source, c.from, "bash");
    expect(["refused", "verified"]).toContain(r.status);
    if (r.status === "refused") expect(r.reason).toContain("bash/try");
  }, 60_000);
});

describe("megacook8 construct-side analytics", () => {
  test("display-name prefixes are emit-side, not shared", () => {
    const a = analyzeCorpus(fakeReport([
      refusedWith("kornshell/try", "ksh"),
      refusedWith("oil / osh/try", "oil"),
      refusedWith("batch / cmd.exe/try", "batch"),
      refusedWith("pari/gp/try", "pari-gp"),
      refusedWith("pl/i/try", "pl-i"),
      refusedWith("f#/try", "fsharp"),
      refusedWith("sagemath/try", "sage"),
      refusedWith("vlang/try", "v"),
      refusedWith("q (kdb+)/try", "q"),
      refusedWith("standard ml/try", "sml"),
      refusedWith("05ab1e/try", "abe05"),
      refusedWith("binary lambda calculus/try", "binary-lambda"),
      refusedWith("idris/forRange", "idris2"),
      refusedWith("lean/async", "lean4"),
      refusedWith("k/assign", "k-framework"),
      refusedWith("k/try", "k"),
      // genuinely cross-target: stays shared
      refusedWith("template/fn", "vue"),
      refusedWith("chain/print", "aiken"),
      refusedWith("clojure/while-assign", "clojurescript"),
      // parse side via display name
      refusedWith("TypeScript/parse", "rust"),
    ]));
    const side = Object.fromEntries(a.refusals.map((r) => [r.construct, r.side]));
    for (const construct of [
      "kornshell/try", "oil / osh/try", "batch / cmd.exe/try", "pari/gp/try",
      "pl/i/try", "f#/try", "sagemath/try", "vlang/try", "q (kdb+)/try",
      "standard ml/try", "05ab1e/try", "binary lambda calculus/try",
      "idris/forRange", "lean/async", "k/assign", "k/try",
    ]) expect(side[construct], construct).toBe("emit");
    expect(side["template/fn"]).toBe("shared");
    expect(side["chain/print"]).toBe("shared");
    expect(side["clojure/while-assign"]).toBe("shared");
    // TypeScript/parse with from=python is neither side here.
    expect(side["TypeScript/parse"]).toBe("shared");
  });

  test("one emitter, two spellings, one family (no double-counted entry)", () => {
    const e = entry({ to: "batch", result: {
      verified: false, status: "refused", reason: "", code: "",
      from: "python", to: "batch",
      report: { schema: "slop.loss/1", source: "python", target: "batch",
        tier: "T2", refused: true,
        entries: [
          { code: "SLOP-LOSS-002", tier: "T2",
            construct: "batch / cmd.exe/try", message: "no try" },
          { code: "SLOP-LOSS-002", tier: "T2",
            construct: "batch/expr", message: "no expr" },
        ] },
    } });
    const a = analyzeCorpus(fakeReport([e]));
    expect(a.refusalsByFamily).toHaveLength(1);
    expect(a.refusalsByFamily[0]).toMatchObject(
      { family: "batch", entries: 1, constructs: 2 });
  });

  test("tagCoverage counts distinct targets, not inflated entries", () => {
    const a = analyzeCorpus(fakeReport([
      entry({ case: "t1", to: "bash", tags: ["try"], status: "verified" }),
      entry({ case: "t2", to: "bash", tags: ["try"], status: "verified" }),
      entry({ case: "t1", to: "zsh", tags: ["try"], status: "refused" }),
      entry({ case: "t2", to: "zsh", tags: ["try"], status: "refused" }),
      entry({ case: "t1", to: "fish", tags: ["try"], status: "skipped" }),
    ]));
    expect(a.byTag.try).toEqual({ verified: 2, refused: 2, skipped: 1 });
    expect(a.tagCoverage.try).toEqual({
      entries: 5, targetsTried: 3, targetsVerified: ["bash"],
      targetsRefusedEveryTime: 1,
    });
  });
});

describe("megacook8 executing-checker honesty", () => {
  test("compileCheck flags checkers that execute the code", async () => {
    const cases: [string, string, Record<string, string | null> | undefined, boolean][] = [
      ["puts hi\n", "expect", undefined, false], // parse-only checker (megacook10/orch-s3)
      [".\n", "jq", undefined, true],
      ["print 1;\n", "perl", undefined, true],
      ["echo hi\n", "bash", undefined, false],
      ["print(1)\n", "python", undefined, false],
      // parse-only checkers that describe themselves with "executed"
      ["x\n", "julia", { julia: "/bin/true" }, false],
      ["x\n", "r", { Rscript: "/bin/true" }, false],
      ["x\n", "elvish", { elvish: "/bin/true" }, true],
      ["x\n", "factor", { "factor-lang": "/bin/true" }, true],
      // awk fallback (no gawk) executes BEGIN; gawk checker does not
      ["x\n", "awk", { gawk: null, awk: "/bin/true" }, true],
    ];
    for (const [code, lang, tools, expected] of cases) {
      const r = await compileCheck(code, lang, tools ? { tools } : undefined);
      if (r.status === "skipped" && !tools) continue; // tool absent here
      expect(r.executesCode, `${lang}: ${r.reason}`).toBe(expected);
    }
    const inv = toolchainInventory(["awk", "expect", "bash", "rust"]);
    const byLang = Object.fromEntries(inv.map((t) => [t.lang, t]));
    if (byLang.awk!.checkTool === "gawk")
      expect(byLang.awk!.checkExecutesCode).toBe(false);
    if (byLang.expect!.checkTool)
      expect(byLang.expect!.checkExecutesCode).toBe(false);
    // rustc may be installed off-PATH (~/.cargo/bin): then the checker
    // is present and parse/compile-only (false); absent => null.
    if (byLang.rust!.checkTool)
      expect(byLang.rust!.checkExecutesCode).toBe(false);
    else expect(byLang.rust!.checkExecutesCode ?? null).toBeNull();
  }, 60_000);

  test("gawk checker parses without executing BEGIN, still rejects bad syntax", async () => {
    if (!toolchainInventory(["awk"])[0]!.checkTool) return;
    const good = await compileCheck('BEGIN { print "ran-begin" }\n', "awk");
    if (good.tool !== "gawk") return; // plain-awk fallback executes, noted
    expect(good.status).toBe("ok");
    expect(good.stdout).not.toContain("ran-begin");
    expect(good.executesCode).toBe(false);
    const bad = await compileCheck("BEGIN { x = }\n", "awk");
    expect(bad.status).toBe("failed");
    expect(bad.executesCode).toBe(false);
  }, 60_000);

  test("executing-checker failure is labelled may-be-runtime, in analytics too", async () => {
    // arrays-while -> expect: emitted Tcl parses but crashes at runtime
    // (foreach over a braced list) during the executing check.
    if (!toolchainInventory(["expect"])[0]!.checkTool) return;
    const c = corpusCase("arrays-while");
    const r = await verifyTranslation(c.source, c.from, "expect");
    if (r.status === "verified") return; // emitter fixed upstream
    expect(r.status).toBe("compile-failed");
    expect(r.targetCompile!.executesCode).toBe(true);
    expect(r.reason).toContain("may be a runtime failure, not syntax");
    const report = await runCorpus([c], { targets: ["expect"] });
    const a = analyzeCorpus(report);
    expect(a.failures).toHaveLength(1);
    expect(a.failures[0]!.checkExecutesCode).toBe(true);
    expect(formatCorpusReport(report))
      .toContain("failures via executing checker");
    expect(report.entries[0]!.checkExecutesCode).toBe(true);
  }, 60_000);
});

// megacook7 verify/corpus track: shell/template-loop/esoteric/bool/
// match corpus cases, slash-joined missing-tool analytics (multi-
// checker skips were misclassified "not-applicable" and undercounted
// in skippedByTool), crash/no-preset refusal families, jinja python-
// module checker fallback (named skip when the module is absent).
import { describe, expect, test } from "bun:test";
import {
  CORPUS, ESOTERIC_TARGETS, SHELL_TARGETS, TEMPLATE_TARGETS,
  VERIFIABLE_LANGS, analyzeCorpus, canonicalLang, compileCheck, runCode,
  runCorpus, toolchainInventory, verifyTranslation,
  type CorpusEntry, type CorpusReport,
} from "../../packages/kernel/src/index";
import { listPresets } from "../../packages/kernel/src/preset";
import { TAXONOMY } from "../../packages/kernel/src/taxonomy";

const corpusCase = (name: string) => CORPUS.find((c) => c.name === name)!;
const NEW_CASES = [
  "shells-fn-loop-cond", "template-loop-cond", "esoteric-add-print",
  "bool-nested-loop", "match-label",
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
function fakeReport(entries: CorpusEntry[]): CorpusReport {
  const summary = { total: entries.length, verified: 0, "compile-ok": 0, mismatch: 0,
    "compile-failed": 0, "run-failed": 0, skipped: 0, refused: 0 } as CorpusReport["summary"];
  for (const e of entries) summary[e.status]++;
  return { entries, summary, toolchains: [], durationMs: 1,
    totalJobs: entries.length, shard: null };
}

describe("megacook7 corpus cases", () => {
  test("new cases present, tagged, source stdout pinned and true", async () => {
    for (const name of NEW_CASES) {
      const c = corpusCase(name);
      expect(c.tags?.length, name).toBeGreaterThan(0);
      expect(c.expectedStdout, name).toBeTruthy();
      const r = await runCode(c.source, c.from);
      expect(r.status, name).toBe("ok");
      expect(r.stdout, name).toBe(c.expectedStdout);
    }
    expect(corpusCase("shells-fn-loop-cond").tags).toContain("shell");
    expect(corpusCase("template-loop-cond").tags).toContain("template-loop");
    expect(corpusCase("esoteric-add-print").tags).toContain("esoteric");
    expect(corpusCase("bool-nested-loop").tags).toContain("nested-loop");
    expect(corpusCase("match-label").tags).toContain("match");
  }, 60_000);

  test("shell/esoteric target lists: registered, executable, no dupes", () => {
    expect(SHELL_TARGETS.length).toBe(15);
    expect(ESOTERIC_TARGETS.length).toBe(31);
    for (const list of [SHELL_TARGETS, ESOTERIC_TARGETS]) {
      expect(new Set(list).size).toBe(list.length);
      for (const info of toolchainInventory(list)) {
        expect(info.presetRegistered, info.lang).toBe(true);
        expect(info.executable, info.lang).toBe(true);
        expect(info.runnable, info.lang).not.toBeNull();
      }
    }
  });

  test("every preset has a verify spec and vice versa (455 at megacook7)", () => {
    // taxonomy is the builtin registry; listPresets() also picks up
    // spec presets other test files register globally, so compare
    // against TAXONOMY, and separately assert every spec is a preset.
    const presetIds = new Set(listPresets().map((p) => canonicalLang(p.id)));
    expect(TAXONOMY.length).toBe(455);
    expect(VERIFIABLE_LANGS.length).toBe(455);
    expect(new Set(VERIFIABLE_LANGS).size).toBe(455);
    for (const lang of VERIFIABLE_LANGS) expect(presetIds.has(lang), lang).toBe(true);
  });

  test("shells case: verifies on present shells, skips name the shell", async () => {
    const report = await runCorpus([corpusCase("shells-fn-loop-cond")]);
    expect(report.entries.length).toBe(SHELL_TARGETS.length);
    expect(report.summary.mismatch).toBe(0);
    expect(report.summary["compile-failed"]).toBe(0);
    expect(report.summary["run-failed"]).toBe(0);
    for (const e of report.entries) {
      if (e.status === "skipped")
        expect(e.reason, e.to).toMatch(/\bno [\w.+-]+ on PATH/);
      const info = toolchainInventory([e.to])[0]!;
      if (info.runnable === true && e.status !== "refused")
        expect(e.status, `${e.to}: ${e.reason}`).toBe("verified");
    }
    // bash/zsh/posix-shell/awk are the present-shell floor on the VM;
    // wherever they run, this case must differentially verify there.
    for (const to of ["bash", "zsh", "posix-shell", "awk"]) {
      if (toolchainInventory([to])[0]!.runnable !== true) continue;
      const e = report.entries.find((x) => x.to === to)!;
      expect(e.status, `${to}: ${e.reason}`).toBe("verified");
      expect(e.result.targetOut).toBe("7\nbig\n15\n");
    }
  }, 60_000);

  test("template-loop case: 21 check-only targets, refuse or skip, never verify", async () => {
    const report = await runCorpus([corpusCase("template-loop-cond")]);
    expect(report.entries.length).toBe(TEMPLATE_TARGETS.length);
    for (const e of report.entries) {
      expect(["refused", "skipped"], `${e.to}: ${e.reason}`).toContain(e.status);
      if (e.status === "skipped")
        expect(e.reason, e.to).toContain("is check-only");
    }
    const a = analyzeCorpus(report);
    const tagged = a.byTag["template-loop"]!;
    expect((tagged.refused ?? 0) + (tagged.skipped ?? 0)).toBe(21);
    expect(tagged.verified ?? 0).toBe(0);
  }, 60_000);

  test("esoteric case: emits-but-no-toolchain skips name the interpreter", async () => {
    const report = await runCorpus([corpusCase("esoteric-add-print")]);
    expect(report.entries.length).toBe(ESOTERIC_TARGETS.length);
    expect(report.summary.mismatch).toBe(0);
    expect(report.summary["compile-failed"]).toBe(0);
    expect(report.summary["run-failed"]).toBe(0);
    for (const e of report.entries) {
      // No esoteric toolchain is expected here; if one ever is, a
      // verified entry is legitimate — but never an unnamed skip.
      expect(["refused", "skipped", "verified"], `${e.to}: ${e.reason}`)
        .toContain(e.status);
      if (e.status === "skipped")
        expect(e.reason, e.to).toMatch(/\bno [\w.+-]+ on PATH/);
      if (e.status === "refused")
        expect(e.reason, e.to).toContain("T2");
    }
    // The split is the signal: some emitters produce code (skip),
    // some refuse even add-and-print. Both sides must be non-empty
    // or the case has stopped discriminating.
    expect(report.summary.skipped).toBeGreaterThan(0);
    expect(report.summary.refused).toBeGreaterThan(0);
  }, 60_000);

  test("bool-nested-loop and match-label verify where toolchains present", async () => {
    for (const name of ["bool-nested-loop", "match-label"]) {
      const c = corpusCase(name);
      for (const to of ["typescript", "javascript", "bash", "awk", "perl", "c", "cpp"]) {
        if (toolchainInventory([to])[0]!.runnable !== true) continue;
        const r = await verifyTranslation(c.source, c.from, to);
        expect(r.status, `${name} -> ${to}: ${r.reason}`).toBe("verified");
        expect(r.targetOut).toBe(c.expectedStdout);
      }
    }
  }, 60_000);
});

describe("megacook7 skip analytics", () => {
  test("slash-joined checker alternatives: missing-tool, each tool credited", () => {
    const a = analyzeCorpus(fakeReport([
      entry({ status: "skipped", to: "csharp",
        reason: "no csc/mcs/dotnet on PATH — csharp not checked" }),
      entry({ status: "skipped", to: "yaml",
        reason: "yaml is check-only (data); compile checks: python ok via python3, " +
          "yaml skipped (no yq/ruby on PATH — yaml not checked)" }),
      entry({ status: "skipped", to: "jinja",
        reason: "jinja is check-only (template); compile checks: python ok via python3, " +
          "jinja skipped (python3 present but jinja2 module absent — jinja not checked)" }),
    ]));
    // Previously: csharp fell through to not-applicable, yaml/jinja
    // check-only-missing-checker only by accident, and skippedByTool
    // credited csc alone.
    expect(a.skippedDetail["missing-tool"]).toBe(1);
    expect(a.skippedDetail["not-applicable"]).toBe(0);
    expect(a.skippedDetail["check-only-missing-checker"]).toBe(2);
    expect(a.skippedByKind).toEqual(
      { "check-only": 2, "missing-tool": 1, other: 0 });
    const byTool = Object.fromEntries(
      a.skippedByTool.map((t) => [t.tool, t.entries]));
    expect(byTool).toEqual(
      { csc: 1, mcs: 1, dotnet: 1, yq: 1, ruby: 1, jinja2: 1 });
  });

  test("crash/no-preset refusals appear in refusal families", () => {
    const a = analyzeCorpus(fakeReport([
      entry({ to: "bash",
        reason: "translation crashed (emitter bug, not T2): RangeError: stack" }),
      entry({ to: "kotlin",
        reason: "no preset registered for \"kotlin\" — verify spec exists" }),
    ]));
    expect(a.refusedEntries).toBe(2);
    const families = Object.fromEntries(
      a.refusalsByFamily.map((f) => [f.family, f.entries]));
    expect(families).toEqual({ crash: 1, "no-preset": 1 });
    // family entries partition refused entries, nothing dropped
    expect(a.refusalsByFamily.reduce((n, f) => n + f.entries, 0))
      .toBe(a.refusedEntries);
  });
});

describe("megacook7 jinja checker", () => {
  test("python-module fallback: real parse or named module skip, never fake", async () => {
    const good = await compileCheck("{% macro greet(name) %}hello {{ name }}{% endmacro %}\n",
      "jinja", { tools: { jinja2: null } });
    // jinja2 module present -> syntax ok via python3; absent ->
    // skipped naming the module. A valid template must never fail.
    expect(["ok", "skipped"]).toContain(good.status);
    if (good.status === "ok") {
      expect(good.tool).toBe("python3");
      expect(good.mode).toBe("syntax");
    } else {
      expect(good.reason).toContain("jinja2 module absent");
    }
    const bad = await compileCheck("{% if %}{{ x }}\n", "jinja",
      { tools: { jinja2: null } });
    // A broken template must never pass: failed when the module is
    // there, named skip when it is not.
    expect(bad.status).not.toBe("ok");
    if (good.status === "ok") expect(bad.status).toBe("failed");
    else expect(bad.reason).toContain("jinja2 module absent");
  }, 60_000);

  test("no jinja checker at all: skip names every alternative", async () => {
    const r = await compileCheck("hello {{ name }}\n", "jinja",
      { tools: { jinja2: null, python3: null } });
    expect(r.status).toBe("skipped");
    expect(r.reason).toContain("no jinja2/python3 on PATH");
    expect(r.mode).toBeNull();
  });
});

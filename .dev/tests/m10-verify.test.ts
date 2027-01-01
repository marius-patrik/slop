// megacook10 verify/toolchains track:
// - expect checker is parse-only (info complete + bytecode-compile,
//   nothing executed): a runtime crash in emitted Tcl is run-failed,
//   not compile-failed, and `puts` in checked code does not print.
// - 5 new corpus cases (elif/recursion/dict-update/bool-ops/shells-elif).
// - V3: target that cannot run (missing toolchain) is inconclusive/
//   skipped naming the tool, never a counterexample.
// - .dev/scripts/toolchains.ts detection + install plan (dry-run) honesty.
import { describe, expect, test } from "bun:test";
import "../../packages/kernel/src/index";
import {
  CORPUS, compileCheck, runCode, runCorpus, runVerifyTiers,
  toolchainInventory, verifyTranslation,
} from "../../packages/kernel/src/index";

const corpusCase = (name: string) => CORPUS.find((c) => c.name === name)!;
const NEW_CASES = [
  "elif-chain", "recursion-fib", "dict-update", "bool-ops", "shells-elif-chain",
];
const hasExpect = () => !!toolchainInventory(["expect"])[0]!.checkTool;

describe("m10 expect checker is parse-only", () => {
  test("checks without executing; rejects incomplete scripts", async () => {
    if (!hasExpect()) return; // skipped elsewhere, tool named
    const good = await compileCheck("puts hi\n", "expect");
    expect(good.status).toBe("ok");
    expect(good.mode).toBe("syntax");
    expect(good.executesCode).toBe(false);
    expect(good.stdout).not.toContain("hi"); // checker did not run it
    const bad = await compileCheck("puts {unclosed\n", "expect");
    expect(bad.status).toBe("failed");
    expect(bad.executesCode).toBe(false);
    // Parses fine, crashes at runtime: the CHECK must pass — runtime
    // failure is the differential run's verdict, not a syntax verdict.
    const crashy = await compileCheck(
      "foreach x $undefined { puts $x }\n", "expect");
    expect(crashy.status).toBe("ok");
    expect(toolchainInventory(["expect"])[0]!.checkExecutesCode).toBe(false);
  }, 60_000);

  test("arrays-while -> expect is run-failed (emitter bug), not compile-failed", async () => {
    if (!hasExpect()) return;
    const c = corpusCase("arrays-while");
    const r = await verifyTranslation(c.source, c.from, "expect");
    if (r.status === "verified") return; // emitter fixed upstream
    expect(r.status).toBe("run-failed");
    expect(r.targetCompile!.status).toBe("ok");
    expect(r.targetCompile!.executesCode).toBe(false);
    expect(r.reason).toContain("run failed");
  }, 60_000);
});

describe("m10 corpus cases", () => {
  test("present, tagged, source stdout pinned and true", async () => {
    expect(CORPUS.length).toBe(40); // orch-s3 +4 and trans-verify +5 core cases 2026-12-28
    for (const name of NEW_CASES) {
      const c = corpusCase(name);
      expect(c, name).toBeTruthy();
      expect(c.tags?.length, name).toBeGreaterThan(0);
      expect(c.expectedStdout, name).toBeTruthy();
      const r = await runCode(c.source, c.from);
      if (r.status === "skipped") continue; // no python3 here
      expect(r.status, name).toBe("ok");
      expect(r.stdout, name).toBe(c.expectedStdout);
    }
    expect(corpusCase("shells-elif-chain").tags).toContain("shell");
    expect(corpusCase("recursion-fib").tags).toContain("recursion");
  }, 60_000);

  test("new cases: no failures on the runnable slice, some verified", async () => {
    const targets = ["typescript", "javascript", "perl", "bash", "zsh", "awk", "expect"];
    for (const name of NEW_CASES) {
      const report = await runCorpus([corpusCase(name)], { targets, concurrency: 4 });
      expect(report.summary.mismatch, name).toBe(0);
      expect(report.summary["compile-failed"], name).toBe(0);
      expect(report.summary["run-failed"], name).toBe(0);
      // ts/js run via bun on any dev machine: at least those verify.
      const ts = report.entries.find((e) => e.to === "typescript")!;
      expect(ts.status, `${name}: ${ts.reason}`).toBe("verified");
      for (const e of report.entries)
        expect(["verified", "refused", "skipped"], `${name} ${e.to}`).toContain(e.status);
    }
  }, 120_000);
});

describe("m10 verify-tiers honesty", () => {
  test("V3 target missing toolchain = skipped naming tool, no counterexample", async () => {
    const r = await runVerifyTiers("print(1 + 2)\n", "python", "rust", {
      upTo: "V3", inputs: ["x\n"], fuzzCount: 0,
      tools: { rustc: null },
    });
    const v3 = r.evidence.find((e) => e.tier === "V3")!;
    expect(v3.status).toBe("skipped");
    expect(v3.detail).toContain("rustc");
    expect(r.counterexamples).toHaveLength(0);
    expect(r.verdict).not.toBe("passed-requested");
  }, 60_000);
});

describe("m10 toolchains script", () => {
  async function runScript(args: string[]) {
    const proc = Bun.spawn(["bun", ".dev/.dev/scripts/toolchains.ts", ...args],
      { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    return { stdout, stderr, code };
  }

  test("detection + install plan names missing tools and packages", async () => {
    const { stdout, code } = await runScript(
      ["--json", "--lang", "rust,go,python", "--force-missing", "rustc,go"]);
    expect(code).toBe(0);
    const r = JSON.parse(stdout);
    expect(r.specs).toBe(3);
    const missing = Object.fromEntries(r.missingTools.map((m: any) => [m.tool, m]));
    expect(missing.rustc.langs).toEqual(["rust"]);
    expect(missing.go.langs).toEqual(["go"]);
    // Plan is a dry-run command naming real packages, not a claim.
    expect(r.installCommand.join(" ")).toContain(
      r.platform === "brew" ? "go" : "golang-go");
    const python = r.languages.find((l: any) => l.lang === "python");
    expect(python.checkTool === null || python.checkTool === "python3").toBe(true);
  }, 60_000);

  test("--check exits 4 with missing tools; unknown lang is usage error", async () => {
    const check = await runScript(
      ["--lang", "rust", "--force-missing", "rustc", "--check"]);
    expect(check.code).toBe(4);
    expect(check.stdout).toContain("rustc");
    const bad = await runScript(["--lang", "not-a-lang"]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("unknown language");
  }, 60_000);
});

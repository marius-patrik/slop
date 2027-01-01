// orch S3 verify track: expect checker no longer executes the script
// (arrays-while -> expect was the corpus's sole compile-failed entry, for
// a runtime crash in code that parses); skipped reasons name the missing
// toolchain / unwired spec honestly; 4 new corpus cases (bool or/not, fn
// composition, elif chain, mod-count loop), each probed 0-failure across
// executable targets before landing.
import { describe, expect, test } from "bun:test";
import "../../packages/kernel/src/langs/index";
import {
  CORPUS, analyzeCorpus, compileCheck, runCode, runCorpus,
  runVerifyTiers, toolchainInventory, verifyTranslation,
} from "../../packages/kernel/src/index";

const corpusCase = (name: string) => CORPUS.find((c) => c.name === name)!;
const NEW_CASES = [
  "bool-or-not", "fn-composition", "elif-grade-chain", "mod-count-loop",
];
const expectPresent = () =>
  toolchainInventory(["expect"])[0]!.checkTool !== null;

describe("orch-s3 expect checker does not execute", () => {
  test("runtime-crashing but parseable Tcl passes the check, executesCode false", async () => {
    if (!expectPresent()) return;
    // foreach over a braced list: parses, crashes at runtime.
    const code = "set nums {3 8 15}\nforeach x {$nums} { puts $x }\n";
    const r = await compileCheck(code, "expect");
    expect(r.status).toBe("ok");
    expect(r.executesCode).toBe(false);
    expect(r.reason).toContain("not run");
    const inv = toolchainInventory(["expect"])[0]!;
    expect(inv.checkExecutesCode).toBe(false);
  }, 60_000);

  test("side effects in checked code do not happen during the check", async () => {
    if (!expectPresent()) return;
    const r = await compileCheck('puts "side-effect"\nexit 3\n', "expect");
    expect(r.status).toBe("ok");
    expect(r.stdout).not.toContain("side-effect");
  }, 60_000);

  test("structurally incomplete Tcl still fails the check", async () => {
    if (!expectPresent()) return;
    const r = await compileCheck("proc broken {x} {\n  if {$x} { puts hi }\n", "expect");
    expect(r.status).toBe("failed");
    expect(r.executesCode).toBe(false);
  }, 60_000);

  test("arrays-while -> expect is run-failed (or verified), never compile-failed", async () => {
    if (!expectPresent()) return;
    const c = corpusCase("arrays-while");
    const r = await verifyTranslation(c.source, c.from, "expect");
    // verified once the expect emitter's foreach bug is fixed upstream;
    // until then the runtime crash must read as run-failed.
    expect(["verified", "run-failed"]).toContain(r.status);
    expect(r.targetCompile!.status).toBe("ok");
    expect(r.targetCompile!.executesCode).toBe(false);
    const report = await runCorpus([c], { targets: ["expect"] });
    expect(report.summary["compile-failed"]).toBe(0);
    expect(report.entries[0]!.checkExecutesCode).toBe(false);
    const a = analyzeCorpus(report);
    for (const f of a.failures) expect(f.checkExecutesCode).toBe(false);
  }, 60_000);

  test("missing expect binary skips naming expect", async () => {
    const r = await compileCheck("puts hi\n", "expect", { tools: { expect: null } });
    expect(r.status).toBe("skipped");
    expect(r.reason).toContain("no expect on PATH");
  }, 60_000);
});

describe("orch-s3 skipped naming", () => {
  test("no-spec skip names the unwired spec, not a language list", async () => {
    const r = await compileCheck("whatever\n", "no-such-lang-xyz");
    expect(r.status).toBe("skipped");
    expect(r.reason).toContain("no toolchain spec");
    expect(r.reason).toContain("installing a tool cannot unlock");
    expect(r.reason.length).toBeLessThan(300);
    const run = await runCode("whatever\n", "no-such-lang-xyz");
    expect(run.status).toBe("skipped");
    expect(run.reason).toContain("no toolchain spec");
    expect(run.reason).toContain("installing a tool cannot unlock");
  }, 60_000);

  test("plpgsql skip names sqlite3 and psql honestly", async () => {
    const r = await compileCheck(
      "CREATE OR REPLACE FUNCTION f() RETURNS void AS $$ BEGIN RAISE NOTICE 'x'; END; $$ LANGUAGE plpgsql;\n",
      "sql");
    expect(r.status).toBe("skipped");
    expect(r.reason).toContain("sqlite3 cannot parse");
    expect(r.reason).toContain("psql needs a live server");
  }, 60_000);

  test("V0 evidence caveats an executing checker, not expect", async () => {
    if (!toolchainInventory(["jq"])[0]!.checkTool) return;
    // jq checker executes the filter; a runtime error there must not
    // read as a parse failure in tier evidence.
    const tiers = await runVerifyTiers("print(1)\n", "python", "jq", { upTo: "V0" });
    const v0 = tiers.evidence.find((e) => e.tier === "V0")!;
    if (v0.status === "fail")
      expect(v0.detail).toContain("executing checker");
  }, 60_000);
});

describe("orch-s3 corpus cases", () => {
  test("new cases present, tagged, source stdout pinned and true", async () => {
    for (const name of NEW_CASES) {
      const c = corpusCase(name);
      expect(c.tags?.length, name).toBeGreaterThan(0);
      expect(c.expectedStdout, name).toBeTruthy();
      const r = await runCode(c.source, c.from);
      expect(r.status, name).toBe("ok");
      expect(r.stdout, name).toBe(c.expectedStdout);
    }
  }, 60_000);

  test("new cases: 0 failures across executable targets, some verified", async () => {
    const report = await runCorpus(NEW_CASES.map(corpusCase), { concurrency: 8 });
    expect(report.summary.mismatch).toBe(0);
    expect(report.summary["compile-failed"]).toBe(0);
    expect(report.summary["run-failed"]).toBe(0);
    expect(report.summary.verified).toBeGreaterThan(0);
    // every skipped entry names its missing tool or check-only reason
    for (const e of report.entries)
      if (e.status === "skipped")
        expect(e.reason, `${e.case} -> ${e.to}`).toMatch(
          /no [\w.+-]+(\/[\w.+-]+)* on PATH|module absent|check-only|no entry point|no toolchain spec|present but unusable|not applicable|cannot parse|not checked|no checker applies/);
  }, 300_000);
});

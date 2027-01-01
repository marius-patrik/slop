// Track D (2026-12-28): off-PATH toolchain discovery, checker-timeout
// honesty, CORE_TARGETS + core corpus cases. Deterministic on any
// machine: fake tools in a temp $SLOP_TOOL_DIRS, forced-missing
// overrides, and source-stdout pins — never assumes go/rustc exist.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "../../packages/kernel/src/index";
import { CORE_TARGETS, CORPUS, EXECUTABLE_TARGETS, analyzeCorpus, runCorpus } from "../../packages/kernel/src/corpus";
import { getPreset } from "../../packages/kernel/src/preset";
import {
  compileCheck, missingToolReason, resolveToolPath, runCode,
  toolchainInventory, verifyTranslation, wellKnownToolDirs,
} from "../../packages/kernel/src/verify";

function fakeToolDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "slop-tools-"));
  writeFileSync(join(dir, "faketool1228"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(dir, "faketool1228"), 0o755);
  writeFileSync(join(dir, "notexec1228"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(dir, "notexec1228"), 0o644);
  return dir;
}

describe("off-PATH toolchain discovery", () => {
  test("well-known dirs include rustup and user-local go", () => {
    const dirs = wellKnownToolDirs();
    expect(dirs.some((d) => d.endsWith(join(".cargo", "bin")))).toBe(true);
    expect(dirs.some((d) => d.endsWith(join(".local", "go", "bin")))).toBe(true);
    expect(dirs).toContain("/usr/local/go/bin");
    expect(dirs).toContain("/opt/homebrew/bin");
  });

  test("$SLOP_TOOL_DIRS executable is found; non-executable is not", () => {
    const dir = fakeToolDir();
    const prev = process.env.SLOP_TOOL_DIRS;
    process.env.SLOP_TOOL_DIRS = dir;
    try {
      expect(resolveToolPath("faketool1228")).toBe(join(dir, "faketool1228"));
      expect(resolveToolPath("notexec1228")).toBeNull();
      // force-missing override wins over an installed tool
      expect(resolveToolPath("faketool1228", { tools: { faketool1228: null } })).toBeNull();
      // slash names are never probed
      expect(resolveToolPath("bin/faketool1228")).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.SLOP_TOOL_DIRS;
      else process.env.SLOP_TOOL_DIRS = prev;
    }
  });

  test("missing reason names PATH and the probed dirs, analytics-parseable", () => {
    const r = missingToolReason("rustc");
    expect(r).toMatch(/\bno rustc on PATH/);
    expect(r).toContain("well-known toolchain dirs");
    expect(r).toContain("~/.cargo/bin");
  });

  test("forced-missing rustc skips naming tool + dirs, never passes", async () => {
    const r = await compileCheck("fn main() {}\n", "rust", { tools: { rustc: null } });
    expect(r.status).toBe("skipped");
    expect(r.reason).toMatch(/\bno rustc on PATH/);
    expect(r.reason).toContain("rust not checked");
  });
});

describe("checker timeout is not a compile verdict", () => {
  test("slow checker -> skipped/checker-timeout, not compile-failed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slop-slow-"));
    const slow = join(dir, "slowrustc");
    writeFileSync(slow, "#!/bin/sh\nsleep 5\n");
    chmodSync(slow, 0o755);
    const r = await compileCheck("fn main() {}\n", "rust",
      { tools: { rustc: slow }, timeoutMs: 300 });
    expect(r.status).toBe("skipped");
    expect(r.reason).toContain("timed out after 300ms");
    expect(r.reason).toContain("checker timeout is not a compile verdict");
    expect(r.exitCode).toBeNull();
  });

  test("analytics classifies checker-timeout skips separately", async () => {
    const report = await runCorpus(
      [{ name: "t", from: "python", source: "print(1)\n", to: ["rust"] }],
      { tools: { rustc: null } });
    const a = analyzeCorpus(report);
    expect(report.summary.skipped).toBe(1);
    expect(a.skippedDetail["missing-tool"]).toBe(1);
    expect(a.skippedDetail["checker-timeout"]).toBe(0);
    expect(a.skippedByTool.map((t) => t.tool)).toContain("rustc");
  });
});

describe("CORE_TARGETS + core corpus cases", () => {
  test("core targets are registered executable presets", () => {
    expect(CORE_TARGETS).toContain("go");
    expect(CORE_TARGETS).toContain("rust");
    for (const lang of CORE_TARGETS) {
      expect(getPreset(`lang/${lang}`).id).toBe(`lang/${lang}`);
      expect(EXECUTABLE_TARGETS).toContain(lang);
    }
    const inv = toolchainInventory(CORE_TARGETS,
      { tools: { go: null, rustc: null, javac: null, java: null } });
    // forced missing is reported missing even if installed off-PATH
    expect(inv.find((t) => t.lang === "go")!.checkMode).toBeNull();
    expect(inv.find((t) => t.lang === "rust")!.runnable).toBe(false);
  });

  test("core cases exist, target core only, source stdout pinned true", async () => {
    const core = CORPUS.filter((c) => c.tags?.includes("core"));
    expect(core.map((c) => c.name).sort()).toEqual([
      "core-abs-max-compose", "core-countdown-sum", "core-power-loop",
      "core-search-early-return", "core-while-break-continue",
    ]);
    for (const c of core) {
      expect(c.to).toEqual(CORE_TARGETS);
      expect(c.expectedStdout).toBeDefined();
      const run = await runCode(c.source, c.from);
      if (run.status === "ok") expect(run.stdout).toBe(c.expectedStdout!);
      else expect(run.status).toBe("skipped"); // no python3: named skip
    }
  });

  test("core case to forced-missing go skips naming go, not verified", async () => {
    const c = CORPUS.find((x) => x.name === "core-countdown-sum")!;
    const r = await verifyTranslation(c.source, c.from, "go",
      { tools: { go: null } });
    expect(r.status).toBe("skipped");
    expect(r.verified).toBe(false);
    expect(r.reason).toMatch(/\bno go on PATH/);
  });
});

import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CORPUS, compileCheck, formatCorpusReport, runCode, runCorpus,
  toolchainInventory, verifyTranslation,
} from "../src/index";

/** Fake toolchain binary: echoes argv, exits with `code`. */
async function fakeTool(code = 0, extra = ""): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "slop-fake-tool-"));
  const path = join(dir, "tool");
  await writeFile(path, `#!/bin/sh\necho "fake-tool $@"\n${extra}\nexit ${code}\n`);
  await chmod(path, 0o755);
  return path;
}

const PY_SUM = `def sum_to(n: int) -> int:
    total = 0
    for i in range(0, n):
        total += i
    return total

print(sum_to(10))
`;

describe("compileCheck", () => {
  test("python: real py_compile, ok and syntax-error", async () => {
    const ok = await compileCheck("print(1)\n", "python");
    expect(ok.status).toBe("ok");
    expect(ok.mode).toBe("compile");
    expect(ok.tool).toBe("python3");
    const bad = await compileCheck("def f(:\n", "python");
    expect(bad.status).toBe("failed");
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stderr).toContain("SyntaxError");
  });

  test("typescript without tsc: transpile via bun, labelled not typecheck", async () => {
    const r = await compileCheck("export const x: number = 1;\n", "typescript",
      { tools: { tsc: null } });
    expect(r.status).toBe("ok");
    expect(r.mode).toBe("transpile");
    expect(r.tool).toBe("bun");
    const bad = await compileCheck("const x: number = ;\n", "typescript",
      { tools: { tsc: null } });
    expect(bad.status).toBe("failed");
  });

  test("typescript with tsc: typecheck mode, failure surfaces", async () => {
    const tsc = await fakeTool(1, "echo 'error TS2322' >&2");
    const r = await compileCheck("export const x: number = 's';\n", "ts",
      { tools: { tsc } });
    expect(r.status).toBe("failed");
    expect(r.mode).toBe("typecheck");
    expect(r.stderr).toContain("TS2322");
    expect(r.command).toContain("--noEmit");
  });

  test("missing toolchain: skipped, tool named, never ok", async () => {
    const r = await compileCheck("fn main() {}\n", "rust", { tools: { rustc: null } });
    expect(r.status).toBe("skipped");
    expect(r.mode).toBeNull();
    expect(r.reason).toContain("rustc");
  });

  test("unknown language: skipped with spec list", async () => {
    const r = await compileCheck("whatever", "cobol");
    expect(r.status).toBe("skipped");
    expect(r.reason).toContain("no toolchain spec");
  });

  test("every language wires its real checker argv (fake tools)", async () => {
    const fake = await fakeTool(0);
    const cases: [string, string, Record<string, string>, string, string][] = [
      // lang, code, tools, expected mode, argv fragment
      ["go", "package main\nfunc main() {}\n", { go: fake }, "compile", "build"],
      ["go", "package main\nfunc Add(a int64) int64 { return a }\n", { go: fake }, "compile", "vet"],
      ["rust", "fn main() {}\n", { rustc: fake }, "compile", "--edition=2021"],
      ["rust", "pub fn add(a: i64) -> i64 { a }\n", { rustc: fake }, "compile", "--crate-type"],
      ["java", "public class Main {}\n", { javac: fake }, "compile", "-d"],
      ["csharp", "class Program {}\n", { csc: fake }, "compile", "/nologo"],
      ["php", "<?php echo 1;\n", { php: fake }, "syntax", "-l"],
      ["ruby", "puts 1\n", { ruby: fake }, "syntax", "-c"],
      ["kotlin", "fun main() {}\n", { kotlinc: fake }, "compile", "-include-runtime"],
      ["swift", "print(1)\n", { swiftc: fake }, "typecheck", "-typecheck"],
      ["javascript", "console.log(1);\n", { node: fake }, "syntax", "--check"],
    ];
    for (const [lang, code, tools, mode, fragment] of cases) {
      const r = await compileCheck(code, lang, { tools });
      expect(r.status, lang).toBe("ok");
      expect(r.mode, lang).toBe(mode as typeof r.mode);
      expect(r.stdout, lang).toContain(fragment);
    }
  });

  test("toolchainInventory reports absence honestly", () => {
    const inv = toolchainInventory(["rust", "python"], { tools: { rustc: null } });
    expect(inv[0]).toMatchObject({ lang: "rust", checkMode: null, checkTool: null });
    expect(inv[1]!.lang).toBe("python");
  });
});

describe("runCode", () => {
  test("python stdin/stdout/exit", async () => {
    const r = await runCode("import sys\nprint(sys.stdin.read().strip().upper())\n",
      "python", { stdin: "hi\n" });
    expect(r.status).toBe("ok");
    expect(r.stdout).toBe("HI\n");
  });

  test("nonzero exit is failed, stderr kept", async () => {
    const r = await runCode("import sys\nsys.stderr.write('boom\\n')\nsys.exit(3)\n", "python");
    expect(r.status).toBe("failed");
    expect(r.exitCode).toBe(3);
    expect(r.stderr).toContain("boom");
  });

  test("timeout kills and reports", async () => {
    const r = await runCode("import time\ntime.sleep(30)\n", "python", { timeoutMs: 300 });
    expect(r.status).toBe("timeout");
    expect(r.durationMs).toBeLessThan(10_000);
  });

  test("no entry point: skipped, named (kotlin _main)", async () => {
    const r = await runCode("fun _main() { println(1) }\n", "kotlin");
    expect(r.status).toBe("skipped");
    expect(r.reason).toContain("no entry point");
    expect(r.reason).toContain("fun main()");
  });

  test("missing runner: skipped, named", async () => {
    const r = await runCode("<?php echo 1;\n", "php", { tools: { php: null } });
    expect(r.status).toBe("skipped");
    expect(r.reason).toContain("php");
  });
});

describe("verifyTranslation", () => {
  test("python -> typescript differential verified (compat fields)", async () => {
    const r = await verifyTranslation(PY_SUM, "python", "typescript");
    expect(r.verified).toBe(true);
    expect(r.status).toBe("verified");
    expect(r.sourceOut).toBe("45\n");
    expect(r.targetOut).toBe("45\n");
    expect(r.targetCompile?.status).toBe("ok");
    expect(r.code).toContain("sum_to");
  });

  test("bool printing diverges: real mismatch, first diff named", async () => {
    const r = await verifyTranslation("print(True)\n", "python", "typescript");
    expect(r.status).toBe("mismatch");
    expect(r.verified).toBe(false);
    expect(r.sourceOut).toBe("True\n");
    expect(r.targetOut).toBe("true\n");
    expect(r.reason).toContain("line 1");
  });

  test("float printing diverges: 4/2 is 2.0 in python, 2 in TS", async () => {
    const r = await verifyTranslation("print(4 / 2)\n", "python", "typescript");
    expect(r.status).toBe("mismatch");
    expect(r.sourceOut).toBe("2.0\n");
    expect(r.targetOut).toBe("2\n");
  });

  test("emitted kotlin _main never called: mismatch even without kotlinc", async () => {
    const r = await verifyTranslation("print(2 + 3)\n", "python", "kotlin",
      { tools: { kotlinc: null, java: null } });
    expect(r.status).toBe("mismatch");
    expect(r.reason).toContain("no entry point");
  });

  test("missing target toolchain: skipped, source still checked", async () => {
    const r = await verifyTranslation(PY_SUM, "python", "rust",
      { tools: { rustc: null } });
    expect(r.status).toBe("skipped");
    expect(r.verified).toBe(false);
    expect(r.reason).toContain("rustc");
    expect(r.sourceCompile?.status).toBe("ok");
    expect(r.targetCompile?.status).toBe("skipped");
    expect(r.code).toContain("fn sum_to");
  });

  test("compile mode: compile-ok, explicitly not executed/verified", async () => {
    const r = await verifyTranslation(PY_SUM, "python", "typescript",
      { mode: "compile" });
    expect(r.status).toBe("compile-ok");
    expect(r.verified).toBe(false);
    expect(r.reason).toContain("not executed");
    expect(r.sourceRun).toBeUndefined();
  });

  test("target compile failure beats run comparison", async () => {
    const tsc = await fakeTool(2, "echo 'error TS1005' >&2");
    const r = await verifyTranslation(PY_SUM, "python", "typescript",
      { tools: { tsc } });
    expect(r.status).toBe("compile-failed");
    expect(r.targetCompile?.stderr).toContain("TS1005");
  });

  test("T2 translation: refused as data, no code", async () => {
    const r = await verifyTranslation("print(7 // 2)\n", "python", "typescript");
    expect(r.status).toBe("refused");
    expect(r.code).toBe("");
    expect(r.report?.refused).toBe(true);
  });

  test("stdin fed to both sides (python -> python)", async () => {
    const src = "x = input()\nprint(x)\n";
    const r = await verifyTranslation(src, "python", "python", { stdin: "hello\n" });
    expect(r.status).toBe("verified");
    expect(r.targetOut).toBe("hello\n");
  });
});

describe("corpus runner", () => {
  test("built-in corpus: python/ts/js targets all verified", async () => {
    const report = await runCorpus(CORPUS, { targets: ["typescript", "javascript"] });
    // 3 python cases x2 targets + ts case restricted to javascript
    expect(report.summary.total).toBe(7);
    expect(report.summary.verified).toBe(7);
    expect(report.summary.skipped).toBe(0);
    for (const e of report.entries) {
      expect(e.result.sourceOut).toBe(
        CORPUS.find((c) => c.name === e.case)?.expectedStdout);
    }
    const text = formatCorpusReport(report);
    expect(text).toContain("toolchains");
    expect(text).toContain("verified 7");
  }, 60_000);

  test("full matrix shape: deterministic order, honest skips", async () => {
    const report = await runCorpus(
      [{ name: "tiny", from: "python", source: "print(1)\n" }],
      { tools: { rustc: null, go: null, javac: null, java: null, php: null,
          ruby: null, kotlinc: null, swiftc: null, swift: null,
          csc: null, mcs: null, dotnet: null } });
    const tos = report.entries.map((e) => e.to);
    expect(tos).toEqual([...tos].sort());
    expect(tos).not.toContain("python");
    const byTo = Object.fromEntries(report.entries.map((e) => [e.to, e.status]));
    expect(byTo.typescript).toBe("verified");
    expect(byTo.javascript).toBe("verified");
    expect(byTo.rust).toBe("skipped");
    expect(byTo.go).toBe("skipped");
    // kotlin _main bug is caught without a toolchain
    expect(byTo.kotlin).toBe("mismatch");
    expect(report.summary.total).toBe(report.entries.length);
    expect(report.toolchains.find((t) => t.lang === "rust")?.checkTool).toBeNull();
  }, 60_000);

  test("compile-only corpus mode", async () => {
    const report = await runCorpus(
      [{ name: "tiny", from: "python", source: "print(1)\n", to: ["typescript"] }],
      { mode: "compile" });
    expect(report.entries[0]?.status).toBe("compile-ok");
    expect(report.summary["compile-ok"]).toBe(1);
  });
});

describe("cli verify/corpus", () => {
  const root = join(import.meta.dir, "..");
  async function cli(args: string[], stdin = "") {
    const p = Bun.spawn(["bun", "src/cli.ts", ...args],
      { cwd: root, stdin: new TextEncoder().encode(stdin),
        stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out, err, code };
  }

  test("verify ok=0, mismatch=3, skipped depends on toolchain", async () => {
    const ok = await cli(["verify", "--from", "python", "--to", "typescript", "-"],
      "print(2 + 3)\n");
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("verified");
    const bad = await cli(["verify", "--from", "python", "--to", "kotlin", "-"],
      "print(2 + 3)\n");
    expect(bad.code).toBe(3);
    expect(bad.out).toContain("mismatch");
  }, 30_000);

  test("corpus --to typescript,javascript exits 0, --json parses", async () => {
    const r = await cli(["corpus", "--to", "typescript,javascript", "--json"]);
    expect(r.code).toBe(0);
    const report = JSON.parse(r.out);
    expect(report.summary.verified).toBe(report.summary.total);
    expect(report.summary.total).toBeGreaterThan(0);
  }, 60_000);
});

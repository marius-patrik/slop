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
    // cobol has a spec now (all 93 presets do); use a non-preset
    const r = await compileCheck("whatever", "brainfuck");
    expect(r.status).toBe("skipped");
    expect(r.reason).toContain("no toolchain spec");
  });

  test("every language wires its real checker argv (fake tools)", async () => {
    const fake = await fakeTool(0);
    const cases: [string, string, Record<string, string | null>, string, string][] = [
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
      ["typescript", "export const x: number = 1;\n", { tsc: fake }, "typecheck", "--noEmit"],
      ["python", "print(1)\n", { python3: fake }, "compile", "py_compile"],
      ["c", "int main(void) { return 0; }\n", { gcc: fake }, "compile", "-std=c11"],
      ["c", "long long add(long long a, long long b) { return a + b; }\n", { gcc: fake }, "compile", "-c"],
      ["cpp", "int main() { return 0; }\n", { "g++": fake }, "compile", "-std=c++17"],
      ["cpp", "long long add(long long a, long long b) { return a + b; }\n", { "g++": fake }, "compile", "-c"],
      ["zig", "pub fn main() void {}\n", { zig: fake }, "compile", "build-exe"],
      ["zig", "pub fn add(a: i64, b: i64) i64 { return a + b; }\n", { zig: fake }, "syntax", "ast-check"],
      ["haskell", "main = print 1\n", { ghc: fake }, "typecheck", "-fno-code"],
      ["elixir", "IO.puts(1)\n", { elixirc: fake }, "compile", "-o"],
      ["elixir", "IO.puts(1)\n", { elixirc: null, elixir: fake }, "syntax", "string_to_quoted"],
      ["lua", "print(1)\n", { luac: fake }, "syntax", "-p"],
      ["lua", "print(1)\n", { luac: null, lua: fake }, "syntax", "loadfile"],
      ["sql", "SELECT 1 + 2;\n", { sqlite3: fake }, "syntax", ":memory:"],
    ];
    // all 18 registered languages have a checker row above
    expect(new Set(cases.map((c) => c[0])).size).toBe(18);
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

  test("emitted kotlin has fun main entry: skipped without kotlinc, not mismatch", async () => {
    const r = await verifyTranslation("print(2 + 3)\n", "python", "kotlin",
      { tools: { kotlinc: null, java: null } });
    expect(r.status).toBe("skipped");
    expect(r.verified).toBe(false);
    expect(r.reason).toContain("kotlinc");
    expect(r.code).toContain("fun main()");
    expect(r.code).toContain("println((2 + 3))");
    expect(r.code).not.toContain("_main");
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

describe("new7 toolchains (c/cpp/zig/haskell/elixir/lua/sql)", () => {
  test("missing tools: skipped, each named, never ok", async () => {
    const cases: [string, string, Record<string, null>, string][] = [
      ["c", "int main(void) { return 0; }\n", { gcc: null }, "gcc"],
      ["cpp", "int main() { return 0; }\n", { "g++": null }, "g++"],
      ["zig", "pub fn main() void {}\n", { zig: null }, "zig"],
      ["haskell", "main = print 1\n", { ghc: null }, "ghc"],
      ["elixir", "IO.puts(1)\n", { elixirc: null, elixir: null }, "elixirc/elixir"],
      ["lua", "print(1)\n", { luac: null, lua: null }, "luac/lua"],
      ["sql", "SELECT 1;\n", { sqlite3: null }, "sqlite3"],
    ];
    for (const [lang, code, tools, named] of cases) {
      const r = await compileCheck(code, lang, { tools });
      expect(r.status, lang).toBe("skipped");
      expect(r.mode, lang).toBeNull();
      expect(r.reason, lang).toContain(named);
    }
  });

  test("sql plpgsql: named skip even with sqlite3 present, never run", async () => {
    const fake = await fakeTool(0);
    const plpgsql = "CREATE OR REPLACE FUNCTION add(a INTEGER, b INTEGER) " +
      "RETURNS INTEGER AS $$\nBEGIN\n  RETURN (a + b);\nEND;\n$$ LANGUAGE plpgsql;\n";
    const c = await compileCheck(plpgsql, "sql", { tools: { sqlite3: fake } });
    expect(c.status).toBe("skipped");
    expect(c.reason).toContain("plpgsql");
    expect(c.command).toBeNull();
    const r = await runCode(plpgsql, "sql", { tools: { sqlite3: fake } });
    expect(r.status).toBe("skipped");
    expect(r.reason).toContain("plpgsql");
    // python -> sql emits plpgsql: whole verdict skipped, not verified
    const v = await verifyTranslation("print(2 + 3)\n", "python", "sql",
      { tools: { sqlite3: fake } });
    expect(v.status).toBe("skipped");
    expect(v.verified).toBe(false);
    expect(v.reason).toContain("plpgsql");
  });

  test("sql plain: real sqlite3 syntax-check + run when present", async () => {
    if (!toolchainInventory(["sql"])[0]!.checkTool) {
      const r = await compileCheck("SELECT 1;\n", "sql");
      expect(r.status).toBe("skipped");
      expect(r.reason).toContain("sqlite3");
      return;
    }
    const ok = await compileCheck("SELECT 1 + 2;\n", "sql");
    expect(ok.status).toBe("ok");
    expect(ok.mode).toBe("syntax");
    expect(ok.reason).toContain("in-memory");
    const bad = await compileCheck("SELEC 1;\n", "sql");
    expect(bad.status).toBe("failed");
    const run = await runCode("SELECT 1 + 2;\n", "sql");
    expect(run.status).toBe("ok");
    expect(run.stdout).toBe("3\n");
  });

  test("c/cpp: real gcc/g++ differential when present, named skip when not", async () => {
    for (const [lang, tool] of [["c", "gcc"], ["cpp", "g++"]] as const) {
      if (!toolchainInventory([lang])[0]!.checkTool) {
        const r = await verifyTranslation(PY_SUM, "python", lang);
        expect(r.status, lang).toBe("skipped");
        expect(r.reason, lang).toContain(tool);
        continue;
      }
      const r = await verifyTranslation(PY_SUM, "python", lang);
      expect(r.status, lang).toBe("verified");
      expect(r.targetOut, lang).toBe("45\n");
      expect(r.targetCompile?.mode, lang).toBe("compile");
      expect(r.targetCompile?.tool, lang).toBe(tool);
      const bad = await compileCheck("int main( {\n", lang);
      expect(bad.status, lang).toBe("failed");
    }
  }, 60_000);

  test("no entry point: c/zig/haskell skipped named, not run", async () => {
    const cases: [string, string, string][] = [
      ["c", "long long add(long long a, long long b) { return a + b; }\n", "int main"],
      ["zig", "pub fn add(a: i64, b: i64) i64 { return a + b; }\n", "pub fn main()"],
      ["haskell", "add a b = a + b\n", "main ="],
    ];
    for (const [lang, code, entry] of cases) {
      const r = await runCode(code, lang);
      expect(r.status, lang).toBe("skipped");
      expect(r.reason, lang).toContain("no entry point");
      expect(r.reason, lang).toContain(entry);
    }
  });

  test("runners wire argv: zig build-exe, runhaskell, elixir, lua (fake tools)", async () => {
    // fakeTool exits 0 and echoes argv; buildThenRun then tries to exec the
    // "built" app, which does not exist — assert on the build step instead
    // via a fake that also creates the -femit-bin target.
    const dir = await mkdtemp(join(tmpdir(), "slop-fake-zig-"));
    const zig = join(dir, "zig");
    await writeFile(zig, "#!/bin/sh\necho \"fake-zig $@\"\n" +
      "for a in \"$@\"; do case \"$a\" in -femit-bin=*) " +
      "printf '#!/bin/sh\\necho zig-ran\\n' > \"${a#-femit-bin=}\"; " +
      "chmod +x \"${a#-femit-bin=}\";; esac; done\nexit 0\n");
    await chmod(zig, 0o755);
    const z = await runCode("pub fn main() void {}\n", "zig", { tools: { zig } });
    expect(z.status).toBe("ok");
    expect(z.stdout).toContain("zig-ran");

    const fake = await fakeTool(0);
    const hs = await runCode("main = print 1\n", "haskell", { tools: { runhaskell: fake } });
    expect(hs.status).toBe("ok");
    expect(hs.tool).toBe("runhaskell");
    expect(hs.stdout).toContain("Main.hs");
    const ex = await runCode("IO.puts(1)\n", "elixir", { tools: { elixir: fake } });
    expect(ex.stdout).toContain("main.exs");
    const lua = await runCode("print(1)\n", "lua", { tools: { lua: fake } });
    expect(lua.stdout).toContain("main.lua");
    const missing = await runCode("print(1)\n", "lua", { tools: { lua: null } });
    expect(missing.status).toBe("skipped");
    expect(missing.reason).toContain("lua");
  });
});

describe("corpus runner", () => {
  test("built-in corpus: ts/js targets — verified except classes/errors refused", async () => {
    const report = await runCorpus(CORPUS, { targets: ["typescript", "javascript"] });
    // 3 python cases x2 + ts case -> js + strings/collections x2
    // + classes/errors x2 (refused: Python parser has no class/try yet)
    // + async js -> ts = 16 entries, 12 verified, 4 refused
    expect(report.summary.total).toBe(16);
    expect(report.summary.verified).toBe(12);
    expect(report.summary.refused).toBe(4);
    expect(report.summary.skipped).toBe(0);
    for (const e of report.entries.filter((x) => x.status === "refused"))
      expect(["classes-counter", "errors-try-except"]).toContain(e.case);
    for (const e of report.entries.filter((x) => x.status === "verified")) {
      expect(e.result.sourceOut).toBe(
        CORPUS.find((c) => c.name === e.case)?.expectedStdout);
    }
    const text = formatCorpusReport(report);
    expect(text).toContain("toolchains");
    expect(text).toContain("verified 12");
  }, 60_000);

  test("full matrix shape: deterministic order, honest skips", async () => {
    const report = await runCorpus(
      [{ name: "tiny", from: "python", source: "print(1)\n" }],
      { tools: { rustc: null, go: null, javac: null, java: null, php: null,
          ruby: null, kotlinc: null, swiftc: null, swift: null,
          csc: null, mcs: null, dotnet: null,
          gcc: null, "g++": null, zig: null, ghc: null, runhaskell: null,
          elixirc: null, elixir: null, luac: null, lua: null,
          sqlite3: null } });
    const tos = report.entries.map((e) => e.to);
    expect(tos).toEqual([...tos].sort());
    expect(tos).not.toContain("python");
    const byTo = Object.fromEntries(report.entries.map((e) => [e.to, e.status]));
    expect(byTo.typescript).toBe("verified");
    expect(byTo.javascript).toBe("verified");
    expect(byTo.rust).toBe("skipped");
    expect(byTo.go).toBe("skipped");
    for (const lang of ["c", "cpp", "zig", "haskell", "elixir", "lua", "sql"])
      expect(byTo[lang], lang).toBe("skipped");
    // >= 17: 18 langs minus python source (other test files may register
    // extra presets into the shared registry when the full suite runs)
    expect(tos.length).toBeGreaterThanOrEqual(17);
    // kotlin emits fun main() now: no kotlinc -> honest skip, not mismatch
    expect(byTo.kotlin).toBe("skipped");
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

  test("verify ok=0, kotlin skipped=4 without kotlinc (never mismatch)", async () => {
    const ok = await cli(["verify", "--from", "python", "--to", "typescript", "-"],
      "print(2 + 3)\n");
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("verified");
    // kotlin emits fun main() now: verified with kotlinc+java, else
    // skipped (4, kotlinc named) — never the old no-entry mismatch (3)
    const kt = await cli(["verify", "--from", "python", "--to", "kotlin", "-"],
      "print(2 + 3)\n");
    expect(kt.out).not.toContain("mismatch");
    if (!toolchainInventory(["kotlin"])[0]!.checkTool) {
      expect(kt.code).toBe(4);
      expect(kt.out).toContain("skipped");
      expect(kt.out).toContain("kotlinc");
    } else {
      expect([0, 4]).toContain(kt.code);
    }
  }, 30_000);

  test("corpus --to typescript,javascript: classes/errors refused -> exit 3, --json parses", async () => {
    const r = await cli(["corpus", "--to", "typescript,javascript", "--json"]);
    // refused entries are failures for the CLI gate, honestly: the
    // Python parser cannot do classes/try yet (see corpus.ts)
    expect(r.code).toBe(3);
    const report = JSON.parse(r.out);
    expect(report.summary.total).toBe(16);
    expect(report.summary.verified).toBe(12);
    expect(report.summary.refused).toBe(4);
  }, 60_000);
});

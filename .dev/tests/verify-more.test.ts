import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  VERIFIABLE_LANGS, compileCheck, listPresets, runCode,
  toolchainInventory, verifyTranslation,
} from "../../packages/kernel/src/index";

/** Fake toolchain binary: echoes argv, exits with `code` (cf. verify.test.ts). */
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

const DART_MAIN = "void main() {\n  print(2 + 3);\n}\n";
const DART_LIB = "int add(int a, int b) {\n  return (a + b);\n}\n";
const SCALA_MAIN = "def main(args: Array[String]): Unit = {\n  println(2 + 3)\n}\n";
const SCALA_LIB = "def add(a: Int, b: Int): Int = {\n  return (a + b)\n}\n";

describe("dart/scala verify specs", () => {
  test("registered in VERIFIABLE_LANGS with r/perl/julia/ocaml", () => {
    for (const lang of ["dart", "scala", "r", "perl", "julia", "ocaml"])
      expect(VERIFIABLE_LANGS).toContain(lang);
  });

  test("checker argv/mode (fake tools): dart compile vs analyze, scalac", async () => {
    const fake = await fakeTool(0);
    const cases: [string, string, Record<string, string | null>, string, string][] = [
      // lang, code, tools, expected mode, argv fragment
      ["dart", DART_MAIN, { dart: fake }, "compile", "compile exe"],
      ["dart", DART_LIB, { dart: fake }, "typecheck", "analyze"],
      ["scala", SCALA_MAIN, { scalac: fake }, "compile", "-d"],
      ["scala", SCALA_LIB, { scalac: fake }, "compile", "Main.scala"],
    ];
    for (const [lang, code, tools, mode, fragment] of cases) {
      const r = await compileCheck(code, lang, { tools });
      expect(r.status, lang).toBe("ok");
      expect(r.mode, lang).toBe(mode as typeof r.mode);
      expect(r.stdout, lang).toContain(fragment);
    }
    const lib = await compileCheck(DART_LIB, "dart", { tools: { dart: fake } });
    expect(lib.reason).toContain("analyze only");
    expect(lib.stdout).toContain("main.dart");
  });

  test("missing tools: skipped, named, never ok (compile + run + inventory)", async () => {
    const cDart = await compileCheck(DART_MAIN, "dart", { tools: { dart: null } });
    expect(cDart.status).toBe("skipped");
    expect(cDart.mode).toBeNull();
    expect(cDart.reason).toContain("dart");
    const cScala = await compileCheck(SCALA_MAIN, "scala", { tools: { scalac: null } });
    expect(cScala.status).toBe("skipped");
    expect(cScala.mode).toBeNull();
    expect(cScala.reason).toContain("scalac");

    const rDart = await runCode(DART_MAIN, "dart", { tools: { dart: null } });
    expect(rDart.status).toBe("skipped");
    expect(rDart.reason).toContain("dart");
    const fake = await fakeTool(0);
    const rScalaNoScalac = await runCode(SCALA_MAIN, "scala",
      { tools: { scalac: null, scala: fake } });
    expect(rScalaNoScalac.status).toBe("skipped");
    expect(rScalaNoScalac.reason).toContain("scalac");
    const rScalaNoScala = await runCode(SCALA_MAIN, "scala",
      { tools: { scalac: fake, scala: null } });
    expect(rScalaNoScala.status).toBe("skipped");
    expect(rScalaNoScala.reason).toContain("scala");

    const inv = toolchainInventory(["dart", "scala"],
      { tools: { dart: null, scalac: null } });
    expect(inv[0]).toMatchObject({ lang: "dart", checkMode: null, checkTool: null });
    expect(inv[1]).toMatchObject({ lang: "scala", checkMode: null, checkTool: null });
  });

  test("entry detection: library code skipped named, not run", async () => {
    const dart = await runCode(DART_LIB, "dart");
    expect(dart.status).toBe("skipped");
    expect(dart.reason).toContain("no entry point");
    expect(dart.reason).toContain("void main()");
    // a call to main is not a declaration
    const call = await runCode("int f() {\n  main();\n  return 1;\n}\n", "dart");
    expect(call.status).toBe("skipped");
    expect(call.reason).toContain("no entry point");

    const scala = await runCode(SCALA_LIB, "scala");
    expect(scala.status).toBe("skipped");
    expect(scala.reason).toContain("no entry point");
    const under = await runCode(
      "def _main(args: Array[String]): Unit = {\n  println(1)\n}\n", "scala");
    expect(under.status).toBe("skipped");
    expect(under.reason).toContain("no entry point");
  });

  test("runners wire argv + entry class (fake tools)", async () => {
    const fake = await fakeTool(0);
    const dart = await runCode(DART_MAIN, "dart", { tools: { dart: fake } });
    expect(dart.status).toBe("ok");
    expect(dart.tool).toBe("dart");
    expect(dart.stdout).toContain("main.dart");
    const dartAsync = await runCode(
      "Future<void> main() async {\n  print(1);\n}\n", "dart",
      { tools: { dart: fake } });
    expect(dartAsync.status).toBe("ok");

    // emitted shape: top-level def main in Main.scala -> class Main
    const scala = await runCode(SCALA_MAIN, "scala",
      { tools: { scalac: fake, scala: fake } });
    expect(scala.status).toBe("ok");
    expect(scala.stdout).toContain("-cp");
    expect(scala.stdout.trimEnd().endsWith(" Main")).toBe(true);
    const atMain = await runCode("@main def hello(): Unit = println(1)\n", "scala",
      { tools: { scalac: fake, scala: fake } });
    expect(atMain.stdout.trimEnd().endsWith(" hello")).toBe(true);
    const app = await runCode("object Foo extends App {\n  println(1)\n}\n", "scala",
      { tools: { scalac: fake, scala: fake } });
    expect(app.stdout.trimEnd().endsWith(" Foo")).toBe(true);
    const objMain = await runCode(
      "object Bar {\n  def main(args: Array[String]): Unit = println(1)\n}\n",
      "scala", { tools: { scalac: fake, scala: fake } });
    expect(objMain.stdout.trimEnd().endsWith(" Bar")).toBe(true);
  });

  test("python -> dart/scala without toolchain: skipped naming tool, code emitted", async () => {
    const dart = await verifyTranslation(PY_SUM, "python", "dart",
      { tools: { dart: null } });
    expect(dart.status).toBe("skipped");
    expect(dart.verified).toBe(false);
    expect(dart.reason).toContain("dart");
    expect(dart.reason).not.toContain("no toolchain spec");
    expect(dart.code).toContain("void main()");
    expect(dart.targetCompile?.status).toBe("skipped");

    const scala = await verifyTranslation(PY_SUM, "python", "scala",
      { tools: { scalac: null, scala: null } });
    expect(scala.status).toBe("skipped");
    expect(scala.verified).toBe(false);
    expect(scala.reason).toContain("scalac");
    expect(scala.reason).not.toContain("no toolchain spec");
    expect(scala.code).toContain("def main(args: Array[String])");
    expect(scala.targetCompile?.status).toBe("skipped");
  });
});

describe("r/perl/julia/ocaml verify specs (ahead of presets)", () => {
  test("checker argv/mode (fake tools)", async () => {
    const fake = await fakeTool(0);
    const cases: [string, string, Record<string, string | null>, string, string, string][] = [
      // lang, code, tools, expected mode, argv fragment, file fragment
      ["r", "cat(2 + 3, \"\\n\")\n", { Rscript: fake }, "syntax", "parse(file=", "main.R"],
      ["perl", "print 2 + 3, \"\\n\";\n", { perl: fake }, "syntax", "-c", "main.pl"],
      ["julia", "println(2 + 3)\n", { julia: fake }, "syntax", "Meta.parseall", "main.jl"],
      ["ocaml", "print_int (2 + 3); print_newline ()\n", { ocamlc: fake }, "compile", "-o", "main.ml"],
    ];
    for (const [lang, code, tools, mode, fragment, file] of cases) {
      const r = await compileCheck(code, lang, { tools });
      expect(r.status, lang).toBe("ok");
      expect(r.mode, lang).toBe(mode as typeof r.mode);
      expect(r.stdout, lang).toContain(fragment);
      expect(r.stdout, lang).toContain(file);
    }
    const julia = await compileCheck("println(1)\n", "julia", { tools: { julia: fake } });
    expect(julia.stdout).toContain("--startup-file=no");
    expect(julia.reason).toContain("nothing executed");
  });

  test("missing tools: skipped, each named, never ok", async () => {
    const cases: [string, string, Record<string, null>, string][] = [
      ["r", "cat(1)\n", { Rscript: null }, "Rscript"],
      ["perl", "print 1;\n", { perl: null }, "perl"],
      ["julia", "println(1)\n", { julia: null }, "julia"],
      ["ocaml", "print_int 1\n", { ocamlc: null }, "ocamlc"],
    ];
    for (const [lang, code, tools, named] of cases) {
      const r = await compileCheck(code, lang, { tools });
      expect(r.status, lang).toBe("skipped");
      expect(r.mode, lang).toBeNull();
      expect(r.reason, lang).toContain(named);
      expect(r.reason, lang).not.toContain("no toolchain spec");
    }
    const inv = toolchainInventory(["r", "perl", "julia", "ocaml"],
      { tools: { Rscript: null, perl: null, julia: null, ocamlc: null } });
    for (const t of inv) expect(t.checkMode, t.lang).toBeNull();
  });

  test("script entry + runner argv (fake tools); missing runner named", async () => {
    const fake = await fakeTool(0);
    const cases: [string, string, Record<string, string | null>, string, string][] = [
      ["r", "cat(1)\n", { Rscript: fake }, "Rscript", "main.R"],
      ["perl", "print 1;\n", { perl: fake }, "perl", "main.pl"],
      ["julia", "println(1)\n", { julia: fake }, "julia", "main.jl"],
      ["ocaml", "print_int 1\n", { ocaml: fake }, "ocaml", "main.ml"],
    ];
    for (const [lang, code, tools, tool, file] of cases) {
      const r = await runCode(code, lang, { tools });
      expect(r.status, lang).toBe("ok");
      expect(r.tool, lang).toBe(tool);
      expect(r.stdout, lang).toContain(file);
    }
    const julia = await runCode("println(1)\n", "julia", { tools: { julia: fake } });
    expect(julia.stdout).toContain("--startup-file=no");

    const missing: [string, string, Record<string, null>, string][] = [
      ["r", "cat(1)\n", { Rscript: null }, "Rscript"],
      ["perl", "print 1;\n", { perl: null }, "perl"],
      ["julia", "println(1)\n", { julia: null }, "julia"],
      ["ocaml", "print_int 1\n", { ocaml: null }, "ocaml"],
    ];
    for (const [lang, code, tools, named] of missing) {
      const r = await runCode(code, lang, { tools });
      expect(r.status, lang).toBe("skipped");
      expect(r.reason, lang).toContain(named);
    }
  });

  test("lang ids resolve before presets land (R, lang/perl)", async () => {
    const fake = await fakeTool(0);
    const r = await compileCheck("cat(1)\n", "R", { tools: { Rscript: fake } });
    expect(r.lang).toBe("r");
    expect(r.status).toBe("ok");
    const perl = await compileCheck("print 1;\n", "lang/perl", { tools: { perl: fake } });
    expect(perl.lang).toBe("perl");
    expect(perl.status).toBe("ok");
  });

  test("perl real: -c syntax, run, stdin; differential when preset present", async () => {
    if (!toolchainInventory(["perl"])[0]!.checkTool) {
      const r = await compileCheck("print 1;\n", "perl");
      expect(r.status).toBe("skipped");
      expect(r.reason).toContain("perl");
      return;
    }
    const ok = await compileCheck("print 2 + 3, \"\\n\";\n", "perl");
    expect(ok.status).toBe("ok");
    expect(ok.mode).toBe("syntax");
    expect(ok.tool).toBe("perl");
    expect(ok.reason).toContain("BEGIN/use");
    const bad = await compileCheck("print (;\n", "perl");
    expect(bad.status).toBe("failed");
    expect(bad.exitCode).not.toBe(0);

    const run = await runCode("print 2 + 3, \"\\n\";\n", "perl");
    expect(run.status).toBe("ok");
    expect(run.stdout).toBe("5\n");
    const stdin = await runCode("my $x = <STDIN>; print uc($x);\n", "perl",
      { stdin: "hi\n" });
    expect(stdin.status).toBe("ok");
    expect(stdin.stdout).toBe("HI\n");

    if (!listPresets().some((p) => p.id === "lang/perl")) {
      // preset not landed yet: spec keyed by id still checks/runs above,
      // and translation is the only thing that cannot happen yet
      expect(VERIFIABLE_LANGS).toContain("perl");
      return;
    }
    const v = await verifyTranslation(PY_SUM, "python", "perl");
    expect(v.status).toBe("verified");
    expect(v.targetOut).toBe("45\n");
    expect(v.targetCompile?.mode).toBe("syntax");
    expect(v.targetCompile?.tool).toBe("perl");
  }, 60_000);
});

// Compile-verify + differential verification of emitted code.
//
// Two independent checks, neither faked:
//  1. compileCheck(code, lang) — run the language's real toolchain over the
//     emitted code (tsc / py_compile / go vet|build / rustc / javac /
//     csc|dotnet / php -l / ruby -c / kotlinc / swiftc -typecheck /
//     gcc / g++ / zig build-exe|ast-check / ghc -fno-code / elixirc /
//     luac -p / sqlite3 for plain SQL — plpgsql emission is skipped,
//     sqlite cannot parse it and that is never reported as a pass /
//     dart compile exe|analyze / scalac / Rscript parse / perl -c /
//     julia Meta.parseall / ocamlc).
//     The check MODE is reported honestly: "typecheck" and "compile" are
//     strong, "syntax" (php -l, ruby -c, node --check) and "transpile"
//     (bun build when tsc is absent) only prove the text parses.
//  2. verifyTranslation(src, from, to) — translate, compile-check both
//     sides, run both on the same stdin, compare stdout byte for byte.
//
// Missing toolchain = status "skipped" with the missing tool named, never
// a silent pass. Nothing is downloaded or installed: only binaries already
// on PATH (or explicitly injected via opts.tools) are used.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Refusal, type LossReport } from "./loss";
import { getPreset } from "./preset";
import { translate } from "./translate";

export type CheckMode = "typecheck" | "compile" | "syntax" | "transpile";

export type CompileResult = {
  lang: string;
  status: "ok" | "failed" | "skipped";
  /** strength of the check that actually ran; null when skipped */
  mode: CheckMode | null;
  tool: string | null;
  command: string[] | null;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  reason: string;
  durationMs: number;
};

export type RunResult = {
  lang: string;
  status: "ok" | "failed" | "skipped" | "timeout";
  tool: string | null;
  command: string[] | null;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  reason: string;
  durationMs: number;
};

export type VerifyStatus =
  | "verified" | "compile-ok" | "mismatch"
  | "compile-failed" | "run-failed" | "skipped" | "refused";

export type VerifyResult = {
  /** true only for status "verified" (differential) — kept for compat */
  verified: boolean;
  status: VerifyStatus;
  reason: string;
  /** emitted target code; "" when translation was refused */
  code: string;
  from: string;
  to: string;
  sourceOut?: string;
  targetOut?: string;
  sourceCompile?: CompileResult;
  targetCompile?: CompileResult;
  sourceRun?: RunResult;
  targetRun?: RunResult;
  report?: LossReport;
};

export type VerifyOptions = {
  stdin?: string;
  /** per-process timeout (compile and run separately) */
  timeoutMs?: number;
  /** "differential" (default): compile + run both, compare stdout.
   *  "compile": compile-check both sides only, no execution. */
  mode?: "differential" | "compile";
  allowLossy?: boolean;
  /** binary overrides for tests/CI: tool name -> path, or null = force missing */
  tools?: Record<string, string | null>;
};

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_CAPTURE = 65_536;

/** Canonical preset id without the "lang/" prefix; unknown names pass through. */
export function canonicalLang(lang: string): string {
  try { return getPreset(lang).id.replace(/^lang\//, ""); }
  catch { return lang.toLowerCase().replace(/^lang\//, ""); }
}

function resolveTool(name: string, opts?: VerifyOptions): string | null {
  if (opts?.tools && name in opts.tools) return opts.tools[name] ?? null;
  return Bun.which(name);
}

type RunCtx = {
  lang: string; code: string; dir: string; file: string;
  stdin: string; timeoutMs: number; opts?: VerifyOptions;
};

type Checker = {
  tool: string; mode: CheckMode;
  argv: (file: string, dir: string, code: string) => string[];
  setup?: (dir: string, code: string, toolPath: string, opts?: VerifyOptions) => Promise<string[]>;
  /** false = this checker cannot judge this code at all (e.g. sqlite3 vs
   *  plpgsql): skip with notApplicableReason, never run it and fake a verdict */
  applies?: (code: string) => boolean;
  notApplicableReason?: string;
  /** appended to the ok/failed reason when the mode label needs a caveat */
  note?: string;
};

type LangSpec = {
  file: string;
  /** candidate checkers, strongest first; first whose tool exists wins */
  checkers: Checker[];
  /** entry-point detector; script languages always have one */
  hasEntry: (code: string) => boolean;
  entryName: string;
  runner: (ctx: RunCtx) => Promise<RunResult>;
};

const script = () => true;

async function exec(
  argv: string[], o: { cwd: string; stdin?: string; timeoutMs: number },
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; durationMs: number }> {
  const t0 = performance.now();
  const proc = Bun.spawn(argv, {
    cwd: o.cwd,
    stdin: o.stdin !== undefined ? new TextEncoder().encode(o.stdin) : "ignore",
    stdout: "pipe", stderr: "pipe",
    env: {
      ...process.env, NO_COLOR: "1", TERM: "dumb",
      DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_NOLOGO: "1",
      PYTHONDONTWRITEBYTECODE: "1",
    },
  });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; proc.kill("SIGKILL"); }, o.timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return {
      exitCode: timedOut ? null : exitCode,
      stdout: stdout.slice(0, MAX_CAPTURE),
      stderr: stderr.slice(0, MAX_CAPTURE),
      timedOut, durationMs: Math.round(performance.now() - t0),
    };
  } finally { clearTimeout(timer); }
}

function skippedRun(lang: string, reason: string): RunResult {
  return { lang, status: "skipped", tool: null, command: null, exitCode: null,
    stdout: "", stderr: "", reason, durationMs: 0 };
}

async function runArgv(ctx: RunCtx, tool: string, argv: string[]): Promise<RunResult> {
  const r = await exec(argv, { cwd: ctx.dir, stdin: ctx.stdin, timeoutMs: ctx.timeoutMs });
  return {
    lang: ctx.lang, tool, command: argv, exitCode: r.exitCode,
    stdout: r.stdout, stderr: r.stderr, durationMs: r.durationMs,
    status: r.timedOut ? "timeout" : r.exitCode === 0 ? "ok" : "failed",
    reason: r.timedOut ? `timed out after ${ctx.timeoutMs}ms`
      : r.exitCode === 0 ? "exit 0" : `exit ${r.exitCode}`,
  };
}

/** Run a simple interpreter-style runner if its tool exists. */
function interp(tool: string, argv: (file: string) => string[]) {
  return async (ctx: RunCtx): Promise<RunResult> => {
    const path = resolveTool(tool, ctx.opts);
    if (!path) return skippedRun(ctx.lang, `no ${tool} on PATH`);
    return runArgv(ctx, tool, [path, ...argv(ctx.file).slice(1)]);
  };
}

/** dotnet needs a project scaffold; framework version from the SDK itself. */
async function dotnetScaffold(dir: string, toolPath: string): Promise<string | null> {
  const v = await exec([toolPath, "--version"], { cwd: dir, timeoutMs: 15_000 });
  const major = /^(\d+)\./.exec(v.stdout.trim())?.[1];
  if (!major) return null;
  await writeFile(join(dir, "app.csproj"),
    `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup>` +
    `<OutputType>Exe</OutputType><TargetFramework>net${major}.0</TargetFramework>` +
    `<AssemblyName>app</AssemblyName><Nullable>disable</Nullable>` +
    `<ImplicitUsings>disable</ImplicitUsings></PropertyGroup></Project>\n`);
  return join(dir, "out", "app.dll");
}

function buildThenRun(
  tool: string, buildArgv: (ctx: RunCtx, toolPath: string) => string[],
  runArgvFor: (ctx: RunCtx) => Promise<string[] | RunResult>,
  extraTools: string[] = [],
) {
  return async (ctx: RunCtx): Promise<RunResult> => {
    const toolPath = resolveTool(tool, ctx.opts);
    if (!toolPath) return skippedRun(ctx.lang, `no ${tool} on PATH`);
    for (const t of extraTools)
      if (!resolveTool(t, ctx.opts)) return skippedRun(ctx.lang, `no ${t} on PATH`);
    const argv = buildArgv(ctx, toolPath);
    const build = await exec(argv, { cwd: ctx.dir, timeoutMs: ctx.timeoutMs });
    if (build.exitCode !== 0) return { lang: ctx.lang, status: build.timedOut ? "timeout" : "failed",
      tool, command: argv, exitCode: build.exitCode, stdout: build.stdout,
      stderr: build.stderr, durationMs: build.durationMs,
      reason: build.timedOut ? `${tool} timed out before run` : `${tool} failed before run` };
    const run = await runArgvFor(ctx);
    return Array.isArray(run) ? runArgv(ctx, tool, run) : run;
  };
}

const SPECS: Record<string, LangSpec> = {
  typescript: {
    file: "main.ts", hasEntry: script, entryName: "top-level",
    checkers: [
      { tool: "tsc", mode: "typecheck",
        argv: (f) => ["tsc", "--noEmit", "--target", "es2022", "--module", "esnext",
          "--moduleResolution", "bundler", "--skipLibCheck", f] },
      { tool: "bun", mode: "transpile",
        argv: (f, dir) => ["bun", "build", f, "--target=bun", `--outdir=${join(dir, "out")}`] },
    ],
    runner: async (ctx) => resolveTool("bun", ctx.opts)
      ? interp("bun", (f) => ["bun", "run", f])(ctx)
      : interp("node", (f) => ["node", f])(ctx),
  },
  javascript: {
    file: "main.mjs", hasEntry: script, entryName: "top-level",
    checkers: [
      { tool: "node", mode: "syntax", argv: (f) => ["node", "--check", f] },
      { tool: "bun", mode: "transpile",
        argv: (f, dir) => ["bun", "build", f, "--target=bun", `--outdir=${join(dir, "out")}`] },
    ],
    runner: async (ctx) => resolveTool("bun", ctx.opts)
      ? interp("bun", (f) => ["bun", "run", f])(ctx)
      : interp("node", (f) => ["node", f])(ctx),
  },
  python: {
    file: "main.py", hasEntry: script, entryName: "top-level",
    checkers: [
      { tool: "python3", mode: "compile", argv: (f) => ["python3", "-m", "py_compile", f] },
    ],
    runner: interp("python3", (f) => ["python3", f]),
  },
  go: {
    file: "main.go", entryName: "func main()",
    hasEntry: (c) => /\bfunc\s+main\s*\(/.test(c),
    checkers: [
      // With a main: full build+link. Without: vet typechecks the package
      // (go build would fail on the missing main, which is not a code bug).
      { tool: "go", mode: "compile",
        argv: (f, dir, code) => /\bfunc\s+main\s*\(/.test(code)
          ? ["go", "build", "-o", join(dir, "app"), f]
          : ["go", "vet", f] },
    ],
    runner: interp("go", (f) => ["go", "run", f]),
  },
  rust: {
    file: "main.rs", entryName: "fn main()",
    hasEntry: (c) => /\bfn\s+main\s*\(/.test(c),
    checkers: [
      { tool: "rustc", mode: "compile",
        argv: (f, dir, code) => /\bfn\s+main\s*\(/.test(code)
          ? ["rustc", "--edition=2021", "-o", join(dir, "app"), f]
          : ["rustc", "--edition=2021", "--crate-type", "lib", "-o", join(dir, "lib.rlib"), f] },
    ],
    runner: buildThenRun("rustc",
      (ctx, p) => [p, "--edition=2021", "-o", join(ctx.dir, "app"), ctx.file],
      async (ctx) => [join(ctx.dir, "app")]),
  },
  java: {
    file: "Main.java", entryName: "public static void main",
    hasEntry: (c) => /\bstatic\s+void\s+main\s*\(/.test(c),
    checkers: [
      { tool: "javac", mode: "compile", argv: (f, dir) => ["javac", "-d", dir, f] },
    ],
    runner: buildThenRun("javac",
      (ctx, p) => [p, "-d", ctx.dir, ctx.file],
      async (ctx) => [resolveTool("java", ctx.opts)!, "-cp", ctx.dir,
        /public\s+class\s+(\w+)/.exec(ctx.code)?.[1] ?? "Main"],
      ["java"]),
  },
  csharp: {
    file: "Program.cs", entryName: "static void Main",
    hasEntry: (c) => /\bstatic\s+void\s+Main\s*\(/.test(c),
    checkers: [
      { tool: "csc", mode: "compile", argv: (f, dir) => ["csc", "/nologo", `/out:${join(dir, "app.exe")}`, f] },
      { tool: "mcs", mode: "compile", argv: (f, dir) => ["mcs", `-out:${join(dir, "app.exe")}`, f] },
      { tool: "dotnet", mode: "compile", argv: () => [],
        setup: async (dir, _code, toolPath) => {
          const dll = await dotnetScaffold(dir, toolPath);
          if (!dll) throw new Error("could not read dotnet SDK version");
          return [toolPath, "build", "--nologo", "-v:q", "-o", join(dir, "out"), join(dir, "app.csproj")];
        } },
    ],
    runner: async (ctx) => {
      const dotnet = resolveTool("dotnet", ctx.opts);
      if (!dotnet) return skippedRun(ctx.lang,
        "no dotnet on PATH (csc/mcs output is not directly runnable here)");
      const dll = await dotnetScaffold(ctx.dir, dotnet);
      if (!dll) return skippedRun(ctx.lang, "could not read dotnet SDK version");
      const build = await exec([dotnet, "build", "--nologo", "-v:q", "-o", join(ctx.dir, "out"),
        join(ctx.dir, "app.csproj")],
        { cwd: ctx.dir, timeoutMs: Math.max(ctx.timeoutMs, 120_000) });
      if (build.exitCode !== 0) return { lang: ctx.lang, status: "failed", tool: "dotnet",
        command: [dotnet, "build"], exitCode: build.exitCode, stdout: build.stdout,
        stderr: build.stderr, durationMs: build.durationMs, reason: "dotnet build failed before run" };
      return runArgv(ctx, "dotnet", [dotnet, dll]);
    },
  },
  php: {
    file: "main.php", hasEntry: script, entryName: "top-level",
    checkers: [{ tool: "php", mode: "syntax", argv: (f) => ["php", "-l", f] }],
    runner: interp("php", (f) => ["php", f]),
  },
  ruby: {
    file: "main.rb", hasEntry: script, entryName: "top-level",
    checkers: [{ tool: "ruby", mode: "syntax", argv: (f) => ["ruby", "-c", f] }],
    runner: interp("ruby", (f) => ["ruby", f]),
  },
  kotlin: {
    file: "Main.kt", entryName: "fun main()",
    hasEntry: (c) => /\bfun\s+main\s*\(/.test(c),
    checkers: [
      { tool: "kotlinc", mode: "compile",
        argv: (f, dir) => ["kotlinc", f, "-include-runtime", "-d", join(dir, "app.jar")] },
    ],
    runner: buildThenRun("kotlinc",
      (ctx, p) => [p, ctx.file, "-include-runtime", "-d", join(ctx.dir, "app.jar")],
      async (ctx) => [resolveTool("java", ctx.opts)!, "-jar", join(ctx.dir, "app.jar")],
      ["java"]),
  },
  swift: {
    file: "main.swift", hasEntry: script, entryName: "top-level",
    checkers: [
      { tool: "swiftc", mode: "typecheck", argv: (f) => ["swiftc", "-typecheck", f] },
      { tool: "swift", mode: "typecheck", argv: (f) => ["swift", "-typecheck", f] },
    ],
    runner: interp("swift", (f) => ["swift", f]),
  },
  c: {
    file: "main.c", entryName: "int main(...)",
    hasEntry: (c) => /\bmain\s*\(/.test(c),
    checkers: [
      // With a main: compile+link. Without: compile the TU only (-c),
      // a missing main is not a code bug. -lm: emitted math calls.
      { tool: "gcc", mode: "compile",
        argv: (f, dir, code) => /\bmain\s*\(/.test(code)
          ? ["gcc", "-std=c11", "-o", join(dir, "app"), f, "-lm"]
          : ["gcc", "-std=c11", "-c", "-o", join(dir, "app.o"), f] },
    ],
    runner: buildThenRun("gcc",
      (ctx, p) => [p, "-std=c11", "-o", join(ctx.dir, "app"), ctx.file, "-lm"],
      async (ctx) => [join(ctx.dir, "app")]),
  },
  cpp: {
    file: "main.cpp", entryName: "int main(...)",
    hasEntry: (c) => /\bmain\s*\(/.test(c),
    checkers: [
      { tool: "g++", mode: "compile",
        argv: (f, dir, code) => /\bmain\s*\(/.test(code)
          ? ["g++", "-std=c++17", "-o", join(dir, "app"), f, "-lm"]
          : ["g++", "-std=c++17", "-c", "-o", join(dir, "app.o"), f] },
    ],
    runner: buildThenRun("g++",
      (ctx, p) => [p, "-std=c++17", "-o", join(ctx.dir, "app"), ctx.file, "-lm"],
      async (ctx) => [join(ctx.dir, "app")]),
  },
  zig: {
    file: "main.zig", entryName: "pub fn main()",
    hasEntry: (c) => /\bfn\s+main\s*\(/.test(c),
    checkers: [
      // build-exe typechecks + links (needs main); ast-check only parses,
      // so it is the honest fallback for library-shaped code.
      { tool: "zig", mode: "compile",
        applies: (c) => /\bfn\s+main\s*\(/.test(c),
        argv: (f, dir) => ["zig", "build-exe", f, `-femit-bin=${join(dir, "app")}`] },
      { tool: "zig", mode: "syntax",
        argv: (f) => ["zig", "ast-check", f] },
    ],
    runner: buildThenRun("zig",
      (ctx, p) => [p, "build-exe", ctx.file, `-femit-bin=${join(ctx.dir, "app")}`],
      async (ctx) => [join(ctx.dir, "app")]),
  },
  haskell: {
    file: "Main.hs", entryName: "main = ...",
    hasEntry: (c) => /^\s*main\s*(::|=)/m.test(c),
    checkers: [
      // -fno-code: full parse + typecheck, no link (no main required).
      { tool: "ghc", mode: "typecheck", argv: (f) => ["ghc", "-fno-code", f] },
    ],
    runner: async (ctx) => resolveTool("runhaskell", ctx.opts)
      ? interp("runhaskell", (f) => ["runhaskell", f])(ctx)
      : buildThenRun("ghc",
          (c2, p) => [p, "-o", join(c2.dir, "app"), c2.file],
          async (c2) => [join(c2.dir, "app")])(ctx),
  },
  elixir: {
    file: "main.exs", hasEntry: script, entryName: "top-level",
    checkers: [
      // elixirc compiles modules; top-level expressions execute at compile
      // time in Elixir, so this also exercises the script body.
      { tool: "elixirc", mode: "compile",
        argv: (f, dir) => ["elixirc", "-o", dir, f],
        note: "top-level code executes at compile time" },
      { tool: "elixir", mode: "syntax",
        argv: (f) => ["elixir", "-e",
          "Code.string_to_quoted!(File.read!(System.argv() |> hd()))", "--", f] },
    ],
    runner: interp("elixir", (f) => ["elixir", f]),
  },
  lua: {
    file: "main.lua", hasEntry: script, entryName: "top-level",
    checkers: [
      { tool: "luac", mode: "syntax", argv: (f) => ["luac", "-p", f] },
      { tool: "lua", mode: "syntax",
        argv: (f) => ["lua", "-e", `assert(loadfile(${JSON.stringify(f)}))`] },
    ],
    runner: interp("lua", (f) => ["lua", f]),
  },
  sql: {
    file: "main.sql", hasEntry: script, entryName: "top-level statements",
    checkers: [
      // Emitted SQL is PostgreSQL plpgsql (CREATE FUNCTION ... $$ ...
      // LANGUAGE plpgsql, DO/RAISE NOTICE). sqlite3 cannot parse that and
      // there is no parse-only psql without a server, so plpgsql is a
      // named skip — never a sqlite verdict. Plain SQL is executed
      // against an empty in-memory DB, which proves it parses and runs
      // schema-free; that is labelled syntax, not compile.
      { tool: "sqlite3", mode: "syntax",
        applies: (c) => !isPlpgsql(c),
        notApplicableReason:
          "emitted SQL is PostgreSQL plpgsql — sqlite3 cannot parse it and " +
          "no PostgreSQL checker is wired; SQL not checked",
        argv: (f) => ["sqlite3", "-bail", ":memory:", `.read ${f}`],
        note: "executed against an empty in-memory DB (schema-free SQL only)" },
    ],
    runner: async (ctx) => isPlpgsql(ctx.code)
      ? skippedRun(ctx.lang,
          "emitted SQL is PostgreSQL plpgsql — sqlite3 cannot run it; SQL not run")
      : interp("sqlite3", (f) => ["sqlite3", "-bail", ":memory:", `.read ${f}`])(ctx),
  },
  dart: {
    file: "main.dart", entryName: "void main()",
    hasEntry: hasDartMain,
    checkers: [
      // With a main: full AOT compile+link. Without: dart analyze
      // (typecheck-ish; a missing main is not a code bug, and
      // compile exe would fail on exactly that).
      { tool: "dart", mode: "compile",
        applies: hasDartMain,
        argv: (f, dir) => ["dart", "compile", "exe", f, "-o", join(dir, "app")] },
      { tool: "dart", mode: "typecheck",
        argv: (f) => ["dart", "analyze", f],
        note: "analyze only (no void main to compile)" },
    ],
    // `dart <file>`, not `dart run`: the temp dir has no pubspec/package.
    runner: interp("dart", (f) => ["dart", f]),
  },
  scala: {
    // Main.scala matters: emitted Scala 3 top-level `def main(args:
    // Array[String])` (see langs/dart-scala.ts) compiles to a runnable
    // class named after the file. @main / object shapes name their own.
    file: "Main.scala", entryName: "@main / object ... extends App / def main",
    hasEntry: (c) => /@main\b/.test(c)
      || /\bobject\s+\w+\s+extends\s+App\b/.test(c)
      || /\bdef\s+main\s*\(/.test(c),
    checkers: [
      // scalac only: `scala <file>` executes, so it is the runner, never
      // a checker. Emitted top-level defs need Scala 3; a Scala 2 scalac
      // rejecting them is a real compile failure, reported as such.
      { tool: "scalac", mode: "compile", argv: (f, dir) => ["scalac", "-d", dir, f] },
    ],
    runner: buildThenRun("scalac",
      (ctx, p) => [p, "-d", ctx.dir, ctx.file],
      async (ctx) => [resolveTool("scala", ctx.opts)!, "-cp", ctx.dir,
        scalaEntryClass(ctx.code)],
      ["scala"]),
  },
  // r/perl/julia/ocaml: specs keyed by lang id ahead of their presets
  // (parallel track). canonicalLang passes unknown ids through lowercased,
  // so these work before the preset lands and keep working after.
  r: {
    file: "main.R", hasEntry: script, entryName: "top-level",
    checkers: [
      // R has no compile step; parse() is the honest syntax check and
      // executes nothing.
      { tool: "Rscript", mode: "syntax",
        argv: (f) => ["Rscript", "-e", `invisible(parse(file=${JSON.stringify(f)}))`],
        note: "parse only; R has no compile step" },
    ],
    runner: interp("Rscript", (f) => ["Rscript", f]),
  },
  perl: {
    file: "main.pl", hasEntry: script, entryName: "top-level",
    checkers: [
      { tool: "perl", mode: "syntax", argv: (f) => ["perl", "-c", f],
        note: "perl -c; BEGIN/use blocks still execute" },
    ],
    runner: interp("perl", (f) => ["perl", f]),
  },
  julia: {
    file: "main.jl", hasEntry: script, entryName: "top-level",
    checkers: [
      // Meta.parseall (Julia >= 1.10) parses the whole file without
      // executing it; :error/:incomplete nodes are the failure signal.
      // No --project: the temp dir is not a Julia project, and the
      // checker must not depend on the user's default environment.
      { tool: "julia", mode: "syntax",
        argv: (f) => ["julia", "--startup-file=no", "-e",
          "function _bad(e) e isa Expr && " +
          "(e.head in (:error, :incomplete) || any(_bad, e.args)) end; " +
          `exit(_bad(Meta.parseall(read(${JSON.stringify(f)}, String))) ? 1 : 0)`],
        note: "Meta.parseall only; nothing executed" },
    ],
    // --startup-file=no: a user startup.jl must not pollute stdout.
    runner: interp("julia", (f) => ["julia", "--startup-file=no", f]),
  },
  ocaml: {
    file: "main.ml", hasEntry: script, entryName: "top-level",
    checkers: [
      { tool: "ocamlc", mode: "compile",
        argv: (f, dir) => ["ocamlc", "-o", join(dir, "app"), f] },
    ],
    runner: interp("ocaml", (f) => ["ocaml", f]),
  },
};

/** Dart entry declaration: `void main() {`, `main(args) async {`,
 *  `Future<void> main() => ...`. A call `main();` is not a declaration. */
function hasDartMain(code: string): boolean {
  return /^\s*(?:void\s+|Future(?:<[^>\n]+>)?\s+)?main\s*\([^)]*\)\s*(?:async\s*)?(?:\{|=>)/m
    .test(code);
}

/** Runnable class for compiled Scala: @main def name, else the object
 *  extending App / holding def main, else "Main" (top-level def main in
 *  Main.scala — the emitted shape). */
function scalaEntryClass(code: string): string {
  return /@main\s+(?:def\s+)?(\w+)/.exec(code)?.[1]
    ?? /\bobject\s+(\w+)\s+extends\s+App\b/.exec(code)?.[1]
    ?? (/\bdef\s+main\s*\(/.test(code)
      ? /\bobject\s+(\w+)/.exec(code)?.[1] : undefined)
    ?? "Main";
}

/** PostgreSQL plpgsql markers in emitted SQL (see sql spec). A plain-SQL
 *  string literal containing "$$" also matches: that skips honestly
 *  rather than risking a fake sqlite verdict. */
function isPlpgsql(code: string): boolean {
  return /plpgsql|\$\$|CREATE\s+OR\s+REPLACE\s+FUNCTION|RAISE\s+NOTICE/i.test(code);
}

/** Languages with a toolchain spec, in spec order. */
export const VERIFIABLE_LANGS = Object.keys(SPECS);

export type ToolchainInfo = {
  lang: string;
  /** strongest check available right now, null = cannot check at all */
  checkMode: CheckMode | null;
  checkTool: string | null;
  /** tools this language could use, with resolved path or null */
  tools: { name: string; path: string | null }[];
};

/** What verification is actually possible on this machine, per language. */
export function toolchainInventory(
  langs: string[] = VERIFIABLE_LANGS, opts?: VerifyOptions,
): ToolchainInfo[] {
  return langs.map((raw) => {
    const lang = canonicalLang(raw);
    const spec = SPECS[lang];
    if (!spec) return { lang, checkMode: null, checkTool: null, tools: [] };
    const names = [...new Set(spec.checkers.map((c) => c.tool))];
    const tools = names.map((name) => ({ name, path: resolveTool(name, opts) }));
    const usable = spec.checkers.find((c) => resolveTool(c.tool, opts));
    return { lang, checkMode: usable?.mode ?? null, checkTool: usable?.tool ?? null, tools };
  });
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "slop-verify-"));
  try { return await fn(dir); }
  finally { await rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

/**
 * Compile/typecheck/syntax-check emitted code with the real toolchain.
 * Skipped (honestly, tool named) when no checker binary exists.
 */
export async function compileCheck(
  code: string, lang: string, opts?: VerifyOptions,
): Promise<CompileResult> {
  const id = canonicalLang(lang);
  const spec = SPECS[id];
  const base = { lang: id, mode: null, tool: null, command: null,
    exitCode: null, stdout: "", stderr: "", durationMs: 0 } as const;
  if (!spec) return { ...base, status: "skipped",
    reason: `no toolchain spec for "${lang}" (not one of: ${VERIFIABLE_LANGS.join(", ")})` };
  const applicable = spec.checkers.filter((c) => c.applies?.(code) ?? true);
  if (!applicable.length) return { ...base, status: "skipped",
    reason: spec.checkers.find((c) => c.notApplicableReason)?.notApplicableReason
      ?? `no checker applies to this ${id} code — not checked` };
  const checker = applicable.find((c) => resolveTool(c.tool, opts));
  if (!checker) return { ...base, status: "skipped",
    reason: `no ${[...new Set(applicable.map((c) => c.tool))].join("/")} on PATH — ${id} not checked` };
  const toolPath = resolveTool(checker.tool, opts)!;
  return withTempDir(async (dir) => {
    const file = join(dir, spec.file);
    await writeFile(file, code.endsWith("\n") ? code : code + "\n");
    let argv: string[];
    try {
      argv = checker.setup
        ? await checker.setup(dir, code, toolPath, opts)
        : [toolPath, ...checker.argv(file, dir, code).slice(1)];
    } catch (e) {
      return { ...base, status: "skipped" as const, tool: checker.tool,
        reason: `${checker.tool} present but unusable: ${(e as Error).message}` };
    }
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const r = await exec(argv, { cwd: dir, timeoutMs });
    const ok = !r.timedOut && r.exitCode === 0;
    return {
      lang: id, status: ok ? "ok" as const : "failed" as const,
      mode: checker.mode, tool: checker.tool, command: argv,
      exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr,
      durationMs: r.durationMs,
      reason: (r.timedOut ? `${checker.tool} timed out after ${timeoutMs}ms`
        : ok ? `${checker.mode} ok via ${checker.tool}`
        : `${checker.mode} failed via ${checker.tool} (exit ${r.exitCode})`)
        + (checker.note ? ` (${checker.note})` : ""),
    };
  });
}

/** Execute code with the language's runner. No entry point = skipped. */
export async function runCode(
  code: string, lang: string, opts?: VerifyOptions,
): Promise<RunResult> {
  const id = canonicalLang(lang);
  const spec = SPECS[id];
  if (!spec) return skippedRun(id, `no toolchain spec for "${lang}"`);
  if (!spec.hasEntry(code))
    return skippedRun(id, `no entry point (${spec.entryName}) in code — nothing to run`);
  return withTempDir(async (dir) => {
    const file = join(dir, spec.file);
    await writeFile(file, code.endsWith("\n") ? code : code + "\n");
    return spec.runner({ lang: id, code, dir, file,
      stdin: opts?.stdin ?? "", timeoutMs: opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS, opts });
  });
}

function firstDiff(a: string, b: string): string {
  const la = a.split("\n"), lb = b.split("\n");
  for (let i = 0; i < Math.max(la.length, lb.length); i++)
    if (la[i] !== lb[i])
      return `line ${i + 1}: source ${JSON.stringify(la[i] ?? "<missing>")} vs target ${JSON.stringify(lb[i] ?? "<missing>")}`;
  return "stdout differs only in trailing bytes";
}

/**
 * Translate, then prove it: compile-check both sides and (in differential
 * mode) run both on the same stdin and compare stdout exactly.
 * A side that cannot be checked/run makes the whole verdict "skipped" —
 * the checks that did run are still in the result.
 */
export async function verifyTranslation(
  source: string, from: string, to: string, opts: VerifyOptions = {},
): Promise<VerifyResult> {
  const fromId = canonicalLang(from), toId = canonicalLang(to);
  let code: string, report: LossReport;
  try {
    const r = translate(source, from, to, { quietSemantics: true, allowLossy: opts.allowLossy });
    code = r.code; report = r.report;
  } catch (e) {
    if (e instanceof Refusal)
      return { verified: false, status: "refused", code: "", from: fromId, to: toId,
        report: e.report, reason: `translation refused (T2): ${e.report.entries.map((x) => x.construct).join(", ")}` };
    throw e;
  }

  const sourceCompile = await compileCheck(source, fromId, opts);
  const targetCompile = await compileCheck(code, toId, opts);
  const partial = { code, from: fromId, to: toId, report, sourceCompile, targetCompile };

  if (targetCompile.status === "failed")
    return { ...partial, verified: false, status: "compile-failed",
      reason: `emitted ${toId} does not ${targetCompile.mode ?? "compile"}: ${targetCompile.reason}` };
  if (sourceCompile.status === "failed")
    return { ...partial, verified: false, status: "compile-failed",
      reason: `source ${fromId} does not ${sourceCompile.mode ?? "compile"}: ${sourceCompile.reason}` };

  if (opts.mode === "compile") {
    const skipped = [sourceCompile, targetCompile].filter((c) => c.status === "skipped");
    if (skipped.length)
      return { ...partial, verified: false, status: "skipped",
        reason: skipped.map((c) => c.reason).join("; ") };
    return { ...partial, verified: false, status: "compile-ok",
      reason: `both sides pass (${fromId}: ${sourceCompile.mode} via ${sourceCompile.tool}; ` +
        `${toId}: ${targetCompile.mode} via ${targetCompile.tool}); not executed` };
  }

  const sourceRun = await runCode(source, fromId, opts);
  const targetRun = await runCode(code, toId, opts);
  const full = { ...partial, sourceRun, targetRun,
    sourceOut: sourceRun.stdout, targetOut: targetRun.stdout };

  // Target has no entry point but the source demonstrably ran: the emitted
  // program silently does nothing. That is a mismatch, not a skip.
  const targetNoEntry = targetRun.status === "skipped" && targetRun.reason.startsWith("no entry point");
  if (targetNoEntry && sourceRun.status === "ok" && sourceRun.stdout !== "")
    return { ...full, verified: false, status: "mismatch",
      reason: `emitted ${toId} has no entry point (${SPECS[toId]?.entryName ?? "main"}) ` +
        `but source printed ${JSON.stringify(sourceRun.stdout.slice(0, 80))}` };

  // A compile-skip already names the missing tool; don't repeat it via run.
  const compileSkipped = new Set([sourceCompile, targetCompile]
    .filter((c) => c.status === "skipped").map((c) => c.lang));
  const skipped = [sourceCompile, targetCompile, sourceRun, targetRun]
    .filter((r) => r.status === "skipped"
      && !(r === sourceRun || r === targetRun ? compileSkipped.has(r.lang) : false));
  if (skipped.length && !(sourceRun.status === "ok" && targetRun.status === "ok"))
    return { ...full, verified: false, status: "skipped",
      reason: [...new Set(skipped.map((r) => r.reason))].join("; ") };

  if (sourceRun.status !== "ok")
    return { ...full, verified: false, status: "run-failed",
      reason: `source ${fromId} run ${sourceRun.status}: ${sourceRun.reason}` };
  if (targetRun.status !== "ok")
    return { ...full, verified: false, status: "run-failed",
      reason: `emitted ${toId} run ${targetRun.status}: ${targetRun.reason}` };
  if (sourceRun.stdout !== targetRun.stdout)
    return { ...full, verified: false, status: "mismatch",
      reason: `stdout differs — ${firstDiff(sourceRun.stdout, targetRun.stdout)}` };
  return { ...full, verified: true, status: "verified",
    reason: `stdout identical (${sourceRun.stdout.length} bytes); ` +
      `${fromId} ${sourceCompile.mode ?? "unchecked"}/${toId} ${targetCompile.mode ?? "unchecked"}` };
}

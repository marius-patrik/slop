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

/** Spec lookup id: an exact spec key wins ("v" = Vlang spec), otherwise
 *  canonicalize through the preset registry (bare "v" as a translate
 *  target is a verilog alias; verifyTranslation canonicalizes first, so
 *  that path still checks verilog — only direct spec-key calls get V). */
function specId(lang: string): string {
  return lang in SPECS ? lang : canonicalLang(lang);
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
  /** checker ran but its environment is incomplete (e.g. clang without
   *  Foundation headers): return the skip reason, never a compile verdict
   *  on code the checker could not even read */
  missingEnv?: (stderr: string) => string | null;
};

type LangSpec = {
  file: string;
  /** candidate checkers, strongest first; first whose tool exists wins */
  checkers: Checker[];
  /** entry-point detector; script languages always have one */
  hasEntry: (code: string) => boolean;
  entryName: string;
  runner: (ctx: RunCtx) => Promise<RunResult>;
  /** false = markup/data/schema/proof/hardware: compile-check only, a
   *  differential run is impossible and reports skipped, never mismatch */
  executable?: boolean;
};

const script = () => true;

/** Checker shorthand; argv[0] is replaced by the resolved tool path. */
function chk(tool: string, mode: CheckMode,
  argv: (file: string, dir: string, code: string) => string[],
  note?: string): Checker {
  return { tool, mode, argv, note };
}

/** Script language: checker + interpreter runner. */
function interpSpec(file: string, checkers: Checker[], runnerTool: string,
  runArgv: (file: string) => string[] = (f) => [runnerTool, f]): LangSpec {
  return { file, checkers, hasEntry: script, entryName: "top-level",
    runner: interp(runnerTool, runArgv) };
}

/** Compiled language: checker builds, runner builds then execs ./app. */
function compiledSpec(file: string, checkers: Checker[], buildTool: string,
  buildArgv: (file: string, dir: string) => string[],
  hasEntry: (code: string) => boolean, entryName: string,
  runArgv: (ctx: RunCtx) => Promise<string[] | RunResult> =
    async (ctx) => [join(ctx.dir, "app")],
  extraTools: string[] = []): LangSpec {
  return { file, checkers, hasEntry, entryName,
    runner: buildThenRun(buildTool,
      (ctx, p) => [p, ...buildArgv(ctx.file, ctx.dir).slice(1)], runArgv, extraTools) };
}

/** Not executable as a program (markup/data/schema/proof/hardware, or a
 *  language that needs a project scaffold this temp dir does not have):
 *  compile-check only. Differential verify reports skipped, not mismatch. */
function checkOnly(file: string, checkers: Checker[], why: string): LangSpec {
  return { file, checkers, hasEntry: () => false, entryName: why,
    executable: false,
    runner: async (ctx) => skippedRun(ctx.lang, `not executable: ${why}`) };
}

async function exec(
  argv: string[], o: { cwd: string; stdin?: string; timeoutMs: number },
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; durationMs: number }> {
  const t0 = performance.now();
  // setsid: child becomes a process-group leader so a timeout can kill
  // the whole tree (grandchildren holding the stdout pipe / forking
  // exponentially, e.g. emitted bash fib). Fall back to direct spawn.
  const setsid = Bun.which("setsid");
  const proc = Bun.spawn(setsid ? [setsid, ...argv] : argv, {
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
  const timer = setTimeout(() => {
    timedOut = true;
    try { process.kill(-proc.pid, "SIGKILL"); } catch { proc.kill("SIGKILL"); }
  }, o.timeoutMs);
  // Buffer streams incrementally and never await them past a short grace
  // after exit/timeout: grandchildren can inherit the stdout pipe and
  // hold it open long after the direct child is SIGKILLed (emitted bash
  // fib forks command-substitution subshells exponentially — awaiting
  // Response.text() hung the whole corpus past every timeout).
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for await (const chunk of stream) {
        if (size < MAX_CAPTURE) { chunks.push(chunk); size += chunk.length; }
      }
    } catch { /* pipe torn down on kill */ }
    return Buffer.concat(chunks).toString("utf8").slice(0, MAX_CAPTURE);
  };
  try {
    const stdoutP = collect(proc.stdout as ReadableStream<Uint8Array>);
    const stderrP = collect(proc.stderr as ReadableStream<Uint8Array>);
    const exitCode = await proc.exited;
    const grace = new Promise<string>((r) => setTimeout(() => r(""), 2_000));
    const [stdout, stderr] = await Promise.all([
      Promise.race([stdoutP, grace]), Promise.race([stderrP, grace]),
    ]);
    return {
      exitCode: timedOut ? null : exitCode,
      stdout, stderr,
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
    hasEntry: (c) => /\bstatic\s+(?:async\s+)?(?:void|int|Task(?:<int>)?)\s+Main\s*\(/.test(c),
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
  // ---- every remaining preset (93 total; coverage asserted in tests) ----
  // Executable script/compiled languages first, then check-only kinds.
  // Missing tool = skipped + named, exactly like the specs above; several
  // checkers execute top-level code (noted per spec, as with elixir/perl).
  bash: interpSpec("main.sh",
    [chk("bash", "syntax", (f) => ["bash", "-n", f])], "bash"),
  fish: interpSpec("main.fish",
    [chk("fish", "syntax", (f) => ["fish", "--no-execute", f])], "fish"),
  powershell: interpSpec("main.ps1",
    [chk("pwsh", "syntax", (f) => ["pwsh", "-NoProfile", "-Command",
      `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${f}',[ref]$null,[ref]$e); if($e){$e|ForEach-Object{$_.Message}; exit 1}`],
      "Parser::ParseFile only; nothing executed")],
    "pwsh", (f) => ["pwsh", "-NoProfile", "-File", f]),
  apl: interpSpec("main.apl",
    [chk("apl", "syntax", (f) => ["apl", "-f", f, "--noCIN"],
      "GNU APL has no parse-only mode; top-level executes")],
    "apl", (f) => ["apl", "-f", f, "--noCIN"]),
  clojure: interpSpec("main.clj",
    [chk("clj-kondo", "syntax", (f) => ["clj-kondo", "--lint", f])],
    "clojure", (f) => ["clojure", "-M", f]),
  "common-lisp": interpSpec("main.lisp",
    [chk("sbcl", "compile", (f) => ["sbcl", "--non-interactive", "--eval",
      `(compile-file ${JSON.stringify(f)})`, "--eval", "(sb-ext:exit)"],
      "compile-file; top-level forms may execute")],
    "sbcl", (f) => ["sbcl", "--script", f]),
  scheme: interpSpec("main.scm",
    [chk("guile", "syntax", (f) => ["guile", "--no-auto-compile", "-c",
      `(call-with-input-file ${JSON.stringify(f)} (lambda (p) (let loop () (unless (eof-object? (read p)) (loop)))))`],
      "read/parse only; nothing executed")],
    "guile"),
  racket: {
    file: "main.rkt", hasEntry: script, entryName: "top-level",
    checkers: [chk("raco", "compile", (f) => ["raco", "make", f])],
    runner: interp("racket", (f) => ["racket", f]),
  },
  groovy: {
    file: "main.groovy", hasEntry: script, entryName: "top-level",
    checkers: [chk("groovyc", "compile", (f, dir) => ["groovyc", "-d", dir, f])],
    runner: interp("groovy", (f) => ["groovy", f]),
  },
  matlab: interpSpec("main.m",
    [chk("octave-cli", "syntax",
      (f) => ["octave-cli", "--no-gui", "--quiet", "--eval", `source('${f}')`],
      "Octave has no parse-only mode; top-level executes"),
     chk("octave", "syntax",
      (f) => ["octave", "--no-gui", "--quiet", "--eval", `source('${f}')`],
      "Octave has no parse-only mode; top-level executes")],
    "octave-cli", (f) => ["octave-cli", "--no-gui", "--quiet", f]),
  prolog: {
    file: "main.pro", entryName: "main :- ...",
    hasEntry: (c) => /^main\s*:-/m.test(c),
    checkers: [chk("swipl", "syntax", (f) => ["swipl", "-q", "-s", f, "-g", "halt"],
      "loads the file (directives execute); main not called")],
    runner: interp("swipl", (f) => ["swipl", "-q", "-s", f, "-g", "main", "-t", "halt"]),
  },
  smalltalk: interpSpec("main.st",
    [chk("gst", "syntax", (f) => ["gst", "-f", f],
      "GNU Smalltalk has no parse-only mode; top-level executes")],
    "gst", (f) => ["gst", "-f", f]),
  wolfram: interpSpec("main.wls",
    [chk("wolframscript", "syntax", (f) => ["wolframscript", "-code",
      `If[SyntaxQ[Import["${f}", "Text"]], Exit[0], Exit[1]]`],
      "SyntaxQ parse only")],
    "wolframscript", (f) => ["wolframscript", "-file", f]),
  nix: interpSpec("main.nix",
    [chk("nix-instantiate", "syntax", (f) => ["nix-instantiate", "--parse", f])],
    "nix-instantiate", (f) => ["nix-instantiate", "--eval", "--strict", f]),
  fsharp: interpSpec("main.fsx",
    [chk("dotnet", "syntax", (f) => ["dotnet", "fsi", "--exec", f],
      "fsi executes the script; no parse-only mode wired")],
    "dotnet", (f) => ["dotnet", "fsi", f]),
  crystal: {
    file: "main.cr", hasEntry: script, entryName: "top-level",
    checkers: [chk("crystal", "typecheck",
      (f) => ["crystal", "build", "--no-codegen", f])],
    runner: interp("crystal", (f) => ["crystal", "run", f]),
  },
  nim: {
    file: "main.nim", hasEntry: script, entryName: "top-level",
    checkers: [chk("nim", "typecheck", (f) => ["nim", "check", "--hints:off", f])],
    runner: interp("nim", (f) => ["nim", "r", "--hints:off", "--warnings:off", f]),
  },
  d: {
    file: "main.d", entryName: "void main()",
    hasEntry: (c) => /\bvoid\s+main\s*\(/.test(c),
    checkers: [
      chk("dmd", "compile", (f, dir) => ["dmd", "-c", `-of=${join(dir, "app.o")}`, f]),
      chk("ldc2", "compile", (f, dir) => ["ldc2", "-c", `-of=${join(dir, "app.o")}`, f]),
    ],
    runner: async (ctx) => resolveTool("rdmd", ctx.opts)
      ? interp("rdmd", (f) => ["rdmd", f])(ctx)
      : buildThenRun("dmd",
          (c2, p) => [p, `-of=${join(c2.dir, "app")}`, c2.file],
          async (c2) => [join(c2.dir, "app")])(ctx),
  },
  v: {
    file: "main.v", entryName: "fn main()",
    hasEntry: (c) => /\bfn\s+main\s*\(/.test(c),
    checkers: [chk("v", "syntax", (f) => ["v", "vet", f],
      "v vet is lint/parse, not a full typecheck")],
    runner: interp("v", (f) => ["v", "run", f]),
  },
  ada: compiledSpec("main.adb",
    [chk("gnatmake", "compile", (f, dir) => ["gnatmake", "-o", join(dir, "app"), f])],
    "gnatmake", (f, dir) => ["gnatmake", "-o", join(dir, "app"), f],
    (c) => /\bprocedure\s+\w+\s+is\b/i.test(c), "procedure Main is"),
  cobol: compiledSpec("main.cob",
    [chk("cobc", "compile", (f, dir) => ["cobc", "-x", "-free", "-o", join(dir, "app"), f])],
    "cobc", (f, dir) => ["cobc", "-x", "-free", "-o", join(dir, "app"), f],
    (c) => /PROGRAM-ID/i.test(c), "PROGRAM-ID"),
  fortran: compiledSpec("main.f90",
    [chk("gfortran", "compile", (f, dir) => ["gfortran", "-o", join(dir, "app"), f])],
    "gfortran", (f, dir) => ["gfortran", "-o", join(dir, "app"), f],
    (c) => /^\s*program\s+\w+/im.test(c), "program slop"),
  pascal: compiledSpec("main.pas",
    [chk("fpc", "compile", (f, dir) => ["fpc", `-o${join(dir, "app")}`, f])],
    "fpc", (f, dir) => ["fpc", `-o${join(dir, "app")}`, f],
    (c) => /^\s*program\s+\w+/im.test(c), "program Slop;"),
  erlang: compiledSpec("main.erl",
    [chk("erlc", "compile", (f, dir) => ["erlc", "-o", dir, f])],
    "erlc", (f, dir) => ["erlc", "-o", dir, f],
    (c) => /^main\s*\(\)\s*->/m.test(c), "main() -> ...",
    async (ctx) => [resolveTool("erl", ctx.opts)!, "-noshell", "-pa", ctx.dir,
      "-s", "main", "main", "-s", "init", "stop"],
    ["erl"]),
  vb: compiledSpec("main.vb",
    [chk("vbnc", "compile", (f, dir) => ["vbnc", `-out:${join(dir, "app.exe")}`, f])],
    "vbnc", (f, dir) => ["vbnc", `-out:${join(dir, "app.exe")}`, f],
    (c) => /\bSub\s+Main\s*\(/i.test(c), "Sub Main()",
    async (ctx) => [resolveTool("mono", ctx.opts)!, join(ctx.dir, "app.exe")],
    ["mono"]),
  cuda: compiledSpec("main.cu",
    [chk("nvcc", "compile", (f, dir) => ["nvcc", "-c", f, "-o", join(dir, "app.o")])],
    "nvcc", (f, dir) => ["nvcc", "-o", join(dir, "app"), f],
    (c) => /\bmain\s*\(/.test(c), "int main(...)"),
  "objective-c": compiledSpec("main.m",
    [{ tool: "clang", mode: "syntax",
       argv: (f) => ["clang", "-fsyntax-only", "-x", "objective-c", f],
       note: "needs Foundation headers (macOS/GNUstep)",
       missingEnv: (stderr) => /Foundation\/Foundation\.h.*file not found/.test(stderr)
         ? "clang present but Foundation headers absent (needs macOS/GNUstep) — objective-c not checked"
         : null }],
    "clang", (f, dir) => ["clang", "-x", "objective-c", "-o", join(dir, "app"), f,
      "-framework", "Foundation"],
    (c) => /\bmain\s*\(/.test(c), "int main(...)"),
  lean4: {
    file: "Main.lean", entryName: "def main",
    hasEntry: (c) => /^\s*def\s+main\b/m.test(c),
    checkers: [chk("lean", "typecheck", (f) => ["lean", f])],
    runner: interp("lean", (f) => ["lean", "--run", f]),
  },
  idris2: compiledSpec("Main.idr",
    [chk("idris2", "typecheck", (f) => ["idris2", "--check", f])],
    "idris2", (f) => ["idris2", f, "-o", "app"],
    (c) => /^\s*main\s*:/m.test(c), "main : IO ()",
    async (ctx) => [join(ctx.dir, "build", "exec", "app")]),
  dafny: {
    file: "main.dfy", entryName: "method Main",
    hasEntry: (c) => /\bmethod\s+Main\s*\(/.test(c),
    checkers: [chk("dafny", "typecheck", (f) => ["dafny", "verify", f])],
    runner: interp("dafny", (f) => ["dafny", "run", f]),
  },
  // Check-only: proof assistants, HDL/GPU/chain, schema, markup/data/style,
  // and project-scaffold languages. Compile-check is real; no differential.
  agda: checkOnly("Slop.agda",
    [chk("agda", "typecheck", (f) => ["agda", "--no-libraries", f])],
    "proof language; no program entry to run"),
  coq: checkOnly("Slop.v",
    [chk("coqc", "compile", (f) => ["coqc", f])],
    "proof language; no program entry to run"),
  fstar: checkOnly("Slop.fst",
    [chk("fstar.exe", "typecheck", (f) => ["fstar.exe", f]),
     chk("fstar", "typecheck", (f) => ["fstar", f])],
    "proof language; no program entry to run"),
  isabelle: checkOnly("Slop.thy",
    [chk("isabelle", "typecheck", (f, dir) => ["isabelle", "build", "-D", dir],
      "needs a ROOT/session scaffold in the dir; absent scaffold fails honestly")],
    "proof language; no program entry to run"),
  x86_64: checkOnly("main.s",
    [chk("clang", "compile", (f, dir) => ["clang", "-c", "-x", "assembler", f,
      "-o", join(dir, "app.o")])],
    "assembly functions; no _start/main to run"),
  arm64: checkOnly("main.s",
    [chk("clang", "compile", (f, dir) => ["clang", "--target=aarch64-linux-gnu",
      "-c", "-x", "assembler", f, "-o", join(dir, "app.o")],
      "cross-assembled with clang --target=aarch64-linux-gnu")],
    "assembly functions; no _start/main to run"),
  wat: checkOnly("main.wat",
    [chk("wat2wasm", "compile", (f, dir) => ["wat2wasm", f, "-o", join(dir, "app.wasm")])],
    "wasm module with host imports; no standalone entry"),
  glsl: checkOnly("main.frag",
    [chk("glslangValidator", "compile", (f) => ["glslangValidator", "-S", "frag", f],
      "checked as fragment stage")],
    "shader; no host entry point"),
  hlsl: checkOnly("main.hlsl",
    [chk("dxc", "compile", (f) => ["dxc", "-T", "ps_6_0", "-E", "main", f],
      "checked as pixel shader ps_6_0, entry main")],
    "shader; no host entry point"),
  wgsl: checkOnly("main.wgsl",
    [chk("naga", "compile", (f) => ["naga", f])],
    "shader; no host entry point"),
  opencl: checkOnly("main.cl",
    [chk("clang", "syntax", (f) => ["clang", "-x", "cl", "-cl-std=CL2.0",
      "-fsyntax-only", f])],
    "OpenCL kernel; needs a host program to run"),
  metal: checkOnly("main.metal",
    [chk("xcrun", "compile", (f, dir) => ["xcrun", "metal", "-c", f,
      "-o", join(dir, "app.air")], "macOS/Xcode only")],
    "Metal shader; no host entry point"),
  solidity: checkOnly("main.sol",
    [chk("solc", "compile", (f) => ["solc", "--bin", f])],
    "contract; needs an EVM to run"),
  move: checkOnly("main.move",
    [chk("move", "compile", (f) => ["move", "check", f],
      "Move CLI normally needs a package scaffold; absent scaffold fails honestly")],
    "chain module; needs a VM/package to run"),
  cairo: checkOnly("main.cairo",
    [chk("cairo-compile", "compile", (f) => ["cairo-compile", f]),
     chk("scarb", "compile", (f) => ["scarb", "build"],
       "scarb needs a Scarb.toml package; absent scaffold fails honestly")],
    "chain program; needs a VM/package to run"),
  verilog: checkOnly("main.sv",
    [chk("iverilog", "compile", (f, dir) => ["iverilog", "-g2012", "-o", join(dir, "app"), f]),
     chk("verilator", "syntax", (f) => ["verilator", "--lint-only", f])],
    "HDL module; no testbench to run"),
  vhdl: checkOnly("main.vhd",
    [chk("ghdl", "compile", (f) => ["ghdl", "-a", "--std=08", f])],
    "HDL entity; no testbench to run"),
  chisel: checkOnly("Main.scala",
    [chk("scalac", "compile", (f, dir) => ["scalac", "-d", dir, f],
      "needs chisel3 on the classpath; absent jar fails honestly")],
    "HDL generator; needs chisel3 + a Scala project to run"),
  gleam: checkOnly("main.gleam",
    [chk("gleam", "typecheck", (f) => ["gleam", "check"],
      "gleam needs a gleam.toml project; absent scaffold fails honestly")],
    "gleam needs a project scaffold (gleam.toml) to run"),
  elm: checkOnly("Main.elm",
    [chk("elm", "compile", (f, dir) => ["elm", "make", f,
      `--output=${join(dir, "app.js")}`],
      "elm needs an elm.json project; absent scaffold fails honestly")],
    "elm needs a project scaffold (elm.json) + browser to run"),
  purescript: checkOnly("Main.purs",
    [chk("purs", "compile", (f, dir) => ["purs", "compile", f, "-o", join(dir, "out")])],
    "compiles to JS modules; no standalone entry wired"),
  reason: checkOnly("main.re",
    [chk("refmt", "syntax", (f) => ["refmt", "--parse", "re", f])],
    "needs the OCaml/BuckleScript toolchain to build+run"),
  rescript: checkOnly("Main.res",
    [chk("bsc", "compile", (f) => ["bsc", f],
      "bsc needs a ReScript project config; absent scaffold fails honestly")],
    "needs a ReScript project scaffold to build+run"),
  graphql: checkOnly("main.graphql",
    [chk("graphql-inspector", "syntax", (f) => ["graphql-inspector", "validate", f, f],
      "schema validated against itself (parse + schema rules)")],
    "schema; nothing to execute"),
  protobuf: checkOnly("main.proto",
    [chk("protoc", "compile", (f, dir) => ["protoc",
      `--descriptor_set_out=${join(dir, "out.desc")}`, "-I", dir, f])],
    "schema; nothing to execute"),
  thrift: checkOnly("main.thrift",
    [chk("thrift", "compile", (f, dir) => ["thrift", "-o", dir, "--gen", "py", f])],
    "schema; nothing to execute"),
  markdown: checkOnly("main.md",
    [chk("pandoc", "syntax", (f) => ["pandoc", f, "-o", "/dev/null"])],
    "document; nothing to execute"),
  asciidoc: checkOnly("main.adoc",
    [chk("asciidoctor", "syntax", (f) => ["asciidoctor", "-o", "/dev/null", f])],
    "document; nothing to execute"),
  rst: checkOnly("main.rst",
    [chk("pandoc", "syntax", (f) => ["pandoc", "-f", "rst", f, "-o", "/dev/null"]),
     chk("rst2html", "syntax", (f) => ["rst2html", "--strict", f, "/dev/null"])],
    "document; nothing to execute"),
  org: checkOnly("main.org",
    [chk("pandoc", "syntax", (f) => ["pandoc", "-f", "org", f, "-o", "/dev/null"])],
    "document; nothing to execute"),
  latex: checkOnly("main.tex",
    [chk("pdflatex", "compile", (f, dir) => ["pdflatex", "-interaction=nonstopmode",
      "-halt-on-error", `-output-directory=${dir}`, f]),
     chk("tectonic", "compile", (f, dir) => ["tectonic", "--outdir", dir, f])],
    "document; nothing to execute"),
  typst: checkOnly("main.typ",
    [chk("typst", "compile", (f, dir) => ["typst", "compile", f, join(dir, "out.pdf")])],
    "document; nothing to execute"),
  html: checkOnly("main.html",
    [chk("tidy", "syntax", (f) => ["tidy", "-errors", "-quiet", f],
      "tidy exits nonzero on warnings too — strict")],
    "document; nothing to execute"),
  xml: checkOnly("main.xml",
    [chk("xmllint", "syntax", (f) => ["xmllint", "--noout", f]),
     chk("python3", "syntax", (f) => ["python3", "-c",
       "import sys,xml.etree.ElementTree as ET; ET.parse(sys.argv[1])", f],
       "stdlib XML parser (well-formedness only)")],
    "data; nothing to execute"),
  json: checkOnly("main.json",
    [chk("jq", "syntax", (f) => ["jq", "empty", f]),
     chk("python3", "syntax", (f) => ["python3", "-m", "json.tool", f],
       "stdlib JSON parser")],
    "data; nothing to execute"),
  yaml: checkOnly("main.yaml",
    [chk("yq", "syntax", (f) => ["yq", "eval", ".", f]),
     chk("ruby", "syntax", (f) => ["ruby", "-ryaml", "-e",
       "YAML.load_file(ARGV[0])", f], "ruby stdlib YAML parser")],
    "data; nothing to execute"),
  toml: checkOnly("main.toml",
    [chk("taplo", "syntax", (f) => ["taplo", "lint", f]),
     chk("python3", "syntax", (f) => ["python3", "-c",
       "import sys,tomllib; tomllib.load(open(sys.argv[1],'rb'))", f],
       "stdlib tomllib parser (Python 3.11+)")],
    "data; nothing to execute"),
  css: checkOnly("main.css",
    [chk("stylelint", "syntax", (f) => ["stylelint", f],
      "stylelint needs a config; absent config fails honestly")],
    "stylesheet; nothing to execute"),
  scss: checkOnly("main.scss",
    [chk("sass", "compile", (f, dir) => ["sass", "--no-source-map", f,
      join(dir, "out.css")])],
    "stylesheet; nothing to execute"),
  // ---- megacook2: specs for presets implemented after the first 93 ----
  // Executable script/compiled languages first (differential possible),
  // then check-only data/config/markup/hardware. A checker that executes
  // top-level code because the language has no parse-only mode says so.
  awk: {
    file: "main.awk", hasEntry: script, entryName: "BEGIN/top-level",
    checkers: [
      chk("gawk", "syntax", (f) => ["gawk", "--lint", "-f", f, "/dev/null"],
        "gawk --lint still runs BEGIN blocks"),
      chk("awk", "syntax", (f) => ["awk", "-f", f, "/dev/null"],
        "awk has no parse-only mode; BEGIN blocks execute"),
    ],
    runner: interp("awk", (f) => ["awk", "-f", f]),
  },
  zsh: interpSpec("main.zsh",
    [chk("zsh", "syntax", (f) => ["zsh", "-n", f])], "zsh"),
  tcl: interpSpec("main.tcl",
    [chk("tclsh", "syntax", (f) => ["tclsh", f],
      "tclsh has no parse-only mode; top-level code executes")], "tclsh"),
  starlark: interpSpec("main.star",
    [chk("starlark", "syntax", (f) => ["starlark", f],
      "starlark checker executes the file (no parse-only CLI mode)")],
    "starlark"),
  elvish: interpSpec("main.elv",
    [chk("elvish", "syntax", (f) => ["elvish", f],
      "elvish checker executes the file (no parse-only CLI mode)")],
    "elvish"),
  nushell: interpSpec("main.nu",
    [chk("nu", "syntax", (f) => ["nu", f],
      "nu checker executes the file (no parse-only CLI mode)")], "nu"),
  xonsh: interpSpec("main.xsh",
    [chk("xonsh", "syntax", (f) => ["xonsh", f],
      "xonsh checker executes the file (no parse-only CLI mode)")], "xonsh"),
  coffeescript: interpSpec("main.coffee",
    [chk("coffee", "compile", (f) => ["coffee", "--compile", "--print", f])],
    "coffee"),
  livescript: interpSpec("main.ls",
    [chk("lsc", "compile", (f) => ["lsc", "--compile", "--print", f])], "lsc"),
  forth: interpSpec("main.fs",
    [chk("gforth", "syntax", (f) => ["gforth", f, "-e", "bye"],
      "gforth checker executes the file")],
    "gforth", (f) => ["gforth", f, "-e", "bye"]),
  io: interpSpec("main.io",
    [chk("io", "syntax", (f) => ["io", f],
      "io checker executes the file (no parse-only mode)")], "io"),
  j: interpSpec("main.ijs",
    [chk("jconsole", "syntax", (f) => ["jconsole", f],
      "jconsole checker executes the file")], "jconsole"),
  k: interpSpec("main.k",
    [chk("k", "syntax", (f) => ["k", f],
      "k checker executes the file (no parse-only mode)")], "k"),
  q: interpSpec("main.q",
    [chk("q", "syntax", (f) => ["q", f, "-s", "0"],
      "q checker executes the file (no parse-only mode)")],
    "q", (f) => ["q", f, "-s", "0"]),
  red: interpSpec("main.red",
    [chk("red", "syntax", (f) => ["red", f],
      "red checker executes the file (no parse-only mode)")], "red"),
  rebol: interpSpec("main.r",
    [chk("rebol", "syntax", (f) => ["rebol", f],
      "rebol checker executes the file (no parse-only mode)")], "rebol"),
  sml: interpSpec("main.sml",
    [chk("sml", "typecheck", (f) => ["sml", f],
      "sml checker elaborates and runs top-level bindings")], "sml"),
  chicken: interpSpec("main.scm",
    [chk("csc", "compile", (f, dir) => ["csc", "-c", "-o", join(dir, "app.o"), f])],
    "csi", (f) => ["csi", "-script", f]),
  roc: {
    file: "main.roc", entryName: "main",
    hasEntry: (c) => /^main\b/m.test(c),
    checkers: [chk("roc", "typecheck", (f) => ["roc", "check", f])],
    runner: interp("roc", (f) => ["roc", "run", f]),
  },
  hare: compiledSpec("main.ha",
    [chk("hare", "compile", (f, dir) => ["hare", "build", "-o", join(dir, "app"), f])],
    "hare", (f, dir) => ["hare", "build", "-o", join(dir, "app"), f],
    (c) => /\bfn\s+main\s*\(/.test(c), "export fn main()"),
  odin: compiledSpec("main.odin",
    [chk("odin", "compile", (f, dir) => ["odin", "build", f, "-file",
      `-out:${join(dir, "app")}`])],
    "odin", (f, dir) => ["odin", "build", f, "-file", `-out:${join(dir, "app")}`],
    (c) => /\bmain\s*::\s*proc/.test(c), "main :: proc()"),
  mojo: {
    file: "main.mojo", entryName: "def main()",
    hasEntry: (c) => /^def\s+main\s*\(/m.test(c),
    checkers: [chk("mojo", "compile", (f, dir) =>
      ["mojo", "build", f, "-o", join(dir, "app")])],
    runner: interp("mojo", (f) => ["mojo", "run", f]),
  },
  chapel: compiledSpec("main.chpl",
    [chk("chpl", "compile", (f, dir) => ["chpl", "-o", join(dir, "app"), f])],
    "chpl", (f, dir) => ["chpl", "-o", join(dir, "app"), f],
    script, "top-level"),
  delphi: compiledSpec("main.dpr",
    [chk("fpc", "compile", (f, dir) => ["fpc", "-Mdelphi", `-o${join(dir, "app")}`, f])],
    "fpc", (f, dir) => ["fpc", "-Mdelphi", `-o${join(dir, "app")}`, f],
    (c) => /^\s*program\s+\w+/im.test(c), "program Slop;"),
  "modula-2": compiledSpec("main.mod",
    [chk("gm2", "compile", (f, dir) => ["gm2", "-o", join(dir, "app"), f])],
    "gm2", (f, dir) => ["gm2", "-o", join(dir, "app"), f],
    (c) => /^\s*MODULE\s+\w+/im.test(c), "MODULE Slop;"),
  jakt: compiledSpec("main.jakt",
    [chk("jakt", "compile", (f, dir) => ["jakt", f, "-o", join(dir, "app")])],
    "jakt", (f, dir) => ["jakt", f, "-o", join(dir, "app")],
    (c) => /\bfunction\s+main\s*\(/.test(c), "function main()"),
  algol: interpSpec("main.a68",
    [chk("a68g", "syntax", (f) => ["a68g", f],
      "a68g checker executes the file")], "a68g"),
  // check-only from here
  "json-lines": checkOnly("main.jsonl",
    [chk("python3", "syntax", (f) => ["python3", "-c",
      "import json,sys; [json.loads(l) for l in open(sys.argv[1]) if l.strip()]", f],
      "stdlib JSON parser, one value per line")],
    "data; nothing to execute"),
  csv: checkOnly("main.csv",
    [chk("python3", "syntax", (f) => ["python3", "-c",
      "import csv,sys; list(csv.reader(open(sys.argv[1],newline=''),strict=True))", f],
      "stdlib csv parser (strict quoting)")],
    "data; nothing to execute"),
  tsv: checkOnly("main.tsv",
    [chk("python3", "syntax", (f) => ["python3", "-c",
      "import csv,sys; list(csv.reader(open(sys.argv[1],newline=''),delimiter=chr(9),strict=True))", f],
      "stdlib csv parser, tab delimiter (strict quoting)")],
    "data; nothing to execute"),
  geojson: checkOnly("main.geojson",
    [chk("jq", "syntax", (f) => ["jq", "empty", f]),
     chk("python3", "syntax", (f) => ["python3", "-m", "json.tool", f],
       "stdlib JSON parser (GeoJSON schema not validated)")],
    "data; nothing to execute"),
  "json-schema": checkOnly("main.schema.json",
    [chk("python3", "syntax", (f) => ["python3", "-m", "json.tool", f],
       "stdlib JSON parser (schema semantics not validated)")],
    "schema; nothing to execute"),
  openapi: checkOnly("main.openapi.json",
    [chk("python3", "syntax", (f) => ["python3", "-m", "json.tool", f],
       "stdlib JSON parser (OpenAPI semantics not validated)")],
    "schema; nothing to execute"),
  asyncapi: checkOnly("main.asyncapi.json",
    [chk("python3", "syntax", (f) => ["python3", "-m", "json.tool", f],
       "stdlib JSON parser (AsyncAPI semantics not validated)")],
    "schema; nothing to execute"),
  avro: checkOnly("main.avsc",
    [chk("python3", "syntax", (f) => ["python3", "-m", "json.tool", f],
       "stdlib JSON parser (Avro schema semantics not validated)")],
    "schema; nothing to execute"),
  svg: checkOnly("main.svg",
    [chk("xmllint", "syntax", (f) => ["xmllint", "--noout", f]),
     chk("python3", "syntax", (f) => ["python3", "-c",
       "import sys,xml.etree.ElementTree as ET; ET.parse(sys.argv[1])", f],
       "stdlib XML parser (well-formedness only)")],
    "document; nothing to execute"),
  gpx: checkOnly("main.gpx",
    [chk("python3", "syntax", (f) => ["python3", "-c",
       "import sys,xml.etree.ElementTree as ET; ET.parse(sys.argv[1])", f],
       "stdlib XML parser (well-formedness only)")],
    "data; nothing to execute"),
  kml: checkOnly("main.kml",
    [chk("python3", "syntax", (f) => ["python3", "-c",
       "import sys,xml.etree.ElementTree as ET; ET.parse(sys.argv[1])", f],
       "stdlib XML parser (well-formedness only)")],
    "data; nothing to execute"),
  musicxml: checkOnly("main.musicxml",
    [chk("python3", "syntax", (f) => ["python3", "-c",
       "import sys,xml.etree.ElementTree as ET; ET.parse(sys.argv[1])", f],
       "stdlib XML parser (well-formedness only)")],
    "data; nothing to execute"),
  plist: checkOnly("main.plist",
    [chk("python3", "syntax", (f) => ["python3", "-c",
       "import plistlib,sys; plistlib.load(open(sys.argv[1],'rb'))", f],
       "stdlib plistlib parser")],
    "data; nothing to execute"),
  dockerfile: checkOnly("Dockerfile",
    [chk("hadolint", "syntax", (f) => ["hadolint", f])],
    "image recipe; nothing to execute without a builder"),
  cmake: checkOnly("main.cmake",
    [chk("cmake", "syntax", (f) => ["cmake", "-P", f],
      "cmake -P runs the script in script mode")],
    "build script; no program entry"),
  bazel: checkOnly("BUILD.bazel",
    [chk("buildifier", "syntax", (f) => ["buildifier", "--mode=check", f])],
    "build definition; nothing to execute"),
  just: checkOnly("justfile",
    [chk("just", "syntax", (f) => ["just", "--justfile", f, "--dump"])],
    "task runner file; recipes not executed"),
  "nginx-config": checkOnly("nginx.conf",
    [chk("nginx", "syntax", (f, dir) => ["nginx", "-t", "-c", f,
      "-g", `pid ${join(dir, "nginx.pid")};`],
      "nginx -t needs a usable prefix/mime.types in real deployments")],
    "server config; nothing to execute"),
  less: checkOnly("main.less",
    [chk("lessc", "compile", (f) => ["lessc", f, "/dev/null"])],
    "stylesheet; nothing to execute"),
  sass: checkOnly("main.sass",
    [chk("sass", "compile", (f, dir) => ["sass", "--indented", "--no-source-map",
      f, join(dir, "out.css")])],
    "stylesheet; nothing to execute"),
  stylus: checkOnly("main.styl",
    [chk("stylus", "compile", (f) => ["stylus", "--print", f])],
    "stylesheet; nothing to execute"),
  "llvm-ir": checkOnly("main.ll",
    [chk("llvm-as", "compile", (f, dir) => ["llvm-as", f, "-o", join(dir, "app.bc")]),
     chk("clang", "compile", (f, dir) => ["clang", "-x", "ir", "-c", f,
       "-o", join(dir, "app.o")])],
    "IR module; no host entry point wired"),
  mlir: checkOnly("main.mlir",
    [chk("mlir-opt", "syntax", (f) => ["mlir-opt", f, "-o", "/dev/null"])],
    "IR module; no host entry point wired"),
  riscv: checkOnly("main.s",
    [chk("clang", "compile", (f, dir) => ["clang", "--target=riscv64-linux-gnu",
      "-c", "-x", "assembler", f, "-o", join(dir, "app.o")],
      "cross-assembled with clang --target=riscv64-linux-gnu")],
    "assembly functions; no _start/main to run"),
  "frama-c": checkOnly("main.c",
    [chk("frama-c", "typecheck", (f) => ["frama-c", f])],
    "analysis target; verification, not execution"),
  spark: checkOnly("main.adb",
    [chk("gnatprove", "typecheck", (f) => ["gnatprove", "-P", f],
      "gnatprove normally needs a GNAT project file; absent scaffold fails honestly")],
    "proof language; no program entry to run"),
  spinalhdl: checkOnly("Main.scala",
    [chk("scalac", "compile", (f, dir) => ["scalac", "-d", dir, f],
      "needs spinalhdl jars on the classpath; absent jars fail honestly")],
    "HDL generator; needs spinalhdl + a Scala project to run"),
  bluespec: checkOnly("Main.bsv",
    [chk("bsc", "compile", (f) => ["bsc", "-u", f])],
    "HDL module; no testbench to run"),
  tact: checkOnly("main.tact",
    [chk("tact", "compile", (f) => ["tact", "--check", f])],
    "chain contract; needs a VM to run"),
  leo: checkOnly("main.leo",
    [chk("leo", "compile", (f) => ["leo", "build"],
      "leo needs a Leo project scaffold; absent scaffold fails honestly")],
    "chain program; needs a VM/package to run"),
  cadence: checkOnly("main.cdc",
    [chk("flow", "syntax", (f) => ["flow", "cadence", "check", f])],
    "chain contract; needs a VM to run"),
  noir: checkOnly("main.nr",
    [chk("nargo", "compile", (f) => ["nargo", "check"],
      "nargo needs a Noir package scaffold; absent scaffold fails honestly")],
    "ZK circuit; needs a prover to run"),
  vyper: checkOnly("main.vy",
    [chk("vyper", "compile", (f) => ["vyper", f])],
    "chain contract; needs an EVM to run"),
  fe: checkOnly("main.fe",
    [chk("fe", "compile", (f) => ["fe", "build", f])],
    "chain contract; needs an EVM to run"),
  smtlib: checkOnly("main.smt2",
    [chk("z3", "typecheck", (f) => ["z3", "-smt2", f])],
    "solver input; satisfiability, not program execution"),
  why3: checkOnly("main.mlw",
    [chk("why3", "typecheck", (f) => ["why3", "prove", f])],
    "proof language; no program entry to run"),
  tla: checkOnly("Slop.tla",
    [chk("tlc", "typecheck", (f) => ["tlc", f],
      "TLC normally needs a .cfg model config; absent config fails honestly")],
    "specification; model checking, not program execution"),
  antlr: checkOnly("Slop.g4",
    [chk("antlr4", "compile", (f, dir) => ["antlr4", "-o", dir, f])],
    "grammar; generates a parser, nothing to execute"),
  cue: checkOnly("main.cue",
    [chk("cue", "typecheck", (f) => ["cue", "vet", f])],
    "config/schema; nothing to execute"),
  dhall: checkOnly("main.dhall",
    [chk("dhall", "typecheck", (f) => ["dhall", "--file", f],
      "dhall evaluates the expression to check it")],
    "config expression; nothing to execute as a program"),
  pkl: checkOnly("main.pkl",
    [chk("pkl", "syntax", (f) => ["pkl", "eval", f],
      "pkl eval evaluates the module to check it")],
    "config module; nothing to execute as a program"),
  jsonnet: checkOnly("main.jsonnet",
    [chk("jsonnet", "syntax", (f) => ["jsonnet", f],
      "jsonnet evaluates the file to check it")],
    "config template; nothing to execute as a program"),
  hcl: checkOnly("main.tf",
    [chk("terraform", "syntax", (f) => ["terraform", "fmt", "-check", f],
      "terraform fmt -check is formatting/parse only, not validation")],
    "infrastructure config; nothing to execute"),
  "t-sql": checkOnly("main.sql",
    [chk("sqlfluff", "syntax", (f) => ["sqlfluff", "parse", "--dialect", "tsql", f])],
    "database dialect; needs a server to run"),
  "pl-sql": checkOnly("main.sql",
    [chk("sqlfluff", "syntax", (f) => ["sqlfluff", "parse", "--dialect", "oracle", f])],
    "database dialect; needs a server to run"),
  "pl-pgsql": checkOnly("main.sql",
    [chk("sqlfluff", "syntax", (f) => ["sqlfluff", "parse", "--dialect", "postgres", f])],
    "database dialect; needs a server to run"),
  hiveql: checkOnly("main.hql",
    [chk("sqlfluff", "syntax", (f) => ["sqlfluff", "parse", "--dialect", "hive", f])],
    "database dialect; needs a server to run"),
  wikitext: checkOnly("main.wiki",
    [chk("pandoc", "syntax", (f) => ["pandoc", "-f", "mediawiki", f, "-o", "/dev/null"])],
    "document; nothing to execute"),
  textile: checkOnly("main.textile",
    [chk("pandoc", "syntax", (f) => ["pandoc", "-f", "textile", f, "-o", "/dev/null"])],
    "document; nothing to execute"),
  pod: checkOnly("main.pod",
    [chk("pandoc", "syntax", (f) => ["pandoc", "-f", "pod", f, "-o", "/dev/null"])],
    "document; nothing to execute"),
  "abc-notation": checkOnly("main.abc",
    [chk("abcm2ps", "compile", (f, dir) => ["abcm2ps", f, "-O", join(dir, "out.ps")])],
    "music notation; nothing to execute"),
  lilypond: checkOnly("main.ly",
    [chk("lilypond", "compile", (f, dir) => ["lilypond", "-o", join(dir, "out"), f])],
    "music notation; nothing to execute"),
  mermaid: checkOnly("main.mmd",
    [chk("mmdc", "compile", (f, dir) => ["mmdc", "-i", f, "-o", join(dir, "out.svg")])],
    "diagram; nothing to execute"),
  plantuml: checkOnly("main.puml",
    [chk("plantuml", "compile", (f, dir) => ["plantuml", "-o", dir, f])],
    "diagram; nothing to execute"),
  "graphviz-dot": checkOnly("main.dot",
    [chk("dot", "compile", (f, dir) => ["dot", "-Tsvg", f, "-o", join(dir, "out.svg")])],
    "diagram; nothing to execute"),
  d2: checkOnly("main.d2",
    [chk("d2", "compile", (f, dir) => ["d2", f, join(dir, "out.svg")])],
    "diagram; nothing to execute"),
  bibtex: checkOnly("main.bib",
    [chk("biber", "syntax", (f) => ["biber", "--tool", f])],
    "bibliography data; nothing to execute"),
  pug: checkOnly("main.pug",
    [chk("pug", "compile", (f) => ["pug", "--pretty", f])],
    "template; needs a host app to render with data"),
  haml: checkOnly("main.haml",
    [chk("haml", "compile", (f) => ["haml", "render", f])],
    "template; needs a host app to render with data"),
  pony: checkOnly("main.pony",
    [chk("ponyc", "compile", (f, dir) => ["ponyc", dir],
      "ponyc compiles a package directory; file layout matters")],
    "needs a Pony package scaffold to build+run"),
  oberon: checkOnly("Main.Mod",
    [chk("obnc", "compile", (f) => ["obnc", f])],
    "needs an Oberon module scaffold to build+run"),
  eiffel: checkOnly("main.e",
    [chk("ec", "compile", (f) => ["ec", "-batch", "-config", f],
      "ec needs an ECF project config; absent scaffold fails honestly")],
    "needs an Eiffel project scaffold to build+run"),
  dylan: checkOnly("main.dylan",
    [chk("dylan-compiler", "compile", (f) => ["dylan-compiler", "-build", f],
      "dylan-compiler needs a LID project file; absent scaffold fails honestly")],
    "needs a Dylan project scaffold to build+run"),
  actionscript: checkOnly("Main.as",
    [chk("mxmlc", "compile", (f) => ["mxmlc", f])],
    "needs a Flash/AIR runtime to run"),
  haxe: checkOnly("Main.hx",
    [chk("haxe", "compile", (f) => ["haxe", "-main", "Main", "--interp"],
      "haxe needs a class-path project layout; absent scaffold fails honestly")],
    "needs a Haxe project scaffold to build+run"),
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
  /** false = check-only kind (markup/data/schema/proof/hardware) */
  executable: boolean;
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
    const lang = specId(raw);
    const spec = SPECS[lang];
    if (!spec) return { lang, executable: false, checkMode: null, checkTool: null, tools: [] };
    const names = [...new Set(spec.checkers.map((c) => c.tool))];
    const tools = names.map((name) => ({ name, path: resolveTool(name, opts) }));
    const usable = spec.checkers.find((c) => resolveTool(c.tool, opts));
    return { lang, executable: spec.executable !== false,
      checkMode: usable?.mode ?? null, checkTool: usable?.tool ?? null, tools };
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
  const id = specId(lang);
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
    const missing = !ok && !r.timedOut ? checker.missingEnv?.(r.stderr) : null;
    if (missing) return { lang: id, status: "skipped" as const,
      mode: checker.mode, tool: checker.tool, command: argv,
      exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr,
      durationMs: r.durationMs, reason: missing };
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
  const id = specId(lang);
  const spec = SPECS[id];
  if (!spec) return skippedRun(id, `no toolchain spec for "${lang}"`);
  if (spec.executable === false)
    return skippedRun(id, `not executable: ${spec.entryName}`);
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
    // An emitter crash (e.g. async JS -> bash stack-overflows in
    // systems.ts infer/isStringy) is a failed translation, not a reason
    // to crash the whole corpus: report it as refused, naming the crash.
    return { verified: false, status: "refused", code: "", from: fromId, to: toId,
      reason: `translation crashed (emitter bug, not T2): ${(e as Error).name}: ${(e as Error).message}` };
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

  const checkOnlySide = [fromId, toId].find((id) => SPECS[id]?.executable === false);
  if (checkOnlySide)
    return { ...partial, verified: false, status: "skipped",
      reason: `${checkOnlySide} is check-only (${SPECS[checkOnlySide]!.entryName}); ` +
        `compile checks: ${fromId} ${sourceCompile.status}` +
        `${sourceCompile.tool ? ` via ${sourceCompile.tool}` : ""}, ` +
        `${toId} ${targetCompile.status}` +
        `${targetCompile.tool ? ` via ${targetCompile.tool}` : ""}` +
        `${targetCompile.status === "skipped" ? ` (${targetCompile.reason})` : ""}` +
        `${sourceCompile.status === "skipped" ? ` (${sourceCompile.reason})` : ""}; ` +
        `differential run impossible, not a mismatch` };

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

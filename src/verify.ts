// Compile-verify + differential verification of emitted code.
//
// Two independent checks, neither faked:
//  1. compileCheck(code, lang) — run the language's real toolchain over the
//     emitted code (tsc / py_compile / go vet|build / rustc / javac /
//     csc|dotnet / php -l / ruby -c / kotlinc / swiftc -typecheck / ...).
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
};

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
  const checker = spec.checkers.find((c) => resolveTool(c.tool, opts));
  if (!checker) return { ...base, status: "skipped",
    reason: `no ${spec.checkers.map((c) => c.tool).join("/")} on PATH — ${id} not checked` };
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
      reason: r.timedOut ? `${checker.tool} timed out after ${timeoutMs}ms`
        : ok ? `${checker.mode} ok via ${checker.tool}`
        : `${checker.mode} failed via ${checker.tool} (exit ${r.exitCode})`,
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

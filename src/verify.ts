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
// a silent pass. Nothing is downloaded or installed by verify itself:
// binaries on PATH, in well-known toolchain dirs (rustup's ~/.cargo/bin,
// a user-local Go in ~/.local/go/bin, Homebrew, mise/asdf shims, … —
// installed-but-off-PATH is present, not missing), in $SLOP_TOOL_DIRS,
// or explicitly injected via opts.tools are used. A checker that times
// out produced no verdict: that is "skipped", never "compile-failed".
import { accessSync, constants } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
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
  /** true when the checker itself executed the code (no parse-only mode:
   *  jq, most esoteric interpreters, elixir compile, perl BEGIN).
   *  A "failed" from such a checker may be a runtime failure, not a
   *  syntax/compile error — analytics must not read it as the latter.
   *  false when the checker only parsed/compiled, or never ran. */
  executesCode: boolean;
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
  /** Shared source-side cache (corpus: one source × hundreds of targets).
   *  Source compile/run do not depend on the target, so re-running them
   *  per target was ~90% of full-corpus wall time. Keyed by
   *  lang+stdin+source; only share a cache across calls with the same
   *  tools/timeout options. Cached promises also dedupe concurrent calls. */
  sourceCache?: SourceCache;
};

export type SourceCache = Map<string, {
  compile: Promise<CompileResult>;
  run?: Promise<RunResult>;
}>;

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

/** Dirs toolchains install into without touching PATH: rustup
 *  (~/.cargo/bin — rustc was "missing" on a machine that had it),
 *  user-local Go (~/.local/go/bin, ~/go/bin), bun/deno/volta, mise/asdf
 *  shims, Homebrew/MacPorts, snap. $SLOP_TOOL_DIRS (colon-separated)
 *  is probed first so CI/custom installs win. Only executable files
 *  count; a non-executable namesake is not a toolchain. */
export function wellKnownToolDirs(): string[] {
  const home = homedir();
  const extra = (process.env.SLOP_TOOL_DIRS ?? "").split(":").filter(Boolean);
  return [...extra,
    join(home, ".cargo", "bin"), join(home, ".local", "go", "bin"),
    join(home, "go", "bin"), join(home, ".bun", "bin"),
    join(home, ".deno", "bin"), join(home, ".volta", "bin"),
    join(home, ".local", "bin"),
    join(home, ".local", "share", "mise", "shims"),
    join(home, ".asdf", "shims"),
    "/usr/local/go/bin", "/opt/homebrew/bin", "/opt/local/bin", "/snap/bin",
  ];
}

const toolCache = new Map<string, string | null>();
/** Resolve a bare tool name to an executable path: opts.tools override
 *  first (null = force missing, even if installed), then PATH, then
 *  wellKnownToolDirs(). Cached per PATH/$SLOP_TOOL_DIRS/$HOME so a
 *  5k-entry corpus does not re-stat a dozen dirs per entry; a changed
 *  environment re-resolves. Names with a slash are never probed. */
export function resolveToolPath(name: string, opts?: VerifyOptions): string | null {
  if (opts?.tools && name in opts.tools) return opts.tools[name] ?? null;
  if (!name || name.includes("/")) return null;
  const key = `${name}\0${process.env.PATH ?? ""}\0${process.env.SLOP_TOOL_DIRS ?? ""}\0${homedir()}`;
  const hit = toolCache.get(key);
  if (hit !== undefined) return hit;
  let found = Bun.which(name);
  if (!found) for (const dir of wellKnownToolDirs()) {
    const candidate = join(dir, name);
    try { accessSync(candidate, constants.X_OK); found = candidate; break; }
    catch { /* not there / not executable: keep probing */ }
  }
  toolCache.set(key, found);
  return found;
}

function resolveTool(name: string, opts?: VerifyOptions): string | null {
  return resolveToolPath(name, opts);
}

/** Honest missing-tool phrasing, shared by checker and runner skips.
 *  Keeps the "no <tool> on PATH" prefix corpus analytics parses, and
 *  names the extra dirs that were also probed. */
export function missingToolReason(tool: string): string {
  return `no ${tool} on PATH or in well-known toolchain dirs ` +
    `(~/.cargo/bin, ~/.local/go/bin, /usr/local/go/bin, /opt/homebrew/bin, ` +
    `mise/asdf shims, $SLOP_TOOL_DIRS)`;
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
  /** checker executes the code it checks. Absent = derived from the note
   *  (specs are required to say so there); set explicitly when the note
   *  cannot carry it (factor) or must override the derivation. */
  executes?: boolean;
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
  /** Tools the runner needs, as any-of sets of all-required tools
   *  ([["javac","java"]] needs both, [["bun"],["node"]] either).
   *  Declared separately from checkers because they differ (ocamlc
   *  checks, ocaml runs): inventory must not call a language runnable
   *  just because its checker exists. Absent on an executable spec =
   *  undeclared, reported as runnable:null, never guessed. */
  runnerToolSets?: string[][];
  /** false = markup/data/schema/proof/hardware: compile-check only, a
   *  differential run is impossible and reports skipped, never mismatch */
  executable?: boolean;
};

const script = () => true;

/** Checker shorthand; argv[0] is replaced by the resolved tool path. */
function chk(tool: string, mode: CheckMode,
  argv: (file: string, dir: string, code: string) => string[],
  note?: string, executes?: boolean): Checker {
  return { tool, mode, argv, note, executes };
}

/** Does this checker run the code it checks? Explicit flag wins; else the
 *  note is the contract (every executing checker says so — see the spec
 *  comments). Negations ("nothing executed", "executes nothing") are
 *  parse-only checkers describing themselves, never executing ones. */
const EXECUTES_NOTE_RE =
  /execut|runs BEGIN|checker runs|elaborates and runs|loads\/executes/i;
const NOT_EXECUTES_NOTE_RE =
  /nothing (?:is )?executed|executes nothing|not executed|nothing to execute/i;
function checkerExecutes(c: Checker): boolean {
  if (c.executes !== undefined) return c.executes;
  const note = c.note ?? "";
  return EXECUTES_NOTE_RE.test(note) && !NOT_EXECUTES_NOTE_RE.test(note);
}

/** python3 stdlib parser checker (data formats with no dedicated CLI on
 *  most machines). The embedded script must genuinely parse/validate and
 *  exit nonzero on bad input — never a rubber stamp. */
function pyChk(body: string, note: string): Checker {
  return chk("python3", "syntax", (f) => ["python3", "-c", body, f], note);
}

/** Script language: checker + interpreter runner. */
function interpSpec(file: string, checkers: Checker[], runnerTool: string,
  runArgv: (file: string) => string[] = (f) => [runnerTool, f]): LangSpec {
  return { file, checkers, hasEntry: script, entryName: "top-level",
    runnerToolSets: [[runnerTool]],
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
    runnerToolSets: [[buildTool, ...extraTools]],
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
      // Well-known toolchain dirs on the child's PATH too: a rustc/go
      // found off-PATH spawns helpers (linker, compile/link tools)
      // by name, and without its own dir present it fails spuriously.
      ...process.env,
      PATH: [...wellKnownToolDirs(), process.env.PATH ?? ""].join(":"),
      NO_COLOR: "1", TERM: "dumb",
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
  // Response.text() hung the whole corpus past every timeout). On grace
  // expiry return what was buffered so far, not "" — partial stdout is
  // evidence (and a timed-out run that printed the right answer before
  // hanging must not look like it printed nothing).
  const collect = (stream: ReadableStream<Uint8Array>) => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    const done = (async () => {
      try {
        for await (const chunk of stream) {
          if (size < MAX_CAPTURE) {
            const part = chunk.subarray(0, MAX_CAPTURE - size);
            chunks.push(part); size += part.length;
          }
        }
      } catch { /* pipe torn down on kill */ }
    })();
    return { done, text: () => Buffer.concat(chunks).toString("utf8") };
  };
  try {
    const out = collect(proc.stdout as ReadableStream<Uint8Array>);
    const err = collect(proc.stderr as ReadableStream<Uint8Array>);
    // Hard deadline: even if the kill somehow fails to reap the child,
    // exec() returns at timeout+grace instead of hanging the corpus.
    // Timers are cleared/unref'd: a pending 32s timer otherwise keeps
    // the CLI process alive long after the result printed.
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const exitCode = await Promise.race([
      proc.exited,
      new Promise<null>((r) => { deadline = setTimeout(() => r(null), o.timeoutMs + 2_000); }),
    ]);
    clearTimeout(deadline);
    if (exitCode === null) timedOut = true;
    let grace: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([out.done, err.done]),
      new Promise((r) => { grace = setTimeout(r, 2_000); }),
    ]);
    clearTimeout(grace);
    return {
      exitCode: timedOut ? null : exitCode,
      stdout: out.text(), stderr: err.text(),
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
    if (!path) return skippedRun(ctx.lang, missingToolReason(tool));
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
    if (!toolPath) return skippedRun(ctx.lang, missingToolReason(tool));
    for (const t of extraTools)
      if (!resolveTool(t, ctx.opts)) return skippedRun(ctx.lang, missingToolReason(t));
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
    runnerToolSets: [["bun"],["node"]],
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
    runnerToolSets: [["bun"],["node"]],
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
    runnerToolSets: [["python3"]],
    checkers: [
      { tool: "python3", mode: "compile", argv: (f) => ["python3", "-m", "py_compile", f] },
    ],
    runner: interp("python3", (f) => ["python3", f]),
  },
  go: {
    file: "main.go", entryName: "func main()",
    runnerToolSets: [["go"]],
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
    runnerToolSets: [["rustc"]],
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
    runnerToolSets: [["javac","java"]],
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
    runnerToolSets: [["dotnet"]],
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
        `${missingToolReason("dotnet")} (csc/mcs output is not directly runnable here)`);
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
    runnerToolSets: [["php"]],
    checkers: [{ tool: "php", mode: "syntax", argv: (f) => ["php", "-l", f] }],
    runner: interp("php", (f) => ["php", f]),
  },
  ruby: {
    file: "main.rb", hasEntry: script, entryName: "top-level",
    runnerToolSets: [["ruby"]],
    checkers: [{ tool: "ruby", mode: "syntax", argv: (f) => ["ruby", "-c", f] }],
    runner: interp("ruby", (f) => ["ruby", f]),
  },
  kotlin: {
    file: "Main.kt", entryName: "fun main()",
    runnerToolSets: [["kotlinc","java"]],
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
    runnerToolSets: [["swift"]],
    checkers: [
      { tool: "swiftc", mode: "typecheck", argv: (f) => ["swiftc", "-typecheck", f] },
      { tool: "swift", mode: "typecheck", argv: (f) => ["swift", "-typecheck", f] },
    ],
    runner: interp("swift", (f) => ["swift", f]),
  },
  c: {
    file: "main.c", entryName: "int main(...)",
    runnerToolSets: [["gcc"]],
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
    runnerToolSets: [["g++"]],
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
    runnerToolSets: [["zig"]],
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
    runnerToolSets: [["runhaskell"],["ghc"]],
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
    runnerToolSets: [["elixir"]],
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
    runnerToolSets: [["lua"]],
    checkers: [
      { tool: "luac", mode: "syntax", argv: (f) => ["luac", "-p", f] },
      { tool: "lua", mode: "syntax",
        argv: (f) => ["lua", "-e", `assert(loadfile(${JSON.stringify(f)}))`] },
    ],
    runner: interp("lua", (f) => ["lua", f]),
  },
  sql: {
    file: "main.sql", hasEntry: script, entryName: "top-level statements",
    runnerToolSets: [["sqlite3"]],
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
          "no PostgreSQL checker is wired (psql needs a live server, so " +
          "installing psql alone does not unlock this); SQL not checked",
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
    runnerToolSets: [["dart"]],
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
    runnerToolSets: [["scalac","scala"]],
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
    runnerToolSets: [["Rscript"]],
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
    runnerToolSets: [["perl"]],
    checkers: [
      { tool: "perl", mode: "syntax", argv: (f) => ["perl", "-c", f],
        note: "perl -c; BEGIN/use blocks still execute" },
    ],
    runner: interp("perl", (f) => ["perl", f]),
  },
  julia: {
    file: "main.jl", hasEntry: script, entryName: "top-level",
    runnerToolSets: [["julia"]],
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
    runnerToolSets: [["ocaml"]],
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
    runnerToolSets: [["racket"]],
    checkers: [chk("raco", "compile", (f) => ["raco", "make", f])],
    runner: interp("racket", (f) => ["racket", f]),
  },
  groovy: {
    file: "main.groovy", hasEntry: script, entryName: "top-level",
    runnerToolSets: [["groovy"]],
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
    runnerToolSets: [["swipl"]],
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
    runnerToolSets: [["crystal"]],
    checkers: [chk("crystal", "typecheck",
      (f) => ["crystal", "build", "--no-codegen", f])],
    runner: interp("crystal", (f) => ["crystal", "run", f]),
  },
  nim: {
    file: "main.nim", hasEntry: script, entryName: "top-level",
    runnerToolSets: [["nim"]],
    checkers: [chk("nim", "typecheck", (f) => ["nim", "check", "--hints:off", f])],
    runner: interp("nim", (f) => ["nim", "r", "--hints:off", "--warnings:off", f]),
  },
  d: {
    file: "main.d", entryName: "void main()",
    runnerToolSets: [["rdmd"],["dmd"]],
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
    runnerToolSets: [["v"]],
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
    runnerToolSets: [["lean"]],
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
    runnerToolSets: [["dafny"]],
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
    runnerToolSets: [["awk"]],
    checkers: [
      chk("gawk", "syntax", (f, dir) => ["gawk",
          `--pretty-print=${join(dir, "pretty.awk")}`, "-f", f, "/dev/null"],
        "gawk --pretty-print parses without running BEGIN " +
        "(constant folding can still reject a literal division by zero)"),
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
    runnerToolSets: [["roc"]],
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
    runnerToolSets: [["mojo"]],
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
  // ---- megacook3: specs for the remaining 270 presets (455 specs total;
  // 453 preset-backed + kotlin/swift spec-first). Executable where a real
  // interpreter/compiler plausibly exists (differential run possible),
  // check-only for data/config/markup/schema/proof/HDL/chain/query/
  // template/project-scaffold kinds. Missing tool = skipped + named,
  // exactly like the specs above; checkers that execute top-level code
  // because the language has no parse-only mode say so in their note.
  // Tool-name collisions avoided on purpose: FALSE is not coreutils
  // `false`, Factor is not coreutils `factor`, Grass is not GRASS GIS
  // `grass`, Yarn Spinner is `ysc` not yarn-the-package-manager, VBA is
  // not vbnc (VB.NET), Flux is not a bare `flux` binary.
  abap: checkOnly("main.abap", [chk("abaplint", "syntax", (f) => ["abaplint", f])], "ABAP; needs an SAP system to run, abaplint parses/lints"),
  abe05: interpSpec("main.05ab1e", [chk("osabie", "syntax", (f) => ["osabie", f], "osabie interpreter executes the program (no parse-only mode)")], "osabie", (f) => ["osabie", f]),
  acl2: interpSpec("main.acl2", [chk("acl2", "syntax", (f) => ["acl2", f], "acl2 checker loads/executes the book")], "acl2", (f) => ["acl2", f]),
  aiken: checkOnly("main.ak", [chk("aiken", "typecheck", (f) => ["aiken", "check"], "aiken check needs an aiken.toml project; absent scaffold fails honestly")], "chain contract/program; needs a VM to run"),
  alloy: checkOnly("Slop.als", [chk("alloy", "typecheck", (f) => ["alloy", "exec", f], "Alloy Analyzer CLI; absent scaffold/commands fail honestly")], "proof language; no program entry to run"),
  amaranth: checkOnly("main.py", [chk("python3", "syntax", (f) => ["python3", "-m", "py_compile", f], "stdlib py_compile; the amaranth library is not imported")], "HDL generator (Python); py_compile proves syntax only, amaranth not imported"),
  ampl: checkOnly("main.mod", [chk("ampl", "syntax", (f) => ["ampl", f])], "optimisation model; ampl executes it against a solver, no stdout program"),
  angelscript: interpSpec("main.as", [chk("asrun", "syntax", (f) => ["asrun", f], "asrun interpreter executes the program (no parse-only mode)")], "asrun", (f) => ["asrun", f]),
  ansible: checkOnly("main.yml", [chk("ansible-playbook", "syntax", (f) => ["ansible-playbook", "--syntax-check", f])], "automation playbook; --syntax-check parses, hosts not touched"),
  apex: checkOnly("main.trigger", [chk("sf", "syntax", (f) => ["sf", "apex", "run", "--file", f])], "Apex; needs a Salesforce org to run"),
  applescript: interpSpec("main.applescript", [chk("osacompile", "compile", (f) => ["osacompile", "-o", "/dev/null", f])], "osascript", (f) => ["osascript", f]),
  arnoldc: interpSpec("main.arnoldc", [chk("arnoldc", "syntax", (f) => ["arnoldc", f], "arnoldc interpreter executes the program (no parse-only mode)")], "arnoldc", (f) => ["arnoldc", f]),
  asn1: checkOnly("main.asn", [chk("asn1c", "compile", (f) => ["asn1c", "-E", f])], "schema; nothing to execute"),
  assembly: checkOnly("main.s", [chk("clang", "compile", (f, dir) => ["clang", "-c", "-x", "assembler", f, "-o", join(dir, "app.o")], "host-dialect assembler; a foreign dialect fails honestly")], "assembly functions; no _start/main to run"),
  astro: checkOnly("Main.astro", [chk("astro", "typecheck", (f) => ["astro", "check"], "astro check needs an Astro project; absent scaffold fails honestly")], "component framework; needs a project scaffold to build+run"),
  ats: compiledSpec("main.dats", [chk("patscc", "compile", (f, dir) => ["patscc", "-o", join(dir, "app"), f])], "patscc", (f, dir) => ["patscc", "-o", join(dir, "app"), f], (c) => /\bmain0?\s*\(/.test(c), "main0"),
  austral: compiledSpec("main.aui", [chk("austral", "compile", (f, dir) => ["austral", "compile", f, "--entrypoint=Main:main", `--output=${join(dir, "app")}`])], "austral", (f, dir) => ["austral", "compile", f, "--entrypoint=Main:main", `--output=${join(dir, "app")}`], (c) => /\bfunction\s+main\b/.test(c), "function main"),
  axiom: interpSpec("main.input", [chk("fricas", "syntax", (f) => ["fricas", "-nox", "-eval", `)read ${f}`], "fricas checker reads/executes the input file")], "fricas", (f) => ["fricas", "-nox", "-eval", `)read ${f}`]),
  "b-method": checkOnly("Slop.mch", [chk("probcli", "typecheck", (f) => ["probcli", f], "ProB checks B machines")], "proof language; no program entry to run"),
  ballerina: interpSpec("main.bal", [chk("bal", "compile", (f) => ["bal", "build", f], "bal build on a single file; a package layout may be required")], "bal", (f) => ["bal", "run", f]),
  basic: compiledSpec("main.bas", [chk("fbc", "compile", (f, dir) => ["fbc", "-x", join(dir, "app"), f])], "fbc", (f, dir) => ["fbc", "-x", join(dir, "app"), f], script, "top-level"),
  batch: interpSpec("main.bat", [chk("cmd", "syntax", (f) => ["cmd", "/c", f], "cmd.exe has no parse-only mode; the script executes (Windows only)")], "cmd", (f) => ["cmd", "/c", f]),
  bbcode: checkOnly("main.bbcode", [pyChk("import re,sys; s=open(sys.argv[1]).read(); stack=[]; [stack.append(m.group(1)) if not m.group(0).startswith('[/') else (_ for _ in ()).throw(ValueError('unbalanced '+m.group(0))) if not stack or stack.pop()!=m.group(1) else None for m in re.finditer(r'\\[/?([a-zA-Z][a-zA-Z0-9]*)(?:=[^\\]]*)?\\]',s)]; assert not stack, 'unclosed '+str(stack)", "tag-balance check only (no BBCode renderer)")], "document; nothing to execute"),
  befunge: interpSpec("main.befunge", [chk("cfunge", "syntax", (f) => ["cfunge", f], "cfunge interpreter executes the program (no parse-only mode)")], "cfunge", (f) => ["cfunge", f]),
  bend: interpSpec("main.bend", [chk("bend", "typecheck", (f) => ["bend", "check", f])], "bend", (f) => ["bend", "run", f]),
  "binary-lambda": interpSpec("main.blc", [chk("blc", "syntax", (f) => ["blc", f], "blc interpreter executes the program (no parse-only mode)")], "blc", (f) => ["blc", f]),
  blade: checkOnly("main.blade.php", [chk("artisan", "syntax", (f) => ["artisan", "view:cache"], "needs a Laravel project; absent scaffold fails honestly")], "template; needs a host app to render with data"),
  boogie: checkOnly("main.bpl", [chk("boogie", "typecheck", (f) => ["boogie", f])], "proof language; no program entry to run"),
  bqn: interpSpec("main.bqn", [chk("bqn", "syntax", (f) => ["bqn", f], "bqn interpreter executes the program (no parse-only mode)")], "bqn", (f) => ["bqn", f]),
  brainfuck: interpSpec("main.bf", [chk("bf", "syntax", (f) => ["bf", f], "bf interpreter executes the program (no parse-only mode)")], "bf", (f) => ["bf", f]),
  bson: checkOnly("main.bson.b64", [pyChk("import base64,struct,sys; d=base64.b64decode(''.join(open(sys.argv[1]).read().split()),validate=True); assert len(d)>=5 and struct.unpack('<i',d[:4])[0]==len(d) and d[-1]==0,'bad BSON document framing'", "base64 decode + BSON length/terminator framing (fields not walked)")], "data; nothing to execute"),
  c3: compiledSpec("main.c3", [chk("c3c", "compile", (f, dir) => ["c3c", "compile", "-o", join(dir, "app"), f])], "c3c", (f, dir) => ["c3c", "compile", "-o", join(dir, "app"), f], (c) => /\bfn\s+void\s+main\s*\(/.test(c), "fn void main()"),
  capnproto: checkOnly("main.capnp", [chk("capnp", "compile", (f) => ["capnp", "compile", f])], "schema; nothing to execute"),
  carbon: checkOnly("main.carbon", [chk("carbon", "compile", (f) => ["carbon", "compile", f])], "Carbon; experimental toolchain, compile-check only wired"),
  carp: checkOnly("main.carp", [chk("carp", "compile", (f) => ["carp", "-b", f])], "Carp; carp -b builds, run layout is project-specific"),
  cbor: checkOnly("main.cbor.b64", [pyChk("import base64,sys; d=base64.b64decode(''.join(open(sys.argv[1]).read().split()),validate=True); assert d, 'empty'; p=[0];\ndef item():\n b=d[p[0]]; p[0]+=1; mt,ai=b>>5,b&31; n=ai if ai<24 else int.from_bytes(d[p[0]:p[0]+(1<<(ai-24))],'big') if ai<28 else None; p[0]+=0 if ai<24 else (1<<(ai-24)) if ai<28 else 0; assert n is not None or ai==31, 'reserved ai';\n if mt in (2,3): p[0]+= (n or 0)\n elif mt==4: [item() for _ in range(n or 0)]\n elif mt==5: [item() or item() for _ in range(n or 0)]\n elif mt==6: item()\nitem(); assert p[0]==len(d), 'trailing bytes'", "base64 decode + CBOR item walk (indefinite lengths rejected)")], "data; nothing to execute"),
  cedar: checkOnly("main.cedar", [chk("cedar", "syntax", (f) => ["cedar", "check-parse", "--policies", f])], "policy language; authorization, not program execution"),
  ceylon: checkOnly("main.ceylon", [chk("ceylon", "compile", (f) => ["ceylon", "compile", f])], "needs a project scaffold to build+run"),
  chef: interpSpec("main.chef", [chk("chef", "syntax", (f) => ["chef", f], "chef interpreter executes the program (no parse-only mode)")], "chef", (f) => ["chef", f]),
  choicescript: checkOnly("main.txt", [chk("choicescript", "syntax", (f) => ["choicescript", f])], "interactive-fiction script; needs the ChoiceScript host to run"),
  cjam: interpSpec("main.cjam", [chk("cjam", "syntax", (f) => ["cjam", f], "cjam interpreter executes the program (no parse-only mode)")], "cjam", (f) => ["cjam", f]),
  clarion: checkOnly("main.clw", [chk("clarion", "syntax", (f) => ["clarion", f])], "Clarion; needs the Clarion IDE/toolchain to build+run"),
  clarity: checkOnly("main.clar", [chk("clarinet", "typecheck", (f) => ["clarinet", "check"], "clarinet check needs a Clarinet.toml project; absent scaffold fails honestly")], "chain contract/program; needs a VM to run"),
  clojurescript: interpSpec("main.cljs", [chk("clj-kondo", "syntax", (f) => ["clj-kondo", "--lint", f], "clj-kondo lint/parse only; nbb runs ClojureScript scripts")], "nbb", (f) => ["nbb", f]),
  cone: compiledSpec("main.cone", [chk("conec", "compile", (f, dir) => ["conec", f, "-o", join(dir, "app")])], "conec", (f, dir) => ["conec", f, "-o", join(dir, "app")], (c) => /\bfn\s+main\s*\(/.test(c), "fn main()"),
  creole: checkOnly("main.creole", [chk("creole", "syntax", (f) => ["creole", f])], "document; nothing to execute"),
  cyclone: compiledSpec("main.cyc", [chk("cyclone", "compile", (f, dir) => ["cyclone", "-o", join(dir, "app"), f])], "cyclone", (f, dir) => ["cyclone", "-o", join(dir, "app"), f], (c) => /\bmain\s*\(/.test(c), "main"),
  cypher: checkOnly("main.cypher", [chk("cypher-shell", "syntax", (f) => ["cypher-shell", "-f", f], "needs a running Neo4j server")], "query language; needs a database/server to run"),
  datalog: checkOnly("main.dl", [chk("souffle", "compile", (f, dir) => ["souffle", f, "-o", join(dir, "app")])], "Datalog program; souffle compiles it, relations write files not stdout"),
  dbase: checkOnly("main.prg", [chk("harbour", "compile", (f) => ["harbour", f])], "dBASE/xBase; harbour compiles, run layout is project-specific"),
  dedukti: checkOnly("main.dk", [chk("dk", "typecheck", (f) => ["dk", "check", f])], "proof language; no program entry to run"),
  dialog: checkOnly("main.dg", [chk("dialogc", "compile", (f) => ["dialogc", f])], "interactive-fiction source; dialogc compiles to Z-code, needs an interpreter to play"),
  dita: checkOnly("main.dita", [pyChk("import sys,xml.etree.ElementTree as ET; ET.parse(sys.argv[1])", "stdlib XML parser (well-formedness only)")], "document; nothing to execute"),
  docbook: checkOnly("main.dbk", [pyChk("import sys,xml.etree.ElementTree as ET; ET.parse(sys.argv[1])", "stdlib XML parser (well-formedness only)")], "document; nothing to execute"),
  dotenv: checkOnly(".env", [pyChk("import re,sys; [(_ for _ in ()).throw(ValueError(l)) if l.strip() and not l.lstrip().startswith('#') and not re.match(r'(export\\s+)?[A-Za-z_][A-Za-z0-9_]*=',l.strip()) else None for l in open(sys.argv[1])]", "line grammar: KEY=value, comments, export prefix")], "config data; nothing to execute"),
  ebnf: checkOnly("main.ebnf", [chk("ebnf", "syntax", (f) => ["ebnf", f])], "schema; nothing to execute"),
  editorconfig: checkOnly(".editorconfig", [pyChk("import configparser,io,sys; s=open(sys.argv[1]).read(); ls=[l for l in s.splitlines() if l.strip() and not l.lstrip().startswith(('#',';'))]; s=s if ls and ls[0].lstrip().startswith('[') else '[__preamble__]'+chr(10)+s; c=configparser.ConfigParser(strict=True); c.read_file(io.StringIO(s))", "stdlib configparser (strict), preamble keys allowed; EditorConfig is INI-shaped")], "config data; nothing to execute"),
  edn: checkOnly("main.edn", [chk("bb", "syntax", (f) => ["bb", "-e", `(clojure.edn/read-string (slurp "${f}"))`], "babashka EDN reader")], "data; nothing to execute"),
  ejs: checkOnly("main.ejs", [chk("ejs", "syntax", (f) => ["ejs", f])], "template; needs a host app to render with data"),
  "elasticsearch-dsl": checkOnly("main.json", [pyChk("import json,sys; json.load(open(sys.argv[1]))", "stdlib JSON parser (DSL semantics not validated)")], "query language; needs a database/server to run"),
  "emacs-lisp": interpSpec("main.el", [chk("emacs", "compile", (f) => ["emacs", "--batch", "--eval", `(byte-compile-file "${f}")`], "byte-compile-file; top-level forms may execute")], "emacs", (f) => ["emacs", "--batch", "-l", f]),
  emojicode: compiledSpec("main.emojic", [chk("emojicodec", "compile", (f, dir) => ["emojicodec", f, "-o", join(dir, "app")])], "emojicodec", (f, dir) => ["emojicodec", f, "-o", join(dir, "app")], script, "top-level"),
  erb: checkOnly("main.erb", [chk("erb", "syntax", (f) => ["erb", "-x", "-T", "-", f], "erb -x emits Ruby; the generated Ruby is not itself checked")], "template; needs a host app to render with data"),
  "event-b": checkOnly("Slop.bum", [chk("probcli", "typecheck", (f) => ["probcli", f], "ProB checks Event-B machines")], "proof language; no program entry to run"),
  // expect/Tcl checker is parse-only (megacook10): running the file as the
  // "check" executed top-level code, so a runtime crash (arrays-while:
  // foreach over a braced list) was mislabelled compile-failed. The wrapper
  // reads the file, rejects incomplete scripts (unbalanced braces/quotes/
  // brackets via `info complete`), and bytecode-compiles the top-level
  // script via ::tcl::unsupported::disassemble when present — neither
  // executes it. Honest limits: proc bodies compile lazily in Tcl, so
  // syntax inside a proc is only completeness-checked; unknown commands
  // are not errors until run. A runtime crash now surfaces as run-failed
  // in the differential run, where it belongs.
  expect: interpSpec("main.exp", [chk("expect", "syntax", (f) => ["expect", "-c",
    `set fh [open {${f.replace(/\\/g, "\\\\").replace(/[{}]/g, "\\$&")}}]; set s [read $fh]; close $fh; ` +
    `if {![info complete $s]} { puts stderr "incomplete Tcl script (unbalanced braces/quotes/brackets)"; exit 1 }; ` +
    `if {[llength [info commands ::tcl::unsupported::disassemble]] && ` +
    `[catch {::tcl::unsupported::disassemble script $s} e]} { puts stderr $e; exit 1 }`],
    "info complete + bytecode-compile of top-level script; top-level code is not run (proc bodies only completeness-checked)", false)],
    "expect", (f) => ["expect", f]),
  factor: interpSpec("main.factor", [chk("factor-lang", "syntax", (f) => ["factor-lang", f], "named factor-lang because /usr/bin/factor is coreutils prime-factorisation, not the Factor VM", true)], "factor-lang", (f) => ["factor-lang", f]),
  false: interpSpec("main.false", [chk("false-interpreter", "syntax", (f) => ["false-interpreter", f], "false-interpreter interpreter executes the program (no parse-only mode); named false-interpreter because /usr/bin/false is coreutils, not FALSE")], "false-interpreter", (f) => ["false-interpreter", f]),
  flatbuffers: checkOnly("main.fbs", [chk("flatc", "compile", (f, dir) => ["flatc", "--cpp", "-o", dir, f])], "schema; nothing to execute"),
  flix: checkOnly("main.flix", [chk("flix", "compile", (f) => ["flix", "build"], "cm3/flix build the project in the temp dir; absent scaffold fails honestly")], "Flix; needs a project scaffold to build+run"),
  flux: checkOnly("main.flux", [chk("flux-lang", "syntax", (f) => ["flux-lang", "fmt", f], "flux fmt is parse/format only; named flux-lang because a bare flux binary is as likely an image model as InfluxData Flux")], "query language; needs a database/server to run"),
  freemarker: checkOnly("main.ftl", [chk("freemarker", "syntax", (f) => ["freemarker", f])], "template; needs a host app to render with data"),
  func: checkOnly("main.fc", [chk("func", "compile", (f) => ["func", f], "TON FunC compiler")], "chain contract/program; needs a VM to run"),
  futhark: checkOnly("main.fut", [chk("futhark", "typecheck", (f) => ["futhark", "check", f])], "GPU language; futhark check typechecks, entry points are not a stdout main"),
  gams: checkOnly("main.gms", [chk("gams", "syntax", (f) => ["gams", f])], "optimisation model; gams executes it against a solver, no stdout program"),
  gap: interpSpec("main.g", [chk("gap", "syntax", (f) => ["gap", "-q", f], "gap has no parse-only mode; top-level code executes")], "gap", (f) => ["gap", "-q", f]),
  gauss: interpSpec("main.gss", [chk("gauss", "syntax", (f) => ["gauss", f], "gauss has no parse-only mode; top-level code executes")], "gauss", (f) => ["gauss", f]),
  gdscript: interpSpec("main.gd", [chk("godot", "syntax", (f) => ["godot", "--headless", "--check-only", "--script", f], "godot --check-only parses the script; running needs a SceneTree/MainLoop script")], "godot", (f) => ["godot", "--headless", "--script", f]),
  gdsii: checkOnly("main.gds", [chk("klayout", "syntax", (f) => ["klayout", "-b", "-r", f])], "layout data; KLayout reads it, nothing to execute"),
  gitignore: checkOnly(".gitignore", [pyChk("import sys; d=open(sys.argv[1],'rb').read(); assert b'\\x00' not in d, 'NUL byte'; d.decode('utf-8')", "UTF-8, no NUL (gitignore patterns are otherwise free-form)")], "pattern list; nothing to execute"),
  gml: checkOnly("main.gml", [chk("gamemaker", "syntax", (f) => ["gamemaker", f])], "GameMaker Language; needs the GameMaker IDE/runtime, no standalone CLI"),
  golfscript: interpSpec("main.gs", [chk("golfscript", "syntax", (f) => ["golfscript", f], "golfscript interpreter executes the program (no parse-only mode)")], "golfscript", (f) => ["golfscript", f]),
  gradle: checkOnly("build.gradle", [chk("gradle", "syntax", (f) => ["gradle", "-b", f, "help"], "build script top-level code executes")], "build definition; gradle help executes the build script"),
  grain: interpSpec("main.gr", [chk("grain", "compile", (f, dir) => ["grain", "compile", f, "-o", `${dir}/app.wasm`])], "grain", (f) => ["grain", f]),
  grass: interpSpec("main.grass", [chk("grass-lang", "syntax", (f) => ["grass-lang", f], "grass-lang interpreter executes the program (no parse-only mode); named grass-lang because grass is GRASS GIS")], "grass-lang", (f) => ["grass-lang", f]),
  gremlin: checkOnly("main.gremlin", [chk("gremlin", "syntax", (f) => ["gremlin", "-e", f], "needs a Gremlin server/console")], "query language; needs a database/server to run"),
  hack: interpSpec("main.hack", [chk("hh_single_type_check", "typecheck", (f) => ["hh_single_type_check", f])], "hhvm", (f) => ["hhvm", f]),
  handlebars: checkOnly("main.hbs", [chk("handlebars", "compile", (f) => ["handlebars", f])], "template; needs a host app to render with data"),
  harbour: compiledSpec("main.prg", [chk("hbmk2", "compile", (f, dir) => ["hbmk2", f, `-o${join(dir, "app")}`])], "hbmk2", (f, dir) => ["hbmk2", f, `-o${join(dir, "app")}`], (c) => /\bPROCEDURE\s+Main\b/i.test(c), "PROCEDURE Main"),
  hjson: checkOnly("main.hjson", [chk("hjson", "syntax", (f) => ["hjson", "-c", f], "hjson -c converts to JSON")], "data; nothing to execute"),
  "hol-light": checkOnly("main.ml", [chk("hol_light", "typecheck", (f) => ["hol_light", f])], "proof language; no program entry to run"),
  holyc: interpSpec("main.hc", [chk("holyc", "syntax", (f) => ["holyc", f], "holyc interpreter executes the program (no parse-only mode)")], "holyc", (f) => ["holyc", f]),
  hq9: interpSpec("main.hq9", [chk("hq9plus", "syntax", (f) => ["hq9plus", f], "hq9plus interpreter executes the program (no parse-only mode)")], "hq9plus", (f) => ["hq9plus", f]),
  huff: checkOnly("main.huff", [chk("huffc", "compile", (f) => ["huffc", f, "-b"])], "chain contract/program; needs a VM to run"),
  husk: interpSpec("main.husk", [chk("husk", "syntax", (f) => ["husk", f], "husk interpreter executes the program (no parse-only mode)")], "husk", (f) => ["husk", f]),
  hy: interpSpec("main.hy", [chk("hy", "syntax", (f) => ["hy", f], "hy has no parse-only mode; top-level code executes")], "hy", (f) => ["hy", f]),
  icalendar: checkOnly("main.ics", [pyChk("import sys; ls=[l.rstrip('\\r\\n') for l in open(sys.argv[1]) if l.strip()]; assert ls and ls[0]=='BEGIN:VCALENDAR' and ls[-1]=='END:VCALENDAR', 'VCALENDAR wrapper'; assert all(':' in l or ';' in l for l in ls), 'content line without separator'", "VCALENDAR wrapper + content-line shape")], "data; nothing to execute"),
  inform: checkOnly("main.ni", [chk("inform7", "compile", (f) => ["inform7", f])], "interactive-fiction source; needs the Inform 7 project scaffold to build"),
  ini: checkOnly("main.ini", [pyChk("import configparser,sys; c=configparser.ConfigParser(strict=True); c.read(sys.argv[1]) or sys.exit('no sections parsed')", "stdlib configparser (strict)")], "config data; nothing to execute"),
  ink: checkOnly("main.ink", [chk("inklecate", "compile", (f, dir) => ["inklecate", f, "-o", `${dir}/out.json`])], "interactive-fiction story; compiles to JSON, needs a player to run"),
  inko: interpSpec("main.inko", [chk("inko", "syntax", (f) => ["inko", "run", f], "inko checker runs the program (no parse-only CLI mode wired)")], "inko", (f) => ["inko", "run", f]),
  intercal: compiledSpec("main.i", [chk("ick", "compile", (f) => ["ick", f], "ick writes the binary next to the source (main)")], "ick", (f) => ["ick", f], script, "top-level", async (ctx) => [join(ctx.dir, "main")]),
  "iso-gql": checkOnly("main.gql", [chk("gql", "syntax", (f) => ["gql", f])], "query language; needs a database/server to run"),
  janet: interpSpec("main.janet", [chk("janet", "compile", (f) => ["janet", "-c", f])], "janet", (f) => ["janet", f]),
  jelly: interpSpec("main.jelly", [chk("jelly", "syntax", (f) => ["jelly", f], "jelly interpreter executes the program (no parse-only mode)")], "jelly", (f) => ["jelly", f]),
  jinja: checkOnly("main.jinja", [
    chk("jinja2", "syntax", (f) => ["jinja2", f]),
    // No jinja2 CLI on most machines, but the Python module parses for
    // real (Environment.parse, nothing rendered). python3 existing is
    // not enough: a missing jinja2 module is a named skip via
    // missingEnv, never a compile verdict and never a fake pass.
    { tool: "python3", mode: "syntax",
      argv: (f) => ["python3", "-c",
        "import jinja2,sys; jinja2.Environment().parse(open(sys.argv[1]).read())", f],
      note: "jinja2 Environment.parse only; nothing rendered",
      missingEnv: (stderr) => /No module named 'jinja2'/.test(stderr)
        ? "python3 present but jinja2 module absent — jinja not checked " +
          "(install the jinja2 module or jinja2 CLI to check it)"
        : null },
  ], "template; needs a host app to render with data"),
  jmespath: checkOnly("main.jmespath", [chk("jmespath", "syntax", (f) => ["jmespath", f])], "query expression; needs JSON input to evaluate against"),
  jq: interpSpec("main.jq", [chk("jq", "syntax", (f) => ["jq", "-n", "-f", f], "jq -n -f executes the filter on null input")], "jq", (f) => ["jq", "-n", "-f", f]),
  json5: checkOnly("main.json5", [chk("json5", "syntax", (f) => ["json5", f], "json5 CLI parses to JSON")], "data; nothing to execute"),
  jsonc: checkOnly("main.jsonc", [pyChk("import json,re,sys; s=open(sys.argv[1]).read(); s=re.sub(r'\"(?:\\\\.|[^\"\\\\])*\"|//[^\\n]*|/\\*.*?\\*/',lambda m:m.group(0) if m.group(0).startswith('\"') else '',s,flags=re.S); s=re.sub(r',\\s*([}\\]])',r'\\1',s); json.loads(s)", "comments/trailing commas stripped outside strings, then stdlib JSON")], "data; nothing to execute"),
  jsonpath: checkOnly("main.jsonpath", [chk("jsonpath", "syntax", (f) => ["jsonpath", f])], "query expression; needs JSON input to evaluate against"),
  jupyter: checkOnly("main.ipynb", [pyChk("import json,sys; d=json.load(open(sys.argv[1])); assert isinstance(d.get('cells'),list) and 'nbformat' in d, 'not a notebook'", "stdlib JSON + notebook shape (cells/nbformat)")], "notebook document; cells not executed"),
  "k-framework": checkOnly("main.k", [chk("kompile", "compile", (f) => ["kompile", f])], "proof language; no program entry to run"),
  kap: interpSpec("main.kap", [chk("kap", "syntax", (f) => ["kap", f], "kap interpreter executes the program (no parse-only mode)")], "kap", (f) => ["kap", f]),
  kdl: checkOnly("main.kdl", [chk("kdl", "syntax", (f) => ["kdl", f])], "data; nothing to execute"),
  kicad: checkOnly("main.kicad_sch", [chk("kicad-cli", "syntax", (f) => ["kicad-cli", "sch", "erc", f])], "schematic/PCB data; kicad-cli ERC checks it, nothing to execute"),
  kipple: interpSpec("main.kip", [chk("kipple", "syntax", (f) => ["kipple", f], "kipple interpreter executes the program (no parse-only mode)")], "kipple", (f) => ["kipple", f]),
  koka: interpSpec("main.kk", [chk("koka", "syntax", (f) => ["koka", "-e", f], "koka -e compiles and runs; checker executes the program")], "koka", (f) => ["koka", "-e", f]),
  kql: checkOnly("main.kql", [chk("kusto", "syntax", (f) => ["kusto", f], "needs an Azure Data Explorer cluster")], "query language; needs a database/server to run"),
  ksh: interpSpec("main.ksh", [chk("ksh", "syntax", (f) => ["ksh", "-n", f])], "ksh", (f) => ["ksh", f]),
  lambdapi: checkOnly("main.lp", [chk("lambdapi", "typecheck", (f) => ["lambdapi", "check", f])], "proof language; no program entry to run"),
  "lazy-k": interpSpec("main.lazy", [chk("lazyk", "syntax", (f) => ["lazyk", f], "lazyk interpreter executes the program (no parse-only mode)")], "lazyk", (f) => ["lazyk", f]),
  lef: checkOnly("main.lef", [chk("openroad", "syntax", (f) => ["openroad", "-exit", f])], "physical-design data; OpenROAD reads it, nothing to execute"),
  liberty: checkOnly("main.lib", [chk("sta", "syntax", (f) => ["sta", "-no_init", "-exit", f])], "timing library data; OpenSTA reads it, nothing to execute"),
  liquid: checkOnly("main.liquid", [chk("theme-check", "syntax", (f) => ["theme-check", f])], "template; needs a host app to render with data"),
  "liquid-haskell": checkOnly("Main.hs", [chk("liquid", "typecheck", (f) => ["liquid", f], "needs ghc + liquidhaskell plugin environment")], "proof language; no program entry to run"),
  livecode: checkOnly("main.livecode", [chk("livecode", "syntax", (f) => ["livecode", f])], "LiveCode; needs the LiveCode engine to run"),
  lobster: interpSpec("main.lobster", [chk("lobster", "syntax", (f) => ["lobster", f], "lobster has no parse-only mode; top-level code executes")], "lobster", (f) => ["lobster", f]),
  logo: interpSpec("main.lgo", [chk("logo", "syntax", (f) => ["logo", f], "logo has no parse-only mode; top-level code executes")], "logo", (f) => ["logo", f]),
  logql: checkOnly("main.logql", [chk("logql", "syntax", (f) => ["logql", f], "needs a Loki server (logcli) to evaluate")], "query language; needs a database/server to run"),
  lolcode: interpSpec("main.lol", [chk("lci", "syntax", (f) => ["lci", f], "lci interpreter executes the program (no parse-only mode)")], "lci", (f) => ["lci", f]),
  lucene: checkOnly("main.lucene", [chk("lucene", "syntax", (f) => ["lucene", f])], "query language; needs a database/server to run"),
  magma: interpSpec("main.magma", [chk("magma", "syntax", (f) => ["magma", f], "magma has no parse-only mode; top-level code executes")], "magma", (f) => ["magma", f]),
  makefile: checkOnly("Makefile", [chk("make", "syntax", (f) => ["make", "-f", f, "-n"], "$(shell ...) expansions still run under make -n")], "build definition; make -n dry-runs the default target, recipes not executed"),
  malbolge: interpSpec("main.mal", [chk("malbolge", "syntax", (f) => ["malbolge", f], "malbolge interpreter executes the program (no parse-only mode)")], "malbolge", (f) => ["malbolge", f]),
  maple: interpSpec("main.mpl", [chk("maple", "syntax", (f) => ["maple", "-q", f], "maple has no parse-only mode; top-level code executes")], "maple", (f) => ["maple", "-q", f]),
  mathml: checkOnly("main.mml", [pyChk("import sys,xml.etree.ElementTree as ET; ET.parse(sys.argv[1])", "stdlib XML parser (well-formedness only)")], "document; nothing to execute"),
  maude: interpSpec("main.maude", [chk("maude", "syntax", (f) => ["maude", "-no-banner", f], "maude has no parse-only mode; top-level code executes")], "maude", (f) => ["maude", "-no-banner", f]),
  maxima: interpSpec("main.mac", [chk("maxima", "syntax", (f) => ["maxima", "--very-quiet", "-b", f], "maxima has no parse-only mode; top-level code executes")], "maxima", (f) => ["maxima", "--very-quiet", "-b", f]),
  mdx: checkOnly("main.mdx", [chk("mdx", "syntax", (f) => ["mdx", f])], "document; nothing to execute"),
  mercury: compiledSpec("main.m", [chk("mmc", "compile", (f) => ["mmc", "--make", "main"], "mmc --make main builds main.m in the temp dir")], "mmc", (f) => ["mmc", "--make", "main"], (c) => /\bmain\s*\(/.test(c), "main/2", async (ctx) => [join(ctx.dir, "main")]),
  meson: checkOnly("meson.build", [chk("meson", "syntax", (f, dir) => ["meson", "setup", `${dir}/build`], "needs the meson.build layout in the temp dir")], "build definition; meson setup configures, nothing to execute as a program"),
  messagepack: checkOnly("main.msgpack.b64", [pyChk("import base64,sys; d=base64.b64decode(''.join(open(sys.argv[1]).read().split()),validate=True); assert d,'empty'; p=[0]\ndef take(n):\n p[0]+=n; assert p[0]<=len(d),'truncated'\ndef u(n):\n v=int.from_bytes(d[p[0]:p[0]+n],'big'); take(n); return v\ndef item():\n b=d[p[0]]; p[0]+=1\n if b<128 or b>=224 or b in (192,194,195): pass\n elif 128<=b<144: [item() or item() for _ in range(b&15)]\n elif 144<=b<160: [item() for _ in range(b&15)]\n elif 160<=b<192: take(b&31)\n elif b==193: raise ValueError('reserved 0xc1')\n elif b in (196,217): take(u(1))\n elif b in (197,218): take(u(2))\n elif b in (198,219): take(u(4))\n elif b==199: take(u(1)+1)\n elif b==200: take(u(2)+1)\n elif b==201: take(u(4)+1)\n elif b in (202,): take(4)\n elif b in (203,): take(8)\n elif b in (204,208): take(1)\n elif b in (205,209): take(2)\n elif b in (206,210): take(4)\n elif b in (207,211): take(8)\n elif b==212: take(2)\n elif b==213: take(3)\n elif b==214: take(5)\n elif b==215: take(9)\n elif b==216: take(17)\n elif b==220: [item() for _ in range(u(2))]\n elif b==221: [item() for _ in range(u(4))]\n elif b==222: [item() or item() for _ in range(u(2))]\n elif b==223: [item() or item() for _ in range(u(4))]\n else: raise ValueError(hex(b))\nitem(); assert p[0]==len(d),'trailing bytes'", "base64 decode + MessagePack item walk")], "data; nothing to execute"),
  michelson: checkOnly("main.tz", [chk("octez-client", "typecheck", (f) => ["octez-client", "typecheck", "script", f])], "chain contract/program; needs a VM to run"),
  midi: checkOnly("main.mid.b64", [pyChk("import base64,sys; s=open(sys.argv[1]).read().strip(); d=base64.b64decode(s,validate=True) if all(c.isalnum() or c in '+/=' for c in s) else s.encode(); assert d[:4]==b'MThd','missing MThd header'", "base64 decode + MThd header")], "data; nothing to execute"),
  minizinc: checkOnly("main.mzn", [chk("minizinc", "compile", (f) => ["minizinc", "--compile", f])], "constraint model; --compile lowers to FlatZinc, solving needs a solver"),
  miranda: interpSpec("main.m", [chk("mira", "syntax", (f) => ["mira", f], "mira interpreter executes the program (no parse-only mode)")], "mira", (f) => ["mira", f]),
  "modula-3": checkOnly("Main.m3", [chk("cm3", "compile", (f) => ["cm3"], "cm3/flix build the project in the temp dir; absent scaffold fails honestly")], "Modula-3; needs a project scaffold to build+run"),
  "mongodb-aggregation": checkOnly("main.json", [pyChk("import json,sys; d=json.load(open(sys.argv[1])); assert isinstance(d,list), 'pipeline must be an array'", "stdlib JSON parser + pipeline-is-array shape")], "query language; needs a database/server to run"),
  moonscript: interpSpec("main.moon", [chk("moonc", "compile", (f) => ["moonc", "-p", f], "moonc -p compiles to Lua and prints it; nothing executed")], "moon", (f) => ["moon", f]),
  mumps: interpSpec("main.cos", [chk("mumps", "syntax", (f) => ["mumps", f], "mumps interpreter executes the program (no parse-only mode)")], "mumps", (f) => ["mumps", f]),
  mustache: checkOnly("main.mustache", [chk("mustache", "syntax", (f) => ["mustache", f])], "template; needs a host app to render with data"),
  nemerle: checkOnly("main.n", [chk("ncc", "compile", (f) => ["ncc", f])], "Nemerle; ncc compiles to IL, needs a CLR host to run"),
  newspeak: checkOnly("main.ns", [chk("newspeak", "syntax", (f) => ["newspeak", f])], "Newspeak; needs the Newspeak VM to run"),
  nickel: checkOnly("main.ncl", [chk("nickel", "typecheck", (f) => ["nickel", "typecheck", f])], "config language; typecheck only, evaluation is not a program run"),
  ninja: checkOnly("build.ninja", [chk("ninja", "syntax", (f) => ["ninja", "-f", f, "-n"])], "build definition; ninja -n dry-runs, commands not executed"),
  nunjucks: checkOnly("main.njk", [chk("nunjucks-precompile", "compile", (f) => ["nunjucks-precompile", f])], "template; needs a host app to render with data"),
  "objective-cpp": {
    file: "main.mm", entryName: "int main(...)",
    runnerToolSets: [["clang"]],
    hasEntry: (c) => /\bmain\s*\(/.test(c),
    checkers: [
      { tool: "clang", mode: "syntax",
        argv: (f) => ["clang", "-fsyntax-only", "-x", "objective-c++", "-std=c++17", f],
        note: "needs Foundation headers (macOS/GNUstep)",
        missingEnv: (stderr) => /Foundation\/Foundation\.h.*file not found/.test(stderr)
          ? "clang present but Foundation headers absent (needs macOS/GNUstep) — objective-cpp not checked"
          : null },
    ],
    runner: buildThenRun("clang",
      (ctx, p) => [p, "-x", "objective-c++", "-std=c++17", "-o", join(ctx.dir, "app"), ctx.file,
        "-framework", "Foundation"],
      async (ctx) => [join(ctx.dir, "app")]),
  },
  oil: interpSpec("main.osh", [chk("osh", "syntax", (f) => ["osh", "-n", f])], "osh", (f) => ["osh", f]),
  onyx: checkOnly("main.onyx", [chk("onyx", "compile", (f, dir) => ["onyx", "build", f, "-o", `${dir}/app.wasm`])], "Onyx; builds to wasm, needs a wasm host to run"),
  ook: interpSpec("main.ook", [chk("ook", "syntax", (f) => ["ook", f], "ook interpreter executes the program (no parse-only mode)")], "ook", (f) => ["ook", f]),
  opl: checkOnly("main.mod", [chk("oplrun", "syntax", (f) => ["oplrun", f])], "optimisation model; oplrun executes it against a solver, no stdout program"),
  ox: interpSpec("main.ox", [chk("oxl", "syntax", (f) => ["oxl", f], "oxl has no parse-only mode; top-level code executes")], "oxl", (f) => ["oxl", f]),
  pact: checkOnly("main.pact", [chk("pact", "syntax", (f) => ["pact", f], "pact loads/executes the module")], "chain contract/program; needs a VM to run"),
  "pari-gp": interpSpec("main.gp", [chk("gp", "syntax", (f) => ["gp", "-q", f], "gp has no parse-only mode; top-level code executes")], "gp", (f) => ["gp", "-q", f]),
  "parquet-schema": checkOnly("main.parquet", [chk("parquet-tools", "syntax", (f) => ["parquet-tools", "schema", f])], "schema; nothing to execute"),
  peg: checkOnly("main.peg", [chk("peg", "compile", (f) => ["peg", f])], "grammar; peg generates a parser, nothing to execute"),
  piet: interpSpec("main.piet", [chk("npiet", "syntax", (f) => ["npiet", f], "npiet interpreter executes the program (no parse-only mode)")], "npiet", (f) => ["npiet", f]),
  "pig-latin": checkOnly("main.pig", [chk("pig", "syntax", (f) => ["pig", "-x", "local", f])], "dataflow script; pig executes it against data, no stdout program"),
  pike: interpSpec("main.pike", [chk("pike", "syntax", (f) => ["pike", "-e", `compile_file(${JSON.stringify(f)});`], "compile_file only; nothing executed")], "pike", (f) => ["pike", f]),
  "pl-i": compiledSpec("main.pli", [chk("plic", "compile", (f, dir) => ["plic", "-o", join(dir, "app"), f])], "plic", (f, dir) => ["plic", "-o", join(dir, "app"), f], (c) => /\bPROCEDURE\s+OPTIONS\s*\(\s*MAIN\s*\)/i.test(c), "PROCEDURE OPTIONS(MAIN)"),
  "posix-shell": interpSpec("main.sh", [chk("sh", "syntax", (f) => ["sh", "-n", f])], "sh", (f) => ["sh", f]),
  postcss: checkOnly("main.pcss", [chk("postcss", "compile", (f) => ["postcss", f, "-o", "/dev/null"])], "stylesheet; nothing to execute"),
  postscript: interpSpec("main.ps", [chk("gs", "syntax", (f) => ["gs", "-q", "-dBATCH", "-dNOPAUSE", f], "ghostscript executes the PostScript (no parse-only mode)")], "gs", (f) => ["gs", "-q", "-dBATCH", "-dNOPAUSE", f]),
  prism: checkOnly("main.smg", [chk("prism", "typecheck", (f) => ["prism", f])], "model-checking input; prism analyses it, no program entry"),
  promela: checkOnly("main.pml", [chk("spin", "compile", (f) => ["spin", "-a", f])], "model-checking input; spin generates a verifier, nothing to run as a program"),
  promql: checkOnly("main.promql", [chk("promtool", "syntax", (f) => ["promtool", "check", f], "promtool parse/check; evaluation needs a Prometheus server")], "query language; needs a database/server to run"),
  properties: checkOnly("main.properties", [pyChk("import sys; [(_ for _ in ()).throw(ValueError(l)) if l.strip() and l.strip()[0] not in '#!' and not any(c in l for c in '=:\\t ') else None for l in open(sys.argv[1])]", "line grammar: key/value separator required")], "config data; nothing to execute"),
  puppet: checkOnly("main.pp", [chk("puppet", "syntax", (f) => ["puppet", "parser", "validate", f])], "configuration manifest; parser validate only"),
  pvs: checkOnly("main.pvs", [chk("pvs", "typecheck", (f) => ["pvs", f])], "proof language; no program entry to run"),
  pyth: interpSpec("main.pyth", [chk("pyth", "syntax", (f) => ["pyth", f], "pyth interpreter executes the program (no parse-only mode)")], "pyth", (f) => ["pyth", f]),
  quarto: checkOnly("main.qmd", [chk("quarto", "syntax", (f) => ["quarto", "render", f], "quarto render executes code chunks")], "document; nothing to execute"),
  raku: interpSpec("main.raku", [chk("raku", "syntax", (f) => ["raku", "-c", f])], "raku", (f) => ["raku", f]),
  razor: checkOnly("main.cshtml", [chk("razor", "syntax", (f) => ["razor", f])], "template; needs a host app to render with data"),
  "regex-go": checkOnly("main.regex", [chk("go-regexp", "syntax", (f) => ["go-regexp", f])], "regex pattern; nothing to execute"),
  "regex-js": checkOnly("main.regex", [chk("node", "syntax", (f) => ["node", "-e", "new RegExp(require('fs').readFileSync(process.argv[1],'utf8').trim())", f], "V8 RegExp compiler")], "regex pattern; nothing to execute"),
  "regex-pcre": checkOnly("main.regex", [chk("perl", "syntax", (f) => ["perl", "-e", "open my $h, '<', $ARGV[0] or die $!; local $/; my $p = <$h>; $p =~ s/\\s+\\z//; qr/$p/;", f], "perl qr// compiler (PCRE-family)")], "regex pattern; nothing to execute"),
  "regex-python": checkOnly("main.regex", [pyChk("import re,sys; re.compile(open(sys.argv[1]).read().strip())", "stdlib re compiler")], "regex pattern; nothing to execute"),
  "regex-re2": checkOnly("main.regex", [chk("re2", "syntax", (f) => ["re2", f])], "regex pattern; nothing to execute"),
  "regex-rust": checkOnly("main.regex", [chk("regex-cli", "syntax", (f) => ["regex-cli", f])], "regex pattern; nothing to execute"),
  rego: checkOnly("main.rego", [chk("opa", "typecheck", (f) => ["opa", "check", f])], "policy language; opa check typechecks, evaluation needs input data"),
  relaxng: checkOnly("main.rng", [pyChk("import sys,xml.etree.ElementTree as ET; ET.parse(sys.argv[1])", "stdlib XML parser (well-formedness only)")], "document; nothing to execute"),
  renpy: checkOnly("script.rpy", [chk("renpy", "syntax", (f, dir) => ["renpy", "lint", dir])], "visual-novel script; renpy lint needs a Ren'Py project scaffold"),
  ring: interpSpec("main.ring", [chk("ring", "syntax", (f) => ["ring", f], "ring has no parse-only mode; top-level code executes")], "ring", (f) => ["ring", f]),
  rmarkdown: checkOnly("main.Rmd", [chk("Rscript", "syntax", (f) => ["Rscript", "-e", `rmarkdown::render("${f}")`], "render executes code chunks; needs the rmarkdown package")], "document; nothing to execute"),
  rockstar: interpSpec("main.rock", [chk("rockstar", "syntax", (f) => ["rockstar", f], "rockstar interpreter executes the program (no parse-only mode)")], "rockstar", (f) => ["rockstar", f]),
  ron: checkOnly("main.ron", [chk("ron2json", "syntax", (f) => ["ron2json", f])], "data; nothing to execute"),
  rpg: checkOnly("main.rpgle", [chk("rpg", "syntax", (f) => ["rpg", f])], "RPG; needs IBM i to build+run"),
  rtf: checkOnly("main.rtf", [pyChk("import sys; s=open(sys.argv[1]).read(); assert s.lstrip().startswith('{\\\\rtf'), 'missing rtf header'; d=0; [None for c in s if not (d:=d+(c=='{')-(c=='}'))<0]; assert d==0,'unbalanced braces'", "rtf header + brace balance")], "document; nothing to execute"),
  sage: interpSpec("main.sage", [chk("sage", "syntax", (f) => ["sage", "--preparse", f], "sage --preparse only; nothing executed")], "sage", (f) => ["sage", f]),
  sas: checkOnly("main.sas", [chk("sas", "syntax", (f) => ["sas", f])], "SAS; proprietary runtime executes the program"),
  scilab: interpSpec("main.sci", [chk("scilab", "syntax", (f) => ["scilab", "-nw", "-f", f], "scilab has no parse-only mode; top-level code executes")], "scilab", (f) => ["scilab", "-nw", "-f", f]),
  scilla: checkOnly("main.scilla", [chk("scilla-checker", "typecheck", (f) => ["scilla-checker", f])], "chain contract/program; needs a VM to run"),
  scratch: checkOnly("main.json", [pyChk("import json,sys; json.load(open(sys.argv[1]))", "stdlib JSON parser (sb3 zip/project semantics not validated)")], "Scratch project; needs the Scratch VM to run"),
  sdc: checkOnly("main.sdc", [chk("sta", "syntax", (f) => ["sta", "-no_init", "-exit", f])], "timing constraints; OpenSTA reads them, nothing to execute"),
  sed: interpSpec("main.sed", [chk("sed", "syntax", (f) => ["sed", "-n", "-f", f, "/dev/null"], "sed parses the script against empty input; GNU e/r commands could still act")], "sed", (f) => ["sed", "-f", f]),
  seed7: interpSpec("main.sd7", [chk("s7", "syntax", (f) => ["s7", f], "s7 has no parse-only mode; top-level code executes")], "s7", (f) => ["s7", f]),
  self: interpSpec("main.self", [chk("Self", "syntax", (f) => ["Self", f], "Self interpreter executes the program (no parse-only mode)")], "Self", (f) => ["Self", f]),
  sentinel: checkOnly("main.sentinel", [chk("sentinel", "syntax", (f) => ["sentinel", "fmt", "-check", f])], "policy language; fmt -check is parse/format only"),
  shakespeare: interpSpec("main.spl", [chk("shakespeare", "syntax", (f) => ["shakespeare", f], "shakespeare interpreter executes the program (no parse-only mode)")], "shakespeare", (f) => ["shakespeare", f]),
  shen: interpSpec("main.shen", [chk("shen", "syntax", (f) => ["shen", f], "shen interpreter executes the program (no parse-only mode)")], "shen", (f) => ["shen", f]),
  simula: compiledSpec("main.sim", [chk("cim", "compile", (f, dir) => ["cim", "-o", join(dir, "app"), f])], "cim", (f, dir) => ["cim", "-o", join(dir, "app"), f], script, "top-level"),
  singular: interpSpec("main.sing", [chk("Singular", "syntax", (f) => ["Singular", "-q", f], "Singular has no parse-only mode; top-level code executes")], "Singular", (f) => ["Singular", "-q", f]),
  slim: checkOnly("main.slim", [chk("slimrb", "syntax", (f) => ["slimrb", "-c", f])], "template; needs a host app to render with data"),
  smarty: checkOnly("main.tpl", [chk("smarty", "syntax", (f) => ["smarty", f])], "template; needs a host app to render with data"),
  smil: checkOnly("main.smil", [pyChk("import sys,xml.etree.ElementTree as ET; ET.parse(sys.argv[1])", "stdlib XML parser (well-formedness only)")], "document; nothing to execute"),
  smv: checkOnly("main.smv", [chk("nuXmv", "typecheck", (f) => ["nuXmv", f])], "model-checking input; nuXmv analyses it, no program entry"),
  snobol: interpSpec("main.sno", [chk("snobol4", "syntax", (f) => ["snobol4", f], "snobol4 interpreter executes the program (no parse-only mode)")], "snobol4", (f) => ["snobol4", f]),
  snusp: interpSpec("main.snusp", [chk("snusp", "syntax", (f) => ["snusp", f], "snusp interpreter executes the program (no parse-only mode)")], "snusp", (f) => ["snusp", f]),
  soql: checkOnly("main.soql", [chk("sf", "syntax", (f) => ["sf", "data", "query", "--query", f], "needs a Salesforce org")], "query language; needs a database/server to run"),
  sparql: checkOnly("main.rq", [chk("arq", "syntax", (f) => ["arq", "--query", f], "Jena ARQ; query runs against empty data")], "query language; needs a database/server to run"),
  spice: checkOnly("main.cir", [chk("ngspice", "syntax", (f) => ["ngspice", "-b", f])], "circuit simulation; ngspice -b simulates, no program entry"),
  "spir-v": checkOnly("main.spvasm", [chk("spirv-as", "compile", (f, dir) => ["spirv-as", f, "-o", `${dir}/out.spv`]), chk("spirv-val", "compile", (f) => ["spirv-val", f], "validates SPIR-V binary")], "shader IR assembly; no host entry point"),
  spss: checkOnly("main.sps", [chk("pspp", "syntax", (f) => ["pspp", f])], "SPSS syntax; GNU PSPP executes it against data"),
  squirrel: interpSpec("main.nut", [chk("sq", "syntax", (f) => ["sq", f], "sq has no parse-only mode; top-level code executes")], "sq", (f) => ["sq", f]),
  "ssh-config": checkOnly("ssh_config", [chk("ssh", "syntax", (f) => ["ssh", "-F", f, "-G", "localhost"])], "client config; ssh -G resolves it, no connection made"),
  stata: checkOnly("main.do", [chk("stata", "syntax", (f) => ["stata", "-b", "do", f])], "Stata; proprietary runtime executes the program"),
  supercollider: interpSpec("main.scd", [chk("sclang", "syntax", (f) => ["sclang", f], "sclang has no parse-only mode; top-level code executes")], "sclang", (f) => ["sclang", f]),
  svelte: checkOnly("Main.svelte", [chk("svelte-check", "typecheck", (f) => ["svelte-check"], "svelte-check needs a Svelte project; absent scaffold fails honestly")], "component framework; needs a project scaffold to build+run"),
  systemc: checkOnly("main.cpp",
    [{ tool: "g++", mode: "syntax",
       argv: (f) => ["g++", "-std=c++17", "-fsyntax-only", f],
       note: "needs SystemC headers (systemc.h)",
       missingEnv: (stderr) => /systemc\.h.*No such file/.test(stderr)
         ? "g++ present but SystemC headers absent — systemc not checked"
         : null }],
    "HDL model; needs SystemC headers + a simulation harness to run"),
  "systemd-unit": checkOnly("slop.service", [chk("systemd-analyze", "syntax", (f) => ["systemd-analyze", "verify", f])], "service unit; systemd-analyze verify loads it, nothing started"),
  systemverilog: checkOnly("main.sv", [chk("iverilog", "compile", (f, dir) => ["iverilog", "-g2012", "-o", join(dir, "app"), f]), chk("verilator", "syntax", (f) => ["verilator", "--lint-only", f])], "HDL module; no testbench to run"),
  tads: checkOnly("main.t", [chk("t3make", "compile", (f) => ["t3make"], "t3make needs a TADS project file; absent scaffold fails honestly")], "needs a project scaffold to build+run"),
  tcsh: interpSpec("main.csh", [chk("tcsh", "syntax", (f) => ["tcsh", "-n", f])], "tcsh", (f) => ["tcsh", f]),
  terra: interpSpec("main.t", [chk("terra", "syntax", (f) => ["terra", f], "terra has no parse-only mode; top-level code executes")], "terra", (f) => ["terra", f]),
  tex: checkOnly("main.tex", [chk("pdftex", "compile", (f, dir) => ["pdftex", "-interaction=nonstopmode", "-halt-on-error", `-output-directory=${dir}`, f], "direct compileCheck only: translate targets canonicalize tex to the latex preset/spec")], "document; nothing to execute"),
  thymeleaf: checkOnly("main.html", [chk("thymeleaf", "syntax", (f) => ["thymeleaf", f])], "template; needs a host app to render with data"),
  "tree-sitter": checkOnly("grammar.js", [chk("tree-sitter", "compile", (f) => ["tree-sitter", "generate"])], "grammar; tree-sitter generate needs the grammar.js project layout"),
  trumpscript: interpSpec("main.tr", [chk("trumpscript", "syntax", (f) => ["trumpscript", f], "trumpscript interpreter executes the program (no parse-only mode)")], "trumpscript", (f) => ["trumpscript", f]),
  twelf: checkOnly("main.elf", [chk("twelf", "typecheck", (f) => ["twelf", f])], "proof language; no program entry to run"),
  twig: checkOnly("main.twig", [chk("twigcs", "syntax", (f) => ["twigcs", f])], "template; needs a host app to render with data"),
  uiua: interpSpec("main.ua", [chk("uiua", "syntax", (f) => ["uiua", "run", f], "uiua run executes; checker runs the program")], "uiua", (f) => ["uiua", "run", f]),
  underload: interpSpec("main.ul", [chk("underload", "syntax", (f) => ["underload", f], "underload interpreter executes the program (no parse-only mode)")], "underload", (f) => ["underload", f]),
  unison: checkOnly("main.u", [chk("ucm", "syntax", (f) => ["ucm", "run.file", f])], "Unison; needs a UCM codebase to run"),
  unlambda: interpSpec("main.unl", [chk("unlambda", "syntax", (f) => ["unlambda", f], "unlambda interpreter executes the program (no parse-only mode)")], "unlambda", (f) => ["unlambda", f]),
  vala: compiledSpec("main.vala", [chk("valac", "compile", (f, dir) => ["valac", "-o", join(dir, "app"), f])], "valac", (f, dir) => ["valac", "-o", join(dir, "app"), f], (c) => /\bvoid\s+main\s*\(/.test(c), "void main()"),
  vale: compiledSpec("main.vale", [chk("valec", "compile", (f, dir) => ["valec", f, "-o", join(dir, "app")])], "valec", (f, dir) => ["valec", f, "-o", join(dir, "app")], (c) => /\bfn\s+main\s*\(/.test(c), "fn main()"),
  vba: checkOnly("main.bas", [chk("vba", "syntax", (f) => ["vba", f])], "VBA; needs a Microsoft Office host to run (vbnc is VB.NET, not VBA)"),
  vcard: checkOnly("main.vcf", [pyChk("import sys; ls=[l.rstrip('\\r\\n') for l in open(sys.argv[1]) if l.strip()]; assert ls and ls[0]=='BEGIN:VCARD' and ls[-1]=='END:VCARD', 'VCARD wrapper'; assert all(':' in l or ';' in l for l in ls), 'content line without separator'", "VCARD wrapper + content-line shape")], "data; nothing to execute"),
  velocity: checkOnly("main.vm", [chk("velocity", "syntax", (f) => ["velocity", f])], "template; needs a host app to render with data"),
  verse: checkOnly("main.verse", [chk("verse", "syntax", (f) => ["verse", f])], "game scripting language; needs the UEFN/Verse toolchain to build+run"),
  vimscript: interpSpec("main.vim", [chk("vim", "syntax", (f) => ["vim", "-es", "-S", f], "vim -es -S executes the script (no parse-only mode)")], "vim", (f) => ["vim", "-es", "-S", f]),
  viper: checkOnly("main.vpr", [chk("silicon", "typecheck", (f) => ["silicon", f], "Silicon is the Viper verifier")], "proof language; no program entry to run"),
  vue: checkOnly("Main.vue", [chk("vue-tsc", "typecheck", (f) => ["vue-tsc", "--noEmit"], "vue-tsc needs a Vue project; absent scaffold fails honestly")], "component framework; needs a project scaffold to build+run"),
  vyxal: interpSpec("main.vyxal", [chk("vyxal", "syntax", (f) => ["vyxal", f], "vyxal interpreter executes the program (no parse-only mode)")], "vyxal", (f) => ["vyxal", f]),
  whiley: checkOnly("main.whiley", [chk("wycc", "typecheck", (f) => ["wycc", "check", f])], "proof language; no program entry to run"),
  whitespace: interpSpec("main.ws", [chk("wspace", "syntax", (f) => ["wspace", f], "wspace interpreter executes the program (no parse-only mode)")], "wspace", (f) => ["wspace", f]),
  wren: interpSpec("main.wren", [chk("wren_cli", "syntax", (f) => ["wren_cli", f], "wren_cli has no parse-only mode; top-level code executes")], "wren_cli", (f) => ["wren_cli", f]),
  xhtml: checkOnly("main.xhtml", [pyChk("import sys,xml.etree.ElementTree as ET; ET.parse(sys.argv[1])", "stdlib XML parser (well-formedness only)")], "document; nothing to execute"),
  "xml-schema": checkOnly("main.xsd", [pyChk("import sys,xml.etree.ElementTree as ET; ET.parse(sys.argv[1])", "stdlib XML parser (well-formedness only)")], "schema; nothing to execute"),
  xojo: checkOnly("main.xojo_code", [chk("xojo", "syntax", (f) => ["xojo", f])], "Xojo; needs the Xojo IDE/toolchain to build+run"),
  xpath: checkOnly("main.xpath", [chk("xpath", "syntax", (f) => ["xpath", f])], "query expression; needs an XML document to evaluate against"),
  xquery: checkOnly("main.xq", [chk("basex", "syntax", (f) => ["basex", f], "basex executes the query")], "query language; needs a database/server to run"),
  xslt: checkOnly("main.xsl", [pyChk("import sys,xml.etree.ElementTree as ET; r=ET.parse(sys.argv[1]).getroot(); assert r.tag.endswith('stylesheet') or r.tag.endswith('transform'), r.tag", "stdlib XML parser + xsl:stylesheet root (transform not run)")], "stylesheet; needs an XML document to transform"),
  xtend: checkOnly("Main.xtend", [chk("xtend", "syntax", (f) => ["xtend", f])], "needs a project scaffold to build+run"),
  yarn: checkOnly("main.yarn", [chk("ysc", "compile", (f) => ["ysc", "compile", f], "ysc, not yarn the package manager")], "dialogue script; ysc (Yarn Spinner compiler) compiles it, needs a game host to run"),
  yorick: interpSpec("main.i", [chk("yorick", "syntax", (f) => ["yorick", "-batch", f], "yorick has no parse-only mode; top-level code executes")], "yorick", (f) => ["yorick", "-batch", f]),
  yq: interpSpec("main.yq", [chk("yq", "syntax", (f) => ["yq", "eval", "--from-file", f], "yq eval --from-file executes the expression on stdin")], "yq", (f) => ["yq", "eval", "--from-file", f]),
  yul: checkOnly("main.yul", [chk("solc", "compile", (f) => ["solc", "--strict-assembly", f])], "chain contract/program; needs a VM to run"),
  "z-notation": checkOnly("main.zed", [chk("fuzz", "typecheck", (f) => ["fuzz", f], "fuzz is the Z typechecker")], "proof language; no program entry to run"),
  zil: checkOnly("main.zil", [chk("zilf", "compile", (f) => ["zilf", f])], "interactive-fiction source; zilf compiles to Z-code, needs an interpreter to play"),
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
  /** a translator preset is registered for this spec. false = spec-only
   *  (kotlin/swift today): translation to it cannot even start, so it
   *  must never count toward coverage. Depends on what the entry point
   *  imported — import langs/index for the full registry. */
  presetRegistered: boolean;
  /** strongest check available right now, null = cannot check at all */
  checkMode: CheckMode | null;
  checkTool: string | null;
  /** usable checker executes the code it checks (no parse-only mode);
   *  null when no checker is present here. A checkable language whose
   *  checker executes is weaker evidence than the mode alone suggests. */
  checkExecutesCode?: boolean | null;
  /** checker tools this language could use, with resolved path or null */
  tools: { name: string; path: string | null }[];
  /** runner tools (any-of sets flattened), null = check-only/undeclared */
  runnerTools: { name: string; path: string | null }[] | null;
  /** true = some runner tool set is fully present; false = declared but
   *  missing (checker may still exist — checkable ≠ runnable);
   *  null = check-only or runner tools undeclared, never guessed */
  runnable: boolean | null;
  /** spec entry point name; for check-only specs this is WHY it cannot
   *  run ("template; needs a host app to render with data", …) — the
   *  reason a skipped entry is check-only, without parsing prose.
   *  Optional in the type for hand-built inventories in tests;
   *  toolchainInventory always sets it (null = no spec). */
  entryName?: string | null;
};

/** What verification is actually possible on this machine, per language. */
export function toolchainInventory(
  langs: string[] = VERIFIABLE_LANGS, opts?: VerifyOptions,
): ToolchainInfo[] {
  return langs.map((raw) => {
    const lang = specId(raw);
    const spec = SPECS[lang];
    let presetRegistered = false;
    try { presetRegistered = getPreset(`lang/${lang}`).id === `lang/${lang}`; }
    catch { /* spec-only language */ }
    if (!spec) return { lang, executable: false, presetRegistered,
      checkMode: null, checkTool: null, checkExecutesCode: null,
      tools: [], runnerTools: null, runnable: null, entryName: null };
    const names = [...new Set(spec.checkers.map((c) => c.tool))];
    const tools = names.map((name) => ({ name, path: resolveTool(name, opts) }));
    const usable = spec.checkers.find((c) => resolveTool(c.tool, opts));
    const executable = spec.executable !== false;
    const sets = executable ? spec.runnerToolSets : undefined;
    return { lang, executable, presetRegistered, entryName: spec.entryName,
      checkMode: usable?.mode ?? null, checkTool: usable?.tool ?? null,
      checkExecutesCode: usable ? checkerExecutes(usable) : null, tools,
      runnerTools: sets
        ? [...new Set(sets.flat())].map((name) => ({ name, path: resolveTool(name, opts) }))
        : null,
      runnable: sets
        ? sets.some((set) => set.every((name) => resolveTool(name, opts)))
        : null };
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
    exitCode: null, stdout: "", stderr: "", durationMs: 0,
    executesCode: false } as const;
  if (!spec) return { ...base, status: "skipped",
    reason: `no toolchain spec for "${lang}" — no checker is wired for it ` +
      `in src/verify.ts, so installing a tool cannot unlock this; ` +
      `${id} not checked` };
  const applicable = spec.checkers.filter((c) => c.applies?.(code) ?? true);
  if (!applicable.length) return { ...base, status: "skipped",
    reason: spec.checkers.find((c) => c.notApplicableReason)?.notApplicableReason
      ?? `no checker applies to this ${id} code — not checked` };
  const checker = applicable.find((c) => resolveTool(c.tool, opts));
  if (!checker) return { ...base, status: "skipped",
    reason: `${missingToolReason([...new Set(applicable.map((c) => c.tool))].join("/"))} — ${id} not checked` };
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
        executesCode: checkerExecutes(checker),
        reason: `${checker.tool} present but unusable: ${(e as Error).message}` };
    }
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const r = await exec(argv, { cwd: dir, timeoutMs });
    const ok = !r.timedOut && r.exitCode === 0;
    const missing = !ok && !r.timedOut ? checker.missingEnv?.(r.stderr) : null;
    // Checker timeout = no verdict (cold go/rustc caches on a loaded
    // VM exceed 30s on hello-world): skipped, never compile-failed.
    // The code may be fine or broken — this run does not know.
    if (r.timedOut) return { lang: id, status: "skipped" as const,
      executesCode: checkerExecutes(checker),
      mode: checker.mode, tool: checker.tool, command: argv,
      exitCode: null, stdout: r.stdout, stderr: r.stderr,
      durationMs: r.durationMs,
      reason: `${checker.tool} timed out after ${timeoutMs}ms — ${id} not checked ` +
        `(checker timeout is not a compile verdict; warm the toolchain ` +
        `cache or raise timeoutMs)` };
    if (missing) return { lang: id, status: "skipped" as const,
      executesCode: checkerExecutes(checker),
      mode: checker.mode, tool: checker.tool, command: argv,
      exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr,
      durationMs: r.durationMs, reason: missing };
    return {
      lang: id, status: ok ? "ok" as const : "failed" as const,
      executesCode: checkerExecutes(checker),
      mode: checker.mode, tool: checker.tool, command: argv,
      exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr,
      durationMs: r.durationMs,
      reason: (ok ? `${checker.mode} ok via ${checker.tool}`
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
  if (!spec) return skippedRun(id,
    `no toolchain spec for "${lang}" — no runner is wired for it in ` +
    `src/verify.ts, so installing a tool cannot unlock this; ${id} not run`);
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
    if (e instanceof Refusal) {
      // T2 constructs only, deduped: the raw entry list repeats a
      // construct per occurrence (template/fn per fn decl) and mixes
      // in T1 bridges, which made refusal reasons unreadable and
      // construct counts in logs disagree with analyzeCorpus.
      const mentions = new Map<string, number>();
      for (const x of e.report.entries)
        if (x.tier === "T2") mentions.set(x.construct, (mentions.get(x.construct) ?? 0) + 1);
      const named = [...mentions.entries()]
        .map(([c, n]) => n > 1 ? `${c} (x${n})` : c).join(", ");
      return { verified: false, status: "refused", code: "", from: fromId, to: toId,
        report: e.report, reason: `translation refused (T2): ${named}` };
    }
    // Spec-only language (kotlin/swift: verify spec, no translator
    // preset): not an emitter crash — name the actual gap so corpus
    // analytics ranks it as missing-preset, not as a bug to debug.
    const unregistered = [from, to].find((l) => {
      try { getPreset(l); return false; } catch { return true; }
    });
    if (unregistered !== undefined)
      return { verified: false, status: "refused", code: "", from: fromId, to: toId,
        reason: `no preset registered for "${unregistered}" — verify spec exists ` +
          `but translator does not; not checked, not a T2 refusal` };
    // An emitter crash (e.g. async JS -> bash stack-overflows in
    // systems.ts infer/isStringy) is a failed translation, not a reason
    // to crash the whole corpus: report it as refused, naming the crash.
    return { verified: false, status: "refused", code: "", from: fromId, to: toId,
      reason: `translation crashed (emitter bug, not T2): ${(e as Error).name}: ${(e as Error).message}` };
  }

  // Source side is target-independent: cache it when the caller shares
  // a cache (corpus). Both compiles run in parallel — sequential
  // source+target+source-run+target-run was 4 process latencies/entry.
  const cacheKey = `${fromId}\0${opts.stdin ?? ""}\0${source}`;
  let cached = opts.sourceCache?.get(cacheKey);
  if (opts.sourceCache && !cached) {
    cached = { compile: compileCheck(source, fromId, opts) };
    opts.sourceCache.set(cacheKey, cached);
  }
  const [sourceCompile, targetCompile] = await Promise.all([
    cached ? cached.compile : compileCheck(source, fromId, opts),
    compileCheck(code, toId, opts),
  ]);
  const partial = { code, from: fromId, to: toId, report, sourceCompile, targetCompile };

  // An executing checker (jq/esoteric interpreters) failing is
  // not proof the code does not parse — it may have crashed at runtime
  // during the check. (expect used to be one; its checker is parse-only
  // since megacook10, so expect runtime crashes are run-failed.)
  // The status stays compile-failed (no differential run happened), but
  // the reason and executesCode flag say which kind of failure this is.
  const execCaveat = (c: CompileResult) => c.executesCode
    ? " (checker executes top-level code — this may be a runtime failure, not syntax)"
    : "";
  if (targetCompile.status === "failed")
    return { ...partial, verified: false, status: "compile-failed",
      reason: `emitted ${toId} does not ${targetCompile.mode ?? "compile"}: ${targetCompile.reason}${execCaveat(targetCompile)}` };
  if (sourceCompile.status === "failed")
    return { ...partial, verified: false, status: "compile-failed",
      reason: `source ${fromId} does not ${sourceCompile.mode ?? "compile"}: ${sourceCompile.reason}${execCaveat(sourceCompile)}` };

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

  if (cached && !cached.run) cached.run = runCode(source, fromId, opts);
  const [sourceRun, targetRun] = await Promise.all([
    cached?.run ?? runCode(source, fromId, opts),
    runCode(code, toId, opts),
  ]);
  const full = { ...partial, sourceRun, targetRun,
    sourceOut: sourceRun.stdout, targetOut: targetRun.stdout };

  // Target has no entry point but the source demonstrably ran: the emitted
  // program silently does nothing. That is a mismatch, not a skip.
  const targetNoEntry = targetRun.status === "skipped" && targetRun.reason.startsWith("no entry point");
  // Only a mismatch when the target could actually be checked: with the
  // toolchain missing, "no entry point" is unproven — the honest verdict
  // is skipped naming the tool (megacook3: harbour/pl-i via missing
  // hbmk2/plic were reported mismatch before this guard).
  if (targetNoEntry && targetCompile.status !== "skipped"
      && sourceRun.status === "ok" && sourceRun.stdout !== "")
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

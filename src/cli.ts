#!/usr/bin/env bun
// slop CLI — translate languages/frameworks via presets + IR.
//
//   bun src/cli.ts translate --from ts --to python file.ts [--allow-lossy] [--report]
//   bun src/cli.ts translate --to python file.ts        # --from inferred from extension
//   bun src/cli.ts translate --from ts --to python -    # read stdin
//   bun src/cli.ts translate --to rust ./myproject --out ./myproject-rs
//   bun src/cli.ts translate --to go app.zip --out app-go.zip
//   bun src/cli.ts translate --to python owner/repo --out ./repo-py [--ref main]
//   bun src/cli.ts framework --from express --to fastify file.ts [--allow-lossy] [--report]
//   bun src/cli.ts list [--all]                         # languages + frameworks + pairs; --all adds full taxonomy
//   bun src/cli.ts verify --from python --to rust file.py [--compile-only] [--input text] [--json]
//   bun src/cli.ts corpus [--to rust,go] [--compile-only] [--fail-on-skip] [--json]
//
// Contract: translated code -> stdout. Loss report JSON -> stderr, only with
// --report, except on refusal where the report always goes to stderr.
// Exit codes: 0 ok (T0/T1, or T2 with --allow-lossy) · 1 usage/IO/unknown
// language or framework · 2 refused (T2, no --allow-lossy).
// verify: 0 verified/compile-ok · 2 refused · 3 mismatch/compile- or
// run-failed · 4 skipped (toolchain missing — named, never a pass).
// corpus: 0 no failures (skips printed) · 3 failures, or skips with
// --fail-on-skip.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import {
  Refusal,
  getPreset,
  listFrameworks,
  listPresets,
  formatCorpusReport,
  runCorpus,
  translate,
  translateFramework,
  verifyTranslation,
  walkDirectory,
  translateTree,
  writeTree,
  matchGlob,
  DEFAULT_IGNORED_DIRS,
  readZip,
  writeZip,
  isZip,
  fetchGitHubRepo,
  parseGitHubRepo,
  stripRepoRoot,
  type LossReport,
  type TreeFile,
} from "./index";
import {
  assertImplemented, extensionConflicts, isImplemented, listTaxonomy,
  lookupTaxonomy, taxonomyStats,
} from "./taxonomy";

const USAGE = `slop — translate any language/framework/lib to any other via presets + IR
T0 exact · T1 bridged (reported) · T2 refused (never silent)

Usage:
  bun src/cli.ts translate --from <lang> --to <lang> <file|-> [--allow-lossy] [--report]
  bun src/cli.ts translate --to <lang> <dir|app.zip|owner/repo|github-url> [--out <dir|out.zip>]
  bun src/cli.ts framework --from <fw>   --to <fw>   <file|-> [--allow-lossy] [--report]
  bun src/cli.ts verify    --from <lang> --to <lang> <file|-> [--compile-only] [--input <text>] [--json]
  bun src/cli.ts corpus    [--to <lang,lang,...>] [--compile-only] [--fail-on-skip] [--json]
  bun src/cli.ts list [--all]
  bun src/cli.ts --help

Options:
  --from <name>   source language/framework (name, id, or extension).
                  translate only: inferred from the file extension if omitted
                  (required when reading stdin with "-").
  --to <name>     target language/framework (required).
  --allow-lossy   emit T2 constructs anyway; still reported, exit 0.
  --report        write the loss report (JSON, schema slop.loss/1) to stderr.
                  On refusal the report is written to stderr regardless.
  --compile-only  verify/corpus: compile-check emitted code, do not run it.
  --input <text>  verify: stdin fed to both source and translation.
  --fail-on-skip  corpus: skipped entries (missing toolchain) also fail.
  --json          verify/corpus: machine-readable result on stdout.
<<<<<<< HEAD
  --out <path>    project input: output dir, or .zip file. Default <name>-<to>.
                  single file: write code there instead of stdout.
  --ref <ref>     GitHub repo branch/tag (default: repo default branch).
  --include <glob> project: only matching paths translate (repeatable).
  --exclude <glob> project: matching paths ignored (repeatable).
  --no-copy       project: drop untranslated files instead of copying them.
=======
  --all           list: also print the full taxonomy (every known language/
                  markup/data/query/config/hardware/proof/esoteric format,
                  implemented|spec|registered; registered refuse, never fake).
>>>>>>> origin/agent/slop-all-taxonomy

Exit codes: 0 ok · 1 usage/IO/unknown name · 2 refused (T2 without --allow-lossy)
verify: 0 verified/compile-ok · 3 mismatch/compile-/run-failed · 4 skipped
corpus: 0 no failures · 3 failures (or skips with --fail-on-skip)
Code goes to stdout; reports and errors go to stderr, so stdout stays pipeable.
`;

type Args = {
  command: string;
  from?: string;
  to?: string;
  file?: string;
  allowLossy: boolean;
  report: boolean;
  compileOnly: boolean;
  failOnSkip: boolean;
  json: boolean;
  all: boolean;
  input?: string;
  out?: string;
  ref?: string;
  include: string[];
  exclude: string[];
  noCopy: boolean;
};

class UsageError extends Error {}

function parseArgs(argv: string[]): Args {
  const args: Args = { command: "", allowLossy: false, report: false,
<<<<<<< HEAD
    compileOnly: false, failOnSkip: false, json: false, include: [], exclude: [], noCopy: false };
=======
    compileOnly: false, failOnSkip: false, json: false, all: false };
>>>>>>> origin/agent/slop-all-taxonomy
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const eq = a.indexOf("=");
    const flag = a.startsWith("--") && eq > 2 ? a.slice(0, eq) : a;
    const inline = a.startsWith("--") && eq > 2 ? a.slice(eq + 1) : undefined;
    const value = (name: string): string => {
      if (inline !== undefined && inline !== "") return inline;
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`${name} needs a value`);
      return v;
    };
    switch (flag) {
      case "--from": args.from = value("--from"); break;
      case "--to": args.to = value("--to"); break;
      case "--allow-lossy": args.allowLossy = true; break;
      case "--report": args.report = true; break;
      case "--compile-only": args.compileOnly = true; break;
      case "--fail-on-skip": args.failOnSkip = true; break;
      case "--json": args.json = true; break;
      case "--all": args.all = true; break;
      case "--input": args.input = value("--input"); break;
      case "--out": args.out = value("--out"); break;
      case "--ref": args.ref = value("--ref"); break;
      case "--include": args.include.push(value("--include")); break;
      case "--exclude": args.exclude.push(value("--exclude")); break;
      case "--no-copy": args.noCopy = true; break;
      case "--help": case "-h": positional.push("--help"); break;
      default:
        if (a.startsWith("-") && a !== "-") throw new UsageError(`unknown option "${a}"`);
        positional.push(a);
    }
  }
  args.command = positional[0] ?? "";
  args.file = positional[1];
  if (positional.length > 2)
    throw new UsageError(`unexpected extra argument "${positional[2]}" (one input file only)`);
  return args;
}

async function readInput(file: string): Promise<string> {
  if (file === "-") return await Bun.stdin.text();
  const f = Bun.file(file);
  if (!(await f.exists())) throw new UsageError(`no such file: ${file}`);
  return await f.text();
}

/** Infer the source language from a file extension, e.g. "add.ts" -> TypeScript preset. */
function inferFrom(file: string): string {
  const ext = file.split(".").pop() ?? "";
  if (!ext || ext === file)
    throw new UsageError(`cannot infer --from from "${file}" (no extension); pass --from <lang>`);
  return getPreset(ext).id; // throws with the known-languages list if unregistered
}

function printReport(report: LossReport): void {
  console.error(JSON.stringify(report, null, 2));
}

function list(all = false): void {
  const presets = listPresets();
  const frameworks = listFrameworks();
  const base = frameworks.filter((f) => !f.id.includes("->"));
  const pairs = frameworks.filter((f) => f.id.includes("->"));

  console.log("Languages (any -> any via IR):");
  for (const p of presets)
    console.log(`  ${p.name.padEnd(12)} ${p.id.padEnd(18)} .${p.extensions.join(" .")}`);

  console.log("\nFrameworks/libs (name -> host language):");
  for (const f of base) console.log(`  ${f.name.padEnd(12)} ${f.id.padEnd(18)} ${f.lang}`);

  console.log("\nFramework pair presets (import/alias/call mappings):");
  for (const f of pairs) console.log(`  ${f.name.padEnd(24)} ${f.id}`);
  console.log("\nNo pair preset? Still translates the host language, API kept verbatim, reported T1.");
  console.log("Pair whose host language has no preset yet fails as unknown language (see docs/TRANSLATOR.md).");
  if (!all) return;
  const stats = taxonomyStats();
  console.log(`\nTaxonomy: ${stats.total} known formats ` +
    `(${stats.implemented} implemented, ${stats.spec} spec, ${stats.registered} registered).`);
  console.log("Registered = known by name, no preset yet: translation refuses T2 naming what is needed (docs/TAXONOMY.md).");
  let category = "";
  for (const e of listTaxonomy()) {
    if (e.category !== category) { category = e.category; console.log(`\n  [${category}]`); }
    const exts = e.extensions.length ? "." + e.extensions.join(" .") : "-";
    console.log(`  ${e.status.padEnd(11)} ${e.name.padEnd(30)} ${e.id.padEnd(22)} ${exts}`);
  }
  const conflicts = extensionConflicts();
  console.log(`\nExtension conflicts (${conflicts.length} shared extensions, reported not resolved):`);
  for (const c of conflicts) console.log(`  .${c.extension.padEnd(12)} ${c.ids.join(", ")}`);
}

/** Folder / .zip / public GitHub repo input for `translate` (not framework/verify). */
function isGitHubInput(file: string): boolean {
  if (/^(https:\/\/github\.com\/|git@github\.com:|https:\/\/codeload\.github\.com\/)/.test(file)) return true;
  // owner/repo shorthand only when no such local path exists
  return !existsSync(file) && /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(file);
}

function isProjectInput(file: string): boolean {
  if (file === "-") return false;
  if (isGitHubInput(file)) return true;
  if (!existsSync(file)) return false;
  return statSync(file).isDirectory() || isZip(file);
}

/** Apply default ignores + root .gitignore/.slopignore + --exclude to zip/repo entries. */
function filterEntries(files: TreeFile[], exclude: string[]): { files: TreeFile[]; ignored: string[] } {
  const patterns = [...exclude];
  for (const name of [".gitignore", ".slopignore"]) {
    const f = files.find((x) => x.path === name);
    if (f) for (const line of new TextDecoder().decode(
      typeof f.content === "string" ? new TextEncoder().encode(f.content) : f.content).split("\n")) {
      const t = line.trim();
      if (t && !t.startsWith("#") && !t.startsWith("!")) patterns.push(t);
    }
  }
  const kept: TreeFile[] = [], ignored: string[] = [];
  for (const f of files) {
    const segs = f.path.split("/");
    if (segs.some((seg) => DEFAULT_IGNORED_DIRS.includes(seg)) ||
        patterns.some((pat) => matchGlob(pat, f.path))) ignored.push(f.path);
    else kept.push(f);
  }
  return { files: kept, ignored };
}

async function runProject(args: Args): Promise<number> {
  const input = args.file!;
  let files: TreeFile[] = [], ignored: string[] = [], base = "project";
  if (isGitHubInput(input)) {
    const parsed = parseGitHubRepo(input);
    const repo = await fetchGitHubRepo(parsed, { ref: args.ref });
    base = repo.repo;
    const entries = stripRepoRoot(readZip(repo.zip), parsed.subdir)
      .filter((e) => !e.path.endsWith("/"));
    ({ files, ignored } = filterEntries(entries, args.exclude));
    console.error(`slop: github ${repo.owner}/${repo.repo}@${repo.ref}: ${files.length} files`);
  } else if (statSync(input).isDirectory()) {
    base = basename(input.replace(/\/+$/, "")) || "project";
    const walked = walkDirectory(input, { include: args.include, exclude: args.exclude });
    files = walked.files; ignored = walked.ignored;
    for (const e of walked.errors) console.error(`slop: walk ${e.path}: ${e.reason}`);
  } else { // .zip file
    base = basename(input).replace(/\.zip$/i, "");
    const entries = readZip(new Uint8Array(readFileSync(input)))
      .filter((e) => !e.path.endsWith("/"));
    ({ files, ignored } = filterEntries(entries, args.exclude));
  }
  const { files: outFiles, report } = translateTree(files, {
    to: args.to!, from: args.from, allowLossy: args.allowLossy,
    include: args.include, exclude: args.exclude, copyUntranslated: !args.noCopy,
  });
  const out = args.out ?? `${base}-${args.to}`;
  if (/\.zip$/i.test(out)) {
    mkdirSync(dirname(out) || ".", { recursive: true });
    writeFileSync(out, writeZip(outFiles.map((f) => ({
      path: f.path,
      content: typeof f.content === "string" ? new TextEncoder().encode(f.content) : f.content,
    }))));
  } else {
    writeTree(out, outFiles);
  }
  const c = report.counts;
  console.error(`slop: ${c.translated} translated, ${c.copied} copied, ${c.refused} refused, ` +
    `${c.skipped} skipped, ${ignored.length} ignored -> ${out}`);
  if (args.report || c.refused > 0)
    console.error(JSON.stringify({ ...report, ignored }, null, 2));
  return c.refused > 0 ? 2 : 0;
}

async function run(argv: string[]): Promise<number> {
  const args = parseArgs(argv);

  if (args.command === "" || args.command === "--help" || args.command === "help") {
    console.log(USAGE);
    return args.command === "" && argv.length > 0 ? 1 : 0;
  }
  if (args.command === "list") {
    list(args.all);
    return 0;
  }
  if (args.command === "corpus") {
    if (args.file) throw new UsageError("corpus takes no input file");
    const report = await runCorpus(undefined, {
      targets: args.to?.split(",").map((t) => t.trim()).filter(Boolean),
      mode: args.compileOnly ? "compile" : "differential",
      allowLossy: args.allowLossy,
    });
    console.log(args.json ? JSON.stringify(report, null, 2) : formatCorpusReport(report));
    const s = report.summary;
    const failures = s.mismatch + s["compile-failed"] + s["run-failed"] + s.refused;
    return failures > 0 || (args.failOnSkip && s.skipped > 0) ? 3 : 0;
  }
  if (args.command !== "translate" && args.command !== "framework" && args.command !== "verify")
    throw new UsageError(`unknown command "${args.command}" (expected translate | framework | verify | corpus | list)`);
  if (!args.to) throw new UsageError(`--to is required for ${args.command}`);
  if (!args.file)
    throw new UsageError(`${args.command} needs an input file (or "-" for stdin)`);

<<<<<<< HEAD
  if (args.command === "translate" && isProjectInput(args.file))
    return runProject(args);

=======
  // Registered-but-unimplemented taxonomy entries refuse honestly (T2,
  // naming what a preset needs) instead of "unknown language".
  for (const named of args.command === "framework" ? [] : [args.from, args.to]) {
    if (!named) continue;
    const entry = lookupTaxonomy(named);
    if (entry && !isImplemented(entry)) assertImplemented(named);
  }
>>>>>>> origin/agent/slop-all-taxonomy
  let from = args.from;
  if (!from) {
    if (args.command === "framework")
      throw new UsageError("--from is required for framework (cannot infer a framework from an extension)");
    if (args.file === "-")
      throw new UsageError("--from is required when reading from stdin (\"-\")");
    from = inferFrom(args.file);
  }

  const source = await readInput(args.file);
  if (args.command === "verify") {
    const r = await verifyTranslation(source, from, args.to, {
      allowLossy: args.allowLossy,
      mode: args.compileOnly ? "compile" : "differential",
      stdin: args.input,
    });
    if (args.json) console.log(JSON.stringify(r, null, 2));
    else {
      console.log(`${r.status}  ${r.from} -> ${r.to}  ${r.reason}`);
      for (const c of [r.sourceCompile, r.targetCompile])
        if (c) console.log(`  compile ${c.lang}: ${c.status}${c.mode ? ` (${c.mode} via ${c.tool})` : ""} — ${c.reason}`);
      if (r.status === "mismatch" || r.status === "run-failed") {
        console.log(`  source stdout: ${JSON.stringify(r.sourceOut ?? "")}`);
        console.log(`  target stdout: ${JSON.stringify(r.targetOut ?? "")}`);
      }
      const failed = [r.sourceCompile, r.targetCompile].find((c) => c?.status === "failed");
      if (failed?.stderr) console.error(failed.stderr.trimEnd());
    }
    if (r.status === "verified" || r.status === "compile-ok") return 0;
    if (r.status === "refused") return 2;
    if (r.status === "skipped") return 4;
    return 3;
  }
  const opts = { allowLossy: args.allowLossy };
  const result = args.command === "translate"
    ? translate(source, from, args.to, opts)
    : translateFramework(source, from, args.to, opts);

  const code = result.code.endsWith("\n") ? result.code : result.code + "\n";
  if (args.out) { mkdirSync(dirname(args.out) || ".", { recursive: true }); writeFileSync(args.out, code); }
  else process.stdout.write(code);
  if (args.report) printReport(result.report);
  return 0;
}

try {
  process.exitCode = await run(process.argv.slice(2));
} catch (e) {
  if (e instanceof Refusal) {
    // Refusal: no code on stdout, full report JSON on stderr, exit 2.
    printReport(e.report);
    process.exitCode = 2;
  } else if (e instanceof UsageError) {
    console.error(`slop: ${e.message}\n\n${USAGE}`);
    process.exitCode = 1;
  } else {
    // Unknown language/framework, unreadable input, ... — message already
    // names the known alternatives where applicable.
    console.error(`slop: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}

#!/usr/bin/env bun
// slop CLI — translate languages/frameworks via presets + IR.
//
//   bun packages/kernel/src/cli.ts translate --from ts --to python file.ts [--allow-lossy] [--report]
//   bun packages/kernel/src/cli.ts translate --to python file.ts        # --from inferred from extension
//   bun packages/kernel/src/cli.ts translate --from ts --to python -    # read stdin
//   bun packages/kernel/src/cli.ts translate --to rust ./myproject --out ./myproject-rs
//   bun packages/kernel/src/cli.ts translate --to go app.zip --out app-go.zip
//   bun packages/kernel/src/cli.ts translate --to python owner/repo --out ./repo-py [--ref main]
//   bun packages/kernel/src/cli.ts framework --from express --to fastify file.ts [--allow-lossy] [--report]
//   bun packages/kernel/src/cli.ts list [--all]                         # languages + frameworks + pairs; --all adds full taxonomy
//   bun packages/kernel/src/cli.ts verify --from python --to rust file.py [--compile-only] [--input text] [--json]
//   bun packages/kernel/src/cli.ts corpus [--to rust,go] [--compile-only] [--fail-on-skip] [--json]
//   bun packages/kernel/src/cli.ts presets [ref] [--json]               # preset-registry packages
//   bun packages/kernel/src/cli.ts lsp-bootstrap harvest.json [--out draft.json] [--json]
//   bun packages/kernel/src/cli.ts add-language <name> [--lsp "cmd args"] [--ext ts] [--src fixture] [--out definition.json] [--json]
//   bun packages/kernel/src/cli.ts lsp-server    # generated LSP server for slop IR (stdio)
//   bun packages/kernel/src/cli.ts stitch app.json [--out dir] [--allow-lossy] [--manifest] [--json]
//   bun packages/kernel/src/cli.ts stitch run app.json --out dir [--call ml.predict='[[1,2]]'] [--json]
//   bun packages/kernel/src/cli.ts stitch deploy app.json --out dir [--timeout-ms n] [--json]
//   bun packages/kernel/src/cli.ts stitch --capabilities [--json]
//   bun packages/kernel/src/cli.ts loss report.json [more.json...] [--compose] [--explain]
//                  [--budget-max-tier T1] [--budget-max-entries N] [--json]
//   bun packages/kernel/src/cli.ts verify-tiers --from python --to rust file.py [--up-to V2] [--json]
//   bun packages/kernel/src/cli.ts eject <dir> --out <dir> [--name n] [--kind app|library] [--force]
//   bun packages/kernel/src/cli.ts eject --check <dir> [--json]
//   bun packages/kernel/src/cli.ts params manifest.json [--src <dir>] [--json]
//   bun packages/kernel/src/cli.ts schema-hash value.json [--version 1.0.0] [--expect-hash <hex>]
//   bun packages/kernel/src/cli.ts incremental --to rust <dir> --out <dir> [--cache cache.json]
//   bun packages/kernel/src/cli.ts file --to python [--from ts] file.ts [--out file.py] [--json]
//   bun packages/kernel/src/cli.ts tsx-rune Component.tsx [--out component.rs] [--ir] [--report]
//   bun packages/kernel/src/cli.ts convert <app-path> --out <dir> [--dry-run] [--force] [--json]
//
// Contract: translated code -> stdout. Loss report JSON -> stderr, only with
// --report, except on refusal where the report always goes to stderr.
// Exit codes: 0 ok (T0/T1, or T2 with --allow-lossy) · 1 usage/IO/unknown
// language or framework · 2 refused (T2, no --allow-lossy).
// verify: 0 verified/compile-ok · 2 refused · 3 mismatch/compile- or
// run-failed · 4 skipped (toolchain missing — named, never a pass).
// corpus: 0 no failures (skips printed) · 3 failures, or skips with
// --fail-on-skip.
// verify-tiers: 0 passed-requested · 2 refused · 3 failed · 4 incomplete.
// loss/params/schema-hash --expect-hash/eject --check: 0 clean ·
// 2 refused/budget-exceeded/invalid/dead/mismatch/not-standalone.
// stitch run/deploy: 0 ran/served · 2 refused plan/seam · 3 runner
// failure (health/call/host — named stitch-runner/* code on stderr).
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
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
  PresetRegistry, packageFromLanguagePreset, presetHash, presetPin,
  bootstrapFromLsp, parseLspHarvestJson, addLanguageViaLsp,
  spawnLspServer, serveIrLsp, builtinDefinitions, definitionLspTransport,
  capabilityMatrix, manifestJson, tryPlanStitch,
  runStitch as runStitchApp, startStitch, writeStitchDeployment, StitchRunError,
  checkBudget, composeChain, explainReport, mergeReports,
  runVerifyTiers,
  checkEject, ejectToDirectory,
  detectDeadParams, extractConsumedParams, validateParamManifest,
  schemaFingerprint,
  TranslationCache, executeIncremental,
  translateFile,
  transpileTsx,
  type LossBudget, type LossReport, type ParamManifest, type StitchApp, type StitchCall,
  type Tier, type VerifyTier,
  type TreeFile,
} from "./index";
import {
  assertImplemented, extensionConflicts, isImplemented, listTaxonomy,
  lookupTaxonomy, taxonomyStats,
} from "./taxonomy";

const USAGE = `slop — translate any language/framework/lib to any other via presets + IR
T0 exact · T1 bridged (reported) · T2 refused (never silent)

Usage:
  bun packages/kernel/src/cli.ts translate --from <lang> --to <lang> <file|-> [--allow-lossy] [--report]
  bun packages/kernel/src/cli.ts translate --to <lang> <dir|app.zip|owner/repo|github-url> [--out <dir|out.zip>]
  bun packages/kernel/src/cli.ts framework --from <fw>   --to <fw>   <file|-> [--allow-lossy] [--report]
  bun packages/kernel/src/cli.ts verify    --from <lang> --to <lang> <file|-> [--compile-only] [--input <text>] [--json]
  bun packages/kernel/src/cli.ts corpus    [--to <lang,lang,...>] [--compile-only] [--fail-on-skip] [--json]
  bun packages/kernel/src/cli.ts list [--all]
  bun packages/kernel/src/cli.ts presets [ref] [--json]
  bun packages/kernel/src/cli.ts lsp-bootstrap <harvest.json|-> [--out <draft.json>] [--json]
  bun packages/kernel/src/cli.ts add-language <name> [--lsp "cmd args"] [--ext <ext>]
                      [--src <fixture-file>] [--out <definition.json>] [--json]
  bun packages/kernel/src/cli.ts lsp-server
  bun packages/kernel/src/cli.ts stitch <app.json|-> [--out <dir>] [--allow-lossy] [--manifest] [--json]
  bun packages/kernel/src/cli.ts stitch run <app.json|-> --out <dir>
                      [--call <module>.<fn>[=<json-args>]]... [--args <json-args>]
                      [--timeout-ms <n>] [--force] [--allow-lossy] [--json]
  bun packages/kernel/src/cli.ts stitch deploy <app.json|-> --out <dir>
                      [--timeout-ms <n>] [--force] [--allow-lossy] [--json]
  bun packages/kernel/src/cli.ts stitch --capabilities [--json]
  bun packages/kernel/src/cli.ts loss <report.json|-> [more.json...] [--compose] [--explain]
                      [--budget-max-tier <T0|T1|T2>] [--budget-max-entries <n>] [--json]
  bun packages/kernel/src/cli.ts verify-tiers --from <lang> --to <lang> <file|-> [--up-to <V0..V4>]
                      [--input <text>] [--allow-lossy] [--json]
  bun packages/kernel/src/cli.ts eject <dir> --out <dir> [--name <n>] [--kind app|library]
                      [--runtime bun|node] [--force] [--json]
  bun packages/kernel/src/cli.ts eject --check <dir> [--json]
  bun packages/kernel/src/cli.ts params <manifest.json|-> [--src <dir>] [--json]
  bun packages/kernel/src/cli.ts schema-hash <value.json|-> [--version <x.y.z>] [--expect-hash <hex>]
  bun packages/kernel/src/cli.ts incremental --to <lang> <dir> --out <dir>
                      [--cache <cache.json>] [--mode interpret-dev|compile-release]
                      [--allow-lossy] [--json]
  bun packages/kernel/src/cli.ts file --to <lang> [--from <lang>] <file> [--out <path>]
                      [--allow-lossy] [--report] [--json]
  bun packages/kernel/src/cli.ts tsx-rune <file.tsx|-> [--out <file.rs>] [--ir]
                      [--allow-lossy] [--report]
  bun packages/kernel/src/cli.ts convert <app-path> --out <dir> [--force] [--json]
  bun packages/kernel/src/cli.ts convert <app-path> --dry-run
  bun packages/kernel/src/cli.ts --help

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
  --out <path>    project input: output dir, or .zip file. Default <name>-<to>.
                  single file: write code there instead of stdout.
  --ref <ref>     GitHub repo branch/tag (default: repo default branch).
  --include <glob> project: only matching paths translate (repeatable).
  --exclude <glob> project: matching paths ignored (repeatable).
  --no-copy       project: drop untranslated files instead of copying them.
  --json          (all commands) machine-readable result on stdout.
  --capabilities  stitch: print the seam/language capability matrix.
  --manifest      stitch: print only the stitch manifest JSON.
  --call          stitch run: call <module>.<fn> through the generated
                  client glue (repeatable; args as =<json> or one --args).
  --args <json>   stitch run: JSON args for a single --call.
  --timeout-ms    stitch run: host/call timeout. stitch deploy: serve
                  that long instead of until SIGINT/SIGTERM.
  --compose       loss: compose reports as a chain (endpoints must match)
                  instead of merging them.
  --explain       loss: human-readable explanation instead of JSON.
  --budget-max-tier / --budget-max-entries
                  loss: fail (exit 2) when the merged report exceeds it.
  --up-to <V0..V4> verify-tiers: highest tier to attempt (default V4;
                  V4 is an honest stub, so verdict is then incomplete).
  --name/--kind/--runtime/--force
                  eject: package name, app|library, bun|node, write into a
                  non-empty --out dir. --check verifies a tree stands alone.
  --src <dir>     params: scan this tree for consumed parameters; without
                  it every declared param is reported dead (named, not hidden).
  --version <x.y.z> schema-hash: declared schema version to fingerprint with.
  --expect-hash <hex> schema-hash: exit 2 unless semantic hash matches.
  --cache <path>  incremental: load/save the translation cache (slop.cache/1).
  --mode <m>      incremental: interpret-dev (default) | compile-release.
  --all           list: also print the full taxonomy (every known language/
                  markup/data/query/config/hardware/proof/esoteric format,
                  implemented|spec|registered; registered refuse, never fake).

Exit codes: 0 ok · 1 usage/IO/unknown name · 2 refused (T2 without --allow-lossy)
verify: 0 verified/compile-ok · 3 mismatch/compile-/run-failed · 4 skipped
corpus: 0 no failures · 3 failures (or skips with --fail-on-skip)
verify-tiers: 0 passed-requested · 2 refused · 3 failed · 4 incomplete
loss/params/schema-hash/eject --check: 0 clean · 2 refused/invalid/dead/mismatch
convert: 0 clean · 2 converted with named losses · 1 failed (dry-run scan: 0)
stitch run/deploy: 0 ran/served · 2 refused · 3 runner failure (named code)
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
  /** extra positionals (loss: additional report files) */
  rest: string[];
  capabilities: boolean;
  manifest: boolean;
  compose: boolean;
  explain: boolean;
  check: boolean;
  force: boolean;
  budgetMaxTier?: string;
  budgetMaxEntries?: string;
  upTo?: string;
  name?: string;
  kind?: string;
  runtime?: string;
  src?: string;
  version?: string;
  expectHash?: string;
  cache?: string;
  mode?: string;
  ir: boolean;
  dryRun: boolean;
  lsp?: string;
  ext?: string;
  call: string[];
  callArgs?: string;
  timeoutMs?: string;
};

class UsageError extends Error {}

function parseArgs(argv: string[]): Args {
  const args: Args = { command: "", allowLossy: false, report: false,
    compileOnly: false, failOnSkip: false, json: false, all: false, include: [], exclude: [], noCopy: false,
    rest: [], capabilities: false, manifest: false, compose: false, explain: false,
    check: false, force: false, ir: false, dryRun: false, call: [] };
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
      case "--capabilities": args.capabilities = true; break;
      case "--manifest": args.manifest = true; break;
      case "--compose": args.compose = true; break;
      case "--explain": args.explain = true; break;
      case "--check": args.check = true; break;
      case "--force": args.force = true; break;
      case "--budget-max-tier": args.budgetMaxTier = value("--budget-max-tier"); break;
      case "--budget-max-entries": args.budgetMaxEntries = value("--budget-max-entries"); break;
      case "--up-to": args.upTo = value("--up-to"); break;
      case "--name": args.name = value("--name"); break;
      case "--kind": args.kind = value("--kind"); break;
      case "--runtime": args.runtime = value("--runtime"); break;
      case "--src": args.src = value("--src"); break;
      case "--version": args.version = value("--version"); break;
      case "--expect-hash": args.expectHash = value("--expect-hash"); break;
      case "--cache": args.cache = value("--cache"); break;
      case "--mode": args.mode = value("--mode"); break;
      case "--ir": args.ir = true; break;
      case "--lsp": args.lsp = value("--lsp"); break;
      case "--ext": args.ext = value("--ext"); break;
      case "--dry-run": case "--scan": args.dryRun = true; break;
      case "--call": args.call.push(value("--call")); break;
      case "--args": args.callArgs = value("--args"); break;
      case "--timeout-ms": args.timeoutMs = value("--timeout-ms"); break;
      case "--help": case "-h": positional.push("--help"); break;
      default:
        if (a.startsWith("-") && a !== "-") throw new UsageError(`unknown option "${a}"`);
        positional.push(a);
    }
  }
  args.command = positional[0] ?? "";
  args.file = positional[1];
  args.rest = positional.slice(2);
  if (args.rest.length && args.command !== "loss" && args.command !== "stitch")
    throw new UsageError(`unexpected extra argument "${args.rest[0]}" (one input file only)`);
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
  console.log("Pair whose host language has no preset yet fails as unknown language (see .agents/PRD.md §6).");
  if (!all) return;
  const stats = taxonomyStats();
  console.log(`\nTaxonomy: ${stats.total} known formats ` +
    `(${stats.implemented} implemented, ${stats.spec} spec, ${stats.registered} registered).`);
  console.log("Registered = known by name, no preset yet: translation refuses T2 naming what is needed (.agents/PRD.md appendix A).");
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


// ------------------------------------------------- megacook module commands
// preset-registry / lsp-bootstrap / stitch / loss-algebra / verify-tiers /
// eject / params / schema-hash / incremental / file-api, wired as
// subcommands. JSON inputs are files or "-" (stdin); results go to stdout
// (--json where a human form exists), diagnostics to stderr.

async function readJsonInput(file: string): Promise<unknown> {
  const text = await readInput(file);
  try { return JSON.parse(text); }
  catch (e) { throw new UsageError(`${file}: invalid JSON: ${(e as Error).message}`); }
}

function needFile(args: Args, what: string): string {
  if (!args.file) throw new UsageError(`${args.command} needs ${what}`);
  return args.file;
}

/** Registry seeded with every built-in language preset as a package. */
function seededRegistry(): PresetRegistry {
  const registry = new PresetRegistry();
  for (const preset of listPresets())
    registry.register(packageFromLanguagePreset(preset, { version: "0.1.0" }),
      { allowSharedExtension: true });
  return registry;
}

function runPresets(args: Args): number {
  const registry = seededRegistry();
  if (args.file) { // resolve one ref: id, id@range, name, or extension
    const pkg = registry.get(args.file);
    const out = { ...pkg, pin: presetPin(pkg), hash: presetHash(pkg) };
    if (args.json) console.log(JSON.stringify(out, null, 2));
    else console.log(`${out.pin}  ${pkg.name}  ${pkg.kind}  ${pkg.conformance}  ` +
      `.${(pkg.extensions ?? []).join(" .")}  hash ${out.hash}`);
    return 0;
  }
  const pkgs = registry.list();
  if (args.json)
    console.log(JSON.stringify(pkgs.map((pkg) =>
      ({ ...pkg, pin: presetPin(pkg), hash: presetHash(pkg) })), null, 2));
  else for (const pkg of pkgs)
    console.log(`${presetPin(pkg).padEnd(28)} ${pkg.name.padEnd(16)} ${pkg.conformance}  .${(pkg.extensions ?? []).join(" .")}`);
  return 0;
}

async function runLspBootstrap(args: Args): Promise<number> {
  const file = needFile(args, "a harvest JSON file (or \"-\" for stdin)");
  const result = bootstrapFromLsp(parseLspHarvestJson(await readInput(file)));
  if (args.out) {
    mkdirSync(dirname(args.out) || ".", { recursive: true });
    writeFileSync(args.out, JSON.stringify(result.packageDraft, null, 2) + "\n");
    console.error(`slop: draft preset package -> ${args.out} (P0, unconfirmed, semantics undeclared)`);
  }
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`${result.language.id} (${result.language.name}): ` +
      `${result.proposals.length} mapping proposal(s), unconfirmed`);
    for (const w of result.warnings) console.error(`slop: [${w.code}] ${w.message}`);
    if (result.specMissing.length)
      console.log(`spec still missing: ${result.specMissing.join(", ")}`);
    console.log(result.honesty.note);
  }
  return 0;
}

/**
 * Default path for a new language: harvest its own LSP server live,
 * derive the draft definition + package, name remaining author work.
 * Builtin definitions supply server/ext when --lsp/--ext omitted.
 */
async function runAddLanguage(args: Args): Promise<number> {
  const name = needFile(args, "a language name (builtin definition name, or any name with --lsp/--ext)");
  const def = builtinDefinitions.find((d) =>
    d.name.toLowerCase() === name.toLowerCase() ||
    d.id === name || d.id === `lang/${name.toLowerCase()}`);
  const generated = !args.lsp && def?.identity.lsp?.generated === true;
  const commandLine = args.lsp ??
    (def?.identity.lsp?.command
      ? [def.identity.lsp.command, ...(def.identity.lsp.args ?? [])].join(" ")
      : generated ? "definition-generated LSP server (lexical, in-process)" : undefined);
  if (!commandLine)
    throw new UsageError(
      `add-language ${name}: no builtin LSP definition; pass --lsp "<server command>" (the default path harvests the language's own server)`);
  const ext = (args.ext ?? def?.identity.extensions[0] ?? "").replace(/^\./, "");
  if (!ext) throw new UsageError(`add-language ${name}: pass --ext <extension>`);
  const [command, ...cmdArgs] = generated ? [undefined] : commandLine.split(/\s+/);
  const source = args.src ? await readInput(args.src) : "";
  const fixturePath = args.src ?? `${name.toLowerCase()}.${ext}`;
  const client = generated
    ? definitionLspTransport(def!)
    : spawnLspServer(command!, cmdArgs, { timeoutMs: 60_000 });
  try {
    const { result, definition, packageDraft, nextSteps } =
      await addLanguageViaLsp(client, {
        language: { id: def?.id, name: def?.name ?? name, extensions: [ext] },
        uri: `file://${fixturePath.startsWith("/") ? fixturePath : `${process.cwd()}/${fixturePath}`}`,
        source, languageId: def?.identity.lsp?.languageId ?? name.toLowerCase(),
        rootUri: `file://${process.cwd()}`,
        lsp: { command, args: cmdArgs, pin: def?.identity.lsp?.pin, generated,
               languageId: def?.identity.lsp?.languageId },
      });
    if (args.out) {
      mkdirSync(dirname(args.out) || ".", { recursive: true });
      writeFileSync(args.out, JSON.stringify(definition, null, 2) + "\n");
      console.error(`slop: draft definition -> ${args.out} (unconfirmed, semantics undeclared)`);
    }
    if (args.json)
      console.log(JSON.stringify({ definition, packageDraft, nextSteps,
        proposals: result.proposals.length, capabilities: result.capabilities }, null, 2));
    else {
      console.log(`${definition.id}: ${result.proposals.length} proposal(s) harvested live from ${commandLine}`);
      console.log(`draft definition: ${Object.keys(definition.syntax.nodeMap).length} nodeMap, ` +
        `${Object.keys(definition.types).length} types, templates unauthored, semantics undeclared`);
      for (const step of nextSteps) console.log(`next: ${step}`);
    }
    return 0;
  } finally {
    await client.dispose();
  }
}

async function runStitchCmd(args: Args): Promise<number> {
  if (args.capabilities) {
    const matrix = capabilityMatrix();
    if (args.json) console.log(JSON.stringify(matrix, null, 2));
    else {
      for (const seam of matrix.seams)
        console.log(`${seam.seam.padEnd(18)} isolation ${seam.isolation.padEnd(10)} ` +
          `~${seam.latencyUsTypical}us  platforms ${seam.platforms.join(",")}`);
      console.log(`\nlanguages with capability rows: ${matrix.languages.map((l) => l.lang).join(", ")}`);
    }
    return 0;
  }
  // stitch [run|deploy] <app.json|-> — bare stitch is plan-only.
  let mode: "plan" | "run" | "deploy" = "plan";
  let file = args.file;
  if (file === "run" || file === "deploy") {
    mode = file;
    file = args.rest[0];
    if (args.rest.length > 1)
      throw new UsageError(`stitch ${mode}: unexpected extra argument "${args.rest[1]}"`);
  } else if (args.rest.length) {
    throw new UsageError(`stitch: unexpected extra argument "${args.rest[0]}" ` +
      `(modes: stitch <app.json> | stitch run <app.json> | stitch deploy <app.json>)`);
  }
  if (!file)
    throw new UsageError("stitch needs an app JSON file (or \"-\" for stdin), or --capabilities");
  const app = await readJsonInput(file) as StitchApp;
  const baseDir = file === "-" ? process.cwd() : dirname(resolve(file));

  if (mode === "plan") {
    const plan = tryPlanStitch(app);
    if (args.out) {
      const { written } = writeStitchDeployment(app, {
        outDir: args.out, baseDir, force: args.force, allowLossy: args.allowLossy,
      });
      console.error(`slop: stitch deployment artifacts -> ${args.out} (${written.join(", ")})`);
    }
    if (args.manifest) process.stdout.write(manifestJson(plan));
    else if (args.json) console.log(JSON.stringify(plan, null, 2));
    else {
      console.log(`${plan.name}: tier ${plan.tier}${plan.refused ? " (REFUSED)" : ""}`);
      for (const seam of plan.seams)
        console.log(`  ${seam.from} -> ${seam.to}  ${seam.seam}  ${seam.tier}`);
      for (const glue of plan.glue) console.log(`  glue ${glue.path}`);
    }
    if (plan.refused && !args.allowLossy) {
      printReport(plan.report);
      return 2;
    }
    if (args.report) printReport(plan.report);
    return 0;
  }

  if (!args.out)
    throw new UsageError(`stitch ${mode} needs --out <dir> for glue/manifest/handlers`);
  let timeoutMs: number | undefined;
  if (args.timeoutMs !== undefined) {
    timeoutMs = Number(args.timeoutMs);
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0)
      throw new UsageError(`--timeout-ms must be a positive integer, got "${args.timeoutMs}"`);
  }
  const calls: StitchCall[] = args.call.map((spec) => {
    const m = spec.match(/^([^.=]+)\.([^.=]+)(?:=([\s\S]*))?$/);
    if (!m) throw new UsageError(`--call must be <module>.<fn>[=<json-args>], got "${spec}"`);
    const argsJson = m[3] ?? (args.call.length === 1 ? args.callArgs : undefined);
    let callArgs: unknown;
    if (argsJson !== undefined) {
      try { callArgs = JSON.parse(argsJson); }
      catch (e) {
        throw new UsageError(`--call ${m[1]}.${m[2]}: invalid JSON args: ${(e as Error).message}`);
      }
    }
    return { module: m[1]!, fn: m[2]!, args: callArgs };
  });
  if (args.callArgs !== undefined && args.call.length !== 1)
    throw new UsageError("--args applies to a single --call; use --call <module>.<fn>=<json-args> for several");
  if (mode === "deploy" && calls.length)
    throw new UsageError("stitch deploy takes no --call (deploy serves; stitch run calls)");

  const onEvent = args.json ? undefined : (e: { event: string; module?: string; detail?: string }) =>
    console.error(`slop: stitch ${e.event}${e.module ? ` ${e.module}` : ""}${e.detail ? ` — ${e.detail}` : ""}`);
  const runOpts = {
    outDir: args.out, baseDir, force: args.force,
    allowLossy: args.allowLossy, timeoutMs, onEvent,
  };
  try {
    if (mode === "run") {
      const result = await runStitchApp(app, { ...runOpts, calls });
      if (args.json) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(`${result.app}: ran via ${Object.entries(result.endpoints)
          .map(([k, v]) => `${k} ${v}`).join(", ") || "no seams"}`);
        for (const c of result.calls)
          console.log(`  ${c.call} -> ${JSON.stringify(c.result)}`);
        if (result.hostExit !== undefined)
          console.log(`  host exited ${result.hostExit}`);
        console.log(`  artifacts -> ${result.outDir} (${result.written.join(", ")})`);
      }
      if (args.report) printReport(result.report);
      return 0;
    }
    // deploy: start, report endpoints/env, serve until signal,
    // --timeout-ms, or the host command exits; then tear down.
    const handle = await startStitch(app, { ...runOpts, mode: "deploy" });
    const started = handle.result;
    if (args.json) console.log(JSON.stringify(started, null, 2));
    else {
      console.log(`${started.app}: deployed (tier ${started.tier})`);
      for (const [k, v] of Object.entries(started.endpoints))
        console.log(`  ${k}  ${v}`);
      for (const [k, v] of Object.entries(started.env))
        console.log(`  ${k}=${v}`);
      console.log(`  artifacts -> ${started.outDir} (${started.written.join(", ")})`);
      console.log(timeoutMs
        ? `  serving for ${timeoutMs}ms (or until the host exits)`
        : "  serving until SIGINT/SIGTERM (or until the host exits)");
    }
    const hostExit = await Promise.race([
      handle.waitHost(),
      new Promise<undefined>((r) => {
        if (timeoutMs) setTimeout(() => r(undefined), timeoutMs);
        process.once("SIGINT", () => r(undefined));
        process.once("SIGTERM", () => r(undefined));
      }),
    ]);
    const result = await handle.stop();
    if (!args.json) console.log(`${result.app}: stopped, all callees torn down`);
    if (args.report) printReport(result.report);
    return hostExit !== undefined && hostExit !== 0 ? 3 : 0;
  } catch (e) {
    if (e instanceof StitchRunError) {
      console.error(`slop: [${e.code}] ${e.message}`);
      if (args.json && e.result) console.log(JSON.stringify(e.result, null, 2));
      if (e.report && (e.code === "stitch-runner/refused-plan" || args.report))
        printReport(e.report);
      return e.code === "stitch-runner/refused-plan" ||
        e.code === "stitch-runner/refused-seam" ? 2 : 3;
    }
    throw e;
  }
}

async function runLoss(args: Args): Promise<number> {
  const files = [needFile(args, "at least one loss report JSON file (or \"-\")"), ...args.rest];
  const reports: LossReport[] = [];
  for (const f of files) {
    const value = await readJsonInput(f) as LossReport;
    if (!value || value.schema !== "slop.loss/1" || !Array.isArray(value.entries))
      throw new UsageError(`${f}: not a slop.loss/1 report`);
    reports.push(value);
  }
  const report = args.compose ? composeChain(reports) : mergeReports(reports);
  const budget: LossBudget = {};
  if (args.budgetMaxTier !== undefined) {
    if (!["T0", "T1", "T2"].includes(args.budgetMaxTier))
      throw new UsageError(`--budget-max-tier must be T0|T1|T2, got "${args.budgetMaxTier}"`);
    budget.maxTier = args.budgetMaxTier as Tier;
  }
  if (args.budgetMaxEntries !== undefined) {
    const n = Number(args.budgetMaxEntries);
    if (!Number.isInteger(n) || n < 0)
      throw new UsageError(`--budget-max-entries must be a non-negative integer, got "${args.budgetMaxEntries}"`);
    budget.maxEntries = n;
  }
  const budgetResult = Object.keys(budget).length ? checkBudget(report, budget) : undefined;
  if (args.explain) {
    console.log(explainReport(report));
    for (const v of budgetResult?.violations ?? []) console.log(`  budget: ${v.message}`);
  } else {
    console.log(JSON.stringify(
      budgetResult ? { report, budget: budgetResult } : report, null, 2));
  }
  if (budgetResult && !budgetResult.ok) return 2;
  return report.refused ? 2 : 0;
}

async function runVerifyTiersCmd(args: Args): Promise<number> {
  if (!args.to) throw new UsageError("--to is required for verify-tiers");
  const file = needFile(args, "an input file (or \"-\" for stdin)");
  let from = args.from;
  if (!from) {
    if (file === "-") throw new UsageError("--from is required when reading from stdin (\"-\")");
    from = inferFrom(file);
  }
  if (args.upTo !== undefined && !["V0", "V1", "V2", "V3", "V4"].includes(args.upTo))
    throw new UsageError(`--up-to must be V0..V4, got "${args.upTo}"`);
  const result = await runVerifyTiers(await readInput(file), from, args.to, {
    upTo: args.upTo as VerifyTier | undefined,
    stdin: args.input, allowLossy: args.allowLossy,
  });
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(result.summary);
    for (const e of result.evidence)
      console.log(`  ${e.tier} ${e.status.padEnd(8)} ${e.detail}`);
    for (const c of result.counterexamples)
      console.log(`  counterexample ${c.tier}: stdin ${JSON.stringify(c.stdin)} ` +
        `source ${JSON.stringify(c.sourceStdout)} target ${JSON.stringify(c.targetStdout)}`);
  }
  return result.verdict === "passed-requested" ? 0
    : result.verdict === "refused" ? 2
    : result.verdict === "failed" ? 3 : 4;
}

function runEject(args: Args): number {
  const dir = needFile(args, "a directory");
  if (!existsSync(dir) || !statSync(dir).isDirectory())
    throw new UsageError(`eject: not a directory: ${dir}`);
  if (args.check) {
    const check = checkEject(walkDirectory(dir).files);
    if (args.json) console.log(JSON.stringify(check, null, 2));
    else if (check.ok) console.log(`standalone: ${check.counts.files} files, ${check.counts.imports} imports, no slop dependency`);
    else for (const issue of check.issues)
      console.error(`slop: [${issue.code}] ${issue.path ?? ""} ${issue.message}`);
    return check.ok ? 0 : 2;
  }
  if (!args.out) throw new UsageError("eject needs --out <dir> (or --check to verify in place)");
  if (args.kind !== undefined && args.kind !== "app" && args.kind !== "library")
    throw new UsageError(`--kind must be app|library, got "${args.kind}"`);
  if (args.runtime !== undefined && args.runtime !== "bun" && args.runtime !== "node")
    throw new UsageError(`--runtime must be bun|node, got "${args.runtime}"`);
  const { files } = walkDirectory(dir, { include: args.include, exclude: args.exclude });
  const { written, report } = ejectToDirectory(args.out, {
    files, name: args.name ?? basename(dir.replace(/\/+$/, "")),
    kind: args.kind as "app" | "library" | undefined,
    runtime: args.runtime as "bun" | "node" | undefined,
  }, { force: args.force });
  if (args.json) console.log(JSON.stringify({ written, report }, null, 2));
  else console.error(`slop: ejected ${report.name}@${report.version} (${report.kind}, ${report.runtime}) ` +
    `${written.length} files -> ${args.out}; standalone check ${report.check.ok ? "ok" : "FAILED"}`);
  return report.check.ok ? 0 : 2;
}

async function runParams(args: Args): Promise<number> {
  const file = needFile(args, "a parameter manifest JSON file (or \"-\" for stdin)");
  const manifest = await readJsonInput(file) as ParamManifest;
  const issues = validateParamManifest(manifest);
  if (issues.length) {
    if (args.json) console.log(JSON.stringify({ schema: "slop.params-report/1", ok: false, issues }, null, 2));
    else for (const i of issues) console.error(`slop: [${i.code}] ${i.param ?? ""} ${i.message}`);
    return 2;
  }
  let consumed: ReturnType<typeof extractConsumedParams> = [];
  if (args.src) {
    if (!existsSync(args.src) || !statSync(args.src).isDirectory())
      throw new UsageError(`params: --src is not a directory: ${args.src}`);
    const textFiles = walkDirectory(args.src).files
      .filter((f) => typeof f.content === "string")
      .map((f) => ({ path: f.path, content: f.content as string }));
    consumed = extractConsumedParams(textFiles, manifest);
  } else {
    console.error("slop: no --src given: nothing scanned, every declared param counts as unconsumed");
  }
  const report = detectDeadParams(manifest, consumed);
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`${report.counts.declared} declared, ${report.counts.alive} alive, ` +
      `${report.counts.dead} dead, ${report.counts.unknownConsumed} unknown consumed`);
    for (const d of report.dead) console.log(`  dead ${d.name}: ${d.reason} — ${d.detail}`);
    for (const u of report.unknownConsumed) console.log(`  unknown consumed ${u.name}`);
  }
  return report.ok ? 0 : 2;
}

async function runSchemaHash(args: Args): Promise<number> {
  const file = needFile(args, "a JSON value file (or \"-\" for stdin)");
  const fingerprint = schemaFingerprint(await readJsonInput(file), args.version);
  console.log(JSON.stringify(fingerprint, null, 2));
  if (args.expectHash !== undefined && args.expectHash !== fingerprint.semanticHash) {
    console.error(`slop: semantic hash mismatch: expected ${args.expectHash}, got ${fingerprint.semanticHash}`);
    return 2;
  }
  return 0;
}

function runIncremental(args: Args): number {
  if (!args.to) throw new UsageError("--to is required for incremental");
  const dir = needFile(args, "a source directory");
  if (!existsSync(dir) || !statSync(dir).isDirectory())
    throw new UsageError(`incremental: not a directory: ${dir}`);
  if (!args.out) throw new UsageError("incremental needs --out <dir>");
  if (args.mode !== undefined && args.mode !== "interpret-dev" && args.mode !== "compile-release")
    throw new UsageError(`--mode must be interpret-dev|compile-release, got "${args.mode}"`);
  let cache = new TranslationCache();
  if (args.cache && existsSync(args.cache))
    cache = TranslationCache.deserialize(readFileSync(args.cache, "utf8"));
  const { files, ignored } = walkDirectory(dir, { include: args.include, exclude: args.exclude });
  const result = executeIncremental(files, {
    to: args.to, from: args.from, allowLossy: args.allowLossy,
    mode: args.mode as "interpret-dev" | "compile-release" | undefined, cache,
  });
  writeTree(args.out, result.files);
  if (args.cache) {
    mkdirSync(dirname(args.cache) || ".", { recursive: true });
    writeFileSync(args.cache, cache.serialize());
  }
  const c = result.counts;
  console.error(`slop: ${c.translated} translated, ${c.cached} cached, ${c.copied} copied, ` +
    `${c.refused} refused, ${ignored.length} ignored -> ${args.out} ` +
    `(cache ${result.cacheStats.hits} hits, ${result.cacheStats.misses} misses)`);
  if (args.json) console.log(JSON.stringify(
    { ...result, files: result.files.map((f) => f.path) }, null, 2));
  return result.ok ? 0 : 2;
}

function runFile(args: Args): number {
  if (!args.to) throw new UsageError("--to is required for file");
  const file = needFile(args, "an input file");
  if (file === "-") throw new UsageError("file needs a real path (use translate - for stdin)");
  const result = translateFile(file, {
    to: args.to, from: args.from, allowLossy: args.allowLossy,
  });
  if (args.json) {
    const { ir: _ir, ...rest } = result;
    console.log(JSON.stringify(rest, null, 2));
  } else if (result.ok && result.code !== undefined) {
    const code = result.code.endsWith("\n") ? result.code : result.code + "\n";
    if (args.out) {
      mkdirSync(dirname(args.out) || ".", { recursive: true });
      writeFileSync(args.out, code);
    } else process.stdout.write(code);
  }
  for (const d of result.diagnostics)
    if (d.severity !== "info" || args.report)
      console.error(`slop: [${d.code}] ${d.severity} ${d.message}`);
  if (args.report && result.report) printReport(result.report);
  if (result.ok) return 0;
  return result.report?.refused ? 2 : 1;
}

async function runTsxRune(args: Args): Promise<number> {
  const file = needFile(args, "a .tsx input file");
  const source = await readInput(file);
  const result = transpileTsx(source, {
    allowLossy: args.allowLossy,
    sourceName: file === "-" ? "tsx" : basename(file),
  });
  const out = args.ir ? JSON.stringify(result.ir, null, 2) + "\n" : result.rust;
  if (args.out) {
    mkdirSync(dirname(args.out) || ".", { recursive: true });
    writeFileSync(args.out, out);
  } else process.stdout.write(out);
  if (args.report) printReport(result.report);
  return 0;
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
  switch (args.command) {
    case "presets": return runPresets(args);
    case "lsp-bootstrap": return runLspBootstrap(args);
    case "add-language": return runAddLanguage(args);
    case "lsp-server": return serveIrLsp({ exit: true });
    case "stitch": return runStitchCmd(args);
    case "loss": return runLoss(args);
    case "verify-tiers": return runVerifyTiersCmd(args);
    case "eject": return runEject(args);
    case "params": return runParams(args);
    case "schema-hash": return runSchemaHash(args);
    case "incremental": return runIncremental(args);
    case "file": return runFile(args);
    case "tsx-rune": return runTsxRune(args);
    case "convert": return (await import("./convert/driver/index")).runConvertCli({
      appPath: args.file, out: args.out, dryRun: args.dryRun,
      force: args.force, json: args.json });
  }
  if (args.command !== "translate" && args.command !== "framework" && args.command !== "verify")
    throw new UsageError(`unknown command "${args.command}" (expected translate | framework | verify | corpus | list | presets | lsp-bootstrap | add-language | lsp-server | stitch | loss | verify-tiers | eject | params | schema-hash | incremental | file | tsx-rune | convert)`);
  if (!args.to) throw new UsageError(`--to is required for ${args.command}`);
  if (!args.file)
    throw new UsageError(`${args.command} needs an input file (or "-" for stdin)`);

  if (args.command === "translate" && isProjectInput(args.file))
    return runProject(args);

  // Registered-but-unimplemented taxonomy entries refuse honestly (T2,
  // naming what a preset needs) instead of "unknown language".
  for (const named of args.command === "framework" ? [] : [args.from, args.to]) {
    if (!named) continue;
    const entry = lookupTaxonomy(named);
    if (entry && !isImplemented(entry)) assertImplemented(named);
  }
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

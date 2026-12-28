// Corpus differential report: status summary, toolchain honesty,
// refusal breakdown ranked by leverage, skipped-by-missing-tool,
// failures, slowest entries.
//
// Usage: bun scripts/corpus-report.ts [--json] [--to rust,go] [--core]
//        [--case add-clamp-sum,fib-classify-interp] [--tag try,class]
//        [--concurrency 4] [--timeout-ms 30000] [--shard 0/4] [--top 25]
// Exit: 0 no failures · 3 mismatch/compile-failed/run-failed present
//       2 usage error. Refused/skipped never fail the run — they are
//       reported, ranked, and named, not hidden and not green.
// src/index, not langs/index: kotlin/swift presets register through
// index's side-effect imports; langs/index alone leaves them phantom
// (spec exists, translator unknown -> 10 fake crash-refusals).
import "../src/index";
import { CORE_TARGETS, CORPUS, analyzeCorpus, runCorpus } from "../src/corpus";

const args = process.argv.slice(2);
function flag(name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--")) usage(`${name} needs a value`);
  return v;
}
function usage(msg: string): never {
  console.error(`corpus-report: ${msg}`);
  console.error("usage: bun scripts/corpus-report.ts [--json] [--to a,b] [--core] [--case a,b] " +
    "[--tag try,class] [--concurrency N] [--timeout-ms N] [--shard i/n] [--top N]");
  process.exit(2);
}
const known = new Set(["--json", "--to", "--core", "--case", "--tag", "--concurrency", "--timeout-ms", "--shard", "--top"]);
for (const a of args) if (a.startsWith("--") && !known.has(a)) usage(`unknown flag ${a}`);

const json = args.includes("--json");
// --core: every case against CORE_TARGETS only (dense core signal);
// explicit --to wins over --core.
const targets = flag("--to")?.split(",").filter(Boolean)
  ?? (args.includes("--core") ? CORE_TARGETS : undefined);
const tags = flag("--tag")?.split(",").filter(Boolean);
const caseNames = flag("--case")?.split(",").filter(Boolean);
const cases = caseNames ? CORPUS.filter((c) => caseNames.includes(c.name)) : undefined;
if (caseNames && cases!.length !== caseNames.length)
  usage(`unknown case(s): ${caseNames.filter((n) => !CORPUS.some((c) => c.name === n)).join(", ")} ` +
    `(known: ${CORPUS.map((c) => c.name).join(", ")})`);
const concurrency = Number(flag("--concurrency") ?? 4);
if (!Number.isInteger(concurrency) || concurrency < 1) usage("--concurrency must be a positive integer");
const timeoutMs = flag("--timeout-ms") === undefined ? undefined : Number(flag("--timeout-ms"));
if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 1))
  usage("--timeout-ms must be a positive number");
const top = Number(flag("--top") ?? 25);
if (!Number.isInteger(top) || top < 1) usage("--top must be a positive integer");
let shard: { index: number; count: number } | undefined;
const shardArg = flag("--shard");
if (shardArg !== undefined) {
  const m = /^(\d+)\/(\d+)$/.exec(shardArg);
  if (!m) usage("--shard must be i/n (0-based)");
  shard = { index: Number(m[1]), count: Number(m[2]) };
  if (shard.index >= shard.count) usage("--shard index must be < count");
}

let lastProgress = 0;
let report;
try {
  report = await runCorpus(cases, {
    targets, tags, concurrency, timeoutMs, shard,
    onProgress: json ? undefined : (done, total) => {
      // stderr, throttled: stdout stays the report.
      if (done === total || done - lastProgress >= 250) {
        lastProgress = done;
        console.error(`corpus: ${done}/${total}`);
      }
    },
  });
} catch (e) {
  usage((e as Error).message);
}
const a = analyzeCorpus(report);
const present = report.toolchains.filter((t) => t.checkMode !== null).map((t) => t.lang);
const missing = report.toolchains.filter((t) => t.checkMode === null).map((t) => t.lang);

if (json) {
  console.log(JSON.stringify({
    summary: report.summary, durationMs: report.durationMs,
    totalJobs: report.totalJobs, shard: report.shard,
    byCase: a.byCase, byTarget: a.byTarget, byTag: a.byTag,
    refusals: a.refusals.slice(0, top),
    refusalsByFamily: a.refusalsByFamily.slice(0, top),
    refusalConstructsTotal: a.refusals.length,
    refusedEntries: a.refusedEntries,
    fullyRefusedTargets: a.fullyRefusedTargets,
    targetCoverage: a.targetCoverage,
    skippedByTool: a.skippedByTool, skippedByKind: a.skippedByKind,
    skippedDetail: a.skippedDetail,
    failures: a.failures, slowest: a.slowest,
    toolchains: a.toolchains,
    toolchainsPresent: present, toolchainsMissing: missing,
  }, null, 2));
} else {
  const s = report.summary;
  console.log(`corpus: ${s.total} entries${report.shard
    ? ` (shard ${report.shard.index}/${report.shard.count} of ${report.totalJobs} jobs)` : ""}` +
    ` in ${(report.durationMs / 1000).toFixed(1)}s`);
  console.log(`verified ${s.verified}  compile-ok ${s["compile-ok"]}  mismatch ${s.mismatch}  ` +
    `compile-failed ${s["compile-failed"]}  run-failed ${s["run-failed"]}  ` +
    `refused ${s.refused}  skipped ${s.skipped}`);
  const t = a.toolchains;
  console.log(`toolchains: ${t.specs} specs (${t.executable} executable, ${t.checkOnly} check-only), ` +
    `${t.presetRegistered} with translator preset` +
    (t.specOnly.length ? `, spec-only (no preset): ${t.specOnly.join(", ")}` : ""));
  console.log(`checkable here by mode: ${JSON.stringify(t.checkableByMode)} ` +
    `(${t.pythonParserOnly} via python3 stdlib parser only)`);
  console.log(`differential verdict possible here for ${t.differentialPossible}/${t.executable} ` +
    `executable languages (preset + checker + runner all present)`);
  console.log(`by tag: ${Object.entries(a.byTag).sort(([x], [y]) => x.localeCompare(y))
    .map(([tag, c]) => `${tag}[${Object.entries(c).map(([k, n]) => `${k} ${n}`).join(", ")}]`)
    .join("  ")}`);
  console.log(`top refusals (sole-blocker / entries / targets / side / construct):`);
  for (const r of a.refusals.slice(0, top))
    console.log(`  ${r.soleBlockerEntries} sole\t${r.entries} entries\t${r.targets} targets\t${r.side}\t${r.construct} — ${r.example.slice(0, 110)}`);
  console.log(`refusal constructs total: ${a.refusals.length} over ${a.refusedEntries} refused entries; ` +
    `targets refused on every case: ${a.fullyRefusedTargets.length}; ` +
    `targets verified at least once: ${a.targetCoverage.verifiedAtLeastOnce.length}/${a.targetCoverage.tried}`);
  console.log(`skipped by kind: check-only ${a.skippedByKind["check-only"]}, ` +
    `missing-tool ${a.skippedByKind["missing-tool"]}, other ${a.skippedByKind.other}`);
  console.log(`skipped detail: ${Object.entries(a.skippedDetail)
    .filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join(", ")}`);
  if (a.skippedByTool.length) {
    console.log("skipped by missing tool (install = unlock):");
    for (const g of a.skippedByTool.slice(0, top))
      console.log(`  ${g.entries} entries\t${g.targets} targets\t${g.tool}`);
  }
  if (a.failures.length) {
    console.log(`failures (${a.failures.length}):`);
    for (const f of a.failures)
      console.log(`  ${f.case} ${f.from} -> ${f.to}: ${f.status} ${f.reason.slice(0, 140)}`);
  }
  console.log("slowest entries:");
  for (const e of a.slowest.slice(0, 5))
    console.log(`  ${e.durationMs}ms\t${e.case} -> ${e.to} (${e.status})`);
}
const failures = a.failures.length;
process.exit(failures > 0 ? 3 : 0);

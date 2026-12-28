// Corpus differential report: verified/refused/skipped/mismatch by target
// + top refusal reasons. Usage: bun scripts/corpus-report.ts [--json] [--to rust,go]
import "../src/langs/index";
import { runCorpus } from "../src/corpus";

const args = process.argv.slice(2);
const json = args.includes("--json");
const toIdx = args.indexOf("--to");
const targets = toIdx >= 0 ? args[toIdx + 1]?.split(",").filter(Boolean) : undefined;

const report = await runCorpus(undefined, { targets, concurrency: 4 });
const byStatus: Record<string, number> = {};
const byTarget = new Map<string, Record<string, number>>();
const refusals = new Map<string, number>();
for (const e of report.entries) {
  byStatus[e.status] = (byStatus[e.status] ?? 0) + 1;
  const t = byTarget.get(e.to) ?? {};
  t[e.status] = (t[e.status] ?? 0) + 1;
  byTarget.set(e.to, t);
  if (e.status === "refused") {
    // first construct-ish token of the reason, for grouping
    const key = (e.reason.match(/[a-z0-9_-]+\/[a-z0-9_-]+/i)?.[0] ?? e.reason.slice(0, 60)).toLowerCase();
    refusals.set(key, (refusals.get(key) ?? 0) + 1);
  }
}
const topRefusals = [...refusals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25);
const present = report.toolchains.filter((t) => t.checkMode !== null).map((t) => t.lang);
const missing = report.toolchains.filter((t) => t.checkMode === null).map((t) => t.lang);

if (json) {
  console.log(JSON.stringify({
    summary: report.summary, byStatus, topRefusals,
    toolchainsPresent: present, toolchainsMissing: missing,
    byTarget: Object.fromEntries(byTarget), durationMs: report.durationMs,
  }, null, 2));
} else {
  console.log(`corpus: ${report.summary.total} entries in ${(report.durationMs / 1000).toFixed(1)}s`);
  console.log("by status:", byStatus);
  console.log(`toolchains present (${present.length}): ${present.join(", ")}`);
  console.log(`toolchains missing (${missing.length}): ${missing.join(", ")}`);
  console.log("top refusal reasons:");
  for (const [k, n] of topRefusals) console.log(`  ${n}\t${k}`);
  const bad = report.entries.filter((e) =>
    e.status === "mismatch" || e.status === "compile-failed" || e.status === "run-failed");
  if (bad.length) {
    console.log(`failures (${bad.length}):`);
    for (const e of bad.slice(0, 50)) console.log(`  ${e.case} -> ${e.to}: ${e.status} ${e.reason.slice(0, 120)}`);
  }
}
const failures = (byStatus["mismatch"] ?? 0) + (byStatus["compile-failed"] ?? 0) + (byStatus["run-failed"] ?? 0);
process.exit(failures > 0 ? 3 : 0);

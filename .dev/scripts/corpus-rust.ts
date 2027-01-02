// Corpus coverage: parse every .rs under a directory with the Rust
// frontend (stats only) and report coverage + ranked unhandled
// constructs. Deterministic: sorted file list, fixed chunking,
// sorted output keys; same tree + same frontend = same numbers.
// Usage: bun .dev/scripts/corpus-rust.ts <dir> [--exclude substr] [--jobs n]
// Jobs defaults to 2 (the VM is small); chunks are bounded so the
// argument list stays well under ARG_MAX on deep trees.
import { spawn } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ensureRustFrontend } from "../../packages/kernel/src/convert/rust-frontend.ts";

const root = process.argv[2];
const excludeIdx = process.argv.indexOf("--exclude");
const exclude = excludeIdx >= 0 ? process.argv[excludeIdx + 1] : "__slop/";
if (!root) { console.error("usage: bun scripts/corpus-rust.ts <dir> [--exclude substr]"); process.exit(1); }

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (name.endsWith(".rs") && !p.includes(exclude)) out.push(p);
  }
  return out;
}

const jobsIdx = process.argv.indexOf("--jobs");
const jobs = Math.max(1, Math.min(8,
  jobsIdx >= 0 ? Number(process.argv[jobsIdx + 1]) || 2 : 2));
const files = walk(root).sort();
const bin = ensureRustFrontend();
const chunkSize = 1000;
const chunks: string[][] = [];
for (let i = 0; i < files.length; i += chunkSize) {
  chunks.push(files.slice(i, i + chunkSize));
}

type Stats = { files: number; filesZeroT2: number;
  handled: Record<string, number>; unhandledByConstruct: Record<string, number> };
const results: { stats: Stats; lossCount: number }[] = [];
let next = 0;
await Promise.all(Array.from({ length: Math.min(jobs, chunks.length) },
  async () => {
    while (next < chunks.length) {
      const chunk = chunks[next++];
      results.push(await new Promise((resolve, reject) => {
        const child = spawn(bin, ["--stats", ...chunk]);
        let out = "";
        child.stdout.on("data", (d) => { out += d; });
        child.on("error", reject);
        child.on("close", (code) => code === 0
          ? resolve(JSON.parse(out))
          : reject(new Error(`frontend chunk exit ${code}`)));
      }));
    }
  }));

const total: Stats = { files: 0, filesZeroT2: 0, handled: {}, unhandledByConstruct: {} };
let lossCount = 0;
for (const r of results) {
  total.files += r.stats.files;
  total.filesZeroT2 += r.stats.filesZeroT2;
  lossCount += r.lossCount;
  for (const [k, v] of Object.entries(r.stats.handled)) total.handled[k] = (total.handled[k] ?? 0) + v;
  for (const [k, v] of Object.entries(r.stats.unhandledByConstruct)) {
    total.unhandledByConstruct[k] = (total.unhandledByConstruct[k] ?? 0) + v;
  }
}
const sorted = (r: Record<string, number>) =>
  Object.fromEntries(Object.entries(r).sort(([a], [b]) => a.localeCompare(b)));
console.log(JSON.stringify({ root, exclude, jobs, files: total.files,
  filesZeroT2: total.filesZeroT2,
  filesZeroT2Pct: +(100 * total.filesZeroT2 / total.files).toFixed(2),
  handled: sorted(total.handled),
  unhandledByConstruct: sorted(total.unhandledByConstruct),
  lossCount }, null, 1));

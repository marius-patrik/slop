// Corpus coverage: parse every .rs under a directory with the Rust
// frontend (stats only, parallel chunks) and report coverage + ranked
// unhandled constructs. Usage: bun scripts/corpus-rust.ts <dir> [--exclude substr]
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

const files = walk(root).sort();
const bin = ensureRustFrontend();
const chunks: string[][] = Array.from({ length: 8 }, () => []);
files.forEach((f, i) => chunks[i % 8].push(f));

type Stats = { files: number; filesZeroT2: number;
  handled: Record<string, number>; unhandledByConstruct: Record<string, number> };
const results = await Promise.all(chunks.filter((c) => c.length).map((chunk) =>
  new Promise<{ stats: Stats; lossCount: number }>((resolve, reject) => {
    const child = spawn(bin, ["--stats", ...chunk]);
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", reject);
    child.on("close", (code) => code === 0
      ? resolve(JSON.parse(out)) : reject(new Error(`frontend chunk exit ${code}`)));
  })));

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
console.log(JSON.stringify({ root, exclude, ...total, lossCount,
  filesZeroT2Pct: +(100 * total.filesZeroT2 / total.files).toFixed(2) }, null, 1));

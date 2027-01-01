// Read-only scan of the source app. Nothing in here writes to appPath, ever.
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, basename, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { sha256 } from "./stable";
import type { ScanResult, ScannedFile } from "./types";

const IGNORED_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".next", "target", "coverage",
  ".turbo", ".cache", "out", ".output", "__pycache__",
]);
const EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".css"]);

function walk(dir: string, rel: string, out: { path: string; absPath: string }[]): void {
  let entries: string[];
  try { entries = readdirSync(dir).sort(); } catch { return; }
  for (const name of entries) {
    if (IGNORED_DIRS.has(name)) continue;
    const abs = join(dir, name);
    const r = rel ? `${rel}/${name}` : name;
    let st;
    try { st = statSync(abs); } catch { continue; }
    if (st.isDirectory()) walk(abs, r, out);
    else if (st.isFile()) {
      const dot = name.lastIndexOf(".");
      const ext = dot >= 0 ? name.slice(dot) : "";
      if (EXTS.has(ext) && !name.endsWith(".d.ts")) out.push({ path: r, absPath: abs });
    }
  }
}

export function scanApp(appPathRaw: string): ScanResult {
  const appPath = resolve(appPathRaw);
  if (!existsSync(appPath) || !statSync(appPath).isDirectory())
    throw new Error(`convert: not a directory: ${appPathRaw}`);

  let appName = basename(appPath);
  try {
    const pkg = JSON.parse(readFileSync(join(appPath, "package.json"), "utf8"));
    if (typeof pkg.name === "string" && pkg.name) appName = pkg.name;
  } catch { /* no package.json: directory name is the app name */ }

  const found: { path: string; absPath: string }[] = [];
  walk(appPath, "", found);
  found.sort((a, b) => (a.path < b.path ? -1 : 1));

  const files: ScannedFile[] = [];
  let components = 0, procedures = 0;
  for (const f of found) {
    const source = readFileSync(f.absPath, "utf8");
    const ext = f.path.slice(f.path.lastIndexOf("."));
    files.push({
      path: f.path, absPath: f.absPath, ext,
      bytes: Buffer.byteLength(source),
      lines: source === "" ? 0 : source.split("\n").length,
      sha256: sha256(source), source,
    });
    if (ext === ".tsx")
      components += (source.match(/(?:export\s+)?(?:default\s+)?function\s+[A-Z]\w*/g) ?? []).length
        + (source.match(/(?:export\s+)?const\s+[A-Z]\w*\s*(?::[^=]+)?=\s*(?:\(|function)/g) ?? []).length;
    procedures += (source.match(/\b(?:protectedProcedure|publicProcedure)\b/g) ?? []).length;
  }

  const sourceHash = sha256(files.map((f) => `${f.path}\0${f.sha256}`).join("\n"));
  return {
    appPath, appName, files, sourceHash,
    counts: {
      ts: files.filter((f) => f.ext !== ".tsx" && f.ext !== ".css").length,
      tsx: files.filter((f) => f.ext === ".tsx").length,
      css: files.filter((f) => f.ext === ".css").length,
      total: files.length,
      lines: files.reduce((n, f) => n + f.lines, 0),
    },
    estimates: { components, procedures },
  };
}

/** Porcelain git status, or null when appPath is not a git work tree.
 *  `git status` is read-only; this is the before/after proof. */
export function gitStatus(appPath: string): string | null {
  const r = spawnSync("git", ["-C", appPath, "status", "--porcelain=v1"], {
    encoding: "utf8", timeout: 60_000,
  });
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}

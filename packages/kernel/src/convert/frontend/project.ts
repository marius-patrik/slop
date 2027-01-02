// Project loader: discover files, lower them in a worker pool with a
// per-file watchdog, aggregate the bundle + loss statistics.
import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { cpus } from "node:os";
import { join, relative } from "node:path";
import {
  CONVERT_SCHEMA, type ComponentIndex, type ConvertBundle, type ConvertStats,
  type FunctionIndex, type Loss, type Module,
} from "../../ir";
import { lowerModule, parseCss, resolveImportedClassConsts, resolveUnknownClasses, type CssClassTable, type CssSelectorRule } from "./lower";
import { loadAliases, makeResolver } from "./resolve";

export type ConvertOptions = {
  /** collect full module IR (bundle). false = statistics/losses only. */
  collect?: boolean;
  /** per-file watchdog; a file exceeding it becomes a named T2 loss */
  timeoutMs?: number;
  workers?: number;
  extensions?: string[];
  /** use `git ls-files` when root is a git repo (default true) */
  trackedOnly?: boolean;
  exclude?: RegExp[];
  onProgress?: (done: number, total: number) => void;
};

const DEFAULT_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next",
  "coverage", ".turbo", "out", "target"]);

export function discoverFiles(root: string, opts: ConvertOptions = {}): string[] {
  const exts = opts.extensions ?? DEFAULT_EXTS;
  const keep = (f: string) => exts.some((e) => f.endsWith(e)) &&
    !(opts.exclude ?? []).some((re) => re.test(f));
  if ((opts.trackedOnly ?? true) && existsSync(join(root, ".git"))) {
    try {
      return execSync("git ls-files", { cwd: root, encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024 }).split("\n").filter(Boolean).filter(keep).sort();
    } catch { /* fall through to walk */ }
  }
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(join(dir, e.name)); }
      else if (e.isFile()) {
        const rel = relative(root, join(dir, e.name)).split("\\").join("/");
        if (keep(rel)) out.push(rel);
      }
    }
  };
  walk(root);
  return out.sort();
}

type FileResult = {
  file: string; module?: Module; components: ComponentIndex[];
  functions: FunctionIndex[]; losses: Loss[]; lineCount: number;
};

function timeoutResult(file: string, ms: number): FileResult {
  return { file, components: [], functions: [], lineCount: 0,
    losses: [{ tier: "T2", construct: "convert/timeout", file, line: 1,
      message: `lowering exceeded ${ms}ms per-file watchdog; file skipped, conversion continued` }] };
}

/** App CSS: simple class rules + custom properties, so custom classes
 *  (dockflow-*, as-*) and var() resolve from the app's own stylesheet. */
/** Tracked app CSS files (the scanned set side-effect stylesheet
 *  imports are checked against). */
export function scanAppCssFiles(root: string): string[] {
  try {
    return execSync('git ls-files "*.css"', { cwd: root,
      encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      .split("\n").filter(Boolean);
  } catch { return []; /* not a git repo: no app CSS */ }
}

export function scanAppCss(root: string):
    { cssClasses: CssClassTable; cssVars: Record<string, string>;
      cssSelectorRules: CssSelectorRule[]; cssFiles: string[] } {
  const cssClasses: CssClassTable = {};
  const cssSelectorRules: CssSelectorRule[] = [];
  const cssVars: Record<string, string> = {};
  const darkVars: Record<string, string> = {};
  const cssFiles = scanAppCssFiles(root);
  for (const f of cssFiles) {
    try {
      const parsed = parseCss(readFileSync(join(root, f), "utf8"));
      for (const [k, v] of Object.entries(parsed.classes)) {
        const entry = cssClasses[k] ??= { decls: [], variantDecls: [] };
        entry.decls.push(...v.decls);
        entry.variantDecls.push(...v.variantDecls);
      }
      Object.assign(cssVars, parsed.vars);
      Object.assign(darkVars, parsed.darkVars);
      cssSelectorRules.push(...parsed.selectorRules);
    } catch { /* unreadable css: classes stay unknown losses */ }
  }
  // Surfaces render the dark theme: .dark definitions override the
  // :root defaults regardless of stylesheet order.
  Object.assign(cssVars, darkVars);
  return { cssClasses, cssVars, cssSelectorRules, cssFiles };
}

async function runPool(root: string, files: string[],
                       opts: ConvertOptions): Promise<FileResult[]> {
  const timeoutMs = opts.timeoutMs ?? 15000;
  const nWorkers = Math.max(1, Math.min(opts.workers ?? (Number(process.env.SLOP_WORKERS) || cpus().length), 16, files.length));
  const css = scanAppCss(root);
  const aliases = loadAliases(root);
  const results: FileResult[] = new Array(files.length);
  let next = 0, done = 0;

  await new Promise<void>((resolveAll) => {
    let alive = 0;
    const spawn = () => {
      const worker = new Worker(new URL("./worker.ts", import.meta.url).href);
      alive++;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let current = -1;
      const assign = () => {
        if (next >= files.length) { worker.terminate(); if (--alive === 0) resolveAll(); return; }
        current = next++;
        worker.postMessage({ type: "file", file: files[current], collect: !!opts.collect });
        timer = setTimeout(() => {
          results[current] = timeoutResult(files[current]!, timeoutMs);
          done++; opts.onProgress?.(done, files.length);
          worker.terminate(); alive--;
          if (next < files.length) spawn();
          else if (alive === 0) resolveAll();
        }, timeoutMs);
      };
      worker.onmessage = (e: MessageEvent) => {
        const msg = e.data;
        if (msg.type === "ready") { assign(); return; }
        clearTimeout(timer);
        if (msg.type === "done") {
          results[current] = { file: msg.file, module: msg.module,
            components: msg.components, functions: msg.functions,
            losses: msg.losses, lineCount: msg.lineCount };
        } else {
          results[current] = { file: files[current]!, components: [], functions: [],
            lineCount: 0, losses: [{ tier: "T2", construct: "convert/crash",
              file: files[current]!, line: 1, message: String(msg.message) }] };
        }
        done++; opts.onProgress?.(done, files.length);
        assign();
      };
      worker.onerror = () => {
        clearTimeout(timer);
        if (current >= 0 && !results[current]) {
          results[current] = timeoutResult(files[current]!, timeoutMs);
          done++; opts.onProgress?.(done, files.length);
        }
        alive--;
        if (next < files.length) spawn();
        else if (alive === 0) resolveAll();
      };
      worker.postMessage({ type: "init", root, aliases, css });
    };
    for (let i = 0; i < nWorkers; i++) spawn();
    if (files.length === 0) resolveAll();
  });
  return results;
}

/** In-process variant for tests and small inputs (no watchdog). */
export function convertSource(id: string, source: string) {
  return lowerModule(id, source, () => ({ resolved: null, kind: "host" as const }));
}

export async function convertProject(root: string,
                                     opts: ConvertOptions = {}): Promise<ConvertBundle> {
  const t0 = performance.now();
  const files = discoverFiles(root, opts);
  const results = await runPool(root, files, opts);
  if (opts.collect) {
    const modules = results.map((r) => r.module).filter(Boolean) as Module[];
    // Imported const class strings merge into decls; any opaque remainder
    // stays a classExpr for the runtime table, not a loss.
    resolveImportedClassConsts(modules);
    resolveUnknownClasses(modules);
  }

  const losses: Loss[] = [];
  const byConstruct = new Map<string, { construct: string; tier: string;
    files: Set<string>; occurrences: number }>();
  let filesZeroT2 = 0, filesZeroLoss = 0;
  for (const r of results) {
    if (!r.losses.some((l) => l.tier === "T2")) filesZeroT2++;
    if (r.losses.length === 0) filesZeroLoss++;
    for (const l of r.losses) {
      losses.push(l);
      const key = `${l.tier}|${l.construct}`;
      const e = byConstruct.get(key) ?? { construct: l.construct, tier: l.tier,
        files: new Set<string>(), occurrences: 0 };
      e.files.add(l.file); e.occurrences++;
      byConstruct.set(key, e);
    }
  }
  const stats: ConvertStats = {
    files: files.length, filesZeroT2, filesZeroLoss,
    ms: Math.round(performance.now() - t0),
    lossesByConstruct: [...byConstruct.values()]
      .map((e) => ({ construct: e.construct, tier: e.tier,
        files: e.files.size, occurrences: e.occurrences }))
      .sort((a, b) => b.files - a.files),
  };
  return {
    schema: CONVERT_SCHEMA, root,
    modules: opts.collect ? results.map((r) => r.module ?? {
      id: r.file, imports: [], exports: [], types: [], body: [],
      losses: r.losses, lineCount: r.lineCount }) : [],
    components: results.flatMap((r) => r.components),
    functions: results.flatMap((r) => r.functions),
    procedures: [], losses, stats,
  };
}

export { loadAliases, makeResolver };
export function readModuleSource(root: string, file: string): string {
  return readFileSync(join(root, file), "utf8");
}

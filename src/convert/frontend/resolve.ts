// Import resolution: relative paths, tsconfig path aliases, host packages.
// Resolution is existence-checked against the conversion root (read-only).
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve as pathResolve } from "node:path";
import type { ModuleImport } from "../ir";
import type { ImportResolver } from "./lower";

export type Aliases = Record<string, string[]>;

const EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];

function stripJsonc(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
    .replace(/,\s*([}\]])/g, "$1");
}

/** Read compilerOptions.paths from root tsconfig.json (and one level of
 *  extends). Missing/broken config yields no aliases, never a throw. */
export function loadAliases(root: string): Aliases {
  const read = (file: string, depth: number): Aliases => {
    if (depth > 3 || !existsSync(file)) return {};
    try {
      const cfg = JSON.parse(stripJsonc(readFileSync(file, "utf8")));
      const base: Aliases = cfg.extends
        ? read(pathResolve(dirname(file), cfg.extends.endsWith(".json")
            ? cfg.extends : cfg.extends + ".json"), depth + 1)
        : {};
      const paths = cfg.compilerOptions?.paths ?? {};
      const baseUrl = cfg.compilerOptions?.baseUrl ?? ".";
      const out: Aliases = { ...base };
      for (const [k, v] of Object.entries(paths))
        out[k] = (v as string[]).map((p) =>
          relative(root, pathResolve(dirname(file), baseUrl, p)));
      return out;
    } catch { return {}; }
  };
  return read(join(root, "tsconfig.json"), 0);
}

function tryFile(root: string, relNoExt: string): string | null {
  const candidates = [relNoExt, ...EXTS.map((e) => relNoExt + e),
    ...EXTS.map((e) => join(relNoExt, "index" + e))];
  // TS ESM style: "./foo.js" meaning foo.ts
  if (/\.(js|jsx|mjs|cjs)$/.test(relNoExt))
    candidates.unshift(relNoExt.replace(/\.(js|jsx|mjs|cjs)$/, ".ts"),
      relNoExt.replace(/\.(js|jsx|mjs|cjs)$/, ".tsx"));
  for (const c of candidates) {
    const abs = pathResolve(root, c);
    if (existsSync(abs)) return relative(root, abs).split("\\").join("/");
  }
  return null;
}

export function makeResolver(root: string, aliases: Aliases): ImportResolver {
  const aliasEntries = Object.entries(aliases)
    .sort((a, b) => b[0].length - a[0].length);
  return (source, fromFile) => {
    if (source.startsWith(".") || source.startsWith("/")) {
      const rel = source.startsWith("/")
        ? source.slice(1)
        : relative(root, pathResolve(root, dirname(fromFile), source));
      const hit = tryFile(root, rel);
      return hit ? { resolved: hit, kind: "module" as const }
                 : { resolved: null, kind: "unresolved" as const };
    }
    for (const [pattern, targets] of aliasEntries) {
      const star = pattern.indexOf("*");
      let rest: string | null = null;
      if (star === -1) { if (source === pattern) rest = ""; }
      else if (source.startsWith(pattern.slice(0, star)) &&
               source.endsWith(pattern.slice(star + 1)))
        rest = source.slice(star, source.length - (pattern.length - star - 1));
      if (rest === null) continue;
      for (const t of targets) {
        const hit = tryFile(root, t.replace("*", rest));
        if (hit) return { resolved: hit, kind: "module" as const };
      }
      return { resolved: null, kind: "unresolved" as const };
    }
    return { resolved: null, kind: "host" as const };
  };
}

export type { ModuleImport };

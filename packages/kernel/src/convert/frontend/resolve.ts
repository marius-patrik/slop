// Import resolution: relative paths, tsconfig path aliases, host packages.
// Resolution is existence-checked against the conversion root (read-only).
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve as pathResolve } from "node:path";
import type { ModuleImport } from "../../ir";
import type { ImportResolver } from "./lower";

export type Aliases = Record<string, string[]>;

const EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json", ".yaml", ".yml"];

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
    // Must be a file: the extensionless candidate otherwise matches a
    // directory (e.g. "@/components/PinnedApps" -> the PinnedApps/ dir
    // instead of PinnedApps.tsx), breaking every re-export through it.
    if (existsSync(abs) && statSync(abs).isFile())
      return relative(root, abs).split("\\").join("/");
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

/** Side-effect stylesheet reader: resolves a CSS import specifier to
 *  the file a bundler would load — relative/alias paths in the app,
 *  bare specifiers through node_modules walking up from the
 *  importing file to the conversion root (monorepo hoisting).
 *  Returns the app-relative path and text, or null when no such
 *  file exists (the import then keeps its named asset loss).
 *  Read-only; paths escaping the root are refused. */
export type AssetCssReader = (source: string, fromFile: string) =>
  { path: string; text: string } | null;

export function makeAssetCssReader(root: string,
    aliases: Aliases): AssetCssReader {
  const aliasEntries = Object.entries(aliases)
    .sort((a, b) => b[0].length - a[0].length);
  const read = (rel: string) => {
    const abs = pathResolve(root, rel);
    const inside = relative(root, abs);
    if (inside.startsWith("..")) return null;
    try {
      if (!statSync(abs).isFile()) return null;
      return { path: inside.split("\\").join("/"),
        text: readFileSync(abs, "utf8") };
    } catch { return null; }
  };
  return (source, fromFile) => {
    if (source.startsWith(".") || source.startsWith("/"))
      return read(source.startsWith("/")
        ? source.slice(1)
        : relative(root, pathResolve(root, dirname(fromFile), source)));
    for (const [pattern, targets] of aliasEntries) {
      const star = pattern.indexOf("*");
      let rest: string | null = null;
      if (star === -1) { if (source === pattern) rest = ""; }
      else if (source.startsWith(pattern.slice(0, star)) &&
               source.endsWith(pattern.slice(star + 1)))
        rest = source.slice(star, source.length - (pattern.length - star - 1));
      if (rest === null) continue;
      for (const t of targets) {
        const hit = read(t.replace("*", rest));
        if (hit) return hit;
      }
      return null;
    }
    // Bare specifier: node_modules from the importing file's
    // directory up to the root, like Node/bundler resolution.
    let dir = dirname(fromFile);
    for (;;) {
      const hit = read(join(dir, "node_modules", source));
      if (hit) return hit;
      if (dir === "." || dir === "") break;
      dir = dirname(dir);
    }
    return null;
  };
}

/** Resolve an import/re-export specifier to a module id using only the
 *  known module set (no filesystem). Used for re-export chains
 *  (`export * from '@dockflow/lib/...'`, barrel files) where the module
 *  exports list carries the raw specifier. Relative specifiers resolve
 *  exactly; alias/workspace specifiers resolve by trying the conventional
 *  roots (packages/<name>/src, plugins/<name>, <name>/src, client src for
 *  "@/") and then a unique suffix match. Ambiguous suffix = null, never a
 *  guess. */
export function resolveSpecifierToModule(
  source: string, fromFile: string, moduleIds: Set<string>,
): string | null {
  const tryCandidates = (base: string): string | null => {
    const clean = base.replace(/^\.\//, "").replace(/\/$/, "");
    const cands = [clean, ...EXTS.map((e) => clean + e),
      ...EXTS.map((e) => `${clean}/index${e}`)];
    if (/\.(js|jsx|mjs|cjs)$/.test(clean))
      cands.unshift(clean.replace(/\.(js|jsx|mjs|cjs)$/, ".ts"),
        clean.replace(/\.(js|jsx|mjs|cjs)$/, ".tsx"));
    for (const c of cands) if (moduleIds.has(c)) return c;
    return null;
  };
  if (source.startsWith(".")) {
    const parts = dirname(fromFile).split("/").filter((p) => p && p !== ".");
    for (const seg of source.split("/")) {
      if (seg === "." || seg === "") continue;
      if (seg === "..") parts.pop();
      else parts.push(seg);
    }
    return tryCandidates(parts.join("/"));
  }
  if (source.startsWith("/")) return tryCandidates(source.slice(1));
  const roots: string[] = [];
  if (source.startsWith("@/"))
    roots.push(`packages/client/src/${source.slice(2)}`, `src/${source.slice(2)}`);
  const scoped = source.match(/^@([^/]+)\/([^/]+)\/(.+)$/);
  if (scoped) {
    const [, scope, name, rest] = scoped as unknown as string[];
    roots.push(
      `packages/${name}/src/${rest}`,
      `plugins/${name.replace(/^plugin-/, "")}/${rest}`,
      `plugins/${name}/${rest}`,
      `${scope}/${name}/src/${rest}`,
      `packages/${scope}-${name}/src/${rest}`,
    );
  }
  const bare = source.match(/^([^@/][^/]*)\/(.+)$/);
  if (bare) roots.push(`packages/${bare[1]}/src/${bare[2]}`,
    `${bare[1]}/src/${bare[2]}`);
  for (const r of roots) {
    const hit = tryCandidates(r);
    if (hit) return hit;
  }
  // Unique suffix match on the specifier path (barrel/alias last resort).
  const suffix = source.replace(/^@[^/]+\//, "").replace(/^@\//, "");
  const matches = [...moduleIds].filter((id) =>
    EXTS.some((e) => id.endsWith(`/${suffix}${e}`)) ||
    EXTS.some((e) => id.endsWith(`/${suffix}/index${e}`)));
  return matches.length === 1 ? matches[0]! : null;
}

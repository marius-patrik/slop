// Transitive child-component closure: the one definition both the
// proof crate and the full-shell crate emit from. Following only
// imports used as JSX tags (plus re-export chains from included
// barrels) keeps unrelated modules out; a child component outside
// the emission set would render as a placeholder.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ComponentIndex, Module } from "../../ir";
import { loadAliases, makeAssetCssReader, makeResolver } from "../frontend/resolve";
import { lowerModule, type CssClassTable } from "../frontend/lower";

export type Closure = {
  modules: Module[];
  components: ComponentIndex[];
  /** module ids included, in discovery order */
  files: string[];
  /** entry files that could not be read */
  missing: string[];
  /** true when the module cap stopped the walk (closure incomplete) */
  capped: boolean;
};

export function componentClosure(
  appPath: string, entryFiles: string[], maxModules = 600,
  opts: { cssClasses?: CssClassTable;
    cssVars?: Record<string, string>; cssFiles?: string[] } = {},
): Closure {
  const aliases = loadAliases(appPath);
  const resolver = makeResolver(appPath, aliases);
  const lowerOpts = { ...opts,
    assetCss: makeAssetCssReader(appPath, aliases) };
  const modules: Module[] = [], components: ComponentIndex[] = [];
  const files: string[] = [], missing: string[] = [];
  const seen = new Set<string>();
  const queue = [...entryFiles];
  let capped = false;
  while (queue.length) {
    if (seen.size >= maxModules) { capped = true; break; }
    const f = queue.shift()!;
    if (seen.has(f)) continue;
    seen.add(f);
    let src: string;
    try { src = readFileSync(join(appPath, f), "utf8"); }
    catch { missing.push(f); continue; }
    files.push(f);
    const r = lowerModule(f, src, resolver, lowerOpts);
    modules.push(r.module); components.push(...r.components);
    const tags = new Set<string>();
    const scan = (x: unknown): void => {
      if (!x || typeof x !== "object") return;
      const o = x as Record<string, unknown>;
      if (o.k === "jsx") {
        const tag = o.tag as
          | string
          | { k?: string; object?: { k?: string; name?: string } }
          | undefined;
        const t = typeof tag === "string" ? tag
          : tag?.k === "member" && tag.object?.k === "name"
            ? tag.object.name : null;
        if (t) tags.add(t);
      }
      for (const v of Object.values(o))
        if (Array.isArray(v)) v.forEach(scan); else scan(v);
    };
    scan(r.module.body);
    for (const imp of r.module.imports)
      if (imp.resolved && imp.bindings.some((b) => tags.has(b.local))
          && !seen.has(imp.resolved)) queue.push(imp.resolved);
    // Literal dynamic import() targets are real dependencies too:
    // a React.lazy component (const RepoSelector = lazy(() =>
    // import(".../RepoSelector"))) is used as a JSX tag but never
    // statically imported, so tag-following alone left it out of the
    // closure and it rendered as nothing (the titlebar repo label
    // missing entirely). Same literal-specifier scan the shell
    // emitter uses for the wf1 closure.
    for (const m of src.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const t = resolver(m[1]!, f);
      if (t.resolved && !seen.has(t.resolved)) queue.push(t.resolved);
    }
    for (const e of r.module.exports)
      if (e.from) {
        const t = resolver(e.from, f);
        if (t.resolved && !seen.has(t.resolved)) queue.push(t.resolved);
      }
  }
  return { modules, components, files, missing, capped };
}

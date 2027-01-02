// Resolve a component's import of a Workflow 1 function/value to the real
// emitted Rust item in the functions crate (crate::wf1::...), following
// re-export chains to the origin module — the same resolution Workflow 1
// itself uses for imports, so call sites and definitions cannot drift.
// Anything that cannot resolve to a real wf1 item returns a named reason;
// the caller keeps a stub for exactly those and counts them.
import type { Module } from "../../ir";
import { sanitizeIdent } from "../aot/emit";
import { isCopyFile, isEmitFile, moduleRustPath } from "../aot/functions";
import { moduleInfoOf, type ModuleInfo } from "../aot/module-info";

export type Wf1Resolution =
  | { target: string; origin: string; local: string; host?: string;
      /** module-level `let`/`var`: Rust path of the shared mutex
       *  static, so component assignment writes the same cell wf1
       *  functions read/write (`__rt_mutex_set(&<mutex>, v)`) */
      mutex?: string }
  | { reason: string };

export type Wf1Resolver = (moduleId: string, imported: string) => Wf1Resolution;

export function buildWf1Resolver(modules: Module[]): Wf1Resolver {
  const infos = new Map<string, ModuleInfo>();
  for (const m of modules) infos.set(m.id, moduleInfoOf(m));
  const emitIds = new Set(modules
    .map((m) => m.id.replace(/\.(tsx?|mts|cts|jsx?|mjs|cjs)$/, "")));

  const fromTarget = (info: ModuleInfo, source: string,
      fromResolved?: string | null): string | null => {
    if (fromResolved) return fromResolved;
    for (const imp of info.imports)
      if (imp.source === source && imp.resolved) return imp.resolved;
    // Relative fallback for bundles lowered before fromResolved existed.
    if (source.startsWith(".")) {
      const dir = info.id.split("/").slice(0, -1);
      for (const seg of source.split("/")) {
        if (seg === "..") dir.pop();
        else if (seg !== ".") dir.push(seg);
      }
      const base = dir.join("/");
      for (const cand of [base, ...[".ts", ".tsx", ".js", ".jsx"]
          .flatMap((e) => [base + e, `${base}/index${e}`])])
        if (infos.has(cand)) return cand;
    }
    return null;
  };

  const resolveExport = (moduleId: string, name: string, depth = 0):
    { moduleId: string; local: string; host?: string } | { reason: string } => {
    if (depth > 10) return { reason: `re-export chain too deep at ${moduleId}#${name}` };
    const info = infos.get(moduleId);
    if (!info) return { reason: `module ${moduleId} not in conversion index` };
    if (!isEmitFile(moduleId) && !isCopyFile(moduleId))
      return { reason: `${moduleId} is not emitted by Workflow 1` };
    const exp = info.exports.get(name);
    if (!exp) {
      // Module-level non-exported declaration referenced from a component
      // in the same module: Workflow 1 emits it as a pub item, so it
      // resolves directly (no export entry exists to follow).
      if (info.declKinds.has(name)) return { moduleId, local: name };
      for (const star of info.exports.values()) {
        if (!star.from || star.local !== "*") continue;
        const target = fromTarget(info, star.from, star.fromResolved);
        if (!target) continue;
        const inner = resolveExport(target, name, depth + 1);
        if ("moduleId" in inner) return inner;
      }
      // Module-local declaration (not exported): components in the
      // same module reference it by bare name.
      if (info.declKinds.has(name)) return { moduleId, local: name };
      return { reason: `export ${name} not found in ${moduleId}` };
    }
    if (!exp.from) {
      // import { X } from '...'; export { X }; — follow the import.
      for (const imp of info.imports) {
        const b = imp.bindings.find((x) => x.local === exp.local && !x.typeOnly);
        if (!b) continue;
        if (imp.resolved) {
          const inner = resolveExport(imp.resolved, b.imported, depth + 1);
          if ("moduleId" in inner) return inner;
        } else if (!info.declKinds.has(exp.local)) {
          // Import-then-export of a host package (i18n, TextLayer):
          // the value is the host binding itself, named as such.
          return { moduleId, local: exp.local,
            host: `${imp.source}.${b.imported}` };
        }
      }
      return { moduleId, local: exp.local };
    }
    const target = fromTarget(info, exp.from, exp.fromResolved);
    if (!target)
      return { reason: `re-export source '${exp.from}' of ${moduleId} unresolved` };
    return resolveExport(target, exp.local === "*" ? name : exp.local, depth + 1);
  };

  return (moduleId, imported) => {
    if (imported === "*")
      return { reason: `namespace import of ${moduleId} has no single wf1 item` };
    const r = resolveExport(moduleId, imported);
    if ("reason" in r) return r;
    if (r.host)
      return { target: `host(${JSON.stringify(r.host)})`,
        origin: r.moduleId, local: r.local, host: r.host };
    const info = infos.get(r.moduleId)!;
    const kind = info.declKinds.get(r.local);
    if (!kind)
      return { reason: `${r.moduleId}#${r.local} has no emitted declaration (type-only or erased)` };
    const path = moduleRustPath(r.moduleId, emitIds).replace(/^crate::/, "crate::wf1::");
    const member = sanitizeIdent(r.local);
    const target = kind === "class"
      ? `(*${path}::__class_${member}).clone()`
      : kind === "fn"
      ? `Value::func(|__a: &[Value]| ${path}::${member}(__a))`
      : kind === "mutex"
        ? `__rt_mutex_get(&${path}::${member})`
        : `(*${path}::${member}).clone()`;
    return { target, origin: r.moduleId, local: r.local,
      ...(kind === "mutex" ? { mutex: `${path}::${member}` } : {}) };
  };
}

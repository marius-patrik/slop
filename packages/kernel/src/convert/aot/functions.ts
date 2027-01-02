// Workflow 1 driver library: TS functions -> Rust source tree.
//
// Given an app path (read-only) and an output dir, emits a mirrored tree:
// every .ts/.js module becomes a .rs module in one Cargo crate, .tsx/.jsx
// components are copied unchanged, external packages become named
// host-binding stub modules, and every exported function registers once in
// __slop::registry (the single registry axum API / MCP / clap derive from).
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import type { Expr, Loss, Module, Param, Stmt } from "../../ir";
import { discoverFiles, scanAppCssFiles } from "../frontend/project";
import { lowerModule } from "../frontend/lower";
import { loadAliases, makeAssetCssReader, makeResolver } from "../frontend/resolve";
import {
  analyzeCellsStmts, bindPattern, emitExpr, emitFnBody, emitImportValue,
  emitInterface,
  emitNamespaceBody, emitStmts, emitTypedWrapper, identLocal,
  loss, makeEnv, rustStr, sanitizeIdent, sanitizeMod, schemaForType,
  type EmitEnv, type ExportKind, type GlobalIndex, type ImportRef,
} from "./emit";
import { VALUE_SOURCE } from "./value";
import { hostSymbolTier } from "../host";
import { extractIcons } from "../host-icons";
import {
  collectPatternNames, deserializeInfo, moduleInfoOf,
  type ModuleInfo,
} from "./module-info";
import { cpus } from "node:os";

export type ConvertFunctionsOptions = {
  /** only convert files matching this (still indexes the whole tree) */
  include?: RegExp;
  /** only convert exactly these files (set lookup; a regex built from
   *  thousands of paths is quadratic against the whole tree) */
  includeFiles?: ReadonlySet<string>;
  /** cap emitted .ts modules (proof/scale runs) */
  limit?: number;
  /** path to surface-node crate (canonical Value carries Node variant) */
  surfaceNodePath?: string;
  /** split into per-package crates (SCC-condensed: cyclic package groups
   *  merge into one crate, since Rust crates cannot cycle) + slop-rt */
  splitCrates?: boolean;
  /** cap modules per crate: a group crate over the cap is partitioned
   *  along module-level SCCs (DockFlow's largest is 9 modules; the
   *  15,393-module giant is a package-group artefact) into
   *  topo-ordered bins, so crate deps stay a DAG and every reference
   *  stays a direct path — no indirection, root facade unchanged. */
  maxModulesPerCrate?: number;
  /** also cap total source bytes per crate: module count alone let a
   *  48MB bin through (rustc SIGKILL at 2.9GB RSS); bytes bound the
   *  AST/HIR rustc must hold. */
  maxSourceBytesPerCrate?: number;
  onProgress?: (done: number, total: number) => void;
  /** Canonical procedure registry rows (server extraction). Wired into
   *  the same generated registry module as function entries: dispatch
   *  resolves each id inside the converted router value. */
  procedures?: {
    id: string; kind: string; auth: string; description?: string | null;
    inputSchema?: unknown; effects?: string[]; module: string;
  }[];
  /** Converted router value holding every handler. */
  router?: { module: string; export: string };
};

export type ConvertFunctionsResult = {
  outDir: string;
  modulesEmitted: number;
  /** .tsx modules also emitted (helper/hook exports components import) */
  tsxModulesEmitted: number;
  componentsCopied: number;
  functionsRegistered: number;
  proceduresRegistered: number;
  typedWrappers: number;
  interfacesEmitted: number;
  hostPackages: { source: string; symbols: string[] }[];
  /** split-crate layout when opts.splitCrates (name, groups, modules) */
  crates?: { name: string; groups: string[]; modules: number }[];
  losses: Loss[];
  lossesByConstruct: { construct: string; tier: string; files: number; occurrences: number }[];
  ms: number;
};

const EMIT_EXTS = [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json",
  ".yaml", ".yml", ".toml", ".md", ".txt"];
const COPY_EXTS = [".tsx", ".jsx"];

export function isEmitFile(f: string): boolean {
  return EMIT_EXTS.some((e) => f.endsWith(e)) && !f.endsWith(".d.ts");
}
export function isCopyFile(f: string): boolean {
  return COPY_EXTS.some((e) => f.endsWith(e));
}

/** module id -> Rust path segments under crate:: (mirrored tree). */
export function moduleSegments(id: string): string[] {
  const noExt = id.replace(/\.(tsx?|mts|cts|jsx?|mjs|cjs|json|yaml|yml|toml|md|txt)$/, "");
  return noExt.split("/").map(sanitizeMod);
}
export function moduleRustPath(id: string,
    emitModuleIds?: Set<string>): string {
  const segs = moduleSegments(id);
  // foo.ts + foo/ sibling: children live under foo_children in the
  // module tree (emitLibTree), so paths through foo must say so.
  const raw = id.replace(/\.(tsx?|mts|cts|jsx?|mjs|cjs|json|yaml|yml|toml|md|txt)$/, "").split("/");
  for (let i = 0; i < segs.length - 1; i++)
    if (emitModuleIds?.has(raw.slice(0, i + 1).join("/")))
      segs[i] = segs[i] + "_children";
  return "crate::" + segs.map((seg) => sanitizeIdent(seg)).join("::");
}
export function hostModuleName(source: string): string {
  return sanitizeMod(source.replace(/^@/, "").replace(/[^A-Za-z0-9]+/g, "_"));
}
export function hostRustPath(source: string): string {
  return `crate::__slop::host::${hostModuleName(source)}`;
}

export async function convertFunctions(
  appPath: string, outDir: string, opts: ConvertFunctionsOptions = {},
): Promise<ConvertFunctionsResult> {
  const t0 = performance.now();
  const allFiles = discoverFiles(appPath, {
    extensions: [...EMIT_EXTS, ...COPY_EXTS] });
  const emitFilesAll = allFiles.filter(isEmitFile);
  const copyFiles = allFiles.filter(isCopyFile);
  const aliases = loadAliases(appPath);
  const resolver = makeResolver(appPath, aliases);
  // Side-effect stylesheet imports resolve as data (app scan /
  // node_modules), same as the frontend pipeline — not asset losses.
  const lowerOpts = { cssFiles: scanAppCssFiles(appPath),
    assetCss: makeAssetCssReader(appPath, aliases) };
  const lower = (file: string): Module =>
    lowerModule(file, readFileSync(join(appPath, file), "utf8"),
      resolver, lowerOpts).module;

  // Pass 1: index exports/decl kinds/imports for the whole tree, in a
  // worker pool (full IR is discarded; only ModuleInfo crosses back).
  const infos = await indexTree(appPath, [...emitFilesAll, ...copyFiles]);

  // Resolve export kind through re-export chains.
  const resolveExport = (moduleId: string, name: string, depth = 0):
    { kind: ExportKind; moduleId: string; local: string;
      host?: { source: string; imported: string } } | null => {
    if (depth > 10) return null;
    const info = infos.get(moduleId);
    const exp = info?.exports.get(name);
    if (!info) return null;
    if (!exp) {
      // export * from '...' — the name is not listed locally.
      for (const star of info.exports.values()) {
        if (!star.from || star.local !== "*") continue;
        const target = resolver(star.from, moduleId);
        if (!target.resolved) continue;
        const inner = resolveExport(target.resolved, name, depth + 1);
        if (inner) return inner;
      }
      return null;
    }
    if (!exp.from) {
      // import { X } from '...'; export { X }; — follow the import.
      for (const imp of info.imports) {
        const b = imp.bindings.find((x) => x.local === exp.local && !x.typeOnly);
        if (!b) continue;
        if (imp.resolved) {
          const inner = resolveExport(imp.resolved, b.imported, depth + 1);
          if (inner) return inner;
        } else if (!info.declKinds.has(exp.local)) {
          // Import-then-export of a host package (export default i18n
          // from 'i18next'): the value is the host binding itself.
          // Emitting module::local here referenced a non-existent item.
          return { kind: exp.kind, moduleId, local: exp.local,
            host: { source: imp.source, imported: b.imported } };
        }
      }
      // Fallback item is the EXPORTED name: emitModule emits
      // `pub static __default` for export default <expr> (incl. a host
      // import like `export default i18n`) and `pub use local as
      // exported` / import-then-export statics under the exported
      // name. The local name may not exist as an item at all.
      if (name === "default")
        return { kind: info.declKinds.get("__default") ?? "value",
          moduleId, local: "__default" };
      return { kind: exp.kind, moduleId, local: name };
    }
    // export * as ns from '...': the barrel module itself emits the
    // namespace object static under the exported name.
    if (exp.local === "*" && !name.startsWith("*:"))
      return { kind: "value", moduleId, local: name };
    const target = resolver(exp.from, moduleId);
    if (target.resolved) {
      const inner = resolveExport(target.resolved, exp.local, depth + 1);
      if (inner) return inner;
    }
    // Unresolved re-export source (host package): emitModule emits
    // the host value under the exported name.
    return { kind: "value", moduleId,
      local: name === "default" ? "__default" : name };
  };

  // Every name a module exports, expanding `export * from '...'`
  // transitively: explicit exports shadow star names, `default`
  // never crosses a star, and a name offered by two stars with
  // different origins is ambiguous and excluded (JS semantics).
  // Namespace member resolution used to iterate only the target's
  // own export keys, so every star-re-exported member was an
  // unknown-export loss.
  const exportNamesOf = (moduleId: string, seen = new Set<string>()):
      string[] => {
    if (seen.has(moduleId)) return [];
    seen.add(moduleId);
    const info = infos.get(moduleId);
    if (!info) return [];
    const explicit = [...info.exports.keys()]
      .filter((k) => !k.startsWith("*:"));
    const offered = new Map<string, string>();
    const ambiguous = new Set<string>();
    for (const star of info.exports.values()) {
      if (!star.from || star.local !== "*") continue;
      // export * as ns is an explicit name, not a star expansion.
      const isStar = [...info.exports].some(([k, e]) =>
        e === star && k.startsWith("*:"));
      if (!isStar) continue;
      const target = resolver(star.from, moduleId);
      if (!target.resolved) continue;
      for (const name of exportNamesOf(target.resolved, new Set(seen))) {
        if (name === "default" || explicit.includes(name)) continue;
        const r = resolveExport(target.resolved, name);
        const origin = r ? `${r.moduleId}#${r.local}` : "?";
        const prev = offered.get(name);
        if (prev !== undefined && prev !== origin) ambiguous.add(name);
        else offered.set(name, origin);
      }
    }
    return [...explicit,
      ...[...offered.keys()].filter((n) => !ambiguous.has(n))];
  };
  const exportNamesCache = new Map<string, string[]>();
  const exportNames = (moduleId: string): string[] => {
    let names = exportNamesCache.get(moduleId);
    if (!names) {
      names = exportNamesOf(moduleId);
      exportNamesCache.set(moduleId, names);
    }
    return names;
  };
  // Type-only exports are erased (no Rust item at origin); including
  // them in a namespace object would reference a missing item.
  const isTypeOnlyExport = (r: { moduleId: string; local: string }):
      boolean => {
    const origin = infos.get(r.moduleId);
    if (!origin || origin.declKinds.has(r.local)) return false;
    if (origin.typeNames.has(r.local)) return true;
    const expEntry = origin.exports.get(r.local);
    return !!expEntry && origin.imports.some((imp) =>
      imp.bindings.some((b) => b.local === expEntry.local && b.typeOnly));
  };

  const globalIndex: GlobalIndex = new Map();
  for (const [id, info] of infos) {
    const m = new Map<string, { kind: ExportKind; local: string }>();
    for (const name of info.exports.keys()) {
      const r = resolveExport(id, name);
      if (r) m.set(name, { kind: r.kind, local: r.local });
    }
    globalIndex.set(id, m);
  }

  // .tsx modules emit too: their non-component exports (hooks, helpers)
  // are functions components import; without them those refs stub.
  // Component bodies emit as JSX values here; Workflow 2 owns rendering.
  // The registry below still registers .ts functions only.
  // Data files (json/yaml/toml/md/txt) are modules only when imported;
  // discovering every one in the tree emitted tsconfig.json, READMEs
  // and unimported profiles as Rust modules.
  const imported = new Set<string>();
  for (const info of infos.values()) {
    for (const imp of info.imports)
      if (imp.resolved) imported.add(imp.resolved);
    // Dynamic import() targets are imported too: a data file only
    // reached via import('./x.yaml') is still a module the app loads
    // (theme-stack profiles), not a pending-promise loss.
    for (const spec of info.dynamicImports) {
      const t = resolver(spec, info.id);
      if (t.resolved) imported.add(t.resolved);
    }
  }
  const DATA_EXT = /\.(json|yaml|yml|toml|md|txt)$/;
  let emitFiles = [...emitFilesAll.filter((f) =>
    !DATA_EXT.test(f) || imported.has(f)), ...copyFiles];
  if (opts.includeFiles)
    emitFiles = emitFiles.filter((f) => opts.includeFiles!.has(f));
  else if (opts.include)
    emitFiles = emitFiles.filter((f) => opts.include!.test(f));
  if (opts.limit) emitFiles = emitFiles.slice(0, opts.limit);
  const emitSet = new Set(emitFiles);
  const emitModuleIds = new Set(emitFiles.map((f) =>
    f.replace(/\.(tsx?|mts|cts|jsx?|mjs|cjs|json|yaml|yml|toml|md|txt)$/, "")));

  // Split-crate plan: one crate per package group, merged by strongly
  // connected component (DockFlow packages/client<->lib<->server<->plugins
  // cycle, so they are one crate; acyclic groups split per package).
  const weights = opts.maxSourceBytesPerCrate
    ? new Map(emitFiles.map((f) => {
        try { return [f, statSync(join(appPath, f)).size] as const; }
        catch { return [f, 0] as const; }
      })) : undefined;
  const split = opts.splitCrates
    ? planSplitCrates(emitFiles, infos, emitSet, resolver, opts.maxModulesPerCrate,
        weights, opts.maxSourceBytesPerCrate)
    : null;
  const rustPath = (target: string, fromFile: string): string => {
    if (!split) return moduleRustPath(target, emitModuleIds);
    // Segments are determined by the TARGET crate's lib tree: foo.rs +
    // foo/ siblings become foo + foo_children only when both live in
    // that crate; partitioned across bins each side keeps plain foo.
    const tc = split.crateOf(target), fc = split.crateOf(fromFile);
    const p = moduleRustPath(target, split.moduleIdsOf(tc));
    return tc === fc ? p : p.replace(/^crate/, tc.replace(/-/g, "_"));
  };

  // Host packages + used symbols (from imports of emitted modules, plus
  // namespace member accesses).
  const hostSymbols = new Map<string, Set<string>>();
  const addHost = (source: string, symbol: string) => {
    if (!hostSymbols.has(source)) hostSymbols.set(source, new Set());
    // "*" is not a Rust identifier; namespace imports are __namespace.
    hostSymbols.get(source)!.add(symbol === "*" ? "__namespace" : symbol);
  };
  for (const file of emitFiles) {
    const info = infos.get(file);
    if (!info) continue;
    for (const imp of info.imports) {
      if (imp.kind === "module" && imp.resolved && emitSet.has(imp.resolved)) continue;
      if (imp.kind === "module" && imp.resolved && isCopyFile(imp.resolved)) {
        // Importing a TSX component from a function module: host obligation
        // until Workflow 2 compiles components.
        for (const b of imp.bindings) addHost(imp.resolved, b.imported);
        continue;
      }
      for (const b of imp.bindings) {
        if (b.typeOnly) continue;
        addHost(imp.source, b.imported === "*" ? "__namespace" : b.imported);
      }
      if (imp.sideEffectOnly || imp.bindings.length === 0) addHost(imp.source, "__side_effect");
    }
  }

  // Resolved members of a namespace import / export * as ns target:
  // every exported name (star-expanded) mapped to its origin item,
  // host value, or nested namespace object.
  const namespaceMembers = (targetId: string, source: string,
      fromFile: string, depth = 0): Map<string, ImportRef> => {
    const members = new Map<string, ImportRef>();
    if (depth > 8) return members;
    for (const name of exportNames(targetId)) {
      const exp = infos.get(targetId)?.exports.get(name);
      if (exp?.local === "*" && exp.from) {
        const inner = resolver(exp.from, targetId);
        if (inner.resolved && emitSet.has(inner.resolved)) {
          members.set(name, { path: rustPath(inner.resolved, fromFile),
            imported: "*", kind: "namespace", source: exp.from,
            members: namespaceMembers(inner.resolved, exp.from,
              fromFile, depth + 1) });
        } else {
          members.set(name, { path: hostRustPath(exp.from),
            imported: "__namespace", kind: "host", source: exp.from });
          addHost(exp.from, "__namespace");
        }
        continue;
      }
      const r = resolveExport(targetId, name);
      if (!r) continue;
      if (r.host || !emitSet.has(r.moduleId)) {
        const src = r.host?.source ?? source;
        members.set(name, { path: hostRustPath(src),
          imported: r.host?.imported ?? name, kind: "host", source: src });
        addHost(src, r.host?.imported ?? name);
      } else if (!isTypeOnlyExport(r)) {
        members.set(name, { path: rustPath(r.moduleId, fromFile),
          imported: r.local, kind: r.kind, source });
      }
    }
    return members;
  };

  // Pass 2: emit.
  mkdirSync(join(outDir, "__slop"), { recursive: true });
  const losses: Loss[] = [];
  const registryEntries: string[] = [];
  let typedWrappers = 0, interfacesEmitted = 0, functionsRegistered = 0;

  const moduleIndexOf = new Map(emitFiles.map((f, i) => [f, i]));
  // Init tables are per crate (split crates cannot share one table in
  // slop-rt: it cannot depend on the group crates). Emitted ensure()
  // calls use the module's index within its own crate.
  const localIndexOf = new Map<string, number>();
  if (split) for (const c of split.crates)
    c.files.forEach((f, i) => localIndexOf.set(f, i));
  else emitFiles.forEach((f, i) => localIndexOf.set(f, i));
  const hasInit = new Set<string>();
  emitFiles.forEach((file, idx) => {
    opts.onProgress?.(idx + 1, emitFiles.length);
    let mod: Module;
    try { mod = lower(file); } catch (e) {
      losses.push({ tier: "T2", construct: "aot/lower-crash", file, line: 1,
        message: String(e).slice(0, 200) });
      return;
    }
    const info = infos.get(file)!;
    const env = makeEnv(file);
    env.moduleIndex = localIndexOf.get(file);
    env.moduleNames = info.declKinds;
    env.hostReexports = new Map([...info.exports]
      .filter(([, e]) => e.from && !e.fromResolved && e.local !== "*")
      .map(([exported, e]) => [exported,
        { source: e.from!, local: e.local }]));
    for (const imp of mod.imports) {
      for (const b of imp.bindings) {
        if (b.typeOnly) continue;
        if (imp.kind === "module" && imp.resolved && emitSet.has(imp.resolved)) {
          if (b.imported === "*") {
            env.imports.set(b.local, { path: rustPath(imp.resolved, file),
              imported: "*", kind: "namespace", source: imp.source,
              members: namespaceMembers(imp.resolved, imp.source, file) });
          } else {
            const r = resolveExport(imp.resolved, b.imported);
            if (r?.host || (r && !emitSet.has(r.moduleId))) {
              // Origin is a host binding, or outside the emitted subset
              // (re-export chain leaving the include set): host stub,
              // never a crate path to a module that was not emitted.
              const source = r?.host?.source ?? imp.source;
              env.imports.set(b.local, { path: hostRustPath(source),
                imported: r?.host?.imported ?? b.imported,
                kind: "host", source });
              addHost(source, r?.host?.imported ?? b.imported);
            } else {
              env.imports.set(b.local, {
                path: rustPath(r?.moduleId ?? imp.resolved, file),
                imported: r?.local ?? b.imported,
                kind: r?.kind ?? "value", source: imp.source,
              });
            }
          }
        } else {
          const source = imp.kind === "module" && imp.resolved && isCopyFile(imp.resolved)
            ? imp.resolved : imp.source;
          env.imports.set(b.local, { path: hostRustPath(source),
            imported: b.imported === "*" ? "__namespace" : b.imported,
            kind: "host", source });
          if (imp.kind !== "host")
            loss(env, "T1", "aot/host-binding",
              `import from '${imp.source}' (${imp.kind}) emitted as host-binding stub; real implementation is a host obligation`);
        }
      }
    }
    // export * re-exports: resolve each star target's exports to origin
    // items so the barrel module re-emits them as pub use. Explicit
    // exports and local declarations shadow star names (JS semantics);
    // a name offered by two stars is ambiguous and excluded.
    {
      const shadow = new Set([...info.exports.keys()]
        .filter((k) => !k.startsWith("*:")).concat([...info.declKinds.keys()]));
      const offered = new Map<string, { path: string; local: string }>();
      const ambiguous = new Set<string>();
      const stars: NonNullable<typeof env.starReexports> = [];
      for (const stmt of mod.body) {
        if (stmt.k !== "export" || !stmt.from) continue;
        if (!stmt.names.some((n) => n.local === "*")) continue;
        const target = resolver(stmt.from, file);
        const names: { exported: string; path: string; local: string }[] = [];
        if (target.resolved && emitSet.has(target.resolved)) {
          for (const name of infos.get(target.resolved)?.exports.keys() ?? []) {
            if (name === "default" || name.startsWith("*:") || shadow.has(name))
              continue;
            const r = resolveExport(target.resolved, name);
            if (!r) continue;
            // Type-only exports are erased (no Rust item at origin);
            // re-emitting them as pub use is an unresolved import.
            const origin = infos.get(r.moduleId);
            if (origin && !origin.declKinds.has(r.local)) {
              const expEntry = origin.exports.get(r.local);
              const typeImport = expEntry && origin.imports.some((imp) =>
                imp.bindings.some((b) => b.local === expEntry.local
                  && b.typeOnly));
              if (origin.typeNames.has(r.local) || typeImport) continue;
            }
            const entry = { path: rustPath(r.moduleId, file), local: r.local };
            const prev = offered.get(name);
            if (prev && (prev.path !== entry.path || prev.local !== entry.local)) {
              ambiguous.add(name);
              continue;
            }
            offered.set(name, entry);
            names.push({ exported: name, ...entry });
          }
          stars.push({ source: stmt.from,
            names: names.filter((n) => !ambiguous.has(n.exported)),
            ambiguous: [...ambiguous] });
        }
      }
      if (stars.length) env.starReexports = stars;
    }
    // export * as ns from '...' -> namespace object static members.
    {
      const nsReexports: NonNullable<typeof env.namespaceReexports> = [];
      for (const stmt of mod.body) {
        if (stmt.k !== "export" || !stmt.from) continue;
        for (const n of stmt.names) {
          if (n.local !== "*" || n.exported === "*") continue;
          const target = resolver(stmt.from, file);
          nsReexports.push({ exported: n.exported, source: stmt.from,
            members: target.resolved && emitSet.has(target.resolved)
              ? namespaceMembers(target.resolved, stmt.from, file)
              : undefined });
          if (!target.resolved || !emitSet.has(target.resolved))
            addHost(stmt.from, "__namespace");
        }
      }
      if (nsReexports.length) env.namespaceReexports = nsReexports;
    }
    env.dynamicImport = (spec: string): string | null => {
      const target = resolver(spec, file);
      // Host namespace (provided or partial): frontend already named
      // the partial remainder once; emitting a second loss here was
      // the double count. Resolve the namespace promise.
      if (target.kind === "host")
        return `Value::promise(rt::host(${JSON.stringify(spec)}))`;
      if (!target.resolved || !emitSet.has(target.resolved)) return null;
      const ns = emitImportValue(env, { path: rustPath(target.resolved, file),
        imported: "*", kind: "namespace", source: spec,
        members: namespaceMembers(target.resolved, spec, file) });
      return `Value::promise(${ns})`;
    };
    let emitted: ReturnType<typeof emitModule>;
    try { emitted = emitModule(env, mod, info); }
    catch (e) {
      // One module's emit crash must not kill the whole conversion:
      // stub its exports as Undefined and name the loss.
      losses.push({ tier: "T2", construct: "aot/emit-crash", file,
        line: 1, message: String(e).slice(0, 200) });
      const statics = [...info.exports.keys()].map((name) =>
        `pub static ${sanitizeIdent(name === "default" ? "__default" : name)}: ` +
        `LazyLock<Value> = LazyLock::new(|| Value::Undefined);`);
      emitted = { typed: 0, interfaces: 0, init: false, code:
        `// @generated stub: emit crashed for ${file}\n` +
        `#![allow(dead_code, non_snake_case, unused)]\n` +
        `use crate::__slop::rt::Value;\nuse std::sync::LazyLock;\n` +
        `${statics.join("\n")}\n` +
        `pub fn __init() -> Value { Value::Undefined }\n` };
    }
    const { code, typed, interfaces, init } = emitted;
    if (init) hasInit.add(file);
    typedWrappers += typed; interfacesEmitted += interfaces;
    losses.push(...env.losses);
    // In-place layout (Patrik 2027-01-01): foo.ts -> foo.rs in the same
    // directory, .tsx unchanged beside it; generated support only under
    // __slop/. Stem collisions (foo.ts + foo.tsx) cannot both be foo.rs:
    // the later one is <stem>.<ext>.rs, named as a loss.
    const relRs = inplaceRsPath(file, emitFiles);
    if (relRs !== file.replace(/\.(tsx?|mts|cts|jsx?|mjs|cjs|json|yaml|yml|toml|md|txt)$/, ".rs"))
      losses.push({ tier: "T1", construct: "aot/inplace-collision", file,
        line: 1, message: `${file} stem collides with another emitted ` +
          `module; emitted as ${relRs} instead of in-place .rs` });
    const outPath = join(outDir, relRs);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, code);

    // Registry: one entry per exported function (.ts modules only;
    // .tsx exports are component/helper surface, not procedures).
    if (!isEmitFile(file)) return;
    for (const fn of info.functions) {
      if (!fn.exported) continue;
      const schema = {
        type: "object",
        properties: Object.fromEntries(fn.params
          .filter((p) => p.pattern.k === "name")
          .map((p) => [(p.pattern as { name: string }).name,
            schemaForType(p.pattern.k === "name" ? p.pattern.ty ?? p.ty : p.ty)])),
        required: fn.params.filter((p) => p.pattern.k === "name" && !p.optional)
          .map((p) => (p.pattern as { name: string }).name),
      };
      registryEntries.push(
        `rt::RegistryEntry { id: ${rustStr(`${file}#${fn.name}`)}, module: ${rustStr(file)}, ` +
        `name: ${rustStr(fn.name)}, kind: "function", auth: "host", description: "", ` +
        `input_schema_json: ${rustStr(JSON.stringify(schema))}, effects: &[], ` +
        `call: ${moduleRustPath(file, emitModuleIds)}::${sanitizeIdent(fn.name)}${info.declKinds.get(fn.name) === "fn" ? "" : "_call"} }`);
      functionsRegistered++;
    }
  });

  // Copy components unchanged, in place beside the emitted .rs.
  let componentsCopied = 0;
  for (const file of copyFiles) {
    if (opts.includeFiles && !opts.includeFiles.has(file)) continue;
    if (opts.include && !opts.include.test(file) && !opts.limit) continue;
    if (opts.limit && componentsCopied >= opts.limit) break;
    const dest = join(outDir, file);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(appPath, file), dest);
    componentsCopied++;
  }

  // Host modules: provided/partial symbols (canonical registry,
  // src/convert/host.ts) call real Rust semantics in rt::host_call;
  // unprovided symbols keep panic stubs, named by the frontend loss.
  const hostPackages: { source: string; symbols: string[] }[] = [];
  const hostModDecls: string[] = [];
  const hostDir = split
    ? join(outDir, "__slop", "crates", "slop-rt", "src", "host")
    : join(outDir, "__slop", "host");
  mkdirSync(hostDir, { recursive: true });
  // Distinct sources can sanitize to one module name (../../package.json
  // from many depths): merge symbols into one module or rustc E0428.
  const hostByMod = new Map<string, { sources: string[]; symbols: Set<string> }>();
  for (const [source, symbols] of [...hostSymbols].sort()) {
    const modName = hostModuleName(source);
    const e = hostByMod.get(modName) ?? { sources: [], symbols: new Set() };
    e.sources.push(source);
    for (const sym of symbols) e.symbols.add(sym);
    hostByMod.set(modName, e);
  }
  for (const [modName, { sources, symbols }] of [...hostByMod].sort()) {
    const source = sources.join("', '");
    hostModDecls.push(`pub mod ${sanitizeIdent(modName)};`);
    const icons = extractIcons(appPath, source);
    const rt = split ? "crate" : "crate::__slop::rt";
    const fns = [...symbols].sort().map((sym) => {
      const id = sanitizeIdent(sym === "default" ? "__default" : sym);
      if (sym === "__namespace" || sym === "__side_effect")
        return `pub fn ${id}(_args: &[Value]) -> Value { ` +
          `${rt}::host_value(${rustStr(source)}, "*") }`;
      const icon = icons.get(sym);
      if (icon && (source === "lucide-react" || source === "lucide-animated"))
        return `pub fn ${id}(args: &[Value]) -> Value { ` +
          `${rt}::icon_value_paths(${rustStr(sym)}, ` +
          `${rustStr(icon.viewBox)}, ${rustStr(JSON.stringify(icon.node))}, args) }`;
      if (icon && source === "@hugeicons/core-free-icons")
        return `pub fn ${id}(_args: &[Value]) -> Value { ` +
          `${rt}::icon_data_value(${rustStr(sym)}, ` +
          `${rustStr(icon.viewBox)}, ${rustStr(JSON.stringify(icon.node))}) }`;
      if (hostSymbolTier(source, sym))
        return `pub fn ${id}(args: &[Value]) -> Value { ` +
          `${rt}::host_call(${rustStr(source)}, ` +
          `${rustStr(sym)}, args) }`;
      // Unprovided: named loss at conversion, HOST_LOG at runtime,
      // Undefined value — never a panic that kills the whole app.
      return `pub fn ${id}(args: &[Value]) -> Value { ` +
        `${rt}::host_call(${rustStr(source)}, ${rustStr(sym)}, args) }`;
    }).join("\n");
    writeFileSync(join(hostDir, modName + ".rs"),
      `// @generated host bindings for '${source}' — provided symbols call\n` +
      `// rt::host_call (real semantics in the canonical value.rs);\n` +
      `// unprovided symbols panic by name, each a named loss.\n` +
      `#![allow(dead_code, non_snake_case)]\n` +
      `use ${split ? "crate::Value" : "crate::__slop::rt::Value"};\n${fns}\n`);
    hostPackages.push({ source, symbols: [...symbols].sort() });
  }
  writeFileSync(join(hostDir, "mod.rs"),
    `// @generated host-binding stub modules.\n${hostModDecls.join("\n")}\n`);
  const surfaceNodePath = opts.surfaceNodePath ??
    join(import.meta.dir, "..", "..", "..", "..", "..", "packages", "surfaces", "crates", "surface-node");
  // Module initialization: ESM evaluation order. ensure(i) runs deps
  // first (post-order), then the module's top-level side effects once.
  // Cycles: a module already on the init stack returns immediately
  // (partially-initialized exports, as in ESM). Exported functions call
  // ensure(own local index) on entry; registry() initializes everything.
  // One init table per crate; cross-crate deps call that crate's
  // ensure_N (cross-crate cycles cannot exist: SCC groups merged).
  const initDepsOf = (file: string): string[] => {
    const info = infos.get(file);
    const deps = new Set<string>();
    for (const imp of info?.imports ?? [])
      if (imp.resolved && moduleIndexOf.has(imp.resolved))
        deps.add(imp.resolved);
    for (const exp of info?.exports.values() ?? []) {
      if (!exp.from) continue;
      const target = resolver(exp.from, file);
      if (target.resolved && moduleIndexOf.has(target.resolved))
        deps.add(target.resolved);
    }
    return [...deps].sort();
  };
  const depEnsurePath = (fromFile: string, depFile: string): string => {
    const n = localIndexOf.get(depFile)!;
    if (!split || split.crateOf(depFile) === split.crateOf(fromFile))
      return `ensure_${n}`;
    return `${split.crateOf(depFile).replace(/-/g, "_")}::__slop::init::ensure_${n}`;
  };
  const initRsFor = (files: string[]): string => {
    // __init paths resolve inside this crate: local segment convention.
    const localIds = new Set(files.map((f) =>
      f.replace(/\.(tsx?|mts|cts|jsx?|mjs|cjs|json|yaml|yml|toml|md|txt)$/, "")));
    const entries = files.map((file) =>
      `    (${rustStr(file)}, &[${initDepsOf(file)
        .map((d) => `${depEnsurePath(file, d)} as fn()`).join(", ")}], ` +
      `${hasInit.has(file)
        ? `Some(${moduleRustPath(file, localIds)}::__init as fn() -> Value)`
        : "None"}),`).join("\n");
    const wrappers = files.map((_, i) =>
      `pub fn ensure_${i}() { ensure(${i}); }`).join("\n");
    return `// @generated module-init table: (id, dep ensures, __init).\n` +
      `#![allow(dead_code)]\nuse crate::__slop::rt::Value;\n` +
      `use std::sync::Mutex;\n\n` +
      `pub static MODULES: &[(&str, &[fn()], Option<fn() -> Value>)] = &[\n${entries}\n];\n\n` +
      `static DONE: Mutex<Vec<bool>> = Mutex::new(Vec::new());\n` +
      `thread_local! { static STACK: std::cell::RefCell<Vec<usize>> = const { std::cell::RefCell::new(Vec::new()) }; }\n\n` +
      `pub fn ensure(index: usize) {\n` +
      `    if STACK.with(|s| s.borrow().contains(&index)) { return; }\n` +
      `    { let mut done = DONE.lock().unwrap();\n` +
      `      if done.len() < MODULES.len() { done.resize(MODULES.len(), false); }\n` +
      `      if done[index] { return; } done[index] = true; }\n` +
      `    if std::env::var_os("SLOP_TRACE_INIT").is_some() { eprintln!("init {}", MODULES[index].0); }\n` +
      `    STACK.with(|s| s.borrow_mut().push(index));\n` +
      `    for dep in MODULES[index].1 { dep(); }\n` +
      `    if let Some(init) = MODULES[index].2 { let _ = init(); }\n` +
      `    STACK.with(|s| { s.borrow_mut().retain(|i| *i != index); });\n}\n\n` +
      `pub fn init_all() { for i in 0..MODULES.len() { ensure(i); } }\n` +
      `${wrappers}\n`;
  };
  const initAllCall = split
    ? split.crates.map((c) =>
        `${c.name.replace(/-/g, "_")}::__slop::init::init_all();`).join(" ")
    : "crate::__slop::init::init_all();";
  const procedureRows = (opts.procedures ?? []).map((p) =>
    `rt::ProcedureEntry { id: ${rustStr(p.id)}, module: ${rustStr(p.module)}, ` +
    `kind: ${rustStr(p.kind)}, auth: ${rustStr(p.auth)}, ` +
    `description: ${rustStr(p.description ?? "")}, ` +
    // Schema lives once in the interned registry data
    // (server/cli-registry.json, hash-consed); inlining 3,297 JSON
    // schemas here made registry.rs 42 MB. Empty = see registry data.
    `input_schema_json: "", ` +
    `effects: &[${(p.effects ?? []).map(rustStr).join(", ")}] }`);
  const routerPath = opts.router
    ? `${moduleRustPath(opts.router.module, emitModuleIds)}::${sanitizeIdent(opts.router.export)}`
    : null;
  // ESM semantics: importing the router initializes its dependency
  // closure only. init_all() also runs every unrelated module's
  // top-level side effects (.dev scripts, client stores), which can
  // block dispatch forever; ensure(router) is the exact closure.
  const routerEnsure = opts.router && localIndexOf.has(opts.router.module)
    ? (split
      ? `${split.crateOf(opts.router.module).replace(/-/g, "_")}::__slop::init::ensure_${localIndexOf.get(opts.router.module)}();`
      : `crate::__slop::init::ensure_${localIndexOf.get(opts.router.module)}();`)
    : initAllCall;
  if ((opts.procedures?.length ?? 0) && !routerPath)
    losses.push({ tier: "T2", construct: "convert/procedure-router", file: "",
      line: 0, message: "procedures extracted but no converted router value named; dispatch cannot resolve handlers" });
  const registryRs =
    `// @generated: one registry — axum API, MCP tools and clap CLI derive from this list.\n` +
    `#![allow(dead_code)]\nuse crate::__slop::rt::{self, RegistryEntry, Value};\n` +
    // Entries are function pointers; each ensures its own module
    // closure on call. No init_all: unrelated top-level side
    // effects must not run (or block) to list the registry.
    `pub fn registry() -> Vec<RegistryEntry> { vec![\n${registryEntries.join(",\n")}\n] }\n` +
    `pub static PROCEDURES: &[rt::ProcedureEntry] = &[\n${procedureRows.join(",\n")}\n];\n` +
    (routerPath
      ? `pub fn router() -> Value { ${routerEnsure} (*${routerPath}).clone() }\n` +
        `pub fn procedure(id: &str) -> Option<&'static rt::ProcedureEntry> { PROCEDURES.iter().find(|p| p.id == id) }\n` +
        `/// Procedures whose handler resolves inside the converted router.\n` +
        `pub fn mapped_procedures() -> usize { let r = router(); PROCEDURES.iter().filter(|p| rt::procedure_at(&r, p.id).is_some()).count() }\n` +
        `/// The one dispatch every surface calls: registry row -> converted\n/// middleware chain + handler. Errors are TRPCError-shaped values.\n` +
        `pub fn dispatch(id: &str, ctx: Value, input: Value) -> Result<Value, Value> {\n` +
        `    let p = procedure(id).ok_or_else(|| rt::procedure_error("NOT_FOUND", format!("unknown procedure {id}")))?;\n` +
        `    rt::call_procedure(&router(), p.id, p.kind, p.auth, ctx, input)\n}\n`
      : `pub fn procedure(id: &str) -> Option<&'static rt::ProcedureEntry> { PROCEDURES.iter().find(|p| p.id == id) }\n`);
  if (!split) {
    writeFileSync(join(outDir, "__slop", "rt.rs"), VALUE_SOURCE);
    writeFileSync(join(outDir, "__slop", "init.rs"),
      initRsFor(emitFiles));
    writeFileSync(join(outDir, "__slop", "registry.rs"), registryRs);
    writeFileSync(join(outDir, "__slop", "lib.rs"),
      emitLibTree(emitFiles, true, 1, emitFiles));
    writeFileSync(join(outDir, "Cargo.toml"),
      `[package]\nname = "converted-app"\nversion = "0.1.0"\nedition = "2021"\n\n` +
      `[lib]\npath = "__slop/lib.rs"\n\n[dependencies]\n` +
      `surface-node = { path = ${rustStr(surfaceNodePath)} }\n` +
      `serde_json = "1"\nregex = "1"\n\n[workspace]\n`);
  } else {
    const initByCrate = new Map(split.crates.map((c) =>
      [c.name, initRsFor(c.files)]));
    const extraDeps = new Map<string, Set<string>>();
    const addDep = (fromCrate: string, targetFile: string) => {
      if (!emitSet.has(targetFile)) return;
      const tc = split.crateOf(targetFile);
      if (tc !== fromCrate) {
        if (!extraDeps.has(fromCrate)) extraDeps.set(fromCrate, new Set());
        extraDeps.get(fromCrate)!.add(tc);
      }
    };
    for (const c of split.crates) for (const f of c.files) {
      for (const d of initDepsOf(f)) addDep(c.name, d);
      // References resolve through re-export chains to the ORIGIN
      // module's crate, which may differ from the direct import
      // target's crate (barrel in bin A, origin in bin B): the origin
      // crate must be a Cargo dependency or E0433.
      for (const imp of infos.get(f)?.imports ?? []) {
        if (!imp.resolved || !emitSet.has(imp.resolved)) continue;
        for (const b of imp.bindings) {
          if (b.typeOnly) continue;
          if (b.imported === "*") {
            for (const name of exportNames(imp.resolved)) {
              const r = resolveExport(imp.resolved, name);
              if (r) addDep(c.name, r.moduleId);
            }
          } else {
            const r = resolveExport(imp.resolved, b.imported);
            if (r) addDep(c.name, r.moduleId);
          }
        }
      }
    }
    emitSplitLayout(outDir, split, emitFiles, surfaceNodePath, registryRs,
      initByCrate, extraDeps);
  }

  const byConstruct = new Map<string, { construct: string; tier: string; files: Set<string>; occurrences: number }>();
  for (const l of losses) {
    const key = `${l.tier}|${l.construct}`;
    const e = byConstruct.get(key) ?? { construct: l.construct, tier: l.tier, files: new Set(), occurrences: 0 };
    e.files.add(l.file); e.occurrences++;
    byConstruct.set(key, e);
  }
  return {
    outDir, modulesEmitted: emitFiles.length,
    tsxModulesEmitted: emitFiles.filter(isCopyFile).length, componentsCopied,
    functionsRegistered, proceduresRegistered: procedureRows.length,
    typedWrappers, interfacesEmitted, hostPackages,
    crates: split?.crates.map((c) => ({ name: c.name, groups: c.groups,
      modules: c.files.length })),
    losses,
    lossesByConstruct: [...byConstruct.values()]
      .map((e) => ({ construct: e.construct, tier: e.tier, files: e.files.size, occurrences: e.occurrences }))
      .sort((a, b) => b.occurrences - a.occurrences),
    ms: Math.round(performance.now() - t0),
  };
}


async function indexTree(root: string, files: string[]): Promise<Map<string, ModuleInfo>> {
  const infos = new Map<string, ModuleInfo>();
  if (files.length < 64) {
    const resolver = makeResolver(root, loadAliases(root));
    for (const file of files) {
      try {
        const mod = lowerModule(file, readFileSync(join(root, file), "utf8"), resolver).module;
        infos.set(file, moduleInfoOf(mod));
      } catch { /* unindexable file: imports of it become host stubs */ }
    }
    return infos;
  }
  const aliases = loadAliases(root);
  const workerCap = Number(process.env.SLOP_CONVERT_WORKERS) || 8;
  const nWorkers = Math.max(1, Math.min(cpus().length, workerCap, files.length));
  let next = 0;
  await new Promise<void>((resolveAll) => {
    let alive = 0;
    const spawn = () => {
      const worker = new Worker(new URL("./index-worker.ts", import.meta.url).href);
      alive++;
      const assign = () => {
        if (next >= files.length) {
          worker.terminate();
          if (--alive === 0) resolveAll();
          return;
        }
        worker.postMessage({ type: "file", file: files[next++] });
      };
      worker.onmessage = (e: MessageEvent) => {
        const msg = e.data;
        if (msg.type === "ready") { assign(); return; }
        if (msg.type === "done") infos.set(msg.file, deserializeInfo(msg.info));
        assign();
      };
      worker.onerror = () => {
        alive--;
        if (next < files.length) spawn();
        else if (alive === 0) resolveAll();
      };
      worker.postMessage({ type: "init", root, aliases });
    };
    for (let i = 0; i < nWorkers; i++) spawn();
  });
  return infos;
}

/** In-place .rs path for an emitted module: same directory, same stem.
 *  Stem collisions (foo.ts + foo.tsx in one dir) cannot both be foo.rs;
 *  the first (sorted) keeps foo.rs, later ones are <stem>.<ext>.rs. */
export function inplaceRsPath(file: string, emitFiles: string[]): string {
  const stem = file.replace(/\.(tsx?|mts|cts|jsx?|mjs|cjs|json|yaml|yml|toml|md|txt)$/, "");
  const ext = file.slice(stem.length + 1);
  const rivals = emitFiles
    .filter((f) => f.replace(/\.(tsx?|mts|cts|jsx?|mjs|cjs|json|yaml|yml|toml|md|txt)$/, "") === stem)
    .sort();
  return rivals.length > 1 && rivals[0] !== file
    ? `${stem}.${ext}.rs` : `${stem}.rs`;
}

function emitLibTree(emitFiles: string[], slopDecl = true,
    upToRoot = 1, allEmitFiles: string[] = emitFiles): string {
  // In-place leaves are declared flat at the crate root with #[path]
  // climbing from the lib.rs directory to the converted tree root
  // (upToRoot: 1 for __slop/lib.rs, 4 for __slop/crates/<bin>/src/lib.rs),
  // then re-exported through the nested module tree at their canonical
  // crate::<path>. Nested inline #[path] would climb through implied
  // directories that do not exist on disk.
  const climb = "../".repeat(upToRoot);
  const flat = new Map<string, string>(); // file -> flat mod name
  const decls: string[] = [];
  [...emitFiles].sort().forEach((f, i) => {
    const name = `__m${i}`;
    flat.set(f, name);
    decls.push(`#[path = "${climb}${inplaceRsPath(f, allEmitFiles)}"] ` +
      `pub mod ${name};`);
  });
  type Node = { children: Map<string, Node>; file?: string };
  const root: Node = { children: new Map() };
  for (const f of emitFiles) {
    let node = root;
    for (const seg of moduleSegments(f)) {
      if (!node.children.has(seg))
        node.children.set(seg, { children: new Map() });
      node = node.children.get(seg)!;
    }
    node.file = f;
  }
  const build = (node: Node, depth: number): string => {
    const pad = "    ".repeat(depth);
    const lines: string[] = [];
    for (const [name, child] of [...node.children].sort()) {
      const id = sanitizeIdent(name);
      if (child.children.size === 0) {
        lines.push(`${pad}pub use crate::${flat.get(child.file!)} as ${id};`);
      } else if (child.file) {
        // foo.ts + foo/ sibling: foo is the file module, children live
        // under foo_children (moduleRustPath convention).
        lines.push(`${pad}pub use crate::${flat.get(child.file)} as ${id};`);
        lines.push(`${pad}pub mod ${id}_children {`);
        lines.push(build(child, depth + 1));
        lines.push(`${pad}}`);
      } else {
        lines.push(`${pad}pub mod ${id} {`);
        lines.push(build(child, depth + 1));
        lines.push(`${pad}}`);
      }
    }
    return lines.join("\n");
  };
  return `// @generated by slop convert (Workflow 1): .rs in place beside ` +
    `.tsx, generated support under __slop/.\n` +
    `#![allow(dead_code, non_snake_case, non_camel_case_types, unused)]\n` +
    `${slopDecl
      ? "#[path = \"rt.rs\"] pub mod __slop_rt; " +
        "#[path = \"host/mod.rs\"] pub mod __slop_host; " +
        "#[path = \"registry.rs\"] pub mod __slop_registry; " +
        "#[path = \"init.rs\"] pub mod __slop_init;\n" +
        "pub mod __slop { pub use crate::__slop_rt as rt; " +
        "pub use crate::__slop_host as host; " +
        "pub use crate::__slop_registry as registry; " +
        "pub use crate::__slop_init as init; }\n"
      : ""}${decls.join("\n")}\n${build(root, 0)}\n`;
}

export function emitModule(env: EmitEnv, mod: Module, info: ModuleInfo):
  { code: string; typed: number; interfaces: number; init: boolean } {
  const lines: string[] = [
    `// @generated by slop convert (Workflow 1) from ${mod.id} — do not edit by hand.`,
    `#![allow(dead_code, non_snake_case, non_camel_case_types, unused)]`,
    `use crate::__slop::rt::{self, Value};`,
    `use std::sync::{LazyLock, Mutex};`,
    "",
  ];
  let interfaces = 0;
  const seenTypes = new Set<string>();
  for (const t of mod.types) {
    if (t.kind !== "interface" || seenTypes.has(t.name)) continue;
    seenTypes.add(t.name);
    const code = emitInterface(t.name, t.text);
    if (code) { lines.push(code); interfaces++; }
  }

  const initStmts: Stmt[] = [];
  let typed = 0;
  const ensure = env.moduleIndex !== undefined
    ? `crate::__slop::init::ensure(${env.moduleIndex}); ` : "";
  const exportedLocals = new Set([...info.exports.values()].map((e) => e.local));

  for (const s of mod.body) {
    if (s.k === "fnDecl" && s.fn.k === "fn") {
      const scope = { locals: new Set<string>() };
      lines.push(`pub fn ${sanitizeIdent(s.name)}(__args: &[Value]) -> Value { ${ensure}${emitFnBody(env, scope, s.fn)} }`);
      if (exportedLocals.has(s.name)) {
        const wrapper = emitTypedWrapper(env, s.name, s.fn.params, s.fn.retTy);
        if (wrapper) { lines.push(wrapper); typed++; }
      }
    } else if (s.k === "classDecl") {
      const scope = { locals: new Set<string>() };
      const id = sanitizeIdent(s.name);
      // One canonical class object: statics live on it, value
      // references clone it, the fn item is only the ctor shim.
      lines.push(`pub static __class_${id}: LazyLock<Value> = LazyLock::new(|| ${emitExpr(env, scope, s.class)});`);
      lines.push(`pub fn ${id}(__args: &[Value]) -> Value { ${ensure}rt::call_value(&(*__class_${id}).clone(), __args) }`);
    } else if (s.k === "var") {
      for (const d of s.decls) {
        const scope = { locals: new Set<string>() };
        const init = d.init ? emitExpr(env, scope, d.init) : "Value::Undefined";
        if (d.pattern.k === "name") {
          const id = sanitizeIdent(d.pattern.name);
          const trace = `if std::env::var_os("SLOP_TRACE_INIT").is_some() { eprintln!("static ${mod.id}#${d.pattern.name}"); } `;
          if (s.kind === "const") {
            lines.push(`pub static ${id}: LazyLock<Value> = LazyLock::new(|| { ${trace}${init} });`);
          } else {
            lines.push(`pub static ${id}: LazyLock<Mutex<Value>> = LazyLock::new(|| { ${trace}Mutex::new(${init}) });`);
          }
          if (d.init?.k === "fn" && exportedLocals.has(d.pattern.name)) {
            // Registry call target must be a fn item: emit a shim.
            lines.push(`pub fn ${id}_call(__args: &[Value]) -> Value { ${ensure}rt::call_value(&(*${id}).clone(), __args) }`);
          }
        } else {
          // Bind the pattern once, exactly as a local declaration
          // does (array index, nested, rename, default, rest and
          // computed keys all via bindPattern), in one shared tmp:
          // the initializer, computed keys and defaults evaluate
          // exactly once, in pattern order, and a default may
          // reference an earlier binding as the local bindPattern
          // just bound. Each name then gets its own static of the
          // same kind a plain declaration would (const: value,
          // let/var: mutex), extracting from the bound tmp object
          // (an internal name->value map, not the source value).
          const collected: string[] = [];
          collectPatternNames(d.pattern as never, collected);
          const names = [...new Set(collected)].filter((n) => n !== "_");
          const tmp = `__destructure_${lines.length}`;
          const bindScope = { locals: new Set<string>() };
          const bound = bindPattern(env, bindScope, d.pattern,
            `(${init})`, true);
          const pairs = names.map((n) =>
            `(${rustStr(n)}.to_string(), ${identLocal(n)})`).join(", ");
          const trace = `if std::env::var_os("SLOP_TRACE_INIT").is_some() { eprintln!("static ${mod.id}#${names.join(",")}"); } `;
          lines.push(`static ${tmp}: LazyLock<Value> = LazyLock::new(|| { ${trace}${bound} Value::object(vec![${pairs}]) });`);
          for (const n of names) {
            const extract = `(*${tmp}).clone().get(${rustStr(n)})`;
            lines.push(s.kind === "const"
              ? `pub static ${sanitizeIdent(n)}: LazyLock<Value> = LazyLock::new(|| ${extract});`
              : `pub static ${sanitizeIdent(n)}: LazyLock<Mutex<Value>> = LazyLock::new(|| Mutex::new(${extract}));`);
          }
        }
      }
    } else if (s.k === "export" && s.default) {
      const scope = { locals: new Set<string>() };
      if (s.default.k === "fn") {
        lines.push(`pub fn __default(__args: &[Value]) -> Value { ${ensure}${emitFnBody(env, scope, s.default)} }`);
      } else if (s.default.k === "class") {
        lines.push(`pub static __class___default: LazyLock<Value> = LazyLock::new(|| ${emitExpr(env, scope, s.default)});`);
        lines.push(`pub fn __default(__args: &[Value]) -> Value { rt::call_value(&(*__class___default).clone(), __args) }`);
      } else {
        lines.push(`pub static __default: LazyLock<Value> = LazyLock::new(|| ${emitExpr(env, scope, s.default)});`);
      }
    } else if (s.k === "export") {
      for (const n of s.names) {
        if (n.local === "*" && n.exported !== "*") {
          // export * as ns from '...': namespace object static.
          const ns = env.namespaceReexports?.find((x) =>
            x.exported === n.exported && x.source === s.from);
          const value = ns?.members
            ? emitImportValue(env, { path: "", imported: "*",
                kind: "namespace", source: s.from ?? "",
                members: ns.members })
            : `rt::host_value(${rustStr(s.from ?? "")}, "__namespace")`;
          lines.push(`pub static ${sanitizeIdent(n.exported)}: LazyLock<Value> = ` +
            `LazyLock::new(|| ${value});`);
          continue;
        }
        if (n.local === "*") {
          const star = env.starReexports?.find((x) => x.source === s.from);
          if (!star) {
            loss(env, "T1", "aot/export-star",
              `export * from '${s.from ?? ""}' not re-emitted; target is host/unresolved, importers resolve through the index to origin modules`);
            continue;
          }
          for (const name of star.ambiguous)
            loss(env, "T1", "aot/export-star-ambiguous",
              `export * name '${name}' offered by multiple stars; excluded (JS ambiguous star export)`);
          for (const item of star.names)
            lines.push(`pub use ${item.path}::${sanitizeIdent(item.local)}` +
              ` as ${sanitizeIdent(item.exported)};`);
          continue;
        }
        if (s.from && env.hostReexports?.has(n.exported)) {
          // Re-export from a host package (export { Service as
          // PluginService } from 'cordis'): item is the host value.
          const hr = env.hostReexports.get(n.exported)!;
          lines.push(`pub static ${sanitizeIdent(n.exported)}: LazyLock<Value> = ` +
            `LazyLock::new(|| rt::host_value(${rustStr(hr.source)}, ${rustStr(hr.local)}));`);
        } else if (!s.from && !env.moduleNames.has(n.local)
            && env.imports.has(n.local)) {
          // Import-then-export (e.g. export { TextLayer } from a host
          // import): the module must provide the exported item itself.
          lines.push(`pub static ${sanitizeIdent(n.exported)}: LazyLock<Value> = ` +
            `LazyLock::new(|| ${emitImportValue(env, env.imports.get(n.local)!)});`);
        } else if (n.local !== n.exported && !s.from) {
          lines.push(`pub use self::${sanitizeIdent(n.local)} as ${sanitizeIdent(n.exported)};`);
        }
      }
    } else if (s.k === "namespace") {
      // One static namespace object per name; repeated declarations
      // merge into it in body order. Merging with a same-named
      // class/function/var/enum declaration is not addressable as
      // one value here: body runs in __init, named as a loss.
      const collides = mod.body.some((x) =>
        (x.k === "fnDecl" || x.k === "classDecl" || x.k === "enum")
          && x.name === s.name
        || x.k === "var" && x.decls.some((d) =>
          d.pattern.k === "name" && d.pattern.name === s.name));
      if (collides) {
        loss(env, "T1", "aot/namespace",
          `namespace '${s.name}' merges with a same-named declaration; its exported members are not addressable as ${s.name}.x`);
        initStmts.push(s);
      } else if (mod.body.find((x) => x.k === "namespace"
          && x.name === s.name) === s) {
        const scope = { locals: new Set<string>() };
        const bodies = mod.body.filter((x) => x.k === "namespace"
          && x.name === s.name)
          .map((x) => emitNamespaceBody(env, scope, s.name,
            (x as Extract<Stmt, { k: "namespace" }>).body, "__ns"))
          .join("\n");
        lines.push(`pub static ${sanitizeIdent(s.name)}: LazyLock<Value> = ` +
          `LazyLock::new(|| { let __ns = Value::object(vec![]); ${bodies} __ns });`);
      }
    } else if (s.k === "enum") {
      const scope = { locals: new Set<string>() };
      const code = emitStmts(env, scope, [s]);
      const m = code.match(/= (Value::object\(vec!\[.*\]\));/s);
      lines.push(`pub static ${sanitizeIdent(s.name)}: LazyLock<Value> = LazyLock::new(|| ${m ? m[1] : "Value::object(vec![])"});`);
    } else {
      initStmts.push(s);
    }
  }

  // Always emit __init (possibly empty): dynamic-import lowering
  // calls it unconditionally, and data modules (JSON) have no
  // init statements but are still import targets.
  {
    // Module-init locals captured+assigned by closures are shared
    // cells, same analysis as a function body.
    const scope = { locals: new Set<string>(),
      cells: analyzeCellsStmts(initStmts) };
    const body = initStmts.length ? emitStmts(env, scope, initStmts) : "";
    lines.push(`pub fn __init() -> Value { ${body} Value::Undefined }`);
  }
  return { code: lines.join("\n") + "\n", typed, interfaces,
    init: initStmts.length > 0 };
}

export type { Expr };
export function relativeOut(appPath: string, outDir: string): string {
  return relative(appPath, outDir);
}
export function outExists(outDir: string): boolean { return existsSync(outDir); }

/** Package group of a module id: packages/<x>, plugins/<x>, else first
 *  segment; root files share "_root". */
export function groupOf(id: string): string {
  const p = id.split("/");
  if (p.length === 1) return "_root";
  return (p[0] === "packages" || p[0] === "plugins") && p.length > 2
    ? `${p[0]}/${p[1]}` : p[0]!;
}

type SplitCrate = { name: string; groups: string[]; files: string[];
  deps: string[]; partitioned?: boolean };
type SplitPlan = {
  crates: SplitCrate[];
  crateOf: (file: string) => string;
  /** no-extension module ids inside a crate (segment convention) */
  moduleIdsOf: (crateName: string) => Set<string>;
};

/** Module-level edges (imports + re-exports) between emitted files. */
function moduleEdges(emitFiles: string[], infos: Map<string, ModuleInfo>,
    emitSet: Set<string>,
    resolver: (spec: string, from: string) =>
      { resolved: string | null }): Map<string, string[]> {
  const edges = new Map<string, string[]>();
  for (const f of emitFiles) {
    const info = infos.get(f);
    const tos = new Set<string>();
    for (const imp of info?.imports ?? [])
      if (imp.resolved && emitSet.has(imp.resolved) && imp.resolved !== f)
        tos.add(imp.resolved);
    for (const e of info?.exports.values() ?? [])
      if (e.fromResolved && emitSet.has(e.fromResolved) &&
          e.fromResolved !== f) tos.add(e.fromResolved);
    // Literal dynamic imports emit direct cross-crate paths, so they
    // are crate-graph edges exactly like static imports.
    for (const spec of info?.dynamicImports ?? []) {
      const t = resolver(spec, f).resolved;
      if (t && emitSet.has(t) && t !== f) tos.add(t);
    }
    edges.set(f, [...tos].sort());
  }
  return edges;
}

/** Partition files into topo-ordered bins of at most `cap` modules.
 *  Module SCCs are atomic (a cycle cannot split across crates);
 *  dependencies come first, so bin i only depends on bins j < i and
 *  crate deps stay a DAG. Deterministic: sorted nodes/neighbours. */
export function partitionModules(files: string[],
    edges: Map<string, string[]>, cap: number,
    weights?: Map<string, number>, capBytes?: number): string[][] {
  const inSet = new Set(files);
  const nodes = [...files].sort();
  const out = new Map(nodes.map((n) => [n,
    (edges.get(n) ?? []).filter((t) => inSet.has(t))]));
  // Kosaraju, iterative (17k modules would overflow recursive Tarjan).
  const seen = new Set<string>(), finish: string[] = [];
  for (const s of nodes) {
    if (seen.has(s)) continue;
    const work: [string, number][] = [[s, 0]];
    seen.add(s);
    while (work.length) {
      const [v, i] = work[work.length - 1]!;
      const ns = out.get(v)!;
      if (i < ns.length) {
        work[work.length - 1]![1]++;
        if (!seen.has(ns[i]!)) { seen.add(ns[i]!); work.push([ns[i]!, 0]); }
      } else { finish.push(v); work.pop(); }
    }
  }
  const rev = new Map<string, string[]>(nodes.map((n) => [n, []]));
  for (const v of nodes) for (const w of out.get(v)!) rev.get(w)!.push(v);
  const comp = new Map<string, number>(), sccs: string[][] = [];
  for (let i = finish.length - 1; i >= 0; i--) {
    const s = finish[i]!;
    if (comp.has(s)) continue;
    const id = sccs.length, members: string[] = [], work = [s];
    comp.set(s, id);
    while (work.length) {
      const v = work.pop()!;
      members.push(v);
      for (const w of rev.get(v)!)
        if (!comp.has(w)) { comp.set(w, id); work.push(w); }
    }
    sccs.push(members.sort());
  }
  // Topo order of the condensation, dependencies first (edge v->w
  // means v imports w, so w's SCC is emitted before v's).
  const sccDeps = sccs.map(() => new Set<number>());
  for (const v of nodes) for (const w of out.get(v)!) {
    const a = comp.get(v)!, b = comp.get(w)!;
    if (a !== b) sccDeps[a]!.add(b);
  }
  const order: number[] = [], done = new Set<number>();
  const starts = sccs.map((_, i) => i)
    .sort((a, b) => sccs[a]![0]!.localeCompare(sccs[b]![0]!));
  for (const s of starts) {
    if (done.has(s)) continue;
    const work: [number, boolean][] = [[s, false]];
    while (work.length) {
      const [v, proc] = work.pop()!;
      if (proc) { order.push(v); continue; }
      if (done.has(v)) continue;
      done.add(v);
      work.push([v, true]);
      for (const w of [...sccDeps[v]!].sort((a, b) =>
          sccs[a]![0]!.localeCompare(sccs[b]![0]!)))
        if (!done.has(w)) work.push([w, false]);
    }
  }
  const bins: string[][] = [];
  let cur: string[] = [], curBytes = 0;
  for (const id of order) {
    const members = sccs[id]!;
    const bytes = members.reduce((n, f) => n + (weights?.get(f) ?? 0), 0);
    if (cur.length && (cur.length + members.length > cap ||
        (capBytes && curBytes + bytes > capBytes))) {
      bins.push(cur); cur = []; curBytes = 0;
    }
    cur.push(...members);
    curBytes += bytes;
  }
  if (cur.length) bins.push(cur);
  return bins;
}

/** One crate per package group, merged by SCC (Rust crates cannot cycle;
 *  cyclic groups are one crate, named for their top-level segments).
 *  A crate over maxModules is partitioned along module SCCs instead:
 *  package groups cycle, modules (almost) don't. */
function planSplitCrates(emitFiles: string[],
    infos: Map<string, ModuleInfo>, emitSet: Set<string>,
    resolver: (spec: string, from: string) =>
      { resolved: string | null },
    maxModules?: number, weights?: Map<string, number>,
    maxBytes?: number): SplitPlan {
  const groups = new Map<string, string[]>();
  for (const f of emitFiles) {
    const g = groupOf(f);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(f);
  }
  const edges = new Map<string, Set<string>>();
  const addEdge = (from: string, toId: string | null | undefined) => {
    if (!toId || !emitSet.has(toId)) return;
    const to = groupOf(toId);
    if (to === from || !groups.has(to)) return;
    if (!edges.has(from)) edges.set(from, new Set());
    edges.get(from)!.add(to);
  };
  for (const f of emitFiles) {
    const info = infos.get(f);
    if (!info) continue;
    const g = groupOf(f);
    for (const imp of info.imports) addEdge(g, imp.resolved);
    for (const e of info.exports.values()) addEdge(g, e.fromResolved);
    for (const spec of info.dynamicImports)
      addEdge(g, resolver(spec, f).resolved);
  }
  // Tarjan SCC over groups.
  const index = new Map<string, number>(), low = new Map<string, number>();
  const onStack = new Set<string>(), stack: string[] = [];
  const sccs: string[][] = [];
  let next = 0;
  const strong = (v: string) => {
    index.set(v, next); low.set(v, next); next++;
    stack.push(v); onStack.add(v);
    for (const w of edges.get(v) ?? []) {
      if (!index.has(w)) { strong(w); low.set(v, Math.min(low.get(v)!, low.get(w)!)); }
      else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
    }
    if (low.get(v) === index.get(v)) {
      const scc: string[] = [];
      let w: string;
      do { w = stack.pop()!; onStack.delete(w); scc.push(w); } while (w !== v);
      sccs.push(scc.sort());
    }
  };
  for (const g of [...groups.keys()].sort()) if (!index.has(g)) strong(g);

  const crateNameOf = (scc: string[]): string => {
    if (scc.length === 1)
      return "converted-" + scc[0]!.split("/").map(sanitizeMod).join("-");
    const tops = [...new Set(scc.map((g) => g.split("/")[0]!))].sort();
    return "converted-" + tops.map((t) => sanitizeMod(t)).join("-");
  };
  let crates: SplitCrate[] = [];
  for (const scc of sccs) {
    crates.push({ name: crateNameOf(scc), groups: scc,
      files: scc.flatMap((g) => groups.get(g)!), deps: [] });
  }
  // Partition oversized crates along module SCCs. Bins are topo
  // intervals, so a bin's deps are earlier bins + acyclic group crates
  // (a dep back into a partitioned crate from a group crate would have
  // merged their groups into one SCC above).
  const mEdges = moduleEdges(emitFiles, infos, emitSet, resolver);
  if (maxModules && maxModules > 0) {
    const next: SplitCrate[] = [];
    for (const c of crates) {
      const bytes = c.files.reduce((n, f) => n + (weights?.get(f) ?? 0), 0);
      if (c.files.length <= maxModules &&
          !(maxBytes && bytes > maxBytes)) { next.push(c); continue; }
      const bins = partitionModules(c.files, mEdges, maxModules,
        weights, maxBytes);
      const width = String(bins.length - 1).length;
      bins.forEach((files, i) => next.push({
        name: `${c.name}-part-${String(i).padStart(width, "0")}`,
        groups: c.groups, files, deps: [], partitioned: true }));
    }
    crates = next;
  }
  const fileCrate = new Map<string, string>();
  for (const c of crates) for (const f of c.files) fileCrate.set(f, c.name);
  for (const c of crates) {
    const deps = new Set<string>();
    for (const f of c.files)
      for (const t of mEdges.get(f) ?? []) {
        const tc = fileCrate.get(t)!;
        if (tc !== c.name) deps.add(tc);
      }
    c.deps = [...deps].sort();
  }
  crates.sort((a, b) => a.name.localeCompare(b.name));
  const idsCache = new Map<string, Set<string>>();
  return {
    crates,
    crateOf: (file) => fileCrate.get(file)!,
    moduleIdsOf: (crateName) => {
      if (!idsCache.has(crateName)) {
        const c = crates.find((x) => x.name === crateName)!;
        idsCache.set(crateName, new Set(c.files.map((f) =>
          f.replace(/\.(tsx?|mts|cts|jsx?|mjs|cjs|json|yaml|yml|toml|md|txt)$/, ""))));
      }
      return idsCache.get(crateName)!;
    },
  };
}

function emitSplitLayout(outDir: string, split: SplitPlan,
    emitFiles: string[], surfaceNodePath: string, registryRs: string,
    initByCrate: Map<string, string>,
    extraDeps: Map<string, Set<string>>) {
  // slop-rt: the one canonical Value + host stubs, shared by every crate.
  const rtDir = join(outDir, "__slop", "crates", "slop-rt");
  mkdirSync(join(rtDir, "src"), { recursive: true });
  writeFileSync(join(rtDir, "src", "lib.rs"),
    VALUE_SOURCE + "\npub mod host;\n");
  writeFileSync(join(rtDir, "Cargo.toml"),
    `[package]\nname = "slop-rt"\nversion = "0.1.0"\nedition = "2021"\n\n` +
    `[dependencies]\nsurface-node = { path = ${rustStr(surfaceNodePath)} }\n` +
    `serde_json = "1"\nregex = "1"\n`);
  // Group crates: full module paths inside, __slop re-export shim so
  // emitted module code is identical to the single-crate layout.
  for (const c of split.crates) {
    const dir = join(outDir, "__slop", "crates", c.name);
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "lib.rs"),
      `// @generated by slop convert (Workflow 1, split crate ${c.name}: ` +
      `${c.groups.join(", ")}) — do not edit by hand.\n` +
      `#![allow(dead_code, non_snake_case, non_camel_case_types, unused)]\n` +
      `pub mod __slop { pub use slop_rt as rt; pub use slop_rt::host; ` +
      `pub mod init; }\n` +
      emitLibTree(c.files, false, 4, emitFiles).split("\n").slice(2).join("\n"));
    mkdirSync(join(dir, "src", "__slop"), { recursive: true });
    writeFileSync(join(dir, "src", "__slop", "init.rs"),
      initByCrate.get(c.name)!);
    const allDeps = [...new Set([...c.deps,
      ...(extraDeps.get(c.name) ?? [])])].sort();
    const deps = [`slop-rt = { path = "../slop-rt" }`,
      ...allDeps.map((d) => `${d} = { path = "../${d}" }`)];
    writeFileSync(join(dir, "Cargo.toml"),
      `[package]\nname = ${rustStr(c.name)}\nversion = "0.1.0"\n` +
      `edition = "2021"\n\n[dependencies]\n${deps.join("\n")}\n`);
  }
  // Root crate: re-export every group at its full path + the registry, so
  // crate::<module path> (components, registry) is unchanged by splitting.
  type Tree = Map<string, Tree | string>;
  const tree: Tree = new Map();
  const insert = (segs: string[], leaf: string) => {
    let node = tree;
    for (const seg of segs.slice(0, -1)) {
      if (!node.has(seg)) node.set(seg, new Map());
      node = node.get(seg) as Tree;
    }
    node.set(segs[segs.length - 1]!, leaf);
  };
  const globalIds = new Set(emitFiles.map((f) =>
    f.replace(/\.(tsx?|mts|cts|jsx?|mjs|cjs|json|yaml|yml|toml|md|txt)$/, "")));
  for (const c of split.crates) {
    const ident = c.name.replace(/-/g, "_");
    if (c.partitioned) {
      // Per-module leaves: root path keeps the global segment
      // convention (foo_children), target path the bin-local one.
      for (const f of c.files) {
        const globalSegs = moduleRustPath(f, globalIds)
          .replace(/^crate::/, "").split("::");
        const localSegs = moduleRustPath(f, split.moduleIdsOf(c.name))
          .replace(/^crate::/, "").split("::");
        insert(globalSegs, `pub use ${ident}::${localSegs.join("::")};`);
      }
      continue;
    }
    for (const g of c.groups) {
      if (g === "_root") {
        const tops = new Set(c.files.filter((f) => groupOf(f) === g)
          .map((f) => moduleSegments(f)[0]!));
        for (const t of tops) insert([t], `pub use ${ident}::${t};`);
      } else {
        const segs = g.split("/").map(sanitizeMod);
        insert(segs, `pub use ${ident}::${segs.join("::")};`);
      }
    }
  }
  const renderTree = (node: Tree, depth: number): string => {
    const pad = "    ".repeat(depth);
    const lines: string[] = [];
    for (const [name, child] of [...node].sort()) {
      if (typeof child === "string") lines.push(pad + child);
      else {
        lines.push(`${pad}pub mod ${sanitizeIdent(name)} {`);
        lines.push(renderTree(child, depth + 1));
        lines.push(`${pad}}`);
      }
    }
    return lines.join("\n");
  };
  mkdirSync(join(outDir, "__slop"), { recursive: true });
  writeFileSync(join(outDir, "__slop", "registry.rs"), registryRs);
  writeFileSync(join(outDir, "__slop", "lib.rs"),
    `// @generated by slop convert (Workflow 1, split crates) — do not edit.\n` +
    `#![allow(dead_code, non_snake_case, non_camel_case_types, unused)]\n` +
    `#[path = "registry.rs"] pub mod __slop_registry;\n` +
    `pub mod __slop { pub use slop_rt as rt; pub use slop_rt::host; ` +
    `pub use crate::__slop_registry as registry; }\n` +
    renderTree(tree, 0) + "\n");
  const members = ["slop-rt", ...split.crates.map((c) => c.name)];
  writeFileSync(join(outDir, "Cargo.toml"),
    `[package]\nname = "converted-app"\nversion = "0.1.0"\nedition = "2021"\n\n` +
    `[lib]\npath = "__slop/lib.rs"\n\n[dependencies]\n` +
    `slop-rt = { path = "__slop/crates/slop-rt" }\n` +
    split.crates.map((c) =>
      `${c.name} = { path = "__slop/crates/${c.name}" }`).join("\n") +
    `\n\n[workspace]\nmembers = [` +
    `${members.map((m) => rustStr("__slop/crates/" + m)).join(", ")}]\n`);
}

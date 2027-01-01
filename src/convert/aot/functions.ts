// Workflow 1 driver library: TS functions -> Rust source tree.
//
// Given an app path (read-only) and an output dir, emits a mirrored tree:
// every .ts/.js module becomes a .rs module in one Cargo crate, .tsx/.jsx
// components are copied unchanged, external packages become named
// host-binding stub modules, and every exported function registers once in
// __slop::registry (the single registry axum API / MCP / clap derive from).
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import type { Expr, Loss, Module, Param, Stmt } from "../ir";
import { discoverFiles } from "../frontend/project";
import { lowerModule } from "../frontend/lower";
import { loadAliases, makeResolver } from "../frontend/resolve";
import {
  emitExpr, emitFnBody, emitInterface, emitStmts, emitTypedWrapper,
  loss, makeEnv, rustStr, sanitizeIdent, sanitizeMod, schemaForType,
  type EmitEnv, type ExportKind, type GlobalIndex, type ImportRef,
} from "./emit";
import { RT_SOURCE } from "./rt";
import {
  collectPatternNames, deserializeInfo, moduleInfoOf,
  type ModuleInfo,
} from "./module-info";
import { cpus } from "node:os";

export type ConvertFunctionsOptions = {
  /** only convert files matching this (still indexes the whole tree) */
  include?: RegExp;
  /** cap emitted .ts modules (proof/scale runs) */
  limit?: number;
  onProgress?: (done: number, total: number) => void;
};

export type ConvertFunctionsResult = {
  outDir: string;
  modulesEmitted: number;
  componentsCopied: number;
  functionsRegistered: number;
  typedWrappers: number;
  interfacesEmitted: number;
  hostPackages: { source: string; symbols: string[] }[];
  losses: Loss[];
  lossesByConstruct: { construct: string; tier: string; files: number; occurrences: number }[];
  ms: number;
};

const EMIT_EXTS = [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"];
const COPY_EXTS = [".tsx", ".jsx"];

export function isEmitFile(f: string): boolean {
  return EMIT_EXTS.some((e) => f.endsWith(e)) && !f.endsWith(".d.ts");
}
export function isCopyFile(f: string): boolean {
  return COPY_EXTS.some((e) => f.endsWith(e));
}

/** module id -> Rust path segments under crate:: (mirrored tree). */
export function moduleSegments(id: string): string[] {
  const noExt = id.replace(/\.(tsx?|mts|cts|jsx?|mjs|cjs)$/, "");
  return noExt.split("/").map(sanitizeMod);
}
export function moduleRustPath(id: string,
    emitModuleIds?: Set<string>): string {
  const segs = moduleSegments(id);
  // foo.ts + foo/ sibling: children live under foo_children in the
  // module tree (emitLibTree), so paths through foo must say so.
  const raw = id.replace(/\.(tsx?|mts|cts|jsx?|mjs|cjs)$/, "").split("/");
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
  const allFiles = discoverFiles(appPath);
  const emitFilesAll = allFiles.filter(isEmitFile);
  const copyFiles = allFiles.filter(isCopyFile);
  const resolver = makeResolver(appPath, loadAliases(appPath));
  const lower = (file: string): Module =>
    lowerModule(file, readFileSync(join(appPath, file), "utf8"), resolver).module;

  // Pass 1: index exports/decl kinds/imports for the whole tree, in a
  // worker pool (full IR is discarded; only ModuleInfo crosses back).
  const infos = await indexTree(appPath, [...emitFilesAll, ...copyFiles]);

  // Resolve export kind through re-export chains.
  const resolveExport = (moduleId: string, name: string, depth = 0):
    { kind: ExportKind; moduleId: string; local: string } | null => {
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
        if (b && imp.resolved) {
          const inner = resolveExport(imp.resolved, b.imported, depth + 1);
          if (inner) return inner;
        }
      }
      return { kind: exp.kind, moduleId, local: exp.local };
    }
    const target = resolver(exp.from, moduleId);
    if (target.resolved) {
      const inner = resolveExport(target.resolved,
        exp.local === "*" ? name : exp.local, depth + 1);
      if (inner) return inner;
    }
    return { kind: exp.kind, moduleId, local: exp.local };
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

  let emitFiles = emitFilesAll;
  if (opts.include) emitFiles = emitFiles.filter((f) => opts.include!.test(f));
  if (opts.limit) emitFiles = emitFiles.slice(0, opts.limit);
  const emitSet = new Set(emitFiles);
  const emitModuleIds = new Set(emitFiles.map((f) =>
    f.replace(/\.(tsx?|mts|cts|jsx?|mjs|cjs)$/, "")));

  // Host packages + used symbols (from imports of emitted modules, plus
  // namespace member accesses).
  const hostSymbols = new Map<string, Set<string>>();
  const addHost = (source: string, symbol: string) => {
    if (!hostSymbols.has(source)) hostSymbols.set(source, new Set());
    hostSymbols.get(source)!.add(symbol);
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

  // Pass 2: emit.
  mkdirSync(join(outDir, "src", "__slop", "host"), { recursive: true });
  const losses: Loss[] = [];
  const registryEntries: string[] = [];
  let typedWrappers = 0, interfacesEmitted = 0, functionsRegistered = 0;

  const moduleIndexOf = new Map(emitFiles.map((f, i) => [f, i]));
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
    env.moduleIndex = idx;
    env.moduleNames = info.declKinds;
    for (const imp of mod.imports) {
      for (const b of imp.bindings) {
        if (b.typeOnly) continue;
        if (imp.kind === "module" && imp.resolved && emitSet.has(imp.resolved)) {
          if (b.imported === "*") {
            env.imports.set(b.local, { path: moduleRustPath(imp.resolved, emitModuleIds),
              imported: "*", kind: "namespace", source: imp.source });
          } else {
            const r = resolveExport(imp.resolved, b.imported);
            env.imports.set(b.local, {
              path: moduleRustPath(r?.moduleId ?? imp.resolved, emitModuleIds),
              imported: r?.local ?? b.imported,
              kind: r?.kind ?? "value", source: imp.source,
            });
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
    const { code, typed, interfaces, init } = emitModule(env, mod, info);
    if (init) hasInit.add(file);
    typedWrappers += typed; interfacesEmitted += interfaces;
    losses.push(...env.losses);
    const outPath = join(outDir, "src", ...moduleSegments(file)) + ".rs";
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, code);

    // Registry: one entry per exported function.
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

  // Copy components unchanged (mirrored at tree root, beside src/).
  let componentsCopied = 0;
  for (const file of copyFiles) {
    if (opts.include && !opts.include.test(file) && !opts.limit) continue;
    if (opts.limit && componentsCopied >= opts.limit) break;
    const dest = join(outDir, file);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(appPath, file), dest);
    componentsCopied++;
  }

  // Host stub modules.
  const hostPackages: { source: string; symbols: string[] }[] = [];
  const hostModDecls: string[] = [];
  for (const [source, symbols] of [...hostSymbols].sort()) {
    const modName = hostModuleName(source);
    hostModDecls.push(`pub mod ${sanitizeIdent(modName)};`);
    const fns = [...symbols].sort().map((sym) => {
      const id = sanitizeIdent(sym === "default" ? "__default" : sym);
      return `pub fn ${id}(_args: &[Value]) -> Value { panic!("host binding not provided: ${source} :: ${sym}") }`;
    }).join("\n");
    writeFileSync(join(outDir, "src", "__slop", "host", modName + ".rs"),
      `// @generated host-binding stubs for '${source}' — named obligations,\n` +
      `// each symbol used by converted modules. Replace with real Rust.\n` +
      `#![allow(dead_code, non_snake_case)]\nuse crate::__slop::rt::Value;\n${fns}\n`);
    hostPackages.push({ source, symbols: [...symbols].sort() });
  }
  writeFileSync(join(outDir, "src", "__slop", "host", "mod.rs"),
    `// @generated host-binding stub modules.\n${hostModDecls.join("\n")}\n`);
  writeFileSync(join(outDir, "src", "__slop", "rt.rs"), RT_SOURCE);
  // Module initialization: ESM evaluation order. ensure(i) runs deps
  // first (post-order), then the module's top-level side effects once.
  // Cycles: a module already on the init stack returns immediately
  // (partially-initialized exports, as in ESM). Exported functions call
  // ensure(own index) on entry; registry() initializes everything.
  const initDeps = emitFiles.map((file) => {
    const info = infos.get(file);
    const deps = new Set<number>();
    for (const imp of info?.imports ?? []) {
      if (imp.resolved && moduleIndexOf.has(imp.resolved))
        deps.add(moduleIndexOf.get(imp.resolved)!);
    }
    for (const exp of info?.exports.values() ?? []) {
      if (!exp.from) continue;
      const target = resolver(exp.from, file);
      if (target.resolved && moduleIndexOf.has(target.resolved))
        deps.add(moduleIndexOf.get(target.resolved)!);
    }
    return [...deps].sort((a, b) => a - b);
  });
  const initEntries = emitFiles.map((file, i) =>
    `    (${rustStr(file)}, &[${initDeps[i]!.join(", ")}], ` +
    `${hasInit.has(file)
      ? `Some(${moduleRustPath(file, emitModuleIds)}::__init as fn() -> Value)`
      : "None"}),`).join("\n");
  writeFileSync(join(outDir, "src", "__slop", "init.rs"),
    `// @generated module-init table: (id, dependency indices, __init).\n` +
    `#![allow(dead_code)]\nuse crate::__slop::rt::Value;\n` +
    `use std::sync::Mutex;\n\n` +
    `pub static MODULES: &[(&str, &[usize], Option<fn() -> Value>)] = &[\n${initEntries}\n];\n\n` +
    `static DONE: Mutex<Vec<bool>> = Mutex::new(Vec::new());\n` +
    `thread_local! { static STACK: std::cell::RefCell<Vec<usize>> = const { std::cell::RefCell::new(Vec::new()) }; }\n\n` +
    `pub fn ensure(index: usize) {\n` +
    `    if STACK.with(|s| s.borrow().contains(&index)) { return; }\n` +
    `    { let mut done = DONE.lock().unwrap();\n` +
    `      if done.len() < MODULES.len() { done.resize(MODULES.len(), false); }\n` +
    `      if done[index] { return; } done[index] = true; }\n` +
    `    STACK.with(|s| s.borrow_mut().push(index));\n` +
    `    for dep in MODULES[index].1 { ensure(*dep); }\n` +
    `    if let Some(init) = MODULES[index].2 { let _ = init(); }\n` +
    `    STACK.with(|s| { s.borrow_mut().retain(|i| *i != index); });\n}\n\n` +
    `pub fn init_all() { for i in 0..MODULES.len() { ensure(i); } }\n`);
  writeFileSync(join(outDir, "src", "__slop", "registry.rs"),
    `// @generated: one registry — axum API, MCP tools and clap CLI derive from this list.\n` +
    `#![allow(dead_code)]\nuse crate::__slop::rt::{self, RegistryEntry};\n` +
    `pub fn registry() -> Vec<RegistryEntry> { crate::__slop::init::init_all(); vec![\n${registryEntries.join(",\n")}\n] }\n`);
  writeFileSync(join(outDir, "src", "__slop", "mod.rs"),
    `pub mod rt;\npub mod host;\npub mod registry;\npub mod init;\n`);

  // lib.rs module tree for emitted modules.
  writeFileSync(join(outDir, "src", "lib.rs"), emitLibTree(emitFiles));
  writeFileSync(join(outDir, "Cargo.toml"),
    `[package]\nname = "converted-app"\nversion = "0.1.0"\nedition = "2021"\n\n` +
    `[lib]\npath = "src/lib.rs"\n\n[dependencies]\nregex = "1"\n`);

  const byConstruct = new Map<string, { construct: string; tier: string; files: Set<string>; occurrences: number }>();
  for (const l of losses) {
    const key = `${l.tier}|${l.construct}`;
    const e = byConstruct.get(key) ?? { construct: l.construct, tier: l.tier, files: new Set(), occurrences: 0 };
    e.files.add(l.file); e.occurrences++;
    byConstruct.set(key, e);
  }
  return {
    outDir, modulesEmitted: emitFiles.length, componentsCopied,
    functionsRegistered, typedWrappers, interfacesEmitted, hostPackages,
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
  const nWorkers = Math.max(1, Math.min(cpus().length, 16, files.length));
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

function emitLibTree(emitFiles: string[]): string {
  type Node = { children: Map<string, Node>; leaf: boolean };
  const root: Node = { children: new Map(), leaf: false };
  for (const f of emitFiles) {
    let node = root;
    for (const seg of moduleSegments(f)) {
      if (!node.children.has(seg)) node.children.set(seg, { children: new Map(), leaf: false });
      node = node.children.get(seg)!;
    }
    node.leaf = true;
  }
  const render = (node: Node, depth: number): string => {
    const pad = "    ".repeat(depth);
    const lines: string[] = [];
    for (const [name, child] of [...node.children].sort()) {
      const id = sanitizeIdent(name);
      if (child.children.size === 0) {
        lines.push(`${pad}#[path = "${name}.rs"] pub mod ${id};`);
      } else {
        // Directory module: children live in <name>/, declared inline.
        lines.push(`${pad}pub mod ${id} {`);
        lines.push(render(child, depth + 1));
        lines.push(`${pad}}`);
      }
    }
    return lines.join("\n");
  };
  // Inline nested mods need path attributes relative to src/: emit with
  // explicit #[path] per leaf using full relative path instead.
  const leaves: string[] = [];
  const walk = (node: Node, prefix: string[]) => {
    for (const [name, child] of [...node.children].sort()) {
      if (child.children.size === 0) leaves.push([...prefix, name].join("/"));
      else walk(child, [...prefix, name]);
    }
  };
  walk(root, []);
  void render;
  // Build nested inline modules with correct #[path] from src/.
  // #[path] resolves relative to the directory implied by inline nesting,
  // so a leaf normally needs only "<name>.rs"; `rel` carries the correction
  // for the foo.rs + foo/ sibling case.
  const build = (node: Node, rel: string[], depth: number): string => {
    const pad = "    ".repeat(depth);
    const lines: string[] = [];
    for (const [name, child] of [...node.children].sort()) {
      const id = sanitizeIdent(name);
      if (child.children.size === 0) {
        lines.push(`${pad}#[path = "${[...rel, name].join("/")}.rs"] pub mod ${id};`);
      } else if (child.leaf) {
        lines.push(`${pad}#[path = "${[...rel, name].join("/")}.rs"] pub mod ${id};`);
        // #[path] on the inline module sets its directory to the real
        // <name>/ dir; "../<name>/..." would need a literal
        // <name>_children/ directory on disk to resolve through.
        lines.push(`${pad}#[path = "${[...rel, name].join("/")}" ] ` +
          `pub mod ${id}_children {`);
        lines.push(build(child, [], depth + 1));
        lines.push(`${pad}}`);
      } else {
        lines.push(`${pad}pub mod ${id} {`);
        lines.push(build(child, [], depth + 1));
        lines.push(`${pad}}`);
      }
    }
    return lines.join("\n");
  };
  return `// @generated by slop convert (Workflow 1): Rust functions, TSX components unchanged beside src/.\n` +
    `#![allow(dead_code, non_snake_case, non_camel_case_types, unused)]\n` +
    `pub mod __slop;\n${build(root, [], 0)}\n`;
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
      lines.push(`pub fn ${sanitizeIdent(s.name)}(__args: &[Value]) -> Value { ${ensure}rt::call_value(&(${emitExpr(env, scope, s.class)}), __args) }`);
    } else if (s.k === "var") {
      for (const d of s.decls) {
        const scope = { locals: new Set<string>() };
        const init = d.init ? emitExpr(env, scope, d.init) : "Value::Undefined";
        if (d.pattern.k === "name") {
          const id = sanitizeIdent(d.pattern.name);
          if (s.kind === "const") {
            lines.push(`pub static ${id}: LazyLock<Value> = LazyLock::new(|| ${init});`);
          } else {
            lines.push(`pub static ${id}: LazyLock<Mutex<Value>> = LazyLock::new(|| Mutex::new(${init}));`);
          }
          if (d.init?.k === "fn" && exportedLocals.has(d.pattern.name)) {
            // Registry call target must be a fn item: emit a shim.
            lines.push(`pub fn ${id}_call(__args: &[Value]) -> Value { ${ensure}rt::call_value(&(*${id}).clone(), __args) }`);
          }
        } else {
          const names: string[] = [];
          collectPatternNames(d.pattern as never, names);
          const tmp = `__destructure_${lines.length}`;
          lines.push(`static ${tmp}: LazyLock<Value> = LazyLock::new(|| ${init});`);
          for (const n of names) {
            lines.push(`pub static ${sanitizeIdent(n)}: LazyLock<Value> = LazyLock::new(|| (*${tmp}).clone().get(${rustStr(n)}));`);
          }
          loss(env, "T1", "aot/top-level-destructure",
            `top-level destructuring (${names.join(", ")}) emitted as per-name extraction by key; array patterns extract by name, not index`);
        }
      }
    } else if (s.k === "export" && s.default) {
      const scope = { locals: new Set<string>() };
      if (s.default.k === "fn") {
        lines.push(`pub fn __default(__args: &[Value]) -> Value { ${ensure}${emitFnBody(env, scope, s.default)} }`);
      } else if (s.default.k === "class") {
        lines.push(`pub fn __default(__args: &[Value]) -> Value { rt::call_value(&(${emitExpr(env, scope, s.default)}), __args) }`);
      } else {
        lines.push(`pub static __default: LazyLock<Value> = LazyLock::new(|| ${emitExpr(env, scope, s.default)});`);
      }
    } else if (s.k === "export") {
      for (const n of s.names) {
        if (n.local === "*") {
          loss(env, "T1", "aot/export-star",
            `export * from '${s.from ?? ""}' not re-emitted; importers resolve through the index to origin modules`);
          continue;
        }
        if (n.local !== n.exported && !s.from) {
          lines.push(`pub use self::${sanitizeIdent(n.local)} as ${sanitizeIdent(n.exported)};`);
        }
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

  if (initStmts.length) {
    const scope = { locals: new Set<string>() };
    const body = emitStmts(env, scope, initStmts);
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

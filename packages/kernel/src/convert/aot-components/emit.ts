// Crate assembly for Workflow 2: emitted components -> cargo-checkable
// Rust crates. Components partition into topo-ordered bins (module SCCs
// atomic, module/byte caps) exactly like Workflow 1 functions: one
// 212MB crate OOMs rustc / checks >25min, bins check in parallel and
// incrementally. Layout: <name>-rt (support/icons/wf1_stubs/child-state
// machinery, the one Value), <name>-bin-NN per bin, and the root crate
// re-exporting every module at its crate::components::<path> so
// consumers and emitted child references are unchanged. Each bin
// shims crate::{support,icons,wf1,wf1_stubs,child_*} from rt and
// re-exports the earlier-bin modules its code references, so emitted
// component code is byte-identical to the single-crate layout. With opts.wf1, components depend on the real Workflow 1
// functions crate: calls resolve to real emitted functions (crate::wf1)
// and support re-exports the one canonical Value from there. Only refs
// that cannot resolve to a wf1 item keep stubs (crate::wf1_stubs), each
// a named wf2/wf1-stub loss with its exact reason.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

/** Write only when content changed: re-emission must not invalidate
 *  cargo fingerprints for unchanged modules (shell iteration speed). */
export function writeIfChanged(path: string, content: string): void {
  if (existsSync(path) && readFileSync(path, "utf8") === content) return;
  writeFileSync(path, content);
}
import { dirname, isAbsolute, join } from "node:path";
import type { ComponentIndex, Loss, Module } from "../ir";
import {
  emitComponent, findComponentFn, moduleFile, modulePath,
  type EmittedComponent, type Wf1Ref,
} from "./component";
import { pascal, rustStr, snake } from "../aot/expr";
import {
  buildComponentResolver, structNameFor,
} from "./resolve-components";
import { buildWf1Resolver } from "./wf1-resolve";
import { extractIcons, iconTableRs, type IconData } from "../host-icons";
import { resolveUtilityClass, splitVariants }
  from "../frontend/tailwind-extra";
import type { CssClassTable } from "../frontend/lower";
import { THEME_DARK } from "./theme";
import { resolveSpecifierToModule } from "../frontend/resolve";
import { HOST_BINDINGS } from "../host";
import { isEmitFile, moduleRustPath, partitionModules }
  from "../aot/functions";

export type EmitCrateOptions = {
  outDir: string;
  crateName?: string;
  /** path to surface-node crate (surfaces track) */
  surfaceNodePath: string;
  mainRs?: string;
  /** px value of 1rem in the source app (deriveRemBase); default 16 */
  remBasePx?: number;
  /** app CSS custom properties for var() resolution */
  cssVars?: Record<string, string>;
  /** app CSS classes, included in the runtime class table */
  cssClasses?: CssClassTable;
  /** source app path: icon path data is extracted from its node_modules */
  appPath?: string;
  extraDeps?: Record<string, string>; // name -> toml value
  /** real Workflow 1 functions crate to depend on (name as in its Cargo.toml) */
  wf1?: { crateName: string; path: string };
  /** cap component modules per bin crate (SCCs stay atomic, so a bin
   *  may exceed the cap by one SCC); default 400 */
  maxModulesPerCrate?: number;
  /** cap emitted source bytes per bin crate; default 4_000_000 */
  maxSourceBytesPerCrate?: number;
};

export type EmitCrateResult = {
  components: EmittedComponent[];
  losses: Loss[];
  wf1Stubs: Wf1Ref[];
  files: string[];
  /** entries in the runtime class table emitted as data */
  classTableSize: number;
  /** shared runtime crate name (<crateName>-rt) */
  rtCrate: string;
  /** bin crates in topo order (deps are earlier bins only) */
  bins: { name: string; modules: number; bytes: number;
    deps: string[] }[];
};

/** Runtime class table as data: every class-shaped token in the corpus
 *  resolved through the one canonical utility resolver (the same order
 *  static lowering uses), plus app CSS classes and the theme/app
 *  custom-property table. Dynamic className (opaque props) resolves
 *  against this at render via __rt_apply_classes (value.rs); a token
 *  constructed at runtime that never appears as a corpus string, or
 *  outside the resolved subset, lands in Style.extra by name there. */
export function classTableRs(modules: Module[],
    opts: { cssVars?: Record<string, string>;
      cssClasses?: CssClassTable; remBasePx?: number } = {}):
    { code: string; size: number } {
  const tokens = new Set<string>(Object.keys(opts.cssClasses ?? {}));
  // Walk once per object identity: module graphs share subtrees (and may
  // cycle through parent refs); re-walking shared nodes is exponential
  // and OOM-killed whole-app conversion.
  const seen = new WeakSet<object>();
  const stack: unknown[] = [...modules];
  while (stack.length) {
    const x = stack.pop();
    if (typeof x === "string") {
      if (x.length <= 4096)
        for (const t of x.split(/\s+/))
          if (t && t.length <= 160
            && /^[a-zA-Z0-9_\-:\[\]\/.%#(),]+$/.test(t)) tokens.add(t);
    } else if (x && typeof x === "object") {
      if (seen.has(x)) continue;
      seen.add(x);
      for (const v of Object.values(x)) stack.push(v);
    }
  }
  const rows: string[] = [];
  for (const token of [...tokens].sort()) {
    const { variants, base } = splitVariants(token);
    const prefix = variants.join(":");
    const entries: [string, string, string][] = [];
    const decls = resolveUtilityClass(base);
    if (decls) {
      for (const d of decls) entries.push([prefix, d.property, d.value]);
    } else if (opts.cssClasses && Object.hasOwn(opts.cssClasses, base)) {
      const entry = opts.cssClasses[base]!;
      for (const d of entry.decls)
        entries.push([prefix, d.property, d.value]);
      for (const d of entry.variantDecls)
        entries.push([prefix ? `${prefix}:${d.variant}` : d.variant,
          d.property, d.value]);
    }
    if (!entries.length) continue;
    rows.push(`(${rustStr(token)}, &[${entries.map(([v, p, val]) =>
      `(${rustStr(v)}, ${rustStr(p)}, ${rustStr(val)})`).join(", ")}])`);
  }
  const vars = { ...THEME_DARK, ...(opts.cssVars ?? {}) };
  const varRows = Object.entries(vars).sort(([a], [b]) => a < b ? -1 : 1)
    .map(([k, v]) => `(${rustStr(k)}, ${rustStr(v)})`);
  const rem = opts.remBasePx ?? 16;
  const code = `
// @generated: canonical utility class table + theme/app CSS variables
// as data for dynamic className resolution at render.
pub static __RT_CLASS_TABLE: __RtClassTable = &[${rows.join(",\n")}];
pub static __RT_CSS_VARS: __RtVars = &[${varRows.join(",\n")}];
/// Surface env seeded with the app theme custom properties, so
/// runtime style objects referencing var(--theme-*) resolve on
/// Rune/TUI instead of dropping by name.
pub fn __rt_surface_env() -> surface_node::SurfaceEnv {
    surface_node::SurfaceEnv {
        rem_px: ${Number.isInteger(rem) ? `${rem}.0` : rem},
        viewport_width_px: 800.0,
        viewport_height_px: 500.0,
        container_width_px: Some(800.0),
        customs: __RT_CSS_VARS.iter()
            .map(|(k, v)| (k.to_string(), v.to_string())).collect(),
        ..Default::default()
    }
}
pub fn __rt_apply_class_expr(style: &mut Style, v: &Value) {
    __rt_apply_classes(style, v, __RT_CLASS_TABLE, __RT_CSS_VARS,
        ${Number.isInteger(rem) ? `${rem}.0` : rem});
}
`;
  return { code, size: rows.length };
}

const supportRs = () => readFileSync(
  join(import.meta.dir, "..", "aot", "value.rs"), "utf8");

function writeModTree(root: string, files: Map<string, string>,
    written: string[],
    // extra declarations per directory ("" = root): cross-bin
    // `pub use` re-exports living in that directory's mod.rs (or in
    // the sibling foo.rs when foo is also a module file).
    extraDecls: Map<string, string[]> = new Map()) {
  // files: relative path -> content; generate mod.rs chain
  const dirs = new Set<string>();
  for (const [rel, content] of files) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeIfChanged(full, content);
    written.push(full);
    let d = dirname(rel);
    while (d !== ".") { dirs.add(d); d = dirname(d); }
  }
  for (const dir of extraDecls.keys()) {
    let d = dir;
    while (d && d !== ".") { dirs.add(d); d = dirname(d); }
  }
  const children = new Map<string, Set<string>>();
  const addChild = (dir: string, name: string) => {
    if (!children.has(dir)) children.set(dir, new Set());
    children.get(dir)!.add(name);
  };
  for (const rel of files.keys()) {
    const d = dirname(rel);
    addChild(d === "." ? "" : d, rel.split("/").pop()!.replace(/\.rs$/, ""));
  }
  for (const d of dirs) addChild(dirname(d) === "." ? "" : dirname(d),
    d.split("/").pop()!);
  for (const dir of extraDecls.keys())
    if (!children.has(dir)) children.set(dir, new Set());
  for (const [dir, names] of children) {
    const rel = dir === "" ? "mod.rs" : `${dir}/mod.rs`;
    if (files.has(rel)) continue;
    const extra = [...(extraDecls.get(dir) ?? [])].sort();
    // foo.rs + foo/ collision: declare child modules inside foo.rs
    const sibling = dir === "" ? null : `${dir}.rs`;
    if (sibling && files.has(sibling)) {
      const full = join(root, sibling);
      const decls = [...names].sort()
        .map((n) => `pub mod ${n};`).concat(extra).join("\n") + "\n";
      writeIfChanged(full, readFileSync(full, "utf8") + "\n" + decls);
      continue;
    }
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeIfChanged(full, [...names].sort()
      .map((n) => `pub mod ${n};`).concat(extra).join("\n") + "\n");
    written.push(full);
  }
}

export function emitComponents(modules: Module[],
    components: ComponentIndex[],
    opts: { remBasePx?: number; wf1?: boolean;
      cssVars?: Record<string, string> } = {}): EmittedComponent[] {
  const byModule = new Map(modules.map((m) => [m.id, m]));
  // Canonical identity: one underlying function = one emission.
  // `export function Foo` + `export default Foo` (and memo/alias
  // wrappers of the same fn) are aliases of one component, not
  // duplicates: emit once under the canonical name (non-default
  // preferred), alias entries become type aliases. Distinct
  // functions whose names pascal-case to the same struct are
  // renamed deterministically instead of dropped.
  const identityOf = new Map<string, object>();
  for (const comp of components) {
    const mod = byModule.get(comp.module);
    const fn = mod ? findComponentFn(mod, comp.name) : null;
    if (fn) identityOf.set(`${comp.module}#${comp.name}`, fn);
  }
  const groups = new Map<object, ComponentIndex[]>();
  for (const comp of components) {
    const id = identityOf.get(`${comp.module}#${comp.name}`);
    if (!id) continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(comp);
  }
  const canonical = new Map<string, { id: string; structName: string }>();
  const takenByModule = new Map<string, Set<string>>();
  const claimName = (module: string, base: string, comp: ComponentIndex) => {
    const taken = takenByModule.get(module) ?? new Set<string>();
    takenByModule.set(module, taken);
    let name = base;
    if (taken.has(name)) {
      const distinguishing = pascal(comp.name.replace(/[^A-Za-z0-9]+/g, " "));
      name = distinguishing && distinguishing !== base
        ? `${base}${distinguishing}` : `${base}2`;
      let i = 2;
      while (taken.has(name)) name = `${base}${++i}`;
    }
    taken.add(name);
    return name;
  };
  for (const comp of components) {
    const key = `${comp.module}#${comp.name}`;
    if (canonical.has(key)) continue;
    const id = identityOf.get(key);
    const group = id ? groups.get(id)! : [comp];
    const head = group.find((c) => c.name !== "default") ?? group[0]!;
    const structName = claimName(head.module, structNameFor(head), head);
    for (const c of group)
      canonical.set(`${c.module}#${c.name}`,
        { id: head.id, structName });
  }
  const known = buildComponentResolver(modules, components, canonical);
  const wf1Resolve = opts.wf1 ? buildWf1Resolver(modules) : undefined;
  // Dynamic import() of a literal specifier: a promise of the module
  // namespace. Local modules build the namespace from their exports
  // (components as callable lazy elements, values/functions through
  // wf1 resolution, host re-exports as host bindings) and run the
  // wf1 module init for side effects. Provided host packages resolve
  // to their host namespace value. Anything else keeps the named
  // wf2/dynamic-import loss in expr.ts.
  const moduleIds = new Set(modules.map((m) => m.id));
  const exportNames = (moduleId: string, seen = new Set<string>()):
      string[] => {
    if (seen.has(moduleId)) return [];
    seen.add(moduleId);
    const mod = byModule.get(moduleId);
    if (!mod) return [];
    const names: string[] = [];
    for (const e of mod.exports) {
      if (e.exported === "*" && e.from) {
        const target = resolveSpecifierToModule(e.from, moduleId, moduleIds);
        if (target) for (const n of exportNames(target, seen))
          if (n !== "default" && !names.includes(n)) names.push(n);
      } else if (!names.includes(e.exported)) names.push(e.exported);
    }
    return names;
  };
  const dynamicImport = (fromModule: string, specifier: string,
      _losses: Loss[], wf1Refs: Wf1Ref[]): string | null => {
    const target = resolveSpecifierToModule(specifier, fromModule, moduleIds);
    if (!target) {
      const pkg = HOST_BINDINGS[specifier];
      if (pkg && pkg.tier === "provided")
        return `promise_resolved(host(${rustStr(specifier)}))`;
      return null;
    }
    const entries: string[] = [];
    for (const name of exportNames(target)) {
      const comp = known.resolveExport(target, name);
      if (comp) {
        entries.push(`(${rustStr(name)}, Value::func(|args: &[Value]| { ` +
          `let __props = args.get(0).cloned().unwrap_or(Value::obj(vec![])); ` +
          `Value::Node(std::boxed::Box::new(__rt_lazy_element(${rustStr(comp.id)}, Box::new(move || { ` +
          `let (__key, __existing) = crate::child_entry(${rustStr(comp.id)}, None); ` +
          `let mut __child = crate::components::${modulePath(comp.module)}::` +
          `${comp.structName}::new_with_state(__props, __existing); ` +
          `crate::store_child_entry(__key, (__child.state.clone(), ` +
          `__child.child_states.clone(), __child.dirty.clone(), ` +
          `__child.instance_id)); ` +
          `__child.render() })))) }))`);
        continue;
      }
      const r = wf1Resolve?.(target, name);
      if (r && "target" in r) {
        wf1Refs.push({ module: target, name, target: r.target,
          host: r.host });
        entries.push(`(${rustStr(name)}, ${r.target})`);
      } else {
        wf1Refs.push({ module: target, name,
          reason: r?.reason ?? "dynamic import namespace, no wf1 crate wired" });
        entries.push(`(${rustStr(name)}, Value::func(|args: &[Value]| ` +
          `crate::wf1_stubs::${modulePath(target)}::` +
          `${snake(name === "default" ? "default" : name)}(args)))`);
      }
    }
    const init = opts.wf1 && isEmitFile(target)
      ? `let _ = ${moduleRustPath(target,
          new Set(modules.map((m) => m.id.replace(
            /\.(tsx?|mts|cts|jsx?|mjs|cjs)$/, ""))))
          .replace(/^crate::/, "crate::wf1::")}::__init(); `
      : "";
    return `{ ${init}promise_resolved(Value::obj(vec![${entries.join(", ")}])) }`;
  };

  const out: EmittedComponent[] = [];
  const emittedIdentities = new Set<object>();
  for (const comp of components) {
    const mod = byModule.get(comp.module);
    if (!mod) continue;
    const key = `${comp.module}#${comp.name}`;
    const canon = canonical.get(key)!;
    const id = identityOf.get(key);
    if (id && emittedIdentities.has(id)) {
      // Alias of an already-emitted component: type alias when its
      // own struct name differs, nothing when it is the same name.
      const own = structNameFor(comp);
      const taken = takenByModule.get(comp.module)!;
      const alias = own !== canon.structName && !taken.has(own);
      if (alias) taken.add(own);
      out.push({
        id: comp.id, name: comp.name, module: comp.module,
        rustModule: modulePath(comp.module), structName: canon.structName,
        code: alias ? `pub type ${own} = ${canon.structName};` : "",
        losses: [], wf1Refs: [], handlers: [], effects: 0, stateSlots: 0,
      });
      continue;
    }
    if (id) emittedIdentities.add(id);
    out.push(emitComponent(mod, comp, known,
      { ...opts, wf1Resolve, dynamicImport,
        structName: canon.structName }));
  }
  return out;
}


// Child instance-state machinery, emitted into the rt crate;
// bins/root shim it to crate:: (see emitCrate).
const CHILD_STATE_RS =
"/// Child component instance state keyed by tree path, recursive so\n" +
"/// grandchildren persist across parent re-renders too. The dirty\n" +
"/// flag and instance id ride along so a setState from a resumed\n" +
"/// async body still marks the recreated child dirty and its\n" +
"/// in-flight async work stays owned by the same instance.\n" +
"pub type ChildEntry = (std::sync::Arc<std::sync::Mutex<Vec<support::Value>>>,\n" +
"    ChildStates, std::sync::Arc<std::sync::atomic::AtomicBool>, u64);\n" +
"#[derive(Clone, Default)]\n" +
"pub struct ChildStates(pub std::sync::Arc<std::sync::Mutex<\n" +
"    std::collections::HashMap<String, ChildEntry>>>);\n\n" +
"pub type ChildOrdinals = std::sync::Arc<std::sync::Mutex<\n" +
"    std::collections::HashMap<String, usize>>>;\n\n" +
"pub type ChildContext = Vec<(u64, ChildStates, ChildOrdinals)>;\n" +
"thread_local! {\n" +
"    static CHILD_STACK: std::cell::RefCell<ChildContext> =\n" +
"        const { std::cell::RefCell::new(Vec::new()) };\n" +
"}\n" +
"/// Global, not thread-local: async bodies create components on\n" +
"/// their own threads and instance ids must stay unique.\n" +
"static NEXT_INSTANCE: std::sync::atomic::AtomicU64 =\n" +
"    std::sync::atomic::AtomicU64::new(1);\n" +
"pub fn next_instance_id() -> u64 {\n" +
"    NEXT_INSTANCE.fetch_add(1, std::sync::atomic::Ordering::SeqCst) }\n" +
"/// Snapshot/restore the child-context stack across an async\n" +
"/// suspension: the spawned body thread starts with an empty\n" +
"/// thread-local stack, so child components created after an\n" +
"/// await would lose their tree-path state identity without it.\n" +
"pub fn child_context_snapshot() -> ChildContext {\n" +
"    CHILD_STACK.with(|s| s.borrow().clone()) }\n" +
"pub fn restore_child_context(ctx: ChildContext) {\n" +
"    CHILD_STACK.with(|s| *s.borrow_mut() = ctx); }\n" +
"pub fn push_child_context(id: u64, states: ChildStates,\n" +
"    ordinals: ChildOrdinals) {\n" +
"    CHILD_STACK.with(|s| s.borrow_mut().push((id, states, ordinals))); }\n" +
"pub fn pop_child_context() {\n" +
"    CHILD_STACK.with(|s| { s.borrow_mut().pop(); }); }\n" +
"/// Key = tree path within the rendering parent instance: explicit key\n" +
"/// prop, else render ordinal per component id. No parent `self` is\n" +
"/// captured, so child instantiation inside closures compiles.\n" +
"pub fn child_entry(child_id: &str, key: Option<String>)\n" +
"    -> (String, Option<ChildEntry>) {\n" +
"    if std::env::var_os(\"SLOP_TRACE_RENDER\").is_some() { eprintln!(\"entry {child_id}\"); }\n" +
"    CHILD_STACK.with(|s| {\n" +
"        let stack = s.borrow();\n" +
"        match stack.last() {\n" +
"            Some((_, states, ordinals)) => {\n" +
"                let k = match key {\n" +
"                    Some(k) => format!(\"{0}#key:{1}\", child_id, k),\n" +
"                    None => { let mut o = ordinals.lock().unwrap();\n" +
"                        let n = o.entry(child_id.to_string()).or_insert(0);\n" +
"                        let k = format!(\"{0}#{1}\", child_id, n); *n += 1; k }\n" +
"                };\n" +
"                let existing = states.0.lock().unwrap().get(&k).cloned();\n" +
"                (k, existing)\n" +
"            }\n" +
"            None => (format!(\"{0}#detached\", child_id), None),\n" +
"        }\n" +
"    })\n" +
"}\n" +
"pub fn store_child_entry(key: String, entry: ChildEntry) {\n" +
"    if std::env::var_os(\"SLOP_TRACE_RENDER\").is_some() { eprintln!(\"store {key}\"); }\n" +
"    CHILD_STACK.with(|s| {\n" +
"        if let Some((_, states, _)) = s.borrow().last() {\n" +
"            states.0.lock().unwrap().insert(key, entry);\n" +
"        }\n" +
"    });\n" +
"}\n";

export function emitCrate(modules: Module[], components: ComponentIndex[],
    opts: EmitCrateOptions): EmitCrateResult {
  const emitted = emitComponents(modules, components,
    { remBasePx: opts.remBasePx, wf1: !!opts.wf1, cssVars: opts.cssVars });
  const losses = emitted.flatMap((c) => c.losses);
  const wf1Map = new Map<string, Wf1Ref>();
  for (const c of emitted) for (const r of c.wf1Refs) {
    if (!r.target) wf1Map.set(`${r.module}#${r.name}`, r);
    else if (r.host && !wf1Map.has(`host#${r.module}#${r.name}`)) {
      wf1Map.set(`host#${r.module}#${r.name}`, r);
      losses.push({ tier: "T1", construct: "wf2/host-binding", file: r.module,
        line: 1, message: `${r.name} is import-then-export of host binding ${r.host}` });
    }
  }
  const stubSeen = new Set<string>();
  const wf1Stubs = [...wf1Map.values()].filter((r) => !r.target).filter((r) => {
    const key = `${moduleFile(r.module)}#${snake(r.name === "default" ? "default" : r.name)}`;
    if (stubSeen.has(key)) {
      losses.push({ tier: "T1", construct: "wf2/duplicate-stub", file: r.module,
        line: 1, message: `wf1 stub ${key} collides after snake_case; first kept` });
      return false;
    }
    stubSeen.add(key);
    return true;
  });
  for (const r of wf1Stubs)
    losses.push({ tier: "T1", construct: "wf2/wf1-stub", file: r.module,
      line: 1, message: `wf1 ${r.name} stubbed: ${r.reason ?? "unresolved"}` });

  const written: string[] = [];
  const crateName = opts.crateName ?? "wf2-components";
  const rtName = `${crateName}-rt`;
  const rtIdent = rtName.replace(/-/g, "_");
  const src = join(opts.outDir, "src");
  const cratesDir = join(opts.outDir, "crates");
  rmSync(src, { recursive: true, force: true }); // no stale modules
  rmSync(cratesDir, { recursive: true, force: true }); // no stale bins
  mkdirSync(src, { recursive: true });

  // components grouped by module file (multiple components per file merge)
  const compFiles = new Map<string, string[]>();
  for (const c of emitted) {
    const rel = moduleFile(c.module);
    if (!compFiles.has(rel)) compFiles.set(rel, []);
    compFiles.get(rel)!.push(c.code);
  }
  const header = "#[allow(unused_imports)]\nuse crate::support::*;\n" +
    "use std::sync::{Arc, Mutex};\n\n";
  const compCode = new Map([...compFiles]
    .map(([k, v]) => [k, header + v.join("\n")] as const));

  // Bin partitioning, same mechanism as Workflow 1 functions
  // (partitionModules): module SCCs atomic, topo-ordered bins under
  // module/byte caps, so bin i only depends on bins j < i. Edges are
  // the references actually emitted (crate::components::<path>::<Struct>
  // child refs, incl. dynamic-import namespaces and barrel-resolved
  // origins), not source imports: that is exactly what rustc must
  // resolve across crates. A path-shaped string literal can add a
  // false edge; worst case it merges an SCC, never breaks the DAG.
  const relOfPath = new Map([...compCode.keys()].map((rel) =>
    [rel.replace(/\.rs$/, "").split("/").join("::"), rel] as const));
  const edges = new Map<string, string[]>();
  for (const [rel, code] of compCode) {
    const tos = new Set<string>();
    for (const m of code.matchAll(
        /crate::components::([a-z0-9_]+(?:::[a-z0-9_]+)*)/g)) {
      const segs = m[1]!.split("::");
      for (let n = segs.length; n > 0; n--) {
        const t = relOfPath.get(segs.slice(0, n).join("::"));
        if (t) { if (t !== rel) tos.add(t); break; }
      }
    }
    edges.set(rel, [...tos].sort());
  }
  const weights = new Map([...compCode]
    .map(([k, v]) => [k, Buffer.byteLength(v)] as const));
  const binFiles = partitionModules([...compCode.keys()], edges,
    opts.maxModulesPerCrate ?? 400, weights,
    opts.maxSourceBytesPerCrate ?? 4_000_000);
  const width = String(Math.max(0, binFiles.length - 1)).length;
  const binNames = binFiles.map((_, i) =>
    `${crateName}-bin-${String(i).padStart(width, "0")}`);
  const binOf = new Map<string, number>();
  binFiles.forEach((files, i) => files.forEach((f) => binOf.set(f, i)));
  const binDeps = binFiles.map((files, i) => [...new Set(files
    .flatMap((f) => edges.get(f) ?? [])
    .map((t) => binOf.get(t)!).filter((j) => j !== i))]
    .sort((a, b) => a - b));

  // Re-export declarations placing external modules (rel -> owning
  // crate ident) into a components tree that may also hold own files.
  // A module segment that is also a directory (foo.rs + foo/bar.rs,
  // possibly split across bins) cannot be both `pub mod foo;` and
  // `pub use dep::components::foo;`: its items glob in instead, and
  // explicit child declarations shadow globbed ones.
  const reexportDecls = (own: Set<string>,
      external: Map<string, string>): Map<string, string[]> => {
    const containers = new Set<string>();
    const addAncestors = (rel: string) => {
      let d = dirname(rel.replace(/\.rs$/, ""));
      while (d !== ".") { containers.add(d); d = dirname(d); }
    };
    for (const rel of own) addAncestors(rel);
    for (const rel of external.keys()) addAncestors(rel);
    const decls = new Map<string, string[]>();
    const push = (dir: string, line: string) => {
      if (!decls.has(dir)) decls.set(dir, []);
      decls.get(dir)!.push(line);
    };
    for (const [rel, ident] of [...external].sort()) {
      const noExt = rel.replace(/\.rs$/, "");
      const path = noExt.split("/").join("::");
      if (containers.has(noExt))
        push(noExt, `pub use ${ident}::components::${path}::*;`);
      else {
        const dir = dirname(noExt);
        push(dir === "." ? "" : dir,
          `pub use ${ident}::components::${path};`);
      }
    }
    return decls;
  };

  // rt crate: support (one canonical Value + class table), icons,
  // wf1 stubs, child-state machinery. Checked once, shared by bins.
  const rtSrc = join(cratesDir, rtName, "src");
  mkdirSync(rtSrc, { recursive: true });
  const wf1Files = new Map<string, string[]>();
  for (const r of wf1Stubs) {
    const rel = moduleFile(r.module);
    if (!wf1Files.has(rel)) wf1Files.set(rel, [
      "use crate::support::*;\n"]);
    wf1Files.get(rel)!.push(
      `pub fn ${snake(r.name === "default" ? "default" : r.name)}` +
      `(args: &[Value]) -> Value { let _ = args; ` +
      `host(${rustStr("wf1:" + r.module + "#" + r.name)}).call(args) }`);
  }
  if (wf1Files.size)
    writeModTree(join(rtSrc, "wf1_stubs"),
      new Map([...wf1Files].map(([k, v]) => [k, v.join("\n") + "\n"])),
      written);
  const classTable = classTableRs(modules, {
    cssVars: opts.cssVars, cssClasses: opts.cssClasses,
    remBasePx: opts.remBasePx });
  writeIfChanged(join(rtSrc, "support.rs"), (opts.wf1
    ? `// @generated: one canonical Value, re-exported from Workflow 1.\n` +
      `pub use ${opts.wf1.crateName.replace(/-/g, "_")}::__slop::rt::*;\n`
    : supportRs()) + classTable.code);
  written.push(join(rtSrc, "support.rs"));
  // Icon path data (lucide + hugeicons) for the icons actually imported
  // by the emitted modules, extracted read-only from the source app.
  const iconSymbols = new Map<string, Set<string>>();
  for (const mod of modules) for (const imp of mod.imports) {
    if (imp.source !== "lucide-react"
      && imp.source !== "lucide-animated"
      && imp.source !== "@hugeicons/core-free-icons") continue;
    if (!iconSymbols.has(imp.source)) iconSymbols.set(imp.source, new Set());
    for (const b of imp.bindings)
      if (!b.typeOnly) iconSymbols.get(imp.source)!.add(b.imported);
  }
  const icons = new Map<string, IconData>();
  const missingIcons: string[] = [];
  for (const [source, symbols] of iconSymbols) {
    const found = opts.appPath ? extractIcons(opts.appPath, source)
      : new Map<string, IconData>();
    for (const sym of symbols) {
      const data = found.get(sym);
      if (data) icons.set(sym, data);
      else missingIcons.push(`${source}.${sym}`);
    }
  }
  for (const sym of missingIcons.sort())
    losses.push({ tier: "T1", construct: "wf2/icon-paths", file: "",
      line: 1, message: `icon ${sym} path data not found in source ` +
        `app node_modules; Icon node carries the name only` });
  writeIfChanged(join(rtSrc, "icons.rs"), iconTableRs(icons));
  written.push(join(rtSrc, "icons.rs"));
  writeIfChanged(join(rtSrc, "lib.rs"),
    "pub mod support;\npub mod icons;\n" +
    (wf1Stubs.length ? "pub mod wf1_stubs;\n" : "") +
    (opts.wf1
      ? `pub use ${opts.wf1.crateName.replace(/-/g, "_")} as wf1;\n` : "") +
    "\n" + CHILD_STATE_RS);
  written.push(join(rtSrc, "lib.rs"));
  const rtDeps = [
    `surface-node = { path = ${rustStr(opts.surfaceNodePath)} }`,
    `serde_json = "1"`,
    `regex = "1"`,
    ...(opts.wf1
      // wf1.path is relative to the root crate; rt sits two levels down
      ? [`${opts.wf1.crateName} = { path = ${rustStr(isAbsolute(opts.wf1.path)
          ? opts.wf1.path : "../../" + opts.wf1.path)} }`]
      : []),
  ];
  writeIfChanged(join(cratesDir, rtName, "Cargo.toml"),
    `[package]\nname = ${rustStr(rtName)}\n` +
    `version = "0.1.0"\nedition = "2021"\n\n[dependencies]\n` +
    rtDeps.join("\n") + "\n");
  written.push(join(cratesDir, rtName, "Cargo.toml"));

  // Shim: emitted component code addresses crate::{support,icons,wf1,
  // wf1_stubs,child_*,Child*}; every bin and the root re-export those
  // from rt so the code is identical in any bin.
  const shim =
    `pub use ${rtIdent}::{support, icons, ChildEntry, ChildStates, ` +
    `ChildOrdinals, ChildContext, next_instance_id, child_entry, ` +
    `store_child_entry, push_child_context, pop_child_context, ` +
    `child_context_snapshot, restore_child_context};\n` +
    (wf1Stubs.length ? `pub use ${rtIdent}::wf1_stubs;\n` : "") +
    (opts.wf1 ? `pub use ${rtIdent}::wf1;\n` : "");

  const bins: EmitCrateResult["bins"] = [];
  binFiles.forEach((files, i) => {
    const name = binNames[i]!;
    const binSrc = join(cratesDir, name, "src");
    mkdirSync(binSrc, { recursive: true });
    const own = new Set(files);
    const external = new Map<string, string>();
    for (const f of files) for (const t of edges.get(f) ?? [])
      if (!own.has(t))
        external.set(t, binNames[binOf.get(t)!]!.replace(/-/g, "_"));
    writeModTree(join(binSrc, "components"),
      new Map(files.map((f) => [f, compCode.get(f)!] as const)),
      written, reexportDecls(own, external));
    writeIfChanged(join(binSrc, "lib.rs"),
      shim + "pub mod components;\n");
    written.push(join(binSrc, "lib.rs"));
    const deps = [
      `${rtName} = { path = "../${rtName}" }`,
      ...binDeps[i]!.map((j) =>
        `${binNames[j]} = { path = "../${binNames[j]}" }`),
      `serde_json = "1"`,
      `regex = "1"`,
    ];
    writeIfChanged(join(cratesDir, name, "Cargo.toml"),
      `[package]\nname = ${rustStr(name)}\n` +
      `version = "0.1.0"\nedition = "2021"\n\n[dependencies]\n` +
      deps.join("\n") + "\n");
    written.push(join(cratesDir, name, "Cargo.toml"));
    bins.push({ name, modules: files.length,
      bytes: files.reduce((n, f) => n + weights.get(f)!, 0),
      deps: binDeps[i]!.map((j) => binNames[j]!) });
  });

  // Root crate: facade re-exporting every module at its original
  // crate::components::<path>, plus the rt shim and optional main.
  const allExternal = new Map([...compCode.keys()].map((rel) =>
    [rel, binNames[binOf.get(rel)!]!.replace(/-/g, "_")] as const));
  if (compCode.size)
    writeModTree(join(src, "components"), new Map(), written,
      reexportDecls(new Set(), allExternal));
  else {
    mkdirSync(join(src, "components"), { recursive: true });
    writeIfChanged(join(src, "components", "mod.rs"), "");
    written.push(join(src, "components", "mod.rs"));
  }
  writeIfChanged(join(src, "lib.rs"), shim + "pub mod components;\n");
  written.push(join(src, "lib.rs"));
  if (opts.mainRs) {
    writeIfChanged(join(src, "main.rs"), opts.mainRs);
    written.push(join(src, "main.rs"));
  }
  const deps = [
    `surface-node = { path = ${rustStr(opts.surfaceNodePath)} }`,
    `serde_json = "1"`,
    `regex = "1"`,
    ...(opts.wf1
      ? [`${opts.wf1.crateName} = { path = ${rustStr(opts.wf1.path)} }`] : []),
    ...Object.entries(opts.extraDeps ?? {}).map(([k, v]) => `${k} = ${v}`),
    `${rtName} = { path = "crates/${rtName}" }`,
    ...binNames.map((n) => `${n} = { path = "crates/${n}" }`),
  ];
  const members = [rtName, ...binNames];
  writeIfChanged(join(opts.outDir, "Cargo.toml"),
    `[package]\nname = ${rustStr(crateName)}\n` +
    `version = "0.1.0"\nedition = "2021"\n\n[dependencies]\n` +
    deps.join("\n") +
    "\n\n[profile.dev]\ndebug = 0\ncodegen-units = 16\n\n[workspace]\n" +
    `members = [${members.map((m) => rustStr("crates/" + m)).join(", ")}]\n`);
  written.push(join(opts.outDir, "Cargo.toml"));
  return { components: emitted, losses, wf1Stubs, files: written,
    classTableSize: classTable.size, rtCrate: rtName, bins };
}

export function lossSummary(losses: Loss[]) {
  const by = new Map<string, { construct: string; tier: string;
    files: Set<string>; occurrences: number }>();
  for (const l of losses) {
    const e = by.get(l.construct) ?? { construct: l.construct, tier: l.tier,
      files: new Set<string>(), occurrences: 0 };
    e.files.add(l.file); e.occurrences++;
    by.set(l.construct, e);
  }
  return [...by.values()]
    .map((e) => ({ construct: e.construct, tier: e.tier,
      files: e.files.size, occurrences: e.occurrences }))
    .sort((a, b) => b.occurrences - a.occurrences);
}

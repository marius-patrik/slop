// Crate assembly for Workflow 2: emitted components -> a cargo-checkable
// Rust crate. With opts.wf1, components depend on the real Workflow 1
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
import { dirname, join, relative } from "node:path";
import type { ComponentIndex, Loss, Module } from "../../ir";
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
import type { CssClassTable, CssSelectorRule } from "../frontend/lower";
import { THEME_DARK } from "./theme";
import { resolveSpecifierToModule } from "../frontend/resolve";
import { HOST_BINDINGS, hostSymbolTier } from "../host";
import { isEmitFile, moduleRustPath, partitionModules } from "../aot/functions";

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
  /** app CSS selector rules (attribute/tag/ancestor subjects),
   *  matched against the tree at materialize time */
  cssSelectorRules?: CssSelectorRule[];
  /** source app path: icon path data is extracted from its node_modules */
  appPath?: string;
  extraDeps?: Record<string, string>; // name -> toml value
  /** real Workflow 1 functions crate to depend on (name as in its Cargo.toml) */
  wf1?: { crateName: string; path: string };
  /** partition components into topo-ordered bin crates (module SCCs
   *  atomic, like wf1) when over either cap: one giant crate OOMs
   *  rustc. Root crate stays a facade at the same paths. */
  maxModulesPerCrate?: number;
  maxSourceBytesPerCrate?: number;
};

export type EmitCrateResult = {
  components: EmittedComponent[];
  losses: Loss[];
  wf1Stubs: Wf1Ref[];
  files: string[];
  /** entries in the runtime class table emitted as data */
  classTableSize: number;
  /** bin crate names when partitioned (topo order, deps first) */
  bins?: string[];
  /** shared runtime crate name when partitioned */
  rtCrate?: string;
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
      cssClasses?: CssClassTable; cssSelectorRules?: CssSelectorRule[];
      remBasePx?: number } = {}):
    { code: string; size: number } {
  // Imported stylesheet data (side-effect CSS imports resolved in
  // lowering, incl. node_modules sheets) merges with the app scan:
  // one class table, one selector-rule table, deduped by content.
  const cssClasses: CssClassTable = {};
  const mergeClasses = (table: CssClassTable) => {
    for (const [k, v] of Object.entries(table)) {
      const entry = cssClasses[k] ??= { decls: [], variantDecls: [] };
      for (const d of v.decls)
        if (!entry.decls.some((x) => x.property === d.property &&
            x.value === d.value)) entry.decls.push(d);
      for (const d of v.variantDecls)
        if (!entry.variantDecls.some((x) => x.variant === d.variant &&
            x.property === d.property && x.value === d.value))
          entry.variantDecls.push(d);
    }
  };
  mergeClasses(opts.cssClasses ?? {});
  for (const m of modules) if (m.cssClasses) mergeClasses(m.cssClasses);
  const tokens = new Set<string>(Object.keys(cssClasses));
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
    } else if (Object.hasOwn(cssClasses, base)) {
      const entry = cssClasses[base]!;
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
  // Only the matchable subset travels: tag/class/id/attribute
  // compounds with descendant/child combinators and :not(...).
  // State/structural pseudo-classes and pseudo-elements have no
  // node state to match against at materialize time.
  const selectorRuleSeen = new Set<string>();
  const allSelectorRules = [...(opts.cssSelectorRules ?? []),
    ...modules.flatMap((m) => m.cssSelectorRules ?? [])]
    .filter((r) => {
      const key = JSON.stringify(r);
      if (selectorRuleSeen.has(key)) return false;
      selectorRuleSeen.add(key);
      return true;
    });
  const selectorRows = allSelectorRules
    .filter((r) => !/::|:(hover|focus|active|visited|checked|disabled|enabled|first|last|nth|has|is|where|empty|target)\b|[+~]/.test(r.selector))
    .map((r) =>
    `(${rustStr(r.selector)}, ${rustStr(r.variant ?? "")}, &[${r.decls
      .map((d) => `(${rustStr(d.property)}, ${rustStr(d.value)})`)
      .join(", ")}])`);
  const code = `
// @generated: canonical utility class table + theme/app CSS variables
// as data for dynamic className resolution at render.
pub static __RT_CLASS_TABLE: __RtClassTable = &[${rows.join(",\n")}];
pub static __RT_CSS_VARS: __RtVars = &[${varRows.join(",\n")}];
/// App CSS selector rules as data: (selector, at-rule variant, decls).
pub static __RT_SELECTOR_RULES: __RtSelectorRules =
    &[${selectorRows.join(",\n")}];
/// Surface env seeded with the app theme custom properties, so
/// runtime style objects referencing var(--theme-*) resolve on
/// Rune/TUI instead of dropping by name.
pub fn __rt_surface_env() -> surface_node::SurfaceEnv {
    // One viewport: JS window.innerWidth/matchMedia and CSS variant
    // resolution shed at the same width.
    __rt_set_viewport(800.0, 500.0);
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
/// Register the class table with the canonical runtime so runtime
/// elements (useRender/createElement) resolve className too.
pub fn __rt_init_class_table() {
    __rt_register_class_applier(__rt_apply_class_expr);
    __rt_register_selector_rules(__RT_SELECTOR_RULES);
    __rt_register_icon_lookup(crate::icons::icon);
}
`;
  return { code, size: rows.length };
}

const supportRs = () => readFileSync(
  join(import.meta.dir, "..", "aot", "value.rs"), "utf8");

function writeModTree(root: string, files: Map<string, string>,
    written: string[]) {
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
  for (const [dir, names] of children) {
    const rel = dir === "" ? "mod.rs" : `${dir}/mod.rs`;
    if (files.has(rel)) continue;
    // foo.rs + foo/ collision: declare child modules inside foo.rs
    const sibling = dir === "" ? null : `${dir}.rs`;
    if (sibling && files.has(sibling)) {
      const full = join(root, sibling);
      const decls = [...names].sort()
        .map((n) => `pub mod ${n};`).join("\n") + "\n";
      writeIfChanged(full, readFileSync(full, "utf8") + "\n" + decls);
      continue;
    }
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeIfChanged(full, [...names].sort()
      .map((n) => `pub mod ${n};`).join("\n") + "\n");
    written.push(full);
  }
}

/** Unique Rust module file per source module. snake_case paths
 *  collide (GroupHeaderActions.tsx vs group-header-actions.tsx ->
 *  one group_header_actions.rs, duplicate struct definitions);
 *  colliding modules get deterministic _2/_3 suffixes by sorted
 *  module id, every reference uses the assigned path. */
export function moduleFilesFor(moduleIds: Iterable<string>):
    Map<string, string> {
  const byRel = new Map<string, string[]>();
  for (const id of new Set(moduleIds)) {
    const rel = moduleFile(id);
    if (!byRel.has(rel)) byRel.set(rel, []);
    byRel.get(rel)!.push(id);
  }
  const out = new Map<string, string>();
  for (const [rel, ids] of byRel) {
    ids.sort();
    ids.forEach((id, i) => out.set(id,
      i === 0 ? rel : rel.replace(/\.rs$/, `_${i + 1}.rs`)));
  }
  return out;
}
export const modulePathOfFile = (rel: string) =>
  rel.replace(/\.rs$/, "").split("/").join("::");

export function emitComponents(modules: Module[],
    components: ComponentIndex[],
    opts: { remBasePx?: number; wf1?: boolean;
      cssVars?: Record<string, string> } = {}): EmittedComponent[] {
  const fileOf = moduleFilesFor([
    ...modules.map((m) => m.id),
    ...components.map((c) => c.module),
    ...modules.flatMap((m) => m.imports
      .map((i) => i.resolved).filter(Boolean) as string[]),
  ]);
  const pathOf = (module: string) =>
    modulePathOfFile(fileOf.get(module) ?? moduleFile(module));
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
      // Type-only exports are erased: no runtime namespace member,
      // no wf1 stub, no loss (export interface / export type { X }).
      if (e.typeOnly) continue;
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
          `Value::Node(std::boxed::Box::new(__rt_lazy_element(${rustStr(name)}, Box::new(move || { ` +
          `let (__key, __existing) = crate::child_entry(${rustStr(comp.id)}, None); ` +
          `let mut __child = crate::components::${pathOf(comp.module)}::` +
          `${comp.structName}::new_with_state(__props, __existing); ` +
          `crate::store_child_entry(__key, (__child.state.clone(), ` +
          `__child.child_states.clone(), __child.dirty.clone(), ` +
          `__child.instance_id, __child.effect_deps.clone())); ` +
          `let __n = __child.render(); __child.run_effects(); __n ` +
          `})))) }))`);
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
          `crate::wf1_stubs::${pathOf(target)}::` +
          `${snake(name === "default" ? "default" : name)}(args)))`);
      }
    }
    const init = opts.wf1 && isEmitFile(target)
      ? `let _ = ${moduleRustPath(target,
          new Set(modules.map((m) => m.id.replace(
            /\.(tsx?|mts|cts|jsx?|mjs|cjs|json)$/, ""))))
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
        rustModule: pathOf(comp.module), structName: canon.structName,
        code: alias ? `pub type ${own} = ${canon.structName};` : "",
        losses: [], wf1Refs: [], handlers: [], effects: 0, stateSlots: 0,
      });
      continue;
    }
    if (id) emittedIdentities.add(id);
    out.push(emitComponent(mod, comp, known,
      { ...opts, wf1Resolve, dynamicImport, modulePathOf: pathOf,
        structName: canon.structName }));
  }
  return out;
}

/** Child-instance state runtime, shared verbatim by the single crate
 *  and the partitioned wf2-rt crate (one definition). */
const CHILD_STATE_RS = `
/// Child component instance state keyed by tree path, recursive so
/// grandchildren persist across parent re-renders too. The dirty
/// flag and instance id ride along so a setState from a resumed
/// async body still marks the recreated child dirty and its
/// in-flight async work stays owned by the same instance.
pub type ChildEntry = (std::sync::Arc<std::sync::Mutex<Vec<support::Value>>>,
    ChildStates, std::sync::Arc<std::sync::atomic::AtomicBool>, u64,
    std::sync::Arc<std::sync::Mutex<Vec<Option<support::Value>>>>);
#[derive(Clone, Default)]
pub struct ChildStates(pub std::sync::Arc<std::sync::Mutex<
    std::collections::HashMap<String, ChildEntry>>>);

pub type ChildOrdinals = std::sync::Arc<std::sync::Mutex<
    std::collections::HashMap<String, usize>>>;

pub type ChildContext = Vec<(u64, ChildStates, ChildOrdinals)>;
thread_local! {
    static CHILD_STACK: std::cell::RefCell<ChildContext> =
        const { std::cell::RefCell::new(Vec::new()) };
}
/// Global, not thread-local: async bodies create components on
/// their own threads and instance ids must stay unique.
static NEXT_INSTANCE: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(1);
pub fn next_instance_id() -> u64 {
    NEXT_INSTANCE.fetch_add(1, std::sync::atomic::Ordering::SeqCst) }
/// Snapshot/restore the child-context stack across an async
/// suspension: the spawned body thread starts with an empty
/// thread-local stack, so child components created after an
/// await would lose their tree-path state identity without it.
pub fn child_context_snapshot() -> ChildContext {
    CHILD_STACK.with(|s| s.borrow().clone()) }
pub fn restore_child_context(ctx: ChildContext) {
    CHILD_STACK.with(|s| *s.borrow_mut() = ctx); }
pub fn push_child_context(id: u64, states: ChildStates,
    ordinals: ChildOrdinals) {
    CHILD_STACK.with(|s| s.borrow_mut().push((id, states, ordinals))); }
pub fn pop_child_context() {
    CHILD_STACK.with(|s| { s.borrow_mut().pop(); }); }
/// Key = tree path within the rendering parent instance: explicit key
/// prop, else render ordinal per component id. No parent self is
/// captured, so child instantiation inside closures compiles.
pub fn child_entry(child_id: &str, key: Option<String>)
    -> (String, Option<ChildEntry>) {
    if std::env::var_os("SLOP_TRACE_RENDER").is_some() { eprintln!("entry {child_id}"); }
    CHILD_STACK.with(|s| {
        let stack = s.borrow();
        match stack.last() {
            Some((_, states, ordinals)) => {
                let k = match key {
                    Some(k) => format!("{0}#key:{1}", child_id, k),
                    None => { let mut o = ordinals.lock().unwrap();
                        let n = o.entry(child_id.to_string()).or_insert(0);
                        let k = format!("{0}#{1}", child_id, n); *n += 1; k }
                };
                let existing = states.0.lock().unwrap().get(&k).cloned();
                (k, existing)
            }
            None => (format!("{0}#detached", child_id), None),
        }
    })
}
pub fn store_child_entry(key: String, entry: ChildEntry) {
    if std::env::var_os("SLOP_TRACE_RENDER").is_some() { eprintln!("store {key}"); }
    CHILD_STACK.with(|s| {
        if let Some((_, states, _)) = s.borrow().last() {
            states.0.lock().unwrap().insert(key, entry);
        }
    });
}
`;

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
      // Import-then-export of a host binding (i18n/index.ts
      // `export default i18n` from 'i18next'): the value IS the host
      // binding, so the canonical registry decides the loss exactly
      // as for a direct import — provided symbols (i18next.default)
      // emit none; partial/missing keep one named loss. The host
      // string is `<source>.<imported>`; the source is the longest
      // registry key that prefixes it.
      const source = Object.keys(HOST_BINDINGS)
        .filter((k) => r.host!.startsWith(k + "."))
        .sort((a, b) => b.length - a.length)[0];
      const symbol = source ? r.host!.slice(source.length + 1) : null;
      const tier = source && symbol
        ? hostSymbolTier(source, symbol) : null;
      if (tier !== "provided")
        losses.push({ tier: "T1", construct: "wf2/host-binding",
          file: r.module, line: 1,
          message: tier === "partial"
            ? `${r.name} is import-then-export of partially provided ` +
              `host binding ${r.host}: ${HOST_BINDINGS[source!]?.remainder}`
            : `${r.name} is import-then-export of host binding ${r.host}` });
    }
  }
  const fileOf = moduleFilesFor([
    ...modules.map((m) => m.id),
    ...components.map((c) => c.module),
    ...wf1Map.values(),
  ].map((x) => typeof x === "string" ? x : x.module));
  const stubSeen = new Set<string>();
  const wf1Stubs = [...wf1Map.values()].filter((r) => !r.target).filter((r) => {
    const key = `${fileOf.get(r.module) ?? moduleFile(r.module)}#${snake(r.name === "default" ? "default" : r.name)}`;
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
  const src = join(opts.outDir, "src");
  rmSync(src, { recursive: true, force: true }); // no stale modules
  rmSync(join(opts.outDir, "crates"), { recursive: true, force: true });
  mkdirSync(src, { recursive: true });

  // components grouped by module file (multiple components per file merge)
  const compFiles = new Map<string, string[]>();
  for (const c of emitted) {
    const rel = fileOf.get(c.module) ?? moduleFile(c.module);
    if (!compFiles.has(rel)) compFiles.set(rel, []);
    compFiles.get(rel)!.push(c.code);
    // Code now lives in compFiles; retaining it on every emitted
    // record too doubles peak memory at app scale (OOM in wf2).
    c.code = "";
  }
  (globalThis as any).Bun?.gc?.(true);
  const header = "#[allow(unused_imports)]\nuse crate::support::*;\n" +
    "use std::sync::{Arc, Mutex};\n\n";
  // Joined per file only at write time: holding every joined copy
  // alongside the emitted codes doubles peak memory at app scale.
  const compContentOf = (rel: string) =>
    header + compFiles.get(rel)!.join("\n");

  // wf1 stubs grouped by module
  const wf1Files = new Map<string, string[]>();
  for (const r of wf1Stubs) {
    const rel = fileOf.get(r.module) ?? moduleFile(r.module);
    if (!wf1Files.has(rel)) wf1Files.set(rel, [
      "use crate::support::*;\n"]);
    wf1Files.get(rel)!.push(
      `pub fn ${snake(r.name === "default" ? "default" : r.name)}` +
      `(args: &[Value]) -> Value { let _ = args; ` +
      `host(${rustStr("wf1:" + r.module + "#" + r.name)}).call(args) }`);
  }
  const stubContent = new Map([...wf1Files].map(([k, v]) =>
    [k, v.join("\n") + "\n"]));

  // One Value identity: with a real wf1 crate, support re-exports the
  // canonical Value from it; standalone, the same source is emitted here.
  const classTable = classTableRs(modules, {
    cssVars: opts.cssVars, cssClasses: opts.cssClasses,
    cssSelectorRules: opts.cssSelectorRules,
    remBasePx: opts.remBasePx });
  const supportCode = (opts.wf1
    ? `// @generated: one canonical Value, re-exported from Workflow 1.\n` +
      `pub use ${opts.wf1.crateName.replace(/-/g, "_")}::__slop::rt::*;\n`
    : supportRs()) + classTable.code;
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
  const iconsCode = iconTableRs(icons);
  const extraDeps = Object.entries(opts.extraDeps ?? {})
    .map(([k, v]) => `${k} = ${v}`);
  const manifest = (name: string, deps: string[], workspace = "") =>
    `[package]\nname = ${rustStr(name)}\n` +
    `version = "0.1.0"\nedition = "2021"\n\n[dependencies]\n` +
    deps.join("\n") + "\n" + workspace;
  const write = (path: string, content: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeIfChanged(path, content);
    written.push(path);
  };

  // Partitioning: component files are the units, cross-component
  // references (crate::components::<module path>::<Struct>) are the
  // edges. Module SCCs stay atomic (partitionModules, shared with
  // wf1), bins are topo-ordered so bin deps only point backwards.
  const totalBytes = [...compFiles.values()]
    .reduce((n, v) => n + v.reduce((m, c) => m + c.length + 1, 0), 0);
  const partitioned = (opts.maxModulesPerCrate
      && compFiles.size > opts.maxModulesPerCrate)
    || (opts.maxSourceBytesPerCrate
      && totalBytes > opts.maxSourceBytesPerCrate);
  if (!partitioned) {
    writeModTree(join(src, "components"),
      new Map([...compFiles.keys()].map((rel) => [rel, compContentOf(rel)])),
      written);
    writeModTree(join(src, "wf1_stubs"), stubContent, written);
    write(join(src, "support.rs"), supportCode);
    write(join(src, "icons.rs"), iconsCode);
    write(join(src, "lib.rs"),
      `pub static COMPONENT_COUNT: usize = ${emitted.length};\n` +
      "pub mod support;\npub mod icons;\n" +
      // Zero components: no module tree is written, declare inline.
      (compFiles.size ? "pub mod components;\n" : "pub mod components {}\n") +
      (wf1Stubs.length ? "pub mod wf1_stubs;\n" : "") +
      (opts.wf1
        ? `pub use ${opts.wf1.crateName.replace(/-/g, "_")} as wf1;\n` : "") +
      CHILD_STATE_RS);
    if (opts.mainRs) write(join(src, "main.rs"), opts.mainRs);
    write(join(opts.outDir, "Cargo.toml"),
      manifest(opts.crateName ?? "wf2-components", [
        `surface-node = { path = ${rustStr(opts.surfaceNodePath)} }`,
        `serde_json = "1"`,
        `regex = "1"`,
        ...(opts.wf1
          ? [`${opts.wf1.crateName} = { path = ${rustStr(opts.wf1.path)} }`]
          : []),
        ...extraDeps,
      ], "\n[profile.dev]\ndebug = 0\ncodegen-units = 16\n\n[workspace]\n"));
    return { components: emitted, losses, wf1Stubs, files: written,
      classTableSize: classTable.size };
  }

  const pathOf = (rel: string) =>
    rel.replace(/\.rs$/, "").split("/").join("::");
  const relOfPath = new Map([...compFiles.keys()]
    .map((rel) => [pathOf(rel), rel]));
  // Longest known module-path prefix of a crate::components:: ref.
  const refTarget = (segs: string[]): string | null => {
    for (let n = segs.length; n > 0; n--) {
      const rel = relOfPath.get(segs.slice(0, n).join("::"));
      if (rel) return rel;
    }
    return null;
  };
  const REF_RE = /crate::components::([a-z0-9_]+(?:::[a-z0-9_]+)+)::/g;
  const edges = new Map<string, string[]>();
  for (const [rel, codes] of compFiles) {
    const tos = new Set<string>();
    for (const code of codes) for (const m of code.matchAll(REF_RE)) {
      const t = refTarget(m[1]!.split("::"));
      if (t && t !== rel) tos.add(t);
    }
    edges.set(rel, [...tos].sort());
  }
  const weights = new Map([...compFiles]
    .map(([rel, codes]) =>
      [rel, codes.reduce((n, c) => n + c.length + 1, 0)]));
  const binFiles = partitionModules([...compFiles.keys()], edges,
    opts.maxModulesPerCrate ?? Number.MAX_SAFE_INTEGER,
    weights, opts.maxSourceBytesPerCrate);
  const width = String(binFiles.length - 1).length;
  const binNames = binFiles.map((_, i) =>
    `wf2-bin-${String(i).padStart(width, "0")}`);
  const binOf = new Map<string, number>();
  binFiles.forEach((files, i) => files.forEach((f) => binOf.set(f, i)));
  const binDeps = binFiles.map((files, i) => {
    const deps = new Set<number>();
    for (const f of files) for (const t of edges.get(f) ?? []) {
      const j = binOf.get(t)!;
      if (j !== i) deps.add(j);
    }
    return [...deps].sort((a, b) => a - b);
  });
  // Cross-bin refs name the owning bin crate; own-bin refs keep the
  // crate::components:: path, and crate::support/icons/wf1/wf1_stubs/
  // child-state resolve through each bin's wf2-rt re-exports, so
  // emitted component code is otherwise unchanged.
  const rewrite = (code: string, own: number) =>
    code.replace(REF_RE, (whole, path: string) => {
      const t = refTarget(path.split("::"));
      if (!t) return whole;
      const j = binOf.get(t)!;
      return j === own ? whole
        : `::${binNames[j]!.replace(/-/g, "_")}::components::${path}::`;
    });

  // wf2-rt: the one support/icons/stubs/child-state definition.
  const rtDir = join(opts.outDir, "crates", "wf2-rt");
  writeModTree(join(rtDir, "src", "wf1_stubs"), stubContent, written);
  write(join(rtDir, "src", "support.rs"), supportCode);
  write(join(rtDir, "src", "icons.rs"), iconsCode);
  write(join(rtDir, "src", "lib.rs"),
    "#![allow(dead_code, non_snake_case, non_camel_case_types, unused)]\n" +
    "pub mod support;\npub mod icons;\n" +
    (wf1Stubs.length ? "pub mod wf1_stubs;\n" : "") +
    (opts.wf1
      ? `pub use ${opts.wf1.crateName.replace(/-/g, "_")} as wf1;\n` : "") +
    CHILD_STATE_RS);
  const wf1Path = opts.wf1
    ? (opts.wf1.path.startsWith("/") ? opts.wf1.path
      : relative(rtDir, join(opts.outDir, opts.wf1.path)))
    : null;
  write(join(rtDir, "Cargo.toml"), manifest("wf2-rt", [
    `surface-node = { path = ${rustStr(opts.surfaceNodePath)} }`,
    `serde_json = "1"`,
    `regex = "1"`,
    ...(opts.wf1
      ? [`${opts.wf1.crateName} = { path = ${rustStr(wf1Path!)} }`] : []),
    ...extraDeps,
  ]));

  const rtReexports =
    "pub use wf2_rt::{support, icons" +
    (wf1Stubs.length ? ", wf1_stubs" : "") +
    ", ChildEntry, ChildStates, ChildOrdinals, ChildContext" +
    ", next_instance_id, child_context_snapshot, restore_child_context" +
    ", push_child_context, pop_child_context, child_entry" +
    ", store_child_entry};\n" +
    (opts.wf1 ? "pub use wf2_rt::wf1;\n" : "");
  binFiles.forEach((files, i) => {
    const dir = join(opts.outDir, "crates", binNames[i]!);
    writeModTree(join(dir, "src", "components"),
      new Map(files.map((rel) =>
        [rel, rewrite(compContentOf(rel), i)])), written);
    write(join(dir, "src", "lib.rs"),
      "#![allow(dead_code, non_snake_case, non_camel_case_types, unused)]\n" +
      "pub mod components;\n" + rtReexports);
    write(join(dir, "Cargo.toml"), manifest(binNames[i]!, [
      `wf2-rt = { path = "../wf2-rt" }`,
      `serde_json = "1"`,
      `regex = "1"`,
      ...binDeps[i]!.map((j) =>
        `${binNames[j]} = { path = "../${binNames[j]}" }`),
      ...extraDeps,
    ]));
  });

  // Root facade: same paths as the single crate. components tree
  // merges per-module leaves from their owning bins; a file module
  // with child modules globs its own items and names children.
  type Tree = { leaf?: string; children: Map<string, Tree> };
  const root: Tree = { children: new Map() };
  for (const rel of [...compFiles.keys()].sort()) {
    const segs = rel.replace(/\.rs$/, "").split("/");
    let node = root;
    for (const seg of segs) {
      if (!node.children.has(seg))
        node.children.set(seg, { children: new Map() });
      node = node.children.get(seg)!;
    }
    node.leaf = `${binNames[binOf.get(rel)!]!.replace(/-/g, "_")}` +
      `::components::${segs.join("::")}`;
  }
  const renderTree = (node: Tree, depth: number): string => {
    const pad = "    ".repeat(depth);
    const lines: string[] = [];
    for (const [name, child] of [...node.children].sort()) {
      if (child.leaf && !child.children.size) {
        lines.push(`${pad}pub use ${child.leaf};`);
      } else {
        lines.push(`${pad}pub mod ${name} {`);
        if (child.leaf)
          lines.push(`${pad}    pub use ${child.leaf}::*;`);
        lines.push(renderTree(child, depth + 1));
        lines.push(`${pad}}`);
      }
    }
    return lines.join("\n");
  };
  write(join(src, "lib.rs"),
    "#![allow(dead_code, non_snake_case, non_camel_case_types, unused)]\n" +
    `pub static COMPONENT_COUNT: usize = ${emitted.length};\n` +
    rtReexports +
    "pub mod components {\n" + renderTree(root, 1) + "\n}\n");
  if (opts.mainRs) write(join(src, "main.rs"), opts.mainRs);
  const members = ["wf2-rt", ...binNames];
  write(join(opts.outDir, "Cargo.toml"),
    manifest(opts.crateName ?? "wf2-components", [
      `surface-node = { path = ${rustStr(opts.surfaceNodePath)} }`,
      `serde_json = "1"`,
      `regex = "1"`,
      `wf2-rt = { path = "crates/wf2-rt" }`,
      ...binNames.map((n) => `${n} = { path = "crates/${n}" }`),
      ...extraDeps,
    ], "\n[profile.dev]\ndebug = 0\ncodegen-units = 16\n\n[workspace]\n" +
      `members = [${members.map((m) => rustStr("crates/" + m)).join(", ")}]\n`));
  return { components: emitted, losses, wf1Stubs, files: written,
    classTableSize: classTable.size, bins: binNames, rtCrate: "wf2-rt" };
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

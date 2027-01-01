// Workflow 2 component layer: TSX component IR -> Rust struct + render
// method producing a surface-node tree. Generic expr/stmt emission lives in
// expr.ts (shared-core candidate); this file is the component-specific
// layer: props, hook state slots, handlers, effects, JSX -> Node, child
// components, wf1 function calls by module path.
import type { ComponentIndex, Expr, Loss, Module, Pattern } from "../ir";
import {
  EmitCtx, declaredNames, emitExpr, emitPatternBind, emitStmts, freeNames,
  pascal, patternNames, rustIdent, rustStr, snake,
} from "../aot/expr";
import { THEME_DARK } from "./theme";
import {
  structNameFor, type ComponentResolver, type ResolvedComponent,
} from "./resolve-components";
import { HOST_BINDINGS, hostSymbolTier } from "../host";

export type Wf1Ref = { module: string; name: string;
  /** real wf1 Rust expression when resolved; stubbed with reason otherwise */
  target?: string; reason?: string; host?: string };
export type EmittedComponent = {
  id: string; name: string; module: string;
  rustModule: string; structName: string;
  code: string; losses: Loss[]; wf1Refs: Wf1Ref[];
  handlers: string[]; effects: number; stateSlots: number;
};

export const modulePath = (file: string) => file
  .replace(/\.(tsx?|jsx?|mts|cts|mjs|cjs)$/, "")
  .split("/").map((p) => snake(p) || "x").join("::");
export const moduleFile = (file: string) => file
  .replace(/\.(tsx?|jsx?|mts|cts|mjs|cjs)$/, "")
  .split("/").map((p) => snake(p) || "x").join("/") + ".rs";

type HandlerDef = { id: string; fn: Expr; captured: string[] };
type EffectDef = { index: number; fn: Expr; deps?: Expr; layout: boolean;
  captured: string[] };

const KIND_MAP: Record<string, string> = {
  button: "Button", input: "Input", select: "Select", textarea: "Input",
  img: "Image", svg: "Icon", table: "Table", ul: "List", ol: "List",
  dialog: "Overlay",
};
const EVENT_MAP: Record<string, string> = {
  onClick: "click", onChange: "change", onSubmit: "submit",
  onKeyDown: "key", onKeyUp: "key", onPress: "press",
};

export function findComponentFn(mod: Module, name: string): Expr | null {
  const localFns = new Map<string, Expr>();
  for (const s of mod.body) {
    if (s.k === "fnDecl") localFns.set(s.name, s.fn);
    else if (s.k === "var") for (const d of s.decls)
      if (d.pattern.k === "name" && d.init?.k === "fn")
        localFns.set(d.pattern.name, d.init);
  }
  const unwrap = (e: Expr | undefined, depth = 0): Expr | null => {
    if (!e || depth > 6) return null;
    if (e.k === "fn") return e;
    if (e.k === "name") return localFns.get(e.name) ?? null;
    if (e.k === "call") {
      const callee = e.callee.k === "name" ? e.callee.name
        : e.callee.k === "member" ? e.callee.name : "";
      if (!/^(memo|forwardRef|observer|lazy|with[A-Z]\w*)$/.test(callee))
        return null;
      for (const a of e.args) {
        const inner = unwrap(a.expr, depth + 1);
        if (inner) return inner;
      }
    }
    return null;
  };
  for (const s of mod.body) {
    if (s.k === "fnDecl" && s.name === name) return s.fn;
    if (s.k === "var") for (const d of s.decls)
      if (d.pattern.k === "name" && d.pattern.name === name) {
        const fn = unwrap(d.init);
        if (fn) return fn;
      }
    if (s.k === "export" && name === "default" && s.default) {
      const fn = unwrap(s.default);
      if (fn) return fn;
    }
  }
  return null;
}

export function emitComponent(mod: Module, comp: ComponentIndex,
    knownComponents: Set<string> | ComponentResolver,
    opts: { remBasePx?: number; cssVars?: Record<string, string>;
      structName?: string;
      wf1Resolve?: import("./wf1-resolve").Wf1Resolver } = {}): EmittedComponent {
  const remBasePx = opts.remBasePx ?? 16;
  const fn = findComponentFn(mod, comp.name);
  const losses: Loss[] = [];
  const wf1Refs: Wf1Ref[] = [];
  const structName = opts.structName ?? structNameFor(comp);
  if (!fn || fn.k !== "fn") {
    losses.push({ tier: "T2", construct: "wf2/component-not-found",
      file: mod.id, line: comp.line, message: `component ${comp.name} body not found` });
    return { id: comp.id, name: comp.name, module: mod.id,
      rustModule: modulePath(mod.id), structName,
      code: `pub struct ${structName} { pub props: Value, ` +
        `pub state: Arc<Mutex<Vec<Value>>>, ` +
        `pub child_states: crate::ChildStates, ` +
        `pub dirty: Arc<std::sync::atomic::AtomicBool>, ` +
        `pub instance_id: u64 }\nimpl ${structName} { ` +
        `pub fn new(props: Value) -> Self { Self::new_with_state(props, None) } ` +
        `pub fn new_with_state(props: Value, existing: Option<crate::ChildEntry>) ` +
        `-> Self { match existing { Some((state, child_states, dirty, instance_id)) => ` +
        `${structName} { props, state, child_states, dirty, instance_id }, ` +
        `None => ${structName} { props, ` +
        `state: Arc::new(Mutex::new(vec![])), ` +
        `child_states: crate::ChildStates::default(), ` +
        `dirty: Arc::new(std::sync::atomic::AtomicBool::new(false)), ` +
        `instance_id: crate::next_instance_id() } } } ` +
        `pub fn is_dirty(&self) -> bool { ` +
        `self.dirty.load(std::sync::atomic::Ordering::SeqCst) } ` +
        `pub fn take_dirty(&self) -> bool { ` +
        `self.dirty.swap(false, std::sync::atomic::Ordering::SeqCst) } ` +
        `pub fn pending_async(&self) -> usize { async_pending_for(self.instance_id) } ` +
        `pub fn wait_async(&self, timeout_ms: u64) -> bool { ` +
        `async_wait_for(self.instance_id, timeout_ms) } ` +
        `pub fn dispatch(&mut self, _handler: &str, _event: Value) -> Value { Value::Undefined } ` +
        `pub fn handler_ids(&self) -> Vec<&'static str> { vec![] } ` +
        `pub fn run_effects(&mut self) -> Vec<Value> { vec![] } ` +
        `pub fn render(&mut self) -> Node { Node::new(Kind::Custom) } }`,
      losses, wf1Refs,
      handlers: [], effects: 0, stateSlots: 0 };
  }

  // Module-level declarations (consts like SidebarContext, helper
  // fns, let bindings): components reference them by bare name; the
  // real items live in the Workflow 1 functions crate as statics/fns.
  // Resolving them as globals split identity (context objects).
  const moduleDecls = new Map<string, "value" | "mutex" | "fn">();
  for (const s of mod.body) {
    if (s.k === "fnDecl" || s.k === "classDecl")
      moduleDecls.set(s.name, "fn");
    else if (s.k === "var") for (const d of s.decls)
      if (d.pattern.k === "name")
        moduleDecls.set(d.pattern.name, s.kind === "const" ? "value" : "mutex");
  }
  const imports = new Map<string, { source: string; resolved: string | null;
    kind: string; imported: string }>();
  for (const imp of mod.imports) for (const b of imp.bindings)
    if (!b.typeOnly) imports.set(b.local,
      { source: imp.source, resolved: imp.resolved, kind: imp.kind,
        imported: b.imported });

  const handlers: HandlerDef[] = [];
  const localFns = new Map<string, Expr>();
  // Module-level functions (incl. local custom hooks): real wf1 items.
  const moduleFns = new Set<string>();
  for (const stmt of mod.body) {
    if (stmt.k === "fnDecl") moduleFns.add(stmt.name);
    if (stmt.k === "var")
      for (const d of stmt.decls)
        if (d.pattern.k === "name") moduleFns.add(d.pattern.name);
  }
  for (const s of fn.body) {
    if (s.k === "fnDecl") localFns.set(s.name, s.fn);
    if (s.k === "var") for (const d of s.decls)
      if (d.pattern.k === "name" && d.init?.k === "fn")
        localFns.set(d.pattern.name, d.init);
  }
  const propsPattern = fn.params[0]?.pattern;
  const propsNames = propsPattern ? patternNames(propsPattern) : new Set<string>();
  const effects: EffectDef[] = [];
  const stateInits: { init?: Expr; kind: string }[] = [];
  const stateNames = new Map<string, number>();   // value name -> slot
  const setterNames = new Map<string, number>();  // setter name -> slot
  let hookSlot = 0;

  /** Render locals a handler/effect/local-fn actually references (incl.
   * transitively through local fns), excluding names rebindable in a
   * method: props, state slots, setters, imports, local fns themselves. */
  const referencedLocals = (fnExpr: Expr, env: Set<string>,
      visited = new Set<string>()): string[] => {
    const free = new Set<string>();
    freeNames(fnExpr, new Set(), free);
    const declared = declaredNames(fnExpr);
    const out: string[] = [];
    for (const name of free) {
      if (localFns.has(name) && !visited.has(name)) {
        visited.add(name);
        for (const n of referencedLocals(localFns.get(name)!, env, visited))
          if (!out.includes(n)) out.push(n);
        continue;
      }
      if (!env.has(name) || declared.has(name) || propsNames.has(name) ||
          stateNames.has(name) || setterNames.has(name) ||
          imports.has(name) || localFns.has(name) || name === "__captures")
        continue;
      if (!out.includes(name)) out.push(name);
    }
    return out;
  };
  /** Names that should have been captured but were not in scope at the
   * registration site (declared later / block-scoped elsewhere). */
  const uncapturedLocals = (fnExpr: Expr, captured: string[]): string[] => {
    const free = new Set<string>();
    freeNames(fnExpr, new Set(), free);
    const declared = declaredNames(fnExpr);
    return [...free].filter((name) =>
      !captured.includes(name) && !declared.has(name) &&
      !propsNames.has(name) && !stateNames.has(name) &&
      !setterNames.has(name) && !imports.has(name) &&
      !localFns.has(name) && name !== "__captures" &&
      name !== "event");
  };
  /** Local fns referenced from inside a closure in this body: those need
   * closure bindings in the captures map (self is unavailable there).
   * Async handler/effect/local bodies run on a spawned thread where
   * self is equally unavailable, so their direct local-fn references
   * need closure bindings too (includeDirect). Transitive: a bound
   * local fn referencing another local fn needs that one bound. */
  const neededLocalClosures = (root: Expr,
      includeDirect = false): Set<string> => {
    const needed = new Set<string>();
    const walk = (x: unknown, inFn: boolean) => {
      if (!x || typeof x !== "object") return;
      const o = x as Record<string, unknown>;
      if (o.k === "fn") {
        const free = new Set<string>();
        freeNames(o.body, new Set(), free);
        freeNames(o.exprBody, new Set(), free);
        for (const n of free) if (localFns.has(n)) needed.add(n);
        inFn = true;
      }
      for (const v of Object.values(o)) {
        if (Array.isArray(v)) v.forEach((y) => walk(y, inFn));
        else walk(v, inFn);
      }
    };
    walk(root, false);
    if (includeDirect) {
      const free = new Set<string>();
      freeNames(root, new Set(), free);
      for (const n of free) if (localFns.has(n)) needed.add(n);
    }
    for (let grew = true; grew;) {
      grew = false;
      for (const name of [...needed]) {
        const free = new Set<string>();
        freeNames(localFns.get(name)!, new Set(), free);
        for (const n of free)
          if (localFns.has(n) && n !== name && !needed.has(n)) {
            needed.add(n); grew = true;
          }
      }
    }
    return needed;
  };
  /** Async closure spawn with the child-context stack propagated into
   * the suspended body's thread, so child components created after an
   * await keep their tree-path state identity. */
  const asyncSpawn = (body: string): string =>
    `spawn_async({ let __child_ctx = crate::child_context_snapshot(); ` +
    `move || -> Value { crate::restore_child_context(__child_ctx); ` +
    `${body} } })`;
  const localClosureBinds = (mctx: EmitCtx, needed: Set<string>): string[] => {
    if (!needed.size) return [];
    const out: string[] = [];
    for (const name of needed) {
      if (!mctx.env.has(name)) {
        mctx.env.add(name);
        out.push(`let mut ${rustIdent(name)} = Value::Undefined;`);
      }
    }
    for (const name of needed) {
      const fnExpr = localFns.get(name)!;
      out.push(`${rustIdent(name)} = ${emitExpr(fnExpr, mctx)};`);
      out.push(`${rustIdent("__captures")}.lock().unwrap().insert(` +
        `${rustStr("__local:" + name)}.to_string(), ${rustIdent(name)}.clone());`);
    }
    return out;
  };
  const extraCaptures = (free: Set<string>, c: EmitCtx): string[] => {
    const out: string[] = [];
    for (const name of free)
      if (localFns.has(name) && !c.shadowed.has(name))
        for (const n of referencedLocals(localFns.get(name)!, c.env))
          if (!out.includes(n)) out.push(n);
    return out;
  };
  const snapshotCode = (key: string, names: string[], c: EmitCtx) =>
    names.length && c.captureStore
      ? names.map((n) => `${c.captureStore}.lock().unwrap().insert(` +
          `${rustStr(key + ":" + n)}.to_string(), ${rustIdent(n)}.clone());`)
          .join(" ")
      : "";
  const callName = (name: string, argsRust: string, c: EmitCtx) => {
    if (!c.inMethod || !localFns.has(name)) return null;
    if (c.inClosure && c.captureStore)
      // `self` cannot be captured by a 'static Value closure; local fns
      // are bound as closures in the captures map at method entry.
      // argsRust is already a slice literal (`&[...]` from emitArgs,
      // `&[event.clone()]` from handler dispatch).
      return `__rt_capture_get(&${c.captureStore}, ${rustStr("__local:" + name)})` +
        `.call(${argsRust})`;
    const names = referencedLocals(localFns.get(name)!, c.env);
    const caps = names.length
      ? `std::collections::HashMap::from([${names.map((n) =>
          `(${rustStr(n)}.to_string(), ${rustIdent(n)}.clone())`).join(", ")}])`
      : "std::collections::HashMap::new()";
    return `self.local_${snake(name)}(${argsRust}, &${caps})`;
  };
  let inNew = false;
  const resolveName = (name: string, ctx: EmitCtx): string | null => {
    if (setterNames.has(name)) {
      const slot = setterNames.get(name)!;
      if (inNew) return `host(${rustStr("setState:" + slot)})`;
      // Setter captures the state Arc and the dirty flag: a setState
      // from a resumed async body (another thread) marks the component
      // dirty so the app loop re-renders with the preserved state.
      return `{ let __st = self.state.clone(); ` +
        `let __dirty = self.dirty.clone(); ` +
        `Value::func(move |args: &[Value]| { ` +
        `let __v = args.get(0).cloned().unwrap_or(Value::Undefined); ` +
        `let __next = match &__v { Value::Func(_) | Value::FuncMut(_) => ` +
        `{ let __cur = __st.lock().unwrap()[${slot}].clone(); __v.call(&[__cur]) }, ` +
        `_ => __v }; __st.lock().unwrap()[${slot}] = __next; ` +
        `__dirty.store(true, std::sync::atomic::Ordering::SeqCst); ` +
        `Value::Undefined }) }`;
    }
    if (stateNames.has(name))
      return inNew
        ? `__rt_slot(&__inits, ${stateNames.get(name)})`
        : `__rt_slot(&self.state, ${stateNames.get(name)})`;
    const imp = imports.get(name);
    if (!imp) {
      const decl = moduleDecls.get(name);
      if (decl && name !== comp.name) {
        const r = opts.wf1Resolve?.(mod.id, name);
        if (r && "target" in r) {
          wf1Refs.push({ module: mod.id, name, target: r.target, host: r.host });
          return r.target;
        }
        wf1Refs.push({ module: mod.id, name,
          reason: r?.reason ?? "module-level declaration, no wf1 crate wired" });
        return `Value::func(|args: &[Value]| crate::wf1_stubs::${modulePath(mod.id)}::` +
          `${snake(name)}(args))`;
      }
      return null;
    }
    if (imp.resolved) {
      const r = opts.wf1Resolve?.(imp.resolved, imp.imported);
      if (r && "target" in r) {
        wf1Refs.push({ module: imp.resolved, name: imp.imported,
          target: r.target, host: r.host });
        return r.target;
      }
      wf1Refs.push({ module: imp.resolved, name: imp.imported,
        reason: r?.reason ?? "no wf1 crate wired (standalone components crate)" });
      return `Value::func(|args: &[Value]| crate::wf1_stubs::${modulePath(imp.resolved)}::` +
        `${snake(imp.imported === "default" ? "default" : imp.imported)}(args))`;
    }
    // Canonical host registry (src/convert/host.ts): provided symbols
    // resolve through support::host_call with real semantics and emit
    // no loss; partial symbols keep a loss naming the remainder.
    const tier = hostSymbolTier(imp.source, imp.imported);
    if (tier !== "provided")
      ctx.loss("T1", "wf2/host-binding", tier === "partial"
        ? `${name} from '${imp.source}' is partially provided: ` +
          `${HOST_BINDINGS[imp.source]?.remainder}`
        : `${name} from '${imp.source}' needs a host binding`);
    return `host(${rustStr(imp.source + "." + imp.imported)})`;
  };

  const ctx = new EmitCtx({
    resolveName, callName, extraCaptures, asyncSpawn,
    jsx: (e, c) => `Value::Node(std::boxed::Box::new(${emitJsx(e, c)}))`,
    hookDecl: (pattern, hook, c) => emitHookDecl(pattern, hook, c),
    hookStmt: (hook, c) => emitHookStmt(hook, c),
  });
  ctx.file = mod.id; ctx.line = comp.line; ctx.losses = losses;
  ctx.returnKind = "node";
  ctx.cssVars = { ...(opts.cssVars ?? {}), ...(mod.cssVars ?? {}) };

  function emitHookDecl(pattern: Pattern, hook: Extract<Expr, { k: "hook" }>,
      c: EmitCtx): string | null {
    if (c.inClosure) {
      c.loss("T1", "wf2/hook-in-closure",
        `${hook.name} inside a closure; bound Undefined (invalid React)`);
      return emitPatternBind(pattern, "Value::Undefined", c);
    }
    const slot = hookSlot++;
    const arg0 = hook.args[0]?.expr;
    switch (hook.name) {
      case "useState": case "useReducer": {
        stateInits[slot] = { init: hook.name === "useReducer"
          ? hook.args[1]?.expr : arg0, kind: hook.name };
        const items = pattern.k === "array" ? pattern.items : [];
        const valName = items[0]?.k === "name" ? items[0].name : null;
        const setName = items[1]?.k === "name" ? items[1].name : null;
        if (valName) { stateNames.set(valName, slot); c.env.add(valName); }
        if (setName) { setterNames.set(setName, slot); c.env.add(setName); }
        if (hook.name === "useReducer")
          c.loss("T1", "wf2/use-reducer",
            "useReducer dispatch sets state directly; reducer fn not applied");
        const lines: string[] = [];
        if (valName) lines.push(
          `let mut ${rustIdent(valName)} = self.state.lock().unwrap()[${slot}].clone();`);
        if (setName) lines.push(
          `let mut ${rustIdent(setName)} = ${resolveName(setName, c)};`);
        return lines.join("\n");
      }
      case "useRef": {
        stateInits[slot] = { init: arg0, kind: "useRef" };
        if (pattern.k === "name") {
          stateNames.set(pattern.name, slot); c.env.add(pattern.name);
          return `let mut ${rustIdent(pattern.name)} = self.state.lock().unwrap()[${slot}].clone();`;
        }
        return emitPatternBind(pattern, `__rt_slot(&self.state, ${slot})`, c);
      }
      case "useMemo": {
        stateInits[slot] = { kind: "none" };
        const v = arg0 ? `${emitExpr(arg0, c)}.call(&[])` : "Value::Undefined";
        return emitPatternBind(pattern, v, c);
      }
      case "useCallback": {
        stateInits[slot] = { kind: "none" };
        return emitPatternBind(pattern,
          arg0 ? emitExpr(arg0, c) : "Value::Undefined", c);
      }
      case "useId": {
        stateInits[slot] = { kind: "none" };
        return emitPatternBind(pattern,
          `Value::s(${rustStr(":" + snake(comp.name) + ":")})`, c);
      }
      case "useContext": {
        stateInits[slot] = { kind: "none" };
        const ctxExpr = arg0 ? emitExpr(arg0, c) : "Value::Undefined";
        return emitPatternBind(pattern,
          `host("react.useContext").call(&[${ctxExpr}])`, c);
      }
      case "useSyncExternalStore": {
        stateInits[slot] = { kind: "none" };
        const args = hook.args.map((a) => emitExpr(a.expr, c)).join(", ");
        return emitPatternBind(pattern,
          `host("react.useSyncExternalStore").call(&[${args}])`, c);
      }
      case "useTransition": case "useDeferredValue":
      case "useImperativeHandle": case "useOptimistic":
      case "useActionState": case "useDebugValue":
      case "useInsertionEffect": {
        stateInits[slot] = { kind: "none" };
        const args = hook.args.map((a) => emitExpr(a.expr, c)).join(", ");
        return emitPatternBind(pattern,
          `host(${rustStr("react." + hook.name)}).call(&[${args}])`, c);
      }
      default: {
        // Custom hook: ordinary call through wf1/host resolution.
        stateInits[slot] = { kind: "none" };
        const callee = resolveName(hook.name, c) ??
          (localFns.has(hook.name) && c.env.has(hook.name)
            ? `${rustIdent(hook.name)}.clone()` : null) ??
          `host(${rustStr(hook.name)})`;
        if (!imports.has(hook.name) && !localFns.has(hook.name) &&
            !moduleFns.has(hook.name))
          c.loss("T1", "wf2/custom-hook-host",
            `custom hook ${hook.name} resolved via host/wf1 binding`);
        const args = hook.args.map((a) => emitExpr(a.expr, c)).join(", ");
        if (hook.name === "useTranslation"
          && imports.get(hook.name)?.source !== "react-i18next")
          return emitPatternBind(pattern,
            `Value::obj(vec![("t", host("t")), ("i18n", host("i18n"))])`, c);
        return emitPatternBind(pattern, `${callee}.call(&[${args}])`, c);
      }
    }
  }

  function emitHookStmt(hook: Extract<Expr, { k: "hook" }>,
      c: EmitCtx): string | null {
    if (c.inClosure && (hook.name === "useEffect" ||
        hook.name === "useLayoutEffect")) {
      c.loss("T1", "wf2/effect-in-closure",
        `${hook.name} inside a closure; not registered (invalid React)`);
      return "";
    }
    if (hook.name === "useEffect" || hook.name === "useLayoutEffect") {
      const index = effects.length;
      const fnExpr = hook.args[0]?.expr ?? { k: "undef" as const };
      const captured = referencedLocals(fnExpr, c.env);
      effects.push({ index, fn: fnExpr,
        deps: hook.args[1]?.expr, layout: hook.name === "useLayoutEffect",
        captured });
      const deps = hook.args[1]?.expr
        ? emitExpr(hook.args[1].expr, c) : "Value::Undefined";
      const snap = snapshotCode(`effect_${index}`, captured, c);
      return `${snap ? snap + " " : ""}self.register_effect(${index}, ${deps});`;
    }
    return null; // other bare hooks: generic expression path
  }

  function emitJsx(e: Extract<Expr, { k: "jsx" }>, c: EmitCtx): string {
    // Custom properties declared on this node apply to itself and
    // descendants (CSS inheritance); restore for siblings.
    const ownVars: Record<string, string> = {};
    for (const d of e.style?.decls ?? [])
      if (d.property.startsWith("--")) ownVars[d.property.slice(2)] = d.value;
    if (!Object.keys(ownVars).length) return emitJsxInner(e, c);
    const prev = c.cssVars;
    c.cssVars = { ...prev, ...ownVars };
    try { return emitJsxInner(e, c); } finally { c.cssVars = prev; }
  }
  function emitJsxInner(e: Extract<Expr, { k: "jsx" }>, c: EmitCtx): string {
    const tag = typeof e.tag === "string" ? e.tag
      : e.tag.k === "member" && e.tag.object.k === "name"
        ? `${e.tag.object.name}.${e.tag.name}` : null;
    if (tag === null) {
      c.loss("T2", "wf2/jsx-dynamic-tag", "dynamic JSX tag not emitted");
      return `Node::new(Kind::Custom)`;
    }
    if (tag === "") {
      // Fragment: children render in place; attrs/handlers have no node.
      const fragChildren = e.children.map((ch) => ch.k === "jsxText"
        ? `Node::text(${rustStr(ch.text)})`
        : `(${emitExpr(ch, c)}).to_node()`);
      return `{ let mut __n = Node::new(Kind::Fragment); ` +
        `__n.children = vec![${fragChildren.join(", ")}]; ` +
        `${styleCode(e, c, "__n", remBasePx)} __n }`;
    }
    const attrs: string[] = [];
    const handlerList: string[] = [];
    const snapshots: { id: string; names: string[] }[] = [];
    const wrap = (expr: string) => snapshots.length
      ? `{ ${snapshots.map((sn) => snapshotCode(sn.id, sn.names, c))
          .filter(Boolean).join(" ")} ${expr} }`
      : expr;
    let keyExpr: string | null = null;
    const spreadProps: string[] = [];
    const propPairs: string[] = [];
    for (const a of e.attrs) {
      if ("spread" in a) {
        spreadProps.push(emitExpr(a.spread, c));
        continue;
      }
      if (a.name === "key") {
        keyExpr = a.value === true ? `Value::s("true")` : emitExpr(a.value, c);
        continue;
      }
      if (/^on[A-Z]/.test(a.name)) {
        const id = `${snake(comp.name)}_h${handlers.length}`;
        const fnExpr: Expr = a.value === true
          ? { k: "undef" }
          : a.value.k === "fn" ? a.value
          : { k: "fn", params: [{ pattern: { k: "name", name: "event" } }],
              body: [{ k: "return", value: { k: "call", callee: a.value,
                args: [{ expr: { k: "name", name: "event" } }] } }],
              arrow: true };
        const captured = referencedLocals(fnExpr, c.env);
        handlers.push({ id, fn: fnExpr, captured });
        snapshots.push({ id, names: captured });
        if (a.value !== true)
          propPairs.push(`(${rustStr(a.name)}, ${emitExpr(a.value, c)})`);
        handlerList.push(`Handler { event: ${rustStr(EVENT_MAP[a.name] ??
          a.name.slice(2).toLowerCase())}.to_string(), name: ${rustStr(id)}.to_string() }`);
        continue;
      }
      if (a.name === "className" || a.name === "style") continue; // in e.style
      const v = a.value === true ? "Value::Bool(true)" : emitExpr(a.value, c);
      attrs.push(`(${rustStr(a.name)}.to_string(), (${v}).to_json())`);
      propPairs.push(`(${rustStr(a.name)}, ${v})`);
    }
    const children = e.children.map((ch) => ch.k === "jsxText"
      ? `Node::text(${rustStr(ch.text)})`
      : `(${emitExpr(ch, c)}).to_node_shallow()`);
    const childVec = `vec![${children.join(", ")}]`;
    // Children as unevaluated Values for component props: lazy
    // elements stay unrendered until the child inserts them.
    const childValues = e.children.map((ch) => ch.k === "jsxText"
      ? `Value::s(${rustStr(ch.text)})`
      : `(${emitExpr(ch, c)})`);
    const childValueVec = `vec![${childValues.join(", ")}]`;
    // Spread props merged into node attrs at runtime; a spread `children`
    // key becomes node children when no explicit children were written.
    const spreadCode = spreadProps.map((sp) =>
      `if let Value::Object(__m) = &(${sp}) { ` +
      `for (__k, __v) in __m.lock().unwrap().iter() { ` +
      `if __k == "children" { if __n.children.is_empty() { ` +
      `__n.children = __v.to_node_shallow().children; } } ` +
      `else if __k != "className" && __k != "style" { ` +
      `__n.attrs.insert(__k.clone(), __v.to_json()); } } } `).join("");

    if (tag === "") {
      return wrap(`{ let mut __n = Node::new(Kind::Fragment); ` +
        `__n.children = ${childVec}; ${spreadCode} __n }`);
    }
    if (/^[A-Z]/.test(tag) || tag.includes(".")) {
      let imp = imports.get(tag) ?? imports.get(tag.split(".")[0]!);
      // Alias chain ending at a host member (const Select =
      // SelectPrimitive.Root): the tag is that host component.
      if (!(knownComponents instanceof Set)) {
        const hostRef = knownComponents.hostComponent(mod, tag);
        if (hostRef && (!imp || imp.resolved))
          imp = { source: hostRef.source, resolved: null,
            kind: "host", imported: hostRef.imported };
      }
      if (imp?.source === "lucide-react"
        || imp?.source === "lucide-animated"
        || imp?.source === "@hugeicons/core-free-icons") {
        const symbol = imp.imported === "default" ? tag : imp.imported;
        return wrap(`{ let mut __n = Node::new(Kind::Icon); ` +
          `__n.attrs.insert("icon".to_string(), serde_json::json!(${rustStr(symbol)})); ` +
          `__n.attrs.insert("name".to_string(), serde_json::json!(${rustStr(symbol)})); ` +
          `if let Some((__vb, __paths)) = crate::icons::icon(${rustStr(symbol)}) { ` +
          `__n.attrs.insert("viewBox".to_string(), serde_json::json!(__vb)); ` +
          `if let Ok(__p) = serde_json::from_str::<serde_json::Value>(__paths) { ` +
          `__n.attrs.insert("paths".to_string(), __p); } } ` +
          `${styleCode(e, c, "__n", remBasePx)} __n }`);
      }
      const resolved: ResolvedComponent | null =
        knownComponents instanceof Set
          ? (() => {
              const id = imp?.resolved ? `${imp.resolved}#${imp.imported}`
                : `${mod.id}#${tag}`;
              if (!knownComponents.has(id)) return null;
              const [m, n] = [id.slice(0, id.lastIndexOf("#")),
                id.slice(id.lastIndexOf("#") + 1)];
              return { id, module: m, name: n,
                structName: structNameFor({ module: m, name: n }) };
            })()
          : knownComponents.resolveTag(mod, tag);
      if (resolved) {
        // Props: spread first (later explicit props win), then explicit
        // props + handlers, then children. className/style decls merge
        // onto the child root node below (React className forwarding).
        const propsCode = `{ let __props = Value::obj(vec![]); ` +
          spreadProps.map((sp) =>
            `if let Value::Object(__m) = &(${sp}) { for (__k, __v) in ` +
            `__m.lock().unwrap().iter() { __props.set_member(__k, __v.clone()); } } `).join("") +
          propPairs.map((pp) => {
            const m = pp.match(/^\("([^"]+)", (.+)\)$/s)!;
            return `__props.set_member(${rustStr(m[1]!)}, ${m[2]}); `;
          }).join("") +
          `__props.set_member("children", Value::arr(${childValueVec})); __props }`;
        const keyCode = keyExpr
          ? `Some((${keyExpr}).to_js_string())` : "None";
        // Lazy element: props evaluate now (parent render), the
        // child renders at insertion under its providers.
        const style = styleCode(e, c, "__n", remBasePx);
        // Style variant conditions reference parent locals; clone
        // them into the lazy closure so later parent uses still work.
        const styleLocals = [...new Set(
          [...style.matchAll(/\bv_[A-Za-z0-9_]+/g)].map((m) => m[0]))];
        const styleClones = styleLocals
          .map((n) => `let ${n} = ${n}.clone(); `).join("");
        return wrap(`{ let __props = ${propsCode}; ` +
          `let __key_str: Option<String> = ${keyCode}; ${styleClones}` +
          `__rt_lazy_element(Box::new(move || { ` +
          `let (__key, __existing) = ` +
          `crate::child_entry(${rustStr(resolved.id)}, __key_str.clone()); ` +
          `let mut __child = crate::components::${modulePath(resolved.module)}::` +
          `${resolved.structName}::new_with_state(__props, __existing); ` +
          `crate::store_child_entry(__key, (__child.state.clone(), ` +
          `__child.child_states.clone(), __child.dirty.clone(), ` +
          `__child.instance_id)); ` +
          `let mut __n = __child.render(); ` +
          `__n.attrs.insert("component".to_string(), serde_json::json!(${rustStr(tag)})); ` +
          `__n.key = __key_str; ` +
          `${style} __n })) }`);
      }
      // React context Provider: <Ctx.Provider value={v}>children</...>
      // Set the context's current value while children render, then
      // restore — useContext reads _currentValue (value.rs). Without
      // this every context consumer saw the default (useSidebar threw).
      if (tag.endsWith(".Provider")) {
        const base = tag.slice(0, -".Provider".length);
        const valuePair = propPairs.find((pp) =>
          pp.startsWith('("value", '));
        if (valuePair && !imp?.source.startsWith("@base-ui/")) {
          const valueCode = valuePair.slice('("value", '.length, -1);
          const ctxCode = emitExpr({ k: "name", name: base }, c);
          return wrap(`{ let __ctx = ${ctxCode}; ` +
            `let __prev = __ctx.get("_currentValue"); ` +
            `if std::env::var_os("SLOP_TRACE_CONTEXT").is_some() { ` +
            `eprintln!("provider ${tag} set"); } ` +
            `if std::env::var_os("SLOP_TRACE_CONTEXT").is_some() { ` +
            `eprintln!("provider value type={} ctx={:p}", (${valueCode}).type_of(), __ctx.object_ptr()); } ` +
            `__ctx.set("_currentValue", ${valueCode}); ` +
            `let __children: Vec<Node> = ${childVec}.into_iter()` +
            `.map(__rt_materialize).collect(); ` +
            `__ctx.set("_currentValue", __prev); ` +
            `let mut __n = Node::new(Kind::Fragment); ` +
            `__n.attrs.insert("component".to_string(), ` +
            `serde_json::json!(${rustStr(tag)})); ` +
            `__n.children = __children; __n }`);
        }
      }
      // Semantic host components with exact element equivalents.
      // Base UI primitives (menu/dialog/select/toast/popover/...): the
      // compound member name determines the real node structure —
      // Trigger/Item/Close are buttons, Popup/Positioner/Viewport are
      // overlays, Root/Portal/Provider are fragments. Behaviour that
      // has no node equivalent (positioning, focus trap, open state,
      // animation) is a named loss, never a placeholder.
      // Kind + the DOM element Base UI actually renders (tag attr, so the
      // converted tree diffs against the React tree element-for-element).
      // Only elements verified from Base UI's rendered output are claimed;
      // unknown members carry no tag rather than a guessed one.
      const baseUi = ((): { kind: string; tag: string | null;
          member: string; pkg: string; exact: boolean } | null => {
        if (!imp?.source.startsWith("@base-ui/")) return null;
        const member = tag.includes(".") ? tag.split(".").pop()!
          : imp.imported.split(".").pop()!;
        const pkg = imp.source.split("/").pop()!;
        // Direct root primitives: @base-ui/react/button exports `Button`
        // itself (rendered as <button>), likewise Input/Separator. These
        // have no `.Root` member; matching only "Root" dropped Button to
        // a tagless Box (round-3 DIFF defect).
        const directRoot = !tag.includes(".") &&
          member.toLowerCase() === pkg.replace(/-/g, "");
        if (member === "Root" || directRoot) {
          if (pkg === "switch" || pkg === "checkbox")
            return { kind: "Toggle", tag: "button", member, pkg, exact: false };
          if (pkg === "slider") return { kind: "Slider", tag: "div", member, pkg, exact: false };
          if (pkg === "input") return { kind: "Input", tag: "input", member, pkg, exact: false };
          if (pkg === "button") return { kind: "Button", tag: "button", member, pkg, exact: false };
          if (pkg === "separator") return { kind: "Box", tag: "div", member, pkg, exact: false };
          if (["tabs", "radio-group", "scroll-area", "progress",
               "collapsible", "toolbar", "toggle-group", "accordion",
               "fieldset", "form", "number-field", "otp-field",
               "autocomplete", "combobox"].includes(pkg))
            return { kind: "Box", tag: "div", member, pkg, exact: false };
          if (pkg === "avatar") return { kind: "Box", tag: "span", member, pkg, exact: false };
          return { kind: "Fragment", tag: null, member, pkg, exact: false };
        }
        if (["Provider", "Portal", "Group"].includes(member))
          return { kind: "Fragment", tag: null, member, pkg, exact: false };
        // Items render as divs (role=menuitem/option) but stay focusable
        // Button kind; triggers/close/tab render real <button>s.
        if (["Item", "CheckboxItem", "RadioItem"].includes(member))
          return { kind: "Button", tag: "div", member, pkg, exact: false };
        if (["Trigger", "Close", "Action", "SubmenuTrigger", "Tab",
             "Toggle"].includes(member))
          return { kind: "Button", tag: "button", member, pkg, exact: false };
        if (["Popup", "Positioner", "Viewport", "Backdrop", "Content"]
            .includes(member))
          return { kind: "Overlay", tag: "div", member, pkg, exact: false };
        if (["Icon", "Indicator", "Arrow", "CheckboxItemIndicator",
             "ItemIndicator", "ScrollUpArrow", "ScrollDownArrow"]
            .includes(member))
          return { kind: "Icon", tag: "svg", member, pkg, exact: false };
        if (member === "Input") return { kind: "Input", tag: "input", member, pkg, exact: false };
        if (member === "Image") return { kind: "Image", tag: "img", member, pkg, exact: false };
        if (member === "Separator") return { kind: "Box", tag: "div", member, pkg, exact: false };
        // Title/Description/Label/Value/ItemText/Panel/List/
        // Track/Thumb/Fallback/...: structural box with real children.
        return { kind: "Box", tag: null, member, pkg, exact: false };
      })();
      const baseUiKind = baseUi?.kind ?? null;
      // Members whose rendered node + props + children are exact and
      // carry no behaviour of their own (titles, labels, separators,
      // images, indicators, direct button/input/avatar/separator):
      // no host-semantics loss. Roots/triggers/popups/items keep the
      // named loss: open state, positioning and focus are behaviour.
      const baseUiExact = !!baseUi && (
        ["Title", "Description", "Label", "GroupLabel", "ItemText",
         "Separator", "Image", "Fallback", "List", "Group", "Value",
         "Arrow", "Indicator", "Icon", "CheckboxItemIndicator",
         "RadioItemIndicator", "ItemIndicator", "ScrollUpArrow",
         "ScrollDownArrow"].includes(baseUi.member)
        || (["button", "input", "separator", "avatar"].includes(baseUi.pkg)
          && (baseUi.member === "Root"
            || baseUi.member.toLowerCase()
              === baseUi.pkg.replace(/-/g, ""))));
      const embedKind = imp?.source.includes("monaco") ? "monaco"
        : imp?.source.includes("xyflow") ? "xyflow"
        : imp?.source.includes("tiptap") ? "tiptap"
        : imp?.source.includes("xterm") ? "xterm" : null;
      // Compound host primitives (cmdk, react-resizable-panels,
      // dnd-kit sortable, ...): the member name determines the node
      // kind exactly as it does for Base UI; behaviour stays a named
      // host-component-semantics loss below.
      const compoundMember = imp && !imp.resolved
        ? (tag.includes(".") ? tag.split(".").pop()!
          : imp.imported.split(".").pop()!) : null;
      const compoundKind = !baseUiKind && imp && !imp.resolved
          && imp.source !== "react" && !imp.source.startsWith("motion/")
          && imp.source !== "framer-motion"
        ? compoundMember === "Root" || compoundMember === "Provider"
            || compoundMember === "Context" || compoundMember === "Portal"
          ? "Fragment"
          : ["Trigger", "Item", "Close", "Tab", "Action", "Toggle"]
              .includes(compoundMember!) ? "Button"
          : compoundMember === "Input" ? "Input"
          : ["Popup", "Positioner", "Viewport", "Backdrop", "Overlay",
             "Content"].includes(compoundMember!) ? "Overlay"
          : ["Icon", "Indicator", "Arrow"].includes(compoundMember!)
            ? "Icon"
          : compoundMember!.endsWith("Context")
              || compoundMember!.endsWith("Provider") ? "Fragment"
          : compoundMember!.endsWith("Overlay") ? "Overlay"
          : ["List", "Group", "Panel", "Separator", "Title",
             "Description", "Label", "Empty", "Handle", "Track",
             "Thumb", "Value", "Fallback", "Image"].includes(compoundMember!)
            ? "Box"
          : null
        : null;
      const hostKind = baseUiKind
        ?? compoundKind
        ?? (embedKind ? "Embed" : null)
        ?? (imp?.source === "react" &&
          (["Fragment", "Suspense", "StrictMode"].includes(imp.imported) ||
           ["React.Fragment", "React.Suspense", "React.StrictMode"]
             .includes(tag))
        ? "Fragment"
        : imp?.source === "@hugeicons/react" ? "Icon"
        : (imp?.source === "@tanstack/react-query"
            && imp.imported === "QueryClientProvider")
          || (imp?.source === "react-i18next"
            && imp.imported === "I18nextProvider")
          || (imp?.source === "motion/react"
            && ["MotionConfig", "LayoutGroup"].includes(imp.imported))
          ? "Fragment"
        : imp?.source === "motion/react" && imp.imported === "AnimatePresence"
          ? "Fragment"
        : imp?.source === "motion/react" && tag.startsWith("motion.")
          ? (KIND_MAP[tag.slice(7)] ?? "Box") : null);
      // motion/react animation props: static initial/animate/transition
      // objects become a canonical enter-animation spec + rest style
      // (surface-node motion.rs animates it). Dynamic values, springs,
      // gestures, layout and exit-on-unmount stay named losses.
      const motionCode = ((): string => {
        if (imp?.source !== "motion/react" || !tag.startsWith("motion."))
          return "";
        const prop = (name: string) => {
          const a = e.attrs.find((x) => "name" in x && x.name === name);
          return a && "value" in a && a.value !== true ? a.value : null;
        };
        const num = (x: Expr | undefined): number | null =>
          x?.k === "lit" && typeof x.value === "number" ? x.value
          : x?.k === "unary" && x.op === "-" ? (() => {
              const n = num(x.expr); return n === null ? null : -n; })()
          : null;
        const obj = (x: Expr | null): Map<string, Expr> | null => {
          if (x?.k !== "object") return null;
          const m = new Map<string, Expr>();
          for (const p of x.props) {
            if ("spread" in p || p.computed) return null;
            m.set(p.key, p.value);
          }
          return m;
        };
        const reasons: string[] = [];
        const initialE = prop("initial"), animateE = prop("animate");
        const exitE = prop("exit"), transitionE = prop("transition");
        for (const g of ["whileHover", "whileTap", "whileFocus",
                         "whileInView", "layout", "layoutId", "drag"])
          if (prop(g)) reasons.push(`${g} gesture/layout not emitted`);
        if (exitE) reasons.push(
          "exit animation needs AnimatePresence unmount lifecycle, not emitted");
        const animate = obj(animateE);
        if (animateE && !animate)
          reasons.push("dynamic animate target not emitted");
        const initialFalse = initialE?.k === "lit" && initialE.value === false;
        const initial = initialFalse ? null : obj(initialE);
        if (initialE && !initialFalse && !initial)
          reasons.push("dynamic initial state not emitted");
        // Transition: static object only.
        let durationMs = 300, delayMs = 0, easing = "ease-out";
        const tr = obj(transitionE);
        if (transitionE && !tr)
          reasons.push("dynamic transition (identifier/expression) approximated as 300ms ease-out");
        if (tr) {
          const dur = num(tr.get("duration"));
          if (dur !== null) durationMs = dur * 1000;
          const del = num(tr.get("delay"));
          if (del !== null) delayMs = del * 1000;
          const ease = tr.get("ease");
          if (ease?.k === "lit" && typeof ease.value === "string")
            easing = ease.value;
          else if (ease?.k === "array") {
            const ns = ease.items.map((i) => i && !i.spread ? num(i.expr) : null);
            if (ns.length === 4 && ns.every((n) => n !== null))
              easing = `cubic-bezier(${ns.join(",")})`;
          }
          const type = tr.get("type");
          if (type?.k === "lit" && type.value === "spring") {
            easing = "cubic-bezier(0.34,1.56,0.64,1)";
            if (dur === null) durationMs = 300;
            reasons.push("spring physics approximated as spring cubic-bezier");
          }
        }
        const KEYS = ["opacity", "x", "y", "scale", "rotate"];
        const vals = (m: Map<string, Expr> | null) => {
          const out: Record<string, number> = {};
          if (!m) return out;
          for (const [k, v] of m) {
            if (!KEYS.includes(k)) {
              reasons.push(`animate.${k} not in canonical motion keys`);
              continue;
            }
            const n = num(v);
            if (n === null) reasons.push(`dynamic animate.${k} not emitted`);
            else out[k] = n;
          }
          return out;
        };
        const rest = vals(animate), from = vals(initial);
        const code: string[] = [];
        // Rest style from animate target.
        if (rest.opacity !== undefined)
          code.push(`__n.style.opacity = Some(${rest.opacity});`);
        const tf: string[] = [];
        if (rest.x || rest.y)
          tf.push(`translate(${rest.x ?? 0}px, ${rest.y ?? 0}px)`);
        if (rest.scale !== undefined && rest.scale !== 1)
          tf.push(`scale(${rest.scale})`);
        if (rest.rotate) tf.push(`rotate(${rest.rotate}deg)`);
        if (tf.length)
          code.push(`__n.style.transform = Some(${rustStr(tf.join(" "))}.to_string());`);
        // Enter animation from initial -> animate.
        if (initial && Object.keys(from).length) {
          const enter: Record<string, string> = {};
          if (from.opacity !== undefined)
            enter["--tw-enter-opacity"] =
              String(from.opacity / (rest.opacity || 1));
          if (from.x !== undefined || from.y !== undefined) {
            enter["--tw-enter-translate-x"] = `${(from.x ?? 0) - (rest.x ?? 0)}px`;
            enter["--tw-enter-translate-y"] = `${(from.y ?? 0) - (rest.y ?? 0)}px`;
          }
          if (from.scale !== undefined)
            enter["--tw-enter-scale"] = String(from.scale / (rest.scale || 1));
          if (from.rotate !== undefined)
            enter["--tw-enter-rotate"] = String(from.rotate - (rest.rotate ?? 0));
          for (const [k, v] of Object.entries(enter))
            code.push(`__n.style.extra.insert(${rustStr(k)}.to_string(), ${rustStr(v)}.to_string());`);
          code.push(`__n.style.animation = Some(${rustStr(
            `enter ${durationMs}ms ${easing} ${delayMs}ms`)}.to_string());`);
        }
        if (reasons.length)
          c.loss("T1", "wf2/motion-animation",
            `<${tag}> motion props partially emitted: ${[...new Set(reasons)].join("; ")}`);
        return code.join(" ");
      })();
      if (hostKind) {
        if (imp?.imported === "Suspense" || tag === "React.Suspense")
          c.loss("T1", "wf2/suspense-fallback",
            "Suspense children rendered; fallback prop not emitted");
        if (imp?.source === "motion/react" && !tag.startsWith("motion."))
          c.loss("T1", "wf2/motion-animation",
            `<${tag}> rendered as plain element; animation props not emitted`);
        if (baseUiKind && !baseUiExact)
          c.loss("T1", "wf2/host-component-semantics",
            `<${tag}> from ${imp!.source} rendered as ${baseUiKind} node ` +
            `with real children/props and package/member spec in attrs; ` +
            `positioning, focus trap, open state and animation are ` +
            `host behaviour not emitted`);
        if (compoundKind)
          c.loss("T1", "wf2/host-component-semantics",
            `<${tag}> from ${imp!.source} rendered as ${compoundKind} ` +
            `node with real children/props and package/member spec in ` +
            `attrs; compound-primitive behaviour is host behaviour ` +
            `not emitted`);
        if (embedKind)
          c.loss("T1", "wf2/host-embed",
            `<${tag}> from ${imp!.source} rendered as Embed(${embedKind}); ` +
            `host surface wiring is a surface obligation`);
        // Base UI open state: a Root/Portal/Popup with open={false}
        // renders nothing (closed dialog/menu/popover). Explicit
        // open prop or spread open; undefined = uncontrolled, keep.
        const openPair = propPairs.find((pp) => pp.startsWith('("open", '));
        const openCode = baseUiKind && openPair
          ? openPair.slice('("open", '.length, -1)
          : baseUiKind && spreadProps.length
            ? `(${spreadProps[0]}).get("open")` : null;
        const childrenCode = openCode
          ? `if (${openCode}).truthy() || (${openCode}).is_nullish() ` +
            `{ ${childVec} } else { vec![] }`
          : childVec;
        const hostTag = baseUi?.tag
          ?? (imp?.source === "motion/react" && tag.startsWith("motion.")
            ? tag.slice(7) : null)
          ?? (imp?.source === "@hugeicons/react" ? "svg" : null);
        return `{ let mut __n = Node::new(Kind::${hostKind}); ` +
          `__n.attrs.insert("component".to_string(), serde_json::json!(${rustStr(tag)})); ` +
          (imp ? `__n.attrs.insert("package".to_string(), serde_json::json!(${rustStr(imp.source)})); ` +
            `__n.attrs.insert("member".to_string(), serde_json::json!(${rustStr(compoundMember ?? imp.imported)})); ` : "") +
          (hostTag ? `__n.attrs.insert("tag".to_string(), serde_json::json!(${rustStr(hostTag)})); ` : "") +
          (embedKind ? `__n.attrs.insert("embed".to_string(), serde_json::json!(${rustStr(embedKind)})); ` : "") +
          `__n.children = ${childrenCode}; ` +
          (openCode
            ? `if (${openCode}).truthy() || (${openCode}).is_nullish() ` +
              `{ ${spreadCode} } `
            : spreadCode) +
          attrs.map((a) => `__n.attrs.insert${a};`).join(" ") +
          (handlerList.length ? ` __n.handlers = vec![${handlerList.join(", ")}];` : "") +
          ` ${styleCode(e, c, "__n", remBasePx)} ${motionCode} __n }`;
      }
      const classified = knownComponents instanceof Set ? null
        : knownComponents.classifyTag(mod, tag);
      if (classified === "icon-factory") {
        // Animated icon: canonical glyph + motion spec on the node.
        // The factory's semantics (hover on nearest interactive
        // ancestor, reduced-motion/setting gate, static glyph until
        // the animated set loads) are the spec; surfaces animate the
        // named glyph from it, TUI renders the static glyph. A literal
        // animateOnHover={false} is exact static; a dynamic value
        // stays in attrs for the surface to read.
        const spec = knownComponents instanceof Set ? null
          : knownComponents.iconFactory(mod, tag);
        const glyph = spec?.glyph ?? tag;
        const hoverAttr = e.attrs.find((a) =>
          !("spread" in a) && a.name === "animateOnHover");
        const hoverLit = hoverAttr && !("spread" in hoverAttr)
          && hoverAttr.value !== true && hoverAttr.value.k === "lit"
          ? hoverAttr.value.value : undefined;
        const animated = hoverLit !== false;
        const motion = JSON.stringify({
          kind: "animated-icon", glyph, factory: spec?.factory ?? null,
          trigger: "hover-ancestor", animateOnHover: animated,
          reducedMotion: "respect", fallback: "static-glyph",
        });
        return `{ let mut __n = Node::new(Kind::Icon); ` +
          `__n.attrs.insert("icon".to_string(), serde_json::json!(${rustStr(glyph)})); ` +
          `__n.attrs.insert("name".to_string(), serde_json::json!(${rustStr(glyph)})); ` +
          `__n.attrs.insert("animated".to_string(), serde_json::json!(${animated})); ` +
          `__n.attrs.insert("motion".to_string(), serde_json::from_str::<serde_json::Value>(${rustStr(motion)}).unwrap()); ` +
          `if let Some((__vb, __paths)) = crate::icons::icon(${rustStr(glyph)}) { ` +
          `__n.attrs.insert("viewBox".to_string(), serde_json::json!(__vb)); ` +
          `if let Ok(__p) = serde_json::from_str::<serde_json::Value>(__paths) { ` +
          `__n.attrs.insert("paths".to_string(), __p); } } ` +
          `__n.children = ${childVec}; ${spreadCode}` +
          attrs.map((a) => `__n.attrs.insert${a};`).join(" ") +
          (handlerList.length ? ` __n.handlers = vec![${handlerList.join(", ")}];` : "") +
          ` ${styleCode(e, c, "__n", remBasePx)} __n }`;
      }
      if (classified === "dynamic") {
        // Dynamic component value: dispatch at render by value shape
        // (string host tag / callable / element / icon spec), props
        // as Values (handlers and children included), style merged
        // onto the result root like a resolved child.
        const tagExpr: Expr = tag.split(".").slice(1).reduce<Expr>(
          (object, name) => ({ k: "member", object, name }),
          { k: "name", name: tag.split(".")[0]! });
        const tagValueExpr = tag.includes(".")
          ? tagExpr : { k: "name", name: tag } as Expr;
        const propsCode = `{ let __props = Value::obj(vec![]); ` +
          spreadProps.map((sp) =>
            `if let Value::Object(__m) = &(${sp}) { for (__k, __v) in ` +
            `__m.lock().unwrap().iter() { __props.set_member(__k, __v.clone()); } } `).join("") +
          propPairs.map((pp) => {
            const m = pp.match(/^\("([^"]+)", (.+)\)$/s)!;
            return `__props.set_member(${rustStr(m[1]!)}, ${m[2]}); `;
          }).join("") +
          `__props.set_member("children", Value::arr(${childValueVec})); __props }`;
        return wrap(`{ let mut __n = __rt_render_dynamic_component(` +
          `&(${emitExpr(tagValueExpr, c)}), ${propsCode}, ${rustStr(tag)}); ` +
          (keyExpr ? `__n.key = Some((${keyExpr}).to_js_string()); ` : "") +
          (handlerList.length
            ? `if __n.handlers.is_empty() { __n.handlers = vec![${handlerList.join(", ")}]; } `
            : "") +
          `${styleCode(e, c, "__n", remBasePx)} __n }`);
      }
      if (classified === "provider") {
        // Factory context provider: children render in place, props
        // (value/client/...) preserved in attrs for the surface.
        return wrap(`{ let mut __n = Node::new(Kind::Fragment); ` +
          `__n.attrs.insert("component".to_string(), serde_json::json!(${rustStr(tag)})); ` +
          `__n.children = ${childVec}; ${spreadCode}` +
          attrs.map((a) => `__n.attrs.insert${a};`).join(" ") +
          (handlerList.length ? ` __n.handlers = vec![${handlerList.join(", ")}];` : "") +
          ` ${styleCode(e, c, "__n", remBasePx)} __n }`);
      }
      c.loss("T1", "wf2/child-component-not-emitted",
        knownComponents instanceof Set
          ? `<${tag}> not in emitted component set; embed spec node with props in attrs`
          : knownComponents.reason(mod, tag) +
            `; embed spec node with props in attrs`);
      const kind = imp?.source.startsWith("@base-ui/")
          && /button/i.test(tag) ? "Button"
        : imp && !imp.resolved ? "Embed" : "Custom";
      return `{ let mut __n = Node::new(Kind::${kind}); ` +
        `__n.attrs.insert("component".to_string(), serde_json::json!(${rustStr(tag)})); ` +
        `__n.attrs.insert("name".to_string(), serde_json::json!(${rustStr(tag)})); ` +
        (imp && !imp.resolved
          ? `__n.attrs.insert("embed".to_string(), serde_json::json!(${rustStr(imp.source)})); ` +
            `__n.attrs.insert("package".to_string(), serde_json::json!(${rustStr(imp.source)})); ` +
            `__n.attrs.insert("member".to_string(), serde_json::json!(${rustStr(imp.imported)})); `
          : "") +
        `__n.children = ${childVec}; ${spreadCode}` +
        attrs.map((a) => `__n.attrs.insert${a};`).join(" ") +
        (handlerList.length ? ` __n.handlers = vec![${handlerList.join(", ")}];` : "") +
        ` ${styleCode(e, c, "__n", remBasePx)} __n }`;
    }

    const decls = e.style?.decls ?? [];
    const flexDir = decls.find((d) => d.property === "flex-direction")?.value;
    const display = decls.find((d) => d.property === "display")?.value;
    const kind = KIND_MAP[tag] ??
      (display === "flex" ? (flexDir === "column" ? "Col" : "Row")
        : display === "grid" ? "Grid" : "Box");
    return wrap(`{ let mut __n = Node::new(Kind::${kind}); ` +
      `__n.attrs.insert("tag".to_string(), serde_json::json!(${rustStr(tag)})); ` +
      `__n.children = ${childVec}; ${spreadCode}` +
      attrs.map((a) => `__n.attrs.insert${a};`).join(" ") +
      (keyExpr ? ` __n.key = Some((${keyExpr}).to_js_string());` : "") +
      (handlerList.length ? ` __n.handlers = vec![${handlerList.join(", ")}];` : "") +
      ` ${styleCode(e, c, "__n", remBasePx)} __n }`);
  }

  // ---- render body ----
  ctx.captureStore = rustIdent("__captures");
  ctx.env.add("__captures");
  const propsBind = propsPattern
    ? emitPatternBind(propsPattern, "self.props.clone()", ctx) : "";
  const renderBody = fn.exprBody
    ? `return (${emitExpr(fn.exprBody, ctx)}).to_node();`
    : emitStmts(fn.body, ctx);

  // ---- new(): state initializers (may read props) ----
  const initCtx = new EmitCtx({ resolveName, asyncSpawn });
  initCtx.file = mod.id; initCtx.line = comp.line; initCtx.losses = losses;
  const initPropsBind = propsPattern
    ? emitPatternBind(propsPattern, "props.clone()", initCtx) : "";
  const inits: string[] = [];
  inNew = true;
  for (let i = 0; i < hookSlot; i++) {
    const s = stateInits[i];
    if (!s || s.kind === "none") inits.push("Value::Undefined");
    else if (s.kind === "useRef")
      inits.push(`Value::obj(vec![("current", ${s.init
        ? emitExpr(s.init, initCtx) : "Value::Undefined"})])`);
    else if (s.kind === "useState")
      inits.push(s.init
        ? `__rt_state_init(${emitExpr(s.init, initCtx)})`
        : "Value::Undefined");
    else inits.push(s.init ? emitExpr(s.init, initCtx) : "Value::Undefined");
  }

  inNew = false;
  // ---- handler + effect methods ----
  const methodFor = (id: string, fnExpr: Expr, captured: string[],
      isEffect: boolean): string => {
    const isAsync = fnExpr.k === "fn" && !!fnExpr.async;
    const mctx = new EmitCtx({ resolveName, callName, extraCaptures,
      asyncSpawn,
      jsx: (e, c) => `Value::Node(std::boxed::Box::new(${emitJsx(e, c)}))`,
      hookDecl: (p, h, c) => emitHookDecl(p, h, c),
      hookStmt: (h, c) => emitHookStmt(h, c) });
    mctx.file = mod.id; mctx.line = comp.line; mctx.losses = losses;
    mctx.cssVars = { ...(opts.cssVars ?? {}), ...(mod.cssVars ?? {}) };
    mctx.returnKind = "value"; mctx.inMethod = true;
    // Async body runs on a spawned thread: await suspends it, and
    // self is unavailable there (binds below snapshot everything the
    // body needs into owned Values before the spawn).
    mctx.asyncCtx = isAsync;
    if (isAsync) mctx.inClosure = true;
    mctx.captureStore = rustIdent("__captures");
    mctx.env.add("__captures");
    const binds: string[] = [
      `let mut ${rustIdent("__captures")} = self.captures.clone();`];
    if (propsPattern)
      binds.push(emitPatternBind(propsPattern, "self.props.clone()", mctx));
    // Captured render locals: snapshotted into self.captures at the
    // JSX/effect registration site during render (per handler instance,
    // so map-item captures are correct). State/setters/props rebind here.
    for (const name of captured) {
      if (mctx.env.has(name)) continue;
      mctx.env.add(name);
      binds.push(`let mut ${rustIdent(name)} = self.captures.lock().unwrap()` +
        `.get(${rustStr(id + ":" + name)}).cloned()` +
        `.unwrap_or(Value::Undefined);`);
    }
    for (const [n, slot] of stateNames) {
      if (mctx.env.has(n)) continue;
      mctx.env.add(n);
      binds.push(`let mut ${rustIdent(n)} = self.state.lock().unwrap()[${slot}].clone();`);
    }
    for (const n of setterNames.keys()) {
      if (mctx.env.has(n)) continue;
      mctx.env.add(n);
      binds.push(`let mut ${rustIdent(n)} = ${resolveName(n, mctx)};`);
    }
    for (const name of uncapturedLocals(fnExpr, captured)) {
      if (mctx.env.has(name)) continue;
      // Globals/host names resolve through resolveName/__rt_global; only
      // names that look like render locals (declared in component body)
      // are capture losses. Heuristic: declared somewhere in fn body.
      if (!declaredNames(fn.body).has(name)) continue;
      mctx.env.add(name);
      binds.push(`let mut ${rustIdent(name)} = Value::Undefined;`);
      mctx.loss("T1", "wf2/handler-capture",
        `${isEffect ? "effect" : "handler"} capture '${name}' was not in ` +
        `scope at registration site; bound Undefined`);
    }
    binds.push(...localClosureBinds(mctx,
      neededLocalClosures(fnExpr, isAsync)));
    const paramBinds: string[] = [];
    let body: string;
    if (fnExpr.k === "fn") {
      fnExpr.params.forEach((p, i) => {
        paramBinds.push(emitPatternBind(p.pattern,
          i === 0 ? "event.clone()" : "Value::Undefined", mctx));
      });
      body = fnExpr.exprBody
        ? `return ${emitExpr(fnExpr.exprBody, mctx)};`
        : emitStmts(fnExpr.body, mctx);
    } else if (fnExpr.k === "name" && localFns.has(fnExpr.name)) {
      body = `return ${callName(fnExpr.name, "&[event.clone()]", mctx)};`;
    } else {
      body = `return ${emitExpr(fnExpr, mctx)};`;
    }
    if (!isAsync)
      return `fn ${id}(&mut self, event: Value) -> Value {\n` +
        `${binds.join("\n")}\n${paramBinds.join("\n")}\n` +
        `${body}\nValue::Undefined\n}`;
    // Suspension: binds snapshot props/state/setters/captures/local
    // closures on the caller thread; the body (incl. param defaults,
    // which may await) moves to the async thread. Dispatch returns
    // the pending promise after the sync prefix; on resume the body
    // continues with its locals preserved and setState marks dirty.
    return `fn ${id}(&mut self, event: Value) -> Value {\n` +
      `${binds.join("\n")}\n` +
      `spawn_async_for(self.instance_id, { ` +
      `let __child_ctx = crate::child_context_snapshot(); ` +
      `move || -> Value { crate::restore_child_context(__child_ctx); ` +
      `${paramBinds.join("\n")}\n${body}\nValue::Undefined } })\n}`;
  };

  const capturedAll = () => handlers.flatMap((h) => h.captured);
  // Handler/effect/local methods can register further handlers/effects
  // (JSX/effects inside a handler). Generate until stable so dispatch
  // arms never reference a missing method (E0599).
  const handlerMethods: string[] = [];
  const effectMethods: string[] = [];
  const doneHandlers = new Set<string>();
  const doneEffects = new Set<number>();
  let localMethods: string[] = [];
  for (let round = 0; round < 16; round++) {
    const before = doneHandlers.size + doneEffects.size;
    for (const h of [...handlers]) {
      if (doneHandlers.has(h.id)) continue;
      doneHandlers.add(h.id);
      handlerMethods.push(methodFor(h.id, h.fn, h.captured, false));
    }
    for (const ef of [...effects]) {
      if (doneEffects.has(ef.index)) continue;
      doneEffects.add(ef.index);
      effectMethods.push(methodFor(`effect_${ef.index}`, ef.fn, ef.captured, true));
    }
    if (round === 0) localMethods = [...localFns].map(([name, fnExpr]) => {
    const isAsync = fnExpr.k === "fn" && !!fnExpr.async;
    const mctx = new EmitCtx({ resolveName, callName, extraCaptures,
      asyncSpawn,
      jsx: (e, c) => `Value::Node(std::boxed::Box::new(${emitJsx(e, c)}))`,
      hookDecl: (p, h, c) => emitHookDecl(p, h, c),
      hookStmt: (h, c) => emitHookStmt(h, c) });
    mctx.file = mod.id; mctx.line = comp.line; mctx.losses = losses;
    mctx.cssVars = { ...(opts.cssVars ?? {}), ...(mod.cssVars ?? {}) };
    mctx.returnKind = "value"; mctx.inMethod = true;
    mctx.asyncCtx = isAsync;
    if (isAsync) mctx.inClosure = true;
    mctx.captureStore = rustIdent("__captures");
    mctx.env.add("__captures");
    const binds: string[] = [
      `let mut ${rustIdent("__captures")} = self.captures.clone();`];
    if (propsPattern)
      binds.push(emitPatternBind(propsPattern, "self.props.clone()", mctx));
    for (const n of referencedLocals(fnExpr,
        new Set([...ctx.env, ...capturedAll()]))) {
      if (mctx.env.has(n)) continue;
      mctx.env.add(n);
      binds.push(`let mut ${rustIdent(n)} = __caps.get(${rustStr(n)})` +
        `.cloned().unwrap_or(Value::Undefined);`);
    }
    for (const [n, slot] of stateNames) {
      mctx.env.add(n);
      binds.push(`let mut ${rustIdent(n)} = self.state.lock().unwrap()[${slot}].clone();`);
    }
    for (const n of setterNames.keys()) {
      mctx.env.add(n);
      binds.push(`let mut ${rustIdent(n)} = ${resolveName(n, mctx)};`);
    }
    binds.push(...localClosureBinds(mctx,
      neededLocalClosures(fnExpr, isAsync)));
    const paramBinds: string[] = [];
    let body = "";
    if (fnExpr.k === "fn") {
      fnExpr.params.forEach((p, i) => paramBinds.push(emitPatternBind(
        p.pattern,
        `${isAsync ? "__args_vec" : "args"}.get(${i})` +
        `.cloned().unwrap_or(Value::Undefined)`, mctx)));
      body = fnExpr.exprBody
        ? `return ${emitExpr(fnExpr.exprBody, mctx)};`
        : emitStmts(fnExpr.body, mctx);
    }
    if (!isAsync)
      return `fn local_${snake(name)}(&self, args: &[Value], ` +
        `__caps: &std::collections::HashMap<String, Value>) -> Value {\n` +
        `${binds.join("\n")}\n${paramBinds.join("\n")}\n` +
        `${body}\nValue::Undefined\n}`;
    return `fn local_${snake(name)}(&self, args: &[Value], ` +
      `__caps: &std::collections::HashMap<String, Value>) -> Value {\n` +
      `${binds.join("\n")}\nlet __args_vec: Vec<Value> = args.to_vec();\n` +
      `spawn_async_for(self.instance_id, { ` +
      `let __child_ctx = crate::child_context_snapshot(); ` +
      `move || -> Value { crate::restore_child_context(__child_ctx); ` +
      `${paramBinds.join("\n")}\n${body}\nValue::Undefined } })\n}`;
    });
    if (doneHandlers.size + doneEffects.size === before) break;
  }
  const dispatchArms = handlers.map((h) =>
    `${rustStr(h.id)} => self.${h.id}(event),`).join("\n");
  const effectArms = effects.map((ef) =>
    `${ef.index} => __out.push(self.effect_${ef.index}(Value::Undefined)),`)
    .join("\n");

  const code = `// ${comp.id} (line ${comp.line}) — emitted by Workflow 2, do not edit.

pub struct ${structName} {
    pub props: Value,
    pub state: Arc<Mutex<Vec<Value>>>,
    /// Render-local captures snapshotted per handler/effect at
    /// registration: key "<handler-or-effect-id>:<name>".
    pub captures: Arc<Mutex<std::collections::HashMap<String, Value>>>,
    effect_deps: Vec<Option<Value>>,
    pending_effects: Mutex<Vec<(usize, Value)>>,
    /// Child component state keyed by tree path (component id + key prop
    /// or render ordinal), so child hooks persist across parent renders.
    pub child_states: crate::ChildStates,
    child_ordinals: crate::ChildOrdinals,
    /// Set by every setState, including from a resumed async body on
    /// another thread; the app loop re-renders while this is set.
    pub dirty: Arc<std::sync::atomic::AtomicBool>,
    pub instance_id: u64,
}

impl ${structName} {
    pub fn new(props: Value) -> Self { Self::new_with_state(props, None) }
    pub fn new_with_state(props: Value,
        existing: Option<crate::ChildEntry>) -> Self {
        if std::env::var_os("SLOP_TRACE_RENDER").is_some() {
            eprintln!("new ${structName}"); }
        if let Some((state, child_states, dirty, instance_id)) = existing {
            if state.lock().unwrap().len() == ${inits.length} {
                return ${structName} { props, state,
                    captures: Arc::new(Mutex::new(
                        std::collections::HashMap::new())),
                    effect_deps: vec![None; ${effects.length}],
                    pending_effects: Mutex::new(Vec::new()),
                    child_states,
                    child_ordinals: Default::default(),
                    dirty, instance_id };
            }
        }
        ${initPropsBind}
        if std::env::var_os("SLOP_TRACE_RENDER").is_some() {
            eprintln!("inits ${structName}"); }
        let __inits: Arc<Mutex<Vec<Value>>> =
            Arc::new(Mutex::new(vec![Value::Undefined; ${inits.length}]));
        ${inits.map((v, i) =>
          // Evaluate the initializer BEFORE locking: it may read
          // earlier state slots (lock held during RHS = deadlock).
          `{ if std::env::var_os("SLOP_TRACE_RENDER").is_some() { eprintln!("init ${structName} ${i}"); } let __init = ${v}; __inits.lock().unwrap()[${i}] = __init; }`)
          .join("\n        ")}
        if std::env::var_os("SLOP_TRACE_RENDER").is_some() {
            eprintln!("inits-done ${structName}"); }
        ${structName} { props, state: __inits,
            captures: Arc::new(Mutex::new(std::collections::HashMap::new())),
            effect_deps: vec![None; ${effects.length}],
            pending_effects: Mutex::new(Vec::new()),
            child_states: crate::ChildStates::default(),
            child_ordinals: Default::default(),
            dirty: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            instance_id: crate::next_instance_id() }
    }
    pub fn is_dirty(&self) -> bool {
        self.dirty.load(std::sync::atomic::Ordering::SeqCst)
    }
    pub fn take_dirty(&self) -> bool {
        self.dirty.swap(false, std::sync::atomic::Ordering::SeqCst)
    }
    /// In-flight async handlers/effects/locals owned by this instance.
    pub fn pending_async(&self) -> usize {
        async_pending_for(self.instance_id)
    }
    /// Wait (up to timeout_ms) for this instance's async bodies to
    /// settle; true when none remain. Re-render afterwards if dirty.
    pub fn wait_async(&self, timeout_ms: u64) -> bool {
        async_wait_for(self.instance_id, timeout_ms)
    }
    fn register_effect(&self, index: usize, deps: Value) {
        self.pending_effects.lock().unwrap().push((index, deps));
    }
    pub fn render(&mut self) -> Node {
        if std::env::var_os("SLOP_TRACE_RENDER").is_some() {
            eprintln!("render ${structName}"); }
        self.dirty.store(false, std::sync::atomic::Ordering::SeqCst);
        crate::push_child_context(self.instance_id,
            self.child_states.clone(), self.child_ordinals.clone());
        let __n = self.render_inner();
        crate::pop_child_context();
        __n
    }
    fn render_inner(&mut self) -> Node {
        self.child_ordinals.lock().unwrap().clear();
        let mut ${rustIdent("__captures")} = self.captures.clone();
        ${propsBind}
        ${renderBody}
        Node::new(Kind::Fragment)
    }
    /// Dispatch a handler. An async handler suspends at its first
    /// pending await and dispatch returns its pending promise (after
    /// the synchronous prefix); a sync handler returns its value.
    pub fn dispatch(&mut self, handler: &str, event: Value) -> Value {
        crate::push_child_context(self.instance_id,
            self.child_states.clone(), self.child_ordinals.clone());
        let __out = self.dispatch_inner(handler, event);
        crate::pop_child_context();
        __out
    }
    fn dispatch_inner(&mut self, handler: &str, event: Value) -> Value {
        match handler {
            ${dispatchArms}
            _ => Value::Undefined,
        }
    }
    pub fn handler_ids(&self) -> Vec<&'static str> {
        vec![${handlers.map((h) => rustStr(h.id)).join(", ")}]
    }
    /// Run effects whose deps changed since last render (layout+passive
    /// together for now; ordering split is a named loss at integration).
    /// Returns each run effect's value (a pending promise for an
    /// async effect, which suspends and resumes like a handler).
    pub fn run_effects(&mut self) -> Vec<Value> {
        crate::push_child_context(self.instance_id,
            self.child_states.clone(), self.child_ordinals.clone());
        let __out = self.run_effects_inner();
        crate::pop_child_context();
        __out
    }
    fn run_effects_inner(&mut self) -> Vec<Value> {
        let mut __out: Vec<Value> = Vec::new();
        let pending = std::mem::take(&mut *self.pending_effects.lock().unwrap());
        for (index, deps) in pending {
            let changed = match &self.effect_deps[index] {
                None => true,
                Some(prev) => prev.to_js_string() != deps.to_js_string(),
            };
            if changed {
                self.effect_deps[index] = Some(deps);
                match index {
                    ${effectArms}
                    _ => {}
                }
            }
        }
        __out
    }
    ${handlerMethods.join("\n")}
    ${localMethods.join("\n")}
    ${effectMethods.join("\n")}
}
`;
  const seenLoss = new Set<string>();
  const deduped = losses.filter((l) => {
    const k = `${l.construct}|${l.message}`;
    if (seenLoss.has(k)) return false;
    seenLoss.add(k); return true;
  });
  return { id: comp.id, name: comp.name, module: mod.id,
    rustModule: modulePath(mod.id), structName, code, losses: deduped, wf1Refs,
    handlers: handlers.map((h) => h.id), effects: effects.length,
    stateSlots: hookSlot };
}

// Style emission: IR decls -> surface Style assignments (fidelity bar:
// Rune identical to React, ratatui as close as possible). Every declaration
// either maps to a typed Style field, resolves through theme vars/calc to an
// actual value, is a CSS no-op (inherit on inherited props, none/auto where
// that is the default), or is carried verbatim in Style.extra for surfaces
// to name-drop. Variant decls emit into Style.variants layers. Nothing is
// silently dropped: values that only resolve at render (custom properties
// defined by ancestors / runtime style objects, container-relative calc)
// are carried verbatim in Style.extra and resolved by the surface
// resolver (surface-node resolve.rs apply_extra, with custom-property
// inheritance down the tree); what still cannot resolve drops there by
// name with the reason. Dynamic className resolves at render against the
// canonical utility table emitted as data (emit.ts classTableRs).
// Tailwind v4 default palette (oklch), subset covering DockFlow use.
const TAILWIND_PALETTE: Record<string, string> = {
  "red-50": "oklch(0.971 0.013 17.38)", "red-100": "oklch(0.936 0.032 17.717)",
  "red-200": "oklch(0.885 0.062 18.334)", "red-300": "oklch(0.808 0.114 19.571)",
  "red-400": "oklch(0.704 0.191 22.216)", "red-500": "oklch(0.637 0.237 25.331)",
  "red-600": "oklch(0.577 0.245 27.325)", "red-700": "oklch(0.505 0.213 27.518)",
  "red-800": "oklch(0.444 0.177 26.899)", "red-900": "oklch(0.396 0.141 25.723)",
  "red-950": "oklch(0.258 0.092 26.042)",
  "orange-500": "oklch(0.705 0.213 47.604)", "amber-500": "oklch(0.769 0.188 70.08)",
  "yellow-500": "oklch(0.795 0.184 86.047)", "lime-500": "oklch(0.768 0.233 130.85)",
  "green-500": "oklch(0.723 0.219 149.579)", "emerald-500": "oklch(0.696 0.17 162.48)",
  "teal-500": "oklch(0.704 0.14 182.503)", "cyan-500": "oklch(0.715 0.143 215.221)",
  "sky-500": "oklch(0.685 0.169 237.323)", "blue-500": "oklch(0.623 0.214 259.815)",
  "indigo-500": "oklch(0.585 0.233 277.117)", "violet-500": "oklch(0.606 0.25 292.717)",
  "purple-500": "oklch(0.627 0.265 303.9)", "fuchsia-500": "oklch(0.667 0.295 322.15)",
  "pink-500": "oklch(0.656 0.241 354.308)", "rose-500": "oklch(0.645 0.246 16.439)",
  "slate-500": "oklch(0.554 0.046 257.417)", "gray-500": "oklch(0.551 0.027 264.364)",
  "zinc-500": "oklch(0.552 0.016 285.938)", "neutral-500": "oklch(0.556 0 0)",
  "stone-500": "oklch(0.553 0.013 58.071)",
};

function styleCode(e: Extract<Expr, { k: "jsx" }>, ctx: EmitCtx,
    node: string, remBasePx: number): string {
  if (!e.style) return "";
  const out: string[] = [];
  const f32 = (n: number): string | null => !Number.isFinite(n) ? null
    : Number.isInteger(n) ? `${n}.0` : `${n}`;

  // Resolve var(--name[, fallback]) chains against the dark theme,
  // recursively (theme values themselves contain var()/calc()/color-mix()).
  const resolveVars = (raw: string, depth = 0): string | null => {
    let v = raw.trim();
    for (let guard = 0; guard < 24; guard++) {
      const i = v.indexOf("var(--");
      if (i < 0) return v;
      let j = i + 4, parens = 1;
      for (; j < v.length; j++) {
        if (v[j] === "(") parens++;
        else if (v[j] === ")") { parens--; if (parens === 0) break; }
      }
      if (j >= v.length) return null;
      const inner = v.slice(i + 4, j); // --name[, fallback]
      const comma = (() => {
        let p = 0;
        for (let k = 0; k < inner.length; k++) {
          if (inner[k] === "(") p++;
          else if (inner[k] === ")") p--;
          else if (inner[k] === "," && p === 0) return k;
        }
        return -1;
      })();
      const name = (comma < 0 ? inner : inner.slice(0, comma)).trim()
        .replace(/^--/, "");
      const fallback = comma < 0 ? null : inner.slice(comma + 1).trim();
      const HOST_VARS: Record<string, string> = {
        // Base UI popup positioning vars, set at runtime to the
        // available space; surface equivalent is the full surface.
        "available-height": "100%", "available-width": "100%",
        "anchor-height": "auto", "anchor-width": "auto",
      };
      const palette = name.match(/^color-([a-z]+)-(\d+)$/);
      const own = (o: Record<string, string>) =>
        Object.hasOwn(o, name) ? o[name] : undefined;
      const themed = own(ctx.cssVars) ?? own(THEME_DARK) ?? own(HOST_VARS) ??
        (palette ? TAILWIND_PALETTE[`${palette[1]}-${palette[2]}`] : undefined);
      const replacement = themed !== undefined ? themed : fallback;
      if (replacement === null || replacement === undefined) return null;
      v = v.slice(0, i) + replacement + v.slice(j + 1);
      if (depth > 8) return null;
    }
    return null;
  };

  // Arithmetic over px/rem/em/% terms: calc(), max(), min(), clamp(),
  // round(). Returns {px} or {percent, px} for mixed calc(100% - 8px).
  type CalcVal = { px: number; percent: number };
  const calcEval = (raw: string): CalcVal | null => {
    let v = raw.trim();
    const fn = v.match(/^(calc|max|min|clamp|round)\((.*)\)$/s);
    if (fn) {
      const name = fn[1]!, args = splitTop(fn[2]!);
      if (name === "calc") return calcEval(args.join(","));
      const vals = args.map(calcEval);
      if (vals.some((x) => x === null)) return null;
      const vs = vals as CalcVal[];
      if (vs.some((x) => x.percent !== 0)) {
        // min(36rem, 60vw): carried as the percent bound with px cap
        // folded into PercentPx offset is wrong; emit the smaller
        // static bound only when all percent args are >= 100.
        if (name === "min" && vs.every((x) => x.percent === 0 || x.percent >= 100))
          return { px: Math.min(...vs.filter((x) => x.percent === 0).map((x) => x.px)), percent: 0 };
        const pct = vs.find((x) => x.percent !== 0);
        return pct && name !== "clamp" ? pct : null;
      }
      const pxs = vs.map((x) => x.px);
      const r = name === "max" ? Math.max(...pxs)
        : name === "min" ? Math.min(...pxs)
        : name === "clamp" ? Math.min(Math.max(pxs[1]!, pxs[0]!), pxs[2]!)
        : Math.round(pxs[0]! / (pxs[1] || 1)) * (pxs[1] || 1);
      return { px: r, percent: 0 };
    }
    // tokenise: numbers with units, operators, parens
    const toks = v.match(/[\d.]+(?:px|rem|em|%|vh|vw|svh|dvh|lvh|svw|dvw|lvw|cqw|cqi|cqh|ch)?|[()+\-*/]/g);
    if (!toks || toks.join("").replace(/\s/g, "") !== v.replace(/\s/g, ""))
      return null;
    let pos = 0;
    const term = (): CalcVal | null => {
      const t = toks[pos];
      if (t === "(") {
        pos++;
        const inner = expr();
        if (toks[pos] !== ")") return null;
        pos++;
        return inner;
      }
      if (t === "-") { pos++; const x = term(); return x && { px: -x.px, percent: -x.percent }; }
      const m = t?.match(/^([\d.]+)(px|rem|em|%|vh|vw|svh|dvh|lvh|svw|dvw|lvw|cqw|cqi|cqh|ch)?$/);
      if (!m) return null;
      pos++;
      const n = parseFloat(m[1]!);
      switch (m[2]) {
        case "%": case "vh": case "vw": case "svh": case "dvh":
        case "lvh": case "svw": case "dvw": case "lvw":
        case "cqw": case "cqi": case "cqh":
          // Viewport/container units as percent of the surface: exact
          // for full-surface roots, carried as PercentPx otherwise.
          return { px: 0, percent: n };
        case "rem": case "em": return { px: n * remBasePx, percent: 0 };
        case "ch": return null; // handled by length()
        default: return { px: n, percent: 0 };
      }
    };
    const factor = (): CalcVal | null => {
      let a = term();
      while (a && (toks[pos] === "*" || toks[pos] === "/")) {
        const op = toks[pos++]; const b = term();
        if (!b) return null;
        if (op === "*") {
          if (a.percent !== 0 && b.percent !== 0) return null;
          a = { px: a.px * (b.percent ? 1 : b.px) + b.px * (a.percent ? 1 : 0),
                percent: a.percent * b.px + b.percent * a.px };
          if (a.percent === 0) a = { px: (termPx(a)), percent: 0 };
        } else {
          if (b.px === 0 || b.percent !== 0) return null;
          a = { px: a.px / b.px, percent: a.percent / b.px };
        }
      }
      return a;
    };
    const termPx = (a: CalcVal) => a.px;
    const expr = (): CalcVal | null => {
      let a = factor();
      while (a && (toks[pos] === "+" || toks[pos] === "-")) {
        const op = toks[pos++]; const b = factor();
        if (!b) return null;
        const s = op === "+" ? 1 : -1;
        a = { px: a.px + s * b.px, percent: a.percent + s * b.percent };
      }
      return a;
    };
    const r = expr();
    return r && pos === toks.length ? r : null;
  };
  const splitTop = (s: string): string[] => {
    const parts: string[] = []; let p = 0, start = 0;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "(") p++;
      else if (s[i] === ")") p--;
      else if (s[i] === "," && p === 0) { parts.push(s.slice(start, i)); start = i + 1; }
    }
    parts.push(s.slice(start));
    return parts.map((x) => x.trim());
  };

  const splitWs = (s: string): string[] => {
    const parts: string[] = []; let p = 0, cur = "";
    for (const ch of s) {
      if (ch === "(") p++;
      if (ch === ")") p--;
      if (/\s/.test(ch) && p === 0) {
        if (cur) { parts.push(cur); cur = ""; }
      } else cur += ch;
    }
    if (cur) parts.push(cur);
    return parts;
  };
  const px = (raw: string): number | null => {
    const chM = raw.trim().match(/^(-?[\d.]+)ch$/);
    if (chM) return parseFloat(chM[1]!) * 8;
    const v = resolveVars(raw);
    if (v === null) return null;
    const c = calcEval(v);
    return c && c.percent === 0 ? c.px : null;
  };
  const length = (raw: string): string | null => {
    const v0 = raw.trim();
    if (v0 === "auto") return "Length::Auto";
    if (v0 === "max-content") return "Length::MaxContent";
    if (v0 === "min-content") return "Length::MinContent";
    if (v0 === "fit-content") return "Length::FitContent";
    const v = resolveVars(v0);
    if (v === null) return null;
    const vw = v.match(/^(-?[\d.]+)v([wh])$/);
    if (vw) return `Length::Viewport${vw[2] === "w" ? "Width" : "Height"}(${f32(parseFloat(vw[1]!))})`;
    const ch = v.match(/^(-?[\d.]+)ch$/);
    if (ch) return `Length::Ch(${f32(parseFloat(ch[1]!))})`;
    const c = calcEval(v);
    if (!c) return null;
    if (c.percent !== 0 && c.px !== 0)
      return `Length::PercentPx(${f32(c.percent)}, ${f32(c.px)})`;
    if (c.percent !== 0) return `Length::Percent(${f32(c.percent)})`;
    return `Length::Px(${f32(c.px)})`;
  };
  const color = (raw: string): string | null => {
    let v = resolveVars(raw);
    if (v === null) return null;
    v = v.trim();
    const ld = v.match(/^light-dark\((.*)\)$/s);
    if (ld) {
      const parts = splitTop(ld[1]!);
      if (parts.length === 2) return color(parts[1]!);
    }
    if (v === "currentColor") return "Color::current()";
    if (v.startsWith("color-mix(") && v.endsWith(")")) {
      const parts = splitTop(v.slice("color-mix(".length, -1));
      if (parts.length === 3) {
        const parsePart = (txt: string) => {
          const m = txt.trim().match(/^(.+?)\s+([\d.]+%)$/s);
          return m && color(m[1]!)
            ? { text: m[1]!, pct: parseFloat(m[2]!) / 100 }
            : { text: txt.trim(), pct: null as number | null };
        };
        const p1 = parsePart(parts[1]!), p2 = parsePart(parts[2]!);
        const frac = p1.pct ?? (p2.pct !== null ? 1 - p2.pct : 0.5);
        const f2 = p2.pct ?? 1 - frac;
        const parse = (txt: string): [number, number, number, number] | "current" | null => {
          if (txt.trim() === "currentColor") return "current";
          if (txt.trim() === "transparent") return [0, 0, 0, 0];
          const c = color(txt.trim());
          const mm = c?.match(/r: (\d+), g: (\d+), b: (\d+), a: (\d+)/);
          if (mm) return [Number(mm[1]), Number(mm[2]), Number(mm[3]), Number(mm[4])];
          if (c?.includes("current: true")) return "current";
          return null;
        };
        const a1 = parse(p1.text), a2 = parse(p2.text);
        if (a1 === "current" && Array.isArray(a2) && a2[3] === 0)
          return `Color { r: 0, g: 0, b: 0, a: ${Math.round(255 * frac)}, current: true }`;
        if (a2 === "current" && Array.isArray(a1) && a1[3] === 0)
          return `Color { r: 0, g: 0, b: 0, a: ${Math.round(255 * f2)}, current: true }`;
        if (!Array.isArray(a1) || !Array.isArray(a2)) return null;
        const total = frac + f2 || 1;
        const [r, g, b] = [0, 1, 2].map((i) =>
          Math.round((a1[i]! * frac + a2[i]! * f2) / total));
        const al = Math.round(a1[3]! * frac + a2[3]! * f2);
        return `Color { r: ${r}, g: ${g}, b: ${b}, a: ${al}, current: false }`;
      }
    }
    const named: Record<string, string> = {
      transparent: "Color { r: 0, g: 0, b: 0, a: 0, current: false }",
      white: "Color { r: 255, g: 255, b: 255, a: 255, current: false }",
      black: "Color { r: 0, g: 0, b: 0, a: 255, current: false }",
      red: "Color { r: 255, g: 0, b: 0, a: 255, current: false }",
    };
    if (named[v]) return named[v]!;
    const hex = v.match(/^#([0-9a-fA-F]{3,8})$/);
    if (hex) {
      let h = hex[1]!;
      if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
      if (h.length === 6) h += "ff";
      if (h.length !== 8) return null;
      const n = parseInt(h, 16);
      return `Color { r: ${(n >>> 24) & 255}, g: ${(n >>> 16) & 255}, b: ${(n >>> 8) & 255}, a: ${n & 255}, current: false }`;
    }
    const rgb = v.match(/^rgba?\(([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)(?:[,/ ]+([\d.]+%?))?\)$/);
    if (rgb) {
      const a = rgb[4] === undefined ? 255
        : rgb[4].endsWith("%") ? Math.round(255 * parseFloat(rgb[4]) / 100)
        : Math.round(255 * parseFloat(rgb[4]));
      return `Color { r: ${Math.round(+rgb[1]!)}, g: ${Math.round(+rgb[2]!)}, b: ${Math.round(+rgb[3]!)}, a: ${a}, current: false }`;
    }
    const ok = v.match(/^oklch\(([\d.]+)%? ([\d.]+) ([\d.]+)(?:deg)?(?: \/ ([\d.]+%?))?\)$/);
    if (ok) {
      let L = parseFloat(ok[1]!); if (L > 1) L /= 100;
      const C = parseFloat(ok[2]!), H = parseFloat(ok[3]!);
      const hr = H * Math.PI / 180, aa = C * Math.cos(hr), bb = C * Math.sin(hr);
      const l_ = L + 0.3963377774 * aa + 0.2158037573 * bb;
      const m_ = L - 0.1055613458 * aa - 0.0638541728 * bb;
      const s_ = L - 0.0894841775 * aa - 1.2914855480 * bb;
      const l = l_ ** 3, m = m_ ** 3, ss = s_ ** 3;
      const lin = [
        +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * ss,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * ss,
        -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * ss];
      const [r, g, b] = lin.map((x) => {
        const c = x <= 0.0031308 ? 12.92 * x
          : 1.055 * Math.pow(Math.max(x, 0), 1 / 2.4) - 0.055;
        return Math.round(Math.min(1, Math.max(0, c)) * 255);
      });
      const a = ok[4] === undefined ? 255
        : ok[4].endsWith("%") ? Math.round(255 * parseFloat(ok[4]) / 100)
        : Math.round(255 * parseFloat(ok[4]));
      return `Color { r: ${r}, g: ${g}, b: ${b}, a: ${a}, current: false }`;
    }
    return null;
  };
  const edges = (v: string): string | null => {
    const parts = splitWs(v).map(px);
    if (parts.some((p) => p === null)) return null;
    const [t, r = t, b = t, l = r] = parts as number[];
    const fs = [t, r, b, l].map(f32);
    if (fs.some((x) => x === null)) return null;
    return `Edges { top: ${fs[0]}, right: ${fs[1]}, bottom: ${fs[2]}, left: ${fs[3]} }`;
  };

  // Inherited properties: `inherit` is the CSS default behaviour, so
  // emitting nothing is exact, not a loss.
  const INHERITED = new Set(["color", "font-family", "font-size",
    "font-weight", "font-style", "line-height", "letter-spacing",
    "text-align", "text-transform", "white-space", "visibility", "cursor",
    "word-break", "overflow-wrap", "list-style-type", "font-variant-numeric"]);

  const emitDecls = (declsIn: { property: string; value: string }[],
      target: string, sink: string[]) => {
    // Merge per-side + logical padding/margin into Edges fields.
    const decls = [...declsIn];
    for (const base of ["padding", "margin"] as const) {
      const sideOf: Record<string, string> = {
        top: "top", right: "right", bottom: "bottom", left: "left",
        "inline-start": "left", "inline-end": "right",
        "block-start": "top", "block-end": "bottom",
      };
      const sides = ["top", "right", "bottom", "left"] as const;
      const sideDecl = (side: string) => decls.find((d) =>
        d.property.startsWith(base + "-") &&
        sideOf[d.property.slice(base.length + 1)] === side);
      if (sides.some((s) => sideDecl(s))) {
        const baseDecl = decls.find((d) => d.property === base);
        const basePx = baseDecl ? splitWs(baseDecl.value).map(px) : [0];
        const vals = sides.map((side, i) => {
          const sd = sideDecl(side);
          if (sd) return px(sd.value);
          const b = basePx.length === 1 ? basePx[0]
            : basePx.length === 2 ? basePx[i % 2]
            : basePx.length === 4 ? basePx[i] : basePx[0];
          return b ?? 0;
        });
        if (vals.every((x) => x !== null)) {
          for (let i = decls.length - 1; i >= 0; i--)
            if (decls[i]!.property === base ||
                decls[i]!.property.startsWith(base + "-"))
              decls.splice(i, 1);
          decls.push({ property: base,
            value: vals.map((x) => `${x}px`).join(" ") });
        }
      }
    }
    const fontSizePx = (() => {
      const d = decls.find((x) => x.property === "font-size");
      return d ? px(d.value) : null;
    })();

    for (const d of decls) {
      const v = d.value.trim().replace(/\s*!important$/, "");
      const extra = () => sink.push(
        `${target}.extra.insert(${rustStr(d.property)}.to_string(), ` +
        `${rustStr(v)}.to_string());`);
      const set = (field: string, val: string | null) => {
        if (val === null) extra();
        else sink.push(`${target}.${field} = Some(${val});`);
      };
      const str = (field: string) => set(field, rustStr(v) + ".to_string()");
      if (v === "inherit" && INHERITED.has(d.property)) continue;
      if (v === "initial" || v === "unset") continue;
      switch (d.property) {
        case "display": str("display"); break;
        case "flex-direction": str("flex_direction"); break;
        case "flex-wrap": str("flex_wrap"); break;
        case "gap": case "row-gap": case "column-gap":
          set("gap", px(v) === null ? null : f32(px(v)!)); break;
        case "padding": set("padding", edges(v)); break;
        case "margin": set("margin", edges(v)); break;
        case "width": set("width", length(v)); break;
        case "height": set("height", length(v)); break;
        case "min-width": set("min_width", length(v)); break;
        case "min-height": set("min_height", length(v)); break;
        case "max-width":
          if (v !== "none") set("max_width", length(v)); break;
        case "max-height":
          if (v !== "none") set("max_height", length(v)); break;
        case "flex-grow": set("flex_grow", f32(parseFloat(v))); break;
        case "flex-shrink": set("flex_shrink", f32(parseFloat(v))); break;
        case "flex-basis": set("flex_basis", length(v)); break;
        case "flex": {
          const parts = v.split(/\s+/);
          if (parts[0] && !isNaN(parseFloat(parts[0])))
            set("flex_grow", f32(parseFloat(parts[0])));
          if (parts[1] && !isNaN(parseFloat(parts[1])))
            set("flex_shrink", f32(parseFloat(parts[1])));
          if (parts[2]) set("flex_basis", length(parts[2]));
          break;
        }
        case "order": set("order", String(parseInt(v) || 0)); break;
        case "align-items": str("align_items"); break;
        case "align-self": str("align_self"); break;
        case "align-content": str("align_content"); break;
        case "justify-content": str("justify_content"); break;
        case "justify-items": str("justify_items"); break;
        case "place-items": {
          const [a, j = a] = v.split(/\s+/);
          set("align_items", rustStr(a!) + ".to_string()");
          set("justify_items", rustStr(j!) + ".to_string()");
          break;
        }
        case "background": {
          const c = color(v);
          if (c) set("background", c);
          else set("background_image", rustStr(v) + ".to_string()");
          break;
        }
        case "background-color":
          if (v.includes("gradient(")) str("background_image");
          else set("background", color(v));
          break;
        case "background-image": str("background_image"); break;
        case "color": set("color", color(v)); break;
        case "fill":
          if (v === "none") set("fill", "Color { r: 0, g: 0, b: 0, a: 0, current: false }");
          else set("fill", color(v));
          break;
        case "stroke":
          if (!isNaN(parseFloat(v)) && /^[\d.]+$/.test(v))
            set("stroke_width", f32(parseFloat(v)));
          else if (v === "none")
            set("stroke", "Color { r: 0, g: 0, b: 0, a: 0, current: false }");
          else set("stroke", color(v));
          break;
        case "stroke-width":
          set("stroke_width", px(v) === null ? null : f32(px(v)!)); break;
        case "border-width": case "border-top-width":
        case "border-bottom-width": case "border-left-width":
        case "border-right-width": case "border-inline-start-width":
        case "border-inline-end-width": case "border-block-width":
        case "border-inline-width": case "child-border-block-start-width":
        case "child-border-inline-start-width":
          set("border_width", px(v) === null ? null : f32(px(v)!)); break;
        case "border-color": set("border_color", color(v)); break;
        case "border-style": str("border_style"); break;
        case "border": case "border-top": case "border-bottom":
        case "border-left": case "border-right": {
          const w = v.match(/([\d.]+)(px|rem)/);
          if (w) set("border_width", f32(px(w[0]) ?? 0));
          const st = v.match(/\b(solid|dashed|dotted|double|none|hidden)\b/);
          if (st) set("border_style", rustStr(st[1]!) + ".to_string()");
          const rest = v.replace(/[\d.]+(px|rem)/, "")
            .replace(/\b(solid|dashed|dotted|double|none|hidden)\b/, "").trim();
          if (rest) set("border_color", color(rest));
          break;
        }
        case "border-radius": {
          const first = v.split(/\s+/)[0]!;
          if (first === "inherit" || first.endsWith("%")) extra();
          else set("border_radius", px(first) === null ? null : f32(px(first)!));
          break;
        }
        case "outline": str("outline"); break;
        case "outline-offset":
          set("outline_offset", px(v) === null ? null : f32(px(v)!)); break;
        case "font-size": set("font_size", px(v) === null ? null : f32(px(v)!)); break;
        case "font-family": str("font_family"); break;
        case "font-style": str("font_style"); break;
        case "font-variant-numeric": str("font_variant_numeric"); break;
        case "font-weight": {
          const kw: Record<string, number> = { normal: 400, bold: 700,
            lighter: 300, bolder: 700 };
          const w = kw[v] ?? parseInt(v);
          set("font_weight", isNaN(w) ? null : String(w));
          break;
        }
        case "line-height": {
          if (v === "normal") break;
          const p = px(v);
          if (p !== null && /(px|rem|em|calc|var)/.test(v))
            set("line_height", f32(p));
          else if (!isNaN(parseFloat(v))) {
            if (fontSizePx !== null)
              set("line_height", f32(parseFloat(v) * fontSizePx));
            else set("line_height_ratio", f32(parseFloat(v)));
          } else set("line_height", null);
          break;
        }
        case "letter-spacing":
          if (v !== "normal")
            set("letter_spacing", px(v) === null ? null : f32(px(v)!));
          break;
        case "white-space": str("white_space"); break;
        case "text-overflow": str("text_overflow"); break;
        case "text-align": str("text_align"); break;
        case "text-transform": str("text_transform"); break;
        case "text-decoration": case "text-decoration-line":
          str("text_decoration"); break;
        case "word-break": str("word_break"); break;
        case "overflow-wrap": case "word-wrap": str("overflow_wrap"); break;
        case "list-style-type": case "list-style": str("list_style"); break;
        case "vertical-align": str("vertical_align"); break;
        case "opacity":
          set("opacity", v.endsWith("%")
            ? f32(parseFloat(v) / 100)
            : /^\d*\.?\d+$/.test(v) ? f32(parseFloat(v)) : null);
          break;
        case "overflow": case "overflow-x": case "overflow-y":
          str("overflow"); break;
        case "position": str("position"); break;
        case "top": case "right": case "bottom": case "left":
        case "inset-inline-start": case "inset-inline-end": {
          const side = d.property === "inset-inline-start" ? "left"
            : d.property === "inset-inline-end" ? "right" : d.property;
          const len = v === "auto" ? null : length(v);
          if (v !== "auto" && len === null) {
            extra();
          } else if (len) {
            sink.push(`${target}.inset.get_or_insert_with(Default::default)` +
              `.${side} = Some(${len});`);
          }
          break;
        }
        case "inset": {
          const parts = splitWs(v);
          const sides = ["top", "right", "bottom", "left"];
          const vals = [parts[0], parts[1] ?? parts[0],
            parts[2] ?? parts[0], parts[3] ?? parts[1] ?? parts[0]];
          sides.forEach((side, i) => {
            const len = vals[i] === "auto" ? null : length(vals[i]!);
            if (len) sink.push(
              `${target}.inset.get_or_insert_with(Default::default)` +
              `.${side} = Some(${len});`);
          });
          break;
        }
        case "z-index":
          if (v !== "auto") set("z_index", String(parseInt(v) || 0)); break;
        case "box-shadow": str("shadow"); break;
        case "cursor": str("cursor"); break;
        case "pointer-events": str("pointer_events"); break;
        case "user-select": str("user_select"); break;
        case "object-fit": str("object_fit"); break;
        case "visibility": str("visibility"); break;
        case "container-type": str("container_type"); break;
        case "box-sizing":
          // Both surfaces are border-box (Rune default, TUI border inside
          // rect); content-box is carried for surfaces to name-drop.
          if (v !== "border-box") extra();
          break;
        case "aspect-ratio": {
          const m = v.match(/^([\d.]+)\s*\/\s*([\d.]+)$/);
          if (m) set("aspect_ratio", f32(parseFloat(m[1]!) / parseFloat(m[2]!)));
          else if (!isNaN(parseFloat(v))) set("aspect_ratio", f32(parseFloat(v)));
          else extra();
          break;
        }
        case "grid-template-columns": str("grid_template_columns"); break;
        case "grid-template-rows": str("grid_template_rows"); break;
        case "grid-column": case "grid-column-start": case "grid-column-end":
          str("grid_column"); break;
        case "grid-row": case "grid-row-start": case "grid-row-end":
          str("grid_row"); break;
        case "transform": str("transform"); break;
        case "transition": case "transition-property":
        case "transition-duration": case "transition-timing-function":
        case "transition-delay":
        case "animation-name": case "animation-duration":
        case "animation-timing-function": case "animation-delay":
        case "animation-iteration-count": case "animation-fill-mode":
        case "animation-direction": {
          // Motion specs are data surfaces animate from; theme vars
          // (var(--motion-duration-fast) -> 120ms) resolve at emission.
          // Unresolvable vars stay verbatim and surface-named.
          const resolved = resolveVars(v);
          sink.push(`${target}.extra.insert(${rustStr(d.property)}.to_string(), ` +
            `${rustStr(resolved ?? v)}.to_string());`);
          break;
        }
        case "animation": {
          const resolved = resolveVars(v);
          set("animation", resolved === null ? null
            : rustStr(resolved) + ".to_string()");
          break;
        }
        default:
          // Carried verbatim in Style.extra; surfaces name-drop what they
          // cannot apply. Not an emission loss, never silent.
          extra();
      }
    }
  };

  emitDecls(e.style.decls, `${node}.style`, out);

  // Variant layers -> Style.variants (hover/focus/dark/breakpoint/...).
  if (e.style.variantDecls.length) {
    const byVariant = new Map<string, { property: string; value: string }[]>();
    for (const vd of e.style.variantDecls) {
      const list = byVariant.get(vd.variant) ?? [];
      list.push({ property: vd.property, value: vd.value });
      byVariant.set(vd.variant, list);
    }
    for (const [variant, decls] of byVariant) {
      const inner: string[] = [];
      emitDecls(decls, "__v", inner);
      out.push(`{ let mut __v = Style::default(); ${inner.join(" ")} ` +
        `${node}.style.variants.insert(${rustStr(variant)}.to_string(), ` +
        `Box::new(__v)); }`);
    }
  }
  // Conditional decls (cva axes / cn(cond && "x")): applied at render
  // when the condition holds; later decls win by emission order.
  for (const cd of e.style.conditionalDecls ?? []) {
    const inner: string[] = [];
    emitDecls(cd.decls, `${node}.style`, inner);
    const byVariant = new Map<string, { property: string; value: string }[]>();
    for (const vd of cd.variantDecls) {
      const list = byVariant.get(vd.variant) ?? [];
      list.push({ property: vd.property, value: vd.value });
      byVariant.set(vd.variant, list);
    }
    for (const [variant, decls] of byVariant) {
      const vInner: string[] = [];
      emitDecls(decls, "__v", vInner);
      inner.push(`{ let mut __v = ${node}.style.variants.get(${rustStr(variant)})` +
        `.map(|b| (**b).clone()).unwrap_or_default(); ${vInner.join(" ")} ` +
        `${node}.style.variants.insert(${rustStr(variant)}.to_string(), Box::new(__v)); }`);
    }
    if (inner.length)
      out.push(`if (${emitExpr(cd.when, ctx)}).truthy() { ${inner.join(" ")} }`);
  }
  if (e.style.classExpr)
    out.push(`__rt_apply_class_expr(&mut ${node}.style, ` +
      `&(${emitExpr(e.style.classExpr, ctx)}));`);
  const inlineEntries = [
    ...(e.style.inlineDynamic ?? []).map((d) => ({ order: d.order ?? 0,
      code: `__rt_apply_inline(&mut ${node}.style, ` +
        `${rustStr(d.property)}, &(${emitExpr(d.value, ctx)}), ` +
        `${f32(remBasePx)});` })),
    ...(e.style.inlineSpread ?? []).map((sp) => ({ order: sp.order ?? 0,
      code: `__rt_apply_style_object(&mut ${node}.style, ` +
        `&(${emitExpr(sp.expr, ctx)}), ${f32(remBasePx)});` })),
  ].sort((a, b) => a.order - b.order);
  for (const entry of inlineEntries) out.push(entry.code);
  if (e.style.unknownClasses.length)
    ctx.loss("T1", "wf2/unknown-classes",
      `unknown classes preserved as loss: ${e.style.unknownClasses.join(" ")}`);
  return out.join(" ");
}

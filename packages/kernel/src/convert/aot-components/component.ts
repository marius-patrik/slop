// Workflow 2 component layer: TSX component IR -> Rust struct + render
// method producing a surface-node tree. Generic expr/stmt emission lives in
// expr.ts (shared-core candidate); this file is the component-specific
// layer: props, hook state slots, handlers, effects, JSX -> Node, child
// components, wf1 function calls by module path.
import type { ComponentIndex, Expr, Loss, Module, Pattern } from "../../ir";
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
// React's own hooks (host.ts REACT_HOOKS, tier "provided"): real
// semantics in the runtime hook() dispatch. `React.useX(...)` lowers
// to a bare hook name with the React qualifier dropped, so a builtin
// in expression/bare position has no import binding under its own
// name; resolving it to host("react.useX") is the same binding the
// declaration path emits, not a host stub.
const REACT_HOOKS = new Set([
  "useState", "useEffect", "useLayoutEffect", "useRef", "useMemo",
  "useCallback", "useId", "useSyncExternalStore", "useContext",
  "useReducer", "useTransition", "useDeferredValue",
  "useImperativeHandle", "useEffectEvent", "useInsertionEffect",
  "useOptimistic", "useActionState", "useDebugValue",
]);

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
      if (!/^(memo|forwardRef|observer|with[A-Z]\w*)$/.test(callee))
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
      wf1Resolve?: import("./wf1-resolve").Wf1Resolver;
      /** literal dynamic import -> Rust promise of the module
       *  namespace (emit.ts builds it from the module set) */
      dynamicImport?: (fromModule: string, specifier: string,
        losses: Loss[], wf1Refs: Wf1Ref[]) => string | null;
      /** collision-aware module path (emit.ts assigns unique paths
       *  when snake_case module files collide) */
      modulePathOf?: (module: string) => string;
    } = {}): EmittedComponent {
  const pathOf = opts.modulePathOf ?? modulePath;
  const remBasePx = opts.remBasePx ?? 16;
  const fn = findComponentFn(mod, comp.name);
  const losses: Loss[] = [];
  const wf1Refs: Wf1Ref[] = [];
  const structName = opts.structName ?? structNameFor(comp);
  if (!fn || fn.k !== "fn") {
    losses.push({ tier: "T2", construct: "wf2/component-not-found",
      file: mod.id, line: comp.line, message: `component ${comp.name} body not found` });
    return { id: comp.id, name: comp.name, module: mod.id,
      rustModule: pathOf(mod.id), structName,
      code: `pub struct ${structName} { pub props: Value, ` +
        `pub state: Arc<Mutex<Vec<Value>>>, ` +
        `pub child_states: crate::ChildStates, ` +
        `pub dirty: Arc<std::sync::atomic::AtomicBool>, ` +
        `pub instance_id: u64, ` +
        `pub effect_deps: Arc<Mutex<Vec<Option<Value>>>> }\nimpl ${structName} { ` +
        `pub fn new(props: Value) -> Self { Self::new_with_state(props, None) } ` +
        `pub fn new_with_state(props: Value, existing: Option<crate::ChildEntry>) ` +
        `-> Self { match existing { Some((state, child_states, dirty, instance_id, effect_deps)) => ` +
        `${structName} { props, state, child_states, dirty, instance_id, effect_deps }, ` +
        `None => ${structName} { props, ` +
        `state: Arc::new(Mutex::new(vec![])), ` +
        `child_states: crate::ChildStates::default(), ` +
        `dirty: Arc::new(std::sync::atomic::AtomicBool::new(false)), ` +
        `instance_id: crate::next_instance_id(), ` +
        `effect_deps: Arc::new(Mutex::new(vec![])) } } } ` +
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
      // Destructured module bindings are real module values too:
      // `export const { useSession } = authClient`, `const { useX } =
      // ns`. Name-pattern-only registration left same-file uses of
      // destructured hooks unresolved (host stub + loss).
      for (const name of patternNames(d.pattern))
        moduleDecls.set(name, s.kind === "const" ? "value" : "mutex");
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
        for (const name of patternNames(d.pattern)) moduleFns.add(name);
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
        return `Value::func(|args: &[Value]| crate::wf1_stubs::${pathOf(mod.id)}::` +
          `${snake(name)}(args))`;
      }
      // React builtin hook with no import under its own name:
      // `React.useSyncExternalStore(...)` in expression position
      // (the dominant custom-hook-host shape), or a bare builtin the
      // declaration path did not intercept. Provided host semantics,
      // no loss. A local binding of the same name shadows it.
      if (REACT_HOOKS.has(name) && !ctx.env.has(name) &&
          !ctx.shadowed.has(name))
        return `host(${rustStr("react." + name)})`;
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
      return `Value::func(|args: &[Value]| crate::wf1_stubs::${pathOf(imp.resolved)}::` +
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

  const dynamicImport = (specifier: string, c: EmitCtx) =>
    opts.dynamicImport?.(mod.id, specifier, losses, wf1Refs) ?? null;
  // Module-level mutable `let`/`var` assigned from a component
  // (tooltip.tsx `last`, `seq++` counters): the cell is the wf1
  // mutex static for that declaration, shared across renders,
  // instances and wf1 functions — the same cell resolveName reads.
  // No wf1 resolution (standalone crate, stub) = no cell: the
  // assign/update loss stays named rather than writing a copy.
  const moduleCell = (name: string, c: EmitCtx): string | null => {
    if (c.shadowed.has(name) || imports.has(name) ||
        stateNames.has(name) || setterNames.has(name) ||
        moduleDecls.get(name) !== "mutex" || name === comp.name)
      return null;
    const r = opts.wf1Resolve?.(mod.id, name);
    if (!r || !("target" in r) || !r.mutex) return null;
    wf1Refs.push({ module: mod.id, name, target: r.target, host: r.host });
    return r.mutex;
  };
  const assignName = (name: string, apply: (cur: string) => string,
      c: EmitCtx): string | null => {
    const cell = moduleCell(name, c);
    if (!cell) return null;
    return `{ let __v = ${apply(`__rt_mutex_get(&${cell})`)}; ` +
      `__rt_mutex_set(&${cell}, __v.clone()); __v }`;
  };
  const updateName = (name: string, delta: string, prefix: boolean,
      c: EmitCtx): string | null => {
    const cell = moduleCell(name, c);
    if (!cell) return null;
    return prefix
      ? `{ let __n = Value::Num(__rt_mutex_get(&${cell}).to_num() + ${delta}); ` +
        `__rt_mutex_set(&${cell}, __n.clone()); __n }`
      : `{ let __o = __rt_mutex_get(&${cell}); ` +
        `__rt_mutex_set(&${cell}, Value::Num(__o.to_num() + ${delta})); __o }`;
  };
  const ctx = new EmitCtx({
    resolveName, callName, extraCaptures, asyncSpawn, dynamicImport,
    assignName, updateName,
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
        // Lazy init on first render: the initializer may capture
        // render locals bound above this hook (SidebarProvider's
        // narrowThreshold); evaluating it in new() bound them to
        // globals and the sidebar never auto-collapsed.
        const initExpr = hook.name === "useReducer"
          ? hook.args[1]?.expr : arg0;
        const initVal = !initExpr ? "Value::Undefined"
          : hook.name === "useReducer" ? emitExpr(initExpr, c)
          : `__rt_state_init(${emitExpr(initExpr, c)})`;
        const lines: string[] = [
          `if __rt_state_is_uninit(&self.state, ${slot}) { ` +
          `__rt_state_set(&self.state, ${slot}, ${initVal}); }`];
        if (valName) lines.push(
          `let mut ${rustIdent(valName)} = self.state.lock().unwrap()[${slot}].clone();`);
        if (setName) lines.push(
          `let mut ${rustIdent(setName)} = ${resolveName(setName, c)};`);
        return lines.join("\n");
      }
      case "useRef": {
        stateInits[slot] = { init: arg0, kind: "useRef" };
        const lazyRef =
          `if __rt_state_is_uninit(&self.state, ${slot}) { ` +
          `__rt_state_set(&self.state, ${slot}, ` +
          `Value::obj(vec![("current", ${arg0
            ? emitExpr(arg0, c) : "Value::Undefined"})])); }\n`;
        if (pattern.k === "name") {
          stateNames.set(pattern.name, slot); c.env.add(pattern.name);
          return lazyRef +
            `let mut ${rustIdent(pattern.name)} = self.state.lock().unwrap()[${slot}].clone();`;
        }
        return lazyRef +
          emitPatternBind(pattern, `__rt_slot(&self.state, ${slot})`, c);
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
      case "useInsertionEffect": case "useEffectEvent":
      case "useEffect": case "useLayoutEffect": {
        stateInits[slot] = { kind: "none" };
        const args = hook.args.map((a) => emitExpr(a.expr, c)).join(", ");
        return emitPatternBind(pattern,
          `host(${rustStr("react." + hook.name)}).call(&[${args}])`, c);
      }
      default: {
        // Custom hook: ordinary call through wf1/host resolution.
        // Resolution order mirrors ordinary calls: import (wf1
        // re-export chains followed by the resolver, host registry
        // for packages), module-level binding (incl. destructured),
        // then any local binding in scope — destructured from a
        // namespace/context/props, aliased (`const useX = ns.useX`),
        // or a local function. Only a hook with no binding anywhere
        // keeps the loss and the host stub.
        stateInits[slot] = { kind: "none" };
        const local = c.env.has(hook.name) && !imports.has(hook.name) &&
          !moduleFns.has(hook.name);
        const callee = local
          ? `${rustIdent(hook.name)}.clone()`
          : resolveName(hook.name, c) ??
            `host(${rustStr(hook.name)})`;
        if (!imports.has(hook.name) && !localFns.has(hook.name) &&
            !moduleFns.has(hook.name) && !local)
          c.loss("T1", "wf2/custom-hook-host",
            `custom hook ${hook.name} has no import, module or local ` +
            `binding; emitted as host stub`);
        const args = hook.args.map((a) => emitExpr(a.expr, c)).join(", ");
        if (hook.name === "useTranslation" && !local
          && !moduleFns.has(hook.name)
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
        : `(${emitExpr(ch, c)}).to_node_shallow()`);
      return `{ let mut __n = Node::new(Kind::Fragment); ` +
        `__n.children = vec![${fragChildren.join(", ")}]; ` +
        `${styleCode(e, c, "__n", remBasePx)} __n }`;
    }
    const attrs: string[] = [];
    const handlerList: string[] = [];
    // Suspense: the fallback prop is a node rendered when a child
    // is pending, not an attr — capture its code once here so it
    // is not also emitted into attrs/propPairs (duplicate subtree).
    const tagImport = imports.get(tag) ?? imports.get(tag.split(".")[0]!);
    const isSuspense = (tagImport?.source === "react" &&
        (tagImport.imported === "Suspense" || tag === "React.Suspense"));
    let fallbackCode: string | null = null;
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
        // Prop pairs are only consumed for component tags; emitting
        // them for DOM tags re-emits the handler subtree (duplicate
        // handler registration + losses).
        if (a.value !== true && (/^[A-Z]/.test(tag) || tag.includes(".")))
          propPairs.push(`(${rustStr(a.name)}, ${emitExpr(a.value, c)})`);
        handlerList.push(`Handler { event: ${rustStr(EVENT_MAP[a.name] ??
          a.name.slice(2).toLowerCase())}.to_string(), name: ${rustStr(id)}.to_string() }`);
        continue;
      }
      if (isSuspense && a.name === "fallback") {
        fallbackCode = a.value === true ? "Value::Bool(true)"
          : emitExpr(a.value, c);
        continue;
      }
      if (a.name === "className" || a.name === "style") continue; // in e.style
      const v = a.value === true ? "Value::Bool(true)" : emitExpr(a.value, c);
      attrs.push(`(${rustStr(a.name)}.to_string(), (${v}).to_json())`);
      if (/^[A-Z]/.test(tag) || tag.includes("."))
        propPairs.push(`(${rustStr(a.name)}, ${v})`);
    }
    // Children are emitted exactly once, in exactly one form:
    // node children for DOM/host/custom tags, unevaluated Values
    // for resolved component props (lazy elements stay unrendered
    // until the child inserts them). Emitting both forms
    // re-registered every subtree handler and loss and duplicated
    // the subtree code in the output (173,731 handlers / 898 MB).
    let childVecCache: string | null = null;
    const childVec = (): string => childVecCache ??= `vec![${e.children.map(
      (ch) => ch.k === "jsxText"
        ? `Node::text(${rustStr(ch.text)})`
        : `(${emitExpr(ch, c)}).to_node_shallow()`).join(", ")}]`;
    let childValueVecCache: string | null = null;
    const childValueVec = (): string => childValueVecCache ??=
      `vec![${e.children.map((ch) => ch.k === "jsxText"
        ? `Value::s(${rustStr(ch.text)})`
        : `(${emitExpr(ch, c)})`).join(", ")}]`;
    // Spread props merged into node attrs at runtime; a spread `children`
    // key becomes node children when no explicit children were written.
    const spreadCode = spreadProps.map((sp) =>
      `if let Value::Object(__m) = &(${sp}) { ` +
      `for (__k, __v) in __m.lock().unwrap().iter() { ` +
      `if __k == "children" { if __n.children.is_empty() { ` +
      `__n.children = __v.to_node_shallow().children; } } ` +
      `else if __k.starts_with("on") && __k.len() > 2 ` +
      `&& __k[2..].chars().next().is_some_and(|c| c.is_ascii_uppercase()) ` +
      `&& __v.is_callable() { ` +
      `__n.handlers.push(crate::support::register_spread_handler(` +
      `&__k[2..].to_lowercase(), __v.clone())); } ` +
      `else if __k != "className" && __k != "style"` +
      `${isSuspense ? ' && __k != "fallback"' : ""} { ` +
      `__n.attrs.insert(__k.clone(), __v.to_json()); } } } `).join("");

    if (tag === "") {
      return wrap(`{ let mut __n = Node::new(Kind::Fragment); ` +
        `__n.children = ${childVec()}; ${spreadCode} __n }`);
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
          // Explicit children win; self-closing spread forwards
          // keep spread-carried children (React createElement).
          (e.children.length
            ? `__props.set_member("children", Value::arr(${childValueVec()})); `
            : ``) + `__props }`;
        const keyCode = keyExpr
          ? `Some((${keyExpr}).to_js_string())` : "None";
        // Lazy element: props evaluate now (parent render), the
        // child renders at insertion under its providers.
        const style = styleCode(e, c, "__n", remBasePx);
        // Style variant conditions reference parent locals; clone
        // them into the lazy closure so later parent uses still work.
        // Only parent-scope locals: style code also contains nested
        // closures whose own params (v_s in a map callback) are not
        // parent bindings and must not be cloned here.
        const parentIdents = new Set([...c.env].map((n) => rustIdent(n)));
        const styleLocals = [...new Set(
          [...style.matchAll(/\bv_[A-Za-z0-9_]+/g)].map((m) => m[0]))]
          .filter((n) => parentIdents.has(n));
        const styleClones = styleLocals
          .map((n) => `let ${n} = ${n}.clone(); `).join("");
        return wrap(`{ let __props = ${propsCode}; ` +
          `let __key_str: Option<String> = ${keyCode}; ${styleClones}` +
          `__rt_lazy_element(${rustStr(tag)}, Box::new(move || { ` +
          `let (__key, __existing) = ` +
          `crate::child_entry(${rustStr(resolved.id)}, __key_str.clone()); ` +
          `let mut __child = crate::components::${pathOf(resolved.module)}::` +
          `${resolved.structName}::new_with_state(__props, __existing); ` +
          `crate::store_child_entry(__key, (__child.state.clone(), ` +
          `__child.child_states.clone(), __child.dirty.clone(), ` +
          `__child.instance_id, __child.effect_deps.clone())); ` +
          `let mut __n = __child.render(); ` +
          // Child effects run after the child renders (children
          // before parents, as in React's commit): without this only
          // the root component's effects ever ran, so registrations
          // in a child shell component (keybindings, listeners)
          // never happened and binding labels rendered empty.
          // effect_deps persist in the child entry, so deps-gated
          // effects do not re-run on every parent render.
          `__child.run_effects(); ` +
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
            `let __children: Vec<Node> = ${childVec()}.into_iter()` +
            `.map(__rt_materialize_keep_pending).collect(); ` +
            // Lazy surface elements inserted outside this subtree's
            // synchronous materialization (declarative surfaces) still
            // belong to this provider in the element tree: keep the
            // value ambient when there was no outer provider to restore.
            `if !matches!(__prev, Value::Null | Value::Undefined) { ` +
            `__ctx.set("_currentValue", __prev); } ` +
            `let mut __n = Node::new(Kind::Fragment); ` +
            `__n.attrs.insert("component".to_string(), ` +
            `serde_json::json!(${rustStr(tag)})); ` +
            `__n.children = __children; __n }`);
        }
      }
      // Semantic host components with exact element equivalents.
      // Base UI primitives (menu/dialog/select/toast/popover/...): the
      // compound member name determines the real node structure —
      // Trigger/Item/Close are buttons, Popup/Positioner/Backdrop are
      // overlays, Portal/Provider are fragments, structural members
      // are boxes with their real element tag. Behaviour that has no
      // node equivalent is a named loss (hostMissing), never a
      // placeholder.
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
          if (["switch", "checkbox", "radio"].includes(pkg))
            return { kind: "Toggle", tag: "button", member, pkg, exact: false };
          if (pkg === "slider") return { kind: "Slider", tag: "div", member, pkg, exact: false };
          if (pkg === "input") return { kind: "Input", tag: "input", member, pkg, exact: false };
          if (pkg === "button" || pkg === "toggle")
            return { kind: "Button", tag: "button", member, pkg, exact: false };
          if (pkg === "separator") return { kind: "Box", tag: "div", member, pkg, exact: false };
          if (pkg === "fieldset")
            return { kind: "Box", tag: "fieldset", member, pkg, exact: false };
          if (pkg === "form")
            return { kind: "Box", tag: "form", member, pkg, exact: false };
          if (pkg === "navigation-menu")
            return { kind: "Box", tag: "nav", member, pkg, exact: false };
          if (["tabs", "radio-group", "scroll-area", "progress",
               "collapsible", "toolbar", "toggle-group", "accordion",
               "number-field", "otp-field", "autocomplete", "combobox",
               "menubar", "toast", "field"].includes(pkg))
            return { kind: "Box", tag: "div", member, pkg, exact: false };
          if (pkg === "avatar") return { kind: "Box", tag: "span", member, pkg, exact: false };
          // dialog/alert-dialog/menu/popover/tooltip/preview-card/
          // select/context-menu/drawer roots render no element.
          return { kind: "Fragment", tag: null, member, pkg, exact: false };
        }
        if (["Provider", "Portal", "SubmenuRoot"].includes(member))
          return { kind: "Fragment", tag: null, member, pkg, exact: false };
        // Items render as divs (role=menuitem/option) but stay focusable
        // Button kind; triggers/close/tab render real <button>s.
        // SubmenuTrigger is a menu item element (div); a context-menu
        // Trigger is the right-click area (div).
        if (["Item", "CheckboxItem", "RadioItem", "SubmenuTrigger"]
            .includes(member)
            || (member === "Trigger" && pkg === "context-menu"))
          return { kind: "Button", tag: "div", member, pkg, exact: false };
        if (["Trigger", "Close", "Action", "Tab", "Toggle"]
            .includes(member))
          return { kind: "Button", tag: "button", member, pkg, exact: false };
        if (["Popup", "Positioner", "Backdrop"].includes(member))
          return { kind: "Overlay", tag: "div", member, pkg, exact: false };
        if (["Icon", "Indicator", "Arrow", "CheckboxItemIndicator",
             "ItemIndicator", "ScrollUpArrow", "ScrollDownArrow"]
            .includes(member))
          return { kind: "Icon", tag: "svg", member, pkg, exact: false };
        if (member === "Input") return { kind: "Input", tag: "input", member, pkg, exact: false };
        if (member === "Image") return { kind: "Image", tag: "img", member, pkg, exact: false };
        // Structural members with a verified element: Group/List/
        // Panel/Track/Control/Corner/Scrollbar/RadioGroup/Viewport/
        // Content are divs (Viewport is the scroll/toast region, not
        // an overlay; toast Content is the toast body div), Thumb/
        // Value/ItemText/Fallback are spans.
        const structural: Record<string, string> = {
          Separator: "div", Group: "div", List: "div", Panel: "div",
          Track: "div", Control: "div", Corner: "div",
          Scrollbar: "div", RadioGroup: "div", Viewport: "div",
          Content: "div", Thumb: "span", Value: "span",
          ItemText: "span", Fallback: "span",
        };
        if (structural[member])
          return { kind: "Box", tag: structural[member], member, pkg,
            exact: false };
        // Title/Description/Label/...: structural box, real children.
        return { kind: "Box", tag: null, member, pkg, exact: false };
      })();
      const baseUiKind = baseUi?.kind ?? null;
      // Behaviour a host member carries beyond the emitted node +
      // props (incl. positioning/open-state/value spec attrs) +
      // children + handlers + open={false} child gating. Null =
      // exact: the member is purely structural/presentational given
      // its props, so no host-semantics loss. Non-null names the
      // specific missing behaviour; the loss message carries it
      // verbatim instead of one generic "host behaviour" for all.
      const hostMissing = (source: string, pkg: string,
          member: string): string | null => {
        // Resizable panels: layout percents + constraints, handle
        // keyboard resize and drag boundary are compound-interpreter
        // state (surface-node resolve.rs).
        if (source.includes("resizable")
            && ["PanelGroup", "Panel", "PanelResizeHandle", "Handle",
                "Group"].includes(member))
          return null;
        if (source.includes("dnd-kit")) {
          // DragOverlay gating + keyboard-sensor drag state are in
          // the compound interpreter; pointer sensors attach to
          // local sortable items through the useSortable host
          // binding, not to compound members.
          if (member === "DragOverlay") return null;
          return "pointer sensors and collision detection on " +
            "sortable items (DragOverlay gating and keyboard-" +
            "sensor drag state in compound interpreter)";
        }
        const exactMembers = [
          "Title", "Description", "Label", "GroupLabel", "ItemText",
          "Separator", "Image", "Fallback", "List", "Group", "Value",
          "Arrow", "Indicator", "Icon", "CheckboxItemIndicator",
          "RadioItemIndicator", "ItemIndicator", "ScrollUpArrow",
          "ScrollDownArrow", "Corner", "Control", "Description",
          "Error", "Field",
        ];
        if (exactMembers.includes(member)) return null;
        // Package-scoped structural members: toast/scroll-area
        // Viewport is the region div, toast Content the body div,
        // progress Track the bar container, switch Thumb the visual
        // knob, slider Control the track wrapper.
        if (member === "Viewport" &&
            ["toast", "scroll-area"].includes(pkg)) return null;
        if (member === "Content" && pkg === "toast") return null;
        if (member === "Track" && pkg === "progress") return null;
        if (member === "Thumb" && pkg === "switch") return null;
        if (member === "Control" && pkg === "slider") return null;
        if (member === "Root" || member.toLowerCase()
            === pkg.replace(/-/g, "")) {
          // Presentational roots: node + value/props in attrs is the
          // whole behaviour (progress value, scroll region, fieldset
          // grouping, direct button/input/separator/avatar).
          if (["button", "input", "separator", "avatar", "progress",
               "scroll-area", "fieldset"].includes(pkg)) return null;
          // Compound interpreter (surface-node resolve.rs) owns
          // root open/value/checked state, activation, visibility
          // gating, portal hoisting and change-handler chaining.
          if (["checkbox", "switch", "radio", "slider", "tabs",
               "accordion", "toggle-group", "radio-group",
               "number-field", "otp-field", "autocomplete",
               "combobox", "select", "toggle", "collapsible",
               "dialog", "alert-dialog", "menu", "menubar", "popover",
               "tooltip", "preview-card", "context-menu", "drawer"]
              .includes(pkg))
            return null;
          // Toast timer expiry, swipe-dismiss threshold and
          // stacking index; form constraint validation + submit;
          // toolbar/navigation roving focus: all compound-
          // interpreter state and dispatch.
          if (["toast", "form", "toolbar", "navigation-menu",
               "field"].includes(pkg))
            return null;
          return null; // generic root state in compound interpreter
        }
        if (member === "Portal") return null; // hoisted by interpreter
        if (member === "Provider" || member === "Context"
            || member.endsWith("Provider") || member.endsWith("Context"))
          return null; // root state cell in compound interpreter
        if (member === "SubmenuRoot") return null;
        if (["Trigger", "SubmenuTrigger", "Close", "Action", "Tab",
             "Toggle"].includes(member))
          return null; // activation in compound interpreter
        if (["Item", "CheckboxItem", "RadioItem"].includes(member)
            || member.endsWith("Item"))
          return null; // roving highlight, typeahead, selection,
          // checked, close-on-select, cmdk filtering: interpreter
        if (member === "Backdrop") return null;
        if (["Popup", "Positioner", "Content", "Viewport", "Overlay"]
            .includes(member) || member.endsWith("Overlay"))
          return null; // placement spec resolved (data-side/align,
          // transform-origin, collision flip/shift), modal focus
          // trap + autofocus, Escape/outside dismiss: interpreter
        if (member === "Panel")
          return null; // height-animation spec + visibility gating
          // (resizable Panel: layout percent) in interpreter
        if (["Thumb", "Track", "Scrollbar", "Handle",
             "PanelResizeHandle"].includes(member))
          return null; // value/scroll-derived position, step and
          // drag dispatch in compound interpreter
        if (member === "Input")
          return null; // cmdk filter state in compound interpreter
        if (member === "Empty") return null;
        if (member === "RadioGroup") return null;
        return "compound-primitive state/behaviour beyond node, " +
          "props, children and handlers";
      };
      const embedKind = imp?.source.includes("monaco") ? "monaco"
        : imp?.source.includes("xyflow") ? "xyflow"
        : imp?.source.includes("tiptap") ? "tiptap"
        : imp?.source.includes("xterm") ? "xterm" : null;
      // Compound host primitives (cmdk, react-resizable-panels,
      // dnd-kit sortable, ...): the member name determines the node
      // kind exactly as it does for Base UI; behaviour beyond the
      // node is the named host-component-semantics loss below.
      // Path-like sources (./ ../ / @/ ~/) are local components that
      // failed resolution, not host primitives: classifying a local
      // <Input> from "@/components/ui/input" as a compound Input
      // node hid the unresolved component behind host semantics.
      // Those fall through to the component-value call + named
      // child-component-not-emitted loss.
      const pathLike = imp !== undefined && imp !== null &&
        (/^[.~]\//.test(imp.source) || imp.source.startsWith("@/")
          || imp.source.startsWith("/"));
      const compoundMember = imp && !imp.resolved && !pathLike
        ? (tag.includes(".") ? tag.split(".").pop()!
          : imp.imported.split(".").pop()!) : null;
      // Compound shape only: member access (Command.Input,
      // ResizablePrimitive.Panel), an alias chain to a member
      // (imported "Select.Root"), or a Root/Provider/Context/Portal/
      // *Overlay direct export. A direct named import like Input/
      // Textarea/SelectTrigger/AccountItem from an unresolved
      // workspace package is a component, not a primitive member —
      // name-only matching misclassified those as host nodes.
      const compoundShape = compoundMember !== null && imp !== undefined &&
        ((imp.source === "cmdk" && imp.imported === "Command")
          || tag.includes(".") || imp.imported.includes(".")
          || ["Root", "Provider", "Context", "Portal"]
              .includes(compoundMember)
          || compoundMember.endsWith("Provider")
          || compoundMember.endsWith("Context")
          || compoundMember.endsWith("Overlay"));
      const compoundKind = !baseUiKind && !embedKind && imp && !imp.resolved
          && !pathLike && compoundShape
          && imp.source !== "react" && !imp.source.startsWith("motion/")
          && imp.source !== "framer-motion"
          && imp.source !== "@tanstack/react-query"
          && imp.source !== "react-i18next"
          && imp.source !== "@hugeicons/react"
        ? compoundMember === "Root" || compoundMember === "Provider"
            || (imp.source === "cmdk" && compoundMember === "Command")
            || compoundMember === "Context" || compoundMember === "Portal"
          ? "Fragment"
          : ["Trigger", "Item", "Close", "Tab", "Action", "Toggle",
             "Button", "SubmenuTrigger", "CheckboxItem", "RadioItem"]
              .includes(compoundMember!) ? "Button"
          : compoundMember === "Input" || compoundMember === "Textarea"
            ? "Input"
          : ["Popup", "Positioner", "Backdrop", "Overlay", "Content"]
              .includes(compoundMember!) ? "Overlay"
          : ["Icon", "Indicator", "Arrow"].includes(compoundMember!)
            ? "Icon"
          : compoundMember!.endsWith("Context")
              || compoundMember!.endsWith("Provider") ? "Fragment"
          : compoundMember!.endsWith("Overlay") ? "Overlay"
          : ["List", "Group", "Panel", "PanelGroup",
             "PanelResizeHandle", "Separator", "Title",
             "Description", "Label", "Empty", "Handle", "Track",
             "Thumb", "Value", "Fallback", "Image", "Viewport",
             "Header", "Footer", "Body", "Container", "Wrapper",
             "Field", "Control", "Corner", "Scrollbar"]
              .includes(compoundMember!)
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
          || ((imp?.source === "motion/react"
              || imp?.source === "framer-motion")
            && ["MotionConfig", "LayoutGroup", "AnimatePresence"]
              .includes(imp.imported))
          ? "Fragment"
        : (imp?.source === "motion/react"
            || imp?.source === "framer-motion")
            && (tag.startsWith("motion.")
              || imp.imported.startsWith("motion."))
          ? (KIND_MAP[tag.startsWith("motion.")
              ? tag.slice(7) : imp.imported.slice(7)] ?? "Box")
        : (imp?.source === "motion/react"
            || imp?.source === "framer-motion")
            && (tag.startsWith("Reorder.")
              || imp.imported.startsWith("Reorder."))
          ? (tag.endsWith(".Item") || imp.imported.endsWith(".Item")
            ? "Box" : "List")
          : null);
      // Motion props are evaluated at render and applied by
      // __rt_apply_motion: resolved spec as node data, animate
      // target as rest style, initial as enter animation, gestures
      // as variant styles. Dynamic targets/variants/springs/
      // keyframes/exit/layout all flow through the runtime helper.
      // AnimatePresence/MotionConfig/LayoutGroup/Reorder carry
      // their props as the same spec on their node.
      const isMotionSource = imp?.source === "motion/react"
        || imp?.source === "framer-motion";
      const motionCode = ((): string => {
        if (!isMotionSource) return "";
        const propsCode = `{ let __mp = Value::obj(vec![]); ` +
          spreadProps.map((sp) =>
            `if let Value::Object(__m) = &(${sp}) { for (__k, __v) in ` +
            `__m.lock().unwrap().iter() { __mp.set_member(__k, __v.clone()); } } `).join("") +
          propPairs.map((pp) => {
            const m = pp.match(/^\("([^"]+)", (.+)\)$/s)!;
            return `__mp.set_member(${rustStr(m[1]!)}, ${m[2]}); `;
          }).join("") +
          `__mp }`;
        return `__rt_apply_motion(&mut __n, &${propsCode}, ` +
          `${Number.isInteger(remBasePx) ? `${remBasePx}.0` : remBasePx});`;
      })();
      if (hostKind) {
        if (isSuspense) {
          // Boundary semantics in the runtime (__rt_suspense):
          // children materialize; a pending promise/lazy descendant
          // renders the fallback node instead. Remainder, named in
          // value.rs: suspension thrown inside a descendant render
          // (use()/await-in-render, own named losses at those
          // sites) and rejected-child error-boundary propagation.
          const fb = fallbackCode ??
            (spreadProps.length
              ? `(${spreadProps[0]}).get("fallback")` : "Value::Null");
          return wrap(`{ let mut __n = __rt_suspense(${childVec()}, ` +
            `(${fb}).to_node_shallow()); ` +
            `__n.attrs.insert("component".to_string(), serde_json::json!(${rustStr(tag)})); ` +
            (imp ? `__n.attrs.insert("package".to_string(), serde_json::json!(${rustStr(imp.source)})); ` +
              `__n.attrs.insert("member".to_string(), serde_json::json!(${rustStr(imp.imported)})); ` : "") +
            `${spreadCode}` +
            attrs.map((a) => `__n.attrs.insert${a};`).join(" ") +
            (handlerList.length ? ` __n.handlers = vec![${handlerList.join(", ")}];` : "") +
            ` ${styleCode(e, c, "__n", remBasePx)} __n }`);
        }
        // One loss per member whose behaviour is genuinely not
        // emitted, naming that behaviour; exact structural members
        // (hostMissing null) carry none.
        const missing = baseUiKind
          ? hostMissing(imp!.source, baseUi!.pkg, baseUi!.member)
          : compoundKind
            ? hostMissing(imp!.source,
                imp!.source.split("/").pop()!, compoundMember!)
            : null;
        if (missing)
          c.loss("T1", "wf2/host-component-semantics",
            `<${tag}> from ${imp!.source} rendered as ${hostKind} node ` +
            `with real children/props and package/member spec in attrs; ` +
            `not emitted: ${missing}`);
        if (embedKind) {
          const embedMember = tag.split(".").pop()!;
          // Structural embed members render their content/spec in
          // the surface embed expansion (surface-node embed_content):
          // xyflow background/controls/minimap/panel/handle/resizer.
          const structuralEmbed = embedKind === "xyflow"
            && ["Background", "Controls", "MiniMap", "Panel",
                "Handle", "NodeToolbar", "NodeResizer",
                "NodeResizeControl", "EdgeLabelRenderer",
                "ViewportPortal"].includes(embedMember);
          if (!structuralEmbed) {
            const remainder = embedKind === "monaco"
              ? "editor interaction chrome (cursor, selection, " +
                "syntax services, minimap, folding); value lines " +
                "and language render in the surface embed expansion"
              : embedKind === "tiptap"
              ? "rich-text editing interaction (selection, marks " +
                "toolbar state, collaborative cursors); document " +
                "content renders in the surface embed expansion"
              : embedKind === "xterm"
              ? "terminal input echo and ANSI styling; buffer " +
                "lines render in the surface embed expansion"
              : "canvas pan/zoom gestures and connection dragging; " +
                "nodes, edges and controls render in the surface " +
                "embed expansion";
            c.loss("T1", "wf2/host-embed",
              `<${tag}> from ${imp!.source} rendered as ` +
              `Embed(${embedKind}); not emitted: ${remainder}`);
          }
        }
        // Host open state: a Root/Portal/Popup with open={false}
        // renders nothing (closed dialog/menu/popover). Explicit
        // open prop or spread open; undefined = uncontrolled, keep.
        // Applies to compound primitives (radix/vaul-style Roots)
        // exactly as to Base UI.
        const openPair = propPairs.find((pp) => pp.startsWith('("open", '));
        const openCode = (baseUiKind || compoundKind) && openPair
          ? openPair.slice('("open", '.length, -1)
          : (baseUiKind || compoundKind) && spreadProps.length
            ? `(${spreadProps[0]}).get("open")` : null;
        // Positioning / open-state / value-state props grouped as
        // node-data spec attrs (evaluated values), so a surface
        // reads one spec instead of re-deriving it from scattered
        // attrs. The individual props stay in attrs as before.
        const specAttr = (name: string, keys: string[]): string => {
          if (!baseUiKind && !compoundKind) return "";
          const pairs = propPairs.filter((pp) =>
            keys.some((k) => pp.startsWith(`("${k}", `)));
          return pairs.length
            ? `__n.attrs.insert(${rustStr(name)}.to_string(), ` +
              `(Value::obj(vec![${pairs.join(", ")}])).to_json()); `
            : "";
        };
        const specCode =
          specAttr("positioning", ["side", "align", "sideOffset",
            "alignOffset", "arrowPadding", "collisionPadding",
            "collisionBoundary", "sticky", "positionMethod", "anchor"])
          + specAttr("openState", ["open", "defaultOpen", "modal"])
          + specAttr("valueState", ["value", "defaultValue", "checked",
            "defaultChecked", "pressed", "defaultPressed"]);
        const isRoot = baseUi?.member === "Root"
          || compoundMember === "Root";
        const childrenCode = openCode && !isRoot
          ? `if (${openCode}).truthy() || (${openCode}).is_nullish() ` +
            `{ ${childVec()} } else { vec![] }`
          : childVec();
        const hostTag = baseUi?.tag
          ?? (isMotionSource && tag.startsWith("motion.")
            ? tag.slice(7)
            : isMotionSource && imp!.imported.startsWith("motion.")
              ? imp!.imported.slice(7) : null)
          ?? (imp?.source === "@hugeicons/react" ? "svg" : null);
        // Base UI render prop: the render element replaces the
        // primitive's default element, receiving its props and
        // children (__rt_render_prop). Synthesizing the default
        // node instead dropped the real element entirely — a
        // PopoverTrigger render={<Button/>} became an empty box
        // with its children column-stacked, and a render={trigger}
        // with no trigger children lost the label outright.
        const renderPair = propPairs.find((pp) =>
          pp.startsWith('("render", '));
        // ui wrappers forward render through {...props} spread
        // (PopoverTrigger({ ...props }) -> Trigger {...props}), so
        // a spread-carried render is the common case, not the
        // explicit prop. mayRender covers both; the runtime
        // helper falls back to the default node when no spread
        // carries a render element.
        const mayRender = renderPair !== undefined
          || spreadProps.length > 0;
        const renderPropsCode = mayRender
          ? `{ let __props = Value::obj(vec![]); ` +
            spreadProps.map((sp) =>
              `if let Value::Object(__m) = &(${sp}) { for (__k, __v) in ` +
              `__m.lock().unwrap().iter() { __props.set_member(__k, __v.clone()); } } `).join("") +
            propPairs.filter((pp) => pp !== renderPair).map((pp) => {
              const m = pp.match(/^\("([^"]+)", (.+)\)$/s)!;
              return `__props.set_member(${rustStr(m[1]!)}, ${m[2]}); `;
            }).join("") + `__props }`
          : null;
        const renderNode = renderPair
          ? `__rt_render_prop(&(${renderPair.slice('("render", '.length, -1)}), ` +
            `${openCode && !isRoot ? childVec() : childrenCode}, ` +
            `&${renderPropsCode})`
          : `__rt_host_render(vec![${spreadProps.join(", ")}], ` +
            `${openCode && !isRoot ? childVec() : childrenCode}, ` +
            `&${renderPropsCode}, Node::new(Kind::${hostKind}))`;
        const nodeInit = mayRender
          ? (openCode && !isRoot
              ? `if (${openCode}).truthy() || (${openCode}).is_nullish() ` +
                `{ ${renderNode} } else { Node::new(Kind::Fragment) }`
              : renderNode)
          : `Node::new(Kind::${hostKind})`;
        // With a render element, host attrs merge under the
        // element's own (mergeProps order); data-slot is set by
        // the primitive itself and wins, as in the React DOM.
        const attrInsert = (a: string): string => {
          if (!mayRender) return `__n.attrs.insert${a};`;
          const m = a.match(/^\("([^"]+)"\.to_string\(\), (.+)\)$/s)!;
          if (m[1] === "render") return "";
          return m[1] === "data-slot"
            ? `__n.attrs.insert${a};`
            : `__n.attrs.entry(${rustStr(m[1]!)}.to_string())` +
              `.or_insert_with(|| ${m[2]});`;
        };
        const metaInsert = (name: string, value: string): string =>
          mayRender
            ? `__n.attrs.entry(${rustStr(name)}.to_string())` +
              `.or_insert_with(|| serde_json::json!(${rustStr(value)})); `
            : `__n.attrs.insert(${rustStr(name)}.to_string(), ` +
              `serde_json::json!(${rustStr(value)})); `;
        return `{ let mut __n = ${nodeInit}; ` +
          metaInsert("component", tag) +
          (imp ? metaInsert("package", imp.source) +
            metaInsert("member", compoundMember ?? imp.imported) : "") +
          (hostTag ? metaInsert("tag", hostTag) : "") +
          (embedKind ? `__n.attrs.insert("embed".to_string(), serde_json::json!(${rustStr(embedKind)})); ` : "") +
          (keyExpr
            ? `__n.key = Some((${keyExpr}).to_js_string()); ` : "") +
          (mayRender ? `` : `__n.children = ${childrenCode}; `) +
          // Closed compound Root: Portal/Popup content not
          // rendered until open; Trigger siblings stay.
          ((baseUi?.member === "Root" || compoundMember === "Root")
            ? `if !(${openCode ?? "Value::Undefined"}).truthy() { ` +
              `__n.children.retain(|__c| { let __t = __c.attrs.get("tag")` +
              `.and_then(|__v| __v.as_str()).unwrap_or(""); ` +
              `!(__t.ends_with("-portal") || __t.ends_with("-popup") ` +
              `|| __t.ends_with("-positioner") ` +
              `|| __t.ends_with("-backdrop") ` +
              `|| __t.ends_with("-content")) }); } `
            : ``) +
          (openCode
            ? `if (${openCode}).truthy() || (${openCode}).is_nullish() ` +
              `{ ${spreadCode} } `
            : spreadCode) +
          // Spread merge parks a spread-carried render element in
          // attrs as JSON; it already materialized as the node.
          (mayRender ? `__n.attrs.remove("render"); ` : ``) +
          attrs.map(attrInsert).join(" ") +
          ` ${specCode}` +
          (handlerList.length
            ? mayRender
              ? ` __n.handlers.extend(vec![${handlerList.join(", ")}]);`
              : ` __n.handlers = vec![${handlerList.join(", ")}];`
            : "") +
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
          `__n.children = ${childVec()}; ${spreadCode}` +
          attrs.map((a) => `__n.attrs.insert${a};`).join(" ") +
          (handlerList.length ? ` __n.handlers = vec![${handlerList.join(", ")}];` : "") +
          ` ${styleCode(e, c, "__n", remBasePx)} __n }`;
      }
      // Dynamic / host / factory component value: materialize by
      // calling the tag value with props (rt::jsx + jsx_to_node is
      // the one mechanism: function components call through, string
      // tags are host elements, host providers render children,
      // embeds fire their lifecycle). A component that is neither
      // emitted nor a callable value keeps its named loss and
      // renders empty rather than a placeholder box.
      if (classified === null
          && (!imp || imp.source.startsWith(".")
            || imp.source.startsWith("@/")))
        c.loss("T1", "wf2/child-component-not-emitted",
          knownComponents instanceof Set
            ? `<${tag}> not in emitted component set; called as a component value if callable`
            : knownComponents.reason(mod, tag) +
              `; called as a component value if callable`);
      const tagParts = tag.split(".");
      let tagExpr: Expr = { k: "name", name: tagParts[0]! };
      for (const part of tagParts.slice(1))
        tagExpr = { k: "member", object: tagExpr, name: part };
      const dynProps = `{ let __props = Value::obj(vec![]); ` +
        spreadProps.map((sp) =>
          `if let Value::Object(__m) = &(${sp}) { for (__k, __v) in ` +
          `__m.lock().unwrap().iter() { __props.set_member(__k, __v.clone()); } } `).join("") +
        propPairs.map((pp) => {
          const m = pp.match(/^\("([^"]+)", (.+)\)$/s)!;
          return `__props.set_member(${rustStr(m[1]!)}, ${m[2]}); `;
        }).join("") + `__props }`;
      return wrap(`{ let mut __n = crate::support::jsx(` +
        `${emitExpr(tagExpr, c)}, ${dynProps}, ` +
        `Value::arr(${childValueVec()})).to_node_shallow(); ` +
        `if !__n.attrs.contains_key("component") { ` +
        `__n.attrs.insert("component".to_string(), serde_json::json!(${rustStr(tag)})); } ` +
        (handlerList.length ? `__n.handlers = vec![${handlerList.join(", ")}]; ` : "") +
        `${styleCode(e, c, "__n", remBasePx)} __n }`);
    }

    const decls = e.style?.decls ?? [];
    const flexDir = decls.find((d) => d.property === "flex-direction")?.value;
    const display = decls.find((d) => d.property === "display")?.value;
    const kind = KIND_MAP[tag] ??
      (display === "flex" ? (flexDir === "column" ? "Col" : "Row")
        : display === "grid" ? "Grid" : "Box");
    return wrap(`{ let mut __n = Node::new(Kind::${kind}); ` +
      `__n.attrs.insert("tag".to_string(), serde_json::json!(${rustStr(tag)})); ` +
      `__n.children = ${childVec()}; ${spreadCode}` +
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
  const initCtx = new EmitCtx({ resolveName, asyncSpawn, dynamicImport,
    assignName, updateName });
  initCtx.file = mod.id; initCtx.line = comp.line; initCtx.losses = losses;
  const initPropsBind = propsPattern
    ? emitPatternBind(propsPattern, "props.clone()", initCtx) : "";
  const inits: string[] = [];
  inNew = true;
  for (let i = 0; i < hookSlot; i++) {
    const s = stateInits[i];
    // useState/useReducer/useRef slots fill lazily on first render
    // (see emitHookDecl): initializers capture render locals that
    // do not exist in new().
    if (!s || s.kind === "none") inits.push("Value::Undefined");
    else inits.push("__rt_uninit_state()");
  }

  inNew = false;
  // ---- handler + effect methods ----
  const methodFor = (id: string, fnExpr: Expr, captured: string[],
      isEffect: boolean): string => {
    const isAsync = fnExpr.k === "fn" && !!fnExpr.async;
    const mctx = new EmitCtx({ resolveName, callName, extraCaptures,
      asyncSpawn, dynamicImport, assignName, updateName,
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
      asyncSpawn, dynamicImport, assignName, updateName,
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
    pub effect_deps: Arc<Mutex<Vec<Option<Value>>>>,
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
        if let Some((state, child_states, dirty, instance_id,
                     effect_deps)) = existing {
            if state.lock().unwrap().len() == ${inits.length} {
                if effect_deps.lock().unwrap().len() != ${effects.length} {
                    *effect_deps.lock().unwrap() =
                        vec![None; ${effects.length}];
                }
                return ${structName} { props, state,
                    captures: Arc::new(Mutex::new(
                        std::collections::HashMap::new())),
                    effect_deps,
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
            effect_deps: Arc::new(Mutex::new(vec![None; ${effects.length}])),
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
            _ => {
                let __r = crate::support::dispatch_spread_handler(handler, event);
                for __pair in __r.get("__chain").iter_values() {
                    let __h = __pair.get_index(&Value::Num(0.0)).to_string_js();
                    let __p = __pair.get_index(&Value::Num(1.0));
                    self.dispatch_inner(&__h, __p);
                }
                Value::Undefined
            }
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
            let changed = {
                let mut stored = self.effect_deps.lock().unwrap();
                if stored.len() <= index { stored.resize(index + 1, None); }
                let changed = match &stored[index] {
                    None => true,
                    Some(prev) => prev.to_js_string() != deps.to_js_string(),
                };
                if changed { stored[index] = Some(deps); }
                changed
            };
            if changed {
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
    rustModule: pathOf(mod.id), structName, code, losses: deduped, wf1Refs,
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
    // Expand logical shorthands (padding-inline, inset-block, ...)
    // into physical longhands the merge/switch below understands;
    // otherwise they fell into extra and dropped at resolve.
    const LOGICAL: Record<string, [string, string]> = {
      "padding-inline": ["padding-left", "padding-right"],
      "padding-block": ["padding-top", "padding-bottom"],
      "margin-inline": ["margin-left", "margin-right"],
      "margin-block": ["margin-top", "margin-bottom"],
      "inset-inline": ["left", "right"],
      "inset-block": ["top", "bottom"],
    };
    const decls: { property: string; value: string }[] = [];
    for (const d of declsIn) {
      const pair = LOGICAL[d.property];
      if (!pair) { decls.push(d); continue; }
      const parts = splitWs(d.value);
      decls.push({ property: pair[0], value: parts[0] ?? d.value });
      decls.push({ property: pair[1], value: parts[1] ?? parts[0] ?? d.value });
    }
    // Merge per-side + logical padding/margin into Edges fields.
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
          // Decide on the RESOLVED value: var(--text-sm--line-height)
          // resolves to the unitless factor 1.4, which is a ratio,
          // not 1.4px (that collapsed wrapping text to 4.2px tall).
          // Unitless/% inherits as a factor, never as computed px.
          const r = resolveVars(v);
          if (r !== null && /^-?[\d.]+$/.test(r.trim()))
            set("line_height_ratio", f32(parseFloat(r)));
          else if (r !== null && /^-?[\d.]+%$/.test(r.trim()))
            set("line_height_ratio", f32(parseFloat(r) / 100));
          else {
            const p = px(v);
            set("line_height", p === null ? null : f32(p));
          }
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
        case "inset-inline-start": case "inset-inline-end":
        case "inset-block-start": case "inset-block-end": {
          const side = d.property === "inset-inline-start" ? "left"
            : d.property === "inset-inline-end" ? "right"
            : d.property === "inset-block-start" ? "top"
            : d.property === "inset-block-end" ? "bottom" : d.property;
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
  // unknownClasses remainder is owned by the frontend loss
  // (convert/tailwind-unknown after resolveUnknownClasses); a second
  // wf2 loss per node was double counting the same token.
  return out.join(" ");
}

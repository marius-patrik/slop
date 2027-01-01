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

export type Wf1Ref = { module: string; name: string };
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
    knownComponents: Set<string> | ComponentResolver): EmittedComponent {
  const fn = findComponentFn(mod, comp.name);
  const losses: Loss[] = [];
  const wf1Refs: Wf1Ref[] = [];
  const structName = structNameFor(comp);
  if (!fn || fn.k !== "fn") {
    losses.push({ tier: "T2", construct: "wf2/component-not-found",
      file: mod.id, line: comp.line, message: `component ${comp.name} body not found` });
    return { id: comp.id, name: comp.name, module: mod.id,
      rustModule: modulePath(mod.id), structName,
      code: `pub struct ${structName} { pub props: Value, ` +
        `pub state: Rc<RefCell<Vec<Value>>> }\nimpl ${structName} { ` +
        `pub fn new(props: Value) -> Self { Self::new_with_state(props, None) } ` +
        `pub fn new_with_state(props: Value, existing: Option<crate::ChildEntry>) ` +
        `-> Self { ${structName} { props, state: existing.map(|e| e.0) ` +
        `.unwrap_or_else(|| Rc::new(RefCell::new(vec![]))) } } ` +
        `pub fn render(&mut self) -> Node { Node::new(Kind::Custom) } }`,
      losses, wf1Refs,
      handlers: [], effects: 0, stateSlots: 0 };
  }

  const imports = new Map<string, { source: string; resolved: string | null;
    kind: string; imported: string }>();
  for (const imp of mod.imports) for (const b of imp.bindings)
    if (!b.typeOnly) imports.set(b.local,
      { source: imp.source, resolved: imp.resolved, kind: imp.kind,
        imported: b.imported });

  const handlers: HandlerDef[] = [];
  const localFns = new Map<string, Expr>();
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
   * closure bindings in the captures map (self is unavailable there). */
  const neededLocalClosures = (root: Expr): Set<string> => {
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
    return needed;
  };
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
      out.push(`${rustIdent("__captures")}.borrow_mut().insert(` +
        `${rustStr("__local:" + name)}.to_string(), ${rustIdent(name)}.clone());`);
    }
    return out;
  };
  const extraCaptures = (free: Set<string>, c: EmitCtx): string[] => {
    const out: string[] = [];
    for (const name of free)
      if (localFns.has(name))
        for (const n of referencedLocals(localFns.get(name)!, c.env))
          if (!out.includes(n)) out.push(n);
    return out;
  };
  const snapshotCode = (key: string, names: string[], c: EmitCtx) =>
    names.length && c.captureStore
      ? names.map((n) => `${c.captureStore}.borrow_mut().insert(` +
          `${rustStr(key + ":" + n)}.to_string(), ${rustIdent(n)}.clone());`)
          .join(" ")
      : "";
  const callName = (name: string, argsRust: string, c: EmitCtx) => {
    if (!c.inMethod || !localFns.has(name)) return null;
    if (c.inClosure && c.captureStore)
      // `self` cannot be captured by a 'static Value closure; local fns
      // are bound as closures in the captures map at method entry.
      return `${c.captureStore}.borrow().get(${rustStr("__local:" + name)})` +
        `.cloned().unwrap_or(Value::Undefined).call(&[${argsRust}])`;
    const names = referencedLocals(localFns.get(name)!, c.env);
    const caps = names.length
      ? `std::collections::HashMap::from([${names.map((n) =>
          `(${rustStr(n)}.to_string(), ${rustIdent(n)}.clone())`).join(", ")}])`
      : "std::collections::HashMap::new()";
    return `self.local_${snake(name)}(&[${argsRust}], &${caps})`;
  };
  let inNew = false;
  const resolveName = (name: string, ctx: EmitCtx): string | null => {
    if (setterNames.has(name)) {
      const slot = setterNames.get(name)!;
      if (inNew) return `host(${rustStr("setState:" + slot)})`;
      return `{ let __st = self.state.clone(); Value::func(move |args: &[Value]| { ` +
        `let mut __s = __st.borrow_mut(); let __v = args.get(0).cloned()` +
        `.unwrap_or(Value::Undefined); __s[${slot}] = match &__v { ` +
        `Value::Func(f) => f(&[__s[${slot}].clone()]), _ => __v.clone() }; Value::Undefined }) }`;
    }
    if (stateNames.has(name))
      return inNew ? `__inits.borrow()[${stateNames.get(name)}].clone()`
        : `self.state.borrow()[${stateNames.get(name)}].clone()`;
    const imp = imports.get(name);
    if (!imp) return null;
    if (imp.resolved) {
      wf1Refs.push({ module: imp.resolved, name: imp.imported });
      return `Value::func(|args: &[Value]| crate::wf1::${modulePath(imp.resolved)}::` +
        `${snake(imp.imported === "default" ? "default" : imp.imported)}(args))`;
    }
    ctx.loss("T1", "wf2/host-binding",
      `${name} from '${imp.source}' needs a host binding`);
    return `host(${rustStr(imp.source + "." + imp.imported)})`;
  };

  const ctx = new EmitCtx({
    resolveName, callName, extraCaptures,
    jsx: (e, c) => `Value::Node(std::boxed::Box::new(${emitJsx(e, c)}))`,
    hookDecl: (pattern, hook, c) => emitHookDecl(pattern, hook, c),
    hookStmt: (hook, c) => emitHookStmt(hook, c),
  });
  ctx.file = mod.id; ctx.line = comp.line; ctx.losses = losses;
  ctx.returnKind = "node";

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
          `let mut ${rustIdent(valName)} = self.state.borrow()[${slot}].clone();`);
        if (setName) lines.push(
          `let mut ${rustIdent(setName)} = ${resolveName(setName, c)};`);
        return lines.join("\n");
      }
      case "useRef": {
        stateInits[slot] = { init: arg0, kind: "useRef" };
        if (pattern.k === "name") {
          stateNames.set(pattern.name, slot); c.env.add(pattern.name);
          return `let mut ${rustIdent(pattern.name)} = self.state.borrow()[${slot}].clone();`;
        }
        return emitPatternBind(pattern, `self.state.borrow()[${slot}].clone()`, c);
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
      case "useContext": case "useSyncExternalStore":
      case "useTransition": case "useDeferredValue":
      case "useImperativeHandle": case "useOptimistic":
      case "useActionState": case "useDebugValue":
      case "useInsertionEffect": {
        stateInits[slot] = { kind: "none" };
        c.loss("T1", `wf2/hook-${snake(hook.name)}`,
          `${hook.name} provided by host binding; value may be Undefined`);
        const v = hook.name === "useDeferredValue" && arg0
          ? emitExpr(arg0, c) : `host(${rustStr(hook.name)}).call(&[])`;
        return emitPatternBind(pattern, v, c);
      }
      default: {
        // Custom hook: ordinary call through wf1/host resolution.
        stateInits[slot] = { kind: "none" };
        const callee = resolveName(hook.name, c) ?? `host(${rustStr(hook.name)})`;
        if (!imports.has(hook.name))
          c.loss("T1", "wf2/custom-hook-host",
            `custom hook ${hook.name} resolved via host/wf1 binding`);
        const args = hook.args.map((a) => emitExpr(a.expr, c)).join(", ");
        if (hook.name === "useTranslation")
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
    const tag = typeof e.tag === "string" ? e.tag
      : e.tag.k === "member" && e.tag.object.k === "name"
        ? `${e.tag.object.name}.${e.tag.name}` : null;
    if (!tag) {
      c.loss("T2", "wf2/jsx-dynamic-tag", "dynamic JSX tag not emitted");
      return `Node::new(Kind::Custom)`;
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
      : `(${emitExpr(ch, c)}).to_node()`);
    const childVec = `vec![${children.join(", ")}]`;
    // Spread props merged into node attrs at runtime; a spread `children`
    // key becomes node children when no explicit children were written.
    const spreadCode = spreadProps.map((sp) =>
      `if let Value::Object(__m) = &(${sp}) { ` +
      `for (__k, __v) in __m.borrow().iter() { ` +
      `if __k == "children" { if __n.children.is_empty() { ` +
      `__n.children = __v.to_node().children; } } ` +
      `else if __k != "className" && __k != "style" { ` +
      `__n.attrs.insert(__k.clone(), __v.to_json()); } } } `).join("");

    if (/^[A-Z]/.test(tag) || tag.includes(".")) {
      const imp = imports.get(tag) ?? imports.get(tag.split(".")[0]!);
      if (imp?.source === "lucide-react") {
        return wrap(`{ let mut __n = Node::new(Kind::Icon); ` +
          `__n.attrs.insert("icon".to_string(), serde_json::json!(${rustStr(tag)})); ` +
          `__n.attrs.insert("name".to_string(), serde_json::json!(${rustStr(tag)})); ` +
          `${styleCode(e, c, "__n")} __n }`);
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
            `__m.borrow().iter() { __props.set_member(__k, __v.clone()); } } `).join("") +
          propPairs.map((pp) => {
            const m = pp.match(/^\("([^"]+)", (.+)\)$/s)!;
            return `__props.set_member(${rustStr(m[1]!)}, ${m[2]}); `;
          }).join("") +
          `__props.set_member("children", Value::arr(${childVec}` +
          `.into_iter().map(|n| Value::Node(Box::new(n))).collect())); __props }`;
        const keyCode = keyExpr
          ? `Some((${keyExpr}).to_js_string())` : "None";
        return `{ let (__key, __existing) = ` +
          `crate::child_entry(${rustStr(resolved.id)}, ${keyCode}); ` +
          `let mut __child = crate::components::${modulePath(resolved.module)}::` +
          `${resolved.structName}::new_with_state(${propsCode}, __existing); ` +
          `crate::store_child_entry(__key, ` +
          `(__child.state.clone(), __child.child_states.clone())); ` +
          `let mut __n = __child.render(); ` +
          `__n.attrs.insert("component".to_string(), serde_json::json!(${rustStr(tag)})); ` +
          (keyExpr ? `__n.key = Some((${keyExpr}).to_js_string()); ` : "") +
          `${styleCode(e, c, "__n")} __n }`;
      }
      // Semantic host components with exact element equivalents.
      const hostKind = imp?.source === "react" &&
          (["Fragment", "Suspense", "StrictMode"].includes(imp.imported) ||
           ["React.Fragment", "React.Suspense", "React.StrictMode"]
             .includes(tag))
        ? "Fragment"
        : imp?.source === "@hugeicons/react" ? "Icon"
        : imp?.source === "motion/react" && imp.imported === "AnimatePresence"
          ? "Fragment"
        : imp?.source === "motion/react" && tag.startsWith("motion.")
          ? (KIND_MAP[tag.slice(7)] ?? "Box") : null;
      if (hostKind) {
        if (imp?.imported === "Suspense" || tag === "React.Suspense")
          c.loss("T1", "wf2/suspense-fallback",
            "Suspense children rendered; fallback prop not emitted");
        if (imp?.source === "motion/react")
          c.loss("T1", "wf2/motion-animation",
            `<${tag}> rendered as plain element; animation props not emitted`);
        return `{ let mut __n = Node::new(Kind::${hostKind}); ` +
          `__n.attrs.insert("component".to_string(), serde_json::json!(${rustStr(tag)})); ` +
          `__n.children = ${childVec}; ${spreadCode}` +
          attrs.map((a) => `__n.attrs.insert${a};`).join(" ") +
          (handlerList.length ? ` __n.handlers = vec![${handlerList.join(", ")}];` : "") +
          ` ${styleCode(e, c, "__n")} __n }`;
      }
      const classified = knownComponents instanceof Set ? null
        : knownComponents.classifyTag(mod, tag);
      if (classified === "icon-factory") {
        c.loss("T1", "wf2/animated-icon-static",
          `<${tag}> is an icon-factory component; rendered as static Icon node, animation not emitted`);
        return `{ let mut __n = Node::new(Kind::Icon); ` +
          `__n.attrs.insert("icon".to_string(), serde_json::json!(${rustStr(tag)})); ` +
          `__n.attrs.insert("name".to_string(), serde_json::json!(${rustStr(tag)})); ` +
          `__n.children = ${childVec}; ${spreadCode}` +
          attrs.map((a) => `__n.attrs.insert${a};`).join(" ") +
          ` ${styleCode(e, c, "__n")} __n }`;
      }
      if (classified === "dynamic")
        c.loss("T1", "wf2/dynamic-component",
          `<${tag}> is a dynamic component value; placeholder Custom node with props/children preserved`);
      else
      c.loss("T1", "wf2/child-component-not-emitted",
        knownComponents instanceof Set
          ? `<${tag}> not in emitted component set; placeholder Custom node with props in attrs`
          : knownComponents.reason(mod, tag) +
            `; placeholder Custom node with props in attrs`);
      const kind = imp?.source.startsWith("@base-ui/")
          && /button/i.test(tag) ? "Button" : "Custom";
      return `{ let mut __n = Node::new(Kind::${kind}); ` +
        `__n.attrs.insert("component".to_string(), serde_json::json!(${rustStr(tag)})); ` +
        `__n.attrs.insert("name".to_string(), serde_json::json!(${rustStr(tag)})); ` +
        `__n.children = ${childVec}; ${spreadCode}` +
        attrs.map((a) => `__n.attrs.insert${a};`).join(" ") +
        (handlerList.length ? ` __n.handlers = vec![${handlerList.join(", ")}];` : "") +
        ` ${styleCode(e, c, "__n")} __n }`;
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
      ` ${styleCode(e, c, "__n")} __n }`);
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
  const initCtx = new EmitCtx({ resolveName });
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
    else inits.push(s.init ? emitExpr(s.init, initCtx) : "Value::Undefined");
  }

  inNew = false;
  // ---- handler + effect methods ----
  const methodFor = (id: string, fnExpr: Expr, captured: string[],
      isEffect: boolean): string => {
    const mctx = new EmitCtx({ resolveName, callName, extraCaptures,
      jsx: (e, c) => `Value::Node(std::boxed::Box::new(${emitJsx(e, c)}))`,
      hookDecl: (p, h, c) => emitHookDecl(p, h, c),
      hookStmt: (h, c) => emitHookStmt(h, c) });
    mctx.file = mod.id; mctx.line = comp.line; mctx.losses = losses;
    mctx.returnKind = "value"; mctx.inMethod = true;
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
      binds.push(`let mut ${rustIdent(name)} = self.captures.borrow()` +
        `.get(${rustStr(id + ":" + name)}).cloned()` +
        `.unwrap_or(Value::Undefined);`);
    }
    for (const [n, slot] of stateNames) {
      if (mctx.env.has(n)) continue;
      mctx.env.add(n);
      binds.push(`let mut ${rustIdent(n)} = self.state.borrow()[${slot}].clone();`);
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
    binds.push(...localClosureBinds(mctx, neededLocalClosures(fnExpr)));
    let body: string;
    if (fnExpr.k === "fn") {
      fnExpr.params.forEach((p, i) => {
        binds.push(emitPatternBind(p.pattern,
          i === 0 ? "event.clone()" : "Value::Undefined", mctx));
      });
      body = fnExpr.exprBody
        ? `return ${emitExpr(fnExpr.exprBody, mctx)};`
        : emitStmts(fnExpr.body, mctx);
    } else if (fnExpr.k === "name" && localFns.has(fnExpr.name)) {
      body = `return ${callName(fnExpr.name, "event.clone()", mctx)};`;
    } else {
      body = `return ${emitExpr(fnExpr, mctx)};`;
    }
    return `fn ${id}(&mut self, event: Value) -> Value {\n${binds.join("\n")}\n` +
      `${body}\nValue::Undefined\n}`;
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
    const mctx = new EmitCtx({ resolveName, callName, extraCaptures,
      jsx: (e, c) => `Value::Node(std::boxed::Box::new(${emitJsx(e, c)}))`,
      hookDecl: (p, h, c) => emitHookDecl(p, h, c),
      hookStmt: (h, c) => emitHookStmt(h, c) });
    mctx.file = mod.id; mctx.line = comp.line; mctx.losses = losses;
    mctx.returnKind = "value"; mctx.inMethod = true;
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
      binds.push(`let mut ${rustIdent(n)} = self.state.borrow()[${slot}].clone();`);
    }
    for (const n of setterNames.keys()) {
      mctx.env.add(n);
      binds.push(`let mut ${rustIdent(n)} = ${resolveName(n, mctx)};`);
    }
    binds.push(...localClosureBinds(mctx, neededLocalClosures(fnExpr)));
    let body = "";
    if (fnExpr.k === "fn") {
      fnExpr.params.forEach((p, i) => binds.push(emitPatternBind(p.pattern,
        `args.get(${i}).cloned().unwrap_or(Value::Undefined)`, mctx)));
      body = fnExpr.exprBody
        ? `return ${emitExpr(fnExpr.exprBody, mctx)};`
        : emitStmts(fnExpr.body, mctx);
    }
    return `fn local_${snake(name)}(&self, args: &[Value], ` +
      `__caps: &std::collections::HashMap<String, Value>) -> Value {\n` +
      `${binds.join("\n")}\n${body}\nValue::Undefined\n}`;
    });
    if (doneHandlers.size + doneEffects.size === before) break;
  }
  const dispatchArms = handlers.map((h) =>
    `${rustStr(h.id)} => { self.${h.id}(event); }`).join("\n");
  const effectArms = effects.map((ef) =>
    `${ef.index} => { self.effect_${ef.index}(Value::Undefined); }`).join("\n");

  const code = `// ${comp.id} (line ${comp.line}) — emitted by Workflow 2, do not edit.

pub struct ${structName} {
    pub props: Value,
    pub state: Rc<RefCell<Vec<Value>>>,
    /// Render-local captures snapshotted per handler/effect at
    /// registration: key "<handler-or-effect-id>:<name>".
    pub captures: Rc<RefCell<std::collections::HashMap<String, Value>>>,
    effect_deps: Vec<Option<Value>>,
    pending_effects: RefCell<Vec<(usize, Value)>>,
    /// Child component state keyed by tree path (component id + key prop
    /// or render ordinal), so child hooks persist across parent renders.
    pub child_states: crate::ChildStates,
    child_ordinals: std::rc::Rc<std::cell::RefCell<
        std::collections::HashMap<String, usize>>>,
    instance_id: u64,
}

impl ${structName} {
    pub fn new(props: Value) -> Self { Self::new_with_state(props, None) }
    pub fn new_with_state(props: Value,
        existing: Option<crate::ChildEntry>) -> Self {
        if let Some((state, child_states)) = existing {
            if state.borrow().len() == ${inits.length} {
                return ${structName} { props, state,
                    captures: Rc::new(RefCell::new(
                        std::collections::HashMap::new())),
                    effect_deps: vec![None; ${effects.length}],
                    pending_effects: RefCell::new(Vec::new()),
                    child_states,
                    child_ordinals: Default::default(),
                    instance_id: crate::next_instance_id() };
            }
        }
        ${initPropsBind}
        let __inits: Rc<RefCell<Vec<Value>>> =
            Rc::new(RefCell::new(vec![Value::Undefined; ${inits.length}]));
        ${inits.map((v, i) => `__inits.borrow_mut()[${i}] = ${v};`).join("\n        ")}
        ${structName} { props, state: __inits,
            captures: Rc::new(RefCell::new(std::collections::HashMap::new())),
            effect_deps: vec![None; ${effects.length}],
            pending_effects: RefCell::new(Vec::new()),
            child_states: crate::ChildStates::default(),
            child_ordinals: Default::default(),
            instance_id: crate::next_instance_id() }
    }
    fn register_effect(&self, index: usize, deps: Value) {
        self.pending_effects.borrow_mut().push((index, deps));
    }
    pub fn render(&mut self) -> Node {
        crate::push_child_context(self.instance_id,
            self.child_states.clone(), self.child_ordinals.clone());
        let __n = self.render_inner();
        crate::pop_child_context();
        __n
    }
    fn render_inner(&mut self) -> Node {
        self.child_ordinals.borrow_mut().clear();
        let mut ${rustIdent("__captures")} = self.captures.clone();
        ${propsBind}
        ${renderBody}
        Node::new(Kind::Fragment)
    }
    pub fn dispatch(&mut self, handler: &str, event: Value) {
        crate::push_child_context(self.instance_id,
            self.child_states.clone(), self.child_ordinals.clone());
        self.dispatch_inner(handler, event);
        crate::pop_child_context();
    }
    fn dispatch_inner(&mut self, handler: &str, event: Value) {
        match handler {
            ${dispatchArms}
            _ => {}
        }
    }
    pub fn handler_ids(&self) -> Vec<&'static str> {
        vec![${handlers.map((h) => rustStr(h.id)).join(", ")}]
    }
    /// Run effects whose deps changed since last render (layout+passive
    /// together for now; ordering split is a named loss at integration).
    pub fn run_effects(&mut self) {
        crate::push_child_context(self.instance_id,
            self.child_states.clone(), self.child_ordinals.clone());
        self.run_effects_inner();
        crate::pop_child_context();
    }
    fn run_effects_inner(&mut self) {
        let pending = std::mem::take(&mut *self.pending_effects.borrow_mut());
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

function styleCode(e: Extract<Expr, { k: "jsx" }>, ctx: EmitCtx,
    node: string): string {
  if (!e.style) return "";
  const out: string[] = [];
  const f32 = (n: number): string | null => !Number.isFinite(n) ? null
    : Number.isInteger(n) ? `${n}.0` : `${n}`;
  const px = (raw: string): number | null => {
    let v = raw.trim();
    const vm = v.match(/^var\(--([\w-]+)\)$/);
    if (vm) { const t = THEME_DARK[vm[1]!]; if (!t) return null; v = t.trim(); }
    const calc = v.match(/^calc\((.+) - ([\d.]+)px\)$/);
    if (calc) { const base = px(calc[1]!.trim()); return base === null ? null : base - parseFloat(calc[2]!); }
    const m = v.match(/^(-?[\d.]+)(px|rem|em)?$/);
    if (!m) return null;
    const n = parseFloat(m[1]!);
    const out = m[2] === "rem" || m[2] === "em" ? n * 16 : n;
    return Number.isFinite(out) ? out : null;
  };
  const length = (v: string): string | null => {
    if (v === "auto") return "Length::Auto";
    if (v.endsWith("%")) {
      const f = f32(parseFloat(v));
      return f === null ? null : `Length::Percent(${f})`;
    }
    const p = px(v);
    const f = p === null ? null : f32(p);
    return f === null ? null : `Length::Px(${f})`;
  };
  const color = (raw: string): string | null => {
    // Resolve CSS variables against DockFlow dark theme defaults, then
    // oklch/rgb/hex/named to actual RGBA (fidelity bar: no var() strings
    // in emitted styles). Light palette/conditional bundles: named loss
    // via the unresolved path below when a token is unknown.
    let v = raw.trim();
    const varM = v.match(/^var\(--([\w-]+)\)$/);
    if (varM) {
      const t = THEME_DARK[varM[1]!];
      if (!t) return null;
      v = t.trim();
    }
    const mix = v.match(/^color-mix\(in (?:oklab|oklch|srgb), (.+) ([\d.]+)%, transparent\)$/);
    if (mix) {
      const inner = color(mix[1]!.trim());
      if (!inner) return null;
      const a = Math.round(255 * parseFloat(mix[2]!) / 100);
      return inner.replace(/a: \d+/, `a: ${a}`);
    }
    if (v === "transparent") return "Color { r: 0, g: 0, b: 0, a: 0 }";
    if (v === "white") return "Color { r: 255, g: 255, b: 255, a: 255 }";
    if (v === "black") return "Color { r: 0, g: 0, b: 0, a: 255 }";
    const hex = v.match(/^#([0-9a-fA-F]{3,8})$/);
    if (hex) {
      let h = hex[1]!;
      if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
      if (h.length === 6) h += "ff";
      if (h.length !== 8) return null;
      const n = parseInt(h, 16);
      return `Color { r: ${(n >>> 24) & 255}, g: ${(n >>> 16) & 255}, b: ${(n >>> 8) & 255}, a: ${n & 255} }`;
    }
    const rgb = v.match(/^rgba?\(([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)(?:[,/ ]+([\d.]+%?))?\)$/);
    if (rgb) {
      const a = rgb[4] === undefined ? 255
        : rgb[4].endsWith("%") ? Math.round(255 * parseFloat(rgb[4]) / 100)
        : Math.round(255 * parseFloat(rgb[4]));
      return `Color { r: ${Math.round(+rgb[1]!)}, g: ${Math.round(+rgb[2]!)}, b: ${Math.round(+rgb[3]!)}, a: ${a} }`;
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
      return `Color { r: ${r}, g: ${g}, b: ${b}, a: ${a} }`;
    }
    return null;
  };
  const edges = (v: string): string | null => {
    const parts = v.split(/\s+/).map(px);
    if (parts.some((p) => p === null)) return null;
    const [t, r = t, b = t, l = r] = parts as number[];
    const fs = [t, r, b, l].map(f32);
    if (fs.some((x) => x === null)) return null;
    return `Edges { top: ${fs[0]}, right: ${fs[1]}, bottom: ${fs[2]}, left: ${fs[3]} }`;
  };
  // Merge per-side padding/margin into the Edges fields (closes the
  // padding-left/right/top/bottom + margin-* style-property losses).
  const decls = [...e.style.decls];
  for (const base of ["padding", "margin"] as const) {
    const sides = ["top", "right", "bottom", "left"] as const;
    const sideDecls = sides.map((side) =>
      decls.find((d) => d.property === `${base}-${side}`));
    if (sideDecls.some(Boolean)) {
      const baseDecl = decls.find((d) => d.property === base);
      const basePx = baseDecl ? (baseDecl.value.split(/\s+/).map(px)) : [0];
      const vals = sides.map((side, i) => {
        const sd = sideDecls[i];
        if (sd) return px(sd.value);
        const b = basePx.length === 1 ? basePx[0]
          : basePx.length === 2 ? basePx[i % 2]
          : basePx.length === 4 ? basePx[i] : basePx[0];
        return b ?? 0;
      });
      if (vals.every((x) => x !== null)) {
        for (let i = decls.length - 1; i >= 0; i--)
          if (decls[i]!.property === base ||
              sides.some((side) => decls[i]!.property === `${base}-${side}`))
            decls.splice(i, 1);
        decls.push({ property: base,
          value: vals.map((x) => `${x}px`).join(" ") });
      }
    }
  }
  for (const d of decls) {
    const v = d.value;
    const set = (field: string, val: string | null) => {
      if (val === null) {
        ctx.loss("T1", "wf2/style-value",
          `style ${d.property}: ${v} not mapped to surface Style`);
      } else out.push(`${node}.style.${field} = Some(${val});`);
    };
    switch (d.property) {
      case "display": set("display", rustStr(v) + ".to_string()"); break;
      case "flex-direction": set("flex_direction", rustStr(v) + ".to_string()"); break;
      case "gap": case "row-gap": case "column-gap":
        set("gap", px(v) === null ? null : f32(px(v)!)); break;
      case "padding": set("padding", edges(v)); break;
      case "margin": set("margin", edges(v)); break;
      case "width": set("width", length(v)); break;
      case "height": set("height", length(v)); break;
      case "min-width": set("min_width", length(v)); break;
      case "min-height": set("min_height", length(v)); break;
      case "max-width": set("max_width", length(v)); break;
      case "max-height": set("max_height", length(v)); break;
      case "flex-grow": set("flex_grow", f32(parseFloat(v))); break;
      case "flex-shrink": set("flex_shrink", f32(parseFloat(v))); break;
      case "flex": {
        const g = v.split(/\s+/)[0];
        if (g && !isNaN(parseFloat(g))) set("flex_grow", f32(parseFloat(g)));
        break;
      }
      case "align-items": set("align_items", rustStr(v) + ".to_string()"); break;
      case "justify-content": set("justify_content", rustStr(v) + ".to_string()"); break;
      case "background": case "background-color":
        set("background", color(v)); break;
      case "color": set("color", color(v)); break;
      case "border-width": case "border-top-width":
        set("border_width", px(v) === null ? null : f32(px(v)!)); break;
      case "border-color": set("border_color", color(v)); break;
      case "border-radius": set("border_radius", px(v) === null ? null : f32(px(v)!)); break;
      case "font-size": set("font_size", px(v) === null ? null : f32(px(v)!)); break;
      case "font-weight": {
        const w = parseInt(v);
        set("font_weight", isNaN(w) ? null : String(w));
        break;
      }
      case "opacity": set("opacity", f32(parseFloat(v))); break;
      case "overflow": case "overflow-x": case "overflow-y":
        set("overflow", rustStr(v) + ".to_string()"); break;
      case "position": set("position", rustStr(v) + ".to_string()"); break;
      case "z-index": {
        const z = parseInt(v);
        set("z_index", Number.isFinite(z) && /^-?\d+$/.test(v.trim())
          ? String(z) : null);
        break;
      }
      case "box-shadow": set("shadow", rustStr(v) + ".to_string()"); break;
      case "cursor": set("cursor", rustStr(v) + ".to_string()"); break;
      default:
        ctx.loss("T1", "wf2/style-property",
          `style property ${d.property} has no surface Style field`);
    }
  }
  if (e.style.variantDecls.length)
    ctx.loss("T1", "wf2/style-variants",
      `${e.style.variantDecls.length} variant style decls ` +
      `(${[...new Set(e.style.variantDecls.map((x) => x.variant))].join(",")}) ` +
      `not emitted into Style.variants yet`);
  if (e.style.unknownClasses.length)
    ctx.loss("T1", "wf2/unknown-classes",
      `unknown classes preserved as loss: ${e.style.unknownClasses.join(" ")}`);
  if (e.style.classExpr)
    ctx.loss("T1", "wf2/dynamic-class",
      "dynamic className not resolved at emission; static decls only");
  return out.join(" ");
}

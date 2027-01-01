// Workflow 2 component layer: TSX component IR -> Rust struct + render
// method producing a surface-node tree. Generic expr/stmt emission lives in
// expr.ts (shared-core candidate); this file is the component-specific
// layer: props, hook state slots, handlers, effects, JSX -> Node, child
// components, wf1 function calls by module path.
import type { ComponentIndex, Expr, Loss, Module, Pattern } from "../ir";
import {
  EmitCtx, emitExpr, emitPatternBind, emitStmts, freeNames, pascal, patternNames,
  rustIdent, rustStr, snake,
} from "../aot/expr";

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
type EffectDef = { index: number; fn: Expr; deps?: Expr; layout: boolean };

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
  for (const s of mod.body) {
    if (s.k === "fnDecl" && s.name === name) return s.fn;
    if (s.k === "var") for (const d of s.decls)
      if (d.pattern.k === "name" && d.pattern.name === name && d.init?.k === "fn")
        return d.init;
    if (s.k === "export" && name === "default" && s.default?.k === "fn")
      return s.default;
  }
  return null;
}

export function emitComponent(mod: Module, comp: ComponentIndex,
    knownComponents: Set<string>): EmittedComponent {
  const fn = findComponentFn(mod, comp.name);
  const losses: Loss[] = [];
  const wf1Refs: Wf1Ref[] = [];
  const structName = pascal(comp.name === "default"
    ? mod.id.split("/").pop()!.replace(/\..*$/, "") : comp.name);
  if (!fn || fn.k !== "fn") {
    losses.push({ tier: "T2", construct: "wf2/component-not-found",
      file: mod.id, line: comp.line, message: `component ${comp.name} body not found` });
    return { id: comp.id, name: comp.name, module: mod.id,
      rustModule: modulePath(mod.id), structName,
      code: `pub struct ${structName};`, losses, wf1Refs,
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
  const callName = (name: string, argsRust: string, c: EmitCtx) =>
    c.inMethod && localFns.has(name)
      ? `self.local_${snake(name)}(&[${argsRust}])` : null;
  const effects: EffectDef[] = [];
  const stateInits: { init?: Expr; kind: string }[] = [];
  const stateNames = new Map<string, number>();   // value name -> slot
  const setterNames = new Map<string, number>();  // setter name -> slot
  let hookSlot = 0;

  let inNew = false;
  const resolveName = (name: string, ctx: EmitCtx): string | null => {
    if (setterNames.has(name)) {
      const slot = setterNames.get(name)!;
      if (inNew) return `host(${rustStr("setState:" + slot)})`;
      return `{ let __st = self.state.clone(); Value::func(move |args: &[Value]| { ` +
        `let mut __s = __st.borrow_mut(); let __v = args.get(0).cloned()` +
        `.unwrap_or(Value::Undefined); __s[${slot}] = match &__v { ` +
        `Value::Func(f) => f(&[__s[${slot}].clone()]), _ => __v }; Value::Undefined }) }`;
    }
    if (stateNames.has(name))
      return inNew ? `__inits[${stateNames.get(name)}].clone()`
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
    resolveName, callName,
    jsx: (e, c) => `Value::Node(Box::new(${emitJsx(e, c)}))`,
    hookDecl: (pattern, hook, c) => emitHookDecl(pattern, hook, c),
    hookStmt: (hook, c) => emitHookStmt(hook, c),
  });
  ctx.file = mod.id; ctx.line = comp.line; ctx.losses = losses;
  ctx.returnKind = "node";

  function emitHookDecl(pattern: Pattern, hook: Extract<Expr, { k: "hook" }>,
      c: EmitCtx): string | null {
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
    if (hook.name === "useEffect" || hook.name === "useLayoutEffect") {
      const index = effects.length;
      effects.push({ index, fn: hook.args[0]?.expr ?? { k: "undef" },
        deps: hook.args[1]?.expr, layout: hook.name === "useLayoutEffect" });
      const deps = hook.args[1]?.expr
        ? emitExpr(hook.args[1].expr, c) : "Value::Undefined";
      return `self.register_effect(${index}, ${deps});`;
    }
    return null; // other bare hooks: generic expression path
  }

  function emitJsx(e: Extract<Expr, { k: "jsx" }>, c: EmitCtx): string {
    const tag = typeof e.tag === "string" ? e.tag : null;
    if (!tag) {
      c.loss("T2", "wf2/jsx-dynamic-tag", "dynamic JSX tag not emitted");
      return `Node::new(Kind::Custom)`;
    }
    const attrs: string[] = [];
    const handlerList: string[] = [];
    let keyExpr: string | null = null;
    let spreadProps: string | null = null;
    const propPairs: string[] = [];
    for (const a of e.attrs) {
      if ("spread" in a) {
        spreadProps = emitExpr(a.spread, c);
        c.loss("T1", "wf2/jsx-spread", "spread props merged into attrs/props object");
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
        handlers.push({ id, fn: fnExpr, captured: [...c.env] });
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

    if (/^[A-Z]/.test(tag) || tag.includes(".")) {
      const imp = imports.get(tag);
      if (imp?.source === "lucide-react") {
        return `{ let mut __n = Node::new(Kind::Icon); ` +
          `__n.attrs.insert("icon".to_string(), serde_json::json!(${rustStr(tag)})); ` +
          `__n.attrs.insert("name".to_string(), serde_json::json!(${rustStr(tag)})); ` +
          `${styleCode(e, c, "__n")} __n }`;
      }
      const childId = imp?.resolved ? `${imp.resolved}#${imp.imported}` : null;
      if (childId && knownComponents.has(childId)) {
        const propsObj = `Value::obj(vec![${propPairs.join(", ")}` +
          `${propPairs.length ? ", " : ""}("children", Value::arr(${childVec}` +
          `.into_iter().map(|n| Value::Node(Box::new(n))).collect()))])`;
        return `crate::components::${modulePath(imp!.resolved!)}::` +
          `${pascal(imp!.imported === "default" ? tag : imp!.imported)}` +
          `::new(${propsObj}).render()`;
      }
      c.loss("T1", "wf2/child-component-not-emitted",
        `<${tag}> not in emitted component set; placeholder Custom node with props in attrs`);
      return `{ let mut __n = Node::new(Kind::Custom); ` +
        `__n.attrs.insert("component".to_string(), serde_json::json!(${rustStr(tag)})); ` +
        `__n.attrs.insert("name".to_string(), serde_json::json!(${rustStr(tag)})); ` +
        attrs.map((a) => `__n.attrs.insert${a};`).join(" ") +
        ` __n.children = ${childVec}; ${styleCode(e, c, "__n")} __n }`;
    }

    const decls = e.style?.decls ?? [];
    const flexDir = decls.find((d) => d.property === "flex-direction")?.value;
    const display = decls.find((d) => d.property === "display")?.value;
    const kind = KIND_MAP[tag] ??
      (display === "flex" ? (flexDir === "column" ? "Col" : "Row")
        : display === "grid" ? "Grid" : "Box");
    return `{ let mut __n = Node::new(Kind::${kind}); ` +
      `__n.attrs.insert("tag".to_string(), serde_json::json!(${rustStr(tag)})); ` +
      attrs.map((a) => `__n.attrs.insert${a};`).join(" ") +
      (keyExpr ? ` __n.key = Some((${keyExpr}).to_js_string());` : "") +
      (handlerList.length ? ` __n.handlers = vec![${handlerList.join(", ")}];` : "") +
      ` __n.children = ${childVec}; ${styleCode(e, c, "__n")} __n }`;
  }

  // ---- render body ----
  const propsPattern = fn.params[0]?.pattern;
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
    const mctx = new EmitCtx({ resolveName, callName,
      jsx: (e, c) => `Value::Node(Box::new(${emitJsx(e, c)}))`,
      hookDecl: (p, h, c) => emitHookDecl(p, h, c),
      hookStmt: (h, c) => emitHookStmt(h, c) });
    mctx.file = mod.id; mctx.line = comp.line; mctx.losses = losses;
    mctx.returnKind = "value"; mctx.inMethod = true;
    const binds: string[] = [];
    if (propsPattern)
      binds.push(emitPatternBind(propsPattern, "self.props.clone()", mctx));
    const referenced = new Set<string>();
    freeNames(fnExpr, new Set(), referenced);
    for (const name of captured) {
      if (!referenced.has(name) && !stateNames.has(name)
          && !setterNames.has(name)) continue;
      if (mctx.env.has(name)) continue;
      if (stateNames.has(name)) {
        mctx.env.add(name);
        binds.push(`let mut ${rustIdent(name)} = self.state.borrow()[${stateNames.get(name)}].clone();`);
      } else if (setterNames.has(name)) {
        mctx.env.add(name);
        binds.push(`let mut ${rustIdent(name)} = ${resolveName(name, mctx)};`);
      } else if (!imports.has(name)) {
        mctx.env.add(name);
        binds.push(`let mut ${rustIdent(name)} = Value::Undefined;`);
        mctx.loss("T1", "wf2/handler-capture",
          `${isEffect ? "effect" : "handler"} capture '${name}' is a render local; ` +
          `not persisted on struct, bound Undefined`);
      }
    }
    let body: string;
    if (fnExpr.k === "fn") {
      fnExpr.params.forEach((p, i) => {
        binds.push(emitPatternBind(p.pattern,
          i === 0 ? "event.clone()" : "Value::Undefined", mctx));
      });
      body = fnExpr.exprBody
        ? `return ${emitExpr(fnExpr.exprBody, mctx)};`
        : emitStmts(fnExpr.body, mctx);
    } else {
      body = `return ${emitExpr(fnExpr, mctx)};`;
    }
    return `fn ${id}(&mut self, event: Value) -> Value {\n${binds.join("\n")}\n` +
      `${body}\nValue::Undefined\n}`;
  };

  const handlerMethods = handlers.map((h) => methodFor(h.id, h.fn, h.captured, false));
  const localMethods = [...localFns].map(([name, fnExpr]) => {
    const mctx = new EmitCtx({ resolveName, callName,
      jsx: (e, c) => `Value::Node(Box::new(${emitJsx(e, c)}))`,
      hookDecl: (p, h, c) => emitHookDecl(p, h, c),
      hookStmt: (h, c) => emitHookStmt(h, c) });
    mctx.file = mod.id; mctx.line = comp.line; mctx.losses = losses;
    mctx.returnKind = "value"; mctx.inMethod = true;
    const binds: string[] = [];
    if (propsPattern)
      binds.push(emitPatternBind(propsPattern, "self.props.clone()", mctx));
    for (const [n, slot] of stateNames) {
      mctx.env.add(n);
      binds.push(`let mut ${rustIdent(n)} = self.state.borrow()[${slot}].clone();`);
    }
    for (const n of setterNames.keys()) {
      mctx.env.add(n);
      binds.push(`let mut ${rustIdent(n)} = ${resolveName(n, mctx)};`);
    }
    let body = "";
    if (fnExpr.k === "fn") {
      fnExpr.params.forEach((p, i) => binds.push(emitPatternBind(p.pattern,
        `args.get(${i}).cloned().unwrap_or(Value::Undefined)`, mctx)));
      body = fnExpr.exprBody
        ? `return ${emitExpr(fnExpr.exprBody, mctx)};`
        : emitStmts(fnExpr.body, mctx);
    }
    return `fn local_${snake(name)}(&mut self, args: &[Value]) -> Value {\n` +
      `${binds.join("\n")}\n${body}\nValue::Undefined\n}`;
  });
  const effectMethods = effects.map((ef) =>
    methodFor(`effect_${ef.index}`, ef.fn, [...ctx.env], true));
  const dispatchArms = handlers.map((h) =>
    `${rustStr(h.id)} => { self.${h.id}(event); }`).join("\n");
  const effectArms = effects.map((ef) =>
    `${ef.index} => { self.effect_${ef.index}(Value::Undefined); }`).join("\n");

  const code = `// ${comp.id} (line ${comp.line}) — emitted by Workflow 2, do not edit.

pub struct ${structName} {
    pub props: Value,
    pub state: Rc<RefCell<Vec<Value>>>,
    effect_deps: Vec<Option<Value>>,
    pending_effects: Vec<(usize, Value)>,
}

impl ${structName} {
    pub fn new(props: Value) -> Self {
        ${initPropsBind}
        let mut __inits: Vec<Value> = vec![Value::Undefined; ${inits.length}];
        ${inits.map((v, i) => `__inits[${i}] = ${v};`).join("\n        ")}
        ${structName} { props, state: Rc::new(RefCell::new(__inits)),
            effect_deps: vec![None; ${effects.length}], pending_effects: Vec::new() }
    }
    fn register_effect(&mut self, index: usize, deps: Value) {
        self.pending_effects.push((index, deps));
    }
    pub fn render(&mut self) -> Node {
        ${propsBind}
        ${renderBody}
        Node::new(Kind::Fragment)
    }
    pub fn dispatch(&mut self, handler: &str, event: Value) {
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
        let pending = std::mem::take(&mut self.pending_effects);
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
  const f32 = (n: number) => Number.isInteger(n) ? `${n}.0` : `${n}`;
  const px = (v: string): number | null => {
    const m = v.match(/^(-?[\d.]+)(px|rem|em)?$/);
    if (!m) return null;
    const n = parseFloat(m[1]!);
    return m[2] === "rem" || m[2] === "em" ? n * 16 : n;
  };
  const length = (v: string): string | null => {
    if (v === "auto") return "Length::Auto";
    if (v.endsWith("%")) return `Length::Percent(${f32(parseFloat(v))})`;
    const p = px(v);
    return p === null ? null : `Length::Px(${f32(p)})`;
  };
  const color = (v: string): string | null => {
    const m = v.match(/^#([0-9a-fA-F]{6})$/);
    if (!m) return null;
    const n = parseInt(m[1]!, 16);
    return `Color { r: ${(n >> 16) & 255}, g: ${(n >> 8) & 255}, b: ${n & 255}, a: 255 }`;
  };
  const edges = (v: string): string | null => {
    const parts = v.split(/\s+/).map(px);
    if (parts.some((p) => p === null)) return null;
    const [t, r = t, b = t, l = r] = parts as number[];
    return `Edges { top: ${f32(t)}, right: ${f32(r)}, bottom: ${f32(b)}, left: ${f32(l)} }`;
  };
  for (const d of e.style.decls) {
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
      case "z-index": set("z_index", v); break;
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

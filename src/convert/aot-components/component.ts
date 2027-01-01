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
import { THEME_DARK } from "./theme";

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

// Style emission: IR decls -> surface Style assignments (fidelity bar:
// Rune identical to React, ratatui as close as possible). Every declaration
// either maps to a typed Style field, resolves through theme vars/calc to an
// actual value, is a CSS no-op (inherit on inherited props, none/auto where
// that is the default), or is carried verbatim in Style.extra for surfaces
// to name-drop. Variant decls emit into Style.variants layers. Nothing is
// silently dropped; unresolvable values are named wf2/style-value losses.
function styleCode(e: Extract<Expr, { k: "jsx" }>, ctx: EmitCtx,
    node: string): string {
  if (!e.style) return "";
  const out: string[] = [];
  const f32 = (n: number) => Number.isInteger(n) ? `${n}.0` : `${n}`;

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
      const themed = THEME_DARK[name];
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
      if (vs.some((x) => x.percent !== 0)) return null;
      const pxs = vs.map((x) => x.px);
      const r = name === "max" ? Math.max(...pxs)
        : name === "min" ? Math.min(...pxs)
        : name === "clamp" ? Math.min(Math.max(pxs[1]!, pxs[0]!), pxs[2]!)
        : Math.round(pxs[0]! / (pxs[1] || 1)) * (pxs[1] || 1);
      return { px: r, percent: 0 };
    }
    // tokenise: numbers with units, operators, parens
    const toks = v.match(/-?[\d.]+(?:px|rem|em|%|vh|vw|ch)?|[()+\-*/]/g);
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
      const m = t?.match(/^(-?[\d.]+)(px|rem|em|%|vh|vw|ch)?$/);
      if (!m) return null;
      pos++;
      const n = parseFloat(m[1]!);
      switch (m[2]) {
        case "%": return { px: 0, percent: n };
        case "rem": case "em": return { px: n * 16, percent: 0 };
        case "vh": case "vw": case "ch": return null; // handled by length()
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
    if (v === "currentColor") return "Color::current()";
    const mix = v.match(/^color-mix\(in (?:oklab|oklch|srgb), (.+?) ([\d.]+%?)(?:, (.+))?\)$/s);
    if (mix) {
      const inner = color(mix[1]!.trim());
      if (!inner) return null;
      const frac = mix[2]!.endsWith("%")
        ? parseFloat(mix[2]!) / 100 : parseFloat(mix[2]!);
      const a = Math.round(255 * Math.min(1, Math.max(0, frac)));
      return inner.replace(/a: \d+/, `a: ${a}`);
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
    const parts = v.split(/\s+/).map(px);
    if (parts.some((p) => p === null)) return null;
    const [t, r = t, b = t, l = r] = parts as number[];
    return `Edges { top: ${f32(t)}, right: ${f32(r)}, bottom: ${f32(b)}, left: ${f32(l)} }`;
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
        const basePx = baseDecl ? baseDecl.value.split(/\s+/).map(px) : [0];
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
      const set = (field: string, val: string | null) => {
        if (val === null) {
          ctx.loss("T1", "wf2/style-value",
            `style ${d.property}: ${v} not mapped to surface Style`);
        } else sink.push(`${target}.${field} = Some(${val});`);
      };
      const str = (field: string) => set(field, rustStr(v) + ".to_string()");
      const extra = () => sink.push(
        `${target}.extra.insert(${rustStr(d.property)}.to_string(), ` +
        `${rustStr(v)}.to_string());`);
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
        case "background-color": set("background", color(v)); break;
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
        case "opacity": set("opacity", f32(parseFloat(v))); break;
        case "overflow": case "overflow-x": case "overflow-y":
          str("overflow"); break;
        case "position": str("position"); break;
        case "top": case "right": case "bottom": case "left":
        case "inset-inline-start": case "inset-inline-end": {
          const side = d.property === "inset-inline-start" ? "left"
            : d.property === "inset-inline-end" ? "right" : d.property;
          const len = v === "auto" ? null : length(v);
          if (v !== "auto" && len === null) {
            ctx.loss("T1", "wf2/style-value",
              `style ${d.property}: ${v} not mapped to surface Style`);
          } else if (len) {
            sink.push(`${target}.inset.get_or_insert_with(Default::default)` +
              `.${side} = Some(${len});`);
          }
          break;
        }
        case "inset": {
          const parts = v.split(/\s+/);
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
          sink.push(`${target}.extra.insert(${rustStr(d.property)}.to_string(), ` +
            `${rustStr(v)}.to_string());`);
          break;
        case "animation": str("animation"); break;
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
  if (e.style.unknownClasses.length)
    ctx.loss("T1", "wf2/unknown-classes",
      `unknown classes preserved as loss: ${e.style.unknownClasses.join(" ")}`);
  if (e.style.classExpr)
    ctx.loss("T1", "wf2/dynamic-class",
      "dynamic className not resolved at emission; static decls only");
  return out.join(" ");
}

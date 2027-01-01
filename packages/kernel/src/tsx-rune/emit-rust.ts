// Rune IR -> Rust. The generated file is self-contained (no crates): a
// small RuneNode/RuneEvent runtime, one props struct + component struct
// per TSX component, render() returning the node tree, dispatch() routing
// named events to handler methods, and the file's pure TypeScript
// functions emitted by the existing TypeScript->Rust preset.
// Name resolution is strict: an identifier that is not a prop, state,
// derived value, local, parameter, pure function, registered Rust
// function, or known global is a T2 refusal, so the emitter never
// silently produces Rust that cannot compile for that reason.
import { Losses } from "../loss";
import {
  RT, type RuneComponent, type RuneExpr, type RuneInterface, type RuneNode,
  type RuneProp, type RunePureFn, type RuneStmt, type RuneType,
  type RustFnRegistry,
} from "./ir";

export type EmitInput = {
  components: RuneComponent[];
  interfaces: RuneInterface[];
  pureFunctions: RunePureFn[];
  moduleConsts: { name: string; type: RuneType; init: RuneExpr }[];
  imports: Map<string, string>;
  registry: RustFnRegistry;
  losses: Losses;
};

const RUST_KEYWORDS = new Set([
  "as", "async", "await", "box", "break", "const", "continue", "crate",
  "dyn", "else", "enum", "extern", "false", "fn", "for", "if", "impl",
  "in", "let", "loop", "match", "mod", "move", "mut", "pub", "ref",
  "return", "self", "static", "struct", "super", "trait", "true", "type",
  "unsafe", "use", "where", "while",
]);
export function snake(name: string): string {
  const s = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/-/g, "_")
    .toLowerCase();
  return RUST_KEYWORDS.has(s) ? `${s}_` : s;
}
const rustStr = (s: string) => JSON.stringify(s);
const isCopy = (t?: RuneType): boolean =>
  !t || t.kind === "number" || t.kind === "boolean" || t.kind === "void" ||
  t.kind === "fn" || (t.kind === "option" && isCopy(t.of));

type Binding = {
  rust: string; type?: RuneType;
  kind: "prop" | "state" | "derived" | "local" | "param" | "event" | "const" | "ref" | "setter" | "props" | "handler";
  /** for setter bindings: the state field name */
  stateName?: string;
};
type Val = { code: string; type?: RuneType };

class Emitter {
  losses: Losses;
  components = new Map<string, RuneComponent>();
  interfaces = new Map<string, RuneInterface>();
  pureFns = new Map<string, RunePureFn>();
  consts = new Map<string, RuneType>();
  referencedInterfaces = new Set<string>();

  constructor(public input: EmitInput) {
    this.losses = input.losses;
    for (const c of input.components) this.components.set(c.name, c);
    for (const i of input.interfaces) this.interfaces.set(i.name, i);
    for (const f of input.pureFunctions) this.pureFns.set(f.name, f);
    for (const c of input.moduleConsts) this.consts.set(c.name, c.type);
  }
  t1(construct: string, message: string) {
    if (!this.losses.entries.some((e) => e.tier === "T1" && e.construct === construct && e.message === message))
      this.losses.t1(construct, message);
  }
  t2(construct: string, message: string) {
    if (!this.losses.entries.some((e) => e.tier === "T2" && e.construct === construct && e.message === message))
      this.losses.t2(construct, message);
  }

  rustType(t: RuneType | undefined, optional = false): string {
    if (!t) return "String";
    let base: string;
    switch (t.kind) {
      case "number": base = "f64"; break;
      case "string": base = "String"; break;
      case "boolean": base = "bool"; break;
      case "void": base = "()"; break;
      case "node": base = "RuneNode"; break;
      case "array": base = `Vec<${this.rustType(t.of)}>`; break;
      case "option": return `Option<${this.rustType(t.of)}>`;
      case "named": {
        if (t.name === "__event") { base = "RuneEvent"; break; }
        if (!this.interfaces.has(t.name))
          this.t2("tsx-rune/unknown-type", `type "${t.name}" is not an interface declared in this file`);
        else this.referencedInterfaces.add(t.name);
        base = t.name;
        break;
      }
      case "fn": {
        const params = t.params.map((p) => this.rustType(p)).join(", ");
        base = t.ret.kind === "void" ? `fn(${params})` : `fn(${params}) -> ${this.rustType(t.ret)}`;
        break;
      }
    }
    return optional ? `Option<${base}>` : base;
  }
  /** field type for a prop/interface field: optional -> Option, unless a
   *  default exists (still Option in the struct; default applied on read) */
  fieldType(t: RuneType, optional: boolean): string {
    if (t.kind === "option") return this.rustType(t);
    return optional ? `Option<${this.rustType(t)}>` : this.rustType(t);
  }
  defaultable(t: RuneType, optional: boolean): boolean {
    if (optional) return true;
    switch (t.kind) {
      case "fn": return false;
      case "named": return this.interfaces.has(t.name);
      case "array": return true;
      case "option": return true;
      default: return true;
    }
  }

  emit(): string {
    const parts: string[] = [HEADER, RUNTIME];
    // components first pass so referenced interfaces are known
    const compCode = this.input.components.map((c) => this.emitComponent(c));
    for (const iface of this.input.interfaces) {
      const usedAsPropsOnly = this.input.components.some((c) =>
        c.props.length && iface.fields.length === c.props.length &&
        iface.fields.every((f, i) => f.name === c.props[i]!.name)) &&
        !this.referencedInterfaces.has(iface.name);
      if (!usedAsPropsOnly) parts.push(this.emitInterface(iface));
    }
    const pureCode = this.emitPure();
    if (pureCode) parts.push(pureCode);
    parts.push(...compCode);
    return parts.join("\n\n") + "\n";
  }

  emitInterface(iface: RuneInterface): string {
    const fields = iface.fields.map((f) =>
      `    pub ${snake(f.name)}: ${this.fieldType(f.type, f.optional)},`).join("\n");
    const canDefault = iface.fields.every((f) => this.defaultable(f.type, f.optional));
    const canPartialEq = iface.fields.every((f) => f.type.kind !== "node");
    const derives = ["Clone", "Debug", ...(canPartialEq ? ["PartialEq"] : []),
      ...(canDefault ? ["Default"] : [])].join(", ");
    return `#[derive(${derives})]\npub struct ${iface.name} {\n${fields}\n}`;
  }

  // ----- pure functions + module consts -----
  emitPure(): string {
    const parts: string[] = [];
    const pseudo: RuneComponent = { name: "<module>", exported: false,
      isDefault: false, props: [], state: [], derived: [], handlers: [],
      view: { kind: "fragment", children: [] } };
    for (const c of this.input.moduleConsts) {
      const scope = new Map<string, Binding>();
      for (const [name, type] of this.consts)
        scope.set(name, { rust: name, type, kind: "const" });
      const v = this.expr(c.init, scope, pseudo, "pure", c.type);
      const rustT = c.type.kind === "string" ? "&str"
        : c.type.kind === "array" ? `&[${this.rustType(c.type.of)}]`
        : this.rustType(c.type);
      const code = c.type.kind === "string" && c.init.kind === "string"
        ? rustStr(c.init.value)
        : c.type.kind === "array"
          ? `&[${c.init.kind === "array" ? c.init.items.map((i) => this.expr(i.expr, scope, pseudo, "pure", c.type.kind === "array" ? c.type.of : undefined).code).join(", ") : ""}]`
          : v.code;
      parts.push(`pub const ${c.name}: ${rustT} = ${code};`);
    }
    for (const fn of this.input.pureFunctions) {
      const comp: RuneComponent = { ...pseudo, name: fn.name };
      const scope = new Map<string, Binding>();
      for (const [name, type] of this.consts)
        scope.set(name, { rust: type.kind === "string" ? `${name}.to_string()`
          : type.kind === "array" ? `${name}.to_vec()` : name, type, kind: "const" });
      for (const param of fn.params)
        scope.set(param.name, { rust: snake(param.name), type: param.type, kind: "param" });
      const ret = fn.ret ?? RT.void;
      const body = this.stmts(fn.body, scope, comp, 1, "pure", ret);
      const params = fn.params.map((param) =>
        `${snake(param.name)}: ${this.rustType(param.type)}`).join(", ");
      const retCode = ret.kind === "void" ? "" : ` -> ${this.rustType(ret)}`;
      parts.push(`${fn.exported ? "pub " : ""}fn ${fn.name}(${params})${retCode} {\n${body}\n}`);
    }
    return parts.length
      ? `// ----- pure functions / module consts -----\n${parts.join("\n\n")}` : "";
  }

  // ----- component -----
  emitComponent(comp: RuneComponent): string {
    const propsName = `${comp.name}Props`;
    const propFields = comp.props.map((p) =>
      `    pub ${snake(p.name)}: ${this.fieldType(p.type, p.optional)},`).join("\n");
    const canDefault = comp.props.every((p) => this.defaultable(p.type, p.optional));
    const derives = ["Clone", "Debug", ...(canDefault ? ["Default"] : [])].join(", ");
    const propsStruct = `#[derive(${derives})]\npub struct ${propsName} {\n${propFields}\n}`;

    // resolve state types: annotation, else inferred from the initializer
    const resolvedState = new Map<string, RuneType>();
    {
      const probeScope = this.baseScope(comp, "props", resolvedState);
      for (const s of comp.state) {
        const t = s.type ?? this.expr(s.init, probeScope, comp, "render").type ?? RT.string;
        resolvedState.set(s.name, t);
        const b = probeScope.get(s.name);
        if (b) b.type = t;
        const setter = probeScope.get(s.setter);
        if (setter) setter.type = t;
      }
    }
    const stateFields = comp.state.map((s) =>
      `    ${snake(s.name)}: ${this.rustType(resolvedState.get(s.name))},`).join("\n");
    const struct = `pub struct ${comp.name} {\n    props: ${propsName},${stateFields ? "\n" + stateFields : ""}\n}`;

    // scope for new(): props read as props.x
    const newScope = this.baseScope(comp, "props", resolvedState);
    const stateLets = comp.state.map((s) => {
      const init = this.expr(s.init, newScope, comp, "render", resolvedState.get(s.name));
      return `        let ${snake(s.name)}: ${this.rustType(resolvedState.get(s.name))} = ${this.coerce(init, resolvedState.get(s.name))};`;
    }).join("\n");
    const stateFieldsInit = comp.state.map((s) => snake(s.name)).join(", ");
    const newFn = `    pub fn new(props: ${propsName}) -> Self {\n${stateLets ? stateLets + "\n" : ""}        Self { props${stateFieldsInit ? ", " + stateFieldsInit : ""} }\n    }`;

    // collect event handlers from the view (inline arrows become methods)
    const extraHandlers: { dispatchName: string; method: string; body: RuneStmt[];
      params: { name: string; type?: RuneType }[] }[] = [];
    const dispatchArms: { name: string; call: string }[] = [];
    let counter = 0;
    const handlerMemo = new Map<RuneExpr, string>();
    const handlerFor = (eventName: string, handler: RuneExpr): string => {
      const memo = handlerMemo.get(handler);
      if (memo) return memo;
      const result = handlerForInner(eventName, handler);
      handlerMemo.set(handler, result);
      return result;
    };
    const handlerForInner = (eventName: string, handler: RuneExpr): string => {
      if (handler.kind === "name") {
        const named = comp.handlers.find((h) => h.name === handler.name);
        if (named) {
          if (!dispatchArms.some((a) => a.name === handler.name))
            dispatchArms.push({ name: handler.name,
              call: `self.${snake(handler.name)}(event)` });
          return handler.name;
        }
        const prop = comp.props.find((p) => p.name === handler.name);
        if (prop && (prop.type.kind === "fn" ||
            (prop.type.kind === "option" && prop.type.of.kind === "fn"))) {
          if (!dispatchArms.some((a) => a.name === handler.name))
            dispatchArms.push({ name: handler.name,
              call: this.propFnCall(comp, prop, "event") });
          return handler.name;
        }
        this.t2("tsx-rune/unknown-handler",
          `${eventName}={${handler.name}} in ${comp.name}: "${handler.name}" is not a handler or callback prop of this component`);
        return handler.name;
      }
      if (handler.kind === "member" && handler.object.kind === "name" &&
          handler.object.name === comp.propsName) {
        const prop = comp.props.find((p) => p.name === handler.name);
        if (prop) {
          if (!dispatchArms.some((a) => a.name === handler.name))
            dispatchArms.push({ name: handler.name,
              call: this.propFnCall(comp, prop, "event") });
          return handler.name;
        }
      }
      if (handler.kind === "arrow") {
        const method = `${snake(eventName)}_${counter++}`;
        extraHandlers.push({ dispatchName: method, method,
          params: handler.params,
          body: Array.isArray(handler.body) ? handler.body
            : [{ kind: "expr", expr: handler.body }] });
        dispatchArms.push({ name: method, call: `self.${method}(event)` });
        return method;
      }
      this.t2("tsx-rune/event-handler",
        `${eventName} handler in ${comp.name} must be a handler name, callback prop, or arrow function`);
      return "unsupported";
    };
    this.collectHandlers(comp.view, handlerFor);

    // render
    const renderScope = this.baseScope(comp, "self.props", resolvedState);
    const derivedLets = comp.derived.map((d) => {
      const v = this.expr(d.init, renderScope, comp, "render");
      renderScope.set(d.name, { rust: snake(d.name), type: d.type ?? v.type, kind: "derived" });
      const ann = d.type ? `: ${this.rustType(d.type)}` : "";
      return `        let ${snake(d.name)}${ann} = ${this.coerce(v, d.type)};`;
    }).join("\n");
    const viewCode = this.node(comp.view, renderScope, comp, handlerFor);
    const renderFn = `    #[allow(unused_variables)]\n    pub fn render(&self) -> RuneNode {\n${derivedLets ? derivedLets + "\n" : ""}        ${viewCode}\n    }`;

    // dispatch
    const arms = dispatchArms.map((a) =>
      `            ${rustStr(a.name)} => { ${a.call}; true }`).join("\n");
    const dispatchFn = `    #[allow(unused_variables)]\n    pub fn dispatch(&mut self, handler: &str, event: RuneEvent) -> bool {\n        match handler {\n${arms ? arms + "\n" : ""}            _ => false,\n        }\n    }`;

    // handler methods (declared + inline)
    const methods: string[] = [];
    const emitHandler = (name: string, params: { name: string; type?: RuneType }[],
                         body: RuneStmt[]) => {
      const scope = this.baseScope(comp, "self.props", resolvedState);
      // derived values recomputed for handlers that read them
      const dLets: string[] = [];
      for (const d of comp.derived) {
        const v = this.expr(d.init, scope, comp, "handler");
        scope.set(d.name, { rust: snake(d.name), type: d.type ?? v.type, kind: "derived" });
        dLets.push(`        let ${snake(d.name)} = ${this.coerce(v, d.type)};`);
      }
      const eventParam = params[0];
      if (eventParam)
        scope.set(eventParam.name, { rust: "event", type: RT.named("__event"), kind: "event" });
      for (const p of params.slice(1))
        scope.set(p.name, { rust: snake(p.name), type: p.type, kind: "param" });
      const bodyCode = this.stmts(body, scope, comp, 2);
      const extraParams = params.slice(1).map((p) =>
        `, ${snake(p.name)}: ${this.rustType(p.type)}`).join("");
      methods.push(`    #[allow(unused_variables)]\n    pub fn ${snake(name)}(&mut self, event: RuneEvent${extraParams}) {\n${dLets.length ? dLets.join("\n") + "\n" : ""}${bodyCode ? bodyCode + "\n" : ""}    }`);
    };
    for (const h of comp.handlers) emitHandler(h.name, h.params, h.body);
    for (const h of extraHandlers) emitHandler(h.method, h.params, h.body);

    return [propsStruct, struct,
      `impl ${comp.name} {\n${[newFn, renderFn, dispatchFn, ...methods].join("\n\n")}\n}`,
    ].join("\n\n");
  }

  propFnCall(comp: RuneComponent, prop: RuneProp, eventVar: string): string {
    const fnType = prop.type.kind === "fn" ? prop.type
      : prop.type.kind === "option" && prop.type.of.kind === "fn" ? prop.type.of
      : undefined;
    const args = (fnType?.params ?? []).map((p) =>
      p.kind === "string" ? `${eventVar}.value.clone()`
      : p.kind === "boolean" ? `${eventVar}.checked`
      : p.kind === "named" && p.name === "__event" ? `${eventVar}.clone()`
      : "Default::default()").join(", ");
    const field = `self.props.${snake(prop.name)}`;
    void comp;
    if (prop.type.kind === "option" || prop.optional)
      return `if let Some(__f) = ${field} { __f(${args}); }`;
    return `(${field})(${args})`;
  }

  collectHandlers(node: RuneNode, handlerFor: (e: string, h: RuneExpr) => string) {
    switch (node.kind) {
      case "element": case "component":
        for (const ev of node.events) handlerFor(ev.name, ev.handler);
        for (const c of node.children) this.collectHandlers(c, handlerFor);
        break;
      case "conditional":
        this.collectHandlers(node.then, handlerFor);
        if (node.else) this.collectHandlers(node.else, handlerFor);
        break;
      case "list": this.collectHandlers(node.body, handlerFor); break;
      case "fragment":
        for (const c of node.children) this.collectHandlers(c, handlerFor);
        break;
      default: break;
    }
  }

  /** bindings for props/state/setters/consts; propsBase is "props" in
   *  new() and "self.props" elsewhere */
  baseScope(comp: RuneComponent, propsBase: string,
            resolvedState: Map<string, RuneType> = new Map()): Map<string, Binding> {
    const scope = new Map<string, Binding>();
    for (const [name, type] of this.consts)
      scope.set(name, { rust: type.kind === "string" ? `${name}.to_string()`
        : type.kind === "array" ? `${name}.to_vec()` : name, type, kind: "const" });
    for (const p of comp.props) {
      const field = `${propsBase}.${snake(p.name)}`;
      if (p.default) {
        // default applied on read; the default expr is emitted in the
        // caller's scope lazily via a placeholder replaced below
        scope.set(p.name, { rust: field, type: p.type, kind: "prop" });
      } else if (p.optional && p.type.kind !== "option") {
        scope.set(p.name, { rust: field, type: RT.option(p.type), kind: "prop" });
      } else {
        scope.set(p.name, { rust: field, type: p.type, kind: "prop" });
      }
    }
    if (comp.propsName)
      scope.set(comp.propsName, { rust: propsBase, kind: "props" });
    for (const h of comp.handlers)
      scope.set(h.name, { rust: snake(h.name), kind: "handler" });
    for (const s of comp.state) {
      const type = resolvedState.get(s.name) ?? s.type;
      scope.set(s.name, { rust: `self.${snake(s.name)}`, type,
        kind: s.ref ? "ref" : "state" });
      if (s.setter)
        scope.set(s.setter, { rust: snake(s.setter), type,
          kind: "setter", stateName: s.name });
    }
    return scope;
  }

  /** Apply a prop default: called when a defaulted prop is read. The
   *  default expression is emitted with an empty-ish scope (literals and
   *  module consts / pure fns only in practice). */
  propRead(comp: RuneComponent, prop: RuneProp, fieldCode: string,
           scope: Map<string, Binding>): Val {
    if (!prop.default) return { code: fieldCode, type: prop.optional && prop.type.kind !== "option" ? RT.option(prop.type) : prop.type };
    const def = this.expr(prop.default, scope, comp, "render");
    return { code: `(${fieldCode}.clone().unwrap_or(${this.coerce(def, prop.type)}))`, type: prop.type };
  }

  coerce(v: Val, target?: RuneType): string {
    if (!target) return v.code;
    if (target.kind === "option" && v.type && v.type.kind !== "option" &&
        v.code !== "None")
      return `Some(${v.code})`;
    if (target.kind === "string" && v.type?.kind === "number")
      return `format!("{}", ${v.code})`;
    if (target.kind === "number" && v.type?.kind === "string") {
      this.t1("tsx-rune/coerce", "string coerced to number via parse (NaN on failure, like Number())");
      return `(${v.code}).trim().parse::<f64>().unwrap_or(f64::NAN)`;
    }
    return v.code;
  }

  truthy(v: Val): string {
    switch (v.type?.kind) {
      case "boolean": return v.code;
      case "number": return `(${v.code} != 0.0 && !(${v.code}).is_nan())`;
      case "string": return `(!${v.code}.is_empty())`;
      case "option": return `(${v.code}.is_some())`;
      case "array": return "true"; // [] is truthy in JS
      case "node": return "true";
      default: return v.code; // assumed bool; unknown types already T2'd
    }
  }
  stringify(v: Val): string {
    switch (v.type?.kind) {
      case "string": return v.code;
      case "number": case "boolean": return `format!("{}", ${v.code})`;
      case "option": return `(${v.code}.map(|__v| format!("{}", __v)).unwrap_or_default())`;
      case "array":
        this.t2("tsx-rune/array-text", "array rendered/converted as text is not in the subset (use .join(...) or .map(...))");
        return `format!("{:?}", ${v.code})`;
      default: return `format!("{}", ${v.code})`;
    }
  }

  // ----- statements -----
  stmts(stmts: RuneStmt[], scope: Map<string, Binding>,
        comp: RuneComponent, indentLevel: number,
        ctx: "handler" | "pure" = "handler", retType?: RuneType): string {
    const pad = "    ".repeat(indentLevel);
    const out: string[] = [];
    for (const s of stmts) {
      switch (s.kind) {
        case "let": {
          const v = s.init ? this.expr(s.init, scope, comp, ctx, s.type)
            : { code: "Default::default()", type: s.type };
          scope.set(s.name, { rust: snake(s.name), type: s.type ?? v.type, kind: "local" });
          const ann = s.type ? `: ${this.rustType(s.type)}` : "";
          out.push(`${pad}let ${s.mutable ? "mut " : ""}${snake(s.name)}${ann} = ${this.coerce(v, s.type)};`);
          break;
        }
        case "assign": {
          const target = this.assignTarget(s.target, scope, comp, ctx);
          const v = this.expr(s.value, scope, comp, ctx);
          if (s.op === "=") out.push(`${pad}${target} = ${v.code};`);
          else if (s.op === "+=" && v.type?.kind === "string")
            out.push(`${pad}${target}.push_str(&${v.code});`);
          else out.push(`${pad}${target} ${s.op} ${v.code};`);
          break;
        }
        case "expr": {
          const v = this.expr(s.expr, scope, comp, ctx);
          out.push(v.type?.kind === "void" || v.code.startsWith("{")
            ? `${pad}${v.code};` : `${pad}let _ = ${v.code};`);
          break;
        }
        case "if": {
          const cond = this.truthy(this.expr(s.cond, scope, comp, ctx));
          const then = this.stmts(s.then, new Map(scope), comp, indentLevel + 1, ctx, retType);
          let code = `${pad}if ${cond} {\n${then}\n${pad}}`;
          if (s.else?.length) {
            const els = this.stmts(s.else, new Map(scope), comp, indentLevel + 1, ctx, retType);
            code += ` else {\n${els}\n${pad}}`;
          }
          out.push(code);
          break;
        }
        case "forOf": {
          const iter = this.expr(s.iter, scope, comp, ctx);
          const elem = iter.type?.kind === "array" ? iter.type.of : undefined;
          const inner = new Map(scope);
          inner.set(s.name, { rust: snake(s.name), type: elem, kind: "local" });
          const body = this.stmts(s.body, inner, comp, indentLevel + 1, ctx, retType);
          out.push(`${pad}for ${snake(s.name)} in ${iter.code} {\n${body}\n${pad}}`);
          break;
        }
        case "return": {
          if (retType && s.value) {
            const v = this.expr(s.value, scope, comp, ctx, retType);
            out.push(`${pad}return ${this.coerce(v, retType)};`);
          } else {
            if (s.value) {
              const v = this.expr(s.value, scope, comp, ctx);
              out.push(`${pad}let _ = ${v.code};`);
            }
            out.push(retType ? `${pad}return Default::default();` : `${pad}return;`);
          }
          break;
        }
        case "while": {
          const cond = this.truthy(this.expr(s.cond, scope, comp, ctx));
          const body = this.stmts(s.body, new Map(scope), comp, indentLevel + 1, ctx, retType);
          out.push(`${pad}while ${cond} {\n${body}\n${pad}}`);
          break;
        }
        case "forC": {
          const inner = new Map(scope);
          const init = s.init ? this.stmts([s.init], inner, comp, indentLevel, ctx, retType) : "";
          const cond = s.cond ? this.truthy(this.expr(s.cond, inner, comp, ctx)) : "true";
          const body = this.stmts(s.body, new Map(inner), comp, indentLevel + 1, ctx, retType);
          const step = s.step ? this.stmts([s.step], inner, comp, indentLevel + 1, ctx, retType) : "";
          out.push(`${init ? init + "\n" : ""}${pad}while ${cond} {\n${body}${step ? "\n" + step : ""}\n${pad}}`);
          break;
        }
        case "break": out.push(`${pad}break;`); break;
        case "continue": out.push(`${pad}continue;`); break;
        case "unsupported":
          out.push(`${pad}// unsupported (${s.construct}): ${s.source.replace(/\n/g, " ").slice(0, 80)}`);
          break;
      }
    }
    return out.join("\n");
  }

  assignTarget(target: RuneExpr, scope: Map<string, Binding>, comp: RuneComponent, ctx: "handler" | "pure"): string {
    if (target.kind === "name") {
      const b = scope.get(target.name);
      if (!b) {
        this.t2("tsx-rune/unknown-name", `assignment to unknown name "${target.name}" in ${comp.name}`);
        return snake(target.name);
      }
      if (b.kind === "state")
        this.t2("tsx-rune/state-assign", `direct assignment to state "${target.name}"; use its setter`);
      if (b.kind === "prop" || b.kind === "derived")
        this.t2("tsx-rune/readonly-assign", `assignment to read-only "${target.name}" in ${comp.name}`);
      return b.rust;
    }
    if (target.kind === "member") {
      if (target.object.kind === "name") {
        const b = scope.get(target.object.name);
        if (b?.kind === "ref" && target.name === "current") return b.rust;
      }
      const obj = this.expr(target.object, scope, comp, ctx);
      return `${obj.code}.${snake(target.name)}`;
    }
    if (target.kind === "index") {
      const obj = this.expr(target.object, scope, comp, ctx);
      const idx = this.expr(target.index, scope, comp, ctx);
      return `${obj.code}[(${idx.code}) as usize]`;
    }
    this.t2("tsx-rune/assign-target", "unsupported assignment target");
    return "_unsupported";
  }

  // ----- expressions -----
  expr(e: RuneExpr, scope: Map<string, Binding>, comp: RuneComponent,
       ctx: "render" | "handler" | "pure", expected?: RuneType): Val {
    switch (e.kind) {
      case "number":
        return { code: Number.isInteger(e.value) ? `${e.value}.0` : String(e.value), type: RT.number };
      case "string": return { code: `${rustStr(e.value)}.to_string()`, type: RT.string };
      case "boolean": return { code: String(e.value), type: RT.boolean };
      case "null": return { code: "None", type: RT.option(RT.string) };
      case "template": {
        const fmt = e.parts.map((p) =>
          typeof p === "string" ? p.replace(/\{/g, "{{").replace(/\}/g, "}}") : "{}").join("");
        const args = e.parts.filter((p) => typeof p !== "string")
          .map((p) => this.expr(p as RuneExpr, scope, comp, ctx).code);
        return { code: args.length
          ? `format!(${rustStr(fmt)}, ${args.join(", ")})`
          : `${rustStr(fmt)}.to_string()`, type: RT.string };
      }
      case "array": {
        const elemExpected = expected?.kind === "array" ? expected.of : undefined;
        const items = e.items.map((i) => ({
          spread: i.spread,
          val: this.expr(i.expr, scope, comp, ctx,
            i.spread ? (elemExpected ? RT.array(elemExpected) : undefined) : elemExpected),
        }));
        const elemType = elemExpected
          ?? items.find((i) => !i.spread)?.val.type
          ?? (items[0]?.val.type?.kind === "array" ? items[0].val.type.of : undefined)
          ?? RT.string;
        if (!items.some((i) => i.spread))
          return { code: `vec![${items.map((i) => i.val.code).join(", ")}]`,
            type: RT.array(elemType) };
        const steps = items.map((i) => i.spread
          ? `__v.extend(${i.val.code});`
          : `__v.push(${this.coerce(i.val, elemType)});`).join(" ");
        return { code: `{ let mut __v: Vec<${this.rustType(elemType)}> = Vec::new(); ${steps} __v }`,
          type: RT.array(elemType) };
      }
      case "name": return this.nameExpr(e.name, scope, comp);
      case "member": return this.memberExpr(e, scope, comp, ctx);
      case "index": {
        const obj = this.expr(e.object, scope, comp, ctx);
        const idx = this.expr(e.index, scope, comp, ctx);
        if (obj.type?.kind === "array") {
          this.t1("tsx-rune/index-bounds", "array index panics out of bounds in Rust where JS returns undefined");
          const code = `${obj.code}[(${idx.code}) as usize]`;
          return { code: isCopy(obj.type.of) ? code : `${code}.clone()`, type: obj.type.of };
        }
        if (obj.type?.kind === "string") {
          this.t1("tsx-rune/string-index", "string index is by char in Rust, UTF-16 code unit in JS");
          return { code: `${obj.code}.chars().nth((${idx.code}) as usize).map(|c| c.to_string()).unwrap_or_default()`,
            type: RT.string };
        }
        this.t2("tsx-rune/index", `indexing a ${obj.type?.kind ?? "unknown"} value is not in the subset`);
        return { code: "Default::default()", type: undefined };
      }
      case "unary": {
        const v = this.expr(e.expr, scope, comp, ctx);
        if (e.op === "!") return { code: `(!${this.truthy(v)})`, type: RT.boolean };
        return { code: `(-${v.code})`, type: RT.number };
      }
      case "binary": return this.binaryExpr(e, scope, comp, ctx);
      case "ternary": {
        const cond = this.truthy(this.expr(e.cond, scope, comp, ctx));
        const then = this.expr(e.then, scope, comp, ctx);
        const els = this.expr(e.else, scope, comp, ctx);
        if (e.then.kind === "null" && els.type?.kind !== "option")
          return { code: `(if ${cond} { None } else { Some(${els.code}) })`,
            type: RT.option(els.type ?? RT.string) };
        if (e.else.kind === "null" && then.type?.kind !== "option")
          return { code: `(if ${cond} { Some(${then.code}) } else { None })`,
            type: RT.option(then.type ?? RT.string) };
        return { code: `(if ${cond} { ${then.code} } else { ${els.code} })`,
          type: then.type ?? els.type };
      }
      case "arrow": {
        // arrow in value position: only setter updaters and .map/.filter
        // callbacks are handled by their callers; a stored closure is not.
        this.t2("tsx-rune/closure-value", "arrow function as a stored value is not in the subset (handlers, setter updaters, and map/filter callbacks are)");
        return { code: "Default::default()", type: undefined };
      }
      case "object": {
        const target = expected?.kind === "option" ? expected.of : expected;
        if (target?.kind !== "named" || !this.interfaces.has(target.name)) {
          this.t2("tsx-rune/object-literal",
            "object literal needs a declared interface type in this position (annotate the variable, parameter, or return type)");
          return { code: "Default::default()", type: undefined };
        }
        const iface = this.interfaces.get(target.name)!;
        this.referencedInterfaces.add(target.name);
        const fields = iface.fields.map((f) => {
          const entry = e.entries.find((en) => en.name === f.name);
          if (!entry) {
            if (!f.optional)
              this.t2("tsx-rune/missing-field", `object literal is missing field "${f.name}" of ${target.name}`);
            return `                ${snake(f.name)}: None,`;
          }
          const fieldType = f.optional && f.type.kind !== "option"
            ? RT.option(f.type) : f.type;
          const v = this.expr(entry.value, scope, comp, ctx, fieldType);
          return `                ${snake(f.name)}: ${this.coerce(v, fieldType)},`;
        }).join("\n");
        for (const entry of e.entries)
          if (!iface.fields.some((f) => f.name === entry.name))
            this.t2("tsx-rune/unknown-field", `object literal field "${entry.name}" is not in ${target.name}`);
        return { code: `${target.name} {\n${fields}\n            }`, type: target };
      }
      case "node": {
        const code = this.node(e.node, scope, comp, () => "unsupported");
        return { code, type: RT.node };
      }
      case "call": return this.callExpr(e, scope, comp, ctx);
      case "unsupported":
        return { code: "Default::default()", type: undefined };
    }
  }

  nameExpr(name: string, scope: Map<string, Binding>, comp: RuneComponent): Val {
    const b = scope.get(name);
    if (b?.kind === "handler") {
      this.t2("tsx-rune/handler-value", `handler "${name}" used as a value in ${comp.name}; handlers are methods, referenced by name in JSX events or called`);
      return { code: "Default::default()", type: undefined };
    }
    if (b) {
      if (b.kind === "prop") {
        const prop = comp.props.find((p) => p.name === name);
        if (prop?.default) {
          const read = this.propRead(comp, prop, b.rust, scope);
          return { code: isCopy(read.type) ? read.code : `${read.code}.clone()`, type: read.type };
        }
      }
      return { code: isCopy(b.type) ? b.rust : `${b.rust}.clone()`, type: b.type };
    }
    if (name === "undefined") return { code: "None", type: RT.option(RT.string) };
    if (this.input.imports.has(name)) {
      this.t2("tsx-rune/unregistered-import",
        `"${name}" is imported from "${this.input.imports.get(name)}" and used as a value; register a Rust binding or declare it in this file`);
      return { code: "Default::default()", type: undefined };
    }
    this.t2("tsx-rune/unknown-name", `unknown name "${name}" in ${comp.name}`);
    return { code: "Default::default()", type: undefined };
  }

  memberExpr(e: Extract<RuneExpr, { kind: "member" }>,
             scope: Map<string, Binding>, comp: RuneComponent,
             ctx: "render" | "handler" | "pure"): Val {
    // event.target.value / event.currentTarget.checked / event.key ...
    const chain: string[] = [];
    let root: RuneExpr = e;
    while (root.kind === "member") { chain.unshift(root.name); root = root.object; }
    if (root.kind === "name") {
      const b = scope.get(root.name);
      if (b?.kind === "event") {
        const path = chain.join(".");
        if (path === "target.value" || path === "currentTarget.value")
          return { code: "event.value.clone()", type: RT.string };
        if (path === "target.checked" || path === "currentTarget.checked")
          return { code: "event.checked", type: RT.boolean };
        if (path === "key") return { code: "event.key.clone()", type: RT.string };
        if (path === "target.name" || path === "currentTarget.name")
          return { code: "event.name.clone()", type: RT.string };
        this.t2("tsx-rune/event-field", `event.${path} is not in the subset (target.value, target.checked, target.name, key are)`);
        return { code: "Default::default()", type: undefined };
      }
      if (b?.kind === "ref" && chain.length === 1 && chain[0] === "current")
        return { code: isCopy(b.type) ? b.rust : `${b.rust}.clone()`, type: b.type };
      if (b?.kind === "props" && chain.length === 1) {
        const prop = comp.props.find((p) => p.name === chain[0]);
        if (!prop) {
          this.t2("tsx-rune/unknown-prop", `props.${chain[0]} is not a declared prop of ${comp.name}`);
          return { code: "Default::default()", type: undefined };
        }
        const field = `${b.rust}.${snake(prop.name)}`;
        if (prop.default) {
          const read = this.propRead(comp, prop, field, scope);
          return { code: isCopy(read.type) ? read.code : `${read.code}.clone()`, type: read.type };
        }
        const type = prop.optional && prop.type.kind !== "option"
          ? RT.option(prop.type) : prop.type;
        return { code: isCopy(type) ? field : `${field}.clone()`, type };
      }
      if (root.name === "Math" && chain.length === 1) {
        if (chain[0] === "PI") return { code: "std::f64::consts::PI", type: RT.number };
        if (chain[0] === "E") return { code: "std::f64::consts::E", type: RT.number };
      }
    }
    const obj = this.expr(e.object, scope, comp, ctx);
    if (e.name === "length" && (obj.type?.kind === "array" || obj.type?.kind === "string")) {
      if (obj.type.kind === "string")
        this.t1("tsx-rune/string-length", "string .length counts chars in Rust, UTF-16 code units in JS");
      return { code: obj.type.kind === "string"
        ? `(${obj.code}.chars().count() as f64)`
        : `(${obj.code}.len() as f64)`, type: RT.number };
    }
    if (obj.type?.kind === "named") {
      const iface = this.interfaces.get(obj.type.name);
      const field = iface?.fields.find((f) => f.name === e.name);
      if (field) {
        const type = field.optional && field.type.kind !== "option"
          ? RT.option(field.type) : field.type;
        const code = `${obj.code}.${snake(e.name)}`;
        return { code: isCopy(type) ? code : `${code}.clone()`, type };
      }
      this.t2("tsx-rune/unknown-field", `"${e.name}" is not a field of ${obj.type.name}`);
      return { code: "Default::default()", type: undefined };
    }
    if (obj.type?.kind === "option" && e.optional) {
      const inner = obj.type.of;
      if (inner.kind === "named") {
        const iface = this.interfaces.get(inner.name);
        const field = iface?.fields.find((f) => f.name === e.name);
        if (field) {
          const code = `${obj.code}.map(|__v| __v.${snake(e.name)})`;
          return { code, type: RT.option(field.type) };
        }
      }
      if (e.name === "length" && (inner.kind === "array" || inner.kind === "string"))
        return { code: `${obj.code}.map(|__v| __v.len() as f64)`, type: RT.option(RT.number) };
    }
    this.t2("tsx-rune/member", `member ".${e.name}" on a ${obj.type?.kind ?? "unknown"} value is not in the subset`);
    return { code: "Default::default()", type: undefined };
  }

  binaryExpr(e: Extract<RuneExpr, { kind: "binary" }>,
             scope: Map<string, Binding>, comp: RuneComponent,
             ctx: "render" | "handler" | "pure"): Val {
    if (e.op === "??") {
      const left = this.expr(e.left, scope, comp, ctx);
      const right = this.expr(e.right, scope, comp, ctx);
      if (left.type?.kind === "option")
        return { code: `${left.code}.unwrap_or(${right.code})`, type: left.type.of };
      this.t2("tsx-rune/nullish", "?? on a non-optional value is not in the subset");
      return left;
    }
    if (e.op === "&&" || e.op === "||") {
      const left = this.expr(e.left, scope, comp, ctx);
      const right = this.expr(e.right, scope, comp, ctx);
      if (left.type?.kind === "boolean" && right.type?.kind === "boolean")
        return { code: `(${left.code} ${e.op} ${right.code})`, type: RT.boolean };
      this.t2("tsx-rune/logical-value",
        `"${e.op}" returning a non-boolean value is not in the subset (boolean logic and {cond && <X/>} are)`);
      return { code: "false", type: RT.boolean };
    }
    const left = this.expr(e.left, scope, comp, ctx);
    const right = this.expr(e.right, scope, comp, ctx);
    switch (e.op) {
      case "+": {
        if (left.type?.kind === "string" || right.type?.kind === "string")
          return { code: `format!("{}{}", ${left.code}, ${right.code})`, type: RT.string };
        if (left.type?.kind === "number" && right.type?.kind === "number")
          return { code: `(${left.code} + ${right.code})`, type: RT.number };
        this.t2("tsx-rune/ambiguous-plus",
          `+ between ${left.type?.kind ?? "unknown"} and ${right.type?.kind ?? "unknown"}: cannot tell string concatenation from addition`);
        return { code: `(${left.code} + ${right.code})`, type: RT.number };
      }
      case "-": case "*": case "/": case "%":
        return { code: `(${left.code} ${e.op} ${right.code})`, type: RT.number };
      case "**":
        return { code: `(${left.code}).powf(${right.code})`, type: RT.number };
      case "===": case "==": case "!==": case "!=": {
        const neg = e.op.startsWith("!");
        if (e.right.kind === "null" || e.left.kind === "null") {
          const other = e.right.kind === "null" ? left : right;
          if (other.type?.kind === "option")
            return { code: neg ? `${other.code}.is_some()` : `${other.code}.is_none()`,
              type: RT.boolean };
          return { code: neg ? "true" : "false", type: RT.boolean };
        }
        if (e.op === "==" || e.op === "!=")
          this.t1("tsx-rune/loose-equality", `${e.op} lowered to strict equality; JS type coercion is not modelled`);
        return { code: neg ? `(${left.code} != ${right.code})` : `(${left.code} == ${right.code})`,
          type: RT.boolean };
      }
      case "<": case ">": case "<=": case ">=":
        return { code: `(${left.code} ${e.op} ${right.code})`, type: RT.boolean };
      default:
        this.t2("tsx-rune/operator", `operator "${e.op}" is not in the subset`);
        return { code: "Default::default()", type: undefined };
    }
  }

  callExpr(e: Extract<RuneExpr, { kind: "call" }>,
           scope: Map<string, Binding>, comp: RuneComponent,
           ctx: "render" | "handler" | "pure"): Val {
    const callee = e.callee;
    const args = () => e.args.map((a) => this.expr(a, scope, comp, ctx));

    if (callee.kind === "name") {
      const name = callee.name;
      const b = scope.get(name);
      if (b?.kind === "setter") return this.setterCall(b, e, scope, comp);
      if (b && (b.type?.kind === "fn" ||
          (b.type?.kind === "option" && b.type.of.kind === "fn"))) {
        const prop = comp.props.find((p) => p.name === name);
        if (prop) {
          const a = args().map((v) => v.code).join(", ");
          const field = `self.props.${snake(name)}`;
          return { code: prop.type.kind === "option" || prop.optional
            ? `{ if let Some(__f) = ${field} { __f(${a}); } }`
            : `(${field})(${a})`, type: RT.void };
        }
      }
      if (b?.kind === "handler") {
        if (ctx === "render")
          this.t2("tsx-rune/handler-in-render", `handler "${name}" called during render in ${comp.name}`);
        const eventArg = e.args[0]?.kind === "name" &&
          scope.get(e.args[0].name)?.kind === "event"
          ? "event.clone()" : "RuneEvent::default()";
        return { code: `self.${snake(name)}(${eventArg})`, type: RT.void };
      }
      const pure = this.pureFns.get(name);
      if (pure) {
        const a = e.args.map((arg, i) =>
          this.coerce(this.expr(arg, scope, comp, ctx, pure.params[i]?.type), pure.params[i]?.type));
        return { code: `${name}(${a.join(", ")})`, type: pure.ret };
      }
      const binding = this.input.registry.get(name);
      if (binding) {
        if (!binding.pure && ctx !== "handler")
          this.t2("tsx-rune/impure-render", `"${name}" is registered impure and cannot run during ${ctx}`);
        const a = args().map((v) => v.code);
        return { code: applyBinding(binding.rust, a), type: binding.returns };
      }
      if (name === "String" && e.args.length === 1)
        return { code: this.stringify(this.expr(e.args[0]!, scope, comp, ctx)), type: RT.string };
      if (name === "Number" && e.args.length === 1) {
        const v = this.expr(e.args[0]!, scope, comp, ctx);
        if (v.type?.kind === "string")
          return { code: `(${v.code}).trim().parse::<f64>().unwrap_or(f64::NAN)`, type: RT.number };
        if (v.type?.kind === "boolean")
          return { code: `(if ${v.code} { 1.0 } else { 0.0 })`, type: RT.number };
        return v;
      }
      if (name === "Boolean" && e.args.length === 1)
        return { code: this.truthy(this.expr(e.args[0]!, scope, comp, ctx)), type: RT.boolean };
      if (name === "parseInt") {
        if (e.args.length > 1)
          this.t2("tsx-rune/parse-int-radix", "parseInt with a radix is not in the subset");
        const v = this.expr(e.args[0]!, scope, comp, ctx);
        this.t1("tsx-rune/parse-int", "parseInt lowered to f64 parse + trunc; trailing garbage gives NaN instead of a partial parse");
        return { code: `(${v.code}).trim().parse::<f64>().map(|__n| __n.trunc()).unwrap_or(f64::NAN)`, type: RT.number };
      }
      if (name === "isNaN" && e.args.length === 1)
        return { code: `(${this.expr(e.args[0]!, scope, comp, ctx).code}).is_nan()`, type: RT.boolean };
      if (this.input.imports.has(name)) {
        this.t2("tsx-rune/unregistered-import",
          `"${name}" is imported from "${this.input.imports.get(name)}" with no Rust binding; register one via options.registry (RustFnRegistry) or define it as a pure function in this file`);
        return { code: "Default::default()", type: undefined };
      }
      this.t2("tsx-rune/unknown-call", `call to unknown function "${name}" in ${comp.name}`);
      return { code: "Default::default()", type: undefined };
    }

    if (callee.kind === "member") {
      const method = callee.name;
      // dotted globals: Math.*, console.*, JSON.*, Object.*, Array.*, Number.*
      const dotted = dottedName(callee);
      if (dotted) {
        if (dotted === "Math.random" || dotted.startsWith("JSON.") ||
            dotted.startsWith("Object.") || dotted === "Date.now" ||
            dotted.startsWith("localStorage") || dotted.startsWith("sessionStorage")) {
          this.t2(`tsx-rune/${dotted.split(".")[0]!.toLowerCase()}`,
            `${dotted} has no equivalent in the subset; register a Rust binding if it is a pure helper`);
          return { code: "Default::default()", type: undefined };
        }
        if (dotted.startsWith("console.")) {
          if (ctx !== "handler")
            this.t2("tsx-rune/impure-render", `${dotted} during ${ctx} is not in the subset`);
          const a = args();
          const fmt = a.map(() => "{}").join(" ");
          const macro = dotted === "console.error" || dotted === "console.warn" ? "eprintln!" : "println!";
          this.t1("tsx-rune/console", `${dotted} lowered to ${macro}`);
          return { code: a.length
            ? `{ ${macro}(${rustStr(fmt)}, ${a.map((v) => v.code).join(", ")}); }`
            : `{ ${macro}(); }`, type: RT.void };
        }
        if ((dotted === "Math.min" || dotted === "Math.max") && e.args.length !== 2) {
          const a = args().map((v) => v.code);
          const folded = a.reduce((acc, cur) =>
            acc ? `(${acc}).${method}(${cur})` : cur, "");
          return { code: folded || "0.0", type: RT.number };
        }
        if (dotted === "Math.sign" && e.args.length === 1) {
          const v = this.expr(e.args[0]!, scope, comp, ctx);
          return { code: `(if ${v.code} > 0.0 { 1.0 } else if ${v.code} < 0.0 { -1.0 } else { 0.0 })`, type: RT.number };
        }
        const binding = this.input.registry.get(dotted);
        if (binding) {
          const a = args().map((v) => v.code);
          return { code: applyBinding(binding.rust, a), type: binding.returns };
        }
        if (dotted.startsWith("Math."))
          this.t2("tsx-rune/math", `${dotted} is not in the subset registry`);
        else if (!scope.has(dotted.split(".")[0]!))
          this.t2("tsx-rune/unknown-call", `call to ${dotted} is not in the subset`);
        if (dotted.startsWith("Math.") || !scope.has(dotted.split(".")[0]!))
          return { code: "Default::default()", type: undefined };
        // else fall through: props.onSave(...) etc.
      }
      // event.preventDefault() / stopPropagation()
      if (callee.object.kind === "name" &&
          scope.get(callee.object.name)?.kind === "event") {
        if (method === "preventDefault" || method === "stopPropagation") {
          this.t1(`tsx-rune/${method}`, `event.${method}() is a no-op in the Rune event model`);
          return { code: "{}", type: RT.void };
        }
        this.t2("tsx-rune/event-method", `event.${method}() is not in the subset`);
        return { code: "{}", type: RT.void };
      }
      // props.onSave(...)
      if (callee.object.kind === "name" && callee.object.name === comp.propsName) {
        const prop = comp.props.find((p) => p.name === method);
        if (prop && (prop.type.kind === "fn" ||
            (prop.type.kind === "option" && prop.type.of.kind === "fn"))) {
          const a = args().map((v) => v.code).join(", ");
          const field = `self.props.${snake(method)}`;
          return { code: prop.type.kind === "option" || prop.optional
            ? `{ if let Some(__f) = ${field} { __f(${a}); } }`
            : `(${field})(${a})`, type: RT.void };
        }
        this.t2("tsx-rune/unknown-prop", `props.${method}() is not a callback prop of ${comp.name}`);
        return { code: "{}", type: RT.void };
      }
      // method call on a value
      const obj = this.expr(callee.object, scope, comp, ctx);
      return this.methodCall(obj, method, e, scope, comp, ctx);
    }

    this.t2("tsx-rune/call", "call through a computed callee is not in the subset");
    return { code: "Default::default()", type: undefined };
  }

  setterCall(b: Binding, e: Extract<RuneExpr, { kind: "call" }>,
             scope: Map<string, Binding>, comp: RuneComponent): Val {
    const field = `self.${snake(b.stateName!)}`;
    const arg = e.args[0];
    if (!arg) {
      this.t2("tsx-rune/setter", `setter for "${b.stateName}" called with no argument`);
      return { code: "{}", type: RT.void };
    }
    if (arg.kind === "arrow") {
      const param = arg.params[0]?.name ?? "prev";
      const inner = new Map(scope);
      inner.set(param, { rust: snake(param), type: b.type, kind: "local" });
      let valueCode: string;
      if (Array.isArray(arg.body)) {
        const ret = arg.body.find((s) => s.kind === "return");
        if (arg.body.length !== 1 || ret?.kind !== "return" || !ret.value) {
          this.t2("tsx-rune/setter-updater", "setter updater with statements before return is not in the subset");
          valueCode = "Default::default()";
        } else valueCode = this.coerce(this.expr(ret.value, inner, comp, "handler"), b.type);
      } else {
        valueCode = this.coerce(this.expr(arg.body, inner, comp, "handler"), b.type);
      }
      const clone = isCopy(b.type) ? field : `${field}.clone()`;
      return { code: `{ let ${snake(param)} = ${clone}; ${field} = ${valueCode}; }`, type: RT.void };
    }
    const v = this.expr(arg, scope, comp, "handler");
    return { code: `{ ${field} = ${this.coerce(v, b.type)}; }`, type: RT.void };
  }

  methodCall(obj: Val, method: string, e: Extract<RuneExpr, { kind: "call" }>,
             scope: Map<string, Binding>, comp: RuneComponent,
             ctx: "render" | "handler" | "pure"): Val {
    const argVals = () => e.args.map((a) => this.expr(a, scope, comp, ctx));
    const t = obj.type;
    if (t?.kind === "string") {
      switch (method) {
        case "toUpperCase": return { code: `${obj.code}.to_uppercase()`, type: RT.string };
        case "toLowerCase": return { code: `${obj.code}.to_lowercase()`, type: RT.string };
        case "trim": return { code: `${obj.code}.trim().to_string()`, type: RT.string };
        case "trimStart": return { code: `${obj.code}.trim_start().to_string()`, type: RT.string };
        case "trimEnd": return { code: `${obj.code}.trim_end().to_string()`, type: RT.string };
        case "includes": { const a = argVals(); return { code: `${obj.code}.contains(${a[0]!.code}.as_str())`, type: RT.boolean }; }
        case "startsWith": { const a = argVals(); return { code: `${obj.code}.starts_with(${a[0]!.code}.as_str())`, type: RT.boolean }; }
        case "endsWith": { const a = argVals(); return { code: `${obj.code}.ends_with(${a[0]!.code}.as_str())`, type: RT.boolean }; }
        case "split": { const a = argVals();
          return { code: `${obj.code}.split(${a[0]!.code}.as_str()).map(|__s| __s.to_string()).collect::<Vec<_>>()`,
            type: RT.array(RT.string) }; }
        case "replace": { const a = argVals();
          this.t1("tsx-rune/replace", "String.replace replaces the first occurrence in JS, all occurrences in Rust");
          return { code: `${obj.code}.replacen(${a[0]!.code}.as_str(), ${a[1]!.code}.as_str(), 1)`, type: RT.string }; }
        case "replaceAll": { const a = argVals();
          return { code: `${obj.code}.replace(${a[0]!.code}.as_str(), ${a[1]!.code}.as_str())`, type: RT.string }; }
        case "slice": case "substring": {
          const a = argVals();
          this.t1("tsx-rune/string-slice", "string slice is by char in Rust, UTF-16 code unit in JS; negative indices are not modelled");
          const from = a[0] ? `(${a[0].code}) as usize` : "0";
          const take = a[1] ? `.take(((${a[1].code}) as usize).saturating_sub(${from}))` : "";
          return { code: `${obj.code}.chars().skip(${from})${take}.collect::<String>()`, type: RT.string };
        }
        case "indexOf": { const a = argVals();
          return { code: `${obj.code}.find(${a[0]!.code}.as_str()).map(|__i| __i as f64).unwrap_or(-1.0)`, type: RT.number }; }
        case "repeat": { const a = argVals();
          return { code: `${obj.code}.repeat((${a[0]!.code}) as usize)`, type: RT.string }; }
        case "padStart": case "padEnd":
          this.t2(`tsx-rune/${method}`, `String.${method} is not in the subset`);
          return { code: "Default::default()", type: RT.string };
        case "toString": return { code: obj.code, type: RT.string };
      }
    }
    if (t?.kind === "number") {
      switch (method) {
        case "toFixed": { const a = argVals();
          const prec = a[0] ? `(${a[0].code}) as usize` : "0";
          return { code: `format!("{:.prec$}", ${obj.code}, prec = ${prec})`, type: RT.string }; }
        case "toString": return { code: `format!("{}", ${obj.code})`, type: RT.string };
      }
    }
    if (t?.kind === "array") {
      const elem = t.of;
      switch (method) {
        case "map": case "filter": case "find": case "some": case "every": {
          const arrow = e.args[0];
          if (arrow?.kind !== "arrow") {
            this.t2(`tsx-rune/array-${method}`, `Array.${method} argument must be an arrow function`);
            return { code: "Default::default()", type: undefined };
          }
          const param = arrow.params[0]?.name ?? "item";
          const inner = new Map(scope);
          inner.set(param, { rust: snake(param), type: elem, kind: "local" });
          if (arrow.params[1])
            inner.set(arrow.params[1].name, { rust: snake(arrow.params[1].name), type: RT.number, kind: "local" });
          let bodyVal: Val;
          if (Array.isArray(arrow.body)) {
            const ret = arrow.body.find((s) => s.kind === "return");
            if (arrow.body.length !== 1 || ret?.kind !== "return" || !ret.value) {
              this.t2(`tsx-rune/array-${method}`, `statements before return in Array.${method} callback are not in the subset`);
              return { code: "Default::default()", type: undefined };
            }
            bodyVal = this.expr(ret.value, inner, comp, ctx);
          } else bodyVal = this.expr(arrow.body, inner, comp, ctx);
          const indexBind = arrow.params[1]
            ? `let ${snake(arrow.params[1].name)} = __i as f64; ` : "";
          const closure = arrow.params[1]
            ? `|(__i, ${snake(param)})| { ${indexBind}${method === "filter" || method === "find" || method === "some" || method === "every" ? this.truthy(bodyVal) : bodyVal.code} }`
            : `|${snake(param)}| ${method === "map" ? bodyVal.code : `{ let ${snake(param)} = ${snake(param)}.clone(); ${this.truthy(bodyVal)} }`}`;
          const iter = arrow.params[1]
            ? `${obj.code}.iter().cloned().enumerate()`
            : `${obj.code}.iter().cloned()`;
          switch (method) {
            case "map": return { code: `${iter}.map(${closure}).collect::<Vec<_>>()`,
              type: RT.array(bodyVal.type ?? RT.string) };
            case "filter": return { code: `${obj.code}.iter().cloned().filter(|${snake(param)}| { let ${snake(param)} = ${snake(param)}.clone(); ${this.truthy(bodyVal)} }).collect::<Vec<_>>()`,
              type: t };
            case "find": return { code: `${obj.code}.iter().cloned().find(|${snake(param)}| { let ${snake(param)} = ${snake(param)}.clone(); ${this.truthy(bodyVal)} })`,
              type: RT.option(elem) };
            case "some": return { code: `${obj.code}.iter().cloned().any(|${snake(param)}| { let ${snake(param)} = ${snake(param)}.clone(); ${this.truthy(bodyVal)} })`,
              type: RT.boolean };
            case "every": return { code: `${obj.code}.iter().cloned().all(|${snake(param)}| { let ${snake(param)} = ${snake(param)}.clone(); ${this.truthy(bodyVal)} })`,
              type: RT.boolean };
          }
          break;
        }
        case "includes": { const a = argVals();
          return { code: `${obj.code}.contains(&${a[0]!.code})`, type: RT.boolean }; }
        case "indexOf": { const a = argVals();
          return { code: `${obj.code}.iter().position(|__x| *__x == ${a[0]!.code}).map(|__i| __i as f64).unwrap_or(-1.0)`, type: RT.number }; }
        case "join": { const a = argVals();
          const sep = a[0] ? `${a[0].code}.as_str()` : `","`;
          if (elem.kind !== "string")
            this.t2("tsx-rune/join", "Array.join on a non-string array is not in the subset (map to strings first)");
          return { code: `${obj.code}.join(${sep})`, type: RT.string }; }
        case "slice": { const a = argVals();
          this.t1("tsx-rune/array-slice", "array slice with negative indices is not modelled");
          const from = a[0] ? `(${a[0].code}) as usize` : "0";
          const to = a[1] ? `(${a[1].code}) as usize` : `${obj.code}.len()`;
          return { code: `${obj.code}[${from}..${to}].to_vec()`, type: t }; }
        case "concat": { const a = argVals();
          return { code: `{ let mut __v = ${obj.code}; __v.extend(${a[0]!.code}); __v }`, type: t }; }
        case "push": case "pop": case "splice": case "sort": case "reverse":
          this.t2(`tsx-rune/array-${method}`,
            `Array.${method} mutates in place; state updates must go through the setter with a new array`);
          return { code: "Default::default()", type: undefined };
        case "reduce": case "flatMap": case "flat":
          this.t2(`tsx-rune/array-${method}`, `Array.${method} is not in the subset`);
          return { code: "Default::default()", type: undefined };
      }
    }
    if (t?.kind === "boolean" && method === "toString")
      return { code: `format!("{}", ${obj.code})`, type: RT.string };
    this.t2("tsx-rune/method", `method ".${method}()" on a ${t?.kind ?? "unknown"} value is not in the subset`);
    return { code: "Default::default()", type: undefined };
  }

  // ----- nodes -----
  node(n: RuneNode, scope: Map<string, Binding>, comp: RuneComponent,
       handlerFor: (e: string, h: RuneExpr) => string): string {
    switch (n.kind) {
      case "text": return `RuneNode::text(${rustStr(n.text)})`;
      case "fragment":
        return `RuneNode::fragment(vec![${n.children.map((c) => this.node(c, scope, comp, handlerFor)).join(", ")}])`;
      case "unsupported":
        return `RuneNode::unsupported(${rustStr(n.construct)})`;
      case "expr": {
        const v = this.expr(n.expr, scope, comp, "render");
        if (v.type?.kind === "node") return v.code;
        if (v.type?.kind === "array" && v.type.of.kind === "node")
          return `RuneNode::fragment(${v.code})`;
        if (v.type?.kind === "option" && v.type.of.kind === "node")
          return `${v.code}.unwrap_or_default()`;
        if (v.type?.kind === "boolean" || v.type?.kind === "void")
          return `RuneNode::fragment(vec![])`;
        return `RuneNode::text(${this.stringify(v)})`;
      }
      case "conditional": {
        const cond = this.truthy(this.expr(n.cond, scope, comp, "render"));
        const then = this.node(n.then, scope, comp, handlerFor);
        const els = n.else ? this.node(n.else, scope, comp, handlerFor)
          : "RuneNode::fragment(vec![])";
        return `(if ${cond} { ${then} } else { ${els} })`;
      }
      case "list": {
        const items = this.expr(n.items, scope, comp, "render");
        const elem = items.type?.kind === "array" ? items.type.of : undefined;
        if (items.type && items.type.kind !== "array")
          this.t2("tsx-rune/list-items", `.map() over a ${items.type.kind} value in JSX is not in the subset`);
        const inner = new Map(scope);
        inner.set(n.item, { rust: snake(n.item), type: elem, kind: "local" });
        if (n.index)
          inner.set(n.index, { rust: snake(n.index), type: RT.number, kind: "local" });
        const body = this.node(n.body, inner, comp, handlerFor);
        if (n.index)
          return `RuneNode::fragment(${items.code}.iter().cloned().enumerate().map(|(__i, ${snake(n.item)})| { let ${snake(n.index)} = __i as f64; ${body} }).collect::<Vec<_>>())`;
        return `RuneNode::fragment(${items.code}.iter().cloned().map(|${snake(n.item)}| ${body}).collect::<Vec<_>>())`;
      }
      case "element": {
        let code = `RuneNode::element(${rustStr(n.tag)})`;
        if (n.key) {
          const k = this.expr(n.key, scope, comp, "render");
          code += `.key(${this.stringify(k)})`;
        }
        if (n.classExpr) {
          const v = this.expr(n.classExpr, scope, comp, "render");
          code += `.class(${this.stringify(v)})`;
        } else if (n.className) code += `.class(${rustStr(n.className)})`;
        for (const d of [...n.style, ...n.inlineStyle])
          code += `.style(${rustStr(d.property)}, ${rustStr(d.value)})`;
        for (const d of n.variantStyle)
          code += `.variant_style(${rustStr(d.variant)}, ${rustStr(d.property)}, ${rustStr(d.value)})`;
        for (const attr of n.attrs) {
          const name = ATTR_NAMES[attr.name] ?? attr.name;
          if (attr.value === true) {
            code += `.attr(${rustStr(name)}, "")`;
          } else {
            const v = this.expr(attr.value, scope, comp, "render");
            if (v.type?.kind === "boolean")
              code += `.attr_if(${rustStr(name)}, ${v.code})`;
            else code += `.attr(${rustStr(name)}, ${this.stringify(v)})`;
          }
        }
        for (const ev of n.events)
          code += `.event(${rustStr(ev.name)}, ${rustStr(handlerFor(ev.name, ev.handler))})`;
        for (const child of n.children) {
          const childCode = this.node(child, scope, comp, handlerFor);
          code += child.kind === "list"
            ? `.extend_children(${childCode})`
            : `.push_child(${childCode})`;
        }
        return code;
      }
      case "component": {
        const child = this.components.get(n.name);
        if (!child) {
          this.t2("tsx-rune/unknown-component",
            `<${n.name}> is not a component declared in this file${this.input.imports.has(n.name) ? ` (imported from "${this.input.imports.get(n.name)}")` : ""}; cross-file components are not in this slice`);
          return `RuneNode::unsupported("tsx-rune/unknown-component")`;
        }
        if (child.state.length)
          this.t1("tsx-rune/child-state",
            `<${n.name}> has hooks state; a fresh instance is created on each parent render, so child state does not persist across renders in this slice`);
        const provided = new Map<string, Val>();
        for (const p of n.props) {
          const prop = child.props.find((cp) => cp.name === p.name);
          if (!prop) {
            this.t2("tsx-rune/unknown-prop",
              `<${n.name} ${p.name}=...> is not a declared prop of ${n.name}`);
            continue;
          }
          if (p.value === true) provided.set(p.name, { code: "true", type: RT.boolean });
          else provided.set(p.name, this.expr(p.value, scope, comp, "render"));
        }
        for (const ev of n.events) {
          const prop = child.props.find((cp) => cp.name === ev.name);
          if (!prop) {
            this.t2("tsx-rune/component-event",
              `<${n.name} ${ev.name}=...> is not a declared callback prop of ${n.name}`);
            continue;
          }
          // only a callback prop passed through can become a fn pointer
          if (ev.handler.kind === "name") {
            const handlerName = ev.handler.name;
            const parentProp = comp.props.find((pp) => pp.name === handlerName);
            if (parentProp && (parentProp.type.kind === "fn" ||
                (parentProp.type.kind === "option" && parentProp.type.of.kind === "fn"))) {
              provided.set(ev.name, { code: `self.props.${snake(handlerName)}`,
                type: parentProp.type });
              continue;
            }
          }
          this.t2("tsx-rune/component-event",
            `${ev.name} on <${n.name}> bound to a local handler/arrow: callback props are fn pointers in this slice, so only a callback prop passed through from the parent can be forwarded`);
        }
        if (n.children.length) {
          const childProp = child.props.find((cp) => cp.name === "children");
          if (!childProp) {
            this.t2("tsx-rune/children-prop",
              `<${n.name}> receives children but declares no children prop`);
          } else {
            const code = n.children.length === 1
              ? this.node(n.children[0]!, scope, comp, handlerFor)
              : `RuneNode::fragment(vec![${n.children.map((c) => this.node(c, scope, comp, handlerFor)).join(", ")}])`;
            provided.set("children", { code, type: RT.node });
          }
        }
        const fields = child.props.map((p) => {
          const v = provided.get(p.name);
          if (!v) {
            if (!p.optional && !p.default)
              this.t2("tsx-rune/missing-prop",
                `<${n.name}> is missing required prop "${p.name}"`);
            return `                ${snake(p.name)}: None,`;
          }
          const target = p.optional && p.type.kind !== "option"
            ? RT.option(p.type) : p.type;
          return `                ${snake(p.name)}: ${this.coerce(v, target)},`;
        }).join("\n");
        const rendered = `${n.name}::new(${n.name}Props {\n${fields}\n            }).render()`;
        if (n.key) {
          const k = this.expr(n.key, scope, comp, "render");
          return `{ let mut __n = ${rendered}; __n.key = ${this.stringify(k)}; __n }`;
        }
        return rendered;
      }
    }
  }
}

const ATTR_NAMES: Record<string, string> = {
  htmlFor: "for", tabIndex: "tabindex", readOnly: "readonly",
  maxLength: "maxlength", minLength: "minlength", autoFocus: "autofocus",
  colSpan: "colspan", rowSpan: "rowspan", crossOrigin: "crossorigin",
  autoComplete: "autocomplete", spellCheck: "spellcheck",
  contentEditable: "contenteditable", dateTime: "datetime",
  encType: "enctype", formAction: "formaction", noValidate: "novalidate",
  srcSet: "srcset", useMap: "usemap", hrefLang: "hreflang",
};

function dottedName(e: RuneExpr): string | undefined {
  if (e.kind === "name") return e.name;
  if (e.kind === "member") {
    const base = dottedName(e.object);
    return base ? `${base}.${e.name}` : undefined;
  }
  return undefined;
}

function applyBinding(template: string, args: string[]): string {
  if (!/\{\d+\}/.test(template)) return `${template}(${args.join(", ")})`;
  return template.replace(/\{(\d+)\}/g, (_m, i) => args[Number(i)] ?? "Default::default()");
}

const HEADER = `// Generated by slop tsx-rune from TSX. Do not edit by hand;
// regenerate from the .tsx source. Subset + loss report: .agents/PRD.md §5.`;

const RUNTIME = `// ----- Rune runtime (self-contained, no crates) -----
#[derive(Clone, Debug, PartialEq, Default)]
pub struct RuneNode {
    pub kind: String,
    pub tag: String,
    pub text: String,
    pub class_name: String,
    pub key: String,
    pub attrs: Vec<(String, String)>,
    pub style: Vec<(String, String)>,
    pub variant_style: Vec<(String, String, String)>,
    pub events: Vec<(String, String)>,
    pub children: Vec<RuneNode>,
}

#[allow(dead_code)]
impl RuneNode {
    pub fn element(tag: &str) -> Self {
        Self { kind: "element".to_string(), tag: tag.to_string(), ..Default::default() }
    }
    pub fn text(text: impl Into<String>) -> Self {
        Self { kind: "text".to_string(), text: text.into(), ..Default::default() }
    }
    pub fn fragment(children: Vec<RuneNode>) -> Self {
        Self { kind: "fragment".to_string(), children, ..Default::default() }
    }
    pub fn unsupported(construct: &str) -> Self {
        Self { kind: "unsupported".to_string(), text: construct.to_string(), ..Default::default() }
    }
    pub fn class(mut self, class_name: impl Into<String>) -> Self {
        self.class_name = class_name.into();
        self
    }
    pub fn key(mut self, key: impl Into<String>) -> Self {
        self.key = key.into();
        self
    }
    pub fn attr(mut self, name: &str, value: impl Into<String>) -> Self {
        self.attrs.push((name.to_string(), value.into()));
        self
    }
    pub fn attr_if(self, name: &str, present: bool) -> Self {
        if present { self.attr(name, "") } else { self }
    }
    pub fn style(mut self, property: &str, value: &str) -> Self {
        self.style.push((property.to_string(), value.to_string()));
        self
    }
    pub fn variant_style(mut self, variant: &str, property: &str, value: &str) -> Self {
        self.variant_style.push((variant.to_string(), property.to_string(), value.to_string()));
        self
    }
    pub fn event(mut self, name: &str, handler: &str) -> Self {
        self.events.push((name.to_string(), handler.to_string()));
        self
    }
    pub fn children(mut self, children: Vec<RuneNode>) -> Self {
        self.children = children;
        self
    }
    pub fn push_child(mut self, child: RuneNode) -> Self {
        self.children.push(child);
        self
    }
    pub fn extend_children(mut self, fragment: RuneNode) -> Self {
        self.children.extend(fragment.children);
        self
    }
}

#[derive(Clone, Debug, Default)]
pub struct RuneEvent {
    pub value: String,
    pub checked: bool,
    pub name: String,
    pub key: String,
}`;

export function emitRust(input: EmitInput): string {
  return new Emitter(input).emit();
}

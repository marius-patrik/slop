// Generic IR -> Rust expression/statement emission.
//
// SHARED-CORE CANDIDATE: this file knows nothing about components. It emits
// native Rust statements operating on support::Value. Workflow 1 (functions
// -> Rust) needs exactly this layer; at integration this file should move
// into src/convert/aot/ unchanged and both workflows import it. The
// component-specific layer (component.ts/jsx.ts) plugs in through EmitHooks.
import type { Arg, Expr, Loss, Pattern, Stmt } from "../../ir";
import { analyzeCells, crossingFlow, regexUntranslatable, rustStr }
  from "./emit";
import { staticImportSpecifier } from "../host";
export { rustStr };

export type EmitHooks = {
  /** JSX expression -> Rust Node expression. Component layer only. */
  jsx?: (e: Extract<Expr, { k: "jsx" }>, ctx: EmitCtx) => string;
  /** `const pattern = useX(args)` statement interception (hooks). */
  hookDecl?: (pattern: Pattern, hook: Extract<Expr, { k: "hook" }>,
    ctx: EmitCtx) => string | null;
  /** bare `useX(args);` statement interception (effects). */
  hookStmt?: (hook: Extract<Expr, { k: "hook" }>, ctx: EmitCtx) => string | null;
  /** Resolve an imported/unknown name to a Rust Value expression. */
  resolveName?: (name: string, ctx: EmitCtx) => string | null;
  /** Rewrite a direct call `name(args)` (e.g. to a struct method). */
  callName?: (name: string, argsRust: string, ctx: EmitCtx) => string | null;
  /** Extra locals a closure must clone because generated code inside it
   * (handler capture snapshots) references them transitively through
   * local functions, even though the closure body does not name them. */
  extraCaptures?: (free: Set<string>, ctx: EmitCtx) => string[];
  /** Wrap an async body (statements returning Value) in the suspension
   * spawn. The body must be moved into the spawned thread; the hook
   * lets the component layer propagate its child-context stack and
   * owner instance into that thread. Default: plain spawn_async. */
  asyncSpawn?: (body: string, ctx: EmitCtx) => string;
  /** Dynamic import() with a literal specifier -> Rust promise
   *  expression, or null to keep the named host-obligation loss. */
  dynamicImport?: (specifier: string, ctx: EmitCtx) => string | null;
  /** Assign to a name that is not a local (module-level `let` cell
   *  shared across renders, resolved by the component layer to the
   *  wf1 mutex static). `apply(cur)` builds the new value from the
   *  current-value Rust expression (compound ops); the returned
   *  expression evaluates to the assigned value. Null keeps the
   *  named wf2/assign-target loss. */
  assignName?: (name: string, apply: (cur: string) => string,
    ctx: EmitCtx) => string | null;
  /** ++/-- on a non-local name (same module cell as assignName). */
  updateName?: (name: string, delta: string, prefix: boolean,
    ctx: EmitCtx) => string | null;
};

export class EmitCtx {
  env = new Set<string>();          // local JS names in scope
  /** locals in shared cells (captured + mutated) */
  cells = new Set<string>();
  /** Names bound by an enclosing closure param / inner declaration:
   *  they shadow same-named component local fns, so extraCaptures must
   *  not expand them as local-fn references (spurious capture moves). */
  shadowed = new Set<string>();
  losses: Loss[] = [];
  file = "";
  line = 1;
  returnKind: "value" | "node" = "value";
  inMethod = false;
  /** Rust ident of the handler-capture store in scope, if any. */
  captureStore: string | null = null;
  /** Label of enclosing switch block; `break` targets it. */
  breakLabel: string | null = null;
  /** Labeled body block of a `for`; `continue` breaks it so step runs. */
  continueLabel: string | null = null;
  /** Innermost loop label; `continue` targets it explicitly (a
   *  switch is also a Rust loop, so a bare `continue` inside one
   *  would continue the switch, not the enclosing loop). */
  loopLabel: string | null = null;
  inLoop = false;
  /** Names pre-bound as cells by an enclosing switch CaseBlock
   *  (shared lexical scope across cases): a declaration directly
   *  in a case body assigns the cell instead of shadowing it.
   *  Cleared on entering any nested lexical scope. */
  predeclared = new Set<string>();
  /** Inside a try body/catch: crossing return/break/continue capture. */
  tryFlow: { label: string; var: string } | null = null;
  breakDepth = 0;
  continueDepth = 0;
  labels = new Set<string>();
  pendingLabel: string | null = null;
  /** CSS custom properties in scope (module + ancestors) for var() */
  cssVars: Record<string, string> = {};
  /** Inside a Value closure: `self` is not available there. */
  inClosure = false;
  /** Inside an async body that runs on its own thread (async closure,
   * async handler/effect/local method): `await` suspends that body.
   * False in render and other sync contexts, where await cannot
   * suspend and is a named wf2/await-outside-async loss. */
  asyncCtx = false;
  constructor(public hooks: EmitHooks = {}) {}
  child(): EmitCtx {
    const c = new EmitCtx(this.hooks);
    c.env = new Set(this.env);
    c.cells = new Set(this.cells);
    c.shadowed = new Set(this.shadowed);
    c.losses = this.losses;
    c.file = this.file; c.line = this.line; c.returnKind = this.returnKind;
    c.inMethod = this.inMethod;
    c.captureStore = this.captureStore;
    c.breakLabel = this.breakLabel;
    c.continueLabel = this.continueLabel;
    c.loopLabel = this.loopLabel;
    c.inLoop = this.inLoop;
    c.predeclared = new Set(this.predeclared);
    c.inClosure = this.inClosure;
    c.asyncCtx = this.asyncCtx;
    c.tryFlow = this.tryFlow;
    c.breakDepth = this.breakDepth;
    c.continueDepth = this.continueDepth;
    c.labels = new Set(this.labels);
    c.pendingLabel = this.pendingLabel;
    c.cssVars = this.cssVars;
    return c;
  }
  loss(tier: "T1" | "T2", construct: string, message: string) {
    this.losses.push({ tier, construct, file: this.file, line: this.line, message });
  }
}

export const rustIdent = (name: string) =>
  "v_" + name.replace(/[^A-Za-z0-9_]/g, "_");
// rustStr is the one canonical definition in emit.ts (re-exported).
export const snake = (s: string) => {
  const out = s
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "").toLowerCase() || "x";
  return /^[0-9]/.test(out) ? `x_${out}` : out; // e.g. plugins/3d
};
export const pascal = (s: string) => s.split(/[^A-Za-z0-9]+/).filter(Boolean)
  .map((p) => p[0]!.toUpperCase() + p.slice(1)).join("") || "X";

/** Free (unbound) names referenced by a node, with proper JS scoping:
 * params, var/fn/class/enum declarations, loop variables and catch
 * params bind; block declarations do not leak. Pattern names are
 * bindings, not references (only their default values reference). */
export function freeNames(e: unknown, bound: Set<string>, out: Set<string>) {
  const walkPatternDefaults = (p: Pattern, b: Set<string>) => {
    switch (p.k) {
      case "object":
        for (const prop of p.props) {
          if (prop.computed) walk(prop.computed, b);
          walkPatternDefaults(prop.value, b);
        }
        break;
      case "array":
        for (const item of p.items) if (item) walkPatternDefaults(item, b);
        break;
      case "default":
        walk(p.value, b);
        walkPatternDefaults(p.pattern, b);
        break;
      case "rest": walkPatternDefaults(p.pattern, b); break;
      case "member": walk(p.object, b); break;
      case "index": walk(p.object, b); walk(p.index, b); break;
      case "name": break;
    }
  };
  const walk = (node: unknown, b: Set<string>): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      // Statement lists: declarations bind for later statements.
      for (const item of node) walk(item, b);
      return;
    }
    const o = node as Record<string, unknown>;
    switch (o.k) {
      case "name":
        if (typeof o.name === "string" && !b.has(o.name)) out.add(o.name);
        return;
      case "jsx":
        // A capitalized JSX tag is a component value reference.
        if (typeof o.tag === "string" && /^[A-Z]/.test(o.tag)
            && !b.has(o.tag)) out.add(o.tag);
        for (const v of Object.values(o)) walk(v, b);
        return;
      case "fn": {
        const inner = new Set(b);
        for (const p of (o.params as { pattern: Pattern }[]) ?? []) {
          walkPatternDefaults(p.pattern, inner);
          patternNames(p.pattern, inner);
        }
        walk(o.body, inner);
        walk(o.exprBody, inner);
        return;
      }
      case "var":
        for (const d of (o.decls as { pattern: Pattern; init?: Expr }[]) ?? []) {
          if (d.init) walk(d.init, b);
          walkPatternDefaults(d.pattern, b);
          patternNames(d.pattern, b);
        }
        return;
      case "fnDecl":
        if (typeof o.name === "string") b.add(o.name);
        walk(o.fn, b);
        return;
      case "classDecl": case "enum": case "namespace":
        if (typeof o.name === "string") b.add(o.name);
        for (const [k, v] of Object.entries(o))
          if (k !== "name" && k !== "k") walk(v, new Set(b));
        return;
      case "block": case "label":
        walk(o.body, new Set(b));
        return;
      case "if":
        walk(o.cond, b);
        walk(o.then, new Set(b));
        if (o.else) walk(o.else, new Set(b));
        return;
      case "while": case "doWhile":
        walk(o.cond, b);
        walk(o.body, new Set(b));
        return;
      case "for": {
        const inner = new Set(b);
        walk(o.init, inner);
        walk(o.cond, inner);
        walk(o.body, new Set(inner));
        walk(o.step, inner);
        return;
      }
      case "forOf": case "forIn": {
        walk(o.right, b);
        const inner = new Set(b);
        const left = o.left as Record<string, unknown> | undefined;
        if (left?.k === "var") {
          for (const d of (left.decls as { pattern: Pattern }[]) ?? []) {
            walkPatternDefaults(d.pattern, inner);
            patternNames(d.pattern, inner);
          }
        } else if (left && typeof left.k === "string" &&
            ["name", "object", "array", "default", "rest"].includes(left.k)) {
          walkPatternDefaults(left as Pattern, inner);
          patternNames(left as Pattern, inner);
        } else walk(o.left, inner);
        walk(o.body, inner);
        return;
      }
      case "switch": {
        walk(o.disc, b);
        const inner = new Set(b);
        for (const c of (o.cases as { test?: Expr; body: Stmt[] }[]) ?? []) {
          if (c.test) walk(c.test, inner);
          walk(c.body, inner);
        }
        return;
      }
      case "try": {
        walk(o.body, new Set(b));
        if (o.catchBody) {
          const inner = new Set(b);
          if (o.catchParam) {
            walkPatternDefaults(o.catchParam as Pattern, inner);
            patternNames(o.catchParam as Pattern, inner);
          }
          walk(o.catchBody, inner);
        }
        if (o.finallyBody) walk(o.finallyBody, new Set(b));
        return;
      }
      case "jsx": {
        // Tag is a string in the IR: a capitalized/dotted tag references
        // the component value by its root name (capture it).
        if (typeof o.tag === "string") {
          const root = o.tag.split(".")[0]!;
          if (/^[A-Z_$]/.test(root) && !b.has(root)) out.add(root);
        } else walk(o.tag, b);
        walk(o.attrs, b);
        walk(o.children, b);
        walk(o.style, b);
        if (o.key) walk(o.key, b);
        return;
      }
      case "object": {
        // Expr object literal or pattern; props carry values.
        for (const prop of (o.props as Record<string, unknown>[]) ?? []) {
          if (prop.computed) walk(prop.computed, b);
          if (prop.spread) walk(prop.spread, b);
          else walk(prop.value, b);
        }
        return;
      }
      default:
        for (const v of Object.values(o)) walk(v, b);
        return;
    }
  };
  walk(e, new Set(bound));
}
export function patternNames(p: Pattern, out = new Set<string>()): Set<string> {
  switch (p.k) {
    case "name": out.add(p.name); break;
    case "object": p.props.forEach((x) => patternNames(x.value, out));
      if (p.rest) out.add(p.rest); break;
    case "array": p.items.forEach((x) => x && patternNames(x, out));
      if (p.rest) out.add(p.rest); break;
    case "default": case "rest": patternNames(p.pattern, out); break;
    default: break;
  }
  return out;
}

/** All names declared anywhere inside a node (params, var/fn/class/enum
 * declarations). Used so closure capture never clones a name the closure
 * itself declares (E0425 `let mut v_y = v_y.clone()`). */
export function declaredNames(e: unknown, out = new Set<string>()): Set<string> {
  if (!e || typeof e !== "object") return out;
  const o = e as Record<string, unknown>;
  if (o.k === "fn")
    for (const p of (o.params as { pattern: Pattern }[]) ?? [])
      patternNames(p.pattern, out);
  if (o.k === "var")
    for (const d of (o.decls as { pattern: Pattern }[]) ?? [])
      patternNames(d.pattern, out);
  if ((o.k === "fnDecl" || o.k === "classDecl" || o.k === "enum" ||
       o.k === "namespace") && typeof o.name === "string")
    out.add(o.name);
  for (const v of Object.values(o)) {
    if (Array.isArray(v)) v.forEach((x) => declaredNames(x, out));
    else declaredNames(v, out);
  }
  return out;
}

let switchSeq = 0;

/** Emit `let` bindings destructuring a Value expression into pattern names. */
export function emitPatternBind(p: Pattern, valueExpr: string, ctx: EmitCtx,
    declare = true): string {
  const lines: string[] = [];
  const tmp = `__d${Math.abs(hash(valueExpr + JSON.stringify(p))) % 100000}`;
  lines.push(`let ${tmp} = ${valueExpr};`);
  const bindRest = (name: string, restVal: string) => {
    if (!declare && !ctx.env.has(name) && ctx.hooks.assignName) {
      const code = ctx.hooks.assignName(name, () => restVal, ctx);
      if (code) { lines.push(`let _ = ${code};`); return; }
    }
    ctx.env.add(name);
    lines.push(declare
      ? `let mut ${rustIdent(name)} = ${ctx.cells.has(name) ? `Value::cell(${restVal})` : restVal};`
      : ctx.cells.has(name)
        ? `${rustIdent(name)}.set_member("__cell", ${restVal});`
        : `${rustIdent(name)} = ${restVal};`);
  };
  const bind = (pat: Pattern, src: string) => {
    switch (pat.k) {
      case "name": {
        // Destructuring assignment to a non-local (module `let` cell):
        // `({ last } = next)` writes the shared cell, not a fresh local.
        if (!declare && !ctx.env.has(pat.name) && ctx.hooks.assignName) {
          const code = ctx.hooks.assignName(pat.name, () => src, ctx);
          if (code) { lines.push(`let _ = ${code};`); break; }
        }
        ctx.env.add(pat.name);
        const cell = ctx.cells.has(pat.name);
        lines.push(declare
          ? `let mut ${rustIdent(pat.name)} = ${cell ? `Value::cell(${src})` : src};`
          : cell ? `${rustIdent(pat.name)}.set_member("__cell", ${src});`
          : `${rustIdent(pat.name)} = ${src};`);
        break;
      }
      case "object": {
        const excluded: string[] = [];
        for (const prop of pat.props) {
          if (prop.computed) {
            const key = `__key${switchSeq++}`;
            lines.push(`let ${key} = (${emitExpr(prop.computed, ctx)}).to_js_string();`);
            excluded.push(`${key}.clone()`);
            bind(prop.value, `${src}.member(&${key})`);
          } else {
            excluded.push(`${rustStr(prop.key)}.to_string()`);
            bind(prop.value, `${src}.member(${rustStr(prop.key)})`);
          }
        }
        if (pat.rest) {
          const restVal = `{ let __src = ${src}.clone(); ` +
            `let __excl: Vec<String> = vec![${excluded.join(", ")}]; ` +
            `Value::obj(__src.keys().iter().filter(|__k| !__excl.contains(__k))` +
            `.map(|__k| (__k.as_str(), __src.member(__k))).collect::<Vec<_>>()) }`;
          bindRest(pat.rest, restVal);
        }
        break;
      }
      case "array":
        pat.items.forEach((item, i) => {
          if (!item) return;
          if (item.k === "rest") bind(item.pattern,
            `__rt_method(&${src}, "slice", &[Value::Num(${i}.0)])`);
          else bind(item, `${src}.index(&Value::Num(${i}.0))`);
        });
        if (pat.rest)
          bindRest(pat.rest,
            `__rt_method(&${src}, "slice", &[Value::Num(${pat.items.length}.0)])`);
        break;
      case "default":
        bind(pat.pattern,
          `{ let __v = (${src}).clone(); if matches!(__v, Value::Undefined) ` +
          `{ ${emitExpr(pat.value, ctx)} } else { __v } }`);
        break;
      case "rest": bind(pat.pattern, src); break;
      case "member":
        lines.push(`${emitExpr(pat.object, ctx)}.set_member(${rustStr(pat.name)}, ${src});`);
        break;
      case "index":
        lines.push(`${emitExpr(pat.object, ctx)}.set_index(&${emitExpr(pat.index, ctx)}, ${src});`);
        break;
    }
  };
  bind(p, tmp);
  return lines.join("\n");
}
function hash(s: string): number {
  let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return h;
}

/** Argument list as a Rust slice expression; spread args flatten. */
function emitArgs(args: Arg[], ctx: EmitCtx): string {
  if (!args.some((a) => a.spread))
    return `&[${args.map((a) => emitExpr(a.expr, ctx)).join(", ")}]`;
  const parts = args.map((a) => a.spread
    ? `__args.extend((${emitExpr(a.expr, ctx)}).iter_values());`
    : `__args.push(${emitExpr(a.expr, ctx)});`).join(" ");
  return `&{ let mut __args: Vec<Value> = Vec::new(); ${parts} __args }`;
}

export function emitExpr(e: Expr, ctx: EmitCtx): string {
  switch (e.k) {
    case "lit":
      if (e.value === null) return "Value::Null";
      if (typeof e.value === "boolean") return `Value::Bool(${e.value})`;
      if (typeof e.value === "number")
        return `Value::Num(${Number.isFinite(e.value) ? (Number.isInteger(e.value) ? e.value + ".0" : e.value) : "f64::NAN"})`;
      return `Value::s(${rustStr(String(e.value))})`;
    case "undef": return "Value::Undefined";
    case "bigint":
      return `__rt_bigint(${rustStr(e.value)})`;
    case "regex": {
      const bad = regexUntranslatable(e.pattern, e.flags);
      if (bad) ctx.loss("T1", "wf2/regex",
        `regex /${e.pattern}/${e.flags} uses ${bad}, which neither regex engine in value.rs can express`);
      return `__rt_regex(${rustStr(e.pattern)}, ${rustStr(e.flags)})`;
    }
    case "name": {
      if (ctx.env.has(e.name)) return ctx.cells.has(e.name)
        ? `${rustIdent(e.name)}.member("__cell")` : `${rustIdent(e.name)}.clone()`;
      const r = ctx.hooks.resolveName?.(e.name, ctx);
      if (r) return r;
      return `__rt_global(${rustStr(e.name)})`;
    }
    case "this":
      ctx.loss("T1", "wf2/this", "`this` outside class method lowered to Undefined");
      return "Value::Undefined";
    case "super":
      ctx.loss("T2", "wf2/super", "super not emitted");
      return "Value::Undefined";
    case "member":
      return `${emitExpr(e.object, ctx)}.member(${rustStr(e.name)})`;
    case "private":
      return `${emitExpr(e.object, ctx)}.member(${rustStr("#" + e.name)})`;
    case "index":
      return `${emitExpr(e.object, ctx)}.index(&${emitExpr(e.index, ctx)})`;
    case "call": {
      if (e.callee.k === "name" && ctx.hooks.callName) {
        const r = ctx.hooks.callName(e.callee.name, emitArgs(e.args, ctx), ctx);
        if (r) return r;
      }
      // method call: recv.name(args) keeps receiver semantics
      if (e.callee.k === "member") {
        return `__rt_method(&${emitExpr(e.callee.object, ctx)}, ` +
          `${rustStr(e.callee.name)}, ${emitArgs(e.args, ctx)})`;
      }
      return `${emitExpr(e.callee, ctx)}.call(${emitArgs(e.args, ctx)})`;
    }
    case "new": {
      // Date/Map/Set/Error/Promise/URL/URLSearchParams/RegExp have real
      // host semantics in both runtimes (host_construct_obj); no loss.
      // RegExp is the real regex engine in the canonical value.rs.
      return `__rt_new(&${emitExpr(e.callee, ctx)}, ${emitArgs(e.args, ctx)})`;
    }
    case "hook": {
      // Hook in expression position (not intercepted as a declaration):
      // custom hook = ordinary function call through name resolution.
      const r = ctx.hooks.resolveName?.(e.name, ctx) ??
        (ctx.env.has(e.name) ? `${rustIdent(e.name)}.clone()` : null);
      const callee = r ?? `host(${rustStr(e.name)})`;
      if (!r) ctx.loss("T1", "wf2/custom-hook-host",
        `custom hook ${e.name} resolved via host/wf1 binding`);
      return `${callee}.call(${emitArgs(e.args, ctx)})`;
    }
    case "binary": {
      const l = emitExpr(e.left, ctx), r = emitExpr(e.right, ctx);
      switch (e.op) {
        case "+": return `__rt_add(&${l}, &${r})`;
        case "-": return `__rt_sub(&${l}, &${r})`;
        case "*": return `__rt_mul(&${l}, &${r})`;
        case "/": return `__rt_div(&${l}, &${r})`;
        case "%": return `__rt_mod(&${l}, &${r})`;
        case "**": return `__rt_pow(&${l}, &${r})`;
        case "===": return `__rt_strict_eq(&${l}, &${r})`;
        case "==": return `__rt_loose_eq(&${l}, &${r})`;
        case "!==": return `Value::Bool(!__rt_strict_eq(&${l}, &${r}).truthy())`;
        case "!=": return `Value::Bool(!__rt_loose_eq(&${l}, &${r}).truthy())`;
        case "<": return `__rt_lt(&${l}, &${r})`;
        case "<=": return `__rt_le(&${l}, &${r})`;
        case ">": return `__rt_gt(&${l}, &${r})`;
        case ">=": return `__rt_ge(&${l}, &${r})`;
        case "&&": return `{ let __l = ${l}; if __l.truthy() { ${r} } else { __l } }`;
        case "||": return `{ let __l = ${l}; if __l.truthy() { __l } else { ${r} } }`;
        case "??": return `{ let __l = ${l}; if __l.is_nullish() { ${r} } else { __l } }`;
        case "instanceof":
          return `__rt_instanceof_value(&${l}, &${r})`;
        case "in":
          return `Value::Bool(!${r}.member(&${l}.to_js_string()).is_nullish())`;
        case "&": return `__rt_bit_and(&${l}, &${r})`;
        case "|": return `__rt_bit_or(&${l}, &${r})`;
        case "^": return `__rt_bit_xor(&${l}, &${r})`;
        case "<<": return `__rt_shl(&${l}, &${r})`;
        case ">>": return `__rt_shr(&${l}, &${r})`;
        case ">>>": return `__rt_ushr(&${l}, &${r})`;
        default:
          ctx.loss("T2", "wf2/binary-op", `operator ${e.op} not emitted`);
          return "Value::Undefined";
      }
    }
    case "unary": {
      const x = emitExpr(e.expr, ctx);
      switch (e.op) {
        case "!": return `Value::Bool(!${x}.truthy())`;
        case "-": return `__rt_neg(&${x})`;
        case "+": return `__rt_unary_plus(&${x})`;
        case "~": return `__rt_bit_not(&${x})`;
        case "typeof": return `__rt_typeof(&${x})`;
        case "void": return `{ let _ = ${x}; Value::Undefined }`;
        case "delete":
          if (e.expr.k === "member")
            return `__rt_delete(&${emitExpr(e.expr.object, ctx)}, ${rustStr(e.expr.name)})`;
          if (e.expr.k === "index")
            return `__rt_delete(&${emitExpr(e.expr.object, ctx)}, &${emitExpr(e.expr.index, ctx)}.to_js_string())`;
          return "Value::Bool(true)";
        default:
          ctx.loss("T2", "wf2/unary-op", `operator ${e.op} not emitted`);
          return "Value::Undefined";
      }
    }
    case "update": {
      const delta = e.op === "++" ? "1.0" : "-1.0";
      const step = e.op === "++" ? "__rt_inc" : "__rt_dec";
      if (e.target.k === "name" && ctx.env.has(e.target.name)) {
        const id = rustIdent(e.target.name);
        if (ctx.cells.has(e.target.name)) {
          return e.prefix
            ? `{ let __n = ${step}(&${id}.member("__cell")); ${id}.set_member("__cell", __n.clone()); __n }`
            : `{ let __o = ${id}.member("__cell"); ${id}.set_member("__cell", ${step}(&__o)); __o }`;
        }
        return e.prefix
          ? `{ ${id} = ${step}(&${id}); ${id}.clone() }`
          : `{ let __o = ${id}.clone(); ${id} = ${step}(&${id}); __o }`;
      }
      if (e.target.k === "member") {
        const obj = emitExpr(e.target.object, ctx);
        return `{ let __o = (${obj}).clone(); let __old = __o.member(${rustStr(e.target.name)}); ` +
          `let __new = ${step}(&__old); ` +
          `__o.set_member(${rustStr(e.target.name)}, __new.clone()); ` +
          `${e.prefix ? "__new" : "__old"} }`;
      }
      if (e.target.k === "index") {
        const obj = emitExpr(e.target.object, ctx);
        const idx = emitExpr(e.target.index, ctx);
        return `{ let __o = (${obj}).clone(); let __i = ${idx}; ` +
          `let __old = __o.index(&__i); ` +
          `let __new = ${step}(&__old); ` +
          `__o.set_index(&__i, __new.clone()); ${e.prefix ? "__new" : "__old"} }`;
      }
      if (e.target.k === "name" && ctx.hooks.updateName) {
        const code = ctx.hooks.updateName(e.target.name, delta,
          e.prefix, ctx);
        if (code) return code;
      }
      ctx.loss("T1", "wf2/update-target",
        `++/-- on '${e.target.k === "name" ? e.target.name : e.target.k}' ` +
        `not emitted (not a local or module cell)`);
      return emitExpr(e.target, ctx);
    }
    case "assign": {
      // Compound ops emit the RHS once, inside apply's binary;
      // emitting it here too duplicated its losses.
      const val = e.op === "=" ? emitExpr(e.value, ctx) : "";
      const apply = (cur: string) => e.op === "=" ? val
        : emitExpr({ k: "binary", op: e.op.slice(0, -1),
            left: { k: "name", name: "\0cur" }, right: e.value },
            Object.assign(ctx.child(), { env: new Set([...ctx.env, "\0cur"]) }))
          .replaceAll(rustIdent("\0cur"), `(${cur})`);
      if ("k" in e.target && e.target.k === "name" && ctx.env.has(e.target.name)) {
        const id = rustIdent(e.target.name);
        if (ctx.cells.has(e.target.name))
          return `{ let __v = ${apply(`${id}.member("__cell")`)}; ${id}.set_member("__cell", __v.clone()); __v }`;
        return `{ ${id} = ${apply(`${id}.clone()`)}; ${id}.clone() }`;
      }
      if ("k" in e.target && e.target.k === "member") {
        if (e.op === "=")
          return `${emitExpr(e.target.object, ctx)}.set_member(${rustStr(e.target.name)}, ${val})`;
        // Compound: read-modify-write on one object evaluation.
        return `{ let __o = ${emitExpr(e.target.object, ctx)}; ` +
          `let __v = ${apply(`__o.member(${rustStr(e.target.name)})`)}; ` +
          `__o.set_member(${rustStr(e.target.name)}, __v.clone()); __v }`;
      }
      if ("k" in e.target && e.target.k === "index") {
        if (e.op === "=")
          return `${emitExpr(e.target.object, ctx)}.set_index(&${emitExpr(e.target.index, ctx)}, ${val})`;
        return `{ let __o = ${emitExpr(e.target.object, ctx)}; ` +
          `let __i = ${emitExpr(e.target.index, ctx)}; ` +
          `let __v = ${apply(`__o.index(&__i)`)}; ` +
          `__o.set_index(&__i, __v.clone()); __v }`;
      }
      if ("k" in e.target && (e.target.k === "object" || e.target.k === "array"))
        return `{ let __v = ${val}; ${emitPatternBind(e.target as Pattern, "__v.clone()", ctx, false)} __v }`;
      if ("k" in e.target && e.target.k === "name" && ctx.hooks.assignName) {
        const code = ctx.hooks.assignName(e.target.name, apply, ctx);
        if (code) return code;
      }
      ctx.loss("T2", "wf2/assign-target",
        `assignment to '${"k" in e.target && e.target.k === "name" ? e.target.name : "target"}' ` +
        `not emitted (not a local or module cell)`);
      return e.op === "=" ? val : emitExpr(e.value, ctx);
    }
    case "cond":
      return `if ${emitExpr(e.cond, ctx)}.truthy() { ${emitExpr(e.then, ctx)} } ` +
        `else { ${emitExpr(e.else, ctx)} }`;
    case "template": {
      const parts = e.parts.map((p) => typeof p === "string"
        ? rustStr(p) : `&${emitExpr(p, ctx)}.to_js_string()`);
      return `Value::Str(format!(${rustStr("{}".repeat(parts.length))}, ${parts.join(", ")}))`;
    }
    case "tagged": {
      // Real tag call with TemplateStringsArray (cooked + raw);
      // member tags keep their receiver.
      const strings = e.parts.filter((p) => typeof p === "string") as string[];
      const raw = e.raw?.length === strings.length ? e.raw : strings;
      const values = e.parts.filter((p) => typeof p !== "string") as Expr[];
      const stringsCode = `__rt_tagged_strings(&[${strings.map(rustStr).join(", ")}], ` +
        `&[${raw.map(rustStr).join(", ")}])`;
      const argsCode = `&[${[stringsCode,
        ...values.map((v) => emitExpr(v, ctx))].join(", ")}]`;
      if (e.tag.k === "member")
        return `__rt_method(&${emitExpr(e.tag.object, ctx)}, ${rustStr(e.tag.name)}, ${argsCode})`;
      if (e.tag.k === "name" && ctx.hooks.callName) {
        const r = ctx.hooks.callName(e.tag.name, argsCode, ctx);
        if (r) return r;
      }
      return `${emitExpr(e.tag, ctx)}.call(${argsCode})`;
    }
    case "array": {
      if (!e.items.some((it) => it?.spread)) {
        const items = e.items.map((it) =>
          it ? emitExpr(it.expr, ctx) : "Value::Undefined");
        return `Value::arr(vec![${items.join(", ")}])`;
      }
      const parts = e.items.map((it) => !it
        ? "__items.push(Value::Undefined);"
        : it.spread
          ? `__items.extend((${emitExpr(it.expr, ctx)}).iter_values());`
          : `__items.push(${emitExpr(it.expr, ctx)});`).join(" ");
      return `{ let mut __items: Vec<Value> = Vec::new(); ${parts} Value::arr(__items) }`;
    }
    case "object": {
      if (!e.props.some((p) => "spread" in p || p.computed)) {
        const props = e.props.map((p) =>
          `(${rustStr((p as { key: string }).key)}, ${emitExpr((p as { value: Expr }).value, ctx)})`);
        return `Value::obj(vec![${props.join(", ")}])`;
      }
      const parts: string[] = [];
      for (const p of e.props) {
        if ("spread" in p) {
          parts.push(`{ let __src = ${emitExpr(p.spread, ctx)}; ` +
            `for __k in __src.keys() { __pairs.push((__k.clone(), __src.member(&__k))); } }`);
        } else if (p.computed) {
          parts.push(`__pairs.push(((${emitExpr(p.computed, ctx)}).to_js_string(), ${emitExpr(p.value, ctx)}));`);
        } else {
          parts.push(`__pairs.push((${rustStr(p.key)}.to_string(), ${emitExpr(p.value, ctx)}));`);
        }
      }
      return `{ let mut __pairs: Vec<(String, Value)> = Vec::new(); ` +
        `${parts.join(" ")} Value::object(__pairs) }`;
    }
    case "fn": {
      const inner = ctx.child();
      inner.cells = new Set([...ctx.cells, ...analyzeCells(e)]);
      inner.returnKind = "value";
      inner.breakLabel = null; inner.continueLabel = null;
      inner.loopLabel = null; inner.inLoop = false;
      inner.predeclared = new Set();
      inner.inClosure = true;
      inner.asyncCtx = !!e.async;
      inner.tryFlow = null; inner.breakDepth = 0; inner.continueDepth = 0;
      inner.labels = new Set(); inner.pendingLabel = null;
      const paramNames = new Set<string>();
      for (const p of e.params) patternNames(p.pattern, paramNames);
      for (const n of paramNames) inner.shadowed.add(n);
      // captures: free names that are locals here, cloned into the
      // closure. Params are bound inside (a param shadowing a local fn
      // must not trigger its transitive captures), but clone every
      // other free local in env even if shadowed by an inner
      // declaration (prop `frame` vs inner `const frame`).
      const free = new Set<string>();
      freeNames(e.body, paramNames, free);
      freeNames(e.exprBody, paramNames, free);
      // Param defaults are emitted inside the closure and may reference
      // outer locals: (s, view = layout(s)) => ...
      for (const p of e.params) freeNames(p.pattern, paramNames, free);
      const caps = [...free].filter((n) =>
        ctx.env.has(n) && !paramNames.has(n));
      for (const n of ctx.hooks.extraCaptures?.(free, ctx) ?? [])
        if (ctx.env.has(n) && !paramNames.has(n) && !caps.includes(n))
          caps.push(n);
      // Closures assigning to captured locals need FnMut (sync) or a
      // shared cell (async: each call clones captures into its own
      // thread, so a mutated capture must be a cell for the mutation
      // to persist across calls and across awaits).
      const assigned = new Set<string>();
      const scanAssign = (x: unknown) => {
        if (!x || typeof x !== "object") return;
        const o = x as Record<string, unknown>;
        if ((o.k === "assign" || o.k === "update")) {
          const t = o.target as Record<string, unknown> | undefined;
          if (t?.k === "name" && typeof t.name === "string")
            assigned.add(t.name);
        }
        for (const v of Object.values(o)) {
          if (Array.isArray(v)) v.forEach(scanAssign);
          else scanAssign(v);
        }
      };
      scanAssign(e.body); scanAssign(e.exprBody);
      const mutatesCapture = [...assigned].some((n) => caps.includes(n));
      if (e.async)
        for (const n of caps)
          if (assigned.has(n) && !ctx.cells.has(n)) inner.cells.add(n);
      const paramBinds: string[] = [];
      e.params.forEach((p, i) => {
        paramBinds.push(emitPatternBind(p.pattern,
          `${e.async ? "__args_vec" : "args"}.get(${i})` +
          `.cloned().unwrap_or(Value::Undefined)`, inner));
      });
      const body = e.exprBody
        ? `return ${emitExpr(e.exprBody, inner)};`
        : emitStmts(e.body, inner);
      const capLines = [...new Set(caps)]
        .map((n) => e.async && assigned.has(n) && !ctx.cells.has(n)
          ? `let mut ${rustIdent(n)} = Value::cell(${rustIdent(n)}.clone());`
          : `let mut ${rustIdent(n)} = ${rustIdent(n)}.clone();`)
        .concat(ctx.captureStore
          ? [`let mut ${ctx.captureStore} = ${ctx.captureStore}.clone();`]
          : [])
        .concat(body.includes("__inits")
          ? [`let __inits = __inits.clone();`] : []).join("\n");
      if (e.async && e.generator)
        ctx.loss("T1", "wf2/async-generator",
          "async generator emitted as async function; yield protocol not emitted");
      if (!e.async) {
        const ctor = mutatesCapture ? "Value::func_mut" : "Value::func";
        return `{ ${capLines} ${ctor}(move |args: &[Value]| -> Value { ` +
          `${paramBinds.join("\n")} ${body} Value::Undefined }) }`;
      }
      // Async suspension: the body runs on its own thread via
      // spawn_async; await blocks that thread on the promise condvar
      // with locals/captures/state preserved on its stack, and the
      // caller is released at the first await with the pending
      // promise (sync-prefix handshake in the runtime). Captures are
      // cloned per call so the Fn closure stays reentrant/recursive;
      // mutated captures are cells (above), setters/state are Arcs.
      const perCall = [...new Set(caps)]
        .map((n) => `let mut ${rustIdent(n)} = ${rustIdent(n)}.clone();`)
        .concat(ctx.captureStore
          ? [`let mut ${ctx.captureStore} = ${ctx.captureStore}.clone();`]
          : [])
        .concat(body.includes("__inits")
          ? [`let __inits = __inits.clone();`] : []).join("\n");
      const asyncBody = `${paramBinds.join("\n")} ${body} Value::Undefined`;
      const spawn = ctx.hooks.asyncSpawn?.(asyncBody, ctx) ??
        `spawn_async(move || -> Value { ${asyncBody} })`;
      return `{ ${capLines} Value::func(move |args: &[Value]| -> Value { ` +
        `let __args_vec: Vec<Value> = args.to_vec(); ${perCall} ${spawn} }) }`;
    }
    case "class":
      ctx.loss("T2", "wf2/class", `class ${e.name ?? ""} not emitted as Rust type`);
      return `host(${rustStr("class:" + (e.name ?? "anonymous"))})`;
    case "jsx": {
      if (ctx.hooks.jsx) return ctx.hooks.jsx(e, ctx);
      // No component-layer hook (e.g. JSX in a parameter default):
      // emit the React element object itself, as AOT emitJsx does.
      // jsx_to_node materializes __jsx elements when rendered, so a
      // default render/icon element reaches the host component as a
      // real element instead of Undefined.
      const tag = typeof e.tag === "string"
        ? (/^[A-Z]/.test(e.tag)
          ? emitExpr({ k: "name", name: e.tag } as Expr, ctx)
          : `Value::s(${rustStr(e.tag)})`)
        : emitExpr(e.tag, ctx);
      const attrParts: string[] = [];
      for (const a of e.attrs) {
        if ("spread" in a) {
          attrParts.push(`{ let __src = ${emitExpr(a.spread, ctx)}; for __k in __src.keys() { __attrs.push((__k.clone(), __src.member(&__k))); } }`);
        } else {
          const v = a.value === true ? "Value::Bool(true)"
            : emitExpr(a.value, ctx);
          attrParts.push(`__attrs.push((${rustStr(a.name)}.to_string(), ${v}));`);
        }
      }
      if (e.style) {
        const styleKey = typeof e.tag === "string"
          && !/^[A-Z]/.test(e.tag) ? "__style" : "__callerStyle";
        // Same contract as aot/emit.ts emitJsx: conditional decls
        // (cva axes) evaluate in source order into __style, the
        // opaque className remainder follows as className, dynamic
        // inline entries last as style. Dropping the conditional
        // arms left element-materialized Buttons base-only.
        const decls = [...e.style.decls.map((d) => [d.property, d.value] as const),
          ...e.style.variantDecls.map((d) => [`${d.variant}:${d.property}`, d.value] as const)];
        const condParts = (e.style.conditionalDecls ?? []).map((cd) => {
          const pairs = [...cd.decls.map((d) => [d.property, d.value] as const),
            ...cd.variantDecls.map((d) => [`${d.variant}:${d.property}`, d.value] as const)];
          return pairs.length
            ? `if (${emitExpr(cd.when, ctx)}).truthy() { ${pairs.map(([k, v]) =>
                `__decls.push((${rustStr(k)}.to_string(), Value::s(${rustStr(v)})));`).join(" ")} }`
            : "";
        }).filter(Boolean);
        if (decls.length || condParts.length)
          attrParts.push(`{ let mut __decls: Vec<(String, Value)> = vec![${decls.map(([k, v]) =>
            `(${rustStr(k)}.to_string(), Value::s(${rustStr(v)}))`).join(", ")}]; ` +
            `${condParts.join(" ")} __attrs.push((${rustStr(styleKey)}.to_string(), Value::object(__decls))); }`);
        if (e.style.classExpr)
          attrParts.push(`__attrs.push(("className".to_string(), ${emitExpr(e.style.classExpr, ctx)}));`);
        const inline = [
          ...(e.style.inlineDynamic ?? []).map((d) => ({ order: d.order ?? 0,
            code: `__pairs.push((${rustStr(d.property)}.to_string(), ${emitExpr(d.value, ctx)}));` })),
          ...(e.style.inlineSpread ?? []).map((sp) => ({ order: sp.order ?? 0,
            code: `{ let __src = ${emitExpr(sp.expr, ctx)}; for __k in __src.keys() { __pairs.push((__k.clone(), __src.member(&__k))); } }` })),
        ].sort((a, b) => a.order - b.order);
        if (inline.length)
          attrParts.push(`{ let mut __pairs: Vec<(String, Value)> = Vec::new(); ` +
            `${inline.map((i) => i.code).join(" ")} __attrs.push(("style".to_string(), Value::object(__pairs))); }`);
      }
      const children = e.children.map((c) => emitExpr(c, ctx)).join(", ");
      return `__rt_jsx(${tag}, { let mut __attrs: Vec<(String, Value)> = Vec::new(); ${attrParts.join(" ")} Value::object(__attrs) }, Value::arr(vec![${children}]))`;
    }
    case "jsxText": return `Value::s(${rustStr(e.text)})`;
    case "await":
      // In an async body this suspends that body's thread until the
      // host promise settles, then resumes with state preserved.
      if (ctx.asyncCtx) return `__rt_await(${emitExpr(e.expr, ctx)})`;
      ctx.loss("T1", "wf2/await-outside-async",
        "await in render/sync context cannot suspend; settled promise " +
        "unwraps, pending yields undefined (Suspense not modelled)");
      return `__rt_await_nonblocking(${emitExpr(e.expr, ctx)})`;
    case "yield":
      ctx.loss("T2", "wf2/yield", "generator yield not emitted");
      return e.expr ? emitExpr(e.expr, ctx) : "Value::Undefined";
    case "seq":
      return `{ ${e.exprs.map((x) => `let _ = ${emitExpr(x, ctx)};`).join(" ")} ` +
        `${e.exprs.length ? emitExpr(e.exprs[e.exprs.length - 1]!, ctx) : "Value::Undefined"} }`;
    case "import": {
      const spec = staticImportSpecifier(e.source);
      if (spec !== null && ctx.hooks.dynamicImport) {
        const hit = ctx.hooks.dynamicImport(spec, ctx);
        if (hit) return hit;
      }
      ctx.loss("T1", "wf2/dynamic-import", spec !== null
        ? `dynamic import('${spec}') has no emitted module or ` +
          `provided host namespace; host binding`
        : "dynamic import() with a non-literal specifier cannot " +
          "resolve statically; host binding");
      return `host("import").call(&[${emitExpr(e.source, ctx)}])`;
    }
    case "importMeta":
      ctx.loss("T1", "wf2/import-meta", "import.meta as host object");
      return `host("import.meta")`;
    case "unsupported":
      ctx.loss("T2", `wf2/unsupported-${e.construct}`,
        `unsupported construct ${e.construct}: ${e.source.slice(0, 80)}`);
      return "Value::Undefined";
  }
}

/** Names referenced from inside a nested function in this node. */
function nestedFnRefs(node: unknown, out = new Set<string>()): Set<string> {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    node.forEach((n) => nestedFnRefs(n, out));
    return out;
  }
  const n = node as Record<string, unknown>;
  if (n.k === "fn") {
    freeNames(n.body, new Set(), out);
    freeNames(n.exprBody, new Set(), out);
    return out;
  }
  for (const v of Object.values(n)) nestedFnRefs(v, out);
  return out;
}

export function emitStmts(stmts: Stmt[], ctx: EmitCtx): string {
  // Forward capture: a direct declaration referenced from a closure
  // in an earlier statement (or in its own initializer, e.g.
  // `let frame = requestAnimationFrame(() => { frame = ... })`)
  // must exist as a shared cell before that closure is created, or
  // the closure cannot capture/assign it (wf2/assign-target).
  // Prebind those names as cells at the list top; the declaration
  // statement then assigns the cell (predeclared path).
  const prebind: string[] = [];
  const declaredAt = new Map<string, number>();
  stmts.forEach((s, i) => {
    if (s.k === "var") {
      for (const d of s.decls)
        for (const n of patternNames(d.pattern))
          if (!declaredAt.has(n)) declaredAt.set(n, i);
    } else if (s.k === "fnDecl" || s.k === "classDecl") {
      if (!declaredAt.has(s.name)) declaredAt.set(s.name, i);
    }
  });
  for (const [name, at] of declaredAt) {
    if (ctx.env.has(name) || ctx.predeclared.has(name)) continue;
    let forward = false;
    for (let i = 0; i < at && !forward; i++)
      forward = nestedFnRefs(stmts[i]).has(name);
    if (!forward) {
      const s = stmts[at]!;
      if (s.k === "var")
        forward = s.decls.some((d) =>
          patternNames(d.pattern).has(name) && d.init
          && nestedFnRefs(d.init).has(name));
    }
    if (!forward) continue;
    // Prebind every name of the declaring statement: the var
    // predeclared path requires all pattern names predeclared.
    const s = stmts[at]!;
    const names = s.k === "var"
      ? [...new Set(s.decls.flatMap((d) => [...patternNames(d.pattern)]))]
      : [name];
    for (const n of names) {
      if (ctx.env.has(n) || ctx.predeclared.has(n)) continue;
      ctx.env.add(n);
      ctx.cells.add(n);
      ctx.predeclared.add(n);
      prebind.push(`let mut ${rustIdent(n)} = Value::cell(Value::Undefined);`);
    }
  }
  const body = stmts.map((s) => emitStmt(s, ctx)).filter(Boolean).join("\n");
  return [...prebind, body].filter(Boolean).join("\n");
}

export function emitStmt(s: Stmt, ctx: EmitCtx): string {
  switch (s.k) {
    case "empty": return "";
    case "expr": {
      if (s.expr.k === "hook" && ctx.hooks.hookStmt) {
        const r = ctx.hooks.hookStmt(s.expr, ctx);
        if (r !== null) return r;
      }
      return `let _ = ${emitExpr(s.expr, ctx)};`;
    }
    case "var": {
      const out: string[] = [];
      for (const d of s.decls) {
        if (d.init?.k === "hook" && ctx.hooks.hookDecl) {
          const r = ctx.hooks.hookDecl(d.pattern, d.init, ctx);
          if (r !== null) { out.push(r); continue; }
        }
        if (d.pattern.k === "name" && d.init?.k === "fn") {
          const free = new Set<string>();
          freeNames(d.init.body, new Set(), free);
          freeNames(d.init.exprBody, new Set(), free);
          if (free.has(d.pattern.name) && !ctx.env.has(d.pattern.name)) {
            ctx.env.add(d.pattern.name);
            ctx.cells.add(d.pattern.name);
            const code = emitExpr(d.init, ctx);
            out.push(`let mut ${rustIdent(d.pattern.name)} = Value::cell(Value::Undefined);`);
            out.push(`${rustIdent(d.pattern.name)}.set_member("__cell", ${code});`);
            continue;
          }
        }
        // Switch CaseBlock binding: pre-bound as a cell at switch
        // entry, so the declaration assigns it (bare `var x;` does
        // not reset it, bare `let x;` initializes undefined).
        const names = [...patternNames(d.pattern)];
        if (names.length &&
            names.every((n) => ctx.predeclared.has(n) ||
              (s.kind === "var" && ctx.env.has(n)))) {
          if (!d.init && s.kind === "var") continue;
          out.push(emitPatternBind(d.pattern,
            d.init ? emitExpr(d.init, ctx) : "Value::Undefined",
            ctx, false));
          continue;
        }
        out.push(emitPatternBind(d.pattern,
          d.init ? emitExpr(d.init, ctx) : "Value::Undefined", ctx));
      }
      return out.join("\n");
    }
    case "fnDecl": {
      // Switch CaseBlock fnDecl is lexical (TDZ until its case
      // executes): assign the pre-bound cell when it runs.
      if (ctx.predeclared.has(s.name))
        return `${rustIdent(s.name)}.set_member("__cell", ${emitExpr(s.fn, ctx)});`;
      // Self-recursive declarations: the name is not bound while the
      // closure is created, so it must not be captured (E0425
      // `let mut v_tick = v_tick.clone()`). Self-reference resolves via
      // global/host and is a named loss.
      const free = new Set<string>();
      freeNames(s.fn.body, new Set(), free);
      freeNames(s.fn.exprBody, new Set(), free);
      const selfRecursive = free.has(s.name) && !ctx.env.has(s.name);
      if (selfRecursive) {
        ctx.env.add(s.name);
        ctx.cells.add(s.name);
        const code = emitExpr(s.fn, ctx);
        return `let mut ${rustIdent(s.name)} = Value::cell(Value::Undefined);\n` +
          `${rustIdent(s.name)}.set_member("__cell", ${code});`;
      }
      const code = emitExpr(s.fn, ctx);
      ctx.env.add(s.name);
      return ctx.cells.has(s.name)
        ? `let mut ${rustIdent(s.name)} = Value::cell(${code});`
        : `let mut ${rustIdent(s.name)} = ${code};`;
    }
    case "classDecl": {
      ctx.env.add(s.name);
      ctx.loss("T2", "wf2/class", `class ${s.name} not emitted`);
      const hostVal = `host(${rustStr("class:" + s.name)})`;
      return ctx.predeclared.has(s.name)
        ? `${rustIdent(s.name)}.set_member("__cell", ${hostVal});`
        : `let mut ${rustIdent(s.name)} = ${hostVal};`;
    }
    case "return": {
      const v = s.value ? emitExpr(s.value, ctx) : "Value::Undefined";
      if (ctx.tryFlow)
        return `{ ${ctx.tryFlow.var} = (1, ${v}, None); break '${ctx.tryFlow.label}; }`;
      if (!s.value) return ctx.returnKind === "node"
        ? "return Node::new(Kind::Fragment);" : "return Value::Undefined;";
      return ctx.returnKind === "node"
        ? `return (${v}).to_node();` : `return ${v};`;
    }
    case "if": {
      const thenCtx = ctx.child(); thenCtx.predeclared = new Set();
      const elseCtx = ctx.child(); elseCtx.predeclared = new Set();
      return `if ${emitExpr(s.cond, ctx)}.truthy() { ${emitStmts(s.then, thenCtx)} }` +
        (s.else ? ` else { ${emitStmts(s.else, elseCtx)} }` : "");
    }
    case "block": {
      const inner = ctx.child(); inner.predeclared = new Set();
      return `{ ${emitStmts(s.body, inner)} }`;
    }
    case "while": {
      const inner = ctx.child();
      const label = ctx.pendingLabel ?? `__loop${switchSeq++}`;
      inner.breakLabel = label; inner.continueLabel = null;
      inner.loopLabel = label; inner.inLoop = true;
      inner.predeclared = new Set();
      inner.breakDepth++; inner.continueDepth++; inner.pendingLabel = null;
      return `'${label}: while ${emitExpr(s.cond, ctx)}.truthy() { ${emitStmts(s.body, inner)} }`;
    }
    case "doWhile": {
      const inner = ctx.child();
      const label = ctx.pendingLabel ?? `__loop${switchSeq++}`;
      inner.breakLabel = label; inner.continueLabel = null;
      inner.loopLabel = label; inner.inLoop = true;
      inner.predeclared = new Set();
      inner.breakDepth++; inner.continueDepth++; inner.pendingLabel = null;
      return `'${label}: loop { ${emitStmts(s.body, inner)} ` +
        `if !${emitExpr(s.cond, ctx)}.truthy() { break; } }`;
    }
    case "for": {
      // Body in a labeled block so `continue` still runs the step.
      // Init/cond/step/body share the for scope (a for-let does not
      // leak past the loop, and shadows a same-named case binding).
      const label = `__for${switchSeq++}`;
      const loopLabel = ctx.pendingLabel ?? `__loop${switchSeq++}`;
      const inner = ctx.child();
      inner.breakLabel = loopLabel; inner.continueLabel = label;
      inner.loopLabel = loopLabel; inner.inLoop = true;
      inner.predeclared = new Set();
      inner.breakDepth++; inner.continueDepth++; inner.pendingLabel = null;
      const init = !s.init ? ""
        : "k" in s.init && (s.init as Stmt).k === "var"
          ? emitStmt(s.init as Stmt, inner)
          : `let _ = ${emitExpr(s.init as Expr, inner)};`;
      return `{ ${init} '${loopLabel}: while ${s.cond ? `${emitExpr(s.cond, inner)}.truthy()` : "true"} { ` +
        `'${label}: { ${emitStmts(s.body, inner)} } ` +
        `${s.step ? `let _ = ${emitExpr(s.step, inner)};` : ""} } }`;
    }
    case "forOf": case "forIn": {
      const inner = ctx.child();
      const loopLabel = ctx.pendingLabel ?? `__loop${switchSeq++}`;
      inner.breakLabel = loopLabel; inner.continueLabel = null;
      inner.loopLabel = loopLabel; inner.inLoop = true;
      inner.predeclared = new Set();
      inner.breakDepth++; inner.continueDepth++; inner.pendingLabel = null;
      const left = s.left as Stmt;
      let bind: string;
      if (left && typeof left === "object" && "k" in left && left.k === "var") {
        bind = emitPatternBind(left.decls[0]!.pattern, "__item.clone()", inner);
      } else if (left && typeof left === "object" && "k" in left) {
        bind = emitPatternBind(left as Pattern, "__item.clone()", inner, false);
      } else bind = "";
      if (s.k === "forOf" && (s as { await?: boolean }).await) {
        // Async iterator protocol, same rt helpers as AOT emission.
        return `{ let __it = __rt_async_iterator(&${emitExpr(s.right, ctx)}); ` +
          `let mut __guard = __rt_iterator_cleanup(&__it); ` +
          `'${loopLabel}: loop { let __res = __rt_await(__rt_iterator_next(&__it)); ` +
          `if __rt_iterator_done(&__res) { __guard.disarm(); break; } ` +
          `let __item = __rt_iterator_value(&__res); ${bind} ` +
          `${emitStmts(s.body, inner)} } }`;
      }
      const iter = s.k === "forOf"
        ? `__rt_method(&${emitExpr(s.right, ctx)}, "slice", &[])`
        : `host("Object").call(&[Value::s("keys"), ${emitExpr(s.right, ctx)}])`;
      if (s.k === "forIn")
        ctx.loss("T1", "wf2/for-in", "for-in keys via host Object.keys");
      return `if let Value::Array(__a) = ${iter} { ` +
        `'${loopLabel}: for __item in __a.lock().unwrap().clone() { ${bind} ${emitStmts(s.body, inner)} } }`;
    }
    case "switch": {
      // JS semantics, not an if-chain: discriminant once (outer
      // scope), CaseBlock shared lexical scope instantiated
      // (direct declarations in any case pre-bound as cells), case
      // tests in source order until the first strict match (a
      // middle default does not
      // stop test evaluation; it is the entry point only when
      // nothing matches), then bodies from the entry index in
      // order, falling through until break/return/continue.
      // Break targets the switch loop; continue keeps the
      // enclosing loop's label/continueLabel.
      const id = switchSeq++;
      const label = `__switch${id}`;
      const disc = emitExpr(s.disc, ctx);
      const inner = ctx.child();
      inner.breakLabel = label;
      inner.breakDepth++;
      inner.pendingLabel = null;
      const declared = new Set<string>();
      for (const c of s.cases) for (const stmt of c.body) {
        if (stmt.k === "var") {
          for (const d of stmt.decls)
            for (const n of patternNames(d.pattern))
              // A `var` naming an existing binding is that binding,
              // not a CaseBlock lexical: do not shadow it.
              if (stmt.kind !== "var" || !ctx.env.has(n))
                declared.add(n);
        } else if (stmt.k === "fnDecl") {
          declared.add(stmt.name);
        } else if (stmt.k === "classDecl" || stmt.k === "enum") {
          declared.add(stmt.name);
        }
      }
      inner.predeclared = declared;
      for (const n of declared) {
        inner.env.add(n);
        inner.cells.add(n);
      }
      const prebind = [...declared].map((n) =>
        `let mut ${rustIdent(n)} = Value::cell(Value::Undefined);`)
        .join("\n");
      const defaultIdx = s.cases.findIndex((c) => !c.test);
      const tests = s.cases.map((c, i) => c.test
        ? `if __start${id} < 0 && __disc${id}.strict_eq(&(${emitExpr(c.test, inner)})) { __start${id} = ${i}; }`
        : "").filter(Boolean).join("\n");
      const bodies = s.cases.map((c, i) => {
        const body = emitStmts(c.body, inner);
        return body ? `if __start${id} <= ${i} { ${body} }` : "";
      }).filter(Boolean).join("\n");
      return `{ let __disc${id} = ${disc}; ${prebind} ` +
        `let mut __start${id}: i64 = -1; ${tests} ` +
        `if __start${id} < 0 { __start${id} = ${defaultIdx >= 0 ? defaultIdx : s.cases.length}; } ` +
        `'${label}: loop { ${bodies} break; } }`;
    }
    case "try": {
      const id = ++switchSeq;
      const label = `__try${id}`, flowVar = `__flow${id}`;
      const bodyCtx = ctx.child();
      bodyCtx.predeclared = new Set();
      bodyCtx.tryFlow = { label, var: flowVar };
      bodyCtx.breakDepth = 0; bodyCtx.continueDepth = 0;
      bodyCtx.labels = new Set(); bodyCtx.pendingLabel = null;
      const body = emitStmts(s.body, bodyCtx);
      const catchCtx = ctx.child();
      catchCtx.predeclared = new Set();
      catchCtx.tryFlow = { label, var: flowVar };
      catchCtx.breakDepth = 0; catchCtx.continueDepth = 0;
      catchCtx.labels = new Set(); catchCtx.pendingLabel = null;
      const bind = s.catchParam
        ? emitPatternBind(s.catchParam, "__err.clone()", catchCtx) : "";
      const catchCode = s.catchBody ? emitStmts(s.catchBody, catchCtx) : "";
      const finallyCtx = ctx.child();
      finallyCtx.predeclared = new Set();
      const finallyCode = s.finallyBody
        ? emitStmts(s.finallyBody, finallyCtx) : "";
      const flow = crossingFlow([s.body, s.catchBody ?? []]);
      const arms: string[] = [];
      if (flow.ret) arms.push(ctx.returnKind === "node"
        ? `1 => return ${flowVar}.1.to_node()` : `1 => return ${flowVar}.1`);
      if (flow.brk && ctx.breakLabel) arms.push(`2 => break '${ctx.breakLabel}`);
      if (flow.cont && (ctx.continueLabel || ctx.inLoop))
        arms.push(ctx.continueLabel
          ? `3 => break '${ctx.continueLabel}`
          : ctx.loopLabel ? `3 => continue '${ctx.loopLabel}`
          : "3 => continue");
      const reemit = ctx.tryFlow
        ? `if ${flowVar}.0 != 0 { ${ctx.tryFlow.var} = ${flowVar}; ` +
          `break '${ctx.tryFlow.label}; }`
        : arms.length
          ? `match ${flowVar}.0 { ${arms.join(", ")}, _ => {} }` : "";
      return `{ let mut ${flowVar}: (u8, Value, Option<String>) = ` +
        `(0, Value::Undefined, None); ` +
        `let __r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| { ` +
        `'${label}: { ${body} } })); ` +
        (s.catchBody
          ? `if let Err(_) = __r { let __err = __rt_take_thrown(); ` +
            `'${label}: { ${bind} ${catchCode} } } `
          : `if let Err(__p) = __r { std::panic::resume_unwind(__p); } `) +
        `${finallyCode} ${reemit} }`;
    }
    case "throw":
      return `__rt_throw(${emitExpr(s.value, ctx)});`;
    case "break": {
      const lbl = s.label ? rustIdent(s.label) : undefined;
      if (lbl && ctx.labels.has(lbl)) return `break '${lbl};`;
      if (ctx.tryFlow && (lbl || ctx.breakDepth === 0)) {
        if (lbl) ctx.loss("T1", "wf2/try-labelled-break",
          `labelled break '${lbl}' crosses try; re-emitted as break of innermost loop`);
        return `{ ${ctx.tryFlow.var} = (2, Value::Undefined, ` +
          `${lbl ? `Some(${rustStr(lbl)}.to_string())` : "None"}); ` +
          `break '${ctx.tryFlow.label}; }`;
      }
      if (lbl) return `break '${lbl};`;
      if (ctx.breakLabel) return `break '${ctx.breakLabel};`;
      ctx.loss("T1", "wf2/break-outside-loop",
        "break outside loop/switch dropped");
      return "";
    }
    case "continue": {
      const lbl = s.label ? rustIdent(s.label) : undefined;
      // Labelled continue to a C-style for still runs its step.
      if (lbl && lbl === ctx.loopLabel && ctx.continueLabel &&
          !ctx.tryFlow)
        return `break '${ctx.continueLabel};`;
      if (lbl && ctx.labels.has(lbl)) return `continue '${lbl};`;
      if (ctx.tryFlow && (lbl || ctx.continueDepth === 0)) {
        if (lbl) ctx.loss("T1", "wf2/try-labelled-continue",
          `labelled continue '${lbl}' crosses try; re-emitted as continue of innermost loop`);
        return `{ ${ctx.tryFlow.var} = (3, Value::Undefined, ` +
          `${lbl ? `Some(${rustStr(lbl)}.to_string())` : "None"}); ` +
          `break '${ctx.tryFlow.label}; }`;
      }
      if (lbl) return `continue '${lbl};`;
      if (ctx.continueLabel) return `break '${ctx.continueLabel};`;
      if (ctx.loopLabel) return `continue '${ctx.loopLabel};`;
      if (ctx.inLoop) return "continue;";
      ctx.loss("T1", "wf2/continue-outside-loop",
        "continue outside loop dropped");
      return "";
    }
    case "label": {
      const inner = ctx.child();
      const name = rustIdent(s.name);
      inner.labels.add(name);
      const single = s.body.length === 1 ? s.body[0]! : null;
      if (single && ["for", "forOf", "forIn", "while", "doWhile"].includes(single.k)) {
        inner.pendingLabel = name;
        return emitStmt(single, inner);
      }
      return `'${name}: { ${emitStmts(s.body, inner)} }`;
    }
    case "enum": {
      ctx.env.add(s.name);
      const members = s.members.map((m, i) =>
        `(${rustStr(m.name)}, ${m.value ? emitExpr(m.value, ctx) : `Value::Num(${i}.0)`})`);
      const enumVal = `Value::obj(vec![${members.join(", ")}])`;
      return ctx.predeclared.has(s.name)
        ? `${rustIdent(s.name)}.set_member("__cell", ${enumVal});`
        : `let mut ${rustIdent(s.name)} = ${enumVal};`;
    }
    case "namespace": {
      ctx.loss("T1", "wf2/namespace", `namespace ${s.name} body emitted inline`);
      const inner = ctx.child(); inner.predeclared = new Set();
      return emitStmts(s.body, inner);
    }
    case "export": return "";
    case "unsupported":
      ctx.loss("T2", `wf2/unsupported-${s.construct}`,
        `unsupported statement ${s.construct}: ${s.source.slice(0, 80)}`);
      return "";
  }
}

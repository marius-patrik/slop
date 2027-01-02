// Lowering: ESTree AST -> slop.convert/1 IR. Generic over the language:
// almost every construct lowers to data the Rust runtime executes; what
// cannot is a named Loss (file:line), never a silent rewrite.
import { resolveUtilityClass, splitVariants } from "./tailwind-extra";
import type {
  Arg, ClassMember, ComponentIndex, Expr, FunctionIndex, JsxAttr, Loss,
  Module, ModuleImport, NodeStyle, ObjProp, Param, Pattern, Stmt,
  StyleDecl, TypeDecl, VariantStyleDecl,
} from "../../ir";
import { parseModule, type AstNode } from "./parser";
import { HOST_BINDINGS, hostImportLossMessage } from "../host";

export type ImportResolver = (source: string, fromFile: string) =>
  { resolved: string | null; kind: ModuleImport["kind"] };

const ASSET_RE = /\.(css|scss|sass|less|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|mp3|mp4|webm|wasm|md|txt|html)$/i;
const HOOK_RE = /^use[A-Z0-9]/;

export type CvaDef = {
  base: string;
  variants: Map<string, Map<string, string>>;
  defaults: Map<string, string>;
  compound: { conds: [string, string][]; classes: string }[];
};

export type CssClassTable = Record<string,
  { decls: StyleDecl[]; variantDecls: VariantStyleDecl[] }>;

/** One app-CSS selector rule whose subject is not a lone class
 *  (`[data-shell-region="statusbar"] > [data-shell-element="git-status"]`,
 *  `@media (max-width: 900px) { ... }`): it cannot flatten into the
 *  class table, so it travels as data and the runtime matches it
 *  against node tag/attrs + ancestors at materialize time. Dropping
 *  these silently lost every attribute-selector chrome rule
 *  (statusbar shedding, titlebar element height). */
export type CssSelectorRule = {
  selector: string;
  /** enclosing at-rule variant, e.g. "@media (max-width: 900px)" */
  variant: string | null;
  decls: StyleDecl[];
};

class Ctx {
  losses: Loss[] = [];
  cssClasses: CssClassTable = {};
  localCssClasses: CssClassTable = {};
  cssVars: Record<string, string> = {};
  /** app CSS files already scanned into the class/selector tables
   *  (scanAppCss): a side-effect import of one is provided as data */
  cssFiles = new Set<string>();
  /** resolvable side-effect stylesheet reader (app/node_modules) */
  assetCss: ((source: string, fromFile: string) =>
    { path: string; text: string } | null) | null = null;
  /** selector rules from imported stylesheets not in the app scan */
  importedSelectorRules: CssSelectorRule[] = [];
  cssClass(name: string) {
    return this.localCssClasses[name] ?? this.cssClasses[name];
  }
  /** import resolver for dynamic-import loss classification */
  resolveImport: ImportResolver = () => ({ resolved: null, kind: "host" });
  cvaDefs = new Map<string, CvaDef>();
  /** module-unique const string bindings (className building blocks) */
  constStrings = new Map<string, string>();
  /** module-unique const class-expression bindings whose init is not a
   *  static string (cn(...) with conditional arms, ternaries): the
   *  init AST inlines into styleOf so its static arms become decls and
   *  its conditional arms conditionalDecls, instead of the whole
   *  className going opaque behind the identifier (a local
   *  `const barClass = cn("relative flex ...", variant === "header"
   *  && "...")` used as className={barClass} lost display:flex on
   *  every path that only carries static decls, stacking the bar's
   *  children vertically). Scope range = enclosing function (or the
   *  module), so inlining never crosses into a scope where the
   *  init's free names mean something else. */
  constClassExprs = new Map<string, {
    init: AstNode; declStart: number; scopeStart: number; scopeEnd: number;
  }>();
  constClassExprStack = new Set<string>();
  private seen = new Set<string>();
  private lineStarts: number[] = [0];
  constructor(public file: string, public source: string) {
    for (let i = 0; i < source.length; i++)
      if (source.charCodeAt(i) === 10) this.lineStarts.push(i + 1);
  }
  line(pos: number): number {
    let lo = 0, hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid]! <= pos) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  }
  loss(tier: "T1" | "T2", construct: string, node: AstNode, message: string,
       dedupe = false) {
    const key = `${construct}|${message}`;
    if (dedupe && this.seen.has(key)) return;
    this.seen.add(key);
    this.losses.push({ tier, construct, file: this.file,
      line: this.line(node?.start ?? 0), message });
  }
  slice(node: AstNode, max = 200): string {
    return this.source.slice(node.start, Math.min(node.end, node.start + max));
  }
  ty(node: any): string | undefined {
    const ann = node?.typeAnnotation?.typeAnnotation;
    return ann ? this.source.slice(ann.start, ann.end) : undefined;
  }
}

function keyName(ctx: Ctx, key: AstNode, computed: boolean): { name: string; computed?: Expr } {
  if (computed) return { name: "", computed: expr(ctx, key) };
  if (key.type === "Identifier" || key.type === "PrivateIdentifier")
    return { name: key.name };
  return { name: String(key.value) };
}

function pattern(ctx: Ctx, node: AstNode): Pattern {
  switch (node.type) {
    case "Identifier": return { k: "name", name: node.name, ty: ctx.ty(node) };
    case "RestElement": return { k: "rest", pattern: pattern(ctx, node.argument) };
    case "AssignmentPattern":
      return { k: "default", pattern: pattern(ctx, node.left), value: expr(ctx, node.right) };
    case "ArrayPattern":
      return { k: "array", items: node.elements.map((e: any) => e ? pattern(ctx, e) : null) };
    case "ObjectPattern": {
      const props: { key: string; computed?: Expr; value: Pattern }[] = [];
      let rest: string | undefined;
      for (const p of node.properties) {
        if (p.type === "RestElement") { rest = p.argument.name; continue; }
        const k = keyName(ctx, p.key, p.computed);
        props.push({ key: k.name, computed: k.computed, value: pattern(ctx, p.value) });
      }
      return { k: "object", props, rest };
    }
    case "TSParameterProperty":
      return pattern(ctx, node.parameter); // flag carried on Param, see params()
    case "MemberExpression":
      return node.computed
        ? { k: "index", object: expr(ctx, node.object), index: expr(ctx, node.property) }
        : { k: "member", object: expr(ctx, node.object),
            name: node.property.name ?? String(node.property.value) };
    default:
      ctx.loss("T2", `convert/pattern-${node.type}`, node, `unsupported pattern ${node.type}`);
      return { k: "name", name: "_unsupported" };
  }
}

function params(ctx: Ctx, list: AstNode[]): Param[] {
  return list.map((p) => {
    if (p.decorators?.length)
      ctx.loss("T2", "convert/param-decorator", p, "parameter decorator not represented");
    return { pattern: pattern(ctx, p), ty: ctx.ty(p), optional: p.optional || undefined,
      paramProperty: p.type === "TSParameterProperty" || undefined };
  });
}

function args(ctx: Ctx, list: AstNode[]): Arg[] {
  return list.map((a) => a.type === "SpreadElement"
    ? { spread: true, expr: expr(ctx, a.argument) }
    : { expr: expr(ctx, a) });
}

function fnExpr(ctx: Ctx, node: AstNode, arrow = false): Expr {
  const isBlock = node.body?.type === "BlockStatement";
  return {
    k: "fn", name: node.id?.name, params: params(ctx, node.params ?? []),
    body: isBlock ? stmts(ctx, node.body.body) : [],
    exprBody: !isBlock && node.body ? expr(ctx, node.body) : undefined,
    async: node.async || undefined, generator: node.generator || undefined,
    arrow: arrow || undefined,
    retTy: node.returnType ? ctx.source.slice(
      node.returnType.typeAnnotation.start, node.returnType.typeAnnotation.end) : undefined,
  };
}

function classExpr(ctx: Ctx, node: AstNode): Expr {
  const members: ClassMember[] = [];
  for (const m of node.body?.body ?? []) {
    const decorators = (m.decorators ?? []).map((d: any) => expr(ctx, d.expression));
    if (m.type === "StaticBlock") {
      members.push({ kind: "staticBlock", name: "", body: stmts(ctx, m.body), decorators });
      continue;
    }
    const k = keyName(ctx, m.key, m.computed);
    const priv = m.key?.type === "PrivateIdentifier";
    if (m.type === "MethodDefinition" || m.type === "TSAbstractMethodDefinition") {
      members.push({ kind: m.kind === "constructor" ? "method" : m.kind,
        name: m.kind === "constructor" ? "constructor" : k.name,
        computed: k.computed, static: m.static || undefined, private: priv || undefined,
        value: m.value ? fnExpr(ctx, m.value) : undefined, decorators });
    } else if (m.type === "PropertyDefinition" || m.type === "AccessorProperty" ||
               m.type === "TSAbstractPropertyDefinition") {
      members.push({ kind: "field", name: k.name, computed: k.computed,
        static: m.static || undefined, private: priv || undefined,
        value: m.value ? expr(ctx, m.value) : undefined, decorators });
    } else {
      ctx.loss("T2", `convert/class-member-${m.type}`, m, `unsupported class member ${m.type}`);
    }
  }
  // Class semantics are implemented in the AOT emitter + runtime
  // (constructor, fields, methods, accessors, statics, static blocks,
  // computed keys, class decorators, super construction). The loss
  // remains only for the named remainder: member decorators and
  // #private brand checks (private names are stored, not branded).
  const remainder: string[] = [];
  if (members.some((m) => m.decorators.length)) remainder.push("member decorators");
  if (members.some((m) => m.private)) remainder.push("#private brand checks");
  if (remainder.length)
    ctx.loss("T1", "convert/class", node,
      `class remainder not implemented: ${remainder.join(", ")}`, true);
  return { k: "class", name: node.id?.name,
    super: node.superClass ? expr(ctx, node.superClass) : undefined,
    members,
    decorators: (node.decorators ?? []).map((d: any) => expr(ctx, d.expression)) };
}

function kebab(s: string): string {
  return s.startsWith("--") ? s : s.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
}

function styleOf(ctx: Ctx, node: AstNode, classVal: AstNode | undefined,
                 styleVal: AstNode | undefined): NodeStyle | undefined {
  if (!classVal && !styleVal) return undefined;
  const st: NodeStyle = { decls: [], variantDecls: [], unknownClasses: [] };
  const addStatic = (text: string) => {
    for (const cls of text.split(/\s+/).filter(Boolean)) {
      // Template prefix fragment (codicon-${name}): the runtime
      // classExpr carries the full token; this is not a class.
      if (cls.endsWith("-") && cls.length > 1) continue;
      const { variants, base } = splitVariants(cls);
      const decls = resolveUtilityClass(base);
      if (!decls && ctx.cssClass(base)) {
        const entry = ctx.cssClass(base)!;
        for (const d of entry.decls)
          if (variants.length) st.variantDecls.push({ variant: variants.join(":"), ...d });
          else st.decls.push(d);
        for (const d of entry.variantDecls)
          st.variantDecls.push(variants.length
            ? { ...d, variant: [...variants, d.variant].join(":") } : d);
        continue;
      }
      if (!decls) {
        // Loss deferred to resolveUnknownClasses: cross-module CSS
        // and marker classes resolve there; emitting here was stale.
        if (!st.unknownClasses.includes(cls)) st.unknownClasses.push(cls);
        continue;
      }
      for (const d of decls)
        if (variants.length) st.variantDecls.push({ variant: variants.join(":"), ...d });
        else st.decls.push(d);
    }
  };
  const addConditional = (when: Expr, text: string) => {
    const entry: NonNullable<NodeStyle["conditionalDecls"]>[number] =
      { when, decls: [], variantDecls: [] };
    for (const cls of text.split(/\s+/).filter(Boolean)) {
      if (cls.endsWith("-") && cls.length > 1) continue;
      const { variants, base } = splitVariants(cls);
      const decls = resolveUtilityClass(base);
      if (!decls && ctx.cssClass(base)) {
        const css = ctx.cssClass(base)!;
        for (const d of css.decls)
          if (variants.length) entry.variantDecls.push({ variant: variants.join(":"), ...d });
          else entry.decls.push(d);
        for (const d of css.variantDecls)
          entry.variantDecls.push(variants.length
            ? { ...d, variant: [...variants, d.variant].join(":") } : d);
        continue;
      }
      if (!decls) {
        // Loss deferred to resolveUnknownClasses: cross-module CSS
        // and marker classes resolve there; emitting here was stale.
        if (!st.unknownClasses.includes(cls)) st.unknownClasses.push(cls);
        continue;
      }
      for (const d of decls)
        if (variants.length) entry.variantDecls.push({ variant: variants.join(":"), ...d });
        else entry.decls.push(d);
    }
    if (entry.decls.length || entry.variantDecls.length)
      (st.conditionalDecls ??= []).push(entry);
  };
  // Expand className expressions that are data: literals, cn/clsx/twMerge
  // argument lists, cond && "x", ternaries, {cls: cond} objects, and cva
  // variant calls (buttonVariants({variant, size})) resolved against the
  // cva definition in this module. Returns false if any part is opaque.
  const opaque: Expr[] = [];
  const addClassExpr = (v: AstNode, when?: Expr): boolean => {
    const put = (text: string) => when ? addConditional(when, text) : addStatic(text);
    if (v.type === "Literal" && typeof v.value === "string") { put(v.value); return true; }
    if (v.type === "Literal" && v.value == null) return true;
    if (v.type === "Identifier" && (v.name === "undefined")) return true;
    if (v.type === "Identifier" && ctx.constStrings.has(v.name)) {
      put(ctx.constStrings.get(v.name)!); return true;
    }
    if (v.type === "Identifier" && ctx.constClassExprs.has(v.name)
        && !ctx.constClassExprStack.has(v.name)) {
      const entry = ctx.constClassExprs.get(v.name)!;
      // Only inline at a use site inside the declaring scope, after
      // the declaration: the init's free names (variant, multiline)
      // resolve there exactly as they did at the const.
      if (node.start > entry.declStart
          && node.start >= entry.scopeStart && node.start <= entry.scopeEnd) {
        ctx.constClassExprStack.add(v.name);
        const ok = addClassExpr(entry.init, when);
        ctx.constClassExprStack.delete(v.name);
        return ok;
      }
    }
    if (v.type === "TemplateLiteral") {
      // Static quasis resolve now; interpolations recurse (ternaries,
      // &&, const strings); opaque interpolations are collected as the
      // runtime remainder, never the whole template.
      let ok = true;
      v.quasis.forEach((q: any, i: number) => {
        put(q.value.cooked ?? "");
        const e = v.expressions[i];
        if (e && !addClassExpr(e, when)) ok = false;
      });
      return ok;
    }
    if (v.type === "BinaryExpression" && v.operator === "+") {
      const a = addClassExpr(v.left, when);
      const b = addClassExpr(v.right, when);
      return a && b;
    }
    if (v.type === "LogicalExpression" && (v.operator === "||" || v.operator === "??")) {
      const a = addClassExpr(v.left, when);
      const notLeft: Expr = v.operator === "||"
        ? { k: "unary", op: "!", expr: expr(ctx, v.left), prefix: true }
        : { k: "binary", op: "==", left: expr(ctx, v.left),
            right: { k: "lit", value: null } };
      const w: Expr = when ? { k: "binary", op: "&&", left: when, right: notLeft }
        : notLeft;
      const b = addClassExpr(v.right, w);
      return a && b;
    }
    if (v.type === "CallExpression" && v.callee.type === "MemberExpression" &&
        !v.callee.computed && v.callee.property.name === "join") {
      // [a, b].join(" ") / [a, b].filter(Boolean).join(" ")
      let obj = v.callee.object;
      if (obj.type === "CallExpression" && obj.callee.type === "MemberExpression" &&
          obj.callee.property.name === "filter") obj = obj.callee.object;
      if (obj.type === "ArrayExpression")
        return obj.elements.every((e: any) => !e || addClassExpr(e, when));
    }
    if (v.type === "ArrayExpression")
      return v.elements.every((e: any) => e && addClassExpr(e, when));
    if (v.type === "ObjectExpression") {
      let ok = true;
      for (const p of v.properties) {
        if (p.type !== "Property") { ok = false; continue; }
        const cls = keyName(ctx, p.key, p.computed).name;
        const cond: Expr = { k: "binary", op: "&&",
          left: when ?? { k: "lit", value: true }, right: expr(ctx, p.value) };
        put2(cond, cls);
      }
      return ok;
    }
    if (v.type === "LogicalExpression" && v.operator === "&&") {
      const cond: Expr = { k: "binary", op: "&&",
        left: when ?? { k: "lit", value: true }, right: expr(ctx, v.left) };
      return addClassExpr(v.right, cond);
    }
    if (v.type === "ConditionalExpression") {
      const c = expr(ctx, v.test);
      const t: Expr = { k: "binary", op: "&&",
        left: when ?? { k: "lit", value: true }, right: c };
      const f: Expr = { k: "binary", op: "&&",
        left: when ?? { k: "lit", value: true },
        right: { k: "unary", op: "!", expr: c, prefix: true } };
      const a = addClassExpr(v.consequent, t);
      const b = addClassExpr(v.alternate, f);
      return a && b;
    }
    if (v.type === "CallExpression" && v.callee.type === "Identifier") {
      const name = v.callee.name;
      if (["cn", "clsx", "twMerge", "classNames", "cx"].includes(name))
        return v.arguments.every((a: any) => addClassExpr(a, when));
      const def = ctx.cvaDefs.get(name);
      if (def) return addCvaCall(def, v, when);
    }
    const leaf = expr(ctx, v);
    opaque.push(when ? { k: "binary", op: "&&", left: when, right: leaf } : leaf);
    return false;
  };
  const put2 = (when: Expr, text: string) => addConditional(when, text);
  const addCvaCall = (def: CvaDef, v: AstNode, when?: Expr): boolean => {
    let ok = true;
    const put = (text: string, cond?: Expr) => {
      const w = cond && when ? { k: "binary", op: "&&", left: when, right: cond } as Expr
        : cond ?? when;
      if (w) addConditional(w, text); else addStatic(text);
    };
    put(def.base);
    const arg = v.arguments[0];
    const props = new Map<string, AstNode>();
    if (arg?.type === "ObjectExpression")
      for (const p of arg.properties)
        if (p.type === "Property")
          props.set(keyName(ctx, p.key, p.computed).name, p.value);
    const axisCond = new Map<string, (option: string) => Expr>();
    for (const [axis, options] of def.variants) {
      const val = props.get(axis);
      const dflt = def.defaults.get(axis);
      if (val?.type === "Literal") {
        const cls = options.get(String(val.value));
        if (cls) put(cls);
        axisCond.set(axis, (o) => ({ k: "lit", value: o === String(val.value) }));
        continue;
      }
      const valExpr: Expr = val ? expr(ctx, val) : { k: "undef" };
      axisCond.set(axis, (o) => {
        const eq: Expr = { k: "binary", op: "===", left: valExpr,
          right: { k: "lit", value: o === "true" ? true : o === "false" ? false : o } };
        return o === dflt
          ? { k: "binary", op: "||", left: eq,
              right: { k: "binary", op: "==", left: valExpr, right: { k: "lit", value: null } } }
          : eq;
      });
      for (const [option, cls] of options) if (cls) put(cls, axisCond.get(axis)!(option));
    }
    for (const comp of def.compound) {
      let cond: Expr = { k: "lit", value: true };
      for (const [axis, option] of comp.conds) {
        const f = axisCond.get(axis);
        if (!f) { ok = false; continue; }
        cond = { k: "binary", op: "&&", left: cond, right: f(option) };
      }
      put(comp.classes, cond);
    }
    for (const [k, val] of props) {
      if (k === "class" || k === "className") {
        if (!addClassExpr(val, when)) ok = false;
      } else if (!def.variants.has(k)) ok = false;
    }
    return ok;
  };
  if (classVal) {
    const v = classVal.type === "JSXExpressionContainer" ? classVal.expression : classVal;
    if (!addClassExpr(v)) {
      // Opaque remainder is kept as an expression and resolved at render
      // against the canonical utility table emitted as data with the
      // crate (emit.ts classTableRs + __rt_apply_classes in value.rs);
      // classes outside the table land in Style.extra by name there.
      st.classExpr = opaque.length === 1 ? opaque[0]
        : { k: "array", items: opaque.map((e) => ({ expr: e })) };
    }
  }
  if (styleVal) {
    const v = styleVal.type === "JSXExpressionContainer" ? styleVal.expression : styleVal;
    if (v.type === "ObjectExpression") {
      let order = 0;
      for (const p of v.properties) {
        if (p.type === "SpreadElement") {
          (st.inlineSpread ??= []).push(
            { expr: expr(ctx, p.argument), order: order++ });
          continue;
        }
        if (p.computed) {
          (st.inlineSpread ??= []).push({ order: order++, expr:
            { k: "object", props: [{
              key: "", computed: expr(ctx, p.key),
              value: expr(ctx, p.value), kind: "init" }] } });
          continue;
        }
        const name = kebab(keyName(ctx, p.key, p.computed).name);
        const val = p.value;
        if (val.type === "Literal" && (typeof val.value === "string" || typeof val.value === "number"))
          st.decls.push({ property: name, value: String(val.value) });
        else (st.inlineDynamic ??= []).push(
          { property: name, value: expr(ctx, val), order: order++ });
      }
    } else {
      // Non-object style (prop, conditional, call result): kept as an
      // expression; __rt_apply_style_object applies its entries at
      // render with React inline-style semantics.
      (st.inlineSpread ??= []).push({ expr: expr(ctx, v) });
    }
  }
  return st;
}

function jsx(ctx: Ctx, node: AstNode): Expr {
  if (node.type === "JSXFragment")
    return { k: "jsx", tag: "", attrs: [],
      children: jsxChildren(ctx, node.children) };
  const open = node.openingElement;
  let tag: string | Expr;
  const nameNode = open.name;
  if (nameNode.type === "JSXIdentifier") tag = nameNode.name;
  else if (nameNode.type === "JSXMemberExpression") {
    const parts: string[] = [];
    let cur: any = nameNode;
    while (cur.type === "JSXMemberExpression") { parts.unshift(cur.property.name); cur = cur.object; }
    parts.unshift(cur.name);
    tag = { k: "member", object: { k: "name", name: parts[0]! },
      name: parts.slice(1).join(".") };
    // runtime resolves dotted member chain by splitting name on '.'
  } else if (nameNode.type === "JSXNamespacedName")
    tag = `${nameNode.namespace.name}:${nameNode.name.name}`;
  else tag = String(nameNode.name ?? "?");

  const attrs: JsxAttr[] = [];
  let classVal: AstNode | undefined, styleVal: AstNode | undefined, key: Expr | undefined;
  for (const a of open.attributes) {
    if (a.type === "JSXSpreadAttribute") { attrs.push({ spread: expr(ctx, a.argument) }); continue; }
    const name = a.name.type === "JSXNamespacedName"
      ? `${a.name.namespace.name}:${a.name.name.name}` : a.name.name;
    if (name === "className" || name === "class") { classVal = a.value ?? undefined; continue; }
    if (name === "style") { styleVal = a.value ?? undefined; continue; }
    const value: Expr | true = a.value == null ? true
      : a.value.type === "JSXExpressionContainer"
        ? (a.value.expression.type === "JSXEmptyExpression" ? true : expr(ctx, a.value.expression))
        : { k: "lit", value: a.value.value };
    if (name === "key" && value !== true) key = value;
    attrs.push({ name, value });
  }
  return { k: "jsx", tag, attrs, children: jsxChildren(ctx, node.children),
    style: styleOf(ctx, node, classVal, styleVal), key };
}

function jsxChildren(ctx: Ctx, children: AstNode[]): Expr[] {
  const out: Expr[] = [];
  for (const c of children ?? []) {
    if (c.type === "JSXText") {
      // JSX whitespace rules: collapse lines, trim blank edges.
      const text = c.value.split("\n").map((l: string) => l.trim())
        .filter(Boolean).join(" ");
      if (text) out.push({ k: "jsxText", text });
    } else if (c.type === "JSXExpressionContainer") {
      if (c.expression.type !== "JSXEmptyExpression") out.push(expr(ctx, c.expression));
    } else if (c.type === "JSXSpreadChild") {
      ctx.loss("T2", "convert/jsx-spread-child", c, "JSX spread child not represented");
      out.push({ k: "unsupported", construct: "convert/jsx-spread-child", source: ctx.slice(c) });
    } else out.push(expr(ctx, c));
  }
  return out;
}

/** Statically-known string value of an AST node, or null: literal,
 * template over static/const parts, `+` concat, a module-unique const
 * string binding, type assertions erased. Generic constant folding —
 * used for dynamic-import specifiers so a const/template specifier
 * lowers to the same literal every later stage resolves. */
function staticString(ctx: Ctx, node: AstNode): string | null {
  switch (node?.type) {
    case "Literal":
      return typeof node.value === "string" ? node.value : null;
    case "Identifier":
      return ctx.constStrings.get(node.name) ?? null;
    case "TemplateLiteral": {
      let out = "";
      for (let i = 0; i < node.quasis.length; i++) {
        out += node.quasis[i].value.cooked ?? node.quasis[i].value.raw;
        const e = node.expressions[i];
        if (e) {
          const v = staticString(ctx, e);
          if (v === null) return null;
          out += v;
        }
      }
      return out;
    }
    case "BinaryExpression": {
      if (node.operator !== "+") return null;
      const a = staticString(ctx, node.left);
      const b = staticString(ctx, node.right);
      return a !== null && b !== null ? a + b : null;
    }
    case "TSAsExpression": case "TSSatisfiesExpression":
    case "TSNonNullExpression": case "TSTypeAssertion":
    case "ParenthesizedExpression":
      return staticString(ctx, node.expression);
    default:
      return null;
  }
}

function expr(ctx: Ctx, node: AstNode): Expr {
  switch (node.type) {
    case "Literal": {
      if (node.regex) return { k: "regex", pattern: node.regex.pattern, flags: node.regex.flags };
      if (node.bigint != null) return { k: "bigint", value: String(node.bigint) };
      return { k: "lit", value: node.value ?? null };
    }
    case "Identifier":
      return node.name === "undefined" ? { k: "undef" } : { k: "name", name: node.name };
    case "ThisExpression": return { k: "this" };
    case "Super": return { k: "super" };
    case "ChainExpression": return expr(ctx, node.expression);
    case "TSAsExpression": case "TSSatisfiesExpression":
    case "TSNonNullExpression": case "TSTypeAssertion":
    case "TSInstantiationExpression":
      return expr(ctx, node.expression); // type-level only, erased exactly
    case "MemberExpression": {
      if (node.property?.type === "PrivateIdentifier")
        return { k: "private", object: expr(ctx, node.object), name: node.property.name };
      if (node.computed)
        return { k: "index", object: expr(ctx, node.object),
          index: expr(ctx, node.property), optional: node.optional || undefined };
      return { k: "member", object: expr(ctx, node.object),
        name: node.property.name ?? String(node.property.value),
        optional: node.optional || undefined };
    }
    case "CallExpression": {
      const callee = node.callee;
      if (callee.type === "Identifier" && HOOK_RE.test(callee.name))
        return { k: "hook", name: callee.name, args: args(ctx, node.arguments) };
      // React.useState / React.useMemo etc are the same hooks.
      if (callee.type === "MemberExpression" && !callee.computed
          && callee.object?.type === "Identifier"
          && callee.object.name === "React"
          && HOOK_RE.test(callee.property?.name ?? ""))
        return { k: "hook", name: callee.property.name,
          args: args(ctx, node.arguments) };
      return { k: "call", callee: expr(ctx, callee), args: args(ctx, node.arguments),
        optional: node.optional || undefined };
    }
    case "NewExpression":
      return { k: "new", callee: expr(ctx, node.callee), args: args(ctx, node.arguments) };
    case "BinaryExpression": case "LogicalExpression":
      return { k: "binary", op: node.operator, left: expr(ctx, node.left), right: expr(ctx, node.right) };
    case "UnaryExpression":
      return { k: "unary", op: node.operator, expr: expr(ctx, node.argument), prefix: node.prefix };
    case "UpdateExpression":
      return { k: "update", op: node.operator, target: expr(ctx, node.argument), prefix: node.prefix };
    case "AssignmentExpression": {
      const target = (node.left.type === "ObjectPattern" || node.left.type === "ArrayPattern")
        ? pattern(ctx, node.left) : expr(ctx, node.left);
      return { k: "assign", op: node.operator, target, value: expr(ctx, node.right) };
    }
    case "ConditionalExpression":
      return { k: "cond", cond: expr(ctx, node.test), then: expr(ctx, node.consequent), else: expr(ctx, node.alternate) };
    case "TemplateLiteral": {
      const parts: (string | Expr)[] = [];
      node.quasis.forEach((q: any, i: number) => {
        parts.push(q.value.cooked ?? q.value.raw);
        if (i < node.expressions.length) parts.push(expr(ctx, node.expressions[i]));
      });
      return { k: "template", parts };
    }
    case "TaggedTemplateExpression": {
      const t = node.quasi;
      const parts: (string | Expr)[] = [];
      t.quasis.forEach((q: any, i: number) => {
        parts.push(q.value.cooked ?? q.value.raw);
        if (i < t.expressions.length) parts.push(expr(ctx, t.expressions[i]));
      });
      return { k: "tagged", tag: expr(ctx, node.tag), parts,
        raw: t.quasis.map((q: any) => q.value.raw) };
    }
    case "ArrayExpression":
      return { k: "array", items: node.elements.map((e: any) => e == null ? null
        : e.type === "SpreadElement" ? { spread: true, expr: expr(ctx, e.argument) }
        : { expr: expr(ctx, e) }) };
    case "ObjectExpression": {
      const props: ObjProp[] = [];
      for (const p of node.properties) {
        if (p.type === "SpreadElement") { props.push({ spread: expr(ctx, p.argument) }); continue; }
        const k = keyName(ctx, p.key, p.computed);
        props.push({ key: k.name, computed: k.computed,
          value: expr(ctx, p.value), kind: p.kind ?? "init" });
      }
      return { k: "object", props };
    }
    case "ArrowFunctionExpression": return fnExpr(ctx, node, true);
    case "FunctionExpression": return fnExpr(ctx, node);
    case "ClassExpression": return classExpr(ctx, node);
    case "JSXElement": case "JSXFragment": return jsx(ctx, node);
    case "AwaitExpression": return { k: "await", expr: expr(ctx, node.argument) };
    case "YieldExpression":
      return { k: "yield", expr: node.argument ? expr(ctx, node.argument) : undefined,
        delegate: node.delegate || undefined };
    case "SequenceExpression":
      return { k: "seq", exprs: node.expressions.map((e: any) => expr(ctx, e)) };
    case "ImportExpression": {
      // One loss owner per site, named exactly: a statically-known
      // specifier that resolves to a converted module or a provided
      // host package is NOT a loss here — the emitting stage resolves
      // its namespace promise (crate-graph edge / host namespace),
      // and counting it here too was the double count. The frontend
      // loss remains only where no stage can resolve it: a truly
      // dynamic specifier, an unresolved specifier, or a host package
      // that is partial/missing in the canonical registry.
      // Conditional specifier with statically-known branches:
      // import(cond ? "./a" : "./b") lowers to a conditional of two
      // literal imports, each classified/resolved on its own. The
      // test evaluates once, exactly as JS evaluates the specifier.
      const lowerImport = (src: AstNode): Expr | null => {
        const inner = src?.type === "TSAsExpression"
          || src?.type === "ParenthesizedExpression"
          ? src.expression : src;
        if (inner?.type === "ConditionalExpression") {
          const then = lowerImport(inner.consequent);
          const els = then && lowerImport(inner.alternate);
          if (then && els)
            return { k: "cond", cond: expr(ctx, inner.test),
              then, else: els };
          return null;
        }
        if (inner?.type === "LogicalExpression") {
          // Static left operand decides ||/&&/?? exactly.
          const left = staticString(ctx, inner.left);
          if (left !== null) {
            const pickLeft = inner.operator === "??"
              || (inner.operator === "||" && left !== "")
              || (inner.operator === "&&" && left === "");
            return pickLeft ? lowerImport(inner.left)
              : lowerImport(inner.right);
          }
          return null;
        }
        const branchSpec = staticString(ctx, inner);
        if (branchSpec === null) return null;
        return classifyImport(branchSpec);
      };
      const classifyImport = (spec: string): Expr => {
        const r = ASSET_RE.test(spec)
          ? { resolved: null, kind: "asset" as const }
          : ctx.resolveImport(spec, ctx.file);
        if (r.kind === "host") {
          const pkg = HOST_BINDINGS[spec];
          if (!pkg)
            ctx.loss("T1", "convert/dynamic-import", node,
              `dynamic import('${spec}') has no provided host namespace; ` +
              `host binding`, true);
          else if (pkg.tier === "partial"
              && !(pkg.partialSymbols && pkg.partialSymbols.length === 0))
            ctx.loss("T1", "convert/dynamic-import", node,
              `dynamic import('${spec}') resolves to a partial host ` +
              `namespace: ${pkg.remainder}`, true);
        } else if (r.kind === "unresolved") {
          ctx.loss("T1", "convert/dynamic-import", node,
            `dynamic import('${spec}') cannot resolve to a converted ` +
            `module; host binding`, true);
        }
        return { k: "import", source: { k: "lit", value: spec } };
      };
      const lowered = lowerImport(node.source);
      if (lowered) return lowered;
      const spec = staticString(ctx, node.source);
      if (spec === null) {
        ctx.loss("T1", "convert/dynamic-import", node,
          "dynamic import() with a non-literal specifier cannot " +
          "resolve statically; host binding", true);
        return { k: "import", source: expr(ctx, node.source) };
      }
      const r = ASSET_RE.test(spec)
        ? { resolved: null, kind: "asset" as const }
        : ctx.resolveImport(spec, ctx.file);
      if (r.kind === "host") {
        const pkg = HOST_BINDINGS[spec];
        if (!pkg)
          ctx.loss("T1", "convert/dynamic-import", node,
            `dynamic import('${spec}') has no provided host namespace; ` +
            `host binding`, true);
        else if (pkg.tier === "partial"
            && !(pkg.partialSymbols && pkg.partialSymbols.length === 0))
          ctx.loss("T1", "convert/dynamic-import", node,
            `dynamic import('${spec}') resolves to a partial host ` +
            `namespace: ${pkg.remainder}`, true);
      } else if (r.kind === "unresolved") {
        ctx.loss("T1", "convert/dynamic-import", node,
          `dynamic import('${spec}') cannot resolve to a converted ` +
          `module; host binding`, true);
      }
      // Folded to a literal: module-info crate edges and both emit
      // stages derive the specifier via staticImportSpecifier.
      return { k: "import", source: { k: "lit", value: spec } };
    }
    case "MetaProperty":
      if (node.meta?.name === "import") return { k: "importMeta" };
      ctx.loss("T2", "convert/meta-property", node, `unsupported meta property ${ctx.slice(node, 60)}`);
      return { k: "unsupported", construct: "convert/meta-property", source: ctx.slice(node) };
    case "ParenthesizedExpression": return expr(ctx, node.expression);
    default:
      ctx.loss("T2", `convert/expr-${node.type}`, node, `unsupported expression ${node.type}`);
      return { k: "unsupported", construct: `convert/expr-${node.type}`, source: ctx.slice(node) };
  }
}

function block(ctx: Ctx, node: AstNode | null): Stmt[] {
  if (!node) return [];
  return node.type === "BlockStatement" ? stmts(ctx, node.body) : stmts(ctx, [node]);
}

function stmts(ctx: Ctx, list: AstNode[]): Stmt[] {
  const out: Stmt[] = [];
  for (const s of list) out.push(...stmt(ctx, s));
  return out;
}

/** Ambient `declare const/function/class X`: a host/build-provided
 * global binding. Lower to a const reading globalThis.X (undefined
 * when the host does not provide it, matching typeof checks) with a
 * named host-obligation loss — never an unresolved name. */
function ambientDecl(ctx: Ctx, node: AstNode, names: string[]): Stmt[] {
  return names.map((name) => {
    ctx.loss("T1", "convert/ambient-declare", node,
      `ambient declare '${name}' is host/build-provided; read from globalThis`, true);
    return { k: "var" as const, line: ctx.line(node.start), kind: "const" as const,
      decls: [{ pattern: { k: "name" as const, name },
        init: { k: "member" as const,
          object: { k: "name" as const, name: "globalThis" }, name } }] };
  });
}

function stmt(ctx: Ctx, node: AstNode): Stmt[] {
  switch (node.type) {
    case "ExpressionStatement":
      if (node.directive) return [{ k: "empty" }]; // "use strict" etc.
      return [{ k: "expr", expr: expr(ctx, node.expression) }];
    case "VariableDeclaration":
      if (node.declare) return ambientDecl(ctx, node,
        node.declarations.flatMap((d: any) => patternNamesOf(d.id)));
      return [{ k: "var", line: ctx.line(node.start), kind: node.kind, decls: node.declarations.map((d: any) => ({
        pattern: pattern(ctx, d.id), init: d.init ? expr(ctx, d.init) : undefined,
        ty: ctx.ty(d.id) })) }];
    case "FunctionDeclaration":
      if (!node.body && !node.declare) return []; // overload signature
      if (node.declare) return ambientDecl(ctx, node,
        node.id?.name ? [node.id.name] : []);
      return [{ k: "fnDecl", name: node.id?.name ?? "default", fn: fnExpr(ctx, node), line: ctx.line(node.start) }];
    case "ClassDeclaration":
      if (node.declare) return ambientDecl(ctx, node,
        node.id?.name ? [node.id.name] : []);
      return [{ k: "classDecl", name: node.id?.name ?? "default", class: classExpr(ctx, node), line: ctx.line(node.start) }];
    case "ReturnStatement":
      return [{ k: "return", value: node.argument ? expr(ctx, node.argument) : undefined }];
    case "IfStatement":
      return [{ k: "if", cond: expr(ctx, node.test), then: block(ctx, node.consequent),
        else: node.alternate ? block(ctx, node.alternate) : undefined }];
    case "BlockStatement": return [{ k: "block", body: stmts(ctx, node.body) }];
    case "ForStatement":
      return [{ k: "for",
        init: node.init ? (node.init.type === "VariableDeclaration"
          ? stmt(ctx, node.init)[0] : expr(ctx, node.init)) : undefined,
        cond: node.test ? expr(ctx, node.test) : undefined,
        step: node.update ? expr(ctx, node.update) : undefined,
        body: block(ctx, node.body) }];
    case "ForInStatement": case "ForOfStatement": {
      const left = node.left.type === "VariableDeclaration" ? stmt(ctx, node.left)[0]!
        : (node.left.type === "ObjectPattern" || node.left.type === "ArrayPattern")
          ? pattern(ctx, node.left) : expr(ctx, node.left);
      return [{ k: node.type === "ForInStatement" ? "forIn" : "forOf", left,
        right: expr(ctx, node.right), body: block(ctx, node.body),
        ...(node.await ? { await: true } : {}) } as Stmt];
    }
    case "WhileStatement":
      return [{ k: "while", cond: expr(ctx, node.test), body: block(ctx, node.body) }];
    case "DoWhileStatement":
      return [{ k: "doWhile", cond: expr(ctx, node.test), body: block(ctx, node.body) }];
    case "SwitchStatement":
      return [{ k: "switch", disc: expr(ctx, node.discriminant),
        cases: node.cases.map((c: any) => ({
          test: c.test ? expr(ctx, c.test) : undefined, body: stmts(ctx, c.consequent) })) }];
    case "TryStatement":
      return [{ k: "try", body: block(ctx, node.block),
        catchParam: node.handler?.param ? pattern(ctx, node.handler.param) : undefined,
        catchBody: node.handler ? block(ctx, node.handler.body) : undefined,
        finallyBody: node.finalizer ? block(ctx, node.finalizer) : undefined }];
    case "ThrowStatement": return [{ k: "throw", value: expr(ctx, node.argument) }];
    case "BreakStatement": return [{ k: "break", label: node.label?.name }];
    case "ContinueStatement": return [{ k: "continue", label: node.label?.name }];
    case "LabeledStatement":
      return [{ k: "label", name: node.label.name, body: block(ctx, node.body) }];
    case "TSEnumDeclaration":
      return [{ k: "enum", name: node.id.name, const: node.const || undefined,
        members: node.members.map((m: any) => ({
          name: m.id.name ?? String(m.id.value),
          value: m.initializer ? expr(ctx, m.initializer) : undefined })) }];
    case "TSModuleDeclaration": {
      // Faithful lowering: the namespace statement carries its body;
      // each emitter builds the addressable object or names its own
      // limitation (aot/namespace, wf2/namespace).
      if (!node.body) return [];
      const inner = node.body.type === "TSModuleBlock" ? node.body.body : [node.body];
      return [{ k: "namespace", name: node.id.name ?? String(node.id.value),
        body: stmts(ctx, inner) }];
    }
    case "ExportNamedDeclaration": case "ExportAllDeclaration":
    case "ExportDefaultDeclaration":
      return exportStmt(ctx, node); // handled at module level too; nested = same
    case "ImportDeclaration":
      return []; // imports live in module.imports, not body
    case "TSInterfaceDeclaration": case "TSTypeAliasDeclaration":
      return []; // recorded in module.types
    case "TSDeclareFunction":
      // declare=false is an overload signature: type-only, the
      // implementation declaration carries the binding. Emitting it
      // as an ambient static duplicates the name (E0428/E0618).
      if (!node.declare) return [];
      return ambientDecl(ctx, node, node.id?.name ? [node.id.name] : []);
    case "TSDeclareVariable":
      return ambientDecl(ctx, node, node.id?.name ? [node.id.name] : []);
    case "EmptyStatement": return [{ k: "empty" }];
    case "DebuggerStatement":
      ctx.loss("T1", "convert/debugger", node, "debugger statement dropped", true);
      return [{ k: "empty" }];
    case "WithStatement":
      ctx.loss("T2", "convert/with", node, "with statement not represented");
      return [{ k: "unsupported", construct: "convert/with", source: ctx.slice(node) }];
    case "TSImportEqualsDeclaration":
      ctx.loss("T2", "convert/import-equals", node, "import = require() not represented");
      return [{ k: "unsupported", construct: "convert/import-equals", source: ctx.slice(node) }];
    default:
      ctx.loss("T2", `convert/stmt-${node.type}`, node, `unsupported statement ${node.type}`);
      return [{ k: "unsupported", construct: `convert/stmt-${node.type}`, source: ctx.slice(node) }];
  }
}

/** Bound names of a destructuring pattern AST node. */
function patternNamesOf(p: any, out: string[] = []): string[] {
  if (!p || typeof p !== "object") return out;
  if (p.type === "Identifier") out.push(p.name);
  else if (p.type === "ObjectPattern")
    for (const prop of p.properties ?? [])
      patternNamesOf(prop.type === "RestElement" ? prop.argument : prop.value, out);
  else if (p.type === "ArrayPattern")
    for (const el of p.elements ?? []) if (el) patternNamesOf(el, out);
  else if (p.type === "AssignmentPattern") patternNamesOf(p.left, out);
  else if (p.type === "RestElement") patternNamesOf(p.argument, out);
  return out;
}

function exportStmt(ctx: Ctx, node: AstNode): Stmt[] {
  if (node.type === "ExportDefaultDeclaration") {
    const d = node.declaration;
    if (d.type === "FunctionDeclaration" || d.type === "ClassDeclaration")
      return [...stmt(ctx, d),
        { k: "export", names: [], default: { k: "name", name: d.id?.name ?? "default" } }];
    return [{ k: "export", line: ctx.line(node.start), names: [], default: expr(ctx, d) }];
  }
  if (node.type === "ExportAllDeclaration")
    return [{ k: "export", from: node.source.value,
      names: [{ local: "*", exported: node.exported?.name ?? "*",
        typeOnly: node.exportKind === "type" || undefined }] }];
  const out: Stmt[] = [];
  if (node.declaration) out.push(...stmt(ctx, node.declaration));
  const names = (node.specifiers ?? []).map((s: any) => ({
    local: s.local?.name ?? String(s.local?.value),
    exported: s.exported?.name ?? String(s.exported?.value),
    typeOnly: s.exportKind === "type" || node.exportKind === "type"
      || undefined }));
  if (node.declaration?.id?.name
      && !(node.declaration.type === "TSDeclareFunction"
        && !node.declaration.declare))
    names.push({ local: node.declaration.id.name,
      exported: node.declaration.id.name,
      typeOnly: node.declaration.type === "TSInterfaceDeclaration"
        || node.declaration.type === "TSTypeAliasDeclaration"
        || node.exportKind === "type" || undefined });
  if (node.declaration?.type === "VariableDeclaration")
    for (const d of node.declaration.declarations) {
      if (d.id.type === "Identifier") names.push({ local: d.id.name, exported: d.id.name });
      // export const { useSession, signOut } = authClient — destructured
      // names are exports too, or importers cannot resolve them.
      else for (const n of patternNamesOf(d.id)) names.push({ local: n, exported: n });
    }
  if (names.length || node.source)
    out.push({ k: "export", names, from: node.source?.value });
  return out;
}

function containsJsx(e: any, depth = 0): boolean {
  if (!e || typeof e !== "object" || depth > 40) return false;
  if (e.k === "jsx") return true;
  if (e.k === "fn" && depth > 0) return false; // nested fn is its own component
  return Object.values(e).some((v) => Array.isArray(v)
    ? v.some((x) => containsJsx(x, depth + 1)) : containsJsx(v, depth + 1));
}

function topHooks(fn: Expr): string[] {
  if (fn.k !== "fn") return [];
  const hooks: string[] = [];
  const scan = (e: any) => {
    if (!e || typeof e !== "object") return;
    if (e.k === "hook") { hooks.push(e.name); e.args?.forEach((a: any) => scan(a.expr)); return; }
    if (e.k === "fn") return;
    for (const v of Object.values(e))
      if (Array.isArray(v)) v.forEach(scan); else scan(v);
  };
  for (const s of fn.body) scan(s);
  if (fn.exprBody) scan(fn.exprBody);
  return hooks;
}

export type LoweredModule = {
  module: Module;
  components: ComponentIndex[];
  functions: FunctionIndex[];
};

/** Parse CSS rules into a class table. Simple `.cls { decls }` and
 *  `.cls:hover` / `.cls::before` become decls/variantDecls. Selector-
 *  scoped rules (`.parent:hover .cls`, `[data-x] .cls`, `.cls.on`)
 *  cannot flatten to the class alone, so their decls are preserved as
 *  variantDecls keyed by the full selector — the class is known and
 *  its rules travel as data for the surface, never an unknown loss.
 *  @media/@supports/@layer/@container nest with the at-rule as
 *  variant; @utility name { } is a Tailwind v4 custom utility class;
 *  nested rules (&:hover, descendants) and @apply expand. */
export function parseCss(text: string):
    { classes: CssClassTable; vars: Record<string, string>;
      darkVars: Record<string, string>;
      selectorRules: CssSelectorRule[] } {
  const classes: CssClassTable = {};
  const selectorRules: CssSelectorRule[] = [];
  const vars: Record<string, string> = {};
  const darkVars: Record<string, string> = {};
  // Custom properties are scoped: only :root/html/@theme definitions
  // are global defaults, .dark definitions override them in dark,
  // and .light / conditional (html[data-density=...]) / component
  // definitions must never poison the global table (a .light
  // --background recorded last turned the whole shell white).
  const recordVars = (selector: string, atVariant: string | null,
      decls: StyleDecl[]) => {
    const customs = decls.filter((d) => d.property.startsWith("--"));
    if (!customs.length) return;
    let target: Record<string, string> | null = null;
    if (atVariant && /^@(media|supports|container)\b/.test(atVariant)) {
      if (/prefers-color-scheme:\s*dark/.test(atVariant)) target = darkVars;
    } else if (/\.dark\b|\[data-theme=["']?dark/.test(selector)) {
      target = darkVars;
    } else if (/\.light\b|\[data-theme=["']?light/.test(selector)) {
      target = null;
    } else if (/^(:root|html|:host|\*|body)$/.test(selector.trim())
        || selector.trim() === "@theme" || selector.trim() === "") {
      target = vars;
    }
    if (!target) return;
    for (const d of customs) target[d.property.slice(2)] = d.value;
  };
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, "");

  const entryFor = (name: string) =>
    classes[name] ??= { decls: [], variantDecls: [] };
  const addDecls = (name: string, variant: string | null,
      decls: StyleDecl[]) => {
    if (!decls.length) return;
    const e = entryFor(name);
    for (const d of decls) {
      if (variant) {
        if (!e.variantDecls.some((x) => x.variant === variant
            && x.property === d.property && x.value === d.value))
          e.variantDecls.push({ variant, ...d });
      } else if (!e.decls.some((x) => x.property === d.property
          && x.value === d.value)) e.decls.push(d);
    }
  };
  const parseDecl = (part: string, decls: StyleDecl[]) => {
    const t = part.trim();
    if (!t) return;
    if (t.startsWith("@apply ")) {
      for (const tok of t.slice(7).trim().split(/\s+/).filter(Boolean)) {
        const { variants, base } = splitVariants(tok);
        const resolved = resolveUtilityClass(base)
          ?? classes[base]?.decls;
        if (resolved) decls.push(...resolved.map((d) => variants.length
          ? { property: `--apply-${variants.join("-")}-${d.property}`,
              value: d.value } : d));
        else decls.push({ property: "--apply", value: tok });
      }
      return;
    }
    const i = t.indexOf(":");
    if (i < 0) return;
    const property = t.slice(0, i).trim();
    const value = t.slice(i + 1).trim();
    if (!/^(--)?-?[a-z][a-z0-9-]*$/.test(property) || !value) return;
    if (/[`]|\$\{|=>|</.test(value)) return; // JS, not CSS
    decls.push({ property, value });
  };
  // Split a rule body into declarations and nested rules.
  const parseBody = (body: string): { decls: StyleDecl[];
      nested: [string, string][] } => {
    const decls: StyleDecl[] = [];
    const nested: [string, string][] = [];
    let i = 0, start = 0, depth = 0;
    const flushDecl = (end: number) => parseDecl(body.slice(start, end), decls);
    while (i < body.length) {
      const ch = body[i]!;
      if (ch === "{") {
        const sel = body.slice(start, i).trim();
        let d = 1, j = i + 1;
        while (j < body.length && d > 0) {
          if (body[j] === "{") d++;
          else if (body[j] === "}") d--;
          j++;
        }
        nested.push([sel, body.slice(i + 1, j - 1)]);
        i = j; start = j; depth = 0;
        continue;
      }
      if (ch === ";" && depth === 0) { flushDecl(i); start = i + 1; }
      if (ch === "(" || ch === "[") depth++;
      if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
      i++;
    }
    flushDecl(body.length);
    return { decls, nested };
  };
  const subjectClasses = (sel: string): string[] => {
    // Last compound selector (the subject the decls apply to).
    let depth = 0, last = 0;
    for (let i = 0; i < sel.length; i++) {
      const ch = sel[i]!;
      if (ch === "(" || ch === "[") depth++;
      else if (ch === ")" || ch === "]") depth--;
      else if (depth === 0 && (ch === ">" || ch === "+" || ch === "~"
          || /\s/.test(ch))) last = i + 1;
    }
    const subject = sel.slice(last).trim();
    return [...subject.matchAll(/\.((?:\\.|[A-Za-z_])[\w-]*)/g)]
      .map((m) => m[1]!.replace(/\\(.)/g, "$1"));
  };
  const applyRule = (selectorText: string, body: string,
      atVariant: string | null) => {
    const { decls, nested } = parseBody(body);
    for (const rawSel0 of selectorText.split(",").map((x) => x.trim())
        .filter(Boolean)) {
      // Style strings embed CSS in TS: drop the JS prefix before the
      // template literal, and reject preludes that are JS/JSX, not
      // selectors (quotes/equals outside attribute brackets).
      const rawSel = rawSel0.includes("`")
        ? rawSel0.slice(rawSel0.lastIndexOf("`") + 1).trim() : rawSel0;
      if (rawSel.length > 300 || /[<`$]|=>/.test(rawSel)) continue;
      if (/["'=]/.test(rawSel.replace(/\[[^\]]*\]/g, ""))) continue;
      if (/\b(function|return|const|let|var|import|export)\b/
          .test(rawSel.replace(/\[[^\]]*\]/g, ""))) continue;
      const sel = rawSel.replace(/\s+/g, " ");
      recordVars(sel, atVariant, decls);
      const simple = sel.match(
        /^\.([A-Za-z_][\w-]*)(?:::?([a-z-]+)(?:\([^)]*\))?)?$/);
      if (simple) {
        const variant = [atVariant, simple[2]].filter(Boolean).join(":");
        addDecls(simple[1]!, variant || null, decls);
      } else {
        const subjects = subjectClasses(sel);
        for (const cls of subjects)
          addDecls(cls, [atVariant, `selector:${sel}`]
            .filter(Boolean).join(":"), decls);
        // The rule as data for runtime selector matching: subject
        // classes alone cannot express attribute/tag/ancestor
        // conditions, and a subject with no class at all
        // ([data-shell-element="git-status"]) previously vanished.
        // The innermost-rule rescan below re-finds @media rules
        // without their at-rule context; an unconditional copy of a
        // conditional rule would apply at every width, so it is
        // dropped when the structured parse already recorded it.
        if (decls.length && !selectorRules.some((r) =>
            r.selector === sel
            && JSON.stringify(r.decls) === JSON.stringify(decls)
            && (r.variant === atVariant
              || (atVariant === null && r.variant !== null))))
          selectorRules.push({ selector: sel, variant: atVariant, decls });
        // Anchor classes (.row:hover .meta): known selector anchors
        // with no declarations of their own.
        for (const m of sel.matchAll(/\.([A-Za-z_][\w-]*)/g))
          if (!subjects.includes(m[1]!) && !classes[m[1]!])
            addDecls(m[1]!, null,
              [{ property: "--marker", value: m[1]! }]);
      }
      for (const [nsel, nbody] of nested) {
        if (nsel.startsWith("@")) { applyAt(nsel, nbody, sel); continue; }
        const combined = nsel.includes("&")
          ? nsel.replace(/&/g, sel) : `${sel} ${nsel}`;
        applyRule(combined, nbody, atVariant);
      }
    }
    if (!selectorText.trim()) {
      // Bare block (style-string fragment): vars are local defaults.
      recordVars("", atVariant, decls);
      for (const [nsel, nbody] of nested) applyRule(nsel, nbody, atVariant);
    }
  };
  const applyAt = (prelude: string, body: string, parentSel?: string) => {
    const m = prelude.match(/^@([a-z-]+)\s*(.*)$/s);
    if (!m) return;
    const [, name, rest] = m as unknown as [string, string, string];
    if (name === "utility" && rest.trim()) {
      applyRule(`.${rest.trim().split(/\s+/)[0]}`, body, null);
      return;
    }
    if (["media", "supports", "layer", "container", "scope"]
        .includes(name)) {
      const variant = `@${name}${rest.trim() ? ` ${rest.trim()}` : ""}`;
      if (parentSel) {
        const { decls, nested } = parseBody(body);
        recordVars(parentSel, variant, decls);
        for (const cls of subjectClasses(parentSel))
          addDecls(cls, variant, decls);
        for (const [nsel, nbody] of nested)
          applyRule(nsel.includes("&")
            ? nsel.replace(/&/g, parentSel) : `${parentSel} ${nsel}`,
            nbody, variant);
      } else parseRules(body, variant);
      return;
    }
    if (name === "keyframes" || name.endsWith("keyframes")) return;
    // @theme vars are global defaults; @font-face/@page/@property
    // bodies carry no global custom properties.
    if (name === "theme") recordVars("@theme", null, parseBody(body).decls);
  };
  const parseRules = (text: string, atVariant: string | null) => {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf("{", i);
      if (open < 0) break;
      // Prelude is the text since the last rule end / semicolon.
      let start = i;
      const semi = text.lastIndexOf(";", open);
      if (semi >= i) start = semi + 1;
      const prelude = text.slice(start, open).trim();
      let d = 1, j = open + 1;
      while (j < text.length && d > 0) {
        if (text[j] === "{") d++;
        else if (text[j] === "}") d--;
        j++;
      }
      const body = text.slice(open + 1, j - 1);
      if (prelude.startsWith("@")) applyAt(prelude, body);
      else if (prelude) applyRule(prelude, body, atVariant);
      i = j;
    }
  };
  parseRules(clean, null);
  // Embedded CSS in TS/TSX: brace matching over JS can desync
  // (braces in strings/regexes), so also scan innermost rules
  // anywhere in the text. Dedupe in addDecls makes this idempotent
  // for plain CSS files.
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let rm: RegExpExecArray | null;
  while ((rm = ruleRe.exec(clean))) {
    const prelude = rm[1]!.split(/[;`]/).pop()!.trim();
    if (!prelude || prelude.startsWith("@")) continue;
    // Selector must start like one (class/id/attribute/pseudo/
    // element), not JS code that happens to precede a block.
    if (!/^[.#[:*a-zA-Z]/.test(prelude)) continue;
    if (/[<]|=>|\bfunction\b|\breturn\b|\bconst\b/.test(prelude))
      continue;
    applyRule(prelude, rm[2]!, null);
  }
  return { classes, vars, darkVars, selectorRules };
}

export function lowerModule(id: string, source: string,
                            resolve: ImportResolver,
                            opts: { cssClasses?: CssClassTable;
                              cssVars?: Record<string, string>;
                              cssFiles?: string[];
                              assetCss?: (source: string,
                                fromFile: string) =>
                                { path: string; text: string } | null;
                            } = {}): LoweredModule {
  // JSON imports are data modules (bundler semantics: default export
  // is the parsed value, top-level keys are named exports), not
  // host assets — stubbing package.json rendered "[function]".
  // Text data imports (yaml/toml/md/txt) are raw-string modules
  // (bundler ?raw semantics; the app parses them itself, e.g.
  // parseYaml(profile.yaml)). Stubbing them rendered profile
  // cards as "[object Object]" in the shell tree.
  if (/\.(ya?ml|toml|md|txt)$/.test(id)) {
    const body: Stmt[] = [{
      k: "var", kind: "const",
      decls: [{ pattern: { k: "name", name: "__text_default" },
        init: { k: "lit", value: source } }],
    }, { k: "export",
      names: [{ local: "__text_default", exported: "default" }],
      default: { k: "name", name: "__text_default" } }];
    return {
      module: { id, imports: [],
        exports: [{ local: "__text_default", exported: "default" }],
        types: [], body, losses: [],
        lineCount: source.split("\n").length },
      components: [], functions: [],
    };
  }
  if (id.endsWith(".json")) {
    const toExpr = (v: unknown): Expr =>
      v === null || typeof v === "string" || typeof v === "number"
        || typeof v === "boolean"
        ? { k: "lit", value: v as string | number | boolean | null }
        : Array.isArray(v)
          ? { k: "array", items: v.map((item) => ({ expr: toExpr(item) })) }
          : { k: "object", props: Object.entries(v as object).map(
              ([key, value]) => ({ key, value: toExpr(value),
                kind: "init" as const })) };
    let data: unknown = null;
    const losses: Loss[] = [];
    try { data = JSON.parse(source); }
    catch (e) {
      losses.push({ tier: "T2", construct: "convert/json-parse",
        file: id, line: 1, message: `invalid JSON: ${String(e)}` });
    }
    const body: Stmt[] = [{
      k: "var", kind: "const",
      decls: [{ pattern: { k: "name", name: "__json_default" },
        init: toExpr(data) }],
    }];
    const names = [{ local: "__json_default", exported: "default" }];
    if (data && typeof data === "object" && !Array.isArray(data)) {
      for (const key of Object.keys(data)) {
        if (!/^[A-Za-z_$][\w$]*$/.test(key) || key === "default") continue;
        body.push({ k: "var", kind: "const", decls: [{
          pattern: { k: "name", name: key },
          init: { k: "member",
            object: { k: "name", name: "__json_default" }, name: key },
        }] });
        names.push({ local: key, exported: key });
      }
    }
    body.push({ k: "export", names,
      default: { k: "name", name: "__json_default" } });
    return {
      module: { id, imports: [], exports: names, types: [], body,
        losses, lineCount: source.split("\n").length },
      components: [], functions: [],
    };
  }
  const ctx = new Ctx(id, source);
  ctx.resolveImport = resolve;
  ctx.cssClasses = opts.cssClasses ?? {};
  ctx.cssFiles = new Set(opts.cssFiles ?? []);
  ctx.assetCss = opts.assetCss ?? null;
  ctx.cssVars = {}; // local only; app vars reach emission separately
  // Component-local CSS in style strings: .cls { --x: v; prop: v } and
  // bare custom-property definitions anywhere in the source.
  {
    const local = parseCss(source);
    ctx.localCssClasses = local.classes;
    Object.assign(ctx.cssVars, local.vars, local.darkVars);
  }
  const { program, errors } = parseModule(id, source);
  for (const e of errors)
    ctx.losses.push({ tier: "T2", construct: "convert/parse-error", file: id,
      line: e.line, message: e.message });

  // cva definitions in this module: const x = cva(base, {variants,
  // defaultVariants, compoundVariants}) — data, resolved in styleOf.
  const litStr = (n: any): string | null =>
    n?.type === "Literal" && typeof n.value === "string" ? n.value
    : n?.type === "TemplateLiteral" && n.expressions.length === 0
      ? n.quasis[0].value.cooked ?? "" : null;
  const objProps = (n: any): [string, any][] =>
    n?.type === "ObjectExpression"
      ? n.properties.filter((p: any) => p.type === "Property")
          .map((p: any) => [keyName(ctx, p.key, p.computed).name, p.value])
      : [];
  // Const string bindings anywhere in the module, only when the name is
  // bound exactly once module-wide (no shadowing ambiguity): ROOT, ROW,
  // selectClass etc. expand inline in className expressions.
  {
    // Const string bindings: literals, templates/concat/cn() over other
    // consts (fixpoint), only when bound once module-wide.
    const decls: [string, any][] = [];
    const walkAst = (n: any): void => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) { n.forEach(walkAst); return; }
      if (n.type === "VariableDeclaration" && n.kind === "const")
        for (const d of n.declarations)
          if (d.id?.type === "Identifier" && d.id.name !== "className" && d.init)
            decls.push([d.id.name, d.init]);
      for (const v of Object.values(n)) walkAst(v);
    };
    walkAst(program.body);
    const counts = new Map<string, number>();
    for (const [name] of decls) counts.set(name, (counts.get(name) ?? 0) + 1);
    const evalStr = (n: any, seen: Set<string>): string | null => {
      const lit = litStr(n);
      if (lit !== null) return lit;
      if (!n) return null;
      if (n.type === "Identifier") {
        if (seen.has(n.name)) return null;
        return ctx.constStrings.get(n.name) ?? null;
      }
      if (n.type === "TemplateLiteral") {
        let out = "";
        for (let i = 0; i < n.quasis.length; i++) {
          out += n.quasis[i].value.cooked ?? "";
          const e = n.expressions[i];
          if (e) {
            const v = evalStr(e, seen);
            if (v === null) return null;
            out += v;
          }
        }
        return out;
      }
      if (n.type === "BinaryExpression" && n.operator === "+") {
        const a = evalStr(n.left, seen), b = evalStr(n.right, seen);
        return a !== null && b !== null ? a + b : null;
      }
      if (n.type === "CallExpression" && n.callee.type === "Identifier" &&
          ["cn", "clsx", "twMerge", "classNames", "cx"].includes(n.callee.name)) {
        const parts: string[] = [];
        for (const a of n.arguments) {
          const v = evalStr(a, seen);
          if (v === null) return null;
          parts.push(v);
        }
        return parts.join(" ");
      }
      if (n.type === "ArrayExpression") {
        const parts: string[] = [];
        for (const e of n.elements) {
          if (!e) continue;
          const v = evalStr(e, seen);
          if (v === null) return null;
          parts.push(v);
        }
        return parts.join(" ");
      }
      return null;
    };
    for (let round = 0; round < 8; round++) {
      let changed = false;
      for (const [name, init] of decls) {
        if (counts.get(name)! > 1 || ctx.constStrings.has(name)) continue;
        const v = evalStr(init, new Set([name]));
        if (v !== null) { ctx.constStrings.set(name, v); changed = true; }
      }
      if (!changed) break;
    }
  }
  // Const class-expression bindings (see Ctx.constClassExprs): a
  // module-unique const whose init is class-shaped data — literal,
  // template, concat, &&/||/??, ternary, array/object arms, another
  // such const, or a cn/clsx/twMerge call over those. Arbitrary calls
  // are not inlined (side effects / opaque values stay opaque).
  // A name bound anywhere else (import, parameter, let/var, function,
  // destructuring, catch) is excluded: shadowing would make the
  // identifier at a use site a different binding.
  {
    const boundElsewhere: { name: string; start: number; end: number }[] = [];
    const patternNames = (p: any, out: Set<string>): void => {
      if (!p || typeof p !== "object") return;
      if (p.type === "Identifier") { out.add(p.name); return; }
      for (const v of Object.values(p)) {
        if (Array.isArray(v)) v.forEach((x) => patternNames(x, out));
        else if (v && typeof v === "object" && (v as any).type)
          patternNames(v, out);
      }
    };
    const bindNames = (p: any, scope: { start: number; end: number }) => {
      const names = new Set<string>();
      patternNames(p, names);
      for (const name of names)
        boundElsewhere.push({ name, start: scope.start, end: scope.end });
    };
    const candidates: {
      name: string; init: any; declStart: number;
      scopeStart: number; scopeEnd: number;
    }[] = [];
    const classShaped = (n: any): boolean => {
      if (!n || typeof n !== "object") return false;
      switch (n.type) {
        case "Literal": return typeof n.value === "string" || n.value == null;
        case "TemplateLiteral": return true;
        case "Identifier": return true;
        case "BinaryExpression": return n.operator === "+";
        case "LogicalExpression": return true;
        case "ConditionalExpression": return true;
        case "ArrayExpression": case "ObjectExpression": return true;
        case "CallExpression":
          return n.callee.type === "Identifier"
            && ["cn", "clsx", "twMerge", "classNames", "cx"]
              .includes(n.callee.name);
        default: return false;
      }
    };
    const walk = (n: any, scope: { start: number; end: number }): void => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) { n.forEach((x) => walk(x, scope)); return; }
      const isFn = ["FunctionDeclaration", "FunctionExpression",
        "ArrowFunctionExpression"].includes(n.type);
      if (isFn) {
        scope = { start: n.start ?? scope.start, end: n.end ?? scope.end };
        if (n.id?.type === "Identifier") bindNames(n.id, scope);
        for (const p of n.params ?? []) bindNames(p, scope);
      }
      if (n.type === "ImportDeclaration")
        for (const s of n.specifiers ?? [])
          if (s.local) bindNames(s.local, scope);
      if (n.type === "ClassDeclaration" && n.id)
        bindNames(n.id, scope);
      if (n.type === "CatchClause" && n.param)
        bindNames(n.param, scope);
      if (n.type === "VariableDeclaration") {
        for (const d of n.declarations ?? []) {
          if (n.kind === "const" && d.id?.type === "Identifier"
              && d.id.name !== "className" && d.init
              && classShaped(d.init)) {
            candidates.push({ name: d.id.name, init: d.init,
              declStart: d.start ?? n.start ?? 0,
              scopeStart: scope.start, scopeEnd: scope.end });
          } else bindNames(d.id, scope);
        }
      }
      for (const v of Object.values(n)) walk(v, scope);
    };
    walk(program.body, { start: 0, end: source.length });
    const counts = new Map<string, number>();
    for (const c of candidates)
      counts.set(c.name, (counts.get(c.name) ?? 0) + 1);
    for (const c of candidates) {
      // A shadowing binding only matters when its scope overlaps the
      // declaring scope (a same-named parameter in an unrelated
      // function does not shadow this const at its use sites).
      if (counts.get(c.name)! > 1 || ctx.constStrings.has(c.name)
          || boundElsewhere.some((b) => b.name === c.name
            && b.start < c.scopeEnd && c.scopeStart < b.end)) continue;
      ctx.constClassExprs.set(c.name, c);
    }
  }
  for (const node of program.body as AstNode[]) {
    const decl = node.type.startsWith("Export") ? node.declaration : node;
    if (decl?.type !== "VariableDeclaration") continue;
    for (const d of decl.declarations) {
      const init = d.init;
      if (init?.type !== "CallExpression" || init.callee.type !== "Identifier"
          || init.callee.name !== "cva" || d.id.type !== "Identifier") continue;
      const base = litStr(init.arguments[0]) ?? "";
      const cfg = new Map(objProps(init.arguments[1]));
      const variants = new Map<string, Map<string, string>>();
      for (const [axis, opts] of objProps(cfg.get("variants"))) {
        const m = new Map<string, string>();
        for (const [option, cls] of objProps(opts)) {
          const text = litStr(cls);
          if (text !== null) m.set(option, text);
        }
        variants.set(axis, m);
      }
      const defaults = new Map<string, string>();
      for (const [axis, val] of objProps(cfg.get("defaultVariants")))
        if (val?.type === "Literal") defaults.set(axis, String(val.value));
      const compound: CvaDef["compound"] = [];
      const compNode = cfg.get("compoundVariants");
      if (compNode?.type === "ArrayExpression")
        for (const item of compNode.elements) {
          const conds: [string, string][] = [];
          let classes = "";
          for (const [k, val] of objProps(item)) {
            if (k === "class" || k === "className") classes = litStr(val) ?? "";
            else if (val?.type === "Literal") conds.push([k, String(val.value)]);
            else if (val?.type === "ArrayExpression")
              for (const el of val.elements)
                if (el?.type === "Literal") conds.push([k, String(el.value)]);
          }
          if (classes) compound.push({ conds, classes });
        }
      ctx.cvaDefs.set(d.id.name, { base, variants, defaults, compound });
    }
  }

  const imports: ModuleImport[] = [];
  const exportsList: Module["exports"] = [];
  const types: TypeDecl[] = [];
  const body: Stmt[] = [];

  for (const node of program.body as AstNode[]) {
    if (node.type === "ImportDeclaration") {
      const sourceName: string = node.source.value;
      const isAsset = ASSET_RE.test(sourceName);
      const r = isAsset ? { resolved: null, kind: "asset" as const }
        : resolve(sourceName, id);
      const bindings = (node.specifiers ?? []).map((s: any) => ({
        local: s.local.name,
        imported: s.type === "ImportDefaultSpecifier" ? "default"
          : s.type === "ImportNamespaceSpecifier" ? "*"
          : (s.imported.name ?? String(s.imported.value)),
        typeOnly: s.importKind === "type" || node.importKind === "type" || undefined,
      }));
      imports.push({ source: sourceName, resolved: r.resolved, kind: r.kind,
        bindings, sideEffectOnly: bindings.length === 0 || undefined,
        typeOnly: node.importKind === "type" || undefined });
      if (node.importKind !== "type" && r.kind === "host") {
        // Fully provided by the canonical host-binding registry
        // (src/convert/host.ts): no loss. Partial/missing: the loss
        // names exactly the unprovided symbols and the remainder.
        const msg = hostImportLossMessage(sourceName, bindings);
        if (msg) ctx.loss("T1", "convert/host-import", node, msg, true);
      }
      if (r.kind === "asset") {
        // Side-effect stylesheet import: provided as data, not a
        // host obligation, when the file is resolvable — already
        // in the app CSS scan (its classes/selector rules are in
        // the tables), or readable in the app/node_modules, in
        // which case the sheet is parsed here and its classes,
        // vars and selector rules travel on the module as data.
        // Anything else (bound CSS-module import, non-CSS asset,
        // unresolvable path) keeps the named loss.
        // A relative import landing in the scanned set is
        // provided as data without even reading the sheet.
        const scannedRel = bindings.length === 0 &&
            sourceName.startsWith(".")
          ? (() => {
              const parts = id.split("/").slice(0, -1);
              for (const seg of sourceName.split("/")) {
                if (seg === "..") parts.pop();
                else if (seg !== ".") parts.push(seg);
              }
              return parts.join("/");
            })() : null;
        const inScan = scannedRel !== null &&
          ctx.cssFiles.has(scannedRel);
        const sheet = !inScan && bindings.length === 0 &&
            /\.css$/i.test(sourceName)
          ? ctx.assetCss?.(sourceName, id) ?? null : null;
        if (inScan || (sheet && ctx.cssFiles.has(sheet.path))) {
          // In the scanned set: already data in the app tables.
        } else if (sheet) {
          const parsed = parseCss(sheet.text);
          for (const [k, v] of Object.entries(parsed.classes)) {
            const entry = ctx.localCssClasses[k] ??=
              { decls: [], variantDecls: [] };
            entry.decls.push(...v.decls);
            entry.variantDecls.push(...v.variantDecls);
          }
          Object.assign(ctx.cssVars, parsed.vars, parsed.darkVars);
          ctx.importedSelectorRules.push(...parsed.selectorRules);
        } else {
          ctx.loss("T1", "convert/asset-import", node,
            bindings.length
              ? `asset '${sourceName}' imported with bindings; ` +
                `bound asset value must be provided by runtime host bindings`
              : `asset '${sourceName}' is not a resolvable side-effect ` +
                `stylesheet in the app or node_modules; must be ` +
                `provided by runtime host bindings`, true);
        }
      }
      if (r.kind === "unresolved")
        ctx.loss("T2", "convert/unresolved-import", node,
          `cannot resolve import '${sourceName}'`, true);
      continue;
    }
    const decl = node.type.startsWith("Export") ? node.declaration : node;
    if (decl?.type === "TSInterfaceDeclaration" || decl?.type === "TSTypeAliasDeclaration") {
      types.push({ name: decl.id.name,
        kind: decl.type === "TSInterfaceDeclaration" ? "interface" : "alias",
        text: ctx.slice(decl, 4000), line: ctx.line(decl.start) });
    }
    const lowered = stmt(ctx, node);
    body.push(...lowered);
    for (const s of lowered)
      if (s.k === "export") {
        for (const n of s.names) exportsList.push({ ...n, from: s.from,
          fromResolved: s.from ? resolve(s.from, id).resolved : undefined });
        // Default export must be in the exports list (local name when the
        // declaration is named, "default" for anonymous/wrapped) or
        // importers cannot resolve `import Foo from ...` to a component.
        if (s.default)
          exportsList.push({
            local: s.default.k === "name" ? s.default.name : "default",
            exported: "default",
          });
      }
  }

  // Function / component index: projection over the body, not a copy.
  const functions: FunctionIndex[] = [];
  const components: ComponentIndex[] = [];
  const registerFn = (name: string, fn: Expr, line: number) => {
    if (fn.k !== "fn") return;
    const idx: FunctionIndex = { id: `${id}#${name}`, module: id, name,
      async: !!fn.async, generator: !!fn.generator, params: fn.params,
      retTy: fn.retTy, line };
    functions.push(idx);
    const hooks = topHooks(fn);
    if (/^[A-Z]/.test(name) || hooks.length || containsJsx(fn))
      components.push({ ...idx, hooks,
        propsTy: fn.params[0]?.ty });
  };
  // Wrapped/aliased components: const X = memo(fn), forwardRef(fn),
  // observer(fn), withThing(fn), const X = Y. Unwrap to the real fn so the
  // component is indexed under the name importers actually use.
  // NOT lazy(fn): the factory returns a promise of a module
  // namespace, it is not the render function — indexing it as the
  // component rendered the settled namespace object as text. A
  // lazy component is a dynamic component value (host lazy),
  // pending under Suspense until its factory settles.
  const localFns = new Map<string, Expr>();
  for (const s of body) {
    if (s.k === "fnDecl") localFns.set(s.name, s.fn);
    else if (s.k === "var") for (const d of s.decls)
      if (d.pattern.k === "name" && d.init?.k === "fn")
        localFns.set(d.pattern.name, d.init);
  }
  const unwrapFn = (e: Expr | undefined, depth = 0): Expr | null => {
    if (!e || depth > 6) return null;
    if (e.k === "fn") return e;
    if (e.k === "name") return localFns.get(e.name) ?? null;
    if (e.k === "call") {
      const callee = e.callee.k === "name" ? e.callee.name
        : e.callee.k === "member" ? e.callee.name : "";
      if (!/^(memo|forwardRef|observer|with[A-Z]\w*)$/.test(callee))
        return null;
      for (const a of e.args) {
        const inner = unwrapFn(a.expr, depth + 1);
        if (inner) return inner;
      }
    }
    return null;
  };
  const registered = new Set<string>();
  const registerOnce = (name: string, fn: Expr, line: number) => {
    if (registered.has(name)) return;
    registered.add(name);
    registerFn(name, fn, line);
  };
  const walkTop = (list: Stmt[]) => {
    for (const s of list) {
      if (s.k === "fnDecl") registerOnce(s.name, s.fn, s.line ?? 1);
      else if (s.k === "var")
        for (const d of s.decls)
          if (d.pattern.k === "name") {
            const fn = unwrapFn(d.init);
            if (fn) registerOnce(d.pattern.name, fn, s.line ?? 1);
          }
      if (s.k === "export" && s.default) {
        const fn = unwrapFn(s.default);
        if (fn) registerOnce("default", fn, s.line ?? 1);
      }
    }
  };
  walkTop(body);

  return {
    module: { id, imports, exports: exportsList, types, body,
      losses: ctx.losses, lineCount: source.split("\n").length,
      cssVars: ctx.cssVars,
      cssClasses: ctx.localCssClasses,
      cssSelectorRules: ctx.importedSelectorRules.length
        ? ctx.importedSelectorRules : undefined,
      constStrings: Object.fromEntries(ctx.constStrings) },
    components, functions,
  };
}

/** Second pass: dynamic className referencing imported const strings
 *  (INTERACTION_FOCUS, selectClassName, ...) resolves against the
 *  defining module's constStrings. Fully resolved classExprs merge
 *  into decls and disappear; opaque remainders stay named losses. */
export function resolveImportedClassConsts(modules: Module[]): Set<string> {
  const stillDynamic = new Set<string>();
  const byId = new Map(modules.map((m) => [m.id, m]));
  for (const mod of modules) {
    const consts = new Map<string, string>(
      Object.entries(mod.constStrings ?? {}));
    for (const imp of mod.imports) {
      if (!imp.resolved) continue;
      const target = byId.get(imp.resolved);
      if (!target?.constStrings) continue;
      for (const b of imp.bindings) {
        const v = target.constStrings[b.imported];
        if (v !== undefined) consts.set(b.local, v);
      }
    }
    if (!consts.size) {
      // still need stillDynamic bookkeeping below via walk
    }
    const expand = (e: Expr, when: Expr | undefined,
        out: { decls: StyleDecl[]; variantDecls: VariantStyleDecl[];
          conditional: NonNullable<NodeStyle["conditionalDecls"]>;
          unknown: string[] }): boolean => {
      const put = (text: string, w?: Expr) => {
        for (const cls of text.split(/\s+/).filter(Boolean)) {
          const { variants, base } = splitVariants(cls);
          const decls = resolveUtilityClass(base);
          if (!decls) { out.unknown.push(cls); continue; }
          if (w) {
            const entry = out.conditional.find((c) =>
              JSON.stringify(c.when) === JSON.stringify(w)) ??
              (out.conditional.push({ when: w, decls: [], variantDecls: [] }),
               out.conditional[out.conditional.length - 1]!);
            for (const d of decls)
              if (variants.length) entry.variantDecls.push({ variant: variants.join(":"), ...d });
              else entry.decls.push(d);
          } else {
            for (const d of decls)
              if (variants.length) out.variantDecls.push({ variant: variants.join(":"), ...d });
              else out.decls.push(d);
          }
        }
      };
      switch (e.k) {
        case "lit":
          if (typeof e.value === "string") { put(e.value, when); return true; }
          return e.value === null;
        case "undef": return true;
        case "name": {
          const v = consts.get(e.name);
          if (v === undefined) return false;
          put(v, when); return true;
        }
        case "array":
          return e.items.every((it) => !it || expand(it.expr, when, out));
        case "template": {
          let ok = true;
          for (const p of e.parts) {
            if (typeof p === "string") put(p, when);
            else if (!expand(p, when, out)) ok = false;
          }
          return ok;
        }
        case "binary": {
          if (e.op === "+")
            return expand(e.left, when, out) && expand(e.right, when, out);
          if (e.op === "&&") {
            const cond: Expr = { k: "binary", op: "&&",
              left: when ?? { k: "lit", value: true }, right: e.left };
            return expand(e.right, cond, out);
          }
          if (e.op === "||" || e.op === "??") {
            const a = expand(e.left, when, out);
            const notLeft: Expr = e.op === "||"
              ? { k: "unary", op: "!", expr: e.left, prefix: true }
              : { k: "binary", op: "==", left: e.left,
                  right: { k: "lit", value: null } };
            const w: Expr = when
              ? { k: "binary", op: "&&", left: when, right: notLeft }
              : notLeft;
            return a && expand(e.right, w, out);
          }
          return false;
        }
        case "cond": {
          const t: Expr = { k: "binary", op: "&&",
            left: when ?? { k: "lit", value: true }, right: e.cond };
          const f: Expr = { k: "binary", op: "&&",
            left: when ?? { k: "lit", value: true },
            right: { k: "unary", op: "!", expr: e.cond, prefix: true } };
          return expand(e.then, t, out) && expand(e.else, f, out);
        }
        case "call": {
          const name = e.callee.k === "name" ? e.callee.name : "";
          if (["cn", "clsx", "twMerge", "classNames", "cx"].includes(name))
            return e.args.every((a) => expand(a.expr, when, out));
          return false;
        }
        default: return false;
      }
    };
    const walk = (x: unknown): void => {
      if (!x || typeof x !== "object") return;
      if (Array.isArray(x)) { x.forEach(walk); return; }
      const o = x as Record<string, unknown>;
      if (o.k === "jsx" && o.style) {
        const st = o.style as NodeStyle;
        if (st.classExpr) {
          const out = { decls: [] as StyleDecl[],
            variantDecls: [] as VariantStyleDecl[],
            conditional: [] as NonNullable<NodeStyle["conditionalDecls"]>,
            unknown: [] as string[] };
          if (expand(st.classExpr, undefined, out)) {
            st.decls.push(...out.decls);
            st.variantDecls.push(...out.variantDecls);
            if (out.conditional.length)
              (st.conditionalDecls ??= []).push(...out.conditional);
            for (const u of out.unknown)
              if (!st.unknownClasses.includes(u)) st.unknownClasses.push(u);
            delete st.classExpr;
          } else stillDynamic.add(mod.id);
        }
      }
      for (const v of Object.values(o)) walk(v);
    };
    walk(mod.body);
  }
  return stillDynamic;
}

/** Second pass: classes defined in another module's style strings (or
 *  selector-scoped rules anywhere in the app) resolve unknownClasses
 *  left by per-file lowering. The merged table is every module's
 *  local CSS classes; a token that resolves moves its decls (and
 *  selector-variant decls) onto the node and leaves unknownClasses. */
export function resolveUnknownClasses(modules: Module[]): number {
  const table: CssClassTable = {};
  for (const mod of modules) {
    for (const [name, entry] of Object.entries(mod.cssClasses ?? {})) {
      const e = table[name] ??= { decls: [], variantDecls: [] };
      e.decls.push(...entry.decls);
      e.variantDecls.push(...entry.variantDecls);
    }
  }
  // Classes referenced by a selector anywhere (CSS selector rules,
  // has-[.x:...] arbitrary variants) have styling outside the class
  // table: those stay named losses. A token defined nowhere and
  // referenced by no selector is a no-op marker in the original app
  // too (like group/peer): preserved as --marker, not a loss.
  const selectorReferenced = new Set<string>();
  const scanStrings = (x: unknown): void => {
    if (typeof x === "string") {
      for (const m of x.matchAll(/\.([A-Za-z_-][\w-]*)/g))
        selectorReferenced.add(m[1]!);
      return;
    }
    if (!x || typeof x !== "object") return;
    if (Array.isArray(x)) { x.forEach(scanStrings); return; }
    for (const v of Object.values(x)) scanStrings(v);
  };
  for (const mod of modules) {
    scanStrings(mod.cssClasses ?? {});
    scanStrings(mod.body);
  }
  let resolved = 0;
  const walk = (x: unknown, mod: Module): void => {
    if (!x || typeof x !== "object") return;
    if (Array.isArray(x)) { x.forEach((v) => walk(v, mod)); return; }
    const o = x as Record<string, unknown>;
    if (o.k === "jsx" && o.style) {
      const st = o.style as NodeStyle;
      if (st.unknownClasses.length) {
        const keep: string[] = [];
        for (const cls of st.unknownClasses) {
          const { variants, base } = splitVariants(cls);
          const entry = table[base];
          if (!entry || (!entry.decls.length && !entry.variantDecls.length)) {
            if (selectorReferenced.has(base)) {
              keep.push(cls);
              if (!mod.losses.some((l) =>
                  l.construct === "convert/tailwind-unknown"
                  && l.message.includes(`'${cls}'`)))
                mod.losses.push({ tier: "T1",
                  construct: "convert/tailwind-unknown", file: mod.id,
                  line: 1,
                  message: `class '${cls}' is selector-referenced but its definition is outside the conversion corpus (runtime-injected/external CSS); preserved verbatim` });
            } else {
              resolved++;
              const marker = { property: "--marker", value: cls };
              if (variants.length)
                st.variantDecls.push({ variant: variants.join(":"), ...marker });
              else st.decls.push(marker);
            }
            continue;
          }
          resolved++;
          for (const d of entry.decls)
            if (variants.length) st.variantDecls.push(
              { variant: variants.join(":"), ...d });
            else st.decls.push(d);
          for (const d of entry.variantDecls)
            st.variantDecls.push(variants.length
              ? { ...d, variant: [...variants, d.variant].join(":") } : d);
        }
        st.unknownClasses = keep;
      }
    }
    for (const v of Object.values(o)) walk(v, mod);
  };
  for (const mod of modules) walk(mod.body, mod);
  return resolved;
}

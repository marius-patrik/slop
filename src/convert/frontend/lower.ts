// Lowering: ESTree AST -> slop.convert/1 IR. Generic over the language:
// almost every construct lowers to data the Rust runtime executes; what
// cannot is a named Loss (file:line), never a silent rewrite.
import { tailwindClass } from "../../tsx-rune/ir";
import { extraClass, splitVariants } from "./tailwind-extra";
import type {
  Arg, ClassMember, ComponentIndex, Expr, FunctionIndex, JsxAttr, Loss,
  Module, ModuleImport, NodeStyle, ObjProp, Param, Pattern, Stmt, TypeDecl,
} from "../ir";
import { parseModule, type AstNode } from "./parser";
import { hostImportLossMessage } from "../host";

export type ImportResolver = (source: string, fromFile: string) =>
  { resolved: string | null; kind: ModuleImport["kind"] };

const ASSET_RE = /\.(css|scss|sass|less|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|mp3|mp4|webm|wasm|json|md|txt|html)$/i;
const HOOK_RE = /^use[A-Z0-9]/;

export type CvaDef = {
  base: string;
  variants: Map<string, Map<string, string>>;
  defaults: Map<string, string>;
  compound: { conds: [string, string][]; classes: string }[];
};

class Ctx {
  losses: Loss[] = [];
  cvaDefs = new Map<string, CvaDef>();
  /** module-unique const string bindings (className building blocks) */
  constStrings = new Map<string, string>();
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
  if (members.length || node.superClass)
    ctx.loss("T1", "convert/class", node,
      "class lowered as data; runtime must implement class/prototype/private semantics", true);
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
      const { variants, base } = splitVariants(cls);
      const decls = tailwindClass(base) ?? extraClass(base);
      if (!decls) {
        if (!st.unknownClasses.includes(cls)) st.unknownClasses.push(cls);
        ctx.loss("T1", "convert/tailwind-unknown", node,
          `class '${cls}' outside resolved Tailwind subset; preserved verbatim`, true);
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
      const { variants, base } = splitVariants(cls);
      const decls = tailwindClass(base) ?? extraClass(base);
      if (!decls) {
        if (!st.unknownClasses.includes(cls)) st.unknownClasses.push(cls);
        ctx.loss("T1", "convert/tailwind-unknown", node,
          `class '${cls}' outside resolved Tailwind subset; preserved verbatim`, true);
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
      st.classExpr = opaque.length === 1 ? opaque[0]
        : { k: "array", items: opaque.map((e) => ({ expr: e })) };
      ctx.loss("T1", "convert/dynamic-class", node,
        "dynamic className partially resolved (static/cva/conditional/template/const parts); opaque remainder kept as expression for runtime Tailwind resolution", true);
    }
  }
  if (styleVal) {
    const v = styleVal.type === "JSXExpressionContainer" ? styleVal.expression : styleVal;
    if (v.type === "ObjectExpression") {
      for (const p of v.properties) {
        if (p.type === "SpreadElement") {
          (st.inlineSpread ??= []).push(expr(ctx, p.argument)); continue;
        }
        const name = kebab(keyName(ctx, p.key, p.computed).name);
        const val = p.value;
        if (val.type === "Literal" && (typeof val.value === "string" || typeof val.value === "number"))
          st.decls.push({ property: name, value: String(val.value) });
        else (st.inlineDynamic ??= []).push({ property: name, value: expr(ctx, val) });
      }
    } else {
      (st.inlineSpread ??= []).push(expr(ctx, v));
      ctx.loss("T1", "convert/dynamic-style", node,
        "non-object style kept as expression for runtime", true);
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
      ctx.loss("T1", "convert/dynamic-import", node,
        "dynamic import() is a host obligation for the runtime", true);
      return { k: "import", source: expr(ctx, node.source) };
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

function stmt(ctx: Ctx, node: AstNode): Stmt[] {
  switch (node.type) {
    case "ExpressionStatement":
      if (node.directive) return [{ k: "empty" }]; // "use strict" etc.
      return [{ k: "expr", expr: expr(ctx, node.expression) }];
    case "VariableDeclaration":
      if (node.declare) return [];
      return [{ k: "var", line: ctx.line(node.start), kind: node.kind, decls: node.declarations.map((d: any) => ({
        pattern: pattern(ctx, d.id), init: d.init ? expr(ctx, d.init) : undefined,
        ty: ctx.ty(d.id) })) }];
    case "FunctionDeclaration":
      if (node.declare || !node.body) return []; // overload/ambient signature
      return [{ k: "fnDecl", name: node.id?.name ?? "default", fn: fnExpr(ctx, node), line: ctx.line(node.start) }];
    case "ClassDeclaration":
      if (node.declare) return [];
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
      if (!node.body) return [];
      const inner = node.body.type === "TSModuleBlock" ? node.body.body : [node.body];
      ctx.loss("T1", "convert/namespace", node,
        "namespace lowered as nested body; runtime merges into object binding", true);
      return [{ k: "namespace", name: node.id.name ?? String(node.id.value),
        body: stmts(ctx, inner) }];
    }
    case "ExportNamedDeclaration": case "ExportAllDeclaration":
    case "ExportDefaultDeclaration":
      return exportStmt(ctx, node); // handled at module level too; nested = same
    case "ImportDeclaration":
      return []; // imports live in module.imports, not body
    case "TSInterfaceDeclaration": case "TSTypeAliasDeclaration":
    case "TSDeclareFunction": case "TSDeclareVariable":
      return []; // recorded in module.types / ambient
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
      names: [{ local: "*", exported: node.exported?.name ?? "*" }] }];
  const out: Stmt[] = [];
  if (node.declaration) out.push(...stmt(ctx, node.declaration));
  const names = (node.specifiers ?? []).map((s: any) => ({
    local: s.local?.name ?? String(s.local?.value),
    exported: s.exported?.name ?? String(s.exported?.value) }));
  if (node.declaration?.id?.name)
    names.push({ local: node.declaration.id.name, exported: node.declaration.id.name });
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

export function lowerModule(id: string, source: string,
                            resolve: ImportResolver): LoweredModule {
  const ctx = new Ctx(id, source);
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
    const seen = new Map<string, string | null>();
    const walkAst = (n: any): void => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) { n.forEach(walkAst); return; }
      if (n.type === "VariableDeclaration" && n.kind === "const") {
        for (const d of n.declarations) {
          if (d.id?.type !== "Identifier" || d.id.name === "className") continue;
          const v = litStr(d.init);
          if (v === null) continue;
          seen.set(d.id.name, seen.has(d.id.name) && seen.get(d.id.name) !== v
            ? null : v);
        }
      }
      for (const v of Object.values(n)) walkAst(v);
    };
    walkAst(program.body);
    for (const [k, v] of seen) if (v !== null) ctx.constStrings.set(k, v);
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
      if (r.kind === "asset")
        ctx.loss("T1", "convert/asset-import", node,
          `asset '${sourceName}' must be provided by runtime host bindings`, true);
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
      if (!/^(memo|forwardRef|observer|lazy|with[A-Z]\w*)$/.test(callee))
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
      losses: ctx.losses, lineCount: source.split("\n").length },
    components, functions,
  };
}

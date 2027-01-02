// Shared emit helpers. Language files supply syntax tables.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewStmt as Stmt, ViewType as Type} from "./ir";
import {T} from "./ir";
import type { Losses } from "./loss";

export const indent = (s: string, n = 1) =>
  s.split("\n").map((l) => (l ? "  ".repeat(n) + l : l)).join("\n");

export function exprStr(e: Expr, o: {
  op?: Record<string, string>;
  calls?: Record<string, string>;
  nullLit: string; trueLit: string; falseLit: string;
  interp: (parts: (string | Expr)[], self: (e: Expr) => string) => string;
  mapLit: (entries: { key: Expr; value: Expr }[], self: (e: Expr) => string) => string;
  lambda: (e: Extract<Expr, { kind: "lambda" }>, self: (e: Expr) => string) => string;
  /** canonical member-call name -> this language's name (upper->toUpperCase) */
  methods?: Record<string, string>;
  /** constructor call; default `new Callee(args)` */
  newExpr?: (e: Extract<Expr, { kind: "new" }>, self: (e: Expr) => string) => string;
  /** render a type (for new X<T>); default: named types only */
  typeStr?: (t: Type) => string;
  /** custom binary rendering; return undefined for default */
  binary?: (e: Extract<Expr, { kind: "binary" }>, self: (e: Expr) => string) => string | undefined;
  /** per-language expr wrapper: children recurse through it so canonical
   *  method rewrites apply at any depth, not only at statement top level */
  recurse?: (e: Expr) => string;
  /** render an async lambda; default prefixes `async ` (suppressed for
   *  Python-shaped opts, where stmtsStr hoists async lambdas to
   *  `async def` in statement position instead) */
  asyncLambda?: (rendered: string) => string;
  /** false when the target lambda cannot hold a statement block
   *  (Python): single-return blocks simplify to an expression body */
  blockLambda?: boolean;
}): string {
  const self = (x: Expr): string => o.recurse ? o.recurse(x) : exprStr(x, o);
  // Object/callee position: lambda, unary, await and numeric literals
  // must be parenthesised ((x) => x)(1), (-5).toString(), (await f)() —
  // unparenthesised they reparse as a different expression or not at all.
  const obj = (x: Expr): string =>
    ["lambda", "unary", "await", "int", "float"].includes(x.kind) ? `(${self(x)})` : self(x);
  switch (e.kind) {
    case "int": return String(e.value);
    case "float":
      // keep the float type visible: 5.0, not 5 (Python print/type, Java
      // double contexts); exponent forms already read as floats
      return Number.isInteger(e.value) && Math.abs(e.value) < 1e21
        ? `${e.value}.0` : String(e.value);
    case "bool": return e.value ? o.trueLit : o.falseLit;
    case "string": return JSON.stringify(e.value);
    case "null": return o.nullLit;
    case "name": return e.name;
    case "interp": return o.interp(e.parts, self);
    case "array": return `[${e.items.map((i) => isSpread(i) ? `...${self(spreadArg(i))}` : self(i)).join(", ")}]`;
    case "map": return o.mapLit(e.entries, self);
    case "ternary": return `(${obj(e.cond)} ? ${self(e.then)} : ${self(e.else)})`;
    case "binary": {
      const custom = o.binary?.(e, self);
      if (custom !== undefined) return custom;
      if (e.op === "+=" || e.op === "-=") return `${self(e.left)} ${e.op} ${self(e.right)}`;
      if (e.op === "post++" || e.op === "post--") return `${self(e.left)}${e.op.slice(4)}`;
      if (e.op === "pre++" || e.op === "pre--") return `${e.op.slice(3)}${self(e.left)}`;
      // Floored modulo: exact form over the target's remainder op
      // (mapped "%" may itself be floored — double-mod is identity —
      // or truncating, where the formula corrects the sign).
      if (e.op === "mod" && !o.op?.["mod"]) {
        const pct = o.op?.["%"] ?? "%";
        const a = self(e.left), b = self(e.right);
        return `((${a} ${pct} ${b}) + ${b}) ${pct} ${b}`;
      }
      // Unsigned shift: exact 32-bit form over signed >> / floored mod.
      if (e.op === ">>>" && !o.op?.[">>>"]) {
        const pct = o.op?.["%"] ?? "%";
        const shr = o.op?.[">>"] ?? ">>";
        const a = self(e.left), b = self(e.right);
        return `((((${a} ${pct} 4294967296) + 4294967296) ${pct} 4294967296) ${shr} (${b} ${pct} 32))`;
      }
      // Python matmul: verbatim @ is invalid in brace targets.
      if (e.op === "@" && !(o.nullLit === "None" && o.trueLit === "True")) return `matmul(${self(e.left)}, ${self(e.right)})`;
      // walrus: Python keeps :=, assignment-expression targets get =
      const op = o.op?.[e.op] ??
        (e.op === ":=" && !(o.nullLit === "None" && o.trueLit === "True") ? "=" : e.op);
      // JS forbids a unary left operand of ** ((-2) ** 2, never -2 ** 2);
      // a lambda operand must not absorb the operator into its body
      const left = e.left.kind === "lambda" ||
        (e.op === "**" && (e.left.kind === "unary" || e.left.kind === "await"))
        ? `(${self(e.left)})` : self(e.left);
      const right = e.right.kind === "lambda" ? `(${self(e.right)})` : self(e.right);
      return `(${left} ${op} ${right})`;
    }
    case "unary": {
      // void/delete are JS-only spellings; verbatim they emitted
      // invalid Python. void x evaluates x, yields None; delete
      // becomes a named helper (dict/object removal, returns bool).
      if (o.nullLit === "None" && o.trueLit === "True") {
        if (e.op === "void") return `(${self(e.expr)}, None)[1]`;
        if (e.op === "delete") {
          const t = e.expr;
          if (t.kind === "member")
            return `__delete(${obj(t.object)}, ${JSON.stringify(t.name)})`;
          if (t.kind === "index")
            return `__delete(${obj(t.object)}, ${self(t.index)})`;
          return `__delete(${self(t)})`;
        }
      }
      const op = o.op?.[e.op] ?? e.op;
      const operand = e.expr.kind === "lambda" ? `(${self(e.expr)})` : self(e.expr);
      // word operators need separation: typeof x, void 0, delete o.b
      return /^[a-z]+$/.test(op) ? `${op} ${operand}` : `${op}${operand}`;
    }
    case "call": {
      // object rest: __rest(src, "a") -> src minus the named keys
      if (e.callee.kind === "name" && e.callee.name === "__rest" && e.args[0]) {
        const keys = e.args.slice(1)
          .map((a) => a.kind === "string" ? a.value : "").filter(Boolean);
        if (o.nullLit === "None" && o.trueLit === "True")
          return `{k: v for k, v in ${self(e.args[0])}.items() if k not in {${keys.map((k) => JSON.stringify(k)).join(", ")}}}`;
        return `Object.fromEntries(Object.entries(${self(e.args[0])}).filter(([k]) => ![${keys.map((k) => JSON.stringify(k)).join(", ")}].includes(k)))`;
      }
      // match-pattern type checks (see ir.ts): sequence arm must not
      // match a str/dict subject, mapping arm must not match a list
      if (e.callee.kind === "name" && e.args[0] &&
          ["__isSeq", "__isMap", "__hasKey"].includes(e.callee.name)) {
        const py = o.nullLit === "None" && o.trueLit === "True";
        const subj = self(e.args[0]);
        if (e.callee.name === "__isSeq")
          return py ? `isinstance(${subj}, (list, tuple))` : `Array.isArray(${subj})`;
        if (e.callee.name === "__isMap")
          return py ? `isinstance(${subj}, dict)`
            : `(${subj} !== null && typeof ${subj} === "object" && !Array.isArray(${subj}))`;
        const key = e.args[1] ? self(e.args[1]) : '""';
        return py ? `(${key} in ${subj})` : `(${key} in ${subj})`;
      }
      // canonical super(args) -> Python super().__init__(args)
      if (e.callee.kind === "name" && e.callee.name === "super" &&
          o.nullLit === "None" && o.trueLit === "True")
        return `super().__init__(${e.args.map(self).join(", ")})`;
      // nested class in value position (const A = class {...}): brace
      // class-expression text; statement position is stmtsStr's job.
      if (isMarker(e, "__class") && !(o.nullLit === "None" && o.trueLit === "True"))
        return classMarkerStr(e, genericBraceOpts(self));
      if (isMarker(e, "__decorate") && e.args[1]) {
        let out = self(e.args[1]);
        for (const d of [...e.args.slice(2)].reverse())
          out = `${self(d)}(${out})`;
        return out;
      }
      if (e.callee.kind === "name" && e.callee.name === "__dynamicImport" &&
          !(o.nullLit === "None" && o.trueLit === "True"))
        return `import(${e.args.map(self).join(", ")})`;
      // Canonical calls (see ir.ts): generic spellings; core presets
      // override with exact native forms before reaching exprStr.
      if (e.callee.kind === "name" && e.args[0]) {
        const a0 = self(e.args[0]);
        const a1 = e.args[1] ? self(e.args[1]) : "";
        switch (e.callee.name) {
          case "__at": return `${a0}[${a1}]`;
          case "__get": return `${a0}[${a1}]`;
          case "__repeat": return `(${a0} * ${a1})`;
          case "__truncDiv": return `(${a0} / ${a1})`;
        }
      }
      let callee = e.callee;
      const argStr = e.args.map((a) => isSpread(a) ? `...${self(spreadArg(a))}` : self(a)).join(", ");
      // rename dotted/plain calls via table (print, len, console.log...)
      const flat = flattenName(callee);
      if (flat && o.calls?.[flat]) return `${o.calls[flat]}(${argStr})`;
      if (callee.kind === "member" && o.methods?.[callee.name])
        return `${obj(callee.object)}${callee.optional ? "?." : "."}${o.methods[callee.name]}(${argStr})`;
      return `${obj(callee)}(${argStr})`;
    }
    case "new": {
      if (o.newExpr) return o.newExpr(e, self);
      const targs = e.typeArgs?.length
        ? `<${e.typeArgs.map((t) => o.typeStr?.(t) ?? (t.kind === "named" ? t.name : t.kind)).join(", ")}>` : "";
      return `new ${obj(e.callee)}${targs}(${e.args.map((a) => isSpread(a) ? `...${self(spreadArg(a))}` : self(a)).join(", ")})`;
    }
    case "member":
      if (e.object.kind === "name" && e.object.name === "__importMeta" &&
          !(o.nullLit === "None" && o.trueLit === "True"))
        return `import.meta.${e.name}`;
      // canonical super.m -> Python super().m
      if (e.object.kind === "name" && e.object.name === "super" &&
          o.nullLit === "None" && o.trueLit === "True")
        return `super().${e.name}`;
      return `${obj(e.object)}${e.optional ? "?." : "."}${e.name}`;
    case "index": return `${obj(e.object)}[${self(e.index)}]`;
    case "lambda": {
      // Generator function expression (brace targets): arrows cannot
      // be generators, so render function* with generic brace stmts.
      // Python-shaped targets hoist these to def in stmtsStr; a value-
      // position Python generator lambda has no spelling (falls
      // through to the lang lambda, body yield kept visible).
      if (e.generator && !(o.nullLit === "None" && o.trueLit === "True")) {
        const params = e.params.map((p) =>
          `${p.variadic ? "..." : ""}${p.name}` +
          (p.type && o.typeStr?.(p.type) ? `: ${o.typeStr(p.type)}` : "") +
          (p.default ? ` = ${self(p.default)}` : "")).join(", ");
        const body = Array.isArray(e.body)
          ? stmtsStr(e.body, genericBraceOpts(self))
          : `return ${self(e.body)};`;
        return `${e.async ? "async " : ""}function*${e.name ? ` ${e.name}` : ""}${typeParamsStr(e.typeParams, e.typeParamBounds, "ts")}(${params}) {\n${indent(body)}\n}`;
      }
      // Targets whose lambda has no block body (Python `lambda: None`
      // was a silent body drop): a single-return block is exactly an
      // expression lambda. Multi-statement blocks are hoisted to a
      // def by stmtsStr in statement position.
      const noBlock = o.blockLambda === false ||
        (o.nullLit === "None" && o.trueLit === "True");
      let lam = e;
      if (noBlock && Array.isArray(e.body) && e.body.length === 1 &&
          e.body[0]!.kind === "return")
        lam = { ...e, body: (e.body[0] as Extract<Stmt, { kind: "return" }>).value ?? { kind: "null" } };
      const rendered = o.lambda(lam, self);
      if (!e.async) return rendered;
      if (o.asyncLambda) return o.asyncLambda(rendered);
      return o.nullLit === "None" && o.trueLit === "True" ? rendered : `async ${rendered}`;
    }
    case "await": return `await ${e.expr.kind === "lambda" ? `(${self(e.expr)})` : self(e.expr)}`;
    case "yield": {
      const py = o.nullLit === "None" && o.trueLit === "True";
      const kw = e.delegate ? (py ? "yield from" : "yield*") : "yield";
      return e.value ? `${kw} ${self(e.value)}` : kw;
    }
    case "native": return `/* slop T2 native ${e.lang}: ${e.source} */`;
  }
}

export const isSpread = (e: Expr): boolean =>
  e.kind === "call" && e.callee.kind === "name" && e.callee.name === "__spread" && !!e.args[0];
export const spreadArg = (e: Expr): Expr =>
  (e as Extract<Expr, { kind: "call" }>).args[0]!;
export const isSpreadEntry = (en: { key: Expr; value: Expr }): boolean =>
  en.key.kind === "string" && en.key.value === "__spread";

export function flattenName(e: Expr): string | null {
  if (e.kind === "name") return e.name;
  if (e.kind === "member") { const p = flattenName(e.object); return p ? `${p}.${e.name}` : null; }
  return null;
}

/** Rename calls in IR (lift: lang->neutral, emit prep: neutral->lang handled in exprStr). */
export function renameCalls<T>(node: T, table: Record<string, string>): T {
  if (Array.isArray(node)) return node.map((n) => renameCalls(n, table)) as T;
  if (node && typeof node === "object") {
    const o = { ...(node as Record<string, unknown>) };
    if (o.kind === "call") {
      const flat = flattenName(o.callee as Expr);
      if (flat && table[flat]) {
        const parts = table[flat]!.split(".");
        let callee: Expr = { kind: "name", name: parts[0]! };
        for (const p of parts.slice(1)) callee = { kind: "member", object: callee, name: p };
        o.callee = callee;
      }
    }
    for (const k of Object.keys(o)) o[k] = renameCalls(o[k], table);
    return o as T;
  }
  return node;
}

export type StmtOpts = {
  expr: (e: Expr) => string;
  type: (t?: Type) => string;
  semi: string; // ";" or ""
  letDecl: (s: Extract<Stmt, { kind: "let" }>) => string;
  ifStmt: (cond: string, then: string, els?: string) => string;
  whileStmt: (cond: string, body: string) => string;
  forRange: (s: Extract<Stmt, { kind: "forRange" }>, body: string) => string;
  forEach: (s: Extract<Stmt, { kind: "forEach" }>, body: string) => string;
  comment: (text: string) => string;
  returnKw?: string;
  forC?: (s: Extract<Stmt, { kind: "forC" }>, body: string, o: StmtOpts) => string;
  tryStmt?: (s: Extract<Stmt, { kind: "try" }>, body: string, catchBody?: string, finallyBody?: string) => string;
  throwStmt?: (s: Extract<Stmt, { kind: "throw" }>, value: string) => string;
  /** Render a named/block/async lambda binding as a declaration
   *  (Python `def name(params): ...`). When set, stmtsStr hoists
   *  block/async lambdas out of statement expressions into fnDecls.
   *  Python-shaped opts get this behaviour by default. */
  fnDecl?: (name: string, lam: Extract<Expr, { kind: "lambda" }>, body: string) => string;
  /** Dispose statement for __using/__awaitUsing; default `name.close()` */
  dispose?: (name: string, isAsync: boolean) => string;
  /** Nested class/interface/enum marker rendering overrides. */
  classDecl?: (name: string, ext: string, methods: MarkerMember[], fields: MarkerMember[]) => string;
  interfaceDecl?: (name: string, ext: string, fields: MarkerMember[], methods: MarkerMember[]) => string;
  enumDecl?: (name: string, variants: MarkerMember[]) => string;
};

export type MarkerMember = { name: string; value: Expr };

/** Minimal brace-language StmtOpts for rendering marker method bodies
 *  from expression position. */
function genericBraceOpts(expr: (e: Expr) => string): StmtOpts {
  const brace = (head: string, body: string, els?: string) =>
    `${head} {\n${indent(body)}\n}${els !== undefined ? ` else {\n${indent(els)}\n}` : ""}`;
  return {
    expr, type: () => "", semi: ";",
    letDecl: (s) => `let ${s.name}${s.init ? ` = ${expr(s.init)}` : ""};`,
    ifStmt: (c, t, els) => brace(`if (${c})`, t, els),
    whileStmt: (c, b) => brace(`while (${c})`, b),
    forRange: (s, b) => brace(
      `for (let ${s.name} = ${expr(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to)}; ${s.name}++)`, b),
    forEach: (s, b) => brace(`for (const ${s.name} of ${expr(s.iter)})`, b),
    comment: (t) => `// ${t}`,
  };
}

export const isMarker = (e: Expr, name: string): boolean =>
  e.kind === "call" && e.callee.kind === "name" && e.callee.name === name;
const markerName = (e: Expr): string | null =>
  e.kind === "call" && e.callee.kind === "name" &&
  ["__class", "__interface", "__enum", "__using", "__awaitUsing", "__decorate"].includes(e.callee.name)
    ? e.callee.name : null;
const strArg = (e: Expr | undefined): string =>
  e?.kind === "string" ? e.value : "";
const mapMembers = (e: Expr | undefined): MarkerMember[] =>
  e?.kind === "map" ? e.entries.flatMap((en) =>
    en.key.kind === "string" ? [{ name: en.key.value, value: en.value }] : []) : [];

/** Python-shaped statement opts (colon blocks, no semis): nested
 *  declarations render as def/class instead of brace syntax. */
const isPythonOpts = (o: StmtOpts): boolean =>
  o.semi === "" && o.ifStmt("c", "x").startsWith("if c:");

/** TS-shaped opts (float renders `number`): marker declarations use
 *  TS syntax; other brace targets (Java/C#) get type-first signatures.
 *  Go has no local class/enum/interface — markers there need a
 *  lang-supplied classDecl/enumDecl/interfaceDecl hook. */
const isTsOpts = (o: StmtOpts): boolean => {
  try { return o.type(T.float) === "number"; } catch { return false; }
};

const paramList = (lam: Extract<Expr, { kind: "lambda" }>, o: StmtOpts,
  opts: { self?: boolean; typed?: boolean } = {}): string => {
  const ps = lam.params.map((p) => {
    const base = `${p.variadic ? (isPythonOpts(o) ? "*" : "...") : ""}${p.name}`;
    const ty = opts.typed && p.type && o.type(p.type) ? `: ${o.type(p.type)}` : "";
    const def = p.default ? ` = ${o.expr(p.default)}` : "";
    return `${base}${ty}${def}`;
  });
  if (opts.self) ps.unshift("self");
  return ps.join(", ");
};

/** Body text for a lambda used as a declaration. */
const lambdaBodyStr = (lam: Extract<Expr, { kind: "lambda" }>, o: StmtOpts): string =>
  Array.isArray(lam.body) ? stmtsStr(lam.body, o)
    : stmtStr({ kind: "return", value: lam.body }, o);

/** Bound type text respelled for the target family (simple names only;
 *  anything else passes through verbatim — it is type text, not code). */
const boundText = (b: string, style: "ts" | "py"): string => style === "py"
  ? b.replace(/\bstring\b/g, "str").replace(/\bboolean\b/g, "bool")
      .replace(/\bnumber\b/g, "float")
  : b.replace(/\bstr\b/g, "string").replace(/\bbool\b/g, "boolean");

/** `<T extends B>` (ts) / `[T: B]` (py, PEP 695); "" when no params. */
export function typeParamsStr(
  names: string[] | undefined,
  bounds: Record<string, string> | undefined,
  style: "ts" | "py",
): string {
  if (!names?.length) return "";
  const parts = names.map((n) => bounds?.[n]
    ? style === "py" ? `${n}: ${boundText(bounds[n]!, style)}`
      : `${n} extends ${boundText(bounds[n]!, style)}`
    : n);
  return style === "py" ? `[${parts.join(", ")}]` : `<${parts.join(", ")}>`;
}

/** Bounds recorded in a __class/__interface marker's optional 5th arg. */
const markerTypeParams = (e: Expr): {
  names: string[]; bounds: Record<string, string>;
} => {
  const names: string[] = [], bounds: Record<string, string> = {};
  if (e.kind === "call")
    for (const m of mapMembers(e.args[4])) {
      names.push(m.name);
      if (m.value.kind === "string") bounds[m.name] = m.value.value;
    }
  return { names, bounds };
};

/** T1 notes recorded in a marker's optional 6th arg (see parse.ts). */
const markerNotes = (e: Expr): string[] =>
  e.kind === "call" ? mapMembers(e.args[5]).map((m) => m.name) : [];

/** Declaration text for a named/block/async lambda binding. */
export function fnDeclStr(name: string, lam: Extract<Expr, { kind: "lambda" }>, o: StmtOpts): string {
  const body = lambdaBodyStr(lam, o);
  if (o.fnDecl) return o.fnDecl(name, lam, body);
  if (isPythonOpts(o))
    return `${lam.async ? "async " : ""}def ${name}${typeParamsStr(lam.typeParams, lam.typeParamBounds, "py")}(${paramList(lam, o)}):\n${indent(body || "pass")}`;
  if (lam.generator)
    return `${lam.async ? "async " : ""}function* ${name}${typeParamsStr(lam.typeParams, lam.typeParamBounds, "ts")}(${paramList(lam, o, { typed: true })}) {\n${indent(body)}\n}`;
  if (lam.typeParams?.length && isTsOpts(o)) {
    // arrows can carry <T> too, but a named declaration keeps the bound
    // visible in every TS-shaped rendering of the binding
    const ret = lam.ret && o.type(lam.ret) ? `: ${o.type(lam.ret)}` : "";
    return `${lam.async ? "async " : ""}function ${name}${typeParamsStr(lam.typeParams, lam.typeParamBounds, "ts")}(${paramList(lam, o, { typed: true })})${ret} {\n${indent(body)}\n}`;
  }
  const dropped = lam.typeParams?.length
    ? `${o.comment(`slop: generic ${typeParamsStr(lam.typeParams, lam.typeParamBounds, "ts")} dropped`)}\n` : "";
  return dropped + o.letDecl({ kind: "let", name, mutable: false, init: lam });
}

/** Split class-marker method key prefixes (see ir.ts). */
export function markerKey(key: string): {
  name: string; isStatic: boolean; isClass: boolean;
  accessor?: "get" | "set"; generator: boolean;
  abstract: boolean; cached: boolean; deleter: boolean;
} {
  let name = key, isStatic = false, isClass = false, generator = false;
  let abstract = false, cached = false, deleter = false;
  let accessor: "get" | "set" | undefined;
  for (;;) {
    if (name.startsWith("static:")) { isStatic = true; name = name.slice(7); }
    else if (name.startsWith("class:")) { isClass = true; name = name.slice(6); }
    else if (name.startsWith("get:")) { accessor = "get"; name = name.slice(4); }
    else if (name.startsWith("set:")) { accessor = "set"; name = name.slice(4); }
    else if (name.startsWith("gen:")) { generator = true; name = name.slice(4); }
    else if (name.startsWith("abstract:")) { abstract = true; name = name.slice(9); }
    else if (name.startsWith("cached:")) { cached = true; accessor = "get"; name = name.slice(7); }
    else if (name.startsWith("del:")) { deleter = true; name = name.slice(4); }
    else break;
  }
  return { name, isStatic, isClass, accessor, generator, abstract, cached, deleter };
}

export function classMarkerStr(e: Expr, o: StmtOpts, nameOverride?: string): string {
  if (e.kind !== "call") return "";
  const name = nameOverride || strArg(e.args[0]) || "Anonymous";
  const ext = strArg(e.args[1]);
  const methods = mapMembers(e.args[2]);
  const fields = mapMembers(e.args[3]);
  if (o.classDecl) return o.classDecl(name, ext, methods, fields);
  const tp = markerTypeParams(e);
  const notes = markerNotes(e).map((n) => `${o.comment(n)}\n`).join("");
  if (isPythonOpts(o)) {
    const members: string[] = [];
    for (const f of fields) {
      const fname = f.name.replace(/^static:/, "");
      if (isMarker(f.value, "__class")) members.push(classMarkerStr(f.value, o, fname));
      else if (isMarker(f.value, "__enum")) members.push(enumMarkerStr(f.value, o, fname));
      else if (f.value.kind !== "null") members.push(`${fname} = ${o.expr(f.value)}`);
      else members.push(`${fname} = None`);
    }
    for (const m of methods) {
      if (m.value.kind !== "lambda") continue;
      const k = markerKey(m.name);
      const mname = k.name === "constructor" ? "__init__" : k.name;
      const body = lambdaBodyStr(m.value, o);
      const deco = (k.isStatic ? "@staticmethod\n"
        : k.isClass ? "@classmethod\n"
        : k.cached ? "@cached_property\n"
        : k.deleter ? `@${mname}.deleter\n`
        : k.accessor === "get" ? "@property\n"
        : k.accessor === "set" ? `@${mname}.setter\n` : "") +
        (k.abstract ? "@abstractmethod\n" : "");
      const params = k.isClass
        ? ["cls", ...m.value.params.map((p) => p.name)].join(", ")
        : paramList(m.value, o, { self: !k.isStatic });
      members.push(`${deco}${m.value.async ? "async " : ""}def ${mname}${typeParamsStr(m.value.typeParams, m.value.typeParamBounds, "py")}(${params}):\n${indent(body || "pass")}`);
    }
    return `${notes}class ${name}${typeParamsStr(tp.names, tp.bounds, "py")}${ext ? `(${ext})` : ""}:\n${indent(members.join("\n") || "pass")}`;
  }
  const members: string[] = [];
  const tsLike = isTsOpts(o);
  for (const f of fields) {
    const isStatic = f.name.startsWith("static:");
    const fname = f.name.replace(/^static:/, "");
    if (isMarker(f.value, "__class"))
      members.push(tsLike
        ? `${isStatic ? "static " : ""}${fname} = ${classMarkerStr(f.value, o, fname)};`
        : classMarkerStr(f.value, o, fname));
    else if (tsLike)
      members.push(`${isStatic ? "static " : ""}${fname}${f.value.kind !== "null" ? ` = ${o.expr(f.value)}` : ""};`);
    else
      members.push(`${isStatic ? "static " : ""}Object ${fname}${f.value.kind !== "null" ? ` = ${o.expr(f.value)}` : ""};`);
  }
  for (const m of methods) {
    if (m.value.kind !== "lambda") continue;
    const k = markerKey(m.name);
    const isStatic = k.isStatic || k.isClass;
    const mname = k.name === "__init__" ? "constructor" : k.name;
    const body = lambdaBodyStr(m.value, o);
    if (tsLike) {
      const ret = m.value.ret && o.type(m.value.ret) ? `: ${o.type(m.value.ret)}` : "";
      // cached_property -> plain get (caching not modelled, visible as
      // get); deleter has no TS spelling -> delete_<name> method;
      // abstract with empty body -> abstract signature.
      if (k.deleter) {
        members.push(`${isStatic ? "static " : ""}delete_${mname}(${paramList(m.value, o, { typed: true })}) {\n${indent(body)}\n}`);
      } else if (k.abstract && !body.trim()) {
        members.push(`abstract ${k.accessor ? `${k.accessor} ` : ""}${mname}(${paramList(m.value, o, { typed: true })})${ret};`);
      } else {
        members.push(`${isStatic ? "static " : ""}${m.value.async ? "async " : ""}${k.accessor ? `${k.accessor} ` : ""}${k.generator ? "*" : ""}${mname}${typeParamsStr(m.value.typeParams, m.value.typeParamBounds, "ts")}(${paramList(m.value, o, { typed: true })})${ret} {\n${indent(body)}\n}`);
      }
    } else {
      // Java/C# type-first signature; constructor has no return type.
      // Accessors become getX/setX (no duplicate-name collision);
      // generator/yield has no spelling here (native preset limit).
      const jname = k.deleter ? `delete${mname.charAt(0).toUpperCase()}${mname.slice(1)}`
        : k.accessor
        ? `${k.accessor}${mname.charAt(0).toUpperCase()}${mname.slice(1)}` : mname;
      const ret = mname === "constructor" ? ""
        : `${(m.value.ret && o.type(m.value.ret)) || "Object"} `;
      const params = m.value.params.map((p) =>
        `${(p.type && o.type(p.type)) || "Object"} ${p.name}`).join(", ");
      if (k.abstract && !body.trim() && mname !== "constructor")
        members.push(`abstract ${ret}${jname}(${params});`);
      else
        members.push(`${isStatic ? "static " : ""}${ret}${jname}(${params}) {\n${indent(body)}\n}`);
    }
  }
  const head = tsLike
    ? `class ${name}${typeParamsStr(tp.names, tp.bounds, "ts")}${ext ? ` extends ${ext}` : ""}`
    : `class ${name}${ext ? ` extends ${ext}` : ""}`;
  const note = !tsLike && tp.names.length
    ? `${o.comment(`slop: generic ${typeParamsStr(tp.names, tp.bounds, "ts")} dropped`)}\n` : "";
  return `${notes}${note}${head} {\n${indent(members.join("\n"))}\n}`;
}

export function interfaceMarkerStr(e: Expr, o: StmtOpts, nameOverride?: string): string {
  if (e.kind !== "call") return "";
  const name = nameOverride || strArg(e.args[0]);
  const ext = strArg(e.args[1]);
  const fields = mapMembers(e.args[2]);
  const methods = mapMembers(e.args[3]);
  if (o.interfaceDecl) return o.interfaceDecl(name, ext, fields, methods);
  const tp = markerTypeParams(e);
  const notes = markerNotes(e).map((n) => `${o.comment(n)}\n`).join("");
  if (isPythonOpts(o)) {
    const members: string[] = [];
    for (const f of fields) {
      const ty = f.value.kind === "string" ? pyTypeText(f.value.value) : "";
      members.push(`${f.name}${ty ? `: ${ty}` : ""}`);
    }
    for (const m of methods) {
      if (m.value.kind !== "lambda") continue;
      members.push(`def ${m.name}(${paramList(m.value, o, { self: true })}):\n${indent("raise NotImplementedError")}`);
    }
    const bases = ext ? ext.split(", ").join(", ") : "";
    return `${notes}class ${name}${typeParamsStr(tp.names, tp.bounds, "py")}${bases ? `(${bases})` : ""}:\n${indent(members.join("\n") || "pass")}`;
  }
  const members: string[] = [];
  const tsLike = isTsOpts(o);
  for (const f of fields) {
    if (tsLike)
      members.push(`${f.name}${f.value.kind === "string" && f.value.value ? `: ${f.value.value}` : ""};`);
    else {
      const ty = f.value.kind === "string" ? javaTypeText(f.value.value, o) : "Object";
      members.push(`${ty} ${f.name};`);
    }
  }
  for (const m of methods) {
    if (m.value.kind !== "lambda") continue;
    if (tsLike) {
      const ret = m.value.ret && o.type(m.value.ret) ? `: ${o.type(m.value.ret)}` : "";
      members.push(`${m.name}${typeParamsStr(m.value.typeParams, m.value.typeParamBounds, "ts")}(${paramList(m.value, o, { typed: true })})${ret};`);
    } else {
      const ret = (m.value.ret && o.type(m.value.ret)) || "Object";
      const params = m.value.params.map((p) =>
        `${(p.type && o.type(p.type)) || "Object"} ${p.name}`).join(", ");
      members.push(`${ret} ${m.name}(${params});`);
    }
  }
  const head = tsLike
    ? `interface ${name}${typeParamsStr(tp.names, tp.bounds, "ts")}${ext ? ` extends ${ext}` : ""}`
    : `interface ${name}${ext ? ` extends ${ext}` : ""}`;
  const note = !tsLike && tp.names.length
    ? `${o.comment(`slop: generic ${typeParamsStr(tp.names, tp.bounds, "ts")} dropped`)}\n` : "";
  return `${notes}${note}${head} {\n${indent(members.join("\n"))}\n}`;
}

/** Simple TS type text -> Java/C#-shaped type via the target's type fn. */
const javaTypeText = (t: string, o: StmtOpts): string => {
  const base = t.replace(/\s+/g, "");
  const simple: Record<string, Type> = {
    number: T.float, string: T.string, boolean: T.bool, int: T.int,
    float: T.float, str: T.string, bool: T.bool, void: T.void, any: T.any,
  };
  if (simple[base]) return o.type(simple[base]) || "Object";
  if (/^[A-Za-z_][\w.]*$/.test(base)) return base;
  return "Object";
};

/** Simple TS type text -> Python annotation; complex types dropped. */
const pyTypeText = (t: string): string => {
  const simple: Record<string, string> = {
    number: "float", string: "str", boolean: "bool", any: "object",
    void: "None", int: "int", float: "float", str: "str", bool: "bool",
  };
  const base = t.replace(/\s+/g, "");
  if (simple[base]) return simple[base]!;
  const arr = /^(.+)\[\]$/.exec(base);
  if (arr && simple[arr[1]!]) return `list[${simple[arr[1]!]}]`;
  if (/^[A-Za-z_][\w.]*$/.test(base)) return base;
  return "";
};

export function enumMarkerStr(e: Expr, o: StmtOpts, nameOverride?: string): string {
  if (e.kind !== "call") return "";
  const name = nameOverride || strArg(e.args[0]);
  const variants = mapMembers(e.args[1]);
  if (o.enumDecl) return o.enumDecl(name, variants);
  // auto values: previous numeric literal + 1, else index (TS semantics)
  let next = 0;
  const valued = variants.map((v) => {
    if (v.value.kind === "int") { next = v.value.value + 1; return v; }
    if (v.value.kind === "null") {
      const value: Expr = { kind: "int", value: next };
      next++;
      return { name: v.name, value };
    }
    return v;
  });
  if (isPythonOpts(o))
    return `class ${name}:\n${indent(valued.map((v) => `${v.name} = ${o.expr(v.value)}`).join("\n") || "pass")}`;
  if (isTsOpts(o))
    return `enum ${name} { ${valued.map((v) => `${v.name} = ${o.expr(v.value)}`).join(", ")} }`;
  // Java/C# local enum: no literal values in this rendering (values
  // need a lang enumDecl hook to carry a value field).
  return `enum ${name} { ${valued.map((v) => v.name).join(", ")} }`;
}

/** Exception type-name mapping per target shape, applied CONSISTENTLY
 *  to catch types and throw-constructor callees (mapping one without
 *  the other would make the handler unreachable). Only well-known
 *  cross-language names map; anything else (user exception classes,
 *  dotted paths) passes through unchanged. */
const EXC_TO_TS: Record<string, string> = {
  Exception: "Error", BaseException: "Error", Throwable: "Error",
  RuntimeException: "Error",
};
const EXC_TO_PY: Record<string, string> = {
  Error: "Exception", Throwable: "BaseException",
  RuntimeException: "RuntimeError", IOException: "OSError",
  FileNotFoundException: "FileNotFoundError",
  IllegalArgumentException: "ValueError", ArgumentException: "ValueError",
  ArgumentNullException: "ValueError", FormatException: "ValueError",
  IllegalStateException: "RuntimeError",
  InvalidOperationException: "RuntimeError",
  NullPointerException: "AttributeError",
  ClassNotFoundException: "ImportError",
  NoSuchElementException: "LookupError", KeyNotFoundException: "KeyError",
  IndexOutOfBoundsException: "IndexError",
  IndexOutOfRangeException: "IndexError",
  ArithmeticException: "ZeroDivisionError",
  DivideByZeroException: "ZeroDivisionError",
  UnsupportedOperationException: "NotImplementedError",
  InterruptedException: "KeyboardInterrupt",
  SQLException: "Exception", ReferenceError: "NameError",
  RangeError: "ValueError", URIError: "ValueError",
  OverflowException: "OverflowError", OutOfMemoryError: "MemoryError",
  StackOverflowError: "RecursionError",
};
const EXC_TO_JAVA: Record<string, string> = {
  ValueError: "IllegalArgumentException", TypeError: "IllegalArgumentException",
  KeyError: "NoSuchElementException", IndexError: "IndexOutOfBoundsException",
  ZeroDivisionError: "ArithmeticException",
  FileNotFoundError: "FileNotFoundException", OSError: "IOException",
  IOError: "IOException", PermissionError: "IOException",
  RuntimeError: "RuntimeException", NotImplementedError: "UnsupportedOperationException",
  AssertionError: "AssertionError", StopIteration: "NoSuchElementException",
  AttributeError: "NullPointerException", NameError: "RuntimeException",
  ImportError: "ClassNotFoundException", ModuleNotFoundError: "ClassNotFoundException",
  OverflowError: "ArithmeticException", MemoryError: "OutOfMemoryError",
  RecursionError: "StackOverflowError", KeyboardInterrupt: "InterruptedException",
  TimeoutError: "IOException", ConnectionError: "IOException",
  BaseException: "Throwable", Error: "RuntimeException",
};
const EXC_TO_CS: Record<string, string> = {
  ValueError: "ArgumentException", TypeError: "ArgumentException",
  KeyError: "KeyNotFoundException", IndexError: "IndexOutOfRangeException",
  ZeroDivisionError: "DivideByZeroException",
  FileNotFoundError: "FileNotFoundException", OSError: "IOException",
  IOError: "IOException", PermissionError: "UnauthorizedAccessException",
  RuntimeError: "InvalidOperationException",
  NotImplementedError: "NotImplementedException",
  AssertionError: "InvalidOperationException",
  StopIteration: "InvalidOperationException",
  AttributeError: "NullReferenceException", NameError: "InvalidOperationException",
  ImportError: "TypeLoadException", ModuleNotFoundError: "TypeLoadException",
  OverflowError: "OverflowException", MemoryError: "OutOfMemoryException",
  RecursionError: "StackOverflowException", KeyboardInterrupt: "OperationCanceledException",
  TimeoutError: "TimeoutException", ConnectionError: "IOException",
  BaseException: "Exception", Error: "Exception",
  IllegalArgumentException: "ArgumentException",
  IllegalStateException: "InvalidOperationException",
  NullPointerException: "NullReferenceException",
  RuntimeException: "InvalidOperationException",
  Throwable: "Exception",
};
/** Which exception table a StmtOpts shape gets: Python-shaped, Java
 *  (String), C# (string), TS-like dispatch, or none (lang-owned). */
function excTable(o: StmtOpts): Record<string, string> | undefined {
  if (isPythonOpts(o)) return EXC_TO_PY;
  if (o.semi === ";" && o.tryStmt && !isTsOpts(o)) {
    try { return o.type(T.string) === "string" ? EXC_TO_CS : EXC_TO_JAVA; }
    catch { return EXC_TO_JAVA; }
  }
  if (!o.tryStmt || isTsOpts(o)) return EXC_TO_TS;
  return undefined;
}
const mapExc = (o: StmtOpts, type: string): string =>
  type.includes(".") ? type : excTable(o)?.[type] ?? type;

/** Well-known exception names with no TS/JS class (Python/Java/C#/
 *  Ruby builtins). `e instanceof ValueError` would ReferenceError at
 *  runtime, and the arithmetic bridges throw Error("ZeroDivisionError")
 *  — so these dispatch on the Error message instead, and throw sites
 *  construct Error("Name: msg") to match. Names TS does have
 *  (TypeError, SyntaxError, RangeError, ReferenceError...) dispatch
 *  normally and are not in this set. */
const EXC_BRIDGE_TS = new Set([
  // Python
  "ValueError", "KeyError", "IndexError", "AttributeError", "NameError",
  "RuntimeError", "ZeroDivisionError", "FileNotFoundError", "OSError",
  "IOError", "PermissionError", "TimeoutError", "ConnectionError",
  "ImportError", "ModuleNotFoundError", "StopIteration", "AssertionError",
  "NotImplementedError", "OverflowError", "MemoryError", "RecursionError",
  "LookupError", "ArithmeticError", "KeyboardInterrupt", "SystemExit",
  "GeneratorExit", "EOFError", "IsADirectoryError", "NotADirectoryError",
  "FileExistsError", "BrokenPipeError", "UnicodeDecodeError",
  "UnicodeEncodeError", "UnicodeError", "UnboundLocalError", "SystemError",
  "BufferError", "FloatingPointError", "IndentationError", "TabError",
  "ChildProcessError", "InterruptedError", "ProcessLookupError",
  "BlockingIOError", "ConnectionAbortedError", "ConnectionRefusedError",
  "ConnectionResetError", "Warning", "UserWarning", "DeprecationWarning",
  // Java
  "IOException", "SQLException", "IllegalArgumentException",
  "IllegalStateException", "NullPointerException", "ClassNotFoundException",
  "NoSuchElementException", "IndexOutOfBoundsException",
  "ArrayIndexOutOfBoundsException", "StringIndexOutOfBoundsException",
  "ArithmeticException", "UnsupportedOperationException",
  "InterruptedException", "NumberFormatException", "ClassCastException",
  "ConcurrentModificationException", "NoSuchMethodException",
  "NoSuchFieldException", "EOFException", "ParseException",
  "ExecutionException", "CancellationException", "UnknownHostException",
  "SocketException", "ConnectException", "SocketTimeoutException",
  "MalformedURLException", "NoSuchFileException", "AccessDeniedException",
  "FileAlreadyExistsException", "DirectoryNotEmptyException",
  "PatternSyntaxException", "DataFormatException",
  // C#
  "ArgumentException", "ArgumentNullException", "ArgumentOutOfRangeException",
  "InvalidOperationException", "NullReferenceException",
  "KeyNotFoundException", "IndexOutOfRangeException",
  "DivideByZeroException", "NotImplementedException", "FormatException",
  "OverflowException", "UnauthorizedAccessException",
  "OperationCanceledException", "DirectoryNotFoundException",
  "ObjectDisposedException", "NotSupportedException",
  // Ruby / PHP
  "ArgumentError", "StandardError", "NoMethodError", "FrozenError",
  "LoadError", "InvalidArgumentException", "LogicException",
  "OutOfBoundsException", "UnexpectedValueException",
]);
/** TS dispatch condition for one handler type. Unknown types get a
 *  typeof guard so an undefined class name cannot crash the catch. */
function tsDispatchCond(name: string, type: string): string {
  if (EXC_BRIDGE_TS.has(type))
    return `(${name} instanceof Error && (${name}.message === ${JSON.stringify(type)} || ${name}.message.startsWith(${JSON.stringify(type + ": ")})))`;
  const root = type.split(".")[0]!;
  return `(typeof ${root} !== "undefined" && ${name} instanceof ${type})`;
}

export function stmtStr(s: Stmt, o: StmtOpts): string {
  // nested blocks get the same re-binding treatment as fn bodies
  const body = (ss: Stmt[]) => stmtsStr(ss, o);
  switch (s.kind) {
    case "let": return o.letDecl(s);
    case "assign": {
      if (s.op === "@=" && !isPythonOpts(o))
        return `${o.expr(s.target)} = matmul(${o.expr(s.target)}, ${o.expr(s.value)})${o.semi}`;
      if (s.op === ">>>=" && isPythonOpts(o))
        return `${o.expr(s.target)} = ((int(${o.expr(s.target)}) & 4294967295) >> (int(${o.expr(s.value)}) & 31))`;
      return `${o.expr(s.target)} ${s.op} ${o.expr(s.value)}${o.semi}`;
    }
    case "return": return `${o.returnKw ?? "return"}${s.value ? " " + o.expr(s.value) : ""}${o.semi}`;
    case "expr":
      if (isMarker(s.expr, "__del") && s.expr.kind === "call" && s.expr.args[0])
        return isPythonOpts(o)
          ? `del ${o.expr(s.expr.args[0])}`
          : `delete ${o.expr(s.expr.args[0])}${o.semi}`;
      return `${o.expr(s.expr)}${o.semi}`;
    case "if": return o.ifStmt(o.expr(s.cond), body(s.then), s.else ? body(s.else) : undefined);
    case "while": return o.whileStmt(o.expr(s.cond), body(s.body));
    case "forRange": return o.forRange(s, body(s.body));
    case "forEach": {
      const rendered = o.forEach(s, body(s.body));
      if (!s.async) return rendered;
      if (isPythonOpts(o)) return `async ${rendered}`;
      return rendered.startsWith("for (") ? `for await (${rendered.slice(5)}` : rendered;
    }
    case "forC": {
      if (o.forC) return o.forC(s, body(s.body), o);
      const init = s.init ? stmtStr(s.init, o).replace(/;$/, "") : "";
      const step = s.step ? stmtStr(s.step, o).replace(/;$/, "") : "";
      return `for (${init}; ${s.cond ? o.expr(s.cond) : ""}; ${step}) {\n${indent(body(s.body))}\n}`;
    }
    case "try": {
      const b = body(s.body);
      const f = s.finallyBody ? body(s.finallyBody) : undefined;
      const handlers = s.catches?.length ? s.catches
        : s.catchBody ? [{ name: s.catchName, type: s.catchType, body: s.catchBody }]
        : [];
      const multi = (s.catches?.length ?? 0) > 1;
      if (isPythonOpts(o)) {
        // Real except clauses for every handler (single typed handler
        // previously went through the lang tryStmt unmapped). A lone
        // untyped handler is a TS/Java catch-all -> except Exception;
        // a bare except among several keeps bare semantics.
        if (!handlers.length)
          return f !== undefined
            ? `try:\n${indent(b || "pass")}\nfinally:\n${indent(f || "pass")}`
            : b;
        const clauses = handlers.map((c) => {
          const ty = c.type ? mapExc(o, c.type) : multi ? undefined : "Exception";
          return `\nexcept${ty ? ` ${ty}` : ""}${c.name ? ` as ${c.name}` : ""}:\n${indent(body(c.body) || "pass")}`;
        }).join("");
        return `try:\n${indent(b || "pass")}${clauses}` +
          (f !== undefined ? `\nfinally:\n${indent(f || "pass")}` : "");
      }
      if (o.semi === ";" && o.tryStmt && !isTsOpts(o) && handlers.length) {
        // Java/C#: native multi-catch clauses. The lang tryStmt only
        // renders the FIRST handler (mirror fields), so routing multi
        // through it silently dropped the rest, and routing it
        // through instanceof dispatch emitted invalid Java/C#.
        const clauses = handlers.map((c) =>
          ` catch (${c.type ? mapExc(o, c.type) : "Exception"} ${c.name ?? "e"}) {\n${indent(body(c.body))}\n}`).join("");
        return `try {\n${indent(b)}\n}${clauses}` +
          (f !== undefined ? ` finally {\n${indent(f)}\n}` : "");
      }
      if (handlers.length && (!o.tryStmt || isTsOpts(o)) &&
          handlers.some((c) => c.type)) {
        // TS/JS-shaped: dispatch on instanceof, rethrow unmatched.
        // Applies to a single typed handler too (its type was silently
        // dropped, making it a catch-all). Catch-all = final else;
        // handlers after it are unreachable and dropped with a note
        // (previously appended unconditionally after the chain, or
        // produced invalid `} else if` after a catch-all-first body).
        const name = handlers.find((c) => c.name)?.name ?? "e";
        const branches: string[] = [];
        let dead = 0, closed = false;
        for (const c of handlers) {
          if (closed) { dead++; continue; }
          const alias = c.name && c.name !== name ? `let ${c.name} = ${name}${o.semi}\n` : "";
          const inner = alias + body(c.body);
          if (!c.type) {
            // catch-all first: plain body; later: final else
            branches.push(branches.length ? `else {\n${indent(inner)}\n}` : inner);
            closed = true;
          } else branches.push(`${branches.length ? "else if" : "if"} ${tsDispatchCond(name, mapExc(o, c.type))} {\n${indent(inner)}\n}`);
        }
        if (!handlers.some((c) => !c.type))
          branches.push(`else {\n${indent(`throw ${name}${o.semi}`)}\n}`);
        const note = dead ? `\n${o.comment(`slop: ${dead} unreachable handler(s) after catch-all dropped`)}` : "";
        const head = `try {\n${indent(b)}\n} catch (${name}) {\n${indent(branches.join(" ") + note)}\n}`;
        return head + (f !== undefined ? ` finally {\n${indent(f)}\n}` : "");
      }
      const c = s.catchBody ? body(s.catchBody) : undefined;
      if (o.tryStmt) return o.tryStmt(s, b, c, f);
      return `try {\n${indent(b)}\n}` +
        (c !== undefined ? ` catch (${s.catchName ?? "e"}) {\n${indent(c)}\n}` : "") +
        (f !== undefined ? ` finally {\n${indent(f)}\n}` : "");
    }
    case "throw": {
      // rename a mapped exception constructor to match catch types;
      // TS-bridge names (no TS class) become Error("Name: msg") so
      // the message dispatch above can catch them
      let v = s.value;
      const calleeName = v && (v.kind === "new" || v.kind === "call") &&
        v.callee.kind === "name" ? v.callee.name
        : v?.kind === "name" ? v.name : undefined;
      if (v && calleeName && excTable(o) === EXC_TO_TS &&
          EXC_BRIDGE_TS.has(calleeName)) {
        const args = v.kind === "name" ? [] : v.args;
        const msg: Expr = args[0]
          ? { kind: "binary", op: "+",
              left: { kind: "string", value: `${calleeName}: ` }, right: args[0] }
          : { kind: "string", value: calleeName };
        v = { kind: "new", callee: { kind: "name", name: "Error" }, args: [msg] };
      } else if (v && (v.kind === "new" || v.kind === "call") &&
          v.callee.kind === "name") {
        const mapped = mapExc(o, v.callee.name);
        if (mapped !== v.callee.name)
          v = { ...v, callee: { kind: "name", name: mapped } };
      }
      return o.throwStmt ? o.throwStmt(s, v ? o.expr(v) : "")
        : `throw ${v ? o.expr(v) : "new Error(\"error\")"}${o.semi}`;
    }
    case "break": return `break${o.semi}`;
    case "continue": return `continue${o.semi}`;
    case "comment": return o.comment(s.text);
    case "native": return o.comment(`slop T2 native ${s.lang}: ${s.source}`);
  }
}
type Lambda = Extract<Expr, { kind: "lambda" }>;
const needsDecl = (e: Expr): e is Lambda =>
  e.kind === "lambda" && (!!e.async || !!e.generator || Array.isArray(e.body));

/** Hoist block/async lambdas out of one expression (not descending into
 *  other lambda bodies — those hoist when their own body renders). */
function hoistLambdas(e: Expr, fresh: () => string,
  out: { name: string; lam: Lambda }[]): Expr {
  if (needsDecl(e)) {
    const name = e.name ?? fresh();
    out.push({ name, lam: e });
    return { kind: "name", name };
  }
  if (!e || typeof e !== "object") return e;
  const walk = (n: unknown): unknown => {
    if (Array.isArray(n)) return n.map(walk);
    if (!n || typeof n !== "object") return n;
    const obj = n as Record<string, unknown>;
    if (obj.kind === "lambda") {
      const lam = n as Lambda;
      if (needsDecl(lam)) {
        const name = lam.name ?? fresh();
        out.push({ name, lam });
        return { kind: "name", name };
      }
      // expression lambda: hoist from its body expression + defaults
      return { ...lam,
        params: lam.params.map((p) => p.default
          ? { ...p, default: hoistLambdas(p.default, fresh, out) } : p),
        body: Array.isArray(lam.body) ? lam.body : hoistLambdas(lam.body, fresh, out) };
    }
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) copy[k] = walk(v);
    return copy;
  };
  return walk(e) as Expr;
}

/** Hoist from a statement's own expressions (nested blocks handle
 *  themselves through stmtsStr recursion). */
function hoistStmtLambdas(s: Stmt, fresh: () => string,
  out: { name: string; lam: Lambda }[]): Stmt {
  const h = (e?: Expr) => e ? hoistLambdas(e, fresh, out) : e;
  switch (s.kind) {
    case "let": return { ...s, init: h(s.init) };
    case "assign": return { ...s, value: h(s.value)! };
    case "return": return { ...s, value: h(s.value) };
    case "expr": return { ...s, expr: h(s.expr)! };
    case "throw": return { ...s, value: h(s.value) };
    case "if": return { ...s, cond: h(s.cond)! };
    case "while": return { ...s, cond: h(s.cond)! };
    case "forRange": return { ...s, from: h(s.from)!, to: h(s.to)! };
    case "forEach": return { ...s, iter: h(s.iter)! };
    case "forC": return { ...s, cond: h(s.cond) };
    default: return s;
  }
}

export const stmtsStr = (ss: Stmt[], o: StmtOpts): string => {
  // Python/Ruby-style re-binding lifts as repeated let; brace languages
  // reject redeclaration in one block, so later lets render as assigns.
  const seen = new Set<string>();
  const declStyle = isPythonOpts(o) || !!o.fnDecl;
  let seq = 0;
  const usedNames = new Set<string>();
  const collectNames = (n: unknown) => {
    if (Array.isArray(n)) { n.forEach(collectNames); return; }
    if (n && typeof n === "object") {
      const obj = n as Record<string, unknown>;
      if (typeof obj.name === "string") usedNames.add(obj.name);
      Object.values(obj).forEach(collectNames);
    }
  };
  collectNames(ss);
  const fresh = () => {
    let name: string;
    do { name = `__fn${seq++}`; } while (usedNames.has(name));
    usedNames.add(name);
    return name;
  };
  const lines: string[] = [];
  for (let i = 0; i < ss.length; i++) {
    const s = ss[i]!;
    // __using/__awaitUsing: bind, then wrap the rest of the block in
    // try/finally dispose (return/break/continue keep their target).
    const usingMarker = s.kind === "expr" &&
      (isMarker(s.expr, "__using") || isMarker(s.expr, "__awaitUsing"))
      ? s.expr : s.kind === "let" && s.init &&
        (isMarker(s.init, "__using") || isMarker(s.init, "__awaitUsing"))
        ? s.init : null;
    if (usingMarker && usingMarker.kind === "call") {
      const isAsync = isMarker(usingMarker, "__awaitUsing");
      const name = s.kind === "let" ? s.name : strArg(usingMarker.args[0]);
      const init = usingMarker.args[1]!;
      lines.push(stmtStr({ kind: "let", name, mutable: false,
        init: isAsync && init.kind !== "await" ? { kind: "await", expr: init } : init }, o));
      seen.add(name);
      const rest = stmtsStr(ss.slice(i + 1), o);
      const dispose = o.dispose ? o.dispose(name, isAsync)
        : `${isAsync ? "await " : ""}${name}.close()${o.semi}`;
      const tryStmt: Stmt = { kind: "try",
        body: [{ kind: "comment", text: "__using_body" }],
        finallyBody: [{ kind: "comment", text: "__using_dispose" }] };
      // Render through the target's try shape with placeholders swapped
      // for the real (already rendered) body/dispose text.
      let rendered: string;
      if (o.tryStmt) rendered = o.tryStmt(tryStmt, rest, undefined, dispose);
      else if (isPythonOpts(o))
        rendered = `try:\n${indent(rest || "pass")}\nfinally:\n${indent(dispose)}`;
      else rendered = `try {\n${indent(rest)}\n} finally {\n${indent(dispose)}\n}`;
      lines.push(rendered);
      break;
    }
    // Decorated nested decl: declaration, then name = deco(name)
    // bottom-up (decos stored in source order).
    if (s.kind === "expr" && isMarker(s.expr, "__decorate") && s.expr.kind === "call") {
      const name = strArg(s.expr.args[0]);
      const decl = s.expr.args[1]!;
      // mutable binding: the decorator assigns back over the name
      if (decl.kind === "lambda" && !isPythonOpts(o) && !o.fnDecl)
        lines.push(stmtStr({ kind: "let", name, mutable: true, init: decl }, o));
      else lines.push(stmtsStr([{ kind: "expr", expr: decl }], o));
      seen.add(name);
      for (const d of [...s.expr.args.slice(2)].reverse())
        lines.push(stmtStr({ kind: "assign",
          target: { kind: "name", name }, op: "=",
          value: { kind: "call", callee: d, args: [{ kind: "name", name }] } }, o));
      continue;
    }
    // Nested class/interface/enum markers in statement position.
    if (s.kind === "expr" && markerName(s.expr)) {
      const m = markerName(s.expr)!;
      if (m === "__class") {
        lines.push(classMarkerStr(s.expr, o));
        // static initialization block runs at class definition
        if (s.expr.kind === "call" && mapMembers(s.expr.args[2])
            .some((mm) => mm.name === "static:__staticInit")) {
          const cname = strArg(s.expr.args[0]) || "Anonymous";
          lines.push(`${cname}.__staticInit()${o.semi}`);
        }
        continue;
      }
      if (m === "__interface") { lines.push(interfaceMarkerStr(s.expr, o)); continue; }
      if (m === "__enum") { lines.push(enumMarkerStr(s.expr, o)); continue; }
    }
    if (s.kind === "let" && s.init && markerName(s.init)) {
      const m = markerName(s.init)!;
      if (m === "__class") {
        lines.push(classMarkerStr(s.init, o, s.name)); seen.add(s.name);
        if (s.init.kind === "call" && mapMembers(s.init.args[2])
            .some((mm) => mm.name === "static:__staticInit"))
          lines.push(`${s.name}.__staticInit()${o.semi}`);
        continue;
      }
      if (m === "__interface") { lines.push(interfaceMarkerStr(s.init, o, s.name)); seen.add(s.name); continue; }
      if (m === "__enum") { lines.push(enumMarkerStr(s.init, o, s.name)); seen.add(s.name); continue; }
    }
    // Nested fn declaration: named lambda in statement position binds.
    if (s.kind === "expr" && s.expr.kind === "lambda" && s.expr.name) {
      lines.push(declStyle || s.expr.async || Array.isArray(s.expr.body)
        ? fnDeclStr(s.expr.name, s.expr, o)
        : stmtStr({ kind: "let", name: s.expr.name, mutable: false, init: s.expr }, o));
      seen.add(s.expr.name);
      continue;
    }
    if (declStyle) {
      // let/assign of a block/async lambda becomes a def; other
      // block/async lambdas in the statement hoist to defs before it
      // (Python lambda has no block body and no async form — the old
      // rendering silently dropped the body as `lambda: None`).
      if ((s.kind === "let" && s.init && needsDecl(s.init)) ||
          (s.kind === "assign" && s.op === "=" && s.target.kind === "name" &&
           needsDecl(s.value))) {
        const name = s.kind === "let" ? s.name : (s.target as { name: string }).name;
        const lam = (s.kind === "let" ? s.init : s.value) as Lambda;
        lines.push(fnDeclStr(name, lam, o));
        seen.add(name);
        continue;
      }
      const hoisted: { name: string; lam: Lambda }[] = [];
      const rewritten = hoistStmtLambdas(s, fresh, hoisted);
      for (const hst of hoisted) lines.push(fnDeclStr(hst.name, hst.lam, o));
      if (rewritten.kind === "let") {
        if (seen.has(rewritten.name) && rewritten.init) {
          lines.push(stmtStr({ kind: "assign",
            target: { kind: "name", name: rewritten.name }, op: "=",
            value: rewritten.init }, o));
          continue;
        }
        if (seen.has(rewritten.name)) continue;
        seen.add(rewritten.name);
      }
      lines.push(stmtStr(rewritten, o));
      continue;
    }
    if (s.kind === "let") {
      if (seen.has(s.name) && s.init) {
        lines.push(stmtStr({ kind: "assign",
          target: { kind: "name", name: s.name }, op: "=", value: s.init }, o));
        continue;
      }
      if (seen.has(s.name)) continue;
      seen.add(s.name);
    }
    lines.push(stmtStr(s, o));
  }
  return lines.filter((line) => line !== "").join("\n");
};

/**
 * Merge every IR `_main` (top-level statements) into one entry point.
 * Sources may split top-level code around declarations (Python/TS);
 * targets with a single entry (C/Go/Java/Kotlin...) must not emit two
 * mains. The merged body lands at the LAST `_main` position (after the
 * declarations the earlier fragments may call), or folds into a user
 * `main` when one exists. Pure: input decls are not mutated.
 */
export function mergeMainDecls(decls: Decl[]): Decl[] {
  type Fn = Extract<Decl, { kind: "fn" }>;
  const isFn = (d: Decl, name: string): d is Fn => d.kind === "fn" && d.name === name;
  const loose = decls.filter((d) => isFn(d, "_main"));
  if (!loose.length) return decls;
  const body = loose.flatMap((d) => d.body);
  const userMain = decls.find((d) => isFn(d, "main"));
  if (userMain) {
    return decls.flatMap((d): Decl[] =>
      isFn(d, "_main") ? [] : d === userMain ? [{ ...d, body: [...body, ...d.body] }] : [d]);
  }
  if (loose.length === 1) return decls;
  const last = loose[loose.length - 1]!;
  return decls.flatMap((d): Decl[] =>
    isFn(d, "_main") ? (d === last ? [{ ...d, body }] : []) : [d]);
}

/**
 * Canonical member-call names in IR, so emitters map one vocabulary:
 * upper/lower/trim/split/join/replace/startsWith/endsWith/contains/
 * append/pop. Lifters pass their spellings; unknown methods pass through.
 */
export const CANONICAL_METHODS: Record<string, string> = {
  toUpperCase: "upper", to_uppercase: "upper", upcase: "upper", ToUpper: "upper",
  toLowerCase: "lower", to_lowercase: "lower", downcase: "lower", ToLower: "lower",
  strip: "trim", Trim: "trim", trimSpace: "trim",
  includes: "contains", Contains: "contains", "include?": "contains",
  push: "append", add: "append", Add: "append",
  starts_with: "startsWith", StartsWith: "startsWith", "start_with?": "startsWith",
  startswith: "startsWith",
  ends_with: "endsWith", EndsWith: "endsWith", "end_with?": "endsWith",
  endswith: "endsWith",
  ljust: "padEnd", rjust: "padStart", // python emit maps padEnd/padStart back
  toString: "toString", to_string: "toString",
  IndexOf: "indexOf", index_of: "indexOf",
  Replace: "replace", Split: "split", Join: "join",
  select: "filter", collect: "map", // ruby/rust iterator spellings
  each: "forEach",
};

export function canonicalizeMethods<T>(node: T, extra: Record<string, string> = {}): T {
  const table = { ...CANONICAL_METHODS, ...extra };
  const walk = (n: unknown): unknown => {
    if (Array.isArray(n)) return n.map(walk);
    if (!n || typeof n !== "object") return n;
    const o = { ...(n as Record<string, unknown>) };
    if (o.kind === "call" && o.callee && typeof o.callee === "object") {
      const c = o.callee as Record<string, unknown>;
      if (c.kind === "member" && typeof c.name === "string" && table[c.name])
        o.callee = { ...c, name: table[c.name] };
    }
    for (const k of Object.keys(o)) if (k !== "callee" || o.kind !== "call") o[k] = walk(o[k]);
    if (o.kind === "call") o.callee = walk(o.callee);
    return o;
  };
  return walk(node) as T;
}

/** Bottom-up expression rewrite over a module/decl/stmt tree (pure). */
export function mapExprs<T>(node: T, f: (e: Expr) => Expr | undefined): T {
  const walk = (n: unknown): unknown => {
    if (Array.isArray(n)) return n.map(walk);
    if (!n || typeof n !== "object") return n;
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(n as Record<string, unknown>)) o[k] = walk(v);
    if (typeof o.kind === "string") {
      const r = f(o as unknown as Expr);
      if (r) return r;
    }
    return o;
  };
  return walk(node) as T;
}

export type SwitchCase = { values: Expr[] | null; body: Stmt[] }; // null = default

const hasNestedBreak = (ss: Stmt[]): boolean => ss.some((s) =>
  s.kind === "if" ? hasNestedBreak(s.then) || hasNestedBreak(s.else ?? [])
  : s.kind === "try" ? hasNestedBreak(s.body) || hasNestedBreak(s.catchBody ?? []) ||
      (s.catches ?? []).some((c) => hasNestedBreak(c.body)) ||
      hasNestedBreak(s.finallyBody ?? [])
  : false);
const hasContinue = (ss: Stmt[]): boolean => ss.some((s) =>
  s.kind === "continue" ||
  (s.kind === "if" && (hasContinue(s.then) || hasContinue(s.else ?? []))) ||
  (s.kind === "try" && (hasContinue(s.body) || hasContinue(s.catchBody ?? []) ||
    (s.catches ?? []).some((c) => hasContinue(c.body)) ||
    hasContinue(s.finallyBody ?? []))));

/**
 * switch/match/case -> if/else chain (exact semantics, works in every
 * preset; no IR switch kind needed). Subject evaluated once via a temp
 * when it is not a name/literal. C-like fallthrough (fallthrough=true):
 * a case body not ending in break/return/throw/continue flows into the
 * next case body. Top-level `break` = switch exit, stripped. A break
 * nested in if/try targets the switch too: the chain is wrapped in
 * while(true){...;break} so it still exits the switch — unless a
 * `continue` (outer-loop target) is present, which the wrapper would
 * capture; then it is reported T1 instead.
 */
export function switchToIf(
  subject: Expr | null, cases: SwitchCase[],
  opts: { fallthrough?: boolean; losses?: Losses; construct?: string } = {},
): Stmt[] {
  const simple = !subject || ["name", "int", "float", "string", "bool", "null"].includes(subject.kind);
  const subj: Expr = subject && simple ? subject : { kind: "name", name: "__switch" };
  // effective bodies with fallthrough + top-level break stripping
  const bodies: Stmt[][] = cases.map(() => []);
  for (let i = cases.length - 1; i >= 0; i--) {
    const raw = cases[i]!.body;
    const brk = raw.findIndex((s) => s.kind === "break");
    const own = brk >= 0 ? raw.slice(0, brk) : raw;
    const last = own[own.length - 1];
    const terminates = brk >= 0 || (last && ["return", "throw", "continue"].includes(last.kind));
    bodies[i] = opts.fallthrough && !terminates && i + 1 < cases.length
      ? [...own, ...bodies[i + 1]!] : own;
  }
  let chain: Stmt[] | undefined;
  const defIdx = cases.findIndex((c) => c.values === null);
  if (defIdx >= 0) chain = bodies[defIdx];
  for (let i = cases.length - 1; i >= 0; i--) {
    const c = cases[i]!;
    if (c.values === null) continue;
    const cond = c.values
      .map((v): Expr => subject
        ? { kind: "binary", op: "==", left: subj, right: v } : v)
      .reduce((a, b): Expr => ({ kind: "binary", op: "||", left: a, right: b }));
    chain = [{ kind: "if", cond, then: bodies[i]!, else: chain }];
  }
  const out: Stmt[] = [];
  if (subject && !simple)
    out.push({ kind: "let", name: "__switch", mutable: false, init: subject });
  const all = bodies.flat();
  if (hasNestedBreak(all) && !hasContinue(all)) {
    out.push({ kind: "while", cond: { kind: "bool", value: true },
      body: [...(chain ?? []), { kind: "break" }] });
  } else {
    if (hasNestedBreak(all) && opts.losses)
      opts.losses.t1(opts.construct ?? "switch/break",
        "break nested in switch case with continue present; break may target enclosing loop");
    out.push(...(chain ?? []));
  }
  return out;
}

/** match/switch expression arms -> nested ternary (default arm required by caller). */
export function matchToTernary(subject: Expr, cases: SwitchCase[], fallback: Expr): Expr {
  let out = fallback;
  for (let i = cases.length - 1; i >= 0; i--) {
    const c = cases[i]!;
    if (c.values === null) continue;
    const cond = c.values
      .map((v): Expr => ({ kind: "binary", op: "==", left: subject, right: v }))
      .reduce((a, b): Expr => ({ kind: "binary", op: "||", left: a, right: b }));
    const body = c.body;
    const value: Expr = body.length === 1 && body[0]!.kind === "return"
      ? (body[0] as Extract<Stmt, { kind: "return" }>).value ?? { kind: "null" }
      : body.length === 1 && body[0]!.kind === "expr"
        ? (body[0] as Extract<Stmt, { kind: "expr" }>).expr
        : { kind: "call", callee: { kind: "lambda", params: [], body }, args: [] };
    out = { kind: "ternary", cond, then: value, else: out };
  }
  return out;
}

/** Names bound to map literals / map-typed decls in a module.
 *  Emitters use this to tell dict operations (len/in/member) from
 *  list/string ones when the IR carries no type at the use site. */
export function mapVarNames(module: unknown): Set<string> {
  const out = new Set<string>();
  const scan = (v: unknown): void => {
    if (Array.isArray(v)) { v.forEach(scan); return; }
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if ((o.kind === "let" || o.kind === "const") && typeof o.name === "string") {
      const init = (o.init ?? o.value) as { kind?: string } | undefined;
      if (init?.kind === "map" || (o.type as { kind?: string })?.kind === "map")
        out.add(o.name);
    }
    Object.values(o).forEach(scan);
  };
  scan(module);
  return out;
}

/** Trailing keyword-argument map (Python f(k=1) / sorted(xs,
 *  reverse=True) lift to a trailing {k: v} map arg): split positional
 *  args from the keyword map. Shared by core emitters. */
export function splitKwargs(args: Expr[]): { pos: Expr[]; kw: Map<string, Expr> } {
  const kw = new Map<string, Expr>();
  const pos = [...args];
  while (pos.length) {
    const last = pos[pos.length - 1]!;
    if (last.kind !== "map" || !last.entries.length ||
        !last.entries.every((en) => en.key.kind === "string" && !isSpreadEntry(en)))
      break;
    pos.pop();
    for (const en of last.entries)
      kw.set((en.key as Extract<Expr, { kind: "string" }>).value, en.value);
  }
  return { pos, kw };
}

/**
 * Lower IR constructs a preset does not natively emit, so no preset ever
 * crashes or silently drops class/try/throw/new/generics. Native presets
 * (see translate.ts) skip this. Losses are reported, never silent:
 * class -> struct + Class_method fns (T1), new -> plain call (T1),
 * generics -> erased to any (T1), try -> body+finally, catch dropped (T2),
 * throw -> print of value (T2).
 */
export function lowerModule(module: Module, losses: Losses, lang: string): Module {
  // No-op unless a lowerable construct is present: doc/markup modules and
  // plain fn/struct modules must reach their emitter byte-identical.
  const raw = JSON.stringify(module.decls);
  if (!/"kind":"(class|try|throw|new|await|ternary)"/.test(raw) &&
      !raw.includes('"typeParams"') && !raw.includes("__spread") &&
      !raw.includes('"keyName"') && !raw.includes('"optional":true') &&
      !raw.includes("__class") && !raw.includes("__interface") &&
      !raw.includes("__enum") && !raw.includes("__using") &&
      !raw.includes("__awaitUsing") && !raw.includes('"catches"') &&
      !raw.includes('"kind":"yield"') && !raw.includes('"generator"') &&
      !raw.includes("__isSeq") && !raw.includes("__isMap") &&
      !raw.includes("__hasKey") &&
      !raw.includes('"accessor"') && !raw.includes("__rest") &&
      !raw.includes("__del") && !raw.includes("__decorate") && !raw.includes('"abstract"') &&
      !raw.includes('"cached"') && !raw.includes('"deleter"') &&
      !/"op":"(mod|>>>|post\+\+|post--|pre\+\+|pre--)"/.test(raw) &&
      !/__at|__get|__has|__repeat|__append|__arrayOf|__chars|__truncDiv|sortNumeric|appendVoid|replaceAll/.test(raw) &&
      !/"kind":"lambda"[^}]*"(async|name)":/.test(raw))
    return module;
  const typeParams = new Set<string>();
  const collectTp = (n: unknown): void => {
    if (Array.isArray(n)) { n.forEach(collectTp); return; }
    if (n && typeof n === "object") {
      const o = n as Record<string, unknown>;
      if (Array.isArray(o.typeParams))
        for (const t of o.typeParams) if (typeof t === "string") typeParams.add(t);
      Object.values(o).forEach(collectTp);
    }
  };
  collectTp(module.decls);
  const eraseType = (t: unknown): unknown => {
    if (!t || typeof t !== "object") return t;
    const o = t as Record<string, unknown>;
    if (o.kind === "named" && typeof o.name === "string" && typeParams.has(o.name))
      return { kind: "any" };
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o))
      out[k] = Array.isArray(v) ? v.map(eraseType) : eraseType(v);
    if (out.kind === "named" && Array.isArray(out.args)) delete out.args;
    return out;
  };
  let sawGenerics = false, sawNew = false, sawAsync = false, sawBlockLambda = false;
  let sawMatchType = false;
  let sawYield = false, sawRest = false, sawDel = false, sawAbstract = false;
  const lowerExprs = <X,>(node: X): X => mapExprs(node, (e) => {
    if (e.kind === "yield") {
      sawYield = true;
      return { kind: "call", callee: { kind: "name", name: "yield" },
        args: e.value ? [e.value] : [] };
    }
    if (e.kind === "call" && e.callee.kind === "name" && e.args[0] &&
        ["__isSeq", "__isMap", "__hasKey"].includes(e.callee.name)) {
      // no sequence/mapping type test in the lowered vocabulary: keep
      // the length/key shape, report the lost type check (T1)
      sawMatchType = true;
      if (e.callee.name === "__hasKey")
        return { kind: "binary", op: "in", left: e.args[1] ?? { kind: "string", value: "" },
          right: e.args[0] };
      if (e.callee.name === "__isMap") return { kind: "bool", value: true };
      return { kind: "binary", op: ">=",
        left: { kind: "call", callee: { kind: "name", name: "len" }, args: [e.args[0]] },
        right: { kind: "int", value: 0 } };
    }
    if (e.kind === "lambda") {
      let lam = e;
      if (lam.typeParams?.length) {
        sawGenerics = true;
        lam = { ...lam, typeParams: undefined, typeParamBounds: undefined };
      }
      if (lam.async) { sawAsync = true; lam = { ...lam, async: undefined }; }
      if (lam.generator || lam.accessor) {
        sawYield = true;
        lam = { ...lam, generator: undefined, accessor: undefined };
      }
      if (Array.isArray(lam.body)) {
        if (lam.body.length === 1 && lam.body[0]!.kind === "return")
          lam = { ...lam, body: (lam.body[0] as Extract<Stmt, { kind: "return" }>).value ?? { kind: "null" } };
        else if (lam.body.length === 0) lam = { ...lam, body: { kind: "null" } };
        else sawBlockLambda = true;
      }
      return lam !== e ? lam : undefined;
    }
    if (e.kind === "new") {
      sawNew = true;
      const callee = e.callee.kind === "name"
        ? { kind: "name" as const, name: `${e.callee.name}_new` } : e.callee;
      return { kind: "call", callee, args: e.args };
    }
    if (e.kind === "await") { sawAsync = true; return e.expr; }
    if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "__rest") {
      sawRest = true; return e.args[0] ?? { kind: "null" };
    }
    if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "__del") {
      sawDel = true;
      return e.args[0]
        ? { kind: "binary", op: "=", left: e.args[0], right: { kind: "null" } }
        : { kind: "null" };
    }
    if (e.kind === "call" && e.typeArgs?.length) {
      sawGenerics = true;
      const { typeArgs: _drop, ...rest } = e;
      return rest;
    }
    return undefined;
  });
  // ternary in statement position -> if/else (exact); nested ternary is
  // lowered to (cond && then) || else below with a T1 (falsy-then caveat)
  const ternaryStmt = (st: Stmt): Stmt[] | null => {
    const val = st.kind === "let" ? st.init
      : st.kind === "assign" || st.kind === "return" || st.kind === "expr"
        ? (st.kind === "expr" ? st.expr : st.value) : undefined;
    if (!val || val.kind !== "ternary") return null;
    const withVal = (v: Expr): Stmt =>
      st.kind === "let" ? { ...st, init: v }
      : st.kind === "assign" ? { ...st, value: v }
      : st.kind === "return" ? { ...st, value: v }
      : { kind: "expr", expr: v };
    return [{ kind: "if", cond: val.cond, then: lowerStmts([withVal(val.then)]),
      else: lowerStmts([withVal(val.else)]) }];
  };
  const lowerStmts = (stmts: Stmt[]): Stmt[] => {
    const out: Stmt[] = [];
    for (let i = 0; i < stmts.length; i++) {
      const st = stmts[i]!;
      // __using: bind + rest + dispose; early return/throw skips
      // dispose in this lowering (reported, never silent).
      const usingMarker = st.kind === "expr" &&
        (isMarker(st.expr, "__using") || isMarker(st.expr, "__awaitUsing"))
        ? st.expr : st.kind === "let" && st.init &&
          (isMarker(st.init, "__using") || isMarker(st.init, "__awaitUsing"))
          ? st.init : null;
      if (usingMarker && usingMarker.kind === "call") {
        const name = st.kind === "let" ? st.name : strArg(usingMarker.args[0]);
        losses.t1(`${lang}/using`,
          "using lowered to bind + body + close(); dispose not guaranteed on early exit");
        out.push({ kind: "let", name, mutable: false, init: usingMarker.args[1] });
        out.push(...lowerStmts(stmts.slice(i + 1)));
        out.push({ kind: "expr", expr: { kind: "call",
          callee: { kind: "member", object: { kind: "name", name }, name: "close" },
          args: [] } });
        break;
      }
      // nested fn declaration binds as a let-lambda
      if (st.kind === "expr" && st.expr.kind === "lambda" && st.expr.name) {
        out.push({ kind: "let", name: st.expr.name, mutable: false, init: st.expr });
        continue;
      }
      out.push(...lowerStmt(st));
    }
    return out;
  };
  const lowerStmt = (st: Stmt): Stmt[] => {
    const t = ternaryStmt(st);
    if (t) return t;
    switch (st.kind) {
      case "try": {
        losses.t2(`${lang}/try`, "try/catch not modelled by this preset; body+finally emitted, catch dropped");
        return [...lowerStmts(st.body), ...lowerStmts(st.finallyBody ?? [])];
      }
      case "throw":
        losses.t2(`${lang}/throw`, "throw not modelled by this preset; value printed");
        return [{ kind: "expr", expr: { kind: "call",
          callee: { kind: "name", name: "print" },
          args: [st.value ?? { kind: "string", value: "error" }] } }];
      case "if": return [{ ...st, then: lowerStmts(st.then),
        else: st.else ? lowerStmts(st.else) : undefined }];
      case "while": case "forRange":
        return [{ ...st, body: lowerStmts(st.body) }];
      case "forEach": {
        if (st.async) losses.t1(`${lang}/async-for`, "async for lowered to for");
        const { async: _a, ...rest } = st;
        return [{ ...rest, body: lowerStmts(st.body) }];
      }
      case "forC": return [{ ...st, body: lowerStmts(st.body),
        init: st.init ? lowerStmts([st.init])[0] : undefined,
        step: st.step ? lowerStmts([st.step])[0] : undefined }];
      default: return [st];
    }
  };
  // Nested class/interface/enum markers hoist to declarations so the
  // class/struct/enum lowering below applies; the statement becomes a
  // comment (name now lives at module level — reported T1).
  const extraDecls: Decl[] = [];
  const markerToDecl = (e: Expr, nameOverride?: string): Decl | null => {
    if (e.kind !== "call") return null;
    const m = markerName(e);
    if (m === "__class" || m === "__interface") {
      for (const n of markerNotes(e))
        losses.t1(n.replace(/^slop T1 ([^:]+):.*$/, "$1"), n);
    }
    if (m === "__class") {
      const name = nameOverride || strArg(e.args[0]) || "Anonymous";
      losses.t1(`${lang}/nested-class`, `nested class ${name} hoisted to module level`);
      const tp = markerTypeParams(e);
      return { kind: "class", name, extends: strArg(e.args[1]) || undefined,
        typeParams: tp.names.length ? tp.names : undefined,
        typeParamBounds: Object.keys(tp.bounds).length ? tp.bounds : undefined,
        fields: mapMembers(e.args[3]).map((f) => ({
          name: f.name.replace(/^static:/, ""),
          init: f.value.kind === "null" ? undefined : f.value })),
        methods: mapMembers(e.args[2]).flatMap((mm) => {
          if (mm.value.kind !== "lambda") return [];
          const k = markerKey(mm.name);
          return [{
            name: k.name,
            params: mm.value.params, ret: mm.value.ret,
            body: Array.isArray(mm.value.body) ? mm.value.body
              : [{ kind: "return" as const, value: mm.value.body }],
            async: mm.value.async, static: k.isStatic || k.isClass,
            generator: k.generator || mm.value.generator,
            accessor: k.accessor ?? mm.value.accessor,
            abstract: k.abstract || undefined,
            cached: k.cached || undefined,
            deleter: k.deleter || undefined,
            classMethod: k.isClass || undefined,
            typeParams: mm.value.typeParams,
            typeParamBounds: mm.value.typeParamBounds,
            isConstructor: ["constructor", "__init__"].includes(k.name),
          }];
        }) };
    }
    if (m === "__interface") {
      const name = nameOverride || strArg(e.args[0]);
      losses.t1(`${lang}/nested-interface`,
        `nested interface ${name} lowered to struct; method signatures dropped`);
      return { kind: "struct", name,
        fields: mapMembers(e.args[2]).map((f) => ({ name: f.name, type: T.any })) };
    }
    if (m === "__enum") {
      const name = nameOverride || strArg(e.args[0]);
      const variants = mapMembers(e.args[1]);
      if (variants.some((v) => v.value.kind !== "null"))
        losses.t1(`${lang}/nested-enum`, `nested enum ${name} values dropped in lowering`);
      return { kind: "enum", name, variants: variants.map((v) => v.name) };
    }
    return null;
  };
  const extractFromStmts = (stmts: Stmt[]): Stmt[] => stmts.flatMap((st) => {
    if (st.kind === "expr" && isMarker(st.expr, "__decorate") && st.expr.kind === "call") {
      const name = strArg(st.expr.args[0]);
      const decl = st.expr.args[1]!;
      const assigns: Stmt[] = [...st.expr.args.slice(2)].reverse().map((d) => ({
        kind: "assign" as const, target: { kind: "name" as const, name }, op: "=",
        value: { kind: "call" as const, callee: d, args: [{ kind: "name" as const, name }] } }));
      return [...extractFromStmts([{ kind: "expr", expr: decl }]), ...assigns];
    }
    const marker = st.kind === "expr" && markerName(st.expr) &&
        ["__class", "__interface", "__enum"].includes(markerName(st.expr)!)
      ? st.expr : st.kind === "let" && st.init && markerName(st.init) &&
        ["__class", "__interface", "__enum"].includes(markerName(st.init)!)
        ? st.init : null;
    if (marker) {
      const decl = markerToDecl(marker, st.kind === "let" ? st.name : undefined);
      if (decl) extraDecls.push(decl);
      return [{ kind: "comment" as const, text: `slop: nested ${markerName(marker)!.slice(2)} hoisted` }];
    }
    switch (st.kind) {
      case "if": return [{ ...st, then: extractFromStmts(st.then),
        else: st.else ? extractFromStmts(st.else) : undefined }];
      case "while": case "forRange": case "forEach": case "forC":
        return [{ ...st, body: extractFromStmts(st.body) }];
      case "try": return [{ ...st, body: extractFromStmts(st.body),
        catchBody: st.catchBody ? extractFromStmts(st.catchBody) : undefined,
        catches: st.catches?.map((c) => ({ ...c, body: extractFromStmts(c.body) })),
        finallyBody: st.finallyBody ? extractFromStmts(st.finallyBody) : undefined }];
      default: return [st];
    }
  });
  const extracted = module.decls.map((d) =>
    d.kind === "fn" ? { ...d, body: extractFromStmts(d.body) }
    : d.kind === "class" ? { ...d, methods: d.methods.map((mm) =>
        ({ ...mm, body: extractFromStmts(mm.body) })) }
    : d);
  const decls: Decl[] = [];
  for (const d0 of [...extracted, ...extraDecls]) {
    const d = lowerExprs(eraseType(d0) as Decl);
    if (d.kind === "class") {
      if (d.typeParams?.length) sawGenerics = true;
      losses.t1(`${lang}/class`, `class ${d.name} lowered to struct + ${d.name}_* functions` +
        (d.extends ? `; inheritance from ${d.extends} dropped` : ""));
      decls.push({ kind: "struct", name: d.name, fields: d.fields, exported: d.exported });
      for (const m of d.methods) {
        if (m.typeParams?.length) sawGenerics = true;
        if (m.generator || m.accessor) sawYield = true;
        if (m.abstract || m.cached) sawAbstract = true;
        const isCtor = !!m.isConstructor;
        const body = lowerStmts(m.body);
        decls.push({ kind: "fn",
          name: isCtor ? `${d.name}_new`
            : `${d.name}_${m.deleter ? "del_" : m.accessor ? `${m.accessor}_` : ""}${m.name}`,
          params: isCtor || m.static ? m.params
            : [{ name: "this", type: T.named(d.name) }, ...m.params],
          ret: isCtor ? T.named(d.name) : m.ret,
          body: isCtor ? [
            { kind: "let", name: "this", type: T.named(d.name), mutable: true,
              init: { kind: "map", entries: d.fields.map((f) => ({
                key: { kind: "string" as const, value: f.name },
                value: f.init ?? { kind: "null" as const } })) } },
            ...body,
            { kind: "return", value: { kind: "name", name: "this" } },
          ] : body,
          exported: d.exported });
      }
      if (!d.methods.some((m) => m.isConstructor))
        decls.push({ kind: "fn", name: `${d.name}_new`,
          params: d.fields.map((f) => ({ name: f.name, type: f.type })),
          ret: T.named(d.name),
          body: [{ kind: "return", value: { kind: "map",
            entries: d.fields.map((f) => ({ key: { kind: "string" as const, value: f.name },
              value: { kind: "name" as const, name: f.name } })) } }],
          exported: d.exported });
    } else if (d.kind === "fn") {
      if (d.typeParams?.length) sawGenerics = true;
      if (d.generator) sawYield = true;
      const { typeParams: _tp, typeParamBounds: _tb, generator: _gen, ...rest } = d; // keep async: emitters T2 it themselves
      decls.push({ ...rest, body: lowerStmts(d.body),
        params: d.params.map(({ optional: _o, variadic: _v, ...p }) => p) });
    } else if (d.kind === "import") {
      const { namespace: _n, aliases: _a, ...rest } = d;
      decls.push(rest);
    } else decls.push(d);
  }
  if (sawGenerics) losses.t1(`${lang}/generics`, "generic type parameters and bounds erased");
  if (sawMatchType) losses.t1(`${lang}/match-pattern`,
    "match sequence/mapping type check lowered without a type test; a str/dict subject may match a sequence arm");
  if (sawNew) losses.t1(`${lang}/new`, "new X(...) lowered to X_new(...)");
  if (sawAsync) losses.t1(`${lang}/async`, "async/await lowered to synchronous call");
  if (sawYield) losses.t1(`${lang}/generator`,
    "generator/accessor lowered: yield becomes yield() call, accessor a plain method");
  if (sawBlockLambda) losses.t1(`${lang}/block-lambda`,
    "multi-statement lambda body kept as block; this preset's lambda may not render it");
  if (sawRest) losses.t1(`${lang}/rest-pattern`,
    "object rest lowered to the whole object; named keys not removed");
  if (sawDel) losses.t1(`${lang}/del`, "del/delete lowered to assigning null");
  if (sawAbstract) losses.t1(`${lang}/abstract`,
    "abstract/cached_property lowered to plain method; enforcement/caching lost");
  // remaining nested ternary / spread / optional-chain / forEach key:
  // lower to shapes every preset emits, reported T1 (never silent)
  let sawTernary = false, sawSpread = false, sawOptional = false, sawKey = false;
  // Canonical constructs (ir.ts) have no verbatim form in most presets:
  // lower to generic shapes here, exact where the formula is exact
  // (floored mod / unsigned shift over the target's % and >>), named
  // T1/T2 where it is not. Never leak __at/sortNumeric/mod verbatim.
  const sawCanon = new Set<string>();
  const canon = (key: string, tier: "t1" | "t2", msg: string) => {
    if (sawCanon.has(key)) return;
    sawCanon.add(key);
    losses[tier](`${lang}/${key}`, msg);
  };
  const lowered = mapExprs({ decls }, (e) => {
    if (e.kind === "binary" && e.op === "mod") {
      const pct = (a: Expr, b: Expr): Expr => ({ kind: "binary", op: "%", left: a, right: b });
      return pct({ kind: "binary", op: "+", left: pct(e.left, e.right), right: e.right }, e.right);
    }
    if (e.kind === "binary" && e.op === ">>>") {
      const pct = (a: Expr, b: Expr): Expr => ({ kind: "binary", op: "%", left: a, right: b });
      const M: Expr = { kind: "int", value: 4294967296 };
      return { kind: "binary", op: ">>",
        left: pct({ kind: "binary", op: "+", left: pct(e.left, M), right: M }, M),
        right: pct(e.right, { kind: "int", value: 32 }) };
    }
    if (e.kind === "binary" && ["post++", "post--", "pre++", "pre--"].includes(e.op)) {
      canon("incdec", "t2", "increment/decrement expression not modelled by this preset; update dropped");
      return e.left;
    }
    if (e.kind === "call" && e.callee.kind === "name") {
      const [a, b] = e.args;
      switch (e.callee.name) {
        case "__at":
          // bash/zsh/awk emitters render __at exactly (native negative
          // subscript / length-relative); keep the canonical form so a
          // plain TS xs[-1] (undefined) is never conflated with it.
          if (["bash", "zsh", "awk"].includes(lang)) return undefined;
          canon("negative-index", "t1", "negative index lowered to plain index; target may not count from the end");
          return a && b ? { kind: "index", object: a, index: b } : { kind: "null" };
        case "__get":
          canon("missing-key", "t1", "missing-key-safe access lowered to plain index; missing key may raise");
          return a && b ? { kind: "index", object: a, index: b } : { kind: "null" };
        case "__has":
          return a && b ? { kind: "binary", op: "in", left: b, right: a } : { kind: "bool", value: false };
        case "__repeat":
          // bash/zsh/awk emitters render string repetition exactly
          // (loop/helper); keep canonical form vs plain numeric *.
          if (["bash", "zsh", "awk"].includes(lang)) return undefined;
          canon("repeat", "t1", "sequence repetition lowered to *; target may not repeat sequences");
          return a && b ? { kind: "binary", op: "*", left: a, right: b } : { kind: "null" };
        case "__append":
          canon("append-value", "t1", "append value lowered to concatenation; mutation/aliasing differs");
          return a ? { kind: "binary", op: "+", left: a,
            right: { kind: "array", items: e.args.slice(1) } } : { kind: "null" };
        case "__arrayOf":
          canon("array-size", "t1", "zero-filled allocation lowered to empty array; size/fill dropped");
          return { kind: "array", items: [] };
        case "__chars":
          canon("chars", "t1", "character list lowered to the string itself");
          return a ?? { kind: "null" };
        case "__truncDiv":
          canon("trunc-div", "t1", "truncating integer division lowered to /; negative operands may floor");
          return a && b ? { kind: "binary", op: "/", left: a, right: b } : { kind: "null" };
      }
    }
    if (e.kind === "call" && e.callee.kind === "member") {
      const rename: Record<string, [string, string]> = {
        sortNumeric: ["sort", "numeric sort lowered to sort; ordering/comparator may differ"],
        appendVoid: ["append", "append lowered to append; return value may differ"],
        replaceAll: ["replace", "replace-all lowered to replace; target may replace first occurrence only"],
      };
      const r = rename[e.callee.name];
      if (r && !(e.callee.name === "replaceAll" &&
          ["bash", "zsh", "nushell"].includes(lang))) {
        canon(e.callee.name, "t1", r[1]);
        return { ...e, callee: { ...e.callee, name: r[0] } };
      }
    }
    if (e.kind === "ternary") {
      sawTernary = true;
      return { kind: "binary", op: "||",
        left: { kind: "binary", op: "&&", left: e.cond, right: e.then }, right: e.else };
    }
    if (e.kind === "array" && Array.isArray(e.items) && e.items.some(isSpread)) {
      sawSpread = true;
      const parts: Expr[] = [];
      let run: Expr[] = [];
      for (const i of e.items) {
        if (isSpread(i)) {
          if (run.length) { parts.push({ kind: "array", items: run }); run = []; }
          parts.push(spreadArg(i));
        } else run.push(i);
      }
      if (run.length) parts.push({ kind: "array", items: run });
      return parts.reduce((a, b): Expr => ({ kind: "binary", op: "+", left: a, right: b }));
    }
    if (e.kind === "call" && Array.isArray(e.args) && e.args.some(isSpread)) {
      sawSpread = true;
      return { ...e, args: e.args.map((a) => isSpread(a) ? spreadArg(a) : a) };
    }
    if (e.kind === "map" && Array.isArray(e.entries) && e.entries.some(isSpreadEntry)) {
      // {...m, a: 1} -> m + {a: 1} (reported T1) instead of leaking a
      // literal __spread key into targets whose mapLit does not know it
      sawSpread = true;
      const parts: Expr[] = [];
      let run: { key: Expr; value: Expr }[] = [];
      for (const en of e.entries) {
        if (isSpreadEntry(en)) {
          if (run.length) { parts.push({ kind: "map", entries: run }); run = []; }
          parts.push(en.value);
        } else run.push(en);
      }
      if (run.length) parts.push({ kind: "map", entries: run });
      return parts.reduce((a, b): Expr => ({ kind: "binary", op: "+", left: a, right: b }));
    }
    if (e.kind === "member" && e.optional) {
      sawOptional = true;
      const { optional: _o, ...rest } = e;
      return rest;
    }
    return undefined;
  });
  const noKey = mapStmts(lowered, (st) => {
    if (st.kind === "forEach" && st.keyName) {
      sawKey = true;
      const { keyName: _k, keyKind: _kk, ...rest } = st;
      return rest;
    }
    return st;
  });
  if (sawTernary) losses.t1(`${lang}/ternary`, "nested ternary lowered to (cond && then) || else; falsy then-branch may fall through");
  if (sawSpread) losses.t1(`${lang}/spread`, "spread lowered to concatenation / plain argument");
  if (sawOptional) losses.t1(`${lang}/optional-chain`, "optional chaining lowered to plain member access; null receiver not guarded");
  if (sawKey) losses.t1(`${lang}/foreach-key`, "forEach key/index binding dropped");
  return noKey;
}

/** Recursive statement rewrite over a module (pure). */
export function mapStmts(module: Module, f: (s: Stmt) => Stmt): Module {
  const walk = (ss: Stmt[]): Stmt[] => ss.map((st) => {
    let out: Stmt = st;
    if (st.kind === "if") out = { ...st, then: walk(st.then),
      else: st.else ? walk(st.else) : undefined };
    else if (st.kind === "while" || st.kind === "forRange" || st.kind === "forEach" || st.kind === "forC")
      out = { ...st, body: walk(st.body) };
    else if (st.kind === "try") out = { ...st, body: walk(st.body),
      catchBody: st.catchBody ? walk(st.catchBody) : undefined,
      catches: st.catches?.map((c) => ({ ...c, body: walk(c.body) })),
      finallyBody: st.finallyBody ? walk(st.finallyBody) : undefined };
    // lambda bodies nested in the statement's expressions get the same
    // rewrite (append fix, key dropping, ... apply inside closures too)
    out = mapExprs(out, (e) =>
      e.kind === "lambda" && Array.isArray(e.body)
        ? { ...e, body: walk(e.body) } : undefined);
    return f(out);
  });
  return { ...module, decls: module.decls.map((d) =>
    d.kind === "fn" ? { ...d, body: walk(d.body) }
    : d.kind === "class" ? { ...d, methods: d.methods.map((m) => ({ ...m, body: walk(m.body) })) }
    : d) };
}

const isAppendCall = (e: Expr): e is Extract<Expr, { kind: "call" }> =>
  e.kind === "call" && e.callee.kind === "member" && e.callee.name === "append";
const sameTarget = (a: Expr, b: Expr) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * Canonical append is a statement in most languages but a value in Go.
 * "drop-assign": xs = xs.append(v) -> xs.append(v)  (Python/TS/Java/...)
 * "assign-bare": xs.append(v) -> xs = xs.append(v)  (Go)
 */
export function fixAppendStmts(module: Module, mode: "drop-assign" | "assign-bare"): Module {
  return mapStmts(module, (st) => {
    if (mode === "drop-assign" && st.kind === "assign" && st.op === "=") {
      if (isAppendCall(st.value) && sameTarget(st.target, st.value.callee.object))
        return { kind: "expr", expr: st.value };
      // Go value-append assigned back to itself: xs = append(xs, v)
      // is a plain append statement in statement-append languages.
      const v = st.value;
      if (v.kind === "call" && v.callee.kind === "name" &&
          v.callee.name === "__append" && v.args[0] &&
          sameTarget(st.target, v.args[0]))
        return { kind: "expr", expr: { kind: "call",
          callee: { kind: "member", object: v.args[0], name: "appendVoid" },
          args: v.args.slice(1) } };
    }
    if (mode === "assign-bare" && st.kind === "expr" && isAppendCall(st.expr))
      return { kind: "assign", target: st.expr.callee.object, op: "=", value: st.expr };
    return st;
  });
}

/** Statement-position ++/-- desugar (walrus form, see parse.ts) back to
 *  a plain compound assignment, for targets where an assignment
 *  expression is not a statement (Go/Rust) or cleaner (TS/Java). */
export function incdecAssign(e: Expr): Stmt | undefined {
  if (e.kind === "binary" && ["post++", "post--", "pre++", "pre--"].includes(e.op))
    return { kind: "assign", target: e.left,
      op: e.op.endsWith("++") ? "+=" : "-=", value: { kind: "int", value: 1 } };
  const walrus = (x: Expr): { name: string; op: string } | undefined => {
    if (x.kind !== "binary" || x.op !== ":=" || x.left.kind !== "name") return undefined;
    const r = x.right;
    if (r.kind !== "binary" || (r.op !== "+" && r.op !== "-") ||
        r.left.kind !== "name" || r.left.name !== x.left.name ||
        r.right.kind !== "int" || r.right.value !== 1) return undefined;
    return { name: x.left.name, op: r.op === "+" ? "+=" : "-=" };
  };
  const pre = walrus(e);
  if (pre) return { kind: "assign", target: { kind: "name", name: pre.name },
    op: pre.op, value: { kind: "int", value: 1 } };
  if (e.kind === "binary" && (e.op === "-" || e.op === "+") &&
      e.right.kind === "int" && e.right.value === 1) {
    const post = walrus(e.left);
    if (post && ((post.op === "+=" && e.op === "-") || (post.op === "-=" && e.op === "+")))
      return { kind: "assign", target: { kind: "name", name: post.name },
        op: post.op, value: { kind: "int", value: 1 } };
  }
  return undefined;
}

const isIntLiteral = (e: Expr): boolean =>
  e.kind === "int" || (e.kind === "unary" && e.op === "-" && e.expr.kind === "int");

/** Truncating-division sources (Rust/Go/Java/C#): int-literal / int-
 *  literal is provably integer division (7 / 2 == 3), unlike a bare
 *  "/" which float targets compute as 3.5. Canonical __truncDiv.
 *  Non-literal operands keep "/" (type unknown; semantics T1). */
export function truncIntDivLiterals<T>(node: T): T {
  return mapExprs(node, (e) =>
    e.kind === "binary" && e.op === "/" && isIntLiteral(e.left) && isIntLiteral(e.right)
      ? { kind: "call", callee: { kind: "name", name: "__truncDiv" },
          args: [e.left, e.right] }
      : undefined);
}

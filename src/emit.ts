// Shared emit helpers. Language files supply syntax tables.
import type { Decl, Expr, Module, Stmt, Type } from "./ir";
import { T } from "./ir";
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
}): string {
  const self = (x: Expr): string => exprStr(x, o);
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "bool": return e.value ? o.trueLit : o.falseLit;
    case "string": return JSON.stringify(e.value);
    case "null": return o.nullLit;
    case "name": return e.name;
    case "interp": return o.interp(e.parts, self);
    case "array": return `[${e.items.map(self).join(", ")}]`;
    case "map": return o.mapLit(e.entries, self);
    case "binary": {
      const custom = o.binary?.(e, self);
      if (custom !== undefined) return custom;
      if (e.op === "+=" || e.op === "-=") return `${self(e.left)} ${e.op} ${self(e.right)}`;
      const op = o.op?.[e.op] ?? e.op;
      return `(${self(e.left)} ${op} ${self(e.right)})`;
    }
    case "unary": return `${o.op?.[e.op] ?? e.op}${self(e.expr)}`;
    case "call": {
      let callee = e.callee;
      // rename dotted/plain calls via table (print, len, console.log...)
      const flat = flattenName(callee);
      if (flat && o.calls?.[flat]) return `${o.calls[flat]}(${e.args.map(self).join(", ")})`;
      if (callee.kind === "member" && o.methods?.[callee.name])
        return `${self(callee.object)}.${o.methods[callee.name]}(${e.args.map(self).join(", ")})`;
      return `${self(callee)}(${e.args.map(self).join(", ")})`;
    }
    case "new": {
      if (o.newExpr) return o.newExpr(e, self);
      const targs = e.typeArgs?.length
        ? `<${e.typeArgs.map((t) => o.typeStr?.(t) ?? (t.kind === "named" ? t.name : t.kind)).join(", ")}>` : "";
      return `new ${self(e.callee)}${targs}(${e.args.map(self).join(", ")})`;
    }
    case "member": return `${self(e.object)}.${e.name}`;
    case "index": return `${self(e.object)}[${self(e.index)}]`;
    case "lambda": return o.lambda(e, self);
    case "await": return `await ${self(e.expr)}`;
    case "native": return `/* slop T2 native ${e.lang}: ${e.source} */`;
  }
}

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
};

export function stmtStr(s: Stmt, o: StmtOpts): string {
  const body = (ss: Stmt[]) => ss.map((x) => stmtStr(x, o)).join("\n");
  switch (s.kind) {
    case "let": return o.letDecl(s);
    case "assign": return `${o.expr(s.target)} ${s.op} ${o.expr(s.value)}${o.semi}`;
    case "return": return `${o.returnKw ?? "return"}${s.value ? " " + o.expr(s.value) : ""}${o.semi}`;
    case "expr": return `${o.expr(s.expr)}${o.semi}`;
    case "if": return o.ifStmt(o.expr(s.cond), body(s.then), s.else ? body(s.else) : undefined);
    case "while": return o.whileStmt(o.expr(s.cond), body(s.body));
    case "forRange": return o.forRange(s, body(s.body));
    case "forEach": return o.forEach(s, body(s.body));
    case "forC": {
      if (o.forC) return o.forC(s, body(s.body), o);
      const init = s.init ? stmtStr(s.init, o).replace(/;$/, "") : "";
      const step = s.step ? stmtStr(s.step, o).replace(/;$/, "") : "";
      return `for (${init}; ${s.cond ? o.expr(s.cond) : ""}; ${step}) {\n${indent(body(s.body))}\n}`;
    }
    case "try": {
      const b = body(s.body);
      const c = s.catchBody ? body(s.catchBody) : undefined;
      const f = s.finallyBody ? body(s.finallyBody) : undefined;
      if (o.tryStmt) return o.tryStmt(s, b, c, f);
      return `try {\n${indent(b)}\n}` +
        (c !== undefined ? ` catch (${s.catchName ?? "e"}) {\n${indent(c)}\n}` : "") +
        (f !== undefined ? ` finally {\n${indent(f)}\n}` : "");
    }
    case "throw":
      return o.throwStmt ? o.throwStmt(s, s.value ? o.expr(s.value) : "")
        : `throw ${s.value ? o.expr(s.value) : "new Error(\"error\")"}${o.semi}`;
    case "break": return `break${o.semi}`;
    case "continue": return `continue${o.semi}`;
    case "comment": return o.comment(s.text);
    case "native": return o.comment(`slop T2 native ${s.lang}: ${s.source}`);
  }
}
export const stmtsStr = (ss: Stmt[], o: StmtOpts) => ss.map((s) => stmtStr(s, o)).join("\n");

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
  includes: "contains", Contains: "contains",
  push: "append", add: "append", Add: "append",
  starts_with: "startsWith", StartsWith: "startsWith",
  ends_with: "endsWith", EndsWith: "endsWith",
  toString: "toString", to_string: "toString",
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
  if (!/"kind":"(class|try|throw|new|await)"/.test(raw) && !raw.includes('"typeParams"'))
    return module;
  const typeParams = new Set<string>();
  for (const d of module.decls) {
    if ((d.kind === "fn" || d.kind === "class") && d.typeParams)
      for (const t of d.typeParams) typeParams.add(t);
    if (d.kind === "class") for (const m of d.methods)
      for (const t of m.typeParams ?? []) typeParams.add(t);
  }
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
  let sawGenerics = false, sawNew = false, sawAsync = false;
  const lowerExprs = <X,>(node: X): X => mapExprs(node, (e) => {
    if (e.kind === "new") {
      sawNew = true;
      const callee = e.callee.kind === "name"
        ? { kind: "name" as const, name: `${e.callee.name}_new` } : e.callee;
      return { kind: "call", callee, args: e.args };
    }
    if (e.kind === "await") { sawAsync = true; return e.expr; }
    if (e.kind === "call" && e.typeArgs?.length) {
      sawGenerics = true;
      const { typeArgs: _drop, ...rest } = e;
      return rest;
    }
    return undefined;
  });
  const lowerStmts = (stmts: Stmt[]): Stmt[] => stmts.flatMap((st): Stmt[] => {
    switch (st.kind) {
      case "try": {
        losses.t2(`${lang}/try`, "try/catch not modelled by this preset; body+finally emitted, catch dropped");
        return [...lowerStmts(st.body), ...lowerStmts(st.finallyBody ?? [])];
      }
      case "throw":
        losses.t2(`${lang}/throw`, "throw not modelled by this preset; value printed");
        return st.value ? [{ kind: "expr", expr: { kind: "call",
          callee: { kind: "name", name: "print" }, args: [st.value] } }] : [];
      case "if": return [{ ...st, then: lowerStmts(st.then),
        else: st.else ? lowerStmts(st.else) : undefined }];
      case "while": case "forRange": case "forEach":
        return [{ ...st, body: lowerStmts(st.body) }];
      case "forC": return [{ ...st, body: lowerStmts(st.body),
        init: st.init ? lowerStmts([st.init])[0] : undefined,
        step: st.step ? lowerStmts([st.step])[0] : undefined }];
      default: return [st];
    }
  });
  const decls: Decl[] = [];
  for (const d0 of module.decls) {
    const d = lowerExprs(eraseType(d0) as Decl);
    if (d.kind === "class") {
      losses.t1(`${lang}/class`, `class ${d.name} lowered to struct + ${d.name}_* functions`);
      decls.push({ kind: "struct", name: d.name, fields: d.fields, exported: d.exported });
      for (const m of d.methods) {
        if (m.typeParams?.length) sawGenerics = true;
        const isCtor = !!m.isConstructor;
        const body = lowerStmts(m.body);
        decls.push({ kind: "fn",
          name: isCtor ? `${d.name}_new` : `${d.name}_${m.name}`,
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
      const { typeParams: _tp, ...rest } = d; // keep async: emitters T2 it themselves
      decls.push({ ...rest, body: lowerStmts(d.body),
        params: d.params.map(({ optional: _o, variadic: _v, ...p }) => p) });
    } else if (d.kind === "import") {
      const { namespace: _n, aliases: _a, ...rest } = d;
      decls.push(rest);
    } else decls.push(d);
  }
  if (sawGenerics) losses.t1(`${lang}/generics`, "generic type parameters erased");
  if (sawNew) losses.t1(`${lang}/new`, "new X(...) lowered to X_new(...)");
  if (sawAsync) losses.t1(`${lang}/async`, "async/await lowered to synchronous call");
  return { decls };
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
      finallyBody: st.finallyBody ? walk(st.finallyBody) : undefined };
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
    if (mode === "drop-assign" && st.kind === "assign" && st.op === "=" &&
        isAppendCall(st.value) && sameTarget(st.target, st.value.callee.object))
      return { kind: "expr", expr: st.value };
    if (mode === "assign-bare" && st.kind === "expr" && isAppendCall(st.expr))
      return { kind: "assign", target: st.expr.callee.object, op: "=", value: st.expr };
    return st;
  });
}

import type { Decl, Expr, Method, Module, Param, Stmt, Type } from "../ir";
import { T } from "../ir";
import { Losses } from "../loss";
import { lex, Parser } from "../parse";
import { definePreset } from "../preset";
import { canonicalizeMethods, fixAppendStmts, exprStr, indent, mapExprs, stmtStr, stmtsStr, type StmtOpts } from "../emit";

export function parsePyType(p: Parser, losses: Losses): Type {
  const name = p.next().value;
  let t: Type;
  switch (name) {
    case "int": t = T.int; break;
    case "float": t = T.float; break;
    case "bool": t = T.bool; break;
    case "str": t = T.string; break;
    case "None": t = T.void; break;
    case "Any": t = T.any; losses.t1("python/Any", "Any has no exact equivalent in typed targets"); break;
    case "list": case "List":
      if (p.match("[")) { t = T.array(parsePyType(p, losses)); p.expect("]"); } else t = T.array(T.any);
      break;
    case "dict": case "Dict":
      if (p.match("[")) { const k = parsePyType(p, losses); p.expect(","); const v = parsePyType(p, losses); p.expect("]"); t = T.map(k, v); }
      else t = T.map(T.string, T.any);
      break;
    case "Optional":
      p.expect("["); t = T.option(parsePyType(p, losses)); p.expect("]"); break;
    default:
      if (p.match("[")) { const args = [parsePyType(p, losses)]; while (p.match(",")) args.push(parsePyType(p, losses)); p.expect("]"); t = T.named(name, args); }
      else t = T.named(name);
  }
  if (p.match("|")) { const o = p.next().value; t = o === "None" ? T.option(t) : T.any; }
  return t;
}

export function pyType(t?: Type): string {
  if (!t) return "Any";
  switch (t.kind) {
    case "int": return "int"; case "float": return "float"; case "bool": return "bool";
    case "string": return "str"; case "void": return "None"; case "any": return "Any";
    case "array": return `list[${pyType(t.of)}]`;
    case "map": return `dict[${pyType(t.key)}, ${pyType(t.value)}]`;
    case "option": return `Optional[${pyType(t.of)}]`;
    case "named": return t.args?.length ? `${t.name}[${t.args.map(pyType).join(", ")}]` : t.name;
    case "fn": return "Callable";
  }
}

const expr = (e: Expr): string => {
  if (e.kind === "name" && e.name === "this") return "self";
  if (e.kind === "member" && e.name === "length") return `len(${expr(e.object)})`;
  if (e.kind === "call" && e.callee.kind === "member" && e.callee.name === "contains" && e.args[0])
    return `(${expr(e.args[0])} in ${expr(e.callee.object)})`;
  if (e.kind === "call" && e.callee.kind === "member" && e.callee.name === "join" && e.args[0])
    return `${expr(e.args[0])}.join(${expr(e.callee.object)})`;
  return exprStr(e, {
  op: { "&&": "and", "||": "or", "!": "not ", "**": "**" },
  calls: {},
  nullLit: "None", trueLit: "True", falseLit: "False",
  interp: (parts, self) => 'f"' + parts.map((p) => typeof p === "string" ? p.replace(/"/g, '\\"') : "{" + self(p) + "}").join("") + '"',
  mapLit: (es, self) => es.length ? `{${es.map(({ key, value }) => `${self(key)}: ${self(value)}`).join(", ")}}` : "{}",
  lambda: (e, self) => `lambda ${e.params.map((p) => p.name).join(", ")}: ${Array.isArray(e.body) ? "None" : self(e.body)}`,
  methods: { trim: "strip" },
  newExpr: (e, self) => `${self(e.callee)}(${e.args.map(self).join(", ")})`,
  });
};

const stmtOpts: StmtOpts = {
  expr, type: pyType, semi: "",
  letDecl: (s) => `${s.name}${s.type ? `: ${pyType(s.type)}` : ""}${s.init ? ` = ${expr(s.init)}` : ""}`,
  ifStmt: (c, t, e) => `if ${c}:\n${indent(t || "pass")}${e ? `\nelse:\n${indent(e)}` : ""}`,
  whileStmt: (c, b) => `while ${c}:\n${indent(b || "pass")}`,
  forRange: (s, b) => `for ${s.name} in range(${expr(s.from)}, ${expr(s.to)}${s.inclusive ? " + 1" : ""}):\n${indent(b || "pass")}`,
  forEach: (s, b) => `for ${s.name} in ${expr(s.iter)}:\n${indent(b || "pass")}`,
  comment: (t) => `# ${t}`,
  tryStmt: (s, b, c, f) => `try:\n${indent(b || "pass")}` +
    (c !== undefined ? `\nexcept${s.catchType ? ` ${s.catchType}` : " Exception"}${s.catchName ? ` as ${s.catchName}` : ""}:\n${indent(c || "pass")}` : "") +
    (f !== undefined ? `\nfinally:\n${indent(f || "pass")}` : ""),
  throwStmt: (s, v) => `raise ${v || "Exception(\"error\")"}` ,
  forC: (s, b, o) => {
    // init; while cond: body; step  (semantics kept, idiom T1 at lift)
    const init = s.init ? stmtStr(s.init, o) + "\n" : "";
    const step = s.step ? "\n" + indent(stmtStr(s.step, o)) : "";
    return `${init}while ${s.cond ? expr(s.cond) : "True"}:\n${indent(b || "pass")}${step}`;
  },
};

function suite(p: Parser, losses: Losses): Stmt[] {
  p.expect(":");
  if (p.peek().kind === "newline") {
    p.next();
    if (p.peek().kind !== "indent") throw new Error(`python: expected indent line ${p.peek().span.line}`);
    p.next();
    const body: Stmt[] = [];
    while (p.peek().kind !== "dedent" && !p.eof()) { const s = parseStmt(p, losses); if (s) body.push(s); }
    p.next(); // dedent
    return body;
  }
  const s = parseStmt(p, losses);
  return s ? [s] : [];
}

export function parseStmt(p: Parser, losses: Losses): Stmt | null {
  p.skipNewlines();
  const t = p.peek();
  if (t.kind === "comment") { p.next(); p.skipNewlines(); return { kind: "comment", text: t.value }; }
  if (t.value === "return") {
    p.next();
    const v = p.peek().kind === "newline" || p.peek().kind === "dedent" ? undefined : p.parseExpr();
    p.skipNewlines(); return { kind: "return", value: v };
  }
  if (t.value === "if" || t.value === "elif") {
    p.next(); const cond = p.parseExpr();
    const then = suite(p, losses);
    p.skipNewlines();
    let els: Stmt[] | undefined;
    if (p.is("elif")) { els = [parseStmt(p, losses)!]; }
    else if (p.match("else")) els = suite(p, losses);
    return { kind: "if", cond, then, else: els };
  }
  if (t.value === "while") { p.next(); const cond = p.parseExpr(); return { kind: "while", cond, body: suite(p, losses) }; }
  if (t.value === "for") {
    p.next(); const name = p.ident(); p.expect("in");
    // range(a, b) -> forRange
    if (p.is("range") && p.peek(1).value === "(") {
      p.next(); p.expect("(");
      const a = p.parseExpr();
      let from: Expr = { kind: "int", value: 0 }, to = a;
      if (p.match(",")) { from = a; to = p.parseExpr(); if (p.match(",")) { p.parseExpr(); losses.t1("python/range-step", "range step dropped in IR forRange"); } }
      p.expect(")");
      return { kind: "forRange", name, from, to, body: suite(p, losses) };
    }
    const iter = p.parseExpr();
    return { kind: "forEach", name, iter, body: suite(p, losses) };
  }
  if (t.value === "raise") {
    p.next();
    const v = p.peek().kind === "newline" || p.peek().kind === "dedent" ? undefined : p.parseExpr();
    p.skipNewlines();
    return { kind: "throw", value: v };
  }
  if (t.value === "try") {
    p.next();
    const body = suite(p, losses);
    p.skipNewlines();
    let catchName: string | undefined, catchType: string | undefined;
    let catchBody: Stmt[] | undefined, finallyBody: Stmt[] | undefined;
    while (p.is("except")) {
      p.next();
      if (!p.is(":")) {
        const ct = p.parseExpr();
        catchType = ct.kind === "name" ? ct.name : undefined;
        if (p.match("as")) catchName = p.ident();
      }
      const b = suite(p, losses);
      if (catchBody) { // extra except clauses: keep first, report rest
        losses.t1("python/except", "additional except clause merged into first catch");
        catchBody.push(...b);
      } else catchBody = b;
      p.skipNewlines();
    }
    if (p.match("else")) { losses.t1("python/try-else", "try/else lowered into try body"); body.push(...suite(p, losses)); p.skipNewlines(); }
    if (p.match("finally")) finallyBody = suite(p, losses);
    return { kind: "try", body, catchName, catchType, catchBody, finallyBody };
  }
  if (t.value === "break" || t.value === "continue" || t.value === "pass") {
    p.next(); p.skipNewlines();
    return t.value === "pass" ? null : { kind: t.value as "break" };
  }
  const e = p.parseExpr();
  if (p.is(":") && e.kind === "name") { // annotated assign
    p.next(); const type = parsePyType(p, losses);
    const init = p.match("=") ? p.parseExpr() : undefined;
    p.skipNewlines();
    return { kind: "let", name: e.name, type, mutable: true, init };
  }
  if (["=", "+=", "-=", "*=", "/="].includes(p.peek().value)) {
    const op = p.next().value; const value = p.parseExpr(); p.skipNewlines();
    if (op === "=" && e.kind === "name") return { kind: "let", name: e.name, mutable: true, init: value };
    return { kind: "assign", target: e, op, value };
  }
  p.skipNewlines();
  return { kind: "expr", expr: e };
}

/** Rename bare `self`/`cls` to canonical `this` in a method body. */
function selfToThis<T>(node: T): T {
  if (Array.isArray(node)) return node.map(selfToThis) as T;
  if (node && typeof node === "object") {
    const o = { ...(node as Record<string, unknown>) };
    if (o.kind === "name" && (o.name === "self" || o.name === "cls")) o.name = "this";
    for (const k of Object.keys(o)) o[k] = selfToThis(o[k]);
    return o as T;
  }
  return node;
}

/** [T, U] type-parameter list (PEP 695), or undefined. */
function parsePyTypeParams(p: Parser): string[] | undefined {
  if (!p.is("[")) return undefined;
  p.next();
  const out: string[] = [];
  if (!p.is("]")) do { out.push(p.ident()); if (p.match(":")) p.ident(); } while (p.match(","));
  p.expect("]");
  return out;
}

function parsePyParams(p: Parser, losses: Losses): Param[] {
  p.expect("(");
  const params: Param[] = [];
  while (!p.is(")") && !p.eof()) {
    if (p.is("/") || (p.is("*") && p.peek(1).value === ",")) { p.next(); p.match(","); continue; }
    const variadic = p.match("*") || p.match("**");
    if (p.is("self") || p.is("cls")) { p.next(); p.match(","); continue; }
    const pname = p.ident();
    const type = p.match(":") ? parsePyType(p, losses) : undefined;
    const def = p.match("=") ? p.parseExpr() : undefined;
    params.push({ name: pname, type, default: def, variadic });
    if (!p.match(",")) break;
  }
  p.expect(")");
  return params;
}

/** class Name(Base)[T]: fields + def methods (self dropped, this canonical). */
function parsePyClass(p: Parser, losses: Losses): Decl {
  p.expect("class");
  const name = p.ident();
  const typeParams = parsePyTypeParams(p);
  let ext: string | undefined;
  if (p.match("(")) {
    const bases: string[] = [];
    if (!p.is(")")) do {
      const b = p.parseExpr();
      if (b.kind === "name") bases.push(b.name);
      if (p.match("=")) p.parseExpr(); // metaclass=...
    } while (p.match(","));
    p.expect(")");
    ext = bases.find((b) => b !== "object" && b !== "Generic");
    if (bases.length > 1) losses.t1("python/multiple-inheritance", `class ${name}: extra bases dropped`);
  }
  p.expect(":");
  const fields: { name: string; type?: Type; init?: Expr }[] = [];
  const methods: Method[] = [];
  const addField = (fname: string, type?: Type, init?: Expr) => {
    if (!fields.some((f) => f.name === fname)) fields.push({ name: fname, type, init });
  };
  if (p.peek().kind === "newline") {
    p.next();
    if (p.peek().kind !== "indent") throw new Error(`python: expected indent line ${p.peek().span.line}`);
    p.next();
    while (p.peek().kind !== "dedent" && !p.eof()) {
      p.skipNewlines();
      if (p.peek().kind === "dedent" || p.eof()) break;
      let isStatic = false;
      while (p.is("@")) { // decorator
        p.next();
        const dec = p.ident();
        while (p.match(".")) p.ident();
        if (p.is("(")) { let d = 0; do { const v = p.next().value; if (v === "(") d++; else if (v === ")") d--; } while (d > 0 && !p.eof()); }
        if (dec === "staticmethod" || dec === "classmethod") isStatic = true;
        else if (dec !== "property") losses.t1("python/decorator", `@${dec} dropped`);
        p.skipNewlines();
      }
      if (p.is("def") || (p.is("async") && p.peek(1).value === "def")) {
        const isAsync = p.match("async"); p.expect("def");
        const mname = p.ident();
        const mTypeParams = parsePyTypeParams(p);
        const params = parsePyParams(p, losses);
        const ret = p.match("->") ? parsePyType(p, losses) : undefined;
        const body = selfToThis(suite(p, losses));
        methods.push({ name: mname === "__init__" ? "constructor" : mname, params, ret,
          body, async: isAsync, static: isStatic, isConstructor: mname === "__init__",
          typeParams: mTypeParams });
      } else if (p.is("pass")) { p.next(); p.skipNewlines(); }
      else {
        const stmt = parseStmt(p, losses);
        if (stmt?.kind === "let") addField(stmt.name, stmt.type, stmt.init);
        else if (stmt) losses.t1("python/class-body", "class-body statement dropped");
      }
    }
    p.next(); // dedent
  } else {
    const stmt = parseStmt(p, losses);
    if (stmt?.kind === "let") addField(stmt.name, stmt.type, stmt.init);
  }
  // fields assigned via this.x in constructor/methods are fields too
  const scan = (n: unknown): void => {
    if (Array.isArray(n)) return n.forEach(scan);
    if (!n || typeof n !== "object") return;
    const o = n as Record<string, unknown>;
    if (o.kind === "assign") {
      const t = o.target as Expr;
      if (t.kind === "member" && t.object.kind === "name" && t.object.name === "this")
        addField(t.name);
    }
    Object.values(o).forEach(scan);
  };
  scan(methods);
  if (!methods.length && !ext)
    return { kind: "struct", name, fields: fields.map((f) => ({ name: f.name, type: f.type })), exported: true };
  return { kind: "class", name, fields, methods, extends: ext, typeParams, exported: true };
}

export const python = definePreset({
  schema: "slop.preset/1", id: "lang/python", name: "Python", extensions: ["py"],
  semantics: { intOverflow: "bigint", division: "floor", truthiness: "python", null: "none", string: "utf8", async: "coroutine", memory: "gc" },
  lift(source) {
    const losses = new Losses();
    for (const m of source.matchAll(/\b(eval|exec)\s*\(/g))
      losses.t2(`python/${m[1]}`, "dynamic evaluation is native-only");
    const p = new Parser(lex(source, { python: true }), "python");
    p.keywords = { True: { kind: "bool", value: true }, False: { kind: "bool", value: false }, None: { kind: "null" } };
    p.opMap = { and: "&&", or: "||", "==": "==" };
    p.primaryHook = (pp) => {
      if (pp.is("lambda")) {
        pp.next(); const params: Param[] = [];
        if (!pp.is(":")) do { params.push({ name: pp.ident() }); } while (pp.match(","));
        pp.expect(":");
        return { kind: "lambda", params, body: pp.parseExpr() };
      }
      return null;
    };
    const decls: Decl[] = [];
    while (!p.eof()) {
      p.skipNewlines();
      if (p.eof()) break;
      const t = p.peek();
      if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
      if (p.is("import")) {
        p.next();
        do {
          let source = p.ident();
          while (p.match(".")) source += "." + p.ident();
          let alias: string | undefined;
          if (p.match("as")) alias = p.ident();
          decls.push({ kind: "import", source, alias });
        } while (p.match(","));
        p.skipNewlines();
      } else if (p.is("from")) {
        p.next();
        let source = "";
        while (p.is(".")) { source += "."; p.next(); }
        if (p.peek().kind === "ident") {
          source += p.ident();
          while (p.match(".")) source += "." + p.ident();
        }
        p.expect("import");
        const names: string[] = [];
        const aliases: Record<string, string> = {};
        const paren = p.match("(");
        do {
          if (p.match("*")) { names.push("*"); continue; }
          const n = p.ident(); names.push(n);
          if (p.match("as")) aliases[n] = p.ident();
        } while (p.match(",") && !p.is(")"));
        if (paren) p.expect(")");
        p.skipNewlines();
        decls.push({ kind: "import", source, names,
          aliases: Object.keys(aliases).length ? aliases : undefined });
      } else if (p.is("def") || (p.is("async") && p.peek(1).value === "def")) {
        const isAsync = p.match("async"); p.expect("def");
        const name = p.ident();
        const typeParams = parsePyTypeParams(p);
        const params = parsePyParams(p, losses);
        const ret = p.match("->") ? parsePyType(p, losses) : undefined;
        decls.push({ kind: "fn", name, params, ret, body: suite(p, losses), async: isAsync, exported: true, typeParams });
      } else if (p.is("class")) {
        decls.push(parsePyClass(p, losses));
      } else if (p.peek().kind === "ident" && p.peek(1).value === "=" && /^[A-Z_]+$/.test(p.peek().value)) {
        const name = p.ident(); p.expect("="); const value = p.parseExpr(); p.skipNewlines();
        decls.push({ kind: "const", name, value, exported: true });
      } else {
        const s = parseStmt(p, losses);
        if (s) {
          const prev = decls[decls.length - 1];
          if (prev?.kind === "fn" && prev.name === "_main") prev.body.push(s);
          else decls.push({ kind: "fn", name: "_main", params: [], body: [s] });
        }
      }
    }
    const joined = mapExprs({ decls }, (e) =>
      e.kind === "call" && e.callee.kind === "member" && e.callee.name === "join" &&
      (e.callee.object.kind === "string" || e.callee.object.kind === "interp") && e.args[0]
        ? { kind: "call", callee: { kind: "member", object: e.args[0], name: "join" }, args: [e.callee.object] }
        : undefined);
    return { module: canonicalizeMethods(joined), losses };
  },
  emit(module0) {
    const losses = new Losses();
    const module = mapExprs(fixAppendStmts(module0, "drop-assign"), (e) => {
      if (e.kind === "name" && e.name === "this") return { kind: "name", name: "self" };
      if (e.kind === "member" && e.name === "length")
        return { kind: "call", callee: { kind: "name", name: "len" }, args: [e.object] };
      if (e.kind === "call" && e.callee.kind === "member" && e.callee.name === "contains" && e.args[0])
        return { kind: "binary", op: "in", left: e.args[0], right: e.callee.object };
      if (e.kind === "call" && e.callee.kind === "member" && e.callee.name === "join" && e.args[0])
        return { kind: "call", callee: { kind: "member", object: e.args[0], name: "join" }, args: [e.callee.object] };
      return undefined;
    });
    const out: string[] = [];
    // A discarded top-level call to an async fn is a coroutine that is
    // never awaited (JS main(); -> Python main() prints nothing): run it
    // with asyncio.run, which is the JS fire-and-forget equivalent here.
    const asyncFns = new Set(module.decls
      .filter((d) => d.kind === "fn" && d.async)
      .map((d) => (d as Extract<Decl, { kind: "fn" }>).name));
    let needsAsyncio = false;
    const runTopLevel = (body: Stmt[]): Stmt[] => body.map((s) => {
      if (s.kind === "expr" && s.expr.kind === "call" &&
          s.expr.callee.kind === "name" && asyncFns.has(s.expr.callee.name)) {
        needsAsyncio = true;
        return { kind: "expr", expr: { kind: "call",
          callee: { kind: "member", object: { kind: "name", name: "asyncio" }, name: "run" },
          args: [s.expr] } };
      }
      return s;
    });
    const needsAny = JSON.stringify(module).includes('"any"');
    if (needsAny) out.push("from typing import Any, Optional");
    for (const d of module.decls) {
      switch (d.kind) {
        case "import":
          out.push(d.names?.length
            ? `from ${d.source.replace(/^\.\//, ".").replace(/\//g, ".")} import ${d.names.map((n) => d.aliases?.[n] ? `${n} as ${d.aliases[n]}` : n).join(", ")}`
            : `import ${d.source.replace(/^\.\//, "").replace(/\//g, ".")}${d.alias && d.alias !== d.source ? ` as ${d.alias}` : ""}`);
          break;
        case "fn": {
          if (d.name === "_main") { out.push(stmtsStr(runTopLevel(d.body), stmtOpts)); break; }
          const params = d.params.map((pp) => `${pp.variadic ? "*" : ""}${pp.name}${pp.type ? `: ${pyType(pp.type)}` : ""}${pp.default ? ` = ${expr(pp.default)}` : ""}`).join(", ");
          const tp = d.typeParams?.length ? `[${d.typeParams.join(", ")}]` : "";
          out.push(`${d.async ? "async " : ""}def ${d.name}${tp}(${params})${d.ret ? ` -> ${pyType(d.ret)}` : ""}:\n${indent(stmtsStr(d.body, stmtOpts) || "pass")}`);
          break;
        }
        case "class": {
          const members: string[] = [
            ...d.fields.map((f) => `${f.name}${f.type ? `: ${pyType(f.type)}` : ""}${f.init ? ` = ${expr(f.init)}` : ""}`),
            ...d.methods.map((m) => {
              const params = [m.static ? "" : "self",
                ...m.params.map((pp) => `${pp.variadic ? "*" : ""}${pp.name}${pp.type ? `: ${pyType(pp.type)}` : ""}${pp.default ? ` = ${expr(pp.default)}` : ""}`)]
                .filter(Boolean).join(", ");
              const tp = m.typeParams?.length ? `[${m.typeParams.join(", ")}]` : "";
              const name = m.isConstructor ? "__init__" : m.name;
              const deco = m.static ? "@staticmethod\n" : "";
              return `${deco}${m.async ? "async " : ""}def ${name}${tp}(${params})${m.ret && !m.isConstructor ? ` -> ${pyType(m.ret)}` : ""}:\n${indent(stmtsStr(m.body, stmtOpts) || "pass")}`;
            }),
          ];
          const bases = [d.extends, d.typeParams?.length ? `Generic[${d.typeParams.join(", ")}]` : ""].filter(Boolean);
          out.push(`class ${d.name}${bases.length ? `(${bases.join(", ")})` : ""}:\n${indent(members.join("\n\n") || "pass")}`);
          break;
        }
        case "struct":
          out.push(`class ${d.name}:\n${d.fields.length ? d.fields.map((f) => `    ${f.name}: ${pyType(f.type)}`).join("\n") : "    pass"}`);
          break;
        case "enum":
          out.push(`class ${d.name}:\n${d.variants.map((v, i) => `    ${v} = ${i}`).join("\n")}`);
          break;
        case "const": out.push(`${d.name}${d.type ? `: ${pyType(d.type)}` : ""} = ${expr(d.value)}`); break;
        case "alias": out.push(`${d.name} = ${pyType(d.type)}`); break;
        case "comment": out.push(`# ${d.text}`); break;
        case "native": losses.t2(`native/${d.lang}`, "native block cannot emit as Python"); out.push(`# slop T2 native ${d.lang}: ${d.source}`); break;
      }
    }
    if (needsAsyncio && !module.decls.some((d) => d.kind === "import" && d.source === "asyncio"))
      out.unshift("import asyncio");
    return { code: out.join("\n\n") + "\n", losses };
  },
});

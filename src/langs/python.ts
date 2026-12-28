import type { Decl, Expr, Module, Param, Stmt, Type } from "../ir";
import { T } from "../ir";
import { Losses } from "../loss";
import { lex, Parser } from "../parse";
import { definePreset } from "../preset";
import { exprStr, indent, stmtStr, stmtsStr, type StmtOpts } from "../emit";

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

const expr = (e: Expr): string => exprStr(e, {
  op: { "&&": "and", "||": "or", "!": "not ", "**": "**" },
  calls: {},
  nullLit: "None", trueLit: "True", falseLit: "False",
  interp: (parts, self) => 'f"' + parts.map((p) => typeof p === "string" ? p.replace(/"/g, '\\"') : "{" + self(p) + "}").join("") + '"',
  mapLit: (es, self) => es.length ? `{${es.map(({ key, value }) => `${self(key)}: ${self(value)}`).join(", ")}}` : "{}",
  lambda: (e, self) => `lambda ${e.params.map((p) => p.name).join(", ")}: ${Array.isArray(e.body) ? "None" : self(e.body)}`,
});

const stmtOpts: StmtOpts = {
  expr, type: pyType, semi: "",
  letDecl: (s) => `${s.name}${s.type ? `: ${pyType(s.type)}` : ""}${s.init ? ` = ${expr(s.init)}` : ""}`,
  ifStmt: (c, t, e) => `if ${c}:\n${indent(t || "pass")}${e ? `\nelse:\n${indent(e)}` : ""}`,
  whileStmt: (c, b) => `while ${c}:\n${indent(b || "pass")}`,
  forRange: (s, b) => `for ${s.name} in range(${expr(s.from)}, ${expr(s.to)}${s.inclusive ? " + 1" : ""}):\n${indent(b || "pass")}`,
  forEach: (s, b) => `for ${s.name} in ${expr(s.iter)}:\n${indent(b || "pass")}`,
  comment: (t) => `# ${t}`,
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
        p.next(); const source = p.ident();
        let alias: string | undefined;
        if (p.match("as")) alias = p.ident();
        p.skipNewlines();
        decls.push({ kind: "import", source, alias });
      } else if (p.is("from")) {
        p.next(); let source = p.ident();
        while (p.match(".")) source += "." + p.ident();
        p.expect("import");
        const names: string[] = [];
        const paren = p.match("(");
        do { names.push(p.ident()); if (p.match("as")) p.ident(); } while (p.match(","));
        if (paren) p.expect(")");
        p.skipNewlines();
        decls.push({ kind: "import", source, names });
      } else if (p.is("def") || (p.is("async") && p.peek(1).value === "def")) {
        const isAsync = p.match("async"); p.expect("def");
        const name = p.ident();
        p.expect("(");
        const params: Param[] = [];
        if (!p.is(")")) do {
          if (p.is("self")) { p.next(); if (!p.match(",")) break; continue; }
          const pname = p.ident();
          const type = p.match(":") ? parsePyType(p, losses) : undefined;
          const def = p.match("=") ? p.parseExpr() : undefined;
          params.push({ name: pname, type, default: def });
        } while (p.match(","));
        p.expect(")");
        const ret = p.match("->") ? parsePyType(p, losses) : undefined;
        decls.push({ kind: "fn", name, params, ret, body: suite(p, losses), async: isAsync, exported: true });
      } else if (p.is("class")) {
        p.next(); const name = p.ident();
        if (p.match("(")) { while (!p.is(")") && !p.eof()) p.next(); p.expect(")"); }
        const body = suite(p, losses);
        const fields = body.filter((s) => s.kind === "let").map((s) => ({ name: (s as { name: string }).name, type: (s as { type?: Type }).type }));
        if (!fields.length) losses.t1("python/class", `class ${name} lowered to struct; methods dropped from IR struct`);
        decls.push({ kind: "struct", name, fields, exported: true });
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
    return { module: { decls }, losses };
  },
  emit(module) {
    const losses = new Losses();
    const out: string[] = [];
    const needsAny = JSON.stringify(module).includes('"any"');
    if (needsAny) out.push("from typing import Any, Optional");
    for (const d of module.decls) {
      switch (d.kind) {
        case "import":
          out.push(d.names?.length ? `from ${d.source} import ${d.names.join(", ")}` : `import ${d.source}${d.alias ? ` as ${d.alias}` : ""}`);
          break;
        case "fn": {
          if (d.name === "_main") { out.push(stmtsStr(d.body, stmtOpts)); break; }
          const params = d.params.map((pp) => `${pp.name}${pp.type ? `: ${pyType(pp.type)}` : ""}${pp.default ? ` = ${expr(pp.default)}` : ""}`).join(", ");
          out.push(`${d.async ? "async " : ""}def ${d.name}(${params})${d.ret ? ` -> ${pyType(d.ret)}` : ""}:\n${indent(stmtsStr(d.body, stmtOpts) || "pass")}`);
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
    return { code: out.join("\n\n") + "\n", losses };
  },
});

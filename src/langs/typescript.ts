import type { Decl, Expr, Module, Param, Stmt, Type } from "../ir";
import { T } from "../ir";
import { Losses } from "../loss";
import { lex, Parser } from "../parse";
import { definePreset } from "../preset";
import { exprStr, indent, renameCalls, stmtsStr, type StmtOpts } from "../emit";

export function parseTsType(p: Parser, losses: Losses): Type {
  let t: Type;
  const name = p.next().value;
  switch (name) {
    case "number": t = T.float; break;
    case "string": t = T.string; break;
    case "boolean": t = T.bool; break;
    case "void": t = T.void; break;
    case "any": case "unknown": t = T.any; losses.t1("typescript/any", `${name} has no exact equivalent in typed targets`); break;
    case "Array": p.expect("<"); t = T.array(parseTsType(p, losses)); p.expect(">"); break;
    case "Map": case "Record": {
      p.expect("<"); const k = parseTsType(p, losses); p.expect(","); const v = parseTsType(p, losses); p.expect(">");
      t = T.map(k, v); break;
    }
    case "Promise": p.expect("<"); t = T.named("Promise", [parseTsType(p, losses)]); p.expect(">"); break;
    default:
      if (p.match("<")) { const args = [parseTsType(p, losses)]; while (p.match(",")) args.push(parseTsType(p, losses)); p.expect(">"); t = T.named(name, args); }
      else t = T.named(name);
  }
  while (p.match("[")) { p.expect("]"); t = T.array(t); }
  if (p.match("|")) { // union: null|undefined -> option, else any+T1
    const other = p.next().value;
    if (other === "null" || other === "undefined") t = T.option(t);
    else { losses.t1("typescript/union", `union with ${other} lowered to any`); t = T.any; }
  }
  return t;
}

export function tsType(t?: Type): string {
  if (!t) return "any";
  switch (t.kind) {
    case "int": case "float": return "number";
    case "bool": return "boolean"; case "string": return "string";
    case "void": return "void"; case "any": return "any";
    case "array": return `${tsType(t.of)}[]`;
    case "map": return `Map<${tsType(t.key)}, ${tsType(t.value)}>`;
    case "option": return `${tsType(t.of)} | null`;
    case "named": return t.args?.length ? `${t.name}<${t.args.map(tsType).join(", ")}>` : t.name;
    case "fn": return `(${t.params.map((p, i) => `a${i}: ${tsType(p)}`).join(", ")}) => ${tsType(t.ret)}`;
  }
}

const expr = (e: Expr): string => {
  if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "len" && e.args[0])
    return `${expr(e.args[0])}.length`;
  if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "str" && e.args[0])
    return `String(${expr(e.args[0])})`;
  return exprStr(e, {
  op: { "//": "/" }, calls: { print: "console.log" },
  nullLit: "null", trueLit: "true", falseLit: "false",
  interp: (parts, self) => "`" + parts.map((p) => typeof p === "string" ? p : "${" + self(p) + "}").join("") + "`",
  mapLit: (es, self) => es.length
    ? `{ ${es.map(({ key, value }) => `${key.kind === "string" && /^[A-Za-z_$][\w$]*$/.test(key.value) ? key.value : `[${self(key)}]`}: ${self(value)}`).join(", ")} }`
    : "{}",
  lambda: (e, self) => `(${e.params.map((p) => p.name).join(", ")}) => ${Array.isArray(e.body) ? "{\n" + indent(stmtsStr(e.body, stmtOpts)) + "\n}" : self(e.body)}`,
  });
};

const stmtOpts: StmtOpts = {
  expr, type: tsType, semi: ";",
  letDecl: (s) => `${s.mutable ? "let" : "const"} ${s.name}${s.type ? `: ${tsType(s.type)}` : ""}${s.init ? ` = ${expr(s.init)}` : ""};`,
  ifStmt: (c, t, e) => `if (${c}) {\n${indent(t)}\n}${e ? ` else {\n${indent(e)}\n}` : ""}`,
  whileStmt: (c, b) => `while (${c}) {\n${indent(b)}\n}`,
  forRange: (s, b) => `for (let ${s.name} = ${expr(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to)}; ${s.name}++) {\n${indent(b)}\n}`,
  forEach: (s, b) => `for (const ${s.name} of ${expr(s.iter)}) {\n${indent(b)}\n}`,
  comment: (t) => `// ${t}`,
};

function parseParams(p: Parser, losses: Losses): Param[] {
  p.expect("(");
  const params: Param[] = [];
  if (!p.is(")")) do {
    const name = p.ident();
    const type = p.match(":") ? parseTsType(p, losses) : undefined;
    const def = p.match("=") ? p.parseExpr() : undefined;
    params.push({ name, type, default: def });
  } while (p.match(","));
  p.expect(")");
  return params;
}

function parseBlock(p: Parser, losses: Losses): Stmt[] {
  p.expect("{");
  const body: Stmt[] = [];
  while (!p.is("}") && !p.eof()) { const s = parseStmt(p, losses); if (s) body.push(s); }
  p.expect("}");
  return body;
}

export function parseStmt(p: Parser, losses: Losses): Stmt | null {
  p.skipSemis();
  const t = p.peek();
  if (t.kind === "comment") { p.next(); return { kind: "comment", text: t.value }; }
  if (t.value === "const" || t.value === "let" || t.value === "var") {
    p.next(); const name = p.ident();
    const type = p.match(":") ? parseTsType(p, losses) : undefined;
    const init = p.match("=") ? p.parseExpr() : undefined;
    p.match(";");
    return { kind: "let", name, type, mutable: t.value !== "const", init };
  }
  if (t.value === "return") { p.next(); const v = p.is(";") || p.is("}") ? undefined : p.parseExpr(); p.match(";"); return { kind: "return", value: v }; }
  if (t.value === "if") {
    p.next(); p.expect("("); const cond = p.parseExpr(); p.expect(")");
    const then = p.is("{") ? parseBlock(p, losses) : [parseStmt(p, losses)!];
    let els: Stmt[] | undefined;
    if (p.match("else")) els = p.is("if") ? [parseStmt(p, losses)!] : p.is("{") ? parseBlock(p, losses) : [parseStmt(p, losses)!];
    return { kind: "if", cond, then, else: els };
  }
  if (t.value === "while") { p.next(); p.expect("("); const cond = p.parseExpr(); p.expect(")"); return { kind: "while", cond, body: parseBlock(p, losses) }; }
  if (t.value === "for") {
    p.next(); p.expect("(");
    if (["const", "let", "var"].includes(p.peek().value) && p.peek(2).value === "of") {
      p.next(); const name = p.ident(); p.expect("of"); const iter = p.parseExpr(); p.expect(")");
      return { kind: "forEach", name, iter, body: parseBlock(p, losses) };
    }
    const init = parseStmt(p, losses) ?? undefined;
    const cond = p.is(";") ? undefined : p.parseExpr(); p.expect(";");
    let stepExpr = p.is(")") ? undefined : p.parseExpr();
    if (stepExpr && ["+=", "-=", "="].includes(p.peek().value)) {
      const op = p.next().value; const val = p.parseExpr();
      stepExpr = { kind: "binary", op: op === "=" ? "+=" : op, left: stepExpr, right: op === "=" ? val : val };
      if (op === "=") stepExpr = { kind: "binary", op: "=", left: (stepExpr as {left:Expr}).left, right: val } as Expr;
    }
    p.expect(")");
    const step: Stmt | undefined = stepExpr
      ? stepExpr.kind === "binary" && (stepExpr.op === "+=" || stepExpr.op === "-=")
        ? { kind: "assign", target: stepExpr.left, op: stepExpr.op, value: stepExpr.right }
        : stepExpr.kind === "binary" && stepExpr.op === "="
          ? { kind: "assign", target: stepExpr.left, op: "=", value: stepExpr.right }
          : { kind: "expr", expr: stepExpr } : undefined;
    return { kind: "forC", init, cond, step, body: parseBlock(p, losses) };
  }
  if (t.value === "break" || t.value === "continue") { p.next(); p.match(";"); return { kind: t.value }; }
  const e = p.parseExpr();
  if (["=", "+=", "-=", "*=", "/="].includes(p.peek().value)) {
    const op = p.next().value; const value = p.parseExpr(); p.match(";");
    return { kind: "assign", target: e, op, value };
  }
  p.match(";");
  return { kind: "expr", expr: e };
}

export const typescript = definePreset({
  schema: "slop.preset/1", id: "lang/typescript", name: "TypeScript", extensions: ["ts", "tsx", "mts"],
  semantics: { intOverflow: "float53", division: "float", truthiness: "c-like", null: "null", string: "utf16", async: "promise", memory: "gc" },
  lift(source) {
    const losses = new Losses();
    const p = new Parser(lex(source), "typescript");
    p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false }, null: { kind: "null" }, undefined: { kind: "null" } };
    p.opMap = { "===": "==", "!==": "!=", "??": "||" };
    p.primaryHook = (pp) => {
      if (pp.is("(")) { // arrow fn lookahead: (a, b) => ...
        const save = pp.pos;
        try {
          const params = parseParams(pp, losses);
          const ret = pp.match(":") ? parseTsType(pp, losses) : undefined;
          if (pp.match("=>")) {
            const body = pp.is("{") ? parseBlock(pp, losses) : pp.parseExpr();
            return { kind: "lambda", params, ret, body };
          }
        } catch { /* not lambda */ }
        pp.pos = save;
      }
      if (pp.peek().kind === "ident" && pp.peek(1).value === "=>") {
        const name = pp.next().value; pp.next();
        return { kind: "lambda", params: [{ name }], body: pp.is("{") ? parseBlock(pp, losses) : pp.parseExpr() };
      }
      return null;
    };
    const decls: Decl[] = [];
    while (!p.eof()) {
      p.skipSemis();
      if (p.eof()) break;
      const t = p.peek();
      if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
      const exported = p.match("export");
      p.match("default");
      if (p.is("import")) {
        p.next();
        let names: string[] | undefined; let alias: string | undefined;
        if (p.match("{")) { names = []; do { names.push(p.ident()); if (p.match("as")) p.ident(); } while (p.match(",")); p.expect("}"); }
        else if (p.peek().kind === "ident") alias = p.ident();
        p.match("from");
        const src = p.next().value;
        p.match(";");
        decls.push({ kind: "import", source: src, names, alias });
      } else if (p.is("function") || (p.is("async") && p.peek(1).value === "function")) {
        const isAsync = p.match("async"); p.expect("function");
        const name = p.ident(); const params = parseParams(p, losses);
        const ret = p.match(":") ? parseTsType(p, losses) : undefined;
        decls.push({ kind: "fn", name, params, ret, body: parseBlock(p, losses), async: isAsync, exported });
      } else if (p.is("interface") || (p.is("type") && p.peek(2).value === "{")) {
        p.next(); const name = p.ident(); p.match("=");
        p.expect("{"); const fields: { name: string; type?: Type }[] = [];
        while (!p.is("}") && !p.eof()) {
          p.skipSemis(); if (p.is("}")) break;
          const fname = p.ident(); p.match("?");
          const ftype = p.match(":") ? parseTsType(p, losses) : undefined;
          fields.push({ name: fname, type: ftype }); p.skipSemis(); p.match(",");
        }
        p.expect("}"); p.match(";");
        decls.push({ kind: "struct", name, fields, exported });
      } else if (p.is("enum")) {
        p.next(); const name = p.ident(); p.expect("{");
        const variants: string[] = [];
        while (!p.is("}") && !p.eof()) { variants.push(p.ident()); if (p.match("=")) p.parseExpr(); p.match(","); }
        p.expect("}");
        decls.push({ kind: "enum", name, variants, exported });
      } else if (["const", "let", "var"].includes(p.peek().value)) {
        const s = parseStmt(p, losses)!;
        if (s.kind === "let" && s.init && s.init.kind === "lambda")
          decls.push({ kind: "fn", name: s.name, params: s.init.params, ret: s.init.ret, body: Array.isArray(s.init.body) ? s.init.body : [{ kind: "return", value: s.init.body }], exported });
        else if (s.kind === "let" && s.init)
          decls.push({ kind: "const", name: s.name, type: s.type, value: s.init, exported });
        else if (s.kind === "let") decls.push({ kind: "const", name: s.name, type: s.type, value: { kind: "null" }, exported });
      } else {
        const s = parseStmt(p, losses);
        if (s?.kind === "expr") decls.push({ kind: "fn", name: "_main", params: [], body: [s] });
        else if (s) decls.push({ kind: "fn", name: "_main", params: [], body: [s] });
      }
    }
    // merge consecutive _main
    const merged: Decl[] = [];
    for (const d of decls) {
      const prev = merged[merged.length - 1];
      if (d.kind === "fn" && d.name === "_main" && prev?.kind === "fn" && prev.name === "_main") prev.body.push(...d.body);
      else merged.push(d);
    }
    const module = renameCalls<Module>({ decls: merged }, { "console.log": "print", "console.error": "print" });
    return { module, losses };
  },
  emit(module) {
    const losses = new Losses();
    const out: string[] = [];
    for (const d of module.decls) {
      switch (d.kind) {
        case "import":
          out.push(d.names?.length ? `import { ${d.names.join(", ")} } from ${JSON.stringify(d.source)};`
            : `import ${d.alias ?? d.source.replace(/[^A-Za-z0-9]/g, "_")} from ${JSON.stringify(d.source)};`);
          break;
        case "fn": {
          if (d.name === "_main") { out.push(stmtsStr(d.body, stmtOpts)); break; }
          const params = d.params.map((pp) => `${pp.name}: ${tsType(pp.type)}${pp.default ? ` = ${expr(pp.default)}` : ""}`).join(", ");
          out.push(`${d.exported ? "export " : ""}${d.async ? "async " : ""}function ${d.name}(${params})${d.ret ? `: ${tsType(d.ret)}` : ""} {\n${indent(stmtsStr(d.body, stmtOpts))}\n}`);
          break;
        }
        case "struct":
          out.push(`export interface ${d.name} {\n${d.fields.map((f) => `  ${f.name}: ${tsType(f.type)};`).join("\n")}\n}`);
          break;
        case "enum": out.push(`export enum ${d.name} { ${d.variants.join(", ")} }`); break;
        case "const": out.push(`export const ${d.name}${d.type ? `: ${tsType(d.type)}` : ""} = ${expr(d.value)};`); break;
        case "alias": out.push(`export type ${d.name} = ${tsType(d.type)};`); break;
        case "comment": out.push(`// ${d.text}`); break;
        case "native": losses.t2(`native/${d.lang}`, "native block cannot emit as TypeScript"); out.push(`// slop T2 native ${d.lang}: ${d.source}`); break;
      }
    }
    return { code: out.join("\n\n") + "\n", losses };
  },
});

// JavaScript = TypeScript preset minus types (same lift, emit strips annotations via any->omit is lossy; reuse)
export const javascript = definePreset({
  ...typescript, id: "lang/javascript", name: "JavaScript", extensions: ["js", "mjs", "jsx"],
  emit(module) {
    const r = typescript.emit(module);
    // strip simple type annotations (best-effort, reported)
    r.losses.t1("javascript/types", "type annotations stripped");
    const code = r.code
      .replace(/: [A-Za-z_$][\w$<>,\s\[\]|]*(?=[,)=;{])/g, "")
      .replace(/export interface [\s\S]*?\n}\n?/g, "")
      .replace(/export type [^\n]*\n?/g, "");
    return { code, losses: r.losses };
  },
});

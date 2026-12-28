import type { Decl, Expr, Method, Module, Param, Stmt, Type } from "../ir";
import { T } from "../ir";
import { Losses } from "../loss";
import { lex, Parser } from "../parse";
import { definePreset } from "../preset";
import { canonicalizeMethods, fixAppendStmts, exprStr, indent, mapExprs, renameCalls, stmtsStr, type StmtOpts } from "../emit";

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
  if (e.kind === "binary" && e.op === "in")
    return `${expr(e.right)}.includes(${expr(e.left)})`;
  return exprStr(e, {
  op: {}, calls: { print: "console.log" },
  binary: (e, self) => e.op === "//"
    // floor division (Python semantics): JS / is float and x/0 is
    // Infinity, so floor it and raise on zero like the source does
    ? `((${self(e.right)}) === 0 ? (() => { throw new Error("ZeroDivisionError"); })() : Math.floor((${self(e.left)}) / (${self(e.right)})))`
    : e.op === "in" ? `${self(e.right)}.includes(${self(e.left)})` : undefined,
  methods: { upper: "toUpperCase", lower: "toLowerCase", append: "push", contains: "includes" },
  typeStr: tsType,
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
    const variadic = p.match("...");
    const name = p.ident();
    const optional = p.match("?");
    const type = p.match(":") ? parseTsType(p, losses) : undefined;
    const def = p.match("=") ? p.parseExpr() : undefined;
    params.push({ name, type, default: def, optional, variadic });
  } while (p.match(","));
  p.expect(")");
  return params;
}

/** <T, U extends X> -> ["T","U"] (bounds dropped, T1). */
export function parseTypeParams(p: Parser, losses: Losses): string[] | undefined {
  if (!p.is("<")) return undefined;
  p.next();
  const out: string[] = [];
  if (!p.is(">")) do {
    out.push(p.ident());
    if (p.match("extends") || p.match("=")) {
      parseTsType(p, losses);
      losses.t1("typescript/generic-bound", "generic bound/default dropped; type parameter kept");
    }
  } while (p.match(","));
  // nested >> lexes as one token in bounds; plain case ends with >
  if (!p.match(">")) { if (p.peek().value === ">>") p.next(); else p.expect(">"); }
  return out;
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
  if (t.value === "throw") { p.next(); const v = p.parseExpr(); p.match(";"); return { kind: "throw", value: v }; }
  if (t.value === "try") {
    p.next();
    const body = parseBlock(p, losses);
    let catchName: string | undefined, catchBody: Stmt[] | undefined, finallyBody: Stmt[] | undefined;
    if (p.match("catch")) {
      if (p.match("(")) {
        catchName = p.ident();
        if (p.match(":")) parseTsType(p, losses);
        p.expect(")");
      }
      catchBody = parseBlock(p, losses);
    }
    if (p.match("finally")) finallyBody = parseBlock(p, losses);
    return { kind: "try", body, catchName, catchBody, finallyBody };
  }
  const e = p.parseExpr();
  if (["=", "+=", "-=", "*=", "/="].includes(p.peek().value)) {
    const op = p.next().value; const value = p.parseExpr(); p.match(";");
    return { kind: "assign", target: e, op, value };
  }
  p.match(";");
  return { kind: "expr", expr: e };
}

/** class Name<T> extends Base { fields; constructor(..){} methods } */
function parseClass(p: Parser, losses: Losses, exported: boolean): Decl {
  p.expect("class");
  const name = p.ident();
  const typeParams = parseTypeParams(p, losses);
  let ext: string | undefined;
  if (p.match("extends")) { ext = p.ident(); parseTypeParams(p, losses); while (p.match(".")) ext = p.ident(); }
  if (p.match("implements")) {
    losses.t1("typescript/implements", "implements clause dropped; interface conformance not in IR");
    while (!p.is("{") && !p.eof()) p.next();
  }
  p.expect("{");
  const fields: { name: string; type?: Type; init?: Expr }[] = [];
  const methods: Method[] = [];
  while (!p.is("}") && !p.eof()) {
    p.skipSemis(); if (p.is("}")) break;
    if (p.peek().kind === "comment") { p.next(); continue; }
    let isStatic = false, isAsync = false;
    for (;;) {
      if (["public", "private", "protected", "readonly", "abstract", "override", "declare",
           "let", "var", "func", "function", "fun", "final", "open", "internal"].includes(p.peek().value)) p.next();
      else if (p.is("static")) { p.next(); isStatic = true; }
      else if (p.is("async")) { p.next(); isAsync = true; }
      else if (p.is("get") || p.is("set")) { losses.t1("typescript/accessor", `${p.next().value} accessor lowered to plain method`); }
      else break;
    }
    if (p.is("}")) break;
    const rawName = p.ident();
    const mname = rawName === "init" ? "constructor" : rawName;
    const mTypeParams = parseTypeParams(p, losses);
    if (p.is("(")) {
      // constructor param properties: constructor(private x: number)
      const params = parseParams(p, losses);
      const ret = p.match(":") ? parseTsType(p, losses) : undefined;
      const body = p.is("{") ? parseBlock(p, losses) : (p.match(";"), [] as Stmt[]);
      methods.push({ name: mname, params, ret, body, async: isAsync, static: isStatic,
        isConstructor: mname === "constructor", typeParams: mTypeParams });
    } else {
      p.match("?"); p.match("!");
      const type = p.match(":") ? parseTsType(p, losses) : undefined;
      const init = p.match("=") ? p.parseExpr() : undefined;
      p.match(";");
      fields.push({ name: mname, type, init });
    }
  }
  p.expect("}");
  return { kind: "class", name, fields, methods, extends: ext, typeParams, exported };
}

const unwrapPromise = (t?: Type): Type | undefined =>
  t?.kind === "named" && t.name === "Promise" && t.args?.[0] ? t.args[0] : t;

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
      if (pp.is("async") && pp.peek(1).value === "(") {
        const save = pp.pos;
        try {
          pp.next();
          const params = parseParams(pp, losses);
          const ret = pp.match(":") ? parseTsType(pp, losses) : undefined;
          if (pp.match("=>"))
            return { kind: "lambda", params, ret: unwrapPromise(ret),
              body: pp.is("{") ? parseBlock(pp, losses) : pp.parseExpr() };
        } catch { /* not async arrow */ }
        pp.pos = save;
      }
      // generic call / isConstructor: id<T>(x), new Map<K, V>() handled via
      // new -> parsePostfix -> this hook on the callee name
      if (pp.peek().kind === "ident" && pp.peek(1).value === "<") {
        const save = pp.pos;
        try {
          const name = pp.ident();
          pp.expect("<");
          const typeArgs = [parseTsType(pp, losses)];
          while (pp.match(",")) typeArgs.push(parseTsType(pp, losses));
          if (!pp.match(">")) throw new Error("not generic call");
          if (!pp.is("(")) throw new Error("not generic call");
          pp.next();
          const args: Expr[] = [];
          if (!pp.is(")")) do { args.push(pp.parseExpr()); } while (pp.match(","));
          pp.expect(")");
          return { kind: "call", callee: { kind: "name", name }, args, typeArgs };
        } catch { pp.pos = save; }
      }
      // labeled argument: Point(x: 1) -> map entry (call-arg position only)
      if (pp.peek().kind === "ident" && pp.peek(1).value === ":" &&
          ["(", ","].includes(pp.toks[pp.pos - 1]?.value ?? "")) {
        const key = pp.next().value; pp.expect(":");
        return { kind: "map", entries: [{ key: { kind: "string", value: key }, value: pp.parseExpr() }] };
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
        p.match("type");
        let names: string[] | undefined; let alias: string | undefined;
        let namespace = false; const aliases: Record<string, string> = {};
        const named = () => {
          names = [];
          do {
            p.match("type");
            const n = p.ident(); names.push(n);
            if (p.match("as")) aliases[n] = p.ident();
          } while (p.match(","));
          p.expect("}");
        };
        if (p.match("{")) named();
        else if (p.match("*")) { p.expect("as"); alias = p.ident(); namespace = true; }
        else if (p.peek().kind === "ident") {
          alias = p.ident();
          if (p.match(",")) {
            if (p.match("{")) named();
            else if (p.match("*")) { p.expect("as"); alias = p.ident(); namespace = true; }
          }
        }
        p.match("from");
        const src = p.next().value;
        p.match(";");
        decls.push({ kind: "import", source: src, names, alias, namespace,
          aliases: Object.keys(aliases).length ? aliases : undefined });
      } else if (p.is("class") || (p.is("abstract") && p.peek(1).value === "class")) {
        p.match("abstract");
        decls.push(parseClass(p, losses, exported));
      } else if (p.is("function") || (p.is("async") && p.peek(1).value === "function")) {
        const isAsync = p.match("async"); p.expect("function");
        const name = p.ident();
        const typeParams = parseTypeParams(p, losses);
        const params = parseParams(p, losses);
        const ret0 = p.match(":") ? parseTsType(p, losses) : undefined;
        const ret = isAsync ? unwrapPromise(ret0) : ret0;
        decls.push({ kind: "fn", name, params, ret, body: parseBlock(p, losses), async: isAsync, exported, typeParams });
      } else if (p.is("interface") || (p.is("type") && p.peek(2).value === "{")) {
        p.next(); const name = p.ident(); parseTypeParams(p, losses); p.match("=");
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
    const module = canonicalizeMethods(renameCalls<Module>({ decls: merged },
      { "console.log": "print", "console.error": "print" }));
    return { module, losses };
  },
  emit(module0) {
    const losses = new Losses();
    const classNames = new Set(module0.decls
      .filter((d) => d.kind === "class").map((d) => d.name));
    const module = mapExprs(fixAppendStmts(module0, "drop-assign"), (e) => {
      if (e.kind === "call" && e.callee.kind === "name" && classNames.has(e.callee.name))
        return { kind: "new", callee: e.callee, args: e.args, typeArgs: e.typeArgs };
      if (e.kind === "binary" && e.op === "in")
        return { kind: "call", callee: { kind: "member", object: e.right, name: "contains" }, args: [e.left] };
      if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "len" && e.args[0])
        return { kind: "member", object: e.args[0], name: "length" };
      if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "str" && e.args[0])
        return { kind: "call", callee: { kind: "name", name: "String" }, args: e.args };
      return undefined;
    });
    const out: string[] = [];
    for (const d of module.decls) {
      switch (d.kind) {
        case "import": {
          const named = d.names?.length
            ? `{ ${d.names.map((n) => d.aliases?.[n] ? `${n} as ${d.aliases[n]}` : n).join(", ")} }` : "";
          const head = d.namespace ? `* as ${d.alias}`
            : [d.alias && !d.names?.length ? d.alias : d.alias && d.names?.length ? d.alias : "", named]
                .filter(Boolean).join(", ");
          const fallback = /^[./]/.test(d.source) ? ""
            : d.source.split(/[./]/).filter(Boolean).pop()!.replace(/[^A-Za-z0-9_$]/g, "_");
          out.push(head || fallback ? `import ${head || fallback} from ${JSON.stringify(d.source)};`
            : `import ${JSON.stringify(d.source)};`);
          break;
        }
        case "fn": {
          if (d.name === "_main") { out.push(stmtsStr(d.body, stmtOpts)); break; }
          const params = d.params.map((pp) => `${pp.variadic ? "..." : ""}${pp.name}${pp.optional ? "?" : ""}: ${tsType(pp.type)}${pp.default ? ` = ${expr(pp.default)}` : ""}`).join(", ");
          const tp = d.typeParams?.length ? `<${d.typeParams.join(", ")}>` : "";
          const ret = d.ret ? (d.async && !(d.ret.kind === "named" && d.ret.name === "Promise")
            ? `Promise<${tsType(d.ret)}>` : tsType(d.ret)) : "";
          out.push(`${d.exported ? "export " : ""}${d.async ? "async " : ""}function ${d.name}${tp}(${params})${ret ? `: ${ret}` : ""} {\n${indent(stmtsStr(d.body, stmtOpts))}\n}`);
          break;
        }
        case "class": {
          const members: string[] = [
            ...d.fields.map((f) => `${f.name}: ${tsType(f.type)}${f.init ? ` = ${expr(f.init)}` : ""};`),
            ...d.methods.map((m) => {
              const params = m.params.map((pp) => `${pp.variadic ? "..." : ""}${pp.name}${pp.optional ? "?" : ""}: ${tsType(pp.type)}${pp.default ? ` = ${expr(pp.default)}` : ""}`).join(", ");
              const tp = m.typeParams?.length ? `<${m.typeParams.join(", ")}>` : "";
              const ret = m.isConstructor ? "" : m.ret
                ? `: ${m.async && !(m.ret.kind === "named" && m.ret.name === "Promise") ? `Promise<${tsType(m.ret)}>` : tsType(m.ret)}` : "";
              return `${m.static ? "static " : ""}${m.async ? "async " : ""}${m.isConstructor ? "constructor" : m.name}${tp}(${params})${ret} {\n${indent(stmtsStr(m.body, stmtOpts))}\n}`;
            }),
          ];
          const tp = d.typeParams?.length ? `<${d.typeParams.join(", ")}>` : "";
          out.push(`${d.exported ? "export " : ""}class ${d.name}${tp}${d.extends ? ` extends ${d.extends}` : ""} {\n${indent(members.join("\n"))}\n}`);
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

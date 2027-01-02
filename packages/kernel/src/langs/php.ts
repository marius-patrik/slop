import type {ViewDecl as Decl, ViewExpr as Expr, ViewMethod as Method, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { lex, Parser, type Tok } from "../parse";
import { definePreset } from "../preset";
import { enumValueDecls, isInterfaceClass } from "./megacook-shared";
import { canonicalizeMethods, indent, isSpread, isSpreadEntry, mapExprs, matchToTernary, renameCalls, spreadArg, switchToIf } from "../emit";

// PHP preset. Variables lose their $ in IR (name "x", "this" for $this);
// echo becomes the neutral print call; "." concatenation becomes IR "+"
// (re-emitted as "." when an operand is string-ish); -> / :: become member.

const stripVar = (n: string) => n.replace(/^\$+/, "");

/** Strip php open/close tags and hash comments; heredoc/nowdoc -> quoted. */
function preprocess(src: string, losses?: Losses): string {
  // <<<EOT ... EOT / <<<'EOT' ... EOT (flexible indentation, PHP 7.3+)
  src = src.replace(/<<<('?)([A-Za-z_]\w*)\1[^\S\n]*\n([\s\S]*?)\n([ \t]*)\2(?=[;\),\]]|$)/g,
    (_m, q: string, _tag: string, body: string, indentStr: string) => {
      losses?.t1("php/heredoc", "heredoc/nowdoc lowered to quoted string");
      const lines = body.split("\n").map((l) =>
        indentStr && l.startsWith(indentStr) ? l.slice(indentStr.length) : l);
      const text = lines.join("\n") + "\n";
      return q ? text.split("$").map((part) => JSON.stringify(part)).join(' . "$" . ')
               : '"' + text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
                   .replace(/\n/g, "\\n") + '"';
    });
  src = src.replace(/<\?=\s*([\s\S]*?)\?>/g, "echo $1;");
  src = src.replace(/<\?php\b/g, " ").replace(/<\?/g, " ").replace(/\?>/g, " ");
  let out = "", i = 0, quote: string | null = null;
  while (i < src.length) {
    const c = src[i]!;
    if (quote) {
      out += c;
      if (c === "\\" && i + 1 < src.length) { out += src[i + 1]; i += 2; continue; }
      if (c === quote) quote = null;
      i++; continue;
    }
    if (c === '"' || c === "'" || c === "`") { quote = c; out += c; i++; continue; }
    if (c === "/" && src[i + 1] === "/") { // copy line comment for the lexer
      while (i < src.length && src[i] !== "\n") out += src[i++];
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      out += "/*"; i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) out += src[i++];
      out += "*/"; i += 2; continue;
    }
    if (c === "#") {
      if (src[i + 1] === "[") { // attribute: drop balanced #[...]
        let depth = 0;
        while (i < src.length) {
          if (src[i] === "[") depth++;
          if (src[i] === "]") { depth--; i++; if (depth === 0) break; continue; }
          if (src[i] === "\n") out += "\n";
          i++;
        }
        out += " "; continue;
      }
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    out += c; i++;
  }
  return out;
}

/** Token rewrites: -> and :: to member ".", "." concat to "+", ".=" to "+=". */
function phpToks(src: string): Tok[] {
  const raw = lex(src);
  const out: Tok[] = [];
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i]!, n = raw[i + 1];
    const prev = out[out.length - 1];
    if (t.kind === "ident" && t.value.startsWith("$") &&
        (prev?.value === "." || prev?.value === "?.")) { // $obj->$prop / Foo::$prop
      out.push({ ...t, value: stripVar(t.value) });
      continue;
    }
    if (t.kind === "ident" && n?.kind === "ident" &&
        src.slice(t.span.end, n.span.start) === "\\") { // Foo\Bar namespace
      out.push({ ...t, value: `${t.value}_${n.value}`, span: { ...t.span, end: n.span.end } });
      i++; continue;
    }
    if (t.value === "<=" && n?.value === ">" && t.span.end === n.span.start) {
      out.push({ ...t, value: "<=>", span: { ...t.span, end: n.span.end } }); i++; continue;
    }
    if (t.value === "?" && n?.value === "->") { out.push({ ...t, value: "?." }); i++; continue; }
    if (t.value === "->" || t.value === "::") { out.push({ ...t, value: "." }); continue; }
    if (t.value === "." && n?.value === "=") { out.push({ ...t, value: "+=" }); i++; continue; }
    if (t.value === ".") { out.push({ ...t, value: "+" }); continue; }
    out.push(t);
  }
  return out;
}

function interpFromString(value: string, losses: Losses): Expr {
  const parts: (string | Expr)[] = [];
  let lit = "", i = 0, found = false;
  const flush = () => { parts.push(lit); lit = ""; };
  while (i < value.length) {
    if (value.startsWith("{$", i)) {
      const j = value.indexOf("}", i + 2);
      if (j > i) {
        flush(); found = true;
        parts.push(parseExprSource(value.slice(i + 1, j), losses));
        i = j + 1; continue;
      }
    }
    const m = /^\$\{([A-Za-z_]\w*)\}|^\$([A-Za-z_]\w*(?:->[A-Za-z_]\w*|\[[^\]]*\])?)/.exec(value.slice(i));
    if (m) {
      flush(); found = true;
      parts.push(m[1] ? { kind: "name", name: m[1] } : parseExprSource("$" + m[2], losses));
      i += m[0].length; continue;
    }
    lit += value[i++];
  }
  if (!found) return { kind: "string", value };
  flush();
  return { kind: "interp", parts };
}

function parseExprSource(src: string, losses: Losses): Expr {
  try { return makeParser(src, losses).parseExpr(); }
  catch { return { kind: "name", name: stripVar(src.trim()) }; }
}

export function parsePhpType(p: Parser, losses: Losses): Type {
  if (p.match("?")) return T.option(parsePhpType(p, losses));
  const name = p.next().value;
  let t: Type;
  switch (name.toLowerCase()) {
    case "int": t = T.int; break;
    case "float": case "double": t = T.float; break;
    case "string": t = T.string; break;
    case "bool": t = T.bool; break;
    case "void": case "never": t = T.void; break;
    case "array": case "iterable": t = T.array(T.any); break;
    case "mixed": case "object": t = T.any; break;
    case "callable": t = { kind: "fn", params: [], ret: T.any }; break;
    case "null": case "false": t = T.option(T.any); break;
    default: t = T.named(name);
  }
  while (p.is("|")) {
    p.next();
    const other = p.next().value;
    if (other.toLowerCase() === "null") t = T.option(t);
    else { losses.t1("php/union-type", `union with ${other} lowered to any`); t = T.any; }
  }
  while (p.is("&") && p.peek(1).kind === "ident" && !p.peek(1).value.startsWith("$")) {
    p.next(); p.next();
    losses.t1("php/intersection-type", "intersection type lowered to any");
    t = T.any;
  }
  return t;
}

function parseParams(p: Parser, losses: Losses): { params: Param[]; promoted: { name: string; type?: Type }[] } {
  p.expect("(");
  const params: Param[] = [], promoted: { name: string; type?: Type }[] = [];
  while (!p.is(")") && !p.eof()) {
    let isPromoted = false;
    while (["public", "private", "protected", "readonly"].includes(p.peek().value)) {
      if (p.peek().value !== "readonly") isPromoted = true;
      p.next();
    }
    let type: Type | undefined;
    const t = p.peek(), n = p.peek(1);
    if (p.is("?") || (t.kind === "ident" && !t.value.startsWith("$") &&
        (n.value.startsWith("$") || n.value === "|" || n.value === "&" || n.value === "...")))
      type = parsePhpType(p, losses);
    if (p.match("...")) losses.t1("php/variadic", "variadic parameter lowered to plain parameter");
    p.match("&");
    const name = stripVar(p.ident());
    const def = p.match("=") ? p.parseExpr() : undefined;
    params.push({ name, type, default: def });
    if (isPromoted) promoted.push({ name, type });
    if (!p.match(",")) break;
  }
  p.expect(")");
  return { params, promoted };
}

function parseBlock(p: Parser, losses: Losses, scope: Set<string>): Stmt[] {
  p.expect("{");
  const body: Stmt[] = [];
  while (!p.is("}") && !p.eof()) { const s = parseStmt(p, losses, scope); if (s) body.push(s); }
  p.expect("}");
  return body;
}

function parseBody(p: Parser, losses: Losses, scope: Set<string>): Stmt[] {
  if (p.is("{")) return parseBlock(p, losses, scope);
  if (p.match(";")) return [];
  const s = parseStmt(p, losses, scope);
  return s ? [s] : [];
}

function skipBalanced(p: Parser, open: string, close: string) {
  p.expect(open);
  let depth = 1;
  while (!p.eof() && depth > 0) {
    const v = p.next().value;
    if (v === open) depth++;
    if (v === close) depth--;
  }
}

function skipToSemi(p: Parser) {
  while (!p.eof() && !p.is(";") && !p.is("}")) p.next();
  p.match(";");
}

function assignValue(p: Parser, losses: Losses, scope: Set<string>): Expr {
  const e = p.parseExpr();
  if (p.is("=") && e.kind === "name") { // chained $a = $b = 1
    p.next(); scope.add(e.name);
    losses.t1("php/chained-assign", "chained assignment flattened");
    return assignValue(p, losses, scope);
  }
  return e;
}

export function parseStmt(p: Parser, losses: Losses, scope: Set<string>): Stmt | null {
  p.skipSemis();
  const t = p.peek();
  if (p.eof() || p.is("}")) return null;
  if (t.kind === "comment") { p.next(); return { kind: "comment", text: t.value }; }
  if (t.value === "echo" || (t.value === "print" && p.peek(1).value !== "(")) {
    p.next();
    const args: Expr[] = [];
    if (!p.is(";") && !p.is("}")) { do { args.push(p.parseExpr()); } while (p.match(",")); }
    p.match(";");
    return { kind: "expr", expr: { kind: "call", callee: { kind: "name", name: "print" }, args } };
  }
  if (t.value === "return") {
    p.next();
    const v = p.is(";") || p.is("}") ? undefined : p.parseExpr();
    p.match(";");
    return { kind: "return", value: v };
  }
  if (t.value === "if" || t.value === "elseif") {
    p.next(); p.expect("("); const cond = p.parseExpr(); p.expect(")");
    const then = parseBody(p, losses, scope);
    let els: Stmt[] | undefined;
    if (p.is("elseif")) els = [parseStmt(p, losses, scope)!];
    else if (p.match("else")) els = (p.is("if") || p.is("elseif")) ? [parseStmt(p, losses, scope)!] : parseBody(p, losses, scope);
    return { kind: "if", cond, then, else: els };
  }
  if (t.value === "while") {
    p.next(); p.expect("("); const cond = p.parseExpr(); p.expect(")");
    return { kind: "while", cond, body: parseBody(p, losses, scope) };
  }
  if (t.value === "do") {
    p.next();
    const body = parseBody(p, losses, scope);
    p.expect("while"); p.expect("("); const cond = p.parseExpr(); p.expect(")"); p.match(";");
    losses.t1("php/do-while", "do-while lowered to body + while (body duplicated in IR shape)");
    return { kind: "if", cond: { kind: "bool", value: true }, then: [...body, { kind: "while", cond, body }] };
  }
  if (t.value === "for") {
    p.next(); p.expect("(");
    const init = p.match(";") ? undefined : parseStmt(p, losses, scope) ?? undefined;
    const cond = p.is(";") ? undefined : p.parseExpr();
    p.expect(";");
    let step: Stmt | undefined;
    if (!p.is(")")) {
      const e = p.parseExpr();
      while (p.match(",")) { p.parseExpr(); losses.t1("php/for-step", "extra for-step expression dropped"); }
      step = e.kind === "binary" && (e.op === "+=" || e.op === "-=")
        ? { kind: "assign", target: e.left, op: e.op, value: e.right }
        : { kind: "expr", expr: e };
    }
    p.expect(")");
    return { kind: "forC", init, cond, step, body: parseBody(p, losses, scope) };
  }
  if (t.value === "foreach") {
    p.next(); p.expect("(");
    const iter = p.parseExpr();
    p.expect("as"); p.match("&");
    if (p.is("[")) { // foreach ($rows as [$a, $b])
      p.next();
      const names: string[] = [];
      while (!p.is("]") && !p.eof()) {
        if (p.match(",")) { names.push("_"); continue; }
        names.push(stripVar(p.ident()));
        if (!p.match(",")) break;
      }
      p.expect("]"); p.expect(")");
      const body = parseBody(p, losses, scope);
      const prelude: Stmt[] = names.map((n, i) => ({
        kind: "let", name: n, mutable: true,
        init: { kind: "index", object: { kind: "name", name: "__item" },
          index: { kind: "int", value: i } },
      }));
      names.forEach((n) => scope.add(n));
      return { kind: "forEach", name: "__item", iter, body: [...prelude, ...body] };
    }
    const first = stripVar(p.ident());
    let name = first, keyName: string | undefined;
    if (p.match("=>")) {
      p.match("&");
      keyName = first;
      name = stripVar(p.ident());
    }
    p.expect(")");
    scope.add(name);
    if (keyName) scope.add(keyName);
    return { kind: "forEach", name, keyName, keyKind: keyName ? "key" as const : undefined, iter,
      body: parseBody(p, losses, scope) };
  }
  if (t.value === "switch") {
    p.next(); p.expect("(");
    const subject = p.parseExpr();
    p.expect(")"); p.expect("{");
    const cases: { values: Expr[] | null; body: Stmt[] }[] = [];
    while (!p.is("}") && !p.eof()) {
      p.skipSemis();
      if (p.is("}")) break;
      if (p.match("case")) {
        const v = p.parseExpr();
        if (!p.match(":")) p.match(";");
        cases.push({ values: [v], body: [] });
      } else if (p.match("default")) {
        if (!p.match(":")) p.match(";");
        cases.push({ values: null, body: [] });
      } else {
        const stmt = parseStmt(p, losses, scope);
        if (stmt && cases.length) cases[cases.length - 1]!.body.push(stmt);
      }
    }
    p.expect("}");
    losses.t1("php/switch", "switch lowered to if/else chain; PHP loose == comparison becomes strict in IR");
    const chain = switchToIf(subject, cases, { losses, construct: "php/switch", fallthrough: true });
    return chain[0] ?? { kind: "comment", text: "slop: empty php switch" };
  }
  if (t.value === "try") {
    p.next();
    const body = parseBlock(p, losses, scope);
    let finallyBody: Stmt[] | undefined;
    const catches: { name?: string; type?: string; body: Stmt[] }[] = [];
    while (p.match("catch")) {
      let types: string[] = [], catchName: string | undefined;
      if (p.match("(")) {
        const words: string[] = [];
        while (!p.is(")") && !p.eof()) {
          const v = p.next().value;
          if (/^\$/.test(v)) catchName = stripVar(v);
          else if (/^[A-Za-z_]/.test(v)) words.push(stripVar(v));
        }
        p.expect(")");
        types = words.length ? words : ["Exception"];
      }
      const b = parseBlock(p, losses, scope);
      // union catch (A|B $e) -> one clause per type, same body
      for (const ty of types.length ? types : [undefined])
        catches.push({ name: catchName, type: ty, body: b });
    }
    if (p.match("finally")) finallyBody = parseBlock(p, losses, scope);
    const first = catches[0];
    return { kind: "try", body, catchName: first?.name, catchType: first?.type,
      catchBody: first?.body, catches: catches.length > 1 ? catches : undefined,
      finallyBody };
  }
  if (t.value === "throw") {
    p.next(); const e = p.parseExpr(); p.match(";");
    return { kind: "throw", value: e };
  }
  if (t.value === "break" || t.value === "continue") {
    p.next(); if (p.peek().kind === "num") p.next(); p.match(";");
    return { kind: t.value };
  }
  if (t.value === "global" || t.value === "unset" || t.value === "declare") {
    p.next(); skipToSemi(p);
    return { kind: "comment", text: `slop: php ${t.value} dropped` };
  }
  if (t.value === "static" && p.peek(1).value !== "function" && p.peek(1).value !== "fn") {
    p.next(); // static local: fall through to assignment
    return parseStmt(p, losses, scope);
  }
  if (t.value === "function" && p.peek(1).kind === "ident") { // nested named fn
    p.next(); p.match("&");
    const name = p.ident();
    const { params } = parseParams(p, losses);
    const ret = p.match(":") ? parsePhpType(p, losses) : undefined;
    const body = parseBlock(p, losses, new Set(params.map((x) => x.name)));
    scope.add(name);
    return { kind: "let", name, mutable: false, init: { kind: "lambda", params, ret, body } };
  }
  if (["class", "interface", "trait", "enum"].includes(t.value) ||
      (["abstract", "final", "readonly"].includes(t.value) && p.peek(1).value === "class")) {
    const decls = parseTypeDecl(p, losses);
    losses.t1("php/nested-type", "type declared inside a block kept as marker declaration");
    const d = decls[0];
    if (!d) return { kind: "comment", text: "slop: php nested type declaration" };
    return { kind: "expr", expr: declToMarker(d) };
  }
  const e = p.parseExpr();
  if (["=", "+=", "-=", "*=", "/=", "%=", "??=", "**=", "&=", "|=", "^=", "<<=", ">>="].includes(p.peek().value)) {
    const op = p.next().value;
    const value = assignValue(p, losses, scope);
    p.match(";");
    if (op === "=" && e.kind === "name" && !scope.has(e.name)) {
      scope.add(e.name);
      return { kind: "let", name: e.name, mutable: true, init: value };
    }
    if (e.kind === "name") scope.add(e.name);
    return { kind: "assign", target: e, op, value };
  }
  p.match(";");
  if (e.kind === "binary" && (e.op === "+=" || e.op === "-="))
    return { kind: "assign", target: e.left, op: e.op, value: e.right };
  return { kind: "expr", expr: e };
}

function parseArrayLike(p: Parser, losses: Losses, end: string): Expr {
  const items: Expr[] = [];
  const entries: { key: Expr; value: Expr }[] = [];
  let autoKey = 0;
  if (p.match(end)) return { kind: "array", items };
  for (;;) {
    const spread = p.match("...");
    p.match("&");
    const raw = p.parseExpr();
    const first = spread
      ? { kind: "call", callee: { kind: "name", name: "__spread" }, args: [raw] } as Expr
      : raw;
    if (p.match("=>")) {
      p.match("&");
      const value = p.parseExpr();
      entries.push({ key: first, value });
      if (first.kind === "int") autoKey = Math.max(autoKey, first.value + 1);
    } else if (entries.length) {
      entries.push({ key: { kind: "int", value: autoKey++ }, value: first });
    } else items.push(first);
    if (p.match(",")) { if (p.is(end)) break; continue; }
    break;
  }
  p.expect(end);
  if (entries.length) {
    const all = items.map((value, i) => ({ key: { kind: "int", value: i } as Expr, value })).concat(entries);
    return { kind: "map", entries: all };
  }
  return { kind: "array", items };
}

function collectThisFields(stmts: Stmt[], fields: { name: string; type?: Type }[]) {
  for (const s of stmts) {
    const target = s.kind === "assign" ? s.target : null;
    if (target?.kind === "member" && target.object.kind === "name" &&
        target.object.name === "this" && !fields.some((f) => f.name === target.name))
      fields.push({ name: target.name });
    if (s.kind === "if") { collectThisFields(s.then, fields); if (s.else) collectThisFields(s.else, fields); }
    if (s.kind === "while" || s.kind === "forEach" || s.kind === "forRange" || s.kind === "forC")
      collectThisFields(s.body, fields);
  }
}

/** Decl -> canonical nested-decl marker call (see ir.ts). */
function declToMarker(d: Decl): Expr {
  const str = (value: string): Expr => ({ kind: "string", value });
  if (d.kind === "enum")
    return { kind: "call", callee: { kind: "name", name: "__enum" },
      args: [str(d.name), { kind: "map", entries: d.variants.map((v) => ({
        key: str(v), value: { kind: "null" } as Expr })) }] };
  if (d.kind === "struct")
    return { kind: "call", callee: { kind: "name", name: "__class" },
      args: [str(d.name), str(""), { kind: "map", entries: [] },
        { kind: "map", entries: d.fields.map((f) => ({
          key: str(f.name), value: { kind: "null" } as Expr })) }] };
  if (d.kind === "class" && isInterfaceClass(d))
    return { kind: "call", callee: { kind: "name", name: "__interface" },
      args: [str(d.name), str(d.extends ?? ""),
        { kind: "map", entries: d.fields.map((f) => ({ key: str(f.name),
          value: f.type ? str(f.type.kind === "named" ? f.type.name : f.type.kind)
                         : { kind: "null" } as Expr })) },
        { kind: "map", entries: d.methods.map((m) => ({ key: str(m.name),
          value: { kind: "lambda", params: m.params, ret: m.ret, body: [] } as Expr })) }] };
  if (d.kind === "class")
    return { kind: "call", callee: { kind: "name", name: "__class" },
      args: [str(d.name), str(d.extends ?? ""),
        { kind: "map", entries: d.methods.map((m) => ({
          key: str(m.static ? `static:${m.name}` : m.name),
          value: { kind: "lambda", params: m.params, ret: m.ret, body: m.body,
            async: m.async } as Expr })) },
        { kind: "map", entries: d.fields.map((f) => ({
          key: str(f.name), value: f.init ?? { kind: "null" } as Expr })) }] };
  return { kind: "name", name: "null" };
}

function parseTypeDecl(p: Parser, losses: Losses): Decl[] {
  while (["abstract", "final", "readonly"].includes(p.peek().value)) p.next();
  const kw = p.next().value; // class | interface | trait | enum
  const name = p.ident();
  if (kw === "enum") {
    if (p.match(":")) p.next(); // backing type
    if (p.match("implements")) while (!p.is("{") && !p.eof()) p.next();
    p.expect("{");
    const variants: { name: string; value?: Expr }[] = [];
    while (!p.is("}") && !p.eof()) {
      p.skipSemis();
      if (p.is("}")) break;
      if (p.match("case")) { const vn = p.ident();
        const value = p.match("=") ? p.parseExpr() : undefined;
        variants.push({ name: vn, value }); p.match(";"); }
      else if (p.is("function") || ["public", "private", "protected", "static"].includes(p.peek().value)) {
        losses.t1("php/enum-method", `enum ${name} method dropped`);
        while (!p.is("{") && !p.is(";") && !p.eof()) p.next();
        if (p.is("{")) skipBalanced(p, "{", "}"); else p.match(";");
      } else skipToSemi(p);
    }
    p.expect("}");
    return enumValueDecls(name, variants, "php", losses, true);
  }
  // class / interface / trait share the member grammar; interface
  // methods are bodiless (-> interface-class), trait methods keep bodies.
  let extendsName: string | undefined;
  if (p.match("extends")) extendsName = stripVar(p.next().value);
  if (p.match("implements")) while (!p.is("{") && !p.eof()) p.next();
  if (kw === "trait")
    losses.t1("php/trait", `trait ${name} lowered to class; use-in composition not in IR`);
  p.expect("{");
  const fields: { name: string; type?: Type; init?: Expr }[] = [];
  const methods: Method[] = [];
  const extra: Decl[] = [];
  const addField = (fname: string, type?: Type) => {
    const f = fields.find((x) => x.name === fname);
    if (f) { if (!f.type && type) f.type = type; } else fields.push({ name: fname, type });
  };
  while (!p.is("}") && !p.eof()) {
    p.skipSemis();
    if (p.is("}")) break;
    if (p.peek().kind === "comment") { p.next(); continue; }
    if (p.is("use")) { p.next(); skipToSemi(p); losses.t1("php/trait-use", `trait use in ${name} dropped`); continue; }
    let isStatic = false;
    while (["public", "private", "protected", "static", "abstract", "final", "readonly", "var"].includes(p.peek().value)) {
      if (p.peek().value === "static") isStatic = true;
      p.next();
    }
    if (p.match("const")) {
      const cname = p.ident();
      const value = p.match("=") ? p.parseExpr() : { kind: "null" } as Expr;
      p.match(";");
      extra.push({ kind: "const", name: cname, value, exported: true });
      continue;
    }
    if (p.is("function")) {
      p.next(); p.match("&");
      const mname = p.ident();
      const { params, promoted } = parseParams(p, losses);
      for (const f of promoted) addField(f.name, f.type);
      const ret = p.match(":") ? parsePhpType(p, losses) : undefined;
      const body = p.match(";") ? [] : parseBlock(p, losses, new Set(params.map((x) => x.name)));
      if (mname === "__construct") collectThisFields(body, fields);
      methods.push({ name: mname === "__construct" ? "constructor" : mname, params, ret, body,
        static: isStatic, isConstructor: mname === "__construct" });
      continue;
    }
    // property: [type] $name [= default] (, $other)* ;
    let type: Type | undefined;
    const t = p.peek(), n = p.peek(1);
    if (p.is("?") || (t.kind === "ident" && !t.value.startsWith("$") &&
        (n.value.startsWith("$") || n.value === "|")))
      type = parsePhpType(p, losses);
    if (p.peek().value.startsWith("$")) {
      for (;;) {
        addField(stripVar(p.ident()), type);
        if (p.match("=")) p.parseExpr();
        if (!p.match(",")) break;
      }
      p.match(";");
    } else skipToSemi(p);
  }
  p.expect("}");
  const onlyPromotedCtor = methods.length === 1 && methods[0]!.isConstructor &&
    methods[0]!.body.length === 0;
  if (kw === "interface")
    return [{ kind: "class", name, fields, methods, extends: extendsName, exported: true }, ...extra];
  if (!methods.length || onlyPromotedCtor)
    return [{ kind: "struct", name, fields, exported: true }, ...extra];
  return [{ kind: "class", name, fields, methods, extends: extendsName, exported: true }, ...extra];
}

function makeParser(source: string, losses: Losses): Parser {
  const p = new Parser(phpToks(source), "php");
  p.keywords = {
    true: { kind: "bool", value: true }, True: { kind: "bool", value: true }, TRUE: { kind: "bool", value: true },
    false: { kind: "bool", value: false }, False: { kind: "bool", value: false }, FALSE: { kind: "bool", value: false },
    null: { kind: "null" }, Null: { kind: "null" }, NULL: { kind: "null" },
  };
  p.opMap = { "===": "==", "!==": "!=", and: "&&", or: "||", xor: "||" };
  p.ternary = true; p.elvis = true; p.coalesce = true; p.bitwise = true; p.spread = true;
  const origExpr = p.parseExpr.bind(p);
  p.parseExpr = () => { // $a <=> $b -> ternary chain (operands re-evaluated)
    let e = origExpr();
    while (p.is("<=>")) {
      p.next();
      const rhs = origExpr();
      losses.t1("php/spaceship", "spaceship <=> lowered to ternary chain; operands re-evaluated");
      e = { kind: "ternary",
        cond: { kind: "binary", op: "<", left: e, right: rhs },
        then: { kind: "int", value: -1 },
        else: { kind: "ternary",
          cond: { kind: "binary", op: ">", left: e, right: rhs },
          then: { kind: "int", value: 1 }, else: { kind: "int", value: 0 } } };
    }
    return e;
  };
  p.primaryHook = (pp) => {
    const t = pp.peek();
    if (t.kind === "str" && t.value.includes("$")) { pp.next(); return interpFromString(t.value, losses); }
    if (t.kind === "ident" && t.value.startsWith("$"))
      return { kind: "name", name: stripVar(pp.next().value) };
    if (t.value === "static" && (pp.peek(1).value === "function" || pp.peek(1).value === "fn")) pp.next();
    if (pp.is("function")) {
      pp.next(); pp.match("&");
      if (pp.peek().kind === "ident" && pp.peek(1).value === "(") pp.next(); // named, in expr position
      const { params } = parseParams(pp, losses);
      if (pp.match("use")) { skipBalanced(pp, "(", ")"); losses.t1("php/closure-use", "closure use-captures dropped"); }
      const ret = pp.match(":") ? parsePhpType(pp, losses) : undefined;
      const body = parseBlock(pp, losses, new Set(params.map((x) => x.name)));
      return { kind: "lambda", params, ret, body };
    }
    if (pp.is("fn") && pp.peek(1).value === "(") {
      pp.next();
      const { params } = parseParams(pp, losses);
      const ret = pp.match(":") ? parsePhpType(pp, losses) : undefined;
      pp.expect("=>");
      return { kind: "lambda", params, ret, body: pp.parseExpr() };
    }
    if (pp.is("new")) {
      pp.next();
      if (pp.is("class")) { // anonymous class
        pp.next();
        if (pp.is("(")) skipBalanced(pp, "(", ")");
        while (!pp.is("{") && !pp.eof()) pp.next();
        if (pp.is("{")) skipBalanced(pp, "{", "}");
        losses.t1("php/anon-class", "anonymous class lowered to Anonymous() call");
        return { kind: "call", callee: { kind: "name", name: "Anonymous" }, args: [] };
      }
      const cls = stripVar(pp.next().value);
      const args: Expr[] = [];
      if (pp.match("(")) {
        if (!pp.is(")")) do { pp.match("..."); args.push(pp.parseExpr()); } while (pp.match(","));
        pp.expect(")");
      }
      return { kind: "new", callee: { kind: "name", name: cls }, args };
    }
    if (pp.is("clone")) { pp.next(); return { kind: "call", callee: { kind: "name", name: "clone" }, args: [pp.parsePostfix()] }; }
    if (pp.is("array") && pp.peek(1).value === "(") { pp.next(); pp.expect("("); return parseArrayLike(pp, losses, ")"); }
    if (pp.is("[")) { pp.next(); return parseArrayLike(pp, losses, "]"); }
    if (pp.is("(") && ["int", "float", "string", "bool", "array", "object"].includes(pp.peek(1).value) && pp.peek(2).value === ")") {
      pp.next(); const cast = pp.next().value; pp.next();
      return { kind: "call", callee: { kind: "name", name: cast }, args: [pp.parseUnary()] };
    }
    if (pp.is("match") && pp.peek(1).value === "(") {
      pp.next(); pp.expect("(");
      const subject = pp.parseExpr();
      pp.expect(")"); pp.expect("{");
      const cases: { values: Expr[] | null; body: Stmt[] }[] = [];
      while (!pp.is("}") && !pp.eof()) {
        if (pp.match("default")) {
          pp.expect("=>");
          cases.push({ values: null, body: [{ kind: "expr", expr: pp.parseExpr() }] });
        } else {
          const values = [pp.parseExpr()];
          while (pp.match(",")) {
            if (pp.is("=>")) break;
            values.push(pp.parseExpr());
          }
          pp.expect("=>");
          cases.push({ values, body: [{ kind: "expr", expr: pp.parseExpr() }] });
        }
        pp.match(",");
      }
      pp.expect("}");
      losses.t1("php/match", "match lowered to ternary chain (strict comparison preserved)");
      const def = cases.find((c) => c.values === null);
      const fallback = def && def.body[0]?.kind === "expr" ? def.body[0].expr : { kind: "null" } as Expr;
      return matchToTernary(subject, cases, fallback);
    }
    if (pp.is("...") && pp.peek(1).value === ")") { // first-class callable strlen(...)
      pp.next(); losses.t1("php/first-class-callable", "first-class callable lowered to placeholder");
      return { kind: "name", name: "_" };
    }
    if (pp.is("...") || pp.is("&")) { pp.next(); return pp.parseUnary(); }
    // named argument: foo(name: 1) -> map entry arg
    if (t.kind === "ident" && !t.value.startsWith("$") && pp.peek(1).value === ":" &&
        ["(", ","].includes(pp.toks[pp.pos - 1]?.value ?? "")) {
      const key = pp.next().value; pp.expect(":");
      return { kind: "map", entries: [{ key: { kind: "string", value: key }, value: pp.parseExpr() }] };
    }
    return null;
  };
  return p;
}

// ---- emit ----

export function phpType(t?: Type): string | null {
  if (!t) return null;
  switch (t.kind) {
    case "int": return "int"; case "float": return "float";
    case "string": return "string"; case "bool": return "bool";
    case "void": return "void"; case "any": return null;
    case "array": case "map": return "array";
    case "option": { const inner = phpType(t.of); return inner && inner !== "void" ? `?${inner}` : null; }
    case "named": return t.name;
    case "fn": return "callable";
  }
}

const escLit = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$");
const stringish = (e: Expr): boolean =>
  e.kind === "string" || e.kind === "interp" ||
  (e.kind === "name" && strVars.has(e.name)) ||
  (e.kind === "call" && e.callee.kind === "member" &&
    ["upper", "lower", "trim", "title", "capitalize", "toString", "join", "repeat"].includes(e.callee.name)) ||
  (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "str") ||
  (e.kind === "binary" && e.op === "+" && (stringish(e.left) || stringish(e.right)));

const strVars = new Set<string>();
function scanStrVars(module: Module, stringish: (e: Expr) => boolean) {
  strVars.clear();
  const walk = (x: unknown): void => {
    if (Array.isArray(x)) { x.forEach(walk); return; }
    if (!x || typeof x !== "object") return;
    const o = x as Record<string, unknown>;
    if (o.kind === "let" && typeof o.name === "string" &&
        ((o.type as { kind?: string } | undefined)?.kind === "string" ||
         (o.init && stringish(o.init as Expr)))) strVars.add(o.name);
    if (o.kind === "assign" && o.op === "+=" &&
        (o.target as { kind?: string; name?: string })?.kind === "name" &&
        o.value && stringish(o.value as Expr))
      strVars.add((o.target as { name: string }).name);
    if (o.kind === "forEach" && typeof o.name === "string" &&
        (o.iter as { kind?: string; items?: Expr[] })?.kind === "array" &&
        (o.iter as { items: Expr[] }).items[0] &&
        stringish((o.iter as { items: Expr[] }).items[0]!))
      strVars.add(o.name);
    Object.values(o).forEach(walk);
  };
  walk(module);
}
const unparen = (s: string) => s.startsWith("(") && s.endsWith(")") ? s.slice(1, -1) : s;

function expr(e: Expr, losses: Losses): string {
  const self = (x: Expr) => expr(x, losses);
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "bool": return e.value ? "true" : "false";
    case "string": return `"${escLit(e.value)}"`;
    case "null": return "null";
    case "name":
      if (e.name === "this") return "$this";
      return /^[A-Z][A-Z0-9_]*$/.test(e.name) ? e.name : `$${e.name}`;
    case "interp": {
      const simple = e.parts.every((x) => typeof x === "string" ||
        x.kind === "name" || x.kind === "member" || x.kind === "index");
      if (simple)
        return '"' + e.parts.map((x) => typeof x === "string" ? escLit(x) : `{${self(x)}}`).join("") + '"';
      const segs = e.parts
        .filter((x) => !(typeof x === "string" && x === ""))
        .map((x) => typeof x === "string" ? `"${escLit(x)}"` : self(x));
      return segs.length ? segs.join(" . ") : '""';
    }
    case "array": return `[${e.items.map((i) => isSpread(i) ? `...${self(spreadArg(i))}` : self(i)).join(", ")}]`;
    case "map": return `[${e.entries.map(({ key, value }) => isSpreadEntry({ key, value })
      ? `...${self(value)}` : `${self(key)} => ${self(value)}`).join(", ")}]`;
    case "ternary": return `(${self(e.cond)} ? ${self(e.then)} : ${self(e.else)})`;
    case "binary": {
      if (e.op === "mod") return `(((${self(e.left)} % ${self(e.right)}) + ${self(e.right)}) % ${self(e.right)})`;
      if (e.op === ">>>") return `((((${self(e.left)} % 4294967296) + 4294967296) % 4294967296) >> (${self(e.right)} % 32))`;
      if (e.op === "post++" || e.op === "post--") return `${self(e.left)}${e.op.slice(4)}`;
      if (e.op === "pre++" || e.op === "pre--") return `${e.op.slice(3)}${self(e.left)}`;
      if (e.op === "//") return `intdiv(${self(e.left)}, ${self(e.right)})`;
      if (e.op === "in") return `in_array(${self(e.left)}, ${self(e.right)}, true)`;
      if (e.op === "not in") return `!in_array(${self(e.left)}, ${self(e.right)}, true)`;
      if (e.op === "is") return `(${self(e.left)} === ${self(e.right)})`;
      if (e.op === "is not") return `(${self(e.left)} !== ${self(e.right)})`;
      if (e.op === ":=") return `(${self(e.left)} = ${self(e.right)})`;
      const op = e.op === "==" ? "===" : e.op === "!=" ? "!==" :
        e.op === "+" && (stringish(e.left) || stringish(e.right)) ? "." : e.op;
      return `(${self(e.left)} ${op} ${self(e.right)})`;
    }
    case "unary": return `${e.op}${self(e.expr)}`;
    case "call": {
      const args = e.args.map(self);
      if (e.callee.kind === "name") {
        switch (e.callee.name) {
          case "print": return `print ${args[0] ?? '""'}`;
          case "len": return e.args[0] && stringish(e.args[0])
            ? `strlen(${args[0]})` : `count(${args[0] ?? "[]"})`;
          case "str": return `(string)(${args[0] ?? '""'})`;
          case "int": return `(int)(${args[0] ?? "0"})`;
          case "float": return `(float)(${args[0] ?? "0"})`;
          case "bool": return `(bool)(${args[0] ?? "false"})`;
          case "range": return `range(${args[0] ?? "0"}, (${args[1] ?? "0"}) - 1)`;
          case "__at": return `${args[0]}[count(${args[0]}) + (${args[1]})]`;
          case "__get": return `(${args[0]}[${args[1]}] ?? null)`;
          case "__has": return `array_key_exists(${args[1]}, ${args[0]})`;
          case "__repeat":
            losses.t1("php/repeat", "sequence repetition emitted as str_repeat; array receivers differ");
            return `str_repeat(${args[0]}, max(${args[1]}, 0))`;
          case "__append": return `[...${args[0]}, ${args.slice(1).join(", ")}]`;
          case "__arrayOf": return `array_fill(0, ${args[0]}, ${args[1]})`;
          case "__chars": return `str_split(${args[0]})`;
          case "__truncDiv": return `intdiv(${args[0]}, ${args[1]})`;
          case "slice": {
            const from = e.args[1] && e.args[1].kind !== "null" ? self(e.args[1]) : "0";
            const len = e.args[2] && e.args[2].kind !== "null"
              ? `, (${self(e.args[2])}) - (${from})` : "";
            losses.t1("php/slice", "slice emitted as array_slice; string receivers need substr");
            return `array_slice(${args[0]}, ${from}${len})`;
          }
          default: return `${e.callee.name}(${args.join(", ")})`;
        }
      }
      if (e.callee.kind === "member") {
        const obj = self(e.callee.object), m = e.callee.name;
        switch (m) {
          case "upper": return `strtoupper(${obj})`;
          case "lower": return `strtolower(${obj})`;
          case "trim": return `trim(${obj})`;
          case "split": return `explode(${args[0] ?? '","'}, ${obj})`;
          case "join": return `implode(${args[0] ?? '","'}, ${obj})`;
          case "replace": return `str_replace(${args[0]}, ${args[1]}, ${obj})`;
          case "contains": return `in_array(${args[0]}, ${obj})`;
          case "append": return `array_push(${obj}, ${args.join(", ")})`;
          case "appendVoid": return `(array_push(${obj}, ${args.join(", ")}) ? null : null)`;
          case "sortNumeric": return `(sort(${obj}) ? null : null)`;
          case "replaceAll": return `str_replace(${args[0]}, ${args[1]}, ${obj})`;
          case "startsWith": return `str_starts_with(${obj}, ${args[0]})`;
          case "endsWith": return `str_ends_with(${obj}, ${args[0]})`;
          case "length": return `count(${obj})`;
          case "indexOf": return `strpos(${obj}, ${args[0]})`;
          case "repeat": return `str_repeat(${obj}, ${args[0]})`;
          case "map": return `array_map(${args[0]}, ${obj})`;
          case "filter": return `array_values(array_filter(${obj}, ${args[0]}))`;
          case "find": return `array_find(${obj}, ${args[0]})`;
          case "some": return `array_any(${obj}, ${args[0]})`;
          case "every": return `array_all(${obj}, ${args[0]})`;
          case "forEach": return `array_walk(${obj}, ${args[0]})`;
          case "getOrDefault": return e.args.length > 1 ? `(array_key_exists(${args[0]}, ${obj}) ? ${obj}[${args[0]}] : ${args[1]})` : `${obj}[${args[0]}]`;
          case "keys": return `array_keys(${obj})`;
          case "values": return `array_values(${obj})`;
          case "items": case "entries": losses.t1("php/items", "items() emitted as the array itself; foreach gives key => value"); return obj;
          case "pop": return `array_pop(${obj})`;
          case "shift": return `array_shift(${obj})`;
          case "insert": return `array_splice(${obj}, ${args[0]}, 0, [${args[1]}])`;
          case "remove": return `array_splice(${obj}, array_search(${args[0]}, ${obj}, true), 1)`;
          case "extend": return `${obj} = [...${obj}, ...${args[0]}]`;
          case "update": return `${obj} = [...${obj}, ...${args[0]}]`;
          case "title": return `ucwords(${obj})`;
          case "capitalize": return `ucfirst(${obj})`;
          case "padStart": return `str_pad(${obj}, ${args[0]}, ${args[1] ?? '" "'}, STR_PAD_LEFT)`;
          case "padEnd": return `str_pad(${obj}, ${args[0]}, ${args[1] ?? '" "'})`;
          case "count": return e.args.length
            ? `count(array_filter(${obj}, fn ($__x) => $__x === ${args[0]}))` : `count(${obj})`;
          case "containsKey": return `array_key_exists(${args[0]}, ${obj})`;
          case "slice": {
            const from = e.args[0] && e.args[0].kind !== "null" ? self(e.args[0]) : "0";
            const len = e.args[1] && e.args[1].kind !== "null"
              ? `, (${self(e.args[1])}) - (${from})` : "";
            losses.t1("php/slice", "slice emitted as array_slice; string receivers need substr");
            return `array_slice(${obj}, ${from}${len})`;
          }
        }
      }
      return `${self(e.callee)}(${args.join(", ")})`;
    }
    case "new": {
      const name = e.callee.kind === "name" ? e.callee.name : self(e.callee);
      return e.fields?.length
        ? `new ${name}(${e.fields.map((f, i) => `${f}: ${self(e.args[i]!)}`).join(", ")})`
        : `new ${name}(${e.args.map(self).join(", ")})`;
    }
    case "member":
      // Capitalized receiver = class constant / static access in PHP idiom.
      if (e.object.kind === "name" && /^[A-Z]/.test(e.object.name))
        return `${e.object.name}::${e.name}`;
      return `${self(e.object)}${e.optional ? "?->" : "->"}${e.name}`;
    case "index": return `${self(e.object)}[${self(e.index)}]`;
    case "lambda": {
      if (e.async) losses.t1("php/async", "async lambda emitted as plain function");
      const params = e.params.map((x) => `${x.variadic ? "..." : ""}${phpType(x.type) ? phpType(x.type) + " " : ""}$${x.name}${x.default ? ` = ${self(x.default)}` : ""}`).join(", ");
      return Array.isArray(e.body)
        ? `function (${params}) {\n${indent(stmts(e.body, losses))}\n}`
        : `fn (${params}) => ${self(e.body)}`;
    }
    case "await": losses.t1("php/await", "await dropped; PHP has no async model here"); return self(e.expr);
    case "native": losses.t2(`native/${e.lang}`, "native block cannot emit as PHP"); return `/* slop T2 native ${e.lang}: ${e.source} */`;
  }
}

function ifStr(s: Extract<Stmt, { kind: "if" }>, losses: Losses, kw: string): string {
  let out = `${kw} (${unparen(expr(s.cond, losses))}) {\n${indent(stmts(s.then, losses))}\n}`;
  if (s.else?.length === 1 && s.else[0]!.kind === "if")
    out += " " + ifStr(s.else[0] as Extract<Stmt, { kind: "if" }>, losses, "elseif");
  else if (s.else) out += ` else {\n${indent(stmts(s.else, losses))}\n}`;
  return out;
}

/** Render __class/__interface/__enum marker statements as PHP decls
 * (own-emit must not leak markers verbatim). */
function markerDecl(e: Expr, losses: Losses): string | null {
  if (e.kind !== "call" || e.callee.kind !== "name") return null;
  const m = e.callee.name;
  if (!["__class", "__interface", "__enum"].includes(m)) return null;
  const str = (x?: Expr) => x?.kind === "string" ? x.value : "";
  const entries = (x?: Expr) => x?.kind === "map" ? x.entries : [];
  const name = str(e.args[0]);
  if (m === "__enum") {
    const cases = entries(e.args[1]).map((en) =>
      `  case ${str(en.key)}${en.value.kind !== "null" ? ` = ${expr(en.value, losses)}` : ""};`);
    return `enum ${name} {\n${cases.join("\n")}\n}`;
  }
  if (m === "__interface") {
    const members = [
      ...entries(e.args[2]).map((en) => `  public $${str(en.key)};`),
      ...entries(e.args[3]).flatMap((en) => en.value.kind === "lambda"
        ? [`  public function ${str(en.key)}(${en.value.params.map((x) => `$${x.name}`).join(", ")});`] : []),
    ];
    return `interface ${name}${str(e.args[1]) ? ` extends ${str(e.args[1])}` : ""} {\n${members.join("\n")}\n}`;
  }
  const members = [
    ...entries(e.args[3]).map((en) =>
      `  public $${str(en.key)}${en.value.kind !== "null" ? ` = ${expr(en.value, losses)}` : ""};`),
    ...entries(e.args[2]).flatMap((en) => {
      if (en.value.kind !== "lambda") return [];
      const lam = en.value, raw = str(en.key);
      const isStatic = raw.startsWith("static:");
      const mname = raw.replace(/^static:/, "");
      return [`  public ${isStatic ? "static " : ""}function ${mname === "constructor" ? "__construct" : mname}(${lam.params.map((x) => `$${x.name}`).join(", ")}) {\n${indent(stmts(Array.isArray(lam.body) ? lam.body : [{ kind: "return", value: lam.body }], losses), 2)}\n  }`];
    }),
  ];
  return `class ${name}${str(e.args[1]) ? ` extends ${str(e.args[1])}` : ""} {\n${members.join("\n")}\n}`;
}

function stmt(s: Stmt, losses: Losses): string {
  switch (s.kind) {
    case "let": return `$${s.name} = ${s.init ? expr(s.init, losses) : "null"};`;
    case "assign": {
      const op = s.op === "+=" && (stringish(s.value) ||
        (s.target.kind === "name" && strVars.has(s.target.name))) ? ".=" : s.op;
      return `${expr(s.target, losses)} ${op} ${expr(s.value, losses)};`;
    }
    case "return": return `return${s.value ? " " + expr(s.value, losses) : ""};`;
    case "expr": {
      const marker = markerDecl(s.expr, losses);
      if (marker) return marker;
      if (s.expr.kind === "lambda" && s.expr.name)
        return `function ${s.expr.name}(${s.expr.params.map((x) => `$${x.name}`).join(", ")}) {\n${indent(stmts(Array.isArray(s.expr.body) ? s.expr.body : [{ kind: "return", value: s.expr.body }], losses))}\n}`;
      if (s.expr.kind === "call" && s.expr.callee.kind === "name" && s.expr.callee.name === "print") {
        const args = s.expr.args.map((a) => expr(a, losses));
        return args.length ? `echo ${args.join(' . " " . ')} . PHP_EOL;` : "echo PHP_EOL;";
      }
      return `${expr(s.expr, losses)};`;
    }
    case "if": return ifStr(s, losses, "if");
    case "while": return `while (${unparen(expr(s.cond, losses))}) {\n${indent(stmts(s.body, losses))}\n}`;
    case "forRange":
      return `for ($${s.name} = ${expr(s.from, losses)}; $${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to, losses)}; $${s.name}++) {\n${indent(stmts(s.body, losses))}\n}`;
    case "forEach":
      return s.keyName
        ? `foreach (${expr(s.iter, losses)} as $${s.keyName} => $${s.name}) {\n${indent(stmts(s.body, losses))}\n}`
        : s.keyKind === "key"
          ? `foreach (array_keys(${expr(s.iter, losses)}) as $${s.name}) {\n${indent(stmts(s.body, losses))}\n}`
          : `foreach (${expr(s.iter, losses)} as $${s.name}) {\n${indent(stmts(s.body, losses))}\n}`;
    case "forC": {
      const init = s.init ? stmt(s.init, losses).replace(/;$/, "") : "";
      const step = s.step ? stmt(s.step, losses).replace(/;$/, "") : "";
      return `for (${init}; ${s.cond ? unparen(expr(s.cond, losses)) : ""}; ${step}) {\n${indent(stmts(s.body, losses))}\n}`;
    }
    case "try": {
      const clauses = s.catches?.length ? s.catches
        : s.catchBody ? [{ name: s.catchName, type: s.catchType, body: s.catchBody }] : [];
      return `try {\n${indent(stmts(s.body, losses))}\n}` +
        clauses.map((c) => ` catch (${c.type ?? "Exception"} $${c.name ?? "e"}) {\n${indent(stmts(c.body, losses))}\n}`).join("") +
        (s.finallyBody ? ` finally {\n${indent(stmts(s.finallyBody, losses))}\n}` : "");
    }
    case "throw": return `throw ${s.value ? expr(s.value, losses) : "new Exception(\"error\")"};`;
    case "break": return "break;";
    case "continue": return "continue;";
    case "comment": return `// ${s.text}`;
    case "native": losses.t2(`native/${s.lang}`, "native block cannot emit as PHP"); return `// slop T2 native ${s.lang}: ${s.source}`;
  }
}
const stmts = (ss: Stmt[], losses: Losses) => ss.map((s) => stmt(s, losses)).join("\n");

export const php = definePreset({
  schema: "slop.preset/1", id: "lang/php", name: "PHP", extensions: ["php"],
  semantics: { intOverflow: "float53", division: "float", truthiness: "c-like", null: "null", string: "utf8", async: "none", memory: "gc" },
  liftCalls: { echo: "print", count: "len", strlen: "len", intval: "int", strval: "str", floatval: "float" },
  emitCalls: { print: "echo", len: "count" },
  lift(source) {
    const losses = new Losses();
    const p = makeParser(preprocess(source, losses), losses);
    const decls: Decl[] = [];
    const scope = new Set<string>();
    const pushMain = (s: Stmt) => {
      const prev = decls[decls.length - 1];
      if (prev?.kind === "fn" && prev.name === "_main") prev.body.push(s);
      else decls.push({ kind: "fn", name: "_main", params: [], body: [s] });
    };
    while (!p.eof()) {
      p.skipSemis();
      if (p.eof()) break;
      if (p.is("}")) { p.next(); continue; } // namespace block close
      const t = p.peek();
      if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
      if (p.is("namespace")) {
        p.next();
        while (!p.is(";") && !p.is("{") && !p.eof()) p.next();
        p.match(";"); p.match("{");
        continue;
      }
      if (p.is("use")) {
        p.next();
        const names: string[] = [];
        while (!p.is(";") && !p.eof()) { const v = p.next().value; if (/^[A-Za-z_]/.test(v)) names.push(v); }
        p.match(";");
        const src = names[names.length - 1] ?? "";
        decls.push({ kind: "import", source: src, names: src ? [src] : undefined });
        continue;
      }
      if (["class", "interface", "trait", "enum", "abstract", "final", "readonly"].includes(t.value)) {
        decls.push(...parseTypeDecl(p, losses));
        continue;
      }
      if (p.is("function")) {
        p.next(); p.match("&");
        const name = p.ident();
        const { params } = parseParams(p, losses);
        const ret = p.match(":") ? parsePhpType(p, losses) : undefined;
        decls.push({ kind: "fn", name, params, ret, body: parseBlock(p, losses, new Set(params.map((x) => x.name))), exported: true });
        continue;
      }
      if (p.is("const")) {
        p.next();
        const name = p.ident();
        const value = p.match("=") ? p.parseExpr() : { kind: "null" } as Expr;
        p.match(";");
        decls.push({ kind: "const", name, value, exported: true });
        continue;
      }
      if (["require", "require_once", "include", "include_once"].includes(t.value)) {
        p.next();
        const e = p.parseExpr(); p.match(";");
        decls.push({ kind: "import", source: e.kind === "string" ? e.value : e.kind === "name" ? e.name : "unknown" });
        continue;
      }
      const s = parseStmt(p, losses, scope);
      if (s) {
        if (s.kind === "expr" && s.expr.kind === "call" && s.expr.callee.kind === "name" &&
            s.expr.callee.name === "define" && s.expr.args[0]?.kind === "string" && s.expr.args[1])
          decls.push({ kind: "const", name: (s.expr.args[0] as Extract<Expr, { kind: "string" }>).value, value: s.expr.args[1], exported: true });
        else pushMain(s);
      }
    }
    const renamed = renameCalls<Module>({ decls }, { count: "len", strlen: "len", intval: "int", strval: "str", floatval: "float" });
    const module = canonicalizeMethods(mapExprs(renamed, (e) => {
      if (e.kind !== "call" || e.callee.kind !== "name") return undefined;
      const [a, b, c] = e.args;
      const member = (object: Expr, name: string, args: Expr[]): Expr =>
        ({ kind: "call", callee: { kind: "member", object, name }, args });
      switch (e.callee.name) {
        case "explode": return a && b ? member(b, "split", [a]) : undefined;
        case "implode": case "join": return a && b ? member(b, "join", [a]) : undefined;
        case "strtoupper": return a ? member(a, "upper", []) : undefined;
        case "strtolower": return a ? member(a, "lower", []) : undefined;
        case "trim": return a ? member(a, "trim", []) : undefined;
        case "str_replace": return a && b && c ? member(c, "replace", [a, b]) : undefined;
        case "in_array": return a && b ? member(b, "contains", [a]) : undefined;
        case "array_push": return a ? member(a, "append", e.args.slice(1)) : undefined;
        case "str_starts_with": return a && b ? member(a, "startsWith", [b]) : undefined;
        case "str_ends_with": return a && b ? member(a, "endsWith", [b]) : undefined;
        case "strpos": return a && b ? member(a, "indexOf", [b]) : undefined;
        case "str_repeat": return a && b ? member(a, "repeat", [b]) : undefined;
        case "array_map": return a && b ? member(b, "map", [a]) : undefined;
        case "array_filter": return a && b ? member(a, "filter", [b]) : undefined;
        case "array_keys": return a ? member(a, "keys", []) : undefined;
        case "array_values": return a ? member(a, "values", []) : undefined;
        case "array_pop": return a ? member(a, "pop", []) : undefined;
        case "array_shift": return a ? member(a, "shift", []) : undefined;
        case "ucwords": return a ? member(a, "title", []) : undefined;
        case "ucfirst": return a ? member(a, "capitalize", []) : undefined;
        case "str_pad": return a && b ? member(a, "padStart", [b, c ?? { kind: "string", value: " " }]) : undefined;
        case "substr": return a && b ? { kind: "call", callee: { kind: "name", name: "slice" },
          args: [a, b, c ? { kind: "binary", op: "+", left: b, right: c } : { kind: "null" }] } : undefined;
        case "array_slice": return a && b ? { kind: "call", callee: { kind: "name", name: "slice" },
          args: [a, b, c ? { kind: "binary", op: "+", left: b, right: c } : { kind: "null" }] } : undefined;
        default: return undefined;
      }
    }));
    return { module, losses };
  },
  emit(module) {
    scanStrVars(module, stringish);
    const losses = new Losses();
    const out: string[] = [];
    for (const d of module.decls) {
      switch (d.kind) {
        case "import":
          out.push(`require_once ${JSON.stringify(d.source)};${d.names?.length ? ` // ${d.names.join(", ")}` : ""}`);
          break;
        case "fn": {
          if (d.name === "_main") { out.push(stmts(d.body, losses)); break; }
          if (d.async) losses.t1("php/async", "async fn emitted as plain function");
          const params = d.params.map((x) =>
            `${phpType(x.type) ? phpType(x.type) + " " : ""}$${x.name}${x.default ? ` = ${expr(x.default, losses)}` : ""}`).join(", ");
          const ret = phpType(d.ret);
          out.push(`function ${d.name}(${params})${ret ? `: ${ret}` : ""} {\n${indent(stmts(d.body, losses))}\n}`);
          break;
        }
        case "struct": {
          const params = d.fields.map((f) => `public ${phpType(f.type) ? phpType(f.type) + " " : ""}$${f.name}`).join(", ");
          out.push(params
            ? `class ${d.name} {\n  public function __construct(${params}) {}\n}`
            : `class ${d.name} {\n}`);
          break;
        }
        case "class": {
          if (isInterfaceClass(d)) {
            const members = [
              ...d.fields.map((f) => `  public $${f.name};`),
              ...d.methods.map((m) => `  public function ${m.name}(${m.params.map((x) => `$${x.name}`).join(", ")});`),
            ];
            out.push(`interface ${d.name}${d.extends ? ` extends ${d.extends}` : ""} {\n${members.join("\n")}\n}`);
            break;
          }
          if (d.methods.some((m) => m.async))
            losses.t1("php/async", "async method emitted as plain method");
          const members = [
            ...d.fields.map((f) => `  public ${phpType(f.type) ? phpType(f.type) + " " : ""}$${f.name}${f.init ? ` = ${expr(f.init, losses)}` : ""};`),
            ...d.methods.map((m) => {
              const params = m.params.map((x) =>
                `${phpType(x.type) ? phpType(x.type) + " " : ""}$${x.name}${x.default ? ` = ${expr(x.default, losses)}` : ""}`).join(", ");
              const ret = phpType(m.ret);
              return `  public ${m.static ? "static " : ""}function ${m.isConstructor ? "__construct" : m.name}(${params})${ret && !m.isConstructor ? `: ${ret}` : ""} {\n${indent(stmts(m.body, losses), 2)}\n  }`;
            }),
          ];
          out.push(`class ${d.name}${d.extends ? ` extends ${d.extends}` : ""} {\n${members.join("\n")}\n}`);
          break;
        }
        case "enum":
          out.push(`enum ${d.name} {\n${d.variants.map((v) => `  case ${v};`).join("\n")}\n}`);
          break;
        case "const":
          out.push(["new", "array", "map", "call"].includes(d.value.kind)
            ? `$${d.name} = ${expr(d.value, losses)};`
            : `const ${d.name} = ${expr(d.value, losses)};`);
          break;
        case "alias": out.push(`// type ${d.name} = ${phpType(d.type) ?? "mixed"}`); break;
        case "comment": out.push(`// ${d.text}`); break;
        case "native": losses.t2(`native/${d.lang}`, "native block cannot emit as PHP"); out.push(`// slop T2 native ${d.lang}: ${d.source}`); break;
      }
    }
    return { code: "<?php\n\n" + out.filter(Boolean).join("\n\n") + "\n", losses };
  },
});

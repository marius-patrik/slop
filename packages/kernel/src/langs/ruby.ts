import type {ViewDecl as Decl, ViewExpr as Expr, ViewMethod as Method, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import { Losses } from "../loss";
import { lex, Parser, type Tok } from "../parse";
import { definePreset } from "../preset";
import { declToMarker, isInterfaceClass } from "./megacook-shared";
import { canonicalizeMethods, indent, isSpread, isSpreadEntry, renameCalls, spreadArg } from "../emit";

// Ruby preset. puts -> neutral print, nil -> null, @x / self -> this.x / this,
// Foo.new -> call Foo (emitted back as Foo.new), symbols -> strings.
// Truthiness note: only nil and false are falsy in Ruby (0, "" and [] are
// truthy). The preset schema has no exact value for that; "python" is the
// closest (None/False/empty falsy), so empty-collection conditions are a
// known delta when crossing to/from Ruby — semanticsDelta reports it.

function preprocess(src: string): string {
  const lines: string[] = [];
  let inBlock = false;
  for (const line of src.split("\n")) {
    if (line.startsWith("__END__")) break;
    if (line.startsWith("=begin")) { inBlock = true; continue; }
    if (line.startsWith("=end")) { inBlock = false; continue; }
    if (!inBlock) lines.push(line);
  }
  src = lines.join("\n");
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
    if (c === "#") { while (i < src.length && src[i] !== "\n") i++; continue; }
    out += c; i++;
  }
  return out;
}

function rubyToks(src: string, losses: Losses): Tok[] {
  const raw = lex(src);
  const out: Tok[] = [];
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i]!, n = raw[i + 1], after = raw[i + 2];
    // predicate/bang method names: empty? / save! (adjacent, not ternary/!=)
    if (t.kind === "ident" && n && (n.value === "?" || n.value === "!") &&
        n.span.start === t.span.end && after?.value !== "=" && after?.value !== "~" &&
        (after === undefined || after.span.line !== n.span.line ||
         [")", ",", ";", "]", "}", "&&", "||", "==", "!=", "<", ">", "<=", ">=",
          "end", "then", "do", "else", "elsif"].includes(after.value))) {
      out.push({ ...t, value: t.value + n.value, span: { ...t.span, end: n.span.end } });
      i++; continue;
    }
    if (t.value === "&" && n?.value === "." && n.span.start === t.span.end) {
      out.push({ ...t, value: "?." }); i++; continue;
    }
    if (t.value === "::") { out.push({ ...t, value: "." }); continue; }
    if ((t.value === "||" || t.value === "&&") && n?.value === "=") {
      out.push({ ...t, value: t.value + "=" }); i++; continue;
    }
    if (t.value === "=" && n?.value === "~") {
      losses.t1("ruby/match-op", "=~ lowered to ==");
      out.push({ ...t, value: "==" }); i++; continue;
    }
    if (t.value === "!" && n?.value === "~") { out.push({ ...t, value: "!=" }); i++; continue; }
    out.push(t);
  }
  return out;
}

const rangeCall = (from: Expr, to: Expr, inclusive: boolean): Expr => ({
  kind: "call", callee: { kind: "name", name: "range" },
  args: [from, inclusive ? { kind: "binary", op: "+", left: to, right: { kind: "int", value: 1 } } : to],
});
const isRangeCall = (e: Expr): e is Extract<Expr, { kind: "call" }> =>
  e.kind === "call" && e.callee.kind === "name" && e.callee.name === "range" && e.args.length === 2;

function interpFromString(value: string, losses: Losses): Expr {
  const parts: (string | Expr)[] = [];
  let lit = "", i = 0, found = false;
  const flush = () => { parts.push(lit); lit = ""; };
  while (i < value.length) {
    if (value.startsWith("#{", i)) {
      let depth = 1, j = i + 2;
      while (j < value.length && depth > 0) {
        if (value[j] === "{") depth++;
        if (value[j] === "}") { depth--; if (depth === 0) break; }
        j++;
      }
      if (depth === 0) {
        flush(); found = true;
        const inner = value.slice(i + 2, j);
        try { parts.push(makeParser(inner, losses).parseExpr()); }
        catch { parts.push({ kind: "name", name: inner.trim() }); }
        i = j + 1; continue;
      }
    }
    const m = /^#([@$])([A-Za-z_]\w*)/.exec(value.slice(i));
    if (m) {
      flush(); found = true;
      parts.push(m[1] === "@"
        ? { kind: "member", object: { kind: "name", name: "this" }, name: m[2]! }
        : { kind: "name", name: m[2]! });
      i += m[0].length; continue;
    }
    lit += value[i++];
  }
  if (!found) return { kind: "string", value };
  flush();
  return { kind: "interp", parts };
}

const KEYWORDS = ["if", "unless", "while", "until", "end", "else", "elsif", "then", "do",
  "and", "or", "not", "return", "break", "next", "case", "when", "begin", "rescue",
  "ensure", "def", "class", "module", "for", "in", "yield", "self", "nil", "true", "false"];
const argStart = (t: Tok) =>
  t.kind === "num" || t.kind === "str" || t.kind === "interp" ||
  ["[", "{", ":", "@", "-"].includes(t.value) ||
  (t.kind === "ident" && !KEYWORDS.includes(t.value));
const prevLine = (p: Parser) => p.toks[Math.max(0, p.pos - 1)]!.span.line;
const sameLine = (p: Parser, t: Tok) => t.span.line === prevLine(p);

function maybeRange(p: Parser, e: Expr): Expr {
  if (p.is("...") || p.is("..")) {
    const inclusive = p.next().value === "..";
    return rangeCall(e, p.parseExpr(), inclusive);
  }
  return e;
}

function parseArgList(p: Parser, losses: Losses, scope: Set<string>): Expr[] {
  const args: Expr[] = [];
  for (;;) {
    // hash pairs: a: 1, b: 2  /  "a" => 1, :b => 2
    if (p.peek().kind === "ident" && p.peek(1).value === ":") {
      const entries: { key: Expr; value: Expr }[] = [];
      for (;;) {
        const key = p.next().value; p.expect(":");
        entries.push({ key: { kind: "string", value: key }, value: p.parseExpr() });
        if (p.is(",") && p.peek(1).kind === "ident" && p.peek(2).value === ":") { p.next(); continue; }
        break;
      }
      args.push({ kind: "map", entries });
    } else {
      const e = maybeRange(p, p.parseExpr());
      if (p.match("=>")) {
        const entries = [{ key: e, value: p.parseExpr() }];
        while (p.is(",") && (p.peek(1).kind === "str" || p.peek(1).value === ":")) {
          p.next();
          const k = p.parseExpr(); p.expect("=>");
          entries.push({ key: k, value: p.parseExpr() });
        }
        args.push({ kind: "map", entries });
      } else args.push(e);
    }
    void scope; void losses;
    if (!p.match(",")) break;
  }
  return args;
}

function maybeCommand(p: Parser, losses: Losses, scope: Set<string>, e: Expr): Expr {
  if ((e.kind === "name" || e.kind === "member") && argStart(p.peek()) &&
      !(p.is("{") && isBlockStart(p)) && sameLine(p, p.peek()))
    return { kind: "call", callee: e, args: parseArgList(p, losses, scope) };
  return e;
}

function parseBlockParams(p: Parser): Param[] {
  const params: Param[] = [];
  if (!p.match("|")) return params;
  while (!p.is("|") && !p.eof()) {
    if (p.is("(")) { // destructuring |(a, b)|
      p.next();
      while (!p.is(")") && !p.eof()) { if (p.peek().kind === "ident") params.push({ name: p.next().value }); else p.next(); }
      p.expect(")");
    } else if (p.peek().kind === "ident") params.push({ name: p.next().value });
    else p.next(); // * & etc
    p.match(",");
  }
  p.expect("|");
  return params;
}

const BLOCK_STOPS = ["end", "elsif", "else", "when", "rescue", "ensure", "}"];
function parseBlock(p: Parser, losses: Losses, scope: Set<string>): Stmt[] {
  const body: Stmt[] = [];
  for (;;) {
    p.skipSemis();
    if (p.eof() || BLOCK_STOPS.includes(p.peek().value)) break;
    const s = parseStmt(p, losses, scope);
    if (s) body.push(s);
  }
  return body;
}

function parseRubyBlock(p: Parser, losses: Losses, scope: Set<string>): { params: Param[]; body: Stmt[] } {
  if (p.match("do")) {
    const params = parseBlockParams(p);
    const body = parseBlock(p, losses, new Set([...scope, ...params.map((x) => x.name)]));
    p.expect("end");
    return { params, body };
  }
  p.expect("{");
  const params = parseBlockParams(p);
  const body = parseBlock(p, losses, new Set([...scope, ...params.map((x) => x.name)]));
  p.expect("}");
  return { params, body };
}

const isBlockStart = (p: Parser) =>
  p.is("do") || (p.is("{") && (p.peek(1).value === "|" || p.peek(1).value === "}" ||
    !(p.peek(1).kind === "ident" && p.peek(2).value === ":") &&
    !(p.peek(1).kind === "str" && p.peek(2).value === "=>") &&
    !(p.peek(1).value === ":" && p.peek(3).value === "=>")));

/** Consume a do/{ } block after receiver e; returns a Stmt for each/times, else an Expr. */
function applyBlock(p: Parser, losses: Losses, scope: Set<string>, e: Expr): Stmt | Expr {
  const { params, body } = parseRubyBlock(p, losses, scope);
  // single-expression block -> lambda expression body (map { |x| x * 2 })
  const lambda: Expr = body.length === 1 && body[0]!.kind === "expr"
    ? { kind: "lambda", params, body: (body[0] as Extract<Stmt, { kind: "expr" }>).expr }
    : { kind: "lambda", params, body };
  if (e.kind === "member" && ["each", "times", "each_with_index", "each_pair", "each_key"].includes(e.name)) {
    const name = params[0]?.name ?? "_";
    if (e.name === "times")
      return { kind: "forRange", name, from: { kind: "int", value: 0 }, to: e.object, body };
    if (e.name === "each_with_index")
      return { kind: "forEach", name, keyName: params[1]?.name, keyKind: "index" as const, iter: e.object, body };
    if (e.name === "each_pair")
      return { kind: "forEach", name: params[1]?.name ?? "_", keyName: name, keyKind: "key" as const, iter: e.object, body };
    if (e.name === "each_key")
      return { kind: "forEach", name, keyKind: "key" as const, iter: e.object, body };
    if (isRangeCall(e.object))
      return { kind: "forRange", name, from: e.object.args[0]!, to: e.object.args[1]!, body };
    // hash.each { |k, v| } — two params means key+value
    if (params.length > 1)
      return { kind: "forEach", name: params[1]!.name, keyName: name, keyKind: "key" as const, iter: e.object, body };
    return { kind: "forEach", name, iter: e.object, body };
  }
  if (e.kind === "call") return { ...e, args: [...e.args, lambda] };
  return { kind: "call", callee: e, args: [lambda] };
}

function parseParenParams(p: Parser, losses: Losses): Param[] {
  p.expect("(");
  const params: Param[] = [];
  while (!p.is(")") && !p.eof()) {
    if (p.is("*") || p.is("**") || p.is("&")) {
      p.next();
      losses.t1("ruby/splat-param", "splat/block parameter lowered to plain parameter");
    }
    if (p.peek().kind === "ident") {
      const name = p.next().value;
      let def: Expr | undefined;
      if (p.match("=")) def = p.parseExpr();
      else if (p.match(":")) def = p.is(",") || p.is(")") ? undefined : p.parseExpr(); // keyword param
      params.push({ name, default: def });
    } else p.next();
    if (!p.match(",")) break;
  }
  p.expect(")");
  return params;
}

type RubyMethod = { name: string; params: Param[]; body: Stmt[]; static?: boolean };
function parseMethod(p: Parser, losses: Losses): RubyMethod {
  p.expect("def");
  let name: string;
  let isStatic = false;
  if (p.is("self") && p.peek(1).value === ".") {
    p.next(); p.next(); name = p.ident(); isStatic = true;
  } else if (p.peek().kind === "ident") name = p.next().value;
  else name = p.next().value.replace(/[^A-Za-z0-9_]/g, "_"); // operator method
  const params = p.is("(") ? parseParenParams(p, losses) : [];
  const scope = new Set(params.map((x) => x.name));
  if (p.match("=")) { // endless def
    const v = maybeCommand(p, losses, scope, maybeRange(p, p.parseExpr()));
    return { name, params, body: [{ kind: "return", value: v }], static: isStatic };
  }
  let body = parseBlock(p, losses, scope);
  let finallyBody: Stmt[] | undefined;
  const catches: { name?: string; type?: string; body: Stmt[] }[] = [];
  while (["rescue", "else", "ensure"].includes(p.peek().value)) {
    const kw = p.next().value;
    const lineToks: string[] = [];
    while (sameLine(p, p.peek()) && !p.is(";") && !BLOCK_STOPS.includes(p.peek().value))
      lineToks.push(p.next().value);
    const section = parseBlock(p, losses, scope);
    if (kw === "rescue") {
      const arrow = lineToks.indexOf("=>");
      const types = lineToks.filter((x) => /^[A-Z]/.test(x));
      const cname = arrow >= 0 ? lineToks[arrow + 1] : undefined;
      for (const ty of types.length ? types : [undefined])
        catches.push({ name: cname, type: ty, body: section });
    } else if (kw === "ensure") finallyBody = section;
    else body = [...body, ...section];
  }
  if (catches.length || finallyBody) {
    const first = catches[0];
    body = [{ kind: "try", body, catchName: first?.name, catchType: first?.type,
      catchBody: first?.body, catches: catches.length > 1 ? catches : undefined,
      finallyBody }];
  }
  p.expect("end");
  // implicit return: last expression statement (unless it is a print);
  // recurse into if/case branches so case-as-value returns from each arm
  const implicit = (stmts: Stmt[]) => {
    const last = stmts[stmts.length - 1];
    if (!last) return;
    if (last.kind === "expr" &&
        !(last.expr.kind === "call" && last.expr.callee.kind === "name" && last.expr.callee.name === "print"))
      stmts[stmts.length - 1] = { kind: "return", value: last.expr };
    else if (last.kind === "if") {
      implicit(last.then);
      if (last.else) implicit(last.else);
    }
  };
  implicit(body);
  return { name, params, body, static: isStatic };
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

function parseClassDecl(p: Parser, losses: Losses): Decl[] {
  const kw = p.next().value; // class | module
  let name = "Anonymous";
  let extendsName: string | undefined;
  if (p.match("<<")) { p.next(); losses.t1("ruby/singleton-class", "class << self lowered to struct"); }
  else {
    name = p.ident();
    while (p.is(".") && p.peek(1).kind === "ident") { p.next(); name += "_" + p.ident(); }
    if (p.match("<")) { // superclass
      extendsName = p.next().value;
      while (p.is(".") && p.peek(1).kind === "ident") { p.next(); p.next(); }
    }
  }
  const fields: { name: string; type?: Type }[] = [];
  const methods: Method[] = [];
  const extra: Decl[] = [];
  const scope = new Set<string>();
  const addField = (f: string) => { if (!fields.some((x) => x.name === f)) fields.push({ name: f }); };
  for (;;) {
    p.skipSemis();
    if (p.eof() || p.is("end")) break;
    if (p.peek().kind === "comment") { p.next(); continue; }
    if (["attr_accessor", "attr_reader", "attr_writer"].includes(p.peek().value)) {
      p.next();
      for (;;) {
        if (p.match(":")) addField(p.ident());
        else if (p.peek().kind === "str") addField(p.next().value);
        else break;
        if (!p.match(",")) break;
      }
      p.match(";");
      continue;
    }
    if (p.is("def")) {
      const m = parseMethod(p, losses);
      if (m.name === "initialize") collectThisFields(m.body, fields);
      methods.push({ name: m.name === "initialize" ? "constructor" : m.name,
        params: m.params, body: m.body, static: m.static,
        isConstructor: m.name === "initialize" });
      continue;
    }
    if (["private", "protected", "public"].includes(p.peek().value) &&
        (p.peek(1).value === "def" || p.peek(1).span.line !== p.peek().span.line || p.peek(1).value === ";")) {
      p.next(); continue;
    }
    if (["include", "extend", "prepend", "require", "require_relative"].includes(p.peek().value)) {
      const line = p.peek().span.line;
      const what = p.next().value;
      while (!p.eof() && p.peek().span.line === line && !p.is(";") && !p.is("end")) p.next();
      losses.t1(`ruby/${what}`, `${what} in ${kw} ${name} dropped`);
      continue;
    }
    const s = parseStmt(p, losses, scope);
    if (s?.kind === "let" && /^[A-Z]/.test(s.name) && s.init)
      extra.push({ kind: "const", name: s.name, value: s.init, exported: true });
    else if (s?.kind === "assign" && s.target.kind === "member" &&
             s.target.object.kind === "name" && s.target.object.name === "this")
      addField(s.target.name);
    else if (s) losses.t1("ruby/class-body", `class-level statement in ${name} dropped`);
  }
  p.expect("end");
  const onlyInit = methods.length === 1 && methods[0]!.isConstructor &&
    methods[0]!.body.every((st) => st.kind === "assign");
  if (kw === "module" || !methods.length || onlyInit)
    return [{ kind: "struct", name, fields, exported: true }, ...extra];
  return [{ kind: "class", name, fields, methods, extends: extendsName, exported: true }, ...extra];
}

function parseIf(p: Parser, losses: Losses, scope: Set<string>): Stmt {
  const kw = p.next().value; // if | unless | elsif
  const rawCond = p.parseExpr();
  const cond = kw === "unless" ? { kind: "unary", op: "!", expr: rawCond } as Expr : rawCond;
  p.match("then");
  const then = parseBlock(p, losses, scope);
  let els: Stmt[] | undefined;
  if (p.is("elsif")) { els = [parseIf(p, losses, scope)]; return { kind: "if", cond, then, else: els }; }
  if (p.match("else")) els = parseBlock(p, losses, scope);
  p.expect("end");
  return { kind: "if", cond, then, else: els };
}

export function parseStmt(p: Parser, losses: Losses, scope: Set<string>): Stmt | null {
  p.skipSemis();
  if (p.eof() || BLOCK_STOPS.includes(p.peek().value)) return null;
  if (p.peek().kind === "comment") { p.next(); return { kind: "comment", text: p.toks[p.pos - 1]!.value }; }
  const core = parseCore(p, losses, scope);
  if (!core) return null;
  // modifier if/unless/while/until (same line only — newline ends a statement)
  const m = p.peek();
  if (["if", "unless", "while", "until"].includes(m.value) && sameLine(p, m) &&
      !["if", "while", "forEach", "forRange", "forC"].includes(core.kind)) {
    p.next();
    const raw = p.parseExpr();
    const cond = (m.value === "unless" || m.value === "until")
      ? { kind: "unary", op: "!", expr: raw } as Expr : raw;
    p.match(";");
    return (m.value === "while" || m.value === "until")
      ? { kind: "while", cond, body: [core] }
      : { kind: "if", cond, then: [core] };
  }
  p.match(";");
  return core;
}

let multiSeq = 0;
function parseCore(p: Parser, losses: Losses, scope: Set<string>): Stmt | null {
  const t = p.peek();
  if (t.value === "if" || t.value === "unless" || t.value === "elsif") return parseIf(p, losses, scope);
  if (t.value === "while" || t.value === "until") {
    p.next();
    const raw = p.parseExpr();
    const cond = t.value === "until" ? { kind: "unary", op: "!", expr: raw } as Expr : raw;
    p.match("do");
    const body = parseBlock(p, losses, scope);
    p.expect("end");
    return { kind: "while", cond, body };
  }
  if (t.value === "for") {
    p.next();
    const name = p.ident();
    if (p.match(",")) { p.ident(); losses.t1("ruby/for-pair", "second for variable dropped"); }
    p.expect("in");
    const iter = maybeRange(p, p.parseExpr());
    p.match("do");
    const body = parseBlock(p, losses, scope);
    p.expect("end");
    scope.add(name);
    return isRangeCall(iter)
      ? { kind: "forRange", name, from: iter.args[0]!, to: iter.args[1]!, body }
      : { kind: "forEach", name, iter, body };
  }
  if (t.value === "begin") {
    p.next();
    const body = parseBlock(p, losses, scope);
    let finallyBody: Stmt[] | undefined;
    const catches: { name?: string; type?: string; body: Stmt[] }[] = [];
    while (["rescue", "else", "ensure"].includes(p.peek().value)) {
      const kw = p.next().value;
      const lineToks: string[] = [];
      while (sameLine(p, p.peek()) && !p.is(";") && !BLOCK_STOPS.includes(p.peek().value))
        lineToks.push(p.next().value);
      const section = parseBlock(p, losses, scope);
      if (kw === "rescue") {
        const arrow = lineToks.indexOf("=>");
        const types = lineToks.filter((x) => /^[A-Z]/.test(x));
        const cname = arrow >= 0 ? lineToks[arrow + 1] : undefined;
        for (const ty of types.length ? types : [undefined])
          catches.push({ name: cname, type: ty, body: section });
      } else if (kw === "ensure") finallyBody = section;
      else body.push(...section);
    }
    p.expect("end");
    const first = catches[0];
    return { kind: "try", body, catchName: first?.name, catchType: first?.type,
      catchBody: first?.body, catches: catches.length > 1 ? catches : undefined,
      finallyBody };
  }
  if (t.value === "case") {
    p.next();
    const subject = p.is("when") || !sameLine(p, p.peek()) ? undefined : p.parseExpr();
    p.skipSemis();
    const branches: { cond: Expr; body: Stmt[] }[] = [];
    let els: Stmt[] | undefined;
    while (p.match("when")) {
      const values = parseArgList(p, losses, scope);
      p.match("then");
      const body = parseBlock(p, losses, scope);
      const cond = values
        .map((v) => subject ? { kind: "binary", op: "==", left: subject, right: v } as Expr : v)
        .reduce((a, b) => ({ kind: "binary", op: "||", left: a, right: b }) as Expr);
      branches.push({ cond, body });
      p.skipSemis();
    }
    if (p.match("else")) els = parseBlock(p, losses, scope);
    p.expect("end");
    let out: Stmt[] | undefined = els;
    for (let i = branches.length - 1; i >= 0; i--)
      out = [{ kind: "if", cond: branches[i]!.cond, then: branches[i]!.body, else: out }];
    return out?.[0] ?? { kind: "comment", text: "slop: empty ruby case" };
  }
  if (t.value === "def") {
    const m = parseMethod(p, losses);
    scope.add(m.name);
    return { kind: "let", name: m.name, mutable: false, init: { kind: "lambda", params: m.params, body: m.body } };
  }
  if (t.value === "class" || t.value === "module") {
    const decls = parseClassDecl(p, losses);
    losses.t1("ruby/nested-type", "type declared inside a block kept as marker declaration");
    return decls[0] ? { kind: "expr", expr: declToMarker(decls[0]) }
      : { kind: "comment", text: "slop: ruby nested type declaration" };
  }
  if (t.value === "return") {
    p.next();
    if (!argStart(p.peek()) || !sameLine(p, p.peek())) return { kind: "return" };
    let v = maybeCommand(p, losses, scope, maybeRange(p, p.parseExpr()));
    if (isBlockStart(p)) {
      const r = applyBlock(p, losses, scope, v);
      if (r.kind !== "forEach" && r.kind !== "forRange") v = r as Expr;
    }
    return { kind: "return", value: v };
  }
  if (t.value === "break" || t.value === "next") {
    p.next();
    if (argStart(p.peek()) && sameLine(p, p.peek())) { p.parseExpr(); losses.t1(`ruby/${t.value}-value`, `${t.value} value dropped`); }
    return { kind: t.value === "next" ? "continue" : "break" };
  }
  if (["puts", "print", "p", "pp", "raise"].includes(t.value) && p.peek(1).value !== "(" &&
      !["=", "+=", "-=", "*=", "/=", ",", "."].includes(p.peek(1).value)) {
    p.next();
    const args = argStart(p.peek()) && sameLine(p, p.peek()) ? parseArgList(p, losses, scope) : [];
    if (t.value === "raise") return { kind: "throw", value: args[0] };
    return { kind: "expr", expr: { kind: "call", callee: { kind: "name", name: "print" }, args } };
  }
  if (["attr_accessor", "attr_reader", "attr_writer"].includes(t.value)) {
    const line = t.span.line;
    while (!p.eof() && p.peek().span.line === line && !p.is(";")) p.next();
    return { kind: "comment", text: `slop: ruby ${t.value} outside class` };
  }
  // multiple assignment: a, b = 1, 2 / a, b = b, a / first, *rest = xs
  if ((t.kind === "ident" || t.value === "@" || t.value === "*") &&
      [",", "="].includes(p.peek(1).value) &&
      (p.peek(1).value === "," || t.value === "*")) {
    const save = p.pos;
    const names: string[] = [];
    let ok = true;
    for (;;) {
      if (p.match("*")) names.push("*" + (p.peek().kind === "ident" ? p.ident() : ""));
      else if (p.match("@")) names.push("@" + p.ident());
      else if (p.peek().kind === "ident") names.push(p.next().value);
      else { ok = false; break; }
      if (!p.match(",")) break;
      if (p.is("=")) break; // trailing comma: a, = xs
    }
    if (ok && names.length > 1 || ok && names[0]?.startsWith("*")) {
      if (p.match("=")) {
        const values = parseArgList(p, losses, scope);
        // RHS evaluated once into a temp first: swap-safe, splat-aware
        const tmp = `__ma${multiSeq++}`;
        const rhs: Expr = values.length === 1 && !isSpread(values[0]!)
          ? values[0]! : { kind: "array", items: values };
        const stmts: Stmt[] = [{ kind: "let", name: tmp, mutable: false, init: rhs }];
        names.forEach((n, i) => {
          if (!n || n === "*") return;
          const starred = n.startsWith("*");
          const clean = starred ? n.slice(1) : n;
          const after = names.length - 1 - i;
          const value: Expr = starred
            ? { kind: "call", callee: { kind: "name", name: "slice" },
                args: [{ kind: "name", name: tmp }, { kind: "int", value: i },
                  after > 0
                    ? { kind: "binary", op: "-",
                        left: { kind: "call", callee: { kind: "name", name: "len" },
                          args: [{ kind: "name", name: tmp }] },
                        right: { kind: "int", value: after } }
                    : { kind: "null" }] }
            : { kind: "index", object: { kind: "name", name: tmp },
                index: names.some((x, j) => x.startsWith("*") && j < i)
                  ? { kind: "binary", op: "-",
                      left: { kind: "call", callee: { kind: "name", name: "len" },
                        args: [{ kind: "name", name: tmp }] },
                      right: { kind: "int", value: names.length - i } }
                  : { kind: "int", value: i } };
          if (clean.startsWith("@")) {
            stmts.push({ kind: "assign",
              target: { kind: "member", object: { kind: "name", name: "this" },
                name: clean.slice(1) }, op: "=", value });
          } else {
            const fresh = !scope.has(clean); scope.add(clean);
            stmts.push(fresh ? { kind: "let", name: clean, mutable: true, init: value }
                             : { kind: "assign", target: { kind: "name", name: clean }, op: "=", value });
          }
        });
        return { kind: "if", cond: { kind: "bool", value: true }, then: stmts };
      }
    }
    p.pos = save;
  }
  let e = maybeRange(p, p.parseExpr());
  if (["=", "+=", "-=", "*=", "/=", "%=", "||=", "&&="].includes(p.peek().value)) {
    const op = p.next().value;
    let value = maybeRange(p, p.parseExpr());
    {
      const r = applyChain(p, losses, scope, value);
      if (r.kind === "forEach" || r.kind === "forRange") return r;
      value = r as Expr;
    }
    if (op === "||=" || op === "&&=")
      return { kind: "assign", target: e, op: "=", value: { kind: "binary", op: op.slice(0, 2), left: e, right: value } };
    if (op === "=" && e.kind === "name" && !scope.has(e.name)) {
      scope.add(e.name);
      return { kind: "let", name: e.name, mutable: true, init: value };
    }
    if (e.kind === "name") scope.add(e.name);
    return { kind: "assign", target: e, op, value };
  }
  if (p.match("<<")) {
    const value = p.parseExpr();
    const appended = value.kind === "string" || value.kind === "interp" ? value : { kind: "array", items: [value] } as Expr;
    return { kind: "assign", target: e, op: "=", value: { kind: "binary", op: "+", left: e, right: appended } };
  }
  {
    const r = applyChain(p, losses, scope, e);
    if (r.kind === "forEach" || r.kind === "forRange") return r;
    e = r as Expr;
  }
  if (e.kind === "binary" && (e.op === "+=" || e.op === "-="))
    return { kind: "assign", target: e.left, op: e.op, value: e.right };
  return { kind: "expr", expr: e };
}


/** Apply chained blocks/members: xs.map { }.select { }, x.foo { }.bar */
function applyChain(p: Parser, losses: Losses, scope: Set<string>, e: Expr): Stmt | Expr {
  for (;;) {
    if (isBlockStart(p)) {
      const r = applyBlock(p, losses, scope, e);
      if (r.kind === "forEach" || r.kind === "forRange") return r;
      e = r as Expr;
    } else {
      e = maybeCommand(p, losses, scope, e);
      if (isBlockStart(p)) continue;
    }
    if (p.is(".") && p.peek(1).kind === "ident") {
      p.next();
      e = { kind: "member", object: e, name: p.ident() };
      if (p.is("(")) {
        p.next();
        const args = p.is(")") ? [] : parseArgList(p, losses, scope);
        p.expect(")");
        e = { kind: "call", callee: e, args };
      }
      continue;
    }
    break;
  }
  return e;
}

function makeParser(source: string, losses: Losses): Parser {
  const p = new Parser(rubyToks(source, losses), "ruby"); p.postfixSameLine = true;
  p.keywords = {
    true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    nil: { kind: "null" }, self: { kind: "name", name: "this" },
  };
  p.opMap = { and: "&&", or: "||", "===": "==" };
  p.ternary = true; p.bitwise = true; p.bitwiseHigh = true;
  p.primaryHook = (pp) => {
    const t = pp.peek();
    if (t.kind === "str" && t.value.includes("#")) { pp.next(); return interpFromString(t.value, losses); }
    if (pp.is("@")) {
      pp.next(); pp.match("@");
      return { kind: "member", object: { kind: "name", name: "this" }, name: pp.ident() };
    }
    if (t.kind === "ident" && t.value.startsWith("$"))
      return { kind: "name", name: pp.next().value.replace(/^\$+/, "") };
    if (pp.is(":") && (pp.peek(1).kind === "ident" || pp.peek(1).kind === "str")) {
      pp.next();
      return { kind: "string", value: pp.next().value }; // symbol -> string
    }
    if (pp.is(".") && pp.peek(1).kind === "ident") { pp.next(); return { kind: "name", name: pp.ident() }; } // ::Foo
    if (pp.is("->")) {
      pp.next();
      const params = pp.is("(") ? parseParenParams(pp, losses) : [];
      const { body } = parseRubyBlock(pp, losses, new Set(params.map((x) => x.name)));
      const single = body.length === 1 && body[0]!.kind === "expr"
        ? (body[0] as Extract<Stmt, { kind: "expr" }>).expr : body;
      return { kind: "lambda", params, body: single };
    }
    if ((pp.is("lambda") || pp.is("proc")) && ["{", "do", "("].includes(pp.peek(1).value)) {
      pp.next();
      const params = pp.is("(") ? parseParenParams(pp, losses) : [];
      const block = parseRubyBlock(pp, losses, new Set(params.map((x) => x.name)));
      return { kind: "lambda", params: params.length ? params : block.params, body: block.body };
    }
    if (pp.is("yield")) {
      pp.next();
      let args: Expr[] = [];
      if (pp.is("(")) {
        pp.next();
        if (!pp.is(")")) args = parseArgList(pp, losses, new Set());
        pp.expect(")");
      } else if (argStart(pp.peek()) && sameLine(pp, pp.peek())) args = parseArgList(pp, losses, new Set());
      return { kind: "call", callee: { kind: "name", name: "yield" }, args };
    }
    if (pp.is("(")) { // range lookahead: (a..b) / (a...b)
      const save = pp.pos;
      try {
        pp.next();
        const from = pp.parseExpr();
        if (pp.is("..") || pp.is("...")) {
          const inclusive = pp.next().value === "..";
          const to = pp.parseExpr();
          pp.expect(")");
          return rangeCall(from, to, inclusive);
        }
      } catch { /* not a range */ }
      pp.pos = save;
      return null;
    }
    if (pp.is("&") && pp.peek(1).value === ":" && pp.peek(2).kind === "ident") { // &:to_s
      pp.next(); pp.next();
      const method = pp.next().value;
      return { kind: "lambda", params: [{ name: "_" }],
        body: { kind: "call", callee: { kind: "member", object: { kind: "name", name: "_" }, name: method }, args: [] } };
    }
    if (pp.is("&") && pp.peek(1).kind === "ident") { pp.next(); return { kind: "name", name: pp.next().value }; }
    if (pp.is("*") || pp.is("**")) { pp.next(); losses.t1("ruby/splat", "splat argument flattened"); return pp.parseUnary(); }
    // keyword argument: foo(name: 1) -> map entry arg
    if (t.kind === "ident" && !KEYWORDS.includes(t.value) && pp.peek(1).value === ":" &&
        ["(", ",", "["].includes(pp.toks[pp.pos - 1]?.value ?? "")) {
      const key = pp.next().value; pp.expect(":");
      return { kind: "map", entries: [{ key: { kind: "string", value: key }, value: pp.parseExpr() }] };
    }
    if (pp.is("{")) {
      pp.next();
      const entries: { key: Expr; value: Expr }[] = [];
      if (!pp.match("}")) {
        for (;;) {
          if (pp.match("**")) {
            entries.push({ key: { kind: "string", value: "__spread" }, value: pp.parseExpr() });
            losses.t1("ruby/hash-spread", "hash **spread lowered to __spread entry");
          } else if (pp.peek().kind === "ident" && pp.peek(1).value === ":") {
            const key = pp.next().value; pp.expect(":");
            const value = pp.is(",") || pp.is("}") ? { kind: "name", name: key } as Expr : pp.parseExpr();
            entries.push({ key: { kind: "string", value: key }, value });
          } else {
            const key = pp.parseExpr();
            if (!pp.match("=>")) pp.expect(":");
            entries.push({ key, value: pp.parseExpr() });
          }
          if (pp.match(",")) { if (pp.is("}")) break; continue; }
          break;
        }
        pp.expect("}");
      }
      return { kind: "map", entries };
    }
    return null;
  };
  return p;
}

/** Foo.new -> Foo(...); xs.length/size -> len(xs). */
function transform<T>(node: T): T {
  if (Array.isArray(node)) return node.map((n) => transform(n)) as T;
  if (node && typeof node === "object") {
    const o = { ...(node as Record<string, unknown>) };
    if (o.kind === "call") {
      const callee = o.callee as Expr;
      if (callee.kind === "member" && callee.name === "new")
        return { kind: "new", callee: transform(callee.object),
          args: (o.args as unknown[]).map((a) => transform(a)) } as T;
    }
    if (o.kind === "member" && (o.name === "length" || o.name === "size") &&
        !((o.object as Expr).kind === "name" && (o.object as Extract<Expr, { kind: "name" }>).name === "this"))
      return { kind: "call", callee: { kind: "name", name: "len" }, args: [transform(o.object)] } as T;
    for (const k of Object.keys(o)) o[k] = transform(o[k]);
    return o as T;
  }
  return node;
}

// ---- emit ----

const escLit = (s: string) =>
  s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/#\{/g, "\\#{");
const simple = (e: Expr) =>
  ["name", "member", "index", "array", "string", "interp", "int", "float"].includes(e.kind);

function expr(e: Expr, losses: Losses): string {
  const self = (x: Expr) => expr(x, losses);
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "bool": return e.value ? "true" : "false";
    case "string": return `"${escLit(e.value)}"`;
    case "null": return "nil";
    case "name": return e.name === "this" ? "self" : e.name;
    case "interp":
      return '"' + e.parts.map((x) => typeof x === "string" ? escLit(x) : "#{" + self(x) + "}").join("") + '"';
    case "array": return `[${e.items.map((i) => isSpread(i) ? `*${self(spreadArg(i))}` : self(i)).join(", ")}]`;
    case "map":
      return e.entries.length
        ? `{${e.entries.map(({ key, value }) => isSpreadEntry({ key, value })
            ? `**${self(value)}`
            : key.kind === "string" && /^[A-Za-z_]\w*$/.test(key.value)
              ? `${key.value}: ${self(value)}` : `${self(key)} => ${self(value)}`).join(", ")}}`
        : "{}";
    case "ternary": return `(${self(e.cond)} ? ${self(e.then)} : ${self(e.else)})`;
    case "binary": {
      if (e.op === "??") return `(!${self(e.left)}.nil? ? ${self(e.left)} : ${self(e.right)})`;
      if (e.op === "in") return `${self(e.right)}.include?(${self(e.left)})`;
      if (e.op === "not in") return `!${self(e.right)}.include?(${self(e.left)})`;
      if (e.op === "is") return `(${self(e.left)} == ${self(e.right)})`;
      if (e.op === "is not") return `(${self(e.left)} != ${self(e.right)})`;
      if (e.op === ":=") return `(${self(e.left)} = ${self(e.right)})`;
      if (e.op === ">>>") return `((((${self(e.left)} % 4294967296) + 4294967296) % 4294967296) >> (${self(e.right)} % 32))`;
      if (["post++", "post--", "pre++", "pre--"].includes(e.op)) {
        losses.t1("ruby/incdec", "++/-- lowered to +=/-= 1; old-value semantics lost");
        return `(${self(e.left)} ${e.op.endsWith("++") ? "+=" : "-="} 1)`;
      }
      const op = e.op === "//" || e.op === "mod" ? (e.op === "mod" ? "%" : "/") : e.op;
      return `(${self(e.left)} ${op} ${self(e.right)})`;
    }
    case "unary": return `${e.op}${self(e.expr)}`;
    case "call": {
      const args = e.args.map(self);
      if (e.callee.kind === "name") {
        const recv = (suffix: string) => {
          const a = e.args[0];
          return a ? `${simple(a) ? self(a) : `(${self(a)})`}${suffix}` : `nil${suffix}`;
        };
        switch (e.callee.name) {
          case "print": return `puts(${args.join(", ")})`;
          case "len": return recv(".length");
          case "str": return recv(".to_s");
          case "int": return recv(".to_i");
          case "float": return recv(".to_f");
          case "bool": return `(!!${args[0] ?? "nil"})`;
          case "throw": return `raise ${args[0] ?? '"error"'}`;
          case "range": return `(${args[0] ?? "0"}...${args[1] ?? "0"})`;
          case "__at": return `${args[0]}[${args[1]}]`;
          case "__get": return `${args[0]}[${args[1]}]`;
          case "__has": return `${args[0]}.key?(${args[1]})`;
          case "__repeat": return `(${args[0]} * [${args[1]}, 0].max)`;
          case "__append": return `(${args[0]} + [${args.slice(1).join(", ")}])`;
          case "__arrayOf": return `Array.new(${args[0]}) { ${args[1]} }`;
          case "__chars": return `${args[0]}.chars`;
          case "__truncDiv": return `((${args[0]} - (${args[0]}).remainder(${args[1]})) / ${args[1]})`;
          default:
            return /^[A-Z]/.test(e.callee.name)
              ? `${e.callee.name}.new(${args.join(", ")})`
              : `${e.callee.name}(${args.join(", ")})`;
        }
      }
      if (e.callee.kind === "lambda") return `(${self(e.callee)}).call(${args.join(", ")})`;
      if (e.callee.kind === "member") {
        const obj = self(e.callee.object), mname = e.callee.name;
        const block = (rb: string) => e.args[0]?.kind === "lambda"
          ? `${obj}.${rb} { |${e.args[0].params.map((x) => x.name).join(", ")}| ${Array.isArray(e.args[0].body) ? e.args[0].body.map((x) => stmt(x, losses)).join("; ") : self(e.args[0].body)} }`
          : `${obj}.${rb}(&${args[0]})`;
        switch (mname) {
          case "map": return block("map");
          case "filter": return block("select");
          case "find": return block("find");
          case "some": return block("any?");
          case "every": return block("all?");
          case "forEach": return block("each");
          case "flatMap": return block("flat_map");
          case "reduce": return e.args.length > 1
            ? `${obj}.inject(${self(e.args[1]!)}) { |${e.args[0]?.kind === "lambda" ? e.args[0].params.map((x) => x.name).join(", ") : "a, b"}| ${e.args[0]?.kind === "lambda" && !Array.isArray(e.args[0].body) ? self(e.args[0].body) : ""} }`
            : block("inject");
          case "getOrDefault": return e.args.length > 1 ? `${obj}.fetch(${args[0]}, ${args[1]})` : `${obj}[${args[0]}]`;
          case "keys": return `${obj}.keys`;
          case "values": return `${obj}.values`;
          case "items": case "entries": return `${obj}.to_a`;
          case "indexOf": return `(${obj}.index(${args[0]}) || -1)`;
          case "repeat": return `(${obj} * ${args[0]})`;
          case "padStart": return `${obj}.rjust(${args[0]}, ${args[1] ?? '" "'})`;
          case "padEnd": return `${obj}.ljust(${args[0]}, ${args[1] ?? '" "'})`;
          case "title": losses.t1("ruby/title", "title emitted as split/map/capitalize/join");
            return `${obj}.split.map(&:capitalize).join(" ")`;
          case "capitalize": return `${obj}.capitalize`;
          case "insert": return `${obj}.insert(${args[0]}, ${args[1]})`;
          case "remove": return `${obj}.delete(${args[0]})`;
          case "extend": return `${obj}.concat(${args[0]})`;
          case "update": return `${obj}.merge!(${args[0]})`;
          case "containsKey": return `${obj}.key?(${args[0]})`;
          case "count": return e.args.length ? `${obj}.count(${args[0]})` : `${obj}.length`;
          case "slice": {
            const from = e.args[0] && e.args[0].kind !== "null" ? self(e.args[0]) : "0";
            const to = e.args[1] && e.args[1].kind !== "null" ? self(e.args[1]) : "";
            return to ? `${obj}[${from}...${to}]` : `${obj}[${from}..]`;
          }
          case "startsWith": return `${obj}.start_with?(${args[0]})`;
          case "endsWith": return `${obj}.end_with?(${args[0]})`;
        }
        if (mname === "sortNumeric") return `(begin; ${obj}.sort!; nil; end)`;
        if (mname === "appendVoid") return `(begin; ${obj}.push(${args.join(", ")}); nil; end)`;
        if (mname === "replaceAll") return `${obj}.gsub(${args[0]}, ${args[1]})`;
        const renames: Record<string, string> = {
          upper: "upcase", lower: "downcase", trim: "strip", append: "push",
          contains: "include?", toString: "to_s",
        };
        const m = renames[mname];
        if (m) return `${obj}.${m}(${args.join(", ")})`;
      }
      if (e.callee.kind === "name" && e.callee.name === "slice" && e.args[0]) {
        const from = e.args[1] && e.args[1].kind !== "null" ? self(e.args[1]) : "0";
        const to = e.args[2] && e.args[2].kind !== "null" ? self(e.args[2]) : "";
        return to ? `${self(e.args[0])}[${from}...${to}]` : `${self(e.args[0])}[${from}..]`;
      }
      return `${self(e.callee)}(${args.join(", ")})`;
    }
    case "member":
      if (e.object.kind === "name" && e.object.name === "this") return `@${e.name}`;
      return `${self(e.object)}${e.optional ? "&." : "."}${e.name}`;
    case "index":
      return e.index.kind === "string" && /^[A-Za-z_]\w*$/.test(e.index.value)
        ? `${self(e.object)}[:${e.index.value}]`
        : `${self(e.object)}[${self(e.index)}]`;
    case "lambda": {
      const params = e.params.map((x) => x.name).join(", ");
      return Array.isArray(e.body)
        ? `->(${params}) { ${e.body.map((s) => stmt(s, losses)).join("; ")} }`
        : `->(${params}) { ${self(e.body)} }`;
    }
    case "new": {
      const name = e.callee.kind === "name" ? e.callee.name : self(e.callee);
      return e.fields?.length
        ? `${name}.new(${e.fields.map((f, i) => `${f}: ${self(e.args[i]!)}`).join(", ")})`
        : `${name}.new(${e.args.map(self).join(", ")})`;
    }
    case "await": losses.t1("ruby/await", "await dropped; Ruby has no async model here"); return self(e.expr);
    case "native": losses.t2(`native/${e.lang}`, "native block cannot emit as Ruby"); return `# slop T2 native ${e.lang}: ${e.source}`;
  }
}

function ifStr(s: Extract<Stmt, { kind: "if" }>, losses: Losses, kw: string): string {
  let out = `${kw} ${expr(s.cond, losses)}\n${indent(stmts(s.then, losses))}`;
  if (s.else?.length === 1 && s.else[0]!.kind === "if")
    out += "\n" + ifStr(s.else[0] as Extract<Stmt, { kind: "if" }>, losses, "elsif");
  else if (s.else) out += `\nelse\n${indent(stmts(s.else, losses))}`;
  return kw === "if" ? out + "\nend" : out;
}

/** Render __class/__interface/__enum markers as Ruby decls. */
function markerDecl(e: Expr, losses: Losses): string | null {
  if (e.kind !== "call" || e.callee.kind !== "name") return null;
  const m = e.callee.name;
  if (!["__class", "__interface", "__enum"].includes(m)) return null;
  const str = (x?: Expr) => x?.kind === "string" ? x.value : "";
  const entries = (x?: Expr) => x?.kind === "map" ? x.entries : [];
  const name = str(e.args[0]);
  if (m === "__enum")
    return `module ${name}\n${entries(e.args[1]).map((en) =>
      `  ${str(en.key)} = ${en.value.kind !== "null" ? expr(en.value, losses) : `:${str(en.key).toLowerCase()}`}`).join("\n")}\nend`;
  if (m === "__interface") {
    const members = entries(e.args[3]).flatMap((en) => en.value.kind === "lambda"
      ? [`  def ${str(en.key)}(${en.value.params.map((x) => x.name).join(", ")})\n    raise NotImplementedError\n  end`] : []);
    return `module ${name}\n${members.join("\n\n")}\nend`;
  }
  const fields = entries(e.args[3]).map((en) => str(en.key));
  const members = [
    ...(fields.length ? [`  attr_accessor ${fields.map((f) => `:${f}`).join(", ")}`] : []),
    ...entries(e.args[2]).flatMap((en) => {
      if (en.value.kind !== "lambda") return [];
      const lam = en.value, raw = str(en.key);
      const isStatic = raw.startsWith("static:");
      const mname = raw.replace(/^static:/, "");
      return [`  def ${isStatic ? "self." : ""}${mname === "constructor" ? "initialize" : mname}(${lam.params.map((x) => x.name).join(", ")})\n${indent(stmts(Array.isArray(lam.body) ? lam.body : [{ kind: "return", value: lam.body }], losses), 2)}\n  end`];
    }),
  ];
  return `class ${name}${str(e.args[1]) ? ` < ${str(e.args[1])}` : ""}\n${members.join("\n\n")}\nend`;
}

function stmt(s: Stmt, losses: Losses): string {
  switch (s.kind) {
    case "let": return `${s.name} = ${s.init ? expr(s.init, losses) : "nil"}`;
    case "assign": return `${expr(s.target, losses)} ${s.op} ${expr(s.value, losses)}`;
    case "return": return `return${s.value ? " " + expr(s.value, losses) : ""}`;
    case "expr": {
      const marker = markerDecl(s.expr, losses);
      if (marker) return marker;
      if (s.expr.kind === "lambda" && s.expr.name)
        return `def ${s.expr.name}(${s.expr.params.map((x) => x.name).join(", ")})\n${indent(stmts(Array.isArray(s.expr.body) ? s.expr.body : [{ kind: "return", value: s.expr.body }], losses))}\nend`;
      if (s.expr.kind === "call" && s.expr.callee.kind === "name" && s.expr.callee.name === "print") {
        const args = s.expr.args.map((a) => expr(a, losses));
        if (!args.length) return "puts";
        if (args.length === 1) return `puts ${args[0]}`;
        return `puts "${args.map((a) => "#{" + a + "}").join(" ")}"`;
      }
      return expr(s.expr, losses);
    }
    case "if": return ifStr(s, losses, "if");
    case "while": return `while ${expr(s.cond, losses)}\n${indent(stmts(s.body, losses))}\nend`;
    case "forRange":
      return `(${expr(s.from, losses)}${s.inclusive ? ".." : "..."}${expr(s.to, losses)}).each do |${s.name}|\n${indent(stmts(s.body, losses))}\nend`;
    case "forEach":
      if (s.keyName && s.keyKind === "index")
        return `${expr(s.iter, losses)}.each_with_index do |${s.name}, ${s.keyName}|\n${indent(stmts(s.body, losses))}\nend`;
      if (s.keyName)
        return `${expr(s.iter, losses)}.each do |${s.keyName}, ${s.name}|\n${indent(stmts(s.body, losses))}\nend`;
      if (s.keyKind === "key")
        return `${expr(s.iter, losses)}.each_key do |${s.name}|\n${indent(stmts(s.body, losses))}\nend`;
      return `${expr(s.iter, losses)}.each do |${s.name}|\n${indent(stmts(s.body, losses))}\nend`;
    case "forC": {
      const init = s.init ? stmt(s.init, losses) + "\n" : "";
      const step = s.step ? "\n" + indent(stmt(s.step, losses)) : "";
      return `${init}while ${s.cond ? expr(s.cond, losses) : "true"}\n${indent(stmts(s.body, losses))}${step}\nend`;
    }
    case "try": {
      const clauses = s.catches?.length ? s.catches
        : s.catchBody ? [{ name: s.catchName, type: s.catchType, body: s.catchBody }] : [];
      return `begin\n${indent(stmts(s.body, losses))}` +
        clauses.map((c) => `\nrescue${c.type ? ` ${c.type}` : ""}${c.name ? ` => ${c.name}` : ""}\n${indent(stmts(c.body, losses))}`).join("") +
        (s.finallyBody ? `\nensure\n${indent(stmts(s.finallyBody, losses))}` : "") + "\nend";
    }
    case "throw": return `raise ${s.value ? expr(s.value, losses) : '"error"'}`;
    case "break": return "break";
    case "continue": return "next";
    case "comment": return `# ${s.text}`;
    case "native": losses.t2(`native/${s.lang}`, "native block cannot emit as Ruby"); return `# slop T2 native ${s.lang}: ${s.source}`;
  }
}
const stmts = (ss: Stmt[], losses: Losses) => ss.map((s) => stmt(s, losses)).join("\n");

export const ruby = definePreset({
  schema: "slop.preset/1", id: "lang/ruby", name: "Ruby", extensions: ["rb"],
  semantics: { intOverflow: "bigint", division: "floor", truthiness: "python", null: "nil", string: "utf8", async: "none", memory: "gc" },
  liftCalls: { puts: "print", p: "print", raise: "throw" },
  emitCalls: { print: "puts", throw: "raise" },
  lift(source) {
    const losses = new Losses();
    const p = makeParser(preprocess(source), losses);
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
      const t = p.peek();
      if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
      if (p.is("require") || p.is("require_relative")) {
        p.next();
        const e = p.is("(") ? (p.next(), p.parseExpr()) : p.parseExpr();
        if (p.is(")")) p.next();
        decls.push({ kind: "import", source: e.kind === "string" ? e.value : e.kind === "name" ? e.name : "unknown" });
        continue;
      }
      if (p.is("class") || p.is("module")) { decls.push(...parseClassDecl(p, losses)); continue; }
      if (p.is("def")) {
        const m = parseMethod(p, losses);
        decls.push({ kind: "fn", name: m.name, params: m.params, body: m.body, exported: true });
        continue;
      }
      // Point = Struct.new(:x, :y)
      if (t.kind === "ident" && /^[A-Z]/.test(t.value) && p.peek(1).value === "=" &&
          p.peek(2).value === "Struct" && p.peek(3).value === "." && p.peek(4).value === "new") {
        const name = p.next().value;
        p.next(); p.next(); p.next(); p.next();
        const fields: { name: string }[] = [];
        if (p.match("(")) {
          while (!p.is(")") && !p.eof()) {
            if (p.match(":")) fields.push({ name: p.ident() });
            else if (p.peek().kind === "str") fields.push({ name: p.next().value });
            else p.next();
            p.match(",");
          }
          p.expect(")");
        }
        decls.push({ kind: "struct", name, fields, exported: true });
        continue;
      }
      if (t.kind === "ident" && /^[A-Z][A-Z0-9_]*$/.test(t.value) && p.peek(1).value === "=") {
        const name = p.next().value; p.next();
        decls.push({ kind: "const", name, value: p.parseExpr(), exported: true });
        continue;
      }
      const s = parseStmt(p, losses, scope);
      if (s) pushMain(s);
    }
    const module = canonicalizeMethods(renameCalls<Module>(transform<Module>({ decls }),
      { puts: "print", p: "print", raise: "throw" }),
      { include: "contains", "include?": "contains" });
    return { module, losses };
  },
  emit(module) {
    const losses = new Losses();
    const out: string[] = [];
    for (const d of module.decls) {
      switch (d.kind) {
        case "import":
          out.push(`require ${JSON.stringify(d.source)}${d.names?.length ? ` # ${d.names.join(", ")}` : ""}`);
          break;
        case "fn": {
          if (d.name === "_main") { out.push(stmts(d.body, losses)); break; }
          if (d.async) losses.t1("ruby/async", "async fn emitted as plain def");
          const params = d.params.map((x) => `${x.name}${x.default ? ` = ${expr(x.default, losses)}` : ""}`).join(", ");
          out.push(d.body.length
            ? `def ${d.name}(${params})\n${indent(stmts(d.body, losses))}\nend`
            : `def ${d.name}(${params})\nend`);
          break;
        }
        case "struct": {
          if (!d.fields.length) { out.push(`class ${d.name}\nend`); break; }
          const names = d.fields.map((f) => f.name);
          out.push(
            `class ${d.name}\n` +
            `  attr_accessor ${names.map((n) => `:${n}`).join(", ")}\n\n` +
            `  def initialize(${names.join(", ")})\n` +
            names.map((n) => `    @${n} = ${n}`).join("\n") +
            `\n  end\nend`);
          break;
        }
        case "class": {
          if (isInterfaceClass(d)) {
            const members = d.methods.map((m) =>
              `  def ${m.name}(${m.params.map((x) => x.name).join(", ")})\n    raise NotImplementedError\n  end`);
            out.push(`module ${d.name}\n${members.join("\n\n")}\nend`);
            break;
          }
          if (d.methods.some((m) => m.async))
            losses.t1("ruby/async", "async method emitted as plain def");
          const names = d.fields.map((f) => f.name);
          const members = [
            ...(names.length ? [`  attr_accessor ${names.map((n) => `:${n}`).join(", ")}`] : []),
            ...d.methods.map((m) => {
              const params = m.params.map((x) => `${x.name}${x.default ? ` = ${expr(x.default, losses)}` : ""}`).join(", ");
              return `  def ${m.static ? "self." : ""}${m.isConstructor ? "initialize" : m.name}(${params})\n${indent(stmts(m.body, losses), 2)}\n  end`;
            }),
          ];
          out.push(`class ${d.name}${d.extends ? ` < ${d.extends}` : ""}\n${members.join("\n\n")}\nend`);
          break;
        }
        case "enum":
          out.push(`module ${d.name}\n${d.variants.map((v) => `  ${v} = :${v.toLowerCase()}`).join("\n")}\nend`);
          break;
        case "const": out.push(`${d.name} = ${expr(d.value, losses)}`); break;
        case "alias": out.push(`# type ${d.name}`); break;
        case "comment": out.push(`# ${d.text}`); break;
        case "native": losses.t2(`native/${d.lang}`, "native block cannot emit as Ruby"); out.push(`# slop T2 native ${d.lang}: ${d.source}`); break;
      }
    }
    return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
  },
});

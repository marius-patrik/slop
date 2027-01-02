import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt} from "../ir";
import { Losses } from "../loss";
import { lex, Parser, type Tok } from "../parse";
import { definePreset } from "../preset";
import { indent, renameCalls } from "../emit";

// Elixir preset. defmodule flattened (defstruct -> struct, def -> fn),
// IO.puts -> print, atoms -> strings, tuples -> arrays, keyword lists and
// maps -> IR map, pipe |> inserted as first argument, <> -> +.
// Truthiness: only nil/false falsy ("python" closest in schema).
// Pattern-matching clauses, guards, macros, processes: T2, never dropped.

function preprocess(src: string, losses: Losses): string {
  // heredocs -> quoted strings
  src = src.replace(/"""([\s\S]*?)"""/g, (_m, body: string) => JSON.stringify(body));
  let out = "", i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) { if (src[j] === "\\") j++; j++; }
      out += src.slice(i, j + 1); i = j + 1; continue;
    }
    if (c === "#") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (src.startsWith("\\\\", i)) { out += " __slop_default__ "; i += 2; continue; }
    if (c === "?" && /[A-Za-z0-9]/.test(src[i + 1] ?? "") &&
        !/[A-Za-z0-9_]/.test(src[i - 1] ?? " ")) {
      out += String(src.charCodeAt(i + 1)); i += 2; continue; // ?a char literal
    }
    out += c; i++;
  }
  if (/\b(defmacro|defmacrop|quote|unquote)\b/.test(out))
    losses.t2("elixir/macro", "macros/quote are native-only");
  if (/\b(spawn|spawn_link|receive|send)\s*\(|\bGenServer\b|\bAgent\s*\./.test(out))
    losses.t2("elixir/process", "processes/OTP are native-only in this subset");
  if (/(^|[^&])&(\(|[A-Za-z_][\w.]*\/\d)/.test(out))
    losses.t2("elixir/capture", "function capture &... is native-only");
  if (/~\w[\(\[\{\/<|]/.test(out))
    losses.t2("elixir/sigil", "sigils are native-only in this subset");
  return out;
}

function exToks(src: string, losses: Losses): Tok[] {
  const raw = lex(src);
  const out: Tok[] = [];
  let concatNoted = false;
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i]!, n = raw[i + 1];
    const adj = n && n.span.start === t.span.end;
    if (adj && t.value === "<" && n!.value === ">") {
      if (!concatNoted) { concatNoted = true; losses.t1("elixir/concat", "<> concat lowered to +"); }
      out.push({ ...t, value: "+", span: { ...t.span, end: n!.span.end } }); i++; continue;
    }
    if (adj && t.value === "|" && n!.value === ">") {
      out.push({ ...t, value: "|>", span: { ...t.span, end: n!.span.end } }); i++; continue;
    }
    if (adj && t.value === "<" && n!.value === "-") {
      out.push({ ...t, value: "<-", span: { ...t.span, end: n!.span.end } }); i++; continue;
    }
    if (t.value === "===") { losses.t1("elixir/strict-eq", "=== lowered to =="); out.push({ ...t, value: "==" }); continue; }
    if (adj && t.value === "!=" && n!.value === "=") {
      losses.t1("elixir/strict-eq", "!== lowered to !=");
      out.push({ ...t, value: "!=", span: { ...t.span, end: n!.span.end } }); i++; continue;
    }
    if (adj && t.value === "=" && n!.value === "~") {
      losses.t1("elixir/match-op", "=~ lowered to ==");
      out.push({ ...t, value: "==", span: { ...t.span, end: n!.span.end } }); i++; continue;
    }
    out.push(t);
  }
  return out;
}

const BLOCK_STOPS = ["end", "else", "rescue", "catch", "after"];
const KW = "\0kw:"; // internal marker for keyword-list entries, stripped in transform

function parseE(p: Parser, losses: Losses, scope: Set<string>): Expr {
  let e = p.parseExpr();
  for (;;) {
    if (p.is("..")) {
      p.next();
      const to = p.parseExpr();
      e = { kind: "call", callee: { kind: "name", name: "range" },
        args: [e, { kind: "binary", op: "+", left: to, right: { kind: "int", value: 1 } }] };
      continue;
    }
    if (p.is("in") && p.peek(1).value !== "do") {
      p.next();
      losses.t1("elixir/in", "in operator kept as IR binary in; some targets lack it");
      e = { kind: "binary", op: "in", left: e, right: p.parseExpr() };
      continue;
    }
    if (p.is("|>")) {
      p.next();
      const callee = p.parseExpr(); // f(args) | Mod.f(args) | f | Mod.f
      if (callee.kind === "call") e = { ...callee, args: [e, ...callee.args] };
      else e = { kind: "call", callee, args: [e] };
      continue;
    }
    return e;
  }
  void scope;
}

function parseParams(p: Parser, losses: Losses): Param[] {
  const params: Param[] = [];
  if (!p.match("(")) return params;
  while (!p.is(")") && !p.eof()) {
    const t = p.peek();
    if (t.kind === "ident" && (p.peek(1).value === "," || p.peek(1).value === ")" ||
        p.peek(1).value === "__slop_default__")) {
      const name = p.next().value;
      let def: Expr | undefined;
      if (p.match("__slop_default__")) def = parseE(p, losses, new Set());
      params.push({ name: name === "_" ? "_arg" : name, default: def });
    } else {
      // pattern / literal / pin parameter: skip to , or ) at depth 0
      losses.t2("elixir/pattern-param", "pattern-matching parameter is native-only");
      let depth = 0;
      while (!p.eof()) {
        const v = p.peek().value;
        if (depth === 0 && (v === "," || v === ")")) break;
        if (["(", "[", "{"].includes(v)) depth++;
        if ([")", "]", "}"].includes(v)) depth--;
        p.next();
      }
      params.push({ name: `arg${params.length}` });
    }
    if (!p.match(",")) break;
  }
  p.expect(")");
  return params;
}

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

/** Implicit return: last bare expression (unless print) becomes return,
 *  recursing into if/cond/case branches in tail position. */
function implicitReturn(body: Stmt[]): Stmt[] {
  const last = body[body.length - 1];
  if (last?.kind === "expr" &&
      !(last.expr.kind === "call" && last.expr.callee.kind === "name" &&
        ["print", "IO"].includes(last.expr.callee.name)))
    body[body.length - 1] = { kind: "return", value: last.expr };
  else if (last?.kind === "if") {
    implicitReturn(last.then);
    if (last.else) implicitReturn(last.else);
  }
  return body;
}

/** True if the upcoming line looks like a cond/case clause header `... ->`. */
function clauseStart(p: Parser): boolean {
  const line = p.peek().span.line;
  let depth = 0;
  for (let i = p.pos; i < p.toks.length; i++) {
    const t = p.toks[i]!;
    if (t.span.line !== line || t.kind === "eof") return false;
    if (["(", "[", "{"].includes(t.value)) depth++;
    if ([")", "]", "}"].includes(t.value)) depth--;
    if (depth === 0 && t.value === "->") return true;
    if (depth === 0 && ["=", "do", "fn"].includes(t.value)) return false;
  }
  return false;
}

function parseClauseBody(p: Parser, losses: Losses, scope: Set<string>): Stmt[] {
  const body: Stmt[] = [];
  for (;;) {
    p.skipSemis();
    if (p.eof() || BLOCK_STOPS.includes(p.peek().value) || clauseStart(p)) break;
    const s = parseStmt(p, losses, scope);
    if (s) body.push(s);
  }
  return body;
}

function skipBalanced(p: Parser) {
  // skip a do/fn ... end construct (current token is do/fn or before it)
  let depth = 0;
  while (!p.eof()) {
    const v = p.next().value;
    if (v === "do" || v === "fn") depth++;
    if (v === "end") { depth--; if (depth <= 0) return; }
  }
}

function parseIf(p: Parser, losses: Losses, scope: Set<string>): Stmt {
  const kw = p.next().value; // if | unless
  const raw = parseE(p, losses, scope);
  const cond = kw === "unless" ? { kind: "unary", op: "!", expr: raw } as Expr : raw;
  if (p.match(",")) { // if cond, do: a, else: b
    p.expect("do"); p.expect(":");
    const then: Stmt[] = [{ kind: "expr", expr: parseE(p, losses, scope) }];
    let els: Stmt[] | undefined;
    if (p.match(",")) { p.expect("else"); p.expect(":"); els = [{ kind: "expr", expr: parseE(p, losses, scope) }]; }
    return { kind: "if", cond, then, else: els };
  }
  p.expect("do");
  const then = parseBlock(p, losses, scope);
  let els: Stmt[] | undefined;
  if (p.match("else")) els = parseBlock(p, losses, scope);
  p.expect("end");
  return { kind: "if", cond, then, else: els };
}

function parseStmt(p: Parser, losses: Losses, scope: Set<string>): Stmt | null {
  p.skipSemis();
  if (p.eof() || BLOCK_STOPS.includes(p.peek().value)) return null;
  const t = p.peek();
  if (t.value === "if" || t.value === "unless") return parseIf(p, losses, scope);
  if (t.value === "cond") {
    p.next(); p.expect("do");
    const branches: { cond: Expr; body: Stmt[] }[] = [];
    let els: Stmt[] | undefined;
    while (!p.is("end") && !p.eof()) {
      p.skipSemis();
      if (p.is("end")) break;
      const c = parseE(p, losses, scope);
      p.expect("->");
      const body = parseClauseBody(p, losses, scope);
      if (c.kind === "bool" && c.value) els = body; else branches.push({ cond: c, body });
    }
    p.expect("end");
    let out: Stmt[] | undefined = els;
    for (let i = branches.length - 1; i >= 0; i--)
      out = [{ kind: "if", cond: branches[i]!.cond, then: branches[i]!.body, else: out }];
    return out?.[0] ?? { kind: "comment", text: "slop: empty elixir cond" };
  }
  if (t.value === "case") {
    p.next();
    const subject = parseE(p, losses, scope);
    p.expect("do");
    const branches: { cond: Expr; body: Stmt[] }[] = [];
    let els: Stmt[] | undefined;
    while (!p.is("end") && !p.eof()) {
      p.skipSemis();
      if (p.is("end")) break;
      const pat = parseE(p, losses, scope);
      if (p.is("when")) {
        losses.t2("elixir/guard", "case guard is native-only");
        while (!p.is("->") && !p.eof()) p.next();
      }
      p.expect("->");
      const body = parseClauseBody(p, losses, scope);
      if (pat.kind === "name") els = body; // variable / _ catch-all
      else if (["int", "float", "string", "bool", "null"].includes(pat.kind))
        branches.push({ cond: { kind: "binary", op: "==", left: subject, right: pat }, body });
      else {
        losses.t2("elixir/pattern-case", "non-literal case pattern is native-only");
        branches.push({ cond: { kind: "bool", value: false }, body });
      }
    }
    p.expect("end");
    let out: Stmt[] | undefined = els;
    for (let i = branches.length - 1; i >= 0; i--)
      out = [{ kind: "if", cond: branches[i]!.cond, then: branches[i]!.body, else: out }];
    return out?.[0] ?? { kind: "comment", text: "slop: empty elixir case" };
  }
  if (t.value === "for") {
    p.next();
    const name = p.ident();
    if (!p.match("<-")) {
      losses.t2("elixir/comprehension", "comprehension generator pattern is native-only");
      while (!p.is("do") && !p.eof()) p.next();
    }
    const iter = parseE(p, losses, scope);
    let filter: Expr | undefined;
    if (p.match(",")) {
      if (p.is("do")) { /* trailing comma before do: */ }
      else if (p.peek(1).value === ":") { /* do: handled below */ p.pos--; }
      else filter = parseE(p, losses, scope);
    }
    let body: Stmt[];
    if (p.match(",")) {
      p.expect("do"); p.expect(":");
      body = [{ kind: "expr", expr: parseE(p, losses, scope) }];
    } else {
      p.expect("do");
      body = parseBlock(p, losses, new Set([...scope, name]));
      p.expect("end");
    }
    losses.t1("elixir/comprehension", "for comprehension lowered to forEach; collected result and scoping not preserved");
    if (filter) body = [{ kind: "if", cond: filter, then: body }];
    return { kind: "forEach", name, iter, body };
  }
  if (t.value === "with" || t.value === "try") {
    losses.t2(`elixir/${t.value}`, `${t.value} is native-only in this subset`);
    p.next();
    // parse through to matching end, keeping the do-body if present
    let body: Stmt[] = [];
    while (!p.eof() && !p.is("do") && !p.is("end")) p.next();
    if (p.match("do")) { body = parseBlock(p, losses, scope); }
    while (!p.eof() && !p.is("end")) { if (p.is("do")) skipBalanced(p); else p.next(); }
    p.match("end");
    return { kind: "if", cond: { kind: "bool", value: true }, then: body };
  }
  if (t.value === "raise") {
    p.next();
    const args = p.is("(") ? (p.next(), [parseE(p, losses, scope)]) : [parseE(p, losses, scope)];
    if (p.is(")")) p.next();
    return { kind: "expr", expr: { kind: "call", callee: { kind: "name", name: "throw" }, args } };
  }
  const e = parseE(p, losses, scope);
  if (p.is("=")) {
    p.next();
    const value = parseE(p, losses, scope);
    if (e.kind !== "name") {
      losses.t2("elixir/pattern-match", "pattern match assignment is native-only");
      return { kind: "expr", expr: value };
    }
    if (!scope.has(e.name)) {
      scope.add(e.name);
      return { kind: "let", name: e.name, mutable: true, init: value };
    }
    return { kind: "assign", target: e, op: "=", value };
  }
  // Enum.each(xs, fn x -> ... end) -> forEach
  if (e.kind === "call" && e.callee.kind === "member" && e.callee.name === "each" &&
      e.callee.object.kind === "name" && e.callee.object.name === "Enum" &&
      e.args.length === 2 && e.args[1]!.kind === "lambda") {
    const lam = e.args[1] as Extract<Expr, { kind: "lambda" }>;
    const body = Array.isArray(lam.body) ? lam.body : [{ kind: "expr", expr: lam.body } as Stmt];
    return { kind: "forEach", name: lam.params[0]?.name ?? "_", iter: e.args[0]!, body };
  }
  return { kind: "expr", expr: e };
}

function interpFromString(value: string, losses: Losses): Expr {
  const parts: (string | Expr)[] = [];
  let lit = "", i = 0, found = false;
  while (i < value.length) {
    if (value.startsWith("#{", i)) {
      let depth = 1, j = i + 2;
      while (j < value.length && depth > 0) {
        if (value[j] === "{") depth++;
        if (value[j] === "}") { depth--; if (depth === 0) break; }
        j++;
      }
      if (depth === 0) {
        parts.push(lit); lit = ""; found = true;
        const inner = value.slice(i + 2, j);
        try { parts.push(parseE(makeParser(inner, losses), losses, new Set())); }
        catch { parts.push({ kind: "name", name: inner.trim() }); }
        i = j + 1; continue;
      }
    }
    lit += value[i++];
  }
  if (!found) return { kind: "string", value };
  parts.push(lit);
  return { kind: "interp", parts };
}

function makeParser(source: string, losses: Losses): Parser {
  const p = new Parser(exToks(preprocess(source, losses), losses), "elixir");
  p.keywords = {
    true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    nil: { kind: "null" },
  };
  p.opMap = { and: "&&", or: "||" };
  let atomNoted = false, tupleNoted = false;
  p.primaryHook = (pp) => {
    const t = pp.peek();
    if (t.kind === "str" && t.value.includes("#{")) { pp.next(); return interpFromString(t.value, losses); }
    if (pp.is("^")) { // pin
      pp.next(); losses.t2("elixir/pin", "pin operator ^ is native-only");
      return { kind: "name", name: pp.ident() };
    }
    if (pp.is("%") && pp.peek(1).value === "{") { // map %{...}
      pp.next(); pp.next();
      const entries: { key: Expr; value: Expr }[] = [];
      while (!pp.is("}") && !pp.eof()) {
        if (pp.peek().kind === "ident" && pp.peek(1).value === ":") {
          const key = pp.next().value; pp.expect(":");
          entries.push({ key: { kind: "string", value: key }, value: parseE(pp, losses, new Set()) });
        } else {
          const key = parseE(pp, losses, new Set());
          if (pp.match("|")) {
            losses.t1("elixir/map-update", "map update %{m | ...} lowered to __spread entry");
            entries.push({ key: { kind: "string", value: "__spread" }, value: key });
            continue;
          }
          pp.expect("=>");
          entries.push({ key, value: parseE(pp, losses, new Set()) });
        }
        if (!pp.match(",")) break;
      }
      pp.expect("}");
      return { kind: "map", entries };
    }
    if (pp.is("%") && pp.peek(1).kind === "ident") { // struct %Point{...}
      pp.next();
      let name = pp.next().value;
      while (pp.is(".") && pp.peek(1).kind === "ident") { pp.next(); name = pp.next().value; }
      pp.expect("{");
      const entries: { key: Expr; value: Expr }[] = [];
      while (!pp.is("}") && !pp.eof()) {
        const key = pp.ident(); pp.expect(":");
        entries.push({ key: { kind: "string", value: key }, value: parseE(pp, losses, new Set()) });
        if (!pp.match(",")) break;
      }
      pp.expect("}");
      losses.t1("elixir/struct-literal", `%${name}{} lowered to ${name}(map) call`);
      return { kind: "call", callee: { kind: "name", name },
        args: [{ kind: "map", entries }] };
    }
    if (pp.is("{")) { // tuple
      pp.next();
      const items: Expr[] = [];
      while (!pp.is("}") && !pp.eof()) {
        items.push(parseE(pp, losses, new Set()));
        if (!pp.match(",")) break;
      }
      pp.expect("}");
      if (!tupleNoted) { tupleNoted = true; losses.t1("elixir/tuple", "tuple lowered to array"); }
      return { kind: "array", items };
    }
    if (pp.is(":") && (pp.peek(1).kind === "ident" || pp.peek(1).kind === "str")) {
      pp.next();
      if (!atomNoted) { atomNoted = true; losses.t1("elixir/atom", "atom lowered to string"); }
      return { kind: "string", value: pp.next().value };
    }
    if (pp.is("fn")) {
      pp.next();
      const params = pp.is("->") ? [] : parseFnParams(pp, losses);
      pp.expect("->");
      const body = parseClauseBody(pp, losses, new Set(params.map((x) => x.name)));
      if (!pp.is("end")) {
        losses.t2("elixir/multi-clause", "multi-clause fn is native-only");
        let depth = 1;
        while (!pp.eof() && depth > 0) {
          const v = pp.next().value;
          if (v === "do" || v === "fn") depth++;
          if (v === "end") depth--;
        }
      } else pp.next();
      const lb = implicitReturn(body);
      return { kind: "lambda", params,
        body: lb.length === 1 && lb[0]!.kind === "return" && lb[0]!.value ? lb[0]!.value : lb };
    }
    // keyword entry: f(a: 1) / [a: 1]
    if (t.kind === "ident" && pp.peek(1).value === ":" &&
        ["(", ",", "["].includes(pp.toks[pp.pos - 1]?.value ?? "")) {
      const key = pp.next().value; pp.expect(":");
      return { kind: "map", entries: [{ key: { kind: "string", value: KW + key },
        value: parseE(pp, losses, new Set()) }] };
    }
    return null;
  };
  return p;
}

function parseFnParams(p: Parser, losses: Losses): Param[] {
  // fn x, y -> ...  (no parens) or fn (x) -> ...
  if (p.is("(")) return parseParams(p, losses);
  const params: Param[] = [];
  while (!p.is("->") && !p.eof()) {
    if (p.peek().kind === "ident" && (p.peek(1).value === "," || p.peek(1).value === "->"))
      params.push({ name: p.next().value });
    else {
      losses.t2("elixir/pattern-param", "pattern-matching fn parameter is native-only");
      let depth = 0;
      while (!p.eof()) {
        const v = p.peek().value;
        if (depth === 0 && (v === "," || v === "->")) break;
        if (["(", "[", "{"].includes(v)) depth++;
        if ([")", "]", "}"].includes(v)) depth--;
        p.next();
      }
      params.push({ name: `arg${params.length}` });
    }
    if (!p.match(",")) break;
  }
  return params;
}

/** Strip keyword markers, merge keyword args/lists, div/rem -> // and %. */
function transform<T>(node: T): T {
  if (Array.isArray(node)) return node.map((n) => transform(n)) as T;
  if (node && typeof node === "object") {
    const o = { ...(node as Record<string, unknown>) };
    for (const k of Object.keys(o)) o[k] = transform(o[k]);
    if (o.kind === "call") {
      const callee = o.callee as Expr;
      const args = o.args as Expr[];
      if (callee.kind === "name" && (callee.name === "div" || callee.name === "rem") && args.length === 2)
        return { kind: "binary", op: callee.name === "div" ? "//" : "%",
          left: args[0], right: args[1] } as T;
      // merge trailing keyword maps into one map arg
      const isKw = (a: Expr) => a.kind === "map" && a.entries.length > 0 &&
        a.entries.every((en) => en.key.kind === "string" && en.key.value.startsWith(KW));
      if (args.length && isKw(args[args.length - 1]!)) {
        const entries: { key: Expr; value: Expr }[] = [];
        while (args.length && isKw(args[args.length - 1]!))
          entries.unshift(...(args.pop() as Extract<Expr, { kind: "map" }>).entries);
        args.push({ kind: "map", entries });
        o.args = args;
      }
    }
    if (o.kind === "array") {
      const items = o.items as Expr[];
      const isKw = (a: Expr) => a.kind === "map" && a.entries.length === 1 &&
        a.entries[0]!.key.kind === "string" &&
        (a.entries[0]!.key as Extract<Expr, { kind: "string" }>).value.startsWith(KW);
      if (items.length && items.every(isKw))
        return { kind: "map",
          entries: items.flatMap((a) => (a as Extract<Expr, { kind: "map" }>).entries) } as T;
    }
    return o as T;
  }
  return node;
}

/** Final pass: strip keyword-list markers left by transform. */
function stripKw<T>(node: T): T {
  if (Array.isArray(node)) return node.map((n) => stripKw(n)) as T;
  if (node && typeof node === "object") {
    const o = { ...(node as Record<string, unknown>) };
    if (o.kind === "string" && typeof o.value === "string" && o.value.startsWith(KW))
      o.value = o.value.slice(KW.length);
    for (const k of Object.keys(o)) o[k] = stripKw(o[k]);
    return o as T;
  }
  return node;
}

// ---- emit ----

const isStr = (e: Expr) => e.kind === "string" || e.kind === "interp";
const fnName = (n: string) => n.charAt(0).toLowerCase() + n.slice(1);

function expr(e: Expr, losses: Losses): string {
  const self = (x: Expr) => expr(x, losses);
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "bool": return e.value ? "true" : "false";
    case "string": return JSON.stringify(e.value);
    case "null": return "nil";
    case "name": return e.name === "this" ? "self" : fnName(e.name);
    case "interp":
      return '"' + e.parts.map((x) => typeof x === "string"
        ? x.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/#\{/g, "\\#{")
        : "#{" + self(x) + "}").join("") + '"';
    case "array": return `[${e.items.map(self).join(", ")}]`;
    case "map":
      return `%{${e.entries.map(({ key, value }) =>
        key.kind === "string" && /^[a-z_]\w*$/.test(key.value)
          ? `${key.value}: ${self(value)}` : `${self(key)} => ${self(value)}`).join(", ")}}`;
    case "binary": {
      if (e.op === "//") return `div(${self(e.left)}, ${self(e.right)})`;
      if (e.op === "%") return `rem(${self(e.left)}, ${self(e.right)})`;
      if (e.op === "+" && (isStr(e.left) || isStr(e.right)))
        return `(${self(e.left)} <> ${self(e.right)})`;
      return `(${self(e.left)} ${e.op} ${self(e.right)})`;
    }
    case "unary": return e.op === "!" ? `(not ${self(e.expr)})` : `${e.op}${self(e.expr)}`;
    case "call": {
      const args = e.args.map(self);
      if (e.callee.kind === "name") {
        switch (e.callee.name) {
          case "print":
            return args.length <= 1 ? `IO.puts(${args[0] ?? '""'})`
              : `IO.puts("${args.map((a) => "#{" + a + "}").join(" ")}")`;
          case "len": return `length(${args[0] ?? "[]"})`;
          case "str": return `to_string(${args[0] ?? "nil"})`;
          case "int": return `trunc(${args[0] ?? "0"})`;
          case "float": return `(${args[0] ?? "0"} / 1)`;
          case "bool": return `(not not ${args[0] ?? "nil"})`;
          case "throw": return `raise ${args[0] ?? '"error"'}`;
          case "range": return `(${args[0] ?? "0"}..(${args[1] ?? "0"} - 1))`;
          default:
            if (/^[A-Z]/.test(e.callee.name)) {
              const only = e.args[0];
              if (e.args.length === 1 && only?.kind === "map")
                return `%${e.callee.name}{${only.entries.map(({ key, value }) =>
                  `${key.kind === "string" ? key.value : self(key)}: ${self(value)}`).join(", ")}}`;
              losses.t1("elixir/constructor", `${e.callee.name}(...) emitted as ${e.callee.name}.new(...)`);
              return `${e.callee.name}.new(${args.join(", ")})`;
            }
            return `${fnName(e.callee.name)}(${args.join(", ")})`;
        }
      }
      return `${self(e.callee)}(${args.join(", ")})`;
    }
    case "member": return `${self(e.object)}.${e.name}`;
    case "index":
      return e.index.kind === "string"
        ? `${self(e.object)}[${self(e.index)}]`
        : `Enum.at(${self(e.object)}, ${self(e.index)})`;
    case "lambda": {
      const params = e.params.map((x) => x.name).join(", ");
      return Array.isArray(e.body)
        ? `fn ${params} ->\n${indent(stmts(e.body, losses))}\nend`
        : `fn ${params} -> ${self(e.body)} end`;
    }
    case "await": losses.t1("elixir/await", "await dropped; Task model not emitted"); return self(e.expr);
    case "native": losses.t2(`native/${e.lang}`, "native block cannot emit as Elixir"); return `# slop T2 native ${e.lang}: ${e.source}`;
  }
}

function stmt(s: Stmt, losses: Losses): string {
  switch (s.kind) {
    case "let": return `${fnName(s.name)} = ${s.init ? expr(s.init, losses) : "nil"}`;
    case "assign": {
      const target = expr(s.target, losses);
      return s.op === "=" ? `${target} = ${expr(s.value, losses)}`
        : `${target} = ${target} ${s.op[0]} ${expr(s.value, losses)}`;
    }
    case "return": return s.value ? expr(s.value, losses) : "nil";
    case "expr": return expr(s.expr, losses);
    case "if": {
      let out = `if ${expr(s.cond, losses)} do\n${indent(stmts(s.then, losses))}`;
      if (s.else) out += `\nelse\n${indent(stmts(s.else, losses))}`;
      return out + "\nend";
    }
    case "while":
      losses.t2("elixir/while", "Elixir has no while loop; recursion required (immutable bindings)");
      return "# slop T2 elixir/while";
    case "forRange": {
      const to = s.inclusive ? expr(s.to, losses) : `(${expr(s.to, losses)} - 1)`;
      losses.t1("elixir/comprehension", "forRange emitted as comprehension; bindings inside do not escape");
      return `for ${s.name} <- ${expr(s.from, losses)}..${to} do\n${indent(stmts(s.body, losses))}\nend`;
    }
    case "forEach":
      losses.t1("elixir/comprehension", "forEach emitted as comprehension; bindings inside do not escape");
      return `for ${s.name} <- ${expr(s.iter, losses)} do\n${indent(stmts(s.body, losses))}\nend`;
    case "forC":
      losses.t2("elixir/while", "C-style for has no Elixir equivalent; recursion required");
      return "# slop T2 elixir/while";
    case "break": losses.t2("elixir/break", "no break in Elixir comprehensions"); return "# slop T2 elixir/break";
    case "continue": losses.t2("elixir/continue", "no continue in Elixir comprehensions"); return "# slop T2 elixir/continue";
    case "comment": return `# ${s.text}`;
    case "native": losses.t2(`native/${s.lang}`, "native block cannot emit as Elixir"); return `# slop T2 native ${s.lang}: ${s.source}`;
  }
}
const stmts = (ss: Stmt[], losses: Losses) => ss.map((s) => stmt(s, losses)).join("\n");

function hasEarlyReturn(ss: Stmt[]): boolean {
  return ss.some((s, i) =>
    (s.kind === "return" && i < ss.length - 1) ||
    (s.kind === "if" && (hasEarlyReturn(s.then) || (s.else ? hasEarlyReturn(s.else) : false))) ||
    ((s.kind === "while" || s.kind === "forEach" || s.kind === "forRange") && hasEarlyReturn(s.body)));
}

export const elixir = definePreset({
  schema: "slop.preset/1", id: "lang/elixir", name: "Elixir", extensions: ["ex", "exs"],
  semantics: { intOverflow: "bigint", division: "float", truthiness: "python", null: "nil", string: "utf8", async: "goroutine", memory: "gc" },
  liftCalls: { "IO.puts": "print", "IO.inspect": "print", "String.length": "len", length: "len", to_string: "str" },
  emitCalls: { print: "IO.puts", len: "length", str: "to_string" },
  lift(source) {
    const losses = new Losses();
    const p = makeParser(source, losses);
    const decls: Decl[] = [];
    const scope = new Set<string>();
    const seenFns = new Set<string>();
    const pushMain = (s: Stmt) => {
      const prev = decls[decls.length - 1];
      if (prev?.kind === "fn" && prev.name === "_main") prev.body.push(s);
      else decls.push({ kind: "fn", name: "_main", params: [], body: [s] });
    };

    const parseDef = (moduleName?: string): Decl | null => {
      const kw = p.next().value; // def | defp
      let name = p.peek().kind === "ident" ? p.next().value : p.next().value;
      if (p.is(".") && p.peek(1).kind === "ident") { p.next(); name = p.next().value; }
      const params = p.is("(") ? parseParams(p, losses) : [];
      const key = `${moduleName ?? ""}/${name}/${params.length}`;
      const duplicate = seenFns.has(key);
      if (duplicate)
        losses.t2("elixir/multi-clause", `multiple clauses for ${name}/${params.length} are native-only`);
      seenFns.add(key);
      if (p.is("when")) {
        losses.t2("elixir/guard", `guard on ${name} is native-only`);
        while (!p.eof() && !p.is("do") && !(p.is(",") && p.peek(1).value === "do")) p.next();
      }
      let body: Stmt[];
      if (p.match(",")) {
        p.expect("do"); p.expect(":");
        body = implicitReturn([{ kind: "expr", expr: parseE(p, losses, new Set(params.map((x) => x.name))) }]);
      } else if (p.match("do")) {
        body = implicitReturn(parseBlock(p, losses, new Set(params.map((x) => x.name))));
        p.expect("end");
      } else {
        losses.t2("elixir/multi-clause", `function head ${name} without body (multi-clause) is native-only`);
        return null;
      }
      if (duplicate) return null;
      return { kind: "fn", name, params, body, exported: kw === "def" };
    };

    const parseModule = (): Decl[] => {
      p.expect("defmodule");
      let name = p.ident();
      while (p.is(".") && p.peek(1).kind === "ident") { p.next(); name = p.next().value; }
      p.expect("do");
      const out: Decl[] = [];
      let structFields: { name: string }[] | null = null;
      while (!p.eof() && !p.is("end")) {
        p.skipSemis();
        if (p.is("end") || p.eof()) break;
        const t = p.peek();
        if (t.value === "def" || t.value === "defp") {
          const d = parseDef(name);
          if (d) out.push(d);
        } else if (t.value === "defstruct") {
          p.next();
          const e = parseE(p, losses, new Set());
          const norm = stripKw(transform(e));
          structFields = norm.kind === "array"
            ? norm.items.filter((x) => x.kind === "string").map((x) => ({ name: (x as Extract<Expr, { kind: "string" }>).value }))
            : norm.kind === "map"
              ? norm.entries.map((en) => ({ name: en.key.kind === "string" ? en.key.value : "field" }))
              : [];
        } else if (t.value === "defmodule") {
          losses.t1("elixir/nested-module", "nested module flattened");
          out.push(...parseModule());
        } else if (["alias", "import", "use", "require"].includes(t.value)) {
          const what = p.next().value;
          let mod = p.peek().kind === "ident" ? p.next().value : "unknown";
          while (p.is(".") && p.peek(1).kind === "ident") { p.next(); mod += "." + p.next().value; }
          if (p.is(",")) { // options, skip to end of line
            const line = t.span.line;
            while (!p.eof() && p.peek().span.line === line) p.next();
          }
          losses.t1(`elixir/${what}`, `${what} ${mod} lowered to import`);
          out.push({ kind: "import", source: mod });
        } else if (t.value === "@") {
          p.next();
          const attr = p.ident();
          if (["moduledoc", "doc", "spec", "type", "impl", "behaviour", "derive"].includes(attr)) {
            const line = t.span.line;
            while (!p.eof() && p.peek().span.line === line && !BLOCK_STOPS.includes(p.peek().value)) p.next();
            if (attr === "spec" || attr === "type")
              losses.t1(`elixir/${attr}`, `@${attr} dropped (typespecs not in IR)`);
          } else {
            const value = parseE(p, losses, new Set());
            out.push({ kind: "const", name: attr.toUpperCase(), value, exported: true });
          }
        } else if (["defmacro", "defmacrop", "defprotocol", "defimpl", "defrecord"].includes(t.value)) {
          losses.t2(`elixir/${t.value}`, `${t.value} is native-only`);
          const line = t.span.line;
          p.next();
          while (!p.eof() && !p.is("do") && !p.is("end")) p.next();
          if (p.is("do") && p.peek(1).value === ":") {
            while (!p.eof() && p.peek().span.line === line) p.next(); // do: one-liner
          } else if (p.is("do")) skipBalanced(p);
        } else {
          const s = parseStmt(p, losses, new Set());
          if (s) losses.t1("elixir/module-body", `module-level statement in ${name} dropped`);
        }
      }
      p.expect("end");
      if (structFields) out.unshift({ kind: "struct", name, fields: structFields, exported: true });
      else if (out.some((d) => d.kind === "fn"))
        losses.t1("elixir/module", `defmodule ${name} flattened to plain fns`);
      return out;
    };

    while (!p.eof()) {
      p.skipSemis();
      if (p.eof()) break;
      const t = p.peek();
      if (t.value === "defmodule") { decls.push(...parseModule()); continue; }
      if (t.value === "def" || t.value === "defp") {
        const d = parseDef();
        if (d) decls.push(d);
        continue;
      }
      if (["alias", "import", "use", "require"].includes(t.value)) {
        const what = p.next().value;
        let mod = p.peek().kind === "ident" ? p.next().value : "unknown";
        while (p.is(".") && p.peek(1).kind === "ident") { p.next(); mod += "." + p.next().value; }
        losses.t1(`elixir/${what}`, `${what} ${mod} lowered to import`);
        decls.push({ kind: "import", source: mod });
        continue;
      }
      const s = parseStmt(p, losses, scope);
      if (s) pushMain(s);
    }
    const module = renameCalls<Module>(stripKw(transform<Module>({ decls })),
      { "IO.puts": "print", "IO.inspect": "print", "String.length": "len",
        length: "len", to_string: "str" });
    return { module, losses };
  },
  emit(module) {
    const losses = new Losses();
    const out: string[] = [];
    let mainBuf: string[] = [];
    const flushMain = () => {
      if (mainBuf.length) out.push(`defmodule Main do\n${indent(mainBuf.join("\n\n"))}\nend`);
      mainBuf = [];
    };
    for (const d of module.decls) {
      switch (d.kind) {
        case "fn": {
          if (d.name === "_main") { flushMain(); out.push(stmts(d.body, losses)); break; }
          if (d.async) losses.t1("elixir/async", "async fn emitted as plain def");
          if (hasEarlyReturn(d.body))
            losses.t1("elixir/return", "early return emitted as bare expression; execution continues in Elixir");
          const params = d.params.map((x) =>
            `${fnName(x.name)}${x.default ? ` \\\\ ${expr(x.default, losses)}` : ""}`).join(", ");
          mainBuf.push(`def ${fnName(d.name)}(${params}) do\n${indent(stmts(d.body, losses) || "nil")}\nend`);
          break;
        }
        case "const":
          losses.t1("elixir/const", "const emitted as module attribute; references by name not rewritten");
          mainBuf.push(`@${/^[A-Z][A-Z0-9_]*$/.test(d.name) ? d.name.toLowerCase() : fnName(d.name)} ${expr(d.value, losses)}`);
          break;
        case "class": {
          flushMain();
          losses.t1("elixir/class", `class ${d.name} emitted as defmodule + defstruct`);
          const defs = d.methods.map((m) => {
            const params = m.isConstructor || m.static ? m.params
              : [{ name: "this" }, ...m.params];
            const ps = params.map((x) => fnName(x.name)).join(", ");
            return `  def ${m.isConstructor ? "new" : fnName(m.name)}(${ps}) do\n${indent(stmts(m.body, losses) || "nil", 2)}\n  end`;
          });
          out.push(`defmodule ${d.name} do\n` +
            (d.fields.length ? `  defstruct [${d.fields.map((f) => `:${f.name}`).join(", ")}]\n` : "") +
            `${defs.join("\n\n")}\nend`);
          break;
        }
        case "struct":
          flushMain();
          out.push(`defmodule ${d.name} do\n  defstruct [${d.fields.map((f) => `:${f.name}`).join(", ")}]\nend`);
          break;
        case "enum":
          flushMain();
          out.push(`defmodule ${d.name} do\n${d.variants.map((v) =>
            `  def ${fnName(v)}, do: :${v.toLowerCase()}`).join("\n")}\nend`);
          break;
        case "import":
          flushMain();
          if (/^[A-Z][\w.]*$/.test(d.source)) out.push(`alias ${d.source}`);
          else { losses.t1("elixir/import", `import ${d.source} has no Elixir module form; comment only`); out.push(`# import ${d.source}`); }
          break;
        case "alias": flushMain(); out.push(`# type ${d.name}`); break;
        case "comment": flushMain(); out.push(`# ${d.text}`); break;
        case "native": flushMain(); losses.t2(`native/${d.lang}`, "native block cannot emit as Elixir"); out.push(`# slop T2 native ${d.lang}: ${d.source}`); break;
      }
    }
    flushMain();
    return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
  },
});

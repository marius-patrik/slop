import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { lex, Parser, type Tok } from "../parse";
import { definePreset } from "../preset";
import { indent, renameCalls } from "../emit";

// Julia preset. function name(params) ... end and short name(params) = expr
// -> fn, println -> neutral print (bare print is T1, no newline), "hi $(x)"
// interp native, string concat * -> + (emit restores * for string operands),
// Dict(k => v) -> map, a:b -> range/forRange, length -> len, string -> str.
// Indexing is 1-based in Julia vs 0-based IR: rebased both ways, T1 once per
// module (xs[end] / slices are T2). Multiple dispatch (same fn name defined
// twice), macros, comprehensions, do-blocks, ternary: T2. Top-level loop
// assignment in emitted scripts hits Julia soft-scope rules: T1 when a
// _main loop assigns.

function preprocess(src: string, losses: Losses): string {
  let out = "", i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (src.startsWith('"""', i)) {
      losses.t2("julia/triple-string", "triple-quoted strings are native-only in this subset");
      const end = src.indexOf('"""', i + 3);
      const stop = end < 0 ? src.length : end + 3;
      out += JSON.stringify(src.slice(i + 3, end < 0 ? src.length : end));
      i = stop; continue;
    }
    if (c === '"') {
      // "...$(x)..." / "...$x..." -> backtick template for the shared lexer
      let j = i + 1, body = "", interp = false;
      while (j < src.length && src[j] !== '"') {
        if (src[j] === "\\") { body += src.slice(j, j + 2); j += 2; continue; }
        if (src[j] === "$" && src[j + 1] === "(") {
          let depth = 1, k = j + 2, inner = "";
          while (k < src.length && depth > 0) {
            if (src[k] === "(") depth++;
            if (src[k] === ")") { depth--; if (!depth) break; }
            inner += src[k++];
          }
          body += "${" + inner + "}"; interp = true; j = k + 1; continue;
        }
        if (src[j] === "$" && /[A-Za-z_]/.test(src[j + 1] ?? "")) {
          let k = j + 1;
          while (k < src.length && /[A-Za-z0-9_]/.test(src[k]!)) k++;
          body += "${" + src.slice(j + 1, k) + "}"; interp = true; j = k; continue;
        }
        body += src[j++];
      }
      out += interp ? "`" + body.replace(/`/g, "\\`") + "`" : '"' + body + '"';
      i = j + 1; continue;
    }
    if (c === "'") { // char literal (transpose x' is T2 below)
      let j = i + 1;
      while (j < src.length && src[j] !== "'" && src[j] !== "\n") { if (src[j] === "\\") j++; j++; }
      if (src[j] === "'") { out += JSON.stringify(src.slice(i + 1, j)); i = j + 1; continue; }
      losses.t2("julia/transpose", "transpose/adjoint ' is native-only");
      i++; continue;
    }
    if (src.startsWith("#=", i)) {
      let depth = 1; i += 2;
      while (i < src.length && depth > 0) {
        if (src.startsWith("#=", i)) { depth++; i += 2; }
        else if (src.startsWith("=#", i)) { depth--; i += 2; }
        else { if (src[i] === "\n") out += "\n"; i++; }
      }
      continue;
    }
    if (c === "#") { while (i < src.length && src[i] !== "\n") i++; continue; }
    out += c; i++;
  }
  // push!(xs, v) -> push_bang(xs, v); emit restores the !
  let bangNoted = false;
  out = out.replace(/([A-Za-z_]\w*)!(\()/g, (_m, name: string, paren: string) => {
    if (!bangNoted) {
      bangNoted = true;
      losses.t1("julia/bang", "mutating fn! names lowered to fn_bang");
    }
    return `${name}_bang${paren}`;
  });
  if (/@[A-Za-z_]/.test(out) && !/@enum\b/.test(out))
    losses.t2("julia/macro", "macros @name are native-only");
  else if ((out.match(/@[A-Za-z_]/g) ?? []).some((m) => m !== "@e"))
    losses.t2("julia/macro", "macros other than @enum are native-only");
  if (/\bdo\s*\|/.test(out) || /\bdo\s*\n/.test(out))
    losses.t2("julia/do-block", "do-blocks are native-only");
  if (/\[[^\]\n]*\bfor\b[^\]\n]*\]/.test(out))
    losses.t2("julia/comprehension", "comprehensions are native-only in this subset");
  if (/\?\s*[^:\n]+:/.test(out) && !/::/.test(out))
    losses.t2("julia/ternary", "ternary ?: is native-only in this subset");
  if (/\babstract\s+type\b/.test(out))
    losses.t2("julia/abstract-type", "abstract types are native-only");
  if (/\bmissing\b/.test(out))
    losses.t1("julia/missing", "missing lowered to null");
  return out;
}

function juliaToks(src: string, losses: Losses): Tok[] {
  const raw = lex(src);
  const out: Tok[] = [];
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i]!, n = raw[i + 1];
    if (t.value === "^") { out.push({ ...t, value: "**" }); continue; }
    if (t.value === "===") { losses.t1("julia/egal", "=== lowered to =="); out.push({ ...t, value: "==" }); continue; }
    if (t.value === "!==") { losses.t1("julia/egal", "!== lowered to !="); out.push({ ...t, value: "!=" }); continue; }
    if (t.value === "÷") { out.push({ ...t, value: "//" }); continue; }
    if (t.value === "∈" || (t.value === "in" && out.length &&
        ![":", "(", ",", "=", "for"].includes(out[out.length - 1]!.value) &&
        out[out.length - 1]!.kind !== "punct" &&
        out[out.length - 2]?.value !== "for")) {
      losses.t2("julia/in", "membership in/∈ is native-only in this subset");
      out.push({ ...t, value: "==" }); continue;
    }
    if (t.value === "." && n?.value === "(" && n.span.start === t.span.end) {
      losses.t2("julia/broadcast", "broadcast f.(xs) is native-only");
      continue; // drop dot, plain call remains (refused anyway)
    }
    out.push(t);
  }
  return out;
}

const BLOCK_END = ["end", "else", "elseif", "catch", "finally"];

/** Expression plus Julia tails: a:b range, x -> expr lambda (via caller). */
function parseE(p: Parser, losses: Losses): Expr {
  let e = p.parseExpr();
  if (p.is(":")) {
    p.next();
    const second = p.parseExpr();
    if (p.is(":")) { // a:step:b
      p.next();
      const to = p.parseExpr();
      if (!(second.kind === "int" && second.value === 1))
        losses.t2("julia/range-step", "range step other than 1 has no IR equivalent");
      e = { kind: "call", callee: { kind: "name", name: "range" },
        args: [e, { kind: "binary", op: "+", left: to, right: { kind: "int", value: 1 } }] };
    } else {
      e = { kind: "call", callee: { kind: "name", name: "range" },
        args: [e, { kind: "binary", op: "+", left: second, right: { kind: "int", value: 1 } }] };
    }
  }
  if (p.is("=>")) {
    p.next();
    e = { kind: "binary", op: "=>", left: e, right: parseE(p, losses) };
  }
  return e;
}

function parseType(p: Parser, losses: Losses): Type {
  // after ::
  let name = p.ident();
  while (p.match(".")) name += "." + p.ident();
  let args: Type[] = [];
  if (p.is("{")) {
    p.next();
    args.push(parseType(p, losses));
    while (p.match(",")) args.push(parseType(p, losses));
    p.expect("}");
  }
  switch (name) {
    case "Int": case "Int64": case "Int32": case "Integer": return T.int;
    case "Float64": case "Float32": case "AbstractFloat": case "Real": case "Number": return T.float;
    case "Bool": return T.bool;
    case "String": case "AbstractString": return T.string;
    case "Nothing": return T.void;
    case "Any": return T.any;
    case "Vector": case "Array": return T.array(args[0] ?? T.any);
    case "Dict": return T.map(args[0] ?? T.string, args[1] ?? T.any);
    case "Union":
      return args.length === 2 && args.some((a) => a.kind === "void")
        ? T.option(args.find((a) => a.kind !== "void")!) : T.any;
    default: return T.named(name, args.length ? args : undefined);
  }
}

function parseParams(p: Parser, losses: Losses): Param[] {
  p.expect("(");
  const params: Param[] = [];
  while (!p.is(")") && !p.eof()) {
    if (p.is(";")) { // keyword args section
      p.next();
      losses.t1("julia/kwargs", "keyword arguments lowered to positional parameters");
      continue;
    }
    if (p.is("...")) {
      p.next();
      losses.t2("julia/varargs", "varargs ... are native-only");
      params.push({ name: "args" });
    } else {
      const name = p.ident();
      const type = p.match("::") ? parseType(p, losses) : undefined;
      if (p.is("...")) { p.next(); losses.t2("julia/varargs", "varargs ... are native-only"); }
      const def = p.match("=") ? parseE(p, losses) : undefined;
      params.push({ name, type, default: def });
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
    if (p.eof() || BLOCK_END.includes(p.peek().value)) break;
    const before = p.pos;
    const s = parseStmt(p, losses, scope);
    if (s) body.push(s);
    if (p.pos === before)
      throw new Error(`julia: unexpected "${p.peek().value}" line ${p.peek().span.line}`);
  }
  return body;
}

function parseFnRest(p: Parser, losses: Losses, name: string): Decl {
  const params = parseParams(p, losses);
  const ret = p.match("::") ? parseType(p, losses) : undefined;
  if (p.match("where")) {
    losses.t2("julia/where", "where type parameters are native-only");
    while (!p.eof() && p.peek().span.line === p.toks[Math.max(0, p.pos - 1)]!.span.line) p.next();
  }
  const body = parseBlock(p, losses, new Set(params.map((x) => x.name)));
  p.expect("end");
  const last = body[body.length - 1];
  if (last?.kind === "expr")
    body[body.length - 1] = { kind: "return", value: last.expr };
  return { kind: "fn", name, params, ret, body, exported: true };
}

function parseStmt(p: Parser, losses: Losses, scope: Set<string>): Stmt | null {
  p.skipSemis();
  if (p.eof() || BLOCK_END.includes(p.peek().value)) return null;
  const t = p.peek();

  if (t.value === "if") {
    p.next();
    const cond = parseE(p, losses);
    const then = parseBlock(p, losses, new Set(scope));
    let els: Stmt[] | undefined;
    if (p.is("elseif")) {
      p.toks[p.pos] = { ...p.peek(), value: "if" };
      els = [parseIfTail(p, losses, scope)];
    } else if (p.match("else")) els = parseBlock(p, losses, new Set(scope));
    p.expect("end");
    return { kind: "if", cond, then, else: els };
  }
  if (t.value === "while") {
    p.next();
    const cond = parseE(p, losses);
    const body = parseBlock(p, losses, new Set(scope));
    p.expect("end");
    return { kind: "while", cond, body };
  }
  if (t.value === "for") {
    p.next();
    const name = p.ident();
    if (!p.match("in") && !p.match("="))
      throw new Error(`julia: expected "in" in for line ${p.peek().span.line}`);
    const iter = parseE(p, losses);
    const body = parseBlock(p, losses, new Set([...scope, name]));
    p.expect("end");
    if (iter.kind === "call" && iter.callee.kind === "name" && iter.callee.name === "range" &&
        iter.args.length === 2) {
      const [from, toPlus] = iter.args as [Expr, Expr];
      const to = toPlus.kind === "binary" && toPlus.op === "+" &&
        toPlus.right.kind === "int" && toPlus.right.value === 1 ? toPlus.left : null;
      if (to) return { kind: "forRange", name, from, to, inclusive: true, body };
      return { kind: "forRange", name, from, to: toPlus, body };
    }
    return { kind: "forEach", name, iter, body };
  }
  if (t.value === "return") {
    p.next();
    if (p.eof() || BLOCK_END.includes(p.peek().value) || p.is(";"))
      return { kind: "return" };
    return { kind: "return", value: parseE(p, losses) };
  }
  if (t.value === "break") { p.next(); return { kind: "break" }; }
  if (t.value === "continue") { p.next(); return { kind: "continue" }; }
  if (t.value === "begin") {
    p.next();
    const body = parseBlock(p, losses, scope);
    p.expect("end");
    return { kind: "if", cond: { kind: "bool", value: true }, then: body };
  }
  if (t.value === "let") {
    p.next();
    const lets: Stmt[] = [];
    while (!p.eof() && p.peek().kind === "ident" && p.peek(1).value === "=") {
      const name = p.next().value; p.next();
      lets.push({ kind: "let", name, mutable: true, init: parseE(p, losses) });
      scope.add(name);
      if (!p.match(",")) break;
    }
    const body = parseBlock(p, losses, scope);
    p.expect("end");
    return { kind: "if", cond: { kind: "bool", value: true }, then: [...lets, ...body] };
  }
  if (t.value === "try") {
    losses.t2("julia/try", "try/catch is native-only in this subset");
    p.next();
    const body = parseBlock(p, losses, scope);
    if (p.match("catch")) {
      if (p.peek().kind === "ident") p.next();
      parseBlock(p, losses, scope);
    }
    if (p.match("finally")) parseBlock(p, losses, scope);
    p.expect("end");
    return { kind: "if", cond: { kind: "bool", value: true }, then: body };
  }
  if (t.value === "global" || t.value === "local") {
    losses.t1("julia/scope-kw", `${t.value} keyword dropped; scope not modelled`);
    p.next();
    return parseStmt(p, losses, scope);
  }
  if (t.value === "const") {
    p.next();
    const name = p.ident();
    p.expect("=");
    const value = parseE(p, losses);
    scope.add(name);
    return { kind: "let", name, mutable: false, init: value };
  }
  if (t.value === "function") { // nested named/anonymous function stmt
    p.next();
    if (p.peek().kind === "ident" && p.peek(1).value === "(") {
      const name = p.next().value;
      const decl = parseFnRest(p, losses, name) as Extract<Decl, { kind: "fn" }>;
      scope.add(name);
      return { kind: "let", name, mutable: false,
        init: { kind: "lambda", params: decl.params, body: decl.body } };
    }
    const params = parseParams(p, losses);
    const body = parseBlock(p, losses, new Set(params.map((x) => x.name)));
    p.expect("end");
    return { kind: "expr", expr: { kind: "lambda", params, body } };
  }

  // short-form fn / assignment / expression; lambda x -> expr
  if (t.kind === "ident" && p.peek(1).value === "->") {
    const name = p.next().value; p.next();
    return { kind: "expr", expr: { kind: "lambda", params: [{ name }], body: parseE(p, losses) } };
  }
  const first = parseE(p, losses);
  if (["=", "+=", "-=", "*=", "/=", "%="].includes(p.peek().value)) {
    const op = p.next().value;
    // typed let: x::Int = v (parseE stops at ::)
    const value = parseE(p, losses);
    if (op === "=" && first.kind === "name" && !scope.has(first.name)) {
      scope.add(first.name);
      return { kind: "let", name: first.name, mutable: true, init: value };
    }
    return { kind: "assign", target: first, op, value };
  }
  if (p.is("::")) { // x::Int = v handled above? parseE stopped before ::
    p.next();
    const type = parseType(p, losses);
    if (p.match("=") && first.kind === "name") {
      const value = parseE(p, losses);
      if (!scope.has(first.name)) {
        scope.add(first.name);
        return { kind: "let", name: first.name, type, mutable: true, init: value };
      }
      return { kind: "assign", target: first, op: "=", value };
    }
    return { kind: "expr", expr: first };
  }
  return { kind: "expr", expr: first };
}

function parseIfTail(p: Parser, losses: Losses, scope: Set<string>): Stmt {
  p.expect("if");
  const cond = parseE(p, losses);
  const then = parseBlock(p, losses, new Set(scope));
  let els: Stmt[] | undefined;
  if (p.is("elseif")) {
    p.toks[p.pos] = { ...p.peek(), value: "if" };
    els = [parseIfTail(p, losses, scope)];
  } else if (p.match("else")) els = parseBlock(p, losses, new Set(scope));
  return { kind: "if", cond, then, else: els };
}

function makeParser(source: string, losses: Losses): Parser {
  const p = new Parser(juliaToks(preprocess(source, losses), losses), "julia");
  p.keywords = {
    true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    nothing: { kind: "null" }, missing: { kind: "null" },
  };
  p.primaryHook = (pp) => {
    if (pp.is("function")) {
      pp.next();
      const params = parseParams(pp, losses);
      const body = parseBlock(pp, losses, new Set(params.map((x) => x.name)));
      pp.expect("end");
      return { kind: "lambda", params, body };
    }
    if (pp.peek().kind === "ident" && pp.peek(1).value === "->") {
      const name = pp.next().value; pp.next();
      return { kind: "lambda", params: [{ name }], body: parseE(pp, losses) };
    }
    if (pp.is("(")) {
      // (x, y) -> expr lambda, or parenthesised/tuple
      let depth = 0, isLambda = false;
      for (let k = pp.pos; k < pp.toks.length; k++) {
        const v = pp.toks[k]!.value;
        if (v === "(") depth++;
        if (v === ")") { depth--; if (!depth) { isLambda = pp.toks[k + 1]?.value === "->"; break; } }
      }
      if (isLambda) {
        const params = parseParams(pp, losses);
        pp.expect("->");
        return { kind: "lambda", params, body: parseE(pp, losses) };
      }
      return null;
    }
    if (pp.peek().kind === "ident" && pp.peek(1).value === "(" &&
        !["if", "while", "for", "function"].includes(pp.peek().value)) {
      const name = pp.next().value;
      return parseCall(pp, losses, name);
    }
    if (pp.is(":")) { // :symbol
      pp.next();
      const name = pp.ident();
      losses.t2("julia/symbol", "symbols :name are native-only");
      return { kind: "string", value: name };
    }
    return null;
  };
  return p;
}

/** Call with kwargs (f(x; k = v) / f(k = v)); Dict/println/print lowered. */
function parseCall(p: Parser, losses: Losses, callee: string): Expr {
  p.expect("(");
  const args: { name?: string; value: Expr }[] = [];
  while (!p.is(")") && !p.eof()) {
    if (p.match(";")) continue;
    if (p.peek().kind === "ident" && p.peek(1).value === "=") {
      const name = p.next().value; p.next();
      args.push({ name, value: parseE(p, losses) });
    } else args.push({ value: parseE(p, losses) });
    if (!p.match(",") && !p.is(";")) break;
  }
  p.expect(")");
  const vals = args.map((a) => a.value);
  if (callee === "Dict") {
    const entries: { key: Expr; value: Expr }[] = [];
    for (const a of args) {
      if (a.value.kind === "binary" && a.value.op === "=>")
        entries.push({ key: a.value.left, value: a.value.right });
      else {
        losses.t1("julia/dict-pair", "Dict argument without => lowered to a value entry");
        entries.push({ key: { kind: "string", value: a.name ?? "" }, value: a.value });
      }
    }
    return { kind: "map", entries };
  }
  if (callee === "println")
    return { kind: "call", callee: { kind: "name", name: "print" }, args: vals };
  if (callee === "print") {
    losses.t1("julia/print-newline", "Julia print adds no newline; neutral print does");
    return { kind: "call", callee: { kind: "name", name: "print" }, args: vals };
  }
  if (args.some((a) => a.name))
    losses.t1("julia/kwargs", `keyword arguments to ${callee}() lowered to positional`);
  return { kind: "call", callee: { kind: "name", name: callee }, args: vals };
}

/** Post-pass: rebase indexes, * string concat -> +, => pairs outside Dict. */
function transform<T>(node: T, losses: Losses, state: { indexNoted: boolean }): T {
  if (Array.isArray(node)) return node.map((n) => transform(n, losses, state)) as T;
  if (node && typeof node === "object") {
    const o = { ...(node as Record<string, unknown>) };
    for (const k of Object.keys(o)) o[k] = transform(o[k], losses, state);
    if (o.kind === "binary" && o.op === "*") {
      const l = o.left as Expr, r = o.right as Expr;
      if (l.kind === "string" || l.kind === "interp" || r.kind === "string" || r.kind === "interp")
        o.op = "+";
    }
    if (o.kind === "call" && (o.callee as Expr).kind === "name" &&
        ["fld", "div"].includes((o.callee as Extract<Expr, { kind: "name" }>).name) &&
        (o.args as Expr[]).length === 2) {
      const name = (o.callee as Extract<Expr, { kind: "name" }>).name;
      if (name === "div")
        losses.t1("julia/div", "div (truncating) lowered to // (floor); differs for negatives");
      return { kind: "binary", op: "//", left: (o.args as Expr[])[0], right: (o.args as Expr[])[1] } as T;
    }
    if (o.kind === "binary" && o.op === "=>") {
      losses.t2("julia/pair", "=> pairs outside Dict(...) are native-only in this subset");
      o.op = "==";
    }
    if (o.kind === "index") {
      const idx = o.index as Expr;
      if (idx.kind === "name" && (idx.name === "end" || idx.name === "begin")) {
        losses.t2("julia/index-end", "xs[end]/xs[begin] indexing is native-only in this subset");
      } else if (idx.kind !== "string") {
        if (!state.indexNoted) {
          state.indexNoted = true;
          losses.t1("julia/index-base",
            "Julia indexes from 1; rebased to 0-based IR (negative indexes are errors in Julia)");
        }
        o.index = idx.kind === "int" ? { kind: "int", value: idx.value - 1 }
          : idx.kind === "binary" && idx.op === "+" &&
            idx.right.kind === "int" && idx.right.value === 1 ? idx.left
          : { kind: "binary", op: "-", left: idx, right: { kind: "int", value: 1 } };
      }
    }
    return o as T;
  }
  return node;
}

// ---- emit ----

type Ctx = { losses: Losses; indexNoted: boolean };
const isStr = (e: Expr) => e.kind === "string" || e.kind === "interp";

function juliaType(t?: Type): string {
  if (!t) return "Any";
  switch (t.kind) {
    case "int": return "Int64";
    case "float": return "Float64";
    case "bool": return "Bool";
    case "string": return "String";
    case "void": return "Nothing";
    case "any": return "Any";
    case "array": return `Vector{${juliaType(t.of)}}`;
    case "map": return `Dict{${juliaType(t.key)}, ${juliaType(t.value)}}`;
    case "option": return `Union{${juliaType(t.of)}, Nothing}`;
    case "named": return t.args?.length ? `${t.name}{${t.args.map(juliaType).join(", ")}}` : t.name;
    case "fn": return "Function";
  }
}

function expr(e: Expr, ctx: Ctx): string {
  const self = (x: Expr) => expr(x, ctx);
  switch (e.kind) {
    case "int": return String(e.value);
    case "float": return Number.isInteger(e.value) ? e.value.toFixed(1) : String(e.value);
    case "bool": return e.value ? "true" : "false";
    case "string": return JSON.stringify(e.value);
    case "null": return "nothing";
    case "name": return e.name;
    case "interp":
      return '"' + e.parts.map((x) => typeof x === "string"
        ? x.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$")
        : `\$(${self(x)})`).join("") + '"';
    case "array": return `[${e.items.map(self).join(", ")}]`;
    case "map":
      return e.entries.length
        ? `Dict(${e.entries.map(({ key, value }) => `${self(key)} => ${self(value)}`).join(", ")})`
        : "Dict{String, Any}()";
    case "binary": {
      if (e.op === "+" && (isStr(e.left) || isStr(e.right)))
        return `(${self(e.left)} * ${self(e.right)})`;
      if (e.op === "//") return `fld(${self(e.left)}, ${self(e.right)})`;
      const op = e.op === "**" ? "^" : e.op === "??" ? "??" : e.op;
      if (e.op === "??") {
        ctx.losses.t1("julia/coalesce", "?? lowered to something(a, b) idiom");
        return `something(${self(e.left)}, ${self(e.right)})`;
      }
      return `(${self(e.left)} ${op} ${self(e.right)})`;
    }
    case "unary": return e.op === "!" ? `(!${self(e.expr)})` : `${e.op}${self(e.expr)}`;
    case "call": {
      const args = e.args.map(self);
      if (e.callee.kind === "name") {
        switch (e.callee.name) {
          case "print":
            return args.length > 1
              ? `println(${args.join(', " ", ')})`
              : `println(${args[0] ?? ""})`;
          case "len": return `length(${args[0] ?? "[]"})`;
          case "str": return `string(${args[0] ?? '""'})`;
          case "int": return `trunc(Int, ${args[0] ?? "0"})`;
          case "float": return `float(${args[0] ?? "0"})`;
          case "bool":
            ctx.losses.t1("julia/bool", "bool(x) lowered to Bool(x), which rejects most non-0/1 values");
            return `Bool(${args[0] ?? "false"})`;
          case "range": {
            const [a, b] = e.args;
            if (a && b) return `(${self(a)}:((${self(b)}) - 1))`;
            return `(0:((${args[0] ?? "0"}) - 1))`;
          }
          default: {
            const name = e.callee.name.endsWith("_bang")
              ? e.callee.name.slice(0, -5) + "!" : e.callee.name;
            return `${name}(${args.join(", ")})`;
          }
        }
      }
      return `${self(e.callee)}(${args.join(", ")})`;
    }
    case "member": return `${self(e.object)}.${e.name}`;
    case "index": {
      const idx = e.index;
      if (idx.kind === "string") return `${self(e.object)}[${JSON.stringify(idx.value)}]`;
      if (!ctx.indexNoted) {
        ctx.indexNoted = true;
        ctx.losses.t1("julia/index-base",
          "IR indexes from 0; rebased to 1-based Julia (negative indexes are errors in Julia)");
      }
      const rebased = idx.kind === "int" ? String(idx.value + 1)
        : idx.kind === "binary" && idx.op === "-" &&
          idx.right.kind === "int" && idx.right.value === 1 ? self(idx.left)
        : `(${self(idx)} + 1)`;
      return `${self(e.object)}[${rebased}]`;
    }
    case "lambda": {
      const params = e.params.map((x) => x.name).join(", ");
      return Array.isArray(e.body)
        ? `function (${params})\n${indent(stmts(e.body, ctx))}\nend`
        : `(${params}) -> ${self(e.body)}`;
    }
    case "await":
      ctx.losses.t1("julia/await", "await lowered to fetch(...) on a Task");
      return `fetch(${self(e.expr)})`;
    case "native":
      ctx.losses.t2(`native/${e.lang}`, "native block cannot emit as Julia");
      return `# slop T2 native ${e.lang}: ${e.source}`;
  }
}

function loopAssigns(ss: Stmt[]): boolean {
  return ss.some((s) =>
    ((s.kind === "forRange" || s.kind === "forEach" || s.kind === "while") &&
      JSON.stringify(s.body).includes('"assign"')) ||
    (s.kind === "if" && (loopAssigns(s.then) || loopAssigns(s.else ?? []))));
}

function stmt(s: Stmt, ctx: Ctx): string {
  const self = (x: Expr) => expr(x, ctx);
  switch (s.kind) {
    case "let": return `${s.name} = ${s.init ? self(s.init) : "nothing"}`;
    case "assign": return `${self(s.target)} ${s.op} ${self(s.value)}`;
    case "return": return `return${s.value ? " " + self(s.value) : ""}`;
    case "expr": return self(s.expr);
    case "if": {
      let out = `if ${self(s.cond)}\n${indent(stmts(s.then, ctx))}`;
      if (s.else?.length === 1 && s.else[0]!.kind === "if") {
        let cur = s.else[0] as Extract<Stmt, { kind: "if" }>;
        for (;;) {
          out += `\nelseif ${self(cur.cond)}\n${indent(stmts(cur.then, ctx))}`;
          if (cur.else?.length === 1 && cur.else[0]!.kind === "if")
            cur = cur.else[0] as Extract<Stmt, { kind: "if" }>;
          else {
            if (cur.else) out += `\nelse\n${indent(stmts(cur.else, ctx))}`;
            break;
          }
        }
      } else if (s.else) out += `\nelse\n${indent(stmts(s.else, ctx))}`;
      return out + "\nend";
    }
    case "while": return `while ${self(s.cond)}\n${indent(stmts(s.body, ctx))}\nend`;
    case "forRange":
      return `for ${s.name} in ${self(s.from)}:${s.inclusive ? self(s.to) : `((${self(s.to)}) - 1)`}\n${indent(stmts(s.body, ctx))}\nend`;
    case "forEach":
      return `for ${s.name} in ${self(s.iter)}\n${indent(stmts(s.body, ctx))}\nend`;
    case "forC": {
      const init = s.init ? stmt(s.init, ctx) + "\n" : "";
      const step = s.step ? "\n" + indent(stmt(s.step, ctx)) : "";
      return `${init}while ${s.cond ? self(s.cond) : "true"}\n${indent(stmts(s.body, ctx))}${step}\nend`;
    }
    case "break": return "break";
    case "continue": return "continue";
    case "comment": return `# ${s.text}`;
    case "native":
      ctx.losses.t2(`native/${s.lang}`, "native block cannot emit as Julia");
      return `# slop T2 native ${s.lang}: ${s.source}`;
  }
}
const stmts = (ss: Stmt[], ctx: Ctx) => ss.map((s) => stmt(s, ctx)).join("\n");

export const julia = definePreset({
  schema: "slop.preset/1", id: "lang/julia", name: "Julia", extensions: ["jl"],
  semantics: { intOverflow: "wrap", division: "float", truthiness: "strict-bool", null: "none", string: "utf8", async: "coroutine", memory: "gc" },
  liftCalls: { println: "print", length: "len", string: "str" },
  emitCalls: { print: "println", len: "length", str: "string" },
  lift(source) {
    const losses = new Losses();
    const p = makeParser(source, losses);
    const decls: Decl[] = [];
    const scope = new Set<string>();
    const fnNames = new Set<string>();
    const pushMain = (s: Stmt) => {
      const prev = decls[decls.length - 1];
      if (prev?.kind === "fn" && prev.name === "_main") prev.body.push(s);
      else decls.push({ kind: "fn", name: "_main", params: [], body: [s] });
    };
    const addFn = (d: Decl) => {
      if (d.kind === "fn") {
        if (fnNames.has(d.name))
          losses.t2("julia/multiple-dispatch",
            `${d.name} defined more than once; multiple dispatch is native-only`);
        fnNames.add(d.name);
        scope.add(d.name);
      }
      decls.push(d);
    };
    while (!p.eof()) {
      p.skipSemis();
      if (p.eof()) break;
      if (p.is("using") || p.is("import")) {
        p.next();
        let mod = p.ident();
        while (p.match(".")) mod += "." + p.ident();
        let names: string[] | undefined;
        if (p.match(":")) {
          names = [p.ident()];
          while (p.match(",")) names.push(p.ident());
        }
        decls.push({ kind: "import", source: mod, names });
        continue;
      }
      if (p.is("module")) {
        p.next();
        const mod = p.ident();
        losses.t1("julia/module", `module ${mod} unwrapped; namespace not modelled`);
        continue;
      }
      if (p.is("struct") || (p.is("mutable") && p.peek(1).value === "struct")) {
        const mutable = p.match("mutable");
        p.expect("struct");
        const name = p.ident();
        if (p.is("{") || p.is("<:") || (p.is("<") && p.peek(1).value === ":")) {
          losses.t2("julia/parametric-struct", "parametric/subtyped structs are native-only");
          while (!p.eof() && p.peek().span.line === p.toks[Math.max(0, p.pos - 1)]!.span.line) p.next();
        }
        const fields: { name: string; type?: Type }[] = [];
        while (!p.eof() && !p.is("end")) {
          p.skipSemis();
          if (p.is("end")) break;
          if (p.is("function")) { // inner constructor
            losses.t2("julia/inner-constructor", "inner constructors are native-only");
            p.next();
            if (p.peek().kind === "ident") p.next();
            parseParams(p, losses);
            parseBlock(p, losses, new Set());
            p.expect("end");
            continue;
          }
          const fname = p.ident();
          const type = p.match("::") ? parseType(p, losses) : undefined;
          fields.push({ name: fname, type });
        }
        p.expect("end");
        if (!mutable)
          losses.t1("julia/immutable-struct", `struct ${name} is immutable in Julia; IR struct mutability not modelled`);
        decls.push({ kind: "struct", name, fields, exported: true });
        scope.add(name);
        continue;
      }
      if (p.is("@enum") || (p.is("@") && p.peek(1).value === "enum")) {
        if (p.is("@enum")) p.next(); else { p.next(); p.next(); }
        const name = p.ident();
        const variants: string[] = [];
        if (p.is("begin")) {
          p.next();
          while (!p.eof() && !p.is("end")) {
            p.skipSemis();
            if (p.is("end")) break;
            variants.push(p.ident());
            if (p.match("=")) parseE(p, losses);
          }
          p.expect("end");
        } else {
          while (p.peek().kind === "ident" &&
              p.peek().span.line === p.toks[Math.max(0, p.pos - 1)]!.span.line) {
            variants.push(p.next().value);
            if (p.match("=")) parseE(p, losses);
          }
        }
        decls.push({ kind: "enum", name, variants, exported: true });
        continue;
      }
      if (p.is("function") && p.peek(1).kind === "ident") {
        p.next();
        const name = p.next().value;
        addFn(parseFnRest(p, losses, name));
        continue;
      }
      // short-form fn: name(params) = expr  (single line body)
      if (p.peek().kind === "ident" && p.peek(1).value === "(") {
        let depth = 0, eq = -1;
        for (let k = p.pos + 1; k < p.toks.length; k++) {
          const v = p.toks[k]!.value;
          if (v === "(") depth++;
          if (v === ")") { depth--; if (!depth) { if (p.toks[k + 1]?.value === "=") eq = k + 1; break; } }
        }
        if (eq > 0) {
          const name = p.next().value;
          const params = parseParams(p, losses);
          p.expect("=");
          const value = parseE(p, losses);
          addFn({ kind: "fn", name, params, body: [{ kind: "return", value }], exported: true });
          continue;
        }
      }
      if (p.is("const") && p.peek(1).kind === "ident" && p.peek(2).value === "=") {
        p.next();
        const name = p.next().value;
        p.next();
        decls.push({ kind: "const", name, value: parseE(p, losses), exported: true });
        scope.add(name);
        continue;
      }
      if (p.is("end")) { p.next(); continue; } // module end
      const before = p.pos;
      const s = parseStmt(p, losses, scope);
      if (s) pushMain(s);
      if (p.pos === before)
        throw new Error(`julia: unexpected "${p.peek().value}" line ${p.peek().span.line}`);
    }
    const module = renameCalls<Module>(
      transform<Module>({ decls }, losses, { indexNoted: false }),
      { length: "len", string: "str" });
    return { module, losses };
  },
  emit(module) {
    const losses = new Losses();
    const ctx: Ctx = { losses, indexNoted: false };
    const out: string[] = [];
    for (const d of module.decls) {
      switch (d.kind) {
        case "import": {
          const mod = d.source.split(/[./]/).filter(Boolean)
            .map((x) => x.replace(/[^A-Za-z0-9_]/g, "_"))
            .map((x) => x[0]!.toUpperCase() + x.slice(1)).join(".");
          out.push(d.names?.length ? `using ${mod}: ${d.names.join(", ")}` : `using ${mod}`);
          break;
        }
        case "fn": {
          if (d.name === "_main") {
            if (loopAssigns(d.body))
              losses.t1("julia/soft-scope",
                "top-level loop assignment in a Julia script needs `global` or a function wrapper (soft scope)");
            out.push(stmts(d.body, ctx));
            break;
          }
          if (d.async) losses.t1("julia/async", "async fn emitted as plain function (wrap in @async at call sites)");
          const params = d.params.map((x) =>
            x.name + (x.default ? ` = ${expr(x.default, ctx)}` : "")).join(", ");
          out.push(`function ${d.name}(${params})\n${indent(stmts(d.body, ctx))}\nend`);
          break;
        }
        case "struct":
          out.push(`mutable struct ${d.name}\n` +
            indent(d.fields.map((f) => `${f.name}::${juliaType(f.type)}`).join("\n")) +
            "\nend");
          break;
        case "enum":
          out.push(`@enum ${d.name} ${d.variants.join(" ")}`);
          break;
        case "const": out.push(`const ${d.name} = ${expr(d.value, ctx)}`); break;
        case "alias": out.push(`const ${d.name} = ${juliaType(d.type)}`); break;
        case "comment": out.push(`# ${d.text}`); break;
        case "native":
          losses.t2(`native/${d.lang}`, "native block cannot emit as Julia");
          out.push(`# slop T2 native ${d.lang}: ${d.source}`);
          break;
      }
    }
    return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
  },
});

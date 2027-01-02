import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt} from "../ir";
import { Losses } from "../loss";
import { lex, Parser, type Tok } from "../parse";
import { definePreset } from "../preset";
import { indent, renameCalls } from "../emit";

// R preset. name <- function(...) -> fn, c(...) -> array, list(k = v) -> map,
// cat/print -> neutral print (emit cat(paste(...), "\n")), paste0 -> string
// concat/interp, length -> len, as.character/as.integer/as.numeric ->
// str/int/float, a:b / seq / seq_len -> range/forRange.
// Indexing is 1-based in R vs 0-based IR: rebased both ways (xs[[i]] lifts
// to xs[i - 1]); negative-index exclusion semantics differ, reported T1 once
// per module when a non-string index crosses. Dotted names (my.var) lift as
// member access and emit back identically.
// Formulas ~, pipes %>%, %in%, S4 classes, switch: T2.

const RESERVED = new Set(["function", "if", "else", "repeat", "while", "for",
  "in", "next", "break", "TRUE", "FALSE", "NULL", "Inf", "NaN", "NA",
  "NA_integer_", "NA_real_", "NA_complex_", "NA_character_"]);
const rName = (n: string) => (RESERVED.has(n) ? n + "_" : n);

function preprocess(src: string, losses: Losses): string {
  let out = "", i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) { if (src[j] === "\\") j++; j++; }
      out += src.slice(i, j + 1); i = j + 1; continue;
    }
    if (c === "#") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "$") { out += "."; i++; continue; } // m$a member (lexer would glue $a into ident)
    out += c; i++;
  }
  if (/~/.test(out)) losses.t2("r/formula", "formulas ~ are native-only");
  if (/%>%/.test(out)) losses.t2("r/pipe", "magrittr pipe %>% is native-only");
  if (/%in%/.test(out)) losses.t2("r/in", "%in% membership is native-only in this subset");
  if (/\b(setClass|setMethod|setGeneric)\s*\(/.test(out))
    losses.t2("r/s4", "S4 classes/methods are native-only");
  if (/\bswitch\s*\(/.test(out)) losses.t2("r/switch", "switch() is native-only in this subset");
  if (/\bsource\s*\(/.test(out)) losses.t2("r/source", "source() is native-only");
  if (/\b(assign|get|eval|parse)\s*\(/.test(out))
    losses.t2("r/eval", "assign/get/eval/parse metaprogramming is native-only");
  if (/\bNA\b/.test(out)) losses.t1("r/na", "NA lowered to null; missing-value semantics not preserved");
  if (/\b(Inf|NaN)\b/.test(out)) losses.t2("r/inf-nan", "Inf/NaN literals are native-only in this subset");
  if (/`/.test(out)) losses.t2("r/backtick-name", "backtick-quoted names are native-only");
  return out;
}

function rToks(src: string, losses: Losses): Tok[] {
  const raw = lex(src);
  const out: Tok[] = [];
  let vecNoted = false;
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i]!, n = raw[i + 1], n2 = raw[i + 2];
    if (t.value === "<" && n?.value === "-" && n.span.start === t.span.end) {
      out.push({ ...t, value: ":=", span: { ...t.span, end: n.span.end } }); i++; continue;
    }
    if (t.value === "<" && n?.value === "<" && n2?.value === "-") {
      losses.t1("r/superassign", "<<- superassignment lowered to plain assignment");
      out.push({ ...t, value: ":=" }); i += 2; continue;
    }
    if (t.value === "->") { // right assignment: refused, placeholder keeps parse alive
      losses.t2("r/right-assign", "-> right assignment is native-only in this subset");
      out.push({ ...t, value: ":=" }); continue;
    }
    if (t.value === "%" && n?.value === "%") { out.push({ ...t, value: "%" }); i++; continue; }
    if (t.value === "%" && n?.value === "/" && n2?.value === "%") {
      out.push({ ...t, value: "//" }); i += 2; continue;
    }
    if (t.value === "%" && n?.kind === "ident" && n2?.value === "%") {
      losses.t2("r/infix", `%${n.value}% infix operator is native-only`);
      out.push({ ...t, value: "==" }); i += 2; continue;
    }
    if (t.value === "^") { out.push({ ...t, value: "**" }); continue; }
    if (t.value === "$") { out.push({ ...t, value: "." }); continue; }
    if (t.value === "::") { out.push({ ...t, value: "." }); continue; } // pkg::fn -> member call
    if ((t.value === "[" || t.value === "]") && n?.value === t.value &&
        n.span.start === t.span.end) { // xs[[i]] extraction -> xs[i]
      out.push(t); i++; continue;
    }
    if ((t.value === "&" || t.value === "|") && n?.value !== t.value) {
      if (!vecNoted) {
        vecNoted = true;
        losses.t1("r/vector-logic", "vectorised &/| lowered to scalar &&/||");
      }
      out.push({ ...t, value: t.value + t.value }); continue;
    }
    out.push(t);
  }
  return out;
}

/** Expression plus R tails: a:b range. */
function parseE(p: Parser, losses: Losses): Expr {
  let e = p.parseExpr();
  if (p.is(":")) {
    p.next();
    const to = parseE(p, losses);
    e = { kind: "call", callee: { kind: "name", name: "range" },
      args: [e, { kind: "binary", op: "+", left: to, right: { kind: "int", value: 1 } }] };
  }
  return e;
}

type NamedArg = { name?: string; value: Expr };

/** Call with optional named args; special forms lowered here. */
function parseCall(p: Parser, losses: Losses, callee: string): Expr {
  p.expect("(");
  const args: NamedArg[] = [];
  if (!p.is(")")) {
    for (;;) {
      if (p.is("...")) {
        p.next();
        losses.t2("r/dots", "... argument is native-only");
        args.push({ value: { kind: "name", name: "args" } });
      } else if (p.peek().kind === "ident" && p.peek(1).value === "=") {
        const name = p.next().value; p.next();
        args.push({ name, value: parseE(p, losses) });
      } else if (p.is(",") || p.is(")")) {
        losses.t2("r/missing-arg", "missing call argument is native-only");
        args.push({ value: { kind: "null" } });
      } else args.push({ value: parseE(p, losses) });
      if (!p.match(",")) break;
      if (p.is(")")) break;
    }
  }
  p.expect(")");
  const vals = args.map((a) => a.value);
  const named = (n: string) => args.find((a) => a.name === n)?.value;

  switch (callee) {
    case "c": case "list": {
      if (args.some((a) => a.name)) {
        if (callee === "c")
          losses.t1("r/named-vector", "named c(...) vector lowered to map");
        return { kind: "map", entries: args.map((a, idx) => ({
          key: { kind: "string", value: a.name ?? String(idx + 1) } as Expr, value: a.value })) };
      }
      return { kind: "array", items: vals };
    }
    case "paste0": case "paste": {
      const sep = named("sep");
      const parts = args.filter((a) => a.name !== "sep" && a.name !== "collapse").map((a) => a.value);
      if (named("collapse"))
        losses.t1("r/paste-collapse", "paste collapse argument dropped");
      const joiner: Expr | null = callee === "paste"
        ? (sep ?? { kind: "string", value: " " }) : null;
      if (joiner && !(joiner.kind === "string" && joiner.value === ""))
        losses.t1("r/paste-sep", "paste separator lowered to literal concatenation");
      let acc: Expr = parts[0] ?? { kind: "string", value: "" };
      for (const part of parts.slice(1)) {
        if (joiner && !(joiner.kind === "string" && joiner.value === ""))
          acc = { kind: "binary", op: "+", left: acc, right: joiner };
        acc = { kind: "binary", op: "+", left: acc, right: part };
      }
      return acc;
    }
    case "cat": {
      let a = args.filter((x) => x.name !== "sep").map((x) => x.value);
      const last = a[a.length - 1];
      if (last?.kind === "string" && last.value.endsWith("\n")) {
        const trimmed = last.value.slice(0, -1);
        a = trimmed ? [...a.slice(0, -1), { kind: "string", value: trimmed }] : a.slice(0, -1);
      } else losses.t1("r/cat-newline", "cat adds no newline; neutral print does");
      // cat(paste(x, sep=" "), "\n") emitted form collapses back via paste rule
      return { kind: "call", callee: { kind: "name", name: "print" }, args: a };
    }
    case "print":
      losses.t1("r/print-format", "R print() formatting ([1] prefix) lowered to neutral print");
      return { kind: "call", callee: { kind: "name", name: "print" }, args: vals };
    case "seq_len":
      return { kind: "call", callee: { kind: "name", name: "range" },
        args: [{ kind: "int", value: 1 },
          { kind: "binary", op: "+", left: vals[0] ?? { kind: "int", value: 0 }, right: { kind: "int", value: 1 } }] };
    case "seq": {
      const from = named("from") ?? vals[0] ?? { kind: "int", value: 1 };
      const to = named("to") ?? vals[1];
      const by = named("by") ?? vals[2];
      if (by && !(by.kind === "int" && by.value === 1))
        losses.t2("r/seq-step", "seq step other than 1 has no IR equivalent");
      if (!to) return { kind: "call", callee: { kind: "name", name: "range" }, args: [from] };
      return { kind: "call", callee: { kind: "name", name: "range" },
        args: [from, { kind: "binary", op: "+", left: to, right: { kind: "int", value: 1 } }] };
    }
    case "sprintf":
      losses.t2("r/sprintf", "sprintf format strings are native-only in this subset");
      return { kind: "call", callee: { kind: "name", name: callee }, args: vals };
    default: {
      if (args.some((a) => a.name))
        losses.t1("r/named-arg", `named arguments to ${callee}() lowered to positional`);
      return { kind: "call", callee: { kind: "name", name: callee }, args: vals };
    }
  }
}

function parseParams(p: Parser, losses: Losses): Param[] {
  p.expect("(");
  const params: Param[] = [];
  while (!p.is(")") && !p.eof()) {
    if (p.is("...")) {
      p.next();
      losses.t2("r/dots", "... parameter is native-only");
      params.push({ name: "args" });
    } else {
      const name = p.ident();
      const def = p.match("=") ? parseE(p, losses) : undefined;
      params.push({ name, default: def });
    }
    if (!p.match(",")) break;
  }
  p.expect(")");
  return params;
}

function parseBody(p: Parser, losses: Losses, scope: Set<string>): Stmt[] {
  if (p.is("{")) {
    p.next();
    const body: Stmt[] = [];
    while (!p.is("}") && !p.eof()) {
      p.skipSemis();
      if (p.is("}")) break;
      const before = p.pos;
      const s = parseStmt(p, losses, scope);
      if (s) body.push(s);
      if (p.pos === before)
        throw new Error(`r: unexpected "${p.peek().value}" line ${p.peek().span.line}`);
    }
    p.expect("}");
    return body;
  }
  const s = parseStmt(p, losses, scope);
  return s ? [s] : [];
}

function parseFn(p: Parser, losses: Losses): { params: Param[]; body: Stmt[] } {
  p.expect("function");
  const params = parseParams(p, losses);
  const body = parseBody(p, losses, new Set(params.map((x) => x.name)));
  // implicit return of last expression
  const last = body[body.length - 1];
  if (last?.kind === "expr")
    body[body.length - 1] = { kind: "return", value: last.expr };
  return { params, body };
}

function parseStmt(p: Parser, losses: Losses, scope: Set<string>): Stmt | null {
  p.skipSemis();
  if (p.eof() || p.is("}")) return null;
  const t = p.peek();

  if (t.value === "if") {
    p.next(); p.expect("(");
    const cond = parseE(p, losses); p.expect(")");
    const then = parseBody(p, losses, new Set(scope));
    let els: Stmt[] | undefined;
    if (p.is("else")) {
      p.next();
      els = p.is("if") ? [parseStmt(p, losses, scope)!] : parseBody(p, losses, new Set(scope));
    }
    return { kind: "if", cond, then, else: els };
  }
  if (t.value === "while") {
    p.next(); p.expect("(");
    const cond = parseE(p, losses); p.expect(")");
    return { kind: "while", cond, body: parseBody(p, losses, new Set(scope)) };
  }
  if (t.value === "repeat") {
    p.next();
    losses.t1("r/repeat", "repeat lowered to while (TRUE)");
    return { kind: "while", cond: { kind: "bool", value: true },
      body: parseBody(p, losses, new Set(scope)) };
  }
  if (t.value === "for") {
    p.next(); p.expect("(");
    const name = p.ident();
    p.expect("in");
    const iter = parseE(p, losses);
    p.expect(")");
    const body = parseBody(p, losses, new Set([...scope, name]));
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
    // return(x) / return() — call hook would also work, but bare return is a stmt
    if (p.peek(1).value === "(") {
      p.next(); p.next();
      const value = p.is(")") ? undefined : parseE(p, losses);
      p.expect(")");
      return { kind: "return", value };
    }
    p.next();
    return { kind: "return" };
  }
  if (t.value === "break") { p.next(); return { kind: "break" }; }
  if (t.value === "next") { p.next(); return { kind: "continue" }; }
  if (t.value === "{") {
    const body = parseBody(p, losses, scope);
    return { kind: "if", cond: { kind: "bool", value: true }, then: body };
  }

  // assignment / expression; chained a <- b <- v
  const first = parseE(p, losses);
  if (p.is(":=") || (p.is("=") && first.kind === "name")) {
    p.next();
    if (p.is("function")) {
      const { params, body } = parseFn(p, losses);
      const lambda: Expr = { kind: "lambda", params, body };
      if (first.kind === "name" && !scope.has(first.name)) {
        scope.add(first.name);
        return { kind: "let", name: first.name, mutable: false, init: lambda };
      }
      return { kind: "assign", target: first, op: "=", value: lambda };
    }
    // chained assignment value
    const save = p.pos;
    let value: Expr;
    if (p.peek().kind === "ident" && p.peek(1).value === ":=") {
      const inner = parseStmt(p, losses, scope);
      value = inner?.kind === "let" ? { kind: "name", name: inner.name }
        : inner?.kind === "assign" ? inner.target : { kind: "null" };
      losses.t1("r/chained-assign", "chained assignment lowered to sequential assignments");
      const outer: Stmt = first.kind === "name" && !scope.has(first.name)
        ? { kind: "let", name: first.name, mutable: true, init: value }
        : { kind: "assign", target: first, op: "=", value };
      if (first.kind === "name") scope.add(first.name);
      return { kind: "if", cond: { kind: "bool", value: true },
        then: inner ? [inner, outer] : [outer] };
    }
    void save;
    value = parseE(p, losses);
    if (first.kind === "name" && !scope.has(first.name)) {
      scope.add(first.name);
      return { kind: "let", name: first.name, mutable: true, init: value };
    }
    return { kind: "assign", target: first, op: "=", value };
  }
  return { kind: "expr", expr: first };
}

function makeParser(source: string, losses: Losses): Parser {
  const p = new Parser(rToks(preprocess(source, losses), losses), "r");
  p.keywords = {
    TRUE: { kind: "bool", value: true }, FALSE: { kind: "bool", value: false },
    T: { kind: "bool", value: true }, F: { kind: "bool", value: false },
    NULL: { kind: "null" }, NA: { kind: "null" },
  };
  p.primaryHook = (pp) => {
    if (pp.is("function")) {
      const { params, body } = parseFn(pp, losses);
      return body.length === 1 && body[0]!.kind === "return" && body[0]!.value
        ? { kind: "lambda", params, body: body[0]!.value }
        : { kind: "lambda", params, body };
    }
    if (pp.peek().kind === "ident" && pp.peek(1).value === "(" &&
        !["if", "while", "for", "function"].includes(pp.peek().value)) {
      const name = pp.next().value;
      return parseCall(pp, losses, name);
    }
    return null;
  };
  return p;
}

/** Rebase indexes: R 1-based -> IR 0-based (string keys untouched). */
function rebase<T>(node: T, losses: Losses, state: { noted: boolean }): T {
  if (Array.isArray(node)) return node.map((n) => rebase(n, losses, state)) as T;
  if (node && typeof node === "object") {
    const o = { ...(node as Record<string, unknown>) };
    for (const k of Object.keys(o)) o[k] = rebase(o[k], losses, state);
    if (o.kind === "index") {
      const idx = o.index as Expr;
      if (idx.kind !== "string") {
        if (!state.noted) {
          state.noted = true;
          losses.t1("r/index-base",
            "R indexes from 1; rebased to 0-based IR (negative-index exclusion not preserved)");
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

function expr(e: Expr, ctx: Ctx): string {
  const self = (x: Expr) => expr(x, ctx);
  switch (e.kind) {
    case "int": return String(e.value);
    case "float": return Number.isInteger(e.value) ? e.value.toFixed(1) : String(e.value);
    case "bool": return e.value ? "TRUE" : "FALSE";
    case "string": return JSON.stringify(e.value);
    case "null": return "NULL";
    case "name": return rName(e.name);
    case "interp":
      return `paste0(${e.parts.map((x) => typeof x === "string"
        ? JSON.stringify(x) : self(x)).filter((s) => s !== '""').join(", ") || '""'})`;
    case "array": return e.items.length ? `c(${e.items.map(self).join(", ")})` : "list()";
    case "map":
      return `list(${e.entries.map(({ key, value }) =>
        key.kind === "string" && /^[A-Za-z.][A-Za-z0-9._]*$/.test(key.value)
          ? `${key.value} = ${self(value)}`
          : `${self(key)} = ${self(value)}`).join(", ")})`;
    case "binary": {
      if (e.op === "+" && (isStr(e.left) || isStr(e.right)))
        return `paste0(${self(e.left)}, ${self(e.right)})`;
      const op = { "**": "^", "%": "%%", "//": "%/%" }[e.op] ?? e.op;
      return `(${self(e.left)} ${op} ${self(e.right)})`;
    }
    case "unary": return e.op === "!" ? `(!${self(e.expr)})` : `${e.op}${self(e.expr)}`;
    case "call": {
      const args = e.args.map(self);
      if (e.callee.kind === "name") {
        switch (e.callee.name) {
          case "print":
            return args.length
              ? `cat(paste(${args.join(", ")}, sep = " "), "\\n", sep = "")`
              : `cat("\\n")`;
          case "len": return `length(${args[0] ?? "NULL"})`;
          case "str": return `as.character(${args[0] ?? '""'})`;
          case "int": return `as.integer(${args[0] ?? "0"})`;
          case "float": return `as.numeric(${args[0] ?? "0"})`;
          case "bool": return `as.logical(${args[0] ?? "FALSE"})`;
          case "range": {
            const [a, b] = e.args;
            if (a && b) return `(seq_len(max(0, (${self(b)}) - (${self(a)}))) + (${self(a)}) - 1)`;
            return `seq_len(${args[0] ?? "0"}) - 1`;
          }
          default: return `${rName(e.callee.name)}(${args.join(", ")})`;
        }
      }
      return `${self(e.callee)}(${args.join(", ")})`;
    }
    case "member": return `${self(e.object)}$${e.name}`;
    case "index": {
      const idx = e.index;
      if (idx.kind === "string") return `${self(e.object)}[[${JSON.stringify(idx.value)}]]`;
      if (!ctx.indexNoted) {
        ctx.indexNoted = true;
        ctx.losses.t1("r/index-base",
          "IR indexes from 0; rebased to 1-based R (negative-index exclusion not preserved)");
      }
      const rebased = idx.kind === "int" ? String(idx.value + 1)
        : idx.kind === "binary" && idx.op === "-" &&
          idx.right.kind === "int" && idx.right.value === 1 ? self(idx.left)
        : `(${self(idx)} + 1)`;
      return `${self(e.object)}[[${rebased}]]`;
    }
    case "lambda": {
      const params = e.params.map((x) =>
        x.name + (x.default ? ` = ${expr(x.default, ctx)}` : "")).join(", ");
      return Array.isArray(e.body)
        ? `function(${params}) {\n${indent(stmts(e.body, ctx))}\n}`
        : `function(${params}) ${self(e.body)}`;
    }
    case "await":
      ctx.losses.t1("r/await", "await dropped; R has no async model here");
      return self(e.expr);
    case "native":
      ctx.losses.t2(`native/${e.lang}`, "native block cannot emit as R");
      return `# slop T2 native ${e.lang}: ${e.source}`;
  }
}

function containsContinue(ss: Stmt[]): boolean {
  return ss.some((s) => s.kind === "continue" ||
    (s.kind === "if" && (containsContinue(s.then) || containsContinue(s.else ?? []))));
}

function stmt(s: Stmt, ctx: Ctx): string {
  const self = (x: Expr) => expr(x, ctx);
  switch (s.kind) {
    case "let": return `${rName(s.name)} <- ${s.init ? self(s.init) : "NULL"}`;
    case "assign":
      return s.op === "="
        ? `${self(s.target)} <- ${self(s.value)}`
        : `${self(s.target)} <- ${self(s.target)} ${s.op[0]} ${self(s.value)}`;
    case "return": return `return(${s.value ? self(s.value) : ""})`;
    case "expr": return self(s.expr);
    case "if": {
      let out = `if (${self(s.cond)}) {\n${indent(stmts(s.then, ctx))}\n}`;
      if (s.else?.length === 1 && s.else[0]!.kind === "if") {
        let cur = s.else[0] as Extract<Stmt, { kind: "if" }>;
        for (;;) {
          out += ` else if (${self(cur.cond)}) {\n${indent(stmts(cur.then, ctx))}\n}`;
          if (cur.else?.length === 1 && cur.else[0]!.kind === "if")
            cur = cur.else[0] as Extract<Stmt, { kind: "if" }>;
          else {
            if (cur.else) out += ` else {\n${indent(stmts(cur.else, ctx))}\n}`;
            break;
          }
        }
      } else if (s.else) out += ` else {\n${indent(stmts(s.else, ctx))}\n}`;
      return out;
    }
    case "while": return `while (${self(s.cond)}) {\n${indent(stmts(s.body, ctx))}\n}`;
    case "forRange": {
      const count = s.inclusive
        ? `max(0, (${self(s.to)}) - (${self(s.from)}) + 1)`
        : `max(0, (${self(s.to)}) - (${self(s.from)}))`;
      return `for (${rName(s.name)} in seq_len(${count}) + (${self(s.from)}) - 1) {\n${indent(stmts(s.body, ctx))}\n}`;
    }
    case "forEach":
      return `for (${rName(s.name)} in ${self(s.iter)}) {\n${indent(stmts(s.body, ctx))}\n}`;
    case "forC": {
      if (containsContinue(s.body))
        ctx.losses.t2("r/forc-continue", "continue in a C-style for cannot emit as R while (step would be skipped)");
      const init = s.init ? stmt(s.init, ctx) + "\n" : "";
      const step = s.step ? "\n" + indent(stmt(s.step, ctx)) : "";
      return `${init}while (${s.cond ? self(s.cond) : "TRUE"}) {\n${indent(stmts(s.body, ctx))}${step}\n}`;
    }
    case "break": return "break";
    case "continue": return "next";
    case "comment": return `# ${s.text}`;
    case "native":
      ctx.losses.t2(`native/${s.lang}`, "native block cannot emit as R");
      return `# slop T2 native ${s.lang}: ${s.source}`;
  }
}
const stmts = (ss: Stmt[], ctx: Ctx) => ss.map((s) => stmt(s, ctx)).join("\n");

export const r = definePreset({
  schema: "slop.preset/1", id: "lang/r", name: "R", extensions: ["r", "R"],
  // R integers are 32-bit; overflow yields NA + warning (closest schema
  // value "panic": loud, not wrapping). / is float division, %/% floors.
  semantics: { intOverflow: "panic", division: "float", truthiness: "strict-bool", null: "null", string: "utf8", async: "none", memory: "gc" },
  liftCalls: { cat: "print", print: "print", length: "len", "as.character": "str", "as.integer": "int", "as.numeric": "float" },
  emitCalls: { print: "cat", len: "length", str: "as.character", int: "as.integer", float: "as.numeric" },
  lift(source) {
    const losses = new Losses();
    const p = makeParser(source, losses);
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
      if ((p.is("library") || p.is("require")) && p.peek(1).value === "(") {
        p.next(); p.next();
        const mod = p.peek().kind === "str" ? p.next().value : p.ident();
        // skip remaining args
        let depth = 1;
        while (!p.eof() && depth > 0) {
          if (p.is("(")) depth++;
          if (p.is(")")) depth--;
          if (depth > 0) p.next(); else p.next();
        }
        decls.push({ kind: "import", source: mod });
        continue;
      }
      // name <- function(...) at top level -> fn decl
      if (p.peek().kind === "ident" && p.peek(1).value === ":=" && p.peek(2).value === "function") {
        const name = p.next().value;
        p.next();
        const { params, body } = parseFn(p, losses);
        decls.push({ kind: "fn", name, params, body, exported: true });
        scope.add(name);
        continue;
      }
      const before = p.pos;
      const s = parseStmt(p, losses, scope);
      if (p.pos === before)
        throw new Error(`r: unexpected "${p.peek().value}" line ${p.peek().span.line}`);
      if (s) {
        if (s.kind === "let" && s.init?.kind === "lambda" && Array.isArray(s.init.body)) {
          decls.push({ kind: "fn", name: s.name, params: s.init.params, body: s.init.body, exported: true });
        } else pushMain(s);
      }
    }
    const module = renameCalls<Module>(
      rebase<Module>({ decls }, losses, { noted: false }),
      { length: "len", "as.character": "str", "as.integer": "int",
        "as.numeric": "float", "as.logical": "bool" });
    return { module, losses };
  },
  emit(module) {
    const losses = new Losses();
    const ctx: Ctx = { losses, indexNoted: false };
    const out: string[] = [];
    for (const d of module.decls) {
      switch (d.kind) {
        case "import": {
          const mod = d.source.split(/[./]/).filter(Boolean).pop()!
            .replace(/[^A-Za-z0-9._]/g, "_");
          if (d.names?.length)
            losses.t1("r/import-names", `named imports from ${d.source} lowered to library(${mod})`);
          out.push(`library(${mod})`);
          break;
        }
        case "fn": {
          if (d.name === "_main") { out.push(stmts(d.body, ctx)); break; }
          if (d.async) losses.t1("r/async", "async fn emitted as plain function");
          const params = d.params.map((x) =>
            rName(x.name) + (x.default ? ` = ${expr(x.default, ctx)}` : "")).join(", ");
          out.push(`${rName(d.name)} <- function(${params}) {\n${indent(stmts(d.body, ctx))}\n}`);
          break;
        }
        case "struct": {
          losses.t1("r/struct", `struct ${d.name} lowered to a list constructor function`);
          const names = d.fields.map((f) => f.name);
          out.push(`${rName(d.name)} <- function(${names.join(", ")}) {\n` +
            `  list(${names.map((n) => `${n} = ${n}`).join(", ")})\n}`);
          break;
        }
        case "enum":
          losses.t1("r/enum", `enum ${d.name} lowered to a named list of strings`);
          out.push(`${rName(d.name)} <- list(${d.variants.map((v) => `${v} = ${JSON.stringify(v.toLowerCase())}`).join(", ")})`);
          break;
        case "const": out.push(`${rName(d.name)} <- ${expr(d.value, ctx)}`); break;
        case "alias": out.push(`# type ${d.name}`); break;
        case "comment": out.push(`# ${d.text}`); break;
        case "native":
          losses.t2(`native/${d.lang}`, "native block cannot emit as R");
          out.push(`# slop T2 native ${d.lang}: ${d.source}`);
          break;
      }
    }
    return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
  },
});

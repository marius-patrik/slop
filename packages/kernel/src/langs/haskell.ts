import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { definePreset } from "../preset";
import { indent } from "../emit";

// Haskell preset. Equations/guards/literal-pattern equations -> fn + if
// chains, data record -> struct, data sum (no payload) -> enum, do-blocks
// -> statements, putStrLn/print -> print, length -> len, show -> str,
// ++ and : -> +, Just x -> x, Nothing -> null, [a..b] -> range.
// Constructor patterns, typeclasses, monad operators, payload ADTs: T2.
// Nested if/case expressions encode as __if/__case calls and are T2
// (tail-position if/case convert to statements instead).

type Tok = { kind: "ident" | "con" | "num" | "str" | "op" | "punct" | "eof";
  value: string; line: number; col: number };

const SYMS = "!#$%&*+./<=>?@\\^|-~:";

function lexHs(src: string, losses: Losses): Tok[] {
  const toks: Tok[] = [];
  let i = 0, line = 1, col = 0;
  const adv = (n: number) => {
    for (let k = 0; k < n; k++) {
      if (src[i] === "\n") { line++; col = 0; } else col++;
      i++;
    }
  };
  while (i < src.length) {
    const c = src[i]!;
    if (c === " " || c === "\t" || c === "\r" || c === "\n") { adv(1); continue; }
    const startLine = line, startCol = col;
    if (src.startsWith("{-#", i)) {
      const end = src.indexOf("#-}", i);
      losses.t1("haskell/pragma", "pragma dropped; language extensions not modelled");
      adv((end < 0 ? src.length : end + 3) - i); continue;
    }
    if (src.startsWith("{-", i)) {
      let depth = 1; adv(2);
      while (i < src.length && depth > 0) {
        if (src.startsWith("{-", i)) { depth++; adv(2); }
        else if (src.startsWith("-}", i)) { depth--; adv(2); }
        else adv(1);
      }
      continue;
    }
    if (src.startsWith("--", i) && !SYMS.includes(src[i + 2] ?? " ")) {
      while (i < src.length && src[i] !== "\n") adv(1);
      continue;
    }
    if (c === '"') {
      adv(1); let val = "";
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\") {
          const n = src[i + 1];
          val += n === "n" ? "\n" : n === "t" ? "\t" : n === '"' ? '"' : n === "\\" ? "\\" : n ?? "";
          adv(2);
        } else { val += src[i]; adv(1); }
      }
      adv(1);
      toks.push({ kind: "str", value: val, line: startLine, col: startCol });
      continue;
    }
    if (c === "'" && src[i + 2] === "'") { // char literal
      const val = src[i + 1] === "\\" ? "" : src[i + 1]!;
      adv(3);
      toks.push({ kind: "str", value: val, line: startLine, col: startCol });
      continue;
    }
    if (/[0-9]/.test(c)) {
      let num = "";
      while (i < src.length && /[0-9_]/.test(src[i]!)) { num += src[i]; adv(1); }
      if (src[i] === "." && /[0-9]/.test(src[i + 1] ?? "")) {
        num += "."; adv(1);
        while (i < src.length && /[0-9]/.test(src[i]!)) { num += src[i]; adv(1); }
      }
      if (src[i] === "e" || src[i] === "E") {
        num += src[i]; adv(1);
        if (src[i] === "+" || src[i] === "-") { num += src[i]; adv(1); }
        while (i < src.length && /[0-9]/.test(src[i]!)) { num += src[i]; adv(1); }
      }
      toks.push({ kind: "num", value: num.replace(/_/g, ""), line: startLine, col: startCol });
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let id = "";
      while (i < src.length && /[A-Za-z0-9_']/.test(src[i]!)) { id += src[i]; adv(1); }
      // qualified name Data.List.sort / Map.fromList
      while (src[i] === "." && /[A-Za-z]/.test(src[i + 1] ?? "")) {
        id += "."; adv(1);
        while (i < src.length && /[A-Za-z0-9_']/.test(src[i]!)) { id += src[i]; adv(1); }
      }
      toks.push({ kind: /^[A-Z]/.test(id) && !id.includes(".") ||
        (id.includes(".") && /^[A-Z]/.test(id.split(".").pop()!)) ? "con" : "ident",
        value: id, line: startLine, col: startCol });
      continue;
    }
    if (c === "`") {
      adv(1); let id = "";
      while (i < src.length && src[i] !== "`") { id += src[i]; adv(1); }
      adv(1);
      toks.push({ kind: "op", value: "`" + id + "`", line: startLine, col: startCol });
      continue;
    }
    if ("()[]{},;".includes(c)) {
      toks.push({ kind: "punct", value: c, line: startLine, col: startCol });
      adv(1); continue;
    }
    if (SYMS.includes(c)) {
      let op = "";
      while (i < src.length && SYMS.includes(src[i]!)) { op += src[i]; adv(1); }
      toks.push({ kind: "op", value: op, line: startLine, col: startCol });
      continue;
    }
    adv(1); // unknown char
  }
  toks.push({ kind: "eof", value: "", line, col });
  return toks;
}

const KEYWORDS = ["if", "then", "else", "let", "in", "case", "of", "do", "where",
  "module", "import", "data", "type", "newtype", "class", "instance", "deriving",
  "foreign", "as", "hiding", "qualified"];

class P {
  pos = 0;
  layout: number[] = []; // stop consuming on a new line at col <= top
  constructor(public toks: Tok[], public losses: Losses) {}
  peek(k = 0): Tok { return this.toks[Math.min(this.pos + k, this.toks.length - 1)]!; }
  next(): Tok { return this.toks[this.pos++]!; }
  eof() { return this.peek().kind === "eof"; }
  is(v: string) { return this.peek().value === v; }
  match(v: string) { if (this.is(v)) { this.pos++; return true; } return false; }
  expect(v: string) {
    if (!this.match(v)) throw new Error(`haskell: expected "${v}" got "${this.peek().value}" line ${this.peek().line}`);
  }
  /** Next token starts a new layout block line (dedent) — expression ends. */
  dedented(): boolean {
    if (!this.layout.length) return false;
    const prev = this.toks[Math.max(0, this.pos - 1)]!;
    const t = this.peek();
    return t.line > prev.line && t.col <= this.layout[this.layout.length - 1]!;
  }
}

const name = (n: string): Expr => ({ kind: "name", name: n });
const call = (callee: Expr, args: Expr[]): Expr => ({ kind: "call", callee, args });

function calleeOf(id: string): Expr {
  const parts = id.split(".");
  let e: Expr = name(parts[0]!);
  for (const part of parts.slice(1)) e = { kind: "member", object: e, name: part };
  return e;
}

// ---- types ----
function parseType(p: P): Type {
  const t = parseTypeAtom(p);
  if (p.is("->")) { p.next(); const ret = parseType(p); return { kind: "fn", params: [t], ret }; }
  return t;
}
function parseTypeAtom(p: P): Type {
  const t = p.next();
  if (t.value === "[") { const of = parseType(p); p.expect("]"); return T.array(of); }
  if (t.value === "(") {
    if (p.match(")")) return T.void;
    const first = parseType(p);
    if (p.match(",")) {
      const rest = [first];
      do { rest.push(parseType(p)); } while (p.match(","));
      p.expect(")");
      p.losses.t1("haskell/tuple-type", "tuple type lowered to array of first component");
      return T.array(first);
    }
    p.expect(")");
    return first;
  }
  const base = t.value.split(".").pop()!;
  const arg = () => parseTypeAtom(p);
  switch (base) {
    case "Int": case "Integer": case "Int64": case "Word": return T.int;
    case "Double": case "Float": return T.float;
    case "Bool": return T.bool;
    case "String": case "Char": case "Text": return T.string;
    case "Maybe": return T.option(arg());
    case "IO": return arg();
    case "Map": { const k = arg(); const v = arg(); return T.map(k, v); }
    case "Either": { arg(); return T.option(arg()); }
    default:
      if (/^[a-z]/.test(base)) { p.losses.t1("haskell/type-var", `type variable ${base} lowered to any`); return T.any; }
      // named type with optional type arguments on the same line
      const args: Type[] = [];
      while ((p.peek().kind === "con" || p.peek().value === "[" || p.peek().value === "(") &&
             p.peek().line === t.line && !p.dedented())
        args.push(parseTypeAtom(p));
      return T.named(base, args.length ? args : undefined);
  }
}

// ---- expressions ----
const BIN: Record<string, { prec: number; right?: boolean; ir: string }> = {
  "$": { prec: 0, right: true, ir: "$" },
  "||": { prec: 2, right: true, ir: "||" },
  "&&": { prec: 3, right: true, ir: "&&" },
  "==": { prec: 4, ir: "==" }, "/=": { prec: 4, ir: "!=" },
  "<": { prec: 4, ir: "<" }, ">": { prec: 4, ir: ">" },
  "<=": { prec: 4, ir: "<=" }, ">=": { prec: 4, ir: ">=" },
  "++": { prec: 5, right: true, ir: "+" },
  ":": { prec: 5, right: true, ir: ":" },
  "+": { prec: 6, ir: "+" }, "-": { prec: 6, ir: "-" },
  "*": { prec: 7, ir: "*" }, "/": { prec: 7, ir: "/" },
  "`div`": { prec: 7, ir: "//" }, "`mod`": { prec: 7, ir: "mod" },
  "`quot`": { prec: 7, ir: "//" }, "`rem`": { prec: 7, ir: "%" },
  "^": { prec: 8, right: true, ir: "**" }, "**": { prec: 8, right: true, ir: "**" },
  "!!": { prec: 9, ir: "!!" },
  ".": { prec: 9, right: true, ir: "." },
};

function startsAtom(t: Tok): boolean {
  return t.kind === "num" || t.kind === "str" ||
    (t.kind === "ident" && !KEYWORDS.includes(t.value)) ||
    t.kind === "con" || ["(", "["].includes(t.value);
}

function parseExpr(p: P, minPrec = 0): Expr {
  let left: Expr;
  if (p.is("-") && p.peek(1).kind === "num") {
    p.next();
    const n = p.next();
    left = n.value.includes(".") || /e/i.test(n.value)
      ? { kind: "float", value: -parseFloat(n.value) }
      : { kind: "int", value: -parseInt(n.value) };
  } else if (p.is("not")) {
    p.next();
    left = { kind: "unary", op: "!", expr: parseExpr(p, 10) };
  } else left = parseApp(p);

  for (;;) {
    if (p.dedented()) return left;
    const t = p.peek();
    if (t.kind !== "op") return left;
    if (["<-", "=", "|", "::", "->", "=>"].includes(t.value)) return left;
    if (["$>", "<$>", "<*>", ">>=", ">>", "=<<", "<|>"].includes(t.value)) {
      p.losses.t2("haskell/monad-op", `operator ${t.value} is native-only`);
      p.next();
      const r = parseExpr(p, 1);
      left = call(name("__monadOp"), [left, r]);
      continue;
    }
    const info = BIN[t.value] ?? (t.value.startsWith("`")
      ? { prec: 7, ir: t.value } : undefined);
    if (!info || info.prec < minPrec) return left;
    p.next();
    const right = parseExpr(p, info.right ? info.prec : info.prec + 1);
    if (info.ir === "$") left = left.kind === "call" ? { ...left, args: [...left.args, right] } : call(left, [right]);
    else if (info.ir === ":") {
      p.losses.t1("haskell/cons", "cons x:xs lowered to [x] + xs");
      left = { kind: "binary", op: "+", left: { kind: "array", items: [left] }, right };
    } else if (info.ir === "!!") left = { kind: "index", object: left, index: right };
    else if (info.ir === ".") {
      p.losses.t1("haskell/compose", "function composition lowered to lambda");
      left = { kind: "lambda", params: [{ name: "_x" }],
        body: call(left, [call(right, [name("_x")])]) };
    } else if (info.ir.startsWith("`")) {
      const fn = info.ir.slice(1, -1);
      left = fn === "elem"
        ? { kind: "binary", op: "in", left, right }
        : call(calleeOf(fn), [left, right]);
    } else {
      if (t.value === "`quot`")
        p.losses.t1("haskell/quot", "quot truncates toward zero; IR // floors in targets");
      left = { kind: "binary", op: info.ir, left, right };
    }
  }
}

function parseApp(p: P): Expr {
  let e = parseAtom(p);
  for (;;) {
    if (p.dedented() || !startsAtom(p.peek())) return e;
    // application argument: atom only (parenthesise compound args)
    const arg = parseAtom(p);
    e = e.kind === "call" ? { ...e, args: [...e.args, arg] } : call(e, [arg]);
  }
}

function parseAtom(p: P): Expr {
  const t = p.next();
  if (t.kind === "num")
    return t.value.includes(".") || /e/i.test(t.value)
      ? { kind: "float", value: parseFloat(t.value) }
      : { kind: "int", value: parseInt(t.value) };
  if (t.kind === "str") return { kind: "string", value: t.value };
  if (t.value === "(") {
    if (p.match(")")) return { kind: "null" };
    // operator section (+ 1) / (1 +) — refuse precisely
    if (p.peek().kind === "op" && !["-", "\\"].includes(p.peek().value)) {
      p.losses.t2("haskell/section", "operator section is native-only");
      while (!p.is(")") && !p.eof()) p.next();
      p.expect(")");
      return name("__section");
    }
    const first = parseExpr(p);
    if (p.match(",")) {
      const items = [first];
      do { items.push(parseExpr(p)); } while (p.match(","));
      p.expect(")");
      p.losses.t1("haskell/tuple", "tuple lowered to array");
      return { kind: "array", items };
    }
    p.expect(")");
    return first;
  }
  if (t.value === "[") return parseList(p);
  if (t.value === "\\") {
    const params: Param[] = [];
    while (!p.is("->") && !p.eof()) {
      const pt = p.next();
      if (pt.kind === "ident") params.push({ name: pt.value });
      else { p.losses.t2("haskell/pattern-lambda", "pattern lambda parameter is native-only"); params.push({ name: `arg${params.length}` }); }
    }
    p.expect("->");
    const lb = parseTail(p);
    return { kind: "lambda", params,
      body: lb.length === 1 && lb[0]!.kind === "return" && lb[0]!.value ? lb[0]!.value : lb };
  }
  if (t.value === "if") {
    const cond = parseExpr(p);
    p.expect("then");
    const thenE = parseBranch(p);
    p.expect("else");
    const elseE = parseBranch(p);
    return call(name("__if"), [cond, thenE, elseE]);
  }
  if (t.value === "case") {
    const subject = parseExpr(p);
    p.expect("of");
    const branches: { pat: Expr | null; body: Expr }[] = [];
    const explicit = p.match("{");
    const altCol = p.peek().col;
    p.layout.push(altCol);
    while (!p.eof() && !p.is("}") && (explicit || p.peek().col >= altCol)) {
      p.match(";");
      if (p.is("}") || p.eof()) break;
      const pat = parsePattern(p);
      if (p.is("|")) {
        p.losses.t2("haskell/guard", "case guard is native-only");
        while (!p.is("->") && !p.eof()) p.next();
      }
      p.expect("->");
      const body = parseBranch(p);
      branches.push({ pat, body });
      p.match(";");
      if (!explicit && p.peek().col < altCol) break;
    }
    p.layout.pop();
    if (explicit) p.expect("}");
    // encode as __case(subject, pat, body, pat, body...) — tail converts
    const args: Expr[] = [subject];
    for (const b of branches) args.push(b.pat ?? name("_"), b.body);
    return call(name("__case"), args);
  }
  if (t.value === "let") {
    const stmts = parseLetBindings(p);
    p.expect("in");
    const body = parseTail(p);
    return call(name("__let"), [{ kind: "lambda", params: [], body: [...stmts, ...body] }]);
  }
  if (t.value === "do") return call(name("__do"), [{ kind: "lambda", params: [], body: parseDo(p) }]);
  if (t.kind === "ident" || t.kind === "con") {
    if (t.value === "True") return { kind: "bool", value: true };
    if (t.value === "False") return { kind: "bool", value: false };
    if (t.value === "Nothing") return { kind: "null" };
    if (t.value === "otherwise") return { kind: "bool", value: true };
    return calleeOf(t.value);
  }
  throw new Error(`haskell: unexpected "${t.value}" line ${t.line}`);
}

/** Branch of if/case: do-block and let become lambda-wrapped stmt lists. */
function parseBranch(p: P): Expr {
  if (p.is("do")) { p.next(); return { kind: "lambda", params: [], body: parseDo(p) }; }
  return parseExpr(p);
}

function parseList(p: P): Expr {
  if (p.match("]")) return { kind: "array", items: [] };
  const first = parseExpr(p);
  if (p.is("..")) {
    p.next();
    if (p.match("]")) {
      p.losses.t2("haskell/infinite-range", "infinite range [a..] is native-only");
      return call(name("range"), [first, first]);
    }
    const to = parseExpr(p);
    p.expect("]");
    return call(name("range"), [first,
      { kind: "binary", op: "+", left: to, right: { kind: "int", value: 1 } }]);
  }
  if (p.match(",")) {
    // [a, b..c] stepped range or plain list
    const second = parseExpr(p);
    if (p.is("..")) {
      p.losses.t2("haskell/range-step", "stepped range [a,b..c] has no IR equivalent");
      while (!p.is("]") && !p.eof()) p.next();
      p.expect("]");
      return call(name("range"), [first, second]);
    }
    const items = [first, second];
    while (p.match(",")) items.push(parseExpr(p));
    p.expect("]");
    return { kind: "array", items };
  }
  if (p.match("|")) {
    // list comprehension [body | x <- xs, cond]
    const genName = p.peek().kind === "ident" ? p.next().value : (p.losses.t2("haskell/pattern-comp", "comprehension pattern is native-only"), p.next(), "_x");
    p.expect("<-");
    const iter = parseExpr(p);
    let guard: Expr | undefined;
    while (p.match(",")) {
      if (p.peek().kind === "ident" && p.peek(1).value === "<-") {
        p.losses.t2("haskell/comp-generators", "multiple comprehension generators are native-only");
        p.next(); p.next(); parseExpr(p);
      } else guard = parseExpr(p);
    }
    p.expect("]");
    p.losses.t1("haskell/comprehension", "list comprehension lowered to map/filter calls");
    const src = guard
      ? call(name("filter"), [{ kind: "lambda", params: [{ name: genName }], body: guard }, iter])
      : iter;
    return call(name("map"), [{ kind: "lambda", params: [{ name: genName }], body: first }, src]);
  }
  p.expect("]");
  return { kind: "array", items: [first] };
}

/** Pattern: literal expr, variable name, _ -> null, constructor -> T2 marker. */
function parsePattern(p: P): Expr | null {
  const t = p.peek();
  if (t.value === "_") { p.next(); return null; }
  if (t.kind === "num" || t.kind === "str" || t.value === "True" || t.value === "False" ||
      t.value === "Nothing" || (t.value === "-" && p.peek(1).kind === "num"))
    return parseAtom(p);
  if (t.kind === "ident" && !KEYWORDS.includes(t.value)) { p.next(); return name(t.value); }
  // constructor / list / tuple pattern: consume up to -> or = at depth 0
  p.losses.t2("haskell/pattern", "constructor pattern is native-only");
  let depth = 0;
  while (!p.eof()) {
    const v = p.peek().value;
    if (depth === 0 && (v === "->" || v === "=" || v === "|")) break;
    if (["(", "[", "{"].includes(v)) depth++;
    if ([")", "]", "}"].includes(v)) { if (depth === 0) break; depth--; }
    p.next();
  }
  return name("__pattern");
}

function parseLetBindings(p: P): Stmt[] {
  const stmts: Stmt[] = [];
  const explicit = p.match("{");
  const bindCol = p.peek().col;
  p.layout.push(bindCol);
  while (!p.eof() && !p.is("in") && !p.is("}")) {
    p.match(";");
    if (p.is("in") || p.is("}") || p.eof()) break;
    if (!explicit && p.peek().col < bindCol) break;
    const t = p.peek();
    if (t.kind === "ident" && p.peek(1).value === "=") {
      const varName = p.next().value; p.next();
      stmts.push({ kind: "let", name: varName, mutable: false, init: parseExpr(p) });
    } else if (t.kind === "ident") {
      // local function binding f x = ...
      const fnName = p.next().value;
      const params: Param[] = [];
      while (p.peek().kind === "ident" && !p.is("=")) params.push({ name: p.next().value });
      p.expect("=");
      stmts.push({ kind: "let", name: fnName, mutable: false,
        init: { kind: "lambda", params, body: parseTail(p) } });
    } else {
      p.losses.t2("haskell/pattern-let", "pattern let binding is native-only");
      while (!p.eof() && p.peek().line === t.line) p.next();
    }
    p.match(";");
  }
  p.layout.pop();
  if (explicit) p.expect("}");
  return stmts;
}

function parseDo(p: P): Stmt[] {
  const stmts: Stmt[] = [];
  const explicit = p.match("{");
  if (p.eof()) return stmts;
  const stmtCol = p.peek().col;
  p.layout.push(stmtCol);
  while (!p.eof() && !p.is("}")) {
    p.match(";");
    if (p.is("}") || p.eof()) break;
    if (!explicit && p.peek().col < stmtCol) break;
    if (p.is("let")) {
      p.next();
      // let in do-block: bindings until dedent (no `in`)
      const bindCol = p.peek().col;
      p.layout.push(bindCol);
      while (!p.eof() && p.peek().col >= stmtCol && p.peek().kind === "ident" &&
             (p.peek(1).value === "=" || p.peek().col > stmtCol)) {
        const varName = p.next().value;
        const params: Param[] = [];
        while (p.peek().kind === "ident" && !p.is("=")) params.push({ name: p.next().value });
        if (!p.match("=")) break;
        const init = params.length
          ? { kind: "lambda", params, body: parseTail(p) } as Expr
          : parseExpr(p);
        stmts.push({ kind: "let", name: varName, mutable: false, init });
        p.match(";");
        if (p.peek().col <= stmtCol) break;
      }
      p.layout.pop();
      continue;
    }
    if (p.peek().kind === "ident" && p.peek(1).value === "<-") {
      const varName = p.next().value; p.next();
      const action = parseExpr(p);
      p.losses.t1("haskell/do-bind", "monadic bind x <- action lowered to let");
      stmts.push({ kind: "let", name: varName, mutable: false, init: action });
      continue;
    }
    const e = parseExpr(p);
    stmts.push(...tailStmts(e, p.losses, false));
    p.match(";");
  }
  p.layout.pop();
  if (explicit) p.expect("}");
  return stmts;
}

/** Tail position: __if/__case/__let/__do become statements; else return. */
function tailStmts(e: Expr, losses: Losses, isReturn = true): Stmt[] {
  if (e.kind === "call" && e.callee.kind === "name") {
    if (e.callee.name === "__if") {
      const branch = (b: Expr): Stmt[] =>
        b.kind === "lambda" && Array.isArray(b.body) ? b.body : tailStmts(b, losses, isReturn);
      return [{ kind: "if", cond: e.args[0]!, then: branch(e.args[1]!), else: branch(e.args[2]!) }];
    }
    if (e.callee.name === "__case") {
      const subject = e.args[0]!;
      let out: Stmt[] | undefined;
      for (let i = e.args.length - 2; i >= 1; i -= 2) {
        const pat = e.args[i]!, bodyE = e.args[i + 1]!;
        const body = bodyE.kind === "lambda" && Array.isArray(bodyE.body)
          ? bodyE.body : tailStmts(bodyE, losses, isReturn);
        if (pat.kind === "name" && pat.name === "_") out = body;
        else if (pat.kind === "name") out = [{ kind: "let", name: pat.name, mutable: false, init: subject }, ...body];
        else out = [{ kind: "if",
          cond: { kind: "binary", op: "==", left: subject, right: pat }, then: body, else: out }];
      }
      return out ?? [];
    }
    if (e.callee.name === "__let" || e.callee.name === "__do") {
      const lam = e.args[0] as Extract<Expr, { kind: "lambda" }>;
      return Array.isArray(lam.body) ? lam.body : tailStmts(lam.body, losses, isReturn);
    }
  }
  return isReturn ? [{ kind: "return", value: e }] : [{ kind: "expr", expr: e }];
}

function parseTail(p: P): Stmt[] {
  return tailStmts(parseExpr(p), p.losses);
}

/** Remaining __if/__case anywhere = nested expression position: T2. */
function checkNested<T>(node: T, losses: Losses): T {
  if (Array.isArray(node)) { node.forEach((n) => checkNested(n, losses)); return node; }
  if (node && typeof node === "object") {
    const o = node as Record<string, unknown>;
    if (o.kind === "call" && (o.callee as Expr)?.kind === "name") {
      const n = (o.callee as Extract<Expr, { kind: "name" }>).name;
      if (n === "__if") losses.t2("haskell/if-expr", "nested if-expression is native-only (tail if converts)");
      if (n === "__case") losses.t2("haskell/case-expr", "nested case-expression is native-only (tail case converts)");
      if (n === "__let" || n === "__do") losses.t2("haskell/do-expr", "nested let/do expression is native-only");
    }
    for (const k of Object.keys(o)) checkNested(o[k], losses);
  }
  return node;
}

/** Just x -> x, head -> index 0, fst/snd, return/pure/id, Map.fromList -> map. */
function transform<T>(node: T, losses: Losses): T {
  if (Array.isArray(node)) return node.map((n) => transform(n, losses)) as T;
  if (node && typeof node === "object") {
    const o = { ...(node as Record<string, unknown>) };
    for (const k of Object.keys(o)) o[k] = transform(o[k], losses);
    if (o.kind === "call") {
      const callee = o.callee as Expr;
      const args = o.args as Expr[];
      const flat = callee.kind === "name" ? callee.name
        : callee.kind === "member" && callee.object.kind === "name"
          ? `${callee.object.name}.${callee.name}` : null;
      if (flat === "Just" && args.length === 1) {
        losses.t1("haskell/just", "Just x lowered to x (Maybe wrapper dropped)");
        return args[0] as T;
      }
      if ((flat === "return" || flat === "pure" || flat === "id") && args.length === 1) return args[0] as T;
      if (flat === "head" && args.length === 1)
        return { kind: "index", object: args[0], index: { kind: "int", value: 0 } } as T;
      if ((flat === "fst" || flat === "snd") && args.length === 1)
        return { kind: "index", object: args[0], index: { kind: "int", value: flat === "fst" ? 0 : 1 } } as T;
      if (flat === "Map.fromList" && args.length === 1 && args[0]!.kind === "array") {
        const entries = (args[0] as Extract<Expr, { kind: "array" }>).items
          .filter((x) => x.kind === "array" && x.items.length === 2)
          .map((x) => ({ key: (x as Extract<Expr, { kind: "array" }>).items[0]!,
                         value: (x as Extract<Expr, { kind: "array" }>).items[1]! }));
        return { kind: "map", entries } as T;
      }
      if (flat === "error" && args.length === 1)
        return call(name("throw"), args) as T;
    }
    if (o.kind === "name" && o.name === "undefined") {
      losses.t2("haskell/undefined", "undefined/bottom is native-only");
      return { kind: "null" } as T;
    }
    return o as T;
  }
  return node;
}

// ---- emit ----

const RESERVED = ["type", "data", "module", "where", "let", "in", "case", "of", "do",
  "if", "then", "else", "import", "class", "instance", "deriving", "newtype", "as"];
const hsName = (n: string) => {
  let s = /^[A-Z][A-Z0-9_]*$/.test(n) ? n.toLowerCase() : n.charAt(0).toLowerCase() + n.slice(1);
  s = s.replace(/[^A-Za-z0-9_']/g, "_");
  return RESERVED.includes(s) ? s + "'" : s;
};
const isStr = (e: Expr) => e.kind === "string" || e.kind === "interp" || e.kind === "array";

function hsType(t?: Type): string {
  if (!t) return "a";
  switch (t.kind) {
    case "int": return "Int"; case "float": return "Double"; case "bool": return "Bool";
    case "string": return "String"; case "void": return "()"; case "any": return "a";
    case "array": return `[${hsType(t.of)}]`;
    case "map": return `Map.Map ${hsType(t.key)} ${hsType(t.value)}`;
    case "option": return `Maybe ${hsType(t.of)}`;
    case "named": return t.args?.length ? `${t.name} ${t.args.map(hsType).join(" ")}` : t.name;
    case "fn": return `(${t.params.map(hsType).join(" -> ")} -> ${hsType(t.ret)})`;
  }
}

function expr(e: Expr, losses: Losses): string {
  const self = (x: Expr) => expr(x, losses);
  switch (e.kind) {
    case "int": case "float": return e.value < 0 ? `(${e.value})` : String(e.value);
    case "bool": return e.value ? "True" : "False";
    case "string": return JSON.stringify(e.value);
    case "null": return "Nothing";
    case "name": return e.name === "this" ? "self" : hsName(e.name);
    case "interp": {
      const parts = e.parts.map((x) => typeof x === "string"
        ? JSON.stringify(x) : `(show ${self(x)})`).filter((s) => s !== '""');
      return parts.length ? `(${parts.join(" ++ ")})` : '""';
    }
    case "array": return `[${e.items.map(self).join(", ")}]`;
    case "map":
      return `Map.fromList [${e.entries.map(({ key, value }) =>
        `(${self(key)}, ${self(value)})`).join(", ")}]`;
    case "binary": {
      if (e.op === "//") return `(${self(e.left)} \`div\` ${self(e.right)})`;
      if (e.op === "mod") return `(${self(e.left)} \`mod\` ${self(e.right)})`;
      if (e.op === "%") return `(${self(e.left)} \`rem\` ${self(e.right)})`;
      if (e.op === "in") return `(${self(e.left)} \`elem\` ${self(e.right)})`;
      if (e.op === "+" && (isStr(e.left) || isStr(e.right)))
        return `(${self(e.left)} ++ ${self(e.right)})`;
      const op = { "!=": "/=", "**": "^" }[e.op] ?? e.op;
      return `(${self(e.left)} ${op} ${self(e.right)})`;
    }
    case "unary": return e.op === "!" ? `(not ${self(e.expr)})` : `(${e.op}${self(e.expr)})`;
    case "call": {
      const args = e.args.map(self);
      if (e.callee.kind === "name") {
        const arg = (i: number, d: string) => args[i] ?? d;
        switch (e.callee.name) {
          case "print":
            if (args.length === 1 && (e.args[0]!.kind === "string" || e.args[0]!.kind === "interp"))
              return `putStrLn ${arg(0, '""')}`;
            if (args.length <= 1) return `print ${arg(0, '""')}`;
            return `putStrLn (${args.map((a) => `(show ${a})`).join(' ++ " " ++ ')})`;
          case "len": return `(length ${arg(0, "[]")})`;
          case "str": return `(show ${arg(0, '""')})`;
          case "int": return `(floor ${arg(0, "0")})`;
          case "float": return `(fromIntegral ${arg(0, "0")})`;
          case "bool": losses.t1("haskell/bool", "bool() conversion dropped"); return arg(0, "False");
          case "throw": return `(error ${arg(0, '"error"')})`;
          case "input": return "getLine";
          case "range": return `[${arg(0, "0")}..(${arg(1, "0")} - 1)]`;
          case "__if": return `(if ${arg(0, "True")} then ${arg(1, "()")} else ${arg(2, "()")})`;
          default:
            if (/^[A-Z]/.test(e.callee.name)) {
              const only = e.args[0];
              if (e.args.length === 1 && only?.kind === "map")
                return `${e.callee.name} { ${only.entries.map(({ key, value }) =>
                  `${key.kind === "string" ? key.value : self(key)} = ${self(value)}`).join(", ")} }`;
              return `(${e.callee.name}${args.length ? " " + args.join(" ") : ""})`;
            }
            return `(${hsName(e.callee.name)}${args.length ? " " + args.join(" ") : ""})`;
        }
      }
      return `(${self(e.callee)}${args.length ? " " + args.join(" ") : ""})`;
    }
    case "member": return `(${e.name} ${self(e.object)})`;
    case "index":
      return e.index.kind === "string"
        ? `(${self(e.object)} Map.! ${self(e.index)})`
        : `(${self(e.object)} !! ${self(e.index)})`;
    case "lambda": {
      const params = e.params.map((x) => hsName(x.name)).join(" ");
      return Array.isArray(e.body)
        ? `(\\${params} -> ${bodyExpr(e.body, losses)})`
        : `(\\${params} -> ${self(e.body)})`;
    }
    case "await": losses.t1("haskell/await", "await dropped"); return self(e.expr);
    case "native": losses.t2(`native/${e.lang}`, "native block cannot emit as Haskell"); return `-- slop T2 native ${e.lang}: ${e.source}`;
  }
}

function hasEffect(ss: Stmt[]): boolean {
  return ss.some((s) =>
    (s.kind === "expr") || s.kind === "forEach" || s.kind === "forRange" ||
    s.kind === "while" || s.kind === "forC" ||
    (s.kind === "if" && (hasEffect(s.then) || (s.else ? hasEffect(s.else) : false))) ||
    (s.kind === "let" && s.init?.kind === "call" &&
      s.init.callee.kind === "name" && ["print", "input"].includes(s.init.callee.name)));
}

/** Pure statement list -> expression (let/if folding). */
function bodyExpr(ss: Stmt[], losses: Losses): string {
  if (!ss.length) return "()";
  const [first, ...rest] = ss as [Stmt, ...Stmt[]];
  switch (first.kind) {
    case "return": return first.value ? expr(first.value, losses) : "()";
    case "let":
      return `let ${hsName(first.name)} = ${first.init ? expr(first.init, losses) : "Nothing"} in ${bodyExpr(rest, losses)}`;
    case "assign":
      losses.t1("haskell/assign", "assignment emitted as shadowing let");
      return `let ${expr(first.target, losses)} = ${first.op === "="
        ? expr(first.value, losses)
        : `(${expr(first.target, losses)} ${first.op[0]} ${expr(first.value, losses)})`} in ${bodyExpr(rest, losses)}`;
    case "if": {
      const thenE = bodyExpr(first.then, losses);
      const elseE = first.else ? bodyExpr(first.else, losses) : "undefined";
      if (!first.else) losses.t1("haskell/if-no-else", "if without else emitted with undefined else branch");
      const ifE = `if ${expr(first.cond, losses)} then ${thenE} else ${elseE}`;
      return rest.length ? `let _ = ${ifE} in ${bodyExpr(rest, losses)}` : ifE;
    }
    case "expr":
      losses.t1("haskell/expr-stmt", "expression statement in pure body bound to _");
      return `let _ = ${expr(first.expr, losses)} in ${bodyExpr(rest, losses)}`;
    case "comment": return bodyExpr(rest, losses);
    default:
      losses.t2(`haskell/${first.kind}`, `${first.kind} has no pure Haskell form`);
      return bodyExpr(rest, losses);
  }
}

/** Effectful statement list -> do-block lines. */
function doStmts(ss: Stmt[], losses: Losses): string {
  const lines: string[] = [];
  for (const s of ss) {
    switch (s.kind) {
      case "let": lines.push(`let ${hsName(s.name)} = ${s.init ? expr(s.init, losses) : "Nothing"}`); break;
      case "assign":
        losses.t1("haskell/assign", "assignment emitted as shadowing let");
        lines.push(`let ${expr(s.target, losses)} = ${s.op === "="
          ? expr(s.value, losses)
          : `(${expr(s.target, losses)} ${s.op[0]} ${expr(s.value, losses)})`}`);
        break;
      case "return": lines.push(`return ${s.value ? expr(s.value, losses) : "()"}`); break;
      case "expr": lines.push(expr(s.expr, losses)); break;
      case "if": {
        lines.push(`if ${expr(s.cond, losses)}`);
        lines.push(indent(`then do\n${indent(doStmts(s.then, losses) || "return ()")}`));
        lines.push(indent(`else do\n${indent(s.else ? doStmts(s.else, losses) : "return ()")}`));
        break;
      }
      case "forEach":
        lines.push(`mapM_ (\\${hsName(s.name)} -> do\n${indent(doStmts(s.body, losses) || "return ()")}) ${expr(s.iter, losses)}`);
        break;
      case "forRange": {
        const to = s.inclusive ? expr(s.to, losses) : `(${expr(s.to, losses)} - 1)`;
        lines.push(`mapM_ (\\${hsName(s.name)} -> do\n${indent(doStmts(s.body, losses) || "return ()")}) [${expr(s.from, losses)}..${to}]`);
        break;
      }
      case "while": case "forC":
        losses.t2("haskell/while", "while loop has no direct Haskell form; recursion required");
        lines.push("return () -- slop T2 haskell/while");
        break;
      case "break": case "continue":
        losses.t2(`haskell/${s.kind}`, `no ${s.kind} in Haskell do-blocks`);
        lines.push(`return () -- slop T2 haskell/${s.kind}`);
        break;
      case "comment": lines.push(`-- ${s.text}`); break;
      case "native":
        losses.t2(`native/${s.lang}`, "native block cannot emit as Haskell");
        lines.push(`return () -- slop T2 native ${s.lang}`);
        break;
    }
  }
  return lines.join("\n");
}

type Equation = { params: (Expr | null)[]; guards?: { cond: Expr; body: Stmt[] }[]; body: Stmt[] };

export const haskell = definePreset({
  schema: "slop.preset/1", id: "lang/haskell", name: "Haskell", extensions: ["hs", "lhs"],
  semantics: { intOverflow: "wrap", division: "floor", truthiness: "strict-bool", null: "option", string: "utf8", async: "future", memory: "gc" },
  liftCalls: { putStrLn: "print", putStr: "print", print: "print", length: "len", show: "str", getLine: "input" },
  emitCalls: { print: "putStrLn", len: "length", str: "show", input: "getLine" },
  lift(source) {
    const losses = new Losses();
    if (/\bunsafePerformIO\b/.test(source))
      losses.t2("haskell/unsafe", "unsafePerformIO is native-only");
    const p = new P(lexHs(source, losses), losses);
    const decls: Decl[] = [];
    const signatures = new Map<string, Type>();
    const equations = new Map<string, Equation[]>();
    const order: string[] = [];
    let moduleName: string | undefined;

    const skipDecl = () => {
      const line = p.peek().line;
      while (!p.eof() && (p.peek().line === line || p.peek().col > 0)) p.next();
    };

    while (!p.eof()) {
      const t = p.peek();
      if (t.col > 0) { p.next(); continue; } // stray indented token
      if (t.value === "module") {
        p.next();
        moduleName = p.next().value;
        if (moduleName === "Main") moduleName = undefined; // canonical default
        while (!p.eof() && !p.is("where")) p.next();
        p.expect("where");
        continue;
      }
      if (t.value === "import") {
        p.next();
        p.match("qualified");
        const source = p.next().value;
        let alias: string | undefined;
        const names: string[] = [];
        if (p.match("as")) alias = p.next().value;
        if (p.match("hiding")) losses.t1("haskell/hiding", "import hiding list dropped");
        if (p.match("(")) {
          while (!p.is(")") && !p.eof()) {
            if (p.peek().kind === "ident" || p.peek().kind === "con") names.push(p.next().value);
            else p.next();
          }
          p.expect(")");
        }
        decls.push({ kind: "import", source, names: names.length ? names : undefined, alias });
        continue;
      }
      if (t.value === "data" || t.value === "newtype") {
        const kw = p.next().value;
        const typeName = p.next().value;
        while (p.peek().kind === "ident" && p.peek().line === t.line) p.next(); // type vars
        if (p.match("=")) {
          const variants: string[] = [];
          let fields: { name: string; type?: Type }[] | null = null;
          let payload = false;
          for (;;) {
            const con = p.next().value;
            variants.push(con);
            if (p.match("{")) {
              fields = [];
              while (!p.is("}") && !p.eof()) {
                const fname = p.next().value;
                p.expect("::");
                fields.push({ name: fname, type: parseType(p) });
                if (!p.match(",")) break;
              }
              p.expect("}");
            } else {
              // constructor payload types until | / deriving / dedent
              while (!p.eof() && !p.is("|") && !p.is("deriving") &&
                     !(p.peek().col === 0 && p.peek().line > t.line)) {
                payload = true;
                parseTypeAtom(p);
              }
            }
            if (!p.match("|")) break;
          }
          if (p.match("deriving")) {
            losses.t1("haskell/deriving", "deriving clause dropped");
            if (p.match("(")) { while (!p.is(")") && !p.eof()) p.next(); p.expect(")"); }
            else if (p.peek().kind === "con") p.next();
          }
          if (kw === "newtype") {
            decls.push({ kind: "alias", name: typeName, type: T.named(variants[0] ?? typeName) });
            losses.t1("haskell/newtype", "newtype lowered to type alias");
          } else if (fields && variants.length === 1) {
            decls.push({ kind: "struct", name: typeName, fields, exported: true });
          } else {
            if (payload) losses.t2("haskell/adt", "ADT constructors with payload are native-only");
            decls.push({ kind: "enum", name: typeName, variants, exported: true });
          }
        } else skipDecl();
        continue;
      }
      if (t.value === "type") {
        p.next();
        const typeName = p.next().value;
        while (p.peek().kind === "ident" && p.peek().line === t.line && !p.is("=")) p.next();
        p.expect("=");
        decls.push({ kind: "alias", name: typeName, type: parseType(p) });
        continue;
      }
      if (t.value === "class" || t.value === "instance" || t.value === "foreign") {
        losses.t2(`haskell/${t.value}`, `${t.value} declarations are native-only`);
        skipDecl();
        continue;
      }
      if (t.kind === "ident" || t.kind === "con") {
        // signature: name (, name)* :: type
        if ((p.peek(1).value === "::") ||
            (p.peek(1).value === "," && p.peek(3).value === "::")) {
          const names = [p.next().value];
          while (p.match(",")) names.push(p.next().value);
          p.expect("::");
          p.layout.push(0);
          const sig = parseType(p);
          p.layout.pop();
          for (const n of names) signatures.set(n, sig);
          continue;
        }
        // equation: name patterns (= rhs | guards) [where ...]
        const fnName = p.next().value;
        const params: (Expr | null)[] = [];
        while (!p.is("=") && !p.is("|") && !p.eof() &&
               !(p.peek().col === 0 && p.peek().line > t.line))
          params.push(parsePattern(p));
        let guards: Equation["guards"];
        let body: Stmt[] = [];
        p.layout.push(0);
        if (p.is("|")) {
          guards = [];
          while (p.match("|")) {
            const cond = parseExpr(p);
            p.expect("=");
            guards.push({ cond, body: parseTail(p) });
          }
        } else {
          p.expect("=");
          body = parseTail(p);
        }
        if (p.is("where")) {
          p.next();
          const binds = parseLetBindings(p);
          if (guards) guards = guards.map((g) => ({ ...g, body: [...binds, ...g.body] }));
          else body = [...binds, ...body];
        }
        p.layout.pop();
        if (!equations.has(fnName)) { equations.set(fnName, []); order.push(fnName); }
        equations.get(fnName)!.push({ params, guards, body });
        continue;
      }
      p.next(); // unknown top-level token, skip
    }

    for (const fnName of order) {
      const eqs = equations.get(fnName)!;
      const sig = signatures.get(fnName);
      const sigParams: Type[] = [];
      let sigRet: Type | undefined;
      if (sig) {
        let cur: Type = sig;
        while (cur.kind === "fn") { sigParams.push(cur.params[0]!); cur = cur.ret; }
        sigRet = cur;
      }
      const arity = eqs[0]!.params.length;
      const plain = eqs.length === 1 && !eqs[0]!.guards &&
        eqs[0]!.params.every((x) => x?.kind === "name");
      if (arity === 0 && eqs.length === 1 && !eqs[0]!.guards) {
        const body = eqs[0]!.body;
        if (fnName === "main") {
          decls.push({ kind: "fn", name: "main", params: [], ret: T.void, body, exported: true });
        } else if (body.length === 1 && body[0]!.kind === "return" &&
                   body[0]!.value?.kind === "lambda") {
          const lam = body[0]!.value as Extract<Expr, { kind: "lambda" }>;
          decls.push({ kind: "fn", name: fnName, params: lam.params, ret: sigRet,
            body: Array.isArray(lam.body) ? lam.body : [{ kind: "return", value: lam.body }],
            exported: true });
        } else if (body.length === 1 && body[0]!.kind === "return" && body[0]!.value) {
          decls.push({ kind: "const", name: fnName, type: sigRet, value: body[0]!.value, exported: true });
        } else {
          losses.t1("haskell/io-binding", `top-level binding ${fnName} with do/if body lowered to fn`);
          decls.push({ kind: "fn", name: fnName, params: [], ret: sigRet, body, exported: true });
        }
        continue;
      }
      if (plain) {
        const params = eqs[0]!.params.map((x, i) => ({
          name: (x as Extract<Expr, { kind: "name" }>).name, type: sigParams[i],
        }));
        decls.push({ kind: "fn", name: fnName, params, ret: sigRet, body: eqs[0]!.body, exported: true });
        continue;
      }
      // pattern / guard equations -> if chain over arg0..argN
      const params = Array.from({ length: arity }, (_, i) => ({ name: `arg${i}`, type: sigParams[i] }));
      let chain: Stmt[] | undefined;
      for (let i = eqs.length - 1; i >= 0; i--) {
        const eq = eqs[i]!;
        const binds: Stmt[] = [];
        const conds: Expr[] = [];
        eq.params.forEach((pat, idx) => {
          if (pat === null) return;
          if (pat.kind === "name" && pat.name !== "__pattern")
            binds.push({ kind: "let", name: pat.name, mutable: false, init: name(`arg${idx}`) });
          else if (pat.kind !== "name")
            conds.push({ kind: "binary", op: "==", left: name(`arg${idx}`), right: pat });
        });
        const variants = eq.guards ?? [{ cond: { kind: "bool", value: true } as Expr, body: eq.body }];
        let inner: Stmt[] | undefined = chain;
        for (let g = variants.length - 1; g >= 0; g--) {
          const all = [...conds, ...(variants[g]!.cond.kind === "bool" &&
            (variants[g]!.cond as Extract<Expr, { kind: "bool" }>).value ? [] : [variants[g]!.cond])];
          if (!all.length) inner = [...binds, ...variants[g]!.body];
          else inner = [...binds, { kind: "if",
            cond: all.reduce((a, b) => ({ kind: "binary", op: "&&", left: a, right: b }) as Expr),
            then: variants[g]!.body, else: inner }];
        }
        chain = inner;
      }
      if (!chain?.some((s) => s.kind !== "if"))
        losses.t1("haskell/non-exhaustive", `equations for ${fnName} may be non-exhaustive; no fallback in IR`);
      decls.push({ kind: "fn", name: fnName, params, ret: sigRet, body: chain ?? [], exported: true });
    }

    const module = transform<Module>({ name: moduleName, decls }, losses);
    // rename stdlib calls to neutral
    const renamed = JSON.parse(JSON.stringify(module, (_k, v) => v)) as Module;
    const rename = (node: unknown): void => {
      if (Array.isArray(node)) { node.forEach(rename); return; }
      if (node && typeof node === "object") {
        const o = node as Record<string, unknown>;
        if (o.kind === "call" && (o.callee as Expr)?.kind === "name") {
          const n = (o.callee as Extract<Expr, { kind: "name" }>).name;
          const table: Record<string, string> = {
            putStrLn: "print", putStr: "print", length: "len", show: "str", getLine: "input",
          };
          if (table[n]) o.callee = name(table[n]!);
        }
        for (const k of Object.keys(o)) rename(o[k]);
      }
    };
    rename(renamed);
    checkNested(renamed, losses);
    return { module: renamed, losses };
  },
  emit(module) {
    const losses = new Losses();
    const out: string[] = [];
    const needsMap = JSON.stringify(module).includes('"map"');
    out.push(`module ${module.name && /^[A-Z][\w.]*$/.test(module.name) ? module.name : "Main"} where`);
    if (needsMap) out.push("import qualified Data.Map as Map");
    for (const d of module.decls) {
      switch (d.kind) {
        case "import":
          if (/^[A-Z][\w.]*$/.test(d.source))
            out.push(`import ${d.source}${d.names?.length ? ` (${d.names.join(", ")})` : ""}${d.alias ? ` as ${d.alias}` : ""}`);
          else { losses.t1("haskell/import", `import ${d.source} has no Haskell module form; comment only`); out.push(`-- import ${d.source}`); }
          break;
        case "fn": {
          const isMain = d.name === "_main" || d.name === "main";
          const fname = isMain ? "main" : hsName(d.name);
          if (d.async) losses.t1("haskell/async", "async fn emitted as plain function");
          if (d.params.some((x) => x.default))
            losses.t1("haskell/default-param", "parameter defaults dropped; Haskell has none");
          const effectful = isMain || d.ret?.kind === "void" || hasEffect(d.body);
          if (isMain) out.push("main :: IO ()");
          else if (d.ret || d.params.some((x) => x.type)) {
            const parts = d.params.map((x) => hsType(x.type));
            const ret = effectful && d.ret && d.ret.kind !== "void"
              ? `IO ${hsType(d.ret)}` : hsType(d.ret);
            out.push(`${fname} :: ${[...parts, ret].join(" -> ")}`);
          }
          const params = d.params.map((x) => hsName(x.name)).join(" ");
          if (effectful) {
            out.push(`${fname}${params ? " " + params : ""} = do\n${indent(doStmts(d.body, losses) || "return ()")}`);
          } else {
            out.push(`${fname}${params ? " " + params : ""} = ${bodyExpr(d.body, losses)}`);
          }
          break;
        }
        case "struct": {
          const unknown = d.fields.some((f) => !f.type);
          if (unknown) losses.t1("haskell/struct-field-type", "untyped fields share one type variable a");
          out.push(`data ${d.name}${unknown ? " a" : ""} = ${d.name} { ${d.fields.map((f) =>
            `${hsName(f.name)} :: ${hsType(f.type)}`).join(", ")} } deriving (Show)`);
          break;
        }
        case "enum":
          out.push(`data ${d.name} = ${d.variants.join(" | ")} deriving (Show, Eq)`);
          break;
        case "const":
          if (d.type) out.push(`${hsName(d.name)} :: ${hsType(d.type)}`);
          out.push(`${hsName(d.name)} = ${expr(d.value, losses)}`);
          break;
        case "alias": out.push(`type ${d.name} = ${hsType(d.type)}`); break;
        case "comment": out.push(`-- ${d.text}`); break;
        case "native": losses.t2(`native/${d.lang}`, "native block cannot emit as Haskell"); out.push(`-- slop T2 native ${d.lang}: ${d.source}`); break;
      }
    }
    return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
  },
});

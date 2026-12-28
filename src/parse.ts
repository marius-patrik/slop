// Shared lexer + expression parser. Language files supply statement/decl grammar.
import type { Expr, Param, Span, Stmt, Type } from "./ir";
import { T } from "./ir";
import { switchToIf } from "./emit";

const switchToIfCore = (subject: Expr, cases: { values: Expr[] | null; body: Stmt[] }[]): Stmt[] =>
  switchToIf(subject, cases, { fallthrough: true });

/** Build a try stmt, mirroring the first handler into the legacy fields. */
function tryStmtOf(body: Stmt[],
  catches: { name?: string; type?: string; body: Stmt[] }[],
  finallyBody?: Stmt[]): Stmt {
  const first = catches[0];
  return { kind: "try", body,
    catchName: first?.name, catchType: first?.type, catchBody: first?.body,
    catches: catches.length > 1 ? catches : undefined, finallyBody };
}

/** Rename bare self/cls to canonical this (Python method bodies). */
function renameSelf<T>(node: T): T {
  if (Array.isArray(node)) return node.map(renameSelf) as T;
  if (node && typeof node === "object") {
    const o = { ...(node as Record<string, unknown>) };
    if (o.kind === "name" && (o.name === "self" || o.name === "cls")) o.name = "this";
    for (const k of Object.keys(o)) o[k] = renameSelf(o[k]);
    return o as T;
  }
  return node;
}

/** Yield in this function's own body (not a nested lambda/class). */
function containsYield(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(containsYield);
  if (!node || typeof node !== "object") return false;
  const o = node as Record<string, unknown>;
  if (o.kind === "yield") return true;
  if (o.kind === "lambda") return false;
  return Object.values(o).some(containsYield);
}

/** Rewrite `break` targeting the enclosing loop (not nested loops or
 *  lambdas) to `flag = false; break` — loop-else desugar. */
function flagBreaks(stmts: Stmt[], flag: string): Stmt[] {
  const out: Stmt[] = [];
  for (const s of stmts) {
    if (s.kind === "break") {
      out.push({ kind: "assign", target: { kind: "name", name: flag },
        op: "=", value: { kind: "bool", value: false } }, s);
    } else if (s.kind === "if") out.push({ ...s,
      then: flagBreaks(s.then, flag),
      else: s.else ? flagBreaks(s.else, flag) : undefined });
    else if (s.kind === "try") out.push({ ...s,
      body: flagBreaks(s.body, flag),
      catchBody: s.catchBody ? flagBreaks(s.catchBody, flag) : undefined,
      catches: s.catches?.map((c) => ({ ...c, body: flagBreaks(c.body, flag) })),
      finallyBody: s.finallyBody ? flagBreaks(s.finallyBody, flag) : undefined });
    else out.push(s); // nested loops/lambdas own their breaks
  }
  return out;
}

export type Tok = {
  kind: "num" | "str" | "interp" | "regex" | "ident" | "punct" | "comment" | "newline" | "indent" | "dedent" | "eof";
  value: string;
  parts?: (string | string)[]; // interp: alternating literal / source-expr; regex: [flags]
  span: Span;
};

const IDENT_START = /[\p{L}_$]/u;
const IDENT_PART = /[\p{L}\p{N}_$]/u;

/** Decode one backslash escape at src[i] === "\\". Returns [text, consumed].
 *  Python keeps unknown escapes verbatim ("\d" stays backslash-d, as in
 *  CPython); JS-style languages drop the backslash ("\d" === "d"). */
function decodeEscape(src: string, i: number, python: boolean): [string, number] {
  const n = src[i + 1] ?? "";
  const simple: Record<string, string> = {
    n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v",
    "\\": "\\", "'": "'", '"': '"',
  };
  if (python) simple.a = "\x07";
  else { simple["`"] = "`"; simple.$ = "$"; }
  if (n in simple) return [simple[n]!, 2];
  if (n === "\n") return ["", 2]; // line continuation inside a string
  if (n === "\r") return ["", src[i + 2] === "\n" ? 3 : 2];
  if (/[0-7]/.test(n)) { // octal (python/C/Java; JS legacy)
    let j = i + 1, v = 0, count = 0;
    while (count < 3 && /[0-7]/.test(src[j] ?? "")) { v = v * 8 + Number(src[j]); j++; count++; }
    return [String.fromCodePoint(Math.min(v, 0x10ffff)), j - i];
  }
  if (n === "x" && /^[0-9a-fA-F]{2}$/.test(src.slice(i + 2, i + 4)))
    return [String.fromCharCode(parseInt(src.slice(i + 2, i + 4), 16)), 4];
  if (n === "u" && src[i + 2] === "{") {
    const close = src.indexOf("}", i + 3);
    const hex = close > 0 ? src.slice(i + 3, close) : "";
    if (/^[0-9a-fA-F]+$/.test(hex))
      return [String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff)), close - i + 1];
  }
  if (n === "u" && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6)))
    return [String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16)), 6];
  if (python && n === "U" && /^[0-9a-fA-F]{8}$/.test(src.slice(i + 2, i + 10)))
    return [String.fromCodePoint(Math.min(parseInt(src.slice(i + 2, i + 10), 16), 0x10ffff)), 10];
  return python ? ["\\" + n, 2] : [n, 2];
}

const PUNCTS = ["===", "!==", "...", "**=", "//=", "??=", "||=", "&&=", "<<=", ">>=",
  "&=", "|=", "^=", "?->", "->", "=>", "==", "!=", "<=", ">=", "&&", "||",
  "+=", "-=", "*=", "/=", "%=", "++", "--", "**", "//", "::", "..=", "..", "?.", "??", ":=",
  "<<", ">>", "(", ")", "{", "}", "[", "]", ";", ",", ":", ".", "?", "+", "-", "*", "/", "%",
  "<", ">", "=", "!", "&", "|", "^", "~", "@", "#", "$"];

export function lex(src: string, opts: { python?: boolean } = {}): Tok[] {
  const toks: Tok[] = [];
  let i = 0, line = 1;
  let prevTok: Tok | undefined; // last meaningful token (regex/division, .5)
  const push = (kind: Tok["kind"], value: string, start: number, parts?: string[]) => {
    const tok: Tok = { kind, value, parts, span: { start, end: i, line } };
    toks.push(tok);
    if (kind !== "comment" && kind !== "newline" && kind !== "indent" && kind !== "dedent")
      prevTok = tok;
  };
  const indents = [0];
  let lineStart = true;
  let depth = 0; // python: newline/indent are suppressed inside brackets
  if (src.charCodeAt(0) === 0xfeff) i++; // BOM
  if (src.startsWith("#!", i) && src[i + 2] !== "[") { // shebang (not Rust #![attr])
    const start = i;
    while (i < src.length && src[i] !== "\n") i++;
    push("comment", src.slice(start, i).trim(), start);
  }
  // Scan a braced interpolation body (i is just past "{" / "${"), returning
  // its source. String literals inside are skipped whole, so a "}" inside
  // quotes (f"{d['}']}") does not close the interpolation early.
  const scanBraced = (): string => {
    let depth = 1, expr = "";
    while (i < src.length && depth > 0) {
      const ch = src[i]!;
      if (ch === '"' || ch === "'" || ch === "`") {
        expr += ch; i++;
        while (i < src.length && src[i] !== ch) {
          if (src[i] === "\\") { expr += src.slice(i, i + 2); i += 2; continue; }
          if (ch === "`" && src[i] === "$" && src[i + 1] === "{") {
            expr += "${"; i += 2; expr += scanBraced() + "}"; continue;
          }
          if (src[i] === "\n") line++;
          expr += src[i]; i++;
        }
        if (i < src.length) { expr += src[i]; i++; }
        continue;
      }
      if (ch === "/" && src[i + 1] === "*") {
        const end = src.indexOf("*/", i + 2);
        const stop = end < 0 ? src.length : end + 2;
        expr += src.slice(i, stop); i = stop; continue;
      }
      if (ch === "{") depth++;
      if (ch === "}") { depth--; if (depth === 0) { i++; break; } }
      if (ch === "\n") line++;
      expr += ch; i++;
    }
    return expr;
  };

  while (i < src.length) {
    const c = src[i]!;
    if (c === "\n") {
      line++; i++;
      if (opts.python && depth === 0) { push("newline", "\n", i - 1); lineStart = true; }
      else if (opts.python) lineStart = false;
      continue;
    }
    if (opts.python && c === "\\" && (src[i + 1] === "\n" || (src[i + 1] === "\r" && src[i + 2] === "\n"))) {
      i += src[i + 1] === "\n" ? 2 : 3; line++; lineStart = false; continue; // explicit line joining
    }
    if (opts.python && lineStart && depth === 0) {
      let j = i, col = 0;
      while (src[j] === " " || src[j] === "\t" || src[j] === "\r") { col += src[j] === "\t" ? 4 : src[j] === " " ? 1 : 0; j++; }
      if (src[j] === "\n" || j >= src.length) { i = j; continue; }
      if (src[j] === "#") { i = j; lineStart = false; continue; }
      if (col > indents[indents.length - 1]!) { indents.push(col); push("indent", "", i); }
      while (col < indents[indents.length - 1]!) { indents.pop(); push("dedent", "", i); }
      i = j; lineStart = false; continue;
    }
    if (c === " " || c === "\t" || c === "\r") { i++; continue; }
    const start = i;
    // comments
    // python mode: // is floor division, # is the comment marker
    if ((!opts.python && c === "/" && src[i + 1] === "/") || (opts.python && c === "#")) {
      while (i < src.length && src[i] !== "\n") i++;
      push("comment", src.slice(start, i).replace(/^\/\/|^#/, "").trim(), start); continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      i += 2; while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) { if (src[i] === "\n") line++; i++; }
      i += 2; push("comment", src.slice(start, i).replace(/^\/\*|\*\/$/g, "").trim(), start); continue;
    }
    // strings (incl. python f"", TS ``, rust format handled at call level)
    const prefix = opts.python ? /^[rRbBuUfF]{1,2}(?=["'])/.exec(src.slice(i, i + 3))?.[0] : undefined;
    const fstr = !!prefix && /[fF]/.test(prefix);
    const raw = !!prefix && /[rR]/.test(prefix);
    if (c === '"' || c === "'" || c === "`" || prefix) {
      const q = prefix ? src[i + prefix.length]! : c;
      i += prefix ? prefix.length + 1 : 1;
      const triple = opts.python && q !== "`" && src.startsWith(q.repeat(2), i);
      if (triple) i += 2;
      let val = ""; const parts: string[] = []; let cur = "";
      const interp = q === "`" || fstr;
      while (i < src.length && (triple ? !src.startsWith(q.repeat(3), i) : src[i] !== q)) {
        if (src[i] === "\\") {
          if (raw) { // r"\"" keeps both chars; the quote does not terminate
            const pair = src.slice(i, i + 2);
            val += pair; cur += pair; i += pair.length; continue;
          }
          const [decoded, consumed] = decodeEscape(src, i, !!opts.python);
          if (src.slice(i, i + consumed).includes("\n")) line++;
          val += decoded; cur += decoded; i += consumed; continue;
        }
        if (fstr && src[i] === "{" && src[i + 1] === "{") { val += "{"; cur += "{"; i += 2; continue; }
        if (fstr && src[i] === "}" && src[i + 1] === "}") { val += "}"; cur += "}"; i += 2; continue; }
        if (interp && ((q === "`" && src[i] === "$" && src[i + 1] === "{") || (fstr && src[i] === "{"))) {
          parts.push(cur); cur = "";
          i += q === "`" ? 2 : 1;
          parts.push(scanBraced()); continue;
        }
        if (src[i] === "\n") line++;
        val += src[i]; cur += src[i]; i++;
      }
      i += triple ? 3 : 1; // closing quote(s)
      if (interp && parts.length) { parts.push(cur); push("interp", val, start, parts); }
      else push("str", val, start);
      continue;
    }
    // regex literal vs division: a "/" where an operand cannot precede it
    // (start, operator, opener, keyword) starts a regex; after a value it
    // is division. Python has no regex literals. The scan must close on
    // the same line with valid JS flags, else it falls back to punct —
    // that keeps paths (XPath /store/book) and ~/ , %/% intact.
    if (c === "/" && !opts.python && src[i + 1] !== "/" && src[i + 1] !== "*") {
      const kw = ["return", "typeof", "case", "delete", "void", "yield", "await", "else", "do", "throw", "new"];
      const canRegex = !prevTok ||
        (prevTok.kind === "punct" && ![")", "]", "++", "--", ".", "?.", "?->", "::"].includes(prevTok.value)) ||
        (prevTok.kind === "ident" && kw.includes(prevTok.value));
      if (canRegex) {
        let j = i + 1, inClass = false, pattern = "", closed = false;
        while (j < src.length && src[j] !== "\n") {
          const ch = src[j]!;
          if (ch === "\\") { pattern += src.slice(j, j + 2); j += 2; continue; }
          if (ch === "[") inClass = true;
          if (ch === "]") inClass = false;
          if (ch === "/" && !inClass) { closed = true; break; }
          pattern += ch; j++;
        }
        if (closed && pattern && !pattern.startsWith(" ") && !pattern.startsWith("*")) {
          let k = j + 1, flags = "";
          while (k < src.length && /[a-z]/.test(src[k]!)) flags += src[k++];
          const flagsOk = /^[dgimsuvy]*$/.test(flags) && new Set(flags).size === flags.length;
          const after = src[k] ?? "";
          if (flagsOk && !IDENT_PART.test(after)) {
            i = k; push("regex", pattern, start, [flags]); continue;
          }
        }
      }
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? "") &&
        !(prevTok && (["ident", "num", "str", "interp", "regex"].includes(prevTok.kind) ||
          [")", "]", "++", "--"].includes(prevTok.value))))) {
      let num = "";
      if (c === "0" && (src[i + 1] === "x" || src[i + 1] === "X")) {
        num += src[i++] + src[i++];
        while (i < src.length && /[0-9a-fA-F_]/.test(src[i]!)) num += src[i++];
        // hex float 0x1.8p1 (C/Java): normalize to a decimal token
        if ((src[i] === "." && /[0-9a-fA-F]/.test(src[i + 1] ?? "")) || src[i] === "p" || src[i] === "P") {
          let frac = "";
          if (src[i] === ".") { i++; while (i < src.length && /[0-9a-fA-F_]/.test(src[i]!)) frac += src[i++]; }
          let exp = 0;
          if (src[i] === "p" || src[i] === "P") {
            i++; let sign = 1;
            if (src[i] === "+" || src[i] === "-") { sign = src[i] === "-" ? -1 : 1; i++; }
            let e = ""; while (i < src.length && /[0-9]/.test(src[i]!)) e += src[i++];
            exp = sign * Number(e || "0");
          }
          const intPart = parseInt(num.slice(2).replace(/_/g, "") || "0", 16);
          const fracPart = frac ? parseInt(frac.replace(/_/g, ""), 16) / 16 ** frac.replace(/_/g, "").length : 0;
          num = String((intPart + fracPart) * 2 ** exp);
        }
      } else if (c === "0" && (src[i + 1] === "b" || src[i + 1] === "B" || src[i + 1] === "o" || src[i + 1] === "O")) {
        const base = src[i + 1] === "b" || src[i + 1] === "B" ? 2 : 8;
        i += 2;
        let digits = "";
        while (i < src.length && /[0-9_]/.test(src[i]!)) digits += src[i++];
        num = String(parseInt(digits.replace(/_/g, "") || "0", base));
      } else {
        while (i < src.length && /[0-9_]/.test(src[i]!)) num += src[i++];
        // fraction only if single dot followed by digit (1..3 is a range);
        // trailing dot is a float (5.) unless a member name follows (5.toString)
        if (src[i] === "." && /[0-9]/.test(src[i + 1] ?? "")) {
          num += src[i++];
          while (i < src.length && /[0-9_]/.test(src[i]!)) num += src[i++];
        } else if (num && src[i] === "." && src[i + 1] !== "." &&
            !IDENT_START.test(src[i + 1] ?? " ")) {
          num += src[i++];
        }
        if (src[i] === "e" || src[i] === "E") {
          // exponent only when digits follow (1else is 1 + suffix/ident)
          const m = /^[eE][+-]?[0-9][0-9_]*/.exec(src.slice(i));
          if (m) { num += m[0]; i += m[0].length; }
        }
      }
      // rust/go/js suffixes (u64, f32, L, n for bigint)
      while (i < src.length && /[a-zA-Z]/.test(src[i]!)) i++;
      push("num", num.replace(/_/g, ""), start); continue;
    }
    if (IDENT_START.test(c)) {
      let id = "";
      while (i < src.length && IDENT_PART.test(src[i]!)) id += src[i++];
      push("ident", id, start); continue;
    }
    const p = PUNCTS.find((x) => src.startsWith(x, i) && !(opts.python && x === "::"));
    if (p) {
      i += p.length;
      if (p === "(" || p === "[" || p === "{") depth++;
      if (p === ")" || p === "]" || p === "}") depth = Math.max(0, depth - 1);
      push("punct", p, start); continue;
    }
    i++; // unknown char, skip (loss recorded by caller if it matters)
  }
  if (opts.python) {
    push("newline", "\n", i);
    while (indents.length > 1) { indents.pop(); push("dedent", "", i); }
  }
  toks.push({ kind: "eof", value: "", span: { start: i, end: i, line } });
  return toks;
}

export class Parser {
  pos = 0;
  constructor(public toks: Tok[], public lang: string) {}
  peek(k = 0): Tok { return this.toks[Math.min(this.pos + k, this.toks.length - 1)]!; }
  next(): Tok { return this.toks[this.pos++]!; }
  eof() { return this.peek().kind === "eof"; }
  is(v: string) { return this.peek().value === v; }
  match(v: string) { if (this.is(v)) { this.pos++; return true; } return false; }
  expect(v: string) {
    this.skipComments();
    if (!this.match(v)) throw new Error(`${this.lang}: expected "${v}" got "${this.peek().value}" line ${this.peek().span.line}`);
  }
  // Comments inside an expression (1 + 2 with a comment between, or a
  // Python argument list with a # note) are dropped here; statement-level
  // comments are the language files' business and are only skipped where
  // an expression or name is required.
  skipComments() { while (this.peek().kind === "comment") this.pos++; }
  /** Value of the next non-comment token (comments not consumed). */
  peekPastComments(): string {
    let k = 0;
    while (this.peek(k).kind === "comment") k++;
    return this.peek(k).value;
  }
  ident(): string {
    this.skipComments();
    const t = this.next();
    if (t.kind !== "ident") throw new Error(`${this.lang}: expected name got "${t.value}" line ${t.span.line}`);
    return t.value;
  }
  skipNewlines() { while (this.peek().kind === "newline") this.pos++; }
  skipSemis() { while (this.match(";") || this.peek().kind === "newline") { if (this.peek().kind === "newline") this.pos++; } }

  // ---- expressions (shared precedence) ----
  // hooks set by language files
  primaryHook?: (p: Parser) => Expr | null;
  postfixSameLine = false; // ruby: '(' on next line is a new statement, not a call
  keywords: Record<string, Expr> = {};       // true/false/null/None...
  opMap: Record<string, string> = {};        // and->&&, ===->==, etc.
  // opt-in grammar extensions (default off: other presets' grammars rely on
  // parseExpr stopping at ? / | / & / : etc.)
  ternary = false;    // cond ? a : b  (php elvis ?: when elvis=true)
  condExpr = false;   // python: a if cond else b
  elvis = false;
  coalesce = false;   // a ?? b -> binary "??" (never ||)
  bitwise = false;    // & | ^ << >> levels
  bitwiseHigh = false; // python/ruby: & | ^ bind tighter than comparisons
  sliceIndex = false; // xs[a:b:c] -> slice(xs, a|null, b|null, c?)
  spread = false;     // ...x in array/call -> __spread(x); {...m} -> __spread entry
  /** Loss sink for shared-grammar approximations (async-for, dispose
   *  protocol, dropped type text...). Language files should wire this to
   *  their Losses; until they do, these approximations are unreported —
   *  the constructs were previously T2 refusals or silent drops. */
  onLoss?: (tier: "T1" | "T2", construct: string, detail: string) => void;
  /** Nested Python class names seen so far: calls to them are
   *  constructor calls (IR `new`), like top-level class instantiation. */
  classNames = new Set<string>();
  /** Core nested-generator bodies only: `yield` is an IR yield expr.
   *  Off at top level, where language files own generator handling
   *  (their Decl has no generator flag set by core). */
  yieldExpr = false;
  private tempSeq = 0;
  private paramPrelude: Stmt[] = [];

  parseExpr(): Expr {
    const e = this.parseCoalesce();
    if ((this.condExpr && this.peekPastComments() === "if") ||
        (this.ternary && this.peekPastComments() === "?")) this.skipComments();
    if (this.condExpr && this.is("if")) {
      this.next();
      const cond = this.parseCoalesce();
      this.expect("else");
      return { kind: "ternary", cond, then: e, else: this.parseExpr() };
    }
    if (this.ternary && this.is("?")) {
      this.next();
      const then = this.elvis && this.is(":") ? e : this.parseExpr();
      this.expect(":");
      return { kind: "ternary", cond: e, then, else: this.parseExpr() };
    }
    return e;
  }
  private parseCoalesce(): Expr {
    let l = this.parseOr();
    if (!this.coalesce) return l;
    for (;;) {
      if (this.peekPastComments() === "??") this.skipComments();
      if (!this.is("??")) return l;
      this.next(); l = { kind: "binary", op: "??", left: l, right: this.parseOr() };
    }
  }
  private bin(next: () => Expr, ops: string[]): Expr {
    let l = next();
    for (;;) {
      // mid-expression comment only when an operator actually follows it,
      // so a trailing comment stays for the statement parser
      const ahead = this.peekPastComments();
      if (ops.includes(this.opMap[ahead] ?? ahead)) this.skipComments();
      const raw = this.peek().value;
      const op = this.opMap[raw] ?? raw;
      if (!ops.includes(op) || this.peek().kind === "eof") return l;
      // don't consume `in`/`of` etc unless mapped
      if (!ops.includes(raw) && !(raw in this.opMap)) return l;
      this.next();
      const r = next();
      l = { kind: "binary", op, left: l, right: r };
    }
  }
  parseOr() { return this.bin(() => this.parseAnd(), ["||"]); }
  parseAnd() {
    // Python/Ruby/Perl `not` binds looser than comparisons:
    // not a == b  is  not (a == b),  and  a and not b  groups as a and (not b)
    if (["python", "ruby", "perl"].includes(this.lang))
      return this.bin(() => this.parseNot(), ["&&"]);
    return this.bin(() => this.bitwiseHigh ? this.parseEq() : this.parseBitOr(), ["&&"]);
  }
  private parseNot(): Expr {
    this.skipComments();
    if (this.is("not")) {
      this.next();
      return { kind: "unary", op: "!", expr: this.parseNotOperand() };
    }
    return this.bitwiseHigh ? this.parseEq() : this.parseBitOr();
  }
  private parseNotOperand(): Expr {
    this.skipComments();
    if (this.is("not")) { this.next(); return { kind: "unary", op: "!", expr: this.parseNotOperand() }; }
    return this.bitwiseHigh ? this.parseEq() : this.parseBitOr();
  }
  parseBitOr() {
    if (!this.bitwise) return this.parseEq();
    return this.bin(() => this.parseBitXor(), ["|"]);
  }
  parseBitXor() { return this.bin(() => this.parseBitAnd(), ["^"]); }
  parseBitAnd() { return this.bin(() => this.bitwiseHigh ? this.parseShift() : this.parseEq(), ["&"]); }
  parseEq() { return this.bin(() => this.parseCmp(), ["==", "!="]); }
  parseCmp(): Expr {
    // `in` is membership only in TS/Python; OCaml/F#/etc use it as syntax.
    const ops = this.lang === "typescript"
      ? ["<", "<=", ">", ">=", "in", "instanceof"]
      : this.lang === "python" ? ["<", "<=", ">", ">=", "in"]
      : ["<", "<=", ">", ">="];
    const operand = () => this.bitwiseHigh && this.bitwise ? this.parseBitOr() : this.parseShift();
    if (this.lang !== "python") return this.bin(operand, ops);
    // Python: chained comparisons 0 < x < 10, `not in`, `is` / `is not`.
    let l = operand();
    const cmpOp = (): string | null => {
      const ahead = this.peekPastComments();
      if (ops.includes(ahead) || ahead === "not" || ahead === "is") this.skipComments();
      const v = this.peek().value;
      if (ops.includes(v)) { this.next(); return v; }
      if (v === "not" && this.peek(1).value === "in") { this.next(); this.next(); return "not in"; }
      if (v === "is") {
        this.next();
        if (this.match("not")) return "is not";
        return "is";
      }
      return null;
    };
    let op = cmpOp();
    if (!op) return l;
    let out: Expr | null = null;
    while (op) {
      const r = operand();
      const node: Expr = { kind: "binary", op, left: l, right: r };
      out = out ? { kind: "binary", op: "&&", left: out, right: node } : node;
      l = r; // middle operand shared (name/literal in practice; re-evaluated if complex)
      op = cmpOp();
    }
    return out!;
  }
  parseShift() { return this.bitwise ? this.bin(() => this.parseAdd(), ["<<", ">>"]) : this.parseAdd(); }
  parseAdd() { return this.bin(() => this.parseMul(), ["+", "-"]); }
  parseMul() { return this.bin(() => this.parsePow(), ["*", "/", "%", "//"]); }
  parsePow(): Expr {
    // ** binds tighter than a leading unary on its left (Python -2**2 is
    // -(2**2); JS forbids the unparenthesised form outright), while the
    // exponent may itself be unary (2**-2). Await/new/++/-- keep the
    // tight grouping: (await x) ** 2.
    this.skipComments();
    const t = this.peek();
    const op = this.opMap[t.value] ?? t.value;
    if (["!", "-", "+", "~"].includes(op) && (t.kind === "punct" || t.value in this.opMap)) {
      this.next();
      return { kind: "unary", op, expr: this.parsePow() };
    }
    const l = this.parseUnary();
    if (this.peekPastComments() === "**") this.skipComments();
    if (this.is("**")) { this.next(); return { kind: "binary", op: "**", left: l, right: this.parsePow() }; }
    return l;
  }
  parseUnary(): Expr {
    this.skipComments();
    const t = this.peek();
    const op = this.opMap[t.value] ?? t.value;
    if (["!", "-", "+", "~"].includes(op) && (t.kind === "punct" || t.value in this.opMap)) {
      this.next(); return { kind: "unary", op, expr: this.parsePow() };
    }
    if (t.value === "yield" && this.yieldExpr) {
      this.next();
      let delegate = false;
      if (this.match("*")) delegate = true; // yield* xs (TS)
      else if (this.lang === "python" && this.match("from")) delegate = true;
      const noArg = [";", ",", ")", "]", "}", ":", "else"].includes(this.peek().value) ||
        ["newline", "dedent", "eof"].includes(this.peek().kind);
      // yield binds loosest: yield a + b, x = yield b ? c : d
      return { kind: "yield", value: noArg ? undefined : this.parseExpr(),
        delegate: delegate || undefined };
    }
    if (t.value === "await") {
      // await using x = e (TS explicit resource management): statement
      // marker, see ir.ts __awaitUsing. Only the declaration pattern;
      // `await using(...)` / `await using.x` stay ordinary expressions.
      if ((this.lang === "typescript" || this.lang === "javascript") &&
          this.peek(1).value === "using" && this.peek(2).kind === "ident" &&
          this.peek(3).value === "=") {
        this.next(); this.next();
        const name = this.ident(); this.expect("=");
        return { kind: "call", callee: { kind: "name", name: "__awaitUsing" },
          args: [{ kind: "string", value: name }, this.parseExpr()] };
      }
      this.next(); return { kind: "await", expr: this.parseUnary() };
    }
    if (t.value === "new") {
      const hooked = this.primaryHook?.(this); // lang-specific new (Java/PHP/...)
      if (hooked) return this.parsePostfix(hooked); // new X(1).method()
      this.next();
      const callee = this.parsePostfix();
      // parsePostfix already consumed (...) as a call: unwrap to constructor
      const made: Expr = callee.kind === "call"
        ? { kind: "new", callee: callee.callee, args: callee.args, typeArgs: callee.typeArgs }
        : { kind: "new", callee, args: [] };
      return this.parsePostfix(made);
    }
    if (t.value === "not") {
      this.next();
      // low-precedence `not` languages: operand is a comparison (see parseNot)
      const low = ["python", "ruby", "perl"].includes(this.lang);
      return { kind: "unary", op: "!", expr: low ? this.parseNotOperand() : this.parseUnary() };
    }
    if (t.value === "++" || t.value === "--") {
      this.next();
      return { kind: "binary", op: t.value === "++" ? "+=" : "-=", left: this.parseUnary(), right: { kind: "int", value: 1 } };
    }
    return this.parsePostfix();
  }
  parsePostfix(start?: Expr): Expr {
    const base = start ?? this.parsePrimary();
    type Link =
      | { kind: "call"; args: Expr[]; optional?: boolean }
      | { kind: "member"; name: string; optional?: boolean }
      | { kind: "index"; index: Expr; optional?: boolean }
      | { kind: "slice"; rest: Expr[] }
      | { kind: "incdec"; op: string };
    const links: Link[] = [];
    const tsLike = this.lang === "typescript" || this.lang === "javascript";
    const parseArgs = (): Expr[] => {
      const args: Expr[] = [];
      this.skipComments();
      if (!this.is(")")) {
        for (;;) {
          if (this.spread && this.match("..."))
            args.push({ kind: "call", callee: { kind: "name", name: "__spread" }, args: [this.parseExpr()] });
          else if (this.lang === "python" && (this.is("*") || this.is("**")) &&
                   this.peek(1).value !== "=") {
            this.next();
            args.push({ kind: "call", callee: { kind: "name", name: "__spread" }, args: [this.parseExpr()] });
          } else if (this.lang === "python" && this.peek().kind === "ident" &&
                     this.peek(1).value === "=") { // keyword argument f(k=1)
            const key = this.next().value; this.expect("=");
            args.push({ kind: "map", entries: [{ key: { kind: "string", value: key }, value: this.parseExpr() }] });
          } else args.push(this.parseExpr());
          if (this.peekPastComments() === "," || this.peekPastComments() === ")") this.skipComments();
          if (!this.match(",")) break;
          this.skipComments();
          if (this.is(")")) break;
        }
      }
      this.expect(")");
      return args;
    };
    const parseIndex = (optional: boolean) => {
      // "[" already consumed
      if (this.sliceIndex && (this.is(":") || this.is("]"))) {
        const part = (): Expr => this.is(":") || this.is("]")
          ? { kind: "null" } : this.parseExpr();
        const from: Expr = this.is(":") ? { kind: "null" } : part();
        this.expect(":");
        const rest = [from, part()];
        if (this.match(":")) rest.push(part());
        this.expect("]");
        links.push({ kind: "slice", rest });
      } else {
        const idx = this.parseExpr();
        if (this.sliceIndex && this.is(":")) {
          this.next();
          const part = (): Expr => this.is(":") || this.is("]")
            ? { kind: "null" } : this.parseExpr();
          const rest = [idx, part()];
          if (this.match(":")) rest.push(part());
          this.expect("]");
          links.push({ kind: "slice", rest });
        } else {
          this.expect("]");
          links.push({ kind: "index", index: idx, optional });
        }
      }
    };
    for (;;) {
      const ahead = this.peekPastComments();
      if (["(", ".", "?.", "?->", "[", "++", "--", ".."].includes(ahead) ||
          (tsLike && ["!", "as", "satisfies"].includes(ahead))) this.skipComments();
      if (this.is("(") && this.postfixSameLine &&
          this.peek().span.line !== this.toks[Math.max(0, this.pos - 1)]!.span.line) break;
      if (this.match("(")) {
        links.push({ kind: "call", args: parseArgs() });
      } else if (this.match("?.")) {
        if (this.match("(")) links.push({ kind: "call", args: parseArgs(), optional: true });
        else if (this.match("[")) parseIndex(true);
        else links.push({ kind: "member", name: this.ident(), optional: true });
      } else if (this.match("?->")) {
        links.push({ kind: "member", name: this.ident(), optional: true });
      } else if ((this.lang === "csharp" || this.lang === "dart") && this.is("?") &&
                 this.peek(1).value === "[" && this.peek().span.end === this.peek(1).span.start) {
        this.next(); this.next(); parseIndex(true); // a?[0] (C#/Dart)
      } else if (this.match(".")) {
        links.push({ kind: "member", name: this.ident() });
      } else if (tsLike && this.is("..") && links.length === 0 &&
                 (base.kind === "int" || base.kind === "float") &&
                 this.peek(1).kind === "ident") {
        this.next(); // 5..toString() — numeric literal member access
        links.push({ kind: "member", name: this.ident() });
      } else if (this.match("[")) {
        parseIndex(false);
      } else if (tsLike && this.is("!")) {
        this.next(); // non-null assertion x! — compile-time only, erased
      } else if (tsLike && (this.is("as") || this.is("satisfies")) &&
                 this.peek(1).kind !== "eof" &&
                 ![";", ",", ")", "]", "}", "=", "==", "!=", "&&", "||", "??", "?", ":"].includes(this.peek(1).value)) {
        this.next(); this.skipType(); // cast / satisfies — erased at runtime
      } else if (this.is("++") || this.is("--")) {
        const op = this.next().value;
        links.push({ kind: "incdec", op });
      } else break;
    }
    // Optional-chain semantics: a?.b.c, o?.f(), f?.() short-circuit the
    // WHOLE remaining chain when the optional link's object is nullish.
    // A trailing optional member stays IR (emitters guard it); anything
    // else is desugared to a ternary guard so every target gets the
    // short-circuit right. The guarded object is evaluated twice
    // (name/member in practice), like chained comparisons.
    const build = (b: Expr, ls: Link[]): Expr => {
      for (let idx = 0; idx < ls.length; idx++) {
        const link = ls[idx]!;
        if (!("optional" in link) || !link.optional) continue;
        const plainAfter = ls.slice(idx + 1).some((l) => !("optional" in l) || !l.optional);
        if (!plainAfter && link.kind === "member") continue;
        const guard = build(b, ls.slice(0, idx));
        const thenLinks = ls.map((l, j) => j === idx ? { ...l, optional: false } as Link : l);
        return { kind: "ternary",
          cond: { kind: "binary", op: "!=", left: guard, right: { kind: "null" } },
          then: build(b, thenLinks), else: { kind: "null" } };
      }
      let e = b;
      for (const link of ls) {
        // Canonical super (see ir.ts): Python super().m / super(B, self).m
        // -> super.m; super().__init__(args) -> super(args).
        if (link.kind === "member" && e.kind === "call" &&
            e.callee.kind === "name" && e.callee.name === "super") {
          if (e.args.length)
            this.onLoss?.("T1", `${this.lang}/super-args`,
              "explicit super(Type, self) arguments dropped; canonical super");
          e = { kind: "name", name: "super" };
        }
        if (link.kind === "call" && e.kind === "member" && e.name === "__init__" &&
            e.object.kind === "name" && e.object.name === "super") {
          e = { kind: "call", callee: { kind: "name", name: "super" }, args: link.args };
          continue;
        }
        if (link.kind === "call")
          e = this.lang === "python" && e.kind === "name" && this.classNames.has(e.name)
            ? { kind: "new", callee: e, args: link.args }
            : { kind: "call", callee: e, args: link.args };
        else if (link.kind === "member") e = { kind: "member", object: e, name: link.name, optional: link.optional };
        else if (link.kind === "index") e = { kind: "index", object: e, index: link.index };
        else if (link.kind === "slice")
          e = { kind: "call", callee: { kind: "name", name: "slice" }, args: [e, ...link.rest] };
        else e = { kind: "binary", op: link.op === "++" ? "+=" : "-=", left: e, right: { kind: "int", value: 1 } };
      }
      return e;
    };
    return build(base, links);
  }
  /** Skip a TS type after `as` / `satisfies` (erased at runtime). Covers
   *  names, namespaces, generics, unions/intersections, array/tuple/object/
   *  function/conditional types, literal types, keyof/typeof/readonly. */
  private skipType() {
    const atom = () => {
      this.skipComments();
      const t = this.peek();
      if (["keyof", "typeof", "readonly", "unique", "abstract"].includes(t.value)) {
        this.next(); atom(); return;
      }
      if (t.value === "infer") { this.next(); this.ident(); return; }
      if (t.value === "new") { this.next(); atom(); return; }
      if (t.value === "-" && this.peek(1).kind === "num") { this.next(); this.next(); return; }
      if (t.value === "...") { this.next(); atom(); return; }
      if (["{", "[", "("].includes(t.value)) {
        const open = t.value, close = open === "{" ? "}" : open === "[" ? "]" : ")";
        let depth = 0;
        do {
          const v = this.next().value;
          if (v === open) depth++;
          if (v === close) depth--;
        } while (depth > 0 && !this.eof());
        return;
      }
      // name / literal type, then .Namespace, <generics>, [] postfixes
      this.next();
      for (;;) {
        if (this.is(".") && this.peek(1).kind === "ident") { this.next(); this.next(); continue; }
        if (this.is("<")) {
          // generic arguments only if a balanced > ends at a continuation
          let depth = 0, j = this.pos, ok = false;
          for (; j < this.toks.length; j++) {
            const v = this.toks[j]!.value;
            if (v === "<") depth++;
            else if (v === ">") depth--;
            else if (v === ">>") depth -= 2;
            else if (v === ";" && depth === 1) break;
            if (depth <= 0) { ok = depth === 0; break; }
          }
          const after = this.toks[j + 1]?.value ?? "";
          if (!ok || !["|", "&", "[", "]", ".", ";", ",", ")", "}", "=", "==", "!=", "?", ":", "=>", "as", "satisfies", "extends", "(", "+", "-", "*", "/", "%", "**", "&&", "||", "??", "<", ">", "<=", ">=", "instanceof", "in", "\n", ""].includes(after))
            return;
          this.pos = j + 1;
          continue;
        }
        if (this.is("[") && this.peek(1).value === "]") { this.next(); this.next(); continue; }
        return;
      }
    };
    atom();
    for (;;) {
      this.skipComments();
      if (this.is("|") || this.is("&")) { this.next(); atom(); continue; }
      if (this.is("extends")) {
        this.next(); this.skipType();
        if (this.match("?")) { this.skipType(); this.expect(":"); this.skipType(); }
        return;
      }
      if (this.is("=>")) { this.next(); this.skipType(); return; }
      return;
    }
  }
  parsePrimary(): Expr {
    this.skipComments();
    // Nested declarations / function expressions: statement parsers in
    // the language files fall through to parseExpr for these, so the
    // shared parser claims them here (named lambda / marker calls, see
    // ir.ts). Patterns are guarded so ordinary identifiers named
    // function/class/interface/enum/using still parse as names.
    const nested = this.parseNestedDecl();
    if (nested) return nested;
    const startTok = this.peek().value;
    const hooked = this.primaryHook?.(this);
    if (hooked) {
      // Hooks that parse async arrows/lambdas historically dropped the
      // async flag (await then landed in a sync target function).
      if (startTok === "async" && hooked.kind === "lambda" && !hooked.async)
        return { ...hooked, async: true };
      return hooked;
    }
    const t = this.next();
    if (t.kind === "num") {
      const isFloat = /[.eE]/.test(t.value) && !/^0[xX]/.test(t.value);
      return isFloat ? { kind: "float", value: parseFloat(t.value) } : { kind: "int", value: parseInt(t.value) };
    }
    if (t.kind === "regex") {
      // Canonical form: new RegExp(pattern, flags) — exact in JS/TS,
      // an obvious named constructor elsewhere (never a silent literal
      // in a language whose grammar would reject or reinterpret it).
      const flags = t.parts?.[0] ?? "";
      return { kind: "new", callee: { kind: "name", name: "RegExp" },
        args: flags ? [{ kind: "string", value: t.value }, { kind: "string", value: flags }]
                    : [{ kind: "string", value: t.value }] };
    }
    if (t.kind === "str" || t.kind === "interp") {
      const toExpr = (tok: Tok): Expr => {
        if (tok.kind === "str") return { kind: "string", value: tok.value };
        const parts: (string | Expr)[] = (tok.parts ?? []).map((p, idx) => {
          if (idx % 2 === 0) return p;
          // python f-string: {x!r:>10.2f} / {x=} — format spec not in IR
          let src = p;
          if (this.lang === "python") {
            const cut = src.search(/![rsa](?::|$)|:(?![=])|=$/);
            // only strip when the tail really looks like a format spec
            if (cut > 0 && /^[!:=]/.test(src.slice(cut)) && !/[()[\]{}]/.test(src.slice(cut)))
              src = src.slice(0, cut);
          }
          return new Parser(lex(src, { python: this.lang === "python" }), this.lang).withHooks(this).parseExpr();
        });
        return { kind: "interp", parts };
      };
      let e = toExpr(t);
      // Adjacent string literals concatenate (Python/C/C++/Ruby):
      // "hello " "world", f"hi {name}" "!" — one literal, not two statements.
      if (["python", "c", "cpp", "ruby"].includes(this.lang)) {
        while (this.peek().kind === "str" || this.peek().kind === "interp") {
          const next = toExpr(this.next());
          if (e.kind === "string" && next.kind === "string")
            e = { kind: "string", value: e.value + next.value };
          else {
            const lp = e.kind === "interp" ? e.parts : [e.kind === "string" ? e.value : ""];
            const rp = next.kind === "interp" ? next.parts : [next.kind === "string" ? next.value : ""];
            const merged = [...lp];
            if (typeof merged[merged.length - 1] === "string" && typeof rp[0] === "string")
              merged[merged.length - 1] = (merged[merged.length - 1] as string) + (rp[0] as string);
            else merged.push(...rp.slice(0, 1));
            merged.push(...rp.slice(1));
            e = { kind: "interp", parts: merged };
          }
        }
      }
      return e;
    }
    if (t.value === "(") { const e = this.parseExpr(); this.expect(")"); return e; }
    if (t.value === "[") {
      const items: Expr[] = [];
      this.skipComments();
      if (!this.is("]")) {
        for (;;) {
          if (this.spread && this.match("..."))
            items.push({ kind: "call", callee: { kind: "name", name: "__spread" }, args: [this.parseExpr()] });
          else items.push(this.parseExpr());
          if (this.peekPastComments() === "," || this.peekPastComments() === "]") this.skipComments();
          if (!this.match(",")) break;
          this.skipComments();
          if (this.is("]")) break;
        }
      }
      this.expect("]");
      return { kind: "array", items };
    }
    if (t.value === "{") {
      const entries: { key: Expr; value: Expr }[] = [];
      this.skipComments();
      if (!this.is("}")) {
        for (;;) {
          this.skipComments();
          if (this.spread && this.match("...")) {
            entries.push({ key: { kind: "string", value: "__spread" }, value: this.parseExpr() });
          } else if ((this.lang === "typescript" || this.lang === "javascript") &&
              ((this.peek().kind === "ident" && this.peek(1).value === "(") ||
               (this.is("*") && this.peek(1).kind === "ident" && this.peek(2).value === "(") ||
               (this.is("async") && this.peek(1).kind === "ident" &&
                 this.peek(2).value === "(") ||
               (this.is("async") && this.peek(1).value === "*" &&
                 this.peek(2).kind === "ident" && this.peek(3).value === "(") ||
               ((this.is("get") || this.is("set")) && this.peek(1).kind === "ident" &&
                 this.peek(2).value === "("))) {
            // object method shorthand { m(){}, async n(){}, *g(){},
            // async *h(){}, get v(){}, set v(x){} }
            let isAsync = false, isGen = false;
            let accessor: "get" | "set" | undefined;
            if (this.is("get") || this.is("set")) accessor = this.next().value as "get";
            else {
              isAsync = this.match("async");
              isGen = this.match("*");
            }
            const mname = this.ident();
            const params = this.parseGenericParams();
            const ret = this.match(":") ? this.parseGenericType() : undefined;
            const prevYield = this.yieldExpr;
            this.yieldExpr = isGen;
            let body: Stmt[];
            try { body = this.parseBraceBlock(); } finally { this.yieldExpr = prevYield; }
            entries.push({ key: { kind: "string", value: mname },
              value: { kind: "lambda", params, ret, body, async: isAsync || undefined,
                generator: isGen || undefined, accessor, name: mname } });
          } else {
            const kt = this.peek();
            // shorthand {x, y: 1}
            if (kt.kind === "ident" && [",", "}"].includes(this.peek(1).value)) {
              this.next();
              entries.push({ key: { kind: "string", value: kt.value }, value: { kind: "name", name: kt.value } });
            } else {
              const key: Expr = kt.kind === "ident" && this.peek(1).value === ":"
                ? { kind: "string", value: this.next().value } : this.parseExpr();
              this.expect(":");
              entries.push({ key, value: this.parseExpr() });
            }
          }
          if (this.peekPastComments() === "," || this.peekPastComments() === "}") this.skipComments();
          if (!this.match(",")) break;
          this.skipComments();
          if (this.is("}")) break;
        }
      }
      this.expect("}");
      return { kind: "map", entries };
    }
    if (t.kind === "ident") {
      if (t.value in this.keywords) return this.keywords[t.value]!;
      return { kind: "name", name: t.value };
    }
    throw new Error(`${this.lang}: unexpected "${t.value}" line ${t.span.line}`);
  }
  // ---- nested declarations & generic body grammar ----
  // Statement parsers in language files cover their top level; nested
  // def/function/class bodies that fall through to parseExpr are parsed
  // here with a shared subset grammar (brace + Python suites). Anything
  // outside the subset throws, which lift() reports as T2 — never a
  // silent drop. Encodings: see ir.ts (named lambda, __class etc.).

  private marker(name: string, args: Expr[]): Expr {
    return { kind: "call", callee: { kind: "name", name }, args };
  }
  private strMap(entries: { key: string; value: Expr }[]): Expr {
    return { kind: "map", entries: entries.map((e) => ({
      key: { kind: "string" as const, value: e.key }, value: e.value })) };
  }

  /** Claim nested decl / fn-expr patterns, or return null. */
  parseNestedDecl(): Expr | null {
    const v = this.peek().value;
    if (this.lang === "python") {
      if (v === "def" && this.peek(1).kind === "ident") return this.parsePyDef(false);
      if (v === "async" && this.peek(1).value === "def" && this.peek(2).kind === "ident") {
        this.next(); return this.parsePyDef(true);
      }
      if (v === "class" && this.peek(1).kind === "ident" &&
          ["(", ":", "["].includes(this.peek(2).value)) return this.parsePyClass();
      return null;
    }
    if (this.lang !== "typescript" && this.lang !== "javascript") return null;
    // async x => body (single-param async arrow; hooks cover async (..) =>)
    if (v === "async" && this.peek(1).kind === "ident" && this.peek(2).value === "=>") {
      this.next(); const name = this.ident(); this.expect("=>");
      const body = this.is("{") ? this.parseBraceBlock() : this.parseExpr();
      return { kind: "lambda", params: [{ name }], body, async: true };
    }
    if (v === "function" && (this.peek(1).kind === "ident" || this.peek(1).value === "(" || this.peek(1).value === "*"))
      return this.parseFnExpr(false);
    if (v === "async" && this.peek(1).value === "function") {
      this.next(); return this.parseFnExpr(true);
    }
    if (v === "abstract" && this.peek(1).value === "class") {
      this.next();
      this.onLoss?.("T1", `${this.lang}/abstract`, "abstract class lowered to class");
      return this.parseClassExpr();
    }
    if (v === "class" && (this.peek(1).kind === "ident" || this.peek(1).value === "{" || this.peek(1).value === "extends"))
      return this.parseClassExpr();
    if (v === "interface" && this.peek(1).kind === "ident" &&
        ["{", "extends", "<"].includes(this.peek(2).value)) return this.parseInterfaceDecl();
    if (v === "enum" && this.peek(1).kind === "ident" && this.peek(2).value === "{")
      return this.parseEnumDecl();
    if (v === "using" && this.peek(1).kind === "ident" && this.peek(2).value === "=") {
      this.next(); const name = this.ident(); this.expect("=");
      return this.marker("__using", [{ kind: "string", value: name }, this.parseExpr()]);
    }
    return null;
  }

  private parseFnExpr(isAsync: boolean): Expr {
    this.expect("function");
    const isGen = this.match("*");
    const name = this.peek().kind === "ident" ? this.ident() : undefined;
    this.skipTypeParams();
    const params = this.parseGenericParams();
    const ret0 = this.match(":") ? this.parseGenericType() : undefined;
    const ret = isAsync && ret0?.kind === "named" && ret0.name === "Promise" && ret0.args?.[0]
      ? ret0.args[0] : ret0;
    const prevYield = this.yieldExpr;
    this.yieldExpr = isGen;
    let block: Stmt[];
    try { block = this.parseBraceBlock(); } finally { this.yieldExpr = prevYield; }
    const body = [...this.paramPrelude, ...block];
    this.paramPrelude = [];
    return { kind: "lambda", params, ret, body, async: isAsync || undefined,
      generator: isGen || undefined, name };
  }

  private skipTypeParams() {
    if (!this.is("<")) return;
    let depth = 0;
    do {
      const t = this.next().value;
      if (t === "<") depth++;
      else if (t === ">") depth--;
      else if (t === ">>") depth -= 2;
    } while (depth > 0 && !this.eof());
  }

  private skipBalanced(open: string, close: string) {
    let depth = 0;
    do {
      const t = this.next().value;
      if (t === open) depth++;
      else if (t === close) depth--;
    } while (depth > 0 && !this.eof());
  }

  /** Subset type parser for nested signatures: common names, generics,
   *  arrays, unions (lowered to any), object/tuple/fn types (any).
   *  Consumes exactly one type; used for TS + Python annotations. */
  parseGenericType(): Type {
    this.skipComments();
    const t = this.peek();
    if (["readonly", "keyof", "unique", "abstract", "infer"].includes(t.value)) {
      this.next(); return this.parseGenericType();
    }
    if (t.value === "typeof") { this.next(); this.ident(); return T.any; }
    if (t.value === "(") { // fn type or parenthesised
      this.skipBalanced("(", ")");
      if (this.match("=>")) { this.parseGenericType(); return T.any; }
      return this.typePostfix(T.any);
    }
    if (t.value === "{") { this.skipBalanced("{", "}"); return this.typePostfix(T.any); }
    if (t.value === "[") { this.skipBalanced("[", "]"); return this.typePostfix(T.array(T.any)); }
    if (t.kind === "str" || t.kind === "num") { this.next(); return this.typePostfix(T.any); }
    if (t.value === "-" && this.peek(1).kind === "num") { this.next(); this.next(); return T.any; }
    let name = this.ident();
    while (this.is(".") && this.peek(1).kind === "ident") { this.next(); name = this.ident(); }
    let args: Type[] | undefined;
    if (this.is("<")) {
      this.next(); args = [this.parseGenericType()];
      while (this.match(",")) args.push(this.parseGenericType());
      if (!this.match(">")) { if (this.peek().value === ">>") this.next(); else this.expect(">"); }
    } else if (this.is("[") && this.peek(1).value !== "]" && this.lang === "python") {
      this.next(); args = [this.parseGenericType()];
      while (this.match(",")) args.push(this.parseGenericType());
      this.expect("]");
    }
    const base: Type =
      ["number", "float", "double"].includes(name) ? T.float
      : ["int", "long", "short", "byte"].includes(name) ? T.int
      : ["string", "str", "char"].includes(name) ? T.string
      : ["boolean", "bool"].includes(name) ? T.bool
      : ["void", "None", "never", "undefined"].includes(name) ? T.void
      : ["any", "Any", "unknown", "object", "Object"].includes(name) ? T.any
      : ["Array", "list", "List", "Iterable", "Sequence"].includes(name)
        ? T.array(args?.[0] ?? T.any)
      : ["Map", "dict", "Dict", "Record"].includes(name)
        ? T.map(args?.[0] ?? T.string, args?.[1] ?? T.any)
      : ["Optional", "Option"].includes(name) ? T.option(args?.[0] ?? T.any)
      : ["Set", "set"].includes(name) ? T.array(args?.[0] ?? T.any)
      : T.named(name, args);
    return this.typePostfix(base);
  }
  private typePostfix(base: Type): Type {
    let t = base;
    for (;;) {
      if (this.is("[") && this.peek(1).value === "]") {
        this.next(); this.next(); t = T.array(t); continue;
      }
      if (this.is("|") || this.is("&")) {
        // union/intersection: consume the rest, lower to any (null/void
        // arm becomes option when the other side is a single type)
        this.next();
        const other = this.parseGenericType();
        t = other.kind === "void" || other.kind === "any" && false
          ? T.option(t) : T.any;
        continue;
      }
      return t;
    }
  }

  /** Parameter list for nested signatures (TS + Python spellings). */
  parseGenericParams(opts: { dropSelf?: boolean } = {}): Param[] {
    this.expect("(");
    const params: Param[] = [];
    this.paramPrelude = [];
    while (!this.is(")") && !this.eof()) {
      this.skipComments();
      if (this.lang === "python" && (this.is("/") || (this.is("*") && this.peek(1).value === ","))) {
        this.next(); this.match(","); continue;
      }
      const variadic = this.match("...") || this.match("*") || this.match("**");
      // parameter properties / modifiers
      while (["public", "private", "protected", "readonly", "override"].includes(this.peek().value))
        this.next();
      if (this.is("{") || this.is("[")) {
        const tmp = `__arg${this.tempSeq++}`;
        this.paramPrelude.push(...this.parsePatternBinds({ kind: "name", name: tmp }));
        const type = this.match(":") ? this.parseGenericType() : undefined;
        const def = this.match("=") ? this.parseExpr() : undefined;
        params.push({ name: tmp, type, default: def, variadic: variadic || undefined });
      } else {
        const name = this.ident();
        const optional = this.match("?");
        const type = this.match(":") ? this.parseGenericType() : undefined;
        const def = this.match("=") ? this.parseExpr() : undefined;
        if (!(opts.dropSelf && (name === "self" || name === "cls")))
          params.push({ name, type, default: def, optional: optional || undefined,
            variadic: variadic || undefined });
      }
      if (!this.match(",")) break;
      this.skipComments();
    }
    this.expect(")");
    return params;
  }

  /** Destructuring pattern binds against a source expr (let/param/for). */
  parsePatternBinds(src: Expr): Stmt[] {
    const out: Stmt[] = [];
    const withDefault = (access: Expr): Expr =>
      this.match("=") ? { kind: "binary", op: "??", left: access, right: this.parseExpr() } : access;
    if (this.match("{")) {
      while (!this.is("}") && !this.eof()) {
        this.skipComments();
        if (this.is("...")) throw new Error(`${this.lang}: object rest pattern not in IR (T2)`);
        const keyTok = this.next();
        const key = keyTok.value;
        const access: Expr = { kind: "member", object: src, name: key };
        if (this.match(":")) {
          if (this.is("{") || this.is("[")) out.push(...this.parsePatternBinds(access));
          else out.push({ kind: "let", name: this.ident(), mutable: true, init: withDefault(access) });
        } else {
          out.push({ kind: "let", name: key, mutable: true, init: withDefault(access) });
        }
        if (!this.match(",")) break;
        this.skipComments();
      }
      this.expect("}");
      return out;
    }
    this.expect("[");
    let idx = 0;
    while (!this.is("]") && !this.eof()) {
      if (this.match(",")) { idx++; continue; }
      if (this.match("...")) {
        const name = this.ident();
        out.push({ kind: "let", name, mutable: true, init: { kind: "call",
          callee: { kind: "name", name: "slice" },
          args: [src, { kind: "int", value: idx }, { kind: "null" }] } });
      } else {
        const access: Expr = { kind: "index", object: src, index: { kind: "int", value: idx } };
        if (this.is("{") || this.is("[")) out.push(...this.parsePatternBinds(access));
        else out.push({ kind: "let", name: this.ident(), mutable: true, init: withDefault(access) });
      }
      idx++;
      if (!this.match(",")) break;
      this.skipComments();
    }
    this.expect("]");
    return out;
  }

  /** Brace block with the generic statement grammar. */
  parseBraceBlock(): Stmt[] {
    this.expect("{");
    const body: Stmt[] = [];
    while (!this.is("}") && !this.eof()) body.push(...this.parseGenericStmt());
    this.expect("}");
    return body;
  }
  private genericBlockOrOne(): Stmt[] {
    return this.is("{") ? this.parseBraceBlock() : this.parseGenericStmt();
  }

  parseGenericStmt(): Stmt[] {
    this.skipSemis();
    const t = this.peek();
    if (t.kind === "comment") { this.next(); return [{ kind: "comment", text: t.value }]; }
    if (this.is("}")) return [];
    if (["const", "let", "var"].includes(t.value)) {
      const mutable = t.value !== "const";
      this.next();
      const out: Stmt[] = [];
      for (;;) {
        if (this.is("{") || this.is("[")) {
          const tmp = `__d${this.tempSeq++}`;
          const binds = this.parsePatternBinds({ kind: "name", name: tmp });
          const init = this.match("=") ? this.parseExpr() : undefined;
          out.push({ kind: "let", name: tmp, mutable: false, init }, ...binds);
        } else {
          const name = this.ident();
          const type = this.match(":") ? this.parseGenericType() : undefined;
          const init = this.match("=") ? this.parseExpr() : undefined;
          out.push({ kind: "let", name, type, mutable, init });
        }
        if (!this.match(",")) break;
      }
      this.match(";");
      return out;
    }
    if (t.value === "return") {
      this.next();
      const v = this.is(";") || this.is("}") ? undefined : this.parseExpr();
      this.match(";");
      return [{ kind: "return", value: v }];
    }
    if (t.value === "if") {
      this.next(); this.expect("(");
      const cond = this.parseExpr(); this.expect(")");
      const then = this.genericBlockOrOne();
      let els: Stmt[] | undefined;
      if (this.match("else")) els = this.genericBlockOrOne();
      return [{ kind: "if", cond, then, else: els }];
    }
    if (t.value === "while") {
      this.next(); this.expect("(");
      const cond = this.parseExpr(); this.expect(")");
      return [{ kind: "while", cond, body: this.genericBlockOrOne() }];
    }
    if (t.value === "do") {
      this.next();
      const body = this.genericBlockOrOne();
      this.expect("while"); this.expect("(");
      const cond = this.parseExpr(); this.expect(")"); this.match(";");
      this.onLoss?.("T1", `${this.lang}/do-while`, "do-while lowered to body + while");
      return [...body, { kind: "while", cond, body }];
    }
    if (t.value === "for") return this.parseGenericFor();
    if (t.value === "switch") {
      this.next(); this.expect("(");
      const subject = this.parseExpr(); this.expect(")"); this.expect("{");
      const cases: { values: Expr[] | null; body: Stmt[] }[] = [];
      while (!this.is("}") && !this.eof()) {
        if (this.match("case")) {
          const v = this.parseExpr(); this.expect(":");
          cases.push({ values: [v], body: [] });
        } else if (this.match("default")) {
          this.expect(":");
          cases.push({ values: null, body: [] });
        } else if (cases.length) cases[cases.length - 1]!.body.push(...this.parseGenericStmt());
        else throw new Error(`${this.lang}: statement before first switch case (T2)`);
      }
      this.expect("}");
      return switchToIfCore(subject, cases);
    }
    if (t.value === "try") {
      this.next();
      const body = this.parseBraceBlock();
      const catches: { name?: string; type?: string; body: Stmt[] }[] = [];
      while (this.match("catch")) {
        let name: string | undefined; const types: string[] = [];
        if (this.match("(")) {
          // TS: catch (e) / catch (e: unknown); Java-style: catch (A | B e)
          const first = this.ident();
          if (this.match(":")) { this.parseGenericType(); name = first; }
          else if (this.is("|") || this.peek().kind === "ident") {
            types.push(first);
            while (this.match("|")) types.push(this.ident());
            name = this.peek().kind === "ident" ? this.ident() : undefined;
          } else name = first;
          this.expect(")");
        }
        const cbody = this.parseBraceBlock();
        if (types.length > 1) for (const ty of types) catches.push({ name, type: ty, body: cbody });
        else catches.push({ name, type: types[0], body: cbody });
      }
      const finallyBody = this.match("finally") ? this.parseBraceBlock() : undefined;
      return [tryStmtOf(body, catches, finallyBody)];
    }
    if (t.value === "throw") {
      this.next(); const v = this.parseExpr(); this.match(";");
      return [{ kind: "throw", value: v }];
    }
    if (t.value === "break" || t.value === "continue") {
      this.next();
      if (this.peek().kind === "ident")
        throw new Error(`${this.lang}: labelled ${t.value} not in IR (T2)`);
      this.match(";");
      return [{ kind: t.value as "break" }];
    }
    if (t.value === "{") return this.parseBraceBlock();
    if (t.kind === "ident" && this.peek(1).value === ":" &&
        !["case", "default"].includes(t.value))
      throw new Error(`${this.lang}: labelled statement not in IR (T2)`);
    const e = this.parseExpr();
    const AUG = ["=", "+=", "-=", "*=", "/=", "%=", "**=", "&=", "|=", "^=", "<<=", ">>="];
    if (AUG.includes(this.peek().value)) {
      const op = this.next().value; const value = this.parseExpr(); this.match(";");
      return [{ kind: "assign", target: e, op, value }];
    }
    if (["&&=", "||=", "??="].includes(this.peek().value)) {
      const op = this.next().value.slice(0, 2); const value = this.parseExpr(); this.match(";");
      return [{ kind: "assign", target: e, op: "=",
        value: { kind: "binary", op, left: e, right: value } }];
    }
    this.match(";");
    if (e.kind === "binary" && (e.op === "+=" || e.op === "-="))
      return [{ kind: "assign", target: e.left, op: e.op, value: e.right }];
    return [{ kind: "expr", expr: e }];
  }

  private parseGenericFor(): Stmt[] {
    this.expect("for");
    const isAsync = this.match("await");
    this.expect("(");
    const declKw = ["const", "let", "var"].includes(this.peek().value);
    if (declKw && (this.peek(1).value === "[" || this.peek(1).value === "{")) {
      this.next();
      const tmp = `__d${this.tempSeq++}`;
      const binds = this.parsePatternBinds({ kind: "name", name: tmp });
      if (!this.match("of") && !this.match("in"))
        throw new Error(`${this.lang}: destructuring for-init not in IR (T2)`);
      const iter = this.parseExpr(); this.expect(")");
      return [{ kind: "forEach", name: tmp, iter, async: isAsync || undefined,
        body: [...binds, ...this.genericBlockOrOne()] }];
    }
    if (declKw && this.peek(1).kind === "ident" &&
        ["of", "in"].includes(this.peek(2).value)) {
      this.next(); const name = this.ident(); const kw = this.next().value;
      const iter = this.parseExpr(); this.expect(")");
      return [{ kind: "forEach", name, iter, async: isAsync || undefined,
        keyKind: kw === "in" ? "key" as const : undefined,
        body: this.genericBlockOrOne() }];
    }
    if (!declKw && this.peek().kind === "ident" && ["of", "in"].includes(this.peek(1).value)) {
      const name = this.ident(); const kw = this.next().value;
      const iter = this.parseExpr(); this.expect(")");
      return [{ kind: "forEach", name, iter, async: isAsync || undefined,
        keyKind: kw === "in" ? "key" as const : undefined,
        body: this.genericBlockOrOne() }];
    }
    const initStmts = this.is(";") ? [] : this.parseGenericStmt();
    if (initStmts.length > 1)
      throw new Error(`${this.lang}: multiple for-init statements not in IR (T2)`);
    const cond = this.is(";") ? undefined : this.parseExpr();
    this.expect(";");
    let step: Stmt | undefined;
    if (!this.is(")")) {
      const se = this.parseExpr();
      if (["=", "+=", "-=", "*=", "/="].includes(this.peek().value)) {
        const op = this.next().value;
        step = { kind: "assign", target: se, op, value: this.parseExpr() };
      } else if (se.kind === "binary" && (se.op === "+=" || se.op === "-="))
        step = { kind: "assign", target: se.left, op: se.op, value: se.right };
      else step = { kind: "expr", expr: se };
    }
    this.expect(")");
    return [{ kind: "forC", init: initStmts[0], cond, step, body: this.genericBlockOrOne() }];
  }

  /** class Name? extends Base { members } as __class marker. */
  private parseClassExpr(): Expr {
    this.expect("class");
    const name = this.peek().kind === "ident" && this.peek().value !== "extends"
      ? this.ident() : "";
    this.skipTypeParams();
    let ext = "";
    if (this.match("extends")) {
      ext = this.ident();
      this.skipTypeParams();
      while (this.match(".")) ext = this.ident();
    }
    if (this.match("implements")) {
      this.onLoss?.("T1", `${this.lang}/implements`, "implements clause dropped");
      while (!this.is("{") && !this.eof()) this.next();
    }
    this.expect("{");
    const methods: { key: string; value: Expr }[] = [];
    const fields: { key: string; value: Expr }[] = [];
    while (!this.is("}") && !this.eof()) {
      this.skipSemis();
      if (this.is("}")) break;
      if (this.peek().kind === "comment") { this.next(); continue; }
      if (this.is("static") && this.peek(1).value === "{") {
        // static initialization block: run as a static method body is
        // wrong timing; refuse honestly.
        throw new Error(`${this.lang}: static initialization block not in IR (T2)`);
      }
      let isStatic = false, isAsync = false, isGen = false;
      let accessor: "get" | "set" | undefined;
      for (;;) {
        const w = this.peek().value;
        if (w === "abstract") {
          this.next();
          this.onLoss?.("T1", `${this.lang}/abstract`,
            "abstract member lowered to empty-body method");
        } else if (["public", "private", "protected", "readonly",
             "override", "declare", "final"].includes(w)) this.next();
        else if (w === "static") { this.next(); isStatic = true; }
        else if (w === "async" && this.peek(1).value !== "(" && this.peek(1).value !== "=") {
          this.next(); isAsync = true;
        } else if ((w === "get" || w === "set") && this.peek(1).kind === "ident" &&
                   this.peek(2).value === "(") {
          accessor = this.next().value as "get";
        } else if (w === "*" && this.peek(1).kind === "ident") {
          this.next(); isGen = true;
        } else break;
      }
      if (this.is("}")) break;
      if (this.is("#")) throw new Error(`${this.lang}: #private member not in IR (T2)`);
      let mname: string;
      if (this.is("[")) {
        // [Symbol.dispose]() / [Symbol.asyncDispose]() -> canonical close
        this.next();
        const sym = this.ident();
        this.expect(".");
        const which = this.ident();
        this.expect("]");
        if (sym !== "Symbol" || !["dispose", "asyncDispose"].includes(which))
          throw new Error(`${this.lang}: computed class member not in IR (T2)`);
        mname = "close";
        if (which === "asyncDispose") isAsync = true;
      } else {
        mname = this.peek().kind === "str" ? this.next().value : this.ident();
      }
      this.skipTypeParams();
      if (this.is("(")) {
        const params = this.parseGenericParams();
        const ret0 = this.match(":") ? this.parseGenericType() : undefined;
        const ret = isAsync && ret0?.kind === "named" && ret0.name === "Promise" && ret0.args?.[0]
          ? ret0.args[0] : ret0;
        const prevYield = this.yieldExpr;
        this.yieldExpr = isGen;
        let block: Stmt[];
        try {
          block = this.is("{") ? this.parseBraceBlock() : (this.match(";"), [] as Stmt[]);
        } finally { this.yieldExpr = prevYield; }
        const body = [...this.paramPrelude, ...block];
        this.paramPrelude = [];
        const prefix = `${isStatic ? "static:" : ""}${accessor ? `${accessor}:` : ""}${isGen ? "gen:" : ""}`;
        methods.push({ key: `${prefix}${mname}`,
          value: { kind: "lambda", params, ret, body, async: isAsync || undefined,
            generator: isGen || undefined, accessor, name: mname } });
      } else {
        this.match("?"); this.match("!");
        if (this.match(":")) this.parseGenericType();
        const init = this.match("=") ? this.parseExpr() : null;
        this.match(";");
        fields.push({ key: isStatic ? `static:${mname}` : mname,
          value: init ?? { kind: "null" } });
      }
    }
    this.expect("}");
    return this.marker("__class", [
      { kind: "string", value: name }, { kind: "string", value: ext },
      this.strMap(methods), this.strMap(fields)]);
  }

  private parseInterfaceDecl(): Expr {
    this.expect("interface");
    const name = this.ident();
    this.skipTypeParams();
    let ext = "";
    if (this.match("extends")) {
      const bases = [this.ident()];
      this.skipTypeParams();
      while (this.match(",")) { bases.push(this.ident()); this.skipTypeParams(); }
      ext = bases.join(", ");
    }
    this.expect("{");
    const fields: { key: string; value: Expr }[] = [];
    const methods: { key: string; value: Expr }[] = [];
    while (!this.is("}") && !this.eof()) {
      this.skipSemis();
      if (this.is("}")) break;
      if (this.peek().kind === "comment") { this.next(); continue; }
      if (this.is("[")) throw new Error(`${this.lang}: interface index signature not in IR (T2)`);
      this.match("readonly");
      const mname = this.peek().kind === "str" ? this.next().value : this.ident();
      this.match("?");
      this.skipTypeParams();
      if (this.is("(")) {
        const params = this.parseGenericParams();
        const ret = this.match(":") ? this.parseGenericType() : undefined;
        methods.push({ key: mname, value: { kind: "lambda", params, ret, body: [], name: mname } });
      } else {
        let typeText: Expr = { kind: "null" };
        if (this.match(":")) {
          const start = this.pos;
          this.parseGenericType();
          typeText = { kind: "string",
            value: this.toks.slice(start, this.pos).map((x) => x.value).join(" ") };
        }
        fields.push({ key: mname, value: typeText });
      }
      this.skipSemis(); this.match(",");
    }
    this.expect("}");
    this.match(";");
    return this.marker("__interface", [
      { kind: "string", value: name }, { kind: "string", value: ext },
      this.strMap(fields), this.strMap(methods)]);
  }

  private parseEnumDecl(): Expr {
    this.expect("enum");
    const name = this.ident();
    this.expect("{");
    const variants: { key: string; value: Expr }[] = [];
    while (!this.is("}") && !this.eof()) {
      this.skipSemis();
      if (this.is("}")) break;
      const vname = this.peek().kind === "str" ? this.next().value : this.ident();
      const value = this.match("=") ? this.parseExpr() : { kind: "null" as const };
      variants.push({ key: vname, value });
      this.match(",");
    }
    this.expect("}");
    this.match(";");
    return this.marker("__enum", [
      { kind: "string", value: name }, this.strMap(variants)]);
  }

  // ---- Python nested def/class (suite grammar subset) ----

  private parsePyDef(isAsync: boolean, dropSelf = false): Expr {
    this.expect("def");
    const name = this.ident();
    if (this.is("[")) this.skipBalanced("[", "]"); // PEP 695 type params
    const params = this.parseGenericParams({ dropSelf });
    const ret = this.match("->") ? this.parseGenericType() : undefined;
    const outerClass = this.inPyClass;
    this.inPyClass = false; // nested defs in a method body are not methods
    const prevYield = this.yieldExpr;
    this.yieldExpr = true; // yield here makes this def a generator
    let suite: Stmt[];
    try { suite = this.parsePySuite(); }
    finally { this.inPyClass = outerClass; this.yieldExpr = prevYield; }
    const body = [...this.paramPrelude, ...suite];
    this.paramPrelude = [];
    const renamed = dropSelf ? renameSelf(body) : body;
    return { kind: "lambda", params, ret, body: renamed,
      async: isAsync || undefined,
      generator: containsYield(renamed) || undefined, name };
  }

  private parsePyClass(): Expr {
    this.expect("class");
    const name = this.ident();
    this.classNames.add(name);
    if (this.is("[")) this.skipBalanced("[", "]");
    let ext = "";
    if (this.match("(")) {
      const bases: string[] = [];
      while (!this.is(")") && !this.eof()) {
        const b = this.parseExpr();
        if (b.kind === "name") bases.push(b.name);
        else if (b.kind === "member") bases.push(b.name);
        if (this.match("=")) this.parseExpr(); // metaclass=...
        if (!this.match(",")) break;
      }
      this.expect(")");
      ext = bases.find((b) => b !== "object" && b !== "Generic") ?? "";
      if (bases.length > 1)
        this.onLoss?.("T1", "python/multiple-inheritance", `class ${name}: extra bases dropped`);
    }
    const outerClass = this.inPyClass;
    this.inPyClass = true;
    let suite: Stmt[];
    try { suite = this.parsePySuiteRaw(); }
    finally { this.inPyClass = outerClass; }
    const methods: { key: string; value: Expr }[] = [];
    const fields: { key: string; value: Expr }[] = [];
    for (const s of suite) {
      if (s.kind === "expr" && s.expr.kind === "lambda" && s.expr.name) {
        const bare = s.expr.name.replace(/^(static:|class:|get:|set:|gen:)+/, "");
        const prefix = s.expr.name.slice(0, s.expr.name.length - bare.length) +
          (s.expr.generator && !s.expr.name.includes("gen:") ? "gen:" : "");
        methods.push({ key: `${prefix}${bare}`, value: { ...s.expr, name: bare } });
      }
      else if (s.kind === "let")
        fields.push({ key: s.name, value: s.init ?? { kind: "null" } });
      else if (s.kind === "expr" && s.expr.kind === "call" &&
               s.expr.callee.kind === "name" && s.expr.callee.name === "__class" &&
               s.expr.args[0]?.kind === "string")
        fields.push({ key: (s.expr.args[0] as { value: string }).value, value: s.expr });
      else if (s.kind === "comment") continue;
      else throw new Error(`python: class body statement not in IR subset (T2): ${s.kind}`);
    }
    return this.marker("__class", [
      { kind: "string", value: name }, { kind: "string", value: ext },
      this.strMap(methods), this.strMap(fields)]);
  }

  /** Suite after ':' — indented block or same-line simple statements.
   *  Class bodies need method self-dropping, so raw suite stmts keep
   *  def as named-lambda expr and parsePyClass re-reads them; method
   *  bodies were parsed with dropSelf via parsePyStmt's class flag. */
  private inPyClass = false;
  private parsePySuite(): Stmt[] { return this.parsePySuiteRaw(); }
  private parsePySuiteRaw(): Stmt[] {
    this.expect(":");
    if (this.peek().kind === "newline") {
      this.next();
      if (this.peek().kind !== "indent")
        throw new Error(`python: expected indent line ${this.peek().span.line}`);
      this.next();
      const body: Stmt[] = [];
      while (this.peek().kind !== "dedent" && !this.eof()) {
        this.skipNewlines();
        if (this.peek().kind === "dedent" || this.eof()) break;
        body.push(...this.parsePyStmt());
      }
      this.next(); // dedent
      return body;
    }
    const body: Stmt[] = [];
    for (;;) {
      body.push(...this.parsePyStmt());
      if (!this.match(";")) break;
    }
    this.skipNewlines();
    return body;
  }

  /** for/while-else: else runs iff loop finished without break.
   *  Exact desugar via flag (return/exception skip it naturally). */
  private pyLoopElse(loop: Stmt & { body: Stmt[] }): Stmt[] {
    if (!this.match("else")) return [loop];
    const elseBody = this.parsePySuite();
    this.skipNewlines();
    const flag = `__loopElse${this.tempSeq++}`;
    return [
      { kind: "let", name: flag, mutable: true, init: { kind: "bool", value: true } },
      { ...loop, body: flagBreaks(loop.body, flag) },
      { kind: "if", cond: { kind: "name", name: flag }, then: elseBody }];
  }

  parsePyStmt(): Stmt[] {
    this.skipNewlines();
    const t = this.peek();
    if (t.kind === "comment") { this.next(); this.skipNewlines(); return [{ kind: "comment", text: t.value }]; }
    if (t.value === "def" && this.peek(1).kind === "ident") {
      const lam = this.parsePyDef(false, this.inPyClass);
      this.skipNewlines();
      return [{ kind: "expr", expr: lam }];
    }
    if (t.value === "async" && this.peek(1).value === "def") {
      this.next();
      const lam = this.parsePyDef(true, this.inPyClass);
      this.skipNewlines();
      return [{ kind: "expr", expr: lam }];
    }
    if (t.value === "class" && this.peek(1).kind === "ident") {
      const outer = this.inPyClass;
      this.inPyClass = true;
      try {
        const marker = this.parsePyClass();
        this.skipNewlines();
        return [{ kind: "expr", expr: marker }];
      } finally { this.inPyClass = outer; }
    }
    if (t.value === "@") {
      // Class-member decorators with IR meaning; anything else is a
      // named T2, never silently dropped.
      const decs: string[] = [];
      while (this.match("@")) {
        let d = this.ident();
        while (this.match(".")) d += `.${this.ident()}`;
        if (this.is("(")) throw new Error(`python: decorator @${d}(...) not in IR subset (T2)`);
        decs.push(d);
        this.skipNewlines();
      }
      const known = decs.filter((d) =>
        ["staticmethod", "classmethod", "property"].includes(d) ||
        /^[A-Za-z_]\w*\.(setter|getter)$/.test(d));
      if (!this.inPyClass || known.length !== decs.length || decs.length !== 1 ||
          !(this.is("def") || (this.is("async") && this.peek(1).value === "def")))
        throw new Error(`python: decorator @${decs.join(", @")} not in IR subset (T2)`);
      const dec = decs[0]!;
      const isAsync = this.match("async");
      const dropSelf = dec !== "staticmethod";
      const lam = this.parsePyDef(isAsync, dropSelf) as Extract<Expr, { kind: "lambda" }>;
      this.skipNewlines();
      const prefix = dec === "staticmethod" ? "static:"
        : dec === "classmethod" ? "class:"
        : dec === "property" || dec.endsWith(".getter") ? "get:" : "set:";
      const accessor = prefix === "get:" ? "get" as const
        : prefix === "set:" ? "set" as const : undefined;
      return [{ kind: "expr", expr: { ...lam, accessor,
        name: `${prefix}${lam.generator ? "gen:" : ""}${lam.name}` } }];
    }
    if (t.value === "return") {
      this.next();
      if (["newline", "dedent", ";"].includes(this.peek().kind === "newline" ? "newline" : this.peek().value)) {
        this.skipNewlines(); return [{ kind: "return" }];
      }
      const first = this.parseExpr();
      if (this.match(",")) {
        const items = [first];
        while (this.peek().kind !== "newline" && this.peek().kind !== "dedent" && !this.eof()) {
          if (this.is(";")) break;
          items.push(this.parseExpr());
          if (!this.match(",")) break;
        }
        this.skipNewlines();
        return [{ kind: "return", value: { kind: "array", items } }];
      }
      this.skipNewlines();
      return [{ kind: "return", value: first }];
    }
    if (t.value === "if" || t.value === "elif") {
      this.next();
      const cond = this.parseExpr();
      const then = this.parsePySuite();
      this.skipNewlines();
      let els: Stmt[] | undefined;
      if (this.is("elif")) els = this.parsePyStmt();
      else if (this.match("else")) els = this.parsePySuite();
      this.skipNewlines();
      return [{ kind: "if", cond, then, else: els }];
    }
    if (t.value === "while") {
      this.next();
      const cond = this.parseExpr();
      const body = this.parsePySuite();
      this.skipNewlines();
      if (this.match("else")) {
        const elseBody = this.parsePySuite();
        this.skipNewlines();
        const flag = `__loopElse${this.tempSeq++}`;
        return [
          { kind: "let", name: flag, mutable: true, init: { kind: "bool", value: true } },
          { kind: "while", cond, body: flagBreaks(body, flag) },
          { kind: "if", cond: { kind: "name", name: flag }, then: elseBody }];
      }
      return [{ kind: "while", cond, body }];
    }
    if (t.value === "for" || (t.value === "async" && this.peek(1).value === "for")) {
      const isAsync = t.value === "async";
      if (isAsync) { this.next(); this.onLoss?.("T1", "python/async-for", "async for kept as async forEach"); }
      this.next();
      const names: string[] = [];
      const paren = this.match("(");
      for (;;) {
        if (this.match("*")) names.push("*" + this.ident());
        else names.push(this.ident());
        if (!this.match(",")) break;
        if (this.is("in") || this.is(")")) break;
      }
      if (paren) this.expect(")");
      this.expect("in");
      let iter = this.parseExpr();
      let keyName: string | undefined, keyKind: "index" | "key" | undefined;
      let name = names[0] ?? "_";
      let pre: Stmt[] = [];
      if (names.length === 1 && iter.kind === "call" && iter.callee.kind === "name" &&
          iter.callee.name === "range" && iter.args.length >= 1 && iter.args.length <= 2) {
        const from = iter.args.length === 2 ? iter.args[0]! : { kind: "int" as const, value: 0 };
        const to = iter.args.length === 2 ? iter.args[1]! : iter.args[0]!;
        const body = this.parsePySuite();
        this.skipNewlines();
        return this.pyLoopElse({ kind: "forRange", name, from, to, body });
      }
      if (names.length === 2 && iter.kind === "call" && iter.callee.kind === "name" &&
          iter.callee.name === "enumerate" && iter.args[0]) {
        keyName = names[0]; keyKind = "index"; name = names[1]!; iter = iter.args[0];
      } else if (names.length === 2 && iter.kind === "call" && iter.callee.kind === "member" &&
                 iter.callee.name === "items") {
        keyName = names[0]; keyKind = "key"; name = names[1]!; iter = iter.callee.object;
      } else if (names.length > 1) {
        const tmp = `__u${this.tempSeq++}`;
        name = tmp;
        pre = names.map((n, i) => ({ kind: "let" as const, name: n.replace(/^\*/, ""),
          mutable: true, init: { kind: "index" as const,
            object: { kind: "name" as const, name: tmp }, index: { kind: "int" as const, value: i } } }));
      }
      const body = this.parsePySuite();
      this.skipNewlines();
      return this.pyLoopElse({ kind: "forEach", name, keyName, keyKind, iter,
        async: isAsync || undefined, body: [...pre, ...body] });
    }
    if (t.value === "with" || (t.value === "async" && this.peek(1).value === "with")) {
      const isAsync = t.value === "async";
      if (isAsync) this.next();
      this.expect("with");
      const lets: Stmt[] = [];
      const closers: Stmt[] = [];
      for (;;) {
        const e = this.parseExpr();
        if (this.match("as")) {
          const name = this.ident();
          lets.push({ kind: "let", name, mutable: true,
            init: isAsync ? { kind: "await", expr: e } : e });
          const close: Expr = { kind: "call",
            callee: { kind: "member", object: { kind: "name", name }, name: "close" }, args: [] };
          closers.push({ kind: "expr", expr: isAsync ? { kind: "await", expr: close } : close });
        } else lets.push({ kind: "expr", expr: isAsync ? { kind: "await", expr: e } : e });
        if (!this.match(",")) break;
      }
      const body = this.parsePySuite();
      this.onLoss?.("T1", isAsync ? "python/async-with" : "python/with",
        "with lowered to let + try/finally close()");
      return [...lets, { kind: "try", body, finallyBody: closers.length ? closers : undefined }];
    }
    if (t.value === "try") {
      this.next();
      const body = this.parsePySuite();
      this.skipNewlines();
      const catches: { name?: string; type?: string; body: Stmt[] }[] = [];
      while (this.is("except")) {
        this.next();
        if (this.match("*"))
          this.onLoss?.("T1", "python/except-star",
            "except* (exception group) lowered to plain except");
        let ctype: string | undefined, cname: string | undefined;
        if (!this.is(":")) {
          const ct = this.parseExpr();
          const types = ct.kind === "array" ? ct.items : [ct];
          if (this.match("as")) cname = this.ident();
          const cbody = this.parsePySuite();
          for (const ty of types)
            catches.push({ name: cname,
              type: ty.kind === "name" ? ty.name : ty.kind === "member" ? ty.name : undefined,
              body: cbody });
        } else {
          catches.push({ body: this.parsePySuite() });
        }
        this.skipNewlines();
      }
      let elseBody: Stmt[] | undefined;
      if (this.match("else")) { elseBody = this.parsePySuite(); this.skipNewlines(); }
      const finallyBody = this.match("finally") ? this.parsePySuite() : undefined;
      this.skipNewlines();
      if (!elseBody) return [tryStmtOf(body, catches, finallyBody)];
      // try/else exact desugar: else runs iff body raised nothing;
      // exceptions in else are NOT caught by except; finally last.
      // flag=false set first in each handler (handler return/throw
      // skips else anyway; body break/return/continue exit past it).
      const flag = `__tryElse${this.tempSeq++}`;
      const flagOff: Stmt = { kind: "assign",
        target: { kind: "name", name: flag }, op: "=",
        value: { kind: "bool", value: false } };
      const inner = tryStmtOf(body,
        catches.map((c) => ({ ...c, body: [flagOff, ...c.body] })));
      const guarded: Stmt = { kind: "if",
        cond: { kind: "name", name: flag }, then: elseBody };
      return [
        { kind: "let", name: flag, mutable: true, init: { kind: "bool", value: true } },
        finallyBody ? tryStmtOf([inner, guarded], [], finallyBody)
                    : inner,
        ...(finallyBody ? [] : [guarded])];
      // no-finally: guarded after inner is equivalent (handler
      // return/throw/break all skip it; flag covers handled exc.)
    }
    if (t.value === "raise") {
      this.next();
      let v = this.peek().kind === "newline" || this.peek().kind === "dedent"
        ? undefined : this.parseExpr();
      // raise ValueError("x") is a constructor call in brace targets
      if (v?.kind === "call" && v.callee.kind === "name" &&
          /^[A-Z]/.test(v.callee.name))
        v = { kind: "new", callee: v.callee, args: v.args };
      if (this.match("from")) { this.parseExpr();
        this.onLoss?.("T1", "python/raise-from", "raise-from chaining dropped"); }
      this.skipNewlines();
      return [{ kind: "throw", value: v }];
    }
    if (t.value === "assert") {
      this.next();
      const cond = this.parseExpr();
      const msg = this.match(",") ? this.parseExpr()
        : { kind: "string" as const, value: "assertion failed" };
      this.skipNewlines();
      return [{ kind: "if", cond: { kind: "unary", op: "!", expr: cond },
        then: [{ kind: "throw", value: { kind: "new",
          callee: { kind: "name", name: "AssertionError" }, args: [msg] } }] }];
    }
    if (t.value === "break" || t.value === "continue" || t.value === "pass") {
      this.next(); this.skipNewlines();
      return t.value === "pass" ? [] : [{ kind: t.value as "break" }];
    }
    if (t.value === "global" || t.value === "nonlocal") {
      const kw = this.next().value;
      const names: string[] = [];
      while (this.peek().kind === "ident") { names.push(this.ident()); if (!this.match(",")) break; }
      this.skipNewlines();
      this.onLoss?.("T1", `python/${kw}`, `${kw} ${names.join(", ")} dropped; scoping not in IR`);
      return [{ kind: "comment", text: `slop: ${kw} ${names.join(", ")}` }];
    }
    if (t.value === "import" || t.value === "from" || t.value === "match" || t.value === "del")
      throw new Error(`python: ${t.value} in nested body not in IR subset (T2)`);
    // tuple unpack: a, b = ...
    if (t.kind === "ident" && this.peek(1).value === ",") {
      const save = this.pos;
      const names: string[] = [];
      let ok = true;
      for (;;) {
        if (this.match("*")) names.push("*" + this.ident());
        else if (this.peek().kind === "ident") names.push(this.ident());
        else { ok = false; break; }
        if (!this.match(",")) break;
        if (this.is("=")) break;
      }
      if (ok && this.match("=")) {
        const value = this.parseExpr();
        this.skipNewlines();
        const tmp = `__u${this.tempSeq++}`;
        return [{ kind: "let", name: tmp, mutable: true, init: value },
          ...names.map((n, i) => ({ kind: "let" as const, name: n.replace(/^\*/, ""),
            mutable: true, init: { kind: "index" as const,
              object: { kind: "name" as const, name: tmp },
              index: { kind: "int" as const, value: i } } }))];
      }
      this.pos = save;
    }
    const e = this.parseExpr();
    if (this.is(":") && e.kind === "name") { // annotated assign
      this.next(); const type = this.parseGenericType();
      const init = this.match("=") ? this.parseExpr() : undefined;
      this.skipNewlines();
      return [{ kind: "let", name: e.name, type, mutable: true, init }];
    }
    const AUG = ["=", "+=", "-=", "*=", "/=", "//=", "%=", "**=", "&=", "|=", "^=", "<<=", ">>="];
    if (AUG.includes(this.peek().value)) {
      const op = this.next().value;
      let value = this.parseExpr();
      const chain: Expr[] = [e];
      while (op === "=" && this.is("=")) { this.next(); chain.push(value); value = this.parseExpr(); }
      if (this.match(",")) {
        const items = [value];
        while (this.peek().kind !== "newline" && this.peek().kind !== "dedent" && !this.eof()) {
          items.push(this.parseExpr());
          if (!this.match(",")) break;
        }
        value = { kind: "array", items };
      }
      this.skipNewlines();
      return chain.map((target) =>
        op === "=" && target.kind === "name"
          ? { kind: "let", name: target.name, mutable: true, init: value } as Stmt
          : { kind: "assign", target, op, value } as Stmt);
    }
    this.skipNewlines();
    if (e.kind === "binary" && (e.op === "+=" || e.op === "-="))
      return [{ kind: "assign", target: e.left, op: e.op, value: e.right }];
    return [{ kind: "expr", expr: e }];
  }

  withHooks(other: Parser): Parser {
    this.primaryHook = other.primaryHook; this.keywords = other.keywords; this.opMap = other.opMap;
    this.ternary = other.ternary; this.elvis = other.elvis; this.condExpr = other.condExpr;
    this.coalesce = other.coalesce; this.bitwise = other.bitwise;
    this.bitwiseHigh = other.bitwiseHigh; this.sliceIndex = other.sliceIndex;
    this.spread = other.spread; this.postfixSameLine = other.postfixSameLine;
    this.onLoss = other.onLoss;
    return this;
  }
}

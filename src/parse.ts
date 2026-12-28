// Shared lexer + expression parser. Language files supply statement/decl grammar.
import type { Expr, Span } from "./ir";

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
    if (t.value === "await") { this.next(); return { kind: "await", expr: this.parseUnary() }; }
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
        if (link.kind === "call") e = { kind: "call", callee: e, args: link.args };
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
    const hooked = this.primaryHook?.(this);
    if (hooked) return hooked;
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
  withHooks(other: Parser): Parser {
    this.primaryHook = other.primaryHook; this.keywords = other.keywords; this.opMap = other.opMap;
    this.ternary = other.ternary; this.elvis = other.elvis; this.condExpr = other.condExpr;
    this.coalesce = other.coalesce; this.bitwise = other.bitwise;
    this.bitwiseHigh = other.bitwiseHigh; this.sliceIndex = other.sliceIndex;
    this.spread = other.spread; this.postfixSameLine = other.postfixSameLine;
    return this;
  }
}

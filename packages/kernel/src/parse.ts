// Shared lexer + expression parser. Language files supply statement/decl grammar.
import type {ViewExpr as Expr, ViewParam as Param, Span, ViewStmt as Stmt, ViewType as Type} from "./ir";
import {T} from "./ir";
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

/** Dotted type path from a name/member chain (errors.ValueError), else
 *  undefined — except/catch types keep their qualifier instead of
 *  silently truncating to the last segment. */
function dottedName(e: Expr): string | undefined {
  if (e.kind === "name") return e.name;
  if (e.kind === "member") {
    const base = dottedName(e.object);
    return base ? `${base}.${e.name}` : undefined;
  }
  return undefined;
}

/** Rewrite bare rethrow (Python `raise`, C# `throw;` — throw with no
 *  value) in a handler body to throw the bound exception. Descends
 *  if/loops/try body+finally (the active exception is still the
 *  handler's there) but not inner catches (rewritten at their own
 *  parse) or lambda bodies (no active exception). Returns whether any
 *  bare rethrow was found. */
function rewriteRethrow(stmts: Stmt[], name: string): { stmts: Stmt[]; found: boolean } {
  let found = false;
  const walk = (ss: Stmt[]): Stmt[] => ss.map((st): Stmt => {
    switch (st.kind) {
      case "throw":
        if (st.value) return st;
        found = true;
        return { kind: "throw", value: { kind: "name", name } };
      case "if": return { ...st, then: walk(st.then),
        else: st.else ? walk(st.else) : undefined };
      case "while": case "forRange": case "forEach":
        return { ...st, body: walk(st.body) };
      case "forC": return { ...st, body: walk(st.body) };
      case "try": return { ...st, body: walk(st.body),
        finallyBody: st.finallyBody ? walk(st.finallyBody) : undefined };
      default: return st;
    }
  });
  return { stmts: walk(stmts), found };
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

/** Python unpack binds `a, *b, c = tmp`: starred name gets the middle
 *  slice, names after it index from the end (len(tmp)-k) — indexing
 *  them from the start was a silent mistranslation. */
function unpackBinds(names: string[], tmp: string): Stmt[] {
  const star = names.findIndex((n) => n.startsWith("*"));
  return names.map((n, i) => {
    const name = n.replace(/^\*/, "");
    const src: Expr = { kind: "name", name: tmp };
    let init: Expr;
    if (i === star) {
      const tail = names.length - i - 1;
      init = { kind: "call", callee: { kind: "name", name: "slice" },
        args: [src, { kind: "int", value: i },
          tail ? { kind: "binary", op: "-",
            left: { kind: "call", callee: { kind: "name", name: "len" }, args: [src] },
            right: { kind: "int", value: tail } }
          : { kind: "null" }] };
    } else if (star >= 0 && i > star) {
      init = { kind: "index", object: src, index: { kind: "binary", op: "-",
        left: { kind: "call", callee: { kind: "name", name: "len" }, args: [src] },
        right: { kind: "int", value: names.length - i } } };
    } else {
      init = { kind: "index", object: src, index: { kind: "int", value: i } };
    }
    return { kind: "let" as const, name, mutable: true, init };
  });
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

const PUNCTS = [">>>=", ">>>", "===", "!==", "...", "**=", "//=", "??=", "||=", "&&=", "<<=", ">>=", "@=",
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
    // bytes literal b"..." has no IR string equivalent: dropping the b
    // silently turned bytes into str (indexing/iteration differ) — T2.
    if (prefix && /[bB]/.test(prefix))
      throw new Error("python: bytes literal not in IR subset (T2)");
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
      // rust/go/js suffixes (u64, f32, L) are type annotations, dropped;
      // n (JS bigint) and j/i (complex) change the VALUE's kind, so keep
      // them on the token for parsePrimary instead of silently erasing.
      let suffix = "";
      while (i < src.length && /[a-zA-Z]/.test(src[i]!)) suffix += src[i++];
      if (["n", "j", "J", "i"].includes(suffix)) num += suffix;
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
  /** T1 notes for constructs core itself drops (type-param
   *  default/variance, base type arguments). No language file wires
   *  onLoss yet, so these also ride the IR as comment statements /
   *  marker note args — visible in output, never silent. */
  private pendingNotes: string[] = [];
  private noteLoss(construct: string, detail: string) {
    this.onLoss?.("T1", construct, detail);
    this.pendingNotes.push(`slop T1 ${construct}: ${detail}`);
  }
  private drainNotes(): Stmt[] {
    const notes = this.pendingNotes;
    this.pendingNotes = [];
    return notes.map((text) => ({ kind: "comment" as const, text }));
  }
  /** Nested Python class names seen so far: calls to them are
   *  constructor calls (IR `new`), like top-level class instantiation. */
  classNames = new Set<string>();
  /** Core nested-generator bodies only: `yield` is an IR yield expr.
   *  Off at top level, where language files own generator handling
   *  (their Decl has no generator flag set by core). */
  yieldExpr = false;
  private tempSeq = 0;
  /** >0 while parsing a catch/except body: bare raise/throw; there is
   *  a rethrow of the bound exception, elsewhere it is an error the
   *  emitter would otherwise silently invent a fresh Error for. */
  handlerDepth = 0;
  private paramPrelude: Stmt[] = [];

  parseExpr(): Expr {
    // Python walrus: name := expr (assignment expression, value is expr).
    // Parenthesised form reaches here too via parsePrimary "(".
    if (this.lang === "python" && this.peek().kind === "ident" &&
        this.peek(1).value === ":=") {
      const name = this.ident(); this.expect(":=");
      return { kind: "binary", op: ":=",
        left: { kind: "name", name }, right: this.parseExpr() };
    }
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
  parseShift() { return this.bitwise ? this.bin(() => this.parseAdd(), ["<<", ">>", ">>>"]) : this.parseAdd(); }
  parseAdd() { return this.bin(() => this.parseMul(), ["+", "-"]); }
  parseMul(): Expr {
    let l = this.parsePow();
    for (;;) {
      const ahead = this.peekPastComments();
      if ((this.lang === "python" ? ["*", "/", "%", "//", "@"] : ["*", "/", "%", "//"]).includes(this.opMap[ahead] ?? ahead)) this.skipComments();
      const raw = this.peek().value;
      const op = this.opMap[raw] ?? raw;
      if (!(this.lang === "python" ? ["*", "/", "%", "//", "@"] : ["*", "/", "%", "//"]).includes(op) || this.peek().kind === "eof") return l;
      if (!(this.lang === "python" ? ["*", "/", "%", "//", "@"] : ["*", "/", "%", "//"]).includes(raw) && !(raw in this.opMap)) return l;
      this.next();
      const r = this.parsePow();
      if (["python", "ruby", "lua", "perl"].includes(this.lang) && op === "%") {
        // % is floored modulo in Python/Ruby/Lua/Perl, not the
        // truncating remainder: -7 % 3 == 2 there, -1 in TS/Rust/Go/Java.
        // Canonical "mod".
        l = { kind: "binary", op: "mod", left: l, right: r };
      } else if (["python", "ruby"].includes(this.lang) && op === "*" &&
          ((l.kind === "string" || l.kind === "array") ||
           (r.kind === "string" || r.kind === "array"))) {
        // Sequence repetition: 'ab' * 3 / [0] * n / n * 'ab'. Numeric
        // multiplication of a string/array literal is repetition in
        // Python and NaN/error elsewhere — never emit a bare *.
        const seq = l.kind === "string" || l.kind === "array" ? l : r;
        const count = seq === l ? r : l;
        l = { kind: "call", callee: { kind: "name", name: "__repeat" },
          args: [seq, count] };
      } else l = { kind: "binary", op, left: l, right: r };
    }
  }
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
    if (t.kind === "punct" && (t.value === "++" || t.value === "--")) {
      this.next();
      const target = this.parseUnary();
      const delta: Expr = { kind: "binary", op: t.value === "++" ? "+" : "-",
        left: target, right: { kind: "int", value: 1 } };
      // ++x on a name is a walrus assignment expression: exact in
      // Python ((x := x + 1)) and TS ((x = x + 1)), unlike a nested
      // += which Python cannot parse. Member/index targets keep +=
      // (statement position is exact; nested use is reported).
      if (target.kind === "name")
        return { kind: "binary", op: ":=", left: target, right: delta };
      // member/index: canonical pre++/pre-- (new value)
      return { kind: "binary", op: t.value === "++" ? "pre++" : "pre--",
        left: target, right: { kind: "int", value: 1 } };
    }
    return this.parsePostfix();
  }
  /** Rest of a Python generator expression after its element:
   *  `for names in iter (if cond)* (for ...)*`, lowered to the same
   *  eager map/filter/flatMap chain as comprehensions (T1: laziness
   *  lost, reported via onLoss). */
  private parseGenexpRest(elt: Expr): Expr {
    const clauses: { names: (string | null)[]; iter: Expr; conds: Expr[] }[] = [];
    while (this.is("for")) {
      this.next();
      const names: (string | null)[] = [];
      const paren = this.match("(");
      for (;;) {
        names.push(this.peek().kind === "ident" ? this.ident() : (this.next(), null));
        if (!this.match(",")) break;
        if (paren && this.is(")")) break;
      }
      if (paren) this.expect(")");
      this.expect("in");
      const saveCond = this.condExpr; this.condExpr = false;
      const iter = this.parseExpr();
      const conds: Expr[] = [];
      while (this.match("if")) conds.push(this.parseExpr());
      this.condExpr = saveCond;
      clauses.push({ names, iter, conds });
    }
    this.onLoss?.("T1", "python/genexp",
      "generator expression lowered to eager map/filter");
    const subst = (names: (string | null)[], tmp: string, e: Expr): Expr => {
      const map = new Map<string, number>();
      names.forEach((n, i) => { if (n) map.set(n, i); });
      const walk = (n: unknown): unknown => {
        if (Array.isArray(n)) return n.map(walk);
        if (!n || typeof n !== "object") return n;
        const o = { ...(n as Record<string, unknown>) };
        if (o.kind === "name" && map.has(o.name as string))
          return { kind: "index", object: { kind: "name", name: tmp },
            index: { kind: "int", value: map.get(o.name as string)! } };
        for (const k of Object.keys(o)) o[k] = walk(o[k]);
        return o;
      };
      return walk(e) as Expr;
    };
    const build = (i: number): Expr => {
      const c = clauses[i]!;
      const last = i === clauses.length - 1;
      let base = c.iter;
      const varName = c.names.length === 1 ? (c.names[0] ?? "_") : `__u${this.tempSeq++}`;
      for (const cond of c.conds) {
        base = { kind: "call", callee: { kind: "member", object: base, name: "filter" },
          args: [{ kind: "lambda", params: [{ name: varName }],
            body: c.names.length > 1 ? subst(c.names, varName, cond) : cond }] };
      }
      const inner: Expr = last ? elt : build(i + 1);
      const body: Expr = c.names.length > 1 && last ? subst(c.names, varName, inner) : inner;
      return { kind: "call",
        callee: { kind: "member", object: base, name: last ? "map" : "flatMap" },
        args: [{ kind: "lambda", params: [{ name: varName }], body }] };
    };
    return build(0);
  }
  parsePostfix(start?: Expr): Expr {
    const base = start ?? this.parsePrimary();
    type Link =
      | { kind: "call"; args: Expr[]; optional?: boolean }
      | { kind: "member"; name: string; optional?: boolean }
      | { kind: "index"; index: Expr; optional?: boolean }
      | { kind: "slice"; rest: Expr[] }
      | { kind: "tagged"; strings: string[]; exprs: Expr[] }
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
          } else {
            let arg = this.parseExpr();
            // Python generator expression as a call argument:
            // sum(x*x for x in xs) — the parenthesised form goes through
            // the lang hook, this bare form reaches core parseArgs.
            if (this.lang === "python" && this.is("for")) arg = this.parseGenexpRest(arg);
            args.push(arg);
          }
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
      } else if (tsLike && (this.peek().kind === "interp" ||
          (this.peek().kind === "str" &&
           this.peek().span.line === this.toks[Math.max(0, this.pos - 1)]!.span.line &&
           // a plain string after an expression is a tagged template
           // only when it came from backticks; lexer loses that, so a
           // same-line string here is otherwise a syntax error anyway
           links.length >= 0 && this.peekPastComments() !== ""))) {
        // Tagged template tag`hi ${x}` -> tag(["hi ", ""], x): the call
        // and its string parts survive; dropping it was silent.
        const tok = this.next();
        const parts = tok.parts ?? [tok.value];
        const strings = parts.filter((_, i) => i % 2 === 0);
        const exprs = parts.filter((_, i) => i % 2 === 1).map((src) =>
          new Parser(lex(src), this.lang).withHooks(this).parseExpr());
        links.push({ kind: "tagged", strings, exprs });
      } else if (this.match("?.")) {
        if (this.match("(")) links.push({ kind: "call", args: parseArgs(), optional: true });
        else if (this.match("[")) parseIndex(true);
        else if (this.match("#")) links.push({ kind: "member", name: `__private_${this.ident()}`, optional: true });
        else links.push({ kind: "member", name: this.ident(), optional: true });
      } else if (this.match("?->")) {
        links.push({ kind: "member", name: this.ident(), optional: true });
      } else if ((this.lang === "csharp" || this.lang === "dart") && this.is("?") &&
                 this.peek(1).value === "[" && this.peek().span.end === this.peek(1).span.start) {
        this.next(); this.next(); parseIndex(true); // a?[0] (C#/Dart)
      } else if (this.match(".")) {
        // #private member -> __private_name (consistent rename in the
        // class body and at access sites; privacy itself is not in IR)
        if (this.match("#")) links.push({ kind: "member", name: `__private_${this.ident()}` });
        else links.push({ kind: "member", name: this.ident() });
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
      } else if (this.peek().kind === "punct" &&
                 (this.is("++") || this.is("--"))) {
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
        // import.meta / import(x) (TS/JS): `import` is not a value name;
        // verbatim it emitted invalid Python. Canonical markers, emit
        // re-spells for brace targets (see ir.ts).
        if (tsLike && link.kind === "member" && link.name === "meta" &&
            e.kind === "name" && e.name === "import") {
          e = { kind: "name", name: "__importMeta" }; continue;
        }
        if (tsLike && link.kind === "call" &&
            e.kind === "name" && e.name === "import") {
          e = { kind: "call", callee: { kind: "name", name: "__dynamicImport" },
            args: link.args }; continue;
        }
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
        if (link.kind === "tagged")
          e = { kind: "call", callee: e, args: [
            { kind: "array", items: link.strings.map((s): Expr => ({ kind: "string", value: s })) },
            ...link.exprs] };
        else if (link.kind === "call")
          e = this.lang === "python" && e.kind === "name" && this.classNames.has(e.name)
            ? { kind: "new", callee: e, args: link.args }
            : { kind: "call", callee: e, args: link.args };
        else if (link.kind === "member") e = { kind: "member", object: e, name: link.name, optional: link.optional };
        else if (link.kind === "index")
          // Python/Ruby negative index counts from the end (xs[-1] is
          // the last element, not a "-1" property): canonical __at.
          e = ["python", "ruby"].includes(this.lang) && link.index.kind === "unary" && link.index.op === "-"
            ? { kind: "call", callee: { kind: "name", name: "__at" }, args: [e, link.index] }
            : { kind: "index", object: e, index: link.index };
        else if (link.kind === "slice")
          e = { kind: "call", callee: { kind: "name", name: "slice" }, args: [e, ...link.rest] };
        else if (e.kind === "name") {
          // x++ yields the OLD value: (x := x + 1) - 1. The previous
          // += form was invalid Python nested and yielded the new
          // value everywhere.
          const delta: Expr = { kind: "binary", op: link.op === "++" ? "+" : "-",
            left: e, right: { kind: "int", value: 1 } };
          e = { kind: "binary", op: link.op === "++" ? "-" : "+",
            left: { kind: "binary", op: ":=", left: e, right: delta },
            right: { kind: "int", value: 1 } };
        } else {
          // member/index: canonical post++/post-- (old value)
          e = { kind: "binary", op: link.op === "++" ? "post++" : "post--",
            left: e, right: { kind: "int", value: 1 } };
        }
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
      if (/[jJi]$/.test(t.value))
        throw new Error(`${this.lang}: complex literal ${t.value} not in IR subset (T2)`);
      if (t.value.endsWith("n")) { // JS bigint: exact only within IR number
        const v = BigInt(t.value.slice(0, -1));
        if (v > BigInt(Number.MAX_SAFE_INTEGER))
          throw new Error(`${this.lang}: bigint literal ${t.value} exceeds IR number range (T2)`);
        return { kind: "int", value: Number(v) };
      }
      // Leading-zero octal (C/C++/Java/Go/PHP/Ruby/Perl/Groovy): 017 is
      // 15, not 17 — parseInt silently mistranslated it. Python rejects
      // the form outright; other languages read it as decimal.
      if (/^0[0-7]+$/.test(t.value) &&
          ["c", "cpp", "java", "go", "php", "ruby", "perl", "groovy"].includes(this.lang))
        return { kind: "int", value: parseInt(t.value, 8) };
      if (this.lang === "python" && /^0[0-9]+$/.test(t.value))
        throw new Error(`python: leading-zero integer ${t.value} not in IR subset (T2)`);
      const isFloat = /[.eE]/.test(t.value) && !/^0[xX]/.test(t.value);
      return isFloat ? { kind: "float", value: parseFloat(t.value) } : { kind: "int", value: parseInt(t.value) };
    }
    if (t.value === "..." && this.lang === "python")
      return { kind: "name", name: "Ellipsis" };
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
          // python f-string: {x!r:>10.2f} / {x=} — conversion + format
          // spec become repr()/format() calls (exact in Python, a named
          // helper elsewhere); dropping them was a silent mistranslation.
          let src = p, conv: string | undefined, spec: string | undefined;
          let debug = false;
          if (this.lang === "python") {
            // top-level !conv / :spec / trailing = (not inside []/()/quotes,
            // so {d['a:b']} and {xs[1:2]} stay expressions)
            let depth = 0, cut = -1;
            for (let j = 0; j < src.length; j++) {
              const ch = src[j]!;
              if (ch === "'" || ch === '"') {
                j++;
                while (j < src.length && src[j] !== ch) { if (src[j] === "\\") j++; j++; }
                continue;
              }
              if ("([{".includes(ch)) depth++;
              else if (")]}".includes(ch)) depth--;
              else if (depth === 0 && ch === "!" && /[rsa]/.test(src[j + 1] ?? "") &&
                  (j + 2 >= src.length || src[j + 2] === ":")) { cut = j; break; }
              else if (depth === 0 && ch === ":" && src[j + 1] !== "=") { cut = j; break; }
              else if (depth === 0 && ch === "=" && j === src.length - 1) { cut = j; break; }
            }
            if (cut > 0) {
              const tail = src.slice(cut);
              src = src.slice(0, cut);
              if (tail === "=") debug = true;
              else if (tail.startsWith("!")) {
                conv = tail[1];
                if (tail[2] === ":") spec = tail.slice(3);
              } else spec = tail.slice(1);
              // nested spec {x:>{w}} handled below via specParts
            }
          }
          let expr: Expr = new Parser(lex(src, { python: this.lang === "python" }), this.lang).withHooks(this).parseExpr();
          if (conv)
            expr = { kind: "call",
              callee: { kind: "name", name: conv === "r" ? "repr" : conv === "s" ? "str" : "ascii" },
              args: [expr] };
          if (spec !== undefined) {
            // Nested replacement fields in the spec (f"{x:>{w}.{p}f}")
            // become an interp spec argument: format(x, f">{w}.{p}f").
            let specExpr: Expr = { kind: "string", value: spec };
            if (/[{}]/.test(spec)) {
              const parts: (string | Expr)[] = [];
              let rest = spec;
              for (;;) {
                const open = rest.indexOf("{");
                if (open < 0) { parts.push(rest.replace(/\}\}/g, "}")); break; }
                const close = rest.indexOf("}", open);
                if (close < 0 || rest.slice(open + 1, close).includes("{"))
                  throw new Error("python: f-string nested format spec not in IR subset (T2)");
                parts.push(rest.slice(0, open).replace(/\{\{/g, "{"));
                parts.push(new Parser(lex(rest.slice(open + 1, close),
                  { python: true }), this.lang).withHooks(this).parseExpr());
                rest = rest.slice(close + 1);
              }
              specExpr = { kind: "interp", parts };
            }
            expr = { kind: "call", callee: { kind: "name", name: "format" },
              args: [expr, specExpr] };
          }
          if (debug) {
            // {x=} renders "x=" + repr(x): fold the label into the
            // preceding literal part by returning a concat expression
            expr = { kind: "binary", op: "+",
              left: { kind: "string", value: `${src.trim()}=` },
              right: { kind: "call", callee: { kind: "name", name: "repr" }, args: [expr] } };
          }
          return expr;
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
    if (v === "@" && (this.lang === "python" ||
        this.lang === "typescript" || this.lang === "javascript")) {
      // Decorated nested decl claimed from expression fallthrough:
      // __decorate("name", declExpr, deco...) — stmtsStr renders the
      // declaration then name = deco(name) bottom-up. (Statement
      // grammars that own the context desugar directly instead.)
      const decos: Expr[] = [];
      while (this.match("@")) {
        let d: Expr = { kind: "name", name: this.ident() };
        while (this.match(".")) d = { kind: "member", object: d, name: this.ident() };
        if (this.is("(")) d = this.parsePostfix(d);
        decos.push(d);
        if (this.lang === "python") this.skipNewlines(); else this.skipSemis();
      }
      const decl = this.parseNestedDecl();
      if (!decl)
        throw new Error(`${this.lang}: decorator on non-declaration not in IR (T2)`);
      const name = decl.kind === "lambda" && decl.name ? decl.name
        : decl.kind === "call" && decl.args[0]?.kind === "string"
          ? decl.args[0].value : "";
      if (!name)
        throw new Error(`${this.lang}: decorator on anonymous declaration not in IR (T2)`);
      return this.marker("__decorate",
        [{ kind: "string", value: name }, decl, ...decos]);
    }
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
    const tp = this.parseTypeParamsCore();
    const params = this.parseGenericParams();
    const ret0 = this.match(":") ? this.parseGenericType() : undefined;
    const ret = isAsync && ret0?.kind === "named" && ret0.name === "Promise" && ret0.args?.[0]
      ? ret0.args[0] : ret0;
    const prevYield = this.yieldExpr;
    this.yieldExpr = isGen;
    let block: Stmt[];
    try { block = this.parseBraceBlock(); } finally { this.yieldExpr = prevYield; }
    const body = [...this.drainNotes(), ...this.paramPrelude, ...block];
    this.paramPrelude = [];
    return { kind: "lambda", params, ret, body, async: isAsync || undefined,
      generator: isGen || undefined, name,
      typeParams: tp?.names, typeParamBounds: tp && Object.keys(tp.bounds).length ? tp.bounds : undefined };
  }

  /** Capture raw type text until a depth-0 stop token (not consumed).
   *  Bounds stay textual: they are never runtime checks in any target. */
  private captureTypeText(stops: string[]): string {
    const toks: string[] = [];
    let depth = 0;
    for (;;) {
      const v = this.peek().value;
      if (this.eof()) break;
      if (depth === 0 && stops.includes(v)) break;
      if (v === "<" || v === "[" || v === "(" || v === "{") depth++;
      else if (v === ">" || v === "]" || v === ")" || v === "}") {
        if (depth === 0) break;
        depth--;
      } else if (v === ">>") {
        if (depth < 2) break;
        depth -= 2;
      }
      toks.push(this.next().value);
    }
    return toks.join(" ").replace(/ ([<>,.\[\](){}|&?:])/g, "$1")
      .replace(/([<(.\[{|&]) /g, "$1").replace(/,([^ ])/g, ", $1").trim();
  }

  /** TS/Java/C# `<T extends B = D, const U, out V>`: names + bounds kept
   *  in IR; defaults/variance have no IR slot and are T1, never silent
   *  (previously the whole list was skipped with no loss at all). */
  parseTypeParamsCore(): { names: string[]; bounds: Record<string, string> } | undefined {
    if (!this.is("<")) return undefined;
    this.next();
    const names: string[] = [], bounds: Record<string, string> = {};
    while (!this.is(">") && !this.eof()) {
      if (["const", "in", "out"].includes(this.peek().value) &&
          this.peek(1).kind === "ident") {
        this.noteLoss(`${this.lang}/type-param-variance`,
          `type parameter modifier "${this.peek().value}" dropped`);
        this.next();
      }
      const name = this.ident();
      names.push(name);
      if (this.match("extends")) bounds[name] = this.captureTypeText([",", ">", "="]);
      if (this.match("=")) {
        this.captureTypeText([",", ">"]);
        this.noteLoss(`${this.lang}/type-param-default`,
          `default for type parameter ${name} dropped`);
      }
      if (!this.match(",")) break;
    }
    this.expect(">");
    return { names, bounds };
  }

  /** PEP 695 `[T: B, *Ts, **P, U = D]`: same IR shape as TS bounds. */
  parsePyTypeParamsCore(): { names: string[]; bounds: Record<string, string> } | undefined {
    if (!this.is("[")) return undefined;
    this.next();
    const names: string[] = [], bounds: Record<string, string> = {};
    while (!this.is("]") && !this.eof()) {
      const variadic = this.match("*") || this.match("**");
      const name = this.ident();
      names.push(name);
      if (variadic)
        this.noteLoss("python/type-param-variadic",
          `variadic type parameter ${name} lowered to plain type parameter`);
      if (this.match(":")) bounds[name] = this.captureTypeText([",", "]", "="]);
      if (this.match("=")) {
        this.captureTypeText([",", "]"]);
        this.noteLoss("python/type-param-default",
          `default for type parameter ${name} dropped`);
      }
      if (!this.match(",")) break;
    }
    this.expect("]");
    return { names, bounds };
  }

  /** Marker extra args: [bounds map] or [bounds map, notes map].
   *  Bounds map: every param name -> bound string | null. Notes map:
   *  T1 note text -> null (see pendingNotes). */
  private boundsArg(tp?: { names: string[]; bounds: Record<string, string> }): Expr[] {
    const notes = this.drainNotes();
    if (!tp?.names.length && !notes.length) return [];
    const bounds = this.strMap((tp?.names ?? []).map((n) => ({
      key: n,
      value: tp!.bounds[n] ? { kind: "string" as const, value: tp!.bounds[n]! }
        : { kind: "null" as const } })));
    if (!notes.length) return [bounds];
    return [bounds, this.strMap(notes.map((s) => ({
      key: s.kind === "comment" ? s.text : "",
      value: { kind: "null" as const } })))];
  }

  /** `extends Base<T>` type arguments: only the base name is in IR. */
  private skipTypeArgs() {
    if (!this.is("<")) return;
    this.skipTypeParams();
    this.noteLoss(`${this.lang}/generics-extends-args`,
      "generic type arguments on base type dropped; base name kept");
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
      // Pre-scan sibling keys so a rest bind {...rest} can exclude all
      // of them wherever it sits: rest = __rest(src, "a", "b") (emit.ts).
      const siblingKeys: string[] = [];
      {
        let depth = 1;
        for (let j = this.pos; j < this.toks.length && depth > 0; j++) {
          const v = this.toks[j]!.value;
          if (v === "{" || v === "[") depth++;
          else if (v === "}" || v === "]") depth--;
          else if (depth === 1 && this.toks[j]!.kind === "ident" &&
              [":", ",", "}", "="].includes(this.toks[j + 1]?.value ?? "") &&
              !["...", ".", ":"].includes(this.toks[j - 1]?.value ?? ""))
            siblingKeys.push(v);
        }
      }
      while (!this.is("}") && !this.eof()) {
        this.skipComments();
        if (this.match("...")) {
          const name = this.ident();
          out.push({ kind: "let", name, mutable: true, init: {
            kind: "call", callee: { kind: "name", name: "__rest" },
            args: [src, ...siblingKeys.map((k): Expr => ({ kind: "string", value: k }))] } });
        } else {
          const keyTok = this.next();
          const key = keyTok.value;
          const access: Expr = { kind: "member", object: src, name: key };
          if (this.match(":")) {
            if (this.is("{") || this.is("[")) out.push(...this.parsePatternBinds(access));
            else out.push({ kind: "let", name: this.ident(), mutable: true, init: withDefault(access) });
          } else {
            out.push({ kind: "let", name: key, mutable: true, init: withDefault(access) });
          }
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
    if (t.value === "@") {
      // Class decorator: @deco class A {} -> class A; A = deco(A)
      // (bottom-up for stacked decorators, arguments preserved).
      // Member decorators have no such desugar in the marker: T2.
      const decos: Expr[] = [];
      while (this.match("@")) {
        let d: Expr = { kind: "name", name: this.ident() };
        while (this.match(".")) d = { kind: "member", object: d, name: this.ident() };
        if (this.is("(")) d = this.parsePostfix(d);
        decos.push(d);
        this.skipSemis();
      }
      if (!(this.is("class") || (this.is("abstract") && this.peek(1).value === "class")))
        throw new Error(`${this.lang}: decorator on non-class declaration not in IR (T2)`);
      const marker = this.parseNestedDecl()!;
      const cname = marker.kind === "call" && marker.args[0]?.kind === "string"
        ? marker.args[0].value : "";
      if (!cname)
        throw new Error(`${this.lang}: decorator on anonymous class not in IR (T2)`);
      this.match(";");
      return [{ kind: "expr", expr: marker },
        ...decos.reverse().map((d): Stmt => ({ kind: "assign",
          target: { kind: "name", name: cname }, op: "=",
          value: { kind: "call", callee: d, args: [{ kind: "name", name: cname }] } }))];
    }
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
        let prelude: Stmt[] = [];
        if (this.match("(")) {
          this.match("final"); // Java catch (final Exception e)
          if (this.is("{") || this.is("[")) {
            // TS catch ({message}) / catch ([a]): bind temp + pattern
            name = `__exc${this.tempSeq++}`;
            prelude = this.parsePatternBinds({ kind: "name", name });
            if (this.match(":")) this.parseGenericType();
          } else {
            // TS: catch (e) / catch (e: unknown);
            // Java/C#/PHP: catch (A | B e) / catch (ns.A e) / catch (A)
            let first = this.ident();
            while (this.match(".")) first += `.${this.ident()}`;
            if (this.is("<")) { // catch (MyError<T> e): type args erased
              let depth = 0;
              do { const v = this.next().value;
                if (v === "<") depth++; else if (v === ">") depth--;
              } while (depth > 0 && !this.eof());
            }
            if (this.match(":")) { this.parseGenericType(); name = first; }
            else if (this.is("|") || this.peek().kind === "ident") {
              types.push(first);
              while (this.match("|")) {
                let ty = this.ident();
                while (this.match(".")) ty += `.${this.ident()}`;
                types.push(ty);
              }
              name = this.peek().kind === "ident" ? this.ident() : undefined;
            } else if (first.includes(".")) types.push(first);
            else name = first;
          }
          this.expect(")");
        }
        // C# exception filter: catch (E e) when (cond) { ... } — exact
        // desugar: rethrow when the filter fails (finally still runs,
        // outer handlers still see it). Previously `when(...)` leaked
        // into the handler as a call and the body escaped the catch.
        let filter: Expr | undefined;
        if (this.match("when")) {
          this.expect("("); filter = this.parseExpr(); this.expect(")");
          name ??= `__exc${this.tempSeq++}`;
        }
        this.handlerDepth++;
        let cbody: Stmt[];
        try { cbody = this.parseBraceBlock(); } finally { this.handlerDepth--; }
        if (filter) cbody = [{ kind: "if",
          cond: { kind: "unary", op: "!", expr: filter },
          then: [{ kind: "throw", value: { kind: "name", name: name! } }] },
          ...cbody];
        cbody = [...prelude, ...cbody];
        // bare throw; (C# rethrow) -> throw the bound exception;
        // synthesize a binding when the handler declared none
        const probe = rewriteRethrow(cbody, name ?? "__excProbe");
        if (probe.found) {
          name ??= `__exc${this.tempSeq++}`;
          cbody = rewriteRethrow(cbody, name).stmts;
        }
        if (types.length > 1) for (const ty of types) catches.push({ name, type: ty, body: cbody });
        else catches.push({ name, type: types[0], body: cbody });
      }
      const finallyBody = this.match("finally") ? this.parseBraceBlock() : undefined;
      if (!catches.length && !finallyBody)
        throw new Error(`${this.lang}: try without catch/finally not in IR (T2)`);
      return [tryStmtOf(body, catches, finallyBody)];
    }
    if (t.value === "throw") {
      this.next();
      // throw; / throw } (C# rethrow): no value, resolved against the
      // enclosing handler by rewriteRethrow; outside one it is invalid
      // source the emitter must not silently turn into a fresh Error
      if (this.is(";") || this.is("}") || this.eof()) {
        if (!this.handlerDepth)
          this.onLoss?.("T1", `${this.lang}/rethrow`,
            "bare throw outside a catch handler; emitted as a fresh Error");
        this.match(";");
        return [{ kind: "throw" }];
      }
      const v = this.parseExpr(); this.match(";");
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
    const AUG = ["=", "+=", "-=", "*=", "/=", "%=", "**=", "&=", "|=", "^=", "<<=", ">>=", ">>>="];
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
    const tp = this.parseTypeParamsCore();
    let ext = "";
    if (this.match("extends")) {
      ext = this.ident();
      this.skipTypeArgs();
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
        // static initialization block -> static:__staticInit method;
        // stmtsStr calls it right after the class declaration, which is
        // when it runs (after static fields). Multiple blocks merge.
        this.next();
        const block = this.parseBraceBlock();
        const existing = methods.find((m) => m.key === "static:__staticInit");
        if (existing && existing.value.kind === "lambda" && Array.isArray(existing.value.body))
          existing.value = { ...existing.value, body: [...existing.value.body, ...block] };
        else methods.push({ key: "static:__staticInit",
          value: { kind: "lambda", params: [], body: block, name: "__staticInit" } });
        continue;
      }
      let isStatic = false, isAsync = false, isGen = false, isAccessor = false;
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
        else if (w === "accessor" && this.peek(1).kind === "ident" &&
                 ["=", ";", ":", "?", "!"].includes(this.peek(2).value)) {
          this.next(); isAccessor = true;
        } else if (w === "async" && this.peek(1).value !== "(" && this.peek(1).value !== "=") {
          this.next(); isAsync = true;
        } else if ((w === "get" || w === "set") &&
                   ((this.peek(1).kind === "ident" && this.peek(2).value === "(") ||
                    (this.peek(1).value === "#" && this.peek(3).value === "("))) {
          accessor = this.next().value as "get";
        } else if (w === "*" && (this.peek(1).kind === "ident" || this.peek(1).value === "#")) {
          this.next(); isGen = true;
        } else break;
      }
      if (this.is("}")) break;
      let mname: string;
      if (this.match("#")) {
        mname = `__private_${this.ident()}`;
      } else if (this.is("[")) {
        this.next();
        if (this.peek().kind === "str") {
          mname = this.next().value; // ["name"]() computed literal key
          this.expect("]");
        } else {
          // [Symbol.dispose]() / [Symbol.asyncDispose]() -> canonical close
          const sym = this.ident();
          this.expect(".");
          const which = this.ident();
          this.expect("]");
          if (sym !== "Symbol" || !["dispose", "asyncDispose"].includes(which))
            throw new Error(`${this.lang}: computed class member not in IR (T2)`);
          mname = "close";
          if (which === "asyncDispose") isAsync = true;
        }
      } else {
        mname = this.peek().kind === "str" ? this.next().value : this.ident();
      }
      const mtp = this.parseTypeParamsCore();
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
        const body = [...this.drainNotes(), ...this.paramPrelude, ...block];
        this.paramPrelude = [];
        const prefix = `${isStatic ? "static:" : ""}${accessor ? `${accessor}:` : ""}${isGen ? "gen:" : ""}`;
        methods.push({ key: `${prefix}${mname}`,
          value: { kind: "lambda", params, ret, body, async: isAsync || undefined,
            generator: isGen || undefined, accessor, name: mname,
            typeParams: mtp?.names,
            typeParamBounds: mtp && Object.keys(mtp.bounds).length ? mtp.bounds : undefined } });
      } else {
        this.match("?"); this.match("!");
        if (this.match(":")) this.parseGenericType();
        const init = this.match("=") ? this.parseExpr() : null;
        this.match(";");
        if (isAccessor) {
          // auto-accessor: backing field + get/set pair (instance only;
          // a static backing store needs the class name in the body)
          if (isStatic)
            throw new Error(`${this.lang}: static accessor not in IR (T2)`);
          const backing = `__accessor_${mname}`;
          fields.push({ key: backing, value: init ?? { kind: "null" } });
          const selfMember: Expr = { kind: "member",
            object: { kind: "name", name: "this" }, name: backing };
          methods.push(
            { key: `get:${mname}`, value: { kind: "lambda", params: [],
              body: [{ kind: "return", value: selfMember }],
              accessor: "get", name: mname } },
            { key: `set:${mname}`, value: { kind: "lambda",
              params: [{ name: "value" }],
              body: [{ kind: "assign", target: selfMember, op: "=",
                value: { kind: "name", name: "value" } }],
              accessor: "set", name: mname } });
        } else {
          fields.push({ key: isStatic ? `static:${mname}` : mname,
            value: init ?? { kind: "null" } });
        }
      }
    }
    this.expect("}");
    return this.marker("__class", [
      { kind: "string", value: name }, { kind: "string", value: ext },
      this.strMap(methods), this.strMap(fields), ...this.boundsArg(tp)]);
  }

  private parseInterfaceDecl(): Expr {
    this.expect("interface");
    const name = this.ident();
    const tp = this.parseTypeParamsCore();
    let ext = "";
    if (this.match("extends")) {
      const bases = [this.ident()];
      this.skipTypeArgs();
      while (this.match(",")) { bases.push(this.ident()); this.skipTypeArgs(); }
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
      const mtp = this.parseTypeParamsCore();
      if (this.is("(")) {
        const params = this.parseGenericParams();
        const ret = this.match(":") ? this.parseGenericType() : undefined;
        methods.push({ key: mname, value: { kind: "lambda", params, ret, body: [], name: mname,
          typeParams: mtp?.names,
          typeParamBounds: mtp && Object.keys(mtp.bounds).length ? mtp.bounds : undefined } });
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
      this.strMap(fields), this.strMap(methods), ...this.boundsArg(tp)]);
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
    const tp = this.parsePyTypeParamsCore(); // PEP 695 type params
    const params = this.parseGenericParams({ dropSelf });
    const ret = this.match("->") ? this.parseGenericType() : undefined;
    const outerClass = this.inPyClass;
    this.inPyClass = false; // nested defs in a method body are not methods
    const prevYield = this.yieldExpr;
    this.yieldExpr = true; // yield here makes this def a generator
    let suite: Stmt[];
    try { suite = this.parsePySuite(); }
    finally { this.inPyClass = outerClass; this.yieldExpr = prevYield; }
    const body = [...this.drainNotes(), ...this.paramPrelude, ...suite];
    this.paramPrelude = [];
    const renamed = dropSelf ? renameSelf(body) : body;
    return { kind: "lambda", params, ret, body: renamed,
      async: isAsync || undefined,
      generator: containsYield(renamed) || undefined, name,
      typeParams: tp?.names,
      typeParamBounds: tp && Object.keys(tp.bounds).length ? tp.bounds : undefined };
  }

  private parsePyClass(): Expr {
    this.expect("class");
    const name = this.ident();
    this.classNames.add(name);
    const tp = this.parsePyTypeParamsCore();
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
        const bare = s.expr.name.replace(/^(static:|class:|get:|set:|gen:|abstract:|cached:|del:)+/, "");
        const prefix = s.expr.name.slice(0, s.expr.name.length - bare.length) +
          (s.expr.generator && !s.expr.name.includes("gen:") ? "gen:" : "");
        methods.push({ key: `${prefix}${bare}`, value: { ...s.expr, name: bare } });
      }
      else if (s.kind === "expr" && s.expr.kind === "string")
        fields.push({ key: "__doc__", value: s.expr }); // class docstring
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
      this.strMap(methods), this.strMap(fields), ...this.boundsArg(tp)]);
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

  /** One match pattern against a subject expr -> conds + binds.
   *  Recursive: nested sequence/mapping/class-keyword patterns, `as`,
   *  or-patterns without captures (capturing or-patterns are split into
   *  separate arms by parsePyMatch at the top level; nested capturing
   *  or stays T2 because its binds cannot hoist past the arm cond).
   *  Sequence/mapping arms type-check first (__isSeq/__isMap): without
   *  it a str/dict subject silently matched `case [a, b]` by length. */
  private parsePyPattern(subject: Expr, top = false): {
    conds: Expr[]; binds: Stmt[]; captures: Set<string>;
  } {
    const conds: Expr[] = [], binds: Stmt[] = [], captures = new Set<string>();
    const bind = (name: string, init: Expr) => {
      if (captures.has(name))
        throw new Error(`python: match duplicate capture "${name}" not in IR subset (T2)`);
      captures.add(name);
      binds.push({ kind: "let", name, mutable: true, init });
    };
    const merge = (sub: { conds: Expr[]; binds: Stmt[]; captures: Set<string> }) => {
      conds.push(...sub.conds);
      for (const b of sub.binds)
        if (b.kind === "let") bind(b.name, b.init!);
    };
    const literal = (): Expr | null => {
      const pt = this.peek();
      if (pt.value === "-" && this.peek(1).kind === "num") {
        this.next();
        const n = this.next();
        return { kind: "unary", op: "-",
          expr: /[.eE]/.test(n.value)
            ? { kind: "float", value: parseFloat(n.value) }
            : { kind: "int", value: parseInt(n.value) } };
      }
      if (pt.kind === "num") {
        this.next();
        return /[.eE]/.test(pt.value)
          ? { kind: "float", value: parseFloat(pt.value) }
          : { kind: "int", value: parseInt(pt.value) };
      }
      if (pt.kind === "str") { this.next(); return { kind: "string", value: pt.value }; }
      return null;
    };
    const one = (): void => {
      const pt = this.peek();
      if (pt.value === "_") { this.next(); return; }
      if (["True", "False", "None"].includes(pt.value)) {
        // identity, not equality: `case True` must not match subject 1
        this.next();
        conds.push({ kind: "binary", op: "is", left: subject,
          right: pt.value === "None" ? { kind: "null" }
            : { kind: "bool", value: pt.value === "True" } });
        return;
      }
      const lit = literal();
      if (lit) {
        conds.push({ kind: "binary", op: "==", left: subject, right: lit });
        return;
      }
      if (pt.value === "(") {
        // grouping unless a top-level comma makes it a sequence
        let depth = 0, isSeq = false;
        for (let k = this.pos; k < this.toks.length; k++) {
          const v = this.toks[k]!.value;
          if (["(", "[", "{"].includes(v)) depth++;
          else if ([")", "]", "}"].includes(v)) { depth--; if (depth === 0) break; }
          else if (v === "," && depth === 1) { isSeq = true; break; }
        }
        if (!isSeq && this.peek(1).value !== ")") {
          this.next();
          merge(this.parsePyPattern(subject));
          this.expect(")");
          return;
        }
      }
      if (pt.value === "[" || pt.value === "(") {
        const close = pt.value === "[" ? "]" : ")";
        this.next();
        const elems: { star?: string }[] = [];
        const subs: { at: (i: number, starIdx: number) => Expr;
          conds: Expr[]; binds: Stmt[]; captures: Set<string> }[] = [];
        // Element subjects depend on the star position (tail indexing),
        // known only after the whole list: parse into placeholders by
        // recording each element's pattern against a temp subject name,
        // then rewrite the temp to the real index expr.
        while (!this.is(close) && !this.eof()) {
          if (this.match("*")) {
            if (this.is("_")) { this.next(); elems.push({ star: "_" }); }
            else elems.push({ star: this.ident() });
          } else {
            const tmpName = `__pat${this.tempSeq++}`;
            const sub = this.parsePyPattern({ kind: "name", name: tmpName });
            subs.push({ ...sub, at: () => ({ kind: "name", name: tmpName }) });
            elems.push({});
          }
          if (!this.match(",")) break;
          if (this.is(close)) break;
        }
        this.expect(close);
        const starIdx = elems.findIndex((e) => e.star);
        const lenSubj: Expr = { kind: "call",
          callee: { kind: "name", name: "len" }, args: [subject] };
        conds.push({ kind: "call", callee: { kind: "name", name: "__isSeq" },
          args: [subject] });
        conds.push({ kind: "binary", op: starIdx >= 0 ? ">=" : "==",
          left: lenSubj,
          right: { kind: "int",
            value: starIdx >= 0 ? elems.length - 1 : elems.length } });
        const indexAt = (i: number): Expr => starIdx >= 0 && i > starIdx
          ? { kind: "index", object: subject, index: { kind: "binary", op: "-",
              left: lenSubj, right: { kind: "int", value: elems.length - i } } }
          : { kind: "index", object: subject, index: { kind: "int", value: i } };
        const rewrite = <X,>(node: X, tmpName: string, real: Expr): X => {
          if (Array.isArray(node)) return node.map((n) => rewrite(n, tmpName, real)) as X;
          if (node && typeof node === "object") {
            const o = node as Record<string, unknown>;
            if (o.kind === "name" && o.name === tmpName) return real as X;
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(o)) out[k] = rewrite(v, tmpName, real);
            return out as X;
          }
          return node;
        };
        let subIdx = 0;
        elems.forEach((el, i) => {
          if (el.star) {
            if (el.star === "_") return;
            const tail = elems.length - i - 1;
            bind(el.star, { kind: "call", callee: { kind: "name", name: "slice" },
              args: [subject, { kind: "int", value: i },
                tail ? { kind: "binary", op: "-", left: lenSubj,
                  right: { kind: "int", value: tail } } : { kind: "null" }] });
          } else {
            const sub = subs[subIdx++]!;
            const tmpName = (sub.at(0, 0) as { name: string }).name;
            merge({ conds: rewrite(sub.conds, tmpName, indexAt(i)),
              binds: rewrite(sub.binds, tmpName, indexAt(i)),
              captures: sub.captures });
          }
        });
        return;
      }
      if (pt.value === "{") {
        this.next();
        conds.push({ kind: "call", callee: { kind: "name", name: "__isMap" },
          args: [subject] });
        const keys: Expr[] = [];
        let rest: string | undefined;
        while (!this.is("}") && !this.eof()) {
          if (this.match("**")) {
            if (this.is("_")) this.next();
            else rest = this.ident();
          } else {
            let keyExpr: Expr;
            const keyLit = literal();
            if (keyLit) keyExpr = keyLit;
            else if (["True", "False", "None"].includes(this.peek().value)) {
              const v = this.next().value;
              keyExpr = v === "None" ? { kind: "null" }
                : { kind: "bool", value: v === "True" };
            }
            else if (this.peek().kind === "ident" && this.peek(1).value === ".") {
              let dotted: Expr = { kind: "name", name: this.ident() };
              while (this.match(".")) dotted = { kind: "member", object: dotted, name: this.ident() };
              keyExpr = dotted;
            } else
              throw new Error(`python: match mapping key "${this.peek().value}" not in IR subset (T2)`);
            this.expect(":");
            keys.push(keyExpr);
            conds.push({ kind: "call", callee: { kind: "name", name: "__hasKey" },
              args: [subject, keyExpr] });
            merge(this.parsePyPattern(
              { kind: "index", object: subject, index: keyExpr }));
          }
          if (!this.match(",")) break;
          if (this.is("}")) break;
        }
        this.expect("}");
        if (rest) bind(rest, { kind: "call",
          callee: { kind: "name", name: "__rest" },
          args: [subject, ...keys] });
        return;
      }
      if (pt.kind === "ident") {
        // class pattern: Name(...) / mod.Name(...) — keyword subpatterns
        // only; positional needs __match_args__, unknown statically (T2)
        let cls: Expr = { kind: "name", name: this.ident() };
        while (this.is(".") && this.peek(1).kind === "ident") {
          this.next();
          cls = { kind: "member", object: cls, name: this.ident() };
        }
        if (this.match("(")) {
          conds.push({ kind: "call", callee: { kind: "name", name: "isinstance" },
            args: [subject, cls] });
          while (!this.is(")") && !this.eof()) {
            if (!(this.peek().kind === "ident" && this.peek(1).value === "="))
              throw new Error("python: match class positional subpattern not in IR subset (T2: needs __match_args__)");
            const attr = this.ident();
            this.expect("=");
            merge(this.parsePyPattern(
              { kind: "member", object: subject, name: attr }));
            if (!this.match(",")) break;
            if (this.is(")")) break;
          }
          this.expect(")");
          return;
        }
        if (cls.kind === "member") {
          conds.push({ kind: "binary", op: "==", left: subject, right: cls });
          return;
        }
        bind((cls as { name: string }).name, subject); // capture
        return;
      }
      throw new Error(`python: match pattern "${pt.value}" not in IR subset (T2)`);
    };
    one();
    if (top) return { conds, binds, captures }; // arm loop owns | / as
    if (this.match("as")) bind(this.ident(), subject);
    if (this.is("|")) {
      // nested or-pattern: only capture-free alternatives can merge
      const altConds: Expr[][] = [[...conds]];
      const firstCaptures = new Set(captures);
      while (this.match("|")) {
        const sub = this.parsePyPattern(subject);
        if (sub.captures.size || firstCaptures.size)
          throw new Error("python: match nested or-pattern with captures not in IR subset (T2)");
        altConds.push(sub.conds);
      }
      conds.length = 0;
      if (altConds.every((c) => c.length))
        conds.push(altConds
          .map((c) => c.reduce((a, b): Expr => ({ kind: "binary", op: "&&", left: a, right: b })))
          .reduce((a, b): Expr => ({ kind: "binary", op: "||", left: a, right: b })));
      // an alternative with no conds matches everything: no cond at all
    }
    return { conds, binds, captures };
  }

  /** match subject: case pat [if guard]: suite ... -> if/else chain.
   *  Guard failure falls through to the next arm (exact). Top-level
   *  or-patterns split into one arm per alternative (same body/guard),
   *  so captures bind per alternative; alternatives must bind the
   *  same names (Python rule), else T2. Subject evaluated once. */
  private parsePyMatch(): Stmt[] {
    this.expect("match");
    const subject = this.parseExpr();
    this.expect(":");
    if (this.peek().kind !== "newline")
      throw new Error("python: match suite not in IR subset (T2)");
    this.next();
    if (this.peek().kind !== "indent")
      throw new Error("python: match suite not in IR subset (T2)");
    this.next();
    const tmp = `__match${this.tempSeq++}`;
    const tmpExpr: Expr = { kind: "name", name: tmp };
    type Arm = { cond: Expr | null; binds: Stmt[]; guard?: Expr; body: Stmt[] };
    const arms: Arm[] = [];
    while (this.peek().kind !== "dedent" && !this.eof()) {
      this.skipNewlines();
      if (this.peek().kind === "dedent" || this.eof()) break;
      this.expect("case");
      const alts = [this.parsePyPattern(tmpExpr, true)];
      while (this.match("|")) alts.push(this.parsePyPattern(tmpExpr, true));
      const capSets = alts.map((a) => [...a.captures].sort().join(","));
      if (capSets.some((c) => c !== capSets[0]))
        throw new Error("python: match or-pattern alternatives bind different names not in IR subset (T2)");
      if (this.match("as")) {
        const whole = this.ident();
        for (const alt of alts) {
          if (alt.captures.has(whole))
            throw new Error(`python: match duplicate capture "${whole}" not in IR subset (T2)`);
          alt.captures.add(whole);
          alt.binds.push({ kind: "let", name: whole, mutable: true, init: tmpExpr });
        }
      }
      const guard = this.match("if") ? this.parseExpr() : undefined;
      const body = this.parsePySuite();
      this.skipNewlines();
      if (alts.length > 1 && alts.every((a) => !a.binds.length)) {
        // capture-free alternatives merge into one OR arm (no body dup)
        const altConds = alts.map((a) => a.conds.length
          ? a.conds.reduce((x, y): Expr => ({ kind: "binary", op: "&&", left: x, right: y }))
          : null);
        arms.push({
          cond: altConds.every((c) => c !== null)
            ? altConds.reduce((x, y): Expr => ({ kind: "binary", op: "||", left: x!, right: y! }))
            : null,
          binds: [], guard, body });
      } else for (const alt of alts)
        arms.push({
          cond: alt.conds.length
            ? alt.conds.reduce((a, b): Expr => ({ kind: "binary", op: "&&", left: a, right: b }))
            : null,
          binds: alt.binds, guard, body });
    }
    this.next(); // dedent
    this.skipNewlines();
    let chain: Stmt[] | undefined;
    for (let i = arms.length - 1; i >= 0; i--) {
      const arm = arms[i]!;
      const inner: Stmt[] = arm.guard
        ? [{ kind: "if", cond: arm.guard, then: arm.body, else: chain }]
        : arm.body;
      const then = [...arm.binds, ...inner];
      chain = arm.cond
        ? [{ kind: "if", cond: arm.cond, then, else: chain }]
        : then;
    }
    return [{ kind: "let", name: tmp, mutable: false, init: subject },
      ...(chain ?? [])];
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
      // Decorators: nested def/class desugar exactly to
      // name = deco(name) (bottom-up, @deco(args) and @mod.deco kept).
      // Class members with IR meaning (staticmethod/classmethod/
      // property/cached_property/abstractmethod/x.setter|getter|deleter,
      // combinable) become marker-key prefixes; a generic member
      // decorator has no marker desugar and stays a named T2.
      const decos: Expr[] = [];
      const decNames: string[] = [];
      while (this.match("@")) {
        let d: Expr = { kind: "name", name: this.ident() };
        let dname = (d as { name: string }).name;
        while (this.match(".")) {
          const part = this.ident();
          d = { kind: "member", object: d, name: part };
          dname += `.${part}`;
        }
        if (this.is("(")) { d = this.parsePostfix(d); dname += "(...)"; }
        decos.push(d); decNames.push(dname);
        this.skipNewlines();
      }
      const isDef = this.is("def") || (this.is("async") && this.peek(1).value === "def");
      const known = (d: string) =>
        ["staticmethod", "classmethod", "property", "cached_property",
         "abstractmethod", "abc.abstractmethod"].includes(d) ||
        /^[A-Za-z_]\w*\.(setter|getter|deleter)$/.test(d);
      if (this.inPyClass && isDef && decNames.every(known)) {
        const isAsync = this.match("async");
        const dropSelf = !decNames.includes("staticmethod");
        const lam = this.parsePyDef(isAsync, dropSelf) as Extract<Expr, { kind: "lambda" }>;
        this.skipNewlines();
        let prefix = "";
        if (decNames.includes("staticmethod")) prefix += "static:";
        if (decNames.includes("classmethod")) prefix += "class:";
        if (decNames.some((d) => d.endsWith("abstractmethod"))) prefix += "abstract:";
        if (decNames.includes("property") || decNames.some((d) => d.endsWith(".getter")))
          prefix += "get:";
        else if (decNames.some((d) => d.endsWith(".setter"))) prefix += "set:";
        else if (decNames.some((d) => d.endsWith(".deleter"))) prefix += "del:";
        else if (decNames.includes("cached_property")) prefix += "cached:";
        const accessor = prefix.includes("get:") || prefix.includes("cached:")
          ? "get" as const : prefix.includes("set:") ? "set" as const : undefined;
        return [{ kind: "expr", expr: { ...lam, accessor,
          name: `${prefix}${lam.generator ? "gen:" : ""}${lam.name}` } }];
      }
      if (!this.inPyClass && (isDef || this.is("class"))) {
        const decl = this.parsePyStmt();
        const head = decl[0];
        const name = head?.kind === "expr" && head.expr.kind === "lambda" && head.expr.name
          ? head.expr.name
          : head?.kind === "expr" && head.expr.kind === "call" &&
            head.expr.args[0]?.kind === "string" ? head.expr.args[0].value : "";
        if (!name)
          throw new Error(`python: decorator @${decNames.join(", @")} not in IR subset (T2)`);
        return [...decl, ...decos.reverse().map((d): Stmt => ({ kind: "assign",
          target: { kind: "name", name }, op: "=",
          value: { kind: "call", callee: d, args: [{ kind: "name", name }] } }))];
      }
      throw new Error(`python: decorator @${decNames.join(", @")} not in IR subset (T2)`);
    }
    if (t.value === "return") {
      this.next();
      if (["newline", "dedent", ";"].includes(this.peek().kind === "newline" ? "newline" : this.peek().value)) {
        this.skipNewlines(); return [{ kind: "return" }];
      }
      const item = (): Expr => this.match("*")
        ? { kind: "call", callee: { kind: "name", name: "__spread" },
            args: [this.parseExpr()] }
        : this.parseExpr();
      const first = item();
      if (this.match(",")) {
        const items = [first];
        while (this.peek().kind !== "newline" && this.peek().kind !== "dedent" && !this.eof()) {
          if (this.is(";")) break;
          items.push(item());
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
      // member/index target: for self.x in xs: / for d[k] in xs:
      // (manual chain: parseExpr would eat `in` as a comparison)
      if (this.peek().kind === "ident" && [".", "["].includes(this.peek(1).value)) {
        let target: Expr = { kind: "name", name: this.ident() };
        for (;;) {
          if (this.match(".")) target = { kind: "member", object: target, name: this.ident() };
          else if (this.match("[")) {
            const index = this.parseExpr(); this.expect("]");
            target = { kind: "index", object: target, index };
          } else break;
        }
        this.expect("in");
        const iter = this.parseExpr();
        const tmp = `__u${this.tempSeq++}`;
        const body = this.parsePySuite();
        this.skipNewlines();
        return this.pyLoopElse({ kind: "forEach", name: tmp, iter,
          async: isAsync || undefined,
          body: [{ kind: "assign", target, op: "=",
            value: { kind: "name", name: tmp } }, ...body] });
      }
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
        pre = unpackBinds(names, tmp);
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
      // Parenthesised items (PEP 617): with (a() as x, b() as y):
      // distinguished from with (expr) as x by a top-level `as`/`,`
      // inside the parens.
      let parenItems = false;
      if (this.is("(")) {
        let depth = 0;
        for (let j = this.pos; j < this.toks.length; j++) {
          const v = this.toks[j]!.value;
          if (["(", "[", "{"].includes(v)) depth++;
          else if ([")", "]", "}"].includes(v)) { depth--; if (depth === 0) break; }
          else if (depth === 1 && (v === "as" || v === ",")) { parenItems = true; break; }
        }
        if (parenItems) this.next();
      }
      for (;;) {
        const e = this.parseExpr();
        // Every item binds a name (temp when no `as`) so it is closed;
        // previously a no-as item leaked and try had no finally.
        let bindName: string | undefined;
        const extraBinds: Stmt[] = [];
        if (this.match("as")) {
          if (this.is("(") || this.is("[")) {
            // tuple target: with ctx() as (a, *b):
            this.next();
            const names: string[] = [];
            while (!this.is(")") && !this.is("]") && !this.eof()) {
              if (this.match("*")) names.push("*" + this.ident());
              else names.push(this.ident());
              if (!this.match(",")) break;
            }
            this.expect(this.is(")") ? ")" : "]");
            bindName = `__ctx${this.tempSeq++}`;
            extraBinds.push(...unpackBinds(names, bindName));
          } else if (this.peek().kind === "ident" &&
              [".", "["].includes(this.peek(1).value)) {
            // member/index target: with ctx() as self.x:
            const target = this.parseExpr();
            bindName = `__ctx${this.tempSeq++}`;
            extraBinds.push({ kind: "assign", target, op: "=",
              value: { kind: "name", name: bindName } });
          } else bindName = this.ident();
        } else bindName = `__ctx${this.tempSeq++}`;
        lets.push({ kind: "let", name: bindName, mutable: true,
          init: isAsync ? { kind: "await", expr: e } : e }, ...extraBinds);
        const close: Expr = { kind: "call",
          callee: { kind: "member", object: { kind: "name", name: bindName }, name: "close" }, args: [] };
        closers.unshift({ kind: "expr", expr: isAsync ? { kind: "await", expr: close } : close });
        if (!this.match(",")) break;
        if (parenItems && this.is(")")) break;
      }
      if (parenItems) this.expect(")");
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
        let cname: string | undefined;
        // except Type / except mod.Type / except (A, mod.B) as e:
        // parsed as type paths directly — via parseExpr a tuple drew a
        // spurious python/tuple T1 and a dotted type truncated to its
        // last segment; a non-path type expression silently became a
        // catch-all, now it is an honest T2.
        const types: string[] = [];
        if (!this.is(":")) {
          const path = (): string => {
            let ty = this.ident();
            while (this.match(".")) ty += `.${this.ident()}`;
            return ty;
          };
          if (this.match("(")) {
            if (!this.is(")")) for (;;) {
              types.push(path());
              if (!this.match(",")) break;
              if (this.is(")")) break;
            }
            this.expect(")");
          } else types.push(path());
          if (this.match("as")) cname = this.ident();
        }
        this.handlerDepth++;
        let cbody: Stmt[];
        try { cbody = this.parsePySuite(); } finally { this.handlerDepth--; }
        // bare raise -> re-raise the bound exception (synthesize a
        // binding for except:/except Type: when the body re-raises)
        const probe = rewriteRethrow(cbody, cname ?? "__excProbe");
        if (probe.found) {
          cname ??= `__exc${this.tempSeq++}`;
          cbody = rewriteRethrow(cbody, cname).stmts;
        }
        if (types.length) for (const ty of types)
          catches.push({ name: cname, type: ty, body: cbody });
        else catches.push({ name: cname, body: cbody });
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
      if (!v && !this.handlerDepth)
        this.onLoss?.("T1", "python/reraise",
          "bare raise outside an except handler; emitted as a fresh Error");
      // raise ValueError("x") / raise mod.ValueError("x") is a
      // constructor call in brace targets; raise ValueError (bare
      // class) instantiates it — throwing the class itself was wrong
      const calleeName = v?.kind === "call" ? dottedName(v.callee) : undefined;
      if (v?.kind === "call" && calleeName &&
          /^[A-Z]/.test(calleeName.split(".").pop()!))
        v = { kind: "new", callee: v.callee, args: v.args };
      else if (v && (v.kind === "name" || v.kind === "member")) {
        const dn = dottedName(v);
        if (dn && /^[A-Z]/.test(dn.split(".").pop()!))
          v = { kind: "new", callee: v, args: [] };
      }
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
    if (t.value === "import" || t.value === "from")
      throw new Error(`python: ${t.value} in nested body not in IR subset (T2)`);
    if (t.value === "...") { // Ellipsis statement (stub bodies)
      this.next(); this.skipNewlines(); return [];
    }
    if (t.value === "del") {
      this.next();
      const out: Stmt[] = [];
      for (;;) {
        const target = this.parseExpr();
        out.push({ kind: "expr", expr: { kind: "call",
          callee: { kind: "name", name: "__del" }, args: [target] } });
        if (!this.match(",")) break;
      }
      this.skipNewlines();
      return out;
    }
    if (t.value === "match") return this.parsePyMatch();
    // tuple unpack: a, *b, c = ... / (a, b) = ... / *a, b = ...
    if ((t.kind === "ident" && this.peek(1).value === ",") ||
        (t.value === "*" && this.peek(1).kind === "ident") ||
        (t.value === "(" && this.peek(1).kind === "ident")) {
      const save = this.pos;
      const names: string[] = [];
      let ok = true;
      const paren = this.match("(");
      for (;;) {
        if (this.match("*")) names.push("*" + this.ident());
        else if (this.peek().kind === "ident") names.push(this.ident());
        else { ok = false; break; }
        if (!this.match(",")) break;
        if (this.is("=") || this.is(")")) break;
      }
      if (paren && !this.match(")")) ok = false;
      if (ok && names.length > 1 && this.match("=")) {
        const item = (): Expr => this.match("*")
          ? { kind: "call", callee: { kind: "name", name: "__spread" },
              args: [this.parseExpr()] }
          : this.parseExpr();
        let value = item();
        if (this.match(",")) {
          const items = [value];
          while (this.peek().kind !== "newline" && this.peek().kind !== "dedent" && !this.eof()) {
            if (this.is(";")) break;
            items.push(item());
            if (!this.match(",")) break;
          }
          value = { kind: "array", items };
        }
        this.skipNewlines();
        const tmp = `__u${this.tempSeq++}`;
        return [{ kind: "let", name: tmp, mutable: true, init: value },
          ...unpackBinds(names, tmp)];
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
    if (this.is(":") && (e.kind === "member" || e.kind === "index")) {
      // annotated member/index assign: self.x: int = 1
      this.next(); this.parseGenericType();
      const init = this.match("=") ? this.parseExpr() : undefined;
      this.skipNewlines();
      return init ? [{ kind: "assign", target: e, op: "=", value: init }] : [];
    }
    const AUG = ["=", "+=", "-=", "*=", "/=", "//=", "%=", "**=", "&=", "|=", "^=", "<<=", ">>=", "@="];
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
      // a = b = g() evaluates g() once; rendering the shared value node
      // per target would call it per target.
      const pre: Stmt[] = [];
      if (chain.length > 1 &&
          !["int", "float", "string", "bool", "null", "name"].includes(value.kind)) {
        const tmp = `__u${this.tempSeq++}`;
        pre.push({ kind: "let", name: tmp, mutable: true, init: value });
        value = { kind: "name", name: tmp };
      }
      return [...pre, ...chain.map((target) =>
        op === "=" && target.kind === "name"
          ? { kind: "let", name: target.name, mutable: true, init: value } as Stmt
          : { kind: "assign", target, op, value } as Stmt)];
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

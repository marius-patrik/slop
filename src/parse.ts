// Shared lexer + expression parser. Language files supply statement/decl grammar.
import type { Expr, Span } from "./ir";

export type Tok = {
  kind: "num" | "str" | "interp" | "ident" | "punct" | "comment" | "newline" | "indent" | "dedent" | "eof";
  value: string;
  parts?: (string | string)[]; // interp: alternating literal / source-expr
  span: Span;
};

const PUNCTS = ["===", "!==", "...", "**=", "//=", "->", "=>", "==", "!=", "<=", ">=", "&&", "||",
  "+=", "-=", "*=", "/=", "%=", "++", "--", "**", "//", "::", "..=", "..", "?.", "??", ":=",
  "<<", ">>", "(", ")", "{", "}", "[", "]", ";", ",", ":", ".", "?", "+", "-", "*", "/", "%",
  "<", ">", "=", "!", "&", "|", "^", "~", "@", "#", "$"];

export function lex(src: string, opts: { python?: boolean } = {}): Tok[] {
  const toks: Tok[] = [];
  let i = 0, line = 1;
  const push = (kind: Tok["kind"], value: string, start: number, parts?: string[]) =>
    toks.push({ kind, value, parts, span: { start, end: i, line } });
  const indents = [0];
  let lineStart = true;

  while (i < src.length) {
    const c = src[i]!;
    if (c === "\n") {
      line++; i++;
      if (opts.python) { push("newline", "\n", i - 1); lineStart = true; }
      continue;
    }
    if (opts.python && lineStart) {
      let j = i, col = 0;
      while (src[j] === " " || src[j] === "\t") { col += src[j] === "\t" ? 4 : 1; j++; }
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
    const fstr = opts.python && (c === "f" || c === "F") && (src[i + 1] === '"' || src[i + 1] === "'");
    if (c === '"' || c === "'" || c === "`" || fstr) {
      const q = fstr ? src[i + 1]! : c;
      i += fstr ? 2 : 1;
      let val = ""; const parts: string[] = []; let cur = "";
      const interp = q === "`" || fstr;
      while (i < src.length && src[i] !== q) {
        if (src[i] === "\\") { const n = src[i + 1]; val += n === "n" ? "\n" : n === "t" ? "\t" : n; cur += val.slice(-1); i += 2; continue; }
        if (interp && ((q === "`" && src[i] === "$" && src[i + 1] === "{") || (fstr && src[i] === "{"))) {
          parts.push(cur); cur = "";
          i += q === "`" ? 2 : 1;
          let depth = 1, expr = "";
          while (i < src.length && depth > 0) {
            if (src[i] === "{") depth++;
            if (src[i] === "}") { depth--; if (depth === 0) { i++; break; } }
            expr += src[i]; i++;
          }
          parts.push(expr); continue;
        }
        if (src[i] === "\n") line++;
        val += src[i]; cur += src[i]; i++;
      }
      i++; // closing quote
      if (interp && parts.length) { parts.push(cur); push("interp", val, start, parts); }
      else push("str", val, start);
      continue;
    }
    if (/[0-9]/.test(c)) {
      let num = "";
      if (c === "0" && (src[i + 1] === "x" || src[i + 1] === "X")) {
        num += src[i++] + src[i++];
        while (i < src.length && /[0-9a-fA-F_]/.test(src[i]!)) num += src[i++];
      } else {
        while (i < src.length && /[0-9_]/.test(src[i]!)) num += src[i++];
        // fraction only if single dot followed by digit (1..3 is a range)
        if (src[i] === "." && /[0-9]/.test(src[i + 1] ?? "")) {
          num += src[i++];
          while (i < src.length && /[0-9_]/.test(src[i]!)) num += src[i++];
        }
        if (src[i] === "e" || src[i] === "E") {
          num += src[i++];
          if (src[i] === "+" || src[i] === "-") num += src[i++];
          while (i < src.length && /[0-9]/.test(src[i]!)) num += src[i++];
        }
      }
      // rust/go suffixes
      while (i < src.length && /[a-zA-Z]/.test(src[i]!)) i++;
      push("num", num.replace(/_/g, ""), start); continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let id = "";
      while (i < src.length && /[A-Za-z0-9_$]/.test(src[i]!)) id += src[i++];
      push("ident", id, start); continue;
    }
    const p = PUNCTS.find((x) => src.startsWith(x, i));
    if (p) { i += p.length; push("punct", p, start); continue; }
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
    if (!this.match(v)) throw new Error(`${this.lang}: expected "${v}" got "${this.peek().value}" line ${this.peek().span.line}`);
  }
  ident(): string {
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

  parseExpr(): Expr { return this.parseOr(); }
  private bin(next: () => Expr, ops: string[]): Expr {
    let l = next();
    for (;;) {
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
  parseAnd() { return this.bin(() => this.parseEq(), ["&&"]); }
  parseEq() { return this.bin(() => this.parseCmp(), ["==", "!="]); }
  parseCmp() {
    // `in` is membership only in TS/Python; OCaml/F#/etc use it as syntax.
    const ops = ["typescript", "python"].includes(this.lang)
      ? ["<", "<=", ">", ">=", "in"] : ["<", "<=", ">", ">="];
    return this.bin(() => this.parseAdd(), ops);
  }
  parseAdd() { return this.bin(() => this.parseMul(), ["+", "-"]); }
  parseMul() { return this.bin(() => this.parsePow(), ["*", "/", "%", "//"]); }
  parsePow(): Expr {
    const l = this.parseUnary();
    if (this.is("**")) { this.next(); return { kind: "binary", op: "**", left: l, right: this.parsePow() }; }
    return l;
  }
  parseUnary(): Expr {
    const t = this.peek();
    const op = this.opMap[t.value] ?? t.value;
    if (["!", "-", "+", "~"].includes(op) && (t.kind === "punct" || t.value in this.opMap)) {
      this.next(); return { kind: "unary", op, expr: this.parseUnary() };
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
    if (t.value === "not") { this.next(); return { kind: "unary", op: "!", expr: this.parseUnary() }; }
    return this.parsePostfix();
  }
  parsePostfix(start?: Expr): Expr {
    let e = start ?? this.parsePrimary();
    for (;;) {
      if (this.is("(") && this.postfixSameLine &&
          this.peek().span.line !== this.toks[Math.max(0, this.pos - 1)]!.span.line) return e;
      if (this.match("(")) {
        const args: Expr[] = [];
        if (!this.is(")")) { do { args.push(this.parseExpr()); } while (this.match(",")); }
        this.expect(")");
        e = { kind: "call", callee: e, args };
      } else if (this.match(".") || this.match("?.")) {
        e = { kind: "member", object: e, name: this.ident() };
      } else if (this.match("[")) {
        const idx = this.parseExpr(); this.expect("]");
        e = { kind: "index", object: e, index: idx };
      } else if (this.is("++") || this.is("--")) {
        const op = this.next().value;
        e = { kind: "binary", op: op === "++" ? "+=" : "-=", left: e, right: { kind: "int", value: 1 } };
      } else return e;
    }
  }
  parsePrimary(): Expr {
    const hooked = this.primaryHook?.(this);
    if (hooked) return hooked;
    const t = this.next();
    if (t.kind === "num") {
      const isFloat = /[.eE]/.test(t.value) && !/^0[xX]/.test(t.value);
      return isFloat ? { kind: "float", value: parseFloat(t.value) } : { kind: "int", value: parseInt(t.value) };
    }
    if (t.kind === "str") return { kind: "string", value: t.value };
    if (t.kind === "interp") {
      const parts: (string | Expr)[] = (t.parts ?? []).map((p, idx) =>
        idx % 2 === 0 ? p : new Parser(lex(p, { python: this.lang === "python" }), this.lang).withHooks(this).parseExpr());
      return { kind: "interp", parts };
    }
    if (t.value === "(") { const e = this.parseExpr(); this.expect(")"); return e; }
    if (t.value === "[") {
      const items: Expr[] = [];
      if (!this.is("]")) { do { items.push(this.parseExpr()); } while (this.match(",")); }
      this.expect("]");
      return { kind: "array", items };
    }
    if (t.value === "{") {
      const entries: { key: Expr; value: Expr }[] = [];
      if (!this.is("}")) {
        do {
          const kt = this.peek();
          const key: Expr = kt.kind === "ident" && this.peek(1).value === ":"
            ? { kind: "string", value: this.next().value } : this.parseExpr();
          this.expect(":");
          entries.push({ key, value: this.parseExpr() });
        } while (this.match(","));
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
    return this;
  }
}

// Template / component presets: Jinja, Twig, Nunjucks, Liquid, Mustache,
// Handlebars, EJS, ERB, Blade, Smarty, Velocity, FreeMarker, Razor,
// Thymeleaf, XSLT, Pug, Haml, Slim, Astro, Svelte, Vue SFC.
// All lift to one Decl{kind:"template"} over the shared Template IR
// (src/template-ir.ts): literal text verbatim, interpolations/control as
// nodes, embedded expressions as code-IR Expr. Emit is the inverse, so
// any template -> any template is lift+emit through the tree.
//
// Named subsets (anything else is raw/T2, never silently approximated):
//   output (escaped/raw distinguished), if/elif/else, for (+empty branch,
//   key/value, loop metadata), mustache/handlebars sections, set/assign/
//   capture, include/partial, extends/block/yield where the format has
//   inheritance, macro/mixin/function where it has one, comments, raw
//   blocks. Script/style/frontmatter/code blocks are raw nodes: verbatim
//   same-format, T2 cross-format. Filters: a known alias table crosses
//   (upper/upcase/upper_case...); unknown filters refuse cross-format.
// Code -> template (megacook5): code decls embed per engine, never silent.
//   Host-code engines (EJS/ERB/Blade/Razor/Pug/Haml/Slim/Astro/Svelte/Vue)
//   get real host functions/classes/try in their code block/frontmatter/
//   script; FreeMarker/XSLT get value-returning <#function>/xsl:function;
//   Jinja/Twig/Nunjucks/Smarty/Velocity/Thymeleaf get render-returning
//   macros/fragments (return = rendered text; arithmetic on a macro
//   result refuses T2 fn-value); Liquid/Mustache/Handlebars have no
//   definable form: comment-preserved + T2. Top-level code (_main)
//   inlines as the render body (print = output); Astro/Svelte/Vue run it
//   in script accumulating __slop_out. Anything outside the definable
//   subset (while/try/throw/break/class/assign-target/... per engine)
//   is a named T2, with the construct comment-preserved where dropped.
//   Expression dialects are parsed per host (python/php/js/ruby/java/
//   csharp/OGNL/XPath...) into canonical ops; constructs a target cannot
//   express (arithmetic in Mustache, helpers in Mustache, assignment in
//   Handlebars, inheritance in Liquid...) refuse T2 with the construct
//   named. Assumed autoescape defaults: on for jinja/twig/nunjucks/
//   mustache/handlebars/ejs/erb/blade/razor/thymeleaf/pug/haml/slim/
//   astro/svelte/vue, off for liquid/smarty/velocity/freemarker (all are
//   config-dependent in reality; the output node's `escaped` flag is
//   explicit and emitters use the target's raw/escaped form to keep it).
import type {ViewDecl as Decl, ViewExpr as Expr, ViewMethod as Method, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt} from "../ir";
import { Losses } from "../loss";
import { definePreset, type Semantics } from "../preset";
import {
  isTemplateMarker, normalizeNodes, templateDecls,
  type TplFilter, type TplNode,
} from "../template-ir";
import { isDocMarker } from "../doc-ir";
import { docBlocksToHtmlFragment } from "./markup";

// ------------------------------------------------------------------ config
const SEM = {
  python: { intOverflow: "bigint", division: "float", truthiness: "python",
    null: "none", string: "utf8", async: "none", memory: "gc" },
  js: { intOverflow: "float53", division: "float", truthiness: "c-like",
    null: "null", string: "utf16", async: "none", memory: "gc" },
  php: { intOverflow: "float53", division: "float", truthiness: "c-like",
    null: "null", string: "bytes", async: "none", memory: "rc" },
  ruby: { intOverflow: "bigint", division: "floor", truthiness: "strict-bool",
    null: "nil", string: "utf8", async: "none", memory: "gc" },
  java: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "null", string: "utf16", async: "none", memory: "gc" },
  csharp: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "null", string: "utf16", async: "none", memory: "gc" },
  logicless: { intOverflow: "float53", division: "float", truthiness: "c-like",
    null: "null", string: "utf8", async: "none", memory: "gc" },
} satisfies Record<string, Semantics>;

type LangId = "jinja" | "twig" | "nunjucks" | "liquid" | "mustache" |
  "handlebars" | "ejs" | "erb" | "blade" | "smarty" | "velocity" |
  "freemarker" | "razor" | "thymeleaf" | "xslt" | "pug" | "haml" | "slim" |
  "astro" | "svelte" | "vue";

type Cfg = {
  id: LangId; name: string; extensions: string[]; semantics: Semantics;
  /** output HTML-escapes by default in the assumed configuration */
  escaped: boolean;
  /** expression dialect for parse/emit */
  dialect: string;
};

const CFGS: Cfg[] = [
  { id: "jinja", name: "Jinja", extensions: ["jinja", "jinja2", "j2"], semantics: SEM.python, escaped: true, dialect: "jinja" },
  { id: "twig", name: "Twig", extensions: ["twig"], semantics: SEM.php, escaped: true, dialect: "twig" },
  { id: "nunjucks", name: "Nunjucks", extensions: ["njk"], semantics: SEM.js, escaped: true, dialect: "nunjucks" },
  { id: "liquid", name: "Liquid", extensions: ["liquid"], semantics: SEM.ruby, escaped: false, dialect: "liquid" },
  { id: "mustache", name: "Mustache", extensions: ["mustache"], semantics: SEM.logicless, escaped: true, dialect: "mustache" },
  { id: "handlebars", name: "Handlebars", extensions: ["hbs", "handlebars"], semantics: SEM.js, escaped: true, dialect: "handlebars" },
  { id: "ejs", name: "EJS", extensions: ["ejs"], semantics: SEM.js, escaped: true, dialect: "js" },
  { id: "erb", name: "ERB", extensions: ["erb"], semantics: SEM.ruby, escaped: true, dialect: "ruby" },
  { id: "blade", name: "Blade", extensions: [], semantics: SEM.php, escaped: true, dialect: "php" },
  { id: "smarty", name: "Smarty", extensions: ["tpl"], semantics: SEM.php, escaped: false, dialect: "smarty" },
  { id: "velocity", name: "Velocity", extensions: ["vm", "vtl"], semantics: SEM.java, escaped: false, dialect: "velocity" },
  { id: "freemarker", name: "FreeMarker", extensions: ["ftl"], semantics: SEM.java, escaped: false, dialect: "freemarker" },
  { id: "razor", name: "Razor", extensions: ["cshtml", "razor"], semantics: SEM.csharp, escaped: true, dialect: "csharp" },
  { id: "thymeleaf", name: "Thymeleaf", extensions: [], semantics: SEM.java, escaped: true, dialect: "thymeleaf" },
  { id: "xslt", name: "XSLT", extensions: ["xsl", "xslt"], semantics: SEM.java, escaped: true, dialect: "xpath" },
  { id: "pug", name: "Pug", extensions: ["pug", "jade"], semantics: SEM.js, escaped: true, dialect: "js" },
  { id: "haml", name: "Haml", extensions: ["haml"], semantics: SEM.ruby, escaped: true, dialect: "ruby" },
  { id: "slim", name: "Slim", extensions: ["slim"], semantics: SEM.ruby, escaped: true, dialect: "ruby" },
  { id: "astro", name: "Astro", extensions: ["astro"], semantics: SEM.js, escaped: true, dialect: "js" },
  { id: "svelte", name: "Svelte", extensions: ["svelte"], semantics: SEM.js, escaped: true, dialect: "js" },
  { id: "vue", name: "Vue SFC", extensions: ["vue"], semantics: SEM.js, escaped: true, dialect: "js" },
];
const cfgOf = (id: LangId): Cfg => CFGS.find((c) => c.id === id)!;

// ------------------------------------------------------- expression tokens
type Tok = { kind: "num" | "str" | "interp" | "ident" | "punct"; value: string;
  parts?: string[] };

const PUNCTS = ["===", "!==", "...", "**=", "->", "=>", "==", "!=", "<=", ">=",
  "&&", "||", "+=", "-=", "*=", "/=", "%=", "++", "--", "**", "//", "::",
  "..", "?->", "?.", "&.", "??", ":=", "<<", ">>", "(", ")", "{", "}", "[", "]", ";", ",",
  ":", ".", "?", "+", "-", "*", "/", "%", "<", ">", "=", "!", "&", "|", "^",
  "~", "@", "#", "$", "\\"];

function lexExpr(src: string, interp: "#{" | "${" | "$" | null): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (c === '"' || c === "'" || c === "`") {
      const q = c; i++;
      let val = ""; const parts: string[] = []; let cur = "";
      const canInterp = q === "`" ? true : q === '"' && interp !== null;
      const open = q === "`" ? "${" : interp === "$" ? "${" : interp;
      while (i < src.length && src[i] !== q) {
        if (src[i] === "\\") {
          const n = src[i + 1] ?? "";
          const dec = n === "n" ? "\n" : n === "t" ? "\t" : n === "r" ? "\r" : n;
          val += dec; cur += dec; i += 2; continue;
        }
        if (canInterp && interp === "$" && q === '"' && src[i] === "$" &&
            /[A-Za-z_]/.test(src[i + 1] ?? "") && src[i + 1] !== "{") {
          parts.push(cur); cur = "";
          let name = "";
          i++;
          while (i < src.length && /[A-Za-z0-9_]/.test(src[i]!)) name += src[i++];
          // $var->prop / $var.prop inside string: keep simple name only
          parts.push(name); continue;
        }
        if (canInterp && open && src.startsWith(open, i)) {
          parts.push(cur); cur = ""; i += open.length;
          let depth = 1, expr = "";
          while (i < src.length && depth > 0) {
            if (src[i] === "{") depth++;
            if (src[i] === "}") { depth--; if (depth === 0) { i++; break; } }
            expr += src[i]; i++;
          }
          parts.push(expr); continue;
        }
        val += src[i]; cur += src[i]; i++;
      }
      if (i >= src.length) throw new Error(`unterminated string in expression: ${src}`);
      i++;
      if (parts.length) { parts.push(cur); toks.push({ kind: "interp", value: val, parts }); }
      else toks.push({ kind: "str", value: val });
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      let num = "";
      if (c === "0" && /[xX]/.test(src[i + 1] ?? "")) {
        num += src[i++] + src[i++];
        while (i < src.length && /[0-9a-fA-F_]/.test(src[i]!)) num += src[i++];
      } else {
        while (i < src.length && /[0-9_]/.test(src[i]!)) num += src[i++];
        if (src[i] === "." && /[0-9]/.test(src[i + 1] ?? "") && src[i + 2] !== ".") {
          num += src[i++];
          while (i < src.length && /[0-9_]/.test(src[i]!)) num += src[i++];
        }
        if (/[eE]/.test(src[i] ?? "") && /[0-9+-]/.test(src[i + 1] ?? "")) {
          num += src[i++];
          if (src[i] === "+" || src[i] === "-") num += src[i++];
          while (i < src.length && /[0-9]/.test(src[i]!)) num += src[i++];
        }
      }
      toks.push({ kind: "num", value: num.replace(/_/g, "") });
      continue;
    }
    if (/[A-Za-z_$]/.test(c) || c.charCodeAt(0) > 127) {
      let id = "";
      while (i < src.length && /[A-Za-z0-9_$]/.test(src[i]!)) id += src[i++];
      toks.push({ kind: "ident", value: id });
      continue;
    }
    const p = PUNCTS.find((x) => src.startsWith(x, i));
    if (p) { i += p.length; toks.push({ kind: "punct", value: p }); continue; }
    throw new Error(`unexpected character "${c}" in expression: ${src}`);
  }
  toks.push({ kind: "punct", value: "<eof>" });
  return toks;
}

// ------------------------------------------------------ expression parsing
type ExprOpts = {
  /** strip $ from $name roots (php/smarty/velocity/xpath) */
  dollar?: boolean;
  /** @name is a variable (ruby) */
  atVar?: boolean;
  /** filters in postfix position: pipe |, liquid | with : args,
   *  smarty | with : args, freemarker ?builtin */
  filters?: "pipe" | "colon" | "builtin" | null;
  /** php: -> member, :: static, . concat, => map, $vars */
  php?: boolean;
  /** python ternary `a if c else b`, and/or/not, True/False/None */
  python?: boolean;
  interp?: "#{" | "${" | "$" | null;
};

const WORD_OPS: Record<string, string> = {
  and: "&&", or: "||", eq: "==", ne: "!=", neq: "!=", gt: ">", lt: "<",
  gte: ">=", ge: ">=", lte: "<=", le: "<=", div: "/", mod: "%",
  contains: "contains", in: "in",
};
const KEYWORDS: Record<string, Expr> = {
  true: { kind: "bool", value: true }, True: { kind: "bool", value: true },
  TRUE: { kind: "bool", value: true },
  false: { kind: "bool", value: false }, False: { kind: "bool", value: false },
  FALSE: { kind: "bool", value: false },
  null: { kind: "null" }, None: { kind: "null" }, nil: { kind: "null" },
  NULL: { kind: "null" }, undefined: { kind: "null" },
};

class ExprParser {
  pos = 0;
  constructor(public toks: Tok[], public lang: string, public o: ExprOpts) {}
  peek(k = 0): Tok { return this.toks[Math.min(this.pos + k, this.toks.length - 1)]!; }
  next(): Tok { return this.toks[this.pos++]!; }
  eof(): boolean { return this.peek().value === "<eof>"; }
  is(v: string): boolean { return this.peek().value === v; }
  match(v: string): boolean { if (this.is(v)) { this.pos++; return true; } return false; }
  expect(v: string) {
    if (!this.match(v))
      throw new Error(`${this.lang}: expected "${v}" got "${this.peek().value}"`);
  }
  ident(): string {
    const t = this.next();
    if (t.kind !== "ident") throw new Error(`${this.lang}: expected name got "${t.value}"`);
    return t.value;
  }

  parseExpr(): Expr { return this.parseTernary(); }

  parseTernary(): Expr {
    const cond = this.parseOr();
    if (this.o.python && this.is("if")) {
      this.next();
      const c = this.parseOr();
      this.expect("else");
      const els = this.parseTernary();
      return { kind: "call", callee: { kind: "name", name: "$ternary" },
        args: [c, cond, els] };
    }
    if (this.is("?") && this.peek(1).value !== "." && this.peek(1).value !== "?") {
      this.next();
      if (this.match(":")) // elvis a ?: b
        return { kind: "call", callee: { kind: "name", name: "$elvis" },
          args: [cond, this.parseTernary()] };
      const then = this.parseExpr();
      this.expect(":");
      const els = this.parseTernary();
      return { kind: "call", callee: { kind: "name", name: "$ternary" },
        args: [cond, then, els] };
    }
    if (this.match("??"))
      return { kind: "binary", op: "??", left: cond, right: this.parseTernary() };
    return cond;
  }

  private bin(next: () => Expr, ops: string[]): Expr {
    let l = next();
    for (;;) {
      const raw = this.peek().value;
      const op = WORD_OPS[raw] ?? raw;
      if (!ops.includes(op)) return l;
      if (this.peek().kind === "ident" && !(raw in WORD_OPS)) return l;
      // `in` is only an operator mid-expression; for-headers strip it first
      this.next();
      if (op === "in" && this.is("not")) { /* not applicable */ }
      const r = next();
      l = { kind: "binary", op, left: l, right: r };
    }
  }
  parseOr(): Expr { return this.bin(() => this.parseAnd(), ["||"]); }
  parseAnd(): Expr { return this.bin(() => this.parseEq(), ["&&"]); }
  parseEq(): Expr {
    let l = this.parseCmp();
    for (;;) {
      if (this.is("is")) {
        this.next();
        const neg = this.match("not");
        let test = this.ident();
        if ((test === "starts" || test === "ends") && this.is("with")) {
          this.next(); test = `${test}-with`;
        }
        if (test === "same" && this.is("as")) { this.next(); test = "same-as"; }
        if (test === "sameas") test = "same-as";
        if (test === "divisible" && this.is("by")) {
          this.next(); test = "divisible-by";
        }
        if (test === "divisibleby") test = "divisible-by";
        // Smarty arithmetic tests: is div by N / is even [by N] / is odd
        if (this.lang === "smarty" &&
            (test === "div" || test === "even" || test === "odd")) {
          let by: Expr = { kind: "int", value: 2 };
          let hasBy = false;
          if (this.is("by")) { this.next(); by = this.parseCmp(); hasBy = true; }
          const quotient: Expr = hasBy && test !== "div"
            ? { kind: "binary", op: "/", left: l, right: by } : l;
          const mod: Expr = { kind: "binary", op: "%",
            left: quotient, right: { kind: "int", value: 2 } };
          const base: Expr = test === "div"
            ? { kind: "binary", op: "==",
                left: { kind: "binary", op: "%", left: l, right: by },
                right: { kind: "int", value: 0 } }
            : { kind: "binary", op: test === "even" ? "==" : "!=",
                left: mod, right: { kind: "int", value: 0 } };
          l = neg ? { kind: "unary", op: "!", expr: base } : base;
          continue;
        }
        const arg = this.startsExpr() ? this.parseCmp() : null;
        l = arg
          ? { kind: "binary", op: `${neg ? "is-not" : "is"}:${test}`, left: l, right: arg }
          : { kind: "binary", op: `${neg ? "is-not" : "is"}:${test}`,
              left: l, right: { kind: "bool", value: true } };
        continue;
      }
      if (this.is("not") && this.peek(1).value === "in") {
        this.next(); this.next();
        l = { kind: "unary", op: "!",
          expr: { kind: "binary", op: "in", left: l, right: this.parseCmp() } };
        continue;
      }
      // twig: matches / starts with / ends with / has some|every / b-and...
      if (this.is("matches") || this.is("starts") || this.is("ends") ||
          this.is("has")) {
        const w = this.next().value;
        if ((w === "starts" || w === "ends") && this.is("with")) {
          this.next();
          l = { kind: "binary", op: `${w}-with`, left: l,
            right: this.parseCmp() };
          continue;
        }
        if (w === "has" && (this.is("some") || this.is("every"))) {
          const which = this.next().value;
          l = { kind: "binary", op: `has-${which}`, left: l,
            right: this.parseCmp() };
          continue;
        }
        if (w === "matches") {
          l = { kind: "binary", op: "matches", left: l,
            right: this.parseCmp() };
          continue;
        }
        throw new Error(`${this.lang}: unexpected "${w}" in expression`);
      }
      if (this.is("b") && this.peek(1).value === "-" &&
          ["and", "or", "xor"].includes(this.peek(2).value)) {
        this.next(); this.next();
        const which = this.next().value;
        l = { kind: "binary",
          op: which === "and" ? "&" : which === "or" ? "|" : "^",
          left: l, right: this.parseCmp() };
        continue;
      }
      const raw = this.peek().value;
      const op = WORD_OPS[raw] ?? raw;
      if (!["==", "!=", "===", "!==", "in", "contains"].includes(op)) return l;
      if (this.peek().kind === "ident" && !(raw in WORD_OPS)) return l;
      this.next();
      l = { kind: "binary", op, left: l, right: this.parseCmp() };
    }
  }
  startsExpr(): boolean {
    const t = this.peek();
    return t.kind === "num" || t.kind === "str" || t.kind === "interp" ||
      (t.kind === "ident" && !(t.value in WORD_OPS) &&
        !["else", "elseif", "elif", "endif", "endfor"].includes(t.value)) ||
      ["(", "[", "{", "-", "!", "$", "@"].includes(t.value);
  }
  parseCmp(): Expr {
    return this.bin(() => this.parseRange(), ["<", "<=", ">", ">="]);
  }
  parseRange(): Expr {
    const l = this.parseAdd();
    if (this.match(".."))
      return { kind: "binary", op: "..", left: l, right: this.parseAdd() };
    return l;
  }
  parseAdd(): Expr {
    const ops = this.o.php ? ["+", "-", "~"] : ["+", "-", "~"];
    let l = this.parseMul();
    for (;;) {
      const raw = this.peek().value;
      // php "." is concat; member access was consumed in postfix, so a
      // "." reaching here with a space-sensitive parse is concat only
      // when php — but $a . $b vs $a.b: postfix already ate tight dots
      // only if followed by ident; see parsePostfix php handling.
      if (ops.includes(raw)) {
        this.next();
        l = { kind: "binary", op: raw, left: l, right: this.parseMul() };
        continue;
      }
      if (this.o.php && raw === ".") {
        this.next();
        l = { kind: "binary", op: "~", left: l, right: this.parseMul() };
        continue;
      }
      return l;
    }
  }
  parseMul(): Expr {
    return this.bin(() => this.parsePow(), ["*", "/", "%", "//"]);
  }
  parsePow(): Expr {
    const l = this.parseUnary();
    if (this.match("**"))
      return { kind: "binary", op: "**", left: l, right: this.parsePow() };
    return l;
  }
  parseUnary(): Expr {
    const t = this.peek();
    if (["!", "-", "+", "~"].includes(t.value) && t.kind === "punct") {
      this.next();
      return { kind: "unary", op: t.value, expr: this.parseUnary() };
    }
    if (t.value === "not" && t.kind === "ident") {
      this.next();
      return { kind: "unary", op: "!", expr: this.parseUnary() };
    }
    if (t.value === "typeof" || t.value === "await" || t.value === "new") {
      this.next();
      const inner = this.parseUnary();
      if (t.value === "await") return { kind: "await", expr: inner };
      return { kind: "call", callee: { kind: "name", name: `$${t.value}` },
        args: [inner] };
    }
    return this.parsePostfix();
  }

  parsePostfix(): Expr {
    let e = this.parsePrimary();
    for (;;) {
      if (this.match("(")) {
        const args: Expr[] = [];
        if (!this.is(")")) {
          do {
            // named argument name: value / name=value (twig/php8/js no)
            if (this.peek().kind === "ident" &&
                (this.peek(1).value === ":" || this.peek(1).value === "=") &&
                this.o.filters) {
              const k = this.next().value; this.next();
              args.push({ kind: "map",
                entries: [{ key: { kind: "string", value: k },
                  value: this.parseExpr() }] });
            } else args.push(this.parseExpr());
          } while (this.match(","));
        }
        this.expect(")");
        e = { kind: "call", callee: e, args };
        continue;
      }
      if (this.is(".") || this.is("?.") || this.is("&.") || this.is("?->") ||
          ((this.o.php || this.o.dollar) && this.is("->"))) {
        // php: $a.b is concat of $a and constant b is invalid php; member
        // access in php is ->, so "." here is concat unless smarty-style
        if (this.o.php && this.is(".")) return e;
        const optional = this.is("?.") || this.is("&.") || this.is("?->");
        this.next();
        if (this.peek().kind === "num") {
          const idx = this.next().value;
          e = { kind: "index", object: e,
            index: { kind: "int", value: parseInt(idx) } };
        } else {
          e = { kind: "member", object: e, name: this.ident(),
            ...(optional ? { optional: true } : {}) };
        }
        continue;
      }
      if (this.o.php && this.match("::")) {
        const name = this.ident();
        const flat = flatten(e);
        e = { kind: "name", name: `${flat ?? "?"}::${name}` };
        continue;
      }
      if (this.match("[")) {
        if (this.match("]")) { // php append $a[] — not an expression we model
          throw new Error(`${this.lang}: [] append is not an expression`);
        }
        const first = this.is(":") ? null : this.parseExpr();
        if (this.match(":")) {
          const second = this.is("]") ? null : this.parseExpr();
          const step = this.match(":")
            ? (this.is("]") ? null : this.parseExpr()) : null;
          this.expect("]");
          const slice: Expr = { kind: "binary", op: ":",
            left: first ?? { kind: "null" },
            right: step
              ? { kind: "binary", op: ":", left: second ?? { kind: "null" }, right: step }
              : second ?? { kind: "null" } };
          e = { kind: "index", object: e, index: slice };
        } else {
          this.expect("]");
          e = { kind: "index", object: e, index: first! };
        }
        continue;
      }
      if (this.is("@") && this.peek(1).kind === "ident") {
        this.next();
        e = { kind: "member", object: e, name: `@${this.ident()}` };
        continue;
      }
      if (this.o.filters === "pipe" || this.o.filters === "colon") {
        if (this.is("|") && this.peek(1).value !== "|") {
          this.next();
          const atMod = this.lang === "smarty" && this.match("@");
          const name = (atMod ? "@" : "") + this.ident();
          const args: Expr[] = [];
          if (this.o.filters === "colon" && this.match(":")) {
            // Liquid: | filter: a, b | next — args are plain values and
            // must not swallow the next filter in the chain.
            // Smarty: |modifier:a:b — colon separates the arguments.
            const saved = this.o;
            this.o = { ...saved, filters: null };
            try {
              if (this.lang === "smarty") {
                args.push(this.parseAdd());
                while (this.match(":")) args.push(this.parseAdd());
              } else {
                do { args.push(this.parseAdd()); } while (this.match(","));
              }
            } finally { this.o = saved; }
          } else if (this.match("(")) {
            if (!this.is(")")) {
              do {
                // filter kwarg: map(attribute="name"), sort(attribute=..)
                if (this.peek().kind === "ident" &&
                    (this.peek(1).value === "=" || this.peek(1).value === ":")) {
                  const k = this.next().value; this.next();
                  args.push({ kind: "map", entries: [{
                    key: { kind: "string", value: k },
                    value: this.parseExpr() }] });
                } else args.push(this.parseExpr());
              } while (this.match(","));
            }
            this.expect(")");
          }
          e = { kind: "call", callee: { kind: "name", name: `$filter:${name}` },
            args: [e, ...args] };
          continue;
        }
      }
      if (this.o.filters === "builtin" && this.is("??")) {
        // freemarker existence: expr?? (exists and not null)
        this.next();
        e = { kind: "binary", op: "is:defined", left: e,
          right: { kind: "bool", value: true } };
        continue;
      }
      if (this.o.filters === "builtin" && this.is("?") &&
          this.peek(1).kind === "ident") {
        this.next();
        const name = this.ident();
        const args: Expr[] = [];
        if (this.match("(")) {
          if (!this.is(")")) {
            do { args.push(this.parseExpr()); } while (this.match(","));
          }
          this.expect(")");
        }
        e = { kind: "call", callee: { kind: "name", name: `$filter:${name}` },
          args: [e, ...args] };
        continue;
      }
      if (this.o.filters === "builtin" && this.is("!") &&
          this.peek(1).value !== "=") {
        // freemarker default: expr!fallback, expr!  (empty)
        this.next();
        const fb = this.startsExpr() && !this.is("&&") && !this.is("||")
          ? this.parsePostfix() : { kind: "string", value: "" } as Expr;
        e = { kind: "call", callee: { kind: "name", name: "$filter:default" },
          args: [e, fb] };
        continue;
      }
      if (this.is("++") || this.is("--")) {
        const op = this.next().value;
        e = { kind: "binary", op: op === "++" ? "+=" : "-=",
          left: e, right: { kind: "int", value: 1 } };
        continue;
      }
      return e;
    }
  }

  parsePrimary(): Expr {
    const t = this.next();
    if (t.kind === "num") {
      const isFloat = /[.eE]/.test(t.value) && !/^0[xX]/.test(t.value);
      return isFloat
        ? { kind: "float", value: parseFloat(t.value) }
        : { kind: "int", value: parseInt(t.value) };
    }
    if (t.kind === "str") return { kind: "string", value: t.value };
    if (t.kind === "interp") {
      const parts: (string | Expr)[] = (t.parts ?? []).map((p, idx) =>
        idx % 2 === 0 ? p : parseExprSrc(p, this.lang, this.o));
      return { kind: "interp", parts };
    }
    if (t.value === "(") {
      // lambda params? (a, b) => expr
      const save = this.pos;
      const params: Param[] = [];
      let ok = true;
      if (!this.is(")")) {
        for (;;) {
          if (this.peek().kind !== "ident") { ok = false; break; }
          params.push({ name: this.next().value });
          if (this.match("=")) params[params.length - 1]!.default = this.parseExpr();
          if (!this.match(",")) break;
        }
      }
      if (ok && this.match(")") && this.match("=>"))
        return { kind: "lambda", params, body: this.parseExpr() };
      this.pos = save;
      const e = this.parseExpr();
      // tuple (a, b) -> array (jinja)
      if (this.match(",")) {
        const items = [e];
        if (!this.is(")")) {
          do { items.push(this.parseExpr()); } while (this.match(","));
        }
        this.expect(")");
        return { kind: "array", items };
      }
      this.expect(")");
      return e;
    }
    if (t.value === "[") {
      const items: Expr[] = [];
      if (!this.is("]")) {
        do {
          if (this.match("...")) {
            items.push({ kind: "unary", op: "...", expr: this.parseExpr() });
          } else if (this.o.php && this.peek().kind !== "punct" || true) {
            const first = this.parseExpr();
            if (this.match("=>")) // php ['k' => v]
              items.push({ kind: "map", entries: [{ key: first,
                value: this.parseExpr() }] });
            else items.push(first);
          }
        } while (this.match(",") && !this.is("]"));
      }
      this.expect("]");
      // php assoc array of single-entry maps -> one map
      if (this.o.php && items.length &&
          items.every((x) => x.kind === "map" && x.entries.length === 1))
        return { kind: "map",
          entries: items.flatMap((x) => (x as Extract<Expr, { kind: "map" }>).entries) };
      return { kind: "array", items };
    }
    if (t.value === "{") {
      const entries: { key: Expr; value: Expr }[] = [];
      if (!this.is("}")) {
        do {
          if (this.match("...")) {
            entries.push({ key: { kind: "string", value: "..." },
              value: this.parseExpr() });
            continue;
          }
          const kt = this.peek();
          let key: Expr;
          if (kt.kind === "ident" &&
              (this.peek(1).value === ":" || this.peek(1).value === "=>")) {
            key = { kind: "string", value: this.next().value };
            this.next();
          } else if (kt.kind === "ident" &&
              (this.peek(1).value === "," || this.peek(1).value === "}")) {
            key = { kind: "string", value: kt.value }; // shorthand {x}
            entries.push({ key, value: { kind: "name", name: this.next().value } });
            continue;
          } else {
            key = this.parseExpr();
            if (!this.match(":") && !this.match("=>"))
              throw new Error(`${this.lang}: expected ":" in map literal`);
          }
          entries.push({ key, value: this.parseExpr() });
        } while (this.match(",") && !this.is("}"));
      }
      this.expect("}");
      return { kind: "map", entries };
    }
    if (t.value === "$") {
      const name = this.ident();
      return { kind: "name", name: this.o.dollar ? name : `$${name}` };
    }
    if (t.value === "@") {
      const name = this.ident();
      return { kind: "name", name: `@${name}` };
    }
    if (t.value === "#") {
      const name = this.ident();
      return { kind: "name", name: `#${name}` };
    }
    if (t.value === ":" && this.peek().kind === "ident") {
      // ruby symbol :name -> string (T1 recorded by caller dialects)
      return { kind: "string", value: this.next().value };
    }
    if (t.value === "." && this.peek().kind !== "ident") {
      return { kind: "name", name: "this" }; // mustache "." / xpath "."
    }
    if (t.kind === "ident") {
      if (t.value in KEYWORDS) return KEYWORDS[t.value]!;
      if (t.value.startsWith("$") && this.o.dollar)
        return { kind: "name", name: t.value.slice(1) };
      if (this.is("=>")) { // single-param lambda a => expr
        this.next();
        return { kind: "lambda", params: [{ name: t.value }],
          body: this.parseExpr() };
      }
      return { kind: "name", name: t.value };
    }
    throw new Error(`${this.lang}: unexpected "${t.value}" in expression`);
  }
}

function flatten(e: Expr): string | null {
  if (e.kind === "name") return e.name;
  if (e.kind === "member") {
    const p = flatten(e.object);
    return p ? `${p}.${e.name}` : null;
  }
  return null;
}

const DIALECT_OPTS: Record<string, ExprOpts> = {
  jinja: { filters: "pipe", python: true },
  twig: { filters: "pipe" },
  nunjucks: { filters: "pipe" },
  liquid: { filters: "colon" },
  handlebars: {},
  mustache: {},
  js: { interp: "${" },
  ruby: { atVar: true, interp: "#{" },
  php: { dollar: true, php: true, interp: "$" },
  smarty: { dollar: true, filters: "colon" },
  velocity: { dollar: true, interp: "$" },
  freemarker: { filters: "builtin", interp: "${" },
  csharp: {},
  thymeleaf: {},
  xpath: { dollar: true },
};

function parseExprSrc(src: string, dialect: string, o?: ExprOpts): Expr {
  const opts = o ?? DIALECT_OPTS[dialect] ?? {};
  const p = new ExprParser(lexExpr(src, opts.interp ?? null), dialect, opts);
  const e = p.parseExpr();
  if (!p.eof())
    throw new Error(`${dialect}: trailing "${p.peek().value}" in expression: ${src}`);
  return e;
}

/** Date format token conversion between strftime (%Y-%m-%d, Liquid/
 *  Smarty/Ruby) and PHP date() (Y-m-d, Twig) spellings. Canonical
 *  filter-arg form is strftime. Unknown tokens pass through. */
const DATE_TOKENS: [string, string][] = [
  ["%Y", "Y"], ["%y", "y"], ["%m", "m"], ["%-m", "n"], ["%d", "d"],
  ["%-d", "j"], ["%H", "H"], ["%I", "h"], ["%M", "i"], ["%S", "s"],
  ["%p", "A"], ["%A", "l"], ["%a", "D"], ["%B", "F"], ["%b", "M"],
  ["%j", "z"], ["%U", "W"], ["%w", "w"], ["%e", "j"], ["%k", "G"],
  ["%l", "g"], ["%P", "a"], ["%%", "%"],
];
function convertDateFormat(fmt: string, to: "php" | "strftime"): string {
  let out = fmt;
  if (to === "php") {
    for (const [s, p] of DATE_TOKENS) out = out.split(s).join(`\u0001${p}`);
    return out.replace(/\u0001/g, "");
  }
  // php -> strftime: only convert bare format letters; escaped \x stays
  const rev = new Map(DATE_TOKENS.map(([s, p]) => [p, s]));
  return out.replace(/\\(.)|([YymndjHhisaAlDFzWwGg%])/g,
    (_m, esc: string | undefined, ch: string | undefined) =>
      esc !== undefined ? esc : (rev.get(ch!) ?? ch!));
}

/** Canonicalise loop-metadata spellings to member(loop, index|index0|
 *  revindex|revindex0|first|last|length|key|depth|depth0|hasNext),
 *  parent-block references to a $super call, and dialect-specific
 *  filter spellings (slice variants, date formats) so emitters can
 *  rewrite per target instead of silently emitting the wrong name. */
function canonicalizeLoopMeta(e: Expr, dialect: string): Expr {
  const meta = (name: string): Expr =>
    ({ kind: "member", object: { kind: "name", name: "loop" }, name });
  const superCall: Expr = { kind: "call",
    callee: { kind: "name", name: "$super" }, args: [] };
  return mapExpr(e, (x) => {
    if (x.kind === "call" && x.callee.kind === "name") {
      const callee = x.callee.name;
      // {{ super() }} jinja/nunjucks, {{ parent() }} twig
      if (x.args.length === 0 &&
          ((callee === "super" &&
            (dialect === "jinja" || dialect === "nunjucks")) ||
           (callee === "parent" && dialect === "twig")))
        return superCall;
      if (callee.startsWith("$filter:")) {
        const f = callee.slice(8);
        const m = f === "counter" ? "index" : f === "index" ? "index0"
          : f === "is_first" ? "first" : f === "is_last" ? "last"
          : f === "has_next" ? "hasNext" : null;
        if (m && dialect === "freemarker") return meta(m);
        // slice means different things per dialect; canonicalise:
        //   slice       start,length   (liquid/twig)
        //   slice_range start,end      (nunjucks)
        //   slice_parts count[,fill]   (jinja)
        let renamed: string | null = null;
        if (f === "slice")
          renamed = dialect === "jinja" ? "slice_parts"
            : dialect === "nunjucks" ? "slice_range" : "slice";
        else if (f === "date" && dialect === "twig" &&
                 x.args[1]?.kind === "string")
          return { ...x, args: [x.args[0]!,
            { kind: "string" as const,
              value: convertDateFormat(
                (x.args[1] as Extract<Expr, { kind: "string" }>).value,
                "strftime") },
            ...x.args.slice(2)] };
        if (renamed && renamed !== f)
          return { ...x,
            callee: { kind: "name" as const, name: `$filter:${renamed}` } };
        return null;
      }
      return null;
    }
    // {$smarty.block.parent}
    if (x.kind === "member" && x.name === "parent" &&
        x.object.kind === "member" && x.object.name === "block" &&
        x.object.object.kind === "name" &&
        x.object.object.name === "smarty")
      return superCall;
    if (x.kind !== "member" || x.object.kind !== "name") return null;
    const root = x.object.name, prop = x.name;
    if (root === "forloop") {
      const m = prop === "rindex" ? "revindex"
        : prop === "rindex0" ? "revindex0" : prop;
      return meta(m);
    }
    if (root === "foreach" && dialect === "velocity") {
      const m = prop === "count" ? "index" : prop === "index" ? "index0"
        : prop === "first" ? "first" : prop === "last" ? "last"
        : prop === "hasNext" ? "hasNext" : null;
      return m ? meta(m) : null;
    }
    if (root === "loop" && (dialect === "php" || dialect === "smarty")) {
      const m = prop === "iteration" ? "index" : prop === "index" ? "index0"
        : prop === "count" ? "length"
        : prop === "remaining" ? "revindex0" : prop;
      return meta(m);
    }
    if (prop.startsWith("@") && dialect === "smarty") {
      const m = prop === "@iteration" ? "index" : prop === "@index" ? "index0"
        : prop === "@total" ? "length" : prop === "@first" ? "first"
        : prop === "@last" ? "last" : prop === "@key" ? "key"
        : prop === "@show" ? "show" : null;
      return m ? meta(m) : null;
    }
    return null;
  });
}

/** Parse an embedded expression; exotic syntax becomes a native expr
 *  (verbatim same-format, T2 cross-format) instead of a wrong guess. */
function liftExpr(src: string, dialect: string, losses: Losses): Expr {
  const s = src.trim();
  try {
    return canonicalizeLoopMeta(parseExprSrc(s, dialect), dialect);
  } catch (e) {
    losses.t1(`${dialect}/expr`,
      `expression kept native (unmodelled syntax): ${s.slice(0, 80)}`);
    return { kind: "native", source: s, lang: dialect };
  }
}

/** Split a top-level filter chain off an output expression. */
function splitFilters(e: Expr): { expr: Expr; filters: TplFilter[] } {
  const filters: TplFilter[] = [];
  let cur = e;
  while (cur.kind === "call" && cur.callee.kind === "name" &&
         cur.callee.name.startsWith("$filter:")) {
    filters.unshift({ name: canonicalFilter(cur.callee.name.slice(8)),
      args: cur.args.slice(1) });
    cur = cur.args[0]!;
  }
  return { expr: cur, filters };
}

// ------------------------------------------------------------------ filters
// Canonical filter names; lift maps aliases in, emit maps back out.
// A filter with no entry for the target refuses T2 cross-format.
const FILTER_ALIASES: Record<string, string> = {
  upcase: "upper", upper_case: "upper", uppercase: "upper",
  downcase: "lower", lower_case: "lower", lowercase: "lower",
  size: "length", count: "length", len: "length",
  d: "default", e: "escape", escape_html: "escape", h: "escape",
  safe: "raw", no_esc: "raw", nofilter: "raw", forceescape: "escape",
  strip: "trim", tojson: "json", json_encode: "json", dump: "json",
  url_encode: "urlencode", url_escape: "urlencode",
  striptags: "strip_tags", nl2br: "linebreaksbr",
  wrap: "wordwrap", titlecase: "title", html: "escape",
  strip_html: "strip_tags", uniq: "unique",
  date_format: "date", count_words: "wordcount", cat: "append",
  merge: "concat", chunk: "batch",
};
const canonicalFilter = (n: string): string => FILTER_ALIASES[n] ?? n;

/** canonical -> spelling per dialect (absent = no such filter there) */
const FILTER_SPELLING: Record<string, Record<string, string>> = {
  jinja: { upper: "upper", lower: "lower", title: "title", capitalize: "capitalize",
    length: "length", join: "join", default: "default", replace: "replace",
    trim: "trim", first: "first", last: "last", reverse: "reverse", sort: "sort",
    keys: "list", date: "date", urlencode: "urlencode", truncate: "truncate",
    wordcount: "wordcount", round: "round", int: "int", float: "float",
    string: "string", abs: "abs", escape: "e", raw: "safe", json: "tojson",
    strip_tags: "striptags", indent: "indent", center: "center", list: "list",
    unique: "unique", select: "select", reject: "reject", map: "map",
    groupby: "groupby", sum: "sum", min: "min", max: "max", batch: "batch",
    slice_parts: "slice", dictsort: "dictsort", filesizeformat: "filesizeformat",
    format: "format", pprint: "pprint", random: "random", urlize: "urlize",
    wordwrap: "wordwrap", xmlattr: "xmlattr", linebreaksbr: "linebreaksbr",
    attr: "attr", selectattr: "selectattr", rejectattr: "rejectattr" },
  twig: { upper: "upper", lower: "lower", title: "title", capitalize: "capitalize",
    length: "length", join: "join", default: "default", replace: "replace",
    trim: "trim", first: "first", last: "last", reverse: "reverse", sort: "sort",
    keys: "keys", date: "date", urlencode: "url_encode", truncate: "truncate",
    concat: "merge", round: "round", abs: "abs", escape: "e", raw: "raw",
    json: "json_encode", strip_tags: "striptags", indent: "indent",
    number_format: "number_format", slice: "slice", split: "split",
    merge: "merge", filter: "filter", map: "map", reduce: "reduce",
    column: "column", batch: "batch", nl2br: "nl2br", spaceless: "spaceless",
    format: "format", date_modify: "date_modify",
    convert_encoding: "convert_encoding" },
  nunjucks: { upper: "upper", lower: "lower", title: "title", capitalize: "capitalize",
    length: "length", join: "join", default: "default", replace: "replace",
    trim: "trim", first: "first", last: "last", reverse: "reverse", sort: "sort",
    urlencode: "urlencode", truncate: "truncate", wordcount: "wordcount",
    round: "round", int: "int", float: "float", abs: "abs", escape: "escape",
    raw: "safe", json: "dump", indent: "indent", center: "center",
    groupby: "groupby", list: "list", random: "random", striptags: "striptags",
    urlize: "urlize", wordwrap: "wordwrap", dictsort: "dictsort",
    batch: "batch", slice_range: "slice", sum: "sum", select: "select",
    reject: "reject", selectattr: "selectattr", rejectattr: "rejectattr",
    string: "string" },
  liquid: { upper: "upcase", lower: "downcase", capitalize: "capitalize",
    length: "size", join: "join", default: "default", replace: "replace",
    trim: "strip", first: "first", last: "last", reverse: "reverse",
    sort: "sort", date: "date", urlencode: "url_encode", truncate: "truncate",
    escape: "escape", strip_tags: "strip_html", abs: "abs", round: "round",
    append: "append", prepend: "prepend", remove: "remove", split: "split",
    concat: "concat",
    map: "map", where: "where", uniq: "uniq", compact: "compact",
    newline_to_br: "newline_to_br", money: "money", handle: "handle",
    img_url: "img_url", asset_url: "asset_url", t: "t",
    slice: "slice", sort_natural: "sort_natural",
    at_least: "at_least", at_most: "at_most", ceil: "ceil", floor: "floor",
    plus: "plus", minus: "minus", times: "times",
    divided_by: "divided_by", modulo: "modulo",
    remove_first: "remove_first", replace_first: "replace_first",
    strip_newlines: "strip_newlines", truncatewords: "truncatewords",
    url_decode: "url_decode", base64_encode: "base64_encode",
    base64_decode: "base64_decode", md5: "md5", sha1: "sha1",
    sha256: "sha256", json: "json", unique: "uniq",
    money_with_currency: "money_with_currency",
    money_without_currency: "money_without_currency",
    money_without_trailing_zeros: "money_without_trailing_zeros",
    image_url: "image_url", file_url: "file_url",
    global_asset_url: "global_asset_url", shopify_asset_url: "shopify_asset_url",
    payment_button: "payment_button", placeholder_svg_tag: "placeholder_svg_tag",
    weight_with_unit: "weight_with_unit", within: "within",
    color_to_rgb: "color_to_rgb", color_to_hsl: "color_to_hsl",
    color_to_hex: "color_to_hex", color_brightness: "color_brightness",
    color_modify: "color_modify", color_lighten: "color_lighten",
    color_darken: "color_darken", color_saturate: "color_saturate",
    color_desaturate: "color_desaturate", color_mix: "color_mix",
    color_contrast: "color_contrast", color_difference: "color_difference",
    color_extract: "color_extract", brightness_difference: "brightness_difference",
    default_errors: "default_errors",
    default_pagination: "default_pagination", highlight_active_tag: "highlight_active_tag",
    link_to: "link_to", link_to_add_tag: "link_to_add_tag",
    link_to_remove_tag: "link_to_remove_tag", link_to_tag: "link_to_tag",
    link_to_type: "link_to_type", link_to_vendor: "link_to_vendor",
    payment_type_img_url: "payment_type_img_url", payment_type_svg_tag: "payment_type_svg_tag",
    structured_data: "structured_data",
    time_tag: "time_tag", img_tag: "img_tag", script_tag: "script_tag",
    stylesheet_tag: "stylesheet_tag" },
  smarty: { upper: "upper", lower: "lower", capitalize: "capitalize",
    length: "count", default: "default", replace: "replace", trim: "trim",
    date: "date_format", truncate: "truncate", escape: "escape",
    raw: "nofilter", wordwrap: "wordwrap", indent: "indent",
    strip_tags: "strip_tags", nl2br: "nl2br", regex_replace: "regex_replace",
    append: "cat", wordcount: "count_words", count_characters: "count_characters",
    round: "round", abs: "abs", spacify: "spacify",
    string_format: "string_format", strip: "strip",
    count_paragraphs: "count_paragraphs", count_sentences: "count_sentences" },
  freemarker: { upper: "upper_case", lower: "lower_case", capitalize: "capitalize",
    length: "size", join: "join", default: "default", replace: "replace",
    trim: "trim", first: "first", last: "last", reverse: "reverse",
    sort: "sort", keys: "keys", date: "date", urlencode: "url",
    escape: "html", raw: "no_esc", json: "json_string", abs: "abs",
    round: "round", int: "int", string: "string", number: "number",
    boolean: "boolean", split: "split", contains: "seq_contains",
    starts_with: "starts_with", ends_with: "ends_with", word_list: "word_list",
    cap_first: "cap_first", uncap_first: "uncap_first", c: "c",
    counter: "counter", index: "index", is_first: "is_first",
    is_last: "is_last", has_next: "has_next", values: "values",
    seq_index_of: "seq_index_of", sort_by: "sort_by", chunk: "chunk",
    ensure_ends_with: "ensure_ends_with", keep_before: "keep_before",
    keep_after: "keep_after", keep_before_last: "keep_before_last",
    keep_after_last: "keep_after_last", left_pad: "left_pad",
    right_pad: "right_pad", remove_beginning: "remove_beginning",
    remove_ending: "remove_ending", substring: "substring",
    is_nan: "is_nan", is_infinite: "is_infinite", floor: "floor",
    ceiling: "ceiling", time: "time", datetime: "datetime",
    iso_utc: "iso_utc", iso_local: "iso_local", number_to_date: "number_to_date",
    number_to_time: "number_to_time", number_to_datetime: "number_to_datetime",
    switch: "switch", then: "then", eval: "eval", namespace: "namespace",
    api: "api", has_api: "has_api", markup_string: "markup_string",
    xhtml: "xhtml", xml: "xml", rtf: "rtf", url_path: "url_path",
    j_string: "j_string", js_string: "js_string", esc: "esc",
    cn: "cn", filter: "filter", map: "map" },
};

/** Filters that only set escaping; folded into output.escaped at lift. */
const ESCAPE_FILTERS = new Set(["escape", "raw"]);

// ---------------------------------------------------------- expression emit
type Scope = { name?: string; keyName?: string; iter: Expr; indexName: string };
type EmitCtx = { cfg: Cfg; losses: Losses; scopes: Scope[];
  /** code-embed context when emitting code decls (lambda block bodies) */
  code?: CodeCtx };

const isCallTo = (e: Expr, name: string): boolean =>
  e.kind === "call" && e.callee.kind === "name" && e.callee.name === name;

/** Rewrite loop metadata / context references for the target dialect. */
function rewriteExpr(e: Expr, ctx: EmitCtx): Expr {
  const lang = ctx.cfg.id;
  if (e.kind === "member" && e.object.kind === "name" &&
      (e.object.name === "loop" || e.object.name === "forloop")) {
    const meta = e.name;
    const scope = ctx.scopes[ctx.scopes.length - 1];
    const name = (n: string): Expr => ({ kind: "name", name: n });
    const member = (o: Expr, n: string): Expr => ({ kind: "member", object: o, name: n });
    const int = (value: number): Expr => ({ kind: "int", value });
    const bin = (op: string, left: Expr, right: Expr): Expr =>
      ({ kind: "binary", op, left, right });
    const t2meta = (): Expr => {
      ctx.losses.t2(`${lang}/loop-${meta}`,
        `loop.${meta} has no ${ctx.cfg.name} equivalent`);
      return e;
    };
    // length of the iterated collection, in target spelling
    const iterLen = (): Expr | null => {
      if (!scope) return null;
      if (lang === "freemarker")
        return { kind: "call",
          callee: name("$filter:length"), args: [scope.iter] };
      if (lang === "velocity")
        return { kind: "call", callee: member(scope.iter, "size"), args: [] };
      if (lang === "smarty")
        return scope.name ? member(name(scope.name), "@total") : null;
      if (lang === "thymeleaf")
        return scope.name ? member(name(`${scope.name}Stat`), "size") : null;
      return null;
    };
    switch (lang) {
      case "jinja": case "nunjucks":
        // jinja/nunjucks loop: index/index0/revindex/revindex0/first/
        // last/length/depth/depth0 (+ jinja changed/cycle/previtem)
        if (["index", "index0", "revindex", "revindex0", "first", "last",
             "length", "depth", "depth0", "changed", "cycle",
             "previtem", "nextitem"].includes(meta) &&
            !(lang === "nunjucks" &&
              ["depth", "depth0", "changed", "cycle",
               "previtem", "nextitem"].includes(meta)))
          return member(name("loop"), meta);
        return t2meta();
      case "twig":
        if (["index", "index0", "revindex", "revindex0", "first", "last",
             "length", "parent"].includes(meta))
          return member(name("loop"), meta);
        return t2meta();
      case "liquid":
        if (["index", "index0", "first", "last", "length"].includes(meta))
          return member(name("forloop"), meta);
        if (meta === "revindex") return member(name("forloop"), "rindex");
        if (meta === "revindex0") return member(name("forloop"), "rindex0");
        return t2meta();
      case "handlebars":
        if (meta === "index")
          return bin("+", name("@index"), int(1));
        if (["index0", "first", "last", "key"].includes(meta))
          return name(meta === "index0" ? "@index" : `@${meta}`);
        return t2meta();
      case "blade":
        if (meta === "index") return member(name("loop"), "iteration");
        if (meta === "index0") return member(name("loop"), "index");
        if (meta === "length") return member(name("loop"), "count");
        if (meta === "revindex0") return member(name("loop"), "remaining");
        if (meta === "revindex")
          return bin("+", member(name("loop"), "remaining"), int(1));
        if (["first", "last", "depth", "parent", "remaining"].includes(meta))
          return member(name("loop"), meta);
        return t2meta();
      case "smarty": {
        if (!scope?.name) return t2meta();
        const v = name(scope.name);
        if (meta === "index") return member(v, "@iteration");
        if (meta === "index0") return member(v, "@index");
        if (meta === "length") return member(v, "@total");
        if (["first", "last", "key", "show"].includes(meta))
          return member(v, `@${meta}`);
        if (meta === "revindex")
          return bin("-", member(v, "@total"), member(v, "@index"));
        if (meta === "revindex0")
          return bin("-", member(v, "@total"), member(v, "@iteration"));
        return t2meta();
      }
      case "freemarker": {
        if (!scope?.name) return t2meta();
        const builtin = (f: string): Expr => ({ kind: "call",
          callee: name(`$filter:${f}`), args: [name(scope.name!)] });
        if (meta === "index") return builtin("counter");
        if (meta === "index0") return builtin("index");
        if (meta === "first") return builtin("is_first");
        if (meta === "last") return builtin("is_last");
        if (meta === "hasNext") return builtin("has_next");
        if (meta === "length") return iterLen()!;
        if (meta === "revindex")
          return bin("-", iterLen()!, builtin("index"));
        if (meta === "revindex0")
          return bin("-", iterLen()!, builtin("counter"));
        return t2meta();
      }
      case "velocity":
        if (meta === "index") return member(name("foreach"), "count");
        if (meta === "index0") return member(name("foreach"), "index");
        if (["first", "last", "hasNext"].includes(meta))
          return member(name("foreach"), meta);
        if (meta === "length" && iterLen()) return iterLen()!;
        if (meta === "revindex" && iterLen())
          return bin("-", iterLen()!, member(name("foreach"), "index"));
        if (meta === "revindex0" && iterLen())
          return bin("-", iterLen()!, member(name("foreach"), "count"));
        return t2meta();
      case "thymeleaf": {
        if (!scope?.name) return t2meta();
        const stat = name(`${scope.name}Stat`);
        if (meta === "index") return member(stat, "count");
        if (meta === "index0") return member(stat, "index");
        if (meta === "length") return member(stat, "size");
        if (["first", "last", "current", "even", "odd"].includes(meta))
          return member(stat, meta);
        if (meta === "revindex")
          return bin("+", bin("-", member(stat, "size"),
            member(stat, "count")), int(1));
        if (meta === "revindex0")
          return bin("-", member(stat, "size"), member(stat, "count"));
        return t2meta();
      }
      case "xslt": {
        const pos: Expr = { kind: "call", callee: name("position"), args: [] };
        const last: Expr = { kind: "call", callee: name("last"), args: [] };
        if (meta === "index") return pos;
        if (meta === "index0") return bin("-", pos, int(1));
        if (meta === "length") return last;
        if (meta === "first") return bin("=", pos, int(1));
        if (meta === "last") return bin("=", pos, last);
        if (meta === "revindex") return bin("+", bin("-", last, pos), int(1));
        if (meta === "revindex0") return bin("-", last, pos);
        return t2meta();
      }
      default: {
        // code dialects: index variable introduced by the for-emitter
        if (!scope) return e;
        const idx = name(scope.indexName);
        const plus1: Expr = { kind: "binary", op: "+", left: idx,
          right: { kind: "int", value: 1 } };
        const len: Expr = lang === "erb" || lang === "haml" || lang === "slim"
          ? member(scope.iter, "length")
          : lang === "razor" ? member(scope.iter, "Count")
          : member(scope.iter, "length");
        switch (meta) {
          case "index": return plus1;
          case "index0": return idx;
          case "first":
            return { kind: "binary", op: "==", left: idx, right: { kind: "int", value: 0 } };
          case "last":
            return { kind: "binary", op: "==", left: plus1, right: len };
          case "length": return len;
          case "revindex":
            return { kind: "binary", op: "-", left: len, right: idx };
          case "revindex0":
            return { kind: "binary", op: "-",
              left: { kind: "binary", op: "-", left: len, right: idx },
              right: { kind: "int", value: 1 } };
          case "hasNext":
            return { kind: "binary", op: "<", left: plus1, right: len };
          case "key": return scope.keyName ? name(scope.keyName) : e;
          default: {
            ctx.losses.t2(`${lang}/loop-${meta}`,
              `loop.${meta} has no ${ctx.cfg.name} equivalent`);
            return e;
          }
        }
      }
    }
  }
  if (Array.isArray(e)) return e;
  const out: Record<string, unknown> = { ...(e as Record<string, unknown>) };
  for (const k of Object.keys(out)) {
    const v = out[k];
    if (Array.isArray(v))
      out[k] = v.map((x) =>
        x && typeof x === "object" && "kind" in x ? rewriteExpr(x as Expr, ctx) : x);
    else if (v && typeof v === "object" && "kind" in v)
      out[k] = rewriteExpr(v as Expr, ctx);
  }
  return out as Expr;
}

/** Replace root references to `from` with `to` (for -> section bridging). */
function renameRoot(e: Expr, from: string, to: Expr): Expr {
  if (e.kind === "name" && e.name === from) return to;
  if (e.kind === "member" && e.object.kind === "name" && e.object.name === from)
    return to.kind === "name" && to.name === "this"
      ? { kind: "member", object: to, name: e.name }
      : { kind: "name", name: e.name }; // mustache: context-relative
  const out: Record<string, unknown> = { ...(e as Record<string, unknown>) };
  for (const k of Object.keys(out)) {
    const v = out[k];
    if (Array.isArray(v))
      out[k] = v.map((x) =>
        x && typeof x === "object" && "kind" in x ? renameRoot(x as Expr, from, to) : x);
    else if (v && typeof v === "object" && "kind" in v)
      out[k] = renameRoot(v as Expr, from, to);
  }
  return out as Expr;
}

function renameInNodes(nodes: TplNode[], from: string, to: Expr): TplNode[] {
  const rx = (e: Expr) => renameRoot(e, from, to);
  return nodes.map((n): TplNode => {
    switch (n.kind) {
      case "output": return { ...n, expr: rx(n.expr),
        filters: n.filters?.map((f) => ({ ...f, args: f.args.map(rx) })) };
      case "if": return { ...n,
        branches: n.branches.map((b) => ({ cond: rx(b.cond),
          body: renameInNodes(b.body, from, to) })),
        else: n.else ? renameInNodes(n.else, from, to) : undefined };
      case "for": return { ...n, iter: rx(n.iter),
        body: n.name === from ? n.body : renameInNodes(n.body, from, to),
        else: n.else ? renameInNodes(n.else, from, to) : undefined };
      case "section": return { ...n, path: rx(n.path),
        body: renameInNodes(n.body, from, to) };
      case "set": return { ...n, expr: n.expr ? rx(n.expr) : undefined,
        body: n.body ? renameInNodes(n.body, from, to) : undefined };
      case "while":
        return { ...n, cond: rx(n.cond), body: renameInNodes(n.body, from, to) };
      case "block": case "macro": case "fragment":
        return { ...n, body: renameInNodes(n.body, from, to) };
      default: return n;
    }
  });
}

const PRECEDENCE: Record<string, number> = {
  "??": 1, "||": 2, "&&": 3, "==": 4, "!=": 4, "===": 4, "!==": 4,
  "in": 4, "contains": 4, "<": 5, "<=": 5, ">": 5, ">=": 5,
  "..": 6, "+": 7, "-": 7, "~": 7, "*": 8, "/": 8, "%": 8, "//": 8, "**": 9,
};

/** Stringify a canonical Expr in the target dialect. Unsupported shapes
 *  record T2 and return a placeholder comment-ish token; translate()
 *  refuses on T2 unless allowLossy, so it is never silent. */
function exprStr(e0: Expr, ctx: EmitCtx, parentPrec = 0): string {
  const { cfg, losses } = ctx;
  const lang = cfg.id;
  const d = cfg.dialect;
  const e = rewriteExpr(e0, ctx);
  const self = (x: Expr, p = 0) => exprStr(x, ctx, p);
  const t2 = (construct: string, msg: string): string => {
    losses.t2(construct, msg);
    return `/* slop T2 ${construct} */`;
  };
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "bool":
      if (d === "xpath") return e.value ? "true()" : "false()";
      return d === "jinja" ? (e.value ? "true" : "false")
        : d === "php" || d === "smarty" ? (e.value ? "true" : "false")
        : String(e.value);
    case "string":
      return d === "thymeleaf" || d === "xpath"
        ? `'${e.value.replace(/'/g, "\\'")}'` : JSON.stringify(e.value);
    case "null":
      return d === "jinja" ? "none" : d === "ruby" ? "nil" : "null";
    case "name": {
      if (e.name.startsWith("./")) {
        if (lang === "xslt") return e.name.slice(2);
        losses.t1(`${lang}/xpath`, `relative XPath ${e.name} bridged as name`);
        return e.name.slice(2);
      }
      if (e.name.startsWith("../") || e.name.startsWith("@")) {
        if (d === "ruby" && e.name.startsWith("@")) return e.name; // @ivar
        if (lang === "xslt" && e.name.startsWith("@")) return e.name;
        if (lang === "handlebars" || lang === "mustache") return e.name;
        if (e.name.startsWith("../") && ctx.scopes.length <= 1) {
          losses.t1(`${lang}/context-path`,
            `parent-context path ${e.name} bridged as root name`);
          return self({ kind: "name", name: e.name.slice(3) });
        }
        return t2(`${lang}/context-path`,
          `context path ${e.name} has no ${cfg.name} equivalent`);
      }
      if (e.name === "this") {
        if (lang === "mustache" || lang === "xslt") return ".";
        if (lang === "handlebars" || d === "js" || d === "csharp") return "this";
        if (d === "php" || d === "smarty") return "$this";
        if (d === "ruby") return "self";
        return t2(`${lang}/this`, `"this" context has no ${cfg.name} equivalent`);
      }
      if (e.name.includes("::")) {
        if (d === "php" || d === "smarty" || d === "ruby") return e.name;
        return t2(`${lang}/static`, `static access ${e.name} cannot emit as ${cfg.name}`);
      }
      if (e.name.startsWith("#")) {
        if (lang === "thymeleaf") return e.name;
        return t2(`${lang}/utility`, `utility object ${e.name} cannot emit as ${cfg.name}`);
      }
      if (e.name.startsWith("/")) {
        if (lang === "xslt") return e.name;
        losses.t1(`${lang}/xpath`, `absolute XPath ${e.name} bridged as relative path`);
        return e.name.replace(/^\//, "").split("/").join(".");
      }
      if (d === "php" || d === "smarty" || d === "velocity" || d === "xpath")
        return `$${e.name}`;
      return e.name;
    }
    case "interp": {
      const parts = e.parts.map((p) => typeof p === "string" ? p : self(p));
      if (d === "js") {
        let out = "`";
        e.parts.forEach((p, i) => {
          out += i % 2 === 0 ? String(p).replace(/`/g, "\\`") : `\${${parts[i]}}`;
        });
        return out + "`";
      }
      if (d === "ruby") {
        let out = '"';
        e.parts.forEach((p, i) => {
          out += i % 2 === 0 ? String(p).replace(/"/g, '\\"') : `#{${parts[i]}}`;
        });
        return out + '"';
      }
      if (d === "xpath") {
        const segs = e.parts.map((p, i) =>
          i % 2 === 0 ? (p ? `'${String(p).replace(/'/g, "''")}'` : null)
            : parts[i]).filter(Boolean);
        return segs.length > 1 ? `concat(${segs.join(", ")})`
          : segs[0] ?? "''";
      }
      // other dialects: string concatenation
      const segs = e.parts.map((p, i) =>
        i % 2 === 0 ? (p ? JSON.stringify(p) : null) : `(${parts[i]})`)
        .filter(Boolean);
      const op = d === "php" || d === "smarty" ? " . "
        : d === "jinja" || d === "twig" || d === "nunjucks" ? " ~ " : " + ";
      return segs.length ? segs.join(op) : '""';
    }
    case "array":
      if (d === "php" || d === "smarty")
        return `[${e.items.map((x) => self(x)).join(", ")}]`;
      return `[${e.items.map((x) => self(x)).join(", ")}]`;
    case "map": {
      const entries = e.entries.map((en) => {
        const k = en.key.kind === "string" ? en.key.value : null;
        if (d === "php" || d === "smarty")
          return `${k !== null ? JSON.stringify(k) : self(en.key)} => ${self(en.value)}`;
        if (d === "ruby")
          return k !== null && /^[A-Za-z_]\w*$/.test(k)
            ? `${k}: ${self(en.value)}` : `${self(en.key)} => ${self(en.value)}`;
        return `${k !== null && /^[A-Za-z_$][\w$]*$/.test(k) && d !== "freemarker" && d !== "velocity" && d !== "jinja" && d !== "thymeleaf"
          ? k : JSON.stringify(k ?? self(en.key))}: ${self(en.value)}`;
      });
      return d === "php" || d === "smarty"
        ? `[${entries.join(", ")}]` : `{${entries.join(", ")}}`;
    }
    case "binary": {
      const op = e.op;
      if (op.startsWith("is:") || op.startsWith("is-not:")) {
        const test = op.split(":")[1]!;
        const neg = op.startsWith("is-not:");
        if (lang === "jinja" || lang === "twig" || lang === "nunjucks") {
          const spell: Record<string, Record<string, string>> = {
            jinja: { "same-as": "sameas", "divisible-by": "divisibleby" },
            twig: { "same-as": "same as", "divisible-by": "divisible by" },
            nunjucks: { "same-as": "sameas", "divisible-by": "divisibleby" },
          };
          const testName = spell[lang]?.[test] ?? test.replace(/-/g, " ");
          const needsArg = ["same-as", "divisible-by", "starts-with",
            "ends-with", "in", "eq", "equalto", "ne", "lt", "lessthan",
            "le", "gt", "greaterthan", "ge"].includes(test);
          const arg = !needsArg && e.right.kind === "bool" && e.right.value
            ? "" : ` ${self(e.right)}`;
          return `${self(e.left, 4)} is ${neg ? "not " : ""}${testName}${arg}`;
        }
        if (test === "defined" && lang === "freemarker")
          return neg ? `!(${self(e.left, 11)}??)` : `${self(e.left, 11)}??`;
        if (test === "defined") {
          const defined = d === "js"
            ? `typeof ${self(e.left)} !== "undefined"`
            : d === "php" || d === "smarty" ? `isset(${self(e.left)})`
            : d === "ruby" ? `defined?(${self(e.left)})`
            : d === "liquid" ? `${self(e.left)} != nil`
            : null;
          if (defined) {
            losses.t1(`${lang}/is-defined`,
              `"is defined" bridged as ${defined} in ${cfg.name}`);
            return neg ? `!(${defined})` : defined;
          }
        }
        return t2(`${lang}/is-${test}`,
          `test "is ${test}" has no ${cfg.name} equivalent`);
      }
      if (op === "matches" || op === "starts-with" || op === "ends-with" ||
          op === "has-some" || op === "has-every") {
        const L = () => self(e.left, 4), R = () => self(e.right, 5);
        if (lang === "twig")
          return op === "matches" ? `${L()} matches ${R()}`
            : op.startsWith("has-")
              ? `${L()} has ${op.slice(4)} ${R()}`
              : `${L()} ${op.replace("-", " ")} ${R()}`;
        if (op === "starts-with" || op === "ends-with") {
          const m = op === "starts-with" ? "startsWith" : "endsWith";
          const py = op === "starts-with" ? "startswith" : "endswith";
          if (lang === "jinja") {
            losses.t1(`${lang}/${op}`, `${op} bridged as string method ${py}()`);
            return `${self(e.left, 11)}.${py}(${self(e.right)})`;
          }
          if (d === "js") return `${self(e.left, 11)}.${m}(${self(e.right)})`;
          if (d === "php" || d === "smarty")
            return `${op === "starts-with" ? "str_starts_with" : "str_ends_with"}(${L()}, ${R()})`;
          if (d === "ruby")
            return `${self(e.left, 11)}.${op === "starts-with" ? "start_with?" : "end_with?"}(${self(e.right)})`;
          if (lang === "freemarker")
            return `${self(e.left, 11)}?${op.replace("-", "_")}(${self(e.right)})`;
          if (lang === "velocity" || d === "csharp")
            return `${self(e.left, 11)}.${m}(${self(e.right)})`;
          if (d === "xpath") return `${op}(${L()}, ${R()})`;
          if (lang === "thymeleaf") return `#strings.${m}(${L()}, ${R()})`;
          return t2(`${lang}/${op}`, `"${op}" has no ${cfg.name} equivalent`);
        }
        if (op === "matches") {
          if (d === "js") {
            losses.t1(`${lang}/matches`, "matches bridged as RegExp test");
            return `new RegExp(${R()}).test(${L()})`;
          }
          if (d === "php" || d === "smarty")
            return `preg_match(${R()}, ${L()})`;
          if (d === "ruby") return `${self(e.left, 11)}.match?(${self(e.right)})`;
          if (lang === "freemarker") return `${self(e.left, 11)}?matches(${self(e.right)})`;
          if (lang === "velocity" || d === "csharp")
            return `${self(e.left, 11)}.matches(${self(e.right)})`;
          if (d === "xpath") return `matches(${L()}, ${R()})`;
          return t2(`${lang}/matches`, `regex "matches" has no ${cfg.name} equivalent`);
        }
        const some = op === "has-some";
        if (d === "js")
          return `${self(e.left, 11)}.${some ? "some" : "every"}(${self(e.right)})`;
        if (lang === "freemarker") {
          losses.t1("freemarker/has-some",
            "has some/every bridged as ?filter size check");
          return some
            ? `${self(e.left, 11)}?filter(${self(e.right)})?size gt 0`
            : `${self(e.left, 11)}?filter(${self(e.right)})?size == ${self(e.left, 11)}?size`;
        }
        if (d === "php" || d === "smarty") {
          losses.t1(`${lang}/has-some`,
            "has some/every bridged as array_any/array_all (PHP 8.4)");
          return `${some ? "array_any" : "array_all"}(${L()}, ${R()})`;
        }
        return t2(`${lang}/${op}`,
          `"has ${some ? "some" : "every"}" with a predicate has no ${cfg.name} equivalent`);
      }
      if (lang === "twig" && (op === "&" || op === "|" || op === "^"))
        return `${self(e.left, 4)} b-${op === "&" ? "and" : op === "|" ? "or" : "xor"} ${self(e.right, 5)}`;
      if (op === ":") // slice, only valid inside index (handled there)
        return t2(`${lang}/slice`, "slice outside index position");
      const prec = PRECEDENCE[op] ?? 4;
      let spelling = op;
      if (d === "xpath" && op === "/") spelling = "div";
      if (d === "xpath" && op === "%") spelling = "mod";
      if (op === "&&") spelling = d === "jinja" || d === "twig" || d === "nunjucks" || d === "liquid" || d === "thymeleaf" || d === "xpath" ? "and" : "&&";
      if (op === "||") spelling = d === "jinja" || d === "twig" || d === "nunjucks" || d === "liquid" || d === "thymeleaf" || d === "xpath" ? "or" : "||";
      if (op === "~") {
        if (d === "liquid")
          return `${self(e.left, prec)} | append: ${self(e.right, prec + 1)}`;
        if (d === "php" || d === "smarty") spelling = ".";
        else if (d === "jinja" || d === "twig" || d === "nunjucks") spelling = "~";
        else spelling = "+";
      }
      if (op === "===" || op === "!==") {
        if (d !== "js") {
          losses.t1(`${lang}/strict-eq`,
            `strict equality ${op} bridged as ${op.slice(0, 2)} in ${cfg.name}`);
          spelling = op.slice(0, 2);
        }
      }
      if (op === "=" || op === "==") {
        spelling = d === "xpath" ? "=" : "==";
      }
      if (op === "in") {
        if (d === "jinja" || d === "twig" || d === "nunjucks") spelling = "in";
        else if (d === "liquid")
          return `${self(e.right, prec)} contains ${self(e.left, prec + 1)}`;
        else if (lang === "freemarker")
          return `${self(e.right, 11)}?seq_contains(${self(e.left)})`;
        else if (d === "js") spelling = "in";
        else if (d === "php" || d === "smarty")
          return `in_array(${self(e.left)}, ${self(e.right)})`;
        else if (d === "ruby") return `${self(e.right)}.include?(${self(e.left)})`;
        else return t2(`${lang}/in`, `"in" operator has no ${cfg.name} equivalent`);
      }
      if (op === "contains") {
        if (d === "liquid") spelling = "contains";
        else if (d === "jinja" || d === "twig" || d === "nunjucks")
          return `${self(e.right, prec)} in ${self(e.left, prec + 1)}`;
        else if (d === "js") return `${self(e.left)}.includes(${self(e.right)})`;
        else if (d === "ruby") return `${self(e.left)}.include?(${self(e.right)})`;
        else if (d === "php" || d === "smarty")
          return `str_contains(${self(e.left)}, ${self(e.right)})`;
        else if (d === "xpath") return `contains(${self(e.left)}, ${self(e.right)})`;
        else return t2(`${lang}/contains`, `"contains" has no ${cfg.name} equivalent`);
      }
      if ((op === "+" || op === "~") && d === "xpath" &&
          (e.left.kind === "string" || e.right.kind === "string" ||
           e.left.kind === "interp" || e.right.kind === "interp"))
        return `concat(${self(e.left)}, ${self(e.right)})`;
      if (op === "..") {
        if (d === "xpath") return `${self(e.left)} to ${self(e.right)}`;
        if (d === "thymeleaf")
          return `#numbers.sequence(${self(e.left)}, ${self(e.right)})`;
        if (d === "csharp")
          return `Enumerable.Range(${self(e.left)}, (${self(e.right)}) - (${self(e.left)}) + 1)`;
        if (d === "js")
          return `Array.from({ length: (${self(e.right)}) - (${self(e.left)}) + 1 }, (_, __k) => (${self(e.left)}) + __k)`;
        if (lang === "twig" || d === "ruby") spelling = "..";
        else if (lang === "liquid")
          return `(${self(e.left)}..${self(e.right)})`;
        else if (d === "jinja" || d === "nunjucks")
          return `range(${self(e.left)}, ${self(e.right)} + 1)`;
        else if (d === "php" || d === "smarty")
          return `range(${self(e.left)}, ${self(e.right)})`;
        else if (lang === "velocity")
          return `[${self(e.left)}..${self(e.right)}]`;
        else if (lang === "freemarker") spelling = "..";
        else return t2(`${lang}/range`, `range .. has no ${cfg.name} equivalent`);
      }
      if (op === "//") {
        if (d === "jinja" || d === "twig") spelling = "//";
        else if (d === "js") return `Math.floor(${self(e.left)} / ${self(e.right)})`;
        else if (d === "ruby") spelling = "/";
        else if (d === "php" || d === "smarty")
          return `intdiv(${self(e.left)}, ${self(e.right)})`;
        else if (lang === "freemarker")
          return `((${self(e.left)}) / (${self(e.right)}))?floor`;
        else if (lang === "nunjucks")
          return `((${self(e.left)}) / (${self(e.right)})) | round(0, "floor")`;
        else if (d === "xpath")
          return `${self(e.left, prec)} idiv ${self(e.right, prec + 1)}`;
        else if (d === "csharp") spelling = "/";
        else return t2(`${lang}/floor-div`, `floor division // has no ${cfg.name} equivalent`);
      }
      if (op === "**") {
        if (d === "php" || d === "smarty" || d === "js" || d === "ruby" ||
            d === "jinja" || d === "twig" || d === "nunjucks") spelling = "**";
        else return t2(`${lang}/pow`, `power ** has no ${cfg.name} equivalent`);
      }
      if (d === "liquid" && ["+", "-", "*", "/", "%"].includes(op)) {
        const filter = op === "+" ? (e.left.kind === "string" ||
            e.right.kind === "string" || e.left.kind === "interp" ||
            e.right.kind === "interp" ? "append" : "plus")
          : op === "-" ? "minus" : op === "*" ? "times"
          : op === "/" ? "divided_by" : "modulo";
        if (op === "/")
          losses.t1("liquid/divided_by",
            "division bridged as divided_by; liquid floors when the divisor is an integer");
        return `${self(e.left, prec)} | ${filter}: ${self(e.right, prec + 1)}`;
      }
      if (op === "??") {
        if (d === "liquid") {
          losses.t1("liquid/null-coalesce",
            "?? bridged as default filter, which also triggers on false/empty");
          return `${self(e.left, prec)} | default: ${self(e.right, prec + 1)}`;
        }
        if (d === "js" || d === "php" || d === "smarty" || d === "csharp" ||
            d === "twig") spelling = "??";
        else if (d === "jinja" || d === "nunjucks")
          return `(${self(e.left)} if ${self(e.left)} is defined and ${self(e.left)} is not none else ${self(e.right)})`;
        else return t2(`${lang}/null-coalesce`, `?? has no ${cfg.name} equivalent`);
      }
      if (op === "+=" || op === "-=")
        return `${self(e.left)} ${op} ${self(e.right)}`;
      const s = `${self(e.left, prec)} ${spelling} ${self(e.right, prec + 1)}`;
      return prec < parentPrec ? `(${s})` : s;
    }
    case "unary": {
      if (e.op === "-" && d === "liquid")
        return `${self(e.expr, 10)} | times: -1`;
      if (e.op === "!") {
        const word = d === "jinja" || d === "twig" || d === "nunjucks" ||
          d === "thymeleaf" || d === "xpath" || d === "liquid";
        return word ? `not ${self(e.expr, 10)}` : `!${self(e.expr, 10)}`;
      }
      if (e.op === "...") {
        if (d === "js" || d === "php" || d === "smarty")
          return `...${self(e.expr)}`;
        if (d === "ruby") return `*${self(e.expr)}`;
        return t2(`${lang}/spread`, `spread ... has no ${cfg.name} equivalent`);
      }
      return `${e.op}${self(e.expr, 10)}`;
    }
    case "call": {
      if (isCallTo(e, "$ternary")) {
        const [c, a, b] = e.args;
        if (d === "jinja")
          return `(${self(a!)} if ${self(c!)} else ${self(b!)})`;
        if (d === "liquid" || d === "mustache" || d === "handlebars")
          return t2(`${lang}/ternary`, `ternary has no ${cfg.name} equivalent`);
        return `(${self(c!)} ? ${self(a!)} : ${self(b!)})`;
      }
      if (isCallTo(e, "$elvis")) {
        const [a, b] = e.args;
        if (d === "twig" || d === "thymeleaf")
          return `(${self(a!)} ?: ${self(b!)})`;
        if (d === "js" || d === "php" || d === "smarty" || d === "csharp")
          return `(${self(a!)} ?? ${self(b!)})`;
        if (d === "jinja" || d === "nunjucks")
          return `(${self(a!)} if ${self(a!)} else ${self(b!)})`;
        return t2(`${lang}/elvis`, `elvis ?: has no ${cfg.name} equivalent`);
      }
      if (e.callee.kind === "name" && e.callee.name.startsWith("$filter:")) {
        const name = canonicalFilter(e.callee.name.slice(8));
        return filterExprStr(name, e.args[0]!, e.args.slice(1), ctx);
      }
      if (isCallTo(e, "$super")) {
        if (lang === "jinja" || lang === "nunjucks") return "super()";
        if (lang === "twig") return "parent()";
        if (lang === "smarty") return "$smarty.block.parent";
        if (lang === "blade") return "@parent";
        return t2(`${lang}/super`,
          `parent-block content (super/parent) has no ${ctx.cfg.name} equivalent`);
      }
      if (isCallTo(e, "$typeof")) {
        if (d === "js") return `typeof ${self(e.args[0]!)}`;
        return t2(`${lang}/typeof`, `typeof has no ${cfg.name} equivalent`);
      }
      if (isCallTo(e, "$new")) {
        const inner = e.args[0]!;
        if (d === "js" || d === "php" || d === "smarty" || d === "csharp")
          return `new ${self(inner)}`;
        return t2(`${lang}/new`, `"new" has no ${cfg.name} equivalent`);
      }
      if (e.callee.kind === "name" && e.callee.name.startsWith("$"))
        return t2(`${lang}/expr`, `unmodelled expression form ${e.callee.name}`);
      // callee name must not get a $ prefix in php/smarty/velocity
      let callee = e.callee.kind === "name" &&
          (d === "php" || d === "smarty" || d === "velocity" || d === "xpath")
        ? e.callee.name : self(e.callee, 11);
      if (d === "xpath")
        for (const [hyph, camel] of Object.entries(XPATH_FNS))
          if (callee === camel) callee = hyph;
      return `${callee}(${e.args.map((a) => self(a)).join(", ")})`;
    }
    case "member": {
      if (e.name.startsWith("@")) {
        if (lang === "smarty") return `${self(e.object, 11)}${e.name}`;
        if (lang === "xslt") return `${self(e.object, 11)}/${e.name}`;
        losses.t1(`${lang}/attr`, `attribute ${e.name} bridged as member access`);
        return `${self(e.object, 11)}.${e.name.slice(1)}`;
      }
      if (e.optional) {
        if (d === "js" || d === "csharp")
          return `${self(e.object, 11)}?.${e.name}`;
        if (d === "php" || d === "smarty")
          return `${self(e.object, 11)}?->${e.name}`;
        if (d === "ruby") return `${self(e.object, 11)}&.${e.name}`;
        if (d === "jinja" || d === "nunjucks" || d === "twig") {
          losses.t1(`${lang}/optional-chain`,
            "optional chaining bridged as a defined/not-none guard; the object expression is evaluated twice");
          const obj = self(e.object, 11);
          if (d === "twig")
            return `(${obj} is defined ? ${obj}.${e.name} : null)`;
          return d === "jinja"
            ? `(${obj}.${e.name} if ${obj} is defined and ${obj} is not none else none)`
            : `(${obj}.${e.name} if ${obj} is defined and ${obj} else null)`;
        }
        return t2(`${lang}/optional-chain`,
          `optional chaining ?. has no ${cfg.name} equivalent`);
      }
      const sep = d === "php" ? "->" : d === "xpath" ? "/" : ".";
      return `${self(e.object, 11)}${sep}${e.name}`;
    }
    case "index": {
      if (e.index.kind === "binary" && e.index.op === ":") {
        const lo = e.index.left.kind === "null" ? "" : self(e.index.left);
        const objStr = e.object.kind === "call" &&
          e.object.callee.kind === "name" &&
          e.object.callee.name.startsWith("$filter:")
          ? `(${self(e.object)})` : self(e.object, 11);
        const hi = e.index.right.kind === "binary"
          ? self((e.index.right as Extract<Expr, { kind: "binary" }>).left)
          : e.index.right.kind === "null" ? "" : self(e.index.right);
        const len = e.index.right.kind === "binary"
          ? self((e.index.right as Extract<Expr, { kind: "binary" }>).right)
          : hi ? `(${hi}) - (${lo || "0"})` : "";
        if (d === "jinja") return `${objStr}[${lo}:${hi}]`;
        if (lang === "twig")
          return `${objStr}|slice(${lo || "0"}${len ? `, ${len}` : ""})`;
        if (lang === "nunjucks")
          return `${objStr}|slice(${lo || "0"}${hi ? `, ${hi}` : ""})`;
        if (d === "liquid")
          return `${objStr} | slice: ${lo || "0"}${len ? `, ${len}` : ""}`;
        if (d === "js") return `${objStr}.slice(${lo || "0"}${hi ? `, ${hi}` : ""})`;
        if (d === "ruby") return `${self(e.object, 11)}[${lo || "0"}...${hi || "-1"}]`;
        return t2(`${lang}/slice`, `slice has no ${cfg.name} equivalent`);
      }
      return `${self(e.object, 11)}[${self(e.index)}]`;
    }
    case "lambda": {
      const params = e.params.map((p) =>
        p.variadic ? `...${p.name}` : p.name).join(", ");
      if (Array.isArray(e.body)) {
        // block lambda: only host-code dialects can carry statements;
        // hostStmts is the code-embed renderer below (function hoisting)
        const host = d === "js" ? "js" : d === "ruby" ? "ruby"
          : d === "csharp" ? "csharp" : null;
        if (!host || e.async && host !== "js")
          return t2(`${lang}/lambda`,
            `block lambda has no ${cfg.name} equivalent`);
        const inner = hostStmts(e.body, codeCtxFor(ctx), "  ",
          host === "ruby" ? "lambda" : "fn").join("\n");
        if (host === "js")
          return `${e.async ? "async " : ""}(${params}) => {\n${inner}\n}`;
        if (host === "ruby") return `->(${params}) { ${inner.replace(/\n\s*/g, "; ")} }`;
        return `(${e.params.map((p) => `dynamic ${p.name}`).join(", ")}) => {\n${inner}\n}`;
      }
      const body = self(e.body as Expr);
      if (lang === "twig")
        return e.params.length === 1 ? `${params} => ${body}`
          : `(${params}) => ${body}`;
      if (lang === "freemarker")
        return e.params.length === 1 ? `${params} -> ${body}`
          : `(${params}) -> ${body}`;
      if (d === "js") return `${e.async ? "async " : ""}(${params}) => ${body}`;
      if (d === "ruby") return `->(${params}) { ${body} }`;
      if (d === "php" || d === "smarty")
        return `fn(${params.split(", ").map((p) => p ? `$${p}` : p).join(", ")}) => ${body}`;
      if (d === "csharp")
        return `(${e.params.map((p) => `dynamic ${p.name}`).join(", ")}) => ${body}`;
      return t2(`${lang}/lambda`, `lambda has no ${cfg.name} equivalent`);
    }
    case "await":
      if (d === "js" || d === "csharp") return `await ${self(e.expr, 10)}`;
      return t2(`${lang}/await`, `await has no ${cfg.name} equivalent`);
    case "ternary":
      return self({ kind: "call", callee: { kind: "name", name: "$ternary" },
        args: [e.cond, e.then, e.else] });
    case "new": {
      const args = e.args.map((a) => self(a)).join(", ");
      if (d === "js" || d === "php" || d === "smarty" || d === "csharp")
        return `new ${e.callee.kind === "name" &&
          (d === "php" || d === "smarty") ? e.callee.name
          : self(e.callee, 11)}(${args})`;
      if (d === "ruby") return `${self(e.callee, 11)}.new(${args})`;
      return t2(`${lang}/new`,
        `"new" construction has no ${cfg.name} equivalent`);
    }
    case "native":
      if (e.lang === d || e.lang === lang) return e.source;
      return t2(`native/${e.lang}`,
        `native ${e.lang} expression cannot emit as ${cfg.name}: ${e.source.slice(0, 80)}`);
    default:
      return t2(`${lang}/expr`, `unmodelled expression form ${(e as Expr).kind}`);
  }
}

/** One filter application as an expression string in the target dialect. */
function filterExprStr(name0: string, input: Expr, argsIn: Expr[], ctx: EmitCtx): string {
  let name = name0;
  if (name.startsWith("@")) {
    ctx.losses.t1("smarty/array-modifier",
      `@${name.slice(1)} applies to the whole array; bridged as ${name.slice(1)}`);
    name = canonicalFilter(name.slice(1));
  }
  const { cfg, losses } = ctx;
  const lang = cfg.id;
  const self = (x: Expr) => exprStr(x, ctx);
  let args = argsIn;
  const inp = () => self(input);
  const strArg = (a: Expr | undefined): string | null =>
    a?.kind === "string" ? a.value : null;
  const kwArg = (key: string): Expr | undefined => {
    for (const a of args)
      if (a.kind === "map")
        for (const en of a.entries)
          if (en.key.kind === "string" && en.key.value === key)
            return en.value;
    return undefined;
  };
  const t1 = (construct: string, msg: string) =>
    losses.t1(`${lang}/${construct}`, msg);
  // ---- definable cross-dialect transforms (before spelling lookup) ----
  if (name === "escape" && args.length && lang !== "twig" &&
      !(args[0]?.kind === "string" && args[0].value === "html")) {
    losses.t2(`${lang}/escape-strategy`,
      `escape strategy ${args[0]?.kind === "string" ? args[0].value : "?"} has no ${cfg.name} equivalent`);
    return inp();
  }
  if (name === "date" && args[0]?.kind === "string") {
    const fmt = (args[0] as Extract<Expr, { kind: "string" }>).value;
    if (lang === "twig")
      args = [{ kind: "string", value: convertDateFormat(fmt, "php") },
        ...args.slice(1)];
    else if (lang === "freemarker") {
      // canonical strftime -> Java pattern for ?string(...)
      const java = fmt.replace(/%Y/g, "yyyy").replace(/%y/g, "yy")
        .replace(/%m/g, "MM").replace(/%d/g, "dd").replace(/%H/g, "HH")
        .replace(/%I/g, "hh").replace(/%M/g, "mm").replace(/%S/g, "ss")
        .replace(/%p/g, "a").replace(/%A/g, "EEEE").replace(/%a/g, "EEE")
        .replace(/%B/g, "MMMM").replace(/%b/g, "MMM");
      t1("filter-date", "date format converted strftime -> Java pattern");
      return `${inp()}?string(${JSON.stringify(java)})`;
    }
  }
  if (["plus", "minus", "times", "divided_by", "modulo"].includes(name) &&
      lang !== "liquid") {
    const arg = args[0] ? self(args[0]) : "0";
    if (name === "divided_by" && args[0]?.kind === "int" &&
        (lang === "jinja" || lang === "twig")) {
      t1("filter-divided_by",
        "liquid divided_by with an integer argument floors; bridged as //");
      return `((${inp()}) // (${arg}))`;
    }
    const op = name === "plus" ? "+" : name === "minus" ? "-"
      : name === "times" ? "*" : name === "divided_by" ? "/" : "%";
    return `((${inp()}) ${op} (${arg}))`;
  }
  if ((name === "at_least" || name === "at_most") && lang !== "liquid") {
    const arg = args[0] ? self(args[0]) : "0";
    const fn = name === "at_least" ? "max" : "min";
    if (lang === "jinja" || lang === "nunjucks")
      return `[${inp()}, ${arg}] | ${fn}`;
    if (lang === "twig" || cfg.dialect === "php")
      return `${fn}(${inp()}, ${arg})`;
    if (cfg.dialect === "js") return `Math.${fn}(${inp()}, ${arg})`;
    if (cfg.dialect === "ruby") return `[${inp()}, ${arg}].${fn}`;
    if (lang === "freemarker")
      return name === "at_least"
        ? `((${inp()}) > (${arg}) ? (${inp()}) : (${arg}))`
        : `((${inp()}) < (${arg}) ? (${inp()}) : (${arg}))`;
  }
  if ((name === "ceil" || name === "floor") && lang !== "liquid") {
    if (lang === "jinja" || lang === "nunjucks" || lang === "twig")
      return `${inp()} | round(0, "${name}")`;
    if (cfg.dialect === "js") return `Math.${name}(${inp()})`;
    if (cfg.dialect === "php") return `${name}(${inp()})`;
    if (cfg.dialect === "ruby") return `(${inp()}).${name}`;
    if (lang === "freemarker")
      return `${inp()}?${name === "ceil" ? "ceiling" : "floor"}`;
  }
  if (name === "sort_natural" && lang !== "liquid") {
    t1("filter-sort_natural",
      "sort_natural bridged as sort; natural/case-insensitive ordering differs");
    return filterExprStr("sort", input, args, ctx);
  }
  if (name === "truncatewords" && lang !== "liquid") {
    const n = args[0] ? self(args[0]) : "15";
    const ellipsis = args[1] ? self(args[1]) : '"..."';
    if (lang === "jinja" || lang === "nunjucks") {
      t1("filter-truncatewords",
        "truncatewords bridged as split/slice/join; ellipsis only when truncated");
      return `((${inp()}).split()[:${n}] | join(" ") ~ ` +
        `(${ellipsis} if (${inp()}).split() | length > ${n} else ""))`;
    }
    if (lang === "twig") {
      t1("filter-truncatewords",
        "truncatewords bridged as split/slice/join; ellipsis always appended");
      return `${inp()}|split(" ")|slice(0, ${n})|join(" ") ~ ${ellipsis}`;
    }
  }
  if (name === "append" || name === "prepend") {
    const arg = args[0] ? self(args[0]) : '""';
    if (lang === "liquid" || (lang === "smarty" && name === "append")) {
      // native spelling below
    } else if (lang === "smarty")
      return `(${arg}) | cat: (${inp()})`;
    else if (lang === "jinja" || lang === "twig" || lang === "nunjucks")
      return name === "append" ? `((${inp()}) ~ (${arg}))`
        : `((${arg}) ~ (${inp()}))`;
    else if (cfg.dialect === "php")
      return name === "append" ? `((${inp()}) . (${arg}))`
        : `((${arg}) . (${inp()}))`;
    else if (lang === "xslt")
      return name === "append" ? `concat(${inp()}, ${arg})`
        : `concat(${arg}, ${inp()})`;
    else if (lang !== "handlebars" && lang !== "mustache")
      return name === "append" ? `((${inp()}) + (${arg}))`
        : `((${arg}) + (${inp()}))`;
  }
  if (name === "strip_newlines" && lang !== "liquid")
    return filterExprStr("replace", input,
      [{ kind: "string", value: "\n" }, { kind: "string", value: "" }], ctx);
  if (name === "remove" && lang !== "liquid")
    return filterExprStr("replace", input,
      [args[0]!, { kind: "string", value: "" }], ctx);
  if ((name === "remove_first" || name === "replace_first") &&
      lang !== "liquid") {
    const repl: Expr = name === "remove_first"
      ? { kind: "string", value: "" } : args[1]!;
    if (lang === "jinja" || lang === "nunjucks")
      return filterExprStr("replace", input,
        [args[0]!, repl, { kind: "int", value: 1 }], ctx);
    if (lang === "freemarker")
      return `${inp()}?replace(${self(args[0]!)}, ${self(repl)}, "f")`;
  }
  if (name === "where" || name === "selectattr" || name === "rejectattr") {
    // liquid where: 'prop', value  <->  jinja selectattr('prop', ...)
    const prop = strArg(args[0]);
    if (lang === "liquid" && name !== "where") {
      const test = strArg(args[1]);
      if (prop && (args.length === 1 || test === "equalto" || test === "eq"))
        return `${inp()} | where: ${JSON.stringify(prop)}, ` +
          `${args[2] ? self(args[2]) : name === "rejectattr" ? "false" : "true"}`;
    } else if ((lang === "jinja" || lang === "nunjucks") && name === "where") {
      if (prop) {
        t1("filter-where",
          "where bridged as selectattr; result is a generator, not a list");
        return args[1] && !(args[1].kind === "bool" && args[1].value)
          ? `${inp()} | selectattr(${JSON.stringify(prop)}, "equalto", ${self(args[1])})`
          : `${inp()} | selectattr(${JSON.stringify(prop)})`;
      }
    } else if (lang === "twig" && prop && /^[A-Za-z_]\w*$/.test(prop)) {
      const val = name === "where" ? args[1]
        : args[2] ?? { kind: "bool", value: name !== "rejectattr" } as Expr;
      return `${inp()}|filter(x => x.${prop} == ${self(val!)})`;
    }
  }
  if (name === "map") {
    const prop = strArg(args[0]) ?? strArg(kwArg("attribute"));
    if (prop) {
      if (lang === "jinja")
        return `${inp()} | map(attribute=${JSON.stringify(prop)})`;
      if (lang === "liquid")
        return `${inp()} | map: ${JSON.stringify(prop)}`;
      if (lang === "twig" && /^[A-Za-z_]\w*$/.test(prop))
        return `${inp()}|map(x => x.${prop})`;
      if (cfg.dialect === "js" && /^[A-Za-z_$][\w$]*$/.test(prop))
        return `(${inp()}).map(x => x.${prop})`;
    }
  }
  if (name === "sort" && args.length) {
    const prop = strArg(args[0]) ?? strArg(kwArg("attribute"));
    const reverse = kwArg("reverse");
    if (prop) {
      if (lang === "jinja")
        return `${inp()} | sort(attribute=${JSON.stringify(prop)}` +
          `${reverse ? `, reverse=${self(reverse)}` : ""})`;
      if (lang === "liquid")
        return `${inp()} | sort: ${JSON.stringify(prop)}` +
          `${reverse?.kind === "bool" && reverse.value ? " | reverse" : ""}`;
      if (lang === "nunjucks")
        return `${inp()} | sort(${reverse ? self(reverse) : "false"}, false, ${JSON.stringify(prop)})`;
      if (lang === "twig" && /^[A-Za-z_]\w*$/.test(prop))
        return `${inp()}|sort((a, b) => a.${prop} <=> b.${prop})`;
    }
  }
  if (name === "compact" && lang !== "liquid") {
    if (lang === "jinja" || lang === "nunjucks")
      return `${inp()} | select`;
    if (lang === "twig") return `${inp()}|filter(x => x)`;
  }
  if (name === "concat" && lang !== "liquid" && lang !== "twig") {
    const arg = args[0] ? self(args[0]) : "[]";
    if (cfg.dialect === "php") return `array_merge(${inp()}, ${arg})`;
    if (cfg.dialect === "js") return `[...(${inp()}), ...(${arg})]`;
    if (lang !== "handlebars" && lang !== "mustache")
      return `(${inp()}) + (${arg})`;
  }
  if (name === "split" && (lang === "jinja" || lang === "nunjucks")) {
    t1("filter-split", "split filter bridged as string split method");
    return `(${inp()}).split(${args[0] ? self(args[0]) : '","'})`;
  }
  if (name === "wordcount" &&
      lang !== "jinja" && lang !== "nunjucks" && lang !== "smarty") {
    t1("filter-wordcount",
      "wordcount bridged as split-on-space size; runs of whitespace differ");
    if (lang === "liquid") return `${inp()} | split: " " | size`;
    if (lang === "twig") return `${inp()}|split(" ")|length`;
    if (lang === "freemarker") return `${inp()}?word_list?size`;
  }
  if (name === "has_content") {
    t1("filter-has_content",
      "has_content bridged as defined-and-truthy; empty collections differ");
    if (lang === "jinja") return `(${inp()} is defined and ${inp()})`;
    if (lang === "twig")
      return `(${inp()} is defined and ${inp()} is not empty)`;
    if (lang === "nunjucks") return `(${inp()} is defined and ${inp()})`;
    if (lang === "liquid") return `(${inp()} != nil and ${inp()} != empty)`;
  }
  if (name === "string" && args.length === 2 && lang !== "freemarker") {
    // freemarker boolean ?string("yes", "no")
    if (lang === "jinja")
      return `(${self(args[0]!)} if ${inp()} else ${self(args[1]!)})`;
    if (lang !== "liquid" && lang !== "mustache" && lang !== "handlebars")
      return `(${inp()} ? ${self(args[0]!)} : ${self(args[1]!)})`;
  }
  if (name === "slice" || name === "slice_range") {
    const a = args[0] ? self(args[0]) : "0";
    const b = args[1] ? self(args[1]) : null;
    if (lang === "jinja")
      return name === "slice"
        ? `(${inp()})[${a}:${b ? `${a} + ${b}` : ""}]`
        : `(${inp()})[${a}:${b ?? ""}]`;
    if (lang === "nunjucks")
      return `${inp()} | slice(${a}${b
        ? name === "slice" ? `, ${a} + ${b}` : `, ${b}` : ""})`;
    if (lang === "liquid")
      return `${inp()} | slice: ${a}${b
        ? name === "slice" ? `, ${b}` : `, (${b}) - (${a})` : ""}`;
    if (lang === "twig")
      return `${inp()}|slice(${a}${b
        ? name === "slice" ? `, ${b}` : `, (${b}) - (${a})` : ""})`;
    if (lang === "freemarker")
      return `${inp()}?substring(${a}${b
        ? name === "slice" ? `, ${a} + ${b}` : `, ${b}` : ""})`;
  }
  if (name === "slice_parts" && lang !== "jinja") {
    if (lang === "twig" || lang === "nunjucks") {
      if (args[1]) t1("filter-slice",
        "jinja slice fill value dropped in batch bridge");
      return `${inp()} | batch(${args[0] ? self(args[0]) : "1"})`;
    }
  }
  if (name === "join" && kwArg("attribute") && lang === "liquid") {
    const prop = strArg(kwArg("attribute"));
    if (prop)
      return `${inp()} | map: ${JSON.stringify(prop)} | join: ` +
        `${args[0] && args[0].kind !== "map" ? self(args[0]) : '", "'}`;
  }
  if (name === "default" && args[1] && lang === "liquid") {
    t1("filter-default",
      "default(boolean) bridged as liquid default, which also triggers on empty");
    args = [args[0]!];
  }
  const spelling = FILTER_SPELLING[lang]?.[name];
  if (spelling) {
    const argStr = (a: Expr): string => {
      if (a.kind === "map" && a.entries.length === 1 &&
          a.entries[0]!.key.kind === "string" &&
          (lang === "jinja" || lang === "twig" || lang === "nunjucks"))
        return `${(a.entries[0]!.key as Extract<Expr, { kind: "string" }>).value}` +
          `${lang === "twig" ? ": " : "="}${self(a.entries[0]!.value)}`;
      return self(a);
    };
    const renderedArgs = args.map(argStr);
    if (lang === "liquid" || lang === "smarty")
      return `${self(input)} | ${spelling}${args.length ? `: ${renderedArgs.join(", ")}` : ""}`;
    if (lang === "freemarker")
      return `${self(input)}?${spelling}${args.length ? `(${renderedArgs.join(", ")})` : ""}`;
    return `${self(input)} | ${spelling}${args.length ? `(${renderedArgs.join(", ")})` : ""}`;
  }
  // code dialects: known filters become calls/methods
  const a = args.map(self);
  const inpStr = self(input);
  const js: Record<string, string> = {
    upper: `${inpStr}.toUpperCase()`, lower: `${inpStr}.toLowerCase()`,
    length: `${inpStr}.length`, join: `${inpStr}.join(${a[0] ?? '", "'})`,
    trim: `${inpStr}.trim()`, first: `${inpStr}[0]`, last: `${inpStr}[${inpStr}.length - 1]`,
    reverse: `[...${inpStr}].reverse()`, sort: `[...${inpStr}].sort()`,
    keys: `Object.keys(${inpStr})`, json: `JSON.stringify(${inpStr})`,
    default: `(${inpStr} ?? ${a[0] ?? '""'})`, replace: `${inpStr}.replaceAll(${a[0]}, ${a[1]})`,
    abs: `Math.abs(${inpStr})`, round: `Math.round(${inpStr})`,
    int: `parseInt(${inpStr})`, float: `parseFloat(${inpStr})`,
    string: `String(${inpStr})`, urlencode: `encodeURIComponent(${inpStr})`,
    capitalize: `(${inpStr}.charAt(0).toUpperCase() + ${inpStr}.slice(1))`,
  };
  const ruby: Record<string, string> = {
    upper: `${inpStr}.upcase`, lower: `${inpStr}.downcase`, length: `${inpStr}.length`,
    join: `${inpStr}.join(${a[0] ?? '", "'})`, trim: `${inpStr}.strip`,
    first: `${inpStr}.first`, last: `${inpStr}.last`, reverse: `${inpStr}.reverse`,
    sort: `${inpStr}.sort`, keys: `${inpStr}.keys`, json: `${inpStr}.to_json`,
    default: `(${inpStr} || ${a[0] ?? '""'})`, replace: `${inpStr}.gsub(${a[0]}, ${a[1]})`,
    abs: `${inpStr}.abs`, round: `${inpStr}.round`, int: `${inpStr}.to_i`,
    float: `${inpStr}.to_f`, string: `${inpStr}.to_s`, capitalize: `${inpStr}.capitalize`,
    title: `${inpStr}.titleize`, urlencode: `ERB::Util.url_encode(${inpStr})`,
    date: `${inpStr}.strftime(${a[0] ?? '"%Y-%m-%d"'})`,
  };
  const php: Record<string, string> = {
    upper: `strtoupper(${inpStr})`, lower: `strtolower(${inpStr})`,
    length: `count(${inpStr})`, join: `implode(${a[0] ?? '", "'}, ${inpStr})`,
    trim: `trim(${inpStr})`, first: `${inpStr}[0]`, json: `json_encode(${inpStr})`,
    default: `(${inpStr} ?? ${a[0] ?? '""'})`,
    replace: `str_replace(${a[0]}, ${a[1]}, ${inpStr})`, abs: `abs(${inpStr})`,
    round: `round(${inpStr})`, int: `(int) ${inpStr}`, float: `(float) ${inpStr}`,
    capitalize: `ucfirst(${inpStr})`, title: `ucwords(${inpStr})`,
    urlencode: `urlencode(${inpStr})`, keys: `array_keys(${inpStr})`,
    reverse: `array_reverse(${inpStr})`, date: `date(${a[0] ?? '"Y-m-d"'}, ${inpStr})`,
  };
  const csharp: Record<string, string> = {
    upper: `${inpStr}.ToUpper()`, lower: `${inpStr}.ToLower()`,
    length: `${inpStr}.Length`, join: `string.Join(${a[0] ?? '", "'}, ${inpStr})`,
    trim: `${inpStr}.Trim()`, json: `JsonSerializer.Serialize(${inpStr})`,
    default: `(${inpStr} ?? ${a[0] ?? '""'})`,
    replace: `${inpStr}.Replace(${a[0]}, ${a[1]})`, abs: `Math.Abs(${inpStr})`,
    round: `Math.Round(${inpStr})`, capitalize: `${inpStr}`,
  };
  const velocity: Record<string, string> = {
    upper: `${inpStr}.toUpperCase()`, lower: `${inpStr}.toLowerCase()`,
    length: `${inpStr}.size()`, trim: `${inpStr}.trim()`,
    replace: `${inpStr}.replace(${a[0]}, ${a[1]})`,
    default: `(${inpStr} ? ${inpStr} : ${a[0] ?? '""'})`,
  };
  const thymeleaf: Record<string, string> = {
    upper: `#strings.toUpperCase(${inpStr})`, lower: `#strings.toLowerCase(${inpStr})`,
    length: `#lists.size(${inpStr})`, join: `#strings.listJoin(${inpStr}, ${a[0] ?? '", "'})`,
    trim: `#strings.trim(${inpStr})`, capitalize: `#strings.capitalize(${inpStr})`,
    default: `(${inpStr} ?: ${a[0] ?? "''"})`,
    replace: `#strings.replace(${inpStr}, ${a[0]}, ${a[1]})`,
    date: `#dates.format(${inpStr}, ${a[0] ?? "'yyyy-MM-dd'"})`,
    round: `#numbers.formatDecimal(${inpStr}, 1, ${a[0] ?? "2"})`,
    json: `${inpStr}`,
  };
  const xpath: Record<string, string> = {
    length: `count(${inpStr})`, upper: `upper-case(${inpStr})`,
    lower: `lower-case(${inpStr})`, trim: `normalize-space(${inpStr})`,
    replace: `replace(${inpStr}, ${a[0]}, ${a[1]})`, abs: `abs(${inpStr})`,
    round: `round(${inpStr})`, string: `string(${inpStr})`,
    join: `string-join(${inpStr}, ${a[0] ?? '", "'})`,
    default: `(${inpStr}, ${a[0] ?? "''"})[1]`,
  };
  const table = cfg.dialect === "js" ? js
    : cfg.dialect === "ruby" ? ruby
    : cfg.dialect === "php" ? php
    : cfg.dialect === "csharp" ? csharp
    : lang === "velocity" ? velocity
    : lang === "thymeleaf" ? thymeleaf
    : lang === "xslt" ? xpath
    : null;
  if (table && name in table) {
    if (name === "date")
      losses.t1(`${lang}/filter-date`,
        "date filter format string is dialect-specific; verify the format");
    return table[name]!;
  }
  if (lang === "handlebars") {
    // helper call form; only meaningful as a whole output, handled there.
    // Nested: subexpression.
    return `(${name} ${inpStr}${a.length ? " " + a.join(" ") : ""})`;
  }
  losses.t2(`${lang}/filter-${name}`,
    `filter "${name}" has no ${cfg.name} equivalent`);
  return `/* slop T2 filter ${name} */`;
}

/** Output node -> inner expression string with filters applied. */
function outputInner(node: Extract<TplNode, { kind: "output" }>, ctx: EmitCtx): string {
  let s = exprStr(node.expr, ctx);
  for (const f of node.filters ?? []) {
    if (ESCAPE_FILTERS.has(f.name) && !f.args.length) continue; // folded
    // re-wrap through filterExprStr using a synthetic input marker:
    // build by string substitution is unsafe; instead fold via Expr call
    const wrapped: Expr = { kind: "call",
      callee: { kind: "name", name: `$filter:${f.name}` },
      args: [{ kind: "native", source: s, lang: ctx.cfg.dialect }, ...f.args] };
    s = filterExprStr(f.name,
      { kind: "native", source: s, lang: ctx.cfg.dialect }, f.args, ctx);
    void wrapped;
  }
  return s;
}

// ------------------------------------------------------------- segment scan
type Seg = {
  type: "text" | "tag";
  text: string;          // literal text, or tag content (trimmed of markers)
  flavor: string;        // tag flavor: output/raw/comment/stmt/...
  raw: string;           // whole raw tag incl. delimiters
  trimLeft?: "all" | "spaces";   // whitespace-control marker before tag
  trimRight?: "all" | "spaces" | "newline"; // marker after tag
};

type Delim = { open: string; close: string; flavor: string;
  /** opener itself slurps preceding whitespace (EJS <%_) */
  trimLeft?: boolean };

/** Split source into text/tag segments. Close delimiter search skips
 *  quoted strings. Whitespace-control markers (- ~ _ adjacent to the
 *  delimiters) are detected, stripped from content, and applied to the
 *  neighbouring text segments. */
function scanTags(src: string, delims: Delim[]): Seg[] {
  const segs: Seg[] = [];
  let i = 0;
  const pushText = (t: string) => {
    if (t) segs.push({ type: "text", text: t, flavor: "", raw: t });
  };
  while (i < src.length) {
    let best = -1; let bestDelim: Delim | null = null;
    for (const d of delims) {
      const at = src.indexOf(d.open, i);
      if (at >= 0 && (best < 0 || at < best ||
          (at === best && d.open.length > bestDelim!.open.length))) {
        best = at; bestDelim = d;
      }
    }
    if (best < 0 || !bestDelim) { pushText(src.slice(i)); break; }
    pushText(src.slice(i, best));
    const d = bestDelim;
    let j = best + d.open.length;
    let content = "";
    let closed = false;
    while (j < src.length) {
      if (src.startsWith(d.close, j)) { closed = true; break; }
      const c = src[j]!;
      if (c === '"' || c === "'" || c === "`") {
        // quoted string inside tag: copy verbatim (close delim may appear)
        let k = j + 1;
        while (k < src.length && src[k] !== c) { if (src[k] === "\\") k++; k++; }
        content += src.slice(j, Math.min(k + 1, src.length));
        j = k + 1;
        continue;
      }
      content += c; j++;
    }
    if (!closed) throw new Error(`unclosed tag ${d.open} ... ${d.close}`);
    const raw = src.slice(best, j + d.close.length);
    let trimLeft: Seg["trimLeft"] = d.trimLeft ? "all" : undefined;
    let trimRight: Seg["trimRight"];
    if (/^[-~_]/.test(content) && d.flavor !== "comment") {
      // Twig ~ trims spaces/tabs but not newlines; - and _ trim all
      trimLeft = content[0] === "~" &&
        (d.flavor === "output" || d.flavor === "stmt") ? "spaces" : "all";
      content = content.slice(1);
    }
    if (/[-~_]$/.test(content) && d.flavor !== "comment") {
      const marker = content[content.length - 1]!;
      // EJS/ERB -%> trims one following newline; _%> slurps all
      trimRight = marker === "~" &&
          (d.flavor === "output" || d.flavor === "stmt") ? "spaces"
        : marker === "-" && d.open.startsWith("<%") ? "newline" : "all";
      content = content.slice(0, -1);
    }
    segs.push({ type: "tag", text: content, flavor: d.flavor, raw,
      trimLeft, trimRight });
    i = j + d.close.length;
  }
  // apply whitespace control to neighbouring text
  for (let k = 0; k < segs.length; k++) {
    const s = segs[k]!;
    if (s.type !== "tag") continue;
    if (s.trimLeft) {
      const prev = segs[k - 1];
      if (prev?.type === "text")
        prev.text = prev.text.replace(
          s.trimLeft === "spaces" ? /[ \t]+$/ : /\s+$/, "");
    }
    if (s.trimRight) {
      const next = segs[k + 1];
      if (next?.type === "text")
        next.text = next.text.replace(
          s.trimRight === "spaces" ? /^[ \t]+/
            : s.trimRight === "newline" ? /^[ \t]*\r?\n/ : /^\s+/, "");
    }
  }
  return segs.filter((s) => s.type !== "text" || s.text.length > 0);
}

/** Mustache/handlebars standalone-line removal: a section/comment/
 *  partial/delimiter tag alone on a line removes the line's whitespace
 *  and trailing newline. Returns segments with text adjusted. */
function standalone(segs: Seg[], isStandalone: (s: Seg) => boolean,
                    losses: Losses, lang: string): Seg[] {
  for (let k = 0; k < segs.length; k++) {
    const s = segs[k]!;
    if (s.type !== "tag" || !isStandalone(s)) continue;
    const prev = segs[k - 1], next = segs[k + 1];
    const prevText = prev?.type === "text" ? prev.text : "";
    const nextText = next?.type === "text" ? next.text : "";
    // standalone = only whitespace before on the line (start of source
    // or after a newline) and only whitespace + newline (or EOF) after
    const lineStart = !prev ||
      (prev.type === "text" &&
        (/\n[ \t]*$/.test(prevText) ||
         (k === 1 && /^[ \t]*$/.test(prevText))));
    const m = next && next.type === "text"
      ? /^[ \t]*(\r?\n)/.exec(nextText) ??
        (k + 1 === segs.length - 1 ? /^[ \t]*$/.exec(nextText) : null)
      : !next ? [""] as unknown as RegExpExecArray : null;
    if (lineStart && m) {
      if (prev?.type === "text")
        prev.text = prev.text.replace(/[ \t]*$/, "");
      if (next?.type === "text") next.text = next.text.slice(m[0].length);
      if (s.flavor === "partial" && /[ \t]/.test(prevText.slice(prevText.lastIndexOf("\n") + 1)))
        losses.t1(`${lang}/partial-indent`,
          "indented standalone partial: partial content indentation not modelled");
    }
  }
  return segs.filter((s) => s.type !== "text" || s.text.length > 0);
}

// ------------------------------------------------------------- tree builder
class SegParser {
  pos = 0;
  constructor(public segs: Seg[], public lang: string,
              public handle: (seg: Seg, p: SegParser) => TplNode | null) {}
  peek(): Seg | undefined { return this.segs[this.pos]; }
  next(): Seg { return this.segs[this.pos++]!; }
  /** Parse nodes until a tag for which isStop(seg) (not consumed) or EOF. */
  parseUntil(isStop: (seg: Seg) => boolean): TplNode[] {
    const nodes: TplNode[] = [];
    while (this.pos < this.segs.length) {
      const seg = this.segs[this.pos]!;
      if (seg.type === "tag" && isStop(seg)) break;
      this.pos++;
      if (seg.type === "text") { nodes.push({ kind: "text", text: seg.text }); continue; }
      const node = this.handle(seg, this);
      if (node) nodes.push(node);
    }
    return nodes;
  }
  /** Consume the expected stop tag or throw (unclosed block). */
  expectStop(isStop: (seg: Seg) => boolean, what: string): Seg {
    const seg = this.peek();
    if (!seg || seg.type !== "tag" || !isStop(seg))
      throw new Error(`${this.lang}: unclosed ${what} (expected closing tag)`);
    return this.next();
  }
}

const tagWord = (seg: Seg): string =>
  seg.text.trim().split(/[\s(]/)[0] ?? "";
const tagRest = (seg: Seg): string =>
  seg.text.trim().slice(tagWord(seg).length).trim();

/** Output node from an expression source, folding escape/raw filters. */
function outputNode(src: string, dialect: string, defaultEscaped: boolean,
                    losses: Losses): TplNode {
  const { expr, filters } = splitFilters(liftExpr(src, dialect, losses));
  let escaped = defaultEscaped;
  const kept: TplFilter[] = [];
  for (const f of filters) {
    if (f.name === "escape" &&
        (!f.args.length ||
         (f.args[0]?.kind === "string" && f.args[0].value === "html")))
      escaped = true;
    else if (f.name === "raw" && !f.args.length) escaped = false;
    else kept.push(f);
  }
  // super()/parent() return already-safe markup: canonical escaped=true
  if (expr.kind === "call" && expr.callee.kind === "name" &&
      expr.callee.name === "$super")
    escaped = true;
  return { kind: "output", expr, escaped,
    filters: kept.length ? kept : undefined };
}

/** Parse "name, key in iter" / "key, value in iter" for-headers. */
function parseForHeader(rest: string, dialect: string, losses: Losses):
    { name?: string; keyName?: string; iter: Expr } {
  const m = /^([A-Za-z_$][\w$]*)\s*(?:,\s*([A-Za-z_$][\w$]*))?\s+(?:in|of)\s+([\s\S]+)$/
    .exec(rest.trim());
  if (!m) throw new Error(`bad for header: ${rest}`);
  // twig/jinja: "key, value in map" — first is key when two names given
  // in brace-tag dialects; pug/vue/svelte use "value, key". Caller fixes.
  return { name: m[2] ?? m[1], keyName: m[2] ? m[1] : undefined,
    iter: liftExpr(m[3]!, dialect, losses) };
}

function parseParams(src: string, dialect: string, losses: Losses): Param[] {
  const s = src.trim().replace(/^\(|\)$/g, "").trim();
  if (!s) return [];
  return splitTopLevel(s, ",").map((part) => {
    const eq = part.indexOf("=");
    if (eq > 0)
      return { name: part.slice(0, eq).trim().replace(/^\$/, ""),
        default: liftExpr(part.slice(eq + 1), dialect, losses) };
    return { name: part.trim().replace(/^\$/, "") };
  });
}

/** Split on a separator at bracket depth 0, respecting quotes. */
function splitTopLevel(src: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0, cur = "", quote = "";
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quote) {
      cur += c;
      if (c === "\\") { cur += src[i + 1] ?? ""; i++; }
      else if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { quote = c; cur += c; continue; }
    if ("([{".includes(c)) depth++;
    if (")]}".includes(c)) depth--;
    if (c === sep && depth === 0) { out.push(cur); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

const unquote = (s: string): string => {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) ||
      (t.startsWith("'") && t.endsWith("'")))
    return t.slice(1, -1);
  return t;
};

/** include/extends path: quoted string or bare name. */
function parsePathArg(rest: string): { path: string; rest: string } {
  const s = rest.trim();
  const m = /^"([^"]*)"|^'([^']*)'|^([^\s,)]+)/.exec(s);
  if (!m) return { path: s, rest: "" };
  return { path: m[1] ?? m[2] ?? m[3]!, rest: s.slice(m[0].length).trim() };
}

/** Keyword args: k=v, k: v, "k": v separated by commas/spaces. */
function parseKwArgs(src: string, dialect: string, losses: Losses):
    Record<string, Expr> {
  const out: Record<string, Expr> = {};
  let s = src.trim().replace(/^with\s+/, "").replace(/^,/, "").trim();
  if (s.startsWith("{") && s.endsWith("}")) s = s.slice(1, -1).trim();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1).trim();
  if (!s) return out;
  for (const part of splitTopLevel(s, ",")) {
    const m = /^["']?([A-Za-z_$][\w$-]*)["']?\s*[:=]\s*([\s\S]+)$/.exec(part);
    if (m) out[m[1]!] = liftExpr(m[2]!, dialect, losses);
    else losses.t1(`${dialect}/include-args`,
      `include argument kept unmodelled: ${part.slice(0, 60)}`);
  }
  return out;
}

// ------------------------------------------- brace-tag family lift
// jinja / twig / nunjucks / liquid: {{ output }} {% stmt %} {# comment #}
function liftBraceTag(src: string, cfg: Cfg, losses: Losses): TplNode[] {
  const lang = cfg.id;
  const segs = scanTags(src, [
    { open: "{#", close: "#}", flavor: "comment" },
    { open: "{{", close: "}}", flavor: "output" },
    { open: "{%", close: "%}", flavor: "stmt" },
  ]);
  const isStmt = (seg: Seg, words: string[]) =>
    seg.flavor === "stmt" && words.includes(tagWord(seg));
  let captureSeq = 0;
  const cycleVars = new Map<string, string>();
  /** Capture a whole block verbatim (raw node) to its matching end tag. */
  const captureRaw = (seg: Seg, p: SegParser, word: string): TplNode => {
    const endWord = `end${word}`;
    let source = seg.raw;
    let depth = 1;
    while (p.peek() && depth > 0) {
      const s2 = p.next();
      source += s2.raw;
      if (s2.type === "tag" && s2.flavor === "stmt") {
        if (tagWord(s2) === word) depth++;
        if (tagWord(s2) === endWord) depth--;
      }
    }
    if (depth > 0) throw new Error(`${lang}: unclosed ${word} block`);
    losses.t1(`${lang}/${word}`, `{% ${word} %} block kept raw (unmodelled)`);
    return { kind: "raw", lang, source };
  };
  const parseBlockBody = (p: SegParser, word: string): TplNode[] => {
    const body = p.parseUntil((s2) => isStmt(s2, [`end${word}`]));
    p.expectStop((s2) => isStmt(s2, [`end${word}`]), `${word} block`);
    return body;
  };
  /** Force output escaping on/off throughout a body (autoescape blocks). */
  const setEscaped = (nodes: TplNode[], escaped: boolean): TplNode[] =>
    nodes.map((n): TplNode => {
      switch (n.kind) {
        case "output": return { ...n, escaped };
        case "if": return { ...n,
          branches: n.branches.map((b) => ({ ...b, body: setEscaped(b.body, escaped) })),
          else: n.else ? setEscaped(n.else, escaped) : undefined };
        case "for": return { ...n, body: setEscaped(n.body, escaped),
          else: n.else ? setEscaped(n.else, escaped) : undefined };
        case "while": case "section": case "block": case "macro":
        case "fragment":
          return { ...n, body: setEscaped(n.body, escaped) } as TplNode;
        case "set":
          return n.body ? { ...n, body: setEscaped(n.body, escaped) } : n;
        default: return n;
      }
    });
  /** Liquid for/tablerow params + jinja for-if -> iter transform / wrap. */
  const forParams = (header: string): {
    header: string; wrap?: (body: TplNode[]) => TplNode[];
    iterSuffix: (iter: Expr) => Expr;
  } => {
    let h = header.trim();
    let wrap: ((body: TplNode[]) => TplNode[]) | undefined;
    // jinja/twig: for x in items if cond (filtered iteration)
    const ifM = /^(.*\S)\s+if\s+([\s\S]+)$/.exec(h);
    if (lang !== "liquid" && ifM && /\bin\b/.test(ifM[1]!)) {
      const cond = liftExpr(ifM[2]!, cfg.dialect, losses);
      losses.t1(`${lang}/for-if`,
        "filtered iteration bridged as if inside the loop; loop metadata counts unfiltered items");
      wrap = (body) => [{ kind: "if", branches: [{ cond, body }] }];
      h = ifM[1]!;
    }
    let limit: Expr | undefined, offset: Expr | undefined, reversed = false;
    if (lang === "liquid") {
      const paramRe = /\s+(limit|offset):\s*([^\s]+)|\s+(reversed)\b/g;
      let m2: RegExpExecArray | null;
      let stripped = h;
      const found: string[] = [];
      while ((m2 = paramRe.exec(h))) {
        found.push(m2[0].trim());
        if (m2[1] === "limit") limit = liftExpr(m2[2]!, "liquid", losses);
        else if (m2[1] === "offset") offset = liftExpr(m2[2]!, "liquid", losses);
        else reversed = true;
      }
      if (found.length) {
        stripped = h.replace(paramRe, "").trim();
        losses.t1("liquid/for-params",
          `for parameters (${found.join(" ")}) bridged as slice/reverse on the iterable`);
        h = stripped;
      }
    }
    const iterSuffix = (iter: Expr): Expr => {
      let e = iter;
      if (reversed)
        e = { kind: "call", callee: { kind: "name", name: "$filter:reverse" },
          args: [e] };
      if (limit || offset) {
        const lo: Expr = offset ?? { kind: "int", value: 0 };
        const hi: Expr = limit
          ? (offset
              ? { kind: "binary", op: "+", left: offset, right: limit }
              : limit)
          : { kind: "null" };
        e = { kind: "index", object: e,
          index: { kind: "binary", op: ":", left: lo,
            right: limit
              ? { kind: "binary", op: ":", left: hi, right: limit }
              : hi } };
      }
      return e;
    };
    return { header: h, wrap, iterSuffix };
  };


  /** include/render/extends argument: path or fallback list, modifiers
   *  (ignore missing / with context / without context / only), args. */
  const parseInclude = (restIn: string): TplNode => {
    let rest = restIn.trim();
    const args: Record<string, Expr> = {};
    let path: string;
    if (rest.startsWith("[") || rest.startsWith("(")) {
      const close = rest.startsWith("[") ? "]" : ")";
      const end = rest.indexOf(close);
      const inner = end > 0 ? rest.slice(1, end) : rest.slice(1);
      const paths = splitTopLevel(inner, ",").map(unquote).filter(Boolean);
      path = paths[0] ?? "";
      if (paths.length > 1)
        args.$fallbacks = { kind: "array",
          items: paths.slice(1).map((x) => ({ kind: "string" as const, value: x })) };
      rest = end > 0 ? rest.slice(end + 1).trim() : "";
    } else {
      const parsed = parsePathArg(rest);
      path = parsed.path;
      rest = parsed.rest;
    }
    // modifiers anywhere in the tail
    const mod = (re: RegExp, key: string, value: Expr) => {
      if (re.test(rest)) { args[key] = value; rest = rest.replace(re, " ").trim(); }
    };
    mod(/\bignore\s+missing\b/, "$ignoreMissing", { kind: "bool", value: true });
    mod(/\bwithout\s+context\b/, "$withContext", { kind: "bool", value: false });
    mod(/\bwith\s+context\b/, "$withContext", { kind: "bool", value: true });
    mod(/\bonly\s*$/, "$only", { kind: "bool", value: true });
    if (rest && lang === "liquid") {
      // {% include/render 'card' with product [as item] [, k: v] %}
      // {% render 'card' for products [as product] [, k: v] %}
      const m = /^(with|for)\s+([\s\S]+?)(?:\s+as\s+([A-Za-z_]\w*))?\s*(?:,\s*([\s\S]+))?$/
        .exec(rest);
      if (m) {
        const base = (path.split("/").pop() ?? path)
          .replace(/\.[^.]*$/, "").replace(/-/g, "_");
        const varName = m[3] ?? base;
        if (m[4]) Object.assign(args, parseKwArgs(m[4], cfg.dialect, losses));
        const inc: TplNode = { kind: "include", path,
          args: Object.keys(args).length ? args : undefined };
        losses.t1("liquid/include-with",
          `include ${m[1]} bridged as ${m[1] === "for" ? "a for loop" : "an assignment"} binding ${varName}; render scope isolation differs`);
        if (m[1] === "for")
          return { kind: "for", name: varName,
            iter: liftExpr(m[2]!, "liquid", losses), body: [inc] };
        return { kind: "fragment", body: [
          { kind: "set", name: varName,
            expr: liftExpr(m[2]!, "liquid", losses) }, inc] };
      }
    }
    if (rest)
      Object.assign(args, parseKwArgs(rest, cfg.dialect, losses));
    return { kind: "include", path,
      args: Object.keys(args).length ? args : undefined };
  };
  const handle = (seg: Seg, p: SegParser): TplNode | null => {
    if (seg.flavor === "comment")
      return { kind: "comment", text: seg.text.trim() };
    if (seg.flavor === "output") {
      if (lang === "liquid") {
        // liquid output: expr | filter: args — splitFilters via dialect
        return outputNode(seg.text, "liquid", cfg.escaped, losses);
      }
      return outputNode(seg.text, cfg.dialect, cfg.escaped, losses);
    }
    const word = tagWord(seg);
    const rest = tagRest(seg);
    switch (word) {
      case "if": case "unless": {
        const branches: { cond: Expr; body: TplNode[] }[] = [];
        let condSrc = rest;
        if (word === "unless") condSrc = `not (${rest})`;
        let body = p.parseUntil((s) =>
          isStmt(s, ["elif", "elseif", "elsif", "else", "endif", "endunless"]));
        branches.push({ cond: liftExpr(condSrc, cfg.dialect, losses), body });
        let elseBody: TplNode[] | undefined;
        for (;;) {
          const stop = p.expectStop((s) =>
            isStmt(s, ["elif", "elseif", "elsif", "else", "endif", "endunless"]),
            "if block");
          const w = tagWord(stop);
          if (w === "elif" || w === "elseif" || w === "elsif") {
            body = p.parseUntil((s) =>
              isStmt(s, ["elif", "elseif", "elsif", "else", "endif", "endunless"]));
            branches.push({ cond: liftExpr(tagRest(stop), cfg.dialect, losses), body });
            continue;
          }
          if (w === "else") {
            elseBody = p.parseUntil((s) => isStmt(s, ["endif", "endunless"]));
            p.expectStop((s) => isStmt(s, ["endif", "endunless"]), "if block");
          }
          break;
        }
        return { kind: "if", branches, else: elseBody };
      }
      case "for": {
        if (/\brecursive\s*$/.test(rest.trim()))
          return captureRaw(seg, p, "for");
        const fp = forParams(rest);
        const { name, keyName, iter } = parseForHeader(fp.header, cfg.dialect, losses);
        let body = p.parseUntil((s2) => isStmt(s2, ["else", "endfor"]));
        if (fp.wrap) body = fp.wrap(body);
        let elseBody: TplNode[] | undefined;
        const stop = p.expectStop((s2) => isStmt(s2, ["else", "endfor"]), "for block");
        if (tagWord(stop) === "else") {
          elseBody = p.parseUntil((s2) => isStmt(s2, ["endfor"]));
          p.expectStop((s2) => isStmt(s2, ["endfor"]), "for block");
        }
        return { kind: "for", name, keyName, iter: fp.iterSuffix(iter),
          body, else: elseBody };
      }
      case "set": case "assign": {
        // {% set x | upper %}...{% endset %} filtered capture
        const filterM = /^([A-Za-z_$][\w$]*)\s*\|\s*([\s\S]+)$/.exec(rest.trim());
        if (filterM && !rest.includes("=")) {
          const body = parseBlockBody(p, "set");
          const tmp = `__slop_capture_${++captureSeq}`;
          const out = outputNode(`${tmp} | ${filterM[2]!.trim()}`,
            cfg.dialect, cfg.escaped, losses);
          losses.t1(`${lang}/set-filter`,
            "filtered capture bridged via a temporary capture variable");
          return { kind: "fragment", body: [
            { kind: "set", name: tmp, body },
            ...(out.kind === "output"
              ? [{ kind: "set", name: filterM[1]!,
                  expr: (out.filters ?? []).reduce<Expr>((acc, f) => ({
                    kind: "call",
                    callee: { kind: "name", name: `$filter:${f.name}` },
                    args: [acc, ...f.args] }), out.expr) } as TplNode]
              : [out]),
          ] };
        }
        const eq = rest.indexOf("=");
        if (eq > 0 && !rest.slice(0, eq).includes("(") &&
            !/^(==|>=|<=|!=)/.test(rest.slice(eq))) {
          const lhs = rest.slice(0, eq).trim();
          const rhs = liftExpr(rest.slice(eq + 1), cfg.dialect, losses);
          if (lhs.includes(",")) {
            // tuple unpack: {% set a, b = pair %}
            const names = lhs.split(",").map((x) => x.trim()).filter(Boolean);
            losses.t1(`${lang}/set-unpack`,
              "tuple unpack bridged as indexed assignments");
            return { kind: "fragment", body: names.map((nm, idx) => ({
              kind: "set" as const, name: nm,
              expr: rhs.kind === "array" && rhs.items[idx]
                ? rhs.items[idx]!
                : { kind: "index" as const, object: rhs,
                    index: { kind: "int" as const, value: idx } },
            })) };
          }
          if (lhs.includes("."))
            losses.t1(`${lang}/set-attr`,
              `attribute assignment {% set ${lhs} %} has no equivalent in most template formats`);
          return { kind: "set", name: lhs, expr: rhs };
        }
        // block set / capture-style: {% set x %}...{% endset %}
        const body = parseBlockBody(p, "set");
        return { kind: "set", name: rest.trim(), body };
      }
      case "capture": {
        const body = p.parseUntil((s) => isStmt(s, ["endcapture"]));
        p.expectStop((s) => isStmt(s, ["endcapture"]), "capture block");
        return { kind: "set", name: rest.trim(), body };
      }
      case "include": case "render": {
        if (word === "render")
          losses.t1("liquid/render",
            "render has isolated scope (no access to caller variables); bridged as include");
        return parseInclude(rest);
      }
      case "extends": {
        const inc = parseInclude(rest);
        if (inc.kind === "include" && inc.args?.$fallbacks)
          losses.t1(`${lang}/extends-list`,
            "extends fallback list bridged as first existing template name only");
        return { kind: "extends",
          path: inc.kind === "include" ? inc.path : rest };
      }
      case "block": {
        const parts = rest.trim().split(/\s+/);
        const name = parts[0]!;
        if (parts.length > 1)
          losses.t1(`${lang}/block-modifiers`,
            `block modifiers (${parts.slice(1).join(" ")}) dropped`);
        const body = parseBlockBody(p, "block");
        return { kind: "block", name, body };
      }
      case "macro": {
        const m = /^([A-Za-z_$][\w$]*)\s*\(([\s\S]*)\)$/.exec(rest);
        if (!m) throw new Error(`${lang}: bad macro header: ${rest}`);
        const body = p.parseUntil((s) => isStmt(s, ["endmacro"]));
        p.expectStop((s) => isStmt(s, ["endmacro"]), "macro");
        return { kind: "macro", name: m[1]!,
          params: parseParams(m[2]!, cfg.dialect, losses), body };
      }
      case "raw": {
        // raw block: everything until endraw is literal text. Segments
        // were already split, so re-join raw segment text.
        let text = "";
        while (p.peek()) {
          const s = p.next();
          if (s.type === "tag" && isStmt(s, ["endraw"])) break;
          text += s.raw;
          if (!p.peek()) throw new Error(`${lang}: unclosed raw block`);
        }
        return { kind: "text", text };
      }
      case "comment": {
        // liquid {% comment %}...{% endcomment %}
        let text = "";
        while (p.peek()) {
          const s = p.next();
          if (s.type === "tag" && isStmt(s, ["endcomment"])) break;
          text += s.raw;
          if (!p.peek()) throw new Error(`${lang}: unclosed comment block`);
        }
        return { kind: "comment", text: text.trim() };
      }
      case "case": case "when": {
        // liquid case/when -> if/elif chain on equality
        if (word === "when") throw new Error(`${lang}: when outside case`);
        const subject = rest;
        const branches: { cond: Expr; body: TplNode[] }[] = [];
        // skip until first when/else
        p.parseUntil((s) => isStmt(s, ["when", "else", "endcase"]));
        let elseBody: TplNode[] | undefined;
        for (;;) {
          const stop = p.expectStop((s) => isStmt(s, ["when", "else", "endcase"]), "case");
          const w = tagWord(stop);
          if (w === "endcase") break;
          const body = p.parseUntil((s) => isStmt(s, ["when", "else", "endcase"]));
          if (w === "when") {
            const vals = splitTopLevel(tagRest(stop).replace(/\s+or\s+/g, ","), ",");
            const conds = vals.map((v) =>
              liftExpr(`${subject} == ${v}`, cfg.dialect, losses));
            branches.push({
              cond: conds.reduce((a, b) =>
                ({ kind: "binary", op: "||", left: a, right: b }) as Expr),
              body });
          } else elseBody = body;
        }
        return { kind: "if", branches, else: elseBody };
      }
      case "tablerow": {
        // liquid tablerow -> table/for bridge; tablerowloop -> loop
        const colsM = /\bcols:\s*(\d+)/.exec(rest);
        const cols = colsM ? parseInt(colsM[1]!, 10) : 0;
        const header = rest.replace(/\bcols:\s*\d+/, "").trim();
        const fp = forParams(header);
        const { name, iter } = parseForHeader(fp.header, "liquid", losses);
        let body = parseBlockBody(p, "tablerow");
        body = mapNodeExprs(body, (e) => mapExpr(e, (x) =>
          x.kind === "member" && x.object.kind === "name" &&
          x.object.name === "tablerowloop"
            ? { kind: "member", object: { kind: "name", name: "loop" },
                name: x.name === "col" ? "index" : x.name }
            : null));
        losses.t1("liquid/tablerow",
          "tablerow bridged as table + for loop; row/cell classes and empty-collection table differ");
        const loopMeta = (meta: string): Expr =>
          ({ kind: "member", object: { kind: "name", name: "loop" }, name: meta });
        const cellBody: TplNode[] = [
          { kind: "text", text: "<td>" }, ...body, { kind: "text", text: "</td>" },
          ...(cols ? [{ kind: "if", branches: [{
            cond: { kind: "binary", op: "&&",
              left: { kind: "binary", op: "==",
                left: { kind: "binary", op: "%",
                  left: loopMeta("index"), right: { kind: "int", value: cols } },
                right: { kind: "int", value: 0 } },
              right: { kind: "unary", op: "!", expr: loopMeta("last") } } as Expr,
            body: [{ kind: "text", text: "</tr><tr>" } as TplNode] }] } as TplNode] : []),
        ];
        return { kind: "fragment", body: [
          { kind: "text", text: "<table><tr>" },
          { kind: "for", name, iter: fp.iterSuffix(iter), body: cellBody },
          { kind: "text", text: "</tr></table>" },
        ] };
      }
      case "break": case "continue":
        return { kind: word };
      case "cycle": {
        // {% cycle 'a', 'b' %} / {% cycle group: 'a', 'b' %} -> counter
        const groupM = /^([A-Za-z_][\w-]*)\s*:\s*([\s\S]+)$/.exec(rest.trim());
        const sig = rest.trim();
        if (!cycleVars.has(sig))
          cycleVars.set(sig, `__slop_cycle_${cycleVars.size + 1}`);
        const counter = cycleVars.get(sig)!;
        const values = splitTopLevel(groupM ? groupM[2]! : rest, ",")
          .map((v) => liftExpr(v.trim(), cfg.dialect, losses));
        losses.t1(`${lang}/cycle`,
          "cycle bridged as an explicit counter variable; counter scope/reset semantics differ");
        const bump: Expr = { kind: "binary", op: "+",
          left: { kind: "call",
            callee: { kind: "name", name: "$filter:default" },
            args: [{ kind: "name", name: counter },
                   { kind: "int", value: -1 }] },
          right: { kind: "int", value: 1 } };
        return { kind: "fragment", body: [
          { kind: "set", name: counter, expr: bump },
          { kind: "output", escaped: cfg.escaped,
            expr: { kind: "index",
              object: { kind: "array", items: values },
              index: { kind: "binary", op: "%",
                left: { kind: "name", name: counter },
                right: { kind: "int", value: values.length } } } },
        ] };
      }
      case "increment": case "decrement": {
        const name = rest.trim();
        const counter = `__slop_${word}_${name.replace(/[^\w]/g, "_")}`;
        losses.t1(`${lang}/${word}`,
          `${word} bridged as an explicit counter variable independent of {% assign ${name} %}`);
        const start = word === "increment" ? -1 : 0;
        return { kind: "fragment", body: [
          { kind: "set", name: counter,
            expr: { kind: "binary", op: word === "increment" ? "+" : "-",
              left: { kind: "call",
                callee: { kind: "name", name: "$filter:default" },
                args: [{ kind: "name", name: counter },
                       { kind: "int", value: start }] },
              right: { kind: "int", value: 1 } } },
          { kind: "output", escaped: cfg.escaped,
            expr: { kind: "name", name: counter } },
        ] };
      }
      case "form": case "paginate": {
        const body = parseBlockBody(p, word);
        losses.t1(`${lang}/${word}`,
          word === "form"
            ? "Shopify form tag bridged as a plain <form>; form type/action/attributes dropped"
            : "paginate bridged as rendering the full collection; pagination controls dropped");
        return word === "form"
          ? { kind: "fragment", body: [
              { kind: "text", text: "<form>" }, ...body,
              { kind: "text", text: "</form>" }] }
          : { kind: "fragment", body };
      }
      case "section": case "sections": {
        const parsed = parsePathArg(rest.trim());
        losses.t1(`${lang}/${word}`,
          `Shopify ${word} bridged as include of the section template`);
        return { kind: "include", path: parsed.path };
      }
      case "layout": {
        const parsed = parsePathArg(rest.trim());
        losses.t1(`${lang}/layout`,
          "Shopify layout bridged as template inheritance (extends)");
        return { kind: "extends", path: parsed.path };
      }
      case "style": case "javascript": case "schema": {
        let text = "";
        const endWord = `end${word}`;
        while (p.peek()) {
          const s2 = p.next();
          if (s2.type === "tag" && isStmt(s2, [endWord])) break;
          text += s2.raw;
          if (!p.peek()) throw new Error(`${lang}: unclosed ${word} block`);
        }
        losses.t1(`${lang}/${word}`,
          word === "schema"
            ? "section schema (settings JSON) dropped; it has no rendering"
            : `{% ${word} %} bridged as a literal <${word === "style" ? "style" : "script"}> element`);
        if (word === "schema") return { kind: "comment", text: `schema: ${text.trim().slice(0, 80)}` };
        const tag = word === "style" ? "style" : "script";
        return { kind: "text", text: `<${tag}>${text}</${tag}>` };
      }
      case "cache": {
        const body = parseBlockBody(p, "cache");
        losses.t1(`${lang}/cache`,
          "cache block bridged as its body; caching/TTL dropped (output unchanged)");
        return { kind: "fragment", body };
      }
      case "autoescape": {
        const body = parseBlockBody(p, "autoescape");
        const arg = rest.trim().replace(/^["']|["']$/g, "");
        const escaped = !/^(false|off|none)$/i.test(arg);
        if (arg && !/^(true|false|html|off|none)$/i.test(arg))
          losses.t1(`${lang}/autoescape`,
            `autoescape strategy "${arg}" bridged as HTML escaping`);
        return { kind: "fragment", body: setEscaped(body, escaped) };
      }
      case "with": {
        const body = parseBlockBody(p, "with");
        const sets: TplNode[] = [];
        const arg = rest.trim();
        if (arg) {
          const only = /\bonly\s*$/.test(arg);
          const cleaned = arg.replace(/\bonly\s*$/, "").trim();
          const kw = cleaned.startsWith("{")
            ? parseKwArgs(cleaned, cfg.dialect, losses)
            : Object.fromEntries(splitTopLevel(cleaned, ",").map((part) => {
                const eq = part.indexOf("=");
                return eq > 0
                  ? [part.slice(0, eq).trim(),
                     liftExpr(part.slice(eq + 1), cfg.dialect, losses)]
                  : [part.trim(), { kind: "name", name: part.trim() } as Expr];
              }));
          for (const [k, v] of Object.entries(kw))
            sets.push({ kind: "set", name: k, expr: v });
          if (only)
            losses.t1(`${lang}/with-only`,
              "with-only isolated scope bridged as assignments; outer variables remain visible");
        }
        losses.t1(`${lang}/with`,
          "with-block bridged as assignments; variables leak past the block and are not restored");
        return { kind: "fragment", body: [...sets, ...body] };
      }
      case "filter": case "apply": {
        const body = parseBlockBody(p, word);
        const tmp = `__slop_capture_${++captureSeq}`;
        const out = outputNode(`${tmp} | ${rest.trim()}`,
          cfg.dialect, cfg.escaped, losses);
        losses.t1(`${lang}/${word}`,
          `{% ${word} %} block bridged via a temporary capture variable`);
        return { kind: "fragment", body: [
          { kind: "set", name: tmp, body }, out] };
      }
      case "embed": {
        const inc = parseInclude(rest);
        const body = parseBlockBody(p, "embed");
        const blocksOnly = body.filter((n) => n.kind === "block");
        losses.t1(`${lang}/embed`,
          "embed bridged as include plus its block overrides rendered in place" +
          (blocksOnly.length !== body.length
            ? "; non-block embed content dropped" : ""));
        return { kind: "fragment", body: [inc, ...blocksOnly] };
      }
      case "spaceless": {
        const body = parseBlockBody(p, "spaceless");
        const squeeze = (nodes: TplNode[]): TplNode[] => nodes.map((n) =>
          n.kind === "text"
            ? { ...n, text: n.text.replace(/>\s+</g, "><") }
            : n.kind === "fragment" ? { ...n, body: squeeze(n.body) } : n);
        losses.t1(`${lang}/spaceless`,
          "spaceless bridged by collapsing whitespace between literal tags only");
        return { kind: "fragment", body: squeeze(body) };
      }
      case "sandbox": {
        const body = parseBlockBody(p, "sandbox");
        losses.t1(`${lang}/sandbox`,
          "sandbox restrictions dropped; body rendered unsandboxed");
        return { kind: "fragment", body };
      }
      case "verbatim": {
        let text = "";
        while (p.peek()) {
          const s2 = p.next();
          if (s2.type === "tag" && isStmt(s2, ["endverbatim"])) break;
          text += s2.raw;
          if (!p.peek()) throw new Error(`${lang}: unclosed verbatim block`);
        }
        return { kind: "text", text };
      }
      case "trans": case "blocktrans": {
        // {% trans %}text{% endtrans %} or {% trans "text" %}
        if (rest && /^["']/.test(rest.trim()))
          return { kind: "output",
            expr: liftExpr(rest.trim(), cfg.dialect, losses),
            escaped: cfg.escaped };
        const body = parseBlockBody(p, word);
        losses.t1(`${lang}/${word}`,
          "translation block bridged as its source text; no catalogue lookup");
        return { kind: "fragment", body };
      }
      case "call":
        return captureRaw(seg, p, "call");
      case "import": {
        const m = /^(['"])([^'"]+)\1\s+as\s+([A-Za-z_$][\w$]*)\s*(with\s+context|without\s+context)?$/
          .exec(rest.trim()) ??
          /^(_self)\s+as\s+([A-Za-z_$][\w$]*)\s*(with\s+context|without\s+context)?$/
            .exec(rest.trim());
        if (!m) {
          losses.t1(`${lang}/import`, `{% import ${rest} %} kept as raw (unmodelled form)`);
          return { kind: "raw", lang, source: seg.raw };
        }
        const selfForm = m[1] === "_self";
        const path = selfForm ? "_self" : m[2]!;
        const alias = selfForm ? m[2]! : m[3]!;
        const wc = selfForm ? m[3] : m[4];
        return { kind: "import", path, alias,
          ...(wc ? { withContext: wc.startsWith("with ") } : {}) };
      }
      case "from": {
        const m = /^(['"])([^'"]+)\1\s+import\s+([\s\S]+)$/.exec(rest.trim());
        if (!m) {
          losses.t1(`${lang}/from`, `{% from ${rest} %} kept as raw (unmodelled form)`);
          return { kind: "raw", lang, source: seg.raw };
        }
        let namesSrc = m[3]!.trim();
        let withContext: boolean | undefined;
        const wcM = /\s+(with\s+context|without\s+context)$/.exec(namesSrc);
        if (wcM) {
          withContext = wcM[1]!.startsWith("with ");
          namesSrc = namesSrc.slice(0, wcM.index).trim();
        }
        const names = splitTopLevel(namesSrc, ",").map((part) => {
          const nm = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/
            .exec(part.trim());
          return nm ? { name: nm[1]!, alias: nm[2] } : { name: part.trim() };
        });
        return { kind: "import", path: m[2]!, names,
          ...(withContext !== undefined ? { withContext } : {}) };
      }
      case "do": {
        losses.t1(`${lang}/do`,
          "{% do %} bridged as assignment to a throwaway variable; side effect preserved");
        return { kind: "set", name: "__slop_do",
          expr: liftExpr(rest, cfg.dialect, losses) };
      }
      case "flush": case "deprecated": case "debug": {
        losses.t1(`${lang}/${word}`,
          word === "flush" ? "{% flush %} dropped (output flushing only)"
          : word === "deprecated" ? "{% deprecated %} notice dropped"
          : "{% debug %} context dump dropped");
        return { kind: "comment", text: `${word} ${rest}`.trim() };
      }
      case "use": {
        losses.t1(`${lang}/use`, `{% use %} kept as raw (block reuse is unmodelled)`);
        return { kind: "raw", lang, source: seg.raw };
      }
      default:
        if (/^end/.test(word))
          throw new Error(`${lang}: unexpected {% ${word} %} with no open block`);
        losses.t1(`${lang}/tag-${word}`,
          `unknown tag {% ${word} %} kept as raw (unmodelled)`);
        return { kind: "raw", lang, source: seg.raw };
    }
  };
  const parser = new SegParser(segs, lang, handle);
  return parser.parseUntil(() => false);
}

// ------------------------------------------- mustache / handlebars lift
/** Mustache path -> Expr. Dotted names are context lookups. */
function pathExpr(path: string): Expr {
  const p = path.trim();
  if (p === "." || p === "this") return { kind: "name", name: "this" };
  const parent = /^((?:\.\.\/)+)([\s\S]*)$/.exec(p);
  if (parent) {
    const parts = parent[2]!.split(".").filter(Boolean);
    let e: Expr = { kind: "name",
      name: parent[1]! + (parts[0] ?? "") };
    for (const part of parts.slice(1))
      e = { kind: "member", object: e, name: part };
    return e;
  }
  if (p.startsWith("@")) {
    const parts = p.split(".");
    let e: Expr = { kind: "name", name: parts[0]! };
    for (const part of parts.slice(1))
      e = { kind: "member", object: e, name: part };
    return e;
  }
  const parts = p.split(/[./]/).filter(Boolean)
    .map((x) => x.replace(/^\[|\]$/g, ""));
  let e: Expr = { kind: "name", name: parts[0] ?? "this" };
  for (const part of parts.slice(1))
    e = /^\d+$/.test(part)
      ? { kind: "index", object: e, index: { kind: "int", value: parseInt(part) } }
      : { kind: "member", object: e, name: part };
  return e;
}

/** Handlebars helper invocation: name arg arg k=v (subexpr). */
function handlebarsCall(src: string, losses: Losses): Expr | null {
  const toks = lexExpr(src, null);
  // split into top-level argument strings by re-lexing positions is
  // complex; instead token-walk: first ident is helper, rest are args
  // parsed as primaries with the expr parser in sequence.
  const p = new ExprParser(toks, "handlebars", {});
  const first = p.peek();
  if (first.kind !== "ident") return null;
  const name = p.next().value;
  if (p.is(".") || p.is("/")) return null; // dotted path, not a helper
  const args: Expr[] = [];
  const hash: { key: Expr; value: Expr }[] = [];
  while (!p.eof()) {
    if (p.peek().kind === "ident" && p.peek(1).value === "=") {
      const k = p.next().value; p.next();
      hash.push({ key: { kind: "string", value: k }, value: p.parsePostfix() });
    } else if (p.is("(")) {
      p.next();
      const inner = handlebarsCallFrom(p, losses);
      p.expect(")");
      args.push(inner);
    } else {
      args.push(handlebarsArg(p));
    }
  }
  if (hash.length)
    args.push({ kind: "map", entries: hash });
  if (!args.length) return null; // plain path, not a call
  if (name === "lookup" && args.length === 2)
    return { kind: "index", object: args[0]!, index: args[1]! };
  return { kind: "call", callee: { kind: "name", name }, args };
}

function handlebarsArg(p: ExprParser): Expr {
  const t = p.peek();
  if (t.kind === "str" || t.kind === "num") return p.parsePostfix();
  if (t.value === "-") return p.parseUnary();
  // path with ../, @, [segment], this, dotted
  let path = "";
  while (!p.eof()) {
    const tok = p.peek();
    if (tok.kind === "ident" || tok.value === "." || tok.value === "/" ||
        tok.value === "@" || tok.value === "-" ||
        tok.value === "[" || tok.value === "]" || tok.kind === "num") {
      // stop before hash key=value handled by caller: ident followed by =
      if (path && tok.kind === "ident" && p.peek(1).value === "=") break;
      path += p.next().value;
      // a path ends when next token cannot continue it
      const n = p.peek();
      if (!(n.value === "." || n.value === "/" || n.value === "]" ||
            (n.kind === "ident" && /[./\[@]$/.test(path)) ||
            (n.kind === "num" && /[./]$/.test(path))))
        break;
    } else break;
  }
  if (!path) return p.parsePostfix();
  return pathExpr(path.replace(/-/g, "-"));
}

function handlebarsCallFrom(p: ExprParser, losses: Losses): Expr {
  const first = p.peek();
  if (first.kind !== "ident") return p.parsePostfix();
  const name = p.next().value;
  const args: Expr[] = [];
  while (!p.eof() && !p.is(")")) {
    if (p.is("(")) {
      p.next(); args.push(handlebarsCallFrom(p, losses)); p.expect(")");
    } else args.push(handlebarsArg(p));
  }
  if (!args.length) return pathExpr(name);
  return { kind: "call", callee: { kind: "name", name }, args };
}

/** Split on whitespace at bracket depth 0, respecting quotes. */
function splitWsTop(src: string): string[] {
  const out: string[] = [];
  let depth = 0, cur = "", quote = "";
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quote) {
      cur += c;
      if (c === "\\") { cur += src[i + 1] ?? ""; i++; }
      else if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if ("([{".includes(c)) depth++;
    if (")]}".includes(c)) depth--;
    if (/\s/.test(c) && depth === 0) {
      if (cur) out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

/** Handlebars argument value: literal, subexpression or path. */
function hbValue(src: string, losses: Losses): Expr {
  const t = src.trim();
  if (/^["']/.test(t)) return { kind: "string", value: unquote(t) };
  if (/^-?\d+$/.test(t)) return { kind: "int", value: parseInt(t, 10) };
  if (/^-?\d*\.\d+$/.test(t)) return { kind: "float", value: parseFloat(t) };
  if (t === "true" || t === "false") return { kind: "bool", value: t === "true" };
  if (t === "null" || t === "undefined") return { kind: "null" };
  if (t.startsWith("(") && t.endsWith(")")) {
    const call = safeHbCall(t.slice(1, -1), losses);
    if (call) return call;
  }
  return pathExpr(t);
}

function liftMustacheLike(src: string, cfg: Cfg, losses: Losses): TplNode[] {
  const lang = cfg.id;
  const hb = lang === "handlebars";
  const inlinePartials = new Set<string>();
  // mustache delimiter change {{=<% %>=}}: re-scan with new delimiters
  let delims: Delim[] = hb
    ? [{ open: "{{!--", close: "--}}", flavor: "comment" },
       { open: "{{{{", close: "}}}}", flavor: "rawblock" },
       { open: "{{{", close: "}}}", flavor: "raw-output" },
       { open: "{{", close: "}}", flavor: "tag" }]
    : [{ open: "{{{", close: "}}}", flavor: "raw-output" },
       { open: "{{", close: "}}", flavor: "tag" }];
  let segs = scanTags(src, delims);
  if (!hb) {
    const dc = segs.find((s) => s.type === "tag" && s.text.trim().startsWith("="));
    if (dc) {
      const m = /^=\s*(\S+)\s+(\S+)\s*=$/.exec(dc.text.trim());
      if (m) {
        losses.t1("mustache/delimiters",
          `custom delimiters ${m[1]} ${m[2]} bridged to standard {{ }}`);
        delims = [{ open: m[1]!, close: m[2]!, flavor: "tag" }];
        // strip the delimiter-change tag itself, then rescan whole source
        // with both delimiter sets is wrong; instead remove dc raw first
        const stripped = src.replace(dc.raw, "");
        segs = scanTags(stripped, delims);
      }
    }
  }
  const sigil = (seg: Seg): string => {
    const t = seg.text.trim();
    return /^[#^/!> =]/.test(t) ? t[0]! : "";
  };
  segs = standalone(segs, (s) => {
    if (s.flavor === "comment") return true;
    if (s.flavor !== "tag") return false;
    const g = sigil(s);
    if (["#", "^", "/", "!", ">", "="].includes(g)) return true;
    if (hb && (g === "" && /^(else)\b/.test(s.text.trim()))) return true;
    return false;
  }, losses, lang);

  const handle = (seg: Seg, p: SegParser): TplNode | null => {
    if (seg.flavor === "comment")
      return { kind: "comment", text: seg.text.trim() };
    if (seg.flavor === "rawblock") {
      // {{{{raw}}}} ... {{{{/raw}}}} — content was split; re-join
      const name = seg.text.trim();
      let text = "";
      while (p.peek()) {
        const s = p.next();
        if (s.type === "tag" && s.flavor === "rawblock" &&
            s.text.trim() === `/${name}`) break;
        text += s.raw;
        if (!p.peek()) throw new Error(`${lang}: unclosed raw block`);
      }
      return { kind: "text", text };
    }
    if (seg.flavor === "raw-output") {
      const inner = seg.text.trim();
      const call = hb ? safeHbCall(inner, losses) : null;
      return { kind: "output", expr: call ?? pathExpr(inner), escaped: false };
    }
    const t = seg.text.trim();
    const g = sigil(seg);
    const rest = g ? t.slice(1).trim() : t;
    switch (g) {
      case "!": return { kind: "comment", text: rest };
      case "=": return null; // delimiter change, already handled/noted
      case ">": {
        const parts = splitWsTop(rest);
        const path = parts[0]!;
        if (path.startsWith("(")) {
          losses.t1(`${lang}/dynamic-partial`,
            `dynamic partial {{> ${rest}}} kept raw (unmodelled)`);
          return { kind: "raw", lang, source: seg.raw };
        }
        const args: Record<string, Expr> = {};
        for (const kv of parts.slice(1)) {
          const m = /^([\w$-]+)=([\s\S]+)$/.exec(kv);
          if (m) args[m[1]!] = hbValue(m[2]!, losses);
          else if (!Object.keys(args).length && !args.$context)
            args.$context = hbValue(kv, losses);
          else losses.t1(`${lang}/partial-args`,
            `partial argument kept unmodelled: ${kv}`);
        }
        const name = unquote(path);
        if (inlinePartials.has(name)) {
          const { $context, ...hash } = args;
          const callArgs: Expr[] = [];
          if (Object.keys(hash).length)
            callArgs.push({ kind: "map", entries: Object.entries(hash).map(
              ([k, v]) => ({ key: { kind: "string" as const, value: k },
                value: v })) });
          else if ($context) callArgs.push($context);
          return { kind: "output", escaped: false,
            expr: { kind: "call", callee: { kind: "name", name },
              args: callArgs } };
        }
        return { kind: "include", path: name,
          args: Object.keys(args).length ? args : undefined };
      }
      case "&":
        return { kind: "output", expr: pathExpr(rest), escaped: false };
      case "#": case "^": {
        const inverted = g === "^";
        const word = rest.split(/[\s]/)[0]!;
        const argSrc = rest.slice(word.length).trim();
        const isStop = (s: Seg) =>
          s.flavor === "tag" &&
          (s.text.trim() === `/${word}` ||
           (hb && s.text.trim() === "else") ||
           (hb && /^else\s/.test(s.text.trim())));
        if (hb && (word === "*inline" ||
            (word === "*" && /^inline\b/.test(argSrc)))) {
          const name = unquote(argSrc.replace(/^inline\s+/, "")
            .split(/\s+/)[0] ?? "");
          inlinePartials.add(name);
          const stopInline = (s: Seg) =>
            s.flavor === "tag" && s.text.trim() === "/inline";
          const body = p.parseUntil(stopInline);
          p.expectStop(stopInline, "inline partial");
          losses.t1("handlebars/inline-partial",
            "inline partial bridged as a parameterless macro");
          return { kind: "macro", name, params: [], body };
        }
        if (hb && (word === "if" || word === "unless")) {
          const cond = handlebarsArgSrc(argSrc, losses);
          const body = p.parseUntil(isStop);
          let elseBody: TplNode[] | undefined;
          const stop = p.expectStop(isStop, `#${word} block`);
          if (stop.text.trim().startsWith("else")) {
            elseBody = parseHbElse(stop, p, losses, handle);
          }
          return { kind: "if",
            branches: [{ cond: word === "unless"
              ? { kind: "unary", op: "!", expr: cond } : cond, body }],
            else: elseBody };
        }
        if (hb && word === "each") {
          const bp = /^([\s\S]*?)\s+as\s+\|([^|]*)\|\s*$/.exec(argSrc);
          const iter = handlebarsArgSrc(bp ? bp[1]! : argSrc, losses);
          const body = p.parseUntil(isStop);
          let elseBody: TplNode[] | undefined;
          const stop = p.expectStop(isStop, "#each block");
          if (stop.text.trim().startsWith("else"))
            elseBody = parseHbElse(stop, p, losses, handle);
          // body is context-relative (no root fallback in Handlebars):
          // rewrite bare names to item fields, @index to loop metadata.
          // Block params bind names directly: |item idx| / |value key|.
          const params = bp ? bp[2]!.trim().split(/\s+/).filter(Boolean) : [];
          const itemName = params[0] ?? "item";
          const bound = new Map<string, Expr>();
          bound.set(itemName, { kind: "name", name: itemName });
          if (params[1]) {
            bound.set(params[1], { kind: "member",
              object: { kind: "name", name: "loop" }, name: "index0" });
            losses.t1("handlebars/each-block-params",
              "each block param for index/key bridged as loop.index0 (object keys differ)");
          }
          return { kind: "for", name: itemName, iter,
            body: renameContext(body, itemName, bound),
            else: elseBody };
        }
        if (hb && word === "with") {
          const bp = /^([\s\S]*?)\s+as\s+\|([^|]*)\|\s*$/.exec(argSrc);
          const path = handlebarsArgSrc(bp ? bp[1]! : argSrc, losses);
          let body = p.parseUntil(isStop);
          let elseBody: TplNode[] | undefined;
          const stop = p.expectStop(isStop, "#with block");
          if (stop.text.trim().startsWith("else"))
            elseBody = parseHbElse(stop, p, losses, handle);
          if (bp) {
            const alias = bp[2]!.trim().split(/\s+/)[0]!;
            const bound = new Map<string, Expr>([
              [alias, { kind: "name", name: alias }],
            ]);
            body = renameContext(body, alias, bound);
            losses.t1("handlebars/with-block-params",
              "with block param bridged as set alias + truthiness if");
            return { kind: "if", branches: [{ cond: path, body: [
              { kind: "set", name: alias, expr: path }, ...body] }],
              else: elseBody };
          }
          if (elseBody)
            return { kind: "fragment", body: [
              { kind: "section", path, body },
              { kind: "section", path, inverted: true, body: elseBody },
            ] };
          return { kind: "section", path, body };
        }
        if (hb && word === ">") {
          // partial block {{#> layout}}...{{/layout}}
          const name = argSrc.split(/\s+/)[0]!;
          const body = p.parseUntil((s2) =>
            s2.flavor === "tag" && s2.text.trim() === `/${name}`);
          p.expectStop((s2) =>
            s2.flavor === "tag" && s2.text.trim() === `/${name}`,
            "partial block");
          losses.t1("handlebars/partial-block",
            "partial block bridged as include plus its @partial-block body rendered in place");
          return { kind: "fragment", body: [
            { kind: "include", path: unquote(name) }, ...body] };
        }
        if (hb && argSrc) {
          // block helper {{#helper args}}...{{/helper}}: unmodelled
          let source = seg.raw;
          let depth = 1;
          while (p.peek() && depth > 0) {
            const s = p.next();
            source += s.raw;
            if (s.type === "tag" && s.flavor === "tag") {
              if (s.text.trim().startsWith(`#${word}`)) depth++;
              if (s.text.trim() === `/${word}`) depth--;
            }
          }
          if (depth > 0) throw new Error(`${lang}: unclosed #${word} block`);
          losses.t1(`handlebars/block-helper-${word}`,
            `block helper {{#${word}}} kept raw (unmodelled)`);
          return { kind: "raw", lang, source };
        }
        // plain section
        const body = p.parseUntil((s) =>
          s.flavor === "tag" && s.text.trim() === `/${word}`);
        p.expectStop((s) => s.flavor === "tag" && s.text.trim() === `/${word}`,
          `section ${word}`);
        return { kind: "section", path: pathExpr(word), inverted, body };
      }
      case "/":
        throw new Error(`${lang}: unexpected closing tag {{/${rest}}}`);
      default: {
        if (hb) {
          if (t === "else" || /^else\s/.test(t))
            throw new Error("handlebars: else outside block");
          const call = safeHbCall(t, losses);
          if (call) return { kind: "output", expr: call, escaped: true };
          return { kind: "output", expr: pathExpr(t), escaped: true };
        }
        return { kind: "output", expr: pathExpr(t), escaped: true };
      }
    }
  };
  const parser = new SegParser(segs, lang, handle);
  return parser.parseUntil(() => false);
}

function safeHbCall(src: string, losses: Losses): Expr | null {
  try { return handlebarsCall(src, losses); }
  catch { return null; }
}

function handlebarsArgSrc(src: string, losses: Losses): Expr {
  const s = src.trim();
  // strip trailing hash args for if/each (includeZero=true etc.)
  const m = /^(\S+)\s+([\w$-]+)=/.exec(s);
  if (m) {
    losses.t1("handlebars/hash-args",
      `block hash arguments kept unmodelled: ${s.slice(m[1]!.length).trim()}`);
    return pathExpr(m[1]!);
  }
  if (s.startsWith("(")) {
    const call = safeHbCall(s.slice(1, -1), losses);
    if (call) return call;
  }
  return pathExpr(s);
}

function parseHbElse(stop: Seg, p: SegParser, losses: Losses,
                     handle: (seg: Seg, p: SegParser) => TplNode | null): TplNode[] {
  void losses; void handle;
  // {{else}} ... {{/word}} or chained {{else if ...}} — chain handled by
  // treating the else-if as a nested if node inside the else body.
  const t = stop.text.trim();
  const chain = /^else\s+(if|unless|each|with)\s+([\s\S]+)$/.exec(t);
  if (chain) {
    // synthesize a block-open segment and let handle() consume to close;
    // the closing tag belongs to the outer block, which handle expects.
    const synthetic: Seg = { type: "tag", flavor: "tag", raw: stop.raw,
      text: `#${chain[1]} ${chain[2]}` };
    const node = handle(synthetic, p);
    return node ? [node] : [];
  }
  const body = p.parseUntil((s) =>
    s.flavor === "tag" && s.text.trim().startsWith("/"));
  p.expectStop((s) => s.flavor === "tag" && s.text.trim().startsWith("/"),
    "else block");
  return body;
}

// ------------------------------------------- EJS / ERB lift
type AngleClass =
  | { kind: "if"; cond: string } | { kind: "branch"; cond?: string }
  | { kind: "close" } | { kind: "for"; name: string; keyName?: string;
      iter: string; indexName?: string }
  | { kind: "while"; cond: string } | { kind: "set"; name: string; expr: string }
  | { kind: "block"; name: string } | { kind: "other" };

function classifyEjs(code: string): AngleClass {
  const s = code.trim().replace(/;$/, "");
  let m: RegExpExecArray | null;
  if ((m = /^if\s*\(([\s\S]*)\)\s*\{$/.exec(s))) return { kind: "if", cond: m[1]! };
  if ((m = /^\}\s*else\s+if\s*\(([\s\S]*)\)\s*\{$/.exec(s)))
    return { kind: "branch", cond: m[1]! };
  if (/^\}\s*else\s*\{$/.test(s)) return { kind: "branch" };
  if (/^\}\)?\s*;?$/.test(s) || s === "}" || s === "});") return { kind: "close" };
  if ((m = /^for\s*\(\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s+of\s+([\s\S]*)\)\s*\{$/.exec(s)))
    return { kind: "for", name: m[1]!, iter: m[2]! };
  if ((m = /^for\s*\(\s*(?:const|let|var)\s+\[\s*([A-Za-z_$][\w$]*)\s*,\s*([A-Za-z_$][\w$]*)\s*\]\s+of\s+Object\.entries\(([\s\S]*)\)\s*\)\s*\{$/.exec(s)))
    return { kind: "for", name: m[2]!, keyName: m[1]!, iter: m[3]! };
  if ((m = /^([\s\S]+)\.forEach\(\s*\(?\s*([A-Za-z_$][\w$]*)\s*(?:,\s*([A-Za-z_$][\w$]*))?\s*\)?\s*=>\s*\{$/.exec(s)))
    return { kind: "for", name: m[2]!, iter: m[1]!, indexName: m[3] };
  if ((m = /^while\s*\(([\s\S]*)\)\s*\{$/.exec(s)))
    return { kind: "while", cond: m[1]! };
  if ((m = /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([\s\S]+)$/.exec(s)))
    return { kind: "set", name: m[1]!, expr: m[2]! };
  if ((m = /^([A-Za-z_$][\w$]*)\s*=\s*([\s\S]+)$/.exec(s)) && !s.includes("=="))
    return { kind: "set", name: m[1]!, expr: m[2]! };
  return { kind: "other" };
}

function classifyErb(code: string): AngleClass {
  const s = code.trim();
  let m: RegExpExecArray | null;
  if ((m = /^if\s+([\s\S]+)$/.exec(s))) return { kind: "if", cond: m[1]! };
  if ((m = /^unless\s+([\s\S]+)$/.exec(s)))
    return { kind: "if", cond: `!(${m[1]})` };
  if ((m = /^elsif\s+([\s\S]+)$/.exec(s))) return { kind: "branch", cond: m[1]! };
  if (s === "else") return { kind: "branch" };
  if (s === "end") return { kind: "close" };
  if ((m = /^([\s\S]+)\.each_with_index\s+do\s*\|\s*([A-Za-z_]\w*)\s*,\s*([A-Za-z_]\w*)\s*\|$/.exec(s)))
    return { kind: "for", name: m[2]!, iter: m[1]!, indexName: m[3] };
  if ((m = /^([\s\S]+)\.each\s+do\s*\|\s*([A-Za-z_]\w*)\s*(?:,\s*([A-Za-z_]\w*))?\s*\|$/.exec(s)))
    return { kind: "for", name: m[2]!, keyName: m[3], iter: m[1]! };
  if ((m = /^for\s+([A-Za-z_]\w*)\s+in\s+([\s\S]+)$/.exec(s)))
    return { kind: "for", name: m[1]!, iter: m[2]! };
  if ((m = /^while\s+([\s\S]+)$/.exec(s))) return { kind: "while", cond: m[1]! };
  if ((m = /^content_for\s+:?([A-Za-z_]\w*)\s+do$/.exec(s)))
    return { kind: "block", name: m[1]! };
  if ((m = /^@?([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/.exec(s)) && !s.includes("=="))
    return { kind: "set", name: m[1]!, expr: m[2]! };
  return { kind: "other" };
}

function liftAngle(src: string, cfg: Cfg, losses: Losses): TplNode[] {
  const lang = cfg.id;
  const erb = lang === "erb";
  const delims: Delim[] = erb
    ? [{ open: "<%#", close: "%>", flavor: "comment" },
       { open: "<%==", close: "%>", flavor: "raw-output" },
       { open: "<%=", close: "%>", flavor: "output" },
       { open: "<%%", close: "%>", flavor: "literal" },
       { open: "<%", close: "%>", flavor: "stmt" }]
    : [{ open: "<%#", close: "%>", flavor: "comment" },
       { open: "<%=", close: "%>", flavor: "output" },
       { open: "<%-", close: "%>", flavor: "raw-output" },
       { open: "<%_", close: "%>", flavor: "stmt", trimLeft: true },
       { open: "<%%", close: "%>", flavor: "literal" },
       { open: "<%", close: "%>", flavor: "stmt" }];
  const segs = scanTags(src, delims);
  const classify = erb ? classifyErb : classifyEjs;
  const isBranchOrClose = (s: Seg) => {
    if (s.flavor !== "stmt") return false;
    const c = classify(s.text);
    return c.kind === "branch" || c.kind === "close";
  };
  const isClose = (s: Seg) =>
    s.flavor === "stmt" && classify(s.text).kind === "close";

  const handle = (seg: Seg, p: SegParser): TplNode | null => {
    if (seg.flavor === "comment")
      return { kind: "comment", text: seg.text.trim() };
    if (seg.flavor === "literal")
      return { kind: "text", text: `<%${seg.text}%>` };
    if (seg.flavor === "output" || seg.flavor === "raw-output") {
      const code = seg.text.trim();
      const inc = erb
        ? /^render\s+(?:partial:\s*)?["']([^"']+)["']\s*(?:,\s*([\s\S]+))?$/.exec(code)
        : /^include\(\s*["']([^"']+)["']\s*(?:,\s*\{([\s\S]*)\})?\s*\)$/.exec(code);
      if (inc) {
        const args = inc[2]
          ? parseKwArgs(inc[2].replace(/locals:\s*\{([\s\S]*)\}/, "$1"),
              cfg.dialect, losses)
          : undefined;
        return { kind: "include", path: inc[1]!,
          args: args && Object.keys(args).length ? args : undefined };
      }
      if (erb && /^yield\b/.test(code)) {
        const m = /^yield\s+:?([A-Za-z_]\w*)?$/.exec(code);
        return { kind: "yield", name: m?.[1] ?? "" };
      }
      return { kind: "output", expr: liftExpr(code, cfg.dialect, losses),
        escaped: seg.flavor === "output" };
    }
    const c = classify(seg.text);
    switch (c.kind) {
      case "if": {
        const branches: { cond: Expr; body: TplNode[] }[] = [];
        let cond = c.cond;
        let elseBody: TplNode[] | undefined;
        for (;;) {
          const body = p.parseUntil(isBranchOrClose);
          branches.push({ cond: liftExpr(cond, cfg.dialect, losses), body });
          const stop = p.expectStop(isBranchOrClose, "if block");
          const sc = classify(stop.text);
          if (sc.kind === "branch" && sc.cond) { cond = sc.cond; continue; }
          if (sc.kind === "branch") {
            elseBody = p.parseUntil(isClose);
            p.expectStop(isClose, "if block");
          }
          break;
        }
        return { kind: "if", branches, else: elseBody };
      }
      case "for": {
        let body = p.parseUntil(isClose);
        p.expectStop(isClose, "for block");
        if (c.indexName)
          body = renameInNodes(body, c.indexName,
            { kind: "member", object: { kind: "name", name: "loop" },
              name: "index0" });
        return { kind: "for", name: c.name, keyName: c.keyName,
          iter: liftExpr(c.iter, cfg.dialect, losses), body };
      }
      case "while": {
        const body = p.parseUntil(isClose);
        p.expectStop(isClose, "while block");
        return { kind: "while",
          cond: liftExpr(c.cond, cfg.dialect, losses), body };
      }
      case "block": {
        const body = p.parseUntil(isClose);
        p.expectStop(isClose, "content_for block");
        return { kind: "block", name: c.name, body };
      }
      case "set":
        return { kind: "set", name: c.name,
          expr: liftExpr(c.expr, cfg.dialect, losses) };
      case "branch": case "close":
        throw new Error(`${lang}: unexpected closing/branch tag ${seg.raw}`);
      default: {
        // unmodelled statement: capture verbatim; if it opens a brace/
        // do block, capture through the matching close.
        let source = seg.raw;
        const opens = erb
          ? /\bdo\s*(\|[^|]*\|)?\s*$/.test(seg.text.trim()) ||
            /^(case|begin|class|module|def)\b/.test(seg.text.trim())
          : /\{\s*$/.test(seg.text.trim());
        if (opens) {
          let depth = 1;
          while (p.peek() && depth > 0) {
            const s = p.next();
            source += s.raw;
            if (s.flavor === "stmt") {
              const sc = classify(s.text);
              if (sc.kind === "close") depth--;
              else if (["if", "for", "while", "block"].includes(sc.kind) ||
                       /\{\s*$/.test(s.text.trim()) ||
                       /\bdo\s*(\|[^|]*\|)?\s*$/.test(s.text.trim())) depth++;
            }
          }
          if (depth > 0) throw new Error(`${lang}: unclosed code block`);
        }
        losses.t1(`${lang}/code`,
          `code statement kept raw (unmodelled): ${seg.text.trim().slice(0, 60)}`);
        return { kind: "raw", lang, source };
      }
    }
  };
  const parser = new SegParser(segs, lang, handle);
  return parser.parseUntil(() => false);
}

// ------------------------------------------- Blade lift
const BLADE_DIRECTIVES = new Set([
  "if", "elseif", "else", "endif", "foreach", "endforeach", "forelse",
  "empty", "endempty", "endforelse", "for", "endfor", "while", "endwhile", "extends",
  "section", "endsection", "stop", "show", "yield", "include", "includeIf",
  "includeWhen", "includeUnless", "includeFirst", "each", "component", "endcomponent",
  "slot", "endslot", "props", "php", "endphp", "verbatim", "endverbatim",
  "auth", "endauth", "guest", "endguest", "can", "endcan", "cannot",
  "endcannot", "isset", "endisset", "unless", "endunless", "switch",
  "case", "break", "continue", "default", "endswitch", "csrf", "method", "parent",
  "once", "endonce", "push", "endpush", "stack", "prepend", "endprepend",
  "env", "endenv", "production", "endproduction", "hasSection",
  "sectionMissing", "checked", "selected", "disabled", "readonly",
  "required", "class", "style", "json", "js", "vite", "livewire",
  "livewireStyles", "livewireScripts", "error", "enderror", "fragment",
  "endfragment", "canany", "endcanany", "session", "endsession",
  "aware", "inject", "lang", "choice", "context", "endcontext",
]);

function scanBlade(src: string): Seg[] {
  const segs: Seg[] = [];
  let i = 0, textStart = 0;
  const pushText = (end: number) => {
    if (end > textStart)
      segs.push({ type: "text", text: src.slice(textStart, end),
        flavor: "", raw: src.slice(textStart, end) });
  };
  const balanced = (from: number): number => {
    // from points at "("; returns index just past matching ")"
    let depth = 0, quote = "";
    for (let j = from; j < src.length; j++) {
      const c = src[j]!;
      if (quote) {
        if (c === "\\") j++;
        else if (c === quote) quote = "";
        continue;
      }
      if (c === '"' || c === "'") quote = c;
      else if (c === "(") depth++;
      else if (c === ")") { depth--; if (depth === 0) return j + 1; }
    }
    throw new Error("blade: unbalanced parentheses in directive");
  };
  while (i < src.length) {
    if (src.startsWith("{{--", i)) {
      const end = src.indexOf("--}}", i + 4);
      if (end < 0) throw new Error("blade: unclosed {{-- comment");
      pushText(i);
      segs.push({ type: "tag", flavor: "comment",
        text: src.slice(i + 4, end), raw: src.slice(i, end + 4) });
      i = textStart = end + 4;
      continue;
    }
    if (src.startsWith("@{{", i)) {
      const end = src.indexOf("}}", i + 3);
      if (end < 0) throw new Error("blade: unclosed @{{ literal");
      pushText(i);
      const literal = src.slice(i + 1, end + 2);
      segs.push({ type: "text", text: literal, flavor: "", raw: literal });
      i = textStart = end + 2;
      continue;
    }
    if (src.startsWith("{!!", i) || src.startsWith("{{", i)) {
      const raw = src.startsWith("{!!", i);
      const close = raw ? "!!}" : "}}";
      const end = src.indexOf(close, i + (raw ? 3 : 2));
      if (end < 0) throw new Error("blade: unclosed echo");
      pushText(i);
      segs.push({ type: "tag", flavor: raw ? "raw-output" : "output",
        text: src.slice(i + (raw ? 3 : 2), end),
        raw: src.slice(i, end + close.length) });
      i = textStart = end + close.length;
      continue;
    }
    if (src[i] === "@" && src[i + 1] === "@") {
      pushText(i);
      segs.push({ type: "text", text: "@", flavor: "", raw: "@@" });
      i = textStart = i + 2;
      continue;
    }
    if (src[i] === "@") {
      const m = /^@([A-Za-z]+)/.exec(src.slice(i));
      if (m && BLADE_DIRECTIVES.has(m[1]!)) {
        pushText(i);
        let j = i + m[0].length;
        let args = "";
        let k = j;
        while (src[k] === " " || src[k] === "\t") k++;
        if (src[k] === "(") {
          const end = balanced(k);
          args = src.slice(k + 1, end - 1);
          j = end;
        }
        segs.push({ type: "tag", flavor: "directive",
          text: args ? `${m[1]} ${args}` : m[1]!,
          raw: src.slice(i, j) });
        i = textStart = j;
        continue;
      }
    }
    i++;
  }
  pushText(src.length);
  return segs;
}

function liftBlade(src: string, cfg: Cfg, losses: Losses): TplNode[] {
  const segs = scanBlade(src);
  if (segs.some((sg) => sg.type === "text" && /<x-[\w.-]+/.test(sg.text)))
    losses.t1("blade/component-tag",
      "anonymous component tag <x-...> in literal markup (unmodelled)");
  const isDir = (s: Seg, words: string[]) =>
    s.flavor === "directive" && words.includes(tagWord(s));
  const handle = (seg: Seg, p: SegParser): TplNode | null => {
    if (seg.flavor === "comment")
      return { kind: "comment", text: seg.text.trim() };
    if (seg.flavor === "output" || seg.flavor === "raw-output")
      return { kind: "output", expr: liftExpr(seg.text, "php", losses),
        escaped: seg.flavor === "output" };
    const word = tagWord(seg);
    const rest = tagRest(seg);
    const ifLike = (condSrc: string, endWords: string[]): TplNode => {
      const branches: { cond: Expr; body: TplNode[] }[] = [];
      let cond = condSrc;
      let elseBody: TplNode[] | undefined;
      for (;;) {
        const body = p.parseUntil((s) =>
          isDir(s, ["elseif", "else", ...endWords]));
        branches.push({ cond: liftExpr(cond, "php", losses), body });
        const stop = p.expectStop((s) =>
          isDir(s, ["elseif", "else", ...endWords]), `@${word} block`);
        const w = tagWord(stop);
        if (w === "elseif") { cond = tagRest(stop); continue; }
        if (w === "else") {
          elseBody = p.parseUntil((s) => isDir(s, endWords));
          p.expectStop((s) => isDir(s, endWords), `@${word} block`);
        }
        break;
      }
      return { kind: "if", branches, else: elseBody };
    };
    switch (word) {
      case "if": return ifLike(rest, ["endif"]);
      case "unless": return ifLike(`!(${rest})`, ["endunless"]);
      case "isset": return ifLike(`isset(${rest})`, ["endisset"]);
      case "empty":
        if (rest) return ifLike(`empty(${rest})`, ["endempty"]);
        throw new Error("blade: @empty outside @forelse");
      case "auth":
        losses.t1("blade/auth", "@auth bridged as @if(auth()->check())");
        return ifLike("auth()->check()", ["endauth"]);
      case "guest":
        losses.t1("blade/guest", "@guest bridged as @if(!auth()->check())");
        return ifLike("!auth()->check()", ["endguest"]);
      case "can": case "cannot": {
        losses.t1(`blade/${word}`, `@${word} bridged as auth()->user()->can(...)`);
        return ifLike(`${word === "cannot" ? "!" : ""}auth()->user()->can(${rest})`,
          [`end${word}`]);
      }
      case "foreach": case "forelse": {
        const m = /^([\s\S]+?)\s+as\s+\$([A-Za-z_]\w*)\s*(?:=>\s*\$([A-Za-z_]\w*))?$/
          .exec(rest);
        if (!m) throw new Error(`blade: bad @${word} header: ${rest}`);
        const endWord = word === "foreach" ? "endforeach" : "endforelse";
        const body = p.parseUntil((s) =>
          isDir(s, word === "forelse" ? ["empty", endWord] : [endWord]));
        let elseBody: TplNode[] | undefined;
        const stop = p.expectStop((s) =>
          isDir(s, word === "forelse" ? ["empty", endWord] : [endWord]),
          `@${word} block`);
        if (tagWord(stop) === "empty") {
          elseBody = p.parseUntil((s) => isDir(s, [endWord]));
          p.expectStop((s) => isDir(s, [endWord]), "@forelse block");
        }
        return { kind: "for",
          name: m[3] ?? m[2], keyName: m[3] ? m[2] : undefined,
          iter: liftExpr(m[1]!, "php", losses), body, else: elseBody };
      }
      case "while": {
        const body = p.parseUntil((s) => isDir(s, ["endwhile"]));
        p.expectStop((s) => isDir(s, ["endwhile"]), "@while block");
        return { kind: "while", cond: liftExpr(rest, "php", losses), body };
      }
      case "extends": return { kind: "extends", path: unquote(rest) };
      case "section": {
        const parts = splitTopLevel(rest, ",");
        const name = unquote(parts[0]!);
        if (parts.length > 1)
          return { kind: "block", name,
            body: [{ kind: "output",
              expr: liftExpr(parts.slice(1).join(","), "php", losses),
              escaped: true }] };
        const body = p.parseUntil((s) =>
          isDir(s, ["endsection", "stop", "show"]));
        const stop = p.expectStop((s) =>
          isDir(s, ["endsection", "stop", "show"]), "@section block");
        if (tagWord(stop) === "show")
          return { kind: "fragment", body: [
            { kind: "block", name, body },
            { kind: "yield", name }] };
        return { kind: "block", name, body };
      }
      case "yield": {
        const parts = splitTopLevel(rest, ",");
        if (parts.length > 1)
          losses.t1("blade/yield-default",
            "@yield default content kept unmodelled");
        return { kind: "yield", name: unquote(parts[0]!) };
      }
      case "include": case "includeIf": case "includeWhen":
      case "includeUnless": case "includeFirst": {
        const parts = splitTopLevel(rest, ",");
        const conditional = word === "includeWhen" || word === "includeUnless";
        const pathPart = conditional ? parts[1] : parts[0];
        const dataPart = conditional ? parts[2] : parts[1];
        let args: Record<string, Expr> | undefined;
        if (dataPart) {
          const inner = dataPart.trim().replace(/^\[|\]$/g, "");
          args = parseKwArgs(inner.replace(/=>/g, ":"), "php", losses);
        }
        let path = unquote((pathPart ?? "").trim());
        if (word === "includeFirst" && (pathPart ?? "").trim().startsWith("[")) {
          const paths = splitTopLevel(
            (pathPart ?? "").trim().replace(/^\[|\]$/g, ""), ",")
            .map((x) => unquote(x.trim())).filter(Boolean);
          path = paths[0] ?? "";
          if (paths.length > 1)
            args = { ...(args ?? {}), $fallbacks: { kind: "array",
              items: paths.slice(1).map((x) =>
                ({ kind: "string" as const, value: x })) } };
        }
        if (word === "includeIf")
          losses.t1("blade/includeIf",
            "@includeIf bridged as plain include; missing-view check dropped");
        const inc: TplNode = { kind: "include", path,
          args: args && Object.keys(args).length ? args : undefined };
        if (conditional) {
          const cond = liftExpr(parts[0]!, "php", losses);
          return { kind: "if", branches: [{
            cond: word === "includeUnless"
              ? { kind: "unary", op: "!", expr: cond } : cond,
            body: [inc] }] };
        }
        return inc;
      }
      case "each": {
        const parts = splitTopLevel(rest, ",");
        const view = unquote((parts[0] ?? "").trim());
        const iter = liftExpr(parts[1] ?? "[]", "php", losses);
        const varName = unquote((parts[2] ?? "'item'").trim());
        losses.t1("blade/each",
          "@each bridged as for + include; the included view receives only the item variable");
        const node: TplNode = { kind: "for", name: varName, iter,
          body: [{ kind: "include", path: view,
            args: { [varName]: { kind: "name", name: varName } } }],
          else: parts[3]
            ? [{ kind: "include", path: unquote(parts[3].trim()) }]
            : undefined };
        return node;
      }
      case "switch": {
        const subject = liftExpr(rest, "php", losses);
        const cases: { value?: Expr; body: TplNode[]; breaks: boolean }[] = [];
        p.parseUntil((s2) => isDir(s2, ["case", "default", "endswitch"]));
        for (;;) {
          const stop = p.expectStop((s2) =>
            isDir(s2, ["case", "default", "endswitch"]), "@switch block");
          const w = tagWord(stop);
          if (w === "endswitch") break;
          const body = p.parseUntil((s2) =>
            isDir(s2, ["case", "default", "break", "endswitch"]));
          // peek: break ends this case; case/default/endswitch fall through.
          // parseUntil stops before the stop seg; consume break if present
          // by checking via a one-seg lookahead parse.
          let breaks = false;
          const probe = p.parseUntil((s2) =>
            isDir(s2, ["case", "default", "break", "endswitch"]));
          void probe;
          // The stop seg is still pending; decide from the next expectStop
          // in the following iteration would lose it, so consume here:
          const stop2 = p.expectStop((s2) =>
            isDir(s2, ["case", "default", "break", "endswitch"]),
            "@switch block");
          if (tagWord(stop2) === "break") {
            breaks = true;
            cases.push({ value: w === "case"
                ? liftExpr(tagRest(stop), "php", losses) : undefined,
              body, breaks });
            // continue loop: next stop is case/default/endswitch
            p.parseUntil((s2) => isDir(s2, ["case", "default", "endswitch"]));
            continue;
          }
          cases.push({ value: w === "case"
              ? liftExpr(tagRest(stop), "php", losses) : undefined,
            body, breaks });
          // fallthrough: stop2 is the next case/default/endswitch; handle
          // it by pushing back through a synthetic re-entry: emulate by
          // treating stop2 as the loop stop.
          let pending: Seg | null = stop2;
          while (pending && tagWord(pending) !== "endswitch") {
            const w2 = tagWord(pending);
            const body2 = p.parseUntil((s2) =>
              isDir(s2, ["case", "default", "break", "endswitch"]));
            const stop3 = p.expectStop((s2) =>
              isDir(s2, ["case", "default", "break", "endswitch"]),
              "@switch block");
            const breaks2 = tagWord(stop3) === "break";
            cases.push({ value: w2 === "case"
                ? liftExpr(tagRest(pending), "php", losses) : undefined,
              body: body2, breaks: breaks2 });
            if (breaks2) {
              p.parseUntil((s2) => isDir(s2, ["case", "default", "endswitch"]));
              pending = null;
            } else pending = stop3;
          }
          if (pending && tagWord(pending) === "endswitch") break;
          if (!pending) {
            // after a break we already skipped to next case/default/end
            const stop4 = p.expectStop((s2) =>
              isDir(s2, ["case", "default", "endswitch"]), "@switch block");
            if (tagWord(stop4) === "endswitch") break;
            // rare path: treat as fallthrough start
            let pending2: Seg | null = stop4;
            while (pending2 && tagWord(pending2) !== "endswitch") {
              const w2 = tagWord(pending2);
              const body2 = p.parseUntil((s2) =>
                isDir(s2, ["case", "default", "break", "endswitch"]));
              const stop3 = p.expectStop((s2) =>
                isDir(s2, ["case", "default", "break", "endswitch"]),
                "@switch block");
              const breaks2 = tagWord(stop3) === "break";
              cases.push({ value: w2 === "case"
                  ? liftExpr(tagRest(pending2), "php", losses) : undefined,
                body: body2, breaks: breaks2 });
              if (breaks2) {
                p.parseUntil((s2) =>
                  isDir(s2, ["case", "default", "endswitch"]));
                const stop5 = p.expectStop((s2) =>
                  isDir(s2, ["case", "default", "endswitch"]), "@switch block");
                pending2 = tagWord(stop5) === "endswitch" ? null : stop5;
                if (!pending2) break;
              } else pending2 = stop3;
            }
            break;
          }
        }
        const branches: { cond: Expr; body: TplNode[] }[] = [];
        let elseBody: TplNode[] | undefined;
        cases.forEach((c, idx) => {
          // fallthrough: body continues through following cases until break
          let body = [...c.body];
          for (let j = idx; j < cases.length - 1 && !cases[j]!.breaks; j++)
            body = [...body, ...cases[j + 1]!.body];
          if (c.value)
            branches.push({ cond: { kind: "binary", op: "==",
              left: subject, right: c.value }, body });
          else elseBody = body;
        });
        losses.t1("blade/switch",
          "@switch bridged as if/elif chain with fallthrough bodies duplicated");
        return { kind: "if", branches, else: elseBody };
      }
      case "for": {
        const parts = rest.split(";");
        if (parts.length !== 3)
          throw new Error(`blade: bad @for header: ${rest}`);
        const body = p.parseUntil((s2) => isDir(s2, ["endfor"]));
        p.expectStop((s2) => isDir(s2, ["endfor"]), "@for block");
        const initM = /^\s*\$([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/.exec(parts[0]!);
        const stepSrc = parts[2]!.trim();
        const stepM = /^\$([A-Za-z_]\w*)\s*(\+\+|--)$/.exec(stepSrc) ??
          /^\$([A-Za-z_]\w*)\s*(\+=|-=)\s*([\s\S]+)$/.exec(stepSrc) ??
          /^\$([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/.exec(stepSrc);
        if (!initM || !stepM) {
          losses.t1("blade/for",
            "@for with unmodelled init/step kept as while loop without them");
          return { kind: "while",
            cond: liftExpr(parts[1]!, "php", losses), body };
        }
        const stepExpr: Expr = stepM[2] === "++" || stepM[2] === "--"
          ? { kind: "binary", op: stepM[2] === "++" ? "+" : "-",
              left: { kind: "name", name: stepM[1]! },
              right: { kind: "int", value: 1 } }
          : stepM[2] === "+=" || stepM[2] === "-="
            ? { kind: "binary", op: stepM[2] === "+=" ? "+" : "-",
                left: { kind: "name", name: stepM[1]! },
                right: liftExpr(stepM[3]!, "php", losses) }
            : liftExpr(stepM[2]!, "php", losses);
        const condM = new RegExp(
          `^\\s*\\$${initM[1]}\\s*(<=|<)\\s*([\\s\\S]+)$`).exec(parts[1]!);
        if (condM && stepM[2] === "++") {
          const bound = liftExpr(condM[2]!, "php", losses);
          const hi: Expr = condM[1] === "<="
            ? bound
            : { kind: "binary", op: "-", left: bound,
                right: { kind: "int", value: 1 } };
          losses.t1("blade/for",
            "@for bridged as range for-loop; @break/@continue and mutation of the counter differ");
          return { kind: "for", name: initM[1]!,
            iter: { kind: "binary", op: "..",
              left: liftExpr(initM[2]!, "php", losses), right: hi },
            body };
        }
        losses.t1("blade/for",
          "@for bridged as set + while + step; @continue would skip the step");
        return { kind: "fragment", body: [
          { kind: "set", name: initM[1]!,
            expr: liftExpr(initM[2]!, "php", losses) },
          { kind: "while", cond: liftExpr(parts[1]!, "php", losses),
            body: [...body, { kind: "set", name: stepM[1]!, expr: stepExpr }] },
        ] };
      }
      case "env":
        losses.t1("blade/env", "@env bridged as app()->environment(...) check");
        return ifLike(`app()->environment(${rest})`, ["endenv"]);
      case "production":
        losses.t1("blade/production",
          "@production bridged as app()->environment('production') check");
        return ifLike("app()->environment('production')", ["endproduction"]);
      case "error":
        losses.t1("blade/error",
          "@error bridged as $errors->has(...); $message variable not bound");
        return ifLike(`$errors->has(${rest})`, ["enderror"]);
      case "hasSection":
        losses.t1("blade/hasSection",
          "@hasSection bridged as View::hasSection(...) check");
        return ifLike(`View::hasSection(${rest})`, ["endif"]);
      case "sectionMissing":
        losses.t1("blade/sectionMissing",
          "@sectionMissing bridged as !View::hasSection(...) check");
        return ifLike(`!View::hasSection(${rest})`, ["endif"]);
      case "canany":
        losses.t1("blade/canany", "@canany bridged as auth()->user()->canAny(...)");
        return ifLike(`auth()->user()->canAny(${rest})`, ["endcanany"]);
      case "push": case "prepend": {
        const body = p.parseUntil((s2) => isDir(s2, [`end${word}`]));
        p.expectStop((s2) => isDir(s2, [`end${word}`]), `@${word} block`);
        losses.t1(`blade/${word}`,
          `@${word} bridged as a block; ${word === "push" ? "append" : "prepend"}-to-stack semantics differ`);
        return { kind: "block", name: unquote(rest.trim()), body };
      }
      case "stack":
        losses.t1("blade/stack", "@stack bridged as yield");
        return { kind: "yield", name: unquote(rest.trim()) };
      case "once": case "fragment": {
        const body = p.parseUntil((s2) => isDir(s2, [`end${word}`]));
        p.expectStop((s2) => isDir(s2, [`end${word}`]), `@${word} block`);
        losses.t1(`blade/${word}`,
          word === "once"
            ? "@once bridged as plain body; render-once semantics dropped"
            : "@fragment bridged as plain body; fragment name dropped");
        return { kind: "fragment", body };
      }
      case "checked": case "selected": case "disabled":
      case "readonly": case "required": {
        losses.t1(`blade/${word}`,
          `@${word} bridged as conditional attribute text`);
        return { kind: "output", escaped: false,
          expr: { kind: "ternary",
            cond: liftExpr(rest, "php", losses),
            then: { kind: "string", value: word },
            else: { kind: "string", value: "" } } };
      }
      case "json": case "js":
        losses.t1(`blade/${word}`, `@${word} bridged as json_encode(...) output`);
        return { kind: "output", escaped: false,
          expr: liftExpr(`json_encode(${rest})`, "php", losses) };
      case "csrf":
        losses.t1("blade/csrf", "@csrf bridged as hidden _token input");
        return { kind: "fragment", body: [
          { kind: "text", text: '<input type="hidden" name="_token" value="' },
          { kind: "output", escaped: true,
            expr: liftExpr("csrf_token()", "php", losses) },
          { kind: "text", text: '">' }] };
      case "method":
        losses.t1("blade/method", "@method bridged as hidden _method input");
        return { kind: "text",
          text: `<input type="hidden" name="_method" value=${rest.trim()}>` };
      case "php": {
        if (rest) {
          const m = /^\$([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/.exec(rest);
          if (m) return { kind: "set", name: m[1]!,
            expr: liftExpr(m[2]!, "php", losses) };
          losses.t1("blade/php", "@php(...) statement kept raw");
          return { kind: "raw", lang: "blade", source: seg.raw };
        }
        let code = "";
        let source = seg.raw;
        while (p.peek()) {
          const s = p.next();
          source += s.raw;
          if (s.flavor === "directive" && tagWord(s) === "endphp") break;
          code += s.raw;
          if (!p.peek()) throw new Error("blade: unclosed @php block");
        }
        const stmts = splitTopLevel(code, ";").filter((x) => x.trim());
        const sets: TplNode[] = [];
        let simple = stmts.length > 0;
        for (const stmt of stmts) {
          const m = /^\$([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/.exec(stmt.trim());
          if (!m || stmt.includes("==")) { simple = false; break; }
          sets.push({ kind: "set", name: m[1]!,
            expr: liftExpr(m[2]!, "php", losses) });
        }
        if (simple) return { kind: "fragment", body: sets };
        losses.t1("blade/php", "@php block kept raw (unmodelled)");
        return { kind: "raw", lang: "blade", source };
      }
      case "parent":
        return { kind: "output", escaped: true,
          expr: { kind: "call", callee: { kind: "name", name: "$super" },
            args: [] } };
      case "break": case "continue": {
        const node: TplNode = { kind: word };
        if (rest)
          return { kind: "if", branches: [{
            cond: liftExpr(rest, "php", losses), body: [node] }] };
        return node;
      }
      case "props": case "aware": {
        // @props(['title', 'count' => 0]) component prop declarations:
        // defaults become assignments; bare props are caller inputs.
        const inner = rest.trim().replace(/^\[|\]$/g, "");
        const sets: TplNode[] = [];
        for (const part of splitTopLevel(inner, ",")) {
          const m = /^'([A-Za-z_]\w*)'\s*=>\s*([\s\S]+)$/.exec(part.trim());
          if (m) sets.push({ kind: "set", name: m[1]!,
            expr: liftExpr(m[2]!, "php", losses) });
        }
        losses.t1(`blade/${word}`,
          `@${word} bridged as prop-default assignments; declared prop names without defaults are caller inputs`);
        return { kind: "fragment", body: sets };
      }
      case "component": {
        const parts = splitTopLevel(rest, ",");
        const path = unquote((parts[0] ?? "").trim());
        let args: Record<string, Expr> = {};
        if (parts[1]) {
          const inner = parts[1].trim().replace(/^\[|\]$/g, "");
          args = parseKwArgs(inner.replace(/=>/g, ":"), "php", losses);
        }
        const body = p.parseUntil((s2) => isDir(s2, ["endcomponent"]));
        p.expectStop((s2) => isDir(s2, ["endcomponent"]), "@component block");
        // @slot('name')...@endslot bodies arrive as block nodes (below);
        // default slot is the remaining body. Capture both as variables
        // and pass them as include arguments.
        const captures: TplNode[] = [];
        const slotArgs: Record<string, Expr> = { ...args };
        const defaultBody: TplNode[] = [];
        for (const n of body) {
          if (n.kind === "block") {
            const varName = `__slot_${n.name}`;
            captures.push({ kind: "set", name: varName, body: n.body });
            slotArgs[n.name] = { kind: "name", name: varName };
          } else defaultBody.push(n);
        }
        if (defaultBody.some((n) => n.kind !== "text" || n.text.trim())) {
          captures.push({ kind: "set", name: "__slot", body: defaultBody });
          slotArgs.slot = { kind: "name", name: "__slot" };
        }
        losses.t1("blade/component",
          "@component bridged as slot captures plus include; component class/props resolution differs");
        return { kind: "fragment", body: [...captures,
          { kind: "include", path,
            args: Object.keys(slotArgs).length ? slotArgs : undefined }] };
      }
      case "slot": {
        const name = unquote(rest.trim());
        const body = p.parseUntil((s2) => isDir(s2, ["endslot"]));
        p.expectStop((s2) => isDir(s2, ["endslot"]), "@slot block");
        return { kind: "block", name, body };
      }
      case "verbatim": {
        let text = "";
        while (p.peek()) {
          const s = p.next();
          if (s.flavor === "directive" && tagWord(s) === "endverbatim") break;
          text += s.raw;
          if (!p.peek()) throw new Error("blade: unclosed @verbatim");
        }
        return { kind: "text", text };
      }
      default: {
        if (/^end/.test(word) || word === "else" || word === "elseif")
          throw new Error(`blade: unexpected @${word} with no open block`);
        // block directives we do not model: capture to matching end
        const endWord = `end${word}`;
        const hasEnd = BLADE_DIRECTIVES.has(endWord);
        if (hasEnd) {
          let source = seg.raw;
          let depth = 1;
          while (p.peek() && depth > 0) {
            const s = p.next();
            source += s.raw;
            if (s.flavor === "directive") {
              if (tagWord(s) === word) depth++;
              if (tagWord(s) === endWord) depth--;
            }
          }
          if (depth > 0) throw new Error(`blade: unclosed @${word} block`);
          losses.t1(`blade/${word}`, `@${word} block kept raw (unmodelled)`);
          return { kind: "raw", lang: "blade", source };
        }
        losses.t1(`blade/${word}`, `@${word} kept raw (unmodelled)`);
        return { kind: "raw", lang: "blade", source: seg.raw };
      }
    }
  };
  const parser = new SegParser(segs, "blade", handle);
  void cfg;
  return parser.parseUntil(() => false);
}

// ------------------------------------------- Smarty lift
const SMARTY_KEYWORDS = new Set([
  "if", "elseif", "else", "foreach", "foreachelse", "section", "assign",
  "include", "extends", "block", "function", "capture", "while", "for",
  "literal", "strip", "nocache", "ldelim", "rdelim", "counter", "cycle",
  "html_options", "html_checkboxes", "html_radios", "html_select_date",
  "html_select_time", "html_table", "mailto", "math", "textformat",
  "fetch", "debug", "config_load", "call", "append", "setfilter",
  "break", "continue",
]);

function scanSmarty(src: string): Seg[] {
  const definedFns = new Set(
    [...src.matchAll(/\{function\s+name=['"]?([A-Za-z_]\w*)/g)]
      .map((m) => m[1]!));
  const segs: Seg[] = [];
  let i = 0, textStart = 0;
  const pushText = (end: number) => {
    if (end > textStart)
      segs.push({ type: "text", text: src.slice(textStart, end),
        flavor: "", raw: src.slice(textStart, end) });
  };
  while (i < src.length) {
    if (src.startsWith("{*", i)) {
      const end = src.indexOf("*}", i + 2);
      if (end < 0) throw new Error("smarty: unclosed {* comment");
      pushText(i);
      segs.push({ type: "tag", flavor: "comment",
        text: src.slice(i + 2, end), raw: src.slice(i, end + 2) });
      i = textStart = end + 2;
      continue;
    }
    if (src[i] === "{") {
      // candidate tag: {$...}, {/word}, {word ...}, {"..."}, {#...#}
      const m = /^\{\s*(\$|\/|#|"|')?([A-Za-z_][\w]*)?/.exec(src.slice(i));
      const isTag = m && (m[1] === "$" || m[1] === '"' || m[1] === "'" ||
        m[1] === "#" || (m[1] === "/" && m[2]) ||
        (m[2] && SMARTY_KEYWORDS.has(m[2])) ||
        // user function call {card title='Hi'} / defined {card}
        (m[2] && (definedFns.has(m[2]) ||
          /^\{\s*[A-Za-z_]\w*\s+[A-Za-z_]\w*\s*=/.test(src.slice(i)))));
      if (isTag) {
        // find closing } respecting quotes and nested {} in strings
        let j = i + 1, quote = "", depth = 0;
        while (j < src.length) {
          const c = src[j]!;
          if (quote) {
            if (c === "\\") j++;
            else if (c === quote) quote = "";
          } else if (c === '"' || c === "'") quote = c;
          else if (c === "{") depth++;
          else if (c === "}") {
            if (depth === 0) break;
            depth--;
          }
          j++;
        }
        if (j >= src.length) throw new Error("smarty: unclosed { tag");
        pushText(i);
        segs.push({ type: "tag", flavor: "tag",
          text: src.slice(i + 1, j), raw: src.slice(i, j + 1) });
        i = textStart = j + 1;
        continue;
      }
    }
    i++;
  }
  pushText(src.length);
  return segs;
}

function liftSmarty(src: string, cfg: Cfg, losses: Losses): TplNode[] {
  void cfg;
  const segs = scanSmarty(src);
  const word = (s: Seg) => s.text.trim().split(/[\s]/)[0] ?? "";
  const isTag = (s: Seg, words: string[]) =>
    s.flavor === "tag" && words.includes(word(s));
  const handle = (seg: Seg, p: SegParser): TplNode | null => {
    if (seg.flavor === "comment")
      return { kind: "comment", text: seg.text.trim() };
    const t = seg.text.trim();
    const w = word(seg);
    const rest = t.slice(w.length).trim();
    if (t.startsWith("$")) {
      const assign = /^\$([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/.exec(t);
      if (assign && !t.includes("=="))
        return { kind: "set", name: assign[1]!,
          expr: liftExpr(assign[2]!, "smarty", losses) };
      const nofilter = /\bnofilter\s*$/.test(t);
      const node = outputNode(t.replace(/\bnofilter\s*$/, ""), "smarty",
        false, losses);
      if (nofilter && node.kind === "output") node.escaped = false;
      return node;
    }
    if (t.startsWith('"') || t.startsWith("'"))
      return outputNode(t, "smarty", false, losses);
    if (t.startsWith("#")) {
      losses.t1("smarty/config", "config variable {#...#} kept raw");
      return { kind: "raw", lang: "smarty", source: seg.raw };
    }
    switch (w) {
      case "ldelim": return { kind: "text", text: "{" };
      case "rdelim": return { kind: "text", text: "}" };
      case "literal": {
        let text = "";
        while (p.peek()) {
          const s = p.next();
          if (isTag(s, ["/literal"])) break;
          text += s.raw;
          if (!p.peek()) throw new Error("smarty: unclosed {literal}");
        }
        return { kind: "text", text };
      }
      case "if": {
        const branches: { cond: Expr; body: TplNode[] }[] = [];
        let cond = rest;
        let elseBody: TplNode[] | undefined;
        for (;;) {
          const body = p.parseUntil((s) => isTag(s, ["elseif", "else", "/if"]));
          branches.push({ cond: liftExpr(cond, "smarty", losses), body });
          const stop = p.expectStop((s) => isTag(s, ["elseif", "else", "/if"]),
            "{if} block");
          const sw = word(stop);
          if (sw === "elseif") {
            cond = stop.text.trim().slice("elseif".length).trim();
            continue;
          }
          if (sw === "else") {
            elseBody = p.parseUntil((s) => isTag(s, ["/if"]));
            p.expectStop((s) => isTag(s, ["/if"]), "{if} block");
          }
          break;
        }
        return { kind: "if", branches, else: elseBody };
      }
      case "foreach": {
        let name = "", keyName: string | undefined, iterSrc = "";
        let m = /^(\$[\s\S]+?)\s+as\s+\$([A-Za-z_]\w*)\s*(?:=>\s*\$([A-Za-z_]\w*))?$/
          .exec(rest);
        if (m) {
          iterSrc = m[1]!;
          name = m[3] ?? m[2]!;
          keyName = m[3] ? m[2] : undefined;
        } else {
          // old style: from=$items item=item key=k
          const attrs = parseSmartyAttrs(rest);
          iterSrc = attrs.from ?? "";
          name = attrs.item ?? "";
          keyName = attrs.key;
          if (!iterSrc || !name)
            throw new Error(`smarty: bad {foreach} header: ${rest}`);
        }
        const body = p.parseUntil((s) => isTag(s, ["foreachelse", "/foreach"]));
        let elseBody: TplNode[] | undefined;
        const stop = p.expectStop((s) => isTag(s, ["foreachelse", "/foreach"]),
          "{foreach} block");
        if (word(stop) === "foreachelse") {
          elseBody = p.parseUntil((s) => isTag(s, ["/foreach"]));
          p.expectStop((s) => isTag(s, ["/foreach"]), "{foreach} block");
        }
        return { kind: "for", name, keyName,
          iter: liftExpr(iterSrc, "smarty", losses), body, else: elseBody };
      }
      case "for": {
        const m = /^\$([A-Za-z_]\w*)\s*=\s*([\s\S]+?)\s+to\s+([\s\S]+)$/.exec(rest);
        if (!m) throw new Error(`smarty: bad {for} header: ${rest}`);
        const body = p.parseUntil((s) => isTag(s, ["/for"]));
        p.expectStop((s) => isTag(s, ["/for"]), "{for} block");
        return { kind: "for", name: m[1]!,
          iter: { kind: "binary", op: "..",
            left: liftExpr(m[2]!, "smarty", losses),
            right: liftExpr(m[3]!, "smarty", losses) }, body };
      }
      case "while": {
        const body = p.parseUntil((s) => isTag(s, ["/while"]));
        p.expectStop((s) => isTag(s, ["/while"]), "{while} block");
        return { kind: "while", cond: liftExpr(rest, "smarty", losses), body };
      }
      case "assign": {
        const attrs = parseSmartyAttrs(rest);
        if (attrs.var && attrs.value !== undefined)
          return { kind: "set", name: unquote(attrs.var),
            expr: liftExpr(attrs.value, "smarty", losses) };
        const m = /^["']?([A-Za-z_]\w*)["']?\s+([\s\S]+)$/.exec(rest);
        if (m) return { kind: "set", name: m[1]!,
          expr: liftExpr(m[2]!, "smarty", losses) };
        throw new Error(`smarty: bad {assign}: ${rest}`);
      }
      case "capture": {
        const attrs = parseSmartyAttrs(rest);
        const name = unquote(attrs.name ?? attrs.assign ?? rest);
        const body = p.parseUntil((s) => isTag(s, ["/capture"]));
        p.expectStop((s) => isTag(s, ["/capture"]), "{capture} block");
        return { kind: "set", name, body };
      }
      case "include": {
        const attrs = parseSmartyAttrs(rest);
        const path = unquote(attrs.file ?? "");
        const args: Record<string, Expr> = {};
        for (const [k, v] of Object.entries(attrs))
          if (k !== "file") args[k] = liftExpr(v, "smarty", losses);
        return { kind: "include", path,
          args: Object.keys(args).length ? args : undefined };
      }
      case "extends": {
        const attrs = parseSmartyAttrs(rest);
        return { kind: "extends", path: unquote(attrs.file ?? rest) };
      }
      case "block": {
        const attrs = parseSmartyAttrs(rest);
        const name = unquote(attrs.name ?? rest.split(/\s/)[0]!);
        const body = p.parseUntil((s) => isTag(s, ["/block"]));
        p.expectStop((s) => isTag(s, ["/block"]), "{block}");
        const superNode: TplNode = { kind: "output", escaped: true,
          expr: { kind: "call", callee: { kind: "name", name: "$super" },
            args: [] } };
        if (/\bappend\b/.test(rest))
          return { kind: "block", name, body: [superNode, ...body] };
        if (/\bprepend\b/.test(rest))
          return { kind: "block", name, body: [...body, superNode] };
        return { kind: "block", name, body };
      }
      case "break": case "continue":
        return { kind: w };
      case "section": {
        const attrs = parseSmartyAttrs(rest);
        const secName = unquote(attrs.name ?? "");
        if (!secName || !attrs.loop)
          throw new Error(`smarty: bad {section} header: ${rest}`);
        const body = p.parseUntil((s2) => isTag(s2, ["sectionelse", "/section"]));
        let elseBody: TplNode[] | undefined;
        const stop = p.expectStop((s2) => isTag(s2, ["sectionelse", "/section"]),
          "{section} block");
        if (word(stop) === "sectionelse") {
          elseBody = p.parseUntil((s2) => isTag(s2, ["/section"]));
          p.expectStop((s2) => isTag(s2, ["/section"]), "{section} block");
        }
        const extra = ["start", "step", "max", "show"]
          .filter((k) => attrs[k] !== undefined);
        losses.t1("smarty/section",
          `{section} bridged as for loop; ${secName} index bridged as loop.index0` +
          (extra.length ? `; ${extra.join("/")} attribute(s) dropped` : ""));
        const rewritten = mapNodeExprs(body, (e) => mapExpr(e, (x) => {
          // $smarty.section.<name>.<meta>
          if (x.kind === "member" && x.object.kind === "member" &&
              x.object.name === secName &&
              x.object.object.kind === "member" &&
              x.object.object.name === "section")
            return { kind: "member", object: { kind: "name", name: "loop" },
              name: x.name === "index" ? "index0"
                : x.name === "iteration" ? "index"
                : x.name === "total" ? "length" : x.name };
          if (x.kind === "index" && x.index.kind === "name" &&
              x.index.name === secName)
            return { kind: "index", object: x.object,
              index: { kind: "member", object: { kind: "name", name: "loop" },
                name: "index0" } };
          return null;
        }));
        return { kind: "for", name: "item",
          iter: liftExpr(attrs.loop, "smarty", losses),
          body: rewritten, else: elseBody };
      }
      case "function": {
        const attrs = parseSmartyAttrs(rest);
        const name = unquote(attrs.name ?? "");
        const params: Param[] = Object.entries(attrs)
          .filter(([k]) => k !== "name")
          .map(([k, v]) => ({ name: k,
            default: liftExpr(v, "smarty", losses) }));
        const body = p.parseUntil((s) => isTag(s, ["/function"]));
        p.expectStop((s) => isTag(s, ["/function"]), "{function}");
        return { kind: "macro", name, params, body };
      }
      case "call": {
        const attrs = parseSmartyAttrs(rest);
        const name = unquote(attrs.name ?? "");
        const entries = Object.entries(attrs).filter(([k]) => k !== "name")
          .map(([k, v]) => ({ key: { kind: "string" as const, value: k },
            value: liftExpr(v, "smarty", losses) }));
        losses.t1("smarty/call",
          "{call} bridged as macro call with named arguments");
        return { kind: "output", escaped: false,
          expr: { kind: "call", callee: { kind: "name", name },
            args: entries.length ? [{ kind: "map", entries }] : [] } };
      }
      case "strip": case "nocache": {
        const body = p.parseUntil((s2) => isTag(s2, [`/${w}`]));
        p.expectStop((s2) => isTag(s2, [`/${w}`]), `{${w}} block`);
        losses.t1(`smarty/${w}`,
          w === "strip"
            ? "{strip} bridged by collapsing whitespace in literal text only"
            : "{nocache} bridged as plain body; cache exemption dropped");
        if (w !== "strip") return { kind: "fragment", body };
        const squeeze = (nodes: TplNode[]): TplNode[] => nodes.map((n) =>
          n.kind === "text"
            ? { ...n, text: n.text.replace(/>\s+</g, "><")
                .replace(/\n[ \t]+/g, "\n").replace(/[ \t]+\n/g, "\n") }
            : "body" in n && n.body
              ? { ...n, body: squeeze(n.body) } as TplNode : n);
        return { kind: "fragment", body: squeeze(body) };
      }
      case "append": {
        const attrs = parseSmartyAttrs(rest);
        if (attrs.var && attrs.value !== undefined) {
          losses.t1("smarty/append",
            "{append} bridged as assignment; append-to-array semantics differ");
          return { kind: "set", name: unquote(attrs.var),
            expr: liftExpr(attrs.value, "smarty", losses) };
        }
        losses.t1("smarty/append", "{append} kept raw (unmodelled)");
        return { kind: "raw", lang: "smarty", source: seg.raw };
      }
      default: {
        if (w.startsWith("/"))
          throw new Error(`smarty: unexpected {${w}} with no open block`);
        if (/^[A-Za-z_]\w*$/.test(w) &&
            (rest === "" || /^[A-Za-z_]\w*\s*=/.test(rest))) {
          const attrs = parseSmartyAttrs(rest);
          const entries = Object.entries(attrs).map(([k, v]) => ({
            key: { kind: "string" as const, value: k },
            value: liftExpr(v, "smarty", losses) }));
          losses.t1("smarty/function-call",
            `{${w}} bridged as macro call with named arguments`);
          return { kind: "output", escaped: false,
            expr: { kind: "call", callee: { kind: "name", name: w },
              args: entries.length ? [{ kind: "map", entries }] : [] } };
        }
        const endWord = `/${w}`;
        // block plugin? capture if a matching close exists ahead
        const hasClose = p.segs.slice(p.pos).some((s) => isTag(s, [endWord]));
        if (hasClose) {
          let source = seg.raw;
          let depth = 1;
          while (p.peek() && depth > 0) {
            const s = p.next();
            source += s.raw;
            if (isTag(s, [w])) depth++;
            if (isTag(s, [endWord])) depth--;
          }
          losses.t1(`smarty/${w}`, `{${w}} block kept raw (unmodelled)`);
          return { kind: "raw", lang: "smarty", source };
        }
        losses.t1(`smarty/${w}`, `{${w}} kept raw (unmodelled)`);
        return { kind: "raw", lang: "smarty", source: seg.raw };
      }
    }
  };
  const parser = new SegParser(segs, "smarty", handle);
  return parser.parseUntil(() => false);
}

/** Smarty tag attributes: name=value name="quoted" name=$var */
function parseSmartyAttrs(src: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Za-z_][\w]*)\s*=\s*("[^"]*"|'[^']*'|\$[A-Za-z_][\w]*(?:[.\->][\w]+)*|[^\s}]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) out[m[1]!] = m[2]!;
  return out;
}

// ------------------------------------------- Velocity lift
function scanVelocity(src: string): Seg[] {
  const segs: Seg[] = [];
  let i = 0, textStart = 0;
  const pushText = (end: number) => {
    if (end > textStart)
      segs.push({ type: "text", text: src.slice(textStart, end),
        flavor: "", raw: src.slice(textStart, end) });
  };
  const balanced = (from: number): number => {
    let depth = 0, quote = "";
    for (let j = from; j < src.length; j++) {
      const c = src[j]!;
      if (quote) {
        if (c === "\\") j++;
        else if (c === quote) quote = "";
        continue;
      }
      if (c === '"' || c === "'") quote = c;
      else if (c === "(") depth++;
      else if (c === ")") { depth--; if (depth === 0) return j + 1; }
    }
    throw new Error("velocity: unbalanced parentheses");
  };
  while (i < src.length) {
    if (src.startsWith("##", i)) {
      const end = src.indexOf("\n", i);
      const stop = end < 0 ? src.length : end;
      pushText(i);
      segs.push({ type: "tag", flavor: "comment",
        text: src.slice(i + 2, stop), raw: src.slice(i, stop) });
      i = textStart = stop;
      continue;
    }
    if (src.startsWith("#*", i)) {
      const end = src.indexOf("*#", i + 2);
      if (end < 0) throw new Error("velocity: unclosed #* comment");
      pushText(i);
      segs.push({ type: "tag", flavor: "comment",
        text: src.slice(i + 2, end), raw: src.slice(i, end + 2) });
      i = textStart = end + 2;
      continue;
    }
    if (src.startsWith("#[[", i)) {
      const end = src.indexOf("]]#", i + 3);
      if (end < 0) throw new Error("velocity: unclosed #[[ raw");
      pushText(i);
      const literal = src.slice(i + 3, end);
      segs.push({ type: "text", text: literal, flavor: "", raw: literal });
      i = textStart = end + 3;
      continue;
    }
    if (src[i] === "\\" && (src[i + 1] === "$" || src[i + 1] === "#")) {
      pushText(i);
      segs.push({ type: "text", text: src[i + 1]!, flavor: "",
        raw: src.slice(i, i + 2) });
      i = textStart = i + 2;
      continue;
    }
    if (src[i] === "#") {
      const m = /^#([A-Za-z]+)/.exec(src.slice(i));
      if (m) {
        pushText(i);
        let j = i + m[0].length;
        let args = "";
        let k = j;
        while (src[k] === " " || src[k] === "\t") k++;
        if (src[k] === "(") {
          const end = balanced(k);
          args = src.slice(k + 1, end - 1);
          j = end;
        }
        segs.push({ type: "tag", flavor: "directive",
          text: args ? `${m[1]} ${args}` : m[1]!,
          raw: src.slice(i, j) });
        i = textStart = j;
        continue;
      }
    }
    if (src[i] === "$") {
      const m = /^\$(!)?(\{[^}]*\}|[A-Za-z_]\w*)/.exec(src.slice(i));
      if (m) {
        pushText(i);
        let j = i + m[0].length;
        let ref = m[2]!.startsWith("{") ? m[2]!.slice(1, -1) : m[2]!;
        // chain .prop / .method(args) / [index]
        for (;;) {
          const chain = /^\.([A-Za-z_]\w*)/.exec(src.slice(j));
          if (chain) {
            ref += chain[0];
            j += chain[0].length;
            if (src[j] === "(") {
              const end = balanced(j);
              ref += src.slice(j, end);
              j = end;
            }
            continue;
          }
          if (src[j] === "[") {
            const end = src.indexOf("]", j);
            if (end < 0) break;
            ref += src.slice(j, end + 1);
            j = end + 1;
            continue;
          }
          break;
        }
        segs.push({ type: "tag", flavor: m[1] ? "quiet-output" : "output",
          text: ref, raw: src.slice(i, j) });
        i = textStart = j;
        continue;
      }
    }
    i++;
  }
  pushText(src.length);
  return segs;
}

function liftVelocity(src: string, cfg: Cfg, losses: Losses): TplNode[] {
  void cfg;
  const segs = scanVelocity(src);
  const isDir = (s: Seg, words: string[]) =>
    s.flavor === "directive" && words.includes(tagWord(s));
  const handle = (seg: Seg, p: SegParser): TplNode | null => {
    if (seg.flavor === "comment")
      return { kind: "comment", text: seg.text.trim() };
    if (seg.flavor === "output" || seg.flavor === "quiet-output") {
      const expr = liftExpr(
        seg.text.startsWith("$") ? seg.text : `$${seg.text}`,
        "velocity", losses);
      return { kind: "output", expr, escaped: false,
        filters: seg.flavor === "quiet-output"
          ? [{ name: "default", args: [{ kind: "string", value: "" }] }]
          : undefined };
    }
    const word = tagWord(seg);
    const rest = tagRest(seg);
    switch (word) {
      case "if": {
        const branches: { cond: Expr; body: TplNode[] }[] = [];
        let cond = rest;
        let elseBody: TplNode[] | undefined;
        for (;;) {
          const body = p.parseUntil((s) => isDir(s, ["elseif", "else", "end"]));
          branches.push({ cond: liftExpr(cond, "velocity", losses), body });
          const stop = p.expectStop((s) => isDir(s, ["elseif", "else", "end"]),
            "#if block");
          const w = tagWord(stop);
          if (w === "elseif") { cond = tagRest(stop); continue; }
          if (w === "else") {
            elseBody = p.parseUntil((s) => isDir(s, ["end"]));
            p.expectStop((s) => isDir(s, ["end"]), "#if block");
          }
          break;
        }
        return { kind: "if", branches, else: elseBody };
      }
      case "foreach": {
        const m = /^\$([A-Za-z_]\w*)\s+in\s+([\s\S]+)$/.exec(rest);
        if (!m) throw new Error(`velocity: bad #foreach header: ${rest}`);
        const body = p.parseUntil((s) => isDir(s, ["end"]));
        p.expectStop((s) => isDir(s, ["end"]), "#foreach block");
        return { kind: "for", name: m[1]!,
          iter: liftExpr(m[2]!, "velocity", losses), body };
      }
      case "set": {
        const m = /^\$([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/.exec(rest);
        if (!m) throw new Error(`velocity: bad #set: ${rest}`);
        return { kind: "set", name: m[1]!,
          expr: liftExpr(m[2]!, "velocity", losses) };
      }
      case "parse": case "include": {
        if (word === "include")
          losses.t1("velocity/include",
            "#include inserts file literally (unparsed); bridged as include");
        return { kind: "include", path: unquote(rest.split(",")[0]!) };
      }
      case "macro": {
        const parts = rest.split(/\s+/);
        const name = parts[0]!;
        const params = parts.slice(1).map((x) =>
          ({ name: x.replace(/^\$/, "") }));
        const body = p.parseUntil((s) => isDir(s, ["end"]));
        p.expectStop((s) => isDir(s, ["end"]), "#macro block");
        return { kind: "macro", name, params, body };
      }
      case "define": {
        const m = /^\$([A-Za-z_]\w*)$/.exec(rest);
        const body = p.parseUntil((s) => isDir(s, ["end"]));
        p.expectStop((s) => isDir(s, ["end"]), "#define block");
        return { kind: "set", name: m?.[1] ?? rest, body };
      }
      case "break":
        return { kind: "break" };
      case "stop":
        return { kind: "raw", lang: "velocity", source: seg.raw };
      default: {
        if (word === "else" || word === "elseif" || word === "end")
          throw new Error(`velocity: unexpected #${word} with no open block`);
        // macro call #name(args) or block form #name(args) ... #end
        if (seg.raw.includes("(")) {
          const args = rest
            ? splitTopLevel(rest, ",").map((a) =>
                liftExpr(a, "velocity", losses))
            : [];
          const call: TplNode = { kind: "output", escaped: false,
            expr: { kind: "call", callee: { kind: "name", name: word }, args } };
          // block form only if an #end exists that is not claimed by a
          // nested block opener before it — approximate: next directive
          // is not a block opener and an #end follows at this level.
          const ahead = p.segs.slice(p.pos);
          const firstDir = ahead.find((s2) => s2.flavor === "directive");
          if (firstDir && tagWord(firstDir) === "end") {
            const body = p.parseUntil((s2) => isDir(s2, ["end"]));
            p.expectStop((s2) => isDir(s2, ["end"]), `#${word} block`);
            if (body.some((n) => n.kind !== "text" || n.text.trim())) {
              losses.t1(`velocity/${word}`,
                "block macro call bridged as capture into $bodyContent plus call");
              return { kind: "fragment", body: [
                { kind: "set", name: "bodyContent", body }, call] };
            }
          }
          return call;
        }
        const hasEnd = p.segs.slice(p.pos).some((s) => isDir(s, ["end"]));
        losses.t1(`velocity/${word}`,
          `#${word} kept raw (unmodelled${hasEnd ? " block" : ""})`);
        return { kind: "raw", lang: "velocity", source: seg.raw };
      }
    }
  };
  const parser = new SegParser(segs, "velocity", handle);
  return parser.parseUntil(() => false);
}

// ------------------------------------------- FreeMarker lift
function scanFreemarker(src: string): Seg[] {
  const segs: Seg[] = [];
  let i = 0, textStart = 0;
  const pushText = (end: number) => {
    if (end > textStart)
      segs.push({ type: "text", text: src.slice(textStart, end),
        flavor: "", raw: src.slice(textStart, end) });
  };
  while (i < src.length) {
    if (src.startsWith("<#--", i)) {
      const end = src.indexOf("-->", i + 4);
      if (end < 0) throw new Error("freemarker: unclosed <#-- comment");
      pushText(i);
      segs.push({ type: "tag", flavor: "comment",
        text: src.slice(i + 4, end), raw: src.slice(i, end + 3) });
      i = textStart = end + 3;
      continue;
    }
    const dollar = src.startsWith("${", i) || src.startsWith("#{", i);
    const directive = src.startsWith("<#", i) || src.startsWith("</#", i) ||
      src.startsWith("<@", i) || src.startsWith("</@", i);
    if (dollar) {
      // find matching } respecting quotes/nesting
      let j = i + 2, depth = 1, quote = "";
      while (j < src.length && depth > 0) {
        const c = src[j]!;
        if (quote) {
          if (c === "\\") j++;
          else if (c === quote) quote = "";
        } else if (c === '"' || c === "'") quote = c;
        else if (c === "{") depth++;
        else if (c === "}") depth--;
        j++;
      }
      if (depth > 0) throw new Error("freemarker: unclosed ${");
      pushText(i);
      segs.push({ type: "tag", flavor: "output",
        text: src.slice(i + 2, j - 1), raw: src.slice(i, j) });
      i = textStart = j;
      continue;
    }
    if (directive) {
      const closeDir = src.startsWith("</", i);
      const openLen = closeDir ? 3 : 2;
      let j = i + openLen, quote = "", paren = 0;
      while (j < src.length) {
        const c = src[j]!;
        if (quote) {
          if (c === "\\") j++;
          else if (c === quote) quote = "";
        } else if (c === '"' || c === "'") quote = c;
        else if (c === "(") paren++;
        else if (c === ")") paren--;
        else if (c === ">" && paren === 0) break;
        j++;
      }
      if (j >= src.length) throw new Error("freemarker: unclosed directive");
      pushText(i);
      const user = src[i + openLen - 1] === "@";
      segs.push({ type: "tag",
        flavor: user ? (closeDir ? "user-close" : "user") : (closeDir ? "close" : "directive"),
        text: src.slice(i + openLen, j), raw: src.slice(i, j + 1) });
      i = textStart = j + 1;
      continue;
    }
    i++;
  }
  pushText(src.length);
  return segs;
}

function liftFreemarker(src: string, cfg: Cfg, losses: Losses): TplNode[] {
  const segs = scanFreemarker(src);
  const isDir = (s: Seg, words: string[]) =>
    (s.flavor === "directive" || s.flavor === "close") &&
    words.includes(tagWord(s));
  const handle = (seg: Seg, p: SegParser): TplNode | null => {
    if (seg.flavor === "comment")
      return { kind: "comment", text: seg.text.trim() };
    if (seg.flavor === "output")
      return outputNode(seg.text, "freemarker", cfg.escaped, losses);
    if (seg.flavor === "user" || seg.flavor === "user-close") {
      if (seg.flavor === "user-close")
        throw new Error("freemarker: unexpected </@...> close");
      const name = tagWord(seg);
      const attrSrc = seg.text.trim().slice(name.length)
        .replace(/\/$/, "").trim();
      const entries: { key: Expr; value: Expr }[] = [];
      const attrRe = /([A-Za-z_]\w*)\s*=\s*("[^"]*"|'[^']*'|[^\s;]+)/g;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(attrSrc)))
        entries.push({ key: { kind: "string", value: am[1]! },
          value: liftExpr(am[2]!, "freemarker", losses) });
      if (/;/.test(attrSrc))
        losses.t1(`freemarker/directive-${name}`,
          "user-directive loop variables (; ...) kept unmodelled");
      const call: TplNode = { kind: "output", escaped: false,
        expr: { kind: "call", callee: { kind: "name", name },
          args: entries.length ? [{ kind: "map", entries }] : [] } };
      losses.t1(`freemarker/directive-${name}`,
        `<@${name}> bridged as macro call with named arguments`);
      if (seg.text.trim().endsWith("/")) return call;
      const body = p.parseUntil((s2) => s2.flavor === "user-close");
      p.expectStop((s2) => s2.flavor === "user-close", `<@${name}> block`);
      if (body.some((n) => n.kind !== "text" || n.text.trim())) {
        losses.t1(`freemarker/directive-${name}`,
          "nested content bridged as body rendered after the call (<#nested> position differs)");
        return { kind: "fragment", body: [call, ...body] };
      }
      return call;
    }
    const word = tagWord(seg);
    const rest = tagRest(seg).replace(/\/$/, "").trim();
    switch (word) {
      case "if": {
        const branches: { cond: Expr; body: TplNode[] }[] = [];
        let cond = rest;
        let elseBody: TplNode[] | undefined;
        for (;;) {
          const body = p.parseUntil((s) => (s.flavor === "directive" && ["elseif", "else"].includes(tagWord(s))) || (s.flavor === "close" && tagWord(s) === "if"));
          branches.push({ cond: liftExpr(cond, "freemarker", losses), body });
          const stop = p.expectStop((s) => (s.flavor === "directive" && ["elseif", "else"].includes(tagWord(s))) || (s.flavor === "close" && tagWord(s) === "if"),
            "<#if> block");
          const w = tagWord(stop);
          if (stop.flavor === "close") break;
          if (w === "elseif") { cond = tagRest(stop); continue; }
          if (w === "else") {
            elseBody = p.parseUntil((s) =>
              s.flavor === "close" && tagWord(s) === "if");
            p.expectStop((s) => s.flavor === "close" && tagWord(s) === "if",
              "<#if> block");
          }
          break;
        }
        return { kind: "if", branches, else: elseBody };
      }
      case "list": {
        const m = /^([\s\S]+?)\s+as\s+([A-Za-z_]\w*)\s*(?:,\s*([A-Za-z_]\w*))?$/
          .exec(rest);
        if (!m) {
          // <#list items> header <#items as x> body </#items> footer
          // <#else> empty </#list>
          const header = p.parseUntil((s2) =>
            (s2.flavor === "directive" && ["items", "else"].includes(tagWord(s2))) ||
            (s2.flavor === "close" && tagWord(s2) === "list"));
          const stop = p.expectStop((s2) =>
            (s2.flavor === "directive" && ["items", "else"].includes(tagWord(s2))) ||
            (s2.flavor === "close" && tagWord(s2) === "list"), "<#list> block");
          if (tagWord(stop) !== "items") {
            losses.t1("freemarker/list-items",
              "<#list> without as/items bridged as plain body");
            return { kind: "fragment", body: header };
          }
          const im = /as\s+([A-Za-z_]\w*)\s*(?:,\s*([A-Za-z_]\w*))?$/
            .exec(tagRest(stop));
          const itemBody = p.parseUntil((s2) =>
            s2.flavor === "close" && tagWord(s2) === "items");
          p.expectStop((s2) => s2.flavor === "close" && tagWord(s2) === "items",
            "<#items> block");
          const footer = p.parseUntil((s2) =>
            (s2.flavor === "directive" && tagWord(s2) === "else") ||
            (s2.flavor === "close" && tagWord(s2) === "list"));
          let elseBody: TplNode[] | undefined;
          const stop2 = p.expectStop((s2) =>
            (s2.flavor === "directive" && tagWord(s2) === "else") ||
            (s2.flavor === "close" && tagWord(s2) === "list"), "<#list> block");
          if (tagWord(stop2) === "else" && stop2.flavor === "directive") {
            elseBody = p.parseUntil((s2) =>
              s2.flavor === "close" && tagWord(s2) === "list");
            p.expectStop((s2) => s2.flavor === "close" && tagWord(s2) === "list",
              "<#list> block");
          }
          losses.t1("freemarker/list-items",
            "<#list>/<#items> bridged as for loop; header/footer render even when empty");
          return { kind: "fragment", body: [
            ...header,
            { kind: "for", name: im?.[2] ?? im?.[1] ?? "item",
              keyName: im?.[2] ? im[1] : undefined,
              iter: liftExpr(rest, "freemarker", losses),
              body: itemBody, else: elseBody },
            ...footer] };
        }
        const isListStop = (s2: Seg) =>
          (s2.flavor === "directive" && ["else", "sep"].includes(tagWord(s2))) ||
          (s2.flavor === "close" && tagWord(s2) === "list");
        let body = p.parseUntil(isListStop);
        let elseBody: TplNode[] | undefined;
        let stop = p.expectStop(isListStop, "<#list> block");
        if (tagWord(stop) === "sep" && stop.flavor === "directive") {
          const sepBody = p.parseUntil((s2) =>
            (s2.flavor === "directive" && tagWord(s2) === "else") ||
            (s2.flavor === "close" && ["list", "sep"].includes(tagWord(s2))));
          stop = p.expectStop((s2) =>
            (s2.flavor === "directive" && tagWord(s2) === "else") ||
            (s2.flavor === "close" && ["list", "sep"].includes(tagWord(s2))),
            "<#list> block");
          losses.t1("freemarker/sep",
            "<#sep> bridged as separator shown when not the last item");
          body = [...body, { kind: "if", branches: [{
            cond: { kind: "unary", op: "!",
              expr: { kind: "member",
                object: { kind: "name", name: "loop" }, name: "last" } },
            body: sepBody }] }];
          if (tagWord(stop) === "sep") {
            // </#sep>: remainder until else/close is list footer
            const footer = p.parseUntil((s2) =>
              (s2.flavor === "directive" && tagWord(s2) === "else") ||
              (s2.flavor === "close" && tagWord(s2) === "list"));
            if (footer.some((n) => n.kind !== "text" || n.text.trim()))
              body = [...body, ...footer];
            stop = p.expectStop((s2) =>
              (s2.flavor === "directive" && tagWord(s2) === "else") ||
              (s2.flavor === "close" && tagWord(s2) === "list"),
              "<#list> block");
          }
        }
        if (tagWord(stop) === "else" && stop.flavor === "directive") {
          elseBody = p.parseUntil((s2) =>
            s2.flavor === "close" && tagWord(s2) === "list");
          p.expectStop((s2) => s2.flavor === "close" && tagWord(s2) === "list",
            "<#list> block");
        }
        return { kind: "for", name: m[3] ?? m[2],
          keyName: m[3] ? m[2] : undefined,
          iter: liftExpr(m[1]!, "freemarker", losses), body, else: elseBody };
      }
      case "switch": {
        const subject = liftExpr(rest, "freemarker", losses);
        const cases: { value?: Expr; body: TplNode[]; breaks: boolean }[] = [];
        const isCaseStop = (s2: Seg) =>
          (s2.flavor === "directive" &&
            ["case", "default", "break"].includes(tagWord(s2))) ||
          (s2.flavor === "close" && tagWord(s2) === "switch");
        p.parseUntil((s2) =>
          (s2.flavor === "directive" &&
            ["case", "default"].includes(tagWord(s2))) ||
          (s2.flavor === "close" && tagWord(s2) === "switch"));
        let pending: Seg | null = p.expectStop((s2) =>
          (s2.flavor === "directive" &&
            ["case", "default"].includes(tagWord(s2))) ||
          (s2.flavor === "close" && tagWord(s2) === "switch"),
          "<#switch> block");
        while (pending && !(pending.flavor === "close" &&
               tagWord(pending) === "switch")) {
          const w = tagWord(pending);
          const body = p.parseUntil(isCaseStop);
          const stop = p.expectStop(isCaseStop, "<#switch> block");
          const breaks = tagWord(stop) === "break" &&
            stop.flavor === "directive";
          cases.push({ value: w === "case"
              ? liftExpr(tagRest(pending), "freemarker", losses) : undefined,
            body, breaks });
          if (breaks) {
            p.parseUntil((s2) =>
              (s2.flavor === "directive" &&
                ["case", "default"].includes(tagWord(s2))) ||
              (s2.flavor === "close" && tagWord(s2) === "switch"));
            pending = p.expectStop((s2) =>
              (s2.flavor === "directive" &&
                ["case", "default"].includes(tagWord(s2))) ||
              (s2.flavor === "close" && tagWord(s2) === "switch"),
              "<#switch> block");
          } else pending = stop;
        }
        const branches: { cond: Expr; body: TplNode[] }[] = [];
        let elseBody: TplNode[] | undefined;
        cases.forEach((c, idx) => {
          let body = [...c.body];
          for (let j = idx; j < cases.length - 1 && !cases[j]!.breaks; j++)
            body = [...body, ...cases[j + 1]!.body];
          if (c.value)
            branches.push({ cond: { kind: "binary", op: "==",
              left: subject, right: c.value }, body });
          else elseBody = body;
        });
        losses.t1("freemarker/switch",
          "<#switch> bridged as if/elseif chain with fallthrough bodies duplicated");
        return { kind: "if", branches, else: elseBody };
      }
      case "assign": case "local": case "global": {
        const eq = rest.indexOf("=");
        if (eq > 0) {
          const name = rest.slice(0, eq).trim();
          return { kind: "set", name,
            expr: liftExpr(rest.slice(eq + 1), "freemarker", losses) };
        }
        const body = p.parseUntil((s) =>
          s.flavor === "close" && tagWord(s) === word);
        p.expectStop((s) => s.flavor === "close" && tagWord(s) === word,
          `<#${word}> block`);
        return { kind: "set", name: rest.trim(), body };
      }
      case "include":
        return { kind: "include", path: unquote(rest.split(/\s/)[0]!) };
      case "macro": case "function": {
        const fm = /^([A-Za-z_]\w*)\s*(?:\(([\s\S]*)\))?\s*([\s\S]*)$/
          .exec(rest)!;
        const name = fm[1]!;
        const paramSrc = fm[2] !== undefined
          ? splitTopLevel(fm[2], ",").map((x) => x.trim()).filter(Boolean)
          : fm[3]!.split(/\s+/).filter(Boolean);
        const params = paramSrc.map((x) => {
          const eq = x.indexOf("=");
          return eq > 0
            ? { name: x.slice(0, eq).trim(),
                default: liftExpr(x.slice(eq + 1), "freemarker", losses) }
            : { name: x };
        });
        let body = p.parseUntil((s) =>
          s.flavor === "close" && tagWord(s) === word);
        p.expectStop((s) => s.flavor === "close" && tagWord(s) === word,
          `<#${word}> block`);
        if (word === "function") {
          losses.t1("freemarker/function",
            "<#function> bridged as macro; <#return> bridged as output of the value");
          body = body.map((n) => {
            if (n.kind === "raw" && n.lang === "freemarker") {
              const rm = /^<#return\s+([\s\S]*?)\s*>$/.exec(n.source.trim());
              if (rm) return { kind: "output", escaped: false,
                expr: liftExpr(rm[1]!, "freemarker", losses) } as TplNode;
            }
            return n;
          });
        }
        return { kind: "macro", name, params, body };
      }
      case "attempt": {
        const body = p.parseUntil((s) =>
          (s.flavor === "directive" && tagWord(s) === "recover") ||
          (s.flavor === "close" && tagWord(s) === "attempt"));
        const stop = p.expectStop((s) =>
          (s.flavor === "directive" && tagWord(s) === "recover") ||
          (s.flavor === "close" && tagWord(s) === "attempt"),
          "<#attempt> block");
        let recover: TplNode[] = [];
        if (tagWord(stop) === "recover" && stop.flavor === "directive") {
          recover = p.parseUntil((s) =>
            s.flavor === "close" && tagWord(s) === "attempt");
          p.expectStop((s) => s.flavor === "close" && tagWord(s) === "attempt",
            "<#attempt> block");
        }
        losses.t1("freemarker/attempt",
          "<#attempt> bridged as its body; <#recover> error fallback dropped" +
          (recover.length ? "" : " (none present)"));
        return { kind: "fragment", body };
      }
      case "import": {
        const im = /^("[^"]*"|'[^']*')\s+as\s+([A-Za-z_]\w*)$/.exec(rest);
        if (!im) {
          losses.t1("freemarker/import", "<#import> kept raw (unmodelled form)");
          return { kind: "raw", lang: "freemarker", source: seg.raw };
        }
        return { kind: "import", path: unquote(im[1]!), alias: im[2]! };
      }
      case "escape": case "noescape": {
        const body = p.parseUntil((s) =>
          s.flavor === "close" && tagWord(s) === word);
        p.expectStop((s) => s.flavor === "close" && tagWord(s) === word,
          `<#${word}> block`);
        const flip = (nodes: TplNode[]): TplNode[] => nodes.map((n) => {
          if (n.kind === "output")
            return { ...n, escaped: word === "escape" };
          if ("body" in n && n.body)
            return { ...n, body: flip(n.body) } as TplNode;
          if (n.kind === "if")
            return { ...n,
              branches: n.branches.map((b) => ({ ...b, body: flip(b.body) })),
              else: n.else ? flip(n.else) : undefined };
          return n;
        });
        losses.t1(`freemarker/${word}`,
          `<#${word}> folded into output escaping flags`);
        return { kind: "fragment", body: flip(body) };
      }
      case "compress": {
        const body = p.parseUntil((s) =>
          s.flavor === "close" && tagWord(s) === "compress");
        p.expectStop((s) => s.flavor === "close" && tagWord(s) === "compress",
          "<#compress> block");
        losses.t1("freemarker/compress",
          "<#compress> bridged by collapsing whitespace in literal text only");
        const squeeze = (nodes: TplNode[]): TplNode[] => nodes.map((n) =>
          n.kind === "text"
            ? { ...n, text: n.text.replace(/>\s+</g, "><")
                .replace(/\n[ \t]+/g, "\n").replace(/[ \t]+\n/g, "\n") }
            : "body" in n && n.body
              ? { ...n, body: squeeze(n.body) } as TplNode : n);
        return { kind: "fragment", body: squeeze(body) };
      }
      case "noparse": {
        let text = "";
        while (p.peek()) {
          const s = p.next();
          if (s.flavor === "close" && tagWord(s) === "noparse") break;
          text += s.raw;
          if (!p.peek()) throw new Error("freemarker: unclosed <#noparse>");
        }
        return { kind: "text", text };
      }
      case "break": case "continue":
        return { kind: word };
      case "nested": {
        losses.t1("freemarker/nested",
          "<#nested> bridged as caller() output");
        return { kind: "output", escaped: false,
          expr: { kind: "call", callee: { kind: "name", name: "caller" },
            args: rest ? splitTopLevel(rest, ",").map((a) =>
              liftExpr(a, "freemarker", losses)) : [] } };
      }
      case "return": case "flush": case "stop":
        return { kind: "raw", lang: "freemarker", source: seg.raw };
      default: {
        if (seg.flavor === "close" || word === "else" || word === "elseif")
          throw new Error(`freemarker: unexpected <#${word}> with no open block`);
        const hasClose = p.segs.slice(p.pos).some((s) =>
          s.flavor === "close" && tagWord(s) === word);
        if (hasClose && !seg.text.trim().endsWith("/")) {
          let source = seg.raw;
          let depth = 1;
          while (p.peek() && depth > 0) {
            const s = p.next();
            source += s.raw;
            if (s.flavor === "directive" && tagWord(s) === word) depth++;
            if (s.flavor === "close" && tagWord(s) === word) depth--;
          }
          losses.t1(`freemarker/${word}`,
            `<#${word}> block kept raw (unmodelled)`);
          return { kind: "raw", lang: "freemarker", source };
        }
        losses.t1(`freemarker/${word}`,
          `<#${word}> kept raw (unmodelled)`);
        return { kind: "raw", lang: "freemarker", source: seg.raw };
      }
    }
  };
  const parser = new SegParser(segs, "freemarker", handle);
  return parser.parseUntil(() => false);
}

/** Map every Expr in a node tree (for context rewrites). */
function mapNodeExprs(nodes: TplNode[], fn: (e: Expr) => Expr): TplNode[] {
  return nodes.map((n): TplNode => {
    switch (n.kind) {
      case "output": return { ...n, expr: fn(n.expr),
        filters: n.filters?.map((f) => ({ ...f, args: f.args.map(fn) })) };
      case "if": return { ...n,
        branches: n.branches.map((b) => ({ cond: fn(b.cond),
          body: mapNodeExprs(b.body, fn) })),
        else: n.else ? mapNodeExprs(n.else, fn) : undefined };
      case "for": return { ...n, iter: fn(n.iter),
        body: mapNodeExprs(n.body, fn),
        else: n.else ? mapNodeExprs(n.else, fn) : undefined };
      case "while": return { ...n, cond: fn(n.cond),
        body: mapNodeExprs(n.body, fn) };
      case "section": return { ...n, path: fn(n.path),
        body: mapNodeExprs(n.body, fn) };
      case "set": return { ...n, expr: n.expr ? fn(n.expr) : undefined,
        body: n.body ? mapNodeExprs(n.body, fn) : undefined };
      case "block": case "macro": case "fragment":
        return { ...n, body: mapNodeExprs(n.body, fn) };
      case "include": return { ...n, args: n.args
        ? Object.fromEntries(Object.entries(n.args).map(([k, v]) => [k, fn(v)]))
        : undefined };
      default: return n;
    }
  });
}

function mapExpr(e: Expr, fn: (e: Expr) => Expr | null): Expr {
  const hit = fn(e);
  if (hit) return hit;
  const out: Record<string, unknown> = { ...(e as Record<string, unknown>) };
  for (const k of Object.keys(out)) {
    const v = out[k];
    if (Array.isArray(v))
      out[k] = v.map((x) =>
        x && typeof x === "object" && "kind" in x ? mapExpr(x as Expr, fn) : x);
    else if (v && typeof v === "object" && "kind" in v)
      out[k] = mapExpr(v as Expr, fn);
  }
  return out as Expr;
}

/** Handlebars #each body: bare names are item fields, this = item,
 *  @index/@first/@last/@key = loop metadata. Helper callees untouched. */
function renameContext(nodes: TplNode[], varName: string,
                       bound?: Map<string, Expr>): TplNode[] {
  const rx = (e: Expr, isCallee = false): Expr => {
    if (e.kind === "name") {
      if (bound?.has(e.name)) return bound.get(e.name)!;
      if (e.name === "this") return { kind: "name", name: varName };
      if (e.name.startsWith("@")) {
        const meta = e.name === "@index" ? "index0" : e.name === "@first" ? "first"
          : e.name === "@last" ? "last" : e.name === "@key" ? "key" : null;
        if (meta) return { kind: "member",
          object: { kind: "name", name: "loop" }, name: meta };
        return e;
      }
      if (e.name.startsWith("../") || isCallee) return e;
      return { kind: "member", object: { kind: "name", name: varName },
        name: e.name };
    }
    if (e.kind === "member") {
      if (e.object.kind === "name" && bound?.has(e.object.name))
        return { kind: "member", object: bound.get(e.object.name)!, name: e.name };
      if (e.object.kind === "name" && e.object.name === "this")
        return { kind: "member", object: { kind: "name", name: varName },
          name: e.name };
      return { kind: "member", object: rx(e.object), name: e.name };
    }
    if (e.kind === "call")
      return { ...e, callee: rx(e.callee, true), args: e.args.map((a) => rx(a)) };
    const out: Record<string, unknown> = { ...(e as Record<string, unknown>) };
    for (const k of Object.keys(out)) {
      const v = out[k];
      if (Array.isArray(v))
        out[k] = v.map((x) =>
          x && typeof x === "object" && "kind" in x ? rx(x as Expr) : x);
      else if (v && typeof v === "object" && "kind" in v)
        out[k] = rx(v as Expr);
    }
    return out as Expr;
  };
  return mapNodeExprs(nodes, (e) => rx(e));
}

// ------------------------------------------- HTML/XML tokeniser (shared)
type HtmlTok =
  | { type: "text"; text: string }
  | { type: "open"; tag: string; attrs: Record<string, string>;
      raw: string; selfClose: boolean }
  | { type: "close"; tag: string; raw: string }
  | { type: "comment"; text: string; raw: string }
  | { type: "decl"; raw: string };

const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img",
  "input", "link", "meta", "param", "source", "track", "wbr"]);

function htmlTokens(src: string): HtmlTok[] {
  const toks: HtmlTok[] = [];
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt < 0) { toks.push({ type: "text", text: src.slice(i) }); break; }
    if (lt > i) toks.push({ type: "text", text: src.slice(i, lt) });
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      const stop = end < 0 ? src.length : end + 3;
      toks.push({ type: "comment",
        text: src.slice(lt + 4, end < 0 ? src.length : end),
        raw: src.slice(lt, stop) });
      i = stop;
      continue;
    }
    if (src.startsWith("<![CDATA[", lt)) {
      const end = src.indexOf("]]>", lt + 9);
      const stop = end < 0 ? src.length : end + 3;
      toks.push({ type: "text",
        text: src.slice(lt + 9, end < 0 ? src.length : end) });
      i = stop;
      continue;
    }
    // find > respecting quotes
    let j = lt + 1, quote = "";
    while (j < src.length) {
      const c = src[j]!;
      if (quote) { if (c === quote) quote = ""; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === ">") break;
      j++;
    }
    if (j >= src.length) { toks.push({ type: "text", text: src.slice(lt) }); break; }
    const raw = src.slice(lt, j + 1);
    const inner = src.slice(lt + 1, j);
    if (inner.startsWith("!") || inner.startsWith("?")) {
      toks.push({ type: "decl", raw });
    } else if (inner.startsWith("/")) {
      toks.push({ type: "close", tag: inner.slice(1).trim().split(/\s/)[0]!, raw });
    } else {
      const m = /^([A-Za-z][\w:.-]*)/.exec(inner);
      if (!m) { toks.push({ type: "text", text: raw }); i = j + 1; continue; }
      const tag = m[1]!;
      const attrs: Record<string, string> = {};
      const attrSrc = inner.slice(tag.length);
      const re = /([^\s=/>]+)(?:\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      let am: RegExpExecArray | null;
      while ((am = re.exec(attrSrc)))
        attrs[am[1]!] = am[3] ?? am[4] ?? am[5] ?? "";
      toks.push({ type: "open", tag, attrs, raw,
        selfClose: /\/\s*$/.test(inner) || VOID_TAGS.has(tag.toLowerCase()) });
    }
    i = j + 1;
  }
  return toks;
}

/** Rebuild an open tag without the named attributes. */
function tagWithout(tok: Extract<HtmlTok, { type: "open" }>,
                    drop: (name: string) => boolean): string {
  const attrs = Object.entries(tok.attrs)
    .filter(([k]) => !drop(k))
    .map(([k, v]) => v === "" ? ` ${k}` : ` ${k}="${v.replace(/"/g, "&quot;")}"`)
    .join("");
  return `<${tok.tag}${attrs}${tok.selfClose && !VOID_TAGS.has(tok.tag.toLowerCase()) ? " /" : ""}>`;
}

// ------------------------------------------- Razor lift
const RAZOR_LINE_DIRECTIVES = new Set([
  "model", "using", "inject", "namespace", "page", "layout", "implements",
  "inherits", "typeparam", "attribute", "addTagHelper", "removeTagHelper",
  "tagHelperPrefix", "preservewhitespace",
]);
const CSS_AT_RULES = new Set([
  "media", "supports", "keyframes", "font-face", "import", "charset",
  "page", "layer", "container", "property", "counter-style", "viewport",
]);

function liftRazor(src: string, cfg: Cfg, losses: Losses): TplNode[] {
  void cfg;
  const nodes: TplNode[] = [];
  let i = 0, text = "";
  const flush = () => {
    if (text) { nodes.push({ kind: "text", text }); text = ""; }
  };
  const balanced = (from: number, open: string, close: string): number => {
    let depth = 0, quote = "";
    for (let j = from; j < src.length; j++) {
      const c = src[j]!;
      if (quote) {
        if (c === "\\") j++;
        else if (c === quote) quote = "";
        continue;
      }
      if (c === '"' || c === "'") quote = c;
      else if (c === open) depth++;
      else if (c === close) { depth--; if (depth === 0) return j + 1; }
    }
    throw new Error(`razor: unbalanced ${open}${close}`);
  };
  // <partial name="x" model="y" /> tag helper in literal text
  const partialRe = /<partial\s+name=(?:"([^"]+)"|'([^']+)')([^>]*)\/>/;

  while (i < src.length) {
    const pm = partialRe.exec(src.slice(i));
    const at = src.indexOf("@", i);
    if (pm && (at < 0 || i + pm.index < at)) {
      text += src.slice(i, i + pm.index);
      flush();
      const modelM = /\b(?:model|for)=(?:"([^"]*)"|'([^']*)')/.exec(pm[3] ?? "");
      const modelSrc = modelM?.[1] ?? modelM?.[2];
      nodes.push({ kind: "include", path: pm[1] ?? pm[2]!,
        args: modelSrc
          ? { model: liftExpr(modelSrc, "csharp", losses) } : undefined });
      i += pm.index + pm[0].length;
      continue;
    }
    if (at < 0) { text += src.slice(i); break; }
    text += src.slice(i, at);
    i = at;
    if (src.startsWith("@*", i)) {
      const end = src.indexOf("*@", i + 2);
      if (end < 0) throw new Error("razor: unclosed @* comment");
      flush();
      nodes.push({ kind: "comment", text: src.slice(i + 2, end).trim() });
      i = end + 2;
      continue;
    }
    if (src.startsWith("@@", i)) { text += "@"; i += 2; continue; }
    if (src.startsWith("@{", i)) {
      const end = balanced(i + 1, "{", "}");
      const code = src.slice(i + 2, end - 1);
      flush();
      for (const stmt of splitTopLevel(code, ";")) {
        const layout = /^Layout\s*=\s*"([^"]*)"$/.exec(stmt);
        const assign = /^(?:var\s+)?([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/.exec(stmt);
        if (layout) nodes.push({ kind: "extends", path: layout[1]! });
        else if (assign) nodes.push({ kind: "set", name: assign[1]!,
          expr: liftExpr(assign[2]!, "csharp", losses) });
        else if (stmt) {
          losses.t1("razor/code", "@{ } code kept raw (unmodelled)");
          nodes.push({ kind: "raw", lang: "razor", source: `@{ ${stmt}; }` });
        }
      }
      i = end;
      continue;
    }
    if (src.startsWith("@(", i)) {
      const end = balanced(i + 1, "(", ")");
      flush();
      nodes.push({ kind: "output",
        expr: liftExpr(src.slice(i + 2, end - 1), "csharp", losses),
        escaped: true });
      i = end;
      continue;
    }
    const wordM = /^@([A-Za-z_]\w*)/.exec(src.slice(i));
    if (!wordM) { text += "@"; i++; continue; }
    const word = wordM[1]!;
    // email-like a@b.com: @ preceded by word char in text
    if (/[A-Za-z0-9]$/.test(text) && !RAZOR_LINE_DIRECTIVES.has(word) &&
        !["if", "foreach", "for", "while", "section", "switch", "try",
          "lock", "using", "code", "functions", "helper"].includes(word)) {
      text += "@"; i++; continue;
    }
    if (CSS_AT_RULES.has(word)) { text += "@"; i++; continue; }
    let j = i + wordM[0].length;
    const skipWs = () => { while (/\s/.test(src[j] ?? "")) j++; };
    const readParen = (): string => {
      skipWs();
      if (src[j] !== "(") return "";
      const end = balanced(j, "(", ")");
      const inner = src.slice(j + 1, end - 1);
      j = end;
      return inner;
    };
    const readBlock = (): TplNode[] => {
      skipWs();
      if (src[j] !== "{") throw new Error(`razor: expected { after @${word}`);
      const end = balanced(j, "{", "}");
      const inner = src.slice(j + 1, end - 1);
      j = end;
      return liftRazor(inner, cfg, losses);
    };
    if (RAZOR_LINE_DIRECTIVES.has(word)) {
      // directive runs to end of line
      const eol = src.indexOf("\n", j);
      const stop = eol < 0 ? src.length : eol;
      flush();
      losses.t1(`razor/${word}`, `@${word} directive kept raw`);
      nodes.push({ kind: "raw", lang: "razor", source: src.slice(i, stop) });
      i = stop;
      continue;
    }
    switch (word) {
      case "if": {
        flush();
        const branches: { cond: Expr; body: TplNode[] }[] = [];
        let cond = readParen();
        let elseBody: TplNode[] | undefined;
        for (;;) {
          branches.push({ cond: liftExpr(cond, "csharp", losses),
            body: readBlock() });
          const save = j;
          skipWs();
          if (/^else\b/.test(src.slice(j))) {
            j += 4;
            skipWs();
            if (/^if\b/.test(src.slice(j))) {
              j += 2;
              cond = readParen();
              continue;
            }
            elseBody = readBlock();
          } else j = save;
          break;
        }
        nodes.push({ kind: "if", branches, else: elseBody });
        i = j;
        continue;
      }
      case "foreach": {
        flush();
        const header = readParen();
        const m = /^(?:var\s+)?\(?\s*([A-Za-z_]\w*)\s*(?:,\s*([A-Za-z_]\w*))?\s*\)?\s+in\s+([\s\S]+)$/
          .exec(header.trim());
        if (!m) throw new Error(`razor: bad @foreach header: ${header}`);
        nodes.push({ kind: "for", name: m[2] ?? m[1],
          keyName: m[2] ? m[1] : undefined,
          iter: liftExpr(m[3]!, "csharp", losses), body: readBlock() });
        i = j;
        continue;
      }
      case "while": {
        flush();
        const cond = readParen();
        nodes.push({ kind: "while",
          cond: liftExpr(cond, "csharp", losses), body: readBlock() });
        i = j;
        continue;
      }
      case "section": {
        flush();
        skipWs();
        const nameM = /^[A-Za-z_]\w*/.exec(src.slice(j));
        const name = nameM?.[0] ?? "";
        j += name.length;
        nodes.push({ kind: "block", name, body: readBlock() });
        i = j;
        continue;
      }
      case "helper": case "functions": case "code": {
        flush();
        skipWs();
        let name: string = word;
        let params: Param[] = [];
        if (word === "helper") {
          const nameM = /^[A-Za-z_]\w*/.exec(src.slice(j));
          name = nameM?.[0] ?? "helper";
          j += name.length;
          params = parseParams(readParen(), "csharp", losses);
          nodes.push({ kind: "macro", name, params, body: readBlock() });
        } else {
          const end = balanced(j, "{", "}");
          losses.t1(`razor/${word}`, `@${word} block kept raw`);
          nodes.push({ kind: "raw", lang: "razor", source: src.slice(i, end) });
          j = end;
        }
        i = j;
        continue;
      }
      case "for": case "switch": case "try": case "lock": {
        flush();
        if (word !== "try") readParen();
        skipWs();
        const end = balanced(j, "{", "}");
        let source = src.slice(i, end);
        j = end;
        // swallow catch/finally chains for try
        if (word === "try") {
          for (;;) {
            const save = j;
            skipWs();
            const cm = /^(catch|finally)\b/.exec(src.slice(j));
            if (!cm) { j = save; break; }
            j += cm[0].length;
            readParen();
            skipWs();
            const e2 = balanced(j, "{", "}");
            source += src.slice(save, e2);
            j = e2;
          }
        }
        losses.t1(`razor/${word}`, `@${word} block kept raw (unmodelled)`);
        nodes.push({ kind: "raw", lang: "razor", source });
        i = j;
        continue;
      }
      default: {
        // implicit expression @Name / @Model.Name / @Html.Raw(...)
        let exprSrc = word;
        if (word === "await") {
          skipWs();
          const wm = /^[A-Za-z_]\w*/.exec(src.slice(j));
          if (wm) { exprSrc = wm[0]; j += wm[0].length; }
        }
        for (;;) {
          if (src.startsWith("?.", j) && /[A-Za-z_]/.test(src[j + 2] ?? "")) {
            const mm = /^\?\.[A-Za-z_]\w*/.exec(src.slice(j))!;
            exprSrc += mm[0];
            j += mm[0].length;
            continue;
          }
          if (src.startsWith("?[", j)) {
            const end = balanced(j + 1, "[", "]");
            exprSrc += src.slice(j, end);
            j = end;
            continue;
          }
          if (src[j] === "." && /[A-Za-z_]/.test(src[j + 1] ?? "")) {
            const mm = /^\.[A-Za-z_]\w*/.exec(src.slice(j))!;
            exprSrc += mm[0];
            j += mm[0].length;
            continue;
          }
          if (src[j] === "(") {
            const end = balanced(j, "(", ")");
            exprSrc += src.slice(j, end);
            j = end;
            continue;
          }
          if (src[j] === "[") {
            const end = balanced(j, "[", "]");
            exprSrc += src.slice(j, end);
            j = end;
            continue;
          }
          break;
        }
        flush();
        const rawM = /^Html\.Raw\(([\s\S]*)\)$/.exec(exprSrc);
        const partialM = /^Html\.(?:Partial|RenderPartial)(?:Async)?\(\s*["']([^"']+)["'](?:\s*,\s*([\s\S]+))?\)$/
          .exec(exprSrc);
        const sectionM = /^RenderSection\(\s*"([^"]+)"/.exec(exprSrc);
        if (rawM) nodes.push({ kind: "output",
          expr: liftExpr(rawM[1]!, "csharp", losses), escaped: false });
        else if (partialM) nodes.push({ kind: "include", path: partialM[1]!,
          args: partialM[2] ? { model: liftExpr(partialM[2], "csharp", losses) } : undefined });
        else if (sectionM) nodes.push({ kind: "yield", name: sectionM[1]! });
        else if (exprSrc === "RenderBody()") nodes.push({ kind: "yield", name: "" });
        else nodes.push({ kind: "output",
          expr: liftExpr(exprSrc, "csharp", losses), escaped: true });
        i = j;
        continue;
      }
    }
  }
  flush();
  return nodes;
}

// ------------------------------------------- Thymeleaf lift
function thymeUtility(e: Expr, losses: Losses): Expr {
  return mapExpr(e, (x) => {
    if (x.kind !== "call" || x.callee.kind !== "member") return null;
    const obj = x.callee.object;
    if (obj.kind !== "name" || !obj.name.startsWith("#")) return null;
    const util = obj.name.slice(1), meth = x.callee.name;
    const a = x.args;
    const filter = (name: string, input: Expr, args: Expr[] = []): Expr =>
      ({ kind: "call", callee: { kind: "name", name: `$filter:${name}` },
        args: [input, ...args] });
    if (util === "strings") {
      if (meth === "toUpperCase") return filter("upper", a[0]!);
      if (meth === "toLowerCase") return filter("lower", a[0]!);
      if (meth === "length") return filter("length", a[0]!);
      if (meth === "trim") return filter("trim", a[0]!);
      if (meth === "contains" || meth === "startsWith" || meth === "endsWith")
        return { kind: "binary",
          op: meth === "contains" ? "contains"
            : meth === "startsWith" ? "starts-with" : "ends-with",
          left: a[0]!, right: a[1]! };
      if (meth === "isEmpty")
        return { kind: "binary", op: "==", left: a[0]!,
          right: { kind: "string", value: "" } };
      if (meth === "defaultString")
        return { kind: "binary", op: "??", left: a[0]!, right: a[1]! };
      if (meth === "replace") return filter("replace", a[0]!, a.slice(1));
      if (meth === "substring") return filter("slice", a[0]!, a.slice(1));
    }
    if ((util === "lists" || util === "sets" || util === "arrays") &&
        (meth === "size" || meth === "length"))
      return filter("length", a[0]!);
    if (util === "lists" && meth === "contains")
      return { kind: "binary", op: "contains", left: a[0]!, right: a[1]! };
    if (util === "dates" && meth === "format") {
      losses.t1("thymeleaf/dates-format",
        "#dates.format bridged as date filter; Java pattern letters differ from strftime");
      return filter("date", a[0]!, a.slice(1));
    }
    if (util === "numbers" && meth.startsWith("format")) {
      losses.t1("thymeleaf/numbers-format",
        `#numbers.${meth} bridged as string conversion; grouping/decimals dropped`);
      return filter("string", a[0]!);
    }
    if (util === "bools" && meth === "isTrue")
      return { kind: "binary", op: "==", left: a[0]!,
        right: { kind: "bool", value: true } };
    return null; // unmodelled utility: native/T2 at emit, named there
  });
}

function thymeExpr(value: string, losses: Losses): Expr {
  const v = value.trim();
  // ${...} / *{...} / #{...} / @{...} / ~{...} segments (balanced braces)
  const parts: (string | Expr)[] = [];
  let last = 0, found = false;
  for (let i = 0; i + 1 < v.length; i++) {
    if (!"*$#@~".includes(v[i]!) || v[i + 1] !== "{") continue;
    let depth = 1, quote = "", j = i + 2;
    while (j < v.length && depth > 0) {
      const c = v[j]!;
      if (quote) { if (c === quote) quote = ""; }
      else if (c === "'" || c === '"') quote = c;
      else if (c === "{") depth++;
      else if (c === "}") depth--;
      j++;
    }
    if (depth > 0) break;
    found = true;
    if (i > last) parts.push(v.slice(last, i));
    const kind = v[i]!, inner = v.slice(i + 2, j - 1).trim();
    if (kind === "$")
      parts.push(thymeUtility(liftExpr(inner, "thymeleaf", losses), losses));
    else if (kind === "*") {
      losses.t1("thymeleaf/selection",
        "*{...} selection bridged as plain path; th:object target dropped");
      parts.push(thymeUtility(liftExpr(inner, "thymeleaf", losses), losses));
    } else if (kind === "#") {
      const mm = /^([\w.]+)\s*(?:\(([\s\S]*)\))?$/.exec(inner);
      losses.t1("thymeleaf/message",
        "#{...} message bridged as t(key, ...) translation call");
      parts.push({ kind: "call", callee: { kind: "name", name: "t" },
        args: [{ kind: "string", value: mm?.[1] ?? inner },
          ...(mm?.[2]?.trim()
            ? splitTopLevel(mm[2], ",").map((a) => thymeExpr(a, losses))
            : [])] });
    } else if (kind === "@") {
      losses.t1("thymeleaf/link",
        "@{...} link bridged as URL string; context path and URL-encoding dropped");
      const lm = /^([^(]*?)(?:\(([\s\S]*)\))?$/.exec(inner)!;
      let path = lm[1]!.trim().replace(/^~\//, "/");
      const params: [string, Expr][] = [];
      if (lm[2]?.trim())
        for (const part of splitTopLevel(lm[2], ",")) {
          const eq = part.indexOf("=");
          if (eq > 0) params.push([part.slice(0, eq).trim(),
            thymeExpr(part.slice(eq + 1), losses)]);
        }
      const interp: (string | Expr)[] = [];
      let rest = path;
      const query: [string, Expr][] = [];
      for (const [k, val] of params) {
        if (rest.includes(`{${k}}`)) {
          const idx = rest.indexOf(`{${k}}`);
          interp.push(rest.slice(0, idx), val);
          rest = rest.slice(idx + k.length + 2);
        } else query.push([k, val]);
      }
      interp.push(rest);
      query.forEach(([k, val], idx) => {
        interp.push(`${idx === 0 ? "?" : "&"}${k}=`, val);
      });
      const merged: (string | Expr)[] = [];
      for (const part of interp) {
        const prev = merged[merged.length - 1];
        if (typeof part === "string" && typeof prev === "string")
          merged[merged.length - 1] = prev + part;
        else if (typeof part !== "string" && typeof prev !== "string" &&
            merged.length)
          merged.push("", part);
        else merged.push(part);
      }
      if (merged.length && typeof merged[0] !== "string")
        merged.unshift("");
      if (merged.length % 2 === 0) merged.push("");
      parts.push(merged.length === 1 && typeof merged[0] === "string"
        ? { kind: "string", value: merged[0] }
        : { kind: "interp", parts: merged });
    } else {
      losses.t1("thymeleaf/expr-kind",
        `~{...} fragment expression kept native`);
      parts.push({ kind: "native", source: v.slice(i, j), lang: "thymeleaf" });
    }
    last = j;
    i = j - 1;
  }
  if (!found) {
    let src = v.replace(/\?:/g, "??");
    // ternary without else: cond ? 'a'  ==  cond ? 'a' : ''
    if (/\?/.test(src) && !src.includes(":") && !src.includes("??"))
      src = `${src} : ''`;
    return thymeUtility(liftExpr(src, "thymeleaf", losses), losses);
  }
  if (last < v.length) parts.push(v.slice(last));
  // operator form: ${x} ?: 'd', ${a} == ${b}, ${n} + 1, not ${x} —
  // rebuild the source with parenthesised segment expressions
  const textParts = parts.filter((p) => typeof p === "string") as string[];
  const hasNative = parts.some((p) => typeof p !== "string" &&
    (p as Expr).kind === "native");
  if (!hasNative && textParts.some((t) =>
      /\?:|==|!=|>=|<=|&&|\|\||\b(?:and|or|not)\b|[+\-*/%<>?]/.test(t) &&
      t.trim() !== "")) {
    let rebuilt = "";
    let idx = 0;
    const segRe2 = /\$\{([^{}]*)\}/g;
    let mm: RegExpExecArray | null;
    while ((mm = segRe2.exec(v))) {
      rebuilt += v.slice(idx, mm.index) + `(${mm[1]})`;
      idx = mm.index + mm[0].length;
    }
    rebuilt += v.slice(idx);
    let src = rebuilt.replace(/\?:/g, "??");
    if (/\?/.test(src) && !src.replace(/'[^']*'/g, "''").includes(":") &&
        !src.includes("??"))
      src = `${src} : ''`;
    return thymeUtility(liftExpr(src, "thymeleaf", losses), losses);
  }
  // literal substitution |Hello ${name}| -> interpolation
  if (v.startsWith("|") && v.endsWith("|") && parts.length) {
    const inner = parts.map((p) =>
      typeof p === "string" ? p.replace(/^\||\|$/g, "") : p);
    return { kind: "interp", parts: inner };
  }
  const exprs = parts.filter((p) => typeof p !== "string") as Expr[];
  if (exprs.length === 1 && parts.length === 1) return exprs[0]!;
  if (parts.every((p) => typeof p !== "string" || p.trim() === "" ||
      /^(and|or)$/.test(p.trim()))) {
    // "${a} and ${b}" condition form
    let acc = exprs[0]!;
    const ops = parts.filter((p) => typeof p === "string")
      .map((p) => (p as string).trim());
    exprs.slice(1).forEach((e, idx) => {
      acc = { kind: "binary", op: ops[idx] === "or" ? "||" : "&&",
        left: acc, right: e };
    });
    return acc;
  }
  return { kind: "interp",
    parts: parts.map((p) => typeof p === "string" ? p : p) };
}

function liftThymeleaf(src: string, cfg: Cfg, losses: Losses): TplNode[] {
  void cfg;
  const toks = htmlTokens(src);
  let pos = 0;

  const inlineText = (text: string): TplNode[] => {
    // [[${expr}]] escaped, [(${expr})] raw
    const out: TplNode[] = [];
    const re = /\[\[([\s\S]*?)\]\]|\[\(([\s\S]*?)\)\]/g;
    let last = 0, m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      if (!/[$*#@~]\{/.test(m[1] ?? m[2] ?? "")) continue;
      if (m.index > last) out.push({ kind: "text", text: text.slice(last, m.index) });
      out.push({ kind: "output",
        expr: thymeExpr((m[1] ?? m[2])!.trim(), losses),
        escaped: m[1] !== undefined });
      last = m.index + m[0].length;
    }
    if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
    return out;
  };

  const parseNodes = (stopTag: string | null): TplNode[] => {
    const nodes: TplNode[] = [];
    while (pos < toks.length) {
      const tok = toks[pos]!;
      if (tok.type === "close") {
        if (stopTag && tok.tag === stopTag) { pos++; return nodes; }
        nodes.push({ kind: "text", text: tok.raw });
        pos++;
        continue;
      }
      if (tok.type === "text") { nodes.push(...inlineText(tok.text)); pos++; continue; }
      if (tok.type === "comment") {
        // <!--/* ... */--> parser comments vs plain HTML comments
        if (/^\s*\/\*/.test(tok.text))
          nodes.push({ kind: "comment",
            text: tok.text.replace(/^\s*\/\*|\*\/\s*$/g, "").trim() });
        else nodes.push({ kind: "text", text: tok.raw });
        pos++;
        continue;
      }
      if (tok.type === "decl") { nodes.push({ kind: "text", text: tok.raw }); pos++; continue; }
      // open tag
      pos++;
      const th = Object.keys(tok.attrs).filter((k) => k.startsWith("th:"));
      if (!th.length) { nodes.push({ kind: "text", text: tok.raw }); continue; }
      const ATTR_SETTERS = ["class", "id", "href", "src", "action",
        "value", "name", "title", "alt", "placeholder", "style", "type",
        "for", "rel", "target", "method", "lang", "dir"];
      const handled = new Set(["th:text", "th:utext", "th:if", "th:unless",
        "th:each", "th:with", "th:insert", "th:replace", "th:include",
        "th:fragment", "th:block", "th:inline", "th:switch", "th:case",
        "th:object", "th:classappend", "th:styleappend", "th:attr",
        "th:attrappend", "th:attrprepend",
        ...ATTR_SETTERS.map((a) => `th:${a}`)]);
      const unhandled = th.filter((k) => !handled.has(k));
      const isBlock = tok.tag === "th:block";
      let inner: TplNode[] = tok.selfClose ? [] : parseNodes(tok.tag);
      if (tok.attrs["th:switch"] !== undefined) {
        const subject = thymeExpr(tok.attrs["th:switch"], losses);
        const branches: { cond: Expr; body: TplNode[] }[] = [];
        let elseBody: TplNode[] | undefined;
        const restNodes: TplNode[] = [];
        for (const n of inner) {
          if (n.kind === "if" && n.branches.length === 1 &&
              n.branches[0]!.cond.kind === "binary" &&
              n.branches[0]!.cond.left.kind === "name" &&
              n.branches[0]!.cond.left.name === "__slop_switch") {
            const right = (n.branches[0]!.cond as
              Extract<Expr, { kind: "binary" }>).right;
            if (right.kind === "string" && right.value === "*")
              elseBody = n.branches[0]!.body;
            else branches.push({ cond: { kind: "binary", op: "==",
              left: subject, right }, body: n.branches[0]!.body });
          } else if (n.kind === "text" && !n.text.trim()) continue;
          else restNodes.push(n);
        }
        if (restNodes.length)
          losses.t1("thymeleaf/switch",
            "non-case children of th:switch rendered unconditionally");
        inner = [...restNodes,
          { kind: "if", branches, else: elseBody }];
      }
      if (tok.attrs["th:object"] !== undefined)
        losses.t1("thymeleaf/object",
          "th:object selection target dropped; *{...} expressions stay native");
      const closeText = isBlock || tok.selfClose ? "" : `</${tok.tag}>`;
      // dynamic attribute setters -> rebuilt open tag with output nodes
      const dynAttrs: { name: string; expr: Expr; mode: string }[] = [];
      for (const a of ATTR_SETTERS)
        if (tok.attrs[`th:${a}`] !== undefined)
          dynAttrs.push({ name: a, mode: "set",
            expr: thymeExpr(tok.attrs[`th:${a}`]!, losses) });
      if (tok.attrs["th:classappend"] !== undefined)
        dynAttrs.push({ name: "class", mode: "append",
          expr: thymeExpr(tok.attrs["th:classappend"], losses) });
      if (tok.attrs["th:styleappend"] !== undefined)
        dynAttrs.push({ name: "style", mode: "append",
          expr: thymeExpr(tok.attrs["th:styleappend"], losses) });
      const parseAttrList = (value: string, mode: string) => {
        for (const part of splitTopLevel(value, ",")) {
          const eq = part.indexOf("=");
          if (eq < 0) continue;
          dynAttrs.push({ name: part.slice(0, eq).trim(), mode,
            expr: thymeExpr(part.slice(eq + 1), losses) });
        }
      };
      if (tok.attrs["th:attr"] !== undefined)
        parseAttrList(tok.attrs["th:attr"], "set");
      if (tok.attrs["th:attrappend"] !== undefined)
        parseAttrList(tok.attrs["th:attrappend"], "append");
      if (tok.attrs["th:attrprepend"] !== undefined)
        parseAttrList(tok.attrs["th:attrprepend"], "prepend");
      const openNodes: TplNode[] = [];
      if (!isBlock && !unhandled.length) {
        if (!dynAttrs.length) {
          openNodes.push({ kind: "text",
            text: tagWithout(tok, (k) => k.startsWith("th:")) });
        } else {
          const dynNames = new Set(dynAttrs.map((d) => d.name));
          const staticAttrs = Object.entries(tok.attrs)
            .filter(([k]) => !k.startsWith("th:") && !dynNames.has(k))
            .map(([k, v]) => v === "" ? ` ${k}`
              : ` ${k}="${v.replace(/"/g, "&quot;")}"`).join("");
          let open = `<${tok.tag}${staticAttrs}`;
          for (const d of dynAttrs) {
            const existing = tok.attrs[d.name];
            open += ` ${d.name}="`;
            if (d.mode === "append" && existing)
              open += `${existing.replace(/"/g, "&quot;")} `;
            openNodes.push({ kind: "text", text: open });
            open = "";
            openNodes.push({ kind: "output", expr: d.expr, escaped: true });
            if (d.mode === "prepend" && existing)
              open += ` ${existing.replace(/"/g, "&quot;")}`;
            open += `"`;
          }
          open += `${tok.selfClose && !VOID_TAGS.has(tok.tag.toLowerCase()) ? " /" : ""}>`;
          openNodes.push({ kind: "text", text: open });
        }
      }
      let body: TplNode[];
      if (tok.attrs["th:text"] !== undefined || tok.attrs["th:utext"] !== undefined) {
        const raw = tok.attrs["th:utext"] !== undefined;
        body = [{ kind: "output",
          expr: thymeExpr(tok.attrs[raw ? "th:utext" : "th:text"]!, losses),
          escaped: !raw }];
      } else if (tok.attrs["th:replace"] !== undefined) {
        const frag = thymeFragmentPath(tok.attrs["th:replace"]!, losses);
        body = [{ kind: "include", path: frag.path, args: frag.args }];
        // replace drops the host element entirely
        let node: TplNode = body[0]!;
        node = wrapThyme(tok, [node], losses);
        nodes.push(node);
        continue;
      } else if (tok.attrs["th:insert"] !== undefined ||
                 tok.attrs["th:include"] !== undefined) {
        const frag = thymeFragmentPath(
          tok.attrs["th:insert"] ?? tok.attrs["th:include"]!, losses);
        const inc: TplNode = { kind: "include",
          path: frag.path, args: frag.args };
        body = [inc];
      } else body = inner;
      let element: TplNode[];
      if (unhandled.length) {
        losses.t1("thymeleaf/attrs",
          `unmodelled attributes ${unhandled.join(", ")} kept as raw tag`);
        element = [{ kind: "raw", lang: "thymeleaf", source: tok.raw },
          ...body,
          ...(closeText ? [{ kind: "text", text: closeText } as TplNode] : [])];
      } else {
        element = [
          ...openNodes,
          ...body,
          ...(closeText ? [{ kind: "text", text: closeText } as TplNode] : []),
        ];
      }
      nodes.push(wrapThyme(tok, element, losses));
    }
    if (stopTag) throw new Error(`thymeleaf: unclosed <${stopTag}>`);
    return nodes;
  };

  const wrapThyme = (tok: Extract<HtmlTok, { type: "open" }>,
                     element: TplNode[], losses2: Losses): TplNode => {
    let node: TplNode = element.length === 1
      ? element[0]! : { kind: "fragment", body: element };
    if (tok.attrs["th:with"] !== undefined) {
      const sets = splitTopLevel(tok.attrs["th:with"], ",").map((part) => {
        const eq = part.indexOf("=");
        return { kind: "set", name: part.slice(0, eq).trim(),
          expr: thymeExpr(part.slice(eq + 1), losses2) } as TplNode;
      });
      node = { kind: "fragment", body: [...sets, node] };
    }
    if (tok.attrs["th:each"] !== undefined) {
      const m = /^([A-Za-z_]\w*)\s*(?:,\s*([A-Za-z_]\w*))?\s*:\s*([\s\S]+)$/
        .exec(tok.attrs["th:each"].trim());
      if (!m) throw new Error(`thymeleaf: bad th:each: ${tok.attrs["th:each"]}`);
      let body = [node];
      if (m[2]) {
        const stat = m[2];
        body = mapNodeExprs(body, (e) => mapExpr(e, (x) => {
          if (x.kind === "member" && x.object.kind === "name" &&
              x.object.name === stat) {
            const meta = x.name === "index" ? "index0"
              : x.name === "count" ? "index"
              : x.name === "size" ? "length" : x.name;
            return { kind: "member",
              object: { kind: "name", name: "loop" }, name: meta };
          }
          return null;
        }));
      }
      node = { kind: "for", name: m[1]!,
        iter: thymeExpr(m[3]!, losses2), body };
    }
    if (tok.attrs["th:if"] !== undefined)
      node = { kind: "if", branches: [{
        cond: thymeExpr(tok.attrs["th:if"], losses2), body: [node] }] };
    if (tok.attrs["th:unless"] !== undefined)
      node = { kind: "if", branches: [{
        cond: { kind: "unary", op: "!",
          expr: thymeExpr(tok.attrs["th:unless"], losses2) }, body: [node] }] };
    if (tok.attrs["th:case"] !== undefined) {
      const v = tok.attrs["th:case"].trim();
      node = { kind: "if", branches: [{
        cond: { kind: "binary", op: "==",
          left: { kind: "name", name: "__slop_switch" },
          right: v === "*"
            ? { kind: "string", value: "*" }
            : thymeExpr(v, losses2) },
        body: [node] }] };
    }
    if (tok.attrs["th:fragment"] !== undefined) {
      const fm = /^([^(]+?)(?:\(([\s\S]*)\))?\s*$/
        .exec(tok.attrs["th:fragment"].trim());
      const name = fm?.[1]?.trim() ?? "";
      if (fm?.[2]?.trim()) {
        const params = splitTopLevel(fm[2], ",").map((part) => {
          const eq = part.indexOf("=");
          return eq > 0
            ? { name: part.slice(0, eq).trim(),
                default: thymeExpr(part.slice(eq + 1), losses2) }
            : { name: part.trim() };
        });
        node = { kind: "macro", name, params, body: [node] };
      } else node = { kind: "block", name, body: [node] };
    }
    return node;
  };

  return parseNodes(null);
}

function thymeFragmentPath(value: string, losses: Losses):
    { path: string; args?: Record<string, Expr> } {
  const v = value.trim().replace(/^~\{|\}$/g, "");
  const m = /^([^:]+?)\s*::\s*([^\s(]+)(?:\(([\s\S]*)\))?\s*$/.exec(v);
  if (m) {
    let args: Record<string, Expr> | undefined;
    if (m[3]?.trim()) {
      args = {};
      splitTopLevel(m[3], ",").forEach((part, idx) => {
        const named = /^([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/.exec(part.trim());
        if (named) args![named[1]!] = thymeExpr(named[2]!, losses);
        else args![`arg${idx}`] = thymeExpr(part, losses);
      });
    }
    return { path: `${m[1]!.trim()}#${m[2]}`, args };
  }
  losses.t1("thymeleaf/fragment", `fragment expression kept as path: ${v}`);
  return { path: v };
}

// ------------------------------------------- XSLT lift
const XPATH_FNS: Record<string, string> = {
  "local-name": "localName", "namespace-uri": "namespaceUri",
  "starts-with": "startsWith", "substring-before": "substringBefore",
  "substring-after": "substringAfter", "string-length": "stringLength",
  "normalize-space": "normalizeSpace", "format-number": "formatNumber",
  "generate-id": "generateId", "system-property": "systemProperty",
  "element-available": "elementAvailable",
  "function-available": "functionAvailable",
  "unparsed-entity-uri": "unparsedEntityUri", "upper-case": "upperCase",
  "lower-case": "lowerCase", "string-join": "stringJoin",
};

function liftXPath(src: string, losses: Losses): Expr {
  let s = src.trim();
  if (/\[|\]|::|\/\/|\|/.test(s.replace(/'[^']*'|"[^"]*"/g, ""))) {
    losses.t1("xslt/xpath",
      `XPath kept native (predicate/axis/union): ${s.slice(0, 60)}`);
    return { kind: "native", source: s, lang: "xpath" };
  }
  for (const [hyph, camel] of Object.entries(XPATH_FNS))
    s = s.replace(new RegExp(`\\b${hyph}\\s*\\(`, "g"), `${camel}(`);
  // path steps a/b/@id, $var/path, /root/item -> dotted member form
  s = s.replace(/(^|[\s(=<>!+\-*,])(\/?[A-Za-z_][\w.-]*(?:\/(?:@[A-Za-z_][\w.-]*|[A-Za-z_][\w.-]*|\*))+)/g,
    (_m, pre: string, path: string) => {
      const absolute = path.startsWith("/");
      const parts = path.replace(/^\//, "").split("/");
      const head = absolute ? `__abs_${parts[0]}` : `__rel_${parts[0]}`;
      return `${pre}${[head, ...parts.slice(1)].join(".")}`;
    });
  s = s.replace(/(\$[A-Za-z_]\w*)\/((?:@[A-Za-z_][\w.-]*|[A-Za-z_][\w.-]*)(?:\/(?:@[A-Za-z_][\w.-]*|[A-Za-z_][\w.-]*))*)/g,
    (_m, v: string, rest: string) => `${v}.${rest.split("/").join(".")}`);
  // single relative name / @attr as whole expression or operand
  s = s.replace(/(^|[\s(=<>!+\-*,])@([A-Za-z_][\w.-]*)/g, "$1@$2");
  // equality = -> == (not <=, >=, !=)
  s = s.replace(/(?<![<>=!])=(?!=)/g, "==");
  try {
    const e = mapExpr(parseExprSrc(s, "xpath"), (x) => {
      if (x.kind === "call" && x.callee.kind === "name" &&
          (x.callee.name === "position" || x.callee.name === "last"))
        return { kind: "member",
          object: { kind: "name", name: "loop" },
          name: x.callee.name === "position" ? "index" : "length" };
      if (x.kind === "name" && x.name.startsWith("__rel_"))
        return { kind: "name", name: `./${x.name.slice(6)}` };
      if (x.kind === "name" && x.name.startsWith("__abs_"))
        return { kind: "name", name: `/${x.name.slice(6)}` };
      return null;
    });
    // bare name = child element step, not a variable
    if (e.kind === "name" && !e.name.startsWith("@") &&
        !["true", "false"].includes(e.name))
      return { kind: "name", name: `./${e.name}` };
    return e;
  } catch {
    losses.t1("xslt/xpath", `XPath kept native (unmodelled): ${src.slice(0, 60)}`);
    return { kind: "native", source: src.trim(), lang: "xpath" };
  }
}

function liftXslt(src: string, cfg: Cfg, losses: Losses): TplNode[] {
  void cfg;
  const toks = htmlTokens(src);
  let pos = 0;

  const avtText = (raw: string): TplNode[] => {
    // attribute value templates {expr} inside a literal tag
    const out: TplNode[] = [];
    const re = /\{([^{}]+)\}/g;
    let last = 0, m: RegExpExecArray | null;
    const cleaned = raw.replace(/\{\{/g, "\u0001").replace(/\}\}/g, "\u0002");
    while ((m = re.exec(cleaned))) {
      if (m.index > last)
        out.push({ kind: "text",
          text: cleaned.slice(last, m.index).replace(/\u0001/g, "{").replace(/\u0002/g, "}") });
      out.push({ kind: "output", expr: liftXPath(m[1]!, losses), escaped: true });
      last = m.index + m[0].length;
    }
    if (last < cleaned.length)
      out.push({ kind: "text",
        text: cleaned.slice(last).replace(/\u0001/g, "{").replace(/\u0002/g, "}") });
    return out.length ? out : [{ kind: "text", text: raw }];
  };

  const parseNodes = (stopTag: string | null): TplNode[] => {
    const nodes: TplNode[] = [];
    while (pos < toks.length) {
      const tok = toks[pos]!;
      if (tok.type === "close") {
        if (stopTag && tok.tag === stopTag) { pos++; return nodes; }
        nodes.push({ kind: "text", text: tok.raw });
        pos++;
        continue;
      }
      if (tok.type === "text") {
        if (tok.text.trim() || !stopTag?.startsWith("xsl:"))
          nodes.push({ kind: "text", text: tok.text });
        else if (tok.text) nodes.push({ kind: "text", text: tok.text });
        pos++;
        continue;
      }
      if (tok.type === "comment") {
        nodes.push({ kind: "comment", text: tok.text.trim() });
        pos++;
        continue;
      }
      if (tok.type === "decl") {
        if (!/^<\?xml/.test(tok.raw))
          nodes.push({ kind: "raw", lang: "xslt", source: tok.raw });
        pos++;
        continue;
      }
      pos++;
      const tag = tok.tag;
      if (!tag.startsWith("xsl:")) {
        nodes.push(...avtText(tok.raw));
        continue;
      }
      const inner = (): TplNode[] => tok.selfClose ? [] : parseNodes(tag);
      switch (tag) {
        case "xsl:stylesheet": case "xsl:transform": {
          nodes.push(...inner());
          break;
        }
        case "xsl:template": {
          const match = tok.attrs.match;
          const name = tok.attrs.name;
          let body = inner();
          // leading xsl:param (marked \u0001) become macro parameters
          const params: Param[] = [];
          while (body.length && body[0]!.kind === "set" &&
                 body[0]!.name.startsWith("\u0001")) {
            const set = body.shift() as Extract<TplNode, { kind: "set" }>;
            if (set.body)
              losses.t1("xslt/param",
                "xsl:param with content body bridged as parameter without default");
            params.push({ name: set.name.slice(1), default: set.expr });
          }
          if (!name)
            body = [...params.map((prm) => ({ kind: "set" as const,
              name: prm.name, expr: prm.default })), ...body];
          if (name) nodes.push({ kind: "macro", name, params, body });
          else if (match === "/" || match === undefined)
            nodes.push(...body);
          else nodes.push({ kind: "block", name: `match:${match}`, body });
          break;
        }
        case "xsl:value-of":
          nodes.push({ kind: "output",
            expr: liftXPath(tok.attrs.select ?? ".", losses),
            escaped: tok.attrs["disable-output-escaping"] !== "yes" });
          inner();
          break;
        case "xsl:text": {
          const body = inner();
          const text = body.map((n) => n.kind === "text" ? n.text : "").join("");
          nodes.push({ kind: "text", text });
          break;
        }
        case "xsl:if": {
          const body = inner();
          nodes.push({ kind: "if", branches: [{
            cond: liftXPath(tok.attrs.test ?? "false()", losses), body }] });
          break;
        }
        case "xsl:choose": {
          const branches: { cond: Expr; body: TplNode[] }[] = [];
          let elseBody: TplNode[] | undefined;
          // children are xsl:when / xsl:otherwise elements
          while (pos < toks.length) {
            const t = toks[pos]!;
            if (t.type === "close" && t.tag === "xsl:choose") { pos++; break; }
            if (t.type === "open" && t.tag === "xsl:when") {
              pos++;
              const body = t.selfClose ? [] : parseNodes("xsl:when");
              branches.push({
                cond: liftXPath(t.attrs.test ?? "false()", losses), body });
              continue;
            }
            if (t.type === "open" && t.tag === "xsl:otherwise") {
              pos++;
              elseBody = t.selfClose ? [] : parseNodes("xsl:otherwise");
              continue;
            }
            pos++; // whitespace text between branches
          }
          nodes.push({ kind: "if", branches, else: elseBody });
          break;
        }
        case "xsl:for-each": {
          let body = inner();
          // relative paths in body are item fields
          body = mapNodeExprs(body, (e) => mapExpr(e, (x) => {
            if (x.kind === "name" && x.name.startsWith("./"))
              return { kind: "member", object: { kind: "name", name: "item" },
                name: x.name.slice(2) };
            if (x.kind === "name" && x.name === "this")
              return { kind: "name", name: "item" };
            if (x.kind === "name" && x.name.startsWith("@"))
              return { kind: "member", object: { kind: "name", name: "item" },
                name: x.name };
            if (x.kind === "member") {
              // chain rooted at ./a -> item.a....
              let root: Expr = x;
              const chain: string[] = [];
              while (root.kind === "member") {
                chain.unshift(root.name);
                root = root.object;
              }
              if (root.kind === "name" && root.name.startsWith("./")) {
                let acc: Expr = { kind: "member",
                  object: { kind: "name", name: "item" },
                  name: root.name.slice(2) };
                for (const c of chain)
                  acc = { kind: "member", object: acc, name: c };
                return acc;
              }
            }
            return null;
          }));
          let iter = liftXPath(tok.attrs.select ?? ".", losses);
          // leading xsl:sort -> sort filter on the iterable
          while (body.length && body[0]!.kind === "raw" &&
                 body[0]!.lang === "xslt" &&
                 body[0]!.source.trimStart().startsWith("<xsl:sort")) {
            const raw = body.shift() as Extract<TplNode, { kind: "raw" }>;
            const sel = /select="([^"]*)"/.exec(raw.source)?.[1] ?? ".";
            const desc = /order="descending"/.test(raw.source);
            const prop = sel.replace(/^\.?\//, "");
            const sortArgs: Expr[] = [{ kind: "map", entries: [
              { key: { kind: "string", value: "attribute" },
                value: { kind: "string", value: prop } },
              ...(desc ? [{ key: { kind: "string" as const, value: "reverse" },
                value: { kind: "bool" as const, value: true } }] : []),
            ] }];
            iter = { kind: "call",
              callee: { kind: "name", name: "$filter:sort" },
              args: [iter, ...sortArgs] };
            losses.t1("xslt/sort",
              "xsl:sort bridged as sort filter; data-type/case-order/lang dropped");
          }
          nodes.push({ kind: "for", name: "item", iter, body });
          break;
        }
        case "xsl:variable": case "xsl:param": {
          const name = (tag === "xsl:param" ? "\u0001" : "") +
            (tok.attrs.name ?? "");
          if (tok.attrs.select !== undefined) {
            nodes.push({ kind: "set", name,
              expr: liftXPath(tok.attrs.select, losses) });
            inner();
          } else {
            nodes.push({ kind: "set", name, body: inner() });
          }
          break;
        }
        case "xsl:include": case "xsl:import": {
          if (tag === "xsl:import")
            losses.t1("xslt/import", "xsl:import bridged as include");
          nodes.push({ kind: "include", path: tok.attrs.href ?? "" });
          inner();
          break;
        }
        case "xsl:call-template": {
          const args: Record<string, Expr> = {};
          while (pos < toks.length) {
            const t = toks[pos]!;
            if (t.type === "close" && t.tag === "xsl:call-template") {
              pos++; break;
            }
            if (t.type === "open" && t.tag === "xsl:with-param") {
              pos++;
              if (t.attrs.select !== undefined)
                args[t.attrs.name ?? ""] = liftXPath(t.attrs.select, losses);
              if (!t.selfClose) parseNodes("xsl:with-param");
              continue;
            }
            pos++;
          }
          nodes.push({ kind: "output", escaped: false,
            expr: { kind: "call",
              callee: { kind: "name", name: tok.attrs.name ?? "" },
              args: Object.keys(args).length
                ? [{ kind: "map", entries: Object.entries(args).map(
                    ([k, v]) => ({ key: { kind: "string" as const, value: k },
                      value: v })) }]
                : [] } });
          break;
        }
        case "xsl:copy-of":
          losses.t1("xslt/copy-of",
            "xsl:copy-of bridged as raw output of the selected value");
          nodes.push({ kind: "output",
            expr: liftXPath(tok.attrs.select ?? ".", losses),
            escaped: false });
          inner();
          break;
        case "xsl:number":
          losses.t1("xslt/number",
            "xsl:number bridged as loop index; level/format attributes dropped");
          nodes.push({ kind: "output", escaped: true,
            expr: { kind: "member",
              object: { kind: "name", name: "loop" }, name: "index" } });
          inner();
          break;
        case "xsl:comment": {
          const body = inner();
          nodes.push({ kind: "comment",
            text: body.map((n) => n.kind === "text" ? n.text : "").join("").trim() });
          break;
        }
        default: {
          // apply-templates, copy-of, element, attribute, number, sort...
          let source = tok.raw;
          if (!tok.selfClose) {
            let depth = 1;
            while (pos < toks.length && depth > 0) {
              const t = toks[pos++]!;
              source += t.type === "text" ? t.text : t.raw;
              if (t.type === "open" && t.tag === tag && !t.selfClose) depth++;
              if (t.type === "close" && t.tag === tag) depth--;
            }
          }
          losses.t1(`xslt/${tag.slice(4)}`,
            `<${tag}> kept raw (unmodelled)`);
          nodes.push({ kind: "raw", lang: "xslt", source });
          break;
        }
      }
    }
    if (stopTag) throw new Error(`xslt: unclosed <${stopTag}>`);
    return nodes;
  };
  return parseNodes(null);
}

// ------------------------------------------- Pug / Haml / Slim lift
// Indentation-based markup: tag lines become literal HTML text, code
// lines become control/output nodes. Emit writes literal text back as
// plain-text lines, so the tree round-trips even though tag structure
// is not reconstructed (output text is what is preserved).
type IndentLine = { indent: number; content: string; raw: string };

function indentLines(src: string): IndentLine[] {
  return src.replace(/\r\n?/g, "\n").split("\n")
    .filter((l) => l.trim().length > 0)
    .map((raw) => {
      const m = /^(\s*)/.exec(raw)!;
      return { indent: m[1]!.replace(/\t/g, "  ").length,
        content: raw.trim(), raw };
    });
}

function liftIndent(src: string, cfg: Cfg, losses: Losses): TplNode[] {
  const lang = cfg.id; // pug | haml | slim
  const lines = indentLines(src);
  let pos = 0;

  const interpText = (text: string): TplNode[] => {
    // #{expr} interpolation (pug/haml/slim) and pug !{expr} raw
    const out: TplNode[] = [];
    const re = /([#!])\{([^{}]*)\}/g;
    let last = 0, m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      if (m.index > last) out.push({ kind: "text", text: text.slice(last, m.index) });
      out.push({ kind: "output",
        expr: liftExpr(m[2]!, cfg.dialect, losses), escaped: m[1] === "#" });
      last = m.index + m[0].length;
    }
    if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
    return out;
  };

  /** Parse sibling lines at indent >= minIndent. */
  const parseBlock = (minIndent: number): TplNode[] => {
    const nodes: TplNode[] = [];
    while (pos < lines.length && lines[pos]!.indent >= minIndent) {
      const line = lines[pos]!;
      const indent = line.indent;
      const c = line.content;
      pos++;
      const children = (): TplNode[] =>
        pos < lines.length && lines[pos]!.indent > indent
          ? parseBlock(lines[pos]!.indent) : [];
      const rawChildren = (): string[] => {
        const out: string[] = [];
        while (pos < lines.length && lines[pos]!.indent > indent) {
          out.push(lines[pos]!.content);
          pos++;
        }
        return out;
      };

      // comments
      if ((lang === "pug" && c.startsWith("//")) ||
          (lang === "haml" && c.startsWith("-#")) ||
          (lang === "slim" && c.startsWith("/"))) {
        const body = children();
        void body;
        nodes.push({ kind: "comment",
          text: c.replace(/^\/\/-?|^-#|^\//, "").trim() });
        continue;
      }
      // doctype
      if (/^doctype\b/i.test(c) || c === "!!!" || /^!!!/.test(c)) {
        nodes.push({ kind: "text", text: "<!DOCTYPE html>\n" });
        continue;
      }
      if (lang === "haml" && c.startsWith("\\")) {
        nodes.push({ kind: "text", text: c.slice(1) + "\n" });
        continue;
      }
      // plain text lines
      if (c.startsWith("|")) {
        const text = c.slice(1).replace(/^ /, "");
        nodes.push(...interpText(text + "\n"));
        continue;
      }
      // code / control lines
      const codePrefix = lang === "pug" ? /^-\s+/ : /^-\s*/;
      const isCode = codePrefix.test(c) &&
        !/^--/.test(c);
      const code = isCode ? c.replace(codePrefix, "") : null;
      if (code !== null) {
        nodes.push(...codeLine(code, children, indent));
        continue;
      }
      // output lines: = expr / != expr / == expr (slim)
      const outM = /^(==|!=|=)\s*([\s\S]+)$/.exec(c);
      if (outM && (lang !== "pug" || true)) {
        const exprSrc = outM[2]!;
        const renderM = cfg.dialect === "ruby"
          ? /^render\s+(?:partial:\s*)?["']([^"']+)["']\s*(?:,\s*([\s\S]+))?$/
              .exec(exprSrc)
          : null;
        if (renderM) {
          let args: Record<string, Expr> | undefined;
          if (renderM[2]) {
            const locals = /(?:locals:\s*)?\{?([\s\S]*?)\}?$/
              .exec(renderM[2].trim())![1]!;
            args = {};
            for (const part of splitTopLevel(locals, ",")) {
              const kv = /^(\w+):\s*([\s\S]+)$/.exec(part.trim());
              if (kv) args[kv[1]!] = liftExpr(kv[2]!, cfg.dialect, losses);
            }
            if (!Object.keys(args).length) args = undefined;
          }
          nodes.push({ kind: "include", path: renderM[1]!, args });
          continue;
        }
        if (cfg.dialect === "ruby" && /^yield\b/.test(exprSrc)) {
          const ym = /^yield\s*:?(\w+)?/.exec(exprSrc);
          nodes.push({ kind: "yield", name: ym?.[1] ?? "" });
          continue;
        }
        nodes.push({ kind: "output",
          expr: liftExpr(exprSrc, cfg.dialect, losses),
          escaped: outM[1] === "=" });
        continue;
      }
      // haml/slim filter blocks :markdown :javascript :css :plain
      if (lang !== "pug" && /^:[\w-]+/.test(c)) {
        const filter = c.slice(1).split(/\s/)[0]!;
        const raw = rawChildren();
        const text = raw.join("\n") + (raw.length ? "\n" : "");
        if (filter === "markdown" || filter === "md") {
          losses.t1(`${lang}/filter-markdown`,
            ":markdown filter bridged as literal markdown text; not rendered to HTML");
          nodes.push({ kind: "text", text });
        } else if (filter === "javascript" || filter === "js") {
          nodes.push({ kind: "text", text: `<script>\n${text}</script>\n` });
        } else if (filter === "css") {
          nodes.push({ kind: "text", text: `<style>\n${text}</style>\n` });
        } else if (filter === "plain" || filter === "escaped") {
          nodes.push(...interpText(text));
        } else {
          losses.t1(`${lang}/filter-${filter}`,
            `:${filter} filter bridged as plain text; filter not applied`);
          nodes.push({ kind: "text", text });
        }
        continue;
      }
      // pug keywords without dash
      if (lang === "pug") {
        const kw = /^([a-z]+)\b\s*([\s\S]*)$/.exec(c);
        const word = kw?.[1] ?? "";
        if (["if", "unless", "each", "for", "while", "case", "extends",
             "include", "block", "mixin", "append", "prepend"].includes(word)) {
          nodes.push(...pugKeyword(word, kw![2]!, children));
          continue;
        }
      }
      // pug mixin call +name(args) / +name(args).class
      if (lang === "pug" && c.startsWith("+")) {
        const m = /^\+([A-Za-z_$][\w$-]*)\s*(?:\(([\s\S]*?)\))?([.#][\w-]+)*\s*$/
          .exec(c);
        if (m) {
          if (m[3])
            losses.t1("pug/mixin-attrs",
              "mixin call class/id attributes dropped");
          const args = m[2]?.trim()
            ? splitTopLevel(m[2], ",").map((a) => liftExpr(a, "js", losses))
            : [];
          const call: TplNode = { kind: "output", escaped: false,
            expr: { kind: "call", callee: { kind: "name", name: m[1]! }, args } };
          const body = children();
          if (body.length) {
            losses.t1("pug/mixin-block",
              "mixin block content bridged as body rendered after the call");
            nodes.push({ kind: "fragment", body: [call, ...body] });
          } else nodes.push(call);
          continue;
        }
      }
      // pug filter block :markdown-it etc.
      if (lang === "pug" && /^:[\w-]+/.test(c)) {
        const body = children();
        losses.t1("pug/filter-block",
          `filter block ${c.split(/\s/)[0]} bridged as plain body; filter not applied`);
        nodes.push(...body);
        continue;
      }
      // tag line -> literal HTML
      nodes.push(...tagLine(c, children, rawChildren));
    }
    return nodes;
  };

  const codeLine = (code: string, children: () => TplNode[],
                    indent: number): TplNode[] => {
    void indent;
    const s = code.trim();
    let m: RegExpExecArray | null;
    const ruby = cfg.dialect === "ruby";
    if ((m = /^if\s+([\s\S]+)$/.exec(s))) {
      const branches = [{ cond: liftExpr(m[1]!, cfg.dialect, losses),
        body: children() }];
      let elseBody: TplNode[] | undefined;
      // elsif/else siblings at same indent
      for (;;) {
        const next = lines[pos];
        if (!next || next.indent !== indent) break;
        const nc = next.content.replace(/^-\s*/, "");
        const em = /^(?:elsif|else\s+if)\s+([\s\S]+)$/.exec(nc);
        if (em) {
          pos++;
          branches.push({ cond: liftExpr(em[1]!, cfg.dialect, losses),
            body: children() });
          continue;
        }
        if (nc === "else") {
          pos++;
          elseBody = children();
        }
        break;
      }
      return [{ kind: "if", branches, else: elseBody }];
    }
    if ((m = /^unless\s+([\s\S]+)$/.exec(s)))
      return [{ kind: "if", branches: [{
        cond: { kind: "unary", op: "!",
          expr: liftExpr(m[1]!, cfg.dialect, losses) }, body: children() }] }];
    if (ruby && (m = /^([\s\S]+)\.each_with_index\s+do\s*\|\s*(\w+)\s*,\s*(\w+)\s*\|$/.exec(s))) {
      let body = children();
      body = renameInNodes(body, m[3]!,
        { kind: "member", object: { kind: "name", name: "loop" },
          name: "index0" });
      return [{ kind: "for", name: m[2]!,
        iter: liftExpr(m[1]!, cfg.dialect, losses), body }];
    }
    if (ruby && (m = /^([\s\S]+)\.each\s+do\s*\|\s*(\w+)\s*(?:,\s*(\w+))?\s*\|$/.exec(s)))
      return [{ kind: "for", name: m[2]!, keyName: m[3],
        iter: liftExpr(m[1]!, cfg.dialect, losses), body: children() }];
    if ((m = /^while\s+([\s\S]+)$/.exec(s)))
      return [{ kind: "while",
        cond: liftExpr(m[1]!, cfg.dialect, losses), body: children() }];
    if ((m = /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([\s\S]+)$/.exec(s)) ||
        (m = /^@?([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/.exec(s)) && !s.includes("=="))
      return [{ kind: "set", name: m[1]!,
        expr: liftExpr(m[2]!, cfg.dialect, losses) }];
    if (ruby && (m = /^render\s+(?:partial:\s*)?["']([^"']+)["']/.exec(s)))
      return [{ kind: "include", path: m[1]! }];
    if (ruby && (m = /^content_for\s+:?(\w+)\s+do$/.exec(s)))
      return [{ kind: "block", name: m[1]!, body: children() }];
    // unmodelled code line (+ children verbatim-ish as raw)
    const body = children();
    losses.t1(`${lang}/code`, `code line kept raw (unmodelled): ${s.slice(0, 60)}`);
    return [{ kind: "raw", lang, source: `- ${s}` }, ...body];
  };

  const pugKeyword = (word: string, rest: string,
                      children: () => TplNode[]): TplNode[] => {
    switch (word) {
      case "if": case "unless": {
        const branches = [{ cond: word === "unless"
            ? { kind: "unary", op: "!", expr: liftExpr(rest, "js", losses) } as Expr
            : liftExpr(rest, "js", losses),
          body: children() }];
        let elseBody: TplNode[] | undefined;
        for (;;) {
          const next = lines[pos];
          if (!next) break;
          const em = /^else\s+if\s+([\s\S]+)$/.exec(next.content);
          if (em) {
            pos++;
            branches.push({ cond: liftExpr(em[1]!, "js", losses),
              body: children() });
            continue;
          }
          if (next.content === "else") { pos++; elseBody = children(); }
          break;
        }
        return [{ kind: "if", branches, else: elseBody }];
      }
      case "each": case "for": {
        const m = /^([A-Za-z_$][\w$]*)\s*(?:,\s*([A-Za-z_$][\w$]*))?\s+in\s+([\s\S]+)$/
          .exec(rest);
        if (!m) throw new Error(`pug: bad each header: ${rest}`);
        const body = children();
        let elseBody: TplNode[] | undefined;
        if (lines[pos]?.content === "else") {
          pos++;
          elseBody = children();
        }
        return [{ kind: "for", name: m[1]!, keyName: m[2],
          iter: liftExpr(m[3]!, "js", losses), body, else: elseBody }];
      }
      case "while":
        return [{ kind: "while", cond: liftExpr(rest, "js", losses),
          body: children() }];
      case "extends": return [{ kind: "extends", path: unquote(rest) }];
      case "include": return [{ kind: "include", path: unquote(rest) }];
      case "block": case "append": case "prepend": {
        let name = rest.trim();
        let mode: string = word;
        const mm = /^(append|prepend)\s+([\s\S]+)$/.exec(name);
        if (word === "block" && mm) { mode = mm[1]!; name = mm[2]!.trim(); }
        if (!name) {
          // bare `block` inside a mixin: caller content placeholder
          const body = children();
          return [{ kind: "fragment", body: [
            { kind: "yield", name: "" }, ...body] }];
        }
        const body = children();
        const superNode: TplNode = { kind: "output", escaped: true,
          expr: { kind: "call", callee: { kind: "name", name: "$super" },
            args: [] } };
        if (mode === "append")
          return [{ kind: "block", name, body: [superNode, ...body] }];
        if (mode === "prepend")
          return [{ kind: "block", name, body: [...body, superNode] }];
        return [{ kind: "block", name, body }];
      }
      case "mixin": {
        const m = /^([A-Za-z_$][\w$-]*)\s*(?:\(([\s\S]*)\))?$/.exec(rest);
        return [{ kind: "macro", name: m?.[1] ?? rest,
          params: parseParams(m?.[2] ?? "", "js", losses), body: children() }];
      }
      case "case": {
        const subject = rest;
        const branches: { cond: Expr; body: TplNode[] }[] = [];
        let elseBody: TplNode[] | undefined;
        // when/default children at deeper indent
        const caseIndent = lines[pos]?.indent ?? 0;
        while (pos < lines.length && lines[pos]!.indent >= caseIndent) {
          const line = lines[pos]!;
          const wm = /^when\s+([\s\S]+)$/.exec(line.content);
          if (wm) {
            pos++;
            const body = pos < lines.length &&
                lines[pos]!.indent > line.indent
              ? parseBlock(lines[pos]!.indent) : [];
            branches.push({
              cond: liftExpr(`${subject} == ${wm[1]}`, "js", losses), body });
            continue;
          }
          if (line.content === "default") {
            pos++;
            elseBody = pos < lines.length &&
                lines[pos]!.indent > line.indent
              ? parseBlock(lines[pos]!.indent) : [];
            continue;
          }
          break;
        }
        return [{ kind: "if", branches, else: elseBody }];
      }
      default:
        return [{ kind: "raw", lang, source: `${word} ${rest}` }];
    }
  };

  const tagLine = (c: string, children: () => TplNode[],
                   rawChildren: () => string[]): TplNode[] => {
    // tag#id.class(attr="v" attr2=expr) inline text / = expr / != expr
    let rest = c;
    let tag = "div";
    if (lang === "haml" && rest.startsWith("%")) rest = rest.slice(1);
    const tagM = /^[A-Za-z][\w-]*/.exec(rest);
    if (tagM && !rest.startsWith(".") && !rest.startsWith("#")) {
      tag = tagM[0];
      rest = rest.slice(tag.length);
    }
    let id = "";
    const classes: string[] = [];
    for (;;) {
      const m = /^([.#])([\w-]+)/.exec(rest);
      if (!m) break;
      if (m[1] === "#") id = m[2]!;
      else classes.push(m[2]!);
      rest = rest.slice(m[0].length);
    }
    let attrs = "";
    const attrNodes: TplNode[] = [];
    if (rest.startsWith("(") || (lang === "haml" && rest.startsWith("{")) ||
        (lang === "slim" && rest.startsWith("["))) {
      const close = rest[0] === "(" ? ")" : rest[0] === "{" ? "}" : "]";
      let depth = 0, quote = "", j = 0;
      for (; j < rest.length; j++) {
        const ch = rest[j]!;
        if (quote) { if (ch === quote) quote = ""; continue; }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === rest[0]) depth++;
        else if (ch === close) { depth--; if (depth === 0) break; }
      }
      const attrSrc = rest.slice(1, j);
      rest = rest.slice(j + 1);
      for (const part of splitTopLevel(attrSrc, lang === "haml" ? "," : " ")) {
        const am = /^([\w-]+)\s*(?:=|:)\s*([\s\S]+)$/.exec(part.trim());
        if (!am) { if (part.trim()) attrs += ` ${part.trim()}`; continue; }
        const val = am[2]!.trim();
        if ((val.startsWith('"') && val.endsWith('"')) ||
            (val.startsWith("'") && val.endsWith("'"))) {
          const inner = val.slice(1, -1);
          if (/#{/.test(inner)) {
            attrNodes.push({ kind: "text", text: ` ${am[1]}="` },
              ...interpText(inner), { kind: "text", text: '"' });
          } else attrs += ` ${am[1]}="${inner}"`;
        } else {
          // dynamic attribute: output node inside the tag
          attrNodes.push({ kind: "text", text: ` ${am[1]}="` },
            { kind: "output", expr: liftExpr(val, cfg.dialect, losses),
              escaped: true },
            { kind: "text", text: '"' });
        }
      }
    }
    // slim/haml trailing attribute shorthand: tag attr="v"
    if (lang !== "pug") {
      const am = /^\s+([\w-]+)="([^"]*)"/.exec(rest);
      if (am) { attrs += ` ${am[1]}="${am[2]}"`; rest = rest.slice(am[0].length); }
    }
    const idAttr = id ? ` id="${id}"` : "";
    const classAttr = classes.length ? ` class="${classes.join(" ")}"` : "";
    const selfClose = rest.trim() === "/" || VOID_TAGS.has(tag);
    const openNodes: TplNode[] = attrNodes.length
      ? [{ kind: "text", text: `<${tag}${idAttr}${classAttr}` },
         ...attrNodes, { kind: "text", text: ">\n" }]
      : [{ kind: "text", text: `<${tag}${idAttr}${classAttr}${attrs}>\n` }];
    rest = rest.trim();
    // pug literal block: p. / .class. — indented lines are literal text
    if (lang === "pug" && rest === ".") {
      const literal = rawChildren().join("\n") + "\n";
      return [...openNodes, ...interpText(literal),
        { kind: "text", text: `</${tag}>\n` }];
    }
    // haml whitespace modifiers %p> (outer) %div< (inner) %p>< (both);
    // slim > < ' add trailing/leading space. Approximated in text nodes.
    let modifier = "";
    const modM = /^(><|<>|[><'])(?:\s+([\s\S]+))?$/.exec(rest);
    if (lang !== "pug" && modM) {
      modifier = modM[1]!;
      rest = modM[2] ?? "";
      losses.t1(`${lang}/whitespace-modifier`,
        `${lang} whitespace modifier ${modifier} approximated in literal text`);
    }
    const inner: TplNode[] = [];
    const outRest = /^(==|!=|=)\s*([\s\S]+)$/.exec(rest);
    if (outRest) {
      inner.push({ kind: "output",
        expr: liftExpr(outRest[2]!, cfg.dialect, losses),
        escaped: outRest[1] === "=" });
    } else if (rest && rest !== "/") {
      inner.push(...interpText(rest));
    }
    inner.push(...children());
    if (selfClose && !inner.length)
      return [{ kind: "text",
        text: `<${tag}${idAttr}${classAttr}${attrs}>\n` }];
    let open = openNodes;
    let close = `</${tag}>\n`;
    if (lang === "haml" && modifier) {
      if (modifier.includes("<"))
        open = open.map((n) => n.kind === "text"
          ? { ...n, text: n.text.replace(/\n$/, "") } : n);
      if (modifier.includes(">")) close = `</${tag}>`;
    }
    if (lang === "slim" && modifier) {
      if (modifier === ">" || modifier === "'") close = `</${tag}> `;
      if (modifier === "<")
        open = [{ kind: "text", text: " " }, ...open];
    }
    return [...open, ...inner, { kind: "text", text: close }];
  };

  return parseBlock(lines[0]?.indent ?? 0);
}

// ------------------------------------------- Astro / Svelte lift
/** Split out <script>/<style> blocks as raw nodes; return the rest as
 *  alternating raw/text chunks for further parsing. */
function splitRawBlocks(src: string, lang: string, losses: Losses):
    ({ raw: string } | { text: string })[] {
  const out: ({ raw: string } | { text: string })[] = [];
  const re = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/g;
  let last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    if (m.index > last) out.push({ text: src.slice(last, m.index) });
    losses.t1(`${lang}/${m[1]}`, `<${m[1]}> block kept raw`);
    out.push({ raw: m[0] });
    last = m.index + m[0].length;
  }
  if (last < src.length) out.push({ text: src.slice(last) });
  return out;
}

type BraceSeg = { type: "text"; text: string } |
  { type: "expr"; text: string; raw: string };

function scanBraces(src: string): BraceSeg[] {
  const segs: BraceSeg[] = [];
  let i = 0, textStart = 0;
  while (i < src.length) {
    if (src.startsWith("<!--", i)) {
      const end = src.indexOf("-->", i + 4);
      const stop = end < 0 ? src.length : end + 3;
      if (i > textStart) segs.push({ type: "text", text: src.slice(textStart, i) });
      segs.push({ type: "expr", text: `\u0003comment:${src.slice(i + 4, end < 0 ? src.length : end)}`,
        raw: src.slice(i, stop) });
      i = textStart = stop;
      continue;
    }
    if (src[i] === "{") {
      let depth = 0, quote = "", j = i;
      for (; j < src.length; j++) {
        const c = src[j]!;
        if (quote) {
          if (c === "\\") j++;
          else if (c === quote) quote = "";
          continue;
        }
        if (c === '"' || c === "'" || c === "`") quote = c;
        else if (c === "{") depth++;
        else if (c === "}") { depth--; if (depth === 0) break; }
      }
      if (j >= src.length) throw new Error("unclosed { expression");
      if (i > textStart) segs.push({ type: "text", text: src.slice(textStart, i) });
      segs.push({ type: "expr", text: src.slice(i + 1, j),
        raw: src.slice(i, j + 1) });
      i = textStart = j + 1;
      continue;
    }
    i++;
  }
  if (textStart < src.length)
    segs.push({ type: "text", text: src.slice(textStart) });
  return segs;
}

function liftAstro(src: string, cfg: Cfg, losses: Losses): TplNode[] {
  void cfg;
  const nodes: TplNode[] = [];
  let body = src;
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(src);
  if (fm) {
    losses.t1("astro/frontmatter", "frontmatter kept raw");
    nodes.push({ kind: "raw", lang: "astro", source: fm[0] });
    body = src.slice(fm[0].length);
  }
  for (const chunk of splitRawBlocks(body, "astro", losses)) {
    if ("raw" in chunk) {
      nodes.push({ kind: "raw", lang: "astro", source: chunk.raw });
      continue;
    }
    for (const seg of scanBraces(chunk.text)) {
      if (seg.type === "text") {
        if (/\b(set:html|set:text|define:vars|class:list|client:\w+|server:\w+|slot)=/.test(seg.text))
          losses.t1("astro/directive",
            "astro directive attribute in literal markup (unmodelled)");
        if (/<[A-Z][\w.]*(\s|>)/.test(seg.text))
          losses.t1("astro/component",
            "component tag in literal markup (import/props unmodelled)");
        const slotRe = /<slot\b([^>]*)\/>|<slot\b([^>]*)>([\s\S]*?)<\/slot>/g;
        let last = 0, sm: RegExpExecArray | null, sawSlot = false;
        while ((sm = slotRe.exec(seg.text))) {
          sawSlot = true;
          if (sm.index > last)
            nodes.push({ kind: "text", text: seg.text.slice(last, sm.index) });
          const name = /\bname=(?:"([^"]*)"|'([^']*)')/
            .exec(sm[1] ?? sm[2] ?? "");
          nodes.push({ kind: "yield",
            name: name?.[1] ?? name?.[2] ?? "" });
          if (sm[3]?.trim()) {
            losses.t1("astro/slot-fallback",
              "slot fallback content bridged as body rendered after the yield");
            nodes.push({ kind: "text", text: sm[3] });
          }
          last = sm.index + sm[0].length;
        }
        if (!sawSlot) nodes.push({ kind: "text", text: seg.text });
        else if (last < seg.text.length)
          nodes.push({ kind: "text", text: seg.text.slice(last) });
        continue;
      }
      const t = seg.text.trim();
      if (t.startsWith("\u0003comment:"))
        nodes.push({ kind: "comment", text: t.slice(9).trim() });
      else if (t.startsWith("/*") && t.endsWith("*/"))
        nodes.push({ kind: "comment", text: t.slice(2, -2).trim() });
      else
        nodes.push({ kind: "output", expr: liftExpr(t, "js", losses),
          escaped: true });
    }
  }
  return nodes;
}

function liftSvelte(src: string, cfg: Cfg, losses: Losses): TplNode[] {
  void cfg;
  const nodes: TplNode[] = [];
  for (const chunk of splitRawBlocks(src, "svelte", losses)) {
    if ("raw" in chunk) {
      nodes.push({ kind: "raw", lang: "svelte", source: chunk.raw });
      continue;
    }
    const segs = scanBraces(chunk.text);
    // convert to Seg list for the tree builder; <slot> becomes a tag seg
    const segList: Seg[] = [];
    for (const s of segs) {
      if (s.type !== "text") {
        segList.push({ type: "tag", text: s.text, flavor: "brace",
          raw: s.raw });
        continue;
      }
      if (/\b(class|on|bind|use|transition|animate|let|in|out):[\w-]+\s*=/.test(s.text))
        losses.t1("svelte/directive",
          "svelte directive attribute in literal markup (unmodelled)");
      if (/<[A-Z][\w.]*(\s|>)/.test(s.text) || /\bslot=/.test(s.text))
        losses.t1("svelte/component",
          "component tag / slot attribute in literal markup (unmodelled)");
      const slotRe = /<slot\b([^>]*)\/>|<slot\b([^>]*)>([\s\S]*?)<\/slot>/g;
      let last = 0, sm: RegExpExecArray | null, sawSlot = false;
      while ((sm = slotRe.exec(s.text))) {
        sawSlot = true;
        if (sm.index > last)
          segList.push({ type: "text", text: s.text.slice(last, sm.index),
            flavor: "", raw: s.text.slice(last, sm.index) });
        const name = /\bname=(?:"([^"]*)"|'([^']*)')/
          .exec(sm[1] ?? sm[2] ?? "");
        segList.push({ type: "tag", flavor: "slot",
          text: name?.[1] ?? name?.[2] ?? "", raw: sm[0] });
        if (sm[3]?.trim()) {
          losses.t1("svelte/slot-fallback",
            "slot fallback content bridged as body rendered after the yield");
          segList.push({ type: "text", text: sm[3], flavor: "",
            raw: sm[3] });
        }
        last = sm.index + sm[0].length;
      }
      if (!sawSlot)
        segList.push({ type: "text", text: s.text, flavor: "", raw: s.text });
      else if (last < s.text.length)
        segList.push({ type: "text", text: s.text.slice(last), flavor: "",
          raw: s.text.slice(last) });
    }
    const isTag = (s: Seg, prefixes: string[]) =>
      s.flavor === "brace" &&
      prefixes.some((p) => s.text.trim().startsWith(p));
    const handle = (seg: Seg, p: SegParser): TplNode | null => {
      if (seg.flavor === "slot")
        return { kind: "yield", name: seg.text };
      const t = seg.text.trim();
      if (t.startsWith("\u0003comment:"))
        return { kind: "comment", text: t.slice(9).trim() };
      if (t.startsWith("#if ") || t === "#if") {
        const branches: { cond: Expr; body: TplNode[] }[] = [];
        let cond = t.slice(3).trim();
        let elseBody: TplNode[] | undefined;
        for (;;) {
          const body = p.parseUntil((s) =>
            isTag(s, [":else", "/if"]));
          branches.push({ cond: liftExpr(cond, "js", losses), body });
          const stop = p.expectStop((s) => isTag(s, [":else", "/if"]),
            "{#if} block");
          const st = stop.text.trim();
          if (st.startsWith(":else if")) { cond = st.slice(8).trim(); continue; }
          if (st === ":else") {
            elseBody = p.parseUntil((s) => isTag(s, ["/if"]));
            p.expectStop((s) => isTag(s, ["/if"]), "{#if} block");
          }
          break;
        }
        return { kind: "if", branches, else: elseBody };
      }
      if (t.startsWith("#each ")) {
        const m = /^#each\s+([\s\S]+?)\s+as\s+([A-Za-z_$][\w$]*)\s*(?:,\s*([A-Za-z_$][\w$]*))?\s*(\([\s\S]*\))?$/
          .exec(t);
        if (m?.[4])
          losses.t1("svelte/each-key",
            `each key ${m[4]} dropped; identity/reordering semantics differ`);
        if (!m) throw new Error(`svelte: bad #each header: ${t}`);
        let body = p.parseUntil((s) => isTag(s, [":else", "/each"]));
        let elseBody: TplNode[] | undefined;
        const stop = p.expectStop((s) => isTag(s, [":else", "/each"]),
          "{#each} block");
        if (stop.text.trim() === ":else") {
          elseBody = p.parseUntil((s) => isTag(s, ["/each"]));
          p.expectStop((s) => isTag(s, ["/each"]), "{#each} block");
        }
        if (m[3])
          body = renameInNodes(body, m[3],
            { kind: "member", object: { kind: "name", name: "loop" },
              name: "index0" });
        return { kind: "for", name: m[2]!,
          iter: liftExpr(m[1]!, "js", losses), body, else: elseBody };
      }
      if (t.startsWith("@html "))
        return { kind: "output",
          expr: liftExpr(t.slice(6), "js", losses), escaped: false };
      if (t.startsWith("@const ")) {
        const m = /^@const\s+([A-Za-z_$][\w$]*)\s*=\s*([\s\S]+)$/.exec(t);
        if (m) return { kind: "set", name: m[1]!,
          expr: liftExpr(m[2]!, "js", losses) };
      }
      if (t.startsWith("#snippet")) {
        const m = /^#snippet\s+([A-Za-z_$][\w$]*)\s*(?:\(([\s\S]*)\))?$/.exec(t);
        const body = p.parseUntil((s2) => isTag(s2, ["/snippet"]));
        p.expectStop((s2) => isTag(s2, ["/snippet"]), "{#snippet} block");
        return { kind: "macro", name: m?.[1] ?? "snippet",
          params: parseParams(m?.[2] ?? "", "js", losses), body };
      }
      if (t.startsWith("@render")) {
        const expr = liftExpr(t.slice(7).trim(), "js", losses);
        return { kind: "output", expr, escaped: false };
      }
      if (t.startsWith("#key")) {
        const body = p.parseUntil((s2) => isTag(s2, ["/key"]));
        p.expectStop((s2) => isTag(s2, ["/key"]), "{#key} block");
        losses.t1("svelte/key",
          "{#key} bridged as plain body; remount-on-change semantics dropped");
        return { kind: "fragment", body };
      }
      if (t.startsWith("#await")) {
        const word = t.slice(1).split(/\s/)[0]!;
        let source = seg.raw;
        let depth = 1;
        while (p.peek() && depth > 0) {
          const s = p.next();
          source += s.raw;
          if (s.flavor === "brace") {
            if (s.text.trim().startsWith(`#${word}`)) depth++;
            if (s.text.trim() === `/${word}`) depth--;
          }
        }
        if (depth > 0) throw new Error(`svelte: unclosed {#${word}}`);
        losses.t1(`svelte/${word}`, `{#${word}} block kept raw (unmodelled)`);
        return { kind: "raw", lang: "svelte", source };
      }
      if (t.startsWith("/") || t.startsWith(":"))
        throw new Error(`svelte: unexpected {${t}} with no open block`);
      if (t.startsWith("@") || t.startsWith("#")) {
        losses.t1("svelte/tag", `{${t.split(/\s/)[0]}} kept raw (unmodelled)`);
        return { kind: "raw", lang: "svelte", source: seg.raw };
      }
      return { kind: "output", expr: liftExpr(t, "js", losses), escaped: true };
    };
    const parser = new SegParser(segList, "svelte", handle);
    nodes.push(...parser.parseUntil(() => false));
  }
  return nodes;
}

// ------------------------------------------- Vue SFC lift
function liftVue(src: string, cfg: Cfg, losses: Losses): TplNode[] {
  void cfg;
  const nodes: TplNode[] = [];
  const toks = htmlTokens(src);
  let pos = 0;
  // top level: template/script/style/custom blocks
  let sawTemplate = false;
  while (pos < toks.length) {
    const tok = toks[pos]!;
    if (tok.type === "open" && ["template", "script", "style"].includes(tok.tag) &&
        !tok.selfClose) {
      // capture inner source by token raws until matching close
      let depth = 1;
      let inner = "";
      pos++;
      while (pos < toks.length && depth > 0) {
        const t = toks[pos]!;
        if (t.type === "open" && t.tag === tok.tag && !t.selfClose) depth++;
        if (t.type === "close" && t.tag === tok.tag) {
          depth--;
          if (depth === 0) { pos++; break; }
        }
        inner += t.type === "text" ? t.text : t.raw;
        pos++;
      }
      if (tok.tag === "template") {
        sawTemplate = true;
        nodes.push(...liftVueTemplate(inner, losses));
      } else {
        losses.t1(`vue/${tok.tag}`, `<${tok.tag}> block kept raw`);
        nodes.push({ kind: "raw", lang: "vue",
          source: `${tok.raw}${inner}</${tok.tag}>` });
      }
      continue;
    }
    if (tok.type === "text" && !tok.text.trim()) { pos++; continue; }
    // stray top-level content: treat whole source as template
    if (!sawTemplate) return liftVueTemplate(src, losses);
    pos++;
  }
  if (!sawTemplate && !nodes.length) return liftVueTemplate(src, losses);
  return nodes;
}

function liftVueTemplate(src: string, losses: Losses): TplNode[] {
  const toks = htmlTokens(src);
  let pos = 0;

  const interpText = (text: string): TplNode[] => {
    const out: TplNode[] = [];
    const re = /\{\{([\s\S]*?)\}\}/g;
    let last = 0, m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      if (m.index > last) out.push({ kind: "text", text: text.slice(last, m.index) });
      out.push({ kind: "output", expr: liftExpr(m[1]!, "js", losses),
        escaped: true });
      last = m.index + m[0].length;
    }
    if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
    return out;
  };

  const parseNodes = (stopTag: string | null): TplNode[] => {
    const nodes: TplNode[] = [];
    while (pos < toks.length) {
      const tok = toks[pos]!;
      if (tok.type === "close") {
        if (stopTag && tok.tag === stopTag) { pos++; return nodes; }
        nodes.push({ kind: "text", text: tok.raw });
        pos++;
        continue;
      }
      if (tok.type === "text") { nodes.push(...interpText(tok.text)); pos++; continue; }
      if (tok.type === "comment") {
        nodes.push({ kind: "comment", text: tok.text.trim() });
        pos++;
        continue;
      }
      if (tok.type === "decl") { nodes.push({ kind: "text", text: tok.raw }); pos++; continue; }
      pos++;
      const attrs = tok.attrs;
      const directives = Object.keys(attrs).filter((k) =>
        k.startsWith("v-") || k.startsWith(":") || k.startsWith("@") ||
        k.startsWith("#"));
      const handled = new Set(["v-if", "v-else-if", "v-else", "v-for",
        "v-show", "v-html", "v-text", "v-pre", ":key", "v-bind:key"]);
      if (attrs[":key"] !== undefined || attrs["v-bind:key"] !== undefined)
        losses.t1("vue/key", ":key identity hint dropped");
      const unhandled = directives.filter((k) => !handled.has(k));
      if (tok.tag === "slot") {
        const inner = tok.selfClose ? [] : parseNodes("slot");
        const bound = Object.keys(attrs).filter((k) =>
          k.startsWith(":") || k.startsWith("v-bind:"));
        if (bound.length)
          losses.t1("vue/slot-props",
            `slot bound props ${bound.join(", ")} dropped`);
        if (inner.some((n) => n.kind !== "text" || n.text.trim()))
          losses.t1("vue/slot-fallback",
            "slot fallback content bridged as body rendered after the yield");
        nodes.push({ kind: "fragment", body: [
          { kind: "yield", name: attrs.name ?? "" }, ...inner] });
        continue;
      }
      const slotDir = directives.find((k) =>
        k.startsWith("#") || k.startsWith("v-slot:"));
      if (tok.tag === "template" && slotDir) {
        const name = slotDir.replace(/^#|^v-slot:/, "");
        const inner = tok.selfClose ? [] : parseNodes(tok.tag);
        losses.t1("vue/named-slot",
          `named slot #${name} bridged as a block; scoped slot props dropped`);
        nodes.push({ kind: "block", name, body: inner });
        continue;
      }
      if (!directives.length) {
        if (/^[A-Z]/.test(tok.tag) || tok.tag.includes("-"))
          losses.t1("vue/component",
            "component tag in literal markup (props/import unmodelled)");
        nodes.push({ kind: "text", text: tok.raw });
        continue;
      }
      const inner: TplNode[] = tok.selfClose ? [] : parseNodes(tok.tag);
      const isTemplateTag = tok.tag === "template";
      let body = inner;
      if (attrs["v-html"] !== undefined)
        body = [{ kind: "output",
          expr: liftExpr(attrs["v-html"], "js", losses), escaped: false }];
      if (attrs["v-text"] !== undefined)
        body = [{ kind: "output",
          expr: liftExpr(attrs["v-text"], "js", losses), escaped: true }];
      let element: TplNode[];
      const bindable = unhandled.every((k) =>
        k.startsWith(":") || k.startsWith("@") ||
        k.startsWith("v-bind:") || k.startsWith("v-on:") ||
        k === "v-model" || k.startsWith("v-model:"));
      if (unhandled.length && bindable && !isTemplateTag) {
        const events = unhandled.filter((k) =>
          k.startsWith("@") || k.startsWith("v-on:"));
        if (events.length)
          losses.t1("vue/event",
            `event handler(s) ${events.join(", ")} dropped; no handler equivalent`);
        if (/^[A-Z]/.test(tok.tag) || tok.tag.includes("-"))
          losses.t1("vue/component",
            "component tag bridged as literal tag with bound props as attributes; import/registration unmodelled");
        const dynNames = new Set(unhandled.map((k) =>
          k.replace(/^v-bind:|^:/, "").replace(/^v-model:?/, "modelValue")));
        const staticAttrs = Object.entries(attrs)
          .filter(([k]) => !directives.includes(k) && !dynNames.has(k))
          .map(([k, v]) => v === "" ? ` ${k}`
            : ` ${k}="${v.replace(/"/g, "&quot;")}"`).join("");
        element = [{ kind: "text", text: `<${tok.tag}${staticAttrs}` }];
        for (const k of unhandled) {
          if (k.startsWith("@") || k.startsWith("v-on:")) continue;
          const name = k.replace(/^v-bind:|^:/, "")
            .replace(/^v-model:?/, "modelValue");
          element.push({ kind: "text", text: ` ${name}="` },
            { kind: "output", expr: liftExpr(attrs[k]!, "js", losses),
              escaped: true },
            { kind: "text", text: `"` });
        }
        element.push({ kind: "text",
          text: `${tok.selfClose && !VOID_TAGS.has(tok.tag.toLowerCase()) ? " /" : ""}>` },
          ...body,
          ...(tok.selfClose ? [] : [{ kind: "text", text: `</${tok.tag}>` } as TplNode]));
      } else if (unhandled.length) {
        losses.t1("vue/directives",
          `unmodelled directives ${unhandled.join(", ")} kept as raw tag`);
        element = [{ kind: "raw", lang: "vue", source: tok.raw }, ...body,
          ...(tok.selfClose ? [] : [{ kind: "text", text: `</${tok.tag}>` } as TplNode])];
      } else if (isTemplateTag) {
        element = body;
      } else {
        element = [
          { kind: "text",
            text: tagWithout(tok, (k) => directives.includes(k)) },
          ...body,
          ...(tok.selfClose ? [] : [{ kind: "text", text: `</${tok.tag}>` } as TplNode]),
        ];
      }
      let node: TplNode = element.length === 1
        ? element[0]! : { kind: "fragment", body: element };
      if (attrs["v-for"] !== undefined) {
        const m = /^\(?\s*([A-Za-z_$][\w$]*)\s*(?:,\s*([A-Za-z_$][\w$]*))?\s*(?:,\s*([A-Za-z_$][\w$]*))?\s*\)?\s+(?:in|of)\s+([\s\S]+)$/
          .exec(attrs["v-for"].trim());
        if (!m) throw new Error(`vue: bad v-for: ${attrs["v-for"]}`);
        let forBody = [node];
        const indexName = m[3] ?? (m[2] ? m[2] : undefined);
        // (value, key, index) for objects; (value, index) for arrays —
        // ambiguous: two-name form treated as index (array common case)
        if (indexName)
          forBody = renameInNodes(forBody, indexName,
            { kind: "member", object: { kind: "name", name: "loop" },
              name: "index0" });
        node = { kind: "for", name: m[1]!,
          keyName: m[3] ? m[2] : undefined,
          iter: liftExpr(m[4]!, "js", losses), body: forBody };
      }
      if (attrs["v-if"] !== undefined || attrs["v-show"] !== undefined) {
        if (attrs["v-show"] !== undefined)
          losses.t1("vue/v-show",
            "v-show (CSS display toggle) bridged as conditional render");
        node = { kind: "if", branches: [{
          cond: liftExpr(attrs["v-if"] ?? attrs["v-show"]!, "js", losses),
          body: [node] }] };
      }
      if (attrs["v-else-if"] !== undefined || attrs["v-else"] !== undefined) {
        // merge into previous if node if present
        const prev = nodes[nodes.length - 1];
        if (prev?.kind === "if" && !prev.else) {
          if (attrs["v-else-if"] !== undefined)
            prev.branches.push({
              cond: liftExpr(attrs["v-else-if"], "js", losses), body: [node] });
          else prev.else = [node];
          continue;
        }
        losses.t1("vue/v-else", "v-else without preceding v-if kept conditional");
        node = { kind: "if", branches: [{
          cond: attrs["v-else-if"] !== undefined
            ? liftExpr(attrs["v-else-if"], "js", losses)
            : { kind: "bool", value: true }, body: [node] }] };
      }
      nodes.push(node);
    }
    if (stopTag) throw new Error(`vue: unclosed <${stopTag}>`);
    return nodes;
  };
  return parseNodes(null);
}

// ------------------------------------------------------------- emit helpers
function makeCtx(cfg: Cfg, losses: Losses): EmitCtx {
  return { cfg, losses, scopes: [] };
}

function withScope<T>(ctx: EmitCtx, node: Extract<TplNode, { kind: "for" }>,
                      fn: () => T): T {
  ctx.scopes.push({ name: node.name, keyName: node.keyName, iter: node.iter,
    indexName: `__i${ctx.scopes.length}` });
  try { return fn(); } finally { ctx.scopes.pop(); }
}

function containsLoopMeta(nodes: TplNode[]): boolean {
  let found = false;
  mapNodeExprs(nodes, (e) => {
    mapExpr(e, (x) => {
      if (x.kind === "member" && x.object.kind === "name" &&
          x.object.name === "loop") found = true;
      return null;
    });
    return e;
  });
  return found;
}

function rawStr(node: Extract<TplNode, { kind: "raw" }>, ctx: EmitCtx,
                placeholder: string): string {
  if (node.lang === ctx.cfg.id) return node.source;
  // Portable raw: loop break/continue has a native form in several
  // engines. Jinja/Twig/Nunjucks/Mustache/Handlebars/component formats
  // have none in the core subset, so those stay a named T2.
  const bc = /^(?:\{%-?\s*|\{|@|<#|#|<%[-_]?\s*|-\s*)?(break|continue)\b/
    .exec(node.source.trim());
  if (bc && node.source.trim().length < 24) {
    const word = bc[1]!;
    const forms: Record<string, string> = {
      liquid: `{% ${word} %}`,
      blade: `@${word}`,
      smarty: `{${word}}`,
      freemarker: `<#${word}>`,
      ejs: `<% ${word}; %>`,
      erb: `<% ${word} %>`,
      pug: `- ${word}`,
      haml: `- ${word}`,
      slim: `- ${word}`,
      ...(word === "break" ? { velocity: "#break" } : {}),
    };
    const form = forms[ctx.cfg.id];
    if (form) return form;
  }
  ctx.losses.t2(`raw/${node.lang}`,
    `raw ${node.lang} construct cannot emit as ${ctx.cfg.name}: ${node.source.slice(0, 80)}`);
  return placeholder;
}

function unsupported(ctx: EmitCtx, construct: string, msg: string,
                     placeholder: string): string {
  ctx.losses.t2(construct, msg);
  return placeholder;
}

/** Section -> for bridging for formats without context sections. */
function sectionAsFor(node: Extract<TplNode, { kind: "section" }>,
                      ctx: EmitCtx): Extract<TplNode, { kind: "for" }> {
  ctx.losses.t1(`${ctx.cfg.id}/section`,
    "context section bridged as for-loop over the section value; " +
    "truthy-object sections and parent-context fallback differ");
  return { kind: "for", name: "item", iter: node.path,
    body: renameContext(node.body, "item") };
}

/** Check an expression fits logic-less / restricted output shapes. */
function checkExprShape(e: Expr, ctx: EmitCtx, mode: "path" | "helper" | "liquid") {
  const { cfg, losses } = ctx;
  const bad = (what: string) => losses.t2(`${cfg.id}/expr`,
    `${what} cannot emit as ${cfg.name} (no such expression form)`);
  const walk = (x: Expr, isCallee = false) => {
    switch (x.kind) {
      case "name": case "int": case "float": case "bool": case "string":
      case "null": return;
      case "member":
        if (mode === "path" && x.object.kind === "name" &&
            x.object.name === "loop")
          bad("loop metadata");
        walk(x.object); return;
      case "index":
        walk(x.object);
        if (x.index.kind !== "int" && x.index.kind !== "string")
          bad("computed index");
        return;
      case "call":
        if (mode === "path") { bad("function/helper call"); return; }
        if (x.callee.kind === "name" &&
            x.callee.name.startsWith("$filter:")) {
          x.args.forEach((a) => walk(a)); return;
        }
        if (x.callee.kind === "name" && x.callee.name.startsWith("$")) {
          bad(`expression form ${x.callee.name}`); return;
        }
        walk(x.callee, true);
        x.args.forEach((a) => walk(a));
        return;
      case "binary":
        if (mode === "liquid" && ["..", "~", "+", "-", "*", "/", "%", "??"]
            .includes(x.op)) {
          walk(x.left); walk(x.right); return;
        }
        bad(`operator ${x.op}`); return;
      case "unary":
        if (mode === "liquid" && (x.op === "-" || x.op === "!")) {
          walk(x.expr); return;
        }
        bad(`${x.op} expression`); return;
      case "array":
        if (mode !== "liquid") bad("array literal");
        x.items.forEach((i) => walk(i));
        return;
      case "map":
        // handlebars hash argument
        if (mode !== "helper") bad("map literal");
        x.entries.forEach((en) => walk(en.value));
        return;
      default:
        bad(`${x.kind} expression`);
    }
    void isCallee;
  };
  walk(e);
}

/** Include args as k=v / k: v list. */
function argsStr(args: Record<string, Expr> | undefined, ctx: EmitCtx,
                 style: "eq" | "colon" | "php-array" | "js-object"): string {
  if (!args || !Object.keys(args).length) return "";
  const entries = Object.entries(args).filter(([k]) => {
    if (k.startsWith("$")) {
      ctx.losses.t1(`${ctx.cfg.id}/include-args`,
        `include modifier ${k} has no equivalent here and was dropped`);
      return false;
    }
    return true;
  });
  if (!entries.length) return "";
  switch (style) {
    case "eq": return entries.map(([k, v]) => `${k}=${exprStr(v, ctx)}`).join(" ");
    case "colon": return entries.map(([k, v]) => `${k}: ${exprStr(v, ctx)}`).join(", ");
    case "php-array":
      return `[${entries.map(([k, v]) => `'${k}' => ${exprStr(v, ctx)}`).join(", ")}]`;
    case "js-object":
      return `{ ${entries.map(([k, v]) => `${k}: ${exprStr(v, ctx)}`).join(", ")} }`;
  }
}

const paramsStr = (params: Param[], ctx: EmitCtx): string =>
  params.map((p) => p.default
    ? `${p.name}=${exprStr(p.default, ctx)}` : p.name).join(", ");

// ------------------------------------------- brace-tag emit
function emitBraceTag(nodes: TplNode[], ctx: EmitCtx): string {
  const lang = ctx.cfg.id;
  const liquid = lang === "liquid";
  const emit = (ns: TplNode[]): string => ns.map(emitNode).join("");
  const emitNode = (node: TplNode): string => {
    switch (node.kind) {
      case "text": {
        if (/\{\{|\{%|\{#/.test(node.text)) {
          if (node.text.includes("{% endraw %}") ||
              node.text.includes("{%endraw%}"))
            return unsupported(ctx, `${lang}/text`,
              "literal text contains template delimiters and endraw",
              node.text);
          return `{% raw %}${node.text}{% endraw %}`;
        }
        return node.text;
      }
      case "output": {
        if (liquid && node.expr.kind === "call" &&
            node.expr.callee.kind === "name" &&
            node.expr.callee.name === "$ternary" && !node.filters?.length) {
          const [cond, then, els] = node.expr.args;
          ctx.losses.t1("liquid/ternary",
            "ternary bridged as assign + if/else assign + output");
          return `{% assign __slop_ternary = ${exprStr(els!, ctx)} %}` +
            `{% if ${exprStr(cond!, ctx)} %}` +
            `{% assign __slop_ternary = ${exprStr(then!, ctx)} %}{% endif %}` +
            `{{ __slop_ternary${node.escaped ? " | escape" : ""} }}`;
        }
        if (liquid) checkExprShape(node.expr, ctx, "liquid");
        let inner = outputInner(node, ctx);
        if (node.escaped !== ctx.cfg.escaped) {
          // filter binds tighter than operators: (a + b) | safe, not a + b | safe
          if (!liquid && !node.filters?.length &&
              ["binary", "unary", "ternary", "interp"].includes(node.expr.kind))
            inner = `(${inner})`;
          if (liquid) inner += " | escape";
          else if (lang === "twig") inner += node.escaped ? " | e" : " | raw";
          else if (lang === "nunjucks")
            inner += node.escaped ? " | escape" : " | safe";
          else inner += node.escaped ? " | e" : " | safe";
        }
        return `{{ ${inner} }}`;
      }
      case "if": {
        let out = "";
        node.branches.forEach((b, idx) => {
          const kw = idx === 0 ? "if" : liquid ? "elsif" : lang === "twig" ? "elseif" : "elif";
          out += `{% ${kw} ${exprStr(b.cond, ctx)} %}${emit(b.body)}`;
        });
        if (node.else) out += `{% else %}${emit(node.else)}`;
        return out + "{% endif %}";
      }
      case "for": {
        if (liquid && node.keyName)
          ctx.losses.t2("liquid/for-key",
            "key/value iteration has no Liquid equivalent");
        const header = node.keyName && !liquid
          ? `${node.keyName}, ${node.name} in ${exprStr(node.iter, ctx)}`
          : `${node.name} in ${exprStr(node.iter, ctx)}`;
        return withScope(ctx, node, () =>
          `{% for ${header} %}${emit(node.body)}` +
          (node.else ? `{% else %}${emit(node.else)}` : "") +
          "{% endfor %}");
      }
      case "section":
        if (node.inverted)
          return emitNode({ kind: "if", branches: [{
            cond: { kind: "unary", op: "!", expr: node.path },
            body: node.body }] });
        return emitNode(sectionAsFor(node, ctx));
      case "while":
        return unsupported(ctx, `${lang}/while`,
          `while loop has no ${ctx.cfg.name} equivalent`,
          `{# slop T2 while #}`);
      case "set":
        if (node.body)
          return liquid
            ? `{% capture ${node.name} %}${emit(node.body)}{% endcapture %}`
            : `{% set ${node.name} %}${emit(node.body)}{% endset %}`;
        return liquid
          ? `{% assign ${node.name} = ${exprStr(node.expr!, ctx)} %}`
          : `{% set ${node.name} = ${exprStr(node.expr!, ctx)} %}`;
      case "include": {
        const special = node.args ?? {};
        const realArgs = Object.fromEntries(Object.entries(special)
          .filter(([k]) => !k.startsWith("$")));
        const fallbacks = special.$fallbacks?.kind === "array"
          ? special.$fallbacks.items.map((i) =>
              i.kind === "string" ? `'${i.value}'` : exprStr(i, ctx))
          : [];
        const pathArg = fallbacks.length && !liquid
          ? `['${node.path}', ${fallbacks.join(", ")}]`
          : `'${node.path}'`;
        if (fallbacks.length && liquid)
          ctx.losses.t1("liquid/include-fallbacks",
            "include fallback list bridged as first template only");
        if (special.$context)
          ctx.losses.t1(`${lang}/include-context`,
            "partial context argument has no equivalent here and was dropped");
        const mods: string[] = [];
        if (special.$ignoreMissing) {
          if (liquid)
            ctx.losses.t1("liquid/include-ignore-missing",
              "ignore missing has no liquid equivalent and was dropped");
          else mods.push("ignore missing");
        }
        if (special.$withContext?.kind === "bool") {
          if (lang === "jinja")
            mods.push(special.$withContext.value
              ? "with context" : "without context");
          else if (!special.$withContext.value && lang !== "twig")
            ctx.losses.t1(`${lang}/include-context`,
              "without-context include bridged as normal include; caller variables remain visible");
          // twig: without-context is exactly `only` (added below);
          // with-context is the twig/liquid/nunjucks default, exact
        }
        if (special.$only && lang !== "twig")
          ctx.losses.t1(`${lang}/include-only`,
            "include only (isolated scope) bridged as normal include; caller variables remain visible");
        if (liquid) {
          const args = argsStr(realArgs, ctx, "colon");
          return `{% include ${pathArg}${args ? `, ${args}` : ""} %}`;
        }
        if (lang === "twig") {
          const withArgs = Object.keys(realArgs).length
            ? ` with ${argsStr(realArgs, ctx, "js-object")}` : "";
          const only = special.$only ||
            (special.$withContext?.kind === "bool" &&
             !special.$withContext.value) ? " only" : "";
          return `{% include ${pathArg}${mods.length ? ` ${mods.join(" ")}` : ""}${withArgs}${only} %}`;
        }
        const sets = Object.entries(realArgs).map(([k, v]) =>
          `{% set ${k} = ${exprStr(v, ctx)} %}`).join("");
        if (sets)
          ctx.losses.t1(`${lang}/include-args`,
            "include arguments bridged as assignments before the include; they leak into caller scope");
        return `${sets}{% include ${pathArg}${mods.length ? ` ${mods.join(" ")}` : ""} %}`;
      }
      case "extends":
        if (liquid)
          return unsupported(ctx, "liquid/extends",
            "template inheritance has no Liquid equivalent", "");
        return `{% extends '${node.path}' %}`;
      case "block":
        if (liquid)
          return unsupported(ctx, "liquid/block",
            "inheritance blocks have no Liquid equivalent", emit(node.body));
        return `{% block ${node.name} %}${emit(node.body)}{% endblock %}`;
      case "yield":
        if (lang === "jinja" || lang === "twig") {
          ctx.losses.t1(`${lang}/yield`,
            "yield bridged as block() call");
          return `{{ block('${node.name}') }}`;
        }
        return unsupported(ctx, `${lang}/yield`,
          `yield has no ${ctx.cfg.name} equivalent`, "");
      case "macro":
        if (liquid)
          return unsupported(ctx, "liquid/macro",
            "macros have no Liquid equivalent", "");
        return `{% macro ${node.name}(${paramsStr(node.params, ctx)}) %}` +
          `${emit(node.body)}{% endmacro %}`;
      case "import": {
        if (liquid)
          return unsupported(ctx, "liquid/import",
            "macro imports have no Liquid equivalent", "");
        if (lang === "twig" && node.withContext !== undefined)
          ctx.losses.t1("twig/import-context",
            "macro import context modifier has no Twig equivalent and was dropped; Twig macros are isolated");
        const wc = lang === "twig" || node.withContext === undefined ? ""
          : node.withContext ? " with context" : " without context";
        if (node.names?.length)
          return `{% from '${node.path}' import ` +
            node.names.map((n) => n.alias && n.alias !== n.name
              ? `${n.name} as ${n.alias}` : n.name).join(", ") + `${wc} %}`;
        return `{% import '${node.path}' as ${node.alias ?? "macros"}${wc} %}`;
      }
      case "break": case "continue":
        if (liquid) return `{% ${node.kind} %}`;
        if (lang === "jinja") {
          ctx.losses.t1(`jinja/${node.kind}`,
            `{% ${node.kind} %} needs the jinja2.ext.loopcontrols extension`);
          return `{% ${node.kind} %}`;
        }
        return unsupported(ctx, `${lang}/${node.kind}`,
          `${node.kind} has no ${ctx.cfg.name} equivalent`, "");
      case "fragment": return emit(node.body);
      case "comment":
        return liquid
          ? `{% comment %}${node.text}{% endcomment %}`
          : `{# ${node.text.replace(/#\}/g, "# }")} #}`;
      case "raw": return rawStr(node, ctx, `{# slop T2 raw ${node.lang} #}`);
    }
  };
  return emit(nodes);
}

// ------------------------------------------- mustache/handlebars emit
function emitMustacheLike(nodes: TplNode[], ctx: EmitCtx): string {
  const hb = ctx.cfg.id === "handlebars";
  const macroNames = new Set<string>();
  const scanMacros = (ns: TplNode[]) => {
    for (const n of ns) {
      if (n.kind === "macro") macroNames.add(n.name);
      if ("body" in n && n.body) scanMacros(n.body);
      if (n.kind === "if") {
        n.branches.forEach((b) => scanMacros(b.body));
        if (n.else) scanMacros(n.else);
      }
      if (n.kind === "for" && n.else) scanMacros(n.else);
    }
  };
  scanMacros(nodes);
  const emit = (ns: TplNode[]): string => ns.map(emitNode).join("");
  const condPath = (cond: Expr): string => {
    checkExprShape(cond, ctx, hb ? "helper" : "path");
    return exprStr(cond, ctx);
  };
  const emitNode = (node: TplNode): string => {
    switch (node.kind) {
      case "text":
        if (node.text.includes("{{")) {
          if (hb) return node.text.replace(/\{\{/g, "\\{{");
          ctx.losses.t1("mustache/text",
            "literal {{ in text bridged with delimiter change");
          return `{{=<% %>=}}${node.text}<%={{ }}=%>`;
        }
        return node.text;
      case "output": {
        if (!hb) {
          if (node.filters?.length)
            ctx.losses.t2("mustache/filter",
              `filter "${node.filters[0]!.name}" has no Mustache equivalent`);
          checkExprShape(node.expr, ctx, "path");
          const inner = exprStr(node.expr, ctx);
          return node.escaped ? `{{${inner}}}` : `{{{${inner}}}}`;
        }
        if (node.expr.kind === "call" &&
            node.expr.callee.kind === "name" &&
            macroNames.has(node.expr.callee.name) &&
            !node.filters?.length) {
          const [first, ...restArgs] = node.expr.args;
          let tail = "";
          if (first?.kind === "map" && !restArgs.length)
            tail = " " + first.entries.map((e) =>
              `${e.key.kind === "string" ? e.key.value : exprStr(e.key, ctx)}=${exprStr(e.value, ctx)}`)
              .join(" ");
          else if (first)
            tail = ` ${exprStr(first, ctx)}`;
          return `{{> ${node.expr.callee.name}${tail}}}`;
        }
        checkExprShape(node.expr, ctx, "helper");
        let inner = exprStr(node.expr, ctx);
        let first = true;
        for (const f of node.filters ?? []) {
          if (ESCAPE_FILTERS.has(f.name)) continue;
          const args = f.args.map((a) => exprStr(a, ctx)).join(" ");
          inner = first
            ? `${f.name} ${inner}${args ? " " + args : ""}`
            : `${f.name} (${inner})${args ? " " + args : ""}`;
          first = false;
          ctx.losses.t1(`handlebars/filter-${f.name}`,
            `filter "${f.name}" bridged as helper call (helper must be registered)`);
        }
        return node.escaped ? `{{${inner}}}` : `{{{${inner}}}}`;
      }
      case "if": {
        if (hb) {
          if (node.else?.length === 1 && node.else[0]!.kind === "if") {
            const inner = node.else[0] as Extract<TplNode, { kind: "if" }>;
            return emitNode({ kind: "if",
              branches: [...node.branches, ...inner.branches],
              else: inner.else });
          }
          let out = "";
          node.branches.forEach((b, idx) => {
            out += idx === 0
              ? `{{#if ${condPath(b.cond)}}}` : `{{else if ${condPath(b.cond)}}}`;
            out += emit(b.body);
          });
          if (node.else) out += `{{else}}${emit(node.else)}`;
          return out + "{{/if}}";
        }
        // mustache: section / inverted section chain
        const [first, ...rest] = node.branches;
        const path = condPath(first!.cond);
        let out = `{{#${path}}}${emit(first!.body)}{{/${path}}}`;
        if (rest.length || node.else) {
          const inner: TplNode[] = rest.length
            ? [{ kind: "if", branches: rest, else: node.else }]
            : node.else!;
          out += `{{^${path}}}${emit(inner)}{{/${path}}}`;
        }
        return out;
      }
      case "for": {
        if (node.keyName && !hb)
          ctx.losses.t2("mustache/for-key",
            "key/value iteration has no Mustache equivalent");
        const body = node.name
          ? renameInNodes(node.body, node.name, { kind: "name", name: "this" })
          : node.body;
        const iter = exprStr(node.iter, ctx);
        checkExprShape(node.iter, ctx, hb ? "helper" : "path");
        if (hb)
          return withScope(ctx, node, () =>
            `{{#each ${iter}}}${emit(body)}` +
            (node.else ? `{{else}}${emit(node.else)}` : "") + "{{/each}}");
        const mustacheBody = mapNodeExprs(body, (e) => mapExpr(e, (x) => {
          if (x.kind === "member" && x.object.kind === "name" &&
              x.object.name === "this")
            return { kind: "name", name: x.name };
          return null;
        }));
        return `{{#${iter}}}${emit(mustacheBody)}{{/${iter}}}` +
          (node.else ? `{{^${iter}}}${emit(node.else)}{{/${iter}}}` : "");
      }
      case "section": {
        const path = exprStr(node.path, ctx);
        checkExprShape(node.path, ctx, "path");
        const open = node.inverted ? `{{^${path}}}` : `{{#${path}}}`;
        return `${open}${emit(node.body)}{{/${path}}}`;
      }
      case "while":
        return unsupported(ctx, `${ctx.cfg.id}/while`,
          `while loop has no ${ctx.cfg.name} equivalent`, "{{! slop T2 while }}");
      case "set":
        return unsupported(ctx, `${ctx.cfg.id}/set`,
          `assignment has no ${ctx.cfg.name} equivalent`, "");
      case "include": {
        const context = node.args?.$context;
        const realArgs = Object.fromEntries(Object.entries(node.args ?? {})
          .filter(([k]) => !k.startsWith("$")));
        const args = argsStr(realArgs, ctx, "eq");
        if (!hb && (args || context))
          ctx.losses.t1("mustache/partial-args",
            "partial arguments have no Mustache equivalent and were dropped");
        const ctxArg = hb && context ? ` ${exprStr(context, ctx)}` : "";
        return `{{> ${node.path}${ctxArg}${hb && args ? ` ${args}` : ""}}}`;
      }
      case "extends":
        return unsupported(ctx, `${ctx.cfg.id}/extends`,
          `template inheritance has no ${ctx.cfg.name} equivalent`, "");
      case "block":
        if (hb) {
          ctx.losses.t1("handlebars/block",
            "inheritance block bridged as partial block");
          return `{{#> ${node.name}}}${emit(node.body)}{{/${node.name}}}`;
        }
        return unsupported(ctx, "mustache/block",
          "inheritance blocks have no Mustache equivalent", emit(node.body));
      case "yield":
        if (hb && (node.name === "" || node.name === "partial-block"))
          return "{{> @partial-block}}";
        return unsupported(ctx, `${ctx.cfg.id}/yield`,
          `yield has no ${ctx.cfg.name} equivalent`, "");
      case "macro":
        if (hb && !node.params.length) {
          ctx.losses.t1("handlebars/macro-inline",
            "parameterless macro bridged as an inline partial");
          return `{{#*inline ${JSON.stringify(node.name)}}}` +
            `${emit(node.body)}{{/inline}}`;
        }
        return unsupported(ctx, `${ctx.cfg.id}/macro`,
          `macros have no ${ctx.cfg.name} equivalent (register a helper/partial)`, "");
      case "fragment": return emit(node.body);
      case "comment":
        return hb ? `{{!-- ${node.text.replace(/--\}\}/g, "-- }}")} --}}`
          : `{{! ${node.text.replace(/\}\}/g, "} }")} }}`;
      case "raw": return rawStr(node, ctx, `{{! slop T2 raw ${node.lang} }}`);
    }
  };
  return emit(nodes);
}

// ------------------------------------------- EJS/ERB emit
function emitAngle(nodes: TplNode[], ctx: EmitCtx): string {
  const erb = ctx.cfg.id === "erb";
  const emit = (ns: TplNode[]): string => ns.map(emitNode).join("");
  const stmt = (code: string) => `<% ${code} %>`;
  const emitNode = (node: TplNode): string => {
    switch (node.kind) {
      case "text":
        if (node.text.includes("<%")) {
          ctx.losses.t1(`${ctx.cfg.id}/text`,
            "literal <% in text bridged as output expression");
          return node.text.split("<%")
            .join(erb ? `<%= "<%" %>` : `<%= "<%" %>`);
        }
        return node.text;
      case "output": {
        const inner = outputInner(node, ctx);
        if (erb) return node.escaped ? `<%= ${inner} %>` : `<%== ${inner} %>`;
        return node.escaped ? `<%= ${inner} %>` : `<%- ${inner} %>`;
      }
      case "if": {
        let out = "";
        node.branches.forEach((b, idx) => {
          const cond = exprStr(b.cond, ctx);
          out += erb
            ? stmt(`${idx === 0 ? "if" : "elsif"} ${cond}`)
            : stmt(idx === 0 ? `if (${cond}) {` : `} else if (${cond}) {`);
          out += emit(b.body);
        });
        if (node.else)
          out += (erb ? stmt("else") : stmt("} else {")) + emit(node.else);
        return out + stmt(erb ? "end" : "}");
      }
      case "for": {
        const iter = exprStr(node.iter, ctx);
        const body = withScope(ctx, node, () => emit(node.body));
        let out: string;
        if (erb) {
          const params = node.keyName
            ? `|${node.keyName}, ${node.name}|`
            : `|${node.name}, __i${ctx.scopes.length}|`;
          out = stmt(`${iter}.${node.keyName ? "each" : "each_with_index"} do ${params}`) +
            body + stmt("end");
        } else {
          const params = node.keyName
            ? `([${node.keyName}, ${node.name}], __i${ctx.scopes.length})`
            : `(${node.name}, __i${ctx.scopes.length})`;
          const coll = node.keyName ? `Object.entries(${iter})` : iter;
          // break/continue cannot live inside a forEach arrow: use a
          // real indexed for loop when the body contains one
          const hasBreak = (ns: TplNode[]): boolean => ns.some((n) =>
            n.kind === "break" || n.kind === "continue" ||
            (n.kind === "raw" && /\b(break|continue)\b/.test(n.source)) ||
            (n.kind === "if" && (n.branches.some((b) => hasBreak(b.body)) ||
              (n.else ? hasBreak(n.else) : false))) ||
            (n.kind === "fragment" && hasBreak(n.body)));
          if (hasBreak(node.body)) {
            const idx = `__i${ctx.scopes.length}`;
            const decl = node.keyName
              ? `const [${node.keyName}, ${node.name}] = ${coll}[${idx}];`
              : `const ${node.name} = ${coll}[${idx}];`;
            out = stmt(`for (let ${idx} = 0; ${idx} < ${coll}.length; ${idx}++) { ${decl}`) +
              body + stmt("}");
          } else
            out = stmt(`${coll}.forEach(${params} => {`) + body + stmt("});");
        }
        if (node.else) {
          ctx.losses.t1(`${ctx.cfg.id}/for-else`,
            "empty-collection branch bridged as separate length check");
          const emptyCond = erb ? `${iter}.empty?` : `!${iter}.length`;
          out += emitNode({ kind: "if", branches: [{
            cond: { kind: "native", source: emptyCond, lang: ctx.cfg.dialect },
            body: node.else }] });
        }
        return out;
      }
      case "section":
        if (node.inverted)
          return emitNode({ kind: "if", branches: [{
            cond: { kind: "unary", op: "!", expr: node.path },
            body: node.body }] });
        return emitNode(sectionAsFor(node, ctx));
      case "while":
        return stmt(erb ? `while ${exprStr(node.cond, ctx)}`
                        : `while (${exprStr(node.cond, ctx)}) {`) +
          emit(node.body) + stmt(erb ? "end" : "}");
      case "set":
        if (node.body)
          return unsupported(ctx, `${ctx.cfg.id}/capture`,
            `capture blocks have no ${ctx.cfg.name} equivalent`, "");
        return stmt(erb
          ? `${node.name} = ${exprStr(node.expr!, ctx)}`
          : `${node.assign ? "" : "const "}${node.name} = ${exprStr(node.expr!, ctx)};`);
      case "include": {
        if (erb) {
          const locals = node.args
            ? `, locals: ${argsStr(node.args, ctx, "js-object")}` : "";
          return `<%= render partial: '${node.path}'${locals} %>`;
        }
        const args = node.args ? `, ${argsStr(node.args, ctx, "js-object")}` : "";
        return `<%- include('${node.path}'${args}) %>`;
      }
      case "extends":
        return unsupported(ctx, `${ctx.cfg.id}/extends`,
          `template inheritance has no ${ctx.cfg.name} equivalent (use a layout include)`, "");
      case "block":
        if (erb)
          return stmt(`content_for :${node.name} do`) + emit(node.body) + stmt("end");
        return unsupported(ctx, "ejs/block",
          "inheritance blocks have no EJS equivalent", emit(node.body));
      case "yield":
        if (erb) return node.name ? `<%= yield :${node.name} %>` : "<%= yield %>";
        return unsupported(ctx, "ejs/yield", "yield has no EJS equivalent", "");
      case "macro":
        return unsupported(ctx, `${ctx.cfg.id}/macro`,
          `macros have no ${ctx.cfg.name} equivalent (define a helper function)`, "");
      case "break": case "continue":
        return erb ? `<% ${node.kind} %>` : `<% ${node.kind}; %>`;
      case "fragment": return emit(node.body);
      case "comment": return `<%# ${node.text.replace(/%>/g, "% >")} %>`;
      case "raw": return rawStr(node, ctx, `<%# slop T2 raw ${node.lang} %>`);
    }
  };
  return emit(nodes);
}

// ------------------------------------------- Blade emit
function emitBlade(nodes: TplNode[], ctx: EmitCtx): string {
  const emit = (ns: TplNode[]): string => ns.map(emitNode).join("");
  const emitNode = (node: TplNode): string => {
    switch (node.kind) {
      case "text":
        if (/\{\{|\{!!/.test(node.text) ||
            /@(?:if|foreach|section|yield|include|extends|php|verbatim)\b/
              .test(node.text))
          return `@verbatim${node.text}@endverbatim`;
        return node.text;
      case "output": {
        if (node.expr.kind === "call" &&
            node.expr.callee.kind === "name" &&
            node.expr.callee.name === "$super" && !node.filters?.length)
          return "@parent";
        const inner = outputInner(node, ctx);
        return node.escaped ? `{{ ${inner} }}` : `{!! ${inner} !!}`;
      }
      case "if": {
        let out = "";
        node.branches.forEach((b, idx) => {
          out += idx === 0
            ? `@if(${exprStr(b.cond, ctx)})`
            : `@elseif(${exprStr(b.cond, ctx)})`;
          out += emit(b.body);
        });
        if (node.else) out += `@else${emit(node.else)}`;
        return out + "@endif";
      }
      case "for": {
        const iter = exprStr(node.iter, ctx);
        const as = node.keyName
          ? `$${node.keyName} => $${node.name}` : `$${node.name}`;
        const body = withScope(ctx, node, () => emit(node.body));
        if (node.else)
          return `@forelse(${iter} as ${as})${body}@empty${emit(node.else)}@endforelse`;
        return `@foreach(${iter} as ${as})${body}@endforeach`;
      }
      case "section":
        if (node.inverted)
          return emitNode({ kind: "if", branches: [{
            cond: { kind: "unary", op: "!", expr: node.path },
            body: node.body }] });
        return emitNode(sectionAsFor(node, ctx));
      case "while":
        return `@while(${exprStr(node.cond, ctx)})${emit(node.body)}@endwhile`;
      case "set":
        if (node.body)
          return unsupported(ctx, "blade/capture",
            "capture blocks have no Blade equivalent", "");
        return `@php($${node.name} = ${exprStr(node.expr!, ctx)})`;
      case "include": {
        const args = node.args ? `, ${argsStr(node.args, ctx, "php-array")}` : "";
        return `@include('${node.path}'${args})`;
      }
      case "extends": return `@extends('${node.path}')`;
      case "block":
        return `@section('${node.name}')${emit(node.body)}@endsection`;
      case "yield": return `@yield('${node.name}')`;
      case "macro":
        return unsupported(ctx, "blade/macro",
          "macros have no Blade equivalent (use a component)", "");
      case "break": case "continue":
        return `@${node.kind}`;
      case "fragment": return emit(node.body);
      case "comment":
        return `{{-- ${node.text.replace(/--\}\}/g, "-- }}")} --}}`;
      case "raw": return rawStr(node, ctx, `{{-- slop T2 raw ${node.lang} --}}`);
    }
  };
  return emit(nodes);
}

// ------------------------------------------- Smarty emit
function emitSmarty(nodes: TplNode[], ctx: EmitCtx): string {
  const emit = (ns: TplNode[]): string => ns.map(emitNode).join("");
  const emitNode = (node: TplNode): string => {
    switch (node.kind) {
      case "text":
        if (/\{[$\/a-zA-Z#]/.test(node.text))
          return node.text.replace(/\{/g, "{ldelim}").replace(/\}/g, "{rdelim}");
        return node.text;
      case "output": {
        if (node.expr.kind === "call" &&
            node.expr.callee.kind === "name" &&
            node.expr.callee.name === "$super" && !node.filters?.length)
          return "{$smarty.block.parent}";
        if (node.expr.kind === "call" && node.expr.callee.kind === "name" &&
            !node.expr.callee.name.startsWith("$") && !node.filters?.length) {
          const mapArg = node.expr.args.length === 1 &&
            node.expr.args[0]!.kind === "map" ? node.expr.args[0] : null;
          if (mapArg && mapArg.kind === "map") {
            const attrs = mapArg.entries.map((e) =>
              `${e.key.kind === "string" ? e.key.value : exprStr(e.key, ctx)}=${exprStr(e.value, ctx)}`)
              .join(" ");
            return `{call name=${node.expr.callee.name}${attrs ? ` ${attrs}` : ""}}`;
          }
          if (!node.expr.args.length)
            return `{call name=${node.expr.callee.name}}`;
          ctx.losses.t1("smarty/call",
            "positional macro call bridged as {call}; arguments dropped (Smarty calls are named)");
          return `{call name=${node.expr.callee.name}}`;
        }
        let inner = outputInner(node, ctx);
        if (node.escaped) {
          if (!node.filters?.length &&
              (["binary", "unary", "ternary", "interp"].includes(node.expr.kind) ||
               // loop-metadata rewrites can yield a binary expression
               /^[^|]*\s[-+~]\s/.test(inner)))
            inner = `(${inner})`;
          inner += "|escape";
        }
        return `{${inner}}`;
      }
      case "if": {
        let out = "";
        node.branches.forEach((b, idx) => {
          out += idx === 0
            ? `{if ${exprStr(b.cond, ctx)}}`
            : `{elseif ${exprStr(b.cond, ctx)}}`;
          out += emit(b.body);
        });
        if (node.else) out += `{else}${emit(node.else)}`;
        return out + "{/if}";
      }
      case "for": {
        const body = withScope(ctx, node, () => emit(node.body));
        if (node.iter.kind === "binary" && node.iter.op === "..")
          return `{for $${node.name}=${exprStr(node.iter.left, ctx)} to ${exprStr(node.iter.right, ctx)}}${body}{/for}`;
        const as = node.keyName
          ? `$${node.keyName} => $${node.name}` : `$${node.name}`;
        return `{foreach ${exprStr(node.iter, ctx)} as ${as}}${body}` +
          (node.else ? `{foreachelse}${emit(node.else)}` : "") + "{/foreach}";
      }
      case "section":
        if (node.inverted)
          return emitNode({ kind: "if", branches: [{
            cond: { kind: "unary", op: "!", expr: node.path },
            body: node.body }] });
        return emitNode(sectionAsFor(node, ctx));
      case "while":
        return `{while ${exprStr(node.cond, ctx)}}${emit(node.body)}{/while}`;
      case "set":
        if (node.body)
          return `{capture name=${node.name}}${emit(node.body)}{/capture}`;
        return `{assign var=${node.name} value=${exprStr(node.expr!, ctx)}}`;
      case "include": {
        const args = argsStr(node.args, ctx, "eq");
        return `{include file="${node.path}"${args ? " " + args : ""}}`;
      }
      case "extends": return `{extends file="${node.path}"}`;
      case "block": {
        const isSuper = (n: TplNode | undefined) =>
          n?.kind === "output" && n.expr.kind === "call" &&
          n.expr.callee.kind === "name" &&
          n.expr.callee.name === "$super";
        if (isSuper(node.body[0]))
          return `{block name=${node.name} append}` +
            `${emit(node.body.slice(1))}{/block}`;
        if (isSuper(node.body[node.body.length - 1]))
          return `{block name=${node.name} prepend}` +
            `${emit(node.body.slice(0, -1))}{/block}`;
        return `{block name=${node.name}}${emit(node.body)}{/block}`;
      }
      case "yield":
        ctx.losses.t1("smarty/yield", "yield bridged as empty block");
        return `{block name=${node.name}}{/block}`;
      case "macro": {
        const params = node.params.map((p) => p.default
          ? `${p.name}=${exprStr(p.default, ctx)}` : p.name).join(" ");
        return `{function name=${node.name}${params ? " " + params : ""}}` +
          `${emit(node.body)}{/function}`;
      }
      case "break": case "continue":
        return `{${node.kind}}`;
      case "fragment": return emit(node.body);
      case "comment":
        return `{* ${node.text.replace(/\*\}/g, "* }")} *}`;
      case "raw": return rawStr(node, ctx, `{* slop T2 raw ${node.lang} *}`);
    }
  };
  return emit(nodes);
}

// ------------------------------------------- Velocity emit
function emitVelocity(nodes: TplNode[], ctx: EmitCtx): string {
  const emit = (ns: TplNode[]): string => ns.map(emitNode).join("");
  const emitNode = (node: TplNode): string => {
    switch (node.kind) {
      case "text":
        return node.text
          .replace(/\$(?=[A-Za-z_{!])/g, "\\$")
          .replace(/#(?=[A-Za-z])/g, "\\#");
      case "output": {
        if (node.expr.kind === "call" && node.expr.callee.kind === "name" &&
            !node.expr.callee.name.startsWith("$") && !node.filters?.length &&
            !node.escaped) {
          ctx.losses.t1("velocity/macro-call",
            "macro call bridged as #name(...) velocimacro invocation");
          return `#${node.expr.callee.name}(${node.expr.args
            .map((a) => exprStr(a, ctx)).join(" ")})`;
        }
        const quiet = node.filters?.length === 1 &&
          node.filters[0]!.name === "default" &&
          node.filters[0]!.args[0]?.kind === "string" &&
          (node.filters[0]!.args[0] as Extract<Expr, { kind: "string" }>).value === "";
        checkExprShape(node.expr, ctx, "helper");
        let inner = quiet ? exprStr(node.expr, ctx) : outputInner(node, ctx);
        if (node.escaped) {
          ctx.losses.t1("velocity/escape",
            "escaped output bridged as $esc.html(...) (requires EscapeTool)");
          inner = `$esc.html(${inner})`;
        }
        // formal notation ${ref}: root reference loses its $
        const formal = inner.replace(/^\$/, "");
        return quiet ? `$!{${formal}}` : `\${${formal}}`;
      }
      case "if": {
        let out = "";
        node.branches.forEach((b, idx) => {
          out += idx === 0
            ? `#if(${exprStr(b.cond, ctx)})`
            : `#elseif(${exprStr(b.cond, ctx)})`;
          out += emit(b.body);
        });
        if (node.else) out += `#else${emit(node.else)}`;
        return out + "#end";
      }
      case "for": {
        const body = withScope(ctx, node, () => emit(node.body));
        let out = `#foreach($${node.name} in ${exprStr(node.iter, ctx)})${body}#end`;
        if (node.keyName)
          ctx.losses.t2("velocity/for-key",
            "key/value iteration has no Velocity equivalent");
        if (node.else) {
          ctx.losses.t1("velocity/for-else",
            "empty-collection branch bridged as separate #if check");
          const iter = exprStr(node.iter, ctx);
          out += `#if(!${iter} || ${iter}.isEmpty())${emit(node.else)}#end`;
        }
        return out;
      }
      case "section":
        if (node.inverted)
          return emitNode({ kind: "if", branches: [{
            cond: { kind: "unary", op: "!", expr: node.path },
            body: node.body }] });
        return emitNode(sectionAsFor(node, ctx));
      case "while":
        return unsupported(ctx, "velocity/while",
          "while loop has no Velocity equivalent", "#* slop T2 while *#");
      case "set":
        if (node.body)
          return `#define($${node.name})${emit(node.body)}#end`;
        return `#set($${node.name} = ${exprStr(node.expr!, ctx)})`;
      case "include": {
        let prefix = "";
        if (node.args) {
          if (Object.keys(node.args).some((k) => k.startsWith("$")))
            ctx.losses.t1("velocity/include-context",
              "partial context/modifier arguments dropped");
          ctx.losses.t1("velocity/include-args",
            "include arguments bridged as #set before #parse (shared context)");
          prefix = Object.entries(node.args)
            .filter(([k]) => !k.startsWith("$"))
            .map(([k, v]) => `#set($${k} = ${exprStr(v, ctx)})`).join("");
        }
        return `${prefix}#parse("${node.path}")`;
      }
      case "extends": case "block": case "yield":
        return unsupported(ctx, `velocity/${node.kind}`,
          `template inheritance has no Velocity equivalent`, "");
      case "macro": {
        const params = node.params.map((p) => `$${p.name}`).join(" ");
        if (node.params.some((p) => p.default))
          ctx.losses.t1("velocity/macro-defaults",
            "macro parameter defaults dropped (Velocity macros have none)");
        return `#macro(${node.name}${params ? " " + params : ""})` +
          `${emit(node.body)}#end`;
      }
      case "break": case "continue":
        return `#${node.kind}`;
      case "fragment": return emit(node.body);
      case "comment":
        return `#* ${node.text.replace(/\*#/g, "* #")} *#`;
      case "raw": return rawStr(node, ctx, `#* slop T2 raw ${node.lang} *#`);
    }
  };
  return emit(nodes);
}

// ------------------------------------------- FreeMarker emit
function emitFreemarker(nodes: TplNode[], ctx: EmitCtx): string {
  const emit = (ns: TplNode[]): string => ns.map(emitNode).join("");
  const emitNode = (node: TplNode): string => {
    switch (node.kind) {
      case "text":
        if (node.text.includes("${") || node.text.includes("<#"))
          return `<#noparse>${node.text}</#noparse>`;
        return node.text;
      case "output": {
        if (node.expr.kind === "call" && node.expr.callee.kind === "name" &&
            !node.expr.callee.name.startsWith("$") && !node.filters?.length &&
            !node.escaped) {
          const mapArg = node.expr.args.length === 1 &&
            node.expr.args[0]!.kind === "map" ? node.expr.args[0] : null;
          if (mapArg && mapArg.kind === "map") {
            const attrs = mapArg.entries.map((e) =>
              `${e.key.kind === "string" ? e.key.value : exprStr(e.key, ctx)}=${exprStr(e.value, ctx)}`)
              .join(" ");
            return `<@${node.expr.callee.name}${attrs ? ` ${attrs}` : ""}/>`;
          }
          if (!node.expr.args.length)
            return `<@${node.expr.callee.name}/>`;
          ctx.losses.t1("freemarker/macro-call",
            "positional macro call bridged as user directive; arguments dropped (FreeMarker calls are named)");
          return `<@${node.expr.callee.name}/>`;
        }
        let inner = outputInner(node, ctx);
        if (node.escaped) inner = `(${inner})?html`;
        return `\${${inner}}`;
      }
      case "if": {
        let out = "";
        node.branches.forEach((b, idx) => {
          out += idx === 0
            ? `<#if ${exprStr(b.cond, ctx)}>`
            : `<#elseif ${exprStr(b.cond, ctx)}>`;
          out += emit(b.body);
        });
        if (node.else) out += `<#else>${emit(node.else)}`;
        return out + "</#if>";
      }
      case "for": {
        const as = node.keyName ? `${node.keyName}, ${node.name}` : node.name;
        const body = withScope(ctx, node, () => emit(node.body));
        return `<#list ${exprStr(node.iter, ctx)} as ${as}>${body}` +
          (node.else ? `<#else>${emit(node.else)}` : "") + "</#list>";
      }
      case "section":
        if (node.inverted)
          return emitNode({ kind: "if", branches: [{
            cond: { kind: "unary", op: "!", expr: node.path },
            body: node.body }] });
        return emitNode(sectionAsFor(node, ctx));
      case "while":
        return unsupported(ctx, "freemarker/while",
          "while loop has no FreeMarker equivalent", "<#-- slop T2 while -->");
      case "set":
        if (node.body)
          return `<#assign ${node.name}>${emit(node.body)}</#assign>`;
        return `<#assign ${node.name} = ${exprStr(node.expr!, ctx)}>`;
      case "include": {
        let prefix = "";
        if (node.args) {
          if (Object.keys(node.args).some((k) => k.startsWith("$")))
            ctx.losses.t1("freemarker/include-context",
              "partial context/modifier arguments dropped");
          ctx.losses.t1("freemarker/include-args",
            "include arguments bridged as <#assign> before include");
          prefix = Object.entries(node.args)
            .filter(([k]) => !k.startsWith("$"))
            .map(([k, v]) => `<#assign ${k} = ${exprStr(v, ctx)}>`).join("");
        }
        return `${prefix}<#include "${node.path}">`;
      }
      case "extends": case "block": case "yield":
        return unsupported(ctx, `freemarker/${node.kind}`,
          "template inheritance has no FreeMarker equivalent", "");
      case "macro": {
        const params = node.params.map((p) => p.default
          ? `${p.name}=${exprStr(p.default, ctx)}` : p.name).join(" ");
        return `<#macro ${node.name}${params ? " " + params : ""}>` +
          `${emit(node.body)}</#macro>`;
      }
      case "import":
        if (node.names?.length)
          return unsupported(ctx, "freemarker/import-names",
            "from-import of individual macros has no FreeMarker equivalent; import the namespace", "");
        return `<#import "${node.path}" as ${node.alias ?? "macros"}>`;
      case "break": case "continue":
        return `<#${node.kind}>`;
      case "fragment": return emit(node.body);
      case "comment":
        return `<#-- ${node.text.replace(/-->/g, "-- >")} -->`;
      case "raw": return rawStr(node, ctx, `<#-- slop T2 raw ${node.lang} -->`);
    }
  };
  return emit(nodes);
}

// ------------------------------------------- Razor emit
function emitRazor(nodes: TplNode[], ctx: EmitCtx): string {
  const emit = (ns: TplNode[]): string => ns.map(emitNode).join("");
  const emitNode = (node: TplNode): string => {
    switch (node.kind) {
      case "text":
        return node.text.replace(/@(?=[A-Za-z_({])/g, "@@");
      case "output": {
        const inner = outputInner(node, ctx);
        if (!node.escaped) return `@Html.Raw(${inner})`;
        return /^[A-Za-z_][\w.]*(\([\s\S]*\))?$/.test(inner)
          ? `@${inner}` : `@(${inner})`;
      }
      case "if": {
        let out = "";
        node.branches.forEach((b, idx) => {
          out += idx === 0
            ? `@if (${exprStr(b.cond, ctx)}) {`
            : ` else if (${exprStr(b.cond, ctx)}) {`;
          out += emit(b.body) + "}";
        });
        if (node.else) out += ` else {${emit(node.else)}}`;
        return out;
      }
      case "for": {
        const iter = exprStr(node.iter, ctx);
        const useIdx = containsLoopMeta(node.body) && !node.keyName;
        if (useIdx)
          ctx.losses.t1("razor/loop-meta",
            "loop metadata bridged via LINQ Select with index");
        const decl = node.keyName
          ? `var (${node.keyName}, ${node.name})`
          : useIdx ? `var (${node.name}, __i${ctx.scopes.length})`
          : `var ${node.name}`;
        const coll = useIdx
          ? `(${iter}).Select((__x, __j) => (__x, __j))` : iter;
        const body = withScope(ctx, node, () => emit(node.body));
        let out = `@foreach (${decl} in ${coll}) {${body}}`;
        if (node.else) {
          ctx.losses.t1("razor/for-else",
            "empty-collection branch bridged as separate Any() check");
          out += `@if (!(${iter}).Any()) {${emit(node.else)}}`;
        }
        return out;
      }
      case "section":
        if (node.inverted)
          return emitNode({ kind: "if", branches: [{
            cond: { kind: "unary", op: "!", expr: node.path },
            body: node.body }] });
        return emitNode(sectionAsFor(node, ctx));
      case "while":
        return `@while (${exprStr(node.cond, ctx)}) {${emit(node.body)}}`;
      case "set":
        if (node.body)
          return unsupported(ctx, "razor/capture",
            "capture blocks have no Razor equivalent", "");
        return `@{ ${node.assign ? "" : "var "}${node.name} = ${exprStr(node.expr!, ctx)}; }`;
      case "include": {
        if (node.args &&
            Object.keys(node.args).some((k) => k !== "model"))
          ctx.losses.t1("razor/include-args",
            "only a single model argument bridges to <partial>; others dropped");
        const model = node.args?.model
          ? ` model="${exprStr(node.args.model, ctx)}"` : "";
        return `<partial name="${node.path}"${model} />`;
      }
      case "extends": return `@{ Layout = "${node.path}"; }`;
      case "block":
        return `@section ${node.name} {${emit(node.body)}}`;
      case "yield":
        return node.name
          ? `@RenderSection("${node.name}", required: false)`
          : "@RenderBody()";
      case "macro":
        return `@helper ${node.name}(${paramsStr(node.params, ctx)}) {${emit(node.body)}}`;
      case "break": case "continue":
        return `@{ ${node.kind}; }`;
      case "fragment": return emit(node.body);
      case "comment":
        return `@* ${node.text.replace(/\*@/g, "* @")} *@`;
      case "raw": return rawStr(node, ctx, `@* slop T2 raw ${node.lang} *@`);
    }
  };
  const fnInner: string[] = [];
  let fnAt = -1;
  const merged = nodes.filter((node, idx) => {
    const m = node.kind === "raw" && node.lang === "razor"
      ? /^@functions \{([\s\S]*)\}$/.exec(node.source.trim()) : null;
    if (!m) return true;
    if (fnAt < 0) fnAt = idx;
    fnInner.push(m[1]!.trim());
    return false;
  });
  if (fnInner.length === 1) return emit(nodes); // verbatim round-trip
  if (fnInner.length)
    merged.splice(Math.min(fnAt, merged.length), 0,
      { kind: "raw", lang: "razor",
        source: `@functions {\n${fnInner.join("\n")}\n}` });
  return emit(merged);
}

// ------------------------------------------- Thymeleaf emit
function emitThymeleaf(nodes: TplNode[], ctx: EmitCtx): string {
  const emit = (ns: TplNode[]): string => {
    let out = "";
    for (let i = 0; i < ns.length; i++) {
      const n = ns[i]!;
      if (n.kind === "set" && !n.body && n.expr) {
        const sets = [n];
        while (i + 1 < ns.length && ns[i + 1]!.kind === "set" &&
               !(ns[i + 1] as Extract<TplNode, { kind: "set" }>).body)
          sets.push(ns[++i] as Extract<TplNode, { kind: "set" }>);
        const withAttr = sets.map((st) =>
          `${st.name}=\${${exprStr(st.expr!, ctx)}}`).join(",");
        if (i + 1 < ns.length) {
          // assignment scope extends over the remaining siblings
          out += `<th:block th:with="${withAttr}">${emit(ns.slice(i + 1))}</th:block>`;
          return out;
        }
        ctx.losses.t1("thymeleaf/set",
          "assignment bridged as th:with on an empty block; scope does not extend to siblings");
        out += `<th:block th:with="${withAttr}"></th:block>`;
        continue;
      }
      out += emitNode(n);
    }
    return out;
  };
  const emitNode = (node: TplNode): string => {
    switch (node.kind) {
      case "text":
        if (/\[\[[$*#@~]\{/.test(node.text)) {
          ctx.losses.t1("thymeleaf/text",
            "literal [[...]] in text wrapped in th:inline=none span");
          return `<span th:inline="none">${node.text}</span>`;
        }
        return node.text;
      case "output": {
        const inner = outputInner(node, ctx);
        return node.escaped ? `[[${"${"}${inner}}]]` : `[(${ "${"}${inner}})]`;
      }
      case "if": {
        // elif chains nest inside else th:block
        const [first, ...rest] = node.branches;
        let out = `<th:block th:if="\${${exprStr(first!.cond, ctx)}}">` +
          `${emit(first!.body)}</th:block>`;
        if (rest.length || node.else) {
          const inner: TplNode[] = rest.length
            ? [{ kind: "if", branches: rest, else: node.else }]
            : node.else!;
          out += `<th:block th:unless="\${${exprStr(first!.cond, ctx)}}">` +
            `${emit(inner)}</th:block>`;
        }
        return out;
      }
      case "for": {
        const iter = exprStr(node.iter, ctx);
        const body = withScope(ctx, node, () => emit(node.body));
        let out = `<th:block th:each="${node.name}, ${node.name}Stat : \${${iter}}">` +
          `${body}</th:block>`;
        if (node.keyName)
          ctx.losses.t2("thymeleaf/for-key",
            "key/value iteration needs map entry access (entry.key/entry.value)");
        if (node.else) {
          ctx.losses.t1("thymeleaf/for-else",
            "empty-collection branch bridged as #lists.isEmpty check");
          out += `<th:block th:if="\${#lists.isEmpty(${iter})}">` +
            `${emit(node.else)}</th:block>`;
        }
        return out;
      }
      case "section":
        if (node.inverted)
          return emitNode({ kind: "if", branches: [{
            cond: { kind: "unary", op: "!", expr: node.path },
            body: node.body }] });
        return emitNode(sectionAsFor(node, ctx));
      case "while":
        return unsupported(ctx, "thymeleaf/while",
          "while loop has no Thymeleaf equivalent", "<!--/* slop T2 while */-->");
      case "set":
        if (node.body)
          return unsupported(ctx, "thymeleaf/capture",
            "capture blocks have no Thymeleaf equivalent", "");
        ctx.losses.t1("thymeleaf/set",
          "assignment bridged as th:with on an empty block; scope does not extend to siblings");
        return `<th:block th:with="${node.name}=\${${exprStr(node.expr!, ctx)}}"></th:block>`;
      case "include": {
        const [tpl, frag] = node.path.split("#");
        const argEntries = node.args
          ? Object.entries(node.args).filter(([k]) => !k.startsWith("$"))
          : [];
        if (node.args && !frag)
          ctx.losses.t1("thymeleaf/include-args",
            "fragment arguments not passed (use th:with at call site)");
        if (frag && argEntries.some(([k]) => !/^arg\d+$/.test(k)))
          ctx.losses.t1("thymeleaf/fragment-args",
            "fragment argument names bridged positionally");
        const ref = frag
          ? `~{${tpl} :: ${frag}${argEntries.length
              ? `(${argEntries.map(([, v]) => exprStr(v, ctx)).join(", ")})` : ""}}`
          : `~{${node.path}}`;
        return `<th:block th:insert="${ref}"></th:block>`;
      }
      case "extends":
        return unsupported(ctx, "thymeleaf/extends",
          "template inheritance needs the layout dialect; not modelled", "");
      case "block":
        return `<th:block th:fragment="${node.name}">${emit(node.body)}</th:block>`;
      case "yield":
        return unsupported(ctx, "thymeleaf/yield",
          "yield has no Thymeleaf equivalent without layout dialect", "");
      case "macro": {
        if (node.params.length)
          ctx.losses.t1("thymeleaf/macro-params",
            "macro parameters bridged as fragment parameters");
        const params = node.params.map((p) => p.name).join(", ");
        return `<th:block th:fragment="${node.name}${params ? `(${params})` : ""}">` +
          `${emit(node.body)}</th:block>`;
      }
      case "fragment": return emit(node.body);
      case "comment":
        return `<!--/* ${node.text.replace(/\*\//g, "* /")} */-->`;
      case "raw": return rawStr(node, ctx, `<!--/* slop T2 raw ${node.lang} */-->`);
    }
  };
  return emit(nodes);
}

// ------------------------------------------- XSLT emit
function emitXslt(nodes: TplNode[], ctx: EmitCtx): string {
  const emit = (ns: TplNode[]): string => ns.map(emitNode).join("");
  const emitNode = (node: TplNode): string => {
    switch (node.kind) {
      case "text": {
        if (/&(?!(amp|lt|gt|quot|apos|#\d+);)/.test(node.text) ||
            /<(br|hr|img|input|meta|link)\b[^>]*[^/]>/.test(node.text))
          ctx.losses.t1("xslt/text",
            "literal text may not be well-formed XML (bare & or void HTML tag)");
        return node.text;
      }
      case "output": {
        if (node.expr.kind === "call" &&
            node.expr.callee.kind === "name" &&
            !node.expr.callee.name.startsWith("$") && !node.filters?.length) {
          const [first, ...restArgs] = node.expr.args;
          let params = "";
          if (first?.kind === "map" && !restArgs.length)
            params = first.entries.map((e) =>
              `<xsl:with-param name="${e.key.kind === "string" ? e.key.value : exprStr(e.key, ctx)}" select="${exprStr(e.value, ctx)}"/>`)
              .join("");
          else if (node.expr.args.length) {
            ctx.losses.t1("xslt/call-template",
              "positional macro arguments bridged as argN with-param");
            params = node.expr.args.map((a, idx) =>
              `<xsl:with-param name="arg${idx}" select="${exprStr(a, ctx)}"/>`)
              .join("");
          }
          return params
            ? `<xsl:call-template name="${node.expr.callee.name}">${params}</xsl:call-template>`
            : `<xsl:call-template name="${node.expr.callee.name}"/>`;
        }
        const inner = outputInner(node, ctx);
        return node.escaped
          ? `<xsl:value-of select="${inner.replace(/"/g, "&quot;")}"/>`
          : `<xsl:value-of select="${inner.replace(/"/g, "&quot;")}" disable-output-escaping="yes"/>`;
      }
      case "if": {
        if (node.branches.length === 1 && !node.else)
          return `<xsl:if test="${exprStr(node.branches[0]!.cond, ctx)}">` +
            `${emit(node.branches[0]!.body)}</xsl:if>`;
        let out = "<xsl:choose>";
        for (const b of node.branches)
          out += `<xsl:when test="${exprStr(b.cond, ctx)}">${emit(b.body)}</xsl:when>`;
        if (node.else) out += `<xsl:otherwise>${emit(node.else)}</xsl:otherwise>`;
        return out + "</xsl:choose>";
      }
      case "for": {
        // item.field -> field, item -> ., item.@id -> @id
        const body = node.name
          ? mapNodeExprs(node.body, (e) => mapExpr(e, (x) => {
              if (x.kind === "member" && x.object.kind === "name" &&
                  x.object.name === node.name)
                return x.name.startsWith("@")
                  ? { kind: "name", name: x.name }
                  : { kind: "name", name: `./${x.name}` };
              if (x.kind === "name" && x.name === node.name)
                return { kind: "name", name: "this" };
              return null;
            }))
          : node.body;
        // sort filter on the iterable -> xsl:sort child
        let iterExpr = node.iter;
        let sortChild = "";
        if (iterExpr.kind === "call" &&
            iterExpr.callee.kind === "name" &&
            iterExpr.callee.name === "$filter:sort") {
          const [base, ...sargs] = iterExpr.args;
          let prop = "";
          let desc = false;
          for (const a of sargs) {
            if (a.kind === "string") prop = a.value;
            if (a.kind === "map")
              for (const e of a.entries) {
                if (e.key.kind === "string" && e.key.value === "attribute" &&
                    e.value.kind === "string") prop = e.value.value;
                if (e.key.kind === "string" && e.key.value === "reverse" &&
                    e.value.kind === "bool") desc = e.value.value;
              }
            if (a.kind === "bool" && a.value) desc = true;
          }
          if (prop) {
            sortChild = `<xsl:sort select="${prop}"${desc ? ` order="descending"` : ""}/>`;
            iterExpr = base!;
          }
        }
        let out = withScope(ctx, node, () =>
          `<xsl:for-each select="${exprStr(iterExpr, ctx)}">${sortChild}${emit(body)}</xsl:for-each>`);
        if (node.else) {
          ctx.losses.t1("xslt/for-else",
            "empty-collection branch bridged as not() check");
          out += `<xsl:if test="not(${exprStr(node.iter, ctx)})">${emit(node.else)}</xsl:if>`;
        }
        return out;
      }
      case "section":
        if (node.inverted)
          return emitNode({ kind: "if", branches: [{
            cond: { kind: "unary", op: "!", expr: node.path },
            body: node.body }] });
        return emitNode(sectionAsFor(node, ctx));
      case "while":
        return unsupported(ctx, "xslt/while",
          "while loop has no XSLT equivalent (use recursion)", "<!-- slop T2 while -->");
      case "set": {
        const isParam = node.name.startsWith("\u0001");
        const el = isParam ? "xsl:param" : "xsl:variable";
        const nm = isParam ? node.name.slice(1) : node.name;
        if (node.body)
          return `<${el} name="${nm}">${emit(node.body)}</${el}>`;
        return `<${el} name="${nm}" select="${exprStr(node.expr!, ctx)}"/>`;
      }
      case "include": {
        if (node.args && Object.keys(node.args).some((k) => k.startsWith("$")))
          ctx.losses.t1("xslt/include-context",
            "partial context/modifier arguments dropped");
        const params = node.args
          ? Object.entries(node.args).filter(([k]) => !k.startsWith("$"))
              .map(([k, v]) =>
              `<xsl:with-param name="${k}" select="${exprStr(v, ctx)}"/>`).join("")
          : "";
        return params
          ? `<xsl:call-template name="${node.path}">${params}</xsl:call-template>`
          : `<xsl:call-template name="${node.path}"/>`;
      }
      case "extends":
        return unsupported(ctx, "xslt/extends",
          "template inheritance has no XSLT equivalent", "");
      case "import":
        return unsupported(ctx, "xslt/import",
          "import is only valid at stylesheet top level", "");
      case "block": case "yield": case "macro":
        // handled at stylesheet level; nested occurrence is a refusal
        return unsupported(ctx, `xslt/${node.kind}`,
          `${node.kind} is only valid at stylesheet top level`, "");
      case "fragment": return emit(node.body);
      case "comment":
        return `<!-- ${node.text.replace(/--/g, "- -")} -->`;
      case "raw": return rawStr(node, ctx, `<!-- slop T2 raw ${node.lang} -->`);
    }
  };
  const topLevel: string[] = [];
  const body: TplNode[] = [];
  for (const node of nodes) {
    if (node.kind === "macro") {
      const params = node.params.map((p) =>
        `<xsl:param name="${p.name}"${p.default ? ` select="${exprStr(p.default, ctx)}"` : ""}/>`).join("");
      topLevel.push(`<xsl:template name="${node.name}">${params}${emit(node.body)}</xsl:template>`);
    } else if (node.kind === "block" && node.name.startsWith("match:")) {
      topLevel.push(`<xsl:template match="${node.name.slice(6)}">${emit(node.body)}</xsl:template>`);
    } else if (node.kind === "block") {
      ctx.losses.t1("xslt/block",
        "inheritance block bridged as named template");
      topLevel.push(`<xsl:template name="${node.name}">${emit(node.body)}</xsl:template>`);
    } else if (node.kind === "import") {
      if (node.names?.length)
        ctx.losses.t1("xslt/import",
          "from-import bridged as xsl:import of the whole stylesheet; names are unqualified in XSLT");
      topLevel.unshift(`<xsl:import href="${node.path}"/>`);
    } else if (node.kind === "raw" && node.lang === "xslt" &&
        node.source.trimStart().startsWith("<xsl:function")) {
      topLevel.push(node.source); // code-embed function: stylesheet level
    } else body.push(node);
  }
  const all = JSON.stringify(nodes);
  const v3 = all.includes("<xsl:try") || all.includes("err:");
  const v2 = v3 || all.includes("<xsl:function");
  const version = v3 ? "3.0" : v2 ? "2.0" : "1.0";
  const xmlns = (v2 ? ` xmlns:slop="urn:slop"` : "") +
    (v3 ? ` xmlns:err="http://www.w3.org/2005/xqt-errors"` : "");
  return `<xsl:stylesheet version="${version}" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"${xmlns}>` +
    `<xsl:template match="/">${emit(body)}</xsl:template>` +
    topLevel.join("") + "</xsl:stylesheet>";
}

// ------------------------------------------- Pug/Haml/Slim emit
function emitIndent(nodes: TplNode[], ctx: EmitCtx): string {
  const lang = ctx.cfg.id;
  const lines: string[] = [];
  const emit = (ns: TplNode[], depth: number) => {
    for (const node of ns) emitNode(node, depth);
  };
  const line = (depth: number, s: string) =>
    lines.push("  ".repeat(depth) + s);
  const textLines = (text: string, depth: number) => {
    if (text && !text.endsWith("\n") &&
        !ctx.losses.entries.some((e) => e.construct === `${lang}/text-newline`))
      ctx.losses.t1(`${lang}/text-newline`,
        "literal text lines gain trailing newlines in indentation markup");
    const parts = text.split("\n");
    parts.forEach((part, idx) => {
      if (idx === parts.length - 1 && part === "") return;
      if (part === "") {
        ctx.losses.t1(`${lang}/text`,
          "blank literal line cannot be represented in indentation markup");
        return;
      }
      if (lang === "haml") line(depth, `\\${part}`);
      else line(depth, `| ${part}`);
    });
  };
  const emitNode = (node: TplNode, depth: number) => {
    switch (node.kind) {
      case "text": textLines(node.text, depth); return;
      case "output": {
        if (lang === "pug" && node.expr.kind === "call" &&
            node.expr.callee.kind === "name" &&
            !node.expr.callee.name.startsWith("$") && !node.filters?.length) {
          line(depth, `+${node.expr.callee.name}(${node.expr.args
            .map((a) => exprStr(a, ctx)).join(", ")})`);
          return;
        }
        const inner = outputInner(node, ctx);
        const op = node.escaped ? "=" : lang === "slim" ? "==" : "!=";
        line(depth, `${op} ${inner}`);
        return;
      }
      case "if": {
        node.branches.forEach((b, idx) => {
          const cond = exprStr(b.cond, ctx);
          if (lang === "pug")
            line(depth, idx === 0 ? `if ${cond}` : `else if ${cond}`);
          else
            line(depth, idx === 0 ? `- if ${cond}` : `- elsif ${cond}`);
          emit(b.body, depth + 1);
        });
        if (node.else) {
          line(depth, lang === "pug" ? "else" : "- else");
          emit(node.else, depth + 1);
        }
        return;
      }
      case "for": {
        const iter = exprStr(node.iter, ctx);
        const idx = `__i${ctx.scopes.length}`;
        const useIdx = containsLoopMeta(node.body) && !node.keyName;
        if (lang === "pug")
          line(depth, `each ${node.name}${node.keyName ? `, ${node.keyName}` : useIdx ? `, ${idx}` : ""} in ${iter}`);
        else if (useIdx)
          line(depth, `- ${iter}.each_with_index do |${node.name}, ${idx}|`);
        else
          line(depth, `- ${iter}.each do |${node.keyName ? `${node.keyName}, ` : ""}${node.name}|`);
        withScope(ctx, node, () => emit(node.body, depth + 1));
        if (node.else) {
          if (lang === "pug") {
            line(depth, "else");
            emit(node.else, depth + 1);
          } else {
            ctx.losses.t1(`${lang}/for-else`,
              "empty-collection branch bridged as separate empty? check");
            line(depth, `- if ${iter}.empty?`);
            emit(node.else, depth + 1);
          }
        }
        return;
      }
      case "section":
        if (node.inverted)
          emitNode({ kind: "if", branches: [{
            cond: { kind: "unary", op: "!", expr: node.path },
            body: node.body }] }, depth);
        else emitNode(sectionAsFor(node, ctx), depth);
        return;
      case "while":
        line(depth, lang === "pug"
          ? `while ${exprStr(node.cond, ctx)}`
          : `- while ${exprStr(node.cond, ctx)}`);
        emit(node.body, depth + 1);
        return;
      case "set":
        if (node.body) {
          unsupported(ctx, `${lang}/capture`,
            `capture blocks have no ${ctx.cfg.name} equivalent`, "");
          line(depth, lang === "pug" ? "//- slop T2 capture" : "-# slop T2 capture");
          return;
        }
        line(depth, lang === "pug"
          ? `- ${node.assign ? "" : "var "}${node.name} = ${exprStr(node.expr!, ctx)}`
          : `- ${node.name} = ${exprStr(node.expr!, ctx)}`);
        return;
      case "include":
        if (lang === "pug") {
          if (node.args)
            ctx.losses.t1("pug/include-args",
              "include arguments bridged via caller variables");
          line(depth, `include ${node.path}`);
        } else {
          const locals = node.args
            ? `, locals: ${argsStr(node.args, ctx, "js-object")}` : "";
          line(depth, `- render partial: '${node.path}'${locals}`);
        }
        return;
      case "extends":
        if (lang === "pug") line(depth, `extends ${node.path}`);
        else {
          unsupported(ctx, `${lang}/extends`,
            `template inheritance has no ${ctx.cfg.name} equivalent (use layouts)`, "");
          line(depth, `-# slop T2 extends ${node.path}`);
        }
        return;
      case "block":
        if (lang === "pug") {
          const isSuper = (n: TplNode | undefined) =>
            n?.kind === "output" && n.expr.kind === "call" &&
            n.expr.callee.kind === "name" &&
            n.expr.callee.name === "$super";
          if (isSuper(node.body[0])) {
            line(depth, `block append ${node.name}`);
            emit(node.body.slice(1), depth + 1);
          } else if (isSuper(node.body[node.body.length - 1])) {
            line(depth, `block prepend ${node.name}`);
            emit(node.body.slice(0, -1), depth + 1);
          } else {
            line(depth, `block ${node.name}`);
            emit(node.body, depth + 1);
          }
        } else {
          line(depth, `- content_for :${node.name} do`);
          emit(node.body, depth + 1);
        }
        return;
      case "yield":
        if (lang === "pug" && !node.name) {
          line(depth, "block");
        } else if (lang === "pug") {
          unsupported(ctx, "pug/yield", "named yield has no Pug equivalent", "");
          line(depth, "//- slop T2 yield");
        } else line(depth, `= yield${node.name ? ` :${node.name}` : ""}`);
        return;
      case "import":
        if (lang === "pug") {
          ctx.losses.t1("pug/import",
            "macro import bridged as include; imported mixins are unqualified in Pug");
          line(depth, `include ${node.path}`);
        } else {
          unsupported(ctx, `${lang}/import`,
            `macro imports have no ${ctx.cfg.name} equivalent`, "");
          line(depth, "-# slop T2 import");
        }
        return;
      case "macro":
        if (lang === "pug") {
          line(depth, `mixin ${node.name}(${paramsStr(node.params, ctx)})`);
          emit(node.body, depth + 1);
        } else {
          unsupported(ctx, `${lang}/macro`,
            `macros have no ${ctx.cfg.name} equivalent (define a helper)`, "");
          line(depth, "-# slop T2 macro");
        }
        return;
      case "break": case "continue":
        line(depth, `- ${node.kind}`);
        return;
      case "fragment": emit(node.body, depth); return;
      case "comment":
        line(depth, lang === "pug" ? `//- ${node.text}`
          : lang === "haml" ? `-# ${node.text}` : `/ ${node.text}`);
        return;
      case "raw": {
        const s = rawStr(node, ctx, lang === "pug"
          ? "//- slop T2 raw" : "-# slop T2 raw");
        for (const l of s.split("\n")) line(depth, l);
        return;
      }
    }
  };
  emit(nodes, 0);
  return lines.join("\n") + "\n";
}

// ------------------------------------------- Astro emit
function emitAstro(nodes: TplNode[], ctx: EmitCtx): string {
  const emit = (ns: TplNode[]): string => ns.map(emitNode).join("");
  const emitNode = (node: TplNode): string => {
    switch (node.kind) {
      case "text":
        return node.text.replace(/\{/g, "{'{'}");
      case "output": {
        if (!node.escaped)
          return unsupported(ctx, "astro/raw-output",
            "raw output needs set:html on an element; not modelled", "");
        return `{${outputInner(node, ctx)}}`;
      }
      case "if": {
        ctx.losses.t1("astro/if",
          "conditional bridged as JSX-style ternary expression");
        const [first, ...rest] = node.branches;
        const elsePart = rest.length
          ? emitNode({ kind: "if", branches: rest, else: node.else })
          : node.else ? `<>${emit(node.else)}</>` : "null";
        return `{${exprStr(first!.cond, ctx)} ? (<>${emit(first!.body)}</>) : (${elsePart})}`;
      }
      case "for": {
        ctx.losses.t1("astro/for",
          "loop bridged as map expression");
        const body = withScope(ctx, node, () => emit(node.body));
        let out = `{${exprStr(node.iter, ctx)}.map((${node.name}` +
          `${node.keyName ? `, ${node.keyName}`
            : containsLoopMeta(node.body) ? `, __i${ctx.scopes.length}` : ""}) => (<>${body}</>))}`;
        if (node.else) {
          ctx.losses.t1("astro/for-else",
            "empty-collection branch bridged as length check");
          out += `{${exprStr(node.iter, ctx)}.length === 0 && (<>${emit(node.else)}</>)}`;
        }
        return out;
      }
      case "section":
        if (node.inverted)
          return emitNode({ kind: "if", branches: [{
            cond: { kind: "unary", op: "!", expr: node.path },
            body: node.body }] });
        return emitNode(sectionAsFor(node, ctx));
      case "while":
        return unsupported(ctx, "astro/while",
          "while loop has no Astro equivalent", "{/* slop T2 while */}");
      case "set":
        return unsupported(ctx, "astro/set",
          "assignment outside frontmatter has no Astro equivalent", "");
      case "include":
        return unsupported(ctx, "astro/include",
          "include needs a component import in frontmatter; not modelled", "");
      case "extends":
        return unsupported(ctx, "astro/extends",
          "layout inheritance needs a layout component import; not modelled", "");
      case "block":
        ctx.losses.t1("astro/block",
          "inheritance block bridged as named slot content");
        return `<Fragment slot="${node.name}">${emit(node.body)}</Fragment>`;
      case "yield":
        return node.name ? `<slot name="${node.name}" />` : "<slot />";
      case "macro":
        return unsupported(ctx, "astro/macro",
          "macros have no Astro equivalent (use a component)", "");
      case "fragment": return emit(node.body);
      case "comment":
        return `{/* ${node.text.replace(/\*\/\}/g, "* /}")} */}`;
      case "raw": return rawStr(node, ctx, `{/* slop T2 raw ${node.lang} */}`);
    }
  };
  // top-level set nodes + code-embed raw chunks become frontmatter
  // (hoisted in relative order; T1 if not leading)
  const frontLines: string[] = [];
  const rest: TplNode[] = [];
  let verbatimFront: string | null = null;
  nodes.forEach((node) => {
    if (node.kind === "set" && node.expr) {
      if (rest.length)
        ctx.losses.t1("astro/set",
          "assignment hoisted to frontmatter (runs before rendering)");
      frontLines.push(`${node.assign ? "" : "const "}${node.name} = ${exprStr(node.expr, ctx)};`);
    } else if (node.kind === "raw" && node.lang === "astro") {
      if (rest.length)
        ctx.losses.t1("astro/code-hoist",
          "code embed hoisted to frontmatter (runs before rendering)");
      const m = /^---\n([\s\S]*?)\n---\n?$/.exec(node.source);
      if (m && !frontLines.length && verbatimFront === null) {
        verbatimFront = node.source; // lifted frontmatter: keep verbatim
        frontLines.push(m[1]!);
      } else frontLines.push(m ? m[1]! : node.source);
    } else rest.push(node);
  });
  if (verbatimFront !== null && frontLines.length === 1)
    return verbatimFront + emit(rest);
  const front = frontLines.length
    ? `---\n${frontLines.join("\n")}\n---\n` : "";
  return front + emit(rest);
}

// ------------------------------------------- Svelte emit
function emitSvelte(nodes: TplNode[], ctx: EmitCtx): string {
  const emit = (ns: TplNode[]): string => ns.map(emitNode).join("");
  const emitNode = (node: TplNode): string => {
    switch (node.kind) {
      case "text": return node.text.replace(/\{/g, "{'{'}");
      case "output":
        if (!node.escaped && node.expr.kind === "call" &&
            node.expr.callee.kind === "name" &&
            !node.expr.callee.name.startsWith("$") && !node.filters?.length)
          return `{@render ${node.expr.callee.name}(${node.expr.args
            .map((a) => exprStr(a, ctx)).join(", ")})}`;
        return node.escaped
          ? `{${outputInner(node, ctx)}}`
          : `{@html ${outputInner(node, ctx)}}`;
      case "if": {
        let out = "";
        node.branches.forEach((b, idx) => {
          out += idx === 0
            ? `{#if ${exprStr(b.cond, ctx)}}`
            : `{:else if ${exprStr(b.cond, ctx)}}`;
          out += emit(b.body);
        });
        if (node.else) out += `{:else}${emit(node.else)}`;
        return out + "{/if}";
      }
      case "for": {
        if (node.keyName)
          ctx.losses.t1("svelte/for-key",
            "key/value iteration bridged via Object.entries");
        const iter = node.keyName
          ? `Object.entries(${exprStr(node.iter, ctx)})`
          : exprStr(node.iter, ctx);
        const decl = node.keyName
          ? `[${node.keyName}, ${node.name}]`
          : containsLoopMeta(node.body)
            ? `${node.name}, __i${ctx.scopes.length}` : node.name;
        const body = withScope(ctx, node, () => emit(node.body));
        return `{#each ${iter} as ${decl}}${body}` +
          (node.else ? `{:else}${emit(node.else)}` : "") + "{/each}";
      }
      case "section":
        if (node.inverted)
          return emitNode({ kind: "if", branches: [{
            cond: { kind: "unary", op: "!", expr: node.path },
            body: node.body }] });
        return emitNode(sectionAsFor(node, ctx));
      case "while":
        return unsupported(ctx, "svelte/while",
          "while loop has no Svelte equivalent", "<!-- slop T2 while -->");
      case "set":
        if (node.body)
          return unsupported(ctx, "svelte/capture",
            "capture blocks have no Svelte equivalent", "");
        if (node.assign)
          return unsupported(ctx, "svelte/assign",
            "reassignment in template body has no Svelte equivalent (use <script>)", "");
        return `{@const ${node.name} = ${exprStr(node.expr!, ctx)}}`;
      case "include":
        return unsupported(ctx, "svelte/include",
          "include needs a component import; not modelled", "");
      case "extends":
        return unsupported(ctx, "svelte/extends",
          "template inheritance has no Svelte equivalent", "");
      case "block":
        ctx.losses.t1("svelte/block",
          "inheritance block bridged as named slot content");
        return `<div slot="${node.name}">${emit(node.body)}</div>`;
      case "yield":
        return node.name ? `<slot name="${node.name}" />` : "<slot />";
      case "macro":
        ctx.losses.t1("svelte/macro",
          "macro bridged as snippet");
        return `{#snippet ${node.name}(${paramsStr(node.params, ctx)})}` +
          `${emit(node.body)}{/snippet}`;
      case "fragment": return emit(node.body);
      case "comment":
        return `<!-- ${node.text.replace(/-->/g, "-- >")} -->`;
      case "raw": return rawStr(node, ctx, `<!-- slop T2 raw ${node.lang} -->`);
    }
  };
  // code-embed chunks + lifted script must be ONE <script> block
  const scriptInner: string[] = [];
  let scriptAt = -1;
  const merged = nodes.filter((node, idx) => {
    const m = node.kind === "raw" && node.lang === "svelte"
      ? /^<script[^>]*>([\s\S]*)<\/script>$/.exec(node.source.trim()) : null;
    if (!m) return true;
    if (scriptAt < 0) scriptAt = idx;
    scriptInner.push(m[1]!.trim());
    return false;
  });
  if (scriptInner.length === 1) return emit(nodes); // verbatim round-trip
  if (scriptInner.length)
    merged.splice(Math.min(scriptAt, merged.length), 0,
      { kind: "raw", lang: "svelte",
        source: `<script>\n${scriptInner.join("\n")}\n</script>` });
  return emit(merged);
}

// ------------------------------------------- Vue emit
function emitVue(nodes: TplNode[], ctx: EmitCtx): string {
  const emit = (ns: TplNode[]): string => ns.map(emitNode).join("");
  const emitNode = (node: TplNode): string => {
    switch (node.kind) {
      case "text":
        return node.text.replace(/\{\{/g, "{{ '{{' }}");
      case "output": {
        const inner = outputInner(node, ctx);
        if (!node.escaped) {
          ctx.losses.t1("vue/raw-output",
            "raw output bridged as v-html on a span (adds an element)");
          return `<span v-html="${inner.replace(/"/g, "&quot;")}"></span>`;
        }
        return `{{ ${inner} }}`;
      }
      case "if": {
        let out = "";
        node.branches.forEach((b, idx) => {
          out += idx === 0
            ? `<template v-if="${exprStr(b.cond, ctx)}">`
            : `<template v-else-if="${exprStr(b.cond, ctx)}">`;
          out += emit(b.body) + "</template>";
        });
        if (node.else)
          out += `<template v-else>${emit(node.else)}</template>`;
        return out;
      }
      case "for": {
        const decl = node.keyName
          ? `(${node.name}, ${node.keyName})`
          : containsLoopMeta(node.body)
            ? `(${node.name}, __i${ctx.scopes.length})` : node.name;
        const body = withScope(ctx, node, () => emit(node.body));
        let out = `<template v-for="${decl} in ${exprStr(node.iter, ctx)}">` +
          `${body}</template>`;
        if (node.else) {
          ctx.losses.t1("vue/for-else",
            "empty-collection branch bridged as length check");
          out += `<template v-if="!${exprStr(node.iter, ctx)}.length">` +
            `${emit(node.else)}</template>`;
        }
        return out;
      }
      case "section":
        if (node.inverted)
          return emitNode({ kind: "if", branches: [{
            cond: { kind: "unary", op: "!", expr: node.path },
            body: node.body }] });
        return emitNode(sectionAsFor(node, ctx));
      case "while":
        return unsupported(ctx, "vue/while",
          "while loop has no Vue template equivalent", "<!-- slop T2 while -->");
      case "set":
        return unsupported(ctx, "vue/set",
          "assignment belongs in <script setup>; only leading sets bridge", "");
      case "include":
        return unsupported(ctx, "vue/include",
          "include needs a component import; not modelled", "");
      case "extends":
        return unsupported(ctx, "vue/extends",
          "template inheritance has no Vue SFC equivalent", "");
      case "block":
        ctx.losses.t1("vue/block",
          "inheritance block bridged as named slot content");
        return `<template #${node.name}>${emit(node.body)}</template>`;
      case "yield":
        return node.name ? `<slot name="${node.name}" />` : "<slot />";
      case "macro":
        return unsupported(ctx, "vue/macro",
          "macros have no Vue SFC equivalent (use a component)", "");
      case "fragment": return emit(node.body);
      case "comment":
        return `<!-- ${node.text.replace(/-->/g, "-- >")} -->`;
      case "raw": return rawStr(node, ctx, `<!-- slop T2 raw ${node.lang} -->`);
    }
  };
  // raw script/style blocks and leading sets live outside <template>;
  // code-embed chunks + sets merge into ONE <script setup> in order
  const outside: string[] = [];
  const inside: TplNode[] = [];
  let leading = true;
  const scriptLines: string[] = [];
  let verbatimScript: string | null = null;
  let setCount = 0;
  for (const node of nodes) {
    if (node.kind === "raw" && node.lang === "vue") {
      const m = /^<script setup[^>]*>([\s\S]*)<\/script>$/
        .exec(node.source.trim());
      if (m) {
        if (verbatimScript === null && !scriptLines.length)
          verbatimScript = node.source;
        scriptLines.push(m[1]!.trim());
      } else outside.push(node.source);
      continue;
    }
    if (node.kind === "set" && node.expr) {
      if (!leading)
        ctx.losses.t1("vue/set",
          "assignment hoisted to <script setup> (runs before rendering)");
      setCount++;
      scriptLines.push(`${node.assign ? "" : "const "}${node.name} = ${exprStr(node.expr, ctx)};`);
      continue;
    }
    if (node.kind !== "comment") leading = false;
    inside.push(node);
  }
  if (verbatimScript !== null && scriptLines.length === 1 && !setCount)
    outside.unshift(verbatimScript);
  else if (scriptLines.length)
    outside.unshift(`<script setup>\n${scriptLines.join("\n")}\n</script>`);
  return `<template>${emit(inside)}</template>` +
    (outside.length ? "\n" + outside.join("\n") : "") + "\n";
}

// ------------------------------------------------------------- registration
const LIFTERS: Record<LangId, (src: string, cfg: Cfg, losses: Losses) => TplNode[]> = {
  jinja: liftBraceTag, twig: liftBraceTag, nunjucks: liftBraceTag,
  liquid: liftBraceTag, mustache: liftMustacheLike,
  handlebars: liftMustacheLike, ejs: liftAngle, erb: liftAngle,
  blade: liftBlade, smarty: liftSmarty, velocity: liftVelocity,
  freemarker: liftFreemarker, razor: liftRazor, thymeleaf: liftThymeleaf,
  xslt: liftXslt, pug: liftIndent, haml: liftIndent, slim: liftIndent,
  astro: liftAstro, svelte: liftSvelte, vue: liftVue,
};

const IMPORT_CAPABLE = new Set<LangId>(
  ["jinja", "twig", "nunjucks", "liquid", "freemarker", "xslt", "pug"]);
const BREAK_CAPABLE = new Set<LangId>(
  ["jinja", "twig", "nunjucks", "liquid", "ejs", "erb", "blade", "smarty",
   "velocity", "freemarker", "razor", "pug", "haml", "slim"]);
const EMITTERS: Record<LangId, (nodes: TplNode[], ctx: EmitCtx) => string> = {
  jinja: emitBraceTag, twig: emitBraceTag, nunjucks: emitBraceTag,
  liquid: emitBraceTag, mustache: emitMustacheLike,
  handlebars: emitMustacheLike, ejs: emitAngle, erb: emitAngle,
  blade: emitBlade, smarty: emitSmarty, velocity: emitVelocity,
  freemarker: emitFreemarker, razor: emitRazor, thymeleaf: emitThymeleaf,
  xslt: emitXslt, pug: emitIndent, haml: emitIndent, slim: emitIndent,
  astro: emitAstro, svelte: emitSvelte, vue: emitVue,
};

// ------------------------------------------------------- code-embed lowering
// Code decls -> template nodes, per engine (see header). Invariant: every
// decl either embeds with a T1 naming the bridge, or refuses T2 naming
// the construct and comment-preserves what was dropped. Never silent,
// never a rendering that computes a different value than the source
// (macro render-return used as a number is the canonical trap: T2).
type Host = "js" | "ruby" | "php" | "csharp";
type FnKind = "value" | "render" | "none";
const FN_KIND: Record<LangId, FnKind> = {
  jinja: "render", twig: "render", nunjucks: "render", liquid: "none",
  mustache: "none", handlebars: "none", ejs: "value", erb: "value",
  blade: "value", smarty: "render", velocity: "render",
  freemarker: "value", razor: "value", thymeleaf: "render",
  xslt: "value", pug: "value", haml: "value", slim: "value",
  astro: "value", svelte: "value", vue: "value",
};
const HOST: Partial<Record<LangId, Host>> = {
  ejs: "js", erb: "ruby", blade: "php", razor: "csharp", pug: "js",
  haml: "ruby", slim: "ruby", astro: "js", svelte: "js", vue: "js",
};
const SCRIPT_ENGINES = new Set<LangId>(["astro", "svelte", "vue"]);

type CodeCtx = {
  cfg: Cfg; losses: Losses; ctx: EmitCtx;
  fns: Map<string, { params: Param[]; kind: FnKind; async?: boolean }>;
  classes: Set<string>; structs: Set<string>;
  enums: Map<string, string[]>;
  /** jinja: var assigned inside a loop -> namespace holder name */
  nsVars: Map<string, string>;
  /** simple name renames (jinja/twig variadic param -> varargs) */
  renames: Map<string, string>;
  shadow: Set<string>;
  inFn: boolean; loopDepth: number; loopKind?: "for" | "while";
  rubyClass?: boolean; inStatic?: boolean;
  returnMode: "render" | "main" | "freemarker" | "xslt" | "host";
  seen: Set<string>; budget: { n: number }; state: { discard: boolean };
};
const subCtx = (cc: CodeCtx, over: Partial<CodeCtx>): CodeCtx =>
  ({ ...cc, ...over });
function codeCtxFor(ctx: EmitCtx): CodeCtx {
  return ctx.code ?? {
    cfg: ctx.cfg, losses: ctx.losses, ctx, fns: new Map(),
    classes: new Set(), structs: new Set(), enums: new Map(), nsVars: new Map(),
    renames: new Map(), shadow: new Set(), inFn: true, loopDepth: 0,
    returnMode: "host", seen: new Set(), budget: { n: 4000 },
    state: { discard: false },
  };
}
function ccLoss(cc: CodeCtx, tier: "T1" | "T2", construct: string,
                message: string) {
  const key = `${tier}:${construct}:${message}`;
  if (cc.seen.has(key)) return;
  cc.seen.add(key);
  if (tier === "T1") cc.losses.t1(construct, message);
  else cc.losses.t2(construct, message);
}
const ccT1 = (cc: CodeCtx, c: string, m: string) => ccLoss(cc, "T1", c, m);
const ccT2 = (cc: CodeCtx, c: string, m: string) => ccLoss(cc, "T2", c, m);
const langOf = (cc: CodeCtx) => cc.cfg.id;

/** Compact source-ish rendering for comment preservation (never parsed). */
function describeExpr(e: Expr): string {
  switch (e.kind) {
    case "int": case "float": case "bool": return String(e.value);
    case "string": return JSON.stringify(e.value);
    case "null": return "null";
    case "name": return e.name;
    case "interp": return "`" + e.parts.map((p) =>
      typeof p === "string" ? p : "${" + describeExpr(p) + "}").join("") + "`";
    case "array": return `[${e.items.map(describeExpr).join(", ")}]`;
    case "map": return `{${e.entries.map((en) =>
      `${describeExpr(en.key)}: ${describeExpr(en.value)}`).join(", ")}}`;
    case "binary": return `${describeExpr(e.left)} ${e.op} ${describeExpr(e.right)}`;
    case "unary": return `${e.op}${describeExpr(e.expr)}`;
    case "ternary": return `${describeExpr(e.cond)} ? ${describeExpr(e.then)} : ${describeExpr(e.else)}`;
    case "call": return `${describeExpr(e.callee)}(${e.args.map(describeExpr).join(", ")})`;
    case "member": return `${describeExpr(e.object)}.${e.name}`;
    case "index": return `${describeExpr(e.object)}[${describeExpr(e.index)}]`;
    case "lambda": return `(${e.params.map((p) => p.name).join(", ")}) => ...`;
    case "await": return `await ${describeExpr(e.expr)}`;
    case "new": return `new ${describeExpr(e.callee)}(${e.args.map(describeExpr).join(", ")})`;
    case "native": return e.source;
  }
}
function describeStmts(stmts: Stmt[], indent = ""): string {
  const lines: string[] = [];
  for (const st of stmts) {
    switch (st.kind) {
      case "let": lines.push(`${indent}${st.mutable ? "let" : "const"} ${st.name}` +
        (st.init ? ` = ${describeExpr(st.init)}` : "")); break;
      case "assign": lines.push(`${indent}${describeExpr(st.target)} ${st.op} ${describeExpr(st.value)}`); break;
      case "return": lines.push(`${indent}return${st.value ? " " + describeExpr(st.value) : ""}`); break;
      case "expr": lines.push(`${indent}${describeExpr(st.expr)}`); break;
      case "if":
        lines.push(`${indent}if (${describeExpr(st.cond)}) {`);
        lines.push(describeStmts(st.then, indent + "  "));
        if (st.else) { lines.push(`${indent}} else {`);
          lines.push(describeStmts(st.else, indent + "  ")); }
        lines.push(`${indent}}`); break;
      case "while":
        lines.push(`${indent}while (${describeExpr(st.cond)}) {`);
        lines.push(describeStmts(st.body, indent + "  "));
        lines.push(`${indent}}`); break;
      case "forRange":
        lines.push(`${indent}for ${st.name} in ${describeExpr(st.from)}..${describeExpr(st.to)} {`);
        lines.push(describeStmts(st.body, indent + "  "));
        lines.push(`${indent}}`); break;
      case "forEach":
        lines.push(`${indent}for ${st.keyName ? st.keyName + ", " : ""}${st.name} in ${describeExpr(st.iter)} {`);
        lines.push(describeStmts(st.body, indent + "  "));
        lines.push(`${indent}}`); break;
      case "forC": lines.push(`${indent}for (...) {`);
        lines.push(describeStmts(st.body, indent + "  "));
        lines.push(`${indent}}`); break;
      case "try":
        lines.push(`${indent}try {`);
        lines.push(describeStmts(st.body, indent + "  "));
        if (st.catchBody) { lines.push(`${indent}} catch (${st.catchName ?? ""}) {`);
          lines.push(describeStmts(st.catchBody, indent + "  ")); }
        if (st.finallyBody) { lines.push(`${indent}} finally {`);
          lines.push(describeStmts(st.finallyBody, indent + "  ")); }
        lines.push(`${indent}}`); break;
      case "throw": lines.push(`${indent}throw ${st.value ? describeExpr(st.value) : ""}`); break;
      case "break": lines.push(`${indent}break`); break;
      case "continue": lines.push(`${indent}continue`); break;
      case "comment": lines.push(`${indent}// ${st.text}`); break;
      case "native": lines.push(`${indent}${st.source}`); break;
    }
  }
  return lines.filter(Boolean).join("\n").slice(0, 1200);
}
const commentNode = (text: string): TplNode => ({ kind: "comment", text });
const rawNode = (lang: string, source: string): TplNode =>
  ({ kind: "raw", lang, source });

const isPrintCall = (e: Expr): e is Extract<Expr, { kind: "call" }> =>
  e.kind === "call" && e.callee.kind === "name" && e.callee.name === "print";
function stmtsHavePrint(stmts: Stmt[]): boolean {
  return JSON.stringify(stmts).includes('"name":"print"');
}
function collectShadow(stmts: Stmt[], into: Set<string>) {
  for (const st of stmts) {
    if (st.kind === "let") into.add(st.name);
    if (st.kind === "forEach" || st.kind === "forRange") into.add(st.name);
    if (st.kind === "forEach" && st.keyName) into.add(st.keyName);
    const bodies: Stmt[][] = st.kind === "if" ? [st.then, st.else ?? []]
      : st.kind === "while" || st.kind === "forRange" ||
        st.kind === "forEach" || st.kind === "forC" ? [st.body]
      : st.kind === "try" ? [st.body, st.catchBody ?? [], st.finallyBody ?? []]
      : [];
    bodies.forEach((b) => collectShadow(b, into));
    if (st.kind === "forC" && st.init) collectShadow([st.init], into);
  }
}

/** Prepare a code expression for the target dialect: canonical-marker
 *  desugars, builtin renames, and named T2s for shapes the engine cannot
 *  compute (render-macro result as a value, liquid arithmetic/calls,
 *  logic-less arithmetic, map/array literals with no literal form...).
 *  renderOk = position where rendered text is the value (output root,
 *  string concatenation, interpolation part). */
function prepExpr(e0: Expr, cc: CodeCtx, renderOk = false): Expr {
  const lang = langOf(cc), d = cc.cfg.dialect;
  const prep = (e: Expr, ok = false) => prepExpr(e, cc, ok);
  const name = (n: string): Expr => ({ kind: "name", name: n });
  const call = (fn: string, args: Expr[]): Expr =>
    ({ kind: "call", callee: name(fn), args });
  const filter = (fname: string, input: Expr, args: Expr[] = []): Expr =>
    call(`$filter:${fname}`, [input, ...args]);
  const native = (source: string): Expr =>
    ({ kind: "native", source, lang: d });
  const e = e0;
  switch (e.kind) {
    case "name": {
      if (cc.nsVars.has(e.name))
        return { kind: "member", object: name(cc.nsVars.get(e.name)!),
          name: "value" };
      if (cc.renames.has(e.name)) return name(cc.renames.get(e.name)!);
      if (e.name === "this" && cc.inStatic &&
          (d === "php" || d === "csharp" || d === "smarty"))
        ccT2(cc, `${lang}/static-this`,
          `"this" in a static method has no ${cc.cfg.name} equivalent`);
      return e;
    }
    case "member": {
      if (e.object.kind === "name" && cc.enums.has(e.object.name) &&
          cc.enums.get(e.object.name)!.includes(e.name))
        return name(`${e.object.name}_${e.name}`);
      if (e.object.kind === "name" && e.object.name === "this" &&
          d === "ruby" && cc.rubyClass && !cc.inStatic)
        return name(`@${e.name}`);
      return { ...e, object: prep(e.object) };
    }
    case "index": {
      const object = prep(e.object);
      if (lang === "xslt") {
        if (e.index.kind === "string") {
          ccT2(cc, "xslt/index",
            `string-key index [${JSON.stringify(e.index.value)}] has no XSLT equivalent (no map lookup in the subset)`);
          return { ...e, object, index: prep(e.index) };
        }
        // XPath predicates are 1-based; code indexes are 0-based
        ccT1(cc, "xslt/index-base",
          "0-based code index bridged as 1-based XPath predicate (+1)");
        const idx = prep(e.index);
        return { ...e, object, index: idx.kind === "int"
          ? { kind: "int", value: idx.value + 1 }
          : { kind: "binary", op: "+", left: idx,
              right: { kind: "int", value: 1 } } };
      }
      return { ...e, object, index: prep(e.index) };
    }
    case "array": {
      const items = e.items.map((i) =>
        i.kind === "call" && i.callee.kind === "name" &&
        i.callee.name === "__spread" && i.args[0]
          ? { kind: "unary", op: "...", expr: prep(i.args[0]) } as Expr
          : prep(i));
      if (lang === "liquid" || lang === "thymeleaf")
        ccT2(cc, `${lang}/array-literal`,
          `array literal has no ${cc.cfg.name} literal form in the subset`);
      if (d === "csharp")
        return native(`new dynamic[] { ${items.map((i) =>
          exprStr(i, cc.ctx)).join(", ")} }`);
      return { ...e, items };
    }
    case "map": {
      const entries = e.entries.map((en) => {
        if (en.key.kind === "call" && en.key.callee.kind === "name" &&
            en.key.callee.name === "__spread") {
          ccT2(cc, `${lang}/spread`,
            `map spread has no ${cc.cfg.name} equivalent in the subset`);
          return { key: { kind: "string", value: "__spread" } as Expr,
            value: prep(en.value) };
        }
        return { key: prep(en.key), value: prep(en.value) };
      });
      if (lang === "liquid" || lang === "xslt")
        ccT2(cc, `${lang}/map-literal`,
          `map/dict literal has no ${cc.cfg.name} literal form in the subset`);
      if (d === "csharp")
        return native(`new Dictionary<string, dynamic> { ${entries.map((en) =>
          `[${exprStr(en.key, cc.ctx)}] = ${exprStr(en.value, cc.ctx)}`)
          .join(", ")} }`);
      return { ...e, entries };
    }
    case "interp": {
      const parts = e.parts.map((p) =>
        typeof p === "string" ? p : prep(p, true));
      for (const p of e.parts)
        if (typeof p !== "string" && p.kind === "call" &&
            p.callee.kind === "name" &&
            cc.fns.get(p.callee.name)?.kind === "render" &&
            ["velocity", "smarty", "thymeleaf"].includes(lang))
          ccT2(cc, `${lang}/fn-value`,
            `macro/fragment result interpolated into a string has no ` +
            `${cc.cfg.name} equivalent (invocation is a statement, not an expression)`);
      if (lang === "liquid") {
        let acc: Expr = { kind: "string", value: "" };
        parts.forEach((p, i) => {
          const part: Expr = typeof p === "string"
            ? { kind: "string", value: p } : p;
          if (i === 0 && typeof p === "string") acc = part;
          else acc = filter("append", acc, [part]);
        });
        return acc;
      }
      return { ...e, parts };
    }
    case "binary": {
      if (e.left.kind === "int" && e.right.kind === "int" &&
          ["+", "-", "*"].includes(e.op))
        return { kind: "int", value: e.op === "+" ? e.left.value + e.right.value
          : e.op === "-" ? e.left.value - e.right.value
          : e.left.value * e.right.value };
      if (lang === "liquid" && e.op === ".." &&
          ![e.left, e.right].every((x) =>
            x.kind === "int" || x.kind === "name" ||
            (x.kind === "binary" && x.left.kind === "int" &&
             x.right.kind === "int")))
        ccT2(cc, "liquid/range-endpoint",
          "Liquid range endpoints must be literals or variables; computed endpoint has no equivalent");
      const strSide = e.left.kind === "string" || e.right.kind === "string" ||
        e.left.kind === "interp" || e.right.kind === "interp";
      // php/twig/smarty: + is numeric; string concat is . / ~
      const op = e.op === "+" && strSide &&
          (d === "php" || d === "smarty" || lang === "twig") ? "~" : e.op;
      if (lang === "liquid" && ["+", "-", "*", "/", "%"].includes(op)) {
        const fname = { "+": "plus", "-": "minus", "*": "times",
          "/": "divided_by", "%": "modulo" }[op]!;
        return filter(fname, prep(e.left), [prep(e.right)]);
      }
      if ((lang === "mustache" || lang === "handlebars") &&
          ["+", "-", "*", "/", "%", "**", "//", "~"].includes(op))
        ccT2(cc, `${lang}/arithmetic`,
          `operator ${op} cannot emit as ${cc.cfg.name} (logic-less/helper-only expressions)`);
      const ok = renderOk && (op === "~" || (op === "+" && strSide));
      const left = prep(e.left, ok), right = prep(e.right, ok);
      if (left.kind === "int" && right.kind === "int" &&
          ["+", "-", "*"].includes(op))
        return { kind: "int", value: op === "+" ? left.value + right.value
          : op === "-" ? left.value - right.value
          : left.value * right.value };
      if ((op === "+" || op === "-") && right.kind === "int") {
        if (right.value === 0) return left;
        if (left.kind === "binary" && (left.op === "+" || left.op === "-") &&
            left.right.kind === "int") {
          const total = (left.op === "+" ? left.right.value
            : -left.right.value) + (op === "+" ? right.value : -right.value);
          return total === 0 ? left.left
            : { kind: "binary", op: total > 0 ? "+" : "-",
                left: left.left,
                right: { kind: "int", value: Math.abs(total) } };
        }
      }
      return { ...e, op, left, right };
    }
    case "unary":
      return { ...e, expr: prep(e.expr) };
    case "ternary":
      return { ...e, cond: prep(e.cond),
        then: prep(e.then, renderOk), else: prep(e.else, renderOk) };
    case "await":
      return { ...e, expr: prep(e.expr) };
    case "lambda": {
      const shadow = new Set(cc.shadow);
      e.params.forEach((p) => shadow.add(p.name));
      const inner = subCtx(cc, { shadow, nsVars: new Map(),
        renames: new Map() });
      const body = Array.isArray(e.body)
        ? e.body.map((st) => prepStmtExprs(st, inner))
        : prepExpr(e.body, inner);
      return { ...e, body,
        params: e.params.map((p) => ({ ...p,
          default: p.default ? prep(p.default) : undefined })) };
    }
    case "new":
      return { ...e, callee: prep(e.callee),
        args: e.args.map((a) => prep(a)) };
    case "call": {
      const calleeName = e.callee.kind === "name" ? e.callee.name : null;
      const args = e.args.map((a) =>
        a.kind === "call" && a.callee.kind === "name" &&
        a.callee.name === "__spread" && a.args[0]
          ? { kind: "unary", op: "...", expr: prep(a.args[0]) } as Expr
          : prep(a));
      if (calleeName === "print") {
        ccT2(cc, `${lang}/print`,
          `print() used as a value has no ${cc.cfg.name} equivalent`);
        return call("print", args);
      }
      if (calleeName === "slice" && args.length >= 2) {
        if (args[3] && args[3].kind !== "null")
          ccT2(cc, `${lang}/slice-step`,
            `slice step has no ${cc.cfg.name} equivalent in the subset`);
        return { kind: "index", object: args[0]!,
          index: { kind: "binary", op: ":",
            left: args[1] ?? { kind: "null" },
            right: args[2] ?? { kind: "null" } } };
      }
      if (calleeName?.startsWith("__")) {
        ccT2(cc, `${lang}/${calleeName.slice(2)}`,
          `canonical marker ${calleeName}() has no ${cc.cfg.name} equivalent in this position`);
        return { kind: "null" };
      }
      if (calleeName && (cc.classes.has(calleeName) ||
          cc.structs.has(calleeName)) && !cc.shadow.has(calleeName))
        // python-style construction Counter(10) is `new Counter(10)` in
        // host dialects; exprStr T2s `new` where it has no equivalent
        return { kind: "new", callee: name(calleeName), args };
      if (calleeName && cc.fns.has(calleeName)) {
        const fn = cc.fns.get(calleeName)!;
        if (fn.kind === "render" && !renderOk)
          ccT2(cc, `${lang}/fn-value`,
            `${calleeName}() is a ${cc.cfg.name} macro/fragment: it renders text, ` +
            `so using its result as a value (arithmetic/assignment/condition) ` +
            `would compute a different value`);
        if (fn.kind === "none")
          ccT2(cc, `${lang}/fn`,
            `${calleeName}() cannot be defined in ${cc.cfg.name} (no macro/function/host code)`);
        // XSLT functions must be namespace-qualified
        const callee = lang === "xslt" ? name(`slop:${calleeName}`)
          : name(calleeName);
        return { ...e, callee, args };
      }
      if (calleeName && !cc.shadow.has(calleeName) && args.length === 1) {
        const x = args[0]!;
        const memberCall = (obj: Expr, m: string): Expr =>
          ({ kind: "call", callee: { kind: "member", object: obj, name: m },
            args: [] });
        switch (calleeName) {
          case "len":
            if (["jinja", "twig", "nunjucks", "liquid", "smarty",
                 "freemarker"].includes(lang)) return filter("length", x);
            if (d === "js" || d === "ruby")
              return { kind: "member", object: x, name: "length" };
            if (d === "php") return call("count", [x]);
            if (lang === "velocity") return memberCall(x, "size");
            if (lang === "thymeleaf")
              return native(`#lists.size(${exprStr(x, cc.ctx)})`);
            if (lang === "xslt") return call("count", [x]);
            if (d === "csharp") {
              ccT2(cc, "razor/len",
                "len() is ambiguous in Razor (Length vs Count); no bridge");
              return call("len", args);
            }
            return call("len", args); // mustache/handlebars: shape check T2s
          case "str":
            if (lang === "liquid") return filter("append", x,
              [{ kind: "string", value: "" }]);
            if (lang === "smarty") return filter("cat", x,
              [{ kind: "string", value: "" }]);
            if (lang === "freemarker") return filter("string", x);
            if (d === "js") return call("String", [x]);
            if (d === "ruby") return memberCall(x, "to_s");
            if (d === "php") return call("strval", [x]);
            if (d === "csharp") return memberCall(x, "ToString");
            if (lang === "velocity") return memberCall(x, "toString");
            if (lang === "xslt") return call("string", [x]);
            if (lang === "thymeleaf")
              return native(`#strings.toString(${exprStr(x, cc.ctx)})`);
            return { kind: "binary", op: "~", left: x,
              right: { kind: "string", value: "" } };
          case "int": case "float": {
            const isInt = calleeName === "int";
            if (["jinja", "twig", "nunjucks", "freemarker"].includes(lang))
              return filter(calleeName, x);
            if (d === "js") return isInt
              ? { kind: "call", callee: { kind: "member",
                  object: name("Math"), name: "trunc" },
                  args: [call("Number", [x])] }
              : call("Number", [x]);
            if (d === "ruby") return memberCall(x, isInt ? "to_i" : "to_f");
            if (d === "php" || d === "smarty")
              return native(`(${isInt ? "int" : "float"}) ${exprStr(x, cc.ctx)}`);
            if (d === "csharp")
              return { kind: "call", callee: { kind: "member",
                object: name("Convert"),
                name: isInt ? "ToInt32" : "ToDouble" }, args: [x] };
            if (lang === "xslt") return isInt
              ? call("xs:integer", [x]) : call("number", [x]);
            ccT2(cc, `${lang}/${calleeName}`,
              `${calleeName}() conversion has no ${cc.cfg.name} equivalent in the subset`);
            return call(calleeName, args);
          }
          case "abs":
            if (["jinja", "twig", "nunjucks", "liquid", "smarty",
                 "freemarker"].includes(lang)) return filter("abs", x);
            if (d === "js") return { kind: "call", callee: { kind: "member",
              object: name("Math"), name: "abs" }, args: [x] };
            if (d === "ruby") return memberCall(x, "abs");
            if (d === "php") return call("abs", [x]);
            if (d === "csharp") return { kind: "call",
              callee: { kind: "member", object: name("Math"), name: "Abs" },
              args: [x] };
            if (lang === "xslt") return call("abs", [x]);
            return call("abs", args);
        }
      }
      if (calleeName === "range" && !cc.shadow.has("range") &&
          args.length >= 1 && args.length <= 3) {
        const [a, b, step] = args.length === 1
          ? [{ kind: "int", value: 0 } as Expr, args[0]!, undefined]
          : [args[0]!, args[1]!, args[2]];
        if (step && !["jinja", "twig", "nunjucks", "blade", "smarty"]
            .includes(lang)) {
          ccT2(cc, `${lang}/range-step`,
            `range() step has no ${cc.cfg.name} equivalent in the subset`);
          return call("range", args);
        }
        const last: Expr = { kind: "binary", op: "-",
          left: b!, right: { kind: "int", value: 1 } };
        if (lang === "liquid" || lang === "velocity" ||
            lang === "freemarker" || lang === "thymeleaf" ||
            lang === "xslt")
          return { kind: "binary", op: "..", left: a!, right: last };
        if (d === "js")
          return native(`Array.from({ length: (${exprStr(b!, cc.ctx)}) - (${exprStr(a!, cc.ctx)}` +
            `${step ? `) / (${exprStr(step, cc.ctx)})` : ""}) }, (_, __k) => ` +
            `(${exprStr(a!, cc.ctx)}) + __k${step ? ` * (${exprStr(step, cc.ctx)})` : ""})`);
        if (d === "ruby")
          return native(`(${exprStr(a!, cc.ctx)}...${exprStr(b!, cc.ctx)}).to_a`);
        if (d === "csharp")
          return native(`Enumerable.Range(${exprStr(a!, cc.ctx)}, ` +
            `(${exprStr(b!, cc.ctx)}) - (${exprStr(a!, cc.ctx)}))`);
        if (lang === "mustache" || lang === "handlebars") {
          ccT2(cc, `${lang}/range`,
            `range() has no ${cc.cfg.name} equivalent`);
          return call("range", args);
        }
        return call("range", args); // jinja/twig/nunjucks/php/smarty native
      }
      if (lang === "liquid" && calleeName) {
        ccT2(cc, "liquid/call",
          `function call ${calleeName}() has no Liquid equivalent (filters only)`);
        return call(calleeName, args);
      }
      if (e.callee.kind === "member") {
        // python-style string methods -> dialect filter/host method;
        // engines with no method-call form refuse by name
        const m = e.callee.name;
        const obj = prep(e.callee.object);
        const noArg: Record<string, string> = {
          upper: "upper", lower: "lower", strip: "trim", trim: "trim",
          title: "title", capitalize: "capitalize" };
        if (m in noArg && args.length === 0) {
          if (["twig", "nunjucks", "liquid", "smarty", "freemarker"]
              .includes(lang)) return filter(noArg[m]!, obj);
          if (d === "js") return { kind: "call", callee: { kind: "member",
            object: obj, name: { upper: "toUpperCase", lower: "toLowerCase",
              strip: "trim", trim: "trim" }[m] ?? m }, args: [] };
          if (d === "ruby") return { kind: "call", callee: { kind: "member",
            object: obj, name: { upper: "upcase", lower: "downcase" }[m] ?? m },
            args: [] };
          if (d === "php") return call(
            { upper: "strtoupper", lower: "strtolower", strip: "trim",
              trim: "trim", capitalize: "ucfirst", title: "ucwords" }[m] ?? m,
            [obj]);
          if (d === "csharp") return { kind: "call",
            callee: { kind: "member", object: obj,
              name: { upper: "ToUpper", lower: "ToLower", strip: "Trim",
                trim: "Trim" }[m] ?? m }, args: [] };
        }
        if ((m === "split" && args.length === 1) ||
            (m === "replace" && args.length === 2)) {
          if (["jinja", "twig", "nunjucks", "liquid", "smarty",
               "freemarker"].includes(lang))
            return filter(m, obj, args);
          if (d === "php" && m === "split") return call("explode",
            [args[0]!, obj]);
          if (d === "php" && m === "replace") return call("str_replace",
            [args[0]!, args[1]!, obj]);
          if (d === "js" && m === "replace")
            return { kind: "call", callee: { kind: "member", object: obj,
              name: "replaceAll" }, args };
          if (d === "ruby" && m === "replace")
            return { kind: "call", callee: { kind: "member", object: obj,
              name: "gsub" }, args };
          if (d === "csharp" && m === "replace")
            return { kind: "call", callee: { kind: "member", object: obj,
              name: "Replace" }, args };
        }
        if (["liquid", "handlebars", "xslt", "freemarker"].includes(lang)) {
          ccT2(cc, `${lang}/method-call`,
            `method call .${m}() has no ${cc.cfg.name} equivalent in the subset`);
          return { ...e, callee: prep(e.callee), args };
        }
      }
      return { ...e, callee: prep(e.callee), args };
    }
    default:
      return e;
  }
}
/** Prep every expression inside a statement (host renderer path). */
function prepStmtExprs(st: Stmt, cc: CodeCtx): Stmt {
  const p = (e?: Expr) => e ? prepExpr(e, cc) : undefined;
  const body = (ss?: Stmt[]) => ss?.map((s) => prepStmtExprs(s, cc));
  switch (st.kind) {
    case "let": return { ...st, init: p(st.init) };
    case "assign": return { ...st, target: prepExpr(st.target, cc),
      value: prepExpr(st.value, cc) };
    case "return": return { ...st, value: p(st.value) };
    case "expr": return { ...st, expr: isPrintCall(st.expr) ? st.expr
      : prepExpr(st.expr, cc) };
    case "if": return { ...st, cond: prepExpr(st.cond, cc),
      then: body(st.then)!, else: body(st.else) };
    case "while": return { ...st, cond: prepExpr(st.cond, cc),
      body: body(st.body)! };
    case "forRange": return { ...st, from: prepExpr(st.from, cc),
      to: prepExpr(st.to, cc), body: body(st.body)! };
    case "forEach": return { ...st, iter: prepExpr(st.iter, cc),
      body: body(st.body)! };
    case "forC": return { ...st,
      init: st.init ? prepStmtExprs(st.init, cc) : undefined,
      cond: p(st.cond),
      step: st.step ? prepStmtExprs(st.step, cc) : undefined,
      body: body(st.body)! };
    case "try": return { ...st, body: body(st.body)!,
      catchBody: body(st.catchBody), finallyBody: body(st.finallyBody),
      catches: st.catches?.map((c) => ({ ...c, body: body(c.body)! })) };
    case "throw": return { ...st, value: p(st.value) };
    default: return st;
  }
}

// ---------------------------------------------------------- host renderer
// Real host-language statements for engines with a code block. Exprs go
// through prepExpr + exprStr in the host dialect; statement syntax is
// per host family. mode: fn (return = return), lambda (ruby return =
// next), main-script (print accumulates __slop_out; top-level return
// refuses), class-method (same as fn).
type HostMode = "fn" | "lambda" | "main-script";
function hostParams(params: Param[], cc: CodeCtx, host: Host): string {
  return params.map((p) => {
    const def = p.default ? prepExpr(p.default, cc) : undefined;
    switch (host) {
      case "js": return `${p.variadic ? "..." : ""}${p.name}` +
        (def ? ` = ${exprStr(def, cc.ctx)}` : "");
      case "ruby": return `${p.variadic ? "*" : ""}${p.name}` +
        (def ? ` = ${exprStr(def, cc.ctx)}` : p.optional ? " = nil" : "");
      case "php": return `${p.variadic ? "..." : ""}$${p.name}` +
        (def ? ` = ${exprStr(def, cc.ctx)}` : "");
      case "csharp": {
        if (p.variadic) return `params dynamic[] ${p.name}`;
        if (def && !["int", "float", "string", "bool", "null"]
            .includes(def.kind)) {
          ccT2(cc, "razor/param-default",
            `non-constant parameter default for ${p.name} has no Razor @functions equivalent; dropped`);
          return `dynamic ${p.name}`;
        }
        return `dynamic ${p.name}` +
          (def ? ` = ${exprStr(def, cc.ctx)}` : "");
      }
    }
  }).join(", ");
}
const CATCH_TYPE_MAP: Record<string, Partial<Record<Host, string>>> = {
  ZeroDivisionError: { csharp: "DivideByZeroException" },
  ValueError: { csharp: "ArgumentException", ruby: "ArgumentError",
    php: "InvalidArgumentException" },
  KeyError: { csharp: "KeyNotFoundException", ruby: "KeyError" },
  IndexError: { csharp: "IndexOutOfRangeException", ruby: "IndexError" },
  TypeError: { csharp: "InvalidOperationException", ruby: "TypeError",
    php: "TypeError" },
  RuntimeError: { csharp: "Exception", ruby: "RuntimeError",
    php: "RuntimeException" },
  Exception: { csharp: "Exception", ruby: "StandardError",
    php: "Exception" },
};
function hostStmts(stmtsIn: Stmt[], cc0: CodeCtx, indent: string,
                   mode: HostMode): string[] {
  const host = HOST[langOf(cc0)] ?? "js";
  const cc = subCtx(cc0, { returnMode: "host" });
  const lines: string[] = [];
  const L = (s: string) => lines.push(indent + s);
  const sub = (ss: Stmt[], over: Partial<CodeCtx> = {}) =>
    hostStmts(ss, subCtx(cc, over), indent + "  ", mode);
  const ex = (e: Expr) => exprStr(prepExpr(e, cc), cc.ctx);
  const semi = host === "ruby" ? "" : ";";
  for (const st of stmtsIn) {
    switch (st.kind) {
      case "let": {
        const init = st.init ? ex(st.init)
          : host === "ruby" ? "nil" : "null";
        if (host === "js") L(`${st.mutable ? "let" : "const"} ${st.name} = ${init};`);
        else if (host === "ruby") L(`${st.name} = ${init}`);
        else if (host === "php") L(`$${st.name} = ${init};`);
        else L(`dynamic ${st.name} = ${init};`);
        break;
      }
      case "assign": {
        const target = ex(st.target);
        let op = st.op;
        if (host === "php" && op === "+=" &&
            (st.value.kind === "string" || st.value.kind === "interp"))
          op = ".=";
        L(`${target} ${op} ${ex(st.value)}${semi}`);
        break;
      }
      case "return": {
        if (mode === "main-script") {
          ccT2(cc, `${langOf(cc)}/return-main`,
            `top-level return has no ${cc.cfg.name} script equivalent; ` +
            `rest of top-level code dropped`);
          return lines;
        }
        const v = st.value ? ex(st.value) : "";
        if (host === "ruby" && mode === "lambda")
          L(v ? `next (${v})` : "next");
        else L(`return${v ? " " + v : ""}${semi}`);
        break;
      }
      case "expr": {
        if (isPrintCall(st.expr)) {
          const args = st.expr.args.map((a) => ex(a));
          if (mode === "main-script" || SCRIPT_ENGINES.has(langOf(cc))) {
            // script engines accumulate; rendered once via __slop_out
            const parts = args.length ? args : ['""'];
            L(`__slop_out += ${parts.map((a) => `String(${a})`)
              .join(' + " " + ')} + "\\n";`);
          } else {
            ccT2(cc, `${langOf(cc)}/print-in-fn`,
              `print() inside a function cannot write to the ${cc.cfg.name} ` +
              `render buffer; bridged to host console/log (refused)`);
            if (host === "js") L(`console.log(${args.join(", ")});`);
            else if (host === "ruby") L(`puts ${args.join(", ") || '""'}`);
            else if (host === "php")
              L(`echo ${args.join(' . " " . ') || '""'} . "\\n";`);
            else L(`Console.WriteLine(${args.join(' + " " + ') || '""'});`);
          }
          break;
        }
        if (st.expr.kind === "lambda" && st.expr.name) {
          const lam = ex(st.expr);
          if (host === "js") L(`const ${st.expr.name} = ${lam};`);
          else if (host === "ruby") L(`${st.expr.name} = ${lam}`);
          else if (host === "php") L(`$${st.expr.name} = ${lam};`);
          else L(`var ${st.expr.name} = ${lam};`);
          break;
        }
        const marker = st.expr.kind === "call" &&
          st.expr.callee.kind === "name" ? st.expr.callee.name : null;
        if (marker === "__class" || marker === "__interface" ||
            marker === "__enum") {
          const decl = markerDecl(st.expr as Extract<Expr,
            { kind: "call" }>, cc);
          if (decl) lines.push(...hostDeclLines(decl, cc, indent));
          break;
        }
        if (marker === "__using" || marker === "__awaitUsing") {
          ccT2(cc, `${langOf(cc)}/using`,
            `using/dispose has no ${cc.cfg.name} host equivalent in the subset; ` +
            `resource preserved as comment`);
          L(host === "ruby" ? `# ${describeExpr(st.expr)}`
            : `/* ${describeExpr(st.expr)} */`);
          break;
        }
        if (mode === "main-script" && st.expr.kind === "call" &&
            st.expr.callee.kind === "name" &&
            cc.fns.get(st.expr.callee.name)?.async) {
          if (langOf(cc) === "svelte") {
            ccT2(cc, "svelte/async-main",
              `top-level call to async ${st.expr.callee.name}() cannot be ` +
              `awaited in a Svelte instance script; output ordering is not preserved (refused)`);
            L(`${ex(st.expr)};`);
          } else {
            ccT1(cc, `${langOf(cc)}/async-main`,
              `top-level call to async ${st.expr.callee.name}() awaited in ` +
              `${cc.cfg.name} script/frontmatter to preserve output ordering`);
            L(`await ${ex(st.expr)};`);
          }
          break;
        }
        L(`${ex(st.expr)}${semi}`);
        break;
      }
      case "if": {
        const branches: { cond: Expr; body: Stmt[] }[] = [];
        let cur: Stmt = st;
        let elseBody: Stmt[] | undefined;
        while (cur.kind === "if") {
          branches.push({ cond: cur.cond, body: cur.then });
          if (cur.else?.length === 1 && cur.else[0]!.kind === "if")
            cur = cur.else[0]!;
          else { elseBody = cur.else; break; }
        }
        branches.forEach((b, i) => {
          if (host === "ruby")
            L(i === 0 ? `if ${ex(b.cond)}` : `elsif ${ex(b.cond)}`);
          else if (host === "php")
            L(i === 0 ? `if (${ex(b.cond)}) {` : `} elseif (${ex(b.cond)}) {`);
          else L(i === 0 ? `if (${ex(b.cond)}) {` : `} else if (${ex(b.cond)}) {`);
          lines.push(...sub(b.body));
        });
        if (elseBody) {
          L(host === "ruby" ? "else" : "} else {");
          lines.push(...sub(elseBody));
        }
        L(host === "ruby" ? "end" : "}");
        break;
      }
      case "while":
        L(host === "ruby" ? `while ${ex(st.cond)}`
          : `while (${ex(st.cond)}) {`);
        lines.push(...sub(st.body, { loopDepth: cc.loopDepth + 1,
          loopKind: "while" }));
        L(host === "ruby" ? "end" : "}");
        break;
      case "forRange": {
        const from = ex(st.from), to = ex(st.to);
        const cmp = st.inclusive ? "<=" : "<";
        if (host === "ruby")
          L(`(${from}${st.inclusive ? ".." : "..."}${to}).each do |${st.name}|`);
        else if (host === "php")
          L(`for ($${st.name} = ${from}; $${st.name} ${cmp} ${to}; $${st.name}++) {`);
        else if (host === "csharp")
          L(`for (var ${st.name} = ${from}; ${st.name} ${cmp} ${to}; ${st.name}++) {`);
        else L(`for (let ${st.name} = ${from}; ${st.name} ${cmp} ${to}; ${st.name}++) {`);
        lines.push(...sub(st.body, { loopDepth: cc.loopDepth + 1,
          loopKind: "for" }));
        L(host === "ruby" ? "end" : "}");
        break;
      }
      case "forEach": {
        const iter = ex(st.iter);
        if (host === "js")
          L(st.keyName
            ? `for (const [${st.keyName}, ${st.name}] of Object.entries(${iter})) {`
            : `for (const ${st.name} of ${iter}) {`);
        else if (host === "ruby")
          L(`${iter}.each do |${st.keyName ? `${st.keyName}, ` : ""}${st.name}|`);
        else if (host === "php")
          L(`foreach (${iter} as ${st.keyName ? `$${st.keyName} => ` : ""}$${st.name}) {`);
        else {
          if (st.keyName)
            ccT2(cc, "razor/foreach-key",
              "key/value iteration has no Razor foreach equivalent in the subset; key dropped");
          L(`foreach (var ${st.name} in ${iter}) {`);
        }
        if (st.async && host !== "js")
          ccT2(cc, `${langOf(cc)}/async-for`,
            `async for has no ${cc.cfg.name} host equivalent`);
        lines.push(...sub(st.body, { loopDepth: cc.loopDepth + 1,
          loopKind: "for" }));
        L(host === "ruby" ? "end" : "}");
        break;
      }
      case "forC": {
        if (host === "ruby") {
          if (st.init) lines.push(...hostStmts([st.init], cc, indent, mode));
          L(`while ${st.cond ? ex(st.cond) : "true"}`);
          lines.push(...sub(st.body, { loopDepth: cc.loopDepth + 1,
            loopKind: "while" }));
          if (st.step)
            lines.push(...hostStmts([st.step], cc, indent + "  ", mode));
          L("end");
        } else {
          const init = st.init
            ? hostStmts([st.init], cc, "", mode).join(" ").replace(/;$/, "")
            : "";
          const step = st.step
            ? hostStmts([st.step], cc, "", mode).join(" ").replace(/;$/, "")
            : "";
          L(`for (${init}; ${st.cond ? ex(st.cond) : ""}; ${step}) {`);
          lines.push(...sub(st.body, { loopDepth: cc.loopDepth + 1,
            loopKind: "for" }));
          L("}");
        }
        break;
      }
      case "try": {
        const catches = st.catches?.length ? st.catches
          : st.catchBody ? [{ name: st.catchName, type: st.catchType,
              body: st.catchBody }] : [];
        if (host === "js" && catches.length > 1)
          ccT2(cc, `${langOf(cc)}/multi-catch`,
            `multiple typed catch clauses have no JS equivalent; ` +
            `only the first is emitted, the rest are comment-preserved`);
        if (host === "ruby") {
          L("begin");
          lines.push(...sub(st.body));
          for (const c of catches) {
            const type = c.type
              ? CATCH_TYPE_MAP[c.type]?.ruby ?? c.type : null;
            if (c.type) ccT1(cc, `${langOf(cc)}/catch-type`,
              `catch type ${c.type} carried as ${type} in ${cc.cfg.name} host code`);
            L(`rescue${type ? " " + type : ""}${c.name ? " => " + c.name : ""}`);
            lines.push(...sub(c.body));
          }
          if (st.finallyBody) { L("ensure");
            lines.push(...sub(st.finallyBody)); }
          L("end");
        } else {
          L("try {");
          lines.push(...sub(st.body));
          for (const c of catches.slice(0, host === "js" ? 1 : undefined)) {
            if (host === "js") {
              if (c.type) ccT1(cc, `${langOf(cc)}/catch-type`,
                `catch type ${c.type} is not enforced in JS host code (single catch)`);
              L(`} catch${c.name ? ` (${c.name})` : ""} {`);
            } else if (host === "php") {
              const type = c.type
                ? CATCH_TYPE_MAP[c.type]?.php ?? c.type : "Exception";
              if (c.type) ccT1(cc, `${langOf(cc)}/catch-type`,
                `catch type ${c.type} carried as ${type} in ${cc.cfg.name} host code`);
              L(`} catch (${type}${c.name ? " $" + c.name : ""}) {`);
            } else {
              const type = c.type
                ? CATCH_TYPE_MAP[c.type]?.csharp ?? c.type : "Exception";
              if (c.type) ccT1(cc, `${langOf(cc)}/catch-type`,
                `catch type ${c.type} carried as ${type} in ${cc.cfg.name} host code`);
              L(`} catch (${type}${c.name ? " " + c.name : ""}) {`);
            }
            lines.push(...sub(c.body));
          }
          if (host === "js" && catches.length > 1)
            L(`/* slop: extra catch clauses preserved: ${
              catches.slice(1).map((c) =>
                `catch (${c.type ?? ""} ${c.name ?? ""}) { ${
                  describeStmts(c.body)} }`).join(" ")} */`);
          if (st.finallyBody) { L("} finally {");
            lines.push(...sub(st.finallyBody)); }
          L("}");
        }
        break;
      }
      case "throw": {
        const v = st.value ? ex(st.value) : null;
        if (host === "ruby") L(v ? `raise ${v}` : "raise");
        else if (host === "php")
          L(v ? `throw ${st.value!.kind === "name" ? v
            : `new Exception(strval(${v}))`};` : "throw new Exception();");
        else if (host === "csharp")
          L(v ? `throw ${st.value!.kind === "name" ? v
            : `new Exception(Convert.ToString(${v}))`};`
            : "throw new Exception();");
        else L(v ? `throw ${v};` : "throw new Error();");
        break;
      }
      case "break": L(`break${semi}`); break;
      case "continue":
        if (host === "ruby") {
          if (cc.loopKind === "while") {
            ccT2(cc, `${langOf(cc)}/continue-while`,
              `continue inside a while loop has no Ruby equivalent in the subset`);
            L("# slop T2 continue");
          } else L("next");
        } else L("continue;");
        break;
      case "comment":
        L(host === "ruby" ? `# ${st.text}` : `// ${st.text}`); break;
      case "native":
        ccT2(cc, `native/${st.lang}`,
          `native ${st.lang} statement cannot emit as ${cc.cfg.name} host code; comment-preserved`);
        L(host === "ruby" ? `# ${st.source}` : `/* ${st.source} */`);
        break;
    }
  }
  return lines;
}

/** Nested __class/__interface/__enum marker -> Decl (mirrors lowerModule). */
function markerDecl(e: Extract<Expr, { kind: "call" }>,
                    cc: CodeCtx): Decl | null {
  const marker = e.callee.kind === "name" ? e.callee.name : "";
  const strArg = (x?: Expr) => x?.kind === "string" ? x.value : "";
  const members = (x?: Expr) => x?.kind === "map" ? x.entries.map((en) => ({
    name: en.key.kind === "string" ? en.key.value : describeExpr(en.key),
    value: en.value })) : [];
  if (marker === "__class") {
    const name = strArg(e.args[0]) || "Anonymous";
    ccT1(cc, `${langOf(cc)}/nested-class`,
      `nested class ${name} hoisted to ${cc.cfg.name} host code at this position`);
    return { kind: "class", name,
      extends: strArg(e.args[1]) || undefined,
      fields: members(e.args[3]).map((f) => ({
        name: f.name.replace(/^static:/, ""),
        init: f.value.kind === "null" ? undefined : f.value })),
      methods: members(e.args[2]).flatMap((m) =>
        m.value.kind === "lambda" ? [{
          name: m.name.replace(/^static:/, ""),
          params: m.value.params, ret: m.value.ret,
          body: Array.isArray(m.value.body) ? m.value.body
            : [{ kind: "return" as const, value: m.value.body }],
          async: m.value.async, static: m.name.startsWith("static:"),
          isConstructor: ["constructor", "__init__"].includes(m.name),
        }] : []) };
  }
  if (marker === "__interface") {
    const name = strArg(e.args[0]);
    ccT1(cc, `${langOf(cc)}/nested-interface`,
      `nested interface ${name} lowered to struct; method signatures dropped`);
    return { kind: "struct", name,
      fields: members(e.args[2]).map((f) => ({ name: f.name })) };
  }
  if (marker === "__enum") {
    return { kind: "enum", name: strArg(e.args[0]),
      variants: members(e.args[1]).map((v) => v.name) };
  }
  return null;
}

function hostFnLines(d: Extract<Decl, { kind: "fn" }>, cc: CodeCtx,
                     indent = ""): string[] {
  const host = HOST[langOf(cc)]!;
  const shadow = new Set(cc.shadow);
  d.params.forEach((p) => shadow.add(p.name));
  collectShadow(d.body, shadow);
  const inner = subCtx(cc, { shadow, inFn: true, nsVars: new Map(),
    renames: new Map(), loopDepth: 0 });
  const params = hostParams(d.params, inner, host);
  if (d.async && host !== "js" && host !== "csharp")
    ccT2(cc, `${langOf(cc)}/async`,
      `async function ${d.name} has no ${cc.cfg.name} host equivalent; emitted synchronous (refused)`);
  const body = hostStmts(d.body, inner, indent + "  ",
    host === "ruby" && langOf(cc) !== "erb" ? "lambda" : "fn");
  switch (host) {
    case "js": return [`${indent}${d.async ? "async " : ""}function ${d.name}(${params}) {`,
      ...body, `${indent}}`];
    case "ruby":
      if (langOf(cc) === "erb")
        return [`${indent}def ${d.name}(${params})`, ...body, `${indent}end`];
      return [`${indent}${d.name} = ->(${params}) { ${
        body.map((l) => l.trim()).filter(Boolean).join("; ")} }`];
    case "php": return [`${indent}function ${d.name}(${params}) {`,
      ...body, `${indent}}`];
    case "csharp": return [
      `${indent}${d.async ? "async Task<dynamic>" : "dynamic"} ${d.name}(${params}) {`,
      ...body, `${indent}}`];
  }
}

function hostClassLines(d: Extract<Decl, { kind: "class" }>, cc: CodeCtx,
                        indent = ""): string[] {
  const host = HOST[langOf(cc)]!;
  const lines: string[] = [];
  const methodLines = (m: Method, rubySingleLine: boolean): string[] => {
    const shadow = new Set(cc.shadow);
    m.params.forEach((p) => shadow.add(p.name));
    collectShadow(m.body, shadow);
    const inner = subCtx(cc, { shadow, inFn: true, nsVars: new Map(),
      renames: new Map(), loopDepth: 0, rubyClass: true,
      inStatic: !!m.static });
    const params = hostParams(m.params, inner, host);
    if (m.async && host !== "js" && host !== "csharp")
      ccT2(cc, `${langOf(cc)}/async`,
        `async method ${d.name}.${m.name} has no ${cc.cfg.name} host equivalent; emitted synchronous (refused)`);
    const body = hostStmts(m.body, inner, indent + "    ", "fn");
    const name = m.isConstructor
      ? host === "php" ? "__construct"
        : host === "ruby" ? "initialize"
        : host === "csharp" ? d.name : "constructor"
      : m.name;
    switch (host) {
      case "js": return [`${indent}  ${m.static ? "static " : ""}${m.async ? "async " : ""}${name}(${params}) {`,
        ...body, `${indent}  }`];
      case "ruby": {
        const def = `def ${m.static ? "self." : ""}${name}(${params})`;
        if (rubySingleLine)
          return [`${def}; ${body.map((l) => l.trim()).filter(Boolean).join("; ")}; end`];
        return [`${indent}  ${def}`, ...body, `${indent}  end`];
      }
      case "php": return [
        `${indent}  public ${m.static ? "static " : ""}function ${name}(${params}) {`,
        ...body, `${indent}  }`];
      case "csharp": return [
        `${indent}  public ${m.static ? "static " : ""}${m.isConstructor ? "" :
          m.async ? "async Task<dynamic> " : "dynamic "}${name}(${params}) {`,
        ...body, `${indent}  }`];
    }
  };
  const ctor = d.methods.find((m) => m.isConstructor);
  const synthCtor: Method | null = ctor ? null : {
    name: "constructor",
    params: d.fields.map((f) => ({ name: f.name, type: f.type })),
    body: d.fields.map((f): Stmt => ({ kind: "assign",
      target: { kind: "member", object: { kind: "name", name: "this" },
        name: f.name }, op: "=",
      value: f.init ?? { kind: "name", name: f.name } })),
    isConstructor: true,
  };
  const methods = [...(synthCtor ? [synthCtor] : []), ...d.methods];
  if (host === "js") {
    lines.push(`${indent}class ${d.name}${d.extends ? ` extends ${d.extends}` : ""} {`);
    for (const f of d.fields)
      lines.push(`${indent}  ${f.name}${f.init
        ? ` = ${exprStr(prepExpr(f.init, cc), cc.ctx)}` : ""};`);
    for (const m of methods) lines.push(...methodLines(m, false));
    lines.push(`${indent}}`);
  } else if (host === "ruby" && langOf(cc) === "erb") {
    lines.push(`${indent}class ${d.name}${d.extends ? ` < ${d.extends}` : ""}`);
    if (d.fields.length)
      lines.push(`${indent}  attr_accessor ${d.fields.map((f) => `:${f.name}`).join(", ")}`);
    for (const m of methods) lines.push(...methodLines(m, false));
    lines.push(`${indent}end`);
  } else if (host === "ruby") {
    const parts: string[] = [];
    if (d.fields.length)
      parts.push(`attr_accessor ${d.fields.map((f) => `:${f.name}`).join(", ")}`);
    for (const m of methods) parts.push(...methodLines(m, true));
    lines.push(`${indent}${d.name} = Class.new${d.extends ? `(${d.extends})` : ""} do ${parts.join("; ")} end`);
  } else if (host === "php") {
    lines.push(`${indent}class ${d.name}${d.extends ? ` extends ${d.extends}` : ""} {`);
    for (const f of d.fields)
      lines.push(`${indent}  public $${f.name}${f.init
        ? ` = ${exprStr(prepExpr(f.init, cc), cc.ctx)}` : ""};`);
    for (const m of methods) lines.push(...methodLines(m, false));
    lines.push(`${indent}}`);
  } else {
    lines.push(`${indent}class ${d.name}${d.extends ? ` : ${d.extends}` : ""} {`);
    for (const f of d.fields)
      lines.push(`${indent}  public dynamic ${f.name}${f.init
        ? ` = ${exprStr(prepExpr(f.init, cc), cc.ctx)}` : ""};`);
    for (const m of methods) lines.push(...methodLines(m, false));
    lines.push(`${indent}}`);
  }
  return lines;
}

/** Host-code lines for a fn/class/struct decl (struct = fields-only class). */
function hostDeclLines(d: Decl, cc: CodeCtx, indent = ""): string[] {
  if (d.kind === "fn") return hostFnLines(d, cc, indent);
  if (d.kind === "class") return hostClassLines(d, cc, indent);
  if (d.kind === "struct")
    return hostClassLines({ kind: "class", name: d.name,
      fields: d.fields, methods: [] }, cc, indent);
  return [];
}

/** Wrap host code lines in the engine's code-block syntax as a raw node. */
function wrapHost(cc: CodeCtx, lines: string[]): TplNode {
  const code = lines.join("\n");
  switch (langOf(cc)) {
    case "ejs": case "erb": return rawNode(langOf(cc), `<%\n${code}\n%>`);
    case "blade": return rawNode("blade", `@php\n${code}\n@endphp`);
    case "razor": return rawNode("razor", `@functions {\n${code}\n}`);
    case "pug": return rawNode("pug",
      `-\n${lines.map((l) => "  " + l).join("\n")}`);
    case "haml": case "slim": return rawNode(langOf(cc), `- ${code}`);
    case "astro": return rawNode("astro", code);
    case "svelte": return rawNode("svelte", `<script>\n${code}\n</script>`);
    case "vue": return rawNode("vue", `<script setup>\n${code}\n</script>`);
    default: return rawNode(langOf(cc), code);
  }
}

// ------------------------------------------------------- stmt -> tpl nodes
/** Invocation of a known fn as rendered output, or null if not a fn call.
 *  Handles the engines whose macro/fragment call is not an output expr:
 *  thymeleaf fragment insert, xslt call-template, smarty {call} named
 *  args, velocity #macro (unescaped output), pug function call. */
function invocationNodes(e: Expr, cc: CodeCtx): TplNode[] | null {
  if (e.kind !== "call" || e.callee.kind !== "name") return null;
  const fn = cc.fns.get(e.callee.name);
  if (!fn) return null;
  const lang = langOf(cc);
  const args = e.args.map((a) => prepExpr(a, cc));
  const namedArgs = (): Record<string, Expr> => {
    const out: Record<string, Expr> = {};
    args.forEach((a, i) => {
      const p = fn.params[i];
      if (p) out[p.name] = a;
      else ccT2(cc, `${lang}/fn-arity`,
        `extra argument ${i + 1} to ${e.callee.kind === "name" ? e.callee.name : "fn"}() has no parameter to bind in ${cc.cfg.name}`);
    });
    return out;
  };
  if (fn.kind === "render" && lang === "thymeleaf")
    return [{ kind: "include", path: `#${e.callee.name}`,
      args: namedArgs() }];
  if (fn.kind === "value" && lang === "xslt")
    return [{ kind: "include", path: e.callee.name, args: namedArgs() }];
  if (fn.kind === "render" && lang === "smarty")
    return [{ kind: "output", escaped: false,
      expr: { kind: "call", callee: e.callee,
        args: [{ kind: "map", entries: Object.entries(namedArgs())
          .map(([k, v]) => ({ key: { kind: "string", value: k } as Expr,
            value: v })) }] } }];
  const callExpr: Expr = { kind: "call",
    callee: lang === "xslt" ? { kind: "name", name: `slop:${e.callee.name}` }
      : e.callee, args };
  if (lang === "pug")
    // pug output of a bare call is a mixin invocation (+name); a host
    // function call must be nested so it renders as an expression
    return [{ kind: "output", escaped: true,
      expr: { kind: "binary", op: "+", left: callExpr,
        right: { kind: "string", value: "" } } }];
  return [{ kind: "output", escaped: fn.kind === "value",
    expr: callExpr }];
}

/** Output of a computed expr; Velocity cannot compute in a reference
 *  (${a + b} is not VTL), so compute into #set first there. */
function outputNodes(expr: Expr, escaped: boolean, cc: CodeCtx): TplNode[] {
  if (langOf(cc) === "velocity" &&
      ["binary", "unary", "ternary", "interp"].includes(expr.kind)) {
    const assign = cc.state.discard;
    cc.state.discard = true;
    return [{ kind: "set", name: "__slop_ret", assign, expr },
      { kind: "output", escaped,
        expr: { kind: "name", name: "__slop_ret" } }];
  }
  return [{ kind: "output", escaped, expr }];
}

function printNodes(e: Extract<Expr, { kind: "call" }>,
                    cc: CodeCtx): TplNode[] {
  const nodes: TplNode[] = [];
  e.args.forEach((arg, i) => {
    if (i) nodes.push({ kind: "text", text: " " });
    if (arg.kind === "interp") {
      // split so macro/fragment invocations stay statements, not exprs
      arg.parts.forEach((p, j) => {
        if (j % 2 === 0) {
          if (p) nodes.push({ kind: "text", text: p as string });
          return;
        }
        const inv = invocationNodes(p as Expr, cc);
        if (inv) nodes.push(...inv);
        else nodes.push(...outputNodes(prepExpr(p as Expr, cc, true),
          true, cc));
      });
      return;
    }
    const inv = invocationNodes(arg, cc);
    if (inv) nodes.push(...inv);
    else nodes.push(...outputNodes(prepExpr(arg, cc, true), true, cc));
  });
  nodes.push({ kind: "text", text: "\n" });
  return nodes;
}

function discardNodes(e: Expr, cc: CodeCtx): TplNode[] {
  const lang = langOf(cc);
  if (lang === "mustache" || lang === "handlebars") {
    ccT2(cc, `${lang}/expr-stmt`,
      `expression statement ${describeExpr(e)} has no ${cc.cfg.name} equivalent; comment-preserved`);
    return [commentNode(`slop: ${describeExpr(e)}`)];
  }
  if (lang === "svelte") {
    ccT1(cc, "svelte/expr-stmt",
      "expression statement hoisted to <script> (runs before rendering)");
    return [wrapHost(cc, [`${exprStr(prepExpr(e, cc), cc.ctx)};`])];
  }
  const assign = cc.state.discard;
  cc.state.discard = true;
  return [{ kind: "set", name: "__slop_discard", assign,
    expr: prepExpr(e, cc) }];
}

/** Jinja namespace holders for vars assigned inside loops in this scope. */
function jinjaNamespaces(stmts: Stmt[], params: Param[],
                         cc: CodeCtx): { nsVars: Map<string, string>;
                                          prepend: string[] } {
  const nsVars = new Map<string, string>();
  const prepend: string[] = [];
  if (langOf(cc) !== "jinja") return { nsVars, prepend };
  const assignedInLoop = new Set<string>();
  const loopVars = new Set<string>();
  const letVars = new Set<string>();
  const walk = (ss: Stmt[], inLoop: boolean) => {
    for (const st of ss) {
      if (st.kind === "let") letVars.add(st.name);
      if (st.kind === "assign" && inLoop && st.target.kind === "name")
        assignedInLoop.add(st.target.name);
      if (st.kind === "forEach" || st.kind === "forRange") {
        loopVars.add(st.name);
        if (st.kind === "forEach" && st.keyName) loopVars.add(st.keyName);
        walk(st.body, true);
      } else if (st.kind === "while" || st.kind === "forC")
        walk(st.body, true);
      else if (st.kind === "if") { walk(st.then, inLoop);
        if (st.else) walk(st.else, inLoop); }
      else if (st.kind === "try") { walk(st.body, inLoop);
        if (st.catchBody) walk(st.catchBody, inLoop);
        if (st.finallyBody) walk(st.finallyBody, inLoop); }
      if (st.kind === "forC" && st.init) walk([st.init], inLoop);
    }
  };
  walk(stmts, false);
  for (const v of assignedInLoop) {
    if (loopVars.has(v)) {
      ccT2(cc, "jinja/loop-assign",
        `variable ${v} is both a loop variable and assigned inside a loop; ` +
        `Jinja loop scoping cannot preserve it`);
      continue;
    }
    nsVars.set(v, `__ns_${v}`);
    if (!letVars.has(v)) prepend.push(v);
  }
  if (nsVars.size)
    ccT1(cc, "jinja/loop-assign",
      `variable(s) ${[...nsVars.keys()].join(", ")} assigned inside a loop ` +
      `bridged via Jinja namespace() (loop scope would drop plain set)`);
  void params;
  return { nsVars, prepend };
}

const BREAK_RAW: Partial<Record<LangId, { break?: string;
  continue?: string }>> = {
  liquid: { break: "{% break %}", continue: "{% continue %}" },
  blade: { break: "@break", continue: "@continue" },
  smarty: { break: "{break}", continue: "{continue}" },
  velocity: { break: "#break" },
  freemarker: { break: "<#break>" },
  ejs: { break: "<% break; %>", continue: "<% continue; %>" },
  erb: { break: "<% break %>", continue: "<% next %>" },
  razor: { break: "@{ break; }", continue: "@{ continue; }" },
  pug: { break: "- break", continue: "- continue" },
  haml: { break: "- break", continue: "- next" },
  slim: { break: "- break", continue: "- next" },
};

/** Statements -> template nodes with return-continuation: a return in a
 *  branch drops the continuation for that branch only (macro/fragment
 *  bodies have no return statement; the rest is nested into the paths
 *  that fall through). */
function stmtsToNodes(stmts: Stmt[], cc: CodeCtx,
                      cont: TplNode[] = []): TplNode[] {
  if (!stmts.length) return cont;
  if (--cc.budget.n < 0) {
    ccT2(cc, "template/fn-size",
      "return-continuation expansion exceeded the node budget; body truncated (refused)");
    return [commentNode("slop T2 fn-size: body truncated")];
  }
  const [st, ...rest] = stmts as [Stmt, ...Stmt[]];
  const lang = langOf(cc);
  const tail = () => stmtsToNodes(rest, cc, cont);
  const withTail = (nodes: TplNode[]) => [...nodes, ...tail()];
  switch (st.kind) {
    case "return": {
      if (cc.loopDepth > 0 && cc.returnMode !== "host")
        ccT2(cc, `${lang}/return-in-loop`,
          `return inside a loop has no ${cc.cfg.name} macro/fragment equivalent ` +
          `(no break-with-value); rendered in place (refused)`);
      if (cc.returnMode === "main") {
        if (st.value) {
          ccT1(cc, `${lang}/return-main`,
            "top-level return bridged as end of render body; value discarded");
          return discardNodes(st.value, cc);
        }
        return [];
      }
      if (!st.value) return [];
      if (cc.returnMode === "freemarker")
        return [rawNode("freemarker",
          `<#return ${exprStr(prepExpr(st.value, cc), cc.ctx)}>`)];
      if (cc.returnMode === "xslt")
        return [rawNode("xslt",
          `<xsl:sequence select="${exprStr(prepExpr(st.value, cc), cc.ctx)
            .replace(/"/g, "&quot;")}"/>`)];
      const inv = invocationNodes(st.value, cc);
      if (inv) return inv;
      return outputNodes(prepExpr(st.value, cc, true), false, cc);
    }
    case "let": {
      if (cc.nsVars.has(st.name)) {
        const init = st.init ? exprStr(prepExpr(st.init, cc), cc.ctx)
          : "none";
        return withTail([rawNode("jinja",
          `{% set ${cc.nsVars.get(st.name)} = namespace(value=${init}) %}`)]);
      }
      return withTail([{ kind: "set", name: st.name,
        expr: st.init ? prepExpr(st.init, cc) : { kind: "null" } }]);
    }
    case "assign": {
      if (st.target.kind === "name" && cc.nsVars.has(st.target.name)) {
        const ns = cc.nsVars.get(st.target.name)!;
        const value: Expr = st.op === "=" ? st.value
          : { kind: "binary", op: st.op.slice(0, -1),
              left: { kind: "name", name: st.target.name },
              right: st.value };
        return withTail([rawNode("jinja",
          `{% set ${ns}.value = ${exprStr(prepExpr(value, cc), cc.ctx)} %}`)]);
      }
      if (st.target.kind !== "name") {
        ccT2(cc, `${lang}/assign-target`,
          `assignment to ${describeExpr(st.target)} has no ${cc.cfg.name} ` +
          `equivalent (only plain names assign); comment-preserved`);
        return withTail([commentNode(
          `slop: ${describeExpr(st.target)} ${st.op} ${describeExpr(st.value)}`)]);
      }
      if (lang === "thymeleaf" && cc.loopDepth > 0) {
        ccT2(cc, "thymeleaf/loop-assign",
          `assignment to ${st.target.name} inside a loop has no Thymeleaf ` +
          `equivalent (th:with scope is the element subtree); comment-preserved`);
        return withTail([commentNode(
          `slop: ${st.target.name} ${st.op} ${describeExpr(st.value)}`)]);
      }
      if (lang === "xslt") {
        ccT2(cc, "xslt/assign",
          `reassignment of ${st.target.name} has no XSLT equivalent (variables are immutable); comment-preserved`);
        return withTail([commentNode(
          `slop: ${st.target.name} ${st.op} ${describeExpr(st.value)}`)]);
      }
      const value: Expr = st.op === "=" ? st.value
        : { kind: "binary", op: st.op.slice(0, -1),
            left: { kind: "name", name: st.target.name }, right: st.value };
      return withTail([{ kind: "set", name: st.target.name, assign: true,
        expr: prepExpr(value, cc) }]);
    }
    case "expr": {
      if (isPrintCall(st.expr)) {
        if (cc.inFn && cc.returnMode !== "render" &&
            cc.returnMode !== "main") {
          ccT2(cc, `${lang}/print-in-fn`,
            `print() inside a function cannot write to the ${cc.cfg.name} ` +
            `render buffer; comment-preserved (refused)`);
          return withTail([commentNode(
            `slop: print(${st.expr.args.map(describeExpr).join(", ")})`)]);
        }
        return withTail(printNodes(st.expr, cc));
      }
      const marker = st.expr.kind === "call" &&
        st.expr.callee.kind === "name" ? st.expr.callee.name : null;
      if (marker === "__class" || marker === "__interface" ||
          marker === "__enum") {
        const decl = markerDecl(st.expr as Extract<Expr,
          { kind: "call" }>, cc);
        return withTail(decl ? declToNodes(decl, cc) : []);
      }
      if (marker === "__using" || marker === "__awaitUsing") {
        ccT2(cc, `${lang}/using`,
          `using/dispose has no ${cc.cfg.name} equivalent in the subset; comment-preserved`);
        return withTail([commentNode(`slop: ${describeExpr(st.expr)}`)]);
      }
      if (st.expr.kind === "lambda" && st.expr.name)
        return withTail([{ kind: "set", name: st.expr.name,
          expr: prepExpr(st.expr, cc) }]);
      const inv = invocationNodes(st.expr, cc);
      if (inv) return withTail(inv);
      return withTail(discardNodes(st.expr, cc));
    }
    case "if": {
      const branches: { cond: Expr; body: TplNode[] }[] = [];
      let cur: Stmt = st;
      let elseBody: Stmt[] | undefined;
      const contNodes = tail();
      while (cur.kind === "if") {
        branches.push({ cond: prepExpr(cur.cond, cc),
          body: stmtsToNodes(cur.then, cc, contNodes) });
        if (cur.else?.length === 1 && cur.else[0]!.kind === "if")
          cur = cur.else[0]!;
        else { elseBody = cur.else; break; }
      }
      return [{ kind: "if", branches,
        else: elseBody ? stmtsToNodes(elseBody, cc, contNodes)
          : contNodes.length ? contNodes : undefined }];
    }
    case "while":
      return withTail([{ kind: "while", cond: prepExpr(st.cond, cc),
        body: stmtsToNodes(st.body,
          subCtx(cc, { loopDepth: cc.loopDepth + 1, loopKind: "while" })) }]);
    case "forRange": {
      const to: Expr = st.inclusive ? st.to
        : { kind: "binary", op: "-", left: st.to,
            right: { kind: "int", value: 1 } };
      return withTail([{ kind: "for", name: st.name,
        iter: prepExpr({ kind: "binary", op: "..",
          left: st.from, right: to }, cc),
        body: stmtsToNodes(st.body,
          subCtx(cc, { loopDepth: cc.loopDepth + 1, loopKind: "for" })) }]);
    }
    case "forEach": {
      if (st.async)
        ccT2(cc, `${lang}/async-for`,
          `async for has no ${cc.cfg.name} equivalent`);
      return withTail([{ kind: "for", name: st.name, keyName: st.keyName,
        iter: prepExpr(st.iter, cc),
        body: stmtsToNodes(st.body,
          subCtx(cc, { loopDepth: cc.loopDepth + 1, loopKind: "for" })) }]);
    }
    case "forC": {
      // simple counter pattern -> range for (definable everywhere for is)
      const init = st.init?.kind === "let" ? st.init : null;
      const step = st.step?.kind === "assign" &&
        st.step.target.kind === "name" ? st.step : null;
      if (init && step && st.cond?.kind === "binary" &&
          st.cond.left.kind === "name" &&
          st.cond.left.name === init.name &&
          step.target.kind === "name" && step.target.name === init.name &&
          (st.cond.op === "<" || st.cond.op === "<=") &&
          ((step.op === "+=" && step.value.kind === "int" &&
            step.value.value === 1) ||
           (step.op === "=" && step.value.kind === "binary" &&
            step.value.op === "+" &&
            step.value.right.kind === "int" &&
            step.value.right.value === 1))) {
        return stmtsToNodes([{ kind: "forRange", name: init.name,
          from: init.init ?? { kind: "int", value: 0 }, to: st.cond.right,
          inclusive: st.cond.op === "<=", body: st.body }, ...rest],
          cc, cont);
      }
      const nodes: TplNode[] = [];
      if (st.init) nodes.push(...stmtsToNodes([st.init], cc));
      nodes.push({ kind: "while",
        cond: st.cond ? prepExpr(st.cond, cc) : { kind: "bool", value: true },
        body: stmtsToNodes([...st.body, ...(st.step ? [st.step] : [])],
          subCtx(cc, { loopDepth: cc.loopDepth + 1, loopKind: "while" })) });
      return withTail(nodes);
    }
    case "try": {
      const catches = st.catches?.length ? st.catches
        : st.catchBody ? [{ name: st.catchName, type: st.catchType,
            body: st.catchBody }] : [];
      const catchTypeNote = () => {
        for (const c of catches) if (c.type)
          ccT1(cc, `${lang}/catch-type`,
            `catch type ${c.type} is not enforced in ${cc.cfg.name} (single catch clause)`);
      };
      const finallyNodes = st.finallyBody
        ? stmtsToNodes(st.finallyBody, cc) : [];
      const returnInTry = JSON.stringify(st.body)
        .includes('"kind":"return"');
      const finallyNote = () => {
        if (!st.finallyBody) return;
        if (returnInTry)
          ccT2(cc, `${lang}/finally`,
            `finally after a return in try has no ${cc.cfg.name} equivalent; finally emitted after the try (refused)`);
        else ccT1(cc, `${lang}/finally`,
          `finally bridged as statements after the ${cc.cfg.name} try construct`);
      };
      if (lang === "freemarker" || lang === "xslt") {
        catchTypeNote(); finallyNote();
        const open = lang === "freemarker" ? "<#attempt>" : "<xsl:try>";
        const mid = lang === "freemarker" ? "<#recover>" : "<xsl:catch>";
        const close = lang === "freemarker" ? "</#attempt>" : "</xsl:try>";
        const nodes: TplNode[] = [rawNode(lang, open),
          ...stmtsToNodes(st.body, cc), rawNode(lang, mid)];
        for (const c of catches) {
          if (c.name)
            nodes.push(lang === "freemarker"
              ? { kind: "set", name: c.name,
                  expr: { kind: "native", source: ".error",
                    lang: "freemarker" } }
              : rawNode("xslt",
                  `<xsl:variable name="${c.name}" select="$err:description"/>`));
          nodes.push(...stmtsToNodes(c.body, cc));
        }
        if (lang === "xslt") nodes.push(rawNode("xslt", "</xsl:catch>"));
        nodes.push(rawNode(lang, close), ...finallyNodes);
        return withTail(nodes);
      }
      if (lang === "ejs" || lang === "erb" || lang === "blade" ||
          lang === "razor") {
        catchTypeNote();
        const wrap = (code: string) => lang === "ejs" ? `<% ${code} %>`
          : lang === "erb" ? `<% ${code} %>`
          : lang === "blade" ? `@php ${code} @endphp`
          : code;
        const open = lang === "erb" ? "begin"
          : lang === "razor" ? "@try {" : "try {";
        const nodes: TplNode[] = [rawNode(lang, wrap(open)),
          ...stmtsToNodes(st.body, cc)];
        for (const c of catches) {
          const mid = lang === "erb"
            ? `rescue${c.name ? " => " + c.name : ""}`
            : lang === "blade"
              ? `} catch (Exception${c.name ? " $" + c.name : ""}) {`
              : lang === "razor"
                ? `} catch (Exception${c.name ? " " + c.name : ""}) {`
                : `} catch${c.name ? ` (${c.name})` : ""} {`;
          nodes.push(rawNode(lang, wrap(mid)),
            ...stmtsToNodes(c.body, cc));
        }
        if (st.finallyBody) {
          nodes.push(rawNode(lang, wrap(lang === "erb" ? "ensure"
            : "} finally {")), ...finallyNodes);
        }
        nodes.push(rawNode(lang, wrap(lang === "erb" ? "end" : "}")));
        return withTail(nodes);
      }
      ccT2(cc, `${lang}/try`,
        `try/catch has no ${cc.cfg.name} equivalent; body emitted, ` +
        `catch/finally comment-preserved (refused)`);
      const nodes: TplNode[] = [...stmtsToNodes(st.body, cc)];
      for (const c of catches)
        nodes.push(commentNode(
          `slop catch (${c.type ?? ""} ${c.name ?? ""}):\n${describeStmts(c.body)}`));
      if (st.finallyBody)
        nodes.push(commentNode(
          `slop finally:\n${describeStmts(st.finallyBody)}`));
      return withTail(nodes);
    }
    case "throw": {
      if (lang === "freemarker") {
        ccT1(cc, "freemarker/throw",
          "throw bridged as <#stop> (halts template processing)");
        return withTail([rawNode("freemarker",
          `<#stop${st.value
            ? ` ${exprStr(prepExpr(st.value, cc), cc.ctx)}` : ""}>`)]);
      }
      if (lang === "xslt") {
        ccT1(cc, "xslt/throw",
          "throw bridged as <xsl:message terminate=\"yes\">");
        return withTail([rawNode("xslt",
          `<xsl:message terminate="yes">${st.value
            ? `<xsl:value-of select="${exprStr(prepExpr(st.value, cc), cc.ctx).replace(/"/g, "&quot;")}"/>`
            : ""}</xsl:message>`)]);
      }
      const hostThrow: Partial<Record<LangId, string>> = {
        ejs: `<% throw ${st.value ? exprStr(prepExpr(st.value, cc), cc.ctx) : "new Error()"}; %>`,
        erb: `<% raise${st.value ? " " + exprStr(prepExpr(st.value, cc), cc.ctx) : ""} %>`,
        blade: `@php throw ${st.value ? exprStr(prepExpr(st.value, cc), cc.ctx) : "new Exception()"}; @endphp`,
        razor: `@{ throw ${st.value ? exprStr(prepExpr(st.value, cc), cc.ctx) : "new Exception()"}; }`,
        pug: `- throw ${st.value ? exprStr(prepExpr(st.value, cc), cc.ctx) : "new Error()"}`,
        haml: `- raise${st.value ? " " + exprStr(prepExpr(st.value, cc), cc.ctx) : ""}`,
        slim: `- raise${st.value ? " " + exprStr(prepExpr(st.value, cc), cc.ctx) : ""}`,
      };
      if (hostThrow[lang])
        return withTail([rawNode(lang, hostThrow[lang]!)]);
      ccT2(cc, `${lang}/throw`,
        `throw has no ${cc.cfg.name} equivalent; comment-preserved (refused)`);
      return withTail([commentNode(
        `slop: throw ${st.value ? describeExpr(st.value) : ""}`)]);
    }
    case "break": case "continue": {
      const raw = BREAK_RAW[lang]?.[st.kind];
      if (raw && !(lang === "erb" && st.kind === "continue" &&
          cc.loopKind === "while") &&
          !((lang === "haml" || lang === "slim") &&
            st.kind === "continue" && cc.loopKind === "while"))
        return withTail([rawNode(lang, raw)]);
      ccT2(cc, `${lang}/${st.kind}`,
        `${st.kind} has no ${cc.cfg.name} equivalent in the subset; comment-preserved (refused)`);
      return withTail([commentNode(`slop: ${st.kind}`)]);
    }
    case "comment":
      return withTail([commentNode(st.text)]);
    case "native":
      return withTail([rawNode(st.lang, st.source)]);
  }
}

/** Scope setup for a fn/_main body: shadow set, jinja namespaces,
 *  variadic renames; returns ctx + nodes to prepend. */
function bodyCtx(stmts: Stmt[], params: Param[], cc: CodeCtx,
                 over: Partial<CodeCtx>): { cc: CodeCtx; prepend: TplNode[] } {
  const shadow = new Set(cc.shadow);
  params.forEach((p) => shadow.add(p.name));
  collectShadow(stmts, shadow);
  const { nsVars, prepend } = jinjaNamespaces(stmts, params, cc);
  const renames = new Map<string, string>();
  for (const p of params) if (p.variadic) {
    if (langOf(cc) === "jinja" || langOf(cc) === "twig") {
      renames.set(p.name, "varargs");
      ccT1(cc, `${langOf(cc)}/variadic`,
        `variadic parameter ${p.name} bridged as ${cc.cfg.name} macro varargs`);
    } else if (langOf(cc) !== "freemarker" && !HOST[langOf(cc)])
      ccT2(cc, `${langOf(cc)}/variadic`,
        `variadic parameter ${p.name} has no ${cc.cfg.name} equivalent in the subset`);
  }
  const inner = subCtx(cc, { shadow, nsVars, renames, loopDepth: 0,
    state: { discard: false }, ...over });
  const prependNodes = prepend.map((v) => {
    const isParam = params.some((p) => p.name === v);
    return rawNode("jinja",
      `{% set __ns_${v} = namespace(value=${isParam ? v : "none"}) %}`);
  });
  return { cc: inner, prepend: prependNodes };
}

// ------------------------------------------------------- decl -> tpl nodes
const IDENT = /^[A-Za-z_$][\w$]*$/;
function declToNodes(d: Decl, cc: CodeCtx,
                     mainInfo?: { isLastMain: boolean;
                                  anyPrint: boolean }): TplNode[] {
  const lang = langOf(cc);
  switch (d.kind) {
    case "template": return [...d.nodes];
    case "comment": return [commentNode(d.text)];
    case "native": return [rawNode(d.lang, d.source)];
    case "doc": {
      ccT1(cc, "template/doc",
        `document bridged as literal HTML in ${cc.cfg.name} template ` +
        `(static content; no template logic added)`);
      const html = docBlocksToHtmlFragment(d.blocks, cc.losses);
      return html ? [{ kind: "text", text: html + "\n" }] : [];
    }
    case "alias":
      ccT1(cc, `${lang}/alias`,
        `type alias ${d.name} preserved as comment (types are not enforced in ${cc.cfg.name})`);
      return [commentNode(`slop: type ${d.name}`)];
    case "const": {
      if (!["astro", "vue", "ejs"].includes(lang))
        ccT1(cc, `${lang}/const`,
          `const ${d.name} bridged as template assignment (mutability not enforced)`);
      return [{ kind: "set", name: d.name, expr: prepExpr(d.value, cc) }];
    }
    case "enum": {
      ccT1(cc, `${lang}/enum`,
        `enum ${d.name} bridged as ordinal assignments ${d.name}_<Variant> ` +
        `(variant values were not in the IR; assumed 0-based ordinals)`);
      if (lang === "mustache" || lang === "handlebars")
        return [commentNode(
          `slop: enum ${d.name} { ${d.variants.join(", ")} }`)];
      return d.variants.map((v, i) => ({ kind: "set" as const,
        name: `${d.name}_${v}`, expr: { kind: "int", value: i } as Expr }));
    }
    case "struct": {
      if (HOST[lang]) {
        ccT1(cc, `${lang}/struct`,
          `struct ${d.name} bridged as host class with field constructor (types erased)`);
        return [wrapHost(cc, hostDeclLines(d, cc))];
      }
      ccT1(cc, `${lang}/struct`,
        `struct ${d.name} preserved as comment (type-only decl; ` +
        `construction via new refuses separately)`);
      return [commentNode(
        `slop: struct ${d.name} { ${d.fields.map((f) => f.name).join(", ")} }`)];
    }
    case "import": {
      if (SCRIPT_ENGINES.has(lang)) {
        ccT1(cc, `${lang}/import`,
          `import from ${JSON.stringify(d.source)} embedded in ${cc.cfg.name} ` +
          `script/frontmatter (module resolution is the host app's)`);
        const names = (d.names ?? []).map((n) =>
          d.aliases?.[n] ? `${n} as ${d.aliases[n]}` : n);
        const clause = d.namespace && d.alias ? `* as ${d.alias}`
          : names.length ? `{ ${names.join(", ")} }`
          : d.alias ?? "";
        return [wrapHost(cc, [
          `import ${clause ? clause + " from " : ""}${JSON.stringify(d.source)};`])];
      }
      ccT2(cc, `${lang}/import`,
        `import from ${JSON.stringify(d.source)} has no ${cc.cfg.name} equivalent; comment-preserved (refused)`);
      return [commentNode(
        `slop: import ${d.names?.join(", ") ?? d.alias ?? ""} from ${JSON.stringify(d.source)}`)];
    }
    case "class": {
      if (!IDENT.test(d.name)) {
        ccT2(cc, `${lang}/class-name`,
          `class name ${d.name} is not a valid ${cc.cfg.name} identifier; comment-preserved`);
        return [commentNode(`slop: class ${d.name}`)];
      }
      if (HOST[lang]) {
        ccT1(cc, `${lang}/class-embed`,
          `class ${d.name} embedded as host ${HOST[lang]} class in ${cc.cfg.name} ` +
          `(types erased${d.extends ? `; extends ${d.extends} carried verbatim` : ""}` +
          `${d.exported ? "; not exported from the template" : ""})`);
        return [wrapHost(cc, hostDeclLines(d, cc))];
      }
      ccT2(cc, `${lang}/class`,
        `class ${d.name} has no ${cc.cfg.name} equivalent (no definable ` +
        `object/method form); comment-preserved (refused)`);
      return [commentNode(
        `slop: class ${d.name}${d.extends ? ` extends ${d.extends}` : ""} {\n` +
        d.fields.map((f) => `  ${f.name}`).join("\n") +
        (d.fields.length ? "\n" : "") +
        d.methods.map((m) =>
          `  ${m.name}(${m.params.map((p) => p.name).join(", ")}) {\n` +
          `${describeStmts(m.body, "    ")}\n  }`).join("\n") + "\n}")];
    }
    case "fn": {
      if (d.name === "_main") {
        if (SCRIPT_ENGINES.has(lang)) {
          const shadow = new Set(cc.shadow);
          collectShadow(d.body, shadow);
          const inner = subCtx(cc, { shadow, inFn: false,
            nsVars: new Map(), renames: new Map(), loopDepth: 0 });
          const lines = hostStmts(d.body, inner, "", "main-script");
          const nodes: TplNode[] = lines.length
            ? [wrapHost(cc, lines)] : [];
          if (mainInfo?.isLastMain && mainInfo.anyPrint)
            nodes.push({ kind: "output", escaped: true,
              expr: { kind: "name", name: "__slop_out" } });
          return nodes;
        }
        const { cc: inner, prepend } = bodyCtx(d.body, [], cc,
          { inFn: false, returnMode: "main" });
        return [...prepend, ...stmtsToNodes(d.body, inner)];
      }
      if (!IDENT.test(d.name)) {
        ccT2(cc, `${lang}/fn-name`,
          `function name ${d.name} is not a valid ${cc.cfg.name} identifier; comment-preserved`);
        return [commentNode(
          `slop: fn ${d.name}(${d.params.map((p) => p.name).join(", ")}) {\n${describeStmts(d.body)}\n}`)];
      }
      const kind = FN_KIND[lang];
      if (kind === "none") {
        ccT2(cc, `${lang}/fn`,
          `function ${d.name} cannot be defined in ${cc.cfg.name} ` +
          `(no macro/function/host code); comment-preserved (refused)`);
        return [commentNode(
          `slop: fn ${d.name}(${d.params.map((p) => p.name).join(", ")}) {\n${describeStmts(d.body)}\n}`)];
      }
      if (HOST[lang]) {
        if (lang === "ejs" && d.async)
          ccT1(cc, "ejs/async-render",
            `async function ${d.name} in EJS requires compiling with async: true`);
        ccT1(cc, `${lang}/fn-embed`,
          `function ${d.name} embedded as host ${HOST[lang]} function in ` +
          `${cc.cfg.name} (types erased; return value preserved` +
          `${d.exported ? "; not exported from the template" : ""})`);
        return [wrapHost(cc, hostDeclLines(d, cc))];
      }
      if (d.async)
        ccT2(cc, `${lang}/async`,
          `async function ${d.name} has no ${cc.cfg.name} equivalent; emitted synchronous (refused)`);
      if (lang === "freemarker") {
        ccT1(cc, "freemarker/fn-embed",
          `function ${d.name} embedded as FreeMarker <#function> (return value preserved; types erased)`);
        const { cc: inner, prepend } = bodyCtx(d.body, d.params, cc,
          { inFn: true, returnMode: "freemarker" });
        const params = d.params.map((p) =>
          `${p.name}${p.variadic ? "..." : ""}${p.default
            ? `=${exprStr(prepExpr(p.default, inner), cc.ctx)}` : ""}`)
          .join(" ");
        return [rawNode("freemarker",
            `<#function ${d.name}${params ? " " + params : ""}>`),
          ...prepend, ...stmtsToNodes(d.body, inner),
          rawNode("freemarker", "</#function>")];
      }
      if (lang === "xslt") {
        ccT1(cc, "xslt/fn-embed",
          `function ${d.name} embedded as XSLT 2.0 xsl:function slop:${d.name} ` +
          `(return value preserved; types erased; stylesheet version bumped)`);
        const { cc: inner, prepend } = bodyCtx(d.body, d.params, cc,
          { inFn: true, returnMode: "xslt" });
        const params = d.params.map((p) =>
          `<xsl:param name="${p.name}"${p.default
            ? ` select="${exprStr(prepExpr(p.default, inner), cc.ctx).replace(/"/g, "&quot;")}"`
            : ""}/>`).join("");
        const bodyNodes = [...prepend, ...stmtsToNodes(d.body, inner)];
        // render body with the xslt node emitter, minus stylesheet wrap:
        // emitXslt wraps in match="/" template; strip that wrapper
        const wrapped = emitXslt(bodyNodes, cc.ctx);
        const innerXml = wrapped
          .replace(/^<xsl:stylesheet[^>]*><xsl:template match="\/">/, "")
          .replace(/<\/xsl:template>(<xsl:template[\s\S]*)?<\/xsl:stylesheet>$/, "");
        return [rawNode("xslt",
          `<xsl:function name="slop:${d.name}">${params}${innerXml}</xsl:function>`)];
      }
      // render-returning macro/fragment
      ccT1(cc, `${lang}/fn-embed`,
        `function ${d.name} bridged as ${cc.cfg.name} macro/fragment ` +
        `(return = rendered text, not a typed value; types erased` +
        `${d.exported ? "; not exported from the template" : ""})`);
      if (lang === "thymeleaf" && d.params.some((p) => p.default))
        ccT1(cc, "thymeleaf/macro-defaults",
          `macro parameter defaults for ${d.name} dropped (fragment parameters have none)`);
      const { cc: inner, prepend } = bodyCtx(d.body, d.params, cc,
        { inFn: true, returnMode: "render" });
      return [{ kind: "macro", name: d.name, params: d.params,
        body: [...prepend, ...stmtsToNodes(d.body, inner)] }];
    }
  }
}

/** Extract template nodes from a module; code decls embed per engine
 *  (declToNodes), the rest refuse/bridge loudly. */
function moduleNodes(module: Module, cfg: Cfg, losses: Losses): TplNode[] {
  const ctx = makeCtx(cfg, losses);
  const cc: CodeCtx = {
    cfg, losses, ctx, fns: new Map(), classes: new Set(),
    structs: new Set(), enums: new Map(), nsVars: new Map(), renames: new Map(),
    shadow: new Set(), inFn: false, loopDepth: 0, returnMode: "main",
    seen: new Set(), budget: { n: 4000 }, state: { discard: false },
  };
  ctx.code = cc;
  let hasTemplate = false;
  let hasDoc = false;
  let mainCount = 0;
  let anyPrint = false;
  for (const d of module.decls) {
    if (d.kind === "template") hasTemplate = true;
    if (d.kind === "doc") hasDoc = true;
    if (d.kind === "fn" && d.name === "_main") mainCount++;
    else if (d.kind === "fn")
      cc.fns.set(d.name, { params: d.params, kind: FN_KIND[cfg.id],
        async: d.async });
    if (d.kind === "class") cc.classes.add(d.name);
    if (d.kind === "struct") cc.structs.add(d.name);
    if (d.kind === "enum") cc.enums.set(d.name, d.variants);
    if (d.kind === "fn" && stmtsHavePrint(d.body)) anyPrint = true;
    if (d.kind === "class" &&
        d.methods.some((m) => stmtsHavePrint(m.body))) anyPrint = true;
  }
  const nodes: TplNode[] = [];
  if (SCRIPT_ENGINES.has(cfg.id) && anyPrint)
    nodes.push(wrapHost(cc, [`let __slop_out = "";`]));
  let mainSeen = 0;
  for (const d of module.decls) {
    if (d.kind === "native" && isTemplateMarker(d) && hasTemplate)
      continue;
    if (d.kind === "native" && isDocMarker(d) && hasDoc)
      continue;
    if (d.kind === "fn" && d.name === "_main") {
      mainSeen++;
      nodes.push(...declToNodes(d, cc,
        { isLastMain: mainSeen === mainCount, anyPrint }));
    } else nodes.push(...declToNodes(d, cc));
  }
  if (SCRIPT_ENGINES.has(cfg.id) && anyPrint && mainCount === 0)
    nodes.push({ kind: "output", escaped: true,
      expr: { kind: "name", name: "__slop_out" } });
  return nodes;
}

for (const cfg of CFGS) {
  definePreset({
    schema: "slop.preset/1",
    id: `lang/${cfg.id}`,
    name: cfg.name,
    extensions: cfg.extensions,
    semantics: cfg.semantics,
    lift(source) {
      const losses = new Losses();
      const nodes = normalizeNodes(LIFTERS[cfg.id](source, cfg, losses));
      return { module: { decls: templateDecls(nodes) }, losses };
    },
    emit(module) {
      const losses = new Losses();
      let nodes = moduleNodes(module, cfg, losses);
      if (!IMPORT_CAPABLE.has(cfg.id) || !BREAK_CAPABLE.has(cfg.id)) {
        // emitters without a macro namespace: import -> raw so their
        // raw case refuses T2 raw/import instead of dropping silently
        const gate = (ns: TplNode[]): TplNode[] => ns.map((n): TplNode => {
          if ((n.kind === "break" || n.kind === "continue") &&
              !BREAK_CAPABLE.has(cfg.id))
            return { kind: "raw", lang: n.kind, source: n.kind };
          if (n.kind === "import" && !IMPORT_CAPABLE.has(cfg.id))
            return { kind: "raw", lang: "import",
              source: `import '${n.path}'` +
                (n.alias ? ` as ${n.alias}` : "") +
                (n.names?.length
                  ? ` (${n.names.map((x) => x.name).join(", ")})` : "") };
          if (n.kind === "if")
            return { ...n,
              branches: n.branches.map((b) => ({ ...b, body: gate(b.body) })),
              else: n.else ? gate(n.else) : undefined };
          if ("body" in n && n.body)
            return { ...n, body: gate(n.body),
              ...("else" in n && n.else ? { else: gate(n.else) } : {}) } as TplNode;
          return n;
        });
        nodes = gate(nodes);
      }
      const code = EMITTERS[cfg.id](nodes, makeCtx(cfg, losses));
      return { code, losses };
    },
  });
}

export const TEMPLATE_LANGS = CFGS.map((c) => c.id);

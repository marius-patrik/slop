// Dart + Scala presets — brace languages sharing one lift/emit core
// (dart.ts / scala.ts are thin configs, cf. java.ts / csharp.ts).
//
// Semantics notes (the blocks in dart.ts/scala.ts are contracts):
// - Dart int is a signed 64-bit integer on native platforms and wraps on
//   overflow (compiled-to-JS targets differ; native is the declared model).
//   Scala Int/Long wrap (JVM). Both: intOverflow "wrap". Width is NOT in
//   the schema: Dart int = 64-bit, Scala Int = 32-bit (Long = 64-bit), so
//   overflow points differ across the pair even though both wrap.
// - Dart integer division is `~/`, which truncates toward zero; `/` is a
//   separate operator that always yields a double. IR `//` is integer
//   division, IR `/` is the source `/`. Declaring division "trunc" states
//   what integer division does; emitting IR `/` as Dart `/` therefore
//   carries a T1 (dart/float-division) because a truncating source's
//   int/int would become a double. Scala Int `/` truncates, Double `/`
//   is float — same spelling, so no such note there; IR `//` (floor in
//   Python) emitted as Scala `/` is T1 (scala/floor-div).
// - Dart % is Euclidean (result non-negative for positive divisor);
//   Scala % is truncating remainder. No schema field for modulo, so `%`
//   crossing either preset is reported T1 (<lang>/modulo), deduped.
// - Both: strict-bool conditions, null, UTF-16 strings (Dart String and
//   JVM String are UTF-16 code-unit sequences), Future-based async, GC.
//
// Native-only (T2, refused, never silent): Dart cascade `..`, Scala
// implicits/given/using + context bounds, macros/inline/quoted,
// Scala extension methods, opaque types, break/continue on
// emit (Scala has neither).
// Modelled: Dart async/await (Future), try/on/catch/finally both,
// Scala trait / Dart abstract class as interface-class, class decl
// emit (was silently dropped), enum variant values as consts.
// Bridged (T1): methods -> Class_method(self, ...) fns + struct fields,
// inheritance/implements dropped, named arguments positional-ised,
// annotations dropped, Set -> array, Option/Some -> value/null,
// xs.length -> len(xs), print/println -> print, index xs(i) on Scala emit.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { lex, Parser, type Tok } from "../parse";
import { definePreset, type LanguagePreset, type Semantics } from "../preset";
import { indent, isSpread, spreadArg, switchToIf } from "../emit";
import { declToMarker, enumValueDecls, isInterfaceClass } from "./megacook-shared";

export type Cfg = {
  lang: "dart" | "scala"; id: string; name: string;
  extensions: string[]; semantics: Semantics;
};

/** T1/T2 once per construct+message — repeated idioms would flood. */
function t1(losses: Losses, construct: string, message: string) {
  if (!losses.entries.some((e) => e.construct === construct && e.message === message))
    losses.t1(construct, message);
}
function t2(losses: Losses, construct: string, message: string) {
  if (!losses.entries.some((e) => e.construct === construct && e.message === message))
    losses.t2(construct, message);
}

const PLACEHOLDER = "\uE000"; // literal $ (Dart \$ / Scala $$ / raw strings)

function tokenText(p: Parser, from: number, to: number): string {
  return p.toks.slice(from, to)
    .map((t) => t.kind === "str" ? JSON.stringify(t.value) : t.value)
    .join(" ").replace(/\s+([.,;:)\]])/g, "$1").replace(/([(])\s+/g, "$1").trim();
}

function skipBalanced(p: Parser, open: string, close: string) {
  p.expect(open);
  let depth = 1;
  while (depth > 0 && !p.eof()) {
    const v = p.next().value;
    if (v === open) depth++;
    else if (v === close) depth--;
  }
}

/** Index of the token matching the opener at `at`, or -1. */
function matching(p: Parser, at: number): number {
  const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
  const stack: string[] = [];
  for (let i = at; i < p.toks.length; i++) {
    const v = p.toks[i]!.value;
    if (pairs[v]) stack.push(pairs[v]!);
    else if (v === stack[stack.length - 1]) {
      stack.pop();
      if (!stack.length) return i;
    } else if (["}", ")", "]"].includes(v)) return -1;
    if (p.toks[i]!.kind === "eof") return -1;
  }
  return -1;
}

// ------------------------------------------------------------- preprocess

/** Triple-quoted strings -> JSON-quoted; literal-$ escapes -> placeholder.
 *  String/comment aware so quotes inside comments survive untouched. */
function preprocess(src: string, cfg: Cfg): string {
  let out = "", i = 0;
  const rawPrefix = () => /(^|[^A-Za-z0-9_$])(r|raw)$/.test(out);
  while (i < src.length) {
    const c = src[i]!;
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") out += src[i++];
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      out += src.slice(i, stop); i = stop; continue;
    }
    if (c === '"' || c === "'") {
      const raw = rawPrefix();
      if (src.startsWith(c.repeat(3), i)) {
        const end = src.indexOf(c.repeat(3), i + 3);
        const stop = end < 0 ? src.length : end;
        let body = src.slice(i + 3, stop);
        if (raw) body = body.replaceAll("$", PLACEHOLDER);
        else if (cfg.lang === "dart") body = body.replaceAll("\\$", PLACEHOLDER);
        else body = body.replaceAll("$$", PLACEHOLDER);
        out += JSON.stringify(body);
        i = end < 0 ? src.length : end + 3;
        continue;
      }
      // ordinary string: copy, placeholder-ising literal-$ escapes
      out += c; i++;
      while (i < src.length && src[i] !== c && src[i] !== "\n") {
        if (raw && src[i] === "$") { out += PLACEHOLDER; i++; continue; }
        if (!raw && cfg.lang === "dart" && src[i] === "\\" && src[i + 1] === "$") {
          out += PLACEHOLDER; i += 2; continue;
        }
        if (!raw && cfg.lang === "scala" && src[i] === "$" && src[i + 1] === "$") {
          out += PLACEHOLDER; i += 2; continue;
        }
        if (src[i] === "\\" && i + 1 < src.length) { out += src[i] + src[i + 1]; i += 2; continue; }
        out += src[i++];
      }
      if (src[i] === c) { out += c; i++; }
      continue;
    }
    out += c; i++;
  }
  return out;
}

/** Merge multi-char operators the shared lexer does not know. Adjacency
 *  (span.end === next.span.start) is required so `a < -b` stays comparison. */
function mergeToks(raw: Tok[]): Tok[] {
  const out: Tok[] = [];
  const merges: [string, string, string][] = [
    ["~", "/", "~/"], ["?", "..", "?.."], ["<", "-", "<-"],
    ["<", ":", "<:"], [">", ":", ">:"], [":", "+", ":+"],
    ["+", ":", "+:"], ["=", ":=", "=:="],
  ];
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i]!, n = raw[i + 1], n2 = raw[i + 2];
    const adj = (a: Tok, b?: Tok) => !!b && a.span.end === b.span.start;
    if (t.value === "~" && n?.value === "/" && adj(t, n) && n2?.value === "=" && adj(n, n2)) {
      out.push({ ...t, value: "~/=", span: { ...t.span, end: n2.span.end } }); i += 2; continue;
    }
    if (t.value === "??" && n?.value === "=" && adj(t, n)) {
      out.push({ ...t, value: "??=", span: { ...t.span, end: n.span.end } }); i++; continue;
    }
    if (t.value === "::" && n?.value === ":" && adj(t, n)) {
      out.push({ ...t, value: ":::", span: { ...t.span, end: n.span.end } }); i++; continue;
    }
    const m = merges.find(([a, b]) => t.value === a && n?.value === b && adj(t, n));
    if (m) {
      out.push({ ...t, value: m[2], span: { ...t.span, end: n!.span.end } }); i++; continue;
    }
    out.push(t);
  }
  return out;
}

// ------------------------------------------------------------------ types

const DART_TYPES: Record<string, Type> = {
  int: T.int, double: T.float, bool: T.bool, String: T.string, void: T.void,
};
const SCALA_TYPES: Record<string, Type> = {
  Int: T.int, Long: T.int, Short: T.int, Byte: T.int, Double: T.float,
  Float: T.float, Boolean: T.bool, String: T.string, Unit: T.void,
  Char: T.string,
};

function parseType(p: DSParser): Type {
  const { cfg, losses } = p;
  const lang = cfg.lang;
  // parenthesised / tuple / fn type: (Int, String) => Boolean, (Int)
  if (p.is("(")) {
    const close = matching(p, p.pos);
    const after = close >= 0 ? p.toks[close + 1]?.value : undefined;
    if (after === "=>") {
      p.next();
      const params: Type[] = [];
      while (!p.is(")") && !p.eof()) {
        // named fn-type param `x: Int` — name dropped
        if (p.peek().kind === "ident" && p.peek(1).value === ":") { p.next(); p.next(); }
        params.push(parseType(p));
        if (!p.match(",")) break;
      }
      p.expect(")"); p.expect("=>");
      return { kind: "fn", params, ret: parseType(p) };
    }
    p.next();
    const inner = parseType(p);
    if (p.match(",")) { // tuple type
      const rest = [inner];
      while (!p.is(")") && !p.eof()) { rest.push(parseType(p)); if (!p.match(",")) break; }
      p.expect(")");
      t1(losses, `${lang}/tuple-type`, "tuple type bridged as array type");
      return T.array(rest[0]!);
    }
    p.expect(")");
    return suffixType(p, inner);
  }
  if (p.is("=>")) { // by-name parameter type => T (Scala)
    p.next();
    t1(losses, "scala/by-name", "by-name parameter bridged as plain parameter; re-evaluation not preserved");
    return parseType(p);
  }
  let name = p.next().value;
  if (name === "_") { t1(losses, `${lang}/wildcard-type`, "wildcard type bridged as any"); return T.any; }
  // qualified a.b.C (but not a.b where b starts a member in expr context —
  // parseType is only called in type position, so qualification is safe)
  while (p.is(".") && p.peek(1).kind === "ident") { p.next(); name += "." + p.next().value; }
  const base = name.split(".").pop()!;
  const genericArgs = (): Type[] => {
    const open = lang === "dart" ? "<" : "[";
    const close = lang === "dart" ? ">" : "]";
    if (!p.is(open)) return [];
    // Dart: `List<int>`; a `<` here in type position is generics.
    // Scala: `List[Int]`. But `Array[String]` param of main etc.
    p.next();
    const args = [parseType(p)];
    while (p.match(",")) args.push(parseType(p));
    p.expect(close);
    return args;
  };
  let t: Type;
  const table = lang === "dart" ? DART_TYPES : SCALA_TYPES;
  if (base === "List" || base === "Seq" || base === "Vector" ||
      base === "ArrayBuffer" || base === "ListBuffer" || base === "Iterable" && lang === "scala") {
    const args = genericArgs();
    if (base !== "List")
      t1(losses, `${lang}/collection-type`, `${base} bridged as array/List; collection kind not preserved`);
    t = T.array(args[0] ?? T.any);
  } else if (base === "Array") {
    // kept named so Scala main(args: Array[String]) round-trips;
    // Dart emit maps it to List<...>
    const args = genericArgs();
    t = T.named("Array", args.length ? args : [T.any]);
  } else if (base === "Map" || base === "HashMap") {
    const args = genericArgs();
    t = T.map(args[0] ?? T.string, args[1] ?? T.any);
  } else if (base === "Set" || base === "HashSet") {
    const args = genericArgs();
    t1(losses, `${lang}/set`, "Set bridged as array; uniqueness semantics lost");
    t = T.array(args[0] ?? T.any);
  } else if (base === "Option" && lang === "scala") {
    const args = genericArgs();
    t = T.option(args[0] ?? T.any);
  } else if (base === "dynamic" || base === "Object" || base === "Any" ||
             base === "AnyRef" || base === "AnyVal") {
    t1(losses, `${lang}/any`, `${base} has no exact equivalent in typed targets`);
    t = T.any;
  } else if (base === "num") {
    t1(losses, "dart/num", "num (int-or-double) bridged as float");
    t = T.float;
  } else if (base === "Never" || base === "Nothing") {
    t1(losses, `${lang}/never`, `${base} bridged as void`);
    t = T.void;
  } else if (table[base] && name === base) {
    t = table[base]!;
    if (base === "Char") t1(losses, "scala/char", "Char bridged as string");
    if (base === "Short" || base === "Byte" || base === "Float")
      t1(losses, `scala/narrow-type`, `${base} bridged as ${t.kind}; width/precision not preserved`);
  } else {
    const args = genericArgs();
    t = args.length ? T.named(name, args) : T.named(name);
  }
  // Dart function type: Ret Function(Params) / Function(Params)
  if (lang === "dart" && p.is("Function") && p.peek(1).value === "(") {
    p.next();
    return suffixType(p, { kind: "fn", params: parseFnTypeParams(p), ret: t });
  }
  if (lang === "dart" && base === "Function" && p.is("(")) {
    return suffixType(p, { kind: "fn", params: parseFnTypeParams(p), ret: T.any });
  }
  // Scala function type: A => B (single-arg, unparenthesised)
  if (lang === "scala" && p.is("=>")) {
    p.next();
    return { kind: "fn", params: [t], ret: parseType(p) };
  }
  return suffixType(p, t);
}

/** Dart Function-type params: type-only or Type name, named groups dropped. */
function parseFnTypeParams(p: DSParser): Type[] {
  p.expect("(");
  const params: Type[] = [];
  while (!p.is(")") && !p.eof()) {
    if (p.is("{") || p.is("[")) {
      const close = p.is("{") ? "}" : "]";
      p.next();
      t1(p.losses, "dart/named-param", "named parameters in function type bridged as positional");
      while (!p.is(close) && !p.eof()) {
        if (p.is("required")) p.next();
        params.push(parseType(p));
        if (p.peek().kind === "ident" && !KEYWORDS.has(p.peek().value)) p.next();
        if (!p.match(",")) break;
      }
      p.expect(close);
    } else {
      params.push(parseType(p));
      if (p.peek().kind === "ident" && !KEYWORDS.has(p.peek().value)) p.next();
    }
    if (!p.match(",")) break;
  }
  p.expect(")");
  return params;
}

function suffixType(p: DSParser, t: Type): Type {
  const { cfg, losses } = p;
  for (;;) {
    if (cfg.lang === "dart" && p.is("?") && p.peek(1).value !== ".") {
      // nullable T? — but `int? x` vs ternary; type position, so nullable.
      // Guard: next token must be able to follow a type.
      const after = p.peek(1);
      if (after.kind === "ident" || [")", ",", ";", "=", "]", ">", "}", "{"].includes(after.value)) {
        p.next();
        t = t.kind === "option" ? t : T.option(t);
        continue;
      }
      return t;
    }
    if (p.is("*") && cfg.lang === "scala") { // repeated param T*
      p.next();
      t1(losses, "scala/repeated-param", "repeated parameter bridged as array");
      return T.array(t);
    }
    if (p.is("|")) { // union (Scala 3 / Dart has none)
      p.next();
      const other = parseType(p);
      if (other.kind === "void" || (other.kind === "named" && other.name === "Null"))
        t = T.option(t);
      else {
        t1(losses, `${cfg.lang}/union-type`, "union type bridged as any");
        t = T.any;
      }
      continue;
    }
    if (p.is("&") && cfg.lang === "scala") {
      p.next(); parseType(p);
      t1(losses, "scala/intersection-type", "intersection type bridged as first component");
      continue;
    }
    return t;
  }
}

function typeStr(cfg: Cfg, losses: Losses, t?: Type): string {
  const dart = cfg.lang === "dart";
  if (!t) return dart ? "dynamic" : "Any";
  switch (t.kind) {
    case "int": return dart ? "int" : "Int";
    case "float": return dart ? "double" : "Double";
    case "bool": return dart ? "bool" : "Boolean";
    case "string": return "String";
    case "void": return dart ? "void" : "Unit";
    case "any": return dart ? "dynamic" : "Any";
    case "array": return dart ? `List<${typeStr(cfg, losses, t.of)}>` : `List[${typeStr(cfg, losses, t.of)}]`;
    case "map":
      return dart
        ? `Map<${typeStr(cfg, losses, t.key)}, ${typeStr(cfg, losses, t.value)}>`
        : `Map[${typeStr(cfg, losses, t.key)}, ${typeStr(cfg, losses, t.value)}]`;
    case "option": {
      const inner = typeStr(cfg, losses, t.of);
      if (dart) return t.of.kind === "option" ? inner : `${inner}?`;
      return `Option[${inner}]`;
    }
    case "named": {
      let name = t.name;
      if (name === "Promise") {
        name = "Future";
        t1(losses, `${cfg.lang}/promise-type`, "Promise type emitted as Future");
      }
      if (name === "Array" && dart && t.args?.length)
        return `List<${typeStr(cfg, losses, t.args[0]!)}>`;
      if (!t.args?.length) return name;
      const args = t.args.map((a) => typeStr(cfg, losses, a)).join(", ");
      return dart ? `${name}<${args}>` : `${name}[${args}]`;
    }
    case "fn": {
      const params = t.params.map((x) => typeStr(cfg, losses, x)).join(", ");
      return dart
        ? `${typeStr(cfg, losses, t.ret)} Function(${params})`
        : `(${params}) => ${typeStr(cfg, losses, t.ret)}`;
    }
  }
}

// ----------------------------------------------------------------- parser

const KEYWORDS = new Set([
  "if", "else", "while", "for", "return", "break", "continue", "class",
  "enum", "import", "export", "try", "catch", "finally", "switch", "case",
  "throw", "new", "const", "final", "var", "val", "def", "object", "trait",
  "extends", "with", "implements", "mixin", "extension", "typedef", "type",
  "given", "implicit", "using", "match", "yield", "await", "async", "do",
  "then", "in", "is", "as", "true", "false", "null", "this", "super",
  "sealed", "abstract", "static", "late", "lazy", "inline", "opaque",
  "private", "protected", "public", "override", "get", "set", "factory",
  "operator", "external", "covariant", "required", "part", "library",
  "package", "derives", "end", "macro", "quote",
]);


let phSeq = 0;
/** Scala placeholder lambda: `_ * 2` / `_.length` / `_ + _` in an argument
 *  or initializer -> lambda with one param per `_` occurrence. */
function wrapPlaceholder(e: Expr, losses: Losses): Expr {
  let count = 0;
  const has = (n: unknown): boolean => {
    if (Array.isArray(n)) return n.some(has);
    if (!n || typeof n !== "object") return false;
    const o = n as Record<string, unknown>;
    if (o.kind === "lambda") return false;
    if (o.kind === "name" && o.name === "_") return true;
    return Object.values(o).some(has);
  };
  if (!has(e)) return e;
  const rename = (n: unknown): unknown => {
    if (Array.isArray(n)) return n.map(rename);
    if (!n || typeof n !== "object") return n;
    const o = { ...(n as Record<string, unknown>) };
    if (o.kind === "lambda") return o;
    if (o.kind === "name" && o.name === "_") return { kind: "name", name: `__ph${count++}` };
    for (const k of Object.keys(o)) o[k] = rename(o[k]);
    return o;
  };
  const body = rename(e) as Expr;
  t1(losses, "scala/placeholder", "placeholder lambda _ lowered to explicit lambda");
  return { kind: "lambda",
    params: Array.from({ length: count }, (_, i) => ({ name: `__ph${i}` })), body };
}

class DSParser extends Parser {
  curryOk = false;
  constructor(toks: Tok[], public cfg: Cfg, public losses: Losses) {
    super(toks, cfg.lang);
    this.keywords = {
      true: { kind: "bool", value: true },
      false: { kind: "bool", value: false },
      null: { kind: "null" },
      ...(cfg.lang === "scala" ? { None: { kind: "null" } as Expr } : {}),
    };
    if (cfg.lang === "scala") this.postfixSameLine = true;
    this.primaryHook = (pp) => (pp as DSParser).primary();
  }
  // this.lang (Parser) === cfg.lang, set via super(toks, cfg.lang)
  prevLine() { return this.toks[Math.max(0, this.pos - 1)]!.span.line; }
  sameLine(t: Tok) { return t.span.line === this.prevLine(); }

  override parseUnary(): Expr {
    const t = this.peek();
    if (t.value === "await") {
      this.next();
      t1(this.losses, `${this.lang}/await`,
        this.lang === "dart"
          ? "await lifted as IR await; Future scheduling not in IR"
          : "await bridged as IR await; Scala has no await keyword (Await.result on emit)");
      return { kind: "await", expr: this.parseUnary() };
    }
    if (t.value === "++" || t.value === "--") {
      this.next();
      const target = this.parseUnary();
      return { kind: "binary", op: t.value === "++" ? "+=" : "-=", left: target, right: { kind: "int", value: 1 } };
    }
    return super.parseUnary();
  }

  override parseMul(): Expr {
    // shared mul level + Dart ~/ (truncating division -> IR //)
    let l = this.parsePow();
    for (;;) {
      const v = this.peek().value;
      if (!["*", "/", "%", "//", "~/"].includes(v)) return l;
      this.next();
      const r = this.parsePow();
      l = { kind: "binary", op: v === "~/" ? "//" : v, left: l, right: r };
    }
  }

  /** Shared precedence + the operators it lacks: ??, ternary, cascade,
   *  bitwise/shift, Scala :: / -> / ++ / :+ / until / to / infix calls,
   *  Dart is/as, Scala match. */
  override parseExpr(): Expr {
    let l = super.parseExpr();
    for (;;) {
      const v = this.peek().value;
      if (v === "??") {
        this.next();
        l = { kind: "binary", op: "??", left: l, right: this.parseExpr() };
      } else if (v === "?" && this.lang === "dart") {
        this.next();
        const then = this.parseExpr();
        this.expect(":");
        const els = this.parseExpr();
        l = { kind: "ternary", cond: l, then, else: els };
      } else if (v === ".." || v === "?..") {
        // Dart cascade: a..b()..c = 1 — native-only, base kept for allowLossy
        t2(this.losses, "dart/cascade", "cascade notation .. is native-only");
        while (this.is("..") || this.is("?..")) {
          this.next();
          if (this.is("[")) { this.next(); this.parseExpr(); this.expect("]"); }
          else this.ident();
          if (this.is("(")) this.parseCallArgs();
          if (["=", "+=", "-=", "*=", "/="].includes(this.peek().value)) {
            this.next(); this.parseExpr();
          }
        }
      } else if (["&", "|", "^", "<<", ">>"].includes(v)) {
        this.next();
        l = { kind: "binary", op: v, left: l, right: super.parseExpr() };
      } else if (v === "::" || v === ":::") {
        this.next();
        if (v === ":::") t1(this.losses, "scala/list-concat", "::: bridged as :: cons");
        l = { kind: "binary", op: "::", left: l, right: this.parseExpr() };
      } else if (v === "->") {
        this.next();
        l = { kind: "binary", op: "->", left: l, right: super.parseExpr() };
      } else if (v === "++" && this.lang === "scala" && this.sameLine(this.peek())) {
        this.next();
        t1(this.losses, "scala/concat", "++ concatenation bridged as +");
        l = { kind: "binary", op: "+", left: l, right: super.parseExpr() };
      } else if ((v === ":+" || v === "+:") && this.lang === "scala") {
        this.next();
        t1(this.losses, "scala/append", `${v} bridged as + with a one-element list`);
        const r = super.parseExpr();
        l = v === ":+"
          ? { kind: "binary", op: "+", left: l, right: { kind: "array", items: [r] } }
          : { kind: "binary", op: "+", left: { kind: "array", items: [l] }, right: r };
      } else if (v === "is" && this.lang === "dart") {
        this.next();
        const neg = this.match("!");
        const ty = parseType(this);
        t1(this.losses, "dart/is", "type test bridged as is; promotion not preserved");
        const test: Expr = { kind: "binary", op: "is", left: l, right: { kind: "name", name: typeName(this.cfg, ty) } };
        l = neg ? { kind: "unary", op: "!", expr: test } : test;
      } else if (v === "as" && this.lang === "dart") {
        this.next();
        const ty = parseType(this);
        t1(this.losses, "dart/as", "cast bridged as as; checked-cast semantics not preserved");
        l = { kind: "binary", op: "as", left: l, right: { kind: "name", name: typeName(this.cfg, ty) } };
      } else if (v === "match" && this.lang === "scala") {
        this.next();
        l = parseScalaMatch(this, l);
      } else if (this.lang === "scala" && this.peek().kind === "ident" &&
                 this.sameLine(this.peek()) &&
                 (v === "until" || v === "to") &&
                 this.peek(1).span.line === this.peek().span.line) {
        const inclusive = v === "to";
        this.next();
        const to = super.parseExpr();
        l = { kind: "call", callee: { kind: "name", name: "range" },
              args: [l, inclusive ? { kind: "binary", op: "+", left: to, right: { kind: "int", value: 1 } } : to] };
      } else if (this.lang === "scala" && this.peek().kind === "ident" &&
                 !KEYWORDS.has(v) && this.sameLine(this.peek()) &&
                 this.peek(1).span.line === this.peek().span.line &&
                 (this.peek(1).kind === "num" || this.peek(1).kind === "str" ||
                  this.peek(1).kind === "ident" && !KEYWORDS.has(this.peek(1).value) ||
                  ["(", "[", "-", "!"].includes(this.peek(1).value))) {
        // infix method call: xs contains x  ->  xs.contains(x)
        const method = this.next().value;
        t1(this.losses, "scala/infix", `infix call ${method} bridged as member call`);
        l = { kind: "call", callee: { kind: "member", object: l, name: method },
              args: [super.parseExpr()] };
      } else return l;
    }
  }

  parseCallArgs(): Expr[] {
    this.expect("(");
    const args: Expr[] = [];
    while (!this.is(")") && !this.eof()) {
      if (this.is("...")) {
        this.next();
        t1(this.losses, `${this.lang}/spread`, "spread argument bridged as spread call argument");
        args.push({ kind: "call", callee: { kind: "name", name: "__spread" },
          args: [this.parseExpr()] });
      } else if (this.peek().kind === "ident" && !KEYWORDS.has(this.peek().value) &&
                 ((this.lang === "dart" && this.peek(1).value === ":") ||
                  (this.lang === "scala" && this.peek(1).value === "="))) {
        const name = this.next().value;
        this.next(); // : or =
        t1(this.losses, `${this.lang}/named-arg`, `named argument ${name} positional-ised; name not in IR`);
        args.push(this.parseExpr());
      } else {
        const arg = this.parseExpr();
        if (this.is(":") && this.peek(1).value === "_" && this.peek(2).value === "*") {
          this.next(); this.next(); this.next(); // Scala xs: _*
          t1(this.losses, "scala/spread", "repeated-argument spread : _* bridged as spread call argument");
          args.push({ kind: "call", callee: { kind: "name", name: "__spread" }, args: [arg] });
        } else args.push(wrapPlaceholder(arg, this.losses));
      }
      if (!this.match(",")) break;
    }
    this.expect(")");
    return args;
  }

  override parsePostfix(): Expr {
    let e = this.parsePrimary();
    for (;;) {
      const t = this.peek();
      if (t.value === "(" && !(this.postfixSameLine && !this.sameLine(t))) {
        e = { kind: "call", callee: e, args: this.parseCallArgs() };
        // Scala trailing lambda: f(x) { y => ... }
        if (this.lang === "scala" && this.is("{") && this.sameLine(this.peek()) &&
            this.looksLikeLambdaBrace()) {
          const lam = this.parseBraceLambda();
          e = { kind: "call", callee: e, args: [...(e as Extract<Expr, { kind: "call" }>).args, lam] };
        }
      } else if (t.value === "." || t.value === "?.") {
        if (t.value === "?.")
          t1(this.losses, `${this.lang}/null-aware`, "null-aware ?. bridged as plain member access");
        this.next();
        // Scala isInstanceOf[T] / asInstanceOf[T]
        if (this.lang === "scala" && (this.is("isInstanceOf") || this.is("asInstanceOf")) &&
            this.peek(1).value === "[") {
          const isTest = this.next().value === "isInstanceOf";
          this.expect("[");
          const ty = parseType(this);
          this.expect("]");
          t1(this.losses, isTest ? "scala/is" : "scala/as",
            `${isTest ? "isInstanceOf" : "asInstanceOf"} bridged as ${isTest ? "is" : "as"}`);
          e = { kind: "binary", op: isTest ? "is" : "as", left: e, right: { kind: "name", name: typeName(this.cfg, ty) } };
          continue;
        }
        e = { kind: "member", object: e, name: this.ident() };
        // generic call: f<int>(...) Dart / f[Int](...) Scala — type args dropped
        const open = this.lang === "dart" ? "<" : "[";
        if (this.is(open) && this.genericCallAhead()) {
          this.skipGenericArgs();
          t1(this.losses, `${this.lang}/generics`, "explicit type arguments dropped");
        }
        if (this.lang === "scala" && this.is("{") && this.sameLine(this.peek()) &&
            this.looksLikeLambdaBrace()) {
          const lam = this.parseBraceLambda();
          e = { kind: "call", callee: e, args: [lam] };
        }
      } else if (t.value === "[") {
        // Scala f[Int](args): type args then call — not indexing
        if (this.lang === "scala" && this.genericCallAhead()) {
          this.skipGenericArgs();
          t1(this.losses, "scala/generics", "explicit type arguments dropped");
          continue;
        }
        this.next();
        const idx = this.parseExpr();
        this.expect("]");
        e = { kind: "index", object: e, index: idx };
      } else if (t.value === "<" && this.lang === "dart" && this.genericCallAhead()) {
        this.skipGenericArgs();
        t1(this.losses, "dart/generics", "explicit type arguments dropped");
      } else if (t.value === "!" && this.lang === "dart" &&
                 t.span.start === this.toks[this.pos - 1]!.span.end &&
                 this.peek(1).value !== "=") {
        this.next(); // null assertion x!
        t1(this.losses, "dart/null-assert", "null assertion ! dropped");
      } else if (t.value === "++" || t.value === "--") {
        // Scala ++ is concat when an operand follows on the same line
        if (this.lang === "scala" && t.value === "++" && this.sameLine(t) &&
            this.peek(1).span.line === t.span.line &&
            (this.peek(1).kind === "ident" || this.peek(1).kind === "num" ||
             ["(", "[", '"'].includes(this.peek(1).value))) return e;
        this.next();
        e = { kind: "binary", op: t.value === "++" ? "+=" : "-=", left: e, right: { kind: "int", value: 1 } };
      } else return e;
    }
  }

  /** `<T, U>(` / `[T](` ahead — generic call, not comparison/index. */
  genericCallAhead(): boolean {
    const open = this.lang === "dart" ? "<" : "[";
    const close = this.lang === "dart" ? ">" : "]";
    if (!this.is(open)) return false;
    let depth = 0;
    for (let i = this.pos; i < this.toks.length; i++) {
      const v = this.toks[i]!.value;
      if (v === open) depth++;
      else if (v === close) {
        depth--;
        if (depth === 0) return this.toks[i + 1]?.value === "(";
      } else if ([";", "{", "}", "="].includes(v) && depth === 1 && open === "<") return false;
      if (this.toks[i]!.kind === "eof") return false;
    }
    return false;
  }
  skipGenericArgs() {
    const open = this.lang === "dart" ? "<" : "[";
    const close = this.lang === "dart" ? ">" : "]";
    this.expect(open);
    let depth = 1;
    while (depth > 0 && !this.eof()) {
      const v = this.next().value;
      if (v === open) depth++;
      else if (v === close) depth--;
    }
  }

  /** `{ x => ... }` / `{ (x: Int) => ... }` vs a plain block. */
  looksLikeLambdaBrace(): boolean {
    if (!this.is("{")) return false;
    let depth = 0;
    for (let i = this.pos; i < this.toks.length; i++) {
      const v = this.toks[i]!.value;
      if (v === "{" || v === "(" || v === "[") depth++;
      else if (v === "}" || v === ")" || v === "]") { depth--; if (depth === 0) return false; }
      else if (depth === 1 && v === "=>") return true;
      else if (depth === 1 && v === ";") return false;
      if (this.toks[i]!.kind === "eof") return false;
    }
    return false;
  }
  parseBraceLambda(): Expr {
    this.expect("{");
    const params = this.is("(") ? parseParams(this) : [{ name: this.ident() }];
    // additional bare params x, y => ...
    while (this.match(",")) params.push({ name: this.ident() });
    this.expect("=>");
    const body = parseBlockStmts(this);
    this.expect("}");
    return lambdaOf(params, body, true);
  }

  primary(): Expr | null {
    const t = this.peek();
    const lang = this.lang;
    // string literal: Dart interpolates plain strings; Scala needs s/f
    if (t.kind === "str") {
      this.next();
      return lang === "dart" ? interpFromString(this, t.value) : { kind: "string", value: t.value };
    }
    if (t.kind === "interp") return null; // backtick template — shared parser
    // prefixed strings: Dart r'...', Scala s"..."/f"..."/raw"..."
    if (t.kind === "ident" && this.peek(1).kind === "str" &&
        t.span.end === this.peek(1).span.start) {
      const prefix = t.value;
      if ((lang === "dart" && prefix === "r") ||
          (lang === "scala" && ["s", "f", "raw"].includes(prefix))) {
        this.next();
        const s = this.next().value;
        if (prefix === "r" || prefix === "raw") return { kind: "string", value: s };
        if (prefix === "f")
          t1(this.losses, "scala/f-string", "f-string format specifiers dropped");
        return interpFromString(this, s, prefix === "f");
      }
    }
    if (t.value === "throw") {
      this.next();
      return { kind: "call", callee: { kind: "name", name: "throw" }, args: [this.parseExpr()] };
    }
    if (t.value === "yield") {
      this.next(); this.match("*");
      t1(this.losses, `${lang}/yield`, "yield lowered to yield() call; generator semantics not in IR");
      const v = this.sameLine(this.peek()) && !this.is(";") && !this.is("}")
        ? this.parseExpr() : { kind: "null" } as Expr;
      return { kind: "call", callee: { kind: "name", name: "yield" }, args: [v] };
    }
    if (t.value === "new" || (lang === "dart" && t.value === "const" && this.peek(1).kind === "ident")) {
      // constructor: new Point(...) / const Point(...) -> call Point(...)
      const kw = this.next().value;
      if (kw === "const") t1(this.losses, "dart/const-constructor", "const constructor bridged as plain call; canonicalisation lost");
      const callee = this.parsePostfix();
      return callee;
    }
    if (lang === "scala" && t.value === "if") return this.parseIfExpr();
    if (lang === "dart" && t.value === "switch") return parseDartSwitchExpr(this);
    if (lang === "scala" && t.value === "for" &&
        (this.peek(1).value === "(" || this.peek(1).value === "{")) {
      this.next();
      const steps = parseScalaGenerators(this);
      if (this.match("yield")) return scalaForYield(this, steps, this.parseExpr());
      const body = parseBody(this);
      return { kind: "call", callee: { kind: "lambda", params: [],
        body: scalaForStmt(this, steps, body) }, args: [] };
    }
    if (lang === "scala" && t.value === "match") {
      const from = this.pos;
      this.next();
      if (this.is("{")) skipBalanced(this, "{", "}");
      t2(this.losses, "scala/match", "partial-function match without subject is native-only");
      return { kind: "native", source: tokenText(this, from, this.pos), lang };
    }
    if (t.value === "try") {
      const stmt = parseTryStmt(this);
      // try as expression: last expr of each branch becomes the value
      const valify = (ss: Stmt[]): Stmt[] => {
        const last = ss[ss.length - 1];
        return last?.kind === "expr"
          ? [...ss.slice(0, -1), { kind: "return", value: last.expr }] : ss;
      };
      const wrapped: Stmt = { ...stmt, body: valify(stmt.body),
        catchBody: stmt.catchBody ? valify(stmt.catchBody) : undefined,
        catches: stmt.catches?.map((c) => ({ ...c, body: valify(c.body) })) };
      t1(this.losses, `${lang}/try-expr`, "try expression bridged as immediately-invoked lambda");
      return { kind: "call", callee: { kind: "lambda", params: [], body: [wrapped] }, args: [] };
    }
    if (lang === "scala" && t.value === "_" &&
        (this.peek(1).value !== "." )) {
      this.next();
      return { kind: "name", name: "_" };
    }
    if (lang === "dart" && t.value === "#" && this.peek(1).kind === "ident") {
      this.next();
      const name = this.next().value;
      t1(this.losses, "dart/symbol", "symbol literal bridged as string");
      return { kind: "string", value: name };
    }
    if (lang === "scala" && t.value === "$" && this.is("{")) { /* quoted, below */ }
    if (t.value === "$" || (lang === "scala" && t.value === "'" && this.peek(1).value === "{")) {
      const from = this.pos;
      this.next();
      if (this.is("{")) skipBalanced(this, "{", "}");
      t2(this.losses, `${lang}/quoted`, "quoted/macro expression is native-only");
      return { kind: "native", source: tokenText(this, from, this.pos), lang };
    }
    // typed collection literal: <int>[...] / <String, int>{...} (Dart)
    if (lang === "dart" && t.value === "<") {
      const save = this.pos, mark = this.losses.entries.length;
      try {
        this.skipGenericArgs();
        if (this.is("[") || this.is("{")) {
          t1(this.losses, "dart/typed-literal", "explicit collection type arguments dropped");
          return this.primary();
        }
        throw new Error("not a literal");
      } catch { this.pos = save; this.losses.entries.length = mark; return null; }
    }
    if (t.value === "[") return this.parseArrayLit();
    if (t.value === "{") {
      if (lang === "dart") return this.parseBraceLit();
      if (this.looksLikeLambdaBrace()) return this.parseBraceLambda();
      // Scala block expression { stmts; expr }
      this.next();
      const body = parseBlockStmts(this);
      this.expect("}");
      if (body.length === 1 && body[0]!.kind === "expr") return body[0]!.expr;
      if (!body.length) return { kind: "null" };
      t1(this.losses, "scala/block-expr", "block expression bridged as immediately-invoked lambda");
      return { kind: "call", callee: { kind: "lambda", params: [], body }, args: [] };
    }
    if (t.value === "(") {
      // lambda: (params) => expr | (params) { body } (Dart)
      const close = matching(this, this.pos);
      const after = close >= 0 ? this.toks[close + 1]?.value : undefined;
      const after2 = close >= 0 ? this.toks[close + 2]?.value : undefined;
      if (after === "=>" || (lang === "dart" && after === "{") ||
          (lang === "dart" && (after === "async" || after === "sync") && after2 === "*")) {
        const params = parseParams(this);
        let isAsync = false;
        if (this.is("async") || this.is("sync")) {
          isAsync = this.is("async");
          this.next();
          if (this.match("*"))
            t1(this.losses, "dart/generator", "generator function lowered to plain function; yield lowered to yield() call");
          else if (isAsync)
            t1(this.losses, "dart/async", "async lambda lifted as IR async lambda");
        }
        if (this.match("=>"))
          return { kind: "lambda", params, body: this.parseExpr(), async: isAsync || undefined };
        this.expect("{");
        const body = parseBlockStmts(this);
        this.expect("}");
        const lam = lambdaOf(params, body, lang === "scala");
        return isAsync ? { ...lam, async: true } : lam;
      }
      // record / tuple literal: (1, "a") / (x: 1, y: 2)
      const save = this.pos, mark = this.losses.entries.length;
      try {
        this.next();
        if (this.is(")")) { this.next(); return { kind: "null" }; } // unit ()
        const firstNamed = this.peek().kind === "ident" && this.peek(1).value === ":";
        const items: Expr[] = [];
        const entries: { key: Expr; value: Expr }[] = [];
        for (;;) {
          if (this.peek().kind === "ident" && this.peek(1).value === ":") {
            const key = this.next().value; this.next();
            entries.push({ key: { kind: "string", value: key }, value: this.parseExpr() });
          } else items.push(this.parseExpr());
          if (!this.match(",")) break;
          if (this.is(")")) break;
        }
        this.expect(")");
        if (items.length + entries.length <= 1 && !firstNamed) {
          // plain parenthesised expression — but we already consumed it;
          // single item is the expression itself
          return items[0] ?? { kind: "map", entries };
        }
        t1(this.losses, `${lang}/record`, `${lang === "dart" ? "record" : "tuple"} literal lowered to ${entries.length && !items.length ? "map" : "array"}; record/tuple identity not in IR`);
        return entries.length && !items.length
          ? { kind: "map", entries } : { kind: "array", items: [...items, ...entries.map((e) => e.value)] };
      } catch { this.pos = save; this.losses.entries.length = mark; return null; }
    }
    // Scala bare-param lambda: x => expr
    if (lang === "scala" && t.kind === "ident" && !KEYWORDS.has(t.value) &&
        this.peek(1).value === "=>") {
      const name = this.next().value;
      this.next();
      return { kind: "lambda", params: [{ name }], body: this.parseExpr() };
    }
    // Scala collection constructors / Option
    if (lang === "scala" && t.kind === "ident" && this.peek(1).value === "(" &&
        ["List", "Seq", "Vector", "Array", "ArrayBuffer", "ListBuffer", "Set",
         "Map", "Option", "Some"].includes(t.value)) {
      const name = this.next().value;
      const args = this.parseCallArgs();
      if (name === "Map") {
        const entries = args.map((a) =>
          a.kind === "binary" && a.op === "->"
            ? { key: a.left, value: a.right }
            : { key: a, value: { kind: "null" } as Expr });
        return { kind: "map", entries };
      }
      if (name === "Option" || name === "Some") {
        t1(this.losses, "scala/option", `${name}(x) bridged as x; Option wrapper not in IR value`);
        return args[0] ?? { kind: "null" };
      }
      if (name !== "List")
        t1(this.losses, "scala/collection", `${name}(...) bridged as array/List`);
      return { kind: "array", items: args };
    }
    return null;
  }

  parseIfExpr(): Expr {
    this.expect("if");
    let cond: Expr;
    if (this.match("(")) { cond = this.parseExpr(); this.expect(")"); }
    else { cond = this.parseExpr(); this.expect("then"); }
    const branch = (): Expr => {
      if (this.is("{")) {
        this.next();
        const body = parseBlockStmts(this);
        this.expect("}");
        if (body.length === 1 && body[0]!.kind === "expr") return body[0]!.expr;
        if (body.length === 1 && body[0]!.kind === "return" && body[0]!.value) return body[0]!.value;
        return { kind: "call", callee: { kind: "lambda", params: [], body }, args: [] };
      }
      return this.parseExpr();
    };
    const then = branch();
    let els: Expr = { kind: "null" };
    if (this.match("else")) els = this.is("if") ? this.parseIfExpr() : branch();
    return { kind: "ternary", cond, then, else: els };
  }

  parseArrayLit(): Expr {
    this.expect("[");
    const items: Expr[] = [];
    while (!this.is("]") && !this.eof()) {
      if (this.is("...") || this.is("...?")) {
        this.next();
        t1(this.losses, `${this.lang}/collection-spread`, "collection spread lowered to spread element");
        items.push({ kind: "call", callee: { kind: "name", name: "__spread" },
          args: [this.parseExpr()] });
      } else if (this.is("if")) {
        this.next(); this.expect("(");
        const cond = this.parseExpr(); this.expect(")");
        t1(this.losses, `${this.lang}/collection-if`, "collection-if lowered to spread of conditional one-element list");
        items.push({ kind: "call", callee: { kind: "name", name: "__spread" },
          args: [{ kind: "ternary", cond,
            then: { kind: "array", items: [this.parseExpr()] },
            else: { kind: "array", items: [] } }] });
      } else if (this.is("for")) {
        this.next(); this.expect("(");
        if (["var", "final", "const"].includes(this.peek().value)) this.next();
        else if (this.peek().kind === "ident" && this.peek(1).kind === "ident") this.next();
        const varName = this.ident();
        this.expect("in");
        const iter = this.parseExpr(); this.expect(")");
        t1(this.losses, `${this.lang}/collection-for`, "collection-for lowered to spread of mapped list");
        items.push({ kind: "call", callee: { kind: "name", name: "__spread" },
          args: [{ kind: "call",
            callee: { kind: "member", object: iter, name: "map" },
            args: [{ kind: "lambda", params: [{ name: varName }],
              body: this.parseExpr() }] }] });
      } else items.push(this.parseExpr());
      if (!this.match(",")) break;
    }
    this.expect("]");
    return { kind: "array", items };
  }

  /** Dart {k: v} map / {a, b} set / {} empty map. */
  parseBraceLit(): Expr {
    this.expect("{");
    const items: Expr[] = [];
    const entries: { key: Expr; value: Expr }[] = [];
    while (!this.is("}") && !this.eof()) {
      if (this.is("...") || this.is("...?")) {
        this.next();
        t1(this.losses, "dart/collection-spread", "collection spread lowered to spread entry/element");
        const v = this.parseExpr();
        entries.push({ key: { kind: "string", value: "__spread" }, value: v });
        items.push({ kind: "call", callee: { kind: "name", name: "__spread" }, args: [v] });
      } else if (this.is("if")) {
        this.next(); this.expect("(");
        const cond = this.parseExpr(); this.expect(")");
        t1(this.losses, "dart/collection-if", "collection-if in set/map literal lowered to conditional spread; entry form approximated");
        const v = this.parseExpr();
        const condList: Expr = { kind: "ternary", cond,
          then: { kind: "array", items: [v] }, else: { kind: "array", items: [] } };
        entries.push({ key: { kind: "string", value: "__spread" }, value: condList });
        items.push({ kind: "call", callee: { kind: "name", name: "__spread" }, args: [condList] });
      } else if (this.is("for")) {
        this.next(); this.expect("(");
        if (["var", "final", "const"].includes(this.peek().value)) this.next();
        else if (this.peek().kind === "ident" && this.peek(1).kind === "ident") this.next();
        const varName = this.ident();
        this.expect("in");
        const iter = this.parseExpr(); this.expect(")");
        t1(this.losses, "dart/collection-for", "collection-for in set/map literal lowered to spread of mapped list");
        const mapped: Expr = { kind: "call",
          callee: { kind: "member", object: iter, name: "map" },
          args: [{ kind: "lambda", params: [{ name: varName }], body: this.parseExpr() }] };
        entries.push({ key: { kind: "string", value: "__spread" }, value: mapped });
        items.push({ kind: "call", callee: { kind: "name", name: "__spread" }, args: [mapped] });
      } else {
        const first = this.parseExpr();
        if (this.match(":")) entries.push({ key: first, value: this.parseExpr() });
        else items.push(first);
      }
      if (!this.match(",")) break;
    }
    this.expect("}");
    const realEntries = entries.filter((en) =>
      !(en.key.kind === "string" && en.key.value === "__spread"));
    const realItems = items.filter((i) => !isSpread(i));
    if (realEntries.length && realItems.length) {
      t2(this.losses, "dart/mixed-literal", "mixed set/map literal is native-only");
      return { kind: "map", entries };
    }
    if (realEntries.length || (entries.length && !realItems.length))
      return { kind: "map", entries };
    if (items.length) {
      t1(this.losses, "dart/set", "set literal bridged as array; uniqueness semantics lost");
      return { kind: "array", items };
    }
    return { kind: "map", entries };
  }
}

function typeName(cfg: Cfg, t: Type): string {
  const dart = cfg.lang === "dart";
  switch (t.kind) {
    case "named": return t.name;
    case "array": return "List";
    case "map": return "Map";
    case "option": return typeName(cfg, t.of);
    case "int": return dart ? "int" : "Int";
    case "float": return dart ? "double" : "Double";
    case "bool": return dart ? "bool" : "Boolean";
    case "string": return "String";
    case "void": return dart ? "void" : "Unit";
    case "any": return dart ? "dynamic" : "Any";
    case "fn": return "Function";
  }
}

const lambdaOf = (params: Param[], body: Stmt[], exprReturn = false): Expr =>
  body.length === 1 && body[0]!.kind === "return" && body[0]!.value
    ? { kind: "lambda", params, body: body[0]!.value }
    : exprReturn && body.length === 1 && body[0]!.kind === "expr"
      ? { kind: "lambda", params, body: (body[0] as Extract<Stmt, { kind: "expr" }>).expr }
      : { kind: "lambda", params, body };

/** "$x and ${expr}" -> IR interp. $$ / \$ already placeholder-ised. */
function interpFromString(p: DSParser, value: string, format = false): Expr {
  if (!value.includes("$")) return { kind: "string", value };
  const parts: (string | Expr)[] = [];
  let lit = "", i = 0, found = false;
  const flush = () => { parts.push(lit); lit = ""; };
  while (i < value.length) {
    if (value[i] === "$" && value[i + 1] === "{") {
      let depth = 1, j = i + 2;
      while (j < value.length && depth > 0) {
        if (value[j] === "{") depth++;
        if (value[j] === "}") { depth--; if (depth === 0) break; }
        j++;
      }
      if (depth === 0) {
        flush(); found = true;
        const inner = value.slice(i + 2, j);
        try { parts.push(makeParser(p.cfg, inner, p.losses).parseExpr()); }
        catch { parts.push({ kind: "name", name: inner.trim() }); }
        i = j + 1;
        if (format) i += /^%[-+ 0,(#]*\d*(\.\d+)?[a-zA-Z%]/.exec(value.slice(i))?.[0].length ?? 0;
        continue;
      }
    }
    const m = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(value.slice(i));
    if (m) {
      flush(); found = true;
      parts.push({ kind: "name", name: m[1]! });
      i += m[0].length;
      if (format) i += /^%[-+ 0,(#]*\d*(\.\d+)?[a-zA-Z%]/.exec(value.slice(i))?.[0].length ?? 0;
      continue;
    }
    lit += value[i++];
  }
  if (!found) return { kind: "string", value };
  flush();
  return { kind: "interp", parts };
}

function makeParser(cfg: Cfg, source: string, losses: Losses): DSParser {
  return new DSParser(mergeToks(lex(preprocess(source, cfg))), cfg, losses);
}


// ------------------------------------------------- match / switch / for
type PatBind = { name: string; value: Expr };
/** One pattern (Scala match arm / Dart switch case) -> condition + binds.
 *  cond null means always matches. Subject is re-evaluated per arm. */
function parsePatternCond(p: DSParser, subject: Expr):
    { cond: Expr | null; binds: PatBind[] } {
  const alt = (): { cond: Expr | null; binds: PatBind[] } => {
    const t = p.peek();
    if (p.match("_")) return { cond: null, binds: [] };
    if (t.kind === "num" || t.kind === "str" ||
        ["true", "false", "null"].includes(t.value) ||
        (t.value === "-" && p.peek(1).kind === "num")) {
      const neg = p.match("-");
      const tok = p.next();
      const v: Expr = tok.kind === "num"
        ? { kind: tok.value.includes(".") ? "float" : "int",
            value: (neg ? -1 : 1) * Number(tok.value) }
        : tok.kind === "str" ? { kind: "string", value: tok.value }
        : tok.value === "null" ? { kind: "null" }
        : { kind: "bool", value: tok.value === "true" };
      return { cond: { kind: "binary", op: "==", left: subject, right: v }, binds: [] };
    }
    if (p.match("(")) { // tuple pattern
      const binds: PatBind[] = [];
      const conds: Expr[] = [];
      let i = 0;
      while (!p.is(")") && !p.eof()) {
        const sub = parsePatternCond(p, { kind: "index", object: subject,
          index: { kind: "int", value: i } });
        if (sub.cond) conds.push(sub.cond);
        binds.push(...sub.binds);
        i++;
        if (!p.match(",")) break;
      }
      p.expect(")");
      return { cond: conds.length
        ? conds.reduce((a, b): Expr => ({ kind: "binary", op: "&&", left: a, right: b }))
        : null, binds };
    }
    if (t.kind === "ident") {
      // Dart typed binding: case int x / Scala typed: case x: Int
      if (p.cfg.lang === "dart" && /^[A-Z]/.test(t.value) === false &&
          ["int", "double", "bool", "String", "num"].includes(t.value) &&
          p.peek(1).kind === "ident") {
        const ty = p.next().value;
        const name = p.ident();
        return { cond: { kind: "binary", op: "is", left: subject,
          right: { kind: "name", name: ty } }, binds: [{ name, value: subject }] };
      }
      const name = p.next().value;
      if (name === "None")
        return { cond: { kind: "binary", op: "==", left: subject,
          right: { kind: "null" } }, binds: [] };
      if (p.is("(")) { // constructor pattern Some(x) / Point(a, b)
        p.next();
        const binds: PatBind[] = [];
        const conds: Expr[] = [name === "Some"
          ? { kind: "binary", op: "!=", left: subject, right: { kind: "null" } }
          : { kind: "binary", op: "is", left: subject,
              right: { kind: "name", name } }];
        let i = 0;
        while (!p.is(")") && !p.eof()) {
          const sub = parsePatternCond(p, name === "Some" && i === 0 ? subject
            : { kind: "index", object: subject, index: { kind: "int", value: i } });
          if (sub.cond) conds.push(sub.cond);
          binds.push(...sub.binds);
          i++;
          if (!p.match(",")) break;
        }
        p.expect(")");
        return { cond: conds.reduce((a, b): Expr =>
          ({ kind: "binary", op: "&&", left: a, right: b })), binds };
      }
      if (p.match(":")) { // typed binding x: Int (ident-only: => is arm)
        let tyName = p.ident();
        while (p.match(".")) tyName = p.ident();
        if (p.is("[") || p.is("<")) skipBalanced(p, p.peek().value, p.is("[") ? "]" : ">");
        return { cond: { kind: "binary", op: "is", left: subject,
          right: { kind: "name", name: tyName } },
          binds: [{ name, value: subject }] };
      }
      if (/^[A-Z]/.test(name)) // stable identifier / enum case
        return { cond: { kind: "binary", op: "==", left: subject,
          right: { kind: "name", name } }, binds: [] };
      return { cond: null, binds: [{ name, value: subject }] };
    }
    // fallback: expression pattern compared for equality
    const v = p.parseExpr();
    return { cond: { kind: "binary", op: "==", left: subject, right: v }, binds: [] };
  };
  let out = alt();
  // cons pattern head :: tail
  if (p.is("::")) {
    p.next();
    const headBinds = out.binds.map((b) => ({ name: b.name,
      value: { kind: "index", object: subject, index: { kind: "int", value: 0 } } as Expr }));
    const tail = parsePatternCond(p, { kind: "call",
      callee: { kind: "name", name: "slice" },
      args: [subject, { kind: "int", value: 1 }, { kind: "null" }] });
    const cond: Expr = { kind: "binary", op: ">",
      left: { kind: "call", callee: { kind: "name", name: "len" }, args: [subject] },
      right: { kind: "int", value: 0 } };
    out = { cond: tail.cond
      ? { kind: "binary", op: "&&", left: cond, right: tail.cond } : cond,
      binds: [...headBinds, ...tail.binds] };
  }
  while (p.match("|") || p.match("||")) {
    const other = alt();
    out = { cond: !out.cond || !other.cond ? null
      : { kind: "binary", op: "||", left: out.cond, right: other.cond },
      binds: out.binds.length ? out.binds : other.binds };
  }
  return out;
}

function bindWrap(binds: PatBind[], body: Expr): Expr {
  if (!binds.length) return body;
  return { kind: "call",
    callee: { kind: "lambda", params: binds.map((b) => ({ name: b.name })), body },
    args: binds.map((b) => b.value) };
}

/** Scala `subject match { case pat if guard => expr ... }` -> ternary chain. */
function parseScalaMatch(p: DSParser, subject: Expr): Expr {
  p.expect("{");
  const arms: { cond: Expr | null; binds: PatBind[]; body: Expr }[] = [];
  while (!p.is("}") && !p.eof()) {
    p.skipSemis();
    if (p.is("}")) break;
    p.expect("case");
    const pat = parsePatternCond(p, subject);
    let cond = pat.cond;
    if (p.match("if")) {
      const guard = p.parseExpr();
      cond = cond ? { kind: "binary", op: "&&", left: cond, right: guard } : guard;
      if (pat.binds.length)
        t1(p.losses, "scala/match-guard", "match guard referencing pattern bindings may not resolve in lowered form");
    }
    p.expect("=>");
    let body: Expr;
    if (p.is("{")) {
      p.next();
      const stmts = parseBlockStmts(p);
      p.expect("}");
      const last = stmts[stmts.length - 1];
      body = last?.kind === "expr"
        ? { kind: "call", callee: { kind: "lambda", params: [],
            body: [...stmts.slice(0, -1), { kind: "return", value: last.expr }] }, args: [] }
        : { kind: "call", callee: { kind: "lambda", params: [], body: stmts }, args: [] };
    } else body = p.parseExpr();
    arms.push({ cond, binds: pat.binds, body });
    p.skipSemis();
  }
  p.expect("}");
  t1(p.losses, "scala/match", "match lowered to ternary chain; exhaustiveness/MatchError not preserved");
  let out: Expr = { kind: "call", callee: { kind: "name", name: "throw" },
    args: [{ kind: "string", value: "MatchError" }] };
  for (let i = arms.length - 1; i >= 0; i--) {
    const arm = arms[i]!;
    const body = bindWrap(arm.binds, arm.body);
    out = arm.cond ? { kind: "ternary", cond: arm.cond, then: body, else: out } : body;
  }
  return out;
}

/** Dart switch expression: switch (x) { 1 => "a", _ => "b" } */
function parseDartSwitchExpr(p: DSParser): Expr {
  p.expect("switch");
  p.expect("(");
  const subject = p.parseExpr();
  p.expect(")"); p.expect("{");
  const arms: { cond: Expr | null; binds: PatBind[]; body: Expr }[] = [];
  while (!p.is("}") && !p.eof()) {
    p.skipSemis();
    if (p.is("}")) break;
    const pat = parsePatternCond(p, subject);
    let cond = pat.cond;
    if (p.match("when")) {
      const guard = p.parseExpr();
      cond = cond ? { kind: "binary", op: "&&", left: cond, right: guard } : guard;
    }
    p.expect("=>");
    arms.push({ cond, binds: pat.binds, body: p.parseExpr() });
    p.match(",");
  }
  p.expect("}");
  t1(p.losses, "dart/switch", "switch expression lowered to ternary chain");
  let out: Expr = { kind: "null" };
  for (let i = arms.length - 1; i >= 0; i--) {
    const arm = arms[i]!;
    const body = bindWrap(arm.binds, arm.body);
    out = arm.cond ? { kind: "ternary", cond: arm.cond, then: body, else: out } : body;
  }
  return out;
}

type ForStep =
  | { kind: "gen"; name: string; iter: Expr }
  | { kind: "guard"; cond: Expr }
  | { kind: "def"; name: string; init: Expr };

/** Scala for generators: for (x <- xs; if cond; y <- ys) / for { ... } */
function parseScalaGenerators(p: DSParser): ForStep[] {
  const close = p.is("{") ? "}" : ")";
  p.next();
  const steps: ForStep[] = [];
  for (;;) {
    p.skipSemis();
    if (p.is(close) || p.eof()) break;
    if (p.match("if")) {
      steps.push({ kind: "guard", cond: p.parseExpr() });
    } else if (p.peek().kind === "ident" && p.peek(1).value === "<-") {
      const name = p.ident(); p.expect("<-");
      steps.push({ kind: "gen", name, iter: p.parseExpr() });
    } else if (p.peek().kind === "ident" && p.peek(1).value === "=") {
      const name = p.ident(); p.expect("=");
      steps.push({ kind: "def", name, init: p.parseExpr() });
    } else if (p.is("(")) {
      // tuple generator (k, v) <- pairs: bind first, drop second (reported)
      skipBalanced(p, "(", ")");
      p.expect("<-");
      const iter = p.parseExpr();
      t1(p.losses, "scala/for-pair", "tuple generator bridged as single-variable forEach");
      steps.push({ kind: "gen", name: "_pair", iter });
    } else {
      t2(p.losses, "scala/for-comprehension", "unrecognised for-comprehension clause is native-only");
      while (!p.is(close) && !p.is(";") && !p.eof()) p.next();
    }
    p.skipSemis();
    if (p.is(close)) break;
  }
  p.expect(close);
  return steps;
}

function scalaForStmt(p: DSParser, steps: ForStep[], body: Stmt[]): Stmt[] {
  const build = (i: number): Stmt[] => {
    if (i >= steps.length) return body;
    const step = steps[i]!;
    if (step.kind === "guard")
      return [{ kind: "if", cond: step.cond, then: build(i + 1) }];
    if (step.kind === "def")
      return [{ kind: "let", name: step.name, mutable: false, init: step.init },
        ...build(i + 1)];
    const iter = step.iter;
    if (iter.kind === "call" && iter.callee.kind === "name" &&
        iter.callee.name === "range" && iter.args.length === 2) {
      const to = iter.args[1]!;
      const inclusive = to.kind === "binary" && to.op === "+" &&
        to.right.kind === "int" && to.right.value === 1;
      return [{ kind: "forRange", name: step.name, from: iter.args[0]!,
        to: inclusive ? (to as Extract<Expr, { kind: "binary" }>).left : to,
        inclusive, body: build(i + 1) }];
    }
    return [{ kind: "forEach", name: step.name, iter, body: build(i + 1) }];
  };
  if (steps.some((s) => s.kind !== "gen"))
    t1(p.losses, "scala/for-comprehension", "for guards/value definitions lowered to nested if/let");
  return build(0);
}

function scalaForYield(p: DSParser, steps: ForStep[], value: Expr): Expr {
  // group guards/defs onto the preceding generator
  type Gen = { name: string; iter: Expr; guards: Expr[]; defs: ForStep[] };
  const gens: Gen[] = [];
  for (const step of steps) {
    if (step.kind === "gen") gens.push({ name: step.name, iter: step.iter, guards: [], defs: [] });
    else if (gens.length && step.kind === "guard") gens[gens.length - 1]!.guards.push(step.cond);
    else if (gens.length) gens[gens.length - 1]!.defs.push(step);
  }
  const build = (i: number): Expr => {
    if (i >= gens.length) return value;
    const gen = gens[i]!;
    let iter = gen.iter;
    for (const guard of gen.guards)
      iter = { kind: "call", callee: { kind: "member", object: iter, name: "filter" },
        args: [{ kind: "lambda", params: [{ name: gen.name }], body: guard }] };
    const defStmts: Stmt[] = gen.defs
      .filter((d): d is Extract<ForStep, { kind: "def" }> => d.kind === "def")
      .map((d) => ({ kind: "let", name: d.name, mutable: false, init: d.init }));
    const inner = build(i + 1);
    const lamBody: Expr | Stmt[] = defStmts.length
      ? [...defStmts, { kind: "return", value: inner }] : inner;
    const method = i + 1 < gens.length ? "flatMap" : "map";
    return { kind: "call", callee: { kind: "member", object: iter, name: method },
      args: [{ kind: "lambda", params: [{ name: gen.name }], body: lamBody }] };
  };
  t1(p.losses, "scala/for-yield", "for-yield lowered to map/flatMap/filter chain; collection type not preserved");
  return build(0);
}

let patSeq2 = 0;
/** Destructuring pattern binds reading from temp: (a, b) / [a, ..rest] /
 *  Point(x, y) / {x: a} / Some(x). Null when unsupported. */
function parsePatternBindsDS(p: DSParser, tmp: Expr):
    { name: string; value: Expr }[] | null {
  const save = p.pos, mark = p.losses.entries.length;
  const fail = (): null => { p.pos = save; p.losses.entries.length = mark; return null; };
  const parsePat = (access: Expr): { name: string; value: Expr }[] | null => {
    if (p.match("_")) return [];
    if (p.is("(") || p.is("[")) {
      const close = p.is("(") ? ")" : "]";
      p.next();
      const out: { name: string; value: Expr }[] = [];
      let i = 0;
      while (!p.is(close) && !p.eof()) {
        if (p.match("...")) {
          if (p.peek().kind === "ident") {
            const name = p.ident();
            out.push({ name, value: { kind: "call",
              callee: { kind: "name", name: "slice" },
              args: [access, { kind: "int", value: i }, { kind: "null" }] } });
          }
        } else {
          // Dart typed element: int a ; Scala typed: a: Int ; named: x: a
          if (p.peek().kind === "ident" && p.peek(1).kind === "ident" &&
              p.cfg.lang === "dart") p.next();
          if (p.peek().kind === "ident" && p.peek(1).value === ":") {
            const field = p.ident(); p.next();
            const sub = parsePat({ kind: "member", object: access, name: field });
            if (!sub) return null;
            out.push(...sub);
          } else {
            const sub = parsePat({ kind: "index", object: access,
              index: { kind: "int", value: i } });
            if (!sub) return null;
            out.push(...sub);
            if (p.match(":")) parseType(p); // Scala typed element
          }
        }
        i++;
        if (!p.match(",")) break;
      }
      if (!p.match(close)) return null;
      return out;
    }
    if (p.is("{")) {
      p.next();
      const out: { name: string; value: Expr }[] = [];
      while (!p.is("}") && !p.eof()) {
        if (p.peek().kind !== "ident") return null;
        const field = p.ident();
        if (p.match(":")) {
          const sub = parsePat({ kind: "member", object: access, name: field });
          if (!sub) return null;
          out.push(...sub);
        } else out.push({ name: field,
          value: { kind: "member", object: access, name: field } });
        if (!p.match(",")) break;
      }
      if (!p.match("}")) return null;
      return out;
    }
    if (p.peek().kind === "ident") {
      const name = p.next().value;
      if (/^[A-Z]/.test(name) && p.is("(")) { // Some(x) / Point(a, b)
        p.next();
        const out: { name: string; value: Expr }[] = [];
        let i = 0;
        while (!p.is(")") && !p.eof()) {
          const sub = parsePat(name === "Some" && i === 0 ? access
            : { kind: "index", object: access, index: { kind: "int", value: i } });
          if (!sub) return null;
          out.push(...sub);
          i++;
          if (!p.match(",")) break;
        }
        if (!p.match(")")) return null;
        t1(p.losses, `${p.lang}/pattern`,
          `${name}(...) pattern lowered to index binds; refutability/constructor identity not checked`);
        return out;
      }
      return [{ name, value: access }];
    }
    return null;
  };
  const binds = parsePat(tmp);
  if (!binds || !binds.length) return fail();
  return binds;
}

/** try { } (on Type)? (catch (e[, st]))? { } ... finally { }  (Dart)
 *  try { } catch { case e: Type => ... } finally { }          (Scala) */
function parseTryStmt(p: DSParser): Extract<Stmt, { kind: "try" }> {
  const lang = p.lang;
  p.expect("try");
  if (p.is("(")) skipBalanced(p, "(", ")"); // try-with-resources shape
  p.expect("{");
  const body = parseBlockStmts(p);
  p.expect("}");
  const catches: { name?: string; type?: string; body: Stmt[] }[] = [];
  let finallyBody: Stmt[] | undefined;
  for (;;) {
    if (lang === "dart" && (p.is("on") || p.is("catch"))) {
      let ctype: string | undefined, cname: string | undefined;
      if (p.match("on")) {
        const ty = parseType(p);
        ctype = ty.kind === "named" ? ty.name : ty.kind;
      }
      if (p.match("catch")) {
        p.expect("(");
        cname = p.ident();
        if (p.match(",")) { p.ident(); // stack trace param
          t1(p.losses, "dart/catch-stack", "catch stack-trace parameter dropped"); }
        p.expect(")");
      }
      p.expect("{");
      const cbody = parseBlockStmts(p);
      p.expect("}");
      catches.push({ name: cname, type: ctype, body: cbody });
    } else if (lang === "scala" && p.is("catch")) {
      p.next();
      p.expect("{");
      while (!p.is("}") && !p.eof()) {
        p.skipSemis();
        if (p.is("}")) break;
        if (!p.match("case")) { skipDecl(p); continue; }
        let cname: string | undefined, ctype: string | undefined;
        if (p.peek().kind === "ident" && p.peek(1).value === ":") {
          cname = p.ident(); p.next();
          // not parseType: it would eat `=>` as a function type
          ctype = p.ident();
          while (p.match(".")) ctype += "." + p.ident();
          if (p.is("[")) skipBalanced(p, "[", "]");
          ctype = ctype.split(".").pop();
        } else if (p.peek().kind === "ident") cname = p.ident();
        else if (p.match("_")) { /* wildcard */ }
        if (p.is("if")) { // guard: skip to =>
          while (!p.is("=>") && !p.eof()) p.next();
          t1(p.losses, "scala/catch-guard", "catch guard dropped");
        }
        p.expect("=>");
        const cbody = p.is("{")
          ? (p.next(), (() => { const b = parseBlockStmts(p); p.expect("}"); return b; })())
          : parseStmt(p);
        catches.push({ name: cname, type: ctype, body: cbody });
        p.skipSemis();
      }
      p.expect("}");
    } else if (p.is("finally")) {
      p.next();
      p.expect("{");
      finallyBody = parseBlockStmts(p);
      p.expect("}");
    } else break;
  }
  const first = catches[0];
  return { kind: "try", body, catchName: first?.name, catchType: first?.type,
    catchBody: first?.body, catches: catches.length > 1 ? catches : undefined,
    finallyBody };
}

/** Skip a whole declaration (trait/mixin/given/...), returning its text. */
function skipDecl(p: DSParser): string {
  const from = p.pos;
  let depth = 0;
  for (;;) {
    const t = p.peek();
    if (t.kind === "eof") break;
    if (depth === 0 && t.value === ";") { p.next(); break; }
    if (depth === 0 && t.value === "{") {
      skipBalanced(p, "{", "}");
      if (p.is("else") || p.is("catch") || p.is("finally")) continue;
      break;
    }
    if (depth === 0 && p.pos > from && t.span.line !== p.toks[p.pos - 1]!.span.line &&
        !["=", "=>", ",", ".", "+", "-", "*", "/", "&&", "||", "extends", "with", "derives"]
          .includes(p.toks[p.pos - 1]!.value) &&
        ![".", "extends", "with", "derives", "else"].includes(t.value) &&
        p.cfg.lang === "scala")
      break; // newline ends a Scala declaration
    if (["(", "["].includes(t.value)) depth++;
    if ([")", "]"].includes(t.value)) depth--;
    p.next();
  }
  p.match(";");
  return tokenText(p, from, p.pos);
}

function skipAnnotations(p: DSParser) {
  while (p.is("@")) {
    p.next();
    let name = p.peek().kind === "ident" ? p.next().value : "?";
    while (p.is(".") && p.peek(1).kind === "ident") { p.next(); name += "." + p.next().value; }
    if (p.is("(")) skipBalanced(p, "(", ")");
    t1(p.losses, `${p.lang}/annotation`, `@${name} annotation dropped; annotation semantics have no IR equivalent`);
  }
}

// ---------------------------------------------------------- params / fns

/** Params declared as fields (Scala val/var ctor params, Dart this.x).
 *  WeakSet so the marker never leaks into IR / irHash. */
const fieldParams = new WeakSet<Param>();

function parseParams(p: DSParser): Param[] {
  p.expect("(");
  const params: Param[] = [];
  const one = () => {
    let fieldKw: string | undefined;
    const markField = () => { if (fieldKw && params.length) fieldParams.add(params[params.length - 1]!); };
    skipAnnotations(p);
    if (p.is("implicit") || p.is("using") || p.is("given")) {
      const kw = p.next().value;
      t2(p.losses, `scala/${kw}`, `${kw} parameter clause is native-only`);
    }
    if (p.is("required")) {
      p.next();
      t1(p.losses, "dart/named-param", "named parameter bridged as positional; required-ness not in IR");
    }
    if (p.is("covariant") || p.is("final") || p.is("var") || p.is("val") ||
        p.is("private") || p.is("protected") || p.is("override")) {
      // ctor field params (Scala val/var, Dart final) — caller decides fields
      fieldKw = p.next().value;
    }
    if (p.is("this") && p.peek(1).value === ".") {
      p.next(); p.next();
      const name = p.ident();
      let def: Expr | undefined;
      if (p.match("=")) def = p.parseExpr();
      const param: Param = { name, default: def };
      fieldParams.add(param);
      params.push(param);
      return;
    }
    if (p.is("super") && p.peek(1).value === ".") {
      p.next(); p.next();
      const name = p.ident();
      t1(p.losses, "dart/super-param", `super parameter ${name} bridged as plain parameter`);
      params.push({ name });
      return;
    }
    if (p.cfg.lang === "scala") {
      const name = p.ident();
      let type: Type | undefined;
      let variadic = false;
      if (p.match(":")) {
        if (p.match("=>")) t1(p.losses, "scala/by-name", "by-name parameter bridged as plain parameter; re-evaluation not preserved");
        type = parseType(p);
        if (p.match("*")) {
          variadic = true;
          type = T.array(type);
          t1(p.losses, "scala/variadic", "repeated parameter T* bridged as variadic array parameter");
        }
      }
      let def: Expr | undefined;
      if (p.match("=")) def = p.parseExpr();
      params.push({ name, type, default: def, variadic: variadic || undefined });
    } else {
      // Dart: [Type] name [= default]; type present iff two idents / generic
      const save = p.pos, mark = p.losses.entries.length;
      let type: Type | undefined;
      try {
        const ty = parseType(p);
        if (p.peek().kind === "ident" && !KEYWORDS.has(p.peek().value)) type = ty;
        else throw new Error("no param name after type");
      } catch { p.pos = save; p.losses.entries.length = mark; }
      const name = p.ident();
      let def: Expr | undefined;
      if (p.match("=")) def = p.parseExpr();
      else if (p.match(":")) def = p.parseExpr(); // old Dart default syntax
      params.push({ name, type, default: def });
    }
    markField();
  };
  while (!p.is(")") && !p.eof()) {
    if (p.is("{") || p.is("[")) {
      // Dart named {..} / optional positional [..] parameter group
      const close = p.is("{") ? "}" : "]";
      const named = p.is("{");
      p.next();
      t1(p.losses, "dart/named-param",
        `${named ? "named" : "optional positional"} parameters bridged as positional`);
      while (!p.is(close) && !p.eof()) {
        one();
        if (!p.match(",")) break;
      }
      p.expect(close);
    } else {
      one();
    }
    if (!p.match(",")) break;
  }
  p.expect(")");
  // Scala currying: def f(a)(b) — flatten, reported
  while (p.cfg.lang === "scala" && p.is("(") && p.sameLine(p.peek())) {
    // only in def position; parseParams is also used for lambdas where a
    // following ( is a call — caller distinguishes via p.curryOk
    if (!p.curryOk) break;
    t1(p.losses, "scala/currying", "curried parameter lists flattened into one");
    params.push(...parseParams(p));
  }
  return params;
}

type FnParts = { name: string; params: Param[]; ret?: Type; body: Stmt[]; async?: boolean };

/** Dart fn tail after name+params: [async|sync*] (=> expr; | { body } | ;) */
function dartFnBody(p: DSParser, ret: Type | undefined):
    { body: Stmt[]; async?: boolean } {
  let isAsync = false;
  if (p.is("async") || p.is("sync")) {
    isAsync = p.is("async");
    p.next();
    if (p.match("*"))
      t1(p.losses, "dart/generator", "generator function lowered to plain function; yield lowered to yield() call");
    else if (isAsync)
      t1(p.losses, "dart/async", "async function lifted as IR async; Future scheduling not in IR");
  }
  if (p.match("=>")) {
    const v = p.parseExpr();
    p.match(";");
    return { async: isAsync || undefined,
      body: ret?.kind === "void" ? [{ kind: "expr", expr: v }] : [{ kind: "return", value: v }] };
  }
  if (p.is("{")) {
    p.next();
    const body = parseBlockStmts(p);
    p.expect("}");
    return { body, async: isAsync || undefined };
  }
  p.match(";");
  t1(p.losses, "dart/abstract-method", "bodyless/external function bridged with empty body");
  return { body: [], async: isAsync || undefined };
}

/** Scala def: def name[T](params): Ret = expr|{block}  (def consumed? no) */
function parseScalaDef(p: DSParser): FnParts {
  p.expect("def");
  let name: string;
  if (p.peek().kind === "ident") name = p.next().value;
  else {
    name = p.next().value.replace(/[^A-Za-z0-9_]/g, "_");
    t2(p.losses, "scala/operator-method", "operator-named method is native-only");
  }
  if (p.is("[")) skipTypeParams(p);
  p.curryOk = true;
  const params = p.is("(") ? parseParams(p) : [];
  p.curryOk = false;
  let ret: Type | undefined;
  if (p.match(":")) ret = parseType(p);
  let body: Stmt[] = [];
  if (p.match("=")) {
    if (p.is("{")) {
      p.next();
      body = parseBlockStmts(p);
      p.expect("}");
    } else {
      const v = p.parseExpr();
      body = ret?.kind === "void" ? [{ kind: "expr", expr: v }] : [{ kind: "return", value: v }];
    }
  } else if (p.is("{")) {
    // Scala 2 procedure syntax: def f() { ... } returns Unit
    p.next();
    body = parseBlockStmts(p);
    p.expect("}");
    ret = ret ?? T.void;
  } else {
    t1(p.losses, "scala/abstract-method", `abstract def ${name} bridged with empty body`);
  }
  p.match(";");
  // Future[T] return -> IR async fn returning T
  let isAsync = false;
  if (ret?.kind === "named" && ret.name === "Future") {
    isAsync = true;
    ret = ret.args?.[0];
    t1(p.losses, "scala/async", "Future[T] def lifted as IR async; execution context not in IR");
  }
  // implicit return: last expression of a value-returning def
  const last = body[body.length - 1];
  if (ret && ret.kind !== "void" && last?.kind === "expr" &&
      !(last.expr.kind === "call" && last.expr.callee.kind === "name" &&
        ["print", "println"].includes(last.expr.callee.name)))
    body[body.length - 1] = { kind: "return", value: last.expr };
  return { name, params, ret, body, async: isAsync || undefined };
}

function skipTypeParams(p: DSParser) {
  // Dart <T extends Bound> / Scala [T <: Bound, U: Context]
  const open = p.peek().value;
  const close = open === "<" ? ">" : "]";
  p.next();
  let depth = 1;
  let contextBound = false;
  while (depth > 0 && !p.eof()) {
    const v = p.next().value;
    if (v === open) depth++;
    else if (v === close) depth--;
    else if (depth === 1 && v === ":" && p.cfg.lang === "scala") contextBound = true;
  }
  t1(p.losses, `${p.lang}/generics`, "type parameters dropped; bounds not preserved");
  if (contextBound)
    t2(p.losses, "scala/context-bound", "context bound requires an implicit/given instance; native-only");
}

// -------------------------------------------------------------- statements

function parseBlockStmts(p: DSParser): Stmt[] {
  const body: Stmt[] = [];
  for (;;) {
    p.skipSemis();
    if (p.eof() || p.is("}")) break;
    if (p.peek().kind === "comment") {
      body.push({ kind: "comment", text: p.next().value });
      continue;
    }
    body.push(...parseStmt(p));
  }
  return body;
}

function parseBody(p: DSParser): Stmt[] {
  if (p.is("{")) {
    p.next();
    const body = parseBlockStmts(p);
    p.expect("}");
    return body;
  }
  if (p.match("then") || p.match("do")) return parseBody(p);
  return parseStmt(p);
}

const ASSIGN_OPS = ["=", "+=", "-=", "*=", "/=", "%=", "~/=", "??=", "&=", "|=", "^=", "<<=", ">>="];

function parseStmt(p: DSParser, keepSemi = false): Stmt[] {
  p.skipSemis();
  const t = p.peek();
  if (t.kind === "eof" || t.value === "}") return [];
  if (t.kind === "comment") { p.next(); return [{ kind: "comment", text: t.value }]; }
  skipAnnotations(p);
  const lang = p.lang;

  if (t.value === "if") {
    p.next();
    let cond: Expr;
    if (p.match("(")) { cond = p.parseExpr(); p.expect(")"); }
    else { cond = p.parseExpr(); p.expect("then"); }
    const then = parseBody(p);
    let els: Stmt[] | undefined;
    if (p.match("else")) els = p.is("if") ? parseStmt(p) : parseBody(p);
    return [{ kind: "if", cond, then, else: els }];
  }
  if (t.value === "while") {
    p.next();
    let cond: Expr;
    if (p.match("(")) { cond = p.parseExpr(); p.expect(")"); }
    else { cond = p.parseExpr(); p.expect("do"); }
    return [{ kind: "while", cond, body: parseBody(p) }];
  }
  if (t.value === "do" && lang === "dart") {
    p.next();
    const body = parseBody(p);
    p.expect("while"); p.expect("(");
    const cond = p.parseExpr();
    p.expect(")"); p.match(";");
    t1(p.losses, "dart/do-while", "do-while lowered to while; body-runs-once not preserved");
    return [{ kind: "while", cond, body }];
  }
  if (t.value === "for") return parseFor(p);
  if (t.value === "return") {
    p.next();
    if (p.is(";") || p.is("}") || p.eof() || !p.sameLine(p.peek())) {
      if (!keepSemi) p.match(";");
      return [{ kind: "return" }];
    }
    const v = p.parseExpr();
    if (!keepSemi) p.match(";");
    return [{ kind: "return", value: v }];
  }
  if (t.value === "break" || t.value === "continue") {
    p.next();
    if (p.peek().kind === "ident" && p.sameLine(p.peek())) {
      p.next();
      t1(p.losses, `${lang}/label`, "labelled break/continue bridged as unlabelled");
    }
    if (!keepSemi) p.match(";");
    return [{ kind: t.value }];
  }
  if (["class", "enum", "trait", "object", "interface"].includes(t.value) ||
      (["abstract", "sealed", "final", "open", "data"].includes(t.value) &&
       ["class", "enum", "trait", "object", "interface"].includes(p.peek(1).value))) {
    const mods = new Set<string>();
    while (["abstract", "sealed", "final", "open", "data"].includes(p.peek().value))
      mods.add(p.next().value);
    const decls = parseTypeDecl(p, mods);
    t1(p.losses, `${lang}/nested-type`, "nested type kept as marker declaration");
    return decls.map((d): Stmt => d.kind === "const"
      ? { kind: "let", name: d.name, mutable: false, init: d.value }
      : d.kind === "fn"
        ? { kind: "let", name: d.name, mutable: false,
            init: { kind: "lambda", params: d.params, ret: d.ret, body: d.body, async: d.async } }
        : { kind: "expr", expr: declToMarker(d) });
  }
  if (t.value === "try") return [parseTryStmt(p)];
  if (t.value === "throw") {
    p.next();
    const v = p.parseExpr();
    if (!keepSemi) p.match(";");
    return [{ kind: "throw", value: v }];
  }
  if (t.value === "switch" && lang === "dart") {
    p.next(); p.expect("(");
    const subject = p.parseExpr();
    p.expect(")"); p.expect("{");
    const cases: { values: Expr[] | null; body: Stmt[] }[] = [];
    while (!p.is("}") && !p.eof()) {
      p.skipSemis();
      if (p.is("}")) break;
      if (p.match("default")) {
        p.expect(":");
        cases.push({ values: null, body: [] });
      } else if (p.match("case")) {
        const pat = parsePatternCond(p, subject);
        let cond = pat.cond;
        if (p.match("when")) {
          const guard = p.parseExpr();
          cond = cond ? { kind: "binary", op: "&&", left: cond, right: guard } : guard;
        }
        p.expect(":");
        const bindStmts: Stmt[] = pat.binds.map((b) =>
          ({ kind: "let", name: b.name, mutable: false, init: b.value }));
        cases.push({ values: cond ? [cond] : null, body: bindStmts });
      } else {
        const body = parseStmt(p);
        if (cases.length) cases[cases.length - 1]!.body.push(...body);
      }
    }
    p.expect("}");
    // Dart: non-empty case breaks implicitly; empty case falls through
    for (const c of cases) {
      const last = c.body[c.body.length - 1];
      if (c.body.length && last && !["break", "return", "throw", "continue"].includes(last.kind))
        c.body.push({ kind: "break" });
    }
    t1(p.losses, "dart/switch", "switch statement lowered to if/else chain");
    return switchToIf(null, cases, { fallthrough: true, losses: p.losses,
      construct: "dart/switch" });
  }
  if (t.value === "switch") {
    const from = p.pos;
    p.next();
    if (p.is("(")) skipBalanced(p, "(", ")");
    if (p.is("{")) skipBalanced(p, "{", "}");
    t2(p.losses, `${lang}/switch`, "switch statement is native-only");
    return [{ kind: "native", source: tokenText(p, from, p.pos), lang }];
  }
  if (t.value === "synchronized" && lang === "scala") {
    p.next();
    if (p.is("(")) { p.next(); p.parseExpr(); p.expect(")"); }
    t1(p.losses, "scala/synchronized", "synchronized block flattened; locking not preserved");
    return parseBody(p);
  }
  if (t.value === "{") return parseBody(p); // bare block, flattened
  // local declarations
  const local = tryLocalDecl(p, keepSemi);
  if (local) return local;
  // expression / assignment
  const first = p.parseExpr();
  const op = p.peek().value;
  if (ASSIGN_OPS.includes(op) || ((op === "<<" || op === ">>") && p.peek(1).value === "=")) {
    let assignOp = p.next().value;
    if (assignOp === "<<" || assignOp === ">>") { p.next(); assignOp += "="; }
    const value = p.parseExpr();
    if (!keepSemi) p.match(";");
    return [{ kind: "assign", target: first, op: assignOp, value }];
  }
  if (!keepSemi) p.match(";");
  if (first.kind === "binary" && (first.op === "+=" || first.op === "-="))
    return [{ kind: "assign", target: first.left, op: first.op, value: first.right }];
  // xs.foreach(x => ...) -> forEach
  if (lang === "scala" && first.kind === "call" && first.callee.kind === "member" &&
      first.callee.name === "foreach" && first.args.length === 1 &&
      first.args[0]!.kind === "lambda") {
    const lam = first.args[0] as Extract<Expr, { kind: "lambda" }>;
    const body = Array.isArray(lam.body)
      ? lam.body : [{ kind: "expr", expr: lam.body } as Stmt];
    return [{ kind: "forEach", name: lam.params[0]?.name ?? "_", iter: first.callee.object, body }];
  }
  return [{ kind: "expr", expr: first }];
}

function parseFor(p: DSParser): Stmt[] {
  const lang = p.lang;
  p.expect("for");
  let awaitFor = false;
  if (lang === "dart" && p.is("await")) {
    p.next();
    awaitFor = true;
    t1(p.losses, "dart/await-for", "await for lifted as async forEach");
  }
  if (lang === "scala") {
    const steps = parseScalaGenerators(p);
    if (p.match("yield"))
      return [{ kind: "expr", expr: scalaForYield(p, steps, p.parseExpr()) }];
    return scalaForStmt(p, steps, parseBody(p));
  }
  p.expect("(");
  // Dart: for (var x in xs) | for (init; cond; step)
  const save = p.pos, mark = p.losses.entries.length;
  try {
    if (["var", "final", "const"].includes(p.peek().value)) p.next();
    else {
      const ty = parseType(p);
      void ty;
    }
    const name = p.ident();
    if (p.match("in")) {
      const iter = p.parseExpr();
      p.expect(")");
      return [{ kind: "forEach", name, iter, body: parseBody(p), async: awaitFor || undefined }];
    }
    throw new Error("not for-in");
  } catch { p.pos = save; p.losses.entries.length = mark; }
  let init: Stmt | undefined;
  if (!p.is(";")) init = parseStmt(p, true)[0];
  p.expect(";");
  const cond = p.is(";") ? undefined : p.parseExpr();
  p.expect(";");
  let step: Stmt | undefined;
  if (!p.is(")")) {
    const stepExpr = p.parseExpr();
    if (["=", "+=", "-=", "*=", "/="].includes(p.peek().value)) {
      const op = p.next().value;
      step = { kind: "assign", target: stepExpr, op, value: p.parseExpr() };
    } else if (stepExpr.kind === "binary" && (stepExpr.op === "+=" || stepExpr.op === "-=")) {
      step = { kind: "assign", target: stepExpr.left, op: stepExpr.op, value: stepExpr.right };
    } else step = { kind: "expr", expr: stepExpr };
  }
  p.expect(")");
  const body = parseBody(p);
  // recognise counting loop -> forRange
  const initName = init?.kind === "let" ? init.name
    : init?.kind === "assign" && init.target.kind === "name" ? init.target.name : undefined;
  const from = init?.kind === "let" ? init.init
    : init?.kind === "assign" ? init.value : undefined;
  if (initName && from && cond?.kind === "binary" &&
      (cond.op === "<" || cond.op === "<=") &&
      cond.left.kind === "name" && cond.left.name === initName &&
      step?.kind === "assign" && step.target.kind === "name" &&
      step.target.name === initName && step.op === "+=" &&
      step.value.kind === "int" && step.value.value === 1)
    return [{ kind: "forRange", name: initName, from, to: cond.right,
             inclusive: cond.op === "<=", body }];
  return [{ kind: "forC", init, cond, step, body }];
}

/** val/var/final/const/Type name [= init]; local def/fn; pattern binding T2.
 *  Returns null (consuming nothing) when the statement is not a declaration. */
function tryLocalDecl(p: DSParser, keepSemi = false): Stmt[] | null {
  const lang = p.lang;
  const t = p.peek();
  if (lang === "scala" && t.value === "def") {
    const fn = parseScalaDef(p);
    return [{ kind: "let", name: fn.name, mutable: false,
              init: { kind: "lambda", params: fn.params, ret: fn.ret, body: fn.body, async: fn.async } }];
  }
  if (lang === "scala" && (t.value === "implicit" || t.value === "given")) {
    const from = p.pos;
    const text = skipDecl(p);
    t2(p.losses, `scala/${t.value}`, `${t.value} declaration is native-only`);
    return [{ kind: "native", source: text || tokenText(p, from, p.pos), lang }];
  }
  if (lang === "scala" && (t.value === "val" || t.value === "var" ||
      (t.value === "lazy" && p.peek(1).value === "val"))) {
    if (t.value === "lazy") {
      p.next();
      t1(p.losses, "scala/lazy", "lazy val bridged as val; deferred evaluation not preserved");
    }
    const kw = p.next().value;
    if (p.is("(") || p.is("{") || p.is("[") ||
        (p.peek().kind === "ident" && /^[A-Z]/.test(p.peek().value) &&
         p.peek(1).value === "(")) {
      // pattern binding: val (a, b) = pair / val Some(x) = opt
      const tmp = `__pat${patSeq2++}`;
      const binds = parsePatternBindsDS(p, { kind: "name", name: tmp });
      if (binds && p.match("=")) {
        const init = p.parseExpr();
        if (!keepSemi) p.match(";");
        t1(p.losses, "scala/pattern", "pattern binding lowered to temp + index/member lets");
        return [{ kind: "let", name: tmp, mutable: false, init },
          ...binds.map((b): Stmt => ({ kind: "let", name: b.name,
            mutable: kw === "var", init: b.value }))];
      }
      let depth = 0;
      while (!p.eof() && !(depth === 0 && p.is("="))) {
        if (["(", "[", "{"].includes(p.peek().value)) depth++;
        if ([")", "]", "}"].includes(p.peek().value)) depth--;
        p.next();
      }
      p.expect("=");
      const init = p.parseExpr();
      if (!keepSemi) p.match(";");
      t2(p.losses, "scala/pattern", "pattern binding is native-only");
      return [{ kind: "let", name: "_pattern", mutable: kw === "var", init }];
    }
    const name = p.ident();
    let type: Type | undefined;
    if (p.match(":")) type = parseType(p);
    let init: Expr | undefined;
    if (p.match("=")) init = wrapPlaceholder(p.parseExpr(), p.losses);
    if (!keepSemi) p.match(";");
    return [{ kind: "let", name, type, mutable: kw === "var", init }];
  }
  if (lang === "dart") {
    // local function: [Type] name(params) (=> | { | async)
    const fn = tryDartFn(p, true);
    if (fn) return [{ kind: "let", name: fn.name, mutable: false,
                       init: { kind: "lambda", params: fn.params, ret: fn.ret, body: fn.body, async: fn.async } }];
    let mutable = true;
    let sawKw = false;
    if (t.value === "late") {
      p.next();
      t1(p.losses, "dart/late", "late bridged as plain declaration; lazy initialisation not preserved");
      sawKw = true;
    }
    if (["var", "final", "const"].includes(p.peek().value)) {
      const kw = p.next().value;
      mutable = kw === "var";
      sawKw = true;
    }
    // [Type] name [= init] (, name2 [= init2])* ;
    const save = p.pos, mark = p.losses.entries.length;
    let type: Type | undefined;
    if (!(sawKw && ["(", "[", "{"].includes(p.peek().value))) {
      try {
        const ty = parseType(p);
        if (p.peek().kind === "ident" && !KEYWORDS.has(p.peek().value)) type = ty;
        else throw new Error("not a typed declaration");
      } catch { p.pos = save; p.losses.entries.length = mark; }
    }
    if (!sawKw && !type) return null;
    if (p.is("(") || p.is("[") || p.is("{")) {
      // pattern declaration: var (a, b) = record / var [x, ...rest] = xs
      const tmp = `__pat${patSeq2++}`;
      const binds = parsePatternBindsDS(p, { kind: "name", name: tmp });
      if (binds && p.match("=")) {
        const init = p.parseExpr();
        if (!keepSemi) p.match(";");
        t1(p.losses, "dart/pattern", "pattern declaration lowered to temp + index/member lets");
        return [{ kind: "let", name: tmp, mutable: false, init },
          ...binds.map((b): Stmt => ({ kind: "let", name: b.name, mutable, init: b.value }))];
      }
      if (p.is("(")) skipBalanced(p, "(", ")");
      else if (p.is("[")) skipBalanced(p, "[", "]");
      else if (p.is("{")) skipBalanced(p, "{", "}");
      p.expect("=");
      const init = p.parseExpr();
      if (!keepSemi) p.match(";");
      t2(p.losses, "dart/pattern", "pattern declaration is native-only");
      return [{ kind: "let", name: "_pattern", mutable, init }];
    }
    if (p.peek().kind !== "ident" || KEYWORDS.has(p.peek().value)) {
      if (!sawKw) { p.pos = save; p.losses.entries.length = mark; return null; }
      throw new Error(`dart: expected variable name got "${p.peek().value}" line ${p.peek().span.line}`);
    }
    const decls: Stmt[] = [];
    for (;;) {
      const name = p.ident();
      let init: Expr | undefined;
      if (p.match("=")) init = p.parseExpr();
      decls.push({ kind: "let", name, type, mutable, init });
      if (!p.match(",")) break;
    }
    if (!keepSemi) p.match(";");
    return decls;
  }
  return null;
}

/** Dart fn/getter/setter if the tokens ahead form one; else null.
 *  Consumes nothing on null. `local` forbids bodyless declarations. */
function tryDartFn(p: DSParser, local: boolean): FnParts | null {
  const save = p.pos, mark = p.losses.entries.length;
  const fail = () => { p.pos = save; p.losses.entries.length = mark; return null; };
  try {
    let ret: Type | undefined;
    // getter: [Type] get name (=> | {)
    let i = p.pos;
    if (p.toks[i]?.value !== "get") {
      // optional return type: try type then require name/get/operator next
      try {
        const ty = parseType(p);
        if (p.peek().kind === "ident" || p.is("get") || p.is("set") || p.is("operator"))
          ret = ty;
        else return fail();
      } catch { p.pos = save; p.losses.entries.length = mark; }
    }
    if (p.is("get") && p.peek(1).kind === "ident") {
      p.next();
      const name = p.ident();
      if (!p.is("=>") && !p.is("{")) return fail();
      const gb = dartFnBody(p, ret);
      return { name, params: [], ret, body: gb.body, async: gb.async };
    }
    if (p.is("set") && p.peek(1).kind === "ident") {
      p.next();
      const name = p.ident();
      const params = parseParams(p);
      const sb = dartFnBody(p, T.void);
      return { name: `set_${name}`, params, ret: T.void, body: sb.body, async: sb.async };
    }
    if (p.is("operator")) {
      p.next();
      const op = p.next().value;
      const params = parseParams(p);
      const ob = dartFnBody(p, ret);
      t2(p.losses, "dart/operator-method", `operator ${op} method is native-only`);
      return { name: `operator_${op.replace(/[^A-Za-z0-9]/g, "_")}`, params, ret, body: ob.body, async: ob.async };
    }
    // get/set are also ordinary method names when followed by `(`
    if (p.peek().kind !== "ident" ||
        (KEYWORDS.has(p.peek().value) &&
         !(["get", "set"].includes(p.peek().value) && p.peek(1).value === "(")))
      return fail();
    const name = p.next().value;
    if (p.is("<")) skipTypeParams(p);
    if (!p.is("(")) return fail();
    const close = matching(p, p.pos);
    const after = close >= 0 ? p.toks[close + 1]?.value : undefined;
    const after2 = close >= 0 ? p.toks[close + 2]?.value : undefined;
    const isFn = after === "{" || after === "=>" ||
      ((after === "async" || after === "sync") && (after2 === "{" || after2 === "=>" || after2 === "*")) ||
      (!local && after === ";" && ret !== undefined);
    if (!isFn) return fail();
    const params = parseParams(p);
    const fb = dartFnBody(p, ret);
    // Future<T> return of an async fn unwraps to T in IR
    const ret2 = fb.async && ret?.kind === "named" && ret.name === "Future"
      ? ret.args?.[0] : ret;
    return { name, params, ret: ret2, body: fb.body, async: fb.async };
  } catch { return fail(); }
}

// ------------------------------------------------------------- declarations

type Member = {
  kind: "field" | "method" | "staticField" | "staticMethod" | "const";
  name: string; type?: Type; init?: Expr;
  params?: Param[]; ret?: Type; body?: Stmt[]; async?: boolean;
};

/** Rewrite this.x / bare field & sibling-method references in a method body
 *  to self.x / Class_method(self, ...) (or Class_member for statics). */
function rewriteMembers(body: Stmt[], cls: string, fields: Set<string>,
                        methods: Set<string>, statics: Set<string>,
                        selfParam: boolean): Stmt[] {
  const bound = new Set<string>();
  const collect = (node: unknown) => {
    if (Array.isArray(node)) { node.forEach(collect); return; }
    if (!node || typeof node !== "object") return;
    const o = node as Record<string, unknown>;
    if (o.kind === "let") bound.add(o.name as string);
    if (o.kind === "lambda")
      (o.params as Param[]).forEach((x) => bound.add(x.name));
    if (o.kind === "forEach" || o.kind === "forRange") bound.add(o.name as string);
    for (const k of Object.keys(o)) collect(o[k]);
  };
  collect(body);
  const self: Expr = { kind: "name", name: "self" };
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== "object") return node;
    const o = { ...(node as Record<string, unknown>) };
    if (o.kind === "call") {
      const callee = o.callee as Expr;
      const args = (o.args as Expr[]).map((a) => walk(a) as Expr);
      if (callee.kind === "name" && methods.has(callee.name) && !bound.has(callee.name))
        return { kind: "call", callee: { kind: "name", name: `${cls}_${callee.name}` },
                 args: selfParam ? [self, ...args] : args };
      if (callee.kind === "member" && callee.object.kind === "name" &&
          callee.object.name === "this" && methods.has(callee.name))
        return { kind: "call", callee: { kind: "name", name: `${cls}_${callee.name}` },
                 args: selfParam ? [self, ...args] : args };
      o.callee = walk(callee); o.args = args;
      return o;
    }
    if (o.kind === "member" && (o.object as Expr).kind === "name" &&
        ((o.object as Extract<Expr, { kind: "name" }>).name === "this")) {
      const field = o.name as string;
      if (statics.has(field)) return { kind: "name", name: `${cls}_${field}` };
      return selfParam ? { kind: "member", object: self, name: field }
                       : { kind: "name", name: `${cls}_${field}` };
    }
    if (o.kind === "name") {
      const name = o.name as string;
      if (name === "this" && selfParam) return self;
      if (!bound.has(name) && fields.has(name))
        return selfParam ? { kind: "member", object: self, name }
                         : { kind: "name", name: `${cls}_${name}` };
      if (!bound.has(name) && statics.has(name))
        return { kind: "name", name: `${cls}_${name}` };
      return o;
    }
    for (const k of Object.keys(o)) o[k] = walk(o[k]);
    return o;
  };
  return walk(body) as Stmt[];
}

function membersToDecls(p: DSParser, cls: string, members: Member[],
                        ctorFields: { name: string; type?: Type }[]): Decl[] {
  const fields = [...ctorFields];
  for (const m of members)
    if (m.kind === "field") {
      const existing = fields.find((f) => f.name === m.name);
      if (existing) existing.type = existing.type ?? m.type;
      else fields.push({ name: m.name, type: m.type });
    }
  const fieldNames = new Set(fields.map((f) => f.name));
  const methodNames = new Set(members.filter((m) => m.kind === "method").map((m) => m.name));
  const staticNames = new Set(members
    .filter((m) => m.kind === "staticField" || m.kind === "staticMethod" || m.kind === "const")
    .map((m) => m.name));
  const decls: Decl[] = [{ kind: "struct", name: cls, fields, exported: true }];
  for (const m of members) {
    if (m.kind === "field") {
      if (m.init)
        t1(p.losses, `${p.lang}/field-init`, `field initializer ${cls}.${m.name} dropped; IR struct fields have no defaults`);
    } else if (m.kind === "staticField" || m.kind === "const") {
      decls.push({ kind: "const", name: `${cls}_${m.name}`, type: m.type,
                   value: m.init ?? { kind: "null" }, exported: true });
    } else if (m.kind === "method") {
      const params = m.params ?? [];
      const body = rewriteMembers(m.body ?? [], cls, fieldNames, methodNames, staticNames, true);
      decls.push({ kind: "fn", name: `${cls}_${m.name}`,
                   params: [{ name: "self", type: T.named(cls) }, ...params],
                   ret: m.ret, body, async: m.async, exported: true });
    } else if (m.kind === "staticMethod") {
      const body = rewriteMembers(m.body ?? [], cls, fieldNames, methodNames, staticNames, false);
      decls.push({ kind: "fn", name: `${cls}_${m.name}`, params: m.params ?? [],
                   ret: m.ret, body, async: m.async, exported: true });
    }
  }
  return decls;
}

/** Consume extends/with/implements/derives clauses up to { or ; or newline. */
function heritage(p: DSParser, cls: string) {
  for (;;) {
    if (p.is("extends")) {
      p.next();
      const sup = parseType(p);
      t1(p.losses, `${p.lang}/inheritance`,
        `${cls} extends ${typeName(p.cfg, sup)}: inheritance dropped in IR struct`);
      if (p.is("(")) p.parseCallArgs(); // Scala super ctor args
    } else if (p.is("with")) {
      p.next();
      const mix = parseType(p);
      t1(p.losses, p.lang === "dart" ? "dart/mixin" : "scala/trait",
        `${typeName(p.cfg, mix)} mixed in with 'with' dropped; composition/linearisation not in IR`);
      while (p.match(",")) parseType(p);
    } else if (p.is("on")) {
      p.next();
      const on = parseType(p);
      t1(p.losses, `${p.lang}/extension-on`,
        `extension/mixin on ${typeName(p.cfg, on)} lowered to plain class; receiver type not in IR`);
      while (p.match(",")) parseType(p);
    } else if (p.is("implements")) {
      p.next();
      parseType(p);
      while (p.match(",")) parseType(p);
      t1(p.losses, "dart/implements", "implements clause dropped; interface conformance not in IR");
    } else if (p.is("derives")) {
      p.next();
      parseType(p);
      while (p.match(",")) parseType(p);
      t1(p.losses, "scala/derives", "derives clause dropped; typeclass instances not in IR");
    } else return;
  }
}

/** Members -> IR class decl (trait / abstract class / interface form),
 *  keeping method signatures instead of flattening to struct + fns. */
function classDeclFromMembers(cls: string, members: Member[],
    ctorFields: { name: string; type?: Type }[]): Decl[] {
  const fields = [...ctorFields];
  for (const m of members)
    if (m.kind === "field" && !fields.some((f) => f.name === m.name))
      fields.push({ name: m.name, type: m.type });
  const methods = members
    .filter((m) => m.kind === "method" || m.kind === "staticMethod")
    .map((m) => ({ name: m.name, params: m.params ?? [], ret: m.ret,
      body: m.body ?? [], async: m.async, static: m.kind === "staticMethod" }));
  const extra: Decl[] = members
    .filter((m) => m.kind === "staticField" || m.kind === "const")
    .map((m) => ({ kind: "const", name: `${cls}_${m.name}`, type: m.type,
      value: m.init ?? { kind: "null" }, exported: true }));
  return [{ kind: "class", name: cls, fields, methods, exported: true }, ...extra];
}

function parseClass(p: DSParser, modifiers: Set<string>): Decl[] {
  const lang = p.lang;
  const kw = p.next().value; // class | trait
  const asClassDecl = kw === "trait" || modifiers.has("abstract") ||
    modifiers.has("interface");
  const name = p.ident();
  if (lang === "dart" && p.is("<")) skipTypeParams(p);
  if (lang === "scala" && p.is("[")) skipTypeParams(p);
  const ctorFields: { name: string; type?: Type }[] = [];
  if (lang === "scala" && p.is("(")) {
    // primary constructor: val/var/plain params become fields
    const params = parseParams(p);
    for (const param of params)
      ctorFields.push({ name: param.name, type: param.type });
    if (params.some((x) => !fieldParams.has(x)) && !modifiers.has("case"))
      t1(p.losses, "scala/ctor-params", `plain primary constructor parameters of ${name} bridged as fields`);
    if (p.is("(")) { // additional param list (implicit/using)
      const extra = parseParams(p);
      void extra;
    }
  }
  heritage(p, name);
  const members: Member[] = [];
  if (p.match(";"))
    return asClassDecl ? classDeclFromMembers(name, members, ctorFields)
                       : membersToDecls(p, name, members, ctorFields);
  if (!p.is("{"))
    return asClassDecl ? classDeclFromMembers(name, members, ctorFields)
                       : membersToDecls(p, name, members, ctorFields);
  p.next();
  for (;;) {
    p.skipSemis();
    if (p.eof() || p.is("}")) break;
    if (p.peek().kind === "comment") { p.next(); continue; }
    skipAnnotations(p);
    const mods = new Set<string>();
    while (["static", "final", "const", "late", "abstract", "override",
            "private", "protected", "public", "external", "covariant",
            "sealed", "lazy", "inline", "open", "transparent"].includes(p.peek().value) &&
           !(p.peek().value === "final" && lang === "dart" && p.peek(1).value === "class")) {
      const mod = p.next().value;
      mods.add(mod);
      if (mod === "inline")
        t2(p.losses, "scala/inline", "inline definition is native-only (macro)");
    }
    if (p.is("implicit") || p.is("given")) {
      const kw = p.next().value;
      skipDecl(p);
      t2(p.losses, `scala/${kw}`, `${kw} member is native-only`);
      continue;
    }
    if (p.is("factory")) {
      p.next();
      // factory Name[.named](params) (=> expr; | { body } | = redirect;)
      if (p.peek().kind === "ident") p.next();
      let named: string | undefined;
      if (p.match(".")) named = p.ident();
      const params = p.is("(") ? parseParams(p) : [];
      let body: Stmt[] = [];
      if (p.match("=>")) { body = [{ kind: "return", value: p.parseExpr() }]; p.match(";"); }
      else if (p.match("=")) { body = [{ kind: "return", value: p.parseExpr() }]; p.match(";"); }
      else if (p.is("{")) { p.next(); body = parseBlockStmts(p); p.expect("}"); }
      else p.match(";");
      t1(p.losses, "dart/factory-constructor",
        "factory constructor lowered to static method; caching/identity not preserved");
      members.push({ kind: "staticMethod", name: named ?? "create",
        params, ret: T.named(name), body });
      continue;
    }
    if (p.is("type") && lang === "scala") {
      p.next();
      const aliasName = p.ident();
      if (p.is("[")) skipTypeParams(p);
      if (p.match("=")) {
        const ty = parseType(p);
        members.push({ kind: "const", name: aliasName, init: { kind: "null" } });
        void ty;
        t1(p.losses, "scala/type-member", `type member ${aliasName} dropped to a null const`);
      }
      p.match(";");
      continue;
    }
    if (lang === "scala" && p.is("def")) {
      const fn = parseScalaDef(p);
      members.push({ kind: mods.has("static") ? "staticMethod" : "method",
                     name: fn.name, params: fn.params, ret: fn.ret, body: fn.body, async: fn.async });
      continue;
    }
    if (lang === "scala" && (p.is("val") || p.is("var"))) {
      const kw = p.next().value;
      const fieldName = p.ident();
      let type: Type | undefined;
      if (p.match(":")) type = parseType(p);
      let init: Expr | undefined;
      if (p.match("=")) init = p.parseExpr();
      p.match(";");
      members.push({ kind: "field", name: fieldName, type, init });
      void kw;
      continue;
    }
    if (lang === "dart") {
      // constructor: Name(...) [: inits] ({ body } | ; | = redirect)
      if (p.peek().value === name && (p.peek(1).value === "(" || p.peek(1).value === ".")) {
        p.next();
        let named: string | undefined;
        if (p.match(".")) named = p.ident();
        const params = parseParams(p);
        for (const param of params)
          if (fieldParams.has(param) &&
              !ctorFields.some((f) => f.name === param.name))
            ctorFields.push({ name: param.name, type: param.type });
        if (p.match(":")) {
          // initializer list: field = expr, super(...)
          for (;;) {
            if (p.is("super") || p.is("this")) {
              p.next();
              if (p.match(".")) p.ident();
              if (p.is("(")) p.parseCallArgs();
              t1(p.losses, "dart/ctor-initializer", "super/redirecting constructor call dropped");
            } else {
              const field = p.ident();
              p.expect("=");
              const v = p.parseExpr();
              const member = members.find((m) => m.kind === "field" && m.name === field);
              if (member) member.init = v;
              else members.push({ kind: "field", name: field, init: v });
            }
            if (!p.match(",")) break;
          }
        }
        if (p.match("=")) { // redirecting constructor
          p.parseExpr();
          p.match(";");
          t2(p.losses, "dart/redirecting-constructor", "redirecting constructor is native-only");
        } else if (p.is("{")) {
          p.next();
          const body = parseBlockStmts(p);
          p.expect("}");
          const trivial = body.every((s) => s.kind === "assign" &&
            s.target.kind === "member" && s.target.object.kind === "name" &&
            s.target.object.name === "this");
          for (const s of body)
            if (s.kind === "assign" && s.target.kind === "member" &&
                !ctorFields.some((f) => f.name === (s.target as Extract<Expr, { kind: "member" }>).name) &&
                !members.some((m) => m.name === (s.target as Extract<Expr, { kind: "member" }>).name))
              members.push({ kind: "field", name: (s.target as Extract<Expr, { kind: "member" }>).name });
          if (!trivial)
            t2(p.losses, "dart/constructor-body",
              `constructor body of ${name}${named ? "." + named : ""} beyond field assignment is native-only`);
          else if (named)
            t1(p.losses, "dart/named-constructor", `named constructor ${name}.${named} dropped`);
        } else p.match(";");
        continue;
      }
      const fn = tryDartFn(p, false);
      if (fn) {
        members.push({ kind: mods.has("static") ? "staticMethod" : "method",
                       name: fn.name, params: fn.params, ret: fn.ret, body: fn.body, async: fn.async });
        continue;
      }
      // field(s): [Type] name [= init] (, ...)* ;
      const save = p.pos, mark = p.losses.entries.length;
      let type: Type | undefined;
      try {
        const ty = parseType(p);
        if (p.peek().kind === "ident" && !KEYWORDS.has(p.peek().value)) type = ty;
        else throw new Error("not a field");
      } catch { p.pos = save; p.losses.entries.length = mark; }
      if (p.peek().kind !== "ident") throw new Error(
        `dart: expected class member got "${p.peek().value}" line ${p.peek().span.line}`);
      for (;;) {
        const fieldName = p.ident();
        let init: Expr | undefined;
        if (p.match("=")) init = p.parseExpr();
        members.push({
          kind: mods.has("static") || mods.has("const") ? "staticField" : "field",
          name: fieldName, type, init,
        });
        if (!p.match(",")) break;
      }
      p.match(";");
      continue;
    }
    // Scala nested class/object/enum inside a class: flatten with prefix
    if (p.is("class") || p.is("object") || p.is("enum")) {
      const nested = parseTypeDecl(p, new Set());
      for (const d of nested) {
        if (d.kind === "struct") members.push({ kind: "field", name: d.name, type: T.named(d.name) });
        else if (d.kind === "fn")
          members.push({ kind: "staticMethod", name: d.name, params: d.params, ret: d.ret, body: d.body });
      }
      t1(p.losses, "scala/nested-type", "nested type flattened into enclosing class members");
      continue;
    }
    // unknown Scala member: skip one statement-ish chunk, reported
    const text = skipDecl(p);
    t1(p.losses, "scala/class-member", `unrecognised class member dropped: ${text.slice(0, 60)}`);
  }
  p.expect("}");
  return asClassDecl ? classDeclFromMembers(name, members, ctorFields)
                     : membersToDecls(p, name, members, ctorFields);
}

function parseEnum(p: DSParser): Decl[] {
  const lang = p.lang;
  p.expect("enum");
  const name = p.ident();
  if (lang === "dart" && p.is("<")) skipTypeParams(p);
  if (lang === "scala" && p.is("[")) skipTypeParams(p);
  if (lang === "scala" && p.is("(")) parseParams(p); // enum ctor params
  heritage(p, name);
  const variants: { name: string; value?: Expr }[] = [];
  const extra: Decl[] = [];
  if (!p.is("{")) return [{ kind: "enum", name, variants: [], exported: true }];
  p.next();
  if (lang === "scala") {
    for (;;) {
      p.skipSemis();
      if (p.eof() || p.is("}")) break;
      skipAnnotations(p);
      if (p.match("case")) {
        for (;;) {
          const vn = p.ident();
          let value: Expr | undefined;
          if (p.is("(")) {
            p.next();
            if (!p.is(")")) {
              value = p.parseExpr();
              while (p.match(",")) p.parseExpr();
            }
            p.expect(")");
            t1(p.losses, "scala/enum-payload", "enum case payload bridged to first-arg value const");
          }
          variants.push({ name: vn, value });
          if (p.is("extends")) { p.next(); parseType(p); }
          if (!p.match(",")) break;
          if (p.is("case") || p.is("}")) break;
        }
      } else if (p.is("def")) {
        const fn = parseScalaDef(p);
        extra.push({ kind: "fn", name: `${name}_${fn.name}`,
                     params: [{ name: "self", type: T.named(name) }, ...fn.params],
                     ret: fn.ret, body: fn.body, exported: true });
        t1(p.losses, "scala/enum-method", `enum method ${fn.name} bridged as ${name}_${fn.name}(self, ...)`);
      } else if (p.is("val") || p.is("var")) {
        skipDecl(p);
        t1(p.losses, "scala/enum-field", "enum field dropped");
      } else {
        skipDecl(p);
        t1(p.losses, "scala/enum-member", "unrecognised enum member dropped");
      }
    }
  } else {
    // Dart: variants until ; (enhanced) or }
    for (;;) {
      p.skipSemis();
      if (p.eof() || p.is("}") || p.is(";")) break;
      skipAnnotations(p);
      const vn = p.ident();
      let value: Expr | undefined;
      if (p.is("(")) {
        const args = p.parseCallArgs(); // enhanced-enum variant args
        value = args[0];
        if (args.length > 1)
          t1(p.losses, "dart/enhanced-enum", "enhanced enum variant args beyond the first dropped");
      }
      variants.push({ name: vn, value });
      if (!p.match(",")) break;
    }
    if (p.match(";")) {
      // enhanced enum members: fields/methods after the variant list
      let depth = 1;
      const from = p.pos;
      while (depth > 0 && !p.eof()) {
        const v = p.next().value;
        if (v === "{") depth++;
        else if (v === "}") depth--;
      }
      p.pos--; // leave closing brace for expect below
      if (p.pos > from)
        t1(p.losses, "dart/enhanced-enum", "enhanced enum members dropped; variants kept");
    }
  }
  p.expect("}");
  return [...enumValueDecls(name, variants, lang, p.losses, true), ...extra];
}

function parseObject(p: DSParser): Decl[] {
  p.expect("object");
  const name = p.ident();
  heritage(p, name);
  const decls: Decl[] = [];
  t1(p.losses, "scala/object", `object ${name} flattened to ${name}_* declarations`);
  if (!p.is("{")) return decls;
  p.next();
  const members: Member[] = [];
  for (;;) {
    p.skipSemis();
    if (p.eof() || p.is("}")) break;
    if (p.peek().kind === "comment") { p.next(); continue; }
    skipAnnotations(p);
    while (["private", "protected", "final", "override", "lazy", "inline"].includes(p.peek().value))
      p.next();
    if (p.is("def")) {
      const fn = parseScalaDef(p);
      members.push({ kind: "staticMethod", name: fn.name, params: fn.params, ret: fn.ret, body: fn.body });
    } else if (p.is("val") || p.is("var")) {
      p.next();
      const fieldName = p.ident();
      let type: Type | undefined;
      if (p.match(":")) type = parseType(p);
      let init: Expr | undefined;
      if (p.match("=")) init = p.parseExpr();
      p.match(";");
      members.push({ kind: "staticField", name: fieldName, type, init });
    } else if (p.is("implicit") || p.is("given")) {
      const kw = p.next().value;
      skipDecl(p);
      t2(p.losses, `scala/${kw}`, `${kw} member is native-only`);
    } else if (p.is("class") || p.is("object") || p.is("enum")) {
      decls.push(...parseTypeDecl(p, new Set()));
    } else {
      const text = skipDecl(p);
      t1(p.losses, "scala/object-member", `unrecognised object member dropped: ${text.slice(0, 60)}`);
    }
  }
  p.expect("}");
  const staticNames = new Set(members.map((m) => m.name));
  for (const m of members) {
    if (m.kind === "staticMethod")
      decls.push({ kind: "fn", name: `${name}_${m.name}`, params: m.params ?? [],
                   ret: m.ret,
                   body: rewriteMembers(m.body ?? [], name, new Set(), staticNames, staticNames, false),
                   exported: true });
    else
      decls.push({ kind: "const", name: `${name}_${m.name}`, type: m.type,
                   value: m.init ?? { kind: "null" }, exported: true });
  }
  return decls;
}

/** class/enum/object/trait/mixin/extension dispatch (modifiers consumed). */
function parseTypeDecl(p: DSParser, modifiers: Set<string>): Decl[] {
  const lang = p.lang;
  if (p.is("class")) return parseClass(p, modifiers);
  if (p.is("enum")) return parseEnum(p);
  if (lang === "scala" && p.is("object")) return parseObject(p);
  if (lang === "scala" && p.is("trait")) {
    t1(p.losses, "scala/trait", "trait lifted as interface-class; mixin composition not in IR");
    return parseClass(p, modifiers);
  }
  if (p.is("mixin") || p.is("extension") || p.is("trait")) {
    const kw = p.peek().value;
    // Scala extension (x: T) def ... stays native; named Dart
    // mixin/extension and trait lift as classes (composition T1).
    if (kw === "extension" && p.peek(1).value === "(") {
      const text = skipDecl(p);
      t2(p.losses, `${lang}/extension`, "extension methods are native-only");
      return [{ kind: "native", source: text, lang }];
    }
    const save = p.pos, mark = p.losses.entries.length;
    try {
      const decls = parseClass(p, modifiers);
      t1(p.losses, `${lang}/${kw}`,
        `${kw} declaration lowered to class; composition/receiver semantics not in IR`);
      return decls;
    } catch {
      p.pos = save; p.losses.entries.length = mark;
      const text = skipDecl(p);
      t2(p.losses, `${lang}/${kw}`, `${kw} declaration is native-only in this subset`);
      return [{ kind: "native", source: text, lang }];
    }
  }
  throw new Error(`${lang}: expected type declaration got "${p.peek().value}" line ${p.peek().span.line}`);
}

function liftModule(cfg: Cfg, source: string): { module: Module; losses: Losses } {
  const losses = new Losses();
  const p = makeParser(cfg, source, losses);
  const lang = cfg.lang;
  const decls: Decl[] = [];
  let moduleName: string | undefined;
  const pushMain = (stmts: Stmt[]) => {
    const prev = decls[decls.length - 1];
    if (prev?.kind === "fn" && prev.name === "_main") prev.body.push(...stmts);
    else decls.push({ kind: "fn", name: "_main", params: [], body: stmts });
  };

  while (!p.eof()) {
    p.skipSemis();
    if (p.eof()) break;
    const t = p.peek();
    if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
    skipAnnotations(p);
    if (p.eof()) break;
    const modifiers = new Set<string>();
    while (["abstract", "sealed", "final", "base", "interface", "open",
            "private", "protected", "public", "case", "inline", "opaque",
            "transparent", "macro"].includes(p.peek().value) &&
           ["class", "enum", "object", "trait", "def", "val", "var", "type",
            "given", "extension", "abstract", "sealed", "final", "base",
            "interface", "open", "case", "inline", "opaque"].includes(p.peek(1).value)) {
      const mod = p.next().value;
      modifiers.add(mod);
      if (mod === "sealed" || mod === "abstract" || mod === "final" || mod === "base" ||
          mod === "interface" || mod === "open" || mod === "transparent")
        t1(losses, `${lang}/modifier`, `${mod} modifier dropped; exhaustiveness/access not in IR`);
      if (mod === "inline" || mod === "macro")
        t2(losses, `scala/${mod}`, `${mod} definition is native-only (macro)`);
      if (mod === "opaque")
        t2(losses, "scala/opaque", "opaque type is native-only");
    }

    if (p.is("package") && lang === "scala") {
      p.next();
      let name = p.ident();
      while (p.match(".")) name += "." + p.ident();
      moduleName = name;
      p.match(";");
      if (p.is("{")) {
        // package foo { ... } — members lift as top-level, reported
        t1(losses, "scala/package-block", "package block flattened to top-level declarations");
        p.next();
        // fall through: closing brace handled by stray-brace skip below
      }
      continue;
    }
    if (p.is("library") && lang === "dart") {
      p.next();
      if (p.peek().kind === "ident") {
        moduleName = p.next().value;
        while (p.match(".")) moduleName += "." + p.ident();
      }
      p.match(";");
      continue;
    }
    if (p.is("part") && lang === "dart") {
      const text = skipDecl(p);
      t2(losses, "dart/part", "part/part-of library splitting is native-only");
      decls.push({ kind: "native", source: text, lang });
      continue;
    }
    if (p.is("import") || p.is("export")) {
      const kw = p.next().value;
      if (lang === "dart") {
        const srcTok = p.next();
        const src = srcTok.kind === "str" ? srcTok.value : srcTok.value;
        let alias: string | undefined;
        let names: string[] | undefined;
        for (;;) {
          if (p.match("as")) alias = p.ident();
          else if (p.match("show")) {
            names = [p.ident()];
            while (p.match(",")) names.push(p.ident());
          } else if (p.match("hide")) {
            const hidden = [p.ident()];
            while (p.match(",")) hidden.push(p.ident());
            t1(losses, "dart/import-hide", `hide ${hidden.join(", ")} dropped from import`);
          } else if (p.is("deferred")) {
            p.next();
            t1(losses, "dart/deferred-import", "deferred import bridged as plain import");
          } else break;
        }
        p.match(";");
        if (kw === "export") {
          t2(losses, "dart/export", "export directive is native-only");
          decls.push({ kind: "native", source: `export '${src}';`, lang });
        } else decls.push({ kind: "import", source: src, names, alias });
      } else {
        // Scala: import a.b.C / a.b.{C, D as E} / a.b._
        let src = p.ident();
        let names: string[] | undefined;
        let alias: string | undefined;
        for (;;) {
          if (p.is(".") && p.peek(1).value === "{") {
            p.next(); p.next();
            names = [];
            while (!p.is("}") && !p.eof()) {
              if (p.is("_") || p.is("*")) { p.next(); names.push("_"); }
              else {
                const n = p.ident();
                if (p.match("as") || p.match("=>")) {
                  const a = p.ident();
                  t1(losses, "scala/import-alias", `import alias ${n} as ${a} dropped`);
                  names.push(n);
                } else names.push(n);
              }
              if (!p.match(",")) break;
            }
            p.expect("}");
            break;
          }
          if (p.is(".") && (p.peek(1).kind === "ident" || p.peek(1).value === "_" || p.peek(1).value === "*")) {
            p.next();
            const seg = p.next().value;
            if (seg === "_" || seg === "*") { names = ["_"]; break; }
            src += "." + seg;
            continue;
          }
          break;
        }
        if (p.match("as")) alias = p.ident();
        p.match(";");
        decls.push({ kind: "import", source: src, names, alias });
      }
      continue;
    }
    if (p.is("class") || p.is("enum") || p.is("trait") || p.is("mixin") ||
        p.is("extension") || (lang === "scala" && p.is("object"))) {
      decls.push(...parseTypeDecl(p, modifiers));
      continue;
    }
    if (lang === "dart" && p.is("typedef")) {
      p.next();
      // typedef F = Ret Function(Params); | typedef Ret F(Params);
      const save = p.pos, mark = losses.entries.length;
      try {
        const name = p.ident();
        if (p.is("<")) skipTypeParams(p);
        p.expect("=");
        const ty = parseType(p);
        p.match(";");
        decls.push({ kind: "alias", name, type: ty });
      } catch {
        p.pos = save; losses.entries.length = mark;
        const ret = parseType(p);
        const name = p.ident();
        if (p.is("<")) skipTypeParams(p);
        const params = parseParams(p).map((x) => x.type ?? T.any);
        p.match(";");
        decls.push({ kind: "alias", name, type: { kind: "fn", params, ret } });
      }
      continue;
    }
    if (lang === "scala" && p.is("type")) {
      p.next();
      const name = p.ident();
      if (p.is("[")) skipTypeParams(p);
      if (p.match("=")) {
        const ty = parseType(p);
        p.match(";");
        decls.push({ kind: "alias", name, type: ty });
      } else {
        t1(losses, "scala/abstract-type", `abstract type ${name} bridged as alias to Any`);
        decls.push({ kind: "alias", name, type: T.any });
      }
      continue;
    }
    if (lang === "scala" && (p.is("given") || p.is("implicit"))) {
      const kw = p.peek().value;
      const text = skipDecl(p);
      t2(losses, `scala/${kw}`, `${kw} declaration is native-only`);
      decls.push({ kind: "native", source: text, lang });
      continue;
    }
    if (lang === "scala" && p.is("def")) {
      const fn = parseScalaDef(p);
      decls.push({ kind: "fn", name: fn.name, params: fn.params, ret: fn.ret,
                   body: fn.body, async: fn.async, exported: true });
      continue;
    }
    if (lang === "scala" && (p.is("val") || p.is("var") ||
        (p.is("lazy") && p.peek(1).value === "val"))) {
      const stmts = tryLocalDecl(p) ?? [];
      for (const s of stmts)
        if (s.kind === "let") {
          if (s.mutable)
            t1(losses, "scala/top-var", `top-level var ${s.name} bridged as const decl; mutability not preserved`);
          decls.push({ kind: "const", name: s.name, type: s.type,
                       value: s.init ?? { kind: "null" }, exported: true });
        } else pushMain([s]);
      continue;
    }
    if (lang === "dart") {
      const fn = tryDartFn(p, false);
      if (fn) {
        decls.push({ kind: "fn", name: fn.name, params: fn.params, ret: fn.ret,
                     body: fn.body, async: fn.async, exported: true });
        continue;
      }
      // top-level var/final/const/Type name = value;
      const save = p.pos, mark = losses.entries.length;
      const stmts = tryLocalDecl(p);
      if (stmts && stmts.every((s) => s.kind === "let")) {
        for (const s of stmts as Extract<Stmt, { kind: "let" }>[]) {
          if (s.mutable)
            t1(losses, "dart/top-var", `top-level variable ${s.name} bridged as const decl; mutability not preserved`);
          decls.push({ kind: "const", name: s.name, type: s.type,
                       value: s.init ?? { kind: "null" }, exported: true });
        }
        continue;
      }
      p.pos = save; losses.entries.length = mark;
    }
    if (p.is("}")) { p.next(); continue; } // package-block close
    pushMain(parseStmt(p));
  }
  const module = transform<Module>({ name: moduleName, decls }, cfg, losses);
  return { module, losses };
}

/** print/println -> print, xs.length -> len(xs), x.toString() -> str(x),
 *  getOrElse -> ??, placeholder-$ restore, modulo note. */
function transform<T>(node: T, cfg: Cfg, losses: Losses): T {
  if (Array.isArray(node)) return node.map((n) => transform(n, cfg, losses)) as T;
  if (node && typeof node === "object") {
    const o = { ...(node as Record<string, unknown>) };
    if (o.kind === "string" && typeof o.value === "string")
      o.value = (o.value as string).replaceAll(PLACEHOLDER, "$");
    if (o.kind === "interp")
      o.parts = (o.parts as (string | Expr)[]).map((x) =>
        typeof x === "string" ? x.replaceAll(PLACEHOLDER, "$") : x);
    if (o.kind === "binary" && (o.op === "%" || o.op === "%="))
      t1(losses, `${cfg.lang}/modulo`,
        cfg.lang === "dart"
          ? "Dart % is Euclidean; most targets use truncating remainder"
          : "Scala % is truncating remainder; Dart % is Euclidean");
    if (o.kind === "call") {
      const callee = o.callee as Expr;
      const args = o.args as Expr[];
      if (callee.kind === "name" && ["print", "println"].includes(callee.name))
        o.callee = { kind: "name", name: "print" };
      if (callee.kind === "member" && callee.object.kind === "name" &&
          callee.object.name === "Console" && ["print", "println"].includes(callee.name))
        o.callee = { kind: "name", name: "print" };
      if (callee.kind === "member" && args.length === 0 &&
          ["toString", "toInt", "toDouble"].includes(callee.name)) {
        const fn = { toString: "str", toInt: "int", toDouble: "float" }[callee.name]!;
        return { kind: "call", callee: { kind: "name", name: fn },
                 args: [transform(callee.object, cfg, losses)] } as T;
      }
      if (callee.kind === "member" && callee.name === "getOrElse" && args.length === 1)
        return { kind: "binary", op: "??",
                 left: transform(callee.object, cfg, losses),
                 right: transform(args[0], cfg, losses) } as T;
      if (callee.kind === "member" && callee.object.kind === "name" &&
          ((callee.object.name === "int" && callee.name === "parse") ||
           (callee.object.name === "double" && callee.name === "parse") ||
           (callee.object.name === "num" && callee.name === "parse"))) {
        t1(losses, "dart/parse", `${callee.object.name}.parse bridged as ${callee.object.name === "int" ? "int" : "float"}() conversion`);
        return { kind: "call",
                 callee: { kind: "name", name: callee.object.name === "int" ? "int" : "float" },
                 args: args.map((a) => transform(a, cfg, losses)) } as T;
      }
    }
    if (o.kind === "member" && (o.name === "length" || o.name === "size") &&
        !((o.object as Expr).kind === "name" &&
          (o.object as Extract<Expr, { kind: "name" }>).name === "this"))
      return { kind: "call", callee: { kind: "name", name: "len" },
               args: [transform(o.object, cfg, losses)] } as T;
    for (const k of Object.keys(o)) o[k] = transform(o[k], cfg, losses);
    return o as T;
  }
  return node;
}

// ------------------------------------------------------------------- emit

type EmitCtx = { cfg: Cfg; losses: Losses; needsMath: boolean; structNames: Set<string> };

const escString = (cfg: Cfg, s: string) => {
  let out = JSON.stringify(s);
  // Dart plain strings interpolate $ — escape it. Scala plain strings don't.
  if (cfg.lang === "dart") out = out.replaceAll("$", "\\$");
  return out;
};
const escInterpLit = (cfg: Cfg, s: string) =>
  s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")
   .replace(/\$/g, cfg.lang === "dart" ? "\\$" : "$$");
const simple = (e: Expr) =>
  ["name", "member", "index", "call", "string", "interp", "int", "float", "bool", "array", "map"].includes(e.kind);

function exprStr2(ec: EmitCtx, e: Expr): string {
  const { cfg, losses } = ec;
  const dart = cfg.lang === "dart";
  const self = (x: Expr) => exprStr2(ec, x);
  const wrap = (x: Expr) => simple(x) && x.kind !== "int" && x.kind !== "float" ? self(x) : `(${self(x)})`;
  switch (e.kind) {
    case "int": return String(e.value);
    case "float": return Number.isInteger(e.value) ? `${e.value}.0` : String(e.value);
    case "bool": return e.value ? "true" : "false";
    case "string": return escString(cfg, e.value);
    case "null": return "null";
    case "name": return e.name;
    case "interp": {
      const body = e.parts.map((x) =>
        typeof x === "string" ? escInterpLit(cfg, x) : "${" + self(x) + "}").join("");
      return dart ? `"${body}"` : `s"${body}"`;
    }
    case "ternary":
      return dart ? `(${self(e.cond)} ? ${self(e.then)} : ${self(e.else)})`
                  : `(if (${self(e.cond)}) ${self(e.then)} else ${self(e.else)})`;
    case "array": {
      if (e.items.some(isSpread)) {
        if (dart)
          return `[${e.items.map((i) => isSpread(i) ? `...${self(spreadArg(i))}` : self(i)).join(", ")}]`;
        t1(losses, "scala/spread", "spread array emitted as List concatenation");
        const parts: string[] = [];
        let run: Expr[] = [];
        for (const i of e.items) {
          if (isSpread(i)) {
            if (run.length) { parts.push(`List(${run.map(self).join(", ")})`); run = []; }
            parts.push(self(spreadArg(i)));
          } else run.push(i);
        }
        if (run.length) parts.push(`List(${run.map(self).join(", ")})`);
        return `(${parts.join(" ++ ")})`;
      }
      const items = e.items.map(self).join(", ");
      return dart ? `[${items}]` : `List(${items})`;
    }
    case "map": {
      if (dart)
        return `{${e.entries.map(({ key, value }) => `${self(key)}: ${self(value)}`).join(", ")}}`;
      return `Map(${e.entries.map(({ key, value }) => `${self(key)} -> ${self(value)}`).join(", ")})`;
    }
    case "binary": {
      const l = self(e.left), r = self(e.right);
      switch (e.op) {
        case "//":
          if (dart) return `(${l} ~/ ${r})`;
          t1(losses, "scala/floor-div", "// (floor division) emitted as Scala / (truncating for Int)");
          return `(${l} / ${r})`;
        case "/":
          if (dart)
            t1(losses, "dart/float-division",
              "Dart / always yields double; a truncating source's int/int changes type (use ~/ for integer division)");
          return `(${l} / ${r})`;
        case "%":
          t1(losses, `${cfg.lang}/modulo`,
            dart ? "Dart % is Euclidean; a truncating-remainder source differs for negatives"
                 : "Scala % is truncating remainder; Dart % is Euclidean");
          return `(${l} % ${r})`;
        case "**": {
          ec.needsMath = true;
          t1(losses, `${cfg.lang}/pow`, `** emitted as ${dart ? "pow" : "math.pow"} (double result)`);
          return dart ? `pow(${l}, ${r})` : `math.pow(${l}, ${r})`;
        }
        case "??":
          if (dart) return `(${l} ?? ${r})`;
          t1(losses, "scala/null-coalesce", "?? emitted as if-null check; left side evaluated twice");
          return `(if (${l} != null) ${l} else ${r})`;
        case "?:":
          if (e.right.kind === "binary" && e.right.op === ":") {
            const then = self(e.right.left), els = self(e.right.right);
            return dart ? `(${l} ? ${then} : ${els})` : `(if (${l}) ${then} else ${els})`;
          }
          return `(${l} ?: ${r})`;
        case "::":
          if (!dart) return `(${l} :: ${r})`;
          t1(losses, "dart/cons", ":: cons emitted as [head, ...tail]");
          return `[${l}, ...${wrap(e.right)}]`;
        case "->":
          if (!dart) return `(${l} -> ${r})`;
          t1(losses, "dart/pair", "-> pair emitted as a Dart record");
          return `(${l}, ${r})`;
        case "is":
          return dart ? `(${l} is ${r})` : `${wrap(e.left)}.isInstanceOf[${r}]`;
        case "as":
          return dart ? `(${l} as ${r})` : `${wrap(e.left)}.asInstanceOf[${r}]`;
        case "in":
          t1(losses, `${cfg.lang}/in`, "in emitted as contains");
          return `${wrap(e.right)}.contains(${l})`;
        case "not in":
          t1(losses, `${cfg.lang}/in`, "not in emitted as negated contains");
          return `(!${wrap(e.right)}.contains(${l}))`;
        case "+":
          if (!dart && (e.left.kind === "array" || e.right.kind === "array"))
            return `(${l} ++ ${r})`;
          return `(${l} + ${r})`;
        case "===": return `(${l} == ${r})`;
        case "!==": return `(${l} != ${r})`;
        case "+=": case "-=": return `${l} ${e.op} ${r}`;
        default: return `(${l} ${e.op} ${r})`;
      }
    }
    case "unary":
      return e.op === "not" ? `(!${wrap(e.expr)})` : `${e.op}${wrap(e.expr)}`;
    case "call": {
      const args = e.args.map((a) => isSpread(a)
        ? dart ? `...${self(spreadArg(a))}` : `${self(spreadArg(a))}: _*`
        : self(a));
      if (e.callee.kind === "name") {
        const a0 = e.args[0];
        switch (e.callee.name) {
          case "print": {
            const fn = dart ? "print" : "println";
            if (args.length <= 1) return `${fn}(${args[0] ?? '""'})`;
            t1(losses, `${cfg.lang}/print-args`, "multi-argument print joined into one interpolated string");
            const joined = e.args.map((a) =>
              a.kind === "string" ? escInterpLit(cfg, a.value) : "${" + self(a) + "}").join(" ");
            return dart ? `print("${joined}")` : `println(s"${joined}")`;
          }
          case "len": return a0 ? `${wrap(a0)}.length` : "0";
          case "str": return a0 ? `${wrap(a0)}.toString()` : '""';
          case "int":
            t1(losses, `${cfg.lang}/int-conversion`, "int(x) emitted as toInt(); string parsing not preserved");
            return a0 ? `${wrap(a0)}.toInt()` : "0";
          case "float":
            t1(losses, `${cfg.lang}/float-conversion`, "float(x) emitted as toDouble()");
            return a0 ? `${wrap(a0)}.toDouble()` : "0.0";
          case "bool":
            t1(losses, `${cfg.lang}/bool-conversion`, "bool(x) emitted as (x == true); truthiness conversion not preserved");
            return `(${args[0] ?? "null"} == true)`;
          case "throw": return `throw ${args[0] ?? '"error"'}`;
          case "range": {
            const from = args[0] ?? "0", to = args[1] ?? "0";
            if (!dart) return `(${from} until ${to})`;
            t1(losses, "dart/range", "range() emitted as List.generate");
            return `List<int>.generate((${to}) - (${from}), (i) => (${from}) + i)`;
          }
          case "slice": {
            t1(losses, `${cfg.lang}/slice`, "slice() emitted as sublist/slice; bounds semantics may differ");
            const obj = a0 ? wrap(a0) : "[]";
            return dart
              ? `${obj}.sublist(${args[1] ?? "0"}, ${args[2] ?? "null"})`
              : `${obj}.slice(${args[1] ?? "0"}, ${args[2] ?? "0"})`;
          }
          default:
            if (!dart && /^[A-Z]/.test(e.callee.name) && !e.callee.name.includes("_"))
              t1(losses, "scala/constructor",
                "capitalised call emitted without new; requires a case class or companion apply");
            return `${e.callee.name}(${args.join(", ")})`;
        }
      }
      return `${wrap(e.callee)}(${args.join(", ")})`;
    }
    case "member": return `${wrap(e.object)}.${e.name}`;
    case "index":
      if (dart) return `${wrap(e.object)}[${self(e.index)}]`;
      t1(losses, "scala/index-apply", "indexing emitted as apply call xs(i)");
      return `${wrap(e.object)}(${self(e.index)})`;
    case "lambda": {
      const params = e.params.map((x) => dart
        ? `${x.type ? typeStr(cfg, losses, x.type) + " " : ""}${x.name}`
        : `${x.name}${x.type ? ": " + typeStr(cfg, losses, x.type) : ""}`).join(", ");
      if (e.ret)
        t1(losses, `${cfg.lang}/lambda-ret`, "lambda return type dropped; not annotatable here");
      if (Array.isArray(e.body)) {
        const body = stmtsStr2(ec, e.body);
        if (e.async && !dart)
          t1(losses, "scala/async", "async lambda emitted as Future-returning lambda");
        return dart
          ? `(${params})${e.async ? " async" : ""} {\n${indent(body)}\n}`
          : e.async ? `(${params}) => Future {\n${indent(body)}\n}`
          : `(${params}) => {\n${indent(body)}\n}`;
      }
      return dart && e.async ? `(${params}) async => ${self(e.body)}`
        : `(${params}) => ${self(e.body)}`;
    }
    case "await":
      if (dart) return `await ${wrap(e.expr)}`;
      t1(losses, "scala/await", "await emitted as Await.result (blocking); Scala has no await keyword");
      return `Await.result(${self(e.expr)}, Duration.Inf)`;
    case "native":
      t2(losses, `native/${e.lang}`, `native block cannot emit as ${cfg.name}`);
      return `/* slop T2 native ${e.lang}: ${e.source} */`;
  }
}

/** Render __class/__interface/__enum markers as Dart/Scala decls. */
function markerDecl2(ec: EmitCtx, e: Expr): string | null {
  if (e.kind !== "call" || e.callee.kind !== "name") return null;
  const m = e.callee.name;
  if (!["__class", "__interface", "__enum"].includes(m)) return null;
  const { cfg, losses } = ec;
  const dart = cfg.lang === "dart";
  const str = (x?: Expr) => x?.kind === "string" ? x.value : "";
  const entries = (x?: Expr) => x?.kind === "map" ? x.entries : [];
  const name = str(e.args[0]);
  if (m === "__enum")
    return dart ? `enum ${name} { ${entries(e.args[1]).map((en) => str(en.key)).join(", ")} }`
      : `enum ${name} {\n  case ${entries(e.args[1]).map((en) => str(en.key)).join(", ")}\n}`;
  const method = (en: { key: Expr; value: Expr }, sigOnly: boolean) => {
    if (en.value.kind !== "lambda") return [];
    const lam = en.value, raw = str(en.key);
    const isStatic = raw.startsWith("static:");
    const mname = raw.replace(/^static:/, "");
    const params = lam.params.map((x) => dart
      ? `${x.type ? typeStr(cfg, losses, x.type) + " " : ""}${x.name}`
      : `${x.name}: ${typeStr(cfg, losses, x.type)}`).join(", ");
    if (dart) {
      const ret = lam.ret ? typeStr(cfg, losses, lam.ret) + " " : "";
      if (sigOnly) return [`  ${ret}${mname}(${params});`];
      const body = stmtsStr2(ec, Array.isArray(lam.body) ? lam.body
        : [{ kind: "return", value: lam.body }]);
      return [`  ${isStatic ? "static " : ""}${ret}${mname}(${params})${lam.async ? " async" : ""} {\n${indent(body, 2)}\n  }`];
    }
    const ret = lam.ret ? `: ${typeStr(cfg, losses, lam.ret)}` : "";
    if (sigOnly) return [`  def ${mname}(${params})${ret}`];
    const body = stmtsStr2(ec, Array.isArray(lam.body) ? lam.body
      : [{ kind: "return", value: lam.body }]);
    return [`  def ${mname}(${params})${ret} = {\n${indent(body, 2)}\n  }`];
  };
  if (m === "__interface") {
    const members = entries(e.args[3]).flatMap((en) => method(en, true));
    return dart
      ? `abstract class ${name}${str(e.args[1]) ? ` extends ${str(e.args[1])}` : ""} {\n${members.join("\n")}\n}`
      : `trait ${name}${str(e.args[1]) ? ` extends ${str(e.args[1])}` : ""} {\n${members.join("\n")}\n}`;
  }
  const fields = entries(e.args[3]).map((en) => dart
    ? `  dynamic ${str(en.key)}${en.value.kind !== "null" ? ` = ${exprStr2(ec, en.value)}` : ""};`
    : `  var ${str(en.key)}: Any = ${en.value.kind !== "null" ? exprStr2(ec, en.value) : "null"}`);
  const members = [...fields, ...entries(e.args[2]).flatMap((en) => method(en, false))];
  return `class ${name}${str(e.args[1]) ? ` extends ${str(e.args[1])}` : ""} {\n${members.join("\n")}\n}`;
}

function stmtStr2(ec: EmitCtx, s: Stmt): string {
  const { cfg, losses } = ec;
  const dart = cfg.lang === "dart";
  const expr = (e: Expr) => exprStr2(ec, e);
  const semi = dart ? ";" : "";
  switch (s.kind) {
    case "let": {
      const type = s.type ? typeStr(cfg, losses, s.type) : undefined;
      if (dart) {
        const kw = s.mutable ? (type ? "" : "var ") : "final ";
        const decl = `${kw}${type ? type + " " : ""}${s.name}`;
        return `${decl}${s.init ? ` = ${expr(s.init)}` : ""};`;
      }
      if (!s.init && !s.mutable)
        t1(losses, "scala/uninitialized-val", `val ${s.name} without initializer emitted as var = null`);
      const kw = s.mutable || !s.init ? "var" : "val";
      return `${kw} ${s.name}${type ? ": " + type : ""} = ${s.init ? expr(s.init) : "null"}`;
    }
    case "assign": {
      const target = expr(s.target);
      if (s.op === "~/=" && !dart) {
        t1(losses, "scala/trunc-assign", "~/= emitted as x = x / y");
        return `${target} = (${target} / ${expr(s.value)})`;
      }
      if (s.op === "//=") {
        t1(losses, `${cfg.lang}/floor-div`, "//= emitted as truncating division assignment");
        return dart ? `${target} ~/= ${expr(s.value)};` : `${target} /= ${expr(s.value)}`;
      }
      if (s.op === "??=" && !dart) {
        t1(losses, "scala/null-coalesce", "??= emitted as if-null assignment; target evaluated twice");
        return `${target} = (if (${target} != null) ${target} else ${expr(s.value)})`;
      }
      if (s.op === "**=") {
        ec.needsMath = true;
        return dart
          ? `${target} = pow(${target}, ${expr(s.value)});`
          : `${target} = math.pow(${target}, ${expr(s.value)})`;
      }
      return `${target} ${s.op} ${expr(s.value)}${semi}`;
    }
    case "return": return `return${s.value ? " " + expr(s.value) : ""}${semi}`;
    case "expr": {
      const marker = markerDecl2(ec, s.expr);
      if (marker) return marker;
      if (s.expr.kind === "lambda" && s.expr.name) {
        const lam = s.expr;
        const params = lam.params.map((x) => dart
          ? `${x.type ? typeStr(cfg, losses, x.type) + " " : ""}${x.name}`
          : `${x.name}: ${typeStr(cfg, losses, x.type)}`).join(", ");
        const body = stmtsStr2(ec, Array.isArray(lam.body) ? lam.body
          : [{ kind: "return", value: lam.body }]);
        return dart
          ? `${lam.ret ? typeStr(cfg, losses, lam.ret) + " " : ""}${lam.name}(${params})${lam.async ? " async" : ""} {\n${indent(body)}\n}`
          : `def ${lam.name}(${params})${lam.ret ? ": " + typeStr(cfg, losses, lam.ret) : ""} = {\n${indent(body)}\n}`;
      }
      return `${expr(s.expr)}${semi}`;
    }
    case "try": {
      const clauses = s.catches?.length ? s.catches
        : s.catchBody ? [{ name: s.catchName, type: s.catchType, body: s.catchBody }] : [];
      if (dart) {
        return `try {\n${indent(stmtsStr2(ec, s.body))}\n}` +
          clauses.map((c) =>
            `${c.type ? ` on ${c.type}` : ""} catch (${c.name ?? "e"}) {\n${indent(stmtsStr2(ec, c.body))}\n}`).join("") +
          (s.finallyBody ? ` finally {\n${indent(stmtsStr2(ec, s.finallyBody))}\n}` : "");
      }
      return `try {\n${indent(stmtsStr2(ec, s.body))}\n}` +
        (clauses.length
          ? ` catch {\n${clauses.map((c) =>
              `  case ${c.name ?? "_"}${c.type ? `: ${c.type}` : ""} => {\n${indent(stmtsStr2(ec, c.body), 2)}\n  }`).join("\n")}\n}`
          : "") +
        (s.finallyBody ? ` finally {\n${indent(stmtsStr2(ec, s.finallyBody))}\n}` : "");
    }
    case "throw": return `throw ${s.value ? expr(s.value) : 'Exception("error")'}${semi}`;
    case "if": {
      let out = `if (${expr(s.cond)}) {\n${indent(stmtsStr2(ec, s.then))}\n}`;
      if (s.else?.length === 1 && s.else[0]!.kind === "if")
        out += ` else ${stmtStr2(ec, s.else[0])}`;
      else if (s.else) out += ` else {\n${indent(stmtsStr2(ec, s.else))}\n}`;
      return out;
    }
    case "while":
      return `while (${expr(s.cond)}) {\n${indent(stmtsStr2(ec, s.body))}\n}`;
    case "forRange": {
      const body = indent(stmtsStr2(ec, s.body));
      if (dart)
        return `for (var ${s.name} = ${expr(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to)}; ${s.name}++) {\n${body}\n}`;
      return `for (${s.name} <- ${expr(s.from)} ${s.inclusive ? "to" : "until"} ${expr(s.to)}) {\n${body}\n}`;
    }
    case "forEach": {
      const body = indent(stmtsStr2(ec, s.body));
      return dart
        ? `for ${s.async ? "await " : ""}(var ${s.name} in ${expr(s.iter)}) {\n${body}\n}`
        : `for (${s.name} <- ${expr(s.iter)}) {\n${body}\n}`;
    }
    case "forC": {
      const body = stmtsStr2(ec, s.body);
      if (dart) {
        const init = s.init ? stmtStr2(ec, s.init).replace(/;$/, "") : "";
        const step = s.step ? stmtStr2(ec, s.step).replace(/;$/, "") : "";
        return `for (${init}; ${s.cond ? expr(s.cond) : ""}; ${step}) {\n${indent(body)}\n}`;
      }
      t1(losses, "scala/for-c", "C-style for lowered to while; continue would skip the step");
      const init = s.init ? stmtStr2(ec, s.init) + "\n" : "";
      const step = s.step ? "\n" + indent(stmtStr2(ec, s.step)) : "";
      return `${init}while (${s.cond ? expr(s.cond) : "true"}) {\n${indent(body)}${step}\n}`;
    }
    case "break":
      if (!dart) {
        t2(losses, "scala/break", "Scala has no break; use a flag/recursion (native-only here)");
        return "// slop T2 scala/break";
      }
      return "break;";
    case "continue":
      if (!dart) {
        t2(losses, "scala/continue", "Scala has no continue; restructure the loop (native-only here)");
        return "// slop T2 scala/continue";
      }
      return "continue;";
    case "comment":
      return s.text.includes("\n") ? `/* ${s.text} */` : `// ${s.text}`;
    case "native":
      t2(losses, `native/${s.lang}`, `native block cannot emit as ${cfg.name}`);
      return `// slop T2 native ${s.lang}: ${s.source}`;
  }
}
const stmtsStr2 = (ec: EmitCtx, ss: Stmt[]) => ss.map((s) => stmtStr2(ec, s)).join("\n");

function emitModule(cfg: Cfg, module: Module): { code: string; losses: Losses } {
  const losses = new Losses();
  const ec: EmitCtx = { cfg, losses, needsMath: false,
    structNames: new Set(module.decls.filter((d) => d.kind === "struct").map((d) => d.name)) };
  const dart = cfg.lang === "dart";
  const expr = (e: Expr) => exprStr2(ec, e);
  const out: string[] = [];
  if (!dart && module.name) out.push(`package ${module.name}`);
  if (dart && module.name) out.push(`library ${module.name};`);
  for (const d of module.decls) {
    switch (d.kind) {
      case "import": {
        if ((dart && /^(scala|java|javax)\./.test(d.source)) ||
            (!dart && d.source.startsWith("dart:")))
          t1(losses, `${cfg.lang}/import-source`,
            `import "${d.source}" is not a ${cfg.name} library; emitted verbatim`);
        if (dart) {
          let line = `import '${d.source}'`;
          if (d.alias) line += ` as ${d.alias}`;
          if (d.names?.length && !d.names.includes("_")) line += ` show ${d.names.join(", ")}`;
          out.push(line + ";");
        } else {
          let line = `import ${d.source}`;
          if (d.names?.length)
            line += d.names.length === 1 && d.names[0] === "_"
              ? "._" : `.{${d.names.join(", ")}}`;
          if (d.alias) line += ` as ${d.alias}`;
          out.push(line);
        }
        break;
      }
      case "fn": {
        if (d.async && !dart)
          t1(losses, "scala/async", "async function emitted as Future-returning def");
        const isMain = d.name === "_main" || d.name === "main";
        const params = d.params.map((x) => {
          const def = x.default ? ` = ${expr(x.default)}` : "";
          return dart
            ? `${x.type ? typeStr(cfg, losses, x.type) + " " : ""}${x.name}${def}`
            : `${x.name}: ${typeStr(cfg, losses, x.type)}${def}`;
        });
        const body = stmtsStr2(ec, d.body);
        if (dart) {
          const ret = d.async
            ? `Future${d.ret ? `<${typeStr(cfg, losses, d.ret)}>` : ""} `
            : d.ret ? typeStr(cfg, losses, d.ret) + " " : isMain ? "void " : "";
          out.push(`${ret}${isMain ? "main" : d.name}(${params.join(", ")})${d.async ? " async" : ""} {\n${indent(body)}\n}`);
        } else if (isMain && d.params.length === 0) {
          out.push(`def main(args: Array[String]): Unit = {\n${indent(body)}\n}`);
        } else {
          const ret = d.async
            ? `: Future[${d.ret ? typeStr(cfg, losses, d.ret) : "Unit"}]`
            : d.ret ? `: ${typeStr(cfg, losses, d.ret)}` : "";
          out.push(d.async
            ? `def ${d.name}(${params.join(", ")})${ret} = Future {\n${indent(body)}\n}`
            : `def ${d.name}(${params.join(", ")})${ret} = {\n${indent(body)}\n}`);
        }
        break;
      }
      case "struct": {
        if (dart) {
          const fields = d.fields.map((f) =>
            `  ${f.type ? typeStr(cfg, losses, f.type) : "dynamic"} ${f.name};`).join("\n");
          const ctor = d.fields.length
            ? `\n\n  ${d.name}(${d.fields.map((f) => `this.${f.name}`).join(", ")});` : "";
          out.push(d.fields.length ? `class ${d.name} {\n${fields}${ctor}\n}` : `class ${d.name} {}`);
        } else {
          const fields = d.fields.map((f) =>
            `val ${f.name}: ${typeStr(cfg, losses, f.type)}`).join(", ");
          out.push(`class ${d.name}(${fields})`);
        }
        break;
      }
      case "class": {
        const iface = isInterfaceClass(d);
        const members: string[] = [];
        for (const f of d.fields)
          members.push(dart
            ? `  ${f.type ? typeStr(cfg, losses, f.type) : "dynamic"} ${f.name}${f.init ? ` = ${expr(f.init)}` : ""};`
            : `  var ${f.name}: ${typeStr(cfg, losses, f.type)}${f.init ? ` = ${expr(f.init)}` : ""}`);
        for (const m of d.methods) {
          const params = m.params.map((x) => dart
            ? `${x.type ? typeStr(cfg, losses, x.type) + " " : ""}${x.name}`
            : `${x.name}: ${typeStr(cfg, losses, x.type)}`).join(", ");
          const body = stmtsStr2(ec, m.body);
          if (dart) {
            const ret = m.async
              ? `Future${m.ret ? `<${typeStr(cfg, losses, m.ret)}>` : ""} `
              : m.ret ? typeStr(cfg, losses, m.ret) + " " : "";
            members.push(iface
              ? `  ${ret}${m.name}(${params});`
              : `  ${m.static ? "static " : ""}${ret}${m.isConstructor ? d.name : m.name}(${params})${m.async ? " async" : ""} {\n${indent(body, 2)}\n  }`);
          } else {
            const ret = m.async
              ? `: Future[${m.ret ? typeStr(cfg, losses, m.ret) : "Unit"}]`
              : m.ret ? `: ${typeStr(cfg, losses, m.ret)}` : "";
            members.push(iface
              ? `  def ${m.name}(${params})${ret}`
              : m.async
                ? `  def ${m.name}(${params})${ret} = Future {\n${indent(body, 2)}\n  }`
                : `  def ${m.name}(${params})${ret} = {\n${indent(body, 2)}\n  }`);
          }
        }
        const kw = iface ? (dart ? "abstract class" : "trait") : "class";
        out.push(`${kw} ${d.name}${d.extends ? ` extends ${d.extends}` : ""} {\n${members.join("\n")}\n}`);
        break;
      }
      case "enum":
        out.push(dart
          ? `enum ${d.name} { ${d.variants.join(", ")} }`
          : `enum ${d.name} {\n  case ${d.variants.join(", ")}\n}`);
        break;
      case "const": {
        const type = d.type ? typeStr(cfg, losses, d.type) : undefined;
        out.push(dart
          ? `final ${type ? type + " " : ""}${d.name} = ${expr(d.value)};`
          : `val ${d.name}${type ? ": " + type : ""} = ${expr(d.value)}`);
        break;
      }
      case "alias":
        out.push(dart
          ? `typedef ${d.name} = ${typeStr(cfg, losses, d.type)};`
          : `type ${d.name} = ${typeStr(cfg, losses, d.type)}`);
        break;
      case "comment":
        out.push(d.text.includes("\n") ? `/* ${d.text} */` : `// ${d.text}`);
        break;
      case "native":
        t2(losses, `native/${d.lang}`, `native block cannot emit as ${cfg.name}`);
        out.push(`// slop T2 native ${d.lang}: ${d.source}`);
        break;
    }
  }
  let code = out.filter(Boolean).join("\n\n") + "\n";
  if (ec.needsMath && dart && !code.includes("dart:math")) {
    code = `import 'dart:math';\n\n` + code;
    t1(losses, "dart/math-import", "import 'dart:math' added for pow");
  }
  return { code, losses };
}

export function makePreset(cfg: Cfg): LanguagePreset {
  return definePreset({
    schema: "slop.preset/1", id: cfg.id, name: cfg.name, extensions: cfg.extensions,
    semantics: cfg.semantics,
    liftCalls: cfg.lang === "dart" ? { print: "print" } : { println: "print", print: "print" },
    emitCalls: cfg.lang === "dart" ? { print: "print" } : { print: "println" },
    lift: (source) => liftModule(cfg, source),
    emit: (module) => emitModule(cfg, module),
  });
}

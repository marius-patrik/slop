// C preset + shared C-family core (C++ is a thin config in cpp.ts, like
// java.ts/csharp.ts). Lift: #include/#define, fn/struct/union/enum/typedef,
// pointers bridged as option (T1), printf/puts <-> print, for/while/do-while,
// goto/malloc/macros: T2 loss entries, never silent drops.
// switch (fallthrough preserved) and ternary lower exactly/T1.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { lex, Parser } from "../parse";
import { definePreset, type Semantics } from "../preset";
import { declToMarker, enumValueDecls, isInterfaceClass, markerInfo } from "./megacook-shared";
import { exprStr, incdecAssign, indent, mergeMainDecls, stmtStr, stmtsStr, switchToIf, type StmtOpts } from "../emit";

export type CFamilyOpts = {
  id: string; name: string; extensions: string[]; semantics: Semantics; cpp?: boolean;
};

type Ctx = { losses: Losses; cpp: boolean; lang: "c" | "cpp"; types: Set<string>; classes: Map<string, string[]> };

// Deduped loss entries: one per construct+message, not per occurrence.
function t1(l: Losses, construct: string, message: string) {
  if (!l.entries.some((e) => e.tier === "T1" && e.construct === construct && e.message === message))
    l.t1(construct, message);
}
function t2(l: Losses, construct: string, message: string) {
  if (!l.entries.some((e) => e.tier === "T2" && e.construct === construct && e.message === message))
    l.t2(construct, message);
}

// ---------- types ----------
const INT_TYPES = new Set([
  "int", "char", "short", "long", "size_t", "ssize_t", "ptrdiff_t", "intptr_t", "uintptr_t",
  "int8_t", "int16_t", "int32_t", "int64_t", "uint8_t", "uint16_t", "uint32_t", "uint64_t",
  "int_fast32_t", "int_fast64_t", "uint_fast32_t", "uint_fast64_t", "off_t", "pid_t", "time_t",
]);
const QUALIFIERS = new Set([
  "const", "constexpr", "consteval", "constinit", "static", "extern", "inline", "virtual",
  "friend", "register", "volatile", "restrict", "mutable", "explicit", "thread_local",
  "_Atomic", "noexcept", "override", "final",
]);

function expectGt(p: Parser) {
  if (p.match(">")) return;
  if (p.is(">>")) { p.peek().value = ">"; return; } // vector<vector<T>>: split >>
  if (p.is(">=")) { p.peek().value = "="; return; }
  p.expect(">");
}

type ParsedType = { type: Type; isConst: boolean; isStatic: boolean };

function parseType(p: Parser, ctx: Ctx): ParsedType {
  const l = ctx.losses, lang = ctx.lang;
  let isConst = false, isStatic = false, signOrSize = false;
  for (;;) {
    const v = p.peek().value;
    if (QUALIFIERS.has(v)) {
      p.next();
      if (v === "const" || v === "constexpr" || v === "consteval" || v === "constinit") isConst = true;
      if (v === "static") isStatic = true;
      continue;
    }
    if (v === "signed" || v === "unsigned" || v === "short" || v === "long") {
      p.next(); signOrSize = true; continue;
    }
    break;
  }
  let t: Type;
  const v = p.peek().value;
  if (p.peek().kind === "num") { // non-type template arg: std::array<int, 3>
    p.next(); t1(l, `${lang}/template-value`, "non-type template argument lowered to int");
    t = T.int;
  } else if (signOrSize && p.peek().kind === "ident" &&
      !INT_TYPES.has(v) && v !== "float" && v !== "double") {
    t = T.int; // bare `long x` / `unsigned x`: next ident is the declarator
  } else if (v === "struct" || v === "enum" || v === "class" || v === "union") {
    p.next();
    if (v === "union") t1(l, `${lang}/union`, "union lowered to struct shape; member overlap not preserved");
    if (p.peek().kind === "ident") t = T.named(p.next().value);
    else { // anonymous struct/enum in type position
      if (p.is("{")) skipBalanced(p, "{", "}");
      t2(l, `${lang}/anonymous-type`, `anonymous ${v} type is native-only`);
      t = T.named(v);
    }
  } else if (v === "std" && p.peek(1).value === "::") {
    p.next(); p.next();
    const name = p.ident();
    t = stdType(p, ctx, name);
  } else if (p.peek().kind === "ident") {
    const name = p.next().value;
    switch (name) {
      case "void": t = T.void; break;
      case "bool": case "_Bool": t = T.bool; break;
      case "float": case "double": t = T.float; break;
      case "auto": t = T.any; t1(l, `${lang}/auto`, "auto type lowered to any; deduction not in IR"); break;
      case "decltype": if (p.match("(")) { skipBalancedRest(p); } t = T.any;
        t1(l, `${lang}/decltype`, "decltype lowered to any"); break;
      default:
        if (INT_TYPES.has(name)) t = name === "char" && !signOrSize ? T.named("char") : T.int;
        else if (ctx.cpp && p.is("<")) {
          p.next();
          const args = [parseType(p, ctx).type];
          while (p.match(",")) args.push(parseType(p, ctx).type);
          expectGt(p);
          t = T.named(name, args);
        } else if (p.is("::")) { // ns::Type
          let full = name;
          while (p.match("::")) full += "::" + p.ident();
          t1(l, `${lang}/namespace`, `namespaced type ${full} kept verbatim`);
          t = T.named(full);
        } else t = T.named(name);
    }
  } else if (signOrSize) {
    t = T.int; // bare `unsigned x` / `long x`
  } else {
    throw new Error(`${lang}: expected type got "${v}" line ${p.peek().span.line}`);
  }
  // trailing qualifiers / pointer / reference: const char * const, int&, T&&
  for (;;) {
    if (p.match("const") || p.match("volatile") || p.match("restrict")) { isConst = true; continue; }
    if (p.match("*")) {
      if (t.kind === "named" && t.name === "char") t = T.string;
      else if (t.kind === "void") { t = T.any; t1(l, `${lang}/pointer`, "void* bridged as any"); }
      else if (t.kind === "string") { /* char** stays string-ish */ t1(l, `${lang}/pointer`, "char** bridged as string"); }
      else { t = T.option(t); t1(l, `${lang}/pointer`, "pointer bridged as option; aliasing/mutation-through-pointer not preserved"); }
      continue;
    }
    if (ctx.cpp && (p.match("&") || p.match("&&"))) {
      t1(l, `${lang}/reference`, "reference bridged as owned value; aliasing not preserved");
      continue;
    }
    break;
  }
  return { type: t, isConst, isStatic };
}

function stdType(p: Parser, ctx: Ctx, name: string): Type {
  const l = ctx.losses;
  const args = (): Type[] => {
    p.expect("<");
    const out = [parseType(p, ctx).type];
    while (p.match(",")) {
      // allocator/comparator template args (std::map<K,V,less<K>>) are dropped
      if (p.is("std") || p.peek().value === "less" || p.peek().value === "hash") {
        parseType(p, ctx); t1(l, "cpp/allocator", "allocator/comparator template arg dropped");
      } else out.push(parseType(p, ctx).type);
    }
    expectGt(p);
    return out;
  };
  switch (name) {
    case "string": return T.string;
    case "vector": case "array": case "list": case "deque": case "set": case "unordered_set": {
      const a = args();
      if (name !== "vector") t1(l, "cpp/container", `std::${name} bridged as array`);
      return T.array(a[0]!);
    }
    case "map": case "unordered_map": { const a = args(); return T.map(a[0]!, a[1] ?? T.any); }
    case "optional": return T.option(args()[0]!);
    case "shared_ptr": case "unique_ptr": case "weak_ptr":
      t1(l, "cpp/smart-pointer", `std::${name} bridged as option; ownership not preserved`);
      return T.option(args()[0]!);
    case "pair": { const a = args(); return T.named("pair", a); }
    case "function": { // std::function<Ret(Params...)>
      p.expect("<");
      const ret = parseType(p, ctx).type;
      const params: Type[] = [];
      if (p.match("(") && !p.is(")")) {
        do { params.push(parseType(p, ctx).type); } while (p.match(","));
      }
      p.expect(")"); expectGt(p);
      return { kind: "fn", params, ret };
    }
    default:
      if (INT_TYPES.has(name)) return T.int;
      if (p.is("<")) return T.named(`std::${name}`, args());
      return T.named(`std::${name}`);
  }
}

function skipBalanced(p: Parser, open: string, close: string) {
  p.expect(open);
  let depth = 1;
  while (!p.eof() && depth > 0) {
    const t = p.next();
    if (t.value === open) depth++;
    else if (t.value === close) depth--;
  }
}
function skipBalancedRest(p: Parser) { // '(' already consumed
  let depth = 1;
  while (!p.eof() && depth > 0) {
    const t = p.next();
    if (t.value === "(") depth++;
    else if (t.value === ")") depth--;
  }
}

// ---------- emit: types ----------
function inferType(e?: Expr): Type | undefined {
  if (!e) return undefined;
  switch (e.kind) {
    case "int": return T.int;
    case "float": return T.float;
    case "bool": return T.bool;
    case "string": case "interp": return T.string;
    case "array": return T.array(inferType(e.items[0]) ?? T.int);
    case "map": {
      const f = e.entries[0];
      return T.map(inferType(f?.key) ?? T.string, inferType(f?.value) ?? T.int);
    }
    default: return undefined;
  }
}

function cType(t: Type | undefined, cpp: boolean, losses: Losses): string {
  if (!t) return cpp ? "auto" : "long long";
  switch (t.kind) {
    case "int": return "long long";
    case "float": return "double";
    case "bool": return "bool";
    case "string": return cpp ? "std::string" : "const char *";
    case "void": return "void";
    case "any":
      if (cpp) return "auto";
      t1(losses, "c/any", "any bridged as void*");
      return "void *";
    case "array": return cpp ? `std::vector<${cType(t.of, cpp, losses)}>`
      : `${cType(t.of, cpp, losses)} *`;
    case "map":
      if (cpp) return `std::map<${cType(t.key, cpp, losses)}, ${cType(t.value, cpp, losses)}>`;
      t1(losses, "c/map", "map has no C stdlib type; bridged as void*");
      return "void *";
    case "option": {
      if (cpp) return `std::optional<${cType(t.of, cpp, losses)}>`;
      const inner = cType(t.of, cpp, losses);
      return inner.endsWith("*") ? inner : `${inner} *`;
    }
    case "named":
      return t.args?.length ? `${t.name}<${t.args.map((a) => cType(a, cpp, losses)).join(", ")}>` : t.name;
    case "fn":
      t1(losses, `${cpp ? "cpp" : "c"}/fn-type`, "function type bridged as void*");
      return "void *";
  }
}

/** Declarator: array types put [] after the name in C (and C struct fields). */
function declarator(name: string, t: Type | undefined, cpp: boolean, losses: Losses): string {
  if (!cpp && t?.kind === "array") return `${cType(t.of, cpp, losses)} ${name}[]`;
  return `${cType(t, cpp, losses)} ${name}`;
}

// ---------- preprocessing ----------
// Line directives are lifted before lexing (the shared lexer has no notion
// of them); code chunks get hex/bin literals decimalised (shared lexer
// parseInt()s 0x.. to 0), digit separators dropped, `->` normalised to `.`
// (member access; lambda/trailing return types then read `. Type`), raw
// strings JSON-ified and char literals lowered to their code point (C char
// literal IS an int). Strings/comments pass through untouched.
type Pre = { code: string; imports: Decl[]; defines: Decl[] };

function codeChunk(s: string, ctx: Ctx): string {
  const l = ctx.losses, lang = ctx.lang;
  s = s.replace(/(\d)'(?=\d)/g, "$1"); // 1'000'000
  if (s.includes("->*") || s.includes(".*"))
    t2(l, `${lang}/pointer-to-member`, "pointer-to-member is native-only");
  s = s.replace(/->\*?/g, ".");
  s = s.replace(/\*\*/g, "* *"); // char **argv lexes as one ** token; a * *b keeps meaning
  s = s.replace(/\b0[xX]([0-9a-fA-F_]+)(?:[uUlL]+)?\b/g,
    (_m, h: string) => String(parseInt(h.replace(/_/g, ""), 16)));
  s = s.replace(/\b0[bB]([01_]+)(?:[uUlL]+)?\b/g,
    (_m, h: string) => String(parseInt(h.replace(/_/g, ""), 2)));
  s = s.replace(/\b0[oO]([0-7_]+)(?:[uUlL]+)?\b/g,
    (_m, h: string) => String(parseInt(h.replace(/_/g, ""), 8)));
  return s;
}

function preprocess(src: string, ctx: Ctx): Pre {
  const l = ctx.losses, lang = ctx.lang;
  const imports: Decl[] = [], defines: Decl[] = [];
  const lines = src.split("\n");
  // header guard: #ifndef X / #define X ... #endif  -> T1, not T2 conditionals
  const guard = lines.find((x) => /^\s*#\s*ifndef\s+(\w+)/.exec(x))?.match(/ifndef\s+(\w+)/)?.[1];
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    while (/\\\s*$/.test(line) && i + 1 < lines.length) // line continuation
      line = line.replace(/\\\s*$/, " ") + lines[++i];
    const m = line.match(/^\s*#\s*(\w+)\s*(.*)$/);
    if (!m) { kept.push(line); continue; }
    const [, dir, rest] = m as unknown as [string, string, string];
    if (dir === "include") {
      const inc = rest.match(/[<"]([^>"]+)[>"]/);
      if (inc) imports.push({ kind: "import", source: inc[1]! });
      else t2(l, `${lang}/include`, `computed #include ${rest} is native-only`);
    } else if (dir === "define") {
      const dm = rest.match(/^(\w+)(\([^)]*\))?\s*(.*)$/);
      if (!dm) continue;
      const [, name, params, body] = dm as unknown as [string, string, string?, string];
      if (guard && name === guard && !body) continue; // guard define
      if (params !== undefined) {
        t2(l, `${lang}/macro`, `function-like macro ${name}${params} is native-only`);
      } else if (/^-?\d+$/.test(body)) {
        defines.push({ kind: "const", name, type: T.int, exported: true, value: { kind: "int", value: parseInt(body) } });
        t1(l, `${lang}/macro`, `#define ${name} lowered to const`);
      } else if (/^-?\d+\.\d+$/.test(body)) {
        defines.push({ kind: "const", name, type: T.float, exported: true, value: { kind: "float", value: parseFloat(body) } });
        t1(l, `${lang}/macro`, `#define ${name} lowered to const`);
      } else if (/^"[^"]*"$/.test(body)) {
        defines.push({ kind: "const", name, type: T.string, exported: true, value: { kind: "string", value: body.slice(1, -1) } });
        t1(l, `${lang}/macro`, `#define ${name} lowered to const`);
      } else if (body) {
        t2(l, `${lang}/macro`, `#define ${name} ${body} is native-only (not a literal)`);
      }
    } else if (dir === "pragma") {
      t1(l, `${lang}/pragma`, `#pragma ${rest} dropped`);
    } else if ((dir === "ifndef" || dir === "endif") && guard) {
      t1(l, `${lang}/header-guard`, "include guard dropped");
    } else {
      t2(l, `${lang}/preprocessor`, `#${dir} ${rest} conditional compilation is native-only; all branches kept`);
    }
  }
  // string/comment-aware chunk transforms
  let out = "", code = "", i = 0;
  const s = kept.join("\n");
  const flush = () => { out += codeChunk(code, ctx); code = ""; };
  while (i < s.length) {
    const rest = s.slice(i);
    let m: RegExpMatchArray | null;
    if (rest.startsWith("//")) {
      flush(); const end = s.indexOf("\n", i), stop = end < 0 ? s.length : end;
      out += s.slice(i, stop); i = stop;
    } else if (rest.startsWith("/*")) {
      flush(); const end = s.indexOf("*/", i + 2), stop = end < 0 ? s.length : end + 2;
      out += s.slice(i, stop); i = stop;
    } else if ((m = rest.match(/^(?:u8|u|U|L)?R"([^()\s]*)\(/))) { // raw string
      flush();
      const close = `)${m[1]}"`, start = i + m[0].length, end = s.indexOf(close, start);
      out += JSON.stringify(s.slice(start, end < 0 ? s.length : end));
      i = end < 0 ? s.length : end + close.length;
    } else if ((m = rest.match(/^(u8|u|U|L)"/))) { // prefixed string
      flush();
      if (m[1] !== "u8") t1(l, `${lang}/wide-string`, `${m[1]}"..." lowered to plain string`);
      let j = i + m[0].length;
      while (j < s.length && s[j] !== '"') { if (s[j] === "\\") j++; j++; }
      out += '"' + s.slice(i + m[0].length, Math.min(j + 1, s.length));
      i = Math.min(j + 1, s.length);
    } else if (s[i] === '"') {
      flush(); let j = i + 1;
      while (j < s.length && s[j] !== '"') { if (s[j] === "\\") j++; j++; }
      out += s.slice(i, Math.min(j + 1, s.length)); i = Math.min(j + 1, s.length);
    } else if ((m = rest.match(/^'(\\.|[^'\\])'/))) { // char literal -> code point
      flush();
      const inner = m[1]!;
      const codePt = inner.startsWith("\\")
        ? ({ n: 10, t: 9, r: 13, "0": 0, "\\": 92, "'": 39, '"': 34 } as Record<string, number>)[inner[1]!] ?? inner.charCodeAt(1)
        : inner.charCodeAt(0);
      out += String(codePt); i += m[0].length;
    } else { code += s[i]; i++; }
  }
  flush();
  return { code: out, imports, defines };
}

// ---------- lift: expressions ----------
// Own precedence layer (shared Parser has no bitwise/shift/assign/ternary);
// installed over p.parseExpr so call args / parens / index all route here.
const BIN_PREC: Record<string, number> = {
  "||": 1, "&&": 2, "|": 3, "^": 4, "&": 5, "==": 6, "!=": 6,
  "<": 7, "<=": 7, ">": 7, ">=": 7, "<<": 8, ">>": 8,
  "+": 9, "-": 9, "*": 10, "/": 10, "%": 10,
};
const ASSIGN_OPS = new Set(["=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^="]);
const UNSAFE_CALLS = new Set([
  "malloc", "calloc", "realloc", "free", "alloca", "memcpy", "memmove", "memset",
  "strcpy", "strcat", "sprintf", "snprintf", "gets", "scanf", "fscanf", "sscanf",
  "setjmp", "longjmp", "va_arg", "va_start", "va_end",
]);

function parseCExpr(p: Parser, ctx: Ctx, minPrec = 0): Expr {
  let left = p.parseUnary();
  for (;;) {
    const v = p.peek().value;
    if (v === "?" && minPrec === 0) { // ternary -> IR ternary (exact)
      p.next();
      const gnu = p.is(":");
      const then = gnu ? left : parseCExpr(p, ctx); // GNU a ?: b
      p.expect(":");
      const els = parseCExpr(p, ctx);
      if (gnu) t1(ctx.losses, `${ctx.lang}/ternary`,
        "GNU a ?: b lowered to IR ternary; condition evaluated twice");
      left = { kind: "ternary", cond: left, then, else: els };
      continue;
    }
    const assign = ASSIGN_OPS.has(v) ||
      ((v === "<<" || v === ">>") && p.peek(1).value === "=");
    if (assign && minPrec === 0) {
      const op = ASSIGN_OPS.has(v) ? p.next().value : p.next().value + p.next().value;
      left = { kind: "binary", op, left, right: parseCExpr(p, ctx) };
      continue;
    }
    const prec = BIN_PREC[v];
    if (prec === undefined || prec < minPrec || p.peek().kind === "eof") return left;
    // `a < b > (c)` template speculation already handled in primaryHook;
    // a `<` after a call/member/name here is comparison.
    p.next();
    const right = parseCExpr(p, ctx, prec + 1);
    left = { kind: "binary", op: v, left, right };
  }
}

function parseArgs(p: Parser, ctx: Ctx): Expr[] {
  p.expect("(");
  const args: Expr[] = [];
  if (!p.is(")")) do { args.push(parseCExpr(p, ctx)); } while (p.match(","));
  p.expect(")");
  return args;
}

/** printf format -> interp parts (args consumed in order). */
function formatParts(fmt: string, args: Expr[], ctx: Ctx): (string | Expr)[] {
  const l = ctx.losses;
  const parts: (string | Expr)[] = [];
  let cur = "", ai = 0, i = 0;
  const re = /^%([-+ #0]*)(\d+|\*)?(?:\.(\d+|\*))?(?:hh|h|ll|l|z|j|t|L)?([diouxXeEfFgGaAcspn%])/;
  while (i < fmt.length) {
    if (fmt[i] !== "%") { cur += fmt[i++]; continue; }
    const m = fmt.slice(i).match(re);
    if (!m) { cur += fmt[i++]; continue; }
    i += m[0].length;
    if (m[4] === "%") { cur += "%"; continue; }
    if (m[1] || m[2] || m[3])
      t1(l, `${ctx.lang}/printf-format`, "printf width/precision/flags dropped in print lowering");
    if (m[2] === "*" || m[3] === "*") ai++; // width arg consumed, dropped
    if (m[4] === "n") { t2(l, `${ctx.lang}/printf-n`, "%n write-back is native-only"); ai++; continue; }
    parts.push(cur); cur = "";
    parts.push(args[ai++] ?? { kind: "null" });
  }
  parts.push(cur);
  if (ai < args.length) t1(l, `${ctx.lang}/printf-args`, "extra printf args dropped by format lowering");
  return parts;
}

function printFromFormat(fmt: string, args: Expr[], ctx: Ctx): Expr {
  const hadNl = fmt.endsWith("\n");
  const body = hadNl ? fmt.slice(0, -1) : fmt;
  if (!hadNl) t1(ctx.losses, `${ctx.lang}/printf-no-newline`,
    "printf without trailing newline lowered to print (adds newline)");
  const parts = formatParts(body, args, ctx);
  const arg: Expr = parts.length === 1 && typeof parts[0] === "string"
    ? { kind: "string", value: parts[0] } : { kind: "interp", parts };
  return { kind: "call", callee: { kind: "name", name: "print" }, args: [arg] };
}

const BUILTIN_TYPES = new Set([
  ...INT_TYPES, "void", "bool", "_Bool", "float", "double", "char", "auto",
  "signed", "unsigned", "short", "long", "const", "struct", "enum", "class", "union",
]);

function looksLikeType(p: Parser, ctx: Ctx, at = 0): boolean {
  const v = p.peek(at).value;
  return BUILTIN_TYPES.has(v) || ctx.types.has(v) || QUALIFIERS.has(v) ||
    (v === "std" && p.peek(at + 1).value === "::");
}

function primaryHook(p: Parser, ctx: Ctx): Expr | null {
  const l = ctx.losses, lang = ctx.lang;
  const t = p.peek(), v = t.value;

  if (t.kind === "str") { // adjacent string concatenation
    let val = p.next().value;
    while (p.peek().kind === "str") val += p.next().value;
    return { kind: "string", value: val };
  }
  if (v === "++" || v === "--") {
    p.next();
    return { kind: "binary", op: v === "++" ? "+=" : "-=", left: p.parseUnary(), right: { kind: "int", value: 1 } };
  }
  if (v === "&" || v === "*") { // address-of / deref (operand position only)
    p.next();
    t1(l, `${lang}/pointer`, `${v === "&" ? "address-of &" : "dereference *"} bridged; aliasing not preserved`);
    return { kind: "unary", op: v, expr: p.parseUnary() };
  }
  if (v === "(") {
    if (p.peek(1).value === "{") { // GNU statement expression
      t2(l, `${lang}/statement-expr`, "GNU statement expression ({...}) is native-only");
      p.next(); skipBalanced(p, "{", "}"); p.expect(")");
      return { kind: "name", name: "__stmt_expr" };
    }
    if (looksLikeType(p, ctx, 1)) { // cast (Type)expr / compound literal (Type){...}
      const save = p.pos, saveLoss = l.entries.length;
      try {
        p.next();
        const ty = parseType(p, ctx).type;
        // abstract array declarator in cast: (int[]){...} / (char[4])x
        if (p.match("[")) { if (!p.is("]")) parseCExpr(p, ctx); p.expect("]"); }
        p.expect(")");
        if (p.is("{")) {
          const init = primaryHook(p, ctx)!;
          t1(l, `${lang}/compound-literal`, "compound literal lowered to initializer list");
          return init;
        }
        const operand = p.parseUnary();
        t1(l, `${lang}/cast`, `cast to ${cType(ty, ctx.cpp, new Losses())} dropped; value kept`);
        return operand;
      } catch { p.pos = save; l.entries.length = saveLoss; return null; }
    }
    return null; // plain paren: shared parser
  }
  if (v === "{") { // initializer list / designated initializers
    p.next();
    const items: Expr[] = [], entries: { key: Expr; value: Expr }[] = [];
    let designated = false;
    if (!p.is("}")) do {
      if (p.is(".")) {
        p.next(); const name = p.ident(); p.expect("=");
        designated = true;
        entries.push({ key: { kind: "string", value: name }, value: parseCExpr(p, ctx) });
      } else if (p.is("[")) {
        t2(l, `${lang}/designated-init`, "array designated initializer [i]=v is native-only");
        skipBalanced(p, "[", "]"); p.expect("=");
        items.push(parseCExpr(p, ctx));
      } else items.push(parseCExpr(p, ctx));
    } while (p.match(",") && !p.is("}"));
    p.expect("}");
    if (designated && !items.length) return { kind: "map", entries };
    if (designated) t1(l, `${lang}/designated-init`, "mixed designated initializer lowered to array");
    return { kind: "array", items };
  }
  if (v === "[" && ctx.cpp) { // lambda [&x](params) [. ret] { body }
    if (p.peek(1).value === "[") return null; // attribute, handled by decl/stmt
    p.next();
    while (!p.eof() && !p.is("]")) p.next(); // captures
    p.expect("]");
    t1(l, "cpp/lambda-capture", "lambda captures bridged as [&]; capture mode not preserved");
    const params: Param[] = [];
    if (p.match("(") && !p.is(")")) {
      do {
        if (p.is("void") && p.peek(1).value === ")") { p.next(); break; }
        const ty = parseType(p, ctx).type;
        const name = p.peek().kind === "ident" ? p.next().value : "_";
        if (p.match("[")) { if (!p.is("]")) parseCExpr(p, ctx); p.expect("]"); }
        params.push({ name, type: ty });
      } while (p.match(","));
      p.expect(")");
    } else if (p.is(")")) p.next();
    while (["mutable", "constexpr", "noexcept", "consteval"].includes(p.peek().value)) p.next();
    let ret: Type | undefined;
    if (p.match(".")) ret = parseType(p, ctx).type; // trailing return (`->` normalised)
    const body = parseBlock(p, ctx);
    return { kind: "lambda", params, ret, body };
  }
  if (t.kind !== "ident") return null;

  if (v === "sizeof" || v === "_Alignof" || v === "alignof") {
    p.next();
    let arg: Expr;
    if (p.is("(") && looksLikeType(p, ctx, 1)) {
      p.next(); const ty = parseType(p, ctx).type; p.expect(")");
      arg = { kind: "string", value: cType(ty, ctx.cpp, new Losses()) };
    } else arg = p.parseUnary();
    t1(l, `${lang}/sizeof`, "sizeof kept as call; size is target-dependent");
    return { kind: "call", callee: { kind: "name", name: "sizeof" }, args: [arg] };
  }
  if (v === "new") {
    p.next();
    t2(l, "cpp/new", "new allocation is native-only (manual memory)");
    if (p.match("(")) { parseCExpr(p, ctx); p.expect(")"); } // placement new
    const ty = parseType(p, ctx).type;
    if (p.match("[")) { const n = parseCExpr(p, ctx); p.expect("]");
      return { kind: "call", callee: { kind: "name", name: "__new_array" }, args: [n] }; }
    const args = p.is("(") ? parseArgs(p, ctx) : p.is("{") ? [primaryHook(p, ctx)!] : [];
    const name = ty.kind === "named" ? ty.name : cType(ty, true, new Losses());
    return { kind: "call", callee: { kind: "name", name }, args };
  }
  if (v === "delete") {
    p.next(); if (p.match("[")) p.expect("]");
    t2(l, "cpp/delete", "delete is native-only (manual memory)");
    return { kind: "call", callee: { kind: "name", name: "delete" }, args: [p.parseUnary()] };
  }
  if (v === "co_await") {
    p.next();
    t1(l, "cpp/co-await", "co_await lifted as IR await; coroutine frame not in IR");
    return { kind: "await", expr: parseCExpr(p, ctx) };
  }
  if (v === "throw" || v === "co_yield" || v === "co_return") {
    p.next();
    if (v === "throw") t1(l, "cpp/throw", "throw lifted as IR throw");
    else t2(l, `${lang}/${v.replace("_", "-")}`, `${v} is native-only`);
    const arg = p.is(";") || p.is(")") || p.is(",") ? [] : [parseCExpr(p, ctx)];
    return { kind: "call", callee: { kind: "name", name: v }, args: arg };
  }
  if (v === "this") { p.next(); t1(l, "cpp/this", "this kept as name; receiver not in IR");
    return { kind: "name", name: "this" }; }
  if (["static_cast", "const_cast", "reinterpret_cast", "dynamic_cast"].includes(v) && p.peek(1).value === "<") {
    p.next(); p.next();
    parseType(p, ctx); expectGt(p);
    if (v === "static_cast") t1(l, "cpp/cast", "static_cast dropped; value kept");
    else t2(l, `cpp/${v.replace("_cast", "-cast")}`, `${v} is native-only; value kept`);
    p.expect("("); const e = parseCExpr(p, ctx); p.expect(")");
    return e;
  }
  if (UNSAFE_CALLS.has(v) && p.peek(1).value === "(") {
    t2(l, `${lang}/${v}`, `${v}() manual-memory/unsafe call is native-only`);
    return null; // shared parser builds the call verbatim
  }
  if (["printf", "puts", "putchar", "fprintf"].includes(v) && p.peek(1).value === "(") {
    p.next();
    const args = parseArgs(p, ctx);
    if (v === "puts") return { kind: "call", callee: { kind: "name", name: "print" }, args };
    if (v === "putchar") {
      t1(l, `${lang}/putchar`, "putchar lowered to print");
      return { kind: "call", callee: { kind: "name", name: "print" }, args };
    }
    const fmtArgs = v === "fprintf" ? args.slice(1) : args;
    if (v === "fprintf") t2(l, `${lang}/fprintf`, "fprintf stream target is native-only; lowered to print");
    if (fmtArgs[0]?.kind === "string") return printFromFormat(fmtArgs[0].value, fmtArgs.slice(1), ctx);
    t1(l, `${lang}/printf-format`, "non-literal printf format lowered to print(fmt, ...)");
    return { kind: "call", callee: { kind: "name", name: "print" }, args: fmtArgs };
  }
  if (v === "strlen" && p.peek(1).value === "(") {
    p.next(); const args = parseArgs(p, ctx);
    t1(l, `${lang}/strlen`, "strlen lowered to len");
    return { kind: "call", callee: { kind: "name", name: "len" }, args };
  }
  if (v === "strcmp" && p.peek(1).value === "(") {
    p.next(); const args = parseArgs(p, ctx);
    t1(l, `${lang}/strcmp`, "strcmp lowered to == (ordering lost)");
    return { kind: "binary", op: "==", left: args[0]!, right: args[1] ?? { kind: "null" } };
  }
  // scoped names: std::cout, Color::Red, ns::fn — member chain in IR
  if (p.peek(1).value === "::") {
    const segs = [p.next().value];
    while (p.match("::")) segs.push(p.ident());
    const last = segs[segs.length - 1]!;
    if (segs[0] === "std" && ["move", "forward"].includes(last) && p.is("(")) {
      const args = parseArgs(p, ctx);
      t1(l, `cpp/std-${last}`, `std::${last} dropped; value kept`);
      return args[0] ?? { kind: "null" };
    }
    if (segs[0] === "std" && ["make_unique", "make_shared"].includes(last)) {
      let typeName = "auto";
      if (p.match("<")) { const ty = parseType(p, ctx).type; expectGt(p);
        typeName = ty.kind === "named" ? ty.name : cType(ty, true, new Losses()); }
      const args = p.is("(") ? parseArgs(p, ctx) : [];
      t1(l, "cpp/smart-pointer", `std::${last} lowered to construction; ownership not preserved`);
      return { kind: "call", callee: { kind: "name", name: typeName }, args };
    }
    if (segs[0] === "std" && last === "to_string" && p.is("("))
      return { kind: "call", callee: { kind: "name", name: "str" }, args: parseArgs(p, ctx) };
    if (segs[0] === "std" && (last === "stoi" || last === "stol" || last === "stoll") && p.is("(")) {
      t1(l, "cpp/std-stoi", `std::${last} lowered to int()`);
      return { kind: "call", callee: { kind: "name", name: "int" }, args: parseArgs(p, ctx) };
    }
    if (segs[0] === "std" && (last === "stod" || last === "stof") && p.is("(")) {
      t1(l, "cpp/std-stod", `std::${last} lowered to float()`);
      return { kind: "call", callee: { kind: "name", name: "float" }, args: parseArgs(p, ctx) };
    }
    if (p.is("<")) { // std::sort<int>(...) etc: drop template args
      const save = p.pos, saveLoss = l.entries.length;
      try {
        p.next(); parseType(p, ctx);
        while (p.match(",")) parseType(p, ctx);
        expectGt(p);
        if (!p.is("(") && !p.is("{")) throw new Error("not a template call");
        t1(l, "cpp/template-args", "explicit template arguments dropped");
      } catch { p.pos = save; l.entries.length = saveLoss; }
    }
    let e: Expr = { kind: "name", name: segs[0]! };
    for (const sgm of segs.slice(1)) e = { kind: "member", object: e, name: sgm };
    return e;
  }
  if (p.peek(1).value === "::") return null;
  // template call foo<T>(args): speculative, only if `(` or `{` follows `>`
  if (ctx.cpp && p.peek(1).value === "<" && /^[A-Z_]/.test(v)) {
    const save = p.pos, saveLoss = l.entries.length;
    try {
      const name = p.next().value;
      p.next(); parseType(p, ctx);
      while (p.match(",")) parseType(p, ctx);
      expectGt(p);
      if (!p.is("(") && !p.is("{")) throw new Error("not a template call");
      t1(l, "cpp/template-args", "explicit template arguments dropped");
      return { kind: "name", name };
    } catch { p.pos = save; l.entries.length = saveLoss; return null; }
  }
  return null;
}

// ---------- lift: declarators / params ----------
type Declarator = {
  name: string; type: Type; init?: Expr;
  params?: Param[]; // set when declarator is a function
};

function applyPointer(t: Type, ctx: Ctx): Type {
  if (t.kind === "named" && t.name === "char") return T.string;
  if (t.kind === "void") { t1(ctx.losses, `${ctx.lang}/pointer`, "void* bridged as any"); return T.any; }
  if (t.kind === "string") { t1(ctx.losses, `${ctx.lang}/pointer`, "char** bridged as string"); return t; }
  t1(ctx.losses, `${ctx.lang}/pointer`, "pointer bridged as option; aliasing/mutation-through-pointer not preserved");
  return T.option(t);
}

function parseParams(p: Parser, ctx: Ctx): Param[] {
  p.expect("(");
  const params: Param[] = [];
  if (p.match(")")) return params;
  if (p.is("void") && p.peek(1).value === ")") { p.next(); p.next(); return params; }
  do {
    if (p.match("...")) {
      t1(ctx.losses, `${ctx.lang}/variadic`,
        "variadic ... parameter bridged as variadic args; va_list access not preserved");
      params.push({ name: "args", variadic: true });
      break;
    }
    // function-pointer parameter: ret (*name)(params)
    const save = p.pos;
    let ty: Type;
    try { ty = parseType(p, ctx).type; }
    catch { p.pos = save; throw new Error(`${ctx.lang}: bad parameter line ${p.peek().span.line}`); }
    while (p.match("*")) ty = applyPointer(ty, ctx);
    if (ctx.cpp) while (p.match("&") || p.match("&&"))
      t1(ctx.losses, "cpp/reference", "reference bridged as owned value; aliasing not preserved");
    if (p.is("(") && p.peek(1).value === "*") { // (*cb)(...)
      p.next(); p.next();
      const name = p.peek().kind === "ident" ? p.next().value : "_cb";
      p.expect(")");
      const inner = parseParams(p, ctx);
      t1(ctx.losses, `${ctx.lang}/fn-pointer`, "function pointer parameter bridged as function type");
      params.push({ name, type: { kind: "fn", params: inner.map((x) => x.type ?? T.any), ret: ty } });
      continue;
    }
    let name = p.peek().kind === "ident" ? p.next().value : `arg${params.length}`;
    if (p.match("[")) { // array parameter decays to pointer in C
      if (!p.is("]")) parseCExpr(p, ctx);
      p.expect("]");
      ty = T.array(ty);
      t1(ctx.losses, `${ctx.lang}/array-param`, "array parameter bridged as array; decay/length not preserved");
    }
    if (name === "argv" && ty.kind === "string") ty = T.array(T.string);
    const param: Param = { name, type: ty };
    if (p.match("=")) param.default = parseCExpr(p, ctx);
    params.push(param);
  } while (p.match(","));
  p.expect(")");
  if (!ctx.cpp) {
    // C emit passes array lengths as a hidden `<name>_len` parameter right
    // after each array parameter; fold that pair back into one array param
    // so emitted C re-lifts to the same IR (body uses of `<name>_len`
    // resolve to the hidden parameter again on emit).
    for (let i = 0; i + 1 < params.length; i++) {
      const a = params[i]!, b = params[i + 1]!;
      if (a.type?.kind === "array" && b.name === `${a.name}_len` && b.type?.kind === "int") {
        params.splice(i + 1, 1);
        t1(ctx.losses, "c/array-param",
          `hidden length parameter ${b.name} folded into array parameter ${a.name}`);
        const c = params[i + 1];
        if (a.type.of.kind === "array" && c?.name === `${a.name}_lens` &&
            c.type?.kind === "array") {
          params.splice(i + 1, 1);
          t1(ctx.losses, "c/array-param",
            `hidden inner-lengths parameter ${c.name} folded into array parameter ${a.name}`);
        }
      }
    }
  }
  return params;
}

/** After a base type: [*&]* name [ [size] | (params) ] [= init | {init} | (args)] */
function parseDeclarator(p: Parser, ctx: Ctx, base: Type, opts: { fnOk?: boolean } = {}): Declarator {
  let ty = base;
  while (p.match("*")) ty = applyPointer(ty, ctx);
  if (ctx.cpp) while (p.match("&") || p.match("&&"))
    t1(ctx.losses, "cpp/reference", "reference bridged as owned value; aliasing not preserved");
  while (["const", "volatile", "restrict"].includes(p.peek().value)) p.next();
  if (p.is("(") && p.peek(1).value === "*") { // function pointer declarator
    p.next(); p.next();
    const name = p.peek().kind === "ident" ? p.next().value : "_fp";
    p.expect(")");
    const params = parseParams(p, ctx);
    t1(ctx.losses, `${ctx.lang}/fn-pointer`, "function pointer bridged as function type");
    return { name, type: { kind: "fn", params: params.map((x) => x.type ?? T.any), ret: ty } };
  }
  let name = "";
  if (p.match("~")) name = "~" + p.ident();
  else if (p.peek().value === "operator") {
    p.next();
    name = "operator" + p.next().value;
    t2(ctx.losses, "cpp/operator-overload", `operator overload ${name} is native-only`);
  } else name = p.ident();
  while (p.match("::")) name += "::" + (p.match("~") ? "~" : "") + p.ident();
  // array suffix(es)
  while (p.match("[")) {
    if (!p.is("]")) {
      const size = parseCExpr(p, ctx);
      if (size.kind !== "int")
        t1(ctx.losses, `${ctx.lang}/fixed-array`, "fixed array length dropped");
    }
    p.expect("]");
    ty = T.array(ty);
  }
  if (p.is("(")) {
    // function declarator vs constructor-style init `Point p(1, 2)`
    const inner = p.peek(1);
    const fnLike = opts.fnOk && (inner.value === ")" || inner.value === "..." ||
      looksLikeType(p, ctx, 1) || inner.value === "void" ||
      (inner.kind === "ident" && (p.peek(2).kind === "ident" ||
        ["*", "&", "&&"].includes(p.peek(2).value) ||
        (/^[A-Z]/.test(inner.value) && p.peek(2).value === ")"))));
    if (fnLike) return { name, type: ty, params: parseParams(p, ctx) };
    const args = parseArgs(p, ctx);
    const typeName = ty.kind === "named" ? ty.name : undefined;
    const init: Expr = args.length === 1 && !typeName ? args[0]!
      : { kind: "call", callee: { kind: "name", name: typeName ?? name }, args };
    return { name, type: ty, init };
  }
  if (p.match("=")) return { name, type: ty, init: parseCExpr(p, ctx) };
  if (p.is("{")) return { name, type: ty, init: primaryHook(p, ctx)! };
  if (p.match(":")) { // bitfield (struct member) — caller reports
    parseCExpr(p, ctx);
    t2(ctx.losses, `${ctx.lang}/bitfield`, "bitfield width is native-only");
  }
  return { name, type: ty };
}

/** C emit lowers an array local to `elem * name = (elem[]){...}` plus a
 *  length companion; lift that shape back to an array-typed declaration
 *  so emitted C re-lifts to the same IR. */
function arrayLocalType(type: Type, init: Expr | undefined, ctx: Ctx): Type {
  if (ctx.cpp || init?.kind !== "array") return type;
  if (type.kind !== "option" && type.kind !== "string") return type;
  let leaf: Type = type;
  while (leaf.kind === "option") leaf = leaf.of;
  const build = (e: Expr): Type =>
    e.kind === "array" ? T.array(e.items.length ? build(e.items[0]!) : leaf) : leaf;
  t1(ctx.losses, "c/array-local",
    "pointer to array literal lifted as array; length companion folded");
  return build(init);
}

function skipAttributes(p: Parser, ctx: Ctx) {
  for (;;) {
    if (p.is("[") && p.peek(1).value === "[") {
      t1(ctx.losses, `${ctx.lang}/attribute`, "[[attribute]] dropped");
      let depth = 0;
      while (!p.eof()) { const t = p.next(); if (t.value === "[") depth++; else if (t.value === "]" && --depth === 0) break; }
      continue;
    }
    if (["__attribute__", "__declspec", "alignas", "_Alignas"].includes(p.peek().value)) {
      p.next(); if (p.is("(")) skipBalanced(p, "(", ")");
      t1(ctx.losses, `${ctx.lang}/attribute`, "compiler attribute dropped");
      continue;
    }
    return;
  }
}

// ---------- lift: statements ----------
function parseBlock(p: Parser, ctx: Ctx): Stmt[] {
  p.expect("{");
  const out: Stmt[] = [];
  while (!p.eof() && !p.is("}")) {
    const before = p.pos;
    try { out.push(...parseStmt(p, ctx)); }
    catch (e) {
      t2(ctx.losses, `${ctx.lang}/parse-stmt`, `could not lift statement: ${(e as Error).message}`);
      let depth = 0;
      while (!p.eof()) {
        if (depth === 0 && (p.is(";") || p.is("}"))) { p.match(";"); break; }
        const tok = p.next();
        if (tok.value === "{") depth++;
        else if (tok.value === "}") depth--;
      }
    }
    if (p.pos === before) p.next();
  }
  p.expect("}");
  if (!ctx.cpp) {
    // fold C-emit length companions (`long long xs_len = 3;` /
    // `long long * grid_lens = (long long[]){2, 3};`) following the
    // array declaration they belong to; emit regenerates them
    for (let i = out.length - 1; i > 0; i--) {
      const s = out[i]!;
      if (s.kind !== "let" || !s.init) continue;
      for (let j = i - 1; j >= Math.max(0, i - 2); j--) {
        const prev = out[j]!;
        if (prev.kind !== "let" || prev.type?.kind !== "array" ||
            prev.init?.kind !== "array") continue;
        const isLen = s.name === `${prev.name}_len` && s.init.kind === "int" &&
          s.init.value === prev.init.items.length;
        const isLens = s.name === `${prev.name}_lens` && s.init.kind === "array" &&
          s.init.items.length === prev.init.items.length &&
          s.init.items.every((it, k) => it.kind === "int" &&
            prev.init!.kind === "array" &&
            prev.init.items[k]?.kind === "array" &&
            it.value === (prev.init.items[k] as { items: Expr[] }).items.length);
        if (isLen || isLens) {
          out.splice(i, 1);
          t1(ctx.losses, "c/array-local",
            `length companion ${s.name} folded into array ${prev.name}`);
          break;
        }
      }
    }
  }
  return out;
}
function parseBody(p: Parser, ctx: Ctx): Stmt[] {
  return p.is("{") ? parseBlock(p, ctx) : parseStmt(p, ctx);
}

function isDeclStart(p: Parser, ctx: Ctx): boolean {
  const v = p.peek().value;
  if (["const", "constexpr", "static", "extern", "register", "volatile", "mutable",
       "struct", "enum", "class", "union", "typedef", "using", "auto", "signed",
       "unsigned", "short", "long", "thread_local", "inline"].includes(v)) return true;
  if (BUILTIN_TYPES.has(v) || ctx.types.has(v)) return true;
  if (v === "std" && p.peek(1).value === "::") {
    let k = 1;
    while (p.peek(k).value === "::" && p.peek(k + 1).kind === "ident") k += 2;
    if (p.peek(k).value === "<") { // std::vector<int> xs
      let depth = 0;
      while (p.peek(k).kind !== "eof") {
        const tok = p.peek(k++).value;
        if (tok === "<") depth++;
        else if (tok === ">" && --depth === 0) break;
        else if (tok === ">>") { depth -= 2; if (depth <= 0) break; }
      }
    }
    return p.peek(k).kind === "ident" || ["*", "&", "&&"].includes(p.peek(k).value);
  }
  if (p.peek().kind === "ident") {
    const n1 = p.peek(1).value;
    // `Point p;` / `Point p = ..` / `Point *p` / `Point &r = ..` / `vector<int> xs`
    if (p.peek(1).kind === "ident") return true;
    if ((n1 === "*" || n1 === "&" || n1 === "&&") && p.peek(2).kind === "ident") return true;
    if (n1 === "<" && /^[A-Z_]/.test(v)) return true;
    if (n1 === "::") { // ns::Type name;  vs  ns::fn();
      let k = 1;
      while (p.peek(k).value === "::" && p.peek(k + 1).kind === "ident") k += 2;
      return p.peek(k).kind === "ident" || p.peek(k).value === "*" || p.peek(k).value === "&";
    }
  }
  return false;
}

function parseDeclStmts(p: Parser, ctx: Ctx): Stmt[] {
  const l = ctx.losses;
  skipAttributes(p, ctx);
  if (p.match("typedef")) {
    const ty = parseType(p, ctx).type;
    const d = parseDeclarator(p, ctx, ty);
    ctx.types.add(d.name);
    p.expect(";");
    t1(l, `${ctx.lang}/typedef`, `local typedef ${d.name} registered; alias not in statement IR`);
    return [{ kind: "comment", text: `typedef ${d.name}` }];
  }
  if (p.match("using")) {
    if (p.match("namespace")) { while (!p.eof() && !p.match(";")) p.next();
      t1(l, "cpp/using-namespace", "using namespace dropped"); return []; }
    const name = p.ident();
    if (p.match("=")) { parseType(p, ctx); ctx.types.add(name); }
    while (!p.eof() && !p.match(";")) p.next();
    t1(l, "cpp/using", `using ${name} dropped`);
    return [];
  }
  const pt = parseType(p, ctx);
  if (pt.isStatic) t1(l, `${ctx.lang}/static-local`, "static local persistence not preserved");
  const out: Stmt[] = [];
  for (;;) {
    // structured binding: auto [a, b] = expr;
    if (p.is("[")) {
      p.next();
      const names: string[] = [];
      do { names.push(p.ident()); } while (p.match(","));
      p.expect("]"); p.expect("=");
      const init = parseCExpr(p, ctx);
      t2(l, "cpp/structured-binding", "structured binding is native-only; lowered to indexing");
      names.forEach((name, idx) => out.push({ kind: "let", name, mutable: !pt.isConst,
        init: { kind: "index", object: init, index: { kind: "int", value: idx } } }));
      p.expect(";");
      return out;
    }
    const d = parseDeclarator(p, ctx, pt.type, { fnOk: true });
    if (d.params) { // local prototype
      t1(l, `${ctx.lang}/prototype`, `local prototype ${d.name} dropped`);
    } else {
      out.push({ kind: "let", name: d.name, type: arrayLocalType(d.type, d.init, ctx), mutable: !pt.isConst, init: d.init });
    }
    if (!p.match(",")) break;
  }
  p.expect(";");
  return out;
}

/** std::cout << a << b  ->  print(a, b);  std::cin >> x -> T2 input */
function streamStmt(e: Expr, ctx: Ctx): Stmt[] | null {
  const spine = (x: Expr, op: string): Expr[] =>
    x.kind === "binary" && x.op === op ? [...spine(x.left, op), x.right] : [x];
  const flat = (x: Expr): string | null =>
    x.kind === "name" ? x.name : x.kind === "member" ? (flat(x.object) ? `${flat(x.object)}.${x.name}` : null) : null;
  if (e.kind === "binary" && e.op === "<<") {
    const parts = spine(e, "<<");
    const head = flat(parts[0]!);
    if (head === "std.cout" || head === "cout" || head === "std.cerr" || head === "cerr") {
      if (head.includes("cerr")) t1(ctx.losses, "cpp/cerr", "std::cerr lowered to print (stdout); stream distinction not preserved");
      const segs = parts.slice(1).filter((a) => flat(a) !== "std.endl" && flat(a) !== "endl");
      const interpParts: (string | Expr)[] = [];
      for (const seg of segs) {
        if (seg.kind === "string") interpParts.push(seg.value);
        else { interpParts.push(""); interpParts.push(seg); }
      }
      interpParts.push("");
      const arg: Expr = segs.length === 1 ? segs[0]! : { kind: "interp", parts: interpParts };
      return [{ kind: "expr", expr: { kind: "call", callee: { kind: "name", name: "print" }, args: [arg] } }];
    }
  }
  if (e.kind === "binary" && e.op === ">>") {
    const parts = spine(e, ">>");
    const head = flat(parts[0]!);
    if (head === "std.cin" || head === "cin") {
      t1(ctx.losses, "cpp/cin", "std::cin lowered to input(); formatted extraction/typing not preserved");
      return parts.slice(1).map((target) => ({ kind: "assign" as const, target, op: "=",
        value: { kind: "call" as const, callee: { kind: "name" as const, name: "input" }, args: [] } }));
    }
  }
  return null;
}

function exprToStmt(e: Expr, ctx: Ctx): Stmt[] {
  const streamed = streamStmt(e, ctx);
  if (streamed) return streamed;
  const inc = incdecAssign(e);
  if (inc) return [inc];
  if (e.kind === "binary" && (ASSIGN_OPS.has(e.op) || e.op === "<<=" || e.op === ">>="))
    return [{ kind: "assign", target: e.left, op: e.op, value: e.right }];
  return [{ kind: "expr", expr: e }];
}

function parseSwitch(p: Parser, ctx: Ctx): Stmt[] {
  t1(ctx.losses, `${ctx.lang}/switch`,
    "switch lowered to if/else chain; fallthrough preserved, Duff's device not modelled");
  p.expect("(");
  const disc = parseCExpr(p, ctx);
  p.expect(")");
  p.expect("{");
  const cases: { values: Expr[] | null; body: Stmt[] }[] = [];
  let cur: { values: Expr[] | null; body: Stmt[] } | null = null;
  while (!p.eof() && !p.is("}")) {
    if (p.match("case")) {
      const val = parseCExpr(p, ctx);
      p.expect(":");
      if (cur && cur.body.length === 0 && cur.values) cur.values.push(val);
      else { cur = { values: [val], body: [] }; cases.push(cur); }
    } else if (p.match("default")) {
      p.expect(":");
      cur = { values: null, body: [] }; cases.push(cur);
    } else {
      const stmts = parseStmt(p, ctx);
      if (cur) cur.body.push(...stmts); // keep break: fallthrough semantics
    }
  }
  p.expect("}");
  return switchToIf(disc, cases, { fallthrough: true, losses: ctx.losses,
    construct: `${ctx.lang}/switch` });
}

function parseStmt(p: Parser, ctx: Ctx): Stmt[] {
  const l = ctx.losses, lang = ctx.lang;
  skipAttributes(p, ctx);
  const t = p.peek();
  if (t.kind === "comment") { p.next(); return [{ kind: "comment", text: t.value }]; }
  if (p.match(";")) return [];
  if (p.is("{")) return parseBlock(p, ctx);
  const v = t.value;
  if (ctx.cpp && ["class", "struct", "enum", "union"].includes(v) &&
      p.peek(1).kind === "ident" &&
      ["{", ":", ";"].includes(p.peek(2).value)) {
    // local type declaration -> nested-decl marker statement
    const decls = parseTypeDecl(p, ctx);
    p.match(";");
    t1(l, "cpp/nested-type", "nested type kept as marker declaration");
    return decls.map((d): Stmt => d.kind === "const"
      ? { kind: "let", name: d.name, mutable: false, init: d.value }
      : d.kind === "fn"
        ? { kind: "let", name: d.name, mutable: false,
            init: { kind: "lambda", params: d.params, ret: d.ret, body: d.body, async: d.async } }
        : { kind: "expr", expr: declToMarker(d) });
  }

  if (v === "if") {
    p.next(); p.match("constexpr");
    p.expect("(");
    const pre: Stmt[] = [];
    // if-init / declaration condition: if (auto x = f(); cond) / if (int x = f())
    if (isDeclStart(p, ctx)) {
      const save = p.pos;
      try {
        const decls = parseDeclStmts(p, ctx); // consumes through ';'
        pre.push(...decls);
      } catch { p.pos = save; }
    }
    let cond: Expr;
    if (pre.length) cond = parseCExpr(p, ctx);
    else if (isDeclStart(p, ctx)) {
      const pt = parseType(p, ctx);
      const d = parseDeclarator(p, ctx, pt.type);
      pre.push({ kind: "let", name: d.name, type: d.type, mutable: true, init: d.init });
      cond = { kind: "name", name: d.name };
      t1(l, `${lang}/decl-condition`, "declaration in condition lowered to let + name test");
    } else cond = parseCExpr(p, ctx);
    p.expect(")");
    const then = parseBody(p, ctx);
    const els = p.match("else") ? parseBody(p, ctx) : undefined;
    return [...pre, { kind: "if", cond, then, else: els }];
  }
  if (v === "while") {
    p.next(); p.expect("(");
    const cond = parseCExpr(p, ctx);
    p.expect(")");
    return [{ kind: "while", cond, body: parseBody(p, ctx) }];
  }
  if (v === "do") {
    p.next();
    const body = parseBody(p, ctx);
    p.expect("while"); p.expect("(");
    const cond = parseCExpr(p, ctx);
    p.expect(")"); p.expect(";");
    t1(l, `${lang}/do-while`, "do-while lowered to while(true)+break-if; continue skips the condition check");
    return [{ kind: "while", cond: { kind: "bool", value: true }, body: [
      ...body,
      { kind: "if", cond: { kind: "unary", op: "!", expr: cond }, then: [{ kind: "break" }] },
    ] }];
  }
  if (v === "for") {
    p.next(); p.expect("(");
    // range-for: for (decl : expr)
    if (ctx.cpp && isDeclStart(p, ctx)) {
      const save = p.pos, saveLoss = l.entries.length;
      try {
        const pt = parseType(p, ctx);
        let name: string;
        if (p.match("[")) {
          name = p.ident();
          while (p.match(",")) p.ident();
          p.expect("]");
          t2(l, "cpp/structured-binding", "structured binding in range-for is native-only");
        } else {
          while (p.match("*") || p.match("&") || p.match("&&")) { /* ref/ptr */ }
          name = p.ident();
        }
        if (!p.match(":")) throw new Error("not range-for");
        const iter = parseCExpr(p, ctx);
        p.expect(")");
        return [{ kind: "forEach", name, iter, body: parseBody(p, ctx) }];
      } catch { p.pos = save; l.entries.length = saveLoss; }
    }
    let init: Stmt | undefined;
    if (!p.match(";")) {
      if (isDeclStart(p, ctx)) {
        const decls = parseDeclStmts(p, ctx);
        init = decls[0];
        if (decls.length > 1) t1(l, `${lang}/for-init`, "extra for-init declarations dropped");
      } else {
        init = exprToStmt(parseCExpr(p, ctx), ctx)[0];
        p.expect(";");
      }
    }
    const cond = p.is(";") ? undefined : parseCExpr(p, ctx);
    p.expect(";");
    const step = p.is(")") ? undefined : exprToStmt(parseCExpr(p, ctx), ctx)[0];
    p.expect(")");
    return [{ kind: "forC", init, cond, step, body: parseBody(p, ctx) }];
  }
  if (v === "switch") { p.next(); return parseSwitch(p, ctx); }
  if (v === "return") {
    p.next();
    if (p.match(";")) return [{ kind: "return" }];
    const value = p.is("{") ? primaryHook(p, ctx)! : parseCExpr(p, ctx);
    p.expect(";");
    return [{ kind: "return", value }];
  }
  if (v === "break" || v === "continue") {
    p.next(); p.expect(";");
    return [{ kind: v }];
  }
  if (v === "goto") {
    p.next(); const label = p.ident(); p.expect(";");
    t2(l, `${lang}/goto`, `goto ${label} is native-only`);
    return [{ kind: "native", source: `goto ${label};`, lang }];
  }
  if (v === "try") {
    p.next();
    if (!ctx.cpp) {
      t2(l, "c/try", "try/catch is not C; bodies concatenated");
      const out = parseBody(p, ctx);
      while (p.match("catch")) {
        if (p.is("(")) skipBalanced(p, "(", ")");
        out.push(...parseBody(p, ctx));
      }
      return out;
    }
    const body = parseBody(p, ctx);
    const catches: { name?: string; type?: string; body: Stmt[] }[] = [];
    while (p.match("catch")) {
      let ctype: string | undefined, cname: string | undefined;
      if (p.match("(")) {
        const words: string[] = [];
        while (!p.is(")") && !p.eof()) {
          const tok = p.next();
          if (tok.kind === "ident" && !["const", "volatile"].includes(tok.value))
            words.push(tok.value);
          if (tok.value === "...") words.push("...");
        }
        p.expect(")");
        if (words.includes("...")) ctype = undefined;
        else if (words.length >= 2) {
          ctype = words.slice(0, -1).join("::").replace(/::(exception|runtime_error)/, "::$1");
          cname = words[words.length - 1];
          // std exception: words were [std, exception, e]
          if (words[0] === "std") ctype = `std::${words[1]}`;
        } else if (words.length === 1) ctype = words[0];
      }
      catches.push({ name: cname, type: ctype, body: parseBody(p, ctx) });
    }
    const first = catches[0];
    return [{ kind: "try", body, catchName: first?.name, catchType: first?.type,
      catchBody: first?.body, catches: catches.length > 1 ? catches : undefined }];
  }
  if (v === "throw") {
    p.next();
    const value = p.is(";") ? undefined : parseCExpr(p, ctx);
    p.expect(";");
    return [{ kind: "throw", value }];
  }
  if (["asm", "__asm__", "__asm"].includes(v)) {
    p.next();
    t2(l, `${lang}/asm`, "inline asm is native-only");
    while (!p.eof() && !p.match(";")) { if (p.is("(")) skipBalanced(p, "(", ")"); else p.next(); }
    return [{ kind: "native", source: "asm(...);", lang }];
  }
  if (v === "static_assert" || v === "_Static_assert") {
    p.next(); if (p.is("(")) skipBalanced(p, "(", ")"); p.expect(";");
    t1(l, `${lang}/static-assert`, "static_assert dropped");
    return [];
  }
  // label: ident ':'
  if (t.kind === "ident" && p.peek(1).value === ":") {
    const label = p.next().value; p.next();
    t2(l, `${lang}/label`, `label ${label}: is native-only`);
    return [{ kind: "native", source: `${label}:`, lang }, ...parseStmt(p, ctx)];
  }
  if (isDeclStart(p, ctx)) return parseDeclStmts(p, ctx);
  const e = parseCExpr(p, ctx);
  p.expect(";");
  return exprToStmt(e, ctx);
}

// ---------- lift: declarations ----------
function parseEnumBody(p: Parser, ctx: Ctx): { name: string; value?: Expr }[] {
  p.expect("{");
  const variants: { name: string; value?: Expr }[] = [];
  while (!p.eof() && !p.is("}")) {
    if (p.peek().kind === "comment") { p.next(); continue; }
    const name = p.ident();
    const value = p.match("=") ? parseCExpr(p, ctx) : undefined;
    variants.push({ name, value });
    if (!p.match(",")) break;
  }
  p.expect("}");
  return variants;
}

/** Class-method lowering: explicit self param, field refs -> self.field,
 *  this -> self, sibling calls -> Class_method(self, ...). Constructors
 *  build and return a value instead. Shadowing by params/locals respected
 *  approximately (any let/param with the field name wins). */
function lowerMethod(fn: Extract<Decl, { kind: "fn" }>, className: string,
                     fields: string[], methods: Set<string>) {
  const isCtor = fn.name === `${className}_new`;
  const selfName = isCtor ? "_self" : "self";
  const locals = new Set(fn.params.map((pp) => pp.name));
  const collect = (n: unknown) => {
    if (Array.isArray(n)) return n.forEach(collect);
    if (n && typeof n === "object") {
      const o = n as Record<string, unknown>;
      if ((o.kind === "let" || o.kind === "forRange" || o.kind === "forEach") && typeof o.name === "string")
        locals.add(o.name);
      Object.values(o).forEach(collect);
    }
  };
  collect(fn.body);
  const fieldSet = new Set(fields.filter((f) => !locals.has(f)));
  const rw = (n: unknown): unknown => {
    if (Array.isArray(n)) return n.map(rw);
    if (n && typeof n === "object") {
      const o = n as Record<string, unknown>;
      if (o.kind === "name" && o.name === "this") return { kind: "name", name: selfName };
      if (o.kind === "name" && fieldSet.has(o.name as string))
        return { kind: "member", object: { kind: "name", name: selfName }, name: o.name };
      if (o.kind === "call") {
        const callee = o.callee as Expr;
        if (callee.kind === "name" && methods.has(callee.name) && !locals.has(callee.name)) {
          o.callee = { kind: "name", name: `${className}_${callee.name}` };
          o.args = [{ kind: "name", name: selfName }, ...((o.args as Expr[]).map(rw) as Expr[])];
          return o;
        }
      }
      if (isCtor && o.kind === "return" && !o.value)
        return { kind: "return", value: { kind: "name", name: "_self" } };
      for (const k of Object.keys(o)) o[k] = rw(o[k]);
      return o;
    }
    return n;
  };
  fn.body = rw(fn.body) as Stmt[];
  if (isCtor) {
    fn.ret = T.named(className);
    fn.body = [{ kind: "let", name: "_self", type: T.named(className), mutable: true },
      ...fn.body, { kind: "return", value: { kind: "name", name: "_self" } }];
  } else {
    fn.params = [{ name: "self", type: T.named(className) }, ...fn.params];
  }
}

function parseClassBody(p: Parser, ctx: Ctx, className: string): Decl[] {
  const l = ctx.losses;
  p.expect("{");
  const fields: { name: string; type?: Type }[] = [];
  const extra: Decl[] = [];
  let access = "private";
  while (!p.eof() && !p.is("}")) {
    skipAttributes(p, ctx);
    const t = p.peek();
    if (t.kind === "comment") { p.next(); continue; }
    if (p.match(";")) continue;
    if (["public", "private", "protected"].includes(t.value) && p.peek(1).value === ":") {
      access = p.next().value; p.next();
      t1(l, "cpp/access", "access specifiers dropped; members flattened");
      continue;
    }
    if (p.match("template")) {
      t2(l, "cpp/template", "member template is native-only");
      if (p.is("<")) skipAnglesC(p);
      continue;
    }
    if (p.match("friend")) {
      t1(l, "cpp/friend", "friend declaration dropped");
      while (!p.eof() && !p.is(";") && !p.is("{") && !p.is("}")) p.next();
      if (p.is("{")) skipBalanced(p, "{", "}"); else p.match(";");
      continue;
    }
    if (["struct", "class", "union", "enum"].includes(t.value)) {
      extra.push(...parseTypeDecl(p, ctx));
      continue;
    }
    if (p.match("typedef")) {
      const ty = parseType(p, ctx).type;
      const d = parseDeclarator(p, ctx, ty);
      ctx.types.add(d.name); p.expect(";");
      extra.push({ kind: "alias", name: d.name, type: d.type });
      continue;
    }
    if (p.match("using")) {
      const name = p.peek().kind === "ident" ? p.next().value : "";
      if (p.match("=")) { const ty = parseType(p, ctx).type; ctx.types.add(name);
        extra.push({ kind: "alias", name, type: ty }); }
      while (!p.eof() && !p.match(";")) p.next();
      continue;
    }
    if (p.match("static_assert")) {
      if (p.is("(")) skipBalanced(p, "(", ")"); p.expect(";");
      t1(l, "cpp/static-assert", "static_assert dropped");
      continue;
    }
    // constructor / destructor: Name(params) / ~Name(params), no return type
    // (possibly virtual: virtual ~Name() = default;)
    if ((t.value === className && p.peek(1).value === "(") ||
        (t.value === "~" && p.peek(1).value === className) ||
        (t.value === "virtual" && p.peek(1).value === "~" &&
         p.peek(2).value === className)) {
      p.match("virtual");
      const isDtor = p.match("~");
      p.next(); // class name
      const params = parseParams(p, ctx);
      skipTrailingQuals(p, ctx);
      if (p.match(":")) skipCtorInit(p, ctx);
      const body = p.is("{") ? parseBlock(p, ctx) : (skipFnTail(p, ctx), []);
      t1(l, "cpp/class-method", `class ${className} methods lowered to ${className}_<method> functions; receiver/this not in IR`);
      extra.push({ kind: "fn", name: `${className}_${isDtor ? "drop" : "new"}`,
        params, ret: T.void, body, exported: access === "public" });
      continue;
    }
    const pt = parseType(p, ctx);
    for (;;) {
      const d = parseDeclarator(p, ctx, pt.type, { fnOk: true });
      if (d.params) { // method
        let ret = d.type;
        if (p.match(".")) ret = parseType(p, ctx).type; // trailing return
        skipTrailingQuals(p, ctx);
        if (p.match(":")) skipCtorInit(p, ctx);
        const body = p.is("{") ? parseBlock(p, ctx) : (skipFnTail(p, ctx), []);
        t1(l, "cpp/class-method", `class ${className} methods lowered to ${className}_<method> functions; receiver/this not in IR`);
        extra.push({ kind: "fn", name: `${className}_${d.name.replace(/^operator/, "op_")}`,
          params: d.params, ret, body, exported: access === "public" });
        break;
      }
      if (pt.isStatic) {
        extra.push({ kind: "const", name: `${className}_${d.name}`, type: d.type,
          value: d.init ?? { kind: "null" }, exported: access === "public" });
        t1(l, "cpp/static-member", `static member lowered to ${className}_${d.name}`);
      } else fields.push({ name: d.name, type: d.type });
      if (d.init && !pt.isStatic)
        t1(l, "cpp/member-init", `in-class initializer for ${d.name} dropped`);
      if (!p.match(",")) break;
    }
    p.match(";");
  }
  p.expect("}");
  ctx.classes.set(className, fields.map((f) => f.name));
  const methods = new Set(extra.filter((d) => d.kind === "fn")
    .map((d) => (d as { name: string }).name.slice(className.length + 1)));
  for (const d of extra)
    if (d.kind === "fn") lowerMethod(d, className, fields.map((f) => f.name), methods);
  return [{ kind: "struct", name: className, fields, exported: true }, ...extra];
}

function skipAnglesC(p: Parser) { // peek is "<"
  let depth = 0;
  while (!p.eof()) {
    const t = p.next();
    if (t.value === "<") depth++;
    else if (t.value === ">") depth--;
    else if (t.value === ">>") depth -= 2;
    else if (t.value === ">=") depth--;
    if (depth <= 0) break;
  }
}
function skipTrailingQuals(p: Parser, ctx: Ctx) {
  for (;;) {
    const v = p.peek().value;
    if (["const", "noexcept", "override", "final", "&", "&&", "mutable"].includes(v)) {
      p.next();
      if (v === "noexcept" && p.is("(")) skipBalanced(p, "(", ")");
      continue;
    }
    if (v === "throw" && p.peek(1).value === "(") { p.next(); skipBalanced(p, "(", ")"); continue; }
    if (v === "requires") {
      t2(ctx.losses, "cpp/requires", "requires clause is native-only");
      while (!p.eof() && !p.is("{") && !p.is(";")) p.next();
      continue;
    }
    return;
  }
}
function skipCtorInit(p: Parser, ctx: Ctx) { // after ':' up to body '{'
  t1(ctx.losses, "cpp/ctor-init", "constructor member-initializer list dropped");
  while (!p.eof() && !p.is("{")) {
    if (p.is("(") || p.is("[")) skipBalanced(p, p.peek().value, p.peek().value === "(" ? ")" : "]");
    else p.next();
  }
}
function skipFnTail(p: Parser, ctx: Ctx) { // ';' | '= default/delete/0 ;'
  if (p.match("=")) {
    const v = p.next().value;
    if (v === "delete") t2(ctx.losses, "cpp/deleted-fn", "= delete function is native-only");
    else t1(ctx.losses, "cpp/defaulted-fn", `= ${v} function lowered to empty body`);
  }
  p.expect(";");
}

/** struct/class/union/enum definition or forward declaration. */
function parseTypeDecl(p: Parser, ctx: Ctx, opts: { typedef?: boolean } = {}): Decl[] {
  const l = ctx.losses, lang = ctx.lang;
  const kw = p.next().value;
  skipAttributes(p, ctx);
  if (kw === "enum") {
    p.match("class"); p.match("struct");
    const name = p.peek().kind === "ident" ? p.next().value : "";
    if (p.match(":")) parseType(p, ctx); // underlying type
    if (!p.is("{")) { p.expect(";"); return name ? [{ kind: "enum", name, variants: [] }] : []; }
    const variants = parseEnumBody(p, ctx);
    const out: Decl[] = [];
    if (name) { ctx.types.add(name);
      out.push(...enumValueDecls(name, variants, lang, l, true)); }
    // trailing declarators: enum {...} x; / anonymous enum constants
    if (!p.match(";")) {
      for (;;) {
        const d = parseDeclarator(p, ctx, name ? T.named(name) : T.int);
        out.push({ kind: "const", name: d.name, type: d.type, value: d.init ?? { kind: "null" } });
        if (!p.match(",")) break;
      }
      p.expect(";");
    }
    if (!name && !out.length) { // anonymous enum: constants
      t1(l, `${lang}/anonymous-enum`, "anonymous enum lowered to int constants");
      variants.forEach((v, idx) =>
        out.push({ kind: "const", name: v.name, type: T.int,
          value: v.value ?? { kind: "int", value: idx } }));
    }
    return out;
  }
  const name = p.peek().kind === "ident" ? p.next().value : "";
  p.match("final");
  if (kw === "union") t1(l, `${lang}/union`, "union lowered to struct shape; member overlap not preserved");
  if (p.match(":")) { // inheritance
    t2(l, "cpp/inheritance", "base classes are native-only; dropped");
    while (!p.eof() && !p.is("{") && !p.is(";")) p.next();
  }
  if (!p.is("{")) { // forward declaration / variable of elaborated type
    if (p.match(";")) {
      if (name) ctx.types.add(name);
      return name ? [{ kind: "struct", name, fields: [], exported: true }] : [];
    }
    const out: Decl[] = [];
    for (;;) {
      const d = parseDeclarator(p, ctx, T.named(name || kw));
      out.push({ kind: "const", name: d.name, type: d.type, value: d.init ?? { kind: "null" } });
      if (!p.match(",")) break;
    }
    p.expect(";");
    return out;
  }
  const className = name || "_anon";
  ctx.types.add(className);
  const decls = parseClassBody(p, ctx, className);
  const out = [...decls];
  if (!p.match(";")) { // struct {...} instance; / typedef struct {...} Name;
    let first = true;
    for (;;) {
      const d = parseDeclarator(p, ctx, T.named(className));
      if (opts.typedef && first && !name) {
        // the declarator IS the type name: rename struct + its methods
        ctx.types.add(d.name);
        for (const decl of out) {
          if (decl.kind === "struct") decl.name = d.name;
          if (decl.kind === "fn" && decl.name.startsWith("_anon_"))
            decl.name = d.name + decl.name.slice("_anon".length);
        }
      } else {
        out.push({ kind: "const", name: d.name, type: d.type, value: d.init ?? { kind: "null" } });
      }
      first = false;
      if (!p.match(",")) break;
    }
    p.expect(";");
  } else if (!name) {
    t2(l, `${lang}/anonymous-type`, `anonymous ${kw} is native-only; named _anon`);
  }
  return out;
}

function parseDecl(p: Parser, ctx: Ctx): Decl[] {
  const l = ctx.losses, lang = ctx.lang;
  skipAttributes(p, ctx);
  const t = p.peek();
  if (t.kind === "comment") { p.next(); return [{ kind: "comment", text: t.value }]; }
  if (p.match(";")) return [];
  const v = t.value;

  if (v === "template") {
    p.next();
    t2(l, "cpp/template", "templates are native-only; type parameters dropped");
    if (p.is("<")) skipAnglesC(p);
    if (p.is("class") || p.is("struct") || p.is("union") || p.is("enum")) {
      // explicit instantiation: template class Foo<int>;
      const save = p.pos;
      p.next();
      if (p.peek().kind === "ident" && p.peek(1).value === "<") {
        while (!p.eof() && !p.match(";")) p.next();
        return [];
      }
      p.pos = save;
    }
    return parseDecl(p, ctx);
  }
  if (v === "namespace") {
    p.next();
    if (p.peek().kind === "ident" && p.peek(1).value === "=") { // alias
      while (!p.eof() && !p.match(";")) p.next();
      t1(l, "cpp/namespace", "namespace alias dropped");
      return [];
    }
    const nsName = p.peek().kind === "ident" ? p.next().value : "";
    p.expect("{");
    const out: Decl[] = [];
    while (!p.eof() && !p.is("}")) out.push(...parseDecl(p, ctx));
    p.expect("}");
    t1(l, "cpp/namespace", `namespace ${nsName || "(anonymous)"} unwrapped; qualification dropped`);
    return out;
  }
  if (v === "extern" && p.peek(1).kind === "str") { // extern "C" { ... } / decl
    p.next(); p.next();
    t1(l, `${lang}/extern-c`, "extern \"C\" linkage dropped");
    if (p.match("{")) {
      const out: Decl[] = [];
      while (!p.eof() && !p.is("}")) out.push(...parseDecl(p, ctx));
      p.expect("}");
      return out;
    }
    return parseDecl(p, ctx);
  }
  if (v === "using") {
    p.next();
    if (p.match("namespace")) {
      while (!p.eof() && !p.match(";")) p.next();
      t1(l, "cpp/using-namespace", "using namespace dropped");
      return [];
    }
    const name = p.ident();
    if (p.match("=")) {
      const ty = parseType(p, ctx).type;
      ctx.types.add(name);
      p.expect(";");
      return [{ kind: "alias", name, type: ty }];
    }
    while (!p.eof() && !p.match(";")) p.next();
    t1(l, "cpp/using", `using ${name} dropped`);
    return [];
  }
  if (v === "typedef") {
    p.next();
    if (["struct", "class", "union", "enum"].includes(p.peek().value)) {
      const decls = parseTypeDecl(p, ctx, { typedef: true });
      // parseTypeDecl consumed trailing declarators as consts; a typedef
      // name there is really the type name.
      return decls.map((d) => {
        if (d.kind === "const" && d.value.kind === "null") {
          ctx.types.add(d.name);
          const base = decls.find((x) => x.kind === "struct" || x.kind === "enum");
          if (base && (base.kind === "struct" || base.kind === "enum") && base.name !== "_anon" && base.name !== d.name) {
            t1(l, `${lang}/typedef`, `typedef ${base.name} as ${d.name}`);
            return { kind: "alias" as const, name: d.name, type: T.named(base.name) };
          }
          if (base && (base.kind === "struct" || base.kind === "enum")) base.name = d.name;
          return null;
        }
        return d;
      }).filter((d): d is Decl => d !== null);
    }
    const ty = parseType(p, ctx).type;
    const d = parseDeclarator(p, ctx, ty);
    ctx.types.add(d.name);
    p.expect(";");
    return [{ kind: "alias", name: d.name, type: d.type }];
  }
  if (["struct", "class", "union", "enum"].includes(v)) return parseTypeDecl(p, ctx);
  if (v === "static_assert" || v === "_Static_assert") {
    p.next(); if (p.is("(")) skipBalanced(p, "(", ")"); p.expect(";");
    t1(l, `${lang}/static-assert`, "static_assert dropped");
    return [];
  }
  if (v === "export" || v === "module" || v === "import") {
    t2(l, "cpp/modules", "C++ modules are native-only");
    while (!p.eof() && !p.match(";")) p.next();
    return [];
  }
  // out-of-line ctor/dtor definition: Point::Point(...) / Point::~Point(...)
  if (t.kind === "ident" && p.peek(1).value === "::" &&
      (p.peek(2).value === v || (p.peek(2).value === "~" && p.peek(3).value === v))) {
    const className = p.next().value;
    p.next();
    const isDtor = p.match("~");
    p.next(); // ctor name
    const params = parseParams(p, ctx);
    skipTrailingQuals(p, ctx);
    if (p.match(":")) skipCtorInit(p, ctx);
    const body = p.is("{") ? parseBlock(p, ctx) : (skipFnTail(p, ctx), []);
    t1(l, "cpp/class-method", `class ${className} methods lowered to ${className}_<method> functions; receiver/this not in IR`);
    const fn: Extract<Decl, { kind: "fn" }> = { kind: "fn",
      name: `${className}_${isDtor ? "drop" : "new"}`, params, ret: T.void, body, exported: true };
    lowerMethod(fn, className, ctx.classes.get(className) ?? [], new Set());
    return [fn];
  }
  // function definition/declaration or global variable(s)
  const isExtern = v === "extern";
  const pt = parseType(p, ctx);
  const out: Decl[] = [];
  for (;;) {
    const d = parseDeclarator(p, ctx, pt.type, { fnOk: true });
    if (d.params) {
      let ret = d.type;
      if (p.match(".")) ret = parseType(p, ctx).type; // trailing return
      skipTrailingQuals(p, ctx);
      if (p.match(":")) skipCtorInit(p, ctx);
      const body = p.is("{") ? parseBlock(p, ctx) : (skipFnTail(p, ctx), []);
      const name = d.name.replace(/::/g, "_").replace(/^operator/, "op_");
      const fn: Extract<Decl, { kind: "fn" }> = { kind: "fn", name,
        params: d.params, ret, body, exported: !pt.isStatic };
      if (d.name.includes("::")) {
        t1(l, "cpp/class-method", `out-of-line definition ${d.name} lowered to ${name}`);
        const className = d.name.split("::")[0]!;
        lowerMethod(fn, className, ctx.classes.get(className) ?? [], new Set());
      }
      out.push(fn);
      return out;
    }
    if (isExtern && !d.init)
      t1(l, `${lang}/extern`, `extern declaration ${d.name} lowered to definition`);
    out.push({ kind: "const", name: d.name, type: arrayLocalType(d.type, d.init, ctx),
      value: d.init ?? { kind: "null" }, exported: !pt.isStatic });
    if (!p.match(",")) break;
  }
  p.expect(";");
  return out;
}

function liftC(source: string, cpp: boolean) {
  const losses = new Losses();
  const ctx: Ctx = { losses, cpp, lang: cpp ? "cpp" : "c", types: new Set(), classes: new Map() };
  const pre = preprocess(source, ctx);
  const p = new Parser(lex(pre.code), ctx.lang);
  p.keywords = {
    true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    nullptr: { kind: "null" }, NULL: { kind: "null" },
  };
  p.primaryHook = (pp) => primaryHook(pp, ctx);
  (p as { parseExpr: () => Expr }).parseExpr = () => parseCExpr(p, ctx);
  const decls: Decl[] = [...pre.imports, ...pre.defines];
  const mainBody: Stmt[] = [];
  while (!p.eof()) {
    const before = p.pos;
    try {
      if (["if", "while", "for", "do", "switch", "return"].includes(p.peek().value))
        mainBody.push(...parseStmt(p, ctx));
      else decls.push(...parseDecl(p, ctx));
    } catch (e) {
      t2(losses, `${ctx.lang}/parse-decl`, `could not lift declaration: ${(e as Error).message}`);
      // resync at next top-level ';' or balanced '}'
      let depth = 0;
      while (!p.eof()) {
        const tok = p.next();
        if (tok.value === "{") depth++;
        else if (tok.value === "}") { if (depth === 0) break; depth--; if (depth === 0) break; }
        else if (tok.value === ";" && depth === 0) break;
      }
    }
    if (p.pos === before) p.next(); // guarantee progress
  }
  if (mainBody.length) decls.push({ kind: "fn", name: "_main", params: [], body: mainBody });
  // drop prototypes shadowed by a definition, and duplicate prototypes
  const defined = new Set(decls.filter((d) => d.kind === "fn" && d.body.length).map((d) => (d as { name: string }).name));
  const seenProto = new Set<string>();
  const module: Module = { decls: decls.filter((d) => {
    if (d.kind !== "fn" || d.body.length) return true;
    if (defined.has(d.name) || seenProto.has(d.name)) {
      t1(losses, `${ctx.lang}/prototype`, `prototype ${d.name} dropped (definition present)`);
      return false;
    }
    seenProto.add(d.name);
    return true;
  }) };
  if (!cpp) {
    // Fold explicit length arguments at call sites to known functions
    // (`total(nums, nums_len)` / `total((long long[]){1,2}, 2)`): the
    // length is part of the array argument in IR, emit re-inserts it.
    const sigs = new Map<string, Param[]>();
    for (const d of module.decls) if (d.kind === "fn") sigs.set(d.name, d.params);
    const walk = (n: unknown): void => {
      if (Array.isArray(n)) return n.forEach(walk);
      if (!n || typeof n !== "object") return;
      const o = n as Record<string, unknown>;
      if (o.kind === "call") {
        const callee = o.callee as Expr;
        const args = o.args as Expr[];
        const params = callee.kind === "name" ? sigs.get(callee.name) : undefined;
        if (params) {
          let ai = 0;
          for (let pi = 0; pi < params.length && ai < args.length; pi++, ai++) {
            const pt = params[pi]!.type;
            if (pt?.kind !== "array") continue;
            const arg = args[ai]!, next = args[ai + 1];
            const isLenArg = next && (
              (arg.kind === "name" && next.kind === "name" &&
                next.name === `${arg.name}_len`) ||
              (arg.kind === "array" && next.kind === "int" &&
                next.value === arg.items.length));
            if (isLenArg) {
              args.splice(ai + 1, 1);
              t1(losses, "c/array-param",
                `explicit length argument folded into array argument ${pi + 1} of ${callee.kind === "name" ? callee.name : "fn"}()`);
              const inner = args[ai + 1];
              if (pt.of.kind === "array" && inner && arg.kind === "name" &&
                  inner.kind === "name" && inner.name === `${arg.name}_lens`)
                args.splice(ai + 1, 1);
            }
          }
        }
      }
      Object.values(o).forEach(walk);
    };
    walk(module.decls);
  }
  return { module, losses };
}

// ---------- emit ----------
// Emit carries a type environment (fn signatures, variable types, array
// lengths) so printf format specifiers and C array lengths come from the
// IR types, not from expression shape: print(stringFn()) is %s, and a C
// array parameter gets a hidden `<name>_len` parameter that call sites
// fill from the argument's known length. Lengths that cannot be known
// (array returned from a call, struct field, ...) are T2, never guessed.
type FnSig = { params: Param[]; ret?: Type };
type ECtx = {
  losses: Losses; cpp: boolean; lang: "c" | "cpp";
  enums: Set<string>; structs: Set<string>;
  fields: Map<string, Map<string, Type | undefined>>;
  aliases: Map<string, Type>;
  fns: Map<string, FnSig>;
  /** variable name -> declared/inferred type (globals + current fn scope) */
  vars: Map<string, Type | undefined>;
  /** array variable name -> C expression for its length; `var` set when
   *  that expression is an assignable companion variable, `fixed` when
   *  the array itself is a C array declaration (not rebindable) */
  lens: Map<string, { expr: string; var?: string; fixed?: boolean }>;
  /** array-of-arrays variable name -> C expression for an array of the
   *  inner lengths (companion `<name>_lens` / hidden parameter) */
  elemLens: Map<string, string>;
  /** names declared in the current function, with block depth: a second
   *  `let` at the same depth is a rebinding (Python-style assignment
   *  lifts to let), a deeper one is a C shadow declaration */
  declared: Map<string, number>;
  depth: number;
  bufSeq: number;
  /** IR classes lowered for C: method names per class, ctor presence */
  classes: Map<string, { methods: Set<string>; staticMethods: Set<string>; hasCtor: boolean }>;
  /** lowered fn name -> class name (constructor / method) */
  ctorFor: Map<string, string>;
  methodFor: Map<string, string>;
  /** true while emitting a lowered method body: `this` is a pointer */
  thisPtr: boolean;
  /** C map locals (parallel entry array + length var) by variable name */
  mapVars: Map<string, { key: Type; value: Type; lenVar: string; cap: number }>;
  /** generated map helper typedefs/functions, keyed by type combo */
  mapHelpers: Map<string, string>;
};

const RESERVED = new Set([
  "class", "new", "delete", "template", "namespace", "operator", "private", "public",
  "protected", "virtual", "friend", "this", "register", "restrict", "inline", "sizeof",
  "typedef", "union", "enum", "struct", "const", "static", "extern", "volatile", "goto",
]);
function cName(name: string, ec: ECtx): string {
  if (name === "this" && ec.cpp) return "this";
  let n = name.replace(/[^A-Za-z0-9_:]/g, "_");
  if (!ec.cpp) n = n.replace(/::/g, "_");
  if (RESERVED.has(n)) { t1(ec.losses, `${ec.lang}/reserved-name`, `name ${name} renamed ${n}_ (reserved)`); n += "_"; }
  return n;
}

/** Resolve alias chains (typedef) to the underlying type. */
function resolveType(t: Type | undefined, ec: ECtx): Type | undefined {
  let cur = t;
  for (let i = 0; i < 8 && cur?.kind === "named" && ec.aliases.has(cur.name); i++)
    cur = ec.aliases.get(cur.name);
  return cur;
}

/** Best-effort IR type of an expression in the current emit scope. */
function typeOf(e: Expr | undefined, ec: ECtx): Type | undefined {
  if (!e) return undefined;
  switch (e.kind) {
    case "int": return T.int;
    case "float": return T.float;
    case "bool": return T.bool;
    case "string": case "interp": return T.string;
    case "null": return undefined;
    case "name": return resolveType(ec.vars.get(e.name), ec);
    case "array": return T.array(typeOf(e.items[0], ec) ?? T.int);
    case "map": return T.map(typeOf(e.entries[0]?.key, ec) ?? T.string,
      typeOf(e.entries[0]?.value, ec) ?? T.int);
    case "index": {
      const obj = typeOf(e.object, ec);
      if (obj?.kind === "array") return resolveType(obj.of, ec);
      if (obj?.kind === "map") return resolveType(obj.value, ec);
      if (obj?.kind === "string") return T.int; // C: s[i] is a char code
      return undefined;
    }
    case "member": {
      if (e.name === "length" || e.name === "size") return T.int;
      const obj = typeOf(e.object, ec);
      if (obj?.kind === "named") return resolveType(ec.fields.get(obj.name)?.get(e.name), ec);
      return undefined;
    }
    case "unary":
      if (e.op === "!") return T.bool;
      if (e.op === "&" || e.op === "*") return undefined;
      return typeOf(e.expr, ec);
    case "binary": {
      if (["==", "!=", "<", "<=", ">", ">=", "&&", "||", "in"].includes(e.op)) return T.bool;
      if (ASSIGN_OPS.has(e.op) || e.op === "<<=" || e.op === ">>=") return typeOf(e.left, ec);
      if (e.op === "?:") {
        const r = e.right as Extract<Expr, { kind: "binary" }>;
        return typeOf(r.left, ec) ?? typeOf(r.right, ec);
      }
      const lt = typeOf(e.left, ec), rt = typeOf(e.right, ec);
      if (e.op === "+" && (lt?.kind === "string" || rt?.kind === "string")) return T.string;
      if (lt?.kind === "float" || rt?.kind === "float" || e.op === "**") return T.float;
      return T.int;
    }
    case "call": {
      if (e.callee.kind === "name") {
        switch (e.callee.name) {
          case "str": return T.string;
          case "len": case "int": case "sizeof": return T.int;
          case "float": return T.float;
          case "bool": return T.bool;
          case "print": return T.void;
          case "input": return T.string;
        }
        const sig = ec.fns.get(e.callee.name);
        if (sig) return resolveType(sig.ret, ec);
        if (ec.structs.has(e.callee.name)) return T.named(e.callee.name);
        const vt = resolveType(ec.vars.get(e.callee.name), ec);
        if (vt?.kind === "fn") return resolveType(vt.ret, ec);
        return undefined;
      }
      if (e.callee.kind === "member" &&
          ["size", "length", "indexOf", "index_of"].includes(e.callee.name)) return T.int;
      if (e.callee.kind === "member" &&
          ["toString", "to_string", "join"].includes(e.callee.name)) return T.string;
      return undefined;
    }
    case "lambda": return { kind: "fn", params: e.params.map((pp) => pp.type ?? T.any), ret: e.ret ?? T.any };
    case "new": return e.callee.kind === "name" ? T.named(e.callee.name) : undefined;
    case "await": return typeOf(e.expr, ec);
    case "native": return undefined;
  }
}

const isStringType = (t: Type | undefined) => t?.kind === "string";

/** printf specifier for a value, from its IR type. Values with no C
 *  printf form (array/map/struct/pointer) are T2: printing their address
 *  as a number would be silently wrong. Unknown type falls back to %lld,
 *  matching the `long long` default declaration for untyped values. */
function fmtSpec(e: Expr, ec: ECtx): { spec: string; cast: string; wrap?: (s: string) => string } {
  const t = typeOf(e, ec);
  switch (t?.kind) {
    case "string": return { spec: "%s", cast: "" };
    case "float": return { spec: "%g", cast: "" };
    case "bool": // canonical bool print is true/false, never 1/0
      return { spec: "%s", cast: "", wrap: (x) => `(${x} ? "true" : "false")` };
    case "array": case "map": case "option": case "any": case "fn": case "void":
      t2(ec.losses, "c/print-unsupported",
        `print of ${t.kind} value has no C printf form`);
      return { spec: "%lld", cast: "(long long)" };
    case "named":
      if (ec.structs.has(t.name)) {
        t2(ec.losses, "c/print-unsupported",
          `print of struct ${t.name} has no C printf form`);
        return { spec: "%lld", cast: "(long long)" };
      }
      return { spec: "%lld", cast: "(long long)" }; // enum / typedef'd int
    default: return { spec: "%lld", cast: "(long long)" };
  }
}

/** C expression for an array value's length, or null (T2 recorded) when
 *  the length is not tracked: guessing (sizeof on a decayed pointer)
 *  silently iterates the wrong number of elements. */
function arrayLength(e: Expr, ec: ECtx, what: string): string | null {
  if (e.kind === "array") return String(e.items.length);
  if (e.kind === "null") return "0";
  if (e.kind === "name") {
    const known = ec.lens.get(e.name);
    if (known) return known.expr;
  }
  t2(ec.losses, "c/array-length",
    `length of array ${what} is not tracked (only literals, locals, globals and parameters carry one); refusing to guess`);
  return null;
}

/** C expression for an array-of-arrays value's inner lengths, or null
 *  when not tracked (caller records T2 where a length is required). */
function elemLengths(e: Expr, ec: ECtx): string | null {
  if (e.kind === "name") return ec.elemLens.get(e.name) ?? null;
  if (e.kind !== "array") return null;
  const parts: string[] = [];
  for (const item of e.items) {
    if (item.kind === "array") parts.push(String(item.items.length));
    else if (item.kind === "null") parts.push("0");
    else if (item.kind === "name" && ec.lens.has(item.name))
      parts.push(ec.lens.get(item.name)!.expr);
    else return null;
  }
  return `(long long[]){${parts.join(", ") || "0"}}`;
}

const isNestedArray = (t: Type | undefined, ec: ECtx) =>
  resolveType(t, ec)?.kind === "array" &&
  resolveType((resolveType(t, ec) as { of: Type }).of, ec)?.kind === "array";

/** Fresh `<base>_len` name not colliding with anything in scope. */
function lenName(base: string, ec: ECtx): string {
  let name = `${base}_len`;
  for (let i = 2; ec.vars.has(name) || ec.fns.has(name) ||
       [...ec.lens.values()].some((l) => l.var === name); i++)
    name = `${base}_len_${i}`;
  return name;
}

/** snprintf into a fresh heap buffer per evaluation: a static buffer
 *  would be clobbered when the same site is evaluated twice in one
 *  expression (f"{greet(a)} {greet(b)}"). Never freed (reported T1 by
 *  callers); capped at 512 bytes. */
function snprintfBuf(fmt: string, args: string[], ec: ECtx): string {
  const buf = `_buf${ec.bufSeq++}`;
  return `({ char *${buf} = malloc(512); snprintf(${buf}, 512, "${fmt}"${args.length ? ", " + args.join(", ") : ""}); ${buf}; })`;
}

/** String concatenation / interpolation body: fmt + typed args. */
function stringBuild(parts: (string | Expr)[], ec: ECtx): string {
  let fmt = "";
  const fmtArgs: string[] = [];
  for (const part of parts) {
    if (typeof part === "string") fmt += escFmt(part);
    else {
      const { spec, cast, wrap } = fmtSpec(part, ec);
      fmt += spec;
      const arg = `${cast}(${exprC(part, ec)})`;
      fmtArgs.push(wrap ? wrap(arg) : arg);
    }
  }
  return snprintfBuf(fmt, fmtArgs, ec);
}
const escFmt = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
  .replace(/\n/g, "\\n").replace(/\t/g, "\\t").replace(/%/g, "%%");

/** IR print(...) as a C/C++ expression. */
function printExpr(args: Expr[], ec: ECtx): string {
  if (ec.cpp) {
    const chain: string[] = [];
    args.forEach((a, i) => {
      if (i) chain.push('" "');
      if (a.kind === "interp") for (const part of a.parts) {
        if (typeof part === "string" && part === "") continue;
        chain.push(typeof part === "string" ? JSON.stringify(part)
          : typeOf(part, ec)?.kind === "bool" ? `(${exprC(part, ec)} ? "true" : "false")` : exprC(part, ec));
      }
      else chain.push(typeOf(a, ec)?.kind === "bool" ? `(${exprC(a, ec)} ? "true" : "false")` : exprC(a, ec));
    });
    chain.push("'\\n'");
    return `std::cout << ${chain.join(" << ")}`;
  }
  if (!args.length) return `puts("")`;
  if (args.length === 1 && args[0]!.kind === "string")
    return `puts(${JSON.stringify(args[0].value)})`;
  let fmt = "";
  const fmtArgs: string[] = [];
  args.forEach((a, i) => {
    if (i) fmt += " ";
    if (a.kind === "interp") {
      for (const part of a.parts) {
        if (typeof part === "string") fmt += escFmt(part);
        else { const { spec, cast, wrap } = fmtSpec(part, ec); fmt += spec;
          const arg = `${cast}(${exprC(part, ec)})`; fmtArgs.push(wrap ? wrap(arg) : arg); }
      }
    } else {
      const { spec, cast, wrap } = fmtSpec(a, ec);
      fmt += spec;
      const arg = `${cast}(${exprC(a, ec)})`;
      fmtArgs.push(wrap ? wrap(arg) : arg);
    }
  });
  t1(ec.losses, "c/printf-format", "print lowered to printf; format specifiers inferred from argument shape");
  return `printf("${fmt}\\n"${fmtArgs.length ? ", " + fmtArgs.join(", ") : ""})`;
}

/** C map lowering: entry-array + linear-search helpers, generated once
 *  per key/value type combo. Missing key yields the value default
 *  (reported T1; Python would raise KeyError). */
function mapHelper(key: Type, value: Type, ec: ECtx): { entry: string; get: string; ref: string } {
  const tag = (t: Type) => t.kind === "string" ? "str" : t.kind === "float" ? "dbl"
    : t.kind === "bool" ? "bool" : "ll";
  const id = `${tag(key)}_${tag(value)}`;
  const entry = `SlopMapEntry_${id}`;
  if (!ec.mapHelpers.has(id)) {
    const kT = cType(key, false, ec.losses), vT = cType(value, false, ec.losses);
    const eq = key.kind === "string" ? "strcmp(entries[i].key, key) == 0" : "entries[i].key == key";
    const dflt = value.kind === "string" ? '""' : value.kind === "float" ? "0.0"
      : value.kind === "bool" ? "false" : "0";
    t1(ec.losses, "c/map", "map lowered to entry array + linear search; missing key yields default, insertion capacity is fixed");
    ec.mapHelpers.set(id,
      `typedef struct { ${kT} key; ${vT} value; } ${entry};\n` +
      `static ${vT} slop_map_get_${id}(const ${entry} *entries, long long len, ${kT} key) {\n` +
      `  for (long long i = 0; i < len; i++) if (${eq}) return entries[i].value;\n` +
      `  return ${dflt};\n}\n` +
      `static ${vT} *slop_map_ref_${id}(${entry} *entries, long long *len, long long cap, ${kT} key) {\n` +
      `  for (long long i = 0; i < *len; i++) if (${eq}) return &entries[i].value;\n` +
      `  if (*len < cap) { entries[*len].key = key; entries[*len].value = ${dflt}; return &entries[(*len)++].value; }\n` +
      `  return &entries[0].value;\n}`);
  }
  return { entry, get: `slop_map_get_${id}`, ref: `slop_map_ref_${id}` };
}

function exprC(e: Expr, ec: ECtx): string {
  const l = ec.losses, lang = ec.lang;
  const self = (x: Expr) => exprC(x, ec);
  switch (e.kind) {
    case "int": return String(e.value);
    case "float": return Number.isInteger(e.value) ? `${e.value}.0` : String(e.value);
    case "bool": return e.value ? "true" : "false";
    case "string": return JSON.stringify(e.value);
    case "null": return ec.cpp ? "nullptr" : "NULL";
    case "name": return cName(e.name, ec);
    case "interp": {
      if (ec.cpp) {
        const chain = e.parts.map((part) =>
          typeof part === "string" ? JSON.stringify(part) : self(part)).join(" << ");
        return `([&] { std::ostringstream _s; _s << ${chain}; return _s.str(); }())`;
      }
      t1(l, "c/interp", "string interpolation lowered to snprintf into a heap buffer (512-byte cap, never freed)");
      return stringBuild(e.parts, ec);
    }
    case "array": {
      const elem = typeOf(e.items[0], ec) ?? T.int;
      const items = e.items.map(self).join(", ");
      return ec.cpp ? `std::vector<${cType(elem, true, l)}>{${items}}`
        : `(${cType(elem, false, l)}[]){${items}}`;
    }
    case "map": {
      if (!ec.cpp) { t1(l, "c/map", "map literal has no C stdlib form; lowered to NULL"); return "NULL"; }
      const k = inferType(e.entries[0]?.key) ?? T.string;
      const v = inferType(e.entries[0]?.value) ?? T.int;
      return `std::map<${cType(k, true, l)}, ${cType(v, true, l)}>{${e.entries
        .map(({ key, value }) => `{${self(key)}, ${self(value)}}`).join(", ")}}`;
    }
    case "ternary": return `(${self(e.cond)} ? ${self(e.then)} : ${self(e.else)})`;
    case "binary": {
      if (e.op === "?:") {
        const r = e.right as Extract<Expr, { kind: "binary" }>;
        return `(${self(e.left)} ? ${self(r.left)} : ${self(r.right)})`;
      }
      const lt = typeOf(e.left, ec), rt = typeOf(e.right, ec);
      const stringy = isStringType(lt) || isStringType(rt);
      if (!ec.cpp && e.op === "+=" && isStringType(lt)) {
        t1(l, "c/string-concat", "string concatenation lowered to snprintf into a heap buffer (512-byte cap, never freed)");
        return `${self(e.left)} = ${stringBuild([e.left, e.right], ec)}`;
      }
      if (ASSIGN_OPS.has(e.op) || e.op === "<<=" || e.op === ">>=")
        return `${self(e.left)} ${e.op} ${self(e.right)}`;
      if (e.op === "**") { t1(l, `${lang}/pow`, "** emitted as pow()"); return `pow((double)(${self(e.left)}), (double)(${self(e.right)}))`; }
      if (e.op === "%" && (lt?.kind === "float" || rt?.kind === "float")) {
        t1(l, `${lang}/float-mod`, "float % emitted as fmod (sign of dividend)");
        return `fmod(${self(e.left)}, ${self(e.right)})`;
      }
      if (e.op === "//" && lt?.kind === "int" && rt?.kind === "int") {
        // floor division: truncating quotient adjusted when the
        // remainder's sign differs; C++ also throws on /0 (see below)
        t1(l, `${lang}/floor-div`, "// floor division emitted as adjusted truncating division; operands evaluated more than once");
        const a = self(e.left), b = self(e.right);
        const floored = `((${a} / ${b}) - (((${a} % ${b}) != 0 && ((${a} < 0) != (${b} < 0))) ? 1 : 0))`;
        return ec.cpp
          ? `((${b}) == 0 ? throw std::runtime_error("division by zero") : ${floored})`
          : floored;
      }
      if (e.op === "//") { t1(l, `${lang}/floor-div`, "// floor division emitted as truncating /"); return `(${self(e.left)} / ${self(e.right)})`; }
      if (e.op === "??") { t1(l, `${lang}/null-coalesce`, "?? emitted as ternary; left evaluated twice");
        return `(${self(e.left)} ? ${self(e.left)} : ${self(e.right)})`; }
      if (e.op === "in") { t2(l, `${lang}/in`, "membership `in` has no C/C++ equivalent"); return "false"; }
      if (e.op === "mod") {
        const a = self(e.left), b = self(e.right);
        return ec.cpp
          ? `((${b}) == 0 ? throw std::runtime_error("division by zero") : ((((${a} % ${b}) + ${b}) % ${b})))`
          : `((((${a} % ${b}) + ${b}) % ${b}))`;
      }
      if (e.op === ">>>") {
        const a = self(e.left), b = self(e.right);
        return `((unsigned int)(${a}) >> ((${b}) % 32))`;
      }
      if (e.op === ":=") return `(${self(e.left)} = ${self(e.right)})`;
      if (e.op === "post++" || e.op === "post--") return `${self(e.left)}${e.op.slice(4)}`;
      if (e.op === "pre++" || e.op === "pre--") return `${e.op.slice(3)}${self(e.left)}`;
      if (e.op === ".." || e.op === "..=") { t2(l, `${lang}/range`, "range expression has no C/C++ equivalent"); return self(e.left); }
      if (!ec.cpp && stringy && ["==", "!=", "<", "<=", ">", ">="].includes(e.op))
        return `(strcmp(${self(e.left)}, ${self(e.right)}) ${e.op} 0)`;
      if (!ec.cpp && e.op === "+" && stringy) {
        t1(l, "c/string-concat", "string concatenation lowered to snprintf into a heap buffer (512-byte cap, never freed)");
        // flatten a + b + c into one snprintf so nested sites cannot
        // overwrite a buffer an outer operand still reads
        const flat = (x: Expr): Expr[] =>
          x.kind === "binary" && x.op === "+" && isStringType(typeOf(x, ec))
            ? [...flat(x.left), ...flat(x.right)] : [x];
        return stringBuild(flat(e), ec);
      }
      if (ec.cpp && e.op === "+" && stringy) {
        // "ab" + "cd" is pointer arithmetic in C++; a string literal
        // operand must become std::string first
        const wrap = (x: Expr) => x.kind === "string"
          ? `std::string(${JSON.stringify(x.value)})` : self(x);
        return `(${wrap(e.left)} + ${wrap(e.right)})`;
      }
      if (ec.cpp && (e.op === "/" || e.op === "%") &&
          lt?.kind === "int" && rt?.kind === "int") {
        // integer /0 is UB (SIGFPE), not an exception: check explicitly
        // so try/catch (Python ZeroDivisionError) can actually catch it
        t1(l, "cpp/checked-div", "integer division/modulo by zero throws std::runtime_error instead of UB");
        return `((${self(e.right)}) == 0 ? throw std::runtime_error("division by zero") : (${self(e.left)} ${e.op} ${self(e.right)}))`;
      }
      if (!ec.cpp && e.op === "*" && stringy) {
        t2(l, "c/string-repeat", "string repetition has no C stdlib form");
        return self(e.left);
      }
      return `(${self(e.left)} ${e.op} ${self(e.right)})`;
    }
    case "unary": return `${e.op === "not" ? "!" : e.op}(${self(e.expr)})`;
    case "call": {
      const flat = e.callee.kind === "name" ? e.callee.name
        : e.callee.kind === "member" ? (() => {
            const parts: string[] = []; let x: Expr = e.callee;
            while (x.kind === "member") { parts.unshift(x.name); x = x.object; }
            return x.kind === "name" ? [x.name, ...parts].join(".") : null;
          })() : null;
      let cachedArgs: string[] | null = null;
      const args = () => cachedArgs ??= e.args.map(self);
      if (flat === "print") return printExpr(e.args, ec);
      if (flat === "len" && e.args[0]) {
        if (ec.cpp) return `std::size(${args()[0]})`;
        const at = typeOf(e.args[0], ec);
        if (at?.kind === "array")
          return `(${arrayLength(e.args[0], ec, "passed to len()") ?? "0"})`;
        t1(l, "c/len", "len lowered to strlen");
        return `(long long)strlen(${args()[0]})`;
      }
      if (flat === "str" && e.args[0]) {
        const at = typeOf(e.args[0], ec);
        if (isStringType(at)) return args()[0]!;
        if (ec.cpp) return `std::to_string(${args()[0]})`;
        if (at?.kind === "bool")
          return `(${args()[0]} ? "true" : "false")`;
        t1(l, "c/str", "str() lowered to snprintf into a heap buffer (512-byte cap, never freed)");
        return stringBuild([e.args[0]], ec);
      }
      if (flat === "int" && e.args[0])
        return isStringType(typeOf(e.args[0], ec)) && !ec.cpp
          ? `atoll(${args()[0]})` : `(long long)(${args()[0]})`;
      if (flat === "float" && e.args[0])
        return isStringType(typeOf(e.args[0], ec)) && !ec.cpp
          ? `atof(${args()[0]})` : `(double)(${args()[0]})`;
      if (flat === "bool" && e.args[0]) return `(bool)(${args()[0]})`;
      if (flat === "range") { t1(l, `${lang}/range`, "range() kept verbatim outside for-loop"); return `range(${args().join(", ")})`; }
      if (flat === "__at" && e.args[0] && e.args[1]) {
        if (ec.cpp) return `${args()[0]}[${args()[0]}.size() + (${args()[1]})]`;
        const len = arrayLength(e.args[0], ec, "indexed from the end");
        return len ? `${args()[0]}[(${len}) + (${args()[1]})]` : "0";
      }
      if (flat === "__truncDiv" && e.args[0] && e.args[1])
        return ec.cpp
          ? `((${args()[1]}) == 0 ? throw std::runtime_error("division by zero") : ((${args()[0]}) / (${args()[1]})))`
          : `((${args()[0]}) / (${args()[1]}))`;
      if (flat && ["__get", "__has", "__repeat", "__append", "__arrayOf", "__chars"].includes(flat)) {
        t2(l, `${lang}/${flat.slice(2)}`, `${flat} has no C/C++ equivalent in this subset`);
        return ec.cpp ? "std::string{}" : "0";
      }
      if (flat === "panic" || flat === "throw")
        return ec.cpp ? `throw std::runtime_error(${args()[0] ?? '""'})`
          : `(fprintf(stderr, "%s\\n", ${args()[0] ?? '""'}), exit(1))`;
      if (flat === "sizeof" && e.args[0])
        return e.args[0].kind === "string" ? `sizeof(${e.args[0].value})` : `sizeof(${args()[0]})`;
      if (flat === "delete" && e.args[0]) return ec.cpp ? `delete ${args()[0]}` : `free(${args()[0]})`;
      if (flat === "input") { t2(l, `${lang}/input`, "input() has no C/C++ equivalent here"); return ec.cpp ? `std::string{}` : `""`; }
      if (e.callee.kind === "member" && !ec.cpp) {
        // lowered class method: c.bump(5) -> Counter_bump(&c, 5)
        const objType = typeOf(e.callee.object, ec);
        const cls = objType?.kind === "named" ? ec.classes.get(objType.name) : undefined;
        if (cls && objType?.kind === "named" &&
            (cls.methods.has(e.callee.name) || cls.staticMethods.has(e.callee.name))) {
          const fnName = `${objType.name}_${e.callee.name}`;
          if (cls.staticMethods.has(e.callee.name))
            return `${fnName}(${args().join(", ")})`;
          const selfArg = e.callee.object.kind === "name" && e.callee.object.name === "this"
            ? "this_" : `&(${self(e.callee.object)})`;
          return `${fnName}(${[selfArg, ...args()].join(", ")})`;
        }
      }
      if (e.callee.kind === "member") {
        const obj = self(e.callee.object), m = e.callee.name;
        if (m === "sortNumeric") {
          if (!ec.cpp) { t2(l, "c/sort", "numeric sort has no C stdlib form in this subset"); return "0"; }
          return `(std::sort(${obj}.begin(), ${obj}.end()), nullptr)`;
        }
        if (m === "appendVoid")
          return ec.cpp ? `(${obj}.push_back(${args().join(", ")}), nullptr)`
            : (t2(l, "c/push", "dynamic array push has no C stdlib form"), "0");
        if (m === "replaceAll") {
          t2(l, `${lang}/replace-all`, "replace-all has no C/C++ stdlib form in this subset");
          return obj;
        }
        if (m === "push" || m === "append")
          return ec.cpp ? `${obj}.push_back(${args().join(", ")})`
            : (t2(l, "c/push", "dynamic array push has no C stdlib form"), "0");
        if (m === "pop") return ec.cpp ? `${obj}.pop_back()` : (t2(l, "c/pop", "pop has no C stdlib form"), "0");
        if (m === "size" || m === "length") {
          if (ec.cpp) return `${obj}.size()`;
          if (typeOf(e.callee.object, ec)?.kind === "array")
            return `(${arrayLength(e.callee.object, ec, "whose size is taken") ?? "0"})`;
          t1(l, "c/len", "size/length lowered to strlen");
          return `(long long)strlen(${obj})`;
        }
        if (m === "toString" || m === "to_string")
          return ec.cpp ? `std::to_string(${obj})` : self({ kind: "call", callee: { kind: "name", name: "str" }, args: [e.callee.object] });
      }
      if (e.callee.kind === "name" && !ec.cpp &&
          ec.classes.get(e.callee.name)?.hasCtor)
        return `${e.callee.name}_new(${args().join(", ")})`;
      if (e.callee.kind === "name" && ec.structs.has(e.callee.name)) {
        if (e.args.length === 1 && e.args[0]!.kind === "map") {
          const designated = e.args[0].entries.map(({ key, value }) =>
            `.${key.kind === "string" ? key.value : "field"} = ${self(value)}`).join(", ");
          return ec.cpp ? `${cName(e.callee.name, ec)}{${designated}}`
            : `(${cName(e.callee.name, ec)}){${designated}}`;
        }
        return ec.cpp ? `${cName(e.callee.name, ec)}{${args().join(", ")}}`
          : `(${cName(e.callee.name, ec)}){${args().join(", ")}}`;
      }
      // C: fill the hidden `<name>_len` parameter after each array argument
      if (!ec.cpp && e.callee.kind === "name" && ec.fns.has(e.callee.name)) {
        const sig = ec.fns.get(e.callee.name)!;
        const out: string[] = [];
        e.args.forEach((arg, i) => {
          out.push(self(arg));
          if (resolveType(sig.params[i]?.type, ec)?.kind === "array") {
            out.push(arrayLength(arg, ec,
              `passed as argument ${i + 1} to ${e.callee.kind === "name" ? e.callee.name : "fn"}()`) ?? "0");
            if (isNestedArray(sig.params[i]?.type, ec)) {
              const inner = elemLengths(arg, ec);
              if (inner === null)
                t2(l, "c/array-length",
                  `inner lengths of nested array passed as argument ${i + 1} are not tracked; refusing to guess`);
              out.push(inner ?? "NULL");
            }
          }
        });
        return `${self(e.callee)}(${out.join(", ")})`;
      }
      return `${self(e.callee)}(${args().join(", ")})`;
    }
    case "member": {
      if (e.name === "length") {
        if (ec.cpp) return `${self(e.object)}.size()`;
        if (typeOf(e.object, ec)?.kind === "array")
          return `(${arrayLength(e.object, ec, "whose length is taken") ?? "0"})`;
        t1(l, "c/len", "length lowered to strlen");
        return `(long long)strlen(${self(e.object)})`;
      }
      if (e.object.kind === "name" && ec.enums.has(e.object.name))
        return ec.cpp ? `${e.object.name}::${e.name}` : e.name;
      if (ec.cpp && e.object.kind === "name" && e.object.name === "this")
        return `this->${cName(e.name, ec)}`;
      if (!ec.cpp && e.object.kind === "name" && e.object.name === "this")
        return ec.thisPtr ? `this_->${cName(e.name, ec)}` : `this_.${cName(e.name, ec)}`;
      if (e.object.kind === "name" && (e.object.name === "std" || /^[A-Z]/.test(e.object.name)))
        return ec.cpp ? `${e.object.name}::${e.name}` : `${e.object.name}.${e.name}`;
      return `${self(e.object)}.${cName(e.name, ec)}`;
    }
    case "index": {
      if (!ec.cpp && e.object.kind === "name" && ec.mapVars.has(e.object.name)) {
        const mv = ec.mapVars.get(e.object.name)!;
        const helper = mapHelper(mv.key, mv.value, ec);
        return `${helper.get}(${cName(e.object.name, ec)}, ${mv.lenVar}, ${self(e.index)})`;
      }
      return `${self(e.object)}[${self(e.index)}]`;
    }
    case "lambda": {
      if (!ec.cpp) { t2(l, "c/lambda", "lambda has no C equivalent"); return "NULL"; }
      const params = e.params.map((pp) => declarator(pp.name, pp.type, true, l)).join(", ");
      const saved = new Map(ec.vars), savedDecl = new Map(ec.declared);
      for (const pp of e.params) {
        ec.vars.set(pp.name, pp.type);
        ec.declared.set(pp.name, ec.depth);
      }
      const body = Array.isArray(e.body)
        ? `{\n${indent(stmtsC(e.body, ec))}\n}` : `{ return ${self(e.body)}; }`;
      ec.vars = saved; ec.declared = savedDecl;
      return `[&](${params})${e.ret ? ` -> ${cType(e.ret, true, l)}` : ""} ${body}`;
    }
    case "new": {
      const name = e.callee.kind === "name" ? e.callee.name : self(e.callee);
      if (ec.cpp) return `new ${name}(${e.args.map(self).join(", ")})`;
      if (ec.classes.get(name)?.hasCtor)
        return `${name}_new(${e.args.map(self).join(", ")})`;
      if (ec.structs.has(name))
        return `(${name}){${e.args.map(self).join(", ")}}`;
      t2(l, "c/new", `new ${name}(...) has no C equivalent; emitted as plain call`);
      return `${name}(${e.args.map(self).join(", ")})`;
    }
    case "await": t2(l, `${lang}/await`, "await has no C/C++ equivalent in this preset"); return self(e.expr);
    case "native":
      t2(l, `native/${e.lang}`, `native block cannot emit as ${ec.cpp ? "C++" : "C"}`);
      return `/* slop T2 native ${e.lang}: ${e.source.replace(/\*\//g, "* /")} */ ${ec.cpp ? "nullptr" : "NULL"}`;
  }
}

function renderInit(init: Expr, type: Type | undefined, ec: ECtx): string {
  if (init.kind === "new" && ec.cpp)
    return `${exprC(init.callee, ec)}(${init.args.map((a) => exprC(a, ec)).join(", ")})`;
  if (init.kind === "array" && type && (type.kind === "array" || type.kind === "named"))
    return `{${init.items.map((i) => exprC(i, ec)).join(", ")}}`;
  if (init.kind === "map" && type?.kind === "map" && ec.cpp)
    return `{${init.entries.map(({ key, value }) => `{${exprC(key, ec)}, ${exprC(value, ec)}}`).join(", ")}}`;
  if (init.kind === "map" && type?.kind === "named")
    return `{${init.entries.map(({ key, value }) =>
      `.${key.kind === "string" ? key.value : exprC(key, ec)} = ${exprC(value, ec)}`).join(", ")}}`;
  return exprC(init, ec);
}

function stmtC(s: Stmt, ec: ECtx): string {
  const l = ec.losses;
  // Block bodies get a snapshot scope: lets inside do not leak type/length
  // info to siblings (matching C block scope).
  const body = (ss: Stmt[]) => {
    const savedVars = new Map(ec.vars), savedLens = new Map(ec.lens);
    const savedElem = new Map(ec.elemLens), savedDecl = new Map(ec.declared);
    const savedMaps = new Map(ec.mapVars);
    ec.depth++;
    const out = stmtsC(ss, ec);
    ec.depth--;
    ec.vars = savedVars; ec.lens = savedLens;
    ec.elemLens = savedElem; ec.declared = savedDecl; ec.mapVars = savedMaps;
    return out;
  };
  switch (s.kind) {
    case "let": {
      if (ec.declared.get(s.name) === ec.depth) {
        // second let at same depth: rebinding, not a C redeclaration
        return s.init
          ? stmtC({ kind: "assign", target: { kind: "name", name: s.name }, op: "=", value: s.init }, ec)
          : "";
      }
      ec.declared.set(s.name, ec.depth);
      const type = s.type ?? typeOf(s.init, ec) ??
        (s.init?.kind === "call" && s.init.callee.kind === "name" && ec.structs.has(s.init.callee.name)
          ? T.named(s.init.callee.name) : undefined);
      const resolved = resolveType(type, ec);
      const kw = s.mutable ? "" : "const ";
      if (!ec.cpp && s.init?.kind === "map" && resolved?.kind === "map" &&
          ["string", "int"].includes(resolved.key.kind) &&
          ["int", "float", "string", "bool"].includes(resolved.value.kind)) {
        const helper = mapHelper(resolved.key, resolved.value, ec);
        const cap = Math.max(16, s.init.entries.length * 2);
        const lenVar = lenName(s.name, ec);
        ec.vars.set(s.name, type);
        ec.mapVars.set(s.name, { key: resolved.key, value: resolved.value, lenVar, cap });
        ec.vars.set(lenVar, T.int);
        ec.declared.set(lenVar, ec.depth);
        const entries = s.init.entries.map(({ key, value }) =>
          `{${exprC(key, ec)}, ${exprC(value, ec)}}`).join(", ");
        return `${helper.entry} ${cName(s.name, ec)}[${cap}] = {${entries || "{0}"}};\n` +
          `long long ${lenVar} = ${s.init.entries.length};`;
      }
      if (!ec.cpp && resolved?.kind === "array") {
        // C array local: element pointer + companion length variable, so
        // the length survives passing to functions and rebinding.
        const initStr = s.init ? exprC(s.init, ec) : "NULL";
        ec.vars.set(s.name, type);
        ec.lens.delete(s.name); ec.elemLens.delete(s.name);
        const decl = `${kw}${cType(resolved.of, false, l)} * ${cName(s.name, ec)} = ${initStr};`;
        const knownLen = !s.init ? "0"
          : s.init.kind === "array" ? String(s.init.items.length)
          : s.init.kind === "null" ? "0"
          : s.init.kind === "name" ? ec.lens.get(s.init.name)?.expr
          : undefined;
        t1(l, "c/array-local",
          "array local lowered to element pointer + length variable; sizeof(array) in source is not preserved");
        const lines = [decl];
        if (knownLen !== undefined) {
          const lv = lenName(s.name, ec);
          ec.lens.set(s.name, { expr: lv, var: lv });
          ec.vars.set(lv, T.int);
          ec.declared.set(lv, ec.depth);
          lines.push(`long long ${lv} = ${knownLen};`);
        } // else length unknown: uses T2
        if (s.init && isNestedArray(type, ec)) {
          const inner = elemLengths(s.init, ec);
          if (inner !== null) {
            let lv = `${s.name}_lens`;
            for (let i = 2; ec.vars.has(lv); i++) lv = `${s.name}_lens_${i}`;
            ec.elemLens.set(s.name, lv);
            ec.vars.set(lv, T.array(T.int));
            ec.declared.set(lv, ec.depth);
            lines.push(`long long * ${lv} = ${inner};`);
          }
        }
        return lines.join("\n");
      }
      const decl = declarator(cName(s.name, ec), type, ec.cpp, l);
      const out = `${kw}${decl}${s.init ? ` = ${renderInit(s.init, type, ec)}` : ""};`;
      ec.vars.set(s.name, type);
      ec.lens.delete(s.name); ec.elemLens.delete(s.name);
      return out;
    }
    case "assign": {
      if (!ec.cpp && s.target.kind === "index" &&
          s.target.object.kind === "name" && ec.mapVars.has(s.target.object.name)) {
        const mv = ec.mapVars.get(s.target.object.name)!;
        const helper = mapHelper(mv.key, mv.value, ec);
        return `*${helper.ref}(${cName(s.target.object.name, ec)}, &${mv.lenVar}, ${mv.cap}, ${exprC(s.target.index, ec)}) ${s.op} ${exprC(s.value, ec)};`;
      }
      if (s.target.kind === "name" && s.target.name === "_")
        return `(void)(${exprC(s.value, ec)});`;
      if (!ec.cpp && s.target.kind === "name") {
        const targetType = resolveType(ec.vars.get(s.target.name), ec);
        if (s.op === "+=" && isStringType(targetType)) {
          t1(l, "c/string-concat", "string concatenation lowered to snprintf into a heap buffer (512-byte cap, never freed)");
          return `${exprC(s.target, ec)} = ${stringBuild([s.target, s.value], ec)};`;
        }
        if (s.op === "+=" && targetType?.kind === "array") {
          t2(l, "c/array-append", "array append (+=) has no C stdlib form");
          return `${exprC(s.target, ec)} += ${exprC(s.value, ec)};`;
        }
        if (s.op === "=" && (targetType?.kind === "array" || s.value.kind === "array")) {
          const name = s.target.name;
          const knownLen = s.value.kind === "array" ? String(s.value.items.length)
            : s.value.kind === "null" ? "0"
            : s.value.kind === "name" ? ec.lens.get(s.value.name)?.expr
            : undefined;
          const inner = isNestedArray(targetType, ec) || isNestedArray(typeOf(s.value, ec), ec)
            ? elemLengths(s.value, ec) : null;
          const valueStr = exprC(s.value, ec);
          const existing = ec.lens.get(name);
          if (existing?.fixed) {
            t2(l, "c/array-assign", `rebinding array ${name} declared as a C array is not assignable`);
            return `${exprC(s.target, ec)} = ${valueStr};`;
          }
          if (knownLen === undefined) {
            t2(l, "c/array-length",
              `length of array assigned to ${name} is not tracked; refusing to guess`);
            ec.lens.delete(name); ec.elemLens.delete(name);
            return `${exprC(s.target, ec)} = ${valueStr};`;
          }
          const lines = [`${exprC(s.target, ec)} = ${valueStr};`];
          if (existing?.var) lines.push(`${existing.var} = ${knownLen};`);
          else {
            const lv = lenName(name, ec);
            ec.lens.set(name, { expr: lv, var: lv });
            ec.vars.set(lv, T.int);
            ec.declared.set(lv, ec.depth);
            lines.push(`long long ${lv} = ${knownLen};`);
          }
          if (targetType?.kind !== "array") ec.vars.set(name, typeOf(s.value, ec));
          // inner-length companion for nested arrays
          const existingInner = ec.elemLens.get(name);
          if (inner !== null && existingInner && ec.vars.has(existingInner))
            lines.push(`${existingInner} = ${inner};`);
          else if (inner !== null) {
            let lv = `${name}_lens`;
            for (let i = 2; ec.vars.has(lv); i++) lv = `${name}_lens_${i}`;
            ec.elemLens.set(name, lv);
            ec.vars.set(lv, T.array(T.int));
            ec.declared.set(lv, ec.depth);
            lines.push(`long long * ${lv} = ${inner};`);
          } else ec.elemLens.delete(name);
          return lines.join("\n");
        }
      }
      return `${exprC(s.target, ec)} ${s.op} ${exprC(s.value, ec)};`;
    }
    case "return": return `return${s.value ? " " + exprC(s.value, ec) : ""};`;
    case "expr": {
      const mk = markerInfo(s.expr);
      if (mk) {
        if (mk.kind === "enum")
          return `enum ${mk.name} { ${mk.variants.map((v) =>
            `${v.name}${v.value.kind !== "null" ? ` = ${exprC(v.value, ec)}` : ""}`).join(", ")} };`;
        if (!ec.cpp) {
          t1(l, `c/nested-${mk.kind}`,
            `nested ${mk.kind} ${mk.name} lowered to struct + free functions`);
          const fields = mk.fields.map((f) => `  long long ${f.name};`).join("\n");
          const fns = mk.methods.map((m) => {
            const b = Array.isArray(m.lambda.body) ? m.lambda.body
              : [{ kind: "return", value: m.lambda.body } as Stmt];
            return `static long long ${mk.name}_${m.name}(${m.lambda.params.map((x) => `long long ${x.name}`).join(", ")}) {\n${indent(body(b))}\n}`;
          });
          return [`struct ${mk.name} {\n${fields || "  long long _unused;"}\n};`,
            ...fns].join("\n");
        }
        const members = [
          ...mk.fields.map((f) => `  long long ${f.name}${f.value.kind !== "null" && f.value.kind !== "string" ? ` = ${exprC(f.value, ec)}` : ""};`),
          ...mk.methods.map((m) => {
            const b = Array.isArray(m.lambda.body) ? m.lambda.body
              : [{ kind: "return", value: m.lambda.body } as Stmt];
            const ret = m.lambda.ret ? cType(m.lambda.ret, true, l) : "auto";
            const params = m.lambda.params.map((x) =>
              `${x.type ? cType(x.type, true, l) : "auto"} ${x.name}`).join(", ");
            if (mk.kind === "interface" && !b.length)
              return `  virtual ${ret === "auto" ? "void" : ret} ${m.name}(${params}) = 0;`;
            return `  ${m.static ? "static " : ""}${ret} ${m.name}(${params}) {\n${indent(body(b), 2)}\n  }`;
          }),
        ];
        return `class ${mk.name}${mk.extends ? ` : public ${mk.extends}` : ""} {\npublic:\n${members.join("\n")}\n};`;
      }
      if (s.expr.kind === "lambda" && s.expr.name) {
        const lam = s.expr;
        const b = Array.isArray(lam.body) ? lam.body
          : [{ kind: "return", value: lam.body } as Stmt];
        const ret = lam.ret ? cType(lam.ret, ec.cpp, l) : ec.cpp ? "auto" : "long long";
        const params = lam.params.map((x) =>
          `${x.type ? cType(x.type, ec.cpp, l) : ec.cpp ? "auto" : "long long"} ${x.name}`).join(", ");
        return `${ec.cpp ? "" : "static "}${ret} ${lam.name}(${params}) {\n${indent(body(b))}\n}`;
      }
      const inc = incdecAssign(s.expr);
      if (inc) return stmtC(inc, ec);
      return `${exprC(s.expr, ec)};`;
    }
    case "if": {
      const els = !s.else?.length ? ""
        : s.else.length === 1 && s.else[0]!.kind === "if"
          ? ` else ${stmtC(s.else[0]!, ec)}`
          : ` else {\n${indent(body(s.else))}\n}`;
      return `if (${exprC(s.cond, ec)}) {\n${indent(body(s.then))}\n}${els}`;
    }
    case "while": return `while (${exprC(s.cond, ec)}) {\n${indent(body(s.body))}\n}`;
    case "forRange": {
      const from = exprC(s.from, ec), to = exprC(s.to, ec);
      const savedVars = new Map(ec.vars);
      ec.vars.set(s.name, T.int);
      const inner = body(s.body);
      ec.vars = savedVars;
      return `for (long long ${cName(s.name, ec)} = ${from}; ${cName(s.name, ec)} ${s.inclusive ? "<=" : "<"} ${to}; ${cName(s.name, ec)}++) {\n${indent(inner)}\n}`;
    }
    case "forEach": {
      const iterType = typeOf(s.iter, ec);
      const elemType = iterType?.kind === "array" ? resolveType(iterType.of, ec) : undefined;
      if (ec.cpp) {
        const iter = exprC(s.iter, ec);
        const savedVars = new Map(ec.vars);
        ec.vars.set(s.name, elemType);
        const inner = body(s.body);
        ec.vars = savedVars;
        return `for (auto ${cName(s.name, ec)} : ${iter}) {\n${indent(inner)}\n}`;
      }
      const iter = exprC(s.iter, ec);
      let len: string;
      if (isStringType(iterType)) {
        t2(l, "c/for-each-string",
          "for-each over a string yields 1-char strings, which C char iteration cannot represent");
        len = `(long long)strlen(${iter})`;
      } else {
        len = arrayLength(s.iter, ec, "iterated by for-each") ?? "0";
      }
      t1(l, "c/for-each", "for-each lowered to index loop over the tracked array length");
      const idx = `_i${ec.bufSeq++}`;
      const savedVars = new Map(ec.vars), savedLens = new Map(ec.lens);
      const savedElem = new Map(ec.elemLens);
      ec.vars.set(s.name, elemType);
      ec.lens.delete(s.name); ec.elemLens.delete(s.name);
      // nested array: the row's length comes from the inner-lengths array
      const innerLens = s.iter.kind === "name" ? ec.elemLens.get(s.iter.name)
        : elemType?.kind === "array" ? elemLengths(s.iter, ec) : null;
      if (elemType?.kind === "array" && innerLens)
        ec.lens.set(s.name, { expr: `${innerLens}[${idx}]` });
      const inner = body(s.body);
      ec.vars = savedVars; ec.lens = savedLens; ec.elemLens = savedElem;
      return `for (long long ${idx} = 0; ${idx} < ${len}; ${idx}++) {\n${indent(`__typeof__((${iter})[0]) ${cName(s.name, ec)} = (${iter})[${idx}];\n${inner}`)}\n}`;
    }
    case "forC": {
      const savedVars = new Map(ec.vars), savedLens = new Map(ec.lens);
      const savedElem = new Map(ec.elemLens), savedDecl = new Map(ec.declared);
      const init = s.init ? stmtC(s.init, ec).replace(/;$/, "") : "";
      const step = s.step ? stmtC(s.step, ec).replace(/;$/, "") : "";
      const inner = body(s.body);
      const out = `for (${init}; ${s.cond ? exprC(s.cond, ec) : ""}; ${step}) {\n${indent(inner)}\n}`;
      ec.vars = savedVars; ec.lens = savedLens;
      ec.elemLens = savedElem; ec.declared = savedDecl;
      return out;
    }
    case "try": {
      if (!ec.cpp) {
        t2(l, "c/try", "try/catch has no C equivalent; body emitted, catch dropped");
        return body(s.body);
      }
      // Python/JS builtin exception names have no C++ type; the checked
      // division above throws std::runtime_error, so catch that family
      const BUILTIN_EXC = new Set(["ZeroDivisionError", "ValueError", "KeyError",
        "IndexError", "TypeError", "RuntimeError", "Exception", "Error",
        "OverflowError", "AttributeError", "NameError", "StopIteration"]);
      const clauses = s.catches?.length ? s.catches
        : s.catchBody ? [{ name: s.catchName, type: s.catchType, body: s.catchBody }] : [];
      const renderClause = (c: { name?: string; type?: string; body: Stmt[] }) => {
        const ct = !c.type ? "..."
          : BUILTIN_EXC.has(c.type) && !ec.structs.has(c.type)
            ? (t1(l, "cpp/exception-type", `${c.type} caught as std::exception (no C++ type by that name)`),
               "std::exception")
            : c.type;
        return ct === "..."
          ? ` catch (...) {\n${indent(body(c.body))}\n}`
          : ` catch (${ct}& ${c.name ?? "e"}) {\n${indent(body(c.body))}\n}`;
      };
      if (s.finallyBody)
        t1(l, "cpp/finally", "finally emitted after try/catch; not run on return/throw exit (C++ has no finally)");
      return `try {\n${indent(body(s.body))}\n}` +
        clauses.map(renderClause).join("") +
        (s.finallyBody ? `\n${body(s.finallyBody)}` : "");
    }
    case "throw":
      return ec.cpp
        ? `throw ${s.value ? exprC(s.value, ec) : "std::runtime_error(\"error\")"};`
        : (t2(l, "c/throw", "throw has no C equivalent; lowered to exit(1)"),
           `(fprintf(stderr, "%s\\n", ${s.value ? exprC(s.value, ec) : '"error"'}), exit(1));`);
    case "break": return "break;";
    case "continue": return "continue;";
    case "comment": return `// ${s.text}`;
    case "native":
      t2(l, `native/${s.lang}`, `native block cannot emit as ${ec.cpp ? "C++" : "C"}`);
      return `// slop T2 native ${s.lang}: ${s.source.replace(/\n/g, "\n// ")}`;
  }
}
const stmtsC = (ss: Stmt[], ec: ECtx) => ss.map((s) => stmtC(s, ec)).filter(Boolean).join("\n");

const CPP_HEADERS = new Set([
  "iostream", "string", "vector", "map", "unordered_map", "set", "unordered_set",
  "optional", "memory", "utility", "algorithm", "cmath", "cstdlib", "cstring",
  "cassert", "sstream", "stdexcept", "cstdint", "array", "functional", "limits",
]);
function importHeader(source: string, ec: ECtx): string | null {
  if (source.endsWith(".h") || source.endsWith(".hpp")) {
    if (!ec.cpp && CPP_HEADERS.has(source.replace(/\.h$/, ""))) return null;
    if (ec.cpp) {
      const cToCpp: Record<string, string | null> = {
        "stdio.h": "cstdio", "stdlib.h": "cstdlib", "string.h": "cstring",
        "math.h": "cmath", "assert.h": "cassert", "stdint.h": "cstdint",
        "ctype.h": "cctype", "limits.h": "climits", "float.h": "cfloat",
        "time.h": "ctime", "errno.h": "cerrno", "signal.h": "csignal",
        "locale.h": "clocale", "wchar.h": "cwchar", "stdbool.h": null,
      };
      if (source in cToCpp) return cToCpp[source]!;
    }
    return source;
  }
  if (ec.cpp && CPP_HEADERS.has(source)) return source;
  const mapped: Record<string, [string, string]> = {
    math: ["math.h", "cmath"], string: ["string.h", "string"],
    stdio: ["stdio.h", "cstdio"], stdlib: ["stdlib.h", "cstdlib"],
  };
  if (mapped[source]) return mapped[source]![ec.cpp ? 1 : 0];
  t1(ec.losses, `${ec.lang}/import`, `import "${source}" has no ${ec.cpp ? "C++" : "C"} header; dropped`);
  return null;
}

function emitC(module0: Module, cpp: boolean) {
  const losses = new Losses();
  // one entry point: split _main fragments (Python/TS top-level code
  // around declarations) merge into a single main, never two.
  const merged = mergeMainDecls(module0.decls);
  const classes = new Map<string, { methods: Set<string>; staticMethods: Set<string>; hasCtor: boolean }>();
  const ctorFor = new Map<string, string>();
  const methodFor = new Map<string, string>();
  for (const d of merged) {
    if (d.kind !== "class") continue;
    classes.set(d.name, {
      methods: new Set(d.methods.filter((m) => !m.isConstructor && !m.static).map((m) => m.name)),
      staticMethods: new Set(d.methods.filter((m) => !m.isConstructor && m.static).map((m) => m.name)),
      hasCtor: d.methods.some((m) => m.isConstructor),
    });
    if (!cpp) for (const m of d.methods)
      (m.isConstructor ? ctorFor : methodFor).set(
        `${d.name}_${m.isConstructor ? "new" : m.name}`, d.name);
  }
  const decls: Decl[] = [];
  for (const d of merged) {
    if (d.kind === "class" && !cpp) {
      t1(losses, "c/class", `class ${d.name} lowered to struct + ${d.name}_* functions`);
      decls.push({ kind: "struct", name: d.name, fields: d.fields, exported: d.exported });
      for (const m of d.methods)
        decls.push({ kind: "fn", name: `${d.name}_${m.isConstructor ? "new" : m.name}`,
          params: m.isConstructor || m.static ? m.params
            : [{ name: "this", type: T.named(d.name) }, ...m.params],
          ret: m.ret, body: m.body, exported: true });
    } else decls.push(d);
  }
  const module: Module = { ...module0, decls };
  const ec: ECtx = { losses, cpp, lang: cpp ? "cpp" : "c",
    enums: new Set(), structs: new Set(), fields: new Map(), aliases: new Map(),
    fns: new Map(), vars: new Map(), lens: new Map(), elemLens: new Map(),
    declared: new Map(), depth: 0, bufSeq: 0,
    classes, ctorFor, methodFor, thisPtr: false,
    mapVars: new Map(), mapHelpers: new Map() };
  for (const d of module.decls) {
    if (d.kind === "enum") ec.enums.add(d.name);
    if (d.kind === "struct" || d.kind === "class") {
      ec.structs.add(d.name);
      const fieldTypes = new Map(d.fields.map((f) => [f.name, f.type]));
      // untyped field (Python self.value = start): infer from the
      // constructor assignment / field initializer, never emit `auto x;`
      for (const f of d.fields)
        if (!fieldTypes.get(f.name) && f.init) fieldTypes.set(f.name, typeOf(f.init, ec));
      if (d.kind === "class")
        for (const m of d.methods) {
          const saved = ec.vars;
          ec.vars = new Map(m.params.map((pp) => [pp.name, pp.type]));
          const scan = (n: unknown): void => {
            if (Array.isArray(n)) return n.forEach(scan);
            if (!n || typeof n !== "object") return;
            const o = n as Record<string, unknown>;
            if (o.kind === "assign") {
              const target = o.target as Expr;
              if (target.kind === "member" && target.object.kind === "name" &&
                  target.object.name === "this" && !fieldTypes.get(target.name))
                fieldTypes.set(target.name, typeOf(o.value as Expr, ec));
            }
            Object.values(o).forEach(scan);
          };
          scan(m.body);
          ec.vars = saved;
        }
      ec.fields.set(d.name, fieldTypes);
    }
    if (d.kind === "alias") ec.aliases.set(d.name, d.type);
    if (d.kind === "fn")
      ec.fns.set(d.name, {
        params: d.params.map((pp) => ({ ...pp, type: pp.type ?? typeOf(pp.default, ec) })),
        ret: d.ret,
      });
  }
  // globals: types + array lengths, visible inside every function
  for (const d of module.decls) {
    if (d.kind !== "const") continue;
    const type = d.type ?? typeOf(d.value, ec);
    ec.vars.set(d.name, type);
    if (!cpp && resolveType(type, ec)?.kind === "array") {
      if (d.value.kind === "array") {
        ec.lens.set(d.name, {
          expr: `(long long)(sizeof(${cName(d.name, ec)}) / sizeof(${cName(d.name, ec)}[0]))`,
          fixed: true,
        });
        const inner = isNestedArray(type, ec) ? elemLengths(d.value, ec) : null;
        if (inner) ec.elemLens.set(d.name, inner);
      } else if (d.value.kind === "name" && ec.lens.has(d.value.name))
        ec.lens.set(d.name, { expr: ec.lens.get(d.value.name)!.expr });
    }
  }
  for (const [fnName, cls] of ctorFor) {
    const sig = ec.fns.get(fnName);
    if (sig) sig.ret = T.named(cls);
  }
  const globalVars = new Map(ec.vars), globalLens = new Map(ec.lens);
  const globalElem = new Map(ec.elemLens);
  // infer unannotated return types from return statements (two rounds so
  // callees inferred in round one type callers in round two)
  const collectReturns = (ss: Stmt[], acc: Expr[]) => {
    for (const s of ss) {
      if (s.kind === "return" && s.value) acc.push(s.value);
      else if (s.kind === "if") { collectReturns(s.then, acc); if (s.else) collectReturns(s.else, acc); }
      else if (s.kind === "while" || s.kind === "forRange" || s.kind === "forEach" || s.kind === "forC")
        collectReturns(s.body, acc);
    }
  };
  for (let round = 0; round < 2; round++)
    for (const d of module.decls) {
      if (d.kind !== "fn") continue;
      const sig = ec.fns.get(d.name)!;
      if (d.ret) continue; // declared; inferred rets may refine in round two
      ec.vars = new Map(globalVars);
      for (const pp of sig.params) ec.vars.set(pp.name, pp.type);
      const rets: Expr[] = [];
      collectReturns(d.body, rets);
      sig.ret = rets.map((r) => typeOf(r, ec)).find((t) => t !== undefined)
        ?? (rets.length ? T.int : T.void);
    }
  ec.vars = new Map(globalVars);
  ec.lens = new Map(globalLens);
  const includes = new Set<string>();
  const out: string[] = [];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import": {
        const h = importHeader(d.source, ec);
        if (h) includes.add(h);
        break;
      }
      case "comment": out.push(`// ${d.text}`); break;
      case "struct": {
        if (!d.fields.length) {
          t1(losses, `${ec.lang}/empty-struct`, `empty struct ${d.name} emitted with a dummy field`);
          out.push(`typedef struct ${d.name} {\n  int _empty;\n} ${d.name};`);
        } else {
          out.push(`typedef struct ${d.name} {\n${d.fields
            .map((f) => `  ${declarator(cName(f.name, ec), ec.fields.get(d.name)?.get(f.name) ?? f.type, cpp, losses)};`).join("\n")}\n} ${d.name};`);
        }
        break;
      }
      case "enum":
        out.push(d.variants.length
          ? `typedef enum ${d.name} {\n${d.variants.map((vName) => `  ${vName}`).join(",\n")}\n} ${d.name};`
          : (t1(losses, `${ec.lang}/empty-enum`, `empty enum ${d.name} emitted with a dummy variant`),
             `typedef enum ${d.name} {\n  ${d.name}__none\n} ${d.name};`));
        break;
      case "alias":
        out.push(cpp ? `using ${d.name} = ${cType(d.type, true, losses)};`
          : `typedef ${declarator(d.name, d.type, false, losses)};`);
        break;
      case "const": {
        const type = d.type ?? ec.vars.get(d.name) ?? typeOf(d.value, ec);
        if (d.value.kind === "null") {
          out.push(`${declarator(cName(d.name, ec), type, cpp, losses)};`);
        } else {
          // IR const decl carries no mutability: ALL_CAPS = constant,
          // anything else = mutable global (assigned globals must compile).
          const kw = /^[A-Z][A-Z0-9_]*$/.test(d.name) ? (cpp ? "constexpr " : "const ") : "";
          out.push(`${kw}${declarator(cName(d.name, ec), type, cpp, losses)} = ${renderInit(d.value, type, ec)};`);
        }
        break;
      }
      case "fn": {
        if (d.async) t2(losses, `${ec.lang}/async-fn`, "async fn has no C/C++ equivalent in this preset; emitted synchronous");
        const isMain = d.name === "main" || d.name === "_main";
        if (d.name === "_main") t1(losses, `${ec.lang}/main`, "_main emitted as main");
        const name = isMain ? "main" : cName(d.name, ec);
        const fnSig = ec.fns.get(d.name)!;
        // scope: globals + params (+ hidden array-length parameters in C)
        ec.vars = new Map(globalVars);
        ec.lens = new Map(globalLens);
        ec.elemLens = new Map(globalElem);
        ec.declared = new Map();
        ec.depth = 0;
        for (const pp of fnSig.params) {
          ec.vars.set(pp.name, pp.type);
          ec.declared.set(pp.name, 0);
        }
        const paramStrs: string[] = [];
        for (const pp of fnSig.params) {
          let s = pp.variadic ? "..."
            : !cpp && pp.name === "this" && methodFor.has(d.name)
            ? `${methodFor.get(d.name)} *this_`
            : declarator(cName(pp.name, ec), pp.type, cpp, losses);
          if (pp.default) {
            if (cpp) s += ` = ${exprC(pp.default, ec)}`;
            else t1(losses, "c/default-param", "default parameter dropped (C has none)");
          }
          paramStrs.push(s);
          if (!cpp && resolveType(pp.type, ec)?.kind === "array") {
            if (isMain) {
              // main's argv length is argc; no hidden parameter possible
              const argc = fnSig.params.find((q) => q.name === "argc");
              if (argc) ec.lens.set(pp.name, { expr: cName(argc.name, ec) });
            } else {
              const lv = lenName(pp.name, ec);
              ec.lens.set(pp.name, { expr: lv, var: lv });
              ec.vars.set(lv, T.int);
              ec.declared.set(lv, 0);
              paramStrs.push(`long long ${lv}`);
              t1(losses, "c/array-param",
                `array parameter ${pp.name} carries a hidden length parameter ${lv}; signature changed`);
              if (isNestedArray(pp.type, ec)) {
                let ev = `${pp.name}_lens`;
                for (let i = 2; ec.vars.has(ev); i++) ev = `${pp.name}_lens_${i}`;
                ec.elemLens.set(pp.name, ev);
                ec.vars.set(ev, T.array(T.int));
                ec.declared.set(ev, 0);
                paramStrs.push(`long long ${ev}[]`);
              }
            }
          }
        }
        const params = paramStrs.join(", ");
        const ret = fnSig.ret;
        if (!cpp && !isMain && resolveType(ret, ec)?.kind === "array")
          t1(losses, "c/array-return",
            "array return carries no length; callers can index but not iterate or pass it on");
        const retStr = isMain ? "int"
          : ctorFor.has(d.name) ? ctorFor.get(d.name)!
          : cType(ret, cpp, losses);
        const sig = `${d.exported === false && !isMain ? "static " : ""}${retStr} ${name}(${params || (cpp ? "" : "void")})`;
        if (!d.body.length) { // prototype
          out.push(`${sig};`);
          ec.vars = new Map(globalVars);
          ec.lens = new Map(globalLens);
          ec.elemLens = new Map(globalElem);
          ec.declared = new Map();
          break;
        }
        ec.thisPtr = methodFor.has(d.name);
        let bodyStr = stmtsC(d.body, ec);
        ec.thisPtr = false;
        if (ctorFor.has(d.name)) {
          const cls = ctorFor.get(d.name)!;
          bodyStr = `${cls} this_ = {0};${bodyStr ? "\n" + bodyStr : ""}` +
            (d.body.some((s) => s.kind === "return") ? "" : "\nreturn this_;");
        }
        ec.vars = new Map(globalVars);
        ec.lens = new Map(globalLens);
        ec.elemLens = new Map(globalElem);
        ec.declared = new Map();
        if (isMain && !d.body.some((s) => s.kind === "return"))
          bodyStr += `${bodyStr ? "\n" : ""}return 0;`;
        out.push(`${sig} {\n${bodyStr ? indent(bodyStr) + "\n" : ""}}`);
        break;
      }
      case "class": { // C++ only; C lowered above
        if (cpp && isInterfaceClass(d)) {
          const members = [
            `  virtual ~${d.name}() = default;`,
            ...d.fields.map((f) => `  ${declarator(cName(f.name, ec), f.type, cpp, losses)};`),
            ...d.methods.map((m) =>
              `  virtual ${cType(m.ret, cpp, losses)} ${m.name}(${m.params.map((pp) => declarator(cName(pp.name, ec), pp.type, cpp, losses)).join(", ")}) = 0;`),
          ];
          out.push(`class ${d.name}${d.extends ? ` : public ${d.extends}` : ""} {\npublic:\n${members.join("\n")}\n};`);
          break;
        }
        if (d.methods.some((m) => m.async))
          t2(losses, `${ec.lang}/async-method`, "async method has no C/C++ equivalent in this preset; emitted synchronous");
        const members = [
          ...d.fields.map((f) => `  ${declarator(cName(f.name, ec), ec.fields.get(d.name)?.get(f.name) ?? f.type, cpp, losses)}${f.init ? ` = ${exprC(f.init, ec)}` : ""};`),
          ...d.methods.map((m) => {
            const params = m.params.map((pp) => declarator(cName(pp.name, ec), pp.type, cpp, losses)).join(", ");
            const head = m.isConstructor ? `${d.name}(${params})`
              : `${m.static ? "static " : ""}${cType(m.ret, cpp, losses)} ${m.name}(${params})`;
            return `  ${head} {\n${indent(stmtsC(m.body, ec), 2)}\n  }`;
          }),
        ];
        out.push(`class ${d.name}${d.extends ? ` : public ${d.extends}` : ""} {\npublic:\n${members.join("\n")}\n};`);
        break;
      }
      case "native":
        t2(losses, `native/${d.lang}`, `native block cannot emit as ${cpp ? "C++" : "C"}`);
        out.push(`// slop T2 native ${d.lang}: ${d.source.replace(/\n/g, "\n// ")}`);
        break;
    }
  }
  const code = [...ec.mapHelpers.values(), ...out].join("\n\n");
  // headers the emitted code actually needs
  const need: [RegExp, string, string][] = [
    [/\b(printf|puts|snprintf|fprintf|FILE)\b/, "stdio.h", "cstdio"],
    [/\b(malloc|calloc|realloc|free|exit|abort|NULL|atoll|atof)\b/, "stdlib.h", "cstdlib"],
    [/\b(strlen|strcmp|strcpy|strcat|memcpy|memset)\b/, "string.h", "cstring"],
    [/\b(pow|sqrt|fabs|floor|ceil|sin|cos|tan|log|exp|fmod)\s*\(/, "math.h", "cmath"],
    [/\bassert\s*\(/, "assert.h", "cassert"],
    [/\bstd::cout\b|\bstd::cin\b|\bstd::cerr\b/, "", "iostream"],
    [/\bstd::string\b/, "", "string"],
    [/\bstd::vector\b/, "", "vector"],
    [/\bstd::map\b/, "", "map"],
    [/\bstd::optional\b/, "", "optional"],
    [/\bstd::ostringstream\b/, "", "sstream"],
    [/\bstd::runtime_error\b/, "", "stdexcept"],
    [/\bstd::size\b/, "", "iterator"],
    [/\bstd::to_string\b/, "", "string"],
  ];
  for (const [re, cH, cppH] of need)
    if (re.test(code)) { const h = cpp ? cppH : cH; if (h) includes.add(h); }
  if (!cpp && /\b(bool|true|false)\b/.test(code)) includes.add("stdbool.h");
  const headerLines = [...includes].sort().map((h) => `#include <${h}>`);
  return { code: [...headerLines, ...(headerLines.length ? [""] : []), code].join("\n") + "\n", losses };
}

export function defineCFamilyPreset(opts: CFamilyOpts) {
  return definePreset({
    schema: "slop.preset/1",
    id: opts.id, name: opts.name, extensions: opts.extensions,
    semantics: opts.semantics,
    lift: (source) => liftC(source, !!opts.cpp),
    emit: (module) => emitC(module, !!opts.cpp),
  });
}

// Signed overflow is UB in C; "wrap" is the closest declared tier
// (unsigned wraps, and every real target wraps in practice).
export const c = defineCFamilyPreset({
  id: "lang/c", name: "C", extensions: ["c", "h"],
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "c-like",
    null: "null", string: "bytes", async: "none", memory: "manual" },
});

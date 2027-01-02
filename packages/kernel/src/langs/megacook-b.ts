// MEGACOOK track B: remaining mainstream languages, one file, shared engines.
//
// Every preset here is a named-subset translator with the same contract as
// the rest of slop: lift -> IR -> emit, T1 for every bridge, T2 refusal for
// native-only constructs, full 7-field semantics. Families share engines
// (brace, keyword/end, functional, array, stack, script, config) because the
// languages in a family genuinely share a grammar shape; per-language config
// carries keywords, print, types, entry point and its T2 scan. Config/data
// formats (Dockerfile, Makefile, HCL, CUE, sed, ...) lift to const/map/call
// decls and refuse fn bodies on emit, like the schema presets in misc.ts.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { lex, Parser, type Tok } from "../parse";
import { definePreset, getPreset, type LanguagePreset, type Semantics } from "../preset";
import { exprStr, flattenName, indent, renameCalls } from "../emit";

// ---------------------------------------------------------------- helpers
const sem = (s: Semantics): Semantics => s;
const GC_STRICT = sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "null", string: "utf8", async: "none", memory: "gc" });
const MANUAL = sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "null", string: "utf8", async: "none", memory: "manual" });

/** Blank out string-literal contents (quotes kept) so keyword scans are honest. */
function stripStrings(src: string): string {
  let out = "", i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"' || c === "'" || c === "`") {
      out += c; i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === "\\") { out += "  "; i += 2; continue; }
        out += src[i] === "\n" ? "\n" : " "; i++;
      }
      if (i < src.length) { out += c; i++; }
      continue;
    }
    out += c; i++;
  }
  return out;
}

type T2Pat = [RegExp, string, string];
function scanT2(src: string, lang: string, losses: Losses, pats: T2Pat[]) {
  const code = stripStrings(src);
  for (const [re, construct, msg] of pats)
    if (re.test(code)) losses.t2(`${lang}/${construct}`, msg);
}

function walkExpr(e: Expr, fn: (e: Expr) => void) {
  fn(e);
  switch (e.kind) {
    case "binary": walkExpr(e.left, fn); walkExpr(e.right, fn); break;
    case "unary": case "await": walkExpr(e.expr, fn); break;
    case "call": walkExpr(e.callee, fn); e.args.forEach((a) => walkExpr(a, fn)); break;
    case "member": walkExpr(e.object, fn); break;
    case "index": walkExpr(e.object, fn); walkExpr(e.index, fn); break;
    case "array": e.items.forEach((a) => walkExpr(a, fn)); break;
    case "map": e.entries.forEach((en) => { walkExpr(en.key, fn); walkExpr(en.value, fn); }); break;
    case "interp": e.parts.forEach((p) => { if (typeof p !== "string") walkExpr(p, fn); }); break;
    case "lambda": if (!Array.isArray(e.body)) walkExpr(e.body, fn); else walkStmts(e.body, fn); break;
    default: break;
  }
}
function walkStmts(ss: Stmt[], fn: (e: Expr) => void) {
  for (const s of ss) {
    if (s.kind === "let" && s.init) walkExpr(s.init, fn);
    else if (s.kind === "assign") { walkExpr(s.target, fn); walkExpr(s.value, fn); }
    else if (s.kind === "return" && s.value) walkExpr(s.value, fn);
    else if (s.kind === "expr") walkExpr(s.expr, fn);
    else if (s.kind === "if") { walkExpr(s.cond, fn); walkStmts(s.then, fn); if (s.else) walkStmts(s.else, fn); }
    else if (s.kind === "while") { walkExpr(s.cond, fn); walkStmts(s.body, fn); }
    else if (s.kind === "forRange") { walkExpr(s.from, fn); walkExpr(s.to, fn); walkStmts(s.body, fn); }
    else if (s.kind === "forEach") { walkExpr(s.iter, fn); walkStmts(s.body, fn); }
    else if (s.kind === "forC") { if (s.init) walkStmts([s.init], fn); if (s.cond) walkExpr(s.cond, fn); if (s.step) walkStmts([s.step], fn); walkStmts(s.body, fn); }
  }
}
function walkModule(m: Module, fn: (e: Expr) => void) {
  for (const d of m.decls) {
    if (d.kind === "fn") walkStmts(d.body, fn);
    else if (d.kind === "const") walkExpr(d.value, fn);
  }
}
const hasPrint = (m: Module) => {
  let found = false;
  walkModule(m, (e) => { if (e.kind === "call" && flattenName(e.callee) === "print") found = true; });
  return found;
};

/** Emit-side gates shared by every preset in this file. */
function emitGate(m: Module, lang: string, losses: Losses, opts: {
  fnBody?: boolean;       // false = config/schema-style: bodies refuse
  fnBodyExemptMain?: boolean;
  print?: boolean;        // false = language has no print in subset
  loop?: boolean;         // false = no loop form (recursion required)
  lambda?: boolean;
  breakContinue?: boolean;
} = {}) {
  for (const d of m.decls) {
    if (d.kind === "native") losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot leave`);
    if (d.kind === "doc") losses.t2(`${lang}/doc`, "document decl has no code form here");
    if (d.kind === "fn" && opts.fnBody === false && d.body.length &&
        !(opts.fnBodyExemptMain && d.name === "_main"))
      losses.t2(`${lang}/fn-body`, `${lang} declares data/config; a function body cannot be emitted without inventing semantics`);
  }
  const scanStmts = (ss: Stmt[]) => {
    for (const s of ss) {
      if (s.kind === "native") losses.t2(`native/${s.lang}`, `native ${s.lang} statement cannot leave`);
      if ((s.kind === "while" || s.kind === "forRange" || s.kind === "forEach" || s.kind === "forC") && opts.loop === false)
        losses.t2(`${lang}/loop`, `${lang} subset has no loop form; recursion required`);
      if ((s.kind === "break" || s.kind === "continue") && opts.breakContinue === false)
        losses.t2(`${lang}/${s.kind}`, `${s.kind} has no form in the ${lang} subset`);
      if (s.kind === "if") { scanStmts(s.then); if (s.else) scanStmts(s.else); }
      if (s.kind === "while" || s.kind === "forRange" || s.kind === "forEach" || s.kind === "forC") scanStmts(s.body);
    }
  };
  for (const d of m.decls) if (d.kind === "fn") scanStmts(d.body);
  walkModule(m, (e) => {
    if (e.kind === "native") losses.t2(`native/${e.lang}`, `native ${e.lang} expression cannot leave`);
    if (e.kind === "lambda" && opts.lambda === false)
      losses.t2(`${lang}/lambda`, `lambda has no form in the ${lang} subset`);
    if (e.kind === "await") losses.t2(`${lang}/await`, `await has no form in the ${lang} subset`);
    if (e.kind === "call" && flattenName(e.callee) === "print" && opts.print === false)
      losses.t2(`${lang}/print`, `${lang} has no print/IO in this subset`);
  });
}

type ExprCfg = {
  print?: string; trueLit?: string; falseLit?: string; nullLit?: string;
  op?: Record<string, string>; calls?: Record<string, string>;
  mapLit?: (entries: { key: Expr; value: Expr }[], self: (e: Expr) => string) => string;
  arrayLit?: (items: Expr[], self: (e: Expr) => string) => string;
  lambda?: (e: Extract<Expr, { kind: "lambda" }>, self: (e: Expr) => string) => string;
  interp?: (parts: (string | Expr)[], self: (e: Expr) => string) => string;
  indexBase?: 0 | 1;
  callWrap?: Record<string, (args: Expr[], self: (e: Expr) => string) => string>;
};
function makeExpr(cfg: ExprCfg): (e: Expr) => string {
  const self = (e: Expr): string => {
    if (e.kind === "call" && cfg.callWrap) {
      const flat = flattenName(e.callee);
      if (flat && cfg.callWrap[flat]) return cfg.callWrap[flat]!(e.args, self);
    }
    if (e.kind === "array" && cfg.arrayLit) return cfg.arrayLit(e.items, self);
    if (e.kind === "index" && cfg.indexBase === 1)
      return `${self(e.object)}[${self(e.index)} + 1]`;
    return exprStr(e, {
      op: cfg.op,
      calls: { ...(cfg.print ? { print: cfg.print } : {}), ...cfg.calls },
      nullLit: cfg.nullLit ?? "null", trueLit: cfg.trueLit ?? "true", falseLit: cfg.falseLit ?? "false",
      interp: cfg.interp ?? ((parts, s) => parts.map((p) =>
        typeof p === "string" ? JSON.stringify(p) : s(p)).filter((p) => p !== '""').join(" + ") || '""'),
      mapLit: cfg.mapLit ?? ((es, s) => `{${es.map(({ key, value }) => `${s(key)}: ${s(value)}`).join(", ")}}`),
      lambda: cfg.lambda ?? ((e, s) => `(${e.params.map((p) => p.name).join(", ")}) => ${Array.isArray(e.body) ? "null" : s(e.body)}`),
    });
  };
  return self;
}

/** Split module into entry (_main / main) and the rest, merging _main parts. */
function splitEntry(m: Module): { main?: Extract<Decl, { kind: "fn" }>; rest: Decl[] } {
  const loose = m.decls.filter((d): d is Extract<Decl, { kind: "fn" }> => d.kind === "fn" && d.name === "_main");
  const userMain = m.decls.find((d): d is Extract<Decl, { kind: "fn" }> => d.kind === "fn" && d.name === "main");
  const rest = m.decls.filter((d) => !(d.kind === "fn" && (d.name === "_main" || d.name === "main")));
  if (!loose.length && !userMain) return { rest };
  const body = [...loose.flatMap((d) => d.body), ...(userMain?.body ?? [])];
  return { main: { kind: "fn", name: "main", params: userMain?.params ?? [], ret: userMain?.ret, body }, rest };
}

function pushMain(decls: Decl[], s: Stmt) {
  const last = decls[decls.length - 1];
  if (last?.kind === "fn" && last.name === "_main") last.body.push(s);
  else decls.push({ kind: "fn", name: "_main", params: [], body: [s] });
}

/** Replace comments (per-language markers) with spaces, string-aware. */
function stripComments(src: string, line: string[], block: [string, string][] = []): string {
  let out = "", i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) { if (src[j] === "\\") j++; j++; }
      out += src.slice(i, Math.min(j + 1, src.length)); i = j + 1; continue;
    }
    const b = block.find(([open]) => src.startsWith(open, i));
    if (b) {
      const end = src.indexOf(b[1], i + b[0].length);
      const stop = end < 0 ? src.length : end + b[1].length;
      out += src.slice(i, stop).replace(/[^\n]/g, " "); i = stop; continue;
    }
    const l = line.find((m) => src.startsWith(m, i));
    if (l) {
      let j = i;
      while (j < src.length && src[j] !== "\n") j++;
      out += " ".repeat(j - i); i = j; continue;
    }
    out += c; i++;
  }
  return out;
}

type ParserOpts = {
  keywords?: Record<string, Expr>; opMap?: Record<string, string>;
  lineComments?: string[]; blockComments?: [string, string][];
};
function makeParser(src: string, lang: string, opts: ParserOpts = {}): Parser {
  const clean = (opts.lineComments?.length || opts.blockComments?.length)
    ? stripComments(src, opts.lineComments ?? [], opts.blockComments ?? [])
    : src;
  const toks = lex(clean).filter((t) => t.kind !== "comment");
  const p = new Parser(toks, lang);
  p.keywords = {
    true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    null: { kind: "null" }, ...opts.keywords,
  };
  p.opMap = { and: "&&", or: "||", ...opts.opMap };
  return p;
}
/** Parse a standalone expression string; trailing junk is an error. */
function exprFromString(s: string, lang: string, opts: ParserOpts = {}): Expr {
  const p = makeParser(s, lang, opts);
  const e = p.parseExpr();
  p.skipSemis();
  if (!p.eof()) throw new Error(`${lang}: trailing "${p.peek().value}" in expression "${s}"`);
  return e;
}
const TYPE_KINDS: Record<string, Type> = {
  int: T.int, integer: T.int, i8: T.int, i16: T.int, i32: T.int, i64: T.int, i128: T.int,
  u8: T.int, u16: T.int, u32: T.int, u64: T.int, isize: T.int, usize: T.int,
  long: T.int, short: T.int, byte: T.int, nat: T.int, natural: T.int, uint: T.int,
  float: T.float, f32: T.float, f64: T.float, double: T.float, real: T.float, number: T.float,
  bool: T.bool, boolean: T.bool, string: T.string, str: T.string, text: T.string,
  void: T.void, unit: T.void, none: T.void, any: T.any, dynamic: T.any, object: T.any,
};
function typeKind(name: string, extra: Record<string, Type> = {}): Type {
  return extra[name] ?? TYPE_KINDS[name.toLowerCase()] ?? T.named(name);
}
/** Parse a type at the parser head: ?T, []T, T[], Array<T>, dotted, generic. */
function parseType(p: Parser, extra: Record<string, Type> = {}): Type {
  if (p.match("?")) return T.option(parseType(p, extra));
  if (p.is("[")) { // []T or [n]T
    p.next();
    if (p.peek().kind === "num") p.next();
    p.expect("]");
    return T.array(parseType(p, extra));
  }
  if (p.match("*") || p.match("&")) return parseType(p, extra); // pointer/ref: T1 at call site if it matters
  let name = p.ident();
  while (p.match(".")) name += "." + p.ident();
  let t: Type;
  if (p.match("<")) {
    const args: Type[] = [];
    do { args.push(parseType(p, extra)); } while (p.match(","));
    p.expect(">");
    const base = name.split(".").pop()!.toLowerCase();
    t = ["array", "list", "vec", "seq", "slice"].includes(base) && args[0]
      ? T.array(args[0])
      : ["map", "dict", "table", "hashmap"].includes(base) && args[0] && args[1]
        ? T.map(args[0], args[1])
        : ["option", "maybe", "nullable"].includes(base) && args[0]
          ? T.option(args[0])
          : T.named(name, args);
  } else t = typeKind(name.split(".").pop()!, extra);
  while (p.is("[") && p.peek(1).value === "]") { p.next(); p.next(); t = T.array(t); }
  if (p.match("?")) t = T.option(t);
  return t;
}
function skipBalanced(p: Parser, open: string, close: string) {
  p.expect(open);
  let depth = 1;
  while (!p.eof() && depth > 0) {
    const v = p.next().value;
    if (v === open) depth++;
    else if (v === close) depth--;
  }
}
const ASSIGN_OPS = ["=", "+=", "-=", "*=", "/=", "%="];
/** expr, or assignment statement if an assign op follows. */
function exprOrAssign(p: Parser): Stmt {
  const e = p.parseExpr();
  if (ASSIGN_OPS.includes(p.peek().value)) {
    const op = p.next().value;
    return { kind: "assign", target: e, op, value: p.parseExpr() };
  }
  if (e.kind === "binary" && (e.op === "+=" || e.op === "-=") && e.right.kind === "int" && e.right.value === 1)
    return { kind: "assign", target: e.left, op: e.op, value: e.right };
  return { kind: "expr", expr: e };
}

function define(opts: {
  id: string; name: string; extensions: string[]; semantics: Semantics;
  lift: (source: string) => { module: Module; losses: Losses };
  emit: (module: Module) => { code: string; losses: Losses };
  liftCalls?: Record<string, string>; emitCalls?: Record<string, string>;
  t2?: T2Pat[]; // if lift throws after a T2 scan matched, refuse with that construct
}): LanguagePreset {
  return definePreset({
    schema: "slop.preset/1", id: opts.id, name: opts.name,
    extensions: opts.extensions, semantics: opts.semantics,
    liftCalls: opts.liftCalls, emitCalls: opts.emitCalls,
    lift(source) {
      try { return opts.lift(source); }
      catch (e) {
        if (opts.t2) {
          const losses = new Losses();
          scanT2(source, opts.id.replace("lang/", ""), losses, opts.t2);
          if (losses.entries.some((en) => en.tier === "T2"))
            return { module: { decls: [] }, losses };
        }
        throw e;
      }
    },
    emit: opts.emit,
  });
}

// ---------------------------------------------------------------- brace family
// Haxe / Odin / Hare / Carbon / Chapel (+ AWK variant): brace blocks,
// name: Type params (or bare), if/while/for, return, print call.
type BraceCfg = {
  id: string; name: string; extensions: string[]; semantics: Semantics;
  print: string; printNames: string[];
  fnKw: string[];                 // function | proc | fn
  letKw: string[]; varKw: string[]; constKw?: string[];
  paramStyle: "name-type" | "bare";
  retStyle: "arrow" | "colon" | "bare" | "none";
  types: Record<string, string>;  // IR kind -> spelling
  typeNames?: Record<string, Type>;
  typedParams: boolean; typedRet: boolean;
  semi: boolean; ifParen: boolean;
  forStyle: "in-range" | "c" | "none"; rangeOp?: string; forParen?: boolean; forVarKw?: string;
  entry: "main" | "top" | "class-main" | "begin";
  mainName?: string;              // Main (Carbon) / main
  header?: string;                // package/import lines emitted first
  wrapper?: string;               // haxe: class Main { ... }
  fnPrefix?: string;              // haxe: static ; hare main: export
  modifiers: string[];
  importKw?: string[];            // use/import/package lines -> import decl
  assignDecl?: boolean;           // odin: x := 1, x :: 1, name :: proc(...)
  fnEq?: boolean;                 // hare: fn name(...) ret = { }
  structKw?: string;              // struct | class | type
  trueLit?: string; falseLit?: string; nullLit?: string;
  opEmit?: Record<string, string>;
  mapLit?: ExprCfg["mapLit"]; arrayLit?: ExprCfg["arrayLit"];
  lambda?: ExprCfg["lambda"] | false;
  callWrap?: ExprCfg["callWrap"];
  printStmt?: boolean;            // awk: print x (no parens)
  colonColon?: boolean;           // hare: fmt::println -> fmt.println, drop error-propagation !
  headerImports?: string[];       // imports re-emitted by header; lift drops them
  printFormatArg?: boolean;       // carbon: Print("{0}", x) -> print(x) T1
  t2: T2Pat[];
  notes?: string;
};

function braceTypeStr(cfg: BraceCfg, t?: Type): string {
  if (!t) return cfg.types.any ?? "Any";
  switch (t.kind) {
    case "array": return (cfg.types.array ?? "Array<{of}>").replace("{of}", braceTypeStr(cfg, t.of));
    case "map": return (cfg.types.map ?? "Map<{k}, {v}>").replace("{k}", braceTypeStr(cfg, t.key)).replace("{v}", braceTypeStr(cfg, t.value));
    case "option": return `${braceTypeStr(cfg, t.of)}?`;
    case "named": return t.args?.length ? `${t.name}<${t.args.map((a) => braceTypeStr(cfg, a)).join(", ")}>` : t.name;
    case "fn": return cfg.types.any ?? "Any";
    default: return cfg.types[t.kind] ?? t.kind;
  }
}

function braceLift(cfg: BraceCfg, source: string) {
  const losses = new Losses();
  scanT2(source, cfg.id, losses, cfg.t2);
  const p = makeParser(source, cfg.id, {
    keywords: {
      ...(cfg.trueLit && cfg.trueLit !== "true" ? { [cfg.trueLit]: { kind: "bool", value: true } as Expr } : {}),
      ...(cfg.falseLit && cfg.falseLit !== "false" ? { [cfg.falseLit]: { kind: "bool", value: false } as Expr } : {}),
      ...(cfg.nullLit && cfg.nullLit !== "null" ? { [cfg.nullLit]: { kind: "null" } as Expr } : {}),
    },
  });
  if (cfg.colonColon) {
    p.toks = p.toks.filter((t, i, a) => !(t.value === "!" && a[i - 1]?.value === ")"));
    for (const t of p.toks) if (t.value === "::") t.value = ".";
  }
  const decls: Decl[] = [];
  const isMod = () => cfg.modifiers.includes(p.peek().value);

  const parseParams = (): Param[] => {
    p.expect("(");
    const params: Param[] = [];
    while (!p.is(")") && !p.eof()) {
      while (isMod()) p.next();
      if (p.is("...")) { p.next(); losses.t2(`${cfg.id}/varargs`, "varargs are native-only"); }
      const name = p.ident();
      let type: Type | undefined;
      if (cfg.paramStyle === "name-type" && p.match(":")) type = parseType(p, cfg.typeNames);
      let def: Expr | undefined;
      if (p.match("=")) def = p.parseExpr();
      params.push({ name, type, default: def });
      if (!p.match(",")) break;
    }
    p.expect(")");
    return params;
  };
  const parseRet = (): Type | undefined => {
    if (cfg.retStyle === "arrow" && p.match("->")) return parseType(p, cfg.typeNames);
    if (cfg.retStyle === "colon" && p.match(":")) return parseType(p, cfg.typeNames);
    if (cfg.retStyle === "bare" && p.peek().kind === "ident" && p.peek().value !== "{" && p.peek(1).value !== "(")
      return parseType(p, cfg.typeNames);
    return undefined;
  };
  const parseBlock = (): Stmt[] => {
    if (p.match("{")) {
      const body: Stmt[] = [];
      while (!p.is("}") && !p.eof()) { const s = parseStmt(); if (s) body.push(s); }
      p.expect("}");
      return body;
    }
    const s = parseStmt();
    return s ? [s] : [];
  };
  const cond = (): Expr => {
    if (cfg.ifParen && p.is("(")) { p.next(); const e = p.parseExpr(); p.expect(")"); return e; }
    return p.parseExpr();
  };
  function parseStmt(): Stmt | null {
    p.skipSemis();
    if (p.eof() || p.is("}")) return null;
    const v = p.peek().value;
    if (cfg.letKw.includes(v) || cfg.varKw.includes(v) || (cfg.constKw ?? []).includes(v)) {
      const mutable = cfg.varKw.includes(v);
      p.next();
      const name = p.ident();
      let type: Type | undefined;
      if (p.match(":")) type = parseType(p, cfg.typeNames);
      let init: Expr | undefined;
      if (p.match("=") || p.match(":=")) init = p.parseExpr();
      p.skipSemis();
      return { kind: "let", name, type, mutable, init };
    }
    if (v === "return") {
      p.next();
      const value = p.is(";") || p.is("}") || p.eof() ? undefined : p.parseExpr();
      p.skipSemis();
      return { kind: "return", value };
    }
    if (v === "if") {
      p.next();
      const c = cond();
      if (p.match("then")) { /* chapel single-stmt then */ }
      const then = parseBlock();
      let els: Stmt[] | undefined;
      p.skipSemis();
      if (p.match("else")) els = p.is("if") ? [parseStmt()!] : parseBlock();
      return { kind: "if", cond: c, then, else: els };
    }
    if (v === "while") {
      p.next();
      const c = cond();
      if (p.match("do")) { /* chapel */ }
      return { kind: "while", cond: c, body: parseBlock() };
    }
    if (v === "for") {
      p.next();
      const paren = p.match("(");
      // C-style: for (init; cond; step)
      const save = p.pos;
      let name: string | undefined;
      if (cfg.forVarKw && p.is(cfg.forVarKw)) p.next();
      if (p.peek().kind === "ident") name = p.next().value;
      if (name && p.match(":")) { parseType(p, cfg.typeNames); } // carbon for (x: i32 in ...)
      if (name && p.match("in")) {
        const from = p.parseExpr();
        if (p.is("..") || p.is("..<") || p.is("..=") || p.is("...")) {
          const op = p.next().value;
          const to = p.parseExpr();
          if (paren) p.expect(")");
          return { kind: "forRange", name, from, to, inclusive: op === "..=" || op === "..", body: parseBlock() };
        }
        if (paren) p.expect(")");
        return { kind: "forEach", name, iter: from, body: parseBlock() };
      }
      p.pos = save;
      // C-style fallback
      const init = parseStmt() ?? undefined;
      const c = p.is(";") ? undefined : p.parseExpr();
      p.expect(";");
      const step = p.is(")") ? undefined : exprOrAssign(p);
      if (paren) p.expect(")");
      return { kind: "forC", init, cond: c, step, body: parseBlock() };
    }
    if (v === "break" || v === "continue") { p.next(); p.skipSemis(); return { kind: v }; }
    if (cfg.printStmt && v === "print") {
      p.next();
      const arg = p.is(";") || p.is("}") ? { kind: "string", value: "" } as Expr : p.parseExpr();
      p.skipSemis();
      return { kind: "expr", expr: { kind: "call", callee: { kind: "name", name: "print" }, args: [arg] } };
    }
    // odin-style local decls: x := e / x: T = e / x :: e
    if (cfg.assignDecl && p.peek().kind === "ident" && ["::", ":="].includes(p.peek(1).value)) {
      const name = p.next().value;
      const op = p.next().value;
      const init = p.parseExpr();
      p.skipSemis();
      return { kind: "let", name, mutable: op === ":=", init };
    }
    if (cfg.assignDecl && p.peek().kind === "ident" && p.peek(1).value === ":" &&
        p.peek(2).kind === "ident" && p.peek(3).value === "=") {
      const name = p.next().value; p.expect(":");
      const type = parseType(p, cfg.typeNames); p.expect("=");
      const init = p.parseExpr(); p.skipSemis();
      return { kind: "let", name, type, mutable: true, init };
    }
    const s = exprOrAssign(p);
    p.skipSemis();
    return s;
  }
  const parseFn = (name: string): Decl => {
    const params = parseParams();
    const ret = parseRet();
    if (cfg.fnEq) p.expect("=");
    if (p.match(";")) return { kind: "fn", name, params, ret, body: [] };
    return { kind: "fn", name, params, ret, body: parseBlock() };
  };
  const parseStruct = (name: string): Decl => {
    if (p.match("=")) { /* hare type x = struct */ }
    if (cfg.structKw && p.is(cfg.structKw)) p.next();
    p.expect("{");
    const fields: { name: string; type?: Type }[] = [];
    while (!p.is("}") && !p.eof()) {
      while (isMod()) p.next();
      if (p.is("}")) break;
      const fname = p.ident();
      let type: Type | undefined;
      if (p.match(":")) type = parseType(p, cfg.typeNames);
      if (p.match("=")) p.parseExpr();
      fields.push({ name: fname, type });
      p.skipSemis(); p.match(",");
    }
    p.expect("}");
    p.skipSemis();
    return { kind: "struct", name, fields };
  };
  function parseTop(inWrapper: boolean): void {
    while (!p.eof() && !(inWrapper && p.is("}"))) {
      p.skipSemis();
      if (p.eof() || (inWrapper && p.is("}"))) break;
      while (isMod()) p.next();
      const v = p.peek().value;
      if ((cfg.importKw ?? []).includes(v)) {
        p.next();
        let src = "";
        if (p.peek().kind === "str") src = p.next().value;
        else { src = p.ident(); while (p.match(".") || p.match("::")) src += "." + p.ident(); }
        if (p.match("as")) p.ident();
        p.skipSemis();
        if (!(cfg.headerImports ?? []).includes(src))
          decls.push({ kind: "import", source: src });
        continue;
      }
      if (cfg.wrapper && (v === "class" || v === "actor") && !inWrapper) {
        p.next(); p.ident();
        while (!p.is("{") && !p.eof()) p.next();
        p.expect("{");
        parseTop(true);
        p.expect("}");
        continue;
      }
      if ((v === "BEGIN" || v === "END") && p.peek(1).value === "{") {
        p.next();
        const body = parseBlock();
        for (const s of body) pushMain(decls, s);
        continue;
      }
      if (cfg.fnKw.includes(v)) { p.next(); decls.push(parseFn(p.ident())); continue; }
      if (cfg.structKw && v === cfg.structKw) { p.next(); decls.push(parseStruct(p.ident())); continue; }
      if (v === "type" && p.peek(1).kind === "ident") {
        p.next(); const name = p.ident();
        if (p.match("=") && cfg.structKw && p.is(cfg.structKw)) { decls.push(parseStruct(name)); continue; }
        if (p.match("=")) { const t = parseType(p, cfg.typeNames); p.skipSemis(); decls.push({ kind: "alias", name, type: t }); continue; }
        decls.push(parseStruct(name)); continue;
      }
      if (v === "enum") {
        p.next(); const name = p.ident();
        if (p.match(":")) parseType(p, cfg.typeNames);
        p.expect("{");
        const variants: string[] = [];
        while (!p.is("}") && !p.eof()) {
          variants.push(p.ident());
          if (p.match("=")) p.parseExpr();
          if (!p.match(",")) break;
        }
        p.expect("}"); p.skipSemis();
        decls.push({ kind: "enum", name, variants });
        continue;
      }
      // odin: name :: proc(...) / name :: struct {...} / NAME :: value
      if (cfg.assignDecl && p.peek().kind === "ident" && p.peek(1).value === "::") {
        const name = p.next().value; p.expect("::");
        if (cfg.fnKw.includes(p.peek().value)) { p.next(); decls.push(parseFn(name)); continue; }
        if (cfg.structKw && p.is(cfg.structKw)) { decls.push(parseStruct(name)); continue; }
        const value = p.parseExpr(); p.skipSemis();
        decls.push({ kind: "const", name, value });
        continue;
      }
      if (cfg.letKw.includes(v) || cfg.varKw.includes(v) || (cfg.constKw ?? []).includes(v)) {
        const s = parseStmt();
        if (s?.kind === "let" && s.init && !s.mutable)
          decls.push({ kind: "const", name: s.name, type: s.type, value: s.init });
        else if (s) pushMain(decls, s);
        continue;
      }
      const s = parseStmt();
      if (s) pushMain(decls, s);
    }
  }
  parseTop(false);
  const table: Record<string, string> = {};
  for (const n of cfg.printNames) table[n] = "print";
  const module = renameCalls({ decls }, table);
  for (const d of module.decls) if (d.kind === "fn")
    d.body = d.body.filter((st) => !(st.kind === "expr" &&
      ["WriteLn", "Out.Ln", "IO.Put"].includes(flattenName(st.expr) ?? "") &&
      st.expr.kind !== "call"));
  if (cfg.printFormatArg) walkModule(module, (e) => {
    if (e.kind === "call" && flattenName(e.callee) === "print" && e.args.length > 1 &&
        e.args[0]!.kind === "string" && /\{\d+\}/.test(e.args[0]!.value)) {
      losses.t1(`${cfg.id}/print-format`, "format string dropped; value printed directly");
      e.args = e.args.slice(1);
    }
  });
  return { module, losses };
}

function braceEmit(cfg: BraceCfg, module: Module) {
  const losses = new Losses();
  emitGate(module, cfg.id, losses, { lambda: cfg.lambda !== false });
  const expr = makeExpr({
    print: cfg.print, trueLit: cfg.trueLit, falseLit: cfg.falseLit, nullLit: cfg.nullLit,
    op: cfg.opEmit, mapLit: cfg.mapLit, arrayLit: cfg.arrayLit, callWrap: cfg.callWrap,
    lambda: cfg.lambda === false ? undefined : cfg.lambda,
  });
  const semi = cfg.semi ? ";" : "";
  const type = (t?: Type) => braceTypeStr(cfg, t);
  const stmt = (s: Stmt): string => {
    switch (s.kind) {
      case "let": {
        const kw = s.mutable ? (cfg.varKw[0] ?? cfg.letKw[0] ?? "") : (cfg.constKw?.[0] ?? cfg.letKw[0] ?? "");
        if (!kw) return `${s.name} = ${s.init ? expr(s.init) : "0"}${semi}`;
        if (cfg.assignDecl && !s.type)
          return `${s.name} ${s.mutable ? ":=" : "::"} ${s.init ? expr(s.init) : "0"}${semi}`;
        const ty = s.type ? `: ${type(s.type)}` : cfg.id === "carbon" && s.init ? `: ${type(inferKind(s.init))}` : "";
        return `${kw} ${s.name}${ty}${s.init ? ` = ${expr(s.init)}` : ""}${semi}`;
      }
      case "assign": return `${expr(s.target)} ${s.op} ${expr(s.value)}${semi}`;
      case "return": return `return${s.value ? " " + expr(s.value) : ""}${semi}`;
      case "expr":
        if (cfg.printStmt && s.expr.kind === "call" && flattenName(s.expr.callee) === "print")
          return `print ${s.expr.args.map(expr).join(", ")}${semi}`;
        return `${expr(s.expr)}${semi}`;
      case "if": {
        const c = cfg.ifParen ? `(${expr(s.cond)})` : expr(s.cond);
        return `if ${c} {\n${indent(body(s.then))}\n}${s.else ? ` else ${s.else.length === 1 && s.else[0]!.kind === "if" ? stmt(s.else[0]!) : `{\n${indent(body(s.else))}\n}`}` : ""}`;
      }
      case "while": {
        const c = cfg.ifParen ? `(${expr(s.cond)})` : expr(s.cond);
        return `while ${c} {\n${indent(body(s.body))}\n}`;
      }
      case "forRange": {
        if (cfg.forStyle === "c")
          return `for (${cfg.forVarKw ? cfg.forVarKw + " " : ""}${s.name} = ${expr(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to)}; ${s.name}++) {\n${indent(body(s.body))}\n}`;
        const range = `${expr(s.from)}${s.inclusive ? (cfg.rangeOp === ".." ? ".." : "..=") : (cfg.rangeOp ?? "..<")}${expr(s.to)}`;
        const head = `for ${cfg.forVarKw ? cfg.forVarKw + " " : ""}${s.name}${cfg.id === "carbon" ? ": i32" : ""} in ${range}`;
        return `${cfg.forParen ? `for (${head.slice(4)})` : head} {\n${indent(body(s.body))}\n}`;
      }
      case "forEach": {
        const head = `for ${cfg.forVarKw ? cfg.forVarKw + " " : ""}${s.name}${cfg.id === "carbon" ? ": i32" : ""} in ${expr(s.iter)}`;
        return `${cfg.forParen ? `for (${head.slice(4)})` : head} {\n${indent(body(s.body))}\n}`;
      }
      case "forC": {
        const init = s.init ? stmt(s.init).replace(/;$/, "") : "";
        const step = s.step ? stmt(s.step).replace(/;$/, "") : "";
        return `for (${init}; ${s.cond ? expr(s.cond) : ""}; ${step}) {\n${indent(body(s.body))}\n}`;
      }
      case "break": return `break${semi}`;
      case "continue": return `continue${semi}`;
      case "comment": return `// ${s.text}`;
      case "native": return `// slop T2 native ${s.lang}`;
    }
  };
  const body = (ss: Stmt[]) => ss.map(stmt).join("\n");
  const fnDecl = (d: Extract<Decl, { kind: "fn" }>, name: string): string => {
    const params = d.params.map((prm) =>
      cfg.paramStyle === "bare" ? prm.name
        : `${prm.name}${cfg.typedParams || prm.type ? `: ${type(prm.type)}` : ""}${prm.default ? ` = ${expr(prm.default)}` : ""}`).join(", ");
    let ret = "";
    if (cfg.retStyle === "arrow" && (cfg.typedRet || d.ret)) ret = ` -> ${type(d.ret)}`;
    if (cfg.retStyle === "colon" && (cfg.typedRet || d.ret)) ret = `: ${type(d.ret)}`;
    if (cfg.retStyle === "bare" && (cfg.typedRet || d.ret)) ret = ` ${type(d.ret ?? T.void)}`;
    const prefix = cfg.fnPrefix && name === (cfg.mainName ?? "main") ? cfg.fnPrefix + " "
      : cfg.wrapper ? "static " : "";
    const head = cfg.assignDecl
      ? `${name} :: ${cfg.fnKw[0]}(${params})${ret}`
      : `${prefix}${cfg.fnKw[0]} ${name}(${params})${ret}`;
    return `${head}${cfg.fnEq ? " =" : ""} {\n${indent(body(d.body))}\n}`;
  };
  const { main, rest } = splitEntry(module);
  const out: string[] = [];
  if (cfg.header) out.push(cfg.header);
  const declStr = (d: Decl): string => {
    switch (d.kind) {
      case "fn": return fnDecl(d, d.name);
      case "struct": {
        const fields = d.fields.map((f) =>
          cfg.assignDecl || cfg.id === "hare" ? `  ${f.name}: ${type(f.type)},` : `  ${cfg.varKw[0] ?? "var"} ${f.name}: ${type(f.type)}${semi}`).join("\n");
        if (cfg.assignDecl) return `${d.name} :: struct {\n${fields}\n}`;
        if (cfg.id === "hare") return `type ${d.name} = struct {\n${fields}\n};`;
        return `${cfg.structKw ?? "struct"} ${d.name} {\n${fields}\n}`;
      }
      case "enum": return `enum ${d.name} { ${d.variants.join(", ")} }`;
      case "const":
        if (cfg.assignDecl) return `${d.name} :: ${expr(d.value)}${semi}`;
        return `${cfg.constKw?.[0] ?? cfg.letKw[0]} ${d.name}${d.type ? `: ${type(d.type)}` : cfg.id === "carbon" ? `: ${type(inferKind(d.value))}` : ""} = ${expr(d.value)}${semi}`;
      case "import": return cfg.id === "odin" ? `import "${d.source}"` : `${cfg.importKw?.[0] ?? "import"} ${d.source}${semi}`;
      case "alias": return `type ${d.name} = ${type(d.type)}${semi}`;
      case "comment": return `// ${d.text}`;
      case "doc": return `// slop T2 doc`;
      case "native": return `// slop T2 native ${d.lang}`;
    }
  };
  const inner: string[] = rest.map(declStr);
  if (main) {
    if (cfg.entry === "top") inner.push(body(main.body));
    else if (cfg.entry === "begin") inner.push(`BEGIN {\n${indent(body(main.body))}\n}`);
    else inner.push(fnDecl(main, cfg.mainName ?? "main"));
  }
  if (cfg.wrapper) out.push(`${cfg.wrapper} {\n${indent(inner.join("\n\n"))}\n}`);
  else out.push(...inner);
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}
function inferKind(e: Expr): Type {
  switch (e.kind) {
    case "int": return T.int; case "float": return T.float;
    case "bool": return T.bool; case "string": case "interp": return T.string;
    case "array": return T.array(e.items[0] ? inferKind(e.items[0]) : T.any);
    default: return T.any;
  }
}
function bracePreset(cfg: BraceCfg): LanguagePreset {
  return define({
    id: `lang/${cfg.id}`, name: cfg.name, extensions: cfg.extensions, semantics: cfg.semantics,
    liftCalls: Object.fromEntries(cfg.printNames.map((n) => [n, "print"])),
    emitCalls: { print: cfg.print },
    lift: (s) => braceLift(cfg, s),
    emit: (m) => braceEmit(cfg, m), t2: cfg.t2,
  });
}

export const haxe = bracePreset({
  id: "haxe", name: "Haxe", extensions: ["hx"],
  semantics: sem({ intOverflow: "wrap", division: "float", truthiness: "strict-bool", null: "null", string: "utf16", async: "none", memory: "gc" }),
  print: "trace", printNames: ["trace", "Sys.println"],
  fnKw: ["function"], letKw: ["final"], varKw: ["var"], constKw: ["final"],
  paramStyle: "name-type", retStyle: "colon",
  types: { int: "Int", float: "Float", bool: "Bool", string: "String", void: "Void", any: "Dynamic", array: "Array<{of}>", map: "Map<{k}, {v}>" },
  typedParams: false, typedRet: false, semi: true, ifParen: true,
  forStyle: "in-range", rangeOp: "...", forParen: true,
  entry: "class-main", wrapper: "class Main", modifiers: ["public", "private", "static", "override", "inline", "extern", "abstract", "final"],
  importKw: ["import", "using"], structKw: "class",
  mapLit: (es, s) => `[${es.map(({ key, value }) => `${s(key)} => ${s(value)}`).join(", ")}]`,
  lambda: (e, s) => `(${e.params.map((p) => p.name).join(", ")}) -> ${Array.isArray(e.body) ? "null" : s(e.body)}`,
  t2: [[/\bmacro\b/, "macro", "Haxe macros are native-only"],
       [/\bswitch\b/, "switch", "switch pattern matching is native-only in this subset"],
       [/\btry\b/, "try", "try/catch is native-only in this subset"]],
});
export const odin = bracePreset({
  id: "odin", name: "Odin", extensions: ["odin"], semantics: MANUAL,
  print: "fmt.println", printNames: ["fmt.println", "fmt.print"],
  fnKw: ["proc"], letKw: [], varKw: [], constKw: [],
  paramStyle: "name-type", retStyle: "arrow",
  types: { int: "int", float: "f64", bool: "bool", string: "string", void: "void", any: "any", array: "[]{of}", map: "map[{k}]{v}" },
  typedParams: true, typedRet: false, semi: false, ifParen: false,
  forStyle: "in-range", rangeOp: "..<", entry: "main",
  header: 'package main\n\nimport "core:fmt"', headerImports: ["main", "core:fmt"], modifiers: [],
  importKw: ["import", "package"], assignDecl: true, structKw: "struct",
  mapLit: (es, s) => `map[string]int{${es.map(({ key, value }) => `${s(key)} = ${s(value)}`).join(", ")}}`,
  lambda: (e, s) => `proc(${e.params.map((p) => `${p.name}: int`).join(", ")}) -> int { return ${Array.isArray(e.body) ? "0" : s(e.body)} }`,
  t2: [[/\bdefer\b/, "defer", "defer is native-only"],
       [/\bcontext\b/, "context", "implicit context is native-only"],
       [/#\w+/, "directive", "compiler directives (#) are native-only"],
       [/\bunion\b/, "union", "unions are native-only in this subset"]],
});
export const hare = bracePreset({
  id: "hare", name: "Hare", extensions: ["ha"], semantics: MANUAL,
  print: "fmt::println", printNames: ["fmt.println"], colonColon: true,
  callWrap: { print: (args, s) => `fmt::println(${args.map(s).join(", ")})!` },
  fnKw: ["fn"], letKw: [], varKw: ["let"], constKw: ["def"],
  paramStyle: "name-type", retStyle: "bare",
  types: { int: "i32", float: "f64", bool: "bool", string: "str", void: "void", any: "void", array: "[]{of}", map: "void" },
  typedParams: true, typedRet: true, semi: true, ifParen: false,
  forStyle: "c", entry: "main", fnPrefix: "export",
  header: "use fmt;", headerImports: ["fmt"], modifiers: ["export", "static"],
  importKw: ["use"], fnEq: true, structKw: "struct", lambda: false,
  t2: [[/\bdefer\b/, "defer", "defer is native-only"],
       [/\bmatch\b/, "match", "match on tagged unions is native-only"],
       [/\byield\b/, "yield", "yield is native-only in this subset"],
       [/\bas!?\b/, "cast", "casts (as) are native-only in this subset"]],
});
export const carbon = bracePreset({
  id: "carbon", name: "Carbon", extensions: ["carbon"],
  semantics: sem({ intOverflow: "panic", division: "trunc", truthiness: "strict-bool", null: "null", string: "utf8", async: "none", memory: "manual" }),
  print: "Print", printNames: ["Print"],
  callWrap: { print: (args, s) => args.length === 1 && args[0]!.kind === "string"
    ? `Print(${s(args[0]!)})` : `Print("{0}", ${args.map(s).join(", ")})` },
  fnKw: ["fn"], letKw: ["let"], varKw: ["var"], constKw: ["let"],
  paramStyle: "name-type", retStyle: "arrow",
  types: { int: "i32", float: "f64", bool: "bool", string: "String", void: "()", any: "auto", array: "Array({of})", map: "Map({k}, {v})" },
  typedParams: true, typedRet: true, semi: true, ifParen: true,
  forStyle: "in-range", rangeOp: "..<", forParen: true, forVarKw: "var",
  entry: "main", mainName: "Main", printFormatArg: true, modifiers: ["export", "private"],
  importKw: ["import", "package", "library"], structKw: "class", lambda: false,
  opEmit: { "&&": "and", "||": "or", "!": "not " },
  t2: [[/\bimpl\b/, "impl", "impl/interface conformance is native-only"],
       [/\bchoice\b/, "choice", "choice (sum types) is native-only"],
       [/\btemplate\b/, "template", "templates are native-only in this subset"]],
});
export const chapel = bracePreset({
  id: "chapel", name: "Chapel", extensions: ["chpl"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "nil", string: "utf8", async: "goroutine", memory: "gc" }),
  print: "writeln", printNames: ["writeln", "write"],
  fnKw: ["proc"], letKw: ["const"], varKw: ["var"], constKw: ["const", "param"],
  paramStyle: "name-type", retStyle: "colon",
  types: { int: "int", float: "real", bool: "bool", string: "string", void: "void", any: "string", array: "[1..] {of}", map: "map({k}, {v})" },
  typedParams: false, typedRet: false, semi: true, ifParen: false,
  forStyle: "in-range", rangeOp: "..", entry: "main",
  modifiers: ["override", "inline", "export", "private", "public"],
  importKw: ["use", "import", "module"], structKw: "record", nullLit: "nil",
  lambda: (e, s) => `proc(${e.params.map((p) => p.name).join(", ")}) { return ${Array.isArray(e.body) ? "0" : s(e.body)}; }`,
  t2: [[/\bforall\b|\bcoforall\b/, "parallel-for", "parallel forall/coforall is native-only (effect)"],
       [/\bbegin\b/, "begin", "begin (task spawn) is native-only (effect)"],
       [/\bsync\b|\bsingle\b/, "sync", "sync/single variables are native-only"],
       [/\bdomain\b/, "domain", "domains/distributions are native-only in this subset"]],
});

// ---------------------------------------------------------------- Pony
// actor Main / new create(env: Env) => env.out.print(...) / fun name(a: I64): I64 => expr
// Indentation is grammar here, so lift uses the python-mode lexer.
function ponyLift(source: string) {
  const losses = new Losses();
  scanT2(source, "pony", losses, [
    [/\b(iso|trn)\b/, "capability", "iso/trn reference capabilities are native-only"],
    [/\brecover\b|\bconsume\b/, "recover", "recover/consume are native-only"],
    [/\btry\b/, "try", "try/partial functions are native-only in this subset"],
    [/\bmatch\b/, "match", "match is native-only in this subset"],
  ]);
  const toks = lex(stripComments(source, ["//"], [["/*", "*/"]]), { python: true })
    .filter((t) => t.kind !== "comment");
  const p = new Parser(toks, "pony");
  p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false }, None: { kind: "null" } };
  p.opMap = { and: "&&", or: "||" };
  const decls: Decl[] = [];
  const skipNL = () => { while (p.peek().kind === "newline") p.pos++; };
  const parseParams = (): Param[] => {
    p.expect("(");
    const params: Param[] = [];
    while (!p.is(")") && !p.eof()) {
      const name = p.ident();
      let type: Type | undefined;
      if (p.match(":")) type = parseType(p);
      params.push({ name, type });
      if (!p.match(",")) break;
    }
    p.expect(")");
    return params;
  };
  function parseBlock(): Stmt[] {
    skipNL();
    if (p.peek().kind !== "indent") { const s = parseStmt(); return s ? [s] : []; }
    p.next();
    const body: Stmt[] = [];
    for (;;) {
      skipNL();
      if (p.peek().kind === "dedent" || p.eof()) { p.pos++; break; }
      const s = parseStmt();
      if (s) body.push(s);
    }
    return body;
  }
  function parseStmt(): Stmt | null {
    skipNL();
    if (p.eof() || p.peek().kind === "dedent") return null;
    const v = p.peek().value;
    if (v === "let" || v === "var") {
      p.next();
      const name = p.ident();
      let type: Type | undefined;
      if (p.match(":")) type = parseType(p);
      let init: Expr | undefined;
      if (p.match("=")) init = p.parseExpr();
      skipNL();
      return { kind: "let", name, type, mutable: v === "var", init };
    }
    if (v === "return") { p.next(); const value = p.parseExpr(); skipNL(); return { kind: "return", value }; }
    if (v === "if") {
      p.next();
      const condE = p.parseExpr();
      p.expect("then");
      const then = parseBlock();
      let els: Stmt[] | undefined;
      skipNL();
      if (p.match("elseif")) {
        const c2 = p.parseExpr(); p.expect("then");
        const t2 = parseBlock();
        let e2: Stmt[] | undefined;
        skipNL();
        if (p.match("else")) e2 = parseBlock();
        skipNL(); p.expect("end");
        els = [{ kind: "if", cond: c2, then: t2, else: e2 }];
        return { kind: "if", cond: condE, then, else: els };
      }
      if (p.match("else")) els = parseBlock();
      skipNL(); p.expect("end");
      return { kind: "if", cond: condE, then, else: els };
    }
    if (v === "while") {
      p.next();
      const condE = p.parseExpr();
      p.expect("do");
      const body = parseBlock();
      skipNL();
      if (p.match("else")) parseBlock();
      skipNL(); p.expect("end");
      return { kind: "while", cond: condE, body };
    }
    if (v === "for") {
      p.next();
      const name = p.ident();
      p.expect("in");
      const iter = p.parseExpr();
      p.expect("do");
      const body = parseBlock();
      skipNL(); p.expect("end");
      return { kind: "forEach", name, iter, body };
    }
    if (v === "break" || v === "continue") { p.next(); skipNL(); return { kind: v }; }
    const s = exprOrAssign(p);
    skipNL();
    return s;
  }
  const parseMethod = (isCreate: boolean): Decl => {
    const name = p.ident();
    const params = parseParams();
    let ret: Type | undefined;
    if (p.match(":")) ret = parseType(p);
    if (p.match("?")) losses.t2("pony/partial", "partial (?) functions are native-only");
    p.expect("=>");
    let body = parseBlock();
    // drop the synthetic _env field assignment emit adds
    body = body.filter((s) => !(s.kind === "assign" && s.target.kind === "name" && s.target.name === "_env"));
    if (ret && ret.kind !== "void" && body.length && body[body.length - 1]!.kind === "expr")
      body[body.length - 1] = { kind: "return", value: (body[body.length - 1] as Extract<Stmt, { kind: "expr" }>).expr };
    if (isCreate) return { kind: "fn", name: "main", params: [], body };
    return { kind: "fn", name, params, ret, body };
  };
  skipNL();
  while (!p.eof()) {
    skipNL();
    if (p.eof()) break;
    const v = p.peek().value;
    if (v === "use") { p.next(); const src = p.peek().kind === "str" ? p.next().value : p.ident(); skipNL(); decls.push({ kind: "import", source: src }); continue; }
    if (["actor", "class", "trait", "interface", "primitive"].includes(v)) {
      p.next(); p.ident(); skipNL();
      if (p.peek().kind === "indent") p.next();
      for (;;) {
        skipNL();
        if (p.peek().kind === "dedent" || p.eof()) { p.pos++; break; }
        const w = p.peek().value;
        if (w === "new") { p.next(); decls.push(parseMethod(true)); }
        else if (w === "fun" || w === "be") {
          if (w === "be") losses.t1("pony/behaviour", "be (async behaviour) lowered to a plain fn");
          p.next();
          if (["ref", "val", "box", "tag"].includes(p.peek().value)) p.next();
          decls.push(parseMethod(false));
        } else if (w === "let" || w === "var") {
          const s = parseStmt();
          if (s?.kind === "let" && s.name !== "_env" && s.init)
            decls.push({ kind: "const", name: s.name, type: s.type, value: s.init });
          else if (s?.kind === "let" && s.name !== "_env")
            losses.t1("pony/field", `field ${s.name} without initializer dropped (no IR field decl outside struct)`);
        } else throw new Error(`pony: unexpected "${w}" line ${p.peek().span.line}`);
      }
      continue;
    }
    if (v === "type") { p.next(); const name = p.ident(); p.expect("is"); const t = parseType(p); skipNL(); decls.push({ kind: "alias", name, type: t }); continue; }
    const s = parseStmt();
    if (s) pushMain(decls, s);
  }
  return { module: renameCalls({ decls }, { "env.out.print": "print", "_env.out.print": "print" }), losses };
}
function ponyEmit(module: Module) {
  const losses = new Losses();
  emitGate(module, "pony", losses, { lambda: false });
  const { main, rest } = splitEntry(module);
  const needEnv = hasPrint(module);
  if (needEnv && !main) losses.t2("pony/env", "print needs an Env from actor create; no main/create in module");
  const expr = makeExpr({ print: "_env.out.print", nullLit: "None" });
  const type = (t?: Type): string => {
    if (!t) return "I64";
    switch (t.kind) {
      case "int": return "I64"; case "float": return "F64"; case "bool": return "Bool";
      case "string": return "String"; case "void": return "None"; case "any": return "Any";
      case "array": return `Array[${type(t.of)}]`; case "option": return `(${type(t.of)} | None)`;
      case "map": return `Map[${type(t.key)}, ${type(t.value)}]`;
      case "named": return t.name; case "fn": return "Any";
    }
  };
  const exprSel = (e: Expr): string => {
    if (e.kind === "call" && flattenName(e.callee) === "print")
      return `(${e.args.map(exprSel).join(", ")}) ${lang === "self" ? "printLine" : "printString"}`;
    if (e.kind === "call" && e.args.length === 2) {
      const flat = flattenName(e.callee) ?? "fn";
      const m = flat.match(/^([a-z]+)([A-Z][a-z]+)$/);
      return m ? `${m[1]}: ${exprSel(e.args[0]!)} ${lang === "self" ? m[2] : m[2]![0]!.toLowerCase() + m[2]!.slice(1)}: ${exprSel(e.args[1]!)}`
        : `${flat}: ${exprSel(e.args[0]!)} ${secondWord}: ${exprSel(e.args[1]!)}`;
    }
    if (e.kind === "call" && e.args.length === 1)
      return `${flattenName(e.callee) ?? expr(e.callee)}: ${exprSel(e.args[0]!)}`;
    return expr(e);
  };
  const stmt = (s: Stmt, last: boolean): string => {
    switch (s.kind) {
      case "let": return `${s.mutable ? "var" : "let"} ${s.name}${s.type ? `: ${type(s.type)}` : ""}${s.init ? ` = ${expr(s.init)}` : ""}`;
      case "assign": return `${expr(s.target)} ${s.op} ${expr(s.value)}`;
      case "return": return last && s.value ? expr(s.value) : `return${s.value ? " " + expr(s.value) : ""}`;
      case "expr": return expr(s.expr);
      case "if": return `if ${expr(s.cond)} then\n${indent(body(s.then))}${s.else ? `\nelse\n${indent(body(s.else))}` : ""}\nend`;
      case "while": return `while ${expr(s.cond)} do\n${indent(body(s.body))}\nend`;
      case "forRange": return `for ${s.name} in Range[${type(T.int)}](${expr(s.from)}, ${s.inclusive ? `${expr(s.to)} + 1` : expr(s.to)}) do\n${indent(body(s.body))}\nend`;
      case "forEach": return `for ${s.name} in ${expr(s.iter)}.values() do\n${indent(body(s.body))}\nend`;
      case "forC": losses.t2("pony/for-c", "C-style for has no Pony form; use while"); return "// slop T2 pony/for-c";
      case "break": return "break";
      case "continue": return "continue";
      case "comment": return `// ${s.text}`;
      case "native": return `// slop T2 native ${s.lang}`;
    }
  };
  const body = (ss: Stmt[]) => ss.map((s, i) => stmt(s, i === ss.length - 1)).join("\n");
  const members: string[] = [];
  if (needEnv && main) members.push("let _env: Env");
  for (const d of rest) {
    if (d.kind === "fn")
      members.push(`fun ${d.name}(${d.params.map((prm) => `${prm.name}: ${type(prm.type)}`).join(", ")})${d.ret && d.ret.kind !== "void" ? `: ${type(d.ret)}` : ""} =>\n${indent(body(d.body))}`);
    else if (d.kind === "const") members.push(`let ${d.name}: ${type(d.type ?? inferKind(d.value))} = ${expr(d.value)}`);
    else if (d.kind === "struct") { losses.t1("pony/struct", "struct emitted as class with fields"); members.push(`class ${d.name}\n${indent(d.fields.map((f) => `var ${f.name}: ${type(f.type)}`).join("\n"))}`); }
    else if (d.kind === "enum") { losses.t1("pony/enum", "enum emitted as primitive types"); members.push(d.variants.map((v) => `primitive ${v}`).join("\n")); }
    else if (d.kind === "import") members.push(`use "${d.source}"`);
    else if (d.kind === "alias") members.push(`type ${d.name} is ${type(d.type)}`);
    else if (d.kind === "comment") members.push(`// ${d.text}`);
    else { losses.t2(`pony/${d.kind}`, `${d.kind} decl has no Pony form`); members.push(`// slop T2 pony/${d.kind}`); }
  }
  if (main)
    members.push(`new create(env: Env) =>\n${indent((needEnv ? "_env = env\n" : "") + body(main.body))}`);
  const inActor = members.filter((m) => !m.startsWith("use ") && !m.startsWith("class ") && !m.startsWith("primitive ") && !m.startsWith("type "));
  const outside = members.filter((m) => !inActor.includes(m));
  const code = [...outside, `actor Main\n${indent(inActor.join("\n"))}`].join("\n\n") + "\n";
  return { code, losses };
}
export const pony = define({
  id: "lang/pony", name: "Pony", extensions: ["pony"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "option", string: "utf8", async: "goroutine", memory: "gc" }),
  liftCalls: { "env.out.print": "print" }, emitCalls: { print: "_env.out.print" },
  lift: ponyLift, emit: ponyEmit,
});

// ---------------------------------------------------------------- indent family
// Mojo / Starlark: Python-shaped. Lift normalises to Python and reuses its
// lift (T1 reported); emit is an indent template over IR.
type IndentCfg = {
  id: string; name: string; extensions: string[]; semantics: Semantics;
  entry: "main" | "top"; typed: boolean; types: Record<string, string>;
  varKw?: string; noWhile?: boolean; t2: T2Pat[];
  normalize: (src: string, losses: Losses) => string;
};
function indentEmit(cfg: IndentCfg, module: Module) {
  const losses = new Losses();
  emitGate(module, cfg.id, losses, { lambda: true });
  if (cfg.noWhile) {
    const scan = (ss: Stmt[]) => ss.forEach((s) => {
      if (s.kind === "while" || s.kind === "forC") losses.t2(`${cfg.id}/while`, `${cfg.name} has no while loop (termination guarantee)`);
      if (s.kind === "if") { scan(s.then); if (s.else) scan(s.else); }
      if ("body" in s && Array.isArray(s.body)) scan(s.body);
    });
    for (const d of module.decls) if (d.kind === "fn") scan(d.body);
  }
  const expr = makeExpr({
    print: "print", nullLit: cfg.id === "starlark" ? "None" : "None",
    lambda: (e, s) => `lambda ${e.params.map((p) => p.name).join(", ")}: ${Array.isArray(e.body) ? "None" : s(e.body)}`,
  });
  const type = (t?: Type): string => {
    if (!t) return cfg.types.any ?? "Any";
    switch (t.kind) {
      case "array": return `List[${type(t.of)}]`;
      case "map": return `Dict[${type(t.key)}, ${type(t.value)}]`;
      case "option": return `Optional[${type(t.of)}]`;
      case "named": return t.name;
      case "fn": return cfg.types.any ?? "Any";
      default: return cfg.types[t.kind] ?? t.kind;
    }
  };
  const stmt = (s: Stmt): string => {
    switch (s.kind) {
      case "let": return `${cfg.varKw && s.mutable ? cfg.varKw + " " : ""}${s.name}${cfg.typed && s.type ? `: ${type(s.type)}` : ""} = ${s.init ? expr(s.init) : "None"}`;
      case "assign": return `${expr(s.target)} ${s.op} ${expr(s.value)}`;
      case "return": return `return${s.value ? " " + expr(s.value) : ""}`;
      case "expr": return expr(s.expr);
      case "if": return `if ${expr(s.cond)}:\n${indent(body(s.then))}${s.else ? `\nelse:\n${indent(body(s.else))}` : ""}`;
      case "while": return `while ${expr(s.cond)}:\n${indent(body(s.body))}`;
      case "forRange": return `for ${s.name} in range(${expr(s.from)}, ${s.inclusive ? `${expr(s.to)} + 1` : expr(s.to)}):\n${indent(body(s.body))}`;
      case "forEach": return `for ${s.name} in ${expr(s.iter)}:\n${indent(body(s.body))}`;
      case "forC": losses.t2(`${cfg.id}/for-c`, "C-style for has no form here"); return "# slop T2 for-c";
      case "break": return "break";
      case "continue": return "continue";
      case "comment": return `# ${s.text}`;
      case "native": return `# slop T2 native ${s.lang}`;
    }
  };
  const body = (ss: Stmt[]) => ss.length ? ss.map(stmt).join("\n") : "pass";
  const { main, rest } = splitEntry(module);
  const out: string[] = [];
  for (const d of rest) {
    if (d.kind === "fn")
      out.push(`def ${d.name}(${d.params.map((prm) => `${prm.name}${cfg.typed && prm.type ? `: ${type(prm.type)}` : ""}${prm.default ? ` = ${expr(prm.default)}` : ""}`).join(", ")})${cfg.typed && d.ret ? ` -> ${type(d.ret)}` : ""}:\n${indent(body(d.body))}`);
    else if (d.kind === "const") out.push(`${d.name} = ${expr(d.value)}`);
    else if (d.kind === "struct") { losses.t1(`${cfg.id}/struct`, "struct emitted as class with fields"); out.push(`class ${d.name}:\n${indent(d.fields.map((f) => `${cfg.varKw ? cfg.varKw + " " : ""}${f.name}${cfg.typed ? `: ${type(f.type)}` : ""}`).join("\n") || "pass")}`); }
    else if (d.kind === "enum") out.push(d.variants.map((v, i) => `${v} = ${i}`).join("\n"));
    else if (d.kind === "import") out.push(cfg.id === "starlark" ? `load("${d.source}", ${d.names?.map((n) => JSON.stringify(n)).join(", ") ?? '"_"'})` : `from ${d.source} import ${d.names?.join(", ") ?? "*"}`);
    else if (d.kind === "alias") out.push(`${d.name} = ${type(d.type)}`);
    else if (d.kind === "comment") out.push(`# ${d.text}`);
    else { losses.t2(`${cfg.id}/${d.kind}`, `${d.kind} decl has no form here`); out.push(`# slop T2 ${cfg.id}/${d.kind}`); }
  }
  if (main) {
    if (cfg.entry === "top") out.push(body(main.body));
    else out.push(`def main():\n${indent(body(main.body))}`);
  }
  return { code: out.join("\n\n") + "\n", losses };
}
function indentPreset(cfg: IndentCfg): LanguagePreset {
  return define({
    id: `lang/${cfg.id}`, name: cfg.name, extensions: cfg.extensions, semantics: cfg.semantics,
    lift(source) {
      const losses = new Losses();
      scanT2(source, cfg.id, losses, cfg.t2);
      losses.t1(`${cfg.id}/python-shape`, `${cfg.name} lift normalises to Python shape and reuses the Python lift`);
      const r = getPreset("python").lift(cfg.normalize(source, losses));
      losses.merge(r.losses);
      return { module: r.module, losses };
    },
    emit: (m) => indentEmit(cfg, m), t2: cfg.t2,
  });
}
export const mojo = indentPreset({
  id: "mojo", name: "Mojo", extensions: ["mojo", "🔥"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "none", string: "utf8", async: "none", memory: "ownership" }),
  entry: "main", typed: true, varKw: "var",
  types: { int: "Int", float: "Float64", bool: "Bool", string: "String", void: "None", any: "AnyType" },
  normalize: (src, losses) => {
    if (/^\s*let\s/m.test(stripStrings(src)))
      losses.t1("mojo/let", "let (immutable) lowered to a plain binding; mutability not preserved");
    return src
      .replace(/^(\s*)fn\s+/gm, "$1def ")
      .replace(/^(\s*)(?:var|let)\s+/gm, "$1")
      .replace(/\braises\b/g, "")
      .replace(/\bInt64\b/g, "Int").replace(/\bFloat64\b/g, "Float64");
  },
  t2: [[/^\s*struct\s/m, "struct", "Mojo structs (value semantics) are native-only in this subset"],
       [/\btrait\b/, "trait", "traits are native-only"],
       [/\bcomptime\b|\bparameter\b/, "comptime", "comptime/parameters are native-only"],
       [/\bowned\b|\bborrowed\b|\binout\b/, "ownership", "argument ownership conventions are native-only"]],
});
export const starlark = indentPreset({
  id: "starlark", name: "Starlark", extensions: ["star"],
  semantics: sem({ intOverflow: "bigint", division: "floor", truthiness: "python", null: "none", string: "utf8", async: "none", memory: "gc" }),
  entry: "top", typed: false, noWhile: true,
  types: { int: "int", float: "float", bool: "bool", string: "string", void: "None", any: "Any" },
  normalize: (src, losses) => src.replace(
    /load\(\s*"([^"]+)"\s*((?:,\s*"[^"]+")*)\s*\)/g,
    (_m, mod: string, names: string) => {
      losses.t1("starlark/load", "load() lowered to an import decl");
      const ns = [...names.matchAll(/"([^"]+)"/g)].map((x) => x[1]);
      return `from ${mod.replace(/[^A-Za-z0-9_]/g, "_")} import ${ns.join(", ") || "_"}`;
    }),
  t2: [[/^\s*while\b/m, "while", "Starlark has no while loop (termination guarantee)"],
       [/^\s*import\b/m, "import", "Starlark has no import; use load()"],
       [/\bclass\s/, "class", "Starlark has no classes"]],
});

// ---------------------------------------------------------------- Bazel BUILD
// Rule calls with kwargs: cc_binary(name = "app", srcs = ["main.cc"]).
// Lifted as call(name, {kwargs}) top-level; emit reconstructs the rule call.
function bazelLift(source: string) {
  const losses = new Losses();
  scanT2(source, "bazel", losses, [
    [/\bglob\s*\(/, "glob", "glob() is native-only (filesystem effect at load time)"],
    [/\bselect\s*\(/, "select", "select() configuration is native-only"],
  ]);
  const p = makeParser(source, "bazel", { lineComments: ["#"] });
  p.keywords = { True: { kind: "bool", value: true }, False: { kind: "bool", value: false }, None: { kind: "null" } };
  const decls: Decl[] = [];
  while (!p.eof()) {
    p.skipSemis();
    if (p.eof()) break;
    const name = p.ident();
    if (name === "load") {
      p.expect("(");
      const mod = p.next().value;
      const names: string[] = [];
      while (p.match(",")) { if (p.peek().kind === "str") names.push(p.next().value); else break; }
      p.expect(")");
      losses.t1("bazel/load", "load() lowered to an import decl");
      decls.push({ kind: "import", source: mod, names });
      continue;
    }
    if (p.match("=")) { // plain assignment in BUILD (rare) / .bzl value
      const value = p.parseExpr();
      decls.push({ kind: "const", name, value });
      continue;
    }
    p.expect("(");
    const entries: { key: Expr; value: Expr }[] = [];
    const positional: Expr[] = [];
    while (!p.is(")") && !p.eof()) {
      if (p.peek().kind === "ident" && p.peek(1).value === "=") {
        const key = p.next().value; p.expect("=");
        entries.push({ key: { kind: "string", value: key }, value: p.parseExpr() });
      } else positional.push(p.parseExpr());
      if (!p.match(",")) break;
    }
    p.expect(")");
    const args: Expr[] = [...positional, ...(entries.length ? [{ kind: "map", entries } as Expr] : [])];
    pushMain(decls, { kind: "expr", expr: { kind: "call", callee: { kind: "name", name }, args } });
  }
  return { module: { decls }, losses };
}
function bazelEmit(module: Module) {
  const losses = new Losses();
  emitGate(module, "bazel", losses, { fnBody: false, fnBodyExemptMain: true, print: false, loop: false, lambda: false });
  const expr = makeExpr({ trueLit: "True", falseLit: "False", nullLit: "None" });
  const out: string[] = [];
  for (const d of module.decls) {
    if (d.kind === "import") out.push(`load("${d.source}"${d.names?.length ? ", " + d.names.map((n) => JSON.stringify(n)).join(", ") : ""})`);
    else if (d.kind === "const") out.push(`${d.name} = ${expr(d.value)}`);
    else if (d.kind === "fn" && d.name === "_main") {
      for (const s of d.body) {
        if (s.kind === "expr" && s.expr.kind === "call") {
          const callee = flattenName(s.expr.callee) ?? "rule";
          const parts: string[] = [];
          for (const a of s.expr.args) {
            if (a.kind === "map")
              for (const en of a.entries)
                parts.push(`${en.key.kind === "string" ? en.key.value : expr(en.key)} = ${expr(en.value)}`);
            else parts.push(expr(a));
          }
          out.push(`${callee}(\n${indent(parts.join(",\n"))},\n)`);
        } else { losses.t2("bazel/statement", "only rule calls exist in a BUILD file"); out.push("# slop T2 bazel/statement"); }
      }
    } else if (d.kind === "comment") out.push(`# ${d.text}`);
    else if (d.kind !== "fn") { losses.t2(`bazel/${d.kind}`, `${d.kind} decl has no BUILD form`); out.push(`# slop T2 bazel/${d.kind}`); }
  }
  return { code: out.join("\n\n") + "\n", losses };
}
export const bazel = define({
  id: "lang/bazel", name: "Bazel BUILD", extensions: ["bazel"],
  semantics: sem({ intOverflow: "bigint", division: "floor", truthiness: "python", null: "none", string: "utf8", async: "none", memory: "gc" }),
  lift: bazelLift, emit: bazelEmit,
});

// ---------------------------------------------------------------- ClojureScript
// Same core language as Clojure; JS interop is the native-only part.
export const clojurescript = define({
  id: "lang/clojurescript", name: "ClojureScript", extensions: ["cljs"],
  semantics: sem({ intOverflow: "float53", division: "float", truthiness: "python", null: "nil", string: "utf16", async: "promise", memory: "gc" }),
  lift(source) {
    const losses = new Losses();
    scanT2(source, "clojurescript", losses, [
      [/\bjs\//, "js-interop", "js/ host interop is native-only"],
      [/\.-\w|\.\w+\s/, "host-member", "host member access (.-x / .method) is native-only in this subset"],
      [/\bgoog\//, "goog", "Google Closure library access is native-only"],
      [/\(set!\s/, "set", "set! mutation is native-only"],
    ]);
    const r = getPreset("clojure").lift(source);
    losses.merge(r.losses);
    return { module: r.module, losses };
  },
  emit(module) {
    const r = getPreset("clojure").emit(module);
    r.losses.t1("clojurescript/host", "emitted via the Clojure preset; host is JavaScript, numbers are float53");
    return r;
  },
});

// ---------------------------------------------------------------- functional
// Roc / Unison / Futhark / Dhall: name params = expr, juxtaposition calls,
// if-then-else expressions. Shared application-expression parser.
const APP_STOPS = new Set(["then", "else", "do", "in", "let", "where", "of"]);
function appExpr(p: Parser, opts: { lambda?: (p: Parser) => Expr | null } = {}): Expr {
  const parseIf = (): Expr => {
    if (p.is("if")) {
      p.next();
      const condE = appExpr(p, opts);
      p.expect("then");
      const thenE = appExpr(p, opts);
      p.expect("else");
      const elseE = appExpr(p, opts);
      return {
        kind: "call", callee: { kind: "name", name: "__if" }, args: [condE, thenE, elseE],
      };
    }
    return parseOr();
  };
  const bin = (next: () => Expr, ops: string[]): Expr => {
    let l = next();
    for (;;) {
      const raw = p.peek().value;
      const op = p.opMap[raw] ?? raw;
      if (!ops.includes(op) || !(ops.includes(raw) || raw in p.opMap)) return l;
      p.next();
      l = { kind: "binary", op, left: l, right: next() };
    }
  };
  const parseOr = () => bin(parseAnd, ["||"]);
  const parseAnd = () => bin(parseCmp, ["&&"]);
  const parseCmp = () => bin(parseAdd, ["==", "!=", "<", "<=", ">", ">="]);
  const parseAdd = () => bin(parseMul, ["+", "-", "++"]);
  const parseMul = () => bin(parseApp, ["*", "/", "%", "//"]);
  const atomStart = () => {
    const t = p.peek();
    if (t.kind === "num" || t.kind === "str") return true;
    if (["(", "[", "{"].includes(t.value)) return true;
    if (t.kind === "ident" && !APP_STOPS.has(t.value)) return true;
    return false;
  };
  const parseApp = (): Expr => {
    let e = parseAtom();
    while (atomStart() && (e.kind === "name" || e.kind === "member" || e.kind === "call")) {
      const arg = parseAtom();
      e = e.kind === "call" ? { ...e, args: [...e.args, arg] }
        : { kind: "call", callee: e, args: [arg] };
    }
    return e;
  };
  const parseAtom = (): Expr => {
    if (opts.lambda) { const l = opts.lambda(p); if (l) return l; }
    if (p.is("if")) return parseIf();
    if (p.is("-") || p.is("!") || p.is("not")) {
      const op = p.next().value;
      return { kind: "unary", op: op === "not" ? "!" : op, expr: parseAtom() };
    }
    if (p.match("(")) { const e = appExpr(p, opts); p.expect(")"); return e; }
    if (p.match("[")) {
      const items: Expr[] = [];
      while (!p.is("]") && !p.eof()) { items.push(appExpr(p, opts)); if (!p.match(",")) break; }
      p.expect("]");
      return { kind: "array", items };
    }
    if (p.match("{")) {
      const entries: { key: Expr; value: Expr }[] = [];
      while (!p.is("}") && !p.eof()) {
        const key = p.peek().kind === "ident" ? p.next().value : String(p.next().value);
        if (!p.match(":") && !p.match("=")) throw new Error(`expected : or = in record, got "${p.peek().value}"`);
        entries.push({ key: { kind: "string", value: key }, value: appExpr(p, opts) });
        if (!p.match(",")) break;
      }
      p.expect("}");
      return { kind: "map", entries };
    }
    let e = p.parsePrimary();
    for (;;) {
      if (p.match(".")) e = { kind: "member", object: e, name: p.ident() };
      else if (p.is("[") && p.peek(1).kind !== "eof" && e.kind !== "array") {
        // index only when directly adjacent in source is unknowable here;
        // list literal argument is more common in these languages: stop.
        break;
      } else break;
    }
    return e;
  };
  return parseIf();
}
/** __if(c,a,b) call -> if statement / if expression rendering helpers. */
const isIfCall = (e: Expr): e is Extract<Expr, { kind: "call" }> =>
  e.kind === "call" && flattenName(e.callee) === "__if";
function ifCallToStmt(e: Expr): Stmt {
  const c = e as Extract<Expr, { kind: "call" }>;
  return {
    kind: "if", cond: c.args[0]!,
    then: [{ kind: "return", value: c.args[1]! }],
    else: [{ kind: "return", value: c.args[2]! }],
  };
}
function funcExpr(cfg: { print?: string; ifStyle: string; appStyle?: boolean; strFn?: string; printStrWrap?: boolean }) {
  const self = (e: Expr): string => {
    if (isIfCall(e))
      return `(if ${self(e.args[0]!)} then ${self(e.args[1]!)} else ${self(e.args[2]!)})`;
    if (cfg.appStyle && e.kind === "call") {
      const flat = flattenName(e.callee);
      if (flat === "print" && cfg.print)
        return `${cfg.print} ${e.args.map((a) => cfg.printStrWrap && cfg.strFn && a.kind !== "string" ? `(${cfg.strFn} (${self(a)}))` : a.kind === "string" || a.kind === "name" || a.kind === "int" ? self(a) : `(${self(a)})`).join(" ")}`;
      if (flat === "str" && cfg.strFn) return `${cfg.strFn} (${e.args.map(self).join(" ")})`;
      const callee = self(e.callee);
      return `${callee} ${e.args.map((a) => ["name", "int", "float", "string", "bool"].includes(a.kind) ? self(a) : `(${self(a)})`).join(" ")}`;
    }
    return makeExpr({
      print: cfg.print,
      lambda: (l, s) => `|${l.params.map((prm) => prm.name).join(", ")}| ${Array.isArray(l.body) ? "0" : s(l.body)}`,
    })(e);
  };
  return self;
}
/** Body stmts -> functional body lines; if-stmt with returns becomes if-expr. */
function funcBody(ss: Stmt[], expr: (e: Expr) => string, lang: string, losses: Losses): string[] {
  const lines: string[] = [];
  for (const s of ss) {
    if (s.kind === "let") lines.push(`${s.name} = ${s.init ? expr(s.init) : "0"}`);
    else if (s.kind === "assign" && s.target.kind === "name" && s.op === "=")
      lines.push(`${s.target.name} = ${expr(s.value)}`);
    else if (s.kind === "return") lines.push(s.value ? expr(s.value) : "()");
    else if (s.kind === "expr") lines.push(expr(s.expr));
    else if (s.kind === "if" && s.else &&
      s.then.length === 1 && s.then[0]!.kind === "return" &&
      s.else.length === 1 && s.else[0]!.kind === "return")
      lines.push(`if ${expr(s.cond)} then ${expr((s.then[0] as Extract<Stmt, { kind: "return" }>).value!)} else ${expr((s.else[0] as Extract<Stmt, { kind: "return" }>).value!)}`);
    else if (s.kind === "comment") lines.push(`# ${s.text}`);
    else { losses.t2(`${lang}/statement`, `${s.kind} statement has no functional form in this subset`); lines.push(`# slop T2 ${lang}/statement`); }
  }
  return lines;
}
function appParser(src: string, lang: string, opts: ParserOpts = {}): Parser {
  const p = makeParser(src, lang, opts);
  p.opMap = { and: "&&", or: "||", "++": "+", ...opts.opMap };
  return p;
}
function exprAppFromString(s: string, lang: string, opts: ParserOpts = {}): Expr {
  const p = appParser(s, lang, opts);
  const e = appExpr(p);
  if (!p.eof()) throw new Error(`${lang}: trailing "${p.peek().value}" in "${s}"`);
  return e;
}
/** Drop a str/toText wrapper around a print argument (T1). */
function unwrapPrintStr(module: Module, lang: string, losses: Losses) {
  walkModule(module, (e) => {
    if (e.kind === "call" && flattenName(e.callee) === "print" && e.args.length === 1) {
      const a = e.args[0]!;
      if (a.kind === "call" && ["str", "Num.toStr", "Nat.toText", "Int.toText", "Text.show", "Natural.show"].includes(flattenName(a.callee) ?? "")) {
        losses.t1(`${lang}/print-str`, "explicit to-string around print argument dropped");
        e.args = a.args;
      }
    }
  });
}

// Roc
function rocLift(source: string) {
  const losses = new Losses();
  scanT2(source, "roc", losses, [
    [/\bwhen\b/, "when", "when pattern matching is native-only in this subset"],
    [/\bTask\b|\bEffect\b/, "effect", "Task/Effect values are native-only"],
    [/\bexpect\b/, "expect", "expect tests are native-only"],
  ]);
  const decls: Decl[] = [];
  const lines = source.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    i++;
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (/^app\b/.test(line)) { losses.t1("roc/app-header", "app/platform header dropped; emit regenerates a minimal one"); continue; }
    if (/^import\s/.test(line)) { decls.push({ kind: "import", source: line.replace(/^import\s+/, "").trim() }); continue; }
    const m = line.match(/^([A-Za-z_][\w]*)\s*(?::\s*(.+))?=\s*(.*)$/);
    if (!m) throw new Error(`roc: unexpected line "${line.trim()}"`);
    const [, name, , rest] = m as unknown as [string, string, string | undefined, string];
    const bodyLines: string[] = [];
    while (i < lines.length && /^\s+\S/.test(lines[i]!)) { bodyLines.push(lines[i]!.trim()); i++; }
    const parseBody = (first: string): Stmt[] => {
      const stmts: Stmt[] = [];
      const all = [first, ...bodyLines].filter(Boolean);
      all.forEach((l, idx) => {
        const bind = l.match(/^([a-z_][\w]*)\s*=\s*(.+)$/);
        if (bind && idx < all.length - 1)
          stmts.push({ kind: "let", name: bind[1]!, mutable: false, init: exprAppFromString(bind[2]!, "roc") });
        else {
          const e = exprAppFromString(l, "roc");
          stmts.push(isIfCall(e) ? ifCallToStmt(e) : { kind: "return", value: e });
        }
      });
      return stmts;
    };
    const lam = rest.match(/^\|([^|]*)\|\s*(.*)$/);
    if (lam) {
      const params = lam[1]!.split(",").map((s) => s.trim()).filter(Boolean).map((n) => ({ name: n }));
      decls.push({ kind: "fn", name, params, body: parseBody(lam[2]!) });
    } else if (name === "main") {
      const stmts = parseBody(rest).map((s) =>
        s.kind === "return" && s.value ? { kind: "expr", expr: s.value } as Stmt : s);
      decls.push({ kind: "fn", name: "_main", params: [], body: stmts });
    } else if (bodyLines.length) {
      decls.push({ kind: "fn", name, params: [], body: parseBody(rest) });
    } else {
      decls.push({ kind: "const", name, value: exprAppFromString(rest, "roc") });
    }
  }
  const module = renameCalls({ decls }, { "Stdout.line": "print", "Num.toStr": "str" });
  // Stdout.line! lexes as member + ! ; the ! was dropped by app parser? No:
  // it would be trailing. Normalise before parse instead (see below).
  unwrapPrintStr(module, "roc", losses);
  return { module, losses };
}
export const roc = define({
  id: "lang/roc", name: "Roc", extensions: ["roc"],
  semantics: sem({ intOverflow: "panic", division: "trunc", truthiness: "strict-bool", null: "option", string: "utf8", async: "future", memory: "rc" }),
  t2: [[/\bwhen\b/, "when", "when pattern matching is native-only in this subset"]],
  lift: (s) => rocLift(s.replace(/Stdout\.line!/g, "Stdout.line")),
  emit(module) {
    const losses = new Losses();
    emitGate(module, "roc", losses, { loop: false, breakContinue: false });
    const expr = funcExpr({ print: "Stdout.line!", ifStyle: "if", appStyle: true, strFn: "Num.toStr", printStrWrap: true });
    const { main, rest } = splitEntry(module);
    const out: string[] = ['app [main] { pf: platform "https://github.com/roc-lang/basic-cli/releases/download/0.19.0/Hj-J_zxz7V9YurCSTFcFdu6cQJie4guzsPMUi5kBYUk.tar.br" }', "import Stdout"];
    for (const d of rest) {
      if (d.kind === "fn") {
        const lines = funcBody(d.body, expr, "roc", losses);
        out.push(lines.length === 1
          ? `${d.name} = |${d.params.map((p) => p.name).join(", ")}| ${lines[0]}`
          : `${d.name} = |${d.params.map((p) => p.name).join(", ")}|\n${indent(lines.join("\n"))}`);
      } else if (d.kind === "const") out.push(`${d.name} = ${expr(d.value)}`);
      else if (d.kind === "import") { if (d.source !== "Stdout") out.push(`import ${d.source}`); }
      else if (d.kind === "struct") { losses.t1("roc/struct", "struct emitted as a record alias"); out.push(`${d.name} : { ${d.fields.map((f) => `${f.name} : ${f.type?.kind === "string" ? "Str" : "I64"}`).join(", ")} }`); }
      else if (d.kind === "enum") { losses.t1("roc/enum", "enum emitted as a tag union alias"); out.push(`${d.name} : [${d.variants.join(", ")}]`); }
      else if (d.kind === "comment") out.push(`# ${d.text}`);
      else { losses.t2(`roc/${d.kind}`, `${d.kind} decl has no Roc form`); out.push(`# slop T2 roc/${d.kind}`); }
    }
    if (main) {
      const lines = funcBody(main.body.map((s) => s.kind === "return" ? { kind: "expr", expr: s.value ?? { kind: "null" } } as Stmt : s), expr, "roc", losses);
      out.push(lines.length === 1 ? `main = ${lines[0]}` : `main =\n${indent(lines.join("\n"))}`);
    }
    return { code: out.join("\n\n") + "\n", losses };
  },
});

// Unison
function unisonLift(source: string) {
  const losses = new Losses();
  scanT2(source, "unison", losses, [
    [/\bability\b|\bhandler\b/, "ability", "abilities/handlers are native-only"],
    [/\bmatch\b/, "match", "match is native-only in this subset"],
    [/\bunique\b/, "unique-type", "unique types are native-only"],
  ]);
  const decls: Decl[] = [];
  const sigs = new Map<string, Type[]>();
  const lines = source.split("\n");
  let i = 0;
  const typeOf = (s: string): Type =>
    ({ Nat: T.int, Int: T.int, Float: T.float, Text: T.string, Boolean: T.bool } as Record<string, Type>)[s.trim()] ?? T.named(s.trim());
  while (i < lines.length) {
    const line = lines[i]!; i++;
    if (!line.trim() || line.trim().startsWith("--")) continue;
    const sig = line.match(/^([A-Za-z_][\w.]*)\s*:\s*(.+)$/);
    if (sig && !line.includes("=")) {
      const parts = sig[2]!.split("->").map((s) => s.trim());
      sigs.set(sig[1]!, parts.map(typeOf));
      continue;
    }
    const m = line.match(/^([A-Za-z_][\w.]*)\s+([^=]*?)\s*=\s*(.*)$/) ??
      line.match(/^([A-Za-z_][\w.]*)\s*=\s*(.*)$/);
    if (!m) throw new Error(`unison: unexpected line "${line.trim()}"`);
    const name = m[1]!;
    const paramStr = m.length === 4 ? m[2]! : "";
    const rest = m[m.length - 1]!;
    const params = paramStr.trim() ? paramStr.trim().split(/\s+/).map((n) => ({ name: n })) : [];
    const bodyLines: string[] = [];
    while (i < lines.length && /^\s+\S/.test(lines[i]!)) { bodyLines.push(lines[i]!.trim()); i++; }
    const sigTypes = sigs.get(name);
    if (sigTypes) params.forEach((prm, idx) => { if (sigTypes[idx]) (prm as Param).type = sigTypes[idx]; });
    const ret = sigTypes && sigTypes.length > params.length ? sigTypes[sigTypes.length - 1] : undefined;
    const parseLines = (all: string[], isMain: boolean): Stmt[] => {
      const stmts: Stmt[] = [];
      all.filter(Boolean).forEach((l, idx) => {
        const bind = l.match(/^([a-z_][\w]*)\s*=\s*(.+)$/);
        if (bind && idx < all.length - 1)
          stmts.push({ kind: "let", name: bind[1]!, mutable: false, init: exprAppFromString(bind[2]!, "unison") });
        else {
          const e = exprAppFromString(l, "unison");
          stmts.push(isMain ? { kind: "expr", expr: e }
            : isIfCall(e) ? ifCallToStmt(e) : { kind: "return", value: e });
        }
      });
      return stmts;
    };
    if (name === "main") {
      const all = rest.trim() === "do" || rest.trim() === "" ? bodyLines : [rest, ...bodyLines];
      decls.push({ kind: "fn", name: "_main", params: [], body: parseLines(all, true) });
    } else if (params.length || bodyLines.length) {
      const all = rest.trim() === "do" ? bodyLines : [rest, ...bodyLines];
      decls.push({ kind: "fn", name, params, ret, body: parseLines(all, false) });
    } else decls.push({ kind: "const", name, value: exprAppFromString(rest, "unison") });
  }
  const module = renameCalls({ decls }, { printLine: "print", "Nat.toText": "str", "Int.toText": "str" });
  unwrapPrintStr(module, "unison", losses);
  return { module, losses };
}
export const unison = define({
  id: "lang/unison", name: "Unison", extensions: ["u"],
  semantics: sem({ intOverflow: "bigint", division: "trunc", truthiness: "strict-bool", null: "option", string: "utf8", async: "future", memory: "gc" }),
  t2: [[/\bability\b|\bhandler\b/, "ability", "abilities/handlers are native-only"]],
  lift: unisonLift,
  emit(module) {
    const losses = new Losses();
    emitGate(module, "unison", losses, { loop: false, breakContinue: false });
    const expr = funcExpr({ print: "printLine", ifStyle: "if", appStyle: true, strFn: "Int.toText", printStrWrap: true });
    const type = (t?: Type) => t?.kind === "string" ? "Text" : t?.kind === "float" ? "Float" : t?.kind === "bool" ? "Boolean" : "Int";
    const { main, rest } = splitEntry(module);
    const out: string[] = [];
    for (const d of rest) {
      if (d.kind === "fn") {
        const lines = funcBody(d.body, expr, "unison", losses);
        const sig = [...d.params.map((p) => type(p.type)), type(d.ret)].join(" -> ");
        out.push(`${d.name} : ${sig}\n${d.name}${d.params.length ? " " + d.params.map((p) => p.name).join(" ") : ""} = ${lines.length === 1 ? lines[0] : `\n${indent(lines.join("\n"))}`}`);
      } else if (d.kind === "const") out.push(`${d.name} = ${expr(d.value)}`);
      else if (d.kind === "struct") { losses.t1("unison/struct", "struct emitted as a type declaration"); out.push(`type ${d.name} = ${d.name} ${d.fields.map(() => "Int").join(" ")}`); }
      else if (d.kind === "comment") out.push(`-- ${d.text}`);
      else { losses.t2(`unison/${d.kind}`, `${d.kind} decl has no Unison form in this subset`); out.push(`-- slop T2 unison/${d.kind}`); }
    }
    if (main) {
      const lines = funcBody(main.body, expr, "unison", losses);
      out.push(`main : '{IO, Exception} ()\nmain = do\n${indent(lines.join("\n"))}`);
    }
    return { code: out.join("\n\n") + "\n", losses };
  },
});

// Futhark (no IO: print refuses)
function futharkLift(source: string) {
  const losses = new Losses();
  scanT2(source, "futhark", losses, [
    [/\bloop\b/, "loop", "loop expressions are native-only in this subset"],
    [/\b(map|reduce|scan|filter)\b/, "soac", "second-order array combinators are native-only in this subset"],
    [/\bentry\b/, "entry", "entry points with attributes are native-only in this subset"],
  ]);
  const decls: Decl[] = [];
  for (const raw of source.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("--")) continue;
    const m = line.match(/^let\s+([A-Za-z_][\w]*)\s*(.*?)\s*(?::\s*([A-Za-z0-9_[\]]+))?\s*=\s*(.+)$/);
    if (!m) throw new Error(`futhark: unexpected line "${line}"`);
    const [, name, paramStr, retStr, rest] = m as unknown as [string, string, string, string | undefined, string];
    const params: Param[] = [];
    for (const pm of paramStr.matchAll(/\(([A-Za-z_][\w]*)\s*:\s*([A-Za-z0-9_]+)\)|([A-Za-z_][\w]*)/g))
      params.push({ name: (pm[1] ?? pm[3])!, type: pm[2] ? typeKind(pm[2]) : undefined });
    const e = exprAppFromString(rest, "futhark");
    if (params.length || name === "main")
      decls.push({ kind: "fn", name, params, ret: retStr ? typeKind(retStr) : undefined,
        body: [isIfCall(e) ? ifCallToStmt(e) : { kind: "return", value: e }] });
    else decls.push({ kind: "const", name, value: e });
  }
  return { module: { decls }, losses };
}
export const futhark = define({
  id: "lang/futhark", name: "Futhark", extensions: ["fut"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "option", string: "utf8", async: "none", memory: "manual" }),
  t2: [[/\bloop\b/, "loop", "loop expressions are native-only in this subset"]],
  lift: futharkLift,
  emit(module) {
    const losses = new Losses();
    emitGate(module, "futhark", losses, { loop: false, breakContinue: false, print: false, lambda: false });
    const expr = funcExpr({ ifStyle: "if", appStyle: true });
    const type = (t?: Type) => t?.kind === "float" ? "f64" : t?.kind === "bool" ? "bool" : "i32";
    const out: string[] = [];
    for (const d of module.decls) {
      if (d.kind === "fn") {
        const lines = funcBody(d.body, expr, "futhark", losses);
        if (lines.length > 1) losses.t1("futhark/let-chain", "multi-statement body emitted as nested let/in");
        const bodyE = lines.length === 1 ? lines[0]!
          : lines.slice(0, -1).map((l) => `let ${l} in`).join(" ") + " " + lines[lines.length - 1];
        out.push(`let ${d.name}${d.params.map((p) => ` (${p.name}: ${type(p.type)})`).join("")}${d.ret ? `: ${type(d.ret)}` : ""} = ${bodyE}`);
      } else if (d.kind === "const") out.push(`let ${d.name} = ${expr(d.value)}`);
      else if (d.kind === "comment") out.push(`-- ${d.text}`);
      else { losses.t2(`futhark/${d.kind}`, `${d.kind} decl has no Futhark form in this subset`); out.push(`-- slop T2 futhark/${d.kind}`); }
    }
    return { code: out.join("\n") + "\n", losses };
  },
});

// Dhall (config language with functions; no IO)
function dhallLift(source: string) {
  const losses = new Losses();
  scanT2(source, "dhall", losses, [
    [/\bmerge\b/, "merge", "merge on unions is native-only"],
    [/<[^>]*\|/, "union", "union types are native-only in this subset"],
    [/\bforall\b/, "forall", "forall polymorphism is native-only"],
  ]);
  const decls: Decl[] = [];
  let rest = source.trim();
  const letRe = /^let\s+([A-Za-z_][\w]*)\s*(?::\s*[^=]+)?=\s*/;
  while (letRe.test(rest)) {
    const m = rest.match(letRe)!;
    const name = m[1]!;
    rest = rest.slice(m[0].length);
    // binding value runs to the next top-level let/in at line start
    const next = rest.search(/\n\s*(let\s|in\s)/);
    const valueSrc = (next < 0 ? rest : rest.slice(0, next)).trim();
    rest = next < 0 ? "" : rest.slice(next).trim();
    // lambda chain \(a : Natural) -> \(b : Natural) -> body
    const params: Param[] = [];
    let bodySrc = valueSrc;
    for (;;) {
      const lam = bodySrc.match(/^\\\(\s*([A-Za-z_][\w]*)\s*:\s*([A-Za-z]+)\s*\)\s*->\s*/);
      if (!lam) break;
      params.push({ name: lam[1]!, type: typeKind(lam[2] === "Natural" ? "nat" : lam[2] === "Text" ? "string" : lam[2]!) });
      bodySrc = bodySrc.slice(lam[0].length);
    }
    const e = exprAppFromString(bodySrc, "dhall");
    if (params.length)
      decls.push({ kind: "fn", name, params, body: [isIfCall(e) ? ifCallToStmt(e) : { kind: "return", value: e }] });
    else decls.push({ kind: "const", name, value: e });
  }
  if (rest.startsWith("in ")) rest = rest.slice(3).trim();
  if (rest) {
    const e = exprAppFromString(rest, "dhall");
    decls.push({ kind: "const", name: "_result", value: e });
  }
  return { module: renameCalls({ decls }, { "Natural.show": "str", "Text.show": "str", "Integer.show": "str" }), losses };
}
export const dhall = define({
  id: "lang/dhall", name: "Dhall", extensions: ["dhall"],
  semantics: sem({ intOverflow: "bigint", division: "trunc", truthiness: "strict-bool", null: "option", string: "utf8", async: "none", memory: "gc" }),
  t2: [[/\bmerge\b/, "merge", "merge on unions is native-only"]],
  lift: dhallLift,
  emit(module) {
    const losses = new Losses();
    emitGate(module, "dhall", losses, { loop: false, breakContinue: false, print: false });
    const expr = funcExpr({ ifStyle: "if", appStyle: true, strFn: "Natural/show" });
    const type = (t?: Type) => t?.kind === "string" ? "Text" : t?.kind === "float" ? "Double" : t?.kind === "bool" ? "Bool" : "Natural";
    const { main, rest } = splitEntry(module);
    const lets: string[] = [];
    let resultExpr: string | undefined;
    for (const d of rest) {
      if (d.kind === "const" && d.name === "_result") { resultExpr = expr(d.value); continue; }
      if (d.kind === "fn") {
        const lines = funcBody(d.body, expr, "dhall", losses);
        const lam = d.params.map((p) => `\\(${p.name} : ${type(p.type)}) -> `).join("");
        lets.push(`let ${d.name} = ${lam}${lines[lines.length - 1]}`);
        if (lines.length > 1) losses.t2("dhall/let-chain", "multi-statement body needs nested let/in, outside this subset");
      } else if (d.kind === "const") lets.push(`let ${d.name} = ${expr(d.value)}`);
      else if (d.kind === "comment") lets.push(`-- ${d.text}`);
      else { losses.t2(`dhall/${d.kind}`, `${d.kind} decl has no Dhall form in this subset`); }
    }
    const final = resultExpr ?? (main
      ? funcBody(main.body, expr, "dhall", losses).join("\n")
      : rest.filter((d) => d.kind === "const").length
        ? `{ ${rest.filter((d) => d.kind === "const").map((d) => `${(d as Extract<Decl, { kind: "const" }>).name} = ${(d as Extract<Decl, { kind: "const" }>).name}`).join(", ")} }`
        : "True");
    const code = (lets.length ? lets.join("\n") + "\nin " : "") + final + "\n";
    return { code, losses };
  },
});

// ---------------------------------------------------------------- Red / REBOL
// name: func [a b] [body] / print add 1 2 / if cond [..] / while [cond] [..]
// Evaluation is left-to-right with NO operator precedence; emit parenthesises.
type RedTok = { kind: "word" | "setword" | "num" | "str" | "op" | "open" | "close" | "paren-open" | "paren-close"; value: string };
function redLex(src: string): RedTok[] {
  const toks: RedTok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (c === ";") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "[") { toks.push({ kind: "open", value: "[" }); i++; continue; }
    if (c === "]") { toks.push({ kind: "close", value: "]" }); i++; continue; }
    if (c === "(") { toks.push({ kind: "paren-open", value: "(" }); i++; continue; }
    if (c === ")") { toks.push({ kind: "paren-close", value: ")" }); i++; continue; }
    if (c === '"') {
      let j = i + 1, val = "";
      while (j < src.length && src[j] !== '"') { if (src[j] === "^") j++; val += src[j]; j++; }
      toks.push({ kind: "str", value: val }); i = j + 1; continue;
    }
    const rest = src.slice(i);
    const num = rest.match(/^-?\d+(?:\.\d+)?(?=[\s\]\)]|$)/);
    if (num) { toks.push({ kind: "num", value: num[0] }); i += num[0].length; continue; }
    const op = rest.match(/^(<=|>=|<>|==|[+\-*\/%=<>:])/);
    if (op && !/[A-Za-z_]/.test(rest[op[0].length] ?? " ")) {
      // a word like `a:` is a set-word, handled below; bare ops here
      if (!/^[A-Za-z_]/.test(rest)) { toks.push({ kind: "op", value: op[0] }); i += op[0].length; continue; }
    }
    const word = rest.match(/^[A-Za-z_][\w-]*:?/);
    if (word) {
      const w = word[0];
      toks.push({ kind: w.endsWith(":") ? "setword" : "word", value: w.replace(/:$/, "") });
      i += w.length; continue;
    }
    i++; // skip unknown char
  }
  return toks;
}
function redLift(lang: "red" | "rebol", source: string) {
  const losses = new Losses();
  scanT2(source, lang, losses, [
    [/\bparse\b/, "parse", "the parse dialect is native-only"],
    [/\bcontext\b|\bobject\b/, "object", "objects/contexts are native-only in this subset"],
    [/\bview\b|\blayout\b/, "vid", "VID GUI dialect is native-only"],
  ]);
  const toks = redLex(source);
  let pos = 0;
  const peek = () => toks[pos] ?? { kind: "close", value: "" } as RedTok;
  const next = () => toks[pos++]!;
  // first pass: function arities
  const arity = new Map<string, number>([["print", 1], ["return", 1], ["prin", 1]]);
  for (let k = 0; k < toks.length - 3; k++)
    if (toks[k]!.kind === "setword" && toks[k + 1]!.value === "func" && toks[k + 2]!.kind === "open") {
      let n = 0, j = k + 3;
      while (toks[j] && toks[j]!.kind !== "close") { if (toks[j]!.kind === "word") n++; j++; }
      arity.set(toks[k]!.value, n);
    }
  const decls: Decl[] = [];
  function parseExpr(): Expr {
    let left = parseTerm();
    while (peek().kind === "op" && ["+", "-", "*", "/", "%", "=", "<", ">", "<=", ">=", "<>"].includes(peek().value)) {
      const op = next().value;
      const right = parseTerm();
      left = { kind: "binary", op: op === "=" ? "==" : op === "<>" ? "!=" : op, left, right };
    }
    return left;
  }
  function parseTerm(): Expr {
    const t = next();
    if (t.kind === "num") return t.value.includes(".") ? { kind: "float", value: parseFloat(t.value) } : { kind: "int", value: parseInt(t.value) };
    if (t.kind === "str") return { kind: "string", value: t.value };
    if (t.kind === "paren-open") { const e = parseExpr(); if (peek().kind === "paren-close") next(); return e; }
    if (t.kind === "open") {
      const items: Expr[] = [];
      while (peek().kind !== "close" && pos < toks.length) items.push(parseExpr());
      next();
      return { kind: "array", items };
    }
    if (t.kind === "word") {
      if (t.value === "true") return { kind: "bool", value: true };
      if (t.value === "false") return { kind: "bool", value: false };
      if (t.value === "none") return { kind: "null" };
      const n = arity.get(t.value);
      if (n !== undefined) {
        const args: Expr[] = [];
        for (let a = 0; a < n; a++) args.push(parseExpr());
        return { kind: "call", callee: { kind: "name", name: t.value === "prin" ? "print" : t.value }, args };
      }
      return { kind: "name", name: t.value };
    }
    throw new Error(`${lang}: unexpected "${t.value}"`);
  }
  function parseBlock(): Stmt[] {
    if (peek().kind !== "open") throw new Error(`${lang}: expected [ block ]`);
    next();
    const body: Stmt[] = [];
    while (peek().kind !== "close" && pos < toks.length) {
      const s = parseStmt();
      if (s) body.push(s);
    }
    next();
    return body;
  }
  function parseStmt(): Stmt | null {
    const t = peek();
    if (t.kind === "setword") {
      next();
      const value = parseExpr();
      return { kind: "let", name: t.value, mutable: true, init: value };
    }
    if (t.kind === "word" && t.value === "if") {
      next(); const condE = parseExpr(); const then = parseBlock();
      return { kind: "if", cond: condE, then };
    }
    if (t.kind === "word" && t.value === "either") {
      next(); const condE = parseExpr(); const then = parseBlock(); const els = parseBlock();
      return { kind: "if", cond: condE, then, else: els };
    }
    if (t.kind === "word" && t.value === "while") {
      next();
      const condBlock = parseBlock();
      const condE = condBlock.length === 1 && condBlock[0]!.kind === "expr"
        ? condBlock[0]!.expr : { kind: "bool", value: true } as Expr;
      return { kind: "while", cond: condE, body: parseBlock() };
    }
    if (t.kind === "word" && t.value === "repeat") {
      next(); const name = next().value; const count = parseExpr(); const body = parseBlock();
      return { kind: "forRange", name, from: { kind: "int", value: 1 }, to: count, inclusive: true, body };
    }
    if (t.kind === "word" && t.value === "foreach") {
      next(); const name = next().value; const iter = parseExpr(); const body = parseBlock();
      return { kind: "forEach", name, iter, body };
    }
    if (t.kind === "word" && t.value === "return") {
      next(); return { kind: "return", value: parseExpr() };
    }
    return { kind: "expr", expr: parseExpr() };
  }
  while (pos < toks.length) {
    const t = peek();
    if (t.kind === "word" && (t.value === "Red" || t.value === "REBOL")) {
      next();
      if (peek().kind === "open") { // header block: skip balanced
        let depth = 0;
        do { const x = next(); if (x.kind === "open") depth++; if (x.kind === "close") depth--; } while (depth > 0 && pos < toks.length);
      }
      losses.t1(`${lang}/header`, "Red/REBOL header block dropped; emit regenerates a minimal one");
      continue;
    }
    if (t.kind === "setword" && toks[pos + 1]?.value === "func") {
      const name = next().value; next(); // func
      next(); // [
      const params: Param[] = [];
      while (peek().kind !== "close") { const w = next(); if (w.kind === "word") params.push({ name: w.value }); }
      next(); // ]
      const body = parseBlock();
      if (body.length && body[body.length - 1]!.kind === "expr")
        body[body.length - 1] = { kind: "return", value: (body[body.length - 1] as Extract<Stmt, { kind: "expr" }>).expr };
      decls.push({ kind: "fn", name, params, body });
      continue;
    }
    if (t.kind === "setword") {
      next();
      const value = parseExpr();
      decls.push({ kind: "const", name: t.value, value });
      continue;
    }
    const s = parseStmt();
    if (s) pushMain(decls, s);
  }
  return { module: { decls }, losses };
}
function redEmit(lang: "red" | "rebol", module: Module) {
  const losses = new Losses();
  emitGate(module, lang, losses, { lambda: false, breakContinue: false });
  const expr = (e: Expr): string => {
    switch (e.kind) {
      case "int": case "float": return String(e.value);
      case "bool": return e.value ? "true" : "false";
      case "string": return JSON.stringify(e.value);
      case "null": return "none";
      case "name": return e.name;
      case "array": return `[${e.items.map(expr).join(" ")}]`;
      case "map": losses.t1(`${lang}/map`, "map emitted as a block of set-words"); return `[${e.entries.map((en) => `${en.key.kind === "string" ? en.key.value : expr(en.key)}: ${expr(en.value)}`).join(" ")}]`;
      case "binary": return `(${expr(e.left)} ${e.op === "==" ? "=" : e.op === "!=" ? "<>" : e.op === "&&" ? "and" : e.op === "||" ? "or" : e.op} ${expr(e.right)})`;
      case "unary": return e.op === "!" ? `(not ${expr(e.expr)})` : `(${e.op}${expr(e.expr)})`;
      case "call": {
        const flat = flattenName(e.callee);
        return `${flat ?? expr(e.callee)} ${e.args.map((a) => a.kind === "name" || a.kind === "int" || a.kind === "string" ? expr(a) : `(${expr(a)})`).join(" ")}`.trim();
      }
      case "member": return `${expr(e.object)}/${e.name}`;
      case "index": return `pick ${expr(e.object)} (${expr(e.index)} + 1)`;
      case "interp": return e.parts.map((p) => typeof p === "string" ? JSON.stringify(p) : `(${expr(p)})`).join(" ");
      case "lambda": return "func [] []";
      case "await": return expr(e.expr);
      case "native": return `; slop T2 native ${e.lang}`;
    }
  };
  const stmt = (s: Stmt): string => {
    switch (s.kind) {
      case "let": return `${s.name}: ${s.init ? expr(s.init) : "none"}`;
      case "assign": return s.target.kind === "name" && s.op === "="
        ? `${s.target.name}: ${expr(s.value)}`
        : `${s.target.kind === "name" ? s.target.name : expr(s.target)}: (${expr(s.target)} ${s.op[0]} ${expr(s.value)})`;
      case "return": return `return ${s.value ? expr(s.value) : "none"}`;
      case "expr": return expr(s.expr);
      case "if": return s.else
        ? `either ${expr(s.cond)} [\n${indent(body(s.then))}\n] [\n${indent(body(s.else))}\n]`
        : `if ${expr(s.cond)} [\n${indent(body(s.then))}\n]`;
      case "while": return `while [${expr(s.cond)}] [\n${indent(body(s.body))}\n]`;
      case "forRange":
        if (s.from.kind === "int" && s.from.value === 1 && s.inclusive)
          return `repeat ${s.name} ${expr(s.to)} [\n${indent(body(s.body))}\n]`;
        losses.t1(`${lang}/for-range`, "for-range emitted as a while counter loop");
        return `${s.name}: ${expr(s.from)}\nwhile [${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to)}] [\n${indent(body(s.body) + `\n${s.name}: ${s.name} + 1`)}\n]`;
      case "forEach": return `foreach ${s.name} ${expr(s.iter)} [\n${indent(body(s.body))}\n]`;
      case "forC": losses.t2(`${lang}/for-c`, "C-style for has no form here"); return "; slop T2 for-c";
      case "break": return "break";
      case "continue": return "continue";
      case "comment": return `; ${s.text}`;
      case "native": return `; slop T2 native ${s.lang}`;
    }
  };
  const body = (ss: Stmt[]) => ss.map(stmt).join("\n");
  const { main, rest } = splitEntry(module);
  const out: string[] = [lang === "red" ? 'Red [Title: "slop"]' : 'REBOL [Title: "slop"]'];
  for (const d of rest) {
    if (d.kind === "fn") out.push(`${d.name}: func [${d.params.map((p) => p.name).join(" ")}] [\n${indent(body(d.body))}\n]`);
    else if (d.kind === "const") out.push(`${d.name}: ${expr(d.value)}`);
    else if (d.kind === "comment") out.push(`; ${d.text}`);
    else { losses.t2(`${lang}/${d.kind}`, `${d.kind} decl has no form in this subset`); out.push(`; slop T2 ${lang}/${d.kind}`); }
  }
  if (main) out.push(body(main.body));
  return { code: out.join("\n\n") + "\n", losses };
}
const RED_SEM = sem({ intOverflow: "wrap", division: "trunc", truthiness: "python", null: "none", string: "utf8", async: "none", memory: "gc" });
export const red = define({
  id: "lang/red", name: "Red", extensions: ["red", "reds"], semantics: RED_SEM,
  lift: (s) => redLift("red", s), emit: (m) => redEmit("red", m),
});
export const rebol = define({
  id: "lang/rebol", name: "REBOL", extensions: ["reb"], semantics: RED_SEM,
  lift: (s) => redLift("rebol", s), emit: (m) => redEmit("rebol", m),
});

// ---------------------------------------------------------------- Io
// add := method(a, b, a + b) / writeln(add(1, 2)) / if(cond, then, else)
function ioLift(source: string) {
  const losses = new Losses();
  scanT2(source, "io", losses, [
    [/\bclone\b/, "clone", "prototype cloning is native-only"],
    [/\bmessage\b|\bdoString\b/, "message", "message reflection/doString is native-only"],
    [/\bactor\b|\bfuture\b/, "actor", "actors/futures are native-only in this subset"],
  ]);
  const p = makeParser(source, "io", { lineComments: ["#", "//"], blockComments: [["/*", "*/"]] });
  p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false }, nil: { kind: "null" } };
  const decls: Decl[] = [];
  const parseStmtsUntil = (stops: string[]): Stmt[] => {
    const body: Stmt[] = [];
    for (;;) {
      p.skipSemis();
      if (p.eof() || stops.includes(p.peek().value)) break;
      const s = parseStmt();
      if (s) body.push(s);
      p.skipSemis();
    }
    return body;
  };
  function parseStmt(): Stmt | null {
    const v = p.peek().value;
    if (p.peek().kind === "ident" && p.peek(1).value === ":=" && p.peek(2).value !== "method") {
      const name = p.next().value; p.expect(":=");
      return { kind: "let", name, mutable: true, init: p.parseExpr() };
    }
    if (v === "if" && p.peek(1).value === "(") {
      p.next(); p.expect("(");
      const condE = p.parseExpr(); p.expect(",");
      const then = parseStmtsUntil([",", ")"]);
      let els: Stmt[] | undefined;
      if (p.match(",")) els = parseStmtsUntil([")"]);
      p.expect(")");
      return { kind: "if", cond: condE, then, else: els };
    }
    if (v === "while" && p.peek(1).value === "(") {
      p.next(); p.expect("(");
      const condE = p.parseExpr(); p.expect(",");
      const body = parseStmtsUntil([")"]);
      p.expect(")");
      return { kind: "while", cond: condE, body };
    }
    if (v === "for" && p.peek(1).value === "(") {
      p.next(); p.expect("(");
      const name = p.ident(); p.expect(",");
      const from = p.parseExpr(); p.expect(",");
      const to = p.parseExpr();
      let step: Expr | undefined;
      // for(i, from, to, step?, body): peek ahead is ambiguous; body is last
      p.expect(",");
      const save = p.pos;
      try {
        const maybeStep = p.parseExpr();
        if (p.match(",")) step = maybeStep;
        else p.pos = save;
      } catch { p.pos = save; }
      if (step && !(step.kind === "int" && step.value === 1))
        losses.t2("io/for-step", "for with a step other than 1 is native-only in this subset");
      const body = parseStmtsUntil([")"]);
      p.expect(")");
      return { kind: "forRange", name, from, to, inclusive: true, body };
    }
    if (v === "return") { p.next(); return { kind: "return", value: p.parseExpr() }; }
    if (v === "break" || v === "continue") { p.next(); return { kind: v }; }
    return exprOrAssign(p);
  }
  while (!p.eof()) {
    p.skipSemis();
    if (p.eof()) break;
    if (p.peek().kind === "ident" && p.peek(1).value === ":=" && p.peek(2).value === "method") {
      const name = p.next().value; p.expect(":="); p.expect("method"); p.expect("(");
      // comma-separated segments at depth 0: all but last are params
      const segments: Tok[][] = [[]];
      let depth = 0;
      while (!p.eof() && !(depth === 0 && p.is(")"))) {
        const t = p.next();
        if (["(", "[", "{"].includes(t.value)) depth++;
        if ([")", "]", "}"].includes(t.value)) depth--;
        if (depth === 0 && t.value === ",") segments.push([]);
        else segments[segments.length - 1]!.push(t);
      }
      p.expect(")");
      const paramSegs = segments.slice(0, -1);
      const params: Param[] = paramSegs.map((seg) => {
        if (seg.length !== 1 || seg[0]!.kind !== "ident")
          throw new Error(`io: method parameter must be a bare name in ${name}`);
        return { name: seg[0]!.value };
      });
      const bodyToks = [...segments[segments.length - 1]!, { kind: "eof", value: "", span: { start: 0, end: 0, line: 1 } } as Tok];
      const sub = new Parser(bodyToks, "io");
      sub.keywords = p.keywords; sub.opMap = p.opMap;
      const saved = p.toks, savedPos = p.pos;
      p.toks = bodyToks; p.pos = 0;
      const body = parseStmtsUntil([]);
      p.toks = saved; p.pos = savedPos;
      if (body.length && body[body.length - 1]!.kind === "expr")
        body[body.length - 1] = { kind: "return", value: (body[body.length - 1] as Extract<Stmt, { kind: "expr" }>).expr };
      decls.push({ kind: "fn", name, params, body });
      continue;
    }
    const s = parseStmt();
    if (s) {
      if (s.kind === "let" && s.init && (s.init.kind === "int" || s.init.kind === "string" || s.init.kind === "bool"))
        decls.push({ kind: "const", name: s.name, value: s.init });
      else pushMain(decls, s);
    }
  }
  return { module: renameCalls({ decls }, { writeln: "print", write: "print" }), losses };
}
export const io = define({
  id: "lang/io", name: "Io", extensions: ["io"],
  semantics: sem({ intOverflow: "float53", division: "float", truthiness: "python", null: "nil", string: "utf8", async: "goroutine", memory: "gc" }),
  lift: ioLift,
  emit(module) {
    const losses = new Losses();
    emitGate(module, "io", losses, { lambda: false });
    const expr = makeExpr({ print: "writeln", nullLit: "nil" });
    const stmt = (s: Stmt): string => {
      switch (s.kind) {
        case "let": return `${s.name} := ${s.init ? expr(s.init) : "nil"}`;
        case "assign": return `${expr(s.target)} ${s.op === "=" ? "=" : s.op} ${expr(s.value)}`;
        case "return": return s.value ? expr(s.value) : "nil";
        case "expr": return expr(s.expr);
        case "if": return `if(${expr(s.cond)}, ${body(s.then)}${s.else ? `, ${body(s.else)}` : ""})`;
        case "while": return `while(${expr(s.cond)}, ${body(s.body)})`;
        case "forRange": return `for(${s.name}, ${expr(s.from)}, ${s.inclusive ? expr(s.to) : `(${expr(s.to)} - 1)`}, ${body(s.body)})`;
        case "forEach": losses.t1("io/foreach", "forEach emitted as foreach over a list"); return `${expr(s.iter)} foreach(${s.name}, ${body(s.body)})`;
        case "forC": losses.t2("io/for-c", "C-style for has no Io form"); return "// slop T2 io/for-c";
        case "break": return "break";
        case "continue": return "continue";
        case "comment": return `// ${s.text}`;
        case "native": return `// slop T2 native ${s.lang}`;
      }
    };
    const body = (ss: Stmt[]) => ss.map(stmt).join("\n");
    const { main, rest } = splitEntry(module);
    const out: string[] = [];
    for (const d of rest) {
      if (d.kind === "fn")
        out.push(`${d.name} := method(${[...d.params.map((prm) => prm.name), body(d.body)].join(", ")})`);
      else if (d.kind === "const") out.push(`${d.name} := ${expr(d.value)}`);
      else if (d.kind === "comment") out.push(`// ${d.text}`);
      else { losses.t2(`io/${d.kind}`, `${d.kind} decl has no Io form in this subset`); out.push(`// slop T2 io/${d.kind}`); }
    }
    if (main) out.push(body(main.body));
    return { code: out.join("\n\n") + "\n", losses };
  },
});

// ---------------------------------------------------------------- Self / Newspeak
// Keyword-selector methods: add: a With: b = (a + b)  /  public add: a to: b = (^a + b)
// Selector parts flatten to one IR name (addWith / addTo), reported T1.
function selectorExpr(part: string, lang: string): Expr {
  const t = part.trim().replace(/^\((.*)\)$/, "$1").trim();
  const unary = t.match(/^(.+?)\s+(printLine|printString|println)$/);
  if (unary)
    return { kind: "call", callee: { kind: "name", name: "print" }, args: [selectorExpr(unary[1]!, lang)] };
  const call = t.match(/^([A-Za-z_][\w]*):\s*(.+?)\s+([A-Za-z_][\w]*):\s*(.+)$/);
  if (call) {
    const callee = call[1]! + call[3]![0]!.toUpperCase() + call[3]!.slice(1);
    return { kind: "call", callee: { kind: "name", name: callee },
      args: [selectorExpr(call[2]!, lang), selectorExpr(call[4]!, lang)] };
  }
  const one = t.match(/^([A-Za-z_][\w]*):\s*(.+)$/);
  if (one)
    return { kind: "call", callee: { kind: "name", name: one[1]! }, args: [selectorExpr(one[2]!, lang)] };
  return exprFromString(t, lang);
}
function selectorLift(lang: "self" | "newspeak", source: string) {
  const losses = new Losses();
  scanT2(source, lang, losses, lang === "self"
    ? [[/\bclone\b/, "clone", "cloning/prototypes are native-only"],
       [/\breflect\b|\bmirrors\b/, "mirrors", "mirrors (reflection) are native-only"]]
    : [[/\bclass\b[^=]*\busingPlatform\b[\s\S]*\bclass\b/, "nested-class", "nested classes are native-only in this subset"],
       [/\bprivate\b/, "private", "private slots are native-only in this subset"]]);
  const decls: Decl[] = [];
  // method: [public] name[: param [Word: param]] = ( body )
  const re = /(?:public\s+)?([A-Za-z_][\w]*)(?::\s*([A-Za-z_][\w]*)(?:\s+([A-Za-z_][\w]*):\s*([A-Za-z_][\w]*))?)?\s*=\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g;
  let matched = false;
  for (const m of source.matchAll(re)) {
    const [, name, p1, word2, p2, bodySrc] = m as unknown as [string, string, string?, string?, string?, string];
    if (["class", "usingPlatform"].includes(name)) continue;
    matched = true;
    const params: Param[] = [];
    let fnName = name;
    if (p1) params.push({ name: p1 });
    if (word2 && p2) { fnName = name + word2[0]!.toUpperCase() + word2.slice(1); params.push({ name: p2 }); }
    if (word2) losses.t1(`${lang}/selector`, `keyword selector ${name}:${word2}: flattened to ${fnName}`);
    const bodyText = bodySrc.trim().replace(/^\^\s*/, "");
    const stmts: Stmt[] = [];
    for (const part of bodyText.split(/\.\s+/).map((s) => s.trim().replace(/\.$/, "")).filter(Boolean)) {
      const assign = part.match(/^([A-Za-z_][\w]*)\s*<-\s*(.+)$/) ?? part.match(/^([A-Za-z_][\w]*)\s*:=\s*(.+)$/);
      if (assign) stmts.push({ kind: "let", name: assign[1]!, mutable: true, init: exprFromString(assign[2]!, lang) });
      else stmts.push({ kind: "expr", expr: selectorExpr(part, lang) });
    }
    if (name === "main") decls.push({ kind: "fn", name: "_main", params: [], body: stmts });
    else {
      if (stmts.length && stmts[stmts.length - 1]!.kind === "expr")
        stmts[stmts.length - 1] = { kind: "return", value: (stmts[stmts.length - 1] as Extract<Stmt, { kind: "expr" }>).expr };
      decls.push({ kind: "fn", name: fnName, params, body: stmts });
    }
  }
  if (!matched) throw new Error(`${lang}: no method slots found in subset form`);
  return { module: { decls }, losses };
}
function selectorEmit(lang: "self" | "newspeak", module: Module) {
  const losses = new Losses();
  emitGate(module, lang, losses, { loop: false, lambda: false, breakContinue: false });
  const expr = makeExpr({});
  const secondWord = lang === "self" ? "With" : "to";
  const selector = (name: string, params: Param[]): string => {
    if (params.length === 0) return name;
    if (params.length === 1) return `${name}: ${params[0]!.name}`;
    if (params.length === 2) {
      // split flattened camelCase back if possible: addWith -> add: a With: b
      const m = name.match(/^([a-z]+)([A-Z][a-z]+)$/);
      const first = m ? m[1]! : name;
      const second = m ? (lang === "self" ? m[2]! : m[2]![0]!.toLowerCase() + m[2]!.slice(1)) : secondWord;
      if (!m) losses.t1(`${lang}/selector`, `fn ${name} emitted with invented selector ${first}:${second}:`);
      return `${first}: ${params[0]!.name} ${second}: ${params[1]!.name}`;
    }
    losses.t2(`${lang}/arity`, "methods with more than 2 parameters are outside this subset");
    return `${name}: ${params[0]!.name}`;
  };
  const exprSel = (e: Expr): string => {
    if (e.kind === "call" && flattenName(e.callee) === "print")
      return `(${e.args.map(exprSel).join(", ")}) ${lang === "self" ? "printLine" : "printString"}`;
    if (e.kind === "call" && e.args.length === 2) {
      const flat = flattenName(e.callee) ?? "fn";
      const m = flat.match(/^([a-z]+)([A-Z][a-z]+)$/);
      return m ? `${m[1]}: ${exprSel(e.args[0]!)} ${lang === "self" ? m[2] : m[2]![0]!.toLowerCase() + m[2]!.slice(1)}: ${exprSel(e.args[1]!)}`
        : `${flat}: ${exprSel(e.args[0]!)} ${secondWord}: ${exprSel(e.args[1]!)}`;
    }
    if (e.kind === "call" && e.args.length === 1)
      return `${flattenName(e.callee) ?? expr(e.callee)}: ${exprSel(e.args[0]!)}`;
    return expr(e);
  };
  const stmt = (s: Stmt, last: boolean): string => {
    switch (s.kind) {
      case "let": return `${s.name} <- ${s.init ? expr(s.init) : "nil"}`;
      case "assign": return `${expr(s.target)} <- ${expr(s.value)}`;
      case "return": return `${lang === "newspeak" && last ? "^" : ""}${s.value ? exprSel(s.value) : "nil"}`;
      case "expr": return exprSel(s.expr);
      case "comment": return `"${s.text}"`;
      default: losses.t2(`${lang}/statement`, `${s.kind} statement has no form in this subset`); return `"slop T2 ${lang}/statement"`;
    }
  };
  const body = (ss: Stmt[]) => ss.map((s, i) => stmt(s, i === ss.length - 1)).join(". ");
  const { main, rest } = splitEntry(module);
  const methods: string[] = [];
  for (const d of rest) {
    if (d.kind === "fn")
      methods.push(`${lang === "newspeak" ? "public " : ""}${selector(d.name, d.params)} = (${body(d.body)}${lang === "self" ? "." : ""})`);
    else if (d.kind === "const")
      methods.push(`${lang === "newspeak" ? "public " : ""}${d.name} = (${expr(d.value)})`);
    else if (d.kind === "comment") methods.push(`"${d.text}"`);
    else { losses.t2(`${lang}/${d.kind}`, `${d.kind} decl has no form in this subset`); }
  }
  if (main)
    methods.push(`${lang === "newspeak" ? "public " : ""}main = (${body(main.body)}${lang === "self" ? "." : ""})`);
  const code = lang === "self"
    ? `(| ${methods.join("\n   ")} |)\n`
    : `class Main usingPlatform: platform = (\n) (\n${indent(methods.join("\n"))}\n)\n`;
  return { code, losses };
}
export const selfLang = define({
  id: "lang/self", name: "Self", extensions: ["self"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "nil", string: "utf8", async: "none", memory: "gc" }),
  lift: (s) => selectorLift("self", s), emit: (m) => selectorEmit("self", m),
  t2: [[/\bclone\b/, "clone", "cloning/prototypes are native-only"]],
});
export const newspeak = define({
  id: "lang/newspeak", name: "Newspeak", extensions: ["ns"],
  semantics: sem({ intOverflow: "float53", division: "float", truthiness: "strict-bool", null: "nil", string: "utf16", async: "none", memory: "gc" }),
  lift: (s) => selectorLift("newspeak", s), emit: (m) => selectorEmit("newspeak", m),
  t2: [[/\bprivate\b/, "private", "private slots are native-only in this subset"]],
});

// ---------------------------------------------------------------- keyword/end family
// Dylan / Eiffel / Oberon / Modula-2 / Modula-3 / Simula / ALGOL:
// IF .. THEN .. ELSE .. END, WHILE .. DO .. END, := assignment.
type KwCfg = {
  id: string; name: string; extensions: string[]; semantics: Semantics;
  kwCase: "upper" | "lower";
  keywords: string[];             // canonicalised to kwCase before lexing
  assignOp: string;               // := 
  ifThen: string | null; elsifKw?: string; elseKw: string; endIf: string[];
  whileDo: string | null; endWhile: string[];
  forStyle: "to-do" | "step-until" | "from-below" | "to-do-paren" | "none";
  endFor: string[];
  beginEnd: boolean;              // branches may be BEGIN .. END
  returnKw: string | null;        // RETURN / return / null = last-expr or Result
  localDecl: "var-colon" | "type-first" | "let-eq" | "type-eq" | "none";
  declTypes: string[];            // type-first / type-eq type names (canonical case)
  printNames: string[]; printWidthArg?: boolean;
  semi: boolean; comment: string;
  typeEmit: Record<string, string>;
  // emit templates
  ifHead: (c: string) => string; elsifHead?: (c: string) => string;
  elseHead: string; endIfStr: string;
  whileHead: (c: string) => string; endWhileStr: string;
  forHead: (name: string, from: string, to: string, inclusive: boolean) => string; endForStr: string;
  forIncrement?: (name: string) => string;
  letStr: (name: string, type: string, init?: string) => string;
  returnStr: (v?: string) => string;
  printCall: (args: string[]) => string;
  t2: T2Pat[];
};
function canonicalKw(src: string, kws: string[], kwCase: "upper" | "lower"): string {
  // rewrite keyword words outside strings to canonical case
  const set = new Set(kws.map((k) => k.toLowerCase()));
  let out = "", i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) { if (src[j] === "\\") j++; j++; }
      out += src.slice(i, Math.min(j + 1, src.length)); i = j + 1; continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j]!)) j++;
      const w = src.slice(i, j);
      out += set.has(w.toLowerCase()) ? (kwCase === "upper" ? w.toUpperCase() : w.toLowerCase()) : w;
      i = j; continue;
    }
    out += c; i++;
  }
  return out;
}
function kwParser(cfg: KwCfg, source: string, losses: Losses): Parser {
  scanT2(source, cfg.id, losses, cfg.t2);
  const src = canonicalKw(source, cfg.keywords, cfg.kwCase);
  const p = makeParser(src, cfg.id, {
    lineComments: cfg.id === "dylan" ? ["//"] : [],
    blockComments: cfg.id === "oberon" || cfg.id.startsWith("modula") ? [["(*", "*)"]] : [],
  });
  const up = cfg.kwCase === "upper";
  p.keywords = {
    [up ? "TRUE" : "true"]: { kind: "bool", value: true },
    [up ? "FALSE" : "false"]: { kind: "bool", value: false },
    [up ? "NIL" : "nil"]: { kind: "null" },
    ...(cfg.id === "eiffel" ? { Void: { kind: "null" } as Expr } : {}),
  };
  p.opMap = {
    [up ? "AND" : "and"]: "&&", [up ? "OR" : "or"]: "||",
    [up ? "DIV" : "div"]: "//", [up ? "MOD" : "mod"]: "%",
    "#": "!=", "/=": "!=",
  };
  // lex splits /= and # ; merge /= tokens
  const toks: Tok[] = [];
  for (let k = 0; k < p.toks.length; k++) {
    const t = p.toks[k]!, n = p.toks[k + 1];
    if (t.value === "/" && n?.value === "=" && n.span.start === t.span.end) {
      toks.push({ ...t, value: "/=", span: { ...t.span, end: n.span.end } }); k++;
    } else toks.push(t);
  }
  p.toks = toks;
  return p;
}
function kwTypeStr(cfg: KwCfg, t?: Type): string {
  if (!t) return cfg.typeEmit.any ?? "INTEGER";
  switch (t.kind) {
    case "array": return (cfg.typeEmit.array ?? "ARRAY OF {of}").replace("{of}", kwTypeStr(cfg, t.of));
    case "map": return cfg.typeEmit.any ?? "INTEGER";
    case "option": return kwTypeStr(cfg, t.of);
    case "named": return t.name;
    case "fn": return cfg.typeEmit.any ?? "INTEGER";
    default: return cfg.typeEmit[t.kind] ?? t.kind;
  }
}
function parseKwType(p: Parser, cfg: KwCfg): Type {
  const up = cfg.kwCase === "upper";
  if (p.is(up ? "ARRAY" : "array")) {
    p.next();
    if (p.is("[")) skipBalanced(p, "[", "]");
    if (p.is(up ? "OF" : "of")) p.next();
    return T.array(parseKwType(p, cfg));
  }
  if (p.is("<")) { // dylan <integer>
    p.next(); const name = p.ident(); p.expect(">");
    return typeKind(name);
  }
  return parseType(p);
}
/** Grouped params: a, b: INTEGER; c: REAL  (also bare a, b) */
function parseGroupedParams(p: Parser, cfg: KwCfg, close: string): Param[] {
  const params: Param[] = [];
  while (!p.is(close) && !p.eof()) {
    const names = [p.ident()];
    while (p.match(",")) {
      // comma may start next group only after a type; here names continue
      if (p.peek().kind !== "ident") break;
      // lookahead: name followed by , or : or close => same group
      const after = p.peek(1).value;
      if ([",", ":", close, ";"].includes(after)) names.push(p.next().value);
      else break;
    }
    let type: Type | undefined;
    if (p.match(":")) type = parseKwType(p, cfg);
    if (p.is("::")) { p.next(); type = parseKwType(p, cfg); }
    for (const n of names) params.push({ name: n, type });
    if (!p.match(";") && !p.match(",")) break;
  }
  return params;
}
function parseKwStmts(p: Parser, cfg: KwCfg, stops: string[], fnName?: string): Stmt[] {
  const body: Stmt[] = [];
  for (;;) {
    p.skipSemis();
    if (p.eof() || stops.includes(p.peek().value)) break;
    const ss = parseKwStmt(p, cfg, fnName);
    body.push(...ss);
  }
  return body;
}
function parseKwBranch(p: Parser, cfg: KwCfg, stops: string[], fnName?: string): Stmt[] {
  p.skipSemis();
  const beginKw = cfg.kwCase === "upper" ? "BEGIN" : "begin";
  if (cfg.beginEnd && p.is(beginKw)) {
    p.next();
    const body = parseKwStmts(p, cfg, [cfg.kwCase === "upper" ? "END" : "end"], fnName);
    p.expect(cfg.kwCase === "upper" ? "END" : "end");
    return body;
  }
  return parseKwStmts(p, cfg, stops, fnName);
}
function expectSeq(p: Parser, seq: string[]) {
  for (const s of seq) p.expect(s);
}
function parseKwStmt(p: Parser, cfg: KwCfg, fnName?: string): Stmt[] {
  p.skipSemis();
  const v = p.peek().value;
  const up = cfg.kwCase === "upper";
  const IF = up ? "IF" : "if", WHILE = up ? "WHILE" : "while", FOR = up ? "FOR" : "for";
  // local declarations
  if (cfg.localDecl === "var-colon" && v === (up ? "VAR" : "var")) {
    p.next();
    const out: Stmt[] = [];
    for (;;) {
      const names = [p.ident()];
      while (p.match(",")) names.push(p.ident());
      p.expect(":");
      const type = parseKwType(p, cfg);
      let init: Expr | undefined;
      if (p.match(cfg.assignOp)) init = p.parseExpr();
      for (const n of names) out.push({ kind: "let", name: n, type, mutable: true, init });
      p.skipSemis();
      if (p.peek().kind !== "ident" || stopsKw(cfg).includes(p.peek().value)) break;
      // another var group follows only if ident , or ident :
      if (![",", ":"].includes(p.peek(1).value)) break;
    }
    return out;
  }
  if ((cfg.localDecl === "type-first" || cfg.localDecl === "type-eq") && cfg.declTypes.includes(v)) {
    const typeName = p.next().value;
    const type = typeKind(typeName);
    const out: Stmt[] = [];
    for (;;) {
      const name = p.ident();
      let init: Expr | undefined;
      if (p.match(cfg.assignOp) || p.match("=")) init = p.parseExpr();
      out.push({ kind: "let", name, type, mutable: true, init });
      if (!p.match(",")) break;
    }
    p.skipSemis();
    return out;
  }
  if (cfg.localDecl === "let-eq" && v === "let") {
    p.next();
    const name = p.ident();
    let type: Type | undefined;
    if (p.is("::")) { p.next(); type = parseKwType(p, cfg); }
    p.expect("=");
    const init = p.parseExpr();
    p.skipSemis();
    return [{ kind: "let", name, type, mutable: false, init }];
  }
  if (v === IF) {
    p.next();
    const paren = cfg.id === "dylan" && p.match("(");
    const condE = p.parseExpr();
    if (paren) p.expect(")");
    if (cfg.ifThen) p.expect(cfg.ifThen);
    const stops = [cfg.elseKw, ...(cfg.elsifKw ? [cfg.elsifKw] : []), ...cfg.endIf];
    const then = parseKwBranch(p, cfg, stops, fnName);
    let els: Stmt[] | undefined;
    p.skipSemis();
    if (cfg.elsifKw && p.is(cfg.elsifKw)) {
      // rewrite as nested if: consume elsif, parse like if
      p.toks[p.pos] = { ...p.peek(), value: IF };
      els = parseKwStmt(p, cfg, fnName);
      return [{ kind: "if", cond: condE, then, else: els }];
    }
    if (p.match(cfg.elseKw)) els = parseKwBranch(p, cfg, cfg.endIf, fnName);
    p.skipSemis();
    expectSeq(p, cfg.endIf);
    p.skipSemis();
    return [{ kind: "if", cond: condE, then, else: els }];
  }
  if (v === WHILE) {
    p.next();
    const paren = cfg.id === "dylan" && p.match("(");
    const condE = p.parseExpr();
    if (paren) p.expect(")");
    if (cfg.whileDo) p.expect(cfg.whileDo);
    const body = parseKwBranch(p, cfg, cfg.endWhile, fnName);
    p.skipSemis();
    expectSeq(p, cfg.endWhile);
    p.skipSemis();
    return [{ kind: "while", cond: condE, body }];
  }
  if (v === FOR && cfg.forStyle !== "none") {
    p.next();
    if (cfg.forStyle === "from-below") { // dylan for (i from 0 below 10)
      p.expect("(");
      const name = p.ident();
      p.expect("from");
      const from = p.parseExpr();
      let inclusive = false;
      if (p.match("below")) inclusive = false;
      else if (p.match("to") || p.match("through")) inclusive = true;
      const to = p.parseExpr();
      p.expect(")");
      const body = parseKwBranch(p, cfg, cfg.endFor, fnName);
      p.skipSemis(); expectSeq(p, cfg.endFor); p.skipSemis();
      return [{ kind: "forRange", name, from, to, inclusive, body }];
    }
    if (cfg.forStyle === "to-do-paren") { // algol for i to 10 do .. od (from 1)
      const name = p.ident();
      let from: Expr = { kind: "int", value: 1 };
      if (p.match(cfg.assignOp)) { from = p.parseExpr(); }
      p.expect(up ? "TO" : "to");
      const to = p.parseExpr();
      p.expect(up ? "DO" : "do");
      const body = parseKwBranch(p, cfg, cfg.endFor, fnName);
      p.skipSemis(); expectSeq(p, cfg.endFor); p.skipSemis();
      return [{ kind: "forRange", name, from, to, inclusive: true, body }];
    }
    // to-do / step-until: FOR i := a TO b DO .. END | FOR i := a STEP 1 UNTIL b DO
    const name = p.ident();
    p.expect(cfg.assignOp);
    const from = p.parseExpr();
    if (cfg.forStyle === "step-until") {
      p.expect(up ? "STEP" : "step");
      const step = p.parseExpr();
      if (!(step.kind === "int" && step.value === 1))
        throw new Error(`${cfg.id}: FOR STEP other than 1 is outside this subset`);
      p.expect(up ? "UNTIL" : "until");
    } else p.expect(up ? "TO" : "to");
    const to = p.parseExpr();
    if (p.match(up ? "BY" : "by")) p.parseExpr();
    p.expect(up ? "DO" : "do");
    const body = parseKwBranch(p, cfg, cfg.endFor, fnName);
    p.skipSemis(); expectSeq(p, cfg.endFor); p.skipSemis();
    return [{ kind: "forRange", name, from, to, inclusive: true, body }];
  }
  if (cfg.returnKw && v === cfg.returnKw) {
    p.next();
    const value = p.is(";") || stopsKw(cfg).includes(p.peek().value) || p.eof() ? undefined : p.parseExpr();
    p.skipSemis();
    return [{ kind: "return", value }];
  }
  if (v === "break" || v === "BREAK") { p.next(); p.skipSemis(); return [{ kind: "break" }]; }
  // assignment: name/member/index := expr ; Result := expr ; fnName := expr
  const save = p.pos;
  const e = p.parseExpr();
  if (p.is(cfg.assignOp) || (cfg.assignOp !== "=" && p.is("=") && cfg.id === "dylan")) {
    p.next();
    const value = p.parseExpr();
    p.skipSemis();
    if (e.kind === "name" && (e.name === "Result" || (fnName && e.name === fnName)))
      return [{ kind: "return", value }];
    return [{ kind: "assign", target: e, op: "=", value }];
  }
  void save;
  p.skipSemis();
  return [{ kind: "expr", expr: e }];
}
function stopsKw(cfg: KwCfg): string[] {
  return [...cfg.endIf, ...cfg.endWhile, ...cfg.endFor, cfg.elseKw,
    ...(cfg.elsifKw ? [cfg.elsifKw] : []),
    cfg.kwCase === "upper" ? "END" : "end"];
}
function kwFinish(cfg: KwCfg, decls: Decl[], losses: Losses) {
  const table: Record<string, string> = {};
  for (const n of cfg.printNames) table[n] = "print";
  const module = renameCalls({ decls }, table);
  for (const d of module.decls) if (d.kind === "fn")
    d.body = d.body.filter((st) => !(st.kind === "expr" &&
      ["WriteLn", "Out.Ln", "IO.Put"].includes(flattenName(st.expr) ?? "") &&
      st.expr.kind !== "call"));
  if (cfg.printWidthArg) walkModule(module, (e) => {
    if (e.kind === "call" && flattenName(e.callee) === "print" && e.args.length === 2) {
      losses.t1(`${cfg.id}/print-width`, "print field-width argument dropped");
      e.args = [e.args[0]!];
    }
  });
  return { module, losses };
}
function kwEmit(cfg: KwCfg, module: Module, wrap: (parts: {
  fns: string[]; consts: string[]; structs: string[]; imports: string[];
  mainBody?: string; losses: Losses; stmt: (s: Stmt) => string; expr: (e: Expr) => string;
  type: (t?: Type) => string; body: (ss: Stmt[]) => string;
}) => string) {
  const losses = new Losses();
  emitGate(module, cfg.id, losses, { lambda: false });
  const expr = makeExpr({
    callWrap: { print: (args, s) => cfg.printCall(args.map(s)) },
    op: cfg.kwCase === "upper"
      ? { "&&": "AND", "||": "OR", "!=": "#", "//": "DIV", "%": "MOD" }
      : { "&&": "and", "||": "or", "!=": "/=", "!": "not " },
    trueLit: cfg.kwCase === "upper" ? "TRUE" : "true",
    falseLit: cfg.kwCase === "upper" ? "FALSE" : "false",
    nullLit: cfg.id === "eiffel" ? "Void" : cfg.kwCase === "upper" ? "NIL" : "nil",
  });
  const type = (t?: Type) => kwTypeStr(cfg, t);
  const semi = cfg.semi ? ";" : "";
  const stmt = (s: Stmt): string => {
    switch (s.kind) {
      case "let": return cfg.letStr(s.name, type(s.type ?? (s.init ? inferKind(s.init) : undefined)), s.init ? expr(s.init) : undefined);
      case "assign": return `${expr(s.target)} ${cfg.assignOp} ${s.op === "=" ? expr(s.value) : `(${expr(s.target)} ${s.op[0]} ${expr(s.value)})`}${semi}`;
      case "return": return cfg.returnStr(s.value ? expr(s.value) : undefined);
      case "expr": return `${expr(s.expr)}${semi}`;
      case "if": {
        let out = `${cfg.ifHead(expr(s.cond))}\n${indent(body(s.then))}`;
        if (s.else?.length === 1 && s.else[0]!.kind === "if" && cfg.elsifHead) {
          const inner = s.else[0]!;
          out += `\n${cfg.elsifHead(expr(inner.cond))}\n${indent(body(inner.then))}`;
          if (inner.else) out += `\n${cfg.elseHead}\n${indent(body(inner.else))}`;
        } else if (s.else) out += `\n${cfg.elseHead}\n${indent(body(s.else))}`;
        return out + `\n${cfg.endIfStr}${semi}`;
      }
      case "while": return `${cfg.whileHead(expr(s.cond))}\n${indent(body(s.body))}\n${cfg.endWhileStr}${semi}`;
      case "forRange": return `${cfg.forHead(s.name, expr(s.from), expr(s.to), !!s.inclusive)}\n${indent(body(s.body) + (cfg.forIncrement ? "\n" + cfg.forIncrement(s.name) : ""))}\n${cfg.endForStr}${semi}`;
      case "forEach": losses.t2(`${cfg.id}/foreach`, "forEach has no form in this subset; use an index loop"); return `${cfg.comment} slop T2 ${cfg.id}/foreach`;
      case "forC": losses.t2(`${cfg.id}/for-c`, "C-style for has no form here"); return `${cfg.comment} slop T2 ${cfg.id}/for-c`;
      case "break": return `break${semi}`;
      case "continue": losses.t2(`${cfg.id}/continue`, "continue has no form in this subset"); return `${cfg.comment} slop T2 continue`;
      case "comment": return `${cfg.comment} ${s.text}`;
      case "native": return `${cfg.comment} slop T2 native ${s.lang}`;
    }
  };
  const body = (ss: Stmt[]) => ss.map(stmt).join("\n");
  const { main, rest } = splitEntry(module);
  const fns: string[] = [], consts: string[] = [], structs: string[] = [], imports: string[] = [];
  for (const d of rest) {
    if (d.kind === "fn") fns.push(JSON.stringify(d)); // replaced by wrap via decls below
    else if (d.kind === "const") consts.push(JSON.stringify(d));
    else if (d.kind === "struct" || d.kind === "enum" || d.kind === "alias") structs.push(JSON.stringify(d));
    else if (d.kind === "import") imports.push(d.source);
    else if (d.kind === "comment") consts.push(JSON.stringify(d));
    else losses.t2(`${cfg.id}/${d.kind}`, `${d.kind} decl has no form here`);
  }
  const code = wrap({
    fns, consts, structs, imports,
    mainBody: main ? body(main.body) : undefined,
    losses, stmt, expr, type, body,
  });
  return { code: code.endsWith("\n") ? code : code + "\n", losses };
}
const kwDecl = (s: string): Decl => JSON.parse(s) as Decl;

// Oberon / Modula-2 / Modula-3 share MODULE .. PROCEDURE .. BEGIN .. END.
function moduleLangLift(cfg: KwCfg, source: string, variant: "oberon" | "modula-2" | "modula-3") {
  const losses = new Losses();
  const p = kwParser(cfg, source, losses);
  const decls: Decl[] = [];
  p.expect("MODULE");
  p.ident(); // module name
  p.skipSemis();
  while (!p.eof()) {
    p.skipSemis();
    if (p.eof()) break;
    const v = p.peek().value;
    if (v === "IMPORT" || v === "FROM") {
      if (v === "FROM") { p.next(); const src = p.ident(); p.expect("IMPORT"); 
        const names: string[] = [];
        do { names.push(p.ident()); } while (p.match(","));
        p.skipSemis(); if (src !== "InOut") decls.push({ kind: "import", source: src, names });
      } else {
        p.next();
        do { const src = p.ident(); if (!["Out", "IO"].includes(src)) decls.push({ kind: "import", source: src }); } while (p.match(","));
        p.skipSemis();
      }
      continue;
    }
    if (v === "CONST") {
      p.next();
      while (p.peek().kind === "ident" && p.peek(1).value === "=") {
        const name = p.next().value; p.expect("=");
        decls.push({ kind: "const", name, value: p.parseExpr() });
        p.skipSemis();
      }
      continue;
    }
    if (v === "TYPE") {
      p.next();
      while (p.peek().kind === "ident" && p.peek(1).value === "=") {
        const name = p.next().value; p.expect("=");
        if (p.is("RECORD")) {
          p.next();
          const fields: { name: string; type?: Type }[] = [];
          while (!p.is("END") && !p.eof()) {
            const names = [p.ident()];
            while (p.match(",")) names.push(p.ident());
            p.expect(":");
            const type = parseKwType(p, cfg);
            for (const n of names) fields.push({ name: n, type });
            p.skipSemis();
          }
          p.expect("END"); p.skipSemis();
          decls.push({ kind: "struct", name, fields });
        } else {
          decls.push({ kind: "alias", name, type: parseKwType(p, cfg) });
          p.skipSemis();
        }
      }
      continue;
    }
    if (v === "VAR") {
      const ss = parseKwStmt(p, cfg);
      for (const s of ss) if (s.kind === "let" && s.init)
        decls.push({ kind: "const", name: s.name, type: s.type, value: s.init });
      else if (s.kind === "let") losses.t1(`${cfg.id}/global-var`, `global VAR ${s.name} without initializer dropped`);
      continue;
    }
    if (v === "PROCEDURE") {
      p.next();
      const name = p.ident();
      p.expect("(");
      const params = parseGroupedParams(p, cfg, ")");
      p.expect(")");
      let ret: Type | undefined;
      if (p.match(":")) ret = parseKwType(p, cfg);
      if (variant === "modula-3") p.expect("=");
      p.skipSemis();
      // local VAR decls before BEGIN
      const locals: Stmt[] = [];
      while (p.is("VAR")) locals.push(...parseKwStmt(p, cfg));
      p.expect("BEGIN");
      const body = parseKwStmts(p, cfg, ["END"], name);
      p.expect("END");
      if (p.peek().kind === "ident") p.next(); // END Name
      p.skipSemis();
      decls.push({ kind: "fn", name, params, ret, body: [...locals, ...body] });
      continue;
    }
    if (v === "BEGIN") {
      p.next();
      const body = parseKwStmts(p, cfg, ["END"]);
      p.expect("END");
      if (p.peek().kind === "ident") p.next();
      p.match(".");
      decls.push({ kind: "fn", name: "_main", params: [], body });
      continue;
    }
    if (v === "END") { p.next(); if (p.peek().kind === "ident") p.next(); p.match("."); break; }
    throw new Error(`${cfg.id}: unexpected "${v}" line ${p.peek().span.line}`);
  }
  return kwFinish(cfg, decls, losses);
}
function moduleLangEmit(cfg: KwCfg, module: Module, variant: "oberon" | "modula-2" | "modula-3") {
  return kwEmit(cfg, module, ({ fns, consts, structs, mainBody, losses, expr, type, body }) => {
    const out: string[] = ["MODULE Main;"];
    if (variant === "oberon") out.push("IMPORT Out;");
    if (variant === "modula-2") out.push("FROM InOut IMPORT WriteInt, WriteString, WriteLn;");
    if (variant === "modula-3") out.push("IMPORT IO;");
    for (const s of structs) {
      const d = kwDecl(s);
      if (d.kind === "struct")
        out.push(`TYPE ${d.name} = RECORD\n${indent(d.fields.map((f) => `${f.name}: ${type(f.type)};`).join("\n"))}\nEND;`);
      else if (d.kind === "alias") out.push(`TYPE ${d.name} = ${type(d.type)};`);
      else if (d.kind === "enum") { losses.t1(`${cfg.id}/enum`, "enum emitted as integer constants"); out.push(d.variants.map((v, i) => `CONST ${v} = ${i};`).join("\n")); }
    }
    for (const s of consts) {
      const d = kwDecl(s);
      if (d.kind === "const") out.push(`CONST ${d.name} = ${expr(d.value)};`);
      else if (d.kind === "comment") out.push(`(* ${d.text} *)`);
    }
    for (const s of fns) {
      const d = kwDecl(s) as Extract<Decl, { kind: "fn" }>;
      const params = d.params.map((prm) => `${prm.name}: ${type(prm.type)}`).join("; ");
      const locals = d.body.filter((x) => x.kind === "let" && !x.init);
      const rest = d.body.filter((x) => !locals.includes(x));
      out.push(
        `PROCEDURE ${d.name}(${params})${d.ret && d.ret.kind !== "void" ? `: ${type(d.ret)}` : ""}${variant === "modula-3" ? " =" : ";"}` +
        (locals.length ? `\nVAR ${locals.map((l) => `${(l as Extract<Stmt, { kind: "let" }>).name}: ${type((l as Extract<Stmt, { kind: "let" }>).type)};`).join(" ")}` : "") +
        `\nBEGIN\n${indent(body(rest))}\nEND ${d.name};`);
    }
    if (mainBody !== undefined) out.push(`BEGIN\n${indent(mainBody)}`);
    out.push("END Main.");
    return out.join("\n\n") + "\n";
  });
}
const MODULE_KW = ["module", "import", "from", "const", "type", "var", "procedure",
  "begin", "end", "if", "then", "elsif", "else", "while", "do", "for", "to", "by",
  "return", "record", "array", "of", "and", "or", "not", "div", "mod", "true", "false", "nil"];
function moduleCfg(variant: "oberon" | "modula-2" | "modula-3"): KwCfg {
  const printCall = variant === "oberon"
    ? (args: string[]) => args[0]?.startsWith('"') ? `Out.String(${args[0]})` : `Out.Int(${args[0]}, 0)`
    : variant === "modula-2"
      ? (args: string[]) => args[0]?.startsWith('"') ? `WriteString(${args[0]})` : `WriteInt(${args[0]}, 0)`
      : (args: string[]) => args[0]?.startsWith('"') ? `IO.Put(${args[0]})` : `IO.PutInt(${args[0]})`;
  return {
    id: variant, name: variant === "oberon" ? "Oberon" : variant === "modula-2" ? "Modula-2" : "Modula-3",
    extensions: variant === "oberon" ? ["ob", "lim"] : variant === "modula-2" ? ["def"] : ["m3", "i3"],
    semantics: sem({ intOverflow: "wrap", division: "floor", truthiness: "strict-bool", null: "nil", string: "bytes", async: "none", memory: variant === "modula-3" ? "gc" : "manual" }),
    kwCase: "upper", keywords: MODULE_KW, assignOp: ":=",
    ifThen: "THEN", elsifKw: "ELSIF", elseKw: "ELSE", endIf: ["END"],
    whileDo: "DO", endWhile: ["END"], forStyle: "to-do", endFor: ["END"],
    beginEnd: false, returnKw: "RETURN", localDecl: "var-colon", declTypes: [],
    printNames: variant === "oberon" ? ["Out.Int", "Out.String"] : variant === "modula-2" ? ["WriteInt", "WriteString"] : ["IO.PutInt", "IO.Put"],
    printWidthArg: variant !== "modula-3",
    semi: true, comment: "(*",
    typeEmit: { int: "INTEGER", float: "REAL", bool: "BOOLEAN", string: "ARRAY OF CHAR", void: "INTEGER", any: "INTEGER" },
    ifHead: (c) => `IF ${c} THEN`, elsifHead: (c) => `ELSIF ${c} THEN`,
    elseHead: "ELSE", endIfStr: "END",
    whileHead: (c) => `WHILE ${c} DO`, endWhileStr: "END",
    forHead: (n, f, t, incl) => `FOR ${n} := ${f} TO ${incl ? t : `(${t} - 1)`} DO`, endForStr: "END",
    letStr: (n, t, init) => init ? `${n} := ${init};` : `VAR ${n}: ${t};`,
    returnStr: (v) => `RETURN${v ? " " + v : ""};`,
    printCall,
    t2: [[/\bREPEAT\b/i, "repeat", "REPEAT..UNTIL is native-only in this subset"],
         [/\bCASE\b/i, "case", "CASE is native-only in this subset"],
         [/\bPOINTER\b/i, "pointer", "pointers are native-only"],
         ...(variant === "modula-3" ? [[/\bOBJECT\b/i, "object", "OBJECT types are native-only"], [/\bTRY\b/i, "try", "TRY/EXCEPT is native-only"]] as T2Pat[] : [])],
  };
}
for (const variant of ["oberon", "modula-2", "modula-3"] as const) {
  const cfg = moduleCfg(variant);
  define({
    id: `lang/${variant}`, name: cfg.name, extensions: cfg.extensions, semantics: cfg.semantics,
    lift: (s) => moduleLangLift(cfg, s, variant),
    emit: (m) => moduleLangEmit(cfg, m, variant), t2: cfg.t2,
  });
}

// Dylan
const dylanCfg: KwCfg = {
  id: "dylan", name: "Dylan", extensions: ["dylan", "lid"],
  semantics: sem({ intOverflow: "bigint", division: "trunc", truthiness: "python", null: "nil", string: "utf8", async: "none", memory: "gc" }),
  kwCase: "lower",
  keywords: ["define", "method", "function", "constant", "variable", "class", "slot",
    "if", "else", "elseif", "end", "while", "for", "from", "below", "to", "through",
    "let", "and", "or", "not", "true", "false", "nil", "block"],
  assignOp: ":=", ifThen: null, elsifKw: "elseif", elseKw: "else", endIf: ["end", "if"],
  whileDo: null, endWhile: ["end", "while"], forStyle: "from-below", endFor: ["end", "for"],
  beginEnd: false, returnKw: null, localDecl: "let-eq", declTypes: [],
  printNames: ["format_out"], printWidthArg: true,
  semi: true, comment: "//",
  typeEmit: { int: "<integer>", float: "<float>", bool: "<boolean>", string: "<string>", void: "<object>", any: "<object>" },
  ifHead: (c) => `if (${c})`, elsifHead: (c) => `elseif (${c})`, elseHead: "else", endIfStr: "end if",
  whileHead: (c) => `while (${c})`, endWhileStr: "end while",
  forHead: (n, f, t, incl) => `for (${n} from ${f} ${incl ? "through" : "below"} ${t})`, endForStr: "end for",
  letStr: (n, _t, init) => `let ${n} = ${init ?? "#f"};`,
  returnStr: (v) => `${v ?? "#f"};`,
  printCall: (args) => `format-out("%s\\n", ${args[0]})`,
  t2: [[/define\s+macro/, "macro", "define macro is native-only"],
       [/define\s+generic/, "generic", "generic functions/dispatch are native-only in this subset"],
       [/\bblock\s*\(/, "block", "block/exit is native-only"]],
};
export const dylan = define({
  id: "lang/dylan", name: "Dylan", extensions: dylanCfg.extensions, semantics: dylanCfg.semantics, t2: dylanCfg.t2,
  lift(source) {
    const losses = new Losses();
    const p = kwParser(dylanCfg, source.replace(/format-out/g, "format_out"), losses);
    // Dylan #t/#f literals
    p.toks = p.toks.flatMap((t, i, a) =>
      t.value === "#" && ["t", "f"].includes(a[i + 1]?.value ?? "")
        ? [{ ...t, kind: "ident" as const, value: a[i + 1]!.value === "t" ? "true" : "false" }]
        : ["t", "f"].includes(t.value) && a[i - 1]?.value === "#" ? [] : [t]);
    const decls: Decl[] = [];
    while (!p.eof()) {
      p.skipSemis();
      if (p.eof()) break;
      if (p.is("define")) {
        p.next();
        const what = p.next().value;
        if (what === "method" || what === "function") {
          const name = p.ident();
          p.expect("(");
          const params = parseGroupedParams(p, dylanCfg, ")");
          p.expect(")");
          let ret: Type | undefined;
          if (p.match("=>")) { p.expect("("); ret = parseKwType(p, dylanCfg); p.expect(")"); }
          const body = parseKwStmts(p, dylanCfg, ["end"], name);
          p.expect("end");
          if (p.is("method") || p.is("function")) p.next();
          p.skipSemis();
          if (name !== "main" && body.length && body[body.length - 1]!.kind === "expr")
            body[body.length - 1] = { kind: "return", value: (body[body.length - 1] as Extract<Stmt, { kind: "expr" }>).expr };
          decls.push({ kind: "fn", name, params, ret, body });
        } else if (what === "constant" || what === "variable") {
          const name = p.ident().replace(/^\$|\*$/g, "").replace(/^\*/, "");
          if (p.is("::")) { p.next(); parseKwType(p, dylanCfg); }
          p.expect("=");
          decls.push({ kind: "const", name, value: p.parseExpr() });
          p.skipSemis();
        } else if (what === "class") {
          const name = p.ident().replace(/^<|>$/g, "");
          while (!p.is("slot") && !p.is("end") && !p.eof()) p.next();
          const fields: { name: string; type?: Type }[] = [];
          while (p.is("slot")) {
            p.next();
            const fname = p.ident();
            let type: Type | undefined;
            if (p.is("::")) { p.next(); type = parseKwType(p, dylanCfg); }
            fields.push({ name: fname, type });
            p.skipSemis();
          }
          p.expect("end");
          if (p.is("class")) p.next();
          p.skipSemis();
          decls.push({ kind: "struct", name, fields });
        } else throw new Error(`dylan: define ${what} is outside this subset`);
        continue;
      }
      const ss = parseKwStmt(p, dylanCfg);
      for (const s of ss) pushMain(decls, s);
    }
    // format-out("%d\n", x): first arg is a format string, drop it (T1)
    // a trailing main(); call is the entry invocation, not a statement
    const hasMainFn = decls.some((d) => d.kind === "fn" && d.name === "main");
    const cleaned = decls.filter((d) => !(hasMainFn && d.kind === "fn" && d.name === "_main" &&
      d.body.length === 1 && d.body[0]!.kind === "expr" &&
      d.body[0]!.expr.kind === "call" && flattenName(d.body[0]!.expr.callee) === "main"));
    const module = renameCalls({ decls: cleaned }, { format_out: "print" });
    walkModule(module, (e) => {
      if (e.kind === "call" && flattenName(e.callee) === "print" && e.args.length === 2 && e.args[0]!.kind === "string") {
        losses.t1("dylan/print-format", "format-out format string dropped");
        e.args = [e.args[1]!];
      }
    });
    return { module, losses };
  },
  emit(module) {
    return kwEmit(dylanCfg, module, ({ fns, consts, structs, mainBody, expr, body }) => {
      const out: string[] = [];
      for (const s of structs) {
        const d = kwDecl(s);
        if (d.kind === "struct")
          out.push(`define class <${d.name.toLowerCase()}> (<object>)\n${indent(d.fields.map((f) => `slot ${f.name};`).join("\n"))}\nend class;`);
        else if (d.kind === "enum") out.push(d.variants.map((v, i) => `define constant $${v} = ${i};`).join("\n"));
      }
      for (const s of consts) {
        const d = kwDecl(s);
        if (d.kind === "const") out.push(`define constant $${d.name} = ${expr(d.value)};`);
        else if (d.kind === "comment") out.push(`// ${d.text}`);
      }
      for (const s of fns) {
        const d = kwDecl(s) as Extract<Decl, { kind: "fn" }>;
        out.push(`define method ${d.name} (${d.params.map((prm) => prm.name).join(", ")})\n${indent(body(d.body))}\nend method;`);
      }
      if (mainBody !== undefined)
        out.push(`define function main ()\n${indent(mainBody)}\nend function;\n\nmain();`);
      return out.join("\n\n") + "\n";
    });
  },
});

// Eiffel
const eiffelCfg: KwCfg = {
  id: "eiffel", name: "Eiffel", extensions: ["e"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "option", string: "utf8", async: "none", memory: "gc" }),
  kwCase: "lower",
  keywords: ["class", "create", "feature", "do", "end", "local", "if", "then", "elseif",
    "else", "from", "until", "loop", "and", "or", "not", "true", "false", "require",
    "ensure", "invariant", "inherit", "agent", "once"],
  assignOp: ":=", ifThen: "then", elsifKw: "elseif", elseKw: "else", endIf: ["end"],
  whileDo: null, endWhile: ["end"], forStyle: "none", endFor: ["end"],
  beginEnd: false, returnKw: null, localDecl: "none", declTypes: [],
  printNames: ["print", "io.put_string", "io.put_integer"],
  semi: false, comment: "--",
  typeEmit: { int: "INTEGER", float: "REAL", bool: "BOOLEAN", string: "STRING", void: "INTEGER", any: "ANY" },
  ifHead: (c) => `if ${c} then`, elsifHead: (c) => `elseif ${c} then`,
  elseHead: "else", endIfStr: "end",
  whileHead: (c) => `from\nuntil ${c}\nloop`, endWhileStr: "end",
  forHead: (n, f, t, incl) => `from ${n} := ${f}\nuntil ${n} ${incl ? ">" : ">="} ${t}\nloop`, endForStr: "end",
  forIncrement: (n) => `${n} := ${n} + 1`,
  letStr: (n, t, init) => init ? `${n} := ${init}` : `${n}: ${t}`,
  returnStr: (v) => `Result := ${v ?? "0"}`,
  printCall: (args) => `print (${args[0]})`,
  t2: [[/\brequire\b|\bensure\b|\binvariant\b/, "contract", "design-by-contract clauses are native-only"],
       [/\binherit\b/, "inherit", "inheritance is native-only in this subset"],
       [/\bagent\b/, "agent", "agents are native-only"]],
};
export const eiffel = define({
  id: "lang/eiffel", name: "Eiffel", extensions: ["e"], semantics: eiffelCfg.semantics, t2: eiffelCfg.t2,
  lift(source) {
    const losses = new Losses();
    const p = kwParser(eiffelCfg, source, losses);
    const decls: Decl[] = [];
    p.expect("class");
    p.ident(); // class name
    let entry = "make";
    while (!p.eof()) {
      p.skipSemis();
      if (p.eof()) break;
      const v = p.peek().value;
      if (v === "create") { p.next(); entry = p.ident(); continue; }
      if (v === "feature") { p.next(); if (p.is("{")) skipBalanced(p, "{", "}"); continue; }
      if (v === "end") { p.next(); break; }
      // routine or attribute
      const name = p.ident();
      let params: Param[] = [];
      if (p.match("(")) { params = parseGroupedParams(p, eiffelCfg, ")"); p.expect(")"); }
      let ret: Type | undefined;
      if (p.match(":")) ret = parseKwType(p, eiffelCfg);
      const locals: Stmt[] = [];
      if (p.match("local")) {
        while (p.peek().kind === "ident" && p.peek(1).value === ":") {
          const names = [p.next().value];
          p.expect(":");
          const type = parseKwType(p, eiffelCfg);
          for (const n of names) locals.push({ kind: "let", name: n, type, mutable: true });
          p.skipSemis();
        }
      }
      if (p.match("do")) {
        const body = parseEiffelBody(p, name);
        p.expect("end");
        const all = [...locals, ...body];
        if (name === entry) decls.push({ kind: "fn", name: "_main", params: [], body: all });
        else decls.push({ kind: "fn", name, params, ret, body: all });
      } else if (ret) {
        decls.push({ kind: "const", name, type: ret, value: { kind: "int", value: 0 } });
        losses.t1("eiffel/attribute", `attribute ${name} lowered to a zero const (no initializer in source)`);
      } else throw new Error(`eiffel: unexpected routine shape for ${name}`);
    }
    return kwFinish(eiffelCfg, decls, losses);
    function parseEiffelBody(pp: Parser, fnName: string): Stmt[] {
      const body: Stmt[] = [];
      for (;;) {
        pp.skipSemis();
        if (pp.eof() || pp.is("end")) break;
        if (pp.is("from")) {
          pp.next();
          const init = parseKwStmts(pp, eiffelCfg, ["until"], fnName);
          pp.expect("until");
          const condE = pp.parseExpr();
          pp.expect("loop");
          const loopBody = parseEiffelBody(pp, fnName);
          pp.expect("end");
          body.push(...init, { kind: "while", cond: { kind: "unary", op: "!", expr: condE }, body: loopBody });
          continue;
        }
        body.push(...parseKwStmt(pp, eiffelCfg, fnName));
      }
      return body;
    }
  },
  emit(module) {
    // while/for need the from/until/loop shape; kwEmit templates cover it,
    // but the condition must be negated for while.
    const negated: Module = JSON.parse(JSON.stringify(module)) as Module;
    const neg = (ss: Stmt[]) => ss.forEach((s) => {
      if (s.kind === "while") { s.cond = { kind: "unary", op: "!", expr: s.cond }; neg(s.body); }
      if (s.kind === "if") { neg(s.then); if (s.else) neg(s.else); }
      if (s.kind === "forRange" || s.kind === "forEach") neg(s.body);
    });
    for (const d of negated.decls) if (d.kind === "fn") neg(d.body);
    return kwEmit(eiffelCfg, negated, ({ fns, consts, mainBody, losses, expr, type, body }) => {
      const routines: string[] = [];
      for (const s of consts) {
        const d = kwDecl(s);
        if (d.kind === "const") routines.push(`${d.name}: ${type(d.type ?? inferKind(d.value))}`);
        else if (d.kind === "comment") routines.push(`-- ${d.text}`);
      }
      for (const s of fns) {
        const d = kwDecl(s) as Extract<Decl, { kind: "fn" }>;
        const locals = d.body.filter((x) => x.kind === "let" && !x.init);
        const rest = d.body.filter((x) => !locals.includes(x));
        routines.push(
          `${d.name}${d.params.length ? ` (${d.params.map((prm) => `${prm.name}: ${type(prm.type)}`).join("; ")})` : ""}` +
          `${d.ret && d.ret.kind !== "void" ? `: ${type(d.ret)}` : ""}` +
          (locals.length ? `\n  local\n${indent(locals.map((l) => `${(l as Extract<Stmt, { kind: "let" }>).name}: ${type((l as Extract<Stmt, { kind: "let" }>).type)}`).join("\n"))}` : "") +
          `\n  do\n${indent(body(rest))}\n  end`);
      }
      routines.push(`make\n  do\n${indent(mainBody ?? "")}\n  end`);
      void losses; void expr;
      return `class MAIN\n\ncreate make\n\nfeature\n\n${indent(routines.join("\n\n"))}\n\nend\n`;
    });
  },
});

// Simula
const simulaCfg: KwCfg = {
  id: "simula", name: "Simula", extensions: ["sim"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "nil", string: "bytes", async: "goroutine", memory: "gc" }),
  kwCase: "upper",
  keywords: ["begin", "end", "procedure", "integer", "real", "boolean", "text",
    "if", "then", "else", "while", "do", "for", "step", "until", "and", "or", "not",
    "true", "false", "class", "ref", "new", "inspect", "activate"],
  assignOp: ":=", ifThen: "THEN", elseKw: "ELSE", endIf: [],
  whileDo: "DO", endWhile: [], forStyle: "step-until", endFor: [],
  beginEnd: true, returnKw: null, localDecl: "type-first",
  declTypes: ["INTEGER", "REAL", "BOOLEAN", "TEXT"],
  printNames: ["OutInt", "OutText", "OutReal"], printWidthArg: true,
  semi: true, comment: "COMMENT",
  typeEmit: { int: "INTEGER", float: "REAL", bool: "BOOLEAN", string: "TEXT", void: "INTEGER", any: "INTEGER" },
  ifHead: (c) => `IF ${c} THEN BEGIN`, elseHead: "END ELSE BEGIN", endIfStr: "END",
  whileHead: (c) => `WHILE ${c} DO BEGIN`, endWhileStr: "END",
  forHead: (n, f, t, incl) => `FOR ${n} := ${f} STEP 1 UNTIL ${incl ? t : `(${t} - 1)`} DO BEGIN`, endForStr: "END",
  letStr: (n, t, init) => init ? `${n} := ${init};` : `${t} ${n};`,
  returnStr: (v) => `__result := ${v ?? "0"};`,
  printCall: (args) => args[0]?.startsWith('"') ? `OutText(${args[0]})` : `OutInt(${args[0]}, 0)`,
  t2: [[/\bCLASS\b/i, "class", "Simula classes/coroutines are native-only in this subset"],
       [/\bINSPECT\b/i, "inspect", "INSPECT is native-only"],
       [/\bACTIVATE\b/i, "activate", "coroutine activation is native-only"]],
};
export const simula = define({
  id: "lang/simula", name: "Simula", extensions: ["sim"], semantics: simulaCfg.semantics, t2: simulaCfg.t2,
  lift(source) {
    const losses = new Losses();
    const p = kwParser(simulaCfg, source, losses);
    const decls: Decl[] = [];
    const mainBody: Stmt[] = [];
    p.expect("BEGIN");
    while (!p.eof() && !p.is("END")) {
      p.skipSemis();
      if (p.is("END") || p.eof()) break;
      // [TYPE] PROCEDURE name(params); [param type decls;] BEGIN .. END;
      const save = p.pos;
      let ret: Type | undefined;
      if (simulaCfg.declTypes.includes(p.peek().value) && p.peek(1).value === "PROCEDURE") {
        ret = typeKind(p.next().value);
      }
      if (p.is("PROCEDURE")) {
        p.next();
        const name = p.ident();
        p.expect("(");
        const paramNames: string[] = [];
        while (!p.is(")") && !p.eof()) { paramNames.push(p.ident()); if (!p.match(",")) break; }
        p.expect(")");
        p.skipSemis();
        const paramTypes = new Map<string, Type>();
        while (simulaCfg.declTypes.includes(p.peek().value) && p.peek(1).kind === "ident") {
          const t = typeKind(p.next().value);
          do { paramTypes.set(p.ident(), t); } while (p.match(","));
          p.skipSemis();
        }
        p.expect("BEGIN");
        const body = parseKwStmts(p, simulaCfg, ["END"], name);
        p.expect("END");
        p.skipSemis();
        decls.push({
          kind: "fn", name, ret,
          params: paramNames.map((n) => ({ name: n, type: paramTypes.get(n) })),
          body,
        });
        continue;
      }
      p.pos = save;
      mainBody.push(...parseKwStmt(p, simulaCfg));
    }
    p.expect("END");
    if (mainBody.length) decls.push({ kind: "fn", name: "_main", params: [], body: mainBody });
    return kwFinish(simulaCfg, decls, losses);
  },
  emit(module) {
    // returnStr uses __result; rename per-fn in wrap by string replace on fn name
    return kwEmit(simulaCfg, module, ({ fns, consts, mainBody, expr, type, body }) => {
      const parts: string[] = [];
      for (const s of consts) {
        const d = kwDecl(s);
        if (d.kind === "const") parts.push(`${type(d.type ?? inferKind(d.value))} ${d.name};\n${d.name} := ${expr(d.value)};`);
        else if (d.kind === "comment") parts.push(`COMMENT ${d.text};`);
      }
      for (const s of fns) {
        const d = kwDecl(s) as Extract<Decl, { kind: "fn" }>;
        const paramDecls = d.params.length
          ? `\n${indent(d.params.map((prm) => `${type(prm.type)} ${prm.name};`).join("\n"))}` : "";
        parts.push(
          `${d.ret && d.ret.kind !== "void" ? type(d.ret) + " " : ""}PROCEDURE ${d.name}(${d.params.map((prm) => prm.name).join(", ")});${paramDecls}\nBEGIN\n${indent(body(d.body).replaceAll("__result", d.name))}\nEND;`);
      }
      if (mainBody) parts.push(mainBody);
      return `BEGIN\n${indent(parts.join("\n\n"))}\nEND\n`;
    });
  },
});

// ALGOL 68 subset
const algolCfg: KwCfg = {
  id: "algol", name: "ALGOL", extensions: ["alg", "a68"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "nil", string: "bytes", async: "none", memory: "gc" }),
  kwCase: "lower",
  keywords: ["proc", "int", "real", "bool", "string", "void", "if", "then", "elif",
    "else", "fi", "while", "do", "od", "for", "to", "and", "or", "not", "true", "false",
    "begin", "end", "print", "newline", "skip"],
  assignOp: ":=", ifThen: "then", elsifKw: "elif", elseKw: "else", endIf: ["fi"],
  whileDo: "do", endWhile: ["od"], forStyle: "to-do-paren", endFor: ["od"],
  beginEnd: false, returnKw: null, localDecl: "type-eq",
  declTypes: ["int", "real", "bool", "string"],
  printNames: ["print"],
  semi: true, comment: "#",
  typeEmit: { int: "int", float: "real", bool: "bool", string: "string", void: "void", any: "int" },
  ifHead: (c) => `if ${c} then`, elsifHead: (c) => `elif ${c} then`,
  elseHead: "else", endIfStr: "fi",
  whileHead: (c) => `while ${c} do`, endWhileStr: "od",
  forHead: (n, f, t, incl) => `for ${n} := ${f} to ${incl ? t : `(${t} - 1)`} do`, endForStr: "od",
  letStr: (n, t, init) => `${t} ${n} := ${init ?? "0"};`,
  returnStr: (v) => `${v ?? "skip"};`,
  printCall: (args) => `print((${args[0]}, newline))`,
  t2: [[/\bunion\b/, "union", "union modes are native-only"],
       [/\bstruct\b/, "struct", "struct modes are native-only in this subset"],
       [/\bgoto\b/, "goto", "goto/labels are native-only"]],
};
export const algol = define({
  id: "lang/algol", name: "ALGOL", extensions: ["alg", "a68"], semantics: algolCfg.semantics, t2: algolCfg.t2,
  lift(source) {
    const losses = new Losses();
    // print((x, newline)) -> print(x)
    const cleaned = source.replace(/print\(\((.+),\s*newline\)\)/g, "print($1)");
    const p = kwParser(algolCfg, cleaned, losses);
    const decls: Decl[] = [];
    while (!p.eof()) {
      p.skipSemis();
      if (p.eof()) break;
      if (p.is("proc")) {
        p.next();
        const name = p.ident();
        p.expect("=");
        p.expect("(");
        const params: Param[] = [];
        while (!p.is(")") && !p.eof()) {
          const t = parseKwType(p, algolCfg);
          params.push({ name: p.ident(), type: t });
          if (!p.match(",")) break;
        }
        p.expect(")");
        const ret = parseKwType(p, algolCfg);
        p.expect(":");
        let body: Stmt[];
        if (p.match("(")) {
          body = parseKwStmts(p, algolCfg, [")"], name);
          p.expect(")");
        } else {
          const e = p.parseExpr();
          body = [{ kind: "return", value: e }];
        }
        p.skipSemis();
        if (body.length && body[body.length - 1]!.kind === "expr" && ret.kind !== "void")
          body[body.length - 1] = { kind: "return", value: (body[body.length - 1] as Extract<Stmt, { kind: "expr" }>).expr };
        decls.push({ kind: "fn", name, params, ret: ret.kind === "void" ? undefined : ret, body });
        continue;
      }
      const ss = parseKwStmt(p, algolCfg);
      for (const s of ss) {
        if (s.kind === "let" && s.init && decls.every((d) => d.kind !== "fn" || d.name !== "_main"))
          pushMain(decls, s);
        else pushMain(decls, s);
      }
    }
    return kwFinish(algolCfg, decls, losses);
  },
  emit(module) {
    return kwEmit(algolCfg, module, ({ fns, consts, mainBody, expr, type, body }) => {
      const out: string[] = [];
      for (const s of consts) {
        const d = kwDecl(s);
        if (d.kind === "const") out.push(`${type(d.type ?? inferKind(d.value))} ${d.name} := ${expr(d.value)};`);
        else if (d.kind === "comment") out.push(`# ${d.text} #`);
      }
      for (const s of fns) {
        const d = kwDecl(s) as Extract<Decl, { kind: "fn" }>;
        const params = d.params.map((prm) => `${type(prm.type)} ${prm.name}`).join(", ");
        const ret = d.ret && d.ret.kind !== "void" ? type(d.ret) : "void";
        out.push(d.body.length === 1 && d.body[0]!.kind === "return"
          ? `proc ${d.name} = (${params}) ${ret}: ${expr((d.body[0] as Extract<Stmt, { kind: "return" }>).value ?? { kind: "int", value: 0 })};`
          : `proc ${d.name} = (${params}) ${ret}: (\n${indent(body(d.body))}\n);`);
      }
      if (mainBody) out.push(mainBody);
      return out.join("\n\n") + "\n";
    });
  },
});

// ---------------------------------------------------------------- array family
// J / k / q / BQN / Uiua: explicit-definition subsets. Tacit trains and
// array operators beyond scalar arithmetic refuse T2 instead of approximating.
// All evaluate right-to-left; emit parenthesises to preserve IR grouping.
type ArrayCfg = {
  id: string; name: string; extensions: string[]; semantics: Semantics;
  ops: Record<string, string>;      // source op -> IR op
  emitOps: Record<string, string>;  // IR op -> source op
  printName: string;
  t2: T2Pat[];
};
function arrayExpr(cfg: ArrayCfg, e: Expr, subst: Record<string, string> = {}): string {
  switch (e.kind) {
    case "int": return e.value < 0 ? (cfg.id === "j" ? `_${-e.value}` : cfg.id === "bqn" || cfg.id === "uiua" ? `¯${-e.value}` : String(e.value)) : String(e.value);
    case "float": return String(e.value);
    case "bool": return cfg.id === "j" || cfg.id === "bqn" || cfg.id === "uiua" ? (e.value ? "1" : "0") : e.value ? "1b" : "0b";
    case "string": return cfg.id === "j" ? `'${e.value.replace(/'/g, "''")}'` : JSON.stringify(e.value);
    case "null": return cfg.id === "k" || cfg.id === "q" ? "::" : "0";
    case "name": return subst[e.name] ?? e.name;
    case "array": return cfg.id === "bqn" ? `⟨${e.items.map((i) => arrayExpr(cfg, i, subst)).join(", ")}⟩`
      : cfg.id === "uiua" ? `[${e.items.map((i) => arrayExpr(cfg, i, subst)).join(" ")}]`
      : `(${e.items.map((i) => arrayExpr(cfg, i, subst)).join(cfg.id === "j" ? " " : ";")})`;
    case "map": return `(${e.entries.map((en) => `${arrayExpr(cfg, en.key, subst)};${arrayExpr(cfg, en.value, subst)}`).join(";")})`;
    case "binary": return `(${arrayExpr(cfg, e.left, subst)} ${cfg.emitOps[e.op] ?? e.op} ${arrayExpr(cfg, e.right, subst)})`;
    case "unary": return e.op === "-" ? `(0 - ${arrayExpr(cfg, e.expr, subst)})` : `(${cfg.emitOps[e.op] ?? e.op} ${arrayExpr(cfg, e.expr, subst)})`;
    case "call": {
      const flat = flattenName(e.callee);
      if (flat === "print") return `${cfg.printName} ${e.args.map((a) => arrayExpr(cfg, a, subst)).join(" ")}`;
      const callee = flat ?? arrayExpr(cfg, e.callee, subst);
      if (cfg.id === "k" || cfg.id === "q")
        return `${callee}[${e.args.map((a) => arrayExpr(cfg, a, subst)).join(";")}]`;
      if (cfg.id === "uiua")
        return `${callee} ${e.args.map((a) => arrayExpr(cfg, a, subst)).join(" ")}`;
      if (e.args.length === 2) return `(${arrayExpr(cfg, e.args[0]!, subst)} ${callee} ${arrayExpr(cfg, e.args[1]!, subst)})`;
      if (e.args.length === 1) return `(${callee} ${arrayExpr(cfg, e.args[0]!, subst)})`;
      return `(${callee} ${e.args.map((a) => arrayExpr(cfg, a, subst)).join(" ")})`;
    }
    case "member": return `${arrayExpr(cfg, e.object, subst)}.${e.name}`;
    case "index": return cfg.id === "k" || cfg.id === "q"
      ? `${arrayExpr(cfg, e.object, subst)}[${arrayExpr(cfg, e.index, subst)}]`
      : `(${arrayExpr(cfg, e.index, subst)} { ${arrayExpr(cfg, e.object, subst)})`;
    case "interp": return e.parts.map((p) => typeof p === "string" ? JSON.stringify(p) : arrayExpr(cfg, p, subst)).join(", ");
    case "lambda": return arrayExpr(cfg, Array.isArray(e.body) ? { kind: "int", value: 0 } : e.body, subst);
    case "await": return arrayExpr(cfg, e.expr, subst);
    case "native": return `0`;
  }
}
/** Right-to-left expression parser over a token list for array languages. */
function arrayParseExpr(cfg: ArrayCfg, toks: string[], arities: Map<string, number>): Expr {
  let pos = 0;
  const peek = () => toks[pos];
  const isOp = (t?: string) => t !== undefined && t in cfg.ops;
  function parseExpr(): Expr {
    const left = parseTerm();
    if (isOp(peek())) {
      const op = cfg.ops[toks[pos++]!]!;
      const right = parseExpr(); // right-to-left
      return { kind: "binary", op, left, right };
    }
    // dyadic verb call: a name b
    if (peek() !== undefined && arities.get(peek()!) === 2) {
      const name = toks[pos++]!;
      const right = parseExpr();
      return { kind: "call", callee: { kind: "name", name }, args: [left, right] };
    }
    return left;
  }
  function parseTerm(): Expr {
    const t = toks[pos++];
    if (t === undefined) throw new Error(`${cfg.id}: unexpected end of expression`);
    if (t === "(") {
      // k/q list (1;2;3) or grouping
      const first = parseExpr();
      if (peek() === ";") {
        const items = [first];
        while (peek() === ";") { pos++; items.push(parseExpr()); }
        if (toks[pos++] !== ")") throw new Error(`${cfg.id}: expected )`);
        return { kind: "array", items };
      }
      if (toks[pos++] !== ")") throw new Error(`${cfg.id}: expected )`);
      return first;
    }
    if (t === "⟨" || (t === "[" && cfg.id === "uiua")) {
      const close = t === "⟨" ? "⟩" : "]";
      const items: Expr[] = [];
      while (peek() !== close && peek() !== undefined) {
        items.push(parseExpr());
        if (peek() === ",") pos++;
      }
      pos++;
      return { kind: "array", items };
    }
    if (/^_?\d/.test(t) || /^¯\d/.test(t)) {
      const neg = t.startsWith("_") || t.startsWith("¯");
      const num = t.slice(neg ? 1 : 0);
      const v = parseFloat(num) * (neg ? -1 : 1);
      return Number.isInteger(v) ? { kind: "int", value: v } : { kind: "float", value: v };
    }
    if (t.startsWith('"') || (cfg.id === "j" && t.startsWith("'")))
      return { kind: "string", value: t.slice(1, -1).replace(/''/g, "'") };
    if (t === cfg.printName || (cfg.id === "uiua" && (t === "&p" || t === "&show"))) {
      return { kind: "call", callee: { kind: "name", name: "print" }, args: [parseExpr()] };
    }
    const arity = arities.get(t);
    if (arity !== undefined && (cfg.id === "k" || cfg.id === "q") && peek() === "[") {
      pos++;
      const args: Expr[] = [];
      while (peek() !== "]" && peek() !== undefined) {
        args.push(parseExpr());
        if (peek() === ";") pos++; else break;
      }
      pos++; // ]
      return { kind: "call", callee: { kind: "name", name: t }, args };
    }
    if (arity === 1) {
      return { kind: "call", callee: { kind: "name", name: t }, args: [parseTerm()] };
    }
    if (arity === 2 && cfg.id === "uiua") {
      return { kind: "call", callee: { kind: "name", name: t }, args: [parseTerm(), parseTerm()] };
    }
    if (peek() === "[" && (cfg.id === "k" || cfg.id === "q")) {
      pos++;
      const idx = parseExpr();
      if (toks[pos++] !== "]") throw new Error(`${cfg.id}: expected ]`);
      return { kind: "index", object: { kind: "name", name: t }, index: idx };
    }
    return { kind: "name", name: t };
  }
  const e = parseExpr();
  if (pos < toks.length) throw new Error(`${cfg.id}: trailing "${toks[pos]}" in expression`);
  return e;
}
function arrayToks(cfg: ArrayCfg, s: string): string[] {
  const toks: string[] = [];
  let i = 0;
  const opList = Object.keys(cfg.ops).sort((a, b) => b.length - a.length);
  while (i < s.length) {
    const c = s[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (c === '"' || (cfg.id === "j" && c === "'")) {
      let j = i + 1;
      while (j < s.length && s[j] !== c) j++;
      toks.push(s.slice(i, j + 1)); i = j + 1; continue;
    }
    if ("()[]⟨⟩;,⋄".includes(c)) { toks.push(c); i++; continue; }
    const op = opList.find((o) => s.startsWith(o, i) && !/[A-Za-z]/.test(o[0]!));
    if (op) { toks.push(op); i += op.length; continue; }
    const word = s.slice(i).match(/^[A-Za-z_][\w.]*/);
    if (word) { toks.push(word[0]); i += word[0].length; continue; }
    const num = s.slice(i).match(/^[_¯]?\d+(?:\.\d+)?/);
    if (num) { toks.push(num[0]); i += num[0].length; continue; }
    if (s.startsWith("&p", i) || s.startsWith("&show", i)) {
      const m = s.slice(i).match(/^&(p|show)/)!;
      toks.push(m[0]); i += m[0].length; continue;
    }
    if (s.startsWith("•Show", i)) { toks.push("•Show"); i += 5; continue; }
    if ("•𝕨𝕩←↩".includes(c)) { toks.push(c); i++; continue; }
    i++;
  }
  return toks;
}
const J_CFG: ArrayCfg = {
  id: "j", name: "J", extensions: ["j", "ijt"],
  semantics: sem({ intOverflow: "bigint", division: "float", truthiness: "strict-bool", null: "none", string: "utf8", async: "none", memory: "gc" }),
  ops: { "+": "+", "-": "-", "*": "*", "%": "/", "|": "%", "=": "==", "<": "<", ">": ">", "<:": "<=", ">:": ">=", "~:": "!=" },
  emitOps: { "+": "+", "-": "-", "*": "*", "/": "%", "%": "|", "==": "=", "<": "<", ">": ">", "<=": "<:", ">=": ">:", "!=": "~:" },
  printName: "echo",
  t2: [[/[@&]/, "tacit", "tacit composition (@ &) is native-only"],
       [/\bNB\./, "comment", "NB. comments are outside this subset"]],
};
const K_CFG: ArrayCfg = {
  id: "k", name: "K", extensions: ["k"],
  semantics: sem({ intOverflow: "wrap", division: "float", truthiness: "strict-bool", null: "none", string: "utf8", async: "none", memory: "gc" }),
  ops: { "+": "+", "-": "-", "*": "*", "%": "/", "=": "==", "<": "<", ">": ">", "<=": "<=", ">=": ">=", "<>": "!=" },
  emitOps: { "+": "+", "-": "-", "*": "*", "/": "%", "==": "=", "<": "<", ">": ">", "<=": "<=", ">=": ">=", "!=": "<>" },
  printName: "show",
  t2: [[/`/, "symbol", "symbols (`x) are native-only in this subset"],
       [/'/, "adverb", "adverbs (') are native-only"]],
};
const Q_CFG: ArrayCfg = {
  ...K_CFG, id: "q", name: "q (kdb+)", extensions: ["q"],
  t2: [[/`/, "symbol", "symbols/casts (`x) are native-only in this subset"],
       [/\bselect\b|\bexec\b|\bupdate\b/, "qsql", "qSQL queries are native-only"],
       [/\(\[\]/, "table", "tables are native-only in this subset"],
       [/^\\/m, "system", "system commands are native-only"]],
};
const BQN_CFG: ArrayCfg = {
  id: "bqn", name: "BQN", extensions: ["bqn"],
  semantics: sem({ intOverflow: "float53", division: "float", truthiness: "strict-bool", null: "none", string: "utf8", async: "none", memory: "gc" }),
  ops: { "+": "+", "-": "-", "×": "*", "÷": "/", "=": "==", "≠": "!=", "<": "<", ">": ">", "≤": "<=", "≥": ">=" },
  emitOps: { "+": "+", "-": "-", "*": "×", "/": "÷", "==": "=", "!=": "≠", "<": "<", ">": ">", "<=": "≤", ">=": "≥" },
  printName: "•Show",
  t2: [[/[⌜´`¨⁼]/, "modifier", "modifiers are native-only"],
       [/\?/, "guard", "block guards (?) are native-only in this subset"]],
};
const UIUA_CFG: ArrayCfg = {
  id: "uiua", name: "Uiua", extensions: ["ua"],
  semantics: sem({ intOverflow: "float53", division: "float", truthiness: "strict-bool", null: "none", string: "utf8", async: "none", memory: "gc" }),
  ops: { "+": "+", "-": "-", "×": "*", "÷": "/", "=": "==", "≠": "!=", "<": "<", ">": ">", "≤": "<=", "≥": ">=" },
  emitOps: { "+": "+", "-": "-", "*": "×", "/": "÷", "==": "=", "!=": "≠", "<": "<", ">": ">", "<=": "≤", ">=": "≥" },
  printName: "&p",
  t2: [[/[⊙◌°]/, "modifier", "modifiers are native-only in this subset"]],
};

// J
export const jLang = define({
  id: "lang/j", name: "J", extensions: J_CFG.extensions, semantics: J_CFG.semantics, t2: J_CFG.t2,
  lift(source) {
    const losses = new Losses();
    scanT2(source, "j", losses, J_CFG.t2);
    const decls: Decl[] = [];
    const arities = new Map<string, number>();
    const lines = source.split("\n");
    // first pass arities
    for (const line of lines) {
      const m = line.match(/^([A-Za-z_][\w]*)\s*=:?\s*3\s*:/);
      if (m) arities.set(m[1]!, /\bx\b/.test(line) ? 2 : 1);
    }
    let i = 0;
    const parseBodyLines = (bodyLines: string[], inFn: boolean): Stmt[] => {
      const stmts: Stmt[] = [];
      for (let k = 0; k < bodyLines.length; k++) {
        const line = bodyLines[k]!.trim();
        if (!line) continue;
        const ifM = line.match(/^if\.\s*(.+?)\s*do\.$/);
        const whileM = line.match(/^while\.\s*(.+?)\s*do\.$/);
        if (ifM || whileM) {
          const condE = arrayParseExpr(J_CFG, arrayToks(J_CFG, (ifM ?? whileM)![1]!), arities);
          const thenLines: string[] = [];
          let elseLines: string[] | undefined;
          k++;
          while (k < bodyLines.length && bodyLines[k]!.trim() !== "end." && bodyLines[k]!.trim() !== "else.") {
            thenLines.push(bodyLines[k]!); k++;
          }
          if (bodyLines[k]?.trim() === "else.") {
            elseLines = []; k++;
            while (k < bodyLines.length && bodyLines[k]!.trim() !== "end.") { elseLines.push(bodyLines[k]!); k++; }
          }
          stmts.push(ifM
            ? { kind: "if", cond: condE, then: parseBodyLines(thenLines, inFn), else: elseLines ? parseBodyLines(elseLines, inFn) : undefined }
            : { kind: "while", cond: condE, body: parseBodyLines(thenLines, inFn) });
          continue;
        }
        const assign = line.match(/^([A-Za-z_][\w]*)\s*=\.?\s*(.+)$/);
        if (assign && !line.includes("=:") || (assign && inFn)) {
          stmts.push({ kind: "let", name: assign[1]!, mutable: true,
            init: arrayParseExpr(J_CFG, arrayToks(J_CFG, assign[2]!), arities) });
          continue;
        }
        const e = arrayParseExpr(J_CFG, arrayToks(J_CFG, line), arities);
        stmts.push({ kind: "expr", expr: e });
      }
      if (inFn && stmts.length && stmts[stmts.length - 1]!.kind === "expr")
        stmts[stmts.length - 1] = { kind: "return", value: (stmts[stmts.length - 1] as Extract<Stmt, { kind: "expr" }>).expr };
      return stmts;
    };
    while (i < lines.length) {
      const line = lines[i]!.trim(); i++;
      if (!line) continue;
      const verb = line.match(/^([A-Za-z_][\w]*)\s*=:?\s*3\s*:\s*(.*)$/);
      if (verb) {
        const name = verb[1]!;
        let bodyLines: string[];
        if (verb[2]!.trim() === "0") {
          bodyLines = [];
          while (i < lines.length && lines[i]!.trim() !== ")") { bodyLines.push(lines[i]!); i++; }
          i++; // )
        } else {
          bodyLines = [verb[2]!.trim().replace(/^'|'$/g, "")];
        }
        const usesX = bodyLines.some((l) => /\bx\b/.test(l));
        const params: Param[] = usesX ? [{ name: "x" }, { name: "y" }] : [{ name: "y" }];
        decls.push({ kind: "fn", name, params, body: parseBodyLines(bodyLines, true) });
        continue;
      }
      const tacit = line.match(/^([A-Za-z_][\w]*)\s*=:?\s*([+\-*%|=<>:]+)\s*$/);
      if (tacit) { losses.t2("j/tacit", `tacit verb definition ${tacit[1]} is native-only; use explicit 3 : form`); continue; }
      const assign = line.match(/^([A-Za-z_][\w]*)\s*=:?\s*(.+)$/);
      if (assign) {
        decls.push({ kind: "const", name: assign[1]!,
          value: arrayParseExpr(J_CFG, arrayToks(J_CFG, assign[2]!), arities) });
        continue;
      }
      pushMain(decls, { kind: "expr", expr: arrayParseExpr(J_CFG, arrayToks(J_CFG, line), arities) });
    }
    return { module: { decls }, losses };
  },
  emit(module) {
    const losses = new Losses();
    emitGate(module, "j", losses, { lambda: false, breakContinue: false });
    const { main, rest } = splitEntry(module);
    const out: string[] = [];
    const stmt = (s: Stmt, subst: Record<string, string>): string => {
      switch (s.kind) {
        case "let": return `${s.name} =. ${s.init ? arrayExpr(J_CFG, s.init, subst) : "0"}`;
        case "assign": return `${arrayExpr(J_CFG, s.target, subst)} =. ${arrayExpr(J_CFG, s.value, subst)}`;
        case "return": return s.value ? arrayExpr(J_CFG, s.value, subst) : "''";
        case "expr": return arrayExpr(J_CFG, s.expr, subst);
        case "if": return `if. ${arrayExpr(J_CFG, s.cond, subst)} do.\n${indent(body(s.then, subst))}${s.else ? `\nelse.\n${indent(body(s.else, subst))}` : ""}\nend.`;
        case "while": return `while. ${arrayExpr(J_CFG, s.cond, subst)} do.\n${indent(body(s.body, subst))}\nend.`;
        case "forRange": losses.t1("j/for-range", "for-range emitted as a while counter loop");
          return `${s.name} =. ${arrayExpr(J_CFG, s.from, subst)}\nwhile. ${s.name} ${s.inclusive ? "<:" : "<"} ${arrayExpr(J_CFG, s.to, subst)} do.\n${indent(body(s.body, subst) + `\n${s.name} =. ${s.name} + 1`)}\nend.`;
        case "comment": return `NB. ${s.text}`;
        default: losses.t2(`j/${s.kind}`, `${s.kind} has no J form in this subset`); return `NB. slop T2 j/${s.kind}`;
      }
    };
    const body = (ss: Stmt[], subst: Record<string, string>) => ss.map((s) => stmt(s, subst)).join("\n");
    for (const d of rest) {
      if (d.kind === "fn") {
        if (d.params.length > 2) losses.t2("j/arity", "J verbs take at most x and y");
        const subst: Record<string, string> = {};
        if (d.params.length === 2) { subst[d.params[0]!.name] = "x"; subst[d.params[1]!.name] = "y"; }
        else if (d.params.length === 1) subst[d.params[0]!.name] = "y";
        const lines = body(d.body, subst);
        out.push(d.body.length === 1 && !lines.includes("\n")
          ? `${d.name} =: 3 : '${lines.replace(/'/g, "''")}'`
          : `${d.name} =: 3 : 0\n${indent(lines)}\n)`);
      } else if (d.kind === "const") out.push(`${d.name} =: ${arrayExpr(J_CFG, d.value)}`);
      else if (d.kind === "comment") out.push(`NB. ${d.text}`);
      else { losses.t2(`j/${d.kind}`, `${d.kind} decl has no J form in this subset`); }
    }
    if (main) out.push(body(main.body, {}));
    return { code: out.join("\n\n") + "\n", losses };
  },
});

// k / q
function kqLift(cfg: ArrayCfg, source: string) {
  const losses = new Losses();
  scanT2(source, cfg.id, losses, cfg.t2);
  const decls: Decl[] = [];
  const arities = new Map<string, number>();
  for (const m of source.matchAll(/^([A-Za-z_][\w.]*)\s*:\s*\{(\[([^\]]*)\])?/gm))
    arities.set(m[1]!, m[3] ? m[3].split(";").filter(Boolean).length : 1);
  const parseStmts = (src: string, inFn: boolean): Stmt[] => {
    const stmts: Stmt[] = [];
    // split on ; and newlines at depth 0
    const parts: string[] = [];
    let depth = 0, cur = "";
    for (const c of src) {
      if ("([{".includes(c)) depth++;
      if (")]}".includes(c)) depth--;
      if ((c === ";" || c === "\n") && depth === 0) { parts.push(cur); cur = ""; }
      else cur += c;
    }
    if (cur.trim()) parts.push(cur);
    for (const part of parts.map((s) => s.trim()).filter(Boolean)) {
      const ifM = part.match(/^if\[(.+?);(.+)\]$/s);
      const whileM = part.match(/^while\[(.+?);(.+)\]$/s);
      const doM = part.match(/^do\[(.+?);(.+)\]$/s);
      if (ifM) {
        stmts.push({ kind: "if",
          cond: arrayParseExpr(cfg, arrayToks(cfg, ifM[1]!), arities),
          then: parseStmts(ifM[2]!, false) });
        continue;
      }
      if (whileM) {
        stmts.push({ kind: "while",
          cond: arrayParseExpr(cfg, arrayToks(cfg, whileM[1]!), arities),
          body: parseStmts(whileM[2]!, false) });
        continue;
      }
      if (doM) {
        stmts.push({ kind: "forRange", name: "_i", from: { kind: "int", value: 0 },
          to: arrayParseExpr(cfg, arrayToks(cfg, doM[1]!), arities), inclusive: false,
          body: parseStmts(doM[2]!, false) });
        continue;
      }
      const assign = part.match(/^([A-Za-z_][\w.]*)\s*::?\s*(.+)$/s);
      if (assign && !part.startsWith(":")) {
        stmts.push({ kind: "let", name: assign[1]!, mutable: true,
          init: arrayParseExpr(cfg, arrayToks(cfg, assign[2]!), arities) });
        continue;
      }
      if (part.startsWith(":")) {
        stmts.push({ kind: "return", value: arrayParseExpr(cfg, arrayToks(cfg, part.slice(1)), arities) });
        continue;
      }
      stmts.push({ kind: "expr", expr: arrayParseExpr(cfg, arrayToks(cfg, part), arities) });
    }
    if (inFn && stmts.length && stmts[stmts.length - 1]!.kind === "expr")
      stmts[stmts.length - 1] = { kind: "return", value: (stmts[stmts.length - 1] as Extract<Stmt, { kind: "expr" }>).expr };
    return stmts;
  };
  // top-level: split decls by lines, joining brace blocks
  const src = source.replace(/\/[^\n]*/g, (m) => m.startsWith("/") && !m.includes(" ") ? m : m); // keep
  let rest = src.trim();
  while (rest) {
    const fnM = rest.match(/^([A-Za-z_][\w.]*)\s*:\s*\{/);
    if (fnM) {
      const name = fnM[1]!;
      let depth = 0, end = -1;
      for (let k = fnM[0].length - 1; k < rest.length; k++) {
        if (rest[k] === "{") depth++;
        if (rest[k] === "}") { depth--; if (depth === 0) { end = k; break; } }
      }
      if (end < 0) throw new Error(`${cfg.id}: unbalanced { in ${name}`);
      let inner = rest.slice(fnM[0].length, end).trim();
      rest = rest.slice(end + 1).trim();
      let params: Param[] = [{ name: "x" }];
      const pm = inner.match(/^\[([^\]]*)\]\s*/);
      if (pm) {
        params = pm[1]!.split(";").map((s) => s.trim()).filter(Boolean).map((n) => ({ name: n }));
        inner = inner.slice(pm[0].length);
      }
      decls.push({ kind: "fn", name, params, body: parseStmts(inner, true) });
      continue;
    }
    const line = rest.split("\n")[0]!;
    rest = rest.slice(line.length).trim();
    if (!line.trim() || line.trim().startsWith("/")) continue;
    for (const s of parseStmts(line, false)) {
      if (s.kind === "let" && s.init) decls.push({ kind: "const", name: s.name, value: s.init });
      else pushMain(decls, s);
    }
  }
  return { module: { decls }, losses };
}
function kqEmit(cfg: ArrayCfg, module: Module) {
  const losses = new Losses();
  emitGate(module, cfg.id, losses, { lambda: false, breakContinue: false });
  const { main, rest } = splitEntry(module);
  const stmt = (s: Stmt): string => {
    switch (s.kind) {
      case "let": return `${s.name}:${s.init ? arrayExpr(cfg, s.init) : "0"}`;
      case "assign": return `${arrayExpr(cfg, s.target)}:${arrayExpr(cfg, s.value)}`;
      case "return": return s.value ? arrayExpr(cfg, s.value) : "::";
      case "expr": return arrayExpr(cfg, s.expr);
      case "if": return s.else
        ? `$[${arrayExpr(cfg, s.cond)};${body(s.then)};${body(s.else)}]`
        : `if[${arrayExpr(cfg, s.cond)};${body(s.then)}]`;
      case "while": return `while[${arrayExpr(cfg, s.cond)};${body(s.body)}]`;
      case "forRange": losses.t1(`${cfg.id}/for-range`, "for-range emitted as a while counter loop");
        return `${s.name}:${arrayExpr(cfg, s.from)};while[${s.name}${s.inclusive ? "<=" : "<"}${arrayExpr(cfg, s.to)};${body(s.body)};${s.name}:${s.name}+1]`;
      case "forEach": losses.t2(`${cfg.id}/foreach`, "forEach (adverb) is native-only in this subset"); return `/${cfg.id} T2 foreach`;
      case "comment": return `/${s.text}`;
      default: losses.t2(`${cfg.id}/${s.kind}`, `${s.kind} has no form in this subset`); return `/${cfg.id} T2`;
    }
  };
  const body = (ss: Stmt[]) => ss.map(stmt).join(";");
  const out: string[] = [];
  for (const d of rest) {
    if (d.kind === "fn")
      out.push(`${d.name}:{${d.params.length ? `[${d.params.map((p) => p.name).join(";")}]` : ""}${body(d.body)}}`);
    else if (d.kind === "const") out.push(`${d.name}:${arrayExpr(cfg, d.value)}`);
    else if (d.kind === "comment") out.push(`/${d.text}`);
    else losses.t2(`${cfg.id}/${d.kind}`, `${d.kind} decl has no form in this subset`);
  }
  if (main) out.push(body(main.body));
  return { code: out.join("\n") + "\n", losses };
}
export const kLang = define({
  id: "lang/k", name: "K", extensions: ["k"], semantics: K_CFG.semantics,
  lift: (s) => kqLift(K_CFG, s), emit: (m) => kqEmit(K_CFG, m), t2: K_CFG.t2,
});
export const qLang = define({
  id: "lang/q", name: "q (kdb+)", extensions: ["q"], semantics: Q_CFG.semantics,
  lift: (s) => kqLift(Q_CFG, s), emit: (m) => kqEmit(Q_CFG, m), t2: Q_CFG.t2,
});

// BQN
export const bqn = define({
  id: "lang/bqn", name: "BQN", extensions: ["bqn"], semantics: BQN_CFG.semantics, t2: BQN_CFG.t2,
  lift(source) {
    const losses = new Losses();
    scanT2(source, "bqn", losses, BQN_CFG.t2);
    const decls: Decl[] = [];
    const arities = new Map<string, number>();
    for (const m of source.matchAll(/^([A-Z][\w]*)\s*←\s*\{([^}]*)\}/gm))
      arities.set(m[1]!, m[2]!.includes("𝕨") ? 2 : 1);
    const parseBody = (src: string, inFn: boolean): Stmt[] => {
      const stmts: Stmt[] = [];
      for (const part of src.split(/[⋄\n]/).map((s) => s.trim()).filter(Boolean)) {
        const assign = part.match(/^([a-z_][\w]*)\s*←\s*(.+)$/);
        const reassign = part.match(/^([a-z_][\w]*)\s*↩\s*(.+)$/);
        if (assign) stmts.push({ kind: "let", name: assign[1]!, mutable: false,
          init: arrayParseExpr(BQN_CFG, arrayToks(BQN_CFG, assign[2]!.replaceAll("𝕨", "a").replaceAll("𝕩", "b")), arities) });
        else if (reassign) stmts.push({ kind: "assign", target: { kind: "name", name: reassign[1]! }, op: "=",
          value: arrayParseExpr(BQN_CFG, arrayToks(BQN_CFG, reassign[2]!.replaceAll("𝕨", "a").replaceAll("𝕩", "b")), arities) });
        else stmts.push({ kind: "expr",
          expr: arrayParseExpr(BQN_CFG, arrayToks(BQN_CFG, part.replaceAll("𝕨", "a").replaceAll("𝕩", "b").replaceAll("•Show", "•Show")), arities) });
      }
      if (inFn && stmts.length && stmts[stmts.length - 1]!.kind === "expr")
        stmts[stmts.length - 1] = { kind: "return", value: (stmts[stmts.length - 1] as Extract<Stmt, { kind: "expr" }>).expr };
      return stmts;
    };
    let rest = source.trim();
    while (rest) {
      const fnM = rest.match(/^([A-Z][\w]*)\s*←\s*\{/);
      if (fnM) {
        let depth = 0, end = -1;
        for (let k = fnM[0].length - 1; k < rest.length; k++) {
          if (rest[k] === "{") depth++;
          if (rest[k] === "}") { depth--; if (depth === 0) { end = k; break; } }
        }
        if (end < 0) throw new Error("bqn: unbalanced {");
        const inner = rest.slice(fnM[0].length, end);
        rest = rest.slice(end + 1).trim();
        const params: Param[] = inner.includes("𝕨") ? [{ name: "a" }, { name: "b" }] : [{ name: "b" }];
        decls.push({ kind: "fn", name: fnM[1]!, params, body: parseBody(inner, true) });
        continue;
      }
      const line = rest.split("\n")[0]!;
      rest = rest.slice(line.length).trim();
      if (!line.trim() || line.trim().startsWith("#")) continue;
      const assign = line.match(/^([a-z_][\w]*)\s*←\s*(.+)$/);
      if (assign) decls.push({ kind: "const", name: assign[1]!,
        value: arrayParseExpr(BQN_CFG, arrayToks(BQN_CFG, assign[2]!), arities) });
      else for (const s of parseBody(line, false)) pushMain(decls, s);
    }
    return { module: { decls }, losses };
  },
  emit(module) {
    const losses = new Losses();
    emitGate(module, "bqn", losses, { loop: false, lambda: false, breakContinue: false });
    const { main, rest } = splitEntry(module);
    const cap = (n: string) => n[0]!.toUpperCase() + n.slice(1);
    const stmt = (s: Stmt, subst: Record<string, string>): string => {
      switch (s.kind) {
        case "let": return `${s.name} ← ${s.init ? arrayExpr(BQN_CFG, s.init, subst) : "0"}`;
        case "assign": return `${arrayExpr(BQN_CFG, s.target, subst)} ↩ ${arrayExpr(BQN_CFG, s.value, subst)}`;
        case "return": return s.value ? arrayExpr(BQN_CFG, s.value, subst) : "0";
        case "expr": return arrayExpr(BQN_CFG, s.expr, subst);
        case "comment": return `# ${s.text}`;
        default: losses.t2(`bqn/${s.kind}`, `${s.kind} has no BQN form in this subset (guards/recursion required)`); return "# slop T2";
      }
    };
    const body = (ss: Stmt[], subst: Record<string, string>) => ss.map((s) => stmt(s, subst)).join(" ⋄ ");
    const out: string[] = [];
    for (const d of rest) {
      if (d.kind === "fn") {
        const subst: Record<string, string> = {};
        if (d.params.length === 2) { subst[d.params[0]!.name] = "𝕨"; subst[d.params[1]!.name] = "𝕩"; }
        else if (d.params.length === 1) subst[d.params[0]!.name] = "𝕩";
        else if (d.params.length > 2) losses.t2("bqn/arity", "BQN functions take at most 𝕨 and 𝕩");
        if (cap(d.name) !== d.name) losses.t1("bqn/name-case", `function name ${d.name} capitalised to ${cap(d.name)} (BQN convention)`);
        out.push(`${cap(d.name)} ← {${body(d.body, subst)}}`);
      } else if (d.kind === "const") out.push(`${d.name} ← ${arrayExpr(BQN_CFG, d.value)}`);
      else if (d.kind === "comment") out.push(`# ${d.text}`);
      else losses.t2(`bqn/${d.kind}`, `${d.kind} decl has no BQN form in this subset`);
    }
    if (main) out.push(body(main.body, {}));
    return { code: out.join("\n") + "\n", losses };
  },
});

// Uiua (tacit op-alias subset)
export const uiua = define({
  id: "lang/uiua", name: "Uiua", extensions: ["ua"], semantics: UIUA_CFG.semantics, t2: UIUA_CFG.t2,
  lift(source) {
    const losses = new Losses();
    scanT2(source, "uiua", losses, UIUA_CFG.t2);
    const decls: Decl[] = [];
    const arities = new Map<string, number>();
    for (const line of source.split("\n")) {
      const m = line.trim().match(/^([A-Z][\w]*)\s*←\s*(.+)$/);
      if (m && m[2]!.trim() in UIUA_CFG.ops) arities.set(m[1]!, 2);
    }
    for (const raw of source.split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const fnM = line.match(/^([A-Z][\w]*)\s*←\s*(\S+)$/);
      if (fnM && fnM[2]! in UIUA_CFG.ops) {
        decls.push({ kind: "fn", name: fnM[1]!, params: [{ name: "a" }, { name: "b" }],
          body: [{ kind: "return", value: { kind: "binary", op: UIUA_CFG.ops[fnM[2]!]!,
            left: { kind: "name", name: "a" }, right: { kind: "name", name: "b" } } }] });
        continue;
      }
      const assign = line.match(/^([a-z_][\w]*)\s*←\s*(.+)$/);
      if (assign) {
        decls.push({ kind: "const", name: assign[1]!,
          value: arrayParseExpr(UIUA_CFG, arrayToks(UIUA_CFG, assign[2]!), arities) });
        continue;
      }
      if (/^[A-Z][\w]*\s*←/.test(line)) {
        losses.t2("uiua/tacit", "tacit function definitions beyond a single operator are native-only in this subset");
        continue;
      }
      pushMain(decls, { kind: "expr", expr: arrayParseExpr(UIUA_CFG, arrayToks(UIUA_CFG, line), arities) });
    }
    return { module: { decls }, losses };
  },
  emit(module) {
    const losses = new Losses();
    emitGate(module, "uiua", losses, { loop: false, lambda: false, breakContinue: false });
    const { main, rest } = splitEntry(module);
    const out: string[] = [];
    for (const d of rest) {
      if (d.kind === "fn") {
        const b = d.body.length === 1 && d.body[0]!.kind === "return" ? d.body[0]!.value : undefined;
        if (b?.kind === "binary" && d.params.length === 2 &&
            b.left.kind === "name" && b.left.name === d.params[0]!.name &&
            b.right.kind === "name" && b.right.name === d.params[1]!.name &&
            UIUA_CFG.emitOps[b.op])
          out.push(`${d.name[0]!.toUpperCase() + d.name.slice(1)} ← ${UIUA_CFG.emitOps[b.op]}`);
        else losses.t2("uiua/tacit-body", `function ${d.name} body is not a single dyadic operator; tacit form outside this subset`);
      } else if (d.kind === "const") out.push(`${d.name} ← ${arrayExpr(UIUA_CFG, d.value)}`);
      else if (d.kind === "comment") out.push(`# ${d.text}`);
      else losses.t2(`uiua/${d.kind}`, `${d.kind} decl has no Uiua form in this subset`);
    }
    if (main) for (const s of main.body) {
      if (s.kind === "expr") out.push(arrayExpr(UIUA_CFG, s.expr));
      else losses.t2(`uiua/${s.kind}`, `${s.kind} statement has no Uiua form in this subset`);
    }
    return { code: out.join("\n") + "\n", losses };
  },
});

// ---------------------------------------------------------------- stack family
// Forth / Factor / PostScript: postfix bodies simulated over an expression
// stack. Control words become IR if/while/forRange; stack shuffles
// (dup/drop/swap/over) are resolved during simulation, never emitted blind.
type StackCfg = {
  id: string; name: string; extensions: string[]; semantics: Semantics;
  ops: Record<string, string>;       // word -> IR binary op
  emitOps: Record<string, string>;
  printWord: string;                 // . / . / ==
  t2: T2Pat[];
};
const FORTH_CFG: StackCfg = {
  id: "forth", name: "Forth", extensions: ["fth", "4th"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "c-like", null: "null", string: "bytes", async: "none", memory: "manual" }),
  ops: { "+": "+", "-": "-", "*": "*", "/": "/", "mod": "%", "=": "==", "<": "<", ">": ">", "and": "&&", "or": "||" },
  emitOps: { "+": "+", "-": "-", "*": "*", "/": "/", "%": "mod", "==": "=", "<": "<", ">": ">", "&&": "and", "||": "or" },
  printWord: ".",
  t2: [[/\bcreate\b|\ballot\b/i, "create", "CREATE/ALLOT dictionary words are native-only"],
       [/\bexecute\b|\b'\s/, "execute", "execution tokens are native-only"]],
};
const FACTOR_CFG: StackCfg = {
  id: "factor", name: "Factor", extensions: ["factor"],
  semantics: sem({ intOverflow: "bigint", division: "trunc", truthiness: "python", null: "nil", string: "utf8", async: "goroutine", memory: "gc" }),
  ops: { "+": "+", "-": "-", "*": "*", "/": "/", "mod": "%", "=": "==", "<": "<", ">": ">", "and": "&&", "or": "||" },
  emitOps: { "+": "+", "-": "-", "*": "*", "/": "/", "%": "mod", "==": "=", "<": "<", ">": ">", "&&": "and", "||": "or" },
  printWord: ".",
  t2: [[/\bdip\b|\bkeep\b|\bbi\b/, "combinator", "dip/keep/bi combinators are native-only in this subset"],
       [/\bTUPLE:/, "tuple", "tuples are native-only in this subset"]],
};
const PS_CFG: StackCfg = {
  id: "postscript", name: "PostScript", extensions: ["ps", "eps"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "null", string: "bytes", async: "none", memory: "gc" }),
  ops: { add: "+", sub: "-", mul: "*", div: "/", mod: "%", eq: "==", lt: "<", gt: ">", and: "&&", or: "||" },
  emitOps: { "+": "add", "-": "sub", "*": "mul", "/": "div", "%": "mod", "==": "eq", "<": "lt", ">": "gt", "&&": "and", "||": "or" },
  printWord: "==",
  t2: [[/\bshowpage\b|\bmoveto\b|\blineto\b/, "graphics", "graphics operators are native-only in this subset"],
       [/\bgsave\b|\bgrestore\b/, "graphics-state", "graphics state is native-only"]],
};
type StackWord = { kind: "word" | "num" | "str"; value: string };
function stackLex(cfg: StackCfg, src: string): StackWord[] {
  const toks: StackWord[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (cfg.id === "forth" && c === "\\") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (cfg.id === "factor" && src.startsWith("! ", i)) { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (cfg.id === "postscript" && c === "%") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (cfg.id === "forth" && src.startsWith('."', i)) {
      const end = src.indexOf('"', i + 2);
      toks.push({ kind: "str", value: src.slice(i + 2, end < 0 ? src.length : end).trim() });
      toks.push({ kind: "word", value: "__printstr" });
      i = (end < 0 ? src.length : end + 1);
      continue;
    }
    if (c === '"') {
      let j = i + 1, val = "";
      while (j < src.length && src[j] !== '"') { if (src[j] === "\\") j++; val += src[j]; j++; }
      toks.push({ kind: "str", value: val }); i = j + 1; continue;
    }
    if (cfg.id === "postscript" && c === "(") {
      let j = i + 1, val = "", depth = 1;
      while (j < src.length && depth > 0) {
        if (src[j] === "(") depth++;
        if (src[j] === ")") { depth--; if (depth === 0) break; }
        val += src[j]; j++;
      }
      toks.push({ kind: "str", value: val }); i = j + 1; continue;
    }
    let j = i;
    while (j < src.length && !/\s/.test(src[j]!)) j++;
    const w = src.slice(i, j);
    toks.push(/^-?\d+(?:\.\d+)?$/.test(w) ? { kind: "num", value: w } : { kind: "word", value: w });
    i = j;
  }
  return toks;
}
/** Simulate a postfix token range. Returns stmts + final stack. */
function stackSim(
  cfg: StackCfg, toks: StackWord[], arities: Map<string, { params: number; returns: boolean }>,
  losses: Losses, initial: Expr[] = [],
): { stmts: Stmt[]; stack: Expr[] } {
  const stmts: Stmt[] = [];
  let stack: Expr[] = [...initial];
  let pos = 0;
  const pop = (): Expr => {
    const e = stack.pop();
    if (!e) throw new Error(`${cfg.id}: stack underflow`);
    return e;
  };
  const collectUntil = (stops: string[]): StackWord[] => {
    const out: StackWord[] = [];
    let depth = 0;
    while (pos < toks.length) {
      const t = toks[pos]!;
      if (depth === 0 && t.kind === "word" && stops.includes(t.value.toLowerCase())) break;
      if (t.value === "[" || t.value === "{") depth++;
      if (t.value === "]" || t.value === "}") depth--;
      out.push(t); pos++;
    }
    return out;
  };
  while (pos < toks.length) {
    const t = toks[pos++]!;
    if (t.kind === "num") {
      stack.push(t.value.includes(".") ? { kind: "float", value: parseFloat(t.value) } : { kind: "int", value: parseInt(t.value) });
      continue;
    }
    if (t.kind === "str") { stack.push({ kind: "string", value: t.value }); continue; }
    const w = t.value;
    const wl = w.toLowerCase();
    if (wl === "__printstr" || wl === cfg.printWord || (cfg.id === "factor" && wl === "print") ||
        (cfg.id === "postscript" && wl === "=")) {
      stmts.push({ kind: "expr", expr: { kind: "call", callee: { kind: "name", name: "print" }, args: [pop()] } });
      continue;
    }
    if (wl === "cr" || wl === "nl") continue;
    if (wl === "dup") { const e = pop(); stack.push(e, e); continue; }
    if (wl === "drop" || wl === "pop") { pop(); continue; }
    if (wl === "swap" || wl === "exch") { const a = pop(), b = pop(); stack.push(a, b); continue; }
    if (wl === "over") { stack.push(stack[stack.length - 2]!); continue; }
    if (wl === "negate" || wl === "neg") { stack.push({ kind: "unary", op: "-", expr: pop() }); continue; }
    if (wl === "not" || wl === "invert") { stack.push({ kind: "unary", op: "!", expr: pop() }); continue; }
    if (wl === "1+" || wl === "1-") {
      stack.push({ kind: "binary", op: wl === "1+" ? "+" : "-", left: pop(), right: { kind: "int", value: 1 } });
      continue;
    }
    const earlyArity = arities.get(wl) ?? arities.get(w);
    if (earlyArity && !(wl in cfg.ops && cfg.id !== "postscript")) {
      const args: Expr[] = [];
      for (let a = 0; a < earlyArity.params; a++) args.unshift(pop());
      const call: Expr = { kind: "call", callee: { kind: "name", name: wl }, args };
      if (earlyArity.returns) stack.push(call);
      else stmts.push({ kind: "expr", expr: call });
      continue;
    }
    if (wl in cfg.ops) {
      const r = pop(), l = pop();
      stack.push({ kind: "binary", op: cfg.ops[wl]!, left: l, right: r });
      continue;
    }
    // control: forth if/else/then, begin/while/repeat, begin/until, do/loop
    if (cfg.id === "forth" && wl === "if") {
      const condE = pop();
      const thenToks = collectUntil(["else", "then"]);
      let elseToks: StackWord[] = [];
      if (toks[pos]?.value.toLowerCase() === "else") { pos++; elseToks = collectUntil(["then"]); }
      pos++; // then
      const base = [...stack];
      const thenR = stackSim(cfg, thenToks, arities, losses, base);
      const elseR = stackSim(cfg, elseToks, arities, losses, base);
      mergeBranches(cfg, stmts, condE, thenR, elseR, (s) => { stack = s; });
      continue;
    }
    if (cfg.id === "forth" && wl === "begin") {
      const headToks = collectUntil(["while", "until"]);
      const kind = toks[pos]?.value.toLowerCase();
      pos++;
      if (kind === "while") {
        const bodyToks = collectUntil(["repeat"]);
        pos++;
        const head = stackSim(cfg, headToks, arities, losses, [...stack]);
        const condE = head.stack.pop() ?? { kind: "bool", value: true } as Expr;
        const bodyR = stackSim(cfg, bodyToks, arities, losses, head.stack);
        stmts.push(...head.stmts, { kind: "while", cond: condE, body: bodyR.stmts });
        stack = bodyR.stack;
      } else {
        const head = stackSim(cfg, headToks, arities, losses, [...stack]);
        const condE = head.stack.pop() ?? { kind: "bool", value: true } as Expr;
        stmts.push({ kind: "while", cond: { kind: "unary", op: "!", expr: condE }, body: head.stmts });
        stack = head.stack;
      }
      continue;
    }
    if (cfg.id === "forth" && wl === "do") {
      const from = pop(), to = pop();
      const bodyToks = collectUntil(["loop", "+loop"]);
      pos++;
      const bodyR = stackSim(cfg, bodyToks, arities, losses, [...stack]);
      stmts.push({ kind: "forRange", name: "i", from, to, inclusive: false, body: bodyR.stmts });
      stack = bodyR.stack;
      continue;
    }
    if (wl === "i" && cfg.id === "forth") { stack.push({ kind: "name", name: "i" }); continue; }
    // factor quotations: [ .. ] [ .. ] if / [ cond ] [ body ] while
    if (cfg.id === "factor" && w === "[") {
      const q1 = collectUntil(["]"]);
      pos++; // ]
      if (toks[pos]?.value === "[") {
        pos++;
        const q2 = collectUntil(["]"]);
        pos++;
        const combinator = toks[pos++]?.value.toLowerCase();
        if (combinator === "if") {
          const condE = pop();
          const base = [...stack];
          const thenR = stackSim(cfg, q1, arities, losses, base);
          const elseR = stackSim(cfg, q2, arities, losses, base);
          mergeBranches(cfg, stmts, condE, thenR, elseR, (s) => { stack = s; });
          continue;
        }
        if (combinator === "while") {
          const condR = stackSim(cfg, q1, arities, losses, [...stack]);
          const condE = condR.stack.pop() ?? { kind: "bool", value: true } as Expr;
          const bodyR = stackSim(cfg, q2, arities, losses, condR.stack);
          stmts.push({ kind: "while", cond: condE, body: bodyR.stmts });
          stack = bodyR.stack;
          continue;
        }
        throw new Error(`factor: combinator ${combinator} outside this subset`);
      }
      // bare quotation as value: simulate inline (T1)
      losses.t1("factor/quotation", "bare quotation simulated inline");
      const r = stackSim(cfg, q1, arities, losses, stack);
      stmts.push(...r.stmts);
      stack = r.stack;
      continue;
    }
    // postscript procedures { .. } if / ifelse / repeat / for
    if (cfg.id === "postscript" && w === "{") {
      const q1 = collectUntil(["}"]);
      pos++;
      if (toks[pos]?.value === "{") {
        pos++;
        const q2 = collectUntil(["}"]);
        pos++;
        const op = toks[pos++]?.value.toLowerCase();
        if (op === "ifelse") {
          const condE = pop();
          const base = [...stack];
          const thenR = stackSim(cfg, q1, arities, losses, base);
          const elseR = stackSim(cfg, q2, arities, losses, base);
          mergeBranches(cfg, stmts, condE, thenR, elseR, (s) => { stack = s; });
          continue;
        }
        throw new Error(`postscript: ${op} outside this subset`);
      }
      const op = toks[pos]?.value.toLowerCase();
      if (op === "if") {
        pos++;
        const condE = pop();
        const base = [...stack];
        const thenR = stackSim(cfg, q1, arities, losses, base);
        mergeBranches(cfg, stmts, condE, thenR, { stmts: [], stack: base }, (s) => { stack = s; });
        continue;
      }
      if (op === "repeat") {
        pos++;
        const count = pop();
        const bodyR = stackSim(cfg, q1, arities, losses, [...stack]);
        stmts.push({ kind: "forRange", name: "_i", from: { kind: "int", value: 0 }, to: count, inclusive: false, body: bodyR.stmts });
        stack = bodyR.stack;
        continue;
      }
      // bare procedure value (def handled by caller); simulate inline
      const r = stackSim(cfg, q1, arities, losses, stack);
      stmts.push(...r.stmts);
      stack = r.stack;
      continue;
    }
    if (cfg.id === "postscript" && wl === "for") {
      throw new Error("postscript: for needs a procedure operand in this subset");
    }
    // locals: forth -> name ; factor :> name ; name @ / name !
    if ((cfg.id === "forth" && w === "->") || (cfg.id === "factor" && w === ":>")) {
      const name = toks[pos++]!.value;
      stmts.push({ kind: "let", name, mutable: true, init: pop() });
      continue;
    }
    const arity = arities.get(wl) ?? arities.get(w);
    if (arity) {
      const args: Expr[] = [];
      for (let a = 0; a < arity.params; a++) args.unshift(pop());
      const call: Expr = { kind: "call", callee: { kind: "name", name: wl }, args };
      if (arity.returns) stack.push(call);
      else stmts.push({ kind: "expr", expr: call });
      continue;
    }
    if (/^[A-Za-z_][\w-]*$/.test(w)) { stack.push({ kind: "name", name: cfg.id === "forth" ? wl : w }); continue; }
    throw new Error(`${cfg.id}: unknown word "${w}"`);
  }
  return { stmts, stack };
}
function mergeBranches(
  cfg: StackCfg, stmts: Stmt[], condE: Expr,
  thenR: { stmts: Stmt[]; stack: Expr[] }, elseR: { stmts: Stmt[]; stack: Expr[] },
  setStack: (s: Expr[]) => void,
) {
  if (thenR.stack.length === elseR.stack.length && thenR.stack.length > 0) {
    const topThen = thenR.stack[thenR.stack.length - 1]!;
    const topElse = elseR.stack[elseR.stack.length - 1]!;
    if (JSON.stringify(topThen) !== JSON.stringify(topElse)) {
      stmts.push({ kind: "let", name: "_r", mutable: true, init: topElse });
      stmts.push({
        kind: "if", cond: condE,
        then: [...thenR.stmts, { kind: "assign", target: { kind: "name", name: "_r" }, op: "=", value: topThen }],
        else: elseR.stmts.length ? elseR.stmts : undefined,
      });
      setStack([...thenR.stack.slice(0, -1), { kind: "name", name: "_r" }]);
      return;
    }
  }
  stmts.push({ kind: "if", cond: condE, then: thenR.stmts, else: elseR.stmts.length ? elseR.stmts : undefined });
  setStack(thenR.stack);
  void cfg;
}
function stackExpr(cfg: StackCfg, e: Expr): string {
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "bool": return cfg.id === "postscript" ? String(e.value) : e.value ? "-1" : "0";
    case "string": return cfg.id === "postscript" ? `(${e.value})` : JSON.stringify(e.value);
    case "null": return "0";
    case "name": return cfg.id === "forth" ? e.name.toUpperCase() : e.name;
    case "array": return e.items.map((i) => stackExpr(cfg, i)).join(" ");
    case "map": return e.entries.map((en) => stackExpr(cfg, en.value)).join(" ");
    case "binary": return `${stackExpr(cfg, e.left)} ${stackExpr(cfg, e.right)} ${cfg.emitOps[e.op] ?? e.op}`;
    case "unary": return `${stackExpr(cfg, e.expr)} ${e.op === "-" ? (cfg.id === "postscript" ? "neg" : "negate") : "not"}`;
    case "call": {
      const flat = flattenName(e.callee);
      if (flat === "print")
        return cfg.id === "forth" && e.args[0]?.kind === "string"
          ? `." ${e.args[0].value}"`
          : `${e.args.map((a) => stackExpr(cfg, a)).join(" ")} ${cfg.printWord}`;
      return `${e.args.map((a) => stackExpr(cfg, a)).join(" ")} ${cfg.id === "forth" ? (flat ?? "").toUpperCase() : flat}`.trim();
    }
    case "member": return stackExpr(cfg, e.object);
    case "index": return `${stackExpr(cfg, e.object)} ${stackExpr(cfg, e.index)} ${cfg.id === "postscript" ? "get" : "@"}`;
    case "interp": return e.parts.map((p) => typeof p === "string" ? JSON.stringify(p) : stackExpr(cfg, p)).join(" ");
    case "lambda": return Array.isArray(e.body) ? "" : stackExpr(cfg, e.body);
    case "await": return stackExpr(cfg, e.expr);
    case "native": return "";
  }
}
function stackBody(cfg: StackCfg, ss: Stmt[], losses: Losses): string {
  const lines: string[] = [];
  for (const s of ss) {
    switch (s.kind) {
      case "let": lines.push(cfg.id === "postscript"
        ? `/${s.name} ${s.init ? stackExpr(cfg, s.init) : "0"} def`
        : `${s.init ? stackExpr(cfg, s.init) : "0"} ${cfg.id === "factor" ? ":>" : "->"} ${s.name}`);
        break;
      case "assign": lines.push(cfg.id === "postscript"
        ? `/${s.target.kind === "name" ? s.target.name : "x"} ${stackExpr(cfg, s.value)} def`
        : `${stackExpr(cfg, s.value)} ${cfg.id === "factor" ? ":>" : "->"} ${s.target.kind === "name" ? s.target.name : "x"}`);
        break;
      case "return": if (s.value) lines.push(stackExpr(cfg, s.value)); break;
      case "expr": lines.push(stackExpr(cfg, s.expr)); break;
      case "if":
        if (cfg.id === "forth") lines.push(`${stackExpr(cfg, s.cond)} if ${stackBody(cfg, s.then, losses)}${s.else ? ` else ${stackBody(cfg, s.else, losses)}` : ""} then`);
        else if (cfg.id === "factor") lines.push(`${stackExpr(cfg, s.cond)} [ ${stackBody(cfg, s.then, losses)} ] [ ${s.else ? stackBody(cfg, s.else, losses) : ""} ] if`);
        else lines.push(`${stackExpr(cfg, s.cond)} { ${stackBody(cfg, s.then, losses)} }${s.else ? ` { ${stackBody(cfg, s.else, losses)} } ifelse` : " if"}`);
        break;
      case "while":
        if (cfg.id === "forth") lines.push(`begin ${stackExpr(cfg, s.cond)} while ${stackBody(cfg, s.body, losses)} repeat`);
        else if (cfg.id === "factor") lines.push(`[ ${stackExpr(cfg, s.cond)} ] [ ${stackBody(cfg, s.body, losses)} ] while`);
        else { losses.t2("postscript/while", "while has no PostScript form; use loop with exit"); lines.push(`{ ${stackBody(cfg, s.body, losses)} } loop`); }
        break;
      case "forRange":
        if (cfg.id === "forth") lines.push(`${stackExpr(cfg, s.to)} ${stackExpr(cfg, s.from)} do ${stackBody(cfg, s.body, losses)} loop`);
        else if (cfg.id === "postscript" && s.from.kind === "int" && s.from.value === 0)
          lines.push(`${stackExpr(cfg, s.to)} { ${stackBody(cfg, s.body, losses)} } repeat`);
        else { losses.t1(`${cfg.id}/for-range`, "for-range emitted as a while counter loop");
          lines.push(stackBody(cfg, [
            { kind: "let", name: s.name, mutable: true, init: s.from },
            { kind: "while", cond: { kind: "binary", op: s.inclusive ? "<=" : "<", left: { kind: "name", name: s.name }, right: s.to },
              body: [...s.body, { kind: "assign", target: { kind: "name", name: s.name }, op: "=",
                value: { kind: "binary", op: "+", left: { kind: "name", name: s.name }, right: { kind: "int", value: 1 } } }] },
          ], losses)); }
        break;
      case "comment": lines.push(cfg.id === "postscript" ? `% ${s.text}` : cfg.id === "factor" ? `! ${s.text}` : `\\ ${s.text}`); break;
      default: losses.t2(`${cfg.id}/${s.kind}`, `${s.kind} has no form in this subset`); lines.push("");
    }
  }
  return lines.filter(Boolean).join(" ");
}
function stackEmit(cfg: StackCfg, moduleIn: Module) {
  const losses = new Losses();
  let module = moduleIn;
  if (cfg.id === "postscript") {
    // a user /add would shadow the builtin add operator
    const collide = module.decls.filter((d) => d.kind === "fn" && d.name in cfg.ops).map((d) => (d as Extract<Decl, { kind: "fn" }>).name);
    if (collide.length) {
      module = JSON.parse(JSON.stringify(module)) as Module;
      for (const name of collide) {
        losses.t1("postscript/name-mangle", `function ${name} emitted as ${name}_ (would shadow the ${name} operator)`);
        for (const d of module.decls) if (d.kind === "fn" && d.name === name) d.name = name + "_";
        walkModule(module, (e) => {
          if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === name) e.callee.name = name + "_";
        });
      }
    }
  }
  emitGate(module, cfg.id, losses, { lambda: false });
  const { main, rest } = splitEntry(module);
  const out: string[] = [];
  if (cfg.id === "factor") out.push("USING: io math ;\nIN: main");
  for (const d of rest) {
    if (d.kind === "fn") {
      const returns = d.body.some((s) => s.kind === "return" && s.value);
      const effect = `( ${d.params.map((p) => p.name).join(" ")} --${returns ? " result" : ""} )`;
      if (cfg.id === "forth") {
        const locals = collectLetNames(d.body);
        const localDecl = locals.length || d.params.length
          ? `{ ${[...d.params.map((p) => p.name), ...locals].join(" ")} --${returns ? " result" : ""} }` : effect;
        out.push(`: ${d.name.toUpperCase()} ${localDecl} ${stackBody(cfg, d.body, losses)} ;`);
      } else if (cfg.id === "factor") {
        const hasLocals = d.params.length > 0 || collectLetNames(d.body).length > 0;
        out.push(`${hasLocals ? "::" : ":"} ${d.name} ${effect} ${stackBody(cfg, d.body, losses)} ;`);
      } else {
        // PostScript dict pattern for params
        const paramDefs = [...d.params].reverse().map((p) => `/${p.name} exch def`).join(" ");
        out.push(`/${d.name} { ${d.params.length ? `${d.params.length + 1} dict begin ${paramDefs} ` : ""}${stackBody(cfg, d.body, losses)}${d.params.length ? " end" : ""} } def`);
      }
    } else if (d.kind === "const") {
      out.push(cfg.id === "postscript" ? `/${d.name} ${stackExpr(cfg, d.value)} def`
        : cfg.id === "factor" ? `CONSTANT: ${d.name} ${stackExpr(cfg, d.value)}`
        : `${stackExpr(cfg, d.value)} constant ${d.name.toUpperCase()}`);
    } else if (d.kind === "comment") out.push(cfg.id === "postscript" ? `% ${d.text}` : `\\ ${d.text}`);
    else losses.t2(`${cfg.id}/${d.kind}`, `${d.kind} decl has no form in this subset`);
  }
  if (main) {
    if (cfg.id === "factor")
      out.push(`: main ( -- ) ${stackBody(cfg, main.body, losses)} ;\nMAIN: main`);
    else out.push(stackBody(cfg, main.body, losses));
  }
  return { code: out.join("\n\n") + "\n", losses };
}
function collectLetNames(ss: Stmt[]): string[] {
  const names: string[] = [];
  const walk = (list: Stmt[]) => list.forEach((s) => {
    if (s.kind === "let" && !names.includes(s.name)) names.push(s.name);
    if (s.kind === "if") { walk(s.then); if (s.else) walk(s.else); }
    if ("body" in s && Array.isArray(s.body)) walk(s.body);
  });
  walk(ss);
  return names;
}
function forthFactorLift(cfg: StackCfg, source: string) {
  const losses = new Losses();
  scanT2(source, cfg.id, losses, cfg.t2);
  const toks = stackLex(cfg, source);
  const decls: Decl[] = [];
  const arities = new Map<string, { params: number; returns: boolean }>();
  // first pass: definitions and effects
  for (let k = 0; k < toks.length; k++) {
    if ((toks[k]!.value === ":" || toks[k]!.value === "::") && toks[k + 1]) {
      const name = toks[k + 1]!.value.toLowerCase();
      let params = 0, returns = false;
      if (toks[k + 2]?.value === "(" || toks[k + 2]?.value === "{") {
        let j = k + 3, seenDash = false;
        while (toks[j] && toks[j]!.value !== ")" && toks[j]!.value !== "}") {
          if (toks[j]!.value === "--") seenDash = true;
          else if (!seenDash) params++;
          else returns = true;
          j++;
        }
      }
      arities.set(name, { params, returns });
    }
  }
  let pos = 0;
  const topToks: StackWord[] = [];
  while (pos < toks.length) {
    const t = toks[pos]!;
    if (cfg.id === "factor" && t.value === "USING:") {
      pos++;
      while (pos < toks.length && toks[pos]!.value !== ";") pos++;
      pos++; // ;
      continue;
    }
    if (cfg.id === "factor" && (t.value === "IN:" || t.value === "MAIN:")) {
      pos += 2; // keyword + one word (vocabulary / entry word)
      continue;
    }
    if (cfg.id === "factor" && t.value === "CONSTANT:") {
      const name = toks[pos + 1]!.value;
      const valueToks = [toks[pos + 2]!];
      pos += 3;
      const r = stackSim(cfg, valueToks, arities, losses);
      decls.push({ kind: "const", name, value: r.stack[0] ?? { kind: "int", value: 0 } });
      continue;
    }
    if (t.value === ":" || t.value === "::") {
      const name = toks[pos + 1]!.value.toLowerCase();
      pos += 2;
      let params: Param[] = [];
      let returns = false;
      if (toks[pos]?.value === "(" || toks[pos]?.value === "{") {
        const close = toks[pos]!.value === "(" ? ")" : "}";
        pos++;
        const before: string[] = [];
        let seenDash = false;
        while (pos < toks.length && toks[pos]!.value !== close) {
          if (toks[pos]!.value === "--") seenDash = true;
          else if (!seenDash) before.push(toks[pos]!.value);
          else returns = true;
          pos++;
        }
        pos++; // close
        params = before.map((n) => ({ name: n }));
      }
      const bodyToks: StackWord[] = [];
      while (pos < toks.length && toks[pos]!.value !== ";") bodyToks.push(toks[pos++]!);
      pos++; // ;
      const initial = params.map((p) => ({ kind: "name", name: p.name }) as Expr);
      const r = stackSim(cfg, bodyToks, arities, losses, initial);
      const body = [...r.stmts];
      // params consumed from stack: if final stack is just params untouched, no return
      const finalStack = r.stack.filter((e) => !(e.kind === "name" && params.some((p) => p.name === e.name) && !returns));
      if (returns && finalStack.length)
        body.push({ kind: "return", value: finalStack[finalStack.length - 1] });
      else if (finalStack.length && body.length === 0)
        body.push({ kind: "return", value: finalStack[finalStack.length - 1] });
      if (name === "main") decls.push({ kind: "fn", name: "_main", params: [], body });
      else decls.push({ kind: "fn", name, params, body });
      continue;
    }
    topToks.push(t);
    pos++;
  }
  if (topToks.length) {
    const r = stackSim(cfg, topToks, arities, losses);
    for (const s of r.stmts) pushMain(decls, s);
  }
  return { module: { decls }, losses };
}
export const forth = define({
  id: "lang/forth", name: "Forth", extensions: ["fth", "4th"], semantics: FORTH_CFG.semantics,
  lift: (s) => forthFactorLift(FORTH_CFG, s), emit: (m) => stackEmit(FORTH_CFG, m), t2: FORTH_CFG.t2,
});
export const factor = define({
  id: "lang/factor", name: "Factor", extensions: ["factor"], semantics: FACTOR_CFG.semantics,
  lift: (s) => forthFactorLift(FACTOR_CFG, s), emit: (m) => stackEmit(FACTOR_CFG, m), t2: FACTOR_CFG.t2,
});
export const postscript = define({
  id: "lang/postscript", name: "PostScript", extensions: ["ps", "eps"], semantics: PS_CFG.semantics, t2: PS_CFG.t2,
  lift(source) {
    const losses = new Losses();
    scanT2(source, "postscript", losses, PS_CFG.t2);
    const toks = stackLex(PS_CFG, source);
    const decls: Decl[] = [];
    const arities = new Map<string, { params: number; returns: boolean }>();
    // first pass: /name { n dict begin /b exch def /a exch def ... } def
    const defs: { name: string; body: StackWord[]; params: string[] }[] = [];
    const topToks: StackWord[] = [];
    let pos = 0;
    while (pos < toks.length) {
      const t = toks[pos]!;
      if (t.value.startsWith("/") && toks[pos + 1]?.value === "{") {
        const name = t.value.slice(1);
        let depth = 0, end = -1;
        for (let k = pos + 1; k < toks.length; k++) {
          if (toks[k]!.value === "{") depth++;
          if (toks[k]!.value === "}") { depth--; if (depth === 0) { end = k; break; } }
        }
        if (end < 0 || toks[end + 1]?.value !== "def")
          throw new Error(`postscript: /${name} { ... } def expected`);
        let body = toks.slice(pos + 2, end);
        pos = end + 2;
        const params: string[] = [];
        // dict pattern: n dict begin /b exch def /a exch def ... end
        const dictM = body.findIndex((x) => x.value === "begin");
        if (dictM >= 0) {
          let k = dictM + 1;
          const reversed: string[] = [];
          while (body[k]?.value.startsWith("/") && body[k + 1]?.value === "exch") {
            reversed.push(body[k]!.value.slice(1));
            k += 3; // /name exch def
          }
          params.push(...reversed.reverse());
          body = body.slice(k);
          if (body[body.length - 1]?.value === "end") body = body.slice(0, -1);
        }
        defs.push({ name, body, params });
        arities.set(name, { params: params.length, returns: true });
        continue;
      }
      if (t.value.startsWith("/") && toks[pos + 2]?.value === "def") {
        const r = stackSim(PS_CFG, [toks[pos + 1]!], arities, losses);
        decls.push({ kind: "const", name: t.value.slice(1), value: r.stack[0] ?? { kind: "int", value: 0 } });
        pos += 3;
        continue;
      }
      topToks.push(t);
      pos++;
    }
    for (const d of defs) {
      const initial = d.params.map((n) => ({ kind: "name", name: n }) as Expr);
      const r = stackSim(PS_CFG, d.body, arities, losses, initial);
      const body = [...r.stmts];
      if (r.stack.length) body.push({ kind: "return", value: r.stack[r.stack.length - 1] });
      decls.push({ kind: "fn", name: d.name, params: d.params.map((n) => ({ name: n })), body });
    }
    if (topToks.length) {
      const r = stackSim(PS_CFG, topToks, arities, losses);
      for (const s of r.stmts) pushMain(decls, s);
    }
    return { module: { decls }, losses };
  },
  emit: (m) => stackEmit(PS_CFG, m),
});

// ---------------------------------------------------------------- AWK
export const awk = bracePreset({
  id: "awk", name: "AWK", extensions: ["awk"],
  semantics: sem({ intOverflow: "float53", division: "float", truthiness: "c-like", null: "none", string: "bytes", async: "none", memory: "gc" }),
  print: "print", printNames: ["print"], printStmt: true,
  fnKw: ["function"], letKw: [], varKw: [], constKw: [],
  paramStyle: "bare", retStyle: "none",
  types: { int: "number", float: "number", bool: "number", string: "string", void: "void", any: "any" },
  typedParams: false, typedRet: false, semi: true, ifParen: true,
  forStyle: "c", entry: "begin", modifiers: [],
  lambda: false,
  t2: [[/\$\d|\$[A-Za-z_]/, "field", "field references ($0, $1, $NF) are native-only in this subset"],
       [/\bgetline\b/, "getline", "getline is native-only"],
       [/^\s*\/[^/]+\/\s*\{/m, "pattern", "pattern-action rules are native-only in this subset; use BEGIN/END/functions"]],
});

// ---------------------------------------------------------------- Tcl
// proc add {a b} { return [expr {$a + $b}] } / set x [add 1 2] / puts $x
function tclSplitCommands(src: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [], word = "", depthBrace = 0, depthBracket = 0, inQuote = false;
  const flushWord = () => { if (word) { words.push(word); word = ""; } };
  const flushCmd = () => { flushWord(); if (words.length) commands.push(words); words = []; };
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (inQuote) {
      word += c;
      if (c === '"') inQuote = false;
      continue;
    }
    if (c === '"' && depthBrace === 0) { inQuote = true; word += c; continue; }
    if (c === "{") { depthBrace++; word += c; continue; }
    if (c === "}") { depthBrace--; word += c; continue; }
    if (c === "[" && depthBrace === 0) { depthBracket++; word += c; continue; }
    if (c === "]" && depthBrace === 0) { depthBracket--; word += c; continue; }
    if (depthBrace === 0 && depthBracket === 0 && (c === "\n" || c === ";")) { flushCmd(); continue; }
    if (depthBrace === 0 && depthBracket === 0 && /\s/.test(c)) { flushWord(); continue; }
    if (c === "#" && !word && !words.length) { while (i < src.length && src[i] !== "\n") i++; continue; }
    word += c;
  }
  flushCmd();
  return commands;
}
const tclUnbrace = (w: string) => w.startsWith("{") && w.endsWith("}") ? w.slice(1, -1) : w;
function tclExpr(src: string): Expr {
  const cleaned = src.replace(/\$([A-Za-z_][\w]*)/g, "$1")
    .replace(/\beq\b/g, "==").replace(/\bne\b/g, "!=");
  // [cmd args] inside expr
  const bracket = cleaned.match(/\[([^\]]+)\]/);
  if (bracket) {
    const inner = tclCommandExpr(tclSplitCommands(bracket[1]!)[0] ?? []);
    const placeholder = cleaned.replace(bracket[0], "__sub");
    const e = exprFromString(placeholder, "tcl");
    const subst = (x: Expr): Expr => {
      if (x.kind === "name" && x.name === "__sub") return inner;
      if (x.kind === "binary") return { ...x, left: subst(x.left), right: subst(x.right) };
      if (x.kind === "unary") return { ...x, expr: subst(x.expr) };
      if (x.kind === "call") return { ...x, args: x.args.map(subst) };
      return x;
    };
    return subst(e);
  }
  return exprFromString(cleaned, "tcl");
}
function tclWordExpr(w: string): Expr {
  if (w.startsWith("[") && w.endsWith("]")) return tclCommandExpr(tclSplitCommands(w.slice(1, -1))[0] ?? []);
  if (w.startsWith("$")) return { kind: "name", name: w.slice(1).replace(/[{}]/g, "") };
  if (w.startsWith('"') && w.endsWith('"')) {
    const inner = w.slice(1, -1);
    if (inner.includes("$")) {
      const parts: (string | Expr)[] = [];
      let rest = inner;
      for (;;) {
        const m = rest.match(/\$([A-Za-z_][\w]*)/);
        if (!m) { parts.push(rest); break; }
        parts.push(rest.slice(0, m.index));
        parts.push({ kind: "name", name: m[1]! });
        rest = rest.slice(m.index! + m[0].length);
      }
      return { kind: "interp", parts };
    }
    return { kind: "string", value: inner };
  }
  if (/^-?\d+$/.test(w)) return { kind: "int", value: parseInt(w) };
  if (/^-?\d+\.\d+$/.test(w)) return { kind: "float", value: parseFloat(w) };
  if (w.startsWith("{") && w.endsWith("}")) return { kind: "string", value: tclUnbrace(w) };
  return { kind: "string", value: w };
}
function tclCommandExpr(words: string[]): Expr {
  if (!words.length) return { kind: "null" };
  const [head, ...args] = words as [string, ...string[]];
  if (head === "expr") return tclExpr(tclUnbrace(args.join(" ")));
  return { kind: "call", callee: { kind: "name", name: head === "puts" ? "print" : head },
    args: args.map(tclWordExpr) };
}
function tclStmts(src: string, losses: Losses): Stmt[] {
  const stmts: Stmt[] = [];
  const commands = tclSplitCommands(src);
  for (let k = 0; k < commands.length; k++) {
    const words = commands[k]!;
    const [head, ...args] = words as [string, ...string[]];
    if (head === "set" && args.length === 2) {
      stmts.push({ kind: "let", name: args[0]!, mutable: true, init: tclWordExpr(args[1]!) });
    } else if (head === "incr") {
      const by = args[1] ? tclWordExpr(args[1]) : { kind: "int", value: 1 } as Expr;
      stmts.push({ kind: "assign", target: { kind: "name", name: args[0]! }, op: "+=", value: by });
    } else if (head === "return") {
      stmts.push({ kind: "return", value: args.length ? tclWordExpr(args[0]!) : undefined });
    } else if (head === "if") {
      // if {cond} {body} elseif {cond} {body} else {body}
      let idx = 0;
      const condE = tclExpr(tclUnbrace(args[idx++]!));
      if (args[idx] === "then") idx++;
      const then = tclStmts(tclUnbrace(args[idx++]!), losses);
      let els: Stmt[] | undefined;
      if (args[idx] === "elseif") {
        const rest = ["if", ...args.slice(idx + 1)];
        els = tclStmts(rest.map((w) => w.startsWith("{") ? w : w).join(" "), losses);
      } else if (args[idx] === "else") {
        els = tclStmts(tclUnbrace(args[idx + 1]!), losses);
      }
      stmts.push({ kind: "if", cond: condE, then, else: els });
    } else if (head === "while") {
      stmts.push({ kind: "while", cond: tclExpr(tclUnbrace(args[0]!)),
        body: tclStmts(tclUnbrace(args[1]!), losses) });
    } else if (head === "for") {
      const init = tclStmts(tclUnbrace(args[0]!), losses)[0];
      const step = tclStmts(tclUnbrace(args[2]!), losses)[0];
      stmts.push({ kind: "forC", init, cond: tclExpr(tclUnbrace(args[1]!)), step,
        body: tclStmts(tclUnbrace(args[3]!), losses) });
    } else if (head === "foreach") {
      stmts.push({ kind: "forEach", name: args[0]!, iter: tclWordExpr(args[1]!),
        body: tclStmts(tclUnbrace(args[2]!), losses) });
    } else if (head === "break" || head === "continue") {
      stmts.push({ kind: head });
    } else if (head === "proc") {
      losses.t2("tcl/nested-proc", "nested proc definitions are native-only in this subset");
    } else {
      stmts.push({ kind: "expr", expr: tclCommandExpr(words) });
    }
  }
  return stmts;
}
export const tcl = define({
  id: "lang/tcl", name: "Tcl", extensions: ["tcl"],
  semantics: sem({ intOverflow: "bigint", division: "trunc", truthiness: "c-like", null: "none", string: "utf8", async: "coroutine", memory: "gc" }),
  lift(source) {
    const losses = new Losses();
    scanT2(source, "tcl", losses, [
      [/\bupvar\b|\buplevel\b/, "upvar", "upvar/uplevel are native-only"],
      [/\beval\b/, "eval", "eval is native-only"],
      [/\bnamespace\b/, "namespace", "namespaces are native-only in this subset"],
    ]);
    const decls: Decl[] = [];
    for (const words of tclSplitCommands(source)) {
      const [head, ...args] = words as [string, ...string[]];
      if (head === "proc") {
        const name = args[0]!;
        const params = tclUnbrace(args[1]!).trim().split(/\s+/).filter(Boolean)
          .map((n) => ({ name: n.replace(/^\{|\}$/g, "") }));
        decls.push({ kind: "fn", name, params, body: tclStmts(tclUnbrace(args[2]!), losses) });
      } else {
        for (const s of tclStmts(words.join(" "), losses)) pushMain(decls, s);
      }
    }
    return { module: { decls }, losses };
  },
  emit(module) {
    const losses = new Losses();
    emitGate(module, "tcl", losses, { lambda: false });
    const expr = (e: Expr): string => {
      switch (e.kind) {
        case "int": case "float": return String(e.value);
        case "bool": return e.value ? "1" : "0";
        case "string": return JSON.stringify(e.value);
        case "null": return '""';
        case "name": return `$${e.name}`;
        case "array": return `[list ${e.items.map(expr).join(" ")}]`;
        case "map": return `[dict create ${e.entries.map((en) => `${expr(en.key)} ${expr(en.value)}`).join(" ")}]`;
        case "binary": return `[expr {${expr(e.left)} ${e.op} ${expr(e.right)}}]`;
        case "unary": return `[expr {${e.op}${expr(e.expr)}}]`;
        case "call": {
          const flat = flattenName(e.callee);
          if (flat === "print") return `[puts ${e.args.map(expr).join(" ")}]`;
          return `[${flat ?? expr(e.callee)} ${e.args.map(expr).join(" ")}]`.replace(" ]", "]");
        }
        case "member": return expr(e.object);
        case "index": return `[lindex ${expr(e.object)} ${expr(e.index)}]`;
        case "interp": return `"${e.parts.map((p) => typeof p === "string" ? p : `$${p.kind === "name" ? p.name : ""}`).join("")}"`;
        case "lambda": return '""';
        case "await": return expr(e.expr);
        case "native": return '""';
      }
    };
    const stmt = (s: Stmt): string => {
      switch (s.kind) {
        case "let": return `set ${s.name} ${s.init ? expr(s.init) : '""'}`;
        case "assign": return s.op === "+=" && s.target.kind === "name"
          ? `incr ${s.target.name} ${expr(s.value)}`
          : `set ${s.target.kind === "name" ? s.target.name : "x"} ${expr(s.value)}`;
        case "return": return `return${s.value ? " " + expr(s.value) : ""}`;
        case "expr": {
          const e = s.expr;
          if (e.kind === "call" && flattenName(e.callee) === "print")
            return `puts ${e.args.map(expr).join(" ")}`;
          return expr(e).replace(/^\[|\]$/g, "");
        }
        case "if": return `if {${condStr(s.cond)}} {\n${indent(body(s.then))}\n}${s.else ? ` else {\n${indent(body(s.else))}\n}` : ""}`;
        case "while": return `while {${condStr(s.cond)}} {\n${indent(body(s.body))}\n}`;
        case "forRange": return `for {set ${s.name} ${expr(s.from)}} {${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to)}} {incr ${s.name}} {\n${indent(body(s.body))}\n}`;
        case "forEach": return `foreach ${s.name} ${expr(s.iter)} {\n${indent(body(s.body))}\n}`;
        case "forC": return `for {${s.init ? stmt(s.init) : ""}} {${s.cond ? condStr(s.cond) : "1"}} {${s.step ? stmt(s.step) : ""}} {\n${indent(body(s.body))}\n}`;
        case "break": return "break";
        case "continue": return "continue";
        case "comment": return `# ${s.text}`;
        case "native": return `# slop T2 native ${s.lang}`;
      }
    };
    const condStr = (e: Expr): string => {
      // inside expr braces: $vars and bare operators, no [expr] wrapper
      const bare = (x: Expr): string => {
        switch (x.kind) {
          case "name": return `$${x.name}`;
          case "binary": return `${bare(x.left)} ${x.op} ${bare(x.right)}`;
          case "unary": return `${x.op}${bare(x.expr)}`;
          case "call": return expr(x);
          default: return expr(x);
        }
      };
      return bare(e);
    };
    const body = (ss: Stmt[]) => ss.map(stmt).join("\n");
    const { main, rest } = splitEntry(module);
    const out: string[] = [];
    for (const d of rest) {
      if (d.kind === "fn") out.push(`proc ${d.name} {${d.params.map((p) => p.name).join(" ")}} {\n${indent(body(d.body))}\n}`);
      else if (d.kind === "const") out.push(`set ${d.name} ${expr(d.value)}`);
      else if (d.kind === "comment") out.push(`# ${d.text}`);
      else { losses.t2(`tcl/${d.kind}`, `${d.kind} decl has no Tcl form in this subset`); out.push(`# slop T2 tcl/${d.kind}`); }
    }
    if (main) out.push(body(main.body));
    return { code: out.join("\n\n") + "\n", losses };
  },
});

// ---------------------------------------------------------------- sed
// Data model: const _sed = [{op:"s", pattern, replacement, flags, address}, ...]
export const sed = define({
  id: "lang/sed", name: "sed", extensions: ["sed"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "c-like", null: "none", string: "bytes", async: "none", memory: "manual" }),
  t2: [[/^[a-z]*[hHgGx]\s*$/m, "hold-space", "hold space commands are native-only"]],
  lift(source) {
    const losses = new Losses();
    scanT2(source, "sed", losses, [
      [/^[a-z]*[hHgGx]\s*$/m, "hold-space", "hold space commands (h/H/g/G/x) are native-only"],
      [/^[a-z]*[b:]/m, "branch", "branching/labels are native-only in this subset"],
    ]);
    const entries: Expr[] = [];
    for (const raw of source.split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const addrM = line.match(/^(\d+|\$|\/[^/]+\/)(,(\d+|\$|\/[^/]+\/))?\s*/);
      const address = addrM ? addrM[0].trim() : "";
      const rest = addrM ? line.slice(addrM[0].length) : line;
      const fields: { key: Expr; value: Expr }[] = [];
      const push = (k: string, v: string) => fields.push({ key: { kind: "string", value: k }, value: { kind: "string", value: v } });
      if (/^[spdq]$/.test(rest)) {
        push("op", rest); push("pattern", ""); push("replacement", ""); push("flags", "");
      } else if ((rest[0] === "s" || rest[0] === "y") && rest.length > 1) {
        const delim = rest[1]!;
        const parts = rest.slice(2).split(delim);
        if (parts.length < 2) throw new Error(`sed: malformed ${rest[0]} command "${line}"`);
        push("op", rest[0]!); push("pattern", parts[0]!); push("replacement", parts[1]!);
        push("flags", parts[2] ?? "");
      } else throw new Error(`sed: command outside subset: "${line}"`);
      push("address", address);
      entries.push({ kind: "map", entries: fields });
    }
    losses.t1("sed/data-model", "sed script lifted to a _sed command table (const array of maps); it is a stream editor, not a function");
    return { module: { decls: [{ kind: "const", name: "_sed", value: { kind: "array", items: entries } }] }, losses };
  },
  emit(module) {
    const losses = new Losses();
    emitGate(module, "sed", losses, { fnBody: false, print: false, loop: false, lambda: false });
    const table = module.decls.find((d) => d.kind === "const" && d.name === "_sed");
    if (!table || table.kind !== "const" || table.value.kind !== "array") {
      losses.t2("sed/program", "only a _sed command table (from lifting sed) can be emitted; arbitrary code has no sed form");
      return { code: "# slop T2 sed/program\n", losses };
    }
    const out: string[] = [];
    for (const item of table.value.items) {
      if (item.kind !== "map") continue;
      const get = (k: string) => {
        const en = item.entries.find((e) => e.key.kind === "string" && e.key.value === k);
        return en && en.value.kind === "string" ? en.value.value : "";
      };
      const op = get("op"), address = get("address");
      if (op === "s") out.push(`${address}s/${get("pattern")}/${get("replacement")}/${get("flags")}`);
      else if (op === "y") out.push(`${address}y/${get("pattern")}/${get("replacement")}/`);
      else out.push(`${address}${op}`);
    }
    return { code: out.join("\n") + "\n", losses };
  },
});

// ---------------------------------------------------------------- config expr
// Shared expression parser for HCL/CUE/Jsonnet/Pkl/CMake values:
// records {k = v} / {k: v}, lists, refs, calls, ternary, ${} interpolation.
function stringToExpr(value: string, lang: string): Expr {
  if (!value.includes("${")) return { kind: "string", value };
  const parts: (string | Expr)[] = [];
  let rest = value;
  for (;;) {
    const m = rest.match(/\$\{([^}]+)\}/);
    if (!m) { parts.push(rest); break; }
    parts.push(rest.slice(0, m.index));
    parts.push(exprFromString(m[1]!, lang));
    rest = rest.slice(m.index! + m[0].length);
  }
  return { kind: "interp", parts };
}
function configExpr(p: Parser, lang: string): Expr {
  const parseTernary = (): Expr => {
    const condE = parseOr();
    if (p.match("?")) {
      const thenE = configExpr(p, lang);
      p.expect(":");
      const elseE = configExpr(p, lang);
      return { kind: "call", callee: { kind: "name", name: "__if" }, args: [condE, thenE, elseE] };
    }
    return condE;
  };
  const bin = (next: () => Expr, ops: string[]): Expr => {
    let l = next();
    for (;;) {
      const raw = p.peek().value;
      const op = p.opMap[raw] ?? raw;
      if (!ops.includes(op) || !(ops.includes(raw) || raw in p.opMap)) return l;
      p.next();
      l = { kind: "binary", op, left: l, right: next() };
    }
  };
  const parseOr = () => bin(parseAnd, ["||"]);
  const parseAnd = () => bin(parseCmp, ["&&"]);
  const parseCmp = () => bin(parseAdd, ["==", "!=", "<", "<=", ">", ">="]);
  const parseAdd = () => bin(parseMul, ["+", "-"]);
  const parseMul = () => bin(parseUnary, ["*", "/", "%"]);
  const parseUnary = (): Expr => {
    if (p.is("!") || p.is("-") || p.is("not")) {
      const op = p.next().value;
      return { kind: "unary", op: op === "not" ? "!" : op, expr: parseUnary() };
    }
    return parseAtom();
  };
  const parseAtom = (): Expr => {
    if (p.match("{")) {
      const entries: { key: Expr; value: Expr }[] = [];
      while (!p.is("}") && !p.eof()) {
        p.skipSemis();
        if (p.is("}")) break;
        const keyTok = p.next();
        const key = keyTok.kind === "str" ? keyTok.value : keyTok.value;
        if (!p.match("=") && !p.match(":")) throw new Error(`${lang}: expected = or : after key ${key}`);
        entries.push({ key: { kind: "string", value: key }, value: configExpr(p, lang) });
        p.match(","); p.skipSemis();
      }
      p.expect("}");
      return { kind: "map", entries };
    }
    if (p.match("[")) {
      const items: Expr[] = [];
      while (!p.is("]") && !p.eof()) {
        items.push(configExpr(p, lang));
        if (!p.match(",")) break;
      }
      p.expect("]");
      return { kind: "array", items };
    }
    if (p.match("(")) { const e = configExpr(p, lang); p.expect(")"); return e; }
    if (p.is("if")) {
      p.next();
      const condE = configExpr(p, lang);
      p.expect("then");
      const thenE = configExpr(p, lang);
      p.expect("else");
      const elseE = configExpr(p, lang);
      return { kind: "call", callee: { kind: "name", name: "__if" }, args: [condE, thenE, elseE] };
    }
    let e = p.parsePrimary();
    if (e.kind === "string") e = stringToExpr(e.value, lang);
    for (;;) {
      if (p.match(".")) e = { kind: "member", object: e, name: p.ident() };
      else if (p.match("(")) {
        const args: Expr[] = [];
        while (!p.is(")") && !p.eof()) { args.push(configExpr(p, lang)); if (!p.match(",")) break; }
        p.expect(")");
        e = { kind: "call", callee: e, args };
      } else if (p.match("[")) {
        const idx = configExpr(p, lang);
        p.expect("]");
        e = { kind: "index", object: e, index: idx };
      } else break;
    }
    return e;
  };
  return parseTernary();
}
function configParser(src: string, lang: string, opts: ParserOpts = {}): Parser {
  const p = makeParser(src, lang, opts);
  p.opMap = { and: "&&", or: "||", ...opts.opMap };
  return p;
}
function configExprStr(e: Expr, opts: { interpStyle?: "dollar" | "concat"; recordEq?: boolean } = {}): string {
  const self = (x: Expr): string => {
    if (isIfCall(x)) return `(${self(x.args[0]!)} ? ${self(x.args[1]!)} : ${self(x.args[2]!)})`;
    switch (x.kind) {
      case "map": return `{\n${indent(x.entries.map((en) => `${en.key.kind === "string" ? en.key.value : self(en.key)}${opts.recordEq ? " =" : ":"} ${self(en.value)}`).join("\n"))}\n}`;
      case "array": return `[${x.items.map(self).join(", ")}]`;
      case "interp": return opts.interpStyle === "dollar"
        ? `"${x.parts.map((p) => typeof p === "string" ? p : `\${${self(p)}}`).join("")}"`
        : x.parts.map((p) => typeof p === "string" ? JSON.stringify(p) : self(p)).join(" + ");
      default: return makeExpr({})(x);
    }
  };
  // makeExpr does not recurse into map/array with our renderer; handle via walk replacement:
  const render = (x: Expr): string => {
    switch (x.kind) {
      case "map": case "array": case "interp": return self(x);
      case "binary": return `(${render(x.left)} ${x.op} ${render(x.right)})`;
      case "unary": return `${x.op}${render(x.expr)}`;
      case "call": return `${render(x.callee)}(${x.args.map(render).join(", ")})`;
      case "member": return `${render(x.object)}.${x.name}`;
      case "index": return `${render(x.object)}[${render(x.index)}]`;
      case "lambda": return Array.isArray(x.body) ? "null" : render(x.body);
      default: return self(x);
    }
  };
  return render(e);
}

// ---------------------------------------------------------------- jq / yq
function jqLift(lang: "jq" | "yq", source: string) {
  const losses = new Losses();
  scanT2(source, lang, losses, [
    [/\bgetpath\b|\bpaths\b/, "paths", "path expressions are native-only in this subset"],
    [/\brecurse\b|\.\./, "recurse", "recursive descent (..) is native-only"],
    [/\$__loc__|\benv\b/, "env", "env/$__loc__ are native-only"],
  ]);
  const decls: Decl[] = [];
  let rest = source.trim();
  // defs
  for (;;) {
    const m = rest.match(/^def\s+([A-Za-z_][\w]*)\s*(?:\(([^)]*)\))?\s*:\s*/);
    if (!m) break;
    const name = m[1]!;
    const params = m[2] ? m[2].split(";").map((s) => s.trim()).filter(Boolean).map((n) => ({ name: n })) : [];
    rest = rest.slice(m[0].length);
    // body runs to ; at depth 0
    let depth = 0, end = -1;
    for (let k = 0; k < rest.length; k++) {
      if ("([{".includes(rest[k]!)) depth++;
      if (")]}".includes(rest[k]!)) depth--;
      if (rest[k] === ";" && depth === 0) { end = k; break; }
    }
    if (end < 0) throw new Error(`${lang}: def ${name} missing ;`);
    const bodySrc = rest.slice(0, end);
    rest = rest.slice(end + 1).trim();
    const e = jqExpr(bodySrc, lang, losses);
    if (params.length) decls.push({ kind: "fn", name, params, body: [{ kind: "return", value: e }] });
    else decls.push({ kind: "const", name, value: e });
  }
  if (rest) {
    const e = jqExpr(rest, lang, losses);
    decls.push({ kind: "fn", name: "main", params: [{ name: "input" }],
      body: [{ kind: "return", value: e }] });
  }
  return { module: { decls }, losses };
}
function jqExpr(src: string, lang: string, losses: Losses): Expr {
  // pipe split at depth 0
  const parts: string[] = [];
  let depth = 0, cur = "";
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if ("([{".includes(c)) depth++;
    if (")]}".includes(c)) depth--;
    if (c === "|" && depth === 0 && src[i + 1] !== "|" && src[i - 1] !== "|") {
      parts.push(cur); cur = "";
    } else cur += c;
  }
  parts.push(cur);
  let e = jqTerm(parts[0]!.trim(), lang, losses);
  for (const part of parts.slice(1)) {
    const rhs = part.trim();
    if (rhs.startsWith(".")) {
      // .foo applied to e
      const member = rhs.match(/^\.([A-Za-z_][\w]*)/);
      e = member ? { kind: "member", object: e, name: member[1]! } : e;
    } else {
      const call = jqTerm(rhs, lang, losses);
      if (call.kind === "call") e = { ...call, args: [e, ...call.args] };
      else if (call.kind === "name") e = { kind: "call", callee: call, args: [e] };
      else e = call;
    }
  }
  return e;
}
function jqTerm(src: string, lang: string, losses: Losses): Expr {
  const s = src.trim();
  if (s === ".") return { kind: "name", name: "input" };
  const member = s.match(/^\.([A-Za-z_][\w]*)((?:\.[A-Za-z_][\w]*)*)$/);
  if (member) {
    let e: Expr = { kind: "member", object: { kind: "name", name: "input" }, name: member[1]! };
    for (const extra of member[2]!.split(".").filter(Boolean))
      e = { kind: "member", object: e, name: extra };
    return e;
  }
  const iterMember = s.match(/^\.([A-Za-z_][\w]*)\[\]((?:\.[A-Za-z_][\w]*)*)$/);
  if (iterMember) {
    losses.t1(`${lang}/iterate`, ".foo[] iteration lowered to iterate(input.foo)");
    let e: Expr = { kind: "call", callee: { kind: "name", name: "iterate" },
      args: [{ kind: "member", object: { kind: "name", name: "input" }, name: iterMember[1]! }] };
    for (const extra of iterMember[2]!.split(".").filter(Boolean))
      e = { kind: "member", object: e, name: extra };
    return e;
  }
  if (s === ".[]") {
    losses.t1(`${lang}/iterate`, ".[] iteration lowered to iterate(input)");
    return { kind: "call", callee: { kind: "name", name: "iterate" }, args: [{ kind: "name", name: "input" }] };
  }
  const ifM = s.match(/^if\s+(.+?)\s+then\s+(.+?)\s+else\s+(.+?)\s+end$/s);
  if (ifM)
    return { kind: "call", callee: { kind: "name", name: "__if" },
      args: [jqExpr(ifM[1]!, lang, losses), jqExpr(ifM[2]!, lang, losses), jqExpr(ifM[3]!, lang, losses)] };
  // object / array / call / literal via config parser with . rewritten
  const rewritten = s.replace(/;/g, ",").replace(/\.([A-Za-z_][\w]*)/g, "input.$1").replace(/(^|[^\w.])\.(?![\w])/g, "$1input");
  const p = configParser(rewritten, lang);
  p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false }, null: { kind: "null" } };
  const e = configExpr(p, lang);
  if (!p.eof()) throw new Error(`${lang}: trailing "${p.peek().value}" in filter "${s}"`);
  return e;
}
function jqEmit(lang: "jq" | "yq", module: Module) {
  const losses = new Losses();
  emitGate(module, lang, losses, { print: false, loop: false, lambda: false, breakContinue: false });
  const render = (e: Expr): string => {
    if (isIfCall(e)) return `if ${render(e.args[0]!)} then ${render(e.args[1]!)} else ${render(e.args[2]!)} end`;
    switch (e.kind) {
      case "name": return e.name === "input" ? "." : e.name;
      case "member": {
        const obj = render(e.object);
        return obj === "." ? `.${e.name}` : `${obj}.${e.name}`;
      }
      case "call": {
        const flat = flattenName(e.callee);
        if (flat === "iterate") return `${render(e.args[0]!)}[]`;
        return `${flat ?? render(e.callee)}(${e.args.map(render).join("; ")})`;
      }
      case "map": return `{${e.entries.map((en) => `${en.key.kind === "string" ? en.key.value : render(en.key)}: ${render(en.value)}`).join(", ")}}`;
      case "array": return `[${e.items.map(render).join(", ")}]`;
      case "binary": return `(${render(e.left)} ${e.op} ${render(e.right)})`;
      case "unary": return `${e.op}${render(e.expr)}`;
      case "index": return `${render(e.object)}[${render(e.index)}]`;
      default: return configExprStr(e);
    }
  };
  const out: string[] = [];
  let mainFilter: string | undefined;
  for (const d of module.decls) {
    if (d.kind === "fn" && (d.name === "_main" || d.name === "main")) {
      const ret = d.body.find((s) => s.kind === "return");
      if (ret?.kind === "return" && ret.value) mainFilter = render(ret.value);
      else losses.t2(`${lang}/main`, "main filter must be a single return expression");
    } else if (d.kind === "fn") {
      const ret = d.body.length === 1 && d.body[0]!.kind === "return" ? d.body[0]!.value : undefined;
      if (!ret) { losses.t2(`${lang}/fn-body`, `function ${d.name} body is not a single expression`); continue; }
      out.push(`def ${d.name}${d.params.length ? `(${d.params.map((p) => p.name).join("; ")})` : ""}: ${render(ret)};`);
    } else if (d.kind === "const") out.push(`def ${d.name}: ${render(d.value)};`);
    else if (d.kind === "comment") out.push(`# ${d.text}`);
    else losses.t2(`${lang}/${d.kind}`, `${d.kind} decl has no ${lang} form in this subset`);
  }
  if (mainFilter) out.push(mainFilter);
  return { code: out.join("\n") + "\n", losses };
}
const JQ_SEM = sem({ intOverflow: "float53", division: "float", truthiness: "python", null: "null", string: "utf8", async: "none", memory: "gc" });
export const jq = define({
  id: "lang/jq", name: "jq", extensions: ["jq"], semantics: JQ_SEM,
  t2: [[/\brecurse\b|\.\./, "recurse", "recursive descent (..) is native-only"]],
  lift: (s) => jqLift("jq", s), emit: (m) => jqEmit("jq", m),
});
export const yq = define({
  id: "lang/yq", name: "yq", extensions: ["yq"], semantics: JQ_SEM,
  t2: [[/\brecurse\b|\.\./, "recurse", "recursive descent (..) is native-only"]],
  lift: (s) => jqLift("yq", s), emit: (m) => jqEmit("yq", m),
});

// ---------------------------------------------------------------- HCL / Terraform
export const hcl = define({
  id: "lang/hcl", name: "HCL / Terraform", extensions: ["tf", "hcl"],
  semantics: sem({ intOverflow: "bigint", division: "float", truthiness: "strict-bool", null: "null", string: "utf8", async: "none", memory: "gc" }),
  lift(source) {
    const losses = new Losses();
    scanT2(source, "hcl", losses, [
      [/\bfor_each\b|\bcount\s*=/, "meta-arg", "count/for_each meta-arguments are native-only in this subset"],
      [/\bdynamic\s+"/, "dynamic", "dynamic blocks are native-only"],
      [/<<-?EOT/, "heredoc", "heredocs are native-only in this subset"],
    ]);
    const p = configParser(source, "hcl", { lineComments: ["#", "//"], blockComments: [["/*", "*/"]] });
    p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false }, null: { kind: "null" } };
    const decls: Decl[] = [];
    const parseBlockBody = (): { key: Expr; value: Expr }[] => {
      const entries: { key: Expr; value: Expr }[] = [];
      p.expect("{");
      while (!p.is("}") && !p.eof()) {
        p.skipSemis();
        if (p.is("}")) break;
        const name = p.ident();
        if (p.match("=")) {
          entries.push({ key: { kind: "string", value: name }, value: configExpr(p, "hcl") });
        } else {
          const labels: string[] = [];
          while (p.peek().kind === "str") labels.push(p.next().value);
          const inner = parseBlockBody();
          const key = labels.length ? `${name}__${labels.join("__")}` : name;
          entries.push({ key: { kind: "string", value: key }, value: { kind: "map", entries: inner } });
        }
        p.skipSemis();
      }
      p.expect("}");
      return entries;
    };
    while (!p.eof()) {
      p.skipSemis();
      if (p.eof()) break;
      const name = p.ident();
      if (p.match("=")) {
        decls.push({ kind: "const", name, value: configExpr(p, "hcl") });
      } else {
        const labels: string[] = [];
        while (p.peek().kind === "str") labels.push(p.next().value);
        const entries = parseBlockBody();
        decls.push({ kind: "const", name: [name, ...labels].join("__"),
          value: { kind: "map", entries } });
      }
      p.skipSemis();
    }
    losses.t1("hcl/block-model", "blocks lifted to const maps named block__label; attributes are consts");
    return { module: { decls }, losses };
  },
  emit(module) {
    const losses = new Losses();
    emitGate(module, "hcl", losses, { fnBody: false, print: false, loop: false, lambda: false });
    const renderBlock = (entries: { key: Expr; value: Expr }[]): string =>
      entries.map((en) => {
        const key = en.key.kind === "string" ? en.key.value : "x";
        if (key.includes("__") && en.value.kind === "map") {
          const [name, ...labels] = key.split("__");
          return `${name} ${labels.map((l) => JSON.stringify(l)).join(" ")} {\n${indent(renderBlock(en.value.entries))}\n}`;
        }
        return `${key} = ${configExprStr(en.value, { interpStyle: "dollar", recordEq: true })}`;
      }).join("\n");
    const out: string[] = [];
    for (const d of module.decls) {
      if (d.kind === "const" && d.name.includes("__") && d.value.kind === "map") {
        const [name, ...labels] = d.name.split("__");
        out.push(`${name} ${labels.map((l) => JSON.stringify(l)).join(" ")} {\n${indent(renderBlock(d.value.entries))}\n}`);
      } else if (d.kind === "const") out.push(`${d.name} = ${configExprStr(d.value, { interpStyle: "dollar", recordEq: true })}`);
      else if (d.kind === "struct") {
        losses.t1("hcl/struct", "struct emitted as a variable block with type object");
        out.push(`variable "${d.name}" {\n  type = object({ ${d.fields.map((f) => `${f.name} = string`).join(", ")} })\n}`);
      } else if (d.kind === "comment") out.push(`# ${d.text}`);
      else if (d.kind !== "fn") { losses.t2(`hcl/${d.kind}`, `${d.kind} decl has no HCL form`); }
    }
    return { code: out.join("\n\n") + "\n", losses };
  },
});

// ---------------------------------------------------------------- Dockerfile
export const dockerfile = define({
  id: "lang/dockerfile", name: "Dockerfile", extensions: ["dockerfile"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "c-like", null: "none", string: "bytes", async: "none", memory: "manual" }),
  lift(source) {
    const losses = new Losses();
    scanT2(source, "dockerfile", losses, [
      [/--mount=/, "buildkit-mount", "BuildKit --mount is native-only in this subset"],
      [/<<EOF/, "heredoc", "heredoc instructions are native-only in this subset"],
    ]);
    const joined = source.replace(/\\\n\s*/g, " ");
    const entries: Expr[] = [];
    for (const raw of joined.split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const m = line.match(/^([A-Z]+)\s+(.*)$/);
      if (!m) throw new Error(`dockerfile: unexpected line "${line}"`);
      entries.push({ kind: "map", entries: [
        { key: { kind: "string", value: "op" }, value: { kind: "string", value: m[1]! } },
        { key: { kind: "string", value: "args" }, value: { kind: "string", value: m[2]!.trim() } },
      ] });
    }
    losses.t1("dockerfile/data-model", "instructions lifted to a _dockerfile table (const array of maps)");
    return { module: { decls: [{ kind: "const", name: "_dockerfile", value: { kind: "array", items: entries } }] }, losses };
  },
  emit(module) {
    const losses = new Losses();
    emitGate(module, "dockerfile", losses, { fnBody: false, print: false, loop: false, lambda: false });
    const table = module.decls.find((d) => d.kind === "const" && d.name === "_dockerfile");
    if (!table || table.kind !== "const" || table.value.kind !== "array") {
      losses.t2("dockerfile/program", "only a _dockerfile instruction table can be emitted; arbitrary code has no Dockerfile form");
      return { code: "# slop T2 dockerfile/program\n", losses };
    }
    const out: string[] = [];
    for (const item of table.value.items) {
      if (item.kind !== "map") continue;
      const get = (k: string) => {
        const en = item.entries.find((e) => e.key.kind === "string" && e.key.value === k);
        return en && en.value.kind === "string" ? en.value.value : "";
      };
      out.push(`${get("op")} ${get("args")}`);
    }
    return { code: out.join("\n") + "\n", losses };
  },
});

// ---------------------------------------------------------------- Makefile
export const makefile = define({
  id: "lang/makefile", name: "Makefile", extensions: ["mk"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "c-like", null: "none", string: "bytes", async: "none", memory: "manual" }),
  lift(source) {
    const losses = new Losses();
    scanT2(source, "makefile", losses, [
      [/\$\(shell\s/, "shell-fn", "$(shell ...) is native-only (effect at parse time)"],
      [/\$\(eval\s/, "eval", "$(eval ...) is native-only"],
      [/^include\s/m, "include", "include is native-only in this subset"],
    ]);
    const decls: Decl[] = [];
    let current: { name: string; deps: string[]; recipe: string[] } | null = null;
    const flush = () => {
      if (!current) return;
      decls.push({ kind: "const", name: `_target_${current.name.replace(/[^A-Za-z0-9_]/g, "_")}`,
        value: { kind: "map", entries: [
          { key: { kind: "string", value: "name" }, value: { kind: "string", value: current.name } },
          { key: { kind: "string", value: "deps" }, value: { kind: "array", items: current.deps.map((d) => ({ kind: "string", value: d } as Expr)) } },
          { key: { kind: "string", value: "recipe" }, value: { kind: "array", items: current.recipe.map((r) => ({ kind: "string", value: r } as Expr)) } },
        ] } });
      current = null;
    };
    for (const raw of source.split("\n")) {
      if (raw.startsWith("\t")) {
        if (current) current.recipe.push(raw.slice(1));
        continue;
      }
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const varM = line.match(/^([A-Za-z_][\w]*)\s*[:?+]?=\s*(.*)$/);
      const targetM = line.match(/^([A-Za-z0-9_.\-%]+)\s*:\s*(.*)$/);
      if (varM && !line.includes(":") || varM && line.indexOf("=") < (line.indexOf(":") < 0 ? Infinity : line.indexOf(":"))) {
        flush();
        const val = varM[2]!.trim();
        decls.push({ kind: "const", name: varM[1]!,
          value: /^-?\d+$/.test(val) ? { kind: "int", value: parseInt(val) } : { kind: "string", value: val } });
      } else if (targetM) {
        flush();
        if (targetM[1] === ".PHONY") {
          decls.push({ kind: "const", name: "_phony",
            value: { kind: "array", items: targetM[2]!.trim().split(/\s+/).filter(Boolean).map((d) => ({ kind: "string", value: d } as Expr)) } });
        } else {
          current = { name: targetM[1]!, deps: targetM[2]!.trim().split(/\s+/).filter(Boolean), recipe: [] };
        }
      } else throw new Error(`makefile: unexpected line "${line}"`);
    }
    flush();
    losses.t1("makefile/data-model", "targets lifted to _target_<name> const maps {name, deps, recipe}; variables are consts");
    return { module: { decls }, losses };
  },
  emit(module) {
    const losses = new Losses();
    emitGate(module, "makefile", losses, { fnBody: false, print: false, loop: false, lambda: false });
    const out: string[] = [];
    for (const d of module.decls) {
      if (d.kind === "const" && d.name.startsWith("_target_") && d.value.kind === "map") {
        const get = (k: string) => d.value.kind === "map"
          ? d.value.entries.find((e) => e.key.kind === "string" && e.key.value === k)?.value : undefined;
        const name = get("name")?.kind === "string" ? (get("name") as Extract<Expr, { kind: "string" }>).value : d.name;
        const deps = get("deps")?.kind === "array" ? (get("deps") as Extract<Expr, { kind: "array" }>).items
          .map((i) => i.kind === "string" ? i.value : "").join(" ") : "";
        const recipe = get("recipe")?.kind === "array" ? (get("recipe") as Extract<Expr, { kind: "array" }>).items
          .map((i) => i.kind === "string" ? i.value : "") : [];
        out.push(`${name}:${deps ? " " + deps : ""}${recipe.length ? "\n" + recipe.map((r) => `\t${r}`).join("\n") : ""}`);
      } else if (d.kind === "const" && d.name === "_phony" && d.value.kind === "array") {
        out.push(`.PHONY: ${d.value.items.map((i) => i.kind === "string" ? i.value : "").join(" ")}`);
      } else if (d.kind === "const") {
        out.push(`${d.name} = ${d.value.kind === "string" ? d.value.value : configExprStr(d.value)}`);
      } else if (d.kind === "comment") out.push(`# ${d.text}`);
      else if (d.kind !== "fn") losses.t2(`makefile/${d.kind}`, `${d.kind} decl has no Makefile form`);
    }
    return { code: out.join("\n\n") + "\n", losses };
  },
});

// ---------------------------------------------------------------- CMake
export const cmake = define({
  id: "lang/cmake", name: "CMake", extensions: ["cmake"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "c-like", null: "none", string: "bytes", async: "none", memory: "manual" }),
  lift(source) {
    const losses = new Losses();
    scanT2(source, "cmake", losses, [
      [/\bgenerator_expression\b|\$</, "genex", "generator expressions ($<...>) are native-only"],
      [/\bmacro\s*\(/i, "macro", "macros (textual scope) are native-only in this subset"],
    ]);
    const decls: Decl[] = [];
    // tokenise commands name(args) with nesting
    const commands: { name: string; args: string }[] = [];
    let i = 0;
    const clean = source.replace(/#[^\n]*/g, "");
    while (i < clean.length) {
      const m = clean.slice(i).match(/^\s*([A-Za-z_][\w]*)\s*\(/);
      if (!m) { i++; continue; }
      const name = m[1]!.toLowerCase();
      let depth = 1, j = i + m[0].length;
      const start = j;
      while (j < clean.length && depth > 0) {
        if (clean[j] === "(") depth++;
        if (clean[j] === ")") depth--;
        j++;
      }
      commands.push({ name, args: clean.slice(start, j - 1).trim() });
      i = j;
    }
    const argList = (args: string): Expr[] =>
      args.split(/\s+/).filter(Boolean).map((a) => {
        const unq = a.replace(/^"|"$/g, "");
        if (/^-?\d+$/.test(unq)) return { kind: "int", value: parseInt(unq) } as Expr;
        if (/^\$\{(\w+)\}$/.test(unq)) return { kind: "name", name: unq.slice(2, -1) } as Expr;
        return { kind: "string", value: unq } as Expr;
      });
    const condExpr = (args: string): Expr => {
      const parts = args.split(/\s+/).filter(Boolean);
      const ops: Record<string, string> = { GREATER: ">", LESS: "<", EQUAL: "==", STREQUAL: "==", AND: "&&", OR: "||" };
      if (parts.length === 3 && ops[parts[1]!])
        return { kind: "binary", op: ops[parts[1]!]!,
          left: argList(parts[0]!)[0]!, right: argList(parts[2]!)[0]! };
      if (parts.length === 2 && parts[0] === "NOT")
        return { kind: "unary", op: "!", expr: argList(parts[1]!)[0]! };
      return argList(args)[0] ?? { kind: "bool", value: true };
    };
    let pos = 0;
    const parseBlock = (stops: string[]): Stmt[] => {
      const stmts: Stmt[] = [];
      while (pos < commands.length && !stops.includes(commands[pos]!.name)) {
        const cmd = commands[pos++]!;
        if (cmd.name === "set") {
          const [name, ...vals] = cmd.args.split(/\s+/).filter(Boolean);
          stmts.push({ kind: "let", name: name!, mutable: true,
            init: vals.length === 1 ? argList(vals[0]!)[0] : { kind: "array", items: argList(vals.join(" ")) } });
        } else if (cmd.name === "message") {
          const args = argList(cmd.args.replace(/^(STATUS|WARNING|FATAL_ERROR)\s+/, ""));
          stmts.push({ kind: "expr", expr: { kind: "call", callee: { kind: "name", name: "print" }, args } });
        } else if (cmd.name === "math") {
          const m = cmd.args.match(/^EXPR\s+(\w+)\s+"([^"]+)"$/);
          if (m) stmts.push({ kind: "let", name: m[1]!, mutable: true,
            init: exprFromString(m[2]!.replace(/\$\{(\w+)\}/g, "$1"), "cmake") });
          else losses.t2("cmake/math", "math() forms other than EXPR are native-only in this subset");
        } else if (cmd.name === "if") {
          const condE = condExpr(cmd.args);
          const then = parseBlock(["elseif", "else", "endif"]);
          let els: Stmt[] | undefined;
          if (commands[pos]?.name === "elseif") {
            const c2 = condExpr(commands[pos++]!.args);
            const t2 = parseBlock(["else", "endif"]);
            let e2: Stmt[] | undefined;
            if (commands[pos]?.name === "else") { pos++; e2 = parseBlock(["endif"]); }
            els = [{ kind: "if", cond: c2, then: t2, else: e2 }];
          } else if (commands[pos]?.name === "else") {
            pos++;
            els = parseBlock(["endif"]);
          }
          pos++; // endif
          stmts.push({ kind: "if", cond: condE, then, else: els });
        } else if (cmd.name === "foreach") {
          const [name, ...rest] = cmd.args.split(/\s+/).filter(Boolean);
          const body = parseBlock(["endforeach"]);
          pos++;
          stmts.push({ kind: "forEach", name: name!,
            iter: { kind: "array", items: argList(rest.join(" ")) }, body });
        } else if (cmd.name === "while") {
          const condE = condExpr(cmd.args);
          const body = parseBlock(["endwhile"]);
          pos++;
          stmts.push({ kind: "while", cond: condE, body });
        } else if (cmd.name === "return") {
          const m = cmd.args.match(/PROPAGATE\s+(\w+)/);
          stmts.push({ kind: "return", value: m ? { kind: "name", name: m[1]! } : undefined });
        } else if (cmd.name === "function") {
          losses.t2("cmake/nested-function", "nested function definitions are native-only in this subset");
          parseBlock(["endfunction"]);
          pos++;
        } else {
          stmts.push({ kind: "expr", expr: { kind: "call",
            callee: { kind: "name", name: cmd.name }, args: argList(cmd.args) } });
        }
      }
      return stmts;
    };
    while (pos < commands.length) {
      if (commands[pos]!.name === "function") {
        const [name, ...params] = commands[pos++]!.args.split(/\s+/).filter(Boolean);
        const body = parseBlock(["endfunction"]);
        pos++;
        decls.push({ kind: "fn", name: name!, params: params.map((n) => ({ name: n })), body });
      } else {
        for (const s of parseBlock(["function"])) {
          if (s.kind === "let" && s.init) decls.push({ kind: "const", name: s.name, value: s.init });
          else pushMain(decls, s);
        }
      }
    }
    return { module: { decls }, losses };
  },
  emit(module) {
    const losses = new Losses();
    emitGate(module, "cmake", losses, { lambda: false, breakContinue: false });
    const argStr = (e: Expr): string => {
      switch (e.kind) {
        case "string": return /\s/.test(e.value) ? JSON.stringify(e.value) : e.value;
        case "name": return `\${${e.name}}`;
        case "int": case "float": return String(e.value);
        case "bool": return e.value ? "TRUE" : "FALSE";
        case "array": return e.items.map(argStr).join(" ");
        default: return configExprStr(e);
      }
    };
    const condStr = (e: Expr): string => {
      if (e.kind === "binary") {
        const ops: Record<string, string> = { ">": "GREATER", "<": "LESS", "==": "EQUAL", "&&": "AND", "||": "OR" };
        return `${argStr(e.left)} ${ops[e.op] ?? e.op} ${argStr(e.right)}`;
      }
      if (e.kind === "unary" && e.op === "!") return `NOT ${argStr(e.expr)}`;
      return argStr(e);
    };
    const stmt = (s: Stmt): string => {
      switch (s.kind) {
        case "let": return `set(${s.name} ${s.init ? argStr(s.init) : ""})`;
        case "assign": return `set(${s.target.kind === "name" ? s.target.name : "x"} ${argStr(s.value)})`;
        case "return": return s.value?.kind === "name" ? `return(PROPAGATE ${s.value.name})` : "return()";
        case "expr": {
          const e = s.expr;
          if (e.kind === "call" && flattenName(e.callee) === "print")
            return `message(STATUS ${e.args.map((a) => a.kind === "string" ? JSON.stringify(a.value) : argStr(a)).join(" ")})`;
          if (e.kind === "call") return `${flattenName(e.callee)}(${e.args.map(argStr).join(" ")})`;
          return `message(STATUS ${argStr(e)})`;
        }
        case "if": return `if(${condStr(s.cond)})\n${indent(body(s.then))}${s.else ? `\nelse()\n${indent(body(s.else))}` : ""}\nendif()`;
        case "while": return `while(${condStr(s.cond)})\n${indent(body(s.body))}\nendwhile()`;
        case "forEach": return `foreach(${s.name} ${argStr(s.iter)})\n${indent(body(s.body))}\nendforeach()`;
        case "forRange": losses.t1("cmake/for-range", "for-range emitted as foreach RANGE");
          return `foreach(${s.name} RANGE ${argStr(s.from)} ${s.inclusive ? argStr(s.to) : argStr(s.to)})\n${indent(body(s.body))}\nendforeach()`;
        case "comment": return `# ${s.text}`;
        default: losses.t2(`cmake/${s.kind}`, `${s.kind} has no CMake form in this subset`); return "# slop T2";
      }
    };
    const body = (ss: Stmt[]) => ss.map(stmt).join("\n");
    const { main, rest } = splitEntry(module);
    const out: string[] = [];
    for (const d of rest) {
      if (d.kind === "fn") out.push(`function(${d.name}${d.params.length ? " " + d.params.map((p) => p.name).join(" ") : ""})\n${indent(body(d.body))}\nendfunction()`);
      else if (d.kind === "const") out.push(`set(${d.name} ${argStr(d.value)})`);
      else if (d.kind === "comment") out.push(`# ${d.text}`);
      else losses.t2(`cmake/${d.kind}`, `${d.kind} decl has no CMake form in this subset`);
    }
    if (main) out.push(body(main.body));
    return { code: out.join("\n\n") + "\n", losses };
  },
});

// ---------------------------------------------------------------- CUE
export const cue = define({
  id: "lang/cue", name: "CUE", extensions: ["cue"],
  semantics: sem({ intOverflow: "bigint", division: "float", truthiness: "strict-bool", null: "null", string: "utf8", async: "none", memory: "gc" }),
  t2: [[/&/, "unification", "unification (&) is native-only"]],
  lift(source) {
    const losses = new Losses();
    scanT2(source, "cue", losses, [
      [/&/, "unification", "unification (&) is native-only"],
      [/\bfor\s+\w+\s+in\b/, "comprehension", "comprehensions are native-only in this subset"],
      [/\.\.\./, "ellipsis", "open definitions (...) are native-only"],
    ]);
    const p = configParser(source, "cue", { lineComments: ["//"] });
    p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false }, null: { kind: "null" } };
    const decls: Decl[] = [];
    const TYPE_NAMES = new Set(["string", "int", "float", "bool", "number", "bytes"]);
    while (!p.eof()) {
      p.skipSemis();
      if (p.eof()) break;
      if (p.is("package")) { p.next(); p.ident(); continue; }
      if (p.is("import")) { p.next(); const src = p.next().value; decls.push({ kind: "import", source: src }); continue; }
      const isDef = p.match("#");
      const name = p.ident();
      p.expect(":");
      if (isDef && p.is("{")) {
        // definition: fields with types -> struct; fields with values -> const
        p.next();
        const fields: { name: string; type?: Type }[] = [];
        const entries: { key: Expr; value: Expr }[] = [];
        let allTypes = true;
        while (!p.is("}") && !p.eof()) {
          p.skipSemis();
          if (p.is("}")) break;
          const fname = p.ident();
          p.expect(":");
          if (p.peek().kind === "ident" && TYPE_NAMES.has(p.peek().value) &&
              (p.peek(1).kind === "ident" || [",", "}", ";"].includes(p.peek(1).value))) {
            fields.push({ name: fname, type: typeKind(p.next().value) });
          } else {
            allTypes = false;
            entries.push({ key: { kind: "string", value: fname }, value: configExpr(p, "cue") });
          }
          p.match(","); p.skipSemis();
        }
        p.expect("}");
        if (allTypes) decls.push({ kind: "struct", name, fields });
        else decls.push({ kind: "const", name, value: { kind: "map", entries } });
        continue;
      }
      decls.push({ kind: "const", name, value: configExpr(p, "cue") });
      p.skipSemis();
    }
    return { module: { decls }, losses };
  },
  emit(module) {
    const losses = new Losses();
    emitGate(module, "cue", losses, { fnBody: false, print: false, loop: false, lambda: false });
    const out: string[] = ["package main"];
    const type = (t?: Type) => t?.kind === "string" ? "string" : t?.kind === "float" ? "float" : t?.kind === "bool" ? "bool" : "int";
    for (const d of module.decls) {
      if (d.kind === "struct")
        out.push(`#${d.name}: {\n${indent(d.fields.map((f) => `${f.name}: ${type(f.type)}`).join("\n"))}\n}`);
      else if (d.kind === "const") out.push(`${d.name}: ${configExprStr(d.value, { interpStyle: "dollar" })}`);
      else if (d.kind === "import") out.push(`import ${JSON.stringify(d.source)}`);
      else if (d.kind === "comment") out.push(`// ${d.text}`);
      else if (d.kind !== "fn") losses.t2(`cue/${d.kind}`, `${d.kind} decl has no CUE form in this subset`);
    }
    return { code: out.join("\n\n") + "\n", losses };
  },
});

// ---------------------------------------------------------------- Jsonnet
export const jsonnet = define({
  id: "lang/jsonnet", name: "Jsonnet", extensions: ["jsonnet", "libsonnet"],
  semantics: sem({ intOverflow: "float53", division: "float", truthiness: "strict-bool", null: "null", string: "utf16", async: "none", memory: "gc" }),
  lift(source) {
    const losses = new Losses();
    scanT2(source, "jsonnet", losses, [
      [/\berror\b/, "error", "error is native-only"],
      [/\bimportstr\b|\bimportbin\b/, "importstr", "importstr/importbin are native-only"],
      [/\+\s*:/, "field-plus", "+: field inheritance is native-only"],
    ]);
    const p = configParser(source, "jsonnet", { lineComments: ["//", "#"], blockComments: [["/*", "*/"]] });
    p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false }, null: { kind: "null" } };
    const decls: Decl[] = [];
    while (p.is("local")) {
      p.next();
      for (;;) {
        const name = p.ident();
        if (p.match("(")) {
          const params: Param[] = [];
          while (!p.is(")") && !p.eof()) {
            params.push({ name: p.ident() });
            if (p.match("=")) p.parseExpr();
            if (!p.match(",")) break;
          }
          p.expect(")");
          p.expect("=");
          const e = configExpr(p, "jsonnet");
          decls.push({ kind: "fn", name, params, body: [{ kind: "return", value: e }] });
        } else {
          p.expect("=");
          decls.push({ kind: "const", name, value: configExpr(p, "jsonnet") });
        }
        if (!p.match(",")) break;
      }
      p.expect(";");
    }
    if (!p.eof()) {
      const e = configExpr(p, "jsonnet");
      decls.push({ kind: "const", name: "_result", value: e });
    }
    return { module: renameCalls({ decls }, { "std.length": "len" }), losses };
  },
  emit(module) {
    const losses = new Losses();
    emitGate(module, "jsonnet", losses, { print: false, loop: false, breakContinue: false });
    const locals: string[] = [];
    let result: string | undefined;
    for (const d of module.decls) {
      if (d.kind === "fn" && d.name !== "_main") {
        const ret = d.body.length === 1 && d.body[0]!.kind === "return" ? d.body[0]!.value : undefined;
        if (!ret) { losses.t2("jsonnet/fn-body", `function ${d.name} body is not a single expression`); continue; }
        locals.push(`local ${d.name}(${d.params.map((p) => p.name).join(", ")}) = ${configExprStr(ret)};`);
      } else if (d.kind === "const" && d.name === "_result") result = configExprStr(d.value);
      else if (d.kind === "const") locals.push(`local ${d.name} = ${configExprStr(d.value)};`);
      else if (d.kind === "fn" && d.name === "_main") {
        const ret = d.body.find((s) => s.kind === "return");
        if (ret?.kind === "return" && ret.value) result = configExprStr(ret.value);
        else losses.t2("jsonnet/main", "main must be a single return expression");
      } else if (d.kind === "comment") locals.push(`// ${d.text}`);
      else losses.t2(`jsonnet/${d.kind}`, `${d.kind} decl has no Jsonnet form in this subset`);
    }
    if (result === undefined) {
      const consts = module.decls.filter((d) => d.kind === "const");
      result = consts.length
        ? `{ ${consts.map((d) => `${(d as Extract<Decl, { kind: "const" }>).name}: ${(d as Extract<Decl, { kind: "const" }>).name}`).join(", ")} }`
        : "null";
    }
    return { code: [...locals, result].join("\n") + "\n", losses };
  },
});

// ---------------------------------------------------------------- Pkl
export const pkl = define({
  id: "lang/pkl", name: "Pkl", extensions: ["pkl"],
  semantics: sem({ intOverflow: "wrap", division: "float", truthiness: "strict-bool", null: "null", string: "utf8", async: "none", memory: "gc" }),
  t2: [[/\bamends\b|\bextends\b/, "amends", "amends/extends is native-only"]],
  lift(source) {
    const losses = new Losses();
    scanT2(source, "pkl", losses, [
      [/\bamends\b|\bextends\b/, "amends", "amends/extends module inheritance is native-only"],
      [/\bfunction\b[^=]*\bexternal\b/, "external", "external functions are native-only"],
    ]);
    const p = configParser(source, "pkl", { lineComments: ["//"], blockComments: [["/*", "*/"]] });
    p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false }, null: { kind: "null" } };
    const decls: Decl[] = [];
    while (!p.eof()) {
      p.skipSemis();
      if (p.eof()) break;
      const v = p.peek().value;
      if (v === "import") { p.next(); decls.push({ kind: "import", source: p.next().value }); continue; }
      if (v === "class") {
        p.next();
        const name = p.ident();
        p.expect("{");
        const fields: { name: string; type?: Type }[] = [];
        while (!p.is("}") && !p.eof()) {
          p.skipSemis();
          if (p.is("}")) break;
          const fname = p.ident();
          let type: Type | undefined;
          if (p.match(":")) type = parseType(p);
          if (p.match("=")) configExpr(p, "pkl");
          fields.push({ name: fname, type });
          p.skipSemis();
        }
        p.expect("}");
        decls.push({ kind: "struct", name, fields });
        continue;
      }
      if (v === "function") {
        p.next();
        const name = p.ident();
        p.expect("(");
        const params: Param[] = [];
        while (!p.is(")") && !p.eof()) {
          const pname = p.ident();
          let type: Type | undefined;
          if (p.match(":")) type = parseType(p);
          params.push({ name: pname, type });
          if (!p.match(",")) break;
        }
        p.expect(")");
        let ret: Type | undefined;
        if (p.match(":")) ret = parseType(p);
        p.expect("=");
        const e = configExpr(p, "pkl");
        decls.push({ kind: "fn", name, params, ret, body: [{ kind: "return", value: e }] });
        continue;
      }
      const name = p.ident();
      let type: Type | undefined;
      if (p.match(":")) type = parseType(p);
      p.expect("=");
      if (p.is("new")) {
        p.next();
        const className = p.ident();
        const obj = configExpr(p, "pkl");
        losses.t1("pkl/new", `new ${className} lowered to a map with _type`);
        const entries = obj.kind === "map" ? obj.entries : [];
        decls.push({ kind: "const", name, type,
          value: { kind: "map", entries: [{ key: { kind: "string", value: "_type" }, value: { kind: "string", value: className } }, ...entries] } });
      } else {
        decls.push({ kind: "const", name, type, value: configExpr(p, "pkl") });
      }
      p.skipSemis();
    }
    return { module: { decls }, losses };
  },
  emit(module) {
    const losses = new Losses();
    emitGate(module, "pkl", losses, { print: false, loop: false, breakContinue: false });
    const type = (t?: Type) => t?.kind === "string" ? "String" : t?.kind === "float" ? "Float" : t?.kind === "bool" ? "Boolean" : "Int";
    const out: string[] = [];
    for (const d of module.decls) {
      if (d.kind === "fn") {
        const ret = d.body.length === 1 && d.body[0]!.kind === "return" ? d.body[0]!.value : undefined;
        if (!ret) { losses.t2("pkl/fn-body", `function ${d.name} body is not a single expression`); continue; }
        out.push(`function ${d.name}(${d.params.map((prm) => `${prm.name}: ${type(prm.type)}`).join(", ")}): ${type(d.ret)} = ${configExprStr(ret)}`);
      } else if (d.kind === "struct")
        out.push(`class ${d.name} {\n${indent(d.fields.map((f) => `${f.name}: ${type(f.type)}`).join("\n"))}\n}`);
      else if (d.kind === "const") out.push(`${d.name} = ${configExprStr(d.value, { recordEq: true })}`);
      else if (d.kind === "import") out.push(`import ${JSON.stringify(d.source)}`);
      else if (d.kind === "comment") out.push(`// ${d.text}`);
      else losses.t2(`pkl/${d.kind}`, `${d.kind} decl has no Pkl form in this subset`);
    }
    return { code: out.join("\n\n") + "\n", losses };
  },
});

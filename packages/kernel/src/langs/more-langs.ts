// More languages (23): Odin, Carbon, Jakt, Chapel, Haxe, ActionScript,
// Apex, Noir, Leo, Tact, Cadence, FunC, Mojo, Vyper, CoffeeScript,
// LiveScript, Clarity, Pact, Delphi, ABAP, Standard ML, Tcl, AWK.
//
// Four shared cores, per-language tables (semantics, print, fn/let syntax,
// entry point, native-only T2 scans):
//   brace   — tolerant C-like parser (fn/proc/function/transition keywords,
//             name:Type and Type name params, -> / : returns, class /
//             contract / program wrappers flattened with T1, state fields
//             kept as the wrapper struct decl) + templated emit.
//   indent  — Python-lexed indentation parser (Mojo/Vyper def, Coffee/
//             LiveScript -> fns).
//   sexpr   — s-expression reader/emitter (Clarity/Pact).
//   bespoke — Delphi (begin/end), ABAP (period statements), SML (fun/val),
//             Tcl (command words), AWK (BEGIN/function) small parsers.
//
// Same IR subset as the rest: fn/params/return, let/assign (+= -= *= /=),
// if/else, while, forRange, forEach, forC, break/continue, calls, print/len
// (IR-neutral), literals, array/map/index/member, binary/unary, interp,
// lambda (where native), const, import, struct/enum/alias (where native),
// comments, top-level stmts (_main). Never silent: outside-subset constructs
// are named T2 (refusal), bridged deltas T1. Contract/state-machine native
// surface (storage, msg.sender, resources, capabilities, proofs, decorators
// with effects, macros, pattern-action records, Tcl upvar/eval, ...) refuses.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { lex, Parser, type Tok } from "../parse";
import { definePreset, type LanguagePreset, type Semantics } from "../preset";
import { exprStr, flattenName, indent, renameCalls, stmtStr, type StmtOpts } from "../emit";

// ---------------------------------------------------------------- helpers
function t1(l: Losses, construct: string, message: string) {
  if (!l.entries.some((e) => e.tier === "T1" && e.construct === construct && e.message === message))
    l.t1(construct, message);
}
function t2(l: Losses, construct: string, message: string) {
  if (!l.entries.some((e) => e.tier === "T2" && e.construct === construct && e.message === message))
    l.t2(construct, message);
}
export function stripStrings(src: string): string {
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
function scanT2(src: string, lang: string, losses: Losses,
  rules: [RegExp, string, string][]) {
  const code = stripStrings(src);
  for (const [re, construct, message] of rules)
    if (re.test(code)) t2(losses, `${lang}/${construct}`, message);
}
const name = (n: string): Expr => ({ kind: "name", name: n });
const callN = (n: string, args: Expr[]): Expr => ({ kind: "call", callee: name(n), args });
const bin = (op: string, l: Expr, r: Expr): Expr =>
  ({ kind: "binary", op, left: l, right: r });

/** Walk every expr in a module (for emit gates / renames). */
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
    case "lambda":
      if (Array.isArray(e.body)) walkStmts(e.body, fn); else walkExpr(e.body, fn);
      break;
    default: break;
  }
}
function walkStmts(ss: Stmt[], fn: (e: Expr) => void) {
  for (const s of ss) {
    switch (s.kind) {
      case "let": if (s.init) walkExpr(s.init, fn); break;
      case "assign": walkExpr(s.target, fn); walkExpr(s.value, fn); break;
      case "return": if (s.value) walkExpr(s.value, fn); break;
      case "expr": walkExpr(s.expr, fn); break;
      case "if": walkExpr(s.cond, fn); walkStmts(s.then, fn); if (s.else) walkStmts(s.else, fn); break;
      case "while": walkExpr(s.cond, fn); walkStmts(s.body, fn); break;
      case "forRange": walkExpr(s.from, fn); walkExpr(s.to, fn); walkStmts(s.body, fn); break;
      case "forEach": walkExpr(s.iter, fn); walkStmts(s.body, fn); break;
      case "forC":
        if (s.init) walkStmts([s.init], fn);
        if (s.cond) walkExpr(s.cond, fn);
        if (s.step) walkStmts([s.step], fn);
        walkStmts(s.body, fn); break;
      default: break;
    }
  }
}
function walkModule(m: Module, fn: (e: Expr) => void) {
  for (const d of m.decls) {
    if (d.kind === "fn") walkStmts(d.body, fn);
    else if (d.kind === "const") walkExpr(d.value, fn);
  }
}
/** Emit-side gates shared by every preset here. */
function emitGate(m: Module, lang: string, losses: Losses, opts: {
  lambda?: boolean; print?: boolean; struct?: boolean; enum?: boolean;
  alias?: boolean; loops?: boolean; assign?: boolean; map?: boolean;
} = {}) {
  for (const d of m.decls) {
    if (d.kind === "native") t2(losses, `${lang}/native`, `native ${d.lang} block has no ${lang} form`);
    if (d.kind === "doc") t1(losses, `${lang}/doc`, "doc decl emitted as comment");
    if (d.kind === "struct" && opts.struct === false)
      t2(losses, `${lang}/struct`, `${lang} subset has no struct/record declaration`);
    if (d.kind === "enum" && opts.enum === false)
      t2(losses, `${lang}/enum`, `${lang} subset has no enum declaration`);
    if (d.kind === "alias" && opts.alias === false)
      t2(losses, `${lang}/alias`, `${lang} subset has no type alias declaration`);
  }
  const scanStmts = (ss: Stmt[]) => {
    for (const s of ss) {
      if (s.kind === "native") t2(losses, `${lang}/native`, `native ${s.lang} stmt has no ${lang} form`);
      if ((s.kind === "while" || s.kind === "forRange" || s.kind === "forEach" || s.kind === "forC") && opts.loops === false)
        t2(losses, `${lang}/loop`, `${lang} has no loop statement in subset (recursion/map required)`);
      if (s.kind === "assign" && opts.assign === false)
        t2(losses, `${lang}/assign`, `${lang} subset is immutable; assignment refused`);
      if (s.kind === "if") { scanStmts(s.then); if (s.else) scanStmts(s.else); }
      if (s.kind === "while" || s.kind === "forRange" || s.kind === "forEach" || s.kind === "forC") scanStmts(s.body);
    }
  };
  for (const d of m.decls) if (d.kind === "fn") scanStmts(d.body);
  walkModule(m, (e) => {
    if (e.kind === "native") t2(losses, `${lang}/native`, `native ${e.lang} expr has no ${lang} form`);
    if (e.kind === "lambda" && opts.lambda === false)
      t2(losses, `${lang}/lambda`, `${lang} subset has no lambda/closure literal`);
    if (e.kind === "map" && opts.map === false)
      t2(losses, `${lang}/map`, `${lang} subset has no map/dictionary literal`);
    if (e.kind === "call" && opts.print === false && flattenName(e.callee) === "print")
      t2(losses, `${lang}/print`, `${lang} has no print in subset (on-chain/debug output is native-only)`);
  });
}

// ---------------------------------------------------------------- types
const TYPE_KINDS: Record<string, Type> = {
  int: T.int, Int: T.int, Integer: T.int, i8: T.int, i16: T.int, i32: T.int, i64: T.int,
  i128: T.int, u8: T.int, u16: T.int, u32: T.int, u64: T.int, u128: T.int, uint: T.int,
  uint256: T.int, int256: T.int, uint128: T.int, uint64: T.int, uint32: T.int,
  byte: T.int, Byte: T.int, Long: T.int, long: T.int, short: T.int, Nat: T.int,
  field: T.int, Field: T.int, cell: T.int, slice: T.string,
  float: T.float, Float: T.float, Double: T.float, double: T.float, f32: T.float,
  f64: T.float, real: T.float, Decimal: T.float, decimal: T.float, number: T.float,
  bool: T.bool, Bool: T.bool, Boolean: T.bool, boolean: T.bool,
  string: T.string, String: T.string, str: T.string, address: T.string, Address: T.string,
  void: T.void, Void: T.void, unit: T.void, Unit: T.void, "()": T.void,
  any: T.any, Any: T.any, Dynamic: T.any, dynamic: T.any, Object: T.any, object: T.any,
};
function typeFromName(n: string): Type {
  return TYPE_KINDS[n] ?? T.named(n);
}
/** Parse a type in the tolerant grammar; stops before , ) { = ; -> */
function parseType(p: Parser): Type {
  // prefix array: []T, [N]T, ^T pointer, &T ref, ?T option (Odin/Carbon-ish)
  if (p.is("[")) {
    p.next();
    if (p.match("]")) return T.array(parseType(p)); // []T
    if (p.peek().kind === "num") { // [N]T
      p.next(); p.expect("]");
      return T.array(parseType(p));
    }
    const inner = parseType(p); // [T]
    p.expect("]");
    return T.array(inner);
  }
  if (p.match("?")) return T.option(parseType(p));
  if (p.match("&") || p.match("^") || p.match("*")) return parseType(p);
  if (p.is("(")) { // () void or tuple -> named
    p.next();
    if (p.match(")")) return T.void;
    const inner = parseType(p);
    while (p.match(",")) parseType(p);
    p.expect(")");
    return inner;
  }
  const t = p.next();
  if (t.kind !== "ident") throw new Error(`expected type got "${t.value}" line ${t.span.line}`);
  let base: Type;
  // qualified A.B.C
  let nm = t.value;
  while (p.is(".") && p.peek(1).kind === "ident") { p.next(); nm += "." + p.next().value; }
  if (p.is(".") && p.peek(1).value === "<") p.next(); // Vector.<T>
  if (p.match("<")) {
    const args: Type[] = [parseType(p)];
    while (p.match(",")) args.push(parseType(p));
    p.expect(">");
    const short = nm.split(".").pop()!;
    if (/^(Array|List|Vec|Vector|Slice|array|list)$/.test(short)) base = T.array(args[0]!);
    else if (/^(Map|Dict|Dictionary|HashMap|map)$/.test(short))
      base = T.map(args[0] ?? T.string, args[1] ?? T.any);
    else if (/^(Option|Optional|Maybe)$/.test(short)) base = T.option(args[0]!);
    else base = T.named(nm, args);
  } else if (p.is("[") && p.peek(1).kind === "ident") {
    p.next();
    const args: Type[] = [parseType(p)];
    while (p.match(",")) {
      if (p.peek().kind === "num") p.next(); else args.push(parseType(p));
    }
    p.expect("]");
    const short = nm.split(".").pop()!;
    if (/^(DynArray|Array|List)$/.test(short)) base = T.array(args[0]!);
    else if (/^(HashMap|Map|Dict)$/.test(short)) base = T.map(args[0] ?? T.string, args[1] ?? T.any);
    else if (short === "String") base = T.string;
    else base = T.named(nm, args);
  } else base = typeFromName(nm);
  // postfix [] / ? / *
  for (;;) {
    if (p.is("[") && p.peek(1).value === "]") { p.next(); p.next(); base = T.array(base); continue; }
    if (p.is("[") && p.peek(1).kind === "num" && p.peek(2).value === "]") {
      p.next(); p.next(); p.next();
      if (base.kind !== "string") base = T.array(base);
      continue;
    }
    if (p.is("?")) { p.next(); base = T.option(base); continue; }
    if (p.is("*")) { p.next(); continue; }
    return base;
  }
}
function typeStr(t: Type | undefined, table: Record<string, string>,
  arrayOf?: string, optionOf?: string): string {
  if (!t) return table.any ?? "Any";
  switch (t.kind) {
    case "array": return arrayOf ? arrayOf.replace("{of}", typeStr(t.of, table, arrayOf, optionOf))
      : `${typeStr(t.of, table, arrayOf, optionOf)}[]`;
    case "map": return `Map<${typeStr(t.key, table, arrayOf, optionOf)}, ${typeStr(t.value, table, arrayOf, optionOf)}>`;
    case "option": return optionOf ? optionOf.replace("{of}", typeStr(t.of, table, arrayOf, optionOf))
      : `${typeStr(t.of, table, arrayOf, optionOf)}?`;
    case "named": return t.args?.length
      ? `${t.name}<${t.args.map((a) => typeStr(a, table, arrayOf, optionOf)).join(", ")}>` : t.name;
    case "fn": return table.any ?? "Any";
    default: return table[t.kind] ?? t.kind;
  }
}

/** Emit prep: IR from Python-like lifts re-lets on assignment (shadowing).
 *  In brace/indent targets that is a redeclaration error, so later lets of
 *  an already-declared name become assigns. Also infer missing let types
 *  from init/params so typed targets don't emit `var x = ...` typeless. */
function prepModule(m: Module): Module {
  const sigs = new Map<string, Type | undefined>();
  for (const d of m.decls) if (d.kind === "fn") sigs.set(d.name, d.ret);
  const infer = (e: Expr | undefined, env: Map<string, Type>): Type | undefined => {
    if (!e) return undefined;
    switch (e.kind) {
      case "int": return T.int;
      case "float": return T.float;
      case "bool": return T.bool;
      case "string": case "interp": return T.string;
      case "array": return T.array(infer(e.items[0], env) ?? T.int);
      case "name": return env.get(e.name);
      case "binary":
        if (["==", "!=", "<", "<=", ">", ">=", "&&", "||"].includes(e.op)) return T.bool;
        return infer(e.left, env) ?? infer(e.right, env) ?? T.int;
      case "unary": return e.op === "!" ? T.bool : infer(e.expr, env);
      case "call": {
        const f = flattenName(e.callee);
        if (f === "len") return T.int;
        if (f === "str") return T.string;
        return f ? sigs.get(f) : undefined;
      }
      case "index": { const t = infer(e.object, env); return t?.kind === "array" ? t.of : undefined; }
      default: return undefined;
    }
  };
  const prepStmts = (ss: Stmt[], env: Map<string, Type>): Stmt[] => {
    const out: Stmt[] = [];
    for (const s of ss) {
      switch (s.kind) {
        case "let": {
          const ty = s.type ?? infer(s.init, env);
          if (env.has(s.name)) {
            if (s.init) out.push({ kind: "assign", target: name(s.name), op: "=", value: s.init });
          } else {
            if (ty) env.set(s.name, ty);
            out.push({ ...s, type: ty });
          }
          break;
        }
        case "if": out.push({ ...s, then: prepStmts(s.then, new Map(env)),
          else: s.else ? prepStmts(s.else, new Map(env)) : undefined }); break;
        case "while": case "forEach": case "forRange": case "forC": {
          const inner = new Map(env);
          if (s.kind === "forEach" || s.kind === "forRange") inner.set(s.name, T.int);
          out.push({ ...s, body: prepStmts(s.body, inner) } as Stmt);
          break;
        }
        default: out.push(s);
      }
    }
    return out;
  };
  return { ...m, decls: m.decls.map((d) => {
    if (d.kind !== "fn") return d;
    const env = new Map<string, Type>();
    for (const x of d.params) if (x.type) env.set(x.name, x.type);
    return { ...d, body: prepStmts(d.body, env) };
  }) };
}

// ================================================================ BRACE CORE
type BraceCfg = {
  id: string; name: string; extensions: string[]; semantics: Semantics;
  /** print call emitted for IR print; null = print refused T2 */
  print: string | null;
  /** source call names that lift to IR print */
  printLift: string[];
  lenLift?: string[];
  trueLit: string; falseLit: string; nullLit: string;
  types: Record<string, string>;
  arrayOf?: string; optionOf?: string;
  semi: boolean;
  parenCond: boolean;
  /** fn header template */
  fnHeader: (name: string, params: string, ret: string | null) => string;
  paramStyle: "name-type" | "type-name";
  letDecl: (name: string, type: string | null, init: string | null, mutable: boolean) => string;
  constDecl?: (name: string, type: string | null, init: string) => string;
  forRange: (name: string, from: string, to: string, inclusive: boolean) => string;
  forEach: (name: string, iter: string) => string;
  lambda?: (params: string, body: string) => string;
  structDecl?: (name: string, fields: string) => string;
  enumDecl?: (name: string, variants: string) => string;
  aliasDecl?: (name: string, type: string) => string;
  importDecl: (source: string) => string;
  /** wrapper (class/contract/program) re-emitted around fns; fields = state */
  wrapper?: { header: (fields: string) => string; footer: string; stateName: string };
  /** how _main is emitted: renamed fn, bare top-level, or refused */
  entry: { kind: "fn"; name: string } | { kind: "top" } | { kind: "refuse" };
  rangeInclusiveDefault?: boolean; // Chapel a..b inclusive
  /** emit forRange as while with bound loop var (Tact/FunC repeat has none) */
  rangeWhile?: boolean;
  noForEach?: boolean;
  comment: string; // "//" | ";;"
  pre?: (src: string) => string;
  t2: [RegExp, string, string][];
  emitT1?: [string, string][];
};

const MODIFIERS = new Set([
  "public", "private", "protected", "static", "final", "abstract", "virtual",
  "override", "async", "export", "pub", "access", "extern", "inline", "mut",
  "ref", "global", "config", "param", "type", "owned", "borrowed", "inout",
  "get", "set", "internal", "external", "payable", "view", "pure", "impure",
  "method_id", "sealed", "open", "data", "value", "transient", "webservice",
  "testmethod", "isTest", "with", "without", "sharing", "inherited", "unsafe",
  "comptime", "noinline", "forceinline", "iterator", "iter", "on", "forall",
]);
const FN_KWS = new Set([
  "fn", "fun", "func", "function", "proc", "def", "method", "transition",
  "init", "constructor", "receive", "fallback", "entry", "main",
]);
const LET_KWS: Record<string, boolean> = {
  let: false, var: true, val: false, const: false, final: false, mut: true,
  local: true, dim: true,
};

function braceParser(src: string, cfg: BraceCfg): Parser {
  const p = new Parser(lex(src), cfg.name);
  p.keywords = {
    [cfg.trueLit]: { kind: "bool", value: true },
    [cfg.falseLit]: { kind: "bool", value: false },
    [cfg.nullLit]: { kind: "null" },
    true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    True: { kind: "bool", value: true }, False: { kind: "bool", value: false },
    null: { kind: "null" }, nil: { kind: "null" }, none: { kind: "null" },
    None: { kind: "null" }, undefined: { kind: "null" },
  };
  p.opMap = {
    and: "&&", or: "||", "===": "==", "!==": "!=", "<>": "!=", div: "/",
    mod: "%", "=<": "<=", "=>": "=>",
  };
  return p;
}

/** Skip @annotation / @annotation(args) / #[attr]; T1 (effects may hide here). */
function skipAnnotations(p: Parser, cfg: BraceCfg, losses: Losses) {
  while (p.is("@") || (p.is("#") && p.peek(1).value === "[")) {
    p.next();
    if (p.match("[")) { let d = 1; while (d && !p.eof()) { const v = p.next().value; if (v === "[") d++; if (v === "]") d--; } }
    else {
      if (p.peek().kind === "ident") p.next();
      while (p.is(".") && p.peek(1).kind === "ident") { p.next(); p.next(); }
      if (p.is("(")) skipBalanced(p, "(", ")");
    }
    t1(losses, `${cfg.id}/annotation`, "annotation/decorator dropped; any effect it carries is not in IR");
  }
}
function skipBalanced(p: Parser, open: string, close: string) {
  p.expect(open);
  let d = 1;
  while (d > 0 && !p.eof()) { const v = p.next().value; if (v === open) d++; else if (v === close) d--; }
}
function skipModifiers(p: Parser) {
  for (;;) {
    const v = p.peek().value;
    if (MODIFIERS.has(v) && p.peek().kind === "ident") {
      // `access(all)` / `pub(package)` style
      p.next();
      if (p.is("(")) skipBalanced(p, "(", ")");
      continue;
    }
    return;
  }
}

function parseParams(p: Parser): Param[] {
  p.expect("(");
  const params: Param[] = [];
  if (p.match(")")) return params;
  for (;;) {
    skipModifiers(p);
    if (p.is("...")) { p.next(); }
    const first = p.peek();
    if (first.kind !== "ident" && first.value !== "(" && first.value !== "[")
      throw new Error(`expected param got "${first.value}" line ${first.span.line}`);
    // lookahead: name : Type | name Type | Type name | name = default | name
    const save = p.pos;
    let param: Param;
    if (first.kind === "ident" && p.peek(1).value === ":") {
      const nm = p.next().value; p.next();
      param = { name: nm, type: parseType(p) };
    } else if (first.kind === "ident" && p.peek(1).kind === "ident" &&
               !(p.peek(1).value in LET_KWS) && p.peek(2).value !== "(") {
      // Type name  OR  name Type (Odin/Chapel space style is name:Type, so
      // two idents = Type name in Apex/FunC; Leo/Noir always colon)
      const ty = parseType(p);
      const nm = p.next().value;
      param = { name: nm, type: ty };
    } else if (first.kind === "ident" && (p.peek(1).value === "," || p.peek(1).value === ")" || p.peek(1).value === "=")) {
      param = { name: p.next().value };
    } else {
      // Type alone (unnamed) or complex: parse type, invent name
      const ty = parseType(p);
      if (p.peek().kind === "ident") param = { name: p.next().value, type: ty };
      else param = { name: `arg${params.length}`, type: ty };
    }
    void save;
    if (p.match("=")) param.default = p.parseExpr();
    params.push(param);
    if (p.match(",")) { if (p.is(")")) { p.next(); break; } continue; }
    p.expect(")");
    break;
  }
  return params;
}

/** Parse `{ stmts }` or a single statement (then/else without braces). */
function braceBlock(p: Parser, cfg: BraceCfg, losses: Losses): Stmt[] {
  if (p.match("{")) {
    const out: Stmt[] = [];
    while (!p.is("}") && !p.eof()) {
      const s = braceStmt(p, cfg, losses);
      if (s) out.push(s);
    }
    p.expect("}");
    return out;
  }
  const s = braceStmt(p, cfg, losses);
  return s ? [s] : [];
}

function braceStmt(p: Parser, cfg: BraceCfg, losses: Losses): Stmt | null {
  skipAnnotations(p, cfg, losses);
  const t = p.peek();
  if (t.kind === "comment") { p.next(); return { kind: "comment", text: t.value }; }
  if (p.match(";")) return null;
  const v = t.value;

  if (v === "if") {
    p.next();
    const cond = condExpr(p);
    if (p.is("then")) p.next();
    const then = braceBlock(p, cfg, losses);
    let els: Stmt[] | undefined;
    if (p.is("else")) {
      p.next();
      els = p.is("if") ? [braceStmt(p, cfg, losses)!] : braceBlock(p, cfg, losses);
    }
    return { kind: "if", cond, then, else: els };
  }
  if (v === "while") {
    p.next();
    const cond = condExpr(p);
    if (p.is("do")) p.next();
    return { kind: "while", cond, body: braceBlock(p, cfg, losses) };
  }
  if (v === "repeat") { // FunC repeat (n) { } / Delphi-ish
    p.next();
    const n = condExpr(p);
    t1(losses, `${cfg.id}/repeat`, "repeat(n) lowered to forRange 0..<n");
    return { kind: "forRange", name: "_i", from: { kind: "int", value: 0 }, to: n,
      body: braceBlock(p, cfg, losses) };
  }
  if (v === "for" || v === "foreach") {
    p.next();
    if (p.is("each")) p.next(); // ActionScript for each
    const paren = p.match("(");
    if (p.peek().value in LET_KWS) p.next(); // for (var x in xs)
    // for x in xs | for x in a..b | for (Type x : xs) | for (init; cond; step)
    const save = p.pos;
    try {
      skipModifiers(p);
      let nm: string;
      // Type name : iter (Apex) — two idents then ':'
      // name : Type in iter (Carbon) — ident ':' ident 'in'
      if (p.peek().kind === "ident" && p.peek(1).value === ":" &&
          p.peek(2).kind === "ident" && p.peek(3).value === "in") {
        nm = p.next().value; p.next(); parseType(p);
      } else if (p.peek().kind === "ident" && p.peek(1).kind === "ident" && p.peek(2).value === ":") {
        parseType(p); nm = p.next().value;
      } else nm = p.ident();
      if (p.is("in") || p.is(":")) {
        p.next();
        const from = p.parseExpr();
        let stmt: Stmt;
        if (p.is("..") || p.is("..=") || p.is("...")) {
          const op = p.next().value;
          const excl = op === ".." && p.match("<"); // ..< lexes as .. <
          const to = p.parseExpr();
          const inclusive = op === "..=" || (op === ".." && !excl && !!cfg.rangeInclusiveDefault);
          stmt = { kind: "forRange", name: nm, from, to, inclusive, body: [] };
        } else if (p.is("..<")) { /* unreachable: lexer splits .. < */ stmt = forEachStmt(nm, from); }
        else stmt = forEachStmt(nm, from);
        if (paren) p.expect(")");
        (stmt as { body: Stmt[] }).body = braceBlock(p, cfg, losses);
        return stmt;
      }
      throw new Error("not for-in");
    } catch {
      p.pos = save;
      // C-style for (init; cond; step)
      const init = braceStmt(p, cfg, losses) ?? undefined;
      const cond = p.is(";") ? undefined : p.parseExpr();
      p.expect(";");
      const step = p.is(")") ? undefined : braceStmt(p, cfg, losses) ?? undefined;
      if (paren) p.expect(")");
      return { kind: "forC", init, cond, step, body: braceBlock(p, cfg, losses) };
    }
  }
  if (v === "return") {
    p.next();
    if (p.is(";") || p.is("}")) { p.match(";"); return { kind: "return" }; }
    const value = p.parseExpr();
    p.match(";");
    return { kind: "return", value };
  }
  if (v === "break") { p.next(); p.match(";"); return { kind: "break" }; }
  if (v === "continue") { p.next(); p.match(";"); return { kind: "continue" }; }
  if (v in LET_KWS || v === "let" ) {
    p.next();
    let mutable = LET_KWS[v]!;
    if (p.is("mut")) { p.next(); mutable = true; }
    const nm = p.ident();
    let ty: Type | undefined;
    if (p.match(":")) ty = parseType(p);
    else if (p.peek().kind === "ident" && p.peek(1).value !== "(") {
      // name Type (space-typed decl, rare) — only if followed by = or ;
      const save = p.pos;
      try { const t2v = parseType(p); if (p.is("=") || p.is(";")) ty = t2v; else p.pos = save; }
      catch { p.pos = save; }
    }
    let init: Expr | undefined;
    if (p.match("=")) init = p.parseExpr();
    p.match(";");
    return { kind: "let", name: nm, type: ty, mutable, init };
  }
  // Odin/Chapel: name := expr | name : Type = expr (decl without keyword)
  if (t.kind === "ident" && p.peek(1).value === ":=") {
    const nm = p.next().value; p.next();
    const init = p.parseExpr(); p.match(";");
    return { kind: "let", name: nm, mutable: true, init };
  }
  if (t.kind === "ident" && p.peek(1).value === ":" &&
      (p.peek(2).kind === "ident" || p.peek(2).value === "[")) {
    // could be decl name: Type [= expr]; — but also label/case; subset: decl
    const save = p.pos;
    try {
      const nm = p.next().value; p.next();
      const ty = parseType(p);
      let init: Expr | undefined;
      if (p.match("=")) init = p.parseExpr();
      if (!p.is(";") && !p.is("}") && p.peek().span.line === t.span.line)
        throw new Error("not decl");
      p.match(";");
      return { kind: "let", name: nm, type: ty, mutable: true, init };
    } catch { p.pos = save; }
  }
  // Type[] name [= expr]; (FunC/Java-style array local)
  if (t.kind === "ident" && p.peek(1).value === "[" && p.peek(2).value === "]" &&
      p.peek(3).kind === "ident") {
    const ty = parseType(p);
    const nm = p.next().value;
    let init: Expr | undefined;
    if (p.match("=")) init = p.parseExpr();
    p.match(";");
    return { kind: "let", name: nm, type: ty, mutable: true, init };
  }
  // Type name [= expr]; (Apex/FunC/ActionScript-style local)
  if (t.kind === "ident" && p.peek(1).kind === "ident" &&
      (p.peek(2).value === "=" || p.peek(2).value === ";" || p.peek(2).value === "[")) {
    const ty = parseType(p);
    const nm = p.next().value;
    let init: Expr | undefined;
    if (p.match("=")) init = p.parseExpr();
    p.match(";");
    return { kind: "let", name: nm, type: ty, mutable: true, init };
  }
  // expr / assign
  const e = p.parseExpr();
  if (["=", "+=", "-=", "*=", "/=", "%="].includes(p.peek().value)) {
    const op = p.next().value;
    const value = p.parseExpr();
    p.match(";");
    return { kind: "assign", target: e, op, value };
  }
  p.match(";");
  if (e.kind === "binary" && (e.op === "+=" || e.op === "-="))
    return { kind: "assign", target: e.left, op: e.op, value: e.right };
  return { kind: "expr", expr: e };
}
const forEachStmt = (nm: string, iter: Expr): Stmt =>
  ({ kind: "forEach", name: nm, iter, body: [] });

/** Condition: `(expr)` or bare expr up to `{`/`then`/`do`. */
function condExpr(p: Parser): Expr {
  if (p.is("(")) {
    // parenthesised cond, but `(a + b) > 1` also starts with paren: parse
    // expr normally; parsePrimary handles the group and operators follow.
    return p.parseExpr();
  }
  return p.parseExpr();
}

function braceLift(source: string, cfg: BraceCfg): { module: Module; losses: Losses } {
  const losses = new Losses();
  scanT2(source, cfg.id, losses, cfg.t2);
  const src = cfg.pre ? cfg.pre(source) : source;
  const p = braceParser(src, cfg);
  const decls: Decl[] = [];
  const pushMain = (s: Stmt) => {
    const last = decls[decls.length - 1];
    if (last?.kind === "fn" && last.name === "_main") last.body.push(s);
    else decls.push({ kind: "fn", name: "_main", params: [], body: [s] });
  };
  while (!p.eof()) {
    if (p.match(";")) continue;
    const t = p.peek();
    if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
    skipAnnotations(p, cfg, losses);
    if (p.eof()) break;
    const before = p.pos;
    const d = braceDecl(p, cfg, losses, null);
    if (Array.isArray(d)) decls.push(...d);
    else if (d && d !== "field") decls.push(d);
    else if (!d) {
      // top-level statement
      const s = braceStmt(p, cfg, losses);
      if (s) pushMain(s);
    }
    if (p.pos === before) {
      t2(losses, `${cfg.id}/parse`, `unrecognised token "${p.peek().value}" line ${p.peek().span.line}`);
      p.next();
    }
  }
  const merged: Decl[] = [];
  for (const d of decls) {
    const last = merged[merged.length - 1];
    if (d.kind === "fn" && d.name === "_main" && last?.kind === "fn" && last.name === "_main")
      last.body.push(...d.body);
    else merged.push(d);
  }
  const table: Record<string, string> = {};
  for (const n of cfg.printLift) table[n] = "print";
  for (const n of cfg.lenLift ?? []) table[n] = "len";
  const module = renameCalls({ decls: merged }, table) as Module;
  return { module, losses };
}

/** One top/member declaration; null = not a decl (caller parses stmt). */
function braceDecl(p: Parser, cfg: BraceCfg, losses: Losses,
  wrapperName: string | null): Decl | Decl[] | "field" | null {
  const save = p.pos;
  skipAnnotations(p, cfg, losses);
  // import / use / package / using
  if (["import", "use", "using", "package", "require"].includes(p.peek().value) &&
      p.peek().kind === "ident") {
    const kw = p.next().value;
    if (kw === "package" && p.is("{")) { // ActionScript package { ... }
      p.next();
      const inner: Decl[] = [];
      while (!p.is("}") && !p.eof()) {
        const d = braceDecl(p, cfg, losses, wrapperName);
        if (Array.isArray(d)) inner.push(...d);
        else if (d && d !== "field") inner.push(d);
        else { const s = braceStmt(p, cfg, losses); if (s) inner.push({ kind: "fn", name: "_main", params: [], body: [s] }); }
      }
      p.expect("}");
      t1(losses, `${cfg.id}/package`, "package wrapper flattened");
      return inner;
    }
    if (p.is("(")) { // grouped import ( "a" "b" )
      const inner: Decl[] = [];
      p.next();
      while (!p.is(")") && !p.eof()) {
        const tk = p.next();
        if (tk.kind === "str") inner.push({ kind: "import", source: tk.value });
      }
      p.expect(")");
      return inner;
    }
    let source = "";
    const importLine = p.peek().span.line;
    while (!p.is(";") && !p.is("{") && !p.eof() && p.peek().span.line === importLine) {
      const tk = p.next();
      source += (source && tk.kind === "ident" ? " " : "") + tk.value;
    }
    p.match(";");
    if (p.is("{")) { // use x { a, b } — names dropped T1
      skipBalanced(p, "{", "}");
      t1(losses, `${cfg.id}/import-names`, "import name list dropped; module path kept");
    }
    return { kind: "import", source: source.trim() };
  }
  skipModifiers(p);
  const v = p.peek().value;

  // wrapper: class/contract/struct/interface/trait/impl/module/resource/actor
  if (["class", "contract", "interface", "trait", "impl", "module", "actor", "resource", "program"].includes(v) ||
      (v === "struct" && p.peek(2).value === "{")) {
    const kw = p.next().value;
    let wname = p.peek().kind === "ident" ? p.next().value : "Main";
    // qualified program name hello.aleo
    while (p.is(".") && p.peek(1).kind === "ident") { p.next(); wname += "." + p.next().value; }
    // extends/implements/<generics>/: bases up to {
    let heritage = "";
    while (!p.is("{") && !p.is(";") && !p.eof()) heritage += p.next().value + " ";
    if (heritage.trim())
      t1(losses, `${cfg.id}/heritage`, `${kw} heritage "${heritage.trim()}" dropped (no inheritance in IR subset)`);
    if (p.match(";")) return { kind: "struct", name: wname, fields: [] };
    p.expect("{");
    const fields: { name: string; type?: Type }[] = [];
    const inner: Decl[] = [];
    while (!p.is("}") && !p.eof()) {
      const before = p.pos;
      const d = braceMember(p, cfg, losses, fields);
      if (Array.isArray(d)) inner.push(...d);
      else if (d) inner.push(d);
      if (p.pos === before) {
        t2(losses, `${cfg.id}/parse`, `unrecognised ${kw} member "${p.peek().value}" line ${p.peek().span.line}`);
        p.next();
      }
    }
    p.expect("}");
    p.match(";");
    if (kw === "struct" && inner.every((d) => d.kind !== "fn"))
      return { kind: "struct", name: wname, fields };
    t1(losses, `${cfg.id}/wrapper`, `${kw} ${wname} flattened; methods become fns, fields kept as wrapper struct`);
    const out: Decl[] = [];
    if (fields.length)
      out.push({ kind: "struct", name: cfg.wrapper?.stateName ?? wname, fields });
    out.push(...inner);
    return out;
  }
  if (v === "enum") {
    p.next();
    const ename = p.ident();
    while (!p.is("{") && !p.eof()) p.next();
    p.expect("{");
    const variants: string[] = [];
    while (!p.is("}") && !p.eof()) {
      if (p.peek().kind === "ident") variants.push(p.next().value);
      else p.next();
      if (p.is("(")) skipBalanced(p, "(", ")");
      if (p.match("=")) p.parseExpr();
      p.match(",");
    }
    p.expect("}"); p.match(";");
    return { kind: "enum", name: ename, variants };
  }
  if (v === "type" || v === "alias" || v === "typedef") {
    const save2 = p.pos;
    try {
      p.next();
      const aname = p.ident();
      if (!p.match("=")) throw new Error("no =");
      const ty = parseType(p);
      p.match(";");
      return { kind: "alias", name: aname, type: ty };
    } catch { p.pos = save2; }
  }
  // Odin: name :: proc(...) / name :: struct {...} / NAME :: value
  if (p.peek().kind === "ident" && p.peek(1).value === "::") {
    const nm = p.next().value; p.next();
    if (p.is("proc")) {
      p.next();
      const params = parseParams(p);
      let ret: Type | undefined;
      if (p.match("->")) ret = parseType(p);
      const body = braceBlock(p, cfg, losses);
      return { kind: "fn", name: nm, params, ret, body };
    }
    if (p.is("struct")) { p.pos -= 2; return braceDecl(p, cfg, losses, wrapperName); }
    const value = p.parseExpr(); p.match(";");
    return { kind: "const", name: nm, value };
  }
  // fn with keyword: fn/fun/function/proc/transition/def name(params) [-> T|: T] {}
  if (FN_KWS.has(v) && v !== "main") {
    p.next();
    // constructor/init/receive may have no name
    let fname = v;
    if (p.peek().kind === "ident") fname = p.next().value;
    if (!p.is("(")) { p.pos = save; return null; }
    const params = parseParams(p);
    let ret: Type | undefined;
    if (p.match("->")) ret = parseType(p);
    else if (p.match(":")) ret = parseType(p);
    skipModifiers(p); // FunC impure / method_id(n)
    if (p.match(";")) return { kind: "fn", name: fname, params, ret, body: [] };
    if (!p.is("{")) { p.pos = save; return null; }
    const body = braceBlock(p, cfg, losses);
    return { kind: "fn", name: fname, params, ret, body };
  }
  // const/var at top level
  if (v in LET_KWS) {
    const s = braceStmt(p, cfg, losses);
    if (s?.kind === "let") {
      if (!s.mutable && s.init)
        return { kind: "const", name: s.name, type: s.type, value: s.init };
      if (wrapperName) return "field";
      // mutable top-level var: keep as _main let (order preserved)
      return { kind: "fn", name: "_main", params: [], body: [s] };
    }
    return null;
  }
  // Type name(params) {} — Apex/FunC/ActionScript return-type-first
  if (p.peek().kind === "ident" && p.peek(1).kind === "ident" && p.peek(2).value === "(") {
    const ret = parseType(p);
    const fname = p.next().value;
    const params = parseParams(p);
    skipModifiers(p);
    if (p.match(";")) return { kind: "fn", name: fname, params, ret, body: [] };
    if (!p.is("{")) { p.pos = save; return null; }
    const body = braceBlock(p, cfg, losses);
    return { kind: "fn", name: fname, params, ret, body };
  }
  // () name(params) {} — FunC void-return form
  if (p.is("(") && p.peek(1).value === ")" && p.peek(2).kind === "ident" && p.peek(3).value === "(") {
    p.next(); p.next();
    const fname = p.next().value;
    const params = parseParams(p);
    skipModifiers(p);
    if (!p.is("{")) { p.pos = save; return null; }
    return { kind: "fn", name: fname, params, ret: T.void, body: braceBlock(p, cfg, losses) };
  }
  // name(params) {} — constructor
  if (p.peek().kind === "ident" && p.peek(1).value === "(" && wrapperName) {
    const fname = p.next().value;
    const params = parseParams(p);
    if (!p.is("{")) { p.pos = save; return null; }
    return { kind: "fn", name: fname, params, body: braceBlock(p, cfg, losses) };
  }
  p.pos = save;
  return null;
}

/** Member inside wrapper: method, or field (collected), or nested decl. */
function braceMember(p: Parser, cfg: BraceCfg, losses: Losses,
  fields: { name: string; type?: Type }[]): Decl | Decl[] | null {
  const save = p.pos;
  skipAnnotations(p, cfg, losses);
  skipModifiers(p);
  const v = p.peek().value;
  // field: [let/var] name [: Type] [= init];  |  Type name [= init];
  const isFieldShape =
    (v in LET_KWS && p.peek(1).kind === "ident" && p.peek(2).value !== "(") ||
    (p.peek().kind === "ident" && p.peek(1).value === ":" && p.peek(2).kind === "ident") ||
    (p.peek().kind === "ident" && p.peek(1).kind === "ident" &&
      ["=", ";", "["].includes(p.peek(2).value));
  if (isFieldShape) {
    const s = braceStmt(p, cfg, losses);
    if (s?.kind === "let") {
      fields.push({ name: s.name, type: s.type });
      if (s.init) t1(losses, `${cfg.id}/field-init`,
        `field ${s.name} initializer dropped (state init is native; set it in init/main)`);
      return null;
    }
    p.pos = save;
  }
  p.pos = save;
  const d = braceDecl(p, cfg, losses, "wrapper");
  if (d === "field") return null;
  return d;
}

// ------------------------------------------------------------ brace emit
function braceEmit(moduleIn: Module, cfg: BraceCfg): { code: string; losses: Losses } {
  const module = prepModule(moduleIn);
  const losses = new Losses();
  emitGate(module, cfg.id, losses, { lambda: !!cfg.lambda, print: cfg.print !== null,
    struct: !!cfg.structDecl || !!cfg.wrapper, enum: !!cfg.enumDecl, alias: !!cfg.aliasDecl });
  for (const [c, m] of cfg.emitT1 ?? []) t1(losses, `${cfg.id}/${c}`, m);
  if (cfg.noForEach) {
    const scan = (ss: Stmt[]) => ss.forEach((s) => {
      if (s.kind === "forEach") t2(losses, `${cfg.id}/forEach`, `${cfg.name} subset has no for-each iteration`);
      if (s.kind === "if") { scan(s.then); if (s.else) scan(s.else); }
      if (s.kind === "while" || s.kind === "forRange" || s.kind === "forEach" || s.kind === "forC") scan(s.body);
    });
    for (const d of module.decls) if (d.kind === "fn") scan(d.body);
  }
  const ty = (t?: Type) => typeStr(t, cfg.types, cfg.arrayOf, cfg.optionOf);
  const expr = (e: Expr): string => exprStr(e, {
    calls: cfg.print ? { print: cfg.print } : {},
    nullLit: cfg.nullLit, trueLit: cfg.trueLit, falseLit: cfg.falseLit,
    interp: (parts, self) => {
      t1(losses, `${cfg.id}/interp`, "string interpolation bridged to concatenation");
      const segs = parts.map((pt) => typeof pt === "string"
        ? (pt ? JSON.stringify(pt) : null) : self(pt)).filter(Boolean);
      return segs.length ? `(${segs.join(" + ")})` : '""';
    },
    mapLit: (es, self) => `{${es.map(({ key, value }) => `${self(key)}: ${self(value)}`).join(", ")}}`,
    lambda: (e, self) => {
      const body = Array.isArray(e.body)
        ? e.body.map((s) => stmtStr(s, stmtOpts)).join("\n") : self(e.body);
      return cfg.lambda ? cfg.lambda(e.params.map((x) => x.name).join(", "), body)
        : `/* slop T2 lambda */`;
    },
  });
  const semi = cfg.semi ? ";" : "";
  const cond = (c: string) => cfg.parenCond ? `(${c})` : c;
  const stmtOpts: StmtOpts = {
    expr, type: ty, semi,
    letDecl: (s) => cfg.letDecl(s.name, s.type ? ty(s.type) : null,
      s.init ? expr(s.init) : null, s.mutable) + semi,
    ifStmt: (c, t, e) => `if ${cond(c)} {\n${indent(t)}\n}${e ? ` else {\n${indent(e)}\n}` : ""}`,
    whileStmt: (c, b) => `while ${cond(c)} {\n${indent(b)}\n}`,
    forRange: (s, b) => cfg.rangeWhile
      ? `${cfg.letDecl(s.name, cfg.types.int ?? null, expr(s.from), true)}${semi}\nwhile ${cond(`(${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to)})`)} {\n${indent(b)}\n${indent(`${s.name} = ${s.name} + 1${semi}`)}\n}`
      : `${cfg.forRange(s.name, expr(s.from), expr(s.to), !!s.inclusive)} {\n${indent(b)}\n}`,
    forEach: (s, b) => `${cfg.forEach(s.name, expr(s.iter))} {\n${indent(b)}\n}`,
    comment: (t) => `${cfg.comment} ${t}`,
  };
  const params = (ps: Param[]) => ps.map((x) => cfg.paramStyle === "type-name"
    ? `${ty(x.type)} ${x.name}` : `${x.name}: ${ty(x.type)}`).join(", ");
  const fnStr = (d: Extract<Decl, { kind: "fn" }>) =>
    `${cfg.fnHeader(d.name, params(d.params), d.ret && d.ret.kind !== "void" ? ty(d.ret) : null)} {\n${indent(d.body.map((s) => stmtStr(s, stmtOpts)).join("\n"))}\n}`;

  // entry handling: _main -> entry fn / bare / refused; fold into user main
  let decls: Decl[] = module.decls;
  const loose = decls.filter((d): d is Extract<Decl, { kind: "fn" }> =>
    d.kind === "fn" && d.name === "_main");
  if (loose.length && cfg.entry.kind === "fn") {
    const entryName = cfg.entry.name;
    const body = loose.flatMap((d) => d.body);
    const userMain = decls.find((d) => d.kind === "fn" && d.name === entryName);
    let placed = false;
    decls = decls.flatMap((d): Decl[] => {
      if (d.kind === "fn" && d.name === "_main") {
        if (userMain || placed) return [];
        placed = true;
        return [{ ...d, name: entryName, params: [], ret: undefined, body }];
      }
      if (d === userMain && d.kind === "fn") return [{ ...d, body: [...body, ...d.body] }];
      return [d];
    });
  } else if (loose.length && cfg.entry.kind === "refuse") {
    t2(losses, `${cfg.id}/entry`, `${cfg.name} has no top-level entry in subset; _main refused`);
    decls = decls.filter((d) => !(d.kind === "fn" && d.name === "_main"));
  }

  const out: string[] = [];
  const fnDecls: string[] = [];
  let wrapperFields = "";
  for (const d of decls) {
    switch (d.kind) {
      case "fn":
        if (d.name === "_main") { // entry top
          const body = d.body.map((s) => stmtStr(s, stmtOpts)).join("\n");
          if (body) out.push(body);
        } else if (cfg.wrapper) fnDecls.push(fnStr(d));
        else out.push(fnStr(d));
        break;
      case "struct":
        if (cfg.wrapper && d.name === cfg.wrapper.stateName) {
          // wrapper state struct: fields go inside wrapper, not standalone
          wrapperFields = d.fields.map((f) =>
            cfg.letDecl(f.name, f.type ? ty(f.type) : null, null, true) + semi).join("\n");
          break;
        }
        if (cfg.structDecl) out.push(cfg.structDecl(d.name,
          d.fields.map((f) => cfg.paramStyle === "type-name"
            ? `${ty(f.type)} ${f.name}${semi}` : `${f.name}: ${ty(f.type)}${semi}`).join("\n")));
        break;
      case "enum":
        if (cfg.enumDecl) out.push(cfg.enumDecl(d.name, d.variants.join(", ")));
        break;
      case "const":
        out.push((cfg.constDecl
          ? cfg.constDecl(d.name, d.type ? ty(d.type) : null, expr(d.value))
          : cfg.letDecl(d.name, d.type ? ty(d.type) : null, expr(d.value), false)) + semi);
        break;
      case "import": out.push(cfg.importDecl(d.source)); break;
      case "alias":
        if (cfg.aliasDecl) out.push(cfg.aliasDecl(d.name, ty(d.type)) + semi);
        break;
      case "comment": out.push(`${cfg.comment} ${d.text}`); break;
      case "doc": out.push(d.blocks.map((b) => `${cfg.comment} ${JSON.stringify(b)}`).join("\n")); break;
      case "native": out.push(`${cfg.comment} slop T2 native ${d.lang}`); break;
    }
  }
  if (cfg.wrapper && (fnDecls.length || wrapperFields)) {
    const inner = [wrapperFields, ...fnDecls].filter(Boolean).join("\n\n");
    out.push(`${cfg.wrapper.header(wrapperFields)}\n${indent(inner)}\n${cfg.wrapper.footer}`);
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}

/** If the T2 pre-scan already named a native construct, a downstream parse
 *  error must not replace that precise refusal with generic parse mush. */
function guarded(id: string, rules: [RegExp, string, string][],
  fn: (s: string) => { module: Module; losses: Losses }) {
  return (source: string) => {
    try { return fn(source); }
    catch (e) {
      const losses = new Losses();
      scanT2(source, id, losses, rules);
      if (losses.tier === "T2") return { module: { decls: [] }, losses };
      throw e;
    }
  };
}
function bracePreset(cfg: BraceCfg): LanguagePreset {
  return definePreset({
    schema: "slop.preset/1", id: `lang/${cfg.id}`, name: cfg.name,
    extensions: cfg.extensions, semantics: cfg.semantics,
    lift: guarded(cfg.id, cfg.t2, (s) => braceLift(s, cfg)),
    emit: (m) => braceEmit(m, cfg),
  });
}

const sem = (s: Partial<Semantics>): Semantics => ({
  intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
  null: "null", string: "utf8", async: "none", memory: "gc", ...s,
});
const letNT = (kwVar: string, kwConst: string) =>
  (n: string, t: string | null, i: string | null, mut: boolean) =>
    `${mut ? kwVar : kwConst} ${n}${t ? `: ${t}` : ""}${i ? ` = ${i}` : ""}`;
const letTN = (n: string, t: string | null, i: string | null, _mut: boolean) =>
  `${t ?? "var"} ${n}${i ? ` = ${i}` : ""}`;
const forIn = (n: string, it: string) => `for ${n} in ${it}`;
const rangeDots = (excl: string, incl: string) =>
  (n: string, f: string, t: string, inclusive: boolean) =>
    `for ${n} in ${f}${inclusive ? incl : excl}${t}`;

export const odin = bracePreset({
  id: "odin", name: "Odin", extensions: ["odin"],
  semantics: sem({ null: "nil", memory: "manual" }),
  print: "fmt.println", printLift: ["fmt.println", "fmt.print", "println"],
  lenLift: ["len"], trueLit: "true", falseLit: "false", nullLit: "nil",
  types: { int: "int", float: "f64", bool: "bool", string: "string", void: "void", any: "any" },
  arrayOf: "[]{of}", semi: false, parenCond: false,
  fnHeader: (n, ps, r) => `${n} :: proc(${ps})${r ? ` -> ${r}` : ""}`,
  paramStyle: "name-type",
  letDecl: (n, t, i, mut) => mut
    ? (t ? `${n}: ${t}${i ? ` = ${i}` : ""}` : `${n} := ${i ?? "0"}`)
    : `${n} :: ${i ?? "0"}`,
  constDecl: (n, _t, i) => `${n} :: ${i}`,
  forRange: rangeDots("..<", "..="), forEach: forIn,
  lambda: (ps, b) => `proc(${ps}) { return ${b} }`,
  structDecl: (n, f) => `${n} :: struct {\n${indent(f)}\n}`,
  enumDecl: (n, vs) => `${n} :: enum { ${vs} }`,
  aliasDecl: (n, t) => `${n} :: ${t}`,
  importDecl: (s) => `import ${JSON.stringify(s.replace(/^"|"$/g, ""))}`,
  entry: { kind: "fn", name: "main" }, comment: "//",
  pre: (s) => s.replace(/^package\s+\w+\s*$/m, ""),
  t2: [
    [/\bdefer\b/, "defer", "defer (scope-exit) has no IR form"],
    [/\bcontext\b/, "context", "implicit context allocator/logger is native-only"],
    [/\bunion\b|\bbit_set\b|\bmatrix\b/, "type", "union/bit_set/matrix types are native-only"],
    [/\busing\b|\bor_return\b|\bor_else\b/, "using", "using/or_return/or_else are native-only"],
    [/#(align|packed|raw_union|soa|bounds_check)/, "directive", "compiler directives are native-only"],
  ],
});

export const carbon = bracePreset({
  id: "carbon", name: "Carbon", extensions: ["carbon"],
  semantics: sem({ memory: "manual" }),
  print: "Print", printLift: ["Print", "Core.Print"],
  trueLit: "true", falseLit: "false", nullLit: "null",
  types: { int: "i32", float: "f64", bool: "bool", string: "String", void: "void", any: "auto" },
  arrayOf: "Array({of})", semi: true, parenCond: true,
  fnHeader: (n, ps, r) => `fn ${n}(${ps})${r ? ` -> ${r}` : ""}`,
  paramStyle: "name-type", letDecl: letNT("var", "let"),
  forRange: (n, f, t, incl) => `for (${n}: i32 in Range(${f}, ${incl ? `${t} + 1` : t}))`,
  forEach: (n, it) => `for (${n}: auto in ${it})`,
  structDecl: (n, f) => `class ${n} {\n${indent(f)}\n}`,
  enumDecl: (n, vs) => `choice ${n} { ${vs} }`,
  aliasDecl: (n, t) => `alias ${n} = ${t}`,
  importDecl: (s) => `import ${s};`,
  entry: { kind: "fn", name: "Main" }, comment: "//",
  emitT1: [["experimental", "Carbon is experimental; emitted subset follows the explorer-era syntax"]],
  t2: [
    [/\binterface\b|\bimpl\b|\bconstraint\b/, "generics", "interfaces/impls/constraints are native-only"],
    [/\bchoice\b/, "choice", "choice (sum type) payloads are native-only"],
    [/\btemplate\b|\bgeneric\b/, "generics", "template/generic parameters are native-only"],
    [/\baddr\b|\bself\b/, "self", "explicit self/addr receiver is native-only"],
  ],
});

export const jakt = bracePreset({
  id: "jakt", name: "Jakt", extensions: ["jakt"],
  semantics: sem({ intOverflow: "panic", null: "option", memory: "rc" }),
  print: "println", printLift: ["println", "eprintln"],
  trueLit: "true", falseLit: "false", nullLit: "None",
  types: { int: "i64", float: "f64", bool: "bool", string: "String", void: "void", any: "auto" },
  arrayOf: "[{of}]", semi: false, parenCond: false,
  fnHeader: (n, ps, r) => `function ${n}(${ps})${r ? ` -> ${r}` : ""}`,
  paramStyle: "name-type",
  letDecl: (n, t, i, mut) => `${mut ? "mut" : "let"} ${n}${t ? `: ${t}` : ""}${i ? ` = ${i}` : ""}`,
  forRange: rangeDots("..", "..="), forEach: forIn,
  structDecl: (n, f) => `struct ${n} {\n${indent(f)}\n}`,
  enumDecl: (n, vs) => `enum ${n} { ${vs} }`,
  importDecl: (s) => `import ${s}`,
  entry: { kind: "fn", name: "main" }, comment: "//",
  t2: [
    [/\btry\b|\bthrows\b|\bcatch\b/, "throws", "throwing functions / try-catch are native-only"],
    [/\bnamespace\b/, "namespace", "namespaces are native-only"],
    [/\bcomptime\b|\bunsafe\b/, "comptime", "comptime/unsafe blocks are native-only"],
    [/\bmatch\b/, "match", "match with patterns is native-only in subset"],
  ],
});

export const chapel = bracePreset({
  id: "chapel", name: "Chapel", extensions: ["chpl"],
  semantics: sem({ null: "nil", async: "future", memory: "manual" }),
  print: "writeln", printLift: ["writeln", "write", "writef"],
  trueLit: "true", falseLit: "false", nullLit: "nil",
  types: { int: "int", float: "real", bool: "bool", string: "string", void: "void", any: "?" },
  arrayOf: "[]{of}", semi: true, parenCond: false,
  fnHeader: (n, ps, r) => `proc ${n}(${ps})${r ? `: ${r}` : ""}`,
  paramStyle: "name-type", letDecl: letNT("var", "const"),
  forRange: rangeDots("..<", ".."), forEach: forIn, rangeInclusiveDefault: true,
  structDecl: (n, f) => `record ${n} {\n${indent(f)}\n}`,
  enumDecl: (n, vs) => `enum ${n} { ${vs} }`,
  aliasDecl: (n, t) => `type ${n} = ${t}`,
  importDecl: (s) => `use ${s};`,
  entry: { kind: "top" }, comment: "//",
  t2: [
    [/\bcoforall\b|\bcobegin\b|\bbegin\b\s*\{|\bsync\b|\bon\s+Locales/, "parallel", "task/locality parallelism (coforall/begin/on) is native-only"],
    [/\bdomain\b|\bdist\b|\bBlock\b|\bCyclic\b/, "domain", "domains/distributions are native-only"],
    [/\bforall\b|\bzip\b/, "forall", "forall/zip data parallelism is native-only"],
    [/\bconfig\b/, "config", "config vars (CLI-bound) are native-only"],
    [/\bintent\b|\bref\b\s+\w+\s*:/, "intent", "argument intents are native-only"],
  ],
});

export const haxe = bracePreset({
  id: "haxe", name: "Haxe", extensions: ["hx"],
  semantics: sem({ division: "float", string: "utf16", async: "future" }),
  print: "trace", printLift: ["trace", "Sys.println"],
  trueLit: "true", falseLit: "false", nullLit: "null",
  types: { int: "Int", float: "Float", bool: "Bool", string: "String", void: "Void", any: "Dynamic" },
  arrayOf: "Array<{of}>", semi: true, parenCond: true,
  fnHeader: (n, ps, r) => `static function ${n}(${ps})${r ? `: ${r}` : ""}`,
  paramStyle: "name-type",
  letDecl: (n, t, i, mut) => `${mut ? "var" : "final"} ${n}${t ? `: ${t}` : ""}${i ? ` = ${i}` : ""}`,
  forRange: (n, f, t, incl) => `for (${n} in ${f}...${incl ? `${t} + 1` : t})`,
  forEach: (n, it) => `for (${n} in ${it})`,
  lambda: (ps, b) => `function(${ps}) return ${b}`,
  structDecl: (n, f) => `typedef ${n} = {\n${indent(f)}\n}`,
  enumDecl: (n, vs) => `enum ${n} { ${vs.split(", ").map((x) => `${x};`).join(" ")} }`,
  aliasDecl: (n, t) => `typedef ${n} = ${t}`,
  importDecl: (s) => `import ${s};`,
  wrapper: { header: () => "class Main {", footer: "}", stateName: "Main" },
  entry: { kind: "fn", name: "main" }, comment: "//",
  t2: [
    [/\bmacro\b/, "macro", "macros are native-only"],
    [/\babstract\b/, "abstract", "abstract types are native-only"],
    [/\bswitch\b/, "switch", "switch with patterns is native-only in subset"],
    [/#if\b|#else\b|#end\b/, "conditional", "conditional compilation is native-only"],
    [/\busing\b/, "using", "using (static extension) is native-only"],
  ],
});

export const actionscript = bracePreset({
  id: "actionscript", name: "ActionScript", extensions: ["as"],
  semantics: sem({ division: "float", truthiness: "c-like", string: "utf16" }),
  print: "trace", printLift: ["trace"],
  trueLit: "true", falseLit: "false", nullLit: "null",
  types: { int: "int", float: "Number", bool: "Boolean", string: "String", void: "void", any: "*" },
  arrayOf: "Vector.<{of}>", semi: true, parenCond: true,
  fnHeader: (n, ps, r) => `public function ${n}(${ps})${r ? `: ${r}` : ": void"}`,
  paramStyle: "name-type", letDecl: letNT("var", "const"),
  forRange: (n, f, t, incl) => `for (var ${n}: int = ${f}; ${n} ${incl ? "<=" : "<"} ${t}; ${n}++)`,
  forEach: (n, it) => `for each (var ${n} in ${it})`,
  lambda: (ps, b) => `function(${ps}) { return ${b}; }`,
  importDecl: (s) => `import ${s};`,
  wrapper: { header: () => "public class Main {", footer: "}", stateName: "Main" },
  entry: { kind: "fn", name: "main" }, comment: "//",
  emitT1: [["e4x", "ActionScript 3 subset; E4X/XML literals and display-list APIs are native-only"]],
  t2: [
    [/<\w+(\s[^>]*)?>.*<\/\w+>/s, "e4x", "E4X XML literals are native-only"],
    [/\bnamespace\b|\buse\s+namespace\b/, "namespace", "namespaces are native-only"],
    [/\bget\s+function\b|\bset\s+function\b/, "accessor", "get/set accessors are native-only"],
    [/addEventListener|MovieClip|Sprite|flash\./, "flash", "Flash display/event APIs are native-only"],
  ],
});

export const apex = bracePreset({
  id: "apex", name: "Apex", extensions: ["trigger"],
  semantics: sem({ string: "utf16" }),
  print: "System.debug", printLift: ["System.debug"],
  trueLit: "true", falseLit: "false", nullLit: "null",
  types: { int: "Integer", float: "Decimal", bool: "Boolean", string: "String", void: "void", any: "Object" },
  arrayOf: "List<{of}>", semi: true, parenCond: true,
  fnHeader: (n, ps, r) => `public static ${r ?? "void"} ${n}(${ps})`,
  paramStyle: "type-name",
  letDecl: (n, t, i) => `${t ?? "Object"} ${n}${i ? ` = ${i}` : ""}`,
  constDecl: (n, t, i) => `public static final ${t ?? "Object"} ${n} = ${i}`,
  forRange: (n, f, t, incl) => `for (Integer ${n} = ${f}; ${n} ${incl ? "<=" : "<"} ${t}; ${n}++)`,
  forEach: (n, it) => `for (Object ${n} : ${it})`,
  importDecl: (s) => `// slop: Apex has no imports (${s})`,
  wrapper: { header: () => "public class Main {", footer: "}", stateName: "Main" },
  entry: { kind: "top" }, comment: "//",
  emitT1: [["governor", "Apex subset; governor limits / SOQL / DML are native-only"]],
  t2: [
    [/\[\s*SELECT\b/i, "soql", "SOQL queries are native-only"],
    [/\b(insert|update|delete|upsert|merge)\s+\w+\s*;/, "dml", "DML statements are native-only"],
    [/\btrigger\b/i, "trigger", "triggers are native-only"],
    [/\bDatabase\.|System\.runAs|Test\.startTest/, "platform", "Salesforce platform APIs are native-only"],
    [/\bswitch\s+on\b/, "switch", "switch-on is native-only in subset"],
  ],
});

export const noir = bracePreset({
  id: "noir", name: "Noir", extensions: ["nr"],
  semantics: sem({ intOverflow: "bigint", division: "float", null: "none", memory: "manual" }),
  print: "println", printLift: ["println", "std::println"],
  trueLit: "true", falseLit: "false", nullLit: "0",
  types: { int: "Field", float: "Field", bool: "bool", string: "str", void: "void", any: "Field" },
  arrayOf: "[{of}]", semi: true, parenCond: false,
  fnHeader: (n, ps, r) => `fn ${n}(${ps})${r ? ` -> ${r}` : ""}`,
  paramStyle: "name-type",
  letDecl: (n, t, i, mut) => `let ${mut ? "mut " : ""}${n}${t ? `: ${t}` : ""}${i ? ` = ${i}` : ""}`,
  forRange: rangeDots("..", "..="), forEach: forIn,
  structDecl: (n, f) => `struct ${n} {\n${indent(f)}\n}`,
  importDecl: (s) => `use ${s};`,
  entry: { kind: "fn", name: "main" }, comment: "//",
  emitT1: [["circuit", "Noir subset: values are circuit Field/witnesses; float bridged to Field, null to 0"]],
  t2: [
    [/\bpub\s+fn\s+main\b.*\bpub\b/s, "public-inputs", "public/private input visibility is native-only"],
    [/\bcomptime\b|\bunconstrained\b/, "comptime", "comptime/unconstrained blocks are native-only"],
    [/\bassert\b/, "assert", "circuit assert (constraint) is native-only; it is not a runtime check"],
    [/\bglobal\b/, "global", "compile-time globals are native-only"],
    [/\bimpl\b|\btrait\b/, "trait", "traits/impls are native-only"],
  ],
});

export const leo = bracePreset({
  id: "leo", name: "Leo", extensions: ["leo"],
  semantics: sem({ intOverflow: "panic", null: "none", memory: "manual" }),
  print: "console.log", printLift: ["console.log", "println"],
  trueLit: "true", falseLit: "false", nullLit: "0",
  types: { int: "u64", float: "u64", bool: "bool", string: "string", void: "void", any: "u64" },
  arrayOf: "[{of}]", semi: true, parenCond: false,
  fnHeader: (n, ps, r) => `transition ${n}(${ps})${r ? ` -> ${r}` : ""}`,
  paramStyle: "name-type", letDecl: letNT("let", "let"),
  forRange: rangeDots("..", "..="), forEach: forIn,
  structDecl: (n, f) => `struct ${n} {\n${indent(f)}\n}`,
  importDecl: (s) => `import ${s};`,
  wrapper: { header: () => "program main.aleo {", footer: "}", stateName: "main" },
  entry: { kind: "fn", name: "main" }, comment: "//",
  emitT1: [["zk", "Leo subset: transitions are ZK entry points; float/null have no Leo form and bridge to u64/0; print is debug-only"]],
  t2: [
    [/\brecord\b|\bmapping\b/, "record", "records/mappings (on-chain state) are native-only"],
    [/\bfinalize\b|\basync\b/, "finalize", "async finalize / on-chain execution is native-only"],
    [/\bself\.caller\b|\bself\.signer\b/, "caller", "caller/signer identity is native-only"],
    [/\bassert_eq\b|\bassert_neq\b/, "assert", "circuit assertions are native-only"],
  ],
});

export const tact = bracePreset({
  id: "tact", name: "Tact", extensions: ["tact"],
  semantics: sem({ intOverflow: "bigint", memory: "manual" }),
  print: "dump", printLift: ["dump"],
  trueLit: "true", falseLit: "false", nullLit: "null",
  types: { int: "Int", float: "Int", bool: "Bool", string: "String", void: "void", any: "Int" },
  arrayOf: "map<Int, {of}>", optionOf: "{of}?", semi: true, parenCond: true,
  fnHeader: (n, ps, r) => `fun ${n}(${ps})${r ? `: ${r}` : ""}`,
  paramStyle: "name-type", letDecl: letNT("var", "let"),
  forRange: (n, f, t, incl) => `repeat (${incl ? `${t} - ${f} + 1` : `${t} - ${f}`})`,
  rangeWhile: true,
  forEach: (n, it) => `foreach (${n} in ${it})`,
  structDecl: (n, f) => `struct ${n} {\n${indent(f)}\n}`,
  importDecl: (s) => `import ${JSON.stringify(s.replace(/^"|"$/g, ""))};`,
  wrapper: { header: () => "contract Main {", footer: "}", stateName: "Main" },
  entry: { kind: "fn", name: "init" }, comment: "//",
  emitT1: [["contract", "Tact subset: fns become contract methods, _main becomes init(); print bridged to dump(); forRange bridged to while; foreach is map-only in Tact"]],
  t2: [
    [/\breceive\s*\(|\bbounced\s*\(|\bexternal\s*\(/, "message", "message receivers (receive/bounced/external) are native-only"],
    [/\bsend\s*\(|\bSendParameters\b|\bdeploy\s*\(/, "send", "message sending/deploy is native-only"],
    [/\bcontext\s*\(\)|\bsender\s*\(\)|\bnow\s*\(\)/, "context", "message context/sender is native-only"],
    [/\btrait\b|\bextends\b/, "trait", "traits/inheritance are native-only"],
    [/\bmessage\s*\(/, "message", "message struct declarations are native-only"],
  ],
});

export const cadence = bracePreset({
  id: "cadence", name: "Cadence", extensions: ["cdc"],
  semantics: sem({ intOverflow: "panic", null: "option" }),
  print: "log", printLift: ["log"],
  trueLit: "true", falseLit: "false", nullLit: "nil",
  types: { int: "Int", float: "UFix64", bool: "Bool", string: "String", void: "Void", any: "AnyStruct" },
  arrayOf: "[{of}]", optionOf: "{of}?", semi: false, parenCond: false,
  fnHeader: (n, ps, r) => `access(all) fun ${n}(${ps})${r ? `: ${r}` : ""}`,
  paramStyle: "name-type", letDecl: letNT("var", "let"),
  forRange: (n, f, t, incl) => `for ${n} in InclusiveRange(${f}, ${incl ? t : `${t} - 1`})`,
  forEach: forIn,
  structDecl: (n, f) => `access(all) struct ${n} {\n${indent(f)}\n}`,
  enumDecl: (n, vs) => `access(all) enum ${n}: UInt8 {\n${vs.split(", ").map((x) => `  access(all) case ${x}`).join("\n")}\n}`,
  importDecl: (s) => `import ${s}`,
  entry: { kind: "fn", name: "main" }, comment: "//",
  emitT1: [["script", "Cadence subset emitted as script fns; resources/capabilities/entitlements are native-only"]],
  t2: [
    [/\bresource\b|\b<-\s*create\b|\bdestroy\b/, "resource", "resources (linear assets) are native-only"],
    [/\bcapability\b|\bentitlement\b|\baccess\s*\(\s*(?!all|self)/, "capability", "capabilities/entitlements are native-only"],
    [/\bcontract\b|\bpre\s*\{|\bpost\s*\{/, "contract", "contracts and pre/post conditions are native-only"],
    [/\baccount\b|\bsigner\b|\bAuthAccount\b/, "account", "account/signer access is native-only"],
  ],
});

export const func = bracePreset({
  id: "func", name: "FunC", extensions: ["fc", "func"],
  semantics: sem({ intOverflow: "bigint", truthiness: "c-like", null: "none",
    string: "bytes", memory: "manual" }),
  print: null, printLift: [],
  trueLit: "-1", falseLit: "0", nullLit: "()",
  types: { int: "int", float: "int", bool: "int", string: "slice", void: "()", any: "var" },
  semi: true, parenCond: true,
  fnHeader: (n, ps, r) => `${r ?? "()"} ${n}(${ps})`,
  paramStyle: "type-name", letDecl: letTN,
  forRange: (n, f, t, incl) => `repeat (${incl ? `${t} - ${f} + 1` : `${t} - ${f}`})`,
  rangeWhile: true, noForEach: true,
  forEach: (_n, _it) => `repeat (0)`,
  importDecl: (s) => `#include ${JSON.stringify(s.replace(/^"|"$/g, ""))};`,
  entry: { kind: "fn", name: "recv_internal" }, comment: ";;",
  pre: (s) => s.replace(/;;/g, "//").replace(/\{-/g, "/*").replace(/-\}/g, "*/"),
  emitT1: [["tvm", "FunC subset: bool is -1/0, string is slice, _main becomes recv_internal, forRange bridged to while, forEach refused T2"]],
  t2: [
    [/\bforall\b|\bimpure\b|\bmethod_id\b/, "impure", "impure/method_id entry points are native-only"],
    [/\bcell\b|\bslice\b|\bbuilder\b|\btuple\b/, "cell", "cell/slice/builder TVM types are native-only"],
    [/~[a-z_]+|->[a-z_]+/, "method", "tilde/arrow method-call syntax is native-only"],
    [/\bdo\s*\{[^}]*\}\s*until\b/s, "do-until", "do-until loops are native-only in subset"],
    [/\bthrow_if\b|\bthrow_unless\b/, "throw", "throw_if/throw_unless exit codes are native-only"],
  ],
});

// =============================================================== INDENT CORE
type IndentCfg = {
  id: string; name: string; extensions: string[]; semantics: Semantics;
  print: string | null; printLift: string[]; lenLift?: string[];
  trueLit: string; falseLit: string; nullLit: string;
  types: Record<string, string>; arrayOf?: string;
  fnHeader: (name: string, params: string, ret: string | null) => string;
  paramTyped: boolean;
  letDecl: (name: string, type: string | null, init: string | null, mutable: boolean) => string;
  constDecl?: (name: string, type: string | null, init: string) => string;
  structDecl?: (name: string, fields: string) => string;
  aliasDecl?: (name: string, type: string) => string;
  importDecl: (source: string) => string;
  entry: { kind: "fn"; name: string } | { kind: "top" };
  arrowFn?: boolean; // Coffee/LiveScript lift: name = (a) -> body
  pre?: (src: string) => string;
  t2: [RegExp, string, string][];
  emitT1?: [string, string][];
};

function indentLift(source: string, cfg: IndentCfg): { module: Module; losses: Losses } {
  const losses = new Losses();
  scanT2(source, cfg.id, losses, cfg.t2);
  const src = cfg.pre ? cfg.pre(source) : source;
  const p = new Parser(lex(src, { python: true }), cfg.name);
  p.keywords = {
    [cfg.trueLit]: { kind: "bool", value: true },
    [cfg.falseLit]: { kind: "bool", value: false },
    [cfg.nullLit]: { kind: "null" },
    true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    True: { kind: "bool", value: true }, False: { kind: "bool", value: false },
    null: { kind: "null" }, None: { kind: "null" }, undefined: { kind: "null" },
    yes: { kind: "bool", value: true }, no: { kind: "bool", value: false },
    on: { kind: "bool", value: true }, off: { kind: "bool", value: false },
  };
  p.opMap = { and: "&&", or: "||", "===": "==", "!==": "!=", is: "==", isnt: "!=" };
  const known = new Set<string>();

  const block = (): Stmt[] => {
    // after ':' or '->': newline indent stmts dedent | single stmt same line
    if (p.peek().kind === "newline") {
      p.next();
      if (p.peek().kind !== "indent") return [];
      p.next();
      const out: Stmt[] = [];
      while (p.peek().kind !== "dedent" && !p.eof()) {
        const s = stmtIfAware();
        if (s) out.push(s);
      }
      if (p.peek().kind === "dedent") p.next();
      return out;
    }
    const s = stmtIfAware();
    return s ? [s] : [];
  };
  const endLine = () => { if (p.peek().kind === "newline") p.next(); };

  function stmt(): Stmt | null {
    const t = p.peek();
    if (t.kind === "newline" || t.value === ";") { p.next(); return null; }
    if (t.kind === "comment") { p.next(); endLine(); return { kind: "comment", text: t.value }; }
    if (t.value === "@") { // decorator line
      p.next();
      const dn = p.peek().kind === "ident" ? p.next().value : "";
      if (p.is("(")) skipBalanced(p, "(", ")");
      endLine();
      t1(losses, `${cfg.id}/decorator`, `@${dn} decorator dropped; visibility/effects not in IR`);
      return null;
    }
    const v = t.value;
    if (v === "if" || v === "unless") {
      p.next();
      const cond = p.parseExpr();
      if (p.is("then") || p.is(":")) p.next();
      const then = block();
      return { kind: "if",
        cond: v === "unless" ? { kind: "unary", op: "!", expr: cond } : cond, then };
    }
    if (v === "while" || v === "until") {
      p.next();
      const cond = p.parseExpr();
      if (p.is("then") || p.is(":")) p.next();
      return { kind: "while",
        cond: v === "until" ? { kind: "unary", op: "!", expr: cond } : cond, body: block() };
    }
    if (v === "for") {
      p.next();
      const nm = p.ident();
      if (!p.match("in")) throw new Error(`${cfg.name}: for without in, line ${t.span.line}`);
      // Coffee range literal [a...b] / [a..b]
      if (p.is("[") && p.peek(2).value !== undefined &&
          ["...", ".."].includes(p.peek(2).value)) {
        p.next();
        const from = p.parseExpr();
        const op = p.next().value;
        const to = p.parseExpr();
        p.expect("]");
        if (p.is("then") || p.is(":")) p.next();
        return { kind: "forRange", name: nm, from, to, inclusive: op === "..", body: block() };
      }
      const iter = p.parseExpr();
      if (p.is("then") || p.is(":")) p.next();
      const body = block();
      if (iter.kind === "call" && flattenName(iter.callee) === "range") {
        const [a, b] = iter.args;
        return { kind: "forRange", name: nm, from: b ? a! : { kind: "int", value: 0 },
          to: b ?? a!, body };
      }
      return { kind: "forEach", name: nm, iter, body };
    }
    if (v === "return") {
      p.next();
      if (p.peek().kind === "newline" || p.eof()) { endLine(); return { kind: "return" }; }
      const value = p.parseExpr(); endLine();
      return { kind: "return", value };
    }
    if (v === "break") { p.next(); endLine(); return { kind: "break" }; }
    if (v === "continue") { p.next(); endLine(); return { kind: "continue" }; }
    if (v === "pass") { p.next(); endLine(); return null; }
    if (v in LET_KWS) {
      p.next();
      let mutable = LET_KWS[v]!;
      if (p.is("mut")) { p.next(); mutable = true; }
      const nm = p.ident();
      let ty: Type | undefined;
      if (p.match(":")) ty = parseType(p);
      let init: Expr | undefined;
      if (p.match("=")) init = p.parseExpr();
      endLine();
      known.add(nm);
      return { kind: "let", name: nm, type: ty, mutable, init };
    }
    // name [: Type] = expr  (first sight = let, later = assign)
    if (t.kind === "ident" && (p.peek(1).value === "=" || p.peek(1).value === ":")) {
      const save = p.pos;
      const nm = p.next().value;
      let ty: Type | undefined;
      if (p.match(":")) {
        try { ty = parseType(p); } catch { p.pos = save; ty = undefined; }
      }
      if (ty !== undefined || p.is("=")) {
        if (p.match("=")) {
          // arrow fn handled at decl level; here plain value
          const init = p.parseExpr(); endLine();
          if (known.has(nm) && !ty) return { kind: "assign", target: name(nm), op: "=", value: init };
          known.add(nm);
          return { kind: "let", name: nm, type: ty, mutable: true, init };
        }
        endLine();
        known.add(nm);
        return { kind: "let", name: nm, type: ty, mutable: true };
      }
      p.pos = save;
    }
    // Coffee/LiveScript implicit call: console.log x / add 1, 2
    if (cfg.arrowFn && t.kind === "ident" &&
        !["if", "while", "for", "return", "unless", "until"].includes(v)) {
      const save = p.pos;
      try {
        const callee = p.parseExpr();
        const nt = p.peek();
        const isArgStart = (tk: { kind: string; value: string }) =>
          tk.kind === "str" || tk.kind === "num" || tk.kind === "interp" ||
          tk.kind === "ident" || ["[", "{", "-"].includes(tk.value);
        if ((callee.kind === "name" || callee.kind === "member") &&
            isArgStart(nt) && nt.value !== "then") {
          // nested implicit: console.log add 1, 2 = log(add(1, 2))
          const parseArg = (): Expr => {
            const a = p.parseExpr();
            if ((a.kind === "name" || a.kind === "member") &&
                isArgStart(p.peek())) {
              const inner: Expr[] = [parseArg()];
              while (p.match(",")) inner.push(parseArg());
              return { kind: "call", callee: a, args: inner };
            }
            return a;
          };
          const args: Expr[] = [parseArg()];
          while (p.match(",")) args.push(parseArg());
          endLine();
          return { kind: "expr",
            expr: { kind: "call", callee, args } };
        }
        p.pos = save;
      } catch { p.pos = save; }
    }
    const e = p.parseExpr();
    if (["=", "+=", "-=", "*=", "/=", "%="].includes(p.peek().value)) {
      const op = p.next().value;
      const value = p.parseExpr(); endLine();
      return { kind: "assign", target: e, op, value };
    }
    endLine();
    if (e.kind === "binary" && (e.op === "+=" || e.op === "-="))
      return { kind: "assign", target: e.left, op: e.op, value: e.right };
    return { kind: "expr", expr: e };
  }

  // elif/else attach after the then-block dedent
  function stmtIfAware(): Stmt | null {
    const s = stmt();
    if (s?.kind === "if" && !s.else) {
      if (p.is("elif")) {
        p.toks[p.pos] = { ...p.peek(), value: "if" };
        const inner = stmtIfAware();
        if (inner) s.else = [inner];
      } else if (p.is("else")) {
        p.next();
        if (p.is("then") || p.is(":")) p.next();
        s.else = p.is("if") ? [stmtIfAware()!] : block();
      }
    }
    return s;
  }

  const decls: Decl[] = [];
  const pushMain = (s: Stmt) => {
    const last = decls[decls.length - 1];
    if (last?.kind === "fn" && last.name === "_main") last.body.push(s);
    else decls.push({ kind: "fn", name: "_main", params: [], body: [s] });
  };
  while (!p.eof()) {
    const t = p.peek();
    if (t.kind === "newline" || t.value === ";") { p.next(); continue; }
    if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
    if (t.value === "@") { stmt(); continue; }
    const v = t.value;
    if (["import", "from", "use"].includes(v)) {
      let source = "";
      while (p.peek().kind !== "newline" && !p.eof()) source += p.next().value + " ";
      endLine();
      decls.push({ kind: "import", source: source.trim() });
      continue;
    }
    if (v === "def" || v === "fn") {
      p.next();
      const fname = p.ident();
      const params = parseParams(p);
      let ret: Type | undefined;
      if (p.match("->")) ret = parseType(p);
      p.expect(":");
      const saved = new Set(known);
      known.clear();
      params.forEach((x) => known.add(x.name));
      const body = block();
      known.clear();
      saved.forEach((x) => known.add(x));
      decls.push({ kind: "fn", name: fname, params, ret, body });
      continue;
    }
    if (v === "struct" || v === "class") {
      p.next();
      const sname = p.ident();
      if (p.is("(")) skipBalanced(p, "(", ")");
      p.expect(":");
      const body = block();
      const fields = body.filter((s): s is Extract<Stmt, { kind: "let" }> => s.kind === "let")
        .map((s) => ({ name: s.name, type: s.type }));
      const methods = body.filter((s) => s.kind !== "let");
      if (methods.length)
        t1(losses, `${cfg.id}/struct-methods`, `${v} ${sname} non-field members dropped to T1 (methods native)`);
      decls.push({ kind: "struct", name: sname, fields });
      continue;
    }
    if (v === "alias" || v === "type") {
      const save = p.pos;
      try {
        p.next();
        const aname = p.ident();
        p.expect("=");
        const ty = parseType(p);
        endLine();
        decls.push({ kind: "alias", name: aname, type: ty });
        continue;
      } catch { p.pos = save; }
    }
    // arrow fn: name = (params) -> body | name = -> body (Coffee/Live)
    if (cfg.arrowFn && t.kind === "ident" && p.peek(1).value === "=" &&
        (p.peek(2).value === "(" || p.peek(2).value === "->")) {
      const save = p.pos;
      try {
        const fname = p.next().value; p.next();
        let params: Param[] = [];
        if (p.is("(")) params = parseParams(p);
        if (!p.match("->")) throw new Error("no arrow");
        let body: Stmt[];
        if (p.peek().kind === "newline") body = block();
        else {
          const e = p.parseExpr(); endLine();
          body = [{ kind: "return", value: e }];
        }
        decls.push({ kind: "fn", name: fname, params, body });
        continue;
      } catch { p.pos = save; }
    }
    if (v in LET_KWS && p.peek(2).value !== "(") {
      const s = stmt();
      if (s?.kind === "let" && !s.mutable && s.init) {
        decls.push({ kind: "const", name: s.name, type: s.type, value: s.init });
        continue;
      }
      if (s) pushMain(s);
      continue;
    }
    const s = stmtIfAware();
    if (s) pushMain(s);
  }
  const table: Record<string, string> = {};
  for (const n of cfg.printLift) table[n] = "print";
  for (const n of cfg.lenLift ?? []) table[n] = "len";
  return { module: renameCalls({ decls }, table) as Module, losses };
}

function indentEmit(moduleIn: Module, cfg: IndentCfg): { code: string; losses: Losses } {
  const module = prepModule(moduleIn);
  const losses = new Losses();
  emitGate(module, cfg.id, losses, { lambda: true, print: cfg.print !== null,
    struct: !!cfg.structDecl, enum: false, alias: !!cfg.aliasDecl });
  for (const [c, m] of cfg.emitT1 ?? []) t1(losses, `${cfg.id}/${c}`, m);
  const ty = (t?: Type) => typeStr(t, cfg.types, cfg.arrayOf);
  const expr = (e: Expr): string => exprStr(e, {
    calls: cfg.print ? { print: cfg.print } : {},
    nullLit: cfg.nullLit, trueLit: cfg.trueLit, falseLit: cfg.falseLit,
    op: { "&&": "and", "||": "or" },
    interp: (parts, self) => cfg.arrowFn
      ? '"' + parts.map((pt) => typeof pt === "string" ? pt : `#{${self(pt)}}`).join("") + '"'
      : 'f"' + parts.map((pt) => typeof pt === "string" ? pt : `{${self(pt)}}`).join("") + '"',
    mapLit: (es, self) => `{${es.map(({ key, value }) => `${self(key)}: ${self(value)}`).join(", ")}}`,
    lambda: (e, self) => cfg.arrowFn
      ? `(${e.params.map((x) => x.name).join(", ")}) -> ${Array.isArray(e.body) ? "" : self(e.body)}`
      : `lambda ${e.params.map((x) => x.name).join(", ")}: ${Array.isArray(e.body) ? "" : self(e.body)}`,
  });
  const stmts = (ss: Stmt[]): string => ss.map(stmt).join("\n");
  function stmt(s: Stmt): string {
    switch (s.kind) {
      case "let": return cfg.letDecl(s.name, s.type ? ty(s.type) : null,
        s.init ? expr(s.init) : null, s.mutable);
      case "assign": return `${expr(s.target)} ${s.op} ${expr(s.value)}`;
      case "return": return `return${s.value ? " " + expr(s.value) : ""}`;
      case "expr": return expr(s.expr);
      case "if": {
        let out = `if ${expr(s.cond)}${cfg.arrowFn ? "" : ":"}\n${indent(stmts(s.then))}`;
        if (s.else?.length === 1 && s.else[0]!.kind === "if" && !cfg.arrowFn)
          out += `\nel${stmt(s.else[0]!)}`;
        else if (s.else) out += `\nelse${cfg.arrowFn ? "" : ":"}\n${indent(stmts(s.else))}`;
        return out;
      }
      case "while": return `while ${expr(s.cond)}${cfg.arrowFn ? "" : ":"}\n${indent(stmts(s.body))}`;
      case "forRange":
        return cfg.arrowFn
          ? `for ${s.name} in [${expr(s.from)}${s.inclusive ? ".." : "..."}${expr(s.to)}]\n${indent(stmts(s.body))}`
          : `for ${s.name} in range(${expr(s.from)}, ${s.inclusive ? `${expr(s.to)} + 1` : expr(s.to)}):\n${indent(stmts(s.body))}`;
      case "forEach":
        return `for ${s.name} in ${expr(s.iter)}${cfg.arrowFn ? "" : ":"}\n${indent(stmts(s.body))}`;
      case "forC": {
        t1(losses, `${cfg.id}/forC`, "C-style for bridged to while");
        const init = s.init ? stmt(s.init) + "\n" : "";
        const step = s.step ? "\n" + indent(stmt(s.step)) : "";
        return `${init}while ${s.cond ? expr(s.cond) : cfg.trueLit}${cfg.arrowFn ? "" : ":"}\n${indent(stmts(s.body))}${step}`;
      }
      case "break": return "break";
      case "continue": return "continue";
      case "comment": return `# ${s.text}`;
      case "native": return `# slop T2 native ${s.lang}`;
    }
  }
  let decls: Decl[] = module.decls;
  if (cfg.entry.kind === "fn") {
    const loose = decls.filter((d): d is Extract<Decl, { kind: "fn" }> =>
      d.kind === "fn" && d.name === "_main");
    if (loose.length) {
      const entryName = cfg.entry.name;
      const body = loose.flatMap((d) => d.body);
      const userMain = decls.find((d) => d.kind === "fn" && d.name === entryName);
      let placed = false;
      decls = decls.flatMap((d): Decl[] => {
        if (d.kind === "fn" && d.name === "_main") {
          if (userMain || placed) return [];
          placed = true;
          return [{ ...d, name: entryName, params: [], ret: undefined, body }];
        }
        if (d === userMain && d.kind === "fn") return [{ ...d, body: [...body, ...d.body] }];
        return [d];
      });
    }
  }
  const out: string[] = [];
  for (const d of decls) {
    switch (d.kind) {
      case "fn": {
        if (d.name === "_main") { out.push(stmts(d.body)); break; }
        const ps = d.params.map((x) => cfg.paramTyped ? `${x.name}: ${ty(x.type)}` : x.name).join(", ");
        out.push(`${cfg.fnHeader(d.name, ps, d.ret && d.ret.kind !== "void" ? ty(d.ret) : null)}\n${indent(stmts(d.body) || (cfg.arrowFn ? "null" : "pass"))}`);
        break;
      }
      case "struct":
        if (cfg.structDecl) out.push(cfg.structDecl(d.name,
          d.fields.map((f) => cfg.letDecl(f.name, f.type ? ty(f.type) : null, null, true)).join("\n")));
        break;
      case "const":
        out.push(cfg.constDecl ? cfg.constDecl(d.name, d.type ? ty(d.type) : null, expr(d.value))
          : cfg.letDecl(d.name, d.type ? ty(d.type) : null, expr(d.value), false));
        break;
      case "import": out.push(cfg.importDecl(d.source)); break;
      case "alias": if (cfg.aliasDecl) out.push(cfg.aliasDecl(d.name, ty(d.type))); break;
      case "comment": out.push(`# ${d.text}`); break;
      case "doc": out.push(d.blocks.map((b) => `# ${JSON.stringify(b)}`).join("\n")); break;
      case "native": out.push(`# slop T2 native ${d.lang}`); break;
      case "enum": break; // gated T2 above
    }
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}

function indentPreset(cfg: IndentCfg): LanguagePreset {
  return definePreset({
    schema: "slop.preset/1", id: `lang/${cfg.id}`, name: cfg.name,
    extensions: cfg.extensions, semantics: cfg.semantics,
    lift: guarded(cfg.id, cfg.t2, (s) => indentLift(s, cfg)),
    emit: (m) => indentEmit(m, cfg),
  });
}

export const mojo = indentPreset({
  id: "mojo", name: "Mojo", extensions: ["mojo"],
  semantics: sem({ division: "float", null: "option", async: "future", memory: "manual" }),
  print: "print", printLift: ["print"], lenLift: ["len"],
  trueLit: "True", falseLit: "False", nullLit: "None",
  types: { int: "Int", float: "Float64", bool: "Bool", string: "String", void: "None", any: "object" },
  arrayOf: "List[{of}]",
  fnHeader: (n, ps, r) => `def ${n}(${ps})${r ? ` -> ${r}` : ""}:`,
  paramTyped: true,
  letDecl: (n, t, i, mut) => `${mut ? "var" : "let"} ${n}${t ? `: ${t}` : ""}${i ? ` = ${i}` : ""}`,
  constDecl: (n, t, i) => `alias ${n}${t ? `: ${t}` : ""} = ${i}`,
  structDecl: (n, f) => `struct ${n}:\n${indent(f)}`,
  aliasDecl: (n, t) => `alias ${n} = ${t}`,
  importDecl: (s) => s.startsWith("import") || s.startsWith("from") ? s : `import ${s}`,
  entry: { kind: "fn", name: "main" },
  t2: [
    [/\b(owned|inout|borrowed|ref)\s+\w+\s*:/, "ownership", "argument ownership (owned/inout/borrowed) is native-only"],
    [/\b@parameter\b|\b@always_inline\b|\bcomptime\b/, "comptime", "comptime/@parameter metaprogramming is native-only"],
    [/\btrait\b|\bimpl\b|\bSIMD\b|\bUnsafePointer\b/, "simd", "traits/SIMD/unsafe pointers are native-only"],
    [/\braises\b|\btry\b|\bexcept\b/, "raises", "raising functions / try-except are native-only"],
  ],
});

export const vyper = indentPreset({
  id: "vyper", name: "Vyper", extensions: ["vy"],
  semantics: sem({ intOverflow: "panic", null: "none", memory: "manual" }),
  print: null, printLift: [],
  trueLit: "True", falseLit: "False", nullLit: "empty(address)",
  types: { int: "uint256", float: "decimal", bool: "bool", string: "String[100]", void: "void", any: "uint256" },
  arrayOf: "DynArray[{of}, 100]",
  fnHeader: (n, ps, r) => `@external\ndef ${n}(${ps})${r ? ` -> ${r}` : ""}:`,
  paramTyped: true,
  letDecl: (n, t, i, _mut) => `${n}: ${t ?? "uint256"}${i ? ` = ${i}` : ""}`,
  constDecl: (n, t, i) => `${n}: constant(${t ?? "uint256"}) = ${i}`,
  structDecl: (n, f) => `struct ${n}:\n${indent(f)}`,
  importDecl: (s) => `import ${s}`,
  entry: { kind: "fn", name: "__init__" },
  emitT1: [["contract", "Vyper subset: fns become @external, _main becomes __init__; storage/msg are native-only"]],
  t2: [
    [/\bmsg\.(sender|value)\b|\bself\.\w+\s*=/, "storage", "msg.sender/value and storage writes are native-only"],
    [/\bassert\b/, "assert", "assert (revert semantics) is native-only"],
    [/\bevent\b|\blog\s+\w+\(/, "event", "events/logging are native-only"],
    [/@payable\b/, "payable", "@payable (ether receipt) is native-only"],
    [/\binterface\b|\bimplements\b/, "interface", "interfaces are native-only"],
    [/\bsend\s*\(|\braw_call\b|\bcreate_\w+\(/, "call", "external calls/value transfer are native-only"],
  ],
});

const coffeePre = (s: string) => s
  .replace(/"([^"\\]*)#\{/g, "`$1${"); // "#{x}" -> template for lexer
export const coffeescript = indentPreset({
  id: "coffeescript", name: "CoffeeScript", extensions: ["coffee"],
  semantics: sem({ intOverflow: "float53", division: "float", truthiness: "c-like",
    string: "utf16", async: "promise" }),
  print: "console.log", printLift: ["console.log"],
  trueLit: "true", falseLit: "false", nullLit: "null",
  types: { int: "Number", float: "Number", bool: "Boolean", string: "String", void: "void", any: "Object" },
  fnHeader: (n, ps) => `${n} = (${ps}) ->`,
  paramTyped: false,
  letDecl: (n, _t, i) => `${n} = ${i ?? "null"}`,
  importDecl: (s) => `# slop: import ${s} (use require)`,
  entry: { kind: "top" }, arrowFn: true, pre: coffeePre,
  emitT1: [["types", "CoffeeScript is dynamic; IR type annotations dropped"]],
  t2: [
    [/\bclass\s+\w+\s+extends\b/, "class", "classes/inheritance are native-only in subset"],
    [/\?\./, "soak", "soak operator ?. is native-only"],
    [/\bunless\b|\buntil\b|\bloop\b/, "unless", "unless/until/loop are native-only in subset (use if/while)"],
    [/::/, "prototype", "prototype :: access is native-only"],
    [/\bswitch\b/, "switch", "switch/when is native-only in subset"],
  ],
});

export const livescript = indentPreset({
  id: "livescript", name: "LiveScript", extensions: ["ls"],
  semantics: sem({ intOverflow: "float53", division: "float", truthiness: "c-like",
    string: "utf16", async: "promise" }),
  print: "console.log", printLift: ["console.log"],
  trueLit: "true", falseLit: "false", nullLit: "null",
  types: { int: "Number", float: "Number", bool: "Boolean", string: "String", void: "void", any: "Object" },
  fnHeader: (n, ps) => `${n} = (${ps}) ->`,
  paramTyped: false,
  letDecl: (n, _t, i) => `${n} = ${i ?? "null"}`,
  importDecl: (s) => `# slop: import ${s} (use require)`,
  entry: { kind: "top" }, arrowFn: true, pre: coffeePre,
  emitT1: [["types", "LiveScript is dynamic; IR type annotations dropped"]],
  t2: [
    [/\bclass\s+\w+\s+extends\b/, "class", "classes/inheritance are native-only in subset"],
    [/\|>/, "pipe", "pipe operator |> is native-only in subset"],
    [/\bunless\b|\buntil\b|\bloop\b/, "unless", "unless/until/loop are native-only in subset (use if/while)"],
    [/::/, "prototype", "prototype :: access is native-only"],
    [/\bswitch\b|\bmatch\b/, "switch", "switch/match is native-only in subset"],
  ],
});

// =============================================================== SEXPR CORE
type Sexpr = string | number | Sexpr[] | { str: string };
function readSexprs(src: string): Sexpr[] {
  let i = 0;
  const out: Sexpr[] = [];
  const skip = () => {
    for (;;) {
      while (i < src.length && /\s/.test(src[i]!)) i++;
      if (src[i] === ";" ) { while (i < src.length && src[i] !== "\n") i++; continue; }
      return;
    }
  };
  const read = (): Sexpr => {
    skip();
    const c = src[i]!;
    if (c === "(" || c === "[") {
      const close = c === "(" ? ")" : "]";
      i++;
      const items: Sexpr[] = [];
      for (;;) {
        skip();
        if (i >= src.length) throw new Error("unbalanced parens");
        if (src[i] === close) { i++; return items; }
        items.push(read());
      }
    }
    if (c === '"') {
      i++;
      let s = "";
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\") { s += src[i + 1] === "n" ? "\n" : src[i + 1]; i += 2; }
        else s += src[i++];
      }
      i++;
      return { str: s };
    }
    let a = "";
    while (i < src.length && !/[\s()\[\]";]/.test(src[i]!)) a += src[i++];
    if (/^-?\d+$/.test(a)) return parseInt(a);
    if (/^-?\d+\.\d+$/.test(a)) return parseFloat(a);
    return a;
  };
  for (;;) { skip(); if (i >= src.length) return out; out.push(read()); }
}
const isSym = (x: Sexpr | undefined, s?: string): x is string =>
  typeof x === "string" && (s === undefined || x === s);

type SexprCfg = {
  id: string; name: string; extensions: string[]; semantics: Semantics;
  printForm: ((arg: string) => string) | null; // null = print T2
  trueLit: string; falseLit: string;
  fnForm: (name: string, params: string, body: string) => string;
  constForm: (name: string, value: string) => string;
  letForm: (bindings: string, body: string) => string;
  t2: [RegExp, string, string][];
  emitT1?: [string, string][];
};

function sexprLift(source: string, cfg: SexprCfg): { module: Module; losses: Losses } {
  const losses = new Losses();
  scanT2(source, cfg.id, losses, cfg.t2);
  const forms = readSexprs(source.replace(/;;[^\n]*/g, ""));
  const decls: Decl[] = [];

  const expr = (x: Sexpr): Expr => {
    if (typeof x === "number")
      return Number.isInteger(x) ? { kind: "int", value: x } : { kind: "float", value: x };
    if (typeof x === "object" && !Array.isArray(x)) return { kind: "string", value: x.str };
    if (typeof x === "string") {
      if (x === cfg.trueLit) return { kind: "bool", value: true };
      if (x === cfg.falseLit) return { kind: "bool", value: false };
      if (x === "none" || x === "nil") return { kind: "null" };
      return name(x.replace(/^:/, ""));
    }
    const [head, ...rest] = x;
    if (!isSym(head)) return { kind: "array", items: x.map(expr) }; // [a b] list literal
    if (isSym(head)) {
      if (["+", "-", "*", "/", "%", "=", "==", "!=", "<", "<=", ">", ">="].includes(head) && rest.length >= 2) {
        const op = head === "=" ? "==" : head;
        return rest.slice(1).reduce<Expr>((l, r) => ({ kind: "binary", op, left: l, right: expr(r) }),
          expr(rest[0]!));
      }
      if (head === "and" || head === "or")
        return rest.slice(1).reduce<Expr>((l, r) =>
          ({ kind: "binary", op: head === "and" ? "&&" : "||", left: l, right: expr(r) }), expr(rest[0]!));
      if (head === "not") return { kind: "unary", op: "!", expr: expr(rest[0]!) };
      if (head === "if") {
        // expression-if: only as return value; caller wraps. Encode via call
        // to __if is a lie; instead require stmt context — handled in body().
        throw new Error(`${cfg.name}: if in expression position outside tail`);
      }
      if (head === "let") {
        t1(losses, `${cfg.id}/let-expr`, "let-expression encoded as immediately-called lambda");
        const binds = (rest[0] as Sexpr[][]).map((b) =>
          ({ kind: "let", name: String(b[0]), mutable: false, init: expr(b[1]!) }) as Stmt);
        return { kind: "call", callee: { kind: "lambda", params: [],
          body: [...binds, { kind: "return", value: expr(rest[rest.length - 1]!) }] }, args: [] };
      }
      if (head === "print") return callN("print", rest.map(expr));
      if (head === "format" && Array.isArray(rest[1]))
        return callN("print", (rest[1] as Sexpr[]).map(expr));
      if (head === "ok" || head === "err") {
        t1(losses, `${cfg.id}/response`, `(ok/err x) response unwrapped to x; error channel not in IR`);
        return expr(rest[0]!);
      }
      if (head === "some") return expr(rest[0]!);
      if (head === "list") return { kind: "array", items: rest.map(expr) };
      if (head === "len" || head === "length") return callN("len", rest.map(expr));
      if (head === "concat" || head === "str" || head === "+") return callN("str", rest.map(expr));
      return { kind: "call", callee: name(head), args: rest.map(expr) };
    }
    throw new Error(`${cfg.name}: unsupported form`);
  };

  /** Body forms -> stmts; last form is the return value. */
  const body = (forms: Sexpr[], tailReturn: boolean): Stmt[] => {
    const out: Stmt[] = [];
    forms.forEach((f, idx) => {
      const last = idx === forms.length - 1;
      if (Array.isArray(f) && isSym(f[0], "let")) {
        const bindings = f[1] as Sexpr[];
        // Clarity ((x v) (y v)) / Pact ((x v) ...) same shape
        for (const b of bindings as Sexpr[][])
          out.push({ kind: "let", name: String(b[0]), mutable: false, init: expr(b[1]!) });
        out.push(...body(f.slice(2), tailReturn && last));
        return;
      }
      if (Array.isArray(f) && isSym(f[0], "begin")) {
        out.push(...body(f.slice(1), tailReturn && last));
        return;
      }
      if (Array.isArray(f) && isSym(f[0], "if")) {
        out.push({ kind: "if", cond: expr(f[1]!),
          then: body([f[2]!], tailReturn && last),
          else: f[3] !== undefined ? body([f[3]], tailReturn && last) : undefined });
        return;
      }
      if (Array.isArray(f) && (isSym(f[0], "print"))) {
        out.push({ kind: "expr", expr: expr(f) });
        if (last && tailReturn) out.push({ kind: "return", value: { kind: "null" } });
        return;
      }
      const e = expr(f);
      out.push(last && tailReturn ? { kind: "return", value: e } : { kind: "expr", expr: e });
    });
    return out;
  };

  for (const f of forms) {
    if (!Array.isArray(f) || !isSym(f[0])) {
      decls.push({ kind: "fn", name: "_main", params: [], body: body([f], false) });
      continue;
    }
    const head = f[0] as string;
    if (["define-public", "define-private", "define-read-only", "defun", "defcap"].includes(head)) {
      if (head === "defcap") t2(losses, `${cfg.id}/capability`, "defcap capabilities are native-only");
      // Clarity: (define-public (name (a int) (b int)) body...)
      // Pact:    (defun name (a b) body...)
      let fname: string, params: Param[], rest: Sexpr[];
      if (Array.isArray(f[1])) {
        const sig = f[1] as Sexpr[];
        fname = String(sig[0]);
        params = sig.slice(1).map((pr) => Array.isArray(pr)
          ? { name: String(pr[0]), type: typeFromName(String(pr[1])) }
          : { name: String(pr) });
        rest = f.slice(2);
      } else {
        fname = String(f[1]);
        params = (f[2] as Sexpr[]).map((pr) => ({ name: String(pr) }));
        rest = f.slice(3);
        if (typeof rest[0] === "object" && !Array.isArray(rest[0])) rest = rest.slice(1); // docstring
      }
      if (head !== "defun")
        t1(losses, `${cfg.id}/visibility`, `${head} visibility dropped; fn is plain in IR`);
      decls.push({ kind: "fn", name: fname, params, body: body(rest, true) });
    } else if (["define-constant", "defconst", "define-data-var"].includes(head)) {
      if (head === "define-data-var")
        t2(losses, `${cfg.id}/storage`, "define-data-var (on-chain storage) is native-only");
      decls.push({ kind: "const", name: String(f[1]), value: expr(f[f.length - 1]!) });
    } else if (head === "define-map" || head === "deftable" || head === "defschema") {
      t2(losses, `${cfg.id}/storage`, `${head} (on-chain storage/schema) is native-only`);
    } else {
      decls.push({ kind: "fn", name: "_main", params: [], body: body([f], false) });
    }
  }
  return { module: { decls }, losses };
}

function sexprEmit(module: Module, cfg: SexprCfg): { code: string; losses: Losses } {
  const losses = new Losses();
  emitGate(module, cfg.id, losses, { lambda: false, print: cfg.printForm !== null,
    struct: false, enum: false, alias: false, loops: false, assign: false, map: false });
  for (const [c, m] of cfg.emitT1 ?? []) t1(losses, `${cfg.id}/${c}`, m);
  const expr = (e: Expr): string => {
    switch (e.kind) {
      case "int": case "float": return String(e.value);
      case "bool": return e.value ? cfg.trueLit : cfg.falseLit;
      case "string": return JSON.stringify(e.value);
      case "null": return "none";
      case "name": return e.name;
      case "interp":
        t1(losses, `${cfg.id}/interp`, "interpolation bridged to concat");
        return `(concat ${e.parts.map((pt) => typeof pt === "string" ? JSON.stringify(pt) : expr(pt)).join(" ")})`;
      case "array": return `(list ${e.items.map(expr).join(" ")})`;
      case "map": return `(list)`;
      case "binary": {
        const op = e.op === "==" ? "=" : e.op === "&&" ? "and" : e.op === "||" ? "or" : e.op;
        return `(${op} ${expr(e.left)} ${expr(e.right)})`;
      }
      case "unary": return e.op === "!" ? `(not ${expr(e.expr)})` : `(- ${expr(e.expr)})`;
      case "call": {
        const flat = flattenName(e.callee);
        if (flat === "print" && cfg.printForm) return cfg.printForm(e.args.map(expr).join(" "));
        if (flat === "len") return `(len ${e.args.map(expr).join(" ")})`;
        return `(${flat ?? expr(e.callee)} ${e.args.map(expr).join(" ")})`.replace(/\s+\)/, ")");
      }
      case "member": return expr(e.object);
      case "index": return `(element-at ${expr(e.object)} ${expr(e.index)})`;
      case "lambda": return `(lambda)`;
      case "await": return expr(e.expr);
      case "native": return `;; slop T2 native ${e.lang}`;
    }
  };
  /** Stmts -> body forms; returns fold into tail value. */
  const bodyForms = (ss: Stmt[]): string[] => {
    const out: string[] = [];
    for (let i = 0; i < ss.length; i++) {
      const s = ss[i]!;
      switch (s.kind) {
        case "let": {
          // collect consecutive lets into one let form wrapping the rest
          const binds: string[] = [];
          let j = i;
          while (j < ss.length && ss[j]!.kind === "let") {
            const l = ss[j] as Extract<Stmt, { kind: "let" }>;
            binds.push(`(${l.name} ${l.init ? expr(l.init) : "none"})`);
            j++;
          }
          const rest = bodyForms(ss.slice(j));
          out.push(cfg.letForm(binds.join(" "), rest.join("\n") || "none"));
          return out;
        }
        case "return": out.push(s.value ? expr(s.value) : "none"); return out;
        case "expr": out.push(expr(s.expr)); break;
        case "if": {
          const then = bodyForms(s.then);
          const els = s.else ? bodyForms(s.else) : ["none"];
          const wrap = (fs: string[]) => fs.length === 1 ? fs[0]! : `(begin ${fs.join(" ")})`;
          out.push(`(if ${expr(s.cond)} ${wrap(then)} ${wrap(els)})`);
          break;
        }
        case "comment": out.push(`;; ${s.text}`); break;
        case "assign": out.push(`;; slop T2 assign`); break;
        case "while": case "forRange": case "forEach": case "forC":
          out.push(`;; slop T2 loop`); break;
        case "break": case "continue": out.push(`;; slop T2 ${s.kind}`); break;
        case "native": out.push(`;; slop T2 native ${s.lang}`); break;
      }
    }
    return out;
  };
  const out: string[] = [];
  for (const d of module.decls) {
    switch (d.kind) {
      case "fn":
        if (d.name === "_main") out.push(...bodyForms(d.body));
        else out.push(cfg.fnForm(d.name, d.params.map((x) => x.name).join(" "),
          bodyForms(d.body).join("\n") || "none"));
        break;
      case "const": out.push(cfg.constForm(d.name, expr(d.value))); break;
      case "import": out.push(`;; slop: import ${d.source}`); break;
      case "comment": out.push(`;; ${d.text}`); break;
      default: out.push(`;; slop T2 ${d.kind}`); break;
    }
  }
  return { code: out.join("\n\n") + "\n", losses };
}

function sexprPreset(cfg: SexprCfg): LanguagePreset {
  return definePreset({
    schema: "slop.preset/1", id: `lang/${cfg.id}`, name: cfg.name,
    extensions: cfg.extensions, semantics: cfg.semantics,
    lift: guarded(cfg.id, cfg.t2, (s) => sexprLift(s, cfg)),
    emit: (m) => sexprEmit(m, cfg),
  });
}

export const clarity = sexprPreset({
  id: "clarity", name: "Clarity", extensions: ["clar"],
  semantics: sem({ intOverflow: "panic", null: "option", memory: "manual" }),
  printForm: (a) => `(print ${a})`,
  trueLit: "true", falseLit: "false",
  fnForm: (n, ps, b) => `(define-public (${n}${ps ? " " + ps.split(" ").map((x) => `(${x} int)`).join(" ") : ""})\n${indent(b)})`,
  constForm: (n, v) => `(define-constant ${n} ${v})`,
  letForm: (binds, b) => `(let (${binds})\n${indent(b)})`,
  emitT1: [["response", "fns emitted define-public with int params; (ok/err) response wrapping not synthesized"]],
  t2: [
    [/\bcontract-call\?|\bas-contract\b|\btx-sender\b|\bcontract-caller\b/, "caller", "contract calls / tx-sender identity are native-only"],
    [/\bmap-set\b|\bmap-get\?|\bvar-set\b|\bvar-get\b/, "storage", "map/var storage access is native-only"],
    [/\bstx-transfer\?|\bft-transfer\?|\bnft-transfer\?/, "transfer", "asset transfers are native-only"],
    [/\bunwrap!|\btry!|\basserts!/, "unwrap", "unwrap!/try!/asserts! control flow is native-only"],
  ],
});

export const pact = sexprPreset({
  id: "pact", name: "Pact", extensions: ["pact"],
  semantics: sem({ intOverflow: "bigint", division: "float", null: "none" }),
  printForm: (a) => `(format "{}" [${a}])`,
  trueLit: "true", falseLit: "false",
  fnForm: (n, ps, b) => `(defun ${n} (${ps})\n${indent(b)})`,
  constForm: (n, v) => `(defconst ${n} ${v})`,
  letForm: (binds, b) => `(let (${binds})\n${indent(b)})`,
  emitT1: [["print", "print bridged to (format \"{}\" [x]); Pact has no print"]],
  t2: [
    [/\bdefcap\b|\bwith-capability\b|\bcheck-guard\b|\bkeyset\b/, "capability", "capabilities/guards/keysets are native-only"],
    [/\bwith-read\b|\bwrite\b|\binsert\b|\bupdate\b|\bselect\b/, "db", "database table access is native-only"],
    [/\bmodule\b|\bgovernance\b/, "module", "module governance is native-only"],
    [/\bpact\b|\bdefpact\b|\bstep\b/, "pact", "multi-step pacts are native-only"],
  ],
});

// ============================================================ BESPOKE: DELPHI
// Object Pascal subset: program/unit wrapper, function/procedure with
// begin/end, var sections, := assign, if/then/else, while/do, for/to/do,
// WriteLn. Classes/units-with-uses beyond import, properties, generics T2.
const delphiCfg = {
  id: "delphi", name: "Delphi",
  t2: [
    [/\bclass\b|\brecord\b.*\bclass\b/is, "class", "classes are native-only in subset (use plain functions)"],
    [/\bproperty\b|\binherited\b|\boverride\b/, "property", "properties/inherited/override are native-only"],
    [/\bgeneric\b|<[A-Z]\w*>/, "generics", "generics are native-only"],
    [/\btry\b|\bexcept\b|\bfinally\b|\braise\b/, "exception", "exceptions are native-only"],
    [/\binterface\b.*\bimplementation\b/is, "unit", "unit interface/implementation split is native-only; lift the implementation body"],
  ] as [RegExp, string, string][],
};
function delphiLift(source: string): { module: Module; losses: Losses } {
  const losses = new Losses();
  scanT2(source, "delphi", losses, delphiCfg.t2);
  // normalise: {comments} and (* *) to //, single-quoted strings to double
  let src = source
    .replace(/\(\*[\s\S]*?\*\)/g, (m) => "//" + m.slice(2, -2).replace(/\n/g, " "))
    .replace(/\{([^}]*)\}/g, (_m, c: string) => c.startsWith("$") ? "" : "//" + c.replace(/\n/g, " "));
  src = src.replace(/'((?:[^']|'')*)'/g, (_m, c: string) =>
    JSON.stringify(c.replace(/''/g, "'")));
  const p = new Parser(lex(src), "Delphi");
  p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    nil: { kind: "null" } };
  p.opMap = { and: "&&", or: "||", "<>": "!=", div: "/", mod: "%", not: "!" };
  // case-insensitive keywords: lowercase ident tokens that are keywords
  const KW = new Set(["program", "unit", "uses", "var", "const", "type", "function",
    "procedure", "begin", "end", "if", "then", "else", "while", "do", "for", "to",
    "downto", "repeat", "until", "return", "break", "continue", "array", "of", "in",
    "record", "div", "mod", "and", "or", "not", "true", "false", "nil", "result"]);
  for (const t of p.toks)
    if (t.kind === "ident" && KW.has(t.value.toLowerCase())) t.value = t.value.toLowerCase();
  const decls: Decl[] = [];

  const stmtList = (stops: string[]): Stmt[] => {
    const out: Stmt[] = [];
    while (!p.eof() && !stops.includes(p.peek().value)) {
      const s = dStmt();
      if (s) out.push(s);
      p.match(";");
    }
    return out;
  };
  const blockOrStmt = (): Stmt[] => {
    if (p.match("begin")) {
      const ss = stmtList(["end"]);
      p.expect("end");
      return ss;
    }
    const s = dStmt();
    return s ? [s] : [];
  };
  function dStmt(): Stmt | null {
    const t = p.peek();
    if (t.kind === "comment") { p.next(); return { kind: "comment", text: t.value }; }
    if (p.match(";")) return null;
    const v = t.value;
    if (v === "if") {
      p.next();
      const cond = p.parseExpr();
      p.expect("then");
      const then = blockOrStmt();
      p.match(";");
      let els: Stmt[] | undefined;
      if (p.match("else")) els = blockOrStmt();
      return { kind: "if", cond, then, else: els };
    }
    if (v === "while") {
      p.next();
      const cond = p.parseExpr();
      p.expect("do");
      return { kind: "while", cond, body: blockOrStmt() };
    }
    if (v === "for") {
      p.next();
      const nm = p.ident();
      if (p.match("in")) {
        const iter = p.parseExpr();
        p.expect("do");
        return { kind: "forEach", name: nm, iter, body: blockOrStmt() };
      }
      p.expect(":=");
      const from = p.parseExpr();
      const dir = p.next().value; // to | downto
      const to = p.parseExpr();
      p.expect("do");
      if (dir === "downto") t1(losses, "delphi/downto", "downto loop bridged to ascending forRange (direction lost)");
      return { kind: "forRange", name: nm, from, to, inclusive: true, body: blockOrStmt() };
    }
    if (v === "repeat") {
      p.next();
      const body = stmtList(["until"]);
      p.expect("until");
      const cond = p.parseExpr();
      t1(losses, "delphi/repeat", "repeat/until bridged to while-not (runs at least once natively)");
      return { kind: "while", cond: { kind: "unary", op: "!", expr: cond }, body };
    }
    if (v === "return") { p.next(); return { kind: "return" }; }
    if (v === "break") { p.next(); return { kind: "break" }; }
    if (v === "continue") { p.next(); return { kind: "continue" }; }
    if (v === "var" || v === "const") {
      p.next();
      const nm = p.ident();
      let ty: Type | undefined;
      if (p.match(":")) ty = parseType(p);
      let init: Expr | undefined;
      if (p.match("=") || p.match(":=")) init = p.parseExpr();
      return { kind: "let", name: nm, type: ty, mutable: v === "var", init };
    }
    const e = p.parseExpr();
    if (p.match(":=")) {
      const value = p.parseExpr();
      if (e.kind === "name" && e.name.toLowerCase() === "result")
        return { kind: "return", value };
      return { kind: "assign", target: e, op: "=", value };
    }
    if (["+=", "-=", "*=", "/="].includes(p.peek().value)) {
      const op = p.next().value;
      return { kind: "assign", target: e, op, value: p.parseExpr() };
    }
    return { kind: "expr", expr: e };
  }
  const varSection = (into: Stmt[]) => {
    // var a, b: Integer; c: string;
    p.expect("var");
    while (p.peek().kind === "ident" && !["function", "procedure", "begin", "const", "type"].includes(p.peek().value)) {
      const names = [p.ident()];
      while (p.match(",")) names.push(p.ident());
      p.expect(":");
      const ty = parseType(p);
      p.match(";");
      for (const n of names) into.push({ kind: "let", name: n, type: ty, mutable: true });
    }
  };

  while (!p.eof()) {
    const t = p.peek();
    if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
    if (p.match(";") || p.match(".")) continue;
    const v = t.value;
    if (v === "program" || v === "unit") {
      p.next();
      const nm = p.ident(); p.match(";");
      t1(losses, "delphi/program", `${v} ${nm} wrapper dropped`);
      continue;
    }
    if (v === "uses") {
      p.next();
      const names: string[] = [];
      while (!p.is(";") && !p.eof()) { const tk = p.next(); if (tk.kind === "ident") names.push(tk.value); }
      p.match(";");
      decls.push({ kind: "import", source: names.join(", ") });
      continue;
    }
    if (v === "function" || v === "procedure") {
      p.next();
      const fname = p.ident();
      const params: Param[] = [];
      if (p.is("(")) {
        p.next();
        if (!p.is(")")) {
          for (;;) {
            if (["var", "const", "out"].includes(p.peek().value)) p.next();
            const names = [p.ident()];
            while (p.match(",")) names.push(p.ident());
            p.expect(":");
            const ty = parseType(p);
            for (const n of names) params.push({ name: n, type: ty });
            if (!p.match(";")) break;
          }
        }
        p.expect(")");
      }
      let ret: Type | undefined;
      if (p.match(":")) ret = parseType(p);
      p.match(";");
      const pre: Stmt[] = [];
      if (p.is("var")) varSection(pre);
      p.expect("begin");
      const body = [...pre, ...stmtList(["end"])];
      p.expect("end"); p.match(";");
      decls.push({ kind: "fn", name: fname, params, ret, body });
      continue;
    }
    if (v === "const") {
      p.next();
      while (p.peek().kind === "ident" && !["function", "procedure", "begin", "var", "type"].includes(p.peek().value)) {
        const nm = p.ident();
        let ty: Type | undefined;
        if (p.match(":")) ty = parseType(p);
        p.expect("=");
        const value = p.parseExpr();
        p.match(";");
        decls.push({ kind: "const", name: nm, type: ty, value });
      }
      continue;
    }
    if (v === "type") {
      p.next();
      while (p.peek().kind === "ident" && !["function", "procedure", "begin", "var", "const"].includes(p.peek().value)) {
        const nm = p.ident();
        p.expect("=");
        if (p.match("record")) {
          const fields: { name: string; type?: Type }[] = [];
          while (!p.is("end") && !p.eof()) {
            const names = [p.ident()];
            while (p.match(",")) names.push(p.ident());
            p.expect(":");
            const ty = parseType(p);
            p.match(";");
            for (const n of names) fields.push({ name: n, type: ty });
          }
          p.expect("end"); p.match(";");
          decls.push({ kind: "struct", name: nm, fields });
        } else {
          const ty = parseType(p);
          p.match(";");
          decls.push({ kind: "alias", name: nm, type: ty });
        }
      }
      continue;
    }
    if (v === "var") {
      const ss: Stmt[] = [];
      varSection(ss);
      decls.push({ kind: "fn", name: "_main", params: [], body: ss });
      continue;
    }
    if (v === "begin") {
      p.next();
      const body = stmtList(["end"]);
      p.expect("end"); p.match("."); p.match(";");
      const last = decls[decls.length - 1];
      if (last?.kind === "fn" && last.name === "_main") last.body.push(...body);
      else decls.push({ kind: "fn", name: "_main", params: [], body });
      continue;
    }
    if (v === "end") { p.next(); continue; }
    const s = dStmt();
    if (s) {
      const last = decls[decls.length - 1];
      if (last?.kind === "fn" && last.name === "_main") last.body.push(s);
      else decls.push({ kind: "fn", name: "_main", params: [], body: [s] });
    }
  }
  const module = renameCalls({ decls },
    { WriteLn: "print", Writeln: "print", writeln: "print", Write: "print", Length: "len" }) as Module;
  return { module, losses };
}
function delphiEmit(moduleIn: Module): { code: string; losses: Losses } {
  const module = prepModule(moduleIn);
  const losses = new Losses();
  emitGate(module, "delphi", losses, { lambda: false, enum: true, alias: true, struct: true });
  const types = { int: "Integer", float: "Double", bool: "Boolean", string: "string", void: "void", any: "Variant" };
  const ty = (t?: Type) => typeStr(t, types, "array of {of}");
  const expr = (e: Expr): string => exprStr(e, {
    calls: { print: "WriteLn", len: "Length" },
    nullLit: "nil", trueLit: "True", falseLit: "False",
    op: { "&&": "and", "||": "or", "!=": "<>", "!": "not " },
    interp: (parts, self) => parts.map((pt) =>
      typeof pt === "string" ? (pt ? `'${pt.replace(/'/g, "''")}'` : null) : self(pt))
      .filter(Boolean).join(" + ") || "''",
    mapLit: () => { t2(losses, "delphi/map", "map literal has no Delphi subset form"); return "nil"; },
    lambda: () => "nil",
  }).replace(/"([^"]*)"/g, (_m, c: string) => `'${c}'`);
  const stmts = (ss: Stmt[]): string => ss.map(stmt).join("\n");
  function stmt(s: Stmt): string {
    switch (s.kind) {
      case "let": return `var ${s.name}${s.type ? `: ${ty(s.type)}` : ""}${s.init ? ` := ${expr(s.init)}` : ""};`;
      case "assign": return s.op === "="
        ? `${expr(s.target)} := ${expr(s.value)};`
        : `${expr(s.target)} := ${expr(s.target)} ${s.op[0]} ${expr(s.value)};`;
      case "return": return s.value ? `Result := ${expr(s.value)}; Exit;` : "Exit;";
      case "expr": return `${expr(s.expr)};`;
      case "if": return `if ${expr(s.cond)} then\nbegin\n${indent(stmts(s.then))}\nend${s.else ? `\nelse\nbegin\n${indent(stmts(s.else))}\nend` : ""};`;
      case "while": return `while ${expr(s.cond)} do\nbegin\n${indent(stmts(s.body))}\nend;`;
      case "forRange": return `for ${s.name} := ${expr(s.from)} to ${s.inclusive ? expr(s.to) : `${expr(s.to)} - 1`} do\nbegin\n${indent(stmts(s.body))}\nend;`;
      case "forEach": return `for ${s.name} in ${expr(s.iter)} do\nbegin\n${indent(stmts(s.body))}\nend;`;
      case "forC": {
        t1(losses, "delphi/forC", "C-style for bridged to while");
        return `${s.init ? stmt(s.init) + "\n" : ""}while ${s.cond ? expr(s.cond) : "True"} do\nbegin\n${indent(stmts(s.body))}${s.step ? "\n" + indent(stmt(s.step)) : ""}\nend;`;
      }
      case "break": return "Break;";
      case "continue": return "Continue;";
      case "comment": return `// ${s.text}`;
      case "native": return `// slop T2 native ${s.lang}`;
    }
  }
  const out: string[] = ["program Main;"];
  let mainBody: Stmt[] = [];
  for (const d of module.decls) {
    switch (d.kind) {
      case "fn":
        if (d.name === "_main") { mainBody = [...mainBody, ...d.body]; break; }
        out.push(`${d.ret && d.ret.kind !== "void" ? "function" : "procedure"} ${d.name}` +
          `(${d.params.map((x) => `${x.name}: ${ty(x.type)}`).join("; ")})` +
          `${d.ret && d.ret.kind !== "void" ? `: ${ty(d.ret)}` : ""};\nbegin\n${indent(stmts(d.body))}\nend;`);
        break;
      case "struct":
        out.push(`type\n  ${d.name} = record\n${d.fields.map((f) => `    ${f.name}: ${ty(f.type)};`).join("\n")}\n  end;`);
        break;
      case "enum":
        out.push(`type\n  ${d.name} = (${d.variants.join(", ")});`);
        break;
      case "const": out.push(`const ${d.name}${d.type ? `: ${ty(d.type)}` : ""} = ${expr(d.value)};`); break;
      case "import": out.push(`uses ${d.source};`); break;
      case "alias": out.push(`type ${d.name} = ${ty(d.type)};`); break;
      case "comment": out.push(`// ${d.text}`); break;
      case "doc": out.push(`// doc`); break;
      case "native": out.push(`// slop T2 native ${d.lang}`); break;
    }
  }
  out.push(`begin\n${indent(stmts(mainBody))}\nend.`);
  return { code: out.join("\n\n") + "\n", losses };
}
export const delphi = definePreset({
  schema: "slop.preset/1", id: "lang/delphi", name: "Delphi", extensions: ["dpr"],
  semantics: sem({ division: "float", null: "nil", string: "utf16", memory: "manual" }),
  lift: guarded("delphi", delphiCfg.t2, delphiLift), emit: delphiEmit,
});

// =============================================================== BESPOKE: ABAP
const ABAP_T2: [RegExp, string, string][] = [
    [/\bSELECT\b[\s\S]*?\bFROM\b/i, "select", "Open SQL SELECT is native-only"],
    [/\bCLASS\b[\s\S]*?\bDEFINITION\b/i, "class", "ABAP Objects classes are native-only in subset (FORM/top-level only)"],
    [/\bCALL\s+FUNCTION\b|\bCALL\s+METHOD\b/i, "call-function", "CALL FUNCTION/METHOD (RFC) is native-only"],
    [/\bCHECK\b|\bEXIT\b/, "check", "CHECK/EXIT flow control is native-only in subset"],
    [/\bTRY\b|\bCATCH\b|\bRAISE\b/i, "exception", "exceptions are native-only"],
    [/\bFIELD-SYMBOLS\b|\bASSIGN\b.*\bTO\b/i, "field-symbol", "field-symbols are native-only"],
];
function abapLift(source: string): { module: Module; losses: Losses } {
  const losses = new Losses();
  scanT2(source, "abap", losses, ABAP_T2);
  // normalise outside strings: comments, 'strings', word operators, stmt .
  let src = source
    .replace(/^\*.*$/gm, "")
    .replace(/"[^"\n]*$/gm, "")
    .replace(/'((?:[^']|'')*)'/g, (_m, c: string) => JSON.stringify(c.replace(/''/g, "'")));
  src = src.replace(/"([^"]*)"|([^"]+)/g, (_m, str: string | undefined, code: string | undefined) => {
    if (str !== undefined) return JSON.stringify(str);
    return code!
      .replace(/\bEQ\b/gi, "==").replace(/\bNE\b/gi, "!=")
      .replace(/\bLT\b/gi, "<").replace(/\bGT\b/gi, ">")
      .replace(/\bLE\b/gi, "<=").replace(/\bGE\b/gi, ">=")
      .replace(/\bDIV\b/gi, "/").replace(/\bMOD\b/gi, "%")
      .replace(/&&/g, "+")
      .replace(/\.(?=\s|$)/g, ";");
  });
  const p = new Parser(lex(src), "ABAP");
  p.keywords = { abap_true: { kind: "bool", value: true },
    abap_false: { kind: "bool", value: false } };
  p.opMap = { AND: "&&", OR: "||", and: "&&", or: "||", NOT: "!", not: "!" };
  const KW = new Set(["report", "program", "data", "constants", "types", "if", "elseif",
    "else", "endif", "while", "endwhile", "do", "times", "enddo", "loop", "at", "into",
    "endloop", "form", "using", "changing", "endform", "perform", "write", "add", "to",
    "subtract", "from", "multiply", "divide", "by", "type", "value", "return", "begin",
    "of", "end", "table", "initial", "is", "not", "and", "or"]);
  for (const t of p.toks)
    if (t.kind === "ident" && KW.has(t.value.toLowerCase())) t.value = t.value.toLowerCase();
  const decls: Decl[] = [];
  const known = new Set<string>();
  const endStmt = () => { p.match(";"); };

  function stmtList(stops: string[]): Stmt[] {
    const out: Stmt[] = [];
    while (!p.eof() && !stops.includes(p.peek().value)) {
      const s = aStmt();
      if (s) out.push(s);
    }
    return out;
  }
  function aStmt(): Stmt | null {
    const t = p.peek();
    if (t.kind === "comment") { p.next(); return { kind: "comment", text: t.value }; }
    if (p.match(";")) return null;
    const v = t.value;
    if (v === "if") {
      p.next();
      const cond = p.parseExpr(); endStmt();
      const then = stmtList(["elseif", "else", "endif"]);
      let els: Stmt[] | undefined;
      if (p.is("elseif")) {
        p.toks[p.pos] = { ...p.peek(), value: "if" };
        els = [aStmt()!];
        return { kind: "if", cond, then, else: els };
      }
      if (p.match("else")) { endStmt(); els = stmtList(["endif"]); }
      p.expect("endif"); endStmt();
      return { kind: "if", cond, then, else: els };
    }
    if (v === "while") {
      p.next();
      const cond = p.parseExpr(); endStmt();
      const body = stmtList(["endwhile"]);
      p.expect("endwhile"); endStmt();
      return { kind: "while", cond, body };
    }
    if (v === "do") {
      p.next();
      if (p.is(";")) {
        endStmt();
        const body = stmtList(["enddo"]);
        p.expect("enddo"); endStmt();
        return { kind: "while", cond: { kind: "bool", value: true }, body };
      }
      const n = p.parseExpr();
      p.expect("times"); endStmt();
      const body = stmtList(["enddo"]);
      p.expect("enddo"); endStmt();
      return { kind: "forRange", name: "_i", from: { kind: "int", value: 0 }, to: n, body };
    }
    if (v === "loop") {
      p.next(); p.expect("at");
      const iter = p.parseExpr();
      p.expect("into");
      const nm = p.ident(); endStmt();
      const body = stmtList(["endloop"]);
      p.expect("endloop"); endStmt();
      return { kind: "forEach", name: nm, iter, body };
    }
    if (v === "write") {
      p.next();
      p.match(":"); p.match("/");
      const e = p.parseExpr(); endStmt();
      return { kind: "expr", expr: callN("print", [e]) };
    }
    if (v === "perform") {
      p.next();
      const fname = p.ident();
      const args: Expr[] = [];
      if (p.match("using") || p.match("changing")) {
        while (!p.is(";") && !p.eof()) args.push(p.parseExpr());
      }
      endStmt();
      return { kind: "expr", expr: { kind: "call", callee: name(fname), args } };
    }
    if (v === "add" || v === "subtract" || v === "multiply" || v === "divide") {
      p.next();
      const val = p.parseExpr();
      p.next(); // TO/FROM/BY
      const target = p.parseExpr(); endStmt();
      const op = v === "add" ? "+=" : v === "subtract" ? "-=" : v === "multiply" ? "*=" : "/=";
      return { kind: "assign", target, op, value: val };
    }
    if (v === "return") { p.next(); endStmt(); return { kind: "return" }; }
    if (v === "data" || v === "constants") {
      p.next();
      const out: Stmt[] = [];
      const one = () => {
        const nm = p.ident();
        let ty: Type | undefined;
        if (p.match("type")) {
          if (p.is("table")) { p.next(); p.match("of"); ty = T.array(parseType(p)); }
          else ty = parseType(p);
        }
        let init: Expr | undefined;
        if (p.match("value")) init = p.parseExpr();
        known.add(nm);
        out.push({ kind: "let", name: nm, type: ty, mutable: v === "data", init });
      };
      if (p.match(":")) { one(); while (p.match(",")) one(); }
      else one();
      endStmt();
      return out.length === 1 ? out[0]! : { kind: "expr", expr: callN("__seq", []) };
    }
    const e = p.parseExpr();
    if (["=", "+=", "-=", "*=", "/="].includes(p.peek().value)) {
      const op = p.next().value;
      const value = p.parseExpr(); endStmt();
      if (e.kind === "name" && !known.has(e.name) && op === "=") {
        known.add(e.name);
        return { kind: "let", name: e.name, mutable: true, init: value };
      }
      return { kind: "assign", target: e, op, value };
    }
    endStmt();
    return { kind: "expr", expr: e };
  }

  while (!p.eof()) {
    const v = p.peek().value;
    if (p.peek().kind === "comment") {
      decls.push({ kind: "comment", text: p.next().value }); continue;
    }
    if (v === "report" || v === "program") {
      p.next(); p.ident(); endStmt();
      t1(losses, "abap/report", "REPORT header dropped");
      continue;
    }
    if (v === "form") {
      p.next();
      const fname = p.ident();
      const params: Param[] = [];
      while (p.is("using") || p.is("changing")) {
        p.next();
        while (p.peek().kind === "ident" && !["using", "changing"].includes(p.peek().value) && !p.is(";")) {
          const nm = p.next().value;
          let ty: Type | undefined;
          if (p.match("type")) ty = parseType(p);
          params.push({ name: nm, type: ty });
        }
      }
      endStmt();
      const body = stmtList(["endform"]);
      p.expect("endform"); endStmt();
      decls.push({ kind: "fn", name: fname, params, body });
      continue;
    }
    if (v === "constants") {
      const s = aStmt();
      if (s?.kind === "let" && s.init)
        decls.push({ kind: "const", name: s.name, type: s.type, value: s.init });
      continue;
    }
    if (v === "types") {
      // TYPES: BEGIN OF s, f TYPE i, END OF s.
      p.next(); p.match(":");
      if (p.match("begin")) {
        p.expect("of");
        const sname = p.ident(); p.match(",");
        const fields: { name: string; type?: Type }[] = [];
        while (!p.is("end") && !p.eof()) {
          const fn2 = p.ident();
          p.expect("type");
          fields.push({ name: fn2, type: parseType(p) });
          p.match(",");
        }
        p.expect("end"); p.expect("of"); p.ident(); endStmt();
        decls.push({ kind: "struct", name: sname, fields });
        continue;
      }
      t2(losses, "abap/types", "TYPES alias form outside subset");
      while (!p.is(";") && !p.eof()) p.next();
      endStmt();
      continue;
    }
    const s = aStmt();
    if (s) {
      const last = decls[decls.length - 1];
      if (last?.kind === "fn" && last.name === "_main") last.body.push(s);
      else decls.push({ kind: "fn", name: "_main", params: [], body: [s] });
    }
  }
  return { module: { decls }, losses };
}
function abapEmit(moduleIn: Module): { code: string; losses: Losses } {
  const module = prepModule(moduleIn);
  const losses = new Losses();
  emitGate(module, "abap", losses, { lambda: false, struct: true, enum: false, alias: false });
  t1(losses, "abap/form", "fns emitted as FORM subroutines; expr-position calls use functional syntax");
  const types = { int: "i", float: "f", bool: "abap_bool", string: "string", void: "i", any: "string" };
  const ty = (t?: Type): string => t?.kind === "array" ? `TABLE OF ${ty(t.of)}` : typeStr(t, types);
  const expr = (e: Expr): string => exprStr(e, {
    calls: { print: "WRITE", len: "strlen" },
    nullLit: "''", trueLit: "abap_true", falseLit: "abap_false",
    op: { "&&": "AND", "||": "OR", "!=": "<>", "!": "NOT " },
    interp: (parts, self) => parts.map((pt) =>
      typeof pt === "string" ? (pt ? `'${pt}'` : null) : self(pt)).filter(Boolean).join(" && ") || "''",
    mapLit: () => { t2(losses, "abap/map", "map literal has no ABAP subset form"); return "''"; },
    lambda: () => "''",
  }).replace(/"([^"]*)"/g, (_m, c: string) => `'${c}'`);
  const stmts = (ss: Stmt[]): string => ss.map(stmt).join("\n");
  function stmt(s: Stmt): string {
    switch (s.kind) {
      case "let": return `DATA ${s.name} TYPE ${ty(s.type)}${s.init ? ` VALUE ${expr(s.init)}` : ""}.`;
      case "assign": return s.op === "="
        ? `${expr(s.target)} = ${expr(s.value)}.`
        : `${expr(s.target)} = ${expr(s.target)} ${s.op[0]} ${expr(s.value)}.`;
      case "return": return s.value
        ? `result = ${expr(s.value)}.\nRETURN.` : "RETURN.";
      case "expr":
        if (s.expr.kind === "call" && flattenName(s.expr.callee) === "print")
          return `WRITE ${s.expr.args.map(expr).join(", ")}.`;
        return `${expr(s.expr)}.`;
      case "if": return `IF ${expr(s.cond)}.\n${indent(stmts(s.then))}${s.else ? `\nELSE.\n${indent(stmts(s.else))}` : ""}\nENDIF.`;
      case "while": return `WHILE ${expr(s.cond)}.\n${indent(stmts(s.body))}\nENDWHILE.`;
      case "forRange": return `DATA ${s.name} TYPE i VALUE ${expr(s.from)}.\nWHILE ${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to)}.\n${indent(stmts(s.body))}\n  ${s.name} = ${s.name} + 1.\nENDWHILE.`;
      case "forEach": return `DATA ${s.name} TYPE string.\nLOOP AT ${expr(s.iter)} INTO ${s.name}.\n${indent(stmts(s.body))}\nENDLOOP.`;
      case "forC": return `${s.init ? stmt(s.init) + "\n" : ""}WHILE ${s.cond ? expr(s.cond) : "abap_true"}.\n${indent(stmts(s.body))}${s.step ? "\n" + indent(stmt(s.step)) : ""}\nENDWHILE.`;
      case "break": return "EXIT.";
      case "continue": return "CONTINUE.";
      case "comment": return `" ${s.text}`;
      case "native": return `" slop T2 native ${s.lang}`;
    }
  }
  const out: string[] = ["REPORT main."];
  for (const d of module.decls) {
    switch (d.kind) {
      case "fn":
        if (d.name === "_main") out.push(stmts(d.body));
        else out.push(`FORM ${d.name}${d.params.length ? " USING " + d.params.map((x) => x.name).join(" ") : ""}.\n${indent(stmts(d.body))}\nENDFORM.`);
        break;
      case "struct":
        out.push(`TYPES: BEGIN OF ${d.name},\n${d.fields.map((f) => `  ${f.name} TYPE ${ty(f.type)},`).join("\n")}\nEND OF ${d.name}.`);
        break;
      case "const": out.push(`CONSTANTS ${d.name} TYPE ${ty(d.type)} VALUE ${expr(d.value)}.`); break;
      case "import": out.push(`" slop: import ${d.source}`); break;
      case "comment": out.push(`" ${d.text}`); break;
      default: out.push(`" slop T2 ${d.kind}`); break;
    }
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}
export const abap = definePreset({
  schema: "slop.preset/1", id: "lang/abap", name: "ABAP", extensions: ["abap"],
  semantics: sem({ intOverflow: "panic", division: "float", truthiness: "c-like",
    null: "none", string: "utf16" }),
  lift: guarded("abap", ABAP_T2, abapLift), emit: abapEmit,
});

// ================================================================ BESPOKE: SML
const SML_T2: [RegExp, string, string][] = [
    [/\bstructure\b|\bsignature\b|\bfunctor\b/, "module", "structures/signatures/functors are native-only"],
    [/\bcase\b[\s\S]*?\bof\b/, "case", "case pattern matching is native-only in subset"],
    [/\bref\b|:=|!/, "ref", "refs/mutation are native-only"],
    [/\bexception\b|\braise\b|\bhandle\b/, "exception", "exceptions are native-only"],
    [/::|@/, "list", "cons/append list operators are native-only in subset"],
    [/\|\s*\w+/, "clauses", "multiple fun clauses (pattern matching) are native-only"],
];
function smlLift(source: string): { module: Module; losses: Losses } {
  const losses = new Losses();
  scanT2(source, "sml", losses, SML_T2);
  const src = source.replace(/\(\*[\s\S]*?\*\)/g, "");
  const p = new Parser(lex(src), "Standard ML");
  p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false } };
  const decls: Decl[] = [];

  // Pratt expression parser with juxtaposition application
  const BIN: Record<string, [number, string]> = {
    orelse: [1, "||"], andalso: [2, "&&"], "=": [3, "=="], "<>": [3, "!="],
    "<": [3, "<"], "<=": [3, "<="], ">": [3, ">"], ">=": [3, ">="],
    "^": [4, "+"], "+": [4, "+"], "-": [4, "-"],
    "*": [5, "*"], div: [5, "/"], mod: [5, "%"], "/": [5, "/"],
  };
  function atom(): Expr {
    const t = p.peek();
    if (t.value === "if") {
      p.next();
      const cond = expr(0);
      p.expect("then");
      const then = expr(0);
      p.expect("else");
      const els = expr(0);
      t1(losses, "sml/if-expr", "if-expression encoded as immediately-called lambda");
      return { kind: "call", callee: { kind: "lambda", params: [], body: [
        { kind: "if", cond, then: [{ kind: "return", value: then }],
          else: [{ kind: "return", value: els }] }] }, args: [] };
    }
    if (t.value === "let") {
      p.next();
      const lets: Stmt[] = [];
      while (p.is("val")) {
        p.next();
        const nm = p.ident();
        if (p.match(":")) parseType(p);
        p.expect("=");
        lets.push({ kind: "let", name: nm, mutable: false, init: expr(0) });
      }
      p.expect("in");
      const bodyE = expr(0);
      p.expect("end");
      t1(losses, "sml/let-expr", "let-expression encoded as immediately-called lambda");
      return { kind: "call", callee: { kind: "lambda", params: [],
        body: [...lets, { kind: "return", value: bodyE }] }, args: [] };
    }
    if (t.value === "fn") {
      p.next();
      const params: Param[] = [];
      while (p.peek().kind === "ident" && p.peek().value !== "=>")
        params.push({ name: p.next().value });
      p.expect("=>");
      return { kind: "lambda", params, body: expr(0) };
    }
    if (t.value === "(") {
      p.next();
      if (p.match(")")) return { kind: "null" };
      const first = expr(0);
      if (p.is(";")) { // sequence (a; b) -> last, earlier as expr stmts via lambda
        const seq: Stmt[] = [{ kind: "expr", expr: first }];
        while (p.match(";")) {
          const e = expr(0);
          if (p.is(")")) seq.push({ kind: "return", value: e });
          else seq.push({ kind: "expr", expr: e });
        }
        p.expect(")");
        return { kind: "call", callee: { kind: "lambda", params: [], body: seq }, args: [] };
      }
      p.expect(")");
      return first;
    }
    if (t.value === "[") {
      p.next();
      const items: Expr[] = [];
      if (!p.is("]")) { do { items.push(expr(0)); } while (p.match(",")); }
      p.expect("]");
      return { kind: "array", items };
    }
    if (t.value === "~") { p.next(); return { kind: "unary", op: "-", expr: atom() }; }
    if (t.value === "not") { p.next(); return { kind: "unary", op: "!", expr: atom() }; }
    const tk = p.next();
    if (tk.kind === "num")
      return /[.eE]/.test(tk.value) ? { kind: "float", value: parseFloat(tk.value) }
        : { kind: "int", value: parseInt(tk.value) };
    if (tk.kind === "str") return { kind: "string", value: tk.value };
    if (tk.kind === "ident") {
      if (tk.value in p.keywords) return p.keywords[tk.value]!;
      let nm = tk.value;
      while (p.is(".") && p.peek(1).kind === "ident") { p.next(); nm += "." + p.next().value; }
      if (nm === "print") return name("print");
      if (nm === "String.size" || nm === "List.length") return name("len");
      if (nm === "Int.toString" || nm === "Real.toString") return name("str");
      return name(nm);
    }
    throw new Error(`Standard ML: unexpected "${tk.value}" line ${tk.span.line}`);
  }
  function expr(minPrec: number): Expr {
    let l = atom();
    // juxtaposition application (tightest)
    for (;;) {
      const t = p.peek();
      const startsAtom = t.kind === "num" || t.kind === "str" ||
        t.value === "(" || t.value === "[" ||
        (t.kind === "ident" && !(t.value in BIN) &&
          !["then", "else", "in", "end", "val", "fun", "datatype", "type", "let", "fn", "if"].includes(t.value));
      if (!startsAtom) break;
      const arg = atom();
      l = l.kind === "call" ? { ...l, args: [...l.args, arg] }
        : { kind: "call", callee: l, args: [arg] };
    }
    for (;;) {
      const t = p.peek();
      const info = BIN[t.value];
      if (!info || info[0] < minPrec) return l;
      p.next();
      const r = expr(info[0] + 1);
      l = { kind: "binary", op: info[1], left: l, right: r };
    }
  }
  /** Tail expression -> stmts (unwrap if/let lambda encodings). */
  const tail = (e: Expr): Stmt[] => {
    if (e.kind === "call" && e.callee.kind === "lambda" && Array.isArray(e.callee.body) &&
        e.args.length === 0)
      return e.callee.body;
    return [{ kind: "return", value: e }];
  };

  while (!p.eof()) {
    if (p.match(";")) continue;
    const v = p.peek().value;
    if (v === "fun") {
      p.next();
      const fname = p.ident();
      const params: Param[] = [];
      while (!p.is("=") && !p.is(":") && !p.eof()) {
        if (p.match("(")) {
          const nm = p.ident();
          p.expect(":");
          params.push({ name: nm, type: parseType(p) });
          p.expect(")");
        } else if (p.peek().kind === "ident") params.push({ name: p.next().value });
        else break;
      }
      let ret: Type | undefined;
      if (p.match(":")) ret = parseType(p);
      p.expect("=");
      decls.push({ kind: "fn", name: fname, params, ret, body: tail(expr(0)) });
      continue;
    }
    if (v === "val") {
      p.next();
      const nm = p.ident();
      let ty: Type | undefined;
      if (p.match(":")) ty = parseType(p);
      p.expect("=");
      const value = expr(0);
      if (value.kind === "lambda")
        decls.push({ kind: "fn", name: nm, params: value.params,
          body: Array.isArray(value.body) ? value.body : [{ kind: "return", value: value.body }] });
      else decls.push({ kind: "const", name: nm, type: ty, value });
      continue;
    }
    if (v === "datatype") {
      p.next();
      const ename = p.ident();
      p.expect("=");
      const variants: string[] = [];
      for (;;) {
        variants.push(p.ident());
        if (p.is("of")) { p.next(); parseType(p);
          t1(losses, "sml/datatype-payload", "datatype payload types dropped"); }
        if (!p.match("|")) break;
      }
      decls.push({ kind: "enum", name: ename, variants });
      continue;
    }
    if (v === "type") {
      p.next();
      const aname = p.ident();
      p.expect("=");
      decls.push({ kind: "alias", name: aname, type: parseType(p) });
      continue;
    }
    // top-level expression
    const e = expr(0);
    const last = decls[decls.length - 1];
    const s: Stmt = { kind: "expr", expr: e };
    if (last?.kind === "fn" && last.name === "_main") last.body.push(s);
    else decls.push({ kind: "fn", name: "_main", params: [], body: [s] });
  }
  return { module: { decls }, losses };
}
function smlEmit(module: Module): { code: string; losses: Losses } {
  const losses = new Losses();
  emitGate(module, "sml", losses, { struct: false, enum: true, alias: true,
    loops: false, assign: false, map: false });
  const types = { int: "int", float: "real", bool: "bool", string: "string", void: "unit", any: "int" };
  const ty = (t?: Type) => typeStr(t, types, "{of} list");
  const expr = (e: Expr): string => {
    switch (e.kind) {
      case "int": case "float": return String(e.value).replace(/^-/, "~");
      case "bool": return e.value ? "true" : "false";
      case "string": return JSON.stringify(e.value);
      case "null": return "()";
      case "name": return e.name;
      case "interp":
        return e.parts.map((pt) => typeof pt === "string"
          ? JSON.stringify(pt) : `(Int.toString (${expr(pt)}))`).join(" ^ ");
      case "array": return `[${e.items.map(expr).join(", ")}]`;
      case "map": return "[]";
      case "binary": {
        const op = e.op === "==" ? "=" : e.op === "!=" ? "<>" : e.op === "&&" ? "andalso"
          : e.op === "||" ? "orelse" : e.op === "/" ? "div" : e.op;
        return `(${expr(e.left)} ${op} ${expr(e.right)})`;
      }
      case "unary": return e.op === "!" ? `(not (${expr(e.expr)}))` : `(~(${expr(e.expr)}))`;
      case "call": {
        const flat = flattenName(e.callee);
        if (flat === "print") {
          const a = e.args[0];
          return a?.kind === "string" ? `print ${expr(a)}`
            : `print (Int.toString (${a ? expr(a) : "0"}) ^ "\\n")`;
        }
        if (flat === "len") return `String.size (${e.args.map(expr).join(" ")})`;
        if (e.callee.kind === "lambda" && Array.isArray(e.callee.body))
          return bodyExpr(e.callee.body);
        return `${flat ?? `(${expr(e.callee)})`} ${e.args.map((a) => `(${expr(a)})`).join(" ")}`;
      }
      case "member": return expr(e.object);
      case "index": return `List.nth (${expr(e.object)}, ${expr(e.index)})`;
      case "lambda":
        return `(fn ${e.params.map((x) => x.name).join(" ") || "()"} => ${
          Array.isArray(e.body) ? bodyExpr(e.body) : expr(e.body)})`;
      case "await": return expr(e.expr);
      case "native": return `(* slop T2 native ${e.lang} *)`;
    }
  };
  function bodyExpr(ss: Stmt[]): string {
    if (!ss.length) return "()";
    const [first, ...rest] = ss;
    switch (first!.kind) {
      case "let":
        return `let val ${first.name}${first.type ? ` : ${ty(first.type)}` : ""} = ${first.init ? expr(first.init) : "()"} in ${bodyExpr(rest)} end`;
      case "return": return first.value ? expr(first.value) : "()";
      case "if": {
        const then = bodyExpr(first.then);
        const els = first.else ? bodyExpr(first.else) : "()";
        const core = `if ${expr(first.cond)} then ${then} else ${els}`;
        return rest.length ? `(${core}; ${bodyExpr(rest)})` : core;
      }
      case "expr": return rest.length ? `(${expr(first.expr)}; ${bodyExpr(rest)})` : expr(first.expr);
      case "comment": return bodyExpr(rest);
      default: {
        const core = `(* slop T2 ${first.kind} *) ()`;
        return rest.length ? `(${core}; ${bodyExpr(rest)})` : core;
      }
    }
  }
  const out: string[] = [];
  for (const d of module.decls) {
    switch (d.kind) {
      case "fn":
        if (d.name === "_main") out.push(bodyExpr(d.body.map((s) =>
          s.kind === "return" ? { kind: "expr", expr: s.value ?? { kind: "null" } } as Stmt : s)));
        else out.push(`fun ${d.name}${d.params.length ? " " + d.params.map((x) =>
          x.type ? `(${x.name} : ${ty(x.type)})` : x.name).join(" ") : " ()"}` +
          `${d.ret && d.ret.kind !== "void" ? ` : ${ty(d.ret)}` : ""} =\n  ${bodyExpr(d.body)}`);
        break;
      case "const": out.push(`val ${d.name} = ${expr(d.value)}`); break;
      case "enum": out.push(`datatype ${d.name} = ${d.variants.join(" | ")}`); break;
      case "alias": out.push(`type ${d.name} = ${ty(d.type)}`); break;
      case "import": out.push(`(* slop: import ${d.source} *)`); break;
      case "comment": out.push(`(* ${d.text} *)`); break;
      default: out.push(`(* slop T2 ${d.kind} *)`); break;
    }
  }
  return { code: out.join("\n\n") + "\n", losses };
}
export const sml = definePreset({
  schema: "slop.preset/1", id: "lang/sml", name: "Standard ML", extensions: ["sml"],
  semantics: sem({ intOverflow: "panic", division: "floor", null: "option", string: "bytes" }),
  lift: guarded("sml", SML_T2, smlLift), emit: smlEmit,
});

// ================================================================ BESPOKE: TCL
// Command-word subset: proc/set/puts/if/while/for/foreach/return/incr/expr,
// $var and [cmd] substitution, "quoted $interp". upvar/eval/subst/array
// vars/namespaces/OO T2.
type TclWord = { kind: "brace" | "quote" | "bare"; text: string };
function tclCommands(src: string): TclWord[][] {
  const cmds: TclWord[][] = [];
  let i = 0;
  const skipSep = () => {
    for (;;) {
      while (i < src.length && /[ \t\r]/.test(src[i]!)) i++;
      if (src[i] === "#") { while (i < src.length && src[i] !== "\n") i++; continue; }
      if (src[i] === "\n" || src[i] === ";") { i++; continue; }
      return;
    }
  };
  while (i < src.length) {
    skipSep();
    if (i >= src.length) break;
    const words: TclWord[] = [];
    for (;;) {
      while (i < src.length && /[ \t\r]/.test(src[i]!)) i++;
      if (i >= src.length || src[i] === "\n" || src[i] === ";") break;
      const c = src[i]!;
      if (c === "{") {
        i++;
        let depth = 1, text = "";
        while (i < src.length && depth > 0) {
          if (src[i] === "{") depth++;
          if (src[i] === "}") { depth--; if (depth === 0) { i++; break; } }
          text += src[i++];
        }
        words.push({ kind: "brace", text });
      } else if (c === '"') {
        i++;
        let text = "";
        while (i < src.length && src[i] !== '"') {
          if (src[i] === "\\") { text += src[i] + src[i + 1]; i += 2; continue; }
          if (src[i] === "[") { // keep bracket subst verbatim inside
            let d = 0;
            while (i < src.length) {
              if (src[i] === "[") d++;
              if (src[i] === "]") { d--; text += src[i++]; if (!d) break; continue; }
              text += src[i++];
            }
            continue;
          }
          text += src[i++];
        }
        i++;
        words.push({ kind: "quote", text });
      } else {
        let text = "";
        while (i < src.length && !/[\s;]/.test(src[i]!)) {
          if (src[i] === "[") {
            let d = 0;
            while (i < src.length) {
              if (src[i] === "[") d++;
              if (src[i] === "]") { d--; text += src[i++]; if (!d) break; continue; }
              text += src[i++];
            }
            continue;
          }
          text += src[i++];
        }
        words.push({ kind: "bare", text });
      }
    }
    if (words.length) cmds.push(words);
  }
  return cmds;
}
const TCL_T2: [RegExp, string, string][] = [
    [/\bupvar\b|\buplevel\b|\beval\b|\bsubst\b/, "eval", "upvar/uplevel/eval/subst are native-only"],
    [/\$\w+\(/, "array", "array variables $a(k) are native-only"],
    [/\bnamespace\b|\boo::|\bclass\b/, "namespace", "namespaces/TclOO are native-only"],
    [/\bcatch\b|\btry\b|\berror\b/, "exception", "catch/try/error are native-only"],
    [/\bafter\b|\bvwait\b|\bfileevent\b/, "event", "event loop (after/vwait) is native-only"],
];
function tclLift(source: string): { module: Module; losses: Losses } {
  const losses = new Losses();
  scanT2(source, "tcl", losses, TCL_T2);
  const decls: Decl[] = [];
  const known = new Set<string>();

  const exprFromBraced = (text: string): Expr => {
    const cleaned = text.replace(/\$\{(\w+)\}/g, "$1").replace(/\$(\w+)/g, "$1");
    const p = new Parser(lex(cleaned), "Tcl");
    p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false } };
    p.opMap = { "eq": "==", "ne": "!=" };
    return p.parseExpr();
  };
  const wordExpr = (w: TclWord): Expr => {
    if (w.kind === "brace") return { kind: "string", value: w.text };
    const text = w.text;
    if (/^\[.*\]$/.test(text)) {
      const inner = tclCommands(text.slice(1, -1));
      const cmd = inner[0];
      if (cmd) return commandExpr(cmd);
      return { kind: "null" };
    }
    if (/^\$\{?\w+\}?$/.test(text)) return name(text.replace(/[${}]/g, ""));
    if (/^-?\d+$/.test(text)) return { kind: "int", value: parseInt(text) };
    if (/^-?\d+\.\d+$/.test(text)) return { kind: "float", value: parseFloat(text) };
    if (text.includes("$") || text.includes("[")) {
      // interpolation: split on $var / [cmd]
      const parts: (string | Expr)[] = [];
      let rest = text;
      while (rest) {
        const m = rest.match(/\$(\w+)|\[([^\]]*)\]/);
        if (!m) { parts.push(rest); break; }
        if (m.index! > 0) parts.push(rest.slice(0, m.index));
        if (m[1]) parts.push(name(m[1]));
        else {
          const inner = tclCommands(m[2]!);
          parts.push(inner[0] ? commandExpr(inner[0]) : { kind: "null" });
        }
        rest = rest.slice(m.index! + m[0].length);
      }
      return { kind: "interp", parts };
    }
    return { kind: "string", value: text };
  };
  const commandExpr = (words: TclWord[]): Expr => {
    const cmd = words[0]!.text;
    if (cmd === "expr") return exprFromBraced(words[1]!.text);
    if (cmd === "puts") return callN("print", words.slice(1).map(wordExpr));
    if (cmd === "llength") return callN("len", words.slice(1).map(wordExpr));
    if (cmd === "list")
      return { kind: "array", items: words.slice(1).map(wordExpr) };
    if (cmd === "lindex" && words[1] && words[2]) {
      const obj = wordExpr(words[1]);
      if (words[2].text === "end")
        return { kind: "index", object: obj,
          index: bin("-", callN("len", [obj]), { kind: "int", value: 1 }) };
      const endM = /^end-(\d+)$/.exec(words[2].text);
      if (endM)
        return { kind: "index", object: obj,
          index: bin("-", callN("len", [obj]),
            { kind: "int", value: 1 + parseInt(endM[1]!, 10) }) };
      return { kind: "index", object: obj, index: wordExpr(words[2]) };
    }
    if (cmd === "lrange" && words[1] && words[2] && words[3]) {
      const obj = wordExpr(words[1]);
      const endOf = (w: TclWord): Expr => w.text === "end"
        ? callN("len", [obj]) : bin("+", wordExpr(w), { kind: "int", value: 1 });
      t1(losses, "tcl/lrange", "lrange lowered to slice()");
      return callN("slice", [obj, wordExpr(words[2]), endOf(words[3])]);
    }
    if (cmd === "string" && words[1]) {
      const sub = words[1].text;
      const arg = words[2] ? wordExpr(words[2]) : { kind: "string", value: "" } as Expr;
      if (sub === "length") return callN("len", [arg]);
      if (sub === "toupper" || sub === "tolower" || sub === "trim")
        return { kind: "call",
          callee: { kind: "member", object: arg,
            name: sub === "toupper" ? "upper" : sub === "tolower" ? "lower" : "trim" },
          args: [] };
      if (sub === "cat")
        return words.slice(2).map(wordExpr)
          .reduce((a, b) => bin("+", a, b), { kind: "string", value: "" } as Expr);
      t2(losses, "tcl/string", `string ${sub} is native-only in this subset`);
      return { kind: "null" };
    }
    if (cmd === "dict" && words[1]) {
      const sub = words[1].text;
      if (sub === "create") {
        const entries: { key: Expr; value: Expr }[] = [];
        for (let k = 2; k + 1 < words.length; k += 2)
          entries.push({ key: { kind: "string", value: words[k]!.text },
            value: wordExpr(words[k + 1]!) });
        return { kind: "map", entries };
      }
      if (sub === "get" && words[2] && words[3])
        return { kind: "index", object: wordExpr(words[2]),
          index: { kind: "string", value: words[3].text } };
      if (sub === "size" && words[2])
        return callN("len", [wordExpr(words[2])]);
      t2(losses, "tcl/dict", `dict ${sub} is native-only in this subset`);
      return { kind: "null" };
    }
    return { kind: "call", callee: name(cmd), args: words.slice(1).map(wordExpr) };
  };
  const bodyStmts = (text: string): Stmt[] =>
    tclCommands(text).flatMap((w) => commandStmt(w) ?? []);

  function commandStmt(words: TclWord[]): Stmt | null {
    const cmd = words[0]!.text;
    switch (cmd) {
      case "proc": return null; // handled at decl level
      case "set": {
        const nm = words[1]!.text;
        if (words.length === 2) return { kind: "expr", expr: name(nm) };
        // set xs {1 2 3} / {a b c}: braced word list is a Tcl list
        const braced = words[2]!.kind === "brace" &&
          /^[-\w.]+(\s+[-\w.]+)+$/.test(words[2]!.text.trim())
          ? words[2]!.text.trim().split(/\s+/) : null;
        const value: Expr = braced
          ? (t1(losses, "tcl/list-literal",
              "braced word list lowered to an array"),
            { kind: "array", items: braced.map((w) =>
              /^-?\d+$/.test(w) ? { kind: "int", value: parseInt(w) } as Expr
              : /^-?\d+\.\d+$/.test(w) ? { kind: "float", value: parseFloat(w) } as Expr
              : { kind: "string", value: w } as Expr) })
          : wordExpr(words[2]!);
        if (!known.has(nm)) { known.add(nm); return { kind: "let", name: nm, mutable: true, init: value }; }
        return { kind: "assign", target: name(nm), op: "=", value };
      }
      case "lappend": {
        const nm = words[1]!.text;
        return { kind: "expr", expr: { kind: "call",
          callee: { kind: "member", object: name(nm), name: "push" },
          args: words.slice(2).map(wordExpr) } };
      }
      case "puts": return { kind: "expr", expr: callN("print", words.slice(1).map(wordExpr)) };
      case "return": return { kind: "return", value: words[1] ? wordExpr(words[1]) : undefined };
      case "break": return { kind: "break" };
      case "continue": return { kind: "continue" };
      case "incr": {
        const nm = words[1]!.text;
        const by = words[2] ? wordExpr(words[2]) : { kind: "int", value: 1 } as Expr;
        return { kind: "assign", target: name(nm), op: "+=", value: by };
      }
      case "if": {
        // if {c} {b} elseif {c} {b} else {b}
        const cond = exprFromBraced(words[1]!.text);
        const then = bodyStmts(words[2]!.text);
        let els: Stmt[] | undefined;
        let idx = 3;
        if (words[idx]?.text === "elseif") {
          els = [commandStmt(["if", ...words.slice(idx + 1)].map((x) =>
            typeof x === "string" ? { kind: "bare" as const, text: x } : x))!];
        } else if (words[idx]?.text === "else") {
          els = bodyStmts(words[idx + 1]!.text);
        }
        return { kind: "if", cond, then, else: els };
      }
      case "while":
        return { kind: "while", cond: exprFromBraced(words[1]!.text),
          body: bodyStmts(words[2]!.text) };
      case "for": {
        const init = bodyStmts(words[1]!.text)[0];
        const cond = exprFromBraced(words[2]!.text);
        const step = bodyStmts(words[3]!.text)[0];
        return { kind: "forC", init, cond, step, body: bodyStmts(words[4]!.text) };
      }
      case "foreach":
        return { kind: "forEach", name: words[1]!.text,
          iter: wordExpr(words[2]!), body: bodyStmts(words[3]!.text) };
      case "expr":
        return { kind: "expr", expr: exprFromBraced(words[1]!.text) };
      default:
        return { kind: "expr", expr: commandExpr(words) };
    }
  }

  for (const words of tclCommands(source)) {
    if (words[0]!.text === "proc") {
      const fname = words[1]!.text;
      const params = words[2]!.text.trim().split(/\s+/).filter(Boolean)
        .map((x) => ({ name: x.replace(/^\{|\}$/g, "") }));
      const savedKnown = new Set(known);
      known.clear();
      params.forEach((x) => known.add(x.name));
      const body = bodyStmts(words[3]!.text);
      known.clear();
      savedKnown.forEach((x) => known.add(x));
      decls.push({ kind: "fn", name: fname, params, body });
      continue;
    }
    const s = commandStmt(words);
    if (s) {
      const last = decls[decls.length - 1];
      if (last?.kind === "fn" && last.name === "_main") last.body.push(s);
      else decls.push({ kind: "fn", name: "_main", params: [], body: [s] });
    }
  }
  return { module: { decls }, losses };
}
function tclEmit(module: Module): { code: string; losses: Losses } {
  const losses = new Losses();
  emitGate(module, "tcl", losses, { lambda: false, struct: false, enum: false,
    alias: false, map: false });
  t1(losses, "tcl/types", "Tcl is dynamically typed (everything is a string); IR types dropped");
  const expr = (e: Expr): string => {
    switch (e.kind) {
      case "int": case "float": return String(e.value);
      case "bool": return e.value ? "true" : "false";
      case "string": return JSON.stringify(e.value);
      case "null": return '""';
      case "name": return `$${e.name}`;
      case "interp":
        return '"' + e.parts.map((pt) => typeof pt === "string" ? pt : `$${pt.kind === "name" ? pt.name : ""}`).join("") + '"';
      case "array": return `[list ${e.items.map(expr).join(" ")}]`;
      case "map": return '""';
      case "binary": return `[expr {${expr(e.left)} ${e.op} ${expr(e.right)}}]`;
      case "unary": return `[expr {${e.op}${expr(e.expr)}}]`;
      case "call": {
        const flat = flattenName(e.callee);
        if (flat === "print") return `puts ${e.args.map(expr).join(" ")}`;
        if (flat === "len") return `[llength ${e.args.map(expr).join(" ")}]`;
        return `[${flat ?? expr(e.callee)} ${e.args.map(expr).join(" ")}]`.replace(/\s+\]/, "]");
      }
      case "member": return expr(e.object);
      case "index": return `[lindex ${expr(e.object)} ${expr(e.index)}]`;
      case "lambda": return '""';
      case "await": return expr(e.expr);
      case "native": return `""`;
    }
  };
  const stmts = (ss: Stmt[]): string => ss.map(stmt).join("\n");
  function stmt(s: Stmt): string {
    switch (s.kind) {
      case "let": return `set ${s.name} ${s.init ? expr(s.init) : '""'}`;
      case "assign":
        if (s.op === "+=" && s.target.kind === "name")
          return `incr ${s.target.name}${s.value.kind === "int" && s.value.value === 1 ? "" : " " + expr(s.value)}`;
        return s.op === "="
          ? `set ${s.target.kind === "name" ? s.target.name : expr(s.target)} ${expr(s.value)}`
          : `set ${s.target.kind === "name" ? s.target.name : expr(s.target)} [expr {${expr(s.target)} ${s.op[0]} ${expr(s.value)}}]`;
      case "return": return `return${s.value ? " " + expr(s.value) : ""}`;
      case "expr":
        return s.expr.kind === "call" && flattenName(s.expr.callee) === "print"
          ? `puts ${s.expr.args.map(expr).join(" ")}`
          : s.expr.kind === "call"
            ? `${flattenName(s.expr.callee) ?? expr(s.expr.callee)} ${s.expr.args.map(expr).join(" ")}`
            : expr(s.expr);
      case "if": return `if {${expr(s.cond).replace(/^\[expr \{|\}\]$/g, "")}} {\n${indent(stmts(s.then))}\n}${s.else ? ` else {\n${indent(stmts(s.else))}\n}` : ""}`;
      case "while": return `while {${expr(s.cond).replace(/^\[expr \{|\}\]$/g, "")}} {\n${indent(stmts(s.body))}\n}`;
      case "forRange":
        return `for {set ${s.name} ${expr(s.from)}} {$${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to).replace(/^\$/, "")}} {incr ${s.name}} {\n${indent(stmts(s.body))}\n}`;
      case "forEach": return `foreach ${s.name} ${expr(s.iter)} {\n${indent(stmts(s.body))}\n}`;
      case "forC":
        return `for {${s.init ? stmt(s.init) : ""}} {${s.cond ? expr(s.cond).replace(/^\[expr \{|\}\]$/g, "") : "1"}} {${s.step ? stmt(s.step) : ""}} {\n${indent(stmts(s.body))}\n}`;
      case "break": return "break";
      case "continue": return "continue";
      case "comment": return `# ${s.text}`;
      case "native": return `# slop T2 native ${s.lang}`;
    }
  }
  const out: string[] = [];
  for (const d of module.decls) {
    switch (d.kind) {
      case "fn":
        if (d.name === "_main") out.push(stmts(d.body));
        else out.push(`proc ${d.name} {${d.params.map((x) => x.name).join(" ")}} {\n${indent(stmts(d.body))}\n}`);
        break;
      case "const": out.push(`set ${d.name} ${expr(d.value)}`); break;
      case "import": out.push(`package require ${d.source}`); break;
      case "comment": out.push(`# ${d.text}`); break;
      default: out.push(`# slop T2 ${d.kind}`); break;
    }
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}
export const tcl = definePreset({
  schema: "slop.preset/1", id: "lang/tcl", name: "Tcl", extensions: ["tcl"],
  semantics: sem({ intOverflow: "bigint", division: "floor", truthiness: "c-like",
    null: "none", async: "coroutine", memory: "rc" }),
  lift: guarded("tcl", TCL_T2, tclLift), emit: tclEmit,
});

// ================================================================ BESPOKE: AWK
const awkCfg: BraceCfg = {
  id: "awk", name: "AWK", extensions: ["awk"],
  semantics: sem({ intOverflow: "float53", division: "float", truthiness: "c-like",
    null: "none", string: "bytes" }),
  print: "print", printLift: ["print"], lenLift: ["length"],
  trueLit: "1", falseLit: "0", nullLit: '""',
  types: { int: "number", float: "number", bool: "number", string: "string", void: "void", any: "any" },
  semi: true, parenCond: true,
  fnHeader: (n, ps) => `function ${n}(${ps})`,
  paramStyle: "name-type",
  letDecl: (n, _t, i) => `${n} = ${i ?? '""'}`,
  forRange: (n, f, t, incl) => `for (${n} = ${f}; ${n} ${incl ? "<=" : "<"} ${t}; ${n}++)`,
  forEach: (n, it) => `for (${n} in ${it})`,
  importDecl: (s) => `# slop: @include ${s}`,
  entry: { kind: "top" }, comment: "#",
  t2: [],
};
const AWK_T2: [RegExp, string, string][] = [
    [/\$\d|\$[A-Za-z_]\w*\s*\)/, "field", "field references $1/$NF (record processing) are native-only"],
    [/\bgetline\b|\bnext\b|\bnextfile\b/, "record", "getline/next/nextfile record flow is native-only"],
    [/^\s*\//m, "pattern", "pattern-action rules (/regex/ { }) are native-only; only BEGIN/function subset"],
    [/\bdelete\b/, "delete", "delete array element is native-only in subset"],
    [/\bsystem\s*\(|\bgetline\b.*\|/, "system", "system()/pipes are native-only"],
];
function awkLift(source: string): { module: Module; losses: Losses } {
  const losses = new Losses();
  scanT2(source, "awk", losses, AWK_T2);
  // print expr, expr  ->  print(expr, expr);   printf fmt, args -> print(...)
  const src = source.split("\n").map((line) =>
    // print expr / printf fmt, args anywhere a statement can start
    // (line start, after { or ;), up to ; or }
    line.replace(/(^|[;{]\s*)(print|printf)\s+(?!\()([^;}]+)/g,
      (_all, pre: string, kw: string, rest: string) => {
        if (kw === "printf")
          t1(losses, "awk/printf", "printf bridged to print (format dropped)");
        return `${pre}print(${rest.trim()})`;
      })
    // bare print = print $0 (record): named T2, prints empty in subset
    .replace(/(^|[;{]\s*)print\s*(?=[;}]|$)/g, (_all, pre: string) => {
      t2(losses, "awk/print-record",
        "bare print prints $0 (the record); record processing is native-only");
      return `${pre}print("")`;
    })).join("\n");
  const p = braceParser(src.replace(/#[^\n]*/g, (m) => "//" + m.slice(1)), awkCfg);
  const decls: Decl[] = [];
  const mainBody: Stmt[] = [];
  while (!p.eof()) {
    if (p.match(";")) continue;
    const t = p.peek();
    if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
    if (t.value === "BEGIN" || t.value === "END") {
      const which = p.next().value;
      if (which === "END") t1(losses, "awk/end", "END block appended to _main (runs after input natively)");
      mainBody.push(...braceBlock(p, awkCfg, losses));
      continue;
    }
    if (t.value === "function") {
      p.next();
      const fname = p.ident();
      const params = parseParams(p);
      decls.push({ kind: "fn", name: fname, params, body: braceBlock(p, awkCfg, losses) });
      continue;
    }
    // pattern-action or bare block: native record processing
    t2(losses, "awk/pattern", `pattern-action rule starting "${t.value}" is native-only`);
    while (!p.is("{") && !p.eof()) p.next();
    if (p.is("{")) skipBalanced(p, "{", "}");
  }
  if (mainBody.length) decls.push({ kind: "fn", name: "_main", params: [], body: mainBody });
  // first assignment to a name = let; index is 1-based -> IR 0-based
  const fixStmts = (ss: Stmt[], known: Set<string>) => {
    for (let i = 0; i < ss.length; i++) {
      const s = ss[i]!;
      if (s.kind === "assign" && s.op === "=" && s.target.kind === "name" && !known.has(s.target.name)) {
        known.add(s.target.name);
        ss[i] = { kind: "let", name: s.target.name, mutable: true, init: s.value };
      }
      if (s.kind === "let") known.add(s.name);
      if (s.kind === "if") { fixStmts(s.then, known); if (s.else) fixStmts(s.else, known); }
      if (s.kind === "while" || s.kind === "forRange" || s.kind === "forEach" || s.kind === "forC")
        fixStmts(s.body, known);
    }
  };
  for (const d of decls)
    if (d.kind === "fn") fixStmts(d.body, new Set(d.params.map((x) => x.name)));
  let sawIndex = false;
  const shiftIndex = (m: Module): Module => {
    const mapE = (e: Expr): Expr => {
      switch (e.kind) {
        case "index": {
          sawIndex = true;
          const idx = mapE(e.index);
          return { kind: "index", object: mapE(e.object),
            index: idx.kind === "int" ? { kind: "int", value: idx.value - 1 }
              : { kind: "binary", op: "-", left: idx, right: { kind: "int", value: 1 } } };
        }
        case "binary": return { ...e, left: mapE(e.left), right: mapE(e.right) };
        case "unary": case "await": return { ...e, expr: mapE(e.expr) };
        case "call": {
          const flat = e.callee.kind === "name" ? e.callee.name : null;
          const args = e.args.map(mapE);
          if ((flat === "toupper" || flat === "tolower") && args[0])
            return { kind: "call",
              callee: { kind: "member", object: args[0],
                name: flat === "toupper" ? "upper" : "lower" }, args: [] };
          if (flat === "substr" && args.length >= 2) {
            // substr(s, start[, len]) is 1-based -> slice(s, start-1, ...)
            const start = args[1]!.kind === "int"
              ? { kind: "int", value: args[1]!.value - 1 } as Expr
              : { kind: "binary", op: "-", left: args[1]!,
                  right: { kind: "int", value: 1 } } as Expr;
            const end = args[2]
              ? { kind: "binary", op: "+", left: start, right: args[2] } as Expr
              : { kind: "null" } as Expr;
            return { kind: "call",
              callee: { kind: "name", name: "slice" },
              args: [args[0]!, start, end] };
          }
          if (flat === "index" && args.length === 2)
            return { kind: "call",
              callee: { kind: "member", object: args[0]!, name: "indexOf" },
              args: [args[1]!] };
          return { ...e, callee: mapE(e.callee), args };
        }
        case "member": return { ...e, object: mapE(e.object) };
        case "array": return { ...e, items: e.items.map(mapE) };
        case "map": return { ...e, entries: e.entries.map((en) => ({ key: mapE(en.key), value: mapE(en.value) })) };
        case "interp": return { ...e, parts: e.parts.map((pt) => typeof pt === "string" ? pt : mapE(pt)) };
        default: return e;
      }
    };
    const mapS = (ss: Stmt[]): Stmt[] => ss.map((s) => {
      switch (s.kind) {
        case "let": return { ...s, init: s.init ? mapE(s.init) : undefined };
        case "assign": return { ...s, target: mapE(s.target), value: mapE(s.value) };
        case "return": return { ...s, value: s.value ? mapE(s.value) : undefined };
        case "expr": return { ...s, expr: mapE(s.expr) };
        case "if": return { ...s, cond: mapE(s.cond), then: mapS(s.then), else: s.else ? mapS(s.else) : undefined };
        case "while": return { ...s, cond: mapE(s.cond), body: mapS(s.body) };
        case "forRange": return { ...s, from: mapE(s.from), to: mapE(s.to), body: mapS(s.body) };
        case "forEach": return { ...s, iter: mapE(s.iter), body: mapS(s.body) };
        case "forC": return { ...s, body: mapS(s.body) };
        default: return s;
      }
    });
    return { decls: m.decls.map((d) => d.kind === "fn" ? { ...d, body: mapS(d.body) }
      : d.kind === "const" ? { ...d, value: mapE(d.value) } : d) };
  };
  const module = shiftIndex(renameCalls({ decls }, { print: "print", length: "len" }) as Module);
  if (sawIndex) t1(losses, "awk/index", "AWK arrays are 1-based (split); indices shifted to IR 0-based");
  return { module, losses };
}
function awkEmit(module: Module): { code: string; losses: Losses } {
  const losses = new Losses();
  emitGate(module, "awk", losses, { lambda: false, struct: false, enum: false,
    alias: false, map: false });
  t1(losses, "awk/types", "AWK is dynamic (number/string duality); IR types dropped, indices emitted 1-based");
  // Recursive expr: index +1 (1-based) at ANY depth (print(nums[0] +
  // nums[5]) used to skip the shift), string + is juxtaposition
  // (s + "!" is numeric addition in AWK and yields 0).
  const strVars = new Set<string>();
  const fnRets = new Map(module.decls.filter((d) => d.kind === "fn")
    .map((d) => { const f = d as Extract<Decl, { kind: "fn" }>;
      return [f.name, f.ret?.kind] as [string, string | undefined]; }));
  const isStr = (e: Expr): boolean =>
    e.kind === "string" || e.kind === "interp" ||
    (e.kind === "binary" && e.op === "+" && (isStr(e.left) || isStr(e.right))) ||
    (e.kind === "name" && strVars.has(e.name)) ||
    (e.kind === "call" && e.callee.kind === "name" &&
      (e.callee.name === "str" || fnRets.get(e.callee.name) === "string"));
  let needJoinHelper = false, needRepeatHelper = false;
  const awkFnNames = new Set(module.decls.filter((d) => d.kind === "fn")
    .map((d) => (d as Extract<Decl, { kind: "fn" }>).name));
  const exprIdx = (e: Expr): string => {
    switch (e.kind) {
      case "int": case "float": return String(e.value);
      case "bool": return e.value ? "1" : "0";
      case "string": return JSON.stringify(e.value);
      case "null": return '""';
      case "name": return e.name;
      case "interp": return "(" + (e.parts
        .map((pt) => typeof pt === "string" ? (pt ? JSON.stringify(pt) : null) : exprIdx(pt))
        .filter(Boolean).join(" ") || '""') + ")";
      case "array": return '""';
      case "map": return '""';
      case "binary":
        if (e.op === "+" && isStr(e))
          return `(${exprIdx(e.left)} ${exprIdx(e.right)})`;
        if (e.op === "//")
          return `int(${exprIdx(e.left)} / ${exprIdx(e.right)})`;
        return `(${exprIdx(e.left)} ${e.op} ${exprIdx(e.right)})`;
      case "unary": return `${e.op === "!" ? "!" : e.op}${exprIdx(e.expr)}`;
      case "call": {
        const flat = flattenName(e.callee);
        if (flat === "print") return `print(${e.args.map(exprIdx).join(", ")})`;
        if (flat === "len") return `length(${e.args.map(exprIdx).join(", ")})`;
        if (flat === "str") return `(${exprIdx(e.args[0] ?? { kind: "string", value: "" })} "")`;
        // Canonical exact forms: __at is length-relative (AWK arrays
        // are 1-based with no negative subscript), __repeat/join via
        // injected helpers. sorted/any/all/divmod/isinstance: T2.
        if (flat === "__at" && e.args[0] && e.args[1]) {
          const obj = e.args[0], idx = e.args[1];
          if (obj.kind === "array" && idx.kind === "unary" && idx.expr.kind === "int") {
            const item = obj.items[obj.items.length - idx.expr.value];
            if (item) return exprIdx(item);
          }
          if (obj.kind === "name" && (strVars.has(obj.name)))
            return `substr(${obj.name}, length(${obj.name}) + (${exprIdx(idx)}) + 1, 1)`;
          if (obj.kind === "name")
            return `${obj.name}[length(${obj.name}) + (${exprIdx(idx)}) + 1]`;
          if (obj.kind === "string")
            return `substr(${exprIdx(obj)}, length(${exprIdx(obj)}) + (${exprIdx(idx)}) + 1, 1)`;
          t2(losses, "awk/negative-index",
            "negative index on a non-name receiver has no AWK form in this subset");
          return '""';
        }
        if (flat === "__repeat" && e.args[0] && e.args[1]) {
          if (e.args[0].kind === "array") {
            t2(losses, "awk/repeat-array",
              "array repetition has no AWK value form in this subset");
            return '""';
          }
          needRepeatHelper = true;
          return `__slop_repeat(${exprIdx(e.args[0])}, ${exprIdx(e.args[1])})`;
        }
        if (e.callee.kind === "member" && e.callee.name === "join") {
          const obj = e.callee.object;
          const sep = e.args[0] ? exprIdx(e.args[0]) : '","';
          if (obj.kind === "array") {
            if (!obj.items.length) return '""';
            return "(" + obj.items.map((i) => exprIdx(i)).join(` ${sep} `) + ")";
          }
          if (obj.kind === "name") {
            needJoinHelper = true;
            return `__slop_join(${obj.name}, ${sep})`;
          }
          t2(losses, "awk/join",
            "join on a non-name/non-literal receiver has no AWK form in this subset");
          return '""';
        }
        if (e.callee.kind === "member" &&
            (e.callee.name === "upper" || e.callee.name === "toUpperCase"))
          return `toupper(${exprIdx(e.callee.object)})`;
        if (e.callee.kind === "member" &&
            (e.callee.name === "lower" || e.callee.name === "toLowerCase"))
          return `tolower(${exprIdx(e.callee.object)})`;
        if (flat && ["sorted", "any", "all", "divmod", "isinstance"].includes(flat) &&
            !awkFnNames.has(flat)) {
          t2(losses, `awk/${flat}`, `${flat}() has no exact AWK value form in this subset`);
          return '""';
        }
        return `${exprIdx(e.callee)}(${e.args.map(exprIdx).join(", ")})`;
      }
      case "member": return `${exprIdx(e.object)}["${e.name}"]`;
      case "index":
        return e.index.kind === "string"
          ? `${exprIdx(e.object)}[${JSON.stringify(e.index.value)}]`
          : `${exprIdx(e.object)}[${e.index.kind === "int" ? e.index.value + 1 : `${exprIdx(e.index)} + 1`}]`;
      case "lambda": return '""';
      case "new": return `${exprIdx(e.callee)}(${e.args.map(exprIdx).join(", ")})`;
      case "await": return exprIdx(e.expr);
      case "native": return '""';
    }
  };
  let forEachSeq = 0;
  const stmts = (ss: Stmt[]): string => ss.map(stmt).join("\n");
  function stmt(s: Stmt): string {
    switch (s.kind) {
      case "let":
        if (s.type?.kind === "string" || (s.init && isStr(s.init))) strVars.add(s.name);
        else strVars.delete(s.name);
        if (s.init?.kind === "array" && s.init.items.every((x) => x.kind === "int" || x.kind === "float" || x.kind === "string"))
          return `split(${JSON.stringify(s.init.items.map((x) => String((x as { value: unknown }).value)).join(" "))}, ${s.name})`;
        return `${s.name} = ${s.init ? exprIdx(s.init) : '""'}`;
      case "assign": {
        // String += is juxtaposition in AWK; s += "ab" is numeric
        // addition and prints 0.
        if (s.op === "+=" && s.target.kind === "name" &&
            (strVars.has(s.target.name) || isStr(s.value))) {
          strVars.add(s.target.name);
          return `${s.target.name} = (${s.target.name} ${exprIdx(s.value)})`;
        }
        if (s.op === "=" && s.target.kind === "name") {
          if (isStr(s.value)) strVars.add(s.target.name);
          else strVars.delete(s.target.name);
        }
        return `${exprIdx(s.target)} ${s.op} ${exprIdx(s.value)}`;
      }
      case "return": return `return${s.value ? " " + exprIdx(s.value) : ""}`;
      case "expr":
        if (s.expr.kind === "binary" && s.expr.op === "+=" &&
            s.expr.left.kind === "name" &&
            (strVars.has(s.expr.left.name) || isStr(s.expr.right))) {
          strVars.add(s.expr.left.name);
          return `${s.expr.left.name} = (${s.expr.left.name} ${exprIdx(s.expr.right)})`;
        }
        return s.expr.kind === "call" && flattenName(s.expr.callee) === "print"
          ? `print ${s.expr.args.map(exprIdx).join(", ")}`
          : exprIdx(s.expr);
      case "if": return `if (${exprIdx(s.cond)}) {\n${indent(stmts(s.then))}\n}${s.else ? ` else {\n${indent(stmts(s.else))}\n}` : ""}`;
      case "while": return `while (${exprIdx(s.cond)}) {\n${indent(stmts(s.body))}\n}`;
      case "forRange": return `for (${s.name} = ${exprIdx(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${exprIdx(s.to)}; ${s.name}++) {\n${indent(stmts(s.body))}\n}`;
      case "forEach": {
        // AWK for (x in xs) iterates KEYS (1..n), not values.
        // A literal list needs a temp array first: exprIdx(array)
        // is "" (no array value form), so for (_k in "") never ran.
        const key = `_k${forEachSeq++}`;
        if (s.iter.kind === "array") {
          const tmp = `_a${forEachSeq}`;
          if (s.iter.items[0] && isStr(s.iter.items[0])) strVars.add(s.name);
          const fill = s.iter.items.every((x) =>
            x.kind === "int" || x.kind === "float" || x.kind === "string")
            ? `split(${JSON.stringify(s.iter.items.map((x) => String((x as { value: unknown }).value)).join(" "))}, ${tmp})`
            : s.iter.items.map((x, i) => `${tmp}[${i + 1}] = ${exprIdx(x)}`).join("\n");
          // Index loop, not for-in: AWK iteration order is
          // unspecified, which would break break/continue semantics.
          return `${fill}\nfor (${key} = 1; ${key} <= ${s.iter.items.length}; ${key}++) {\n${indent(`${s.name} = ${tmp}[${key}]\n${stmts(s.body)}`)}\n}`;
        }
        return `for (${key} in ${exprIdx(s.iter)}) {\n${indent(`${s.name} = ${exprIdx(s.iter)}[${key}]\n${stmts(s.body)}`)}\n}`;
      }
      case "forC": return `for (${s.init ? stmt(s.init) : ""}; ${s.cond ? exprIdx(s.cond) : ""}; ${s.step ? stmt(s.step) : ""}) {\n${indent(stmts(s.body))}\n}`;
      case "break": return "break";
      case "continue": return "continue";
      case "comment": return `# ${s.text}`;
      case "native": return `# slop T2 native ${s.lang}`;
    }
  }
  const out: string[] = [];
  for (const d of module.decls) {
    switch (d.kind) {
      case "fn": {
        const savedStr = new Set(strVars);
        for (const pp of d.params) if (pp.type?.kind === "string") strVars.add(pp.name);
        if (d.name === "_main") out.push(`BEGIN {\n${indent(stmts(d.body))}\n}`);
        else out.push(`function ${d.name}(${d.params.map((x) => x.name).join(", ")}) {\n${indent(stmts(d.body))}\n}`);
        strVars.clear(); for (const v of savedStr) strVars.add(v);
        break;
      }
      case "const": out.push(`BEGIN { ${d.name} = ${exprIdx(d.value)} }`); break;
      case "import": out.push(`@include ${JSON.stringify(d.source)}`); break;
      case "comment": out.push(`# ${d.text}`); break;
      default: out.push(`# slop T2 ${d.kind}`); break;
    }
  }
  const helpers: string[] = [];
  if (needRepeatHelper)
    helpers.push("function __slop_repeat(s, n,   r, i) { r = \"\"; " +
      "for (i = 0; i < n; i++) r = r s; return r }");
  if (needJoinHelper)
    helpers.push("function __slop_join(a, sep,   i, n, r, k) { n = 0; " +
      "for (k in a) n++; r = \"\"; " +
      "for (i = 1; i <= n; i++) r = r (i > 1 ? sep : \"\") a[i]; return r }");
  return { code: [...helpers, ...out.filter(Boolean)].join("\n\n") + "\n", losses };
}
export const awk = definePreset({
  schema: "slop.preset/1", id: "lang/awk", name: "AWK", extensions: ["awk"],
  semantics: awkCfg.semantics, lift: guarded("awk", AWK_T2, awkLift), emit: awkEmit,
});

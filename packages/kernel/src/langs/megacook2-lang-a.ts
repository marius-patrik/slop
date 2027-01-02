// MEGACOOK2 track lang-a: 30 registered languages, named-subset presets.
//
// Same contract as every slop preset: lift -> IR -> emit, all 7 semantics
// declared truthfully, T1 for every bridge, T2 refusal for native-only
// constructs, never silent/fake. Subset per language = fn / let / if /
// while / for / return / print / expressions where the language has them;
// where a form does not exist (Bend/Kap print + loops, Koka for, ...) the
// emit refuses T2 instead of inventing syntax. Families share engines
// (brace, indent, lisp, keyword/end) because they genuinely share grammar
// shape; per-language config carries keywords, print, types, entry point,
// semantics and its native-construct T2 scan. ATS/Austral/Clarion/Logo/Kap
// have their own small parsers below.
//
// Extensions: taxonomy extensions claimed except ones already owned by
// another preset (.as = ActionScript, so AngelScript claims none; .hh =
// C++, so Hack claims only .hack). .prg is shared dBASE/Harbour in the
// taxonomy: both claim it, Harbour registers later in this file and wins
// registry lookup. .scpt/.dbf are claimed per taxonomy but are compiled /
// database binaries: lift refuses binary content T2 rather than parsing it
// as source.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { lex, Parser } from "../parse";
import { definePreset, type LanguagePreset, type Semantics } from "../preset";
import { exprStr, flattenName, indent, lowerModule } from "../emit";
import {
  BraceParser, expandCompoundAssign, lowerNestedDecls, makeExpr, makeOnce,
  makeStmts, parseExprStr, renameLiftCalls, runScans, scanEmit,
  stripComments, stubUnsupported, typeStr,
  type LiftCfg, type NestedOpts, type Scan, type TypeTable,
} from "./megacook-shared";


// let x (no init) immediately followed by x = v  ->  let x = v
function mergeLetAssign(decls: Decl[]): Decl[] {
  const fix = (ss: Stmt[]): Stmt[] => {
    const out: Stmt[] = [];
    for (const st of ss) {
      const prev = out[out.length - 1];
      if (st.kind === "assign" && st.op === "=" && st.target.kind === "name" &&
          prev?.kind === "let" && !prev.init && prev.name === st.target.name) {
        out[out.length - 1] = { ...prev, init: st.value };
        continue;
      }
      const copy: any = { ...st };
      for (const key of ["then", "else", "body"])
        if (Array.isArray(copy[key])) copy[key] = fix(copy[key]);
      out.push(copy);
    }
    return out;
  };
  return decls.map((d) => d.kind === "fn" ? { ...d, body: fix(d.body) } : d);
}

// Canonical counting loop lifted as let+while+inc (C-style for) -> forRange.
// Exact, and keeps `continue` from skipping the increment.
function canonicalForRange(decls: Decl[]): Decl[] {
  const fix = (ss: Stmt[]): Stmt[] => {
    const out: Stmt[] = [];
    for (let k = 0; k < ss.length; k++) {
      const st = ss[k]!;
      const prev = out[out.length - 1];
      if (st.kind === "while" && st.cond.kind === "binary" &&
          (st.cond.op === "<" || st.cond.op === "<=") &&
          st.cond.left.kind === "name" && prev &&
          ((prev.kind === "let" && prev.name === st.cond.left.name && prev.init) ||
           (prev.kind === "assign" && prev.op === "=" &&
            prev.target.kind === "name" && prev.target.name === st.cond.left.name))) {
        const varName = st.cond.left.name;
        const body = [...st.body];
        const last = body[body.length - 1];
        const isInc = last?.kind === "assign" && last.target.kind === "name" &&
          last.target.name === varName &&
          ((last.op === "+=" && last.value.kind === "int" && last.value.value === 1) ||
           (last.op === "=" && last.value.kind === "binary" && last.value.op === "+" &&
            last.value.left.kind === "name" && last.value.left.name === varName &&
            last.value.right.kind === "int" && last.value.right.value === 1));
        if (isInc) {
          out.pop();
          out.push({ kind: "forRange", name: varName,
            from: prev.kind === "let" ? prev.init! : (prev as Extract<Stmt, { kind: "assign" }>).value,
            to: st.cond.right, inclusive: st.cond.op === "<=",
            body: fix(body.slice(0, -1)) });
          continue;
        }
      }
      if (st.kind === "forC" && st.cond?.kind === "binary" &&
          (st.cond.op === "<" || st.cond.op === "<=") &&
          st.cond.left.kind === "name" &&
          ((st.step?.kind === "assign" && st.step.op === "+=" &&
            st.step.target.kind === "name" &&
            st.step.target.name === st.cond.left.name &&
            st.step.value.kind === "int" && st.step.value.value === 1) ||
           (st.step?.kind === "expr" && st.step.expr.kind === "binary" &&
            st.step.expr.op === "+=" && st.step.expr.left.kind === "name" &&
            st.step.expr.left.name === st.cond.left.name &&
            st.step.expr.right.kind === "int" && st.step.expr.right.value === 1)) &&
          ((st.init?.kind === "let" && st.init.init && st.init.name === st.cond.left.name) ||
           (st.init?.kind === "assign" && st.init.op === "=" &&
            st.init.target.kind === "name" && st.init.target.name === st.cond.left.name))) {
        out.push({ kind: "forRange", name: st.cond.left.name,
          from: st.init.kind === "let" ? st.init.init! : st.init.value,
          to: st.cond.right, inclusive: st.cond.op === "<=", body: fix(st.body) });
        continue;
      }
      const copy: any = { ...st };
      for (const key of ["then", "else", "body"])
        if (Array.isArray(copy[key])) copy[key] = fix(copy[key]);
      out.push(copy);
    }
    return out;
  };
  return decls.map((d) => d.kind === "fn" ? { ...d, body: fix(d.body) }
    : d.kind === "class" ? { ...d, methods: d.methods.map((m) => ({ ...m, body: fix(m.body) })) }
    : d);
}

// ---------------------------------------------------------------- helpers
const sem = (s: Semantics): Semantics => s;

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
    case "lambda":
      if (Array.isArray(e.body)) walkStmts(e.body, fn); else walkExpr(e.body, fn);
      break;
    case "new": walkExpr(e.callee, fn); e.args.forEach((a) => walkExpr(a, fn)); break;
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
    else if (s.kind === "forC") {
      if (s.init) walkStmts([s.init], fn);
      if (s.cond) walkExpr(s.cond, fn);
      if (s.step) walkStmts([s.step], fn);
      walkStmts(s.body, fn);
    } else if (s.kind === "try") {
      walkStmts(s.body, fn);
      if (s.catchBody) walkStmts(s.catchBody, fn);
      if (s.finallyBody) walkStmts(s.finallyBody, fn);
    } else if (s.kind === "throw" && s.value) walkExpr(s.value, fn);
  }
}
function walkModule(m: Module, fn: (e: Expr) => void) {
  for (const d of m.decls) {
    if (d.kind === "fn") walkStmts(d.body, fn);
    else if (d.kind === "const") walkExpr(d.value, fn);
    else if (d.kind === "class") for (const me of d.methods) walkStmts(me.body, fn);
  }
}
const hasPrint = (m: Module) => {
  let found = false;
  walkModule(m, (e) => { if (e.kind === "call" && flattenName(e.callee) === "print") found = true; });
  return found;
};

/** Emit-side gates shared by every preset in this file. */
function emitGate(m: Module, lang: string, losses: Losses, opts: {
  print?: boolean;        // false = no print form in subset (T2)
  loop?: boolean;         // false = no loop form (recursion required)
  forEach?: boolean;      // false = no for-each form
  forRange?: boolean;     // false = no counted-for form
  whileLoop?: boolean;    // false = no while form
  lambda?: boolean;
  breakContinue?: boolean;
  map?: boolean;
  nullLit?: boolean;
  array?: boolean;
  member?: boolean;
  newExpr?: boolean;
} = {}) {
  const once = makeOnce(losses);
  for (const d of m.decls) {
    if (d.kind === "native") once("T2", `native/${d.lang}`, `native ${d.lang} block cannot leave`);
    if (d.kind === "doc") once("T2", `${lang}/doc`, "document decl has no code form here");
    if (d.kind === "template") once("T2", `${lang}/template`, "template decl has no code form here");
    if (d.kind === "class") once("T2", `${lang}/class`, `class ${d.name} is outside the ${lang} subset`);
    if (d.kind === "struct") once("T2", `${lang}/struct`, `struct ${d.name} is outside the ${lang} subset`);
    if (d.kind === "enum") once("T2", `${lang}/enum`, `enum ${d.name} is outside the ${lang} subset`);
    if (d.kind === "fn" && d.async) once("T2", `${lang}/async-fn`, "async function has no form in the subset");
    if (d.kind === "fn" && d.typeParams?.length)
      once("T1", `${lang}/generics`, "generic type parameters erased on emit");
  }
  const scanStmts = (ss: Stmt[]) => {
    for (const s of ss) {
      if (s.kind === "native") once("T2", `native/${s.lang}`, `native ${s.lang} statement cannot leave`);
      if (s.kind === "while" && (opts.loop === false || opts.whileLoop === false))
        once("T2", `${lang}/while`, `while has no form in the ${lang} subset; recursion required`);
      if (s.kind === "forRange" && (opts.loop === false || opts.forRange === false))
        once("T2", `${lang}/for`, `counted for has no form in the ${lang} subset`);
      if (s.kind === "forEach" && (opts.loop === false || opts.forEach === false))
        once("T2", `${lang}/for-each`, `for-each has no form in the ${lang} subset`);
      if (s.kind === "forC" && opts.loop === false)
        once("T2", `${lang}/for`, `for has no form in the ${lang} subset; recursion required`);
      if ((s.kind === "break" || s.kind === "continue") && opts.breakContinue === false)
        once("T2", `${lang}/${s.kind}`, `${s.kind} has no form in the ${lang} subset`);
      if (s.kind === "try") once("T2", `${lang}/try`, "try/catch is outside the subset");
      if (s.kind === "throw") once("T2", `${lang}/throw`, "throw is outside the subset");
      if (s.kind === "if") { scanStmts(s.then); if (s.else) scanStmts(s.else); }
      if (s.kind === "while" || s.kind === "forRange" || s.kind === "forEach" || s.kind === "forC")
        scanStmts(s.body);
      if (s.kind === "try") {
        scanStmts(s.body);
        if (s.catchBody) scanStmts(s.catchBody);
        if (s.finallyBody) scanStmts(s.finallyBody);
      }
    }
  };
  for (const d of m.decls) {
    if (d.kind === "fn") scanStmts(d.body);
    if (d.kind === "class") for (const me of d.methods) scanStmts(me.body);
  }
  walkModule(m, (e) => {
    if (e.kind === "native") once("T2", `native/${e.lang}`, `native ${e.lang} expression cannot leave`);
    if (e.kind === "lambda" && opts.lambda === false)
      once("T2", `${lang}/lambda`, `lambda has no form in the ${lang} subset`);
    if (e.kind === "await") once("T2", `${lang}/await`, `await has no form in the ${lang} subset`);
    if (e.kind === "map" && opts.map === false)
      once("T2", `${lang}/map`, `map literal has no form in the ${lang} subset`);
    if (e.kind === "array" && opts.array === false)
      once("T2", `${lang}/array`, `array/list literal has no form in the ${lang} subset`);
    if (e.kind === "member" && opts.member === false)
      once("T2", `${lang}/member`, `member access has no form in the ${lang} subset`);
    if (e.kind === "new" && opts.newExpr === false)
      once("T2", `${lang}/new`, `constructor call has no form in the ${lang} subset`);
    if (e.kind === "null" && opts.nullLit === false)
      once("T2", `${lang}/null`, `${lang} subset has no null value`);
    if (e.kind === "call" && flattenName(e.callee) === "print" && opts.print === false)
      once("T2", `${lang}/print`, `${lang} print/IO is effect-threaded or absent; no plain print call in subset`);
  });
}

type FnDecl = Extract<Decl, { kind: "fn" }>;
/** Split module into entry (_main / main merged) and the rest. */
function splitEntry(m: Module): { main?: FnDecl; rest: Decl[] } {
  const loose = m.decls.filter((d): d is FnDecl => d.kind === "fn" && d.name === "_main");
  const userMain = m.decls.find((d): d is FnDecl => d.kind === "fn" && d.name === "main");
  const rest = m.decls.filter((d) => !(d.kind === "fn" && (d.name === "_main" || d.name === "main")));
  if (!loose.length && !userMain) return { rest };
  const body = [...loose.flatMap((d) => d.body), ...(userMain?.body ?? [])];
  return {
    main: { kind: "fn", name: "main", params: userMain?.params ?? [], ret: userMain?.ret, body },
    rest,
  };
}
function pushMain(decls: Decl[], s: Stmt) {
  const last = decls[decls.length - 1];
  if (last?.kind === "fn" && last.name === "_main") last.body.push(s);
  else decls.push({ kind: "fn", name: "_main", params: [], body: [s] });
}
/** Python-style IR re-lets on every assignment; second let of a name in a
 * body is really an assignment (shadowing would break loops). */
function dedupeLets(ss: Stmt[], seen = new Set<string>()): Stmt[] {
  return ss.map((st) => {
    if (st.kind === "let") {
      if (seen.has(st.name) && st.init)
        return { kind: "assign", target: { kind: "name", name: st.name },
                 op: "=", value: st.init } as Stmt;
      seen.add(st.name);
      return st;
    }
    if (st.kind === "if") return { ...st, then: dedupeLets(st.then, seen),
      else: st.else ? dedupeLets(st.else, seen) : undefined };
    if (st.kind === "while" || st.kind === "forRange" || st.kind === "forEach" || st.kind === "forC")
      return { ...st, body: dedupeLets(st.body, seen) };
    return st;
  });
}
const hasReturnValue = (ss: Stmt[]): boolean => ss.some((st) =>
  (st.kind === "return" && !!st.value) ||
  (st.kind === "if" && (hasReturnValue(st.then) || hasReturnValue(st.else ?? []))) ||
  ((st.kind === "while" || st.kind === "forRange" || st.kind === "forEach") &&
    hasReturnValue(st.body)));


const expandCompoundModule = (m: Module): Module =>
  expandCompoundAssign(m, { all: true });
/** Lower class/ternary/new/try/throw to subset shapes before emit
 * (class -> struct + Class_method fns T1, ternary stmt -> if/else,
 * new -> X_new T1, try/throw T2 with body). await/async stay T2 here:
 * these subsets have no async form, so gate them before lowering
 * would silently synchronise them. */
type LowerOpts = NestedOpts & {
  lambda?: boolean; map?: boolean; array?: boolean;
  placeholder?: Expr; skipLowerModule?: boolean;
};
function lowerForEmit(m: Module, lang: string, losses: Losses,
  opts: LowerOpts = {}): Module {
  const once = makeOnce(losses);
  walkModule(m, (e) => {
    if (e.kind === "await") once("T2", `${lang}/await`, `await has no form in the ${lang} subset`);
  });
  for (const d of m.decls)
    if (d.kind === "fn" && d.async)
      once("T2", `${lang}/async-fn`, "async function has no form in the subset");
  // enum/struct/record/class/interface -> consts/ctor/fns (T1), then the
  // core lowering (new/ternary/try), non-basic compound ops expanded,
  // and unsupported lambda/map/array stubbed to a parseable placeholder
  // (T2-declared) so our own emit always lifts back without parse T2.
  let module = lowerNestedDecls(m, lang, losses, opts);
  if (!opts.skipLowerModule) module = lowerModule(module, losses, lang);
  module = expandCompoundAssign(module);
  module = stubUnsupported(module, lang, losses, opts);
  return module;
}
const isStringy = (e: Expr) => e.kind === "string" || e.kind === "interp";

/** Rename bare name exprs (Hack $vars, Logo :vars) without touching calls. */
function renameNames<T>(node: T, f: (name: string) => string, skipCalls = true): T {
  if (Array.isArray(node)) return node.map((n) => renameNames(n, f, skipCalls)) as T;
  if (node && typeof node === "object") {
    const o = { ...(node as Record<string, unknown>) };
    if (o.kind === "name" && typeof o.name === "string") o.name = f(o.name);
    for (const k of Object.keys(o)) {
      if (skipCalls && o.kind === "call" && k === "callee") continue;
      o[k] = renameNames(o[k], f, skipCalls);
    }
    return o as T;
  }
  return node;
}
const binaryOrUndef = () => undefined;
void binaryOrUndef;

// ---------------------------------------------------------------- brace family
// C-shaped languages: fn header variants + BraceParser bodies + makeStmts.
type BraceCfg = {
  id: string; name: string; extensions: string[]; semantics: Semantics;
  types: Record<string, Type>; typeTable: TypeTable;
  /** fn header shape */
  fnStyle: "type-first" | "kw-colon" | "kw-arrow" | "ballerina" | "let-arrow" | "def-colon-eq" | "fn-type-first";
  fnKw?: string;              // fn / fun / function / def
  paramStyle: "colon" | "type-first" | "bare";
  retStyle: "colon" | "arrow" | "returns" | "none";
  letStyle: "type-first" | "let" | "var" | "value" | "auto" | "let-mut" | "var-val" | "assign";
  letKws?: string[];
  semi?: boolean;
  printLift: string[];        // source call names -> IR print
  printEmit: string;          // IR print -> this call
  printNote?: string;         // T1 when print is bridged/host-provided
  header?: string;            // emitted module header (imports etc.)
  headerNote?: string;
  entry: "main" | "top" | "run" | "entrypoint" | "inko-main";
  mainRet?: string;           // e.g. "int" -> return 0 appended
  trueLit?: string; falseLit?: string; nullLit?: string;
  keywords?: Record<string, Expr>;
  opMap?: Record<string, string>;
  emitOp?: Record<string, string>;
  typeFirst?: boolean;
  tailReturn?: boolean;
  varPrefix?: string;         // Hack $
  forEachStyle?: "in" | "foreach-in" | "foreach-as" | "foreach-colon" | "none";
  forRangeStyle?: "c" | "foreach-range" | "while" | "none" | "for-range-in";
  whileStyle?: "paren" | "brace-cond";
  comment?: string;
  lambda?: boolean;
  lambdaEmit?: (params: string[], body: string) => string;
  preLift?: (src: string) => string;
  scans: T2Pat[];
  gate?: Parameters<typeof emitGate>[3];
  constKw?: string;
  concatOp?: string;          // string + x lowers to this operator
  mapStyle?: "brace" | "dict" | "ceylon" | "none";
  arrayStyle?: "bracket" | "brace" | "vec" | "none";
  lambdaStyle?: "function" | "arrow" | "arrow1" | "fun" | "ceylon";
  varKw?: string;             // untyped let keyword (Ballerina var)
  compound?: boolean;         // false = expand += to x = x + v
  assignOp?: string;          // Koka :=
  paramDefault?: boolean;     // untyped params get int type
  retDefault?: boolean;       // return-value fns get int return type
};

function bracePreset(cfg: BraceCfg): LanguagePreset {
  const lang = cfg.id;
  const liftCalls: Record<string, string> = {};
  for (const p of cfg.printLift) liftCalls[p] = "print";
  const liftCfg: LiftCfg = {
    lang, types: cfg.types, letKws: cfg.letKws ?? ["let", "var", "const", "val", "value", "auto"],
    typeFirst: cfg.typeFirst, tailReturn: false, liftCalls,
    keywords: cfg.keywords ?? {
      [cfg.trueLit ?? "true"]: { kind: "bool", value: true },
      [cfg.falseLit ?? "false"]: { kind: "bool", value: false },
      [cfg.nullLit ?? "null"]: { kind: "null" },
    },
    opMap: cfg.opMap,
    primaryHook: (pp, once) => {
      const save = pp.pos;
      const tryLambda = (params: Param[], body: () => Expr | Stmt[] | null): Expr | null => {
        const b = body();
        return b === null ? null : { kind: "lambda", params, body: b };
      };
      const parseParams = (): Param[] | null => {
        if (!pp.match("(")) return null;
        const out: Param[] = [];
        while (!pp.is(")") && !pp.eof()) {
          // $name (Hack) / Type name / name: Type / name
          pp.match("$");
          if (pp.peek().kind === "ident" && pp.peek(1).kind === "ident") {
            const ty = pp.next().value;
            out.push({ name: pp.ident(), type: cfg.types[ty] ?? T.named(ty) });
          } else if (pp.peek().kind === "ident") {
            const nm = pp.ident();
            let type: Type | undefined;
            if (pp.match(":")) {
              const ty = pp.ident();
              type = cfg.types[ty] ?? T.named(ty);
            }
            out.push({ name: nm, type });
          } else return null;
          if (!pp.match(",")) break;
        }
        if (!pp.match(")")) return null;
        return out;
      };
      const lambdaBody = (): Expr | Stmt[] | null => {
        if (pp.is("{")) {
          // full statement block (nested lets/compound assign/return)
          const body = BraceParser.wrap(pp, liftCfg, once).block();
          return body.length === 1 && body[0]!.kind === "return"
            ? (body[0] as Extract<Stmt, { kind: "return" }>).value ?? { kind: "null" }
            : body;
        }
        return pp.parseExpr();
      };
      // {1, 2, 3} array/sequence literal (AngelScript/Ceylon): claim
      // only when no top-level ':' makes it a map literal.
      if (pp.is("{")) {
        let depth = 0, isMap = false, sawParen = false;
        for (let k = pp.pos; k < pp.toks.length; k++) {
          const v = pp.toks[k]!.value;
          if (v === "(" && depth === 1) sawParen = true;
          if (v === "{" || v === "[" || v === "(") depth++;
          else if (v === "}" || v === "]" || v === ")") { depth--; if (depth === 0) break; }
          else if (depth === 1 && v === ":") { isMap = true; break; }
          // `=>` is a map arrow only when it does not follow a lambda
          // parameter list: {(y) => y} is an array of one lambda
          else if (depth === 1 && v === "=>" && !sawParen) { isMap = true; break; }
        }
        if (!isMap && cfg.arrayStyle === "brace") {
          pp.next();
          const items: Expr[] = [];
          while (!pp.is("}") && !pp.eof()) {
            items.push(pp.parseExpr());
            if (!pp.match(",")) break;
          }
          if (!pp.match("}")) { pp.pos = save; return null; }
          return { kind: "array", items };
        }
        return null;
      }
      // dict[...] / vec[...] (Hack collections)
      if ((pp.is("dict") || pp.is("vec")) && pp.peek(1).value === "[") {
        const isDict = pp.next().value === "dict";
        pp.next(); // [
        if (isDict) {
          const entries: { key: Expr; value: Expr }[] = [];
          while (!pp.is("]") && !pp.eof()) {
            const key = pp.parseExpr();
            if (!pp.match("=>")) { pp.pos = save; return null; }
            entries.push({ key, value: pp.parseExpr() });
            if (!pp.match(",")) break;
          }
          if (!pp.match("]")) { pp.pos = save; return null; }
          return { kind: "map", entries };
        }
        const items: Expr[] = [];
        while (!pp.is("]") && !pp.eof()) {
          items.push(pp.parseExpr());
          if (!pp.match(",")) break;
        }
        if (!pp.match("]")) { pp.pos = save; return null; }
        return { kind: "array", items };
      }
      // map { k -> v } (Ceylon)
      if (pp.is("map") && pp.peek(1).value === "{") {
        pp.next(); pp.next();
        const entries: { key: Expr; value: Expr }[] = [];
        while (!pp.is("}") && !pp.eof()) {
          const key = pp.parseExpr();
          if (!pp.match("->")) { pp.pos = save; return null; }
          entries.push({ key, value: pp.parseExpr() });
          if (!pp.match(",")) break;
        }
        if (!pp.match("}")) { pp.pos = save; return null; }
        return { kind: "map", entries };
      }
      if (!cfg.lambdaStyle) return null;
      // function(params) [returns T] { ... } / fun(params) { ... }
      if ((pp.is("function") || pp.is("fun")) && pp.peek(1).value === "(") {
        pp.next();
        const params = parseParams();
        if (!params) { pp.pos = save; return null; }
        if (pp.is("returns")) { pp.next(); pp.ident(); }
        if (pp.match(":")) pp.ident();
        const lam = tryLambda(params, lambdaBody);
        if (!lam) pp.pos = save;
        return lam;
      }
      // (params) => body / (params) ==> body
      if (pp.is("(")) {
        const params = parseParams();
        if (params && (pp.match("=>") || pp.match("==>"))) {
          const lam = tryLambda(params, lambdaBody);
          if (!lam) pp.pos = save;
          return lam;
        }
        pp.pos = save;
        return null;
      }
      // param => body / param -> body (Flix/Grain single-param)
      // param ==> body (Hack; lexer splits ==> into == >)
      if (pp.peek().kind === "ident" &&
          (pp.peek(1).value === "=>" || pp.peek(1).value === "->" ||
           pp.peek(1).value === "==>" ||
           (pp.peek(1).value === "==" && pp.peek(2).value === ">"))) {
        const nm = pp.ident();
        pp.next();
        if (pp.is(">")) pp.next();
        const lam = tryLambda([{ name: nm }], lambdaBody);
        if (!lam) pp.pos = save;
        return lam;
      }
      return null;
    },
    stmtHook: (bp) => {
      const p = bp.p;
      if ((p.is("variable") || p.is("value")) && p.peek(1).kind === "ident" &&
          p.peek(2).kind === "ident") {
        const save = p.pos;
        try {
          const mutable = p.next().value === "variable";
          const type = bp.type();
          const name = p.ident();
          let init: Expr | undefined;
          if (p.match("=")) init = bp.expr();
          p.match(";");
          return [{ kind: "let", name, type, mutable, init }];
        } catch { p.pos = save; }
      }
      // Type[] name = ... / Type* name = ... (BraceParser type-first
      // check requires an ident right after the type word)
      if (p.peek().kind === "ident" &&
          (p.peek().value in cfg.types || /^[A-Z]/.test(p.peek().value)) &&
          ["[", "*", "<"].includes(p.peek(1).value)) {
        const save = p.pos;
        try {
          const type = bp.type();
          while (p.match("*")) { /* pointer bridged to value */ }
          const name = p.ident();
          let init: Expr | undefined;
          if (p.match("=")) init = bp.expr();
          p.match(";");
          return [{ kind: "let", name, type, mutable: true, init }];
        } catch { p.pos = save; }
      }
      // foreach (Type x in xs) / foreach (x : xs) / foreach (xs as x)
      if (p.is("foreach") && (p.peek(1).value === "(" || p.peek(1).kind === "ident")) {
        p.next();
        const paren = p.match("(");
        let name = "", iter: Expr;
        if (cfg.forEachStyle === "foreach-as") {
          iter = bp.expr();
          p.expect("as");
          name = p.ident().replace(/^\$/, "");
        } else {
          // optional type word before the loop variable
          if (p.peek().kind === "ident" && p.peek(1).kind === "ident" &&
              !["in", "of", "as"].includes(p.peek(1).value)) bp.type();
          name = p.ident().replace(/^\$/, "");
          if (!(p.match("in") || p.match(":"))) {
            bp.once("T2", `${lang}/foreach`, "foreach form not in subset");
            return [{ kind: "native", source: "foreach", lang }];
          }
          iter = bp.expr();
          // foreach int k in 0 ..< 3 / 0 ... 3 / 0 .. 3 (Ballerina ranges)
          if (p.is("..") || p.is("...")) {
            const op = p.next().value;
            const exclusive = p.match("<");
            const to = bp.expr();
            if (paren) p.expect(")");
            const body = p.is("{") ? bp.block() : bp.stmt();
            return [{ kind: "forRange", name, from: iter, to,
              inclusive: op === ".." && !exclusive, body }];
          }
        }
        if (paren) p.expect(")");
        const body = p.is("{") ? bp.block() : bp.stmt();
        return [{ kind: "forEach", name, iter, body }];
      }
      // repeat (n) { }  (GML)
      if (lang === "gml" && p.is("repeat") && p.peek(1).value === "(") {
        p.next(); p.expect("(");
        const count = bp.expr();
        p.expect(")");
        const body = p.is("{") ? bp.block() : bp.stmt();
        bp.once("T1", "gml/repeat", "repeat(n) lifted as counted forRange");
        return [{ kind: "forRange", name: "_i", from: { kind: "int", value: 0 }, to: count, body }];
      }
      // echo expr;  (Hack print statement)
      if (lang === "hack" && p.is("echo")) {
        p.next();
        const value = bp.expr();
        p.match(";");
        return [{ kind: "expr", expr: { kind: "call", callee: { kind: "name", name: "print" }, args: [value] } }];
      }
      // let mut x = ... / let x: T = ... handled by BraceParser; `mut` after let:
      return null;
    },
  };

  const tailFix = (body: Stmt[]): Stmt[] => {
    if (!cfg.tailReturn || !body.length) return body;
    const last = body[body.length - 1]!;
    return last.kind === "expr"
      ? [...body.slice(0, -1), { kind: "return", value: last.expr }] : body;
  };
  const baseExpr = makeExpr({
    op: cfg.emitOp,
    calls: { print: cfg.printEmit },
    nullLit: cfg.nullLit ?? "null",
    trueLit: cfg.trueLit ?? "true", falseLit: cfg.falseLit ?? "false",
    mapLit: (entries, s2) => cfg.mapStyle === "dict"
      ? `dict[${entries.map((en) => `${s2(en.key)} => ${s2(en.value)}`).join(", ")}]`
      : cfg.mapStyle === "ceylon"
        ? `map { ${entries.map((en) => `${s2(en.key)} -> ${s2(en.value)}`).join(", ")} }`
        : cfg.mapStyle === "brace"
          ? `{${entries.map((en) => `${s2(en.key)}: ${s2(en.value)}`).join(", ")}}`
          : (cfg.nullLit ?? "null"),
    arrayLit: cfg.arrayStyle === "brace" ? (items) => `{${items.join(", ")}}`
      : cfg.arrayStyle === "vec" ? (items) => `vec[${items.join(", ")}]`
      : undefined,
    lambda: (e, s2) => {
      const ps = e.params.map((p) => p.name).join(", ");
      if (Array.isArray(e.body) &&
          !(e.body.length === 1 && e.body[0]!.kind === "return")) {
        const inner = indent(stmts(dedupeLets(e.body)));
        switch (cfg.lambdaStyle) {
          case "function": return `function(${ps}) {\n${inner}\n}`;
          case "fun": return `fun(${ps}) {\n${inner}\n}`;
          case "ceylon":
            return `(${e.params.map((p) => `${typeStr(p.type, cfg.typeTable)} ${p.name}`).join(", ")}) => {\n${inner}\n}`;
          default:
            return cfg.lambdaEmit
              ? cfg.lambdaEmit(e.params.map((p) => p.name), `{\n${inner}\n}`)
              : `(${ps}) => {\n${inner}\n}`;
        }
      }
      const body = Array.isArray(e.body)
        ? s2((e.body[0] as Extract<Stmt, { kind: "return" }>).value ?? { kind: "null" })
        : s2(e.body);
      switch (cfg.lambdaStyle) {
        case "function": return `function(${ps}) { return ${body}; }`;
        case "fun": return `fun(${ps}) { ${body} }`;
        case "arrow1": return e.params.length === 1 ? `${ps} -> ${body}` : `(${ps}) -> ${body}`;
        case "ceylon": return `(${e.params.map((p) => `${typeStr(p.type, cfg.typeTable)} ${p.name}`).join(", ")}) => ${body}`;
        default: return cfg.lambdaEmit ? cfg.lambdaEmit(e.params.map((p) => p.name), body)
          : `(${ps}) => ${body}`;
      }
    },
  });
  const expr = (e: Expr): string => {
    if (e.kind === "binary" && e.op === "+" && cfg.concatOp &&
        (isStringy(e.left) || isStringy(e.right)))
      return `(${expr(e.left)} ${cfg.concatOp} ${expr(e.right)})`;
    if (e.kind === "interp" && cfg.concatOp)
      return e.parts.map((p) => typeof p === "string" ? JSON.stringify(p) : expr(p))
        .join(` ${cfg.concatOp} `);
    return baseExpr(e);
  };
  const type = (t?: Type) => typeStr(t, cfg.typeTable);
  const semi = cfg.semi === false ? "" : ";";
  const stmts = makeStmts({
    expr, type, semi,
    comment: (t) => `${cfg.comment ?? "//"} ${t}`,
    whileStmt: cfg.whileStyle === "brace-cond"
      ? (cond, body) => `while { ${cond} } {\n${indent(body)}\n}`
      : undefined,
    letDecl: (s, ex, ty) => {
      const init = s.init ? ` = ${ex(s.init)}` : "";
      if (cfg.varKw && !s.type) return `${cfg.varKw} ${s.name}${init}${semi}`;
      switch (cfg.letStyle) {
        case "type-first": return `${ty(s.type)} ${s.name}${s.init ? init : ""}${semi}`;
        case "var": return `var ${s.name}${s.type ? `: ${ty(s.type)}` : ""}${init}${semi}`;
        case "value": return s.mutable
          ? `variable ${ty(s.type)} ${s.name}${init}${semi}`
          : `value ${s.name}${s.type ? ` = ${s.init ? ex(s.init) : "null"}` : init}${semi}`;
        case "auto": return `auto ${s.name}${init}${semi}`;
        case "let-mut": return `let ${s.mutable ? "mut " : ""}${s.name}${s.type ? `: ${ty(s.type)}` : ""}${init}${semi}`;
        case "var-val": return `${s.mutable ? "var" : "val"} ${s.name}${s.type ? `: ${ty(s.type)}` : ""}${s.init ? ` := ${ex(s.init)}` : ""}${semi}`;
        case "assign": return `${cfg.varPrefix ?? ""}${s.name} = ${s.init ? ex(s.init) : (cfg.nullLit ?? "null")}${semi}`;
        default: return `let ${s.name}${s.type ? `: ${ty(s.type)}` : ""}${init}${semi}`;
      }
    },
    forEach: (s, body) => {
      if (cfg.gate?.forEach === false)
        return `${cfg.comment ?? "//"} slop T2 for-each (no form in ${lang} subset)`;
      const head = cfg.forEachStyle === "foreach-in" ? `foreach ${type({ kind: "int" })} ${s.name} in ${expr(s.iter)}`
        : cfg.forEachStyle === "foreach-as" ? `foreach (${expr(s.iter)} as $${s.name})`
        : cfg.forEachStyle === "foreach-colon" ? `foreach (${s.name} : ${expr(s.iter)})`
        : `for (${s.name} in ${expr(s.iter)})`;
      return `${head} {\n${indent(body)}\n}`;
    },
    forRange: (s, body) => {
      if (cfg.gate?.forRange === false)
        return `${cfg.comment ?? "//"} slop T2 for-range (no form in ${lang} subset)`;
      if (cfg.forRangeStyle === "foreach-range")
        return `foreach ${type({ kind: "int" })} ${s.name} in ${expr(s.from)} ${s.inclusive ? "..." : "..<"} ${expr(s.to)} {\n${indent(body)}\n}`;
      if (cfg.forRangeStyle === "for-range-in")
        return `for (${s.name} in ${expr(s.from)}..${s.inclusive ? expr(s.to) : `(${expr(s.to)} - 1)`}) {\n${indent(body)}\n}`;
      if (cfg.forRangeStyle === "while") {
        const decl = cfg.letStyle === "let-mut" ? `let mut ${s.name}` : cfg.letStyle === "var-val" ? `var ${s.name}` : `var ${s.name}`;
        const inc = cfg.letStyle === "var-val" ? `${s.name} := ${s.name} + 1`
          : cfg.letStyle === "let-mut" ? `${s.name} = ${s.name} + 1` : `${s.name} += 1`;
        const cond = `(${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to)})`;
        const head = cfg.whileStyle === "brace-cond" ? `while { ${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to)} }` : `while ${cond}`;
        return `${decl} ${cfg.letStyle === "var-val" ? ":=" : "="} ${expr(s.from)}${semi}\n${head} {\n${indent(body)}\n${indent(`${inc}${semi}`)}\n}`;
      }
      const decl = cfg.letStyle === "type-first" ? `${type({ kind: "int" })} ${s.name}`
        : cfg.letStyle === "var" ? `var ${s.name}`
        : cfg.letStyle === "let-mut" ? `let mut ${s.name}`
        : cfg.varPrefix ? `$${s.name}` : `let ${s.name}`;
      const vn = cfg.varPrefix ? cfg.varPrefix + s.name : s.name;
      const step = cfg.letStyle === "let-mut" ? `${vn} += 1` : `${vn}++`;
      return `for (${decl} = ${expr(s.from)}; ${vn} ${s.inclusive ? "<=" : "<"} ${expr(s.to)}; ${step}) {\n${indent(body)}\n}`;
    },
  });

  const paramStr = (p: Param) => {
    const nm = cfg.varPrefix ? cfg.varPrefix + p.name : p.name;
    if (cfg.paramStyle === "type-first") return `${type(p.type)} ${nm}`;
    if (cfg.paramStyle === "colon")
      return p.type || cfg.paramDefault ? `${nm}: ${type(p.type)}` : nm;
    return nm;
  };
  const fnHeader = (d: FnDecl) => {
    const params = d.params.map(paramStr).join(", ");
    const effRet = d.ret ?? (cfg.retDefault && hasReturnValue(d.body) ? T.int : undefined);
    switch (cfg.fnStyle) {
      case "type-first": return `${type(d.ret)} ${d.name}(${params})`;
      case "ballerina": return `public function ${d.name}(${params})${effRet ? ` returns ${type(effRet)}` : ""}`;
      case "fn-type-first": return `fn ${type(d.ret)} ${d.name}(${params})`;
      case "let-arrow": return `let ${d.name} = (${params}) =>`;
      case "def-colon-eq": return `def ${d.name}(${params})${effRet ? `: ${type(effRet)}` : ""} =`;
      default: {
        const ret = cfg.retStyle === "arrow" && effRet ? ` -> ${type(effRet)}`
          : cfg.retStyle === "colon" && effRet ? `: ${type(effRet)}` : "";
        return `${cfg.fnKw ?? "fn"} ${d.name}(${params})${ret}`;
      }
    }
  };
  const fixAssign = (ss: Stmt[]): Stmt[] => !cfg.assignOp ? ss : ss.map((st) => {
    if (st.kind === "assign" && st.op === "=") return { ...st, op: cfg.assignOp! };
    if (st.kind === "if") return { ...st, then: fixAssign(st.then),
      else: st.else ? fixAssign(st.else) : undefined };
    if (st.kind === "while" || st.kind === "forRange" || st.kind === "forEach" || st.kind === "forC")
      return { ...st, body: fixAssign(st.body) };
    return st;
  });
  const fnStr = (d: FnDecl, losses: Losses) => {
    let body = dedupeLets(fixAssign(d.body));
    if (cfg.varPrefix) body = renameNames(body, (n) => cfg.varPrefix! + n);
    let inner: string;
    if (cfg.tailReturn && body.length && body[body.length - 1]!.kind === "return") {
      const last = body[body.length - 1] as Extract<Stmt, { kind: "return" }>;
      const head = stmts(body.slice(0, -1));
      inner = [head, last.value ? expr(last.value) : ""].filter(Boolean).join("\n");
    } else inner = stmts(body);
    if (cfg.fnStyle === "let-arrow")
      return `${fnHeader(d)} {\n${indent(inner)}\n}${semi}`;
    if (cfg.fnStyle === "def-colon-eq")
      return `${fnHeader(d)} {\n${indent(inner)}\n}`;
    void losses;
    return `${fnHeader(d)} {\n${indent(inner)}\n}`;
  };

  return definePreset({
    schema: "slop.preset/1", id: `lang/${lang}`, name: cfg.name,
    extensions: cfg.extensions, semantics: cfg.semantics,
    lift(source) {
      const losses = new Losses();
      if (source.includes("\0")) {
        losses.t2(`${lang}/binary`, "binary/compiled content is not source; refusing");
        return { module: { decls: [{ kind: "native", source: "<binary>", lang }] }, losses };
      }
      scanT2(source, lang, losses, cfg.scans);
      let src = cfg.preLift ? cfg.preLift(source) : source;
      if (cfg.varPrefix) src = src.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, "$1");
      const bp = new BraceParser(src, liftCfg, losses);
      const p = bp.p;
      const decls: Decl[] = [];
      const skipToSemi = () => { while (!p.eof() && !p.is(";")) p.next(); p.match(";"); };
      while (!p.eof()) {
        if (p.match(";")) continue;
        const tok = p.peek();
        if (tok.kind === "comment") {
          p.next();
          const text = tok.value.trim();
          if (text && text !== "strict") decls.push({ kind: "comment", text });
          continue;
        }
        // attributes <<__EntryPoint>> / @annotation / #[...]
        if (p.is("<<")) {
          while (!p.eof() && !p.is(">>")) p.next();
          p.next(); continue;
        }
        if (p.is("@") || p.is("#")) { p.next(); if (p.peek().kind === "ident") p.next(); continue; }
        if (["import", "using", "module", "package", "namespace", "include"].includes(tok.value)) {
          const kw = p.next().value;
          const parts: string[] = [];
          while (!p.eof() && !p.is(";") && !p.is("{")) parts.push(p.next().value);
          p.match(";");
          decls.push({ kind: "import", source: parts.join("") || kw });
          continue;
        }
        // Inko entry wrapper: class async Main { fn async main { ... } }
        if (cfg.entry === "inko-main" && p.is("class")) {
          const save = p.pos;
          p.next();
          if (p.is("async")) p.next();
          if (p.is("Main") && p.peek(1).value === "{") {
            p.next(); p.expect("{");
            if (p.is("fn")) p.next();
            if (p.is("async")) p.next();
            p.expect("main");
            const body = bp.block();
            p.expect("}");
            decls.push({ kind: "fn", name: "_main", params: [], body });
            continue;
          }
          p.pos = save;
        }
        // modifiers
        const mods: string[] = [];
        while (["pub", "public", "private", "protected", "static", "shared",
                "export", "async", "final", "override", "extern"].includes(p.peek().value))
          mods.push(p.next().value);
        if (mods.includes("async"))
          losses.t2(`${lang}/async-fn`, "async function is outside the subset");
        try {
          if (cfg.fnStyle === "let-arrow" && p.is("let") &&
              p.peek(1).kind === "ident" && p.peek(2).value === "=" && p.peek(3).value === "(") {
            p.next();
            const name = p.ident();
            p.expect("=");
            const params = bp.params("space");
            p.expect("=>");
            let body: Stmt[];
            if (p.is("{")) body = tailFix(bp.block());
            else { body = [{ kind: "return", value: bp.expr() }]; p.match(";"); }
            decls.push({ kind: "fn", name, params, body });
            continue;
          }
          if (cfg.fnKw && p.is(cfg.fnKw)) {
            p.next();
            let preRet: Type | undefined;
            if (cfg.fnStyle === "fn-type-first") preRet = bp.type();
            const name = p.ident();
            const params = bp.params(cfg.paramStyle === "bare" ? "space" : cfg.paramStyle);
            let ret: Type | undefined = preRet;
            if (p.match("->") || (cfg.retStyle === "colon" && p.match(":"))) ret = bp.type();
            else if (p.is("returns")) { p.next(); ret = bp.type(); }
            if (p.match("=")) { // def f(...): T = expr  (Flix)
              if (p.is("{")) {
                const body = tailFix(bp.block());
                decls.push({ kind: "fn", name, params, ret, body });
              } else {
                const value = bp.expr();
                p.match(";");
                decls.push({ kind: "fn", name, params, ret, body: [{ kind: "return", value }] });
              }
              continue;
            }
            if (p.is("{")) {
              const body = tailFix(bp.block());
              decls.push({ kind: "fn", name, params, ret, body });
              continue;
            }
            if (p.match(";")) { // prototype / interface decl: recorded, not a body
              losses.t1(`${lang}/prototype`, `prototype ${name} has no body; dropped with report`);
              continue;
            }
            throw new Error(`expected body for ${name}`);
          }
          if (cfg.fnStyle === "type-first" || cfg.fnStyle === "ballerina") {
            // const Type name = expr; / const name = expr;
            if (p.is(cfg.constKw ?? "const")) {
              p.next();
              let type: Type | undefined;
              if (p.peek().kind === "ident" && p.peek(1).kind === "ident") type = bp.type();
              const name = p.ident();
              p.expect("=");
              const value = bp.expr();
              p.match(";");
              decls.push({ kind: "const", name, type, value });
              continue;
            }
            // Type name(params) { } | Type name = expr; (global) | value/variable decl
            if (p.is("value") || p.is("variable")) {
              const kw = p.next().value;
              let type: Type | undefined;
              if (kw === "variable" && p.peek().kind === "ident" && p.peek(1).kind === "ident")
                type = bp.type();
              const name = p.ident();
              let init: Expr | undefined;
              if (p.match("=")) init = bp.expr();
              p.match(";");
              pushMain(decls, { kind: "let", name, type, mutable: kw === "variable", init });
              continue;
            }
            const save = p.pos;
            const ret = bp.type();
            if (p.peek().kind === "ident") {
              const name = p.ident();
              if (p.is("(")) {
                const params = bp.params("type-first");
                let r = ret;
                if (p.is("returns")) { p.next(); r = bp.type(); }
                if (p.match("=>")) {
                  const value = bp.expr();
                  p.match(";");
                  decls.push({ kind: "fn", name, params, ret: r, body: [{ kind: "return", value }] });
                  continue;
                }
                if (p.is("{")) {
                  const body = bp.block();
                  decls.push({ kind: "fn",
                    name: cfg.entry === "run" && name === "run" ? "_main" : name,
                    params, ret: r, body });
                  continue;
                }
                if (p.match(";")) {
                  losses.t1(`${lang}/prototype`, `prototype ${name} has no body; dropped with report`);
                  continue;
                }
              }
              // global variable: Type name (= expr)?;
              let init: Expr | undefined;
              if (p.match("=")) init = bp.expr();
              p.match(";");
              pushMain(decls, { kind: "let", name, type: ret, mutable: true, init });
              continue;
            }
            p.pos = save;
          }
          // top-level statement
          for (const s of bp.stmt()) pushMain(decls, s);
        } catch (e) {
          losses.t2(`${lang}/parse`, `unparsed declaration: ${(e as Error).message}`);
          // resync at next semicolon / closing brace
          let depth = 0;
          while (!p.eof()) {
            const v = p.next().value;
            if (v === "{") depth++;
            else if (v === "}") { if (depth === 0) break; depth--; if (depth === 0) break; }
            else if (v === ";" && depth === 0) break;
          }
          decls.push({ kind: "native", source: "<unparsed>", lang });
        }
      }
      if (cfg.printNote && hasPrint({ decls }))
        losses.t1(`${lang}/print`, cfg.printNote);
      return { module: { decls: canonicalForRange(decls) }, losses };
    },
    emit(module0) {
      const losses = new Losses();
      const caps = {
        lambda: cfg.lambda ?? !!cfg.lambdaStyle,
        map: !!cfg.mapStyle && cfg.mapStyle !== "none",
        array: cfg.arrayStyle !== "none",
        ...(cfg.gate?.lambda !== undefined ? { lambda: cfg.gate.lambda } : {}),
        ...(cfg.gate?.map !== undefined ? { map: cfg.gate.map } : {}),
        ...(cfg.gate?.array !== undefined ? { array: cfg.gate.array } : {}),
      };
      let module = lowerForEmit(module0, lang, losses, {
        ...caps, repr: caps.map ? "map" : caps.array ? "array" : "none",
      });
      if (cfg.compound === false) module = expandCompoundModule(module);
      emitGate(module, lang, losses, {
        lambda: cfg.lambda ?? !!cfg.lambdaStyle,
        map: !!cfg.mapStyle && cfg.mapStyle !== "none",
        array: cfg.arrayStyle !== "none",
        ...cfg.gate,
      });
      if (cfg.printNote && hasPrint(module))
        losses.t1(`${lang}/print`, cfg.printNote);
      const { main, rest } = splitEntry(module);
      const out: string[] = [];
      if (cfg.header && !rest.some((d) => d.kind === "import")) {
        out.push(cfg.header);
        if (cfg.headerNote) losses.t1(`${lang}/header`, cfg.headerNote);
      }
      for (const d of rest) {
        switch (d.kind) {
          case "fn": out.push(fnStr(d, losses)); break;
          case "const":
            out.push(cfg.fnStyle === "let-arrow" || cfg.letStyle === "let"
              ? `let ${d.name} = ${expr(d.value)}${semi}`
              : `const ${type(d.type)} ${d.name} = ${expr(d.value)}${semi}`);
            break;
          case "import":
            losses.t1(`${lang}/import`, `import "${d.source}" carried verbatim-ish; check module path`);
            out.push(`import ${d.source}${semi}`);
            break;
          case "comment": out.push(`${cfg.comment ?? "//"} ${d.text}`); break;
          case "native": out.push(`${cfg.comment ?? "//"} slop T2 native ${d.lang}: ${d.source}`); break;
          default:
            losses.t2(`${lang}/${d.kind}`, `${d.kind} decl has no form in the ${lang} subset`);
            out.push(`${cfg.comment ?? "//"} slop T2 ${d.kind} ${"name" in d ? d.name : ""}`);
        }
      }
      if (main) {
        let body = dedupeLets(fixAssign(main.body));
        if (cfg.varPrefix) body = renameNames(body, (n) => cfg.varPrefix! + n);
        const inner = stmts(body);
        if (cfg.entry === "top") {
          if (inner) out.push(inner);
        } else if (cfg.entry === "run") {
          out.push(`shared void run() {\n${indent(inner)}\n}`);
        } else if (cfg.entry === "entrypoint") {
          out.push(`<<__EntryPoint>>\nfunction main(): void {\n${indent(inner)}\n}`);
        } else if (cfg.entry === "inko-main") {
          out.push(`class async Main {\n  fn async main {\n${indent(inner, 2)}\n  }\n}`);
        } else {
          const ret = main.ret ?? (cfg.mainRet === "int" ? { kind: "int" } as Type
            : cfg.mainRet ? T.named(cfg.mainRet) : undefined);
          const needsZero = cfg.mainRet === "int" &&
            !body.some((s) => s.kind === "return");
          const mainFn: FnDecl = {
            kind: "fn", name: "main", params: main.params, ret,
            body: needsZero ? [...main.body, { kind: "return", value: { kind: "int", value: 0 } }] : main.body,
          };
          // fnStr re-applies varPrefix; body already prefixed only for `inner`
          out.push(fnStr(mainFn, losses));
        }
      }
      return { code: out.filter((s) => s.length).join("\n\n") + "\n", losses };
    },
  });
}

// ---------------------------------------------------------------- indent family
// GDScript / Bend / Lobster: colon headers, indented blocks.
type IndentCfg = {
  id: string; name: string; extensions: string[]; semantics: Semantics;
  fnKw: string;               // func / def
  letKw?: string;             // var / let / undefined = plain assignment
  entry: "ready" | "main" | "top";
  print: boolean;             // false = print refuses T2 (Bend IO)
  loop: boolean;              // false = no while/for (Bend)
  trueLit: string; falseLit: string; nullLit: string;
  types: Record<string, Type>; typeTable: TypeTable;
  comment: string;
  scans: T2Pat[];
  gate?: Parameters<typeof emitGate>[3];
  lambda?: boolean;   // GDScript func(y): return ...
  map?: boolean;      // GDScript dictionary literal
  ternary?: boolean;  // a if cond else b (GDScript/Bend)
  concatOp?: string;
};

function indentPreset(cfg: IndentCfg): LanguagePreset {
  const lang = cfg.id;
  const liftCfg: LiftCfg = {
    lang, types: cfg.types, liftCalls: { print: "print" },
    keywords: {
      true: { kind: "bool", value: true }, True: { kind: "bool", value: true },
      false: { kind: "bool", value: false }, False: { kind: "bool", value: false },
      null: { kind: "null" }, None: { kind: "null" }, nil: { kind: "null" },
    },
    opMap: { and: "&&", or: "||", not: "!" },
    primaryHook: (pp) => {
      if (!cfg.lambda || !pp.is("func") || pp.peek(1).value !== "(") return null;
      const save = pp.pos;
      pp.next(); pp.next();
      const params: Param[] = [];
      while (!pp.is(")") && !pp.eof()) {
        params.push({ name: pp.ident() });
        if (pp.match(":")) pp.ident();
        if (!pp.match(",")) break;
      }
      if (!pp.match(")") || !pp.match(":")) { pp.pos = save; return null; }
      pp.match("return");
      return { kind: "lambda", params, body: pp.parseExpr() };
    },
  };
  const baseExpr = makeExpr({
    calls: { print: "print" }, nullLit: cfg.nullLit,
    trueLit: cfg.trueLit, falseLit: cfg.falseLit,
    op: { "&&": "and", "||": "or", "!": "not " },
    mapLit: (entries, s2) => cfg.map
      ? `{${entries.map((en) => `${s2(en.key)}: ${s2(en.value)}`).join(", ")}}`
      : cfg.nullLit,
    lambda: (e, s2) => {
      const body = Array.isArray(e.body)
        ? (e.body.length === 1 && e.body[0]!.kind === "return"
            ? s2((e.body[0] as Extract<Stmt, { kind: "return" }>).value ?? { kind: "null" })
            : cfg.nullLit)
        : s2(e.body);
      return `func(${e.params.map((pp) => pp.name).join(", ")}): return ${body}`;
    },
  });
  const expr = (e: Expr): string => {
    if (e.kind === "ternary" && cfg.ternary)
      return `(${expr(e.then)} if ${expr(e.cond)} else ${expr(e.else)})`;
    if (e.kind === "binary" && e.op === "+" && cfg.concatOp &&
        (isStringy(e.left) || isStringy(e.right)))
      return `(${expr(e.left)} ${cfg.concatOp} ${expr(e.right)})`;
    return baseExpr(e);
  };
  const type = (t?: Type) => typeStr(t, cfg.typeTable);
  const parseE = (src: string, _cfg: LiftCfg, losses: Losses): Expr => {
    if (cfg.ternary) {
      let t = src.trim();
      while (t.startsWith("(") && t.endsWith(")")) {
        let depth = 0, wraps = true;
        for (let k = 0; k < t.length; k++) {
          if (t[k] === "(") depth++;
          if (t[k] === ")") depth--;
          if (depth === 0 && k < t.length - 1) { wraps = false; break; }
        }
        if (!wraps) break;
        t = t.slice(1, -1).trim();
      }
      const m = t.match(/^(.+?)\s+if\s+(.+?)\s+else\s+(.+)$/);
      if (m && !/^(if|while|for)\b/.test(t))
        return { kind: "ternary", cond: parseE(m[2]!, _cfg, losses),
          then: parseE(m[1]!, _cfg, losses), else: parseE(m[3]!, _cfg, losses) };
    }
    return parseExprStr(src, liftCfg, losses);
  };

  type Line = { indent: number; text: string };
  const linesOf = (src: string): Line[] => {
    const out: Line[] = [];
    for (const raw of stripComments(src, [cfg.comment], []).split("\n")) {
      if (!raw.trim()) continue;
      const ind = raw.length - raw.trimStart().length;
      out.push({ indent: ind, text: raw.trim() });
    }
    return out;
  };

  function parseBlock(lines: Line[], i: { n: number }, minIndent: number, losses: Losses): Stmt[] {
    const out: Stmt[] = [];
    while (i.n < lines.length && lines[i.n]!.indent >= minIndent) {
      const line = lines[i.n]!;
      const text = line.text;
      if (minIndent === 0 && line.indent === 0 && out.length &&
          new RegExp(`^${cfg.fnKw}\\s+[A-Za-z_]\\w*\\s*\\(`).test(text)) break;
      const childIndent = () => {
        // block body indent = next line's indent if deeper
        return i.n < lines.length && lines[i.n]!.indent > line.indent
          ? lines[i.n]!.indent : line.indent + 1;
      };
      const subBlock = (inline?: string): Stmt[] => {
        if (inline && inline.trim())
          return parseBlock([{ indent: line.indent + 1, text: inline.trim() }], { n: 0 }, line.indent + 1, losses);
        return parseBlock(lines, i, childIndent(), losses);
      };
      let m: RegExpMatchArray | null;
      if ((m = text.match(/^if\s+(.+?):\s*(.*)$/))) {
        i.n++;
        const cond = parseE(m[1]!, liftCfg, losses);
        const then = subBlock(m[2]);
        let els: Stmt[] | undefined;
        // elif chain / else
        const chain: { cond: Expr; body: Stmt[] }[] = [];
        while (i.n < lines.length && lines[i.n]!.indent === line.indent &&
               /^elif\s+.+:\s*/.test(lines[i.n]!.text)) {
          const em = lines[i.n]!.text.match(/^elif\s+(.+?):\s*(.*)$/)!;
          i.n++;
          chain.push({ cond: parseE(em[1]!, liftCfg, losses), body: subBlock(em[2]) });
        }
        if (i.n < lines.length && lines[i.n]!.indent === line.indent &&
            /^else\s*:\s*(.*)$/.test(lines[i.n]!.text)) {
          const em = lines[i.n]!.text.match(/^else\s*:\s*(.*)$/)!;
          i.n++;
          els = subBlock(em[1]);
        }
        let node: Stmt = { kind: "if", cond, then, else: els };
        for (let k = chain.length - 1; k >= 0; k--)
          node = { kind: "if", cond, then, else: [{ kind: "if", cond: chain[k]!.cond, then: chain[k]!.body, else: node.else }] };
        out.push(node);
      } else if ((m = text.match(/^while\s+(.+?):\s*(.*)$/))) {
        i.n++;
        out.push({ kind: "while", cond: parseE(m[1]!, liftCfg, losses), body: subBlock(m[2]) });
      } else if ((m = text.match(/^for\s+([A-Za-z_]\w*)\s+in\s+(.+?):\s*(.*)$/))) {
        i.n++;
        const iterSrc = m[2]!.trim();
        const range = iterSrc.match(/^range\((.*)\)$/);
        const body = subBlock(m[3]);
        if (range) {
          const args = range[1]!.split(",").map((a) => parseE(a.trim(), liftCfg, losses));
          out.push({
            kind: "forRange", name: m[1]!,
            from: args.length > 1 ? args[0]! : { kind: "int", value: 0 },
            to: args.length > 1 ? args[1]! : args[0]!, body,
          });
        } else {
          out.push({ kind: "forEach", name: m[1]!, iter: parseE(iterSrc, liftCfg, losses), body });
        }
      } else if ((m = text.match(/^return(?:\s+(.+))?$/))) {
        i.n++;
        out.push({ kind: "return", value: m[1] ? parseE(m[1], liftCfg, losses) : undefined });
      } else if (text === "break" || text === "continue" || text === "pass") {
        i.n++;
        if (text !== "pass") out.push({ kind: text });
      } else if ((m = text.match(/^(?:var|let|const|local)\s+([A-Za-z_]\w*)(?:\s*:\s*([A-Za-z_][\w\[\]]*))?(?:\s*=\s*(.+))?$/))) {
        i.n++;
        out.push({
          kind: "let", name: m[1]!, mutable: !text.startsWith("const"),
          type: m[2] ? cfg.types[m[2]] ?? T.named(m[2]) : undefined,
          init: m[3] ? parseE(m[3], liftCfg, losses) : undefined,
        });
      } else if ((m = text.match(/^([A-Za-z_][\w.]*)\s*(\+|-|\*|\/)?=(?!=)\s*(.+)$/))) {
        i.n++;
        const target = parseE(m[1]!, liftCfg, losses);
        out.push({
          kind: "assign", target, op: m[2] ? `${m[2]}=` : "=",
          value: parseE(m[3]!, liftCfg, losses),
        });
      } else {
        i.n++;
        out.push({ kind: "expr", expr: parseE(text.replace(/;$/, ""), liftCfg, losses) });
      }
    }
    return out;
  }

  const emitStmts = (ss: Stmt[], depth: number): string[] => {
    const pad = "    ".repeat(depth);
    const out: string[] = [];
    for (const s of ss) {
      switch (s.kind) {
        case "let":
          out.push(cfg.letKw
            ? `${pad}${cfg.letKw} ${s.name}${s.type ? `: ${type(s.type)}` : ""}${s.init ? ` = ${expr(s.init)}` : ""}`
            : `${pad}${s.name} = ${s.init ? expr(s.init) : cfg.nullLit}`);
          break;
        case "assign": out.push(`${pad}${expr(s.target)} ${s.op} ${expr(s.value)}`); break;
        case "return": out.push(`${pad}return${s.value ? ` ${expr(s.value)}` : ""}`); break;
        case "expr":
          if (!cfg.print && s.expr.kind === "call" && flattenName(s.expr.callee) === "print")
            out.push(`${pad}${cfg.comment} slop T2 output (effect-threaded)`);
          else out.push(`${pad}${expr(s.expr)}`);
          break;
        case "if": {
          out.push(`${pad}if ${expr(s.cond)}:`);
          out.push(...emitStmts(s.then.length ? s.then : [{ kind: "expr", expr: { kind: "name", name: "pass" } }], depth + 1));
          if (s.else?.length) {
            if (s.else.length === 1 && s.else[0]!.kind === "if") {
              const inner = emitStmts(s.else, depth);
              inner[0] = inner[0]!.replace(/^(\s*)if /, "$1elif ");
              out.push(...inner);
            } else {
              out.push(`${pad}else:`);
              out.push(...emitStmts(s.else, depth + 1));
            }
          }
          break;
        }
        case "while":
          if (!cfg.loop) { out.push(`${pad}${cfg.comment} slop T2 iteration (recursion required)`); break; }
          out.push(`${pad}while ${expr(s.cond)}:`);
          out.push(...emitStmts(s.body, depth + 1));
          break;
        case "forRange":
          if (!cfg.loop) { out.push(`${pad}${cfg.comment} slop T2 counted iteration (recursion required)`); break; }
          out.push(`${pad}for ${s.name} in range(${expr(s.from)}, ${s.inclusive ? `(${expr(s.to)} + 1)` : expr(s.to)}):`);
          out.push(...emitStmts(s.body, depth + 1));
          break;
        case "forEach":
          if (!cfg.loop) { out.push(`${pad}${cfg.comment} slop T2 collection iteration (recursion required)`); break; }
          out.push(`${pad}for ${s.name} in ${expr(s.iter)}:`);
          out.push(...emitStmts(s.body, depth + 1));
          break;
        case "forC": {
          if (s.init) out.push(...emitStmts([s.init], depth));
          out.push(`${pad}while ${s.cond ? expr(s.cond) : cfg.trueLit}:`);
          out.push(...emitStmts(s.body, depth + 1));
          if (s.step) out.push(...emitStmts([s.step], depth + 1));
          break;
        }
        case "break": case "continue": out.push(`${pad}${s.kind}`); break;
        case "comment": out.push(`${pad}${cfg.comment} ${s.text}`); break;
        case "native": out.push(`${pad}${cfg.comment} slop T2 native ${s.lang}: ${s.source}`); break;
        default: out.push(`${pad}${cfg.comment} slop T2 ${s.kind}`);
      }
    }
    return out;
  };

  return definePreset({
    schema: "slop.preset/1", id: `lang/${lang}`, name: cfg.name,
    extensions: cfg.extensions, semantics: cfg.semantics,
    lift(source) {
      const losses = new Losses();
      scanT2(source, lang, losses, cfg.scans);
      const lines = linesOf(source);
      const decls: Decl[] = [];
      const i = { n: 0 };
      while (i.n < lines.length) {
        const line = lines[i.n]!;
        const fnRe = new RegExp(
          `^${cfg.fnKw}\\s+([A-Za-z_]\\w*)\\s*\\(([^)]*)\\)\\s*(?:->\\s*([A-Za-z_][\\w\\[\\]]*))?\\s*:\\s*(.*)$`);
        const m = line.text.match(fnRe);
        if (m && line.indent === 0) {
          i.n++;
          const params: Param[] = m[2]!.trim()
            ? m[2]!.split(",").map((p) => {
                const [nm, ty] = p.split(":").map((x) => x.trim());
                return { name: nm!, type: ty ? cfg.types[ty] ?? T.named(ty) : undefined };
              })
            : [];
          const body = m[4]!.trim()
            ? parseBlock([{ indent: 1, text: m[4]!.trim() }], { n: 0 }, 1, losses)
            : parseBlock(lines, i,
                i.n < lines.length && lines[i.n]!.indent > 0 ? lines[i.n]!.indent : 1, losses);
          const name = cfg.entry === "ready" && m[1] === "_ready" ? "_main" : m[1]!;
          decls.push({
            kind: "fn", name, params, body,
            ret: m[3] ? cfg.types[m[3]] ?? T.named(m[3]) : undefined,
          });
        } else if (/^(extends|class_name|signal|enum|class)\b/.test(line.text)) {
          losses.t2(`${lang}/${line.text.split(/\s/)[0]}`, "declaration outside the subset");
          decls.push({ kind: "native", source: line.text, lang });
          i.n++;
          while (i.n < lines.length && lines[i.n]!.indent > line.indent) i.n++;
        } else if (/^(?:const|var|let)\s+[A-Za-z_]\w*\s*=/.test(line.text) && line.indent === 0 &&
                   cfg.entry !== "top") {
          // top-level member variable -> const decl if const, else _main let
          const stmts = parseBlock(lines, i, 0, losses);
          for (const s of stmts) pushMain(decls, s);
          break;
        } else {
          const stmts = parseBlock(lines, i, 0, losses);
          for (const s of stmts) pushMain(decls, s);
          break;
        }
      }
      return { module: { decls }, losses };
    },
    emit(module0) {
      const losses = new Losses();
      const module = lowerForEmit(module0, lang, losses, {
        lambda: !!cfg.lambda, map: !!cfg.map, array: true,
        repr: cfg.map ? "map" : "array",
        skipLowerModule: !!cfg.ternary,
      });
      emitGate(module, lang, losses, {
        print: cfg.print, loop: cfg.loop,
        lambda: !!cfg.lambda, map: !!cfg.map, ...cfg.gate,
      });
      const { main, rest } = splitEntry(module);
      const out: string[] = [];
      const fnStr = (d: FnDecl) => {
        const params = d.params
          .map((p) => p.type ? `${p.name}: ${type(p.type)}` : p.name).join(", ");
        const head = `${cfg.fnKw} ${d.name}(${params})${d.ret ? ` -> ${type(d.ret)}` : ""}:`;
        const body = emitStmts(d.body.length ? dedupeLets(d.body) : [{ kind: "return" }], 1);
        return [head, ...body].join("\n");
      };
      for (const d of rest) {
        if (d.kind === "fn") out.push(fnStr(d));
        else if (d.kind === "const") out.push(`const ${d.name} = ${expr(d.value)}`);
        else if (d.kind === "comment") out.push(`${cfg.comment} ${d.text}`);
        else if (d.kind === "import") {
          losses.t1(`${lang}/import`, `import "${d.source}" has no direct form; carried as comment`);
          out.push(`${cfg.comment} import ${d.source}`);
        } else {
          losses.t2(`${lang}/${d.kind}`, `${d.kind} decl has no form in the ${lang} subset`);
          out.push(`${cfg.comment} slop T2 ${d.kind}`);
        }
      }
      if (main) {
        if (cfg.entry === "top") out.push(...emitStmts(dedupeLets(main.body), 0));
        else if (cfg.entry === "ready")
          out.push(fnStr({ ...main, name: "_ready", params: [], ret: undefined }));
        else out.push(fnStr({ ...main, name: "main", params: main.params, ret: main.ret }));
      }
      return { code: out.join("\n\n") + "\n", losses };
    },
  });
}

// ---------------------------------------------------------------- lisp family
// Carp / Emacs Lisp / Hy / Janet: s-expression forms.
type Sexpr = string | number | boolean | null | Sexpr[] | { str: string } | { kw: string };
type LispCfg = {
  id: string; name: string; extensions: string[]; semantics: Semantics;
  defnKw: string;             // defn / defun
  paramBrackets: "[]" | "()";
  setKw: string;              // setv / setq / set / set!
  defKw: string;              // def / defvar / var
  printLift: string[]; printEmit: string;
  trueLit: string; falseLit: string; nullLit: string;
  forStyle: "hy" | "janet" | "carp" | "dolist";
  returnKw?: string;          // hy only; others tail-value
  printNote?: string;
  comment: string;
  scans: T2Pat[];
  gate?: Parameters<typeof emitGate>[3];
};

function tokenizeSexpr(src: string, comment: string): string[] {
  const toks: string[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s|,/.test(c)) { i++; continue; }
    if (src.startsWith(comment, i)) { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === '"') {
      let j = i + 1, val = "";
      while (j < src.length && src[j] !== '"') {
        if (src[j] === "\\") { val += src[j + 1] === "n" ? "\n" : src[j + 1]; j += 2; }
        else val += src[j++];
      }
      toks.push(JSON.stringify(val));
      i = j + 1; continue;
    }
    if ("()[]{}".includes(c)) { toks.push(c); i++; continue; }
    let j = i;
    while (j < src.length && !/[\s,()\[\]{}";]/.test(src[j]!)) j++;
    if (j === i) { i++; continue; }
    toks.push(src.slice(i, j));
    i = j;
  }
  return toks;
}
function parseSexprs(src: string, comment: string): Sexpr[] {
  const toks = tokenizeSexpr(src, comment);
  let pos = 0;
  const parseOne = (): Sexpr => {
    const t = toks[pos++]!;
    if (t === "(" || t === "[" || t === "{") {
      const close = t === "(" ? ")" : t === "[" ? "]" : "}";
      const items: Sexpr[] = [t === "(" ? "(" : t === "[" ? "[" : "{"];
      while (pos < toks.length && toks[pos] !== close) items.push(parseOne());
      pos++; // close
      return items;
    }
    if (t.startsWith('"')) return { str: JSON.parse(t) as string };
    if (/^-?\d+$/.test(t)) return parseInt(t);
    if (/^-?\d+\.\d+$/.test(t)) return parseFloat(t);
    return t;
  };
  const out: Sexpr[] = [];
  while (pos < toks.length) out.push(parseOne());
  return out;
}
const isList = (x: Sexpr): x is Sexpr[] => Array.isArray(x) && x[0] === "(";
const isVec = (x: Sexpr): x is Sexpr[] => Array.isArray(x) && x[0] === "[";
const head = (x: Sexpr): string | undefined =>
  isList(x) && typeof x[1] === "string" ? x[1] : undefined;

function lispPreset(cfg: LispCfg): LanguagePreset {
  const lang = cfg.id;
  const BINOPS: Record<string, string> = {
    "+": "+", "-": "-", "*": "*", "/": "/", "%": "%", "mod": "%",
    "=": "==", "==": "==", "!=": "!=", "not=": "!=", "<": "<", ">": ">",
    "<=": "<=", ">=": ">=", "and": "&&", "or": "||",
    "eq": "==", "equal": "==", "string=": "==", "**": "**", "pow": "**",
  };
  const OP_EMIT: Record<string, string> = {
    "==": cfg.id === "hy" ? "=" : cfg.id === "emacs-lisp" ? "=" : "=",
    "&&": "and", "||": "or", "%": cfg.id === "janet" ? "%" : "mod",
  };

  function toExpr(x: Sexpr, losses: Losses): Expr {
    if (typeof x === "number")
      return Number.isInteger(x) ? { kind: "int", value: x } : { kind: "float", value: x };
    if (x && typeof x === "object" && "str" in x) return { kind: "string", value: x.str };
    if (typeof x === "string") {
      if (x === cfg.trueLit || x === "true" || x === "True" || x === "t")
        return { kind: "bool", value: true };
      if (x === cfg.falseLit || x === "false" || x === "False")
        return { kind: "bool", value: false };
      if (x === cfg.nullLit || x === "nil" || x === "None" || x === "null")
        return { kind: "null" };
      if (x.startsWith(":") || x.startsWith("'")) {
        losses.t1(`${lang}/keyword`, `keyword/symbol ${x} lifted as string`);
        return { kind: "string", value: x.replace(/^[:']/, "") };
      }
      const parts = x.split(".");
      if (parts.length > 1 && parts.every((pp) => /^[A-Za-z_]\w*$/.test(pp))) {
        let acc: Expr = { kind: "name", name: parts[0]!.replace(/-/g, "_") };
        for (const pp of parts.slice(1))
          acc = { kind: "member", object: acc, name: pp.replace(/-/g, "_") };
        return acc;
      }
      return { kind: "name", name: x.replace(/-/g, "_") };
    }
    if (isVec(x)) return { kind: "array", items: x.slice(1).map((i) => toExpr(i, losses)) };
    if (Array.isArray(x) && x[0] === "{") {
      const entries: { key: Expr; value: Expr }[] = [];
      for (let k = 1; k + 1 < x.length; k += 2)
        entries.push({ key: toExpr(x[k]!, losses), value: toExpr(x[k + 1]!, losses) });
      return { kind: "map", entries };
    }
    if (isList(x)) {
      const h = head(x);
      const args = x.slice(2);
      if (!h && (isList(x[1]!) || isVec(x[1]!)))
        return { kind: "call", callee: toExpr(x[1]!, losses),
                 args: args.map((a) => toExpr(a, losses)) };
      if (h === "vector" || h === "list")
        return { kind: "array", items: args.map((a) => toExpr(a, losses)) };
      if (h && h in BINOPS) {
        if (args.length === 1 && h === "-")
          return { kind: "unary", op: "-", expr: toExpr(args[0]!, losses) };
        let acc = toExpr(args[0]!, losses);
        for (const a of args.slice(1))
          acc = { kind: "binary", op: BINOPS[h]!, left: acc, right: toExpr(a, losses) };
        return acc;
      }
      if (h === "not") return { kind: "unary", op: "!", expr: toExpr(args[0]!, losses) };
      if (h === "if") {
        return { kind: "ternary", cond: toExpr(args[0]!, losses),
          then: toExpr(args[1]!, losses),
          else: args[2] !== undefined ? toExpr(args[2], losses) : { kind: "null" } };
      }
      if (h === "cond") {
        // (cond (c1 v1) (else v2)) -> nested ternary
        let acc: Expr = { kind: "null" };
        for (let k = args.length - 1; k >= 0; k--) {
          const clause = args[k]!;
          if (!isList(clause)) continue;
          const c = clause[1];
          const v = clause[2] !== undefined ? toExpr(clause[2], losses) : { kind: "null" } as Expr;
          acc = c === "else" || c === "t" || c === true as unknown
            ? v
            : { kind: "ternary", cond: toExpr(c as Sexpr, losses), then: v, else: acc };
        }
        return acc;
      }
      if (h === "fn" || h === "lambda") {
        const paramsRaw = isVec(args[0]!) || isList(args[0]!) ? args[0]!.slice(1) : [];
        const params: Param[] = paramsRaw
          .filter((p): p is string => typeof p === "string")
          .map((p) => ({ name: p.replace(/-/g, "_") }));
        const body = args.slice(1);
        return {
          kind: "lambda", params,
          body: body.length === 1 ? toExpr(body[0]!, losses) : toStmts(body, losses),
        };
      }
      if ((h === "get" || h === "aref") && args.length === 2) {
        const obj = toExpr(args[0]!, losses);
        const key = toExpr(args[1]!, losses);
        if (key.kind === "string" && /^[A-Za-z_]\w*$/.test(key.value) && h === "get")
          return { kind: "member", object: obj, name: key.value };
        return { kind: "index", object: obj, index: key };
      }
      if (h && cfg.printLift.includes(h))
        return { kind: "call", callee: { kind: "name", name: "print" },
                 args: args.map((a) => toExpr(a, losses)) };
      if (h) {
        // dotted member call (IO.println, string/join) keeps member shape
        const parts = h.split(/[./]/);
        let callee: Expr = { kind: "name", name: parts[0]!.replace(/-/g, "_") };
        for (const p of parts.slice(1))
          callee = { kind: "member", object: callee, name: p.replace(/-/g, "_") };
        return { kind: "call", callee, args: args.map((a) => toExpr(a, losses)) };
      }
    }
    losses.t2(`${lang}/parse`, "unrecognised s-expression");
    return { kind: "native", source: JSON.stringify(x), lang };
  }

  function toStmts(forms: Sexpr[], losses: Losses): Stmt[] {
    const out: Stmt[] = [];
    forms.forEach((form, idx) => {
      const last = idx === forms.length - 1;
      const h = head(form);
      const args = isList(form) ? form.slice(2) : [];
      const nameOf = (x: Sexpr) => String(x).replace(/-/g, "_");
      switch (h) {
        case "if": case "when": case "unless": {
          const cond = toExpr(args[0]!, losses);
          const then = h === "if" ? toStmts([args[1]!], losses) : toStmts(args.slice(1), losses);
          const els = h === "if" && args[2] !== undefined ? toStmts([args[2]], losses) : undefined;
          out.push(h === "unless"
            ? { kind: "if", cond: { kind: "unary", op: "!", expr: cond }, then, else: els }
            : { kind: "if", cond, then, else: els });
          break;
        }
        case "while":
          out.push({ kind: "while", cond: toExpr(args[0]!, losses),
                     body: toStmts(args.slice(1), losses) });
          break;
        case "for": case "each": case "dolist": case "dotimes": {
          // hy: (for [x xs] body) · janet: (each x xs body)/(for i a b body)
          // carp: (for [i a b] body) · elisp: (dolist (x xs) body)/(dotimes (i n) body)
          let name = "", iter: Expr | undefined, from: Expr | undefined, to: Expr | undefined;
          let bodyForms: Sexpr[] = [];
          if (h === "each") {
            name = nameOf(args[0]!); iter = toExpr(args[1]!, losses); bodyForms = args.slice(2);
          } else if (h === "for" && typeof args[0] === "string") {
            name = nameOf(args[0]); from = toExpr(args[1]!, losses);
            to = toExpr(args[2]!, losses); bodyForms = args.slice(3);
          } else if (isVec(args[0]!) || isList(args[0]!)) {
            const bind = args[0]!.slice(1);
            name = nameOf(bind[0]!);
            if (h === "dotimes") { from = { kind: "int", value: 0 }; to = toExpr(bind[1]!, losses); }
            else if (bind.length >= 3) { from = toExpr(bind[1]!, losses); to = toExpr(bind[2]!, losses); }
            else iter = toExpr(bind[1]!, losses);
            bodyForms = args.slice(1);
          }
          const body = toStmts(bodyForms, losses);
          out.push(iter
            ? { kind: "forEach", name, iter, body }
            : { kind: "forRange", name, from: from!, to: to!, body });
          break;
        }
        case "let": case "let*": {
          const binds = isVec(args[0]!) || isList(args[0]!) ? args[0]!.slice(1) : [];
      if (cfg.id === "emacs-lisp") {
            for (const b of binds)
              if (isList(b))
                out.push({ kind: "let", name: nameOf(b[1]!), mutable: true,
                           init: b[2] !== undefined ? toExpr(b[2], losses) : undefined });
          } else {
            for (let k = 0; k + 1 < binds.length; k += 2)
              out.push({ kind: "let", name: nameOf(binds[k]!), mutable: true,
                         init: toExpr(binds[k + 1]!, losses) });
          }
          out.push(...toStmts(args.slice(1), losses));
          losses.t1(`${lang}/let-scope`, "let bindings lifted as sequential lets; scope widened");
          break;
        }
        case "setv": case "setq": case "set": case "set!": case "def": case "var": case "defvar": {
          const isDef = h === "def" || h === "var" || h === "defvar";
          out.push(isDef
            ? { kind: "let", name: nameOf(args[0]!), mutable: h !== "def",
                init: args[1] !== undefined ? toExpr(args[1], losses) : undefined }
            : { kind: "assign", target: { kind: "name", name: nameOf(args[0]!) }, op: "=",
                value: toExpr(args[1]!, losses) });
          break;
        }
        case "return":
          out.push({ kind: "return", value: args[0] !== undefined ? toExpr(args[0], losses) : undefined });
          break;
        case "break": out.push({ kind: "break" }); break;
        case "continue": out.push({ kind: "continue" }); break;
        case "do": case "progn": case "begin":
          out.push(...toStmts(args, losses));
          break;
        default: {
          const e = toExpr(form, losses);
          // tail expression in a body without return keyword = return value,
          // but only when the caller marks it (fn bodies pass through here too;
          // statement contexts keep expr). Caller fixes up fn tail below.
          void last;
          out.push({ kind: "expr", expr: e });
        }
      }
    });
    return out;
  }

  const exprStrL = (e: Expr): string => {
    switch (e.kind) {
      case "int": case "float": return String(e.value);
      case "bool": return e.value ? cfg.trueLit : cfg.falseLit;
      case "string": return JSON.stringify(e.value);
      case "null": return cfg.nullLit;
      case "name": return e.name;
      case "interp":
        return `(${cfg.printEmit === "message" ? "concat" : "string"} ${e.parts.map((p) =>
          typeof p === "string" ? JSON.stringify(p) : exprStrL(p)).join(" ")})`;
      case "array":
        return cfg.paramBrackets === "[]" ? `[${e.items.map(exprStrL).join(" ")}]`
          : `(vector ${e.items.map(exprStrL).join(" ")})`;
      case "map":
        return cfg.id === "hy" || cfg.id === "janet"
          ? `{${e.entries.map((en) => `${exprStrL(en.key)} ${exprStrL(en.value)}`).join(" ")}}`
          : cfg.nullLit; // carp/emacs: map T2-gated, placeholder
      case "ternary":
        return `(if ${exprStrL(e.cond)} ${exprStrL(e.then)} ${exprStrL(e.else)})`;
      case "binary": return `(${OP_EMIT[e.op] ?? e.op} ${exprStrL(e.left)} ${exprStrL(e.right)})`;
      case "unary": return e.op === "!" ? `(not ${exprStrL(e.expr)})` : `(- ${exprStrL(e.expr)})`;
      case "call": {
        const flat = flattenName(e.callee);
        const callee = flat === "print" ? cfg.printEmit : exprStrL(e.callee);
        return `(${callee}${e.args.length ? " " + e.args.map(exprStrL).join(" ") : ""})`;
      }
      case "member":
        return cfg.id === "hy" ? `${exprStrL(e.object)}.${e.name}`
          : cfg.id === "janet" ? `(get ${exprStrL(e.object)} :${e.name})`
          : cfg.id === "emacs-lisp" ? `(oref ${exprStrL(e.object)} ${e.name})`
          : `(${e.name} ${exprStrL(e.object)})`; // carp accessor
      case "index": return cfg.id === "emacs-lisp"
        ? `(aref ${exprStrL(e.object)} ${exprStrL(e.index)})`
        : `(get ${exprStrL(e.object)} ${exprStrL(e.index)})`;
      case "lambda": {
        const kw = cfg.id === "emacs-lisp" ? "lambda" : "fn";
        const params = e.params.map((p) => p.name).join(" ");
        const pstr = cfg.paramBrackets === "[]" ? `[${params}]` : `(${params})`;
        const body = Array.isArray(e.body)
          ? emitStmts(e.body).join("\n")
          : exprStrL(e.body);
        return `(${kw} ${pstr} ${body})`;
      }
      case "await": return exprStrL(e.expr);
      case "new": return `(${exprStrL(e.callee)} ${e.args.map(exprStrL).join(" ")})`;
      case "native": return `${cfg.comment} slop T2 native ${e.lang}`;
    }
  };

  function emitStmts(ss: Stmt[], tailReturn = false): string[] {
    const out: string[] = [];
    ss.forEach((s, idx) => {
      const last = idx === ss.length - 1;
      switch (s.kind) {
        case "let":
          out.push(`(${cfg.defKw} ${s.name}${s.init ? ` ${exprStrL(s.init)}` : ""})`);
          break;
        case "assign": {
          const val = s.op === "=" ? s.value
            : { kind: "binary", op: s.op.slice(0, -1), left: s.target, right: s.value } as Expr;
          out.push(`(${cfg.setKw} ${exprStrL(s.target)} ${exprStrL(val)})`);
          break;
        }
        case "return":
          if (cfg.returnKw) out.push(`(${cfg.returnKw}${s.value ? ` ${exprStrL(s.value)}` : ""})`);
          else if (last && tailReturn) out.push(s.value ? exprStrL(s.value) : cfg.nullLit);
          else out.push(s.value ? exprStrL(s.value) : cfg.nullLit);
          break;
        case "expr": out.push(exprStrL(s.expr)); break;
        case "if": {
          const then = emitStmts(s.then, tailReturn && last);
          const els = s.else ? emitStmts(s.else, tailReturn && last) : [];
          const wrap = (body: string[]) =>
            body.length === 1 ? body[0]! : `(do ${body.join(" ")})`;
          out.push(s.else?.length
            ? `(if ${exprStrL(s.cond)} ${wrap(then)} ${wrap(els)})`
            : `(when ${exprStrL(s.cond)} ${then.join(" ")})`);
          break;
        }
        case "while":
          out.push(`(while ${exprStrL(s.cond)} ${emitStmts(s.body).join(" ")})`);
          break;
        case "forEach":
          if (cfg.forStyle === "hy") out.push(`(for [${s.name} ${exprStrL(s.iter)}] ${emitStmts(s.body).join(" ")})`);
          else if (cfg.forStyle === "janet") out.push(`(each ${s.name} ${exprStrL(s.iter)} ${emitStmts(s.body).join(" ")})`);
          else if (cfg.forStyle === "dolist") out.push(`(dolist (${s.name} ${exprStrL(s.iter)}) ${emitStmts(s.body).join(" ")})`);
          else out.push(`(for [${s.name} ${exprStrL(s.iter)}] ${emitStmts(s.body).join(" ")})`);
          break;
        case "forRange":
          if (cfg.forStyle === "hy")
            out.push(`(for [${s.name} (range ${exprStrL(s.from)} ${s.inclusive ? `(+ ${exprStrL(s.to)} 1)` : exprStrL(s.to)})] ${emitStmts(s.body).join(" ")})`);
          else if (cfg.forStyle === "janet")
            out.push(`(for ${s.name} ${exprStrL(s.from)} ${s.inclusive ? `(+ ${exprStrL(s.to)} 1)` : exprStrL(s.to)} ${emitStmts(s.body).join(" ")})`);
          else if (cfg.forStyle === "dolist") {
            if (s.from.kind === "int" && s.from.value === 0 && !s.inclusive)
              out.push(`(dotimes (${s.name} ${exprStrL(s.to)}) ${emitStmts(s.body).join(" ")})`);
            else
              out.push(`(let ((${s.name} ${exprStrL(s.from)})) (while (${s.inclusive ? "<=" : "<"} ${s.name} ${exprStrL(s.to)}) ${emitStmts(s.body).join(" ")} (setq ${s.name} (+ ${s.name} 1))))`);
          }
          else
            out.push(`(for [${s.name} ${exprStrL(s.from)} ${exprStrL(s.to)}] ${emitStmts(s.body).join(" ")})`);
          break;
        case "forC": {
          if (s.init) out.push(...emitStmts([s.init]));
          out.push(`(while ${s.cond ? exprStrL(s.cond) : cfg.trueLit} ${emitStmts(s.body).join(" ")}${s.step ? " " + emitStmts([s.step]).join(" ") : ""})`);
          break;
        }
        case "break": out.push(cfg.id === "janet" ? "(break)" : cfg.nullLit); break;
        case "continue": out.push(cfg.id === "janet" ? "(continue)" : cfg.nullLit); break;
        case "comment": out.push(`${cfg.comment} ${s.text}`); break;
        case "native": out.push(`${cfg.comment} slop T2 native ${s.lang}: ${s.source}`); break;
        default: out.push(`${cfg.comment} slop T2 ${s.kind}`);
      }
    });
    return out;
  }

  return definePreset({
    schema: "slop.preset/1", id: `lang/${lang}`, name: cfg.name,
    extensions: cfg.extensions, semantics: cfg.semantics,
    lift(source) {
      const losses = new Losses();
      scanT2(source, lang, losses, cfg.scans);
      const forms = parseSexprs(source, cfg.comment);
      const decls: Decl[] = [];
      for (const form of forms) {
        const h = head(form);
        const args = isList(form) ? form.slice(2) : [];
        if (h === cfg.defnKw || h === "defn" || h === "defun") {
          const name = String(args[0]).replace(/-/g, "_");
          let rest = args.slice(1);
          // optional docstring / type annotation vector (Carp (defn f [a] Int body))
          if (rest.length && rest[0] && typeof rest[0] === "object" && "str" in (rest[0] as object))
            rest = rest.slice(1);
          const paramsRaw = isVec(rest[0]!) || isList(rest[0]!) ? rest[0]!.slice(1) : [];
          const params: Param[] = [];
          for (let k = 0; k < paramsRaw.length; k++) {
            const p = paramsRaw[k]!;
            if (typeof p !== "string") continue;
            // Carp typed params: [a Int b Int]
            if (cfg.id === "carp" && typeof paramsRaw[k + 1] === "string" &&
                /^[A-Z]/.test(paramsRaw[k + 1] as string)) {
              params.push({ name: p.replace(/-/g, "_"), type: T.named(paramsRaw[k + 1] as string) });
              k++;
            } else params.push({ name: p.replace(/-/g, "_") });
          }
          let bodyForms = rest.slice(1);
          if (cfg.id === "carp" && typeof bodyForms[0] === "string" &&
              /^[A-Z]/.test(bodyForms[0] as string))
            bodyForms = bodyForms.slice(1); // return type annotation
          const body = toStmts(bodyForms, losses);
          // tail expr = return value (no return keyword in these lisps,
          // except Hy where bare tail also returns)
          if (body.length && body[body.length - 1]!.kind === "expr") {
            const lastStmt = body[body.length - 1] as Extract<Stmt, { kind: "expr" }>;
            body[body.length - 1] = { kind: "return", value: lastStmt.expr };
          } else if (body.length && body[body.length - 1]!.kind === "if") {
            const tailIf = (st: Extract<Stmt, { kind: "if" }>): Stmt => {
              const branch = (ss: Stmt[]): Stmt[] => {
                const last = ss[ss.length - 1];
                if (!last) return ss;
                if (last.kind === "expr")
                  return [...ss.slice(0, -1), { kind: "return", value: last.expr }];
                if (last.kind === "if") return [...ss.slice(0, -1), tailIf(last)];
                return ss;
              };
              return { ...st, then: branch(st.then),
                else: st.else ? branch(st.else) : undefined };
            };
            body[body.length - 1] = tailIf(body[body.length - 1] as Extract<Stmt, { kind: "if" }>);
          }
          decls.push({ kind: "fn", name, params, body });
        } else if (h === "def" || h === "var" || h === "defvar" || h === "defconst") {
          decls.push({
            kind: "const", name: String(args[0]).replace(/-/g, "_"),
            value: args[1] !== undefined ? toExpr(args[1], losses) : { kind: "null" },
          });
        } else if (h === "import" || h === "require" || h === "use" || h === "ns") {
          decls.push({ kind: "import", source: args.map(String).join(" ") });
        } else {
          for (const s of toStmts([form], losses)) pushMain(decls, s);
        }
      }
      return { module: { decls }, losses };
    },
    emit(module0) {
      const losses = new Losses();
      const module = lowerForEmit(module0, lang, losses, {
        lambda: true, map: cfg.id === "hy" || cfg.id === "janet", array: true,
        repr: cfg.id === "hy" || cfg.id === "janet" ? "map" : "array",
        skipLowerModule: true,
      });
      emitGate(module, lang, losses, {
        lambda: true, breakContinue: cfg.id === "janet",
        map: cfg.id === "hy" || cfg.id === "janet", ...cfg.gate,
      });
      if (cfg.printNote && hasPrint(module)) losses.t1(`${lang}/print`, cfg.printNote);
      if (cfg.id === "emacs-lisp")
        losses.t1("emacs-lisp/setq", "lets emitted as defvar/setq-style globals; lexical scope not preserved");
      const out: string[] = [];
      for (const d of module.decls) {
        if (d.kind === "fn" && d.name === "_main") {
          out.push(...emitStmts(dedupeLets(d.body)));
        } else if (d.kind === "fn") {
          const params = d.params.map((p) =>
            cfg.id === "carp" && p.type?.kind === "named" ? `${p.name} ${p.type.name}` : p.name).join(" ");
          const pstr = cfg.paramBrackets === "[]" ? `[${params}]` : `(${params})`;
          const body = emitStmts(dedupeLets(d.body), true);
          out.push(`(${cfg.defnKw} ${d.name} ${pstr}\n${indent(body.join("\n"))})`);
        } else if (d.kind === "const") {
          out.push(`(${cfg.defKw} ${d.name} ${exprStrL(d.value)})`);
        } else if (d.kind === "comment") out.push(`${cfg.comment} ${d.text}`);
        else if (d.kind === "import") {
          losses.t1(`${lang}/import`, `import "${d.source}" carried as comment`);
          out.push(`${cfg.comment} import ${d.source}`);
        } else {
          losses.t2(`${lang}/${d.kind}`, `${d.kind} decl has no form in the ${lang} subset`);
          out.push(`${cfg.comment} slop T2 ${d.kind}`);
        }
      }
      return { code: out.join("\n\n") + "\n", losses };
    },
  });
}

// ---------------------------------------------------------------- keyword/end family
// AppleScript / BASIC / dBASE / Harbour / LiveCode: line-oriented,
// keyword-delimited blocks, case-insensitive keywords.
type KwCfg = {
  id: string; name: string; extensions: string[]; semantics: Semantics;
  stripLine: (line: string) => string;
  exprFix: (src: string) => string;          // source expr -> shared-parser expr
  trueLit: string; falseLit: string; nullLit: string;
  concatAmp?: boolean;                        // string + emits as &
  fnStart: RegExp;                            // groups: name, params
  fnEnd?: RegExp;
  ifStart: RegExp; elseIf?: RegExp; elseKw: RegExp; ifEnd: RegExp;
  whileStart: RegExp; whileEnd: RegExp;
  forRange: RegExp;                           // groups: name, from, to
  forEach?: RegExp;                           // groups: name, iter
  forEnd: RegExp;
  printRe: RegExp;                            // group: expr
  returnRe: RegExp;                           // group: expr?
  letRe?: RegExp;                             // groups: name, init?
  letSwap?: boolean;                          // groups are (init, name) — LiveCode put..into
  assignRe: RegExp;                           // groups: target, value
  emitFn: (d: FnDecl, body: string[]) => string;
  emitLet: (s: Extract<Stmt, { kind: "let" }>, ex: (e: Expr) => string) => string[];
  emitAssign: (s: Extract<Stmt, { kind: "assign" }>, ex: (e: Expr) => string) => string;
  emitPrint: (arg: string) => string;
  emitIf: (cond: string, then: string[], els?: string[]) => string[];
  emitWhile: (cond: string, body: string[]) => string[];
  emitForRange: (s: Extract<Stmt, { kind: "forRange" }>, ex: (e: Expr) => string, body: string[]) => string[];
  emitForEach: (s: Extract<Stmt, { kind: "forEach" }>, ex: (e: Expr) => string, body: string[]) => string[];
  comment: string;
  mainFirst?: boolean;        // xBase: main code before FUNCTIONs
  scans: T2Pat[];
  gate?: Parameters<typeof emitGate>[3];
};

function kwPreset(cfg: KwCfg): LanguagePreset {
  const lang = cfg.id;
  const liftCfg: LiftCfg = {
    lang, types: {}, liftCalls: { print: "print" },
    keywords: {
      true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
      null: { kind: "null" }, nil: { kind: "null" }, empty: { kind: "null" },
      missing: { kind: "null" },
    },
    opMap: { and: "&&", or: "||", mod: "%", div: "//" },
  };
  const parseE = (src: string, losses: Losses) =>
    parseExprStr(cfg.exprFix(src.trim()), liftCfg, losses);
  const expr = (e: Expr): string => exprStr(e, {
    op: { "&&": "and", "||": "or", "!": "not ", "==": "=", "!=": "<>" },
    calls: {},
    nullLit: cfg.nullLit, trueLit: cfg.trueLit, falseLit: cfg.falseLit,
    interp: (parts, s) => parts.map((p) =>
      typeof p === "string" ? JSON.stringify(p) : s(p)).join(cfg.concatAmp ? " & " : " + "),
    mapLit: (es, s) => `{${es.map((en) => `${s(en.key)}: ${s(en.value)}`).join(", ")}}`,
    lambda: (l, s) => `(${l.params.map((p) => p.name).join(", ")}) => ${Array.isArray(l.body) ? cfg.nullLit : s(l.body)}`,
    binary: (b, s) => {
      if (b.op === "+" && cfg.concatAmp &&
          (b.left.kind === "string" || b.right.kind === "string" ||
           b.left.kind === "interp" || b.right.kind === "interp"))
        return `(${s(b.left)} & ${s(b.right)})`;
      if (b.op === "==") return `(${s(b.left)} = ${s(b.right)})`;
      if (b.op === "!=") return `(${s(b.left)} <> ${s(b.right)})`;
      return undefined;
    },
  });
  // print is a statement form here, not a call: intercept in emitStmts
  const isPrint = (e: Expr) =>
    e.kind === "call" && flattenName(e.callee) === "print";

  function parseStmts(lines: string[], i: { n: number }, losses: Losses,
                      fnName?: string): Stmt[] {
    const out: Stmt[] = [];
    const terminators = [cfg.ifEnd, cfg.whileEnd, cfg.forEnd, cfg.elseKw,
      ...(cfg.elseIf ? [cfg.elseIf] : []), ...(cfg.fnEnd ? [cfg.fnEnd] : [])];
    while (i.n < lines.length) {
      const line = lines[i.n]!;
      if (terminators.some((re) => re.test(line))) break;
      if (cfg.fnStart.test(line) && fnName !== undefined) break;
      if (cfg.fnStart.test(line) && fnName === undefined && out.length) break;
      let m: RegExpMatchArray | null;
      if ((m = line.match(cfg.ifStart))) {
        i.n++;
        const cond = parseE(m[1]!, losses);
        const inline = m[2]?.trim();
        const then = inline && !/^then$/i.test(inline)
          ? parseStmts([inline.replace(/^then\s+/i, "")], { n: 0 }, losses, fnName)
          : parseStmts(lines, i, losses, fnName);
        let els: Stmt[] | undefined;
        if (i.n < lines.length && cfg.elseIf?.test(lines[i.n]!)) {
          // rewrite else-if as nested if in else branch
          const elifLine = lines[i.n]!.replace(cfg.elseIf, (_x, c: string) => `if ${c} then`);
          lines[i.n] = elifLine;
          els = parseStmts(lines, i, losses, fnName);
          // the nested parse consumed through end-if; done
          out.push({ kind: "if", cond, then, else: els });
          continue;
        }
        if (i.n < lines.length && cfg.elseKw.test(lines[i.n]!)) {
          i.n++;
          els = parseStmts(lines, i, losses, fnName);
        }
        if (i.n < lines.length && cfg.ifEnd.test(lines[i.n]!)) i.n++;
        out.push({ kind: "if", cond, then, else: els });
      } else if ((m = line.match(cfg.whileStart))) {
        i.n++;
        const cond = parseE(m[1]!, losses);
        const body = parseStmts(lines, i, losses, fnName);
        if (i.n < lines.length && cfg.whileEnd.test(lines[i.n]!)) i.n++;
        out.push({ kind: "while", cond, body });
      } else if ((m = line.match(cfg.forRange))) {
        i.n++;
        const body = parseStmts(lines, i, losses, fnName);
        if (i.n < lines.length && cfg.forEnd.test(lines[i.n]!)) i.n++;
        out.push({
          kind: "forRange", name: m[1]!,
          from: parseE(m[2]!, losses), to: parseE(m[3]!, losses),
          inclusive: true, body,
        });
      } else if (cfg.forEach && (m = line.match(cfg.forEach))) {
        i.n++;
        const body = parseStmts(lines, i, losses, fnName);
        if (i.n < lines.length && cfg.forEnd.test(lines[i.n]!)) i.n++;
        out.push({ kind: "forEach", name: m[1]!, iter: parseE(m[2]!, losses), body });
      } else if ((m = line.match(cfg.returnRe))) {
        i.n++;
        out.push({ kind: "return", value: m[1]?.trim() ? parseE(m[1], losses) : undefined });
      } else if ((m = line.match(cfg.printRe))) {
        i.n++;
        out.push({ kind: "expr", expr: { kind: "call",
          callee: { kind: "name", name: "print" }, args: [parseE(m[1]!, losses)] } });
      } else if (cfg.letRe && (m = line.match(cfg.letRe))) {
        i.n++;
        const name = cfg.letSwap ? m[2]! : m[1]!;
        const initSrc = cfg.letSwap ? m[1] : m[2];
        out.push({ kind: "let", name, mutable: true,
                   init: initSrc?.trim() ? parseE(initSrc, losses) : undefined });
      } else if ((m = line.match(cfg.assignRe))) {
        i.n++;
        const target = m[1]!.trim();
        if (fnName && target.toLowerCase() === fnName.toLowerCase()) {
          out.push({ kind: "return", value: parseE(m[2]!, losses) });
        } else {
          out.push({ kind: "assign",
            target: parseE(target, losses), op: "=", value: parseE(m[2]!, losses) });
        }
      } else if (/^(break|continue|exit(\s+(do|for|while|repeat))?|loop|next\s+repeat)$/i.test(line)) {
        i.n++;
        out.push({ kind: /continue|loop|next/i.test(line) ? "continue" : "break" });
      } else {
        i.n++;
        const e = parseE(line.replace(/;$/, ""), losses);
        out.push({ kind: "expr", expr: e });
      }
    }
    return out;
  }

  const emitStmts = (ss: Stmt[], depth: number): string[] => {
    const pad = "    ".repeat(depth);
    const out: string[] = [];
    const ind = (ls: string[]) => ls.map((l) => pad + "    " + l.trimStart());
    for (const s of ss) {
      switch (s.kind) {
        case "let": out.push(...cfg.emitLet(s, expr).map((l) => pad + l)); break;
        case "assign": out.push(pad + cfg.emitAssign(s, expr)); break;
        case "return":
          out.push(pad + (lang === "basic"
            ? "EXIT FUNCTION"
            : `return${s.value ? ` ${expr(s.value)}` : ""}`));
          break;
        case "expr":
          out.push(pad + (isPrint(s.expr)
            ? cfg.emitPrint((s.expr as Extract<Expr, { kind: "call" }>).args.map(expr).join(", "))
            : expr(s.expr)));
          break;
        case "if": {
          const then = emitStmts(s.then, 0);
          const els = s.else ? emitStmts(s.else, 0) : undefined;
          out.push(...cfg.emitIf(expr(s.cond), then, els).map((l) => pad + l));
          break;
        }
        case "while":
          out.push(...cfg.emitWhile(expr(s.cond), emitStmts(s.body, 0)).map((l) => pad + l));
          break;
        case "forRange":
          out.push(...cfg.emitForRange(s, expr, emitStmts(s.body, 0)).map((l) => pad + l));
          break;
        case "forEach":
          out.push(...cfg.emitForEach(s, expr, emitStmts(s.body, 0)).map((l) => pad + l));
          break;
        case "forC": {
          if (s.init) out.push(...emitStmts([s.init], depth));
          const body = emitStmts(s.body, 0);
          if (s.step) body.push(...emitStmts([s.step], 0));
          out.push(...cfg.emitWhile(s.cond ? expr(s.cond) : cfg.trueLit, body).map((l) => pad + l));
          break;
        }
        case "break":
          out.push(pad + (lang === "applescript" || lang === "livecode" ? "exit repeat"
            : lang === "basic" ? "EXIT DO" : "EXIT"));
          break;
        case "continue":
          out.push(pad + (lang === "dbase" || lang === "harbour" ? "LOOP"
            : lang === "livecode" ? "next repeat" : "continue"));
          break;
        case "comment": out.push(`${pad}${cfg.comment} ${s.text}`); break;
        case "native": out.push(`${pad}${cfg.comment} slop T2 native ${s.lang}: ${s.source}`); break;
        default: out.push(`${pad}${cfg.comment} slop T2 ${s.kind}`);
      }
    }
    void ind;
    return out;
  };

  return definePreset({
    schema: "slop.preset/1", id: `lang/${lang}`, name: cfg.name,
    extensions: cfg.extensions, semantics: cfg.semantics,
    lift(source) {
      const losses = new Losses();
      if (source.includes("\0")) {
        losses.t2(`${lang}/binary`, "binary/compiled content is not source; refusing");
        return { module: { decls: [{ kind: "native", source: "<binary>", lang }] }, losses };
      }
      scanT2(source, lang, losses, cfg.scans);
      const lines = source.split("\n")
        .map((l) => cfg.stripLine(l).trim())
        .filter((l) => l.length > 0);
      const decls: Decl[] = [];
      const i = { n: 0 };
      while (i.n < lines.length) {
        const m = lines[i.n]!.match(cfg.fnStart);
        if (m) {
          i.n++;
          const name = m[1]!;
          const paramsSrc = m[2] ?? m[3] ?? "";
          const params: Param[] = paramsSrc.trim()
            ? paramsSrc.split(",").map((p) => ({
                name: p.trim().split(/\s+/)[0]!.replace(/[$%!#]$/, ""),
              })).filter((p) => p.name.length > 0)
            : [];
          const body = parseStmts(lines, i, losses, name);
          if (i.n < lines.length && cfg.fnEnd?.test(lines[i.n]!)) i.n++;
          decls.push({ kind: "fn", name, params, body });
        } else {
          const stmts = parseStmts(lines, i, losses);
          if (!stmts.length && i.n < lines.length) i.n++; // never spin
          for (const s of stmts) pushMain(decls, s);
        }
      }
      const ordered = [...decls.filter((d) => !(d.kind === "fn" && d.name === "_main")),
        ...decls.filter((d) => d.kind === "fn" && d.name === "_main")];
      return { module: { decls: canonicalForRange(mergeLetAssign(ordered)) }, losses };
    },
    emit(module0) {
      const losses = new Losses();
      const module = expandCompoundModule(lowerForEmit(module0, lang, losses, {
        lambda: false, map: lang === "applescript", array: true,
        repr: lang === "applescript" ? "map" : "array",
        placeholder: { kind: "int", value: 0 },
      }));
      emitGate(module, lang, losses, {
        lambda: false, map: lang === "applescript", ...cfg.gate,
      });
      const out: string[] = [];
      const decls = cfg.mainFirst
        ? [...module.decls.filter((d) => d.kind === "fn" && d.name === "_main"),
           ...module.decls.filter((d) => !(d.kind === "fn" && d.name === "_main"))]
        : module.decls;
      for (const d of decls) {
        if (d.kind === "fn" && d.name === "_main") out.push(...emitStmts(dedupeLets(d.body), 0));
        else if (d.kind === "fn") {
          // BASIC: return value is assignment to the function name
          const body = lang === "basic"
            ? d.body.flatMap((st, idx): Stmt[] => {
                if (st.kind === "return" && st.value) {
                  const assign: Stmt = { kind: "assign",
                    target: { kind: "name", name: d.name }, op: "=", value: st.value };
                  return idx === d.body.length - 1 ||
                    (idx === d.body.length - 2 && d.body[idx + 1]!.kind === "return")
                    ? [assign] : [assign, { kind: "return" }];
                }
                if (st.kind === "return" && idx > 0 &&
                    d.body[idx - 1]!.kind === "return" &&
                    (d.body[idx - 1] as Extract<Stmt, { kind: "return" }>).value)
                  return [];
                return [st];
              })
            : d.body;
          out.push(cfg.emitFn(d, emitStmts(dedupeLets(body), 1)));
        }
        else if (d.kind === "const")
          out.push(...cfg.emitLet(
            { kind: "let", name: d.name, mutable: false, init: d.value }, expr));
        else if (d.kind === "comment") out.push(`${cfg.comment} ${d.text}`);
        else if (d.kind === "import") {
          losses.t1(`${lang}/import`, `import "${d.source}" carried as comment`);
          out.push(`${cfg.comment} import ${d.source}`);
        } else {
          losses.t2(`${lang}/${d.kind}`, `${d.kind} decl has no form in the ${lang} subset`);
          out.push(`${cfg.comment} slop T2 ${d.kind}`);
        }
      }
      // BASIC return-value: rewrite EXIT FUNCTION with value handled by
      // emitFn receiving body lines; value returns become name assignment
      return { code: out.join("\n") + "\n", losses };
    },
  });
}

/** Shared expr fixes for keyword languages. */
function kwExprFix(opts: { amp?: boolean; eq?: boolean; xbase?: boolean } = {}) {
  return (src: string): string => {
    // operate outside string literals only
    return src.split(/("(?:\\.|[^"\\])*")/g).map((part, idx) => {
      if (idx % 2 === 1) return part;
      let s = part;
      if (opts.xbase) {
        s = s.replace(/\.AND\./gi, " and ").replace(/\.OR\./gi, " or ")
          .replace(/\.NOT\./gi, " not ").replace(/\.T\./gi, " true ")
          .replace(/\.F\./gi, " false ").replace(/\.NIL\./gi, " nil ");
      }
      s = s.replace(/\bis\s+not\s+equal\s+to\b/gi, " != ")
        .replace(/\bis\s+equal\s+to\b/gi, " == ")
        .replace(/\bis\s+not\b/gi, " != ")
        .replace(/\bis\b/gi, " == ")
        .replace(/<>/g, " != ")
        .replace(/\bAND\b/g, " and ").replace(/\bOR\b/g, " or ")
        .replace(/\bNOT\b/g, " not ").replace(/\bMOD\b/gi, " mod ")
        .replace(/\\/g, " // ");
      if (opts.amp) s = s.replace(/&/g, " + ");
      if (opts.eq) s = s.replace(/(?<![<>=!])=(?!=)/g, " == ");
      return s;
    }).join("");
  };
}
const kwIf = (endKw: string) =>
  (cond: string, then: string[], els?: string[]): string[] => [
    `if ${cond} then`,
    ...then.map((l) => "    " + l),
    ...(els?.length ? ["else", ...els.map((l) => "    " + l)] : []),
    endKw,
  ];

// ---------------------------------------------------------------- ATS
// fun f (a: int): int = expr | begin ... end; val/var; println!; main0 entry.
// Proof terms / linear views are native-only (T2).
export const ats = ((): LanguagePreset => {
  const lang = "ats";
  const liftCfg: LiftCfg = {
    lang, types: { int: T.int, bool: T.bool, string: T.string, void: T.void, double: T.float },
    keywords: { true: { kind: "bool", value: true }, false: { kind: "bool", value: false } },
    opMap: { andalso: "&&", orelse: "||", mod: "%" },
  };
  const parseE = (src: string, losses: Losses) =>
    parseExprStr(src.replace(/<>/g, "!=").replace(/(?<![<>=!])=(?!=)/g, "==")
      .replace(/~/g, "!"), liftCfg, losses);
  const expr = makeExpr({ calls: { print: "println!" }, nullLit: "null" });

  function parseStmts(lines: string[], i: { n: number }, losses: Losses): Stmt[] {
    const out: Stmt[] = [];
    while (i.n < lines.length) {
      const line = lines[i.n]!;
      if (/^(end|else\b.*|\)\s*)$/.test(line)) break;
      let m: RegExpMatchArray | null;
      if ((m = line.match(/^if\s+(.+?)\s+then\s*(begin)?$/))) {
        i.n++;
        const cond = parseE(m[1]!, losses);
        const then = m[2] ? parseStmts(lines, i, losses) : parseStmts(lines, i, losses);
        if (lines[i.n] === "end") i.n++;
        let els: Stmt[] | undefined;
        if (i.n < lines.length && /^else\b/.test(lines[i.n]!)) {
          const elseLine = lines[i.n]!;
          i.n++;
          els = parseStmts(lines, i, losses);
          if (lines[i.n] === "end") i.n++;
          void elseLine;
        }
        out.push({ kind: "if", cond, then, else: els });
      } else if ((m = line.match(/^while\s*\((.+)\)\s*\(?\s*(begin)?$/))) {
        i.n++;
        const cond = parseE(m[1]!, losses);
        const body = parseStmts(lines, i, losses);
        if (lines[i.n] === "end") i.n++;
        if (lines[i.n] === ")") i.n++;
        out.push({ kind: "while", cond, body });
      } else if ((m = line.match(
          /^for\s*\(\s*([A-Za-z_]\w*)\s*:=\s*(.+?);\s*\1\s*<\s*(.+?);\s*\1\s*:=\s*\1\s*\+\s*1\s*\)\s*\(?\s*(begin)?$/))) {
        i.n++;
        const body = parseStmts(lines, i, losses);
        if (lines[i.n] === "end") i.n++;
        if (lines[i.n] === ")") i.n++;
        out.push({ kind: "forRange", name: m[1]!, from: parseE(m[2]!, losses),
                   to: parseE(m[3]!, losses), body });
      } else if ((m = line.match(/^(val|var)\s+([A-Za-z_]\w*)(?:\s*:\s*[\w<>]+)?\s*=\s*(.+)$/))) {
        i.n++;
        out.push({ kind: "let", name: m[2]!, mutable: m[1] === "var",
                   init: parseE(m[3]!, losses) });
      } else if ((m = line.match(/^(?:println!|print_int|print_string|print)\s*\(?\s*(.+?)\s*\)?$/))) {
        i.n++;
        out.push({ kind: "expr", expr: { kind: "call",
          callee: { kind: "name", name: "print" }, args: [parseE(m[1]!, losses)] } });
      } else if ((m = line.match(/^([A-Za-z_]\w*)\s*:=\s*(.+)$/))) {
        i.n++;
        out.push({ kind: "assign", target: { kind: "name", name: m[1]! }, op: "=",
                   value: parseE(m[2]!, losses) });
      } else {
        i.n++;
        out.push({ kind: "expr", expr: parseE(line.replace(/;$/, ""), losses) });
      }
    }
    return out;
  }
  const emitStmts = (ss: Stmt[]): string[] => ss.flatMap((s): string[] => {
    switch (s.kind) {
      case "let": return [`${s.mutable ? "var" : "val"} ${s.name}${s.init ? ` = ${expr(s.init)}` : ""}`];
      case "assign": return [`${expr(s.target)} := ${expr(s.value)}`];
      case "return": return [s.value ? expr(s.value) : "()"];
      case "expr": return [expr(s.expr)];
      case "if": return [
        `if ${expr(s.cond)} then begin`,
        ...emitStmts(s.then).map((l) => "  " + l),
        ...(s.else?.length
          ? ["end else begin", ...emitStmts(s.else).map((l) => "  " + l), "end"]
          : ["end"]),
      ];
      case "while": return [
        `while (${expr(s.cond)}) begin`,
        ...emitStmts(s.body).map((l) => "  " + l), "end",
      ];
      case "forRange": return [
        `for (${s.name} := ${expr(s.from)}; ${s.name} < ${s.inclusive ? `(${expr(s.to)} + 1)` : expr(s.to)}; ${s.name} := ${s.name} + 1) begin`,
        ...emitStmts(s.body).map((l) => "  " + l), "end",
      ];
      case "comment": return [`// ${s.text}`];
      case "native": return [`// slop T2 native ${s.lang}: ${s.source}`];
      default: return [`// slop T2 ${s.kind}`];
    }
  });
  return definePreset({
    schema: "slop.preset/1", id: "lang/ats", name: "ATS", extensions: ["dats", "sats"],
    semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
      null: "null", string: "bytes", async: "none", memory: "ownership" }),
    lift(source) {
      const losses = new Losses();
      scanT2(source, lang, losses, [
        [/\bprfun\b|\bprval\b|\bproof\b/, "proof", "proof terms have no IR form"],
        [/\bdataview\b|\bdatavtype\b|\bviewtype\b|\blin\b/, "linear-view", "linear views/types are native-only"],
        [/\bimplement\b|\btemplate\b/, "template", "templates are outside the subset"],
        [/\bstaload\b|\bdynload\b/, "staload", "staload module loading is native-only"],
        [/\bmacdef\b|\$[a-z]+\(/, "macro", "macros are outside the subset"],
      ]);
      const clean = stripComments(source, ["//"], [["(*", "*)"]]);
      const lines = clean.split("\n").map((l) => l.trim()).filter(Boolean);
      const decls: Decl[] = [];
      const i = { n: 0 };
      while (i.n < lines.length) {
        const line = lines[i.n]!;
        const m = line.match(
          /^fun\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*(?::\s*([\w<>]+))?\s*=\s*(.*)$/);
        if (m) {
          i.n++;
          const params: Param[] = m[2]!.trim()
            ? m[2]!.split(",").map((p) => {
                const [nm, ty] = p.split(":").map((x) => x.trim());
                return { name: nm!, type: ty ? liftCfg.types[ty] ?? T.named(ty) : undefined };
              })
            : [];
          let body: Stmt[];
          if (m[4]!.trim() === "begin" || m[4]!.trim() === "") {
            body = parseStmts(lines, i, losses);
            if (lines[i.n] === "end") i.n++;
          } else {
            body = [{ kind: "return", value: parseE(m[4]!, losses) }];
          }
          if (body.length && body[body.length - 1]!.kind === "expr") {
            const last = body[body.length - 1] as Extract<Stmt, { kind: "expr" }>;
            body[body.length - 1] = { kind: "return", value: last.expr };
          }
          decls.push({ kind: "fn", name: m[1] === "main0" ? "_main" : m[1]!,
                       params, ret: m[3] ? liftCfg.types[m[3]] ?? T.named(m[3]) : undefined,
                       body });
        } else {
          const stmts = parseStmts(lines, i, losses);
          if (!stmts.length && i.n < lines.length) i.n++;
          for (const s of stmts) pushMain(decls, s);
        }
      }
      return { module: { decls }, losses };
    },
    emit(module0) {
      const losses = new Losses();
      const module = expandCompoundModule(lowerForEmit(module0, lang, losses, {
        lambda: false, map: false, array: false, repr: "none",
        placeholder: { kind: "int", value: 0 },
      }));
      emitGate(module, lang, losses, { lambda: false, forEach: false, breakContinue: false,
        map: false, array: false });
      const type = (t?: Type) => typeStr(t, { int: "int", float: "double", bool: "bool",
        void: "void", string: "string", any: "int" });
      const out: string[] = [];
      for (const d of module.decls) {
        if (d.kind === "fn") {
          const isMain = d.name === "_main" || d.name === "main";
          const params = d.params.map((p) => `${p.name}: ${type(p.type)}`).join(", ");
          const nonTailReturn = d.body.slice(0, -1).some((s) => s.kind === "return");
          if (nonTailReturn)
            losses.t2("ats/return", "ATS has no early return; tail value only");
          out.push([
            `fun ${isMain ? "main0" : d.name} (${params}): ${isMain ? "void" : type(d.ret)} = begin`,
            ...emitStmts(dedupeLets(d.body)).map((l) => "  " + l),
            "end",
          ].join("\n"));
        } else if (d.kind === "const") out.push(`val ${d.name} = ${expr(d.value)}`);
        else if (d.kind === "comment") out.push(`// ${d.text}`);
        else {
          losses.t2(`ats/${d.kind}`, `${d.kind} decl has no form in the ATS subset`);
          out.push(`// slop T2 ${d.kind}`);
        }
      }
      return { code: out.join("\n\n") + "\n", losses };
    },
  });
})();

// ---------------------------------------------------------------- Austral
// module body, function ... is ... end;, var/let :=, if/while/for ... end x;
// capabilities/linear types native-only.
export const austral = ((): LanguagePreset => {
  const lang = "austral";
  const liftCfg: LiftCfg = {
    lang, types: { Int: T.int, Bool: T.bool, String: T.string, Float64: T.float, Unit: T.void },
    keywords: { true: { kind: "bool", value: true }, false: { kind: "bool", value: false } },
    opMap: { and: "&&", or: "||" },
  };
  const parseE = (src: string, losses: Losses) =>
    parseExprStr(src.replace(/\/=|<>/g, "!=").replace(/(?<![<>=!])=(?!=)/g, "=="),
      liftCfg, losses);
  const expr = makeExpr({ calls: { print: "printLn" }, nullLit: "null" });
  // printLn -> print on lift via statement regex below

  function parseStmts(lines: string[], i: { n: number }, losses: Losses): Stmt[] {
    const out: Stmt[] = [];
    while (i.n < lines.length) {
      const line = lines[i.n]!;
      if (/^(end\b|else\b)/.test(line)) break;
      let m: RegExpMatchArray | null;
      if ((m = line.match(/^if\s+(.+?)\s+then;?$/))) {
        i.n++;
        const cond = parseE(m[1]!, losses);
        const then = parseStmts(lines, i, losses);
        let els: Stmt[] | undefined;
        if (i.n < lines.length && /^else\s+if\s+(.+?)\s+then;?$/.test(lines[i.n]!)) {
          lines[i.n] = lines[i.n]!.replace(/^else\s+/, "");
          els = parseStmts(lines, i, losses);
          out.push({ kind: "if", cond, then, else: els });
          continue;
        }
        if (i.n < lines.length && /^else;?$/.test(lines[i.n]!)) {
          i.n++;
          els = parseStmts(lines, i, losses);
        }
        if (i.n < lines.length && /^end\s+if;?$/.test(lines[i.n]!)) i.n++;
        out.push({ kind: "if", cond, then, else: els });
      } else if ((m = line.match(/^while\s+(.+?)\s+do;?$/))) {
        i.n++;
        const body = parseStmts(lines, i, losses);
        if (i.n < lines.length && /^end\s+while;?$/.test(lines[i.n]!)) i.n++;
        out.push({ kind: "while", cond: parseE(m[1]!, losses), body });
      } else if ((m = line.match(/^for\s+([A-Za-z_]\w*)\s+from\s+(.+?)\s+to\s+(.+?)\s+do;?$/))) {
        i.n++;
        const body = parseStmts(lines, i, losses);
        if (i.n < lines.length && /^end\s+for;?$/.test(lines[i.n]!)) i.n++;
        out.push({ kind: "forRange", name: m[1]!, from: parseE(m[2]!, losses),
                   to: parseE(m[3]!, losses), inclusive: true, body });
      } else if ((m = line.match(/^(var|let)\s+([A-Za-z_]\w*)(?:\s*:\s*[\w<>]+)?\s*:=\s*(.+?);?$/))) {
        i.n++;
        out.push({ kind: "let", name: m[2]!, mutable: m[1] === "var",
                   init: parseE(m[3]!, losses) });
      } else if ((m = line.match(/^return\s+(.+?);?$/))) {
        i.n++;
        if (!/ExitSuccess/.test(m[1]!))
          out.push({ kind: "return", value: parseE(m[1]!, losses) });
      } else if ((m = line.match(/^(?:printLn|print)\((.*)\);?$/))) {
        i.n++;
        out.push({ kind: "expr", expr: { kind: "call",
          callee: { kind: "name", name: "print" }, args: [parseE(m[1]!, losses)] } });
      } else if ((m = line.match(/^([A-Za-z_]\w*)\s*:=\s*(.+?);?$/))) {
        i.n++;
        out.push({ kind: "assign", target: { kind: "name", name: m[1]! }, op: "=",
                   value: parseE(m[2]!, losses) });
      } else {
        i.n++;
        out.push({ kind: "expr", expr: parseE(line.replace(/;$/, ""), losses) });
      }
    }
    return out;
  }
  const emitStmts = (ss: Stmt[]): string[] => ss.flatMap((s): string[] => {
    switch (s.kind) {
      case "let": return [`${s.mutable ? "var" : "let"} ${s.name} := ${s.init ? expr(s.init) : "0"};`];
      case "assign": return [`${expr(s.target)} := ${expr(s.value)};`];
      case "return": return [`return${s.value ? ` ${expr(s.value)}` : ""};`];
      case "expr": return [`${expr(s.expr)};`];
      case "if": return [
        `if ${expr(s.cond)} then`,
        ...emitStmts(s.then).map((l) => "    " + l),
        ...(s.else?.length ? ["else", ...emitStmts(s.else).map((l) => "    " + l)] : []),
        "end if;",
      ];
      case "while": return [
        `while ${expr(s.cond)} do`,
        ...emitStmts(s.body).map((l) => "    " + l), "end while;",
      ];
      case "forRange": return [
        `for ${s.name} from ${expr(s.from)} to ${s.inclusive ? expr(s.to) : `(${expr(s.to)} - 1)`} do`,
        ...emitStmts(s.body).map((l) => "    " + l), "end for;",
      ];
      case "comment": return [`-- ${s.text}`];
      case "native": return [`-- slop T2 native ${s.lang}: ${s.source}`];
      default: return [`-- slop T2 ${s.kind}`];
    }
  });
  return definePreset({
    schema: "slop.preset/1", id: "lang/austral", name: "Austral", extensions: ["aui"],
    semantics: sem({ intOverflow: "panic", division: "trunc", truthiness: "strict-bool",
      null: "option", string: "utf8", async: "none", memory: "ownership" }),
    lift(source) {
      const losses = new Losses();
      scanT2(source, lang, losses, [
        [/\bcapability\b|\bLinear\b|\bFree\b/, "capability", "capabilities/linear types are native-only"],
        [/\bborrow\b|\bregion\b/, "borrow", "borrowing/regions are native-only"],
        [/\btypeclass\b|\binstance\b/, "typeclass", "typeclasses are outside the subset"],
        [/\bpragma\b/, "pragma", "pragmas are outside the subset"],
        [/\bgeneric\b/, "generic", "generics are outside the subset"],
      ]);
      const clean = stripComments(source, ["--"], []);
      const lines = clean.split("\n").map((l) => l.trim()).filter(Boolean);
      const decls: Decl[] = [];
      const i = { n: 0 };
      while (i.n < lines.length) {
        const line = lines[i.n]!;
        if (/^module\b/.test(line) || /^end\s+module/.test(line) ||
            /^import\b/.test(line)) { i.n++; continue; }
        const m = line.match(
          /^function\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*(?::\s*([\w<>]+))?\s*(is|;)$/);
        if (m) {
          i.n++;
          if (m[4] === ";") {
            losses.t1("austral/prototype", `interface prototype ${m[1]} has no body; dropped with report`);
            continue;
          }
          const params: Param[] = m[2]!.trim()
            ? m[2]!.split(",").map((p) => {
                const [nm, ty] = p.split(":").map((x) => x.trim());
                return { name: nm!, type: ty ? liftCfg.types[ty] ?? T.named(ty) : undefined };
              })
            : [];
          const body = parseStmts(lines, i, losses);
          if (i.n < lines.length && /^end;?$/.test(lines[i.n]!)) i.n++;
          decls.push({ kind: "fn", name: m[1] === "main" ? "_main" : m[1]!, params,
                       ret: m[3] && m[3] !== "ExitCode" ? liftCfg.types[m[3]] ?? T.named(m[3]) : undefined,
                       body });
        } else if (/^constant\s+([A-Za-z_]\w*)\s*:\s*[A-Za-z_]\w*\s*:=\s*(.+);?$/.test(line)) {
          const cm = line.match(/^constant\s+([A-Za-z_]\w*)\s*:\s*([A-Za-z_]\w*)\s*:=\s*(.+);?$/);
          decls.push({ kind: "const", name: cm![1]!,
            type: liftCfg.types[cm![2]!] ?? T.named(cm![2]!),
            value: parseE(cm![3]!.replace(/;$/, ""), losses) });
          i.n++;
        } else if (/^(type|record|union)\b/.test(line)) {
          losses.t2(`austral/${line.split(/\s/)[0]}`, "declaration outside the subset");
          decls.push({ kind: "native", source: line, lang });
          i.n++;
        } else {
          const stmts = parseStmts(lines, i, losses);
          if (!stmts.length && i.n < lines.length) i.n++;
          for (const s of stmts) pushMain(decls, s);
        }
      }
      return { module: { decls }, losses };
    },
    emit(module0) {
      const losses = new Losses();
      const module = expandCompoundModule(lowerForEmit(module0, lang, losses, {
        lambda: false, map: false, array: false, repr: "none",
        placeholder: { kind: "int", value: 0 },
      }));
      emitGate(module, lang, losses, { lambda: false, forEach: false, nullLit: false,
        map: false, array: false, breakContinue: false });
      const type = (t?: Type) => typeStr(t, { int: "Int", float: "Float64", bool: "Bool",
        void: "Unit", string: "String", any: "Int" });
      const fns: string[] = [];
      for (const d of module.decls) {
        if (d.kind === "fn") {
          const isMain = d.name === "_main" || d.name === "main";
          const params = d.params.map((p) => `${p.name}: ${type(p.type)}`).join(", ");
          const body = emitStmts(dedupeLets(d.body));
          if (isMain) body.push("return ExitSuccess();");
          fns.push([
            `function ${isMain ? "main" : d.name}(${params}): ${isMain ? "ExitCode" : type(d.ret)} is`,
            ...body.map((l) => "    " + l),
            "end;",
          ].join("\n"));
        } else if (d.kind === "const") {
          fns.push(`constant ${d.name}: ${type(d.type)} := ${expr(d.value)};`);
        } else if (d.kind === "comment") fns.push(`-- ${d.text}`);
        else {
          losses.t2(`austral/${d.kind}`, `${d.kind} decl has no form in the Austral subset`);
          fns.push(`-- slop T2 ${d.kind}`);
        }
      }
      const code = "module body Main is\n\n" +
        fns.map((f) => indent(f)).join("\n\n") + "\n\nend module body.\n";
      return { code, losses };
    },
  });
})();

// ---------------------------------------------------------------- Clarion
// PROGRAM / MAP prototypes / CODE sections; data decls before CODE;
// MESSAGE print; LOOP WHILE / LOOP i = a TO b; windows/queues native T2.
export const clarion = ((): LanguagePreset => {
  const lang = "clarion";
  const liftCfg: LiftCfg = {
    lang, types: { LONG: T.int, REAL: T.float, BYTE: T.bool, STRING: T.string },
    keywords: { TRUE: { kind: "bool", value: true }, FALSE: { kind: "bool", value: false },
                true: { kind: "bool", value: true }, false: { kind: "bool", value: false } },
    opMap: { and: "&&", or: "||" },
  };
  const fix = kwExprFix({ amp: true, eq: true });
  const parseE = (src: string, losses: Losses) => parseExprStr(fix(src), liftCfg, losses);
  const baseExpr = makeExpr({ calls: { print: "MESSAGE" }, nullLit: "0",
    trueLit: "TRUE", falseLit: "FALSE", op: { "&&": "AND", "||": "OR", "==": "=", "!=": "<>" } });
  const expr = (e: Expr): string =>
    e.kind === "binary" && e.op === "+" && (isStringy(e.left) || isStringy(e.right))
      ? `(${expr(e.left)} & ${expr(e.right)})`
      : e.kind === "interp"
        ? e.parts.map((pp) => typeof pp === "string" ? JSON.stringify(pp) : expr(pp)).join(" & ")
        : baseExpr(e);
  const clarionType = (t?: Type) => typeStr(t, { int: "LONG", float: "REAL", bool: "BYTE",
    void: "LONG", string: "STRING(255)", any: "LONG" });

  function parseStmts(lines: string[], i: { n: number }, losses: Losses): Stmt[] {
    const out: Stmt[] = [];
    while (i.n < lines.length) {
      const line = lines[i.n]!;
      if (/^(END|ELSE|ELSIF\b.*)$/i.test(line)) break;
      if (/^[A-Za-z_]\w*\s+PROCEDURE\b/i.test(line)) break;
      let m: RegExpMatchArray | null;
      if ((m = line.match(/^IF\s+(.+)$/i))) {
        i.n++;
        const cond = parseE(m[1]!, losses);
        const then = parseStmts(lines, i, losses);
        let els: Stmt[] | undefined;
        if (i.n < lines.length && /^ELSIF\s+/i.test(lines[i.n]!)) {
          lines[i.n] = lines[i.n]!.replace(/^ELSIF/i, "IF");
          els = parseStmts(lines, i, losses);
          out.push({ kind: "if", cond, then, else: els });
          continue;
        }
        if (i.n < lines.length && /^ELSE$/i.test(lines[i.n]!)) {
          i.n++;
          els = parseStmts(lines, i, losses);
        }
        if (i.n < lines.length && /^END$/i.test(lines[i.n]!)) i.n++;
        out.push({ kind: "if", cond, then, else: els });
      } else if ((m = line.match(/^LOOP\s+WHILE\s+(.+)$/i))) {
        i.n++;
        const body = parseStmts(lines, i, losses);
        if (i.n < lines.length && /^END$/i.test(lines[i.n]!)) i.n++;
        out.push({ kind: "while", cond: parseE(m[1]!, losses), body });
      } else if ((m = line.match(/^LOOP\s+([A-Za-z_]\w*)\s*=\s*(.+?)\s+TO\s+(.+)$/i))) {
        i.n++;
        const body = parseStmts(lines, i, losses);
        if (i.n < lines.length && /^END$/i.test(lines[i.n]!)) i.n++;
        out.push({ kind: "forRange", name: m[1]!, from: parseE(m[2]!, losses),
                   to: parseE(m[3]!, losses), inclusive: true, body });
      } else if (/^LOOP$/i.test(line)) {
        i.n++;
        const body = parseStmts(lines, i, losses);
        if (i.n < lines.length && /^END$/i.test(lines[i.n]!)) i.n++;
        out.push({ kind: "while", cond: { kind: "bool", value: true }, body });
      } else if ((m = line.match(/^RETURN(?:\s+(.+))?$/i))) {
        i.n++;
        out.push({ kind: "return", value: m[1] ? parseE(m[1], losses) : undefined });
      } else if ((m = line.match(/^MESSAGE\((.*)\)$/i))) {
        i.n++;
        out.push({ kind: "expr", expr: { kind: "call",
          callee: { kind: "name", name: "print" }, args: [parseE(m[1]!, losses)] } });
      } else if (/^BREAK$/i.test(line)) { i.n++; out.push({ kind: "break" }); }
      else if (/^CYCLE$/i.test(line)) { i.n++; out.push({ kind: "continue" }); }
      else if ((m = line.match(/^([A-Za-z_][\w.]*)\s*(\+|-|\*|\/)?=(?!=)\s*(.+)$/))) {
        i.n++;
        out.push({ kind: "assign", target: parseE(m[1]!, losses),
                   op: m[2] ? `${m[2]}=` : "=", value: parseE(m[3]!, losses) });
      } else {
        i.n++;
        out.push({ kind: "expr", expr: parseE(line, losses) });
      }
    }
    return out;
  }
  const collectLets = (ss: Stmt[], acc: Extract<Stmt, { kind: "let" }>[] = []) => {
    for (const s of ss) {
      if (s.kind === "let") acc.push(s);
      if (s.kind === "if") { collectLets(s.then, acc); if (s.else) collectLets(s.else, acc); }
      if (s.kind === "while" || s.kind === "forRange" || s.kind === "forEach" || s.kind === "forC")
        collectLets(s.body, acc);
    }
    return acc;
  };
  const emitStmts = (ss: Stmt[]): string[] => ss.flatMap((s): string[] => {
    switch (s.kind) {
      case "let": return s.init ? [`${s.name} = ${expr(s.init)}`] : [];
      case "assign": return [`${expr(s.target)} ${s.op} ${expr(s.value)}`];
      case "return": return [`RETURN${s.value ? ` ${expr(s.value)}` : ""}`];
      case "expr": return [expr(s.expr)];
      case "if": return [
        `IF ${expr(s.cond)}`,
        ...emitStmts(s.then).map((l) => "  " + l),
        ...(s.else?.length ? ["ELSE", ...emitStmts(s.else).map((l) => "  " + l)] : []),
        "END",
      ];
      case "while": return [
        `LOOP WHILE ${expr(s.cond)}`,
        ...emitStmts(s.body).map((l) => "  " + l), "END",
      ];
      case "forRange": return [
        `LOOP ${s.name} = ${expr(s.from)} TO ${s.inclusive ? expr(s.to) : `(${expr(s.to)} - 1)`}`,
        ...emitStmts(s.body).map((l) => "  " + l), "END",
      ];
      case "break": return ["BREAK"];
      case "continue": return ["CYCLE"];
      case "comment": return [`! ${s.text}`];
      case "native": return [`! slop T2 native ${s.lang}: ${s.source}`];
      default: return [`! slop T2 ${s.kind}`];
    }
  });
  return definePreset({
    schema: "slop.preset/1", id: "lang/clarion", name: "Clarion", extensions: ["clw"],
    semantics: sem({ intOverflow: "wrap", division: "float", truthiness: "c-like",
      null: "none", string: "bytes", async: "none", memory: "manual" }),
    lift(source) {
      const losses = new Losses();
      scanT2(source, lang, losses, [
        [/\bQUEUE\b|\bGROUP\b/, "queue", "queues/groups are native data structures"],
        [/\bWINDOW\b|\bREPORT\b|\bACCEPT\b/, "window", "window/report event loop is native-only"],
        [/\bFILE\b|\bVIEW\b/, "file", "file/view declarations are native-only"],
        [/\bCLASS\b|\bINTERFACE\b/, "class", "classes/interfaces are outside the subset"],
        [/\bTHREAD\b|\bBIND\b/, "thread", "threads/bind are outside the subset"],
      ]);
      const lines = source.split("\n")
        .map((l) => l.split(/("(?:\\.|[^"\\])*")/g)
          .map((part, idx) => idx % 2 === 1 ? part : part.replace(/!.*$/, ""))
          .join("").trim()).filter(Boolean);
      const decls: Decl[] = [];
      const prototypes = new Map<string, { params: Type[]; ret?: Type }>();
      const i = { n: 0 };
      const dataDecl = /^([A-Za-z_]\w*)\s+(LONG|REAL|BYTE|STRING(?:\(\d+\))?|SHORT|ULONG)$/i;
      while (i.n < lines.length) {
        const line = lines[i.n]!;
        if (/^(PROGRAM|MEMBER)\b/i.test(line)) { i.n++; continue; }
        if (/^MAP$/i.test(line)) {
          i.n++;
          while (i.n < lines.length && !/^END$/i.test(lines[i.n]!)) {
            const pm = lines[i.n]!.match(
              /^([A-Za-z_]\w*)\s+PROCEDURE\((.*)\)(?:\s*,\s*([A-Za-z]+(?:\(\d+\))?))?$/i);
            if (pm) {
              prototypes.set(pm[1]!.toLowerCase(), {
                params: pm[2]!.trim() ? pm[2]!.split(",").map((t) =>
                  liftCfg.types[t.trim().toUpperCase().replace(/\(.*\)/, "")] ?? T.any) : [],
                ret: pm[3] ? liftCfg.types[pm[3].toUpperCase()] : undefined,
              });
            }
            i.n++;
          }
          i.n++; // END
          continue;
        }
        const fm = line.match(/^([A-Za-z_]\w*)\s+PROCEDURE\((.*)\)$/i);
        if (fm) {
          i.n++;
          const proto = prototypes.get(fm[1]!.toLowerCase());
          const params: Param[] = fm[2]!.trim()
            ? fm[2]!.split(",").map((p, idx) => {
                const parts = p.trim().split(/\s+/);
                const name = parts[parts.length - 1]!;
                const ty = parts.length > 1
                  ? liftCfg.types[parts[0]!.toUpperCase().replace(/\(.*\)/, "")]
                  : proto?.params[idx];
                return { name, type: ty };
              })
            : [];
          const locals: Stmt[] = [];
          while (i.n < lines.length && !/^CODE$/i.test(lines[i.n]!)) {
            const dm = lines[i.n]!.match(dataDecl);
            if (dm) locals.push({ kind: "let", name: dm[1]!, mutable: true,
              type: liftCfg.types[dm[2]!.toUpperCase().replace(/\(.*\)/, "")] });
            i.n++;
          }
          i.n++; // CODE
          const body = [...locals, ...parseStmts(lines, i, losses)];
          decls.push({ kind: "fn", name: fm[1]!, params, ret: proto?.ret, body });
          continue;
        }
        if (/^CODE$/i.test(line)) {
          i.n++;
          for (const s of parseStmts(lines, i, losses)) pushMain(decls, s);
          continue;
        }
        const dm = line.match(dataDecl);
        if (dm) {
          i.n++;
          pushMain(decls, { kind: "let", name: dm[1]!, mutable: true,
            type: liftCfg.types[dm[2]!.toUpperCase().replace(/\(.*\)/, "")] });
          continue;
        }
        const stmts = parseStmts(lines, i, losses);
        if (!stmts.length && i.n < lines.length) i.n++;
        for (const s of stmts) pushMain(decls, s);
      }
      return { module: { decls }, losses };
    },
    emit(module0) {
      const losses = new Losses();
      const module = expandCompoundModule(lowerForEmit(module0, lang, losses, {
        lambda: false, map: false, array: false, repr: "none",
        placeholder: { kind: "int", value: 0 },
      }));
      emitGate(module, lang, losses, { lambda: false, forEach: false, map: false, nullLit: false,
        array: false });
      const { main, rest } = splitEntry(module);
      const fns = rest.filter((d): d is FnDecl => d.kind === "fn");
      const out: string[] = ["PROGRAM", "MAP"];
      for (const f of fns) {
        const ret = f.ret ?? (hasReturnValue(f.body) ? T.int : undefined);
        out.push(`${f.name} PROCEDURE(${f.params.map((p) => clarionType(p.type)).join(",")})${ret ? `,${clarionType(ret)}` : ""}`);
      }
      out.push("END");
      if (main) {
        for (const l of [...new Map(collectLets(main.body).map((x) => [x.name, x])).values()])
          out.push(`${l.name} ${clarionType(l.type)}`);
        out.push("CODE", ...emitStmts(dedupeLets(main.body)));
      }
      for (const d of rest) {
        if (d.kind === "fn") {
          out.push("");
          out.push(`${d.name} PROCEDURE(${d.params.map((p) => `${clarionType(p.type)} ${p.name}`).join(",")})`);
          for (const l of [...new Map(collectLets(d.body).map((x) => [x.name, x])).values()])
            out.push(`${l.name} ${clarionType(l.type)}`);
          out.push("CODE", ...emitStmts(dedupeLets(d.body)));
        } else if (d.kind === "const") {
          out.push(`${d.name} ${clarionType(d.type)}`, "CODE", `${d.name} = ${expr(d.value)}`);
        } else if (d.kind === "comment") out.push(`! ${d.text}`);
        else {
          losses.t2(`clarion/${d.kind}`, `${d.kind} decl has no form in the Clarion subset`);
          out.push(`! slop T2 ${d.kind}`);
        }
      }
      return { code: out.join("\n") + "\n", losses };
    },
  });
})();

// ---------------------------------------------------------------- Logo
// to name :a :b ... output expr ... end; make "x expr; print expr;
// if/ifelse/while/for/repeat bracket blocks; turtle commands native T2.
export const logo = ((): LanguagePreset => {
  const lang = "logo";
  type Tok = string;
  const tokenize = (src: string): Tok[] => {
    const toks: Tok[] = [];
    let i = 0;
    while (i < src.length) {
      const c = src[i]!;
      if (/\s/.test(c)) { i++; continue; }
      if (c === ";") { while (i < src.length && src[i] !== "\n") i++; continue; }
      if ("[]()".includes(c)) { toks.push(c); i++; continue; }
      const two = src.slice(i, i + 2);
      if (["<=", ">=", "<>"].includes(two)) { toks.push(two); i += 2; continue; }
      if ("+-*/=<>".includes(c)) { toks.push(c); i++; continue; }
      let j = i;
      while (j < src.length && !/[\s\[\]()+\-*/=<>;]/.test(src[j]!)) j++;
      toks.push(src.slice(i, j));
      i = j;
    }
    return toks;
  };

  function parseProgram(src: string, losses: Losses): Decl[] {
    const toks = tokenize(src);
    let pos = 0;
    const peek = () => toks[pos];
    const next = () => toks[pos++];
    // arity table: defined procedures + builtins in subset
    const arity = new Map<string, number>([
      ["print", 1], ["show", 1], ["type", 1], ["output", 1],
      ["count", 1], ["first", 1], ["last", 1], ["abs", 1], ["sqrt", 1], ["item", 2],
      ["int", 1], ["round", 1], ["random", 1], ["sum", 2], ["difference", 2],
      ["product", 2], ["quotient", 2], ["remainder", 2], ["power", 2],
      ["and", 2], ["or", 2], ["not", 1],
    ]);
    // pre-scan procedure definitions for arity
    for (let k = 0; k < toks.length; k++) {
      if (toks[k] === "to" && toks[k + 1]) {
        let n = 0, j = k + 2;
        while (toks[j]?.startsWith(":")) { n++; j++; }
        arity.set(toks[k + 1]!.toLowerCase(), n);
      }
    }
    const parseExpr = (): Expr => parseCmp();
    const parseCmp = (): Expr => {
      let l = parseAdd();
      while (["=", "<", ">", "<=", ">=", "<>"].includes(peek() ?? "")) {
        const op = next()!;
        l = { kind: "binary", op: op === "=" ? "==" : op === "<>" ? "!=" : op,
              left: l, right: parseAdd() };
      }
      return l;
    };
    const parseAdd = (): Expr => {
      let l = parseMul();
      while (peek() === "+" || peek() === "-") {
        const op = next()!;
        l = { kind: "binary", op, left: l, right: parseMul() };
      }
      return l;
    };
    const parseMul = (): Expr => {
      let l = parseUnary();
      while (peek() === "*" || peek() === "/") {
        const op = next()!;
        l = { kind: "binary", op, left: l, right: parseUnary() };
      }
      return l;
    };
    const parseUnary = (): Expr => {
      if (peek() === "-") { next(); return { kind: "unary", op: "-", expr: parseUnary() }; }
      if (peek() === "not") { next(); return { kind: "unary", op: "!", expr: parseUnary() }; }
      return parsePrimary();
    };
    const parsePrimary = (): Expr => {
      const t = next();
      if (t === undefined) {
        losses.t2("logo/parse", "unexpected end of input");
        return { kind: "native", source: "", lang };
      }
      if (/^-?\d+$/.test(t)) return { kind: "int", value: parseInt(t) };
      if (/^-?\d+\.\d+$/.test(t)) return { kind: "float", value: parseFloat(t) };
      if (t === "[") {
        const items: Expr[] = [];
        while (peek() !== "]" && peek() !== undefined) items.push(parseExpr());
        if (peek() === "]") next();
        return { kind: "array", items };
      }
      if (t.startsWith(":")) return { kind: "name", name: t.slice(1) };
      if (t.startsWith('"')) return { kind: "string", value: t.slice(1) };
      if (t === "true") return { kind: "bool", value: true };
      if (t === "false") return { kind: "bool", value: false };
      if (t === "(") {
        // parenthesised expr or call (name args...)
        const save = pos;
        const inner = peek();
        if (inner && arity.has(inner.toLowerCase())) {
          const name = next()!;
          const args: Expr[] = [];
          while (peek() !== ")" && peek() !== undefined) args.push(parseExpr());
          next(); // )
          return { kind: "call",
            callee: { kind: "name", name: name === "print" || name === "show" ? "print" : name },
            args };
        }
        // (name args...) user-procedure call, unless an operator follows
        if (inner && /^[A-Za-z_]\w*$/.test(inner) &&
            !["+", "-", "*", "/", "=", "<", ">", "<>", "and", "or"].includes(toks[pos + 1] ?? "")) {
          const name = next()!;
          const args: Expr[] = [];
          while (peek() !== ")" && peek() !== undefined) args.push(parseExpr());
          next(); // )
          return { kind: "call", callee: { kind: "name", name }, args };
        }
        pos = save;
        const e = parseExpr();
        if (peek() === ")") next();
        return e;
      }
      if (arity.has(t.toLowerCase())) {
        const n = arity.get(t.toLowerCase())!;
        const args: Expr[] = [];
        for (let k = 0; k < n; k++) args.push(parseExpr());
        if (t === "item") return { kind: "index", object: args[1]!, index: args[0]! };
        if (t === "power") return { kind: "binary", op: "**", left: args[0]!, right: args[1]! };
        if (t === "remainder") return { kind: "binary", op: "%", left: args[0]!, right: args[1]! };
        if (t === "quotient") return { kind: "binary", op: "//", left: args[0]!, right: args[1]! };
        return { kind: "call",
          callee: { kind: "name", name: ["print", "show", "type"].includes(t) ? "print" : t },
          args };
      }
      losses.t2("logo/unknown-word", `"${t}" is not a defined procedure or subset builtin`);
      return { kind: "native", source: t, lang };
    };
    const parseBlock = (): Stmt[] => {
      // assumes current token is [
      next();
      const body = parseStmts(true);
      if (peek() === "]") next();
      return body;
    };
    function parseStmts(inBlock: boolean): Stmt[] {
      const out: Stmt[] = [];
      while (pos < toks.length && peek() !== "]" && peek() !== "end") {
        const t = peek()!;
        if (t === "setitem") {
          next();
          const index = parseExpr();
          const object = parseExpr();
          const value = parseExpr();
          out.push({ kind: "assign",
            target: { kind: "index", object, index }, op: "=", value });
        } else if (t === "make" || t === "localmake") {
          next();
          const nameTok = next() ?? "";
          const name = nameTok.replace(/^"/, "");
          out.push({ kind: "let", name, mutable: true, init: parseExpr() });
        } else if (t === "output") {
          next();
          out.push({ kind: "return", value: parseExpr() });
        } else if (t === "stop") {
          next();
          out.push({ kind: "return" });
        } else if (t === "if" || t === "ifelse") {
          next();
          const cond = parseExpr();
          const then = parseBlock();
          const els = t === "ifelse" ? parseBlock() : undefined;
          out.push({ kind: "if", cond, then, else: els });
        } else if (t === "while" || t === "until") {
          next();
          // condition is a bracketed list in UCBLogo: while [cond] [body]
          let cond: Expr;
          if (peek() === "[") {
            next();
            cond = parseExpr();
            if (peek() === "]") next();
          } else cond = parseExpr();
          if (t === "until") cond = { kind: "unary", op: "!", expr: cond };
          out.push({ kind: "while", cond, body: parseBlock() });
        } else if (t === "for") {
          next();
          // for [i from to] [body]
          next(); // [
          const name = next() ?? "i";
          const from = parseExpr();
          const to = parseExpr();
          if (peek() === "]") next();
          out.push({ kind: "forRange", name, from, to, inclusive: true, body: parseBlock() });
        } else if (t === "foreach") {
          next();
          const iter = parseExpr();
          const varTok = peek();
          // foreach [list] [body] with ? as element, or foreach list "x [body]
          let name = "_item";
          if (varTok?.startsWith('"')) { name = next()!.slice(1); }
          const body = parseBlock();
          out.push({ kind: "forEach", name, iter, body });
          losses.t1("logo/foreach", "foreach lifted as forEach; element variable bridged");
        } else if (t === "repeat") {
          next();
          const count = parseExpr();
          out.push({ kind: "forRange", name: "_i", from: { kind: "int", value: 1 },
                     to: count, inclusive: true, body: parseBlock() });
          losses.t1("logo/repeat", "repeat n lifted as counted forRange from 1");
        } else if (t === "to" && !inBlock) {
          break; // handled at program level
        } else {
          out.push({ kind: "expr", expr: parseExpr() });
        }
      }
      return out;
    }
    const decls: Decl[] = [];
    while (pos < toks.length) {
      if (peek() === "to") {
        next();
        const name = next() ?? "proc";
        const params: Param[] = [];
        while (peek()?.startsWith(":")) params.push({ name: next()!.slice(1) });
        const body = parseStmts(false);
        if (peek() === "end") next();
        decls.push({ kind: "fn", name, params, body });
      } else {
        const stmts = parseStmts(false);
        if (!stmts.length && pos < toks.length) pos++;
        for (const s of stmts) pushMain(decls, s);
      }
    }
    return decls;
  }

  const expr = (e: Expr): string => {
    switch (e.kind) {
      case "int": case "float": return String(e.value);
      case "bool": return e.value ? "true" : "false";
      case "string": return /\s/.test(e.value) ? `[${e.value}]` : `"${e.value}`;
      case "null": return '""';
      case "name": return `:${e.name}`;
      case "interp": return e.parts.map((p) =>
        typeof p === "string" ? `"${p}` : expr(p)).join(" ");
      case "array": return `[${e.items.map(expr).join(" ")}]`;
      case "map": return `[${e.entries.map((en) => `${expr(en.key)} ${expr(en.value)}`).join(" ")}]`;
      case "binary": {
        if (e.op === "**") return `(power ${expr(e.left)} ${expr(e.right)})`;
        if (e.op === "%") return `(remainder ${expr(e.left)} ${expr(e.right)})`;
        if (e.op === "//") return `(quotient ${expr(e.left)} ${expr(e.right)})`;
        const op = e.op === "==" ? "=" : e.op === "!=" ? "<>"
          : e.op === "&&" ? "and" : e.op === "||" ? "or" : e.op;
        if (op === "and" || op === "or")
          return `(${op} ${expr(e.left)} ${expr(e.right)})`;
        return `(${expr(e.left)} ${op} ${expr(e.right)})`;
      }
      case "unary": return e.op === "!" ? `(not ${expr(e.expr)})` : `(- ${expr(e.expr)})`;
      case "call": {
        const flat = flattenName(e.callee);
        // fn-valued callee (lambda/index/call result): no Logo form in
        // subset and lambda is T2-gated; parseable placeholder, not junk
        if (!flat) return "0";
        const name = flat === "print" ? "print" : flat;
        return `(${name}${e.args.length ? " " + e.args.map(expr).join(" ") : ""})`;
      }
      case "member": return `:${e.name}`; // T2-gated
      case "ternary": return `(ifelse ${expr(e.cond)} [${expr(e.then)}] [${expr(e.else)}])`;
      case "index": return `(item ${expr(e.index)} ${expr(e.object)})`;
      case "lambda": return '""';
      case "await": return expr(e.expr);
      case "new": return expr(e.callee);
      case "native": return `; slop T2 native ${e.lang}`;
    }
  };
  const emitStmts = (ss: Stmt[]): string[] => ss.flatMap((s): string[] => {
    switch (s.kind) {
      case "let": return [`make "${s.name} ${s.init ? expr(s.init) : '""'}`];
      case "assign":
        if (s.target.kind === "index")
          return [`setitem ${expr(s.target.index)} ${expr(s.target.object)} ${expr(s.value)}`];
        return [`make "${s.target.kind === "name" ? s.target.name : "x"} ${expr(s.value)}`];
      case "return": return [s.value ? `output ${expr(s.value)}` : "stop"];
      case "expr": return [expr(s.expr).replace(/^\((print) /, "$1 ").replace(/\)$/, "")];
      case "if": return s.else?.length
        ? [`ifelse ${expr(s.cond)} [`, ...emitStmts(s.then).map((l) => "  " + l),
           "] [", ...emitStmts(s.else).map((l) => "  " + l), "]"]
        : [`if ${expr(s.cond)} [`, ...emitStmts(s.then).map((l) => "  " + l), "]"];
      case "while": return [
        `while [${expr(s.cond)}] [`,
        ...emitStmts(s.body).map((l) => "  " + l), "]",
      ];
      case "forRange": return [
        `for [${s.name} ${expr(s.from)} ${s.inclusive ? expr(s.to) : `(${expr(s.to)} - 1)`}] [`,
        ...emitStmts(s.body).map((l) => "  " + l), "]",
      ];
      case "forEach": return [
        `foreach ${expr(s.iter)} "${s.name} [`,
        ...emitStmts(s.body).map((l) => "  " + l), "]",
      ];
      case "comment": return [`; ${s.text}`];
      case "native": return [`; slop T2 native ${s.lang}: ${s.source}`];
      default: return [`; slop T2 ${s.kind}`];
    }
  });
  return definePreset({
    schema: "slop.preset/1", id: "lang/logo", name: "Logo", extensions: ["lgo"],
    semantics: sem({ intOverflow: "float53", division: "float", truthiness: "strict-bool",
      null: "none", string: "bytes", async: "none", memory: "gc" }),
    lift(source) {
      const losses = new Losses();
      scanT2(source, lang, losses, [
        [/\b(fd|forward|bk|back|rt|right|lt|left|penup|pendown|pu|pd|home|clearscreen|cs|setxy|setpos|arc|circle)\b/,
          "turtle", "turtle graphics are native-only"],
        [/\b(run|eval|apply|invoke)\b/, "eval", "eval/run is outside the subset"],
        [/\b(map|filter|reduce)\b/, "higher-order", "higher-order list ops are outside the subset"],
      ]);
      return { module: { decls: parseProgram(source, losses) }, losses };
    },
    emit(module0) {
      const losses = new Losses();
      const module = expandCompoundModule(lowerForEmit(module0, lang, losses, {
        lambda: false, map: false, array: true, repr: "array",
        placeholder: { kind: "int", value: 0 },
      }));
      emitGate(module, lang, losses, { lambda: false, map: false,
        nullLit: false, breakContinue: false, member: false });
      const out: string[] = [];
      for (const d of module.decls) {
        if (d.kind === "fn" && d.name === "_main") out.push(...emitStmts(d.body));
        else if (d.kind === "fn") {
          out.push([
            `to ${d.name}${d.params.length ? " " + d.params.map((p) => `:${p.name}`).join(" ") : ""}`,
            ...emitStmts(dedupeLets(d.body)).map((l) => "  " + l),
            "end",
          ].join("\n"));
        } else if (d.kind === "const") out.push(`make "${d.name} ${expr(d.value)}`);
        else if (d.kind === "comment") out.push(`; ${d.text}`);
        else {
          losses.t2(`logo/${d.kind}`, `${d.kind} decl has no form in the Logo subset`);
          out.push(`; slop T2 ${d.kind}`);
        }
      }
      return { code: out.join("\n\n") + "\n", losses };
    },
  });
})();

// ---------------------------------------------------------------- Kap
// Array language: dfns {⍺+⍵}, assignment ←, dyadic calls. Print/IO and
// control flow refuse T2 (effect/glyph forms outside subset) rather than
// inventing syntax; glyphs beyond arithmetic/comparison refuse.
export const kap = ((): LanguagePreset => {
  const lang = "kap";
  const GLYPHS: Record<string, string> = {
    "×": "*", "÷": "/", "≠": "!=", "≤": "<=", "≥": ">=",
    "∧": "&&", "∨": "||", "=": "==", "<": "<", ">": ">", "+": "+", "-": "-",
  };
  const GLYPH_EMIT: Record<string, string> = {
    "*": "×", "/": "÷", "!=": "≠", "<=": "≤", ">=": "≥",
    "&&": "∧", "||": "∨", "==": "=",
  };
  function parseKap(src: string, losses: Losses): Decl[] {
    const decls: Decl[] = [];
    const fnNames = new Set<string>();
    for (const m of src.matchAll(/([A-Za-z_]\w*)\s*←\s*\{/g)) fnNames.add(m[1]!);
    const tokenize = (line: string): string[] => {
      const toks: string[] = [];
      let i = 0;
      while (i < line.length) {
        const c = line[i]!;
        if (/\s/.test(c)) { i++; continue; }
        if (c === '"') {
          let j = i + 1;
          while (j < line.length && line[j] !== '"') j++;
          toks.push(line.slice(i, j + 1)); i = j + 1; continue;
        }
        if (/[0-9]/.test(c)) {
          let j = i;
          while (j < line.length && /[0-9.]/.test(line[j]!)) j++;
          toks.push(line.slice(i, j)); i = j; continue;
        }
        if (/[A-Za-z_]/.test(c)) {
          let j = i;
          while (j < line.length && /[A-Za-z0-9_]/.test(line[j]!)) j++;
          toks.push(line.slice(i, j)); i = j; continue;
        }
        toks.push(c); i++;
      }
      return toks;
    };
    const parseLineExpr = (toks: string[], params: Map<string, string>): Expr => {
      let pos = 0;
      const peek = () => toks[pos];
      const parseCmp = (): Expr => {
        let l = parseAdd();
        while (peek() && ["=", "≠", "<", ">", "≤", "≥", "∧", "∨"].includes(peek()!)) {
          const op = GLYPHS[toks[pos++]!]!;
          l = { kind: "binary", op, left: l, right: parseAdd() };
        }
        return l;
      };
      const parseAdd = (): Expr => {
        let l = parseMul();
        for (;;) {
          if (peek() === "+" || peek() === "-") {
            const op = toks[pos++]!;
            l = { kind: "binary", op, left: l, right: parseMul() };
          } else if (peek() && fnNames.has(peek()!)) {
            const name = toks[pos++]!;
            l = { kind: "call", callee: { kind: "name", name }, args: [l, parseMul()] };
          } else return l;
        }
      };
      const parseMul = (): Expr => {
        let l = parseUnary();
        while (peek() === "×" || peek() === "÷" || peek() === "*") {
          const op = GLYPHS[toks[pos++]!] ?? "*";
          l = { kind: "binary", op, left: l, right: parseUnary() };
        }
        return l;
      };
      const parseUnary = (): Expr => {
        if (peek() === "-") { pos++; return { kind: "unary", op: "-", expr: parseUnary() }; }
        if (peek() === "¬") { pos++; return { kind: "unary", op: "!", expr: parseUnary() }; }
        return parsePrimary();
      };
      const startsPrimary = (t?: string) =>
        t !== undefined && (/^[0-9"]/.test(t) || t === "(" || t === "[" ||
          t === "⍺" || t === "⍵" || /^[A-Za-z_]/.test(t));
      const parseAtom = (): Expr => {
        const t = toks[pos++];
        if (t === undefined) {
          losses.t2("kap/parse", "unexpected end of expression");
          return { kind: "native", source: "", lang };
        }
        if (/^\d+$/.test(t)) return { kind: "int", value: parseInt(t) };
        if (/^\d+\.\d+$/.test(t)) return { kind: "float", value: parseFloat(t) };
        if (t.startsWith('"')) return { kind: "string", value: t.slice(1, -1) };
        if (params.has(t)) return { kind: "name", name: params.get(t)! };
        if (t === "(") {
          const e = parseCmp();
          if (peek() === ")") pos++;
          return e;
        }
        if (t === "[") {
          const items: Expr[] = [];
          while (peek() !== "]" && peek() !== undefined) {
            items.push(parseCmp());
            if (peek() === ",") pos++;
          }
          pos++;
          return { kind: "array", items };
        }
        if (/^[A-Za-z_]/.test(t) && startsPrimary(peek()) &&
            (fnNames.has(t) || peek() === "(" || peek() === "⍺" || peek() === "⍵" || /^[0-9]/.test(peek() ?? "")))
          return { kind: "call", callee: { kind: "name", name: t }, args: [parseUnary()] };
        if (/^[A-Za-z_]/.test(t)) return { kind: "name", name: t };
        losses.t2("kap/glyph", `glyph "${t}" is outside the arithmetic subset`);
        return { kind: "native", source: t, lang };
      };
      const parsePrimary = (): Expr => {
        let e = parseAtom();
        while (peek() === "[") {
          pos++;
          const index = parseCmp();
          if (peek() === "]") pos++;
          e = { kind: "index", object: e, index };
        }
        return e;
      };
      const e = parseCmp();
      if (pos < toks.length)
        losses.t2("kap/parse", `trailing tokens "${toks.slice(pos).join(" ")}" not in subset`);
      return e;
    };
    for (const rawLine of src.split("\n")) {
      const line = rawLine.replace(/⍝.*$/, "").trim();
      if (!line) continue;
      const dfn = line.match(/^([A-Za-z_]\w*)\s*←\s*\{(.*)\}$/);
      if (dfn) {
        const bodySrc = dfn[2]!;
        const usesAlpha = bodySrc.includes("⍺");
        const usesOmega = bodySrc.includes("⍵");
        const params = new Map<string, string>();
        const paramList: Param[] = [];
        if (usesAlpha && usesOmega) {
          params.set("⍺", "a"); params.set("⍵", "b");
          paramList.push({ name: "a" }, { name: "b" });
        } else if (usesOmega) {
          params.set("⍵", "x");
          paramList.push({ name: "x" });
        }
        const segments = bodySrc.split("⋄").map((x) => x.trim()).filter(Boolean);
        const body: Stmt[] = [];
        for (const seg of segments) {
          let gm: RegExpMatchArray | null;
          if ((gm = seg.match(/^([A-Za-z_]\w*)\s*←\s*(.+)$/))) {
            body.push({ kind: "let", name: gm[1]!, mutable: true,
              init: parseLineExpr(tokenize(gm[2]!), params) });
          } else if ((gm = seg.match(/^(.+?):\s*(.+)$/)) && segments.length > 1 &&
                     seg !== segments[segments.length - 1]) {
            body.push({ kind: "if",
              cond: parseLineExpr(tokenize(gm[1]!), params),
              then: [{ kind: "return", value: parseLineExpr(tokenize(gm[2]!), params) }] });
          } else {
            body.push({ kind: "return", value: parseLineExpr(tokenize(seg), params) });
          }
        }
        decls.push({ kind: "fn", name: dfn[1]!, params: paramList, body });
        continue;
      }
      const assign = line.match(/^([A-Za-z_]\w*)\s*←\s*(.+)$/);
      if (assign) {
        pushMain(decls, { kind: "let", name: assign[1]!, mutable: true,
          init: parseLineExpr(tokenize(assign[2]!), new Map()) });
        continue;
      }
      pushMain(decls, { kind: "expr",
        expr: parseLineExpr(tokenize(line), new Map()) });
    }
    return decls;
  }
  const expr = (e: Expr, paramMap?: Map<string, string>): string => {
    switch (e.kind) {
      case "int": case "float": return String(e.value);
      case "bool": return e.value ? "1" : "0";
      case "string": return JSON.stringify(e.value);
      case "null": return "0";
      case "name": return paramMap?.get(e.name) ?? e.name;
      case "interp": return JSON.stringify(e.parts.filter((p) => typeof p === "string").join(""));
      case "array": return `[${e.items.map((i) => expr(i, paramMap)).join(", ")}]`;
      case "map": return "0";
      case "binary": return `(${expr(e.left, paramMap)}${GLYPH_EMIT[e.op] ?? e.op}${expr(e.right, paramMap)})`;
      case "unary": return e.op === "!" ? `¬${expr(e.expr, paramMap)}` : `-${expr(e.expr, paramMap)}`;
      case "call": {
        const flat = flattenName(e.callee);
        if (!flat) return "0"; // fn-valued callee: lambda T2-gated
        const name = flat;
        if (e.args.length === 2)
          return `(${expr(e.args[0]!, paramMap)} ${name} ${expr(e.args[1]!, paramMap)})`;
        if (e.args.length === 1) return `(${name} ${expr(e.args[0]!, paramMap)})`;
        return `(${name} ${e.args.map((a) => expr(a, paramMap)).join(" ")})`;
      }
      case "member": return e.name;
      case "index": return `(${expr(e.object, paramMap)}[${expr(e.index, paramMap)}])`;
      case "lambda": return "{⍵}";
      case "await": return expr(e.expr, paramMap);
      case "new": return expr(e.callee, paramMap);
      case "native": return `⍝ slop T2 native ${e.lang}`;
    }
  };
  return definePreset({
    schema: "slop.preset/1", id: "lang/kap", name: "Kap", extensions: ["kap"],
    semantics: sem({ intOverflow: "bigint", division: "float", truthiness: "c-like",
      null: "none", string: "utf8", async: "none", memory: "gc" }),
    lift(source) {
      const losses = new Losses();
      scanT2(source, lang, losses, [
        [/[⍳⍴⌽⍉↑↓⊂⊃⌈⌊⍟∘⍤⍥⌹⍋⍒]/, "glyph", "array glyph outside the arithmetic subset"],
        [/\bio:/, "io", "io: effects are native-only"],
        [/∇/, "recursion", "∇ self-recursion is outside the subset"],
        [/\bif\b|\bwhile\b|\bfor\b/, "control", "control forms are outside the Kap subset"],
      ]);
      return { module: { decls: parseKap(source, losses) }, losses };
    },
    emit(module0) {
      const losses = new Losses();
      const module = expandCompoundModule(lowerForEmit(module0, lang, losses, {
        lambda: false, map: false, array: true, repr: "none",
        placeholder: { kind: "int", value: 0 }, skipLowerModule: true,
      }));
      emitGate(module, lang, losses, { print: false, loop: false, lambda: false,
        map: false, nullLit: false, breakContinue: false, member: false });
      const out: string[] = [];
      for (const d of module.decls) {
        if (d.kind === "fn" && d.name === "_main") {
          for (const s of d.body) {
            if (s.kind === "let") out.push(`${s.name} ← ${s.init ? expr(s.init) : "0"}`);
            else if (s.kind === "assign") out.push(`${expr(s.target)} ← ${expr(s.value)}`);
            else if (s.kind === "expr" && s.expr.kind === "call" &&
                     flattenName(s.expr.callee) === "print")
              out.push("⍝ slop T2 output (effect outside subset)");
            else if (s.kind === "expr") out.push(expr(s.expr));
            else {
              losses.t2(`kap/${s.kind}`, `${s.kind} has no form in the Kap subset`);
              out.push(`⍝ slop T2 ${s.kind}`);
            }
          }
        } else if (d.kind === "fn") {
          const paramMap0 = new Map<string, string>();
          if (d.params.length >= 2) {
            paramMap0.set(d.params[0]!.name, "⍺");
            paramMap0.set(d.params[1]!.name, "⍵");
          } else if (d.params.length === 1) paramMap0.set(d.params[0]!.name, "⍵");
          const segments: string[] = [];
          let kapOk = d.body.length > 0;
          for (const st of d.body) {
            if (st.kind === "let")
              segments.push(`${st.name} ← ${st.init ? expr(st.init, paramMap0) : "0"}`);
            else if (st.kind === "assign" && st.target.kind === "name")
              segments.push(`${st.target.name} ← ${expr(st.value, paramMap0)}`);
            else if (st.kind === "return")
              segments.push(expr(st.value ?? { kind: "int", value: 0 }, paramMap0));
            else if (st.kind === "if" && st.then.length === 1 &&
                     st.then[0]!.kind === "return" && !st.else?.length)
              segments.push(`${expr(st.cond, paramMap0)}: ${expr((st.then[0] as Extract<Stmt, { kind: "return" }>).value ?? { kind: "int", value: 0 }, paramMap0)}`);
            else if (st.kind === "if" && st.then.length === 1 && st.else?.length === 1 &&
                     st.then[0]!.kind === "return" && st.else[0]!.kind === "return") {
              segments.push(`${expr(st.cond, paramMap0)}: ${expr((st.then[0] as Extract<Stmt, { kind: "return" }>).value ?? { kind: "int", value: 0 }, paramMap0)}`);
              segments.push(expr((st.else[0] as Extract<Stmt, { kind: "return" }>).value ?? { kind: "int", value: 0 }, paramMap0));
            } else kapOk = false;
          }
          if (!kapOk) {
            losses.t2("kap/fn-body", "Kap dfn subset is lets/guards/tail expression (⋄ segments)");
            out.push(`⍝ slop T2 fn ${d.name}`);
            continue;
          }
          if (d.params.length > 2)
            losses.t2("kap/params", "dfns take at most two arguments (⍺/⍵)");
          out.push(`${d.name} ← {${segments.join(" ⋄ ")}}`);
          continue;
          const ret = undefined;
          const paramMap = new Map<string, string>();
          if (d.params.length >= 2) {
            paramMap.set(d.params[0]!.name, "⍺");
            paramMap.set(d.params[1]!.name, "⍵");
          } else if (d.params.length === 1) paramMap.set(d.params[0]!.name, "⍵");
          if (d.params.length > 2)
            losses.t2("kap/params", "dfns take at most two arguments (⍺/⍵)");
          out.push(`${d.name} ← {${expr(ret, paramMap)}}`);
        } else if (d.kind === "const") out.push(`${d.name} ← ${expr(d.value)}`);
        else if (d.kind === "comment") out.push(`⍝ ${d.text}`);
        else {
          losses.t2(`kap/${d.kind}`, `${d.kind} decl has no form in the Kap subset`);
          out.push(`⍝ slop T2 ${d.kind}`);
        }
      }
      return { code: out.join("\n") + "\n", losses };
    },
  });
})();

// ---------------------------------------------------------------- brace presets
const C_TYPES: Record<string, Type> = {
  int: T.int, long: T.int, short: T.int, float: T.float, double: T.float,
  bool: T.bool, string: T.string, void: T.void, auto: T.any,
};
const C_TABLE: TypeTable = { int: "int", float: "double", bool: "bool",
  void: "void", string: "string", any: "int" };

export const angelscript = bracePreset({
  id: "angelscript", name: "AngelScript", extensions: [], // .as owned by ActionScript
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "null", string: "bytes", async: "none", memory: "rc" }),
  types: C_TYPES, typeTable: C_TABLE, fnStyle: "type-first", paramStyle: "type-first",
  retStyle: "none", letStyle: "type-first", typeFirst: true, entry: "main", mainRet: "void",
  printLift: ["print"], printEmit: "print",
  printNote: "AngelScript has no standard print; host must register print()",
  arrayStyle: "brace", lambdaStyle: "function", gate: { forEach: false },
  scans: [
    [/@\s*[A-Za-z_]/, "handle", "object handles (@) are native-only"],
    [/\bforeach\b/, "foreach", "foreach over dictionary/array is outside the subset"],
    [/\bdictionary\b|\barray</, "container", "dictionary/array<T> containers are outside the subset"],
    [/\bclass\b|\binterface\b|\bmixin\b/, "class", "classes/interfaces are outside the subset"],
    [/\bswitch\b/, "switch", "switch is outside the subset"],
  ],
});

export const ballerina = bracePreset({
  id: "ballerina", name: "Ballerina", extensions: ["bal"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "nil", string: "utf8", async: "coroutine", memory: "gc" }),
  types: { int: T.int, float: T.float, boolean: T.bool, string: T.string, decimal: T.float, anydata: T.any },
  typeTable: { int: "int", float: "float", bool: "boolean", void: "()", string: "string", any: "anydata" },
  fnStyle: "ballerina", fnKw: "function", paramStyle: "type-first", retStyle: "returns", retDefault: true,
  letStyle: "type-first", typeFirst: true, entry: "main",
  printLift: ["println"], printEmit: "io:println",
  header: "import ballerina/io;",
  preLift: (s) => s.replace(/io:println/g, "println"),
  nullLit: "()",
  keywords: { true: { kind: "bool", value: true }, false: { kind: "bool", value: false } },
  forEachStyle: "foreach-in", forRangeStyle: "foreach-range",
  mapStyle: "brace", varKw: "var", lambdaStyle: "function",
  scans: [
    [/\bcheck\b|\bcheckpanic\b/, "check", "check error propagation is native-only"],
    [/\berror\b|\bfail\b/, "error", "error values are outside the subset"],
    [/\bservice\b|\bresource\s+function\b/, "service", "services/resources are native-only"],
    [/\bworker\b|\bfork\b|\bstrand\b/, "worker", "workers/strands are outside the subset"],
    [/\btable<|\bstream<|\bxml\b/, "data", "table/stream/xml types are outside the subset"],
  ],
});

export const c3 = bracePreset({
  id: "c3", name: "C3", extensions: ["c3"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "null", string: "utf8", async: "none", memory: "manual" }),
  types: { int: T.int, long: T.int, short: T.int, char: T.int, float: T.float,
    double: T.float, bool: T.bool, String: T.string, void: T.void, usz: T.int, isz: T.int },
  typeTable: { int: "int", float: "double", bool: "bool", void: "void", string: "String", any: "int" },
  fnStyle: "fn-type-first", fnKw: "fn", paramStyle: "type-first", retStyle: "none",
  letStyle: "type-first", typeFirst: true, entry: "main", mainRet: "void",
  printLift: ["printfn"], printEmit: "io::printfn",
  printNote: "io::printfn is format-based; format string not synthesized",
  header: "module app;\nimport std::io;",
  preLift: (s) => s.replace(/io::printfn/g, "printfn"),
  forEachStyle: "foreach-colon",
  scans: [
    [/\bdefer\b/, "defer", "defer is outside the subset"],
    [/\bmacro\b|\$[a-z]+\b/, "macro", "macros/compile-time $ are native-only"],
    [/\bstruct\b|\bunion\b|\bbitstruct\b/, "struct", "struct/union/bitstruct are outside the subset"],
    [/\bfault\b|\bcatch\b|\btry\b/, "fault", "faults/optionals are outside the subset"],
    [/\binterface\b|\bdistinct\b/, "distinct", "interfaces/distinct types are outside the subset"],
  ],
});

export const ceylon = bracePreset({
  id: "ceylon", name: "Ceylon", extensions: ["ceylon"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "option", string: "utf16", async: "none", memory: "gc" }),
  types: { Integer: T.int, Float: T.float, Boolean: T.bool, String: T.string,
    Void: T.void, Anything: T.any, Character: T.string },
  typeTable: { int: "Integer", float: "Float", bool: "Boolean", void: "Void",
    string: "String", any: "Anything" },
  fnStyle: "type-first", paramStyle: "type-first", retStyle: "none",
  letStyle: "value", typeFirst: true, entry: "run",
  printLift: ["print"], printEmit: "print",
  forEachStyle: "in", forRangeStyle: "for-range-in",
  mapStyle: "ceylon", arrayStyle: "brace", lambdaStyle: "ceylon", compound: false,
  scans: [
    [/\bclass\b|\binterface\b|\bobject\b/, "class", "classes/interfaces/objects are outside the subset"],
    [/\bswitch\b|\bcase\b/, "switch", "switch/case is outside the subset"],
    [/\bsatisfies\b|\bextends\b/, "satisfies", "satisfies/extends are outside the subset"],
    [/\bassert\b/, "assert", "assert is outside the subset"],
  ],
});

export const cone = bracePreset({
  id: "cone", name: "Cone", extensions: ["cone"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "null", string: "utf8", async: "none", memory: "ownership" }),
  types: { i32: T.int, i64: T.int, u32: T.int, u64: T.int, f32: T.float, f64: T.float,
    bool: T.bool, void: T.void },
  typeTable: { int: "i32", float: "f64", bool: "bool", void: "void", string: "str", any: "i32" },
  fnStyle: "kw-arrow", fnKw: "fn", paramStyle: "colon", retStyle: "arrow",
  letStyle: "let", entry: "main", paramDefault: true, retDefault: true,
  printLift: ["println"], printEmit: "println",
  printNote: "println bridged; Cone IO is library-provided, check import",
  gate: { forEach: false },
  scans: [
    [/\bregion\b|\bperm\b|\bref\b/, "permission", "permissions/regions are native-only"],
    [/\bstruct\b|\btrait\b|\bimpl\b/, "struct", "structs/traits are outside the subset"],
    [/\bmatch\b/, "match", "match is outside the subset"],
  ],
});

export const cyclone = bracePreset({
  id: "cyclone", name: "Cyclone", extensions: ["cyc"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "null", string: "bytes", async: "none", memory: "manual" }),
  types: C_TYPES, typeTable: C_TABLE, fnStyle: "type-first", paramStyle: "type-first",
  retStyle: "none", letStyle: "type-first", typeFirst: true, entry: "main", mainRet: "int",
  printLift: ["printf"], printEmit: "printf",
  printNote: "printf is format-based; format string not synthesized",
  arrayStyle: "none", gate: { forEach: false },
  scans: [
    [/@\s*(region|fat|thin|zeroterm)/, "region", "region/pointer qualifiers are native-only"],
    [/\bregion\b|\brnew\b/, "region", "regions are native-only"],
    [/\bdatatype\b|\btagcheck\b/, "datatype", "datatypes are outside the subset"],
    [/\bswitch\b/, "switch", "switch is outside the subset"],
  ],
});

export const flix = bracePreset({
  id: "flix", name: "Flix", extensions: ["flix"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "option", string: "utf16", async: "none", memory: "gc" }),
  types: { Int32: T.int, Int64: T.int, Float64: T.float, Bool: T.bool,
    String: T.string, Unit: T.void, Char: T.string },
  typeTable: { int: "Int32", float: "Float64", bool: "Bool", void: "Unit",
    string: "String", any: "Int32" },
  fnStyle: "def-colon-eq", fnKw: "def", paramStyle: "colon", retStyle: "colon",
  letStyle: "let-mut", entry: "main", mainRet: "Unit", paramDefault: true, retDefault: true,
  printLift: ["println"], printEmit: "println",
  forRangeStyle: "while",
  lambdaStyle: "arrow1", concatOp: "++", compound: false,
  preLift: (s) => s.replace(/\s\+\+\s/g, " + "),
  gate: { forEach: false },
  scans: [
    [/\beff\b|\\\s*(IO|Pure)\b/, "effect", "effect annotations are native-only"],
    [/\benum\b|\bcase\b/, "enum", "enums/pattern matching are outside the subset"],
    [/\bmatch\b/, "match", "match is outside the subset"],
    [/\bregion\b|\bref\b/, "region", "regions/refs are outside the subset"],
    [/\bchan\b|\bspawn\b/, "channel", "channels/spawn are outside the subset"],
  ],
});

export const gml = bracePreset({
  id: "gml", name: "GameMaker Language", extensions: ["gml"],
  semantics: sem({ intOverflow: "float53", division: "float", truthiness: "c-like",
    null: "none", string: "utf8", async: "none", memory: "gc" }),
  types: {}, typeTable: { int: "real", float: "real", bool: "bool", void: "undefined",
    string: "string", any: "any" },
  fnStyle: "kw-colon", fnKw: "function", paramStyle: "bare", retStyle: "none",
  letStyle: "var", entry: "top", nullLit: "undefined",
  keywords: { true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    undefined: { kind: "null" }, noone: { kind: "null" } },
  printLift: ["show_debug_message"], printEmit: "show_debug_message",
  mapStyle: "brace", lambdaStyle: "function",
  gate: { forEach: false },
  scans: [
    [/\bwith\s*\(/, "with", "with/instance scope is native-only"],
    [/\bds_(list|map|grid|stack|queue)\b/, "ds", "ds_* data structures are native-only"],
    [/\binstance_(create|destroy|exists)\b|\broom_goto\b/, "instance", "instance/room APIs are native-only"],
    [/\bconstructor\b|\bstatic\b/, "constructor", "constructors/statics are outside the subset"],
  ],
});

export const grain = bracePreset({
  id: "grain", name: "Grain", extensions: ["gr"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "option", string: "utf8", async: "none", memory: "gc" }),
  types: { Int32: T.int, Int64: T.int, Float64: T.float, Bool: T.bool, String: T.string, Void: T.void },
  typeTable: { int: "Int64", float: "Float64", bool: "Bool", void: "Void", string: "String", any: "String" },
  fnStyle: "let-arrow", paramStyle: "bare", retStyle: "none",
  letStyle: "let-mut", entry: "top", tailReturn: true,
  printLift: ["print"], printEmit: "print",
  lambdaStyle: "arrow", compound: false,
  header: "module Main",
  preLift: (s) => s.replace(/^\s*module\s+\w+\s*$/m, ""),
  gate: { forEach: false },
  scans: [
    [/\bmatch\b/, "match", "match is outside the subset"],
    [/\bdata\b|\benum\b|\brecord\b/, "data", "data/enum/record declarations are outside the subset"],
    [/\bprovide\b|\bfrom\b.*\binclude\b/, "module", "provide/include are outside the subset"],
  ],
});

export const hack = bracePreset({
  id: "hack", name: "Hack", extensions: ["hack"], // .hh owned by C++
  semantics: sem({ intOverflow: "float53", division: "float", truthiness: "strict-bool",
    null: "null", string: "bytes", async: "promise", memory: "rc" }),
  types: { int: T.int, float: T.float, bool: T.bool, string: T.string, void: T.void,
    num: T.float, mixed: T.any, dynamic: T.any },
  typeTable: { int: "int", float: "float", bool: "bool", void: "void", string: "string", any: "mixed" },
  fnStyle: "kw-colon", fnKw: "function", paramStyle: "type-first", retStyle: "colon",
  letStyle: "assign", entry: "entrypoint", varPrefix: "$", retDefault: true,
  printLift: ["echo"], printEmit: "echo",
  header: "// strict",
  preLift: (s) => s.replace(/^\s*\/\/\s*strict\s*$/m, "").replace(/^\s*<\?hh.*$/m, "")
    .replace(/\s\.\s/g, " + "), // spaced . is concat; member access is unspaced
  forEachStyle: "foreach-as",
  mapStyle: "dict", arrayStyle: "vec", concatOp: ".",
  lambdaStyle: "arrow",
  lambdaEmit: (ps, body) => ps.length === 1 ? `$${ps[0]} ==> ${body}`
    : `(${ps.map((n) => `$${n}`).join(", ")}) ==> ${body}`,
  scans: [
    [/\bkeyset\[/, "collection", "keyset literals are outside the subset"],
    [/\basync\b|\bawait\b|\bAwaitable\b/, "async", "async/Awaitable is outside the subset"],
    [/\bclass\b|\binterface\b|\btrait\b|\bshape\b/, "class", "classes/shapes are outside the subset"],
    [/\b===\b|\b!==\b/, "strict-eq", "=== strict equality bridged check needed"],
  ],
});

export const holyc = bracePreset({
  id: "holyc", name: "HolyC", extensions: ["hc"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "c-like",
    null: "null", string: "bytes", async: "none", memory: "manual" }),
  types: { I64: T.int, I32: T.int, U64: T.int, U32: T.int, F64: T.float,
    Bool: T.bool, U0: T.void },
  typeTable: { int: "I64", float: "F64", bool: "Bool", void: "U0", string: "U8*", any: "I64" },
  fnStyle: "type-first", paramStyle: "type-first", retStyle: "none",
  letStyle: "type-first", typeFirst: true, entry: "top",
  trueLit: "TRUE", falseLit: "FALSE", nullLit: "NULL",
  keywords: { TRUE: { kind: "bool", value: true }, FALSE: { kind: "bool", value: false },
    NULL: { kind: "null" }, true: { kind: "bool", value: true }, false: { kind: "bool", value: false } },
  printLift: ["Print"], printEmit: "Print",
  printNote: "Print bridged; HolyC native output is printf-style string statements",
  arrayStyle: "none", gate: { forEach: false },
  preLift: (s) => s.replace(/\b(U8|I64|I32|U64|U32|F64)\s*\*/g, "$1"),
  scans: [
    [/\bclass\b|\bunion\b/, "class", "class/union are outside the subset"],
    [/\basm\b|\bimport\b/, "asm", "inline asm/import are native-only"],
    [/\bswitch\b/, "switch", "switch is outside the subset"],
    [/\$[A-Z]+\$/, "dol-doc", "DolDoc $ commands are native-only"],
  ],
});

export const inko = bracePreset({
  id: "inko", name: "Inko", extensions: ["inko"],
  semantics: sem({ intOverflow: "panic", division: "trunc", truthiness: "strict-bool",
    null: "option", string: "utf8", async: "coroutine", memory: "rc" }),
  types: { Int: T.int, Float: T.float, Boolean: T.bool, String: T.string, Nil: T.void },
  typeTable: { int: "Int", float: "Float", bool: "Boolean", void: "Nil", string: "String", any: "Int" },
  fnStyle: "kw-arrow", fnKw: "fn", paramStyle: "colon", retStyle: "arrow",
  letStyle: "let-mut", entry: "inko-main", tailReturn: true, paramDefault: true, retDefault: true,
  printLift: ["print"], printEmit: "stdout.print",
  printNote: "stdout.print expects a String; conversion not synthesized",
  header: "import std::stdio::stdout",
  preLift: (s) => s.replace(/^\s*import\s+.*$/gm, "").replace(/stdout\.print/g, "print"),
  forRangeStyle: "while",
  gate: { forEach: false },
  scans: [
    [/\bclass\b(?! async Main)/, "class", "classes are outside the subset (entry Main excepted)"],
    [/\btrait\b|\bimpl\b/, "trait", "traits/impls are outside the subset"],
    [/\bmatch\b/, "match", "match is outside the subset"],
    [/\bmut\b(?!\s+[a-z])/, "mut-type", "mut type qualifiers are native-only"],
  ],
});

export const koka = bracePreset({
  id: "koka", name: "Koka", extensions: ["kk"],
  semantics: sem({ intOverflow: "bigint", division: "floor", truthiness: "strict-bool",
    null: "option", string: "utf8", async: "coroutine", memory: "rc" }),
  types: { int: T.int, float64: T.float, bool: T.bool, string: T.string, unit: T.void },
  typeTable: { int: "int", float: "float64", bool: "bool", void: "unit", string: "string", any: "int" },
  fnStyle: "kw-colon", fnKw: "fun", paramStyle: "colon", retStyle: "colon",
  letStyle: "var-val", letKws: ["val", "var"], entry: "main", tailReturn: true,
  whileStyle: "brace-cond", assignOp: ":=",
  printLift: ["println"], printEmit: "println",
  preLift: (s) => s
    .replace(/\bwhile\s*\{([^{}]*)\}\s*\{/g, "while ($1) {")
    .replace(/^(\s*[A-Za-z_]\w*)\s*:=/gm, "$1 =")
    .replace(/\s\+\+\s/g, " + "),
  forRangeStyle: "while",
  lambdaStyle: "fun", concatOp: "++", compound: false,
  gate: { forEach: false },
  scans: [
    [/<[a-z][\w\s,]*>/, "effect", "effect rows <...> are native-only"],
    [/\bhandler\b|\beffect\b/, "handler", "effect handlers are native-only"],
    [/\bmatch\b/, "match", "match is outside the subset"],
    [/\btype\b|\bstruct\b|\bcon\b/, "type", "type/struct declarations are outside the subset"],
  ],
});

// ---------------------------------------------------------------- indent presets
export const gdscript = indentPreset({
  id: "gdscript", name: "GDScript", extensions: ["gd"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "python",
    null: "null", string: "utf8", async: "coroutine", memory: "rc" }),
  fnKw: "func", letKw: "var", entry: "ready", print: true, loop: true,
  lambda: true, map: true, ternary: true,
  trueLit: "true", falseLit: "false", nullLit: "null", comment: "#",
  types: { int: T.int, float: T.float, bool: T.bool, String: T.string, void: T.void },
  typeTable: { int: "int", float: "float", bool: "bool", void: "void", string: "String", any: "Variant" },
  scans: [
    [/\bsignal\b/, "signal", "signals are native-only"],
    [/@onready\b|@export\b|@tool\b/, "annotation", "@ annotations are native-only"],
    [/\$[A-Za-z_]/, "node-path", "$Node paths are native-only"],
    [/\bawait\b/, "await", "await is outside the subset"],
    [/\bextends\b|\bclass_name\b/, "extends", "extends/class_name are native-only"],
  ],
});

export const bend = indentPreset({
  id: "bend", name: "Bend", extensions: ["bend"],
  semantics: sem({ intOverflow: "wrap", division: "float", truthiness: "strict-bool",
    null: "none", string: "utf8", async: "none", memory: "gc" }),
  fnKw: "def", entry: "main", print: false, loop: false, ternary: true,
  trueLit: "True", falseLit: "False", nullLit: "None", comment: "#",
  types: { u24: T.int, i24: T.int, f24: T.float, bool: T.bool },
  typeTable: { int: "u24", float: "f24", bool: "bool", void: "None", string: "String", any: "u24" },
  scans: [
    [/\bmatch\b|\bswitch\b|\bfold\b/, "match", "match/switch/fold are native-only"],
    [/\bIO\b/, "io", "IO effect threading is native-only; no plain print"],
    [/\bwhile\b|\bfor\b/, "loop", "Bend has no loops; recursion/fold required"],
    [/\btype\b|\bobject\b/, "type", "type/object declarations are outside the subset"],
  ],
});

export const lobster = indentPreset({
  id: "lobster", name: "Lobster", extensions: ["lobster"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "nil", string: "utf8", async: "none", memory: "rc" }),
  fnKw: "def", letKw: "let", entry: "top", print: true, loop: true,
  trueLit: "true", falseLit: "false", nullLit: "nil", comment: "//",
  types: { int: T.int, float: T.float, bool: T.bool, string: T.string },
  typeTable: { int: "int", float: "float", bool: "bool", void: "void", string: "string", any: "any" },
  scans: [
    [/\bclass\b|\bstruct\b/, "class", "classes/structs are outside the subset"],
    [/\bgl_\w+|\bdraw\w*\s*\(/, "graphics", "graphics builtins are native-only"],
    [/\bswitch\b/, "switch", "switch is outside the subset"],
  ],
});

// ---------------------------------------------------------------- lisp presets
export const carp = lispPreset({
  id: "carp", name: "Carp", extensions: ["carp"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "option", string: "bytes", async: "none", memory: "ownership" }),
  defnKw: "defn", paramBrackets: "[]", setKw: "set!", defKw: "def",
  printLift: ["println", "IO.println"], printEmit: "IO.println",
  printNote: "IO.println expects a string; conversion not synthesized",
  trueLit: "true", falseLit: "false", nullLit: "nil",
  forStyle: "carp", comment: ";",
  scans: [
    [/@\w/, "borrow", "borrow @ / ref types are native-only"],
    [/\(deftype\b|\(definterface\b/, "deftype", "deftype/definterface are outside the subset"],
    [/\(register\b/, "register", "register (C interop) is native-only"],
    [/\(macro\b|\(defmacro\b/, "macro", "macros are outside the subset"],
  ],
});

export const emacsLisp = lispPreset({
  id: "emacs-lisp", name: "Emacs Lisp", extensions: ["el"],
  semantics: sem({ intOverflow: "bigint", division: "trunc", truthiness: "python",
    null: "nil", string: "utf8", async: "none", memory: "gc" }),
  defnKw: "defun", paramBrackets: "()", setKw: "setq", defKw: "defvar",
  printLift: ["message", "princ", "print"], printEmit: "message",
  printNote: "message is format-based; format string not synthesized",
  trueLit: "t", falseLit: "nil", nullLit: "nil",
  forStyle: "dolist", comment: ";",
  scans: [
    [/\(defmacro\b/, "macro", "macros are outside the subset"],
    [/\(with-current-buffer\b|\(save-excursion\b/, "buffer", "buffer state is native-only"],
    [/\(interactive\b/, "interactive", "interactive commands are native-only"],
    [/\(cl-loop\b|\(loop\b/, "cl-loop", "cl-loop is outside the subset"],
  ],
});

export const hy = lispPreset({
  id: "hy", name: "Hy", extensions: ["hy"],
  semantics: sem({ intOverflow: "bigint", division: "float", truthiness: "python",
    null: "none", string: "utf8", async: "coroutine", memory: "gc" }),
  defnKw: "defn", paramBrackets: "[]", setKw: "setv", defKw: "setv",
  printLift: ["print"], printEmit: "print",
  trueLit: "True", falseLit: "False", nullLit: "None",
  forStyle: "hy", returnKw: "return", comment: ";",
  scans: [
    [/\(defmacro\b|\(defreader\b/, "macro", "macros are outside the subset"],
    [/\(import\b.*:as\b/, "import-as", "import :as is outside the subset"],
    [/\(with\b/, "with", "with/context managers are outside the subset"],
    [/\(try\b/, "try", "try is outside the subset"],
  ],
});

export const janet = lispPreset({
  id: "janet", name: "Janet", extensions: ["janet"],
  semantics: sem({ intOverflow: "float53", division: "float", truthiness: "python",
    null: "nil", string: "bytes", async: "coroutine", memory: "gc" }),
  defnKw: "defn", paramBrackets: "[]", setKw: "set", defKw: "var",
  printLift: ["print"], printEmit: "print",
  trueLit: "true", falseLit: "false", nullLit: "nil",
  forStyle: "janet", comment: "#",
  scans: [
    [/\(defmacro\b/, "macro", "macros are outside the subset"],
    [/\(fiber\b|\(ev\/|\(thread\b/, "fiber", "fibers/ev are native-only"],
    [/\(peg\/|\(grammar\b/, "peg", "PEG grammars are native-only"],
    [/@\{|@\[/, "mutable", "mutable @table/@array literals are outside the subset"],
  ],
});

// ---------------------------------------------------------------- keyword presets
const stripHash = (l: string) => l.replace(/#.*$/, "");
void stripHash;

export const applescript = kwPreset({
  id: "applescript", name: "AppleScript", extensions: ["applescript", "scpt"],
  semantics: sem({ intOverflow: "float53", division: "float", truthiness: "strict-bool",
    null: "none", string: "utf16", async: "none", memory: "gc" }),
  stripLine: (l) => l.replace(/--.*$/, ""),
  exprFix: kwExprFix({ amp: true, eq: true }),
  trueLit: "true", falseLit: "false", nullLit: "missing value", concatAmp: true,
  fnStart: /^(?:on|to)\s+([A-Za-z_]\w*)\s*\(([^)]*)\)$/i,
  fnEnd: /^end\s+[A-Za-z_]\w*$/i,
  ifStart: /^if\s+(.+?)\s+then\s*(.*)$/i,
  elseIf: /^else\s+if\s+(.+?)\s+then$/i,
  elseKw: /^else$/i, ifEnd: /^end\s+if$/i,
  whileStart: /^repeat\s+while\s+(.+)$/i, whileEnd: /^end\s+repeat$/i,
  forRange: /^repeat\s+with\s+([A-Za-z_]\w*)\s+from\s+(.+?)\s+to\s+(.+)$/i,
  forEach: /^repeat\s+with\s+([A-Za-z_]\w*)\s+in\s+(.+)$/i,
  forEnd: /^end\s+repeat$/i,
  printRe: /^(?:log|display\s+(?:dialog|alert)|say)\s+(.+)$/i,
  returnRe: /^return(?:\s+(.+))?$/i,
  letRe: /^set\s+([A-Za-z_]\w*)\s+to\s+(.+)$/i,
  assignRe: /^set\s+([A-Za-z_]\w*)\s+to\s+(.+)$/i,
  emitFn: (d, body) => [
    `on ${d.name}(${d.params.map((p) => p.name).join(", ")})`,
    ...body, `end ${d.name}`,
  ].join("\n"),
  emitLet: (s, ex) => [`set ${s.name} to ${s.init ? ex(s.init) : "missing value"}`],
  emitAssign: (s, ex) => `set ${ex(s.target)} to ${ex(s.value)}`,
  emitPrint: (a) => `log ${a}`,
  emitIf: kwIf("end if"),
  emitWhile: (cond, body) => ["repeat while " + cond,
    ...body.map((l) => "    " + l), "end repeat"],
  emitForRange: (s, ex, body) => [
    `repeat with ${s.name} from ${ex(s.from)} to ${s.inclusive ? ex(s.to) : `(${ex(s.to)} - 1)`}`,
    ...body.map((l) => "    " + l), "end repeat"],
  emitForEach: (s, ex, body) => [
    `repeat with ${s.name} in ${ex(s.iter)}`,
    ...body.map((l) => "    " + l), "end repeat"],
  comment: "--",
  scans: [
    [/\btell\s+application\b/, "tell", "tell application automation is native-only"],
    [/\bdisplay\s+dialog\b[^"\n]*\bbuttons\b/, "dialog-buttons", "dialog buttons/choices are native UI"],
    [/\bdo\s+shell\s+script\b/, "shell", "do shell script is native-only"],
    [/\bproperty\b/, "property", "script properties are outside the subset"],
  ],
});

export const basic = kwPreset({
  id: "basic", name: "BASIC", extensions: ["bas"],
  semantics: sem({ intOverflow: "panic", division: "float", truthiness: "c-like",
    null: "none", string: "bytes", async: "none", memory: "gc" }),
  // numbered lines: the number is a label; GOTO to it stays T2 (scan)
  stripLine: (l) => l.replace(/^\s*\d+\s+/, "")
    .replace(/'.*$/, "").replace(/^\s*REM\b.*$/i, ""),
  exprFix: kwExprFix({ amp: true, eq: true }),
  trueLit: "-1", falseLit: "0", nullLit: "0", concatAmp: true,
  fnStart: /^(?:FUNCTION|SUB)\s+([A-Za-z_]\w*[$%!#]?)\s*\(([^)]*)\)$/i,
  fnEnd: /^END\s+(FUNCTION|SUB)$/i,
  ifStart: /^IF\s+(.+?)\s+THEN\s*(.*)$/i,
  elseIf: /^ELSEIF\s+(.+?)\s+THEN$/i,
  elseKw: /^ELSE$/i, ifEnd: /^END\s+IF$/i,
  whileStart: /^(?:WHILE|DO\s+WHILE)\s+(.+)$/i, whileEnd: /^(WEND|LOOP)$/i,
  forRange: /^FOR\s+([A-Za-z_]\w*)\s*=\s*(.+?)\s+TO\s+(.+?)(?:\s+STEP\s+.+)?$/i,
  forEach: /^FOR\s+EACH\s+([A-Za-z_]\w*)\s+IN\s+(.+)$/i,
  forEnd: /^NEXT(?:\s+[A-Za-z_]\w*)?$/i,
  printRe: /^PRINT\s+(.+)$/i,
  returnRe: /^(?:EXIT\s+FUNCTION|END)$/i,
  letRe: /^DIM\s+([A-Za-z_]\w*)(?:\s+AS\s+\w+)?$/i,
  assignRe: /^(?:LET\s+)?([A-Za-z_][\w.]*[$%!#]?)\s*=\s*(.+)$/i,
  emitFn: (d, body) => [
    `FUNCTION ${d.name}(${d.params.map((p) => p.name).join(", ")})`,
    ...body, "END FUNCTION",
  ].join("\n"),
  emitLet: (s, ex) => [`DIM ${s.name}`, ...(s.init ? [`${s.name} = ${ex(s.init)}`] : [])],
  emitAssign: (s, ex) => `${ex(s.target)} = ${ex(s.value)}`,
  emitPrint: (a) => `PRINT ${a}`,
  emitIf: (cond, then, els) => [
    `IF ${cond} THEN`, ...then.map((l) => "    " + l),
    ...(els?.length ? ["ELSE", ...els.map((l) => "    " + l)] : []), "END IF"],
  emitWhile: (cond, body) => [`WHILE ${cond}`,
    ...body.map((l) => "    " + l), "WEND"],
  emitForRange: (s, ex, body) => [
    `FOR ${s.name} = ${ex(s.from)} TO ${s.inclusive ? ex(s.to) : `(${ex(s.to)} - 1)`}`,
    ...body.map((l) => "    " + l), `NEXT ${s.name}`],
  emitForEach: (s, ex, body) => [
    `FOR EACH ${s.name} IN ${ex(s.iter)}`,
    ...body.map((l) => "    " + l), `NEXT ${s.name}`],
  comment: "'",
  scans: [
    [/\bGOTO\b|\bGOSUB\b|\bON\s+\w+\s+GOTO\b/, "goto", "GOTO/GOSUB line control is native-only"],
    [/\bPOKE\b|\bPEEK\b|\bCALL\s+ABSOLUTE\b/, "poke", "POKE/PEEK are native-only"],
    [/\bOPEN\b.+\bFOR\s+(INPUT|OUTPUT|RANDOM)\b/i, "file", "file I/O is outside the subset"],
  ],
  gate: { map: false, nullLit: false },
});

const xbaseCfg = (id: "dbase" | "harbour", name: string, extensions: string[],
                  semantics: Semantics, scans: T2Pat[]): KwCfg => ({
  id, name, extensions, semantics,
  stripLine: (l) => l.replace(/&&.*$/, "").replace(/^\s*\*.*$/, ""),
  exprFix: kwExprFix({ eq: true, xbase: true }),
  trueLit: ".T.", falseLit: ".F.", nullLit: "NIL",
  fnStart: /^(?:FUNCTION|PROCEDURE)\s+([A-Za-z_]\w*)\s*\(([^)]*)\)$/i,
  ifStart: /^IF\s+(.+)$/i,
  elseIf: /^ELSEIF\s+(.+)$/i,
  elseKw: /^ELSE$/i, ifEnd: /^ENDIF$/i,
  whileStart: /^DO\s+WHILE\s+(.+)$/i, whileEnd: /^ENDDO$/i,
  forRange: /^FOR\s+([A-Za-z_]\w*)\s*:?=\s*(.+?)\s+TO\s+(.+)$/i,
  forEach: /^FOR\s+EACH\s+([A-Za-z_]\w*)\s+IN\s+(.+)$/i,
  forEnd: /^NEXT$/i,
  printRe: /^\?\s*(.+)$/,
  returnRe: /^RETURN(?:\s+(.+))?$/i,
  letRe: /^LOCAL\s+([A-Za-z_]\w*)(?:\s*:=\s*(.+))?$/i,
  assignRe: /^([A-Za-z_][\w.]*)\s*:?=\s*(.+)$/,
  emitFn: (d, body) => [
    `FUNCTION ${d.name}(${d.params.map((p) => p.name).join(", ")})`,
    ...body,
  ].join("\n"),
  emitLet: (s, ex) => [`LOCAL ${s.name}${s.init ? ` := ${ex(s.init)}` : ""}`],
  emitAssign: (s, ex) => `${ex(s.target)} := ${ex(s.value)}`,
  emitPrint: (a) => `? ${a}`,
  emitIf: (cond, then, els) => [
    `IF ${cond}`, ...then.map((l) => "    " + l),
    ...(els?.length ? ["ELSE", ...els.map((l) => "    " + l)] : []), "ENDIF"],
  emitWhile: (cond, body) => [`DO WHILE ${cond}`,
    ...body.map((l) => "    " + l), "ENDDO"],
  emitForRange: (s, ex, body) => [
    `FOR ${s.name} := ${ex(s.from)} TO ${s.inclusive ? ex(s.to) : `(${ex(s.to)} - 1)`}`,
    ...body.map((l) => "    " + l), "NEXT"],
  emitForEach: (s, ex, body) => [
    `FOR EACH ${s.name} IN ${ex(s.iter)}`,
    ...body.map((l) => "    " + l), "NEXT"],
  comment: "*",
  mainFirst: true,
  scans,
  gate: { map: false },
});

export const dbase = kwPreset(xbaseCfg("dbase", "dBASE", ["prg", "dbf"],
  sem({ intOverflow: "float53", division: "float", truthiness: "strict-bool",
    null: "none", string: "bytes", async: "none", memory: "gc" }),
  [
    [/\bUSE\s+\w|\bSELECT\s+\d|\bAPPEND\s+BLANK\b|\bREPLACE\b/i, "table", "work-area/table commands are native-only"],
    [/\bSET\s+(TALK|EXACT|DELETED)\b/i, "set", "SET environment commands are native-only"],
    [/^\s*@\s*\d+\s*,/m, "say-get", "@ SAY/GET screen forms are native-only"],
    [/\bDO\s+FORM\b|\bREAD\s+EVENTS\b/i, "form", "forms/event loop are native-only"],
  ]));

// Harbour registers after dBASE: shared .prg resolves to Harbour.
export const harbour = kwPreset(xbaseCfg("harbour", "Harbour", ["prg", "hb"],
  sem({ intOverflow: "float53", division: "float", truthiness: "strict-bool",
    null: "nil", string: "bytes", async: "none", memory: "gc" }),
  [
    [/\bCLASS\b|\bMETHOD\b/i, "class", "classes/methods are outside the subset"],
    [/^\s*#\w+/m, "preprocessor", "preprocessor directives are native-only"],
    [/\bTHREAD\b|\bhb_thread\w*/i, "thread", "threads are outside the subset"],
    [/\bCODEBLOCK\b|\{\s*\|/, "codeblock", "codeblocks are outside the subset"],
  ]));

export const livecode = kwPreset({
  id: "livecode", name: "LiveCode", extensions: ["livecode"],
  semantics: sem({ intOverflow: "float53", division: "float", truthiness: "c-like",
    null: "none", string: "utf16", async: "none", memory: "gc" }),
  stripLine: (l) => l.replace(/--.*$/, "").replace(/#.*$/, ""),
  exprFix: kwExprFix({ amp: true, eq: true }),
  trueLit: "true", falseLit: "false", nullLit: "empty", concatAmp: true,
  fnStart: /^(?:function|on)\s+([A-Za-z_]\w*)\s*(?:\(([^)]*)\)|([A-Za-z_][\w,\s]*))?$/i,
  fnEnd: /^end\s+[A-Za-z_]\w*$/i,
  ifStart: /^if\s+(.+?)\s+then\s*(.*)$/i,
  elseIf: /^else\s+if\s+(.+?)\s+then$/i,
  elseKw: /^else$/i, ifEnd: /^end\s+if$/i,
  whileStart: /^repeat\s+while\s+(.+)$/i, whileEnd: /^end\s+repeat$/i,
  forRange: /^repeat\s+with\s+([A-Za-z_]\w*)\s*=\s*(.+?)\s+to\s+(.+)$/i,
  forEach: /^repeat\s+for\s+each\s+([A-Za-z_]\w*)\s+in\s+(.+)$/i,
  forEnd: /^end\s+repeat$/i,
  printRe: /^put\s+(.+?)(?<!\sinto\s.+)$/i,
  returnRe: /^return(?:\s+(.+))?$/i,
  letRe: /^put\s+(.+?)\s+into\s+([A-Za-z_]\w*)$/i, letSwap: true,
  assignRe: /^put\s+(.+?)\s+into\s+([A-Za-z_]\w*)$/i,
  emitFn: (d, body) => [
    `function ${d.name} ${d.params.map((p) => p.name).join(", ")}`.trimEnd(),
    ...body, `end ${d.name}`,
  ].join("\n"),
  emitLet: (s, ex) => [`put ${s.init ? ex(s.init) : "empty"} into ${s.name}`],
  emitAssign: (s, ex) => `put ${ex(s.value)} into ${ex(s.target)}`,
  emitPrint: (a) => `put ${a}`,
  emitIf: kwIf("end if"),
  emitWhile: (cond, body) => [`repeat while ${cond}`,
    ...body.map((l) => "    " + l), "end repeat"],
  emitForRange: (s, ex, body) => [
    `repeat with ${s.name} = ${ex(s.from)} to ${s.inclusive ? ex(s.to) : `(${ex(s.to)} - 1)`}`,
    ...body.map((l) => "    " + l), "end repeat"],
  emitForEach: (s, ex, body) => [
    `repeat for each ${s.name} in ${ex(s.iter)}`,
    ...body.map((l) => "    " + l), "end repeat"],
  comment: "--",
  scans: [
    [/\bthe\s+(text|label|name)\s+of\b|\bfield\s+"/i, "object", "stack/object references are native-only"],
    [/\banswer\b|\bask\b/i, "dialog", "answer/ask dialogs are native UI"],
    [/\bsend\b.+\bin\s+\d/i, "send", "timed send is native-only"],
    [/\bglobal\b/i, "global", "globals are outside the subset"],
  ],
  gate: { map: false },
});

export const MEGACOOK2_LANG_A: LanguagePreset[] = [
  angelscript, applescript, ats, austral, ballerina, basic, bend, c3, carp,
  ceylon, clarion, cone, cyclone, dbase, emacsLisp, flix, gdscript, gml,
  grain, hack, harbour, holyc, hy, inko, janet, kap, koka, livecode,
  lobster, logo,
];

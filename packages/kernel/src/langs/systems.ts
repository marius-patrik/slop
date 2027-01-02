// Systems / shell / legacy presets (15): Nim, Crystal, D, V, Nix, Bash,
// PowerShell, Fish, Objective-C, Pascal, Ada, Fortran, COBOL, VB, Groovy.
//
// One file, one shared core, per-language tables + grammar hooks. Every
// preset lifts/emits the same IR subset: fn/params/return, let/assign
// (+= -= *= /=), if/else, while, forRange, forEach, forC, break/continue,
// calls, print/len (IR-neutral), literals, array/map/index/member, binary/
// unary, interpolation, lambda (where the language has one), const, import,
// struct/enum/alias (where idiomatic), comments, top-level stmts (_main),
// case/switch/match (lowered to if/else chains; C-style fallthrough is
// duplicated exactly, T1), try/catch/finally + throw/raise where the
// language has them (emit to a language without them is a named T2).
//
// Never silent: anything outside the subset is a T2 loss entry (refusal),
// anything bridged with a semantic delta is T1. Native decls from other
// languages T2 on emit everywhere. Dynamic targets report dropped type
// annotations T1; typed targets report inferred types T1 when the IR had
// none. Shell function "return value" bridges through stdout capture
// (Bash/Fish) and is reported T1. Nix mutation/loops bridge through
// shadowing + recursion, reported T1. COBOL/Ada/Fortran/Pascal hoist
// declarations, reported where the shape changes.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { lex, Parser, type Tok } from "../parse";
import { definePreset, type Semantics } from "../preset";
import { flattenName, indent, renameCalls } from "../emit";

// ---------------------------------------------------------------- helpers
function t1(l: Losses, construct: string, message: string) {
  if (!l.entries.some((e) => e.tier === "T1" && e.construct === construct && e.message === message))
    l.t1(construct, message);
}
function t2(l: Losses, construct: string, message: string) {
  if (!l.entries.some((e) => e.tier === "T2" && e.construct === construct && e.message === message))
    l.t2(construct, message);
}

/** Pre-scan for native-only constructs; each hit is a named T2, never a drop. */
function scanT2(src: string, lang: string, losses: Losses,
  rules: [RegExp, string, string][]) {
  const code = stripStrings(src);
  for (const [re, construct, message] of rules)
    if (re.test(code)) t2(losses, `${lang}/${construct}`, message);
}

/** One case/switch/match arm; cond null = default/else/others arm. */
export type CaseArm = { cond: Expr | null; body: Stmt[] };
export const eqCond = (scrut: Expr, label: Expr): Expr =>
  ({ kind: "binary", op: "==", left: scrut, right: label });
export const orConds = (conds: Expr[]): Expr =>
  conds.reduce((a, b) => ({ kind: "binary", op: "||", left: a, right: b } as Expr));
export const rangeCond = (scrut: Expr, lo: Expr, hi: Expr): Expr =>
  ({ kind: "binary", op: "&&",
    left: { kind: "binary", op: ">=", left: scrut, right: lo },
    right: { kind: "binary", op: "<=", left: scrut, right: hi } });
/** Arms -> nested if/else. Default arm is the final else wherever it sat. */
export function caseChain(arms: CaseArm[]): Stmt[] {
  const def = arms.find((a) => a.cond === null);
  const rest = arms.filter((a) => a.cond !== null);
  const build = (i: number): Stmt[] => {
    if (i >= rest.length) return def ? def.body : [];
    const arm = rest[i]!;
    const els = build(i + 1);
    return [{ kind: "if", cond: arm.cond!, then: arm.body,
      else: els.length ? els : undefined }];
  };
  return build(0);
}
/** C-style fallthrough: each arm body gains following arms until a
 * break-terminated arm (breaks stripped; return/continue also stop). */
export function fallthroughArms(arms: CaseArm[]): CaseArm[] {
  const stops = (body: Stmt[]) => {
    const last = body[body.length - 1];
    return last !== undefined && ["break", "return", "continue", "throw"].includes(last.kind);
  };
  return arms.map((arm, i) => {
    if (stops(arm.body)) return { ...arm, body: arm.body.filter((x) => x.kind !== "break") };
    const body = [...arm.body];
    for (let j = i + 1; j < arms.length; j++) {
      body.push(...arms[j]!.body.filter((x) => x.kind !== "break"));
      if (stops(arms[j]!.body)) break;
    }
    return { ...arm, body };
  });
}

/** Blank out string contents (keep quotes/newlines) for safe regex scans. */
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

/**
 * Rewrite string literals. fn receives (content, quote, prefixChar) and
 * returns replacement source, or null to keep verbatim. Prefix is the char
 * immediately before the quote (e.g. $ in $"...", @ in @"...", & in &"...").
 */
function mapStrings(src: string,
  fn: (content: string, quote: string, prefix: string) => string | null): string {
  let out = "", i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"' || c === "'") {
      let j = i + 1, content = "";
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\" && j + 1 < src.length) { content += src[j] + src[j + 1]; j += 2; continue; }
        if (src[j] === c && src[j + 1] === c && c === "'") { content += "''"; j += 2; continue; }
        content += src[j]; j++;
      }
      const prefix = out.slice(-1);
      const rep = fn(content, c, prefix);
      if (rep === null) out += src.slice(i, j + 1);
      else {
        // drop a consumed prefix char if the replacement re-emits it
        if (rep.startsWith("\b")) { out = out.slice(0, -1); out += rep.slice(1); }
        else out += rep;
      }
      i = j + 1; continue;
    }
    out += c; i++;
  }
  return out;
}

/** Apply fn to code outside string literals only. */
function mapCode(src: string, fn: (code: string) => string): string {
  const parts: string[] = [];
  let cur = "", i = 0;
  const flush = () => { parts.push(fn(cur)); cur = ""; };
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"' || c === "'" || c === "`") {
      flush();
      let j = i + 1;
      while (j < src.length && src[j] !== c) { if (src[j] === "\\") j++; j++; }
      parts.push(src.slice(i, j + 1)); i = j + 1; continue;
    }
    cur += c; i++;
  }
  flush();
  return parts.join("");
}

/** Replace comment markers with // outside strings; keep comment text. */
function commentsToSlash(src: string, markers: string[]): string {
  return mapCode(src, (code) => {
    let out = code;
    for (const m of markers) {
      if (m === "#") out = out.replace(/(^|\s)#(?!!)/g, "$1//");
      else if (m === "--") out = out.replace(/--/g, "//");
      else if (m === "!") out = out.replace(/!/g, "//");
      else if (m === "'") out = out.replace(/'/g, "//");
      else if (m === "*>") out = out.replace(/\*>/g, "//");
      else if (m === ";") out = out.replace(/;/g, "//");
    }
    return out;
  });
}

const hasTypes = (m: Module) => /"kind":"(int|float|bool|string|array|map|option|named)"/.test(JSON.stringify(m));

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
      case "try":
        walkStmts(s.body, fn);
        if (s.catchBody) walkStmts(s.catchBody, fn);
        s.catches?.forEach((c) => walkStmts(c.body, fn));
        if (s.finallyBody) walkStmts(s.finallyBody, fn);
        break;
      case "throw": if (s.value) walkExpr(s.value, fn); break;
      default: break;
    }
  }
}
function walkModule(m: Module, fn: (e: Expr) => void) {
  for (const d of m.decls) {
    if (d.kind === "fn") walkStmts(d.body, fn);
    if (d.kind === "const") walkExpr(d.value, fn);
  }
}

/** Emit-side gate: constructs this language cannot express -> T2, named. */
function emitGate(m: Module, lang: string, losses: Losses, opts: {
  lambda?: boolean; map?: boolean; await?: boolean; async?: boolean;
  struct?: boolean; enum?: boolean; alias?: boolean; import?: boolean;
  continueKw?: boolean; breakKw?: boolean;
  try?: boolean; throw?: boolean;
}) {
  walkModule(m, (e) => {
    if (e.kind === "lambda" && !opts.lambda)
      t2(losses, `${lang}/lambda`, "lambda has no form in this subset");
    if (e.kind === "map" && !opts.map)
      t2(losses, `${lang}/map`, "map literal has no form in this subset");
    if (e.kind === "await" && !opts.await)
      t2(losses, `${lang}/await`, "await has no form in this subset");
    if (e.kind === "native")
      t2(losses, `native/${e.lang}`, `native block cannot emit as ${lang}`);
  });
  const stmtGate = (ss: Stmt[]) => {
    for (const s of ss) {
      if (s.kind === "continue" && opts.continueKw === false)
        t2(losses, `${lang}/continue`, "no continue statement; restructure the loop");
      if (s.kind === "break" && opts.breakKw === false)
        t2(losses, `${lang}/break`, "no break statement; restructure the loop");
      if (s.kind === "native")
        t2(losses, `native/${s.lang}`, `native block cannot emit as ${lang}`);
      if (s.kind === "try" && !opts.try)
        t2(losses, `${lang}/try`, "try/catch has no form in this subset");
      if (s.kind === "throw" && !opts.throw)
        t2(losses, `${lang}/throw`, "throw/raise has no form in this subset");
      if (s.kind === "if") { stmtGate(s.then); if (s.else) stmtGate(s.else); }
      if (s.kind === "while" || s.kind === "forRange" || s.kind === "forEach" || s.kind === "forC")
        stmtGate(s.body);
      if (s.kind === "try") {
        stmtGate(s.body);
        if (s.catchBody) stmtGate(s.catchBody);
        s.catches?.forEach((c) => stmtGate(c.body));
        if (s.finallyBody) stmtGate(s.finallyBody);
      }
    }
  };
  for (const d of m.decls) {
    if (d.kind === "fn") {
      stmtGate(d.body);
      if (d.async && !opts.async)
        t2(losses, `${lang}/async`, "async function has no form in this subset");
    }
    if (d.kind === "struct" && !opts.struct)
      t2(losses, `${lang}/struct`, "struct/record decl has no form in this subset");
    if (d.kind === "enum" && !opts.enum)
      t2(losses, `${lang}/enum`, "enum decl has no form in this subset");
    if (d.kind === "alias" && !opts.alias)
      t2(losses, `${lang}/alias`, "type alias has no form in this subset");
    if (d.kind === "import" && opts.import === false)
      t2(losses, `${lang}/import`, "import decl has no form in this subset");
    if (d.kind === "native")
      t2(losses, `native/${d.lang}`, `native block cannot emit as ${lang}`);
  }
}

// ------------------------------------------------------------- type infer
type Env = Map<string, Type>;
function fnSigs(m: Module): Map<string, Extract<Decl, { kind: "fn" }>> {
  const out = new Map<string, Extract<Decl, { kind: "fn" }>>();
  for (const d of m.decls) if (d.kind === "fn") out.set(d.name, d);
  return out;
}
function infer(e: Expr, env: Env, sigs: Map<string, Extract<Decl, { kind: "fn" }>>): Type {
  switch (e.kind) {
    case "int": return T.int;
    case "float": return T.float;
    case "bool": return T.bool;
    case "string": case "interp": return T.string;
    case "null": return T.any;
    case "name": return env.get(e.name) ?? T.any;
    case "array": return T.array(e.items.length ? infer(e.items[0]!, env, sigs) : T.any);
    case "map": return T.map(
      e.entries.length ? infer(e.entries[0]!.key, env, sigs) : T.string,
      e.entries.length ? infer(e.entries[0]!.value, env, sigs) : T.any);
    case "index": {
      const o = infer(e.object, env, sigs);
      return o.kind === "array" || o.kind === "option" ? o.of
        : o.kind === "map" ? o.value : o.kind === "string" ? T.string : T.any;
    }
    case "member": return T.any;
    case "unary": return e.op === "!" ? T.bool : infer(e.expr, env, sigs);
    case "binary": {
      if (["==", "!=", "<", "<=", ">", ">=", "&&", "||"].includes(e.op)) return T.bool;
      const l = infer(e.left, env, sigs), r = infer(e.right, env, sigs);
      if (e.op === "+" && (l.kind === "string" || r.kind === "string")) return T.string;
      if (l.kind === "float" || r.kind === "float" || e.op === "/") return T.float;
      if (l.kind === "int" && r.kind === "int") return T.int;
      return l.kind !== "any" ? l : r;
    }
    case "call": {
      const flat = flattenName(e.callee);
      if (flat === "len") return T.int;
      if (flat === "print") return T.void;
      if (flat === "str") return T.string;
      if (flat === "int") return T.int;
      if (flat === "float") return T.float;
      const sig = flat ? sigs.get(flat) : undefined;
      return sig?.ret ?? T.any;
    }
    case "lambda": return { kind: "fn", params: e.params.map((p) => p.type ?? T.any), ret: e.ret ?? T.any };
    case "await": return infer(e.expr, env, sigs);
    case "native": return T.any;
  }
}
const isStringy = (e: Expr, env: Env, sigs: Map<string, Extract<Decl, { kind: "fn" }>>) =>
  infer(e, env, sigs).kind === "string";

/** Flatten a + b + c where any operand is stringy into concat parts. */
function concatParts(e: Expr, env: Env, sigs: Map<string, Extract<Decl, { kind: "fn" }>>): Expr[] | null {
  if (e.kind !== "binary" || e.op !== "+") return null;
  if (!isStringy(e, env, sigs)) return null;
  const flat = (x: Expr): Expr[] =>
    x.kind === "binary" && x.op === "+" ? [...flat(x.left), ...flat(x.right)] : [x];
  return flat(e);
}

/** Env for a fn body: params + lets (declared or inferred), recursively. */
function bodyEnv(params: Param[], body: Stmt[], sigs: Map<string, Extract<Decl, { kind: "fn" }>>): Env {
  const env: Env = new Map();
  for (const p of params) if (p.type) env.set(p.name, p.type);
  const scan = (ss: Stmt[]) => {
    for (const s of ss) {
      if (s.kind === "let") env.set(s.name, s.type ?? (s.init ? infer(s.init, env, sigs) : T.any));
      if (s.kind === "forRange") { env.set(s.name, T.int); scan(s.body); }
      if (s.kind === "forEach") {
        const it = infer(s.iter, env, sigs);
        env.set(s.name, it.kind === "array" ? it.of : T.any); scan(s.body);
      }
      if (s.kind === "if") { scan(s.then); if (s.else) scan(s.else); }
      if (s.kind === "while" || s.kind === "forC") scan(s.body);
      if (s.kind === "try") { scan(s.body); if (s.catchBody) scan(s.catchBody);
        s.catches?.forEach((c) => scan(c.body)); if (s.finallyBody) scan(s.finallyBody); }
    }
  };
  scan(body);
  return env;
}

/** All let/for variables in a body, first-seen order (for hoisting decls). */
function collectVars(body: Stmt[], sigs: Map<string, Extract<Decl, { kind: "fn" }>>,
  params: Param[] = []): { name: string; type: Type; init?: Expr }[] {
  const env = bodyEnv(params, body, sigs);
  const seen = new Set(params.map((p) => p.name));
  const out: { name: string; type: Type; init?: Expr }[] = [];
  const scan = (ss: Stmt[]) => {
    for (const s of ss) {
      if (s.kind === "let" && !seen.has(s.name)) {
        seen.add(s.name);
        out.push({ name: s.name, type: s.type ?? env.get(s.name) ?? T.any, init: s.init });
      }
      if ((s.kind === "forRange" || s.kind === "forEach") && !seen.has(s.name)) {
        seen.add(s.name);
        out.push({ name: s.name, type: env.get(s.name) ?? T.int });
      }
      if (s.kind === "assign" && s.target.kind === "name" && !seen.has(s.target.name)) {
        seen.add(s.target.name);
        out.push({ name: s.target.name,
          type: env.get(s.target.name) ?? infer(s.value, env, sigs) });
      }
      if (s.kind === "assign" && s.target.kind === "index" &&
          s.target.object.kind === "name" && !seen.has(s.target.object.name)) {
        seen.add(s.target.object.name);
        out.push({ name: s.target.object.name,
          type: env.get(s.target.object.name) ?? T.array(T.int) });
      }
      if (s.kind === "if") { scan(s.then); if (s.else) scan(s.else); }
      if (s.kind === "while" || s.kind === "forRange" || s.kind === "forEach" || s.kind === "forC")
        scan(s.body);
      if (s.kind === "try") { scan(s.body); if (s.catchBody) scan(s.catchBody);
        s.catches?.forEach((c) => scan(c.body)); if (s.finallyBody) scan(s.finallyBody); }
    }
  };
  scan(body);
  return out;
}

function retType(d: Extract<Decl, { kind: "fn" }>,
  sigs: Map<string, Extract<Decl, { kind: "fn" }>>): Type {
  if (d.ret) return d.ret;
  const env = bodyEnv(d.params, d.body, sigs);
  let found: Type | undefined;
  const scan = (ss: Stmt[]) => {
    for (const s of ss) {
      if (s.kind === "return" && s.value && !found) found = infer(s.value, env, sigs);
      if (s.kind === "if") { scan(s.then); if (s.else) scan(s.else); }
      if (s.kind === "while" || s.kind === "forRange" || s.kind === "forEach" || s.kind === "forC")
        scan(s.body);
      if (s.kind === "try") { scan(s.body); if (s.catchBody) scan(s.catchBody);
        s.catches?.forEach((c) => scan(c.body)); if (s.finallyBody) scan(s.finallyBody); }
    }
  };
  scan(d.body);
  return found && found.kind !== "any" ? found : found ? T.int : T.void;
}

/** Apply an expr transform to every expr in a module. */
function mapModuleExprs(m: Module, fn: (e: Expr) => Expr): Module {
  const fix = (e: Expr) => mapExpr(e, fn);
  const fixStmts = (ss: Stmt[]): Stmt[] => ss.map((s): Stmt => {
    switch (s.kind) {
      case "let": return { ...s, init: s.init ? fix(s.init) : undefined };
      case "assign": return { ...s, target: fix(s.target), value: fix(s.value) };
      case "return": return { ...s, value: s.value ? fix(s.value) : undefined };
      case "expr": return { ...s, expr: fix(s.expr) };
      case "if": return { ...s, cond: fix(s.cond), then: fixStmts(s.then),
        else: s.else ? fixStmts(s.else) : undefined };
      case "while": return { ...s, cond: fix(s.cond), body: fixStmts(s.body) };
      case "forRange": return { ...s, from: fix(s.from), to: fix(s.to), body: fixStmts(s.body) };
      case "forEach": return { ...s, iter: fix(s.iter), body: fixStmts(s.body) };
      case "forC": return { ...s, body: fixStmts(s.body) };
      case "try": return { ...s, body: fixStmts(s.body),
        catchBody: s.catchBody ? fixStmts(s.catchBody) : undefined,
        catches: s.catches?.map((c) => ({ ...c, body: fixStmts(c.body) })),
        finallyBody: s.finallyBody ? fixStmts(s.finallyBody) : undefined };
      case "throw": return { ...s, value: s.value ? fix(s.value) : undefined };
      default: return s;
    }
  });
  return { ...m, decls: m.decls.map((d) =>
    d.kind === "fn" ? { ...d, body: fixStmts(d.body) }
    : d.kind === "const" ? { ...d, value: fix(d.value) } : d) };
}

/** "$x" alone is just x, not an interpolation. */
const unwrapInterp = (m: Module): Module => mapModuleExprs(m, (e) => {
  if (e.kind !== "interp") return e;
  const parts = e.parts.filter((x) => x !== "");
  return parts.length === 1 && typeof parts[0] !== "string" ? parts[0] as Expr : e;
});

/** Split decls into fns / _main bodies / others, preserving order groups. */

/** Rebuild an expr tree applying fn bottom-up. */
function mapExpr(e: Expr, fn: (e: Expr) => Expr): Expr {
  let out: Expr;
  switch (e.kind) {
    case "binary": out = { ...e, left: mapExpr(e.left, fn), right: mapExpr(e.right, fn) }; break;
    case "unary": case "await": out = { ...e, expr: mapExpr(e.expr, fn) }; break;
    case "call": out = { ...e, callee: mapExpr(e.callee, fn), args: e.args.map((a) => mapExpr(a, fn)) }; break;
    case "member": out = { ...e, object: mapExpr(e.object, fn) }; break;
    case "index": out = { ...e, object: mapExpr(e.object, fn), index: mapExpr(e.index, fn) }; break;
    case "array": out = { ...e, items: e.items.map((a) => mapExpr(a, fn)) }; break;
    case "map": out = { ...e, entries: e.entries.map((en) => ({ key: mapExpr(en.key, fn), value: mapExpr(en.value, fn) })) }; break;
    case "interp": out = { ...e, parts: e.parts.map((x) => typeof x === "string" ? x : mapExpr(x, fn)) }; break;
    case "lambda": out = { ...e, body: Array.isArray(e.body) ? e.body : mapExpr(e.body, fn) }; break;
    default: out = e;
  }
  return fn(out);
}

/**
 * Emit prep: re-let of an in-scope name becomes assign (Python-style
 * function scope; Perl preset precedent), empty interp parts dropped.
 */
function prepModule(m: Module): Module {
  const clean = (e: Expr) => mapExpr(e, (x) =>
    x.kind === "interp"
      ? { ...x, parts: x.parts.filter((part) => part !== "") }
      : x);
  const stmts = (ss: Stmt[], scopes: Set<string>[]): Stmt[] => {
    const scope = new Set<string>();
    const inScope = (n: string) => scope.has(n) || scopes.some((x) => x.has(n));
    const out: Stmt[] = [];
    for (const s of ss) {
      switch (s.kind) {
        case "let": {
          const init = s.init ? clean(s.init) : undefined;
          if (inScope(s.name)) {
            if (init) out.push({ kind: "assign", target: { kind: "name", name: s.name }, op: "=", value: init });
          } else {
            scope.add(s.name);
            out.push({ ...s, init });
          }
          break;
        }
        case "assign": out.push({ ...s, target: clean(s.target), value: clean(s.value) }); break;
        case "return": out.push({ ...s, value: s.value ? clean(s.value) : undefined }); break;
        case "expr": out.push({ ...s, expr: clean(s.expr) }); break;
        case "if": out.push({ ...s, cond: clean(s.cond),
          then: stmts(s.then, [...scopes, scope]),
          else: s.else ? stmts(s.else, [...scopes, scope]) : undefined }); break;
        case "while": out.push({ ...s, cond: clean(s.cond), body: stmts(s.body, [...scopes, scope]) }); break;
        case "forRange": {
          const inner = new Set([s.name]);
          out.push({ ...s, from: clean(s.from), to: clean(s.to),
            body: stmts(s.body, [...scopes, scope, inner]) });
          break;
        }
        case "forEach": {
          const inner = new Set([s.name]);
          out.push({ ...s, iter: clean(s.iter),
            body: stmts(s.body, [...scopes, scope, inner]) });
          break;
        }
        case "forC": out.push({ ...s, body: stmts(s.body, [...scopes, scope]) }); break;
        case "try": out.push({ ...s, body: stmts(s.body, [...scopes, scope]),
          catchBody: s.catchBody ? stmts(s.catchBody, [...scopes, scope]) : undefined,
          catches: s.catches?.map((c) => ({ ...c, body: stmts(c.body, [...scopes, scope]) })),
          finallyBody: s.finallyBody ? stmts(s.finallyBody, [...scopes, scope]) : undefined }); break;
        case "throw": out.push({ ...s, value: s.value ? clean(s.value) : undefined }); break;
        default: out.push(s);
      }
    }
    return out;
  };
  return { ...m, decls: m.decls.map((d) =>
    d.kind === "fn" ? { ...d, body: stmts(d.body, [new Set(d.params.map((x) => x.name))]) }
    : d.kind === "const" ? { ...d, value: clean(d.value) }
    : d) };
}

/** call-shaped index xs(i) -> index, for Ada/Fortran/VB. base: 1 = Fortran. */
function fixIndexCalls(m: Module, base: 0 | 1, lang: string, losses: Losses): Module {
  const arrayVars = new Set<string>();
  const fnNames = new Set<string>();
  for (const d of m.decls) {
    if (d.kind === "fn") {
      fnNames.add(d.name);
      for (const param of d.params)
        if (param.type?.kind === "array") arrayVars.add(param.name);
      const scan = (ss: Stmt[]) => {
        for (const s of ss) {
          if (s.kind === "let" && (s.type?.kind === "array" || s.init?.kind === "array"))
            arrayVars.add(s.name);
          if (s.kind === "if") { scan(s.then); if (s.else) scan(s.else); }
          if (s.kind === "while" || s.kind === "forRange" || s.kind === "forEach" || s.kind === "forC")
            scan(s.body);
        }
      };
      scan(d.body);
    }
  }
  if (base === 1 && arrayVars.size)
    t1(losses, `${lang}/index-base`, "array indexing rebased 1-based -> 0-based IR");
  const fix = (e: Expr) => mapExpr(e, (x) => {
    if (x.kind === "call" && x.callee.kind === "name" &&
        arrayVars.has(x.callee.name) && !fnNames.has(x.callee.name) &&
        x.args.length === 1) {
      const idx = x.args[0]!;
      const zero = base === 0 ? idx
        : idx.kind === "int" ? { kind: "int", value: idx.value - 1 } as Expr
        : { kind: "binary", op: "-", left: idx, right: { kind: "int", value: 1 } } as Expr;
      return { kind: "index", object: { kind: "name", name: x.callee.name }, index: zero };
    }
    return x;
  });
  const fixStmts = (ss: Stmt[]): Stmt[] => ss.map((s): Stmt => {
    switch (s.kind) {
      case "let": return { ...s, init: s.init ? fix(s.init) : undefined };
      case "assign": return { ...s, target: fix(s.target), value: fix(s.value) };
      case "return": return { ...s, value: s.value ? fix(s.value) : undefined };
      case "expr": return { ...s, expr: fix(s.expr) };
      case "if": return { ...s, cond: fix(s.cond), then: fixStmts(s.then),
        else: s.else ? fixStmts(s.else) : undefined };
      case "while": return { ...s, cond: fix(s.cond), body: fixStmts(s.body) };
      case "forRange": return { ...s, from: fix(s.from), to: fix(s.to), body: fixStmts(s.body) };
      case "forEach": return { ...s, iter: fix(s.iter), body: fixStmts(s.body) };
      case "forC": return { ...s, body: fixStmts(s.body) };
      default: return s;
    }
  });
  return { ...m, decls: m.decls.map((d) =>
    d.kind === "fn" ? { ...d, body: fixStmts(d.body) } : d) };
}

function splitModule(m: Module) {
  const fns = m.decls.filter((d): d is Extract<Decl, { kind: "fn" }> =>
    d.kind === "fn" && d.name !== "_main");
  const main = m.decls.filter((d): d is Extract<Decl, { kind: "fn" }> =>
    d.kind === "fn" && d.name === "_main").flatMap((d) => d.body);
  const userMain = fns.find((d) => d.name === "main");
  return { fns, main, userMain, hasMain: main.length > 0 };
}

// ------------------------------------------------------------ emit: expr
export type ExprCfg = {
  nullLit: string; trueLit: string; falseLit: string;
  op?: Record<string, string>;
  /** IR-neutral call -> target source; return null to fall through */
  call?: (name: string, args: Expr[], self: (e: Expr) => string) => string | null;
  name?: (n: string) => string;
  member?: (obj: string, name: string, e: Expr) => string;
  index?: (obj: string, idx: string, e: Expr) => string;
  arrayLit?: (items: string[]) => string;
  mapLit?: (entries: [string, string][], raw: { key: Expr; value: Expr }[]) => string;
  interp?: (parts: (string | Expr)[], self: (e: Expr) => string) => string;
  lambda?: (e: Extract<Expr, { kind: "lambda" }>, self: (e: Expr) => string) => string;
  stringLit?: (v: string) => string;
  /** binary override (concat etc); null = default */
  binary?: (e: Extract<Expr, { kind: "binary" }>, self: (e: Expr) => string) => string | null;
  unary?: (op: string, inner: string) => string;
  awaitKw?: string;
  comment: (text: string) => string;
  lang: string;
};

export function emitExpr(e: Expr, cfg: ExprCfg): string {
  const self = (x: Expr) => emitExpr(x, cfg);
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "bool": return e.value ? cfg.trueLit : cfg.falseLit;
    case "string": return cfg.stringLit ? cfg.stringLit(e.value) : JSON.stringify(e.value);
    case "null": return cfg.nullLit;
    case "name": return cfg.name ? cfg.name(e.name) : e.name;
    case "interp":
      return cfg.interp ? cfg.interp(e.parts, self)
        : e.parts.map((p) => typeof p === "string"
            ? (cfg.stringLit ? cfg.stringLit(p) : JSON.stringify(p)) : self(p)).join(" + ");
    case "array": {
      const items = e.items.map(self);
      return cfg.arrayLit ? cfg.arrayLit(items) : `[${items.join(", ")}]`;
    }
    case "map": {
      const entries = e.entries.map((en) => [self(en.key), self(en.value)] as [string, string]);
      return cfg.mapLit ? cfg.mapLit(entries, e.entries)
        : `{${entries.map(([k, v]) => `${k}: ${v}`).join(", ")}}`;
    }
    case "binary": {
      const over = cfg.binary?.(e, self);
      if (over !== null && over !== undefined) return over;

        if (e.op === "post++" || e.op === "post--") return `${self(e.left)}${e.op.slice(4)}`;
        if (e.op === "pre++" || e.op === "pre--") return `${e.op.slice(3)}${self(e.left)}`;
        if (e.op === "mod" && !cfg.op?.["mod"]) {
          const pct = cfg.op?.["%"] ?? "%";
          const a = self(e.left), b = self(e.right);
          return `((${a} ${pct} ${b}) + ${b}) ${pct} ${b}`;
        }
        if (e.op === ">>>" && !cfg.op?.[">>>"]) {
          const pct = cfg.op?.["%"] ?? "%";
          const shr = cfg.op?.[">>"] ?? ">>";
          const a = self(e.left), b = self(e.right);
          return `((((${a} ${pct} 4294967296) + 4294967296) ${pct} 4294967296) ${shr} (${b} ${pct} 32))`;
        }
      const op = cfg.op?.[e.op] ?? (e.op === ":=" ? "=" : e.op);
      return `(${self(e.left)} ${op} ${self(e.right)})`;
    }
    case "unary": {
      const op = cfg.op?.[e.op] ?? e.op;
      return cfg.unary ? cfg.unary(op, self(e.expr)) : `${op}${self(e.expr)}`;
    }
    case "call": {
      const flat = flattenName(e.callee);
      if (flat && cfg.call) {
        const r = cfg.call(flat, e.args, self);
        if (r !== null) return r;
      }
      return `${self(e.callee)}(${e.args.map(self).join(", ")})`;
    }
    case "member":
      return cfg.member ? cfg.member(self(e.object), e.name, e) : `${self(e.object)}.${e.name}`;
    case "index":
      return cfg.index ? cfg.index(self(e.object), self(e.index), e)
        : `${self(e.object)}[${self(e.index)}]`;
    case "lambda":
      return cfg.lambda ? cfg.lambda(e, self)
        : `(${e.params.map((p) => p.name).join(", ")}) => ${Array.isArray(e.body) ? cfg.nullLit : self(e.body)}`;
    case "await": return `${cfg.awaitKw ?? "await"} ${self(e.expr)}`;
    case "native": return cfg.comment(`slop T2 native ${e.lang}: ${e.source}`);
  }
}

/** Default print/len/str/int/float call mapping helper. */
function stdCalls(map: Record<string, (args: Expr[], self: (e: Expr) => string) => string>) {
  return (name: string, args: Expr[], self: (e: Expr) => string): string | null =>
    map[name] ? map[name]!(args, self) : null;
}

// ------------------------------------------------------------ emit: stmt
export type StmtCfg = {
  expr: (e: Expr) => string;
  comment: (text: string) => string;
  semi?: string;
  letDecl: (s: Extract<Stmt, { kind: "let" }>) => string;
  assign?: (s: Extract<Stmt, { kind: "assign" }>) => string;
  returnStmt?: (s: Extract<Stmt, { kind: "return" }>) => string;
  exprStmt?: (s: Extract<Stmt, { kind: "expr" }>) => string;
  ifStmt: (cond: string, then: string, els: string | undefined,
    raw: Extract<Stmt, { kind: "if" }>) => string;
  whileStmt: (cond: string, body: string) => string;
  forRange: (s: Extract<Stmt, { kind: "forRange" }>, body: string) => string;
  forEach: (s: Extract<Stmt, { kind: "forEach" }>, body: string) => string;
  forC?: (s: Extract<Stmt, { kind: "forC" }>, body: string) => string;
  breakKw?: string; continueKw?: string;
  /** try/catch/finally form; absent = comment placeholder (gate names T2) */
  tryStmt?: (s: Extract<Stmt, { kind: "try" }>, body: (ss: Stmt[]) => string) => string;
  throwStmt?: (s: Extract<Stmt, { kind: "throw" }>) => string;
  /** transform a whole stmt list (hoisted-decl langs turn let into assign) */
  mapStmts?: (ss: Stmt[]) => Stmt[];
};

export function emitStmts(ss: Stmt[], cfg: StmtCfg): string {
  const list = cfg.mapStmts ? cfg.mapStmts(ss) : ss;
  return list.map((s) => emitStmt(s, cfg)).filter((x) => x !== "").join("\n");
}
export function emitStmt(s: Stmt, cfg: StmtCfg): string {
  const semi = cfg.semi ?? "";
  const body = (ss: Stmt[]) => emitStmts(ss, cfg);
  switch (s.kind) {
    case "let": return cfg.letDecl(s);
    case "assign":
      return cfg.assign ? cfg.assign(s)
        : `${cfg.expr(s.target)} ${s.op} ${cfg.expr(s.value)}${semi}`;
    case "return":
      return cfg.returnStmt ? cfg.returnStmt(s)
        : `return${s.value ? " " + cfg.expr(s.value) : ""}${semi}`;
    case "expr": return cfg.exprStmt ? cfg.exprStmt(s) : `${cfg.expr(s.expr)}${semi}`;
    case "if": return cfg.ifStmt(cfg.expr(s.cond), body(s.then),
      s.else ? body(s.else) : undefined, s);
    case "while": return cfg.whileStmt(cfg.expr(s.cond), body(s.body));
    case "forRange": return cfg.forRange(s, body(s.body));
    case "forEach": return cfg.forEach(s, body(s.body));
    case "forC": {
      if (cfg.forC) return cfg.forC(s, body(s.body));
      // generic: init; while cond { body; step }
      const parts: string[] = [];
      if (s.init) parts.push(emitStmt(s.init, cfg));
      const step = s.step ? "\n" + emitStmt(s.step, cfg) : "";
      parts.push(cfg.whileStmt(s.cond ? cfg.expr(s.cond) : "true",
        body(s.body) + step));
      return parts.join("\n");
    }
    case "break": return `${cfg.breakKw ?? "break"}${semi}`;
    case "continue": return `${cfg.continueKw ?? "continue"}${semi}`;
    case "try":
      return cfg.tryStmt ? cfg.tryStmt(s, body)
        : cfg.comment("slop T2 try/catch (no form in this subset)");
    case "throw":
      return cfg.throwStmt ? cfg.throwStmt(s)
        : cfg.comment("slop T2 throw (no form in this subset)");
    case "comment": return cfg.comment(s.text);
    case "native": return cfg.comment(`slop T2 native ${s.lang}: ${s.source}`);
  }
}

/** Hoisted-decl langs: let -> assign (decl emitted separately), recursively. */
function letsToAssign(ss: Stmt[]): Stmt[] {
  return ss.map((s): Stmt => {
    switch (s.kind) {
      case "let":
        return s.init
          ? { kind: "assign", target: { kind: "name", name: s.name }, op: "=", value: s.init }
          : { kind: "comment", text: `decl ${s.name}` };
      case "if": return { ...s, then: letsToAssign(s.then), else: s.else ? letsToAssign(s.else) : undefined };
      case "while": case "forRange": case "forEach":
        return { ...s, body: letsToAssign(s.body) } as Stmt;
      case "forC": return { ...s, body: letsToAssign(s.body) };
      case "try": return { ...s, body: letsToAssign(s.body),
        catchBody: s.catchBody ? letsToAssign(s.catchBody) : undefined,
        catches: s.catches?.map((c) => ({ ...c, body: letsToAssign(c.body) })),
        finallyBody: s.finallyBody ? letsToAssign(s.finallyBody) : undefined };
      default: return s;
    }
  }).filter((s) => !(s.kind === "comment" && s.text.startsWith("decl ")));
}

/** Brace-family stmt cfg (D/V/Groovy/ObjC/PowerShell share the shape). */
function braceStmts(cfg: Partial<StmtCfg> & Pick<StmtCfg, "expr" | "comment" | "letDecl">): StmtCfg {
  const semi = cfg.semi ?? ";";
  return {
    semi,
    ifStmt: (c, t, e) => `if (${c}) {\n${indent(t)}\n}${e !== undefined ? ` else {\n${indent(e)}\n}` : ""}`,
    whileStmt: (c, b) => `while (${c}) {\n${indent(b)}\n}`,
    forRange: (s, b) => `for (int ${s.name} = ${cfg.expr(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${cfg.expr(s.to)}; ${s.name}++) {\n${indent(b)}\n}`,
    forEach: (s, b) => `foreach (${s.name}; ${cfg.expr(s.iter)}) {\n${indent(b)}\n}`,
    tryStmt: (s, body) => {
      const catches = s.catches?.length ? s.catches
        : s.catchBody ? [{ name: s.catchName, type: s.catchType, body: s.catchBody }] : [];
      return `try {\n${indent(body(s.body))}\n}` +
        catches.map((c) => ` catch (${c.type ?? "Exception"} ${c.name ?? "e"}) {\n${indent(body(c.body))}\n}`).join("") +
        (s.finallyBody ? ` finally {\n${indent(body(s.finallyBody))}\n}` : "");
    },
    throwStmt: (s) => `throw${s.value ? " " + cfg.expr(s.value) : ""}${semi}`,
    ...cfg,
  } as StmtCfg;
}

// ----------------------------------------------------------- parse: core
/** Merge adjacent tokens: e.g. "<" ">" -> "<>", "/" "=" -> "/=". */
function mergeToks(toks: Tok[], pairs: Record<string, string>): Tok[] {
  const out: Tok[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!, n = toks[i + 1];
    if (n && pairs[t.value + "\0" + n.value] && t.span.end === n.span.start) {
      out.push({ ...t, value: pairs[t.value + "\0" + n.value]!, span: { ...t.span, end: n.span.end } });
      i++; continue;
    }
    out.push(t);
  }
  return out;
}

/** Lexer reads $name as one ident; split into $ + name for shell hooks. */
function expandDollarToks(toks: Tok[]): Tok[] {
  const out: Tok[] = [];
  for (const t of toks) {
    if (t.kind === "ident" && t.value.startsWith("$") && t.value.length > 1) {
      out.push({ kind: "punct", value: "$", span: t.span });
      out.push({ ...t, value: t.value.slice(1) });
    } else out.push(t);
  }
  return out;
}

type ParseOpts = {
  keywords?: Record<string, Expr>;
  opMap?: Record<string, string>;
  primaryHook?: (p: Parser) => Expr | null;
  python?: boolean;
};
function makeParser(src: string, lang: string, opts: ParseOpts = {}): Parser {
  const p = new Parser(lex(src, { python: opts.python }), lang);
  p.keywords = opts.keywords ?? {
    true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    null: { kind: "null" }, nil: { kind: "null" }, None: { kind: "null" },
    True: { kind: "bool", value: true }, False: { kind: "bool", value: false },
  };
  p.opMap = opts.opMap ?? {};
  if (opts.primaryHook) p.primaryHook = opts.primaryHook;
  return p;
}

const ASSIGN_OPS = ["=", "+=", "-=", "*=", "/=", "%="];

/**
 * Expression statement / assignment / let-by-assignment. `known` = names
 * already declared in scope: bare `x = v` for a new name is a let, for a
 * known name an assign (Python-style scoping, matches most targets).
 */
function exprOrAssign(p: Parser, known: Set<string>, expr: (p: Parser) => Expr): Stmt {
  const e = expr(p);
  if (ASSIGN_OPS.includes(p.peek().value)) {
    const op = p.next().value;
    const value = expr(p);
    if (op === "=" && e.kind === "name" && !known.has(e.name)) {
      known.add(e.name);
      return { kind: "let", name: e.name, mutable: true, init: value };
    }
    return { kind: "assign", target: e, op, value };
  }
  return { kind: "expr", expr: e };
}

/** Skip a balanced (...) / {...} / [...] group; opening token is current. */
function skipBalanced(p: Parser, open: string, close: string) {
  p.expect(open);
  let depth = 1;
  while (!p.eof() && depth > 0) {
    const v = p.next().value;
    if (v === open) depth++;
    if (v === close) depth--;
  }
}

/** Collect tokens until a stop value at depth 0 (not consumed). */
function collectUntil(p: Parser, stops: string[]): Tok[] {
  const out: Tok[] = [];
  let depth = 0;
  while (!p.eof()) {
    const v = p.peek().value;
    if (depth === 0 && stops.includes(v)) break;
    if (["(", "[", "{"].includes(v)) depth++;
    if ([")", "]", "}"].includes(v)) { if (depth === 0) break; depth--; }
    out.push(p.next());
  }
  return out;
}

function subParser(toks: Tok[], like: Parser): Parser {
  const p = new Parser([...toks, { kind: "eof", value: "", span: { start: 0, end: 0, line: 1 } }], like.lang);
  return p.withHooks(like);
}

/** Add a top-level stmt to decls, folding into a trailing _main. */
function pushMain(decls: Decl[], s: Stmt) {
  const prev = decls[decls.length - 1];
  if (prev?.kind === "fn" && prev.name === "_main") prev.body.push(s);
  else decls.push({ kind: "fn", name: "_main", params: [], body: [s] });
}

/** Rename lift-side stdlib calls to IR-neutral (print/len/str/int/float). */
function neutralise(m: Module, table: Record<string, string>): Module {
  return renameCalls(m, table);
}

// ------------------------------------------------------------------ types
type TypeTable = {
  int: string; float: string; bool: string; string: string;
  void: string; any: string;
  arrayOf: (of: string) => string;
  mapOf: (k: string, v: string) => string;
  optionOf?: (of: string) => string;
  namedArgs?: (name: string, args: string[]) => string;
};
function typeStr(t: Type | undefined, table: TypeTable, fallback?: Type): string {
  const tt = t ?? fallback ?? T.any;
  switch (tt.kind) {
    case "array": return table.arrayOf(typeStr(tt.of, table));
    case "map": return table.mapOf(typeStr(tt.key, table), typeStr(tt.value, table));
    case "option": return table.optionOf ? table.optionOf(typeStr(tt.of, table))
      : typeStr(tt.of, table);
    case "named": return tt.args?.length
      ? (table.namedArgs ? table.namedArgs(tt.name, tt.args.map((a) => typeStr(a, table)))
        : `${tt.name}<${tt.args.map((a) => typeStr(a, table)).join(", ")}>`)
      : tt.name;
    case "fn": return table.any;
    default: return table[tt.kind];
  }
}

/** Reverse type-name lookup: source spelling -> IR kind. */
function typeKinds(table: TypeTable, extra: Record<string, Type> = {}): Record<string, Type> {
  const out: Record<string, Type> = { ...extra };
  const kinds = ["int", "float", "bool", "string", "void", "any"] as const;
  for (const k of kinds) {
    const name = table[k].replace(/\*$/, "").trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) out[name] = T[k];
  }
  return out;
}

type TypeParseOpts = {
  kinds: Record<string, Type>;
  lang: string;
  losses: Losses;
  /** container spellings: seq[T], Array(T), List<T>, Dictionary(Of K, V)... */
  arrayNames?: string[];
  mapNames?: string[];
  optionNames?: string[];
  prefixArray?: boolean;   // []int (V)
  suffixArray?: boolean;   // int[] (D/Groovy/VB)
  arrayOfKw?: boolean;     // array of Integer (Pascal)
  pointerOption?: boolean; // *T / T* -> option, T1
};
function parseTypeG(p: Parser, o: TypeParseOpts): Type {
  // prefixes
  if (o.prefixArray && p.is("[") && p.peek(1).value === "]") {
    p.next(); p.next(); return T.array(parseTypeG(p, o));
  }
  if (p.is("?")) { p.next(); return T.option(parseTypeG(p, o)); }
  if (p.match("*") && o.pointerOption) {
    t1(o.losses, `${o.lang}/pointer`, "pointer type bridged as option");
    return T.option(parseTypeG(p, o));
  }
  if (o.arrayOfKw && p.is("array")) {
    p.next(); p.expect("of"); return T.array(parseTypeG(p, o));
  }
  const nameTok = p.next();
  if (nameTok.kind !== "ident")
    throw new Error(`${o.lang}: expected type got "${nameTok.value}" line ${nameTok.span.line}`);
  const name = nameTok.value;
  let t: Type;
  const bracketArgs = (): Type[] => {
    const open = p.next().value; // [ ( <
    if (p.is("of")) p.next(); // Dictionary(Of K, V)
    const args = [parseTypeG(p, o)];
    while (p.match(",")) args.push(parseTypeG(p, o));
    p.expect(open === "[" ? "]" : open === "(" ? ")" : ">");
    return args;
  };
  if ((o.arrayNames ?? []).includes(name) && ["[", "(", "<"].includes(p.peek().value))
    t = T.array(bracketArgs()[0]!);
  else if ((o.mapNames ?? []).includes(name) && ["[", "(", "<"].includes(p.peek().value)) {
    const a = bracketArgs(); t = T.map(a[0] ?? T.string, a[1] ?? T.any);
  } else if ((o.optionNames ?? []).includes(name) && ["[", "(", "<"].includes(p.peek().value))
    t = T.option(bracketArgs()[0]!);
  else if (name in o.kinds) t = o.kinds[name]!;
  else if (["[", "(", "<"].includes(p.peek().value) && p.peek(1).kind === "ident")
    t = T.named(name, bracketArgs());
  else t = T.named(name);
  // suffixes
  for (;;) {
    if (o.suffixArray && p.is("[") && p.peek(1).value === "]") {
      p.next(); p.next(); t = T.array(t); continue;
    }
    if (o.suffixArray && p.is("(") && p.peek(1).value === ")") {
      p.next(); p.next(); t = T.array(t); continue;
    }
    if (p.is("?") && p.peek(1).value !== ".") { p.next(); t = T.option(t); continue; }
    if (p.match("*") && o.pointerOption) {
      t1(o.losses, `${o.lang}/pointer`, "pointer type bridged as option");
      if (t.kind === "named" && /string/i.test(t.name)) t = T.string;
      else t = T.option(t);
      continue;
    }
    break;
  }
  return t;
}

/** Params: "name: type" | "type name" | "name type" | "name" (+defaults). */
function parseParamsG(p: Parser, style: "name-type" | "type-name" | "name-type-space" | "bare",
  typeOpts: TypeParseOpts, sep = ","): Param[] {
  p.expect("(");
  const params: Param[] = [];
  while (!p.is(")") && !p.eof()) {
    // skip parameter modifiers
    while (["final", "const", "ref", "out", "in", "var", "ByVal", "ByRef",
      "Optional", "mut", "static", "nonatomic"].includes(p.peek().value)) p.next();
    if (p.is(")")) break;
    let name: string, type: Type | undefined;
    if (style === "type-name" && p.peek().kind === "ident" &&
        [",", ")", "="].includes(p.peek(1).value) &&
        !(p.peek().value in typeOpts.kinds)) {
      // untyped param: Groovy `def f(x)` — name only, no type word
      name = p.ident();
    } else if (style === "type-name") {
      type = parseTypeG(p, typeOpts);
      name = p.ident();
      if (p.is("[") && p.peek(1).value === "]") { p.next(); p.next(); type = T.array(type); }
    } else {
      name = p.ident();
      if (style === "name-type" && p.match(":")) type = parseTypeG(p, typeOpts);
      else if (style === "name-type-space" && p.peek().kind === "ident")
        type = parseTypeG(p, typeOpts);
      // grouped params a, b: int (Nim/Pascal/Ada) handled by caller variant
    }
    const def = p.match("=") ? p.parseExpr() : undefined;
    params.push({ name, type, default: def });
    if (!p.match(sep)) break;
  }
  p.expect(")");
  return params;
}

/** Grouped params: (a, b: int; c: string) — Nim/Pascal/Ada style. */
function parseParamsGrouped(p: Parser, typeOpts: TypeParseOpts): Param[] {
  p.expect("(");
  const params: Param[] = [];
  while (!p.is(")") && !p.eof()) {
    while (["var", "const", "in", "out", "ref"].includes(p.peek().value)) p.next();
    const names = [p.ident()];
    while (p.is(",") && p.peek(1).kind === "ident" &&
      (p.peek(2).value === "," || p.peek(2).value === ":")) {
      p.next(); names.push(p.ident());
    }
    let type: Type | undefined;
    if (p.match(":")) type = parseTypeG(p, typeOpts);
    const def = p.match("=") ? p.parseExpr() : undefined;
    for (const name of names) params.push({ name, type, default: def });
    if (!p.match(";") && !p.match(",")) break;
  }
  p.expect(")");
  return params;
}

// ==================================================================== Nim
const nimTypes: TypeTable = {
  int: "int", float: "float", bool: "bool", string: "string",
  void: "void", any: "auto",
  arrayOf: (of) => `seq[${of}]`,
  mapOf: (k, v) => `Table[${k}, ${v}]`,
  optionOf: (of) => `Option[${of}]`,
  namedArgs: (n, a) => `${n}[${a.join(", ")}]`,
};
const nimTypeOpts = (losses: Losses): TypeParseOpts => ({
  kinds: typeKinds(nimTypes, { float64: T.float, int64: T.int, char: T.string }),
  lang: "nim", losses, arrayNames: ["seq"], mapNames: ["Table"],
  optionNames: ["Option"], pointerOption: true,
});

function nimLift(source: string) {
  const losses = new Losses();
  scanT2(source, "nim", losses, [
    [/\b(template|macro)\s+\w+/, "macro", "template/macro definitions are native-only"],
    [/\biterator\s+\w+/, "iterator", "iterators are native-only in this subset"],
    [/\b(asm|emit)\b/, "emit", "asm/emit blocks are native-only"],
    [/\bptr\b|\baddr\b|\bunsafeAddr\b/, "pointer", "raw pointers are native-only"],
  ]);
  if (losses.tier === "T2") return { module: { decls: [] }, losses };
  let src = source.replace(/^#!.*$/m, "");
  src = src.replace(/"""([\s\S]*?)"""/g, (_m, c: string) => JSON.stringify(c));
  src = mapStrings(src, (content, q, prefix) =>
    q === '"' && prefix === "&" && content.includes("{")
      ? `\bf"${content}"` : null);
  const p = makeParser(src, "nim", { python: true });
  p.opMap = { and: "&&", or: "||", div: "//", mod: "%", "==": "==" };
  p.primaryHook = (pp) => {
    if (pp.is("@") && pp.peek(1).value === "[") { pp.next(); return null; }
    if (pp.is("$")) {
      pp.next();
      return { kind: "call", callee: { kind: "name", name: "str" }, args: [pp.parseUnary()] };
    }
    if (pp.is("{")) { // table literal {"a": 1} or set {1, 2}
      const save = pp.pos;
      pp.next();
      if (pp.is("}")) { pp.next(); return { kind: "map", entries: [] }; }
      const first = pp.parseExpr();
      if (pp.match(":")) {
        const entries = [{ key: first, value: pp.parseExpr() }];
        while (pp.match(",")) {
          const k = pp.parseExpr(); pp.expect(":");
          entries.push({ key: k, value: pp.parseExpr() });
        }
        pp.expect("}");
        return { kind: "map", entries };
      }
      pp.pos = save;
      return null;
    }
    return null;
  };
  const expr = (pp: Parser) => pp.parseExpr();
  const pending: Stmt[] = [];

  const suite = (known: Set<string>, sep = ":"): Stmt[] => {
    p.expect(sep);
    if (p.peek().kind === "newline") {
      p.next();
      if (p.peek().kind !== "indent")
        throw new Error(`nim: expected indent line ${p.peek().span.line}`);
      p.next();
      const body: Stmt[] = [];
      while (p.peek().kind !== "dedent" && !p.eof()) {
        const s = stmt(known); if (s) body.push(s);
      }
      p.next();
      return body;
    }
    const s = stmt(known);
    return s ? [s] : [];
  };

  function stmt(known: Set<string>): Stmt | null {
    if (pending.length) return pending.shift()!;
    p.skipNewlines();
    const t = p.peek();
    if (t.kind === "comment") { p.next(); p.skipNewlines(); return { kind: "comment", text: t.value }; }
    if (t.value === "return") {
      p.next();
      const v = p.peek().kind === "newline" || p.peek().kind === "dedent" ? undefined : expr(p);
      p.skipNewlines(); return { kind: "return", value: v };
    }
    if (t.value === "if" || t.value === "elif" || t.value === "when") {
      if (t.value === "when") t2(losses, "nim/when", "compile-time when is native-only");
      p.next(); const cond = expr(p);
      const then = suite(new Set(known));
      p.skipNewlines();
      let els: Stmt[] | undefined;
      if (p.is("elif")) els = [stmt(known)!];
      else if (p.match("else")) els = suite(new Set(known));
      return { kind: "if", cond, then, else: els };
    }
    if (t.value === "case") {
      p.next(); const scrut = expr(p);
      p.skipNewlines();
      const indented = p.peek().kind === "indent";
      if (indented) p.next();
      const arms: CaseArm[] = [];
      for (;;) {
        p.skipNewlines();
        if (p.peek().kind === "dedent" || p.eof()) break;
        if (p.match("of")) {
          const conds: Expr[] = [];
          for (;;) {
            const lo = expr(p);
            if (p.is("..")) {
              p.next();
              conds.push(rangeCond(scrut, lo, expr(p)));
            } else conds.push(eqCond(scrut, lo));
            if (!p.match(",")) break;
          }
          arms.push({ cond: orConds(conds), body: suite(new Set(known)) });
          continue;
        }
        if (p.match("else")) {
          arms.push({ cond: null, body: suite(new Set(known)) });
          continue;
        }
        break;
      }
      if (indented && p.peek().kind === "dedent") p.next();
      t1(losses, "nim/case", "case/of lowered to if/else chain");
      const chain = caseChain(arms);
      if (chain.length > 1) pending.push(...chain.slice(1));
      return chain[0] ?? { kind: "comment", text: "empty case" };
    }
    if (t.value === "try") {
      p.next();
      const body = suite(new Set(known));
      const catches: { name?: string; type?: string; body: Stmt[] }[] = [];
      let finallyBody: Stmt[] | undefined;
      for (;;) {
        p.skipNewlines();
        if (p.match("except")) {
          const types: string[] = [];
          while (!p.is(":") && p.peek().kind !== "newline" && !p.eof()) {
            if (p.peek().kind === "ident") types.push(p.next().value);
            else p.next();
          }
          catches.push({ type: types.join(", ") || undefined,
            body: suite(new Set(known)) });
          continue;
        }
        if (p.match("finally")) { finallyBody = suite(new Set(known)); continue; }
        break;
      }
      return { kind: "try", body, catchName: catches[0]?.name,
        catchType: catches[0]?.type, catchBody: catches[0]?.body,
        catches: catches.length > 1 ? catches : undefined, finallyBody };
    }
    if (t.value === "raise") {
      p.next();
      const v = p.peek().kind === "newline" || p.peek().kind === "dedent" || p.eof()
        ? undefined : expr(p);
      p.skipNewlines();
      return { kind: "throw", value: v };
    }
    if (t.value === "while") { p.next(); const cond = expr(p); return { kind: "while", cond, body: suite(new Set(known)) }; }
    if (t.value === "for") {
      p.next();
      const name = p.ident();
      if (p.match(",")) {
        t2(losses, "nim/for-pairs", "for k, v iteration is native-only in this subset");
        p.ident();
      }
      p.expect("in");
      const iter = expr(p);
      if (p.is("..")) { // a ..< b / a .. b (lexed as .. then optional <)
        p.next();
        const inclusive = !p.match("<");
        const to = expr(p);
        const body = suite(new Set([...known, name]));
        return { kind: "forRange", name, from: iter, to, inclusive, body };
      }
      const body = suite(new Set([...known, name]));
      return { kind: "forEach", name, iter, body };
    }
    if (t.value === "break" || t.value === "continue") {
      p.next(); p.skipNewlines(); return { kind: t.value as "break" };
    }
    if (t.value === "discard") { p.next(); const e = expr(p); p.skipNewlines(); return { kind: "expr", expr: e }; }
    if (t.value === "echo" && p.peek(1).value !== "(") {
      p.next();
      const args = [expr(p)];
      while (p.match(",")) args.push(expr(p));
      p.skipNewlines();
      return { kind: "expr", expr: { kind: "call",
        callee: { kind: "name", name: "print" }, args } };
    }
    if ((t.value === "inc" || t.value === "dec") && p.peek(1).kind === "ident") {
      p.next(); const name = p.ident();
      const by = p.peek().kind === "newline" ? { kind: "int", value: 1 } as Expr : expr(p);
      p.skipNewlines();
      return { kind: "assign", target: { kind: "name", name }, op: t.value === "inc" ? "+=" : "-=", value: by };
    }
    if (t.value === "var" || t.value === "let" || t.value === "const") {
      const mutable = t.value === "var";
      p.next();
      if (p.peek().kind === "newline") { // section: indented decls -> first only per stmt
        p.next(); p.next(); // newline, indent
        const inner = stmt(known);
        // consume rest of section as extra stmts is not possible here;
        // sections with >1 decl: caller loops via _main folding is wrong,
        // so parse all and return a synthetic sequence via expr stmt list
        const all: Stmt[] = inner ? [inner] : [];
        while (p.peek().kind !== "dedent" && !p.eof()) {
          const s = stmt(known); if (s) all.push(s);
        }
        p.next(); // dedent
        for (const s of all) if (s.kind === "let") s.mutable = mutable;
        pending.push(...all.slice(1));
        return all[0] ?? null;
      }
      const name = p.ident();
      const type = p.match(":") ? parseTypeG(p, nimTypeOpts(losses)) : undefined;
      const init = p.match("=") ? expr(p) : undefined;
      p.skipNewlines();
      known.add(name);
      return { kind: "let", name, type, mutable, init };
    }
    const s = exprOrAssign(p, known, expr);
    p.skipNewlines();
    return s;
  }

  // forRange rewrite: forEach over (a ..< b) / (a .. b) / countup(a, b)
  const fixRanges = (ss: Stmt[]): Stmt[] => ss.map((s): Stmt => {
    if (s.kind === "forEach") {
      const it = s.iter;
      if (it.kind === "binary" && (it.op === ".." || it.op === "..<"))
        return { kind: "forRange", name: s.name, from: it.left, to: it.right,
          inclusive: it.op === "..", body: fixRanges(s.body) };
      if (it.kind === "call" && flattenName(it.callee) === "countup" && it.args.length >= 2)
        return { kind: "forRange", name: s.name, from: it.args[0]!, to: it.args[1]!,
          inclusive: true, body: fixRanges(s.body) };
      return { ...s, body: fixRanges(s.body) };
    }
    if (s.kind === "if") return { ...s, then: fixRanges(s.then), else: s.else ? fixRanges(s.else) : undefined };
    if (s.kind === "while") return { ...s, body: fixRanges(s.body) };
    if (s.kind === "try") return { ...s, body: fixRanges(s.body),
      catchBody: s.catchBody ? fixRanges(s.catchBody) : undefined,
      catches: s.catches?.map((c) => ({ ...c, body: fixRanges(c.body) })),
      finallyBody: s.finallyBody ? fixRanges(s.finallyBody) : undefined };
    return s;
  });

  const decls: Decl[] = [];
  while (!p.eof()) {
    p.skipNewlines();
    if (p.eof()) break;
    const t = p.peek();
    if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
    if (p.is("import") || p.is("include")) {
      p.next();
      const names: string[] = [];
      do {
        let mod = p.ident();
        while (p.match("/")) {
          if (p.match("[")) {
            do { names.push(`${mod}/${p.ident()}`); } while (p.match(","));
            p.expect("]"); mod = "";
          } else mod += "/" + p.ident();
        }
        if (mod) names.push(mod);
      } while (p.match(","));
      p.skipNewlines();
      for (const n of names) decls.push({ kind: "import", source: n });
    } else if (p.is("from")) {
      p.next(); let source = p.ident();
      while (p.match("/")) source += "/" + p.ident();
      p.expect("import");
      const names: string[] = [];
      do { names.push(p.ident()); } while (p.match(","));
      p.skipNewlines();
      decls.push({ kind: "import", source, names });
    } else if (p.is("proc") || p.is("func") || p.is("method")) {
      if (p.is("method")) t2(losses, "nim/method", "methods (dynamic dispatch) are native-only");
      p.next();
      const name = p.ident();
      const exported = p.match("*");
      const params = p.is("(") ? parseParamsGrouped(p, nimTypeOpts(losses)) : [];
      let ret: Type | undefined;
      if (p.match(":")) ret = parseTypeG(p, nimTypeOpts(losses));
      // pragmas {.async.} etc
      while (p.is("{")) { t1(losses, "nim/pragma", "proc pragmas dropped"); skipBalanced(p, "{", "}"); if (p.match(".")) { /* {. .} lexed apart */ } }
      const known = new Set(params.map((x) => x.name));
      let body = fixRanges(suite(known, p.is("=") ? "=" : ":"));
      // implicit result
      const usesResult = JSON.stringify(body).includes('"name":"result"');
      const hasReturn = body.some((s) => s.kind === "return");
      if (usesResult && !hasReturn && ret && ret.kind !== "void") {
        t1(losses, "nim/result", "implicit result lowered to explicit return");
        body = [...body, { kind: "return", value: { kind: "name", name: "result" } }];
      }
      decls.push({ kind: "fn", name, params, ret, body, exported });
    } else if (p.is("type")) {
      p.next();
      const parseTypeDecl = () => {
        const name = p.ident();
        const exported = p.match("*");
        p.expect("=");
        if (p.match("object") || p.match("ref") && p.match("object")) {
          const fields: { name: string; type?: Type }[] = [];
          if (p.peek().kind === "newline") {
            p.next();
            if (p.peek().kind === "indent") {
              p.next();
              while (p.peek().kind !== "dedent" && !p.eof()) {
                p.skipNewlines();
                if (p.peek().kind === "dedent") break;
                const fname = p.ident(); p.match("*");
                p.expect(":");
                fields.push({ name: fname, type: parseTypeG(p, nimTypeOpts(losses)) });
                p.skipNewlines();
              }
              p.next();
            }
          }
          decls.push({ kind: "struct", name, fields, exported });
        } else if (p.match("enum")) {
          const variants: string[] = [];
          if (p.peek().kind === "newline") {
            p.next();
            if (p.peek().kind === "indent") {
              p.next();
              while (p.peek().kind !== "dedent" && !p.eof()) {
                p.skipNewlines();
                if (p.peek().kind === "dedent") break;
                variants.push(p.ident());
                if (p.match("=")) expr(p);
                p.skipNewlines();
              }
              p.next();
            }
          } else {
            do { variants.push(p.ident()); if (p.match("=")) expr(p); } while (p.match(","));
            p.skipNewlines();
          }
          decls.push({ kind: "enum", name, variants, exported });
        } else {
          const type = parseTypeG(p, nimTypeOpts(losses));
          p.skipNewlines();
          decls.push({ kind: "alias", name, type });
        }
      };
      if (p.peek().kind === "newline") {
        p.next(); p.next(); // newline indent
        while (p.peek().kind !== "dedent" && !p.eof()) { p.skipNewlines(); if (p.peek().kind !== "dedent") parseTypeDecl(); }
        p.next();
      } else parseTypeDecl();
    } else if (p.is("const") && p.peek(1).kind === "ident" && p.peek(2).value === "=") {
      p.next(); const name = p.ident(); p.match("*"); p.expect("=");
      const value = expr(p); p.skipNewlines();
      decls.push({ kind: "const", name, value, exported: true });
    } else {
      const s = stmt(new Set());
      if (s) for (const x of fixRanges([s])) pushMain(decls, x);
    }
  }
  const module = neutralise({ decls }, { echo: "print", len: "len" });
  return { module, losses };
}

function nimEmit(module: Module) {
  module = prepModule(module);
  const losses = new Losses();
  emitGate(module, "nim", losses, { lambda: true, map: true, struct: true, enum: true, alias: true, try: true, throw: true });
  const sigs = fnSigs(module);
  const needsTables = JSON.stringify(module).includes('"kind":"map"');
  const exprCfg = (env: Env): ExprCfg => ({
    lang: "nim", nullLit: "nil", trueLit: "true", falseLit: "false",
    op: { "//": "div", "%": "mod", "&&": "and", "||": "or", "!": "not ", "**": "^" },
    comment: (t) => `# ${t}`,
    call: stdCalls({
      print: (a, self) => `echo ${a.map(self).join(", ")}`,
      len: (a, self) => `len(${self(a[0]!)})`,
      str: (a, self) => `$(${self(a[0]!)})`,
      int: (a, self) => `int(${self(a[0]!)})`,
      float: (a, self) => `float(${self(a[0]!)})`,
    }),
    binary: (e, self) => {
      const parts = concatParts(e, env, sigs);
      if (parts) return `(${parts.map((x) =>
        isStringy(x, env, sigs) ? self(x) : `$(${self(x)})`).join(" & ")})`;
      return null;
    },
    interp: (parts, self) => `(${parts.map((x) =>
      typeof x === "string" ? JSON.stringify(x) : `$(${self(x)})`).join(" & ")})`,
    arrayLit: (items) => `@[${items.join(", ")}]`,
    mapLit: (entries) => `{${entries.map(([k, v]) => `${k}: ${v}`).join(", ")}}.toTable`,
    lambda: (e, self) => `(proc (${e.params.map((x) =>
      `${x.name}: ${typeStr(x.type, nimTypes, T.int)}`).join(", ")}): ${typeStr(e.ret, nimTypes, T.int)} = ${Array.isArray(e.body) ? "0" : self(e.body)})`,
  });
  const stmtCfg = (env: Env): StmtCfg => {
    const expr = (e: Expr) => emitExpr(e, exprCfg(env));
    return {
      expr, comment: (t) => `# ${t}`,
      letDecl: (s) => `${s.mutable ? "var" : "let"} ${s.name}${s.type ? `: ${typeStr(s.type, nimTypes)}` : ""}${s.init ? ` = ${expr(s.init)}` : ""}`,
      ifStmt: (c, t, e, raw) => {
        // elif chain
        if (e !== undefined && raw.else?.length === 1 && raw.else[0]!.kind === "if") {
          const inner = emitStmt(raw.else[0]!, stmtCfg(env));
          return `if ${c}:\n${indent(t)}\nel${inner}`;
        }
        return `if ${c}:\n${indent(t || "discard")}${e !== undefined ? `\nelse:\n${indent(e || "discard")}` : ""}`;
      },
      whileStmt: (c, b) => `while ${c}:\n${indent(b || "discard")}`,
      forRange: (s, b) => `for ${s.name} in ${expr(s.from)} ${s.inclusive ? ".." : "..<"} ${expr(s.to)}:\n${indent(b || "discard")}`,
      forEach: (s, b) => `for ${s.name} in ${expr(s.iter)}:\n${indent(b || "discard")}`,
      tryStmt: (s, body) => {
        const catches = s.catches?.length ? s.catches
          : s.catchBody ? [{ name: s.catchName, type: s.catchType, body: s.catchBody }] : [];
        return `try:\n${indent(body(s.body) || "discard")}` +
          catches.map((c) => `\nexcept${c.type ? " " + c.type : ""}:\n${indent(body(c.body) || "discard")}`).join("") +
          (s.finallyBody ? `\nfinally:\n${indent(body(s.finallyBody) || "discard")}` : "");
      },
      throwStmt: (s) => `raise${s.value ? " " + expr(s.value) : ""}`,
    };
  };
  const out: string[] = [];
  if (needsTables) { out.push("import std/tables"); t1(losses, "nim/table", "map emitted as Table (std/tables)"); }
  for (const d of module.decls) {
    switch (d.kind) {
      case "import": out.push(`import ${d.source}`); break;
      case "fn": {
        const env = bodyEnv(d.params, d.body, sigs);
        const cfg = stmtCfg(env);
        if (d.name === "_main") { out.push(emitStmts(d.body, cfg)); break; }
        const params = d.params.map((x) =>
          `${x.name}: ${typeStr(x.type, nimTypes, T.int)}${x.default ? ` = ${cfg.expr(x.default)}` : ""}`).join(", ");
        const ret = retType(d, sigs);
        out.push(`proc ${d.name}${d.exported ? "*" : ""}(${params})${ret.kind !== "void" ? `: ${typeStr(ret, nimTypes)}` : ""} =\n${indent(emitStmts(d.body, cfg) || "discard")}`);
        break;
      }
      case "struct":
        out.push(`type ${d.name}${d.exported ? "*" : ""} = object\n${d.fields.map((f) => `  ${f.name}: ${typeStr(f.type, nimTypes, T.int)}`).join("\n") || "  discard"}`);
        break;
      case "enum":
        out.push(`type ${d.name} = enum\n${d.variants.map((v) => `  ${v}`).join("\n")}`);
        break;
      case "const": out.push(`const ${d.name} = ${emitExpr(d.value, exprCfg(new Map()))}`); break;
      case "alias": out.push(`type ${d.name} = ${typeStr(d.type, nimTypes)}`); break;
      case "comment": out.push(`# ${d.text}`); break;
      case "native": out.push(`# slop T2 native ${d.lang}: ${d.source}`); break;
    }
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}

export const nim = definePreset({
  schema: "slop.preset/1", id: "lang/nim", name: "Nim", extensions: ["nim", "nims"],
  // overflow checks on by default (panic); ORC memory = rc
  semantics: { intOverflow: "panic", division: "trunc", truthiness: "strict-bool",
    null: "nil", string: "utf8", async: "future", memory: "rc" },
  lift: nimLift, emit: nimEmit,
});

// ================================================================ Crystal
const crystalTypes: TypeTable = {
  int: "Int32", float: "Float64", bool: "Bool", string: "String",
  void: "Nil", any: "Object",
  arrayOf: (of) => `Array(${of})`,
  mapOf: (k, v) => `Hash(${k}, ${v})`,
  optionOf: (of) => `${of}?`,
  namedArgs: (n, a) => `${n}(${a.join(", ")})`,
};
const crystalTypeOpts = (losses: Losses): TypeParseOpts => ({
  kinds: typeKinds(crystalTypes, { Int64: T.int, Float32: T.float, Char: T.string }),
  lang: "crystal", losses, arrayNames: ["Array"], mapNames: ["Hash"],
});

function crystalLift(source: string) {
  const losses = new Losses();
  scanT2(source, "crystal", losses, [
    [/\bmacro\b/, "macro", "macros are native-only"],
    [/\bspawn\b|\bChannel\b/, "fiber", "spawn/Channel concurrency is native-only in this subset"],
    [/\bpointerof\b|\bPointer\b/, "pointer", "raw pointers are native-only"],
    [/(?<![\w.:\"]):[a-z_]\w*(?![\w])/, "symbol", "symbols are native-only in this subset"],
  ]);
  if (losses.tier === "T2") return { module: { decls: [] }, losses };
  let src = commentsToSlash(source.replace(/^#!.*$/m, ""), ["#"]);
  // "#{x}" interpolation -> backtick template for the shared lexer
  src = mapStrings(src, (content, q) =>
    q === '"' && content.includes("#{")
      ? "`" + content.replace(/#\{/g, "${") + "`" : null);
  const p = makeParser(src, "crystal");
  p.opMap = { "&&": "&&", "||": "||" };
  p.postfixSameLine = true;
  p.primaryHook = (pp) => {
    if (pp.is("(")) { // (a...b) / (a..b) range, else plain paren expr
      const save = pp.pos;
      pp.next();
      try {
        const first = pp.parseExpr();
        if (pp.is("..") || pp.is("...")) {
          const op = pp.next().value;
          const right = pp.parseExpr();
          pp.expect(")");
          return { kind: "binary", op, left: first, right };
        }
      } catch { /* fall through */ }
      pp.pos = save;
      return null;
    }
    if (pp.is("{")) { // hash {"a" => 1} / {a: 1}; block handled by caller
      const save = pp.pos;
      pp.next();
      if (pp.is("}")) { pp.next(); return { kind: "map", entries: [] }; }
      if (pp.peek().kind === "ident" && pp.peek(1).value === ":") {
        const entries: { key: Expr; value: Expr }[] = [];
        do {
          const k = pp.ident(); pp.expect(":");
          entries.push({ key: { kind: "string", value: k }, value: pp.parseExpr() });
        } while (pp.match(","));
        pp.expect("}");
        t1(losses, "crystal/named-tuple", "named tuple / symbol-key hash lowered to string-key map");
        return { kind: "map", entries };
      }
      const first = pp.parseExpr();
      if (pp.is("=") && pp.peek(1).value === ">") {
        pp.next(); pp.next();
        const entries = [{ key: first, value: pp.parseExpr() }];
        while (pp.match(",")) {
          const k = pp.parseExpr();
          pp.expect("="); pp.expect(">");
          entries.push({ key: k, value: pp.parseExpr() });
        }
        pp.expect("}");
        return { kind: "map", entries };
      }
      pp.pos = save;
      return null;
    }
    if (pp.is("-") && pp.peek(1).value === ">") { // ->(x : Int32) { x * 2 }
      pp.next(); pp.next();
      const params = pp.is("(") ? parseParamsG(pp, "name-type", crystalTypeOpts(losses)) : [];
      pp.expect("{");
      const body: Stmt[] = [];
      const known = new Set(params.map((x) => x.name));
      while (!pp.is("}") && !pp.eof()) { const s = stmt(known); if (s) body.push(s); pp.skipSemis(); }
      pp.expect("}");
      return { kind: "lambda", params, body };
    }
    return null;
  };
  const expr = (pp: Parser): Expr => {
    let e = pp.parseExpr();
    if (pp.is("..") || pp.is("...")) {
      const op = pp.next().value;
      e = { kind: "binary", op, left: e, right: pp.parseExpr() };
    }
    return e;
  };
  const ENDS = ["end", "else", "elsif", "when", "rescue", "ensure"];

  function block(known: Set<string>): Stmt[] {
    const body: Stmt[] = [];
    for (;;) {
      p.skipSemis();
      if (p.eof() || ENDS.includes(p.peek().value)) break;
      const s = stmt(known); if (s) body.push(s);
    }
    return body;
  }

  function stmt(known: Set<string>): Stmt | null {
    p.skipSemis();
    const t = p.peek();
    if (t.kind === "comment") { p.next(); return { kind: "comment", text: t.value }; }
    if (t.value === "return") {
      p.next();
      const v = p.peek().span.line === t.span.line && !ENDS.includes(p.peek().value)
        ? expr(p) : undefined;
      return { kind: "return", value: v };
    }
    if (t.value === "if" || t.value === "unless") {
      p.next();
      let cond = expr(p);
      if (t.value === "unless") cond = { kind: "unary", op: "!", expr: cond };
      p.match("then");
      const then = block(new Set(known));
      let els: Stmt[] | undefined;
      if (p.is("elsif")) {
        p.toks[p.pos] = { ...p.peek(), value: "if" };
        els = [stmt(known)!];
        return { kind: "if", cond, then, else: els };
      }
      if (p.match("else")) els = block(new Set(known));
      p.expect("end");
      return { kind: "if", cond, then, else: els };
    }
    if (t.value === "while" || t.value === "until") {
      p.next();
      let cond = expr(p);
      if (t.value === "until") cond = { kind: "unary", op: "!", expr: cond };
      p.match("do");
      const body = block(new Set(known));
      p.expect("end");
      return { kind: "while", cond, body };
    }
    if (t.value === "loop" && p.peek(1).value === "do") {
      p.next(); p.next();
      const body = block(new Set(known));
      p.expect("end");
      return { kind: "while", cond: { kind: "bool", value: true }, body };
    }
    if (t.value === "case") {
      p.next();
      // case scrut / case (bare, when conds are booleans)
      const scrut = p.is("when") ? undefined : expr(p);
      const arms: CaseArm[] = [];
      let typeArm = false;
      for (;;) {
        p.skipSemis();
        if (p.match("when")) {
          const conds: Expr[] = [];
          for (;;) {
            const label = expr(p);
            if (!scrut) conds.push(label);
            else if (label.kind === "binary" && (label.op === ".." || label.op === "..."))
              conds.push(label.op === ".."
                ? rangeCond(scrut, label.left, label.right)
                : { kind: "binary", op: "&&",
                    left: { kind: "binary", op: ">=", left: scrut, right: label.left },
                    right: { kind: "binary", op: "<", left: scrut, right: label.right } });
            else if (label.kind === "name" && /^[A-Z]/.test(label.name)) {
              typeArm = true; conds.push(eqCond(scrut, label));
            } else conds.push(eqCond(scrut, label));
            if (!p.match(",")) break;
          }
          p.match("then");
          arms.push({ cond: orConds(conds), body: block(new Set(known)) });
          continue;
        }
        if (p.match("else")) {
          arms.push({ cond: null, body: block(new Set(known)) });
          continue;
        }
        break;
      }
      p.expect("end");
      if (typeArm) {
        t2(losses, "crystal/case-type",
          "case/when Type (type dispatch) is native-only in this subset");
        return { kind: "native", source: "case/when Type", lang: "crystal" };
      }
      t1(losses, "crystal/case", "case/when lowered to if/else chain");
      const chain = caseChain(arms);
      return chain[0] ?? { kind: "comment", text: "empty case" };
    }
    if (t.value === "begin") {
      p.next();
      const body = block(new Set(known));
      const catches: { name?: string; type?: string; body: Stmt[] }[] = [];
      let finallyBody: Stmt[] | undefined;
      for (;;) {
        p.skipSemis();
        const rescueLine = p.peek().span.line;
        if (p.match("rescue")) {
          // rescue / rescue ex / rescue ex : Type / rescue Type / rescue A | B
          let cname: string | undefined, ctype: string | undefined;
          if (p.peek().kind === "ident" && !ENDS.includes(p.peek().value) &&
              p.peek().span.line === rescueLine) {
            const first = p.ident();
            if (p.match(":")) { cname = first; ctype = p.ident(); }
            else if (/^[A-Z]/.test(first)) ctype = first;
            else cname = first;
          }
          while (p.match("|")) {
            const extra = p.ident();
            ctype = ctype ? `${ctype} | ${extra}` : extra;
          }
          catches.push({ name: cname, type: ctype, body: block(new Set(known)) });
          continue;
        }
        if (p.match("else")) {
          t2(losses, "crystal/begin-else",
            "begin/else (no-exception clause) is native-only in this subset");
          block(new Set(known));
          continue;
        }
        if (p.match("ensure")) { finallyBody = block(new Set(known)); continue; }
        break;
      }
      p.expect("end");
      return { kind: "try", body, catchName: catches[0]?.name,
        catchType: catches[0]?.type, catchBody: catches[0]?.body,
        catches: catches.length > 1 ? catches : undefined, finallyBody };
    }
    if (t.value === "raise") {
      p.next();
      const v = p.peek().span.line === t.span.line && !ENDS.includes(p.peek().value)
        ? expr(p) : undefined;
      return { kind: "throw", value: v };
    }
    if (t.value === "break") { p.next(); return { kind: "break" }; }
    if (t.value === "next") { p.next(); return { kind: "continue" }; }
    if (["puts", "print", "p"].includes(t.value) && p.peek(1).value !== "(" &&
        p.peek(1).span.line === t.span.line && !ENDS.includes(p.peek(1).value)) {
      p.next();
      const args = [expr(p)];
      while (p.match(",")) args.push(expr(p));
      return { kind: "expr", expr: { kind: "call",
        callee: { kind: "name", name: "print" }, args } };
    }
    // (a...b).each do |i| ... end / xs.each do |x| / xs.each { |x| ... }
    const save = p.pos;
    const head = expr(p);
    if (head.kind === "member" && head.name === "each" &&
        (p.is("do") || p.is("{"))) {
      const brace = p.is("{");
      p.next();
      p.expect("|");
      const name = p.ident();
      p.expect("|");
      const body = brace
        ? (() => { const b: Stmt[] = []; const k = new Set([...known, name]);
            while (!p.is("}") && !p.eof()) { const s = stmt(k); if (s) b.push(s); p.skipSemis(); }
            p.expect("}"); return b; })()
        : (() => { const b = block(new Set([...known, name])); p.expect("end"); return b; })();
      const iter = head.object;
      if (iter.kind === "binary" && (iter.op === ".." || iter.op === "..."))
        return { kind: "forRange", name, from: iter.left, to: iter.right,
          inclusive: iter.op === "..", body };
      return { kind: "forEach", name, iter, body };
    }
    p.pos = save;
    // typed local: x : Int32 = v
    if (t.kind === "ident" && p.peek(1).value === ":") {
      const name = p.ident(); p.expect(":");
      const type = parseTypeG(p, crystalTypeOpts(losses));
      const init = p.match("=") ? expr(p) : undefined;
      known.add(name);
      return { kind: "let", name, type, mutable: true, init };
    }
    return exprOrAssign(p, known, expr);
  }
  // range operator: shared parser has no .. / ... precedence; hook via opMap
  // is not enough, so ranges are parsed in primaryHook-free form below.

  const decls: Decl[] = [];
  while (!p.eof()) {
    p.skipSemis();
    if (p.eof()) break;
    const t = p.peek();
    if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
    if (p.is("require")) {
      p.next();
      const s = p.next();
      decls.push({ kind: "import", source: s.value });
    } else if (p.is("def")) {
      p.next();
      if (p.is("self") && p.peek(1).value === ".") {
        t2(losses, "crystal/class-method", "class methods are native-only in this subset");
        p.next(); p.next();
      }
      const name = p.ident();
      const params = p.is("(") ? parseParamsG(p, "name-type", crystalTypeOpts(losses)) : [];
      const ret = p.match(":") ? parseTypeG(p, crystalTypeOpts(losses)) : undefined;
      const known = new Set(params.map((x) => x.name));
      let body = block(known);
      if (p.is("rescue") || p.is("ensure")) {
        // def-level rescue/ensure wraps the whole body (implicit begin)
        const catches: { name?: string; type?: string; body: Stmt[] }[] = [];
        let finallyBody: Stmt[] | undefined;
        for (;;) {
          p.skipSemis();
          if (p.match("rescue")) {
            let cname: string | undefined, ctype: string | undefined;
            if (p.peek().kind === "ident" && !ENDS.includes(p.peek().value)) {
              const first = p.ident();
              if (/^[A-Z]/.test(first)) ctype = first; else cname = first;
            }
            catches.push({ name: cname, type: ctype, body: block(new Set(known)) });
            continue;
          }
          if (p.match("ensure")) { finallyBody = block(new Set(known)); continue; }
          break;
        }
        body = [{ kind: "try", body, catchName: catches[0]?.name,
          catchType: catches[0]?.type, catchBody: catches[0]?.body,
          catches: catches.length > 1 ? catches : undefined, finallyBody }];
      }
      p.expect("end");
      decls.push({ kind: "fn", name, params, ret, body, exported: true });
    } else if (p.is("struct") || p.is("class") || p.is("record")) {
      const kw = p.next().value;
      const name = p.ident();
      if (kw === "record" && p.is("(")) {
        const params = parseParamsG(p, "name-type", crystalTypeOpts(losses));
        decls.push({ kind: "struct", name,
          fields: params.map((x) => ({ name: x.name, type: x.type })), exported: true });
        continue;
      }
      if (p.match("<")) { t1(losses, "crystal/inheritance", "inheritance dropped; fields only"); parseTypeG(p, crystalTypeOpts(losses)); }
      const fields: { name: string; type?: Type }[] = [];
      for (;;) {
        p.skipSemis();
        if (p.eof() || p.is("end")) break;
        if (["property", "getter", "setter"].includes(p.peek().value)) {
          p.next();
          const fname = p.ident();
          const ftype = p.match(":") ? parseTypeG(p, crystalTypeOpts(losses)) : undefined;
          if (p.match("=")) expr(p);
          fields.push({ name: fname, type: ftype });
        } else if (p.is("def")) {
          // initialize / methods: skip body, T1 (fields already captured)
          t1(losses, "crystal/method", `method in ${name} dropped from IR struct`);
          p.next(); p.ident();
          if (p.is("(")) skipBalanced(p, "(", ")");
          if (p.match(":")) parseTypeG(p, crystalTypeOpts(losses));
          block(new Set());
          p.expect("end");
        } else if (p.is("@") ) {
          p.next(); const fname = p.ident();
          const ftype = p.match(":") ? parseTypeG(p, crystalTypeOpts(losses)) : undefined;
          fields.push({ name: fname, type: ftype });
        } else {
          t2(losses, "crystal/class-body", `unsupported ${kw} body construct`);
          p.next();
        }
      }
      p.expect("end");
      decls.push({ kind: "struct", name, fields, exported: true });
    } else if (p.is("enum")) {
      p.next(); const name = p.ident();
      const variants: string[] = [];
      for (;;) {
        p.skipSemis();
        if (p.eof() || p.is("end")) break;
        variants.push(p.ident());
        if (p.match("=")) expr(p);
      }
      p.expect("end");
      decls.push({ kind: "enum", name, variants, exported: true });
    } else if (p.is("alias")) {
      p.next(); const name = p.ident(); p.expect("=");
      decls.push({ kind: "alias", name, type: parseTypeG(p, crystalTypeOpts(losses)) });
    } else if (t.kind === "ident" && /^[A-Z][A-Z0-9_]*$/.test(t.value) && p.peek(1).value === "=") {
      const name = p.ident(); p.expect("=");
      decls.push({ kind: "const", name, value: expr(p), exported: true });
    } else {
      const s = stmt(new Set());
      if (s) pushMain(decls, s);
    }
  }
  const module = neutralise({ decls }, { puts: "print", print: "print", p: "print" });
  // xs.size / xs.length -> len(xs); x.to_s -> str(x) etc.
  const fix = (m: Module): Module => JSON.parse(JSON.stringify(m, (_k, v) => {
    if (v && typeof v === "object" && v.kind === "member" &&
        ["size", "length"].includes(v.name))
      return { kind: "call", callee: { kind: "name", name: "len" }, args: [v.object] };
    if (v && typeof v === "object" && v.kind === "call" &&
        v.callee?.kind === "member" && ["to_s", "to_i", "to_f"].includes(v.callee.name))
      return { kind: "call",
        callee: { kind: "name", name: v.callee.name === "to_s" ? "str" : v.callee.name === "to_i" ? "int" : "float" },
        args: [v.callee.object] };
    return v;
  })) as Module;
  return { module: fix(module), losses };
}

function crystalEmit(module: Module) {
  module = prepModule(module);
  const losses = new Losses();
  emitGate(module, "crystal", losses, { lambda: true, map: true, struct: true, enum: true, alias: true, try: true, throw: true });
  const sigs = fnSigs(module);
  let immutableNoted = false;
  const exprCfg = (env: Env): ExprCfg => ({
    lang: "crystal", nullLit: "nil", trueLit: "true", falseLit: "false",
    op: { "//": "//", "**": "**" },
    comment: (t) => `# ${t}`,
    call: stdCalls({
      print: (a, self) => `puts ${a.map(self).join(", ")}`,
      len: (a, self) => `${self(a[0]!)}.size`,
      str: (a, self) => `${self(a[0]!)}.to_s`,
      int: (a, self) => `${self(a[0]!)}.to_i`,
      float: (a, self) => `${self(a[0]!)}.to_f`,
    }),
    binary: (e, self) => {
      const parts = concatParts(e, env, sigs);
      if (parts) return `(${parts.map((x) =>
        isStringy(x, env, sigs) ? self(x) : `${self(x)}.to_s`).join(" + ")})`;
      return null;
    },
    interp: (parts, self) => '"' + parts.map((x) =>
      typeof x === "string" ? x.replace(/"/g, '\\"') : `#{${self(x)}}`).join("") + '"',
    mapLit: (entries) => entries.length
      ? `{${entries.map(([k, v]) => `${k} => ${v}`).join(", ")}}` : "{} of String => Int32",
    lambda: (e, self) => `->(${e.params.map((x) =>
      `${x.name} : ${typeStr(x.type, crystalTypes, T.int)}`).join(", ")}) { ${Array.isArray(e.body) ? "nil" : self(e.body)} }`,
  });
  const stmtCfg = (env: Env): StmtCfg => {
    const expr = (e: Expr) => emitExpr(e, exprCfg(env));
    return {
      expr, comment: (t) => `# ${t}`,
      letDecl: (s) => {
        if (!s.mutable && !immutableNoted) {
          immutableNoted = true;
          t1(losses, "crystal/immutable-local", "Crystal locals are mutable; const-ness dropped");
        }
        return `${s.name}${s.type ? ` : ${typeStr(s.type, crystalTypes)}` : ""}${s.init ? ` = ${expr(s.init)}` : ""}`;
      },
      ifStmt: (c, t, e, raw) => {
        if (e !== undefined && raw.else?.length === 1 && raw.else[0]!.kind === "if") {
          const inner = emitStmt(raw.else[0]!, stmtCfg(env));
          return `if ${c}\n${indent(t)}\nels${inner}`;
        }
        return `if ${c}\n${indent(t)}${e !== undefined ? `\nelse\n${indent(e)}` : ""}\nend`;
      },
      whileStmt: (c, b) => `while ${c}\n${indent(b)}\nend`,
      forRange: (s, b) => `(${expr(s.from)}${s.inclusive ? ".." : "..."}${expr(s.to)}).each do |${s.name}|\n${indent(b)}\nend`,
      forEach: (s, b) => `${expr(s.iter)}.each do |${s.name}|\n${indent(b)}\nend`,
      continueKw: "next",
      tryStmt: (s, body) => {
        const catches = s.catches?.length ? s.catches
          : s.catchBody ? [{ name: s.catchName, type: s.catchType, body: s.catchBody }] : [];
        return `begin\n${indent(body(s.body))}` +
          catches.map((c) => `\nrescue${c.name ? " " + c.name : ""}${c.type ? " : " + c.type : ""}\n${indent(body(c.body))}`).join("") +
          (s.finallyBody ? `\nensure\n${indent(body(s.finallyBody))}` : "") + `\nend`;
      },
      throwStmt: (s) => `raise${s.value ? " " + expr(s.value) : ""}`,
    };
  };
  const out: string[] = [];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import": out.push(`require ${JSON.stringify(d.source)}`); break;
      case "fn": {
        const env = bodyEnv(d.params, d.body, sigs);
        const cfg = stmtCfg(env);
        if (d.name === "_main") { out.push(emitStmts(d.body, cfg)); break; }
        const params = d.params.map((x) =>
          `${x.name}${x.type ? ` : ${typeStr(x.type, crystalTypes)}` : ""}${x.default ? ` = ${cfg.expr(x.default)}` : ""}`).join(", ");
        const ret = d.ret ?? retType(d, sigs);
        out.push(`def ${d.name}(${params})${ret.kind !== "void" ? ` : ${typeStr(ret, crystalTypes)}` : ""}\n${indent(emitStmts(d.body, cfg))}\nend`);
        break;
      }
      case "struct": {
        const props = d.fields.map((f) => `  property ${f.name} : ${typeStr(f.type, crystalTypes, T.int)}`).join("\n");
        const initParams = d.fields.map((f) => `@${f.name} : ${typeStr(f.type, crystalTypes, T.int)}`).join(", ");
        out.push(`struct ${d.name}\n${props}\n\n  def initialize(${initParams})\n  end\nend`);
        break;
      }
      case "enum":
        out.push(`enum ${d.name}\n${d.variants.map((v) => `  ${v}`).join("\n")}\nend`);
        break;
      case "const": out.push(`${d.name} = ${emitExpr(d.value, exprCfg(new Map()))}`); break;
      case "alias": out.push(`alias ${d.name} = ${typeStr(d.type, crystalTypes)}`); break;
      case "comment": out.push(`# ${d.text}`); break;
      case "native": out.push(`# slop T2 native ${d.lang}: ${d.source}`); break;
    }
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}

export const crystal = definePreset({
  schema: "slop.preset/1", id: "lang/crystal", name: "Crystal", extensions: ["cr"],
  // overflow raises; / is float division; only nil/false falsy (python-like)
  semantics: { intOverflow: "panic", division: "float", truthiness: "python",
    null: "nil", string: "utf8", async: "coroutine", memory: "gc" },
  lift: crystalLift, emit: crystalEmit,
});

// ====================================================== brace-family core
// D, V, Groovy (and PowerShell/Objective-C variants below) share: brace
// blocks, if/else, while, C-for, return/break/continue, ;-terminated stmts.
type BraceCfg = {
  lang: string;
  losses: Losses;
  typeOpts: TypeParseOpts;
  /** declaration keywords that start a let: auto/immutable/def/final/var... */
  letKws: Record<string, boolean>; // kw -> mutable
  paramStyle: "type-name" | "name-type-space" | "name-type" | "bare";
  /** try parse a for-header after `for`; null = not mine */
  parseFor?: (p: Parser, known: Set<string>, stmt: StmtFn) => Stmt | null;
  /** extra statement forms; return undefined = not mine */
  extraStmt?: (p: Parser, known: Set<string>, stmt: StmtFn) => Stmt | null | undefined;
  expr: (p: Parser) => Expr;
  /** typed local `int x = 1;` detection */
  typedLet?: boolean;
  /** if (cond) vs if cond (V) */
  ifParens?: boolean;
};
type StmtFn = (p: Parser, known: Set<string>) => Stmt | null;

function braceBlock(p: Parser, cfg: BraceCfg, known: Set<string>): Stmt[] {
  if (!p.match("{")) {
    const s = braceStmt(p, cfg, known);
    return s ? [s] : [];
  }
  const body: Stmt[] = [];
  while (!p.is("}") && !p.eof()) {
    const s = braceStmt(p, cfg, known);
    if (s) body.push(s);
  }
  p.expect("}");
  return body;
}

function braceStmt(p: Parser, cfg: BraceCfg, known: Set<string>): Stmt | null {
  p.skipSemis();
  const t = p.peek();
  if (t.kind === "comment") { p.next(); return { kind: "comment", text: t.value }; }
  if (p.eof() || p.is("}")) return null;
  const stmt: StmtFn = (pp, k) => braceStmt(pp, cfg, k);
  if (cfg.extraStmt) {
    const r = cfg.extraStmt(p, known, stmt);
    if (r !== undefined) return r;
  }
  if (t.value === "if") {
    p.next();
    let cond: Expr;
    if (cfg.ifParens === false) cond = cfg.expr(p);
    else { p.expect("("); cond = cfg.expr(p); p.expect(")"); }
    const then = braceBlock(p, cfg, new Set(known));
    let els: Stmt[] | undefined;
    p.skipSemis();
    if (p.match("else")) els = braceBlock(p, cfg, new Set(known));
    return { kind: "if", cond, then, else: els };
  }
  if (t.value === "while") {
    p.next(); p.expect("(");
    const cond = cfg.expr(p); p.expect(")");
    return { kind: "while", cond, body: braceBlock(p, cfg, new Set(known)) };
  }
  if (t.value === "for" || t.value === "foreach") {
    if (cfg.parseFor) {
      const r = cfg.parseFor(p, known, stmt);
      if (r) return r;
    }
    // C-style for (init; cond; step)
    p.next(); p.expect("(");
    let init: Stmt | undefined;
    if (!p.is(";")) init = braceStmt(p, cfg, known) ?? undefined;
    p.skipSemis();
    const cond = p.is(";") ? undefined : cfg.expr(p);
    p.expect(";");
    let step: Stmt | undefined;
    if (!p.is(")")) step = braceStmt(p, cfg, known) ?? undefined;
    p.expect(")");
    const body = braceBlock(p, cfg, new Set(known));
    // normalise counted loop to forRange when shape matches
    if (init?.kind === "let" && init.init && cond?.kind === "binary" &&
        cond.left.kind === "name" && cond.left.name === init.name &&
        (cond.op === "<" || cond.op === "<="))
      return { kind: "forRange", name: init.name, from: init.init, to: cond.right,
        inclusive: cond.op === "<=", body };
    return { kind: "forC", init, cond, step, body };
  }
  if (t.value === "switch") {
    // switch (scrut) { case a: case b: stmts; break; default: stmts }
    // D also: case a: .. case b: (range). Fallthrough duplicated exactly.
    p.next(); p.expect("(");
    const scrut = cfg.expr(p); p.expect(")");
    p.expect("{");
    const arms: CaseArm[] = [];
    let pendingConds: Expr[] = [];
    let pendingDefault = false;
    const flushEmpty = () => {
      if (pendingConds.length || pendingDefault) {
        arms.push({ cond: pendingDefault ? null : orConds(pendingConds), body: [] });
        pendingConds = []; pendingDefault = false;
      }
    };
    while (!p.is("}") && !p.eof()) {
      p.skipSemis();
      if (p.is("}")) break;
      if (p.is("case") || p.is("default")) {
        const isDef = p.is("default");
        p.next();
        if (isDef) { p.expect(":"); pendingDefault = true; }
        else {
          const lo = cfg.expr(p);
          if (p.is("..")) { // D range case: case 1: .. case 3:
            p.next(); p.expect("case");
            const hi = cfg.expr(p); p.expect(":");
            pendingConds.push(rangeCond(scrut, lo, hi));
          } else {
            p.expect(":");
            pendingConds.push(eqCond(scrut, lo));
          }
        }
        // another label immediately? empty arm shares next body via
        // fallthrough duplication; keep collecting labels into one arm
        p.skipSemis();
        if (p.is("case") || p.is("default") || p.is("}")) continue;
        const body: Stmt[] = [];
        while (!p.is("case") && !p.is("default") && !p.is("}") && !p.eof()) {
          const st = braceStmt(p, cfg, new Set(known));
          if (st) body.push(st);
          p.skipSemis();
        }
        arms.push({ cond: pendingDefault ? null : orConds(pendingConds), body });
        pendingConds = []; pendingDefault = false;
        continue;
      }
      // statement before first label: dead in C-family; keep, named T1
      t1(cfg.losses, `${cfg.lang}/switch-prelude`,
        "statements before first case label kept before the chain");
      const st = braceStmt(p, cfg, new Set(known));
      if (st) arms.unshift({ cond: { kind: "bool", value: true }, body: [st] });
    }
    flushEmpty();
    p.expect("}");
    t1(cfg.losses, `${cfg.lang}/switch`,
      "switch lowered to if/else chain; fallthrough duplicated");
    const chain = caseChain(fallthroughArms(arms));
    return chain[0] ?? { kind: "comment", text: "empty switch" };
  }
  if (t.value === "try") {
    p.next();
    const body = braceBlock(p, cfg, new Set(known));
    const catches: { name?: string; type?: string; body: Stmt[] }[] = [];
    let finallyBody: Stmt[] | undefined;
    for (;;) {
      p.skipSemis();
      if (p.match("catch")) {
        let cname: string | undefined, ctype: string | undefined;
        if (p.match("(")) {
          // (Type name) / (name) / (Type) — last ident is the name when 2+
          const words: string[] = [];
          while (!p.is(")") && !p.eof()) {
            if (p.peek().kind === "ident") words.push(p.next().value);
            else p.next();
          }
          p.expect(")");
          if (words.length >= 2) { ctype = words.slice(0, -1).join(" "); cname = words[words.length - 1]; }
          else if (words.length === 1) ctype = words[0];
        }
        catches.push({ name: cname, type: ctype, body: braceBlock(p, cfg, new Set(known)) });
        continue;
      }
      if (p.match("finally")) { finallyBody = braceBlock(p, cfg, new Set(known)); continue; }
      break;
    }
    return { kind: "try", body,
      catchName: catches[0]?.name, catchType: catches[0]?.type,
      catchBody: catches[0]?.body,
      catches: catches.length > 1 ? catches : undefined, finallyBody };
  }
  if (t.value === "throw") {
    p.next();
    const v = p.is(";") || p.is("}") ? undefined : cfg.expr(p);
    p.skipSemis();
    return { kind: "throw", value: v };
  }
  if (t.value === "return") {
    p.next();
    const v = p.is(";") || p.is("}") ? undefined : cfg.expr(p);
    p.skipSemis();
    return { kind: "return", value: v };
  }
  if (t.value === "break" || t.value === "continue") {
    p.next(); p.skipSemis();
    return { kind: t.value as "break" };
  }
  if (t.value in cfg.letKws) {
    const mutable = cfg.letKws[t.value]!;
    p.next();
    // `auto x = 1` / `def x = 1` / `immutable x = 1` / `final int x = 1`
    let type: Type | undefined;
    if (p.peek().kind === "ident" && p.peek(1).kind === "ident") {
      type = parseTypeG(p, cfg.typeOpts);
    }
    const name = p.ident();
    if (p.is("[") && p.peek(1).value === "]") { p.next(); p.next(); if (type) type = T.array(type); }
    const init = p.match("=") ? cfg.expr(p) : undefined;
    p.skipSemis();
    known.add(name);
    return { kind: "let", name, type, mutable, init };
  }
  if (cfg.typedLet && t.kind === "ident" &&
      (p.peek(1).kind === "ident" || ["[", "*", "<"].includes(p.peek(1).value)) &&
      (t.value in cfg.typeOpts.kinds || /^[A-Z]/.test(t.value) || p.peek(1).value === "[") &&
      !(p.peek(1).value in cfg.letKws)) {
    // int x = 1;  /  string s;  /  int[] xs = [...]
    const save = p.pos;
    try {
      const type = parseTypeG(p, cfg.typeOpts);
      if (p.peek().kind === "ident" &&
          ["=", ";", ",", "["].includes(p.peek(1).value)) {
        const name = p.ident();
        let tt = type;
        if (p.is("[") && p.peek(1).value === "]") { p.next(); p.next(); tt = T.array(tt); }
        const init = p.match("=") ? cfg.expr(p) : undefined;
        // extra declarators int a = 1, b = 2; -> T1, keep first, skip rest
        while (p.match(",")) {
          t1(cfg.losses, `${cfg.lang}/multi-decl`, "extra declarators in one declaration dropped");
          p.ident();
          if (p.match("=")) cfg.expr(p);
        }
        p.skipSemis();
        known.add(name);
        return { kind: "let", name, type: tt, mutable: true, init };
      }
      p.pos = save;
    } catch { p.pos = save; }
  }
  const s = exprOrAssign(p, known, cfg.expr);
  p.skipSemis();
  return s;
}

/** D/V/Groovy top level: fns, struct/class, enum, const, import, _main. */
type BraceTopCfg = BraceCfg & {
  fnKw?: string;             // "fn" (V); undefined = type-first (D/Groovy)
  retAfterParams?: boolean;  // V: fn add(a int) int
  structKws: string[];
  importKw: string;
  constKw?: string;
  mainName?: string;         // void main() -> _main
  extraTop?: (p: Parser, decls: Decl[]) => boolean;
};

function braceTop(p: Parser, cfg: BraceTopCfg): Decl[] {
  const decls: Decl[] = [];
  const known = new Set<string>();
  while (!p.eof()) {
    p.skipSemis();
    if (p.eof()) break;
    const t = p.peek();
    if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
    if (cfg.extraTop?.(p, decls)) continue;
    if (p.is(cfg.importKw)) {
      p.next();
      let source = p.next().value;
      while (p.match(".") || p.match("/")) source += "." + p.ident();
      if (p.is(":")) { // D selective import std.stdio : writeln
        p.next();
        const names: string[] = [];
        do { names.push(p.ident()); } while (p.match(","));
        decls.push({ kind: "import", source, names });
      } else decls.push({ kind: "import", source });
      p.skipSemis();
      continue;
    }
    if (cfg.structKws.includes(t.value) && p.peek(1).kind === "ident") {
      const kw = p.next().value;
      const name = p.ident();
      if (p.is("(")) skipBalanced(p, "(", ")"); // generics/params
      if (p.match("extends") || p.match("implements") || p.match(":")) {
        t1(cfg.losses, `${cfg.lang}/inheritance`, "inheritance dropped; fields only");
        while (!p.is("{") && !p.eof()) p.next();
      }
      p.expect("{");
      const fields: { name: string; type?: Type }[] = [];
      while (!p.is("}") && !p.eof()) {
        p.skipSemis();
        if (p.is("}")) break;
        while (["public", "private", "protected", "static", "final", "pub", "mut"].includes(p.peek().value)) {
          if (p.peek().value === "pub" && p.peek(1).value === "mut") { p.next(); p.next(); break; }
          p.next();
        }
        if (p.is("}")) break;
        // method inside class/struct?
        const save = p.pos;
        let isMethod = false;
        try {
          if (cfg.fnKw && p.is(cfg.fnKw)) isMethod = true;
          else {
            parseTypeG(p, cfg.typeOpts);
            if (p.peek().kind === "ident" && p.peek(1).value === "(") isMethod = true;
            else if (cfg.paramStyle === "name-type-space") { /* V field: name type */ }
            p.pos = save;
          }
        } catch { p.pos = save; }
        if (isMethod) {
          t1(cfg.losses, `${cfg.lang}/method`, `method in ${name} dropped from IR struct`);
          // skip to body and over it
          while (!p.is("{") && !p.is(";") && !p.eof()) p.next();
          if (p.is("{")) skipBalanced(p, "{", "}");
          else p.skipSemis();
          continue;
        }
        if (cfg.paramStyle === "name-type-space") {
          const fname = p.ident();
          const ftype = p.peek().kind === "ident" || p.is("[")
            ? parseTypeG(p, cfg.typeOpts) : undefined;
          if (p.match("=")) cfg.expr(p);
          fields.push({ name: fname, type: ftype });
        } else {
          const ftype = parseTypeG(p, cfg.typeOpts);
          const fname = p.ident();
          if (p.match("=")) cfg.expr(p);
          fields.push({ name: fname, type: ftype });
        }
        p.skipSemis();
      }
      p.expect("}");
      p.skipSemis();
      void kw;
      decls.push({ kind: "struct", name, fields, exported: true });
      continue;
    }
    if (p.is("enum") && p.peek(1).kind === "ident") {
      p.next(); const name = p.ident();
      if (p.match(":")) parseTypeG(p, cfg.typeOpts);
      p.expect("{");
      const variants: string[] = [];
      while (!p.is("}") && !p.eof()) {
        p.skipSemis();
        if (p.is("}")) break;
        variants.push(p.ident());
        if (p.match("=")) cfg.expr(p);
        p.match(",");
      }
      p.expect("}");
      p.skipSemis();
      decls.push({ kind: "enum", name, variants, exported: true });
      continue;
    }
    // function forms
    const saveFn = p.pos;
    let fnName: string | undefined;
    let ret: Type | undefined;
    let params: Param[] | undefined;
    let isAsync = false;
    try {
      while (["public", "private", "protected", "static", "pub", "override",
        "final", "synchronized"].includes(p.peek().value)) p.next();
      if (p.match("async")) isAsync = true;
      if (cfg.fnKw) {
        if (!p.is(cfg.fnKw)) throw new Error("not fn");
        p.next();
        fnName = p.ident();
        params = parseParamsG(p, cfg.paramStyle, cfg.typeOpts);
        if (cfg.retAfterParams && (p.peek().kind === "ident" || p.is("[") || p.is("?")))
          ret = parseTypeG(p, cfg.typeOpts);
      } else if (p.peek().kind === "ident" && p.peek(1).value === "(" &&
          !(t.value in cfg.letKws) && !["if", "while", "for"].includes(t.value)) {
        // Groovy: def add(a, b) handled via letKws? no: bare name(params) {
        // only a fn if a brace body follows the params
        const name = p.ident();
        const ps = parseParamsG(p, cfg.paramStyle, cfg.typeOpts);
        if (!p.is("{")) throw new Error("not fn");
        fnName = name; params = ps;
      } else {
        ret = parseTypeG(p, cfg.typeOpts);
        if (p.peek().kind !== "ident") throw new Error("not fn");
        fnName = p.ident();
        if (!p.is("(")) throw new Error("not fn");
        params = parseParamsG(p, cfg.paramStyle, cfg.typeOpts);
      }
      if (p.match("throws") || p.match("nothrow")) {
        while (!p.is("{") && !p.eof()) p.next();
      }
      if (!p.is("{")) throw new Error("not fn");
    } catch {
      p.pos = saveFn;
      fnName = undefined;
    }
    if (fnName !== undefined && params) {
      const knownFn = new Set(params.map((x) => x.name));
      const body = braceBlock(p, cfg, knownFn);
      if (cfg.mainName && fnName === cfg.mainName)
        decls.push({ kind: "fn", name: "_main", params: [], body });
      else
        decls.push({ kind: "fn", name: fnName, params, ret, body, async: isAsync, exported: true });
      continue;
    }
    if (cfg.constKw && p.is(cfg.constKw)) {
      p.next();
      let type: Type | undefined;
      if (p.peek().kind === "ident" && p.peek(1).kind === "ident")
        type = parseTypeG(p, cfg.typeOpts);
      const name = p.ident();
      p.expect("=");
      const value = cfg.expr(p);
      p.skipSemis();
      decls.push({ kind: "const", name, type, value, exported: true });
      continue;
    }
    const s = braceStmt(p, cfg, known);
    if (s) pushMain(decls, s);
  }
  return decls;
}

// ====================================================================== D
const dTypes: TypeTable = {
  int: "int", float: "double", bool: "bool", string: "string",
  void: "void", any: "auto",
  arrayOf: (of) => `${of}[]`,
  mapOf: (k, v) => `${v}[${k}]`,
  optionOf: (of) => `${of}*`,
  namedArgs: (n, a) => `${n}!(${a.join(", ")})`,
};
const dTypeOpts = (losses: Losses): TypeParseOpts => ({
  kinds: typeKinds(dTypes, { long: T.int, float: T.float, real: T.float, char: T.string, size_t: T.int }),
  lang: "d", losses, suffixArray: true, pointerOption: true,
});

function dLift(source: string) {
  const losses = new Losses();
  scanT2(source, "d", losses, [
    [/\bmixin\b/, "mixin", "mixins are native-only"],
    [/\btemplate\s+\w+/, "template", "templates are native-only in this subset"],
    [/\basm\s*\{/, "asm", "inline asm is native-only"],
    [/\bversion\s*\(/, "version", "version blocks are native-only"],
    [/\bdelegate\b|\bfunction\s*\(/, "delegate", "delegates are native-only in this subset"],
  ]);
  if (losses.tier === "T2") return { module: { decls: [] }, losses };
  const src = source.replace(/^\s*module\s+[\w.]+;/m, (m) => {
    t1(losses, "d/module", "module declaration dropped");
    return m.replace(/[^\n]/g, " ");
  });
  const p = makeParser(src, "d");
  p.primaryHook = (pp) => {
    if (pp.is("[") && pp.peek(1).value === "]") return null;
    return null;
  };
  const expr = (pp: Parser): Expr => {
    let e = pp.parseExpr();
    // a ~ b concat (lexed as ~ unary on right operand path) handled by opMap? no:
    return e;
  };
  const cfg: BraceTopCfg = {
    lang: "d", losses, typeOpts: dTypeOpts(losses),
    letKws: { auto: true, immutable: false, const: false },
    paramStyle: "type-name", structKws: ["struct", "class", "interface"],
    importKw: "import", constKw: "enum", mainName: "main", typedLet: true, expr,
    parseFor: (pp, known) => {
      // foreach (x; xs) / foreach (i, x; xs)
      if (pp.is("foreach")) {
        pp.next(); pp.expect("(");
        while (["ref", "const"].includes(pp.peek().value)) pp.next();
        let name = pp.ident();
        if (pp.match(",")) {
          t2(losses, "d/foreach-index", "foreach with index is native-only in this subset");
          name = pp.ident();
        }
        pp.expect(";");
        const iter = expr(pp);
        pp.expect(")");
        const body = braceBlock(pp, cfg, new Set([...known, name]));
        return { kind: "forEach", name, iter, body };
      }
      return null;
    },
    extraStmt: () => undefined,
  };
  // ~ concat: rewrite token ~ between operands to + (T1 once)
  let concatNoted = false;
  for (let i = 1; i < p.toks.length - 1; i++) {
    const t = p.toks[i]!;
    if (t.value === "~" && ["ident", "num", "str"].includes(p.toks[i - 1]!.kind) ||
        t.value === "~" && [")", "]"].includes(p.toks[i - 1]!.value)) {
      if (!concatNoted) { concatNoted = true; t1(losses, "d/concat", "~ concat lowered to +"); }
      t.value = "+";
    }
  }
  const decls = braceTop(p, cfg);
  const module = neutralise({ decls }, { writeln: "print", write: "print" });
  return { module: fixMemberCalls(module, {
    length: "len", to: null,
  }, losses, "d"), losses };
}

/** xs.length -> len(xs); x.to!string -> str(x) style member-call fixes. */
function fixMemberCalls(m: Module, _map: Record<string, string | null>,
  _losses: Losses, _lang: string): Module {
  return JSON.parse(JSON.stringify(m, (_k, v) => {
    if (v && typeof v === "object" && v.kind === "member" && v.name === "length")
      return { kind: "call", callee: { kind: "name", name: "len" }, args: [v.object] };
    return v;
  })) as Module;
}

function dEmit(module: Module) {
  module = prepModule(module);
  const losses = new Losses();
  emitGate(module, "d", losses, { lambda: true, map: true, struct: true, enum: true, alias: true, try: true, throw: true });
  const sigs = fnSigs(module);
  const { main, userMain } = splitModule(module);
  const exprCfg = (env: Env): ExprCfg => ({
    lang: "d", nullLit: "null", trueLit: "true", falseLit: "false",
    op: { "//": "/", "**": "^^" },
    comment: (t) => `// ${t}`,
    call: stdCalls({
      print: (a, self) => `writeln(${a.map(self).join(", ")})`,
      len: (a, self) => `${self(a[0]!)}.length`,
      str: (a, self) => `to!string(${self(a[0]!)})`,
      int: (a, self) => `to!int(${self(a[0]!)})`,
      float: (a, self) => `to!double(${self(a[0]!)})`,
    }),
    binary: (e, self) => {
      const parts = concatParts(e, env, sigs);
      if (parts) return `(${parts.map((x) =>
        isStringy(x, env, sigs) ? self(x) : `to!string(${self(x)})`).join(" ~ ")})`;
      return null;
    },
    interp: (parts, self) => `(${parts.map((x) =>
      typeof x === "string" ? JSON.stringify(x) : `to!string(${self(x)})`).join(" ~ ")})`,
    mapLit: (entries) => `[${entries.map(([k, v]) => `${k}: ${v}`).join(", ")}]`,
    lambda: (e, self) => `(${e.params.map((x) => x.name).join(", ")}) => ${Array.isArray(e.body) ? "null" : self(e.body)}`,
  });
  const stmtCfg = (env: Env): StmtCfg => {
    const expr = (e: Expr) => emitExpr(e, exprCfg(env));
    return braceStmts({
      expr, comment: (t) => `// ${t}`,
      letDecl: (s) => {
        const ty = s.type ?? (s.init ? infer(s.init, env, sigs) : T.int);
        return `${s.mutable ? "" : "immutable "}${typeStr(ty, dTypes)} ${s.name}${s.init ? ` = ${expr(s.init)}` : ""};`;
      },
      forEach: (s, b) => `foreach (${s.name}; ${expr(s.iter)}) {\n${indent(b)}\n}`,
    });
  };
  const out: string[] = ["import std.stdio;", "import std.conv;"];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import":
        if (!["std.stdio", "std.conv"].includes(d.source)) out.push(`import ${d.source};`);
        break;
      case "fn": {
        if (d.name === "_main") break;
        const env = bodyEnv(d.params, d.body, sigs);
        const cfg = stmtCfg(env);
        const params = d.params.map((x) =>
          `${typeStr(x.type, dTypes, T.int)} ${x.name}`).join(", ");
        const ret = d.name === "main" ? T.void : retType(d, sigs);
        const body = d.name === "main" && main.length
          ? [...main, ...d.body] : d.body;
        out.push(`${typeStr(ret, dTypes)} ${d.name}(${params}) {\n${indent(emitStmts(body, cfg))}\n}`);
        break;
      }
      case "struct":
        out.push(`struct ${d.name} {\n${d.fields.map((f) => `  ${typeStr(f.type, dTypes, T.int)} ${f.name};`).join("\n")}\n}`);
        break;
      case "enum":
        out.push(`enum ${d.name} { ${d.variants.join(", ")} }`);
        break;
      case "const":
        out.push(`immutable ${typeStr(d.type ?? infer(d.value, new Map(), sigs), dTypes)} ${d.name} = ${emitExpr(d.value, exprCfg(new Map()))};`);
        break;
      case "alias": out.push(`alias ${d.name} = ${typeStr(d.type, dTypes)};`); break;
      case "comment": out.push(`// ${d.text}`); break;
      case "native": out.push(`// slop T2 native ${d.lang}: ${d.source}`); break;
    }
  }
  if (main.length && !userMain) {
    const env = bodyEnv([], main, sigs);
    out.push(`void main() {\n${indent(emitStmts(main, stmtCfg(env)))}\n}`);
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}

export const d = definePreset({
  schema: "slop.preset/1", id: "lang/d", name: "D", extensions: ["d"],
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "null", string: "utf8", async: "coroutine", memory: "gc" },
  lift: dLift, emit: dEmit,
});

// ====================================================================== V
const vTypes: TypeTable = {
  int: "int", float: "f64", bool: "bool", string: "string",
  void: "void", any: "int",
  arrayOf: (of) => `[]${of}`,
  mapOf: (k, v) => `map[${k}]${v}`,
  optionOf: (of) => `?${of}`,
  namedArgs: (n, a) => `${n}[${a.join(", ")}]`,
};
const vTypeOpts = (losses: Losses): TypeParseOpts => ({
  kinds: typeKinds(vTypes, { f32: T.float, i64: T.int, u8: T.int, rune: T.string }),
  lang: "v", losses, prefixArray: true,
});

function vLift(source: string) {
  const losses = new Losses();
  scanT2(source, "v", losses, [
    [/\bunsafe\s*\{/, "unsafe", "unsafe blocks are native-only"],
    [/\$if\b|\$for\b|\$env\b/, "comptime", "compile-time $ constructs are native-only"],
    [/\bgo\s+\w+\s*\(/, "spawn", "go routines are native-only in this subset"],
    [/\bchan\b/, "chan", "channels are native-only in this subset"],
  ]);
  if (losses.tier === "T2") return { module: { decls: [] }, losses };
  let src = source.replace(/^\s*module\s+\w+\s*$/m, (m) => {
    t1(losses, "v/module", "module declaration dropped");
    return m.replace(/[^\n]/g, " ");
  });
  // 'hi ${x}' / 'hi $x' interpolation -> backtick template; plain 'str' -> "str"
  src = mapStrings(src, (content, q) => {
    if (q !== "'") return null;
    if (content.includes("$")) {
      const tpl = content
        .replace(/\$\{([^}]*)\}/g, "${$1}")
        .replace(/\$([A-Za-z_]\w*(?:\.\w+)*)/g, "${$1}");
      return "`" + tpl + "`";
    }
    return JSON.stringify(content.replace(/\\'/g, "'"));
  });
  const p = makeParser(src, "v");
  p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    none: { kind: "null" } };
  const expr = (pp: Parser) => pp.parseExpr();
  const cfg: BraceTopCfg = {
    lang: "v", losses, typeOpts: vTypeOpts(losses),
    letKws: {}, paramStyle: "name-type-space", structKws: ["struct", "interface"],
    importKw: "import", fnKw: "fn", retAfterParams: true, mainName: "main", ifParens: false,
    typedLet: false, expr,
    extraStmt: (pp, known) => {
      // x := v (declare) / mut x := v ; for cond { } ; for i in a..b { }
      if (pp.is("mut") && pp.peek(1).kind === "ident" && pp.peek(2).value === ":=") {
        pp.next();
        const name = pp.ident(); pp.expect(":=");
        const init = expr(pp); pp.skipSemis();
        known.add(name);
        return { kind: "let", name, mutable: true, init };
      }
      if (pp.peek().kind === "ident" && pp.peek(1).value === ":=") {
        const name = pp.ident(); pp.expect(":=");
        const init = expr(pp); pp.skipSemis();
        known.add(name);
        return { kind: "let", name, mutable: false, init };
      }
      if (pp.is("for")) {
        const save = pp.pos;
        pp.next();
        if (pp.peek().kind === "ident" && pp.peek(1).value === "in") {
          const name = pp.ident(); pp.expect("in");
          const from = expr(pp);
          if (pp.is("..")) {
            pp.next();
            const to = expr(pp);
            const body = braceBlock(pp, cfg, new Set([...known, name]));
            return { kind: "forRange", name, from, to, inclusive: false, body };
          }
          const body = braceBlock(pp, cfg, new Set([...known, name]));
          return { kind: "forEach", name, iter: from, body };
        }
        if (pp.is("{")) {
          const body = braceBlock(pp, cfg, new Set(known));
          return { kind: "while", cond: { kind: "bool", value: true }, body };
        }
        // for cond { }  (while form): cond then brace
        const condSave = pp.pos;
        try {
          const cond = expr(pp);
          if (pp.is("{")) {
            const body = braceBlock(pp, cfg, new Set(known));
            return { kind: "while", cond, body };
          }
        } catch { /* fall through */ }
        pp.pos = save;
        void condSave;
        return null;
      }
      if (pp.is("match") || (pp.is("return") && pp.peek(1).value === "match")) {
        // match scrut { 1 { stmts } 2, 3 { stmts } else { stmts } }
        // value arms { expr } in return position become returns.
        const isReturn = pp.match("return");
        pp.expect("match");
        const scrut = expr(pp);
        pp.expect("{");
        const arms: CaseArm[] = [];
        while (!pp.is("}") && !pp.eof()) {
          pp.skipSemis();
          if (pp.is("}")) break;
          let cond: Expr | null = null;
          if (!pp.match("else")) {
            const conds: Expr[] = [];
            for (;;) {
              const lo = expr(pp);
              if (pp.is("..")) { pp.next(); conds.push(rangeCond(scrut, lo, expr(pp))); }
              else conds.push(eqCond(scrut, lo));
              if (!pp.match(",")) break;
            }
            cond = orConds(conds);
          }
          const body = braceBlock(pp, cfg, new Set(known));
          arms.push({ cond, body: isReturn
            ? body.map((st) => st.kind === "expr"
                ? { kind: "return", value: st.expr } as Stmt : st)
            : body });
          pp.skipSemis();
        }
        pp.expect("}");
        t1(losses, "v/match", "match lowered to if/else chain");
        const chain = caseChain(arms);
        return chain[0] ?? { kind: "comment", text: "empty match" };
      }
      return undefined;
    },
    extraTop: (pp, decls) => {
      if (pp.is("const") && pp.peek(1).value === "(") {
        pp.next(); pp.expect("(");
        while (!pp.is(")") && !pp.eof()) {
          pp.skipSemis();
          if (pp.is(")")) break;
          const name = pp.ident(); pp.expect("=");
          decls.push({ kind: "const", name, value: expr(pp), exported: true });
          pp.skipSemis();
        }
        pp.expect(")");
        return true;
      }
      if (pp.is("enum") && pp.peek(1).kind === "ident") return false; // braceTop handles
      if (pp.is("type") && pp.peek(1).kind === "ident" && pp.peek(2).value === "=") {
        pp.next(); const name = pp.ident(); pp.expect("=");
        decls.push({ kind: "alias", name, type: parseTypeG(pp, vTypeOpts(losses)) });
        pp.skipSemis();
        return true;
      }
      return false;
    },
  };
  const decls = braceTop(p, cfg);
  const module = neutralise({ decls }, { println: "print", print: "print", eprintln: "print" });
  return { module: fixMemberCalls(module, {}, losses, "v"), losses };
}

function vEmit(module: Module) {
  module = prepModule(module);
  const losses = new Losses();
  emitGate(module, "v", losses, { lambda: true, map: true, struct: true, enum: true, alias: true });
  const sigs = fnSigs(module);
  const { main, userMain } = splitModule(module);
  const exprCfg = (env: Env): ExprCfg => ({
    lang: "v", nullLit: "none", trueLit: "true", falseLit: "false",
    op: { "//": "/", "**": "**" },
    comment: (t) => `// ${t}`,
    stringLit: (v) => `'${v.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n")}'`,
    call: stdCalls({
      print: (a, self) => `println(${a.map(self).join(", ")})`,
      len: (a, self) => `${self(a[0]!)}.len`,
      str: (a, self) => `${self(a[0]!)}.str()`,
      int: (a, self) => `int(${self(a[0]!)})`,
      float: (a, self) => `f64(${self(a[0]!)})`,
    }),
    binary: (e, self) => {
      const parts = concatParts(e, env, sigs);
      if (parts) return `(${parts.map((x) =>
        isStringy(x, env, sigs) ? self(x) : `${self(x)}.str()`).join(" + ")})`;
      return null;
    },
    interp: (parts, self) => "'" + parts.map((x) =>
      typeof x === "string" ? x.replace(/'/g, "\\'") : `\${${self(x)}}`).join("") + "'",
    mapLit: (entries) => entries.length
      ? `{${entries.map(([k, v]) => `${k}: ${v}`).join(", ")}}` : "map[string]int{}",
    lambda: (e, self) => `fn (${e.params.map((x) =>
      `${x.name} ${typeStr(x.type, vTypes, T.int)}`).join(", ")}) ${typeStr(e.ret, vTypes, T.int)} { return ${Array.isArray(e.body) ? "0" : self(e.body)} }`,
  });
  const stmtCfg = (env: Env): StmtCfg => {
    const expr = (e: Expr) => emitExpr(e, exprCfg(env));
    return braceStmts({
      expr, comment: (t) => `// ${t}`, semi: "",
      letDecl: (s) => `${s.mutable ? "mut " : ""}${s.name} := ${s.init ? expr(s.init) : "0"}`,
      assign: (s) => `${expr(s.target)} ${s.op} ${expr(s.value)}`,
      returnStmt: (s) => `return${s.value ? " " + expr(s.value) : ""}`,
      exprStmt: (s) => expr(s.expr),
      breakKw: "break", continueKw: "continue",
      forRange: (s, b) => s.inclusive
        ? `for ${s.name} in ${expr(s.from)}..(${expr(s.to)} + 1) {\n${indent(b)}\n}`
        : `for ${s.name} in ${expr(s.from)}..${expr(s.to)} {\n${indent(b)}\n}`,
      forEach: (s, b) => `for ${s.name} in ${expr(s.iter)} {\n${indent(b)}\n}`,
      forC: (s, b) => {
        const init = s.init ? emitStmt(s.init, stmtCfg(env)) + "\n" : "";
        const step = s.step ? "\n" + emitStmt(s.step, stmtCfg(env)) : "";
        return `${init}for ${s.cond ? expr(s.cond) : "true"} {\n${indent(b)}${step ? indent(step) : ""}\n}`;
      },
    });
  };
  const out: string[] = [];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import": out.push(`import ${d.source}`); break;
      case "fn": {
        if (d.name === "_main") break;
        const env = bodyEnv(d.params, d.body, sigs);
        const cfg = stmtCfg(env);
        const params = d.params.map((x) =>
          `${x.name} ${typeStr(x.type, vTypes, T.int)}`).join(", ");
        const ret = d.name === "main" ? T.void : retType(d, sigs);
        const body = d.name === "main" && main.length ? [...main, ...d.body] : d.body;
        out.push(`fn ${d.name}(${params})${ret.kind !== "void" ? ` ${typeStr(ret, vTypes)}` : ""} {\n${indent(emitStmts(body, cfg))}\n}`);
        break;
      }
      case "struct":
        out.push(`struct ${d.name} {\n${d.fields.map((f) => `\t${f.name} ${typeStr(f.type, vTypes, T.int)}`).join("\n")}\n}`);
        break;
      case "enum":
        out.push(`enum ${d.name} {\n${d.variants.map((v) => `\t${v}`).join("\n")}\n}`);
        break;
      case "const":
        out.push(`const ${d.name} = ${emitExpr(d.value, exprCfg(new Map()))}`);
        break;
      case "alias": out.push(`type ${d.name} = ${typeStr(d.type, vTypes)}`); break;
      case "comment": out.push(`// ${d.text}`); break;
      case "native": out.push(`// slop T2 native ${d.lang}: ${d.source}`); break;
    }
  }
  if (main.length && !userMain) {
    const env = bodyEnv([], main, sigs);
    out.push(`fn main() {\n${indent(emitStmts(main, stmtCfg(env)))}\n}`);
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}

// Name is "Vlang": the .v extension and the bare "v" registry key belong
// to Coq (proof.ts, landed first). Reach this preset as "vlang", "vsh",
// or "lang/v".
export const v = definePreset({
  schema: "slop.preset/1", id: "lang/v", name: "Vlang", extensions: ["vsh"],
  // autofree memory ~ rc; option/none for absence
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "option", string: "utf8", async: "coroutine", memory: "rc" },
  lift: vLift, emit: vEmit,
});

// ================================================================= Groovy
const groovyTypes: TypeTable = {
  int: "int", float: "double", bool: "boolean", string: "String",
  void: "void", any: "def",
  arrayOf: (of) => `List<${of === "int" ? "Integer" : of === "double" ? "Double" : of === "boolean" ? "Boolean" : of}>`,
  mapOf: (k, v) => `Map<${k}, ${v}>`,
  optionOf: (of) => of,
  namedArgs: (n, a) => `${n}<${a.join(", ")}>`,
};
const groovyTypeOpts = (losses: Losses): TypeParseOpts => ({
  kinds: typeKinds(groovyTypes, { Integer: T.int, Long: T.int, Double: T.float,
    Boolean: T.bool, BigDecimal: T.float }),
  lang: "groovy", losses, arrayNames: ["List", "ArrayList"],
  mapNames: ["Map", "HashMap"], suffixArray: true,
});

function groovyLift(source: string) {
  const losses = new Losses();
  scanT2(source, "groovy", losses, [
    [/\bmetaClass\b/, "metaclass", "metaprogramming is native-only"],
    [/\bExpando\b|\bGroovyShell\b|\bevaluate\s*\(/, "eval", "dynamic evaluation is native-only"],
    [/\bclass\s+\w+\s+extends\s+Script\b/, "script-class", "script classes are native-only"],
  ]);
  if (losses.tier === "T2") return { module: { decls: [] }, losses };
  let src = source.replace(/^#!.*$/m, "");
  // "hi ${x}" GString -> backtick template; 'str' stays single-quoted string
  src = mapStrings(src, (content, q) =>
    q === '"' && content.includes("${") ? "`" + content + "`" : null);
  const p = makeParser(src, "groovy");
  p.postfixSameLine = true;
  p.primaryHook = (pp) => {
    if (pp.is("{")) {
      // closure { x -> x * 2 } / { it * 2 } or map [a: 1] handled by [ hook
      const save = pp.pos;
      pp.next();
      const params: Param[] = [];
      if (pp.peek().kind === "ident") {
        const names = [pp.ident()];
        while (pp.match(",")) names.push(pp.ident());
        if (pp.is("-") && pp.peek(1).value === ">") {
          pp.next(); pp.next();
          for (const n of names) params.push({ name: n });
        } else {
          pp.pos = save;
          return null;
        }
      }
      const body: Stmt[] = [];
      const known = new Set(params.map((x) => x.name));
      while (!pp.is("}") && !pp.eof()) {
        const s = braceStmt(pp, cfg, known);
        if (s) body.push(s);
        pp.skipSemis();
      }
      pp.expect("}");
      if (!params.length) params.push({ name: "it" });
      return { kind: "lambda", params, body };
    }
    if (pp.is("[")) {
      // map [a: 1, "b": 2] vs list [1, 2]
      const save = pp.pos;
      pp.next();
      if (pp.is("]")) { pp.next(); return { kind: "array", items: [] }; }
      if (pp.is(":")) { pp.next(); pp.expect("]"); return { kind: "map", entries: [] }; }
      const firstKey = pp.peek().kind === "ident" && pp.peek(1).value === ":"
        ? { kind: "string", value: pp.next().value } as Expr : null;
      if (firstKey) {
        pp.expect(":");
        const entries = [{ key: firstKey, value: pp.parseExpr() }];
        while (pp.match(",")) {
          const k = pp.peek().kind === "ident" && pp.peek(1).value === ":"
            ? { kind: "string", value: pp.next().value } as Expr : pp.parseExpr();
          pp.expect(":");
          entries.push({ key: k, value: pp.parseExpr() });
        }
        pp.expect("]");
        return { kind: "map", entries };
      }
      const first = pp.parseExpr();
      if (pp.match(":")) {
        const entries = [{ key: first, value: pp.parseExpr() }];
        while (pp.match(",")) {
          const k = pp.parseExpr(); pp.expect(":");
          entries.push({ key: k, value: pp.parseExpr() });
        }
        pp.expect("]");
        return { kind: "map", entries };
      }
      const items = [first];
      while (pp.match(",")) items.push(pp.parseExpr());
      pp.expect("]");
      void save;
      return { kind: "array", items };
    }
    return null;
  };
  const expr = (pp: Parser): Expr => {
    let e = pp.parseExpr();
    if (pp.is("..") || pp.is("...") || pp.is("..<")) {
      const op = pp.next().value;
      e = { kind: "binary", op, left: e, right: pp.parseExpr() };
    }
    return e;
  };
  const cfg: BraceTopCfg = {
    lang: "groovy", losses, typeOpts: groovyTypeOpts(losses),
    letKws: { def: true, final: false },
    paramStyle: "type-name", structKws: ["class", "interface", "trait"],
    importKw: "import", typedLet: true, expr,
    parseFor: (pp, known) => {
      // for (x in xs) / for (int i in 0..<3)
      const save = pp.pos;
      pp.next();
      if (!pp.match("(")) { pp.pos = save; return null; }
      if (pp.peek().kind === "ident" && pp.peek(1).kind === "ident" &&
          pp.peek(2).value === "in")
        parseTypeG(pp, groovyTypeOpts(losses));
      if (pp.peek().kind === "ident" && pp.peek(1).value === "in") {
        const name = pp.ident(); pp.expect("in");
        const iter = expr(pp);
        pp.expect(")");
        const body = braceBlock(pp, cfg, new Set([...known, name]));
        if (iter.kind === "binary" && (iter.op === ".." || iter.op === "..<"))
          return { kind: "forRange", name, from: iter.left, to: iter.right,
            inclusive: iter.op === "..", body };
        return { kind: "forEach", name, iter, body };
      }
      pp.pos = save;
      return null;
    },
    extraStmt: (pp, known) => {
      if (["for", "if", "while", "return", "break", "continue",
        "switch", "try", "throw"].includes(pp.peek().value))
        return undefined;
      if (["println", "print"].includes(pp.peek().value) &&
          pp.peek(1).value !== "(" && pp.peek(1).span.line === pp.peek().span.line) {
        pp.next();
        const args = [expr(pp)];
        while (pp.match(",")) args.push(expr(pp));
        pp.skipSemis();
        return { kind: "expr", expr: { kind: "call",
          callee: { kind: "name", name: "print" }, args } };
      }
      // xs.each { x -> ... } / (0..<3).each { }
      const save = pp.pos;
      const head = expr(pp);
      if (head.kind === "member" && head.name === "each" && pp.is("{")) {
        const lam = pp.parsePrimary();
        if (lam.kind === "lambda") {
          const name = lam.params[0]?.name ?? "it";
          const body = Array.isArray(lam.body) ? lam.body
            : [{ kind: "expr", expr: lam.body } as Stmt];
          const iter = head.object;
          if (iter.kind === "binary" && (iter.op === ".." || iter.op === "..<"))
            return { kind: "forRange", name, from: iter.left, to: iter.right,
              inclusive: iter.op === "..", body };
          return { kind: "forEach", name, iter, body };
        }
      }
      pp.pos = save;
      void known;
      return undefined;
    },
    extraTop: (pp, decls) => {
      if (pp.is("package")) {
        t1(losses, "groovy/package", "package declaration dropped");
        while (!pp.eof() && pp.peek().span.line === pp.toks[pp.pos]!.span.line) pp.next();
        return true;
      }
      if (pp.is("@")) { // annotations
        t1(losses, "groovy/annotation", "annotations dropped");
        pp.next(); pp.ident();
        if (pp.is("(")) skipBalanced(pp, "(", ")");
        return true;
      }
      void decls;
      return false;
    },
  };
  // Groovy range ..< lexes as .. + <
  for (let i = 0; i < p.toks.length - 1; i++) {
    if (p.toks[i]!.value === ".." && p.toks[i + 1]!.value === "<" &&
        p.toks[i]!.span.end === p.toks[i + 1]!.span.start) {
      p.toks[i]!.value = "..<";
      p.toks.splice(i + 1, 1);
    }
  }
  // def add(a, b) { } -> typed fn via braceTop bare-name path needs def stripped
  // when followed by name(params) { ; def x = .. stays a let.
  for (let i = 0; i < p.toks.length - 2; i++) {
    if (p.toks[i]!.value === "def" && p.toks[i + 1]!.kind === "ident" &&
        p.toks[i + 2]!.value === "(") {
      // find matching ) then {
      let depth = 0, j = i + 2;
      for (; j < p.toks.length; j++) {
        if (p.toks[j]!.value === "(") depth++;
        if (p.toks[j]!.value === ")") { depth--; if (!depth) break; }
      }
      if (p.toks[j + 1]?.value === "{") p.toks.splice(i, 1);
    }
  }
  const decls = braceTop(p, cfg);
  const module = neutralise({ decls }, { println: "print", print: "print" });
  const fixed = JSON.parse(JSON.stringify(module, (_k, v) => {
    if (v && typeof v === "object" && v.kind === "call" &&
        v.callee?.kind === "member" && v.callee.name === "size" && !v.args?.length)
      return { kind: "call", callee: { kind: "name", name: "len" }, args: [v.callee.object] };
    if (v && typeof v === "object" && v.kind === "member" && v.name === "size")
      return { kind: "call", callee: { kind: "name", name: "len" }, args: [v.object] };
    return v;
  })) as Module;
  return { module: fixed, losses };
}

function groovyEmit(module: Module) {
  module = prepModule(module);
  const losses = new Losses();
  emitGate(module, "groovy", losses, { lambda: true, map: true, struct: true, enum: true, alias: true, try: true, throw: true });
  const sigs = fnSigs(module);
  const exprCfg = (env: Env): ExprCfg => ({
    lang: "groovy", nullLit: "null", trueLit: "true", falseLit: "false",
    op: { "//": "/" },
    comment: (t) => `// ${t}`,
    call: stdCalls({
      print: (a, self) => `println ${a.map(self).join(", ")}`,
      len: (a, self) => `${self(a[0]!)}.size()`,
      str: (a, self) => `${self(a[0]!)}.toString()`,
      int: (a, self) => `${self(a[0]!)}.toInteger()`,
      float: (a, self) => `${self(a[0]!)}.toDouble()`,
    }),
    binary: (e, self) => {
      const parts = concatParts(e, env, sigs);
      if (parts) return `(${parts.map((x) =>
        isStringy(x, env, sigs) ? self(x) : `${self(x)}.toString()`).join(" + ")})`;
      return null;
    },
    interp: (parts, self) => '"' + parts.map((x) =>
      typeof x === "string" ? x.replace(/"/g, '\\"') : `\${${self(x)}}`).join("") + '"',
    mapLit: (entries, raw) => entries.length
      ? `[${entries.map(([k, v], i) => {
          const rk = raw[i]!.key;
          return rk.kind === "string" && /^[A-Za-z_]\w*$/.test(rk.value)
            ? `${rk.value}: ${v}` : `${k}: ${v}`;
        }).join(", ")}]` : "[:]",
    lambda: (e, self) => `{ ${e.params.map((x) => x.name).join(", ")} -> ${Array.isArray(e.body) ? "null" : self(e.body)} }`,
  });
  const stmtCfg = (env: Env): StmtCfg => {
    const expr = (e: Expr) => emitExpr(e, exprCfg(env));
    return braceStmts({
      expr, comment: (t) => `// ${t}`, semi: "",
      letDecl: (s) => `${s.mutable ? "def" : "final def"} ${s.name}${s.init ? ` = ${expr(s.init)}` : ""}`,
      assign: (s) => `${expr(s.target)} ${s.op} ${expr(s.value)}`,
      returnStmt: (s) => `return${s.value ? " " + expr(s.value) : ""}`,
      exprStmt: (s) => expr(s.expr),
      breakKw: "break", continueKw: "continue",
      forRange: (s, b) => `for (${s.name} in ${expr(s.from)}${s.inclusive ? ".." : "..<"}${expr(s.to)}) {\n${indent(b)}\n}`,
      forEach: (s, b) => `for (${s.name} in ${expr(s.iter)}) {\n${indent(b)}\n}`,
    });
  };
  const out: string[] = [];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import": out.push(`import ${d.source}`); break;
      case "fn": {
        const env = bodyEnv(d.params, d.body, sigs);
        const cfg = stmtCfg(env);
        if (d.name === "_main") { out.push(emitStmts(d.body, cfg)); break; }
        const typed = d.params.some((x) => x.type) || d.ret;
        const params = d.params.map((x) =>
          x.type ? `${typeStr(x.type, groovyTypes)} ${x.name}` : x.name).join(", ");
        const ret = retType(d, sigs);
        out.push(`${typed && ret.kind !== "void" ? typeStr(ret, groovyTypes) : "def"} ${d.name}(${params}) {\n${indent(emitStmts(d.body, cfg))}\n}`);
        break;
      }
      case "struct":
        out.push(`class ${d.name} {\n${d.fields.map((f) => `  ${typeStr(f.type, groovyTypes, T.int)} ${f.name}`).join("\n")}\n}`);
        break;
      case "enum":
        out.push(`enum ${d.name} { ${d.variants.join(", ")} }`);
        break;
      case "const":
        out.push(`final ${d.name} = ${emitExpr(d.value, exprCfg(new Map()))}`);
        break;
      case "alias":
        t1(losses, "groovy/alias", "type alias emitted as comment; Groovy has no alias decl");
        out.push(`// type ${d.name} = ${typeStr(d.type, groovyTypes)}`);
        break;
      case "comment": out.push(`// ${d.text}`); break;
      case "native": out.push(`// slop T2 native ${d.lang}: ${d.source}`); break;
    }
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}

export const groovy = definePreset({
  schema: "slop.preset/1", id: "lang/groovy", name: "Groovy",
  extensions: ["groovy", "gvy"],
  // Groovy truth; integer math promotes (bigint); / is BigDecimal division
  semantics: { intOverflow: "bigint", division: "float", truthiness: "python",
    null: "null", string: "utf16", async: "none", memory: "gc" },
  lift: groovyLift, emit: groovyEmit,
});

// ============================================================ Objective-C
const objcTypes: TypeTable = {
  int: "NSInteger", float: "double", bool: "BOOL", string: "NSString *",
  void: "void", any: "id",
  arrayOf: () => "NSArray *",
  mapOf: () => "NSDictionary *",
  optionOf: (of) => of,
  namedArgs: (n) => `${n} *`,
};
const objcTypeOpts = (losses: Losses): TypeParseOpts => ({
  kinds: typeKinds(objcTypes, { int: T.int, long: T.int, float: T.float,
    NSString: T.string, NSArray: T.array(T.any), NSDictionary: T.map(T.string, T.any),
    NSNumber: T.float }),
  lang: "objc", losses, pointerOption: true,
});

function objcLift(source: string) {
  const losses = new Losses();
  scanT2(source, "objc", losses, [
    [/@protocol\b/, "protocol", "protocols are native-only in this subset"],
    [/@synthesize\b|@dynamic\b/, "synthesize", "@synthesize/@dynamic are native-only"],
    [/\bNSInvocation\b|\bperformSelector\b/, "runtime", "dynamic runtime dispatch is native-only"],
  ]);
  if (losses.tier === "T2") return { module: { decls: [] }, losses };
  let src = source;
  // @"..." -> "..." ; @[...] / @{...} / @1 handled in primaryHook
  src = mapStrings(src, (content, q, prefix) =>
    q === '"' && prefix === "@" ? `\b"${content}"` : null);
  src = src.replace(/^\s*#import\s*[<"]([^>"]+)[>"]/gm, (_m, h: string) =>
    `import ${JSON.stringify(h)};`);
  src = src.replace(/^\s*#include\s*[<"]([^>"]+)[>"]/gm, (_m, h: string) =>
    `import ${JSON.stringify(h)};`);
  const p = makeParser(src, "objc");
  p.keywords = { YES: { kind: "bool", value: true }, NO: { kind: "bool", value: false },
    true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    nil: { kind: "null" }, NULL: { kind: "null" } };
  const pending: Stmt[] = [];
  p.primaryHook = (pp) => {
    if (pp.is("(") && pp.peek(1).kind === "ident" &&
        (pp.peek(1).value in objcTypeOpts(losses).kinds ||
         /^[A-Z]/.test(pp.peek(1).value)) &&
        (pp.peek(2).value === ")" || pp.peek(2).value === "*")) {
      // C cast (long)x / (NSString *)x
      pp.next();
      parseTypeG(pp, objcTypeOpts(losses));
      pp.expect(")");
      t1(losses, "objc/cast", "C cast dropped");
      return pp.parseUnary();
    }
    if (pp.is("@") && pp.peek(1).value === "[") { // @[1, 2]
      pp.next(); pp.next();
      const items: Expr[] = [];
      if (!pp.is("]")) { do { items.push(pp.parseExpr()); } while (pp.match(",")); }
      pp.expect("]");
      return { kind: "array", items };
    }
    if (pp.is("@") && pp.peek(1).value === "{") { // @{@"a": @1}
      pp.next(); pp.next();
      const entries: { key: Expr; value: Expr }[] = [];
      if (!pp.is("}")) {
        do {
          const key = pp.parseExpr(); pp.expect(":");
          entries.push({ key, value: pp.parseExpr() });
        } while (pp.match(","));
      }
      pp.expect("}");
      return { kind: "map", entries };
    }
    if (pp.is("@") && pp.peek(1).kind === "num") { // @1 boxed
      pp.next();
      return pp.parsePrimary();
    }
    if (pp.is("@") && pp.peek(1).value === "(") { // @(expr) boxed
      pp.next(); pp.next();
      const e = pp.parseExpr(); pp.expect(")");
      return e;
    }
    if (pp.is("[")) {
      // [obj method:arg] message send vs C array literal: message send if
      // [ident ident ...] or [ident ident: ...]
      const a = pp.peek(1), b = pp.peek(2);
      if (a.kind === "ident" && b.kind === "ident") {
        // [xs count] / [x integerValue] / [s UTF8String] bridge; rest T2
        const specials: Record<string, string> = {
          count: "len", length: "len", integerValue: "int",
          doubleValue: "float", UTF8String: "str",
        };
        if (specials[b.value] && pp.peek(3).value === "]") {
          pp.next();
          const obj: Expr = { kind: "name", name: pp.ident() };
          const sel = pp.ident();
          pp.expect("]");
          return { kind: "call",
            callee: { kind: "name", name: specials[sel]! }, args: [obj] };
        }
        t2(losses, "objc/message-send", "message sends are native-only in this subset");
        skipBalanced(pp, "[", "]");
        return { kind: "native", source: "[message send]", lang: "objc" };
      }
      return null;
    }
    if (pp.is("^")) { // block literal ^(int x) { return x; }
      pp.next();
      let params: Param[] = [];
      if (pp.is("(")) params = parseParamsG(pp, "type-name", objcTypeOpts(losses));
      const body = braceBlock(pp, cfg, new Set(params.map((x) => x.name)));
      return { kind: "lambda", params, body };
    }
    return null;
  };
  const expr = (pp: Parser) => pp.parseExpr();
  const cfg: BraceTopCfg = {
    lang: "objc", losses, typeOpts: objcTypeOpts(losses),
    letKws: {}, paramStyle: "type-name", structKws: [],
    importKw: "import", mainName: "main", typedLet: true, expr,
    extraStmt: (pp, known) => {
      if (pending.length) return pending.shift()!;
      if (pp.is("@") && pp.peek(1).value === "try") {
        pp.next(); pp.next();
        const body = braceBlock(pp, cfg, new Set(known));
        const catches: { name?: string; type?: string; body: Stmt[] }[] = [];
        let finallyBody: Stmt[] | undefined;
        for (;;) {
          if (pp.is("@") && pp.peek(1).value === "catch") {
            pp.next(); pp.next();
            let cname: string | undefined, ctype: string | undefined;
            if (pp.match("(")) {
              const words: string[] = [];
              while (!pp.is(")") && !pp.eof()) {
                if (pp.peek().kind === "ident") words.push(pp.next().value);
                else pp.next();
              }
              pp.expect(")");
              if (words.length >= 2) { ctype = words.slice(0, -1).join(" "); cname = words[words.length - 1]; }
              else if (words.length === 1) ctype = words[0];
            }
            catches.push({ name: cname, type: ctype, body: braceBlock(pp, cfg, new Set(known)) });
            continue;
          }
          if (pp.is("@") && pp.peek(1).value === "finally") {
            pp.next(); pp.next();
            finallyBody = braceBlock(pp, cfg, new Set(known));
            continue;
          }
          break;
        }
        return { kind: "try", body, catchName: catches[0]?.name,
          catchType: catches[0]?.type, catchBody: catches[0]?.body,
          catches: catches.length > 1 ? catches : undefined, finallyBody };
      }
      if (pp.is("@") && pp.peek(1).value === "throw") {
        pp.next(); pp.next();
        const v = pp.is(";") ? undefined : expr(pp);
        pp.skipSemis();
        return { kind: "throw", value: v };
      }
      if (pp.is("@") && pp.peek(1).value === "autoreleasepool") {
        pp.next(); pp.next();
        const body = braceBlock(pp, cfg, new Set());
        t1(losses, "objc/autoreleasepool", "@autoreleasepool flattened");
        pending.push(...body.slice(1));
        return body[0] ?? { kind: "comment", text: "autoreleasepool" };
      }
      return undefined;
    },
    extraTop: (pp, decls) => {
      if (pp.is("import") && pp.peek(1).kind === "str") {
        pp.next();
        const s = pp.next().value;
        pp.skipSemis();
        if (s !== "Foundation/Foundation.h") decls.push({ kind: "import", source: s });
        return true;
      }
      if (pp.is("@") && ["interface", "implementation"].includes(pp.peek(1).value)) {
        const kind = pp.peek(1).value;
        pp.next(); pp.next();
        const name = pp.ident();
        if (pp.match(":")) pp.ident(); // superclass
        if (pp.is("<")) skipBalanced(pp, "<", ">");
        const fields: { name: string; type?: Type }[] = [];
        while (!pp.eof() && !(pp.is("@") && pp.peek(1).value === "end")) {
          pp.skipSemis();
          if (pp.is("@") && pp.peek(1).value === "property") {
            pp.next(); pp.next();
            if (pp.is("(")) skipBalanced(pp, "(", ")");
            const ftype = parseTypeG(pp, objcTypeOpts(losses));
            const fname = pp.ident();
            pp.skipSemis();
            fields.push({ name: fname, type: ftype });
          } else if (pp.is("-") || pp.is("+")) {
            t2(losses, "objc/method", "methods (message dispatch) are native-only in this subset");
            // skip signature to ; or { }
            while (!pp.eof() && !pp.is(";") && !pp.is("{") &&
                   !(pp.is("@") && pp.peek(1).value === "end")) pp.next();
            if (pp.is("{")) skipBalanced(pp, "{", "}");
            else pp.skipSemis();
          } else if (pp.is("{")) {
            skipBalanced(pp, "{", "}"); // ivar block
          } else pp.next();
        }
        pp.next(); pp.next(); // @ end
        if (kind === "interface")
          decls.push({ kind: "struct", name, fields, exported: true });
        return true;
      }
      if (pp.is("typedef") && pp.peek(1).value === "NS_ENUM") {
        pp.next(); pp.next(); pp.expect("(");
        parseTypeG(pp, objcTypeOpts(losses)); pp.expect(",");
        const name = pp.ident(); pp.expect(")");
        pp.expect("{");
        const variants: string[] = [];
        while (!pp.is("}") && !pp.eof()) {
          pp.skipSemis();
          if (pp.is("}")) break;
          variants.push(pp.ident());
          if (pp.match("=")) expr(pp);
          pp.match(",");
        }
        pp.expect("}"); pp.skipSemis();
        decls.push({ kind: "enum", name, variants, exported: true });
        return true;
      }
      if (pp.is("typedef")) {
        pp.next();
        const type = parseTypeG(pp, objcTypeOpts(losses));
        const name = pp.ident();
        pp.skipSemis();
        decls.push({ kind: "alias", name, type });
        return true;
      }
      if (pp.is("static") && pp.peek(1).value === "const") {
        pp.next(); pp.next();
        const type = parseTypeG(pp, objcTypeOpts(losses));
        const name = pp.ident(); pp.expect("=");
        const value = expr(pp); pp.skipSemis();
        decls.push({ kind: "const", name, type, value, exported: true });
        return true;
      }
      return false;
    },
  };
  const decls = braceTop(p, cfg);
  // NSLog(@"%@", x) / printf("%ld\n", x) -> print(x)
  const fixed = JSON.parse(JSON.stringify({ decls }, (_k, v) => {
    if (v && typeof v === "object" && v.kind === "call" &&
        v.callee?.kind === "name" && ["NSLog", "printf"].includes(v.callee.name)) {
      const args = v.args ?? [];
      const rest = args.length > 1 ? args.slice(1) : args;
      return { kind: "call", callee: { kind: "name", name: "print" }, args: rest };
    }
    if (v && typeof v === "object" && v.kind === "member" && v.name === "count")
      return { kind: "call", callee: { kind: "name", name: "len" }, args: [v.object] };
    return v;
  })) as Module;
  return { module: fixed, losses };
}

function objcEmit(module: Module) {
  module = prepModule(module);
  const losses = new Losses();
  emitGate(module, "objc", losses, { lambda: true, map: true, struct: true, enum: true, alias: true, try: true, throw: true });
  const sigs = fnSigs(module);
  const { main, userMain } = splitModule(module);
  const box = (e: Expr, self: (x: Expr) => string, env: Env): string => {
    const t = infer(e, env, sigs);
    return t.kind === "string" || t.kind === "array" || t.kind === "map" ? self(e) : `@(${self(e)})`;
  };
  const exprCfg = (env: Env): ExprCfg => ({
    lang: "objc", nullLit: "nil", trueLit: "YES", falseLit: "NO",
    op: { "//": "/" },
    comment: (t) => `// ${t}`,
    stringLit: (v) => `@"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`,
    call: (name, args, self) => {
      if (name === "print") {
        const a = args[0];
        if (!a) return `printf("\\n")`;
        const t = infer(a, env, sigs);
        if (t.kind === "string") return `printf("%s\\n", [${self(a)} UTF8String])`;
        if (t.kind === "float") return `printf("%g\\n", ${self(a)})`;
        if (t.kind === "bool") return `printf("%s\\n", ${self(a)} ? "true" : "false")`;
        if (t.kind === "int") return `printf("%ld\\n", (long)${self(a)})`;
        t1(losses, "objc/print-format", "print of untyped value emitted as NSLog %@");
        return `NSLog(@"%@", ${self(a)})`;
      }
      if (name === "len") return `(NSInteger)[${self(args[0]!)} count]`;
      if (name === "str") return `[NSString stringWithFormat:@"%@", @(${self(args[0]!)})]`;
      if (name === "int") return `[${self(args[0]!)} integerValue]`;
      if (name === "float") return `[${self(args[0]!)} doubleValue]`;
      return null;
    },
    binary: (e, self) => {
      const parts = concatParts(e, env, sigs);
      if (parts)
        return `[NSString stringWithFormat:@"${parts.map(() => "%@").join("")}", ${parts.map((x) => box(x, self, env)).join(", ")}]`;
      if (e.op === "**") {
        t1(losses, "objc/pow", "** emitted as pow() (math.h)");
        return `pow(${self(e.left)}, ${self(e.right)})`;
      }
      return null;
    },
    interp: (parts, self) => {
      const fmt = parts.map((x) => typeof x === "string"
        ? x.replace(/%/g, "%%").replace(/"/g, '\\"') : "%@").join("");
      const args = parts.filter((x) => typeof x !== "string") as Expr[];
      return `[NSString stringWithFormat:@"${fmt}"${args.length ? ", " + args.map((x) => box(x, self, env)).join(", ") : ""}]`;
    },
    arrayLit: (items) => `@[${items.join(", ")}]`,
    mapLit: (entries) => `@{${entries.map(([k, v]) => `${k}: ${v}`).join(", ")}}`,
    index: (obj, idx, e) => {
      const t = e.kind === "index" ? infer(e, env, sigs) : T.any;
      const raw = `${obj}[${idx}]`;
      return t.kind === "int" ? `[${raw} integerValue]`
        : t.kind === "float" ? `[${raw} doubleValue]` : raw;
    },
    lambda: (e, self) => `^${typeStr(e.ret, objcTypes, T.int)}(${e.params.map((x) =>
      `${typeStr(x.type, objcTypes, T.int)} ${x.name}`).join(", ")}) { return ${Array.isArray(e.body) ? "0" : self(e.body)}; }`,
  });
  // array/map literals need boxing of scalar items: rewrite tree with
  // __box(...) calls, handled in exprCfg.call via the name check below.
  const boxTree = (e: Expr, env: Env): Expr => mapExpr(e, (x) => {
    if (x.kind === "array")
      return { ...x, items: x.items.map((i) =>
        ["string", "array", "map"].includes(infer(i, env, sigs).kind) ? i
        : { kind: "call", callee: { kind: "name", name: "__box" }, args: [i] } as Expr) };
    if (x.kind === "map")
      return { ...x, entries: x.entries.map((en) => ({ key: en.key,
        value: ["string", "array", "map"].includes(infer(en.value, env, sigs).kind)
          ? en.value
          : { kind: "call", callee: { kind: "name", name: "__box" }, args: [en.value] } as Expr })) };
    return x;
  });
  const exprWithBoxing = (env: Env) => (e: Expr): string => {
    const cfg = exprCfg(env);
    const origCall = cfg.call!;
    cfg.call = (name, args, self) =>
      name === "__box" ? `@(${self(args[0]!)})` : origCall(name, args, self);
    return emitExpr(boxTree(e, env), cfg);
  };
  const stmtCfg = (env: Env): StmtCfg => {
    const expr = exprWithBoxing(env);
    return braceStmts({
      expr, comment: (t) => `// ${t}`,
      letDecl: (s) => {
        const ty = s.type ?? (s.init ? infer(s.init, env, sigs) : T.int);
        const decl = typeStr(ty, objcTypes);
        return `${decl}${decl.endsWith("*") || decl === "id" ? "" : " "}${s.name}${s.init ? ` = ${expr(s.init)}` : ""};`;
      },
      forRange: (s, b) => `for (NSInteger ${s.name} = ${expr(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to)}; ${s.name}++) {\n${indent(b)}\n}`,
      forEach: (s, b) => {
        const it = infer(s.iter, env, sigs);
        const elem = it.kind === "array" ? it.of : T.any;
        const decl = typeStr(elem, objcTypes);
        const conv = elem.kind === "int" ? `[${s.name}Obj integerValue]`
          : elem.kind === "float" ? `[${s.name}Obj doubleValue]` : `${s.name}Obj`;
        const inner = elem.kind === "int" || elem.kind === "float"
          ? `${decl} ${s.name} = ${conv};\n${b}` : b;
        return `for (id ${s.name}Obj in ${expr(s.iter)}) {\n${indent(inner)}\n}`;
      },
      tryStmt: (s, body) => {
        const catches = s.catches?.length ? s.catches
          : s.catchBody ? [{ name: s.catchName, type: s.catchType, body: s.catchBody }] : [];
        return `@try {\n${indent(body(s.body))}\n}` +
          catches.map((c) => ` @catch (${c.type ?? "NSException *"}${c.name ? " " + c.name : ""}) {\n${indent(body(c.body))}\n}`).join("") +
          (s.finallyBody ? ` @finally {\n${indent(body(s.finallyBody))}\n}` : "");
      },
      throwStmt: (s) => `@throw${s.value ? " " + expr(s.value) : ""};`,
    });
  };
  const out: string[] = ["#import <Foundation/Foundation.h>"];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import":
        out.push(d.source.endsWith(".h") ? `#import "${d.source}"` : `#import <${d.source}/${d.source}.h>`);
        break;
      case "fn": {
        if (d.name === "_main") break;
        const env = bodyEnv(d.params, d.body, sigs);
        const cfg = stmtCfg(env);
        const params = d.params.map((x) => {
          const decl = typeStr(x.type, objcTypes, T.int);
          return `${decl}${decl.endsWith("*") || decl === "id" ? "" : " "}${x.name}`;
        }).join(", ");
        const isMain = d.name === "main";
        const ret = isMain ? "int" : typeStr(retType(d, sigs), objcTypes);
        const body = isMain && main.length ? [...main, ...d.body] : d.body;
        const bodyStr = emitStmts(body, cfg);
        out.push(isMain
          ? `int main(int argc, const char *argv[]) {\n  @autoreleasepool {\n${indent(bodyStr, 2)}\n  }\n  return 0;\n}`
          : `static ${ret}${ret.endsWith("*") ? "" : " "}${d.name}(${params}) {\n${indent(bodyStr)}\n}`);
        break;
      }
      case "struct":
        out.push(`@interface ${d.name} : NSObject\n${d.fields.map((f) => {
          const decl = typeStr(f.type, objcTypes, T.int);
          return `@property (nonatomic${decl.includes("*") ? ", strong" : ""}) ${decl}${decl.endsWith("*") ? "" : " "}${f.name};`;
        }).join("\n")}\n@end\n\n@implementation ${d.name}\n@end`);
        break;
      case "enum":
        out.push(`typedef NS_ENUM(NSInteger, ${d.name}) {\n${d.variants.map((v) => `  ${v},`).join("\n")}\n};`);
        break;
      case "const": {
        const ty = d.type ?? infer(d.value, new Map(), sigs);
        const decl = typeStr(ty, objcTypes);
        out.push(`static const ${decl}${decl.endsWith("*") ? "" : " "}${d.name} = ${exprWithBoxing(new Map())(d.value)};`);
        break;
      }
      case "alias": out.push(`typedef ${typeStr(d.type, objcTypes)} ${d.name};`); break;
      case "comment": out.push(`// ${d.text}`); break;
      case "native": out.push(`// slop T2 native ${d.lang}: ${d.source}`); break;
    }
  }
  if (main.length && !userMain) {
    const env = bodyEnv([], main, sigs);
    out.push(`int main(int argc, const char *argv[]) {\n  @autoreleasepool {\n${indent(emitStmts(main, stmtCfg(env)), 2)}\n  }\n  return 0;\n}`);
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}

export const objectiveC = definePreset({
  schema: "slop.preset/1", id: "lang/objective-c", name: "Objective-C",
  extensions: ["m"],
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "c-like",
    null: "nil", string: "utf16", async: "coroutine", memory: "rc" },
  lift: objcLift, emit: objcEmit,
});

// ================================================================= Pascal
const pascalTypes: TypeTable = {
  int: "Integer", float: "Double", bool: "Boolean", string: "string",
  void: "void", any: "Variant",
  arrayOf: (of) => `array of ${of}`,
  mapOf: () => "Variant",
  optionOf: (of) => of,
  namedArgs: (n) => n,
};
const pascalTypeOpts = (losses: Losses): TypeParseOpts => ({
  kinds: { integer: T.int, int64: T.int, longint: T.int, double: T.float,
    real: T.float, single: T.float, boolean: T.bool, string: T.string,
    ansistring: T.string, char: T.string, variant: T.any, pointer: T.any },
  lang: "pascal", losses, arrayOfKw: true,
});

function pascalLift(source: string) {
  const losses = new Losses();
  scanT2(source, "pascal", losses, [
    [/\bgoto\b/i, "goto", "goto/labels are native-only"],
    [/\bwith\b[\s\S]*?\bdo\b/i, "with", "with blocks are native-only in this subset"],
    [/\bclass\s+function\b|\bproperty\b/i, "class", "classes/properties are native-only in this subset"],
    [/\^|@\w/, "pointer", "pointers are native-only"],
  ]);
  if (losses.tier === "T2") return { module: { decls: [] }, losses };
  let src = source;
  // { comment } and (* comment *) -> // ; {$directive} dropped T1
  src = mapCode(src, (code) => code
    .replace(/\{\$[^}]*\}/g, () => { t1(losses, "pascal/directive", "compiler directives dropped"); return " "; })
    .replace(/\{([^}]*)\}/g, "//$1")
    .replace(/\(\*([\s\S]*?)\*\)/g, "//$1"));
  // 'string' -> "string" ('' escape)
  src = mapStrings(src, (content, q) =>
    q === "'" ? JSON.stringify(content.replace(/''/g, "'")) : null);
  const p = makeParser(src, "pascal");
  // case-insensitive language: lower-case identifiers/keywords outside strings
  for (const t of p.toks) if (t.kind === "ident") t.value = t.value.toLowerCase();
  p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    nil: { kind: "null" } };
  p.opMap = { and: "&&", or: "||", div: "//", mod: "%" };
  // := -> = (assign), = -> == , <> -> !=
  p.toks = mergeToks(p.toks, { "<\0>": "!=", ":\0=": ":=" });
  for (const t of p.toks) {
    if (t.value === "=") t.value = "==";
    else if (t.value === ":=") t.value = "=";
  }
  const expr = (pp: Parser) => pp.parseExpr();
  const STOPS = ["end", "else", "until", "except", "finally"];

  function block(known: Set<string>): Stmt[] {
    if (p.match("begin")) {
      const body: Stmt[] = [];
      while (!p.is("end") && !p.eof()) {
        const s = stmt(known); if (s) body.push(s);
        p.match(";");
      }
      p.expect("end");
      return body;
    }
    const s = stmt(known);
    return s ? [s] : [];
  }
  function stmt(known: Set<string>): Stmt | null {
    p.skipSemis();
    const t = p.peek();
    if (t.kind === "comment") { p.next(); return { kind: "comment", text: t.value }; }
    if (p.eof() || STOPS.includes(t.value)) return null;
    if (t.value === "if") {
      p.next(); const cond = expr(p); p.expect("then");
      const then = block(new Set(known));
      let els: Stmt[] | undefined;
      p.match(";");
      if (p.match("else")) els = block(new Set(known));
      return { kind: "if", cond, then, else: els };
    }
    if (t.value === "while") {
      p.next(); const cond = expr(p); p.expect("do");
      return { kind: "while", cond, body: block(new Set(known)) };
    }
    if (t.value === "repeat") {
      p.next();
      const body: Stmt[] = [];
      while (!p.is("until") && !p.eof()) {
        const s = stmt(known); if (s) body.push(s);
        p.match(";");
      }
      p.expect("until");
      const cond = expr(p);
      t1(losses, "pascal/repeat", "repeat/until lowered to while-not (body runs once check differs)");
      return { kind: "while", cond: { kind: "unary", op: "!", expr: cond }, body };
    }
    if (t.value === "for") {
      p.next();
      const name = p.ident();
      if (p.match("in")) {
        const iter = expr(p); p.expect("do");
        return { kind: "forEach", name, iter, body: block(new Set([...known, name])) };
      }
      p.expect("=");
      const from = expr(p);
      const downto = p.match("downto");
      if (!downto) p.expect("to");
      const to = expr(p); p.expect("do");
      const body = block(new Set([...known, name]));
      if (downto) {
        t2(losses, "pascal/downto", "downto loops are native-only in this subset");
      }
      // Pascal to is inclusive; IR forRange inclusive flag carries it.
      // But our emit writes `to - 1` for exclusive IR, so lift inclusive=true
      // only when the bound is not already `x - 1` shaped... keep exact:
      return { kind: "forRange", name, from, to, inclusive: true, body };
    }
    if (t.value === "case") {
      p.next(); const scrut = expr(p); p.expect("of");
      const arms: CaseArm[] = [];
      for (;;) {
        p.skipSemis();
        if (p.is("end") || p.eof()) break;
        if (p.match("else")) {
          const body: Stmt[] = [];
          while (!p.is("end") && !p.eof()) {
            const st = stmt(known); if (st) body.push(st);
            p.match(";");
          }
          arms.push({ cond: null, body });
          break;
        }
        const conds: Expr[] = [];
        for (;;) {
          const lo = expr(p);
          if (p.is("..")) { p.next(); conds.push(rangeCond(scrut, lo, expr(p))); }
          else conds.push(eqCond(scrut, lo));
          if (!p.match(",")) break;
        }
        p.expect(":");
        arms.push({ cond: orConds(conds), body: block(new Set(known)) });
        p.match(";");
      }
      p.expect("end");
      t1(losses, "pascal/case", "case/of lowered to if/else chain");
      const chain = caseChain(arms);
      return chain[0] ?? { kind: "comment", text: "empty case" };
    }
    if (t.value === "try") {
      p.next();
      const until = (stops: string[]): Stmt[] => {
        const body: Stmt[] = [];
        while (!stops.includes(p.peek().value) && !p.eof()) {
          const st = stmt(known); if (st) body.push(st);
          p.match(";");
        }
        return body;
      };
      const body = until(["except", "finally", "end"]);
      const catches: { name?: string; type?: string; body: Stmt[] }[] = [];
      let finallyBody: Stmt[] | undefined;
      if (p.match("except")) {
        // on E: T do stmt; ... | plain stmts | else stmts
        for (;;) {
          p.skipSemis();
          if (p.is("end") || p.eof()) break;
          if (p.match("on")) {
            const cname = p.ident(); p.expect(":");
            const ctype = p.ident(); p.expect("do");
            catches.push({ name: cname, type: ctype, body: block(new Set(known)) });
            p.match(";");
            continue;
          }
          if (p.match("else")) {
            catches.push({ body: until(["end"]) });
            break;
          }
          catches.push({ body: until(["end"]) });
          break;
        }
      } else if (p.match("finally")) {
        finallyBody = until(["end"]);
      }
      p.expect("end");
      return { kind: "try", body, catchName: catches[0]?.name,
        catchType: catches[0]?.type, catchBody: catches[0]?.body,
        catches: catches.length > 1 ? catches : undefined, finallyBody };
    }
    if (t.value === "raise") {
      p.next();
      const v = p.is(";") || p.is("end") ? undefined : expr(p);
      return { kind: "throw", value: v };
    }
    if (t.value === "break" || t.value === "continue") {
      p.next(); return { kind: t.value as "break" };
    }
    if (t.value === "exit") {
      p.next();
      if (p.match("(")) { const v = expr(p); p.expect(")"); return { kind: "return", value: v }; }
      return { kind: "return" };
    }
    if (t.value === "result" && p.peek(1).value === "=") {
      p.next(); p.next();
      const v = expr(p);
      return { kind: "assign", target: { kind: "name", name: "result" }, op: "=", value: v };
    }
    const s = exprOrAssign(p, known, expr);
    return s;
  }

  const decls: Decl[] = [];
  const parseVarSection = (into: { name: string; type?: Type; init?: Expr }[]) => {
    // var x, y: Integer;  (already consumed `var`)
    while (p.peek().kind === "ident" && !["begin", "function", "procedure"].includes(p.peek().value)) {
      const names = [p.ident()];
      while (p.is(",") && p.peek(1).kind === "ident") { p.next(); names.push(p.ident()); }
      p.expect(":");
      const type = parseTypeG(p, pascalTypeOpts(losses));
      const init = p.match("=") ? expr(p) : undefined;
      for (const name of names) into.push({ name, type, init });
      p.match(";");
      if (p.is("var")) p.next();
    }
  };
  while (!p.eof()) {
    p.skipSemis();
    if (p.eof()) break;
    const t = p.peek();
    if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
    if (p.is("program") || p.is("unit")) {
      p.next(); p.ident(); p.match(";");
      continue;
    }
    if (p.is("uses")) {
      p.next();
      do { decls.push({ kind: "import", source: p.ident() }); } while (p.match(","));
      p.match(";");
      continue;
    }
    if (p.is("interface") || p.is("implementation")) { p.next(); continue; }
    if (p.is("type")) {
      p.next();
      while (p.peek().kind === "ident" && p.peek(1).value === "==") {
        const name = p.ident(); p.expect("==");
        if (p.match("record")) {
          const fields: { name: string; type?: Type }[] = [];
          while (!p.is("end") && !p.eof()) {
            p.skipSemis();
            if (p.is("end")) break;
            const names = [p.ident()];
            while (p.is(",") && p.peek(1).kind === "ident") { p.next(); names.push(p.ident()); }
            p.expect(":");
            const ftype = parseTypeG(p, pascalTypeOpts(losses));
            for (const n of names) fields.push({ name: n, type: ftype });
            p.match(";");
          }
          p.expect("end"); p.match(";");
          decls.push({ kind: "struct", name, fields, exported: true });
        } else if (p.is("(")) {
          p.next();
          const variants: string[] = [];
          do { variants.push(p.ident()); if (p.match("==")) expr(p); } while (p.match(","));
          p.expect(")"); p.match(";");
          decls.push({ kind: "enum", name, variants, exported: true });
        } else {
          const type = parseTypeG(p, pascalTypeOpts(losses));
          p.match(";");
          decls.push({ kind: "alias", name, type });
        }
      }
      continue;
    }
    if (p.is("const")) {
      p.next();
      while (p.peek().kind === "ident" && ["==", ":"].includes(p.peek(1).value)) {
        const name = p.ident();
        const type = p.match(":") ? parseTypeG(p, pascalTypeOpts(losses)) : undefined;
        p.expect("==");
        decls.push({ kind: "const", name, type, value: expr(p), exported: true });
        p.match(";");
      }
      continue;
    }
    if (p.is("function") || p.is("procedure")) {
      const isFn = p.next().value === "function";
      const name = p.ident();
      const params = p.is("(") ? parseParamsGrouped(p, pascalTypeOpts(losses)) : [];
      let ret: Type | undefined;
      if (isFn && p.match(":")) ret = parseTypeG(p, pascalTypeOpts(losses));
      p.match(";");
      const locals: { name: string; type?: Type; init?: Expr }[] = [];
      if (p.match("var")) parseVarSection(locals);
      const known = new Set([...params.map((x) => x.name), ...locals.map((x) => x.name), "result"]);
      let body = block(known);
      p.match(";");
      body = [
        ...locals.filter((l) => l.init).map((l): Stmt =>
          ({ kind: "let", name: l.name, type: l.type, mutable: true, init: l.init })),
        ...locals.filter((l) => !l.init).map((l): Stmt =>
          ({ kind: "let", name: l.name, type: l.type, mutable: true })),
        ...body,
      ];
      // result := v ... end  -> return v (when last meaningful stmt)
      const lastAssign = [...body].reverse().findIndex((s) =>
        s.kind === "assign" && s.target.kind === "name" && s.target.name === "result");
      if (lastAssign >= 0 && isFn) {
        const idx = body.length - 1 - lastAssign;
        const s = body[idx] as Extract<Stmt, { kind: "assign" }>;
        body = [...body.slice(0, idx), { kind: "return", value: s.value },
          ...body.slice(idx + 1).filter((x) => x.kind === "comment")];
        t1(losses, "pascal/result", "Result assignment lowered to return");
      }
      decls.push({ kind: "fn", name, params, ret: isFn ? ret : T.void, body, exported: true });
      continue;
    }
    if (p.is("var")) {
      const vars: { name: string; type?: Type; init?: Expr }[] = [];
      p.next(); parseVarSection(vars);
      for (const v of vars)
        pushMain(decls, { kind: "let", name: v.name, type: v.type, mutable: true, init: v.init });
      continue;
    }
    if (p.is("begin")) {
      const body = block(new Set());
      p.match(".");
      for (const s of body) pushMain(decls, s);
      continue;
    }
    const s = stmt(new Set());
    if (s) pushMain(decls, s);
    p.match(";");
  }
  const module = neutralise({ decls }, { writeln: "print", write: "print", length: "len" });
  return { module, losses };
}

function pascalEmit(module: Module) {
  module = prepModule(module);
  const losses = new Losses();
  emitGate(module, "pascal", losses, { lambda: false, map: false, struct: true, enum: true, alias: true, try: true, throw: true });
  const sigs = fnSigs(module);
  const { fns, main } = splitModule(module);
  const exprCfg = (env: Env): ExprCfg => ({
    lang: "pascal", nullLit: "nil", trueLit: "True", falseLit: "False",
    op: { "&&": "and", "||": "or", "!": "not ", "//": "div", "%": "mod", "!=": "<>" },
    comment: (t) => `{ ${t} }`,
    stringLit: (v) => `'${v.replace(/'/g, "''").replace(/\n/g, "'#10'")}'`,
    call: stdCalls({
      print: (a, self) => `WriteLn(${a.map(self).join(", ")})`,
      len: (a, self) => `Length(${self(a[0]!)})`,
      str: (a, self) => `IntToStr(${self(a[0]!)})`,
      int: (a, self) => `StrToInt(${self(a[0]!)})`,
      float: (a, self) => `StrToFloat(${self(a[0]!)})`,
    }),
    binary: (e, self) => {
      const parts = concatParts(e, env, sigs);
      if (parts) return `(${parts.map((x) =>
        isStringy(x, env, sigs) ? self(x) : `IntToStr(${self(x)})`).join(" + ")})`;
      if (e.op === "**") return `Power(${self(e.left)}, ${self(e.right)})`;
      return null;
    },
    interp: (parts, self) => `(${parts.map((x) =>
      typeof x === "string" ? `'${x.replace(/'/g, "''")}'` : `IntToStr(${self(x)})`).join(" + ")})`,
    arrayLit: (items) => `[${items.join(", ")}]`,
  });
  const stmtCfg = (env: Env): StmtCfg => {
    const expr = (e: Expr) => emitExpr(e, exprCfg(env));
    const blockOf = (b: string) => `begin\n${indent(b)}\nend`;
    return {
      expr, comment: (t) => `{ ${t} }`, semi: ";",
      mapStmts: letsToAssign,
      letDecl: (s) => `${s.name} := ${s.init ? expr(s.init) : "0"};`,
      assign: (s) => s.op === "="
        ? `${expr(s.target)} := ${expr(s.value)};`
        : `${expr(s.target)} := ${expr(s.target)} ${s.op[0]} ${expr(s.value)};`,
      returnStmt: (s) => s.value ? `Exit(${expr(s.value)});` : "Exit;",
      exprStmt: (s) => `${expr(s.expr)};`,
      ifStmt: (c, t, e, raw) => {
        if (e !== undefined && raw.else?.length === 1 && raw.else[0]!.kind === "if")
          return `if ${c} then ${blockOf(t)} else ${emitStmt(raw.else[0]!, stmtCfg(env))}`;
        return `if ${c} then ${blockOf(t)}${e !== undefined ? ` else ${blockOf(e)}` : ""}`;
      },
      whileStmt: (c, b) => `while ${c} do ${blockOf(b)}`,
      forRange: (s, b) => `for ${s.name} := ${expr(s.from)} to ${s.inclusive ? expr(s.to) : `(${expr(s.to)} - 1)`} do ${blockOf(b)}`,
      forEach: (s, b) => `for ${s.name} in ${expr(s.iter)} do ${blockOf(b)}`,
      breakKw: "Break", continueKw: "Continue",
      tryStmt: (s, body) => {
        const catches = s.catches?.length ? s.catches
          : s.catchBody ? [{ name: s.catchName, type: s.catchType, body: s.catchBody }] : [];
        // Pascal: try..except..end XOR try..finally..end; both = nest
        let core = `try\n${indent(body(s.body))}`;
        if (catches.length)
          core += `\nexcept\n${indent(catches.map((c) =>
            c.type && c.name ? `on ${c.name}: ${c.type} do ${blockOf(body(c.body))}`
            : body(c.body)).join("\n"))}`;
        core += `\nend;`;
        if (s.finallyBody)
          core = `try\n${indent(core)}\nfinally\n${indent(body(s.finallyBody))}\nend;`;
        return core;
      },
      throwStmt: (s) => `raise${s.value ? " " + expr(s.value) : ""};`,
    };
  };
  const varSection = (vars: { name: string; type: Type }[]) =>
    vars.length ? `var\n${vars.map((v) => `  ${v.name}: ${typeStr(v.type, pascalTypes)};`).join("\n")}\n` : "";
  const out: string[] = ["program Slop;", "{$mode objfpc}{$H+}", "uses SysUtils, Math;"];
  for (const d of module.decls) {
    if (d.kind === "import" && !["sysutils", "math"].includes(d.source.toLowerCase()))
      out.push(`uses ${d.source};`);
    if (d.kind === "struct")
      out.push(`type\n  ${d.name} = record\n${d.fields.map((f) => `    ${f.name}: ${typeStr(f.type, pascalTypes, T.int)};`).join("\n")}\n  end;`);
    if (d.kind === "enum")
      out.push(`type\n  ${d.name} = (${d.variants.join(", ")});`);
    if (d.kind === "alias")
      out.push(`type\n  ${d.name} = ${typeStr(d.type, pascalTypes)};`);
    if (d.kind === "const")
      out.push(`const\n  ${d.name}${d.type ? `: ${typeStr(d.type, pascalTypes)}` : ""} = ${emitExpr(d.value, exprCfg(new Map()))};`);
    if (d.kind === "comment") out.push(`{ ${d.text} }`);
    if (d.kind === "native") out.push(`{ slop T2 native ${d.lang}: ${d.source} }`);
  }
  for (const d of fns) {
    const env = bodyEnv(d.params, d.body, sigs);
    const cfg = stmtCfg(env);
    const params = d.params.map((x) =>
      `${x.name}: ${typeStr(x.type, pascalTypes, T.int)}`).join("; ");
    const ret = retType(d, sigs);
    const vars = collectVars(d.body, sigs, d.params);
    const head = ret.kind === "void"
      ? `procedure ${d.name}(${params});`
      : `function ${d.name}(${params}): ${typeStr(ret, pascalTypes)};`;
    out.push(`${head}\n${varSection(vars)}begin\n${indent(emitStmts(d.body, cfg))}\nend;`);
  }
  const mainVars = collectVars(main, sigs);
  const mainEnv = bodyEnv([], main, sigs);
  out.push(`${varSection(mainVars)}begin\n${indent(emitStmts(main, stmtCfg(mainEnv)))}\nend.`);
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}

export const pascal = definePreset({
  schema: "slop.preset/1", id: "lang/pascal", name: "Pascal",
  extensions: ["pas", "pp"],
  // FPC default: overflow wraps, / is float division, AnsiString bytes
  semantics: { intOverflow: "wrap", division: "float", truthiness: "strict-bool",
    null: "nil", string: "bytes", async: "none", memory: "manual" },
  lift: pascalLift, emit: pascalEmit,
});

// ==================================================================== Ada
const adaTypes: TypeTable = {
  int: "Integer", float: "Float", bool: "Boolean", string: "String",
  void: "void", any: "Integer",
  arrayOf: (of) => of === "Integer" ? "Slop_Int_Array"
    : of === "Float" ? "Slop_Float_Array"
    : of === "Boolean" ? "Slop_Bool_Array" : "Slop_String_Array",
  mapOf: () => "Integer",
  optionOf: (of) => of,
  namedArgs: (n) => n,
};
const adaTypeOpts = (losses: Losses): TypeParseOpts => ({
  kinds: { integer: T.int, natural: T.int, positive: T.int, float: T.float,
    boolean: T.bool, string: T.string, character: T.string,
    slop_int_array: T.array(T.int), slop_float_array: T.array(T.float),
    slop_bool_array: T.array(T.bool), slop_string_array: T.array(T.string) },
  lang: "ada", losses,
});

function adaLift(source: string) {
  const losses = new Losses();
  scanT2(source, "ada", losses, [
    [/\btask\b|\bprotected\b/i, "tasking", "tasks/protected objects are native-only"],
    [/\bgeneric\b/i, "generic", "generics are native-only in this subset"],
    [/\bgoto\b/i, "goto", "goto/labels are native-only"],
    [/\bexception\b/i, "exception", "exception handlers are native-only in this subset"],
  ]);
  if (losses.tier === "T2") return { module: { decls: [] }, losses };
  let src = commentsToSlash(source, ["--"]);
  src = src.replace(/([A-Za-z0-9_])'(Length|Image|Value|First|Last)\b/g, "$1.$2");
  const p = makeParser(src, "ada");
  for (const t of p.toks) if (t.kind === "ident") t.value = t.value.toLowerCase();
  p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    null: { kind: "null" } };
  p.opMap = { and: "&&", or: "||", mod: "%", rem: "%" };
  p.toks = mergeToks(p.toks, { "/\0=": "!=", ":\0=": ":=" });
  for (const t of p.toks) if (t.value === ":=") t.value = "=";
  // Ada array aggregate (1, 2, 3) and index xs(1): primaryHook for '(' list
  p.primaryHook = (pp) => {
    if (pp.is("(") && pp.peek(1).kind !== "ident") {
      const save = pp.pos;
      pp.next();
      const items: Expr[] = [];
      try {
        items.push(pp.parseExpr());
        if (!pp.is(",")) { pp.pos = save; return null; }
        while (pp.match(",")) items.push(pp.parseExpr());
        pp.expect(")");
        return { kind: "array", items };
      } catch { pp.pos = save; return null; }
    }
    if (pp.is("not")) {
      pp.next();
      return { kind: "unary", op: "!", expr: pp.parseUnary() };
    }
    return null;
  };
  const expr = (pp: Parser): Expr => {
    let e = pp.parseExpr();
    // Ada index xs(i) parses as call; caller fixes known arrays later.
    // 'Image / 'Length attributes: lexed as ' ident
    return e;
  };
  const STOPS = ["end", "else", "elsif", "when"];

  function block(known: Set<string>): Stmt[] {
    const body: Stmt[] = [];
    for (;;) {
      p.skipSemis();
      if (p.eof() || STOPS.includes(p.peek().value)) break;
      const s = stmt(known); if (s) body.push(s);
    }
    return body;
  }
  function stmt(known: Set<string>): Stmt | null {
    p.skipSemis();
    const t = p.peek();
    if (t.kind === "comment") { p.next(); return { kind: "comment", text: t.value }; }
    if (p.eof() || STOPS.includes(t.value)) return null;
    if (t.value === "if") {
      p.next(); const cond = expr(p); p.expect("then");
      const then = block(new Set(known));
      let els: Stmt[] | undefined;
      if (p.is("elsif")) {
        p.toks[p.pos] = { ...p.peek(), value: "if" };
        els = [stmt(known)!];
        return { kind: "if", cond, then, else: els };
      }
      if (p.match("else")) els = block(new Set(known));
      p.expect("end"); p.expect("if"); p.match(";");
      return { kind: "if", cond, then, else: els };
    }
    if (t.value === "while") {
      p.next(); const cond = expr(p); p.expect("loop");
      const body = block(new Set(known));
      p.expect("end"); p.expect("loop"); p.match(";");
      return { kind: "while", cond, body };
    }
    if (t.value === "for") {
      p.next();
      const name = p.ident();
      const isOf = p.match("of");
      if (!isOf) p.expect("in");
      if (p.match("reverse")) t2(losses, "ada/reverse", "reverse loops are native-only in this subset");
      const first = expr(p);
      if (p.is("..")) {
        p.next();
        const to = expr(p);
        p.expect("loop");
        const body = block(new Set([...known, name]));
        p.expect("end"); p.expect("loop"); p.match(";");
        return { kind: "forRange", name, from: first, to, inclusive: true, body };
      }
      p.expect("loop");
      const body = block(new Set([...known, name]));
      p.expect("end"); p.expect("loop"); p.match(";");
      // `for x of xs` arrives with first=x-of?? handled below via of check
      return { kind: "forEach", name, iter: first, body };
    }
    if (t.value === "loop") {
      p.next();
      const body = block(new Set(known));
      p.expect("end"); p.expect("loop"); p.match(";");
      return { kind: "while", cond: { kind: "bool", value: true }, body };
    }
    if (t.value === "exit") {
      p.next();
      if (p.match("when")) {
        const cond = expr(p); p.match(";");
        return { kind: "if", cond, then: [{ kind: "break" }] };
      }
      p.match(";");
      return { kind: "break" };
    }
    if (t.value === "return") {
      p.next();
      const v = p.is(";") ? undefined : expr(p);
      p.match(";");
      return { kind: "return", value: v };
    }
    if (t.value === "case") {
      p.next(); const scrut = expr(p); p.expect("is");
      const arms: CaseArm[] = [];
      for (;;) {
        p.skipSemis();
        if (p.is("end") || p.eof()) break;
        p.expect("when");
        let cond: Expr | null = null;
        if (!p.match("others")) {
          const conds: Expr[] = [];
          for (;;) {
            const lo = expr(p);
            if (p.is("..")) { p.next(); conds.push(rangeCond(scrut, lo, expr(p))); }
            else conds.push(eqCond(scrut, lo));
            if (!p.match("|")) break;
          }
          cond = orConds(conds);
        }
        if (!p.match("=>")) { p.expect("="); p.expect(">"); }
        arms.push({ cond, body: block(new Set(known)) });
      }
      p.expect("end"); p.expect("case"); p.match(";");
      t1(losses, "ada/case", "case/when lowered to if/else chain");
      const chain = caseChain(arms);
      return chain[0] ?? { kind: "comment", text: "empty case" };
    }
    if (t.value === "raise") {
      p.next();
      const v = p.is(";") ? undefined : expr(p);
      p.match(";");
      return { kind: "throw", value: v };
    }
    if (t.value === "declare") {
      t2(losses, "ada/declare", "declare blocks are native-only in this subset");
      while (!p.is("begin") && !p.eof()) p.next();
      p.next();
      const body = block(known);
      p.expect("end"); p.match(";");
      return body[0] ?? { kind: "comment", text: "slop T2 ada/declare" };
    }
    // declaration inside body: name : Type := v;
    if (t.kind === "ident" && p.peek(1).value === ":") {
      const name = p.ident(); p.expect(":");
      const isConst = p.match("constant");
      const type = parseTypeG(p, adaTypeOpts(losses));
      const init = p.match("=") ? expr(p) : undefined;
      p.match(";");
      known.add(name);
      return { kind: "let", name, type, mutable: !isConst, init };
    }
    const s = exprOrAssign(p, known, expr);
    p.match(";");
    return s;
  }
  // `for x of xs loop`: patch token stream: of -> in with marker
  // (handled by rewriting `for name of` to `for name in` and flagging via
  // a synthetic call __of(xs) is overkill; Ada range form is primary.)

  const decls: Decl[] = [];
  const parseDecls = (known: Set<string>): Stmt[] => {
    // declarations before `begin`: var/const/type/subprogram handled by caller
    const lets: Stmt[] = [];
    for (;;) {
      p.skipSemis();
      const t = p.peek();
      if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
      if (p.is("with")) {
        p.next();
        let source = p.ident();
        while (p.match(".")) source += "." + p.ident();
        p.match(";");
        if (!["ada.text_io", "ada.strings.fixed", "ada.strings"].includes(source))
          decls.push({ kind: "import", source });
        continue;
      }
      if (p.is("use")) {
        p.next();
        while (!p.is(";") && !p.eof()) p.next();
        p.match(";");
        continue;
      }
      if (p.is("type")) {
        p.next(); const name = p.ident(); p.expect("is");
        if (p.match("record")) {
          const fields: { name: string; type?: Type }[] = [];
          while (!p.is("end") && !p.eof()) {
            p.skipSemis();
            if (p.is("end")) break;
            const fname = p.ident(); p.expect(":");
            fields.push({ name: fname, type: parseTypeG(p, adaTypeOpts(losses)) });
            if (p.match("=")) expr(p);
            p.match(";");
          }
          p.expect("end"); p.match("record"); p.match(";");
          decls.push({ kind: "struct", name, fields, exported: true });
        } else if (p.is("(")) {
          p.next();
          const variants: string[] = [];
          do { variants.push(p.ident()); } while (p.match(","));
          p.expect(")"); p.match(";");
          decls.push({ kind: "enum", name, variants, exported: true });
        } else if (p.match("array")) {
          // type X is array (Natural range <>) of Integer;
          if (p.is("(")) skipBalanced(p, "(", ")");
          p.expect("of");
          const of = parseTypeG(p, adaTypeOpts(losses));
          p.match(";");
          if (!name.startsWith("slop_"))
            decls.push({ kind: "alias", name, type: T.array(of) });
        } else {
          const type = parseTypeG(p, adaTypeOpts(losses));
          p.match(";");
          decls.push({ kind: "alias", name, type });
        }
        continue;
      }
      if (p.is("subtype")) {
        p.next(); const name = p.ident(); p.expect("is");
        const type = parseTypeG(p, adaTypeOpts(losses));
        if (p.is("range")) { while (!p.is(";") && !p.eof()) p.next(); }
        p.match(";");
        decls.push({ kind: "alias", name, type });
        continue;
      }
      if (p.is("function") || p.is("procedure")) {
        const isFn = p.next().value === "function";
        const name = p.ident();
        const params = p.is("(") ? parseParamsGrouped(p, adaTypeOpts(losses)) : [];
        let ret: Type | undefined;
        if (isFn && p.match("return")) ret = parseTypeG(p, adaTypeOpts(losses));
        p.match("is");
        const innerKnown = new Set(params.map((x) => x.name));
        const innerLets = parseDecls(innerKnown);
        p.expect("begin");
        const body = block(innerKnown);
        p.expect("end");
        if (p.peek().kind === "ident") p.next();
        p.match(";");
        decls.push({ kind: "fn", name, params, ret: isFn ? ret : T.void,
          body: [...innerLets, ...body], exported: true });
        continue;
      }
      if (t.kind === "ident" && p.peek(1).value === ":") {
        const name = p.ident(); p.expect(":");
        const isConst = p.match("constant");
        const type = parseTypeG(p, adaTypeOpts(losses));
        const init = p.match("=") ? expr(p) : undefined;
        p.match(";");
        known.add(name);
        if (isConst && init && known.size === 1 && decls.length === 0) {
          // top-level constant handled by caller context; keep as let here
        }
        lets.push({ kind: "let", name, type, mutable: !isConst, init });
        continue;
      }
      break;
    }
    return lets;
  };

  // top level: with/use, then procedure Main is ... begin ... end Main;
  // or bare decls + begin. Nested subprograms land in decls via parseDecls.
  const topKnown = new Set<string>();
  const topLets = parseDecls(topKnown);
  if (p.match("begin")) {
    const body = block(topKnown);
    p.expect("end");
    if (p.peek().kind === "ident") p.next();
    p.match(";");
    for (const s of [...topLets, ...body]) pushMain(decls, s);
  } else {
    for (const s of topLets) pushMain(decls, s);
    while (!p.eof()) {
      const s = stmt(topKnown);
      if (s) pushMain(decls, s);
      p.match(";");
    }
  }
  // Put_Line -> print (unwrap Trim(Image(x)) / Image(x)); xs'Length -> len
  const fixed = JSON.parse(JSON.stringify({ decls }, (_k, v) => {
    if (v && typeof v === "object" && v.kind === "call" &&
        v.callee?.kind === "name" && ["put_line", "put"].includes(v.callee.name)) {
      let arg = v.args?.[0];
      const unwrap = (a: any): any => {
        if (a?.kind === "call" && a.callee?.kind === "name" &&
            ["trim", "image"].includes(a.callee.name)) return unwrap(a.args[0]);
        if (a?.kind === "member" && a.name === "image") return a.object;
        if (a?.kind === "call" && a.callee?.kind === "member" &&
            a.callee.name === "image") return unwrap(a.args[0]);
        return a;
      };
      arg = unwrap(arg);
      return { kind: "call", callee: { kind: "name", name: "print" }, args: arg ? [arg] : [] };
    }
    return v;
  })) as Module;
  const withIndex = fixIndexCalls(fixed, 0, "ada", losses);
  const withLen = JSON.parse(JSON.stringify(withIndex, (_k, v) =>
    v && typeof v === "object" && v.kind === "member" &&
    ["length", "Length"].includes(v.name)
      ? { kind: "call", callee: { kind: "name", name: "len" }, args: [v.object] }
      : v)) as Module;
  return { module: withLen, losses };
}

function adaEmit(module: Module) {
  module = prepModule(module);
  const losses = new Losses();
  emitGate(module, "ada", losses, { lambda: false, map: false, struct: true, enum: true,
    alias: true, continueKw: false, throw: true });
  const sigs = fnSigs(module);
  const { fns, main } = splitModule(module);
  const needsArrays = JSON.stringify(module).includes('"kind":"array"');
  const exprCfg = (env: Env): ExprCfg => ({
    lang: "ada", nullLit: "null", trueLit: "True", falseLit: "False",
    op: { "&&": "and", "||": "or", "!": "not ", "//": "/", "%": "mod", "!=": "/=" },
    comment: (t) => `-- ${t}`,
    call: (name, args, self) => {
      if (name === "print") {
        const a = args[0];
        if (!a) return "New_Line";
        const t = infer(a, env, sigs);
        if (t.kind === "string") return `Put_Line(${self(a)})`;
        if (t.kind === "float") return `Put_Line(Trim(Float'Image(${self(a)}), Ada.Strings.Left))`;
        if (t.kind === "bool") return `Put_Line(Boolean'Image(${self(a)}))`;
        return `Put_Line(Trim(Integer'Image(${self(a)}), Ada.Strings.Left))`;
      }
      if (name === "len") return `${self(args[0]!)}'Length`;
      if (name === "str") return `Trim(Integer'Image(${self(args[0]!)}), Ada.Strings.Left)`;
      if (name === "int") return `Integer'Value(${self(args[0]!)})`;
      if (name === "float") return `Float'Value(${self(args[0]!)})`;
      return null;
    },
    binary: (e, self) => {
      const parts = concatParts(e, env, sigs);
      if (parts) return `(${parts.map((x) =>
        isStringy(x, env, sigs) ? self(x)
          : `Trim(Integer'Image(${self(x)}), Ada.Strings.Left)`).join(" & ")})`;
      return null;
    },
    interp: (parts, self) => `(${parts.map((x) =>
      typeof x === "string" ? JSON.stringify(x)
        : `Trim(Integer'Image(${self(x)}), Ada.Strings.Left)`).join(" & ")})`,
    arrayLit: (items) => `(${items.join(", ")})`,
    index: (obj, idx) => `${obj}(${idx})`,
  });
  const stmtCfg = (env: Env): StmtCfg => {
    const expr = (e: Expr) => emitExpr(e, exprCfg(env));
    return {
      expr, comment: (t) => `-- ${t}`, semi: ";",
      mapStmts: letsToAssign,
      letDecl: (s) => `${s.name} := ${s.init ? expr(s.init) : "0"};`,
      assign: (s) => s.op === "="
        ? `${expr(s.target)} := ${expr(s.value)};`
        : `${expr(s.target)} := ${expr(s.target)} ${s.op[0]} ${expr(s.value)};`,
      exprStmt: (s) => `${expr(s.expr)};`,
      ifStmt: (c, t, e, raw) => {
        if (e !== undefined && raw.else?.length === 1 && raw.else[0]!.kind === "if") {
          const inner = emitStmt(raw.else[0]!, stmtCfg(env));
          return `if ${c} then\n${indent(t)}\nels${inner}`;
        }
        return `if ${c} then\n${indent(t)}${e !== undefined ? `\nelse\n${indent(e)}` : ""}\nend if;`;
      },
      whileStmt: (c, b) => `while ${c} loop\n${indent(b)}\nend loop;`,
      forRange: (s, b) => `for ${s.name} in ${expr(s.from)} .. ${s.inclusive ? expr(s.to) : `(${expr(s.to)} - 1)`} loop\n${indent(b)}\nend loop;`,
      forEach: (s, b) => `for ${s.name} of ${expr(s.iter)} loop\n${indent(b)}\nend loop;`,
      breakKw: "exit", continueKw: "null",
      throwStmt: (s) => `raise${s.value ? " " + expr(s.value) : ""};`,
    };
  };
  const declSection = (vars: { name: string; type: Type; init?: Expr }[]) =>
    vars.map((v) => {
      if (v.type.kind === "array")
        return `  ${v.name} : ${typeStr(v.type, adaTypes)} := ${v.init ? emitExpr(v.init, exprCfg(new Map())) : "(1 .. 0 => 0)"};`;
      if (v.type.kind === "string")
        return v.init
          ? `  ${v.name} : String := ${emitExpr(v.init, exprCfg(new Map()))};`
          : `  ${v.name} : String (1 .. 256);`;
      return `  ${v.name} : ${typeStr(v.type, adaTypes)};`;
    }).join("\n");
  const out: string[] = [
    "with Ada.Text_IO; use Ada.Text_IO;",
    "with Ada.Strings.Fixed; use Ada.Strings.Fixed;",
    "with Ada.Strings;",
  ];
  const inner: string[] = [];
  if (needsArrays) {
    inner.push("  type Slop_Int_Array is array (Natural range <>) of Integer;");
    inner.push("  type Slop_Float_Array is array (Natural range <>) of Float;");
    inner.push("  type Slop_Bool_Array is array (Natural range <>) of Boolean;");
    inner.push("  type Slop_String_Array is array (Natural range <>) of String;");
    t1(losses, "ada/array-type", "arrays emitted via Slop_*_Array unconstrained types");
  }
  for (const d of module.decls) {
    if (d.kind === "import") inner.push(`  -- with ${d.source}; (import)`);
    if (d.kind === "struct")
      inner.push(`  type ${d.name} is record\n${d.fields.map((f) => `    ${f.name} : ${typeStr(f.type, adaTypes, T.int)};`).join("\n")}\n  end record;`);
    if (d.kind === "enum")
      inner.push(`  type ${d.name} is (${d.variants.join(", ")});`);
    if (d.kind === "alias")
      inner.push(`  subtype ${d.name} is ${typeStr(d.type, adaTypes)};`);
    if (d.kind === "const")
      inner.push(`  ${d.name} : constant ${typeStr(d.type ?? infer(d.value, new Map(), sigs), adaTypes)} := ${emitExpr(d.value, exprCfg(new Map()))};`);
    if (d.kind === "comment") inner.push(`  -- ${d.text}`);
    if (d.kind === "native") inner.push(`  -- slop T2 native ${d.lang}: ${d.source}`);
  }
  for (const d of fns) {
    const env = bodyEnv(d.params, d.body, sigs);
    const cfg = stmtCfg(env);
    const params = d.params.map((x) =>
      `${x.name} : ${typeStr(x.type, adaTypes, T.int)}`).join("; ");
    const ret = retType(d, sigs);
    const vars = collectVars(d.body, sigs, d.params);
    const head = ret.kind === "void"
      ? `procedure ${d.name}${params ? ` (${params})` : ""} is`
      : `function ${d.name} (${params}) return ${typeStr(ret, adaTypes)} is`;
    inner.push(`  ${head}\n${vars.length ? declSection(vars) + "\n" : ""}  begin\n${indent(emitStmts(d.body, cfg), 2)}\n  end ${d.name};`);
  }
  const mainVars = collectVars(main, sigs);
  const mainEnv = bodyEnv([], main, sigs);
  out.push(`procedure Main is\n${[...inner, declSection(mainVars)].filter(Boolean).join("\n")}\nbegin\n${indent(emitStmts(main, stmtCfg(mainEnv)))}\nend Main;`);
  return { code: out.filter(Boolean).join("\n") + "\n", losses };
}

export const ada = definePreset({
  schema: "slop.preset/1", id: "lang/ada", name: "Ada", extensions: ["adb", "ads"],
  // constraint checks panic; tasking ~ coroutine; manual memory
  semantics: { intOverflow: "panic", division: "trunc", truthiness: "strict-bool",
    null: "null", string: "bytes", async: "coroutine", memory: "manual" },
  lift: adaLift, emit: adaEmit,
});

// ================================================================ Fortran
const fortranTypes: TypeTable = {
  int: "integer", float: "real(kind=8)", bool: "logical",
  string: "character(len=:), allocatable", void: "void", any: "integer",
  arrayOf: (of) => of,
  mapOf: () => "integer",
  optionOf: (of) => of,
  namedArgs: (n) => n,
};
function fortranDeclType(t: Type): string {
  if (t.kind === "array") return `${fortranDeclType(t.of)}, allocatable`;
  if (t.kind === "string") return "character(len=:), allocatable";
  return typeStr(t, fortranTypes);
}
const fortranTypeOpts = (losses: Losses): TypeParseOpts => ({
  kinds: { integer: T.int, real: T.float, logical: T.bool, character: T.string,
    complex: T.float },
  lang: "fortran", losses,
});

function fortranLift(source: string) {
  const losses = new Losses();
  scanT2(source, "fortran", losses, [
    [/\bgoto\b/i, "goto", "goto/labels are native-only"],
    [/\bcommon\b/i, "common", "COMMON blocks are native-only"],
    [/\bpointer\b|\btarget\b/i, "pointer", "pointers are native-only in this subset"],
  ]);
  if (losses.tier === "T2") return { module: { decls: [] }, losses };
  let src = source;
  // .true. .false. .and. .or. .not. .eq. ... (before ! comments, so the
  // // concat rewrite cannot mangle comment markers)
  src = mapCode(src, (code) => code
    .replace(/\.true\./gi, "true").replace(/\.false\./gi, "false")
    .replace(/\.and\./gi, " && ").replace(/\.or\./gi, " || ")
    .replace(/\.not\./gi, " ! ")
    .replace(/\.eq\./gi, " == ").replace(/\.ne\./gi, " != ")
    .replace(/\.le\./gi, " <= ").replace(/\.ge\./gi, " >= ")
    .replace(/\.lt\./gi, " < ").replace(/\.gt\./gi, " > ")
    .replace(/\/\//g, " + ") // string concat
    .replace(/&[ \t]*\n/g, "\n")); // line continuation
  src = commentsToSlash(src, ["!"]);
  const p = makeParser(src, "fortran");
  for (const t of p.toks) if (t.kind === "ident") t.value = t.value.toLowerCase();
  p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false } };
  p.toks = mergeToks(p.toks, { "/\0=": "!=" });
  // array constructor [1, 2] / (/ 1, 2 /) : [/ lexes as [ /
  const expr = (pp: Parser) => pp.parseExpr();
  const STOPS = ["end", "else", "case"];

  function block(known: Set<string>): Stmt[] {
    const body: Stmt[] = [];
    for (;;) {
      p.skipSemis();
      if (p.eof() || STOPS.includes(p.peek().value)) break;
      const s = stmt(known); if (s) body.push(s);
    }
    return body;
  }
  function stmt(known: Set<string>): Stmt | null {
    p.skipSemis();
    const t = p.peek();
    if (t.kind === "comment") { p.next(); return { kind: "comment", text: t.value }; }
    if (p.eof() || STOPS.includes(t.value)) return null;
    if (t.value === "if") {
      p.next(); p.expect("(");
      const cond = expr(p); p.expect(")");
      if (p.match("then")) {
        const then = block(new Set(known));
        let els: Stmt[] | undefined;
        if (p.is("else")) {
          p.next();
          if (p.is("if")) {
            els = [stmt(known)!];
            return { kind: "if", cond, then, else: els };
          }
          p.match("then");
          els = block(new Set(known));
        }
        p.expect("end"); p.expect("if");
        return { kind: "if", cond, then, else: els };
      }
      // single-line if (cond) stmt
      const inner = stmt(known);
      return { kind: "if", cond, then: inner ? [inner] : [] };
    }
    if (t.value === "do") {
      p.next();
      if (p.match("while")) {
        p.expect("("); const cond = expr(p); p.expect(")");
        const body = block(new Set(known));
        p.expect("end"); p.expect("do");
        return { kind: "while", cond, body };
      }
      if (p.peek().kind === "ident" && p.peek(1).value === "=") {
        const name = p.ident(); p.expect("=");
        const from = expr(p); p.expect(",");
        const to = expr(p);
        let step: Expr | undefined;
        if (p.match(",")) step = expr(p);
        const body = block(new Set([...known, name]));
        p.expect("end"); p.expect("do");
        if (step && !(step.kind === "int" && step.value === 1))
          t2(losses, "fortran/do-step", "do loop step other than 1 is native-only in this subset");
        return { kind: "forRange", name, from, to, inclusive: true, body };
      }
      const body = block(new Set(known));
      p.expect("end"); p.expect("do");
      return { kind: "while", cond: { kind: "bool", value: true }, body };
    }
    if (t.value === "select") {
      p.next();
      if (!p.match("case")) {
        t2(losses, "fortran/select-type", "select type/rank is native-only in this subset");
        while (!p.is("end") && !p.eof()) p.next();
        p.expect("end"); p.expect("select");
        return { kind: "native", source: "select type", lang: "fortran" };
      }
      p.expect("("); const scrut = expr(p); p.expect(")");
      const arms: CaseArm[] = [];
      for (;;) {
        p.skipSemis();
        if (p.is("end") || p.eof()) break;
        p.expect("case");
        let cond: Expr | null = null;
        if (!p.match("default")) {
          p.expect("(");
          const conds: Expr[] = [];
          for (;;) {
            if (p.match(":")) { // case (:hi)
              conds.push({ kind: "binary", op: "<=", left: scrut, right: expr(p) });
            } else {
              const lo = expr(p);
              if (p.match(":")) {
                conds.push(p.is(")") || p.is(",")
                  ? { kind: "binary", op: ">=", left: scrut, right: lo }
                  : rangeCond(scrut, lo, expr(p)));
              } else conds.push(eqCond(scrut, lo));
            }
            if (!p.match(",")) break;
          }
          p.expect(")");
          cond = orConds(conds);
        }
        arms.push({ cond, body: block(new Set(known)) });
      }
      p.expect("end"); p.expect("select");
      t1(losses, "fortran/select-case", "select case lowered to if/else chain");
      const chain = caseChain(arms);
      return chain[0] ?? { kind: "comment", text: "empty select case" };
    }
    if (t.value === "exit") { p.next(); return { kind: "break" }; }
    if (t.value === "cycle") { p.next(); return { kind: "continue" }; }
    if (t.value === "return") { p.next(); return { kind: "return" }; }
    if (t.value === "print") {
      p.next();
      if (p.match("*")) p.match(",");
      else if (p.is("(")) skipBalanced(p, "(", ")");
      const args: Expr[] = [];
      if (!STOPS.includes(p.peek().value) && !p.eof() && p.peek().value !== ";") {
        args.push(expr(p));
        while (p.match(",")) args.push(expr(p));
      }
      return { kind: "expr", expr: { kind: "call",
        callee: { kind: "name", name: "print" }, args } };
    }
    if (t.value === "write") {
      p.next();
      if (p.is("(")) skipBalanced(p, "(", ")");
      const args: Expr[] = [expr(p)];
      while (p.match(",")) args.push(expr(p));
      t1(losses, "fortran/write", "formatted write lowered to print; format dropped");
      return { kind: "expr", expr: { kind: "call",
        callee: { kind: "name", name: "print" }, args } };
    }
    if (t.value === "call") {
      p.next();
      const e = expr(p);
      return { kind: "expr", expr: e };
    }
    if (["integer", "real", "logical", "character", "type"].includes(t.value) &&
        (p.peek(1).value === "::" || p.peek(1).value === "(" || p.peek(1).value === ",")) {
      // declaration inside body
      const decls = parseDecl();
      for (const d of decls) known.add(d.name);
      return decls[0]
        ? { kind: "let", name: decls[0].name, type: decls[0].type, mutable: true, init: decls[0].init }
        : null;
    }
    const s = exprOrAssign(p, known, expr);
    return s;
  }

  function parseDecl(): { name: string; type: Type; init?: Expr; isConst?: boolean }[] {
    // integer :: x, y = 1 / integer, allocatable :: xs(:) / character(len=:) :: s
    let base: Type;
    if (p.is("type")) {
      p.next(); p.expect("(");
      base = T.named(p.ident()); p.expect(")");
    } else {
      const kw = p.next().value;
      base = fortranTypeOpts(losses).kinds[kw] ?? T.int;
      if (p.is("(")) skipBalanced(p, "(", ")"); // kind/len params
    }
    let isArray = false, isConst = false;
    while (p.match(",")) {
      const attr = p.ident();
      if (attr === "allocatable" || attr === "dimension") isArray = true;
      if (attr === "parameter") isConst = true;
      if (p.is("(")) skipBalanced(p, "(", ")");
    }
    p.expect("::");
    const out: { name: string; type: Type; init?: Expr; isConst?: boolean }[] = [];
    for (;;) {
      const name = p.ident();
      let type = base;
      if (p.is("(")) { // xs(:) / xs(10)
        skipBalanced(p, "(", ")");
        type = T.array(base);
      } else if (isArray && base.kind !== "string") type = T.array(base);
      const init = p.match("=") ? expr(p) : undefined;
      out.push({ name, type, init, isConst });
      if (!p.match(",")) break;
    }
    return out;
  }

  const decls: Decl[] = [];
  const parseUnit = (isMain: boolean) => {
    // after program/module/subroutine/function header handled by caller;
    // here: declarations, [contains + internal procs], body, end
    const known = new Set<string>();
    const lets: Stmt[] = [];
    let sawContains = false;
    for (;;) {
      p.skipSemis();
      const t = p.peek();
      if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
      if (p.is("implicit")) { p.next(); p.ident(); continue; }
      if (p.is("use")) {
        p.next();
        const source = p.ident();
        if (p.is(",")) { while (!p.eof() && p.peek().span.line === t.span.line) p.next(); }
        decls.push({ kind: "import", source });
        continue;
      }
      if (p.is("contains")) { p.next(); sawContains = true; break; }
      if (p.is("type") && p.peek(1).value === "::") {
        p.next(); p.expect("::");
        const name = p.ident();
        const fields: { name: string; type?: Type }[] = [];
        while (!p.is("end") && !p.eof()) {
          p.skipSemis();
          if (p.is("end")) break;
          for (const d of parseDecl()) fields.push({ name: d.name, type: d.type });
        }
        p.expect("end"); p.expect("type");
        if (p.peek().kind === "ident") p.next();
        decls.push({ kind: "struct", name, fields, exported: true });
        continue;
      }
      if (p.is("enum")) {
        p.next();
        if (p.match(",")) { p.ident(); if (p.is("(")) skipBalanced(p, "(", ")"); }
        const variants: string[] = [];
        while (!p.is("end") && !p.eof()) {
          p.skipSemis();
          if (p.is("enumerator")) {
            p.next(); p.expect("::");
            do { variants.push(p.ident()); if (p.match("=")) expr(p); } while (p.match(","));
          } else if (!p.is("end")) p.next();
        }
        p.expect("end"); p.expect("enum");
        decls.push({ kind: "enum", name: "SlopEnum", variants, exported: true });
        t1(losses, "fortran/enum", "Fortran enum has no name; emitted as SlopEnum");
        continue;
      }
      if (["integer", "real", "logical", "character"].includes(t.value) &&
          ["::", "(", ","].includes(p.peek(1).value)) {
        for (const d of parseDecl()) {
          known.add(d.name);
          if (d.isConst && d.init)
            decls.push({ kind: "const", name: d.name, type: d.type, value: d.init, exported: true });
          else
            lets.push({ kind: "let", name: d.name, type: d.type, mutable: true, init: d.init });
        }
        continue;
      }
      break;
    }
    if (sawContains) {
      // internal procedures until end program/module
      while (!p.eof() && !p.is("end")) {
        p.skipSemis();
        if (p.is("end")) break;
        parseProc();
      }
      p.expect("end");
      if (p.peek().kind === "ident") p.next();
      if (p.peek().kind === "ident") p.next();
      return { lets, body: [] as Stmt[] };
    }
    if (isMain) {
      const body = block(known);
      p.expect("end");
      if (p.peek().kind === "ident") p.next();
      if (p.peek().kind === "ident") p.next();
      return { lets, body };
    }
    return { lets, body: [] as Stmt[] };
  };

  function parseProc() {
    p.skipSemis();
    let retType: Type | undefined;
    if (["integer", "real", "logical", "character"].includes(p.peek().value) &&
        p.peek(1).value === "function") {
      retType = fortranTypeOpts(losses).kinds[p.next().value];
    }
    const isFn = p.match("function");
    if (!isFn) p.expect("subroutine");
    const name = p.ident();
    const paramNames: string[] = [];
    if (p.match("(")) {
      if (!p.is(")")) {
        do { paramNames.push(p.ident()); } while (p.match(","));
      }
      p.expect(")");
    }
    let resultName = name;
    if (p.match("result")) {
      p.expect("("); resultName = p.ident(); p.expect(")");
    }
    const { lets, body } = parseUnitBody(paramNames);
    const params: Param[] = paramNames.map((n) => {
      const decl = lets.find((l) => l.kind === "let" && l.name === n) as
        Extract<Stmt, { kind: "let" }> | undefined;
      return { name: n, type: decl?.type };
    });
    const localLets = lets.filter((l) => !(l.kind === "let" && paramNames.includes(l.name)));
    let fullBody = [...localLets, ...body];
    // result var assignment -> return
    const idx = [...fullBody].reverse().findIndex((s) =>
      s.kind === "assign" && s.target.kind === "name" && s.target.name === resultName);
    if (idx >= 0 && isFn) {
      const i = fullBody.length - 1 - idx;
      const s = fullBody[i] as Extract<Stmt, { kind: "assign" }>;
      fullBody = [...fullBody.slice(0, i), { kind: "return", value: s.value },
        ...fullBody.slice(i + 1).filter((x) => x.kind === "comment")];
      t1(losses, "fortran/result", "result variable assignment lowered to return");
    }
    decls.push({ kind: "fn", name, params, ret: isFn ? retType : T.void,
      body: fullBody, exported: true });
  }
  function parseUnitBody(paramNames: string[] = []): { lets: Stmt[]; body: Stmt[] } {
    const known = new Set(paramNames);
    const lets: Stmt[] = [];
    for (;;) {
      p.skipSemis();
      const t = p.peek();
      if (t.kind === "comment") { p.next(); continue; }
      if (p.is("implicit")) { p.next(); p.ident(); continue; }
      if (p.is("use")) {
        p.next(); decls.push({ kind: "import", source: p.ident() });
        continue;
      }
      if (["integer", "real", "logical", "character"].includes(t.value) &&
          ["::", "(", ","].includes(p.peek(1).value)) {
        for (const d of parseDecl()) {
          known.add(d.name);
          lets.push({ kind: "let", name: d.name, type: d.type, mutable: true, init: d.init });
        }
        continue;
      }
      break;
    }
    const body = block(known);
    p.expect("end");
    if (p.peek().kind === "ident") p.next(); // function/subroutine
    if (p.peek().kind === "ident") p.next(); // name
    return { lets, body };
  }

  while (!p.eof()) {
    p.skipSemis();
    if (p.eof()) break;
    const t = p.peek();
    if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
    if (p.is("program")) {
      p.next(); p.ident();
      // declarations + body, but contains puts fns after body in our emit;
      // Fortran order is decls, body, contains, fns. Parse manually:
      const known = new Set<string>();
      const lets: Stmt[] = [];
      for (;;) {
        p.skipSemis();
        const tt = p.peek();
        if (tt.kind === "comment") { p.next(); decls.push({ kind: "comment", text: tt.value }); continue; }
        if (p.is("implicit")) { p.next(); p.ident(); continue; }
        if (p.is("use")) { p.next(); decls.push({ kind: "import", source: p.ident() }); continue; }
        if (["integer", "real", "logical", "character"].includes(tt.value) &&
            ["::", "(", ","].includes(p.peek(1).value)) {
          for (const d of parseDecl()) {
            known.add(d.name);
            if (d.isConst && d.init)
              decls.push({ kind: "const", name: d.name, type: d.type, value: d.init, exported: true });
            else lets.push({ kind: "let", name: d.name, type: d.type, mutable: true, init: d.init });
          }
          continue;
        }
        if (p.is("type") && p.peek(1).value === "::") {
          // reuse parseUnit type handling by delegating: inline copy
          p.next(); p.expect("::");
          const name = p.ident();
          const fields: { name: string; type?: Type }[] = [];
          while (!p.is("end") && !p.eof()) {
            p.skipSemis();
            if (p.is("end")) break;
            for (const d of parseDecl()) fields.push({ name: d.name, type: d.type });
          }
          p.expect("end"); p.expect("type");
          if (p.peek().kind === "ident") p.next();
          decls.push({ kind: "struct", name, fields, exported: true });
          continue;
        }
        break;
      }
      const body: Stmt[] = [];
      while (!p.eof() && !p.is("contains") && !p.is("end")) {
        const s = stmt(known);
        if (s) body.push(s);
        p.skipSemis();
      }
      for (const s of [...lets, ...body]) pushMain(decls, s);
      if (p.match("contains")) {
        while (!p.eof() && !p.is("end")) { p.skipSemis(); if (!p.is("end")) parseProc(); }
      }
      p.expect("end");
      if (p.peek().kind === "ident") p.next();
      if (p.peek().kind === "ident") p.next();
      continue;
    }
    if (p.is("module")) {
      p.next(); p.ident();
      const { lets } = parseUnit(false);
      for (const s of lets) pushMain(decls, s);
      continue;
    }
    if (p.is("function") || p.is("subroutine") ||
        (["integer", "real", "logical", "character"].includes(t.value) &&
         p.peek(1).value === "function")) {
      parseProc();
      continue;
    }
    const s = stmt(new Set());
    if (s) pushMain(decls, s);
  }
  const module = neutralise({ decls }, { size: "len" });
  return { module: fixIndexCalls(module, 1, "fortran", losses), losses };
}

function fortranEmit(module: Module) {
  module = prepModule(module);
  const losses = new Losses();
  emitGate(module, "fortran", losses, { lambda: false, map: false, struct: true, enum: true, alias: false });
  const sigs = fnSigs(module);
  const { fns, main } = splitModule(module);
  const exprCfg = (env: Env): ExprCfg => ({
    lang: "fortran", nullLit: "0", trueLit: ".true.", falseLit: ".false.",
    op: { "&&": ".and.", "||": ".or.", "!": ".not. ", "//": "/", "!=": "/=" },
    comment: (t) => `! ${t}`,
    call: (name, args, self) => {
      if (name === "print") {
        const a = args[0];
        if (!a) return "print *";
        const parts = a.kind === "interp" ? a.parts : concatParts(a, env, sigs);
        if (parts) {
          const specs: string[] = [];
          const vals: string[] = [];
          for (const part of parts) {
            if (typeof part === "string") {
              if (part) { specs.push("A"); vals.push(JSON.stringify(part)); }
            } else {
              const pt = infer(part, env, sigs);
              specs.push(pt.kind === "string" ? "A" : pt.kind === "float" ? "G0" : "I0");
              vals.push(self(part));
            }
          }
          return `write(*, '(${specs.join(",")})') ${vals.join(", ")}`;
        }
        const t = infer(a, env, sigs);
        if (t.kind === "string") return `write(*, '(A)') ${self(a)}`;
        if (t.kind === "float") return `write(*, '(G0)') ${self(a)}`;
        if (t.kind === "bool") return `write(*, '(L1)') ${self(a)}`;
        return `write(*, '(I0)') ${self(a)}`;
      }
      if (name === "len") return `size(${self(args[0]!)})`;
      if (name === "str") {
        t1(losses, "fortran/str", "str() emitted via internal write helper shape");
        return `trim(adjustl(${self(args[0]!)}))`;
      }
      if (name === "int") return `int(${self(args[0]!)})`;
      if (name === "float") return `real(${self(args[0]!)}, kind=8)`;
      return null;
    },
    binary: (e, self) => {
      const parts = concatParts(e, env, sigs);
      if (parts) return `(${parts.map((x) => self(x)).join(" // ")})`;
      return null;
    },
    interp: (parts, self) => `(${parts.map((x) =>
      typeof x === "string" ? JSON.stringify(x) : self(x)).join(" // ")})`,
    arrayLit: (items) => `[${items.join(", ")}]`,
    index: (obj, idx) => `${obj}(${idx} + 1)`,
    unary: (op, inner) => op === ".not. " ? `.not. ${inner}` : `${op}${inner}`,
  });
  const stmtCfg = (env: Env): StmtCfg => {
    const expr = (e: Expr) => emitExpr(e, exprCfg(env));
    return {
      expr, comment: (t) => `! ${t}`,
      mapStmts: letsToAssign,
      letDecl: (s) => `${s.name} = ${s.init ? expr(s.init) : "0"}`,
      assign: (s) => s.op === "="
        ? `${expr(s.target)} = ${expr(s.value)}`
        : `${expr(s.target)} = ${expr(s.target)} ${s.op[0]} ${expr(s.value)}`,
      returnStmt: (s) => s.value ? `slop_result = ${expr(s.value)}\nreturn` : "return",
      exprStmt: (s) => expr(s.expr),
      ifStmt: (c, t, e, raw) => {
        if (e !== undefined && raw.else?.length === 1 && raw.else[0]!.kind === "if") {
          const inner = emitStmt(raw.else[0]!, stmtCfg(env));
          return `if (${c}) then\n${indent(t)}\nelse ${inner}`;
        }
        return `if (${c}) then\n${indent(t)}${e !== undefined ? `\nelse\n${indent(e)}` : ""}\nend if`;
      },
      whileStmt: (c, b) => `do while (${c})\n${indent(b)}\nend do`,
      forRange: (s, b) => `do ${s.name} = ${expr(s.from)}, ${s.inclusive ? expr(s.to) : `(${expr(s.to)} - 1)`}\n${indent(b)}\nend do`,
      forEach: (s, b) => {
        t1(losses, "fortran/foreach", "forEach emitted as index loop over size()");
        return `do slop_i = 1, size(${expr(s.iter)})\n${indent(`${s.name} = ${expr(s.iter)}(slop_i)\n${b}`)}\nend do`;
      },
      breakKw: "exit", continueKw: "cycle",
    };
  };
  const declLines = (vars: { name: string; type: Type }[], intent?: string) =>
    vars.map((v) => {
      const dim = v.type.kind === "array" ? "(:)" : "";
      return `  ${fortranDeclType(v.type)}${intent ? `, intent(${intent})` : ""} :: ${v.name}${dim}`;
    }).join("\n");
  const out: string[] = [];
  const hasMain = main.length > 0;
  out.push(hasMain ? "program slop" : "module slop");
  out.push("  implicit none");
  for (const d of module.decls) {
    if (d.kind === "import") out.push(`  use ${d.source}`);
    if (d.kind === "struct")
      out.push(`  type :: ${d.name}\n${d.fields.map((f) => `    ${fortranDeclType(f.type ?? T.int)} :: ${f.name}`).join("\n")}\n  end type ${d.name}`);
    if (d.kind === "enum")
      out.push(`  enum, bind(c)\n    enumerator :: ${d.variants.join(", ")}\n  end enum`);
    if (d.kind === "const")
      out.push(`  ${fortranDeclType(d.type ?? infer(d.value, new Map(), sigs))}, parameter :: ${d.name} = ${emitExpr(d.value, exprCfg(new Map()))}`);
    if (d.kind === "comment") out.push(`  ! ${d.text}`);
    if (d.kind === "native") out.push(`  ! slop T2 native ${d.lang}: ${d.source}`);
  }
  if (hasMain) {
    const vars = collectVars(main, sigs);
    const env = bodyEnv([], main, sigs);
    // forEach helper var
    const extra = JSON.stringify(main).includes('"forEach"')
      ? [{ name: "slop_i", type: T.int }] : [];
    if (vars.length || extra.length) out.push(declLines([...vars, ...extra]));
    out.push(indent(emitStmts(main, stmtCfg(env))));
  }
  if (fns.length) {
    out.push("contains");
    for (const d of fns) {
      const env = bodyEnv(d.params, d.body, sigs);
      const cfg = stmtCfg(env);
      const ret = retType(d, sigs);
      const vars = collectVars(d.body, sigs, d.params);
      const paramDecls = d.params.map((x) => ({
        name: x.name, type: x.type ?? T.int,
      }));
      const extra = JSON.stringify(d.body).includes('"forEach"')
        ? [{ name: "slop_i", type: T.int }] : [];
      const head = ret.kind === "void"
        ? `  subroutine ${d.name}(${d.params.map((x) => x.name).join(", ")})`
        : `  function ${d.name}(${d.params.map((x) => x.name).join(", ")}) result(slop_result)`;
      const lines = [head, "    implicit none"];
      if (paramDecls.length) lines.push(declLines(paramDecls, "in").replace(/^/gm, "  "));
      if (ret.kind !== "void")
        lines.push(`    ${fortranDeclType(ret)} :: slop_result`);
      if (vars.length || extra.length)
        lines.push(declLines([...vars, ...extra]).replace(/^/gm, "  "));
      lines.push(indent(emitStmts(d.body, cfg), 2));
      lines.push(ret.kind === "void" ? `  end subroutine ${d.name}` : `  end function ${d.name}`);
      out.push(lines.join("\n"));
    }
  }
  out.push(hasMain ? "end program slop" : "end module slop");
  return { code: out.filter(Boolean).join("\n") + "\n", losses };
}

export const fortran = definePreset({
  schema: "slop.preset/1", id: "lang/fortran", name: "Fortran",
  extensions: ["f90", "f95", "f03", "f08", "f"],
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "none", string: "bytes", async: "none", memory: "manual" },
  lift: fortranLift, emit: fortranEmit,
});

// ===================================================================== VB
const vbTypes: TypeTable = {
  int: "Integer", float: "Double", bool: "Boolean", string: "String",
  void: "void", any: "Object",
  arrayOf: (of) => `${of}()`,
  mapOf: (k, v) => `Dictionary(Of ${k}, ${v})`,
  optionOf: (of) => `${of}?`,
  namedArgs: (n, a) => `${n}(Of ${a.join(", ")})`,
};
const vbTypeOpts = (losses: Losses): TypeParseOpts => ({
  kinds: typeKinds(vbTypes, { Long: T.int, Single: T.float, Decimal: T.float }),
  lang: "vb", losses, mapNames: ["Dictionary"], suffixArray: true,
});

function vbLift(source: string) {
  const losses = new Losses();
  scanT2(source, "vb", losses, [
    [/\bGoTo\b|\bOn\s+Error\b/i, "goto", "GoTo/On Error are native-only"],
    [/\bWith\b[\s\S]*?\bEnd\s+With\b/i, "with", "With blocks are native-only in this subset"],
    [/\bFrom\s+\w+\s+In\b/i, "linq", "LINQ queries are native-only"],
  ]);
  if (losses.tier === "T2") return { module: { decls: [] }, losses };
  let src = commentsToSlash(source, ["'"]);
  src = mapStrings(src, (content, q, prefix) =>
    q === '"' && prefix === "$" && content.includes("{")
      ? "\b`" + content.replace(/\{/g, "${") + "`" : null);
  const p = makeParser(src, "vb");
  p.keywords = { True: { kind: "bool", value: true }, False: { kind: "bool", value: false },
    Nothing: { kind: "null" } };
  p.opMap = { AndAlso: "&&", OrElse: "||", And: "&&", Or: "||", Mod: "%", "^": "**" };
  p.toks = mergeToks(p.toks, { "<\0>": "!=" });
  // & concat -> + (T1); unary Not handled in primaryHook
  let concatNoted = false;
  for (const t of p.toks) if (t.value === "&") {
    if (!concatNoted) { concatNoted = true; t1(losses, "vb/concat", "& concat lowered to +"); }
    t.value = "+";
  }
  p.primaryHook = (pp) => {
    if (pp.is("Not")) {
      pp.next();
      return { kind: "unary", op: "!", expr: pp.parseUnary() };
    }
    if (pp.is("{")) { // array {1, 2} or dictionary {{"a", 1}}
      pp.next();
      if (pp.is("}")) { pp.next(); return { kind: "array", items: [] }; }
      if (pp.is("{")) {
        const entries: { key: Expr; value: Expr }[] = [];
        while (pp.is("{")) {
          pp.next();
          const key = pp.parseExpr(); pp.expect(",");
          const value = pp.parseExpr(); pp.expect("}");
          entries.push({ key, value });
          if (!pp.match(",")) break;
        }
        pp.expect("}");
        return { kind: "map", entries };
      }
      const items = [pp.parseExpr()];
      while (pp.match(",")) items.push(pp.parseExpr());
      pp.expect("}");
      return { kind: "array", items };
    }
    if (pp.is("New") && pp.peek(1).value === "Dictionary") {
      pp.next(); pp.next();
      if (pp.is("(")) skipBalanced(pp, "(", ")");
      if (pp.match("From")) return pp.parsePrimary();
      return { kind: "map", entries: [] };
    }
    if (pp.is("Function") && pp.peek(1).value === "(") { // lambda Function(x) x * 2
      pp.next();
      const params = parseParamsG(pp, "bare", vbTypeOpts(losses));
      const body = pp.parseExpr();
      return { kind: "lambda", params, body };
    }
    return null;
  };
  const expr = (pp: Parser) => pp.parseExpr();
  const STOPS = ["End", "Else", "ElseIf", "Next", "Loop", "Case", "Catch", "Finally"];

  function block(known: Set<string>): Stmt[] {
    const body: Stmt[] = [];
    for (;;) {
      p.skipSemis();
      if (p.eof() || STOPS.includes(p.peek().value)) break;
      const s = stmt(known); if (s) body.push(s);
    }
    return body;
  }
  function endBlock(kw: string) {
    p.expect("End"); p.expect(kw);
  }
  function stmt(known: Set<string>): Stmt | null {
    p.skipSemis();
    const t = p.peek();
    if (t.kind === "comment") { p.next(); return { kind: "comment", text: t.value }; }
    if (p.eof() || STOPS.includes(t.value)) return null;
    if (t.value === "If") {
      p.next(); const cond = expr(p); p.expect("Then");
      const then = block(new Set(known));
      let els: Stmt[] | undefined;
      if (p.is("ElseIf")) {
        p.toks[p.pos] = { ...p.peek(), value: "If" };
        els = [stmt(known)!];
        return { kind: "if", cond, then, else: els };
      }
      if (p.match("Else")) els = block(new Set(known));
      endBlock("If");
      return { kind: "if", cond, then, else: els };
    }
    if (t.value === "While") {
      p.next(); const cond = expr(p);
      const body = block(new Set(known));
      endBlock("While");
      return { kind: "while", cond, body };
    }
    if (t.value === "Do") {
      p.next();
      if (p.match("While")) {
        const cond = expr(p);
        const body = block(new Set(known));
        p.expect("Loop");
        return { kind: "while", cond, body };
      }
      const body = block(new Set(known));
      p.expect("Loop");
      return { kind: "while", cond: { kind: "bool", value: true }, body };
    }
    if (t.value === "For") {
      p.next();
      if (p.match("Each")) {
        const name = p.ident();
        if (p.match("As")) parseTypeG(p, vbTypeOpts(losses));
        p.expect("In");
        const iter = expr(p);
        const body = block(new Set([...known, name]));
        p.expect("Next");
        if (p.peek().kind === "ident") p.next();
        return { kind: "forEach", name, iter, body };
      }
      const name = p.ident();
      if (p.match("As")) parseTypeG(p, vbTypeOpts(losses));
      p.expect("=");
      const from = expr(p);
      p.expect("To");
      const to = expr(p);
      if (p.match("Step")) {
        const step = expr(p);
        if (!(step.kind === "int" && step.value === 1))
          t2(losses, "vb/for-step", "For Step other than 1 is native-only in this subset");
      }
      const body = block(new Set([...known, name]));
      p.expect("Next");
      if (p.peek().kind === "ident") p.next();
      return { kind: "forRange", name, from, to, inclusive: true, body };
    }
    if (t.value === "Select") {
      p.next(); p.expect("Case");
      const scrut = expr(p);
      const arms: CaseArm[] = [];
      for (;;) {
        p.skipSemis();
        if (p.is("End") || p.eof()) break;
        p.expect("Case");
        let cond: Expr | null = null;
        if (!p.match("Else")) {
          const conds: Expr[] = [];
          for (;;) {
            if (p.match("Is")) {
              const op = p.next().value;
              conds.push({ kind: "binary", op, left: scrut, right: expr(p) });
            } else {
              const lo = expr(p);
              if (p.match("To")) conds.push(rangeCond(scrut, lo, expr(p)));
              else conds.push(eqCond(scrut, lo));
            }
            if (!p.match(",")) break;
          }
          cond = orConds(conds);
        }
        arms.push({ cond, body: block(new Set(known)) });
      }
      endBlock("Select");
      t1(losses, "vb/select-case", "Select Case lowered to if/else chain");
      const chain = caseChain(arms);
      return chain[0] ?? { kind: "comment", text: "empty Select Case" };
    }
    if (t.value === "Try") {
      p.next();
      const body = block(new Set(known));
      const catches: { name?: string; type?: string; body: Stmt[] }[] = [];
      let finallyBody: Stmt[] | undefined;
      for (;;) {
        p.skipSemis();
        if (p.match("Catch")) {
          let cname: string | undefined, ctype: string | undefined;
          if (p.peek().kind === "ident" && !STOPS.includes(p.peek().value)) {
            cname = p.ident();
            if (p.match("As")) ctype = p.ident();
          }
          if (p.match("When")) {
            t2(losses, "vb/catch-when", "Catch When filter is native-only in this subset");
            expr(p);
          }
          catches.push({ name: cname, type: ctype, body: block(new Set(known)) });
          continue;
        }
        if (p.match("Finally")) { finallyBody = block(new Set(known)); continue; }
        break;
      }
      endBlock("Try");
      return { kind: "try", body, catchName: catches[0]?.name,
        catchType: catches[0]?.type, catchBody: catches[0]?.body,
        catches: catches.length > 1 ? catches : undefined, finallyBody };
    }
    if (t.value === "Throw") {
      p.next();
      const v = STOPS.includes(p.peek().value) || p.is(";") ? undefined : expr(p);
      return { kind: "throw", value: v };
    }
    if (t.value === "Return") {
      p.next();
      const v = STOPS.includes(p.peek().value) || p.is(";") ? undefined : expr(p);
      return { kind: "return", value: v };
    }
    if (t.value === "Exit") {
      p.next();
      const what = p.next().value;
      if (what === "For" || what === "While" || what === "Do") return { kind: "break" };
      return { kind: "return" };
    }
    if (t.value === "Continue") {
      p.next();
      if (p.peek().kind === "ident") p.next();
      return { kind: "continue" };
    }
    if (t.value === "Dim" || t.value === "Const") {
      const mutable = t.value === "Dim";
      p.next();
      const name = p.ident();
      let type: Type | undefined;
      if (p.match("As")) type = parseTypeG(p, vbTypeOpts(losses));
      const init = p.match("=") ? expr(p) : undefined;
      known.add(name);
      return { kind: "let", name, type, mutable, init };
    }
    const s = exprOrAssign(p, known, expr);
    return s;
  }

  const decls: Decl[] = [];
  const parseParamsVb = (): Param[] => {
    p.expect("(");
    const params: Param[] = [];
    while (!p.is(")") && !p.eof()) {
      while (["ByVal", "ByRef", "Optional", "ParamArray"].includes(p.peek().value)) {
        if (p.peek().value === "ParamArray")
          t2(losses, "vb/paramarray", "ParamArray is native-only in this subset");
        p.next();
      }
      const name = p.ident();
      let type: Type | undefined;
      if (p.match("As")) type = parseTypeG(p, vbTypeOpts(losses));
      const def = p.match("=") ? expr(p) : undefined;
      params.push({ name, type, default: def });
      if (!p.match(",")) break;
    }
    p.expect(")");
    return params;
  };
  const topLevel = (inModule: boolean) => {
    while (!p.eof()) {
      p.skipSemis();
      if (p.eof()) break;
      const t = p.peek();
      if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
      if (p.is("End") && inModule) { p.next(); p.next(); return; }
      if (p.is("Imports")) {
        p.next();
        let source = p.ident();
        while (p.match(".")) source += "." + p.ident();
        if (!["System", "System.Collections.Generic"].includes(source))
          decls.push({ kind: "import", source });
        continue;
      }
      if (p.is("Module") || p.is("Class")) {
        p.next(); p.ident();
        topLevel(true);
        continue;
      }
      if (p.is("Structure")) {
        p.next(); const name = p.ident();
        const fields: { name: string; type?: Type }[] = [];
        while (!p.is("End") && !p.eof()) {
          p.skipSemis();
          if (p.is("End")) break;
          while (["Public", "Private", "Dim"].includes(p.peek().value)) p.next();
          const fname = p.ident();
          let ftype: Type | undefined;
          if (p.match("As")) ftype = parseTypeG(p, vbTypeOpts(losses));
          fields.push({ name: fname, type: ftype });
        }
        endBlock("Structure");
        decls.push({ kind: "struct", name, fields, exported: true });
        continue;
      }
      if (p.is("Enum")) {
        p.next(); const name = p.ident();
        const variants: string[] = [];
        while (!p.is("End") && !p.eof()) {
          p.skipSemis();
          if (p.is("End")) break;
          variants.push(p.ident());
          if (p.match("=")) expr(p);
        }
        endBlock("Enum");
        decls.push({ kind: "enum", name, variants, exported: true });
        continue;
      }
      // [Public] [Async] Function/Sub name(params) [As Type]
      const save = p.pos;
      while (["Public", "Private", "Protected", "Shared", "Overrides"].includes(p.peek().value)) p.next();
      const isAsync = p.match("Async");
      if (p.is("Function") || p.is("Sub")) {
        const isFn = p.next().value === "Function";
        const name = p.ident();
        const params = p.is("(") ? parseParamsVb() : [];
        let ret: Type | undefined;
        if (isFn && p.match("As")) ret = parseTypeG(p, vbTypeOpts(losses));
        const known = new Set(params.map((x) => x.name));
        const body = block(known);
        endBlock(isFn ? "Function" : "Sub");
        if (name === "Main" && !isFn)
          decls.push({ kind: "fn", name: "_main", params: [], body });
        else
          decls.push({ kind: "fn", name, params, ret: isFn ? ret : T.void, body, async: isAsync, exported: true });
        continue;
      }
      p.pos = save;
      if (p.is("Const")) {
        p.next(); const name = p.ident();
        let type: Type | undefined;
        if (p.match("As")) type = parseTypeG(p, vbTypeOpts(losses));
        p.expect("=");
        decls.push({ kind: "const", name, type, value: expr(p), exported: true });
        continue;
      }
      const s = stmt(new Set());
      if (s) pushMain(decls, s);
    }
  };
  topLevel(false);
  const module = neutralise({ decls }, {
    "Console.WriteLine": "print", "Console.Write": "print",
  });
  const indexed = fixIndexCalls(module, 0, "vb", losses);
  const fixed = JSON.parse(JSON.stringify(indexed, (_k, v) => {
    if (v && typeof v === "object" && v.kind === "member" && v.name === "Length")
      return { kind: "call", callee: { kind: "name", name: "len" }, args: [v.object] };
    if (v && typeof v === "object" && v.kind === "member" && v.name === "Count")
      return { kind: "call", callee: { kind: "name", name: "len" }, args: [v.object] };
    return v;
  })) as Module;
  return { module: fixed, losses };
}

function vbEmit(module: Module) {
  module = prepModule(module);
  const losses = new Losses();
  emitGate(module, "vb", losses, { lambda: true, map: true, struct: true, enum: true,
    alias: false, async: true, try: true, throw: true });
  const sigs = fnSigs(module);
  const { fns, main } = splitModule(module);
  const needsDict = JSON.stringify(module).includes('"kind":"map"');
  const exprCfg = (env: Env): ExprCfg => ({
    lang: "vb", nullLit: "Nothing", trueLit: "True", falseLit: "False",
    op: { "&&": "AndAlso", "||": "OrElse", "!=": "<>", "%": "Mod", "//": "\\", "**": "^" },
    comment: (t) => `' ${t}`,
    unary: (op, inner) => op === "!" ? `Not ${inner}` : `${op}${inner}`,
    call: stdCalls({
      print: (a, self) => `Console.WriteLine(${a.map(self).join(", ")})`,
      len: (a, self) => `${self(a[0]!)}.Length`,
      str: (a, self) => `${self(a[0]!)}.ToString()`,
      int: (a, self) => `CInt(${self(a[0]!)})`,
      float: (a, self) => `CDbl(${self(a[0]!)})`,
    }),
    binary: (e, self) => {
      const parts = concatParts(e, env, sigs);
      if (parts) return `(${parts.map((x) =>
        isStringy(x, env, sigs) ? self(x) : `${self(x)}.ToString()`).join(" & ")})`;
      return null;
    },
    interp: (parts, self) => '$"' + parts.map((x) =>
      typeof x === "string" ? x.replace(/"/g, '""') : `{${self(x)}}`).join("") + '"',
    arrayLit: (items) => `{${items.join(", ")}}`,
    mapLit: (entries) => `New Dictionary(Of String, Object) From {${entries.map(([k, v]) => `{${k}, ${v}}`).join(", ")}}`,
    index: (obj, idx) => `${obj}(${idx})`,
    lambda: (e, self) => `Function(${e.params.map((x) => x.name).join(", ")}) ${Array.isArray(e.body) ? "Nothing" : self(e.body)}`,
  });
  const stmtCfg = (env: Env): StmtCfg => {
    const expr = (e: Expr) => emitExpr(e, exprCfg(env));
    return {
      expr, comment: (t) => `' ${t}`,
      letDecl: (s) => `Dim ${s.name} As ${typeStr(s.type ?? (s.init ? infer(s.init, env, sigs) : T.int), vbTypes)}${s.init ? ` = ${expr(s.init)}` : ""}`,
      assign: (s) => s.op === "="
        ? `${expr(s.target)} = ${expr(s.value)}`
        : `${expr(s.target)} ${s.op} ${expr(s.value)}`,
      returnStmt: (s) => `Return${s.value ? " " + expr(s.value) : ""}`,
      exprStmt: (s) => expr(s.expr),
      ifStmt: (c, t, e, raw) => {
        if (e !== undefined && raw.else?.length === 1 && raw.else[0]!.kind === "if") {
          const inner = emitStmt(raw.else[0]!, stmtCfg(env));
          return `If ${c} Then\n${indent(t)}\nElse${inner}`;
        }
        return `If ${c} Then\n${indent(t)}${e !== undefined ? `\nElse\n${indent(e)}` : ""}\nEnd If`;
      },
      whileStmt: (c, b) => `While ${c}\n${indent(b)}\nEnd While`,
      forRange: (s, b) => `For ${s.name} As Integer = ${expr(s.from)} To ${s.inclusive ? expr(s.to) : `(${expr(s.to)} - 1)`}\n${indent(b)}\nNext ${s.name}`,
      forEach: (s, b) => `For Each ${s.name} In ${expr(s.iter)}\n${indent(b)}\nNext ${s.name}`,
      breakKw: "Exit For", continueKw: "Continue For",
      tryStmt: (s, body) => {
        const catches = s.catches?.length ? s.catches
          : s.catchBody ? [{ name: s.catchName, type: s.catchType, body: s.catchBody }] : [];
        return `Try\n${indent(body(s.body))}` +
          catches.map((c) => `\nCatch${c.name ? " " + c.name : ""}${c.type ? " As " + c.type : ""}\n${indent(body(c.body))}`).join("") +
          (s.finallyBody ? `\nFinally\n${indent(body(s.finallyBody))}` : "") + `\nEnd Try`;
      },
      throwStmt: (s) => `Throw${s.value ? " " + expr(s.value) : ""}`,
    };
  };
  const out: string[] = ["Imports System"];
  if (needsDict) out.push("Imports System.Collections.Generic");
  out.push("Module Slop");
  for (const d of module.decls) {
    if (d.kind === "import") out.push(`  Imports ${d.source}`);
    if (d.kind === "struct")
      out.push(`  Structure ${d.name}\n${d.fields.map((f) => `    Public ${f.name} As ${typeStr(f.type, vbTypes, T.int)}`).join("\n")}\n  End Structure`);
    if (d.kind === "enum")
      out.push(`  Enum ${d.name}\n${d.variants.map((v) => `    ${v}`).join("\n")}\n  End Enum`);
    if (d.kind === "const")
      out.push(`  Const ${d.name}${d.type ? ` As ${typeStr(d.type, vbTypes)}` : ""} = ${emitExpr(d.value, exprCfg(new Map()))}`);
    if (d.kind === "comment") out.push(`  ' ${d.text}`);
    if (d.kind === "native") out.push(`  ' slop T2 native ${d.lang}: ${d.source}`);
  }
  for (const d of fns) {
    const env = bodyEnv(d.params, d.body, sigs);
    const cfg = stmtCfg(env);
    const params = d.params.map((x) =>
      `${x.name}${x.type ? ` As ${typeStr(x.type, vbTypes)}` : ""}${x.default ? ` = ${cfg.expr(x.default)}` : ""}`).join(", ");
    const ret = retType(d, sigs);
    const head = ret.kind === "void"
      ? `  ${d.async ? "Async " : ""}Sub ${d.name}(${params})`
      : `  ${d.async ? "Async " : ""}Function ${d.name}(${params}) As ${typeStr(ret, vbTypes)}`;
    out.push(`${head}\n${indent(emitStmts(d.body, cfg), 2)}\n  End ${ret.kind === "void" ? "Sub" : "Function"}`);
  }
  if (main.length) {
    const env = bodyEnv([], main, sigs);
    out.push(`  Sub Main()\n${indent(emitStmts(main, stmtCfg(env)), 2)}\n  End Sub`);
  }
  out.push("End Module");
  return { code: out.filter(Boolean).join("\n") + "\n", losses };
}

export const vb = definePreset({
  schema: "slop.preset/1", id: "lang/vb", name: "VB", extensions: ["vb"],
  // overflow checks on by default; / is float division
  semantics: { intOverflow: "panic", division: "float", truthiness: "c-like",
    null: "null", string: "utf16", async: "future", memory: "gc" },
  lift: vbLift, emit: vbEmit,
});

// =================================================================== Bash
function bashEmit(module: Module) {
  module = prepModule(module);
  const losses = new Losses();
  emitGate(module, "bash", losses, { lambda: false, map: true, struct: false,
    enum: true, alias: false });
  const sigs = fnSigs(module);
  const fnNames = new Set([...sigs.keys()]);
  let floatNoted = false, returnNoted = false, boolNoted = false;
  walkModule(module, (e) => {
    if (e.kind === "float" && !floatNoted) {
      floatNoted = true;
      t2(losses, "bash/float", "Bash arithmetic is integer-only; float literal cannot emit");
    }
  });
  if (hasTypes(module))
    t1(losses, "bash/untyped", "type annotations dropped; Bash is untyped");

  // arithmetic context: inside $(( )), bare variable names
  const arith = (e: Expr, env: Env): string => {
    switch (e.kind) {
      case "int": return String(e.value);
      case "float": return String(Math.trunc(e.value));
      case "bool":
        if (!boolNoted) { boolNoted = true; t1(losses, "bash/bool", "booleans emitted as 1/0"); }
        return e.value ? "1" : "0";
      case "name": return e.name;
      case "binary": {
        const op = e.op === "//" ? "/" : e.op;
        return `(${arith(e.left, env)} ${op} ${arith(e.right, env)})`;
      }
      case "unary": return `${e.op}${arith(e.expr, env)}`;
      case "index": return `\${${arith(e.object, env)}[${arith(e.index, env)}]}`;
      case "member": return `\${${arith(e.object, env)}_${e.name}}`;
      case "call": {
        const flat = flattenName(e.callee);
        if (flat === "len") {
          const a = e.args[0]!;
          return infer(a, env, sigs).kind === "string"
            ? `\${#${arith(a, env)}}` : `\${#${arith(a, env)}[@]}`;
        }
        if (flat === "int") return arith(e.args[0]!, env);
        if (flat === "__at" && e.args[0]?.kind === "name" && e.args[1])
          return `\${${e.args[0].name}[${arith(e.args[1], env)}]}`;
        if (flat && fnNames.has(flat))
          return `$( ${flat} ${callArgs(flat, e.args, env)} )`.replace("$( ", "$(").replace(" )", ")");
        return `$( ${emitExpr(e.callee, exprCfg(env))} ${e.args.map((a) => val(a, env)).join(" ")} )`.replace("$( ", "$(").replace(" )", ")");
      }
      case "map": case "lambda": case "native": return "0";
      default: return val(e, env);
    }
  };
  // string context: double-quoted with expansions
  const str = (e: Expr, env: Env): string => {
    const parts = concatParts(e, env, sigs);
    if (parts) return '"' + parts.map((x) => expansion(x, env)).join("") + '"';
    if (e.kind === "string") return JSON.stringify(e.value);
    if (e.kind === "interp")
      return '"' + e.parts.map((x) => typeof x === "string"
        ? x.replace(/"/g, '\\"').replace(/\$/g, "\\$")
        : expansion(x, env)).join("") + '"';
    return `"${expansion(e, env)}"`;
  };
  // IR shapes that are exactly a Bash parameter expansion:
  // x || d -> ${x:-d}, x ?? d -> ${x-d}, x != "" ? a : "" -> ${x:+a},
  // x.replace(a,b)/replaceAll -> ${x/a/b}/${x//a/b}, case mods, slice.
  const paramWord = (e: Expr, env: Env): string | null =>
    e.kind === "string" && /^[A-Za-z0-9_./:=@%+-]*$/.test(e.value) ? e.value
    : e.kind === "name" ? `$${e.name}`
    : e.kind === "int" ? String(e.value) : null;
  const paramExpansion = (e: Expr, env: Env): string | null => {
    if (e.kind === "binary" && (e.op === "||" || e.op === "??") &&
        e.left.kind === "name") {
      const w = paramWord(e.right, env);
      if (w !== null) return `\${${e.left.name}${e.op === "||" ? ":-" : "-"}${w}}`;
    }
    if (e.kind === "ternary" && e.cond.kind === "binary" &&
        e.cond.left.kind === "name" && e.else.kind === "string" &&
        e.else.value === "") {
      const w = paramWord(e.then, env);
      if (w !== null && e.cond.op === "!=" && e.cond.right.kind === "string" &&
          e.cond.right.value === "")
        return `\${${e.cond.left.name}:+${w}}`;
      if (w !== null && e.cond.op === "!=" && e.cond.right.kind === "null")
        return `\${${e.cond.left.name}+${w}}`;
    }
    if (e.kind === "call" && e.callee.kind === "member" &&
        e.callee.object.kind === "name") {
      const obj = e.callee.object.name, m = e.callee.name;
      if (["upper", "toUpperCase"].includes(m) && !e.args.length) return `\${${obj}^^}`;
      if (["lower", "toLowerCase"].includes(m) && !e.args.length) return `\${${obj},,}`;
      if ((m === "replace" || m === "replaceAll") && e.args.length === 2) {
        const a = paramWord(e.args[0]!, env), b = paramWord(e.args[1]!, env);
        if (a !== null && b !== null && !a.includes("/") && !b.includes("/"))
          return `\${${obj}${m === "replaceAll" ? "//" : "/"}${a}/${b}}`;
      }
    }
    if (e.kind === "call" && flattenName(e.callee) === "slice" &&
        e.args[0]?.kind === "name" && e.args[1]) {
      const off = paramWord(e.args[1], env);
      const to = e.args[2];
      if (off !== null && (!to || to.kind === "null"))
        return `\${${e.args[0].name}:${off}}`;
      if (off !== null && to?.kind === "int" && e.args[1].kind === "int")
        return `\${${e.args[0].name}:${off}:${to.value - e.args[1].value}}`;
    }
    return null;
  };
  const expansion = (e: Expr, env: Env): string => {
    const pe = paramExpansion(e, env);
    if (pe) return pe;
    switch (e.kind) {
      case "string": return e.value.replace(/"/g, '\\"').replace(/\$/g, "\\$");
      case "name": return `\${${e.name}}`;
      case "index": return `\${${arith(e.object, env)}[${arith(e.index, env)}]}`;
      case "int": case "float": return String(e.value);
      case "bool": return e.value ? "true" : "false";
      case "call": {
        const canon = canonVal(e, env);
        if (canon !== null) return canon.replace(/^"|"$/g, "");
        const flat = flattenName(e.callee);
        if (flat === "len") return arith(e, env);
        if (flat === "str") return expansion(e.args[0]!, env);
        return `$(${flat ?? emitExpr(e.callee, exprCfg(env))} ${e.args.map((a) => val(a, env)).join(" ")})`;
      }
      case "interp": return e.parts.map((x) =>
        typeof x === "string" ? x : expansion(x, env)).join("");
      default: return `$(( ${arith(e, env)} ))`;
    }
  };
  // value context: assignment RHS / command argument
  const val = (e: Expr, env: Env): string => {
    const canon = canonVal(e, env);
    if (canon !== null) return canon;
    const pe = paramExpansion(e, env);
    if (pe) return `"${pe}"`;
    if (e.kind === "call" && e.callee.kind === "member" &&
        ["startsWith", "endsWith", "includes", "contains"].includes(e.callee.name)) {
      t1(losses, "bash/glob-test", "string predicate emitted as [[ glob ]] test");
      return `"$( ${cond(e, env)} && echo 1 || echo 0 )"`;
    }
    if (isStringy(e, env, sigs) || e.kind === "interp" || e.kind === "string")
      return str(e, env);
    switch (e.kind) {
      case "name": return `"$${e.name}"`;
      case "int": return String(e.value);
      case "bool":
        if (!boolNoted) { boolNoted = true; t1(losses, "bash/bool", "booleans emitted as 1/0"); }
        return e.value ? "1" : "0";
      case "null": return '""';
      case "map": case "lambda": case "native": return '""';
      case "array": return `(${e.items.map((i) => val(i, env)).join(" ")})`;
      case "index": return `"\${${arith(e.object, env)}[${arith(e.index, env)}]}"`;
      case "call": {
        const flat = flattenName(e.callee);
        if (flat === "len") return infer(e.args[0]!, env, sigs).kind === "string"
          ? `"\${#${arith(e.args[0]!, env)}}"` : `"\${#${arith(e.args[0]!, env)}[@]}"`;
        if (flat === "str") return str(e.args[0]!, env);
        if (flat === "int") return `"$(( ${arith(e.args[0]!, env)} ))"`;
        if (flat && fnNames.has(flat))
          return `"$(${flat} ${callArgs(flat, e.args, env)})"`;
        return `"$(${flat ?? emitExpr(e.callee, exprCfg(env))} ${e.args.map((a) => val(a, env)).join(" ")})"`;
      }
      default: return `"$(( ${arith(e, env)} ))"`;
    }
  };
  // Canonical constructs with exact Bash forms: __at (native negative
  // subscript), __repeat (string loop; array repeat is named T2),
  // member join (loop, any separator length). sorted/any/all/divmod/
  // isinstance have no exact Bash value form here: named T2, never a
  // call to an undefined command.
  const canonVal = (e: Expr, env: Env): string | null => {
    if (e.kind !== "call") return null;
    const flat = flattenName(e.callee);
    if (flat === "__at" && e.args[0] && e.args[1]) {
      const obj = e.args[0], idx = e.args[1];
      if (obj.kind === "array" && idx.kind === "unary" && idx.expr.kind === "int") {
        const item = obj.items[obj.items.length - idx.expr.value];
        if (item) return val(item, env);
      }
      if (obj.kind === "name") {
        if (infer(obj, env, sigs).kind === "string")
          return `"\${${obj.name}:(${arith(idx, env)}):1}"`;
        return `"\${${obj.name}[${arith(idx, env)}]}"`;
      }
      t2(losses, "bash/negative-index",
        "negative index on a non-name receiver has no Bash form in this subset");
      return '""';
    }
    if (flat === "__repeat" && e.args[0] && e.args[1]) {
      if (e.args[0].kind === "array" || infer(e.args[0], env, sigs).kind === "array") {
        t2(losses, "bash/repeat-array",
          "array repetition has no Bash value form in this subset");
        return '""';
      }
      return `"$(__v=${val(e.args[0], env)}; __s=''; __i=0; __n=$(( ${arith(e.args[1], env)} )); ` +
        `while [ $__i -lt $__n ]; do __s="$__s$__v"; __i=$((__i + 1)); done; printf %s "$__s")"`;
    }
    if (e.callee.kind === "member" && e.callee.name === "join") {
      const obj = e.callee.object;
      const sep = e.args[0] ? val(e.args[0], env) : '","';
      const items = obj.kind === "array"
        ? obj.items.map((i) => val(i, env)).join(" ")
        : obj.kind === "name" ? `"\${${obj.name}[@]}"` : null;
      if (items === null) {
        t2(losses, "bash/join",
          "join on a non-name/non-literal receiver has no Bash form in this subset");
        return '""';
      }
      if (obj.kind === "array" && !obj.items.length) return '""';
      return `"$(__s=''; __f=1; for __x in ${items}; do ` +
        `if [ $__f = 1 ]; then __s="$__x"; __f=0; else __s="$__s"${sep}"$__x"; fi; ` +
        `done; printf %s "$__s")"`;
    }
    if (flat && ["sorted", "any", "all", "divmod", "isinstance"].includes(flat) &&
        !fnNames.has(flat)) {
      t2(losses, `bash/${flat}`, `${flat}() has no exact Bash value form in this subset`);
      return '""';
    }
    return null;
  };
  const callArgs = (fnName: string, args: Expr[], env: Env): string => {
    const sig = sigs.get(fnName);
    return args.map((a, i) =>
      sig?.params[i]?.type?.kind === "array" && a.kind === "name"
        ? a.name : val(a, env)).join(" ");
  };
  const cond = (e: Expr, env: Env): string => {
    if (e.kind === "call" && e.callee.kind === "member" &&
        ["startsWith", "endsWith", "includes", "contains"].includes(e.callee.name) &&
        e.args[0]?.kind === "string") {
      const pat = e.args[0].value.replace(/([*?\[\]])/g, "\\$1");
      const glob = e.callee.name === "startsWith" ? `${pat}*`
        : e.callee.name === "endsWith" ? `*${pat}` : `*${pat}*`;
      return `[[ ${val(e.callee.object, env)} == ${glob} ]]`;
    }
    if (e.kind === "binary" && e.op === "!=" && e.right.kind === "string" &&
        e.right.value === "")
      return `[[ -n ${val(e.left, env)} ]]`;
    if (e.kind === "binary" && e.op === "==" && e.right.kind === "string" &&
        e.right.value === "")
      return `[[ -z ${val(e.left, env)} ]]`;
    if (e.kind === "binary" && (e.op === "&&" || e.op === "||"))
      return `${cond(e.left, env)} ${e.op} ${cond(e.right, env)}`;
    if (e.kind === "unary" && e.op === "!") return `! ${cond(e.expr, env)}`;
    if (e.kind === "binary" && ["==", "!="].includes(e.op) &&
        (isStringy(e.left, env, sigs) || isStringy(e.right, env, sigs)))
      return `[[ ${val(e.left, env)} ${e.op} ${val(e.right, env)} ]]`;
    if (e.kind === "bool") return e.value ? "true" : "false";
    if (e.kind === "call") {
      const flat = flattenName(e.callee);
      if (flat === "print")
        return `echo ${e.args.map((a) => val(a, env)).join(" ")}`;
      if (flat && flat !== "len")
        return `${flat} ${e.args.map((a) => val(a, env)).join(" ")}`.trimEnd();
    }
    return `(( ${arith(e, env)} ))`;
  };
  const exprCfg = (env: Env): ExprCfg => ({
    lang: "bash", nullLit: '""', trueLit: "1", falseLit: "0",
    comment: (t) => `# ${t}`,
    name: (n) => `"$${n}"`,
    call: (name, args) => {
      if (name === "print") return `echo ${args.map((a) => val(a, env)).join(" ")}`;
      return null;
    },
  });
  const stmtCfg = (env: Env, inFn: boolean): StmtCfg => ({
    expr: (e) => val(e, env),
    comment: (t) => `# ${t}`,
    letDecl: (s) => {
      const local = inFn ? "local " : "";
      if (s.init?.kind === "array")
        return `${local}${s.name}=(${s.init.items.map((i) => val(i, env)).join(" ")})`;
      if (s.init?.kind === "map") {
        t1(losses, "bash/assoc-array", "map emitted as associative array");
        return `declare -A ${s.name}=(${s.init.entries.map((en) =>
          `[${val(en.key, env)}]=${val(en.value, env)}`).join(" ")})`;
      }
      return `${local}${s.name}=${s.init ? val(s.init, env) : '""'}`;
    },
    assign: (s) => {
      // String/array += must not go through (( )): arithmetic on a
      // string's text yields 0 (s += "ab" printed 0). Target kind
      // wins when known; else a stringy/array value decides.
      if (s.op === "+=" && s.target.kind === "name" &&
          (env.get(s.target.name)?.kind === "string" ||
           env.get(s.target.name)?.kind === "array" ||
           (!["int", "float", "bool"].includes(env.get(s.target.name)?.kind ?? "") &&
            (isStringy(s.value, env, sigs) || s.value.kind === "array"))))
        return `${s.target.name}+=${val(s.value, env)}`;
      if (s.op !== "=" && s.target.kind === "name")
        return `(( ${s.target.name} ${s.op} ${arith(s.value, env)} ))`;
      if (s.target.kind === "index")
        return `${arith(s.target.object, env)}[${arith(s.target.index, env)}]=${val(s.value, env)}`;
      if (s.target.kind === "name")
        return `${s.target.name}=${val(s.value, env)}`;
      return `${val(s.target, env)}=${val(s.value, env)}`;
    },
    returnStmt: (s) => {
      if (!inFn) return s.value ? `exit ${val(s.value, env)}` : "exit 0";
      if (!returnNoted) {
        returnNoted = true;
        t1(losses, "bash/return-stdout",
          "function return value emitted via stdout; call sites capture with $(...)");
      }
      // echo alone falls through: a return in a branch must also exit
      // the function, else later statements print too (clamp/fib bug)
      return s.value ? `echo ${val(s.value, env)}\nreturn 0` : "return 0";
    },
    exprStmt: (s) => {
      const e = s.expr;
      if (e.kind === "call") {
        const flat = flattenName(e.callee);
        if (flat === "print") return `echo ${e.args.map((a) => val(a, env)).join(" ")}`;
        if (flat && fnNames.has(flat))
          return `${flat} ${callArgs(flat, e.args, env)}`;
      }
      if (e.kind === "binary" && e.op === "+=" && e.left.kind === "name" &&
          (env.get(e.left.name)?.kind === "string" ||
           env.get(e.left.name)?.kind === "array" ||
           (!["int", "float", "bool"].includes(env.get(e.left.name)?.kind ?? "") &&
            (isStringy(e.right, env, sigs) || e.right.kind === "array"))))
        return `${e.left.name}+=${val(e.right, env)}`;
      if (e.kind === "binary" && (e.op === "+=" || e.op === "-=") && e.left.kind === "name")
        return `(( ${e.left.name} ${e.op} ${arith(e.right, env)} ))`;
      return val(e, env);
    },
    ifStmt: (c, t, e, raw) => {
      // c was built by cfg.expr; rebuild as condition
      const cc = cond(raw.cond, env);
      if (e !== undefined && raw.else?.length === 1 && raw.else[0]!.kind === "if") {
        const inner = raw.else[0] as Extract<Stmt, { kind: "if" }>;
        const innerStr = emitStmt(inner, stmtCfg(env, inFn));
        // if ...; then ...; elif ...; fi  (strip leading "if" -> "elif", drop final fi)
        const elifPart = innerStr.replace(/^if /, "elif ").replace(/\nfi$/, "");
        return `if ${cc}; then\n${indent(t)}\n${elifPart}\nfi`;
      }
      return `if ${cc}; then\n${indent(t)}${e !== undefined ? `\nelse\n${indent(e)}` : ""}\nfi`;
    },
    whileStmt: (c, b) => `while ${c}; do\n${indent(b)}\ndone`,
    forRange: (s, b) =>
      `for (( ${s.name} = ${arith(s.from, env)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${arith(s.to, env)}; ${s.name}++ )); do\n${indent(b)}\ndone`,
    forEach: (s, b) => {
      const iter = s.iter.kind === "name" ? `"\${${s.iter.name}[@]}"`
        : s.iter.kind === "array" ? s.iter.items.map((i) => val(i, env)).join(" ")
        : val(s.iter, env);
      return `for ${s.name} in ${iter}; do\n${indent(b)}\ndone`;
    },
    breakKw: "break", continueKw: "continue",
  });
  // while cond needs cond() not val(): patch via wrapper
  const stmts = (ss: Stmt[], env: Env, inFn: boolean): string => {
    const cfg = stmtCfg(env, inFn);
    const origWhile = cfg.whileStmt;
    cfg.whileStmt = (_c, b) => origWhile(_c, b);
    // emitStmt passes cfg.expr(cond); intercept by mapping while stmts
    const map = (list: Stmt[]): Stmt[] => list.map((s): Stmt => {
      if (s.kind === "while")
        return { ...s, cond: { kind: "name", name: "__cond__" }, body: map(s.body) };
      if (s.kind === "if") return { ...s, then: map(s.then), else: s.else ? map(s.else) : undefined };
      if (s.kind === "forRange" || s.kind === "forEach" || s.kind === "forC")
        return { ...s, body: map(s.body) } as Stmt;
      return s;
    });
    void map;
    // simpler: custom recursive emit for while/if, delegate rest
    const emitList = (list: Stmt[]): string => list.map((s) => {
      if (s.kind === "while")
        return `while ${cond(s.cond, env)}; do\n${indent(emitList(s.body))}\ndone`;
      if (s.kind === "if") {
        const then = emitList(s.then);
        if (s.else?.length === 1 && s.else[0]!.kind === "if") {
          const inner = emitList(s.else);
          const elifPart = inner.replace(/^if /, "elif ").replace(/\nfi$/, "");
          return `if ${cond(s.cond, env)}; then\n${indent(then)}\n${elifPart}\nfi`;
        }
        return `if ${cond(s.cond, env)}; then\n${indent(then)}${s.else ? `\nelse\n${indent(emitList(s.else))}` : ""}\nfi`;
      }
      if (s.kind === "forRange" || s.kind === "forEach" || s.kind === "forC") {
        const inner = emitList(s.body);
        // reuse cfg formatters with pre-emitted body
        if (s.kind === "forRange") return cfg.forRange(s, inner);
        if (s.kind === "forEach") return cfg.forEach(s, inner);
        return cfg.forC ? cfg.forC(s, inner) : emitStmt(s, cfg);
      }
      return emitStmt(s, cfg);
    }).join("\n");
    return emitList(ss);
  };

  const out: string[] = ["#!/usr/bin/env bash"];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import":
        t1(losses, "bash/source", "import emitted as source");
        out.push(`source ${JSON.stringify(d.source)}`);
        break;
      case "fn": {
        const env = bodyEnv(d.params, d.body, sigs);
        if (d.name === "_main") { out.push(stmts(d.body, env, false)); break; }
        if (d.params.some((x) => x.type?.kind === "map"))
          t2(losses, "bash/map-param", "map parameters cannot pass through Bash positional args");
        if (d.params.some((x) => x.type?.kind === "array"))
          t1(losses, "bash/array-param", "array parameters passed by name, bound with local -n nameref");
        const locals = d.params.map((x, i) => x.type?.kind === "array"
          ? `  local -n ${x.name}="$${i + 1}"`
          : `  local ${x.name}="$${i + 1}"`).join("\n");
        out.push(`${d.name}() {\n${locals ? locals + "\n" : ""}${indent(stmts(d.body, env, true))}\n}`);
        break;
      }
      case "enum":
        t1(losses, "bash/enum", "enum emitted as NAME_VARIANT integer variables");
        out.push(d.variants.map((v, i) => `${d.name}_${v}=${i}`).join("\n"));
        break;
      case "const": {
        const env = new Map();
        out.push(`readonly ${d.name}=${val(d.value, env)}`);
        break;
      }
      case "comment": out.push(`# ${d.text}`); break;
      case "native": out.push(`# slop T2 native ${d.lang}: ${d.source}`); break;
      default: out.push(`# slop T2 bash/${d.kind}`); break;
    }
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}

function bashLift(source: string) {
  const losses = new Losses();
  scanT2(source, "bash", losses, [
    [/\beval\b/, "eval", "eval is native-only"],
    [/\btrap\b/, "trap", "trap is native-only"],
    [/\bcoproc\b/, "coproc", "coprocesses are native-only"],
    [/\bselect\s+\w+\s+in\b/, "select", "select menus are native-only"],
    [/<\(|>\(/, "process-sub", "process substitution is native-only"],
    [/\bgetopts\b/, "getopts", "getopts option parsing is native-only in this subset"],
    [/(^|[;\n]|\bthen\s+|\bdo\s+)\s*shift\b/, "shift",
      "shift mutates positional parameters; native-only in this subset"],
    [/(^|[;\n]|\bthen\s+|\bdo\s+)\s*read\b/, "read",
      "read consumes stdin into variables; native-only in this subset"],
    [/(?:&&|\|\|)\s*\{/, "and-or-group",
      "and-or with a { } group is native-only in this subset"],
  ]);
  if (losses.tier === "T2") return { module: { decls: [] }, losses };
  let src = source.replace(/^#!.*$/m, "");
  // heredocs: only `cat <<EOF` / `cat <<<word` lower (to print, T1);
  // any other heredoc target is a named T2, never a dropped body.
  {
    const linesIn = src.split("\n");
    const outLines: string[] = [];
    for (let li = 0; li < linesIn.length; li++) {
      const line = linesIn[li]!;
      const hm = /^(\s*)cat\s+<<(-)?(['"]?)([A-Za-z_]\w*)\3\s*$/.exec(line);
      const hs = /^(\s*)cat\s+<<<\s+(.+)$/.exec(line);
      if (hm) {
        const body: string[] = [];
        li++;
        while (li < linesIn.length && linesIn[li]!.trim() !== hm[4]) {
          body.push(hm[2] ? linesIn[li]!.replace(/^\t+/, "") : linesIn[li]!);
          li++;
        }
        t1(losses, "bash/heredoc", "cat heredoc lowered to print of its body");
        const text = body.join("\n") + (body.length ? "\n" : "");
        // quoted delimiter: no expansion at all; carry the literal
        // body base64 in a marker call (rewritten to a string after parse)
        outLines.push(hm[1] + "echo " + (hm[3]
          ? `$(__heredoc_literal "${Buffer.from(text, "utf8").toString("base64")}")`
          : '"' + text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
              .replace(/\n/g, "\\n") + '"'));
        continue;
      }
      if (hs) {
        t1(losses, "bash/heredoc", "cat herestring lowered to print");
        outLines.push(`${hs[1]}echo ${hs[2]}`);
        continue;
      }
      if (/(^|\s)<<-?['"]?[A-Za-z_]/.test(line) && !line.includes("<<<"))
        t2(losses, "bash/heredoc",
          "heredoc feeding a non-cat command is native-only in this subset");
      outLines.push(line);
    }
    src = outLines.join("\n");
    if (losses.tier === "T2") return { module: { decls: [] }, losses };
  }
  src = commentsToSlash(src, ["#"]);
  // ${x//a/b} would lex as a comment; mark the all-replace form.
  src = src.replace(/\$\{([A-Za-z_]\w*)\/\//g, "${$1/__ALL__/");
  // "$x" / "${x}" / "hi $x" -> backtick template; plain "str" stays.
  // Complex ${...} inside quotes becomes a marker call the template
  // parser can read; markers are rewritten to real IR after parsing.
  src = mapStrings(src, (content, q) => {
    if (q !== '"' || !content.includes("$")) return null;
    let c = content;
    const word = (w: string) => /^\$([A-Za-z_]\w*)$/.test(w)
      ? w.slice(1) : /^\d+$/.test(w) ? w : JSON.stringify(w);
    c = c.replace(/\$\{([A-Za-z_]\w*)(:-|-|:\+|\+)([^}]*)\}/g,
      (_m, n, op, w) => "${" + (op === ":-" ? "__param_default"
        : op === "-" ? "__param_default_unset"
        : op === ":+" ? "__param_alt" : "__param_alt_unset") +
        `(${n}, ${word(w)})}`);
    c = c.replace(/\$\{([A-Za-z_]\w*)\/(\/)?([^/}]*)\/([^}]*)\}/g,
      (_m, n, all, a, b) =>
        "${" + (all ? "__param_replace_all" : "__param_replace") +
        `(${n}, ${JSON.stringify(a)}, ${JSON.stringify(b)})}`);
    c = c.replace(/\$\{([A-Za-z_]\w*)(\^\^|,,)\}/g,
      (_m, n, op) => "${" + (op === "^^" ? "__param_upper" : "__param_lower") +
        `(${n})}`);
    c = c.replace(/\$\{([A-Za-z_]\w*):(-?\d+)(?::(-?\d+))?\}/g,
      (_m, n, off, len) => "${__param_substr(" + n + ", " + off +
        (len !== undefined ? ", " + len : "") + ")}");
    if (/\$\{[^}]*([#%@]|:\?|:=)/.test(
        c.replace(/\$\{#[A-Za-z_]\w*(\[@\])?\}/g, "")
          .replace(/\[[@*]\]/g, "[]")))
      t2(losses, "bash/param-expansion",
        "parameter expansion form (#/% trim, @ transform, :?/: =) is native-only in this subset");
    const tpl = c
      .replace(/\$\(([^)]*)\)/g, "${$($1)}")
      .replace(/\$\{([^}]*)\}/g, "${$1}")
      .replace(/\$([A-Za-z_]\w*)/g, "${$1}")
      .replace(/\$([0-9])/g, "${__arg$1}");
    return "`" + tpl + "`";
  });
  if (losses.tier === "T2") return { module: { decls: [] }, losses };
  const p = makeParser(src, "bash");
  p.toks = expandDollarToks(p.toks);
  p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false } };

  const TEST_OPS: Record<string, string> = {
    "-eq": "==", "-ne": "!=", "-lt": "<", "-le": "<=", "-gt": ">", "-ge": ">=",
  };
  // $ forms + $( ) + $(( )) + ${ } + (array) primary hook
  p.primaryHook = (pp) => {
    if (pp.is("#") && pp.peek(1).kind === "ident") {
      // ${#xs[@]} inside a template part: #xs[@]
      pp.next();
      const name = pp.ident();
      if (pp.is("[") && pp.peek(1).value === "@") { pp.next(); pp.next(); pp.expect("]"); }
      return { kind: "call", callee: { kind: "name", name: "len" },
        args: [{ kind: "name", name }] };
    }
    if (pp.peek().kind === "ident" && pp.peek(1).value === "[" &&
        (pp.peek(2).kind === "num" || pp.peek(2).kind === "ident") &&
        pp.peek(3).value === "]") {
      const name = pp.ident();
      pp.next();
      const idx = pp.parseExpr();
      pp.expect("]");
      return { kind: "index", object: { kind: "name", name }, index: idx };
    }
    if (pp.peek().kind === "ident" && pp.peek(1).value === "[" &&
        pp.peek(2).value === "@") {
      // xs[@] inside a template part: whole array
      const name = pp.ident();
      pp.next(); pp.next(); pp.expect("]");
      return { kind: "name", name };
    }
    if (pp.is("$")) {
      const n = pp.peek(1);
      if (n.value === "(" && pp.peek(2).value === "(") { // $(( arith ))
        pp.next(); pp.next(); pp.next();
        const e = pp.parseExpr();
        pp.expect(")"); pp.expect(")");
        return e;
      }
      if (n.value === "(") { // $(cmd args)
        pp.next(); pp.next();
        const cmd = pp.ident();
        const args: Expr[] = [];
        while (!pp.is(")") && !pp.eof()) args.push(commandArg(pp));
        pp.expect(")");
        return { kind: "call", callee: { kind: "name", name: cmd }, args };
      }
      if (n.value === "{") { // ${...}
        pp.next(); pp.next();
        if (pp.is("!")) {
          pp.next();
          const name = pp.ident();
          while (!pp.eof() && !pp.is("}")) pp.next();
          pp.expect("}");
          t2(losses, "bash/param-expansion",
            `\${!${name}} indirect expansion is native-only in this subset`);
          return { kind: "name", name };
        }
        if (pp.match("#")) { // ${#xs[@]} / ${#s}
          const name = pp.ident();
          if (pp.is("[") ) { pp.next(); pp.next(); pp.expect("]"); } // [@]
          pp.expect("}");
          return { kind: "call", callee: { kind: "name", name: "len" },
            args: [{ kind: "name", name }] };
        }
        if (pp.peek().kind === "num") {
          const idx = pp.next().value;
          pp.expect("}");
          return { kind: "name", name: `__arg${idx}` };
        }
        const name = pp.ident();
        const self: Expr = { kind: "name", name };
        if (pp.match("[")) {
          if (pp.match("@") || pp.match("*")) {
            pp.expect("]");
            if (pp.match(":")) { // ${xs[@]:off:len} slice
              const off = pp.parseExpr();
              let to: Expr = { kind: "null" };
              if (pp.match(":")) {
                const len = pp.parseExpr();
                to = off.kind === "int" && len.kind === "int"
                  ? { kind: "int", value: off.value + len.value }
                  : { kind: "binary", op: "+", left: off, right: len };
              }
              pp.expect("}");
              t1(losses, "bash/param-slice", "array slice expansion lowered to slice()");
              return { kind: "call", callee: { kind: "name", name: "slice" },
                args: [self, off, to] };
            }
            pp.expect("}");
            return self;
          }
          const idx = pp.parseExpr();
          pp.expect("]"); pp.expect("}");
          return { kind: "index", object: self, index: idx };
        }
        // parameter expansion operators
        const wordArg = (stopSlash = false): Expr => {
          // bare word / number / $var / "str" until } (or / in replace)
          if (pp.is("$")) return pp.parseUnary();
          const t = pp.peek();
          if (t.kind === "str" || t.kind === "interp") return pp.parseUnary();
          let value = "";
          while (!pp.eof() && pp.peek().value !== "}" &&
                 !(stopSlash && pp.peek().value === "/"))
            value += pp.next().value;
          return /^-?\d+$/.test(value)
            ? { kind: "int", value: parseInt(value, 10) }
            : { kind: "string", value };
        };
        // ${x:-d} vs ${x: -1}: the - must touch the colon for default;
        // a spaced - is a negative substring offset.
        if (pp.is(":") && ["-", "+", "?", "="].includes(pp.peek(1).value) &&
            pp.peek(1).span.start === pp.peek().span.end) {
          pp.next();
          const op = pp.next().value;
          const w = wordArg();
          pp.expect("}");
          if (op === "-") {
            t1(losses, "bash/param-default",
              "${x:-d} lowered to x || d (unset and empty both take the default)");
            return { kind: "binary", op: "||", left: self, right: w };
          }
          if (op === "+") {
            t1(losses, "bash/param-alt",
              "${x:+a} lowered to a ternary on non-empty");
            return { kind: "ternary",
              cond: { kind: "binary", op: "!=", left: self,
                right: { kind: "string", value: "" } },
              then: w, else: { kind: "string", value: "" } };
          }
          t2(losses, "bash/param-expansion",
            `\${${name}:${op}...} (${op === "?" ? "error-if-unset" : "assign-default"}) is native-only in this subset`);
          return self;
        }
        if (pp.is("-") || pp.is("+")) {
          const op = pp.next().value;
          const w = wordArg();
          pp.expect("}");
          if (op === "-") {
            t1(losses, "bash/param-default",
              "${x-d} lowered to x ?? d (only unset takes the default)");
            return { kind: "binary", op: "??", left: self, right: w };
          }
          t1(losses, "bash/param-alt", "${x+a} lowered to a ternary on set");
          return { kind: "ternary",
            cond: { kind: "binary", op: "!=", left: self,
              right: { kind: "null" } },
            then: w, else: { kind: "string", value: "" } };
        }
        if (pp.is("/")) {
          pp.next();
          let all = false;
          if (pp.is("__ALL__")) { pp.next(); all = true; pp.expect("/"); }
          const a = wordArg(true);
          pp.expect("/");
          const b = wordArg();
          pp.expect("}");
          t1(losses, "bash/param-replace",
            `\${${name}${all ? "//" : "/"}a/b} lowered to ${all ? "replaceAll" : "replace"} (literal pattern)`);
          return { kind: "call",
            callee: { kind: "member", object: self,
              name: all ? "replaceAll" : "replace" }, args: [a, b] };
        }
        if (pp.is("^") || pp.is(",")) {
          const up = pp.is("^");
          const mark = pp.next().value;
          if (!pp.match(mark)) {
            while (!pp.eof() && !pp.is("}")) pp.next();
            pp.expect("}");
            t2(losses, "bash/param-expansion",
              `\${${name}${mark}} first-character case change is native-only in this subset`);
            return self;
          }
          pp.expect("}");
          t1(losses, "bash/param-case",
            `\${${name}${up ? "^^" : ",,"}} lowered to ${up ? "toUpperCase" : "toLowerCase"}()`);
          return { kind: "call",
            callee: { kind: "member", object: self,
              name: up ? "upper" : "lower" }, args: [] };
        }
        if (pp.is(":")) { // ${x:off[:len]} substring
          pp.next();
          const off = pp.parseExpr();
          let to: Expr = { kind: "null" };
          if (pp.match(":")) {
            const len = pp.parseExpr();
            to = off.kind === "int" && len.kind === "int"
              ? { kind: "int", value: off.value + len.value }
              : { kind: "binary", op: "+", left: off, right: len };
          }
          pp.expect("}");
          t1(losses, "bash/param-substring",
            "${x:off:len} lowered to slice() (byte offsets in Bash)");
          return { kind: "call", callee: { kind: "name", name: "slice" },
            args: [self, off, to] };
        }
        if (["#", "%", "@"].includes(pp.peek().value)) {
          const op = pp.next().value;
          while (!pp.eof() && !pp.is("}")) pp.next();
          pp.expect("}");
          t2(losses, "bash/param-expansion",
            `\${${name}${op}...} (${op === "@" ? "@ transform" : "prefix/suffix trim"}) is native-only in this subset`);
          return self;
        }
        pp.expect("}");
        return self;
      }
      if (n.kind === "ident") { pp.next(); return { kind: "name", name: pp.ident() }; }
      if (n.kind === "num") { pp.next(); return { kind: "name", name: `__arg${pp.next().value}` }; }
      if (n.value === "@" || n.value === "*") {
        pp.next(); pp.next();
        t2(losses, "bash/argv-all", "$@/$* expansion is native-only in this subset");
        return { kind: "name", name: "__argv" };
      }
      if (n.value === "#") {
        pp.next(); pp.next();
        t2(losses, "bash/argc", "$# is native-only in this subset");
        return { kind: "name", name: "__argc" };
      }
      if (n.value === "?") {
        pp.next(); pp.next();
        t2(losses, "bash/status", "$? exit status is native-only in this subset");
        return { kind: "name", name: "__status" };
      }
      return null;
    }
    if (pp.is("(")) {
      // array literal (1 2 3) — only when items are space-separated atoms
      const save = pp.pos;
      pp.next();
      const items: Expr[] = [];
      let ok = true;
      while (!pp.is(")") && !pp.eof()) {
        const before = pp.pos;
        try { items.push(commandArg(pp)); } catch { ok = false; break; }
        if (pp.pos === before) { ok = false; break; }
        pp.match(",");
      }
      if (ok && pp.match(")")) return { kind: "array", items };
      pp.pos = save;
      return null;
    }
    return null;
  };
  const expr = (pp: Parser) => pp.parseExpr();
  /** One command argument: $var, "str", number, bare word -> string. */
  function commandArg(pp: Parser): Expr {
    const t = pp.peek();
    if (t.kind === "num" || t.kind === "str") {
      // literal only: parseUnary would read a following [..]/(..) as
      // index/call (assoc values, next-line (( )), case patterns)
      pp.next();
      return t.kind === "num"
        ? { kind: t.value.includes(".") ? "float" : "int",
            value: parseFloat(t.value) } as Expr
        : { kind: "string", value: t.value };
    }
    if (t.kind === "ident" && !t.value.startsWith("$") &&
        !["then", "do", "fi", "done", "else", "elif"].includes(t.value)) {
      // bare word argument (echo hi) — but a lone ident could be a var in
      // arithmetic contexts; commandArg is only used in command position.
      pp.next();
      return { kind: "string", value: t.value };
    }
    return pp.parseUnary();
  }
  /** Assignment RHS: lone bare word/path = string, else expression. */
  function assignValue(pp: Parser): Expr {
    const t = pp.peek();
    // x=5 then (( x++ )) on the next line: do not let parseExpr read
    // the (( as a call on the literal.
    if ((t.kind === "num" || t.kind === "str") &&
        pp.peek(1).span.line !== t.span.line) {
      pp.next();
      return t.kind === "num"
        ? { kind: "int", value: parseInt(t.value, 10) }
        : { kind: "string", value: t.value };
    }
    if (t.kind === "ident" && !["true", "false"].includes(t.value)) {
      const n = pp.peek(1);
      const endsValue = pp.eof() || n.span.line !== t.span.line ||
        [";", "}", "then", "do", "fi", "done", "else", "elif"].includes(n.value);
      if (endsValue) { pp.next(); return { kind: "string", value: t.value }; }
      // path-like run: foo/bar.txt, ./run.sh pieces joined without spaces
      if (["/", ".", "-", "_"].includes(n.value) &&
          n.span.start === t.span.end) {
        let value = pp.next().value;
        while (!pp.eof() && pp.peek().span.start ===
               pp.toks[pp.pos - 1]!.span.end &&
               (pp.peek().kind === "ident" || pp.peek().kind === "num" ||
                ["/", ".", "-", "_", ":"].includes(pp.peek().value)))
          value += pp.next().value;
        return { kind: "string", value };
      }
    }
    return expr(pp);
  }
  const STOPS = ["fi", "done", "else", "elif", "}", "esac"];

  const pending: Stmt[] = []; // statements to emit after the current one
  const prePending: Stmt[] = []; // statements to emit before it
  function block(known: Set<string>): Stmt[] {
    const body: Stmt[] = [];
    for (;;) {
      p.skipSemis();
      if (p.eof() || STOPS.includes(p.peek().value)) break;
      const s = stmt(known);
      body.push(...prePending.splice(0));
      if (s) body.push(s);
      body.push(...pending.splice(0));
    }
    return body;
  }
  function condition(known: Set<string>): Expr {
    let e = conditionOne(known);
    while (p.is("&&") || p.is("||")) {
      const op = p.next().value;
      e = { kind: "binary", op, left: e, right: conditionOne(known) };
    }
    return e;
  }
  function conditionOne(known: Set<string>): Expr {
    p.skipSemis();
    if (p.is("(") && p.peek(1).value === "(") { // (( arith ))
      p.next(); p.next();
      const e = expr(p);
      p.expect(")"); p.expect(")");
      return e;
    }
    if (p.is("[") && p.peek(1).value === "[") { // [[ test ]]
      p.next(); p.next();
      const e = testExpr();
      p.expect("]"); p.expect("]");
      return e;
    }
    if (p.is("[")) { // [ test ]
      p.next();
      const e = testExpr();
      p.expect("]");
      return e;
    }
    if (p.is("test")) { p.next(); return testExpr(); }
    // command condition: name args -> call, truthiness T1
    const s = stmtInner(known);
    t1(losses, "bash/command-cond", "command exit-status condition lowered to call truthiness");
    return s?.kind === "expr" ? s.expr : { kind: "bool", value: true };
  }
  function testExpr(): Expr {
    let e = testOne();
    for (;;) {
      if (p.is("&&") || p.is("||")) {
        const op = p.next().value;
        e = { kind: "binary", op, left: e, right: testOne() };
      } else if (p.is("-") && ["a", "o"].includes(p.peek(1).value)) {
        p.next();
        const op = p.next().value === "a" ? "&&" : "||";
        t1(losses, "bash/test-combinator", "-a/-o lowered to &&/||");
        e = { kind: "binary", op, left: e, right: testOne() };
      } else return e;
    }
  }
  function testOne(): Expr {
    if (p.match("!")) return { kind: "unary", op: "!", expr: testOne() };
    if (p.is("(")) {
      p.next();
      const e = testExpr();
      p.expect(")");
      return e;
    }
    // unary test flags: -z/-n lower; file/variable tests refuse by name
    if (p.is("-") && p.peek(1).kind === "ident" &&
        /^[a-zA-Z]$/.test(p.peek(1).value)) {
      const flag = p.peek(1).value;
      if (flag === "z" || flag === "n") {
        p.next(); p.next();
        const operand = p.parseUnary();
        return { kind: "binary", op: flag === "z" ? "==" : "!=",
          left: operand, right: { kind: "string", value: "" } };
      }
      p.next(); p.next();
      const operand = p.parseUnary();
      t2(losses, "bash/file-test",
        `test -${flag} (file/variable state) is native-only in this subset`);
      return operand;
    }
    const left = p.parseUnary();
    const t = p.peek();
    if (t.value === "-" && p.peek(1).kind === "ident" &&
        TEST_OPS[`-${p.peek(1).value}`]) {
      p.next();
      const op = TEST_OPS[`-${p.next().value}`]!;
      return { kind: "binary", op, left, right: p.parseUnary() };
    }
    if (t.value === "=" && p.peek(1).value === "~") {
      p.next(); p.next();
      while (!p.eof() && !["]", "&&", "||"].includes(p.peek().value)) p.next();
      t2(losses, "bash/regex-test", "[[ =~ ]] regex match is native-only in this subset");
      return left;
    }
    if (["==", "=", "!=", "<", ">"].includes(t.value)) {
      const op = p.next().value;
      // glob RHS: h* / *h / *h* / *.txt lower to string predicates;
      // any other glob shape refuses by name.
      const save = p.pos;
      let pat = "";
      let glob = false;
      while (!p.eof() && !["]", "&&", "||", ";"].includes(p.peek().value) &&
             (p.peek().kind === "ident" || p.peek().kind === "str" ||
              p.peek().kind === "num" ||
              ["*", "?", ".", "-", "_", "/"].includes(p.peek().value))) {
        if (["*", "?"].includes(p.peek().value)) glob = true;
        pat += p.next().value;
      }
      if (glob && (op === "==" || op === "=" || op === "!=")) {
        const neg = op === "!=";
        const core = pat.replace(/^\*/, "").replace(/\*$/, "");
        const method = pat.startsWith("*") && pat.endsWith("*") && pat.length > 1
          ? "contains" : pat.endsWith("*") ? "startsWith"
          : pat.startsWith("*") ? "endsWith" : null;
        if (method && !/[*?\[]/.test(core)) {
          t1(losses, "bash/glob-test",
            `[[ == ${pat} ]] lowered to ${method}()`);
          const pred: Expr = { kind: "call",
            callee: { kind: "member", object: left, name: method },
            args: [{ kind: "string", value: core }] };
          return neg ? { kind: "unary", op: "!", expr: pred } : pred;
        }
        t2(losses, "bash/glob-test",
          `glob pattern ${pat} in [[ ]] is native-only in this subset`);
        return left;
      }
      p.pos = save;
      return { kind: "binary", op: op === "=" ? "==" : op,
        left, right: p.parseUnary() };
    }
    return left;
  }

  function stmt(known: Set<string>): Stmt | null {
    let s = stmtInner(known);
    // cmd1 && cmd2 / cmd || exit 1 / [ test ] && echo: short-circuit
    // chains lower to ifs (exit-status truthiness is T1, named).
    while (s && (p.is("&&") || p.is("||"))) {
      const op = p.next().value;
      const rhs = stmtInner(known);
      if (!rhs) break;
      t1(losses, "bash/and-or",
        `${op} chain lowered to a conditional (exit-status truthiness)`);
      const lhs: Stmt = s;
      if (lhs.kind === "expr" && lhs.expr.kind === "call" &&
          flattenName(lhs.expr.callee) !== "print") {
        // command lhs: evaluated once, as the condition
        s = { kind: "if",
          cond: op === "&&" ? lhs.expr
            : { kind: "unary", op: "!", expr: lhs.expr },
          then: [rhs] };
      } else if (lhs.kind === "expr" &&
          !(lhs.expr.kind === "call" &&
            flattenName(lhs.expr.callee) === "print")) {
        // pure test / predicate lhs
        s = { kind: "if",
          cond: op === "&&" ? lhs.expr
            : { kind: "unary", op: "!", expr: lhs.expr },
          then: [rhs] };
      } else {
        // assignment/print/etc lhs always runs first, then the guard
        prePending.push(lhs);
        s = { kind: "if",
          cond: { kind: "bool", value: op === "&&" }, then: [rhs] };
      }
    }
    return s;
  }
  function stmtInner(known: Set<string>): Stmt | null {
    p.skipSemis();
    const t = p.peek();
    if (t.kind === "comment") { p.next(); return { kind: "comment", text: t.value }; }
    if (p.eof() || STOPS.includes(t.value)) return null;
    if (t.kind === "punct" && ["|", ">", "<", "&"].includes(t.value)) {
      t2(losses, "bash/operator", `shell operator ${t.value} (pipe/redirection/background) is native-only in this subset`);
      const line = t.span.line;
      while (!p.eof() && p.peek().span.line === line) p.next();
      return { kind: "comment", text: `slop T2 bash/operator ${t.value}` };
    }
    if (t.value === "[") {
      const e = conditionOne(known);
      return { kind: "expr", expr: e };
    }
    if (t.value === "case") {
      p.next();
      const subject = p.parseUnary();
      p.skipSemis(); p.expect("in");
      const cases: { values: Expr[] | null; body: Stmt[] }[] = [];
      for (;;) {
        p.skipSemis();
        if (p.is("esac")) { p.next(); break; }
        if (p.eof()) break;
        p.match("(");
        const values: Expr[] = [];
        let isDefault = false;
        for (;;) {
          // one pattern: tokens up to | or )
          let pat = "";
          let quoted = false;
          while (!p.eof() && !["|", ")"].includes(p.peek().value)) {
            if (p.peek().kind === "str") quoted = true;
            pat += p.next().value;
          }
          if (pat === "*" && !quoted) isDefault = true;
          else if (!quoted && /[*?\[]/.test(pat))
            t2(losses, "bash/case-glob",
              `case glob pattern ${pat} is native-only in this subset`);
          else values.push(/^-?\d+$/.test(pat)
            ? { kind: "int", value: parseInt(pat, 10) }
            : { kind: "string", value: pat });
          if (!p.match("|")) break;
        }
        p.expect(")");
        const body: Stmt[] = [];
        for (;;) {
          if (p.is(";") && p.peek(1).value === ";") {
            p.next(); p.next();
            if (p.is("&")) {
              t2(losses, "bash/case-fallthrough",
                "case ;& / ;;& fallthrough is native-only in this subset");
              while (p.is("&") || p.is(";")) p.next();
            }
            break;
          }
          if (p.is(";")) { p.next(); continue; }
          if (p.eof() || p.is("esac")) break;
          const bs = stmt(known);
          body.push(...prePending.splice(0));
          if (bs) body.push(bs);
          body.push(...pending.splice(0));
        }
        cases.push({ values: isDefault ? null : values, body });
      }
      t1(losses, "bash/case", "case/esac lowered to an if/else chain");
      let chain: Stmt[] | undefined =
        cases.find((c) => c.values === null)?.body;
      for (let ci = cases.length - 1; ci >= 0; ci--) {
        const c = cases[ci]!;
        if (c.values === null) continue;
        const cond: Expr = c.values.length ? c.values
          .map((v): Expr => ({ kind: "binary", op: "==",
            left: subject, right: v }))
          .reduce((a, b): Expr => ({ kind: "binary", op: "||",
            left: a, right: b }))
          : { kind: "bool", value: false };
        chain = [{ kind: "if", cond, then: c.body, else: chain }];
      }
      if (!chain?.length) return { kind: "comment", text: "case (no arms)" };
      if (chain.length > 1) pending.push(...chain.slice(1));
      return chain[0]!;
    }
    if (t.value === "if") {
      p.next();
      const cond = condition(known);
      p.skipSemis(); p.expect("then");
      const then = block(new Set(known));
      let els: Stmt[] | undefined;
      if (p.is("elif")) {
        p.toks[p.pos] = { ...p.peek(), value: "if" };
        els = [stmt(known)!];
        return { kind: "if", cond, then, else: els };
      }
      if (p.match("else")) els = block(new Set(known));
      p.expect("fi");
      return { kind: "if", cond, then, else: els };
    }
    if (t.value === "while" || t.value === "until") {
      p.next();
      let cond = condition(known);
      if (t.value === "until") cond = { kind: "unary", op: "!", expr: cond };
      p.skipSemis(); p.expect("do");
      const body = block(new Set(known));
      p.expect("done");
      return { kind: "while", cond, body };
    }
    if (t.value === "for") {
      p.next();
      if (p.is("(") && p.peek(1).value === "(") {
        p.next(); p.next();
        const arithStmt = (): Stmt | null => {
          if (p.peek().kind === "ident" &&
              ["=", "+=", "-=", "*=", "/="].includes(p.peek(1).value)) {
            const name = p.ident();
            const op = p.next().value;
            const value = expr(p);
            if (op === "=" && !known.has(name)) {
              known.add(name);
              return { kind: "let", name, mutable: true, init: value };
            }
            return { kind: "assign", target: { kind: "name", name }, op, value };
          }
          const e = expr(p);
          if (e.kind === "binary" && ["+=", "-="].includes(e.op))
            return { kind: "assign", target: e.left, op: e.op, value: e.right };
          return { kind: "expr", expr: e };
        };
        const init = arithStmt();
        p.expect(";");
        const cond = expr(p);
        p.expect(";");
        const step = arithStmt();
        p.expect(")"); p.expect(")");
        p.skipSemis(); p.expect("do");
        const body = block(new Set(known));
        p.expect("done");
        if (init?.kind === "let" && init.init && cond.kind === "binary" &&
            cond.left.kind === "name" && cond.left.name === init.name &&
            (cond.op === "<" || cond.op === "<="))
          return { kind: "forRange", name: init.name, from: init.init,
            to: cond.right, inclusive: cond.op === "<=", body };
        return { kind: "forC", init: init ?? undefined, cond,
          step: step ?? undefined, body };
      }
      const name = p.ident();
      p.expect("in");
      // "${xs[@]}" template / $xs / words / numbers until ; or do
      let iter: Expr;
      const it = p.peek();
      if (it.kind === "interp" || it.value === "$") {
        iter = p.parseUnary();
        if (iter.kind === "interp" && iter.parts.length === 1 &&
            typeof iter.parts[0] !== "string") iter = iter.parts[0] as Expr;
      } else {
        const items: Expr[] = [];
        while (!p.is(";") && !p.is("do") && !p.eof()) items.push(commandArg(p));
        iter = { kind: "array", items };
      }
      p.skipSemis(); p.expect("do");
      const body = block(new Set([...known, name]));
      p.expect("done");
      return { kind: "forEach", name, iter, body };
    }
    if (t.value === "return" || t.value === "exit") {
      p.next();
      const v = p.peek().span.line === t.span.line &&
        !STOPS.includes(p.peek().value) && p.peek().value !== ";"
        ? commandArg(p) : undefined;
      return { kind: "return", value: v };
    }
    if (t.value === "break" || t.value === "continue") {
      p.next(); return { kind: t.value as "break" };
    }
    if (t.value === "local" || t.value === "declare" || t.value === "readonly" ||
        t.value === "export" || t.value === "typeset") {
      const kw = p.next().value;
      let assoc = false;
      while (p.is("-")) {
        p.next();
        const flag = p.ident();
        if (flag.includes("A")) assoc = true;
      }
      const name = p.ident();
      if (p.match("=")) {
        if (assoc && p.is("(")) {
          p.next();
          const entries: { key: Expr; value: Expr }[] = [];
          while (!p.is(")") && !p.eof()) {
            p.expect("[");
            const key = p.peek().kind === "ident" && p.peek(1).value === "]"
              ? { kind: "string", value: p.ident() } as Expr
              : p.parseExpr();
            p.expect("]");
            p.expect("=");
            entries.push({ key, value: commandArg(p) });
          }
          p.expect(")");
          known.add(name);
          return { kind: "let", name, mutable: true, init: { kind: "map", entries } };
        }
        const init = assignValue(p);
        known.add(name);
        return { kind: "let", name, mutable: kw !== "readonly", init };
      }
      known.add(name);
      return { kind: "let", name, mutable: true };
    }
    if (t.value === "source" || (t.value === "." && p.peek(1).kind === "str")) {
      p.next();
      const s = p.next();
      t1(losses, "bash/source", "source lowered to import");
      return { kind: "expr", expr: { kind: "call",
        callee: { kind: "name", name: "__import" },
        args: [{ kind: "string", value: s.value }] } };
    }
    if (t.value === "set" && p.peek(1).value === "-") {
      const line = t.span.line;
      while (!p.eof() && p.peek().span.line === line) p.next();
      t1(losses, "bash/set", "set options dropped");
      return null;
    }
    if (t.value === "(" && p.peek(1).value === "(") { // (( x += 1 )) / (( x++ ))
      p.next(); p.next();
      if (p.peek().kind === "ident" && ["++", "--"].includes(p.peek(1).value)) {
        const name = p.ident();
        const op = p.next().value === "++" ? "+=" : "-=";
        p.expect(")"); p.expect(")");
        return { kind: "assign", target: { kind: "name", name }, op,
          value: { kind: "int", value: 1 } };
      }
      if (["++", "--"].includes(p.peek().value) &&
          p.peek(1).kind === "ident") {
        const op = p.next().value === "++" ? "+=" : "-=";
        const name = p.ident();
        p.expect(")"); p.expect(")");
        return { kind: "assign", target: { kind: "name", name }, op,
          value: { kind: "int", value: 1 } };
      }
      if (p.peek().kind === "ident" &&
          ["=", "+=", "-=", "*=", "/="].includes(p.peek(1).value)) {
        const name = p.ident();
        const op = p.next().value;
        const value = expr(p);
        p.expect(")"); p.expect(")");
        return { kind: "assign", target: { kind: "name", name }, op, value };
      }
      const e = expr(p);
      p.expect(")"); p.expect(")");
      if (e.kind === "binary" && ["+=", "-=", "*=", "/="].includes(e.op))
        return { kind: "assign", target: e.left, op: e.op, value: e.right };
      return { kind: "expr", expr: e };
    }
    // assignment x=... / xs[0]=... / x+=...
    if (t.kind === "ident" && ["=", "+=", "-=", "*=", "/="].includes(p.peek(1).value) &&
        p.peek(1).span.start === t.span.end) {
      const name = p.ident();
      const op = p.next().value;
      const value = op === "=" ? assignValue(p) : expr(p);
      if (op === "=" && !known.has(name)) {
        known.add(name);
        return { kind: "let", name, mutable: true, init: value };
      }
      return { kind: "assign", target: { kind: "name", name }, op, value };
    }
    if (t.kind === "ident" && p.peek(1).value === "[" ) {
      const save = p.pos;
      const name = p.ident(); p.next();
      const idx = expr(p); p.expect("]");
      if (["=", "+=", "-="].includes(p.peek().value)) {
        const op = p.next().value;
        return { kind: "assign",
          target: { kind: "index", object: { kind: "name", name }, index: idx },
          op, value: expr(p) };
      }
      p.pos = save;
    }
    // command: name args... (same line)
    if (t.kind === "ident") {
      const line = t.span.line;
      const name = p.ident();
      const args: Expr[] = [];
      while (!p.eof() && p.peek().span.line === line &&
             !STOPS.includes(p.peek().value) && p.peek().value !== ";" &&
             p.peek().value !== "&&" && p.peek().value !== "||" &&
             p.peek().value !== "then" && p.peek().value !== "do") {
        if (["|", ">", "<", "&"].includes(p.peek().value)) {
          t2(losses, "bash/operator", "pipe/redirection/background is native-only in this subset");
          while (!p.eof() && p.peek().span.line === line) p.next();
          break;
        }
        args.push(commandArg(p));
      }
      if (name === "echo" || name === "printf") {
        const printArgs = name === "printf" && args.length > 1 ? args.slice(1) : args;
        return { kind: "expr", expr: { kind: "call",
          callee: { kind: "name", name: "print" }, args: printArgs } };
      }
      if (!args.length) return { kind: "expr", expr: { kind: "call",
        callee: { kind: "name", name }, args } };
      return { kind: "expr", expr: { kind: "call",
        callee: { kind: "name", name }, args } };
    }
    const s = exprOrAssign(p, known, expr);
    return s;
  }

  const decls: Decl[] = [];
  const knownTop = new Set<string>();
  while (!p.eof()) {
    p.skipSemis();
    if (p.eof()) break;
    const t = p.peek();
    if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
    // fn: name() { } / function name [()] { }
    const save = p.pos;
    let fnName: string | undefined;
    if (p.is("function")) {
      p.next(); fnName = p.ident();
      if (p.is("(")) { p.next(); p.expect(")"); }
    } else if (t.kind === "ident" && p.peek(1).value === "(" && p.peek(2).value === ")") {
      fnName = p.ident(); p.next(); p.next();
    }
    if (fnName && p.is("{")) {
      p.next();
      const known = new Set<string>();
      const body = block(known);
      p.expect("}");
      // param recovery: leading local x="$1" / x=$1 lets -> params
      const params: Param[] = [];
      let rest = body;
      while (rest.length) {
        const first = rest[0]!;
        const init = first.kind === "let" ? first.init : undefined;
        const interpParts = init?.kind === "interp"
          ? init.parts.filter((x) => x !== "") : [];
        const argName = init?.kind === "name" ? init.name
          : interpParts.length === 1 && typeof interpParts[0] !== "string" &&
            (interpParts[0] as Expr).kind === "name"
            ? ((interpParts[0] as Expr) as { name: string }).name : undefined;
        if (first.kind === "let" && argName === `__arg${params.length + 1}`) {
          params.push({ name: first.name });
          rest = rest.slice(1);
        } else break;
      }
      // remaining __argN references -> argN params
      const bodyStr = JSON.stringify(rest);
      const maxArg = Math.max(0, ...[...bodyStr.matchAll(/__arg(\d+)/g)].map((m) => Number(m[1])));
      for (let i = params.length + 1; i <= maxArg; i++) params.push({ name: `arg${i}` });
      const fixedBody = JSON.parse(JSON.stringify(rest).replace(/__arg(\d+)/g, "arg$1")) as Stmt[];
      // echo-as-return: last stmt echo expr in a fn that is called for value
      // is ambiguous with print; keep print (emit side T1 documents bridge).
      decls.push({ kind: "fn", name: fnName, params, body: fixedBody, exported: true });
      continue;
    }
    p.pos = save;
    const s = stmt(knownTop);
    for (const pre of prePending.splice(0)) pushMain(decls, pre);
    if (s) {
      if (s.kind === "expr" && s.expr.kind === "call" &&
          flattenName(s.expr.callee) === "__import" &&
          s.expr.args[0]?.kind === "string")
        decls.push({ kind: "import", source: (s.expr.args[0] as { value: string }).value });
      else pushMain(decls, s);
    }
    for (const post of pending.splice(0)) pushMain(decls, post);
  }
  // quoted-${...} markers -> the same IR the unquoted hook builds
  const fixMarkers = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(fixMarkers);
    if (!node || typeof node !== "object") return node;
    const o = node as Record<string, unknown>;
    const fixed: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) fixed[k] = fixMarkers(v);
    if (fixed.kind === "call" &&
        (fixed.callee as { kind?: string })?.kind === "name") {
      const fn = (fixed.callee as { name: string }).name;
      const args = fixed.args as Expr[];
      const self = args[0]!;
      if (fn === "__heredoc_literal" && self.kind === "string")
        return { kind: "string",
          value: Buffer.from(self.value, "base64").toString("utf8") };
      if (fn === "__param_default" || fn === "__param_default_unset") {
        t1(losses, "bash/param-default",
          "parameter default lowered to || / ?? (unset vs empty preserved)");
        return { kind: "binary",
          op: fn === "__param_default" ? "||" : "??",
          left: self, right: args[1] };
      }
      if (fn === "__param_alt" || fn === "__param_alt_unset") {
        t1(losses, "bash/param-alt", "parameter alternate lowered to a ternary");
        return { kind: "ternary",
          cond: { kind: "binary", op: "!=", left: self,
            right: fn === "__param_alt"
              ? { kind: "string", value: "" } : { kind: "null" } },
          then: args[1], else: { kind: "string", value: "" } };
      }
      if (fn === "__param_replace" || fn === "__param_replace_all") {
        t1(losses, "bash/param-replace",
          "parameter replacement lowered to replace/replaceAll (literal pattern)");
        return { kind: "call",
          callee: { kind: "member", object: self,
            name: fn === "__param_replace_all" ? "replaceAll" : "replace" },
          args: args.slice(1) };
      }
      if (fn === "__param_upper" || fn === "__param_lower") {
        t1(losses, "bash/param-case", "parameter case change lowered to a method call");
        return { kind: "call",
          callee: { kind: "member", object: self,
            name: fn === "__param_upper" ? "upper" : "lower" },
          args: [] };
      }
      if (fn === "__param_substr") {
        t1(losses, "bash/param-substring",
          "parameter substring lowered to slice() (byte offsets in Bash)");
        const off = args[1]!, len = args[2];
        return { kind: "call", callee: { kind: "name", name: "slice" },
          args: [self, off, len && off.kind === "int" && len.kind === "int"
            ? { kind: "int", value: off.value + len.value }
            : len ? { kind: "binary", op: "+", left: off, right: len }
            : { kind: "null" }] };
      }
    }
    return fixed;
  };
  return { module: unwrapInterp(fixMarkers({ decls }) as Module), losses };
}

export const bash = definePreset({
  schema: "slop.preset/1", id: "lang/bash", name: "Bash", extensions: ["bash", "sh"],
  // 64-bit wrapping arithmetic, truncating division, byte strings;
  // no heap/GC model in the schema: manual is the honest closest value
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "c-like",
    null: "none", string: "bytes", async: "none", memory: "manual" },
  lift: bashLift, emit: bashEmit,
});

// ============================================================= PowerShell
const psTypes: TypeTable = {
  int: "int", float: "double", bool: "bool", string: "string",
  void: "void", any: "object",
  arrayOf: () => "array",
  mapOf: () => "hashtable",
  optionOf: (of) => of,
  namedArgs: (n) => n,
};
const psTypeOpts = (losses: Losses): TypeParseOpts => ({
  kinds: typeKinds(psTypes, { long: T.int, float: T.float }),
  lang: "powershell", losses,
});

function psLift(source: string) {
  const losses = new Losses();
  scanT2(source, "powershell", losses, [
    [/\bInvoke-Expression\b|\biex\b/, "invoke-expression", "Invoke-Expression is native-only"],
    [/\bInvoke-Command\b|\bEnter-PSSession\b/, "remoting", "remoting is native-only"],
    [/\|\s*(Where-Object|ForEach-Object|Select-Object|Sort-Object)\b/, "pipeline", "object pipelines are native-only in this subset"],
    [/(^|[^|])\|(?![|])/, "pipeline", "object pipelines are native-only in this subset"],
    [/(^|\s)(>>?|\d+>|\*>)/, "redirect", "redirection is native-only in this subset (PowerShell comparison is -gt, not >)"],
    [/-(match|notmatch)\b/, "regex-match", "-match regex matching is native-only in this subset"],
    [/-(is|isnot|as)\b/, "type-test", "-is/-as type tests are native-only in this subset"],
    [/(^|[;\n{])\s*trap\b/, "trap", "trap is native-only in this subset"],
  ]);
  if (losses.tier === "T2") return { module: { decls: [] }, losses };
  let src = commentsToSlash(source, ["#"]);
  // $ErrorActionPreference = 'Stop' is set -e-like: dropped, named T1.
  if (/\$ErrorActionPreference\s*=/.test(src)) {
    t1(losses, "powershell/error-action",
      "$ErrorActionPreference dropped; fail-fast mode is not modelled");
    src = src.replace(/^.*\$ErrorActionPreference\s*=.*$/m, "");
  }
  // integer ranges 1..3 expand when literal+bounded (named T1);
  // non-literal ranges refuse by name instead of misparsing.
  src = src.replace(/(\d+)\.\.(\d+)/g, (_m, a: string, b: string) => {
    const from = parseInt(a, 10), to = parseInt(b, 10);
    if (Math.abs(to - from) > 1000) {
      t2(losses, "powershell/range", `range ${a}..${b} too large to expand`);
      return "@()";
    }
    t1(losses, "powershell/range", `range ${a}..${b} expanded to an array literal`);
    const items: number[] = [];
    for (let v = from; from <= to ? v <= to : v >= to; v += from <= to ? 1 : -1)
      items.push(v);
    return `@(${items.join(", ")})`;
  });
  if (/\$\w+\.\./.test(src) || /\.\.\$\w+/.test(src))
    t2(losses, "powershell/range",
      "non-literal range is native-only in this subset");
  // $y = if (cond) { a } else { b } -> ternary (simple branches only)
  src = src.replace(
    /(\$\w+\s*=\s*)if\s*\(([^()]*)\)\s*\{\s*([^{}]+?)\s*\}\s*else\s*\{\s*([^{}]+?)\s*\}/g,
    (_m, pre: string, cond: string, a: string, b: string) => {
      t1(losses, "powershell/if-expr", "if-expression lowered to a ternary");
      return `${pre}(${cond} ? ${a} : ${b})`;
    });
  if (losses.tier === "T2") return { module: { decls: [] }, losses };
  // Operator forms with no IR operator spelling, simple-operand forms
  // only: $x -like 'h*', $xs -contains 'a', 'a' -in $xs, $xs -join ',',
  // $s -split ',', $s -replace 'a','b'. Anything left over refuses.
  {
    const operand = String.raw`(\$[A-Za-z_]\w*(?:\[[^\]]*\])?|'[^']*'|"[^"]*"|-?\d+)`;
    const ops: [string, string][] = [
      ["notlike", "__ps_notlike"], ["like", "__ps_like"],
      ["notcontains", "__ps_notcontains"], ["contains", "__ps_contains"],
      ["notin", "__ps_notin"], ["in", "__ps_in"],
      ["join", "__ps_join"], ["split", "__ps_split"],
    ];
    for (const [op, marker] of ops)
      src = src.replace(new RegExp(`${operand}\\s+-${op}\\s+${operand}`, "g"),
        `${marker}($1, $2)`);
    src = src.replace(new RegExp(
      `${operand}\\s+-replace\\s+('[^']*'|"[^"]*")\\s*,\\s*('[^']*'|"[^"]*")`, "g"),
      "__ps_replace($1, $2, $3)");
    if (/-(like|notlike|contains|notcontains|in|notin|join|split|replace)\b/.test(src))
      t2(losses, "powershell/operator-form",
        "operator form with a complex operand is native-only in this subset");
    if (losses.tier === "T2") return { module: { decls: [] }, losses };
  }
  src = mapStrings(src, (content, q) => {
    if (q !== '"' || !content.includes("$")) return null;
    const tpl = content
      .replace(/\$\(([^()]*)\)/g, (_m, inner: string) =>
        "${" + inner.replace(/\$([A-Za-z_]\w*)/g, "$1") + "}")
      .replace(/\$\{([^}]*)\}/g, "${$1}")
      .replace(/\$([A-Za-z_]\w*)/g, "${$1}");
    return "`" + tpl + "`";
  });
  const p = makeParser(src, "powershell");
  p.bitwise = true; // -shl/-shr/-band/-bor/-bxor token-transformed below
  p.ternary = true; // if-expression transform above
  p.toks = expandDollarToks(p.toks);
  p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    null: { kind: "null" } };
  // token transforms: $x -> x, $true/$false/$null, -eq -> ==, -and -> &&, @( -> [, @{ -> {
  const toks: Tok[] = [];
  const parenStack: boolean[] = []; // true = @( array paren
  for (let i = 0; i < p.toks.length; i++) {
    const t = p.toks[i]!, n = p.toks[i + 1];
    if (t.kind === "ident" && n?.value === "-" && p.toks[i + 2]?.kind === "ident" &&
        /^[A-Z]/.test(t.value) && /^[A-Z]/.test(p.toks[i + 2]!.value)) {
      toks.push({ ...t, value: `${t.value}-${p.toks[i + 2]!.value}` });
      i += 2; continue;
    }
    if (t.value === "$" && n?.kind === "ident") {
      if (["true", "false", "null"].includes(n.value.toLowerCase()))
        toks.push({ ...n, value: n.value.toLowerCase() });
      else toks.push(n);
      i++; continue;
    }
    if (t.value === "-" && n?.kind === "ident") {
      const ops: Record<string, string> = {
        eq: "==", ne: "!=", lt: "<", le: "<=", gt: ">", ge: ">=",
        and: "&&", or: "||", not: "!",
        shl: "<<", shr: ">>", band: "&", bor: "|", bxor: "^", bnot: "~",
      };
      if (ops[n.value]) { toks.push({ ...t, value: ops[n.value]! }); i++; continue; }
    }
    if (t.value === "@" && n?.value === "(") {
      toks.push({ ...t, value: "[" }); parenStack.push(true); i++; continue;
    }
    if (t.value === "@" && n?.value === "{") { toks.push({ ...t, value: "{" }); i++; continue; }
    if (t.value === "(") parenStack.push(false);
    if (t.value === ")" && parenStack.pop()) { toks.push({ ...t, value: "]" }); continue; }
    toks.push(t);
  }
  p.toks = toks;
  p.primaryHook = (pp) => {
    if (pp.is("(") && pp.peek(1).kind === "ident" &&
        pp.peek(2).value !== ")" &&
        !["+", "-", "*", "/", "%", "==", "!=", "<", ">", "<=", ">=", "&&", "||", ".", "["].includes(pp.peek(2).value)) {
      // (add 2 3) command call in parens
      pp.next();
      const name = pp.ident();
      const args: Expr[] = [];
      while (!pp.is(")") && !pp.eof()) args.push(pp.parseUnary());
      pp.expect(")");
      return { kind: "call", callee: { kind: "name", name }, args };
    }
    if (pp.is("{")) { // hashtable @{a = 1} -> {a = 1} after transform
      const save = pp.pos;
      pp.next();
      if (pp.is("}")) { pp.next(); return { kind: "map", entries: [] }; }
      if (pp.peek().kind === "ident" && pp.peek(1).value === "=") {
        const entries: { key: Expr; value: Expr }[] = [];
        do {
          const k = pp.ident(); pp.expect("=");
          entries.push({ key: { kind: "string", value: k }, value: pp.parseExpr() });
          pp.skipSemis();
        } while (pp.peek().kind === "ident" && pp.peek(1).value === "=");
        pp.expect("}");
        return { kind: "map", entries };
      }
      pp.pos = save;
      return null;
    }
    if (pp.is("[") && pp.peek(1).kind === "ident" && pp.peek(2).value === "]") {
      // [int]$x cast -> int(x); [string] etc.
      const typeName = pp.peek(1).value;
      pp.next(); pp.next(); pp.next();
      const inner = pp.parseUnary();
      const fn = typeName === "int" ? "int" : typeName === "double" ? "float"
        : typeName === "string" ? "str" : null;
      if (fn) return { kind: "call", callee: { kind: "name", name: fn }, args: [inner] };
      t1(losses, "powershell/cast", `[${typeName}] cast dropped`);
      return inner;
    }
    return null;
  };
  const expr = (pp: Parser) => pp.parseExpr();
  const cfg: BraceTopCfg = {
    lang: "powershell", losses, typeOpts: psTypeOpts(losses),
    letKws: {}, paramStyle: "bare", structKws: ["class"],
    importKw: "Import-Module", typedLet: false, expr,
    extraStmt: (pp, known) => {
      if (pp.is("switch")) {
        pp.next();
        while (pp.is("-")) {
          pp.next();
          const flag = pp.ident();
          if (flag.toLowerCase() === "regex")
            t2(losses, "powershell/switch-regex",
              "switch -Regex is native-only in this subset");
          else if (flag.toLowerCase() !== "exact")
            t1(losses, "powershell/switch-flag",
              `switch -${flag} dropped; matching is exact/literal here`);
        }
        pp.expect("(");
        const subject = expr(pp);
        pp.expect(")");
        pp.expect("{");
        const cases: { value: Expr | null; body: Stmt[] }[] = [];
        while (!pp.is("}") && !pp.eof()) {
          pp.skipSemis();
          if (pp.is("}")) break;
          if (pp.is("{")) {
            t2(losses, "powershell/switch-scriptblock",
              "switch scriptblock condition arms are native-only in this subset");
            skipBalanced(pp, "{", "}");
            cases.push({ value: null,
              body: braceBlock(pp, cfg, new Set(known)) });
            continue;
          }
          const value = pp.is("default") ? (pp.next(), null) : pp.parseUnary();
          const body = braceBlock(pp, cfg, new Set(known))
            .filter((st) => st.kind !== "break");
          cases.push({ value, body });
        }
        pp.expect("}");
        t1(losses, "powershell/switch",
          "switch lowered to an if/else chain (no fallthrough in PowerShell)");
        let chain: Stmt[] | undefined =
          cases.find((c) => c.value === null)?.body;
        for (let ci = cases.length - 1; ci >= 0; ci--) {
          const c = cases[ci]!;
          if (c.value === null) continue;
          chain = [{ kind: "if",
            cond: { kind: "binary", op: "==", left: subject, right: c.value },
            then: c.body, else: chain }];
        }
        return chain?.[0] ?? { kind: "comment", text: "switch (no arms)" };
      }
      if (pp.is("try")) {
        pp.next();
        const body = braceBlock(pp, cfg, new Set(known));
        let catchBody: Stmt[] | undefined;
        let finallyBody: Stmt[] | undefined;
        pp.skipSemis();
        if (pp.is("catch")) {
          pp.next();
          if (pp.is("[")) { // [ExceptionType]
            while (!pp.is("]") && !pp.eof()) pp.next();
            pp.expect("]");
            t1(losses, "powershell/catch-type",
              "typed catch lowered to an untyped catch");
          }
          catchBody = braceBlock(pp, cfg, new Set(known));
          pp.skipSemis();
        }
        if (pp.is("finally")) {
          pp.next();
          finallyBody = braceBlock(pp, cfg, new Set(known));
        }
        return { kind: "try", body, catchName: "_", catchBody, finallyBody };
      }
      if (pp.is("do")) {
        pp.next();
        const body = braceBlock(pp, cfg, new Set(known));
        pp.skipSemis();
        const kw = pp.next().value; // while | until
        pp.expect("(");
        let cond = expr(pp);
        pp.expect(")");
        if (kw === "until")
          cond = { kind: "unary", op: "!", expr: cond };
        if (/"continue"/.test(JSON.stringify(body)))
          t2(losses, "powershell/do-while",
            "do/while with continue is native-only in this subset (continue would skip the condition check)");
        t1(losses, "powershell/do-while",
          `do/${kw} lowered to while(true) with a trailing condition guard`);
        return { kind: "while", cond: { kind: "bool", value: true },
          body: [...body, { kind: "if",
            cond: { kind: "unary", op: "!", expr: cond },
            then: [{ kind: "break" }] }] };
      }
      if (pp.is("throw")) {
        pp.next();
        const value = pp.is(";") || pp.is("}") || pp.eof()
          ? undefined : expr(pp);
        pp.skipSemis();
        return { kind: "throw", value };
      }
      if (pp.is("if")) {
        pp.next(); pp.expect("(");
        const cond = expr(pp); pp.expect(")");
        const then = braceBlock(pp, cfg, new Set(known));
        let els: Stmt[] | undefined;
        pp.skipSemis();
        if (pp.is("elseif")) {
          pp.toks[pp.pos] = { ...pp.peek(), value: "if" };
          els = [braceStmt(pp, cfg, known)!];
          return { kind: "if", cond, then, else: els };
        }
        if (pp.match("else")) els = braceBlock(pp, cfg, new Set(known));
        return { kind: "if", cond, then, else: els };
      }
      if (pp.is("foreach")) {
        pp.next(); pp.expect("(");
        const name = pp.ident();
        pp.expect("in");
        const iter = expr(pp);
        pp.expect(")");
        const body = braceBlock(pp, cfg, new Set([...known, name]));
        return { kind: "forEach", name, iter, body };
      }
      if (pp.is("Write-Host") || pp.is("Write-Output")) {
        pp.next();
        const args: Expr[] = [];
        if (!pp.is(";") && !pp.is("}") && !pp.eof()) {
          args.push(expr(pp));
          while (pp.match(",")) args.push(expr(pp));
        }
        pp.skipSemis();
        return { kind: "expr", expr: { kind: "call",
          callee: { kind: "name", name: "print" }, args } };
      }
      return undefined;
    },
    extraTop: (pp, decls) => {
      if (pp.is("switch") || pp.is("try") || pp.is("do") || pp.is("throw")) {
        // switch ($x) { } otherwise reads as a function declaration
        const st = cfg.extraStmt!(pp, new Set());
        if (st) pushMain(decls, st);
        return true;
      }
      if (pp.is("function")) {
        pp.next();
        const name = pp.ident();
        let params: Param[] = [];
        if (pp.is("(")) {
          pp.next();
          while (!pp.is(")") && !pp.eof()) {
            let type: Type | undefined;
            if (pp.is("[") && pp.peek(2).value === "]") {
              pp.next();
              type = psTypeOpts(losses).kinds[pp.next().value] ?? T.any;
              pp.expect("]");
            }
            const pname = pp.ident();
            const def = pp.match("=") ? expr(pp) : undefined;
            params.push({ name: pname, type, default: def });
            if (!pp.match(",")) break;
          }
          pp.expect(")");
        }
        pp.expect("{");
        if (pp.is("param")) {
          pp.next(); pp.expect("(");
          params = [];
          while (!pp.is(")") && !pp.eof()) {
            let type: Type | undefined;
            if (pp.is("[") && pp.peek(2).value === "]") {
              pp.next();
              type = psTypeOpts(losses).kinds[pp.next().value] ?? T.any;
              pp.expect("]");
            }
            const pname = pp.ident();
            const def = pp.match("=") ? expr(pp) : undefined;
            params.push({ name: pname, type, default: def });
            if (!pp.match(",")) break;
          }
          pp.expect(")");
          pp.skipSemis();
        }
        const known = new Set(params.map((x) => x.name));
        const body: Stmt[] = [];
        while (!pp.is("}") && !pp.eof()) {
          const s = braceStmt(pp, cfg, known);
          if (s) body.push(s);
        }
        pp.expect("}");
        decls.push({ kind: "fn", name, params, body, exported: true });
        return true;
      }
      if (pp.is("enum")) {
        pp.next(); const name = pp.ident();
        pp.expect("{");
        const variants: string[] = [];
        while (!pp.is("}") && !pp.eof()) {
          pp.skipSemis();
          if (pp.is("}")) break;
          variants.push(pp.ident());
          if (pp.match("=")) expr(pp);
        }
        pp.expect("}");
        decls.push({ kind: "enum", name, variants, exported: true });
        return true;
      }
      if (pp.is("New-Variable")) {
        pp.next();
        // -Name X -Value v -Option Constant
        let name = "", value: Expr = { kind: "null" };
        while (pp.is("-")) {
          pp.next();
          const flag = pp.ident();
          if (flag === "Name") name = pp.next().value;
          else if (flag === "Value") value = expr(pp);
          else pp.next();
        }
        pp.skipSemis();
        decls.push({ kind: "const", name, value, exported: true });
        return true;
      }
      return false;
    },
  };
  const decls = braceTop(p, cfg);
  const fixed = JSON.parse(JSON.stringify({ decls }, (_k, v) => {
    if (v && typeof v === "object" && v.kind === "member" &&
        ["Count", "Length"].includes(v.name))
      return { kind: "call", callee: { kind: "name", name: "len" }, args: [v.object] };
    if (v && typeof v === "object" && v.kind === "call" &&
        v.callee?.kind === "member") {
      const canon: Record<string, string> = {
        ToUpper: "upper", ToLower: "lower", Trim: "trim",
        Contains: "contains", StartsWith: "startsWith",
        EndsWith: "endsWith", Replace: "replaceAll", Split: "split",
        Join: "join", IndexOf: "indexOf",
      };
      if (canon[v.callee.name])
        return { ...v, callee: { ...v.callee, name: canon[v.callee.name] } };
      if (v.callee.name === "Substring" && v.args.length >= 1) {
        const off = v.args[0];
        const to = v.args[1]
          ? off.kind === "int" && v.args[1].kind === "int"
            ? { kind: "int", value: off.value + v.args[1].value }
            : { kind: "binary", op: "+", left: off, right: v.args[1] }
          : { kind: "null" };
        return { kind: "call", callee: { kind: "name", name: "slice" },
          args: [v.callee.object, off, to] };
      }
    }
    if (v && typeof v === "object" && v.kind === "call" &&
        v.callee?.kind === "name" &&
        String(v.callee.name).startsWith("__ps_")) {
      const [a, b, c] = v.args;
      const globPred = (neg: boolean) => {
        if (b?.kind !== "string") return v;
        const pat = b.value as string;
        const core = pat.replace(/^\*/, "").replace(/\*$/, "");
        const method = pat.startsWith("*") && pat.endsWith("*") && pat.length > 1
          ? "contains" : pat.endsWith("*") ? "startsWith"
          : pat.startsWith("*") ? "endsWith" : null;
        if (!method || /[*?\[]/.test(core)) {
          t2(losses, "powershell/like",
            `-like pattern ${pat} is native-only in this subset`);
          return a;
        }
        t1(losses, "powershell/like", `-like '${pat}' lowered to ${method}()`);
        const pred = { kind: "call",
          callee: { kind: "member", object: a, name: method },
          args: [{ kind: "string", value: core }] };
        return neg ? { kind: "unary", op: "!", expr: pred } : pred;
      };
      switch (v.callee.name) {
        case "__ps_like": return globPred(false);
        case "__ps_notlike": return globPred(true);
        case "__ps_contains": case "__ps_notcontains": {
          t1(losses, "powershell/contains", "-contains lowered to contains()");
          const pred = { kind: "call",
            callee: { kind: "member", object: a, name: "contains" },
            args: [b] };
          return v.callee.name === "__ps_notcontains"
            ? { kind: "unary", op: "!", expr: pred } : pred;
        }
        case "__ps_in": case "__ps_notin": {
          t1(losses, "powershell/contains", "-in lowered to contains()");
          const pred = { kind: "call",
            callee: { kind: "member", object: b, name: "contains" },
            args: [a] };
          return v.callee.name === "__ps_notin"
            ? { kind: "unary", op: "!", expr: pred } : pred;
        }
        case "__ps_join":
          t1(losses, "powershell/join", "-join lowered to join()");
          return { kind: "call",
            callee: { kind: "member", object: a, name: "join" }, args: [b] };
        case "__ps_split":
          t1(losses, "powershell/split", "-split lowered to split() (regex separator in PowerShell)");
          return { kind: "call",
            callee: { kind: "member", object: a, name: "split" }, args: [b] };
        case "__ps_replace":
          t1(losses, "powershell/replace",
            "-replace lowered to replaceAll() (regex pattern in PowerShell)");
          return { kind: "call",
            callee: { kind: "member", object: a, name: "replaceAll" },
            args: [b, c] };
      }
    }
    if (v && typeof v === "object" && v.kind === "call" &&
        v.callee?.kind === "name" && ["Write-Host", "Write-Output"].includes(v.callee.name))
      return { ...v, callee: { kind: "name", name: "print" } };
    return v;
  })) as Module;
  return { module: unwrapInterp(fixed), losses };
}

function psEmit(module: Module) {
  module = prepModule(module);
  const losses = new Losses();
  emitGate(module, "powershell", losses, { lambda: false, map: true, struct: true,
    enum: true, alias: false, try: true, throw: true });
  const sigs = fnSigs(module);
  if (hasTypes(module))
    t1(losses, "powershell/untyped", "most type annotations dropped; PowerShell is dynamic");
  const exprCfg = (env: Env): ExprCfg => ({
    lang: "powershell", nullLit: "$null", trueLit: "$true", falseLit: "$false",
    op: { "==": "-eq", "!=": "-ne", "<": "-lt", "<=": "-le", ">": "-gt",
      ">=": "-ge", "&&": "-and", "||": "-or", "//": "/", "**": "**",
      "<<": "-shl", ">>": "-shr", "&": "-band", "|": "-bor", "^": "-bxor" },
    comment: (t) => `# ${t}`,
    name: (n) => `$${n}`,
    unary: (op, inner) => op === "!" ? `-not ${inner}`
      : op === "~" ? `-bnot ${inner}` : `${op}${inner}`,
    call: (name, args, self) => {
      if (name.includes(".")) {
        const dot = name.lastIndexOf(".");
        const obj = name.slice(0, dot), method = name.slice(dot + 1);
        const psObj = obj.includes(".") ? obj : `$${obj}`;
        const argStr = args.map(self).join(", ");
        const methods: Record<string, string> = {
          upper: "ToUpper", toUpperCase: "ToUpper",
          lower: "ToLower", toLowerCase: "ToLower", trim: "Trim",
          contains: "Contains", includes: "Contains",
          startsWith: "StartsWith", endsWith: "EndsWith",
          replace: "Replace", replaceAll: "Replace",
          split: "Split", indexOf: "IndexOf",
        };
        if (method === "join")
          return `(${psObj} -join ${args[0] ? self(args[0]) : '","'})`;
        if (method === "push" || method === "append")
          return `${psObj} += ${args[0] ? self(args[0]) : "$null"}`;
        if (methods[method])
          return `${psObj}.${methods[method]}(${argStr})`;
        return `${psObj}.${method}(${argStr})`;
      }
      // lazy: eager args[0] crashed zero-arg unknown calls
      const std: Record<string, () => string> = {
        print: () => `Write-Output ${args.map(self).join(", ")}`,
        len: () => `${self(args[0]!)}.Count`,
        str: () => `[string]${self(args[0]!)}`,
        int: () => `[int]${self(args[0]!)}`,
        float: () => `[double]${self(args[0]!)}`,
        slice: () => args[2] && args[2].kind !== "null"
          ? `${self(args[0]!)}.Substring(${self(args[1]!)}, ` +
            `${args[1]!.kind === "int" && args[2].kind === "int"
              ? args[2].value - args[1].value
              : `(${self(args[2])} - ${self(args[1]!)})`})`
          : `${self(args[0]!)}.Substring(${self(args[1]!)})`,
      };
      if (std[name]) return std[name]!();
      return `(${name} ${args.map(self).join(" ")})`;
    },
    binary: (e, self) => {
      const parts = concatParts(e, env, sigs);
      if (parts) return `(${parts.map((x) => self(x)).join(" + ")})`;
      if (e.op === "**") {
        t1(losses, "powershell/pow", "** emitted as [math]::Pow");
        return `[math]::Pow(${self(e.left)}, ${self(e.right)})`;
      }
      return null;
    },
    interp: (parts, self) => '"' + parts.map((x) =>
      typeof x === "string" ? x.replace(/"/g, '`"').replace(/\$/g, "`$")
        : `\${${self(x).replace(/^\$/, "")}}`).join("") + '"',
    arrayLit: (items) => `@(${items.join(", ")})`,
    mapLit: (entries, raw) => `@{${entries.map(([k, v], i) => {
      const rk = raw[i]!.key;
      return rk.kind === "string" && /^[A-Za-z_]\w*$/.test(rk.value)
        ? `${rk.value} = ${v}` : `${k} = ${v}`;
    }).join("; ")}}`,
  });
  const stmtCfg = (env: Env): StmtCfg => {
    const expr = (e: Expr) => emitExpr(e, exprCfg(env));
    return braceStmts({
      expr, comment: (t) => `# ${t}`, semi: "",
      letDecl: (s) => `$${s.name} = ${s.init ? expr(s.init) : "$null"}`,
      assign: (s) => s.target.kind === "name"
        ? `$${s.target.name} ${s.op} ${expr(s.value)}`
        : `${expr(s.target)} ${s.op} ${expr(s.value)}`,
      returnStmt: (s) => `return${s.value ? " " + expr(s.value) : ""}`,
      exprStmt: (s) => expr(s.expr),
      ifStmt: (c, t, e, raw) => {
        if (e !== undefined && raw.else?.length === 1 && raw.else[0]!.kind === "if") {
          const inner = emitStmt(raw.else[0]!, stmtCfg(env));
          return `if (${c}) {\n${indent(t)}\n} else${inner}`;
        }
        return `if (${c}) {\n${indent(t)}\n}${e !== undefined ? ` else {\n${indent(e)}\n}` : ""}`;
      },
      forRange: (s, b) => `for ($${s.name} = ${expr(s.from)}; $${s.name} ${s.inclusive ? "-le" : "-lt"} ${expr(s.to)}; $${s.name}++) {\n${indent(b)}\n}`,
      forEach: (s, b) => `foreach ($${s.name} in ${expr(s.iter)}) {\n${indent(b)}\n}`,
      breakKw: "break", continueKw: "continue",
      tryStmt: (s, body) => {
        const catches = s.catches?.length ? s.catches
          : s.catchBody ? [{ name: s.catchName, type: s.catchType, body: s.catchBody }] : [];
        return `try {\n${indent(body(s.body))}\n}` +
          catches.map((c) => ` catch${c.type ? ` [${c.type}]` : ""} {\n${indent(body(c.body))}\n}`).join("") +
          (s.finallyBody ? ` finally {\n${indent(body(s.finallyBody))}\n}` : "");
      },
      throwStmt: (s) => `throw${s.value ? " " + expr(s.value) : ""}`,
    });
  };
  const out: string[] = [];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import": out.push(`Import-Module ${d.source}`); break;
      case "fn": {
        const env = bodyEnv(d.params, d.body, sigs);
        const cfg = stmtCfg(env);
        if (d.name === "_main") { out.push(emitStmts(d.body, cfg)); break; }
        const params = d.params.map((x) => `$${x.name}`).join(", ");
        out.push(`function ${d.name}(${params}) {\n${indent(emitStmts(d.body, cfg))}\n}`);
        break;
      }
      case "struct":
        out.push(`class ${d.name} {\n${d.fields.map((f) => `  [${typeStr(f.type, psTypes, T.int)}]$${f.name}`).join("\n")}\n}`);
        break;
      case "enum":
        out.push(`enum ${d.name} {\n${d.variants.map((v) => `  ${v}`).join("\n")}\n}`);
        break;
      case "const":
        out.push(`New-Variable -Name ${d.name} -Value ${emitExpr(d.value, exprCfg(new Map()))} -Option Constant`);
        break;
      case "comment": out.push(`# ${d.text}`); break;
      case "native": out.push(`# slop T2 native ${d.lang}: ${d.source}`); break;
      default: out.push(`# slop T2 powershell/${d.kind}`); break;
    }
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}

export const powershell = definePreset({
  schema: "slop.preset/1", id: "lang/powershell", name: "PowerShell",
  extensions: ["ps1", "psm1"],
  // overflow promotes toward double; / is float; empty/0/$null falsy
  semantics: { intOverflow: "float53", division: "float", truthiness: "python",
    null: "null", string: "utf16", async: "none", memory: "gc" },
  lift: psLift, emit: psEmit,
});

// =================================================================== Fish
function fishEmit(module: Module) {
  module = prepModule(module);
  const losses = new Losses();
  emitGate(module, "fish", losses, { lambda: false, map: false, struct: false,
    enum: true, alias: false });
  const sigs = fnSigs(module);
  const fnNames = new Set(sigs.keys());
  let returnNoted = false;
  if (hasTypes(module))
    t1(losses, "fish/untyped", "type annotations dropped; Fish is untyped");
  t1(losses, "fish/index-base", "array indexing rebased 0-based IR -> 1-based Fish");

  const math = (e: Expr, env: Env): string => {
    switch (e.kind) {
      case "int": case "float": return String(e.value);
      case "bool": return e.value ? "1" : "0";
      case "name": return `$${e.name}`;
      case "binary": return `(${math(e.left, env)} ${e.op === "//" ? "/" : e.op} ${math(e.right, env)})`;
      case "unary": return `${e.op}${math(e.expr, env)}`;
      case "index": return `$${arithName(e.object)}[${index1(e.index, env)}]`;
      case "member":
        return ["length", "count"].includes(e.name)
          ? `(count $${arithName(e.object)})`
          : `$${arithName(e.object)}_${e.name}`;
      case "call": {
        const flat = flattenName(e.callee);
        if (flat === "len") return `(count $${arithName(e.args[0]!)})`;
        if (flat === "int") return math(e.args[0]!, env);
        return `(${flat} ${e.args.map((a) => val(a, env)).join(" ")})`;
      }
      case "map": case "lambda": case "native": return "0";
      default: return val(e, env);
    }
  };
  const arithName = (e: Expr): string => e.kind === "name" ? e.name : val(e, new Map());
  const index1 = (e: Expr, env: Env): string =>
    e.kind === "int" ? String(e.value + 1) : `(math ${math(e, env)} + 1)`;
  const val = (e: Expr, env: Env): string => {
    if (e.kind === "call" && e.callee.kind === "name" &&
        e.callee.name === "slice" && e.args[0] && e.args[1]?.kind === "int") {
      const start = e.args[1].value + 1;
      const len = e.args[2]?.kind === "int"
        ? e.args[2].value - e.args[1].value : null;
      return `(string sub -s ${start}${len !== null ? ` -l ${len}` : ""} ${val(e.args[0], env)})`;
    }
    if (e.kind === "call" && e.callee.kind === "member" &&
        ["upper", "toUpperCase", "lower", "toLowerCase", "trim", "replace", "replaceAll", "join", "split"]
          .includes(e.callee.name)) {
      const obj = val(e.callee.object, env);
      if (["upper", "toUpperCase"].includes(e.callee.name)) return `(string upper ${obj})`;
      if (["lower", "toLowerCase"].includes(e.callee.name)) return `(string lower ${obj})`;
      if (e.callee.name === "trim") return `(string trim ${obj})`;
      if (e.callee.name === "join")
        return `(string join ${e.args[0] ? val(e.args[0], env) : '","'} ${obj})`;
      if (e.callee.name === "split")
        return `(string split ${e.args[0] ? val(e.args[0], env) : '","'} ${obj})`;
      return `(string replace ${e.callee.name === "replaceAll" ? "-a " : ""}` +
        `${e.args.map((a) => val(a, env)).join(" ")} ${obj})`;
    }
    if ((e.kind === "binary" && ["||", "&&", "??"].includes(e.op) &&
         (isStringy(e.left, env, sigs) || isStringy(e.right, env, sigs))) ||
        e.kind === "ternary") {
      t2(losses, "fish/conditional-expr",
        "conditional/default expression has no Fish value form in this subset");
      return '""';
    }
    if (e.kind === "string") return JSON.stringify(e.value);
    if (e.kind === "interp" || concatParts(e, env, sigs)) {
      const parts = e.kind === "interp" ? e.parts : concatParts(e, env, sigs)!;
      return '"' + parts.map((x) =>
        typeof x === "string" ? x.replace(/"/g, '\\"').replace(/\$/g, "\\$")
        : x.kind === "name" ? `$${x.name}`
        : x.kind === "string" ? x.value
        : isStringy(x, env, sigs) ? `$${arithName(x)}`
        : `(math ${math(x, env)})`).join("") + '"';
    }
    switch (e.kind) {
      case "name": return `$${e.name}`;
      case "int": case "float": return String(e.value);
      case "bool": return e.value ? "true" : "false";
      case "null": return '""';
      case "array": return e.items.map((i) => val(i, env)).join(" ");
      case "map": case "lambda": case "native": return '""';
      case "index": return `$${arithName(e.object)}[${index1(e.index, env)}]`;
      case "member": return `$${arithName(e.object)}_${e.name}`;
      case "call": {
        const flat = flattenName(e.callee);
        if (flat === "len") return `(count $${arithName(e.args[0]!)})`;
        if (flat === "str") return val(e.args[0]!, env);
        if (flat === "int") return `(math ${math(e.args[0]!, env)})`;
        return `(${flat} ${e.args.map((a) => val(a, env)).join(" ")})`;
      }
      default: return `(math ${math(e, env)})`;
    }
  };
  const cond = (e: Expr, env: Env): string => {
    if (e.kind === "call" && e.callee.kind === "member" &&
        ["startsWith", "endsWith", "includes", "contains"].includes(e.callee.name) &&
        e.args[0]?.kind === "string") {
      const pat = e.args[0].value;
      const glob = e.callee.name === "startsWith" ? `${pat}*`
        : e.callee.name === "endsWith" ? `*${pat}` : `*${pat}*`;
      return ["includes", "contains"].includes(e.callee.name) &&
          infer(e.callee.object, env, sigs).kind === "array"
        ? `contains ${JSON.stringify(pat)} ${val(e.callee.object, env)}`
        : `string match -q ${JSON.stringify(glob)} ${val(e.callee.object, env)}`;
    }
    if (e.kind === "binary" && e.right.kind === "string" &&
        e.right.value === "" && ["==", "!="].includes(e.op))
      return `test ${e.op === "==" ? "-z" : "-n"} ${val(e.left, env)}`;
    if (e.kind === "binary" && e.op === "&&")
      return `${cond(e.left, env)}; and ${cond(e.right, env)}`;
    if (e.kind === "binary" && e.op === "||")
      return `${cond(e.left, env)}; or ${cond(e.right, env)}`;
    if (e.kind === "unary" && e.op === "!") return `not ${cond(e.expr, env)}`;
    if (e.kind === "binary" && ["==", "!=", "<", "<=", ">", ">="].includes(e.op)) {
      const testOps: Record<string, string> = {
        "==": "=", "!=": "!=", "<": "-lt", "<=": "-le", ">": "-gt", ">=": "-ge",
      };
      const stringy = isStringy(e.left, env, sigs) || isStringy(e.right, env, sigs);
      const op = stringy && e.op === "==" ? "=" : stringy && e.op === "!=" ? "!="
        : testOps[e.op]!;
      return `test ${val(e.left, env)} ${op} ${val(e.right, env)}`;
    }
    if (e.kind === "bool") return e.value ? "true" : "false";
    return `test (math ${math(e, env)}) -ne 0`;
  };
  const stmts = (ss: Stmt[], env: Env, inFn: boolean): string =>
    ss.map((s) => stmt(s, env, inFn)).filter(Boolean).join("\n");
  const stmt = (s: Stmt, env: Env, inFn: boolean): string => {
    switch (s.kind) {
      case "let": {
        const local = inFn ? "set -l" : "set";
        if (s.init?.kind === "array")
          return `${local} ${s.name} ${s.init.items.map((i) => val(i, env)).join(" ")}`;
        return `${local} ${s.name} ${s.init ? val(s.init, env) : '""'}`;
      }
      case "assign": {
        if (s.target.kind === "index")
          return `set ${arithName(s.target.object)}[${index1(s.target.index, env)}] ${val(s.value, env)}`;
        const name = s.target.kind === "name" ? s.target.name : val(s.target, env);
        if (s.op !== "=")
          return `set ${name} (math $${name} ${s.op[0]} ${math(s.value, env)})`;
        return `set ${name} ${val(s.value, env)}`;
      }
      case "return": {
        if (!inFn) return s.value ? `exit ${val(s.value, env)}` : "exit 0";
        if (!returnNoted) {
          returnNoted = true;
          t1(losses, "fish/return-stdout",
            "function return value emitted via stdout; call sites capture with (...)");
        }
        return s.value ? `echo ${val(s.value, env)}` : "return 0";
      }
      case "expr": {
        const e = s.expr;
        if (e.kind === "call" && e.callee.kind === "member" &&
            ["push", "append", "unshift"].includes(e.callee.name) &&
            e.callee.object.kind === "name")
          return `set ${e.callee.name === "unshift" ? "-p" : "-a"} ${e.callee.object.name} ${e.args.map((a) => val(a, env)).join(" ")}`;
        if (e.kind === "call") {
          const flat = flattenName(e.callee);
          if (flat === "print") return `echo ${e.args.map((a) => val(a, env)).join(" ")}`;
          if (flat && fnNames.has(flat))
            return `${flat} ${e.args.map((a) => val(a, env)).join(" ")}`;
        }
        if (e.kind === "binary" && (e.op === "+=" || e.op === "-=") && e.left.kind === "name")
          return `set ${e.left.name} (math $${e.left.name} ${e.op[0]} ${math(e.right, env)})`;
        return val(e, env);
      }
      case "if": {
        const then = stmts(s.then, env, inFn);
        if (s.else?.length === 1 && s.else[0]!.kind === "if") {
          const inner = stmt(s.else[0]!, env, inFn);
          const elseIf = inner.replace(/^if /, "else if ").replace(/\nend$/, "");
          return `if ${cond(s.cond, env)}\n${indent(then)}\n${elseIf}\nend`;
        }
        return `if ${cond(s.cond, env)}\n${indent(then)}${s.else ? `\nelse\n${indent(stmts(s.else, env, inFn))}` : ""}\nend`;
      }
      case "while":
        return `while ${cond(s.cond, env)}\n${indent(stmts(s.body, env, inFn))}\nend`;
      case "forRange": {
        const end = s.inclusive ? val(s.to, env) : `(math ${math(s.to, env)} - 1)`;
        return `for ${s.name} in (seq ${val(s.from, env)} ${end})\n${indent(stmts(s.body, env, inFn))}\nend`;
      }
      case "forEach":
        return `for ${s.name} in ${val(s.iter, env)}\n${indent(stmts(s.body, env, inFn))}\nend`;
      case "forC": {
        const init = s.init ? stmt(s.init, env, inFn) + "\n" : "";
        const step = s.step ? "\n" + indent(stmt(s.step, env, inFn)) : "";
        return `${init}while ${s.cond ? cond(s.cond, env) : "true"}\n${indent(stmts(s.body, env, inFn))}${step}\nend`;
      }
      case "break": return "break";
      case "continue": return "continue";
      case "comment": return `# ${s.text}`;
      case "native": return `# slop T2 native ${s.lang}: ${s.source}`;
    }
  };
  const out: string[] = [];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import":
        t1(losses, "fish/source", "import emitted as source");
        out.push(`source ${JSON.stringify(d.source)}`);
        break;
      case "fn": {
        const env = bodyEnv(d.params, d.body, sigs);
        if (d.name === "_main") { out.push(stmts(d.body, env, false)); break; }
        if (d.params.some((x) => x.type?.kind === "map"))
          t2(losses, "fish/map-param", "map parameters cannot pass through Fish argv");
        d.params.forEach((x, i) => {
          if (x.type?.kind === "array" && i !== d.params.length - 1)
            t2(losses, "fish/array-param", "only a trailing array parameter can bind from Fish argv");
        });
        if (d.params.some((x) => x.type?.kind === "array"))
          t1(losses, "fish/array-param", "trailing array parameter bound from $argv slice");
        const locals = d.params.map((x, i) => x.type?.kind === "array"
          ? `  set -l ${x.name} $argv[${i + 1}..-1]`
          : `  set -l ${x.name} $argv[${i + 1}]`).join("\n");
        out.push(`function ${d.name}\n${locals ? locals + "\n" : ""}${indent(stmts(d.body, env, true))}\nend`);
        break;
      }
      case "enum":
        t1(losses, "fish/enum", "enum emitted as NAME_VARIANT integer variables");
        out.push(d.variants.map((v, i) => `set -g ${d.name}_${v} ${i}`).join("\n"));
        break;
      case "const":
        t1(losses, "fish/const", "const emitted as global variable (not enforced)");
        out.push(`set -g ${d.name} ${val(d.value, new Map())}`);
        break;
      case "comment": out.push(`# ${d.text}`); break;
      case "native": out.push(`# slop T2 native ${d.lang}: ${d.source}`); break;
      default: out.push(`# slop T2 fish/${d.kind}`); break;
    }
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}

function fishLift(source: string) {
  const losses = new Losses();
  scanT2(source, "fish", losses, [
    [/\beval\b/, "eval", "eval is native-only"],
    [/\bargparse\b/, "argparse", "argparse option parsing is native-only in this subset"],
    [/\bfunction\s+\w+\s+--on-event\b/, "event", "event handlers are native-only"],
    [/(^|[;\n])\s*trap\b/, "trap", "trap is native-only (fish has no trap; --on-signal is the native form)"],
  ]);
  if (losses.tier === "T2") return { module: { decls: [] }, losses };
  let src = source.replace(/^#!.*$/m, "");
  src = commentsToSlash(src, ["#"]);
  src = mapStrings(src, (content, q) => {
    if (q !== '"' || !content.includes("$")) return null;
    const tpl = content
      .replace(/\$\{([^}]*)\}/g, "${$1}")
      .replace(/\$([A-Za-z_]\w*)/g, "${$1}");
    return "`" + tpl + "`";
  });
  const p = makeParser(src, "fish");
  p.toks = expandDollarToks(p.toks);
  p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false } };
  t1(losses, "fish/index-base", "array indexing rebased 1-based Fish -> 0-based IR");
  p.primaryHook = (pp) => {
    if (pp.is("$")) {
      const n = pp.peek(1);
      if (n.kind === "ident") {
        pp.next();
        const name = pp.ident();
        if (pp.match("[")) {
          const idx = pp.parseExpr();
          pp.expect("]");
          const zero = idx.kind === "int" ? { kind: "int", value: idx.value - 1 } as Expr
            : { kind: "binary", op: "-", left: idx, right: { kind: "int", value: 1 } } as Expr;
          if (name === "argv")
            return { kind: "name", name: `__arg${idx.kind === "int" ? idx.value : "?"}` };
          return { kind: "index", object: { kind: "name", name }, index: zero };
        }
        return { kind: "name", name };
      }
      return null;
    }
    if (pp.is("(")) { // (math ...) / (count $xs) / (cmd args) / (seq a b)
      const save = pp.pos;
      pp.next();
      if (pp.is("math")) {
        pp.next();
        // math args may be one quoted string or bare tokens until )
        if (pp.peek().kind === "str" || pp.peek().kind === "interp") {
          const inner = pp.next().value;
          pp.expect(")");
          const sub = makeParser(inner.replace(/\$([A-Za-z_]\w*)/g, "$1"), "fish");
          sub.primaryHook = p.primaryHook;
          return sub.parseExpr();
        }
        const e = pp.parseExpr();
        pp.expect(")");
        return e;
      }
      if (pp.is("count")) {
        pp.next();
        const a = pp.parseUnary();
        pp.expect(")");
        return { kind: "call", callee: { kind: "name", name: "len" }, args: [a] };
      }
      if (pp.peek().kind === "ident") {
        const cmd = pp.ident();
        if (cmd === "string") {
          const sub = pp.ident();
          let all = false;
          const flags: Record<string, Expr> = {};
          const sargs: Expr[] = [];
          while (!pp.is(")") && !pp.eof()) {
            if (pp.is("-")) {
              pp.next();
              if (pp.is("-")) pp.next();
              const flag = pp.ident();
              if (flag === "a" || flag === "all") all = true;
              else if (["s", "start", "l", "length", "e", "end", "m", "max"]
                  .includes(flag))
                flags[flag] = pp.parseUnary();
              else if (flag !== "q" && flag !== "quiet")
                flags[flag] = { kind: "bool", value: true };
              continue;
            }
            if (pp.is(",")) {
              pp.next();
              sargs.push({ kind: "string", value: "," });
              continue;
            }
            sargs.push(commandArg(pp));
          }
          pp.expect(")");
          const obj = sargs[sargs.length - 1]!;
          t1(losses, "fish/string-builtin",
            `string ${sub} lowered to a string method/len`);
          if (sub === "upper") return { kind: "call",
            callee: { kind: "member", object: obj, name: "upper" }, args: [] };
          if (sub === "lower") return { kind: "call",
            callee: { kind: "member", object: obj, name: "lower" }, args: [] };
          if (sub === "trim") return { kind: "call",
            callee: { kind: "member", object: obj, name: "trim" }, args: [] };
          if (sub === "length") return { kind: "call",
            callee: { kind: "name", name: "len" }, args: [obj] };
          if (sub === "replace" && sargs.length === 3) return { kind: "call",
            callee: { kind: "member", object: obj,
              name: all ? "replaceAll" : "replace" },
            args: [sargs[0]!, sargs[1]!] };
          if (sub === "sub") {
            const startE = flags.s ?? flags.start;
            const lenE = flags.l ?? flags.length;
            const endE = flags.e ?? flags.end;
            const start = startE?.kind === "int" ? startE.value - 1 : 0;
            const to = endE?.kind === "int" ? endE.value
              : lenE?.kind === "int" ? start + lenE.value : null;
            return { kind: "call",
              callee: { kind: "name", name: "slice" },
              args: [obj, { kind: "int", value: start },
                to !== null ? { kind: "int", value: to }
                  : { kind: "null" }] };
          }
          if (sub === "join" && sargs.length >= 2) return { kind: "call",
            callee: { kind: "member", object: obj, name: "join" },
            args: [sargs[0]!] };
          if (sub === "split" && sargs.length >= 2 && !flags.m && !flags.max)
            return { kind: "call",
              callee: { kind: "member", object: obj, name: "split" },
              args: [sargs[0]!] };
          if (sub === "match" && sargs.length >= 2 &&
              sargs[0]!.kind === "string") {
            const pat = (sargs[0] as { value: string }).value;
            const core = pat.replace(/^\*/, "").replace(/\*$/, "");
            const method = pat.startsWith("*") && pat.endsWith("*") &&
                pat.length > 1 ? "contains"
              : pat.endsWith("*") ? "startsWith"
              : pat.startsWith("*") ? "endsWith" : null;
            if (method && !/[*?[\]]/.test(core)) return { kind: "call",
              callee: { kind: "member", object: obj, name: method },
              args: [{ kind: "string", value: core }] };
          }
          t2(losses, "fish/string-builtin",
            `string ${sub} is native-only in this subset`);
          return obj;
        }
        const args: Expr[] = [];
        while (!pp.is(")") && !pp.eof()) args.push(commandArg(pp));
        pp.expect(")");
        if (cmd === "seq" && args.length >= 2)
          return { kind: "call", callee: { kind: "name", name: "__seq" }, args };
        return { kind: "call", callee: { kind: "name", name: cmd }, args };
      }
      pp.pos = save;
      return null;
    }
    return null;
  };
  function commandArg(pp: Parser): Expr {
    const t = pp.peek();
    if (t.kind === "ident" && !t.value.startsWith("$") &&
        !["end", "else"].includes(t.value)) {
      pp.next();
      return { kind: "string", value: t.value };
    }
    return pp.parseUnary();
  }
  const STOPS = ["end", "else", "case"];
  function block(known: Set<string>): Stmt[] {
    const body: Stmt[] = [];
    for (;;) {
      p.skipSemis();
      if (p.eof() || STOPS.includes(p.peek().value)) break;
      // `cmd; and stmt` / `cmd; or stmt`: conditional on previous exit status
      if (["and", "or"].includes(p.peek().value) && body.length) {
        const op = p.next().value;
        const prev = body.pop()!;
        const condExpr: Expr = prev.kind === "expr" ? prev.expr
          : prev.kind === "if" ? prev.cond : { kind: "bool", value: true };
        const next = stmt(known);
        t1(losses, "fish/and-or",
          `${op} chain lowered to a conditional; exit status is the truth value`);
        body.push({ kind: "if",
          cond: op === "and" ? condExpr
            : { kind: "unary", op: "!", expr: condExpr },
          then: next ? [next] : [] });
        continue;
      }
      const before = p.pos;
      const s = stmt(known); if (s) body.push(s);
      if (p.pos === before) p.next(); // never spin on an unparseable token
    }
    return body;
  }
  function condition(): Expr {
    if (p.match("not")) return { kind: "unary", op: "!", expr: condition() };
    if (p.is("contains")) {
      p.next();
      if (p.is("-")) { p.next(); p.next(); } // --
      const needle = commandArg(p);
      const hay = p.parseUnary();
      t1(losses, "fish/contains", "contains lowered to includes()");
      return { kind: "call",
        callee: { kind: "member", object: hay, name: "contains" },
        args: [needle] };
    }
    if (p.is("test")) {
      p.next();
      if (p.is("-") && p.peek(1).kind === "ident" &&
          /^[a-zA-Z]$/.test(p.peek(1).value)) {
        const flag = p.peek(1).value;
        if (flag === "z" || flag === "n") {
          p.next(); p.next();
          return { kind: "binary", op: flag === "z" ? "==" : "!=",
            left: p.parseUnary(), right: { kind: "string", value: "" } };
        }
        p.next(); p.next();
        const operand = p.parseUnary();
        t2(losses, "fish/file-test",
          `test -${flag} (file/variable state) is native-only in this subset`);
        return operand;
      }
      const left = p.parseUnary();
      const t = p.peek();
      const testOps: Record<string, string> = {
        "-eq": "==", "-ne": "!=", "-lt": "<", "-le": "<=", "-gt": ">", "-ge": ">=",
      };
      if (t.value === "-" && testOps[`-${p.peek(1).value}`]) {
        p.next();
        const op = testOps[`-${p.next().value}`]!;
        return { kind: "binary", op, left, right: p.parseUnary() };
      }
      if (["=", "==", "!="].includes(t.value)) {
        p.next();
        // bare words in test are strings, not variables: test $x = hello
        return { kind: "binary", op: t.value === "!=" ? "!=" : "==",
          left, right: commandArg(p) };
      }
      return left;
    }
    // command condition
    const name = p.ident();
    const args: Expr[] = [];
    const line = p.toks[p.pos - 1]!.span.line;
    while (!p.eof() && p.peek().span.line === line && p.peek().value !== ";")
      args.push(commandArg(p));
    t1(losses, "fish/command-cond", "command exit-status condition lowered to call truthiness");
    return { kind: "call", callee: { kind: "name", name }, args };
  }
  function stmt(known: Set<string>): Stmt | null {
    p.skipSemis();
    const t = p.peek();
    if (t.kind === "comment") { p.next(); return { kind: "comment", text: t.value }; }
    if (p.eof() || STOPS.includes(t.value)) return null;
    if (t.kind === "punct" && ["|", ">", "<"].includes(t.value)) {
      t2(losses, "fish/operator", "pipe/redirection is native-only in this subset");
      const line = t.span.line;
      while (!p.eof() && p.peek().span.line === line) p.next();
      return { kind: "comment", text: "slop T2 fish/operator" };
    }
    if (t.value === "switch") {
      p.next();
      const subject = commandArg(p);
      const cases: { cond: Expr | null; body: Stmt[] }[] = [];
      for (;;) {
        p.skipSemis();
        if (p.is("end")) { p.next(); break; }
        if (p.eof()) break;
        p.expect("case");
        const pats: Expr[] = [];
        const line = p.toks[p.pos - 1]!.span.line;
        while (!p.eof() && p.peek().span.line === line &&
               p.peek().value !== ";")
          pats.push(commandArg(p));
        const body = block(new Set(known));
        const conds = pats.map((pat): Expr | null => {
          if (pat.kind !== "string") return { kind: "binary", op: "==",
            left: subject, right: pat };
          if (pat.value === "*") return null;
          const core = pat.value.replace(/^\*/, "").replace(/\*$/, "");
          if (/[*?]/.test(pat.value) && !/[*?\[]/.test(core)) {
            const method = pat.value.startsWith("*") && pat.value.endsWith("*")
              ? "contains" : pat.value.endsWith("*") ? "startsWith" : "endsWith";
            t1(losses, "fish/switch-glob",
              `case ${pat.value} lowered to ${method}()`);
            return { kind: "call",
              callee: { kind: "member", object: subject, name: method },
              args: [{ kind: "string", value: core }] };
          }
          if (/[*?\[]/.test(pat.value))
            t2(losses, "fish/switch-glob",
              `case glob pattern ${pat.value} is native-only in this subset`);
          return { kind: "binary", op: "==", left: subject, right: pat };
        });
        cases.push({
          cond: conds.includes(null) ? null
            : conds.reduce((a, b) => ({ kind: "binary", op: "||",
                left: a!, right: b! }) as Expr),
          body });
      }
      t1(losses, "fish/switch", "switch/case lowered to an if/else chain");
      let chain: Stmt[] | undefined =
        cases.find((c) => c.cond === null)?.body;
      for (let ci = cases.length - 1; ci >= 0; ci--) {
        const c = cases[ci]!;
        if (c.cond === null) continue;
        chain = [{ kind: "if", cond: c.cond, then: c.body, else: chain }];
      }
      return chain?.[0] ?? { kind: "comment", text: "switch (no arms)" };
    }
    if (t.value === "if") {
      p.next();
      let cond = condition();
      // ; and / ; or chains
      while (p.is(";") && ["and", "or"].includes(p.peek(1).value)) {
        p.next();
        const op = p.next().value === "and" ? "&&" : "||";
        cond = { kind: "binary", op, left: cond, right: condition() };
      }
      const then = block(new Set(known));
      let els: Stmt[] | undefined;
      if (p.is("else")) {
        p.next();
        if (p.is("if")) els = [stmt(known)!];
        else els = block(new Set(known));
        if (els.length === 1 && els[0]!.kind === "if") {
          // inner if consumed its end; outer end still to come only if
          // else-if chain: fish has one end for the chain.
          return { kind: "if", cond, then, else: els };
        }
      }
      p.expect("end");
      return { kind: "if", cond, then, else: els };
    }
    if (t.value === "while") {
      p.next();
      const cond = condition();
      const body = block(new Set(known));
      p.expect("end");
      return { kind: "while", cond, body };
    }
    if (t.value === "for") {
      p.next();
      const name = p.ident();
      p.expect("in");
      const forLine = t.span.line;
      const iterItems: Expr[] = [];
      while (!p.eof() && p.peek().span.line === forLine &&
             p.peek().value !== ";")
        iterItems.push(commandArg(p));
      const iter: Expr = iterItems.length === 1 ? iterItems[0]!
        : { kind: "array", items: iterItems };
      const body = block(new Set([...known, name]));
      p.expect("end");
      if (iter.kind === "call" && flattenName(iter.callee) === "__seq" &&
          iter.args.length >= 2) {
        // (seq a b) inclusive; (seq a (math b - 1)) -> exclusive b
        const to = iter.args[1]!;
        if (to.kind === "binary" && to.op === "-" &&
            to.right.kind === "int" && to.right.value === 1)
          return { kind: "forRange", name, from: iter.args[0]!, to: to.left,
            inclusive: false, body };
        return { kind: "forRange", name, from: iter.args[0]!, to,
          inclusive: true, body };
      }
      return { kind: "forEach", name, iter, body };
    }
    if (t.value === "not") {
      // not cmd / not test ... as a statement (exit-status negation)
      const cond = condition();
      return { kind: "expr", expr: cond };
    }
    if (t.value === "set") {
      p.next();
      let append = false, prepend = false;
      while (p.is("-")) {
        p.next();
        if (p.is("-")) p.next();
        const flag = p.ident();
        if (flag === "a" || flag === "append") append = true;
        if (flag === "p" || flag === "prepend") prepend = true;
        if (flag === "e" || flag === "erase")
          t2(losses, "fish/set-erase", "set -e (erase) is native-only in this subset");
      }
      const name = p.ident();
      if (p.match("[")) {
        const idx = p.parseExpr(); p.expect("]");
        const zero = idx.kind === "int" ? { kind: "int", value: idx.value - 1 } as Expr
          : { kind: "binary", op: "-", left: idx, right: { kind: "int", value: 1 } } as Expr;
        const value = commandArg(p);
        return { kind: "assign",
          target: { kind: "index", object: { kind: "name", name }, index: zero },
          op: "=", value };
      }
      const line = t.span.line;
      const values: Expr[] = [];
      while (!p.eof() && p.peek().span.line === line && p.peek().value !== ";")
        values.push(commandArg(p));
      if (append || prepend) {
        known.add(name);
        return { kind: "expr", expr: { kind: "call",
          callee: { kind: "member", object: { kind: "name", name },
            name: append ? "push" : "unshift" },
          args: values } };
      }
      const init = values.length > 1 ? { kind: "array", items: values } as Expr
        : values[0];
      if (!known.has(name)) {
        known.add(name);
        return { kind: "let", name, mutable: true, init };
      }
      return { kind: "assign", target: { kind: "name", name }, op: "=",
        value: init ?? { kind: "string", value: "" } };
    }
    if (t.value === "return" || t.value === "exit") {
      p.next();
      const v = p.peek().span.line === t.span.line && !STOPS.includes(p.peek().value)
        ? commandArg(p) : undefined;
      return { kind: "return", value: v };
    }
    if (t.value === "break" || t.value === "continue") {
      p.next(); return { kind: t.value as "break" };
    }
    if (t.value === "source") {
      p.next();
      const s = p.next();
      t1(losses, "fish/source", "source lowered to import");
      return { kind: "expr", expr: { kind: "call",
        callee: { kind: "name", name: "__import" },
        args: [{ kind: "string", value: s.value }] } };
    }
    if (t.kind === "ident") {
      const line = t.span.line;
      const name = p.ident();
      const args: Expr[] = [];
      while (!p.eof() && p.peek().span.line === line &&
             !STOPS.includes(p.peek().value) && p.peek().value !== ";") {
        if (["|", ">", "<"].includes(p.peek().value)) {
          t2(losses, "fish/operator", "pipe/redirection is native-only in this subset");
          while (!p.eof() && p.peek().span.line === line) p.next();
          break;
        }
        args.push(commandArg(p));
      }
      if (name === "echo")
        return { kind: "expr", expr: { kind: "call",
          callee: { kind: "name", name: "print" }, args } };
      return { kind: "expr", expr: { kind: "call",
        callee: { kind: "name", name }, args } };
    }
    return null;
  }
  const decls: Decl[] = [];
  const knownTop = new Set<string>();
  while (!p.eof()) {
    p.skipSemis();
    if (p.eof()) break;
    const t = p.peek();
    if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
    if (p.is("function")) {
      p.next();
      const name = p.ident();
      // skip flags/--argument-names
      const argNames: string[] = [];
      while ((p.is("-") || p.is("--")) && p.peek().span.line === t.span.line) {
        p.next();
        if (p.is("-")) p.next();
        let flag = p.ident();
        while (p.is("-") && p.peek(1).kind === "ident" &&
               p.peek().span.line === t.span.line) {
          p.next();
          flag += "-" + p.ident();
        }
        if (flag === "argument-names") {
          while (p.peek().kind === "ident" && p.peek().span.line === t.span.line)
            argNames.push(p.ident());
        } else if (flag === "description" || flag === "wraps" ||
                   flag === "inherit-variable") {
          if (p.peek().span.line === t.span.line &&
              !p.is("-")) p.next(); // flag value
        } else if (flag.startsWith("on-")) {
          t2(losses, "fish/event", "event handlers are native-only");
          if (p.peek().span.line === t.span.line && !p.is("-")) p.next();
        }
      }
      const known = new Set<string>();
      const body = block(known);
      p.expect("end");
      const params: Param[] = argNames.map((n) => ({ name: n }));
      let rest = body;
      while (rest.length) {
        const first = rest[0]!;
        if (first.kind === "let" && first.init?.kind === "name" &&
            first.init.name === `__arg${params.length + 1}`) {
          params.push({ name: first.name });
          rest = rest.slice(1);
        } else break;
      }
      const maxArg = Math.max(0,
        ...[...JSON.stringify(rest).matchAll(/__arg(\d+)/g)].map((m) => Number(m[1])));
      for (let i = params.length + 1; i <= maxArg; i++) params.push({ name: `arg${i}` });
      const fixedBody = JSON.parse(JSON.stringify(rest).replace(/__arg(\d+)/g, "arg$1")) as Stmt[];
      decls.push({ kind: "fn", name, params, body: fixedBody, exported: true });
      continue;
    }
    if (["and", "or"].includes(p.peek().value)) {
      const op = p.next().value;
      const main = decls[decls.length - 1];
      const prev = main?.kind === "fn" && main.name === "_main"
        ? main.body.pop() : undefined;
      const next = stmt(knownTop);
      if (prev && next) {
        t1(losses, "fish/and-or",
          `${op} chain lowered to a conditional; exit status is the truth value`);
        const condExpr: Expr = prev.kind === "expr" ? prev.expr
          : { kind: "bool", value: true };
        pushMain(decls, { kind: "if",
          cond: op === "and" ? condExpr
            : { kind: "unary", op: "!", expr: condExpr },
          then: [next] });
        continue;
      }
      if (prev) pushMain(decls, prev);
      if (next) pushMain(decls, next);
      continue;
    }
    const s = stmt(knownTop);
    if (s) {
      if (s.kind === "expr" && s.expr.kind === "call" &&
          flattenName(s.expr.callee) === "__import" &&
          s.expr.args[0]?.kind === "string")
        decls.push({ kind: "import", source: (s.expr.args[0] as { value: string }).value });
      else pushMain(decls, s);
    }
  }
  return { module: unwrapInterp({ decls }), losses };
}

export const fish = definePreset({
  schema: "slop.preset/1", id: "lang/fish", name: "Fish", extensions: ["fish"],
  // math is double-based; exit-status truthiness; byte strings
  semantics: { intOverflow: "float53", division: "float", truthiness: "c-like",
    null: "none", string: "bytes", async: "none", memory: "manual" },
  lift: fishLift, emit: fishEmit,
});

// ==================================================================== Nix
function nixEmit(module: Module) {
  module = prepModule(module);
  const losses = new Losses();
  emitGate(module, "nix", losses, { lambda: true, map: true, struct: true,
    enum: true, alias: false });
  const sigs = fnSigs(module);
  const { fns, main } = splitModule(module);
  if (hasTypes(module))
    t1(losses, "nix/untyped", "type annotations dropped; Nix is untyped");
  let loopCounter = 0;
  let shadowNoted = false, loopNoted = false, printNoted = false;

  const expr = (e: Expr, env: Env): string => {
    switch (e.kind) {
      case "int": case "float": return String(e.value);
      case "bool": return e.value ? "true" : "false";
      case "string": return JSON.stringify(e.value);
      case "null": return "null";
      case "name": return e.name;
      case "interp":
        return '"' + e.parts.map((x) => typeof x === "string"
          ? x.replace(/"/g, '\\"').replace(/\$/g, "\\$")
          : `\${${isStringy(x, env, sigs) ? expr(x, env) : `builtins.toString (${expr(x, env)})`}}`).join("") + '"';
      case "array": return `[ ${e.items.map((i) => atom(i, env)).join(" ")} ]`;
      case "map":
        return `{ ${e.entries.map((en) => {
          const k = en.key.kind === "string" && /^[A-Za-z_][\w'-]*$/.test(en.key.value)
            ? en.key.value : JSON.stringify(en.key.kind === "string" ? en.key.value : expr(en.key, env));
          return `${k} = ${expr(en.value, env)};`;
        }).join(" ")} }`;
      case "binary": {
        const parts = concatParts(e, env, sigs);
        if (parts)
          return '"' + parts.map((x) => x.kind === "string" ? x.value.replace(/"/g, '\\"')
            : `\${${isStringy(x, env, sigs) ? expr(x, env) : `builtins.toString (${expr(x, env)})`}}`).join("") + '"';
        if (e.op === "%") {
          t1(losses, "nix/mod", "% emitted as a - (a / b) * b");
          return `((${expr(e.left, env)}) - ((${expr(e.left, env)}) / (${expr(e.right, env)})) * (${expr(e.right, env)}))`;
        }
        if (e.op === "**") {
          t2(losses, "nix/pow", "** has no Nix operator in this subset");
          return "0";
        }
        const op = e.op === "//" ? "/" : e.op;
        return `((${expr(e.left, env)}) ${op} (${expr(e.right, env)}))`;
      }
      case "unary": return e.op === "!" ? `(!(${expr(e.expr, env)}))` : `(-(${expr(e.expr, env)}))`;
      case "call": {
        const flat = flattenName(e.callee);
        if (flat === "print") {
          if (!printNoted) {
            printNoted = true;
            t1(losses, "nix/print-trace", "print emitted as builtins.trace (stderr, evaluation-order dependent)");
          }
          return `(builtins.trace (${expr(e.args[0] ?? { kind: "string", value: "" }, env)}) null)`;
        }
        if (flat === "len") return `(builtins.length (${expr(e.args[0]!, env)}))`;
        if (flat === "str") return `(builtins.toString (${expr(e.args[0]!, env)}))`;
        if (flat === "int") return `(builtins.floor (${expr(e.args[0]!, env)}))`;
        if (flat === "float") return `((${expr(e.args[0]!, env)}) * 1.0)`;
        return `(${expr(e.callee, env)}${e.args.map((a) => ` (${expr(a, env)})`).join("")})`;
      }
      case "member": return `(${expr(e.object, env)}).${e.name}`;
      case "index": return `(builtins.elemAt (${expr(e.object, env)}) (${expr(e.index, env)}))`;
      case "lambda": {
        const params = e.params.length ? e.params : [{ name: "_" }];
        const body = Array.isArray(e.body)
          ? seq(e.body, new Set(params.map((x) => x.name)), env, () => "null")
          : expr(e.body, env);
        return `(${params.map((x) => x.name).join(": ")}: ${body})`;
      }
      case "await": return expr(e.expr, env);
      case "native": return "null";
    }
  };
  const atom = (e: Expr, env: Env): string =>
    ["int", "float", "bool", "string", "name", "null"].includes(e.kind)
      ? expr(e, env) : `(${expr(e, env)})`;

  type Cont = (env: Set<string>) => string;
  type LoopCtx = { breakCont: Cont; continueCont: Cont };
  function seq(ss: Stmt[], vars: Set<string>, env: Env, cont: Cont,
    loop?: LoopCtx): string {
    if (!ss.length) return cont(vars);
    const [s, ...rest] = ss as [Stmt, ...Stmt[]];
    const next = (v: Set<string>) => seq(rest, v, env, cont, loop);
    switch (s.kind) {
      case "let": {
        const v = new Set(vars); v.add(s.name);
        return `let ${s.name} = ${s.init ? expr(s.init, env) : "null"}; in ${next(v)}`;
      }
      case "assign": {
        if (s.target.kind !== "name") {
          t2(losses, "nix/assign-index", "index/member assignment has no Nix form (immutable)");
          return next(vars);
        }
        if (!shadowNoted) {
          shadowNoted = true;
          t1(losses, "nix/mutation", "mutation emitted as let-shadowing; aliasing not preserved");
        }
        const name = s.target.name;
        const value = s.op === "=" ? expr(s.value, env)
          : `((${name}) ${s.op[0]} (${expr(s.value, env)}))`;
        const v = new Set(vars); v.add(name);
        return `let ${name} = ${value}; in ${next(v)}`;
      }
      case "return": return s.value ? expr(s.value, env) : "null";
      case "expr": {
        const e = s.expr;
        if (e.kind === "binary" && (e.op === "+=" || e.op === "-=") && e.left.kind === "name")
          return seq([{ kind: "assign", target: e.left, op: e.op, value: e.right },
            ...rest], vars, env, cont, loop);
        return `(builtins.seq (${expr(e, env)}) (${next(vars)}))`;
      }
      case "if":
        return `(if ${expr(s.cond, env)} then ${seq(s.then, vars, env, next, loop)} else ${seq(s.else ?? [], vars, env, next, loop)})`;
      case "while": case "forRange": case "forEach": {
        if (!loopNoted) {
          loopNoted = true;
          t1(losses, "nix/loop-recursion", "loops emitted as recursive helper functions");
        }
        const loopName = `slopLoop${loopCounter++}`;
        const assigned = new Set<string>();
        const scanAssigned = (list: Stmt[]) => {
          for (const x of list) {
            if (x.kind === "assign" && x.target.kind === "name") assigned.add(x.target.name);
            if (x.kind === "expr" && x.expr.kind === "binary" &&
                (x.expr.op === "+=" || x.expr.op === "-=") &&
                x.expr.left.kind === "name") assigned.add(x.expr.left.name);
            if (x.kind === "if") { scanAssigned(x.then); if (x.else) scanAssigned(x.else); }
            if (x.kind === "while" || x.kind === "forRange" || x.kind === "forEach" || x.kind === "forC")
              scanAssigned(x.body);
          }
        };
        scanAssigned(s.body);
        const carried = [...vars].filter((v) => assigned.has(v));
        const callWith = (extra: string, v: Set<string>) =>
          `(${loopName}${extra}${carried.map((c) => ` (${c})`).join("")})`;
        if (s.kind === "while") {
          const body = seq(s.body, vars, env,
            (v) => callWith("", v),
            { breakCont: next, continueCont: (v) => callWith("", v) });
          return `let ${loopName} = ${carried.length ? carried.join(": ") + ": " : "_: "}` +
            `(if ${expr(s.cond, env)} then ${body} else ${next(vars)}); in ${callWith(carried.length ? "" : " null", vars)}`;
        }
        if (s.kind === "forRange") {
          const v2 = new Set(vars); v2.add(s.name);
          const body = seq(s.body, v2, env,
            (v) => `(${loopName} ((${s.name}) + 1)${carried.map((c) => ` (${c})`).join("")})`,
            { breakCont: next,
              continueCont: () => `(${loopName} ((${s.name}) + 1)${carried.map((c) => ` (${c})`).join("")})` });
          return `let ${loopName} = ${s.name}: ${carried.length ? carried.join(": ") + ": " : ""}` +
            `(if (${s.name}) ${s.inclusive ? "<=" : "<"} (${expr(s.to, env)}) then ${body} else ${next(vars)}); ` +
            `in (${loopName} (${expr(s.from, env)})${carried.map((c) => ` (${c})`).join("")})`;
        }
        const v2 = new Set(vars); v2.add(s.name);
        const xsName = `slopXs${loopCounter}`;
        const body = seq(s.body, v2, env,
          () => `(${loopName} (builtins.tail ${xsName})${carried.map((c) => ` (${c})`).join("")})`,
          { breakCont: next,
            continueCont: () => `(${loopName} (builtins.tail ${xsName})${carried.map((c) => ` (${c})`).join("")})` });
        return `let ${loopName} = ${xsName}: ${carried.length ? carried.join(": ") + ": " : ""}` +
          `(if ${xsName} == [] then ${next(vars)} else let ${s.name} = builtins.head ${xsName}; in ${body}); ` +
          `in (${loopName} (${expr(s.iter, env)})${carried.map((c) => ` (${c})`).join("")})`;
      }
      case "forC": {
        const init = s.init ? [s.init] : [];
        const step = s.step ? [s.step] : [];
        return seq([...init, { kind: "while", cond: s.cond ?? { kind: "bool", value: true },
          body: [...s.body, ...step] }, ...rest], vars, env, cont, loop);
      }
      case "break": return loop ? loop.breakCont(vars) : next(vars);
      case "continue": return loop ? loop.continueCont(vars) : next(vars);
      case "comment": return `# ${s.text}\n${next(vars)}`;
      case "native": return next(vars);
    }
  }

  const bindings: string[] = [];
  const exported: string[] = [];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import": {
        const base = d.source.split("/").pop()!.replace(/\W/g, "_");
        t1(losses, "nix/import", "import emitted as let binding");
        bindings.push(`${base} = import ./${d.source};`);
        exported.push(base);
        break;
      }
      case "fn": {
        if (d.name === "_main") break;
        const env = bodyEnv(d.params, d.body, sigs);
        const params = d.params.length ? d.params.map((x) => x.name) : ["_"];
        const body = seq(d.body, new Set(d.params.map((x) => x.name)), env, () => "null");
        bindings.push(`${d.name} = ${params.join(": ")}: ${body};`);
        exported.push(d.name);
        break;
      }
      case "const":
        bindings.push(`${d.name} = ${expr(d.value, new Map())};`);
        exported.push(d.name);
        break;
      case "struct":
        t1(losses, "nix/struct", "struct emitted as attrset constructor function");
        bindings.push(`${d.name} = { ${d.fields.map((f) => f.name).join(", ")} }: { ${d.fields.map((f) => `inherit ${f.name};`).join(" ")} };`);
        exported.push(d.name);
        break;
      case "enum":
        t1(losses, "nix/enum", "enum emitted as attrset of integers");
        bindings.push(`${d.name} = { ${d.variants.map((v, i) => `${v} = ${i};`).join(" ")} };`);
        exported.push(d.name);
        break;
      case "comment": bindings.push(`# ${d.text}`); break;
      case "native": bindings.push(`# slop T2 native ${d.lang}: ${d.source}`); break;
      default: break;
    }
  }
  let result: string;
  if (main.length) {
    const env = bodyEnv([], main, sigs);
    const mainExpr = seq(main, new Set(), env, () => "null");
    if (exported.length) {
      bindings.push(`main = ${mainExpr};`);
      result = `{ inherit ${[...exported, "main"].join(" ")}; }`;
    } else result = mainExpr;
  } else if (exported.length) {
    result = `{ inherit ${exported.join(" ")}; }`;
  } else result = "null";
  const code = bindings.length
    ? `let\n${indent(bindings.join("\n"))}\nin\n${result}\n`
    : `${result}\n`;
  return { code, losses };
}

function nixLift(source: string) {
  const losses = new Losses();
  scanT2(source, "nix", losses, [
    [/\bwith\s+[^=]/, "with", "with expressions are native-only in this subset"],
    [/\bassert\b/, "assert", "assert is native-only in this subset"],
    [/\bderivation\b|\bstdenv\b|\bfetchurl\b|\bfetchgit\b/, "derivation", "derivations/fetchers are native-only"],
    [/\bbuiltins\.(fetchurl|fetchGit|readFile|getEnv)\b/, "builtins-io", "impure builtins are native-only"],
  ]);
  if (losses.tier === "T2") return { module: { decls: [] }, losses };
  let src = commentsToSlash(source, ["#"]);
  src = src.replace(/''([\s\S]*?)''/g, (_m, c: string) => {
    t1(losses, "nix/indented-string", "indented string lowered to plain string");
    return JSON.stringify(c.trim());
  });
  src = mapStrings(src, (content, q) =>
    q === '"' && content.includes("${") ? "`" + content + "`" : null);
  const p = makeParser(src, "nix");
  p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    null: { kind: "null" } };

  // expression parser: application + operators + lambda/let/if
  function parseNixExpr(): Expr {
    if (p.is("let")) {
      p.next();
      const bindings = parseBindings();
      p.expect("in");
      const body = parseNixExpr();
      return { kind: "call", callee: { kind: "name", name: "__let" },
        args: [{ kind: "map", entries: bindings.map((b) => ({
          key: { kind: "string", value: b.name }, value: b.value })) }, body] };
    }
    if (p.is("if")) {
      p.next();
      const cond = parseNixExpr();
      p.expect("then");
      const then = parseNixExpr();
      p.expect("else");
      const els = parseNixExpr();
      return { kind: "call", callee: { kind: "name", name: "__if" },
        args: [cond, then, els] };
    }
    if (p.peek().kind === "ident" && p.peek(1).value === ":" &&
        !["http", "https"].includes(p.peek().value)) {
      const params: Param[] = [];
      while (p.peek().kind === "ident" && p.peek(1).value === ":") {
        params.push({ name: p.ident() });
        p.expect(":");
      }
      return { kind: "lambda", params, body: parseNixExpr() };
    }
    if (p.is("{")) {
      // { a, b }: body  (attrset pattern lambda) or attrset literal
      const save = p.pos;
      p.next();
      const names: string[] = [];
      let isPattern = true;
      while (!p.is("}") && !p.eof()) {
        if (p.peek().kind === "ident") names.push(p.ident());
        else if (p.match("...")) { /* ok */ }
        else if (p.match("?")) { parseNixExpr(); }
        else { isPattern = false; break; }
        if (!p.match(",")) break;
      }
      if (isPattern && p.match("}") && p.match(":")) {
        t1(losses, "nix/attrset-pattern", "attrset pattern lowered to named params");
        return { kind: "lambda", params: names.map((n) => ({ name: n })),
          body: parseNixExpr() };
      }
      p.pos = save;
    }
    return parseOr();
  }
  const binLevel = (next: () => Expr, ops: string[]): Expr => {
    let l = next();
    for (;;) {
      const op = p.peek().value;
      if (!ops.includes(op)) return l;
      p.next();
      const r = next();
      l = { kind: "binary", op, left: l, right: r };
    }
  };
  const parseOr = () => binLevel(parseAnd, ["||"]);
  const parseAnd = () => binLevel(parseEq, ["&&"]);
  const parseEq = () => binLevel(parseCmp, ["==", "!="]);
  const parseCmp = () => binLevel(parseAdd, ["<", "<=", ">", ">="]);
  const parseAdd = () => binLevel(parseMul, ["+", "-"]);
  const parseMul = () => binLevel(parseUnary, ["*", "/"]);
  function parseUnary(): Expr {
    if (p.match("!")) return { kind: "unary", op: "!", expr: parseUnary() };
    if (p.is("-") && p.peek(1).kind !== "num")
      { p.next(); return { kind: "unary", op: "-", expr: parseUnary() }; }
    return parseApp();
  }
  function parseApp(): Expr {
    let e = parseAtom();
    for (;;) {
      const t = p.peek();
      const startsAtom = t.kind === "num" || t.kind === "str" || t.kind === "interp" ||
        t.value === "(" || t.value === "[" || t.value === "{" ||
        (t.kind === "ident" && !["then", "else", "in"].includes(t.value));
      if (!startsAtom) return e;
      const arg = parseAtom();
      if (e.kind === "call" && flattenName(e.callee) !== "__let" &&
          flattenName(e.callee) !== "__if")
        e = { ...e, args: [...e.args, arg] };
      else e = { kind: "call", callee: e, args: [arg] };
    }
  }
  function parseAtom(): Expr {
    const t = p.peek();
    if (t.value === "(") {
      p.next();
      const e = parseNixExpr();
      p.expect(")");
      return e;
    }
    if (t.value === "[") {
      p.next();
      const items: Expr[] = [];
      while (!p.is("]") && !p.eof()) items.push(parseAtom());
      p.expect("]");
      return { kind: "array", items };
    }
    if (t.value === "{") {
      p.next();
      const entries: { key: Expr; value: Expr }[] = [];
      while (!p.is("}") && !p.eof()) {
        if (p.match("inherit")) {
          while (p.peek().kind === "ident") {
            const n = p.ident();
            entries.push({ key: { kind: "string", value: n },
              value: { kind: "name", name: n } });
          }
          p.expect(";");
          continue;
        }
        const keyTok = p.next();
        const key: Expr = { kind: "string", value: keyTok.value };
        // nested a.b = v
        let fullKey = keyTok.value;
        while (p.match(".")) fullKey += "." + p.ident();
        if (fullKey !== keyTok.value)
          t1(losses, "nix/nested-attr", "nested attribute path flattened");
        p.expect("=");
        const value = parseNixExpr();
        p.expect(";");
        entries.push({ key: { kind: "string", value: fullKey }, value });
        void key;
      }
      p.expect("}");
      return { kind: "map", entries };
    }
    if (t.value === "rec") {
      p.next();
      t1(losses, "nix/rec", "rec attrset lowered to plain attrset");
      return parseAtom();
    }
    if (t.value === "import") {
      p.next();
      const path = parseAtom();
      return { kind: "call", callee: { kind: "name", name: "__import" }, args: [path] };
    }
    if (t.value === "." && p.peek(1).value === "/") {
      // ./path
      let path = "./";
      p.next(); p.next();
      path += p.ident();
      while (p.match("/")) path += "/" + p.ident();
      if (p.match(".")) path += "." + p.ident();
      return { kind: "string", value: path };
    }
    // member access builtins.length etc via shared primary + postfix
    let e = p.parsePrimary();
    while (p.match(".")) {
      const name = p.ident();
      e = { kind: "member", object: e, name };
    }
    // normalise builtins.*
    const flat = flattenName(e);
    if (flat === "builtins.length")
      return { kind: "name", name: "len" };
    if (flat === "builtins.toString")
      return { kind: "name", name: "str" };
    if (flat === "builtins.trace")
      return { kind: "name", name: "__trace" };
    if (flat === "builtins.seq")
      return { kind: "name", name: "__seq" };
    if (flat === "builtins.head" || flat === "builtins.tail" ||
        flat === "builtins.elemAt")
      return { kind: "name", name: `__${flat.split(".")[1]}` };
    return e;
  }
  function parseBindings(): { name: string; value: Expr }[] {
    const out: { name: string; value: Expr }[] = [];
    while (!p.is("in") && !p.eof()) {
      if (p.peek().kind === "comment") { p.next(); continue; }
      if (p.match("inherit")) {
        while (p.peek().kind === "ident") {
          const n = p.ident();
          out.push({ name: n, value: { kind: "name", name: n } });
        }
        p.expect(";");
        continue;
      }
      const name = p.ident();
      let full = name;
      while (p.match(".")) full += "." + p.ident();
      p.expect("=");
      const value = parseNixExpr();
      p.expect(";");
      out.push({ name: full, value });
    }
    return out;
  }

  /** Expr -> stmts for fn bodies / main. */
  function exprToStmts(e: Expr, tail: "return" | "expr"): Stmt[] {
    if (e.kind === "call" && flattenName(e.callee) === "__let") {
      const bindings = (e.args[0] as Extract<Expr, { kind: "map" }>).entries;
      const stmts: Stmt[] = bindings.map((b): Stmt => ({
        kind: "let",
        name: (b.key as { value: string }).value,
        mutable: false, init: b.value,
      }));
      return [...stmts, ...exprToStmts(e.args[1]!, tail)];
    }
    if (e.kind === "call" && flattenName(e.callee) === "__if") {
      return [{ kind: "if", cond: e.args[0]!,
        then: exprToStmts(e.args[1]!, tail),
        else: exprToStmts(e.args[2]!, tail) }];
    }
    if (e.kind === "call" && flattenName(e.callee) === "__seq") {
      const first = e.args[0]!;
      const firstStmts = first.kind === "call" &&
        ["__trace", "__let", "__if", "__seq"].includes(flattenName(first.callee) ?? "")
        ? exprToStmts(first, "expr")
        : [{ kind: "expr", expr: first } as Stmt];
      return [...firstStmts, ...exprToStmts(e.args[1]!, tail)];
    }
    if (e.kind === "call" && flattenName(e.callee) === "__trace") {
      const print: Stmt = { kind: "expr", expr: { kind: "call",
        callee: { kind: "name", name: "print" }, args: [e.args[0]!] } };
      return e.args[1] && !(e.args[1].kind === "null")
        ? [print, ...exprToStmts(e.args[1], tail)] : [print];
    }
    if (tail === "return") return [{ kind: "return", value: e }];
    return [{ kind: "expr", expr: e }];
  }

  const decls: Decl[] = [];
  const addBinding = (name: string, value: Expr) => {
    if (value.kind === "lambda") {
      const params = value.params;
      const body = Array.isArray(value.body) ? value.body
        : exprToStmts(value.body, "return");
      decls.push({ kind: "fn", name, params, body, exported: true });
    } else if (["int", "float", "bool", "string"].includes(value.kind) ||
        (value.kind === "unary" && value.expr.kind === "int")) {
      decls.push({ kind: "const", name, value, exported: true });
    } else if (value.kind === "call" && flattenName(value.callee) === "__import") {
      const path = value.args[0];
      decls.push({ kind: "import",
        source: path?.kind === "string" ? path.value.replace(/^\.\//, "") : name });
    } else {
      pushMain(decls, { kind: "let", name, mutable: false, init: value });
    }
  };

  const top = parseNixExpr();
  if (top.kind === "call" && flattenName(top.callee) === "__let") {
    const bindings = (top.args[0] as Extract<Expr, { kind: "map" }>).entries;
    for (const b of bindings)
      addBinding((b.key as { value: string }).value, b.value);
    const result = top.args[1]!;
    if (result.kind === "map") {
      // { inherit add main; } — main binding already became fn/let;
      // a `main` let holding sequenced expr becomes _main stmts.
      const mainIdx = decls.findIndex((d) => d.kind === "fn" && d.name === "_main");
      void mainIdx;
    } else if (!(result.kind === "null")) {
      for (const s of exprToStmts(result, "expr")) pushMain(decls, s);
    }
  } else if (top.kind === "map") {
    for (const en of top.entries)
      addBinding((en.key as { value: string }).value, en.value);
  } else if (top.kind === "lambda") {
    decls.push({ kind: "fn", name: "main", params: top.params,
      body: Array.isArray(top.body) ? top.body : exprToStmts(top.body, "return"),
      exported: true });
  } else {
    for (const s of exprToStmts(top, "expr")) pushMain(decls, s);
  }
  // main binding from our own emit: let main = <seq>; in { inherit ... main; }
  // arrives as let in _main; convert to _main stmts.
  const fixed: Decl[] = [];
  for (const d of decls) {
    if (d.kind === "fn" && d.name === "_main") {
      const body: Stmt[] = [];
      for (const s of d.body) {
        if (s.kind === "let" && s.name === "main" && s.init)
          body.push(...exprToStmts(s.init, "expr"));
        else body.push(s);
      }
      fixed.push({ ...d, body });
    } else fixed.push(d);
  }
  return { module: { decls: fixed }, losses };
}

export const nix = definePreset({
  schema: "slop.preset/1", id: "lang/nix", name: "Nix", extensions: ["nix"],
  // 64-bit wrapping ints, truncating division, byte strings, GC
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "null", string: "bytes", async: "none", memory: "gc" },
  lift: nixLift, emit: nixEmit,
});

// ================================================================== COBOL
const COBOL_RESERVED = new Set([
  "value", "name", "data", "procedure", "division", "section", "working-storage",
  "linkage", "pic", "picture", "comp", "occurs", "move", "compute", "display",
  "if", "else", "end-if", "perform", "until", "varying", "from", "by", "to",
  "add", "subtract", "multiply", "divide", "stop", "run", "exit", "function",
  "using", "returning", "not", "and", "or", "equal", "greater", "less",
]);
const cobolName = (n: string): string => {
  const base = n.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/_/g, "-").toUpperCase();
  return COBOL_RESERVED.has(n.toLowerCase()) ? `V-${base}` : base;
};
const cobolFn = (n: string) =>
  `SLOP-${n.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/_/g, "-").toUpperCase()}`;
function cobolPic(t: Type): string {
  switch (t.kind) {
    case "float": return "PIC S9(9)V9(9) COMP-3";
    case "bool": return "PIC 9 COMP";
    case "string": return "PIC X(256)";
    default: return "PIC S9(9) COMP";
  }
}

function cobolEmit(module: Module) {
  module = prepModule(module);
  const losses = new Losses();
  emitGate(module, "cobol", losses, { lambda: false, map: false, struct: true,
    enum: true, alias: false, continueKw: false });
  const sigs = fnSigs(module);
  const { fns, main } = splitModule(module);
  if (hasTypes(module))
    t1(losses, "cobol/pic", "types emitted as PIC clauses; widths fixed (int S9(9), string X(256))");
  // array sizes from literal inits
  const arraySizes = new Map<string, number>();
  const scanSizes = (ss: Stmt[]) => {
    for (const s of ss) {
      if (s.kind === "let" && s.init?.kind === "array")
        arraySizes.set(s.name, s.init.items.length);
      if (s.kind === "if") { scanSizes(s.then); if (s.else) scanSizes(s.else); }
      if (s.kind === "while" || s.kind === "forRange" || s.kind === "forEach" || s.kind === "forC")
        scanSizes(s.body);
    }
  };
  scanSizes(main);
  for (const f of fns) scanSizes(f.body);

  const expr = (e: Expr, env: Env): string => {
    switch (e.kind) {
      case "int": case "float": return String(e.value);
      case "bool": return e.value ? "1" : "0";
      case "string": return JSON.stringify(e.value);
      case "null": return "0";
      case "name": return cobolName(e.name);
      case "interp": return e.parts.map((x) =>
        typeof x === "string" ? JSON.stringify(x) : expr(x, env)).join(" ");
      case "array": return e.items.map((i) => expr(i, env)).join(" ");
      case "map": return "0";
      case "binary": {
        const ops: Record<string, string> = {
          "==": "=", "!=": "NOT =", "&&": "AND", "||": "OR", "//": "/",
        };
        return `(${expr(e.left, env)} ${ops[e.op] ?? e.op} ${expr(e.right, env)})`;
      }
      case "unary": return e.op === "!" ? `(NOT ${expr(e.expr, env)})` : `-${expr(e.expr, env)}`;
      case "call": {
        const flat = flattenName(e.callee);
        if (flat === "len") {
          const a = e.args[0]!;
          if (a.kind === "name" && arraySizes.has(a.name))
            return String(arraySizes.get(a.name));
          if (a.kind === "name" && [...sigs.values()].some((f) =>
              f.params.some((x) => x.name === a.name && x.type?.kind === "array")))
            return `SLOP-${cobolName(a.name)}-COUNT`;
          t2(losses, "cobol/len", "len of non-literal array has no COBOL form (fixed OCCURS)");
          return "0";
        }
        if (flat === "str" || flat === "int" || flat === "float") {
          t1(losses, "cobol/convert", `${flat}() conversion is identity under PIC typing`);
          return expr(e.args[0]!, env);
        }
        if (flat === "print") return expr(e.args[0] ?? { kind: "string", value: "" }, env);
        const sig = flat ? sigs.get(flat) : undefined;
        const callArgs: string[] = [];
        e.args.forEach((a, i) => {
          callArgs.push(expr(a, env));
          if (sig?.params[i]?.type?.kind === "array") {
            if (a.kind === "name" && arraySizes.has(a.name))
              callArgs.push(String(arraySizes.get(a.name)));
            else if (a.kind === "name")
              callArgs.push(`SLOP-${cobolName(a.name)}-COUNT`);
            else callArgs.push("0");
          }
        });
        return `FUNCTION ${cobolFn(flat ?? "unknown")}(${callArgs.join(", ")})`;
      }
      case "member":
        return e.object.kind === "name"
          ? `${cobolName(e.name)} OF ${cobolName(e.object.name)}`
          : cobolName(e.name);
      case "index": {
        const obj = e.object.kind === "name" ? cobolName(e.object.name) : expr(e.object, env);
        const idx = e.index.kind === "int" ? String(e.index.value + 1)
          : `(${expr(e.index, env)} + 1)`;
        return `${obj}-ITEM(${idx})`;
      }
      case "lambda": return "0";
      case "await": return expr(e.expr, env);
      case "native": return "0";
    }
  };
  const cond = (e: Expr, env: Env): string => expr(e, env);

  const stmts = (ss: Stmt[], env: Env, inFn: boolean): string =>
    ss.map((s) => stmt(s, env, inFn)).filter(Boolean).join("\n");
  const stmt = (s: Stmt, env: Env, inFn: boolean): string => {
    switch (s.kind) {
      case "let": {
        if (!s.init) return "";
        if (s.init.kind === "array")
          return s.init.items.map((item, i) =>
            `MOVE ${expr(item, env)} TO ${cobolName(s.name)}-ITEM(${i + 1})`).join("\n");
        return assignTo(cobolName(s.name), s.init, env, s.type);
      }
      case "assign": {
        if (s.op !== "=" && s.target.kind === "name")
          return `COMPUTE ${cobolName(s.target.name)} = ${cobolName(s.target.name)} ${s.op[0]} ${expr(s.value, env)}`;
        const target = s.target.kind === "name" ? cobolName(s.target.name)
          : expr(s.target, env);
        return assignTo(target, s.value, env);
      }
      case "return": {
        if (!inFn) return "STOP RUN";
        if (!s.value) return "EXIT FUNCTION";
        return `${assignTo("SLOP-RESULT", s.value, env)}\nEXIT FUNCTION`;
      }
      case "expr": {
        const e = s.expr;
        if (e.kind === "call" && flattenName(e.callee) === "print") {
          const a = e.args[0];
          if (!a) return "DISPLAY \"\"";
          const parts = a.kind === "interp" ? a.parts
            : concatParts(a, env, sigs);
          if (parts)
            return `DISPLAY ${parts.map((x) =>
              typeof x === "string" ? JSON.stringify(x) : expr(x, env)).join(" ")}`;
          return `DISPLAY ${expr(a, env)}`;
        }
        if (e.kind === "binary" && (e.op === "+=" || e.op === "-=") && e.left.kind === "name")
          return `COMPUTE ${cobolName(e.left.name)} = ${cobolName(e.left.name)} ${e.op[0]} ${expr(e.right, env)}`;
        if (e.kind === "call")
          return `COMPUTE SLOP-TEMP = ${expr(e, env)}`;
        return `DISPLAY ${expr(e, env)}`;
      }
      case "if": {
        const then = stmts(s.then, env, inFn);
        if (s.else?.length === 1 && s.else[0]!.kind === "if") {
          const inner = stmt(s.else[0]!, env, inFn);
          return `IF ${cond(s.cond, env)}\n${indent(then)}\nELSE\n${indent(inner)}\nEND-IF`;
        }
        return `IF ${cond(s.cond, env)}\n${indent(then)}${s.else ? `\nELSE\n${indent(stmts(s.else, env, inFn))}` : ""}\nEND-IF`;
      }
      case "while":
        return `PERFORM UNTIL NOT ${cond(s.cond, env)}\n${indent(stmts(s.body, env, inFn))}\nEND-PERFORM`;
      case "forRange":
        return `PERFORM VARYING ${cobolName(s.name)} FROM ${expr(s.from, env)} BY 1 UNTIL ${cobolName(s.name)} ${s.inclusive ? ">" : ">="} ${expr(s.to, env)}\n${indent(stmts(s.body, env, inFn))}\nEND-PERFORM`;
      case "forEach": {
        const iterName = s.iter.kind === "name" ? s.iter.name : null;
        const size = iterName ? arraySizes.get(iterName) : undefined;
        const isParam = iterName !== null &&
          [...sigs.values()].some((f) => f.params.some((x) =>
            x.name === iterName && x.type?.kind === "array"));
        if (!iterName || (size === undefined && !isParam)) {
          t2(losses, "cobol/foreach", "forEach needs a literal-sized or parameter array (fixed OCCURS)");
          return "*> slop T2 cobol/foreach";
        }
        const limit = size !== undefined ? String(size)
          : `SLOP-${cobolName(iterName)}-COUNT`;
        const inner = `MOVE ${cobolName(iterName)}-ITEM(SLOP-I) TO ${cobolName(s.name)}\n${stmts(s.body, env, inFn)}`;
        return `PERFORM VARYING SLOP-I FROM 1 BY 1 UNTIL SLOP-I > ${limit}\n${indent(inner)}\nEND-PERFORM`;
      }
      case "forC": {
        const init = s.init ? stmt(s.init, env, inFn) + "\n" : "";
        const step = s.step ? "\n" + indent(stmt(s.step, env, inFn)) : "";
        return `${init}PERFORM UNTIL NOT ${s.cond ? cond(s.cond, env) : "1 = 1"}\n${indent(stmts(s.body, env, inFn))}${step}\nEND-PERFORM`;
      }
      case "break": return "EXIT PERFORM";
      case "continue": return "*> slop T2 cobol/continue";
      case "comment": return `*> ${s.text}`;
      case "native": return `*> slop T2 native ${s.lang}: ${s.source}`;
    }
  };
  const assignTo = (target: string, value: Expr, env: Env, _type?: Type): string => {
    const parts = value.kind === "interp" ? value.parts : concatParts(value, env, sigs);
    if (parts)
      return `STRING ${parts.map((x) =>
        typeof x === "string" ? JSON.stringify(x) : expr(x, env)).join(" ")} DELIMITED BY SIZE INTO ${target}`;
    if (value.kind === "string" || value.kind === "name" &&
        infer(value, env, sigs).kind === "string")
      return `MOVE ${expr(value, env)} TO ${target}`;
    return `COMPUTE ${target} = ${expr(value, env)}`;
  };

  const varDecls = (vars: { name: string; type: Type }[]): string[] => {
    const lines: string[] = [];
    for (const v of vars) {
      if (v.type.kind === "array") {
        const size = arraySizes.get(v.name) ?? 100;
        if (!arraySizes.has(v.name))
          t1(losses, "cobol/occurs-size", `array ${v.name} emitted with OCCURS 100 (size unknown)`);
        lines.push(`01 ${cobolName(v.name)}.`);
        lines.push(`   05 ${cobolName(v.name)}-ITEM ${cobolPic(v.type.of)} OCCURS ${size}.`);
      } else if (v.type.kind === "named") {
        lines.push(`01 ${cobolName(v.name)} PIC X(256).`);
        t1(losses, "cobol/named-type", `named type ${v.type.name} emitted as PIC X(256)`);
      } else {
        lines.push(`01 ${cobolName(v.name)} ${cobolPic(v.type)}.`);
      }
    }
    return lines;
  };

  const out: string[] = [];
  out.push("IDENTIFICATION DIVISION.");
  out.push("PROGRAM-ID. SLOP.");
  out.push("DATA DIVISION.");
  out.push("WORKING-STORAGE SECTION.");
  const mainVars = collectVars(main, sigs);
  out.push(...varDecls(mainVars));
  out.push("01 SLOP-TEMP PIC S9(9) COMP.");
  out.push("01 SLOP-I PIC S9(9) COMP.");
  for (const d of module.decls) {
    if (d.kind === "import") {
      t1(losses, "cobol/copy", "import emitted as COPY");
      out.push(`COPY ${cobolName(d.source)}.`);
    }
    if (d.kind === "struct") {
      out.push(`01 ${cobolName(d.name)}.`);
      for (const f of d.fields)
        out.push(`   05 ${cobolName(f.name)} ${cobolPic(f.type ?? T.int)}.`);
    }
    if (d.kind === "enum") {
      out.push(`01 ${cobolName(d.name)} PIC S9(9) COMP.`);
      d.variants.forEach((v, i) =>
        out.push(`   88 ${cobolName(d.name)}-${cobolName(v)} VALUE ${i}.`));
    }
    if (d.kind === "const") {
      const ty = d.type ?? infer(d.value, new Map(), sigs);
      out.push(`01 ${cobolName(d.name)} ${cobolPic(ty)} VALUE ${expr(d.value, new Map())}.`);
    }
    if (d.kind === "comment") out.push(`*> ${d.text}`);
    if (d.kind === "native") out.push(`*> slop T2 native ${d.lang}: ${d.source}`);
  }
  out.push("PROCEDURE DIVISION.");
  const mainEnv = bodyEnv([], main, sigs);
  if (main.length) out.push(stmts(main, mainEnv, false));
  if (!(main.length && main[main.length - 1]!.kind === "return"))
    out.push("STOP RUN.");
  out.push("END PROGRAM SLOP.");
  for (const d of fns) {
    const env = bodyEnv(d.params, d.body, sigs);
    const ret = retType(d, sigs);
    const vars = collectVars(d.body, sigs, d.params);
    out.push("");
    out.push("IDENTIFICATION DIVISION.");
    out.push(`FUNCTION-ID. ${cobolFn(d.name)}.`);
    out.push("DATA DIVISION.");
    out.push("WORKING-STORAGE SECTION.");
    out.push(...varDecls(vars));
    out.push("01 SLOP-TEMP PIC S9(9) COMP.");
    out.push("01 SLOP-I PIC S9(9) COMP.");
    out.push("LINKAGE SECTION.");
    for (const param of d.params) {
      if (param.type?.kind === "array") {
        t1(losses, "cobol/array-param", "array parameter emitted as OCCURS 100 + hidden count");
        out.push(`01 ${cobolName(param.name)}.`);
        out.push(`   05 ${cobolName(param.name)}-ITEM ${cobolPic(param.type.of)} OCCURS 100.`);
        out.push(`01 SLOP-${cobolName(param.name)}-COUNT PIC S9(9) COMP.`);
      } else {
        out.push(`01 ${cobolName(param.name)} ${cobolPic(param.type ?? T.int)}.`);
      }
    }
    out.push(`01 SLOP-RESULT ${cobolPic(ret.kind === "void" ? T.int : ret)}.`);
    const using = d.params.flatMap((x) => x.type?.kind === "array"
      ? [cobolName(x.name), `SLOP-${cobolName(x.name)}-COUNT`]
      : [cobolName(x.name)]);
    out.push(`PROCEDURE DIVISION USING ${using.join(" ")} RETURNING SLOP-RESULT.`);
    out.push(stmts(d.body, env, true));
    if (!(d.body.length && d.body[d.body.length - 1]!.kind === "return"))
      out.push("EXIT FUNCTION.");
    out.push(`END FUNCTION ${cobolFn(d.name)}.`);
  }
  return { code: out.filter((l) => l !== "").join("\n") + "\n", losses };
}

function cobolLift(source: string) {
  const losses = new Losses();
  scanT2(source, "cobol", losses, [
    [/\bGO\s+TO\b/i, "goto", "GO TO is native-only"],
    [/\bCALL\s+"/i, "call", "CALL to external programs is native-only in this subset"],
    [/\bACCEPT\b/i, "accept", "ACCEPT (input) is native-only in this subset"],
    [/\bREAD\b|\bWRITE\b.*\bFILE\b/i, "file-io", "file I/O is native-only"],
  ]);
  if (losses.tier === "T2") return { module: { decls: [] }, losses };
  let src = source.replace(/\*>.*$/gm, (m) => `//${m.slice(2)}`);
  // hyphenated names -> underscored, outside strings
  src = mapCode(src, (code) => {
    let out = code;
    for (let i = 0; i < 4; i++)
      out = out.replace(/([A-Za-z0-9])-(?=[A-Za-z])/g, "$1_");
    return out;
  });
  const p = makeParser(src, "cobol");
  for (const t of p.toks) if (t.kind === "ident") t.value = t.value.toLowerCase();
  p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false } };
  p.opMap = { and: "&&", or: "||" };
  // = is comparison in COBOL conditions; COMPUTE/MOVE parse targets first
  for (const t of p.toks) if (t.value === "=") t.value = "==";
  const expr = (pp: Parser): Expr => {
    let e = pp.parseExpr();
    // x OF foo -> member
    while (pp.is("of") && e.kind === "name") {
      pp.next();
      const obj = pp.ident();
      e = { kind: "member", object: { kind: "name", name: obj }, name: e.name };
    }
    return e;
  };
  p.primaryHook = (pp) => {
    if (pp.is("function")) {
      pp.next();
      let name = pp.ident();
      if (name.startsWith("slop_")) name = name.slice(5);
      pp.expect("(");
      const args: Expr[] = [];
      if (!pp.is(")")) { do { args.push(expr(pp)); } while (pp.match(",")); }
      pp.expect(")");
      return { kind: "call", callee: { kind: "name", name }, args };
    }
    if (pp.is("not")) {
      pp.next();
      // NOT = in conditions arrives as not == ; handled by caller shape
      return { kind: "unary", op: "!", expr: pp.parseUnary() };
    }
    return null;
  };
  const skipPeriods = () => { while (p.peek().value === "." || p.peek().kind === "newline") p.next(); };
  const VERBS = ["move", "compute", "add", "subtract", "multiply", "divide",
    "display", "if", "else", "end_if", "perform", "end_perform", "exit",
    "stop", "goback", "continue", "string", "call", "evaluate", "accept",
    "when", "end_evaluate"];

  type CobolVar = { name: string; type: Type; level: number; value?: Expr; occurs?: number };
  function parseDataSection(): CobolVar[] {
    const vars: CobolVar[] = [];
    let currentGroup: string | null = null;
    for (;;) {
      skipPeriods();
      const t = p.peek();
      if (t.kind === "comment") { p.next(); continue; }
      if (p.eof() || ["procedure", "identification", "environment"].includes(t.value)) break;
      if (t.value === "working_storage" || t.value === "linkage" ||
          t.value === "local_storage" || t.value === "file" || t.value === "section") {
        p.next();
        continue;
      }
      if (t.kind === "num") {
        const level = Number(p.next().value);
        const name = p.ident();
        let type: Type = T.int;
        let value: Expr | undefined;
        let occurs = 0;
        // consume until next level number / division at line scope:
        // PIC ... [OCCURS n] [VALUE v] .
        while (!p.eof() && p.peek().value !== "." &&
               !(p.peek().kind === "num" && p.peek(1).kind === "ident") &&
               !["procedure", "identification"].includes(p.peek().value)) {
          if (p.is("pic") || p.is("picture")) {
            p.next();
            // reconstruct PIC string: S9(9) / X(256) / 9(9)V9(9)
            let pic = "";
            while (!p.eof() && !["occurs", "value", "comp", "comp_3", "."].includes(p.peek().value) &&
                   p.peek().kind !== "num" || (p.peek().kind === "num" && pic.endsWith("("))) {
              pic += p.next().value;
              if (pic.length > 24) break;
            }
            if (/^x/i.test(pic)) type = T.string;
            else if (/v/i.test(pic)) type = T.float;
            else type = T.int;
            continue;
          }
          if (p.is("occurs")) {
            p.next();
            occurs = Number(p.next().value);
            continue;
          }
          if (p.is("value")) {
            p.next();
            value = expr(p);
            continue;
          }
          p.next();
        }
        skipPeriods();
        if (level === 1 || level === 77) currentGroup = name;
        if (level === 88) {
          // condition name: enum variant, recorded as const-ish var
          vars.push({ name, type: T.int, level, value });
          continue;
        }
        if (occurs > 0) type = T.array(type);
        vars.push({ name, type, level, value, occurs });
        void currentGroup;
        continue;
      }
      // unknown token in data division: skip
      p.next();
    }
    return vars;
  }

  function block(known: Set<string>, stops: string[]): Stmt[] {
    const body: Stmt[] = [];
    for (;;) {
      skipPeriods();
      if (p.eof() || stops.includes(p.peek().value)) break;
      const s = stmt(known);
      if (s) body.push(s);
    }
    return body;
  }
  function target(known: Set<string>): Expr {
    const name = p.ident();
    if (p.match("(")) {
      const idx = expr(p);
      p.expect(")");
      const base = name.endsWith("_item") ? name.slice(0, -5) : name;
      const zero = idx.kind === "int" ? { kind: "int", value: idx.value - 1 } as Expr
        : { kind: "binary", op: "-", left: idx, right: { kind: "int", value: 1 } } as Expr;
      return { kind: "index", object: { kind: "name", name: base }, index: zero };
    }
    if (p.is("of")) {
      p.next();
      const obj = p.ident();
      return { kind: "member", object: { kind: "name", name: obj }, name };
    }
    void known;
    return { kind: "name", name };
  }
  function stmt(known: Set<string>): Stmt | null {
    skipPeriods();
    const t = p.peek();
    if (t.kind === "comment") { p.next(); return { kind: "comment", text: t.value }; }
    if (p.eof()) return null;
    if (t.value === "move") {
      p.next();
      const value = expr(p);
      p.expect("to");
      const tgt = target(known);
      return assignOrLet(tgt, value, known);
    }
    if (t.value === "compute") {
      p.next();
      const tgt = target(known);
      p.expect("==");
      const value = expr(p);
      if (tgt.kind === "name" && tgt.name === "slop_temp")
        return { kind: "expr", expr: value };
      return assignOrLet(tgt, value, known);
    }
    if (t.value === "add" || t.value === "subtract") {
      const op = p.next().value === "add" ? "+=" : "-=";
      const value = expr(p);
      p.expect(op === "+=" ? "to" : "from");
      const tgt = target(known);
      return { kind: "assign", target: tgt, op, value };
    }
    if (t.value === "display") {
      p.next();
      const line = t.span.line;
      const args: Expr[] = [];
      while (!p.eof() && p.peek().span.line === line && p.peek().value !== "." &&
             !VERBS.includes(p.peek().value))
        args.push(expr(p));
      const arg = args.length === 1 ? args[0]!
        : { kind: "interp", parts: args } as Expr;
      return { kind: "expr", expr: { kind: "call",
        callee: { kind: "name", name: "print" }, args: [arg] } };
    }
    if (t.value === "string") {
      p.next();
      const parts: Expr[] = [];
      while (!p.is("delimited") && !p.eof()) parts.push(expr(p));
      p.expect("delimited"); p.expect("by"); p.expect("size");
      p.expect("into");
      const tgt = target(known);
      const value: Expr = { kind: "interp", parts };
      return assignOrLet(tgt, value, known);
    }
    if (t.value === "if") {
      p.next();
      const cond = cobolCond();
      const then = block(new Set(known), ["else", "end_if"]);
      let els: Stmt[] | undefined;
      if (p.match("else")) els = block(new Set(known), ["end_if"]);
      p.expect("end_if");
      return { kind: "if", cond, then, else: els };
    }
    if (t.value === "perform") {
      p.next();
      if (p.match("until")) {
        let cond = cobolCond();
        if (cond.kind === "unary" && cond.op === "!") cond = cond.expr;
        else cond = { kind: "unary", op: "!", expr: cond };
        const body = block(new Set(known), ["end_perform"]);
        p.expect("end_perform");
        return { kind: "while", cond, body };
      }
      if (p.match("varying")) {
        const name = p.ident();
        p.expect("from");
        const from = expr(p);
        p.expect("by");
        const step = expr(p);
        if (!(step.kind === "int" && step.value === 1))
          t2(losses, "cobol/perform-step", "PERFORM VARYING step other than 1 is native-only");
        p.expect("until");
        const cond = cobolCond();
        const body = block(new Set([...known, name]), ["end_perform"]);
        p.expect("end_perform");
        // UNTIL i >= to (exclusive) / i > to (inclusive) / i > size (foreach)
        if (cond.kind === "binary" && cond.left.kind === "name" &&
            cond.left.name === name && [">=", ">"].includes(cond.op)) {
          if (name === "slop_i" && body.length &&
              body[0]!.kind === "assign" && body[0]!.value.kind === "index") {
            const first = body[0] as Extract<Stmt, { kind: "assign" }>;
            const iterName = (first.value as Extract<Expr, { kind: "index" }>).object;
            const elemName = first.target.kind === "name" ? first.target.name : "x";
            return { kind: "forEach", name: elemName, iter: iterName,
              body: body.slice(1) };
          }
          return { kind: "forRange", name, from, to: cond.right,
            inclusive: cond.op === ">", body };
        }
        return { kind: "while",
          cond: { kind: "unary", op: "!", expr: cond }, body };
      }
      // PERFORM paragraph-name
      const para = p.ident();
      t2(losses, "cobol/perform-para", `PERFORM ${para} (paragraph) is native-only in this subset`);
      return { kind: "comment", text: `slop T2 cobol/perform-para ${para}` };
    }
    if (t.value === "evaluate") {
      p.next();
      const scrut = expr(p);
      const arms: CaseArm[] = [];
      for (;;) {
        skipPeriods();
        if (p.is("end_evaluate") || p.eof()) break;
        if (!p.match("when")) break;
        let cond: Expr | null = null;
        if (!p.match("other")) {
          const lo = expr(p);
          if (scrut.kind === "bool" && scrut.value === true) cond = lo;
          else if (p.match("thru") || p.match("through"))
            cond = rangeCond(scrut, lo, expr(p));
          else cond = eqCond(scrut, lo);
        }
        arms.push({ cond, body: block(new Set(known), ["when", "end_evaluate"]) });
      }
      p.match("end_evaluate");
      if (!arms.length) {
        t2(losses, "cobol/evaluate", "EVALUATE without WHEN arms is native-only");
        return { kind: "comment", text: "slop T2 cobol/evaluate" };
      }
      t1(losses, "cobol/evaluate", "EVALUATE lowered to if/else chain");
      const chain = caseChain(arms);
      return chain[0] ?? { kind: "comment", text: "empty EVALUATE" };
    }
    if (t.value === "exit") {
      p.next();
      const what = p.peek().value;
      if (what === "perform") { p.next(); return { kind: "break" }; }
      if (what === "function" || what === "program") { p.next(); return { kind: "return" }; }
      return { kind: "return" };
    }
    if (t.value === "stop") { p.next(); p.match("run"); return { kind: "return" }; }
    if (t.value === "goback") { p.next(); return { kind: "return" }; }
    if (t.value === "continue") {
      p.next();
      t1(losses, "cobol/continue", "CONTINUE is a no-op in COBOL; dropped");
      return null;
    }
    // unknown verb: skip line, T2 named
    t2(losses, `cobol/${t.value}`, `unsupported COBOL verb ${t.value}`);
    const line = t.span.line;
    while (!p.eof() && p.peek().span.line === line) p.next();
    return { kind: "comment", text: `slop T2 cobol/${t.value}` };
  }
  function assignOrLet(tgt: Expr, value: Expr, known: Set<string>): Stmt {
    if (tgt.kind === "name" && !known.has(tgt.name)) {
      known.add(tgt.name);
      return { kind: "let", name: tgt.name, mutable: true, init: value };
    }
    return { kind: "assign", target: tgt, op: "=", value };
  }
  function cobolCond(): Expr {
    // NOT (cond) / cond with = ==, NOT = !=
    if (p.is("not") && p.peek(1).value === "(") {
      p.next();
      return { kind: "unary", op: "!", expr: expr(p) };
    }
    let e = expr(p);
    // x NOT = y : expr stops at `not`
    if (p.is("not") && p.peek(1).value === "==") {
      p.next(); p.next();
      e = { kind: "binary", op: "!=", left: e, right: expr(p) };
    }
    return e;
  }

  const decls: Decl[] = [];
  while (!p.eof()) {
    skipPeriods();
    if (p.eof()) break;
    const t = p.peek();
    if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
    if (p.is("identification")) {
      p.next(); p.expect("division"); skipPeriods();
      const kindTok = p.next().value; // program_id / function_id
      skipPeriods();
      const progName = p.ident();
      skipPeriods();
      // DATA DIVISION
      let vars: CobolVar[] = [];
      if (p.match("data")) {
        p.expect("division"); skipPeriods();
        vars = parseDataSection();
      }
      // PROCEDURE DIVISION [USING ... RETURNING ...]
      p.expect("procedure"); p.expect("division");
      const params: string[] = [];
      let resultName = "slop_result";
      if (p.match("using")) {
        while (!p.is("returning") && p.peek().value !== "." && !p.eof())
          params.push(p.ident());
      }
      if (p.match("returning")) resultName = p.ident();
      skipPeriods();
      const known = new Set([...vars.map((v) => v.name), ...params]);
      const body = block(known, ["end"]);
      if (p.match("end")) {
        if (p.peek().kind === "ident") p.next(); // program/function
        if (p.peek().kind === "ident") p.next(); // name
        skipPeriods();
      }
      // strip trailing STOP RUN / EXIT FUNCTION returns
      const trimmed = body.filter((s, i) =>
        !(s.kind === "return" && !s.value && i === body.length - 1));
      if (kindTok === "function_id") {
        let name = progName.startsWith("slop_") ? progName.slice(5) : progName;
        const paramDecls: Param[] = params.map((pn) => ({
          name: pn,
          type: vars.find((v) => v.name === pn)?.type,
        }));
        const localLets: Stmt[] = vars
          .filter((v) => v.level !== 88 && !params.includes(v.name) &&
            v.name !== resultName &&
            !["slop_temp", "slop_i"].includes(v.name))
          .map((v): Stmt => v.name.endsWith("_item") && v.type.kind === "array"
            ? { kind: "let", name: v.name.slice(0, -5), type: v.type,
                mutable: true,
                init: { kind: "array", items: Array.from(
                  { length: v.occurs ?? 0 }, () => ({ kind: "int", value: 0 } as Expr)) } }
            : { kind: "let", name: v.name, type: v.type,
                mutable: true, init: v.value });
        let fullBody = [...localLets, ...trimmed];
        // slop_result assignment -> return
        const idx = [...fullBody].reverse().findIndex((s) =>
          (s.kind === "assign" || s.kind === "let") &&
          ((s.kind === "assign" && s.target.kind === "name" && s.target.name === resultName) ||
           (s.kind === "let" && s.name === resultName)));
        if (idx >= 0) {
          const i = fullBody.length - 1 - idx;
          const s = fullBody[i]!;
          const value = s.kind === "assign" ? s.value : s.init;
          fullBody = [...fullBody.slice(0, i),
            { kind: "return", value },
            ...fullBody.slice(i + 1).filter((x) => x.kind === "comment")];
        }
        const retVar = vars.find((v) => v.name === resultName);
        decls.push({ kind: "fn", name, params: paramDecls,
          ret: retVar?.type, body: fullBody, exported: true });
      } else {
        // main program: vars with VALUE -> const/let, body -> _main
        for (const v of vars) {
          if (v.level === 88) continue;
          if (v.name.endsWith("_item") || ["slop_temp", "slop_i"].includes(v.name)) continue;
          if (v.value !== undefined && v.type.kind !== "array")
            decls.push({ kind: "const", name: v.name, type: v.type, value: v.value, exported: true });
        }
        // struct groups: 01 group with 05 fields and no PIC of its own
        const groups = vars.filter((v) => v.level === 1);
        for (const g of groups) {
          const fields = vars.filter((v) => v.level === 5 &&
            !v.name.endsWith("_item"));
          // heuristic: only emit struct if group name is not a plain var
          // used in body as scalar; our emit marks arrays via _item.
          void fields;
          void g;
        }
        for (const v of vars) {
          if (v.name.endsWith("_item") && v.type.kind === "array") {
            pushMain(decls, { kind: "let", name: v.name.slice(0, -5),
              type: v.type, mutable: true,
              init: { kind: "array", items: Array.from(
                { length: v.occurs ?? 0 }, () => ({ kind: "int", value: 0 } as Expr)) } });
          }
        }
        for (const s of trimmed) pushMain(decls, s);
      }
      continue;
    }
    // stray token
    p.next();
  }
  const fixed = JSON.parse(JSON.stringify({ decls }, (_k, v) => {
    if (v && typeof v === "object" && v.kind === "call" &&
        v.callee?.kind === "name" && v.callee.name.endsWith("_item") &&
        v.args?.length === 1) {
      const idx = v.args[0];
      const zero = idx.kind === "int" ? { kind: "int", value: idx.value - 1 }
        : { kind: "binary", op: "-", left: idx, right: { kind: "int", value: 1 } };
      return { kind: "index",
        object: { kind: "name", name: v.callee.name.slice(0, -5) }, index: zero };
    }
    return v;
  })) as Module;
  return { module: fixed, losses };
}

export const cobol = definePreset({
  schema: "slop.preset/1", id: "lang/cobol", name: "COBOL",
  extensions: ["cob", "cbl"],
  // PIC truncation wraps digits; COMPUTE truncates to receiving field
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "none", string: "bytes", async: "none", memory: "manual" },
  lift: cobolLift, emit: cobolEmit,
});

import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { definePreset, type LanguagePreset, type Semantics } from "../preset";
import { indent } from "../emit";

// Functional family: F#, Erlang, Gleam, Elm, PureScript, ReasonML, ReScript,
// Common Lisp, Scheme, Racket, Clojure. (OCaml lives in ocaml.ts.)
//
// One shared lexer + Pratt expression parser drives the ML/C-call languages
// (juxtaposition application vs parenthesised calls, pipe direction, concat
// and equality operators are dialect data); one s-expression reader drives
// the Lisp family. One shared emitter folds IR statement bodies into each
// dialect's let/if/sequence forms. Everything lifts to / emits from the
// existing IR subset: fn, const, struct, enum, alias, import, let/assign,
// if, forEach, forRange, while (where native), return, print/len/str/int/
// float/bool/input/range/map/filter neutral calls, arrays, maps/records,
// lambdas, member/index. Literal/wildcard match/case/switch/cond in tail
// position lowers to if chains; constructor patterns, guards, macros,
// actors/processes, effects (Cmd/Effect/ports/externals), typeclasses,
// CLOS/protocols and continuations are T2 native-only, never silent.
// Assign in pure dialects emits as shadowing let (T1), refs in Reason/
// ReScript/F#, renamed variables in Erlang; while/break/continue emit T2
// where the language has no loop statement.

const name = (n: string): Expr => ({ kind: "name", name: n });
const callE = (callee: Expr, args: Expr[]): Expr => ({ kind: "call", callee, args });
const callN = (n: string, args: Expr[]): Expr => callE(name(n), args);
const strE = (v: string): Expr => ({ kind: "string", value: v });
const intE = (v: number): Expr => ({ kind: "int", value: v });
const binE = (op: string, left: Expr, right: Expr): Expr => ({ kind: "binary", op, left, right });

// ---- name mangling ----
const words = (n: string): string[] =>
  n.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w.toLowerCase());
const camel = (n: string) => {
  const w = words(n);
  return w.length ? w[0]! + w.slice(1).map((x) => x[0]!.toUpperCase() + x.slice(1)).join("") : n;
};
const pascal = (n: string) => {
  const w = words(n);
  return w.length ? w.map((x) => x[0]!.toUpperCase() + x.slice(1)).join("") : n;
};
const snake = (n: string) => words(n).join("_") || n;
const kebab = (n: string) => words(n).join("-") || n;
const isUpperName = (n: string) => /^[A-Z][A-Z0-9_]*$/.test(n) && /[A-Z]/.test(n);

function reservedName(n: string, reserved: Set<string>, suffix = "_"): string {
  let s = n.replace(/[^A-Za-z0-9_]/g, "_");
  if (/^[0-9]/.test(s)) s = "_" + s;
  return reserved.has(s) ? s + suffix : s;
}

// ---- shared loss noting (dedupe per construct) ----
type Ctx = {
  losses: Losses;
  structs: Map<string, { name: string; type?: Type }[]>;
  enums: Map<string, string[]>;
  variants: Set<string>;
  noted: Set<string>;
  refs: Set<string>;       // names emitted as refs (Reason/ReScript/F# mutable)
  renames: Map<string, string>; // Erlang variable versioning
  types: Map<string, string>;   // name -> inferred kind, for str/len guesses
};
const newCtx = (losses: Losses, module: Module): Ctx => ({
  losses,
  structs: new Map(module.decls.filter((d) => d.kind === "struct")
    .map((d) => [(d as Extract<Decl, { kind: "struct" }>).name,
      (d as Extract<Decl, { kind: "struct" }>).fields])),
  enums: new Map(module.decls.filter((d) => d.kind === "enum")
    .map((d) => [(d as Extract<Decl, { kind: "enum" }>).name,
      (d as Extract<Decl, { kind: "enum" }>).variants])),
  variants: new Set(module.decls.filter((d) => d.kind === "enum")
    .flatMap((d) => (d as Extract<Decl, { kind: "enum" }>).variants)),
  noted: new Set(), refs: new Set(), renames: new Map(), types: new Map(),
});
const note = (ctx: Ctx, construct: string, message: string) => {
  if (!ctx.noted.has(construct)) { ctx.noted.add(construct); ctx.losses.t1(construct, message); }
};
const note2 = (ctx: Ctx, construct: string, message: string) => {
  if (!ctx.noted.has(construct)) { ctx.noted.add(construct); ctx.losses.t2(construct, message); }
};

/** Names assigned anywhere in a body (need refs / mutable / renaming). */
function assignedNames(body: Stmt[]): Set<string> {
  const out = new Set<string>();
  const walk = (ss: Stmt[]) => {
    for (const s of ss) {
      if (s.kind === "assign" && s.target.kind === "name") out.add(s.target.name);
      if (s.kind === "if") { walk(s.then); walk(s.else ?? []); }
      if (s.kind === "while" || s.kind === "forRange" || s.kind === "forEach" || s.kind === "forC")
        walk(s.body);
    }
  };
  walk(body);
  return out;
}
const containsKind = (ss: Stmt[], kind: Stmt["kind"]): boolean =>
  ss.some((s) => s.kind === kind ||
    (s.kind === "if" && (containsKind(s.then, kind) || containsKind(s.else ?? [], kind))) ||
    ((s.kind === "while" || s.kind === "forEach" || s.kind === "forRange") &&
      containsKind(s.body, kind)));

// =====================================================================
// Lexer for ML / C-call dialects
// =====================================================================
type Tok = {
  kind: "ident" | "num" | "str" | "interp" | "punct" | "eof";
  value: string; line: number; col: number; parts?: string[];
};
type LexCfg = {
  lineComments: string[];
  blockComments: [string, string][];
  nestedBlock?: boolean;
  identExtra?: string;      // extra chars inside identifiers (prime etc.)
  interp?: "dollar" | "backtick" | null;
  atomQuote?: boolean;      // Erlang 'atom'
  charDollar?: boolean;     // Erlang $a
  hashTuple?: boolean;      // Gleam #( ) / Erlang #{ } handled by parser via #
};
const OPS = ["===", "!==", "...", "->>", "|>>", "&&&", "|||", "^^^", "<<<", ">>>", "->", "=>", "|>", "<|", ">>>", "<<<",
  ">>", "<<", "<>", "/=", "=/=", "=:=", "=<", "==", "!=", "<=", ">=", "&&", "||",
  "++", "::", "..", "<-", ":=", "**", "//", "+.", "-.", "*.", "/.", "<.", ">.",
  "<=.", ">=.", "==.", "!=.", "#(", "#{", "#[", ";;", "?.", "??", "+=", "-="];
const PUNCT = "()[]{},;:.+-*/%<>=!&|^~?@$#\\'\"`";

function lexFn(src: string, cfg: LexCfg, losses: Losses, lang: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0, line = 1, col = 0;
  const adv = (n: number) => {
    for (let k = 0; k < n; k++) {
      if (src[i] === "\n") { line++; col = 0; } else col++;
      i++;
    }
  };
  const readString = (quote: string, interp: boolean): { val: string; parts: string[] } => {
    let val = "", cur = "";
    const parts: string[] = [];
    adv(quote.length);
    while (i < src.length && !src.startsWith(quote, i)) {
      if (src[i] === "\\") {
        const n = src[i + 1] ?? "";
        const decoded = n === "n" ? "\n" : n === "t" ? "\t" : n === "r" ? "\r"
          : n === '"' ? '"' : n === "\\" ? "\\" : n === "'" ? "'" : n;
        val += decoded; cur += decoded; adv(2); continue;
      }
      if (interp && src[i] === "{" && quote === '"') { // F# $"...{expr}..."
        if (src[i + 1] === "{") { val += "{"; cur += "{"; adv(2); continue; }
        parts.push(cur); cur = "";
        adv(1);
        let depth = 1, expr = "";
        while (i < src.length && depth > 0) {
          if (src[i] === "{") depth++;
          if (src[i] === "}") { depth--; if (depth === 0) { adv(1); break; } }
          expr += src[i]; adv(1);
        }
        parts.push(expr); continue;
      }
      if (interp && src[i] === "$" && src[i + 1] === "{") { // ReScript `...${expr}`
        parts.push(cur); cur = "";
        adv(2);
        let depth = 1, expr = "";
        while (i < src.length && depth > 0) {
          if (src[i] === "{") depth++;
          if (src[i] === "}") { depth--; if (depth === 0) { adv(1); break; } }
          expr += src[i]; adv(1);
        }
        parts.push(expr); continue;
      }
      val += src[i]; cur += src[i]; adv(1);
    }
    adv(quote.length);
    parts.push(cur);
    return { val, parts };
  };

  while (i < src.length) {
    const c = src[i]!;
    if (c === " " || c === "\t" || c === "\r" || c === "\n") { adv(1); continue; }
    const startLine = line, startCol = col;
    let skipped = false;
    for (const lc of cfg.lineComments) {
      if (src.startsWith(lc, i)) {
        while (i < src.length && src[i] !== "\n") adv(1);
        skipped = true; break;
      }
    }
    if (skipped) continue;
    for (const [open, close] of cfg.blockComments) {
      if (src.startsWith(open, i)) {
        let depth = 1; adv(open.length);
        while (i < src.length && depth > 0) {
          if (cfg.nestedBlock && src.startsWith(open, i)) { depth++; adv(open.length); }
          else if (src.startsWith(close, i)) { depth--; adv(close.length); }
          else adv(1);
        }
        skipped = true; break;
      }
    }
    if (skipped) continue;
    // F# attributes / quotations are surfaced as tokens for the decl parser
    if (cfg.interp === "dollar" && c === "$" && src[i + 1] === '"') {
      adv(1);
      const { val, parts } = readString('"', true);
      toks.push(parts.length > 1
        ? { kind: "interp", value: val, parts, line: startLine, col: startCol }
        : { kind: "str", value: val, line: startLine, col: startCol });
      continue;
    }
    if (cfg.interp === "backtick" && c === "`") {
      const { val, parts } = readString("`", true);
      toks.push(parts.length > 1
        ? { kind: "interp", value: val, parts, line: startLine, col: startCol }
        : { kind: "str", value: val, line: startLine, col: startCol });
      continue;
    }
    if (c === '"' || (c === "@" && src[i + 1] === '"')) {
      if (c === "@") adv(1); // F# verbatim, escapes approximated
      const { val } = readString('"', false);
      toks.push({ kind: "str", value: val, line: startLine, col: startCol });
      continue;
    }
    if (cfg.atomQuote && c === "'") {
      adv(1); let val = "";
      while (i < src.length && src[i] !== "'") { val += src[i]; adv(1); }
      adv(1);
      toks.push({ kind: "ident", value: "'" + val + "'", line: startLine, col: startCol });
      continue;
    }
    if (cfg.charDollar && c === "$" && src[i + 1]) {
      const val = src[i + 1] === "\\" ? src[i + 2] ?? "" : src[i + 1]!;
      adv(src[i + 1] === "\\" ? 3 : 2);
      toks.push({ kind: "str", value: val, line: startLine, col: startCol });
      continue;
    }
    if (c === "'" && src[i + 2] === "'" && cfg.identExtra?.includes("'")) {
      // char literal 'a' (F#/Reason/ReScript) — but 'a type var has no closing
      toks.push({ kind: "str", value: src[i + 1]!, line: startLine, col: startCol });
      adv(3); continue;
    }
    if (/[0-9]/.test(c)) {
      let num = "";
      if (c === "0" && "xXoObB".includes(src[i + 1] ?? "")) {
        num += src[i] + src[i + 1]; adv(2);
        while (i < src.length && /[0-9a-fA-F_]/.test(src[i]!)) { num += src[i]; adv(1); }
      } else {
        while (i < src.length && /[0-9_]/.test(src[i]!)) { num += src[i]; adv(1); }
        if (src[i] === "#" && /^[0-9]+$/.test(num)) { // Erlang 16#ff
          const base = parseInt(num);
          adv(1); let digits = "";
          while (i < src.length && /[0-9a-zA-Z_]/.test(src[i]!)) { digits += src[i]; adv(1); }
          num = String(parseInt(digits.replace(/_/g, ""), base));
        } else {
          if (src[i] === "." && /[0-9]/.test(src[i + 1] ?? "")) {
            num += "."; adv(1);
            while (i < src.length && /[0-9_]/.test(src[i]!)) { num += src[i]; adv(1); }
          }
          if (src[i] === "e" || src[i] === "E") {
            let j = i + 1;
            if (src[j] === "+" || src[j] === "-") j++;
            if (/[0-9]/.test(src[j] ?? "")) {
              num += src[i]; adv(1);
              if (src[i] === "+" || src[i] === "-") { num += src[i]; adv(1); }
              while (i < src.length && /[0-9]/.test(src[i]!)) { num += src[i]; adv(1); }
            }
          }
          while (i < src.length && /[a-zA-Z]/.test(src[i]!)) adv(1); // 1.0f, 10L suffixes
        }
      }
      toks.push({ kind: "num", value: num.replace(/_/g, ""), line: startLine, col: startCol });
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let id = "";
      const extra = cfg.identExtra ?? "";
      while (i < src.length &&
        (/[A-Za-z0-9_]/.test(src[i]!) || extra.includes(src[i]!))) { id += src[i]; adv(1); }
      toks.push({ kind: "ident", value: id, line: startLine, col: startCol });
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (op) {
      toks.push({ kind: "punct", value: op, line: startLine, col: startCol });
      adv(op.length); continue;
    }
    if (PUNCT.includes(c)) {
      toks.push({ kind: "punct", value: c, line: startLine, col: startCol });
      adv(1); continue;
    }
    losses.t1(`${lang}/lex`, `unrecognised character ${JSON.stringify(c)} skipped`);
    adv(1);
  }
  toks.push({ kind: "eof", value: "", line, col });
  return toks;
}

// =====================================================================
// Shared expression parser (ML + C-call dialects)
// =====================================================================
type DCfg = {
  id: string;
  lex: LexCfg;
  juxtapose: boolean;
  keywords: Set<string>;
  trueLit: string; falseLit: string; nullLits: string[];
  concatOps: string[];
  wordOps: Record<string, string>; // mod/div/andalso/... -> IR op
  pipeLast: string[]; pipeFirst: string[];
  consOps: string[];
  braceKind: "record" | "block" | "tuple";
  erlangVars?: boolean;
  contentsDeref?: boolean;
};
const kw = (s: string) => new Set(s.split(" "));

class P {
  pos = 0;
  layout: number[] = [];
  refs = new Set<string>();
  constructor(public toks: Tok[], public cfg: DCfg, public losses: Losses) {}
  peek(k = 0): Tok { return this.toks[Math.min(this.pos + k, this.toks.length - 1)]!; }
  prev(): Tok { return this.toks[Math.max(0, this.pos - 1)]!; }
  next(): Tok { return this.toks[this.pos++]!; }
  eof() { return this.peek().kind === "eof"; }
  is(v: string) { return this.peek().value === v; }
  match(v: string) { if (this.is(v)) { this.pos++; return true; } return false; }
  expect(v: string) {
    if (!this.match(v))
      throw new Error(`${this.cfg.id}: expected "${v}" got "${this.peek().value}" line ${this.peek().line}`);
  }
  dedented(): boolean {
    if (!this.layout.length) return false;
    const t = this.peek();
    return t.line > this.prev().line && t.col <= this.layout[this.layout.length - 1]!;
  }
  ident(): string {
    const t = this.next();
    if (t.kind !== "ident")
      throw new Error(`${this.cfg.id}: expected name got "${t.value}" line ${t.line}`);
    return t.value;
  }
  /** IR name for a variable in this dialect. */
  varName(raw: string): string {
    if (this.cfg.erlangVars) {
      if (raw === "_") return "_";
      return raw.replace(/^_+/, (m) => m) === raw && /^[A-Z]/.test(raw)
        ? raw[0]!.toLowerCase() + raw.slice(1) : camel(raw.replace(/^_/, ""));
    }
    return raw.replace(/'+$/, "");
  }
}

function startsAtom(p: P): boolean {
  const t = p.peek();
  if (t.kind === "num" || t.kind === "str" || t.kind === "interp") return true;
  if (t.kind === "ident") return !p.cfg.keywords.has(t.value);
  return ["(", "[", "{", "#(", "#{", "\\"].includes(t.value);
}

const BIN_PREC: Record<string, number> = {
  "||": 2, "&&": 3, "==": 4, "!=": 4, "<": 4, "<=": 4, ">": 4, ">=": 4,
  "+": 6, "-": 6, "*": 7, "/": 7, "%": 7, "//": 7, "**": 8,
  "&": 3, "|": 2, "^": 3, "<<": 5, ">>": 5,
};

function parseExpr(p: P, minPrec = 0): Expr {
  let left = parseUnary(p);
  for (;;) {
    if (p.dedented() || p.eof()) return left;
    const t = p.peek();
    const raw = t.value;
    // pipe / apply / compose / cons / range / concat: dialect operators
    if (p.cfg.pipeLast.includes(raw) || p.cfg.pipeFirst.includes(raw)) {
      if (1 < minPrec) return left;
      const first = p.cfg.pipeFirst.includes(raw);
      p.next();
      const f = parseExpr(p, 2);
      left = f.kind === "call"
        ? { ...f, args: first ? [left, ...f.args] : [...f.args, left] }
        : callE(f, [left]);
      continue;
    }
    if (raw === "$" || raw === "<|") { // apply: f $ x
      if (0 < minPrec) return left;
      p.next();
      const arg = parseExpr(p, 1);
      left = left.kind === "call" ? { ...left, args: [...left.args, arg] } : callE(left, [arg]);
      continue;
    }
    if ((["<<<", ">>>"].includes(raw) && p.cfg.id === "purescript") ||
        ((raw === ">>" || raw === "<<") && p.cfg.id === "elm")) {
      if (5 < minPrec) return left;
      p.next();
      const r = parseExpr(p, 6);
      p.losses.t1(`${p.cfg.id}/compose`, "function composition lowered to lambda");
      const [f, g] = raw === ">>" || raw === ">>>" ? [left, r] : [r, left];
      left = { kind: "lambda", params: [{ name: "_x" }],
        body: callE(g, [callE(f, [name("_x")])]) };
      continue;
    }
    if (p.cfg.consOps.includes(raw)) {
      if (5 < minPrec) return left;
      p.next();
      const r = parseExpr(p, 5);
      p.losses.t1(`${p.cfg.id}/cons`, "cons lowered to [x] + xs");
      left = binE("+", { kind: "array", items: [left] }, r);
      continue;
    }
    if (raw === "..") { // F# range a..b inclusive
      if (5 < minPrec) return left;
      p.next();
      const r = parseExpr(p, 6);
      left = callN("range", [left, binE("+", r, intE(1))]);
      continue;
    }
    if (p.cfg.concatOps.includes(raw)) {
      if (5 < minPrec) return left;
      p.next();
      left = binE("+", left, parseExpr(p, 6));
      continue;
    }
    let irOp: string | undefined;
    if (t.kind === "ident" && p.cfg.wordOps[raw]) irOp = p.cfg.wordOps[raw];
    else if (t.kind === "punct") {
      irOp = ({ "=": p.cfg.id === "fsharp" ? "==" : undefined,
        "<>": p.cfg.id === "fsharp" || p.cfg.id === "gleam" || p.cfg.id === "purescript" ? undefined : "!=",
        "/=": "!=", "=/=": "!=", "=:=": "==", "=<": "<=", "===": "==", "!==": "!=",
        "+.": "+", "-.": "-", "*.": "*", "/.": "/", "<.": "<", ">.": ">",
        "&&&": "&", "|||": "|", "^^^": "^", "<<<": "<<", ">>>": ">>",
        "<=.": "<=", ">=.": ">=", "==.": "==", "!=.": "!=",
        "^": p.cfg.id === "fsharp" ? "**" : undefined,
      } as Record<string, string | undefined>)[raw] ?? (BIN_PREC[raw] ? raw : undefined);
      if (raw === "<>" && (p.cfg.id === "gleam" || p.cfg.id === "purescript")) irOp = undefined;
    }
    if (!irOp) return left;
    const prec = BIN_PREC[irOp]!;
    if (prec < minPrec) return left;
    if (raw === "===" || raw === "!==")
      p.losses.t1(`${p.cfg.id}/physical-eq`, `${raw} physical equality lowered to structural`);
    if (raw === "=" && p.cfg.id === "fsharp" && minPrec === 0 && p.layout.length === 0) {
      // top-level = is a binding, handled by decl parser before expr parsing
    }
    p.next();
    const right = parseExpr(p, irOp === "**" ? prec : prec + 1);
    left = binE(irOp, left, right);
  }
}

function parseUnary(p: P): Expr {
  const t = p.peek();
  if (t.value === "not" && t.kind === "ident") {
    p.next();
    return { kind: "unary", op: "!", expr: parseApp(p) };
  }
  if (t.value === "!") {
    p.next();
    const inner = parseApp(p);
    if (p.cfg.id === "fsharp") return inner; // ref deref
    if (inner.kind === "name" && p.refs.has(inner.name)) return inner; // Reason deref
    return { kind: "unary", op: "!", expr: inner };
  }
  if (t.value === "-" || t.value === "~") {
    p.next();
    const inner = parseApp(p);
    if (t.value === "-" && inner.kind === "int") return intE(-inner.value);
    if (t.value === "-" && inner.kind === "float") return { kind: "float", value: -inner.value };
    return { kind: "unary", op: t.value === "~" ? "~" : "-", expr: inner };
  }
  if (t.value === "await") {
    p.losses.t2(`${p.cfg.id}/await`, "await is native-only in this subset");
    p.next();
    return { kind: "await", expr: parseApp(p) };
  }
  return parseApp(p);
}

function parseApp(p: P): Expr {
  let e = parsePostfix(p);
  if (!p.cfg.juxtapose) return e;
  for (;;) {
    if (p.dedented() || !startsAtom(p)) return e;
    // a record/block brace on a new line is a new statement, not an argument
    if (p.is("{") && p.peek().line > p.prev().line) return e;
    const arg = parsePostfix(p);
    e = e.kind === "call" ? { ...e, args: [...e.args, arg] } : callE(e, [arg]);
  }
}

function parseCallArgs(p: P): Expr[] {
  p.expect("(");
  const args: Expr[] = [];
  if (!p.is(")")) {
    for (;;) {
      // Gleam/Reason labeled argument label: expr
      if (p.peek().kind === "ident" && p.peek(1).value === ":" &&
          (p.cfg.id === "gleam" || p.cfg.id === "reason" || p.cfg.id === "rescript")) {
        p.losses.t1(`${p.cfg.id}/label`, "labeled argument lowered to positional");
        p.next(); p.next();
      }
      if (p.is("_") && p.cfg.id === "gleam") {
        p.losses.t2("gleam/capture", "function capture fn(_, x) is native-only");
        p.next();
        args.push(name("_"));
      } else args.push(parseExpr(p));
      if (!p.match(",")) break;
      if (p.is(")")) break;
    }
  }
  p.expect(")");
  return args;
}

function parsePostfix(p: P): Expr {
  let e = parseAtom(p);
  for (;;) {
    if (p.dedented()) return e;
    if (p.is(".") && p.peek(1).kind === "ident" && p.peek().line === p.prev().line &&
        p.peek(1).line === p.peek().line) {
      p.next();
      const field = p.next().value;
      e = { kind: "member", object: e, name: field };
      continue;
    }
    if (p.is(".[") || (p.is(".") && p.peek(1).value === "[")) {
      p.next(); if (p.is("[")) p.next();
      const idx = parseExpr(p);
      p.expect("]");
      e = { kind: "index", object: e, index: idx };
      continue;
    }
    if (p.is("[") && p.peek().line === p.prev().line && !p.cfg.juxtapose) {
      p.next();
      const idx = parseExpr(p);
      p.expect("]");
      e = { kind: "index", object: e, index: idx };
      continue;
    }
    if (p.is("[") && p.peek().line === p.prev().line && p.cfg.id === "fsharp" &&
        p.peek().col === p.prev().col + p.prev().value.length) {
      p.next();
      const idx = parseExpr(p);
      p.expect("]");
      e = { kind: "index", object: e, index: idx };
      continue;
    }
    if (p.is("(") && (!p.cfg.juxtapose ||
        (e.kind === "member" && p.peek().col === p.prev().col + p.prev().value.length &&
         p.peek().line === p.prev().line))) {
      e = callE(e, parseCallArgs(p));
      continue;
    }
    if (p.is(":") && p.cfg.id === "erlang" && e.kind === "name" &&
        p.peek(1).kind === "ident") {
      p.next();
      const fn = p.next().value;
      e = { kind: "member", object: e, name: fn };
      continue;
    }
    if (p.is("#{") && p.cfg.id === "erlang") {
      p.losses.t2("erlang/map-update", "map update M#{...} is native-only");
      skipBalanced(p);
      continue;
    }
    if (p.is("#") && p.cfg.id === "erlang" && e.kind === "name") {
      // record access P#point.x
      p.next();
      const rec = p.ident();
      p.expect(".");
      const field = p.ident();
      e = { kind: "member", object: e, name: field };
      void rec;
      continue;
    }
    return e;
  }
}

function skipBalanced(p: P) {
  const open = p.next().value;
  const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}", "#{": "}", "#(": ")" };
  const close = pairs[open] ?? "}";
  let depth = 1;
  while (!p.eof() && depth > 0) {
    const v = p.next().value;
    if (v === open || ["(", "[", "{"].includes(v)) depth++;
    else if (v === close || [")", "]", "}"].includes(v)) depth--;
  }
}

/** Skip tokens until a stop value at depth 0 (not consumed). */
function skipTo(p: P, stops: string[]) {
  let depth = 0;
  while (!p.eof()) {
    const v = p.peek().value;
    if (depth === 0 && stops.includes(v)) return;
    if (["(", "[", "{", "#{", "#("].includes(v)) depth++;
    if ([")", "]", "}"].includes(v)) { if (depth === 0) return; depth--; }
    p.next();
  }
}

// ---- atoms / primary forms ----
function parseAtom(p: P): Expr {
  const cfg = p.cfg;
  const t = p.next();
  if (t.kind === "num") {
    const isFloat = /[.eE]/.test(t.value) && !/^0[xXoObB]/.test(t.value);
    return isFloat ? { kind: "float", value: parseFloat(t.value) }
      : { kind: "int", value: parseInt(t.value) };
  }
  if (t.kind === "str") return strE(t.value);
  if (t.kind === "interp") {
    const parts: (string | Expr)[] = (t.parts ?? []).map((part, idx) => {
      if (idx % 2 === 0) return part;
      const sub = new P(lexFn(part, cfg.lex, p.losses, cfg.id), cfg, p.losses);
      sub.refs = p.refs;
      return parseExpr(sub);
    });
    return { kind: "interp", parts };
  }
  if (t.value === "(") {
    // Reason/ReScript lambda (a, b) => ... / (a: int): int => ... / () => ...
    if ((cfg.id === "reason" || cfg.id === "rescript") && lambdaAhead(p)) {
      const params = parseParenParams(p);
      const ret = p.match(":") ? parseReasonType(p) : undefined;
      p.expect("=>");
      const body = parseLambdaBody(p);
      return { kind: "lambda", params, ret, body };
    }
    if (p.match(")")) return { kind: "null" };
    const first = parseExpr(p);
    if (p.is(":") && (cfg.id === "fsharp" || cfg.id === "reason" || cfg.id === "rescript")) {
      p.next(); parseTypeFor(p); // ascription
      p.expect(")");
      return first;
    }
    if (p.match(",")) {
      const items = [first];
      while (!p.is(")") && !p.eof()) {
        items.push(parseExpr(p));
        if (!p.match(",")) break;
      }
      p.expect(")");
      p.losses.t1(`${cfg.id}/tuple`, "tuple lowered to array");
      return { kind: "array", items };
    }
    p.expect(")");
    return first;
  }
  if (t.value === "[") return parseListLit(p);
  if (t.value === "#(") { // Gleam tuple
    const items: Expr[] = [];
    if (!p.is(")")) {
      do { items.push(parseExpr(p)); } while (p.match(","));
    }
    p.expect(")");
    p.losses.t1("gleam/tuple", "tuple lowered to array");
    return { kind: "array", items };
  }
  if (t.value === "#{") { // Erlang map
    const entries: { key: Expr; value: Expr }[] = [];
    while (!p.is("}") && !p.eof()) {
      const key = parseExpr(p);
      if (!p.match("=>") && !p.match(":=")) p.expect("=>");
      entries.push({ key, value: parseExpr(p) });
      if (!p.match(",")) break;
    }
    p.expect("}");
    return { kind: "map", entries };
  }
  if (t.value === "{") {
    if (cfg.braceKind === "tuple") { // Erlang tuple / record handled by caller forms
      if (p.match("}")) return { kind: "array", items: [] };
      const items = [parseExpr(p)];
      while (p.match(",")) items.push(parseExpr(p));
      p.expect("}");
      p.losses.t1("erlang/tuple", "tuple lowered to array");
      return { kind: "array", items };
    }
    if (cfg.braceKind === "block") {
      const body = parseBlock(p, new Set());
      p.expect("}");
      return callN("__block", [{ kind: "lambda", params: [], body }]);
    }
    // record literal, or Reason/ReScript block starting with let/expr
    if ((cfg.id === "reason" || cfg.id === "rescript") &&
        !(p.peek().kind === "ident" && p.peek(1).value === ":")) {
      const body = parseBlock(p, new Set());
      p.expect("}");
      return callN("__block", [{ kind: "lambda", params: [], body }]);
    }
    return parseRecordLit(p);
  }
  if (t.value === "\\") { // Elm/PureScript lambda
    const params: Param[] = [];
    while (!p.is("->") && !p.eof()) {
      const pt = p.next();
      if (pt.kind === "ident") params.push({ name: pt.value });
      else if (pt.value === "(" && p.match(")")) { /* unit */ }
      else {
        p.losses.t2(`${cfg.id}/pattern-lambda`, "pattern lambda parameter is native-only");
        params.push({ name: `arg${params.length}` });
      }
    }
    p.expect("->");
    return { kind: "lambda", params, body: parseLambdaBody(p) };
  }
  if (t.kind === "ident") {
    const v = t.value;
    if (v === cfg.trueLit) return { kind: "bool", value: true };
    if (v === cfg.falseLit) return { kind: "bool", value: false };
    if (cfg.nullLits.includes(v)) return { kind: "null" };
    switch (v) {
      case "if": return parseIfExpr(p);
      case "match": case "case": case "switch": return parseCase(p, v);
      case "fun": case "fn": return parseFunLambda(p, v);
      case "function":
        p.losses.t2(`${cfg.id}/function-match`, "function | pattern matching is native-only");
        return name("__patternFn");
      case "let":
        if (cfg.id === "elm" || cfg.id === "purescript") return parseLetIn(p);
        p.pos--; // statement form; caller (body parser) owns it
        throw new Error(`${cfg.id}: let in expression position line ${t.line}`);
      case "do":
        if (cfg.id === "purescript") {
          const body = parseDoBlock(p);
          return callN("__do", [{ kind: "lambda", params: [], body }]);
        }
        return parseExpr(p);
      case "try": {
        p.losses.t2(`${cfg.id}/try`, "try/with is native-only in this subset");
        const inner = parseExpr(p);
        skipTo(p, ["with", "catch", "end"]);
        if (p.match("with") || p.match("catch")) skipTo(p, ["end"]);
        p.match("end");
        return inner;
      }
      case "receive": {
        p.losses.t2("erlang/receive", "receive (actor mailbox) is native-only");
        skipTo(p, ["end"]);
        p.match("end");
        return { kind: "null" };
      }
      case "async": case "task": case "seq": case "query": case "mailbox": {
        if (cfg.id === "fsharp" && p.is("{")) {
          p.losses.t2("fsharp/computation", `${v} computation expression (effect) is native-only`);
          skipBalanced(p);
          return { kind: "null" };
        }
        return name(v);
      }
      case "panic": case "todo": {
        if (cfg.id === "gleam") {
          p.losses.t2(`gleam/${v}`, `${v} is native-only`);
          if (p.is("as")) { p.next(); parseExpr(p); }
          return { kind: "null" };
        }
        return name(v);
      }
      case "assert": {
        p.losses.t2(`${cfg.id}/assert`, "assert is native-only in this subset");
        parseExpr(p);
        return { kind: "null" };
      }
      case "list": {
        if (cfg.id === "rescript" && p.is("{")) { // list{1, 2}
          p.next();
          const items: Expr[] = [];
          while (!p.is("}") && !p.eof()) {
            if (p.match("...")) {
              p.losses.t1("rescript/cons", "list spread lowered to concat");
              const tail = parseExpr(p);
              p.expect("}");
              return binE("+", { kind: "array", items }, tail);
            }
            items.push(parseExpr(p));
            if (!p.match(",")) break;
          }
          p.expect("}");
          return { kind: "array", items };
        }
        return name(v);
      }
      case "dict": {
        if (cfg.id === "rescript" && p.is("{")) {
          p.next();
          const entries: { key: Expr; value: Expr }[] = [];
          while (!p.is("}") && !p.eof()) {
            const key = parseExpr(p);
            p.expect(":");
            entries.push({ key, value: parseExpr(p) });
            if (!p.match(",")) break;
          }
          p.expect("}");
          return { kind: "map", entries };
        }
        return name(v);
      }
    }
    if (cfg.keywords.has(v) && v !== "unit" && v !== "echo")
      throw new Error(`${cfg.id}: unexpected keyword "${v}" line ${t.line}`);
    // Reason/ReScript single-param lambda x => ...
    if ((cfg.id === "reason" || cfg.id === "rescript") && p.is("=>")) {
      p.next();
      return { kind: "lambda", params: [{ name: v }], body: parseLambdaBody(p) };
    }
    if (cfg.erlangVars) {
      if (/^[A-Z_]/.test(v)) return name(p.varName(v));
      const quoted = v.startsWith("'") ? v.slice(1, -1) : v;
      // lowercase ident: function call if followed by ( or :, else atom
      if (p.is("(") || p.is(":")) return name(quoted);
      if (p.is("{") && p.peek().col === t.col + t.value.length) {
        // record literal #point{...} reaches here as name then { — handled in postfix caller
        return name(quoted);
      }
      return strE(quoted);
    }
    return name(v.replace(/'+$/, ""));
  }
  if (t.value === "#" && cfg.id === "erlang") {
    // #point{x = 1, y = 2} record literal
    const rec = p.ident();
    p.expect("{");
    const entries: { key: Expr; value: Expr }[] = [];
    while (!p.is("}") && !p.eof()) {
      const field = p.ident();
      p.expect("=");
      entries.push({ key: strE(field), value: parseExpr(p) });
      if (!p.match(",")) break;
    }
    p.expect("}");
    return callN(pascal(rec), [{ kind: "map", entries }]);
  }
  if (t.value === "<" && (cfg.id === "reason" || cfg.id === "rescript")) {
    p.losses.t2(`${cfg.id}/jsx`, "JSX is native-only");
    skipTo(p, [">"]);
    p.match(">");
    return { kind: "null" };
  }
  if (t.value === "@") {
    p.losses.t2(`${cfg.id}/decorator`, "decorators/attributes in expression position are native-only");
    p.ident();
    return parseAtom(p);
  }
  throw new Error(`${cfg.id}: unexpected "${t.value}" line ${t.line}`);
}

function lambdaAhead(p: P): boolean {
  // at token after '('; find matching ')' then check =>
  let depth = 1, k = 0;
  while (true) {
    const t = p.peek(k);
    if (t.kind === "eof") return false;
    if (t.value === "(") depth++;
    if (t.value === ")") { depth--; if (depth === 0) break; }
    k++;
  }
  let j = k + 1;
  if (p.peek(j).value === ":") { // return type annotation
    j++;
    let d = 0;
    while (true) {
      const t = p.peek(j);
      if (t.kind === "eof") return false;
      if (["(", "[", "{"].includes(t.value)) d++;
      if ([")", "]", "}"].includes(t.value)) { if (d === 0) break; d--; }
      if (d === 0 && t.value === "=>") break;
      j++;
    }
  }
  return p.peek(j).value === "=>";
}

function parseParenParams(p: P): Param[] {
  // '(' already consumed by parseAtom; parse params up to ')'
  const params: Param[] = [];
  if (p.match(")")) return params;
  for (;;) {
    if (p.match(")")) break;
    if (p.is("(") && p.peek(1).kind === "ident" && p.peek(2).value === ":") {
      p.next();
      const pname = p.ident();
      p.next();
      const ptype = parseTypeFor(p);
      p.expect(")");
      params.push({ name: pname, type: ptype });
    } else if (p.is("(") || p.is("{") || p.is("[")) {
      p.losses.t2(`${p.cfg.id}/pattern-param`, "destructuring parameter is native-only");
      skipBalanced(p);
      params.push({ name: `arg${params.length}` });
    } else if (p.is("~")) {
      p.losses.t2(`${p.cfg.id}/labeled-param`, "labeled parameter is native-only");
      p.next();
      params.push({ name: p.ident() });
      if (p.match(":")) parseTypeFor(p);
      if (p.match("=")) parseExpr(p);
    } else {
      const pname = p.ident();
      const type = p.match(":") ? parseTypeFor(p) : undefined;
      const def = p.match("=") ? parseExpr(p) : undefined;
      params.push({ name: pname, type, default: def });
    }
    if (p.match(",")) continue;
    p.expect(")");
    break;
  }
  return params;
}

function collapseBody(body: Stmt[]): Expr | Stmt[] {
  return body.length === 1 && body[0]!.kind === "return" && body[0]!.value
    ? body[0]!.value : body;
}
function parseLambdaBody(p: P): Expr | Stmt[] {
  if (p.is("{") && (p.cfg.id === "gleam" || p.cfg.id === "reason" || p.cfg.id === "rescript")) {
    p.next();
    const body = parseBlock(p, new Set());
    p.expect("}");
    return collapseBody(body);
  }
  const stmts = tailStmts(parseExpr(p), p);
  return stmts.length === 1 && stmts[0]!.kind === "return" && stmts[0]!.value
    ? stmts[0]!.value : stmts;
}

function parseFunLambda(p: P, kwd: string): Expr {
  const cfg = p.cfg;
  if (cfg.id === "gleam") { // fn(x: Int) -> Int { body }
    const params = p.is("(") ? (p.next(), parseParenParams(p)) : [];
    if (p.match("->")) parseTypeFor(p);
    p.expect("{");
    const body = parseBlock(p, new Set(params.map((x) => x.name)));
    p.expect("}");
    return { kind: "lambda", params, body: collapseBody(body) };
  }
  if (cfg.id === "erlang") { // fun(X) -> expr; (Y) -> expr end
    if (p.peek().kind === "ident" && p.peek(1).value === "/") {
      p.losses.t2("erlang/fun-ref", "fun name/arity reference is native-only");
      p.next(); p.next(); p.next();
      return name("__funRef");
    }
    p.expect("(");
    const params: Param[] = [];
    if (!p.is(")")) {
      do {
        const pt = p.peek();
        if (/^[A-Z_]/.test(pt.value)) params.push({ name: p.varName(p.next().value) });
        else {
          p.losses.t2("erlang/pattern-param", "pattern parameter is native-only");
          skipTo(p, [",", ")"]);
          params.push({ name: `arg${params.length}` });
        }
      } while (p.match(","));
    }
    p.expect(")");
    p.expect("->");
    const body = parseErlangSeq(p, new Set(params.map((x) => x.name)));
    if (p.match(";")) {
      p.losses.t2("erlang/multi-clause", "multi-clause fun is native-only");
      skipTo(p, ["end"]);
    }
    p.expect("end");
    return { kind: "lambda", params, body: collapseBody(body) };
  }
  // F# fun x y -> expr
  void kwd;
  const params: Param[] = [];
  while (!p.is("->") && !p.eof()) {
    if (p.is("(")) {
      p.next();
      if (p.match(")")) continue;
      const pname = p.ident();
      const type = p.match(":") ? parseTypeFor(p) : undefined;
      p.expect(")");
      params.push({ name: pname, type });
    } else if (p.peek().kind === "ident") params.push({ name: p.next().value });
    else {
      p.losses.t2("fsharp/pattern-lambda", "pattern lambda parameter is native-only");
      p.next();
      params.push({ name: `arg${params.length}` });
    }
  }
  p.expect("->");
  return { kind: "lambda", params, body: parseLambdaBody(p) };
}

function parseIfExpr(p: P): Expr {
  const cfg = p.cfg;
  if (cfg.id === "erlang") {
    p.losses.t2("erlang/guard-if", "guard if is native-only; use case");
    skipTo(p, ["end"]);
    p.match("end");
    return { kind: "null" };
  }
  if (cfg.id === "reason" || cfg.id === "rescript") {
    let cond: Expr;
    if (p.is("(") && cfg.id === "reason") { p.next(); cond = parseExpr(p); p.expect(")"); }
    else cond = parseExpr(p);
    const thenB = parseBranchBlock(p);
    let elseB: Expr = { kind: "null" };
    if (p.match("else")) {
      elseB = p.is("if") ? (p.next(), parseIfExpr(p)) : parseBranchBlock(p);
    }
    return callN("__if", [cond, thenB, elseB]);
  }
  // ML if c then a else b
  const cond = parseExpr(p);
  p.expect("then");
  const thenB = parseBranchExpr(p);
  if (!p.match("else")) {
    // F# if-then statement form reaches here only nested; unit else
    return callN("__if", [cond, thenB, { kind: "null" }]);
  }
  const elseB = p.is("if") ? (p.next(), parseIfExpr(p)) : parseBranchExpr(p);
  return callN("__if", [cond, thenB, elseB]);
}

function parseBranchExpr(p: P): Expr {
  if (p.is("do") && p.cfg.id === "purescript") {
    p.next();
    return { kind: "lambda", params: [], body: parseDoBlock(p) };
  }
  return parseExpr(p);
}
function parseBranchBlock(p: P): Expr {
  if (p.is("{")) {
    p.next();
    const body = parseBlock(p, new Set());
    p.expect("}");
    return { kind: "lambda", params: [], body };
  }
  return parseExpr(p);
}

function parseListLit(p: P): Expr {
  const cfg = p.cfg;
  // Reason/ReScript array [|1, 2|]
  if (p.match("|")) {
    const items: Expr[] = [];
    while (!p.is("|") && !p.eof()) {
      items.push(parseExpr(p));
      if (!p.match(",") && !p.match(";")) break;
    }
    p.expect("|"); p.expect("]");
    return { kind: "array", items };
  }
  if (p.match("]")) return { kind: "array", items: [] };
  const items: Expr[] = [];
  for (;;) {
    if (p.match("..") || p.match("...")) { // Gleam/Reason spread tail
      p.losses.t1(`${cfg.id}/cons`, "list spread lowered to concat");
      const tail = parseExpr(p);
      p.expect("]");
      return binE("+", { kind: "array", items }, tail);
    }
    items.push(parseExpr(p));
    if (p.match("|")) { // Erlang [X | Xs]
      p.losses.t1("erlang/cons", "cons [x|xs] lowered to [x] + xs");
      const tail = parseExpr(p);
      p.expect("]");
      return binE("+", { kind: "array", items }, tail);
    }
    if (p.is("..") && items.length === 1) { // [1..3] range; parseExpr already folds a..b
      p.next();
      const to = parseExpr(p);
      p.expect("]");
      return callN("range", [items[0]!, binE("+", to, intE(1))]);
    }
    if (!p.match(",") && !p.match(";")) break;
    if (p.is("]")) break;
  }
  p.expect("]");
  return { kind: "array", items };
}

function parseRecordLit(p: P): Expr {
  const cfg = p.cfg;
  // '{' consumed. Entries: field = expr (ML) / field: expr (Reason/ReScript)
  // Record update { p with X = 1 } / { p | x = 1 } is T2.
  if (p.peek().kind === "ident" &&
      (p.peek(1).value === "with" || p.peek(1).value === "|")) {
    p.losses.t2(`${cfg.id}/record-update`, "record update is native-only in this subset");
    skipTo(p, ["}"]);
    p.expect("}");
    return { kind: "null" };
  }
  const entries: { key: Expr; value: Expr }[] = [];
  while (!p.is("}") && !p.eof()) {
    const field = p.ident();
    if (!p.match("=") && !p.match(":")) p.expect("=");
    entries.push({ key: strE(field), value: parseExpr(p) });
    if (!p.match(",") && !p.match(";")) break;
    if (p.is("}")) break;
  }
  p.expect("}");
  return { kind: "map", entries };
}

/** Pattern: literal expr, variable name, _ -> null, else T2 marker. */
function parsePattern(p: P, stops: string[]): Expr | null {
  const t = p.peek();
  if (t.value === "_") { p.next(); return null; }
  if (t.kind === "num" || t.kind === "str" ||
      t.value === p.cfg.trueLit || t.value === p.cfg.falseLit ||
      p.cfg.nullLits.includes(t.value) ||
      (t.value === "-" && p.peek(1).kind === "num"))
    return parseAtom(p);
  if (t.kind === "ident" && !/^[A-Z]/.test(t.value) && !p.cfg.keywords.has(t.value) &&
      !p.cfg.erlangVars) {
    p.next();
    return name(t.value);
  }
  if (t.kind === "ident" && p.cfg.erlangVars && /^[A-Z_]/.test(t.value)) {
    p.next();
    return name(p.varName(t.value));
  }
  if (t.kind === "ident" && p.cfg.erlangVars && /^[a-z]/.test(t.value)) {
    p.next();
    return strE(t.value); // atom pattern
  }
  p.losses.t2(`${p.cfg.id}/pattern`, "constructor/list/tuple pattern is native-only");
  skipTo(p, stops);
  return name("__pattern");
}

function parseCase(p: P, kwd: string): Expr {
  const cfg = p.cfg;
  let subject: Expr;
  if (kwd === "switch" && cfg.id === "reason" && p.is("(")) {
    p.next(); subject = parseExpr(p); p.expect(")");
  } else subject = parseExpr(p);
  if (kwd === "match") p.expect("with");
  else if (kwd === "case" && (cfg.id === "elm" || cfg.id === "purescript" || cfg.id === "erlang"))
    p.expect("of");
  const braced = p.match("{");
  const armCol = p.peek().col;
  const args: Expr[] = [subject];
  p.layout.push(armCol);
  while (!p.eof() && !p.is("}") && !p.is("end")) {
    p.match("|");
    if (p.is("}") || p.is("end") || p.eof()) break;
    if (!braced && cfg.id !== "erlang" && p.peek().col < armCol) break;
    const pat = parsePattern(p, ["->", "=>", "when", "if"]);
    if (p.is("when") || (p.is("if") && cfg.id === "gleam")) {
      p.losses.t2(`${cfg.id}/guard`, "match guard is native-only");
      skipTo(p, ["->", "=>"]);
    }
    if (p.is("|")) { // or-pattern
      p.losses.t2(`${cfg.id}/or-pattern`, "or-pattern is native-only");
      skipTo(p, ["->", "=>"]);
    }
    if (!p.match("->") && !p.match("=>")) p.expect("->");
    let body: Expr;
    if (cfg.id === "gleam" || cfg.id === "reason" || cfg.id === "rescript") {
      const stmts = parseBlock(p, new Set(), true, armCol);
      body = { kind: "lambda", params: [], body: stmts };
    } else if (cfg.id === "erlang") {
      const stmts = parseErlangSeq(p, new Set());
      body = { kind: "lambda", params: [], body: stmts };
      p.match(";");
    } else {
      body = parseExpr(p);
    }
    args.push(pat ?? name("_"), body);
    if (braced && p.is("}")) break;
  }
  p.layout.pop();
  if (braced) p.expect("}");
  if (cfg.id === "erlang") p.expect("end");
  return callN("__case", args);
}

function parseLetIn(p: P): Expr {
  // Elm/PureScript let bindings in body (indented block, optional `in`)
  const bindCol = p.peek().col;
  const stmts: Stmt[] = [];
  const scope = new Set<string>();
  p.layout.push(bindCol);
  while (!p.eof() && !p.is("in")) {
    if (p.peek().col < bindCol) break;
    const s = parseMlBinding(p, scope);
    if (s) stmts.push(s);
    if (p.is("in")) break;
    if (p.peek().col < bindCol) break;
  }
  p.layout.pop();
  p.match("in");
  const body = tailStmts(parseExpr(p), p);
  return callN("__let", [{ kind: "lambda", params: [], body: [...stmts, ...body] }]);
}

/** One ML binding: name params [: type] = expr  (let already consumed or not). */
function parseMlBinding(p: P, scope: Set<string>): Stmt | null {
  const cfg = p.cfg;
  p.match("let");
  p.match("rec");
  const mutable = p.match("mutable");
  if (p.is("(")) {
    p.next();
    if (p.match(")")) {
      p.expect("=");
      return { kind: "expr", expr: parseExpr(p) };
    }
    p.losses.t2(`${cfg.id}/pattern-let`, "tuple destructuring let is native-only");
    skipTo(p, ["="]);
    p.expect("=");
    parseExpr(p);
    return { kind: "comment", text: `slop T2 ${cfg.id}/pattern-let` };
  }
  if (p.is("_")) {
    p.next();
    p.expect("=");
    return { kind: "expr", expr: parseExpr(p) };
  }
  const bindName = p.ident();
  const params: Param[] = [];
  while (!p.is("=") && !p.is(":") && !p.eof() && !p.dedented()) {
    if (p.is("(")) {
      p.next();
      if (p.match(")")) continue;
      const pname = p.ident();
      const type = p.match(":") ? parseTypeFor(p) : undefined;
      p.expect(")");
      params.push({ name: pname, type });
    } else if (p.peek().kind === "ident" && !cfg.keywords.has(p.peek().value)) {
      params.push({ name: p.next().value });
    } else break;
  }
  const ret = p.match(":") ? parseTypeFor(p) : undefined;
  p.expect("=");
  const value = parseExpr(p);
  if (params.length) {
    scope.add(bindName);
    const body = tailStmts(value, p);
    return { kind: "let", name: bindName, mutable: false,
      init: { kind: "lambda", params, ret, body } };
  }
  if (scope.has(bindName) && !mutable) {
    return { kind: "assign", target: name(bindName), op: "=", value };
  }
  scope.add(bindName);
  return { kind: "let", name: bindName, mutable, init: value, type: ret };
}

// ---- tail position / nested markers ----
function tailStmts(e: Expr, p: P, isReturn = true): Stmt[] {
  if (e.kind === "call" && e.callee.kind === "name") {
    const n = e.callee.name;
    if (n === "__if") {
      const branch = (b: Expr): Stmt[] =>
        b.kind === "lambda" && Array.isArray(b.body) ? b.body : tailStmts(b, p, isReturn);
      return [{ kind: "if", cond: e.args[0]!, then: branch(e.args[1]!),
        else: branch(e.args[2]!) }];
    }
    if (n === "__case") {
      const subject = e.args[0]!;
      const pats = e.args.filter((_, i) => i % 2 === 1);
      const exhaustiveBool =
        pats.some((x) => x.kind === "bool" && x.value) &&
        pats.some((x) => x.kind === "bool" && !x.value);
      let out: Stmt[] | undefined;
      for (let i = e.args.length - 2; i >= 1; i -= 2) {
        const pat = e.args[i]!, bodyE = e.args[i + 1]!;
        const body = bodyE.kind === "lambda" && Array.isArray(bodyE.body)
          ? bodyE.body : tailStmts(bodyE, p, isReturn);
        if (pat.kind === "name" && pat.name === "_") out = body;
        else if (pat.kind === "bool" && exhaustiveBool && out === undefined) out = body;
        else if (pat.kind === "name")
          out = [{ kind: "let", name: pat.name, mutable: false, init: subject }, ...body];
        else out = [{ kind: "if",
          cond: pat.kind === "bool"
            ? (pat.value ? subject : { kind: "unary", op: "!", expr: subject } as Expr)
            : binE("==", subject, pat), then: body, else: out }];
      }
      return out ?? [];
    }
    if (n === "__let" || n === "__do" || n === "__block") {
      const lam = e.args[0] as Extract<Expr, { kind: "lambda" }>;
      return Array.isArray(lam.body) ? lam.body : tailStmts(lam.body, p, isReturn);
    }
    if (n === "__forEach") {
      const [lambda, iter] = e.args as [Expr, Expr];
      if (lambda.kind === "lambda") {
        const body = Array.isArray(lambda.body) ? lambda.body
          : [{ kind: "expr", expr: lambda.body } as Stmt];
        return [{ kind: "forEach", name: lambda.params[0]?.name ?? "_", iter, body }];
      }
    }
    if (n === "__assignIndex") {
      const [obj, key, value] = e.args as [Expr, Expr, Expr];
      return [{ kind: "assign", target: { kind: "index", object: obj, index: key },
        op: "=", value }];
    }
  }
  return isReturn ? [{ kind: "return", value: e }] : [{ kind: "expr", expr: e }];
}

function checkNested<T>(node: T, losses: Losses, lang: string): T {
  if (Array.isArray(node)) { node.forEach((n) => checkNested(n, losses, lang)); return node; }
  if (node && typeof node === "object") {
    const o = node as Record<string, unknown>;
    if (o.kind === "call" && (o.callee as Expr)?.kind === "name") {
      const n = (o.callee as Extract<Expr, { kind: "name" }>).name;
      if (n === "__if") losses.t2(`${lang}/if-expr`, "nested if-expression is native-only (tail if converts)");
      if (n === "__case") losses.t2(`${lang}/case-expr`, "nested case/match expression is native-only (tail case converts)");
      if (n === "__let" || n === "__do" || n === "__block")
        losses.t2(`${lang}/block-expr`, "nested let/do/block expression is native-only");
      if (n === "__forEach") losses.t2(`${lang}/foreach-expr`, "for-each in value position is native-only");
    }
    for (const k of Object.keys(o)) checkNested(o[k], losses, lang);
  }
  return node;
}

/** Convert collected body statements: last expr/if/case becomes tail. */
function finishBody(stmts: Stmt[], p: P): Stmt[] {
  const last = stmts[stmts.length - 1];
  if (!last) return [{ kind: "return" }];
  if (last.kind === "expr") {
    const tail = tailStmts(last.expr, p);
    stmts.splice(stmts.length - 1, 1, ...tail);
  }
  // middle expr statements that are __if/__case/__block become if-stmts
  return stmts.flatMap((s) =>
    s.kind === "expr" ? tailStmts(s.expr, p, false) : [s]);
}

// ---- body parsers ----
/** F# indented body: let/for/while/if/do/expr lines until dedent. */
function parseBodyML(p: P, scope: Set<string>): Stmt[] {
  const bodyCol = p.peek().col;
  const stmts: Stmt[] = [];
  p.layout.push(bodyCol);
  let first = true;
  while (!p.eof()) {
    p.match(";");
    if (p.eof()) break;
    if (!first && p.peek().col < bodyCol) break;
    if (["else", "then", "with", "end"].includes(p.peek().value)) break;
    first = false;
    const before = p.pos;
    if (p.is("let")) {
      const s = parseMlBinding(p, scope);
      if (s) stmts.push(s);
    } else if (p.is("for")) {
      p.next();
      const varName = p.ident();
      p.expect("in");
      const iter = parseExpr(p);
      p.expect("do");
      const body = parseBodyML(p, new Set([...scope, varName]));
      stmts.push(iter.kind === "call" && iter.callee.kind === "name" &&
          iter.callee.name === "range" && iter.args.length === 2
        ? { kind: "forRange", name: varName, from: iter.args[0]!,
            to: binE("-", iter.args[1]!, intE(1)), inclusive: true, body }
        : { kind: "forEach", name: varName, iter, body });
    } else if (p.is("while")) {
      p.next();
      const cond = parseExpr(p);
      p.expect("do");
      stmts.push({ kind: "while", cond, body: parseBodyML(p, new Set(scope)) });
    } else if (p.is("if") && p.cfg.id === "fsharp") {
      p.next();
      const cond = parseExpr(p);
      p.expect("then");
      const then = parseBodyML(p, new Set(scope));
      let els: Stmt[] | undefined;
      if (p.peek().col >= bodyCol && p.match("else")) els = parseBodyML(p, new Set(scope));
      stmts.push({ kind: "if", cond, then, else: els });
    } else if (p.is("do")) {
      p.next();
      stmts.push({ kind: "expr", expr: parseExpr(p) });
    } else if (p.is("return")) {
      p.next();
      stmts.push({ kind: "return", value: parseExpr(p) });
    } else {
      const e = parseExpr(p);
      if (p.match("<-") || p.match(":=")) {
        stmts.push({ kind: "assign", target: e, op: "=", value: parseExpr(p) });
      } else stmts.push({ kind: "expr", expr: e });
    }
    if (p.pos === before)
      throw new Error(`${p.cfg.id}: unexpected "${p.peek().value}" line ${p.peek().line}`);
  }
  p.layout.pop();
  return finishBody(stmts, p);
}

/** Gleam/Reason/ReScript brace block; '{' already consumed, '}' not. */
function parseBlock(p: P, scope: Set<string>, stopPipe = false, armCol?: number): Stmt[] {
  const cfg = p.cfg;
  const stmts: Stmt[] = [];
  while (!p.eof() && !p.is("}")) {
    p.match(";");
    if (p.is("}") || p.eof()) break;
    if (stopPipe && p.is("|")) break;
    if (armCol !== undefined && p.peek().col === armCol &&
        (p.peek(1).value === "->" || p.peek(1).value === "=>")) break;
    const before = p.pos;
    if (p.is("let")) {
      p.next();
      if (p.match("assert")) {
        p.losses.t2("gleam/let-assert", "let assert pattern is native-only");
        skipTo(p, ["="]);
        p.expect("=");
        stmts.push({ kind: "expr", expr: parseExpr(p) });
      } else if (p.is("(") || p.is("[") || p.is("{")) {
        p.losses.t2(`${cfg.id}/pattern-let`, "destructuring let is native-only");
        skipBalanced(p);
        p.expect("=");
        stmts.push({ kind: "expr", expr: parseExpr(p) });
      } else {
        const bindName = p.ident();
        const type = p.match(":") ? parseTypeFor(p) : undefined;
        p.expect("=");
        const value = parseExpr(p);
        const isRef = value.kind === "call" && value.callee.kind === "name" &&
          value.callee.name === "ref" && value.args.length === 1;
        if (isRef) p.refs.add(bindName);
        if (scope.has(bindName) && !isRef) {
          stmts.push({ kind: "assign", target: name(bindName), op: "=", value });
        } else {
          scope.add(bindName);
          stmts.push({ kind: "let", name: bindName, mutable: isRef,
            init: isRef ? (value as Extract<Expr, { kind: "call" }>).args[0] : value, type });
        }
      }
    } else if (p.is("use")) {
      p.losses.t2("gleam/use", "use (callback sugar / effect) is native-only");
      p.next();
      skipTo(p, ["<-"]);
      p.expect("<-");
      parseExpr(p);
      // remaining block is the callback body; keep parsing it as statements
    } else if (p.is("for")) {
      p.next();
      const varName = cfg.id === "reason" && p.is("(")
        ? (p.next(), p.ident()) : p.ident();
      p.expect("in");
      const from = parseExpr(p);
      let to: Expr | undefined;
      let downto = false;
      if (p.match("to")) to = parseExpr(p);
      else if (p.match("downto")) { downto = true; to = parseExpr(p); }
      if (cfg.id === "reason") p.expect(")");
      p.expect("{");
      const body = parseBlock(p, new Set([...scope, varName]));
      p.expect("}");
      if (to) {
        if (downto) p.losses.t2(`${cfg.id}/downto`, "for downto has no IR equivalent");
        stmts.push({ kind: "forRange", name: varName, from, to, inclusive: true, body });
      } else stmts.push({ kind: "forEach", name: varName, iter: from, body });
    } else if (p.is("while")) {
      p.next();
      const cond = cfg.id === "reason" && p.is("(")
        ? (p.next(), (() => { const c = parseExpr(p); p.expect(")"); return c; })())
        : parseExpr(p);
      p.expect("{");
      const body = parseBlock(p, new Set(scope));
      p.expect("}");
      stmts.push({ kind: "while", cond, body });
    } else {
      const e = parseExpr(p);
      if (p.match(":=")) {
        stmts.push({ kind: "assign", target: e, op: "=", value: parseExpr(p) });
        if (e.kind === "name") p.refs.add(e.name);
      } else if (p.is("=") && e.kind === "member" && e.name === "contents") {
        p.next();
        stmts.push({ kind: "assign", target: e.object, op: "=", value: parseExpr(p) });
      } else stmts.push({ kind: "expr", expr: e });
    }
    if (p.pos === before)
      throw new Error(`${cfg.id}: unexpected "${p.peek().value}" line ${p.peek().line}`);
  }
  return finishBody(stmts, p);
}

/** Erlang comma sequence until . ; end ) ] } (terminator not consumed). */
function parseErlangSeq(p: P, scope: Set<string>): Stmt[] {
  const stmts: Stmt[] = [];
  const stops = [".", ";", "end", ")", "]", "}"];
  while (!p.eof() && !stops.includes(p.peek().value)) {
    const before = p.pos;
    if (p.peek().kind === "ident" && /^[A-Z_]/.test(p.peek().value) &&
        p.peek(1).value === "=") {
      const varName = p.varName(p.next().value);
      p.next();
      const value = parseExpr(p);
      if (varName === "_") stmts.push({ kind: "expr", expr: value });
      else if (scope.has(varName))
        stmts.push({ kind: "assign", target: name(varName), op: "=", value });
      else {
        scope.add(varName);
        stmts.push({ kind: "let", name: varName, mutable: false, init: value });
      }
    } else {
      stmts.push({ kind: "expr", expr: parseExpr(p) });
    }
    if (!p.match(",")) break;
    if (p.pos === before) break;
  }
  return finishBody(stmts, p);
}

/** PureScript do-block: indented bind/let/expr lines. */
function parseDoBlock(p: P): Stmt[] {
  const bodyCol = p.peek().col;
  const stmts: Stmt[] = [];
  const scope = new Set<string>();
  p.layout.push(bodyCol);
  let first = true;
  while (!p.eof()) {
    if (!first && p.peek().col < bodyCol) break;
    first = false;
    const before = p.pos;
    if (p.is("let")) {
      const s = parseMlBinding(p, scope);
      if (s) stmts.push(s);
    } else if (p.peek().kind === "ident" && p.peek(1).value === "<-") {
      const varName = p.next().value;
      p.next();
      const action = parseExpr(p);
      p.losses.t1("purescript/do-bind", "monadic bind x <- action lowered to let");
      scope.add(varName);
      stmts.push({ kind: "let", name: varName, mutable: false, init: action });
    } else {
      stmts.push({ kind: "expr", expr: parseExpr(p) });
    }
    if (p.pos === before)
      throw new Error(`purescript: unexpected "${p.peek().value}" line ${p.peek().line}`);
  }
  p.layout.pop();
  return finishBody(stmts, p);
}

// ---- types ----
function parseTypeFor(p: P): Type {
  switch (p.cfg.id) {
    case "gleam": return parseGleamType(p);
    case "erlang": return parseErlangType(p);
    case "reason": case "rescript": return parseReasonType(p);
    default: return parseMlType(p);
  }
}
function typeByName(base: string, arg: () => Type, p: P): Type {
  switch (base) {
    case "int": case "Int": case "integer": case "int32": case "int64": case "long":
      return T.int;
    case "float": case "Float": case "double": case "Double": case "number": return T.float;
    case "bool": case "Bool": case "boolean": return T.bool;
    case "string": case "String": case "char": case "Char": case "binary": return T.string;
    case "unit": case "Unit": case "void": case "Void": case "nil": return T.void;
    case "list": case "List": case "array": case "Array": case "seq": case "Seq":
      return T.array(arg());
    case "option": case "Option": case "Maybe": case "maybe": return T.option(arg());
    case "Result": { const ok = arg(); arg(); return T.option(ok); }
    case "Map": case "Dict": case "map": {
      const k = arg(); const v = arg(); return T.map(k, v);
    }
    case "Effect": case "Aff": case "IO": case "Cmd": case "Sub": case "Task": {
      if (p.cfg.id === "elm" && (base === "Cmd" || base === "Sub"))
        p.losses.t2("elm/effect", `${base} effect type is native-only`);
      if (p.cfg.id === "purescript" && base === "Aff")
        p.losses.t2("purescript/effect", "Aff effect type is native-only");
      return arg();
    }
    default:
      if (/^[a-z]$/.test(base) || base.startsWith("'")) {
        p.losses.t1(`${p.cfg.id}/type-var`, `type variable ${base} lowered to any`);
        return T.any;
      }
      return T.named(pascal(base));
  }
}
/** ML types: Int, List Int, Array Int, Maybe Int, Int -> Int, (Int, Int), { x : Int } */
function parseMlType(p: P): Type {
  const first = parseMlTypeAtom(p);
  if (p.is("->")) {
    p.next();
    const ret = parseMlType(p);
    return { kind: "fn", params: [first], ret };
  }
  return first;
}
function parseMlTypeAtom(p: P): Type {
  const t = p.next();
  if (t.value === "[") { const of = parseMlType(p); p.expect("]"); return T.array(of); }
  if (t.value === "(") {
    if (p.match(")")) return T.void;
    const first = parseMlType(p);
    if (p.match(",")) {
      while (p.match(",")) parseMlType(p);
      p.expect(")");
      p.losses.t1(`${p.cfg.id}/tuple-type`, "tuple type lowered to array of first component");
      return T.array(first);
    }
    p.expect(")");
    return first;
  }
  if (t.value === "{") { // record type in signature position
    skipTo(p, ["}"]);
    p.expect("}");
    return T.any;
  }
  let base = t.value;
  while (p.is(".") && p.peek(1).kind === "ident") { p.next(); base = p.next().value; }
  if (p.is("<")) { // F# list<int>, Map<string, int>, option<int>
    p.next();
    const args = [parseMlType(p)];
    while (p.match(",")) args.push(parseMlType(p));
    p.expect(">");
    let ai = 0;
    return typeByName(base, () => args[ai++] ?? T.any, p);
  }
  // postfix F# int list / int array / int option
  if (["list", "array", "option", "seq"].includes(p.peek().value) &&
      p.peek().kind === "ident") {
    const ctor = p.next().value;
    return typeByName(ctor, () => typeByName(base, () => T.any, p), p);
  }
  // application Elm/PS: List Int, Maybe Int, Dict String Int, Effect Unit
  const arg = () => parseMlTypeAtom(p);
  const needsArg = ["List", "Array", "Maybe", "Option", "Effect", "Aff", "IO",
    "Cmd", "Sub", "Task", "list", "array", "option"].includes(base);
  const needsTwo = ["Dict", "Map", "Result"].includes(base);
  if (needsArg || needsTwo) return typeByName(base, arg, p);
  return typeByName(base, () => T.any, p);
}
/** Gleam types: Int, List(Int), Dict(String, Int), Result(Int, String), fn(Int) -> Int */
function parseGleamType(p: P): Type {
  if (p.is("fn")) {
    p.next();
    p.expect("(");
    const params: Type[] = [];
    if (!p.is(")")) do { params.push(parseGleamType(p)); } while (p.match(","));
    p.expect(")");
    p.expect("->");
    return { kind: "fn", params, ret: parseGleamType(p) };
  }
  if (p.is("#(")) {
    p.next();
    const first = parseGleamType(p);
    while (p.match(",")) parseGleamType(p);
    p.expect(")");
    p.losses.t1("gleam/tuple-type", "tuple type lowered to array of first component");
    return T.array(first);
  }
  let base = p.ident();
  while (p.is(".") && p.peek(1).kind === "ident") { p.next(); base = p.next().value; }
  if (p.match("(")) {
    const args = [parseGleamType(p)];
    while (p.match(",")) args.push(parseGleamType(p));
    p.expect(")");
    let ai = 0;
    return typeByName(base, () => args[ai++] ?? T.any, p);
  }
  return typeByName(base, () => T.any, p);
}
/** Erlang types: integer(), string(), [integer()], #{...}, atom(), any() */
function parseErlangType(p: P): Type {
  if (p.is("[")) {
    p.next();
    const of = parseErlangType(p);
    p.expect("]");
    return T.array(of);
  }
  if (p.is("#{")) { skipBalanced(p); return T.map(T.string, T.any); }
  if (p.is("{")) {
    p.next();
    const first = parseErlangType(p);
    while (p.match(",")) parseErlangType(p);
    p.expect("}");
    p.losses.t1("erlang/tuple-type", "tuple type lowered to array of first component");
    return T.array(first);
  }
  let base = p.ident();
  while (p.is(":") && p.peek(1).kind === "ident") { p.next(); base = p.next().value; }
  if (p.match("(")) {
    const args: Type[] = [];
    if (!p.is(")")) do { args.push(parseErlangType(p)); } while (p.match(","));
    p.expect(")");
    if (base === "map") return T.map(T.string, T.any);
    if (base === "list" || base === "nonempty_list")
      return T.array(args[0] ?? T.any);
    let ai = 0;
    return typeByName(base === "atom" ? "string" : base, () => args[ai++] ?? T.any, p);
  }
  return typeByName(base, () => T.any, p);
}
/** Reason/ReScript types: int, array(int), option(int), (int, int) => int */
function parseReasonType(p: P): Type {
  if (p.is("(")) {
    p.next();
    if (p.match(")")) {
      if (p.match("=>")) return { kind: "fn", params: [], ret: parseReasonType(p) };
      return T.void;
    }
    const first = parseReasonType(p);
    const rest: Type[] = [];
    while (p.match(",")) rest.push(parseReasonType(p));
    p.expect(")");
    if (p.match("=>"))
      return { kind: "fn", params: [first, ...rest], ret: parseReasonType(p) };
    if (rest.length) {
      p.losses.t1(`${p.cfg.id}/tuple-type`, "tuple type lowered to array of first component");
      return T.array(first);
    }
    return first;
  }
  let base = p.ident();
  while (p.is(".") && p.peek(1).kind === "ident") { p.next(); base = p.next().value; }
  if (p.match("(")) {
    const args = [parseReasonType(p)];
    while (p.match(",")) args.push(parseReasonType(p));
    p.expect(")");
    let ai = 0;
    return typeByName(base, () => args[ai++] ?? T.any, p);
  }
  if (p.match("<")) { // Js.Dict.t<int> style
    const args = [parseReasonType(p)];
    while (p.match(",")) args.push(parseReasonType(p));
    p.expect(">");
    let ai = 0;
    return typeByName(base, () => args[ai++] ?? T.any, p);
  }
  return typeByName(base, () => T.any, p);
}

// ---- stdlib call transforms into neutral IR calls ----
function flatten(e: Expr): string | null {
  if (e.kind === "name") return e.name;
  if (e.kind === "member") { const p = flatten(e.object); return p ? `${p}.${e.name}` : null; }
  return null;
}
function formatInterp(fmt: string, args: Expr[], style: "fsharp" | "erlang",
  losses: Losses, lang: string): Expr {
  const re = style === "fsharp" ? /%[-+0-9.]*[diouxXeEfFgGcsAbO%]|%%/g : /~[0-9.]*[pswnfie]|~~/g;
  const parts: (string | Expr)[] = [];
  let last = 0, ai = 0;
  for (const m of fmt.matchAll(re)) {
    const lit = fmt.slice(last, m.index);
    if (m[0] === "%%" || m[0] === "~~") { parts.push(lit + m[0][0]); }
    else if (m[0] === "~n") { parts.push(lit + "\n"); }
    else {
      parts.push(lit);
      parts.push(args[ai++] ?? strE(""));
    }
    last = m.index + m[0].length;
  }
  parts.push(fmt.slice(last));
  if (ai < args.length) {
    losses.t1(`${lang}/format`, "format arguments without placeholders appended");
    for (; ai < args.length; ai++) parts.push(" ", args[ai]!);
  }
  const cleaned = parts.filter((x) => x !== "");
  const lastPart = cleaned[cleaned.length - 1];
  if (typeof lastPart === "string" && lastPart.endsWith("\n"))
    cleaned[cleaned.length - 1] = lastPart.slice(0, -1);
  if (!cleaned.length) return strE("");
  if (cleaned.length === 1 && typeof cleaned[0] === "string") return strE(cleaned[0]);
  return { kind: "interp", parts: cleaned };
}

const LEN_CALLS = new Set(["List.length", "Array.length", "String.length", "Seq.length",
  "length", "list.length", "string.length", "dict.size", "maps.size", "Belt.Array.length",
  "Belt.List.length", "Js.String.length", "Set.size", "Map.size"]);
const STR_CALLS = new Set(["String.fromInt", "String.fromFloat", "show", "int.to_string",
  "float.to_string", "string.inspect", "integer_to_list", "float_to_list", "atom_to_list",
  "string_of_int", "string_of_float", "string_of_bool", "Int.toString", "Float.toString",
  "Js.String.make", "Bool.toString"]);
const INT_CALLS = new Set(["int_of_string", "int_of_float", "Int.fromString", "float.to_int"]);
const FLOAT_CALLS = new Set(["float_of_int", "float_of_string", "int.to_float", "Float.fromInt"]);
const PRINT_CALLS = new Set(["Debug.log", "log", "logShow", "Js.log", "Console.log",
  "print_endline", "io.println", "io.debug", "echo", "Console.WriteLine", "printfn"]);
const ACTOR_CALLS = new Set(["spawn", "spawn_link", "spawn_monitor", "gen_server.call",
  "gen_server.cast", "gen_statem.call", "actor.start", "actor.send", "actor.call",
  "MailboxProcessor.Start", "supervisor.start_child"]);
const EFFECT_CALLS = new Set(["Js.Promise.then", "Promise.then", "Js.Promise.catch",
  "Obj.magic", "eval", "unsafeCoerce", "Obj.repr"]);

function transformCalls<T>(node: T, cfg: DCfg, losses: Losses): T {
  if (Array.isArray(node)) return node.map((n) => transformCalls(n, cfg, losses)) as T;
  if (!node || typeof node !== "object") return node;
  const o = { ...(node as Record<string, unknown>) };
  for (const k of Object.keys(o)) o[k] = transformCalls(o[k], cfg, losses);
  if (o.kind === "member" && cfg.contentsDeref && o.name === "contents")
    return o.object as T;
  if (o.kind !== "call") return o as T;
  const callee = o.callee as Expr;
  const args = o.args as Expr[];
  const flat = flatten(callee);
  if (!flat) return o as T;
  const lang = cfg.id;
  const done = (e: Expr) => e as T;

  if (ACTOR_CALLS.has(flat)) {
    losses.t2(`${lang}/actor`, `${flat} (actor/process) is native-only`);
    return done(callN("__actor", args));
  }
  if (EFFECT_CALLS.has(flat)) {
    losses.t2(`${lang}/effect`, `${flat} (effect/unsafe) is native-only`);
    return done(callN("__effect", args));
  }
  if (flat === "printfn" || flat === "printf") {
    const fmt = args[0]?.kind === "string" ? args[0].value : null;
    if (fmt !== null)
      return done(callN("print", [formatInterp(fmt, args.slice(1), "fsharp", losses, lang)]));
    return done(callN("print", args));
  }
  if (flat === "io.format") {
    const fmt = args[0]?.kind === "string" ? args[0].value : null;
    const fmtArgs = args[1]?.kind === "array" ? args[1].items : args.slice(1);
    if (fmt !== null)
      return done(callN("print", [formatInterp(fmt, fmtArgs, "erlang", losses, lang)]));
    return done(callN("print", args));
  }
  if (flat === "Debug.log") {
    losses.t1("elm/print", "Debug.log label dropped; Elm has no print");
    return done(callN("print", args.slice(1).length ? args.slice(1) : args));
  }
  if (flat === "print_string") {
    losses.t1(`${lang}/print-newline`, "print_string adds no newline; neutral print does");
    return done(callN("print", args));
  }
  if (PRINT_CALLS.has(flat)) return done(callN("print", args));
  if (LEN_CALLS.has(flat)) return done(callN("len", args));
  if (STR_CALLS.has(flat)) return done(callN("str", args));
  if (flat === "string" && lang === "fsharp") return done(callN("str", args));
  if (INT_CALLS.has(flat)) return done(callN("int", args));
  if (flat === "int" && lang === "fsharp") return done(callN("int", args));
  if (FLOAT_CALLS.has(flat)) return done(callN("float", args));
  if (flat === "float" && lang === "fsharp") return done(callN("float", args));
  if (flat === "bool_of_string") return done(callN("bool", args));
  if (flat === "Console.ReadLine" || flat === "io.get_line" || flat === "read_line")
    return done(callN("input", []));
  if (flat === "failwith" || flat === "Debug.todo" || flat === "Js.Exn.raiseError" ||
      (lang === "erlang" && (flat === "error" || flat === "throw")))
    return done(callN("throw", args));
  if (["Some", "Just", "Ok"].includes(flat) && args.length === 1) {
    losses.t1(`${lang}/option`, `${flat} x lowered to x; wrapper dropped`);
    return done(args[0]!);
  }
  if (flat === "Error" && args.length === 1) {
    losses.t1(`${lang}/result`, "Error x lowered to null; error payload dropped");
    return done({ kind: "null" });
  }
  if ((flat === "ignore" || flat === "id" || flat === "ref") && args.length === 1)
    return done(args[0]!);
  if (["List.head", "list.first", "hd", "head"].includes(flat) && args.length === 1) {
    losses.t1(`${lang}/head`, "head lowered to index 0 (option wrapper dropped)");
    return done({ kind: "index", object: args[0]!, index: intE(0) });
  }
  if ((flat === "fst" || flat === "snd" || flat === "tuple.first" || flat === "tuple.second") &&
      args.length === 1)
    return done({ kind: "index", object: args[0]!,
      index: intE(flat === "fst" || flat === "tuple.first" ? 0 : 1) });
  if (["List.tail", "list.rest", "tl", "tail"].includes(flat)) {
    losses.t2(`${lang}/tail`, "list tail is native-only in this subset");
    return done(callN("__tail", args));
  }
  // map / filter / forEach, argument order by dialect
  const xsFirst = lang === "gleam" || lang === "rescript";
  const mapNames = ["List.map", "Array.map", "list.map", "lists.map", "map",
    "Belt.Array.map", "Seq.map"];
  const filterNames = ["List.filter", "Array.filter", "list.filter", "lists.filter",
    "filter", "Belt.Array.keep", "Array.keep"];
  const eachNames = ["List.iter", "Array.iter", "list.each", "lists.foreach",
    "Array.forEach", "Belt.Array.forEach", "for_", "Seq.iter", "List.forEach"];
  const reorder = (a: Expr[]) => xsFirst && a.length === 2 ? [a[1]!, a[0]!] : a;
  if (mapNames.includes(flat) && args.length === 2)
    return done(callN("map", reorder(args)));
  if (filterNames.includes(flat) && args.length === 2)
    return done(callN("filter", reorder(args)));
  if (eachNames.includes(flat) && args.length === 2) {
    const [lambda, iter] = reorder(args) as [Expr, Expr];
    return done(callN("__forEach", [lambda, iter]));
  }
  if (["List.range", "lists.seq", "Belt.Array.range", "list.range"].includes(flat) &&
      args.length === 2)
    return done(callN("range", [args[0]!, binE("+", args[1]!, intE(1))]));
  if (flat === "range" && lang === "purescript" && args.length === 2)
    return done(callN("range", [args[0]!, binE("+", args[1]!, intE(1))]));
  if (flat === "lists.nth" && args.length === 2) {
    losses.t1("erlang/nth", "lists:nth is 1-based; lowered to 0-based index");
    return done({ kind: "index", object: args[1]!, index: binE("-", args[0]!, intE(1)) });
  }
  if (["maps.get", "Dict.get", "Js.Dict.get", "dict.get"].includes(flat) && args.length >= 2) {
    losses.t1(`${lang}/map-get`, `${flat} lowered to index (option/default dropped)`);
    return done({ kind: "index", object: args[1]!, index: args[0]! });
  }
  if ((flat === "Array.get" || flat === "Belt.Array.get") && args.length === 2) {
    losses.t1(`${lang}/array-get`, `${flat} lowered to index (option wrapper dropped)`);
    return done(lang === "elm"
      ? { kind: "index", object: args[1]!, index: args[0]! }
      : { kind: "index", object: args[0]!, index: args[1]! });
  }
  if (["Js.Dict.set", "dict.insert", "maps.put"].includes(flat) && args.length === 3) {
    losses.t1(`${lang}/map-set`, `${flat} lowered to index assignment`);
    return done(callN("__assignIndex", [args[0]!, args[1]!, args[2]!]));
  }
  if (flat === "String.toInt" || flat === "String.toFloat" || flat === "int.parse") {
    losses.t1(`${lang}/parse-num`, `${flat} lowered to conversion (failure case dropped)`);
    return done(callN(flat.includes("Float") ? "float" : "int", args));
  }
  return o as T;
}

function finishLift(module: Module, cfg: DCfg, losses: Losses) {
  const transformed = transformCalls<Module>(module, cfg, losses);
  checkNested(transformed, losses, cfg.id);
  return { module: transformed, losses };
}
function pushMain(decls: Decl[], stmts: Stmt[]) {
  const prev = decls[decls.length - 1];
  if (prev?.kind === "fn" && prev.name === "_main") prev.body.push(...stmts);
  else decls.push({ kind: "fn", name: "_main", params: [], body: [...stmts] });
}
function skipDecl(p: P) {
  const line = p.peek().line;
  while (!p.eof() && (p.peek().line === line || p.peek().col > 0)) p.next();
}
function dottedName(p: P): string {
  let s = p.ident();
  while (p.is(".") && p.peek(1).kind === "ident") { p.next(); s += "." + p.next().value; }
  return s;
}

// ---- declaration parsers: ML / C-call dialects ----
function liftFsharp(source: string, cfg: DCfg) {
  const losses = new Losses();
  const p = new P(lexFn(source, cfg.lex, losses, cfg.id), cfg, losses);
  const decls: Decl[] = [];
  let moduleName: string | undefined;
  while (!p.eof()) {
    p.match(";");
    if (p.eof()) break;
    let entry = false;
    if (p.is("[") && p.peek(1).value === "<") { // [<EntryPoint>] etc.
      p.next(); p.next();
      const attr = p.ident();
      if (attr === "EntryPoint") entry = true;
      else losses.t1("fsharp/attribute", `attribute [<${attr}>] dropped`);
      skipTo(p, [">"]);
      p.expect(">"); p.expect("]");
    }
    const t = p.peek();
    if (t.value === "module" || t.value === "namespace") {
      p.next();
      moduleName = dottedName(p);
      if (t.value === "namespace")
        losses.t1("fsharp/namespace", "namespace lowered to module name");
      p.match("=");
      continue;
    }
    if (t.value === "open") {
      p.next();
      decls.push({ kind: "import", source: dottedName(p) });
      continue;
    }
    if (t.value === "type") {
      p.next();
      p.match("rec");
      const typeName = p.ident();
      if (p.is("<")) skipBalancedAngle(p);
      if (!p.match("=")) { skipDecl(p); continue; }
      if (p.is("{")) {
        p.next();
        const fields: { name: string; type?: Type }[] = [];
        while (!p.is("}") && !p.eof()) {
          p.match("mutable");
          const fname = p.ident();
          p.expect(":");
          fields.push({ name: fname, type: parseMlType(p) });
          if (!p.match(";")) { if (p.is("}")) break; }
        }
        p.expect("}");
        decls.push({ kind: "struct", name: typeName, fields, exported: true });
      } else if (p.is("|") || (p.peek().kind === "ident" && /^[A-Z]/.test(p.peek().value) &&
          (p.peek(1).value === "|" || p.peek(1).value === "of" ||
           p.peek().col === 0 || p.peek(1).col === 0))) {
        const variants: string[] = [];
        for (;;) {
          p.match("|");
          variants.push(p.ident());
          if (p.match("of")) {
            losses.t2("fsharp/adt", "discriminated union case with payload is native-only");
            parseMlType(p);
            while (p.match("*")) parseMlType(p);
          }
          if (!p.is("|")) break;
        }
        decls.push({ kind: "enum", name: typeName, variants, exported: true });
      } else {
        decls.push({ kind: "alias", name: typeName, type: parseMlType(p) });
      }
      continue;
    }
    if (["member", "abstract", "interface", "class", "inherit", "val", "new"].includes(t.value)) {
      losses.t2(`fsharp/${t.value}`, `${t.value} declarations (OOP) are native-only`);
      skipDecl(p);
      continue;
    }
    if (t.value === "let") {
      p.next();
      p.match("rec");
      const mutable = p.match("mutable");
      if (p.is("(")) {
        p.next();
        if (p.match(")")) {
          p.expect("=");
          pushMain(decls, finishBody([{ kind: "expr", expr: parseExpr(p) }], p)
            .map((s) => s.kind === "return" ? { kind: "expr", expr: s.value! } as Stmt : s));
          continue;
        }
        losses.t2("fsharp/pattern-let", "tuple destructuring let is native-only");
        skipDecl(p);
        continue;
      }
      const fnName = p.ident();
      const params: Param[] = [];
      while (!p.is("=") && !p.is(":") && !p.eof()) {
        if (p.is("(")) {
          p.next();
          if (p.match(")")) continue;
          const pname = p.ident();
          const type = p.match(":") ? parseMlType(p) : undefined;
          p.expect(")");
          params.push({ name: pname, type });
        } else if (p.peek().kind === "ident" && !cfg.keywords.has(p.peek().value)) {
          params.push({ name: p.next().value });
        } else break;
      }
      const ret = p.match(":") ? parseMlType(p) : undefined;
      p.expect("=");
      let body = parseBodyML(p, new Set(params.map((x) => x.name)));
      if (entry || fnName === "main") {
        const last = body[body.length - 1];
        if (last?.kind === "return" && last.value?.kind === "int") body = body.slice(0, -1);
        pushMain(decls, body.map((s) =>
          s.kind === "return" && s.value ? { kind: "expr", expr: s.value } as Stmt : s));
      } else if (params.length) {
        decls.push({ kind: "fn", name: fnName, params, ret, body, exported: true });
      } else if (body.length === 1 && body[0]!.kind === "return" && body[0]!.value) {
        decls.push({ kind: "const", name: fnName, type: ret,
          value: body[0]!.value, exported: true });
        void mutable;
      } else {
        const last = body[body.length - 1];
        const init = last?.kind === "return" ? last.value : undefined;
        pushMain(decls, [...body.slice(0, -1),
          { kind: "let", name: fnName, mutable, init, type: ret }]);
      }
      continue;
    }
    // top-level expression statement
    const e = parseExpr(p);
    pushMain(decls, tailStmts(e, p, false));
  }
  return finishLift({ name: moduleName, decls }, cfg, losses);
}
function skipBalancedAngle(p: P) {
  let depth = 0;
  while (!p.eof()) {
    const v = p.next().value;
    if (v === "<") depth++;
    if (v === ">") { depth--; if (depth === 0) return; }
  }
}

/** Elm / PureScript shared decl grammar. */
function liftMlModule(source: string, cfg: DCfg) {
  const losses = new Losses();
  const p = new P(lexFn(source, cfg.lex, losses, cfg.id), cfg, losses);
  const decls: Decl[] = [];
  const signatures = new Map<string, Type>();
  let moduleName: string | undefined;
  const isPs = cfg.id === "purescript";
  while (!p.eof()) {
    const t = p.peek();
    if (t.col > 0) { p.next(); continue; }
    if (t.value === "port") {
      losses.t2("elm/port", "ports (JS interop effect) are native-only");
      skipDecl(p);
      continue;
    }
    if (t.value === "module") {
      p.next();
      moduleName = dottedName(p);
      if (p.is("(")) skipBalanced(p); // exposing / export list
      if (p.is("exposing")) { p.next(); if (p.is("(")) skipBalanced(p); }
      p.match("where");
      continue;
    }
    if (t.value === "import") {
      p.next();
      const srcName = dottedName(p);
      let alias: string | undefined;
      const names: string[] = [];
      if (p.match("as")) alias = p.ident();
      if (p.is("exposing")) p.next();
      if (p.is("(")) {
        p.next();
        while (!p.is(")") && !p.eof()) {
          if (p.peek().kind === "ident") names.push(p.next().value);
          else p.next();
        }
        p.expect(")");
      }
      decls.push({ kind: "import", source: srcName,
        names: names.length ? names : undefined, alias });
      continue;
    }
    if (t.value === "foreign") {
      losses.t2("purescript/foreign", "foreign import (FFI effect) is native-only");
      skipDecl(p);
      continue;
    }
    if (t.value === "class" || t.value === "instance" || t.value === "derive") {
      losses.t2(`${cfg.id}/${t.value}`, `${t.value} declarations (typeclasses) are native-only`);
      skipDecl(p);
      continue;
    }
    if (t.value === "data" || t.value === "newtype" || t.value === "type") {
      const kwd = p.next().value;
      const isAlias = kwd === "type" && p.match("alias");
      const typeName = p.ident();
      while (p.peek().kind === "ident" && /^[a-z]/.test(p.peek().value) &&
             p.peek().line === t.line && !p.is("=")) p.next(); // type vars
      p.expect("=");
      if (p.is("{")) {
        p.next();
        const fields: { name: string; type?: Type }[] = [];
        while (!p.is("}") && !p.eof()) {
          const fname = p.ident();
          if (!p.match(":") && !p.match("::")) p.expect(":");
          fields.push({ name: fname, type: parseMlType(p) });
          if (!p.match(",")) break;
        }
        p.expect("}");
        decls.push({ kind: "struct", name: typeName, fields, exported: true });
      } else if (p.peek().kind === "ident" && /^[A-Z]/.test(p.peek().value) &&
          (kwd === "data" || (!isAlias && p.peek(1).value === "|"))) {
        const variants: string[] = [];
        for (;;) {
          variants.push(p.ident());
          // payload type atoms until | or dedent
          while (!p.eof() && !p.is("|") && !(p.peek().col === 0 && p.peek().line > t.line)) {
            losses.t2(`${cfg.id}/adt`, "ADT constructor with payload is native-only");
            parseMlTypeAtom(p);
          }
          if (!p.match("|")) break;
        }
        if (kwd === "newtype") {
          losses.t1("purescript/newtype", "newtype lowered to type alias");
          decls.push({ kind: "alias", name: typeName, type: T.named(variants[0] ?? typeName) });
        } else decls.push({ kind: "enum", name: typeName, variants, exported: true });
      } else {
        decls.push({ kind: "alias", name: typeName, type: parseMlType(p) });
      }
      continue;
    }
    if (t.kind === "ident") {
      // signature name : Type / name :: Type
      if (p.peek(1).value === ":" || p.peek(1).value === "::") {
        const sigName = p.next().value;
        p.next();
        // scan for Effect/Aff/Cmd/Sub on this signature
        let scan = 0;
        while (p.peek(scan).kind !== "eof" && p.peek(scan).col > 0 ||
               (scan === 0 && p.peek(scan).kind !== "eof")) {
          const v = p.peek(scan).value;
          if ((v === "Effect" || v === "Aff") && sigName !== "main")
            losses.t2("purescript/effect", `${v} effect type is native-only outside main`);
          scan++;
          if (scan > 40 || p.peek(scan).col === 0) break;
        }
        p.layout.push(0);
        signatures.set(sigName, parseMlType(p));
        p.layout.pop();
        continue;
      }
      const fnName = p.next().value;
      const params: Param[] = [];
      while (!p.is("=") && !p.is("|") && !p.eof() &&
             !(p.peek().col === 0 && p.peek().line > t.line)) {
        if (p.is("(")) {
          p.next();
          if (p.match(")")) continue;
          if (p.peek().kind === "ident" && p.peek(1).value === ")") {
            params.push({ name: p.next().value });
            p.expect(")");
          } else {
            losses.t2(`${cfg.id}/pattern-param`, "pattern parameter is native-only");
            skipTo(p, [")"]);
            p.expect(")");
            params.push({ name: `arg${params.length}` });
          }
        } else if (p.peek().kind === "ident" && !cfg.keywords.has(p.peek().value)) {
          const pname = p.next().value;
          if (/^[A-Z]/.test(pname)) {
            losses.t2(`${cfg.id}/pattern-param`, "constructor pattern parameter is native-only");
            params.push({ name: `arg${params.length}` });
          } else params.push({ name: pname });
        } else {
          losses.t2(`${cfg.id}/pattern-param`, "literal pattern parameter is native-only");
          p.next();
          params.push({ name: `arg${params.length}` });
        }
      }
      if (p.is("|")) {
        losses.t2(`${cfg.id}/guard`, "guarded equation is native-only");
        skipTo(p, ["="]);
      }
      p.expect("=");
      p.layout.push(0);
      const bodyExpr = parseExpr(p);
      p.layout.pop();
      let body = tailStmts(bodyExpr, p);
      const sig = signatures.get(fnName);
      const sigParams: Type[] = [];
      let sigRet: Type | undefined;
      if (sig) {
        let cur: Type = sig;
        while (cur.kind === "fn") { sigParams.push(cur.params[0]!); cur = cur.ret; }
        sigRet = cur;
      }
      params.forEach((prm, i) => { prm.type = sigParams[i]; });
      if (fnName === "main") {
        body = body.map((s) =>
          s.kind === "return" && s.value ? { kind: "expr", expr: s.value } as Stmt : s);
        pushMain(decls, body);
      } else if (params.length) {
        decls.push({ kind: "fn", name: fnName, params, ret: sigRet, body, exported: true });
      } else if (body.length === 1 && body[0]!.kind === "return" && body[0]!.value) {
        decls.push({ kind: "const", name: fnName, type: sigRet,
          value: body[0]!.value, exported: true });
      } else {
        decls.push({ kind: "fn", name: fnName, params, ret: sigRet, body, exported: true });
      }
      void isPs;
      continue;
    }
    p.next();
  }
  return finishLift({ name: moduleName, decls }, cfg, losses);
}

function liftGleam(source: string, cfg: DCfg) {
  const losses = new Losses();
  const p = new P(lexFn(source, cfg.lex, losses, cfg.id), cfg, losses);
  const decls: Decl[] = [];
  while (!p.eof()) {
    p.match(";");
    if (p.eof()) break;
    if (p.is("@")) {
      losses.t2("gleam/attribute", "attributes are native-only");
      p.next(); p.ident();
      if (p.is("(")) skipBalanced(p);
      continue;
    }
    if (p.is("import")) {
      p.next();
      let srcName = p.ident();
      while ((p.is("/") || p.is(".")) && p.peek(1).kind === "ident") {
        p.next();
        srcName += "/" + p.next().value;
      }
      const names: string[] = [];
      let alias: string | undefined;
      if (p.is(".") && p.peek(1).value === "{") {
        p.next(); p.next();
        while (!p.is("}") && !p.eof()) {
          if (p.peek().kind === "ident") names.push(p.next().value);
          else p.next();
        }
        p.expect("}");
      }
      if (p.match("as")) alias = p.ident();
      if (srcName.includes("otp") || srcName.includes("actor"))
        losses.t2("gleam/actor", "OTP actor import is native-only");
      decls.push({ kind: "import", source: srcName,
        names: names.length ? names : undefined, alias });
      continue;
    }
    p.match("pub");
    if (p.is("external")) {
      losses.t2("gleam/external", "external function (FFI effect) is native-only");
      skipDecl(p);
      continue;
    }
    if (p.is("fn")) {
      p.next();
      const fnName = p.ident();
      p.expect("(");
      const params: Param[] = [];
      if (!p.is(")")) {
        for (;;) {
          // optional external label: label name: Type
          if (p.peek().kind === "ident" && p.peek(1).kind === "ident") {
            losses.t1("gleam/label", "external argument label dropped");
            p.next();
          }
          const pname = p.ident();
          const type = p.match(":") ? parseGleamType(p) : undefined;
          params.push({ name: pname, type });
          if (!p.match(",")) break;
        }
      }
      p.expect(")");
      const ret = p.match("->") ? parseGleamType(p) : undefined;
      p.expect("{");
      const body = parseBlock(p, new Set(params.map((x) => x.name)));
      p.expect("}");
      if (fnName === "main") {
        pushMain(decls, body.map((s) =>
          s.kind === "return" && s.value ? { kind: "expr", expr: s.value } as Stmt : s));
      } else decls.push({ kind: "fn", name: fnName, params, ret, body, exported: true });
      continue;
    }
    if (p.is("type") || p.is("opaque")) {
      if (p.match("opaque")) losses.t1("gleam/opaque", "opaque type lowered to plain type");
      p.expect("type");
      const typeName = p.ident();
      if (p.is("(")) skipBalanced(p); // type params
      if (p.match("=")) {
        decls.push({ kind: "alias", name: typeName, type: parseGleamType(p) });
        continue;
      }
      p.expect("{");
      const variants: { name: string; fields: { name: string; type?: Type }[] }[] = [];
      while (!p.is("}") && !p.eof()) {
        const vname = p.ident();
        const fields: { name: string; type?: Type }[] = [];
        if (p.match("(")) {
          if (!p.is(")")) {
            for (;;) {
              let fname: string | undefined;
              if (p.peek().kind === "ident" && p.peek(1).value === ":") {
                fname = p.next().value;
                p.next();
              }
              const ftype = parseGleamType(p);
              fields.push({ name: fname ?? `field${fields.length}`, type: ftype });
              if (!p.match(",")) break;
            }
          }
          p.expect(")");
        }
        variants.push({ name: vname, fields });
      }
      p.expect("}");
      if (variants.length === 1 && variants[0]!.fields.length) {
        decls.push({ kind: "struct", name: typeName,
          fields: variants[0]!.fields, exported: true });
      } else {
        if (variants.some((v) => v.fields.length))
          losses.t2("gleam/adt", "custom type variant with payload is native-only");
        decls.push({ kind: "enum", name: typeName,
          variants: variants.map((v) => v.name), exported: true });
      }
      continue;
    }
    if (p.is("const")) {
      p.next();
      const cname = p.ident();
      const type = p.match(":") ? parseGleamType(p) : undefined;
      p.expect("=");
      decls.push({ kind: "const", name: cname, type, value: parseExpr(p), exported: true });
      continue;
    }
    throw new Error(`gleam: unexpected "${p.peek().value}" line ${p.peek().line}`);
  }
  return finishLift({ decls }, cfg, losses);
}

function liftErlang(source: string, cfg: DCfg) {
  const losses = new Losses();
  const p = new P(lexFn(source, cfg.lex, losses, cfg.id), cfg, losses);
  const decls: Decl[] = [];
  const specs = new Map<string, { params: Type[]; ret: Type }>();
  let moduleName: string | undefined;
  const skipToDot = () => { skipTo(p, ["."]); p.match("."); };

  while (!p.eof()) {
    if (p.is("-")) {
      p.next();
      const attr = p.ident();
      if (attr === "module") {
        p.expect("(");
        moduleName = pascal(p.ident());
        p.expect(")"); p.expect(".");
      } else if (attr === "export" || attr === "export_type") {
        skipToDot();
      } else if (attr === "import") {
        p.expect("(");
        const srcName = p.ident();
        const names: string[] = [];
        if (p.match(",")) {
          p.expect("[");
          while (!p.is("]") && !p.eof()) {
            if (p.peek().kind === "ident") names.push(p.next().value);
            else p.next();
          }
          p.expect("]");
        }
        p.expect(")"); p.expect(".");
        decls.push({ kind: "import", source: srcName,
          names: names.length ? names : undefined });
      } else if (attr === "record") {
        p.expect("(");
        const recName = pascal(p.ident());
        p.expect(",");
        p.expect("{");
        const fields: { name: string; type?: Type }[] = [];
        while (!p.is("}") && !p.eof()) {
          const fname = p.ident();
          let ftype: Type | undefined;
          if (p.match("=")) {
            losses.t1("erlang/record-default", "record field default dropped");
            parseExpr(p);
          }
          if (p.match("::")) ftype = parseErlangType(p);
          fields.push({ name: fname, type: ftype });
          if (!p.match(",")) break;
        }
        p.expect("}"); p.expect(")"); p.expect(".");
        decls.push({ kind: "struct", name: recName, fields, exported: true });
      } else if (attr === "spec") {
        const fnName = p.ident();
        p.expect("(");
        const params: Type[] = [];
        if (!p.is(")")) do { params.push(parseErlangType(p)); } while (p.match(","));
        p.expect(")");
        p.expect("->");
        const ret = parseErlangType(p);
        p.expect(".");
        specs.set(fnName, { params, ret });
      } else if (attr === "type" || attr === "opaque") {
        const typeName = pascal(p.ident());
        if (p.is("(")) skipBalanced(p);
        p.expect("::");
        // atom union -> enum; otherwise alias
        if (p.peek().kind === "ident" && /^[a-z]/.test(p.peek().value) &&
            p.peek(1).value === "|") {
          const variants: string[] = [];
          for (;;) {
            variants.push(pascal(p.next().value));
            if (!p.match("|")) break;
          }
          p.expect(".");
          decls.push({ kind: "enum", name: typeName, variants, exported: true });
        } else {
          const type = parseErlangType(p);
          if (p.is("|")) {
            losses.t1("erlang/union-type", "union type lowered to first alternative");
            while (p.match("|")) parseErlangType(p);
          }
          p.expect(".");
          decls.push({ kind: "alias", name: typeName, type });
        }
      } else if (["define", "ifdef", "ifndef", "else", "endif", "undef"].includes(attr)) {
        losses.t2("erlang/macro", `-${attr} macro is native-only`);
        skipToDot();
      } else if (attr === "behaviour" || attr === "behavior" || attr === "callback") {
        losses.t2("erlang/actor", `-${attr} (OTP behaviour/actor) is native-only`);
        skipToDot();
      } else {
        losses.t1(`erlang/attribute`, `attribute -${attr} dropped`);
        skipToDot();
      }
      continue;
    }
    if (p.peek().kind === "ident") {
      // function clauses: name(params) [when guard] -> seq (; clause)* .
      const fnName = p.next().value;
      type Clause = { params: (Expr | null)[]; body: Stmt[] };
      const clauses: Clause[] = [];
      for (;;) {
        p.expect("(");
        const params: (Expr | null)[] = [];
        if (!p.is(")")) {
          for (;;) {
            params.push(parsePattern(p, [",", ")", "when"]));
            if (!p.match(",")) break;
          }
        }
        p.expect(")");
        if (p.match("when")) {
          losses.t2("erlang/guard", "function guard is native-only");
          skipTo(p, ["->"]);
        }
        p.expect("->");
        const scope = new Set(params.filter((x) => x?.kind === "name")
          .map((x) => (x as Extract<Expr, { kind: "name" }>).name));
        const body = parseErlangSeq(p, scope);
        clauses.push({ params, body });
        if (p.match(";")) {
          // next clause of same function (name repeated) or error
          if (p.peek().value === fnName) { p.next(); continue; }
          losses.t2("erlang/multi-clause", "clause for different function after ;");
          break;
        }
        break;
      }
      p.expect(".");
      const spec = specs.get(fnName);
      const arity = clauses[0]!.params.length;
      if (fnName === "main" && arity === 0) {
        pushMain(decls, clauses[0]!.body.map((s) =>
          s.kind === "return" && s.value ? { kind: "expr", expr: s.value } as Stmt : s));
        continue;
      }
      const plain = clauses.length === 1 &&
        clauses[0]!.params.every((x) => x?.kind === "name");
      if (plain) {
        decls.push({ kind: "fn", name: fnName,
          params: clauses[0]!.params.map((x, i) => ({
            name: (x as Extract<Expr, { kind: "name" }>).name, type: spec?.params[i] })),
          ret: spec?.ret, body: clauses[0]!.body, exported: true });
      } else {
        const params = Array.from({ length: arity }, (_, i) => ({
          name: `arg${i}`, type: spec?.params[i] }));
        let chain: Stmt[] | undefined;
        for (let i = clauses.length - 1; i >= 0; i--) {
          const clause = clauses[i]!;
          const binds: Stmt[] = [];
          const conds: Expr[] = [];
          clause.params.forEach((pat, idx) => {
            if (pat === null) return;
            if (pat.kind === "name" && pat.name !== "__pattern")
              binds.push({ kind: "let", name: pat.name, mutable: false, init: name(`arg${idx}`) });
            else if (pat.kind !== "name")
              conds.push(binE("==", name(`arg${idx}`), pat));
          });
          chain = conds.length
            ? [...binds, { kind: "if",
                cond: conds.reduce((a, b) => binE("&&", a, b)),
                then: clause.body, else: chain }]
            : [...binds, ...clause.body];
        }
        decls.push({ kind: "fn", name: fnName, params, ret: spec?.ret,
          body: chain ?? [], exported: true });
      }
      continue;
    }
    throw new Error(`erlang: unexpected "${p.peek().value}" line ${p.peek().line}`);
  }
  return finishLift({ name: moduleName, decls }, cfg, losses);
}

function liftReasonLike(source: string, cfg: DCfg) {
  const losses = new Losses();
  const p = new P(lexFn(source, cfg.lex, losses, cfg.id), cfg, losses);
  const decls: Decl[] = [];
  parseReasonDecls(p, decls, false);
  return finishLift({ decls }, cfg, losses);
}
function parseReasonDecls(p: P, decls: Decl[], nested: boolean) {
  const cfg = p.cfg;
  while (!p.eof() && !(nested && p.is("}"))) {
    p.match(";");
    if (p.eof() || (nested && p.is("}"))) break;
    if (p.is("@")) {
      losses2(p, `${cfg.id}/decorator`, "decorators are native-only");
      p.next(); dottedName(p);
      if (p.is("(")) skipBalanced(p);
      continue;
    }
    if (p.is("open")) {
      p.next();
      decls.push({ kind: "import", source: dottedName(p) });
      p.match(";");
      continue;
    }
    if (p.is("module")) {
      p.next();
      const modName = p.ident();
      p.expect("=");
      p.expect("{");
      p.losses.t1(`${cfg.id}/module`, `module ${modName} flattened into top level`);
      parseReasonDecls(p, decls, true);
      p.expect("}");
      p.match(";");
      continue;
    }
    if (p.is("external")) {
      p.losses.t2(`${cfg.id}/external`, "external binding (FFI effect) is native-only");
      skipDecl(p);
      continue;
    }
    if (p.is("include")) {
      p.losses.t2(`${cfg.id}/include`, "include is native-only in this subset");
      skipDecl(p);
      continue;
    }
    if (p.is("type")) {
      p.next();
      p.match("rec");
      const typeName = pascal(p.ident());
      if (p.is("<")) skipBalancedAngle(p);
      p.expect("=");
      if (p.is("{")) {
        p.next();
        const fields: { name: string; type?: Type }[] = [];
        while (!p.is("}") && !p.eof()) {
          p.match("mutable");
          const fname = p.ident();
          p.expect(":");
          fields.push({ name: fname, type: parseReasonType(p) });
          if (!p.match(",")) break;
        }
        p.expect("}");
        decls.push({ kind: "struct", name: typeName, fields, exported: true });
      } else if (p.is("|") || (p.peek().kind === "ident" &&
          /^[A-Z]/.test(p.peek().value) &&
          (p.peek(1).value === "|" || p.peek(1).value === ";" ||
           p.peek(1).value === "(" || p.peek(1).col === 0))) {
        const variants: string[] = [];
        for (;;) {
          p.match("|");
          variants.push(p.ident());
          if (p.is("(")) {
            p.losses.t2(`${cfg.id}/adt`, "variant constructor with payload is native-only");
            skipBalanced(p);
          }
          if (!p.is("|")) break;
        }
        decls.push({ kind: "enum", name: typeName, variants, exported: true });
      } else {
        decls.push({ kind: "alias", name: typeName, type: parseReasonType(p) });
      }
      p.match(";");
      continue;
    }
    if (p.is("let")) {
      p.next();
      p.match("rec");
      if (p.is("(")) {
        p.next();
        if (p.match(")")) {
          p.expect("=");
          const e = parseExpr(p);
          pushMain(decls, tailStmts(e, p, false));
          p.match(";");
          continue;
        }
        p.losses.t2(`${cfg.id}/pattern-let`, "destructuring let is native-only");
        skipDecl(p);
        continue;
      }
      const bindName = p.ident();
      const type = p.match(":") ? parseReasonType(p) : undefined;
      p.expect("=");
      const value = parseExpr(p);
      p.match(";");
      if (value.kind === "lambda") {
        const body = Array.isArray(value.body) ? value.body
          : tailStmts(value.body, p);
        decls.push({ kind: "fn", name: bindName, params: value.params,
          ret: value.ret ?? type, body, exported: true });
      } else if (value.kind === "call" && value.callee.kind === "name" &&
          value.callee.name === "__block") {
        const lam = value.args[0] as Extract<Expr, { kind: "lambda" }>;
        const body = Array.isArray(lam.body) ? lam.body : [];
        const last = body[body.length - 1];
        if (last?.kind === "return" && last.value && body.length === 1) {
          decls.push({ kind: "const", name: bindName, type,
            value: last.value, exported: true });
        } else {
          pushMain(decls, [...body.slice(0, -1),
            { kind: "let", name: bindName, mutable: false,
              init: last?.kind === "return" ? last.value : undefined, type }]);
        }
      } else {
        decls.push({ kind: "const", name: bindName, type, value, exported: true });
      }
      continue;
    }
    // top-level expression statement
    const e = parseExpr(p);
    pushMain(decls, tailStmts(e, p, false));
    p.match(";");
  }
}
function losses2(p: P, construct: string, message: string) {
  p.losses.t2(construct, message);
}

// =====================================================================
// Lisp family: s-expression reader + form conversion
// =====================================================================
type S = {
  k: "sym" | "kw" | "num" | "str" | "bool" | "null" | "list" | "vec" | "map" |
     "set" | "quote" | "fnlit";
  v?: string;
  items?: S[];
};
type LCfg = { id: string };
const sym = (v: string): S => ({ k: "sym", v });
const isSym = (s: S | undefined, v?: string) =>
  s?.k === "sym" && (v === undefined || s.v === v);
const headSym = (s: S): string | null =>
  s.k === "list" && s.items?.[0]?.k === "sym" ? s.items[0].v! : null;

function readLisp(src: string, cfg: LCfg, losses: Losses): S[] {
  let i = 0;
  const forms: S[] = [];
  const clojure = cfg.id === "clojure";
  function skipWs() {
    for (;;) {
      while (i < src.length && /[\s,]/.test(src[i]!) && !(clojure && src[i] === "," && false)) {
        if (src[i] === "," && !clojure) break;
        i++;
      }
      if (src[i] === ";") { while (i < src.length && src[i] !== "\n") i++; continue; }
      if (src.startsWith("#|", i)) {
        let depth = 1; i += 2;
        while (i < src.length && depth > 0) {
          if (src.startsWith("#|", i)) { depth++; i += 2; }
          else if (src.startsWith("|#", i)) { depth--; i += 2; }
          else i++;
        }
        continue;
      }
      if (src.startsWith("#;", i)) { i += 2; skipWs(); readForm(); continue; }
      if (src.startsWith("#lang", i) || src.startsWith("#!")) {
        while (i < src.length && src[i] !== "\n") i++;
        continue;
      }
      break;
    }
  }
  function readForm(): S | null {
    skipWs();
    if (i >= src.length) return null;
    const c = src[i]!;
    if (c === "(" || (c === "[" && !clojure) || (c === "{" && !clojure)) {
      const close = c === "(" ? ")" : c === "[" ? "]" : "}";
      i++;
      const items: S[] = [];
      for (;;) {
        skipWs();
        if (i >= src.length) break;
        if (src[i] === close) { i++; break; }
        if (src[i] === "." && src[i + 1] === " " && cfg.id !== "clojure") {
          // dotted pair (a . b) -> represent as list with "." marker
          items.push(sym("."));
          i++;
          continue;
        }
        const f = readForm();
        if (f) items.push(f);
      }
      return { k: "list", items };
    }
    if (c === "[" && clojure) {
      i++;
      const items: S[] = [];
      for (;;) {
        skipWs();
        if (i >= src.length || src[i] === "]") { i++; break; }
        const f = readForm();
        if (f) items.push(f);
      }
      return { k: "vec", items };
    }
    if (c === "{" && clojure) {
      i++;
      const items: S[] = [];
      for (;;) {
        skipWs();
        if (i >= src.length || src[i] === "}") { i++; break; }
        const f = readForm();
        if (f) items.push(f);
      }
      return { k: "map", items };
    }
    if (c === '"' ) {
      i++;
      let val = "";
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\") {
          const n = src[i + 1] ?? "";
          val += n === "n" ? "\n" : n === "t" ? "\t" : n === '"' ? '"' : n === "\\" ? "\\" : n;
          i += 2;
        } else { val += src[i]; i++; }
      }
      i++;
      return { k: "str", v: val };
    }
    if (c === "'" && src[i + 1] !== undefined && !/[\s()]/.test(src[i + 1]!)) {
      // quote, but CL 'symbol vs char? char is #\a
      i++;
      const inner = readForm();
      return { k: "quote", items: inner ? [inner] : [] };
    }
    if (c === "`") {
      i++;
      const inner = readForm();
      losses.t2(`${cfg.id}/quasiquote`, "quasiquote is native-only (macro territory)");
      return inner ?? { k: "null" };
    }
    if (c === "," && !clojure) {
      i++;
      if (src[i] === "@") i++;
      return readForm() ?? { k: "null" };
    }
    if (c === "~" && clojure) {
      i++;
      if (src[i] === "@") i++;
      return readForm() ?? { k: "null" };
    }
    if (c === "@" && clojure) {
      losses.t2("clojure/deref", "@ deref of atom/ref (effect) is native-only");
      i++;
      return readForm() ?? { k: "null" };
    }
    if (c === "^" && clojure) { // metadata ^:private / ^long
      i++;
      readForm();
      return readForm() ?? { k: "null" };
    }
    if (c === "#") {
      const n = src[i + 1] ?? "";
      if (n === "(") {
        i++; // leave '(' for list read, mark vector/fnlit
        const inner = readForm();
        return clojure
          ? { k: "fnlit", items: inner?.items ?? [] }
          : { k: "vec", items: inner?.items ?? [] };
      }
      if (n === "{" && clojure) {
        i++;
        const inner = readForm();
        return { k: "set", items: inner?.items ?? [] };
      }
      if (n === "'") {
        i += 2;
        const inner = readForm();
        return inner?.k === "sym" ? inner
          : { k: "list", items: [sym("function"), inner ?? sym("nil")] };
      }
      if (n === "\\") { // char literal #\a / #\space
        i += 2;
        let val = src[i] ?? "";
        i++;
        while (i < src.length && /[A-Za-z]/.test(src[i]!)) { val += src[i]; i++; }
        const ch = val === "space" ? " " : val === "newline" ? "\n" : val[0] ?? "";
        return { k: "str", v: ch };
      }
      if (n === "t" || n === "f") {
        const word = src.slice(i, i + 6).match(/^#(true|false|t|f)\b/)?.[1];
        if (word) { i += 1 + word.length; return { k: "bool", v: word.startsWith("t") ? "true" : "false" }; }
      }
      if (n === '"' ) {
        losses.t2(`${cfg.id}/regex`, "regex literal is native-only");
        i++;
        readForm();
        return { k: "str", v: "" };
      }
      if (n === ":" ) { i += 2; const inner = readForm(); return inner ?? { k: "null" }; }
      if ("xXoObB".includes(n)) {
        const base = n.toLowerCase() === "x" ? 16 : n.toLowerCase() === "o" ? 8 : 2;
        i += 2;
        let digits = "";
        while (i < src.length && /[0-9a-fA-F]/.test(src[i]!)) digits += src[i++];
        return { k: "num", v: String(parseInt(digits || "0", base)) };
      }
      if (n === "+" || n === "-") { // CL feature conditional
        losses.t1("common-lisp/feature", "reader feature conditional dropped");
        i += 2;
        readForm();
        return readForm() ?? { k: "null" };
      }
      if (n === "e" || n === "i") { i += 2; return readForm() ?? { k: "null" }; }
      i++;
      return readForm() ?? { k: "null" };
    }
    // atom
    let atom = "";
    while (i < src.length && !/[\s()\[\]{}";]/.test(src[i]!) &&
           !(src[i] === "," && clojure)) {
      atom += src[i++];
    }
    if (!atom) { i++; return readForm(); }
    return classifyAtom(atom, cfg);
  }
  for (;;) {
    skipWs();
    if (i >= src.length) break;
    const f = readForm();
    if (f) forms.push(f);
  }
  return forms;
}
function classifyAtom(atom: string, cfg: LCfg): S {
  if (atom === "nil" || atom === "NIL") return { k: "null" };
  if (atom === "true" || atom === "TRUE") return { k: "bool", v: "true" };
  if (atom === "false" || atom === "FALSE") return { k: "bool", v: "false" };
  if ((atom === "t" || atom === "T") && cfg.id === "common-lisp")
    return { k: "bool", v: "true" };
  if (atom.startsWith(":") && atom.length > 1 && !/^:[0-9]/.test(atom))
    return { k: "kw", v: atom.slice(1) };
  if (/^[+-]?(\d+\/\d+|\d+\.?\d*([eEdDfFlLsS][+-]?\d+)?|\.\d+)$/.test(atom) &&
      /\d/.test(atom))
    return { k: "num", v: atom };
  return sym(atom);
}

/** Lisp symbol -> IR name: kebab-case -> camelCase, earmuffs/plus stripped. */
function lispName(raw: string, losses: Losses, lang: string): string {
  let s = raw;
  if (s.includes("/")) s = s.split("/").pop()!;
  if (s.includes(":") && !s.startsWith(":")) s = s.split(":").pop()!;
  s = s.replace(/^\*+|\*+$/g, "").replace(/^\+|\+$/g, "");
  if (s.endsWith("?")) {
    losses.t1(`${lang}/predicate-name`, `predicate ${raw} lowered to is- name`);
    s = "is-" + s.slice(0, -1);
  }
  if (s.endsWith("!")) s = s.slice(0, -1);
  if (s.startsWith("->")) return s; // record constructor marker
  return camel(s) || s;
}

type LCtx = {
  cfg: LCfg; losses: Losses;
  structs: Map<string, string[]>; // IR struct name -> IR field names
};
const lname = (ctx: LCtx, raw: string) => lispName(raw, ctx.losses, ctx.cfg.id);

function quotedExpr(s: S, ctx: LCtx): Expr {
  switch (s.k) {
    case "sym": return strE(lname(ctx, s.v!));
    case "kw": return strE(camel(s.v!));
    case "num": case "str": case "bool": case "null": return exprOf(s, ctx);
    case "list": case "vec": {
      const items = s.items ?? [];
      // alist (("a" . 1) ("b" . 2)) -> map
      const isAlist = items.length > 0 && items.every((it) =>
        it.k === "list" && it.items?.length === 3 && isSym(it.items[1], "."));
      if (isAlist) {
        ctx.losses.t1(`${ctx.cfg.id}/alist`, "association list lowered to map");
        return { kind: "map", entries: items.map((it) => ({
          key: quotedExpr(it.items![0]!, ctx), value: quotedExpr(it.items![2]!, ctx) })) };
      }
      return { kind: "array", items: items
        .filter((it) => !isSym(it, ".")).map((it) => quotedExpr(it, ctx)) };
    }
    default: return exprOf(s, ctx);
  }
}

function lambdaOf(paramsForm: S, bodyForms: S[], ctx: LCtx): Expr {
  const params: Param[] = [];
  const rawParams = paramsForm.k === "vec" || paramsForm.k === "list"
    ? paramsForm.items ?? [] : [paramsForm];
  for (const prm of rawParams) {
    if (prm.k === "sym" && ["&optional", "&key", "&rest", "&aux", "&body",
        "&allow-other-keys", "."].includes(prm.v!)) {
      ctx.losses.t2(`${ctx.cfg.id}/lambda-params`,
        `${prm.v} parameters are native-only in this subset`);
      break;
    }
    if (prm.k === "sym") params.push({ name: lname(ctx, prm.v!) });
    else if (prm.k === "list" && prm.items?.[0]?.k === "sym") {
      ctx.losses.t2(`${ctx.cfg.id}/lambda-params`,
        "optional parameter with default is native-only in this subset");
      params.push({ name: lname(ctx, prm.items[0].v!) });
    } else {
      ctx.losses.t2(`${ctx.cfg.id}/pattern-param`, "destructuring parameter is native-only");
      params.push({ name: `arg${params.length}` });
    }
  }
  const body = bodyOf(bodyForms, ctx, new Set(params.map((x) => x.name)));
  return { kind: "lambda", params,
    body: body.length === 1 && body[0]!.kind === "return" && body[0]!.value
      ? body[0]!.value : body };
}

function letBindings(form: S, ctx: LCtx): { name: string; init: Expr }[] {
  const out: { name: string; init: Expr }[] = [];
  if (ctx.cfg.id === "clojure") {
    const items = form.items ?? [];
    for (let i = 0; i + 1 < items.length; i += 2) {
      const target = items[i]!;
      if (target.k !== "sym") {
        ctx.losses.t2("clojure/destructure", "destructuring let is native-only");
        continue;
      }
      out.push({ name: lname(ctx, target.v!), init: exprOf(items[i + 1]!, ctx) });
    }
    return out;
  }
  for (const binding of form.items ?? []) {
    if (binding.k === "sym") {
      out.push({ name: lname(ctx, binding.v!), init: { kind: "null" } });
    } else if (binding.k === "list" && binding.items?.[0]?.k === "sym") {
      out.push({ name: lname(ctx, binding.items[0].v!),
        init: binding.items[1] ? exprOf(binding.items[1], ctx) : { kind: "null" } });
    } else {
      ctx.losses.t2(`${ctx.cfg.id}/destructure`, "destructuring let is native-only");
    }
  }
  return out;
}

/** Sequence of forms -> statements; last form is tail (return). */
function bodyOf(forms: S[], ctx: LCtx, scope: Set<string>): Stmt[] {
  const lang = ctx.cfg.id;
  const stmts: Stmt[] = [];
  for (let idx = 0; idx < forms.length; idx++) {
    const form = forms[idx]!;
    const last = idx === forms.length - 1;
    const head = headSym(form);
    const args = form.k === "list" ? (form.items ?? []).slice(1) : [];

    if (head === "declare" || head === "declaim") {
      ctx.losses.t1(`${lang}/declare`, "declaration dropped");
      continue;
    }
    if (head === "progn" || head === "begin" || (head === "do" && lang === "clojure")) {
      const inner = bodyOf(args, ctx, new Set(scope));
      if (last) stmts.push(...inner);
      else stmts.push(...inner.map((s) =>
        s.kind === "return" && s.value ? { kind: "expr", expr: s.value } as Stmt : s));
      continue;
    }
    if (head === "let" || head === "let*" || head === "letrec" || head === "letrec*") {
      // named let (let loop ((i 0)) ...)
      if (args[0]?.k === "sym" && args[1]?.k === "list") {
        ctx.losses.t2(`${lang}/named-let`, "named let (loop recursion) is native-only");
        stmts.push(...bodyOf(args.slice(2), ctx, new Set(scope)));
        continue;
      }
      const bindings = letBindings(args[0] ?? { k: "list", items: [] }, ctx);
      const innerScope = new Set(scope);
      for (const b of bindings) {
        if (innerScope.has(b.name))
          stmts.push({ kind: "assign", target: name(b.name), op: "=", value: b.init });
        else {
          innerScope.add(b.name);
          stmts.push({ kind: "let", name: b.name, mutable: false, init: b.init });
        }
      }
      stmts.push(...bodyOf(args.slice(1), ctx, innerScope));
      return stmts; // let body is the rest of this sequence
    }
    if (head === "letfn" || head === "flet" || head === "labels") {
      ctx.losses.t1(`${lang}/local-fn`, "local function binding lowered to let lambda");
      const innerScope = new Set(scope);
      for (const spec of args[0]?.items ?? []) {
        if (spec.k === "list" && spec.items?.[0]?.k === "sym") {
          const fname = lname(ctx, spec.items[0].v!);
          innerScope.add(fname);
          stmts.push({ kind: "let", name: fname, mutable: false,
            init: lambdaOf(spec.items[1] ?? { k: "list", items: [] },
              spec.items.slice(2), ctx) });
        }
      }
      stmts.push(...bodyOf(args.slice(1), ctx, innerScope));
      return stmts;
    }
    if (head === "setq" || head === "setf" || head === "set!") {
      for (let i = 0; i + 1 < args.length; i += 2) {
        stmts.push(assignOf(args[i]!, args[i + 1]!, ctx));
      }
      if (last && stmts.length && args.length >= 2) {
        // setq returns the value; as tail it is also the return
      }
      continue;
    }
    if (head === "incf" || head === "decf") {
      const target = placeOf(args[0]!, ctx);
      stmts.push({ kind: "assign", target, op: head === "incf" ? "+=" : "-=",
        value: args[1] ? exprOf(args[1], ctx) : intE(1) });
      continue;
    }
    if (head === "dolist" || head === "doseq" || head === "for-each" ||
        head === "dotimes" || head === "for" || head === "while" ||
        (head === "loop" && lang === "common-lisp")) {
      stmts.push(loopOf(form, ctx, scope));
      if (last) stmts.push({ kind: "return" });
      continue;
    }
    if (head === "newline") {
      // merge into previous print (display + newline)
      const prev = stmts[stmts.length - 1];
      if (!(prev?.kind === "expr" && prev.expr.kind === "call" &&
            prev.expr.callee.kind === "name" && prev.expr.callee.name === "print"))
        stmts.push({ kind: "expr", expr: callN("print", [strE("")]) });
      if (last) stmts.push({ kind: "return" });
      continue;
    }
    if (head === "return" || head === "return-from") {
      const value = head === "return" ? args[0] : args[1];
      stmts.push({ kind: "return", value: value ? exprOf(value, ctx) : undefined });
      continue;
    }
    const e = exprOf(form, ctx);
    if (last) stmts.push(...tailStmtsLisp(e, ctx));
    else stmts.push(...tailStmtsLisp(e, ctx, false));
  }
  if (!stmts.length) stmts.push({ kind: "return" });
  return stmts;
}
function tailStmtsLisp(e: Expr, ctx: LCtx, isReturn = true): Stmt[] {
  // reuse ML tail conversion via a minimal P-shaped shim
  const shim = { cfg: { id: ctx.cfg.id }, losses: ctx.losses } as unknown as P;
  return tailStmts(e, shim, isReturn);
}
function placeOf(form: S, ctx: LCtx): Expr {
  if (form.k === "sym") return name(lname(ctx, form.v!));
  const head = headSym(form);
  const args = form.k === "list" ? (form.items ?? []).slice(1) : [];
  if (head === "gethash" && args.length >= 2)
    return { kind: "index", object: exprOf(args[1]!, ctx), index: exprOf(args[0]!, ctx) };
  if (head === "slot-value" && args.length >= 2)
    return { kind: "member", object: exprOf(args[0]!, ctx),
      name: args[1]!.k === "quote" ? lname(ctx, args[1]!.items![0]!.v ?? "") : "field" };
  return exprOf(form, ctx);
}
function assignOf(place: S, value: S, ctx: LCtx): Stmt {
  return { kind: "assign", target: placeOf(place, ctx), op: "=", value: exprOf(value, ctx) };
}

function loopOf(form: S, ctx: LCtx, scope: Set<string>): Stmt {
  const lang = ctx.cfg.id;
  const head = headSym(form)!;
  const args = (form.items ?? []).slice(1);
  if (head === "dolist") {
    const spec = args[0]!.items ?? [];
    const varName = lname(ctx, spec[0]!.v ?? "_");
    return { kind: "forEach", name: varName, iter: exprOf(spec[1]!, ctx),
      body: bodyOf(args.slice(1), ctx, new Set([...scope, varName]))
        .filter((s) => s.kind !== "return") };
  }
  if (head === "dotimes") {
    const spec = args[0]!.items ?? [];
    const varName = lname(ctx, spec[0]!.v ?? "_");
    return { kind: "forRange", name: varName, from: intE(0),
      to: exprOf(spec[1]!, ctx), body: bodyOf(args.slice(1), ctx,
        new Set([...scope, varName])).filter((s) => s.kind !== "return") };
  }
  if (head === "doseq") {
    const binding = args[0]!.items ?? [];
    const varName = lname(ctx, binding[0]!.v ?? "_");
    const iter = exprOf(binding[1]!, ctx);
    const body = bodyOf(args.slice(1), ctx, new Set([...scope, varName]))
      .filter((s) => s.kind !== "return");
    if (iter.kind === "call" && iter.callee.kind === "name" &&
        iter.callee.name === "range" && iter.args.length === 2)
      return { kind: "forRange", name: varName, from: iter.args[0]!,
        to: iter.args[1]!, body };
    return { kind: "forEach", name: varName, iter, body };
  }
  if (head === "for-each") {
    const lambda = exprOf(args[0]!, ctx);
    if (lambda.kind === "lambda") {
      const varName = lambda.params[0]?.name ?? "_";
      const body = Array.isArray(lambda.body) ? lambda.body
        : [{ kind: "expr", expr: lambda.body } as Stmt];
      return { kind: "forEach", name: varName, iter: exprOf(args[1]!, ctx),
        body: body.filter((s) => s.kind !== "return") };
    }
    ctx.losses.t2(`${lang}/for-each`, "for-each with named function is native-only in this subset");
    return { kind: "comment", text: `slop T2 ${lang}/for-each` };
  }
  if (head === "for") { // Racket (for ([x xs]) body) / (for ([i (in-range a b)]) ...)
    const clause = (args[0]!.items ?? [])[0];
    const spec = clause?.items ?? [];
    const varName = lname(ctx, spec[0]?.v ?? "_");
    const iterForm = spec[1];
    const body = bodyOf(args.slice(1), ctx, new Set([...scope, varName]))
      .filter((s) => s.kind !== "return");
    if (iterForm && headSym(iterForm) === "in-range") {
      const rargs = (iterForm.items ?? []).slice(1);
      return { kind: "forRange", name: varName,
        from: rargs.length > 1 ? exprOf(rargs[0]!, ctx) : intE(0),
        to: exprOf(rargs[rargs.length - 1]!, ctx), body };
    }
    return { kind: "forEach", name: varName,
      iter: iterForm ? exprOf(iterForm, ctx) : { kind: "array", items: [] }, body };
  }
  if (head === "while") {
    return { kind: "while", cond: exprOf(args[0]!, ctx),
      body: bodyOf(args.slice(1), ctx, new Set(scope))
        .filter((s) => s.kind !== "return") };
  }
  // Common Lisp loop subset
  const words = args.map((a) => a.k === "sym" ? a.v! : null);
  if (words[0] === "while" && words[2] === "do") {
    return { kind: "while", cond: exprOf(args[1]!, ctx),
      body: bodyOf(args.slice(3), ctx, new Set(scope))
        .filter((s) => s.kind !== "return") };
  }
  if (words[0] === "for" && args[1]?.k === "sym") {
    const varName = lname(ctx, args[1].v!);
    if (words[2] === "in") {
      const doIdx = words.indexOf("do");
      return { kind: "forEach", name: varName, iter: exprOf(args[3]!, ctx),
        body: bodyOf(args.slice(doIdx + 1), ctx, new Set([...scope, varName]))
          .filter((s) => s.kind !== "return") };
    }
    if (words[2] === "from") {
      const belowIdx = words.findIndex((w) => w === "below" || w === "to" || w === "upto");
      const doIdx = words.indexOf("do");
      const collectIdx = words.indexOf("collect");
      if (collectIdx >= 0) {
        ctx.losses.t2("common-lisp/loop-collect",
          "loop collect in statement position is native-only");
        return { kind: "comment", text: "slop T2 common-lisp/loop-collect" };
      }
      return { kind: "forRange", name: varName, from: exprOf(args[3]!, ctx),
        to: exprOf(args[belowIdx + 1]!, ctx),
        inclusive: words[belowIdx] !== "below",
        body: bodyOf(args.slice(doIdx + 1), ctx, new Set([...scope, varName]))
          .filter((s) => s.kind !== "return") };
    }
  }
  ctx.losses.t2("common-lisp/loop", "loop macro form is native-only in this subset");
  return { kind: "comment", text: "slop T2 common-lisp/loop" };
}

const LISP_T2_HEADS: Record<string, string> = {
  "defmacro": "macro", "define-syntax": "macro", "syntax-rules": "macro",
  "define-syntax-rule": "macro", "let-syntax": "macro", "letrec-syntax": "macro",
  "syntax-parse": "macro", "define-syntax-class": "macro",
  "syntax-case": "macro", "defclass": "clos", "defmethod": "clos",
  "defgeneric": "clos", "call/cc": "continuation",
  "call-with-current-continuation": "continuation", "thread": "actor",
  "future": "effect", "agent": "actor", "atom": "effect", "ref": "effect",
  "dosync": "effect", "swap!": "effect", "reset!": "effect", "eval": "eval",
  "defprotocol": "protocol", "deftype": "protocol", "reify": "protocol",
  "proxy": "protocol", "loop": "loop-recur", "recur": "loop-recur",
  "lazy-seq": "lazy", "delay": "lazy", "force": "lazy", "values": "values",
  "call-with-values": "values", "dynamic-wind": "continuation",
  "parameterize": "parameter", "with-handlers": "try", "handler-case": "try",
  "restart-case": "try", "catch": "try", "throw": "try", "unwind-protect": "try",
  "destructuring-bind": "destructure", "multiple-value-bind": "values",
  "defmulti": "multimethod", "send": "actor", "send-off": "actor",
  "promise": "effect", "make-thread": "actor", "place": "actor",
};

function exprOf(s: S, ctx: LCtx): Expr {
  const lang = ctx.cfg.id;
  switch (s.k) {
    case "num": {
      const v = s.v!;
      if (v.includes("/")) {
        ctx.losses.t1(`${lang}/ratio`, "ratio literal lowered to float");
        const [a, b] = v.split("/");
        return { kind: "float", value: parseFloat(a!) / parseFloat(b!) };
      }
      const cleaned = v.replace(/[dDfFlLsS](?=[+-]?\d)/, "e");
      return /[.eE]/.test(cleaned)
        ? { kind: "float", value: parseFloat(cleaned) }
        : { kind: "int", value: parseInt(cleaned) };
    }
    case "str": return strE(s.v!);
    case "bool": return { kind: "bool", value: s.v === "true" };
    case "null": return { kind: "null" };
    case "kw": return strE(camel(s.v!));
    case "quote": return quotedExpr(s.items![0]!, ctx);
    case "vec": return { kind: "array", items: (s.items ?? []).map((x) => exprOf(x, ctx)) };
    case "set":
      ctx.losses.t1("clojure/set", "set literal lowered to array");
      return { kind: "array", items: (s.items ?? []).map((x) => exprOf(x, ctx)) };
    case "map": {
      const items = s.items ?? [];
      const entries: { key: Expr; value: Expr }[] = [];
      for (let i = 0; i + 1 < items.length; i += 2)
        entries.push({ key: exprOf(items[i]!, ctx), value: exprOf(items[i + 1]!, ctx) });
      return { kind: "map", entries };
    }
    case "fnlit":
      ctx.losses.t2("clojure/fn-literal", "#(...) anonymous fn literal is native-only");
      return name("__fnLiteral");
    case "sym": {
      const raw = s.v!;
      if (raw.includes("/") && !["/", "/="].includes(raw)) {
        const [ns, fn] = raw.split("/");
        return { kind: "member", object: name(camel(ns!)), name: lname(ctx, fn!) };
      }
      if (raw.includes(":") && !raw.startsWith(":")) {
        const [pkg, fn] = raw.split(":");
        return { kind: "member", object: name(camel(pkg!)), name: lname(ctx, fn!) };
      }
      return name(lname(ctx, raw));
    }
    case "list": break;
  }
  const items = s.items ?? [];
  if (!items.length) return lang === "scheme" || lang === "racket"
    ? { kind: "array", items: [] } : { kind: "null" };
  const head = headSym(s);
  const args = items.slice(1);
  const E = (x: S) => exprOf(x, ctx);

  if (head && LISP_T2_HEADS[head] && !(head === "loop" && lang === "common-lisp") &&
      !(head === "throw" && lang === "clojure")) {
    ctx.losses.t2(`${lang}/${LISP_T2_HEADS[head]}`,
      `${head} is native-only in this subset`);
    return name("__native");
  }
  switch (head) {
    case "quote": return quotedExpr(args[0]!, ctx);
    case "function": return E(args[0]!);
    case "lambda": return lambdaOf(args[0]!, args.slice(1), ctx);
    case "fn": {
      const rest = args[0]?.k === "sym" ? args.slice(1) : args;
      if (rest[0]?.k === "list") {
        ctx.losses.t2("clojure/multi-arity", "multi-arity fn is native-only");
        return name("__multiArity");
      }
      return lambdaOf(rest[0]!, rest.slice(1), ctx);
    }
    case "if": {
      const cond = E(args[0]!);
      const thenE = args[1] ? E(args[1]) : { kind: "null" } as Expr;
      const elseE = args[2] ? E(args[2]) : { kind: "null" } as Expr;
      return callN("__if", [cond, thenE, elseE]);
    }
    case "when": case "unless": case "when-not": {
      const cond = head === "when" ? E(args[0]!)
        : { kind: "unary", op: "!", expr: E(args[0]!) } as Expr;
      const body = bodyOf(args.slice(1), ctx, new Set());
      return callN("__if", [cond,
        { kind: "lambda", params: [], body } as Expr, { kind: "null" }]);
    }
    case "cond": {
      const clauses: { cond: Expr | null; body: Expr }[] = [];
      if (lang === "clojure") {
        for (let i = 0; i + 1 < args.length; i += 2) {
          const test = args[i]!;
          clauses.push({ cond: test.k === "kw" && test.v === "else" ? null : E(test),
            body: E(args[i + 1]!) });
        }
      } else {
        for (const clause of args) {
          if (clause.k !== "list" && clause.k !== "vec") continue;
          const parts = clause.items ?? [];
          const test = parts[0]!;
          const isElse = isSym(test, "else") || (test.k === "bool" && test.v === "true") ||
            (test.k === "sym" && test.v === "t");
          const body: Expr = parts.length > 1
            ? { kind: "lambda", params: [], body: bodyOf(parts.slice(1), ctx, new Set()) }
            : E(test);
          clauses.push({ cond: isElse ? null : E(test), body });
        }
      }
      let out: Expr = { kind: "null" };
      for (let i = clauses.length - 1; i >= 0; i--) {
        const c = clauses[i]!;
        out = c.cond === null ? c.body : callN("__if", [c.cond, c.body, out]);
      }
      return out;
    }
    case "case": {
      const subject = E(args[0]!);
      const caseArgs: Expr[] = [subject];
      if (lang === "clojure") {
        let i = 1;
        for (; i + 1 < args.length; i += 2)
          caseArgs.push(E(args[i]!), E(args[i + 1]!));
        if (i < args.length) caseArgs.push(name("_"), E(args[i]!));
        return callN("__case", caseArgs);
      }
      for (const clause of args.slice(1)) {
        const parts = clause.items ?? [];
        const key = parts[0]!;
        const body = bodyOf(parts.slice(1), ctx, new Set());
        const bodyExpr = { kind: "lambda", params: [], body } as Expr;
        if (isSym(key, "else") || isSym(key, "otherwise") || key.k === "bool") {
          caseArgs.push(name("_"), bodyExpr);
        } else if (key.k === "list") {
          for (const k of key.items ?? [])
            caseArgs.push(quotedExpr(k, ctx), bodyExpr);
        } else caseArgs.push(quotedExpr(key, ctx), bodyExpr);
      }
      return callN("__case", caseArgs);
    }
    case "let": case "let*": case "letrec": case "letrec*": case "letfn":
    case "flet": case "labels": case "progn": case "begin": {
      const body = bodyOf([s], ctx, new Set());
      return callN("__block", [{ kind: "lambda", params: [], body }]);
    }
    case "and": case "or": {
      if (!args.length) return { kind: "bool", value: head === "and" };
      return args.map(E).reduce((a, b) => binE(head === "and" ? "&&" : "||", a, b));
    }
    case "not": case "null": {
      if (head === "null" && lang !== "common-lisp") break;
      return { kind: "unary", op: "!", expr: E(args[0]!) };
    }
    case "+": case "*": {
      if (!args.length) return intE(head === "+" ? 0 : 1);
      return args.map(E).reduce((a, b) => binE(head, a, b));
    }
    case "-": case "/": {
      if (args.length === 1)
        return head === "-"
          ? { kind: "unary", op: "-", expr: E(args[0]!) }
          : binE("/", intE(1), E(args[0]!));
      return args.map(E).reduce((a, b) => binE(head, a, b));
    }
    case "=": case "/=": case "<": case "<=": case ">": case ">=":
    case "eq": case "eql": case "equal": case "equal?": case "eq?": case "eqv?":
    case "string=": case "char=": {
      const op = ({ "=": "==", "/=": "!=", "eq": "==", "eql": "==", "equal": "==",
        "equal?": "==", "eq?": "==", "eqv?": "==", "string=": "==", "char=": "==",
      } as Record<string, string>)[head] ?? head;
      const operands = args.map(E);
      if (operands.length > 2)
        ctx.losses.t1(`${lang}/compare-chain`, "chained comparison lowered to && chain");
      let out: Expr | undefined;
      for (let i = 0; i + 1 < operands.length; i++) {
        const cmp = binE(op, operands[i]!, operands[i + 1]!);
        out = out ? binE("&&", out, cmp) : cmp;
      }
      return out ?? { kind: "bool", value: true };
    }
    case "mod": case "modulo": case "rem": case "remainder":
      return binE("%", E(args[0]!), E(args[1]!));
    case "floor": case "quotient": case "quot": case "truncate": case "ceiling": {
      if (args.length === 1) return callN("int", [E(args[0]!)]);
      if (head === "ceiling")
        ctx.losses.t1(`${lang}/ceiling`, "ceiling division lowered to floor division");
      return binE("//", E(args[0]!), E(args[1]!));
    }
    case "expt": case "pow": return binE("**", E(args[0]!), E(args[1]!));
    case "1+": case "inc": return binE("+", E(args[0]!), intE(1));
    case "1-": case "dec": return binE("-", E(args[0]!), intE(1));
    case "zerop": case "zero?": return binE("==", E(args[0]!), intE(0));
    case "plusp": case "positive?": return binE(">", E(args[0]!), intE(0));
    case "minusp": case "negative?": return binE("<", E(args[0]!), intE(0));
    case "evenp": case "even?": return binE("==", binE("%", E(args[0]!), intE(2)), intE(0));
    case "oddp": case "odd?": return binE("!=", binE("%", E(args[0]!), intE(2)), intE(0));
    case "list": case "vector": case "vec":
      return { kind: "array", items: args.map(E) };
    case "cons": {
      ctx.losses.t1(`${lang}/cons`, "cons lowered to [x] + xs");
      return binE("+", { kind: "array", items: [E(args[0]!)] }, E(args[1]!));
    }
    case "append": {
      ctx.losses.t1(`${lang}/append`, "append lowered to +");
      return args.map(E).reduce((a, b) => binE("+", a, b));
    }
    case "string-append": case "str": {
      const parts: (string | Expr)[] = [];
      for (const a of args) {
        const e = E(a);
        if (e.kind === "string") parts.push(e.value);
        else if (e.kind === "interp") parts.push(...e.parts);
        else parts.push(e);
      }
      if (parts.every((x) => typeof x === "string")) return strE(parts.join(""));
      if (head === "str" && args.length === 1) return callN("str", [E(args[0]!)]);
      return { kind: "interp", parts };
    }
    case "concatenate": {
      ctx.losses.t1("common-lisp/concatenate", "concatenate lowered to +");
      return args.slice(1).map(E).reduce((a, b) => binE("+", a, b), strE(""));
    }
    case "length": case "count": case "string-length": case "vector-length":
    case "hash-count": case "list-length":
      return callN("len", [E(args[0]!)]);
    case "princ-to-string": case "write-to-string": case "number->string":
    case "symbol->string": case "keyword->string":
      return callN("str", [E(args[0]!)]);
    case "parse-integer": case "string->number": case "int":
      return callN("int", [E(args[0]!)]);
    case "float": case "exact->inexact": case "double":
      return callN("float", [E(args[0]!)]);
    case "read-line": return callN("input", []);
    case "range": {
      if (args.length === 1) return callN("range", [intE(0), E(args[0]!)]);
      if (args.length >= 3)
        ctx.losses.t2(`${lang}/range-step`, "range step is native-only in this subset");
      return callN("range", [E(args[0]!), E(args[1]!)]);
    }
    case "iota":
      return callN("range", [args[1] ? E(args[1]) : intE(0),
        binE("+", args[1] ? E(args[1]) : intE(0), E(args[0]!))]);
    case "mapcar": case "map": return callN("map", [E(args[0]!), E(args[1]!)]);
    case "remove-if-not": case "filter":
      return callN("filter", [E(args[0]!), E(args[1]!)]);
    case "remove-if": {
      ctx.losses.t1("common-lisp/remove-if", "remove-if lowered to filter with negated predicate");
      return callN("filter", [
        { kind: "lambda", params: [{ name: "_x" }],
          body: { kind: "unary", op: "!", expr: callE(E(args[0]!), [name("_x")]) } },
        E(args[1]!)]);
    }
    case "nth": case "elt": case "list-ref": case "vector-ref": case "string-ref":
      return { kind: "index", object: E(args[1]!), index: E(args[0]!) };
    case "aref": case "svref":
      return { kind: "index", object: E(args[0]!), index: E(args[1]!) };
    case "get": case "gethash": case "hash-ref": {
      if (head === "gethash")
        return { kind: "index", object: E(args[1]!), index: E(args[0]!) };
      if (args[1]?.k === "kw")
        return { kind: "member", object: E(args[0]!), name: camel(args[1].v!) };
      return { kind: "index", object: E(args[0]!), index: E(args[1]!) };
    }
    case "assoc": {
      ctx.losses.t1(`${lang}/assoc`, "assoc lowered to index");
      return { kind: "index", object: E(args[1]!), index: E(args[0]!) };
    }
    case "first": case "car": case "second": case "cadr": case "third": case "caddr": {
      const idx = head === "first" || head === "car" ? 0
        : head === "second" || head === "cadr" ? 1 : 2;
      return { kind: "index", object: E(args[0]!), index: intE(idx) };
    }
    case "rest": case "cdr": case "tail":
      ctx.losses.t2(`${lang}/tail`, "list tail is native-only in this subset");
      return callN("__tail", args.map(E));
    case "hash": case "hasheq": case "make-hash": {
      const entries: { key: Expr; value: Expr }[] = [];
      for (let i = 0; i + 1 < args.length; i += 2)
        entries.push({ key: E(args[i]!), value: E(args[i + 1]!) });
      return { kind: "map", entries };
    }
    case "make-hash-table": return { kind: "map", entries: [] };
    case "identity": return E(args[0]!);
    case "void": return { kind: "null" };
    case "funcall": return callE(E(args[0]!), args.slice(1).map(E));
    case "apply":
      ctx.losses.t2(`${lang}/apply`, "apply is native-only in this subset");
      return callN("__apply", args.map(E));
    case "complement": {
      ctx.losses.t1(`${lang}/complement`, "complement lowered to negating lambda");
      return { kind: "lambda", params: [{ name: "_x" }],
        body: { kind: "unary", op: "!", expr: callE(E(args[0]!), [name("_x")]) } };
    }
    case "partial": {
      ctx.losses.t1("clojure/partial", "partial lowered to lambda");
      return { kind: "lambda", params: [{ name: "_x" }],
        body: callE(E(args[0]!), [...args.slice(1).map(E), name("_x")]) };
    }
    case "->": case "->>": {
      ctx.losses.t1("clojure/threading", `${head} threading lowered to nested calls`);
      let acc = E(args[0]!);
      for (const step of args.slice(1)) {
        if (step.k === "sym") acc = callE(E(step), [acc]);
        else if (step.k === "list") {
          const callee = E(step.items![0]!);
          const stepArgs = step.items!.slice(1).map(E);
          acc = callE(callee, head === "->" ? [acc, ...stepArgs] : [...stepArgs, acc]);
        }
      }
      return acc;
    }
    case "error": case "raise":
      return callN("throw", args.map(E).slice(0, 1));
    case "format": {
      // CL (format t "hi ~a~%" x) / (format nil ...) ; Racket/Scheme (format "hi ~a" x)
      let dest: S | undefined, fmtForm: S | undefined, fmtArgs: S[];
      if (lang === "common-lisp") {
        dest = args[0]; fmtForm = args[1]; fmtArgs = args.slice(2);
      } else { fmtForm = args[0]; fmtArgs = args.slice(1); }
      const fmt = fmtForm?.k === "str" ? fmtForm.v! : "";
      const rendered = lispFormat(fmt, fmtArgs.map(E), ctx);
      if (lang === "common-lisp" && dest?.k === "bool") // format t -> print
        return callN("print", [rendered]);
      if (lang === "common-lisp" && dest?.k === "null") return rendered;
      if (lang === "common-lisp") {
        ctx.losses.t2("common-lisp/format-stream", "format to a stream is native-only");
        return callN("print", [rendered]);
      }
      return rendered;
    }
    case "write-line": case "println": case "prn": case "displayln":
      return callN("print", args.map(E));
    case "print": case "princ": case "display": case "write": {
      if (head === "display" || head === "princ" || head === "write")
        ctx.losses.t1(`${lang}/print-newline`,
          `${head} adds no newline; neutral print does`);
      return callN("print", args.map(E));
    }
    case "newline": return callN("print", [strE("")]);
    case "slot-value":
      return { kind: "member", object: E(args[0]!),
        name: args[1]?.k === "quote" ? lname(ctx, args[1].items![0]!.v ?? "") : "field" };
    case "loop": {
      // CL (loop for i from a below b collect i) in value position
      const words = args.map((a) => a.k === "sym" ? a.v! : null);
      if (words[0] === "for" && words.includes("collect") && words[2] === "from") {
        const belowIdx = words.findIndex((w) => w === "below" || w === "to");
        return callN("range", [E(args[3]!),
          words[belowIdx] === "to"
            ? binE("+", E(args[belowIdx + 1]!), intE(1)) : E(args[belowIdx + 1]!)]);
      }
      ctx.losses.t2("common-lisp/loop", "loop macro form is native-only in this subset");
      return name("__loop");
    }
  }
  // keyword call (:x p) / symbol call / member call / struct accessor+constructor
  const first = items[0]!;
  if (first.k === "kw" && args.length >= 1)
    return { kind: "member", object: E(args[0]!), name: camel(first.v!) };
  if (head) {
    // struct accessor point-x / constructor make-point, ->Point, point
    for (const [structName, fields] of ctx.structs) {
      const kebabStruct = kebab(structName);
      if (head.startsWith(kebabStruct + "-")) {
        const field = camel(head.slice(kebabStruct.length + 1));
        if (fields.includes(field) && args.length === 1)
          return { kind: "member", object: E(args[0]!), name: field };
      }
      if (head === `make-${kebabStruct}` || head === `->${structName}` ||
          (lang === "racket" && head === kebabStruct)) {
        if (args.length && args[0]!.k === "kw") {
          const entries: { key: Expr; value: Expr }[] = [];
          for (let i = 0; i + 1 < args.length; i += 2)
            entries.push({ key: strE(camel((args[i] as S).v ?? "")),
              value: E(args[i + 1]!) });
          return callN(structName, [{ kind: "map", entries }]);
        }
        return callN(structName, args.map(E));
      }
      if (head === `map->${structName}` && args.length === 1)
        return callN(structName, [E(args[0]!)]);
    }
    return callE(E(first), args.map(E));
  }
  return callE(E(first), args.map(E));
}

function lispFormat(fmt: string, args: Expr[], ctx: LCtx): Expr {
  const lang = ctx.cfg.id;
  if (lang === "clojure") // Java format %s %d %%
    return formatInterp(fmt, args, "fsharp", ctx.losses, lang);
  const parts: (string | Expr)[] = [];
  let ai = 0, lit = "";
  for (let i = 0; i < fmt.length; i++) {
    if (fmt[i] === "~" && i + 1 < fmt.length) {
      const spec = fmt[i + 1]!;
      if (spec === "%") { lit += "\n"; i++; continue; }
      if (spec === "~") { lit += "~"; i++; continue; }
      if ("aAsSdDfF".includes(spec)) {
        parts.push(lit); lit = "";
        parts.push(args[ai++] ?? strE(""));
        i++; continue;
      }
      ctx.losses.t1(`${lang}/format`, `format directive ~${spec} dropped`);
      i++; continue;
    }
    lit += fmt[i];
  }
  parts.push(lit);
  const cleaned = parts.filter((x) => x !== "");
  const lastPart = cleaned[cleaned.length - 1];
  if (typeof lastPart === "string" && lastPart.endsWith("\n"))
    cleaned[cleaned.length - 1] = lastPart.slice(0, -1);
  if (!cleaned.length) return strE("");
  if (cleaned.length === 1 && typeof cleaned[0] === "string") return strE(cleaned[0]);
  return { kind: "interp", parts: cleaned };
}

function liftLisp(source: string, cfg: LCfg) {
  const losses = new Losses();
  const lang = cfg.id;
  const forms = readLisp(source, cfg, losses);
  const ctx: LCtx = { cfg, losses, structs: new Map() };
  // pre-scan struct definitions so accessors/constructors resolve
  for (const form of forms) {
    const head = headSym(form);
    const args = form.k === "list" ? (form.items ?? []).slice(1) : [];
    if (head === "defstruct" && args[0]) {
      const sname = pascal(lname(ctx, (args[0].k === "list"
        ? args[0].items![0]!.v : args[0].v) ?? ""));
      ctx.structs.set(sname, args.slice(1)
        .map((f) => camel(f.k === "list" ? f.items![0]!.v ?? "" : f.v ?? "")));
    }
    if (head === "define-record-type" && args[0]?.k === "sym") {
      ctx.structs.set(pascal(lname(ctx, args[0].v!)), args.slice(3)
        .map((f) => camel(f.items?.[0]?.v ?? "")));
    }
    if (head === "struct" && args[0]?.k === "sym" && args[1]?.k === "list") {
      ctx.structs.set(pascal(lname(ctx, args[0].v!)),
        (args[1].items ?? []).map((f) => camel(f.v ?? "")));
    }
    if (head === "defrecord" && args[0]?.k === "sym") {
      ctx.structs.set(args[0].v!, (args[1]?.items ?? []).map((f) => camel(f.v ?? "")));
    }
  }

  const decls: Decl[] = [];
  let moduleName: string | undefined;
  const fnDecl = (rawName: string, paramsForm: S, bodyForms: S[]) => {
    const lambda = lambdaOf(paramsForm, bodyForms, ctx) as
      Extract<Expr, { kind: "lambda" }>;
    const body = Array.isArray(lambda.body) ? lambda.body
      : [{ kind: "return", value: lambda.body } as Stmt];
    if (rawName === "-main" || rawName === "main") {
      pushMain(decls, body.map((s) =>
        s.kind === "return" && s.value ? { kind: "expr", expr: s.value } as Stmt : s));
    } else {
      decls.push({ kind: "fn", name: lname(ctx, rawName), params: lambda.params,
        body, exported: true });
    }
  };

  for (const form of forms) {
    const head = headSym(form);
    const args = form.k === "list" ? (form.items ?? []).slice(1) : [];
    switch (head) {
      case "defun": case "defn": case "defn-": {
        const rest = args.slice(1).filter((a) => a.k !== "str"); // docstring
        const rest2 = rest[0]?.k === "map" ? rest.slice(1) : rest; // attr map
        if (lang === "clojure" && rest2[0]?.k === "list") {
          losses.t2(`${lang}/multi-arity`, "multi-arity function is native-only");
          break;
        }
        fnDecl(args[0]!.v!, rest2[0]!, rest2.slice(1));
        break;
      }
      case "define": {
        const target = args[0]!;
        if (target.k === "list") {
          const sig = target.items ?? [];
          fnDecl(sig[0]!.v!, { k: "list", items: sig.slice(1) }, args.slice(1));
        } else if (args[1] && headSym(args[1]) === "lambda") {
          fnDecl(target.v!, args[1].items![1]!, args[1].items!.slice(2));
        } else {
          decls.push({ kind: "const", name: lname(ctx, target.v!),
            value: args[1] ? exprOf(args[1], ctx) : { kind: "null" }, exported: true });
        }
        break;
      }
      case "def": case "defparameter": case "defvar": case "defconstant": case "defonce": {
        const valueForm = args.find((a, i) => i >= 1 && a.k !== "str") ?? args[1];
        decls.push({ kind: "const", name: lname(ctx, args[0]!.v!),
          value: valueForm ? exprOf(valueForm, ctx) : { kind: "null" }, exported: true });
        break;
      }
      case "defstruct": {
        const sname = pascal(lname(ctx, (args[0]!.k === "list"
          ? args[0]!.items![0]!.v : args[0]!.v) ?? ""));
        decls.push({ kind: "struct", name: sname, exported: true,
          fields: (ctx.structs.get(sname) ?? []).map((f) => ({ name: f })) });
        break;
      }
      case "define-record-type": {
        const sname = pascal(lname(ctx, args[0]!.v!));
        decls.push({ kind: "struct", name: sname, exported: true,
          fields: (ctx.structs.get(sname) ?? []).map((f) => ({ name: f })) });
        break;
      }
      case "struct": {
        const sname = pascal(lname(ctx, args[0]!.v!));
        if (args.slice(2).length)
          losses.t1("racket/struct-options", "struct options (#:transparent etc.) dropped");
        decls.push({ kind: "struct", name: sname, exported: true,
          fields: (ctx.structs.get(sname) ?? []).map((f) => ({ name: f })) });
        break;
      }
      case "defrecord": {
        const sname = args[0]!.v!;
        if (args.length > 2)
          losses.t2("clojure/protocol", "defrecord protocol implementations are native-only");
        decls.push({ kind: "struct", name: sname, exported: true,
          fields: (ctx.structs.get(sname) ?? []).map((f) => ({ name: f })) });
        break;
      }
      case "deftype": {
        if (lang === "common-lisp") {
          // (deftype color () '(member red green))
          const body = args[2];
          const quoted = body?.k === "quote" ? body.items![0] : body;
          if (quoted?.k === "list" && isSym(quoted.items?.[0], "member")) {
            decls.push({ kind: "enum", name: pascal(lname(ctx, args[0]!.v!)),
              variants: (quoted.items ?? []).slice(1)
                .map((v) => pascal(lname(ctx, v.v ?? ""))), exported: true });
          } else {
            losses.t1("common-lisp/deftype", "deftype lowered to alias any");
            decls.push({ kind: "alias", name: pascal(lname(ctx, args[0]!.v!)), type: T.any });
          }
        } else {
          losses.t2(`${lang}/protocol`, "deftype is native-only");
        }
        break;
      }
      case "ns": {
        moduleName = pascal(args[0]!.v!.replace(/\./g, " "));
        for (const clause of args.slice(1)) {
          if (clause.k === "list" && isSym(clause.items?.[0], ":require")) {
            for (const req of clause.items!.slice(1)) {
              if (req.k === "vec") {
                const items = req.items ?? [];
                const asIdx = items.findIndex((x) => x.k === "kw" && x.v === "as");
                decls.push({ kind: "import", source: items[0]!.v ?? "",
                  alias: asIdx >= 0 ? items[asIdx + 1]?.v : undefined });
              } else if (req.k === "sym") {
                decls.push({ kind: "import", source: req.v! });
              }
            }
          }
        }
        break;
      }
      case "defpackage": {
        moduleName = pascal((args[0]?.v ?? "main").replace(/^:/, ""));
        for (const clause of args.slice(1)) {
          if (clause.k === "list" && clause.items?.[0]?.k === "kw" &&
              clause.items[0].v === "import-from") {
            decls.push({ kind: "import",
              source: (clause.items[1]?.v ?? "").replace(/^:/, ""),
              names: clause.items.slice(2).map((x) => (x.v ?? "").replace(/^:/, "")) });
          }
        }
        break;
      }
      case "in-package": break;
      case "require": case "import": {
        for (const req of args) {
          if (req.k === "list") {
            decls.push({ kind: "import",
              source: (req.items ?? []).map((x) => x.v ?? "").join(".") });
          } else if (req.k === "sym") {
            decls.push({ kind: "import", source: req.v! });
          }
        }
        break;
      }
      case "provide": case "declaim": case "declare": break;
      case "comment": break; // Clojure comment form
      case "module+": case "module":
        losses.t2(`${lang}/module`, "submodules are native-only in this subset");
        break;
      default: {
        if (head === "newline") {
          const prev = decls[decls.length - 1];
          const lastStmt = prev?.kind === "fn" ? prev.body[prev.body.length - 1] : undefined;
          if (lastStmt?.kind === "expr" && lastStmt.expr.kind === "call" &&
              lastStmt.expr.callee.kind === "name" && lastStmt.expr.callee.name === "print")
            break;
        }
        if (head && LISP_T2_HEADS[head] &&
            !(head === "loop" && lang === "common-lisp")) {
          losses.t2(`${lang}/${LISP_T2_HEADS[head]}`,
            `${head} is native-only in this subset`);
          break;
        }
        pushMain(decls, bodyOf([form], ctx, new Set())
          .map((s) => s.kind === "return" && s.value
            ? { kind: "expr", expr: s.value } as Stmt : s)
          .filter((s) => !(s.kind === "return" && !s.value)));
      }
    }
  }
  const module: Module = { name: moduleName, decls };
  checkNested(module, losses, lang);
  return { module, losses };
}

// =====================================================================
// Shared emitter
// =====================================================================
type FullCfg = DCfg & {
  reserved: Set<string>;
  nameStyle: "camel" | "snake" | "kebab" | "erlang";
  fieldStyle: "camel" | "pascal" | "snake" | "kebab";
  ops: Record<string, string>;
  concatOp: string | null;
  unit: string; trueE: string; falseE: string; nullE: string;
  bodyMode: "lines" | "fold" | "lisp";
  lineSep: string;
};
const isLisp = (cfg: FullCfg) => cfg.bodyMode === "lisp";

function varNameE(n: string, cfg: FullCfg, ctx: Ctx): string {
  if (n === "_") return "_";
  if (cfg.id === "erlang") {
    const renamed = ctx.renames.get(n);
    if (renamed) return renamed;
    return pascal(n);
  }
  const styled = cfg.nameStyle === "snake" ? snake(n)
    : cfg.nameStyle === "kebab" ? kebab(n) : camel(n);
  return reservedName(styled, cfg.reserved, cfg.id === "fsharp" ? "'" : "_");
}
function fieldNameE(n: string, cfg: FullCfg): string {
  const styled = cfg.fieldStyle === "pascal" ? pascal(n)
    : cfg.fieldStyle === "snake" ? snake(n)
    : cfg.fieldStyle === "kebab" ? kebab(n) : camel(n);
  return reservedName(styled, cfg.reserved);
}
function variantE(n: string, cfg: FullCfg): string {
  if (cfg.id === "erlang") return snake(n);
  if (cfg.id === "clojure") return ":" + kebab(n);
  if (isLisp(cfg)) return "'" + kebab(n);
  return pascal(n);
}
function typeE(t: Type | undefined, cfg: FullCfg, ctx: Ctx): string {
  if (!t) {
    switch (cfg.id) {
      case "fsharp": return "'a";
      case "elm": case "purescript": case "gleam": return "a";
      case "erlang": return "any()";
      case "reason": case "rescript": return "'a";
      default: return "";
    }
  }
  const self = (x?: Type) => typeE(x, cfg, ctx);
  switch (cfg.id) {
    case "fsharp":
      switch (t.kind) {
        case "int": return "int"; case "float": return "float";
        case "bool": return "bool"; case "string": return "string";
        case "void": return "unit"; case "any": return "'a";
        case "array": return `${self(t.of)} list`;
        case "map": return `Map<${self(t.key)}, ${self(t.value)}>`;
        case "option": return `${self(t.of)} option`;
        case "named": return t.args?.length ? `${t.name}<${t.args.map(self).join(", ")}>` : t.name;
        case "fn": return `(${t.params.map(self).join(" -> ")} -> ${self(t.ret)})`;
      }
      break;
    case "elm": case "purescript": {
      const ps = cfg.id === "purescript";
      switch (t.kind) {
        case "int": return "Int"; case "float": return ps ? "Number" : "Float";
        case "bool": return ps ? "Boolean" : "Bool"; case "string": return "String";
        case "void": return "Unit"; case "any": return "a";
        case "array": return `${ps ? "Array" : "List"} ${self(t.of)}`;
        case "map": return `${ps ? "Map" : "Dict"} ${self(t.key)} ${self(t.value)}`;
        case "option": return `Maybe ${self(t.of)}`;
        case "named": return t.args?.length ? `${t.name} ${t.args.map(self).join(" ")}` : t.name;
        case "fn": return `(${t.params.map(self).join(" -> ")} -> ${self(t.ret)})`;
      }
      break;
    }
    case "gleam":
      switch (t.kind) {
        case "int": return "Int"; case "float": return "Float";
        case "bool": return "Bool"; case "string": return "String";
        case "void": return "Nil"; case "any": return "a";
        case "array": return `List(${self(t.of)})`;
        case "map": return `Dict(${self(t.key)}, ${self(t.value)})`;
        case "option": return `Option(${self(t.of)})`;
        case "named": return t.args?.length ? `${t.name}(${t.args.map(self).join(", ")})` : t.name;
        case "fn": return `fn(${t.params.map(self).join(", ")}) -> ${self(t.ret)}`;
      }
      break;
    case "erlang":
      switch (t.kind) {
        case "int": return "integer()"; case "float": return "float()";
        case "bool": return "boolean()"; case "string": return "string()";
        case "void": return "ok"; case "any": return "any()";
        case "array": return `[${self(t.of)}]`;
        case "map": return "map()";
        case "option": return `${self(t.of)} | nil`;
        case "named": return `${snake(t.name)}()`;
        case "fn": return `fun((${t.params.map(self).join(", ")}) -> ${self(t.ret)})`;
      }
      break;
    case "reason": case "rescript":
      switch (t.kind) {
        case "int": return "int"; case "float": return "float";
        case "bool": return "bool"; case "string": return "string";
        case "void": return "unit"; case "any": return "'a";
        case "array": return `array(${self(t.of)})`;
        case "map": return cfg.id === "reason"
          ? `Js.Dict.t<${self(t.value)}>` : `dict<${self(t.value)}>`;
        case "option": return `option(${self(t.of)})`;
        case "named": return camel(t.name);
        case "fn": return `(${t.params.map(self).join(", ")}) => ${self(t.ret)}`;
      }
      break;
    default:
      note(ctx, `${cfg.id}/types`, "type annotations dropped; dialect is dynamically typed here");
      return "";
  }
  return "";
}

type Kind = "int" | "float" | "bool" | "string" | "array" | "map" | "unknown";
function kindOf(e: Expr, ctx: Ctx): Kind {
  switch (e.kind) {
    case "int": return "int";
    case "float": return "float";
    case "bool": return "bool";
    case "string": case "interp": return "string";
    case "array": return "array";
    case "map": return "map";
    case "name": return (ctx.types.get(e.name) as Kind) ?? "unknown";
    case "binary":
      if (["==", "!=", "<", "<=", ">", ">=", "&&", "||", "in"].includes(e.op)) return "bool";
      if (e.op === "+" && (kindOf(e.left, ctx) === "string" || kindOf(e.right, ctx) === "string"))
        return "string";
      if (e.op === "/") return "float";
      if (kindOf(e.left, ctx) === "float" || kindOf(e.right, ctx) === "float")
        return "float";
      if (kindOf(e.left, ctx) === "int" && kindOf(e.right, ctx) === "int" &&
          ["+", "-", "*", "%", "//"].includes(e.op)) return "int";
      return "unknown";
    case "call":
      if (e.callee.kind === "name") {
        if (e.callee.name === "len" || e.callee.name === "int") return "int";
        if (e.callee.name === "str") return "string";
        if (e.callee.name === "float") return "float";
        if (e.callee.name === "bool") return "bool";
        if (e.callee.name === "range" || e.callee.name === "map" ||
            e.callee.name === "filter") return "array";
      }
      return "unknown";
    default: return "unknown";
  }
}
const kindOfType = (t?: Type): Kind => {
  if (!t) return "unknown";
  switch (t.kind) {
    case "int": return "int"; case "float": return "float";
    case "bool": return "bool"; case "string": return "string";
    case "array": return "array"; case "map": return "map";
    case "option": return kindOfType(t.of);
    default: return "unknown";
  }
};

const E = (e: Expr, cfg: FullCfg, ctx: Ctx) => exprStr(e, cfg, ctx);
function atomStr(e: Expr, cfg: FullCfg, ctx: Ctx): string {
  const s = E(e, cfg, ctx);
  const atom = ["int", "float", "bool", "string", "null", "name", "array", "map",
    "member", "index"].includes(e.kind) || s.startsWith("(") || s.startsWith("[") ||
    s.startsWith("{");
  return atom ? s : `(${s})`;
}
/** Stringify an expression for print/interp/concat in this dialect. */
function showStr(e: Expr, cfg: FullCfg, ctx: Ctx): string {
  if (e.kind === "string" || e.kind === "interp") return E(e, cfg, ctx);
  return neutralCall("str", [e], cfg, ctx) ?? E(e, cfg, ctx);
}
function concatStr(parts: Expr[], cfg: FullCfg, ctx: Ctx): string {
  if (parts.length === 1) return showStr(parts[0]!, cfg, ctx);
  const rendered = parts.map((x) => showStr(x, cfg, ctx));
  if (cfg.concatOp) return `(${rendered.join(` ${cfg.concatOp} `)})`;
  switch (cfg.id) {
    case "common-lisp": return `(concatenate 'string ${rendered.join(" ")})`;
    case "scheme": case "racket": return `(string-append ${rendered.join(" ")})`;
    case "clojure": return `(str ${rendered.join(" ")})`;
    default: return rendered.join(" ");
  }
}

function neutralCall(flat: string, args: Expr[], cfg: FullCfg, ctx: Ctx): string | null {
  const id = cfg.id;
  const a = args.map((x) => E(x, cfg, ctx));
  const arg0 = args[0];
  const kind = arg0 ? kindOf(arg0, ctx) : "unknown";
  switch (flat) {
    case "print": {
      if (!args.length) return neutralCall("print", [strE("")], cfg, ctx);
      if (id === "fsharp") {
        if (args.length === 1 && arg0!.kind === "string")
          return `printfn ${JSON.stringify(arg0!.value)}`;
        if (args.length === 1 && arg0!.kind === "interp") {
          const fmt = arg0!.parts.map((x) =>
            typeof x === "string" ? x.replace(/%/g, "%%") : "%s").join("");
          const vals = arg0!.parts.filter((x) => typeof x !== "string") as Expr[];
          return `printfn ${JSON.stringify(fmt)}${vals.length
            ? " " + vals.map((x) => atomStr(x, cfg, ctx)).join(" ") : ""}`;
        }
        const fmt = args.map(() => "%s").join(" ");
        return `printfn ${JSON.stringify(fmt)} ${args.map((x) => atomStr(x, cfg, ctx)).join(" ")}`;
      }
      if (id === "erlang") {
        if (args.length === 1 && arg0!.kind === "interp") {
          const fmt = arg0!.parts.map((x) =>
            typeof x === "string" ? x.replace(/~/g, "~~") : "~p").join("") + "~n";
          const vals = arg0!.parts.filter((x) => typeof x !== "string") as Expr[];
          return `io:format(${JSON.stringify(fmt)}, [${vals.map((x) => E(x, cfg, ctx)).join(", ")}])`;
        }
        if (args.length === 1 && arg0!.kind === "string")
          return `io:format(${JSON.stringify(arg0!.value + "\n")})`;
        const fmt = args.map(() => "~p").join(" ") + "~n";
        return `io:format(${JSON.stringify(fmt)}, [${a.join(", ")}])`;
      }
      if (id === "gleam") return `io.println(${concatStr(args, cfg, ctx)})`;
      if (id === "elm") {
        note(ctx, "elm/print", "print emitted as Debug.log; Elm has no print");
        return `(Debug.log "print" ${atomStr(args.length === 1 ? arg0!
          : { kind: "interp", parts: args.flatMap((x, i) => i ? [" ", x] : [x]) }, cfg, ctx)})`;
      }
      if (id === "purescript") {
        if (args.length === 1 && kind !== "string" && kind !== "unknown")
          return `(logShow ${atomStr(arg0!, cfg, ctx)})`;
        return `(log ${atomStr(args.length === 1 && arg0!.kind === "string" ? arg0!
          : { kind: "interp", parts: args.flatMap((x, i) => i ? [" ", x] : [x]) }, cfg, ctx)})`;
      }
      if (id === "reason") return `print_endline(${concatStr(args, cfg, ctx)})`;
      if (id === "rescript")
        return args.length === 1 ? `Console.log(${a[0]})`
          : `Console.log(${concatStr(args, cfg, ctx)})`;
      if (id === "common-lisp") {
        if (args.length === 1 && arg0!.kind === "interp") {
          const fmt = arg0!.parts.map((x) =>
            typeof x === "string" ? x.replace(/~/g, "~~") : "~a").join("") + "~%";
          const vals = arg0!.parts.filter((x) => typeof x !== "string") as Expr[];
          return `(format t ${JSON.stringify(fmt)}${vals.length ? " " + vals.map((x) => E(x, cfg, ctx)).join(" ") : ""})`;
        }
        if (args.length === 1 && arg0!.kind === "string")
          return `(write-line ${JSON.stringify(arg0!.value)})`;
        const fmt = args.map(() => "~a").join(" ") + "~%";
        return `(format t ${JSON.stringify(fmt)} ${a.join(" ")})`;
      }
      if (id === "scheme")
        return `(begin (display ${concatStr(args, cfg, ctx)}) (newline))`;
      if (id === "racket") return `(displayln ${concatStr(args, cfg, ctx)})`;
      if (id === "clojure") return `(println ${a.join(" ")})`;
      return null;
    }
    case "len": {
      const target = a[0] ?? cfg.unit;
      if (kind === "unknown" && !isLisp(cfg) && id !== "erlang")
        note(ctx, `${id}/len-type`, "len of unknown-typed value guessed; may need the other length function");
      switch (id) {
        case "fsharp": return kind === "string" ? `(String.length ${atomStr(arg0!, cfg, ctx)})`
          : kind === "map" ? `(Map.count ${atomStr(arg0!, cfg, ctx)})`
          : `(List.length ${atomStr(arg0!, cfg, ctx)})`;
        case "elm": return kind === "string" ? `(String.length ${atomStr(arg0!, cfg, ctx)})`
          : kind === "map" ? `(Dict.size ${atomStr(arg0!, cfg, ctx)})`
          : `(List.length ${atomStr(arg0!, cfg, ctx)})`;
        case "purescript": return kind === "string"
          ? `(String.length ${atomStr(arg0!, cfg, ctx)})` : `(length ${atomStr(arg0!, cfg, ctx)})`;
        case "gleam": return kind === "string" ? `string.length(${target})`
          : kind === "map" ? `dict.size(${target})` : `list.length(${target})`;
        case "erlang": return kind === "map" ? `maps:size(${target})` : `length(${target})`;
        case "reason": case "rescript":
          return kind === "string" ? `String.length(${target})` : `Array.length(${target})`;
        case "common-lisp": return `(length ${target})`;
        case "scheme": return kind === "string" ? `(string-length ${target})` : `(length ${target})`;
        case "racket": return kind === "string" ? `(string-length ${target})` : `(length ${target})`;
        case "clojure": return `(count ${target})`;
      }
      return null;
    }
    case "str": {
      if (!arg0) return JSON.stringify("");
      if (kind === "string") return a[0]!;
      const target = a[0]!;
      const atom = atomStr(arg0, cfg, ctx);
      switch (id) {
        case "fsharp": return `(string ${atom})`;
        case "elm":
          if (kind === "float") return `(String.fromFloat ${atom})`;
          if (kind === "bool") return `(if ${E(arg0, cfg, ctx)} then "true" else "false")`;
          if (kind === "unknown")
            note(ctx, "elm/str-type", "str of unknown-typed value emitted as String.fromInt");
          return `(String.fromInt ${atom})`;
        case "purescript": return `(show ${atom})`;
        case "gleam":
          if (kind === "int") return `int.to_string(${target})`;
          if (kind === "float") return `float.to_string(${target})`;
          if (kind === "bool") return `bool.to_string(${target})`;
          note(ctx, "gleam/str-type", "str of unknown-typed value emitted as string.inspect");
          return `string.inspect(${target})`;
        case "erlang":
          if (kind === "int") return `integer_to_list(${target})`;
          if (kind === "float") return `float_to_list(${target})`;
          note(ctx, "erlang/str-type", "str of unknown-typed value emitted via io_lib:format");
          return `lists:flatten(io_lib:format("~p", [${target}]))`;
        case "reason":
          if (kind === "float") return `string_of_float(${target})`;
          if (kind === "bool") return `string_of_bool(${target})`;
          if (kind === "unknown")
            note(ctx, "reason/str-type", "str of unknown-typed value emitted as string_of_int");
          return `string_of_int(${target})`;
        case "rescript":
          if (kind === "int") return `Int.toString(${target})`;
          if (kind === "float") return `Float.toString(${target})`;
          if (kind === "bool") return `Bool.toString(${target})`;
          note(ctx, "rescript/str-type", "str of unknown-typed value emitted as Js.String.make");
          return `Js.String.make(${target})`;
        case "common-lisp": return `(princ-to-string ${target})`;
        case "scheme":
          if (kind === "unknown")
            note(ctx, "scheme/str-type", "str of unknown-typed value emitted as number->string");
          return `(number->string ${target})`;
        case "racket": return `(format "~a" ${target})`;
        case "clojure": return `(str ${target})`;
      }
      return null;
    }
    case "int": case "float": case "bool": {
      if (!arg0) return flat === "bool" ? cfg.falseE : "0";
      const target = a[0]!;
      const atom = atomStr(arg0, cfg, ctx);
      if (flat === "bool") {
        if (kind === "bool") return target;
        note(ctx, `${id}/bool`, "bool() conversion emitted as explicit comparison");
        if (kind === "string") return `(${target} ${cfg.ops["!="] ?? "!="} "")`;
        if (kind === "float") return `(${target} ${cfg.ops["!="] ?? "!="} 0.0)`;
        return `(${target} ${cfg.ops["!="] ?? "!="} 0)`;
      }
      if (flat === "int") {
        if (kind === "int") return target;
        switch (id) {
          case "fsharp": return `(int ${atom})`;
          case "elm":
            if (kind === "string") { note(ctx, "elm/parse-num", "String.toInt option dropped"); return `(String.toInt ${atom} |> Maybe.withDefault 0)`; }
            return `(floor ${atom})`;
          case "purescript":
            if (kind === "string") { note(ctx, "purescript/parse-num", "fromString option dropped"); return `(fromMaybe 0 (fromString ${atom}))`; }
            return `(floor ${atom})`;
          case "gleam":
            if (kind === "string") { note(ctx, "gleam/parse-num", "int.parse result dropped"); return `result.unwrap(int.parse(${target}), 0)`; }
            return `float.truncate(${target})`;
          case "erlang":
            return kind === "string" ? `list_to_integer(${target})` : `trunc(${target})`;
          case "reason": return kind === "string" ? `int_of_string(${target})` : `int_of_float(${target})`;
          case "rescript":
            if (kind === "string") { note(ctx, "rescript/parse-num", "Int.fromString option dropped"); return `Int.fromString(${target})->Option.getOr(0)`; }
            return `Float.toInt(${target})`;
          case "common-lisp": return kind === "string" ? `(parse-integer ${target})` : `(floor ${target})`;
          case "scheme": case "racket":
            return kind === "string" ? `(string->number ${target})` : `(floor ${target})`;
          case "clojure": return kind === "string" ? `(parse-long ${target})` : `(int ${target})`;
        }
      }
      // float
      if (kind === "float") return target;
      switch (id) {
        case "fsharp": return `(float ${atom})`;
        case "elm":
          if (kind === "string") { note(ctx, "elm/parse-num", "String.toFloat option dropped"); return `(String.toFloat ${atom} |> Maybe.withDefault 0)`; }
          return `(toFloat ${atom})`;
        case "purescript": return `(toNumber ${atom})`;
        case "gleam": return `int.to_float(${target})`;
        case "erlang": return kind === "string" ? `list_to_float(${target})` : `float(${target})`;
        case "reason": return kind === "string" ? `float_of_string(${target})` : `float_of_int(${target})`;
        case "rescript": return `Int.toFloat(${target})`;
        case "common-lisp": return `(float ${target})`;
        case "scheme": return `(exact->inexact ${target})`;
        case "racket": return `(exact->inexact ${target})`;
        case "clojure": return `(double ${target})`;
      }
      return null;
    }
    case "input": {
      switch (id) {
        case "fsharp": return "System.Console.ReadLine()";
        case "erlang": note(ctx, "erlang/input", "io:get_line keeps trailing newline"); return `io:get_line("")`;
        case "reason": return "read_line()";
        case "common-lisp": case "scheme": case "racket": case "clojure":
          return "(read-line)";
        default:
          note2(ctx, `${id}/input`, "stdin input is native-only in this dialect subset");
          return cfg.unit;
      }
    }
    case "range": {
      const from = args.length > 1 ? a[0]! : "0";
      const to = args.length > 1 ? a[1]! : a[0] ?? "0";
      const fromE = args.length > 1 ? args[0]! : intE(0);
      const toE = args.length > 1 ? args[1]! : args[0] ?? intE(0);
      const last = E(binE("-", toE, intE(1)), cfg, ctx);
      switch (id) {
        case "fsharp": return `[${from} .. ${last}]`;
        case "elm": return `(List.range ${atomStr(fromE, cfg, ctx)} ${atomStr(binE("-", toE, intE(1)), cfg, ctx)})`;
        case "purescript": return `(range ${atomStr(fromE, cfg, ctx)} ${atomStr(binE("-", toE, intE(1)), cfg, ctx)})`;
        case "gleam": return `list.range(${from}, ${last})`;
        case "erlang": return `lists:seq(${from}, ${last})`;
        case "reason": case "rescript": return `Belt.Array.range(${from}, ${last})`;
        case "common-lisp": return `(loop for i from ${from} below ${to} collect i)`;
        case "scheme": note(ctx, "scheme/iota", "range emitted as SRFI-1 iota"); return `(iota (- ${to} ${from}) ${from})`;
        case "racket": return `(range ${from} ${to})`;
        case "clojure": return `(range ${from} ${to})`;
      }
      return null;
    }
    case "map": case "filter": {
      const [fnE, xsE] = args as [Expr, Expr];
      const fnS = E(fnE, cfg, ctx);
      const xsS = E(xsE, cfg, ctx);
      const fnAtom = atomStr(fnE, cfg, ctx);
      const xsAtom = atomStr(xsE, cfg, ctx);
      const cap = flat === "map" ? "map" : "filter";
      switch (id) {
        case "fsharp": return `(List.${cap} ${fnAtom} ${xsAtom})`;
        case "elm": return `(List.${cap} ${fnAtom} ${xsAtom})`;
        case "purescript": return `(${cap} ${fnAtom} ${xsAtom})`;
        case "gleam": return `list.${cap}(${xsS}, ${fnS})`;
        case "erlang": return `lists:${cap}(${fnS}, ${xsS})`;
        case "reason": return flat === "map"
          ? `Array.map(${fnS}, ${xsS})` : `Belt.Array.keep(${xsS}, ${fnS})`;
        case "rescript": return flat === "map"
          ? `Array.map(${xsS}, ${fnS})` : `Array.filter(${xsS}, ${fnS})`;
        case "common-lisp":
          return flat === "map" ? `(mapcar ${fnS} ${xsS})` : `(remove-if-not ${fnS} ${xsS})`;
        case "scheme": case "racket": case "clojure": return `(${cap} ${fnS} ${xsS})`;
      }
      return null;
    }
    case "throw": {
      const target = a[0] ?? JSON.stringify("error");
      const atom = arg0 ? atomStr(arg0, cfg, ctx) : JSON.stringify("error");
      switch (id) {
        case "fsharp": return `(failwith ${atom})`;
        case "elm": note(ctx, "elm/throw", "throw emitted as Debug.todo"); return `(Debug.todo ${atom})`;
        case "purescript":
          note(ctx, "purescript/throw", "throw emitted as throwException (Effect)");
          return `(throwException (error ${atom}))`;
        case "gleam": return `panic as ${target}`;
        case "erlang": return `throw(${target})`;
        case "reason": return `failwith(${target})`;
        case "rescript": return `Js.Exn.raiseError(${target})`;
        case "common-lisp": return `(error ${target})`;
        case "scheme": case "racket": return `(error ${target})`;
        case "clojure": return `(throw (ex-info ${target} {}))`;
      }
      return null;
    }
  }
  return null;
}

function recordLitStr(structName: string, fields: { name: string }[],
  values: Map<string, Expr>, cfg: FullCfg, ctx: Ctx): string {
  const val = (f: string) => E(values.get(f) ?? { kind: "null" }, cfg, ctx);
  switch (cfg.id) {
    case "fsharp":
      return `{ ${fields.map((f) => `${pascal(f.name)} = ${val(f.name)}`).join("; ")} }`;
    case "elm":
      return `{ ${fields.map((f) => `${camel(f.name)} = ${val(f.name)}`).join(", ")} }`;
    case "purescript": case "reason": case "rescript":
      return `{ ${fields.map((f) => `${camel(f.name)}: ${val(f.name)}`).join(", ")} }`;
    case "gleam":
      return `${structName}(${fields.map((f) => `${snake(f.name)}: ${val(f.name)}`).join(", ")})`;
    case "erlang":
      return `#${snake(structName)}{${fields.map((f) => `${snake(f.name)} = ${val(f.name)}`).join(", ")}}`;
    case "common-lisp":
      return `(make-${kebab(structName)} ${fields.map((f) => `:${kebab(f.name)} ${val(f.name)}`).join(" ")})`;
    case "scheme":
      return `(make-${kebab(structName)} ${fields.map((f) => val(f.name)).join(" ")})`;
    case "racket":
      return `(${kebab(structName)} ${fields.map((f) => val(f.name)).join(" ")})`;
    case "clojure":
      return `(->${structName} ${fields.map((f) => val(f.name)).join(" ")})`;
    default: return cfg.unit;
  }
}
function mapLitStr(entries: { key: Expr; value: Expr }[], cfg: FullCfg, ctx: Ctx): string {
  const pair = (sep: string) => entries.map(({ key, value }) =>
    `${E(key, cfg, ctx)}${sep}${E(value, cfg, ctx)}`);
  switch (cfg.id) {
    case "fsharp":
      return `(Map.ofList [${entries.map(({ key, value }) =>
        `(${E(key, cfg, ctx)}, ${E(value, cfg, ctx)})`).join("; ")}])`;
    case "elm":
      return `(Dict.fromList [${entries.map(({ key, value }) =>
        `(${E(key, cfg, ctx)}, ${E(value, cfg, ctx)})`).join(", ")}])`;
    case "purescript":
      note(ctx, "purescript/map", "map literal emitted as Map.fromFoldable");
      return `(Map.fromFoldable [${entries.map(({ key, value }) =>
        `Tuple ${atomStr(key, cfg, ctx)} ${atomStr(value, cfg, ctx)}`).join(", ")}])`;
    case "gleam":
      return `dict.from_list([${entries.map(({ key, value }) =>
        `#(${E(key, cfg, ctx)}, ${E(value, cfg, ctx)})`).join(", ")}])`;
    case "erlang":
      return `#{${entries.map(({ key, value }) => {
        const k = key.kind === "string" && /^[a-z][a-z0-9_]*$/.test(key.value)
          ? key.value : E(key, cfg, ctx);
        if (key.kind === "string") note(ctx, "erlang/map-key", "string map key emitted as atom key");
        return `${k} => ${E(value, cfg, ctx)}`;
      }).join(", ")}}`;
    case "reason":
      note(ctx, "reason/map", "map literal emitted as Js.Dict");
      return `Js.Dict.fromList([${entries.map(({ key, value }) =>
        `(${E(key, cfg, ctx)}, ${E(value, cfg, ctx)})`).join(", ")}])`;
    case "rescript":
      return `dict{${pair(": ").join(", ")}}`;
    case "common-lisp": {
      if (!entries.length) return "(make-hash-table :test 'equal)";
      const adds = entries.map(({ key, value }) =>
        `(setf (gethash ${E(key, cfg, ctx)} __h) ${E(value, cfg, ctx)})`).join(" ");
      return `(let ((__h (make-hash-table :test 'equal))) ${adds} __h)`;
    }
    case "scheme":
      note(ctx, "scheme/map", "map literal emitted as association list");
      return `(list ${entries.map(({ key, value }) =>
        `(cons ${E(key, cfg, ctx)} ${E(value, cfg, ctx)})`).join(" ")})`;
    case "racket":
      return `(hash ${entries.map(({ key, value }) =>
        `${E(key, cfg, ctx)} ${E(value, cfg, ctx)}`).join(" ")})`;
    case "clojure":
      return `{${entries.map(({ key, value }) => {
        const k = key.kind === "string" && /^[A-Za-z][A-Za-z0-9_-]*$/.test(key.value)
          ? ":" + kebab(key.value) : E(key, cfg, ctx);
        return `${k} ${E(value, cfg, ctx)}`;
      }).join(" ")}}`;
    default: return cfg.unit;
  }
}
function listLitStr(items: Expr[], cfg: FullCfg, ctx: Ctx): string {
  const rendered = items.map((x) => E(x, cfg, ctx));
  switch (cfg.id) {
    case "fsharp": return `[${rendered.join("; ")}]`;
    case "reason": return `[|${rendered.join(", ")}|]`;
    case "common-lisp": case "scheme": case "racket":
      return `(list${rendered.length ? " " + rendered.join(" ") : ""})`;
    case "clojure": return `[${rendered.join(" ")}]`;
    default: return `[${rendered.join(", ")}]`;
  }
}
function lambdaStr(e: Extract<Expr, { kind: "lambda" }>, cfg: FullCfg, ctx: Ctx): string {
  const savedTypes = new Map(ctx.types);
  const savedRefs = new Set(ctx.refs);
  const savedRenames = new Map(ctx.renames);
  for (const prm of e.params) ctx.types.set(prm.name, kindOfType(prm.type));
  if (e.params.some((x) => x.default))
    note(ctx, `${cfg.id}/default-param`, "parameter defaults dropped");
  const bodyStmts = Array.isArray(e.body) ? e.body : [{ kind: "return", value: e.body } as Stmt];
  const assigned = assignedNames(bodyStmts);
  for (const prm of e.params) if (assigned.has(prm.name)) ctx.refs.add(prm.name);
  let body = emitBody(bodyStmts, cfg, ctx);
  const assignedParams = e.params.filter((x) => assigned.has(x.name));
  if (assignedParams.length && (cfg.id === "fsharp" || cfg.id === "reason" ||
      cfg.id === "rescript")) {
    const wraps = assignedParams.map((x) => cfg.id === "fsharp"
      ? `let mutable ${camel(x.name)} = ${camel(x.name)}`
      : `let ${camel(x.name)} = ref(${camel(x.name)})${cfg.id === "reason" ? ";" : ""}`);
    body = [...wraps, body].join(cfg.lineSep || "\n");
  }
  ctx.types = savedTypes; ctx.refs = savedRefs; ctx.renames = savedRenames;
  const names = e.params.map((x) => varNameE(x.name, cfg, ctx));
  const annotated = e.params.map((x) => {
    const n = varNameE(x.name, cfg, ctx);
    if (!x.type) return n;
    if (cfg.id === "fsharp") return `(${n}: ${typeE(x.type, cfg, ctx)})`;
    if (cfg.id === "reason" || cfg.id === "rescript")
      return `${n}: ${typeE(x.type, cfg, ctx)}`;
    if (cfg.id === "gleam") return `${n}: ${typeE(x.type, cfg, ctx)}`;
    return n;
  });
  switch (cfg.id) {
    case "fsharp":
      return names.length ? `(fun ${annotated.join(" ")} -> ${body})` : `(fun () -> ${body})`;
    case "elm": case "purescript":
      return `(\\${names.length ? names.join(" ") : "_"} -> ${body})`;
    case "gleam":
      return `fn(${annotated.join(", ")}) {\n${indent(body)}\n}`;
    case "erlang":
      return `fun(${names.join(", ")}) -> ${body} end`;
    case "reason": case "rescript": {
      const params = annotated.length === 1 && !e.params[0]!.type
        ? names[0]! : `(${annotated.join(", ")})`;
      return body.includes("\n")
        ? `(${params} => {\n${indent(body)}\n})`
        : `(${params} => ${body})`;
    }
    case "common-lisp": case "scheme": case "racket":
      return `(lambda (${names.join(" ")}) ${body})`;
    case "clojure":
      return `(fn [${names.join(" ")}] ${body})`;
    default: return body;
  }
}

function exprStr(e: Expr, cfg: FullCfg, ctx: Ctx): string {
  const self = (x: Expr) => E(x, cfg, ctx);
  switch (e.kind) {
    case "int": return e.value < 0 && cfg.juxtapose ? `(${e.value})` : String(e.value);
    case "float": {
      const s = Number.isInteger(e.value) ? e.value.toFixed(1) : String(e.value);
      return e.value < 0 && cfg.juxtapose ? `(${s})` : s;
    }
    case "bool": return e.value ? cfg.trueE : cfg.falseE;
    case "string": return JSON.stringify(e.value);
    case "null": return cfg.nullE;
    case "name": {
      if (e.name === "this") return varNameE("self", cfg, ctx);
      if (ctx.variants.has(e.name)) return variantE(e.name, cfg);
      if (cfg.contentsDeref && ctx.refs.has(e.name))
        return `${varNameE(e.name, cfg, ctx)}.contents`;
      return varNameE(e.name, cfg, ctx);
    }
    case "interp": {
      const parts: Expr[] = e.parts.map((x) =>
        typeof x === "string" ? strE(x) : x).filter((x) =>
        !(x.kind === "string" && x.value === ""));
      if (!parts.length) return JSON.stringify("");
      if (cfg.id === "fsharp") {
        const inner = e.parts.map((x) =>
          typeof x === "string" ? x.replace(/[{"]/g, (c) => c === "{" ? "{{" : '\\"')
            : `{${self(x)}}`).join("");
        return `$"${inner}"`;
      }
      if (cfg.id === "rescript") {
        const inner = e.parts.map((x) =>
          typeof x === "string" ? x.replace(/`/g, "\\`") : `\${${self(x)}}`).join("");
        return "`" + inner + "`";
      }
      if (cfg.id === "erlang") {
        note(ctx, "erlang/interp", "string interpolation emitted via io_lib:format");
        const fmt = e.parts.map((x) => typeof x === "string" ? x.replace(/~/g, "~~") : "~p").join("");
        const vals = e.parts.filter((x) => typeof x !== "string") as Expr[];
        return `lists:flatten(io_lib:format(${JSON.stringify(fmt)}, [${vals.map(self).join(", ")}]))`;
      }
      if (cfg.id === "common-lisp" || cfg.id === "racket") {
        const fmt = e.parts.map((x) => typeof x === "string" ? x.replace(/~/g, "~~") : "~a").join("");
        const vals = e.parts.filter((x) => typeof x !== "string") as Expr[];
        return cfg.id === "common-lisp"
          ? `(format nil ${JSON.stringify(fmt)}${vals.length ? " " + vals.map(self).join(" ") : ""})`
          : `(format ${JSON.stringify(fmt)}${vals.length ? " " + vals.map(self).join(" ") : ""})`;
      }
      return concatStr(parts, cfg, ctx);
    }
    case "array": return listLitStr(e.items, cfg, ctx);
    case "map": {
      const keys = e.entries.map(({ key }) => key.kind === "string" ? key.value : null);
      for (const [structName, fields] of ctx.structs) {
        if (keys.length === fields.length &&
            fields.every((f) => keys.includes(f.name))) {
          const values = new Map(e.entries.map(({ key, value }) =>
            [(key as Extract<Expr, { kind: "string" }>).value, value]));
          return recordLitStr(structName, fields, values, cfg, ctx);
        }
      }
      return mapLitStr(e.entries, cfg, ctx);
    }
    case "binary": {
      const lk = kindOf(e.left, ctx), rk = kindOf(e.right, ctx);
      const l = self(e.left), r = self(e.right);
      if (e.op === "in") {
        note(ctx, `${cfg.id}/in`, "membership emitted as contains/member call");
        switch (cfg.id) {
          case "fsharp": return `(List.contains ${atomStr(e.left, cfg, ctx)} ${atomStr(e.right, cfg, ctx)})`;
          case "elm": return `(List.member ${atomStr(e.left, cfg, ctx)} ${atomStr(e.right, cfg, ctx)})`;
          case "purescript": return `(elem ${atomStr(e.left, cfg, ctx)} ${atomStr(e.right, cfg, ctx)})`;
          case "gleam": return `list.contains(${r}, ${l})`;
          case "erlang": return `lists:member(${l}, ${r})`;
          case "reason": case "rescript": return `Belt.Array.some(${r}, x => x == ${l})`;
          case "clojure": return `(contains? ${r} ${l})`;
          default: return `(member ${l} ${r})`;
        }
      }
      if (e.op === "??") {
        note(ctx, `${cfg.id}/coalesce`, "null coalescing emitted as option default");
        switch (cfg.id) {
          case "fsharp": return `(Option.defaultValue ${atomStr(e.right, cfg, ctx)} ${atomStr(e.left, cfg, ctx)})`;
          case "elm": return `(Maybe.withDefault ${atomStr(e.right, cfg, ctx)} ${atomStr(e.left, cfg, ctx)})`;
          case "purescript": return `(fromMaybe ${atomStr(e.right, cfg, ctx)} ${atomStr(e.left, cfg, ctx)})`;
          case "gleam": return `option.unwrap(${l}, ${r})`;
          case "reason": case "rescript": return `Belt.Option.getWithDefault(${l}, ${r})`;
          default: return l;
        }
      }
      if (e.op === "+" && (lk === "string" || rk === "string" ||
          e.left.kind === "string" || e.right.kind === "string" ||
          e.left.kind === "interp" || e.right.kind === "interp"))
        return concatStr([e.left, e.right], cfg, ctx);
      if (e.op === "+" && (lk === "array" || rk === "array" ||
          e.left.kind === "array" || e.right.kind === "array")) {
        switch (cfg.id) {
          case "fsharp": return `(${l} @ ${r})`;
          case "elm": case "purescript": case "erlang": return `(${l} ${cfg.concatOp} ${r})`;
          case "gleam": return `list.append(${l}, ${r})`;
          case "reason": return `Array.append(${l}, ${r})`;
          case "rescript": return `Array.concat(${l}, ${r})`;
          case "clojure": return `(into ${l} ${r})`;
          default: return `(append ${l} ${r})`;
        }
      }
      if (isLisp(cfg)) {
        const opMap: Record<string, string> = {
          "==": cfg.id === "common-lisp" ? "equal" : "equal?",
          "!=": cfg.id === "clojure" ? "not=" : "/=",
          "&&": "and", "||": "or", "%": cfg.id === "common-lisp" ? "mod"
            : cfg.id === "clojure" ? "mod" : "modulo",
          "//": cfg.id === "common-lisp" ? "floor" : cfg.id === "clojure" ? "quot" : "quotient",
          "**": cfg.id === "clojure" ? "pow" : "expt",
          "&": cfg.id === "common-lisp" ? "logand" : "bit-and",
          "|": cfg.id === "common-lisp" ? "logior" : "bit-or",
          "<<": cfg.id === "common-lisp" ? "ash" : "bit-shift-left",
          ">>": cfg.id === "common-lisp" ? "ash" : "bit-shift-right",
        };
        const op = opMap[e.op] ?? e.op;
        if (e.op === ">>" && cfg.id === "common-lisp")
          return `(ash ${l} (- ${r}))`;
        return `(${op} ${l} ${r})`;
      }
      // dialect operator forms that are calls / word operators
      if (e.op === "%" && cfg.id === "elm") return `(modBy ${atomStr(e.right, cfg, ctx)} ${atomStr(e.left, cfg, ctx)})`;
      if (e.op === "%" && cfg.id === "purescript") return `(mod ${atomStr(e.left, cfg, ctx)} ${atomStr(e.right, cfg, ctx)})`;
      if (e.op === "**" && cfg.id === "erlang") return `math:pow(${l}, ${r})`;
      if (e.op === "**" && cfg.id === "gleam") {
        note(ctx, "gleam/pow", "power emitted as float.power");
        return `float.power(${l}, ${r})`;
      }
      if (e.op === "**" && cfg.id === "purescript") return `(pow ${atomStr(e.left, cfg, ctx)} ${atomStr(e.right, cfg, ctx)})`;
      if (["&", "|", "^", "<<", ">>"].includes(e.op)) {
        const word: Record<string, Record<string, string>> = {
          elm: { "&": "Bitwise.and", "|": "Bitwise.or", "^": "Bitwise.xor", "<<": "Bitwise.shiftLeftBy", ">>": "Bitwise.shiftRightBy" },
          purescript: { "&": "and", "|": "or", "^": "xor", "<<": "shl", ">>": "shr" },
          gleam: { "&": "int.bitwise_and", "|": "int.bitwise_or", "^": "int.bitwise_exclusive_or", "<<": "int.bitwise_shift_left", ">>": "int.bitwise_shift_right" },
        };
        const fn = word[cfg.id]?.[e.op];
        if (fn) {
          note(ctx, `${cfg.id}/bitwise`, "bitwise operator emitted as function call");
          return cfg.juxtapose
            ? `(${fn} ${atomStr(e.left, cfg, ctx)} ${atomStr(e.right, cfg, ctx)})`
            : `${fn}(${l}, ${r})`;
        }
      }
      if (e.op === "/" && (lk === "int" || rk === "int") &&
          ["gleam", "reason", "rescript", "fsharp", "elm", "purescript"].includes(cfg.id)) {
        note(ctx, `${cfg.id}/float-div`, "float division of ints emitted with float conversion");
        const conv = (x: Expr, k: Kind) => k === "float" ? E(x, cfg, ctx)
          : neutralCall("float", [x], cfg, ctx) ?? E(x, cfg, ctx);
        const fl = conv(e.left, lk), fr = conv(e.right, rk);
        const divOp = cfg.id === "gleam" || cfg.id === "reason" || cfg.id === "rescript" ? "/." : "/";
        return `(${fl} ${divOp} ${fr})`;
      }
      const op = cfg.ops[e.op] ?? e.op;
      return `(${l} ${op} ${r})`;
    }
    case "unary": {
      if (e.op === "!") {
        if (isLisp(cfg)) return `(not ${self(e.expr)})`;
        if (cfg.id === "gleam" || cfg.id === "reason" || cfg.id === "rescript")
          return `(!${atomStr(e.expr, cfg, ctx)})`;
        return `(not ${atomStr(e.expr, cfg, ctx)})`;
      }
      if (e.op === "~") {
        note(ctx, `${cfg.id}/bitnot`, "bitwise not approximated");
        if (cfg.id === "common-lisp") return `(lognot ${self(e.expr)})`;
        if (cfg.id === "clojure") return `(bit-not ${self(e.expr)})`;
        return `(~~~${atomStr(e.expr, cfg, ctx)})`;
      }
      if (isLisp(cfg)) return `(- ${self(e.expr)})`;
      return `(-${atomStr(e.expr, cfg, ctx)})`;
    }
    case "call": {
      const flat = flatten(e.callee);
      if (flat) {
        const neutral = neutralCall(flat, e.args, cfg, ctx);
        if (neutral !== null) return neutral;
      }
      if (e.callee.kind === "name" && ctx.structs.has(e.callee.name)) {
        const fields = ctx.structs.get(e.callee.name)!;
        if (e.args.length === 1 && e.args[0]!.kind === "map")
          return self(e.args[0]!); // record literal form via map branch
        const values = new Map(fields.map((f, i) =>
          [f.name, e.args[i] ?? { kind: "null" } as Expr]));
        return recordLitStr(e.callee.name, fields, values, cfg, ctx);
      }
      if (e.callee.kind === "name" && ctx.variants.has(e.callee.name) && e.args.length) {
        note2(ctx, `${cfg.id}/adt-construct`,
          "variant constructor with payload has no declared payload in IR enum");
      }
      if (e.callee.kind === "member") {
        return memberCallStr(e.callee, e.args, cfg, ctx);
      }
      const callee = e.callee.kind === "name"
        ? (cfg.id === "erlang" && !ctx.renames.has(e.callee.name)
            ? snake(e.callee.name) : varNameE(e.callee.name, cfg, ctx))
        : self(e.callee);
      if (isLisp(cfg))
        return `(${callee}${e.args.length ? " " + e.args.map(self).join(" ") : ""})`;
      if (cfg.juxtapose) {
        if (!e.args.length)
          return cfg.id === "purescript" ? `(${callee} unit)` : `(${callee} ())`;
        return `(${callee} ${e.args.map((x) => atomStr(x, cfg, ctx)).join(" ")})`;
      }
      return `${callee}(${e.args.map(self).join(", ")})`;
    }
    case "member": {
      if (e.object.kind === "name" && ctx.enums.has(e.object.name))
        return variantE(e.name, cfg);
      return memberStr(e.object, e.name, cfg, ctx);
    }
    case "index": return indexStr(e.object, e.index, cfg, ctx);
    case "lambda": return lambdaStr(e, cfg, ctx);
    case "await":
      note2(ctx, `${cfg.id}/await`, "await is native-only in this subset");
      return self(e.expr);
    case "native":
      note2(ctx, `native/${e.lang}`, `native block cannot emit as ${cfg.id}`);
      return cfg.unit;
  }
}
function memberStr(obj: Expr, field: string, cfg: FullCfg, ctx: Ctx): string {
  const o = E(obj, cfg, ctx);
  switch (cfg.id) {
    case "fsharp": return `${atomStr(obj, cfg, ctx)}.${pascal(field)}`;
    case "elm": case "purescript": case "gleam": case "reason": case "rescript":
      return `${atomStr(obj, cfg, ctx)}.${camel(field)}`;
    case "erlang": {
      for (const [structName, fields] of ctx.structs)
        if (fields.some((f) => f.name === field))
          return `${o}#${snake(structName)}.${snake(field)}`;
      note(ctx, "erlang/member", "member access emitted as maps:get");
      return `maps:get(${snake(field)}, ${o})`;
    }
    case "clojure": return `(:${kebab(field)} ${o})`;
    default: {
      for (const [structName, fields] of ctx.structs)
        if (fields.some((f) => f.name === field))
          return `(${kebab(structName)}-${kebab(field)} ${o})`;
      if (cfg.id === "common-lisp") {
        note(ctx, "common-lisp/member", "member access emitted as slot-value");
        return `(slot-value ${o} '${kebab(field)})`;
      }
      note2(ctx, `${cfg.id}/member`, "member access without known record type is native-only");
      return o;
    }
  }
}
function memberCallStr(callee: Extract<Expr, { kind: "member" }>, args: Expr[],
  cfg: FullCfg, ctx: Ctx): string {
  const obj = callee.object;
  const rendered = args.map((x) => E(x, cfg, ctx));
  switch (cfg.id) {
    case "fsharp":
      return `${E(obj, cfg, ctx)}.${callee.name}(${rendered.join(", ")})`;
    case "erlang":
      if (obj.kind === "name")
        return `${snake(obj.name)}:${snake(callee.name)}(${rendered.join(", ")})`;
      note2(ctx, "erlang/method-call", "method call on value is native-only");
      return `${E(obj, cfg, ctx)}:${snake(callee.name)}(${rendered.join(", ")})`;
    case "reason": case "rescript":
      return `${E(obj, cfg, ctx)}.${camel(callee.name)}(${rendered.join(", ")})`;
    case "clojure":
      note2(ctx, "clojure/method-call", "Java method call is native-only");
      return `( .${camel(callee.name)} ${E(obj, cfg, ctx)}${rendered.length ? " " + rendered.join(" ") : ""})`;
    case "common-lisp": case "scheme": case "racket":
      note(ctx, `${cfg.id}/method-call`, "method call lowered to function call with object first");
      return `(${kebab(callee.name)} ${E(obj, cfg, ctx)}${rendered.length ? " " + rendered.join(" ") : ""})`;
    default: { // elm / purescript / gleam: qualified module call or method
      if (obj.kind === "name" && /^[A-Z]/.test(obj.name)) {
        const qualified = `${obj.name}.${camel(callee.name)}`;
        return cfg.juxtapose
          ? `(${qualified}${args.length ? " " + args.map((x) => atomStr(x, cfg, ctx)).join(" ") : " ()"})`
          : `${qualified}(${rendered.join(", ")})`;
      }
      note(ctx, `${cfg.id}/method-call`, "method call lowered to function call with object first");
      const fnName = camel(callee.name);
      return cfg.juxtapose
        ? `(${fnName} ${atomStr(obj, cfg, ctx)}${args.length ? " " + args.map((x) => atomStr(x, cfg, ctx)).join(" ") : ""})`
        : `${fnName}(${[E(obj, cfg, ctx), ...rendered].join(", ")})`;
    }
  }
}
function indexStr(obj: Expr, index: Expr, cfg: FullCfg, ctx: Ctx): string {
  const o = E(obj, cfg, ctx);
  const i = E(index, cfg, ctx);
  const isKey = index.kind === "string" || kindOf(obj, ctx) === "map";
  switch (cfg.id) {
    case "fsharp": return `${atomStr(obj, cfg, ctx)}.[${i}]`;
    case "elm":
      note(ctx, "elm/index", "index emitted as Array.get/Dict.get (option dropped)");
      return isKey ? `(Dict.get ${atomStr(index, cfg, ctx)} ${atomStr(obj, cfg, ctx)} |> Maybe.withDefault ${cfg.unit})`
        : `(Array.get ${atomStr(index, cfg, ctx)} ${atomStr(obj, cfg, ctx)} |> Maybe.withDefault ${cfg.unit})`;
    case "purescript":
      note(ctx, "purescript/index", "index emitted as !! / Map.lookup (option dropped)");
      return isKey ? `(Map.lookup ${atomStr(index, cfg, ctx)} ${atomStr(obj, cfg, ctx)})`
        : `(${atomStr(obj, cfg, ctx)} !! ${atomStr(index, cfg, ctx)})`;
    case "gleam":
      if (isKey) {
        note(ctx, "gleam/index", "map index emitted as dict.get (result dropped)");
        return `dict.get(${o}, ${i})`;
      }
      note2(ctx, "gleam/index", "list index is native-only in this subset");
      return `list_at(${o}, ${i})`;
    case "erlang":
      if (isKey) {
        const k = index.kind === "string" && /^[a-z][a-z0-9_]*$/.test(index.value)
          ? index.value : i;
        return `maps:get(${k}, ${o})`;
      }
      note(ctx, "erlang/index", "index emitted as lists:nth (1-based adjusted)");
      return `lists:nth((${i}) + 1, ${o})`;
    case "reason":
      if (isKey) {
        note(ctx, "reason/index", "map index emitted as Js.Dict.get (option dropped)");
        return `Js.Dict.get(${o}, ${i})`;
      }
      return `${o}[${i}]`;
    case "rescript":
      if (isKey) {
        note(ctx, "rescript/index", "map index emitted as Dict.get (option dropped)");
        return `Dict.get(${o}, ${i})`;
      }
      return `${o}[${i}]`;
    case "common-lisp":
      return isKey ? `(gethash ${i} ${o})` : `(nth ${i} ${o})`;
    case "scheme":
      if (isKey) { note(ctx, "scheme/index", "map index emitted as assoc"); return `(cdr (assoc ${i} ${o}))`; }
      return `(list-ref ${o} ${i})`;
    case "racket":
      return isKey ? `(hash-ref ${o} ${i})` : `(list-ref ${o} ${i})`;
    case "clojure":
      if (index.kind === "string" && /^[A-Za-z][A-Za-z0-9_-]*$/.test(index.value))
        return `(get ${o} :${kebab(index.value)})`;
      return `(nth ${o} ${i})`;
    default: return o;
  }
}

// ---- body emit ----
function emitBody(ss: Stmt[], cfg: FullCfg, ctx: Ctx): string {
  if (cfg.bodyMode === "lisp") return lispBody(ss, cfg, ctx).join("\n");
  if (cfg.bodyMode === "fold") return foldBody(ss, cfg, ctx);
  return linesBody(ss, cfg, ctx);
}
function branchBody(ss: Stmt[], cfg: FullCfg, ctx: Ctx): string {
  // snapshot mutable emit state per branch
  const renames = new Map(ctx.renames);
  const types = new Map(ctx.types);
  const out = emitBody(ss, cfg, ctx);
  ctx.renames = renames; ctx.types = types;
  return out;
}
function linesBody(ss: Stmt[], cfg: FullCfg, ctx: Ctx): string {
  if (!ss.length) return cfg.unit;
  const [s, ...rest] = ss as [Stmt, ...Stmt[]];
  const sep = cfg.lineSep;
  const joinRest = (line: string) =>
    rest.length ? `${line}${sep}${linesBody(rest, cfg, ctx)}` : `${line}${sep}${cfg.unit}`;
  switch (s.kind) {
    case "let": {
      ctx.types.set(s.name, s.type ? kindOfType(s.type)
        : s.init ? kindOf(s.init, ctx) : "unknown");
      const init = s.init ? E(s.init, cfg, ctx) : cfg.nullE;
      if (cfg.id === "erlang") ctx.renames.set(s.name, pascal(s.name));
      const line = cfg.id === "fsharp"
        ? `let ${ctx.refs.has(s.name) ? "mutable " : ""}${varNameE(s.name, cfg, ctx)}${s.type ? `: ${typeE(s.type, cfg, ctx)}` : ""} = ${init}`
        : cfg.id === "gleam"
          ? `let ${varNameE(s.name, cfg, ctx)}${s.type ? `: ${typeE(s.type, cfg, ctx)}` : ""} = ${init}`
          : cfg.id === "erlang"
            ? `${pascal(s.name)} = ${init}`
            : `let ${varNameE(s.name, cfg, ctx)}${s.type ? `: ${typeE(s.type, cfg, ctx)}` : ""} = ${ctx.refs.has(s.name) ? `ref(${init})` : init}${cfg.id === "reason" ? ";" : ""}`;
      return joinRest(line);
    }
    case "assign": {
      const value = s.op === "=" ? s.value
        : binE(s.op[0]!, s.target, s.value);
      const rendered = E(value, cfg, ctx);
      let line: string;
      if (s.target.kind === "name") {
        const targetName = s.target.name;
        if (cfg.id === "erlang") {
          const current = ctx.renames.get(targetName) ?? pascal(targetName);
          const next = /\d+$/.test(current)
            ? current.replace(/\d+$/, (m) => String(parseInt(m) + 1)) : current + "2";
          line = `${next} = ${rendered}`;
          ctx.renames.set(targetName, next);
          note(ctx, "erlang/assign", "assignment emitted as renamed variable (single assignment)");
        } else if (cfg.id === "fsharp" && ctx.refs.has(targetName)) {
          line = `${varNameE(targetName, cfg, ctx)} <- ${rendered}`;
        } else if ((cfg.id === "reason" || cfg.id === "rescript") && ctx.refs.has(targetName)) {
          line = `${varNameE(targetName, cfg, ctx)} := ${rendered}${cfg.id === "reason" ? ";" : ""}`;
        } else {
          note(ctx, `${cfg.id}/assign`, "assignment emitted as shadowing let");
          line = cfg.id === "gleam"
            ? `let ${varNameE(targetName, cfg, ctx)} = ${rendered}`
            : `let ${varNameE(targetName, cfg, ctx)} = ${rendered}${cfg.id === "reason" ? ";" : ""}`;
        }
      } else if (s.target.kind === "index") {
        line = assignIndexLine(s.target, rendered, cfg, ctx);
      } else if (s.target.kind === "member") {
        if (cfg.id === "fsharp")
          line = `${E(s.target, cfg, ctx)} <- ${rendered}`;
        else if (cfg.id === "reason" || cfg.id === "rescript")
          line = `${E(s.target, cfg, ctx)} = ${rendered}${cfg.id === "reason" ? ";" : ""}`;
        else {
          note2(ctx, `${cfg.id}/assign-member`, "member assignment is native-only");
          line = cfg.unit;
        }
      } else {
        note2(ctx, `${cfg.id}/assign-target`, "assignment target is native-only");
        line = cfg.unit;
      }
      return joinRest(line);
    }
    case "return": {
      if (rest.length) note(ctx, `${cfg.id}/unreachable`, "statements after return dropped");
      return s.value ? E(s.value, cfg, ctx) : cfg.unit;
    }
    case "expr":
      return rest.length
        ? `${E(s.expr, cfg, ctx)}${cfg.id === "reason" ? ";" : ""}${sep}${linesBody(rest, cfg, ctx)}`
        : E(s.expr, cfg, ctx);
    case "if": {
      const cond = E(s.cond, cfg, ctx);
      const thenB = branchBody([...s.then, ...rest], cfg, ctx);
      const elseB = branchBody([...(s.else ?? []), ...rest], cfg, ctx);
      switch (cfg.id) {
        case "fsharp":
          return `if ${cond} then\n${indent(thenB)}\nelse\n${indent(elseB)}`;
        case "gleam":
          return `case ${cond} {\n${indent(`True -> {\n${indent(thenB)}\n}\nFalse -> {\n${indent(elseB)}\n}`)}\n}`;
        case "erlang":
          return `case ${cond} of\n${indent(`true ->\n${indent(thenB)};\nfalse ->\n${indent(elseB)}`)}\nend`;
        case "reason":
          return `if (${cond}) {\n${indent(thenB)}\n} else {\n${indent(elseB)}\n}`;
        case "rescript":
          return `if ${cond} {\n${indent(thenB)}\n} else {\n${indent(elseB)}\n}`;
        default: return thenB;
      }
    }
    case "forEach": case "forRange": case "while": case "forC": {
      const line = loopLine(s, cfg, ctx);
      return joinRest(line);
    }
    case "break": case "continue":
      note2(ctx, `${cfg.id}/${s.kind}`, `no ${s.kind} in this dialect subset`);
      return joinRest(cfg.unit);
    case "comment": {
      const prefix = cfg.id === "erlang" ? "%" : "//";
      return rest.length ? `${prefix} ${s.text}\n${linesBody(rest, cfg, ctx)}`
        : `${prefix} ${s.text}${sep}${cfg.unit}`;
    }
    case "native":
      note2(ctx, `native/${s.lang}`, `native block cannot emit as ${cfg.id}`);
      return joinRest(cfg.unit);
  }
}
function assignIndexLine(target: Extract<Expr, { kind: "index" }>, rendered: string,
  cfg: FullCfg, ctx: Ctx): string {
  const obj = E(target.object, cfg, ctx);
  const key = E(target.index, cfg, ctx);
  switch (cfg.id) {
    case "fsharp": return `${atomStr(target.object, cfg, ctx)}.[${key}] <- ${rendered}`;
    case "reason": return `${obj}[${key}] = ${rendered};`;
    case "rescript": return `${obj}[${key}] = ${rendered}`;
    case "erlang":
      note(ctx, "erlang/assign-index", "index assignment emitted as maps:put rebinding");
      return `${obj} = maps:put(${key}, ${rendered}, ${obj})`;
    default:
      note2(ctx, `${cfg.id}/assign-index`, "index assignment is native-only in this subset");
      return cfg.unit;
  }
}
function assignsOuter(ss: Stmt[], loopVar?: string): boolean {
  const lets = letNamesOf(ss);
  let found = false;
  const walk = (xs: Stmt[]) => {
    for (const s of xs) {
      if (s.kind === "assign" && s.target.kind === "name" &&
          s.target.name !== loopVar && !lets.has(s.target.name)) found = true;
      if (s.kind === "if") { walk(s.then); walk(s.else ?? []); }
      if (s.kind === "while" || s.kind === "forEach" || s.kind === "forRange")
        walk(s.body);
    }
  };
  walk(ss);
  return found;
}
function loopLine(s: Stmt, cfg: FullCfg, ctx: Ctx): string {
  const savedTypes = new Map(ctx.types);
  let out: string;
  if (s.kind === "while") {
    const cond = E(s.cond, cfg, ctx);
    const body = branchBody(s.body, cfg, ctx);
    switch (cfg.id) {
      case "fsharp": out = `while ${cond} do\n${indent(body)}`; break;
      case "reason": out = `while (${cond}) {\n${indent(body)}\n}`; break;
      case "rescript": out = `while ${cond} {\n${indent(body)}\n}`; break;
      default:
        note2(ctx, `${cfg.id}/while`, "while loop has no direct form; recursion required");
        out = cfg.unit;
    }
  } else if (s.kind === "forEach" || s.kind === "forRange") {
    if (assignsOuter(s.body, s.name) &&
        ["gleam", "erlang"].includes(cfg.id))
      note(ctx, `${cfg.id}/assign-closure`,
        "assignment inside for-each closure does not propagate to the outer binding");
    const varName = varNameE(s.name, cfg, ctx);
    ctx.types.set(s.name, s.kind === "forRange" ? "int" : "unknown");
    const body = branchBody(
      s.body.filter((x) => x.kind !== "return"), cfg, ctx);
    const iter = s.kind === "forEach" ? E(s.iter, cfg, ctx)
      : neutralCall("range", [s.from, s.inclusive
          ? binE("+", s.to, intE(1)) : s.to], cfg, ctx)!;
    switch (cfg.id) {
      case "fsharp":
        out = s.kind === "forRange"
          ? `for ${varName} in ${E(s.from, cfg, ctx)} .. ${s.inclusive ? E(s.to, cfg, ctx) : E(binE("-", s.to, intE(1)), cfg, ctx)} do\n${indent(body)}`
          : `for ${varName} in ${iter} do\n${indent(body)}`;
        break;
      case "gleam":
        out = `list.each(${iter}, fn(${varName}) {\n${indent(body)}\n})`;
        break;
      case "erlang":
        out = `lists:foreach(fun(${pascal(s.name)}) ->\n${indent(body)}\nend, ${iter})`;
        break;
      case "reason":
        out = s.kind === "forRange"
          ? `for (${varName} in ${E(s.from, cfg, ctx)} to ${s.inclusive ? E(s.to, cfg, ctx) : E(binE("-", s.to, intE(1)), cfg, ctx)}) {\n${indent(body)}\n}`
          : `Array.iter(${varName} => {\n${indent(body)}\n}, ${iter});`;
        break;
      case "rescript":
        out = s.kind === "forRange"
          ? `for ${varName} in ${E(s.from, cfg, ctx)} to ${s.inclusive ? E(s.to, cfg, ctx) : E(binE("-", s.to, intE(1)), cfg, ctx)} {\n${indent(body)}\n}`
          : `Array.forEach(${iter}, ${varName} => {\n${indent(body)}\n})`;
        break;
      default: out = cfg.unit;
    }
  } else if (s.kind === "forC") {
    note2(ctx, `${cfg.id}/for-c`, "C-style for loop is native-only in this subset");
    out = cfg.unit;
  } else out = cfg.unit;
  ctx.types = savedTypes;
  return out;
}

/** Elm/PureScript expression folding. */
function foldBody(ss: Stmt[], cfg: FullCfg, ctx: Ctx): string {
  if (!ss.length) return cfg.unit;
  const [s, ...rest] = ss as [Stmt, ...Stmt[]];
  switch (s.kind) {
    case "let": {
      ctx.types.set(s.name, s.type ? kindOfType(s.type)
        : s.init ? kindOf(s.init, ctx) : "unknown");
      const init = s.init ? E(s.init, cfg, ctx) : cfg.nullE;
      return `let\n${indent(`${varNameE(s.name, cfg, ctx)} = ${init}`)}\nin\n${indent(foldBody(rest, cfg, ctx))}`;
    }
    case "assign": {
      const value = s.op === "=" ? s.value : binE(s.op[0]!, s.target, s.value);
      if (s.target.kind !== "name") {
        note2(ctx, `${cfg.id}/assign-target`, "assignment target is native-only");
        return foldBody(rest, cfg, ctx);
      }
      note(ctx, `${cfg.id}/assign`, "assignment emitted as shadowing let");
      return `let\n${indent(`${varNameE(s.target.name, cfg, ctx)} = ${E(value, cfg, ctx)}`)}\nin\n${indent(foldBody(rest, cfg, ctx))}`;
    }
    case "return":
      if (rest.length) note(ctx, `${cfg.id}/unreachable`, "statements after return dropped");
      return s.value ? E(s.value, cfg, ctx) : cfg.unit;
    case "expr":
      note(ctx, `${cfg.id}/expr-stmt`, "expression statement bound to _ in let");
      return `let\n${indent(`_ = ${E(s.expr, cfg, ctx)}`)}\nin\n${indent(foldBody(rest, cfg, ctx))}`;
    case "if": {
      const cond = E(s.cond, cfg, ctx);
      const thenB = branchBody([...s.then, ...rest], cfg, ctx);
      const elseB = branchBody([...(s.else ?? []), ...rest], cfg, ctx);
      if (!s.else) note(ctx, `${cfg.id}/if-no-else`, "if without else emitted with unit else branch");
      return `if ${cond} then\n${indent(thenB)}\nelse\n${indent(elseB)}`;
    }
    case "forEach": case "forRange": {
      const iter = s.kind === "forEach" ? s.iter
        : callN("range", [s.from, s.inclusive ? binE("+", s.to, intE(1)) : s.to]);
      note(ctx, `${cfg.id}/foreach`, "for-each emitted as List.map/for_ with result discarded");
      if (assignsOuter(s.body, s.name))
        note(ctx, `${cfg.id}/assign-closure`,
          "assignment inside for-each closure does not propagate to the outer binding");
      const lambda: Expr = { kind: "lambda", params: [{ name: s.name }],
        body: s.body.filter((x) => x.kind !== "return") };
      const each = cfg.id === "purescript"
        ? `(for_ ${atomStr(iter, cfg, ctx)} ${atomStr(lambda, cfg, ctx)})`
        : `(List.map ${atomStr(lambda, cfg, ctx)} ${atomStr(iter, cfg, ctx)})`;
      return `let\n${indent(`_ = ${each}`)}\nin\n${indent(foldBody(rest, cfg, ctx))}`;
    }
    case "while": case "forC":
      note2(ctx, `${cfg.id}/while`, "while loop has no direct form; recursion required");
      return foldBody(rest, cfg, ctx);
    case "break": case "continue":
      note2(ctx, `${cfg.id}/${s.kind}`, `no ${s.kind} in this dialect`);
      return foldBody(rest, cfg, ctx);
    case "comment":
      return foldBody(rest, cfg, ctx);
    case "native":
      note2(ctx, `native/${s.lang}`, `native block cannot emit as ${cfg.id}`);
      return foldBody(rest, cfg, ctx);
  }
}

/** Lisp body: list of forms; let/if wrap the rest. */
function lispBody(ss: Stmt[], cfg: FullCfg, ctx: Ctx): string[] {
  if (!ss.length) return [cfg.unit];
  const [s, ...rest] = ss as [Stmt, ...Stmt[]];
  const seq = (forms: string[]) => forms.length === 1 ? forms[0]!
    : `(${cfg.id === "clojure" ? "do" : cfg.id === "common-lisp" ? "progn" : "begin"} ${forms.join(" ")})`;
  switch (s.kind) {
    case "let": {
      ctx.types.set(s.name, s.type ? kindOfType(s.type)
        : s.init ? kindOf(s.init, ctx) : "unknown");
      const init = s.init ? E(s.init, cfg, ctx) : cfg.nullE;
      const body = lispBody(rest, cfg, ctx).join("\n");
      const n = varNameE(s.name, cfg, ctx);
      return [cfg.id === "clojure"
        ? `(let [${n} ${init}]\n${indent(body)})`
        : `(let ((${n} ${init}))\n${indent(body)})`];
    }
    case "assign": {
      const value = s.op === "=" ? s.value : binE(s.op[0]!, s.target, s.value);
      const rendered = E(value, cfg, ctx);
      if (cfg.id === "clojure") {
        if (s.target.kind !== "name") {
          note2(ctx, "clojure/assign-target", "assignment target is native-only (atoms are effects)");
          return lispBody(rest, cfg, ctx);
        }
        note(ctx, "clojure/assign", "assignment emitted as shadowing let");
        const body = lispBody(rest, cfg, ctx).join("\n");
        return [`(let [${varNameE(s.target.name, cfg, ctx)} ${rendered}]\n${indent(body)})`];
      }
      const target = s.target.kind === "name"
        ? varNameE(s.target.name, cfg, ctx) : E(s.target, cfg, ctx);
      const kwd = cfg.id === "common-lisp" ? "setf" : "set!";
      return rest.length ? [`(${kwd} ${target} ${rendered})`, ...lispBody(rest, cfg, ctx)]
        : [`(${kwd} ${target} ${rendered})`];
    }
    case "return":
      if (rest.length) note(ctx, `${cfg.id}/unreachable`, "statements after return dropped");
      return [s.value ? E(s.value, cfg, ctx) : cfg.unit];
    case "expr":
      return rest.length ? [E(s.expr, cfg, ctx), ...lispBody(rest, cfg, ctx)]
        : [E(s.expr, cfg, ctx)];
    case "if": {
      const cond = E(s.cond, cfg, ctx);
      const thenB = seq(branchBody([...s.then, ...rest], cfg, ctx).split("\n"));
      const elseB = seq(branchBody([...(s.else ?? []), ...rest], cfg, ctx).split("\n"));
      return [`(if ${cond}\n${indent(thenB)}\n${indent(elseB)})`];
    }
    case "forEach": case "forRange": {
      const varName = varNameE(s.name, cfg, ctx);
      const bodyForms = lispBody(s.body.filter((x) => x.kind !== "return"), cfg, ctx);
      const body = bodyForms.join("\n");
      let form: string;
      if (s.kind === "forRange") {
        const from = E(s.from, cfg, ctx);
        const to = s.inclusive ? E(binE("+", s.to, intE(1)), cfg, ctx) : E(s.to, cfg, ctx);
        switch (cfg.id) {
          case "common-lisp":
            form = `(loop for ${varName} from ${from} below ${to} do\n${indent(body)})`; break;
          case "clojure":
            form = `(doseq [${varName} (range ${from} ${to})]\n${indent(body)})`; break;
          case "racket":
            form = `(for ([${varName} (in-range ${from} ${to})])\n${indent(body)})`; break;
          default:
            form = `(for-each (lambda (${varName})\n${indent(body)}) (iota (- ${to} ${from}) ${from}))`;
            note(ctx, "scheme/foreach", "for-range emitted as for-each over iota");
        }
      } else {
        const iter = E(s.iter, cfg, ctx);
        switch (cfg.id) {
          case "common-lisp": form = `(dolist (${varName} ${iter})\n${indent(body)})`; break;
          case "clojure": form = `(doseq [${varName} ${iter}]\n${indent(body)})`; break;
          case "racket": form = `(for ([${varName} ${iter}])\n${indent(body)})`; break;
          default: form = `(for-each (lambda (${varName})\n${indent(body)}) ${iter})`;
        }
      }
      return rest.length ? [form, ...lispBody(rest, cfg, ctx)] : [form];
    }
    case "while": {
      const cond = E(s.cond, cfg, ctx);
      const body = lispBody(s.body.filter((x) => x.kind !== "return"), cfg, ctx).join("\n");
      if (cfg.id === "common-lisp")
        return rest.length ? [`(loop while ${cond} do\n${indent(body)})`, ...lispBody(rest, cfg, ctx)]
          : [`(loop while ${cond} do\n${indent(body)})`];
      if (cfg.id === "clojure") {
        if (assignsOuter(s.body))
          note2(ctx, "clojure/while-assign",
            "while loop assigning to outer binding needs loop/recur or atom (effect)");
        return rest.length ? [`(while ${cond}\n${indent(body)})`, ...lispBody(rest, cfg, ctx)]
          : [`(while ${cond}\n${indent(body)})`];
      }
      note2(ctx, `${cfg.id}/while`, "while loop has no direct form; named let/recursion required");
      return lispBody(rest, cfg, ctx);
    }
    case "forC":
      note2(ctx, `${cfg.id}/for-c`, "C-style for loop is native-only in this subset");
      return lispBody(rest, cfg, ctx);
    case "break": case "continue":
      note2(ctx, `${cfg.id}/${s.kind}`, `no ${s.kind} in this dialect subset`);
      return lispBody(rest, cfg, ctx);
    case "comment":
      return [`; ${s.text}`, ...lispBody(rest, cfg, ctx)];
    case "native":
      note2(ctx, `native/${s.lang}`, `native block cannot emit as ${cfg.id}`);
      return lispBody(rest, cfg, ctx);
  }
}

// ---- declaration emit ----
function letNamesOf(ss: Stmt[]): Set<string> {
  const out = new Set<string>();
  const walk = (xs: Stmt[]) => {
    for (const s of xs) {
      if (s.kind === "let") out.add(s.name);
      if (s.kind === "if") { walk(s.then); walk(s.else ?? []); }
      if (s.kind === "while" || s.kind === "forEach" || s.kind === "forRange" ||
          s.kind === "forC") walk(s.body);
    }
  };
  walk(ss);
  return out;
}
function prepareFn(ctx: Ctx, params: Param[], body: Stmt[]) {
  ctx.types = new Map(params.map((x) => [x.name, kindOfType(x.type)]));
  ctx.renames = new Map(params.map((x) => [x.name, pascal(x.name)]));
  const assigned = assignedNames(body);
  const lets = letNamesOf(body);
  ctx.refs = new Set([...assigned].filter((n) =>
    lets.has(n) || params.some((x) => x.name === n)));
  return { assignedParams: params.filter((x) => assigned.has(x.name)) };
}
const isEffectful = (ss: Stmt[]): boolean => ss.some((s) =>
  s.kind === "expr" || s.kind === "forEach" || s.kind === "forRange" ||
  s.kind === "while" ||
  (s.kind === "if" && (isEffectful(s.then) || isEffectful(s.else ?? []))) ||
  JSON.stringify(s).includes('"print"') || JSON.stringify(s).includes('"input"'));

/** PureScript do-block lines. */
function psDoBody(ss: Stmt[], cfg: FullCfg, ctx: Ctx, ret?: Type): string {
  if (!ss.length) return "pure unit";
  const [s, ...rest] = ss as [Stmt, ...Stmt[]];
  const join = (line: string) => rest.length
    ? `${line}\n${psDoBody(rest, cfg, ctx, ret)}` : line;
  switch (s.kind) {
    case "let":
      ctx.types.set(s.name, s.init ? kindOf(s.init, ctx) : "unknown");
      return join(`let ${camel(s.name)} = ${s.init ? E(s.init, cfg, ctx) : cfg.nullE}`);
    case "assign":
      note(ctx, "purescript/assign", "assignment emitted as shadowing let");
      return join(`let ${s.target.kind === "name" ? camel(s.target.name) : "_"} = ${
        E(s.op === "=" ? s.value : binE(s.op[0]!, s.target, s.value), cfg, ctx)}`);
    case "return":
      if (!s.value || ret?.kind === "void") return s.value ? E(s.value, cfg, ctx) : "pure unit";
      return `pure ${atomStr(s.value, cfg, ctx)}`;
    case "expr":
      return join(E(s.expr, cfg, ctx));
    case "if": {
      const thenB = branchBody([...s.then, ...rest], cfg, ctx);
      const elseB = branchBody([...(s.else ?? []), ...rest], cfg, ctx);
      return `if ${E(s.cond, cfg, ctx)} then do\n${indent(thenB)}\nelse do\n${indent(elseB)}`;
    }
    case "forEach": case "forRange": {
      const iter = s.kind === "forEach" ? s.iter
        : callN("range", [s.from, s.inclusive ? binE("+", s.to, intE(1)) : s.to]);
      const lambda: Expr = { kind: "lambda", params: [{ name: s.name }],
        body: s.body.filter((x) => x.kind !== "return") };
      return join(`for_ ${atomStr(iter, cfg, ctx)} ${atomStr(lambda, cfg, ctx)}`);
    }
    case "while": case "forC":
      note2(ctx, "purescript/while", "while loop has no direct form; recursion required");
      return psDoBody(rest, cfg, ctx, ret);
    case "break": case "continue":
      note2(ctx, `purescript/${s.kind}`, `no ${s.kind} in PureScript do-blocks`);
      return psDoBody(rest, cfg, ctx, ret);
    case "comment":
      return join(`-- ${s.text}`);
    case "native":
      note2(ctx, `native/${s.lang}`, "native block cannot emit as purescript");
      return psDoBody(rest, cfg, ctx, ret);
  }
}

function emitFn(d: Extract<Decl, { kind: "fn" }>, cfg: FullCfg, ctx: Ctx): string {
  const { assignedParams } = prepareFn(ctx, d.params, d.body);
  if (d.async) {
    if (cfg.id === "fsharp" || cfg.id === "purescript")
      note2(ctx, `${cfg.id}/async`, "async function (effect) is native-only");
    else note(ctx, `${cfg.id}/async`, "async marker dropped");
  }
  if (d.params.some((x) => x.default))
    note(ctx, `${cfg.id}/default-param`, "parameter defaults dropped");
  const isMain = d.name === "_main" || d.name === "main";
  const bodyStmts = isMain
    ? d.body.map((s) => s.kind === "return" && s.value
        ? { kind: "expr", expr: s.value } as Stmt : s)
        .filter((s) => !(s.kind === "return" && !s.value))
    : d.body;
  if (cfg.id === "purescript" && !isMain && isEffectful(bodyStmts) &&
      d.ret && d.ret.kind !== "void")
    note(ctx, "purescript/effectful-fn",
      "effectful function emitted as do-block; declared return type needs Effect");
  let body = cfg.id === "purescript" && (isMain || isEffectful(bodyStmts))
    ? psDoBody(bodyStmts, cfg, ctx, isMain ? T.void : d.ret)
    : emitBody(bodyStmts, cfg, ctx);
  // assigned params need a mutable/ref shadow first
  if (assignedParams.length && (cfg.id === "fsharp" || cfg.id === "reason" ||
      cfg.id === "rescript")) {
    const wraps = assignedParams.map((x) => cfg.id === "fsharp"
      ? `let mutable ${camel(x.name)} = ${camel(x.name)}`
      : `let ${camel(x.name)} = ref(${camel(x.name)})${cfg.id === "reason" ? ";" : ""}`);
    body = [...wraps, body].join(cfg.lineSep || "\n");
  }
  const params = d.params.map((x) => varNameE(x.name, cfg, ctx));
  const annotated = d.params.map((x) => {
    const n = varNameE(x.name, cfg, ctx);
    if (!x.type) return n;
    if (cfg.id === "fsharp") return `(${n}: ${typeE(x.type, cfg, ctx)})`;
    if (cfg.id === "reason" || cfg.id === "rescript")
      return `${n}: ${typeE(x.type, cfg, ctx)}`;
    if (cfg.id === "gleam") return `${n}: ${typeE(x.type, cfg, ctx)}`;
    return n;
  });
  const fname = cfg.id === "erlang" ? snake(d.name) : varNameE(d.name, cfg, ctx);
  switch (cfg.id) {
    case "fsharp":
      if (isMain) return `[<EntryPoint>]\nlet main _ =\n${indent(body, 2)}\n    0`;
      return `let ${fname}${params.length ? " " + annotated.join(" ") : " ()"}${
        d.ret ? ` : ${typeE(d.ret, cfg, ctx)}` : ""} =\n${indent(body, 2)}`;
    case "elm": {
      if (isMain) {
        note(ctx, "elm/main", "main emitted as plain value; Elm entry needs Program/Html");
        return `main =\n${indent(body, 2)}`;
      }
      const sig = d.ret || d.params.some((x) => x.type)
        ? `${fname} : ${[...d.params.map((x) => typeE(x.type, cfg, ctx)),
            typeE(d.ret, cfg, ctx)].join(" -> ")}\n` : "";
      return `${sig}${fname}${params.length ? " " + params.join(" ") : ""} =\n${indent(body, 2)}`;
    }
    case "purescript": {
      if (isMain) return `main :: Effect Unit\nmain = do\n${indent(body, 2)}`;
      const sig = d.ret || d.params.some((x) => x.type)
        ? `${fname} :: ${[...d.params.map((x) => typeE(x.type, cfg, ctx)),
            typeE(d.ret, cfg, ctx)].join(" -> ")}\n` : "";
      const doKw = isEffectful(bodyStmts) ? "do\n" : "";
      return `${sig}${fname}${params.length ? " " + params.join(" ") : ""} = ${doKw}${indent(body, 2)}`;
    }
    case "gleam":
      if (isMain) return `pub fn main() {\n${indent(body)}\n}`;
      return `pub fn ${fname}(${annotated.join(", ")})${d.ret ? ` -> ${typeE(d.ret, cfg, ctx)}` : ""} {\n${indent(body)}\n}`;
    case "erlang": {
      if (isMain) return `main() ->\n${indent(body, 2)}.`;
      const spec = d.ret || d.params.some((x) => x.type)
        ? `-spec ${fname}(${d.params.map((x) => typeE(x.type, cfg, ctx)).join(", ")}) -> ${typeE(d.ret, cfg, ctx)}.\n`
        : "";
      return `${spec}${fname}(${params.join(", ")}) ->\n${indent(body, 2)}.`;
    }
    case "reason": case "rescript": {
      if (isMain) return body;
      const semi = cfg.id === "reason" ? ";" : "";
      const retAnn = d.ret ? `: ${typeE(d.ret, cfg, ctx)}` : "";
      if (!body.includes("\n"))
        return `let ${fname} = (${annotated.join(", ")})${retAnn} => ${body}${semi}`;
      return `let ${fname} = (${annotated.join(", ")})${retAnn} => {\n${indent(body)}\n}${semi}`;
    }
    case "common-lisp":
      if (isMain) return body;
      return `(defun ${fname} (${params.join(" ")})\n${indent(body)})`;
    case "scheme": case "racket":
      if (isMain) return body;
      return `(define (${fname}${params.length ? " " + params.join(" ") : ""})\n${indent(body)})`;
    case "clojure":
      if (isMain) return `(defn -main [& _args]\n${indent(body)})`;
      return `(defn ${fname} [${params.join(" ")}]\n${indent(body)})`;
    default: return body;
  }
}

function emitDecl(d: Decl, cfg: FullCfg, ctx: Ctx): string {
  const id = cfg.id;
  switch (d.kind) {
    case "fn": return emitFn(d, cfg, ctx);
    case "struct": {
      const fields = d.fields;
      const ftype = (f: { name: string; type?: Type }) => {
        if (!f.type && !isLisp(cfg) && id !== "erlang")
          note(ctx, `${id}/field-type`, "untyped fields share one type variable");
        return typeE(f.type, cfg, ctx);
      };
      switch (id) {
        case "fsharp":
          return `type ${d.name} = { ${fields.map((f) => `${pascal(f.name)}: ${ftype(f)}`).join("; ")} }`;
        case "elm":
          return `type alias ${d.name} = { ${fields.map((f) => `${camel(f.name)} : ${ftype(f)}`).join(", ")} }`;
        case "purescript":
          return `type ${d.name} = { ${fields.map((f) => `${camel(f.name)} :: ${ftype(f)}`).join(", ")} }`;
        case "gleam":
          return `pub type ${d.name} {\n  ${d.name}(${fields.map((f) => `${snake(f.name)}: ${ftype(f)}`).join(", ")})\n}`;
        case "erlang":
          return `-record(${snake(d.name)}, {${fields.map((f) =>
            f.type ? `${snake(f.name)} :: ${typeE(f.type, cfg, ctx)}` : snake(f.name)).join(", ")}}).`;
        case "reason":
          return `type ${camel(d.name)} = {${fields.map((f) => `${camel(f.name)}: ${ftype(f)}`).join(", ")}};`;
        case "rescript":
          return `type ${camel(d.name)} = {${fields.map((f) => `${camel(f.name)}: ${ftype(f)}`).join(", ")}}`;
        case "common-lisp":
          return `(defstruct ${kebab(d.name)} ${fields.map((f) => kebab(f.name)).join(" ")})`;
        case "scheme":
          return `(define-record-type ${kebab(d.name)}\n  (make-${kebab(d.name)} ${fields.map((f) => kebab(f.name)).join(" ")})\n  ${kebab(d.name)}?\n${fields.map((f) =>
            `  (${kebab(f.name)} ${kebab(d.name)}-${kebab(f.name)})`).join("\n")})`;
        case "racket":
          return `(struct ${kebab(d.name)} (${fields.map((f) => kebab(f.name)).join(" ")}) #:transparent)`;
        case "clojure":
          return `(defrecord ${d.name} [${fields.map((f) => kebab(f.name)).join(" ")}])`;
        default: return "";
      }
    }
    case "enum": {
      switch (id) {
        case "fsharp": case "elm":
          return `type ${d.name} = ${d.variants.map(pascal).join(" | ")}`;
        case "purescript":
          return `data ${d.name} = ${d.variants.map(pascal).join(" | ")}`;
        case "gleam":
          return `pub type ${d.name} {\n${d.variants.map((v) => `  ${pascal(v)}`).join("\n")}\n}`;
        case "erlang":
          return `-type ${snake(d.name)}() :: ${d.variants.map(snake).join(" | ")}.`;
        case "reason":
          return `type ${camel(d.name)} = ${d.variants.map(pascal).join(" | ")};`;
        case "rescript":
          return `type ${camel(d.name)} = ${d.variants.map(pascal).join(" | ")}`;
        case "common-lisp":
          return `(deftype ${kebab(d.name)} () '(member ${d.variants.map(kebab).join(" ")}))`;
        case "clojure":
          note(ctx, "clojure/enum", "enum emitted as keyword constants");
          return d.variants.map((v) => `(def ${kebab(v)} :${kebab(v)})`).join("\n");
        default:
          note(ctx, `${id}/enum`, "enum emitted as symbol constants");
          return d.variants.map((v) => `(define ${kebab(v)} '${kebab(v)})`).join("\n");
      }
    }
    case "alias": {
      switch (id) {
        case "fsharp": return `type ${d.name} = ${typeE(d.type, cfg, ctx)}`;
        case "elm": return `type alias ${d.name} = ${typeE(d.type, cfg, ctx)}`;
        case "purescript": return `type ${d.name} = ${typeE(d.type, cfg, ctx)}`;
        case "gleam": return `pub type ${d.name} =\n  ${typeE(d.type, cfg, ctx)}`;
        case "erlang": return `-type ${snake(d.name)}() :: ${typeE(d.type, cfg, ctx)}.`;
        case "reason": return `type ${camel(d.name)} = ${typeE(d.type, cfg, ctx)};`;
        case "rescript": return `type ${camel(d.name)} = ${typeE(d.type, cfg, ctx)}`;
        default:
          note(ctx, `${id}/alias`, "type alias dropped; dialect is dynamically typed here");
          return `; type ${d.name}`;
      }
    }
    case "const": {
      ctx.types.set(d.name, kindOfType(d.type));
      const value = E(d.value, cfg, ctx);
      const cname = varNameE(d.name, cfg, ctx);
      switch (id) {
        case "fsharp":
          return `let ${cname}${d.type ? `: ${typeE(d.type, cfg, ctx)}` : ""} = ${value}`;
        case "elm":
          return `${d.type ? `${cname} : ${typeE(d.type, cfg, ctx)}\n` : ""}${cname} = ${value}`;
        case "purescript":
          return `${d.type ? `${cname} :: ${typeE(d.type, cfg, ctx)}\n` : ""}${cname} = ${value}`;
        case "gleam":
          if (d.value.kind === "call")
            note(ctx, "gleam/const-expr", "const with computed value may not be a Gleam constant");
          return `pub const ${cname}${d.type ? `: ${typeE(d.type, cfg, ctx)}` : ""} = ${value}`;
        case "erlang":
          note(ctx, "erlang/const", "const emitted as zero-arity function");
          return `${snake(d.name)}() -> ${value}.`;
        case "reason":
          return `let ${cname}${d.type ? `: ${typeE(d.type, cfg, ctx)}` : ""} = ${value};`;
        case "rescript":
          return `let ${cname}${d.type ? `: ${typeE(d.type, cfg, ctx)}` : ""} = ${value}`;
        case "common-lisp":
          return isUpperName(d.name)
            ? `(defconstant +${kebab(d.name)}+ ${value})`
            : `(defparameter *${kebab(d.name)}* ${value})`;
        case "scheme": case "racket":
          return `(define ${kebab(d.name)} ${value})`;
        case "clojure":
          return `(def ${kebab(d.name)} ${value})`;
        default: return value;
      }
    }
    case "import": {
      const srcName = d.source;
      const pascalPath = /^[A-Z][\w.]*$/.test(srcName);
      switch (id) {
        case "fsharp":
          if (pascalPath) return `open ${srcName}`;
          note(ctx, "fsharp/import", `import ${srcName} has no F# namespace form; comment only`);
          return `// import ${srcName}`;
        case "elm":
          if (pascalPath)
            return `import ${srcName}${d.alias ? ` as ${d.alias}` : ""}${d.names?.length ? ` exposing (${d.names.join(", ")})` : ""}`;
          note(ctx, "elm/import", `import ${srcName} has no Elm module form; comment only`);
          return `-- import ${srcName}`;
        case "purescript":
          if (pascalPath)
            return `import ${srcName}${d.names?.length ? ` (${d.names.join(", ")})` : ""}${d.alias ? ` as ${d.alias}` : ""}`;
          note(ctx, "purescript/import", `import ${srcName} has no PureScript module form; comment only`);
          return `-- import ${srcName}`;
        case "gleam": {
          const path = srcName.split(/[./]/).map(snake).join("/");
          return `import ${path}${d.names?.length ? `.{${d.names.map(snake).join(", ")}}` : ""}${d.alias ? ` as ${snake(d.alias)}` : ""}`;
        }
        case "erlang":
          if (d.names?.length) {
            note(ctx, "erlang/import", "imported function arities guessed as 1");
            return `-import(${snake(srcName.split(".").pop()!)}, [${d.names.map((n) => `${snake(n)}/1`).join(", ")}]).`;
          }
          note(ctx, "erlang/import", `import ${srcName} without names; comment only`);
          return `% import ${srcName}`;
        case "reason": case "rescript": {
          const mod = pascal(srcName.split(/[./]/).pop()!);
          if (!pascalPath)
            note(ctx, `${id}/import`, `import ${srcName} approximated as open ${mod}`);
          return `open ${mod}${id === "reason" ? ";" : ""}`;
        }
        case "common-lisp":
          note(ctx, "common-lisp/import", `import ${srcName} approximated as require`);
          return `(require :${kebab(srcName.split(/[./]/).pop()!)})`;
        case "scheme":
          return `(import (${srcName.split(".").join(" ")}))`;
        case "racket":
          return `(require ${kebab(srcName.split(/[./]/).pop()!)})`;
        case "clojure":
          return `(require '[${srcName}${d.alias ? ` :as ${d.alias}` : ""}])`;
        default: return "";
      }
    }
    case "comment": {
      const prefix = id === "erlang" ? "%"
        : isLisp(cfg) ? ";"
        : id === "elm" || id === "purescript" ? "--" : "//";
      return `${prefix} ${d.text}`;
    }
    case "native":
      note2(ctx, `native/${d.lang}`, `native block cannot emit as ${id}`);
      return emitDecl({ kind: "comment", text: `slop T2 native ${d.lang}: ${d.source}` }, cfg, ctx);
  }
}

function emitModule(module: Module, cfg: FullCfg) {
  const losses = new Losses();
  const ctx = newCtx(losses, module);
  const parts: { text: string; header?: boolean }[] = [];
  const modName = module.name && /^[A-Za-z][\w.]*$/.test(module.name)
    ? module.name : undefined;
  switch (cfg.id) {
    case "fsharp":
      if (modName) parts.push({ text: `module ${pascal(modName)}`, header: true });
      break;
    case "elm":
      parts.push({ text: `module ${modName ? pascal(modName) : "Main"} exposing (..)`, header: true });
      break;
    case "purescript":
      parts.push({ text: `module ${modName ? pascal(modName) : "Main"} where`, header: true });
      break;
    case "erlang": {
      parts.push({ text: `-module(${modName ? snake(modName) : "main"}).`, header: true });
      const exports = module.decls.filter((d) => d.kind === "fn")
        .map((d) => {
          const fn = d as Extract<Decl, { kind: "fn" }>;
          return fn.name === "_main" || fn.name === "main"
            ? "main/0" : `${snake(fn.name)}/${fn.params.length}`;
        });
      const constExports = module.decls.filter((d) => d.kind === "const")
        .map((d) => `${snake((d as Extract<Decl, { kind: "const" }>).name)}/0`);
      const all = [...new Set([...exports, ...constExports])];
      if (all.length) parts.push({ text: `-export([${all.join(", ")}]).`, header: true });
      break;
    }
    case "racket":
      parts.push({ text: "#lang racket", header: true });
      break;
    case "clojure":
      parts.push({ text: `(ns ${modName ? kebab(modName) : "main"})`, header: true });
      break;
    case "common-lisp":
      if (modName) {
        parts.push({ text: `(defpackage :${kebab(modName)}\n  (:use :cl))`, header: true });
        parts.push({ text: `(in-package :${kebab(modName)})`, header: true });
      }
      break;
  }
  for (const d of module.decls) {
    const text = emitDecl(d, cfg, ctx);
    if (text) parts.push({ text, header: d.kind === "import" });
  }
  // auto-imports for stdlib modules the emitted code references
  const codeSoFar = parts.map((x) => x.text).join("\n");
  const auto: string[] = [];
  const need = (needle: string, line: string) => {
    if (codeSoFar.includes(needle) && !codeSoFar.includes(line)) auto.push(line);
  };
  if (cfg.id === "gleam") {
    need("io.", "import gleam/io");
    need("list.", "import gleam/list");
    need("string.", "import gleam/string");
    need("dict.", "import gleam/dict");
    need("int.", "import gleam/int");
    need("float.", "import gleam/float");
    need("bool.", "import gleam/bool");
    need("option.", "import gleam/option");
    need("result.", "import gleam/result");
  }
  if (cfg.id === "elm") {
    need("Dict.", "import Dict");
    need("Array.", "import Array");
  }
  if (cfg.id === "purescript") {
    if (!codeSoFar.includes("import Prelude")) auto.push("import Prelude");
    need("Effect", "import Effect (Effect)");
    if (codeSoFar.includes("(log ") || codeSoFar.includes("(logShow "))
      auto.push("import Effect.Console (log, logShow)");
    need("for_ ", "import Data.Foldable (for_)");
    need("Map.", "import Data.Map as Map");
    need("Tuple ", "import Data.Tuple (Tuple(..))");
    need("fromMaybe", "import Data.Maybe (fromMaybe)");
    need("throwException", "import Effect.Exception (throwException, error)");
  }
  if (auto.length) {
    let insertAt = 0;
    parts.forEach((part, i) => { if (part.header) insertAt = i + 1; });
    parts.splice(insertAt, 0, ...auto.map((text) => ({ text, header: true })));
  }
  return { code: parts.map((x) => x.text).join("\n\n") + "\n", losses };
}

// ---- dialect configurations + presets ----
const baseOps: Record<string, string> = {
  "==": "==", "!=": "!=", "<": "<", "<=": "<=", ">": ">", ">=": ">=",
  "+": "+", "-": "-", "*": "*", "/": "/", "%": "%", "//": "//", "**": "**",
  "&&": "&&", "||": "||", "&": "&", "|": "|", "^": "^", "<<": "<<", ">>": ">>",
};
function fullCfg(partial: Partial<FullCfg> & Pick<FullCfg, "id" | "lex">): FullCfg {
  return {
    juxtapose: false, keywords: new Set(), trueLit: "true", falseLit: "false",
    nullLits: ["None"], concatOps: [], wordOps: {}, pipeLast: [], pipeFirst: [],
    consOps: [], braceKind: "record", reserved: new Set(), nameStyle: "camel",
    fieldStyle: "camel", ops: { ...baseOps }, concatOp: null, unit: "()",
    trueE: "true", falseE: "false", nullE: "None", bodyMode: "lines",
    lineSep: "\n", ...partial,
  };
}

const fsharpCfg = fullCfg({
  id: "fsharp",
  lex: { lineComments: ["//"], blockComments: [["(*", "*)"]], nestedBlock: true,
    identExtra: "'", interp: "dollar" },
  juxtapose: true,
  keywords: kw("let rec mutable if then else match with function fun for in do while type module namespace open member abstract interface class inherit val new and or not mod begin end try finally return yield use private internal public static override default struct enum delegate event extern global lazy of as base unit true false null"),
  nullLits: ["None", "null"], wordOps: { mod: "%" }, pipeLast: ["|>"],
  consOps: ["::"], concatOp: "+",
  ops: { ...baseOps, "==": "=", "!=": "<>", "//": "/", "&": "&&&", "|": "|||",
    "^": "^^^", "<<": "<<<", ">>": ">>>" },
  reserved: kw("let rec mutable if then else match with function fun for in do while type module namespace open member abstract interface class and or not mod begin end try finally return yield use private internal public static override default struct enum delegate event extern global lazy of as base unit true false null val new inherit"),
  fieldStyle: "pascal",
});
const elmCfg = fullCfg({
  id: "elm",
  lex: { lineComments: ["--"], blockComments: [["{-", "-}"]], nestedBlock: true,
    identExtra: "'" },
  juxtapose: true,
  keywords: kw("let in if then else case of module import type alias port as exposing where"),
  trueLit: "True", falseLit: "False", nullLits: ["Nothing"],
  concatOps: ["++"], pipeLast: ["|>"], consOps: ["::"], concatOp: "++",
  ops: { ...baseOps, "!=": "/=", "**": "^" },
  reserved: kw("let in if then else case of module import type alias port as exposing where"),
  unit: "()", trueE: "True", falseE: "False", nullE: "Nothing", bodyMode: "fold",
});
const purescriptCfg = fullCfg({
  id: "purescript",
  lex: { lineComments: ["--"], blockComments: [["{-", "-}"]], nestedBlock: true,
    identExtra: "'" },
  juxtapose: true,
  keywords: kw("let in if then else case of module import data type newtype class instance derive foreign where do ado as hiding forall"),
  nullLits: ["Nothing"], concatOps: ["<>"], pipeFirst: ["#"], consOps: [":"],
  concatOp: "<>",
  ops: { ...baseOps, "!=": "/=", "//": "/" },
  reserved: kw("let in if then else case of module import data type newtype class instance derive foreign where do ado as hiding forall"),
  unit: "unit", nullE: "Nothing", bodyMode: "fold",
});
const gleamCfg = fullCfg({
  id: "gleam",
  lex: { lineComments: ["//"], blockComments: [] },
  keywords: kw("fn pub let case import type const opaque use assert panic todo echo as if else"),
  trueLit: "True", falseLit: "False", nullLits: ["Nil"],
  concatOps: ["<>"], pipeFirst: ["|>"], braceKind: "block", concatOp: "<>",
  ops: { ...baseOps, "//": "/" },
  reserved: kw("fn pub let case import type const opaque use assert panic todo echo as if else auto delegate derive echo else implement macro test"),
  nameStyle: "snake", fieldStyle: "snake", unit: "Nil",
  trueE: "True", falseE: "False", nullE: "Nil",
});
const erlangCfg = fullCfg({
  id: "erlang",
  lex: { lineComments: ["%"], blockComments: [], atomQuote: true, charDollar: true,
    identExtra: "@" },
  keywords: kw("case of end if receive fun try catch after begin when and or xor not div rem band bor bnot bsl bsr andalso orelse maybe else"),
  nullLits: ["nil", "undefined"],
  concatOps: ["++"], braceKind: "tuple", erlangVars: true, concatOp: "++",
  wordOps: { div: "//", rem: "%", andalso: "&&", orelse: "||", and: "&&",
    or: "||", xor: "^", band: "&", bor: "|", bxor: "^", bsl: "<<", bsr: ">>" },
  ops: { ...baseOps, "!=": "/=", "%": "rem", "//": "div", "&&": "andalso",
    "||": "orelse", "&": "band", "|": "bor", "^": "bxor", "<<": "bsl", ">>": "bsr" },
  reserved: kw("case of end if receive fun try catch after begin when and or xor not div rem band bor bnot bsl bsr andalso orelse maybe else"),
  nameStyle: "erlang", fieldStyle: "snake", unit: "ok", nullE: "nil",
  lineSep: ",\n",
});
const reasonCfg = fullCfg({
  id: "reason",
  lex: { lineComments: [], blockComments: [["/*", "*/"]], nestedBlock: true,
    identExtra: "'" },
  keywords: kw("let rec type module open external include switch if else for in to downto while try catch fun as assert lazy object class method val mutable of when and or not mod land lor lxor lsl lsr asr true false"),
  concatOps: ["++"], pipeLast: ["|>"], contentsDeref: true, concatOp: "++",
  wordOps: { mod: "%", land: "&", lor: "|", lxor: "^", lsl: "<<", lsr: ">>" },
  ops: { ...baseOps, "%": "mod", "//": "/", "&": "land", "|": "lor",
    "^": "lxor", "<<": "lsl", ">>": "lsr" },
  reserved: kw("let rec type module open external include switch if else for in to downto while try catch fun as assert lazy object class method val mutable of when and or not mod land lor lxor lsl lsr asr true false"),
});
const rescriptCfg = fullCfg({
  id: "rescript",
  lex: { lineComments: ["//"], blockComments: [["/*", "*/"]], nestedBlock: true,
    identExtra: "'", interp: "backtick" },
  keywords: kw("let rec type module open external include switch if else for in to downto while try catch as assert lazy object class method val mutable of when and or not mod land lor lxor lsl lsr asr true false dict list"),
  concatOps: ["++"], pipeFirst: ["->"], pipeLast: ["|>"], contentsDeref: true,
  concatOp: "++",
  wordOps: { mod: "%", land: "&", lor: "|", lxor: "^", lsl: "<<", lsr: ">>" },
  ops: { ...baseOps, "%": "mod", "//": "/", "&": "land", "|": "lor",
    "^": "lxor", "<<": "lsl", ">>": "lsr" },
  reserved: kw("let rec type module open external include switch if else for in to downto while try catch as assert lazy object class method val mutable of when and or not mod land lor lxor lsl lsr asr true false"),
});
function lispCfg(id: string, unit: string, trueE: string, falseE: string,
  nullE: string): FullCfg {
  return fullCfg({
    id, lex: { lineComments: [";"], blockComments: [] },
    nameStyle: "kebab", fieldStyle: "kebab", bodyMode: "lisp",
    unit, trueE, falseE, nullE,
  });
}
const commonLispCfg = lispCfg("common-lisp", "nil", "t", "nil", "nil");
const schemeCfg = lispCfg("scheme", "(void)", "#t", "#f", "'()");
const racketCfg = lispCfg("racket", "(void)", "#t", "#f", "'()");
const clojureCfg = lispCfg("clojure", "nil", "true", "false", "nil");

function makePreset(opts: {
  id: string; name: string; extensions: string[]; semantics: Semantics;
  cfg: FullCfg;
  lift: (source: string) => { module: Module; losses: Losses };
  liftCalls?: Record<string, string>; emitCalls?: Record<string, string>;
}): LanguagePreset {
  return definePreset({
    schema: "slop.preset/1", id: opts.id, name: opts.name,
    extensions: opts.extensions, semantics: opts.semantics,
    liftCalls: opts.liftCalls, emitCalls: opts.emitCalls,
    lift: opts.lift,
    emit: (module) => emitModule(module, opts.cfg),
  });
}

export const fsharp = makePreset({
  id: "lang/fsharp", name: "F#", extensions: ["fs", "fsx", "fsi"],
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "option", string: "utf16", async: "future", memory: "gc" },
  cfg: fsharpCfg, lift: (s) => liftFsharp(s, fsharpCfg),
  liftCalls: { printfn: "print", "List.length": "len", string: "str" },
  emitCalls: { print: "printfn", len: "List.length", str: "string" },
});
export const erlang = makePreset({
  id: "lang/erlang", name: "Erlang", extensions: ["erl", "hrl"],
  semantics: { intOverflow: "bigint", division: "float", truthiness: "strict-bool",
    null: "nil", string: "utf8", async: "goroutine", memory: "gc" },
  cfg: erlangCfg, lift: (s) => liftErlang(s, erlangCfg),
  liftCalls: { "io.format": "print", length: "len", integer_to_list: "str" },
  emitCalls: { print: "io:format", len: "length", str: "integer_to_list" },
});
export const gleam = makePreset({
  id: "lang/gleam", name: "Gleam", extensions: ["gleam"],
  semantics: { intOverflow: "bigint", division: "trunc", truthiness: "strict-bool",
    null: "option", string: "utf8", async: "goroutine", memory: "gc" },
  cfg: gleamCfg, lift: (s) => liftGleam(s, gleamCfg),
  liftCalls: { "io.println": "print", "list.length": "len", "int.to_string": "str" },
  emitCalls: { print: "io.println", len: "list.length", str: "int.to_string" },
});
export const elm = makePreset({
  id: "lang/elm", name: "Elm", extensions: ["elm"],
  semantics: { intOverflow: "float53", division: "float", truthiness: "strict-bool",
    null: "option", string: "utf16", async: "future", memory: "gc" },
  cfg: elmCfg, lift: (s) => liftMlModule(s, elmCfg),
  liftCalls: { "Debug.log": "print", "List.length": "len", "String.fromInt": "str" },
  emitCalls: { print: "Debug.log", len: "List.length", str: "String.fromInt" },
});
export const purescript = makePreset({
  id: "lang/purescript", name: "PureScript", extensions: ["purs"],
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "option", string: "utf16", async: "future", memory: "gc" },
  cfg: purescriptCfg, lift: (s) => liftMlModule(s, purescriptCfg),
  liftCalls: { log: "print", length: "len", show: "str" },
  emitCalls: { print: "log", len: "length", str: "show" },
});
export const reason = makePreset({
  id: "lang/reason", name: "ReasonML", extensions: ["re", "rei"],
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "option", string: "utf16", async: "promise", memory: "gc" },
  cfg: reasonCfg, lift: (s) => liftReasonLike(s, reasonCfg),
  liftCalls: { "Js.log": "print", "Array.length": "len", string_of_int: "str" },
  emitCalls: { print: "print_endline", len: "Array.length", str: "string_of_int" },
});
export const rescript = makePreset({
  id: "lang/rescript", name: "ReScript", extensions: ["res", "resi"],
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "option", string: "utf16", async: "promise", memory: "gc" },
  cfg: rescriptCfg, lift: (s) => liftReasonLike(s, rescriptCfg),
  liftCalls: { "Console.log": "print", "Array.length": "len", "Int.toString": "str" },
  emitCalls: { print: "Console.log", len: "Array.length", str: "Int.toString" },
});
export const commonLisp = makePreset({
  id: "lang/common-lisp", name: "Common Lisp", extensions: ["lisp", "cl", "lsp"],
  semantics: { intOverflow: "bigint", division: "float", truthiness: "python",
    null: "nil", string: "utf8", async: "none", memory: "gc" },
  cfg: commonLispCfg, lift: (s) => liftLisp(s, { id: "common-lisp" }),
  liftCalls: { format: "print", length: "len", "princ-to-string": "str" },
  emitCalls: { print: "format", len: "length", str: "princ-to-string" },
});
export const scheme = makePreset({
  id: "lang/scheme", name: "Scheme", extensions: ["scm", "ss", "sld"],
  semantics: { intOverflow: "bigint", division: "float", truthiness: "python",
    null: "nil", string: "utf8", async: "coroutine", memory: "gc" },
  cfg: schemeCfg, lift: (s) => liftLisp(s, { id: "scheme" }),
  liftCalls: { display: "print", length: "len", "number->string": "str" },
  emitCalls: { print: "display", len: "length", str: "number->string" },
});
export const racket = makePreset({
  id: "lang/racket", name: "Racket", extensions: ["rkt", "rktl"],
  semantics: { intOverflow: "bigint", division: "float", truthiness: "python",
    null: "nil", string: "utf8", async: "coroutine", memory: "gc" },
  cfg: racketCfg, lift: (s) => liftLisp(s, { id: "racket" }),
  liftCalls: { displayln: "print", length: "len", "number->string": "str" },
  emitCalls: { print: "displayln", len: "length", str: "number->string" },
});
export const clojure = makePreset({
  id: "lang/clojure", name: "Clojure", extensions: ["clj", "cljs", "cljc", "edn"],
  semantics: { intOverflow: "panic", division: "float", truthiness: "python",
    null: "nil", string: "utf16", async: "future", memory: "gc" },
  cfg: clojureCfg, lift: (s) => liftLisp(s, { id: "clojure" }),
  liftCalls: { println: "print", count: "len", str: "str" },
  emitCalls: { print: "println", len: "count", str: "str" },
});

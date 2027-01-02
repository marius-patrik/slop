// MEGACOOK-2 sci/game batch (33): scientific/CAS/stats, chain + SPIR-V,
// narrative/IF. Honest subsets only: lift -> IR -> emit, T1 bridged and
// reported, T2 native-only refused, never silent. Integrator wires index.
//
// Scientific: expr/fn/print/assign/if/for/while subset per language;
// CAS symbolic algebra (integrate/factor/solve-as-symbolic, rings, ideals,
// type domains), solver models (objective/constraint/solve), statistical
// procedures (proc/regress/DESCRIPTIVES) and dataset semantics are native
// T2. Matrix literals bridge to nested arrays (T1 where noted by shape).
// Chain: contract/fn subset; chain state (storage/send/call/sstore),
// validator entrypoints and EVM/Tezos memory ops are T2. SPIR-V: assembly
// text subset (constants + arithmetic functions); memory/entrypoint T2/T1.
// Narrative: passage/choice doc-IR (heading=passage, para=text,
// list=choices with link targets); variables/logic/state are T2.
// Extensions: taxonomy names kept; ".m" is already owned (Mathematica/
// MATLAB) so Magma does not claim it; AMPL and OPL share ".mod" in the
// taxonomy — AMPL claims it, OPL claims none rather than stealing it.
import type {ViewDecl as Decl, DocBlock, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { docDecls, isDocMarker, plainText, text as docText } from "../doc-ir";
import { Losses } from "../loss";
import { definePreset, type LanguagePreset, type Semantics } from "../preset";
import { lex, Parser } from "../parse";
import {
  BraceParser, expandCompoundAssign, lowerNestedDecls,
  makeExpr, makeOnce, nativeDecl, noStrings, parseExprStr,
  runScans, scanEmit, splitTop, stripComments, stubUnsupported, takeBraced,
  topIndex, trim,
  type LiftCfg, type Once, type Scan,
} from "./megacook-shared";

const nameE = (n: string): Expr => ({ kind: "name", name: n });
const intE = (v: number): Expr => ({ kind: "int", value: v });
const callE = (fn: string, args: Expr[]): Expr =>
  ({ kind: "call", callee: nameE(fn), args });
const binE = (op: string, l: Expr, r: Expr): Expr =>
  ({ kind: "binary", op, left: l, right: r });
const isPrint = (s: Stmt): s is Extract<Stmt, { kind: "expr" }> =>
  s.kind === "expr" && s.expr.kind === "call" &&
  s.expr.callee.kind === "name" && s.expr.callee.name === "print";

/** Split at top-level terminator, respecting brackets and strings. */
function splitChunks(src: string, term: string): string[] {
  if (!term) return src.split("\n").map(trim).filter(Boolean);
  const out: string[] = []; let depth = 0, cur = "", inStr = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (inStr) { cur += c; if (c === "\\") cur += src[++i] ?? ""; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; cur += c; continue; }
    if ("([{".includes(c)) depth++;
    if (")]}".includes(c)) depth = Math.max(0, depth - 1);
    if (depth === 0 && src.startsWith(term, i) &&
        // "." terminator must not eat a decimal point
        !(term === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      out.push(cur); cur = ""; i += term.length - 1; continue;
    }
    cur += c;
  }
  if (trim(cur)) out.push(cur);
  return out.map(trim).filter(Boolean);
}
/** Index just past the matching close paren for "(" at i. */
function matchParen(src: string, i: number): number {
  let depth = 0, inStr = false;
  for (let j = i; j < src.length; j++) {
    const c = src[j]!;
    if (inStr) { if (c === "\\") j++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return j + 1;
  }
  return src.length;
}
/** Word-boundary scan outside strings; returns [word, index] pairs. */
function words(src: string): [string, number][] {
  const clean = src.replace(/"(?:\\.|[^"\\])*"/g,
    (m) => '"' + " ".repeat(Math.max(0, m.length - 2)) + '"');
  const out: [string, number][] = [];
  for (const m of clean.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g))
    out.push([m[0], m.index!]);
  return out;
}

/** Index of top-level word (outside brackets/strings), or -1. */
function topWord(src: string, word: string): number {
  let depth = 0, inStr = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (inStr) { if (c === "\\") i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; continue; }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && src.startsWith(word, i) &&
             !/[A-Za-z0-9_]/.test(src[i - 1] ?? "") &&
             !/[A-Za-z0-9_]/.test(src[i + word.length] ?? "")) return i;
  }
  return -1;
}
/** Native loop-exit spellings per sci id: [break, continue|null=T2].
 *  Ids absent here have no imperative loop exit in the subset
 *  (solver models, Maxima/Axiom expression loops) and refuse T2. */
const BREAK_CONT: Record<string, [string, string | null]> = {
  gap: ["break", "continue"], magma: ["break", "continue"],
  gauss: ["break", "continue"], ox: ["break", "continue"],
  scilab: ["break", "continue"], singular: ["break", "continue"],
  sage: ["break", "continue"], maple: ["break", "next"],
  "pari-gp": ["break", "next"], sas: ["leave", "continue"],
  spss: ["BREAK", null], stata: ["continue, break", "continue"],
};
/** Lift spellings -> IR kind, per id (only where the word is native). */
const LIFT_BREAK_CONT: Record<string, Record<string, "break" | "continue">> = {
  gap: { break: "break", continue: "continue" },
  magma: { break: "break", continue: "continue" },
  gauss: { break: "break", continue: "continue" },
  ox: { break: "break", continue: "continue" },
  scilab: { break: "break", continue: "continue" },
  singular: { break: "break", continue: "continue" },
  sage: { break: "break", continue: "continue" },
  maple: { break: "break", next: "continue" },
  "pari-gp": { break: "break", next: "continue" },
  sas: { leave: "break", continue: "continue" },
  spss: { BREAK: "break" },
  stata: { continue: "continue" },
};

// ============================================================ scientific
type SciCfg = {
  id: string; name: string; ext: string[]; sem: Semantics;
  line: string[]; block: [string, string][];
  assign: string;              // ":=" or "="
  term: string;                // ";" | "." | ""
  printEmit: (args: string) => string;
  printNames: string[];        // lift: call names -> print
  printStmt?: RegExp;          // lift: statement form, group1 = arg expr
  trueLit: string; falseLit: string; nullLit: string;
  eq: string;                  // equality spelling on emit
  neq?: string;
  andOr?: [string, string, string]; // and/or/not spellings
  declKws: string[];           // let/var/param/local/... (lift)
  letEmit: (name: string, init?: string) => string;
  fnEmit: ((name: string, params: string, body: string) => string) | null;
  retEmit: (v?: string) => string;
  ifEmit: (cond: string, then: string, els?: string) => string;
  forRangeEmit: (n: string, from: string, to: string, body: string) => string;
  forEachEmit: (n: string, iter: string, body: string) => string;
  whileEmit: (cond: string, body: string) => string;
  comment: string;
  scans: Scan[];
  /** extra top-level lift hook: claim a chunk, return decls/stmts or null */
  topHook?: (chunk: string, h: SciHelp) => Decl[] | Stmt[] | null;
  stmtHook?: (chunk: string, h: SciHelp) => Stmt[] | null;
  /** whole-source pre-lift (fn extraction etc.); returns [decls, rest] */
  preLift?: (src: string, h: SciHelp) => [Decl[], string];
  mainWrap?: (body: string) => string;
  matrix?: boolean;
  caps?: { string?: boolean; float?: boolean; map?: boolean; lambda?: boolean; null?: boolean };
};
type SciHelp = {
  cfg: SciCfg; losses: Losses; once: Once;
  expr: (s: string) => Expr;
  stmts: (src: string) => Stmt[];
  params: (s: string) => Param[];
};

const SCI_TYPES: Record<string, Type> = {
  int: T.int, integer: T.int, Integer: T.int, Int: T.int,
  float: T.float, real: T.float, Real: T.float, double: T.float,
  bool: T.bool, boolean: T.bool, Boolean: T.bool, Bool: T.bool,
  string: T.string, String: T.string, str: T.string,
  void: T.void, any: T.any,
};
function sciLiftCfg(cfg: SciCfg): LiftCfg {
  const kw: Record<string, Expr> = {
    [cfg.trueLit]: { kind: "bool", value: true },
    [cfg.falseLit]: { kind: "bool", value: false },
    true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
  };
  if (/^[A-Za-z_]+$/.test(cfg.nullLit)) kw[cfg.nullLit] = { kind: "null" };
  const opMap: Record<string, string> = { mod: "%", div: "//" };
  if (cfg.eq === "=") opMap["="] = "==";
  if (/^[A-Za-z_]+$/.test(cfg.eq)) opMap[cfg.eq] = "==";
  if (cfg.neq && /^[A-Za-z_]+$/.test(cfg.neq)) opMap[cfg.neq] = "!=";
  if (cfg.neq && cfg.neq !== "!=") opMap[cfg.neq] = "!=";
  if (cfg.andOr) { opMap[cfg.andOr[0]] = "&&"; opMap[cfg.andOr[1]] = "||"; opMap[cfg.andOr[2]] = "!"; }
  const liftCalls: Record<string, string> = {};
  for (const p of cfg.printNames) liftCalls[p] = "print";
  return { lang: cfg.id, types: SCI_TYPES, keywords: kw, opMap, liftCalls };
}
function sciExpr(cfg: SciCfg, losses: Losses): (s: string) => Expr {
  const self = (s: string): Expr => {
    let src = trim(s);
    // Sage/Python conditional expression: A if C else B -> ternary IR
    if (cfg.id === "sage") {
      const ifAt = topWord(src, "if");
      if (ifAt > 0) {
        const rest = src.slice(ifAt + 2);
        const elseAt = topWord(rest, "else");
        if (elseAt > 0)
          return { kind: "ternary", cond: self(rest.slice(0, elseAt)),
            then: self(src.slice(0, ifAt)), else: self(rest.slice(elseAt + 4)) };
      }
    }
    // Maxima/Axiom if-expression: if C then A else B -> ternary IR
    if (cfg.id === "maxima" || cfg.id === "axiom") {
      const m = src.match(/^if\s+([\s\S]+?)\s+then\s+([\s\S]+)$/);
      if (m) {
        const elseAt = topWord(m[2]!, "else");
        return { kind: "ternary", cond: self(m[1]!),
          then: self(elseAt >= 0 ? m[2]!.slice(0, elseAt) : m[2]!),
          else: elseAt >= 0 ? self(m[2]!.slice(elseAt + 4))
            : { kind: "bool", value: false } };
      }
    }
    // PARI/GP if(cond, then, else) -> ternary IR (not a call)
    if (cfg.id === "pari-gp" && /^if\s*\(/.test(src) &&
        matchParen(src, src.indexOf("(")) === src.length) {
      const inner = src.slice(src.indexOf("(") + 1, -1);
      const args: string[] = [];
      for (let rest = inner; ;) {
        const at = topIndex(rest, ",");
        if (at < 0) { args.push(trim(rest)); break; }
        args.push(trim(rest.slice(0, at))); rest = rest.slice(at + 1);
      }
      if (args.length === 2 || args.length === 3)
        return { kind: "ternary", cond: self(args[0]!), then: self(args[1]!),
          else: args[2] ? self(args[2]) : { kind: "int", value: 0 } };
    }
    // power / not-equal spellings the shared lexer cannot map
    src = src.replace(/\^\^/g, "**").replace(/(?<![\w.])\^(?![\w])/g, "**")
      .replace(/([)\w\]])\s*\^\s*/g, "$1 ** ")
      .replace(/<>/g, "!=").replace(/~=/g, "!=").replace(/\^=/g, "!=")
      .replace(/\/\\/g, "&&").replace(/\\\//g, "||");
    if (cfg.id === "scilab") src = src.replace(/%t\b/g, "true").replace(/%f\b/g, "false");
    if (cfg.id === "maxima") src = src.replace(/(\w|\))\s*#\s*/g, "$1 != ");
    if (cfg.id === "gauss") src = src.replace(/\/=\s*/g, "!= ");
    // matrix literal [1,2;3,4] -> nested array (bridged shape)
    if (cfg.matrix) {
      let prev = "";
      while (prev !== src) {
        prev = src;
        src = src.replace(/\[([^\[\]]*);([^\[\]]*)\]/g, "[[$1],[$2]]");
      }
    }
    const liftCfg = sciLiftCfg(cfg);
    const p = new Parser(lex(src), cfg.id);
    p.keywords = liftCfg.keywords ?? {};
    if (liftCfg.opMap) p.opMap = liftCfg.opMap;
    try {
      const e = p.parseExpr();
      const tail = p.peek();
      if (tail.kind !== "eof" && tail.value !== ";" && tail.value !== ".") {
        losses.t2(`${cfg.id}/parse`, `trailing tokens in expression "${trim(s)}" at "${tail.value}"`);
        return { kind: "native", source: trim(s), lang: cfg.id };
      }
      const table = liftCfg.liftCalls;
      if (table && e.kind === "call" && e.callee.kind === "name" && table[e.callee.name])
        return { ...e, callee: nameE(table[e.callee.name]!) };
      return e;
    } catch (err) {
      losses.t2(`${cfg.id}/parse`, `unparsed expression "${trim(s)}": ${(err as Error).message}`);
      return { kind: "native", source: trim(s), lang: cfg.id };
    }
  };
  return self;
}
function sciExprEmit(cfg: SciCfg): (e: Expr) => string {
  const op: Record<string, string> = { "**": "^", "==": cfg.eq, "!=": cfg.neq ?? "!=" };
  if (cfg.andOr) { op["&&"] = cfg.andOr[0]; op["||"] = cfg.andOr[1]; op["!"] = cfg.andOr[2] + " "; }
  return makeExpr({
    op, trueLit: cfg.trueLit, falseLit: cfg.falseLit, nullLit: cfg.nullLit,
    arrayLit: cfg.matrix
      ? (items) => items.length && items.every((i) => i.startsWith("["))
          ? `[${items.map((i) => i.slice(1, -1)).join("; ")}]`
          : `[${items.join(", ")}]`
      : undefined,
  });
}

/** Find block end: src starts after opener; cfg closers/openers by word. */
function blockSplit(src: string, openers: string[], closers: string[],
  elseWord?: string): { then: string; els?: string; rest: string } {
  let depth = 1, elsAt = -1;
  const ws = words(src);
  for (let wi = 0; wi < ws.length; wi++) {
    const [w, i] = ws[wi]!;
    if (openers.includes(w)) depth++;
    else if (closers.includes(w)) {
      depth--;
      if (depth === 0) {
        const endWord = w;
        let rest = src.slice(i + endWord.length);
        // consume a trailing qualifier: "end if" / "end for" / "end do"
        const q = rest.match(/^\s+(if|for|while|do|proc|function|loop)\b/i);
        if (q && endWord.toLowerCase() === "end") rest = rest.slice(q[0].length);
        rest = rest.replace(/^\s*;/, "");
        return elsAt >= 0
          ? { then: src.slice(0, elsAt), els: src.slice(elsAt + (elseWord?.length ?? 4), i), rest }
          : { then: src.slice(0, i), rest };
      }
    } else if (elseWord && w === elseWord && depth === 1 && elsAt < 0) elsAt = i;
    // "end if/for/while/do/function": qualifier is not a nested opener
    if (w.toLowerCase() === "end" && wi + 1 < ws.length &&
        ["if", "for", "while", "do", "proc", "function", "loop"]
          .includes(ws[wi + 1]![0].toLowerCase())) wi++;
  }
  return { then: src, rest: "" };
}

function sciStmts(cfg: SciCfg, losses: Losses, help: SciHelp): (src: string) => Stmt[] {
  const once = help.once;
  const parse = (src: string): Stmt[] => {
    const out: Stmt[] = [];
    let rest = trim(src);
    while (rest) {
      const before = rest;
      const [stmts, next] = sciStmt(cfg, losses, help, rest, parse);
      out.push(...stmts);
      rest = trim(next);
      if (rest === before) { // never spin
        once("T2", `${cfg.id}/parse`, `unrecognised statement: ${rest.slice(0, 60)}`);
        out.push({ kind: "native", source: rest, lang: cfg.id });
        break;
      }
    }
    return out;
  };
  return parse;
}

/** Parse one statement from the head of src; return [stmts, rest]. */
function sciStmt(cfg: SciCfg, losses: Losses, help: SciHelp, src: string,
  parse: (s: string) => Stmt[]): [Stmt[], string] {
  const { expr, once } = help;
  const term = cfg.term;
  const stripTerm = (s: string) => {
    s = trim(s);
    if (term && s.startsWith(term)) s = s.slice(term.length);
    return trim(s);
  };
  // first chunk up to top-level terminator (for simple statements)
  const firstChunk = (): [string, string] => {
    if (!term) {
      const nl = src.indexOf("\n");
      return nl < 0 ? [trim(src), ""] : [trim(src.slice(0, nl)), src.slice(nl + 1)];
    }
    const parts = splitChunks(src, term);
    // reconstruct rest by length: find terminator ending parts[0]
    let depth = 0, inStr = false;
    for (let i = 0; i < src.length; i++) {
      const c = src[i]!;
      if (inStr) { if (c === "\\") i++; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if ("([{".includes(c)) depth++;
      else if (")]}".includes(c)) depth = Math.max(0, depth - 1);
      else if (depth === 0 && src.startsWith(term, i) &&
               !(term === "." && /[0-9]/.test(src[i + 1] ?? "")))
        return [trim(src.slice(0, i)), src.slice(i + term.length)];
    }
    return [trim(src), ""];
  };
  const head = src.match(/^([A-Za-z_][A-Za-z0-9_]*)\b/)?.[1] ?? "";

  // if / while / for block forms (word-delimited bodies)
  if (["if", "while", "for", "do", "DO", "LOOP", "forvalues", "foreach"].includes(head)) {
    const r = sciBlockStmt(cfg, help, src, parse);
    if (r) return r;
  }
  const [chunk, rest] = firstChunk();
  // loop exit, native spelling only (stata: "continue, break" = break)
  const bc = LIFT_BREAK_CONT[cfg.id]?.[chunk] ??
    (cfg.id === "stata" && /^continue\s*,\s*break$/.test(chunk) ? "break" : undefined);
  if (bc) return [[{ kind: bc }], rest];
  const hooked = cfg.stmtHook?.(chunk, help);
  if (hooked) return [hooked, rest];
  if (!chunk) return [[], rest];
  // return
  let m = chunk.match(/^(?:return|retp|RET)\s*(?:\((.*)\)|\s+(.+))?$/s);
  if (m && (head === "return" || head === "retp"))
    return [[{ kind: "return", value: (m[1] ?? m[2]) ? expr((m[1] ?? m[2])!) : undefined }], rest];
  // print statement form
  if (cfg.printStmt && (m = chunk.match(cfg.printStmt)))
    return [[{ kind: "expr", expr: callE("print", splitTop(m[1]!, ",").map(expr)) }], rest];
  // declaration: kw name [: type] [assign expr] / kw type name = expr
  if (cfg.declKws.includes(head)) {
    const body = trim(chunk.slice(head.length));
    m = body.match(/^([A-Za-z_]\w*)\s*(?::\s*[A-Za-z_][\w ]*?)?\s*(?::=|=)\s*(.+)$/s) ??
        body.match(/^(?:[A-Za-z_]\w*\s+)?([A-Za-z_]\w*)\s*(?::=|=)\s*(.+)$/s);
    if (m) return [[{ kind: "let", name: m[1]!, mutable: true, init: expr(m[2]!) }], rest];
    m = body.match(/^([A-Za-z_]\w*)\s*(?::.*)?$/s);
    if (m) return [[{ kind: "let", name: m[1]!, mutable: true }], rest];
  }
  // augmented assignment / ++ / -- keep the operator in IR (never dropped)
  {
    const aug = chunk.match(
      /^([A-Za-z_]\w*(?:\s*(?:\[[^\]]*\]|\.\w+))*)\s*(\+\+|--|\+=|-=|\*=|\/=|%=)\s*(.*)$/s);
    if (aug && (aug[3] || aug[2] === "++" || aug[2] === "--"))
      return [[{ kind: "assign", target: expr(aug[1]!),
        op: aug[2] === "++" ? "+=" : aug[2] === "--" ? "-=" : aug[2]!,
        value: aug[3] ? expr(aug[3]) : intE(1) }], rest];
  }
  // assignment: name/index/member assign-op expr (top-level)
  const assignOps = [...new Set([cfg.assign, "=", ":="])];
  for (const op of assignOps) {
    const idx = topIndex(chunk, op);
    if (idx > 0 && !(op === "=" && (chunk[idx + 1] === "=" || "<>!".includes(chunk[idx - 1] ?? "")))) {
      const lhs = trim(chunk.slice(0, idx)), rhs = trim(chunk.slice(idx + op.length));
      if (/^[A-Za-z_]\w*(\s*(\[[^\]]*\]|\.\w+))*$/.test(lhs) && rhs)
        return [[{ kind: "assign", target: expr(lhs), op: "=", value: expr(rhs) }], rest];
    }
  }
  // expression statement (print calls rename inside expr)
  return [[{ kind: "expr", expr: expr(chunk) }], rest];
}

function sciBlockStmt(cfg: SciCfg, help: SciHelp, src: string,
  parse: (s: string) => Stmt[]): [Stmt[], string] | null {
  const { expr, once } = help;
  const id = cfg.id;
  // closers/openers per family
  const fam: Record<string, { open: string[]; close: string[]; elseW?: string }> = {
    gap: { open: ["if", "for", "while"], close: ["fi", "od"], elseW: "else" },
    gauss: { open: ["if", "for", "do"], close: ["endif", "endfor", "endo"], elseW: "else" },
    sas: { open: ["do"], close: ["end"], elseW: "else" },
    spss: { open: ["DO", "LOOP"], close: ["END"], elseW: "ELSE" },
  };
  const f = fam[id] ?? { open: ["if", "for", "while"], close: ["end"], elseW: "else" };
  let m: RegExpMatchArray | null;
  // if cond then ... [else ...] end/fi/endif
  if ((m = src.match(/^if\s+(.+?)\s+then\b/is)) && id !== "maxima" && id !== "axiom") {
    const body = src.slice(m[0].length);
    // single-statement then (SAS): if cond then stmt; else stmt;
    if (id === "sas") {
      if (/^\s*do\s*;/i.test(body)) {
        const inner = body.replace(/^\s*do\s*;/i, "");
        const { then, els, rest } = blockSplit(inner, f.open, f.close, "else");
        const cleanElse = (x?: string) => x === undefined ? undefined
          : parse(x.replace(/^\s*do\s*;/i, "").replace(/\bend\s*;?\s*$/i, ""));
        return [[{ kind: "if", cond: expr(m[1]!), then: parse(then),
          else: cleanElse(els) }], rest];
      }
      const [thenChunk, ...tail] = splitChunks(body, ";");
      let rest = tail.join(";");
      let els: Stmt[] | undefined;
      const em = trim(rest).match(/^else\s+/i);
      if (em) {
        const [elseChunk, ...t2] = splitChunks(trim(rest).slice(em[0].length), ";");
        els = parse(elseChunk!); rest = t2.join(";");
      }
      return [[{ kind: "if", cond: expr(m[1]!), then: parse(thenChunk!), else: els }], rest];
    }
    // elif/elseif at this nesting level: else-branch is a nested if
    {
      let depth = 1;
      for (const [w, wi] of words(body)) {
        if (f.open.includes(w)) depth++;
        else if (f.close.includes(w)) depth--;
        else if ((w === "elif" || w === "elseif") && depth === 1) {
          const nested = sciBlockStmt(cfg, help,
            "if" + body.slice(wi + w.length), parse);
          if (nested)
            return [[{ kind: "if", cond: expr(m[1]!),
              then: parse(body.slice(0, wi)), else: nested[0] }], nested[1]];
          break;
        }
      }
    }
    const { then, els, rest } = blockSplit(body, f.open, f.close, f.elseW);
    return [[{ kind: "if", cond: expr(m[1]!), then: parse(then),
      else: els !== undefined ? parse(els) : undefined }], rest];
  }
  // maxima/axiom expression if: if cond then expr else expr
  if ((id === "maxima" || id === "axiom") &&
      (m = src.match(/^if\s+(.+?)\s+then\s+(.+?)(?:\s+else\s+(.+?))?(?:;|$)/is)))
    return [[{ kind: "if", cond: expr(m[1]!), then: parse(m[2]!),
      else: m[3] ? parse(m[3]) : undefined }], src.slice(m[0].length)];
  // while cond do/repeat ... end/od
  if ((m = src.match(/^while\s+(.+?)\s+(?:do|repeat)\b/is))) {
    const { then, rest } = blockSplit(src.slice(m[0].length), f.open, f.close);
    return [[{ kind: "while", cond: expr(m[1]!), body: parse(then) }], rest];
  }
  if (id === "gauss" && (m = src.match(/^do\s+while\s+(.+?);/is))) {
    const { then, rest } = blockSplit(src.slice(m[0].length), f.open, f.close);
    return [[{ kind: "while", cond: expr(m[1]!), body: parse(then) }], rest];
  }
  if (id === "scilab" && (m = src.match(/^while\s+(.+?)(?:\n|;)/is))) {
    const { then, rest } = blockSplit(src.slice(m[0].length), f.open, f.close);
    return [[{ kind: "while", cond: expr(m[1]!), body: parse(then) }], rest];
  }
  // for forms
  if ((m = src.match(/^for\s+([A-Za-z_]\w*)\s+in\s+(.+?)\s+(?:do|repeat)\b/is))) {
    const { then, rest } = blockSplit(src.slice(m[0].length), f.open, f.close);
    const iter = trim(m[2]!);
    const range = iter.match(/^\[(.+?)\.\.(.+)\]$/s) ?? iter.match(/^(.+?)\.\.(.+)$/s);
    if (range) return [[{ kind: "forRange", name: m[1]!, from: expr(range[1]!),
      to: expr(range[2]!), inclusive: true, body: parse(then) }], rest];
    return [[{ kind: "forEach", name: m[1]!, iter: expr(iter), body: parse(then) }], rest];
  }
  if ((m = src.match(/^for\s+([A-Za-z_]\w*)\s+from\s+(.+?)\s+to\s+(.+?)\s+do\b/is))) {
    const { then, rest } = blockSplit(src.slice(m[0].length), f.open, f.close);
    return [[{ kind: "forRange", name: m[1]!, from: expr(m[2]!), to: expr(m[3]!),
      inclusive: true, body: parse(then) }], rest];
  }
  if (id === "scilab" && (m = src.match(/^for\s+([A-Za-z_]\w*)\s*=\s*(.+?)(?::(.+?))?(?:\n|;)/is))) {
    const { then, rest } = blockSplit(src.slice(m[0].length), f.open, f.close);
    return [[{ kind: "forRange", name: m[1]!, from: expr(m[2]!),
      to: expr(m[3] ?? m[2]!), inclusive: true, body: parse(then) }], rest];
  }
  if (id === "maxima" && (m = src.match(/^for\s+([A-Za-z_]\w*)\s*:\s*(.+?)\s+thru\s+(.+?)\s+do\s+(.+?)(?:;|$)/is)))
    return [[{ kind: "forRange", name: m[1]!, from: expr(m[2]!), to: expr(m[3]!),
      inclusive: true, body: parse(m[4]!) }], src.slice(m[0].length)];
  if (id === "gauss" && (m = src.match(/^for\s+([A-Za-z_]\w*)\s*\(\s*(.+?)\s*,\s*(.+?)(?:\s*,.+?)?\)\s*;/is))) {
    const { then, rest } = blockSplit(src.slice(m[0].length), f.open, f.close);
    return [[{ kind: "forRange", name: m[1]!, from: expr(m[2]!), to: expr(m[3]!),
      inclusive: true, body: parse(then) }], rest];
  }
  if (id === "sas" && (m = src.match(/^do\s+([A-Za-z_]\w*)\s*=\s*(.+?)\s+to\s+(.+?);/is))) {
    const { then, rest } = blockSplit(src.slice(m[0].length), f.open, f.close);
    return [[{ kind: "forRange", name: m[1]!, from: expr(m[2]!), to: expr(m[3]!),
      inclusive: true, body: parse(then) }], rest];
  }
  if (id === "spss" && (m = src.match(/^LOOP\s+([A-Za-z_]\w*)\s*=\s*(.+?)\s+TO\s+(.+?)\./is))) {
    const { then, rest } = blockSplit(src.slice(m[0].length), f.open, f.close);
    return [[{ kind: "forRange", name: m[1]!, from: expr(m[2]!), to: expr(m[3]!),
      inclusive: true, body: parse(then.replace(/^\s*LOOP\b/i, "")) }], rest];
  }
  if (id === "spss" && (m = src.match(/^DO\s+IF\s*\((.+?)\)\s*\./is))) {
    const { then, els, rest } = blockSplit(src.slice(m[0].length), f.open, f.close, "ELSE");
    const clean = (s: string) => s.replace(/^\s*(?:IF|ELSE)\b\.?/i, "");
    return [[{ kind: "if", cond: expr(m[1]!), then: parse(clean(then)),
      else: els !== undefined ? parse(clean(els)) : undefined }], rest];
  }
  if (id === "gauss" && (m = src.match(/^if\s+(.+?)\s*;/is))) {
    const { then, els, rest } = blockSplit(src.slice(m[0].length), f.open, f.close, "else");
    const clean = (x: string) => x.replace(/^\s*;/, "");
    return [[{ kind: "if", cond: expr(m[1]!), then: parse(clean(then)),
      else: els !== undefined ? parse(clean(els)) : undefined }], rest];
  }
  if (id === "sas" && (m = src.match(/^do\s+while\s*\((.+?)\)\s*;/is))) {
    const { then, rest } = blockSplit(src.slice(m[0].length), f.open, f.close);
    return [[{ kind: "while", cond: expr(m[1]!), body: parse(then) }], rest];
  }
  if (id === "stata") {
    const braceBlock = (headRe: RegExp) => {
      const mm = src.match(headRe);
      if (!mm) return null;
      const braceAt = src.indexOf("{", mm[0].length - 1);
      const [inner, after] = takeBraced(src.slice(braceAt));
      return { mm, inner, after };
    };
    let bb = braceBlock(/^if\s+(.+?)\s*\{/s);
    if (bb) {
      let els: Stmt[] | undefined; let rest = trim(bb.after);
      const em = rest.match(/^else\s*\{/);
      if (em) { const [ei, ea] = takeBraced(rest.slice(em[0].length - 1));
        els = parse(ei); rest = ea; }
      return [[{ kind: "if", cond: expr(bb.mm[1]!), then: parse(bb.inner), else: els }], rest];
    }
    bb = braceBlock(/^forvalues\s+([A-Za-z_]\w*)\s*=\s*(.+?)\/(.+?)\s*\{/s);
    if (bb) return [[{ kind: "forRange", name: bb.mm[1]!, from: expr(bb.mm[2]!),
      to: expr(bb.mm[3]!), inclusive: true, body: parse(bb.inner) }], bb.after];
    bb = braceBlock(/^foreach\s+([A-Za-z_]\w*)\s+in\s+(.+?)\s*\{/s);
    if (bb) return [[{ kind: "forEach", name: bb.mm[1]!, iter: expr(bb.mm[2]!),
      body: parse(bb.inner) }], bb.after];
    bb = braceBlock(/^while\s+(.+?)\s*\{/s);
    if (bb) return [[{ kind: "while", cond: expr(bb.mm[1]!), body: parse(bb.inner) }], bb.after];
  }
  void once;
  return null; // caller falls through to chunk/hook parsing, which reports T2
}

function sciEmitStmts(cfg: SciCfg, losses: Losses): (ss: Stmt[]) => string {
  const ex = sciExprEmit(cfg);
  const once = makeOnce(losses);
  const emitOne = (s: Stmt): string => {
    switch (s.kind) {
      case "let": return cfg.letEmit(s.name, s.init ? ex(s.init) : undefined);
      case "assign":
        // compound op expands (x := x + v): no sci subset drops the op
        return s.op === "="
          ? `${ex(s.target)} ${cfg.assign} ${ex(s.value)}${cfg.term}`
          : `${ex(s.target)} ${cfg.assign} ${ex(s.target)} ${s.op[0]} ${ex(s.value)}${cfg.term}`;
      case "break": case "continue": {
        const spell = BREAK_CONT[cfg.id]?.[s.kind === "break" ? 0 : 1];
        if (!spell) {
          once("T2", `${cfg.id}/${s.kind}`,
            `${cfg.name} has no ${s.kind} in this subset; refused, not dropped`);
          return `${cfg.comment} slop T2: ${s.kind} not emitted`;
        }
        return `${spell}${cfg.term}`;
      }
      case "return": return cfg.retEmit(s.value ? ex(s.value) : undefined);
      case "expr":
        if (isPrint(s)) return cfg.printEmit(s.expr.args.map(ex).join(", "));
        return `${ex(s.expr)}${cfg.term}`;
      case "if": return cfg.ifEmit(ex(s.cond), emit(s.then),
        s.else ? emit(s.else) : undefined);
      case "while": return cfg.whileEmit(ex(s.cond), emit(s.body));
      case "forRange": {
        // IR: inclusive falsy = exclusive end; sci forms are inclusive
        const to = s.inclusive ? ex(s.to)
          : s.to.kind === "int" ? String(s.to.value - 1) : `(${ex(s.to)}) - 1`;
        return cfg.forRangeEmit(s.name, ex(s.from), to, emit(s.body));
      }
      case "forEach": return cfg.forEachEmit(s.name, ex(s.iter), emit(s.body));
      case "comment": return `${cfg.comment} ${s.text}`;
      case "native":
        if (s.lang !== cfg.id)
          once("T2", `native/${s.lang}`, `native ${s.lang} block cannot emit as ${cfg.name}`);
        else once("T1", `${cfg.id}/native-verbatim`, "native block emitted verbatim, not translated");
        return s.source;
      default:
        once("T2", `${cfg.id}/${s.kind}`, `${s.kind} statement has no ${cfg.name} form in this subset`);
        return `${cfg.comment} slop T2: ${s.kind} not emitted`;
    }
  };
  const emit = (ss: Stmt[]): string => ss.map((s) => {
    const out = emitOne(s);
    // per-language emit hooks that return a T2 comment string (forEach/
    // while/return with no native form) must still record the refusal
    if (out.includes("slop T2") && s.kind !== "break" && s.kind !== "continue" &&
        s.kind !== "native")
      once("T2", `${cfg.id}/${s.kind}`,
        `${s.kind} statement has no ${cfg.name} form in this subset`);
    return out;
  }).filter(Boolean).join("\n");
  return emit;
}

function sciPreset(cfg: SciCfg): LanguagePreset {
  return definePreset({
    schema: "slop.preset/1", id: `lang/${cfg.id}`, name: cfg.name,
    extensions: cfg.ext, semantics: cfg.sem,
    lift(source) {
      const losses = new Losses();
      const once = makeOnce(losses);
      // "*" is a comment only at line start in GAMS/SAS/SPSS/Stata;
      // elsewhere it is multiplication and must survive
      let src = cfg.line.includes("*")
        ? stripComments(source.split("\n").map((l) =>
            /^\s*\*/.test(l) ? "" : l).join("\n"),
            cfg.line.filter((c) => c !== "*"), cfg.block)
        : stripComments(source, cfg.line, cfg.block);
      runScans(src, cfg.scans, once);
      const help: SciHelp = {
        cfg, losses, once, expr: sciExpr(cfg, losses),
        stmts: () => [], params: (s) => splitTop(s, ",").map((p) => {
          const m = p.match(/^(?:const\s+|local\s+)?(?:[A-Za-z_]\w*\s*:\s*)?([A-Za-z_]\w*)\s*(?::\s*([A-Za-z_][\w ]*))?$/);
          return m ? { name: m[1]!, type: m[2] ? SCI_TYPES[trim(m[2])] : undefined }
                   : { name: trim(p) };
        }),
      };
      help.stmts = sciStmts(cfg, losses, help);
      let decls: Decl[] = [];
      if (cfg.preLift) { const [d, rest] = cfg.preLift(src, help); decls = d; src = rest; }
      const main: Stmt[] = [];
      if (trim(src)) {
        // topHook claims whole chunks; otherwise statement grammar
        let rest = trim(src);
        while (rest) {
          const chunkEnd = (() => {
            const parts = splitChunks(rest, cfg.term || "\n");
            return parts[0] ?? "";
          })();
          const hooked = cfg.topHook?.(chunkEnd, help);
          if (hooked && hooked.length && "kind" in hooked[0]! &&
              ["fn", "native", "const", "import", "comment", "doc"].includes((hooked[0] as Decl).kind) &&
              !["let", "assign", "expr", "return", "if", "while"].includes((hooked[0] as Stmt).kind)) {
            decls.push(...(hooked as Decl[]));
            // advance past chunk + terminator
            const idx = rest.indexOf(chunkEnd);
            rest = trim(rest.slice(idx + chunkEnd.length).replace(
              cfg.term ? new RegExp(`^\\s*\\${cfg.term}`) : /^\s*\n/, ""));
            continue;
          }
          if (hooked) {
            main.push(...(hooked as Stmt[]));
            const idx = rest.indexOf(chunkEnd);
            rest = trim(rest.slice(idx + chunkEnd.length).replace(
              cfg.term ? new RegExp(`^\\s*\\${cfg.term}`) : /^\s*\n/, ""));
            continue;
          }
          const before = rest;
          const stmts = help.stmts(rest);
          main.push(...stmts);
          rest = "";
          if (!stmts.length && before) break;
        }
      }
      if (main.length) decls.push({ kind: "fn", name: "_main", params: [], body: main });
      return { module: { decls }, losses };
    },
    emit(module0) {
      const losses = new Losses();
      // nested decls -> ordinal consts / array-repr ctor fns; unsupported
      // lambda/map stubbed parseably (T2 declared, never emitted raw)
      const nested = lowerNestedDecls(module0, cfg.id, losses, {
        repr: cfg.fnEmit ? "array" : "none",
        struct: !!cfg.fnEmit, class: !!cfg.fnEmit });
      const module = expandCompoundAssign(stubUnsupported(nested, cfg.id,
        losses, { lambda: cfg.caps?.lambda ?? false,
          map: cfg.caps?.map ?? false,
          placeholder: { kind: "int", value: 0 } }), { all: true });
      scanEmit(module, { lang: cfg.id, string: true, float: true,
        map: cfg.caps?.map ?? false, lambda: cfg.caps?.lambda ?? false,
        null: cfg.caps?.null ?? true, noStmts: ["try", "throw"] }, losses);
      const emit = sciEmitStmts(cfg, losses);
      const parts: string[] = [];
      for (const d of module.decls) {
        switch (d.kind) {
          case "fn":
            if (d.name === "_main" || d.name === "main") {
              const body = emit(d.body);
              parts.push(cfg.mainWrap ? cfg.mainWrap(body) : body);
            } else if (!cfg.fnEmit) {
              losses.t2(`${cfg.id}/fn`, `named functions have no ${cfg.name} form in this subset`);
              parts.push(`${cfg.comment} slop T2: fn ${d.name} not emitted`);
            } else parts.push(cfg.fnEmit(d.name,
              d.params.map((p) => p.name).join(", "), emit(d.body)));
            break;
          case "const":
            parts.push(cfg.letEmit(d.name, sciExprEmit(cfg)(d.value))); break;
          case "comment": parts.push(`${cfg.comment} ${d.text}`); break;
          case "native":
            if (d.lang !== cfg.id)
              losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as ${cfg.name}`);
            else { losses.t1(`${cfg.id}/native-verbatim`, "native block emitted verbatim");
              parts.push(d.source); }
            break;
          case "import":
            losses.t2(`${cfg.id}/import`, `imports have no ${cfg.name} form in this subset`);
            break;
          default:
            losses.t2(`${cfg.id}/${d.kind}`, `${d.kind} declaration has no ${cfg.name} form in this subset`);
        }
      }
      return { code: parts.filter(Boolean).join("\n") + "\n", losses };
    },
  });
}

/** Extract end-delimited fn blocks: headerRe groups (name, params), body to closer. */
function extractEndFns(re: RegExp, openers: string[], closers: string[],
  qualifier?: string) {
  return (src: string, h: SciHelp): [Decl[], string] => {
    const decls: Decl[] = []; let rest = src;
    for (;;) {
      const m = rest.match(re);
      if (!m || m.index === undefined) break;
      const bodyStart = m.index + m[0].length;
      const { then, rest: after } = blockSplit(rest.slice(bodyStart), openers, closers);
      decls.push({ kind: "fn", name: m[1]!, params: h.params(m[2] ?? ""),
        body: h.stmts(then) });
      rest = (rest.slice(0, m.index) + "\n" + after).trim();
      void qualifier;
    }
    return [decls, rest];
  };
}
/** Expression-bodied fn: name(params) := expr; / name(params) == expr / = expr */
function extractExprFns(re: RegExp) {
  return (src: string, h: SciHelp): [Decl[], string] => {
    const decls: Decl[] = []; let rest = src;
    for (;;) {
      const m = rest.match(re);
      if (!m || m.index === undefined) break;
      decls.push({ kind: "fn", name: m[1]!, params: h.params(m[2] ?? ""),
        body: [{ kind: "return", value: h.expr(m[3]!) }] });
      rest = (rest.slice(0, m.index) + "\n" + rest.slice(m.index + m[0].length)).trim();
    }
    return [decls, rest];
  };
}
function chainPre(...fns: ((src: string, h: SciHelp) => [Decl[], string])[]) {
  return (src: string, h: SciHelp): [Decl[], string] => {
    const decls: Decl[] = []; let rest = src;
    for (const f of fns) { const [d, r] = f(rest, h); decls.push(...d); rest = r; }
    return [decls, rest];
  };
}
const CAS_SEM: Semantics = { intOverflow: "bigint", division: "float",
  truthiness: "strict-bool", null: "none", string: "utf8", async: "none", memory: "gc" };
const SOLVER_SEM: Semantics = { intOverflow: "float53", division: "float",
  truthiness: "strict-bool", null: "none", string: "utf8", async: "none", memory: "gc" };
const STAT_SEM: Semantics = { intOverflow: "float53", division: "float",
  truthiness: "c-like", null: "none", string: "utf8", async: "none", memory: "gc" };
const indentBody = (b: string) => b.split("\n").map((l) => l ? "  " + l : l).join("\n");

// ---- scientific configs -------------------------------------------------
const stdIf = (end: string) => (c: string, t: string, e?: string) =>
  `if ${c} then\n${indentBody(t)}${e !== undefined ? `\nelse\n${indentBody(e)}` : ""}\n${end};`;
const stdWhile = (end: string) => (c: string, b: string) =>
  `while ${c} do\n${indentBody(b)}\n${end};`;
const stdForIn = (end: string) => (n: string, f: string, t: string, b: string) =>
  `for ${n} in [${f}..${t}] do\n${indentBody(b)}\n${end};`;
const stdForEach = (end: string) => (n: string, it: string, b: string) =>
  `for ${n} in ${it} do\n${indentBody(b)}\n${end};`;

export const ampl = sciPreset({
  id: "ampl", name: "AMPL", ext: ["mod", "dat"], sem: SOLVER_SEM,
  line: ["#"], block: [["/*", "*/"]], assign: ":=", term: ";",
  printEmit: (a) => `display ${a};`, printNames: ["display", "print"],
  printStmt: /^(?:display|print)\s+(.+)$/s,
  trueLit: "1", falseLit: "0", nullLit: "0", eq: "=", neq: "!=",
  declKws: ["param", "var", "set", "let"],
  letEmit: (n, i) => i ? `param ${n} := ${i};` : `param ${n};`,
  fnEmit: null, retEmit: () => "# slop T2: return has no AMPL form",
  ifEmit: (c, t, e) => `if ${c} then {\n${indentBody(t)}\n}${e ? ` else {\n${indentBody(e)}\n}` : ""}`,
  forRangeEmit: (n, f, t, b) => `for {${n} in ${f}..${t}} {\n${indentBody(b)}\n}`,
  forEachEmit: (n, it, b) => `for {${n} in ${it}} {\n${indentBody(b)}\n}`,
  whileEmit: () => "# slop T2: while has no AMPL form in this subset",
  comment: "#",
  scans: [
    [/\b(minimize|maximize)\b/, "T2", "ampl/objective", "solver objective has no IR equivalent"],
    [/\bsubject\s+to\b/, "T2", "ampl/constraint", "solver constraint has no IR equivalent"],
    [/^\s*solve\s*;/m, "T2", "ampl/solve", "solver invocation has no IR equivalent"],
    [/\b(var|param|set)\b/, "T1", "ampl/declaration", "model declaration bridged to a binding; solver domain/indexing not in IR"],
    [/\bfunction\b/, "T2", "ampl/function", "external AMPL function declaration not in subset"],
  ],
  stmtHook: (chunk, h) => {
    const m = chunk.match(/^(?:param|var|set)\s+([A-Za-z_]\w*)\s*(?:\{[^}]*\})?\s*(?:>=|<=|>|<|binary|integer|in\s+\S+)*\s*(?::=\s*(.+?))?(?:;|$)/s);
    if (m) return [{ kind: "let", name: m[1]!, mutable: true,
      init: m[2] ? h.expr(m[2]) : undefined }];
    return null;
  },
});
export const axiom = sciPreset({
  id: "axiom", name: "Axiom / FriCAS", ext: ["input", "spad"], sem: CAS_SEM,
  line: ["--"], block: [], assign: ":=", term: "",
  printEmit: (a) => `output(${a})`, printNames: ["output", "print"],
  trueLit: "true", falseLit: "false", nullLit: "empty", eq: "=", neq: "~=",
  andOr: ["and", "or", "not"], declKws: [],
  letEmit: (n, i) => i ? `${n} := ${i}` : `${n} := 0`,
  fnEmit: (n, p, b) => {
    const ret = b.match(/^\s*return (.+)$/m);
    return ret && b.trim().split("\n").length === 1
      ? `${n}(${p}) == ${ret[1]}` : `${n}(${p}) ==\n${indentBody(b)}`;
  },
  retEmit: (v) => `return ${v ?? ""}`.trim(),
  ifEmit: (c, t, e) => `if ${c} then ${t}${e ? ` else ${e}` : ""}`,
  forRangeEmit: (n, f, t, b) => `for ${n} in ${f}..${t} repeat ${b}`,
  forEachEmit: (n, it, b) => `for ${n} in ${it} repeat ${b}`,
  whileEmit: (c, b) => `while ${c} repeat ${b}`,
  comment: "--",
  scans: [
    [/\b(integrate|differentiate|factor|solve|series|limit)\s*\(/, "T2", "axiom/symbolic", "symbolic CAS operation has no IR equivalent"],
    [/::\s*[A-Z]/, "T2", "axiom/domain", "Axiom domain/category type not in IR"],
    [/^\s*[A-Za-z_]\w*\s*:\s*\(/m, "T1", "axiom/signature", "type signature bridged away; untyped IR fn kept"],
    [/\bpretend\b|\bSel\b/, "T2", "axiom/pretend", "pretend/domain coercion not in subset"],
  ],
  preLift: chainPre(
    (src, h) => { // drop signature lines (T1 scanned above)
      return [[], src.replace(/^\s*[A-Za-z_]\w*\s*:\s*\([^\n]*$/gm, "")];
    },
    (src, h) => { // indented multi-statement fn
      const decls: Decl[] = []; const lines = src.split("\n");
      const out: string[] = [];
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i]!.match(/^([A-Za-z_]\w*)\(([^)]*)\)\s*==\s*$/);
        if (!m) { out.push(lines[i]!); continue; }
        const body: string[] = [];
        while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]!))
          body.push(lines[++i]!.trim());
        decls.push({ kind: "fn", name: m[1]!, params: h.params(m[2]!),
          body: h.stmts(body.join("\n")) });
      }
      return [decls, out.join("\n")];
    },
    extractExprFns(/^\s*([A-Za-z_]\w*)\(([^)]*)\)\s*==\s*(.+)$/m),
  ),
});
export const gams = sciPreset({
  id: "gams", name: "GAMS", ext: ["gms"], sem: SOLVER_SEM,
  line: ["*"], block: [["$ontext", "$offtext"]], assign: "=", term: ";",
  printEmit: (a) => `Display ${a};`, printNames: ["Display", "display"],
  printStmt: /^[Dd]isplay\s+(.+)$/s,
  trueLit: "yes", falseLit: "no", nullLit: "0", eq: "=", neq: "<>",
  declKws: ["Scalar", "Parameter", "Variable", "Set", "scalar", "parameter"],
  letEmit: (n, i) => i ? `Scalar ${n} / ${i} /;` : `Scalar ${n};`,
  fnEmit: null, retEmit: () => "* slop T2: return has no GAMS form",
  ifEmit: (c, t, e) => `if(${c},\n${indentBody(t)}\n${e ? `else\n${indentBody(e)}\n` : ""});`,
  forRangeEmit: () => "* slop T2: loop has no GAMS form in this subset",
  forEachEmit: () => "* slop T2: loop has no GAMS form in this subset",
  whileEmit: () => "* slop T2: while has no GAMS form in this subset",
  comment: "*",
  scans: [
    [/\b(Model|Solve)\b/, "T2", "gams/solve", "model/solve statement has no IR equivalent"],
    [/=e=|=l=|=g=/, "T2", "gams/equation", "solver equation has no IR equivalent"],
    [/\b(Scalar|Parameter|Variable|Set|Equation)\b/, "T1", "gams/declaration", "model declaration bridged to a binding; solver domain not in IR"],
    [/\bloop\s*\(/i, "T2", "gams/loop", "GAMS loop over sets not in subset"],
  ],
  stmtHook: (chunk, h) => {
    const m = chunk.match(/^(?:Scalar|Parameter|Variable|Set)\s+([A-Za-z_]\w*)\s*(?:\/\s*(.+?)\s*\/)?\s*(?:;|$)/is);
    if (m) return [{ kind: "let", name: m[1]!, mutable: true,
      init: m[2] ? h.expr(m[2]) : undefined }];
    return null;
  },
});
export const gap = sciPreset({
  id: "gap", name: "GAP", ext: ["g", "gap"], sem: CAS_SEM,
  line: ["#"], block: [], assign: ":=", term: ";",
  printEmit: (a) => `Print(${a});`, printNames: ["Print", "print"],
  trueLit: "true", falseLit: "false", nullLit: "fail", eq: "=", neq: "<>",
  andOr: ["and", "or", "not"], declKws: ["local"],
  letEmit: (n, i) => i ? `${n} := ${i};` : `${n} := 0;`,
  fnEmit: (n, p, b) => `${n} := function(${p})\n${indentBody(b)}\nend;`,
  retEmit: (v) => `return ${v ?? ""};`.replace(" ;", ";"),
  ifEmit: stdIf("fi"), whileEmit: stdWhile("od"),
  forRangeEmit: stdForIn("od"), forEachEmit: stdForEach("od"),
  comment: "#",
  scans: [
    [/\b(Group|Permutation|Factor|GaloisGroup|StructureDescription)\s*\(/, "T2", "gap/group-theory", "group-theory CAS object has no IR equivalent"],
    [/\bBindGlobal\b|\bInstallMethod\b/, "T2", "gap/method", "GAP method installation not in subset"],
    [/:= function.*\.\.\./s, "T2", "gap/variadic", "variadic GAP function not in subset"],
  ],
  preLift: extractEndFns(/([A-Za-z_]\w*)\s*:=\s*function\s*\(([^)]*)\)/,
    ["if", "for", "while", "function"], ["fi", "od", "end"]),
});
export const gauss = sciPreset({
  id: "gauss", name: "GAUSS", ext: ["gss"], sem: STAT_SEM,
  line: ["//"], block: [["/*", "*/"]], assign: "=", term: ";",
  printEmit: (a) => `print ${a};`, printNames: ["print"],
  printStmt: /^print\s+(.+)$/s,
  trueLit: "1", falseLit: "0", nullLit: "0", eq: "==", neq: "/=",
  andOr: ["and", "or", "not"], declKws: ["local"],
  letEmit: (n, i) => i ? `${n} = ${i};` : `${n} = 0;`,
  fnEmit: (n, p, b) => `proc ${n}(${p});\n${indentBody(b)}\nendp;`,
  retEmit: (v) => `retp(${v ?? ""});`,
  ifEmit: (c, t, e) => `if ${c};\n${indentBody(t)}${e ? `\nelse;\n${indentBody(e)}` : ""}\nendif;`,
  forRangeEmit: (n, f, t, b) => `for ${n} (${f}, ${t}, 1);\n${indentBody(b)}\nendfor;`,
  forEachEmit: () => "// slop T2: forEach has no GAUSS form in this subset",
  whileEmit: (c, b) => `do while ${c};\n${indentBody(b)}\nendo;`,
  comment: "//", matrix: true,
  scans: [
    [/\b(ols|glm|qprog|sqpSolve|dllcall)\s*\(/i, "T2", "gauss/estimation", "GAUSS estimation/solver library call not in subset"],
    [/\bstruct\b/, "T2", "gauss/struct", "GAUSS struct not in subset"],
    [/\.\^|\.\*|\.\//, "T1", "gauss/elementwise", "elementwise operator bridged to scalar operator; matrix shape not in IR"],
  ],
  preLift: extractEndFns(/proc\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*;/,
    ["if", "for", "do"], ["endif", "endfor", "endo", "endp"]),
  stmtHook: (chunk, h) => {
    const m = chunk.match(/^if\s+(.+?)\s*;\s*(.+)$/is);
    if (m) return null; // block form handled by sciBlockStmt via head if+then? no: gauss if has no then
    void h; return null;
  },
});
export const magma = sciPreset({
  id: "magma", name: "Magma", ext: ["magma"], sem: CAS_SEM,
  line: ["//"], block: [["/*", "*/"]], assign: ":=", term: ";",
  printEmit: (a) => `print ${a};`, printNames: ["print"],
  printStmt: /^print\s+(.+)$/s,
  trueLit: "true", falseLit: "false", nullLit: "0", eq: "eq", neq: "ne",
  andOr: ["and", "or", "not"], declKws: [],
  letEmit: (n, i) => i ? `${n} := ${i};` : `${n} := 0;`,
  fnEmit: (n, p, b) => `${n} := function(${p})\n${indentBody(b)}\nend function;`,
  retEmit: (v) => `return ${v ?? ""};`.replace(" ;", ";"),
  ifEmit: stdIf("end if"), whileEmit: stdWhile("end while"),
  forRangeEmit: stdForIn("end for"), forEachEmit: stdForEach("end for"),
  comment: "//",
  scans: [
    [/\b(PolynomialRing|Ideal|Groebner|Factorization|ClassGroup)\s*\(/, "T2", "magma/algebra", "Magma algebra object (ring/ideal) has no IR equivalent"],
    [/\bintrinsic\b/, "T2", "magma/intrinsic", "Magma intrinsic not in subset"],
    [/\bwhere\b/, "T2", "magma/where", "Magma where-clause not in subset"],
  ],
  preLift: chainPre(
    extractEndFns(/([A-Za-z_]\w*)\s*:=\s*function\s*\(([^)]*)\)/,
      ["if", "for", "while", "function"], ["end"]),
    extractExprFns(/([A-Za-z_]\w*)\s*:=\s*func\s*<\s*([^|]*)\|\s*(.+?)>\s*;/s),
  ),
});
export const maple = sciPreset({
  id: "maple", name: "Maple", ext: ["mpl", "mw"], sem: CAS_SEM,
  line: ["#"], block: [], assign: ":=", term: ";",
  printEmit: (a) => `print(${a});`, printNames: ["print", "printf"],
  trueLit: "true", falseLit: "false", nullLit: "NULL", eq: "=", neq: "<>",
  andOr: ["and", "or", "not"], declKws: ["local", "global"],
  letEmit: (n, i) => i ? `${n} := ${i};` : `${n} := 0;`,
  fnEmit: (n, p, b) => `${n} := proc(${p})\n${indentBody(b)}\nend proc;`,
  retEmit: (v) => `return ${v ?? ""};`.replace(" ;", ";"),
  ifEmit: stdIf("end if"), whileEmit: stdWhile("end do"),
  forRangeEmit: (n, f, t, b) => `for ${n} from ${f} to ${t} do\n${indentBody(b)}\nend do;`,
  forEachEmit: stdForEach("end do"),
  comment: "#",
  scans: [
    [/\b(int|diff|factor|solve|dsolve|series|limit|expand|simplify)\s*\(/, "T2", "maple/symbolic", "symbolic CAS operation has no IR equivalent"],
    [/\bmodule\b|\bwith\s*\(/, "T2", "maple/module", "Maple module/package not in subset"],
    [/'[A-Za-z_]\w*'/, "T1", "maple/uneval", "unevaluated name bridged to plain name"],
  ],
  preLift: chainPre(
    extractEndFns(/([A-Za-z_]\w*)\s*:=\s*proc\s*\(([^)]*)\)/,
      ["if", "for", "while", "proc"], ["end"]),
    extractExprFns(/([A-Za-z_]\w*)\s*:=\s*\(([^)]*)\)\s*->\s*(.+?);/s),
  ),
});
export const maxima = sciPreset({
  id: "maxima", name: "Maxima", ext: ["mac", "max"], sem: CAS_SEM,
  line: [], block: [["/*", "*/"]], assign: ":", term: ";",
  printEmit: (a) => `print(${a});`, printNames: ["print", "display"],
  trueLit: "true", falseLit: "false", nullLit: "false", eq: "=", neq: "#",
  andOr: ["and", "or", "not"], declKws: [],
  letEmit: (n, i) => i ? `${n} : ${i};` : `${n} : 0;`,
  fnEmit: (n, p, b) => {
    const ret = b.match(/^\s*return\((.+)\);$/m);
    return ret && b.trim().split("\n").length === 1
      ? `${n}(${p}) := ${ret[1]};`
      : `${n}(${p}) := block(\n${indentBody(b)}\n);`;
  },
  retEmit: (v) => `return(${v ?? ""});`,
  ifEmit: (c, t, e) => `if ${c} then ${t.replace(/;$/, "")}${e ? ` else ${e.replace(/;$/, "")}` : ""};`,
  forRangeEmit: (n, f, t, b) => `for ${n} : ${f} thru ${t} do ${b.replace(/;$/, "")};`,
  forEachEmit: () => "/* slop T2: forEach has no Maxima form in this subset */",
  whileEmit: (c, b) => `while ${c} do ${b.replace(/;$/, "")};`,
  comment: "/* */",
  scans: [
    [/\b(integrate|diff|factor|solve|taylor|limit|expand|ratsimp)\s*\(/, "T2", "maxima/symbolic", "symbolic CAS operation has no IR equivalent"],
    [/\bblock\s*\(/, "T1", "maxima/block", "block() bridged to statement sequence; local scoping not in IR"],
    [/\bkill\s*\(|\bassume\s*\(/, "T2", "maxima/assume", "symbol assumptions/kill not in subset"],
  ],
  preLift: chainPre(
    (src, h) => { // block-bodied fn
      const decls: Decl[] = []; let rest = src;
      const re = /([A-Za-z_]\w*)\(([^)]*)\)\s*:=\s*block\s*\(/;
      for (;;) {
        const m = rest.match(re);
        if (!m || m.index === undefined) break;
        const open = m.index + m[0].length - 1;
        const end = matchParen(rest, open);
        decls.push({ kind: "fn", name: m[1]!, params: h.params(m[2]!),
          body: h.stmts(rest.slice(open + 1, end - 1)) });
        rest = (rest.slice(0, m.index) + rest.slice(end).replace(/^\s*;/, "")).trim();
      }
      return [decls, rest];
    },
    extractExprFns(/([A-Za-z_]\w*)\(([^)]*)\)\s*:=\s*(.+?);/s),
  ),
  stmtHook: (chunk, h) => {
    const m = chunk.match(/^([A-Za-z_]\w*)\s*:\s*(.+)$/s);
    if (m && !chunk.includes(":="))
      return [{ kind: "assign", target: nameE(m[1]!), op: "=", value: h.expr(m[2]!) }];
    return null;
  },
});
export const minizinc = sciPreset({
  id: "minizinc", name: "MiniZinc", ext: ["mzn"], sem: SOLVER_SEM,
  line: ["%"], block: [["/*", "*/"]], assign: "=", term: ";",
  printEmit: (a) => `output [${a}];`, printNames: ["output"],
  printStmt: /^output\s*\[\s*(.+?)\s*\]$/s,
  trueLit: "true", falseLit: "false", nullLit: "0", eq: "=", neq: "!=",
  andOr: ["/\\", "\\/", "not"], declKws: [],
  letEmit: (n, i) => i ? `int: ${n} = ${i};` : `int: ${n} = 0;`,
  fnEmit: (n, p, b) => {
    const ret = b.match(/^\s*return (.+);$/m);
    const ps = p.split(",").map((x) => `int: ${x.trim()}`).join(", ");
    return ret && b.trim().split("\n").length === 1
      ? `function int: ${n}(${ps}) = ${ret[1]};`
      : `% slop T2: multi-statement fn ${n} has no MiniZinc form`;
  },
  retEmit: (v) => `return ${v ?? ""};`,
  ifEmit: (c, t, e) => `if ${c} then ${t.replace(/;$/, "")}${e ? ` else ${e.replace(/;$/, "")}` : ""} endif;`,
  forRangeEmit: () => "% slop T2: for loop has no MiniZinc form in this subset",
  forEachEmit: () => "% slop T2: for loop has no MiniZinc form in this subset",
  whileEmit: () => "% slop T2: while has no MiniZinc form in this subset",
  comment: "%",
  scans: [
    [/\bconstraint\b/, "T2", "minizinc/constraint", "solver constraint has no IR equivalent"],
    [/\bsolve\b/, "T2", "minizinc/solve", "solve item has no IR equivalent"],
    [/\bvar\b/, "T1", "minizinc/var", "decision variable bridged to a binding; solver domain not in IR"],
    [/\bforall\s*\(|\bcomprehension\b/, "T2", "minizinc/forall", "forall/comprehension over index sets not in subset"],
    [/::\s*[a-z_]/, "T2", "minizinc/annotation", "MiniZinc annotation not in subset"],
  ],
  preLift: extractExprFns(/function\s+[A-Za-z_][\w ]*:\s*([A-Za-z_]\w*)\s*\(([^)]*)\)\s*=\s*(.+?);/s),
  stmtHook: (chunk, h) => {
    let m = chunk.match(/^(?:var\s+)?[A-Za-z_][\w ]*:\s*([A-Za-z_]\w*)\s*(?:=\s*(.+))?$/s);
    if (m) return [{ kind: "let", name: m[1]!, mutable: true,
      init: m[2] ? h.expr(m[2]) : undefined }];
    m = chunk.match(/^let\s*\{[^}]*\}\s*in\s*(.+)$/s);
    if (m) { h.once("T2", "minizinc/let", "let-expression not in subset"); return [{ kind: "native", source: chunk, lang: "minizinc" }]; }
    return null;
  },
});
export const opl = sciPreset({
  id: "opl", name: "OPL", ext: [], sem: SOLVER_SEM,
  line: ["//"], block: [["/*", "*/"]], assign: "=", term: ";",
  printEmit: (a) => `execute { writeln(${a}); }`, printNames: ["writeln", "write"],
  trueLit: "1", falseLit: "0", nullLit: "0", eq: "==", neq: "!=",
  andOr: ["&&", "||", "!"], declKws: ["int", "float", "string", "boolean"],
  letEmit: (n, i) => i ? `int ${n} = ${i};` : `int ${n} = 0;`,
  fnEmit: null, retEmit: () => "// slop T2: return has no OPL form",
  ifEmit: () => "// slop T2: if has no OPL form in this subset",
  forRangeEmit: () => "// slop T2: for has no OPL form in this subset",
  forEachEmit: () => "// slop T2: forall has no OPL form in this subset",
  whileEmit: () => "// slop T2: while has no OPL form in this subset",
  comment: "//",
  scans: [
    [/\b(minimize|maximize)\b/, "T2", "opl/objective", "solver objective has no IR equivalent"],
    [/\bsubject\s+to\b/, "T2", "opl/constraint", "solver constraint has no IR equivalent"],
    [/\bdvar\b/, "T1", "opl/dvar", "decision variable bridged to a binding; solver domain not in IR"],
    [/\bforall\s*\(/, "T2", "opl/forall", "forall over index sets not in subset"],
    [/\bexecute\b/, "T1", "opl/execute", "execute block bridged to top-level statements"],
  ],
  preLift: (src, h) => {
    void h;
    const unwrapped = src.replace(/execute\s*\{([\s\S]*?)\}/g, "$1");
    return [[], unwrapped];
  },
  stmtHook: (chunk, h) => {
    const m = chunk.match(/^(?:dvar\s+)?(?:int|float|string|boolean)\s+([A-Za-z_]\w*)\s*(?:=\s*(.+))?$/s);
    if (m) return [{ kind: "let", name: m[1]!, mutable: true,
      init: m[2] ? h.expr(m[2]) : undefined }];
    return null;
  },
});

export const ox = sciPreset({
  id: "ox", name: "Ox", ext: ["ox"], sem: STAT_SEM,
  line: ["//"], block: [["/*", "*/"]], assign: "=", term: ";",
  printEmit: (a) => `println(${a});`, printNames: ["println", "print"],
  trueLit: "TRUE", falseLit: "FALSE", nullLit: "0", eq: "==", neq: "!=",
  declKws: ["decl"],
  letEmit: (n, i) => i ? `decl ${n} = ${i};` : `decl ${n};`,
  fnEmit: (n, p, b) => `${n}(${p.split(",").map((x) => x.trim() ? `const ${x.trim()}` : x).join(", ")})\n{\n${indentBody(b)}\n}`,
  retEmit: (v) => `return ${v ?? ""};`.replace(" ;", ";"),
  ifEmit: (c, t, e) => `if (${c}) {\n${indentBody(t)}\n}${e ? ` else {\n${indentBody(e)}\n}` : ""}`,
  forRangeEmit: (n, f, t, b) => `for (decl ${n} = ${f}; ${n} <= ${t}; ++${n}) {\n${indentBody(b)}\n}`,
  forEachEmit: () => "// slop T2: forEach has no Ox form in this subset",
  whileEmit: (c, b) => `while (${c}) {\n${indentBody(b)}\n}`,
  comment: "//", matrix: true,
  scans: [
    [/#import|#include/, "T2", "ox/import", "Ox import not in subset"],
    [/\bclass\b/, "T2", "ox/class", "Ox class not in subset"],
    [/\b(delete|new)\b/, "T2", "ox/object", "Ox object allocation not in subset"],
  ],
  preLift: (src, h) => {
    const decls: Decl[] = []; let rest = src;
    const re = /(?:^|\n)\s*([A-Za-z_]\w*)\s*\(([^)]*)\)\s*\{/;
    for (;;) {
      const m = rest.match(re);
      if (!m || m.index === undefined) break;
      const braceAt = m.index + m[0].length - 1;
      const [inner, after] = takeBraced(rest.slice(braceAt));
      let innerM = inner, prevM = "";
      while (prevM !== innerM) { // matrix [1,2;3,4] -> nested array
        prevM = innerM;
        innerM = innerM.replace(/\[([^\[\]]*);([^\[\]]*)\]/g, "[[$1],[$2]]");
      }
      const bp = new BraceParser(innerM, { lang: "ox", types: SCI_TYPES,
        letKws: ["decl"], powCaret: true,
        liftCalls: { println: "print", print: "print" },
        keywords: { TRUE: { kind: "bool", value: true }, FALSE: { kind: "bool", value: false } } },
        h.losses);
      const body = bp.stmts();
      if (m[1] === "main") decls.push({ kind: "fn", name: "_main", params: [], body });
      else decls.push({ kind: "fn", name: m[1]!, params: h.params(m[2]!), body });
      rest = (rest.slice(0, m.index) + "\n" + after).trim();
    }
    return [decls, rest];
  },
  mainWrap: (b) => `main()\n{\n${indentBody(b)}\n}`,
});
export const pariGp = sciPreset({
  id: "pari-gp", name: "PARI/GP", ext: ["gp"], sem: CAS_SEM,
  line: ["\\\\"], block: [["/*", "*/"]], assign: "=", term: ";",
  printEmit: (a) => `print(${a});`, printNames: ["print", "print1"],
  trueLit: "1", falseLit: "0", nullLit: "0", eq: "==", neq: "!=",
  andOr: ["&&", "||", "!"], declKws: ["local", "my"],
  letEmit: (n, i) => i ? `local(${n} = ${i});` : `local(${n});`,
  fnEmit: (n, p, b) => {
    const ret = b.match(/^\s*return\((.+)\);$/m);
    return ret && b.trim().split("\n").length === 1
      ? `${n}(${p}) = ${ret[1]};`
      : `${n}(${p}) = {\n${indentBody(b)}\n};`;
  },
  retEmit: (v) => `return(${v ?? ""});`,
  ifEmit: (c, t, e) => `if(${c}, ${t.replace(/;$/, "")}${e ? `, ${e.replace(/;$/, "")}` : ""});`,
  forRangeEmit: (n, f, t, b) => `for(${n} = ${f}, ${t}, ${b.replace(/;$/, "")});`,
  forEachEmit: () => "/* slop T2: forEach has no PARI/GP form in this subset */",
  whileEmit: (c, b) => `while(${c}, ${b.replace(/;$/, "")});`,
  comment: "\\\\",
  scans: [
    [/\b(factor|bnfinit|ellinit|galoisinit|polgalois|quadclassunit)\s*\(/, "T2", "pari-gp/number-theory", "PARI number-theory object has no IR equivalent"],
    [/\bMod\s*\(|\bO\s*\(/, "T2", "pari-gp/modular", "modular/p-adic GP type not in subset"],
    [/\\[a-z]\b/, "T2", "pari-gp/meta", "GP meta-command not in subset"],
  ],
  preLift: chainPre(
    (src, h) => { // brace-bodied fn
      const decls: Decl[] = []; let rest = src;
      const re = /([A-Za-z_]\w*)\(([^)]*)\)\s*=\s*\{/;
      for (;;) {
        const m = rest.match(re);
        if (!m || m.index === undefined) break;
        const braceAt = m.index + m[0].length - 1;
        const [inner, after] = takeBraced(rest.slice(braceAt));
        decls.push({ kind: "fn", name: m[1]!, params: h.params(m[2]!),
          body: h.stmts(inner) });
        rest = (rest.slice(0, m.index) + after.replace(/^\s*;/, "")).trim();
      }
      return [decls, rest];
    },
    extractExprFns(/([A-Za-z_]\w*)\(([^)]*)\)\s*=\s*(.+?);/s),
  ),
  stmtHook: (chunk, h) => {
    let m = chunk.match(/^(?:local|my)\s*\(\s*([A-Za-z_]\w*)\s*(?:=\s*(.+))?\)$/s);
    if (m) return [{ kind: "let", name: m[1]!, mutable: true,
      init: m[2] ? h.expr(m[2]) : undefined }];
    m = chunk.match(/^if\s*\((.+)\)$/s);
    if (m) {
      const parts = splitTop(m[1]!, ",");
      if (parts.length >= 2) return [{ kind: "if", cond: h.expr(parts[0]!),
        then: h.stmts(parts[1]!), else: parts[2] ? h.stmts(parts[2]) : undefined }];
    }
    m = chunk.match(/^for\s*\(\s*([A-Za-z_]\w*)\s*=\s*(.+)\)$/s);
    if (m) {
      const parts = splitTop(m[2]!, ",");
      if (parts.length >= 3) return [{ kind: "forRange", name: m[1]!,
        from: h.expr(parts[0]!), to: h.expr(parts[1]!), inclusive: true,
        body: h.stmts(parts.slice(2).join(";")) }];
    }
    m = chunk.match(/^while\s*\((.+)\)$/s);
    if (m) {
      const parts = splitTop(m[1]!, ",");
      if (parts.length >= 2) return [{ kind: "while", cond: h.expr(parts[0]!),
        body: h.stmts(parts.slice(1).join(";")) }];
    }
    return null;
  },
});
export const sage = sciPreset({
  id: "sage", name: "SageMath", ext: ["sage"], sem: CAS_SEM,
  line: ["#"], block: [], assign: "=", term: "",
  printEmit: (a) => `print(${a})`, printNames: ["print"],
  trueLit: "True", falseLit: "False", nullLit: "None", eq: "==", neq: "!=",
  andOr: ["and", "or", "not"], declKws: [],
  letEmit: (n, i) => i ? `${n} = ${i}` : `${n} = 0`,
  fnEmit: (n, p, b) => `def ${n}(${p}):\n${indentBody(b)}`,
  retEmit: (v) => `return ${v ?? ""}`.trim(),
  ifEmit: (c, t, e) => `if ${c}:\n${indentBody(t)}${e ? `\nelse:\n${indentBody(e)}` : ""}`,
  forRangeEmit: (n, f, t, b) => `for ${n} in range(${f}, (${t}) + 1):\n${indentBody(b)}`,
  forEachEmit: (n, it, b) => `for ${n} in ${it}:\n${indentBody(b)}`,
  whileEmit: (c, b) => `while ${c}:\n${indentBody(b)}`,
  comment: "#",
  scans: [
    [/\bvar\s*\(|\bSR\b|\bsymbolic\b/, "T2", "sage/symbolic", "symbolic variable/expression has no IR equivalent"],
    [/\b(integrate|diff|factor|solve|taylor|limit)\s*\(/, "T2", "sage/symbolic-op", "symbolic CAS operation has no IR equivalent"],
    [/[A-Za-z_]\w*\.<[A-Za-z_]/, "T2", "sage/ring", "Sage ring construction (R.<x>) not in subset"],
    [/\bZZ\b|\bQQ\b|\bRR\b|\bCC\b/, "T1", "sage/parent", "Sage parent ring bridged away; numeric IR kept"],
  ],
  preLift: (src, h) => {
    // indentation blocks: def/if/for/while headers + indented bodies
    const lines = src.split("\n");
    const decls: Decl[] = []; const mainStmts: Stmt[] = [];
    const parseBlock = (start: number, indent: number): [Stmt[], number] => {
      const body: Stmt[] = []; let i = start;
      while (i < lines.length) {
        const line = lines[i]!;
        if (!trim(line)) { i++; continue; }
        const ind = line.match(/^\s*/)![0].length;
        if (ind <= indent) break;
        const [stmts, next] = sageLine(lines, i, ind, h, parseBlock);
        body.push(...stmts); i = next;
      }
      return [body, i];
    };
    let i = 0;
    while (i < lines.length) {
      const line = lines[i]!;
      const m = line.match(/^def\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*:/);
      if (m) {
        const [body, next] = parseBlock(i + 1, 0);
        decls.push({ kind: "fn", name: m[1]!, params: h.params(m[2]!), body });
        i = next; continue;
      }
      if (/^(if|for|while)\b/.test(trim(line))) {
        const [stmts, next] = sageLine(lines, i, 0, h, parseBlock);
        mainStmts.push(...stmts);
        i = next; continue;
      }
      if (trim(line)) mainStmts.push(...h.stmts(line));
      i++;
    }
    if (mainStmts.length)
      decls.push({ kind: "fn", name: "_main", params: [], body: mainStmts });
    return [decls, ""];
  },
});
function sageLine(lines: string[], i: number, indent: number, h: SciHelp,
  parseBlock: (start: number, indent: number) => [Stmt[], number]): [Stmt[], number] {
  const line = trim(lines[i]!);
  let m: RegExpMatchArray | null;
  if ((m = line.match(/^if\s+(.+):$/))) {
    const [then, next] = parseBlock(i + 1, indent);
    let els: Stmt[] | undefined; let end = next;
    if (next < lines.length && trim(lines[next]!) === "else:") {
      const [e, n2] = parseBlock(next + 1, indent); els = e; end = n2;
    } else if (next < lines.length && /^elif\s+.+:$/.test(trim(lines[next]!))) {
      const synth = [...lines];
      synth[next] = lines[next]!.replace(/elif/, "if");
      const [e, n2] = sageLine(synth, next, indent, h, parseBlock);
      els = e; end = n2;
    }
    return [[{ kind: "if", cond: h.expr(m[1]!), then, else: els }], end];
  }
  if ((m = line.match(/^for\s+([A-Za-z_]\w*)\s+in\s+range\((.+)\):$/))) {
    const parts = splitTop(m[2]!, ",");
    const [body, next] = parseBlock(i + 1, indent);
    const rawTo = parts.length > 1 ? parts[1]! : parts[0]!;
    const toM = rawTo.match(/^\((.+)\)\s*\+\s*1$/s);
    const to = toM ? h.expr(toM[1]!)
      : (() => { const e = h.expr(rawTo);
          return e.kind === "int" ? intE(e.value - 1) : binE("-", e, intE(1)); })();
    return [[{ kind: "forRange", name: m[1]!,
      from: parts.length > 1 ? h.expr(parts[0]!) : intE(0), to,
      inclusive: true, body }], next];
  }
  if ((m = line.match(/^for\s+([A-Za-z_]\w*)\s+in\s+(.+):$/))) {
    const [body, next] = parseBlock(i + 1, indent);
    return [[{ kind: "forEach", name: m[1]!, iter: h.expr(m[2]!), body }], next];
  }
  if ((m = line.match(/^while\s+(.+):$/))) {
    const [body, next] = parseBlock(i + 1, indent);
    return [[{ kind: "while", cond: h.expr(m[1]!), body }], next];
  }
  return [h.stmts(line), i + 1];
}
export const sas = sciPreset({
  id: "sas", name: "SAS", ext: ["sas"], sem: STAT_SEM,
  line: ["*"], block: [["/*", "*/"]], assign: "=", term: ";",
  printEmit: (a) => `put ${a};`, printNames: ["put"],
  printStmt: /^put\s+(.+)$/is,
  trueLit: "1", falseLit: "0", nullLit: ".", eq: "=", neq: "^=",
  andOr: ["and", "or", "not"], declKws: [],
  letEmit: (n, i) => i ? `${n} = ${i};` : `${n} = .;`,
  fnEmit: null, retEmit: () => "* slop T2: return has no SAS DATA-step form",
  ifEmit: (c, t, e) => `if ${c} then do;\n${indentBody(t)}\nend;${e ? ` else do;\n${indentBody(e)}\nend;` : ""}`,
  forRangeEmit: (n, f, t, b) => `do ${n} = ${f} to ${t};\n${indentBody(b)}\nend;`,
  forEachEmit: () => "* slop T2: forEach has no SAS form in this subset",
  whileEmit: (c, b) => `do while (${c});\n${indentBody(b)}\nend;`,
  comment: "*",
  scans: [
    [/^\s*proc\s+\w+/im, "T2", "sas/proc", "SAS PROC step (dataset procedure) has no IR equivalent"],
    [/%macro|%let|%put/i, "T2", "sas/macro", "SAS macro language not in subset"],
    [/\b(set|merge|by|where)\s+\w+\s*;/i, "T2", "sas/dataset", "SAS dataset read/merge not in subset"],
    [/\bdata\b/i, "T1", "sas/data-step", "DATA step bridged to top-level statements; dataset output not in IR"],
  ],
  preLift: (src) => [[], src.replace(/^\s*data\s+[\w.]+;?/gim, "")
    .replace(/^\s*run\s*;/gim, "")],
  stmtHook: (chunk, h) => {
    let m = chunk.match(/^do\s+while\s*\((.+)\)$/is);
    if (m) return null; // handled as block below via topHook path
    m = chunk.match(/^length\s+/i);
    if (m) { h.once("T1", "sas/length", "LENGTH declaration bridged away"); return [{ kind: "comment", text: chunk }]; }
    return null;
  },
});
export const scilab = sciPreset({
  id: "scilab", name: "Scilab", ext: ["sci", "sce"], sem: STAT_SEM,
  line: ["//"], block: [], assign: "=", term: ";",
  printEmit: (a) => `disp(${a});`, printNames: ["disp", "mprintf"],
  trueLit: "%t", falseLit: "%f", nullLit: "[]", eq: "==", neq: "<>",
  andOr: ["&", "|", "~"], declKws: [],
  letEmit: (n, i) => i ? `${n} = ${i};` : `${n} = 0;`,
  fnEmit: (n, p, b) => `function result = ${n}(${p})\n${indentBody(
    b.replace(/^(\s*)return (.+);$/gm, "$1result = $2;"))}\nendfunction`,
  retEmit: (v) => `return ${v ?? ""};`.replace(" ;", ";"),
  ifEmit: stdIf("end"), whileEmit: (c, b) => `while ${c}\n${indentBody(b)}\nend;`,
  forRangeEmit: (n, f, t, b) => `for ${n} = ${f}:${t}\n${indentBody(b)}\nend;`,
  forEachEmit: (n, it, b) => `for ${n} = ${it}\n${indentBody(b)}\nend;`,
  comment: "//", matrix: true,
  scans: [
    [/\b(ode|fft|spec|bode|syslin|execstr|evstr)\s*\(/, "T2", "scilab/numeric", "Scilab numeric/signal library call not in subset"],
    [/\.\^|\.\*|\.\//, "T1", "scilab/elementwise", "elementwise operator bridged to scalar operator; matrix shape not in IR"],
    [/%[a-z]\b/, "T1", "scilab/constant", "Scilab %constant bridged to a name/bool"],
  ],
  preLift: (src, h) => {
    const decls: Decl[] = []; let rest = src;
    const re = /function\s+(?:([A-Za-z_]\w*)\s*=\s*)?([A-Za-z_]\w*)\s*\(([^)]*)\)/;
    for (;;) {
      const m = rest.match(re);
      if (!m || m.index === undefined) break;
      const { then, rest: after } = blockSplit(
        rest.slice(m.index + m[0].length), ["if", "for", "while", "function"],
        ["end", "endfunction"]);
      const outVar = m[1] ?? "result";
      const body = h.stmts(then).map((s) =>
        s.kind === "assign" && s.target.kind === "name" && s.target.name === outVar
          ? { kind: "return" as const, value: s.value } : s);
      decls.push({ kind: "fn", name: m[2]!, params: h.params(m[3]!), body });
      rest = (rest.slice(0, m.index) + "\n" + after).trim();
    }
    return [decls, rest];
  },
  mainWrap: undefined,
});
export const singular = sciPreset({
  id: "singular", name: "Singular", ext: ["sing"], sem: CAS_SEM,
  line: ["//"], block: [["/*", "*/"]], assign: "=", term: ";",
  printEmit: (a) => `print(${a});`, printNames: ["print"],
  trueLit: "1", falseLit: "0", nullLit: "0", eq: "==", neq: "!=",
  andOr: ["&&", "||", "!"], declKws: ["int", "string", "list", "number"],
  letEmit: (n, i) => i ? `int ${n} = ${i};` : `int ${n};`,
  fnEmit: (n, p, b) => `proc ${n}(${p.split(",").map((x) => x.trim() ? `int ${x.trim()}` : x).join(", ")})\n{\n${indentBody(
    b.replace(/^(\s*)return (.+);$/gm, "$1return($2);"))}\n}`,
  retEmit: (v) => `return(${v ?? ""});`,
  ifEmit: (c, t, e) => `if (${c}) {\n${indentBody(t)}\n}${e ? ` else {\n${indentBody(e)}\n}` : ""}`,
  forRangeEmit: (n, f, t, b) => `for (int ${n} = ${f}; ${n} <= ${t}; ${n}++) {\n${indentBody(b)}\n}`,
  forEachEmit: () => "// slop T2: forEach has no Singular form in this subset",
  whileEmit: (c, b) => `while (${c}) {\n${indentBody(b)}\n}`,
  comment: "//",
  scans: [
    [/\bring\b|\bideal\b|\bpoly\b|\bmodule\b/, "T2", "singular/ring", "Singular ring/ideal/poly object has no IR equivalent"],
    [/\b(groebner|std|slimgb|factorize|eliminate)\s*\(/, "T2", "singular/groebner", "Gröbner-basis computation has no IR equivalent"],
    [/\bLIB\s*\(/, "T2", "singular/lib", "Singular library load not in subset"],
  ],
  preLift: (src, h) => {
    const decls: Decl[] = []; let rest = src;
    const re = /proc\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*\{/;
    for (;;) {
      const m = rest.match(re);
      if (!m || m.index === undefined) break;
      const braceAt = m.index + m[0].length - 1;
      const [inner, after] = takeBraced(rest.slice(braceAt));
      const bp = new BraceParser(inner, { lang: "singular", types: SCI_TYPES,
        typeFirst: true, powCaret: true, liftCalls: { print: "print" },
        keywords: { true: { kind: "bool", value: true }, false: { kind: "bool", value: false } } },
        h.losses);
      decls.push({ kind: "fn", name: m[1]!,
        params: h.params(m[2]!.replace(/\b(int|string|list|number)\s+/g, "")),
        body: bp.stmts() });
      rest = (rest.slice(0, m.index) + "\n" + after).trim();
    }
    return [decls, rest];
  },
});
export const spss = sciPreset({
  id: "spss", name: "SPSS Syntax", ext: ["sps"], sem: STAT_SEM,
  line: ["*"], block: [], assign: "=", term: ".",
  printEmit: (a) => `PRINT ${a}.`, printNames: ["PRINT"],
  printStmt: /^PRINT\s+(.+)$/is,
  trueLit: "1", falseLit: "0", nullLit: "$SYSMIS", eq: "=", neq: "<>",
  andOr: ["AND", "OR", "NOT"], declKws: [],
  letEmit: (n, i) => i ? `COMPUTE ${n} = ${i}.` : `COMPUTE ${n} = 0.`,
  fnEmit: null, retEmit: () => "* slop T2: return has no SPSS form",
  ifEmit: (c, t, e) => `DO IF (${c}).\n${t}${e ? `\nELSE.\n${e}` : ""}\nEND IF.`,
  forRangeEmit: (n, f, t, b) => `LOOP ${n} = ${f} TO ${t}.\n${b}\nEND LOOP.`,
  forEachEmit: () => "* slop T2: forEach has no SPSS form in this subset",
  whileEmit: () => "* slop T2: while has no SPSS form in this subset",
  comment: "*",
  scans: [
    [/\b(DESCRIPTIVES|REGRESSION|FREQUENCIES|CROSSTABS|T-TEST|ANOVA|FACTOR)\b/i, "T2", "spss/procedure", "SPSS statistical procedure has no IR equivalent"],
    [/BEGIN\s+PROGRAM/i, "T2", "spss/program", "SPSS embedded program block not in subset"],
    [/\bEXECUTE\b/i, "T1", "spss/execute", "EXECUTE trigger bridged away; statements kept"],
    [/\bGET\s+FILE\b|\bDATA\s+LIST\b/i, "T2", "spss/data", "SPSS dataset read not in subset"],
  ],
  stmtHook: (chunk, h) => {
    let m = chunk.match(/^COMPUTE\s+([A-Za-z_]\w*)\s*=\s*(.+)$/is);
    if (m) return [{ kind: "let", name: m[1]!, mutable: true, init: h.expr(m[2]!) }];
    m = chunk.match(/^IF\s*\((.+)\)\s+([A-Za-z_]\w*)\s*=\s*(.+)$/is);
    if (m) return [{ kind: "if", cond: h.expr(m[1]!),
      then: [{ kind: "assign", target: nameE(m[2]!), op: "=", value: h.expr(m[3]!) }] }];
    if (/^EXECUTE$/i.test(trim(chunk))) return []; // T1 scanned: trigger bridged away
    return null;
  },
});
export const stata = sciPreset({
  id: "stata", name: "Stata", ext: ["do", "ado"], sem: STAT_SEM,
  line: ["*"], block: [["/*", "*/"]], assign: "=", term: "",
  printEmit: (a) => `display ${a}`, printNames: ["display", "di"],
  printStmt: /^(?:display|di)\s+(.+)$/s,
  trueLit: "1", falseLit: "0", nullLit: ".", eq: "==", neq: "!=",
  andOr: ["&", "|", "!"], declKws: [],
  letEmit: (n, i) => i ? `scalar ${n} = ${i}` : `scalar ${n} = 0`,
  fnEmit: (n, p, b) => `program define ${n}\n${indentBody(
    (p ? `args ${p.replace(/,/g, "")}\n` : "") + b)}\nend`,
  retEmit: (v) => `return scalar result = ${v ?? "0"}`,
  ifEmit: (c, t, e) => `if ${c} {\n${indentBody(t)}\n}${e ? ` else {\n${indentBody(e)}\n}` : ""}`,
  forRangeEmit: (n, f, t, b) => `forvalues ${n} = ${f}/${t} {\n${indentBody(b)}\n}`,
  forEachEmit: (n, it, b) => `foreach ${n} in ${it} {\n${indentBody(b)}\n}`,
  whileEmit: (c, b) => `while ${c} {\n${indentBody(b)}\n}`,
  comment: "*",
  scans: [
    [/\b(regress|logit|probit|ttest|summarize|tabulate|use|save|merge)\b/, "T2", "stata/command", "Stata dataset/statistical command has no IR equivalent"],
    [/\bmata\b/i, "T2", "stata/mata", "Mata matrix language not in subset"],
    [/\bgenerate\b|\bgen\b/, "T1", "stata/generate", "dataset variable bridged to a scalar binding; rows not in IR"],
    [/`[A-Za-z_]\w*'/, "T2", "stata/macro", "Stata local-macro expansion not in subset"],
  ],
  preLift: (src, h) => {
    const decls: Decl[] = []; let rest = src;
    const re = /program\s+define\s+([A-Za-z_]\w*)\s*\n([\s\S]*?)\nend\b/;
    for (;;) {
      const m = rest.match(re);
      if (!m || m.index === undefined) break;
      let bodySrc = m[2]!;
      const argsM = bodySrc.match(/^\s*args\s+(.+)$/m);
      const params = argsM ? argsM[1]!.trim().split(/\s+/).map((name) => ({ name })) : [];
      bodySrc = bodySrc.replace(/^\s*args\s+.+$/m, "");
      decls.push({ kind: "fn", name: m[1]!, params, body: h.stmts(bodySrc) });
      rest = (rest.slice(0, m.index) + "\n" + rest.slice(m.index + m[0].length)).trim();
    }
    return [decls, rest];
  },
  stmtHook: (chunk, h) => {
    let m = chunk.match(/^(?:scalar|local|generate|gen)\s+([A-Za-z_]\w*)\s*=\s*(.+)$/s);
    if (m) return [{ kind: "let", name: m[1]!, mutable: true, init: h.expr(m[2]!) }];
    m = chunk.match(/^return\s+scalar\s+\w+\s*=\s*(.+)$/s);
    if (m) return [{ kind: "return", value: h.expr(m[1]!) }];
    return null;
  },
});

// ============================================================ chain / SPIR-V
const CHAIN_SEM: Semantics = { intOverflow: "wrap", division: "trunc",
  truthiness: "strict-bool", null: "none", string: "bytes", async: "none", memory: "manual" };
function braceFnPreset(opts: {
  id: string; name: string; ext: string[]; sem: Semantics;
  headerRe: RegExp; // groups: name, params, ret?
  fnEmit: (d: Extract<Decl, { kind: "fn" }>, body: string) => string;
  stmtEmit: (ss: Stmt[], losses: Losses) => string;
  liftCfg: LiftCfg; scans: Scan[]; comment: string;
  caps?: { float?: boolean; string?: boolean; null?: boolean };
  mainEmit?: (body: string) => string;
  constEmit?: (name: string, value: string) => string;
  topLevelMain?: boolean;
}): LanguagePreset {
  return definePreset({
    schema: "slop.preset/1", id: `lang/${opts.id}`, name: opts.name,
    extensions: opts.ext, semantics: opts.sem,
    lift(source) {
      const losses = new Losses();
      const once = makeOnce(losses);
      let src = stripComments(source, ["//"], [["/*", "*/"]]);
      runScans(src, opts.scans, once);
      const decls: Decl[] = [];
      if (opts.constEmit) {
        src = src.replace(/^const\s+([A-Za-z_]\w*)\s*=\s*([^;]+);/gm,
          (_m, n: string, v: string) => {
            decls.push({ kind: "const", name: n,
              value: parseExprStr(v, opts.liftCfg, losses) });
            return "";
          });
      }
      for (;;) {
        const m = src.match(opts.headerRe);
        if (!m || m.index === undefined) break;
        const braceAt = src.indexOf("{", m.index + m[0].length - 1);
        if (braceAt < 0) break;
        const [inner, after] = takeBraced(src.slice(braceAt));
        const bp = new BraceParser(inner, opts.liftCfg, losses);
        const params = splitTop(m[2] ?? "", ",").filter(Boolean).map((p) => {
          const pm = p.match(/^(?:[A-Za-z_][\w<> ]*?\s+)?([A-Za-z_]\w*)\s*(?::\s*([A-Za-z_][\w<> ]*))?$/);
          return pm ? { name: pm[1]!, type: pm[2] ? SCI_TYPES[trim(pm[2])] : undefined }
                    : { name: trim(p) };
        });
        const body = bp.stmts();
        // Yul `-> result`: named return var is the function result
        if (m[3] && !body.some((st) => st.kind === "return"))
          body.push({ kind: "return", value: nameE(m[3]) });
        decls.push({ kind: "fn", name: m[1]!, params, body });
        src = (src.slice(0, m.index) + "\n" + after).trim();
      }
      const rest = trim(src.replace(/^[;}\s]+|[;}\s]+$/g, ""));
      if (rest && opts.topLevelMain) {
        try {
          const bp = new BraceParser(rest, opts.liftCfg, losses);
          decls.push({ kind: "fn", name: "_main", params: [], body: bp.stmts() });
        } catch {
          once("T2", `${opts.id}/toplevel`,
            `top-level construct not in subset: ${rest.slice(0, 60)}`);
          decls.push(nativeDecl(losses, opts.id, "toplevel", rest,
            "top-level construct not in subset"));
        }
      } else if (rest) {
        once("T2", `${opts.id}/toplevel`, `top-level construct not in subset: ${rest.slice(0, 60)}`);
        decls.push(nativeDecl(losses, opts.id, "toplevel", rest,
          "top-level construct not in subset"));
      }
      return { module: { decls }, losses };
    },
    emit(module0) {
      const losses = new Losses();
      const nested = lowerNestedDecls(module0, opts.id, losses, {
        repr: "array", enum: !!opts.constEmit });
      const module = expandCompoundAssign(stubUnsupported(nested, opts.id,
        losses, { lambda: false, map: false,
          placeholder: { kind: "int", value: 0 } }), { all: true });
      scanEmit(module, { lang: opts.id, string: opts.caps?.string ?? true,
        float: opts.caps?.float ?? false,
        map: false, lambda: false, null: opts.caps?.null ?? false,
        noStmts: ["try", "throw"] }, losses);
      const parts: string[] = [];
      for (const d of module.decls) {
        if (d.kind === "const" && opts.constEmit) {
          parts.push(opts.constEmit(d.name,
            makeExpr({ trueLit: "true", falseLit: "false",
              nullLit: "null" })(d.value)));
        } else if (d.kind === "fn") {
          const body = opts.stmtEmit(d.body, losses);
          parts.push(d.name === "_main" || d.name === "main"
            ? (opts.mainEmit ? opts.mainEmit(body) : opts.fnEmit({ ...d, name: "main" }, body))
            : opts.fnEmit(d, body));
        } else if (d.kind === "comment") parts.push(`${opts.comment} ${d.text}`);
        else if (d.kind === "native" && d.lang === opts.id) {
          losses.t1(`${opts.id}/native-verbatim`, "native block emitted verbatim");
          parts.push(d.source);
        } else losses.t2(`${opts.id}/${d.kind}`,
          `${d.kind} declaration has no ${opts.name} form in this subset`);
      }
      return { code: parts.filter(Boolean).join("\n") + "\n", losses };
    },
  });
}
const braceStmts = (cfg: { expr: (e: Expr) => string; letKw: string;
  ret: (v?: string) => string; assign?: string; comment: string; printOk?: boolean;
  lang: string; loops: "squirrel" | "yul" | "none";
  ifForm?: (c: string, t: string, e?: string) => string }) =>
  (ss: Stmt[], losses: Losses): string => {
    const once = makeOnce(losses);
    const emit = (list: Stmt[]): string => list.map((s) => {
      switch (s.kind) {
        case "let": return `${cfg.letKw} ${s.name}${s.init ? ` = ${cfg.expr(s.init)}` : ""};`;
        case "assign":
          return s.op === "="
            ? `${cfg.expr(s.target)} ${cfg.assign ?? "="} ${cfg.expr(s.value)};`
            : `${cfg.expr(s.target)} ${cfg.assign ?? "="} ${cfg.expr(s.target)} ${s.op[0]} ${cfg.expr(s.value)};`;
        case "break": case "continue":
          if (cfg.loops === "none") {
            once("T2", `${cfg.lang}/${s.kind}`,
              `${cfg.lang} has no loops/${s.kind} in this subset; refused`);
            return `${cfg.comment} slop T2: ${s.kind}`;
          }
          return `${s.kind};`;
        case "return": return cfg.ret(s.value ? cfg.expr(s.value) : undefined);
        case "expr":
          if (isPrint(s)) {
            if (cfg.printOk) return `print(${s.expr.args.map(cfg.expr).join(", ")});`;
            once("T2", "chain/print", "no print/IO in contract subset");
            return `${cfg.comment} slop T2: print not emitted`;
          }
          return `${cfg.expr(s.expr)};`;
        case "if": return cfg.ifForm
          ? cfg.ifForm(cfg.expr(s.cond), emit(s.then), s.else ? emit(s.else) : undefined)
          : `if ${cfg.expr(s.cond)} {\n${indentBody(emit(s.then))}\n}${s.else ? ` else {\n${indentBody(emit(s.else))}\n}` : ""}`;
        case "while":
          if (cfg.loops === "none") {
            once("T2", `${cfg.lang}/while`, `${cfg.lang} has no while loop in this subset`);
            return `${cfg.comment} slop T2: while`;
          }
          return cfg.loops === "yul"
            ? `for {} ${cfg.expr(s.cond)} {} {\n${indentBody(emit(s.body))}\n}`
            : `while (${cfg.expr(s.cond)}) {\n${indentBody(emit(s.body))}\n}`;
        case "forRange": {
          if (cfg.loops === "none") {
            once("T2", `${cfg.lang}/forRange`, `${cfg.lang} has no for loop in this subset`);
            return `${cfg.comment} slop T2: forRange`;
          }
          const cmp = s.inclusive ? "<=" : "<";
          if (cfg.loops === "yul")
            return `for { let ${s.name} := ${cfg.expr(s.from)} } ` +
              `${s.inclusive ? "lt" : "lt"}(${s.name}, ${cfg.expr(s.to)}${s.inclusive ? " + 1" : ""}) ` +
              `{ ${s.name} := add(${s.name}, 1) } {\n${indentBody(emit(s.body))}\n}`;
          return `for (local ${s.name} = ${cfg.expr(s.from)}; ${s.name} ${cmp} ${cfg.expr(s.to)}; ${s.name}++) {\n${indentBody(emit(s.body))}\n}`;
        }
        case "forEach":
          if (cfg.loops !== "squirrel") {
            once("T2", `${cfg.lang}/forEach`, `${cfg.lang} has no forEach form in this subset`);
            return `${cfg.comment} slop T2: forEach`;
          }
          return `foreach (${s.name} in ${cfg.expr(s.iter)}) {\n${indentBody(emit(s.body))}\n}`;
        case "comment": return `${cfg.comment} ${s.text}`;
        case "native":
          once("T2", `native/${s.lang}`, `native ${s.lang} statement cannot emit here`);
          return `${cfg.comment} slop T2: native ${s.lang}`;
        default:
          once("T2", `chain/${s.kind}`, `${s.kind} has no contract-subset form`);
          return `${cfg.comment} slop T2: ${s.kind}`;
      }
    }).filter(Boolean).join("\n");
    return emit(ss);
  };
const chainExpr = (op: Record<string, string> = {}) => makeExpr({
  op: { "**": "^", ...op }, trueLit: "true", falseLit: "false", nullLit: "null",
});

export const aiken = braceFnPreset({
  id: "aiken", name: "Aiken", ext: ["ak"],
  sem: { ...CHAIN_SEM, memory: "gc", null: "option", string: "utf8" },
  headerRe: /(?:pub\s+)?fn\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*(?:->\s*[A-Za-z_][\w<> ]*)?\s*\{/,
  fnEmit: (d, body) => `pub fn ${d.name}(${d.params.map((p) => `${p.name}: Int`).join(", ")}) -> Int {\n${indentBody(
    body.replace(/^(\s*)return (.+);$/gm, "$1$2"))}\n}`,
  stmtEmit: braceStmts({ expr: chainExpr(), letKw: "let", comment: "//",
    lang: "aiken", loops: "none",
    ret: (v) => v ? `${v};` : "" }),
  liftCfg: { lang: "aiken", types: { Int: T.int, Bool: T.bool, ByteArray: T.string },
    letKws: ["let"], tailReturn: true, powCaret: true,
    keywords: { True: { kind: "bool", value: true }, False: { kind: "bool", value: false },
      true: { kind: "bool", value: true }, false: { kind: "bool", value: false } } },
  scans: [
    [/\bvalidator\b/, "T2", "aiken/validator", "validator entrypoint (datum/redeemer/context) has no IR equivalent"],
    [/\bexpect\b/, "T2", "aiken/expect", "expect pattern-match assertion not in subset"],
    [/\bwhen\b[\s\S]*?\bis\b/, "T2", "aiken/when", "when/is pattern matching not in subset"],
    [/\buse\s+[a-z_]+\//, "T1", "aiken/use", "module import bridged away; names kept unqualified"],
  ],
  comment: "//",
  constEmit: (n, v) => `const ${n} = ${v};`,
});
const yulExpr = (e: Expr): string => {
  const binops: Record<string, string> = { "+": "add", "-": "sub", "*": "mul",
    "/": "div", "%": "mod", "**": "exp", "<": "lt", ">": "gt", "==": "eq", "&&": "and", "||": "or" };
  if (e.kind === "binary" && binops[e.op])
    return `${binops[e.op]}(${yulExpr(e.left)}, ${yulExpr(e.right)})`;
  if (e.kind === "unary") return `not(${yulExpr(e.expr)})`;
  return makeExpr({ trueLit: "1", falseLit: "0", nullLit: "0" })(e);
};
export const yul = braceFnPreset({
  id: "yul", name: "Yul", ext: ["yul"],
  sem: { ...CHAIN_SEM, truthiness: "c-like" },
  headerRe: /function\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*(?:->\s*([A-Za-z_]\w*))?\s*\{/,
  fnEmit: (d, body) => `function ${d.name}(${d.params.map((p) => p.name).join(", ")}) -> result {\n${indentBody(
    body.replace(/^(\s*)return (.+);$/gm, "$1result := $2")
        .replace(/^(\s*)let result = (.+);$/gm, "$1result := $2")
        .replace(/^\s*result := result;?\n?/gm, ""))}\n}`,
  stmtEmit: braceStmts({ expr: yulExpr, letKw: "let", comment: "//", assign: ":=",
    lang: "yul", loops: "yul",
    ret: (v) => v ? `result := ${v}` : "",
    ifForm: (c, t, e) => e
      ? `switch ${c}\ncase 0 {\n${indentBody(e)}\n}\ndefault {\n${indentBody(t)}\n}`
      : `if ${c} {\n${indentBody(t)}\n}` }),
  liftCfg: { lang: "yul", types: {}, letKws: ["let"],
    keywords: { true: { kind: "bool", value: true }, false: { kind: "bool", value: false } },
    primaryHook: (p, once) => {
      // builtin add(a,b)/sub/mul/div/mod/lt/gt/eq -> binary; state ops T2
      const t = p.peek();
      const binops: Record<string, string> = { add: "+", sub: "-", mul: "*",
        div: "/", mod: "%", exp: "**", lt: "<", gt: ">", eq: "==", and: "&&", or: "||" };
      if (t.kind === "ident" && p.peek(1).value === "(") {
        if (["sstore", "sload", "mstore", "mload", "call", "delegatecall",
             "create", "selfdestruct", "log0", "return", "revert"].includes(t.value)) {
          once("T2", `yul/${t.value}`, `EVM ${t.value} (chain/memory state) has no IR equivalent`);
          return null;
        }
        if (binops[t.value]) {
          // only a builtin when parens hold two args: add(x)(1) is a
          // call of a call result, not the builtin
          let depth = 0, commas = 0, isBuiltin = false;
          for (let k = p.pos + 1; k < p.toks.length; k++) {
            const v = p.toks[k]!.value;
            if (v === "(") depth++;
            else if (v === ")") { if (--depth === 0) { isBuiltin = commas >= 1; break; } }
            else if (v === "," && depth === 1) commas++;
          }
          if (!isBuiltin) return null;
          p.next(); p.expect("(");
          const l = p.parseExpr(); p.expect(","); const r = p.parseExpr(); p.expect(")");
          return binE(binops[t.value]!, l, r);
        }
      }
      return null;
    } },
  scans: [
    [/\bswitch\b/, "T1", "yul/switch", "switch bridged to if/else on the discriminant"],
    [/\bobject\b|\bdata\b/, "T2", "yul/object", "Yul object/data section not in subset"],
  ],
  comment: "//",
});

// ---- stack languages: Huff / Michelson / SPIR-V -------------------------
type StackCfg = {
  id: string; name: string; ext: string[]; sem: Semantics;
  push: (v: string) => string; ops: Record<string, string>;
  fnWrap: (name: string, body: string, params: number) => string;
  scans: Scan[]; comment: string;
  lift: (src: string, losses: Losses) => Decl[];
};
/** Emit IR fn body as postfix stack code for the simple subset. */
function stackEmit(cfg: StackCfg, module: Module, losses: Losses): string {
  const once = makeOnce(losses);
  const parts: string[] = [];
  const exprOps = (e: Expr, params: string[]): string[] | null => {
    switch (e.kind) {
      case "int": case "float": return [cfg.push(String(e.value))];
      case "bool": return [cfg.push(e.value ? "1" : "0")];
      case "name": {
        const i = params.indexOf(e.name);
        if (i < 0) { once("T2", `${cfg.id}/name`, `unknown stack slot ${e.name}`); return null; }
        if (i !== params.length - 1) {
          once("T2", `${cfg.id}/stack-slot`,
            "value below top of stack cannot be addressed in this subset");
          return null;
        }
        return [cfg.ops.dup ?? "DUP"];
      }
      case "binary": {
        const l = exprOps(e.left, params), r = exprOps(e.right, params);
        const op = cfg.ops[e.op];
        if (!l || !r || !op) {
          once("T2", `${cfg.id}/op`, `operator ${e.op} has no stack form in this subset`);
          return null;
        }
        return [...l, ...r, op];
      }
      case "unary": return exprOps(e.expr, params);
      default:
        once("T2", `${cfg.id}/${e.kind}`, `${e.kind} expression has no stack form in this subset`);
        return null;
    }
  };
  for (const d of module.decls) {
    if (d.kind === "comment") { parts.push(`${cfg.comment} ${d.text}`); continue; }
    if (d.kind === "native" && d.lang === cfg.id) {
      losses.t1(`${cfg.id}/native-verbatim`, "native block emitted verbatim");
      parts.push(d.source); continue;
    }
    if (d.kind !== "fn") {
      losses.t2(`${cfg.id}/${d.kind}`, `${d.kind} declaration has no ${cfg.name} form`);
      continue;
    }
    const params = d.params.map((p) => p.name);
    const lines: string[] = [];
    for (const s of d.body) {
      if (s.kind === "return" && s.value) {
        const ops = exprOps(s.value, params);
        if (ops) lines.push(...ops);
      } else if (s.kind === "let" && s.init) {
        const ops = exprOps(s.init, params);
        if (ops) { lines.push(...ops); params.push(s.name); }
      } else if (isPrint(s)) {
        once("T2", `${cfg.id}/print`, "no print/IO in stack-contract subset");
      } else {
        once("T2", `${cfg.id}/${s.kind}`, `${s.kind} statement has no stack form in this subset`);
      }
    }
    parts.push(cfg.fnWrap(d.name === "_main" ? "main" : d.name,
      lines.join(cfg.id === "michelson" ? ";\n" : "\n"), d.params.length));
  }
  return parts.filter(Boolean).join("\n") + "\n";
}
function stackPreset(cfg: StackCfg): LanguagePreset {
  return definePreset({
    schema: "slop.preset/1", id: `lang/${cfg.id}`, name: cfg.name,
    extensions: cfg.ext, semantics: cfg.sem,
    lift(source) {
      const losses = new Losses();
      runScans(source, cfg.scans, makeOnce(losses));
      return { module: { decls: cfg.lift(source, losses) }, losses };
    },
    emit(module) {
      const losses = new Losses();
      scanEmit(module, { lang: cfg.id, string: false, float: cfg.id === "spir-v",
        map: false, lambda: false, null: false }, losses);
      return { code: stackEmit(cfg, module, losses), losses };
    },
  });
}
/** Fold a postfix op list into IR stmts with an explicit expression stack. */
function foldStack(ops: { op: string; arg?: string }[],
  binops: Record<string, string>, id: string, losses: Losses,
  pushName: (arg: string) => Expr | null): Stmt[] {
  const once = makeOnce(losses);
  const stack: Expr[] = [];
  const body: Stmt[] = [];
  let tmp = 0;
  for (const { op, arg } of ops) {
    if (binops[op]) {
      const r = stack.pop(), l = stack.pop();
      if (!l || !r) { once("T2", `${id}/stack-underflow`, `${op} with empty stack`); continue; }
      stack.push(binE(binops[op]!, l, r));
    } else if (op === "dup" || op === "DUP" || op === "dup1") {
      if (stack.length) stack.push(stack[stack.length - 1]!);
    } else if (op === "swap" || op === "SWAP") {
      const a = stack.pop(), b = stack.pop();
      if (a && b) stack.push(a, b);
    } else if (op === "pop" || op === "DROP") stack.pop();
    else if (arg !== undefined) {
      const e = pushName(arg);
      if (e) stack.push(e);
    } else {
      once("T2", `${id}/${op.toLowerCase()}`, `${op} has no IR equivalent in this subset`);
      body.push({ kind: "native", source: op, lang: id });
    }
  }
  if (stack.length) {
    const top = stack[stack.length - 1]!;
    if (stack.length > 1)
      once("T1", `${id}/stack-residue`, "values left below top of stack are not in IR");
    body.push({ kind: "return", value: top });
  }
  void tmp;
  return body;
}
export const huff = stackPreset({
  id: "huff", name: "Huff", ext: ["huff"], sem: { ...CHAIN_SEM, truthiness: "c-like" },
  push: (v) => `0x${Number(v).toString(16)}`,
  ops: { "+": "add", "-": "sub", "*": "mul", "/": "div", "%": "mod",
    "<": "lt", ">": "gt", "==": "eq", dup: "dup1" },
  fnWrap: (n, body, _p) => `#define macro ${n.toUpperCase()}() = takes(0) returns(1) {\n${indentBody(body)}\n}`,
  comment: "//",
  scans: [
    [/takes\(\d+\)/, "T1", "huff/arity", "macro takes/returns arity bridged; stack depth not in IR"],
    [/\b(sstore|sload|mstore|mload|call|delegatecall|create|selfdestruct)\b/, "T2", "huff/state", "EVM state/memory opcode has no IR equivalent"],
    [/\b(jumpi|jump)\b/, "T2", "huff/jump", "unstructured jump not in subset"],
    [/#define\s+table|__tablesize|__codesize/, "T2", "huff/table", "Huff table/codegen builtin not in subset"],
  ],
  lift(src, losses) {
    const decls: Decl[] = [];
    const re = /#define\s+macro\s+([A-Za-z_]\w*)\s*\([^)]*\)\s*=\s*takes\(\d+\)\s+returns\(\d+\)\s*\{([^}]*)\}/g;
    for (const m of src.matchAll(re)) {
      const toks = m[2]!.replace(/\/\/[^\n]*/g, "").split(/\s+/).filter(Boolean);
      const ops = toks.map((t) => /^0x[0-9a-fA-F]+$/.test(t) || /^\d+$/.test(t)
        ? { op: "push", arg: t } : { op: t });
      const body = foldStack(ops, { add: "+", sub: "-", mul: "*", div: "/",
        mod: "%", lt: "<", gt: ">", eq: "==" }, "huff", losses,
        (a) => intE(parseInt(a, a.startsWith("0x") ? 16 : 10)));
      decls.push({ kind: "fn", name: m[1]!.toLowerCase(), params: [], body });
    }
    if (!decls.length && trim(src))
      decls.push(nativeDecl(losses, "huff", "toplevel", trim(src).slice(0, 200),
        "no Huff macro in subset"));
    return decls;
  },
});
export const michelson = stackPreset({
  id: "michelson", name: "Michelson", ext: ["tz"],
  sem: { ...CHAIN_SEM, intOverflow: "bigint" },
  push: (v) => `PUSH int ${v}`,
  ops: { "+": "ADD", "-": "SUB", "*": "MUL", "/": "EDIV", "<": "COMPARE",
    ">": "COMPARE", "==": "EQ", dup: "DUP" },
  fnWrap: (_n, body) => `parameter int;\nstorage int;\ncode {\n${indentBody(body)};\n}`,
  comment: "#",
  scans: [
    [/\b(CONTRACT|TRANSFER_TOKENS|CREATE_CONTRACT|SET_DELEGATE)\b/, "T2", "michelson/operation", "Tezos operation emission has no IR equivalent"],
    [/\b(CAR|CDR|PAIR|UNPAIR|LEFT|RIGHT)\b/, "T2", "michelson/pair", "pair/sum type manipulation not in subset"],
    [/\bparameter\b/, "T1", "michelson/entrypoint", "parameter/storage entrypoint bridged to a plain function; pair in/out not in IR"],
    [/\bIF\b|\bLOOP\b|\bITER\b/, "T2", "michelson/control", "Michelson control flow not in subset"],
  ],
  lift(src, losses) {
    const blocks = [...src.matchAll(/code\s*\{([\s\S]*?)\}/g)]
      .map((m) => m[1]!);
    const inners = blocks.length ? blocks
      : [src.replace(/^\s*\{|\}\s*$/g, "")];
    return inners.map((inner, k) => {
      const ops = inner.split(";").map(trim).filter(Boolean).map((t) => {
        const pm = t.match(/^PUSH\s+\w+\s+(.+)$/);
        return pm ? { op: "push", arg: pm[1]! } : { op: t.split(/\s+/)[0]! };
      });
      const body = foldStack(ops, { ADD: "+", SUB: "-", MUL: "*", EDIV: "/" },
        "michelson", losses, (a) => /^-?\d+$/.test(a) ? intE(parseInt(a))
          : { kind: "string", value: a.replace(/^"|"$/g, "") });
      return { kind: "fn" as const, name: k ? `main_${k}` : "main",
        params: [], body };
    });
  },
});
export const spirV = definePreset({
  schema: "slop.preset/1", id: "lang/spir-v", name: "SPIR-V",
  extensions: ["spv"], semantics: CHAIN_SEM,
  lift(source) {
    const losses = new Losses();
    const once = makeOnce(losses);
    const consts = new Map<string, Expr>();
    const decls: Decl[] = [];
    let fnName: string | null = null, params: Param[] = [], body: Stmt[] = [];
    const env = new Map<string, Expr>();
    const resolve = (id: string): Expr => env.get(id) ?? consts.get(id) ?? nameE(id.replace(/^%/, ""));
    for (const rawLine of source.split("\n")) {
      const line = trim(rawLine.replace(/;.*$/, ""));
      if (!line) continue;
      let m: RegExpMatchArray | null;
      if (/^Op(Capability|MemoryModel|EntryPoint|ExecutionMode|Source|Name)\b/.test(line)) {
        once("T1", "spir-v/header", "module header (capability/entrypoint) bridged away");
        continue;
      }
      if ((m = line.match(/^(%\w+)\s*=\s*OpConstant\s+%\w+\s+(-?[\d.]+)$/))) {
        consts.set(m[1]!, m[2]!.includes(".")
          ? { kind: "float", value: parseFloat(m[2]!) } : intE(parseInt(m[2]!)));
        continue;
      }
      if (/^%\w+\s*=\s*OpType/.test(line)) continue; // types: width note below
      if ((m = line.match(/^(%\w+)\s*=\s*OpFunction\s+%\w+\s+\w+\s+%\w+$/))) {
        fnName = "main"; params = []; body = []; env.clear(); continue;
      }
      if ((m = line.match(/^(%\w+)\s*=\s*OpFunctionParameter\s+%\w+$/))) {
        const name = `p${params.length}`;
        params.push({ name }); env.set(m[1]!, nameE(name)); continue;
      }
      if (/(^|=\s*)OpLabel\b/.test(line)) continue;
      if ((m = line.match(/^(%\w+)\s*=\s*Op(IAdd|ISub|IMul|SDiv|FAdd|FSub|FMul|FDiv|IEqual|SLessThan)\s+%\w+\s+(%\w+)\s+(%\w+)$/))) {
        const op = { IAdd: "+", FAdd: "+", ISub: "-", FSub: "-", IMul: "*",
          FMul: "*", SDiv: "/", FDiv: "/", IEqual: "==", SLessThan: "<" }[m[2]!]!;
        env.set(m[1]!, binE(op, resolve(m[3]!), resolve(m[4]!)));
        continue;
      }
      if ((m = line.match(/^OpReturnValue\s+(%\w+)$/))) {
        body.push({ kind: "return", value: resolve(m[1]!) }); continue;
      }
      if (/^OpReturn$/.test(line)) { body.push({ kind: "return" }); continue; }
      if (/^OpFunctionEnd$/.test(line)) {
        if (fnName) decls.push({ kind: "fn", name: fnName, params, body });
        fnName = null; continue;
      }
      if (/\bOp(Variable|Load|Store|AccessChain|Image|Texture|Atomic)/.test(line)) {
        once("T2", "spir-v/memory", "SPIR-V memory/image/atomic instruction has no IR equivalent");
        body.push({ kind: "native", source: line, lang: "spir-v" });
        continue;
      }
      once("T2", "spir-v/instruction", `instruction not in subset: ${line.slice(0, 60)}`);
      body.push({ kind: "native", source: line, lang: "spir-v" });
    }
    once("T1", "spir-v/int-width", "SPIR-V integer width/signedness not in IR; values kept as IR ints");
    if (!decls.length && body.length)
      decls.push({ kind: "fn", name: "main", params, body });
    return { module: { decls }, losses };
  },
  emit(module) {
    const losses = new Losses();
    const once = makeOnce(losses);
    scanEmit(module, { lang: "spir-v", string: false, float: true,
      map: false, lambda: false, null: false }, losses);
    losses.t1("spir-v/signature", "function signature emitted as (int, int) -> int; exact types not in IR");
    const parts: string[] = ["OpCapability Shader", "OpMemoryModel Logical GLSL450",
      "%void = OpTypeVoid", "%int = OpTypeInt 32 1", "%float = OpTypeFloat 32",
      "%fnty = OpTypeFunction %int %int %int"];
    let nextId = 1;
    for (const d of module.decls) {
      if (d.kind !== "fn") {
        if (d.kind === "comment") continue;
        losses.t2(`spir-v/${d.kind}`, `${d.kind} declaration has no SPIR-V form in this subset`);
        continue;
      }
      const lines: string[] = [`%${d.name} = OpFunction %int None %fnty`];
      const env = new Map<string, string>();
      for (const p of d.params) {
        const id = `%${nextId++}`;
        env.set(p.name, id);
        lines.push(`${id} = OpFunctionParameter %int`);
      }
      lines.push(`%${nextId++} = OpLabel`);
      const emitExpr = (e: Expr): string | null => {
        switch (e.kind) {
          case "int": case "float": {
            const id = `%${nextId++}`;
            lines.push(`${id} = OpConstant %${e.kind === "int" ? "int" : "float"} ${e.value}`);
            return id;
          }
          case "name": return env.get(e.name) ?? null;
          case "binary": {
            const l = emitExpr(e.left), r = emitExpr(e.right);
            const op = { "+": "OpIAdd", "-": "OpISub", "*": "OpIMul",
              "/": "OpSDiv", "==": "OpIEqual", "<": "OpSLessThan" }[e.op];
            if (!l || !r || !op) {
              once("T2", "spir-v/op", `operator ${e.op} has no SPIR-V form in this subset`);
              return null;
            }
            const id = `%${nextId++}`;
            lines.push(`${id} = ${op} %int ${l} ${r}`);
            return id;
          }
          default:
            once("T2", `spir-v/${e.kind}`, `${e.kind} expression has no SPIR-V form in this subset`);
            return null;
        }
      };
      for (const s of d.body) {
        if (s.kind === "return" && s.value) {
          const id = emitExpr(s.value);
          if (id) lines.push(`OpReturnValue ${id}`);
        } else if (s.kind === "let" && s.init) {
          const id = emitExpr(s.init);
          if (id) env.set(s.name, id);
        } else if (isPrint(s)) once("T2", "spir-v/print", "no print/IO in SPIR-V subset");
        else once("T2", `spir-v/${s.kind}`, `${s.kind} statement has no SPIR-V form in this subset`);
      }
      lines.push("OpFunctionEnd");
      parts.push(lines.join("\n"));
    }
    return { code: parts.join("\n") + "\n", losses };
  },
});
export const scilla = definePreset({
  schema: "slop.preset/1", id: "lang/scilla", name: "Scilla",
  extensions: ["scilla"],
  semantics: { ...CHAIN_SEM, memory: "gc", string: "utf8" },
  lift(source) {
    const losses = new Losses();
    const once = makeOnce(losses);
    const src = stripComments(source, [], [["(*", "*)"]]);
    runScans(src, [
      [/\bsend\b/, "T2", "scilla/send", "message send (chain state) has no IR equivalent"],
      [/\bfield\b/, "T2", "scilla/field", "contract field (chain state) has no IR equivalent"],
      [/\bcontract\b/, "T1", "scilla/contract", "contract wrapper bridged to plain functions"],
      [/\btransition\b/, "T1", "scilla/transition", "transition bridged to a function; message context not in IR"],
      [/\bbuiltin\b/, "T1", "scilla/builtin", "builtin arithmetic bridged to IR operators"],
    ], once);
    const decls: Decl[] = [];
    const expr = (s: string): Expr => {
      const bm = trim(s).match(/^builtin\s+(add|sub|mul|div|eq|lt)\s+([\s\S]+)$/);
      if (bm) {
        const operands = bm[2]!.match(/\((?:Int|Uint)\d+\s+-?\d+\)|\S+/g) ?? [];
        if (operands.length === 2)
          return binE({ add: "+", sub: "-", mul: "*", div: "/",
            eq: "==", lt: "<" }[bm[1]!]!, expr(operands[0]!), expr(operands[1]!));
      }
      const lm = trim(s).match(/^\(?Int(?:32|64|128|256)\s+(-?\d+)\)?$/) ??
        trim(s).match(/^\(?Uint(?:32|64|128|256)\s+(\d+)\)?$/);
      if (lm) return intE(parseInt(lm[1]!));
      return parseExprStr(s, { lang: "scilla", types: {},
        keywords: { True: { kind: "bool", value: true }, False: { kind: "bool", value: false } } },
        losses);
    };
    // let name = fun (a : Int32) => [let x = e in] expr  (may span lines)
    const letIn = (srcExpr: string): Stmt[] => {
      const lm = trim(srcExpr).match(
        /^let\s+([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*([\s\S]+?)\s+in\s+([\s\S]+)$/);
      if (lm)
        return [{ kind: "let", name: lm[1]!, mutable: false, init: expr(lm[2]!) },
          ...letIn(lm[3]!)];
      return [{ kind: "return", value: expr(srcExpr) }];
    };
    for (const m of src.matchAll(
        /let\s+([A-Za-z_]\w*)\s*=\s*fun\s+((?:\([^)]*\)\s*)+)=>\s*([\s\S]*?)(?=\n\s*(?:let\s+\w+\s*=\s*fun|transition|contract)\b|$)/g)) {
      const params = [...m[2]!.matchAll(/\(\s*([A-Za-z_]\w*)\s*:/g)]
        .map((p) => ({ name: p[1]! }));
      decls.push({ kind: "fn", name: m[1]!, params, body: letIn(m[3]!) });
    }
    // transition Name(a : Uint128) stmts end
    for (const m of src.matchAll(/transition\s+([A-Za-z_]\w*)\s*\(([^)]*)\)([\s\S]*?)\bend\b/g)) {
      const params = splitTop(m[2]!, ",").filter(Boolean).map((p) =>
        ({ name: trim(p.split(":")[0]!) }));
      const body: Stmt[] = splitChunks(m[3]!, ";").map((chunk) => {
        const am = chunk.match(/^([A-Za-z_]\w*)\s*=\s*(.+)$/s);
        return am ? { kind: "let" as const, name: am[1]!, mutable: false, init: expr(am[2]!) }
                  : { kind: "expr" as const, expr: expr(chunk) };
      });
      decls.push({ kind: "fn", name: m[1]!, params, body });
    }
    if (!decls.length && trim(src))
      decls.push(nativeDecl(losses, "scilla", "toplevel", trim(src).slice(0, 200),
        "no Scilla let/transition in subset"));
    return { module: { decls }, losses };
  },
  emit(module0) {
    const losses = new Losses();
    const module = expandCompoundAssign(stubUnsupported(
      lowerNestedDecls(module0, "scilla", losses, { repr: "array" }),
      "scilla", losses, { lambda: false, map: false,
        placeholder: { kind: "int", value: 0 } }), { all: true });
    scanEmit(module, { lang: "scilla", string: true, float: false,
      map: false, lambda: false, null: false }, losses);
    const ex = (e: Expr, operand = false): string => {
      if (e.kind === "binary") {
        const op = { "+": "add", "-": "sub", "*": "mul", "/": "div",
          "==": "eq", "<": "lt" }[e.op];
        if (op) {
          const form = `builtin ${op} ${ex(e.left, true)} ${ex(e.right, true)}`;
          return operand ? `(${form})` : form;
        }
        losses.t2("scilla/op", `operator ${e.op} has no Scilla builtin in this subset`);
      }
      if (e.kind === "int")
        return operand ? `(Int32 ${e.value})` : `Int32 ${e.value}`;
      return makeExpr({ trueLit: "True", falseLit: "False", nullLit: "0" })(e);
    };
    const parts: string[] = [];
    for (const d of module.decls) {
      if (d.kind === "comment") continue;
      if (d.kind === "const") {
        parts.push(`let ${d.name} = ${ex(d.value)}`);
        continue;
      }
      if (d.kind !== "fn") {
        losses.t2(`scilla/${d.kind}`, `${d.kind} declaration has no Scilla form in this subset`);
        continue;
      }
      const ret = d.body[d.body.length - 1];
      if (ret && ret.kind === "return" && ret.value &&
          d.body.slice(0, -1).every((s) => s.kind === "let")) {
        const lets = d.body.slice(0, -1)
          .map((s) => s.kind === "let"
            ? `let ${s.name} = ${s.init ? ex(s.init) : "Int32 0"} in ` : "")
          .join("");
        parts.push(`let ${d.name} = fun ${d.params.map((p) => `(${p.name} : Int32)`).join(" ")} => ${lets}${ex(ret.value)}`);
      } else {
        const lines = d.body.map((s) => {
          if (s.kind === "let") return `${s.name} = ${s.init ? ex(s.init) : "Int32 0"};`;
          if (s.kind === "assign" && s.target.kind === "name")
            return s.op === "="
              ? `${s.target.name} = ${ex(s.value)};`
              : `${s.target.name} = ${ex({ kind: "binary", op: s.op[0]!,
                  left: s.target, right: s.value })};`;
          if (isPrint(s)) { losses.t2("scilla/print", "no print/IO in Scilla subset"); return ""; }
          losses.t2(`scilla/${s.kind}`, `${s.kind} statement has no Scilla form in this subset`);
          return "";
        }).filter(Boolean);
        parts.push(`transition ${d.name}(${d.params.map((p) => `${p.name} : Int32`).join(", ")})\n${indentBody(lines.join("\n"))}\nend`);
      }
    }
    return { code: parts.filter(Boolean).join("\n") + "\n", losses };
  },
});

// ============================================================ narrative / IF
// Doc-IR subset: heading = passage, para = text, list = choices whose
// items carry a link (label -> target passage). Variables, conditions and
// engine state are T2; code IR into a narrative preset refuses T2.
// choices: [label, target]; label "" = unconditional divert/jump,
// target "" = continue in place (no jump), target END/DONE/finish/return
// = terminal. Emitters map terminals to each engine's end form.
type Passage = { title: string; paras: string[]; choices: [string, string][] };
const isTerminal = (t: string) => /^(END|DONE|finish|return)$/.test(t);
function passagesToBlocks(ps: Passage[]): DocBlock[] {
  const blocks: DocBlock[] = [];
  for (const p of ps) {
    blocks.push({ kind: "heading", level: 1, children: docText(p.title) });
    for (const para of p.paras) blocks.push({ kind: "para", children: docText(para) });
    if (p.choices.length)
      blocks.push({ kind: "list", ordered: false, items: p.choices.map(([label, target]) => ({
        blocks: [{ kind: "para", children: [
          { kind: "link", href: target, children: docText(label) }] }],
      })) });
  }
  return blocks;
}
function blocksToPassages(module: Module, id: string, losses: Losses): Passage[] {
  const once = makeOnce(losses);
  const ps: Passage[] = [];
  let cur: Passage | null = null;
  const ensure = () => cur ??= (ps.push({ title: "Start", paras: [], choices: [] }), ps[ps.length - 1]!);
  for (const d of module.decls) {
    if (isDocMarker(d) || d.kind === "comment") continue;
    if (d.kind !== "doc") {
      once("T2", `${id}/code`, `code declaration (${d.kind}) has no narrative form; passages/choices only`);
      continue;
    }
    for (const b of d.blocks) {
      if (b.kind === "heading") {
        cur = { title: plainText(b.children) || "Start", paras: [], choices: [] };
        ps.push(cur);
      } else if (b.kind === "para") {
        const link = b.children.find((c) => c.kind === "link");
        if (link && link.kind === "link" && b.children.length === 1)
          ensure().choices.push([plainText(link.children), link.href]);
        else ensure().paras.push(plainText(b.children));
      } else if (b.kind === "list") {
        for (const item of b.items) {
          const para = item.blocks.find((x) => x.kind === "para");
          const link = para?.kind === "para"
            ? para.children.find((c) => c.kind === "link") : undefined;
          if (link && link.kind === "link")
            ensure().choices.push([plainText(link.children), link.href]);
          else ensure().choices.push([para?.kind === "para" ? plainText(para.children) : "", ""]);
        }
      } else if (b.kind === "quote") {
        for (const inner of b.blocks)
          if (inner.kind === "para") ensure().paras.push(plainText(inner.children));
      } else if (b.kind === "raw" && b.lang !== id) {
        once("T2", `native/${b.lang}`, `raw ${b.lang} block cannot emit as ${id}`);
      } else if (b.kind !== "hr" && b.kind !== "meta") {
        once("T2", `${id}/${b.kind}`, `${b.kind} block has no narrative form in this subset`);
      }
    }
  }
  return ps;
}
type NarrativeCfg = {
  id: string; name: string; ext: string[]; sem?: Semantics;
  scans: Scan[];
  lift: (src: string, losses: Losses) => Passage[];
  emit: (ps: Passage[], losses: Losses) => string;
};
function narrativePreset(cfg: NarrativeCfg): LanguagePreset {
  return definePreset({
    schema: "slop.preset/1", id: `lang/${cfg.id}`, name: cfg.name,
    extensions: cfg.ext,
    semantics: cfg.sem ?? { intOverflow: "float53", division: "float",
      truthiness: "c-like", null: "null", string: "utf8", async: "none", memory: "gc" },
    lift(source) {
      const losses = new Losses();
      runScans(source, cfg.scans, makeOnce(losses));
      const ps = cfg.lift(source, losses);
      return { module: { decls: docDecls(passagesToBlocks(ps)) }, losses };
    },
    emit(module) {
      const losses = new Losses();
      const ps = blocksToPassages(module, cfg.id, losses);
      return { code: cfg.emit(ps, losses), losses };
    },
  });
}
const slug = (s: string) => s.trim().replace(/\s+/g, "_");

export const choicescript = narrativePreset({
  id: "choicescript", name: "ChoiceScript", ext: [],
  scans: [
    [/\*(set|create|temp)\b/, "T2", "choicescript/variable", "ChoiceScript variable state not in doc-IR subset"],
    [/\*(if|elseif|else)\b/, "T2", "choicescript/condition", "conditional text not in doc-IR subset"],
    [/\*(gosub|return|achieve|stat_chart)\b/, "T2", "choicescript/flow", "gosub/achievement/stat chart not in subset"],
    [/\$\{/, "T2", "choicescript/interp", "variable interpolation in text not in subset"],
    [/\*fake_choice\b/, "T1", "choicescript/fake-choice",
      "fake_choice options bridged to continue-choices; branch text kept as paragraphs, convergence not modelled"],
  ],
  lift(src, losses) {
    const ps: Passage[] = []; let cur: Passage | null = null;
    const lines = src.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const t = trim(line);
      let m: RegExpMatchArray | null;
      if ((m = t.match(/^\*label\s+(\S+)/))) {
        cur = { title: m[1]!, paras: [], choices: [] }; ps.push(cur);
      } else if (/^\*(?:fake_)?choice\b/.test(t)) {
        // indented #Option lines, each followed by indented body/*goto
        while (i + 1 < lines.length && /^\s+#/.test(lines[i + 1]!)) {
          const label = trim(lines[++i]!).replace(/^#/, "");
          let target = "";
          while (i + 1 < lines.length && /^\s+/.test(lines[i + 1]!) &&
                 !/^\s+#/.test(lines[i + 1]!)) {
            const body = trim(lines[++i]!);
            const gm = body.match(/^\*goto\s+(\S+)/);
            if (gm) target = gm[1]!;
            else if (body && !body.startsWith("*")) cur?.paras.push(body);
          }
          cur?.choices.push([label, target]);
        }
      } else if ((m = t.match(/^\*goto\s+(\S+)/))) {
        cur?.choices.push(["", m[1]!]);
      } else if (/^\*finish\b/.test(t)) {
        cur?.choices.push(["", "END"]);
      } else if (t && !t.startsWith("*")) {
        if (!cur) { cur = { title: "start", paras: [], choices: [] }; ps.push(cur); }
        cur.paras.push(t);
      }
    }
    return ps;
  },
  emit(ps) {
    return ps.map((p) => {
      const out = [`*label ${slug(p.title)}`, ...p.paras];
      const menu = p.choices.filter(([l]) => l);
      if (menu.length) {
        out.push("*choice");
        for (const [label, target] of menu)
          out.push(`  #${label}`,
            isTerminal(target) ? "    *finish"
              : target ? `    *goto ${slug(target)}` : "    *comment continue");
      }
      for (const [, target] of p.choices.filter(([l]) => !l))
        out.push(isTerminal(target) ? "*finish" : `*goto ${slug(target)}`);
      return out.join("\n");
    }).join("\n\n") + "\n";
  },
});
export const dialog = narrativePreset({
  id: "dialog", name: "Dialog", ext: ["dg"],
  scans: [
    [/\(current\s+player/, "T2", "dialog/world-model", "Dialog world model / parser rules not in doc-IR subset"],
    [/\(grammar|\(verb|\(action/, "T2", "dialog/grammar", "parser grammar rules not in subset"],
    [/\$\w+\s+\$|\(select\)|\(collect/, "T2", "dialog/query", "Dialog query/backtracking not in subset"],
  ],
  lift(src) {
    const ps: Passage[] = []; let cur: Passage | null = null;
    for (const raw of src.split("\n")) {
      const t = trim(raw);
      if (!t || t.startsWith("%%")) continue;
      let m: RegExpMatchArray | null;
      if ((m = t.match(/^\(story\s+title\)\s*(.+)$/))) {
        cur = { title: m[1]!, paras: [], choices: [] }; ps.push(cur);
      } else if ((m = t.match(/^\(([a-z][\w-]*)\)\s*(.*)$/)) && m[1] !== "choice" && m[1] !== "goto") {
        cur = { title: m[1]!, paras: m[2] ? [m[2]] : [], choices: [] }; ps.push(cur);
      } else if ((m = t.match(/^\(choice\)\s*(.+)$/))) {
        cur?.choices.push([m[1]!, ""]);
      } else if ((m = t.match(/^\(goto\s+#?([\w-]+)\)/))) {
        const last = cur?.choices[cur.choices.length - 1];
        if (last && !last[1]) last[1] = m[1]!;
        else cur?.choices.push(["", m[1]!]);
      } else if (!t.startsWith("(")) cur?.paras.push(t);
    }
    return ps;
  },
  emit(ps) {
    return ps.map((p) => {
      const out = [`(${slug(p.title).toLowerCase()})`, ...p.paras];
      for (const [label, target] of p.choices) {
        if (label) out.push(`(choice) ${label}`);
        if (target && !isTerminal(target))
          out.push(`(goto #${slug(target).toLowerCase()})`);
      }
      return out.join("\n");
    }).join("\n\n") + "\n";
  },
});
export const inform = narrativePreset({
  id: "inform", name: "Inform 7", ext: ["inform", "ni", "i7x"],
  scans: [
    [/\bInstead\s+of\b|\bEvery\s+turn\b|\bAfter\s+\w+ing\b/, "T2", "inform/rule", "Inform rulebook rule not in doc-IR subset"],
    [/\bUnderstand\b.*\bas\b/, "T2", "inform/understand", "parser grammar (Understand) not in subset"],
    [/\bWhen\s+play\s+begins\b/, "T1", "inform/begin", "when-play-begins bridged to opening passage"],
    [/\b(say|now|let)\b.*\[/, "T2", "inform/substitution", "text substitution / state change not in subset"],
  ],
  lift(src, losses) {
    const ps: Passage[] = []; let cur: Passage | null = null;
    for (const raw of src.split("\n")) {
      const t = trim(raw);
      if (!t) continue;
      let m: RegExpMatchArray | null;
      if ((m = t.match(/^"([^"]+)"\s+by\s+/))) {
        cur = { title: m[1]!, paras: [], choices: [] }; ps.push(cur);
      } else if ((m = t.match(/^(?:Chapter|Section|Part|Book)\s+[\dIVX]+\s*[-–]\s*(.+)$/))) {
        cur = { title: m[1]!, paras: [], choices: [] }; ps.push(cur);
      } else if ((m = t.match(/^(?:The\s+)?([A-Z][\w ]*?)\s+is\s+(north|south|east|west|northeast|northwest|southeast|southwest|up|down)\s+of\s+(?:the\s+)?([A-Z][\w ]*?)\.?\s*(?:"([^"]*)")?$/i))) {
        // "The Hall is north of the Kitchen" = Kitchen -north-> Hall
        const room = { title: m[3]!, paras: [], choices: [] } as Passage;
        const from = ps.find((x) => x.title.toLowerCase() ===
          m[3]!.toLowerCase()) ?? (ps.push(room), room);
        from.choices.push([m[2]!.toLowerCase(), m[1]!]);
        cur = { title: m[1]!, paras: m[4] ? [m[4]] : [], choices: [] };
        ps.push(cur);
      } else if ((m = t.match(/^(?:The\s+)?([A-Z][\w ]*?)\s+is\s+a\s+room\.?\s*(?:"([^"]*)")?/))) {
        cur = { title: m[1]!, paras: m[2] ? [m[2]] : [], choices: [] }; ps.push(cur);
      } else if ((m = t.match(/^The choices are:\s*(.+)\.$/))) {
        for (const part of m[1]!.split(";")) {
          const cm = trim(part).match(/^(.+?)\s*->\s*(\S+)$/);
          if (cm) cur?.choices.push([cm[1]!, cm[2]!]);
        }
        losses.t1("inform/choices", "choices bridged to a choices sentence; Inform has no choice menu in this subset");
      } else if ((m = t.match(/^"([^"]*)"\.?$/))) {
        cur?.paras.push(m[1]!);
      } else if ((m = t.match(/^(?:The\s+)?([A-Z][\w ]*?)\s+is\s+(?:a|an|the)\s+[\w ]+\.?$/))) {
        cur?.paras.push(t);
      } else if (!/^(Chapter|Section|Part|Book|Volume)\b/.test(t)) {
        losses.t1("inform/unlifted",
          `Inform sentence not in subset, dropped: ${t.slice(0, 60)}`);
      }
    }
    return ps;
  },
  emit(ps, losses) {
    const out: string[] = [];
    ps.forEach((p, i) => {
      if (i === 0) out.push(`"${p.title}" by Anonymous`, "");
      else out.push(`The ${p.title} is a room.`);
      for (const para of p.paras) out.push(`"${para.replace(/"/g, "'")}"`);
      if (p.choices.length) {
        losses.t1("inform/choices", "choices bridged to a choices sentence; Inform has no choice menu in this subset");
        out.push(`The choices are: ${p.choices.map(([l, t]) =>
          `${l || "go"} -> ${isTerminal(t) ? "END" : slug(t || l)}`).join("; ")}.`);
      }
      out.push("");
    });
    return out.join("\n");
  },
});
export const ink = narrativePreset({
  id: "ink", name: "Ink", ext: ["ink"],
  scans: [
    [/^\s*(VAR|CONST|LIST)\b/m, "T2", "ink/variable", "Ink variable/list state not in doc-IR subset"],
    [/^\s*~\s/m, "T2", "ink/logic", "Ink logic line (~) not in subset"],
    [/\{[^}]*\|/, "T2", "ink/alternative", "Ink alternative/conditional text not in subset"],
    [/^\s*EXTERNAL\b/m, "T2", "ink/external", "Ink external function not in subset"],
  ],
  lift(src) {
    const ps: Passage[] = []; let cur: Passage | null = null;
    for (const raw of src.split("\n")) {
      const t = trim(raw);
      if (!t || t.startsWith("//")) continue;
      let m: RegExpMatchArray | null;
      if ((m = t.match(/^===\s*([A-Za-z_]\w*)\s*===/)) ||
          (m = t.match(/^=\s*([A-Za-z_]\w*)\s*$/))) {
        cur = { title: m[1]!, paras: [], choices: [] }; ps.push(cur);
      } else if ((m = t.match(/^[*+]\s*\[([^\]]*)\]\s*(?:->\s*(\S+))?/)) ||
                 (m = t.match(/^[*+]\s+(.+?)\s*->\s*(\S+)$/))) {
        cur?.choices.push([m[1]!, m[2] ?? ""]);
      } else if ((m = t.match(/^->\s*(\S+)$/))) {
        if (!cur) { cur = { title: "start", paras: [], choices: [] }; ps.push(cur); }
        cur.choices.push(["", m[1]!]);
      } else if (!t.startsWith("->")) {
        if (!cur) { cur = { title: "start", paras: [], choices: [] }; ps.push(cur); }
        cur.paras.push(t.replace(/\s*->\s*\S+$/, ""));
      }
    }
    return ps;
  },
  emit(ps) {
    return ps.map((p) => [
      `=== ${slug(p.title)} ===`, ...p.paras,
      ...p.choices.map(([l, t]) => !l
        ? `-> ${isTerminal(t) ? "END" : slug(t)}`
        : t ? `* [${l}] -> ${isTerminal(t) ? "END" : slug(t)}` : `* [${l}]`),
    ].join("\n")).join("\n\n") + "\n";
  },
});
export const renpy = narrativePreset({
  id: "renpy", name: "Ren'Py", ext: ["rpy"],
  scans: [
    [/^\s*\$\s/m, "T2", "renpy/python", "Ren'Py python statement ($) not in doc-IR subset"],
    [/^\s*(scene|show|hide|play|stop|queue)\b/m, "T2", "renpy/staging", "scene/image/audio staging not in doc-IR subset"],
    [/^\s*define\s+\w+\s*=\s*Character/, "T1", "renpy/character", "character definition bridged away; dialogue text kept"],
    [/^\s*init\s+python\b/m, "T2", "renpy/init-python", "init python block not in subset"],
  ],
  lift(src, losses) {
    const ps: Passage[] = []; let cur: Passage | null = null;
    const lines = src.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const t = trim(lines[i]!);
      if (!t || t.startsWith("#")) continue;
      let m: RegExpMatchArray | null;
      if ((m = t.match(/^label\s+([A-Za-z_]\w*)\s*:/))) {
        cur = { title: m[1]!, paras: [], choices: [] }; ps.push(cur);
      } else if (/^menu\s*:/.test(t)) {
        while (i + 1 < lines.length && /^\s+"/.test(lines[i + 1]!)) {
          const label = trim(lines[++i]!).match(/^"([^"]*)"\s*:/)?.[1] ?? "";
          let target = "";
          while (i + 1 < lines.length && /^\s{8,}/.test(lines[i + 1]!)) {
            const body = trim(lines[++i]!);
            const jm = body.match(/^jump\s+(\S+)/);
            if (jm) target = jm[1]!;
            else if (/^return\b/.test(body)) target = "return";
            else if (body && body !== "pass")
              losses.t1("renpy/menu-body",
                `menu option body not modelled, dropped: ${body.slice(0, 50)}`);
          }
          cur?.choices.push([label, target]);
        }
      } else if ((m = t.match(/^jump\s+(\S+)/))) {
        cur?.choices.push(["", m[1]!]);
      } else if ((m = t.match(/^([A-Za-z_]\w*)\s+"([^"]*)"$/))) {
        if (!cur) { cur = { title: "start", paras: [], choices: [] }; ps.push(cur); }
        cur.paras.push(`${m[1]}: ${m[2]}`); // speaker kept in text
      } else if ((m = t.match(/^"([^"]*)"$/))) {
        if (!cur) { cur = { title: "start", paras: [], choices: [] }; ps.push(cur); }
        cur.paras.push(m[1]!);
      } else if (/^return\b/.test(t)) {
        cur?.choices.push(["", "return"]);
      }
    }
    return ps;
  },
  emit(ps) {
    return ps.map((p) => {
      const out = [`label ${slug(p.title)}:`];
      for (const para of p.paras) {
        const sp = para.match(/^([A-Za-z_]\w*): (.+)$/s);
        out.push(sp ? `    ${sp[1]} "${sp[2]!.replace(/"/g, "'")}"`
          : `    "${para.replace(/"/g, "'")}"`);
      }
      const menu = p.choices.filter(([l]) => l);
      if (menu.length) {
        out.push("    menu:");
        for (const [label, target] of menu)
          out.push(`        "${label.replace(/"/g, "'")}":`,
            isTerminal(target) ? "            return"
              : target ? `            jump ${slug(target)}` : "            pass");
      }
      for (const [, target] of p.choices.filter(([l]) => !l))
        out.push(isTerminal(target) ? "    return" : `    jump ${slug(target)}`);
      return out.join("\n");
    }).join("\n\n") + "\n";
  },
});
export const tads = narrativePreset({
  id: "tads", name: "TADS", ext: ["t"],
  scans: [
    [/\bmodify\b|\breplace\b/, "T2", "tads/modify", "TADS modify/replace not in doc-IR subset"],
    [/\b(dobjFor|iobjFor|action|VerbRule)\b/, "T2", "tads/action", "TADS action/verb rule not in subset"],
    [/#include/, "T1", "tads/include", "library include bridged away"],
  ],
  lift(src) {
    const ps: Passage[] = []; let cur: Passage | null = null;
    for (const chunk of splitChunks(stripComments(src, ["//"], [["/*", "*/"]]), ";")) {
      const t = trim(chunk);
      let m: RegExpMatchArray | null;
      if ((m = t.match(/^([A-Za-z_]\w*)\s*:\s*Room\s+'([^']*)'\s*(?:"([^"]*)")?/s))) {
        cur = { title: m[2]!, paras: m[3] ? [m[3]] : [], choices: [] }; ps.push(cur);
      } else if ((m = t.match(/^([A-Za-z_]\w*)\s*:\s*TravelConnector\s*->\s*([A-Za-z_]\w*)/))) {
        cur?.choices.push([m[1]!, m[2]!]);
      } else if ((m = t.match(/^\+\s*\w+\s+'([^']*)'\s*(?:"([^"]*)")?/s))) {
        cur?.paras.push(m[2] ?? m[1]!);
      }
    }
    return ps;
  },
  emit(ps, losses) {
    return ps.map((p) => {
      const id = slug(p.title).toLowerCase();
      const out = [`${id}: Room '${p.title}'` +
        (p.paras.length ? ` "${p.paras.join(" ").replace(/"/g, "'")}"` : "") + ";"];
      for (const [label, target] of p.choices) {
        if (!target || isTerminal(target)) {
          losses.t1("tads/choice-target",
            `choice "${label}" has no destination room; connector not emitted`);
          continue;
        }
        out.push(`${slug(label || target).toLowerCase()}: TravelConnector -> ${slug(target).toLowerCase()};`);
      }
      return out.join("\n");
    }).join("\n\n") + "\n";
  },
});
export const yarn = narrativePreset({
  id: "yarn", name: "Yarn Spinner", ext: ["yarn"],
  scans: [
    [/<<\s*(set|declare)\b/, "T2", "yarn/variable", "Yarn variable state not in doc-IR subset"],
    [/<<\s*(if|elseif|else|endif)\b/, "T2", "yarn/condition", "Yarn conditional not in subset"],
    [/\{\$[A-Za-z_]/, "T2", "yarn/interp", "variable interpolation in text not in subset"],
  ],
  lift(src, losses) {
    const ps: Passage[] = []; let cur: Passage | null = null;
    const lines = src.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const t = trim(lines[i]!);
      let m: RegExpMatchArray | null;
      if ((m = t.match(/^title:\s*(.+)$/))) {
        cur = { title: trim(m[1]!), paras: [], choices: [] }; ps.push(cur);
      } else if (t === "---" || t === "===" || /^tags:/.test(t)) continue;
      else if ((m = t.match(/^->\s*(.+)$/))) {
        let target = "";
        while (i + 1 < lines.length && /^\s+/.test(lines[i + 1]!)) {
          const body = trim(lines[++i]!);
          const jm = body.match(/^<<\s*jump\s+(\S+?)\s*>>/);
          if (jm) target = jm[1]!;
          else if (/^<<\s*stop\s*>>/.test(body)) target = "END";
          else if (body)
            losses.t1("yarn/option-body",
              `option body text not modelled, dropped: ${body.slice(0, 50)}`);
        }
        cur?.choices.push([trim(m[1]!), target]);
      } else if ((m = t.match(/^<<\s*jump\s+(\S+?)\s*>>$/))) {
        cur?.choices.push(["", m[1]!]);
      } else if (/^<<\s*stop\s*>>$/.test(t)) {
        cur?.choices.push(["", "END"]);
      } else if (t && !t.startsWith("<<")) {
        if (!cur) { cur = { title: "Start", paras: [], choices: [] }; ps.push(cur); }
        cur.paras.push(t);
      }
    }
    return ps;
  },
  emit(ps) {
    return ps.map((p) => {
      const out = [`title: ${slug(p.title)}`, "---", ...p.paras];
      for (const [label, target] of p.choices) {
        if (!label)
          out.push(isTerminal(target) ? "<<stop>>" : `<<jump ${slug(target)}>>`);
        else if (!target) out.push(`-> ${label}`);
        else out.push(`-> ${label}`,
          isTerminal(target) ? "    <<stop>>" : `    <<jump ${slug(target)}>>`);
      }
      out.push("===");
      return out.join("\n");
    }).join("\n") + "\n";
  },
});
export const zil = narrativePreset({
  id: "zil", name: "ZIL", ext: ["zil"],
  scans: [
    [/<ROUTINE\b/, "T2", "zil/routine", "ZIL routine code not in doc-IR subset"],
    [/<(SETG|SET|PUT|GET)\b/, "T2", "zil/state", "ZIL state mutation not in subset"],
    [/<OBJECT\b/, "T1", "zil/object", "object bridged to a passage paragraph; properties not in IR"],
  ],
  lift(src) {
    const ps: Passage[] = [];
    for (const m of src.matchAll(/<ROOM\s+([A-Z][\w-]*)([\s\S]*?)>/g)) {
      const body = m[2]!;
      const desc = body.match(/\(DESC\s+"([^"]*)"\)/)?.[1];
      const ldesc = body.match(/\(LDESC\s+"([^"]*)"\)/)?.[1];
      const choices: [string, string][] = [];
      for (const e of body.matchAll(/\(([A-Z]+)\s+TO\s+([A-Z][\w-]*)\)/g))
        choices.push([e[1]!, e[2]!]);
      ps.push({ title: desc ?? m[1]!, paras: ldesc ? [ldesc] : [], choices });
    }
    return ps;
  },
  emit(ps, losses) {
    return ps.map((p) => {
      const id = slug(p.title).toUpperCase();
      const lines = [`<ROOM ${id}`, `  (DESC "${p.title}")`];
      if (p.paras.length)
        lines.push(`  (LDESC "${p.paras.join(" ").replace(/"/g, "'")}")`);
      for (const [label, target] of p.choices) {
        if (!target || isTerminal(target)) {
          losses.t1("zil/choice-target",
            `choice "${label}" has no destination room; exit not emitted`);
          continue;
        }
        lines.push(`  (${slug(label || target).toUpperCase()} TO ${slug(target).toUpperCase()})`);
      }
      lines.push(">");
      return lines.join("\n");
    }).join("\n\n") + "\n";
  },
});
// Squirrel is a general embeddable language, not narrative: code subset.
export const squirrel = braceFnPreset({
  id: "squirrel", name: "Squirrel", ext: ["nut"],
  sem: { intOverflow: "wrap", division: "trunc", truthiness: "c-like",
    null: "null", string: "utf8", async: "coroutine", memory: "rc" },
  headerRe: /function\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*\{/,
  fnEmit: (d, body) => `function ${d.name}(${d.params.map((p) => p.name).join(", ")}) {\n${indentBody(body)}\n}`,
  stmtEmit: braceStmts({ expr: chainExpr(), letKw: "local", comment: "//", printOk: true,
    lang: "squirrel", loops: "squirrel",
    ret: (v) => `return ${v ?? ""};`.replace(" ;", ";") }),
  liftCfg: { lang: "squirrel", types: {}, letKws: ["local"],
    powCaret: true,
    keywords: { true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
      null: { kind: "null" } },
    liftCalls: { print: "print" } },
  scans: [
    [/\bclass\b/, "T2", "squirrel/class", "Squirrel class not in subset"],
    [/\byield\b|\bdelegate\b/, "T2", "squirrel/generator", "generator/delegate not in subset"],
    [/<-/, "T1", "squirrel/slot", "new-slot operator <- bridged to assignment"],
  ],
  comment: "//",
  caps: { float: true, string: true, null: true },
  mainEmit: (body) => body,
  constEmit: (n, v) => `const ${n} = ${v};`,
  topLevelMain: true,
});
export const sciGamePresets: LanguagePreset[] = [
  ampl, axiom, gams, gap, gauss, magma, maple, maxima, minizinc, opl, ox,
  pariGp, sage, sas, scilab, singular, spss, stata, spirV, aiken, huff,
  michelson, scilla, yul, choicescript, dialog, inform, ink, renpy,
  squirrel, tads, yarn, zil,
];

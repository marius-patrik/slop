// Shared engine for megacook track H presets (formal / hardware-2 / chain-2).
// Same contract as every preset: lift -> IR -> emit, T0 exact / T1 bridged
// and reported / T2 refused, loss report never silent. Language files own
// their declaration grammar + native-construct scans; this file owns the
// brace-statement grammar, expression emit, and emit-capability scan that
// Fe/Noir/Cadence/Frama-C/SPARK-ish bodies share.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { lex, Parser } from "../parse";
import { exprStr, incdecAssign, indent, stmtStr, type StmtOpts } from "../emit";

export { indent, T };
export type Once = (tier: "T1" | "T2", construct: string, message: string) => void;
export function makeOnce(losses: Losses): Once {
  const seen = new Set<string>();
  return (tier, construct, message) => {
    if (seen.has(construct)) return;
    seen.add(construct);
    losses.add(tier, construct, message);
  };
}
export function walk(node: unknown, fn: (o: Record<string, unknown>) => void): void {
  if (Array.isArray(node)) { for (const n of node) walk(n, fn); return; }
  if (node && typeof node === "object") {
    const o = node as Record<string, unknown>;
    if (typeof o.kind === "string") fn(o);
    for (const k of Object.keys(o)) if (k !== "span") walk(o[k], fn);
  }
}
export const trim = (s: string) => s.trim();
export const noStrings = (s: string) => s.replace(/"(?:\\.|[^"\\])*"/g, '""');

export function splitTop(s: string, sep: string): string[] {
  const parts: string[] = []; let depth = 0, cur = "", inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (inStr) { cur += c; if (c === "\\") cur += s[++i] ?? ""; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; cur += c; continue; }
    if ("([{<".includes(c)) depth++;
    if (")]}>".includes(c)) depth = Math.max(0, depth - 1);
    if (depth === 0 && s.startsWith(sep, i)) { parts.push(cur); cur = ""; i += sep.length - 1; continue; }
    cur += c;
  }
  parts.push(cur);
  return parts.map(trim).filter((p) => p.length > 0);
}
export function topIndex(s: string, sep: string): number {
  let depth = 0, inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (inStr) { if (c === "\\") i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; continue; }
    if (depth === 0 && s.startsWith(sep, i)) return i;
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
  }
  return -1;
}
/** Strip line/block comments, preserving strings and newlines. */
export function stripComments(src: string, line: string[], block: [string, string][]): string {
  let out = "", i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') { if (src[j] === "\\") j++; j++; }
      out += src.slice(i, Math.min(j + 1, src.length)); i = j + 1; continue;
    }
    const b = block.find(([o]) => src.startsWith(o, i));
    if (b) {
      let depth = 1; i += b[0].length;
      while (i < src.length && depth > 0) {
        if (src.startsWith(b[0], i)) { depth++; i += b[0].length; }
        else if (src.startsWith(b[1], i)) { depth--; i += b[1].length; }
        else { if (src[i] === "\n") out += "\n"; i++; }
      }
      out += " "; continue;
    }
    if (line.some((p) => src.startsWith(p, i))) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    out += c; i++;
  }
  return out;
}
/** src starts at "{"; returns [inner, rest-after-matching-}] */
export function takeBraced(src: string): [string, string] {
  let depth = 0, inStr = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (inStr) { if (c === "\\") i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}") { depth--; if (depth === 0) return [src.slice(1, i), src.slice(i + 1)]; }
  }
  return [src.slice(1), ""];
}
export const nativeDecl = (losses: Losses, lang: string, construct: string,
  source: string, msg: string): Decl => {
  losses.t2(`${lang}/${construct}`, msg);
  return { kind: "native", source: trim(source), lang };
};
export type Scan = [RegExp, "T1" | "T2", string, string];
export function runScans(src: string, scans: Scan[], once: Once): void {
  const clean = noStrings(src);
  for (const [re, tier, construct, msg] of scans)
    if (re.test(clean)) once(tier, construct, msg);
}

// ------------------------------------------------------------- emit scan
export type Caps = {
  lang: string; string?: boolean; float?: boolean; map?: boolean;
  lambda?: boolean; null?: boolean; widthNote?: string;
  /** target has async/await (default: await/async-fn are T2) */
  async?: boolean;
  /** stmt kinds the target cannot hold, e.g. ["while","forRange"] */
  noStmts?: string[];
};
export function scanEmit(module: Module, caps: Caps, losses: Losses): void {
  const once = makeOnce(losses);
  let sawNum = false;
  walk(module, (o) => {
    switch (o.kind) {
      case "string": case "interp":
        if (!caps.string) once("T2", `${caps.lang}/string`, "no string type in target subset");
        break;
      case "float":
        if (!caps.float) once("T2", `${caps.lang}/float`, "no floating point in target subset");
        break;
      case "int": sawNum = true; break;
      case "null":
        if (!caps.null) once("T2", `${caps.lang}/null`, "no null value in target subset");
        break;
      case "map":
        if (!caps.map) once("T2", `${caps.lang}/map`, "no map literal in target subset");
        break;
      case "lambda":
        if (!caps.lambda) once("T2", `${caps.lang}/lambda`, "no closures in target subset");
        if (o.async && !caps.async)
          once("T2", `${caps.lang}/async-lambda`, "async lambda has no equivalent in target subset");
        break;
      case "await":
        if (!caps.async) once("T2", `${caps.lang}/await`, "no async/await in target subset");
        break;
      case "class":
        if (!caps.async && Array.isArray(o.methods) &&
            (o.methods as Record<string, unknown>[]).some((m) => m.async))
          once("T2", `${caps.lang}/async-method`, "async method has no equivalent in target subset");
        break;
      case "native":
        if (o.lang !== caps.lang)
          once("T2", `native/${o.lang}`, `native ${o.lang} block cannot emit as ${caps.lang}`);
        else once("T1", `${caps.lang}/native-verbatim`, "native block emitted verbatim, not translated");
        break;
      case "fn":
        if (o.async && !caps.async) once("T2", `${caps.lang}/async-fn`, "async function has no equivalent in target subset");
        break;
      default:
        if (caps.noStmts?.includes(o.kind as string))
          once("T2", `${caps.lang}/${o.kind}`, `${o.kind} has no equivalent in target subset`);
    }
    if ((o.kind === "int" || o.kind === "float") && !("value" in o)) sawNum = true;
  });
  if (sawNum && caps.widthNote) once("T1", `${caps.lang}/int-width`, caps.widthNote);
}

// ------------------------------------------------------------- type emit
export type TypeTable = {
  int: string; float: string; bool: string; void: string; string: string; any: string;
  arrayOf?: (of: string) => string;
  optionOf?: (of: string) => string;
  mapOf?: (k: string, v: string) => string;
  fnOf?: (params: string[], ret: string) => string;
};
export function typeStr(t: Type | undefined, table: TypeTable): string {
  if (!t) return table.any;
  switch (t.kind) {
    case "int": case "float": case "bool": case "void": case "string": case "any":
      return table[t.kind];
    case "array": return table.arrayOf ? table.arrayOf(typeStr(t.of, table)) : `${typeStr(t.of, table)}[]`;
    case "option": return table.optionOf ? table.optionOf(typeStr(t.of, table)) : `Option<${typeStr(t.of, table)}>`;
    case "map": return table.mapOf ? table.mapOf(typeStr(t.key, table), typeStr(t.value, table))
      : `Map<${typeStr(t.key, table)}, ${typeStr(t.value, table)}>`;
    case "named": return t.args?.length ? `${t.name}<${t.args.map((a) => typeStr(a, table)).join(", ")}>` : t.name;
    case "fn": return table.fnOf ? table.fnOf(t.params.map((p) => typeStr(p, table)), typeStr(t.ret, table))
      : `(${t.params.map((p) => typeStr(p, table)).join(", ")}) -> ${typeStr(t.ret, table)}`;
  }
}

// ------------------------------------------------------------- expr emit
export type ExprCfg = {
  op?: Record<string, string>;
  calls?: Record<string, string>;
  nullLit?: string; trueLit?: string; falseLit?: string;
  mapLit?: (entries: { key: Expr; value: Expr }[], self: (e: Expr) => string) => string;
  lambda?: (e: Extract<Expr, { kind: "lambda" }>, self: (e: Expr) => string) => string;
  interp?: (parts: (string | Expr)[], self: (e: Expr) => string) => string;
  arrayLit?: (items: string[]) => string;
};
export function makeExpr(cfg: ExprCfg): (e: Expr) => string {
  const self = (e: Expr): string => {
    if (e.kind === "array" && cfg.arrayLit) return cfg.arrayLit(e.items.map(self));
    return exprStr(e, {
      op: cfg.op, calls: cfg.calls,
      nullLit: cfg.nullLit ?? "null",
      trueLit: cfg.trueLit ?? "true", falseLit: cfg.falseLit ?? "false",
      interp: cfg.interp ?? ((parts, s) =>
        parts.map((p) => typeof p === "string" ? JSON.stringify(p) : s(p)).join(" + ")),
      mapLit: cfg.mapLit ?? ((entries, s) =>
        `{${entries.map((en) => `${s(en.key)}: ${s(en.value)}`).join(", ")}}`),
      lambda: cfg.lambda ?? ((l, s) =>
        `(${l.params.map((p) => p.name).join(", ")}) => ${Array.isArray(l.body) ? "{ ... }" : s(l.body)}`),
    });
  };
  return self;
}

// ------------------------------------------------------------- stmt emit
export type StmtCfg = {
  expr: (e: Expr) => string;
  type: (t?: Type) => string;
  semi?: string;
  letDecl: (s: Extract<Stmt, { kind: "let" }>, expr: (e: Expr) => string, type: (t?: Type) => string) => string;
  ifStmt?: StmtOpts["ifStmt"];
  whileStmt?: StmtOpts["whileStmt"];
  forRange?: StmtOpts["forRange"];
  forEach?: StmtOpts["forEach"];
  comment?: (text: string) => string;
  returnKw?: string;
  tryStmt?: StmtOpts["tryStmt"];
  throwStmt?: StmtOpts["throwStmt"];
};
export function makeStmts(cfg: StmtCfg): (ss: Stmt[]) => string {
  const brace = (head: string, body: string, els?: string) =>
    `${head} {\n${indent(body)}\n}${els !== undefined ? ` else {\n${indent(els)}\n}` : ""}`;
  const opts: StmtOpts = {
    expr: cfg.expr, type: cfg.type, semi: cfg.semi ?? ";",
    letDecl: (s) => cfg.letDecl(s, cfg.expr, cfg.type),
    ifStmt: cfg.ifStmt ?? ((cond, then, els) => brace(`if (${cond})`, then, els)),
    whileStmt: cfg.whileStmt ?? ((cond, body) => brace(`while (${cond})`, body)),
    forRange: cfg.forRange ?? ((s, body) =>
      brace(`for (let ${s.name} = ${cfg.expr(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${cfg.expr(s.to)}; ${s.name}++)`, body)),
    forEach: cfg.forEach ?? ((s, body) => brace(`for (const ${s.name} of ${cfg.expr(s.iter)})`, body)),
    comment: cfg.comment ?? ((t) => `// ${t}`),
    returnKw: cfg.returnKw,
    tryStmt: cfg.tryStmt,
    throwStmt: cfg.throwStmt,
  };
  return (ss) => ss.map((s) => stmtStr(s, opts)).join("\n");
}

// ------------------------------------------------------------- expr lift
export type LiftCfg = {
  lang: string;
  types: Record<string, Type>;
  widthWords?: Set<string>;
  keywords?: Record<string, Expr>;
  opMap?: Record<string, string>;
  /** ^ is power in this language (Ox/Singular/Aiken/Squirrel), not xor */
  powCaret?: boolean;
  /** return non-null to claim the current primary */
  primaryHook?: (p: Parser, once: Once) => Expr | null;
  /** claim a whole statement; return null to fall through */
  stmtHook?: (bp: BraceParser) => Stmt[] | null;
  /** type-first declarations (C family): `int x = 1;` */
  typeFirst?: boolean;
  /** last bare expression in a block is a return value */
  tailReturn?: boolean;
  /** words that declare a local: let/var/const/... */
  letKws?: string[];
  /** rename calls on lift: lang name -> IR-neutral */
  liftCalls?: Record<string, string>;
};

export function parseExprStr(src: string, cfg: LiftCfg, losses: Losses): Expr {
  const once = makeOnce(losses);
  const toks = lex(src);
  if (cfg.powCaret) for (const t of toks) if (t.value === "^") t.value = "**";
  const p = new Parser(toks, cfg.lang);
  p.keywords = cfg.keywords ?? { true: { kind: "bool", value: true }, false: { kind: "bool", value: false } };
  if (cfg.opMap) p.opMap = cfg.opMap;
  if (cfg.primaryHook) p.primaryHook = (pp) => cfg.primaryHook!(pp, once);
  try {
    const e = p.parseExpr();
    return renameLiftCalls(e, cfg.liftCalls);
  } catch (err) {
    losses.t2(`${cfg.lang}/parse`, `unparsed expression "${trim(src)}": ${(err as Error).message}`);
    return { kind: "native", source: trim(src), lang: cfg.lang };
  }
}
export function renameLiftCalls<T>(node: T, table?: Record<string, string>): T {
  if (!table || !Object.keys(table).length) return node;
  if (Array.isArray(node)) return node.map((n) => renameLiftCalls(n, table)) as T;
  if (node && typeof node === "object") {
    const o = { ...(node as Record<string, unknown>) };
    if (o.kind === "call") {
      const callee = o.callee as Expr;
      if (callee.kind === "name" && table[callee.name])
        o.callee = { kind: "name", name: table[callee.name]! };
    }
    for (const k of Object.keys(o)) o[k] = renameLiftCalls(o[k], table);
    return o as T;
  }
  return node;
}

/** Brace-body statement parser shared by Fe/Noir/Cadence/Frama-C/Bluespec. */
export class BraceParser {
  p: Parser;
  once: Once;
  constructor(src: string, public cfg: LiftCfg, public losses: Losses) {
    const toks = lex(src);
    if (cfg.powCaret) for (const t of toks) if (t.value === "^") t.value = "**";
    this.p = new Parser(toks, cfg.lang);
    this.once = makeOnce(losses);
    this.p.keywords = cfg.keywords ??
      { true: { kind: "bool", value: true }, false: { kind: "bool", value: false } };
    if (cfg.opMap) this.p.opMap = cfg.opMap;
    if (cfg.primaryHook) this.p.primaryHook = (pp) => cfg.primaryHook!(pp, this.once);
  }
  expr(): Expr { return renameLiftCalls(this.p.parseExpr(), this.cfg.liftCalls); }
  /** Wrap an in-flight core Parser (lambda block bodies in primary hooks). */
  static wrap(p: Parser, cfg: LiftCfg, once: Once): BraceParser {
    const bp = Object.create(BraceParser.prototype) as BraceParser;
    bp.p = p; bp.cfg = cfg; bp.once = once;
    bp.losses = undefined as unknown as Losses;
    return bp;
  }
  /** Type in `name`, `name<args>`, `name[]`, `[n]name`, `&name`, `name?`, `(a, b)` form. */
  type(): Type {
    const p = this.p;
    while (["&", "mut", "ref", "const", "pub", "access"].includes(p.peek().value)) {
      if (p.is("&")) this.once("T1", `${this.cfg.lang}/reference`, "reference type bridged to value type");
      p.next();
      if (p.is("(")) { p.next(); while (!p.is(")") && !p.eof()) p.next(); p.expect(")"); }
    }
    if (p.is("[")) { // [n]T or []T
      p.next();
      if (!p.is("]")) this.expr();
      p.expect("]");
      return T.array(this.type());
    }
    if (p.is("(")) {
      p.next();
      const parts: Type[] = [];
      if (!p.is(")")) { do { parts.push(this.type()); } while (p.match(",")); }
      p.expect(")");
      if (parts.length === 0) return T.void;
      if (parts.length === 1) return parts[0]!;
      this.once("T1", `${this.cfg.lang}/tuple-type`, "tuple type lowered to named Tuple");
      return T.named("Tuple", parts);
    }
    let name = p.ident();
    while (p.is("::") || (p.is(".") && p.peek(1).kind === "ident")) {
      p.next(); name = p.ident();
    }
    let args: Type[] = [];
    if (p.is("<")) {
      p.next();
      if (!p.is(">")) { do { args.push(this.type()); } while (p.match(",")); }
      p.expect(">");
    }
    let t: Type;
    const base = this.cfg.types[name];
    if (this.cfg.widthWords?.has(name))
      this.once("T1", `${this.cfg.lang}/int-width`, `${name} lifted as IR int/float; width not in IR`);
    if (["Vec", "vector", "Array", "List", "Seq"].includes(name) && args.length)
      t = T.array(args[0]!);
    else if (["Option", "Optional", "Maybe"].includes(name) && args.length)
      t = T.option(args[0]!);
    else if (["Map", "Dictionary", "HashMap", "mapping"].includes(name) && args.length >= 2)
      t = T.map(args[0]!, args[1]!);
    else if (base) t = base;
    else t = T.named(name, args.length ? args : undefined);
    while (p.is("[") && p.peek(1).value === "]") { p.next(); p.next(); t = T.array(t); }
    if (p.is("?")) { p.next(); t = T.option(t); }
    return t;
  }
  /** `(a: T, b: U)` or `(T a, U b)` param list; caller consumed nothing. */
  params(style: "colon" | "type-first" | "space"): Param[] {
    const p = this.p;
    p.expect("(");
    const out: Param[] = [];
    while (!p.is(")") && !p.eof()) {
      while (["pub", "mut", "ref", "const", "access"].includes(p.peek().value)) {
        p.next();
        if (p.is("(")) { p.next(); while (!p.is(")") && !p.eof()) p.next(); p.expect(")"); }
      }
      if (p.is(")")) break;
      if (style === "colon") {
        const name = p.ident();
        let type: Type | undefined;
        if (p.match(":")) type = this.type();
        out.push({ name, type });
      } else if (style === "type-first") {
        const type = this.type();
        const name = p.is(")") || p.is(",") ? `p${out.length}` : p.ident();
        out.push({ name, type });
      } else { // space: name Type | name: Type both seen
        const name = p.ident();
        if (p.match(":")) out.push({ name, type: this.type() });
        else if (!p.is(",") && !p.is(")")) out.push({ name, type: this.type() });
        else out.push({ name });
      }
      if (p.match("=")) { // default value: not in IR param beyond default expr
        out[out.length - 1]!.default = this.expr();
      }
      if (!p.match(",")) break;
    }
    p.expect(")");
    return out;
  }
  block(): Stmt[] {
    this.p.expect("{");
    const body = this.stmts();
    this.p.expect("}");
    return body;
  }
  stmts(): Stmt[] {
    const out: Stmt[] = [];
    while (!this.p.is("}") && !this.p.eof()) {
      const before = this.p.pos;
      out.push(...this.stmt());
      if (this.p.pos === before) { // never spin on an unclaimed token
        const bad = this.p.next();
        this.once("T2", `${this.cfg.lang}/parse`, `unrecognised token "${bad.value}" line ${bad.span.line}`);
        out.push({ kind: "native", source: bad.value, lang: this.cfg.lang });
      }
    }
    if (this.cfg.tailReturn && out.length) {
      const last = out[out.length - 1]!;
      if (last.kind === "expr") out[out.length - 1] = { kind: "return", value: last.expr };
    }
    return out;
  }
  stmt(): Stmt[] {
    const p = this.p, cfg = this.cfg;
    const hooked = cfg.stmtHook?.(this);
    if (hooked) return hooked;
    if (p.match(";")) return [];
    if (p.peek().kind === "comment") {
      const t = p.next(); return [{ kind: "comment", text: t.value }];
    }
    const letKws = cfg.letKws ?? ["let", "var", "const"];
    if (letKws.includes(p.peek().value) && p.peek(1).kind === "ident") {
      const kw = p.next().value;
      let mutable = kw === "var";
      if (p.is("mut")) { p.next(); mutable = true; }
      const name = p.ident();
      let type: Type | undefined;
      if (p.match(":")) type = this.type();
      let init: Expr | undefined;
      if (p.match("=") || p.match(":=")) init = this.expr();
      p.match(";");
      return [{ kind: "let", name, type, mutable, init }];
    }
    if (p.is("return")) {
      p.next();
      const value = p.is(";") || p.is("}") ? undefined : this.expr();
      p.match(";");
      return [{ kind: "return", value }];
    }
    if (p.is("if")) {
      p.next();
      const paren = p.match("(");
      const cond = this.expr();
      if (paren) p.expect(")");
      const then = p.is("{") ? this.block() : this.stmt();
      let els: Stmt[] | undefined;
      if (p.is("else")) {
        p.next();
        els = p.is("if") ? this.stmt() : p.is("{") ? this.block() : this.stmt();
      }
      return [{ kind: "if", cond, then, else: els }];
    }
    if (p.is("while")) {
      p.next();
      const paren = p.match("(");
      const cond = this.expr();
      if (paren) p.expect(")");
      const body = p.is("{") ? this.block() : this.stmt();
      return [{ kind: "while", cond, body }];
    }
    if (p.is("for")) {
      p.next();
      const paren = p.match("(");
      // C-style: for (init; cond; step)
      const save = p.pos;
      try {
        const initStmts = this.stmt();
        if (p.pos > save && initStmts.length && !p.is("in")) {
          const cond = p.is(";") ? undefined : this.expr();
          p.match(";");
          const stepStmts = p.is(")") ? [] : this.stmt();
          if (paren) p.expect(")");
          const body = p.is("{") ? this.block() : this.stmt();
          return [{ kind: "forC", init: initStmts[0], cond, step: stepStmts[0], body }];
        }
      } catch { p.pos = save; }
      p.pos = save;
      const name = p.ident();
      if (p.is("in") || p.is("of") || p.is(":")) {
        p.next();
        let iter = this.expr();
        if (p.is("..") || p.is("..=")) {
          const op = p.next().value;
          iter = { kind: "binary", op, left: iter, right: this.expr() };
        }
        if (paren) p.expect(")");
        const body = p.is("{") ? this.block() : this.stmt();
        // a..b / a..=b range expr arrives as binary .. from some lexers
        if (iter.kind === "binary" && (iter.op === ".." || iter.op === "..="))
          return [{ kind: "forRange", name, from: iter.left, to: iter.right,
            inclusive: iter.op === "..=", body }];
        return [{ kind: "forEach", name, iter, body }];
      }
      this.once("T2", `${cfg.lang}/for`, "for loop form not in subset");
      return [{ kind: "native", source: `for ${name}`, lang: cfg.lang }];
    }
    if (p.is("break")) { p.next(); p.match(";"); return [{ kind: "break" }]; }
    if (p.is("continue")) { p.next(); p.match(";"); return [{ kind: "continue" }]; }
    if (p.is("{")) return this.block();
    // type-first declaration: int x = 1;  Point p;
    if (cfg.typeFirst && p.peek().kind === "ident" &&
        (p.peek().value in cfg.types || /^[A-Z]/.test(p.peek().value)) &&
        p.peek(1).kind === "ident" && ["=", ";", ",", "["].includes(p.peek(2).value)) {
      const type = this.type();
      const name = p.ident();
      let init: Expr | undefined;
      if (p.match("=")) init = this.expr();
      p.match(";");
      return [{ kind: "let", name, type, mutable: true, init }];
    }
    // try/catch/finally: catch (Type name) | catch (name) | catch name |
    // on Type catch (name) | on Type { } (Dart). Multiple handlers keep
    // every clause in `catches`; catchName/Type/Body mirror the first.
    if (p.is("try") && p.peek(1).value === "{") {
      p.next();
      const body = this.block();
      const catches: { name?: string; type?: string; body: Stmt[] }[] = [];
      for (;;) {
        let ctype: string | undefined, cname: string | undefined;
        if (p.is("on") && p.peek(1).kind === "ident") {
          p.next(); ctype = p.ident();
          while (p.is(".") && p.peek(1).kind === "ident") { p.next(); ctype = p.ident(); }
          if (!p.is("catch") && !p.is("{")) break;
        }
        if (p.is("catch")) {
          p.next();
          if (p.match("(")) {
            const words: string[] = [];
            while (!p.is(")") && !p.eof()) {
              const t = p.next();
              if (t.kind === "ident" && !["const", "final"].includes(t.value))
                words.push(t.value);
              if (t.value === "&" || t.value === "*") words.pop();
            }
            p.expect(")");
            if (words.length >= 2) { ctype = words[words.length - 2]; cname = words[words.length - 1]; }
            else if (words.length === 1)
              if (/^[A-Z]/.test(words[0]!)) ctype = ctype ?? words[0];
              else cname = words[0];
          } else if (p.peek().kind === "ident" && p.peek(1).value === "{") {
            cname = p.ident();
          }
        } else if (!ctype) break;
        const cbody = p.is("{") ? this.block() : this.stmt();
        catches.push({ name: cname, type: ctype, body: cbody });
      }
      let finallyBody: Stmt[] | undefined;
      if (p.is("finally")) { p.next(); finallyBody = p.is("{") ? this.block() : this.stmt(); }
      const first = catches[0];
      return [{ kind: "try", body,
        catchName: first?.name, catchType: first?.type, catchBody: first?.body,
        catches: catches.length > 1 ? catches : undefined, finallyBody }];
    }
    if (p.is("throw")) {
      p.next();
      const value = p.is(";") || p.is("}") ? undefined : this.expr();
      p.match(";");
      return [{ kind: "throw", value }];
    }
    // nested class/interface/trait/protocol/struct/record ->
    // canonical __class/__interface marker statement (see ir.ts);
    // stmtsStr renders it, lowerModule/lowerNestedDecls lower it.
    if (["class", "interface", "trait", "protocol", "struct", "record"].includes(p.peek().value) &&
        p.peek(1).kind === "ident" &&
        ["{", "extends", ":", "(", "<"].includes(p.peek(2).value)) {
      const kw = p.next().value;
      const name = p.ident();
      let extendsName = "";
      // record Point(int x, int y) / class C(params): params become fields
      const ctorFields: { name: string; init: Expr | null }[] = [];
      if (p.is("(")) {
        for (const prm of this.params("colon"))
          ctorFields.push({ name: prm.name, init: prm.default ?? null });
      }
      while (!p.is("{") && !p.is(";") && !p.eof()) {
        if ((p.is("extends") || p.is(":")) && p.peek(1).kind === "ident") {
          p.next(); extendsName = p.ident();
        } else if (p.is("<")) { // generic params/args: skip balanced-ish
          let depth = 0;
          do { const v = p.next().value; if (v === "<") depth++; else if (v === ">") depth--; }
          while (depth > 0 && !p.eof());
        } else p.next();
      }
      const methods: { key: Expr; value: Expr }[] = [];
      const fields: { key: Expr; value: Expr }[] = ctorFields.map((f) => ({
        key: { kind: "string" as const, value: f.name },
        value: f.init ?? { kind: "null" as const } }));
      const fieldTypes: { key: Expr; value: Expr }[] = [];
      if (p.match(";")) { /* bodiless record/struct */ }
      else if (p.is("{")) {
        p.next();
        while (!p.is("}") && !p.eof()) {
          if (p.match(";") || p.match(",")) continue;
          let isStatic = false, isAsync = false;
          while (["public", "private", "protected", "static", "abstract",
                  "final", "override", "readonly", "pub", "virtual",
                  "async", "sealed", "late", "external"].includes(p.peek().value)) {
            const m = p.next().value;
            if (m === "static") isStatic = true;
            if (m === "async") isAsync = true;
          }
          if (p.is("}") || p.eof()) break;
          if (p.peek().kind !== "ident") { p.next(); continue; }
          // member head: [Type] name | name, then ( = method, else field
          const save = p.pos;
          let mname = p.ident();
          let mtype: Type | undefined;
          if (p.peek().kind === "ident" &&
              ["(", ":", "=", ";", ","].includes(p.peek(1).value)) {
            // type-first: `int area()` / `int x;`
            mtype = this.cfg.types[mname] ?? T.named(mname);
            mname = p.ident();
          }
          if (p.is("(")) {
            let params: Param[];
            const psave = p.pos;
            try { params = this.params("colon"); }
            catch { p.pos = psave; params = this.params("type-first"); }
            let ret = mtype;
            if (p.match(":") || p.match("->")) ret = this.type();
            if (p.is("async")) p.next(); // Dart: f() async { }
            let mbody: Stmt[] = [];
            if (p.is("{")) mbody = this.block();
            else if (p.match("=>") || p.match("=")) {
              mbody = [{ kind: "return", value: this.expr() }]; p.match(";");
            } else p.match(";");
            methods.push({
              key: { kind: "string", value: isStatic ? `static:${mname}` : mname },
              value: { kind: "lambda", params, ret, body: mbody,
                async: isAsync || undefined } });
          } else {
            if (p.match(":")) mtype = this.type();
            let init: Expr = { kind: "null" };
            if (p.match("=")) init = this.expr();
            p.match(";"); p.match(",");
            fields.push({ key: { kind: "string", value: mname }, value: init });
            fieldTypes.push({ key: { kind: "string", value: mname },
              value: mtype ? { kind: "string", value: mtype.kind === "named" ? mtype.name : mtype.kind }
                           : { kind: "null" } });
            void save;
          }
        }
        p.expect("}");
      }
      p.match(";");
      const isIface = ["interface", "trait", "protocol"].includes(kw);
      this.once("T1", `${cfg.lang}/nested-${kw}`,
        `nested ${kw} ${name} lifted as a marker declaration`);
      return [{ kind: "expr", expr: { kind: "call",
        callee: { kind: "name", name: isIface ? "__interface" : "__class" },
        args: isIface
          ? [{ kind: "string", value: name }, { kind: "string", value: extendsName },
             { kind: "map", entries: fieldTypes }, { kind: "map", entries: methods }]
          : [{ kind: "string", value: name }, { kind: "string", value: extendsName },
             { kind: "map", entries: methods }, { kind: "map", entries: fields }] } }];
    }
    // nested def: fn/fun/function/def name(params) [: ret] { body }
    //   -> let name = lambda(params, body)  (IR has no nested fn stmt)
    if ((["fn", "fun", "function", "def"].includes(p.peek().value) &&
        p.peek(1).kind === "ident" && p.peek(2).value === "(") ||
        (p.is("async") && ["fn", "fun", "function", "def"].includes(p.peek(1).value) &&
        p.peek(2).kind === "ident" && p.peek(3).value === "(")) {
      const isAsync = p.match("async");
      p.next();
      const name = p.ident();
      const params = this.params("colon");
      let ret: Type | undefined;
      if (p.match(":") || p.match("->")) ret = this.type();
      let body: Stmt[];
      if (p.is("{")) body = this.block();
      else if (p.match("=>") || p.match("=")) {
        body = [{ kind: "return", value: this.expr() }];
        p.match(";");
      } else throw new Error(`nested def ${name} has no body`);
      this.once("T1", `${cfg.lang}/nested-def`,
        `nested def ${name} lifted as a lambda binding`);
      return [{ kind: "let", name, mutable: true,
        init: { kind: "lambda", params, ret, body, async: isAsync || undefined } }];
    }
    // nested enum: enum Name { A, B = 4, C } -> let Name_A = 0; ...
    if (p.is("enum") && p.peek(1).kind === "ident" && p.peek(2).value === "{") {
      p.next();
      const name = p.ident();
      p.expect("{");
      const out: Stmt[] = [];
      let nextVal = 0;
      while (!p.is("}") && !p.eof()) {
        if (p.match(",") || p.match(";")) continue;
        const variant = p.ident();
        let value = nextVal;
        if (p.match("=")) {
          const e = this.expr();
          if (e.kind === "int") value = e.value;
          else this.once("T1", `${cfg.lang}/enum-value`,
            `enum ${name}.${variant} non-literal value bridged to ordinal`);
        }
        out.push({ kind: "let", name: `${name}_${variant}`, mutable: false,
          init: { kind: "int", value } });
        nextVal = value + 1;
        p.match(",");
      }
      p.expect("}");
      p.match(";");
      this.once("T1", `${cfg.lang}/enum`,
        `nested enum ${name} lifted as ordinal constants`);
      return out;
    }
    // expression / assignment statement
    const e = this.expr();
    if (["=", "+=", "-=", "*=", "/=", "%=", "**=", "//=", "&=", "|=", "^=",
         "<<=", ">>=", "??=", "||=", "&&="].includes(p.peek().value)) {
      const op = p.next().value;
      const value = this.expr();
      p.match(";");
      return [{ kind: "assign", target: e, op, value }];
    }
    if (p.match(":=")) {
      const value = this.expr();
      p.match(";");
      return e.kind === "name"
        ? [{ kind: "let", name: e.name, mutable: true, init: value }]
        : [{ kind: "assign", target: e, op: "=", value }];
    }
    p.match(";");
    return [incdecAssign(e) ?? { kind: "expr", expr: e }];
  }
}
// ------------------------------------------------- nested decl lowering
// enum / struct / record / class / interface decls have no form in most
// subset presets, but they lower exactly-ish to shapes every preset
// already emits, so refusing them T2 wastes a whole module:
//   enum Color { Red, Green }  -> const Color_Red = 0; const Color_Green = 1
//                                 (Color.Green references rewritten)
//   struct/record Point { x, y } -> fn Point_new(x, y) { return {"x": x, ...} }
//                                 (or [x, y] where maps are unsupported;
//                                  p.x on a known Point rewritten to p["x"]/p[0])
//   class Counter { total; add(n) {...} }
//                              -> Counter_new(total) + Counter_add(this, n)
//                                 (self/this.total rewritten to index form;
//                                  empty-body methods = interface stubs)
// Every lowering is T1-reported; nothing is silent.
export type NestedOpts = {
  /** instance representation; "none" keeps struct/class for caller T2 */
  repr?: "map" | "array" | "none";
  enum?: boolean;   // default true
  struct?: boolean; // default repr !== "none"
  class?: boolean;  // default repr !== "none" (fieldless always lowers)
};
type Field = { name: string; type?: Type; init?: Expr };
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export function lowerNestedDecls(module0: Module, lang: string,
  losses: Losses, opts: NestedOpts = {}): Module {
  const repr = opts.repr ?? "map";
  const doEnum = opts.enum ?? true;
  const doStruct = opts.struct ?? repr !== "none";
  const doClass = opts.class ?? repr !== "none";
  const module = clone(module0);
  const once = makeOnce(losses);
  const enums = new Map<string, string[]>();
  const fieldsOf = new Map<string, Field[]>();
  for (const d of module.decls) {
    if (d.kind === "enum" && doEnum) enums.set(d.name, d.variants);
    if (d.kind === "struct" && doStruct) fieldsOf.set(d.name, d.fields);
    if (d.kind === "class" && (doClass || d.fields.length === 0))
      fieldsOf.set(d.name, d.fields);
  }
  if (!enums.size && !fieldsOf.size) return module;
  const reprExpr = (typeName: string, values: Expr[]): Expr =>
    repr === "none" ? { kind: "int", value: 0 }
    : repr === "array"
      ? { kind: "array", items: values }
      : { kind: "map", entries: (fieldsOf.get(typeName) ?? []).map((f, i) => ({
          key: { kind: "string" as const, value: f.name }, value: values[i]! })) };
  const fieldIndex = (obj: Expr, typeName: string, field: string): Expr | null => {
    const fields = fieldsOf.get(typeName);
    if (!fields) return null;
    const pos = fields.findIndex((f) => f.name === field);
    if (pos < 0) return null;
    return { kind: "index", object: obj,
      index: repr === "array" || (repr === "none" && fields.length === 0)
        ? { kind: "int", value: pos }
        : { kind: "string", value: field } };
  };
  const typeOfInit = (e: Expr | undefined): string | undefined => {
    if (!e) return undefined;
    if (e.kind === "new" && e.callee.kind === "name" && fieldsOf.has(e.callee.name))
      return e.callee.name;
    if (e.kind === "call" && e.callee.kind === "name" &&
        e.callee.name.endsWith("_new") &&
        fieldsOf.has(e.callee.name.slice(0, -4)))
      return e.callee.name.slice(0, -4);
    return undefined;
  };
  // Rewrite member/enum references; env maps local name -> decl type name.
  const rwExpr = (e: Expr, env: Map<string, string>): Expr => {
    switch (e.kind) {
      case "member": {
        if (e.object.kind === "name" && enums.has(e.object.name) &&
            enums.get(e.object.name)!.includes(e.name))
          return { kind: "name", name: `${e.object.name}_${e.name}` };
        const obj = rwExpr(e.object, env);
        const t = e.object.kind === "name" ? env.get(e.object.name)
          : typeOfInit(e.object);
        if (t) { const ix = fieldIndex(obj, t, e.name); if (ix) return ix; }
        return { ...e, object: obj };
      }
      case "lambda": {
        const inner = new Map(env);
        for (const p of e.params)
          if (p.type?.kind === "named" && fieldsOf.has(p.type.name))
            inner.set(p.name, p.type.name);
        return { ...e, body: Array.isArray(e.body)
          ? rwStmts(e.body, inner) : rwExpr(e.body, inner) };
      }
      case "binary": return { ...e, left: rwExpr(e.left, env), right: rwExpr(e.right, env) };
      case "unary": case "await": return { ...e, expr: rwExpr(e.expr, env) };
      case "new":
        if (e.callee.kind === "name" && fieldsOf.has(e.callee.name))
          return { kind: "call",
            callee: { kind: "name", name: `${e.callee.name}_new` },
            args: e.args.map((a) => rwExpr(a, env)) };
        return { ...e, callee: rwExpr(e.callee, env),
          args: e.args.map((a) => rwExpr(a, env)) };
      case "call":
        return { ...e, callee: rwExpr(e.callee, env),
          args: e.args.map((a) => rwExpr(a, env)) };
      case "index":
        return { ...e, object: rwExpr(e.object, env), index: rwExpr(e.index, env) };
      case "array": return { ...e, items: e.items.map((a) => rwExpr(a, env)) };
      case "map":
        return { ...e, entries: e.entries.map((en) => ({
          key: rwExpr(en.key, env), value: rwExpr(en.value, env) })) };
      case "ternary":
        return { ...e, cond: rwExpr(e.cond, env), then: rwExpr(e.then, env),
          else: rwExpr(e.else, env) };
      case "interp":
        return { ...e, parts: e.parts.map((p) =>
          typeof p === "string" ? p : rwExpr(p, env)) };
      default: return e;
    }
  };
  const rwStmts = (ss: Stmt[], env: Map<string, string>): Stmt[] =>
    ss.map((s): Stmt => {
      switch (s.kind) {
        case "let": {
          const init = s.init ? rwExpr(s.init, env) : undefined;
          const t = (s.type?.kind === "named" && fieldsOf.has(s.type.name)
            ? s.type.name : undefined) ?? typeOfInit(s.init);
          if (t) env.set(s.name, t);
          return { ...s, init };
        }
        case "assign": {
          const value = rwExpr(s.value, env);
          const target = rwExpr(s.target, env);
          if (s.target.kind === "name") {
            const t = typeOfInit(s.value);
            if (t) env.set(s.target.name, t);
          }
          return { ...s, target, value };
        }
        case "return": return { ...s, value: s.value ? rwExpr(s.value, env) : undefined };
        case "expr": return { ...s, expr: rwExpr(s.expr, env) };
        case "throw": return { ...s, value: s.value ? rwExpr(s.value, env) : undefined };
        case "if":
          return { ...s, cond: rwExpr(s.cond, env),
            then: rwStmts(s.then, new Map(env)),
            else: s.else ? rwStmts(s.else, new Map(env)) : undefined };
        case "while":
          return { ...s, cond: rwExpr(s.cond, env), body: rwStmts(s.body, new Map(env)) };
        case "forRange":
          return { ...s, from: rwExpr(s.from, env), to: rwExpr(s.to, env),
            body: rwStmts(s.body, new Map(env)) };
        case "forEach":
          return { ...s, iter: rwExpr(s.iter, env), body: rwStmts(s.body, new Map(env)) };
        case "forC":
          return { ...s,
            init: s.init ? rwStmts([s.init], env)[0] : undefined,
            cond: s.cond ? rwExpr(s.cond, env) : undefined,
            step: s.step ? rwStmts([s.step], env)[0] : undefined,
            body: rwStmts(s.body, new Map(env)) };
        case "try":
          return { ...s, body: rwStmts(s.body, new Map(env)),
            catchBody: s.catchBody ? rwStmts(s.catchBody, new Map(env)) : undefined,
            catches: s.catches?.map((c) => ({ ...c, body: rwStmts(c.body, new Map(env)) })),
            finallyBody: s.finallyBody ? rwStmts(s.finallyBody, new Map(env)) : undefined };
        default: return s;
      }
    });
  const envFor = (params: Param[]): Map<string, string> => {
    const env = new Map<string, string>();
    for (const p of params)
      if (p.type?.kind === "named" && fieldsOf.has(p.type.name))
        env.set(p.name, p.type.name);
    return env;
  };
  const decls: Decl[] = [];
  for (const d of module.decls) {
    if (d.kind === "enum" && doEnum) {
      once("T1", `${lang}/enum`,
        `enum ${d.name} lowered to ordinal constants ${d.name}_*`);
      d.variants.forEach((v, i) => decls.push({
        kind: "const", name: `${d.name}_${v}`, type: T.int,
        value: { kind: "int", value: i }, exported: d.exported }));
    } else if (d.kind === "struct" && doStruct) {
      once("T1", `${lang}/struct`,
        `struct/record ${d.name} lowered to ${d.name}_new returning a ` +
        `${repr === "array" ? "positional array" : "field map"}`);
      decls.push({ kind: "fn", name: `${d.name}_new`, exported: d.exported,
        params: d.fields.map((f) => ({ name: f.name, type: f.type })),
        ret: T.named(d.name),
        body: [{ kind: "return", value: reprExpr(d.name,
          d.fields.map((f) => ({ kind: "name" as const, name: f.name }))) }] });
    } else if (d.kind === "class" && (doClass || d.fields.length === 0)) {
      const isIface = d.fields.length === 0 &&
        d.methods.every((m) => m.body.length === 0);
      once("T1", `${lang}/${isIface ? "interface" : "class"}`,
        `${isIface ? "interface" : "class"} ${d.name} lowered to ` +
        `${d.name}_* functions` +
        (d.extends ? `; inheritance from ${d.extends} dropped` : ""));
      let hasCtor = false;
      for (const m of d.methods) {
        const env = envFor(m.params);
        env.set("this", d.name);
        env.set("self", d.name);
        // self -> this so the added receiver param is the one referenced
        const renamed = clone(m.body);
        walk(renamed, (o) => {
          if (o.kind === "name" && o.name === "self") o.name = "this";
        });
        const body = rwStmts(renamed, env);
        if (m.isConstructor) {
          hasCtor = true;
          decls.push({ kind: "fn", name: `${d.name}_new`, params: m.params,
            ret: T.named(d.name), exported: d.exported, async: m.async,
            body: [
              { kind: "let", name: "this", type: T.named(d.name), mutable: true,
                init: reprExpr(d.name, d.fields.map((f) =>
                  f.init ? rwExpr(f.init, new Map()) : { kind: "null" as const })) },
              ...body,
              { kind: "return", value: { kind: "name", name: "this" } },
            ] });
        } else {
          if (body.length === 0)
            once("T1", `${lang}/interface`,
              `method ${d.name}.${m.name} has no body; stub returns 0`);
          decls.push({ kind: "fn", name: `${d.name}_${m.name}`,
            exported: d.exported, async: m.async,
            params: m.static ? m.params
              : [{ name: "this", type: T.named(d.name) }, ...m.params],
            ret: m.ret,
            body: body.length ? body
              : [{ kind: "return", value: { kind: "int", value: 0 } }] });
        }
      }
      if (!hasCtor)
        decls.push({ kind: "fn", name: `${d.name}_new`, exported: d.exported,
          params: d.fields.map((f) => ({ name: f.name, type: f.type,
            default: f.init ? rwExpr(f.init, new Map()) : undefined })),
          ret: T.named(d.name),
          body: [{ kind: "return", value: reprExpr(d.name,
            d.fields.map((f) => ({ kind: "name" as const, name: f.name }))) }] });
    } else if (d.kind === "fn") {
      decls.push({ ...d, body: rwStmts(d.body, envFor(d.params)) });
    } else if (d.kind === "const") {
      decls.push({ ...d, value: rwExpr(d.value, new Map()) });
    } else decls.push(d);
  }
  return { ...module, decls };
}

/** Expand compound assignment to plain assignment where the target is
 * pure (name/member/index chain over pure indexes: no double-eval).
 * Default: only ops most subsets lack (**= //= &= |= ^= <<= >>= ??=
 * ||= &&=); `all` also expands += -= *= /= %=. Exact for pure targets. */
const BASIC_COMPOUND = new Set(["+=", "-=", "*=", "/=", "%="]);
function pureTarget(e: Expr): boolean {
  switch (e.kind) {
    case "name": case "int": case "float": case "string": case "bool":
    case "null": return true;
    case "member": return pureTarget(e.object);
    case "index": return pureTarget(e.object) && pureTarget(e.index);
    case "binary": return pureTarget(e.left) && pureTarget(e.right);
    case "unary": return pureTarget(e.expr);
    default: return false;
  }
}
export function expandCompoundAssign(module0: Module,
  opts: { all?: boolean } = {}): Module {
  const module = clone(module0);
  const rwExpr = (e: Expr): Expr => {
    switch (e.kind) {
      case "lambda":
        return { ...e, body: Array.isArray(e.body) ? rwStmts(e.body) : rwExpr(e.body) };
      case "binary": return { ...e, left: rwExpr(e.left), right: rwExpr(e.right) };
      case "unary": case "await": return { ...e, expr: rwExpr(e.expr) };
      case "call": case "new":
        return { ...e, callee: rwExpr(e.callee), args: e.args.map(rwExpr) };
      case "member": return { ...e, object: rwExpr(e.object) };
      case "index": return { ...e, object: rwExpr(e.object), index: rwExpr(e.index) };
      case "array": return { ...e, items: e.items.map(rwExpr) };
      case "map":
        return { ...e, entries: e.entries.map((en) => ({
          key: rwExpr(en.key), value: rwExpr(en.value) })) };
      case "ternary":
        return { ...e, cond: rwExpr(e.cond), then: rwExpr(e.then), else: rwExpr(e.else) };
      case "interp":
        return { ...e, parts: e.parts.map((p) => typeof p === "string" ? p : rwExpr(p)) };
      default: return e;
    }
  };
  const rwStmts = (ss: Stmt[]): Stmt[] => ss.map((s): Stmt => {
    switch (s.kind) {
      case "assign": {
        const target = rwExpr(s.target), value = rwExpr(s.value);
        if (s.op !== "=" && s.op.endsWith("=") &&
            (opts.all || !BASIC_COMPOUND.has(s.op)) && pureTarget(target))
          return { kind: "assign", target, op: "=",
            value: { kind: "binary", op: s.op.slice(0, -1),
              left: clone(target), right: value } };
        return { ...s, target, value };
      }
      case "let": return { ...s, init: s.init ? rwExpr(s.init) : undefined };
      case "return": return { ...s, value: s.value ? rwExpr(s.value) : undefined };
      case "expr": return { ...s, expr: rwExpr(s.expr) };
      case "throw": return { ...s, value: s.value ? rwExpr(s.value) : undefined };
      case "if":
        return { ...s, cond: rwExpr(s.cond), then: rwStmts(s.then),
          else: s.else ? rwStmts(s.else) : undefined };
      case "while": return { ...s, cond: rwExpr(s.cond), body: rwStmts(s.body) };
      case "forRange":
        return { ...s, from: rwExpr(s.from), to: rwExpr(s.to), body: rwStmts(s.body) };
      case "forEach": return { ...s, iter: rwExpr(s.iter), body: rwStmts(s.body) };
      case "forC":
        return { ...s, init: s.init ? rwStmts([s.init])[0] : undefined,
          cond: s.cond ? rwExpr(s.cond) : undefined,
          step: s.step ? rwStmts([s.step])[0] : undefined, body: rwStmts(s.body) };
      case "try":
        return { ...s, body: rwStmts(s.body),
          catchBody: s.catchBody ? rwStmts(s.catchBody) : undefined,
          catches: s.catches?.map((c) => ({ ...c, body: rwStmts(c.body) })),
          finallyBody: s.finallyBody ? rwStmts(s.finallyBody) : undefined };
      default: return s;
    }
  });
  return { ...module, decls: module.decls.map((d) =>
    d.kind === "fn" ? { ...d, body: rwStmts(d.body) }
    : d.kind === "class" ? { ...d, methods: d.methods.map((m) => ({
        ...m, body: rwStmts(m.body) })) }
    : d.kind === "const" ? { ...d, value: rwExpr(d.value) }
    : d) };
}

/** Replace expressions the target subset cannot hold with `null`,
 * T2-declared once per construct. Emitting the unsupported syntax
 * anyway (the old behaviour) made our own emit unliftable: a declared
 * refusal must still produce parseable output. */
export function stubUnsupported(module0: Module, lang: string,
  losses: Losses, caps: { lambda?: boolean; map?: boolean; array?: boolean;
    placeholder?: Expr }): Module {
  if (caps.lambda !== false && caps.map !== false && caps.array !== false)
    return module0;
  const module = clone(module0);
  const once = makeOnce(losses);
  const rwExpr = (e: Expr): Expr => {
    if ((e.kind === "lambda" && caps.lambda === false) ||
        (e.kind === "map" && caps.map === false) ||
        (e.kind === "array" && caps.array === false)) {
      once("T2", `${lang}/${e.kind}`,
        `${e.kind} literal has no form in the ${lang} subset; emitted as null`);
      return clone(caps.placeholder ?? { kind: "null" });
    }
    switch (e.kind) {
      case "lambda":
        return { ...e, body: Array.isArray(e.body) ? rwStmts(e.body) : rwExpr(e.body) };
      case "binary": return { ...e, left: rwExpr(e.left), right: rwExpr(e.right) };
      case "unary": case "await": return { ...e, expr: rwExpr(e.expr) };
      case "call": case "new":
        return { ...e, callee: rwExpr(e.callee), args: e.args.map(rwExpr) };
      case "member": return { ...e, object: rwExpr(e.object) };
      case "index": return { ...e, object: rwExpr(e.object), index: rwExpr(e.index) };
      case "array": return { ...e, items: e.items.map(rwExpr) };
      case "map":
        return { ...e, entries: e.entries.map((en) => ({
          key: rwExpr(en.key), value: rwExpr(en.value) })) };
      case "ternary":
        return { ...e, cond: rwExpr(e.cond), then: rwExpr(e.then), else: rwExpr(e.else) };
      case "interp":
        return { ...e, parts: e.parts.map((p) => typeof p === "string" ? p : rwExpr(p)) };
      default: return e;
    }
  };
  const rwStmts = (ss: Stmt[]): Stmt[] => ss.map((s): Stmt => {
    switch (s.kind) {
      case "let": return { ...s, init: s.init ? rwExpr(s.init) : undefined };
      case "assign": return { ...s, target: rwExpr(s.target), value: rwExpr(s.value) };
      case "return": return { ...s, value: s.value ? rwExpr(s.value) : undefined };
      case "expr": return { ...s, expr: rwExpr(s.expr) };
      case "throw": return { ...s, value: s.value ? rwExpr(s.value) : undefined };
      case "if":
        return { ...s, cond: rwExpr(s.cond), then: rwStmts(s.then),
          else: s.else ? rwStmts(s.else) : undefined };
      case "while": return { ...s, cond: rwExpr(s.cond), body: rwStmts(s.body) };
      case "forRange":
        return { ...s, from: rwExpr(s.from), to: rwExpr(s.to), body: rwStmts(s.body) };
      case "forEach": return { ...s, iter: rwExpr(s.iter), body: rwStmts(s.body) };
      case "forC":
        return { ...s, init: s.init ? rwStmts([s.init])[0] : undefined,
          cond: s.cond ? rwExpr(s.cond) : undefined,
          step: s.step ? rwStmts([s.step])[0] : undefined, body: rwStmts(s.body) };
      case "try":
        return { ...s, body: rwStmts(s.body),
          catchBody: s.catchBody ? rwStmts(s.catchBody) : undefined,
          catches: s.catches?.map((c) => ({ ...c, body: rwStmts(c.body) })),
          finallyBody: s.finallyBody ? rwStmts(s.finallyBody) : undefined };
      default: return s;
    }
  });
  return { ...module, decls: module.decls.map((d) =>
    d.kind === "fn" ? { ...d, body: rwStmts(d.body) }
    : d.kind === "class" ? { ...d, methods: d.methods.map((m) => ({
        ...m, body: rwStmts(m.body) })) }
    : d.kind === "const" ? { ...d, value: rwExpr(d.value) }
    : d) };
}
/** Block-bodied lambdas have no form in most subset lambda syntaxes
 * (emitters used to print `{ ... }` / empty bodies — silently wrong).
 * Hoist each capture-free block lambda to a top-level fn (T1) and
 * reference it by name; a capturing one refuses T2 and stubs to null.
 * Single-return blocks become expression lambdas exactly. */
export function hoistBlockLambdas(module0: Module, lang: string,
  losses: Losses): Module {
  const module = clone(module0);
  const once = makeOnce(losses);
  const globals = new Set<string>(["print"]);
  for (const d of module.decls)
    if (d.kind === "fn" || d.kind === "const" || d.kind === "enum" ||
        d.kind === "struct" || d.kind === "class") globals.add(d.name);
  const hoisted: Decl[] = [];
  let counter = 0;
  const freeVars = (body: Stmt[], bound: Set<string>): Set<string> => {
    const free = new Set<string>();
    const visit = (node: unknown, boundNow: Set<string>) => {
      if (Array.isArray(node)) {
        // statement lists bind sequentially: a let covers later siblings
        const seq = new Set(boundNow);
        for (const n of node) {
          visit(n, seq);
          const o = n as Record<string, unknown>;
          if (o && (o.kind === "let" || o.kind === "forRange" ||
              o.kind === "forEach") && typeof o.name === "string")
            seq.add(o.name);
        }
        return;
      }
      if (!node || typeof node !== "object") return;
      const o = node as Record<string, unknown>;
      if (o.kind === "name" && typeof o.name === "string" &&
          !boundNow.has(o.name)) free.add(o.name);
      if (o.kind === "lambda" && Array.isArray(o.params)) {
        const inner = new Set(boundNow);
        for (const p of o.params as Param[]) inner.add(p.name);
        visit(o.body, inner);
        return;
      }
      const inner = new Set(boundNow);
      if ((o.kind === "let" || o.kind === "forRange" || o.kind === "forEach") &&
          typeof o.name === "string") inner.add(o.name);
      for (const k of Object.keys(o)) if (k !== "span") visit(o[k], inner);
    };
    visit(body, bound);
    return free;
  };
  const rwExpr = (e: Expr): Expr => {
    switch (e.kind) {
      case "lambda": {
        if (!Array.isArray(e.body))
          return { ...e, body: rwExpr(e.body) };
        const body = rwStmts(e.body);
        if (body.length === 1 && body[0]!.kind === "return")
          return { ...e, body: (body[0] as Extract<Stmt, { kind: "return" }>).value
            ?? { kind: "null" } };
        const bound = new Set(e.params.map((p) => p.name));
        const captures = [...freeVars(body, bound)]
          .filter((n) => !globals.has(n));
        if (captures.length) {
          once("T2", `${lang}/lambda-block`,
            `block lambda captures ${captures.join(", ")}; no closure form in subset`);
          return { kind: "null" };
        }
        const fname = `lambda_${counter++}`;
        globals.add(fname);
        hoisted.push({ kind: "fn", name: fname, params: e.params,
          ret: e.ret, body, async: e.async });
        once("T1", `${lang}/lambda-block`,
          "block lambda hoisted to a top-level function");
        return { kind: "name", name: fname };
      }
      case "binary": return { ...e, left: rwExpr(e.left), right: rwExpr(e.right) };
      case "unary": case "await": return { ...e, expr: rwExpr(e.expr) };
      case "call": case "new":
        return { ...e, callee: rwExpr(e.callee), args: e.args.map(rwExpr) };
      case "member": return { ...e, object: rwExpr(e.object) };
      case "index": return { ...e, object: rwExpr(e.object), index: rwExpr(e.index) };
      case "array": return { ...e, items: e.items.map(rwExpr) };
      case "map":
        return { ...e, entries: e.entries.map((en) => ({
          key: rwExpr(en.key), value: rwExpr(en.value) })) };
      case "ternary":
        return { ...e, cond: rwExpr(e.cond), then: rwExpr(e.then), else: rwExpr(e.else) };
      case "interp":
        return { ...e, parts: e.parts.map((p) => typeof p === "string" ? p : rwExpr(p)) };
      default: return e;
    }
  };
  const rwStmts = (ss: Stmt[]): Stmt[] => ss.map((s): Stmt => {
    switch (s.kind) {
      case "let": return { ...s, init: s.init ? rwExpr(s.init) : undefined };
      case "assign": return { ...s, target: rwExpr(s.target), value: rwExpr(s.value) };
      case "return": return { ...s, value: s.value ? rwExpr(s.value) : undefined };
      case "expr": return { ...s, expr: rwExpr(s.expr) };
      case "throw": return { ...s, value: s.value ? rwExpr(s.value) : undefined };
      case "if":
        return { ...s, cond: rwExpr(s.cond), then: rwStmts(s.then),
          else: s.else ? rwStmts(s.else) : undefined };
      case "while": return { ...s, cond: rwExpr(s.cond), body: rwStmts(s.body) };
      case "forRange":
        return { ...s, from: rwExpr(s.from), to: rwExpr(s.to), body: rwStmts(s.body) };
      case "forEach": return { ...s, iter: rwExpr(s.iter), body: rwStmts(s.body) };
      case "forC":
        return { ...s, init: s.init ? rwStmts([s.init])[0] : undefined,
          cond: s.cond ? rwExpr(s.cond) : undefined,
          step: s.step ? rwStmts([s.step])[0] : undefined, body: rwStmts(s.body) };
      case "try":
        return { ...s, body: rwStmts(s.body),
          catchBody: s.catchBody ? rwStmts(s.catchBody) : undefined,
          catches: s.catches?.map((c) => ({ ...c, body: rwStmts(c.body) })),
          finallyBody: s.finallyBody ? rwStmts(s.finallyBody) : undefined };
      default: return s;
    }
  });
  const decls = module.decls.map((d) =>
    d.kind === "fn" ? { ...d, body: rwStmts(d.body) }
    : d.kind === "class" ? { ...d, methods: d.methods.map((m) => ({
        ...m, body: rwStmts(m.body) })) }
    : d.kind === "const" ? { ...d, value: rwExpr(d.value) }
    : d);
  return { ...module, decls: [...decls, ...hoisted] };
}
/** Interface-shaped class decl: no constructor/static, every method a
 * bodiless signature. This is the IR convention for interface/trait/
 * protocol (fields = property signatures); emitters with a native
 * interface form render it as one instead of a class with empty bodies. */
export function isInterfaceClass(d: Decl): d is Extract<Decl, { kind: "class" }> {
  return d.kind === "class" && d.methods.length > 0 &&
    d.methods.every((m) => m.body.length === 0 && !m.isConstructor && !m.static);
}

/** Top-level enum with explicit values. IR enum variants carry no
 * values, so non-ordinal values are preserved as `Name_Variant` consts
 * alongside the enum decl (T1, never silently dropped); ordinal enums
 * (absent values, or 0,1,2,...) stay a plain enum decl. */
export function enumValueDecls(
  name: string,
  variants: { name: string; value?: Expr }[],
  lang: string, losses: Losses, exported?: boolean,
): Decl[] {
  const ordinal = variants.every((v, i) =>
    !v.value || (v.value.kind === "int" && v.value.value === i));
  const decl: Decl = { kind: "enum", name,
    variants: variants.map((v) => v.name), exported };
  if (ordinal) return [decl];
  makeOnce(losses)("T1", `${lang}/enum-value`,
    `enum ${name} explicit values preserved as ${name}_* consts; ` +
    `the enum decl itself is ordinal in IR`);
  return [decl, ...variants.flatMap((v): Decl[] => v.value
    ? [{ kind: "const", name: `${name}_${v.name}`, value: v.value, exported }]
    : [])];
}
/** Decl -> canonical nested-decl marker call (see ir.ts), for presets
 * whose statement parser meets a type declaration inside a body. */
export function declToMarker(d: Decl): Expr {
  const str = (value: string): Expr => ({ kind: "string", value });
  if (d.kind === "enum")
    return { kind: "call", callee: { kind: "name", name: "__enum" },
      args: [str(d.name), { kind: "map", entries: d.variants.map((v) => ({
        key: str(v), value: { kind: "null" } as Expr })) }] };
  if (d.kind === "struct")
    return { kind: "call", callee: { kind: "name", name: "__class" },
      args: [str(d.name), str(""), { kind: "map", entries: [] },
        { kind: "map", entries: d.fields.map((f) => ({
          key: str(f.name), value: { kind: "null" } as Expr })) }] };
  if (isInterfaceClass(d))
    return { kind: "call", callee: { kind: "name", name: "__interface" },
      args: [str(d.name), str(d.extends ?? ""),
        { kind: "map", entries: d.fields.map((f) => ({ key: str(f.name),
          value: f.type ? str(f.type.kind === "named" ? f.type.name : f.type.kind)
                         : { kind: "null" } as Expr })) },
        { kind: "map", entries: d.methods.map((m) => ({ key: str(m.name),
          value: { kind: "lambda", params: m.params, ret: m.ret, body: [] } as Expr })) }] };
  if (d.kind === "class")
    return { kind: "call", callee: { kind: "name", name: "__class" },
      args: [str(d.name), str(d.extends ?? ""),
        { kind: "map", entries: d.methods.map((m) => ({
          key: str(m.static ? `static:${m.name}` : m.name),
          value: { kind: "lambda", params: m.params, ret: m.ret, body: m.body,
            async: m.async } as Expr })) },
        { kind: "map", entries: d.fields.map((f) => ({
          key: str(f.name), value: f.init ?? { kind: "null" } as Expr })) }] };
  return { kind: "null" };
}
/** Parsed nested-decl marker (__class/__interface/__enum), or null.
 * Own-emitter presets must render this instead of leaking the marker. */
export type MarkerInfo = {
  kind: "class" | "interface" | "enum"; name: string; extends?: string;
  methods: { name: string; static?: boolean;
    lambda: Extract<Expr, { kind: "lambda" }> }[];
  fields: { name: string; value: Expr }[];
  variants: { name: string; value: Expr }[];
};
export function markerInfo(e: Expr | undefined): MarkerInfo | null {
  if (!e || e.kind !== "call" || e.callee.kind !== "name") return null;
  const m = e.callee.name;
  if (!["__class", "__interface", "__enum"].includes(m)) return null;
  const str = (x?: Expr) => x?.kind === "string" ? x.value : "";
  const entries = (x?: Expr) => x?.kind === "map" ? x.entries : [];
  const name = str(e.args[0]);
  if (m === "__enum") return { kind: "enum", name, methods: [], fields: [],
    variants: entries(e.args[1]).map((en) => ({ name: str(en.key), value: en.value })) };
  const methods = entries(m === "__interface" ? e.args[3] : e.args[2])
    .flatMap((en) => en.value.kind === "lambda" ? [{
      name: str(en.key).replace(/^static:/, ""),
      static: str(en.key).startsWith("static:"),
      lambda: en.value as Extract<Expr, { kind: "lambda" }> }] : []);
  const fields = entries(m === "__interface" ? e.args[2] : e.args[3])
    .map((en) => ({ name: str(en.key), value: en.value }));
  return { kind: m === "__interface" ? "interface" : "class", name,
    extends: str(e.args[1]) || undefined, methods, fields, variants: [] };
}
export type { Decl, Expr, Module, Param, Stmt, Type };

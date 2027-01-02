// Query presets: the 21 registered query languages from src/taxonomy.ts.
// A query lifts to ONE algebra call in a `_main` fn — never invented host
// control flow:
//   query({kind: "path",     root, steps: [...]})          JSONPath/JMESPath/
//                                                           XPath/jq/XQuery
//   query({kind: "graph",    patterns, where, return, ...}) Cypher/ISO GQL/
//                                                           Gremlin/SPARQL
//   query({kind: "metrics",  expr, stages?})                PromQL/LogQL
//   query({kind: "pipeline", source, stages: [...]})        KQL/Flux
//   query({kind: "logic",    head, body})                   Datalog
//   query({kind: "search",   expr})                         Lucene
//   query({kind: "dataflow", steps: [...]})                 Pig Latin
// Relational dialects (HiveQL/SOQL/PL/pgSQL/PL/SQL/T-SQL) share the SQL
// preset's select/insert/update/delete algebra (src/langs/sql.ts) behind a
// dialect transform layer; dialect-only constructs refuse T2 by name.
// Cross-kind emit is T2 (`<lang>/query-kind`) except the named bridges:
// graph<->graph, path<->path, metrics<->metrics, pipeline<->pipeline,
// pipeline<->select (KQL/Flux), select->graph (Cypher/GQL/Gremlin/SPARQL).
// Everything outside each named subset is T2, never silently dropped.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewStmt as Stmt} from "../ir";
import { Losses } from "../loss";
import { definePreset, type Semantics } from "../preset";
import { sql } from "./sql";

// ---- IR helpers -----------------------------------------------------------
const name = (n: string): Expr => ({ kind: "name", name: n });
const str = (v: string): Expr => ({ kind: "string", value: v });
const intE = (v: number): Expr => ({ kind: "int", value: v });
const boolE = (v: boolean): Expr => ({ kind: "bool", value: v });
const call = (callee: Expr, args: Expr[]): Expr => ({ kind: "call", callee, args });
const callN = (n: string, args: Expr[]): Expr => call(name(n), args);
const arr = (items: Expr[]): Expr => ({ kind: "array", items });
const mapOf = (entries: [string, Expr][]): Expr => ({
  kind: "map", entries: entries.map(([k, v]) => ({ key: str(k), value: v })),
});
const bin = (op: string, left: Expr, right: Expr): Expr =>
  ({ kind: "binary", op, left, right });
const member = (object: Expr, n: string): Expr => ({ kind: "member", object, name: n });
const CURRENT = "$current"; // path/filter current node, normalized across langs
const ROOT = "$root";
const cur = (): Expr => name(CURRENT);

function get(e: Expr | undefined, key: string): Expr | undefined {
  if (e?.kind !== "map") return undefined;
  return e.entries.find((en) => en.key.kind === "string" && en.key.value === key)?.value;
}
const asStr = (e: Expr | undefined, d = ""): string => (e?.kind === "string" ? e.value : d);
const asArr = (e: Expr | undefined): Expr[] => (e?.kind === "array" ? e.items : []);
const asNum = (e: Expr | undefined): number | undefined =>
  e?.kind === "int" || e?.kind === "float" ? e.value : undefined;

const queryModule = (queries: Expr[]): Module => ({
  decls: queries.length
    ? [{ kind: "fn", name: "_main", params: [],
         body: queries.map((q) => ({ kind: "expr", expr: q }) as Stmt) }]
    : [],
});
const queryCall = (entries: [string, Expr][]): Expr => callN("query", [mapOf(entries)]);

/** Extract query()/select() algebra calls; anything else is T2 for `lang`. */
function extractQueries(module: Module, losses: Losses, lang: string): Expr[] {
  const out: Expr[] = [];
  for (const d of module.decls) {
    if (d.kind === "fn" && d.name === "_main") {
      for (const s of d.body) {
        if (s.kind === "expr" && s.expr.kind === "call" &&
            s.expr.callee.kind === "name" &&
            ["query", "select", "insert", "update", "delete"].includes(s.expr.callee.name))
          out.push(s.expr);
        else losses.t2(`${lang}/host-stmt`,
          "host statement has no query-algebra form in this preset");
      }
    } else if (d.kind === "comment") { /* dropped on emit, as in sql */ }
    else losses.t2(`${lang}/host-decl`,
      `${d.kind} declaration has no query-algebra form in this preset`);
  }
  return out;
}
const qKind = (q: Expr): string =>
  q.kind === "call" && q.callee.kind === "name" && q.callee.name !== "query"
    ? "relational" : asStr(get(q.kind === "call" ? q.args[0] : undefined, "kind"));
const qMap = (q: Expr): Expr => (q.kind === "call" ? q.args[0] ?? mapOf([]) : mapOf([]));

// ---- shared lexer / expression parser -------------------------------------
type Tok = { kind: "ident" | "num" | "str" | "op" | "punct" | "var" | "eof";
  value: string; line: number };

function lexQ(src: string, opts: { lineComment?: string; blockComment?: [string, string] } = {}): Tok[] {
  const toks: Tok[] = [];
  let i = 0, line = 1;
  const adv = (n: number) => { for (let k = 0; k < n; k++) { if (src[i] === "\n") line++; i++; } };
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { adv(1); continue; }
    const startLine = line;
    if (opts.lineComment && src.startsWith(opts.lineComment, i)) {
      while (i < src.length && src[i] !== "\n") adv(1);
      continue;
    }
    if (opts.blockComment && src.startsWith(opts.blockComment[0], i)) {
      const end = src.indexOf(opts.blockComment[1], i + opts.blockComment[0].length);
      adv((end < 0 ? src.length : end + opts.blockComment[1].length) - i);
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      const q = c; adv(1); let val = "";
      while (i < src.length) {
        if (src[i] === "\\" && q !== "`") {
          const n = src[i + 1] ?? "";
          val += n === "n" ? "\n" : n === "t" ? "\t" : n === "r" ? "\r" : n;
          adv(2); continue;
        }
        if (src[i] === q) {
          if (q === "'" && src[i + 1] === "'") { val += "'"; adv(2); continue; }
          adv(1); break;
        }
        val += src[i]; adv(1);
      }
      if (q === "`") {
        try {
          const parsed: unknown = JSON.parse(val);
          if (typeof parsed === "number") {
            toks.push({ kind: "num", value: String(parsed), line: startLine });
            continue;
          }
          if (typeof parsed === "boolean" || parsed === null) {
            toks.push({ kind: "ident", value: String(parsed), line: startLine });
            continue;
          }
          if (typeof parsed === "string") val = parsed;
        } catch { /* JMESPath: invalid JSON in backticks is a string */ }
      }
      toks.push({ kind: "str", value: val, line: startLine });
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      let num = "";
      while (/[0-9_]/.test(src[i] ?? "")) { num += src[i]; adv(1); }
      if (src[i] === "." && /[0-9]/.test(src[i + 1] ?? "")) {
        num += "."; adv(1);
        while (/[0-9]/.test(src[i] ?? "")) { num += src[i]; adv(1); }
      }
      if (/[eE]/.test(src[i] ?? "") && /[0-9+-]/.test(src[i + 1] ?? "")) {
        num += src[i]; adv(1);
        if (/[+-]/.test(src[i] ?? "")) { num += src[i]; adv(1); }
        while (/[0-9]/.test(src[i] ?? "")) { num += src[i]; adv(1); }
      }
      toks.push({ kind: "num", value: num.replace(/_/g, ""), line: startLine });
      continue;
    }
    if ((c === "$" || c === "@" || (c === "?" && toks[toks.length - 1]?.value !== "[")) &&
        /[A-Za-z_]/.test(src[i + 1] ?? "")) {
      let v = c; adv(1);
      while (/[A-Za-z0-9_]/.test(src[i] ?? "")) { v += src[i]; adv(1); }
      toks.push({ kind: "var", value: v, line: startLine });
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let id = "";
      while (/[A-Za-z0-9_]/.test(src[i] ?? "")) { id += src[i]; adv(1); }
      toks.push({ kind: "ident", value: id, line: startLine });
      continue;
    }
    const three = src.slice(i, i + 3), two = src.slice(i, i + 2);
    if (["<=>", "!~~", "===", "!=="].includes(three)) {
      toks.push({ kind: "op", value: three, line: startLine }); adv(3); continue;
    }
    if (["==", "!=", "<>", "<=", ">=", "&&", "||", "=~", "!~", "->", "=>", "..",
         "::", ":=", "??", "//", "**", "++", "--", "+=", "-=", "|=", "!=", "~~",
         "<-", "->>", "|>", ";;", ":-", "?-", "\\+"].includes(two)) {
      toks.push({ kind: "op", value: two, line: startLine }); adv(2); continue;
    }
    if ("()[]{},;.:|".includes(c)) { toks.push({ kind: "punct", value: c, line: startLine }); adv(1); continue; }
    if ("+-*/%^=<>&!~?@$#\\".includes(c)) { toks.push({ kind: "op", value: c, line: startLine }); adv(1); continue; }
    adv(1);
  }
  toks.push({ kind: "eof", value: "", line });
  return toks;
}

class P {
  pos = 0;
  constructor(public toks: Tok[], public losses: Losses, public lang: string) {}
  peek(k = 0): Tok { return this.toks[Math.min(this.pos + k, this.toks.length - 1)]!; }
  next(): Tok { return this.toks[this.pos++]!; }
  eof() { return this.peek().kind === "eof"; }
  is(v: string) { return this.peek().value === v; }
  isCI(v: string) { return this.peek().value.toUpperCase() === v.toUpperCase(); }
  match(v: string) { if (this.is(v)) { this.pos++; return true; } return false; }
  matchCI(v: string) { if (this.isCI(v) && this.peek().kind === "ident") { this.pos++; return true; } return false; }
  expect(v: string) {
    if (!this.match(v)) throw new Error(`${this.lang}: expected "${v}" got "${this.peek().value}" line ${this.peek().line}`);
  }
  ident(): string {
    const t = this.next();
    if (t.kind !== "ident") throw new Error(`${this.lang}: expected name got "${t.value}" line ${t.line}`);
    return t.value;
  }
  skipBalanced(open: string, close: string) {
    if (!this.match(open)) return;
    let depth = 1;
    while (!this.eof() && depth > 0) {
      const v = this.next().value;
      if (v === open) depth++;
      if (v === close) depth--;
    }
  }
}

type ExprOpts = {
  /** single = means equality (Cypher/SPARQL/KQL/XPath/SQL-ish) */
  eqSingle?: boolean;
  /** AND/OR/NOT word operators */
  wordOps?: boolean;
  /** bare identifiers are fields of $current (JMESPath/XPath filters) */
  bareField?: boolean;
  /** stop words that end an expression at clause level (upper-case) */
  stop?: string[];
  /** @ is $current, $ is $root (JSONPath) */
  atCurrent?: boolean;
  /** . is $current (jq) */
  dotCurrent?: boolean;
  /** function-call names are kept verbatim (default: lower-cased head) */
  keepCase?: boolean;
};

const BINOPS: Record<string, { prec: number; ir: string }> = {
  "||": { prec: 1, ir: "||" }, "&&": { prec: 2, ir: "&&" },
  "==": { prec: 4, ir: "==" }, "!=": { prec: 4, ir: "!=" }, "<>": { prec: 4, ir: "!=" },
  "<": { prec: 4, ir: "<" }, ">": { prec: 4, ir: ">" },
  "<=": { prec: 4, ir: "<=" }, ">=": { prec: 4, ir: ">=" },
  "=~": { prec: 4, ir: "=~" }, "!~": { prec: 4, ir: "!~" },
  "+": { prec: 6, ir: "+" }, "-": { prec: 6, ir: "-" },
  "*": { prec: 7, ir: "*" }, "/": { prec: 7, ir: "/" }, "%": { prec: 7, ir: "%" },
  "^": { prec: 8, ir: "**" }, "**": { prec: 8, ir: "**" },
};

function parseExpr(p: P, o: ExprOpts = {}, minPrec = 0): Expr {
  let left: Expr;
  const t = p.peek();
  if (t.value === "!" || (o.wordOps && t.kind === "ident" && t.value.toUpperCase() === "NOT")) {
    p.next();
    left = { kind: "unary", op: "!", expr: parseExpr(p, o, 3) };
  } else if (t.value === "-") {
    p.next();
    const e = parseExpr(p, o, 9);
    left = e.kind === "int" ? intE(-e.value)
      : e.kind === "float" ? { kind: "float", value: -e.value }
      : { kind: "unary", op: "-", expr: e };
  } else if (t.value === "+") { p.next(); left = parseExpr(p, o, 9); }
  else left = parsePostfix(p, o);

  for (;;) {
    const tk = p.peek();
    const up = tk.value.toUpperCase();
    if (o.stop?.includes(up) && tk.kind === "ident") return left;
    if (o.wordOps && tk.kind === "ident" && (up === "AND" || up === "OR")) {
      const prec = up === "OR" ? 1 : 2;
      if (prec < minPrec) return left;
      p.next();
      left = bin(up === "OR" ? "||" : "&&", left, parseExpr(p, o, prec + 1));
      continue;
    }
    if (tk.kind === "ident" && up === "IN" && minPrec <= 4) {
      p.next();
      left = bin("in", left, parseExpr(p, o, 5));
      continue;
    }
    if (tk.kind === "ident" && up === "IS" && minPrec <= 4) {
      p.next();
      const neg = p.matchCI("NOT");
      if (p.matchCI("NULL")) { left = bin(neg ? "!=" : "==", left, { kind: "null" }); continue; }
      if (p.matchCI("TRUE")) { left = neg ? { kind: "unary", op: "!", expr: left } : left; continue; }
      if (p.matchCI("FALSE")) { left = neg ? left : { kind: "unary", op: "!", expr: left }; continue; }
      p.losses.t1(`${p.lang}/is`, "IS <other> lowered to equality");
      left = bin(neg ? "!=" : "==", left, parseExpr(p, o, 5));
      continue;
    }
    if (tk.value === "?" && minPrec <= 1 && p.peek(1).value !== ".") {
      // ternary (only when not a SPARQL ?var, which lexes as var)
      p.next();
      const then = parseExpr(p, o, 0);
      p.expect(":");
      const els = parseExpr(p, o, 0);
      left = callN("caseWhen", [left, then, els]);
      continue;
    }
    let info = BINOPS[tk.value];
    if (!info && tk.value === "=" && o.eqSingle) info = { prec: 4, ir: "==" };
    if (!info || info.prec < minPrec) return left;
    // `*`/`/` etc. as clause punctuation is handled by callers via stop/minPrec
    p.next();
    left = bin(info.ir, left, parseExpr(p, o, info.prec + 1));
  }
}

function parsePostfix(p: P, o: ExprOpts): Expr {
  let e = parseAtom(p, o);
  for (;;) {
    if (p.is(".") && (p.peek(1).kind === "ident" || p.peek(1).value === "*")) {
      p.next();
      e = member(e, p.next().value);
      continue;
    }
    if (p.is("(") && (e.kind === "member" || e.kind === "name")) {
      p.next();
      const args: Expr[] = [];
      if (!p.is(")")) { do { args.push(parseExpr(p, o)); } while (p.match(",")); }
      p.expect(")");
      e = call(e, args);
      continue;
    }
    if (p.is("[")) {
      p.next();
      const idx = parseExpr(p, o);
      p.expect("]");
      e = { kind: "index", object: e, index: idx };
      continue;
    }
    return e;
  }
}

function parseAtom(p: P, o: ExprOpts): Expr {
  const t = p.next();
  if (t.kind === "num")
    return /[.eE]/.test(t.value) ? { kind: "float", value: parseFloat(t.value) }
      : intE(parseInt(t.value));
  if (t.kind === "str") return str(t.value);
  if (t.kind === "var") {
    if (t.value === "@") return cur();
    return name(t.value.replace(/^[$?@]/, ""));
  }
  if (t.value === "@" && o.atCurrent) return cur();
  if (t.value === "$" && o.atCurrent) return name(ROOT);
  if (t.value === "." && o.dotCurrent) {
    // .foo / .["foo"] / bare .
    if (p.peek().kind === "ident") return member(cur(), p.next().value);
    return cur();
  }
  if (t.value === "(") {
    const e = parseExpr(p, o);
    p.expect(")");
    return e;
  }
  if (t.value === "[") {
    const items: Expr[] = [];
    if (!p.is("]")) { do { items.push(parseExpr(p, o)); } while (p.match(",")); }
    p.expect("]");
    return arr(items);
  }
  if (t.value === "{") {
    const entries: [string, Expr][] = [];
    if (!p.is("}")) {
      do {
        const k = p.next();
        const key = k.kind === "str" ? k.value : k.value;
        if (!p.match(":") && !p.match("=")) throw new Error(`${p.lang}: expected ":" in map, line ${k.line}`);
        entries.push([key, parseExpr(p, o)]);
      } while (p.match(","));
    }
    p.expect("}");
    return mapOf(entries);
  }
  if (t.kind === "ident") {
    const up = t.value.toUpperCase();
    if (up === "TRUE") return boolE(true);
    if (up === "FALSE") return boolE(false);
    if (up === "NULL" || up === "NONE" || up === "NIL") return { kind: "null" };
    if (p.is("(")) {
      p.next();
      const args: Expr[] = [];
      if (p.match("*")) args.push(str("*"));
      else if (!p.is(")")) {
        do {
          if (p.matchCI("DISTINCT")) p.losses.t1(`${p.lang}/distinct-agg`, "DISTINCT inside aggregate dropped");
          args.push(parseExpr(p, o));
        } while (p.match(","));
      }
      p.expect(")");
      const fn = o.keepCase ? t.value : t.value.toLowerCase();
      return callN(fn === "length" ? "len" : fn, args);
    }
    return o.bareField ? member(cur(), t.value) : name(t.value);
  }
  throw new Error(`${p.lang}: unexpected "${t.value}" line ${t.line}`);
}

// ---- generic expression emit ----------------------------------------------
type ExprStyle = {
  eq?: string; and?: string; or?: string; not?: string; neq?: string;
  quote?: "'" | '"'; nullLit?: string; boolLit?: [string, string];
  /** how $current / $root render; member($current,x) special-cased per lang */
  current?: string; root?: string;
  /** bare field: member($current,x) renders as just x */
  bareField?: boolean;
  /** member($current,x) renders as .x (jq) */
  dotField?: boolean;
  concat?: string;
  fnName?: (n: string) => string;
};

function exprStr(e: Expr, losses: Losses, lang: string, s: ExprStyle = {}): string {
  const self = (x: Expr) => exprStr(x, losses, lang, s);
  const q = s.quote ?? "'";
  const quote = (v: string) => q === "'"
    ? `'${v.replace(/'/g, "''")}'`
    : `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "bool": return (s.boolLit ?? ["true", "false"])[e.value ? 0 : 1];
    case "string": return quote(e.value);
    case "null": return s.nullLit ?? "null";
    case "name":
      if (e.name === CURRENT) return s.current ?? "@";
      if (e.name === ROOT) return s.root ?? "$";
      return e.name;
    case "interp":
      losses.t1(`${lang}/interp`, "string interpolation emitted as concatenation");
      return `(${e.parts.map((x) => typeof x === "string" ? quote(x) : self(x)).join(` ${s.concat ?? "+"} `)})`;
    case "array": return `[${e.items.map(self).join(", ")}]`;
    case "map":
      return `{${e.entries.map(({ key, value }) =>
        `${key.kind === "string" ? key.value : self(key)}: ${self(value)}`).join(", ")}}`;
    case "binary": {
      if (e.op === "in") return `(${self(e.left)} IN ${self(e.right)})`;
      const op = e.op === "==" ? (s.eq ?? "==") : e.op === "!=" ? (s.neq ?? "!=")
        : e.op === "&&" ? (s.and ?? "&&") : e.op === "||" ? (s.or ?? "||")
        : e.op === "+" && (e.left.kind === "string" || e.right.kind === "string")
          ? (s.concat ?? "+") : e.op;
      return `(${self(e.left)} ${op} ${self(e.right)})`;
    }
    case "unary":
      return e.op === "!" ? `(${s.not ?? "!"}${s.not?.endsWith(" ") ? "" : ""}${self(e.expr)})`
        : `(${e.op}${self(e.expr)})`;
    case "call": {
      if (e.callee.kind === "name" && e.callee.name === "caseWhen") {
        losses.t1(`${lang}/case`, "caseWhen emitted as ternary");
        return `(${self(e.args[0]!)} ? ${self(e.args[1]!)} : ${self(e.args[2] ?? { kind: "null" })})`;
      }
      const callee = e.callee.kind === "name"
        ? (s.fnName ? s.fnName(e.callee.name) : e.callee.name === "len" ? "length" : e.callee.name)
        : self(e.callee);
      return `${callee}(${e.args.map(self).join(", ")})`;
    }
    case "member":
      if (e.object.kind === "name" && e.object.name === CURRENT) {
        if (s.bareField) return e.name;
        if (s.dotField) return `.${e.name}`;
        return `${s.current ?? "@"}.${e.name}`;
      }
      if (e.object.kind === "name" && e.object.name === ROOT)
        return `${s.root ?? "$"}.${e.name}`;
      return `${self(e.object)}.${e.name}`;
    case "index": return `${self(e.object)}[${self(e.index)}]`;
    case "lambda":
      losses.t2(`${lang}/lambda`, "lambda has no form in this query subset");
      return "null";
    case "await": losses.t1(`${lang}/await`, "await dropped"); return self(e.expr);
    case "native":
      losses.t2(`native/${e.lang}`, `native block cannot emit as ${lang}`);
      return "null";
  }
}

const sem = (over: Partial<Semantics> = {}): Semantics => ({
  intOverflow: "panic", division: "float", truthiness: "strict-bool",
  null: "null", string: "utf8", async: "none", memory: "gc", ...over,
});

// ===========================================================================
// Path family: JSONPath / JMESPath / XPath / jq / XQuery
// steps: child{name} index{index} wildcard flatten recursive{name?}
//        filter{where} slice{from?,to?,by?} union{options:[{steps}]}
//        project{fields:{k:{steps}|expr}} projectList{items:[{steps}]}
//        call{name,args} map{expr} collect{steps} parent self attr{name} text
//        axis{axis,name} alternative{steps}
// ===========================================================================
const step = (kind: string, extra: [string, Expr][] = []): Expr =>
  mapOf([["step", str(kind)], ...extra]);
const stepKind = (s: Expr) => asStr(get(s, "step"));
const stepsOf = (q: Expr): Expr[] => asArr(get(qMap(q), "steps"));
const subSteps = (e: Expr | undefined): Expr[] => asArr(get(e, "steps"));
const stepsWrap = (steps: Expr[]): Expr => mapOf([["steps", arr(steps)]]);

/** member chain rooted at $current/$root/name -> path steps, else null */
function exprToSteps(e: Expr): Expr[] | null {
  const out: Expr[] = [];
  let curE: Expr = e;
  while (curE.kind === "member" || curE.kind === "index") {
    if (curE.kind === "member") out.unshift(step("child", [["name", str(curE.name)]]));
    else if (curE.index.kind === "int") out.unshift(step("index", [["index", curE.index]]));
    else if (curE.index.kind === "string") out.unshift(step("child", [["name", curE.index]]));
    else return null;
    curE = curE.object;
  }
  return curE.kind === "name" && (curE.name === CURRENT || curE.name === ROOT) ? out : null;
}


/** Inside [...]: index or slice (already consumed '['; consumes ']'). */
function parseIndexOrSlice(p: P): Expr {
  const parts: (Expr | undefined)[] = [];
  let isSlice = false;
  for (;;) {
    if (p.is(":") || p.is("]")) parts.push(undefined);
    else {
      const neg = p.match("-");
      const n = p.next();
      if (n.kind !== "num") throw new Error(`${p.lang}: bad index "${n.value}"`);
      parts.push(intE((neg ? -1 : 1) * parseInt(n.value)));
    }
    if (p.match(":")) { isSlice = true; continue; }
    break;
  }
  p.expect("]");
  if (!isSlice) return step("index", [["index", parts[0] ?? intE(0)]]);
  const extra: [string, Expr][] = [];
  if (parts[0]) extra.push(["from", parts[0]]);
  if (parts[1]) extra.push(["to", parts[1]]);
  if (parts[2]) extra.push(["by", parts[2]]);
  return step("slice", extra);
}

// ---- JSONPath --------------------------------------------------------------
function jsonpathLift(source: string) {
  const losses = new Losses();
  const p = new P(lexQ(source), losses, "jsonpath");
  const steps: Expr[] = [];
  if (!p.match("$")) throw new Error("jsonpath: query must start with $");
  let recursive = false;
  while (!p.eof()) {
    if (p.match("..")) {
      recursive = true;
      if (p.match("*")) { steps.push(step("recursive")); recursive = false; continue; }
      if (p.is("[")) continue; // ..[?(...)] handled below with flag
      const n = p.ident();
      steps.push(step("recursive", [["name", str(n)]]));
      recursive = false;
      continue;
    }
    if (p.match(".")) {
      if (p.match("*")) steps.push(recursive ? step("recursive") : step("wildcard"));
      else {
        const n = p.ident();
        steps.push(recursive ? step("recursive", [["name", str(n)]])
                             : step("child", [["name", str(n)]]));
      }
      recursive = false;
      continue;
    }
    if (p.match("[")) {
      if (p.match("*")) { p.expect("]"); steps.push(recursive ? step("recursive") : step("wildcard")); }
      else if (p.match("?")) {
        p.expect("(");
        const where = parseExpr(p, { atCurrent: true, eqSingle: false });
        p.expect(")"); p.expect("]");
        if (recursive) { steps.push(step("recursive")); recursive = false; }
        steps.push(step("filter", [["where", where]]));
      } else if (p.is("(")) {
        losses.t2("jsonpath/script", "script expression [(...)] is native-only");
        p.skipBalanced("(", ")"); p.expect("]");
      } else if (p.peek().kind === "str" || p.peek().kind === "num" || p.is("-") || p.is(":")) {
        // union of names/indexes, or single index/slice
        if (p.peek().kind === "str" || (p.peek().kind === "num" && p.peek(1).value === ",")) {
          const items: Expr[] = [];
          for (;;) {
            if (p.peek().kind === "str") items.push(step("child", [["name", str(p.next().value)]]));
            else {
              const neg = p.match("-");
              items.push(step("index", [["index", intE((neg ? -1 : 1) * parseInt(p.next().value))]]));
            }
            if (!p.match(",")) break;
          }
          p.expect("]");
          if (recursive) { steps.push(step("recursive")); recursive = false; }
          steps.push(items.length === 1 ? items[0]!
            : step("union", [["options", arr(items.map((x) => stepsWrap([x])) )]]));
        } else {
          const st = parseIndexOrSlice(p);
          if (recursive) { steps.push(step("recursive")); recursive = false; }
          steps.push(st);
        }
      } else {
        throw new Error(`jsonpath: bad bracket segment "${p.peek().value}"`);
      }
      continue;
    }
    throw new Error(`jsonpath: unexpected "${p.peek().value}" line ${p.peek().line}`);
  }
  return { module: queryModule([queryCall([
    ["kind", str("path")], ["root", str("$")], ["steps", arr(steps)]])]), losses };
}

function pathEmit(q: Expr, losses: Losses, lang: string): string {
  const m = qMap(q);
  if (qKind(q) !== "path") {
    losses.t2(`${lang}/query-kind`, `${qKind(q)} query has no ${lang} path form`);
    return "";
  }
  const steps = stepsOf(q);
  const finalExpr = get(m, "expr");
  if (lang === "jsonpath") {
    let out = "$";
    for (const s of steps) {
      switch (stepKind(s)) {
        case "child": {
          const n = asStr(get(s, "name"));
          out += /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(n) ? `.${n}` : `['${n.replace(/'/g, "\\'")}']`;
          break;
        }
        case "index": out += `[${asNum(get(s, "index")) ?? 0}]`; break;
        case "wildcard": case "flatten":
          if (stepKind(s) === "flatten")
            losses.t1("jsonpath/flatten", "flatten [] emitted as wildcard [*]; object flattening differs");
          out += "[*]"; break;
        case "recursive": {
          const n = get(s, "name");
          out += n ? `..${asStr(n)}` : "..*";
          break;
        }
        case "filter":
          out += `[?(${exprStr(get(s, "where")!, losses, lang, { current: "@", root: "$", quote: "'" })})]`;
          break;
        case "slice":
          out += `[${asNum(get(s, "from")) ?? ""}:${asNum(get(s, "to")) ?? ""}` +
            (get(s, "by") ? `:${asNum(get(s, "by"))}` : "") + "]";
          break;
        case "union":
          out += `[${asArr(get(s, "options")).map((o) => {
            const ss = subSteps(o);
            const one = ss[0];
            if (ss.length === 1 && one && stepKind(one) === "index") return String(asNum(get(one, "index")));
            if (ss.length === 1 && one && stepKind(one) === "child") return `'${asStr(get(one, "name"))}'`;
            losses.t2("jsonpath/union", "union option is not a single index/name");
            return "0";
          }).join(",")}]`;
          break;
        default:
          losses.t2(`jsonpath/${stepKind(s)}`, `${stepKind(s)} step has no JSONPath form`);
      }
    }
    if (finalExpr) losses.t2("jsonpath/expr", "computed expression has no JSONPath form");
    return out;
  }
  if (lang === "jmespath") {
    let out = "";
    const join = (seg: string) => { out += out && !out.endsWith(".") && !seg.startsWith("[") ? `.${seg}` : seg; };
    for (const s of steps) {
      switch (stepKind(s)) {
        case "child": join(asStr(get(s, "name"))); break;
        case "index": out += `[${asNum(get(s, "index")) ?? 0}]`; break;
        case "wildcard": out += out ? "[*]" : "*"; break;
        case "flatten": out += "[]"; break;
        case "filter":
          out += `[?${exprStr(get(s, "where")!, losses, lang,
            { bareField: true, current: "@", quote: "'" })}]`;
          break;
        case "slice":
          out += `[${asNum(get(s, "from")) ?? ""}:${asNum(get(s, "to")) ?? ""}` +
            (get(s, "by") ? `:${asNum(get(s, "by"))}` : "") + "]";
          break;
        case "project": {
          const fields = get(s, "fields");
          const parts = fields?.kind === "map" ? fields.entries.map(({ key, value }) => {
            const k = key.kind === "string" ? key.value : "?";
            const sub = subSteps(value);
            const inner = sub.length
              ? pathEmit(queryCall([["kind", str("path")], ["steps", arr(sub)]]), losses, lang)
              : exprStr(value, losses, lang, { bareField: true, quote: "'" });
            return `${k}: ${inner}`;
          }) : [];
          out += `${out ? " | " : ""}{${parts.join(", ")}}`;
          break;
        }
        case "projectList": {
          const parts = asArr(get(s, "items")).map((it) =>
            pathEmit(queryCall([["kind", str("path")], ["steps", arr(subSteps(it))]]), losses, lang));
          out += `${out ? " | " : ""}[${parts.join(", ")}]`;
          break;
        }
        case "call": {
          const args = asArr(get(s, "args")).map((a) =>
            exprStr(a, losses, lang, { bareField: true, current: "@", quote: "'" }));
          const fn = asStr(get(s, "name"));
          out = `${fn}(${out || "@"}${args.length ? ", " + args.join(", ") : ""})`;
          break;
        }
        case "map": {
          const sub = exprToSteps(get(s, "expr")!);
          if (sub) { out += "[]"; for (const x of sub) if (stepKind(x) === "child") out += `.${asStr(get(x, "name"))}`; }
          else losses.t2("jmespath/map", "map over computed expression has no JMESPath form");
          break;
        }
        default:
          losses.t2(`jmespath/${stepKind(s)}`, `${stepKind(s)} step has no JMESPath form`);
      }
    }
    if (finalExpr) {
      const sub = exprToSteps(finalExpr);
      if (sub && !steps.length)
        return pathEmit(queryCall([["kind", str("path")], ["steps", arr(sub)]]), losses, lang);
      losses.t2("jmespath/expr", "computed expression has no JMESPath form");
    }
    return out || "@";
  }
  if (lang === "jq") {
    const segs: string[] = [];
    let curSeg = "";
    const flush = () => { if (curSeg) { segs.push(curSeg); curSeg = ""; } };
    for (const s of steps) {
      switch (stepKind(s)) {
        case "child": {
          const n = asStr(get(s, "name"));
          curSeg += /^[A-Za-z_][A-Za-z0-9_]*$/.test(n) ? `.${n}` : `.["${n}"]`;
          break;
        }
        case "index": curSeg += `${curSeg ? "" : "."}[${asNum(get(s, "index")) ?? 0}]`; break;
        case "wildcard": case "flatten":
          if (stepKind(s) === "wildcard")
            losses.t1("jq/wildcard", "wildcard emitted as .[] iteration; missing values error in jq");
          curSeg += curSeg ? "[]" : ".[]"; break;
        case "recursive": {
          const n = get(s, "name");
          flush();
          segs.push(n ? `.. | .${asStr(n)}? // empty` : "..");
          if (n) losses.t1("jq/recursive", "recursive descent by name emitted as .. | .name? // empty");
          break;
        }
        case "filter":
          flush();
          segs.push(`select(${exprStr(get(s, "where")!, losses, lang, { dotField: true, current: ".", quote: '"' })})`);
          break;
        case "slice":
          curSeg += `${curSeg ? "" : "."}[${asNum(get(s, "from")) ?? ""}:${asNum(get(s, "to")) ?? ""}]`;
          if (get(s, "by")) losses.t2("jq/slice-step", "slice step has no jq form");
          break;
        case "project": {
          const fields = get(s, "fields");
          const parts = fields?.kind === "map" ? fields.entries.map(({ key, value }) => {
            const k = key.kind === "string" ? key.value : "?";
            const sub = subSteps(value);
            const inner = sub.length
              ? pathEmit(queryCall([["kind", str("path")], ["steps", arr(sub)]]), losses, lang)
              : exprStr(value, losses, lang, { dotField: true, current: ".", quote: '"' });
            return `${k}: ${inner}`;
          }) : [];
          flush(); segs.push(`{${parts.join(", ")}}`);
          break;
        }
        case "projectList": {
          const parts = asArr(get(s, "items")).map((it) =>
            pathEmit(queryCall([["kind", str("path")], ["steps", arr(subSteps(it))]]), losses, lang));
          flush(); segs.push(`[${parts.join(", ")}]`);
          break;
        }
        case "call": {
          flush();
          const args = asArr(get(s, "args")).map((a) =>
            exprStr(a, losses, lang, { dotField: true, current: ".", quote: '"' }));
          segs.push(`${asStr(get(s, "name"))}${args.length ? `(${args.join("; ")})` : ""}`);
          break;
        }
        case "map":
          flush();
          segs.push(`map(${exprStr(get(s, "expr")!, losses, lang, { dotField: true, current: ".", quote: '"' })})`);
          break;
        case "collect": {
          flush();
          const inner = pathEmit(queryCall([["kind", str("path")], ["steps", arr(subSteps(s))]]), losses, lang);
          segs.push(`[${inner}]`);
          break;
        }
        case "union": {
          flush();
          const parts = asArr(get(s, "options")).map((o) =>
            pathEmit(queryCall([["kind", str("path")], ["steps", arr(subSteps(o))]]), losses, lang));
          segs.push(`(${parts.join(", ")})`);
          break;
        }
        case "alternative": {
          flush();
          const inner = pathEmit(queryCall([["kind", str("path")], ["steps", arr(subSteps(s))]]), losses, lang);
          segs.push(`. // ${inner}`);
          break;
        }
        default:
          losses.t2(`jq/${stepKind(s)}`, `${stepKind(s)} step has no jq form`);
      }
    }
    flush();
    if (finalExpr) {
      const e = exprStr(finalExpr, losses, lang, { dotField: true, current: ".", quote: '"' });
      segs.push(e);
    }
    return segs.join(" | ") || ".";
  }
  if (lang === "xpath" || lang === "xquery") {
    let out = "";
    for (const s of steps) {
      switch (stepKind(s)) {
        case "child": out += `${out ? "/" : ""}${asStr(get(s, "name"))}`; break;
        case "attr": out += `${out ? "/" : ""}@${asStr(get(s, "name"))}`; break;
        case "text": out += `${out ? "/" : ""}text()`; break;
        case "wildcard": case "flatten":
          if (stepKind(s) === "flatten")
            losses.t1("xpath/flatten", "flatten emitted as * (child elements)");
          out += `${out ? "/" : ""}*`; break;
        case "index":
          losses.t1("xpath/position", "0-based index emitted as 1-based position predicate");
          out += `[${(asNum(get(s, "index")) ?? 0) + 1}]`;
          break;
        case "filter":
          out += `[${exprStr(get(s, "where")!, losses, lang,
            { bareField: true, current: ".", eq: "=", neq: "!=", quote: "'" })}]`;
          break;
        case "recursive": {
          const n = get(s, "name");
          out += `//${n ? asStr(n) : "*"}`;
          break;
        }
        case "parent": out += `${out ? "/" : ""}..`; break;
        case "self": out += `${out ? "/" : ""}.`; break;
        case "axis": out += `${out ? "/" : ""}${asStr(get(s, "axis"))}::${asStr(get(s, "name"))}`; break;
        case "union": {
          const parts = asArr(get(s, "options")).map((o) =>
            pathEmit(queryCall([["kind", str("path")], ["steps", arr(subSteps(o))]]), losses, lang));
          out = out ? `(${out} | ${parts.join(" | ")})` : parts.join(" | ");
          break;
        }
        case "call": {
          const args = asArr(get(s, "args")).map((a) =>
            exprStr(a, losses, lang, { bareField: true, current: ".", eq: "=", quote: "'" }));
          out = `${asStr(get(s, "name"))}(${out || "."}${args.length ? ", " + args.join(", ") : ""})`;
          break;
        }
        default:
          losses.t2(`xpath/${stepKind(s)}`, `${stepKind(s)} step has no XPath form`);
      }
    }
    if (finalExpr) losses.t2("xpath/expr", "computed expression has no XPath path form");
    const root = asStr(get(m, "root"));
    if (root === "/" && !out.startsWith("/")) out = `/${out}`;
    return out || ".";
  }
  losses.t2(`${lang}/query-kind`, `path query has no ${lang} form`);
  return "";
}

function pathPresetEmit(lang: string) {
  return (module: Module) => {
    const losses = new Losses();
    const qs = extractQueries(module, losses, lang);
    const parts = qs.map((q) => {
      if (lang === "xquery" && qKind(q) === "path" && get(qMap(q), "forVar"))
        return xqueryEmit(q, losses);
      return pathEmit(q, losses, lang);
    });
    return { code: parts.filter(Boolean).join("\n") + "\n", losses };
  };
}

// ---- JMESPath --------------------------------------------------------------
function jmespathLift(source: string) {
  const losses = new Losses();
  const p = new P(lexQ(source), losses, "jmespath");
  const steps = parseJmes(p, losses);
  if (!p.eof()) throw new Error(`jmespath: trailing "${p.peek().value}"`);
  return { module: queryModule([queryCall([
    ["kind", str("path")], ["steps", arr(steps)]])]), losses };
}
function parseJmes(p: P, losses: Losses): Expr[] {
  const steps: Expr[] = [];
  for (;;) {
    const t = p.peek();
    if (t.value === "|") { p.next(); steps.push(...parseJmes(p, losses)); break; }
    if (t.value === "{") { // multiselect hash (at start or after pipe)
      p.next();
      const fields: [string, Expr][] = [];
      do {
        const k = p.ident();
        p.expect(":");
        fields.push([k, stepsWrap(parseJmes(p, losses))]);
      } while (p.match(","));
      p.expect("}");
      steps.push(step("project", [["fields", mapOf(fields)]]));
      break;
    }
    if (t.value === "[") {
      // filter / flatten / index / slice / multiselect list
      const save = p.pos;
      p.next();
      if (p.match("?")) {
        const where = parseExpr(p, { bareField: true });
        p.expect("]");
        steps.push(step("filter", [["where", where]]));
      } else if (p.match("]")) {
        steps.push(step("flatten"));
      } else if (p.match("*")) {
        p.expect("]");
        steps.push(step("wildcard"));
      } else if (p.peek().kind === "num" || p.is("-") || p.is(":")) {
        steps.push(parseIndexOrSlice(p));
      } else {
        // multiselect list: [expr, expr] — only valid as whole/after pipe;
        // here elements are sub-paths
        p.pos = save;
        p.next();
        const items: Expr[] = [];
        do { items.push(stepsWrap(parseJmes(p, losses))); } while (p.match(","));
        p.expect("]");
        steps.push(step("projectList", [["items", arr(items)]]));
        break;
      }
    } else if (t.value === "*") {
      p.next(); steps.push(step("wildcard"));
    } else if (t.value === "@") {
      p.next(); steps.push(step("self"));
    } else if (t.kind === "ident") {
      p.next();
      if (p.is("(")) { // function: length(@) / length(people) / sort_by(@, &name)
        p.next();
        const argSteps: Expr[][] = [];
        const extraArgs: Expr[] = [];
        let first = true;
        if (!p.is(")")) {
          do {
            if (p.match("&")) {
              losses.t2("jmespath/expref", "expression references (&) are native-only");
              parseJmes(p, losses);
              extraArgs.push(str("&"));
            } else if (first && (p.is("@") || p.peek().kind === "ident" || p.is("[") || p.is("*"))) {
              argSteps.push(parseJmes(p, losses));
            } else {
              extraArgs.push(parseExpr(p, { bareField: true }));
            }
            first = false;
          } while (p.match(","));
        }
        p.expect(")");
        const subject = argSteps[0] ?? [];
        const isSelf = subject.length === 1 && stepKind(subject[0]!) === "self";
        if (!isSelf) steps.push(...subject);
        steps.push(step("call", [["name", str(t.value)], ["args", arr(extraArgs)]]));
        break;
      }
      steps.push(step("child", [["name", str(t.value)]]));
    } else if (t.kind === "str") {
      p.next();
      steps.push(step("child", [["name", str(t.value)]]));
    } else break;
    // continuation: .name / .{...} / .[...] / [*] etc.
    if (p.match(".")) {
      if (p.is("{") || p.is("[")) { steps.push(...parseJmes(p, losses)); break; }
      continue;
    }
    if (p.is("[") || p.is("|")) continue;
    break;
  }
  return steps;
}

// ---- XPath -----------------------------------------------------------------
function xpathLift(source: string) {
  const losses = new Losses();
  const src = source.trim();
  const p = new P(lexQ(src), losses, "xpath");
  const steps: Expr[] = [];
  let root = "";
  if (p.match("//")) { root = "//"; steps.push(step("recursive", [["name", str(p.ident())]])); }
  else if (p.match("/")) root = "/";
  parseXpathSteps(p, losses, steps);
  if (!p.eof()) {
    if (p.match("|")) {
      losses.t1("xpath/union", "union lifted as union step");
      const rest: Expr[] = [];
      parseXpathSteps(p, losses, rest);
      steps.push(step("union", [["options", arr([stepsWrap(rest)])]]));
    } else throw new Error(`xpath: trailing "${p.peek().value}"`);
  }
  const entries: [string, Expr][] = [["kind", str("path")], ["steps", arr(steps)]];
  if (root) entries.splice(1, 0, ["root", str(root === "//" ? "" : "/")]);
  return { module: queryModule([queryCall(entries)]), losses };
}
function parseXpathSteps(p: P, losses: Losses, steps: Expr[]) {
  for (;;) {
    const t = p.peek();
    if (t.value === "..") { p.next(); steps.push(step("parent")); }
    else if (t.value === ".") { p.next(); steps.push(step("self")); }
    else if (t.value === "*") { p.next(); steps.push(step("wildcard")); }
    else if (t.value === "@") {
      p.next();
      if (p.match("*")) steps.push(step("attr", [["name", str("*")]]));
      else steps.push(step("attr", [["name", str(p.ident())]]));
    } else if (t.kind === "ident") {
      p.next();
      if (p.is("::")) {
        p.next();
        const n = p.match("*") ? "*" : p.ident();
        if (t.value === "child") steps.push(n === "*" ? step("wildcard") : step("child", [["name", str(n)]]));
        else if (t.value === "descendant" || t.value === "descendant-or-self")
          steps.push(step("recursive", n === "*" ? [] : [["name", str(n)]]));
        else if (t.value === "attribute") steps.push(step("attr", [["name", str(n)]]));
        else if (t.value === "parent") steps.push(step("parent"));
        else if (t.value === "self") steps.push(step("self"));
        else {
          losses.t1("xpath/axis", `${t.value}:: axis kept as axis step; other path langs refuse it`);
          steps.push(step("axis", [["axis", str(t.value)], ["name", str(n)]]));
        }
      } else if (p.is("(")) {
        // text() / node() / count(...) as final step
        p.next();
        const args: Expr[] = [];
        if (!p.is(")")) { do { args.push(parseExpr(p, { bareField: true, eqSingle: true, wordOps: true })); } while (p.match(",")); }
        p.expect(")");
        if (t.value === "text") steps.push(step("text"));
        else if (t.value === "node") steps.push(step("wildcard"));
        else steps.push(step("call", [["name", str(t.value)], ["args", arr(args)]]));
      } else {
        let nodeName = t.value;
        if (p.is(":") && p.peek(1).kind === "ident") {
          p.next();
          nodeName = `${t.value}:${p.next().value}`;
          losses.t1("xpath/namespace", `namespace prefix in ${nodeName} kept verbatim; bindings not modelled`);
        }
        steps.push(step("child", [["name", str(nodeName)]]));
      }
    } else break;
    // predicates
    while (p.match("[")) {
      if (p.peek().kind === "num" && p.peek(1).value === "]") {
        const n = parseInt(p.next().value);
        p.expect("]");
        losses.t1("xpath/position", "1-based position predicate lowered to 0-based index");
        steps.push(step("index", [["index", intE(n - 1)]]));
      } else if (p.matchCI("last") && p.is("(")) {
        p.skipBalanced("(", ")");
        p.expect("]");
        steps.push(step("index", [["index", intE(-1)]]));
        losses.t1("xpath/last", "last() lowered to index -1");
      } else {
        const where = parseExpr(p, { bareField: true, eqSingle: true, wordOps: true });
        p.expect("]");
        steps.push(step("filter", [["where", where]]));
      }
    }
    if (p.match("//")) {
      if (p.match("*")) steps.push(step("recursive"));
      else steps.push(step("recursive", [["name", str(p.ident())]]));
      // predicates on the recursive step
      while (p.match("[")) {
        const where = parseExpr(p, { bareField: true, eqSingle: true, wordOps: true });
        p.expect("]");
        steps.push(step("filter", [["where", where]]));
      }
      if (p.match("/")) continue;
      break;
    }
    if (p.match("/")) continue;
    break;
  }
}

// ---- XQuery (FLWOR subset over XPath) --------------------------------------
function xqueryLift(source: string) {
  const losses = new Losses();
  const src = source.trim();
  if (/^(declare|import|module)\b/.test(src))
    losses.t2("xquery/prolog", "XQuery prolog (declare/import/module) is native-only");
  if (/<[A-Za-z][^>]*>/.test(src))
    losses.t2("xquery/element-constructor", "direct element constructors are native-only");
  const m = /^for\s+\$([A-Za-z_][A-Za-z0-9_]*)\s+in\s+(.+?)(?:\s+where\s+(.+?))?(?:\s+order\s+by\s+(.+?))?\s+return\s+(.+)$/s.exec(src);
  if (!m && losses.tier === "T2") return { module: queryModule([]), losses };
  if (!m) {
    // plain XPath expression is valid XQuery
    const r = xpathLift(src);
    r.losses.merge(losses);
    return r;
  }
  const [, varName, inSrc, whereSrc, orderSrc, returnSrc] = m as unknown as string[];
  if (/\blet\s+\$/.test(src)) losses.t2("xquery/let", "let clause is native-only in this subset");
  const inQ = xpathLift(inSrc!.trim());
  const inRoot = asStr(get(qMap(extractQueries(inQ.module, new Losses(), "xquery")[0]!), "root"));
  losses.merge(inQ.losses);
  const inSteps = stepsOf(extractQueries(inQ.module, new Losses(), "xquery")[0]!);
  const retSrc = returnSrc!.trim();
  let returnSteps: Expr[] = [];
  const retVar = new RegExp(`^\\$${varName}(?:/(.+))?$`).exec(retSrc);
  if (retVar) {
    if (retVar[1]) {
      const rq = xpathLift(retVar[1]);
      losses.merge(rq.losses);
      returnSteps = stepsOf(extractQueries(rq.module, new Losses(), "xquery")[0]!);
    }
  } else {
    losses.t2("xquery/return", "return expression other than $var/path is native-only");
  }
  const entries: [string, Expr][] = [
    ["kind", str("path")], ["steps", arr(inSteps)],
    ["forVar", str(varName!)], ["returnSteps", arr(returnSteps)],
  ];
  if (inRoot) entries.push(["root", str(inRoot)]);
  const deVar = (x: string) => x
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)\/([A-Za-z_][A-Za-z0-9_]*)/g, "$1.$2")
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, "$1");
  if (whereSrc) {
    const wp = new P(lexQ(deVar(whereSrc)), losses, "xquery");
    entries.push(["where", parseExpr(wp, { bareField: false, eqSingle: true, wordOps: true })]);
  }
  if (orderSrc) {
    const op = new P(lexQ(deVar(orderSrc.replace(/\b(descending|ascending)\b/g, ""))), losses, "xquery");
    entries.push(["orderBy", arr([parseExpr(op, { eqSingle: true, wordOps: true })])]);
    if (/descending/.test(orderSrc)) losses.t1("xquery/order-desc", "descending order dropped");
  }
  return { module: queryModule([queryCall(entries)]), losses };
}
function xqueryEmit(q: Expr, losses: Losses): string {
  const m = qMap(q);
  const varName = asStr(get(m, "forVar"), "x");
  const inPath = (asStr(get(m, "root")) === "/" ? "/" : "") +
    pathEmit(queryCall([["kind", str("path")], ["steps", arr(stepsOf(q))]]), losses, "xpath");
  let out = `for $${varName} in ${inPath}`;
  const reVar = (e: Expr): Expr => {
    if (e.kind === "member" && e.object.kind === "name" && e.object.name === varName)
      return name(`$${varName}/${e.name}`);
    if (e.kind === "binary") return bin(e.op, reVar(e.left), reVar(e.right));
    if (e.kind === "unary") return { kind: "unary", op: e.op, expr: reVar(e.expr) };
    if (e.kind === "call") return call(e.callee, e.args.map(reVar));
    return e;
  };
  const where = get(m, "where");
  if (where) out += `\nwhere ${exprStr(reVar(where), losses, "xquery", { eq: "=", quote: "'" })}`;
  const orderBy = asArr(get(m, "orderBy"));
  if (orderBy.length)
    out += `\norder by ${orderBy.map((e) => exprStr(reVar(e), losses, "xquery", { eq: "=", quote: "'" })).join(", ")}`;
  const ret = asArr(get(m, "returnSteps"));
  const retPath = ret.length
    ? pathEmit(queryCall([["kind", str("path")], ["steps", arr(ret)]]), losses, "xpath") : "";
  out += `\nreturn $${varName}${retPath ? `/${retPath}` : ""}`;
  return out;
}

// ---- jq ---------------------------------------------------------------------
const JQ_CALLS = new Set(["length", "keys", "values", "sort", "reverse", "unique",
  "min", "max", "type", "floor", "ceil", "sqrt", "fabs", "tostring", "tonumber",
  "ascii_downcase", "ascii_upcase", "ltrimstr", "rtrimstr", "startswith",
  "endswith", "contains", "inside", "has", "in", "del", "paths", "leaf_paths",
  "to_entries", "from_entries", "with_entries", "add", "any", "all", "sort_by",
  "group_by", "unique_by", "min_by", "max_by", "test", "match", "capture",
  "split", "join", "ascii", "implode", "explode", "recurse", "env", "input",
  "inputs", "error", "halt", "debug", "getpath", "setpath", "delpaths", "pick"]);
function jqLift(source: string) {
  const losses = new Losses();
  const p = new P(lexQ(source, { lineComment: "#" }), losses, "jq");
  const steps = parseJqPipe(p, losses);
  if (!p.eof()) throw new Error(`jq: trailing "${p.peek().value}" line ${p.peek().line}`);
  return { module: queryModule([queryCall([
    ["kind", str("path")], ["steps", arr(steps)]])]), losses };
}
function parseJqPipe(p: P, losses: Losses): Expr[] {
  const steps: Expr[] = [];
  for (;;) {
    steps.push(...parseJqTerm(p, losses));
    if (p.match("|")) continue;
    if (p.match("//")) {
      const alt = parseJqTerm(p, losses);
      steps.push(step("alternative", [["steps", arr(alt)]]));
      continue;
    }
    break;
  }
  return steps;
}
function parseJqTerm(p: P, losses: Losses): Expr[] {
  const t = p.peek();
  // .a.b / .[] / .[0] / .["k"] / .. / .
  if (t.value === "..") { p.next(); return [step("recursive")]; }
  if (t.value === ".") {
    const steps: Expr[] = [];
    for (;;) {
      p.expect(".");
      if (p.peek().kind === "ident") {
        steps.push(step("child", [["name", str(p.next().value)]]));
      } else if (p.match("[")) {
        if (p.match("]")) steps.push(step("flatten"));
        else if (p.peek().kind === "str") { steps.push(step("child", [["name", str(p.next().value)]])); p.expect("]"); }
        else if (p.peek().kind === "num" || p.is("-") || p.is(":")) {
          steps.push(parseIndexOrSlice(p));
        } else {
          losses.t2("jq/computed-index", "computed index .[expr] is native-only");
          parseExpr(p, { dotCurrent: true, wordOps: true });
          p.expect("]");
        }
      }
      // .a.b continuation / .a[] / .a? optional
      if (p.match("?")) losses.t1("jq/optional", "optional operator ? dropped; missing values may error");
      if (p.is(".") && (p.peek(1).kind === "ident" || p.peek(1).value === "[")) continue;
      if (p.is("[")) { /* .a[0] without dot */ 
        // re-enter bracket handling by faking a dot
        const save = p.pos;
        // insert: treat as .[...] — simplest: loop with synthetic handling
        void save;
        // fallthrough handled next iteration via continue with dot present? no:
        // handle directly:
        p.next();
        if (p.match("]")) steps.push(step("flatten"));
        else if (p.peek().kind === "num" || p.is("-")) {
          const neg = p.match("-");
          steps.push(step("index", [["index", intE((neg ? -1 : 1) * parseInt(p.next().value))]]));
          p.expect("]");
        } else if (p.peek().kind === "str") {
          steps.push(step("child", [["name", str(p.next().value)]]));
          p.expect("]");
        } else { losses.t2("jq/computed-index", "computed index is native-only"); p.skipBalanced("[", "]"); }
        if (p.is(".") && p.peek(1).kind === "ident") continue;
      }
      break;
    }
    // arithmetic / comparison on a path: .a + .b, .a > 1 (in pipe position)
    if (["+", "-", "*", "/", "%", "==", "!=", "<", ">", "<=", ">=", "&&", "||"].includes(p.peek().value)) {
      const lhs = steps.length ? stepsToExpr(steps) : cur();
      const op = p.next().value;
      const rhs = parseExpr(p, { dotCurrent: true, wordOps: true });
      return [step("map", [["expr", bin(op, lhs, rhs)]])];
    }
    return steps.length ? steps : [step("self")];
  }
  if (t.value === "[") { // collect [ pipe ]
    p.next();
    const inner = parseJqPipe(p, losses);
    p.expect("]");
    return [step("collect", [["steps", arr(inner)]])];
  }
  if (t.value === "{") { // object construction
    p.next();
    const fields: [string, Expr][] = [];
    if (!p.is("}")) {
      do {
        const k = p.next();
        const key = k.kind === "str" ? k.value : k.value;
        if (p.match(":")) {
          const sub = parseJqPipe(p, losses);
          fields.push([key, stepsWrap(sub)]);
        } else fields.push([key, stepsWrap([step("child", [["name", str(key)]])])]);
      } while (p.match(","));
    }
    p.expect("}");
    return [step("project", [["fields", mapOf(fields)]])];
  }
  if (t.value === "(") {
    p.next();
    const inner = parseJqPipe(p, losses);
    p.expect(")");
    return inner;
  }
  if (t.kind === "ident") {
    const fn = t.value;
    if (fn === "def") {
      losses.t2("jq/def", "def function definitions are native-only");
      while (!p.eof() && !p.is(";")) p.next();
      p.match(";");
      return parseJqPipe(p, losses);
    }
    if (["if", "try", "reduce", "foreach", "while", "until", "label", "import",
         "include", "module", "__loc__"].includes(fn)) {
      losses.t2(`jq/${fn}`, `${fn} is native-only in this subset`);
      // consume to end of pipe segment heuristically
      let depth = 0;
      while (!p.eof()) {
        const v = p.peek().value;
        if (depth === 0 && (v === "|" || v === ")" || v === "]" || v === "}")) break;
        if ("([{".includes(v)) depth++;
        if (")]}".includes(v)) depth--;
        p.next();
      }
      return [];
    }
    if (fn === "select" && p.peek(1).value === "(") {
      p.next(); p.next();
      const where = parseExpr(p, { dotCurrent: true, wordOps: true });
      // select(.a == 1 and .b) — jq uses and/or words
      p.expect(")");
      return [step("filter", [["where", where]])];
    }
    if ((fn === "map" || fn === "map_values") && p.peek(1).value === "(") {
      p.next(); p.next();
      const inner = parseJqPipe(p, losses);
      p.expect(")");
      const asExpr = inner.length === 1 && stepKind(inner[0]!) === "map"
        ? get(inner[0]!, "expr")! : stepsToExpr(inner);
      if (fn === "map_values") losses.t1("jq/map-values", "map_values lowered to map; object behaviour differs");
      return [step("map", [["expr", asExpr]])];
    }
    if (fn === "empty") { p.next(); return [step("call", [["name", str("empty")], ["args", arr([])]])]; }
    if (fn === "not") { p.next(); return [step("call", [["name", str("not")], ["args", arr([])]])]; }
    if (JQ_CALLS.has(fn)) {
      p.next();
      const args: Expr[] = [];
      if (p.match("(")) {
        do { args.push(parseExpr(p, { dotCurrent: true, wordOps: true })); } while (p.match(";"));
        p.expect(")");
      }
      if (["env", "input", "inputs", "error", "halt"].includes(fn))
        losses.t2(`jq/${fn}`, `${fn} has host effects and is native-only`);
      return [step("call", [["name", str(fn)], ["args", arr(args)]])];
    }
    // bare literal / unknown function
    const e = parseExpr(p, { dotCurrent: true, wordOps: true });
    return [step("map", [["expr", e]])];
  }
  if (t.kind === "var") {
    losses.t2("jq/variable", `$variable ${t.value} binding is native-only in this subset`);
    p.next();
    return [];
  }
  // literal term
  const e = parseExpr(p, { dotCurrent: true, wordOps: true });
  return [step("map", [["expr", e]])];
}
function stepsToExpr(steps: Expr[]): Expr {
  let e: Expr = cur();
  for (const s of steps) {
    if (stepKind(s) === "child") e = member(e, asStr(get(s, "name")));
    else if (stepKind(s) === "index")
      e = { kind: "index", object: e, index: get(s, "index") ?? intE(0) };
    else if (stepKind(s) === "self") { /* */ }
    else e = callN("pathStep", [e, str(stepKind(s))]);
  }
  return e;
}

// ===========================================================================
// Graph family: Cypher / ISO GQL / Gremlin / SPARQL (+ Datalog logic)
// query({kind:"graph", patterns:[{nodes:[{var,label?,props?}],
//   edges:[{var?,type?,dir,from,to,minHops?,maxHops?}], optional?}],
//   where?, return:[{expr,alias?}], distinct?, orderBy?, skip?, limit?,
//   groupBy?, having?})
// ===========================================================================
const nodePat = (v: string, label?: string, props?: Expr): Expr => {
  const e: [string, Expr][] = [["var", str(v)]];
  if (label) e.push(["label", str(label)]);
  if (props) e.push(["props", props]);
  return mapOf(e);
};
const edgePat = (from: string, to: string, type?: string, dir = "out",
                 v?: string, minHops?: number, maxHops?: number): Expr => {
  const e: [string, Expr][] = [["from", str(from)], ["to", str(to)], ["dir", str(dir)]];
  if (type) e.push(["type", str(type)]);
  if (v) e.push(["var", str(v)]);
  if (minHops !== undefined) e.push(["minHops", intE(minHops)]);
  if (maxHops !== undefined) e.push(["maxHops", intE(maxHops)]);
  return mapOf(e);
};
const retItem = (expr: Expr, alias?: string): Expr =>
  mapOf(alias ? [["expr", expr], ["alias", str(alias)]] : [["expr", expr]]);

const CYPHER_STOP = ["WHERE", "RETURN", "ORDER", "SKIP", "LIMIT", "WITH", "UNWIND",
  "CREATE", "MERGE", "DELETE", "SET", "REMOVE", "CALL", "FOREACH", "MATCH",
  "OPTIONAL", "AS", "DESC", "ASC", "DETACH", "FILTER", "NEXT", "INSERT"];

function cypherLift(source: string, lang: "cypher" | "iso-gql") {
  const losses = new Losses();
  const p = new P(lexQ(source, { lineComment: "//", blockComment: ["/*", "*/"] }), losses, lang);
  const patterns: Expr[] = [];
  let where: Expr | undefined;
  let ret: Expr[] = [];
  let distinct = false;
  let orderBy: Expr[] = [];
  let skip: Expr | undefined, limit: Expr | undefined;
  let anon = 0;
  const freshVar = () => `_n${anon++}`;

  const parseNode = (): Expr => {
    p.expect("(");
    let v = "";
    if (p.peek().kind === "ident") v = p.next().value;
    let label: string | undefined;
    const labels: string[] = [];
    while (p.match(":")) labels.push(p.ident());
    if (labels.length > 1) {
      losses.t1(`${lang}/multi-label`, "multiple labels lowered to first; rest dropped");
      label = labels[0];
    } else label = labels[0];
    let props: Expr | undefined;
    if (p.is("{")) props = parseExpr(p, { eqSingle: false });
    p.expect(")");
    return nodePat(v || freshVar(), label, props);
  };
  const parsePattern = (optional: boolean) => {
    // path var assignment p = (a)-[]->(b)
    if (p.peek().kind === "ident" && p.peek(1).value === "=") {
      losses.t1(`${lang}/path-var`, "path variable binding dropped");
      p.next(); p.next();
    }
    const nodes: Expr[] = [parseNode()];
    const edges: Expr[] = [];
    for (;;) {
      let dir = "out";
      if (p.match("<-")) dir = "in";
      else if (!p.match("-")) break;
      let type: string | undefined, evar: string | undefined;
      let minHops: number | undefined, maxHops: number | undefined;
      if (p.match("[")) {
        if (p.peek().kind === "ident") evar = p.next().value;
        const types: string[] = [];
        while (p.match(":")) {
          types.push(p.ident());
          while (p.match("|")) { p.match(":"); types.push(p.ident()); }
        }
        if (types.length > 1)
          losses.t1(`${lang}/multi-type`, "multiple relationship types lowered to first");
        type = types[0];
        if (p.is("{")) { parseExpr(p); losses.t1(`${lang}/edge-props`, "relationship property map dropped"); }
        if (p.match("*")) {
          minHops = 1; maxHops = -1;
          if (p.peek().kind === "num") { minHops = parseInt(p.next().value); maxHops = minHops; }
          if (p.match("..")) {
            maxHops = p.peek().kind === "num" ? parseInt(p.next().value) : -1;
          }
        }
        p.expect("]");
      }
      if (p.match("->")) { if (dir === "in") dir = "both"; }
      else if (p.match("-")) { if (dir !== "in") dir = "both"; }
      else throw new Error(`${lang}: expected relationship arrow`);
      const node = parseNode();
      nodes.push(node);
      edges.push(edgePat(asStr(get(nodes[nodes.length - 2], "var")),
        asStr(get(node, "var")), type, dir, evar, minHops, maxHops));
    }
    const pat: [string, Expr][] = [["nodes", arr(nodes)], ["edges", arr(edges)]];
    if (optional) pat.push(["optional", boolE(true)]);
    patterns.push(mapOf(pat));
  };

  while (!p.eof()) {
    if (p.match(";")) continue;
    const kw = p.peek().value.toUpperCase();
    if (kw === "MATCH" || (kw === "OPTIONAL" && p.peek(1).value.toUpperCase() === "MATCH")) {
      const optional = kw === "OPTIONAL";
      if (optional) p.next();
      p.next(); // MATCH
      parsePattern(optional);
      while (p.match(",")) parsePattern(optional);
    } else if (kw === "WHERE" || (lang === "iso-gql" && kw === "FILTER")) {
      p.next();
      const w = parseExpr(p, { eqSingle: true, wordOps: true, stop: CYPHER_STOP });
      where = where ? bin("&&", where, w) : w;
    } else if (kw === "RETURN") {
      p.next();
      distinct = p.matchCI("DISTINCT");
      if (p.match("*")) ret = [retItem(str("*"))];
      else {
        do {
          const e = parseExpr(p, { eqSingle: true, wordOps: true, stop: CYPHER_STOP });
          let alias: string | undefined;
          if (p.matchCI("AS")) alias = p.ident();
          ret.push(retItem(e, alias));
        } while (p.match(","));
      }
    } else if (kw === "ORDER") {
      p.next(); p.expect("BY");
      do {
        const e = parseExpr(p, { eqSingle: true, wordOps: true, stop: CYPHER_STOP });
        if (p.matchCI("DESC")) orderBy.push(callN("desc", [e]));
        else { p.matchCI("ASC"); orderBy.push(e); }
      } while (p.match(","));
    } else if (kw === "SKIP" || kw === "OFFSET") { p.next(); skip = parseExpr(p, {}); }
    else if (kw === "LIMIT") { p.next(); limit = parseExpr(p, {}); }
    else if (["CREATE", "MERGE", "DELETE", "DETACH", "SET", "REMOVE", "INSERT",
              "UNWIND", "CALL", "FOREACH", "WITH", "NEXT", "YIELD"].includes(kw)) {
      losses.t2(`${lang}/${kw.toLowerCase()}`,
        `${kw} is native-only in this subset (read-only MATCH/WHERE/RETURN)`);
      // skip clause: to next clause keyword at depth 0
      p.next();
      let depth = 0;
      while (!p.eof()) {
        const v = p.peek().value;
        if (depth === 0 && CYPHER_STOP.includes(v.toUpperCase()) &&
            p.peek().kind === "ident") break;
        if ("([{".includes(v)) depth++;
        if (")]}".includes(v)) depth--;
        p.next();
      }
    } else {
      losses.t2(`${lang}/clause`, `unsupported clause starting "${p.peek().value}"`);
      p.next();
    }
  }
  const entries: [string, Expr][] = [["kind", str("graph")], ["patterns", arr(patterns)]];
  if (where) entries.push(["where", where]);
  entries.push(["return", arr(ret)]);
  if (distinct) entries.push(["distinct", boolE(true)]);
  if (orderBy.length) entries.push(["orderBy", arr(orderBy)]);
  if (skip) entries.push(["skip", skip]);
  if (limit) entries.push(["limit", limit]);
  return { module: queryModule([queryCall(entries)]), losses };
}

function graphParts(q: Expr) {
  const m = qMap(q);
  return {
    patterns: asArr(get(m, "patterns")),
    where: get(m, "where"),
    ret: asArr(get(m, "return")),
    distinct: get(m, "distinct")?.kind === "bool" && (get(m, "distinct") as { value: boolean }).value,
    orderBy: asArr(get(m, "orderBy")),
    skip: get(m, "skip"), limit: get(m, "limit"),
    groupBy: asArr(get(m, "groupBy")), having: get(m, "having"),
    prefixes: get(m, "prefixes"),
  };
}

/** select({columns,from,where,...}) -> graph query (bridge, T1 noted by caller) */
function selectToGraph(q: Expr, losses: Losses, lang: string): Expr {
  const m = qMap(q);
  losses.t1(`${lang}/from-select`,
    "relational select bridged to graph match: table becomes node label, columns become properties");
  const from = asStr(get(m, "from"), "Node");
  const label = from.charAt(0).toUpperCase() + from.slice(1).replace(/s$/, "");
  const cols = asArr(get(m, "columns"));
  const ret = cols.map((c) => {
    if (c.kind === "string") return retItem(name("n"));
    if (c.kind === "map" && c.entries.length === 1) {
      const en = c.entries[0]!;
      const alias = en.key.kind === "string" ? en.key.value : undefined;
      return retItem(qualifyCols(en.value, "n"), alias);
    }
    return retItem(qualifyCols(c, "n"));
  });
  const entries: [string, Expr][] = [
    ["kind", str("graph")],
    ["patterns", arr([mapOf([["nodes", arr([nodePat("n", label)])], ["edges", arr([])]])])],
    ["return", arr(ret.length ? ret : [retItem(name("n"))])],
  ];
  const where = get(m, "where");
  if (where) entries.push(["where", qualifyCols(where, "n")]);
  const orderBy = asArr(get(m, "orderBy"));
  if (orderBy.length) entries.push(["orderBy", arr(orderBy.map((e) => qualifyCols(e, "n")))]);
  const limit = get(m, "limit");
  if (limit) entries.push(["limit", limit]);
  const offset = get(m, "offset");
  if (offset) entries.push(["skip", offset]);
  if (get(m, "joins")) losses.t2(`${lang}/join`, "relational JOIN has no single-pattern graph bridge");
  return queryCall(entries);
}
function qualifyCols(e: Expr, v: string): Expr {
  switch (e.kind) {
    case "name": return member(name(v), e.name);
    case "member": return e; // already qualified
    case "binary": return bin(e.op, qualifyCols(e.left, v), qualifyCols(e.right, v));
    case "unary": return { kind: "unary", op: e.op, expr: qualifyCols(e.expr, v) };
    case "call": return call(e.callee, e.args.map((a) => qualifyCols(a, v)));
    case "index": return { kind: "index", object: qualifyCols(e.object, v), index: e.index };
    case "array": return arr(e.items.map((a) => qualifyCols(a, v)));
    default: return e;
  }
}

function cypherEmit(q: Expr, losses: Losses, lang: "cypher" | "iso-gql"): string {
  if (qKind(q) === "relational") q = selectToGraph(q, losses, lang);
  if (qKind(q) !== "graph") {
    losses.t2(`${lang}/query-kind`, `${qKind(q)} query has no ${lang} graph form`);
    return "";
  }
  const g = graphParts(q);
  const style: ExprStyle = { eq: "=", neq: "<>", and: "AND", or: "OR", not: "NOT ", quote: "'" };
  const lines: string[] = [];
  for (const pat of g.patterns) {
    const nodes = asArr(get(pat, "nodes"));
    const edges = asArr(get(pat, "edges"));
    const nodeStr = (n: Expr) => {
      const label = get(n, "label");
      const props = get(n, "props");
      return `(${asStr(get(n, "var"))}${label ? `:${asStr(label)}` : ""}` +
        `${props ? ` ${exprStr(props, losses, lang, style)}` : ""})`;
    };
    // walk chain from first node following edges in order
    let out = nodes.length ? nodeStr(nodes[0]!) : "()";
    const used = new Set<string>([asStr(get(nodes[0], "var"))]);
    for (const e of edges) {
      const toVar = asStr(get(e, "to"));
      const toNode = nodes.find((n) => asStr(get(n, "var")) === toVar);
      const type = get(e, "type");
      const evar = get(e, "var");
      const minH = asNum(get(e, "minHops")), maxH = asNum(get(e, "maxHops"));
      const hops = minH !== undefined
        ? `*${minH === 1 && maxH === -1 ? "" : `${minH}${maxH !== undefined && maxH !== minH ? `..${maxH < 0 ? "" : maxH}` : ""}`}`
        : "";
      const rel = `[${evar ? asStr(evar) : ""}${type ? `:${asStr(type)}` : ""}${hops}]`;
      const dir = asStr(get(e, "dir"), "out");
      const arrow = dir === "in" ? `<-${rel}-` : dir === "both" ? `-${rel}-` : `-${rel}->`;
      out += `${arrow}${toNode && !used.has(toVar) ? nodeStr(toNode) : `(${toVar})`}`;
      used.add(toVar);
    }
    for (const n of nodes)
      if (!used.has(asStr(get(n, "var")))) out += `, ${nodeStr(n)}`;
    const optional = get(pat, "optional")?.kind === "bool";
    lines.push(`${optional ? "OPTIONAL " : ""}MATCH ${out}`);
  }
  if (g.where) lines.push(`WHERE ${exprStr(g.where, losses, lang, style)}`);
  const retStr = g.ret.map((r) => {
    const e = get(r, "expr")!;
    const alias = get(r, "alias");
    const base = e.kind === "string" && e.value === "*" ? "*"
      : exprStr(e, losses, lang, style);
    return alias ? `${base} AS ${asStr(alias)}` : base;
  }).join(", ");
  lines.push(`RETURN ${g.distinct ? "DISTINCT " : ""}${retStr || "*"}`);
  if (g.orderBy.length)
    lines.push(`ORDER BY ${g.orderBy.map((e) =>
      e.kind === "call" && e.callee.kind === "name" && e.callee.name === "desc"
        ? `${exprStr(e.args[0]!, losses, lang, style)} DESC`
        : exprStr(e, losses, lang, style)).join(", ")}`);
  if (g.skip) lines.push(`SKIP ${exprStr(g.skip, losses, lang, style)}`);
  if (g.limit) lines.push(`LIMIT ${exprStr(g.limit, losses, lang, style)}`);
  return lines.join("\n");
}

// ---- Gremlin ---------------------------------------------------------------
function gremlinLift(source: string) {
  const losses = new Losses();
  const p = new P(lexQ(source, { lineComment: "//" }), losses, "gremlin");
  if (!p.matchCI("g")) throw new Error("gremlin: traversal must start with g.");
  p.expect(".");
  const start = p.ident();
  if (start !== "V" && start !== "E") {
    losses.t2("gremlin/source", `g.${start}() source is native-only`);
  }
  p.expect("(");
  const startArgs: Expr[] = [];
  if (!p.is(")")) { do { startArgs.push(parseExpr(p, {})); } while (p.match(",")); }
  p.expect(")");
  if (startArgs.length) losses.t1("gremlin/start-ids", "g.V(id...) start ids dropped to label-less match");

  let curVar = "a";
  let anon = 0;
  const nodes: Expr[] = [nodePat(curVar)];
  const edges: Expr[] = [];
  let where: Expr | undefined;
  let ret: Expr[] = [];
  let distinct = false;
  let limit: Expr | undefined;
  let orderBy: Expr[] = [];
  const nodeFor = (v: string) => nodes.find((n) => asStr(get(n, "var")) === v)!;
  const setLabel = (label: string) => {
    const n = nodeFor(curVar);
    if (n.kind === "map" && !get(n, "label")) n.entries.push({ key: str("label"), value: str(label) });
  };
  const addWhere = (w: Expr) => { where = where ? bin("&&", where, w) : w; };

  while (p.match(".")) {
    const stepName = p.ident();
    p.expect("(");
    const args: Expr[] = [];
    const rawStart = p.pos;
    // collect args generically; nested traversals (__) refuse below
    if (!p.is(")")) {
      do {
        if (p.isCI("__")) {
          losses.t2("gremlin/anonymous-traversal", "__. anonymous traversal is native-only");
          while (!p.eof() && !p.is(",") && !p.is(")")) {
            if (p.is("(")) p.skipBalanced("(", ")");
            else p.next();
          }
          args.push(str("__"));
        } else args.push(parseExpr(p, { eqSingle: false }));
      } while (p.match(","));
    }
    void rawStart;
    p.expect(")");
    switch (stepName) {
      case "hasLabel":
        if (args[0]?.kind === "string") setLabel(args[0].value);
        if (args.length > 1) losses.t1("gremlin/has-label-multi", "extra hasLabel labels dropped");
        break;
      case "has": {
        if (args.length === 2 && args[0]?.kind === "string") {
          const pred = args[1]!;
          if (pred.kind === "call" && pred.callee.kind === "member") {
            const opName = pred.callee.name;
            const op = { gt: ">", gte: ">=", lt: "<", lte: "<=", eq: "==", neq: "!=" }[opName];
            if (op) addWhere(bin(op, member(name(curVar), args[0].value), pred.args[0]!));
            else if (opName === "within") addWhere(bin("in", member(name(curVar), args[0].value), arr(pred.args)));
            else if (opName === "between")
              addWhere(bin("&&",
                bin(">=", member(name(curVar), args[0].value), pred.args[0]!),
                bin("<", member(name(curVar), args[0].value), pred.args[1]!)));
            else losses.t2(`gremlin/predicate-${opName}`, `P.${opName} predicate is native-only`);
          } else addWhere(bin("==", member(name(curVar), args[0].value), pred));
        } else if (args.length === 3 && args[1]?.kind === "string") {
          setLabel(asStr(args[0]));
          addWhere(bin("==", member(name(curVar), args[1].value), args[2]!));
        } else if (args.length === 1 && args[0]?.kind === "string") {
          addWhere(bin("!=", member(name(curVar), args[0].value), { kind: "null" }));
          losses.t1("gremlin/has-key", "has(key) existence lowered to IS NOT NULL");
        } else losses.t2("gremlin/has", "this has() form is native-only");
        break;
      }
      case "hasId":
        addWhere(bin("==", member(name(curVar), "id"), args[0] ?? { kind: "null" }));
        losses.t1("gremlin/has-id", "hasId lowered to id property filter");
        break;
      case "out": case "in": case "both": case "outE": case "inE": case "bothE": {
        const isEdge = stepName.endsWith("E");
        const nextVar = String.fromCharCode(98 + anon++);
        nodes.push(nodePat(nextVar));
        edges.push(edgePat(curVar, nextVar,
          args[0]?.kind === "string" ? args[0].value : undefined,
          stepName.startsWith("in") ? "in" : stepName.startsWith("both") ? "both" : "out"));
        if (args.length > 1) losses.t1("gremlin/multi-type", "extra edge labels dropped");
        if (isEdge) losses.t1("gremlin/edge-step", `${stepName}() lowered to vertex hop; edge identity lost`);
        curVar = nextVar;
        break;
      }
      case "values":
        ret = args.filter((a) => a.kind === "string")
          .map((a) => retItem(member(name(curVar), (a as { value: string }).value)));
        break;
      case "valueMap": case "elementMap": case "properties":
        ret = [retItem(name(curVar))];
        losses.t1(`gremlin/${stepName}`, `${stepName}() lowered to whole-vertex return`);
        break;
      case "id": ret = [retItem(member(name(curVar), "id"))]; break;
      case "label": ret = [retItem(member(name(curVar), "label"))]; break;
      case "count": ret = [retItem(callN("count", [name(curVar)]))]; break;
      case "dedup": distinct = true; break;
      case "limit": case "range":
        limit = stepName === "limit" ? args[0] : args[1];
        break;
      case "order": break; // by() follows
      case "by": {
        if (args[0]?.kind === "string") orderBy.push(member(name(curVar), args[0].value));
        else if (args[0]) orderBy.push(args[0]);
        break;
      }
      case "as": case "select": case "where": case "filter": case "not":
      case "repeat": case "until": case "times": case "choose": case "branch":
      case "coalesce": case "union": case "project": case "group": case "groupCount":
      case "path": case "tree": case "fold": case "unfold": case "map": case "flatMap":
      case "sideEffect": case "store": case "aggregate": case "cap": case "sum":
      case "mean": case "min": case "max": case "local": case "simplePath":
      case "cyclicPath": case "emit": case "loops": case "identity": case "constant":
      case "addV": case "addE": case "property": case "drop": case "next": case "toList":
      case "iterate": case "tryNext": case "hasNext":
        if (stepName === "next" || stepName === "toList" || stepName === "iterate" ||
            stepName === "tryNext" || stepName === "hasNext") {
          losses.t1(`gremlin/${stepName}`, `${stepName}() terminal step dropped (query, not execution)`);
        } else if (stepName === "as") {
          losses.t1("gremlin/as", "as() label dropped");
        } else {
          losses.t2(`gremlin/${stepName}`, `${stepName}() step is native-only in this subset`);
        }
        break;
      default:
        losses.t2(`gremlin/${stepName}`, `${stepName}() step is native-only in this subset`);
    }
  }
  if (!ret.length) ret = [retItem(name(curVar))];
  const entries: [string, Expr][] = [
    ["kind", str("graph")],
    ["patterns", arr([mapOf([["nodes", arr(nodes)], ["edges", arr(edges)]])])],
  ];
  if (where) entries.push(["where", where]);
  entries.push(["return", arr(ret)]);
  if (distinct) entries.push(["distinct", boolE(true)]);
  if (orderBy.length) entries.push(["orderBy", arr(orderBy)]);
  if (limit) entries.push(["limit", limit]);
  return { module: queryModule([queryCall(entries)]), losses };
}

function gremlinEmit(q: Expr, losses: Losses): string {
  if (qKind(q) === "relational") q = selectToGraph(q, losses, "gremlin");
  if (qKind(q) !== "graph") {
    losses.t2("gremlin/query-kind", `${qKind(q)} query has no Gremlin traversal form`);
    return "";
  }
  const g = graphParts(q);
  if (g.patterns.length !== 1) {
    losses.t2("gremlin/multi-pattern", "multiple MATCH patterns have no single-traversal form");
    return "";
  }
  const pat = g.patterns[0]!;
  const nodes = asArr(get(pat, "nodes"));
  const edges = asArr(get(pat, "edges"));
  if (get(pat, "optional")) losses.t2("gremlin/optional", "OPTIONAL MATCH has no traversal form here");
  const style: ExprStyle = { quote: "'" };
  let out = "g.V()";
  const first = nodes[0];
  const label = first ? get(first, "label") : undefined;
  if (label) out += `.hasLabel('${asStr(label)}')`;
  const props = first ? get(first, "props") : undefined;
  if (props?.kind === "map")
    for (const en of props.entries)
      out += `.has('${en.key.kind === "string" ? en.key.value : "?"}', ${exprStr(en.value, losses, "gremlin", style)})`;
  let curVar = first ? asStr(get(first, "var")) : "a";
  // where conjuncts become has() at their vertex position in the traversal
  const conjuncts: Expr[] = [];
  const splitWhere = (w: Expr) => {
    if (w.kind === "binary" && w.op === "&&") { splitWhere(w.left); splitWhere(w.right); }
    else conjuncts.push(w);
  };
  if (g.where) splitWhere(g.where);
  const consumed = new Set<Expr>();
  const emitHasFor = (v: string) => {
    for (const w of conjuncts) {
      if (consumed.has(w)) continue;
      if (w.kind === "binary" && w.left.kind === "member" &&
          w.left.object.kind === "name" && w.left.object.name === v) {
        const prop = w.left.name;
        if (w.op === "==") out += `.has('${prop}', ${exprStr(w.right, losses, "gremlin", style)})`;
        else if (w.op === "in" && w.right.kind === "array")
          out += `.has('${prop}', P.within(${w.right.items.map((i) => exprStr(i, losses, "gremlin", style)).join(", ")}))`;
        else {
          const pred = { ">": "gt", ">=": "gte", "<": "lt", "<=": "lte", "!=": "neq" }[w.op];
          if (!pred) continue;
          out += `.has('${prop}', P.${pred}(${exprStr(w.right, losses, "gremlin", style)}))`;
        }
        consumed.add(w);
      }
    }
  };
  emitHasFor(curVar);
  for (const e of edges) {
    if (asStr(get(e, "from")) !== curVar) {
      losses.t2("gremlin/branch", "branching pattern has no linear traversal form");
      return "";
    }
    if (get(e, "minHops") !== undefined) {
      losses.t2("gremlin/variable-length", "variable-length path needs repeat()/until(), native-only here");
      return "";
    }
    const dir = asStr(get(e, "dir"), "out");
    const stepName = dir === "in" ? "in" : dir === "both" ? "both" : "out";
    const type = get(e, "type");
    out += `.${stepName}(${type ? `'${asStr(type)}'` : ""})`;
    curVar = asStr(get(e, "to"));
    const toNode = nodes.find((n) => asStr(get(n, "var")) === curVar);
    const toLabel = toNode ? get(toNode, "label") : undefined;
    if (toLabel) out += `.hasLabel('${asStr(toLabel)}')`;
    emitHasFor(curVar);
  }
  if (conjuncts.some((w) => !consumed.has(w)))
    losses.t2("gremlin/where", "WHERE is not simple has() predicates on pattern vertices");
  if (g.distinct) out += ".dedup()";
  for (const o of g.orderBy) {
    const desc = o.kind === "call" && o.callee.kind === "name" && o.callee.name === "desc";
    const e = desc ? o.args[0]! : o;
    if (e.kind === "member") out += `.order().by('${e.name}'${desc ? ", Order.desc" : ""})`;
    else losses.t2("gremlin/order", "ORDER BY expression has no by() form here");
  }
  if (g.skip) losses.t1("gremlin/skip", "SKIP emitted via range(); combine with LIMIT manually");
  if (g.limit) out += `.limit(${exprStr(g.limit, losses, "gremlin", style)})`;
  // return
  const rets = g.ret;
  if (rets.length === 1) {
    const e = get(rets[0]!, "expr")!;
    if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "count") out += ".count()";
    else if (e.kind === "member") out += `.values('${e.name}')`;
    else if (e.kind === "name") { /* whole vertex */ }
    else losses.t2("gremlin/return", "RETURN expression has no values() form here");
  } else if (rets.length > 1) {
    const props2 = rets.map((r) => get(r, "expr"));
    if (props2.every((e) => e?.kind === "member"))
      out += `.values(${props2.map((e) => `'${(e as Extract<Expr, { kind: "member" }>).name}'`).join(", ")})`;
    else losses.t2("gremlin/return", "multi-expression RETURN has no values() form here");
  }
  return out;
}

// ---- SPARQL ----------------------------------------------------------------
function sparqlLift(source: string) {
  const losses = new Losses();
  const p = new P(lexQ(source, { lineComment: "#" }), losses, "sparql");
  const prefixes: [string, Expr][] = [];
  while (p.matchCI("PREFIX")) {
    const pre = p.ident();
    p.expect(":");
    // <iri> lexes as < ... > tokens; reconstruct
    let iri = "";
    if (p.match("<")) {
      while (!p.eof() && !p.is(">")) iri += p.next().value;
      p.expect(">");
    }
    prefixes.push([pre, str(iri)]);
  }
  if (p.matchCI("BASE")) losses.t2("sparql/base", "BASE declaration is native-only");
  const form = p.peek().value.toUpperCase();
  if (["ASK", "CONSTRUCT", "DESCRIBE"].includes(form)) {
    losses.t2(`sparql/${form.toLowerCase()}`, `${form} query form is native-only (SELECT only)`);
    return { module: queryModule([]), losses };
  }
  p.expect("SELECT");
  const distinct = p.matchCI("DISTINCT");
  if (p.matchCI("REDUCED")) losses.t1("sparql/reduced", "REDUCED lowered to plain SELECT");
  const ret: Expr[] = [];
  if (p.match("*")) ret.push(retItem(str("*")));
  else {
    while (p.peek().kind === "var" || p.is("(")) {
      if (p.is("(")) {
        p.next();
        const e = parseExpr(p, { eqSingle: true, wordOps: true, stop: ["AS"] });
        p.expect("AS");
        const v = p.next().value.replace(/^\?/, "");
        p.expect(")");
        ret.push(retItem(e, v));
      } else {
        ret.push(retItem(name(p.next().value.replace(/^\?/, ""))));
      }
    }
  }
  p.matchCI("WHERE");
  p.expect("{");
  const nodes = new Map<string, Expr>();
  const edges: Expr[] = [];
  let where: Expr | undefined;
  const ensureNode = (v: string, label?: string) => {
    const existing = nodes.get(v);
    if (!existing) nodes.set(v, nodePat(v, label));
    else if (label && existing.kind === "map" && !get(existing, "label"))
      existing.entries.push({ key: str("label"), value: str(label) });
    return nodes.get(v)!;
  };
  const term = (): { var?: string; lit?: Expr; iri?: string } => {
    const t = p.peek();
    if (t.kind === "var") { p.next(); return { var: t.value.replace(/^\?/, "") }; }
    if (t.value === "<") {
      p.next(); let iri = "";
      while (!p.eof() && !p.is(">")) iri += p.next().value;
      p.expect(">");
      return { iri };
    }
    if (t.kind === "ident") {
      p.next();
      if (p.is(":") && p.peek(1).kind === "ident") {
        p.next();
        return { iri: `${t.value}:${p.next().value}` };
      }
      return { iri: t.value };
    }
    return { lit: parseExpr(p, { eqSingle: true }) };
  };
  const parseTriples = (optional: boolean) => {
    while (!p.eof() && !p.is("}")) {
      const kw = p.peek().value.toUpperCase();
      if (kw === "FILTER") {
        p.next();
        p.expect("(");
        const w = parseExpr(p, { eqSingle: true, wordOps: true });
        p.expect(")");
        where = where ? bin("&&", where, w) : w;
        p.match(".");
        continue;
      }
      if (kw === "OPTIONAL") {
        p.next(); p.expect("{");
        losses.t1("sparql/optional", "OPTIONAL triples merged into main pattern; optionality lost");
        parseTriples(true);
        p.expect("}");
        continue;
      }
      if (["UNION", "MINUS", "SERVICE", "VALUES", "BIND", "GRAPH"].includes(kw)) {
        losses.t2(`sparql/${kw.toLowerCase()}`, `${kw} is native-only in this subset`);
        p.next();
        if (p.is("{")) p.skipBalanced("{", "}");
        else while (!p.eof() && !p.is(".") && !p.is("}")) p.next();
        p.match(".");
        continue;
      }
      if (p.is("{")) {
        losses.t2("sparql/subquery", "subquery / group graph pattern is native-only");
        p.skipBalanced("{", "}");
        continue;
      }
      const subj = term();
      // predicate-object list with ; and ,
      for (;;) {
        let pred: string;
        let minHops: number | undefined, maxHops: number | undefined;
        let inverse = false;
        if (p.match("^")) inverse = true;
        const pt = p.peek();
        if (pt.kind === "ident" && pt.value === "a") { p.next(); pred = "a"; }
        else {
          const pr = term();
          pred = pr.iri ?? pr.var ?? "?";
          if (pr.var) losses.t2("sparql/predicate-var", "variable predicate is native-only");
        }
        if (p.match("*")) { minHops = 0; maxHops = -1; }
        else if (p.match("+")) { minHops = 1; maxHops = -1; }
        else if (p.match("?")) { minHops = 0; maxHops = 1; }
        else if (p.is("|")) {
          losses.t2("sparql/property-path", "alternative property path a|b is native-only");
          while (p.match("|")) term();
        }
        for (;;) {
          const obj = term();
          const subjVar = subj.var ?? (subj.iri ? subj.iri.replace(/[^A-Za-z0-9_]/g, "_") : "_s");
          if (subj.iri) losses.t1("sparql/iri-subject", "IRI subject lowered to variable");
          if (pred === "a") {
            ensureNode(subjVar, (obj.iri ?? "").split(":").pop());
          } else if (obj.var) {
            ensureNode(subjVar); ensureNode(obj.var);
            edges.push(edgePat(inverse ? obj.var : subjVar, inverse ? subjVar : obj.var,
              pred.split(":").pop(), "out", undefined, minHops, maxHops));
            if (pred.includes(":"))
              losses.t1("sparql/prefix", `predicate prefix in ${pred} dropped to local name`);
          } else if (obj.lit) {
            ensureNode(subjVar);
            const w = bin("==", member(name(subjVar), pred.split(":").pop()!), obj.lit);
            where = where ? bin("&&", where, w) : w;
          } else if (obj.iri) {
            ensureNode(subjVar);
            const w = bin("==", member(name(subjVar), pred.split(":").pop()!), str(obj.iri));
            where = where ? bin("&&", where, w) : w;
            losses.t1("sparql/iri-object", "IRI object lowered to string property filter");
          }
          if (!p.match(",")) break;
        }
        if (!p.match(";")) break;
        if (p.is(".")) break;
      }
      p.match(".");
      void optional;
    }
  };
  parseTriples(false);
  p.expect("}");
  let orderBy: Expr[] = [];
  let groupBy: Expr[] = [];
  let having: Expr | undefined;
  let limit: Expr | undefined, offset: Expr | undefined;
  while (!p.eof()) {
    const kw = p.peek().value.toUpperCase();
    if (kw === "ORDER") {
      p.next(); p.expect("BY");
      while (p.peek().kind === "var" || p.isCI("DESC") || p.isCI("ASC") || p.is("(")) {
        if (p.matchCI("DESC")) { p.expect("("); orderBy.push(callN("desc", [parseExpr(p, {})])); p.expect(")"); }
        else if (p.matchCI("ASC")) { p.expect("("); orderBy.push(parseExpr(p, {})); p.expect(")"); }
        else orderBy.push(parseExpr(p, {}));
      }
    } else if (kw === "GROUP") {
      p.next(); p.expect("BY");
      while (p.peek().kind === "var") groupBy.push(name(p.next().value.replace(/^\?/, "")));
    } else if (kw === "HAVING") {
      p.next(); p.expect("(");
      having = parseExpr(p, { eqSingle: true, wordOps: true });
      p.expect(")");
    } else if (kw === "LIMIT") { p.next(); limit = parseExpr(p, {}); }
    else if (kw === "OFFSET") { p.next(); offset = parseExpr(p, {}); }
    else { losses.t2("sparql/clause", `unsupported clause "${p.peek().value}"`); p.next(); }
  }
  const entries: [string, Expr][] = [
    ["kind", str("graph")],
    ["patterns", arr([mapOf([["nodes", arr([...nodes.values()])], ["edges", arr(edges)]])])],
  ];
  if (prefixes.length) entries.push(["prefixes", mapOf(prefixes)]);
  if (where) entries.push(["where", where]);
  entries.push(["return", arr(ret)]);
  if (distinct) entries.push(["distinct", boolE(true)]);
  if (groupBy.length) entries.push(["groupBy", arr(groupBy)]);
  if (having) entries.push(["having", having]);
  if (orderBy.length) entries.push(["orderBy", arr(orderBy)]);
  if (offset) entries.push(["skip", offset]);
  if (limit) entries.push(["limit", limit]);
  return { module: queryModule([queryCall(entries)]), losses };
}

function sparqlEmit(q: Expr, losses: Losses): string {
  if (qKind(q) === "relational") q = selectToGraph(q, losses, "sparql");
  if (qKind(q) !== "graph") {
    losses.t2("sparql/query-kind", `${qKind(q)} query has no SPARQL form`);
    return "";
  }
  const g = graphParts(q);
  const style: ExprStyle = { eq: "=", neq: "!=", and: "&&", or: "||", quote: '"',
    fnName: (n) => n };
  // member(a, name) in return/where -> ?a_name bound by a triple
  const bindings = new Map<string, string>();
  const bindVar = (obj: string, prop: string) => {
    const key = `${obj}.${prop}`;
    if (!bindings.has(key)) bindings.set(key, `${obj}_${prop}`);
    return bindings.get(key)!;
  };
  const rewrite = (e: Expr): Expr => {
    if (e.kind === "name" && !e.name.startsWith("?")) return name(`?${e.name}`);
    if (e.kind === "member" && e.object.kind === "name")
      return name(`?${bindVar(e.object.name, e.name)}`);
    if (e.kind === "binary") return bin(e.op, rewrite(e.left), rewrite(e.right));
    if (e.kind === "unary") return { kind: "unary", op: e.op, expr: rewrite(e.expr) };
    if (e.kind === "call") return call(e.callee, e.args.map(rewrite));
    return e;
  };
  const retItems = g.ret.map((r) => {
    const e = get(r, "expr")!;
    const alias = get(r, "alias");
    if (e.kind === "string" && e.value === "*") return "*";
    if (e.kind === "name" && !alias) return `?${e.name}`;
    if (e.kind === "member" && e.object.kind === "name" && !alias)
      return `?${bindVar(e.object.name, e.name)}`;
    const rw = rewrite(e);
    const v = alias ? asStr(alias) : `v${bindings.size}`;
    return `(${exprStr(rw, losses, "sparql", style)} AS ?${v})`;
  });
  const whereRw = g.where ? rewrite(g.where) : undefined;
  const triples: string[] = [];
  for (const pat of g.patterns) {
    if (get(pat, "optional")) losses.t1("sparql/optional", "OPTIONAL MATCH emitted as plain triples");
    for (const n of asArr(get(pat, "nodes"))) {
      const label = get(n, "label");
      if (label) {
        triples.push(`?${asStr(get(n, "var"))} a <${asStr(label)}> .`);
        losses.t1("sparql/label-class", "node label emitted as class IRI <Label>");
      }
      const props = get(n, "props");
      if (props?.kind === "map")
        for (const en of props.entries)
          triples.push(`?${asStr(get(n, "var"))} <${en.key.kind === "string" ? en.key.value : "?"}> ${exprStr(en.value, losses, "sparql", style)} .`);
    }
    for (const e of asArr(get(pat, "edges"))) {
      const type = asStr(get(e, "type"), "relatedTo");
      const minH = asNum(get(e, "minHops")), maxH = asNum(get(e, "maxHops"));
      let path = "";
      if (minH !== undefined) {
        if (minH === 0 && maxH === -1) path = "*";
        else if (minH === 1 && maxH === -1) path = "+";
        else if (minH === 0 && maxH === 1) path = "?";
        else losses.t2("sparql/hops", `hop range ${minH}..${maxH} has no SPARQL property-path form`);
      }
      const dir = asStr(get(e, "dir"), "out");
      const from = asStr(get(e, "from")), to = asStr(get(e, "to"));
      if (dir === "both") losses.t1("sparql/both", "undirected edge emitted as directed triple");
      triples.push(dir === "in"
        ? `?${to} <${type}>${path} ?${from} .`
        : `?${from} <${type}>${path} ?${to} .`);
    }
  }
  for (const [key, v] of bindings) {
    const [obj, prop] = key.split(".");
    triples.push(`?${obj} <${prop}> ?${v} .`);
  }
  const lines: string[] = [];
  if (g.prefixes?.kind === "map")
    for (const en of g.prefixes.entries)
      lines.push(`PREFIX ${en.key.kind === "string" ? en.key.value : ""}: <${asStr(en.value)}>`);
  lines.push(`SELECT ${g.distinct ? "DISTINCT " : ""}${retItems.join(" ") || "*"}`);
  lines.push(`WHERE {\n${triples.map((t) => `  ${t}`).join("\n")}`);
  if (whereRw) lines.push(`  FILTER(${exprStr(whereRw, losses, "sparql", style)})`);
  lines.push("}");
  if (g.groupBy.length)
    lines.push(`GROUP BY ${g.groupBy.map((e) => e.kind === "name" ? `?${e.name}` : exprStr(e, losses, "sparql", style)).join(" ")}`);
  if (g.having) lines.push(`HAVING(${exprStr(rewrite(g.having), losses, "sparql", style)})`);
  if (g.orderBy.length)
    lines.push(`ORDER BY ${g.orderBy.map((e) =>
      e.kind === "call" && e.callee.kind === "name" && e.callee.name === "desc"
        ? `DESC(${exprStr(rewrite(e.args[0]!), losses, "sparql", style)})`
        : exprStr(rewrite(e), losses, "sparql", style)).join(" ")}`);
  if (g.limit) lines.push(`LIMIT ${exprStr(g.limit, losses, "sparql", style)}`);
  if (g.skip) lines.push(`OFFSET ${exprStr(g.skip, losses, "sparql", style)}`);
  return lines.join("\n");
}

// ---- Datalog ---------------------------------------------------------------
function datalogLift(source: string) {
  const losses = new Losses();
  const p = new P(lexQ(source, { lineComment: "%" }), losses, "datalog");
  const queries: Expr[] = [];
  const parseAtom = (): Expr => {
    const pred = p.ident();
    const args: Expr[] = [];
    if (p.match("(")) {
      if (!p.is(")")) { do { args.push(parseExpr(p, { eqSingle: true })); } while (p.match(",")); }
      p.expect(")");
    }
    return mapOf([["pred", str(pred)], ["args", arr(args)]]);
  };
  while (!p.eof()) {
    if (p.match(".")) continue;
    if (p.match("?-") || (p.match("?") && p.match("-"))) {
      const goal = parseAtom();
      p.expect(".");
      queries.push(queryCall([["kind", str("logic")],
        ["head", mapOf([["pred", str("query")], ["args", arr([])]])],
        ["body", arr([goal])]]));
      continue;
    }
    if (p.isCI(":-") || p.peek().value.startsWith("#")) {
      losses.t2("datalog/directive", "directives/constraints are native-only");
      while (!p.eof() && !p.is(".")) p.next();
      p.match(".");
      continue;
    }
    const head = parseAtom();
    const body: Expr[] = [];
    if (p.match(":-")) {
      for (;;) {
        if (p.match("\\") || p.isCI("not")) {
          if (p.isCI("not")) p.next(); else p.match("+");
          losses.t1("datalog/negation", "negation-as-failure kept; stratification not checked");
          const a = parseAtom();
          body.push(mapOf([["pred", str(`not:${asStr(get(a, "pred"))}`)],
            ["args", get(a, "args") ?? arr([])]]));
        } else if (p.peek().kind === "ident" && p.peek(1).value === "(" &&
                   /^[a-z]/.test(p.peek().value)) {
          body.push(parseAtom());
        } else if (p.peek().kind === "ident" && p.peek(1).value !== "(" &&
                   !["is"].includes(p.peek(1).value) &&
                   !["=", "!=", "<", ">", "<=", ">="].includes(p.peek(1).value) &&
                   /^[a-z]/.test(p.peek().value) &&
                   !/^[A-Z_]/.test(p.peek().value)) {
          body.push(parseAtom()); // bare predicate
        } else {
          // constraint / comparison / X is expr
          const save = p.pos;
          const lhs = parseExpr(p, { eqSingle: true, stop: [] });
          if (p.matchCI("is")) {
            const rhs = parseExpr(p, { eqSingle: true });
            body.push(mapOf([["filter", bin("==", lhs, rhs)]]));
            losses.t1("datalog/is", "`is` arithmetic lowered to equality");
          } else if (lhs.kind === "name" && p.pos === save + 1) {
            body.push(mapOf([["pred", str(lhs.name)], ["args", arr([])]]));
          } else body.push(mapOf([["filter", lhs]]));
        }
        if (p.match(";")) {
          losses.t2("datalog/disjunction", "disjunction (;) in rule body is native-only");
          continue;
        }
        if (!p.match(",")) break;
      }
    }
    p.expect(".");
    queries.push(queryCall([["kind", str("logic")], ["head", head], ["body", arr(body)]]));
  }
  return { module: queryModule(queries), losses };
}
function datalogEmit(q: Expr, losses: Losses): string {
  if (qKind(q) !== "logic") {
    losses.t2("datalog/query-kind", `${qKind(q)} query has no Datalog rule form`);
    return "";
  }
  const m = qMap(q);
  const head = get(m, "head")!;
  const style: ExprStyle = { eq: "=", quote: "'" };
  const atomStr = (a: Expr) => {
    const args = asArr(get(a, "args"));
    const pred = asStr(get(a, "pred"));
    const neg = pred.startsWith("not:");
    return `${neg ? "\\+ " : ""}${neg ? pred.slice(4) : pred}` +
      (args.length ? `(${args.map((x) => exprStr(x, losses, "datalog", style)).join(", ")})` : "");
  };
  const body = asArr(get(m, "body"));
  const bodyStr = body.map((b) => {
    const f = get(b, "filter");
    return f ? exprStr(f, losses, "datalog", style) : atomStr(b);
  }).join(", ");
  if (asStr(get(head, "pred")) === "query" && body.length === 1)
    return `?- ${bodyStr}.`;
  return body.length ? `${atomStr(head)} :- ${bodyStr}.` : `${atomStr(head)}.`;
}

// ===========================================================================
// Metrics family: PromQL / LogQL
// query({kind:"metrics", expr, stages?}) where expr is an IR tree:
//   series({metric?, matchers:[{label,op,value}], range?, offset?})
//   rate(expr) / increase / *_over_time ... (plain calls)
//   aggregate({fn, by?, without?, of, param?})
//   binary ops as IR binary. LogQL pipeline stages ride in `stages`:
//   {op:"lineFilter", match, value} {op:"parser", name} {op:"labelFilter", where}
//   {op:"lineFormat", template} {op:"labelFormat", ...} {op:"unwrap", label}
// ===========================================================================
const PROM_AGG = new Set(["sum", "avg", "min", "max", "count", "stddev", "stdvar",
  "topk", "bottomk", "quantile", "count_values", "group"]);
const PROM_FN = new Set(["rate", "irate", "increase", "delta", "idelta",
  "avg_over_time", "sum_over_time", "min_over_time", "max_over_time",
  "count_over_time", "stddev_over_time", "stdvar_over_time", "last_over_time",
  "present_over_time", "quantile_over_time", "histogram_quantile", "abs", "ceil",
  "floor", "round", "sqrt", "exp", "ln", "log2", "log10", "clamp", "clamp_min",
  "clamp_max", "label_replace", "label_join", "sort", "sort_desc", "absent",
  "absent_over_time", "changes", "resets", "deriv", "predict_linear",
  "holt_winters", "double_exponential_smoothing", "timestamp", "vector", "scalar",
  "time", "minute", "hour", "day_of_week", "day_of_month", "month", "year",
  "days_in_month", "sgn", "rad", "deg", "pi", "info", "start", "end", "range",
  "step", "mad_over_time", "first_over_time", "ts_of_max_over_time",
  "ts_of_min_over_time", "ts_of_first_over_time", "ts_of_last_over_time"]);
const DURATION = /^\d+(ms|s|m|h|d|w|y)(?:\d+(ms|s|m|h|d|w|y))*$/;

function parseMatchers(p: P, losses: Losses, lang: string): Expr[] {
  const matchers: Expr[] = [];
  p.expect("{");
  if (!p.is("}")) {
    do {
      const label = p.ident();
      const opTok = p.next().value;
      if (!["=", "!=", "=~", "!~"].includes(opTok))
        throw new Error(`${lang}: bad matcher operator "${opTok}"`);
      const val = p.next();
      if (val.kind !== "str") throw new Error(`${lang}: matcher value must be a string`);
      matchers.push(mapOf([["label", str(label)], ["op", str(opTok)], ["value", str(val.value)]]));
    } while (p.match(","));
  }
  p.expect("}");
  void losses;
  return matchers;
}
function parseDuration(p: P, lang: string): string {
  // 5m / 1h30m / 90s — lexer: num then ident pieces
  let out = "";
  while (p.peek().kind === "num") {
    out += p.next().value;
    const unit = p.peek();
    if (unit.kind === "ident" && /^(ms|s|m|h|d|w|y)/.test(unit.value)) {
      // unit may be glued to next number's unit chain already split by lexer
      out += unit.value;
      p.next();
      // continue if next is num (compound duration)
      if (p.peek().kind !== "num") break;
    } else break;
  }
  if (!DURATION.test(out)) throw new Error(`${lang}: bad duration "${out}"`);
  return out;
}

function promqlLift(source: string) {
  const losses = new Losses();
  const p = new P(lexQ(source, { lineComment: "#" }), losses, "promql");
  const expr = parseProm(p, losses, "promql");
  if (!p.eof()) throw new Error(`promql: trailing "${p.peek().value}"`);
  return { module: queryModule([queryCall([
    ["kind", str("metrics")], ["expr", expr]])]), losses };
}
function parseProm(p: P, losses: Losses, lang: string, minPrec = 0): Expr {
  let left: Expr;
  const t = p.peek();
  if (t.value === "-") { p.next(); left = { kind: "unary", op: "-", expr: parseProm(p, losses, lang, 9) }; }
  else if (t.value === "+") { p.next(); left = parseProm(p, losses, lang, 9); }
  else left = parsePromAtom(p, losses, lang);
  for (;;) {
    const tk = p.peek();
    const word = tk.kind === "ident" ? tk.value.toLowerCase() : "";
    let op: string | undefined, prec = 0;
    if (["and", "or", "unless"].includes(word)) { op = word; prec = 1; }
    else if (["==", "!=", "<", ">", "<=", ">="].includes(tk.value)) { op = tk.value; prec = 3; }
    else if (tk.value === "+" || tk.value === "-") { op = tk.value; prec = 4; }
    else if (tk.value === "*" || tk.value === "/" || tk.value === "%") { op = tk.value; prec = 5; }
    else if (tk.value === "^") { op = "**"; prec = 6; }
    else if (tk.value === "@") {
      p.next();
      losses.t2(`${lang}/at-modifier`, "@ timestamp modifier is native-only");
      parsePromAtom(p, losses, lang);
      continue;
    }
    if (!op || prec < minPrec) return left;
    p.next();
    // bool modifier / grouping on binary ops
    if (p.matchCI("bool")) losses.t1(`${lang}/bool-modifier`, "bool modifier dropped");
    if (p.isCI("on") || p.isCI("ignoring") || p.isCI("group_left") || p.isCI("group_right")) {
      losses.t2(`${lang}/vector-matching`, "on/ignoring/group_left vector matching is native-only");
      p.next();
      if (p.is("(")) p.skipBalanced("(", ")");
    }
    left = bin(op, left, parseProm(p, losses, lang, prec + 1));
  }
}
function parsePromAtom(p: P, losses: Losses, lang: string): Expr {
  const t = p.peek();
  if (t.kind === "num") { p.next(); return /[.eE]/.test(t.value)
    ? { kind: "float", value: parseFloat(t.value) } : intE(parseInt(t.value)); }
  if (t.kind === "str") { p.next(); return str(t.value); }
  if (t.value === "(") {
    p.next();
    const e = parseProm(p, losses, lang);
    p.expect(")");
    return promPostfix(p, losses, lang, e);
  }
  if (t.value === "{") {
    const matchers = parseMatchers(p, losses, lang);
    return promPostfix(p, losses, lang,
      callN("series", [mapOf([["matchers", arr(matchers)]])]));
  }
  if (t.kind === "ident") {
    const fn = t.value;
    const lower = fn.toLowerCase();
    if (PROM_AGG.has(lower)) {
      p.next();
      let by: string[] | undefined, without: string[] | undefined;
      const readLabels = () => {
        p.expect("(");
        const labels: string[] = [];
        if (!p.is(")")) { do { labels.push(p.ident()); } while (p.match(",")); }
        p.expect(")");
        return labels;
      };
      if (p.matchCI("by")) by = readLabels();
      else if (p.matchCI("without")) without = readLabels();
      p.expect("(");
      let param: Expr | undefined;
      const first = parseProm(p, losses, lang);
      let of = first;
      if (p.match(",")) { param = first; of = parseProm(p, losses, lang); }
      p.expect(")");
      if (p.matchCI("by")) by = readLabels();
      else if (p.matchCI("without")) without = readLabels();
      const entries: [string, Expr][] = [["fn", str(lower)], ["of", of]];
      if (by) entries.push(["by", arr(by.map(str))]);
      if (without) entries.push(["without", arr(without.map(str))]);
      if (param) entries.push(["param", param]);
      return promPostfix(p, losses, lang, callN("aggregate", [mapOf(entries)]));
    }
    if (p.peek(1).value === "(") {
      p.next(); p.next();
      const args: Expr[] = [];
      if (!p.is(")")) {
        do {
          // string / number / duration-ish args stay literal, else prom expr
          if (p.peek().kind === "str") args.push(str(p.next().value));
          else args.push(parseProm(p, losses, lang));
        } while (p.match(","));
      }
      p.expect(")");
      if (!PROM_FN.has(lower) && lang === "promql")
        losses.t1("promql/function", `unknown function ${fn} kept verbatim`);
      return promPostfix(p, losses, lang, callN(lower, args));
    }
    // metric selector
    p.next();
    const entries: [string, Expr][] = [["metric", str(fn)]];
    if (p.is("{")) entries.push(["matchers", arr(parseMatchers(p, losses, lang))]);
    return promPostfix(p, losses, lang, callN("series", [mapOf(entries)]));
  }
  throw new Error(`${lang}: unexpected "${t.value}" line ${t.line}`);
}
function promPostfix(p: P, losses: Losses, lang: string, e: Expr): Expr {
  for (;;) {
    if (p.match("[")) {
      const range = parseDuration(p, lang);
      let stepDur: string | undefined;
      if (p.match(":")) {
        losses.t2(`${lang}/subquery`, "subquery [range:step] is native-only");
        if (!p.is("]")) stepDur = parseDuration(p, lang);
      }
      p.expect("]");
      void stepDur;
      if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "series") {
        const m = e.args[0]!;
        if (m.kind === "map") m.entries.push({ key: str("range"), value: str(range) });
      } else {
        e = callN("rangeOf", [e, str(range)]);
        losses.t1(`${lang}/range`, "range on non-selector lowered to rangeOf()");
      }
      continue;
    }
    if (p.matchCI("offset")) {
      const neg = p.match("-");
      const dur = parseDuration(p, lang);
      if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "series") {
        const m = e.args[0]!;
        if (m.kind === "map")
          m.entries.push({ key: str("offset"), value: str((neg ? "-" : "") + dur) });
      } else losses.t2(`${lang}/offset`, "offset on non-selector is native-only");
      continue;
    }
    return e;
  }
}

function metricsExprStr(e: Expr, losses: Losses, lang: string): string {
  const self = (x: Expr) => metricsExprStr(x, losses, lang);
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "string": return `"${e.value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    case "bool": return e.value ? "1" : "0";
    case "null": losses.t1(`${lang}/null`, "null emitted as 0"); return "0";
    case "name":
      // bare name = metric selector
      return e.name;
    case "binary": {
      const op = e.op === "&&" ? "and" : e.op === "||" ? "or" : e.op === "**" ? "^" : e.op;
      return `(${self(e.left)} ${op} ${self(e.right)})`;
    }
    case "unary": return `(${e.op}${self(e.expr)})`;
    case "call": {
      const fn = e.callee.kind === "name" ? e.callee.name : "";
      if (fn === "series") {
        const m = e.args[0]!;
        const metric = get(m, "metric");
        const matchers = asArr(get(m, "matchers"));
        let out = metric ? asStr(metric) : "";
        if (lang === "logql" && metric) {
          // LogQL stream selector has no metric name; bridge via __name__
          losses.t1("logql/metric-name",
            "PromQL metric name bridged to __name__ matcher (Loki label semantics differ)");
          matchers.unshift(mapOf([["label", str("__name__")], ["op", str("=")],
            ["value", metric]]));
          out = "";
        }
        if (matchers.length || !metric)
          out += `{${matchers.map((mm) =>
            `${asStr(get(mm, "label"))}${asStr(get(mm, "op"), "=")}"${asStr(get(mm, "value")).replace(/"/g, '\\"')}"`)
            .join(", ")}}`;
        const range = get(m, "range");
        if (range) out += `[${asStr(range)}]`;
        const offset = get(m, "offset");
        if (offset) out += ` offset ${asStr(offset)}`;
        return out;
      }
      if (fn === "aggregate") {
        const m = e.args[0]!;
        const aggFn = asStr(get(m, "fn"), "sum");
        const by = asArr(get(m, "by")).map((x) => asStr(x));
        const without = asArr(get(m, "without")).map((x) => asStr(x));
        const param = get(m, "param");
        const of = get(m, "of")!;
        return `${aggFn}${by.length ? ` by (${by.join(", ")})` : ""} ` +
          `${without.length ? `without (${without.join(", ")}) ` : ""}` +
          `(${param ? `${self(param)}, ` : ""}${self(of)})`;
      }
      if (fn === "rangeOf") return `${self(e.args[0]!)}[${asStr(e.args[1])}]`;
      return `${fn}(${e.args.map(self).join(", ")})`;
    }
    case "member":
      losses.t2(`${lang}/member`, "member access has no metrics form");
      return "0";
    default:
      losses.t2(`${lang}/expr`, `${e.kind} expression has no metrics form`);
      return "0";
  }
}

// ---- LogQL -----------------------------------------------------------------
function logqlLift(source: string) {
  const losses = new Losses();
  const p = new P(lexQ(source, { lineComment: "#" }), losses, "logql");
  // metric query wraps a log query: sum(rate({..} |= "x" [5m]))
  // Detect: starts with ident( -> parse as prom-ish but selector is log pipeline.
  const stages: Expr[] = [];
  let expr: Expr;
  const parseLogSelector = (): Expr => {
    const matchers = parseMatchers(p, losses, "logql");
    const localStages: Expr[] = [];
    for (;;) {
      const t = p.peek();
      if (["|=", "!=", "|~", "!~"].includes(t.value)) {
        p.next();
        const v = p.next();
        if (v.kind !== "str") throw new Error("logql: line filter needs a string");
        localStages.push(mapOf([["op", str("lineFilter")], ["match", str(t.value)],
          ["value", str(v.value)]]));
        continue;
      }
      if (t.value === "|") {
        p.next();
        const stageName = p.ident();
        if (["json", "logfmt", "regexp", "pattern", "unpack", "decolorize"].includes(stageName)) {
          if (p.peek().kind === "str") p.next();
          localStages.push(mapOf([["op", str("parser")], ["name", str(stageName)]]));
        } else if (stageName === "line_format" || stageName === "label_format") {
          const v = p.next();
          localStages.push(mapOf([["op", str(stageName === "line_format" ? "lineFormat" : "labelFormat")],
            ["template", str(v.kind === "str" ? v.value : v.value)]]));
        } else if (stageName === "unwrap") {
          const label = p.ident();
          localStages.push(mapOf([["op", str("unwrap")], ["label", str(label)]]));
        } else if (stageName === "keep" || stageName === "drop") {
          const labels: string[] = [];
          do { labels.push(p.ident()); } while (p.match(","));
          localStages.push(mapOf([["op", str(stageName)], ["labels", arr(labels.map(str))]]));
        } else {
          // label filter: | level = "error" / | duration > 10s
          const save = p.pos;
          p.pos = save - 1; // back to stageName token
          const where = parseExpr(p, { eqSingle: true, wordOps: true });
          localStages.push(mapOf([["op", str("labelFilter")], ["where", where]]));
        }
        continue;
      }
      break;
    }
    stages.push(...localStages);
    const entries: [string, Expr][] = [["matchers", arr(matchers)]];
    return callN("series", [mapOf(entries)]);
  };
  // recursive descent reusing prom parser with a hook: simplest is to
  // pre-scan: if source (trimmed) starts with "{" it's a log query, else
  // metric query where selectors are log selectors.
  const trimmed = source.trim();
  if (trimmed.startsWith("{")) {
    expr = parseLogSelector();
    if (p.match("[")) {
      const range = parseDuration(p, "logql");
      p.expect("]");
      const m = (expr as Extract<Expr, { kind: "call" }>).args[0]!;
      if (m.kind === "map") m.entries.push({ key: str("range"), value: str(range) });
    }
  } else {
    expr = parseLogMetric(p, losses, parseLogSelector);
  }
  if (!p.eof()) throw new Error(`logql: trailing "${p.peek().value}"`);
  const entries: [string, Expr][] = [["kind", str("metrics")], ["expr", expr]];
  if (stages.length) entries.push(["stages", arr(stages)]);
  return { module: queryModule([queryCall(entries)]), losses };
}
function parseLogMetric(p: P, losses: Losses, parseLogSelector: () => Expr): Expr {
  // like parseProm but "{" starts a log selector and range follows pipeline
  const atom = (): Expr => {
    const t = p.peek();
    if (t.value === "{") {
      const sel = parseLogSelector();
      if (p.match("[")) {
        const range = parseDuration(p, "logql");
        p.expect("]");
        const m = (sel as Extract<Expr, { kind: "call" }>).args[0]!;
        if (m.kind === "map") m.entries.push({ key: str("range"), value: str(range) });
      }
      return sel;
    }
    if (t.kind === "num") { p.next(); return intE(parseInt(t.value)); }
    if (t.value === "(") { p.next(); const e = expr(); p.expect(")"); return e; }
    if (t.kind === "ident") {
      const fn = t.value.toLowerCase();
      p.next();
      let by: string[] | undefined, without: string[] | undefined;
      const readLabels = () => {
        p.expect("(");
        const labels: string[] = [];
        if (!p.is(")")) { do { labels.push(p.ident()); } while (p.match(",")); }
        p.expect(")");
        return labels;
      };
      if (PROM_AGG.has(fn)) {
        if (p.matchCI("by")) by = readLabels();
        else if (p.matchCI("without")) without = readLabels();
        p.expect("(");
        const first = expr();
        let of = first, param: Expr | undefined;
        if (p.match(",")) { param = first; of = expr(); }
        p.expect(")");
        if (p.matchCI("by")) by = readLabels();
        else if (p.matchCI("without")) without = readLabels();
        const entries: [string, Expr][] = [["fn", str(fn)], ["of", of]];
        if (by) entries.push(["by", arr(by.map(str))]);
        if (without) entries.push(["without", arr(without.map(str))]);
        if (param) entries.push(["param", param]);
        return callN("aggregate", [mapOf(entries)]);
      }
      p.expect("(");
      const args: Expr[] = [];
      if (!p.is(")")) { do { args.push(expr()); } while (p.match(",")); }
      p.expect(")");
      return callN(fn, args);
    }
    throw new Error(`logql: unexpected "${t.value}"`);
  };
  const expr = (minPrec = 0): Expr => {
    let left: Expr;
    if (p.match("-")) left = { kind: "unary", op: "-", expr: expr(9) };
    else left = atom();
    for (;;) {
      const tk = p.peek();
      const word = tk.kind === "ident" ? tk.value.toLowerCase() : "";
      let op: string | undefined, prec = 0;
      if (["and", "or", "unless"].includes(word)) { op = word; prec = 1; }
      else if (["==", "!=", "<", ">", "<=", ">="].includes(tk.value)) { op = tk.value; prec = 3; }
      else if (tk.value === "+" || tk.value === "-") { op = tk.value; prec = 4; }
      else if (tk.value === "*" || tk.value === "/" || tk.value === "%") { op = tk.value; prec = 5; }
      if (!op || prec < minPrec) return left;
      p.next();
      left = bin(op, left, expr(prec + 1));
    }
  };
  void losses;
  return expr();
}

function metricsEmit(q: Expr, losses: Losses, lang: "promql" | "logql"): string {
  if (qKind(q) !== "metrics") {
    losses.t2(`${lang}/query-kind`, `${qKind(q)} query has no ${lang} form`);
    return "";
  }
  const m = qMap(q);
  const stages = asArr(get(m, "stages"));
  if (lang === "promql" && stages.length)
    losses.t2("promql/log-stages", "LogQL pipeline stages have no PromQL form");
  let out = metricsExprStr(get(m, "expr")!, losses, lang);
  if (lang === "logql" && stages.length) {
    // stages belong after the selector, before any range: rebuild when the
    // expr is a bare selector; inside rate(...) the range already printed
    // after the selector — insert stages before the trailing [range].
    const stageStr = stages.map((s) => {
      switch (asStr(get(s, "op"))) {
        case "lineFilter": return `${asStr(get(s, "match"))} "${asStr(get(s, "value")).replace(/"/g, '\\"')}"`;
        case "parser": return `| ${asStr(get(s, "name"))}`;
        case "labelFilter":
          return `| ${exprStr(get(s, "where")!, losses, lang, { eq: "=", quote: '"' })}`;
        case "lineFormat": return `| line_format "${asStr(get(s, "template")).replace(/"/g, '\\"')}"`;
        case "labelFormat": return `| label_format "${asStr(get(s, "template")).replace(/"/g, '\\"')}"`;
        case "unwrap": return `| unwrap ${asStr(get(s, "label"))}`;
        case "keep": case "drop":
          return `| ${asStr(get(s, "op"))} ${asArr(get(s, "labels")).map((x) => asStr(x)).join(", ")}`;
        default:
          losses.t2(`logql/stage-${asStr(get(s, "op"))}`, "unknown LogQL stage");
          return "";
      }
    }).filter(Boolean).join(" ");
    const rangeMatch = /^(.*?)(\[[^\]]+\])(\s*\)*)$/.exec(out);
    if (rangeMatch && out.includes("{"))
      out = `${rangeMatch[1]} ${stageStr} ${rangeMatch[2]}${rangeMatch[3]}`;
    else out = `${out} ${stageStr}`;
  }
  return out;
}

// ===========================================================================
// Pipeline family: KQL / Flux
// query({kind:"pipeline", source:{table?|bucket?}, stages:[
//   {op:"where",where} {op:"project",columns:[{expr,alias?}]}
//   {op:"extend",assignments:[{name,expr}]} {op:"summarize",aggregates,by}
//   {op:"sort",by:[expr|desc]} {op:"take",n} {op:"count"} {op:"distinct",columns}
//   {op:"join",table,on,kind?} {op:"range",start,stop?}
//   {op:"aggregateWindow",every,fn} {op:"group",columns} {op:"keep",columns}
//   {op:"drop",columns} {op:"rename",columns:{old:new}} {op:"limit",n} ]})
// ===========================================================================
const KQL_STOP = ["WHERE", "PROJECT", "EXTEND", "SUMMARIZE", "SORT", "ORDER",
  "TAKE", "LIMIT", "COUNT", "DISTINCT", "JOIN", "BY", "ON", "ASC", "DESC",
  "KIND", "EVALUATE", "PARSE", "MV", "TOP", "UNION", "RENDER", "SEARCH"];

function kqlLift(source: string) {
  const losses = new Losses();
  source = mapOutsideStrings(source, (c) =>
    c.replace(/\bago\((\d+(?:ms|s|m|h|d))\)/g, 'ago("$1")'));
  const p = new P(lexQ(source, { lineComment: "//" }), losses, "kql");
  // let statements / tabular functions are native-only
  if (p.isCI("let")) {
    losses.t2("kql/let", "let statements are native-only in this subset");
    while (!p.eof() && !p.is(";")) p.next();
    p.match(";");
  }
  const table = p.ident();
  const stages: Expr[] = [];
  const colList = (): Expr[] => {
    const cols: Expr[] = [];
    do {
      // name = expr | expr | name
      if (p.peek().kind === "ident" && p.peek(1).value === "=") {
        const alias = p.next().value;
        p.next();
        cols.push(retItem(parseExpr(p, { eqSingle: true, wordOps: true, stop: KQL_STOP }), alias));
      } else {
        cols.push(retItem(parseExpr(p, { eqSingle: true, wordOps: true, stop: KQL_STOP })));
      }
    } while (p.match(","));
    return cols;
  };
  while (p.match("|")) {
    const op = p.ident().toLowerCase();
    switch (op) {
      case "where":
        stages.push(mapOf([["op", str("where")],
          ["where", parseExpr(p, { eqSingle: true, wordOps: true, stop: KQL_STOP })]]));
        break;
      case "project": case "project-away": case "project-keep": case "project-rename": {
        if (op !== "project") {
          losses.t2(`kql/${op}`, `${op} is native-only in this subset`);
          colList();
          break;
        }
        stages.push(mapOf([["op", str("project")], ["columns", arr(colList())]]));
        break;
      }
      case "extend": {
        const assignments: Expr[] = [];
        do {
          const n = p.ident();
          p.expect("=");
          assignments.push(mapOf([["name", str(n)],
            ["expr", parseExpr(p, { eqSingle: true, wordOps: true, stop: KQL_STOP })]]));
        } while (p.match(","));
        stages.push(mapOf([["op", str("extend")], ["assignments", arr(assignments)]]));
        break;
      }
      case "summarize": {
        const aggregates = colList();
        let by: Expr[] = [];
        if (p.matchCI("by")) by = colList();
        stages.push(mapOf([["op", str("summarize")],
          ["aggregates", arr(aggregates)], ["by", arr(by)]]));
        break;
      }
      case "sort": case "order": {
        p.expect("by");
        const by: Expr[] = [];
        do {
          const e = parseExpr(p, { eqSingle: true, wordOps: true, stop: KQL_STOP });
          if (p.matchCI("desc")) by.push(callN("desc", [e]));
          else { p.matchCI("asc"); by.push(e); }
          if (p.matchCI("nulls")) { p.next(); losses.t1("kql/nulls-order", "nulls ordering dropped"); }
        } while (p.match(","));
        stages.push(mapOf([["op", str("sort")], ["by", arr(by)]]));
        break;
      }
      case "take": case "limit":
        stages.push(mapOf([["op", str("take")], ["n", parseExpr(p, {})]]));
        break;
      case "top": {
        const n = parseExpr(p, {});
        p.expect("by");
        const by = parseExpr(p, { eqSingle: true, wordOps: true, stop: KQL_STOP });
        const desc = p.matchCI("desc");
        stages.push(mapOf([["op", str("sort")],
          ["by", arr([desc ? callN("desc", [by]) : by])]]));
        stages.push(mapOf([["op", str("take")], ["n", n]]));
        losses.t1("kql/top", "top lowered to sort + take");
        break;
      }
      case "count":
        stages.push(mapOf([["op", str("count")]]));
        break;
      case "distinct":
        stages.push(mapOf([["op", str("distinct")], ["columns", arr(colList())]]));
        break;
      case "join": {
        let kind: string | undefined;
        if (p.matchCI("kind")) { p.expect("="); kind = p.ident(); }
        p.expect("(");
        const joinTable = p.ident();
        // nested pipeline inside join: native-only beyond bare table
        if (p.is("|")) {
          losses.t2("kql/join-pipeline", "join sub-pipeline is native-only");
          let depth = 1;
          while (!p.eof() && depth > 0) {
            const v = p.next().value;
            if (v === "(") depth++;
            if (v === ")") depth--;
          }
        } else p.expect(")");
        p.expect("on");
        const on: Expr[] = [];
        do {
          if (p.match("$")) { p.expect("left"); p.expect("."); on.push(name(p.ident())); }
          else on.push(parseExpr(p, { eqSingle: true, wordOps: true, stop: KQL_STOP }));
          if (p.isCI("eq")) { /* $left.x == $right.y handled by expr */ }
        } while (p.match(","));
        const entries: [string, Expr][] = [["op", str("join")],
          ["table", str(joinTable)], ["on", arr(on)]];
        if (kind) entries.push(["kind", str(kind)]);
        stages.push(mapOf(entries));
        break;
      }
      case "union": {
        losses.t2("kql/union", "union is native-only in this subset");
        while (!p.eof() && !p.is("|")) p.next();
        break;
      }
      default: {
        losses.t2(`kql/${op}`, `${op} operator is native-only in this subset`);
        // skip to next pipe at depth 0
        let depth = 0;
        while (!p.eof()) {
          const v = p.peek().value;
          if (depth === 0 && v === "|") break;
          if ("([{".includes(v)) depth++;
          if (")]}".includes(v)) depth--;
          p.next();
        }
      }
    }
  }
  if (!p.eof() && !p.is(";"))
    throw new Error(`kql: trailing "${p.peek().value}" line ${p.peek().line}`);
  return { module: queryModule([queryCall([
    ["kind", str("pipeline")],
    ["source", mapOf([["table", str(table)]])],
    ["stages", arr(stages)]])]), losses };
}

function fluxLift(source: string) {
  const losses = new Losses();
  const p = new P(lexQ(source, { lineComment: "//" }), losses, "flux");
  // imports / option / variable assignments are native-only
  while (p.isCI("import") || p.isCI("option")) {
    losses.t2("flux/prolog", "import/option statements are native-only");
    while (!p.eof() && p.peek().line === p.toks[p.pos]!.line) p.next();
  }
  let sourceMap: Expr = mapOf([]);
  const stages: Expr[] = [];
  const namedArgs = (): Map<string, Expr> => {
    const args = new Map<string, Expr>();
    p.expect("(");
    if (!p.is(")")) {
      do {
        if (p.peek().kind === "ident" && p.peek(1).value === ":") {
          const k = p.next().value;
          p.next();
          args.set(k, parseFluxValue(p, losses));
        } else args.set("_", parseFluxValue(p, losses));
      } while (p.match(","));
    }
    p.expect(")");
    return args;
  };
  // first call must be from(bucket: ...)
  const first = p.ident();
  if (first !== "from") {
    losses.t2("flux/source", `pipeline must start with from(bucket:), got ${first}()`);
    if (p.is("(")) p.skipBalanced("(", ")");
  } else {
    const args = namedArgs();
    const bucket = args.get("bucket");
    sourceMap = mapOf([["bucket", bucket ?? str("")]]);
  }
  const FLUX_T2 = new Set(["map", "reduce", "pivot", "join", "union", "window",
    "elapsed", "derivative", "increase", "difference", "fill", "stateDuration",
    "monitor", "exists", "findColumn", "findRecord", "getRecord", "tableFind"]);
  while (p.match("|>")) {
    const fn = p.ident();
    if (FLUX_T2.has(fn)) {
      losses.t2(`flux/${fn}`, `${fn}() is native-only in this subset`);
      if (p.is("(")) p.skipBalanced("(", ")");
      continue;
    }
    const args = namedArgs();
    switch (fn) {
      case "range": {
        const entries: [string, Expr][] = [["op", str("range")]];
        if (args.has("start")) entries.push(["start", args.get("start")!]);
        if (args.has("stop")) entries.push(["stop", args.get("stop")!]);
        stages.push(mapOf(entries));
        break;
      }
      case "filter": {
        const fnArg = args.get("fn");
        // lambda (r) => expr, r.field -> field
        const where = fnArg ? unqualifyRow(fnArg) : boolE(true);
        stages.push(mapOf([["op", str("where")], ["where", where]]));
        break;
      }
      case "aggregateWindow": {
        const entries: [string, Expr][] = [["op", str("aggregateWindow")]];
        if (args.has("every")) entries.push(["every", args.get("every")!]);
        if (args.has("fn")) entries.push(["fn", args.get("fn")!]);
        if (args.has("createEmpty")) losses.t1("flux/create-empty", "createEmpty dropped");
        stages.push(mapOf(entries));
        break;
      }
      case "group": {
        const cols = args.get("columns");
        stages.push(mapOf([["op", str("group")],
          ["columns", cols?.kind === "array" ? cols : arr([])]]));
        break;
      }
      case "sort": {
        const cols = args.get("columns");
        const desc = args.get("desc");
        const by = asArr(cols).map((c) => {
          const n = name(asStr(c));
          return desc?.kind === "bool" && desc.value ? callN("desc", [n]) : n;
        });
        stages.push(mapOf([["op", str("sort")], ["by", arr(by)]]));
        break;
      }
      case "limit":
        stages.push(mapOf([["op", str("take")], ["n", args.get("n") ?? intE(0)]]));
        break;
      case "keep": case "drop": {
        const cols = args.get("columns");
        stages.push(mapOf([["op", str(fn)],
          ["columns", cols?.kind === "array" ? cols : arr([])]]));
        break;
      }
      case "rename": {
        const cols = args.get("columns");
        stages.push(mapOf([["op", str("rename")], ["columns", cols ?? mapOf([])]]));
        break;
      }
      case "mean": case "sum": case "count": case "min": case "max": case "median":
      case "first": case "last": case "spread": case "stddev": {
        const entries: [string, Expr][] = [["op", str("summarize")],
          ["aggregates", arr([retItem(callN(fn === "mean" ? "avg" : fn, [name("_value")]), "_value")])],
          ["by", arr([])]];
        stages.push(mapOf(entries));
        losses.t1("flux/aggregate-fn", `${fn}() lowered to summarize over _value`);
        break;
      }
      case "yield":
        losses.t1("flux/yield", "yield() dropped (result naming not modelled)");
        break;
      case "map": case "reduce": case "pivot": case "join": case "union":
      case "window": case "elapsed": case "derivative": case "increase":
      case "difference": case "fill": case "stateDuration": case "monitor":
        losses.t2(`flux/${fn}`, `${fn}() is native-only in this subset`);
        break;
      default:
        losses.t2(`flux/${fn}`, `${fn}() is native-only in this subset`);
    }
  }
  if (!p.eof()) throw new Error(`flux: trailing "${p.peek().value}" line ${p.peek().line}`);
  return { module: queryModule([queryCall([
    ["kind", str("pipeline")], ["source", sourceMap], ["stages", arr(stages)]])]), losses };
}
function parseFluxValue(p: P, losses: Losses): Expr {
  const t = p.peek();
  // lambda: (r) => expr | r => expr
  if (t.value === "(" && p.peek(1).kind === "ident" && p.peek(2).value === ")" &&
      p.peek(3).value === "=>") {
    p.next();
    const param = p.next().value;
    p.next(); p.next();
    const body = parseExpr(p, { eqSingle: false, wordOps: true, stop: [] });
    return { kind: "lambda", params: [{ name: param }], body };
  }
  if (t.kind === "ident" && p.peek(1).value === "=>") {
    const param = p.next().value;
    p.next();
    const body = parseExpr(p, { eqSingle: false, wordOps: true });
    return { kind: "lambda", params: [{ name: param }], body };
  }
  // duration literal: -5m, 1h, 30s (also bare fn name mean/sum)
  if (t.value === "-" && p.peek(1).kind === "num") {
    p.next();
    return str(`-${parseDuration(p, "flux")}`);
  }
  if (t.kind === "num" && p.peek(1).kind === "ident" &&
      /^(ms|s|m|h|d|w|y)$/.test(p.peek(1).value))
    return str(parseDuration(p, "flux"));
  if (t.kind === "ident" && !["true", "false"].includes(t.value) &&
      (p.peek(1).value === "," || p.peek(1).value === ")")) {
    p.next();
    return str(t.value); // bare function name, e.g. fn: mean
  }
  if (t.value === "[") {
    p.next();
    const items: Expr[] = [];
    if (!p.is("]")) { do { items.push(parseFluxValue(p, losses)); } while (p.match(",")); }
    p.expect("]");
    return arr(items);
  }
  if (t.value === "{") {
    p.next();
    const entries: [string, Expr][] = [];
    if (!p.is("}")) {
      do {
        const k = p.next();
        p.expect(":");
        entries.push([k.kind === "str" ? k.value : k.value, parseFluxValue(p, losses)]);
      } while (p.match(","));
    }
    p.expect("}");
    return mapOf(entries);
  }
  return parseExpr(p, { eqSingle: false, wordOps: true });
}
function unqualifyRow(e: Expr): Expr {
  // lambda body: r.field -> field, r._value stays _value
  const body = e.kind === "lambda"
    ? (Array.isArray(e.body) ? boolE(true) : e.body) : e;
  const param = e.kind === "lambda" ? e.params[0]?.name ?? "r" : "r";
  const walk = (x: Expr): Expr => {
    if (x.kind === "member" && x.object.kind === "name" && x.object.name === param)
      return name(x.name);
    if (x.kind === "binary") return bin(x.op, walk(x.left), walk(x.right));
    if (x.kind === "unary") return { kind: "unary", op: x.op, expr: walk(x.expr) };
    if (x.kind === "call") return call(x.callee, x.args.map(walk));
    if (x.kind === "index") return { kind: "index", object: walk(x.object), index: walk(x.index) };
    return x;
  };
  return walk(body);
}
function qualifyRow(e: Expr): Expr {
  const walk = (x: Expr): Expr => {
    if (x.kind === "name") return member(name("r"), x.name);
    if (x.kind === "binary") return bin(x.op, walk(x.left), walk(x.right));
    if (x.kind === "unary") return { kind: "unary", op: x.op, expr: walk(x.expr) };
    if (x.kind === "call") return call(x.callee, x.args.map(walk));
    if (x.kind === "index") return { kind: "index", object: walk(x.object), index: walk(x.index) };
    if (x.kind === "member") return x;
    return x;
  };
  return walk(e);
}

/** pipeline -> select bridge (KQL/Flux to SQL-family), T1 */
function pipelineToSelect(q: Expr, losses: Losses, lang: string): Expr {
  const m = qMap(q);
  const source = get(m, "source");
  const table = asStr(get(source, "table") ?? get(source, "bucket"), "table");
  losses.t1(`${lang}/to-select`, "pipeline bridged to relational select");
  const entries: [string, Expr][] = [["columns", arr([str("*")])], ["from", str(table)]];
  let where: Expr | undefined;
  for (const s of asArr(get(m, "stages"))) {
    switch (asStr(get(s, "op"))) {
      case "where": {
        const w = get(s, "where")!;
        where = where ? bin("&&", where, w) : w;
        break;
      }
      case "project": case "distinct": {
        const cols = asArr(get(s, "columns")).map((c) => {
          const e = get(c, "expr")!;
          const alias = get(c, "alias");
          return alias ? mapOf([[asStr(alias), e]]) : e;
        });
        entries[0] = ["columns", arr(cols)];
        if (asStr(get(s, "op")) === "distinct") entries.push(["distinct", boolE(true)]);
        break;
      }
      case "summarize": {
        const aggs = asArr(get(s, "aggregates")).map((c) => {
          const e = get(c, "expr")!;
          const alias = get(c, "alias");
          return alias ? mapOf([[asStr(alias), e]]) : e;
        });
        const by = asArr(get(s, "by")).map((c) => get(c, "expr") ?? c);
        entries[0] = ["columns", arr([...by, ...aggs])];
        if (by.length) entries.push(["groupBy", arr(by)]);
        break;
      }
      case "sort":
        entries.push(["orderBy", arr(asArr(get(s, "by")))]);
        break;
      case "take":
        entries.push(["limit", get(s, "n") ?? intE(0)]);
        break;
      case "count":
        entries[0] = ["columns", arr([callN("count", [str("*")])])];
        break;
      case "join": {
        const on = asArr(get(s, "on"));
        const joinEntries: [string, Expr][] = [["table", str(asStr(get(s, "table")))]];
        if (on.length === 1 && on[0]!.kind === "name")
          joinEntries.push(["on", bin("==",
            member(name(table), on[0]!.name),
            member(name(asStr(get(s, "table"))), on[0]!.name))]);
        entries.push(["joins", arr([mapOf(joinEntries)])]);
        break;
      }
      case "range":
        losses.t1(`${lang}/range-to-select`, "time range dropped in select bridge; add WHERE on time column");
        break;
      default:
        losses.t2(`${lang}/stage-to-select`,
          `${asStr(get(s, "op"))} stage has no select bridge`);
    }
  }
  if (where) entries.splice(2, 0, ["where", where]);
  return callN("select", [mapOf(entries)]);
}
/** select -> pipeline bridge */
function selectToPipeline(q: Expr, losses: Losses, lang: string): Expr {
  const m = qMap(q);
  losses.t1(`${lang}/from-select`, "relational select bridged to pipeline");
  const stages: Expr[] = [];
  const where = get(m, "where");
  if (where) stages.push(mapOf([["op", str("where")], ["where", where]]));
  const joins = asArr(get(m, "joins"));
  for (const j of joins) {
    losses.t2(`${lang}/join`, "relational JOIN has no pipeline bridge here");
    void j;
  }
  const groupBy = asArr(get(m, "groupBy"));
  const cols = asArr(get(m, "columns"));
  if (groupBy.length || cols.some((c) => c.kind === "call")) {
    const aggs = cols.filter((c) => !(c.kind === "name" &&
      groupBy.some((g) => g.kind === "name" && g.name === (c as { name: string }).name)))
      .map((c) => c.kind === "map" && c.entries.length === 1
        ? retItem(c.entries[0]!.value,
            c.entries[0]!.key.kind === "string" ? (c.entries[0]!.key as { value: string }).value : undefined)
        : retItem(c));
    stages.push(mapOf([["op", str("summarize")], ["aggregates", arr(aggs)],
      ["by", arr(groupBy.map((g) => retItem(g)))]]));
  } else if (cols.length && !(cols.length === 1 && cols[0]!.kind === "string")) {
    stages.push(mapOf([["op", str("project")],
      ["columns", arr(cols.map((c) => c.kind === "map" && c.entries.length === 1
        ? retItem(c.entries[0]!.value,
            c.entries[0]!.key.kind === "string" ? (c.entries[0]!.key as { value: string }).value : undefined)
        : retItem(c)))]]));
  }
  const orderBy = asArr(get(m, "orderBy"));
  if (orderBy.length) stages.push(mapOf([["op", str("sort")], ["by", arr(orderBy)]]));
  const limit = get(m, "limit");
  if (limit) stages.push(mapOf([["op", str("take")], ["n", limit]]));
  const table = asStr(get(m, "from"), "table");
  return queryCall([["kind", str("pipeline")],
    ["source", mapOf([[lang === "flux" ? "bucket" : "table", str(table)]])],
    ["stages", arr(stages)]]);
}

function pipelineEmit(q: Expr, losses: Losses, lang: "kql" | "flux"): string {
  if (qKind(q) === "relational") q = selectToPipeline(q, losses, lang);
  if (qKind(q) !== "pipeline") {
    losses.t2(`${lang}/query-kind`, `${qKind(q)} query has no ${lang} pipeline form`);
    return "";
  }
  const m = qMap(q);
  const source = get(m, "source");
  const stages = asArr(get(m, "stages"));
  if (lang === "kql") {
    const style: ExprStyle = { eq: "==", and: "and", or: "or", not: "not ", quote: '"' };
    const table = asStr(get(source, "table") ?? get(source, "bucket"), "Table");
    if (get(source, "bucket"))
      losses.t1("kql/bucket-source", "Flux bucket emitted as KQL table name");
    const lines = [table];
    const colStr = (c: Expr) => {
      const e = get(c, "expr") ?? c;
      const alias = get(c, "alias");
      return alias ? `${asStr(alias)} = ${exprStr(e, losses, lang, style)}`
        : exprStr(e, losses, lang, style);
    };
    for (const s of stages) {
      switch (asStr(get(s, "op"))) {
        case "where":
          lines.push(`| where ${exprStr(get(s, "where")!, losses, lang, style)}`);
          break;
        case "project":
          lines.push(`| project ${asArr(get(s, "columns")).map(colStr).join(", ")}`);
          break;
        case "extend":
          lines.push(`| extend ${asArr(get(s, "assignments")).map((a) =>
            `${asStr(get(a, "name"))} = ${exprStr(get(a, "expr")!, losses, lang, style)}`).join(", ")}`);
          break;
        case "summarize": {
          const by = asArr(get(s, "by"));
          lines.push(`| summarize ${asArr(get(s, "aggregates")).map(colStr).join(", ")}` +
            (by.length ? ` by ${by.map(colStr).join(", ")}` : ""));
          break;
        }
        case "sort":
          lines.push(`| sort by ${asArr(get(s, "by")).map((e) =>
            e.kind === "call" && e.callee.kind === "name" && e.callee.name === "desc"
              ? `${exprStr(e.args[0]!, losses, lang, style)} desc`
              : exprStr(e, losses, lang, style)).join(", ")}`);
          break;
        case "take":
          lines.push(`| take ${exprStr(get(s, "n") ?? intE(0), losses, lang, style)}`);
          break;
        case "count": lines.push("| count"); break;
        case "distinct":
          lines.push(`| distinct ${asArr(get(s, "columns")).map(colStr).join(", ")}`);
          break;
        case "join": {
          const kind = get(s, "kind");
          const on = asArr(get(s, "on")).map((e) => exprStr(e, losses, lang, style)).join(", ");
          lines.push(`| join${kind ? ` kind=${asStr(kind)}` : ""} (${asStr(get(s, "table"))}) on ${on}`);
          break;
        }
        case "range":
          losses.t1("kql/range", "Flux range() emitted as where on Timestamp; adjust column");
          lines.push(`| where Timestamp > ago(${asStr(get(s, "start"), "1h").replace(/^-/, "")})`);
          break;
        case "aggregateWindow":
          losses.t2("kql/aggregate-window", "aggregateWindow has no direct KQL form (use summarize by bin())");
          break;
        case "group":
          losses.t1("kql/group", "Flux group() dropped; KQL grouping lives in summarize by");
          break;
        case "keep":
          lines.push(`| project ${asArr(get(s, "columns")).map((c) => asStr(c)).join(", ")}`);
          break;
        case "drop":
          lines.push(`| project-away ${asArr(get(s, "columns")).map((c) => asStr(c)).join(", ")}`);
          break;
        case "rename": {
          const cols = get(s, "columns");
          const parts = cols?.kind === "map" ? cols.entries.map(({ key, value }) =>
            `${asStr(value)} = ${key.kind === "string" ? key.value : "?"}`) : [];
          lines.push(`| project-rename ${parts.join(", ")}`);
          break;
        }
        default:
          losses.t2(`kql/stage-${asStr(get(s, "op"))}`, "unknown pipeline stage");
      }
    }
    return lines.join("\n").replace(/\bago\("(\d+(?:ms|s|m|h|d))"\)/g, "ago($1)");
  }
  // flux
  const style: ExprStyle = { eq: "==", and: "and", or: "or", not: "not ", quote: '"' };
  const bucket = asStr(get(source, "bucket") ?? get(source, "table"), "bucket");
  if (get(source, "table"))
    losses.t1("flux/table-source", "KQL table emitted as Flux bucket name");
  const lines = [`from(bucket: "${bucket}")`];
  for (const s of stages) {
    switch (asStr(get(s, "op"))) {
      case "range": {
        const start = get(s, "start"), stop = get(s, "stop");
        lines.push(`  |> range(start: ${start ? asStr(start) : "-1h"}` +
          `${stop ? `, stop: ${asStr(stop)}` : ""})`);
        break;
      }
      case "where":
        lines.push(`  |> filter(fn: (r) => ${exprStr(qualifyRow(get(s, "where")!), losses, lang, style)})`);
        break;
      case "aggregateWindow": {
        const every = get(s, "every"), fn = get(s, "fn");
        lines.push(`  |> aggregateWindow(every: ${every ? asStr(every) : "5m"}, fn: ${fn ? asStr(fn) : "mean"})`);
        break;
      }
      case "group":
        lines.push(`  |> group(columns: [${asArr(get(s, "columns")).map((c) => `"${asStr(c)}"`).join(", ")}])`);
        break;
      case "sort": {
        const by = asArr(get(s, "by"));
        const desc = by.some((e) => e.kind === "call" &&
          e.callee.kind === "name" && e.callee.name === "desc");
        const cols = by.map((e) => {
          const inner = e.kind === "call" && e.callee.kind === "name" &&
            e.callee.name === "desc" ? e.args[0]! : e;
          return inner.kind === "name" ? inner.name : exprStr(inner, losses, lang, style);
        });
        lines.push(`  |> sort(columns: [${cols.map((c) => `"${c}"`).join(", ")}]${desc ? ", desc: true" : ""})`);
        break;
      }
      case "take":
        lines.push(`  |> limit(n: ${exprStr(get(s, "n") ?? intE(0), losses, lang, style)})`);
        break;
      case "keep": case "drop":
        lines.push(`  |> ${asStr(get(s, "op"))}(columns: [${asArr(get(s, "columns")).map((c) => `"${asStr(c)}"`).join(", ")}])`);
        break;
      case "rename": {
        const cols = get(s, "columns");
        const parts = cols?.kind === "map" ? cols.entries.map(({ key, value }) =>
          `${key.kind === "string" ? key.value : "?"}: "${asStr(value)}"`) : [];
        lines.push(`  |> rename(columns: {${parts.join(", ")}})`);
        break;
      }
      case "project": {
        const cols = asArr(get(s, "columns"));
        if (cols.every((c) => (get(c, "expr") ?? c).kind === "name" && !get(c, "alias")))
          lines.push(`  |> keep(columns: [${cols.map((c) => `"${(get(c, "expr") as { name: string }).name}"`).join(", ")}])`);
        else losses.t2("flux/project", "computed project columns need map(), native-only here");
        break;
      }
      case "summarize": {
        const aggs = asArr(get(s, "aggregates"));
        const by = asArr(get(s, "by"));
        if (by.length)
          lines.push(`  |> group(columns: [${by.map((c) => {
            const e = get(c, "expr") ?? c;
            return `"${e.kind === "name" ? e.name : exprStr(e, losses, lang, style)}"`;
          }).join(", ")}])`);
        for (const a of aggs) {
          const e = get(a, "expr") ?? a;
          if (e.kind === "call" && e.callee.kind === "name") {
            const fn = e.callee.name === "avg" ? "mean" : e.callee.name;
            lines.push(`  |> ${fn}()`);
            losses.t1("flux/summarize", "summarize aggregate emitted as Flux aggregate fn over _value");
          } else losses.t2("flux/summarize", "aggregate expression has no Flux fn form here");
        }
        break;
      }
      case "count":
        lines.push("  |> count()");
        break;
      case "distinct":
        lines.push(`  |> unique(column: "${(() => {
          const c = asArr(get(s, "columns"))[0];
          const e = c ? get(c, "expr") ?? c : undefined;
          return e?.kind === "name" ? e.name : "_value";
        })()}")`);
        losses.t1("flux/distinct", "distinct emitted as unique() on first column");
        break;
      case "extend":
        losses.t2("flux/extend", "extend needs map(), native-only here");
        break;
      case "join":
        losses.t2("flux/join", "join needs join() with tables record, native-only here");
        break;
      default:
        losses.t2(`flux/stage-${asStr(get(s, "op"))}`, "unknown pipeline stage");
    }
  }
  return lines.join("\n");
}

// ===========================================================================
// Lucene query syntax
// query({kind:"search", expr}) with term(field,value) / phrase / range /
// wildcard / fuzzy / boost / must / mustNot calls + &&/||/!.
// ===========================================================================
function luceneLift(source: string) {
  const losses = new Losses();
  const p = new P(lexQ(source), losses, "lucene");
  let defaultOrNoted = false;
  const parseOr = (): Expr => {
    let left = parseAnd();
    for (;;) {
      if (p.matchCI("OR")) { left = bin("||", left, parseAnd()); continue; }
      // adjacency = default OR
      const t = p.peek();
      if (!p.eof() && t.value !== ")" && t.value !== "]" && t.value !== "}") {
        if (!defaultOrNoted) {
          losses.t1("lucene/default-or", "adjacent clauses joined with default OR");
          defaultOrNoted = true;
        }
        left = bin("||", left, parseAnd());
        continue;
      }
      return left;
    }
  };
  const parseAnd = (): Expr => {
    let left = parseUnary();
    while (p.matchCI("AND")) left = bin("&&", left, parseUnary());
    return left;
  };
  const parseUnary = (): Expr => {
    if (p.matchCI("NOT") || p.match("!"))
      return { kind: "unary", op: "!", expr: parseUnary() };
    if (p.match("+")) return callN("must", [parseUnary()]);
    if (p.match("-")) return callN("mustNot", [parseUnary()]);
    return parseClause();
  };
  const parseClause = (): Expr => {
    let field = "";
    // field: value | field:(group) | field:[range]
    if (p.peek().kind === "ident" && p.peek(1).value === ":") {
      field = p.next().value;
      p.next();
    }
    let e: Expr;
    const t = p.peek();
    if (t.value === "(") {
      p.next();
      e = parseOr();
      p.expect(")");
      if (field) e = callN("fieldGroup", [str(field), e]);
    } else if (t.value === "[" || t.value === "{") {
      const inclusive = t.value === "[";
      p.next();
      const lo = p.next().value;
      if (!p.matchCI("TO")) throw new Error("lucene: range needs TO");
      const hi = p.next().value;
      p.next(); // ] or }
      e = callN("range", [str(field), str(lo), str(hi), boolE(inclusive)]);
    } else if (t.kind === "str") {
      p.next();
      e = callN("phrase", [str(field), str(t.value)]);
      if (p.match("~")) {
        const slop = p.next().value;
        e = callN("fuzzy", [e, intE(parseInt(slop) || 0)]);
      }
    } else if (t.kind === "ident" || t.kind === "num" || t.value === "*") {
      let termText = p.next().value;
      let wild = termText.includes("*") || termText.includes("?");
      while (p.is("*") || p.is("?")) { termText += p.next().value; wild = true; }
      if (p.peek().kind === "ident" && wild) termText += p.next().value;
      e = callN(wild ? "wildcard" : "term", [str(field), str(termText)]);
      if (p.match("~")) {
        const d = p.peek().kind === "num" ? parseFloat(p.next().value) : 0;
        e = callN("fuzzy", [e, { kind: "float", value: d }]);
      }
    } else {
      throw new Error(`lucene: unexpected "${t.value}" line ${t.line}`);
    }
    if (p.match("^")) {
      const boost = p.next().value;
      e = callN("boost", [e, { kind: "float", value: parseFloat(boost) }]);
    }
    return e;
  };
  const expr = parseOr();
  if (!p.eof()) throw new Error(`lucene: trailing "${p.peek().value}"`);
  return { module: queryModule([queryCall([
    ["kind", str("search")], ["expr", expr]])]), losses };
}
function luceneEmit(q: Expr, losses: Losses): string {
  if (qKind(q) !== "search") {
    losses.t2("lucene/query-kind", `${qKind(q)} query has no Lucene search form`);
    return "";
  }
  const emit = (e: Expr): string => {
    switch (e.kind) {
      case "binary":
        if (e.op === "&&") return `(${emit(e.left)} AND ${emit(e.right)})`;
        if (e.op === "||") return `(${emit(e.left)} OR ${emit(e.right)})`;
        losses.t2("lucene/operator", `${e.op} has no Lucene form`);
        return "";
      case "unary": return `NOT ${emit(e.expr)}`;
      case "call": {
        const fn = e.callee.kind === "name" ? e.callee.name : "";
        const fieldPrefix = (f: Expr) => asStr(f) ? `${asStr(f)}:` : "";
        switch (fn) {
          case "term": return `${fieldPrefix(e.args[0]!)}${asStr(e.args[1])}`;
          case "wildcard": return `${fieldPrefix(e.args[0]!)}${asStr(e.args[1])}`;
          case "phrase": return `${fieldPrefix(e.args[0]!)}"${asStr(e.args[1])}"`;
          case "range": {
            const incl = e.args[3]?.kind === "bool" && e.args[3].value;
            return `${fieldPrefix(e.args[0]!)}${incl ? "[" : "{"}${asStr(e.args[1])} TO ${asStr(e.args[2])}${incl ? "]" : "}"}`;
          }
          case "fuzzy": return `${emit(e.args[0]!)}~${e.args[1]?.kind === "float" || e.args[1]?.kind === "int" ? e.args[1].value : ""}`;
          case "boost": return `${emit(e.args[0]!)}^${e.args[1]?.kind === "float" || e.args[1]?.kind === "int" ? e.args[1].value : 1}`;
          case "must": return `+${emit(e.args[0]!)}`;
          case "mustNot": return `-${emit(e.args[0]!)}`;
          case "fieldGroup": return `${asStr(e.args[0])}:(${emit(e.args[1]!)})`;
          default:
            losses.t2(`lucene/${fn}`, `${fn}() has no Lucene form`);
            return "";
        }
      }
      default:
        losses.t2("lucene/expr", `${e.kind} expression has no Lucene form`);
        return "";
    }
  };
  return emit(get(qMap(q), "expr")!);
}

// ===========================================================================
// Pig Latin (dataflow)
// query({kind:"dataflow", steps:[{alias?, op, ...}]})
// ===========================================================================
function pigLift(source: string) {
  const losses = new Losses();
  const p = new P(lexQ(source, { lineComment: "--", blockComment: ["/*", "*/"] }),
    losses, "pig-latin");
  const steps: Expr[] = [];
  const PIG_STOP = ["BY", "AS", "INTO", "GENERATE", "ALL", "ASC", "DESC"];
  while (!p.eof()) {
    if (p.match(";")) continue;
    const head = p.peek().value.toUpperCase();
    if (head === "DUMP" || head === "STORE" || head === "DESCRIBE" ||
        head === "EXPLAIN" || head === "ILLUSTRATE") {
      p.next();
      const alias = p.ident();
      if (head === "STORE") {
        p.expect("INTO");
        const path = p.next().value;
        steps.push(mapOf([["op", str("store")], ["alias", str(alias)], ["path", str(path)]]));
      } else if (head === "DUMP") {
        steps.push(mapOf([["op", str("dump")], ["alias", str(alias)]]));
      } else {
        losses.t2(`pig-latin/${head.toLowerCase()}`, `${head} is native-only`);
      }
      while (!p.eof() && !p.is(";")) p.next();
      p.match(";");
      continue;
    }
    if (head === "REGISTER" || head === "DEFINE" || head === "SET" || head === "IMPORT") {
      losses.t2(`pig-latin/${head.toLowerCase()}`, `${head} is native-only`);
      while (!p.eof() && !p.is(";")) p.next();
      p.match(";");
      continue;
    }
    const alias = p.ident();
    p.expect("=");
    const op = p.ident().toUpperCase();
    const entries: [string, Expr][] = [["alias", str(alias)], ["op", str(op.toLowerCase())]];
    switch (op) {
      case "LOAD": {
        const path = p.next().value;
        entries.push(["path", str(path)]);
        if (p.isCI("USING")) {
          losses.t2("pig-latin/load-using", "LOAD USING loader is native-only");
          while (!p.eof() && !p.is(";") && !p.isCI("AS")) p.next();
        }
        if (p.matchCI("AS")) {
          p.expect("(");
          const fields: Expr[] = [];
          do {
            const fname = p.ident();
            let ftype = "chararray";
            if (p.match(":")) ftype = p.ident();
            fields.push(mapOf([["name", str(fname)], ["type", str(ftype)]]));
          } while (p.match(","));
          p.expect(")");
          entries.push(["schema", arr(fields)]);
        }
        break;
      }
      case "FILTER": {
        entries.push(["from", str(p.ident())]);
        p.expect("BY");
        entries.push(["where", parseExpr(p, { eqSingle: true, wordOps: true, stop: PIG_STOP })]);
        break;
      }
      case "FOREACH": {
        entries.push(["from", str(p.ident())]);
        p.expect("GENERATE");
        const cols: Expr[] = [];
        do {
          const e = parseExpr(p, { eqSingle: true, wordOps: true, stop: PIG_STOP });
          let colAlias: string | undefined;
          if (p.matchCI("AS")) colAlias = p.ident();
          cols.push(retItem(e, colAlias));
        } while (p.match(","));
        entries.push(["columns", arr(cols)]);
        break;
      }
      case "GROUP": {
        entries.push(["from", str(p.ident())]);
        if (p.matchCI("ALL")) entries.push(["by", arr([])]);
        else {
          p.expect("BY");
          const by: Expr[] = [];
          if (p.match("(")) {
            do { by.push(name(p.ident())); } while (p.match(","));
            p.expect(")");
          } else by.push(parseExpr(p, { eqSingle: true, wordOps: true, stop: PIG_STOP }));
          entries.push(["by", arr(by)]);
        }
        break;
      }
      case "JOIN": {
        const inputs: Expr[] = [];
        do {
          const rel = p.ident();
          let joinKind = "inner";
          if (p.matchCI("LEFT")) { p.matchCI("OUTER"); joinKind = "left"; }
          else if (p.matchCI("RIGHT")) { p.matchCI("OUTER"); joinKind = "right"; }
          else if (p.matchCI("FULL")) { p.matchCI("OUTER"); joinKind = "full"; }
          p.expect("BY");
          const keys: Expr[] = [];
          if (p.match("(")) {
            do { keys.push(name(p.ident())); } while (p.match(","));
            p.expect(")");
          } else keys.push(name(p.ident()));
          inputs.push(mapOf([["relation", str(rel)], ["kind", str(joinKind)],
            ["keys", arr(keys)]]));
        } while (p.match(","));
        entries.push(["inputs", arr(inputs)]);
        break;
      }
      case "ORDER": {
        entries.push(["from", str(p.ident())]);
        p.expect("BY");
        const by: Expr[] = [];
        do {
          const e = parseExpr(p, { eqSingle: true, wordOps: true, stop: PIG_STOP });
          if (p.matchCI("DESC")) by.push(callN("desc", [e]));
          else { p.matchCI("ASC"); by.push(e); }
        } while (p.match(","));
        entries.push(["by", arr(by)]);
        break;
      }
      case "LIMIT":
        entries.push(["from", str(p.ident())]);
        entries.push(["n", parseExpr(p, {})]);
        break;
      case "DISTINCT":
        entries.push(["from", str(p.ident())]);
        break;
      case "UNION": {
        const rels: Expr[] = [];
        do { rels.push(str(p.ident())); } while (p.match(","));
        entries.push(["inputs", arr(rels)]);
        break;
      }
      case "SPLIT": case "CROSS": case "SAMPLE": case "STREAM": case "RANK":
      case "CUBE": case "ROLLUP": case "COGROUP":
        losses.t2(`pig-latin/${op.toLowerCase()}`, `${op} is native-only in this subset`);
        while (!p.eof() && !p.is(";")) p.next();
        break;
      default:
        losses.t2(`pig-latin/${op.toLowerCase()}`, `${op} is native-only in this subset`);
        while (!p.eof() && !p.is(";")) p.next();
    }
    p.expect(";");
    steps.push(mapOf(entries));
  }
  return { module: queryModule([queryCall([
    ["kind", str("dataflow")], ["steps", arr(steps)]])]), losses };
}
function pigEmit(q: Expr, losses: Losses): string {
  if (qKind(q) !== "dataflow") {
    losses.t2("pig-latin/query-kind", `${qKind(q)} query has no Pig Latin dataflow form`);
    return "";
  }
  const style: ExprStyle = { eq: "==", and: "AND", or: "OR", not: "NOT ", quote: "'" };
  const lines: string[] = [];
  for (const s of asArr(get(qMap(q), "steps"))) {
    const op = asStr(get(s, "op"));
    const alias = asStr(get(s, "alias"));
    const from = asStr(get(s, "from"));
    switch (op) {
      case "load": {
        const schema = asArr(get(s, "schema"));
        lines.push(`${alias} = LOAD '${asStr(get(s, "path"))}'` +
          (schema.length
            ? ` AS (${schema.map((f) => `${asStr(get(f, "name"))}:${asStr(get(f, "type"), "chararray")}`).join(", ")})`
            : "") + ";");
        break;
      }
      case "filter":
        lines.push(`${alias} = FILTER ${from} BY ${exprStr(get(s, "where")!, losses, "pig-latin", style)};`);
        break;
      case "foreach":
        lines.push(`${alias} = FOREACH ${from} GENERATE ${asArr(get(s, "columns")).map((c) => {
          const e = get(c, "expr") ?? c;
          const a = get(c, "alias");
          return `${exprStr(e, losses, "pig-latin", style)}${a ? ` AS ${asStr(a)}` : ""}`;
        }).join(", ")};`);
        break;
      case "group": {
        const by = asArr(get(s, "by"));
        lines.push(`${alias} = GROUP ${from} ${by.length
          ? `BY ${by.length > 1 ? `(${by.map((e) => exprStr(e, losses, "pig-latin", style)).join(", ")})`
              : exprStr(by[0]!, losses, "pig-latin", style)}`
          : "ALL"};`);
        break;
      }
      case "join":
        lines.push(`${alias} = JOIN ${asArr(get(s, "inputs")).map((i) => {
          const kind = asStr(get(i, "kind"), "inner");
          const keys = asArr(get(i, "keys"));
          return `${asStr(get(i, "relation"))}${kind !== "inner" ? ` ${kind.toUpperCase()} OUTER` : ""} BY ` +
            (keys.length > 1 ? `(${keys.map((k) => exprStr(k, losses, "pig-latin", style)).join(", ")})`
              : exprStr(keys[0]!, losses, "pig-latin", style));
        }).join(", ")};`);
        break;
      case "order":
        lines.push(`${alias} = ORDER ${from} BY ${asArr(get(s, "by")).map((e) =>
          e.kind === "call" && e.callee.kind === "name" && e.callee.name === "desc"
            ? `${exprStr(e.args[0]!, losses, "pig-latin", style)} DESC`
            : exprStr(e, losses, "pig-latin", style)).join(", ")};`);
        break;
      case "limit":
        lines.push(`${alias} = LIMIT ${from} ${exprStr(get(s, "n") ?? intE(0), losses, "pig-latin", style)};`);
        break;
      case "distinct":
        lines.push(`${alias} = DISTINCT ${from};`);
        break;
      case "union":
        lines.push(`${alias} = UNION ${asArr(get(s, "inputs")).map((i) => asStr(i)).join(", ")};`);
        break;
      case "dump":
        lines.push(`DUMP ${alias};`);
        break;
      case "store":
        lines.push(`STORE ${alias} INTO '${asStr(get(s, "path"))}';`);
        break;
      default:
        losses.t2(`pig-latin/${op}`, `${op} step has no Pig emit form`);
    }
  }
  return lines.join("\n");
}

// ===========================================================================
// Relational dialects over the SQL preset algebra
// ===========================================================================
/** Apply fn to source outside single/double-quoted strings. */
function mapOutsideStrings(src: string, fn: (chunk: string) => string): string {
  const parts = src.split(/('(?:[^']|'')*'|"(?:[^"]|"")*")/g);
  return parts.map((part, i) => (i % 2 === 1 ? part : fn(part))).join("");
}
function detect(src: string, losses: Losses, checks: [RegExp, string, string][]) {
  for (const [re, construct, msg] of checks)
    if (re.test(src)) losses.t2(construct, msg);
}

type DialectCfg = {
  id: string; name: string; extensions: string[]; semantics: Semantics;
  liftTransform(src: string, losses: Losses): string;
  emitTransform(code: string, losses: Losses): string;
  /** restrict emit module (e.g. SOQL select-only) */
  emitCheck?(module: Module, losses: Losses): void;
};
function dialectPreset(cfg: DialectCfg) {
  return definePreset({
    schema: "slop.preset/1", id: cfg.id, name: cfg.name,
    extensions: cfg.extensions, semantics: cfg.semantics,
    lift(source) {
      const losses = new Losses();
      const transformed = cfg.liftTransform(source, losses);
      const r = sql.lift(transformed);
      losses.merge(r.losses);
      return { module: r.module, losses };
    },
    emit(module) {
      const losses = new Losses();
      cfg.emitCheck?.(module, losses);
      // pipeline query -> select bridge; other query kinds refuse
      const decls: Decl[] = module.decls.map((d) => {
        if (d.kind !== "fn" || d.name !== "_main") return d;
        return { ...d, body: d.body.map((s) => {
          if (s.kind === "expr" && s.expr.kind === "call" &&
              s.expr.callee.kind === "name" && s.expr.callee.name === "query") {
            if (qKind(s.expr) === "pipeline")
              return { kind: "expr", expr: pipelineToSelect(s.expr, losses, cfg.id.replace("lang/", "")) } as Stmt;
            losses.t2(`${cfg.id.replace("lang/", "")}/query-kind`,
              `${qKind(s.expr)} query has no relational form`);
            return { kind: "expr", expr: callN("select", [mapOf([
              ["columns", arr([str("*")])]])]) } as Stmt;
          }
          return s;
        }) };
      });
      const r = sql.emit({ decls });
      losses.merge(r.losses);
      return { code: cfg.emitTransform(r.code.replace(/count\('\*'\)/g, "count(*)"), losses), losses };
    },
  });
}

export const hiveql = dialectPreset({
  id: "lang/hiveql", name: "HiveQL", extensions: ["hql"],
  semantics: sem({ intOverflow: "wrap", string: "utf16" }),
  liftTransform(src, losses) {
    detect(src, losses, [
      [/\bLATERAL\s+VIEW\b/i, "hiveql/lateral-view", "LATERAL VIEW is native-only"],
      [/\bTRANSFORM\s*\(/i, "hiveql/transform", "TRANSFORM script operator is native-only"],
      [/\b(DISTRIBUTE|CLUSTER)\s+BY\b/i, "hiveql/distribute-by", "DISTRIBUTE/CLUSTER BY is native-only"],
      [/\bINSERT\s+OVERWRITE\b/i, "hiveql/insert-overwrite", "INSERT OVERWRITE semantics (replace partition) are native-only"],
      [/\bCREATE\s+(EXTERNAL\s+)?TABLE\b[^;]*\b(PARTITIONED|CLUSTERED|SKEWED)\b/is,
        "hiveql/table-layout", "partition/cluster layout is native-only"],
    ]);
    let out = mapOutsideStrings(src, (c) => c
      .replace(/\b(COUNT|SUM|AVG|MIN|MAX)\s*\(/gi, (_m, f: string) => `${f.toLowerCase()}(`)
      .replace(/`([^`]+)`/g, (_m, id: string) =>
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(id) ? id : `"${id}"`)
      .replace(/\bSORT\s+BY\b/gi, "ORDER BY")
      .replace(/\bSTRING\b/gi, "TEXT")
      .replace(/\bINT\b/gi, "INTEGER"));
    if (/`/.test(src)) losses.t1("hiveql/backticks", "backtick identifiers unquoted");
    if (/\bSORT\s+BY\b/i.test(src))
      losses.t1("hiveql/sort-by", "SORT BY (per-reducer) lowered to ORDER BY (global)");
    out = out.replace(/\bROW\s+FORMAT\b[^;]*/gi, "");
    out = out.replace(/\bSTORED\s+AS\s+\w+/gi, "");
    out = out.replace(/\bTBLPROPERTIES\s*\([^)]*\)/gi, "");
    return out;
  },
  emitTransform(code, losses) {
    void losses;
    return code;
  },
});

export const soql = dialectPreset({
  id: "lang/soql", name: "SOQL", extensions: ["soql"],
  semantics: sem({}),
  liftTransform(src, losses) {
    detect(src, losses, [
      [/\bJOIN\b/i, "soql/join", "SOQL has no JOIN; relationship subqueries are native-only"],
      [/\(\s*SELECT\b/i, "soql/subquery", "child relationship subquery is native-only"],
      [/\b(INSERT|UPDATE|DELETE|UPSERT|MERGE)\b/i, "soql/dml", "SOQL is read-only; DML is native-only"],
      [/\bTYPEOF\b/i, "soql/typeof", "TYPEOF is native-only"],
      [/\bALL\s+ROWS\b/i, "soql/all-rows", "ALL ROWS is native-only"],
      [/\bFOR\s+(UPDATE|VIEW|REFERENCE)\b/i, "soql/for-clause", "FOR UPDATE/VIEW is native-only"],
    ]);
    if (/:[A-Za-z_]/.test(src))
      losses.t1("soql/bind-var", "bind variable :name lowered to plain name");
    if (/\b(TODAY|YESTERDAY|TOMORROW|LAST_N_DAYS|NEXT_N_DAYS|THIS_MONTH|LAST_MONTH)\b/.test(src))
      losses.t1("soql/date-literal", "SOQL date literal lowered to plain name");
    return mapOutsideStrings(src, (c) => c
      .replace(/\b(COUNT|SUM|AVG|MIN|MAX)\s*\(/gi, (_m, f: string) => `${f.toLowerCase()}(`)
      .replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, "$1"));
  },
  emitTransform(code, losses) {
    void losses;
    return code;
  },
  emitCheck(module, losses) {
    for (const d of module.decls) {
      if (d.kind === "fn" && d.name === "_main") {
        for (const s of d.body)
          if (s.kind === "expr" && s.expr.kind === "call" &&
              s.expr.callee.kind === "name" &&
              ["insert", "update", "delete"].includes(s.expr.callee.name))
            losses.t2("soql/dml", "SOQL is read-only; DML has no SOQL form");
          else if (s.kind === "expr" && s.expr.kind === "call" &&
              s.expr.callee.kind === "name" && s.expr.callee.name === "select" &&
              get(qMap(s.expr), "joins"))
            losses.t2("soql/join", "JOIN has no SOQL form");
      } else if (d.kind !== "comment")
        losses.t2("soql/decl", `${d.kind} declaration has no SOQL form`);
    }
  },
});

export const plPgsql = dialectPreset({
  id: "lang/pl-pgsql", name: "PL/pgSQL", extensions: ["plpgsql"],
  semantics: sem({ intOverflow: "panic", division: "trunc" }),
  liftTransform(src, losses) {
    const trimmed = src.trim();
    if (/^(DECLARE|BEGIN)\b/i.test(trimmed) && !/\$\$/.test(trimmed)) {
      losses.t1("pl-pgsql/bare-block", "bare PL/pgSQL block wrapped as DO block");
      return `DO $$\n${trimmed.replace(/;\s*$/, "")}\n$$;`;
    }
    return src;
  },
  emitTransform(code) {
    // unwrap DO $$ ... $$; back to a bare block
    return code.replace(/^DO \$\$\n([\s\S]*?)\s*\$\$;$/m, "$1;");
  },
});

/** Replace DBMS_OUTPUT.PUT_LINE(x) / PRINT x style calls with RAISE NOTICE. */
function replaceCall(src: string, re: RegExp, make: (inner: string) => string): string {
  let out = "";
  let rest = src;
  for (;;) {
    const m = re.exec(rest);
    if (!m) { out += rest; break; }
    out += rest.slice(0, m.index);
    let i = m.index + m[0].length; // just past "("
    let depth = 1;
    const start = i;
    while (i < rest.length && depth > 0) {
      if (rest[i] === "(") depth++;
      if (rest[i] === ")") depth--;
      i++;
    }
    const inner = rest.slice(start, i - 1);
    out += make(inner);
    rest = rest.slice(i);
  }
  return out;
}

export const plSql = dialectPreset({
  id: "lang/pl-sql", name: "PL/SQL", extensions: ["plsql", "pks", "pkb"],
  semantics: sem({}),
  liftTransform(src, losses) {
    detect(src, losses, [
      [/%(TYPE|ROWTYPE)\b/i, "pl-sql/anchored-type", "%TYPE/%ROWTYPE anchored types are native-only"],
      [/\bCURSOR\b/i, "pl-sql/cursor", "explicit cursors are native-only"],
      [/\bEXCEPTION\b/i, "pl-sql/exception", "EXCEPTION handlers are native-only"],
      [/\bPRAGMA\b/i, "pl-sql/pragma", "PRAGMA is native-only"],
      [/\bCREATE\s+(OR\s+REPLACE\s+)?(PACKAGE|TRIGGER)\b/i, "pl-sql/package-trigger",
        "packages/triggers are native-only"],
      [/\b(BULK\s+COLLECT|FORALL)\b/i, "pl-sql/bulk", "BULK COLLECT/FORALL is native-only"],
      [/\bSELECT\b[^;]*\bINTO\b/is, "pl-sql/select-into", "SELECT ... INTO is native-only"],
    ]);
    let out = src.replace(/^\s*\/\s*$/gm, "");
    out = replaceCall(out, /\bDBMS_OUTPUT\.PUT_LINE\s*\(/gi,
      (inner) => `RAISE NOTICE '%', (${inner})`);
    out = mapOutsideStrings(out, (c) => c
      .replace(/\bVARCHAR2\s*(\(\d+\))?/gi, "TEXT")
      .replace(/\bNVARCHAR2\s*(\(\d+\))?/gi, "TEXT")
      .replace(/\bNUMBER\s*(\(\d+(,\d+)?\))?/gi, "DOUBLE PRECISION")
      .replace(/\bPLS_INTEGER\b/gi, "INTEGER")
      .replace(/\bNVL\s*\(/gi, "coalesce(")
      .replace(/\bSYSDATE\b/gi, "now()"));
    if (/\bNVL\s*\(/i.test(src)) losses.t1("pl-sql/nvl", "NVL lowered to coalesce");
    // CREATE PROCEDURE/FUNCTION name(params) [RETURN type] AS|IS body END [name];
    out = out.replace(
      /CREATE\s+(OR\s+REPLACE\s+)?(PROCEDURE|FUNCTION)\s+([A-Za-z_][\w.]*)\s*(\([^)]*\))?\s*(RETURN\s+[A-Za-z_][\w.]*)?\s+(?:AS|IS)\b([\s\S]*?)\bEND\s*(?:[A-Za-z_][\w.]*)?\s*;/gi,
      (_m, _or, kind: string, fnName: string, params: string | undefined,
       ret: string | undefined, body: string) => {
        const retType = kind.toUpperCase() === "FUNCTION"
          ? (ret ? ret.replace(/^RETURN\s+/i, "") : "TEXT") : "VOID";
        const cleanParams = (params ?? "()").replace(/\bIN\s+OUT\b/gi, "")
          .replace(/\b(IN|OUT)\b/gi, "");
        if (/\bOUT\b/i.test(params ?? ""))
          losses.t1("pl-sql/out-param", "OUT parameter direction dropped");
        return `CREATE OR REPLACE FUNCTION ${fnName}${cleanParams} RETURNS ${retType} AS $$\n${body.trim()}\nEND;\n$$ LANGUAGE plpgsql;`;
      });
    // anonymous block
    const trimmed = out.trim();
    if (/^(DECLARE|BEGIN)\b/i.test(trimmed) && !/\$\$/.test(trimmed)) {
      losses.t1("pl-sql/anon-block", "anonymous block wrapped as DO block");
      out = `DO $$\n${trimmed.replace(/;\s*$/, "")}\n$$;`;
    }
    return out;
  },
  emitTransform(code, losses) {
    let out = code;
    out = out.replace(
      /CREATE OR REPLACE FUNCTION ([A-Za-z_][\w.]*)\(([^)]*)\) RETURNS ([A-Za-z_][\w ]*?) AS \$\$\n([\s\S]*?)\nEND;\n\$\$ LANGUAGE plpgsql;/g,
      (_m, fnName: string, params: string, ret: string, body: string) => {
        const bodyTrim = body.trim();
        if (ret.trim().toUpperCase() === "VOID")
          return `CREATE OR REPLACE PROCEDURE ${fnName}(${params}) AS\n${bodyTrim}\nEND;`;
        return `CREATE OR REPLACE FUNCTION ${fnName}(${params}) RETURN ${ret.trim()} AS\n${bodyTrim}\nEND;`;
      });
    out = out.replace(/^DO \$\$\n([\s\S]*?)\s*\$\$;$/m, "$1;");
    out = replaceCall(out, /\bRAISE\s+NOTICE\s+'%',\s*\(/gi,
      (inner) => `DBMS_OUTPUT.PUT_LINE(${inner})`);
    out = out.replace(/\bLIMIT\s+(\d+);/g, (_m, n: string) => {
      losses.t1("pl-sql/fetch-first", "LIMIT emitted as FETCH FIRST (Oracle 12c+)");
      return `FETCH FIRST ${n} ROWS ONLY;`;
    });
    out = mapOutsideStrings(out, (c) => c
      .replace(/\bTEXT\b/g, "VARCHAR2(4000)")
      .replace(/\bDOUBLE PRECISION\b/g, "NUMBER")
      .replace(/\bINTEGER\b/g, "NUMBER(10)")
      .replace(/\bBOOLEAN\b/g, "BOOLEAN"));
    return out;
  },
});

export const tSql = dialectPreset({
  id: "lang/t-sql", name: "Transact-SQL", extensions: ["tsql"],
  semantics: sem({ division: "trunc", string: "utf16" }),
  liftTransform(src, losses) {
    detect(src, losses, [
      [/\bBEGIN\s+TRY\b/i, "t-sql/try-catch", "BEGIN TRY/CATCH is native-only"],
      [/\b(EXEC|EXECUTE)\b/i, "t-sql/exec", "EXEC dynamic/stored procedure call is native-only"],
      [/\bMERGE\b/i, "t-sql/merge", "MERGE is native-only"],
      [/@@[A-Za-z_]/, "t-sql/system-var", "@@ system variables are native-only"],
      [/\bOUTPUT\s+(INSERTED|DELETED)\b/i, "t-sql/output", "OUTPUT clause is native-only"],
      [/\bCREATE\s+(TRIGGER|VIEW)\b/i, "t-sql/trigger-view", "triggers/views are native-only in this subset"],
      [/\bCURSOR\b/i, "t-sql/cursor", "cursors are native-only"],
    ]);
    let out = src.replace(/^\s*GO\s*$/gim, "");
    if (/^\s*GO\s*$/im.test(src)) losses.t1("t-sql/go", "GO batch separators dropped");
    out = mapOutsideStrings(out, (c) => c
      .replace(/\[([^\]]+)\]/g, (_m, id: string) =>
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(id) ? id : `"${id}"`)
      .replace(/\bNVARCHAR\s*(\(\d+|\(MAX\))?/gi, "TEXT")
      .replace(/\bVARCHAR\s*(\(\d+|\(MAX\))?/gi, "TEXT")
      .replace(/\bBIT\b/gi, "BOOLEAN")
      .replace(/\bDATETIME2?\b/gi, "TIMESTAMP")
      .replace(/\bGETDATE\s*\(\s*\)/gi, "now()")
      .replace(/\bISNULL\s*\(/gi, "coalesce("));
    // CREATE PROCEDURE name @p TYPE, ... AS BEGIN ... END
    out = out.replace(
      /CREATE\s+(?:OR\s+ALTER\s+)?PROCEDURE\s+([A-Za-z_][\w.]*)\s*([\s\S]*?)\bAS\b\s*BEGIN\b([\s\S]*?)\bEND\s*;?\s*$/gi,
      (_m, fnName: string, params: string, body: string) => {
        const cleanParams = params.trim()
          .replace(/@([A-Za-z_][A-Za-z0-9_]*)/g, "$1")
          .replace(/\bOUTPUT\b/gi, "");
        const wrappedBody = tsqlBodyToPlpgsql(body, losses);
        return `CREATE OR REPLACE FUNCTION ${fnName}(${cleanParams}) RETURNS VOID AS $$\nBEGIN\n${wrappedBody}\nEND;\n$$ LANGUAGE plpgsql;`;
      });
    if (/CREATE\s+OR\s+REPLACE\s+FUNCTION/i.test(out) && !/\bDECLARE\b|\bSET\s+@|\bPRINT\b/i.test(out.replace(/CREATE[\s\S]*$/, "")))
      return out;
    // script with DECLARE/SET/PRINT/IF/WHILE -> DO block; plain DML stays
    if (/\bDECLARE\s+@|\bSET\s+@|\bPRINT\b|\bWHILE\b|\bIF\b[\s\S]*\bBEGIN\b/i.test(out)) {
      const body = tsqlBodyToPlpgsql(out, losses);
      return `DO $$\n${body}\n$$;`;
    }
    // SELECT TOP n -> SELECT ... LIMIT n
    out = out.replace(/\bSELECT\s+TOP\s+(\d+)\s+([\s\S]*?);/gi,
      (_m, n: string, rest: string) => {
        losses.t1("t-sql/top", "SELECT TOP lowered to LIMIT");
        return `SELECT ${rest.trim()} LIMIT ${n};`;
      });
    out = out.replace(/@([A-Za-z_][A-Za-z0-9_]*)/g, "$1");
    return out;
  },
  emitTransform(code, losses) {
    let out = code;
    out = out.replace(
      /CREATE OR REPLACE FUNCTION ([A-Za-z_][\w.]*)\(([^)]*)\) RETURNS ([A-Za-z_][\w ]*?) AS \$\$\n([\s\S]*?)\nEND;\n\$\$ LANGUAGE plpgsql;/g,
      (_m, fnName: string, params: string, ret: string, body: string) => {
        const atParams = params.trim()
          ? params.split(",").map((prm) => {
              const [n, ...rest] = prm.trim().split(/\s+/);
              return `@${n} ${rest.join(" ")}`;
            }).join(", ")
          : "";
        if (ret.trim().toUpperCase() === "VOID")
          return `CREATE PROCEDURE ${fnName} ${atParams} AS\nBEGIN\n${plpgsqlBodyToTsql(body, losses)}\nEND;`;
        return `CREATE FUNCTION ${fnName}(${atParams}) RETURNS ${ret.trim()} AS\nBEGIN\n${plpgsqlBodyToTsql(body, losses)}\nEND;`;
      });
    out = out.replace(/^DO \$\$\n([\s\S]*?)\s*\$\$;$/m,
      (_m, body: string) => plpgsqlBodyToTsql(body, losses));
    // LIMIT n -> TOP n on plain SELECT statements
    out = out.replace(/\bSELECT\s+([\s\S]*?)\s+LIMIT\s+(\d+);/g,
      (_m, rest: string, n: string) => {
        losses.t1("t-sql/top", "LIMIT emitted as SELECT TOP");
        return `SELECT TOP ${n} ${rest.trim()};`;
      });
    out = mapOutsideStrings(out, (c) => c
      .replace(/\bTEXT\b/g, "NVARCHAR(MAX)")
      .replace(/\bBOOLEAN\b/g, "BIT")
      .replace(/\bTRUE\b/g, "1")
      .replace(/\bFALSE\b/g, "0")
      .replace(/\s\|\|\s/g, " + "));
    return out;
  },
});

/** T-SQL script body -> plpgsql DECLARE/BEGIN body (subset). */
function tsqlBodyToPlpgsql(src: string, losses: Losses): string {
  const decls: string[] = [];
  let body = src;
  body = body.replace(/\bDECLARE\s+@([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*(?:\s*\([^)]*\))?)\s*(?:=\s*([^;]+))?;/gi,
    (_m, n: string, type: string, init: string | undefined) => {
      decls.push(`  ${n} ${type}${init ? ` := ${init.trim()}` : ""};`);
      return "";
    });
  body = body.replace(/\bSET\s+@([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^;]+);/gi,
    (_m, n: string, v: string) => `${n} := ${v.trim()};`);
  body = body.replace(/\bPRINT\s+([^;]+);/gi,
    (_m, v: string) => `RAISE NOTICE '%', (${v.trim()});`);
  body = body.replace(/@([A-Za-z_][A-Za-z0-9_]*)/g, "$1");
  // IF cond BEGIN ... END [ELSE BEGIN ... END] / WHILE cond BEGIN ... END
  body = body.replace(/\bIF\s+([^\n;]+?)\s+BEGIN\b([\s\S]*?)\bEND\s*(?:ELSE\s+BEGIN\b([\s\S]*?)\bEND\s*)?;/gi,
    (_m, cond: string, then: string, els: string | undefined) =>
      `IF ${cond.trim()} THEN${then}${els ? `ELSE${els}` : ""}END IF;`);
  body = body.replace(/\bWHILE\s+([^\n;]+?)\s+BEGIN\b([\s\S]*?)\bEND\s*;/gi,
    (_m, cond: string, inner: string) => `WHILE ${cond.trim()} LOOP${inner}END LOOP;`);
  body = body.replace(/\bSELECT\s+TOP\s+(\d+)\s+([\s\S]*?);/gi,
    (_m, n: string, rest: string) => {
      losses.t1("t-sql/top", "SELECT TOP lowered to LIMIT");
      return `SELECT ${rest.trim()} LIMIT ${n};`;
    });
  const declBlock = decls.length ? `DECLARE\n${decls.join("\n")}\n` : "";
  return `${declBlock}BEGIN\n${body.trim()}\nEND`;
}
function plpgsqlBodyToTsql(body: string, losses: Losses): string {
  let out = body.trim();
  // DECLARE x TYPE; ... BEGIN ... END
  const declMatch = /^DECLARE\n([\s\S]*?)\nBEGIN\n([\s\S]*?)\nEND$/.exec(out);
  let decls = "";
  if (declMatch) {
    decls = declMatch[1]!.split("\n").map((line) => {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s+(.+?);$/.exec(line);
      return m ? `DECLARE @${m[1]} ${m[2]};` : line;
    }).join("\n") + "\n";
    out = declMatch[2]!;
  } else {
    out = out.replace(/^BEGIN\n/, "").replace(/\nEND$/, "");
  }
  out = replaceCall(out, /\bRAISE\s+NOTICE\s+'%',\s*\(/gi,
    (inner) => `PRINT ${inner}`);
  out = out.replace(/\bRAISE\s+NOTICE\s+'%',\s*([^;]+);/gi, "PRINT $1;");
  out = out.replace(/\bPRINT\s+([A-Za-z_][A-Za-z0-9_]*);/g, "PRINT @$1;");
  out = out.replace(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:=\s*(.+);$/gm,
    (_m, n: string, v: string) => `SET @${n} = ${v};`);
  out = out.replace(/\bIF\s+([\s\S]*?)\s+THEN\b([\s\S]*?)(?:\bELSE\b([\s\S]*?))?\bEND IF;/g,
    (_m, cond: string, then: string, els: string | undefined) =>
      `IF ${cond.trim()}\nBEGIN${then}END${els ? `\nELSE\nBEGIN${els}END` : ""};`);
  out = out.replace(/\bWHILE\s+([\s\S]*?)\s+LOOP\b([\s\S]*?)\bEND LOOP;/g,
    (_m, cond: string, inner: string) => `WHILE ${cond.trim()}\nBEGIN${inner}END;`);
  out = out.replace(/\bRETURN\s+([^;]+);/g, "RETURN $1;");
  void losses;
  return decls + out.trim();
}

// ===========================================================================
// Preset registry
// ===========================================================================
function queryPreset(cfg: {
  id: string; name: string; extensions: string[]; semantics: Semantics;
  lift(source: string): { module: Module; losses: Losses };
  emit(module: Module): { code: string; losses: Losses };
}) {
  return definePreset({ schema: "slop.preset/1", ...cfg });
}
const emitOne = (lang: string, fn: (q: Expr, losses: Losses) => string) =>
  (module: Module) => {
    const losses = new Losses();
    const qs = extractQueries(module, losses, lang);
    const parts = qs.map((q) => fn(q, losses));
    return { code: parts.filter(Boolean).join("\n") + "\n", losses };
  };

export const jsonpath = queryPreset({
  id: "lang/jsonpath", name: "JSONPath", extensions: [],
  semantics: sem({ intOverflow: "float53" }),
  lift: jsonpathLift, emit: pathPresetEmit("jsonpath"),
});
export const jmespath = queryPreset({
  id: "lang/jmespath", name: "JMESPath", extensions: [],
  semantics: sem({ intOverflow: "float53" }),
  lift: jmespathLift, emit: pathPresetEmit("jmespath"),
});
export const xpath = queryPreset({
  id: "lang/xpath", name: "XPath", extensions: [],
  semantics: sem({ intOverflow: "float53", truthiness: "c-like" }),
  lift: xpathLift, emit: pathPresetEmit("xpath"),
});
export const xquery = queryPreset({
  id: "lang/xquery", name: "XQuery", extensions: ["xq", "xquery"],
  semantics: sem({ intOverflow: "float53", truthiness: "c-like" }),
  lift: xqueryLift, emit: pathPresetEmit("xquery"),
});
export const jq = queryPreset({
  id: "lang/jq", name: "jq", extensions: ["jq"],
  semantics: sem({ intOverflow: "float53", truthiness: "python" }),
  lift: jqLift, emit: pathPresetEmit("jq"),
});
export const cypher = queryPreset({
  id: "lang/cypher", name: "Cypher", extensions: ["cypher", "cyp"],
  semantics: sem({ division: "trunc" }),
  lift: (s) => cypherLift(s, "cypher"),
  emit: emitOne("cypher", (q, l) => cypherEmit(q, l, "cypher")),
});
export const isoGql = queryPreset({
  // .gql stays with GraphQL in the preset registry (taxonomy conflict);
  // reachable as lang/iso-gql / "iso-gql".
  id: "lang/iso-gql", name: "GQL (ISO graph query)", extensions: ["iso-gql"],
  semantics: sem({ division: "trunc" }),
  lift: (s) => cypherLift(s, "iso-gql"),
  emit: emitOne("iso-gql", (q, l) => cypherEmit(q, l, "iso-gql")),
});
export const gremlin = queryPreset({
  id: "lang/gremlin", name: "Gremlin", extensions: ["gremlin"],
  semantics: sem({ intOverflow: "wrap", string: "utf16" }),
  lift: gremlinLift, emit: emitOne("gremlin", gremlinEmit),
});
export const sparql = queryPreset({
  id: "lang/sparql", name: "SPARQL", extensions: ["rq", "sparql"],
  semantics: sem({}),
  lift: sparqlLift, emit: emitOne("sparql", sparqlEmit),
});
export const datalog = queryPreset({
  id: "lang/datalog", name: "Datalog", extensions: ["dl"],
  semantics: sem({ division: "trunc", null: "none" }),
  lift: datalogLift, emit: emitOne("datalog", datalogEmit),
});
export const promql = queryPreset({
  id: "lang/promql", name: "PromQL", extensions: ["promql"],
  semantics: sem({ intOverflow: "float53", null: "none" }),
  lift: promqlLift, emit: emitOne("promql", (q, l) => metricsEmit(q, l, "promql")),
});
export const logql = queryPreset({
  id: "lang/logql", name: "LogQL", extensions: [],
  semantics: sem({ intOverflow: "float53", null: "none" }),
  lift: logqlLift, emit: emitOne("logql", (q, l) => metricsEmit(q, l, "logql")),
});
export const kql = queryPreset({
  id: "lang/kql", name: "Kusto Query Language", extensions: ["kql", "csl"],
  semantics: sem({ string: "utf16" }),
  lift: kqlLift, emit: emitOne("kql", (q, l) => pipelineEmit(q, l, "kql")),
});
export const flux = queryPreset({
  id: "lang/flux", name: "Flux", extensions: ["flux"],
  semantics: sem({ division: "trunc", null: "none" }),
  lift: fluxLift, emit: emitOne("flux", (q, l) => pipelineEmit(q, l, "flux")),
});
export const lucene = queryPreset({
  id: "lang/lucene", name: "Lucene Query Syntax", extensions: [],
  semantics: sem({ intOverflow: "float53", null: "none", string: "utf16" }),
  lift: luceneLift, emit: emitOne("lucene", luceneEmit),
});
export const pigLatin = queryPreset({
  id: "lang/pig-latin", name: "Pig Latin", extensions: ["pig"],
  semantics: sem({ intOverflow: "wrap", division: "trunc", string: "utf16" }),
  lift: pigLift, emit: emitOne("pig-latin", pigEmit),
});

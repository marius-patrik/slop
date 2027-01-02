// Query presets (8 new + GraphQL already in misc.ts): Cypher, SPARQL,
// Gremlin, KQL, PromQL, LogQL, MongoDB aggregation, Elasticsearch DSL.
//
// Shared algebra: source + ordered stages (filter / project / extend /
// sort / limit / offset / aggregate / distinct / unwind / traverse /
// line-filter / parse / range / rate). Lifted to IR as one structured
// call in _main, mirroring SQL's select({...}):
//   query({source: "users", kind: "table", stages: [
//     {op: "filter", where: (age > 18)},
//     {op: "project", columns: [{name: "name", expr: name}]},
//     {op: "limit", n: 10}]})
// SQL select({...}) is also accepted on emit (and simple tabular queries
// cross to SQL by emitting select-shaped IR when fully representable —
// see toSelect). Graph/traversal and time-series stages refuse T2 into
// dialects that cannot express them; nothing is silently flattened.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewStmt as Stmt} from "../ir";
import { Losses } from "../loss";
import { lex, Parser } from "../parse";
import { definePreset, type Semantics } from "../preset";
import { parseTemplateExpr } from "./megacook-templates";

const name = (n: string): Expr => ({ kind: "name", name: n });
const str = (v: string): Expr => ({ kind: "string", value: v });
const int = (v: number): Expr => ({ kind: "int", value: v });
const call = (fn: string, args: Expr[]): Expr =>
  ({ kind: "call", callee: name(fn), args });
const mapOf = (entries: [string, Expr][]): Expr => ({
  kind: "map",
  entries: entries.map(([k, v]) => ({ key: str(k), value: v })),
});
const arr = (items: Expr[]): Expr => ({ kind: "array", items });

export type QCol = { name?: string; expr: Expr };
export type QStage =
  | { op: "filter"; where: Expr }
  | { op: "project"; columns: QCol[] }
  | { op: "extend"; columns: QCol[] }
  | { op: "sort"; keys: { expr: Expr; desc?: boolean }[] }
  | { op: "limit"; n: Expr }
  | { op: "offset"; n: Expr }
  | { op: "aggregate"; by: Expr[]; aggs: QCol[] }
  | { op: "distinct"; columns: QCol[] }
  | { op: "unwind"; expr: Expr; as?: string }
  | { op: "count"; as?: string }
  | { op: "traverse"; from: string; fromLabel?: string;
      rel?: string; dir: "out" | "in" | "both"; to?: string; toLabel?: string;
      relVar?: string; optional?: boolean }
  | { op: "triple"; s: string; p: string; o: Expr }
  | { op: "lineFilter"; mode: string; value: string }
  | { op: "parse"; format: string }
  | { op: "range"; window: string }
  | { op: "rate"; window: string; fn: string }
  | { op: "native"; source: string };

export type Query = {
  source?: string;
  kind: "table" | "graph" | "rdf" | "traversal" | "metric" | "logs";
  /** node label / collection qualifier when source is a variable */
  label?: string;
  /** PromQL/LogQL label matchers: name -> [op, value] */
  matchers?: Record<string, [string, string]>;
  /** SPARQL prefixes */
  prefixes?: Record<string, string>;
  stages: QStage[];
};

// --------------------------------------------------------------- IR codec
function stageToExpr(s: QStage): Expr {
  switch (s.op) {
    case "filter": return mapOf([["op", str("filter")], ["where", s.where]]);
    case "project": case "extend": case "distinct":
      return mapOf([["op", str(s.op)], ["columns", arr(s.columns.map((c) =>
        c.name ? mapOf([["name", str(c.name)], ["expr", c.expr]]) : c.expr))]]);
    case "sort":
      return mapOf([["op", str("sort")], ["keys", arr(s.keys.map((k) =>
        k.desc ? call("desc", [k.expr]) : k.expr))]]);
    case "limit": case "offset":
      return mapOf([["op", str(s.op)], ["n", s.n]]);
    case "aggregate":
      return mapOf([["op", str("aggregate")], ["by", arr(s.by)],
        ["aggs", arr(s.aggs.map((c) => c.name
          ? mapOf([["name", str(c.name)], ["expr", c.expr]]) : c.expr))]]);
    case "unwind":
      return mapOf([["op", str("unwind")], ["expr", s.expr],
        ...(s.as ? [["as", str(s.as)] as [string, Expr]] : [])]);
    case "count":
      return mapOf([["op", str("count")],
        ...(s.as ? [["as", str(s.as)] as [string, Expr]] : [])]);
    case "traverse":
      return mapOf([["op", str("traverse")], ["from", str(s.from)],
        ...(s.fromLabel ? [["fromLabel", str(s.fromLabel)] as [string, Expr]] : []),
        ...(s.rel ? [["rel", str(s.rel)] as [string, Expr]] : []),
        ["dir", str(s.dir)],
        ...(s.to ? [["to", str(s.to)] as [string, Expr]] : []),
        ...(s.toLabel ? [["toLabel", str(s.toLabel)] as [string, Expr]] : []),
        ...(s.relVar ? [["relVar", str(s.relVar)] as [string, Expr]] : []),
        ...(s.optional ? [["optional", { kind: "bool", value: true }] as [string, Expr]] : [])]);
    case "triple":
      return mapOf([["op", str("triple")], ["s", str(s.s)],
        ["p", str(s.p)], ["o", s.o]]);
    case "lineFilter":
      return mapOf([["op", str("lineFilter")], ["mode", str(s.mode)],
        ["value", str(s.value)]]);
    case "parse":
      return mapOf([["op", str("parse")], ["format", str(s.format)]]);
    case "range":
      return mapOf([["op", str("range")], ["window", str(s.window)]]);
    case "rate":
      return mapOf([["op", str("rate")], ["window", str(s.window)],
        ["fn", str(s.fn)]]);
    case "native":
      return mapOf([["op", str("native")], ["source", str(s.source)]]);
  }
}

function queryToExpr(q: Query): Expr {
  const entries: [string, Expr][] = [];
  if (q.source) entries.push(["source", str(q.source)]);
  entries.push(["kind", str(q.kind)]);
  if (q.label) entries.push(["label", str(q.label)]);
  if (q.matchers && Object.keys(q.matchers).length)
    entries.push(["matchers", mapOf(Object.entries(q.matchers)
      .map(([k, [op, v]]) => [k, arr([str(op), str(v)])] as [string, Expr]))]);
  if (q.prefixes && Object.keys(q.prefixes).length)
    entries.push(["prefixes", mapOf(Object.entries(q.prefixes)
      .map(([k, v]) => [k, str(v)] as [string, Expr]))]);
  entries.push(["stages", arr(q.stages.map(stageToExpr))]);
  return call("query", [mapOf(entries)]);
}

const mapGet = (e: Expr | undefined, key: string): Expr | undefined =>
  e?.kind === "map"
    ? e.entries.find((en) => en.key.kind === "string" && en.key.value === key)?.value
    : undefined;
const asStr = (e: Expr | undefined): string | undefined =>
  e?.kind === "string" ? e.value : undefined;
const asArr = (e: Expr | undefined): Expr[] =>
  e?.kind === "array" ? e.items : [];
const colOf = (e: Expr): QCol => {
  const n = asStr(mapGet(e, "name")), x = mapGet(e, "expr");
  if (n !== undefined && x) return { name: n, expr: x };
  // SQL select alias shape: single-entry map {alias: expr}
  if (e.kind === "map" && e.entries.length === 1 &&
      e.entries[0]!.key.kind === "string")
    return { name: (e.entries[0]!.key as Extract<Expr, { kind: "string" }>).value,
      expr: e.entries[0]!.value };
  return { expr: e };
};

function stageOf(e: Expr): QStage | null {
  const op = asStr(mapGet(e, "op"));
  switch (op) {
    case "filter": return { op, where: mapGet(e, "where") ?? name("true") };
    case "project": case "extend": case "distinct":
      return { op, columns: asArr(mapGet(e, "columns")).map(colOf) };
    case "sort":
      return { op, keys: asArr(mapGet(e, "keys")).map((k) =>
        k.kind === "call" && k.callee.kind === "name" && k.callee.name === "desc"
          ? { expr: k.args[0]!, desc: true } : { expr: k }) };
    case "limit": case "offset":
      return { op, n: mapGet(e, "n") ?? int(0) };
    case "aggregate":
      return { op, by: asArr(mapGet(e, "by")),
        aggs: asArr(mapGet(e, "aggs")).map(colOf) };
    case "unwind":
      return { op, expr: mapGet(e, "expr") ?? name("x"), as: asStr(mapGet(e, "as")) };
    case "count": return { op, as: asStr(mapGet(e, "as")) };
    case "traverse":
      return { op, from: asStr(mapGet(e, "from")) ?? "n",
        fromLabel: asStr(mapGet(e, "fromLabel")), rel: asStr(mapGet(e, "rel")),
        dir: (asStr(mapGet(e, "dir")) as "out" | "in" | "both") ?? "out",
        to: asStr(mapGet(e, "to")), toLabel: asStr(mapGet(e, "toLabel")),
        relVar: asStr(mapGet(e, "relVar")),
        optional: mapGet(e, "optional")?.kind === "bool" };
    case "triple":
      return { op, s: asStr(mapGet(e, "s")) ?? "s",
        p: asStr(mapGet(e, "p")) ?? "p", o: mapGet(e, "o") ?? name("o") };
    case "lineFilter":
      return { op, mode: asStr(mapGet(e, "mode")) ?? "|=",
        value: asStr(mapGet(e, "value")) ?? "" };
    case "parse": return { op, format: asStr(mapGet(e, "format")) ?? "json" };
    case "range": return { op, window: asStr(mapGet(e, "window")) ?? "5m" };
    case "rate":
      return { op, window: asStr(mapGet(e, "window")) ?? "5m",
        fn: asStr(mapGet(e, "fn")) ?? "rate" };
    case "native": return { op, source: asStr(mapGet(e, "source")) ?? "" };
    default: return null;
  }
}

function queryOf(e: Expr): Query | null {
  if (e.kind !== "call" || e.callee.kind !== "name") return null;
  if (e.callee.name === "query") {
    const a = e.args[0];
    const matchers: Record<string, [string, string]> = {};
    const mm = mapGet(a, "matchers");
    if (mm?.kind === "map")
      for (const en of mm.entries)
        if (en.key.kind === "string" && en.value.kind === "array")
          matchers[en.key.value] = [asStr(en.value.items[0]) ?? "=",
            asStr(en.value.items[1]) ?? ""];
    const prefixes: Record<string, string> = {};
    const pp = mapGet(a, "prefixes");
    if (pp?.kind === "map")
      for (const en of pp.entries)
        if (en.key.kind === "string" && en.value.kind === "string")
          prefixes[en.key.value] = en.value.value;
    return {
      source: asStr(mapGet(a, "source")),
      kind: (asStr(mapGet(a, "kind")) as Query["kind"]) ?? "table",
      label: asStr(mapGet(a, "label")),
      matchers: Object.keys(matchers).length ? matchers : undefined,
      prefixes: Object.keys(prefixes).length ? prefixes : undefined,
      stages: asArr(mapGet(a, "stages")).map(stageOf)
        .filter((s): s is QStage => s !== null),
    };
  }
  if (e.callee.name === "select") {
    // SQL select({...}) -> stages, so SQL crosses into every dialect here
    const a = e.args[0];
    const stages: QStage[] = [];
    const joins = asArr(mapGet(a, "joins"));
    if (joins.length)
      stages.push({ op: "native", source: `JOIN ${joins.length} table(s)` });
    const where = mapGet(a, "where");
    if (where) stages.push({ op: "filter", where });
    const groupBy = asArr(mapGet(a, "groupBy"));
    const columns = asArr(mapGet(a, "columns")).map(colOf);
    if (groupBy.length)
      stages.push({ op: "aggregate", by: groupBy,
        aggs: columns.filter((c) => !groupBy.some((g) =>
          JSON.stringify(g) === JSON.stringify(c.expr))) });
    else if (columns.length)
      stages.push({ op: mapGet(a, "distinct") ? "distinct" : "project", columns });
    const having = mapGet(a, "having");
    if (having) stages.push({ op: "filter", where: having });
    const orderBy = asArr(mapGet(a, "orderBy"));
    if (orderBy.length)
      stages.push({ op: "sort", keys: orderBy.map((k) =>
        k.kind === "call" && k.callee.kind === "name" && k.callee.name === "desc"
          ? { expr: k.args[0]!, desc: true } : { expr: k }) });
    const limit = mapGet(a, "limit");
    if (limit) stages.push({ op: "limit", n: limit });
    const offset = mapGet(a, "offset");
    if (offset) stages.push({ op: "offset", n: offset });
    return { source: asStr(mapGet(a, "from")), kind: "table", stages };
  }
  return null;
}

/** Simple tabular query -> SQL select({...}) IR, or null when the query
 *  has stages SQL's select shape cannot carry (graph/time-series/etc).
 *  Used so KQL/Cypher-simple/Mongo/Elastic cross INTO sql honestly. */
function toSelect(q: Query): Expr | null {
  if (q.kind === "metric" || q.kind === "logs") return null;
  const strip = (e: Expr) =>
    q.kind !== "table" && q.source ? stripVar(e, q.source) : e;
  const entries: [string, Expr][] = [];
  let columns: QCol[] | undefined, where: Expr | undefined,
    having: Expr | undefined, groupBy: Expr[] | undefined;
  let orderBy: Expr[] | undefined, limit: Expr | undefined,
    offset: Expr | undefined, distinct = false, aggregated = false;
  for (const s of q.stages) {
    switch (s.op) {
      case "filter": {
        const w = strip(s.where);
        if (aggregated) having = having
          ? { kind: "binary", op: "&&", left: having, right: w } : w;
        else where = where
          ? { kind: "binary", op: "&&", left: where, right: w } : w;
        break;
      }
      case "project":
        columns = s.columns.map((c) => ({ name: c.name, expr: strip(c.expr) }));
        break;
      case "distinct":
        distinct = true;
        columns = s.columns.map((c) => ({ name: c.name, expr: strip(c.expr) }));
        break;
      case "aggregate":
        aggregated = true; groupBy = s.by.map(strip);
        columns = [...groupBy.map((expr) => ({ expr })),
          ...s.aggs.map((c) => ({ name: c.name, expr: strip(c.expr) }))];
        break;
      case "sort":
        orderBy = s.keys.map((k) =>
          k.desc ? call("desc", [strip(k.expr)]) : strip(k.expr));
        break;
      case "traverse":
        if (s.rel) return null;
        break;
      case "triple":
        if (s.o.kind !== "name") {
          const w: Expr = { kind: "binary", op: "==",
            left: name(s.p.replace(/^[^:]*:/, "")), right: s.o };
          where = where ? { kind: "binary", op: "&&", left: where, right: w } : w;
        }
        break;
      case "limit": limit = s.n; break;
      case "offset": offset = s.n; break;
      case "count":
        aggregated = true; groupBy = [];
        columns = [{ name: s.as, expr: call("count", []) }];
        break;
      default: return null;
    }
  }
  if (columns?.length)
    entries.push(["columns", arr(columns.map((c) => c.name
      ? mapOf([[c.name, c.expr]]) : c.expr))]);
  const from = q.label ?? q.source;
  if (from) entries.push(["from", str(from)]);
  if (distinct) entries.push(["distinct", { kind: "bool", value: true }]);
  if (where) entries.push(["where", where]);
  if (groupBy?.length) entries.push(["groupBy", arr(groupBy)]);
  if (having) entries.push(["having", having]);
  if (orderBy?.length) entries.push(["orderBy", arr(orderBy)]);
  if (limit) entries.push(["limit", limit]);
  if (offset) entries.push(["offset", offset]);
  return call("select", [mapOf(entries)]);
}

function liftQuery(q: Query, losses: Losses) {
  const sel = toSelect(q);
  const expr = sel ?? queryToExpr(q);
  const decls: Decl[] = [{ kind: "fn", name: "_main", params: [],
    body: [{ kind: "expr", expr }] }];
  return { module: { decls }, losses };
}

/** Find the query in a module; refuse everything else by name. */
function moduleQuery(module: Module, lang: string, losses: Losses): Query | null {
  let found: Query | null = null;
  const scan = (stmts: Stmt[]) => {
    for (const s of stmts) {
      if (s.kind === "expr" || s.kind === "return") {
        const expr = s.kind === "expr" ? s.expr : s.value;
        const q = expr ? queryOf(expr) : null;
        if (q && !found) found = q;
        else if (!q)
          losses.t2(`${lang}/statement`,
            "only a query()/select() expression emits as a query");
      } else if (s.kind === "comment") { /* dropped, named below */ }
      else
        losses.t2(`${lang}/statement`,
          `${s.kind} statement has no query form`);
    }
  };
  for (const d of module.decls) {
    if (d.kind === "fn") scan(d.body);
    else if (d.kind === "const") {
      const q = queryOf(d.value);
      if (q && !found) found = q;
      else losses.t2(`${lang}/decl`, "const is not a query()/select()");
    } else if (d.kind !== "comment")
      losses.t2(`${lang}/decl`, `${d.kind} declaration has no query form`);
  }
  if (!found)
    losses.t2(`${lang}/empty`, `no query()/select() expression to emit as ${lang}`);
  return found;
}

// ------------------------------------------------------------ expr codec
/** Parse a query-dialect expression. Reuses the template expression
 *  parser (filters/ternary/coalesce included) with dialect pre-cleaning. */
function qExpr(src: string, lang: string, losses: Losses): Expr {
  let s = src.trim();
  if (lang === "cypher") s = s.replace(/\$([A-Za-z_][\w]*)/g, "$1");
  if (lang === "sparql") s = s.replace(/[?$]([A-Za-z_][\w]*)/g, "$1");
  if (lang === "kql") s = s.replace(/==/g, "==");
  return parseTemplateExpr(s, lang, losses);
}

type QExprCfg = {
  andOr: "word" | "symbol"; notOp: string; nullLit: string;
  trueLit: string; falseLit: string; strQuote: '"' | "'";
  memberPrefix?: string; // cypher var. / sparql ?var handled by caller
};
function renderQExpr(e: Expr, cfg: QExprCfg, lang: string, losses: Losses): string {
  const self = (x: Expr) => renderQExpr(x, cfg, lang, losses);
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "bool": return e.value ? cfg.trueLit : cfg.falseLit;
    case "string":
      return cfg.strQuote === "'"
        ? `'${e.value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`
        : JSON.stringify(e.value);
    case "null": return cfg.nullLit;
    case "name": return e.name;
    case "interp":
      return e.parts.map((p) => typeof p === "string"
        ? self(str(p)) : self(p)).join(" + ");
    case "array": return `[${e.items.map(self).join(", ")}]`;
    case "map":
      return `{${e.entries.map((en) =>
        `${en.key.kind === "string" ? en.key.value : self(en.key)}: ${self(en.value)}`).join(", ")}}`;
    case "binary": {
      let op = e.op;
      if (op === "&&") op = cfg.andOr === "word"
        ? (lang === "kql" || lang === "logql" ? "and" : "AND") : "&&";
      else if (op === "||") op = cfg.andOr === "word"
        ? (lang === "kql" || lang === "logql" ? "or" : "OR") : "||";
      else if (op === "in" && lang === "cypher") op = "IN";
      else if (op === "in" && lang === "kql") op = "in";
      return `(${self(e.left)} ${op} ${self(e.right)})`;
    }
    case "unary": return e.op === "!" ? `${cfg.notOp}${self(e.expr)}` : `${e.op}${self(e.expr)}`;
    case "member": return `${self(e.object)}.${e.name}`;
    case "index": return `${self(e.object)}[${self(e.index)}]`;
    case "await": losses.t1(`${lang}/await`, "await dropped"); return self(e.expr);
    case "lambda":
      losses.t2(`${lang}/lambda`, "lambda has no form in this query subset");
      return cfg.nullLit;
    case "native":
      losses.t2(`native/${e.lang}`, `native ${e.lang} expression cannot emit as ${lang}`);
      return cfg.nullLit;
    case "call": {
      const fn = e.callee.kind === "name" ? e.callee.name : null;
      if (fn === "desc" && e.args.length === 1) return self(e.args[0]!);
      if (fn === "count" && e.args.length === 0)
        return lang === "kql" ? "count()" : "count(*)";
      return `${fn ?? self(e.callee)}(${e.args.map(self).join(", ")})`;
    }
  }
}
const CYPHER_EXPR: QExprCfg = { andOr: "word", notOp: "NOT ", nullLit: "null",
  trueLit: "true", falseLit: "false", strQuote: "'" };
const SPARQL_EXPR: QExprCfg = { ...CYPHER_EXPR, andOr: "symbol", notOp: "!",
  strQuote: '"' };
const KQL_EXPR: QExprCfg = { ...CYPHER_EXPR, andOr: "word", notOp: "!",
  strQuote: '"' };

/** Strip `var.` member prefixes (graph var -> tabular column). */
function stripVar(e: Expr, v: string): Expr {
  switch (e.kind) {
    case "member":
      return e.object.kind === "name" && e.object.name === v
        ? name(e.name)
        : { ...e, object: stripVar(e.object, v) };
    case "binary":
      return { ...e, left: stripVar(e.left, v), right: stripVar(e.right, v) };
    case "unary": return { ...e, expr: stripVar(e.expr, v) };
    case "call":
      return { ...e, callee: stripVar(e.callee, v),
        args: e.args.map((a) => stripVar(a, v)) };
    case "index":
      return { ...e, object: stripVar(e.object, v), index: stripVar(e.index, v) };
    case "array": return { ...e, items: e.items.map((i) => stripVar(i, v)) };
    case "map":
      return { ...e, entries: e.entries.map((en) =>
        ({ key: en.key, value: stripVar(en.value, v) })) };
    default: return e;
  }
}

/** Tabular view of a query: graph/rdf source var stripped, traverse and
 *  time-series stages refused. Returns null after recording T2s. */
function tabular(q: Query, lang: string, losses: Losses): Query | null {
  if (q.kind === "metric" || q.kind === "logs") {
    losses.t2(`${lang}/timeseries`,
      `${q.kind} query (selector + range/rate) has no tabular ${lang} form`);
    return null;
  }
  const stages: QStage[] = [];
  let ok = true;
  for (const s of q.stages) {
    if (s.op === "traverse" && s.rel) {
      losses.t2(`${lang}/traverse`,
        `relationship traversal -[:${s.rel}]-> has no tabular ${lang} form`);
      ok = false;
    } else if (s.op === "triple") {
      // property triple ?s :name ?name becomes a projected column
      if (s.o.kind === "name") {
        const prop = s.p.replace(/^[^:]*:/, "");
        if (prop !== s.o.name)
          stages.push({ op: "extend", columns: [{ name: s.o.name,
            expr: name(prop) }] });
      }
      else stages.push({ op: "filter", where: { kind: "binary", op: "==",
        left: name(s.p.replace(/^[^:]*:/, "")), right: s.o } });
    } else if (s.op === "lineFilter" || s.op === "parse" ||
               s.op === "range" || s.op === "rate" || s.op === "native") {
      losses.t2(`${lang}/${s.op}`, `${s.op} stage has no tabular ${lang} form`);
      ok = false;
    } else stages.push(s);
  }
  if (!ok) return null;
  const v = q.source;
  const strip = (e: Expr) => v && q.kind !== "table" ? stripVar(e, v) : e;
  return { ...q, kind: "table", source: q.label ?? q.source,
    stages: stages.map((s) => {
      switch (s.op) {
        case "filter": return { ...s, where: strip(s.where) };
        case "project": case "extend": case "distinct":
          return { ...s, columns: s.columns.map((c) =>
            ({ name: c.name, expr: strip(c.expr) })) };
        case "sort":
          return { ...s, keys: s.keys.map((k) => ({ ...k, expr: strip(k.expr) })) };
        case "aggregate":
          return { ...s, by: s.by.map(strip),
            aggs: s.aggs.map((c) => ({ name: c.name, expr: strip(c.expr) })) };
        default: return s;
      }
    }) };
}

// ------------------------------------------------------------------ Cypher
function liftCypher(source: string) {
  const losses = new Losses();
  const stages: QStage[] = [];
  let q: Query = { kind: "graph", stages };
  // Split into clauses at top level (outside parens/brackets/strings)
  const clauseRe = /\b(OPTIONAL\s+MATCH|MATCH|WHERE|WITH|RETURN|ORDER\s+BY|LIMIT|SKIP|UNWIND|CREATE|MERGE|DELETE|DETACH|SET|REMOVE|CALL|FOREACH|LOAD\s+CSV)\b/gi;
  const clauses: { kw: string; body: string }[] = [];
  let m: RegExpExecArray | null, prev: { kw: string; start: number } | null = null;
  const hits: { kw: string; index: number; end: number }[] = [];
  while ((m = clauseRe.exec(source)))
    hits.push({ kw: m[1]!.toUpperCase().replace(/\s+/g, " "),
      index: m.index, end: m.index + m[0].length });
  hits.forEach((h, i) => {
    clauses.push({ kw: h.kw,
      body: source.slice(h.end, hits[i + 1]?.index ?? source.length).trim() });
  });
  void prev;
  if (!clauses.length) throw new Error("cypher: no MATCH/RETURN clause found");
  const parseNode = (s: string) => {
    const mm = /^\(\s*([A-Za-z_][\w]*)?\s*(?::\s*([A-Za-z_][\w]*(?::[A-Za-z_][\w]*)*))?\s*(\{[\s\S]*\})?\s*\)$/.exec(s.trim());
    if (!mm) throw new Error(`cypher: unsupported node pattern "${s.trim()}"`);
    return { var: mm[1] ?? "n", label: mm[2]?.split(":")[0],
      extraLabels: mm[2]?.split(":").slice(1) ?? [], props: mm[3] };
  };
  const propsFilter = (v: string, props?: string) => {
    if (!props) return;
    const inner = props.slice(1, -1).trim();
    if (!inner) return;
    for (const part of splitTopQ(inner, ",")) {
      const pm = /^\s*([A-Za-z_][\w]*)\s*:\s*(.+)$/s.exec(part);
      if (!pm) throw new Error(`cypher: unsupported property map "${part}"`);
      stages.push({ op: "filter", where: { kind: "binary", op: "==",
        left: { kind: "member", object: name(v), name: pm[1]! },
        right: qExpr(pm[2]!, "cypher", losses) } });
    }
  };
  for (const c of clauses) {
    switch (c.kw) {
      case "MATCH": case "OPTIONAL MATCH": {
        // (a:Label {..})-[r:REL]->(b)  |  (a)<-[:REL]-(b)  |  (a)--(b)
        const parts = c.body.split(/(<-\[[^\]]*\]-|-\[[^\]]*\]->|--)/)
          .map((p) => p.trim()).filter(Boolean);
        let from = parseNode(parts[0]!);
        if (!q.source) { q.source = from.var; q.label = from.label; }
        if (from.extraLabels.length)
          losses.t1("cypher/multi-label",
            `extra labels :${from.extraLabels.join(":")} dropped; one label in IR`);
        propsFilter(from.var, from.props);
        if (parts.length === 1 && c.kw === "OPTIONAL MATCH")
          losses.t1("cypher/optional", "OPTIONAL MATCH on a lone node flattened to MATCH");
        for (let i = 1; i + 1 < parts.length; i += 2) {
          const rel = parts[i]!, to = parseNode(parts[i + 1]!);
          const rm = /\[([A-Za-z_][\w]*)?\s*(?::\s*([A-Za-z_][\w]*(?:\|[A-Za-z_][\w]*)*))?\s*(\*[\d.]*\s*)?\]/.exec(rel);
          if (rm?.[3])
            losses.t2("cypher/var-length",
              `variable-length path ${rm[3].trim()} is native-only in this subset`);
          if (rm?.[2]?.includes("|"))
            losses.t1("cypher/rel-alternation",
              `relationship alternation ${rm[2]} kept as first type only`);
          stages.push({ op: "traverse", from: from.var, fromLabel: from.label,
            rel: rm?.[2]?.split("|")[0],
            dir: rel.startsWith("<-") ? "in" : rel.endsWith("->") ? "out" : "both",
            to: to.var, toLabel: to.label, relVar: rm?.[1],
            optional: c.kw === "OPTIONAL MATCH" });
          propsFilter(to.var, to.props);
          from = to;
        }
        break;
      }
      case "WHERE":
        stages.push({ op: "filter", where: qExpr(c.body, "cypher", losses) });
        break;
      case "WITH": case "RETURN": {
        const distinct = /^DISTINCT\b/i.test(c.body);
        const body = c.body.replace(/^DISTINCT\b/i, "").trim();
        const cols = splitTopQ(body, ",").map((part) => {
          const am = /^([\s\S]+?)\s+AS\s+([A-Za-z_][\w]*)$/i.exec(part.trim());
          return am ? { name: am[2]!, expr: qExpr(am[1]!, "cypher", losses) }
            : { expr: qExpr(part, "cypher", losses) };
        });
        stages.push(distinct ? { op: "distinct", columns: cols }
          : { op: "project", columns: cols });
        break;
      }
      case "ORDER BY":
        stages.push({ op: "sort", keys: splitTopQ(c.body, ",").map((part) => {
          const dm = /^([\s\S]+?)\s+(DESC|ASC)$/i.exec(part.trim());
          return dm ? { expr: qExpr(dm[1]!, "cypher", losses),
              desc: dm[2]!.toUpperCase() === "DESC" }
            : { expr: qExpr(part, "cypher", losses) };
        }) });
        break;
      case "LIMIT": stages.push({ op: "limit", n: qExpr(c.body, "cypher", losses) }); break;
      case "SKIP": stages.push({ op: "offset", n: qExpr(c.body, "cypher", losses) }); break;
      case "UNWIND": {
        const um = /^([\s\S]+?)\s+AS\s+([A-Za-z_][\w]*)$/i.exec(c.body);
        if (!um) throw new Error(`cypher: unsupported UNWIND "${c.body}"`);
        stages.push({ op: "unwind", expr: qExpr(um[1]!, "cypher", losses), as: um[2]! });
        break;
      }
      default:
        losses.t2(`cypher/${c.kw.toLowerCase().replace(/\s+/g, "-")}`,
          `${c.kw} is a write/procedure clause; native-only in this read subset`);
        stages.push({ op: "native", source: `${c.kw} ${c.body}` });
    }
  }
  return liftQuery(q, losses);
}

/** Top-level comma split (quote/bracket aware). */
function splitTopQ(src: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0, quote = "", start = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quote) { if (c === "\\") i++; else if (c === quote) quote = ""; continue; }
    if (c === '"' || c === "'") quote = c;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (depth === 0 && src.startsWith(sep, i)) {
      parts.push(src.slice(start, i)); i += sep.length - 1; start = i + 1;
    }
  }
  parts.push(src.slice(start));
  return parts.map((p) => p.trim()).filter(Boolean);
}

function emitCypher(q: Query, losses: Losses): string {
  const e = (x: Expr) => renderQExpr(x, CYPHER_EXPR, "cypher", losses);
  if (q.kind === "metric" || q.kind === "logs") {
    losses.t2("cypher/timeseries", "time-series query has no Cypher form");
    return "// slop T2 cypher/timeseries\n";
  }
  const srcVar = q.kind === "graph" || q.kind === "traversal" ? (q.source ?? "n") : "n";
  const qualify = (x: Expr): Expr => {
    if (q.kind !== "table") return x;
    switch (x.kind) {
      case "name": return { kind: "member", object: name(srcVar), name: x.name };
      case "binary": return { ...x, left: qualify(x.left), right: qualify(x.right) };
      case "unary": return { ...x, expr: qualify(x.expr) };
      case "call": return { ...x, args: x.args.map(qualify) };
      case "array": return { ...x, items: x.items.map(qualify) };
      default: return x;
    }
  };
  const eQ = (x: Expr) => e(qualify(x));
  const label = q.label ?? (q.kind === "table" ? q.source : undefined);
  const lines: string[] = [];
  let matched = false;
  const ensureMatch = () => {
    if (!matched) {
      lines.push(`MATCH (${srcVar}${label ? `:${label}` : ""})`);
      matched = true;
    }
  };
  for (const s of q.stages) {
    switch (s.op) {
      case "traverse": {
        const rel = s.rel ? `[:${s.rel}]` : "[]";
        const arrow = s.dir === "out" ? `-${rel}->`
          : s.dir === "in" ? `<-${rel}-` : `-${rel}-`;
        lines.push(`${s.optional ? "OPTIONAL MATCH" : "MATCH"} ` +
          `(${s.from}${s.fromLabel ? `:${s.fromLabel}` : ""})${arrow}` +
          `(${s.to ?? "m"}${s.toLabel ? `:${s.toLabel}` : ""})`);
        matched = true;
        break;
      }
      case "triple": {
        // ?s :name ?name  ->  MATCH (s) WHERE/RETURN s.name AS name (T1)
        losses.t1("cypher/triple",
          `RDF triple ${s.s} ${s.p} lowered to a node property`);
        ensureMatch();
        if (s.o.kind === "name")
          lines.push(`WITH ${srcVar}, ${srcVar}.${s.p.replace(/^[^:]*:/, "")} AS ${s.o.name}`);
        else
          lines.push(`WHERE ${srcVar}.${s.p.replace(/^[^:]*:/, "")} = ${e(s.o)}`);
        break;
      }
      case "filter": ensureMatch(); lines.push(`WHERE ${eQ(s.where)}`); break;
      case "project": case "distinct":
        ensureMatch();
        lines.push(`RETURN ${s.op === "distinct" ? "DISTINCT " : ""}` +
          s.columns.map((c) => eQ(c.expr) + (c.name ? ` AS ${c.name}` : "")).join(", "));
        break;
      case "extend":
        ensureMatch();
        lines.push(`WITH ${srcVar}, ` + s.columns.map((c) =>
          `${eQ(c.expr)} AS ${c.name ?? "x"}`).join(", "));
        break;
      case "aggregate":
        ensureMatch();
        lines.push("RETURN " + [...s.by.map((b) => eQ(b)),
          ...s.aggs.map((c) => eQ(c.expr) + (c.name ? ` AS ${c.name}` : ""))].join(", "));
        break;
      case "sort":
        lines.push("ORDER BY " + s.keys.map((k) =>
          eQ(k.expr) + (k.desc ? " DESC" : "")).join(", "));
        break;
      case "limit": lines.push(`LIMIT ${e(s.n)}`); break;
      case "offset": lines.push(`SKIP ${e(s.n)}`); break;
      case "unwind":
        lines.push(`UNWIND ${e(s.expr)} AS ${s.as ?? "x"}`); break;
      case "count":
        ensureMatch();
        lines.push(`RETURN count(*) AS ${s.as ?? "count"}`); break;
      default:
        losses.t2(`cypher/${s.op}`, `${s.op} stage has no Cypher form`);
        lines.push(`// slop T2 cypher/${s.op}`);
    }
  }
  if (!matched) ensureMatch();
  if (!lines.some((l) => l.startsWith("RETURN")))
    lines.push(`RETURN ${srcVar}`);
  return lines.join("\n") + "\n";
}

// ------------------------------------------------------------------ SPARQL
function liftSparql(source: string) {
  const losses = new Losses();
  const prefixes: Record<string, string> = {};
  let src = source.replace(/^\s*PREFIX\s+([\w-]*):\s*<([^>]*)>/gim,
    (_m, p: string, iri: string) => { prefixes[p] = iri; return ""; });
  src = src.replace(/#[^\n]*/g, "");
  const head = /^\s*(SELECT|ASK|CONSTRUCT|DESCRIBE)\b([\s\S]*?)(?:\bWHERE\s*)?\{([\s\S]*)\}\s*([\s\S]*)$/i
    .exec(src);
  if (!head) throw new Error("sparql: expected SELECT … WHERE { … }");
  const form = head[1]!.toUpperCase();
  if (form !== "SELECT") {
    losses.t2(`sparql/${form.toLowerCase()}`,
      `${form} queries are native-only in this SELECT subset`);
    return liftQuery({ kind: "rdf", prefixes,
      stages: [{ op: "native", source: form }] }, losses);
  }
  const stages: QStage[] = [];
  const q: Query = { kind: "rdf", prefixes, stages };
  // SELECT vars
  const selBody = head[2]!.trim();
  const distinct = /^DISTINCT\b/i.test(selBody);
  const cols: QCol[] = [];
  for (const part of splitTopQ(selBody.replace(/^DISTINCT\b/i, ""), " ")) {
    const am = /^\(([\s\S]+?)\s+AS\s+[?$]([A-Za-z_][\w]*)\)$/i.exec(part);
    if (am) cols.push({ name: am[2]!, expr: qExpr(am[1]!, "sparql", losses) });
    else if (/^[?$][A-Za-z_][\w]*$/.test(part))
      cols.push({ expr: name(part.slice(1)) });
    else if (part === "*") cols.push({ expr: name("*") });
    else throw new Error(`sparql: unsupported SELECT item "${part}"`);
  }
  // WHERE body: triples, FILTER, OPTIONAL, BIND, UNION…
  let body = head[3]!;
  body = body.replace(/\bOPTIONAL\s*\{([^{}]*)\}/gi, (_m, inner: string) => {
    losses.t1("sparql/optional",
      "OPTIONAL pattern flattened to required triples; left-join semantics lost");
    return inner;
  });
  if (/\b(UNION|SERVICE|GRAPH|MINUS|VALUES|EXISTS)\b/i.test(body)) {
    losses.t2("sparql/graph-pattern",
      "UNION/SERVICE/GRAPH/MINUS/VALUES/EXISTS patterns are native-only in this subset");
    stages.push({ op: "native", source: "graph pattern" });
  }
  for (const stmtRaw of body.split(/\.\s*(?=[?$<A-Za-z_:]|FILTER|BIND|$)/)) {
    const stmt = stmtRaw.trim().replace(/\.$/, "");
    if (!stmt) continue;
    let mm: RegExpExecArray | null;
    if ((mm = /^FILTER\s*\(([\s\S]*)\)$/i.exec(stmt))) {
      stages.push({ op: "filter", where: qExpr(mm[1]!, "sparql", losses) });
      continue;
    }
    if ((mm = /^BIND\s*\(([\s\S]+?)\s+AS\s+[?$]([A-Za-z_][\w]*)\)$/i.exec(stmt))) {
      stages.push({ op: "extend", columns: [{ name: mm[2]!,
        expr: qExpr(mm[1]!, "sparql", losses) }] });
      continue;
    }
    // triple(s): ?s a :User ; :name ?name , ?other
    const semi = splitTopQ(stmt, ";");
    const first = semi[0]!.split(/\s+/);
    if (first.length < 3)
      throw new Error(`sparql: unsupported pattern "${stmt}"`);
    const subj = first[0]!.replace(/^[?$]/, "");
    if (!q.source) q.source = subj;
    const addTriple = (pred: string, obj: string) => {
      if (pred === "a" || pred === "rdf:type") {
        q.label = obj.replace(/^[^:]*:/, "");
        return;
      }
      const o: Expr = /^[?$]/.test(obj) ? name(obj.slice(1))
        : qExpr(obj, "sparql", losses);
      stages.push({ op: "triple", s: subj, p: pred, o });
    };
    addTriple(first[1]!, first.slice(2).join(" "));
    for (const extra of semi.slice(1)) {
      const parts = extra.split(/\s+/);
      if (parts.length >= 2) addTriple(parts[0]!, parts.slice(1).join(" "));
    }
  }
  if (cols.length)
    stages.push(distinct ? { op: "distinct", columns: cols }
      : { op: "project", columns: cols });
  const tail = head[4] ?? "";
  const order = /\bORDER\s+BY\s+([\s\S]+?)(?=\bLIMIT\b|\bOFFSET\b|$)/i.exec(tail);
  if (order)
    stages.push({ op: "sort", keys: splitTopQ(order[1]!, " ").map((part) => {
      const dm = /^(DESC|ASC)\(\s*[?$]?([A-Za-z_][\w]*)\s*\)$/i.exec(part);
      return dm ? { expr: name(dm[2]!), desc: dm[1]!.toUpperCase() === "DESC" }
        : { expr: name(part.replace(/^[?$]/, "")) };
    }) });
  const limit = /\bLIMIT\s+(\d+)/i.exec(tail);
  if (limit) stages.push({ op: "limit", n: int(parseInt(limit[1]!)) });
  const offset = /\bOFFSET\s+(\d+)/i.exec(tail);
  if (offset) stages.push({ op: "offset", n: int(parseInt(offset[1]!)) });
  if (/\b(GROUP\s+BY|HAVING)\b/i.test(tail)) {
    losses.t2("sparql/group-by", "GROUP BY/HAVING aggregates are native-only in this subset");
    stages.push({ op: "native", source: "GROUP BY" });
  }
  return liftQuery(q, losses);
}

function emitSparql(q: Query, losses: Losses): string {
  if (q.kind === "metric" || q.kind === "logs") {
    losses.t2("sparql/timeseries", "time-series query has no SPARQL form");
    return "# slop T2 sparql/timeseries\n";
  }
  const e = (x: Expr) => renderQExpr(x, SPARQL_EXPR, "sparql", losses);
  const prefixes = q.prefixes && Object.keys(q.prefixes).length
    ? q.prefixes : { "": "http://example.org/" };
  if (!q.prefixes)
    losses.t1("sparql/prefix",
      "no prefix in IR; emitted with placeholder : <http://example.org/>");
  const subj = q.kind === "rdf" || q.kind === "graph" ? (q.source ?? "s") : "s";
  const label = q.label ?? (q.kind === "table" ? q.source : undefined);
  const patterns: string[] = [];
  if (label) patterns.push(`?${subj} a :${label} .`);
  let project: QCol[] = [], distinct = false;
  const tail: string[] = [];
  for (const s of q.stages) {
    switch (s.op) {
      case "triple":
        patterns.push(`?${s.s} ${s.p.includes(":") ? s.p : `:${s.p}`} ` +
          `${s.o.kind === "name" ? `?${s.o.name}` : e(s.o)} .`);
        break;
      case "traverse":
        losses.t1("sparql/traverse",
          `relationship -[:${s.rel ?? ""}]-> lowered to an RDF predicate triple`);
        patterns.push(`?${s.from} :${(s.rel ?? "related").toLowerCase()} ?${s.to ?? "o"} .`);
        if (s.toLabel) patterns.push(`?${s.to ?? "o"} a :${s.toLabel} .`);
        break;
      case "filter": {
        // member filters n.age > 18 become ?s :age ?age FILTER(?age > 18)
        const bound = new Set(q.stages.flatMap((x) =>
          x.op === "triple" && x.o.kind === "name" ? [x.o.name] : []));
        const vars = new Set<string>();
        const collectNames = (x: Expr) => {
          if (x.kind === "name" && bound.has(x.name)) vars.add(x.name);
          if (x.kind === "binary") { collectNames(x.left); collectNames(x.right); }
          if (x.kind === "unary") collectNames(x.expr);
          if (x.kind === "call") x.args.forEach(collectNames);
        };
        collectNames(s.where);
        const rw = (x: Expr): Expr => {
          if (x.kind === "member" && x.object.kind === "name") {
            vars.add(x.name);
            return name(x.name);
          }
          if (x.kind === "binary") return { ...x, left: rw(x.left), right: rw(x.right) };
          if (x.kind === "unary") return { ...x, expr: rw(x.expr) };
          if (x.kind === "call") return { ...x, args: x.args.map(rw) };
          return x;
        };
        const where = rw(s.where);
        for (const v of vars)
          if (!bound.has(v)) patterns.push(`?${subj} :${v} ?${v} .`);
        const rendered = e(where).replace(/\b([A-Za-z_][\w]*)\b(?=\s*(?:[><=!]|$|\)))/g,
          (w) => vars.has(w) ? `?${w}` : w);
        patterns.push(`FILTER(${rendered})`);
        break;
      }
      case "project": project = s.columns; break;
      case "distinct": distinct = true; project = s.columns; break;
      case "extend":
        for (const c of s.columns)
          patterns.push(`BIND(${e(c.expr)} AS ?${c.name ?? "x"})`);
        break;
      case "aggregate":
        losses.t2("sparql/aggregate",
          "aggregate stage needs GROUP BY, outside this SPARQL subset");
        patterns.push("# slop T2 sparql/aggregate");
        break;
      case "sort":
        tail.push("ORDER BY " + s.keys.map((k) => {
          const v = k.expr.kind === "member" ? k.expr.name
            : k.expr.kind === "name" ? k.expr.name : e(k.expr);
          return k.desc ? `DESC(?${v})` : `?${v}`;
        }).join(" "));
        break;
      case "limit": tail.push(`LIMIT ${e(s.n)}`); break;
      case "offset": tail.push(`OFFSET ${e(s.n)}`); break;
      case "count":
        losses.t2("sparql/count", "count needs a subquery/aggregate in SPARQL");
        tail.push("# slop T2 sparql/count");
        break;
      default:
        losses.t2(`sparql/${s.op}`, `${s.op} stage has no SPARQL form`);
        patterns.push(`# slop T2 sparql/${s.op}`);
    }
  }
  const vars = project.length
    ? project.map((c) => {
        if (c.name && c.expr.kind !== "name")
          return `(${e(c.expr)} AS ?${c.name})`;
        const v = c.expr.kind === "member" ? c.expr.name
          : c.expr.kind === "name" ? c.expr.name : null;
        if (v) {
          if (c.expr.kind === "member" &&
              !patterns.some((p) => p.includes(`:${v} ?${v}`)))
            patterns.push(`?${subj} :${v} ?${v} .`);
          return `?${c.name ?? v}`;
        }
        return `(${e(c.expr)} AS ?${c.name ?? "x"})`;
      }).join(" ")
    : `?${subj}`;
  return Object.entries(prefixes)
    .map(([p, iri]) => `PREFIX ${p}: <${iri}>`).join("\n") + "\n" +
    `SELECT ${distinct ? "DISTINCT " : ""}${vars}\nWHERE {\n` +
    patterns.map((p) => `  ${p}`).join("\n") + "\n}\n" +
    (tail.length ? tail.join("\n") + "\n" : "");
}

// ----------------------------------------------------------------- Gremlin
function liftGremlin(source: string) {
  const losses = new Losses();
  const stages: QStage[] = [];
  const q: Query = { kind: "traversal", source: "v", stages };
  const src = source.trim().replace(/;$/, "");
  if (!/^g\s*\./.test(src))
    throw new Error("gremlin: expected a traversal starting with g.");
  // split chained steps at top level
  const steps: { name: string; arg: string }[] = [];
  {
    let i = 0;
    const stepRe = /\.([A-Za-z_][\w]*)\s*\(/g;
    let m: RegExpExecArray | null;
    const hits: { name: string; argStart: number; index: number }[] = [];
    while ((m = stepRe.exec(src)))
      hits.push({ name: m[1]!, argStart: m.index + m[0].length, index: m.index });
    for (const h of hits) {
      let depth = 1, j = h.argStart, quote = "";
      for (; j < src.length && depth > 0; j++) {
        const c = src[j]!;
        if (quote) { if (c === "\\") j++; else if (c === quote) quote = ""; continue; }
        if (c === '"' || c === "'") quote = c;
        else if (c === "(") depth++;
        else if (c === ")") depth--;
      }
      steps.push({ name: h.name, arg: src.slice(h.argStart, j - 1).trim() });
      i = j;
    }
    void i;
  }
  const unquote = (s: string) => s.trim().replace(/^['"]|['"]$/g, "");
  let currentVar = "v";
  for (const step of steps) {
    switch (step.name) {
      case "V": case "E":
        if (step.arg)
          losses.t1("gremlin/vertex-id", `g.${step.name}(${step.arg}) id filter dropped`);
        break;
      case "hasLabel":
        q.label = unquote(splitTopQ(step.arg, ",")[0]!);
        break;
      case "has": {
        const parts = splitTopQ(step.arg, ",");
        if (parts.length === 1) {
          stages.push({ op: "filter", where: call("defined",
            [{ kind: "member", object: name(currentVar), name: unquote(parts[0]!) }]) });
          break;
        }
        const key = unquote(parts[0]!);
        const pred = /^(gt|gte|lt|lte|eq|neq|within|without|inside|outside|between)\(([\s\S]*)\)$/
          .exec(parts[1]!.trim());
        const lhs: Expr = { kind: "member", object: name(currentVar), name: key };
        if (pred) {
          const ops: Record<string, string> = { gt: ">", gte: ">=", lt: "<",
            lte: "<=", eq: "==", neq: "!=" };
          if (ops[pred[1]!])
            stages.push({ op: "filter", where: { kind: "binary",
              op: ops[pred[1]!]!, left: lhs,
              right: qExpr(pred[2]!, "gremlin", losses) } });
          else if (pred[1] === "within")
            stages.push({ op: "filter", where: { kind: "binary", op: "in",
              left: lhs, right: { kind: "array",
                items: splitTopQ(pred[2]!, ",")
                  .map((a) => qExpr(a, "gremlin", losses)) } } });
          else {
            losses.t2(`gremlin/predicate-${pred[1]}`,
              `${pred[1]}() predicate is native-only in this subset`);
            stages.push({ op: "native", source: step.arg });
          }
        } else
          stages.push({ op: "filter", where: { kind: "binary", op: "==",
            left: lhs, right: qExpr(parts[1]!, "gremlin", losses) } });
        break;
      }
      case "out": case "in": case "both": {
        const to = currentVar === "v" ? "m" : `${currentVar}2`;
        stages.push({ op: "traverse", from: currentVar, fromLabel: q.label,
          rel: step.arg ? unquote(splitTopQ(step.arg, ",")[0]!) : undefined,
          dir: step.name === "both" ? "both" : step.name, to });
        currentVar = to;
        break;
      }
      case "values":
        stages.push({ op: "project", columns: splitTopQ(step.arg, ",")
          .map((a) => ({ expr: { kind: "member", object: name(currentVar),
            name: unquote(a) } as Expr })) });
        break;
      case "valueMap":
        losses.t1("gremlin/valueMap", "valueMap() projected as the vertex itself");
        stages.push({ op: "project", columns: [{ expr: name(currentVar) }] });
        break;
      case "limit":
        stages.push({ op: "limit", n: qExpr(step.arg, "gremlin", losses) });
        break;
      case "range": {
        const [a, b2] = splitTopQ(step.arg, ",");
        stages.push({ op: "offset", n: qExpr(a!, "gremlin", losses) });
        stages.push({ op: "limit", n: { kind: "binary", op: "-",
          left: qExpr(b2!, "gremlin", losses), right: qExpr(a!, "gremlin", losses) } });
        break;
      }
      case "count":
        stages.push({ op: "count" });
        break;
      case "dedup":
        stages.push({ op: "distinct", columns: [{ expr: name(currentVar) }] });
        break;
      case "order":
        // order().by('age', desc) — by() arrives as its own step
        break;
      case "by": {
        const parts = splitTopQ(step.arg, ",");
        const key = unquote(parts[0]!);
        stages.push({ op: "sort", keys: [{ expr: /^[A-Za-z_][\w]*$/.test(key)
          ? { kind: "member", object: name(currentVar), name: key } as Expr
          : qExpr(parts[0]!, "gremlin", losses),
          desc: /desc/i.test(parts[1] ?? "") }] });
        break;
      }
      case "groupCount":
        stages.push({ op: "aggregate", by: [name(currentVar)],
          aggs: [{ name: "count", expr: call("count", []) }] });
        break;
      case "where": case "filter":
        losses.t2(`gremlin/${step.name}`,
          `${step.name}(<traversal>) is native-only in this subset`);
        stages.push({ op: "native", source: step.arg });
        break;
      default:
        losses.t2(`gremlin/${step.name}`,
          `.${step.name}() step is native-only in this subset`);
        stages.push({ op: "native", source: `.${step.name}(${step.arg})` });
    }
  }
  return liftQuery(q, losses);
}

function emitGremlin(q: Query, losses: Losses): string {
  if (q.kind === "metric" || q.kind === "logs") {
    losses.t2("gremlin/timeseries", "time-series query has no Gremlin form");
    return "// slop T2 gremlin/timeseries\n";
  }
  const e = (x: Expr) => renderQExpr(x, { ...CYPHER_EXPR }, "gremlin", losses);
  const parts = ["g.V()"];
  const label = q.label ?? (q.kind === "table" ? q.source : undefined);
  if (label) parts.push(`hasLabel('${label}')`);
  const predOf = (op: string) => ({ ">": "gt", ">=": "gte", "<": "lt",
    "<=": "lte", "==": "eq", "!=": "neq" } as Record<string, string>)[op];
  for (const s of q.stages) {
    switch (s.op) {
      case "filter": {
        const w = s.where;
        if (w.kind === "binary" &&
            (w.left.kind === "member" || w.left.kind === "name") && predOf(w.op))
          parts.push(`has('${w.left.name}', ${predOf(w.op)}(${e(w.right)}))`);
        else if (w.kind === "binary" && w.op === "in" &&
                 (w.left.kind === "member" || w.left.kind === "name"))
          parts.push(`has('${w.left.name}', within(${w.right.kind === "array"
            ? w.right.items.map(e).join(", ") : e(w.right)}))`);
        else {
          losses.t2("gremlin/filter",
            "only member comparisons become has(); compound filters need where()");
          parts.push(`where(/* slop T2 gremlin/filter: ${e(w)} */)`);
        }
        break;
      }
      case "traverse":
        parts.push(`${s.dir === "both" ? "both" : s.dir}(${s.rel ? `'${s.rel}'` : ""})`);
        if (s.toLabel) parts.push(`hasLabel('${s.toLabel}')`);
        break;
      case "triple":
        losses.t1("gremlin/triple", "RDF triple lowered to has()/values()");
        if (s.o.kind === "name") parts.push(`values('${s.p.replace(/^[^:]*:/, "")}')`);
        else parts.push(`has('${s.p.replace(/^[^:]*:/, "")}', ${e(s.o)})`);
        break;
      case "project":
        parts.push(`values(${s.columns.map((c) =>
          `'${c.expr.kind === "member" ? c.expr.name : c.name ?? e(c.expr)}'`).join(", ")})`);
        break;
      case "distinct": parts.push("dedup()"); break;
      case "sort":
        for (const k of s.keys)
          parts.push(`order().by('${k.expr.kind === "member" ? k.expr.name : e(k.expr)}'${k.desc ? ", desc" : ""})`);
        break;
      case "limit": parts.push(`limit(${e(s.n)})`); break;
      case "offset":
        losses.t1("gremlin/offset", "offset emitted as range(offset, -1) is not exact; using skip via range");
        parts.push(`range(${e(s.n)}, -1)`);
        break;
      case "count": parts.push("count()"); break;
      case "aggregate":
        losses.t2("gremlin/aggregate",
          "aggregate stage needs group().by() chains, outside this subset");
        parts.push("groupCount(/* slop T2 gremlin/aggregate */)");
        break;
      default:
        losses.t2(`gremlin/${s.op}`, `${s.op} stage has no Gremlin form`);
        parts.push(`/* slop T2 gremlin/${s.op} */`);
    }
  }
  return parts.join(".") + "\n";
}

// --------------------------------------------------------------------- KQL
function liftKql(source: string) {
  const losses = new Losses();
  const stages: QStage[] = [];
  const parts = splitTopQ(source.replace(/\/\/[^\n]*/g, ""), "|");
  if (!parts.length) throw new Error("kql: empty query");
  const q: Query = { kind: "table", source: parts[0]!.trim(), stages };
  if (!/^[A-Za-z_][\w]*$/.test(q.source!))
    throw new Error(`kql: unsupported source "${q.source}" (tabular source name expected)`);
  const cols = (body: string): QCol[] => splitTopQ(body, ",").map((part) => {
    const am = /^([A-Za-z_][\w]*)\s*=(?![=~])\s*([\s\S]+)$/.exec(part);
    return am ? { name: am[1]!, expr: qExpr(am[2]!, "kql", losses) }
      : { expr: qExpr(part, "kql", losses) };
  });
  for (const part of parts.slice(1)) {
    const m = /^([A-Za-z][\w-]*)\b\s*([\s\S]*)$/.exec(part);
    if (!m) throw new Error(`kql: unsupported operator "${part}"`);
    const op = m[1]!.toLowerCase(), body = m[2]!.trim();
    switch (op) {
      case "where":
        stages.push({ op: "filter", where: qExpr(
          body.replace(/=~/g, "==").replace(/!~/g, "!=")
            .replace(/\bcontains\b/g, "contains"), "kql", losses) });
        break;
      case "project": case "project-away":
        if (op === "project-away") {
          losses.t2("kql/project-away", "project-away (drop columns) has no IR form");
          stages.push({ op: "native", source: part });
        } else stages.push({ op: "project", columns: cols(body) });
        break;
      case "extend": stages.push({ op: "extend", columns: cols(body) }); break;
      case "summarize": {
        const byAt = body.search(/\bby\b/);
        const aggBody = byAt >= 0 ? body.slice(0, byAt).trim() : body;
        const byBody = byAt >= 0 ? body.slice(byAt + 2).trim() : "";
        stages.push({ op: "aggregate",
          by: byBody ? splitTopQ(byBody, ",").map((b) => {
            const bm = /^([A-Za-z_][\w]*)\s*=(?![=~])\s*([\s\S]+)$/.exec(b);
            return qExpr(bm ? bm[2]! : b, "kql", losses);
          }) : [],
          aggs: aggBody ? cols(aggBody) : [{ expr: call("count", []) }] });
        break;
      }
      case "sort": case "order":
        stages.push({ op: "sort", keys: splitTopQ(body.replace(/^by\b/, ""), ",")
          .map((part2) => {
            const dm = /^([\s\S]+?)\s+(desc|asc)$/i.exec(part2);
            return dm ? { expr: qExpr(dm[1]!, "kql", losses),
                desc: dm[2]!.toLowerCase() === "desc" }
              : { expr: qExpr(part2, "kql", losses) };
          }) });
        break;
      case "take": case "limit":
        stages.push({ op: "limit", n: qExpr(body, "kql", losses) });
        break;
      case "distinct":
        stages.push({ op: "distinct", columns: cols(body) });
        break;
      case "count": stages.push({ op: "count" }); break;
      case "mv-expand": {
        const um = /^([A-Za-z_][\w]*)(?:\s+to\s+typeof\(\w+\))?$/.exec(body);
        if (!um) throw new Error(`kql: unsupported mv-expand "${body}"`);
        stages.push({ op: "unwind", expr: name(um[1]!), as: um[1]! });
        break;
      }
      case "top": {
        const tm = /^(\d+)\s+by\s+([\s\S]+?)(?:\s+(desc|asc))?$/.exec(body);
        if (!tm) throw new Error(`kql: unsupported top "${body}"`);
        stages.push({ op: "sort", keys: [{ expr: qExpr(tm[2]!, "kql", losses),
          desc: tm[3]?.toLowerCase() !== "asc" }] });
        stages.push({ op: "limit", n: int(parseInt(tm[1]!)) });
        break;
      }
      default:
        losses.t2(`kql/${op}`, `| ${op} is native-only in this subset`);
        stages.push({ op: "native", source: part });
    }
  }
  return liftQuery(q, losses);
}

function emitKql(qIn: Query, losses: Losses): string {
  const q = tabular(qIn, "kql", losses);
  if (!q) return "// slop T2 kql (see loss report)\n";
  const e = (x: Expr) => renderQExpr(x, KQL_EXPR, "kql", losses);
  if (!q.source)
    losses.t1("kql/source", "no source table in IR; emitted placeholder Table");
  const lines = [q.source ?? "Table"];
  for (const s of q.stages) {
    switch (s.op) {
      case "filter": lines.push(`| where ${e(s.where)}`); break;
      case "project":
        lines.push("| project " + s.columns.map((c) =>
          c.name && !(c.expr.kind === "name" && c.expr.name === c.name)
            ? `${c.name} = ${e(c.expr)}` : e(c.expr)).join(", "));
        break;
      case "extend":
        lines.push("| extend " + s.columns.map((c) =>
          `${c.name ?? "x"} = ${e(c.expr)}`).join(", "));
        break;
      case "distinct":
        lines.push("| distinct " + s.columns.map((c) => e(c.expr)).join(", "));
        break;
      case "aggregate":
        lines.push("| summarize " +
          (s.aggs.length ? s.aggs.map((c) =>
            (c.name ? `${c.name} = ` : "") + e(c.expr)).join(", ") : "count()") +
          (s.by.length ? ` by ${s.by.map(e).join(", ")}` : ""));
        break;
      case "sort":
        lines.push("| sort by " + s.keys.map((k) =>
          e(k.expr) + (k.desc ? " desc" : " asc")).join(", "));
        break;
      case "limit": lines.push(`| take ${e(s.n)}`); break;
      case "offset":
        losses.t2("kql/offset", "KQL has no offset operator in this subset");
        lines.push("// slop T2 kql/offset");
        break;
      case "unwind":
        lines.push(`| mv-expand ${e(s.expr)}`); break;
      case "count": lines.push("| count"); break;
      default:
        losses.t2(`kql/${s.op}`, `${s.op} stage has no KQL form`);
        lines.push(`// slop T2 kql/${s.op}`);
    }
  }
  return lines.join("\n") + "\n";
}

// ------------------------------------------------------------- PromQL/LogQL
function parseMatchers(body: string): Record<string, [string, string]> {
  const out: Record<string, [string, string]> = {};
  for (const part of splitTopQ(body, ",")) {
    const m = /^([A-Za-z_][\w]*)\s*(=~|!~|!=|=)\s*"([^"]*)"$/.exec(part);
    if (!m) throw new Error(`unsupported label matcher "${part}"`);
    out[m[1]!] = [m[2]!, m[3]!];
  }
  return out;
}
const matcherStr = (mm?: Record<string, [string, string]>) =>
  mm && Object.keys(mm).length
    ? `{${Object.entries(mm).map(([k, [op, v]]) => `${k}${op}"${v}"`).join(", ")}}`
    : "";

function liftPromql(source: string) {
  const losses = new Losses();
  const stages: QStage[] = [];
  let src = source.trim();
  // aggregate wrapper: sum by (job) ( … ) / sum( … ) / topk(5, …)
  let agg: { fn: string; by?: string[]; without?: boolean } | null = null;
  const aggRe = /^(sum|avg|min|max|count|stddev|stdvar|group|topk|bottomk|quantile)\s*(?:by\s*\(([^)]*)\)|without\s*\(([^)]*)\))?\s*\(([\s\S]*)\)$/;
  let am: RegExpExecArray | null;
  while ((am = aggRe.exec(src))) {
    const fn = am[1]!;
    let inner = am[4]!.trim();
    if (fn === "topk" || fn === "bottomk" || fn === "quantile") {
      const [k, rest] = splitTopQ(inner, ",");
      stages.unshift({ op: "limit", n: qExpr(k!, "promql", losses) });
      inner = rest!;
      losses.t1(`promql/${fn}`, `${fn} lowered to aggregate + limit; ranking semantics approximated`);
    }
    agg = { fn, by: (am[2] ?? am[3])?.split(",").map((s) => s.trim()).filter(Boolean),
      without: !!am[3] };
    src = inner;
    break;
  }
  // rate-like function over range vector
  const rateRe = /^(rate|irate|increase|delta|deriv|avg_over_time|sum_over_time|min_over_time|max_over_time|count_over_time|last_over_time|present_over_time|changes|resets)\s*\(([\s\S]*)\)$/;
  let rateFn: string | null = null;
  const rm = rateRe.exec(src);
  if (rm) { rateFn = rm[1]!; src = rm[2]!.trim(); }
  if (/^(histogram_quantile|label_replace|label_join|predict_linear|holt_winters|sort|sort_desc|absent|scalar|vector|time|timestamp)\b/.test(src)) {
    losses.t2("promql/function",
      "histogram/label/scalar functions are native-only in this subset");
    return liftQuery({ kind: "metric", stages: [{ op: "native", source: src }] }, losses);
  }
  // selector: metric{matchers}[window] offset 5m  (> 0 filter)
  const sel = /^([A-Za-z_:][\w:]*)?\s*(?:\{([^}]*)\})?\s*(?:\[([^\]]+)\])?\s*(?:offset\s+([\w]+))?\s*(?:(>=|<=|==|!=|>|<)\s*([\d.]+))?$/
    .exec(src);
  if (!sel || (!sel[1] && !sel[2]))
    throw new Error(`promql: unsupported expression "${source.trim()}"`);
  const q: Query = { kind: "metric", source: sel[1],
    matchers: sel[2] ? parseMatchers(sel[2]) : undefined, stages };
  if (sel[4])
    losses.t1("promql/offset", `offset ${sel[4]} dropped; IR has no time-shift stage`);
  if (sel[3]) stages.push(rateFn
    ? { op: "rate", window: sel[3]!, fn: rateFn }
    : { op: "range", window: sel[3]! });
  else if (rateFn)
    throw new Error(`promql: ${rateFn}() needs a range vector [window]`);
  if (agg)
    stages.push({ op: "aggregate",
      by: (agg.by ?? []).map((b) => name(b)),
      aggs: [{ name: agg.fn, expr: call(agg.fn, [name(sel[1] ?? "value")]) }] });
  if (sel[5])
    stages.push({ op: "filter", where: { kind: "binary", op: sel[5]!,
      left: name(sel[1] ?? "value"), right: qExpr(sel[6]!, "promql", losses) } });
  return liftQuery(q, losses);
}

function emitPromql(q: Query, losses: Losses): string {
  if (q.kind !== "metric" && q.kind !== "logs") {
    losses.t2("promql/tabular",
      "tabular/graph query has no PromQL form (no metric selector in IR)");
    return "# slop T2 promql/tabular\n";
  }
  let expr = `${q.source ?? ""}${matcherStr(q.matchers)}`;
  for (const s of q.stages) {
    switch (s.op) {
      case "range": expr += `[${s.window}]`; break;
      case "rate": expr = `${s.fn}(${expr}[${s.window}])`; break;
      case "aggregate": {
        const fn = s.aggs[0]?.name ?? "sum";
        const by = s.by.map((b) => b.kind === "name" ? b.name : "").filter(Boolean);
        expr = `${fn}${by.length ? ` by (${by.join(", ")})` : ""} (${expr})`;
        break;
      }
      case "filter":
        if (s.where.kind === "binary")
          expr += ` ${s.where.op} ${renderQExpr(s.where.right, KQL_EXPR, "promql", losses)}`;
        else {
          losses.t2("promql/filter", "only comparison filters emit as PromQL");
          expr += " /* slop T2 promql/filter */";
        }
        break;
      case "limit":
        losses.t1("promql/limit", "limit emitted as topk; ranking by value assumed");
        expr = `topk(${renderQExpr(s.n, KQL_EXPR, "promql", losses)}, ${expr})`;
        break;
      case "lineFilter": case "parse":
        losses.t2(`promql/${s.op}`, "log pipeline stages have no PromQL form");
        break;
      default:
        losses.t2(`promql/${s.op}`, `${s.op} stage has no PromQL form`);
    }
  }
  return expr + "\n";
}

function liftLogql(source: string) {
  const losses = new Losses();
  const stages: QStage[] = [];
  let src = source.trim();
  let agg: { fn: string; by?: string[] } | null = null;
  const am = /^(sum|avg|min|max|count|topk|bottomk)\s*(?:by\s*\(([^)]*)\)|without\s*\(([^)]*)\))?\s*\(([\s\S]*)\)$/.exec(src);
  if (am) {
    agg = { fn: am[1]!, by: (am[2] ?? am[3])?.split(",").map((s) => s.trim()).filter(Boolean) };
    src = am[4]!.trim();
  }
  let rateFn: string | null = null;
  const rm = /^(rate|count_over_time|bytes_over_time|bytes_rate|avg_over_time|sum_over_time|min_over_time|max_over_time|stddev_over_time|stdvar_over_time|quantile_over_time)\s*\(([\s\S]*)\)$/.exec(src);
  if (rm) { rateFn = rm[1]!; src = rm[2]!.trim(); }
  const sel = /^\{([^}]*)\}\s*([\s\S]*)$/.exec(src);
  if (!sel) throw new Error(`logql: expected a stream selector {…}, got "${source.trim()}"`);
  const q: Query = { kind: "logs", matchers: parseMatchers(sel[1]!), stages };
  let rest = sel[2]!.trim();
  const rangeM = /\[([^\]]+)\]\s*$/.exec(rest) ??
    /^\[([^\]]+)\]\s*/.exec(rest);
  if (rangeM) rest = rest.replace(rangeM[0], "").trim();
  const pipeParts = splitTopQ(rest, "|");
  for (const part of pipeParts) {
    const p = part.trim();
    if (!p) continue;
    let mm: RegExpExecArray | null;
    if ((mm = /^(=~|!~|!=|=)\s*"([^"]*)"$/.exec(p)))
      stages.push({ op: "lineFilter",
        mode: { "=": "|=", "!=": "!=", "=~": "|~", "!~": "!~" }[mm[1]!]!,
        value: mm[2]! });
    else if (/^(json|logfmt|regexp|pattern|unpack)\b/.test(p)) {
      const fmt = p.split(/\s+/)[0]!;
      if (fmt === "json" || fmt === "logfmt")
        stages.push({ op: "parse", format: fmt });
      else {
        losses.t2(`logql/${fmt}`, `| ${fmt} parser is native-only in this subset`);
        stages.push({ op: "native", source: p });
      }
    } else if (/^(line_format|label_format|drop|keep|decolorize)\b/.test(p)) {
      losses.t2(`logql/${p.split(/\s+/)[0]}`,
        `| ${p.split(/\s+/)[0]} is native-only in this subset`);
      stages.push({ op: "native", source: p });
    } else if (/^[A-Za-z_][\w]*\s*(>=|<=|==|!=|=~|!~|>|<)/.test(p))
      stages.push({ op: "filter", where: qExpr(p.replace(/=~/g, "=="), "logql", losses) });
    else
      throw new Error(`logql: unsupported pipeline stage "${p}"`);
  }
  if (rangeM)
    stages.push(rateFn ? { op: "rate", window: rangeM[1]!, fn: rateFn }
      : { op: "range", window: rangeM[1]! });
  else if (rateFn)
    throw new Error(`logql: ${rateFn}() needs a range [window]`);
  if (agg)
    stages.push({ op: "aggregate", by: (agg.by ?? []).map((b) => name(b)),
      aggs: [{ name: agg.fn, expr: call(agg.fn, [name("value")]) }] });
  return liftQuery(q, losses);
}

function emitLogql(q: Query, losses: Losses): string {
  if (q.kind !== "logs" && q.kind !== "metric") {
    losses.t2("logql/tabular", "tabular/graph query has no LogQL form");
    return "# slop T2 logql/tabular\n";
  }
  if (q.kind === "metric" && q.source)
    losses.t1("logql/metric-name",
      `metric name ${q.source} dropped; LogQL selects by labels only`);
  let expr = matcherStr(q.matchers) || "{}";
  let suffix = "";
  for (const s of q.stages) {
    switch (s.op) {
      case "lineFilter":
        expr += ` ${s.mode} ${JSON.stringify(s.value)}`;
        break;
      case "parse": expr += ` | ${s.format}`; break;
      case "filter":
        expr += ` | ${renderQExpr(s.where, KQL_EXPR, "logql", losses)}`;
        break;
      case "range": suffix += `[${s.window}]`; break;
      case "rate": expr = `${s.fn}(${expr}${suffix}[${s.window}])`; suffix = ""; break;
      case "aggregate": {
        const fn = s.aggs[0]?.name ?? "sum";
        const by = s.by.map((b) => b.kind === "name" ? b.name : "").filter(Boolean);
        expr = `${fn}${by.length ? ` by (${by.join(", ")})` : ""} (${expr}${suffix})`;
        suffix = "";
        break;
      }
      default:
        losses.t2(`logql/${s.op}`, `${s.op} stage has no LogQL form`);
    }
  }
  return expr + suffix + "\n";
}

// ------------------------------------------------- MongoDB / Elasticsearch
/** JS-literal value (Mongo shell syntax) -> IR expr. $field -> field,
 *  {$gt: x} handled by callers. Throws on host calls (ObjectId etc). */
function mongoValue(e: Expr, losses: Losses): Expr {
  switch (e.kind) {
    case "name":
      return e.name.startsWith("$") ? name(e.name.slice(1)) : e;
    case "string":
      return e.value.startsWith("$") && /^\$[A-Za-z_][\w.]*$/.test(e.value)
        ? e.value.slice(1).split(".").reduce<Expr>(
            (o, p) => o.kind === "name" && o.name === "" ? name(p)
              : { kind: "member", object: o, name: p }, name(""))
        : e;
    case "array": return { ...e, items: e.items.map((i) => mongoValue(i, losses)) };
    case "map":
      return { ...e, entries: e.entries.map((en) =>
        ({ key: en.key, value: mongoValue(en.value, losses) })) };
    case "call": {
      const fn = e.callee.kind === "name" ? e.callee.name : "";
      if (fn.startsWith("$"))
        return call(fn.slice(1), e.args.map((a) => mongoValue(a, losses)));
      losses.t2(`mongodb/${fn || "call"}`,
        `host call ${fn}() in a pipeline is native-only in this subset`);
      return e;
    }
    case "binary":
      return { ...e, left: mongoValue(e.left, losses),
        right: mongoValue(e.right, losses) };
    case "member":
      return { ...e, object: mongoValue(e.object, losses) };
    default: return e;
  }
}

const MONGO_OPS: Record<string, string> = { $gt: ">", $gte: ">=", $lt: "<",
  $lte: "<=", $eq: "==", $ne: "!=", $in: "in", $nin: "not-in" };

/** Mongo match document -> filter expr (conjunction). */
function mongoMatch(doc: Expr, losses: Losses): Expr {
  if (doc.kind !== "map") throw new Error("mongodb: $match needs a document");
  const parts: Expr[] = [];
  for (const en of doc.entries) {
    const key = en.key.kind === "string" ? en.key.value : "";
    if (key === "$and" || key === "$or") {
      const subs = asArr(en.value).map((d) => mongoMatch(d, losses));
      parts.push(subs.reduce((l, r) => ({ kind: "binary",
        op: key === "$and" ? "&&" : "||", left: l, right: r } as Expr)));
      continue;
    }
    if (key.startsWith("$")) {
      losses.t2(`mongodb/${key}`, `${key} in $match is native-only in this subset`);
      continue;
    }
    const lhs = key.split(".").reduce<Expr>((o, p) =>
      o.kind === "name" && o.name === "" ? name(p)
        : { kind: "member", object: o, name: p }, name(""));
    const v = en.value;
    if (v.kind === "map" && v.entries.length &&
        v.entries.every((x) => x.key.kind === "string" &&
          (x.key.value as string).startsWith("$"))) {
      for (const opEn of v.entries) {
        const op = (opEn.key as Extract<Expr, { kind: "string" }>).value;
        if (MONGO_OPS[op])
          parts.push({ kind: "binary", op: MONGO_OPS[op]!, left: lhs,
            right: mongoValue(opEn.value, losses) });
        else if (op === "$exists")
          parts.push(call("defined", [lhs]));
        else if (op === "$regex")
          parts.push(call("matches", [lhs, mongoValue(opEn.value, losses)]));
        else {
          losses.t2(`mongodb/${op}`, `${op} is native-only in this subset`);
        }
      }
    } else
      parts.push({ kind: "binary", op: "==", left: lhs,
        right: mongoValue(v, losses) });
  }
  if (!parts.length) return { kind: "bool", value: true };
  return parts.reduce((l, r) => ({ kind: "binary", op: "&&", left: l, right: r } as Expr));
}

function parseJsLiteral(src: string, lang: string): Expr {
  const p = new Parser(lex(src), lang);
  p.keywords = { true: { kind: "bool", value: true },
    false: { kind: "bool", value: false }, null: { kind: "null" } };
  const e = p.parseExpr();
  if (!p.eof()) throw new Error(`${lang}: trailing input "${p.peek().value}"`);
  return e;
}

function liftMongo(source: string) {
  const losses = new Losses();
  const stages: QStage[] = [];
  const q: Query = { kind: "table", stages };
  let pipeline: Expr[] | null = null;
  const aggCall = /^\s*db\.([A-Za-z_][\w]*)\.(aggregate|find)\s*\(/.exec(source);
  if (aggCall) {
    q.source = aggCall[1]!;
    const open = source.indexOf("(", aggCall[0].length - 1);
    let depth = 0, quote = "", end = -1;
    for (let i = open; i < source.length; i++) {
      const c = source[i]!;
      if (quote) { if (c === "\\") i++; else if (c === quote) quote = ""; continue; }
      if (c === '"' || c === "'") quote = c;
      else if ("([{".includes(c)) depth++;
      else if (")]}".includes(c) && --depth === 0) { end = i; break; }
    }
    if (end < 0) throw new Error("mongodb: unbalanced parentheses");
    const argSrc = source.slice(open + 1, end);
    const rest = source.slice(end + 1);
    if (aggCall[2] === "find") {
      const doc = parseJsLiteral(argSrc || "{}", "mongodb");
      if (doc.kind === "map" && doc.entries.length)
        stages.push({ op: "filter", where: mongoMatch(doc, losses) });
      for (const cm of rest.matchAll(/\.(sort|limit|skip)\s*\(([^)]*)\)/g)) {
        if (cm[1] === "limit") stages.push({ op: "limit", n: qExpr(cm[2]!, "mongodb", losses) });
        else if (cm[1] === "skip") stages.push({ op: "offset", n: qExpr(cm[2]!, "mongodb", losses) });
        else {
          const sd = parseJsLiteral(cm[2]!, "mongodb");
          if (sd.kind === "map")
            stages.push({ op: "sort", keys: sd.entries.map((en) => ({
              expr: name(en.key.kind === "string" ? en.key.value : "x"),
              desc: en.value.kind === "unary" ||
                (en.value.kind === "int" && en.value.value < 0) })) });
        }
      }
      return liftQuery(q, losses);
    }
    const parsed = parseJsLiteral(argSrc, "mongodb");
    if (parsed.kind !== "array")
      throw new Error("mongodb: aggregate() needs a pipeline array");
    pipeline = parsed.items;
  } else {
    const parsed = parseJsLiteral(source, "mongodb");
    if (parsed.kind !== "array")
      throw new Error("mongodb: expected db.<collection>.aggregate([…]) or a pipeline array");
    pipeline = parsed.items;
  }
  for (const stage of pipeline) {
    if (stage.kind !== "map" || stage.entries.length !== 1)
      throw new Error("mongodb: each pipeline stage is a single-key document");
    const en = stage.entries[0]!;
    const op = en.key.kind === "string" ? en.key.value : "";
    const v = en.value;
    switch (op) {
      case "$match":
        stages.push({ op: "filter", where: mongoMatch(v, losses) });
        break;
      case "$project": case "$addFields": case "$set": {
        if (v.kind !== "map") throw new Error(`mongodb: ${op} needs a document`);
        const columns: QCol[] = [];
        for (const c of v.entries) {
          const key = c.key.kind === "string" ? c.key.value : "";
          if (c.value.kind === "int" && c.value.value === 0) {
            if (key !== "_id")
              losses.t1("mongodb/project-exclude",
                `excluding ${key} in $project is not modelled; inclusion list kept`);
            continue;
          }
          columns.push(c.value.kind === "int" && c.value.value === 1
            ? { expr: name(key) }
            : { name: key, expr: mongoValue(c.value, losses) });
        }
        stages.push({ op: op === "$project" ? "project" : "extend", columns });
        break;
      }
      case "$group": {
        if (v.kind !== "map") throw new Error("mongodb: $group needs a document");
        const by: Expr[] = [], aggs: QCol[] = [];
        for (const c of v.entries) {
          const key = c.key.kind === "string" ? c.key.value : "";
          if (key === "_id") {
            if (c.value.kind !== "null") by.push(mongoValue(c.value, losses));
          } else if (c.value.kind === "map" && c.value.entries.length === 1) {
            const acc = c.value.entries[0]!;
            const accName = acc.key.kind === "string" ? acc.key.value : "";
            const arg = mongoValue(acc.value, losses);
            aggs.push({ name: key, expr: accName === "$sum" &&
                arg.kind === "int" && arg.value === 1
              ? call("count", [])
              : call(accName.replace(/^\$/, ""), [arg]) });
          } else {
            losses.t2("mongodb/group-accumulator",
              `$group field ${key} is not a single accumulator`);
          }
        }
        stages.push({ op: "aggregate", by, aggs });
        break;
      }
      case "$sort": {
        if (v.kind !== "map") throw new Error("mongodb: $sort needs a document");
        stages.push({ op: "sort", keys: v.entries.map((c) => ({
          expr: name(c.key.kind === "string" ? c.key.value : "x"),
          desc: c.value.kind === "unary" ||
            (c.value.kind === "int" && c.value.value < 0) })) });
        break;
      }
      case "$limit": stages.push({ op: "limit", n: mongoValue(v, losses) }); break;
      case "$skip": stages.push({ op: "offset", n: mongoValue(v, losses) }); break;
      case "$unwind": {
        const path = v.kind === "string" ? v.value
          : asStr(mapGet(v, "path")) ?? "";
        stages.push({ op: "unwind",
          expr: mongoValue(str(path), losses),
          as: path.replace(/^\$/, "") });
        break;
      }
      case "$count":
        stages.push({ op: "count", as: asStr(v) });
        break;
      case "$facet": case "$lookup": case "$graphLookup": case "$merge":
      case "$out": case "$unionWith": case "$bucket": case "$sortByCount":
        losses.t2(`mongodb/${op}`, `${op} is native-only in this subset`);
        stages.push({ op: "native", source: op });
        break;
      default:
        losses.t2(`mongodb/${op}`, `${op} stage is native-only in this subset`);
        stages.push({ op: "native", source: op });
    }
  }
  return liftQuery(q, losses);
}

/** IR expr -> JSON-able Mongo value. */
function mongoJson(e: Expr, losses: Losses): unknown {
  switch (e.kind) {
    case "int": case "float": case "bool": case "string": return e.value;
    case "null": return null;
    case "name": return `$${e.name}`;
    case "member": {
      const o = mongoJson(e.object, losses);
      return typeof o === "string" && o.startsWith("$")
        ? `${o}.${e.name}` : `$${e.name}`;
    }
    case "array": return e.items.map((i) => mongoJson(i, losses));
    case "map": {
      const o: Record<string, unknown> = {};
      for (const en of e.entries)
        o[en.key.kind === "string" ? en.key.value : "?"] = mongoJson(en.value, losses);
      return o;
    }
    case "binary": {
      const ops: Record<string, string> = { "+": "$add", "-": "$subtract",
        "*": "$multiply", "/": "$divide", "%": "$mod", "==": "$eq",
        "!=": "$ne", ">": "$gt", ">=": "$gte", "<": "$lt", "<=": "$lte" };
      if (ops[e.op])
        return { [ops[e.op]!]: [mongoJson(e.left, losses), mongoJson(e.right, losses)] };
      losses.t2(`mongodb/op-${e.op}`, `operator ${e.op} has no Mongo expression form here`);
      return null;
    }
    case "unary": return { $not: [mongoJson(e.expr, losses)] };
    case "call": {
      const fn = e.callee.kind === "name" ? e.callee.name : "";
      if (fn === "count" && !e.args.length) return { $sum: 1 };
      return { [`$${fn}`]: e.args.length === 1
        ? mongoJson(e.args[0]!, losses)
        : e.args.map((a) => mongoJson(a, losses)) };
    }
    default:
      losses.t2(`mongodb/${e.kind}`, `${e.kind} expression has no Mongo form`);
      return null;
  }
}

/** Filter expr -> Mongo match document. */
function mongoMatchJson(e: Expr, losses: Losses): Record<string, unknown> {
  if (e.kind === "binary" && (e.op === "&&" || e.op === "||")) {
    const l = mongoMatchJson(e.left, losses), r = mongoMatchJson(e.right, losses);
    if (e.op === "||") return { $or: [l, r] };
    // merge conjuncts when keys do not collide
    const overlap = Object.keys(r).some((k) => k in l);
    return overlap ? { $and: [l, r] } : { ...l, ...r };
  }
  if (e.kind === "binary") {
    const field = e.left.kind === "name" ? e.left.name
      : e.left.kind === "member" ? e.left.name : null;
    if (field) {
      const ops: Record<string, string> = { ">": "$gt", ">=": "$gte",
        "<": "$lt", "<=": "$lte", "!=": "$ne", "in": "$in", "not-in": "$nin" };
      if (e.op === "==") return { [field]: mongoJson(e.right, losses) };
      if (ops[e.op]) return { [field]: { [ops[e.op]!]: mongoJson(e.right, losses) } };
    }
  }
  if (e.kind === "call" && e.callee.kind === "name" &&
      e.callee.name === "defined" && e.args[0]?.kind === "name")
    return { [e.args[0].name]: { $exists: true } };
  losses.t1("mongodb/match-expr",
    "compound filter emitted via $expr; index use may differ");
  return { $expr: mongoJson(e, losses) };
}

function emitMongo(qIn: Query, losses: Losses): string {
  const q = tabular(qIn, "mongodb", losses);
  if (!q) return "// slop T2 mongodb (see loss report)\n";
  const pipeline: unknown[] = [];
  for (const s of q.stages) {
    switch (s.op) {
      case "filter": pipeline.push({ $match: mongoMatchJson(s.where, losses) }); break;
      case "project": case "extend": {
        const doc: Record<string, unknown> = {};
        for (const c of s.columns) {
          const key = c.name ?? (c.expr.kind === "name" ? c.expr.name
            : c.expr.kind === "member" ? c.expr.name : "x");
          doc[key] = c.expr.kind === "name" && c.expr.name === key
            ? 1 : mongoJson(c.expr, losses);
        }
        pipeline.push({ [s.op === "project" ? "$project" : "$addFields"]: doc });
        break;
      }
      case "distinct": {
        const doc: Record<string, unknown> = { _id: s.columns.length === 1
          ? mongoJson(s.columns[0]!.expr, losses)
          : Object.fromEntries(s.columns.map((c) => [
              c.name ?? (c.expr.kind === "name" ? c.expr.name : "x"),
              mongoJson(c.expr, losses)])) };
        pipeline.push({ $group: doc });
        losses.t1("mongodb/distinct",
          "distinct lowered to $group by the columns; result shape is {_id: …}");
        break;
      }
      case "aggregate": {
        const doc: Record<string, unknown> = {
          _id: s.by.length === 0 ? null
            : s.by.length === 1 ? mongoJson(s.by[0]!, losses)
            : Object.fromEntries(s.by.map((b) => [
                b.kind === "name" ? b.name : "key", mongoJson(b, losses)])),
        };
        for (const c of s.aggs)
          doc[c.name ?? "value"] = mongoJson(c.expr, losses);
        pipeline.push({ $group: doc });
        break;
      }
      case "sort":
        pipeline.push({ $sort: Object.fromEntries(s.keys.map((k) => [
          k.expr.kind === "name" ? k.expr.name
            : k.expr.kind === "member" ? k.expr.name : "x",
          k.desc ? -1 : 1])) });
        break;
      case "limit":
        pipeline.push({ $limit: s.n.kind === "int" ? s.n.value
          : mongoJson(s.n, losses) });
        break;
      case "offset":
        pipeline.push({ $skip: s.n.kind === "int" ? s.n.value
          : mongoJson(s.n, losses) });
        break;
      case "unwind":
        pipeline.push({ $unwind: mongoJson(s.expr, losses) });
        break;
      case "count": pipeline.push({ $count: s.as ?? "count" }); break;
      default:
        losses.t2(`mongodb/${s.op}`, `${s.op} stage has no Mongo form`);
    }
  }
  const body = JSON.stringify(pipeline, null, 2);
  return q.source ? `db.${q.source}.aggregate(${body})\n` : `${body}\n`;
}

// ------------------------------------------------------------ Elasticsearch
function elasticFilter(e: Expr, losses: Losses): unknown {
  if (e.kind === "binary" && (e.op === "&&" || e.op === "||")) {
    const l = elasticFilter(e.left, losses), r = elasticFilter(e.right, losses);
    const flatten = (x: unknown, key: string): unknown[] =>
      x && typeof x === "object" && "bool" in (x as Record<string, unknown>) &&
      Array.isArray(((x as Record<string, unknown>).bool as Record<string, unknown>)[key])
        ? ((x as Record<string, unknown>).bool as Record<string, unknown[]>)[key]!
        : [x];
    return e.op === "&&"
      ? { bool: { must: [...flatten(l, "must"), ...flatten(r, "must")] } }
      : { bool: { should: [...flatten(l, "should"), ...flatten(r, "should")],
          minimum_should_match: 1 } };
  }
  if (e.kind === "unary" && e.op === "!")
    return { bool: { must_not: [elasticFilter(e.expr, losses)] } };
  if (e.kind === "binary") {
    const field = e.left.kind === "name" ? e.left.name
      : e.left.kind === "member" ? e.left.name : null;
    if (field) {
      const v = e.right.kind === "string" || e.right.kind === "int" ||
        e.right.kind === "float" || e.right.kind === "bool"
        ? e.right.value : null;
      if (e.op === "==" && v !== null) return { term: { [field]: v } };
      if (e.op === "in" && e.right.kind === "array")
        return { terms: { [field]: e.right.items.map((i) =>
          i.kind === "string" || i.kind === "int" ? i.value : null) } };
      const rangeOps: Record<string, string> = { ">": "gt", ">=": "gte",
        "<": "lt", "<=": "lte" };
      if (rangeOps[e.op] && v !== null)
        return { range: { [field]: { [rangeOps[e.op]!]: v } } };
      if (e.op === "!=" && v !== null)
        return { bool: { must_not: [{ term: { [field]: v } }] } };
    }
  }
  if (e.kind === "call" && e.callee.kind === "name") {
    const fn = e.callee.name;
    if (fn === "defined" && e.args[0]?.kind === "name")
      return { exists: { field: e.args[0].name } };
    if ((fn === "match" || fn === "matches") && e.args.length === 2 &&
        e.args[0]!.kind === "name" && e.args[1]!.kind === "string")
      return { match: { [e.args[0].name]: e.args[1].value } };
    if (fn === "contains" && e.args.length === 2 &&
        e.args[0]!.kind === "name" && e.args[1]!.kind === "string")
      return { wildcard: { [e.args[0].name]: `*${e.args[1].value}*` } };
  }
  losses.t2("elasticsearch/filter",
    "filter expression has no term/range/bool form in this subset");
  return { match_none: {} };
}

function elasticMatchToExpr(doc: Record<string, unknown>, losses: Losses): Expr {
  const keys = Object.keys(doc);
  if (keys.length !== 1) {
    losses.t2("elasticsearch/query", "multi-key query object outside subset");
    return { kind: "bool", value: true };
  }
  const kind = keys[0]!, v = doc[kind] as Record<string, unknown>;
  const fieldOf = (o: Record<string, unknown>) => Object.keys(o)[0]!;
  const lit = (x: unknown): Expr => typeof x === "string" ? str(x)
    : typeof x === "number" ? (Number.isInteger(x) ? int(x) : { kind: "float", value: x })
    : typeof x === "boolean" ? { kind: "bool", value: x } : { kind: "null" };
  switch (kind) {
    case "term": case "match_phrase": {
      const f = fieldOf(v);
      const val = v[f];
      return { kind: "binary", op: "==", left: name(f),
        right: lit(val && typeof val === "object"
          ? (val as Record<string, unknown>).value : val) };
    }
    case "match": {
      const f = fieldOf(v);
      const val = v[f];
      return call("match", [name(f), lit(val && typeof val === "object"
        ? (val as Record<string, unknown>).query : val)]);
    }
    case "terms": {
      const f = fieldOf(v);
      return { kind: "binary", op: "in", left: name(f),
        right: { kind: "array", items: (v[f] as unknown[]).map(lit) } };
    }
    case "range": {
      const f = fieldOf(v);
      const ops: Record<string, string> = { gt: ">", gte: ">=", lt: "<", lte: "<=" };
      const parts = Object.entries(v[f] as Record<string, unknown>)
        .filter(([op]) => ops[op])
        .map(([op, val]) => ({ kind: "binary", op: ops[op]!,
          left: name(f), right: lit(val) } as Expr));
      return parts.reduce((l, r) => ({ kind: "binary", op: "&&", left: l, right: r } as Expr));
    }
    case "exists":
      return call("defined", [name(String(v.field))]);
    case "wildcard": {
      const f = fieldOf(v);
      return call("contains", [name(f),
        str(String(v[f]).replace(/^\*|\*$/g, ""))]);
    }
    case "bool": {
      const parts: Expr[] = [];
      for (const sub of [...((v.must as unknown[]) ?? []),
                          ...((v.filter as unknown[]) ?? [])])
        parts.push(elasticMatchToExpr(sub as Record<string, unknown>, losses));
      const should = (v.should as unknown[]) ?? [];
      if (should.length)
        parts.push(should.map((s) =>
          elasticMatchToExpr(s as Record<string, unknown>, losses))
          .reduce((l, r) => ({ kind: "binary", op: "||", left: l, right: r } as Expr)));
      for (const sub of ((v.must_not as unknown[]) ?? []))
        parts.push({ kind: "unary", op: "!",
          expr: elasticMatchToExpr(sub as Record<string, unknown>, losses) });
      return parts.length
        ? parts.reduce((l, r) => ({ kind: "binary", op: "&&", left: l, right: r } as Expr))
        : { kind: "bool", value: true };
    }
    case "match_all": return { kind: "bool", value: true };
    default:
      losses.t2(`elasticsearch/${kind}`,
        `${kind} query is native-only in this subset`);
      return { kind: "bool", value: true };
  }
}

function liftElastic(source: string) {
  const losses = new Losses();
  let doc: Record<string, unknown>;
  try { doc = JSON.parse(source) as Record<string, unknown>; }
  catch { throw new Error("elasticsearch: expected a JSON query DSL document"); }
  const stages: QStage[] = [];
  const q: Query = { kind: "table", stages };
  if (typeof doc.index === "string") q.source = doc.index;
  const body = (doc.body && typeof doc.body === "object"
    ? doc.body : doc) as Record<string, unknown>;
  if (body.query && typeof body.query === "object") {
    const where = elasticMatchToExpr(body.query as Record<string, unknown>, losses);
    if (!(where.kind === "bool" && where.value === true))
      stages.push({ op: "filter", where });
  }
  if (Array.isArray(body._source))
    stages.push({ op: "project", columns: (body._source as string[])
      .map((f) => ({ expr: name(f) })) });
  const aggs = (body.aggs ?? body.aggregations) as
    Record<string, Record<string, unknown>> | undefined;
  if (aggs) {
    const by: Expr[] = [], aggCols: QCol[] = [];
    for (const [aggName, aggDef] of Object.entries(aggs)) {
      const kind = Object.keys(aggDef)[0]!;
      const def = aggDef[kind] as Record<string, unknown>;
      if (kind === "terms" && typeof def.field === "string")
        by.push(name(def.field));
      else if (["avg", "sum", "min", "max", "value_count", "cardinality"].includes(kind))
        aggCols.push({ name: aggName, expr: call(
          kind === "value_count" ? "count" : kind,
          [name(String(def.field))]) });
      else {
        losses.t2(`elasticsearch/agg-${kind}`,
          `${kind} aggregation is native-only in this subset`);
        stages.push({ op: "native", source: `agg ${aggName}` });
      }
      if (aggDef.aggs)
        losses.t1("elasticsearch/nested-aggs",
          "nested sub-aggregations flattened into the top level");
    }
    if (by.length || aggCols.length)
      stages.push({ op: "aggregate", by, aggs: aggCols });
  }
  if (Array.isArray(body.sort))
    stages.push({ op: "sort", keys: (body.sort as unknown[]).map((s) => {
      if (typeof s === "string") return { expr: name(s) };
      const o = s as Record<string, unknown>;
      const f = Object.keys(o)[0]!;
      const v = o[f];
      const order = typeof v === "string" ? v
        : (v as Record<string, unknown>)?.order;
      return { expr: name(f), desc: order === "desc" };
    }) });
  if (typeof body.size === "number")
    stages.push({ op: "limit", n: int(body.size) });
  if (typeof body.from === "number" && body.from > 0)
    stages.push({ op: "offset", n: int(body.from) });
  for (const key of Object.keys(body))
    if (!["query", "_source", "aggs", "aggregations", "sort", "size",
          "from", "index", "body"].includes(key)) {
      losses.t2(`elasticsearch/${key}`,
        `"${key}" in the DSL body is native-only in this subset`);
      stages.push({ op: "native", source: key });
    }
  return liftQuery(q, losses);
}

function emitElastic(qIn: Query, losses: Losses): string {
  const q = tabular(qIn, "elasticsearch", losses);
  if (!q) return '{ "query": { "match_none": {} } }\n';
  if (q.source)
    losses.t1("elasticsearch/index",
      `source "${q.source}" is the index name; it is not part of the DSL body`);
  const body: Record<string, unknown> = {};
  const filters: unknown[] = [];
  for (const s of q.stages) {
    switch (s.op) {
      case "filter": filters.push(elasticFilter(s.where, losses)); break;
      case "project":
        body._source = s.columns.map((c) =>
          c.name ?? (c.expr.kind === "name" ? c.expr.name
            : c.expr.kind === "member" ? c.expr.name : "x"));
        if (s.columns.some((c) => c.expr.kind !== "name" && c.expr.kind !== "member"))
          losses.t1("elasticsearch/project",
            "computed columns cannot be _source fields; names kept only");
        break;
      case "extend":
        losses.t2("elasticsearch/extend",
          "computed fields need runtime_mappings/script_fields, outside this subset");
        break;
      case "distinct":
        body.aggs = Object.fromEntries(s.columns.map((c, i) => [
          `distinct_${i}`, { terms: { field: c.expr.kind === "name"
            ? c.expr.name : "x" } }]));
        body.size = 0;
        break;
      case "aggregate": {
        const aggs: Record<string, unknown> = {};
        s.by.forEach((b, i) => {
          aggs[`by_${b.kind === "name" ? b.name : i}`] =
            { terms: { field: b.kind === "name" ? b.name : "x" } };
        });
        for (const c of s.aggs) {
          const fn = c.expr.kind === "call" && c.expr.callee.kind === "name"
            ? c.expr.callee.name : "value_count";
          const field = c.expr.kind === "call" && c.expr.args[0]?.kind === "name"
            ? c.expr.args[0].name : "x";
          aggs[c.name ?? fn] = { [fn === "count" ? "value_count" : fn]: { field } };
        }
        body.aggs = aggs;
        if (body.size === undefined) body.size = 0;
        break;
      }
      case "sort":
        body.sort = s.keys.map((k) => ({
          [k.expr.kind === "name" ? k.expr.name
            : k.expr.kind === "member" ? k.expr.name : "x"]:
            k.desc ? "desc" : "asc" }));
        break;
      case "limit":
        body.size = s.n.kind === "int" ? s.n.value : 10;
        break;
      case "offset":
        body.from = s.n.kind === "int" ? s.n.value : 0;
        break;
      case "count":
        body.size = 0;
        losses.t1("elasticsearch/count",
          "count emitted as size:0 (total hits); track_total_hits may be needed");
        break;
      case "unwind":
        losses.t2("elasticsearch/unwind",
          "unwind needs nested fields, outside this subset");
        break;
      default:
        losses.t2(`elasticsearch/${s.op}`, `${s.op} stage has no DSL form`);
    }
  }
  body.query = filters.length === 0 ? { match_all: {} }
    : filters.length === 1 ? filters[0]
    : { bool: { must: filters } };
  // stable key order: query first
  const ordered: Record<string, unknown> = { query: body.query };
  for (const k of ["_source", "aggs", "sort", "from", "size"])
    if (k in body) ordered[k] = body[k];
  return JSON.stringify(ordered, null, 2) + "\n";
}

// ------------------------------------------------------------------ presets
const QSEM: Semantics = { intOverflow: "wrap", division: "float",
  truthiness: "strict-bool", null: "null", string: "utf8",
  async: "none", memory: "gc" };

function queryPreset(id: string, presetName: string, extensions: string[],
  lift: (src: string) => { module: Module; losses: Losses },
  emitQ: (q: Query, losses: Losses) => string) {
  return definePreset({
    schema: "slop.preset/1", id: `lang/${id}`, name: presetName,
    extensions, semantics: QSEM, lift,
    emit(module) {
      const losses = new Losses();
      const q = moduleQuery(module, id, losses);
      return { code: q ? emitQ(q, losses) : "", losses };
    },
  });
}

export const cypher = queryPreset("cypher", "Cypher", ["cypher", "cyp"],
  liftCypher, emitCypher);
export const sparql = queryPreset("sparql", "SPARQL", ["rq", "sparql"],
  liftSparql, emitSparql);
export const gremlin = queryPreset("gremlin", "Gremlin", ["gremlin"],
  liftGremlin, emitGremlin);
export const kql = queryPreset("kql", "Kusto Query Language", ["kql", "csl"],
  liftKql, emitKql);
export const promql = queryPreset("promql", "PromQL", ["promql"],
  liftPromql, emitPromql);
export const logql = queryPreset("logql", "LogQL", [],
  liftLogql, emitLogql);
export const mongodbAggregation = queryPreset("mongodb-aggregation",
  "MongoDB Aggregation", [], liftMongo, emitMongo);
export const elasticsearchDsl = queryPreset("elasticsearch-dsl",
  "Elasticsearch Query DSL", [], liftElastic, emitElastic);

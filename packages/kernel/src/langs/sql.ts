import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { definePreset } from "../preset";
import { indent } from "../emit";

// SQL preset (Postgres-flavoured). CREATE TABLE -> struct, CREATE TYPE AS
// ENUM -> enum, CREATE FUNCTION (plpgsql / sql body) -> fn, and queries /
// DML -> structured IR calls that emit back to SQL:
//   select({columns: [...], from: "users", where: (age > 18), limit: 10})
//   insert({table: "users", values: {name: "x"}})
//   update({table: "users", set: {...}, where: ...})  delete({table, where})
// CASE -> caseWhen(cond, then, else). || concat -> +, IS NULL -> == null,
// IN list -> binary `in`, LIKE -> like(a, pat), CAST -> str/int/float/bool.
// CTEs, subqueries, UNION, transactions, DDL beyond table/type/domain/
// function/view: T2, never silently dropped. Three-valued NULL logic is
// not modelled (semantics block reports the delta cross-language).

type Tok = { kind: "ident" | "num" | "str" | "op" | "punct" | "eof";
  value: string; line: number; quoted?: boolean };

function lexSql(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0, line = 1;
  const adv = (n: number) => { for (let k = 0; k < n; k++) { if (src[i] === "\n") line++; i++; } };
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { adv(1); continue; }
    const startLine = line;
    if (src.startsWith("--", i)) { while (i < src.length && src[i] !== "\n") adv(1); continue; }
    if (src.startsWith("/*", i)) {
      const end = src.indexOf("*/", i + 2);
      adv((end < 0 ? src.length : end + 2) - i); continue;
    }
    const dollar = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(src.slice(i));
    if (dollar) {
      const tag = dollar[0];
      const end = src.indexOf(tag, i + tag.length);
      const body = end < 0 ? src.slice(i + tag.length) : src.slice(i + tag.length, end);
      adv((end < 0 ? src.length : end + tag.length) - i);
      toks.push({ kind: "str", value: body, line: startLine });
      continue;
    }
    if (c === "$" && /[0-9]/.test(src[i + 1] ?? "")) {
      let n = ""; adv(1);
      while (/[0-9]/.test(src[i] ?? "")) { n += src[i]; adv(1); }
      toks.push({ kind: "ident", value: `arg${n}`, line: startLine });
      continue;
    }
    if (c === "'") {
      adv(1); let val = "";
      while (i < src.length) {
        if (src[i] === "'") {
          if (src[i + 1] === "'") { val += "'"; adv(2); continue; }
          adv(1); break;
        }
        val += src[i]; adv(1);
      }
      toks.push({ kind: "str", value: val, line: startLine });
      continue;
    }
    if (c === "`") {
      adv(1); let val = "";
      while (i < src.length && src[i] !== "`") { val += src[i]; adv(1); }
      adv(1);
      toks.push({ kind: "ident", value: val, line: startLine, quoted: true });
      continue;
    }
    if (c === '"') {
      adv(1); let val = "";
      while (i < src.length && src[i] !== '"') { val += src[i]; adv(1); }
      adv(1);
      toks.push({ kind: "ident", value: val, line: startLine, quoted: true });
      continue;
    }
    if (/[0-9]/.test(c)) {
      let num = "";
      while (/[0-9_]/.test(src[i] ?? "")) { num += src[i]; adv(1); }
      if (src[i] === "." && /[0-9]/.test(src[i + 1] ?? "")) {
        num += "."; adv(1);
        while (/[0-9]/.test(src[i] ?? "")) { num += src[i]; adv(1); }
      }
      toks.push({ kind: "num", value: num.replace(/_/g, ""), line: startLine });
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let id = "";
      while (/[A-Za-z0-9_$]/.test(src[i] ?? "")) { id += src[i]; adv(1); }
      toks.push({ kind: "ident", value: id, line: startLine });
      continue;
    }
    const two = src.slice(i, i + 2);
    if ([":=", "<=", ">=", "<>", "!=", "||", "::", "=>", ".."].includes(two)) {
      toks.push({ kind: "op", value: two, line: startLine }); adv(2); continue;
    }
    if ("(),;.".includes(c)) { toks.push({ kind: "punct", value: c, line: startLine }); adv(1); continue; }
    if ("+-*/%^=<>:[]?".includes(c)) { toks.push({ kind: "op", value: c, line: startLine }); adv(1); continue; }
    adv(1);
  }
  toks.push({ kind: "eof", value: "", line });
  return toks;
}

class P {
  pos = 0;
  constructor(public toks: Tok[], public losses: Losses) {}
  peek(k = 0): Tok { return this.toks[Math.min(this.pos + k, this.toks.length - 1)]!; }
  next(): Tok { return this.toks[this.pos++]!; }
  eof() { return this.peek().kind === "eof"; }
  is(v: string) { return this.peek().value.toUpperCase() === v.toUpperCase(); }
  match(v: string) { if (this.is(v)) { this.pos++; return true; } return false; }
  expect(v: string) {
    if (!this.match(v)) throw new Error(`sql: expected "${v}" got "${this.peek().value}" line ${this.peek().line}`);
  }
  ident(): string {
    const t = this.next();
    if (t.kind !== "ident") throw new Error(`sql: expected name got "${t.value}" line ${t.line}`);
    if (t.quoted && !/^[a-z_][a-z0-9_$]*$/.test(t.value) &&
        !this.losses.entries.some((e) => e.construct === "sql/quoted-ident" &&
          e.message.includes(t.value)))
      this.losses.t1("sql/quoted-ident",
        `quoted identifier "${t.value}" kept as a name; targets without quoted idents may not spell it`);
    return t.value;
  }
  /** schema-qualified table name, preserved whole ("public.users") */
  tableName(): string {
    let table = this.ident();
    while (this.match(".")) table += "." + this.ident();
    return table;
  }
  /** optional [AS] alias; returns undefined when the next ident is a clause kw */
  tableAlias(): string | undefined {
    if (this.match("AS")) return this.ident();
    if (this.peek().kind === "ident" &&
        !CLAUSE_KW.includes(this.peek().value.toUpperCase()) &&
        !["WHERE", "SET", "VALUES", "RETURNING", "USING", "ON"].includes(
          this.peek().value.toUpperCase()))
      return this.next().value;
    return undefined;
  }
  skipSemis() { while (this.match(";")) { /* */ } }
  skipToSemi() {
    let depth = 0;
    while (!this.eof()) {
      const v = this.peek().value;
      if (depth === 0 && v === ";") { this.next(); return; }
      if (v === "(") depth++;
      if (v === ")") depth--;
      this.next();
    }
  }
}

const name = (n: string): Expr => ({ kind: "name", name: n });
const str = (v: string): Expr => ({ kind: "string", value: v });
const call = (callee: Expr, args: Expr[]): Expr => ({ kind: "call", callee, args });
const mapOf = (entries: [string, Expr][]): Expr => ({
  kind: "map", entries: entries.map(([k, v]) => ({ key: str(k), value: v })),
});

// ---- types ----
function parseType(p: P): Type {
  if (p.match("SETOF")) { p.losses.t1("sql/setof", "SETOF lowered to array"); return T.array(parseType(p)); }
  let t: Type;
  const w = p.next().value.toUpperCase();
  switch (w) {
    case "INT": case "INTEGER": case "SMALLINT": case "BIGINT": case "INT2":
    case "INT4": case "INT8": t = T.int; break;
    case "SERIAL": case "BIGSERIAL": case "SMALLSERIAL":
      p.losses.t1("sql/serial", "SERIAL lowered to int; sequence/default dropped"); t = T.int; break;
    case "FLOAT": case "REAL": case "DECIMAL": case "NUMERIC": case "MONEY": t = T.float; break;
    case "DOUBLE": p.match("PRECISION"); t = T.float; break;
    case "BOOLEAN": case "BOOL": t = T.bool; break;
    case "TEXT": case "VARCHAR": case "CHAR": case "CHARACTER": case "CITEXT":
      p.match("VARYING"); t = T.string; break;
    case "UUID": p.losses.t1("sql/uuid", "UUID lowered to string"); t = T.string; break;
    case "DATE": case "TIME": case "TIMESTAMP": case "INTERVAL": case "TIMESTAMPTZ":
      p.match("WITH"); p.match("WITHOUT"); p.match("TIME"); p.match("ZONE");
      t = T.named(w.toLowerCase()); break;
    case "JSON": case "JSONB": t = T.map(T.string, T.any); break;
    case "BYTEA": t = T.named("bytes"); break;
    case "VOID": t = T.void; break;
    case "RECORD": p.losses.t1("sql/record", "RECORD lowered to any"); t = T.any; break;
    case "TABLE": t = T.any; break;
    default: {
      // schema-qualified / custom type
      let full = w.toLowerCase();
      while (p.match(".")) full = p.ident();
      t = T.named(full);
    }
  }
  if (p.match("(")) { // varchar(255), numeric(10,2)
    while (!p.is(")") && !p.eof()) p.next();
    p.expect(")");
  }
  while (p.is("[") && p.peek(1).value === "]") { p.next(); p.next(); t = T.array(t); }
  return t;
}

function sqlType(t: Type | undefined, losses: Losses): string {
  if (!t) return "TEXT";
  switch (t.kind) {
    case "int": return "INTEGER"; case "float": return "DOUBLE PRECISION";
    case "bool": return "BOOLEAN"; case "string": return "TEXT"; case "void": return "VOID";
    case "any": return "TEXT";
    case "array": return `${sqlType(t.of, losses)}[]`;
    case "map": return "JSONB";
    case "option":
      if (!losses.entries.some((e) => e.construct === "sql/option"))
        losses.t1("sql/option", "option type emitted as nullable column type");
      return sqlType(t.of, losses);
    case "named": return t.name;
    case "fn": return "TEXT";
  }
}

// ---- expressions ----
const CLAUSE_KW = ["FROM", "WHERE", "GROUP", "HAVING", "ORDER", "LIMIT", "OFFSET",
  "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "FULL", "CROSS", "ON", "USING",
  "UNION", "INTERSECT", "EXCEPT", "RETURNING", "VALUES", "SET", "INTO", "THEN",
  "ELSE", "ELSIF", "WHEN", "END", "LOOP", "AS"];

function parseExpr(p: P, minPrec = 0): Expr {
  let left: Expr;
  if (p.is("NOT")) { p.next(); left = { kind: "unary", op: "!", expr: parseExpr(p, 3) }; }
  else if (p.is("-")) {
    p.next();
    const e = parseExpr(p, 9);
    left = e.kind === "int" ? { kind: "int", value: -e.value }
      : e.kind === "float" ? { kind: "float", value: -e.value }
      : { kind: "unary", op: "-", expr: e };
  } else left = parsePostfix(p);

  for (;;) {
    const t = p.peek();
    const up = t.value.toUpperCase();
    // postfix-ish operators at comparison level
    if (minPrec <= 4 && up === "IS") {
      p.next();
      const neg = p.match("NOT");
      if (p.match("NULL")) { left = { kind: "binary", op: neg ? "!=" : "==", left, right: { kind: "null" } }; continue; }
      if (p.match("TRUE")) { left = neg ? { kind: "unary", op: "!", expr: left } : left; continue; }
      if (p.match("FALSE")) { left = neg ? left : { kind: "unary", op: "!", expr: left }; continue; }
      if (p.match("DISTINCT")) {
        p.expect("FROM");
        p.losses.t1("sql/is-distinct",
          "IS [NOT] DISTINCT FROM is null-safe comparison; lowered to plain equality (NULL handling differs)");
        left = { kind: "binary", op: neg ? "==" : "!=", left, right: parseExpr(p, 5) };
        continue;
      }
      p.losses.t1("sql/is", "IS <other> lowered to equality");
      left = { kind: "binary", op: neg ? "!=" : "==", left, right: parseExpr(p, 5) };
      continue;
    }
    if (minPrec <= 4 && (up === "IN" || up === "LIKE" || up === "ILIKE" || up === "BETWEEN" ||
        (up === "NOT" && ["IN", "LIKE", "ILIKE", "BETWEEN"].includes(p.peek(1).value.toUpperCase())))) {
      const neg = p.match("NOT");
      const kw = p.next().value.toUpperCase();
      if (kw === "IN") {
        p.expect("(");
        if (p.is("SELECT") || p.is("WITH")) {
          p.losses.t2("sql/subquery", "IN (SELECT ...) subquery is native-only");
          let depth = 1;
          while (!p.eof() && depth > 0) { const v = p.next().value; if (v === "(") depth++; if (v === ")") depth--; }
          left = { kind: "binary", op: "in", left, right: { kind: "array", items: [] } };
        } else {
          const items: Expr[] = [];
          if (!p.is(")")) { do { items.push(parseExpr(p)); } while (p.match(",")); }
          p.expect(")");
          left = { kind: "binary", op: "in", left, right: { kind: "array", items } };
        }
      } else if (kw === "BETWEEN") {
        const lo = parseExpr(p, 5);
        p.expect("AND");
        const hi = parseExpr(p, 5);
        left = { kind: "binary", op: "&&",
          left: { kind: "binary", op: ">=", left, right: lo },
          right: { kind: "binary", op: "<=", left, right: hi } };
      } else {
        const pat = parseExpr(p, 5);
        const args = [left, pat];
        if (p.match("ESCAPE")) args.push(parseExpr(p, 5));
        left = call(name(kw === "ILIKE" ? "ilike" : "like"), args);
      }
      if (neg) left = { kind: "unary", op: "!", expr: left };
      continue;
    }
    const ops: Record<string, { prec: number; ir: string; right?: boolean }> = {
      OR: { prec: 1, ir: "||" }, AND: { prec: 2, ir: "&&" },
      "=": { prec: 4, ir: "==" }, "<>": { prec: 4, ir: "!=" }, "!=": { prec: 4, ir: "!=" },
      "<": { prec: 4, ir: "<" }, ">": { prec: 4, ir: ">" },
      "<=": { prec: 4, ir: "<=" }, ">=": { prec: 4, ir: ">=" },
      "||": { prec: 5, ir: "+" },
      "+": { prec: 6, ir: "+" }, "-": { prec: 6, ir: "-" },
      "*": { prec: 7, ir: "*" }, "/": { prec: 7, ir: "/" }, "%": { prec: 7, ir: "%" },
      "^": { prec: 8, ir: "**", right: true },
    };
    const info = ops[up];
    if (!info || info.prec < minPrec) return left;
    p.next();
    if (up === "||") p.losses.t1("sql/concat", "|| concat lowered to +");
    const right = parseExpr(p, info.right ? info.prec : info.prec + 1);
    left = { kind: "binary", op: info.ir, left, right };
  }
}

function parsePostfix(p: P): Expr {
  let e = parseAtom(p);
  for (;;) {
    if (p.is("::")) {
      p.next();
      const t = parseType(p);
      const cast = t.kind === "string" ? "str" : t.kind === "int" ? "int"
        : t.kind === "float" ? "float" : t.kind === "bool" ? "bool" : null;
      if (cast) e = call(name(cast), [e]);
      else { p.losses.t1("sql/cast", "cast to non-primitive type dropped"); }
      continue;
    }
    if (p.is("[") && p.peek(1).value !== "]") {
      p.next();
      const idx = parseExpr(p);
      p.expect("]");
      p.losses.t1("sql/index-base", "SQL arrays index from 1; index not rebased");
      e = { kind: "index", object: e, index: idx };
      continue;
    }
    return e;
  }
}

function parseAtom(p: P): Expr {
  const t = p.next();
  if (t.kind === "num")
    return t.value.includes(".") ? { kind: "float", value: parseFloat(t.value) }
      : { kind: "int", value: parseInt(t.value) };
  if (t.kind === "str") return str(t.value);
  if (t.value === "(") {
    if (p.is("SELECT") || p.is("WITH")) {
      p.losses.t2("sql/subquery", "scalar subquery is native-only");
      let depth = 1;
      while (!p.eof() && depth > 0) { const v = p.next().value; if (v === "(") depth++; if (v === ")") depth--; }
      return { kind: "null" };
    }
    const e = parseExpr(p);
    p.expect(")");
    return e;
  }
  if (t.kind === "ident") {
    const up = t.value.toUpperCase();
    if (up === "TRUE") return { kind: "bool", value: true };
    if (up === "FALSE") return { kind: "bool", value: false };
    if (up === "NULL") return { kind: "null" };
    if (up === "CASE") {
      let subject: Expr | undefined;
      if (!p.is("WHEN")) subject = parseExpr(p);
      let out: Expr = { kind: "null" };
      const whens: { cond: Expr; value: Expr }[] = [];
      while (p.match("WHEN")) {
        const w = parseExpr(p);
        p.expect("THEN");
        const v = parseExpr(p);
        whens.push({ cond: subject ? { kind: "binary", op: "==", left: subject, right: w } : w, value: v });
      }
      if (p.match("ELSE")) out = parseExpr(p);
      p.expect("END");
      for (let i = whens.length - 1; i >= 0; i--)
        out = call(name("caseWhen"), [whens[i]!.cond, whens[i]!.value, out]);
      return out;
    }
    if (up === "EXISTS") {
      p.losses.t2("sql/subquery", "EXISTS subquery is native-only");
      if (p.match("(")) {
        let depth = 1;
        while (!p.eof() && depth > 0) { const v = p.next().value; if (v === "(") depth++; if (v === ")") depth--; }
      }
      return { kind: "bool", value: false };
    }
    if (up === "CAST" && p.is("(")) {
      p.next();
      const e = parseExpr(p);
      p.expect("AS");
      const ty = parseType(p);
      p.expect(")");
      const cast = ty.kind === "string" ? "str" : ty.kind === "int" ? "int"
        : ty.kind === "float" ? "float" : ty.kind === "bool" ? "bool" : null;
      if (cast) return call(name(cast), [e]);
      p.losses.t1("sql/cast", "cast to non-primitive type dropped");
      return e;
    }
    if (up === "EXTRACT" && p.is("(")) {
      p.next();
      const field = p.ident();
      p.expect("FROM");
      const e = parseExpr(p);
      p.expect(")");
      return call(name("extract"), [str(field.toLowerCase()), e]);
    }
    if (up === "ARRAY" && p.is("[")) {
      p.next();
      const items: Expr[] = [];
      if (!p.is("]")) { do { items.push(parseExpr(p)); } while (p.match(",")); }
      p.expect("]");
      return { kind: "array", items };
    }
    if (["DATE", "TIME", "TIMESTAMP", "INTERVAL"].includes(up) && p.peek().kind === "str")
      return str(p.next().value);
    // qualified name / member / call
    let e: Expr = name(t.value);
    while (p.is(".") && (p.peek(1).kind === "ident" || p.peek(1).value === "*")) {
      p.next();
      const part = p.next().value;
      e = part === "*" ? { kind: "member", object: e, name: "*" }
        : { kind: "member", object: e, name: part };
    }
    if (p.is("(")) {
      p.next();
      const args: Expr[] = [];
      let distinctAgg = false;
      if (p.match("*")) args.push(str("*"));
      else if (!p.is(")")) {
        if (p.match("DISTINCT")) distinctAgg = true;
        do { args.push(parseExpr(p)); } while (p.match(","));
      }
      p.expect(")");
      if (p.is("OVER")) {
        p.losses.t2("sql/window", "window functions are native-only");
        p.next();
        if (p.match("(")) {
          let depth = 1;
          while (!p.eof() && depth > 0) { const v = p.next().value; if (v === "(") depth++; if (v === ")") depth--; }
        }
      }
      const flat = e.kind === "name" ? e.name.toLowerCase() : null;
      let result: Expr;
      if (flat === "length" || flat === "char_length") result = call(name("len"), args);
      else if (distinctAgg && flat)
        result = call(name(`${flat}Distinct`), args);
      else result = call(e, args);
      if (p.is("FILTER")) {
        p.next(); p.expect("("); p.expect("WHERE");
        const cond = parseExpr(p);
        p.expect(")");
        result = call(name("filter"), [result, cond]);
      }
      return result;
    }
    return e;
  }
  throw new Error(`sql: unexpected "${t.value}" line ${t.line}`);
}

// ---- SELECT / DML as structured calls ----
function parseSelect(p: P): Expr {
  p.expect("SELECT");
  const distinct = p.match("DISTINCT");
  if (p.match("ALL")) { /* */ }
  const columns: Expr[] = [];
  for (;;) {
    if (p.match("*")) columns.push(str("*"));
    else {
      const e = parseExpr(p);
      let alias: string | undefined;
      if (p.match("AS")) alias = p.ident();
      else if (p.peek().kind === "ident" && !CLAUSE_KW.includes(p.peek().value.toUpperCase()) &&
               p.peek(1).value !== "(")
        alias = p.next().value;
      if (alias && !(e.kind === "name" && e.name === alias))
        columns.push(mapOf([[alias, e]]));
      else columns.push(e);
    }
    if (!p.match(",")) break;
  }
  const entries: [string, Expr][] = [["columns", { kind: "array", items: columns }]];
  if (distinct) entries.push(["distinct", { kind: "bool", value: true }]);
  if (p.match("FROM")) {
    const joins: Expr[] = [];
    let first = true;
    for (;;) {
      if (p.is("(")) {
        p.losses.t2("sql/subquery", "subquery in FROM is native-only");
        let depth = 0;
        do { const v = p.next().value; if (v === "(") depth++; if (v === ")") depth--; } while (!p.eof() && depth > 0);
        const alias = p.tableAlias();
        if (first) {
          entries.push(["from", str("__subquery")]);
          if (alias) entries.push(["fromAlias", str(alias)]);
          first = false;
        } else joins.push(mapOf([["type", str("cross")],
          ["table", str("__subquery")],
          ...(alias ? [["alias", str(alias)] as [string, Expr]] : [])]));
      } else {
        const table = p.tableName();
        const alias = p.tableAlias();
        if (first) {
          entries.push(["from", str(table)]);
          if (alias) entries.push(["fromAlias", str(alias)]);
          first = false;
        } else {
          // comma-separated FROM item is a cross join
          joins.push(mapOf([["type", str("cross")], ["table", str(table)],
            ...(alias ? [["alias", str(alias)] as [string, Expr]] : [])]));
        }
      }
      // joins
      for (;;) {
        const save = p.pos;
        let joinType = "inner";
        if (p.match("LEFT")) joinType = "left";
        else if (p.match("RIGHT")) joinType = "right";
        else if (p.match("FULL")) joinType = "full";
        else if (p.match("CROSS")) joinType = "cross";
        else p.match("INNER");
        p.match("OUTER");
        if (!p.match("JOIN")) { p.pos = save; break; }
        const table = p.tableName();
        const alias = p.tableAlias();
        const join: [string, Expr][] = [];
        if (joinType !== "inner") join.push(["type", str(joinType)]);
        join.push(["table", str(table)]);
        if (alias) join.push(["alias", str(alias)]);
        if (p.match("ON")) join.push(["on", parseExpr(p)]);
        else if (p.match("USING")) {
          p.expect("(");
          const cols: Expr[] = [];
          do { cols.push(str(p.ident())); } while (p.match(","));
          p.expect(")");
          join.push(["using", { kind: "array", items: cols }]);
        }
        joins.push(mapOf(join));
      }
      if (!p.match(",")) break;
    }
    if (joins.length) entries.push(["joins", { kind: "array", items: joins }]);
  }
  if (p.match("WHERE")) entries.push(["where", parseExpr(p)]);
  if (p.match("GROUP")) {
    p.expect("BY");
    const cols: Expr[] = [];
    do { cols.push(parseExpr(p)); } while (p.match(","));
    entries.push(["groupBy", { kind: "array", items: cols }]);
  }
  if (p.match("HAVING")) entries.push(["having", parseExpr(p)]);
  if (p.match("ORDER")) {
    p.expect("BY");
    const cols: Expr[] = [];
    do {
      const e = parseExpr(p);
      let col: Expr;
      if (p.match("DESC")) col = call(name("desc"), [e]);
      else { p.match("ASC"); col = e; }
      if (p.match("NULLS")) {
        if (p.match("FIRST")) col = call(name("nullsFirst"), [col]);
        else if (p.match("LAST")) col = call(name("nullsLast"), [col]);
      }
      cols.push(col);
    } while (p.match(","));
    entries.push(["orderBy", { kind: "array", items: cols }]);
  }
  if (p.match("LIMIT")) {
    if (!p.match("ALL")) entries.push(["limit", parseExpr(p)]);
  }
  if (p.match("OFFSET")) entries.push(["offset", parseExpr(p)]);
  if (p.is("UNION") || p.is("INTERSECT") || p.is("EXCEPT")) {
    p.losses.t2("sql/set-op", "UNION/INTERSECT/EXCEPT are native-only");
    while (!p.eof() && !p.is(";") && !p.is(")")) p.next();
  }
  if (p.is("FOR")) { // FOR UPDATE etc
    p.losses.t1("sql/for-update", "row locking clause dropped");
    while (!p.eof() && !p.is(";") && !p.is(")")) p.next();
  }
  return call(name("select"), [mapOf(entries)]);
}

function parseInsert(p: P): Expr[] {
  p.expect("INSERT"); p.expect("INTO");
  const table = p.tableName();
  const insertAlias = p.is("AS") ||
      (p.peek().kind === "ident" && ["(", "VALUES", "SELECT", "DEFAULT"]
        .includes(p.peek(1).value.toUpperCase()))
    ? p.tableAlias() : undefined;
  if (insertAlias)
    p.losses.t1("sql/insert-alias", `INSERT alias ${insertAlias} dropped`);
  const cols: string[] = [];
  if (p.match("(")) {
    do { cols.push(p.ident()); } while (p.match(","));
    p.expect(")");
  }
  const out: Expr[] = [];
  if (p.match("VALUES")) {
    do {
      p.expect("(");
      const values: Expr[] = [];
      if (!p.is(")")) { do { values.push(parseExpr(p)); } while (p.match(",")); }
      p.expect(")");
      if (cols.length) {
        out.push(call(name("insert"), [mapOf([
          ["table", str(table)],
          ["values", mapOf(cols.map((c, i) => [c, values[i] ?? { kind: "null" } as Expr]))],
        ])]));
      } else {
        p.losses.t1("sql/insert-no-cols", "INSERT without column list lowered to positional values");
        out.push(call(name("insert"), [mapOf([
          ["table", str(table)], ["values", { kind: "array", items: values }],
        ])]));
      }
    } while (p.match(","));
  } else if (p.is("SELECT")) {
    out.push(call(name("insert"), [mapOf([["table", str(table)], ["select", parseSelect(p)]])]));
  } else if (p.match("DEFAULT")) {
    p.expect("VALUES");
    out.push(call(name("insert"), [mapOf([["table", str(table)], ["values", mapOf([])]])]));
  }
  if (p.is("ON")) { // ON CONFLICT
    p.losses.t2("sql/on-conflict", "INSERT ON CONFLICT is native-only");
    while (!p.eof() && !p.is(";") && !p.is("RETURNING")) p.next();
  }
  if (p.match("RETURNING")) {
    p.losses.t1("sql/returning", "RETURNING clause dropped");
    while (!p.eof() && !p.is(";")) p.next();
  }
  return out;
}

function parseUpdate(p: P): Expr {
  p.expect("UPDATE");
  const table = p.tableName();
  const alias = p.is("SET") ? undefined : p.tableAlias();
  p.expect("SET");
  const sets: [string, Expr][] = [];
  do {
    const col = p.tableName();
    p.expect("=");
    sets.push([col, parseExpr(p)]);
  } while (p.match(","));
  const entries: [string, Expr][] = [["table", str(table)],
    ...(alias ? [["alias", str(alias)] as [string, Expr]] : []),
    ["set", mapOf(sets)]];
  if (p.is("FROM")) {
    p.losses.t2("sql/update-from", "UPDATE ... FROM is native-only");
    while (!p.eof() && !p.is("WHERE") && !p.is(";")) p.next();
  }
  if (p.match("WHERE")) entries.push(["where", parseExpr(p)]);
  if (p.match("RETURNING")) {
    p.losses.t1("sql/returning", "RETURNING clause dropped");
    while (!p.eof() && !p.is(";")) p.next();
  }
  return call(name("update"), [mapOf(entries)]);
}

function parseDelete(p: P): Expr {
  p.expect("DELETE"); p.match("FROM");
  const table = p.tableName();
  const alias = p.is("WHERE") || p.is("USING") ? undefined : p.tableAlias();
  const entries: [string, Expr][] = [["table", str(table)],
    ...(alias ? [["alias", str(alias)] as [string, Expr]] : [])];
  if (p.is("USING")) {
    p.losses.t2("sql/delete-using", "DELETE ... USING is native-only");
    while (!p.eof() && !p.is("WHERE") && !p.is(";")) p.next();
  }
  if (p.match("WHERE")) entries.push(["where", parseExpr(p)]);
  if (p.match("RETURNING")) {
    p.losses.t1("sql/returning", "RETURNING clause dropped");
    while (!p.eof() && !p.is(";")) p.next();
  }
  return call(name("delete"), [mapOf(entries)]);
}

// ---- plpgsql body ----
function parsePlpgsql(body: string, losses: Losses): Stmt[] {
  const p = new P(lexSql(body), losses);
  const stmts: Stmt[] = [];
  if (p.match("DECLARE")) {
    while (!p.is("BEGIN") && !p.eof()) {
      const varName = p.ident();
      p.match("CONSTANT");
      const type = parseType(p);
      let init: Expr | undefined;
      if (p.match(":=") || p.match("DEFAULT") || p.match("=")) init = parseExpr(p);
      while (!p.is(";") && !p.eof()) p.next(); // NOT NULL etc
      p.expect(";");
      stmts.push({ kind: "let", name: varName, type, mutable: true, init });
    }
  }
  p.expect("BEGIN");
  stmts.push(...parsePlBlock(p));
  if (p.is("EXCEPTION")) {
    losses.t2("sql/exception", "plpgsql EXCEPTION handler is native-only");
    while (!p.eof() && !p.is("END")) p.next();
  }
  p.expect("END");
  return stmts;
}

function parsePlBlock(p: P): Stmt[] {
  const stmts: Stmt[] = [];
  for (;;) {
    p.skipSemis();
    if (p.eof() || p.is("END") || p.is("ELSIF") || p.is("ELSE") || p.is("WHEN") ||
        p.is("EXCEPTION")) break;
    const s = parsePlStmt(p);
    if (s) stmts.push(...(Array.isArray(s) ? s : [s]));
  }
  return stmts;
}

function parsePlStmt(p: P): Stmt | Stmt[] | null {
  const t = p.peek();
  const up = t.value.toUpperCase();
  if (up === "RETURN") {
    p.next();
    if (p.match("QUERY")) return { kind: "return", value: parseSelect(p) };
    if (p.match("NEXT")) {
      p.losses.t1("sql/return-next", "RETURN NEXT lowered to return");
      return { kind: "return", value: parseExpr(p) };
    }
    if (p.is(";")) return { kind: "return" };
    return { kind: "return", value: parseExpr(p) };
  }
  if (up === "IF") {
    p.next();
    const cond = parseExpr(p);
    p.expect("THEN");
    const then = parsePlBlock(p);
    let els: Stmt[] | undefined;
    if (p.is("ELSIF")) {
      // rewrite ELSIF as nested IF: consume chain manually
      const chain = (): Stmt => {
        p.expect("ELSIF");
        const c = parseExpr(p);
        p.expect("THEN");
        const th = parsePlBlock(p);
        let el: Stmt[] | undefined;
        if (p.is("ELSIF")) el = [chain()];
        else if (p.match("ELSE")) el = parsePlBlock(p);
        return { kind: "if", cond: c, then: th, else: el };
      };
      els = [chain()];
    } else if (p.match("ELSE")) els = parsePlBlock(p);
    p.expect("END"); p.expect("IF");
    return { kind: "if", cond, then, else: els };
  }
  if (up === "WHILE") {
    p.next();
    const cond = parseExpr(p);
    p.expect("LOOP");
    const body = parsePlBlock(p);
    p.expect("END"); p.expect("LOOP");
    return { kind: "while", cond, body };
  }
  if (up === "LOOP") {
    p.next();
    const body = parsePlBlock(p);
    p.expect("END"); p.expect("LOOP");
    return { kind: "while", cond: { kind: "bool", value: true }, body };
  }
  if (up === "FOR") {
    p.next();
    const varName = p.ident();
    p.expect("IN");
    if (p.is("SELECT")) {
      const sel = parseSelect(p);
      p.expect("LOOP");
      const body = parsePlBlock(p);
      p.expect("END"); p.expect("LOOP");
      return { kind: "forEach", name: varName, iter: sel, body };
    }
    const reverse = p.match("REVERSE");
    const from = parseExpr(p);
    p.expect("..");
    const to = parseExpr(p);
    if (p.match("BY")) {
      const step = parseExpr(p);
      if (!(step.kind === "int" && step.value === 1))
        p.losses.t2("sql/for-step", "FOR ... BY step other than 1 has no IR equivalent");
    }
    p.expect("LOOP");
    const body = parsePlBlock(p);
    p.expect("END"); p.expect("LOOP");
    if (reverse) p.losses.t1("sql/for-reverse", "FOR REVERSE lowered to ascending range");
    return { kind: "forRange", name: varName, from, to, inclusive: true, body };
  }
  if (up === "EXIT") {
    p.next();
    if (p.match("WHEN")) return { kind: "if", cond: parseExpr(p), then: [{ kind: "break" }] };
    return { kind: "break" };
  }
  if (up === "CONTINUE") {
    p.next();
    if (p.match("WHEN")) return { kind: "if", cond: parseExpr(p), then: [{ kind: "continue" }] };
    return { kind: "continue" };
  }
  if (up === "RAISE") {
    p.next();
    const level = p.peek().kind === "ident" ? p.next().value.toUpperCase() : "NOTICE";
    if (p.peek().kind === "str") {
      const fmt = p.next().value;
      const args: Expr[] = [];
      while (p.match(",")) args.push(parseExpr(p));
      if (level === "EXCEPTION")
        return { kind: "expr", expr: call(name("throw"), [str(fmt)]) };
      // 'hi %' + args -> interp
      const parts: (string | Expr)[] = [];
      const segs = fmt.split("%");
      segs.forEach((seg, i) => {
        parts.push(seg);
        if (i < args.length) parts.push(args[i]!);
      });
      const value: Expr = args.length ? { kind: "interp", parts } : str(fmt);
      return { kind: "expr", expr: call(name("print"), [value]) };
    }
    const e = parseExpr(p);
    return { kind: "expr", expr: call(name(level === "EXCEPTION" ? "throw" : "print"), [e]) };
  }
  if (up === "PERFORM") {
    p.next();
    return { kind: "expr", expr: parseExpr(p) };
  }
  if (up === "CASE") {
    p.next();
    let subject: Expr | undefined;
    if (!p.is("WHEN")) subject = parseExpr(p);
    const branches: { cond: Expr; body: Stmt[] }[] = [];
    let els: Stmt[] | undefined;
    while (p.match("WHEN")) {
      const w = parseExpr(p);
      p.expect("THEN");
      branches.push({ cond: subject ? { kind: "binary", op: "==", left: subject, right: w } : w,
        body: parsePlBlock(p) });
    }
    if (p.match("ELSE")) els = parsePlBlock(p);
    p.expect("END"); p.expect("CASE");
    let out: Stmt[] | undefined = els;
    for (let i = branches.length - 1; i >= 0; i--)
      out = [{ kind: "if", cond: branches[i]!.cond, then: branches[i]!.body, else: out }];
    return out?.[0] ?? null;
  }
  if (up === "BEGIN") {
    p.next();
    const body = parsePlBlock(p);
    p.expect("END");
    return { kind: "if", cond: { kind: "bool", value: true }, then: body };
  }
  if (up === "DECLARE") {
    p.next();
    const decls: Stmt[] = [];
    while (!p.is("BEGIN") && !p.eof()) {
      const varName = p.ident();
      const type = parseType(p);
      let init: Expr | undefined;
      if (p.match(":=") || p.match("DEFAULT")) init = parseExpr(p);
      while (!p.is(";") && !p.eof()) p.next();
      p.expect(";");
      decls.push({ kind: "let", name: varName, type, mutable: true, init });
    }
    p.expect("BEGIN");
    const body = parsePlBlock(p);
    p.expect("END");
    return [...decls, ...body];
  }
  if (up === "NULL") { p.next(); return null; }
  if (up === "EXECUTE") {
    p.losses.t2("sql/execute", "dynamic SQL EXECUTE is native-only");
    p.skipToSemi();
    return null;
  }
  if (up === "SELECT") {
    // SELECT ... INTO var / plain select in function
    const save = p.pos;
    const sel = parseSelect(p);
    void save;
    return { kind: "expr", expr: sel };
  }
  if (up === "INSERT") return parseInsert(p).map((e) => ({ kind: "expr", expr: e }) as Stmt);
  if (up === "UPDATE") return { kind: "expr", expr: parseUpdate(p) };
  if (up === "DELETE") return { kind: "expr", expr: parseDelete(p) };
  if (up === "WITH") {
    p.losses.t2("sql/cte", "WITH/CTE is native-only in this subset");
    p.skipToSemi();
    return null;
  }
  // assignment: target := expr | target = expr
  const save = p.pos;
  try {
    let target: Expr = name(p.ident());
    while (p.is(".") && p.peek(1).kind === "ident") { p.next(); target = { kind: "member", object: target, name: p.ident() }; }
    if (p.is("[")) { p.next(); const idx = parseExpr(p); p.expect("]"); target = { kind: "index", object: target, index: idx }; }
    if (p.is(":=") || p.is("=")) {
      p.next();
      return { kind: "assign", target, op: "=", value: parseExpr(p) };
    }
  } catch { /* fall through */ }
  p.pos = save;
  return { kind: "expr", expr: parseExpr(p) };
}

// ---- emit ----
const isStr = (e: Expr) => e.kind === "string" || e.kind === "interp";
const quoteStr = (s: string) => `'${s.replace(/'/g, "''")}'`;
/** Quote an identifier only when it is not bare-safe. */
const quoteIdent = (s: string) =>
  /^[A-Za-z_][A-Za-z0-9_$]*$/.test(s) ? s : `"${s.replace(/"/g, '""')}"`;
const quoteTable = (s: string) => s.split(".").map(quoteIdent).join(".");
const SQL_FUNCTIONS = new Set([
  "count", "sum", "avg", "min", "max", "coalesce", "nullif", "upper",
  "lower", "trim", "ltrim", "rtrim", "abs", "ceil", "ceiling", "floor",
  "round", "power", "sqrt", "mod", "substring", "substr", "concat",
  "concat_ws", "replace", "split_part", "date_trunc", "now", "row_number",
  "rank", "dense_rank", "lag", "lead", "first_value", "last_value",
  "string_agg", "array_agg", "json_agg", "jsonb_agg", "bool_and",
  "bool_or", "every", "stddev", "variance", "rollup", "cube", "grouping",
  "greatest", "least", "sign", "trunc", "initcap", "left", "right",
  "repeat", "reverse", "to_char", "to_date", "to_number", "age",
  "extract", "exists", "any", "all", "some",
]);

function expr(e: Expr, losses: Losses): string {
  const self = (x: Expr) => expr(x, losses);
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "bool": return e.value ? "TRUE" : "FALSE";
    case "string": return quoteStr(e.value);
    case "null": return "NULL";
    case "name": return quoteIdent(e.name);
    case "interp": {
      const parts = e.parts.map((x) => typeof x === "string"
        ? quoteStr(x) : `(${self(x)})::text`).filter((s) => s !== "''");
      return parts.length ? `(${parts.join(" || ")})` : "''";
    }
    case "array": return `ARRAY[${e.items.map(self).join(", ")}]`;
    case "map":
      if (!losses.entries.some((x) => x.construct === "sql/map"))
        losses.t1("sql/map", "map literal emitted as jsonb_build_object");
      return `jsonb_build_object(${e.entries.map(({ key, value }) =>
        `${self(key)}, ${self(value)}`).join(", ")})`;
    case "binary": {
      if (e.op === "in") return `(${self(e.left)} = ANY(${self(e.right)}))`;
      if (e.op === "+" && (isStr(e.left) || isStr(e.right)))
        return `(${self(e.left)} || ${self(e.right)})`;
      if (e.op === "//") return `(${self(e.left)} / ${self(e.right)})`;
      const op = { "&&": "AND", "||": "OR", "==": "=", "!=": "<>", "**": "^" }[e.op] ?? e.op;
      return `(${self(e.left)} ${op} ${self(e.right)})`;
    }
    case "unary": return e.op === "!" ? `(NOT ${self(e.expr)})` : `(${e.op}${self(e.expr)})`;
    case "call": {
      const args = e.args.map((a) =>
        a.kind === "string" && a.value === "*" ? "*" : self(a));
      if (e.callee.kind === "name") {
        const arg = (i: number, d: string) => args[i] ?? d;
        const distinctAgg = /^([a-z]+)Distinct$/.exec(e.callee.name);
        if (distinctAgg)
          return `${distinctAgg[1]!.toUpperCase()}(DISTINCT ${args.join(", ")})`;
        if (e.callee.name === "filter" && e.args.length === 2)
          return `${self(e.args[0]!)} FILTER (WHERE ${self(e.args[1]!)})`;
        if (e.callee.name === "like" || e.callee.name === "ilike")
          return `(${arg(0, "''")} ${e.callee.name.toUpperCase()} ${arg(1, "''")}` +
            `${args[2] ? ` ESCAPE ${args[2]}` : ""})`;
        if (e.callee.name === "extract" && e.args.length === 2)
          return `EXTRACT(${e.args[0]!.kind === "string" ? e.args[0]!.value : args[0]} FROM ${args[1]})`;
        if (SQL_FUNCTIONS.has(e.callee.name.toLowerCase()))
          return `${e.callee.name}(${args.join(", ")})`;
        switch (e.callee.name) {
          case "print":
            losses.t1("sql/print-expr", "print in expression position emitted as format()");
            return `format('%s', ${arg(0, "''")})`;
          case "len": return `length(${arg(0, "''")})`;
          case "str": return `CAST(${arg(0, "NULL")} AS TEXT)`;
          case "int": return `CAST(${arg(0, "NULL")} AS INTEGER)`;
          case "float": return `CAST(${arg(0, "NULL")} AS DOUBLE PRECISION)`;
          case "bool": return `CAST(${arg(0, "NULL")} AS BOOLEAN)`;
          case "throw":
            losses.t1("sql/throw-expr", "throw in expression position has no SQL form; emitted as raise_exception call");
            return `raise_exception(${arg(0, "'error'")})`;
          case "range": return `generate_series(${arg(0, "0")}, ${arg(1, "0")} - 1)`;
          case "caseWhen": {
            // flatten nested caseWhen in else position
            const whens: string[] = [];
            let cur: Expr = e;
            while (cur.kind === "call" && cur.callee.kind === "name" && cur.callee.name === "caseWhen") {
              whens.push(`WHEN ${self(cur.args[0]!)} THEN ${self(cur.args[1]!)}`);
              cur = cur.args[2] ?? { kind: "null" };
            }
            return `(CASE ${whens.join(" ")} ELSE ${self(cur)} END)`;
          }
          case "select": case "insert": case "update": case "delete":
            return `(${dml(e as DmlCall, losses)})`;
          case "desc": return `${arg(0, "NULL")} DESC`;
          case "asc": return `${arg(0, "NULL")} ASC`;
          case "nullsFirst": return `${arg(0, "NULL")} NULLS FIRST`;
          case "nullsLast": return `${arg(0, "NULL")} NULLS LAST`;
          default:
            if (/^[A-Z]/.test(e.callee.name)) {
              losses.t1("sql/constructor", `${e.callee.name}(...) emitted as ROW(...)`);
              return `ROW(${args.join(", ")})`;
            }
            return `${e.callee.name}(${args.join(", ")})`;
        }
      }
      return `${self(e.callee)}(${args.join(", ")})`;
    }
    case "member": return `${self(e.object)}.${e.name === "*" ? "*" : quoteIdent(e.name)}`;
    case "index":
      if (!losses.entries.some((x) => x.construct === "sql/index-base"))
        losses.t1("sql/index-base", "SQL arrays index from 1; index not rebased");
      return `${self(e.object)}[${self(e.index)}]`;
    case "lambda":
      losses.t2("sql/lambda", "lambda has no SQL form in this subset");
      return "NULL /* slop T2 sql/lambda */";
    case "await": losses.t1("sql/await", "await dropped"); return self(e.expr);
    case "native": losses.t2(`native/${e.lang}`, "native block cannot emit as SQL"); return `NULL /* slop T2 native ${e.lang} */`;
  }
}

function mapGet(e: Expr, key: string): Expr | undefined {
  if (e.kind !== "map") return undefined;
  return e.entries.find((en) => en.key.kind === "string" && en.key.value === key)?.value;
}
const asStr = (e: Expr | undefined, d = "") =>
  e?.kind === "string" ? e.value : d;

/** select/insert/update/delete structured call -> SQL text (no semicolon). */
function dml(e: Extract<Expr, { kind: "call" }>, losses: Losses): string {
  const kind = (e.callee as Extract<Expr, { kind: "name" }>).name;
  const arg = e.args[0] ?? mapOf([]);
  const self = (x: Expr) => expr(x, losses);
  if (kind === "select") {
    const cols = mapGet(arg, "columns");
    const colStr = cols?.kind === "array" && cols.items.length
      ? cols.items.map((c) => {
          if (c.kind === "string") return c.value;
          if (c.kind === "map" && c.entries.length === 1) {
            const en = c.entries[0]!;
            return `${self(en.value)} AS ${en.key.kind === "string" ? quoteIdent(en.key.value) : self(en.key)}`;
          }
          return self(c);
        }).join(", ")
      : "*";
    let out = `SELECT ${mapGet(arg, "distinct") ? "DISTINCT " : ""}${colStr}`;
    const from = mapGet(arg, "from");
    if (from) {
      out += ` FROM ${quoteTable(asStr(from, self(from)))}`;
      const fromAlias = asStr(mapGet(arg, "fromAlias"));
      if (fromAlias) out += ` AS ${quoteIdent(fromAlias)}`;
    }
    const joins = mapGet(arg, "joins");
    if (joins?.kind === "array")
      for (const j of joins.items) {
        const jt = asStr(mapGet(j, "type"), "inner");
        const kw = { inner: "JOIN", left: "LEFT JOIN", right: "RIGHT JOIN",
          full: "FULL OUTER JOIN", cross: "CROSS JOIN" }[jt] ?? "JOIN";
        out += ` ${kw} ${quoteTable(asStr(mapGet(j, "table")))}`;
        const alias = asStr(mapGet(j, "alias"));
        if (alias) out += ` AS ${quoteIdent(alias)}`;
        const on = mapGet(j, "on");
        if (on) out += ` ON ${self(on)}`;
        const using = mapGet(j, "using");
        if (using?.kind === "array")
          out += ` USING (${using.items.map((c) =>
            quoteIdent(asStr(c, self(c)))).join(", ")})`;
      }
    const where = mapGet(arg, "where");
    if (where) out += ` WHERE ${self(where)}`;
    const groupBy = mapGet(arg, "groupBy");
    if (groupBy?.kind === "array") out += ` GROUP BY ${groupBy.items.map(self).join(", ")}`;
    const having = mapGet(arg, "having");
    if (having) out += ` HAVING ${self(having)}`;
    const orderBy = mapGet(arg, "orderBy");
    if (orderBy?.kind === "array") out += ` ORDER BY ${orderBy.items.map(self).join(", ")}`;
    const limit = mapGet(arg, "limit");
    if (limit) out += ` LIMIT ${self(limit)}`;
    const offset = mapGet(arg, "offset");
    if (offset) out += ` OFFSET ${self(offset)}`;
    return out;
  }
  if (kind === "insert") {
    const table = quoteTable(asStr(mapGet(arg, "table")));
    const sel = mapGet(arg, "select");
    if (sel?.kind === "call") return `INSERT INTO ${table} ${dml(sel, losses)}`;
    const values = mapGet(arg, "values");
    if (values?.kind === "map" && values.entries.length) {
      const cols = values.entries.map((en) => en.key.kind === "string" ? quoteIdent(en.key.value) : self(en.key));
      return `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${values.entries.map((en) => self(en.value)).join(", ")})`;
    }
    if (values?.kind === "array")
      return `INSERT INTO ${table} VALUES (${values.items.map(self).join(", ")})`;
    return `INSERT INTO ${table} DEFAULT VALUES`;
  }
  if (kind === "update") {
    const table = quoteTable(asStr(mapGet(arg, "table")));
    const alias = asStr(mapGet(arg, "alias"));
    const set = mapGet(arg, "set");
    const sets = set?.kind === "map"
      ? set.entries.map((en) => `${en.key.kind === "string" ? quoteTable(en.key.value) : self(en.key)} = ${self(en.value)}`).join(", ")
      : "";
    const where = mapGet(arg, "where");
    return `UPDATE ${table}${alias ? ` AS ${quoteIdent(alias)}` : ""} SET ${sets}${where ? ` WHERE ${self(where)}` : ""}`;
  }
  const table = quoteTable(asStr(mapGet(arg, "table")));
  const alias = asStr(mapGet(arg, "alias"));
  const where = mapGet(arg, "where");
  return `DELETE FROM ${table}${alias ? ` AS ${quoteIdent(alias)}` : ""}${where ? ` WHERE ${self(where)}` : ""}`;
}

type DmlCall = Extract<Expr, { kind: "call" }>;
const isDml = (e: Expr): boolean =>
  e.kind === "call" && e.callee.kind === "name" &&
  ["select", "insert", "update", "delete"].includes(e.callee.name);

function inferType(e?: Expr): Type {
  if (!e) return T.string;
  switch (e.kind) {
    case "int": return T.int;
    case "float": return T.float;
    case "bool": return T.bool;
    case "string": case "interp": return T.string;
    case "array": return T.array(inferType(e.items[0]));
    case "map": return T.map(T.string, T.any);
    case "binary":
      return ["==", "!=", "<", ">", "<=", ">=", "&&", "||", "in"].includes(e.op) ? T.bool
        : e.op === "/" ? T.float : T.int;
    case "unary": return e.op === "!" ? T.bool : T.int;
    case "call":
      return e.callee.kind === "name" && e.callee.name === "len" ? T.int
        : e.callee.kind === "name" && e.callee.name === "str" ? T.string : T.string;
    default: return T.string;
  }
}

function collectLets(ss: Stmt[], into: Map<string, Type>) {
  for (const s of ss) {
    if (s.kind === "let" && !into.has(s.name)) into.set(s.name, s.type ?? inferType(s.init));
    if (s.kind === "if") { collectLets(s.then, into); if (s.else) collectLets(s.else, into); }
    if (s.kind === "while" || s.kind === "forEach" || s.kind === "forRange" || s.kind === "forC")
      collectLets(s.body, into);
  }
}

function plStmt(s: Stmt, losses: Losses): string {
  switch (s.kind) {
    case "let": return s.init ? `${s.name} := ${expr(s.init, losses)};` : ""; // declared in DECLARE
    case "assign": {
      const target = expr(s.target, losses);
      return s.op === "=" ? `${target} := ${expr(s.value, losses)};`
        : `${target} := ${target} ${s.op[0]} ${expr(s.value, losses)};`;
    }
    case "return":
      if (!s.value) return "RETURN;";
      if (isDml(s.value) && ((s.value as DmlCall).callee as Extract<Expr, { kind: "name" }>).name === "select")
        return `RETURN QUERY ${dml(s.value as DmlCall, losses)};`;
      return `RETURN ${expr(s.value, losses)};`;
    case "expr": {
      const e = s.expr;
      if (isDml(e)) return `${dml(e as DmlCall, losses)};`;
      if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "query") {
        losses.t2("sql/query",
          "structured query() (graph/time-series stages) has no SQL form; only select() crosses");
        return "RAISE NOTICE 'slop T2 sql/query';";
      }
      if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "print") {
        const a = e.args[0];
        if (!a) return "RAISE NOTICE '';";
        if (a.kind === "interp") {
          const fmt = a.parts.map((x) => typeof x === "string" ? x.replace(/%/g, "%%") : "%").join("");
          const args = a.parts.filter((x): x is Expr => typeof x !== "string")
            .map((x) => expr(x, losses));
          return `RAISE NOTICE ${quoteStr(fmt)}${args.length ? ", " + args.join(", ") : ""};`;
        }
        if (a.kind === "string") return `RAISE NOTICE ${quoteStr(a.value.replace(/%/g, "%%"))};`;
        return `RAISE NOTICE '%', ${expr(a, losses)};`;
      }
      if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "throw")
        return `RAISE EXCEPTION '%', ${e.args[0] ? expr(e.args[0], losses) : "'error'"};`;
      return `PERFORM ${expr(e, losses)};`;
    }
    case "if": {
      let out = `IF ${expr(s.cond, losses)} THEN\n${indent(plStmts(s.then, losses))}`;
      if (s.else?.length === 1 && s.else[0]!.kind === "if") {
        const inner = plStmt(s.else[0]!, losses);
        out += "\nELS" + inner.slice(0, -"END IF;".length).trimEnd();
      } else if (s.else) out += `\nELSE\n${indent(plStmts(s.else, losses))}`;
      return out + "\nEND IF;";
    }
    case "while":
      return `WHILE ${expr(s.cond, losses)} LOOP\n${indent(plStmts(s.body, losses))}\nEND LOOP;`;
    case "forRange": {
      const to = s.inclusive ? expr(s.to, losses) : `(${expr(s.to, losses)} - 1)`;
      return `FOR ${s.name} IN ${expr(s.from, losses)}..${to} LOOP\n${indent(plStmts(s.body, losses))}\nEND LOOP;`;
    }
    case "forEach": {
      const iter = s.iter.kind === "name"
        ? `SELECT * FROM ${s.iter.name}`
        : isDml(s.iter) ? dml(s.iter as DmlCall, losses)
        : `SELECT * FROM unnest(${expr(s.iter, losses)})`;
      if (s.iter.kind === "name")
        losses.t1("sql/foreach-table", "forEach over a name emitted as SELECT * FROM name (table assumed)");
      return `FOR ${s.name} IN ${iter} LOOP\n${indent(plStmts(s.body, losses))}\nEND LOOP;`;
    }
    case "forC": {
      const init = s.init ? plStmt(s.init, losses) + "\n" : "";
      const step = s.step ? "\n" + indent(plStmt(s.step, losses)) : "";
      return `${init}WHILE ${s.cond ? expr(s.cond, losses) : "TRUE"} LOOP\n${indent(plStmts(s.body, losses))}${step}\nEND LOOP;`;
    }
    case "break": return "EXIT;";
    case "continue": return "CONTINUE;";
    case "comment": return `-- ${s.text}`;
    case "native":
      losses.t2(`native/${s.lang}`, "native block cannot emit as SQL");
      return `RAISE NOTICE 'slop T2 native ${s.lang}';`;
  }
}
const plStmts = (ss: Stmt[], losses: Losses) =>
  ss.map((s) => plStmt(s, losses)).filter(Boolean).join("\n");

export const sql = definePreset({
  schema: "slop.preset/1", id: "lang/sql", name: "SQL", extensions: ["sql"],
  semantics: { intOverflow: "panic", division: "trunc", truthiness: "strict-bool", null: "null", string: "utf8", async: "none", memory: "gc" },
  liftCalls: { length: "len" },
  emitCalls: { len: "length" },
  lift(source) {
    const losses = new Losses();
    const p = new P(lexSql(source), losses);
    const decls: Decl[] = [];
    const pushMain = (s: Stmt) => {
      const prev = decls[decls.length - 1];
      if (prev?.kind === "fn" && prev.name === "_main") prev.body.push(s);
      else decls.push({ kind: "fn", name: "_main", params: [], body: [s] });
    };

    while (!p.eof()) {
      p.skipSemis();
      if (p.eof()) break;
      const up = p.peek().value.toUpperCase();
      if (up === "CREATE") {
        p.next();
        if (p.match("OR")) p.expect("REPLACE");
        const what = p.peek().value.toUpperCase();
        if (what === "TABLE") {
          p.next();
          if (p.match("IF")) { p.expect("NOT"); p.expect("EXISTS"); }
          let table = p.ident();
          while (p.match(".")) {
            losses.t1("sql/schema", `schema qualifier on CREATE TABLE ${table} dropped from decl name`);
            table = p.ident();
          }
          if (p.is("AS")) {
            losses.t2("sql/create-table-as", "CREATE TABLE AS SELECT is native-only");
            p.skipToSemi();
            continue;
          }
          p.expect("(");
          const fields: { name: string; type?: Type }[] = [];
          while (!p.is(")") && !p.eof()) {
            const head = p.peek().value.toUpperCase();
            if (["PRIMARY", "FOREIGN", "CONSTRAINT", "UNIQUE", "CHECK", "EXCLUDE", "LIKE"].includes(head)) {
              losses.t1("sql/constraint", `${head} constraint dropped from IR struct`);
              let depth = 0;
              while (!p.eof() && !(depth === 0 && (p.is(",") || p.is(")")))) {
                if (p.is("(")) depth++;
                if (p.is(")")) depth--;
                p.next();
              }
            } else {
              const col = p.ident();
              const type = parseType(p);
              // column constraints until , or )
              let depth = 0;
              const cons: string[] = [];
              while (!p.eof() && !(depth === 0 && (p.is(",") || p.is(")")))) {
                if (p.is("(")) depth++;
                if (p.is(")")) depth--;
                cons.push(p.next().value.toUpperCase());
              }
              if (cons.some((c) => ["PRIMARY", "REFERENCES", "UNIQUE", "CHECK", "DEFAULT"].includes(c)))
                losses.t1("sql/constraint", `column constraints on ${col} dropped from IR struct`);
              fields.push({ name: col, type });
            }
            if (!p.match(",")) break;
          }
          p.expect(")");
          p.skipToSemi();
          decls.push({ kind: "struct", name: table, fields, exported: true });
          continue;
        }
        if (what === "TYPE") {
          p.next();
          let typeName = p.ident();
          while (p.match(".")) typeName = p.ident();
          p.expect("AS");
          if (p.match("ENUM")) {
            p.expect("(");
            const variants: string[] = [];
            do {
              const v = p.next();
              variants.push(v.kind === "str" ? v.value : v.value);
            } while (p.match(","));
            p.expect(")");
            decls.push({ kind: "enum", name: typeName, variants, exported: true });
          } else if (p.is("(")) {
            p.next();
            const fields: { name: string; type?: Type }[] = [];
            while (!p.is(")") && !p.eof()) {
              const col = p.ident();
              fields.push({ name: col, type: parseType(p) });
              if (!p.match(",")) break;
            }
            p.expect(")");
            decls.push({ kind: "struct", name: typeName, fields, exported: true });
          } else {
            losses.t2("sql/create-type", "CREATE TYPE (non-enum/composite) is native-only");
            p.skipToSemi();
            continue;
          }
          p.skipSemis();
          continue;
        }
        if (what === "DOMAIN") {
          p.next();
          const domain = p.ident();
          p.expect("AS");
          const type = parseType(p);
          losses.t1("sql/domain", "domain constraints dropped from IR alias");
          p.skipToSemi();
          decls.push({ kind: "alias", name: domain, type });
          continue;
        }
        if (what === "FUNCTION" || what === "PROCEDURE") {
          p.next();
          let fnName = p.ident();
          while (p.match(".")) fnName = p.ident();
          p.expect("(");
          const params: Param[] = [];
          while (!p.is(")") && !p.eof()) {
            p.match("IN"); p.match("OUT"); p.match("INOUT"); p.match("VARIADIC");
            // name type | type only: lookahead — if next-next starts a type or ,/)
            const save = p.pos;
            let paramName: string | undefined;
            if (p.peek().kind === "ident" && p.peek(1).kind === "ident") paramName = p.next().value;
            else if (p.peek().kind === "ident" && p.peek(1).value === "[") { /* type[] unnamed */ }
            else if (p.peek().kind === "ident" && [",", ")"].includes(p.peek(1).value)) {
              // could be unnamed type or untyped name: treat as type
            }
            void save;
            const type = parseType(p);
            let def: Expr | undefined;
            if (p.match("DEFAULT") || p.match("=")) def = parseExpr(p);
            params.push({ name: paramName ?? `arg${params.length}`, type, default: def });
            if (!p.match(",")) break;
          }
          p.expect(")");
          let ret: Type | undefined = T.void;
          if (p.match("RETURNS")) {
            if (p.is("TABLE")) {
              losses.t2("sql/returns-table", "RETURNS TABLE is native-only");
              ret = T.any;
              p.next();
              if (p.match("(")) { let d = 1; while (!p.eof() && d > 0) { const v = p.next().value; if (v === "(") d++; if (v === ")") d--; } }
            } else if (p.is("TRIGGER")) {
              losses.t2("sql/trigger-fn", "trigger functions are native-only");
              p.next(); ret = T.void;
            } else ret = parseType(p);
          }
          p.expect("AS");
          const bodyTok = p.next();
          if (bodyTok.kind !== "str") throw new Error(`sql: function body must be quoted, got "${bodyTok.value}"`);
          let lang = "plpgsql";
          // trailing options until ;
          while (!p.eof() && !p.is(";")) {
            if (p.match("LANGUAGE")) lang = p.ident().toLowerCase();
            else p.next();
          }
          p.match(";");
          let body: Stmt[];
          if (lang === "sql") {
            const bp = new P(lexSql(bodyTok.value), losses);
            body = [];
            while (!bp.eof()) {
              bp.skipSemis();
              if (bp.eof()) break;
              if (bp.is("SELECT")) {
                const sel = parseSelect(bp);
                const cols = mapGet((sel as Extract<Expr, { kind: "call" }>).args[0]!, "columns");
                const from = mapGet((sel as Extract<Expr, { kind: "call" }>).args[0]!, "from");
                if (!from && cols?.kind === "array" && cols.items.length === 1)
                  body.push({ kind: "return", value: cols.items[0] });
                else body.push({ kind: "return", value: sel });
              } else if (bp.is("INSERT")) body.push(...parseInsert(bp).map((e) => ({ kind: "expr", expr: e }) as Stmt));
              else if (bp.is("UPDATE")) body.push({ kind: "expr", expr: parseUpdate(bp) });
              else if (bp.is("DELETE")) body.push({ kind: "expr", expr: parseDelete(bp) });
              else { losses.t2("sql/fn-body", "unsupported statement in LANGUAGE sql body"); bp.skipToSemi(); }
              bp.skipSemis();
            }
            losses.t1("sql/fn-body", "LANGUAGE sql body lowered to statements");
          } else if (lang === "plpgsql") {
            body = parsePlpgsql(bodyTok.value, losses);
          } else {
            losses.t2("sql/fn-language", `LANGUAGE ${lang} function body is native-only`);
            body = [];
          }
          decls.push({ kind: "fn", name: fnName, params, ret, body, exported: true });
          continue;
        }
        if (what === "VIEW" || (what === "MATERIALIZED")) {
          if (what === "MATERIALIZED") { p.next(); losses.t1("sql/materialized-view", "materialized view lowered to view"); }
          p.expect("VIEW");
          let view = p.ident();
          while (p.match(".")) view = p.ident();
          if (p.match("(")) { while (!p.is(")") && !p.eof()) p.next(); p.expect(")"); }
          p.expect("AS");
          const sel = parseSelect(p);
          p.skipSemis();
          losses.t1("sql/view", `view ${view} lowered to const select`);
          decls.push({ kind: "const", name: view, value: sel, exported: true });
          continue;
        }
        losses.t2(`sql/create-${what.toLowerCase()}`, `CREATE ${what} is native-only in this subset`);
        p.skipToSemi();
        continue;
      }
      if (up === "SELECT") { pushMain({ kind: "expr", expr: parseSelect(p) }); p.skipSemis(); continue; }
      if (up === "INSERT") { for (const e of parseInsert(p)) pushMain({ kind: "expr", expr: e }); p.skipSemis(); continue; }
      if (up === "UPDATE") { pushMain({ kind: "expr", expr: parseUpdate(p) }); p.skipSemis(); continue; }
      if (up === "DELETE") { pushMain({ kind: "expr", expr: parseDelete(p) }); p.skipSemis(); continue; }
      if (up === "DO") {
        p.next();
        const bodyTok = p.next();
        if (bodyTok.kind === "str") for (const s of parsePlpgsql(bodyTok.value, losses)) pushMain(s);
        p.skipSemis();
        continue;
      }
      if (up === "WITH") {
        losses.t2("sql/cte", "WITH/CTE is native-only in this subset");
        p.skipToSemi();
        continue;
      }
      if (["BEGIN", "COMMIT", "ROLLBACK", "START"].includes(up)) {
        losses.t2("sql/transaction", "transaction control is native-only (atomicity not modelled)");
        p.skipToSemi();
        continue;
      }
      if (["DROP", "ALTER", "TRUNCATE", "GRANT", "REVOKE", "COMMENT", "SET",
           "SHOW", "EXPLAIN", "VACUUM", "ANALYZE", "COPY", "LOCK"].includes(up)) {
        losses.t2(`sql/${up.toLowerCase()}`, `${up} is native-only in this subset`);
        p.skipToSemi();
        continue;
      }
      losses.t2("sql/statement", `unsupported SQL statement starting ${p.peek().value}`);
      p.skipToSemi();
    }
    return { module: { decls }, losses };
  },
  emit(module) {
    const losses = new Losses();
    const out: string[] = [];
    for (const d of module.decls) {
      switch (d.kind) {
        case "struct":
          out.push(`CREATE TABLE ${d.name} (\n${d.fields.map((f) =>
            `  ${f.name} ${sqlType(f.type, losses)}`).join(",\n")}\n);`);
          break;
        case "enum":
          out.push(`CREATE TYPE ${d.name} AS ENUM (${d.variants.map((v) => quoteStr(v.toLowerCase())).join(", ")});`);
          break;
        case "alias":
          out.push(`CREATE DOMAIN ${d.name} AS ${sqlType(d.type, losses)};`);
          break;
        case "const":
          if (isDml(d.value) && ((d.value as DmlCall).callee as Extract<Expr, { kind: "name" }>).name === "select")
            out.push(`CREATE VIEW ${d.name} AS ${dml(d.value as DmlCall, losses)};`);
          else {
            losses.t1("sql/const", "const emitted as SELECT ... AS name");
            out.push(`SELECT ${expr(d.value, losses)} AS ${d.name};`);
          }
          break;
        case "import":
          if (/^[A-Za-z][\w-]*$/.test(d.source))
            out.push(`CREATE EXTENSION IF NOT EXISTS ${quoteStr(d.source)};`);
          else { losses.t1("sql/import", `import ${d.source} has no SQL form; comment only`); out.push(`-- import ${d.source}`); }
          break;
        case "fn": {
          if (d.name === "_main") {
            // raw DML/select statements stand alone; the rest group into DO blocks
            let group: Stmt[] = [];
            const flush = () => {
              if (!group.length) return;
              const lets = new Map<string, Type>();
              collectLets(group, lets);
              const decl = lets.size
                ? `DECLARE\n${[...lets].map(([n, t]) => `  ${n} ${sqlType(t, losses)};`).join("\n")}\n`
                : "";
              out.push(`DO $$\n${decl}BEGIN\n${indent(plStmts(group, losses))}\nEND $$;`);
              group = [];
            };
            for (const s of d.body) {
              if (s.kind === "expr" && isDml(s.expr)) {
                flush();
                out.push(`${dml(s.expr as DmlCall, losses)};`);
              } else group.push(s);
            }
            flush();
            break;
          }
          if (d.async) losses.t1("sql/async", "async fn emitted as plain function");
          const params = d.params.map((x) =>
            `${x.name} ${sqlType(x.type, losses)}${x.default ? ` DEFAULT ${expr(x.default, losses)}` : ""}`).join(", ");
          let ret = d.ret;
          if (!ret) {
            const retStmt = d.body.find((s) => s.kind === "return");
            ret = retStmt?.kind === "return" && retStmt.value ? inferType(retStmt.value) : T.void;
            losses.t1("sql/ret-type", `return type inferred as ${sqlType(ret, losses)}`);
          }
          const lets = new Map<string, Type>();
          collectLets(d.body, lets);
          for (const param of d.params) lets.delete(param.name);
          const decl = lets.size
            ? `DECLARE\n${[...lets].map(([n, t]) => `  ${n} ${sqlType(t, losses)};`).join("\n")}\n`
            : "";
          out.push(
            `CREATE OR REPLACE FUNCTION ${d.name}(${params}) RETURNS ${sqlType(ret, losses)} AS $$\n` +
            `${decl}BEGIN\n${indent(plStmts(d.body, losses) || "RETURN;")}\nEND;\n$$ LANGUAGE plpgsql;`);
          break;
        }
        case "comment": out.push(`-- ${d.text}`); break;
        case "native": losses.t2(`native/${d.lang}`, "native block cannot emit as SQL"); out.push(`-- slop T2 native ${d.lang}: ${d.source}`); break;
      }
    }
    return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
  },
});

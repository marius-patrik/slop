// Shared emit helpers. Language files supply syntax tables.
import type { Expr, Stmt, Type } from "./ir";

export const indent = (s: string, n = 1) =>
  s.split("\n").map((l) => (l ? "  ".repeat(n) + l : l)).join("\n");

export function exprStr(e: Expr, o: {
  op?: Record<string, string>;
  calls?: Record<string, string>;
  nullLit: string; trueLit: string; falseLit: string;
  interp: (parts: (string | Expr)[], self: (e: Expr) => string) => string;
  mapLit: (entries: { key: Expr; value: Expr }[], self: (e: Expr) => string) => string;
  lambda: (e: Extract<Expr, { kind: "lambda" }>, self: (e: Expr) => string) => string;
}): string {
  const self = (x: Expr): string => exprStr(x, o);
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "bool": return e.value ? o.trueLit : o.falseLit;
    case "string": return JSON.stringify(e.value);
    case "null": return o.nullLit;
    case "name": return e.name;
    case "interp": return o.interp(e.parts, self);
    case "array": return `[${e.items.map(self).join(", ")}]`;
    case "map": return o.mapLit(e.entries, self);
    case "binary": {
      if (e.op === "+=" || e.op === "-=") return `${self(e.left)} ${e.op} ${self(e.right)}`;
      const op = o.op?.[e.op] ?? e.op;
      return `(${self(e.left)} ${op} ${self(e.right)})`;
    }
    case "unary": return `${o.op?.[e.op] ?? e.op}${self(e.expr)}`;
    case "call": {
      let callee = e.callee;
      // rename dotted/plain calls via table (print, len, console.log...)
      const flat = flattenName(callee);
      if (flat && o.calls?.[flat]) return `${o.calls[flat]}(${e.args.map(self).join(", ")})`;
      return `${self(callee)}(${e.args.map(self).join(", ")})`;
    }
    case "member": return `${self(e.object)}.${e.name}`;
    case "index": return `${self(e.object)}[${self(e.index)}]`;
    case "lambda": return o.lambda(e, self);
    case "await": return `await ${self(e.expr)}`;
    case "native": return `/* slop T2 native ${e.lang}: ${e.source} */`;
  }
}

export function flattenName(e: Expr): string | null {
  if (e.kind === "name") return e.name;
  if (e.kind === "member") { const p = flattenName(e.object); return p ? `${p}.${e.name}` : null; }
  return null;
}

/** Rename calls in IR (lift: lang->neutral, emit prep: neutral->lang handled in exprStr). */
export function renameCalls<T>(node: T, table: Record<string, string>): T {
  if (Array.isArray(node)) return node.map((n) => renameCalls(n, table)) as T;
  if (node && typeof node === "object") {
    const o = { ...(node as Record<string, unknown>) };
    if (o.kind === "call") {
      const flat = flattenName(o.callee as Expr);
      if (flat && table[flat]) {
        const parts = table[flat]!.split(".");
        let callee: Expr = { kind: "name", name: parts[0]! };
        for (const p of parts.slice(1)) callee = { kind: "member", object: callee, name: p };
        o.callee = callee;
      }
    }
    for (const k of Object.keys(o)) o[k] = renameCalls(o[k], table);
    return o as T;
  }
  return node;
}

export type StmtOpts = {
  expr: (e: Expr) => string;
  type: (t?: Type) => string;
  semi: string; // ";" or ""
  letDecl: (s: Extract<Stmt, { kind: "let" }>) => string;
  ifStmt: (cond: string, then: string, els?: string) => string;
  whileStmt: (cond: string, body: string) => string;
  forRange: (s: Extract<Stmt, { kind: "forRange" }>, body: string) => string;
  forEach: (s: Extract<Stmt, { kind: "forEach" }>, body: string) => string;
  comment: (text: string) => string;
  returnKw?: string;
  forC?: (s: Extract<Stmt, { kind: "forC" }>, body: string, o: StmtOpts) => string;
};

export function stmtStr(s: Stmt, o: StmtOpts): string {
  const body = (ss: Stmt[]) => ss.map((x) => stmtStr(x, o)).join("\n");
  switch (s.kind) {
    case "let": return o.letDecl(s);
    case "assign": return `${o.expr(s.target)} ${s.op} ${o.expr(s.value)}${o.semi}`;
    case "return": return `${o.returnKw ?? "return"}${s.value ? " " + o.expr(s.value) : ""}${o.semi}`;
    case "expr": return `${o.expr(s.expr)}${o.semi}`;
    case "if": return o.ifStmt(o.expr(s.cond), body(s.then), s.else ? body(s.else) : undefined);
    case "while": return o.whileStmt(o.expr(s.cond), body(s.body));
    case "forRange": return o.forRange(s, body(s.body));
    case "forEach": return o.forEach(s, body(s.body));
    case "forC": {
      if (o.forC) return o.forC(s, body(s.body), o);
      const init = s.init ? stmtStr(s.init, o).replace(/;$/, "") : "";
      const step = s.step ? stmtStr(s.step, o).replace(/;$/, "") : "";
      return `for (${init}; ${s.cond ? o.expr(s.cond) : ""}; ${step}) {\n${indent(body(s.body))}\n}`;
    }
    case "break": return `break${o.semi}`;
    case "continue": return `continue${o.semi}`;
    case "comment": return o.comment(s.text);
    case "native": return o.comment(`slop T2 native ${s.lang}: ${s.source}`);
  }
}
export const stmtsStr = (ss: Stmt[], o: StmtOpts) => ss.map((s) => stmtStr(s, o)).join("\n");

// Misc presets: MATLAB/Octave, Wolfram, Prolog, Smalltalk, APL (program
// languages with non-C shapes) + GraphQL, Protobuf, Thrift (schema/IDL).
//
// Same contract as every preset: named subset, T1 bridged+reported,
// T2 refused, never silent. Schema presets are honest about being schema:
// types -> IR struct/enum/alias, operations -> fn DECLARATIONS (empty body),
// and a fn with a body emitted to a schema language is T2 — a GraphQL type
// or a .proto message cannot hold your logic, and pretending otherwise
// (body in a comment/description) would be fake translation.
//
// Index bases: MATLAB/Wolfram/Smalltalk/APL are 1-based. Indexes cross
// unrebased and are reported T1 <lang>/index-base, same policy as Lua.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { lex, Parser, type Tok } from "../parse";
import { definePreset, type Semantics } from "../preset";
import { indent } from "../emit";

const name = (n: string): Expr => ({ kind: "name", name: n });
const call = (n: string, args: Expr[]): Expr => ({ kind: "call", callee: name(n), args });
const bin = (op: string, l: Expr, r: Expr): Expr => ({ kind: "binary", op, left: l, right: r });
const isArith = (e: Expr): boolean =>
  e.kind === "int" || e.kind === "float" ||
  (e.kind === "binary" && ["+", "-", "*", "/", "%", "**", "//"].includes(e.op)) ||
  (e.kind === "unary" && e.op === "-") ||
  (e.kind === "call" && ["sqrt", "abs", "floor", "ceil", "round", "sin", "cos",
    "tan", "exp", "log", "min", "max", "len"].includes(
    e.callee.kind === "name" ? e.callee.name : ""));

/** Collect let/assign target names in a stmt list (for temps/locals). */
function localNames(stmts: Stmt[], into = new Set<string>()): Set<string> {
  for (const s of stmts) {
    if (s.kind === "let") into.add(s.name);
    if (s.kind === "assign" && s.target.kind === "name") into.add(s.target.name);
    if (s.kind === "if") { localNames(s.then, into); if (s.else) localNames(s.else, into); }
    if (s.kind === "while" || s.kind === "forRange" || s.kind === "forEach" || s.kind === "forC")
      localNames(s.body, into);
  }
  return into;
}
const fnNames = (m: Module) =>
  new Set(m.decls.filter((d) => d.kind === "fn").map((d) => (d as { name: string }).name));

/** Generic expr emitter with per-language hooks. */
type ExprHooks = {
  lang: string;
  losses: Losses;
  op?: Record<string, string>;
  calls?: Record<string, string>;      // IR name -> spelling (print, len, ...)
  nullLit: string; trueLit: string; falseLit: string;
  nameFn?: (n: string) => string;
  callFn?: (callee: Expr, args: Expr[], self: (e: Expr) => string) => string | null;
  indexFn?: (obj: Expr, idx: Expr, self: (e: Expr) => string) => string;
  memberFn?: (obj: Expr, field: string, self: (e: Expr) => string) => string;
  arrayFn?: (items: Expr[], self: (e: Expr) => string) => string;
  mapFn?: (es: { key: Expr; value: Expr }[], self: (e: Expr) => string) => string;
  lambdaFn?: (e: Extract<Expr, { kind: "lambda" }>, self: (e: Expr) => string) => string;
  interpFn?: (parts: (string | Expr)[], self: (e: Expr) => string) => string;
  stringFn?: (v: string) => string;
  binFn?: (op: string, l: Expr, r: Expr, self: (e: Expr) => string) => string | null;
};
function exprWith(e: Expr, h: ExprHooks): string {
  const self = (x: Expr) => exprWith(x, h);
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "bool": return e.value ? h.trueLit : h.falseLit;
    case "string": return h.stringFn ? h.stringFn(e.value) : JSON.stringify(e.value);
    case "null": return h.nullLit;
    case "name": return h.nameFn ? h.nameFn(e.name) : e.name;
    case "interp":
      if (h.interpFn) return h.interpFn(e.parts, self);
      h.losses.t1(`${h.lang}/interp`, "string interpolation lowered to concatenation");
      return e.parts.map((p) => typeof p === "string" ? JSON.stringify(p) : self(p)).join(" + ");
    case "array":
      return h.arrayFn ? h.arrayFn(e.items, self)
        : `[${e.items.map(self).join(", ")}]`;
    case "map":
      if (h.mapFn) return h.mapFn(e.entries, self);
      h.losses.t2(`${h.lang}/map`, "map literal has no equivalent in this subset");
      return h.nullLit;
    case "binary": {
      const custom = h.binFn?.(e.op, e.left, e.right, self);
      if (custom !== null && custom !== undefined) return custom;

      if (e.op === "post++" || e.op === "post--") return `${self(e.left)}${e.op.slice(4)}`;
      if (e.op === "pre++" || e.op === "pre--") return `${e.op.slice(3)}${self(e.left)}`;
      if (e.op === "mod" && !h.op?.["mod"]) {
        const pct = h.op?.["%"] ?? "%";
        const a = self(e.left), b = self(e.right);
        return `((${a} ${pct} ${b}) + ${b}) ${pct} ${b}`;
      }
      if (e.op === ">>>" && !h.op?.[">>>"]) {
        const pct = h.op?.["%"] ?? "%";
        const shr = h.op?.[">>"] ?? ">>";
        const a = self(e.left), b = self(e.right);
        return `((((${a} ${pct} 4294967296) + 4294967296) ${pct} 4294967296) ${shr} (${b} ${pct} 32))`;
      }
      return `(${self(e.left)} ${h.op?.[e.op] ?? (e.op === ":=" ? "=" : e.op)} ${self(e.right)})`;
    }
    case "unary": return `${h.op?.[e.op] ?? e.op}${self(e.expr)}`;
    case "call": {
      const custom = h.callFn?.(e.callee, e.args, self);
      if (custom !== null && custom !== undefined) return custom;
      const flat = e.callee.kind === "name" ? e.callee.name : null;
      if (flat && h.calls?.[flat]) return `${h.calls[flat]}(${e.args.map(self).join(", ")})`;
      return `${self(e.callee)}(${e.args.map(self).join(", ")})`;
    }
    case "member":
      return h.memberFn ? h.memberFn(e.object, e.name, self)
        : `${self(e.object)}.${e.name}`;
    case "index":
      return h.indexFn ? h.indexFn(e.object, e.index, self)
        : `${self(e.object)}[${self(e.index)}]`;
    case "lambda":
      if (h.lambdaFn) return h.lambdaFn(e, self);
      h.losses.t2(`${h.lang}/lambda`, "lambda has no equivalent in this subset");
      return h.nullLit;
    case "await":
      h.losses.t2(`${h.lang}/await`, "await has no equivalent in this subset");
      return self(e.expr);
    case "native":
      h.losses.t2(`native/${e.lang}`, "native block stays home");
      return h.nullLit;
  }
}

/** Strip comments of one style, string-aware. Returns cleaned source. */
function stripComments(
  src: string,
  opts: { line?: string; block?: [string, string]; quotes?: string[] },
): string {
  const quotes = opts.quotes ?? ['"'];
  let out = "", i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (quotes.includes(c)) {
      let j = i + 1;
      while (j < src.length && src[j] !== c) { if (src[j] === "\\") j++; j++; }
      out += src.slice(i, Math.min(j + 1, src.length)); i = j + 1; continue;
    }
    if (opts.block && src.startsWith(opts.block[0], i)) {
      let depth = 1; i += opts.block[0].length;
      while (i < src.length && depth > 0) {
        if (src.startsWith(opts.block[0], i)) { depth++; i += opts.block[0].length; }
        else if (src.startsWith(opts.block[1], i)) { depth--; i += opts.block[1].length; }
        else { if (src[i] === "\n") out += "\n"; i++; }
      }
      out += " "; continue;
    }
    if (opts.line && src.startsWith(opts.line, i)) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    out += c; i++;
  }
  return out;
}

// ===========================================================================
// MATLAB / GNU Octave
// Subset: function/script/classdef(properties+methods), if/elseif/else,
// for range + for-each-column, while, disp/fprintf, matrix literals,
// anonymous functions, indexing (1-based, T1), elementwise ops (T1).
// switch/try/global/multiple-outputs/transpose: T2.
// ===========================================================================
const matlabSem: Semantics = {
  intOverflow: "float53", division: "float", truthiness: "c-like",
  null: "none", string: "utf16", async: "none", memory: "gc",
};

function matlabLift(source: string) {
  const losses = new Losses();
  let src = stripComments(source, { line: "%", quotes: ['"', "'"] });
  src = src.replace(/\.\.\.[^\n]*\n/g, " "); // line continuation
  if (/\b(switch|try|global|persistent|parfor|spmd)\b/.test(src))
    losses.t2("matlab/control", "switch/try/global/persistent/parfor are native-only in this subset");
  if (/[A-Za-z0-9_)\]]'/.test(src.replace(/'[^'\n]*'/g, "''")))
    losses.t2("matlab/transpose", "transpose (') is native-only in this subset");
  // token-level operator normalisation (string-aware enough: ops outside quotes
  // in the subset; quoted text containing these sequences is a known limit)
  src = src.replace(/\.\*/g, "*").replace(/\.\//g, "/").replace(/\.\^/g, "**")
    .replace(/~=/g, "!=").replace(/\^/g, "**");
  if (/\.\*|\.\/|\.\^/.test(source))
    losses.t1("matlab/elementwise", "elementwise .* ./ .^ lowered to scalar ops; array broadcasting not preserved");
  const toks = lex(src).filter((t) => t.kind !== "comment").map((t) =>
    t.value === "&" ? { ...t, value: "&&" } :
    t.value === "|" ? { ...t, value: "||" } :
    t.value === "~" ? { ...t, value: "!" } : t);
  const p = new Parser(toks, "matlab");
  p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false } };
  let indexNoted = false, charNoted = false;
  const scope = new Set<string>();

  p.primaryHook = (pp) => {
    if (pp.is("@")) { // anonymous function @(x) expr
      pp.next(); pp.expect("(");
      const params: Param[] = [];
      if (!pp.is(")")) { do { params.push({ name: pp.ident() }); } while (pp.match(",")); }
      pp.expect(")");
      return { kind: "lambda", params, body: pp.parseExpr() };
    }
    if (pp.is("[")) { // matrix / vector literal [1 2; 3 4]
      pp.next();
      const rows: Expr[][] = [[]];
      while (!pp.is("]") && !pp.eof()) {
        if (pp.match(";")) { rows.push([]); continue; }
        if (pp.match(",")) continue;
        rows[rows.length - 1]!.push(pp.parseExpr());
      }
      pp.expect("]");
      const items = rows.filter((r) => r.length);
      if (!items.length) return { kind: "array", items: [] };
      if (items.length === 1) return { kind: "array", items: items[0]! };
      losses.t1("matlab/matrix", "matrix literal lowered to array of row arrays; column-major layout not preserved");
      return { kind: "array", items: items.map((r) => ({ kind: "array", items: r } as Expr)) };
    }
    // scoped index xs(1:2) / xs(end) / xs(:): colon args the generic
    // call parser cannot take; parse as index with range tails.
    if (pp.peek().kind === "ident" && scope.has(pp.peek().value) &&
        pp.peek(1).value === "(") {
      const nm = pp.next().value;
      pp.next();
      const args: Expr[] = [];
      if (!pp.is(")")) {
        do {
          if (pp.is(":")) { pp.next(); args.push(name(":")); continue; }
          let a = pp.parseExpr();
          if (pp.is(":")) {
            pp.next();
            const b = pp.peek().value === "end"
              ? (pp.next(), call("len", [name(nm)])) : pp.parseExpr();
            a = call("range", [a, bin("+", b, { kind: "int", value: 1 })]);
          }
          args.push(a);
        } while (pp.match(","));
      }
      pp.expect(")");
      return call(nm, args);
    }
    if (pp.is("{")) { // cell array {1, 2}
      pp.next();
      const items: Expr[] = [];
      if (!pp.is("}")) { do { items.push(pp.parseExpr()); } while (pp.match(",") || pp.match(";")); }
      pp.expect("}");
      losses.t1("matlab/cell", "cell array lowered to plain array");
      return { kind: "array", items };
    }
    return null;
  };

  // expression with MATLAB tails: range a:b, index/call disambiguation
  function parseE(): Expr {
    let e = p.parseExpr();
    if (p.is(":")) {
      p.next();
      const mid = p.parseExpr();
      if (p.match(":")) {
        const to = p.parseExpr();
        losses.t1("matlab/range-step", "stepped range lowered to range() call; step semantics kept by callee only");
        return call("range_step", [e, mid, to]);
      }
      return call("range", [e, bin("+", mid, { kind: "int", value: 1 })]);
    }
    return e;
  }
  // rewrite name(args) -> index when name is a known variable; disp -> print
  function fix(e: Expr): Expr {
    if (e.kind === "call" && e.callee.kind === "name") {
      const n = e.callee.name;
      if (n === "disp") return call("print", e.args.map(fix));
      if (n === "fprintf") {
        losses.t1("matlab/fprintf", "fprintf format string kept as first print argument; formatting not preserved");
        return call("print", e.args.map(fix));
      }
      if (n === "length" || n === "numel") return call("len", e.args.map(fix));
      if (n === "num2str" || n === "string") return call("str", e.args.map(fix));
      if (n === "strcat" && e.args.length)
        return e.args.map(fix).reduce((a, b) => bin("+", a, b));
      if ((n === "upper" || n === "lower") && e.args[0])
        return { kind: "call",
          callee: { kind: "member", object: fix(e.args[0]), name: n },
          args: [] };
      if (n === "strcmp" && e.args.length === 2)
        return bin("==", fix(e.args[0]!), fix(e.args[1]!));
      if (n === "mod" && e.args.length === 2) return bin("%", fix(e.args[0]!), fix(e.args[1]!));
      if (scope.has(n)) {
        if (!indexNoted) { indexNoted = true;
          losses.t1("matlab/index-base", "MATLAB indexing is 1-based; indexes cross unrebased"); }
        let r: Expr = { kind: "name", name: n };
        for (const a of e.args) {
          const fa = fix(a);
          if (fa.kind === "name" && fa.name === "end") {
            losses.t1("matlab/end-index", "xs(end) lowered to xs[len(xs)] (unrebased)");
            r = { kind: "index", object: r, index: call("len", [r]) };
          } else if (fa.kind === "call" && fa.callee.kind === "name" &&
              fa.callee.name === "range" && fa.args.length === 2) {
            losses.t1("matlab/slice", "xs(a:b) lowered to slice()");
            r = call("slice", [r, fa.args[0]!, fa.args[1]!]);
          } else if (fa.kind === "name" && fa.name === ":") {
            r = call("slice", [r, { kind: "int", value: 0 },
              { kind: "null" }]);
          } else r = { kind: "index", object: r, index: fa };
        }
        return r;
      }
    }
    if (e.kind === "binary") return { ...e, left: fix(e.left), right: fix(e.right) };
    if (e.kind === "unary") return { ...e, expr: fix(e.expr) };
    if (e.kind === "call") return { ...e, callee: fix(e.callee), args: e.args.map(fix) };
    if (e.kind === "member") return { ...e, object: fix(e.object) };
    if (e.kind === "index") return { ...e, object: fix(e.object), index: fix(e.index) };
    if (e.kind === "array") return { ...e, items: e.items.map(fix) };
    if (e.kind === "map") return { ...e, entries: e.entries.map((x) => ({ key: fix(x.key), value: fix(x.value) })) };
    if (e.kind === "lambda" && !Array.isArray(e.body)) return { ...e, body: fix(e.body) };
    return e;
  }
  const expr = () => fix(parseE());

  function parseStmts(stops: string[]): Stmt[] {
    const out: Stmt[] = [];
    while (!p.eof() && !stops.includes(p.peek().value)) {
      p.skipSemis();
      if (p.eof() || stops.includes(p.peek().value)) break;
      out.push(...parseStmt());
      p.skipSemis();
    }
    return out;
  }
  function parseStmt(): Stmt[] {
    const v = p.peek().value;
    if (v === "if") {
      p.next(); const cond = expr();
      const then = parseStmts(["elseif", "else", "end"]);
      let els: Stmt[] | undefined;
      if (p.is("elseif")) { p.pos--; p.next(); // re-enter as nested if
        // simpler: consume elseif as else-if
        p.next(); const c2 = expr();
        const t2 = parseStmts(["elseif", "else", "end"]);
        let e2: Stmt[] | undefined;
        if (p.match("else")) e2 = parseStmts(["end"]);
        els = [{ kind: "if", cond: c2, then: t2, else: e2 }];
        // NOTE: further elseif after this point is a subset limit (parse error -> T2)
      } else if (p.match("else")) els = parseStmts(["end"]);
      p.expect("end");
      return [{ kind: "if", cond, then, else: els }];
    }
    if (v === "for") {
      p.next(); const varName = p.ident(); p.expect("=");
      // a:b / a:step:b / expr
      const from = fix(p.parseExpr());
      if (p.match(":")) {
        const mid = fix(p.parseExpr());
        if (p.match(":")) {
          const to = fix(p.parseExpr());
          const body = parseStmts(["end"]); p.expect("end");
          scope.add(varName);
          return [
            { kind: "let", name: varName, mutable: true, init: from },
            { kind: "while", cond: bin("<=", name(varName), to),
              body: [...body, { kind: "assign", target: name(varName), op: "+=", value: mid }] },
          ];
        }
        const body = parseStmts(["end"]); p.expect("end");
        scope.add(varName);
        return [{ kind: "forRange", name: varName, from, to: mid, inclusive: true, body }];
      }
      const body = parseStmts(["end"]); p.expect("end");
      scope.add(varName);
      losses.t1("matlab/for-each", "for x = matrix iterates columns in MATLAB; lowered to for-each");
      return [{ kind: "forEach", name: varName, iter: from, body }];
    }
    if (v === "while") {
      p.next(); const cond = expr();
      const body = parseStmts(["end"]); p.expect("end");
      return [{ kind: "while", cond, body }];
    }
    if (v === "return") { p.next(); return [{ kind: "return" }]; }
    if (v === "break") { p.next(); return [{ kind: "break" }]; }
    if (v === "continue") { p.next(); return [{ kind: "continue" }]; }
    // assignment or expression statement: ident (= | (args) = | .field =)
    const save = p.pos;
    if (p.peek().kind === "ident") {
      const first = p.next().value;
      let target: Expr = name(first);
      let ok = true;
      for (;;) {
        if (p.match(".")) target = { kind: "member", object: target, name: p.ident() };
        else if (p.is("(")) {
          p.next(); const args: Expr[] = [];
          if (!p.is(")")) { do { args.push(expr()); } while (p.match(",")); }
          p.expect(")");
          for (const a of args) target = { kind: "index", object: target, index: a };
        } else break;
      }
      if (p.match("=")) {
        if (target.kind === "index" && !indexNoted) { indexNoted = true;
          losses.t1("matlab/index-base", "MATLAB indexing is 1-based; indexes cross unrebased"); }
        const value = expr();
        if (target.kind === "name" && !scope.has(first)) {
          scope.add(first);
          return [{ kind: "let", name: first, mutable: true, init: value }];
        }
        return [{ kind: "assign", target, op: "=", value }];
      }
      if (!ok) { /* unreachable */ }
      p.pos = save;
    }
    if (p.is("[")) { // [a, b] = f() multiple assignment
      losses.t2("matlab/multiple-assignment", "[a, b] = f() multiple assignment is native-only in this subset");
    }
    const e = expr();
    if (e.kind === "string" && !charNoted) { charNoted = true; }
    return [{ kind: "expr", expr: e }];
  }

  function parseFunction(prefix = ""): Decl {
    p.expect("function");
    let outVar: string | undefined;
    // function [a,b] = name(...) | function out = name(...) | function name(...)
    if (p.is("[")) {
      losses.t2("matlab/multiple-outputs", "multiple function outputs are native-only in this subset");
      while (!p.is("]") && !p.eof()) p.next();
      p.expect("]"); p.expect("=");
    } else if (p.peek().kind === "ident" && p.peek(1).value === "=") {
      outVar = p.next().value; p.next();
    }
    const fname = prefix + p.ident();
    const params: Param[] = [];
    if (p.match("(")) {
      if (!p.is(")")) { do { params.push({ name: p.ident() }); } while (p.match(",")); }
      p.expect(")");
    }
    for (const prm of params) scope.add(prm.name);
    if (outVar) scope.add(outVar);
    const body = parseStmts(["end", "function"]);
    p.match("end");
    if (outVar) {
      let hasReturn = false;
      const fixReturns = (ss: Stmt[]) => {
        for (const st of ss) {
          if (st.kind === "return") {
            hasReturn = true;
            if (!st.value) st.value = name(outVar);
          }
          if (st.kind === "if") { fixReturns(st.then); if (st.else) fixReturns(st.else); }
          if (st.kind === "while" || st.kind === "forRange" || st.kind === "forEach")
            fixReturns(st.body);
        }
      };
      fixReturns(body);
      if (!hasReturn) body.push({ kind: "return", value: name(outVar) });
    }
    return { kind: "fn", name: fname, params, body, exported: true };
  }

  const decls: Decl[] = [];
  const script: Stmt[] = [];
  while (!p.eof()) {
    p.skipSemis();
    if (p.eof()) break;
    if (p.is("function")) { decls.push(parseFunction()); continue; }
    if (p.is("classdef")) {
      p.next(); const cls = p.ident();
      if (p.match("<")) { while (p.peek().kind === "ident" || p.is(".")) p.next(); }
      losses.t1("matlab/classdef", "classdef flattened to struct + functions; handle/value semantics dropped");
      const fields: { name: string; type?: Type }[] = [];
      const methods: Decl[] = [];
      while (!p.eof() && !p.is("end")) {
        if (p.is("properties")) {
          p.next(); if (p.match("(")) { while (!p.is(")") && !p.eof()) p.next(); p.expect(")"); }
          while (!p.eof() && !p.is("end")) {
            if (p.peek().kind === "ident") fields.push({ name: p.next().value, type: T.any });
            else p.next();
            p.skipSemis();
          }
          p.expect("end");
        } else if (p.is("methods")) {
          p.next(); if (p.match("(")) { while (!p.is(")") && !p.eof()) p.next(); p.expect(")"); }
          while (!p.eof() && !p.is("end")) {
            if (p.is("function")) methods.push(parseFunction(`${cls}_`));
            else p.next();
          }
          p.expect("end");
        } else p.next();
      }
      p.match("end");
      decls.push({ kind: "struct", name: cls, fields, exported: true }, ...methods);
      continue;
    }
    script.push(...parseStmt());
    p.skipSemis();
  }
  if (script.length) decls.unshift({ kind: "fn", name: "_main", params: [], body: script });
  return { module: { decls }, losses };
}

function matlabEmit(module: Module) {
  const losses = new Losses();
  let indexNoted = false;
  const hooks: ExprHooks = {
    lang: "matlab", losses,
    op: { "!=": "~=", "**": "^", "!": "~" },
    calls: { print: "disp", len: "length", str: "num2str" },
    nullLit: "[]", trueLit: "true", falseLit: "false",
    binFn: (op, l, r, self) =>
      op === "%" ? `mod(${self(l)}, ${self(r)})` :
      op === "//" ? `floor((${self(l)}) / (${self(r)}))` : null,
    indexFn: (o, i, self) => {
      if (!indexNoted) { indexNoted = true;
        losses.t1("matlab/index-base", "MATLAB indexing is 1-based; indexes cross unrebased"); }
      return `${self(o)}(${self(i)})`;
    },
    mapFn: (es, self) => {
      losses.t1("matlab/map", "map lowered to struct(...) constructor");
      return `struct(${es.map(({ key, value }) =>
        `${key.kind === "string" ? JSON.stringify(key.value) : self(key)}, ${self(value)}`).join(", ")})`;
    },
    lambdaFn: (e, self) =>
      `@(${e.params.map((x) => x.name).join(", ")}) ${Array.isArray(e.body) ? "[]" : self(e.body)}`,
    interpFn: (parts, self) => {
      losses.t1("matlab/interp", "interpolation lowered to string concatenation with num2str");
      return `[${parts.map((x) => typeof x === "string" ? JSON.stringify(x) : `num2str(${self(x)})`).join(", ")}]`;
    },
  };
  const E = (e: Expr) => exprWith(e, hooks);
  function stmts(ss: Stmt[], outVar?: string): string {
    return ss.map((s) => stmt(s, outVar)).filter(Boolean).join("\n");
  }
  function stmt(s: Stmt, outVar?: string): string {
    switch (s.kind) {
      case "let": return s.init ? `${s.name} = ${E(s.init)};` : `${s.name} = [];`;
      case "assign": return `${E(s.target)} ${s.op} ${E(s.value)};`;
      case "return":
        if (s.value && outVar && s.value.kind === "name" && s.value.name === outVar)
          return "return;";
        if (s.value && outVar) return `${outVar} = ${E(s.value)};\nreturn;`;
        if (s.value) { losses.t1("matlab/return-value", "return value in void function dropped to bare return");
          return "return;"; }
        return "return;";
      case "expr": return `${E(s.expr)};`;
      case "if": {
        let out = `if ${E(s.cond)}\n${indent(stmts(s.then, outVar))}`;
        let els = s.else;
        while (els?.length === 1 && els[0]!.kind === "if") {
          const n = els[0] as Extract<Stmt, { kind: "if" }>;
          out += `\nelseif ${E(n.cond)}\n${indent(stmts(n.then, outVar))}`;
          els = n.else;
        }
        if (els?.length) out += `\nelse\n${indent(stmts(els, outVar))}`;
        return out + "\nend";
      }
      case "while": return `while ${E(s.cond)}\n${indent(stmts(s.body, outVar))}\nend`;
      case "forRange": {
        const to = s.inclusive ? E(s.to) : `(${E(s.to)} - 1)`;
        return `for ${s.name} = ${E(s.from)}:${to}\n${indent(stmts(s.body, outVar))}\nend`;
      }
      case "forEach":
        losses.t1("matlab/for-each", "for-each lowered to for x = expr (MATLAB iterates columns)");
        return `for ${s.name} = ${E(s.iter)}\n${indent(stmts(s.body, outVar))}\nend`;
      case "forC": {
        const init = s.init ? stmt(s.init, outVar) + "\n" : "";
        const step = s.step ? "\n" + indent(stmt(s.step, outVar)) : "";
        return `${init}while ${s.cond ? E(s.cond) : "true"}\n${indent(stmts(s.body, outVar))}${step}\nend`;
      }
      case "break": return "break;";
      case "continue": return "continue;";
      case "comment": return `% ${s.text}`;
      case "native":
        losses.t2(`native/${s.lang}`, "native block stays home");
        return `% slop T2 native ${s.lang}`;
    }
  }
  const out: string[] = [];
  // script (_main) first: MATLAB local functions must follow script code
  const ordered = [...module.decls].sort((a, b) =>
    (a.kind === "fn" && a.name === "_main" ? 0 : 1) - (b.kind === "fn" && b.name === "_main" ? 0 : 1));
  for (const d of ordered) {
    if (d.kind === "fn" && d.name === "_main") out.push(stmts(d.body));
    else if (d.kind === "fn") {
      const hasRet = JSON.stringify(d.body).includes('"kind":"return"') &&
        d.body.some((s) => s.kind === "return" && s.value);
      const outVar = hasRet || d.ret && d.ret.kind !== "void" ? "out" : undefined;
      const sig = outVar
        ? `function out = ${d.name}(${d.params.map((x) => x.name).join(", ")})`
        : `function ${d.name}(${d.params.map((x) => x.name).join(", ")})`;
      out.push(`${sig}\n${indent(stmts(d.body, outVar))}\nend`);
    } else if (d.kind === "struct") {
      out.push(`classdef ${d.name}\n  properties\n${
        d.fields.map((f) => `    ${f.name}`).join("\n")}\n  end\nend`);
      losses.t1("matlab/struct", "struct lowered to classdef with properties; field types dropped");
    } else if (d.kind === "enum") {
      out.push(`classdef ${d.name} < int32\n  enumeration\n${
        d.variants.map((v, i) => `    ${v}(${i})`).join("\n")}\n  end\nend`);
      losses.t1("matlab/enum", "enum lowered to enumeration class with synthesized values");
    } else if (d.kind === "const") {
      out.push(`${d.name} = ${E(d.value)};`);
      losses.t1("matlab/const", "const lowered to plain assignment; immutability not enforced");
    } else if (d.kind === "comment") out.push(`% ${d.text}`);
    else if (d.kind === "import") {
      out.push(`% import ${d.source}`);
      losses.t1("matlab/import", "import kept as comment; MATLAB path setup is manual");
    } else if (d.kind === "alias") {
      out.push(`% type ${d.name} (alias dropped)`);
      losses.t1("matlab/alias", "type alias has no MATLAB equivalent; kept as comment");
    } else if (d.kind === "native") {
      losses.t2(`native/${d.lang}`, "native block stays home");
      out.push(`% slop T2 native ${d.lang}`);
    }
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}

export const matlab = definePreset({
  schema: "slop.preset/1", id: "lang/matlab", name: "MATLAB",
  // "octave" is a registry alias key so --from octave resolves here.
  extensions: ["m", "octave"], semantics: matlabSem,
  lift: matlabLift, emit: matlabEmit,
});

// ===========================================================================
// Wolfram Language (Mathematica)
// Subset: f[x_] := body, Module/Block/With, If/Do/While/For, Print,
// lists {..}, associations <|k -> v|>, Function, pattern-typed params.
// Which/Table/pure #&/Apply/Span/multiple definitions: T2.
// Exact arithmetic (rationals/symbolic) has no IR equivalent: T1 noted
// when symbolic-looking calls cross; semantics block declares float53-ish
// division as "float" — the closest available value, not exactness.
// ===========================================================================
const wolframSem: Semantics = {
  intOverflow: "bigint", division: "float", truthiness: "strict-bool",
  null: "none", string: "utf8", async: "none", memory: "gc",
};
const WL_BUILTINS: Record<string, string> = {
  Print: "print", Length: "len", ToString: "str", Sin: "sin", Cos: "cos",
  Tan: "tan", Sqrt: "sqrt", Abs: "abs", Exp: "exp", Log: "log",
  Floor: "floor", Ceiling: "ceil", Round: "round", Min: "min", Max: "max",
};

function wolframLift(source: string) {
  const losses = new Losses();
  let src = stripComments(source, { block: ["(*", "*)"], quotes: ['"'] });
  if (/\b(Which|Table|Apply|MapThread|Fold|Nest|FixedPoint)\s*\[/.test(src))
    losses.t2("wolfram/functional", "Which/Table/Apply/Fold/Nest are native-only in this subset");
  if (/(^|[^A-Za-z0-9_])#\d?\s*&/.test(src) || /;;/.test(src) || /@@/.test(src))
    losses.t2("wolfram/pure-function", "#& pure functions, @@ Apply and ;; Span are native-only in this subset");
  src = src.replace(/<\|/g, "{").replace(/\|>/g, "}")
    .replace(/\^/g, "**").replace(/<>/g, "+").replace(/===/g, "==")
    .replace(/=!=\s*/g, "!= ").replace(/\/@/g, " /@ ");
  // bracket conversion: f[x] -> f(x), a[[i]] -> a[i], {..} stays list/map hook
  const raw = lex(src).filter((t) => t.kind !== "comment");
  const toks: Tok[] = [];
  const stack: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i]!, n = raw[i + 1];
    if (t.value === "[" && n?.value === "[") { stack.push("index"); toks.push({ ...t, value: "[" }); i++; continue; }
    if (t.value === "]" && n?.value === "]" && stack[stack.length - 1] === "index") {
      stack.pop(); toks.push({ ...t, value: "]" }); i++; continue;
    }
    if (t.value === "[") { stack.push("call"); toks.push({ ...t, value: "(" }); continue; }
    if (t.value === "]") {
      const kind = stack.pop();
      toks.push({ ...t, value: kind === "index" ? "]" : ")" }); continue;
    }
    if (t.value === ":" && n?.value === "=") { toks.push({ ...t, value: ":=" }); i++; continue; }
    if (t.value === ":" && n?.value === ">") {
      losses.t2("wolfram/rule-delayed", ":> delayed rules are native-only in this subset");
      toks.push({ ...t, value: "->" }); i++; continue;
    }
    if (t.value === "/" && n?.value === "@") { toks.push({ ...t, value: "/@" }); i++; continue; }
    toks.push(t);
  }
  const p = new Parser(toks, "wolfram");
  p.keywords = {
    True: { kind: "bool", value: true }, False: { kind: "bool", value: false },
    Null: { kind: "null" },
  };
  let indexNoted = false;

  p.primaryHook = (pp) => {
    if (pp.is("{")) { // list {1,2} or association {k -> v} (from <|..|>)
      pp.next();
      if (pp.is("}")) { pp.next(); return { kind: "array", items: [] }; }
      const first = pp.parseExpr();
      if (pp.is("->")) {
        const entries: { key: Expr; value: Expr }[] = [];
        let k = first;
        for (;;) {
          pp.expect("->");
          entries.push({ key: k, value: pp.parseExpr() });
          if (!pp.match(",")) break;
          k = pp.parseExpr();
        }
        pp.expect("}");
        return { kind: "map", entries };
      }
      const items = [first];
      while (pp.match(",")) items.push(pp.parseExpr());
      pp.expect("}");
      return { kind: "array", items };
    }
    return null;
  };

  function fix(e: Expr): Expr {
    if (e.kind === "call" && e.callee.kind === "name") {
      const n = e.callee.name;
      if (n === "Mod" && e.args.length === 2) return bin("%", fix(e.args[0]!), fix(e.args[1]!));
      if (n === "Quotient" && e.args.length === 2) return bin("//", fix(e.args[0]!), fix(e.args[1]!));
      if (n === "Function") {
        const [paramsE, bodyE] = e.args;
        const params: Param[] = paramsE?.kind === "array"
          ? paramsE.items.map((x) => ({ name: x.kind === "name" ? x.name : "_" }))
          : paramsE?.kind === "name" ? [{ name: paramsE.name }] : [];
        return { kind: "lambda", params, body: bodyE ? fix(bodyE) : { kind: "null" } };
      }
      if (WL_BUILTINS[n]) return call(WL_BUILTINS[n]!, e.args.map(fix));
      if (/^[A-Z]/.test(n))
        losses.t1("wolfram/symbolic", `built-in/symbolic call ${n}[...] kept verbatim; exact/symbolic semantics not preserved`);
    }
    if (e.kind === "index" && !indexNoted) { indexNoted = true;
      losses.t1("wolfram/index-base", "Wolfram Part indexing is 1-based; indexes cross unrebased"); }
    if (e.kind === "binary") return { ...e, left: fix(e.left), right: fix(e.right) };
    if (e.kind === "unary") return { ...e, expr: fix(e.expr) };
    if (e.kind === "call") return { ...e, callee: fix(e.callee), args: e.args.map(fix) };
    if (e.kind === "member") return { ...e, object: fix(e.object) };
    if (e.kind === "index") return { ...e, object: fix(e.object), index: fix(e.index) };
    if (e.kind === "array") return { ...e, items: e.items.map(fix) };
    if (e.kind === "map") return { ...e, entries: e.entries.map((x) => ({ key: fix(x.key), value: fix(x.value) })) };
    return e;
  }
  const expr = () => {
    let e = p.parseExpr();
    if (p.is("/@")) { // f /@ xs -> Map[f, xs] kept as call, T1
      p.next();
      losses.t1("wolfram/map", "/@ (Map) kept as Map call; target needs a map equivalent");
      e = call("Map", [fix(e), fix(p.parseExpr())]);
      return e;
    }
    if (p.is("->")) { // bare rule outside association
      losses.t2("wolfram/rule", "bare -> rules are native-only outside associations");
      p.next(); p.parseExpr();
    }
    return fix(e);
  };

  // compound expression: stmt; stmt; lastExpr  (lastIsReturn for fn bodies)
  function compound(lastIsReturn: boolean): Stmt[] {
    const out: Stmt[] = [];
    for (;;) {
      p.skipSemis();
      if (p.eof() || p.is(")") || p.is("}") || p.is("]") || p.is(",")) break;
      const s = stmtOrExpr();
      // lookahead: ; followed by terminator means trailing semi (Null result)
      if (p.is(";")) {
        out.push(...s);
        p.next();
        if (p.eof() || p.is(")") || p.is("}") || p.is("]") || p.is(",")) break;
        continue;
      }
      // final segment
      if (lastIsReturn && s.length === 1 && s[0]!.kind === "expr")
        out.push({ kind: "return", value: (s[0] as Extract<Stmt, { kind: "expr" }>).expr });
      else out.push(...s);
      break;
    }
    return out;
  }
  function blockStmts(lastIsReturn: boolean): Stmt[] {
    // Module[{x = 1, y}, body] / Block / With — already inside call parens
    return compound(lastIsReturn);
  }
  function stmtOrExpr(): Stmt[] {
    // assignment: name = expr  (but not ==)
    const save = p.pos;
    if (p.peek().kind === "ident" && p.peek(1).value === "=") {
      const varName = p.next().value; p.next();
      const value = expr();
      return [{ kind: "let", name: varName, mutable: true, init: value }];
    }
    // control heads are calls in Wolfram: If[..] Do[..] While[..] For[..]
    const head = p.peek().value;
    if (["If", "Do", "While", "For", "Module", "Block", "With", "Return", "Break", "Continue"].includes(head)
        && p.peek(1).value === "(") {
      p.next(); p.expect("(");
      if (head === "Return") {
        const v = p.is(")") ? undefined : expr();
        p.expect(")");
        return [{ kind: "return", value: v }];
      }
      if (head === "Break") { p.expect(")"); return [{ kind: "break" }]; }
      if (head === "Continue") { p.expect(")"); return [{ kind: "continue" }]; }
      if (head === "Module" || head === "Block" || head === "With") {
        if (head !== "Module")
          losses.t1("wolfram/scoping", `${head} scoping lowered to Module-like locals`);
        // locals list {x = 1, y}
        const locals: Stmt[] = [];
        if (p.is("{")) {
          p.next();
          while (!p.is("}") && !p.eof()) {
            const vn = p.ident();
            if (p.match("=")) locals.push({ kind: "let", name: vn, mutable: true, init: expr() });
            else locals.push({ kind: "let", name: vn, mutable: true });
            if (!p.match(",")) break;
          }
          p.expect("}");
        }
        p.expect(",");
        const body = blockStmts(false);
        p.expect(")");
        return [...locals, ...body];
      }
      if (head === "If") {
        const cond = expr(); p.expect(",");
        const then = compound(false);
        let els: Stmt[] | undefined;
        if (p.match(",")) els = compound(false);
        p.expect(")");
        return [{ kind: "if", cond, then, else: els }];
      }
      if (head === "While") {
        const cond = expr(); p.expect(",");
        const body = compound(false);
        p.expect(")");
        return [{ kind: "while", cond, body }];
      }
      if (head === "Do") {
        const body = compound(false);
        p.expect(",");
        // iterator {i, from, to} | {i, to} | {i, list}
        p.expect("{");
        const varName = p.ident(); p.expect(",");
        const a = expr();
        let stmt: Stmt;
        if (p.match(",")) {
          const b = expr();
          if (p.match(",")) { // step
            losses.t2("wolfram/do-step", "Do with step is native-only in this subset");
            expr();
          }
          stmt = { kind: "forRange", name: varName, from: a, to: b, inclusive: true, body };
        } else if (a.kind === "array" || a.kind === "name") {
          stmt = { kind: "forEach", name: varName, iter: a, body };
        } else {
          stmt = { kind: "forRange", name: varName, from: { kind: "int", value: 1 },
                   to: a, inclusive: true, body };
        }
        p.expect("}"); p.expect(")");
        return [stmt];
      }
      // For[init, test, incr, body]
      const init = stmtOrExpr(); p.expect(",");
      const cond = expr(); p.expect(",");
      const step = stmtOrExpr(); p.expect(",");
      const body = compound(false);
      p.expect(")");
      return [{ kind: "forC", init: init[0], cond, step: step[0], body }];
    }
    p.pos = save;
    return [{ kind: "expr", expr: expr() }];
  }

  const decls: Decl[] = [];
  const script: Stmt[] = [];
  const defined = new Set<string>();
  while (!p.eof()) {
    p.skipSemis();
    if (p.eof()) break;
    // definition: name[params_] := body | name[params_] = body
    const save = p.pos;
    if (p.peek().kind === "ident" && p.peek(1).value === "(") {
      const fname = p.next().value;
      p.expect("(");
      const params: Param[] = [];
      let isDef = true;
      if (!p.is(")")) {
        for (;;) {
          if (p.peek().kind !== "ident") { isDef = false; break; }
          // lexer folds the pattern blank into the ident: a_ / x_Integer
          const m = /^([A-Za-z][A-Za-z0-9]*)_([A-Z][A-Za-z]*)?$/.exec(p.next().value);
          if (!m) { isDef = false; break; }
          const pn = m[1]!;
          let type: Type | undefined;
          if (m[2]) {
            const tn = m[2];
            type = tn === "Integer" ? T.int : tn === "Real" ? T.float :
              tn === "String" ? T.string : tn === "Boolean" ? T.bool : T.named(tn);
          }
          let def: Expr | undefined;
          if (p.match(":")) def = expr();
          params.push({ name: pn, type, default: def });
          if (!p.match(",")) break;
        }
      }
      if (isDef && p.match(")") && (p.is(":=") || p.is("="))) {
        p.next();
        if (defined.has(fname))
          losses.t2("wolfram/multiple-definitions",
            `multiple definitions of ${fname} (pattern dispatch) are native-only`);
        defined.add(fname);
        const body = compound(true);
        decls.push({ kind: "fn", name: fname, params, body, exported: true });
        continue;
      }
      p.pos = save;
    }
    if (p.peek().kind === "ident" && p.peek(1).value === "=") {
      const vn = p.next().value; p.next();
      const value = expr();
      decls.push({ kind: "const", name: vn, value, exported: true });
      continue;
    }
    script.push(...stmtOrExpr());
    p.skipSemis();
  }
  if (script.length) decls.unshift({ kind: "fn", name: "_main", params: [], body: script });
  return { module: { decls }, losses };
}

function wolframEmit(module: Module) {
  const losses = new Losses();
  let indexNoted = false;
  const hooks: ExprHooks = {
    lang: "wolfram", losses,
    op: { "**": "^" },
    calls: Object.fromEntries(Object.entries(WL_BUILTINS).map(([k, v]) => [v, k])),
    nullLit: "Null", trueLit: "True", falseLit: "False",
    callFn: (callee, args, self) => {
      if (callee.kind === "name" && hooks.calls?.[callee.name])
        return `${hooks.calls[callee.name]}[${args.map(self).join(", ")}]`;
      return `${self(callee)}[${args.map(self).join(", ")}]`;
    },
    binFn: (op, l, r, self) =>
      op === "%" ? `Mod[${self(l)}, ${self(r)}]` :
      op === "//" ? `Quotient[${self(l)}, ${self(r)}]` : null,
    indexFn: (o, i, self) => {
      if (!indexNoted) { indexNoted = true;
        losses.t1("wolfram/index-base", "Wolfram Part indexing is 1-based; indexes cross unrebased"); }
      return `${self(o)}[[${self(i)}]]`;
    },
    memberFn: (o, f, self) => {
      losses.t1("wolfram/member", "member access lowered to association key lookup");
      return `${self(o)}[${JSON.stringify(f)}]`;
    },
    arrayFn: (items, self) => `{${items.map(self).join(", ")}}`,
    mapFn: (es, self) =>
      `<|${es.map(({ key, value }) => `${self(key)} -> ${self(value)}`).join(", ")}|>`,
    lambdaFn: (e, self) =>
      `Function[{${e.params.map((x) => x.name).join(", ")}}, ${
        Array.isArray(e.body) ? "Null" : self(e.body)}]`,
    interpFn: (parts, self) => {
      losses.t1("wolfram/interp", "interpolation lowered to StringJoin with ToString");
      return `StringJoin[${parts.map((x) =>
        typeof x === "string" ? JSON.stringify(x) : `ToString[${self(x)}]`).join(", ")}]`;
    },
  };
  const E = (e: Expr) => exprWith(e, hooks);
  function stmts(ss: Stmt[]): string {
    return ss.map(stmt).filter(Boolean).join(";\n");
  }
  function stmt(s: Stmt): string {
    switch (s.kind) {
      case "let": return s.init ? `${s.name} = ${E(s.init)}` : `${s.name} = Null`;
      case "assign": return `${E(s.target)} ${s.op === "=" ? "=" : s.op} ${E(s.value)}`;
      case "return": return s.value ? `Return[${E(s.value)}]` : "Return[]";
      case "expr": return E(s.expr);
      case "if":
        return `If[${E(s.cond)},\n${indent(stmts(s.then))}${
          s.else?.length ? `,\n${indent(stmts(s.else))}` : ""}\n]`;
      case "while": return `While[${E(s.cond)},\n${indent(stmts(s.body))}\n]`;
      case "forRange": {
        const to = s.inclusive ? E(s.to) : `(${E(s.to)} - 1)`;
        return `Do[\n${indent(stmts(s.body))},\n  {${s.name}, ${E(s.from)}, ${to}}\n]`;
      }
      case "forEach":
        return `Do[\n${indent(stmts(s.body))},\n  {${s.name}, ${E(s.iter)}}\n]`;
      case "forC":
        return `For[${s.init ? stmt(s.init) : ""}, ${s.cond ? E(s.cond) : "True"}, ${
          s.step ? stmt(s.step) : ""},\n${indent(stmts(s.body))}\n]`;
      case "break": return "Break[]";
      case "continue": return "Continue[]";
      case "comment": return `(* ${s.text} *)`;
      case "native":
        losses.t2(`native/${s.lang}`, "native block stays home");
        return `(* slop T2 native ${s.lang} *)`;
    }
  }
  const out: string[] = [];
  for (const d of module.decls) {
    if (d.kind === "fn" && d.name === "_main") out.push(stmts(d.body));
    else if (d.kind === "fn") {
      const sig = `${d.name}[${d.params.map((x) => `${x.name}_`).join(", ")}]`;
      if (d.body.length === 1 && d.body[0]!.kind === "return" &&
          (d.body[0] as Extract<Stmt, { kind: "return" }>).value) {
        out.push(`${sig} := ${E((d.body[0] as Extract<Stmt, { kind: "return" }>).value!)}`);
      } else if (!d.body.length) {
        out.push(`${sig} := Null`);
        losses.t1("wolfram/declaration", "declaration-only fn emitted with Null body; implement the definition");
      } else {
        const locals = [...localNames(d.body)]
          .filter((n) => !d.params.some((x) => x.name === n));
        out.push(`${sig} := Module[{${locals.join(", ")}},\n${indent(stmts(d.body))}\n]`);
      }
    } else if (d.kind === "struct") {
      out.push(`${d.name}[${d.fields.map((f) => `${f.name}_`).join(", ")}] := <|${
        d.fields.map((f) => `${JSON.stringify(f.name)} -> ${f.name}`).join(", ")}|>`);
      losses.t1("wolfram/struct", "struct lowered to association constructor function; field types dropped");
    } else if (d.kind === "enum") {
      out.push(`${d.name} = {${d.variants.map((v) => JSON.stringify(v)).join(", ")}}`);
      losses.t1("wolfram/enum", "enum lowered to list of strings");
    } else if (d.kind === "const") out.push(`${d.name} = ${E(d.value)}`);
    else if (d.kind === "comment") out.push(`(* ${d.text} *)`);
    else if (d.kind === "import") {
      out.push(`Needs[${JSON.stringify(d.source + "`")}]`);
      losses.t1("wolfram/import", "import lowered to Needs[...]; package name may need adjusting");
    } else if (d.kind === "alias") {
      out.push(`(* type ${d.name} (alias dropped) *)`);
      losses.t1("wolfram/alias", "type alias has no Wolfram equivalent; kept as comment");
    } else if (d.kind === "native") {
      losses.t2(`native/${d.lang}`, "native block stays home");
      out.push(`(* slop T2 native ${d.lang} *)`);
    }
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}

export const wolfram = definePreset({
  schema: "slop.preset/1", id: "lang/wolfram", name: "Wolfram",
  extensions: ["wl", "wls", "mathematica"], semantics: wolframSem,
  lift: wolframLift, emit: wolframEmit,
});

// ===========================================================================
// Prolog (ISO / SWI subset)
// Subset: ONE clause per predicate. add(A, B, R) :- R is A + B. lifts to
// fn add(a, b) returning a+b (last arg = output). Facts with constant args
// lift to _main calls (T1). Multiple clauses / cut / assert / DCG /
// findall: T2 — backtracking and unification-as-search do not fit IR, and
// flattening them would silently change the program.
// Emit: fn -> predicate with extra result arg; nested user-fn calls and
// indexes hoist to preceding goals. Loops refuse (recursion required).
// ===========================================================================
const prologSem: Semantics = {
  intOverflow: "bigint", division: "float", truthiness: "strict-bool",
  null: "none", string: "utf8", async: "none", memory: "gc",
};
const plVar = (n: string) =>
  n.split("_").filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join("") || "X";
const irVar = (n: string) =>
  n.replace(/^_+/, "").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase() || "_";

type PTok = { kind: "atom" | "var" | "num" | "str" | "punct" | "eof"; value: string };
function prologLex(src: string): PTok[] {
  const toks: PTok[] = [];
  let i = 0;
  const multi = [":-", "-->", "=:=", "=\\=", "=<", ">=", "\\=", "\\+", "//", "**", "->"];
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (c === "%") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (src.startsWith("/*", i)) {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2; continue;
    }
    if (c === '"') {
      let j = i + 1, v = "";
      while (j < src.length && src[j] !== '"') { if (src[j] === "\\") j++; v += src[j]; j++; }
      toks.push({ kind: "str", value: v }); i = j + 1; continue;
    }
    if (c === "'") {
      let j = i + 1, v = "";
      while (j < src.length && src[j] !== "'") { v += src[j]; j++; }
      toks.push({ kind: "atom", value: v }); i = j + 1; continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i;
      while (j < src.length && /[0-9.]/.test(src[j]!)) j++;
      // trailing . is clause terminator, not decimal point
      let v = src.slice(i, j);
      if (v.endsWith(".")) { v = v.slice(0, -1); j--; }
      toks.push({ kind: "num", value: v }); i = j; continue;
    }
    if (/[A-Z_]/.test(c)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j]!)) j++;
      toks.push({ kind: "var", value: src.slice(i, j) }); i = j; continue;
    }
    if (/[a-z]/.test(c)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j]!)) j++;
      toks.push({ kind: "atom", value: src.slice(i, j) }); i = j; continue;
    }
    const m = multi.find((x) => src.startsWith(x, i));
    if (m) { toks.push({ kind: "punct", value: m }); i += m.length; continue; }
    toks.push({ kind: "punct", value: c }); i++;
  }
  toks.push({ kind: "eof", value: "" });
  return toks;
}

function prologLift(source: string) {
  const losses = new Losses();
  if (/-->/.test(source)) losses.t2("prolog/dcg", "DCG rules (-->) are native-only");
  if (/\b(assert|asserta|assertz|retract|findall|bagof|setof|call|apply|repeat|forall)\b/.test(source))
    losses.t2("prolog/meta", "assert/retract/findall/call/repeat are native-only in this subset");
  const toks = prologLex(source);
  let pos = 0;
  const peek = (k = 0) => toks[Math.min(pos + k, toks.length - 1)]!;
  const next = () => toks[pos++]!;
  const is = (v: string) => peek().value === v;
  const match = (v: string) => { if (is(v)) { pos++; return true; } return false; };
  const expect = (v: string) => {
    if (!match(v)) throw new Error(`prolog: expected "${v}" got "${peek().value}"`);
  };

  // arithmetic / term expression with Prolog operators
  function parseTerm(): Expr { return parseCmp(); }
  function parseCmp(): Expr {
    let l = parseAdd();
    for (;;) {
      const op = peek().value;
      const map: Record<string, string> = {
        "=:=": "==", "=\\=": "!=", "=<": "<=", ">=": ">=", "<": "<", ">": ">",
        "==": "==", "\\==": "!=", "=": "==",
      };
      if (!(op in map)) return l;
      next();
      if (op === "=") losses.t1("prolog/unify", "= unification lowered to equality; binding side effects not preserved");
      l = bin(map[op]!, l, parseAdd());
    }
  }
  function parseAdd(): Expr {
    let l = parseMul();
    while (is("+") || is("-")) { const op = next().value; l = bin(op, l, parseMul()); }
    return l;
  }
  function parseMul(): Expr {
    let l = parsePow();
    for (;;) {
      const op = peek().value;
      if (!["*", "/", "//", "mod", "rem"].includes(op)) return l;
      next();
      l = bin(op === "mod" || op === "rem" ? "%" : op, l, parsePow());
    }
  }
  function parsePow(): Expr {
    const l = parseUnary();
    if (match("**")) return bin("**", l, parsePow());
    return l;
  }
  function parseUnary(): Expr {
    if (match("-")) return { kind: "unary", op: "-", expr: parseUnary() };
    if (match("\\+")) return { kind: "unary", op: "!", expr: parseUnary() };
    return parsePrimary();
  }
  function parsePrimary(): Expr {
    const t = next();
    if (t.kind === "num") {
      const isFloat = t.value.includes(".");
      return isFloat ? { kind: "float", value: parseFloat(t.value) }
                     : { kind: "int", value: parseInt(t.value) };
    }
    if (t.kind === "str") return { kind: "string", value: t.value };
    if (t.kind === "var") return name(irVar(t.value));
    if (t.value === "(") { const e = parseTerm(); expect(")"); return e; }
    if (t.value === "[") {
      const items: Expr[] = [];
      if (!is("]")) {
        do { items.push(parseTerm()); } while (match(","));
        if (match("|")) {
          losses.t2("prolog/list-tail", "[H|T] list-tail pattern is native-only in this subset");
          parseTerm();
        }
      }
      expect("]");
      return { kind: "array", items };
    }
    if (t.value === "!") {
      losses.t2("prolog/cut", "cut (!) is native-only");
      return name("cut");
    }
    if (t.kind === "atom") {
      if (t.value === "true") return { kind: "bool", value: true };
      if (t.value === "false" || t.value === "fail") return { kind: "bool", value: false };
      if (match("(")) {
        const args: Expr[] = [];
        if (!is(")")) { do { args.push(parseTerm()); } while (match(",")); }
        expect(")");
        if (["sqrt", "abs", "sin", "cos", "tan", "exp", "log", "floor", "ceil", "round", "min", "max"].includes(t.value))
          return call(t.value, args);
        if (t.value === "length" && args.length === 2) {
          losses.t1("prolog/length", "length/2 lowered to len() return convention");
          return call("len", [args[0]!]);
        }
        return call(t.value, args);
      }
      // bare atom = enum-ish string
      return { kind: "string", value: t.value };
    }
    throw new Error(`prolog: unexpected "${t.value}"`);
  }

  type Goal = { stmt?: Stmt; expr?: Expr; assignVar?: string; assignExpr?: Expr };
  function parseGoal(): Goal {
    // Var is Expr | Var = Expr
    if (peek().kind === "var" && (peek(1).value === "is" || peek(1).value === "=")) {
      const v = irVar(next().value);
      const op = next().value;
      const e = parseTerm();
      if (op === "=")
        losses.t1("prolog/unify-assign", "= unification lowered to assignment; failure on mismatch not preserved");
      return { assignVar: v, assignExpr: e };
    }
    if (peek().value === "(") {
      // (cond -> then ; else) or grouped goals
      next();
      const cond = parseTerm();
      if (match("->")) {
        const then = parseGoals([";"]);
        let els: Stmt[] | undefined;
        if (match(";")) els = parseGoals([")"]).map(goalStmt);
        expect(")");
        return { stmt: { kind: "if", cond, then: then.map(goalStmt), else: els } };
      }
      // grouped conjunction starting with an expr goal
      const rest: Goal[] = [{ expr: cond }];
      while (match(",")) rest.push(parseGoal());
      expect(")");
      return { stmt: { kind: "expr", expr: cond }, };
    }
    // call to a known fn-predicate: pred(args..., Out) -> Out = pred(args...)
    if (peek().kind === "atom" && fnPreds.has(peek().value) && peek(1).value === "(") {
      const pred = next().value;
      expect("(");
      const args: Expr[] = [];
      if (!is(")")) { do { args.push(parseTerm()); } while (match(",")); }
      expect(")");
      const pc = fnPreds.get(pred)!;
      const last = args[args.length - 1];
      if (args.length === pc + 1 && last?.kind === "name")
        return { assignVar: last.name, assignExpr: call(pred, args.slice(0, -1)) };
      return { expr: call(pred, args) };
    }
    const e = parseTerm();
    if (e.kind === "call" && e.callee.kind === "name" &&
        ["write", "writeln", "print"].includes(e.callee.name))
      return { expr: call("print", e.args) };
    if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "nl")
      return { expr: call("print", [{ kind: "string", value: "" }]) };
    return { expr: e };
  }
  function goalStmt(g: Goal): Stmt {
    if (g.stmt) return g.stmt;
    if (g.assignVar) return { kind: "let", name: g.assignVar, mutable: true, init: g.assignExpr };
    return { kind: "expr", expr: g.expr! };
  }
  function parseGoals(stops: string[]): Goal[] {
    const out: Goal[] = [parseGoal()];
    while (match(",")) {
      if (stops.includes(peek().value)) break;
      out.push(parseGoal());
    }
    if (is(";") && !stops.includes(";")) {
      losses.t2("prolog/disjunction", "goal disjunction (;) outside if-then-else is native-only");
      while (match(";")) parseGoal();
    }
    return out;
  }

  const decls: Decl[] = [];
  const main: Stmt[] = [];
  const seenPred = new Map<string, number>();
  const fnPreds = new Map<string, number>(); // pred -> IR param count
  while (peek().kind !== "eof") {
    if (match(":-")) { // directive
      if (peek().value === "use_module") {
        next(); expect("(");
        const lib = parseTerm();
        expect(")"); expect(".");
        decls.push({ kind: "import",
          source: lib.kind === "call" && lib.args[0]?.kind === "string"
            ? lib.args[0].value : "library" });
      } else {
        losses.t2("prolog/directive", "directives other than use_module are native-only");
        while (!is(".") && peek().kind !== "eof") next();
        match(".");
      }
      continue;
    }
    // head
    const headTok = next();
    if (headTok.kind !== "atom") throw new Error(`prolog: expected predicate name, got "${headTok.value}"`);
    const pred = headTok.value;
    const headArgs: Expr[] = [];
    if (match("(")) {
      if (!is(")")) { do { headArgs.push(parseTerm()); } while (match(",")); }
      expect(")");
    }
    const arity = headArgs.length;
    const key = `${pred}/${arity}`;
    seenPred.set(key, (seenPred.get(key) ?? 0) + 1);
    if (seenPred.get(key)! > 1)
      losses.t2("prolog/multiple-clauses",
        `multiple clauses for ${key}: backtracking search is native-only in this subset`);
    if (match(".")) { // fact
      if (headArgs.every((a) => a.kind !== "name")) {
        losses.t1("prolog/fact", `fact ${key} lowered to a call in _main; relational database semantics dropped`);
        main.push({ kind: "expr", expr: call(pred, headArgs) });
      } else if (arity === 0) {
        decls.push({ kind: "fn", name: pred, params: [],
          body: [{ kind: "return", value: { kind: "bool", value: true } }], exported: true });
      } else {
        losses.t2("prolog/fact-pattern", `fact ${key} with variable/pattern args is native-only`);
      }
      continue;
    }
    expect(":-");
    const goals = parseGoals(["."]);
    expect(".");
    const headVars = headArgs.map((a) => a.kind === "name" ? a.name : null);
    if (headVars.some((v) => v === null)) {
      losses.t2("prolog/head-pattern",
        `head pattern matching in ${key} is native-only; params must be plain variables`);
      continue;
    }
    // output convention: last head var assigned by a goal -> return value
    const outVar = headVars[headVars.length - 1];
    const outGoal = outVar
      ? goals.findIndex((g) => g.assignVar === outVar) : -1;
    if (outGoal >= 0 && arity >= 1) {
      const body: Stmt[] = [];
      goals.forEach((g, i) => {
        if (i === outGoal) body.push({ kind: "return", value: g.assignExpr });
        else body.push(goalStmt(g));
      });
      decls.push({ kind: "fn", name: pred,
        params: headVars.slice(0, -1).map((n) => ({ name: n! })),
        body, exported: true });
      fnPreds.set(pred, arity - 1);
    } else {
      losses.t1("prolog/predicate",
        `predicate ${key} has no output-arg assignment; lowered to fn returning true on success, failure semantics dropped`);
      decls.push({ kind: "fn", name: pred,
        params: headVars.map((n) => ({ name: n! })),
        body: [...goals.map(goalStmt),
               { kind: "return", value: { kind: "bool", value: true } }],
        exported: true });
    }
  }
  if (main.length) decls.unshift({ kind: "fn", name: "_main", params: [], body: main });
  return { module: { decls }, losses };
}

function prologEmit(module: Module) {
  const losses = new Losses();
  const userFns = fnNames(module);
  let tmpN = 0;
  // Hoist nested user-fn calls / indexes into preceding goals.
  function hoist(e: Expr, goals: string[]): Expr {
    if (e.kind === "call" && e.callee.kind === "name" && userFns.has(e.callee.name)) {
      const args = e.args.map((a) => hoist(a, goals));
      const tmp = `Tmp${++tmpN}`;
      goals.push(`${e.callee.name}(${[...args.map((a) => E(a, goals)), tmp].join(", ")})`);
      return name(tmp);
    }
    if (e.kind === "index") {
      const obj = hoist(e.object, goals), idx = hoist(e.index, goals);
      const tmp = `Tmp${++tmpN}`;
      losses.t1("prolog/index", "index lowered to nth0/3 goal (0-based)");
      goals.push(`nth0(${E(idx, goals)}, ${E(obj, goals)}, ${tmp})`);
      return name(tmp);
    }
    if (e.kind === "binary") return { ...e, left: hoist(e.left, goals), right: hoist(e.right, goals) };
    if (e.kind === "unary") return { ...e, expr: hoist(e.expr, goals) };
    if (e.kind === "call") return { ...e, callee: e.callee, args: e.args.map((a) => hoist(a, goals)) };
    if (e.kind === "array") return { ...e, items: e.items.map((a) => hoist(a, goals)) };
    return e;
  }
  function E(e: Expr, goals: string[] = []): string {
    const h: ExprHooks = {
      lang: "prolog", losses,
      op: { "==": "=:=", "!=": "=\\=", "<=": "=<", "&&": ",", "||": ";", "!": "\\+" },
      calls: {},
      nullLit: "[]", trueLit: "true", falseLit: "false",
      nameFn: (n) => (/^[A-Z]/.test(n) && !n.includes("_") ? n : plVar(n)),
      callFn: (callee, args, self) => {
        if (callee.kind === "name" && callee.name === "print")
          return `writeln(${args.map(self).join(", ")})`;
        if (callee.kind === "name" && callee.name === "len") {
          losses.t1("prolog/len", "len() in expression position needs length/2 hoisting; emitted inline");
          return `length(${args.map(self).join(", ")})`;
        }
        if (callee.kind === "name" && callee.name === "str")
          return `atom_string(${args.map(self).join(", ")}, _)`;
        return `${self(callee)}(${args.map(self).join(", ")})`;
      },
      memberFn: (o, f, self) => {
        losses.t2("prolog/member", "member access has no Prolog equivalent in this subset");
        return self(o);
      },
      mapFn: (es, self) => {
        losses.t1("prolog/map", "map lowered to SWI dict _{...}");
        return `_{${es.map(({ key, value }) =>
          `${key.kind === "string" ? key.value : self(key)}: ${self(value)}`).join(", ")}}`;
      },
      lambdaFn: () => {
        losses.t2("prolog/lambda", "lambda has no Prolog equivalent in this subset");
        return "true";
      },
      interpFn: (parts, self) => {
        losses.t1("prolog/interp", "interpolation lowered to format/2-style concatenation via atomic_list_concat");
        return `atomic_list_concat([${parts.map((x) =>
          typeof x === "string" ? JSON.stringify(x) : self(x)).join(", ")}], _)`;
      },
    };
    return exprWith(e, h);
  }
  function goalsOf(ss: Stmt[], resultVar?: string): string[] {
    const out: string[] = [];
    for (const s of ss) out.push(...stmtGoals(s, resultVar));
    return out;
  }
  function stmtGoals(s: Stmt, resultVar?: string): string[] {
    const pre: string[] = [];
    switch (s.kind) {
      case "let": {
        if (!s.init) return [];
        const v = hoist(s.init, pre);
        return [...pre, isArith(v) ? `${plVar(s.name)} is ${E(v)}`
                                    : `${plVar(s.name)} = ${E(v)}`];
      }
      case "assign": {
        const v = hoist(s.value, pre);
        if (s.op !== "=") {
          const t = s.target.kind === "name" ? plVar(s.target.name) : E(s.target);
          const op = s.op[0]!;
          return [...pre, `${t} is ${t} ${op} ${E(v)}`];
        }
        const t = s.target.kind === "name" ? plVar(s.target.name) : E(hoist(s.target, pre));
        return [...pre, isArith(v) ? `${t} is ${E(v)}` : `${t} = ${E(v)}`];
      }
      case "return": {
        if (!s.value) return resultVar ? [`${resultVar} = true`] : ["true"];
        const v = hoist(s.value, pre);
        if (!resultVar) return [...pre, E(v)];
        return [...pre, isArith(v) ? `${resultVar} is ${E(v)}`
                                    : `${resultVar} = ${E(v)}`];
      }
      case "expr": {
        if (s.expr.kind === "call" && s.expr.callee.kind === "name" &&
            userFns.has(s.expr.callee.name)) {
          const args = s.expr.args.map((a) => hoist(a, pre));
          return [...pre, `${s.expr.callee.name}(${
            [...args.map((a) => E(a)), `Tmp${++tmpN}`].join(", ")})`];
        }
        const v = hoist(s.expr, pre);
        return [...pre, E(v)];
      }
      case "if": {
        const cond = hoist(s.cond, pre);
        const then = goalsOf(s.then, resultVar).join(", ") || "true";
        const els = s.else?.length ? goalsOf(s.else, resultVar).join(", ") : "true";
        return [...pre, `(${E(cond)} -> ${then} ; ${els})`];
      }
      case "while": case "forRange": case "forEach": case "forC":
        losses.t2("prolog/loop", "loops need recursion in Prolog; refusing to invent a recursive predicate");
        return ["true"];
      case "break": case "continue":
        losses.t2("prolog/break", "break/continue have no Prolog equivalent");
        return ["true"];
      case "comment": return [`% ${s.text}`];
      case "native":
        losses.t2(`native/${s.lang}`, "native block stays home");
        return [`% slop T2 native ${s.lang}`];
    }
  }
  const out: string[] = [];
  for (const d of module.decls) {
    if (d.kind === "fn" && d.name === "_main") {
      const g = goalsOf(d.body);
      out.push(`main :-\n${indent(g.join(",\n"))}.`);
      losses.t1("prolog/main", "top-level statements lowered to main/0 predicate; call it explicitly");
    } else if (d.kind === "fn") {
      if (d.params.some((x) => x.type))
        losses.t1("prolog/types", "parameter types dropped; Prolog is untyped");
      if (!d.body.length) {
        out.push(`${d.name}(${[...d.params.map((x) => plVar(x.name)), "Result"].join(", ")}) :- Result = true.`);
        losses.t1("prolog/declaration", "declaration-only fn emitted as stub predicate; implement the clause");
        continue;
      }
      const g = goalsOf(d.body, "Result");
      out.push(`${d.name}(${[...d.params.map((x) => plVar(x.name)), "Result"].join(", ")}) :-\n${
        indent(g.join(",\n"))}.`);
    } else if (d.kind === "struct") {
      losses.t2("prolog/struct", "struct has no Prolog equivalent in this subset (compound terms need a convention decision)");
      out.push(`% struct ${d.name} { ${d.fields.map((f) => f.name).join(", ")} }`);
    } else if (d.kind === "enum") {
      out.push(d.variants.map((v) => `${d.name.toLowerCase()}(${v.toLowerCase()}).`).join("\n"));
      losses.t1("prolog/enum", "enum lowered to facts");
    } else if (d.kind === "const") {
      out.push(`${d.name.toLowerCase()}(${E(d.value)}).`);
      losses.t1("prolog/const", "const lowered to a fact");
    } else if (d.kind === "comment") out.push(`% ${d.text}`);
    else if (d.kind === "import") out.push(`:- use_module(library(${d.source})).`);
    else if (d.kind === "alias") {
      out.push(`% type ${d.name} (alias dropped)`);
      losses.t1("prolog/alias", "type alias has no Prolog equivalent; kept as comment");
    } else if (d.kind === "native") {
      losses.t2(`native/${d.lang}`, "native block stays home");
      out.push(`% slop T2 native ${d.lang}`);
    }
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}

export const prolog = definePreset({
  schema: "slop.preset/1", id: "lang/prolog", name: "Prolog",
  // .pl belongs to Perl in the registry; claim .pro/.prolog only.
  extensions: ["pro", "prolog"], semantics: prologSem,
  lift: prologLift, emit: prologEmit,
});

// ===========================================================================
// Smalltalk (Pharo / Tonel subset)
// Lift: Tonel Class { #name: #Foo, #instVars: [...] } -> struct;
// Class >> selector: a with: b [ ^ expr ] -> fn (selector flattened,
// host class T1-dropped); scripts -> _main. Messages: unary > binary >
// keyword, binary left-assoc with NO operator precedence (tree preserved).
// Transcript show: -> print, size -> len, at: -> index (1-based T1),
// do:/to:do:/ifTrue:ifFalse:/whileTrue: -> control flow.
// Cascades (;), super, thisContext, primitives <primitive:>: T2.
// ===========================================================================
const smalltalkSem: Semantics = {
  intOverflow: "bigint", division: "float", truthiness: "strict-bool",
  null: "nil", string: "utf16", async: "none", memory: "gc",
};

type STok = { kind: "ident" | "keyword" | "symbol" | "str" | "num" | "punct" | "eof"; value: string };
function smalltalkLex(src: string): STok[] {
  const toks: STok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (c === '"') { // comment
      i++;
      while (i < src.length && src[i] !== '"') i++;
      i++; continue;
    }
    if (c === "'") {
      let j = i + 1, v = "";
      while (j < src.length) {
        if (src[j] === "'" && src[j + 1] === "'") { v += "'"; j += 2; continue; }
        if (src[j] === "'") break;
        v += src[j]; j++;
      }
      toks.push({ kind: "str", value: v }); i = j + 1; continue;
    }
    if (c === "#" && src[i + 1] === "'") {
      let j = i + 2, v = "";
      while (j < src.length && src[j] !== "'") { v += src[j]; j++; }
      toks.push({ kind: "symbol", value: v }); i = j + 1; continue;
    }
    if (c === "#" && /[A-Za-z_]/.test(src[i + 1] ?? "")) {
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_:]/.test(src[j]!)) j++;
      toks.push({ kind: "symbol", value: src.slice(i + 1, j) }); i = j; continue;
    }
    if (c === "$") { toks.push({ kind: "str", value: src[i + 1] ?? "" }); i += 2; continue; }
    if (/[0-9]/.test(c)) {
      let j = i;
      while (j < src.length && /[0-9.]/.test(src[j]!)) j++;
      let v = src.slice(i, j);
      if (v.endsWith(".")) { v = v.slice(0, -1); j--; }
      toks.push({ kind: "num", value: v }); i = j; continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j]!)) j++;
      const word = src.slice(i, j);
      if (src[j] === ":" && src[j + 1] !== "=") {
        toks.push({ kind: "keyword", value: word + ":" }); i = j + 1;
      } else {
        toks.push({ kind: "ident", value: word }); i = j;
      }
      continue;
    }
    const multi = [":=", ">>", "<=", ">=", "~=", "==", "~~", "//", "\\\\"];
    const m = multi.find((x) => src.startsWith(x, i));
    if (m) { toks.push({ kind: "punct", value: m }); i += m.length; continue; }
    toks.push({ kind: "punct", value: c }); i++;
  }
  toks.push({ kind: "eof", value: "" });
  return toks;
}

function smalltalkLift(source: string) {
  const losses = new Losses();
  if (/\bsuper\b|\bthisContext\b|<primitive:/.test(source))
    losses.t2("smalltalk/super", "super/thisContext/primitives are native-only");
  const toks = smalltalkLex(source);
  let pos = 0;
  const peek = (k = 0) => toks[Math.min(pos + k, toks.length - 1)]!;
  const next = () => toks[pos++]!;
  const is = (v: string) => peek().value === v;
  const match = (v: string) => { if (is(v)) { pos++; return true; } return false; };
  const expect = (v: string) => {
    if (!match(v)) throw new Error(`smalltalk: expected "${v}" got "${peek().value}"`);
  };
  let indexNoted = false;
  const declared = new Set<string>();
  const selectorName = (parts: string[]) =>
    parts.map((x) => x.replace(/:$/, "")).join("_");

  // message expression: keyword > binary > unary (Smalltalk precedence)
  function parseExpr(): Expr {
    let e = parseBinary();
    if (peek().kind === "keyword") {
      const parts: string[] = [];
      const args: Expr[] = [];
      while (peek().kind === "keyword") {
        parts.push(next().value);
        args.push(parseBinary());
      }
      e = message(e, parts, args);
    }
    if (is(";")) {
      losses.t2("smalltalk/cascade", "message cascades (;) are native-only in this subset");
      while (match(";")) parseExpr();
    }
    return e;
  }
  const BINOPS: Record<string, string> = {
    "+": "+", "-": "-", "*": "*", "/": "/", "//": "//", "\\\\": "%",
    "=": "==", "~=": "!=", "==": "==", "~~": "!=", "<": "<", ">": ">",
    "<=": "<=", ">=": ">=", "&": "&&", "|": "||", ",": "+",
  };
  function parseBinary(): Expr {
    let l = parseUnary();
    while (peek().value in BINOPS && peek().kind === "punct") {
      const op = next().value;
      if (op === "==" || op === "~~")
        losses.t1("smalltalk/identity", "identity == / ~~ lowered to equality");
      if (op === ",")
        losses.t1("smalltalk/concat", ", concatenation lowered to +");
      if (op === "&" || op === "|")
        losses.t1("smalltalk/eager-logic", "& / | are eager in Smalltalk; lowered to && / ||");
      l = bin(BINOPS[op]!, l, parseUnary());
    }
    return l;
  }
  function parseUnary(): Expr {
    let e = parsePrimary();
    while (peek().kind === "ident" && peek().value !== "true" &&
           peek().value !== "false" && peek().value !== "nil") {
      const sel = next().value;
      e = message(e, [sel], []);
    }
    return e;
  }
  function message(recv: Expr, parts: string[], args: Expr[]): Expr {
    const sel = parts.join("");
    if (recv.kind === "name" && recv.name === "Transcript") {
      if (sel === "show:" || sel === "showCr:") return call("print", args);
      if (sel === "cr") return call("print", [{ kind: "string", value: "" }]);
    }
    if (sel === "size") return call("len", [recv]);
    if (sel === "printString" || sel === "asString") return call("str", [recv]);
    if (sel === "not") return { kind: "unary", op: "!", expr: recv };
    if (sel === "isNil") return bin("==", recv, { kind: "null" });
    if (sel === "notNil") return bin("!=", recv, { kind: "null" });
    if (sel === "at:" && args.length === 1) {
      if (!indexNoted) { indexNoted = true;
        losses.t1("smalltalk/index-base", "Smalltalk at: is 1-based; indexes cross unrebased"); }
      return { kind: "index", object: recv, index: args[0]! };
    }
    if (sel === "and:" || sel === "or:") {
      const a = args[0];
      const inner = a?.kind === "lambda" && !Array.isArray(a.body) ? a.body : a;
      return bin(sel === "and:" ? "&&" : "||", recv, inner ?? { kind: "bool", value: true });
    }
    if (recv.kind === "name" && recv.name === "self") {
      losses.t1("smalltalk/self-message", "self message lowered to plain function call");
      return call(selectorName(parts), args);
    }
    // generic message -> member call with flattened selector
    return { kind: "call",
      callee: { kind: "member", object: recv, name: selectorName(parts) }, args };
  }
  function parseBlock(): Expr {
    expect("[");
    const params: Param[] = [];
    while (is(":")) { next(); params.push({ name: next().value }); }
    if (params.length) expect("|");
    const body = parseStmts(["]"]);
    expect("]");
    // single return/expr block -> expr lambda
    if (body.length === 1 && body[0]!.kind === "expr")
      return { kind: "lambda", params, body: (body[0] as Extract<Stmt, { kind: "expr" }>).expr };
    return { kind: "lambda", params, body };
  }
  function parsePrimary(): Expr {
    const t = next();
    if (t.kind === "num") {
      const isFloat = t.value.includes(".");
      return isFloat ? { kind: "float", value: parseFloat(t.value) }
                     : { kind: "int", value: parseInt(t.value) };
    }
    if (t.kind === "str") return { kind: "string", value: t.value };
    if (t.kind === "symbol") return { kind: "string", value: t.value };
    if (t.value === "#") { // literal array #(1 2 'x')
      expect("(");
      const items: Expr[] = [];
      while (!is(")") && peek().kind !== "eof") items.push(parsePrimary());
      expect(")");
      return { kind: "array", items };
    }
    if (t.value === "(") { const e = parseExpr(); expect(")"); return e; }
    if (t.value === "[") { pos--; return parseBlock(); }
    if (t.value === "{") { // dynamic array {a. b}
      const items: Expr[] = [];
      while (!is("}") && peek().kind !== "eof") {
        items.push(parseExpr());
        if (!match(".")) break;
      }
      expect("}");
      return { kind: "array", items };
    }
    if (t.value === "-") return { kind: "unary", op: "-", expr: parsePrimary() };
    if (t.kind === "ident") {
      if (t.value === "true") return { kind: "bool", value: true };
      if (t.value === "false") return { kind: "bool", value: false };
      if (t.value === "nil") return { kind: "null" };
      return name(t.value);
    }
    throw new Error(`smalltalk: unexpected "${t.value}"`);
  }

  function parseStmts(stops: string[]): Stmt[] {
    const out: Stmt[] = [];
    // temps | x y |
    if (is("|")) {
      next();
      while (!is("|") && peek().kind !== "eof") {
        const vn = next().value;
        declared.add(vn);
        out.push({ kind: "let", name: vn, mutable: true });
      }
      expect("|");
    }
    while (peek().kind !== "eof" && !stops.includes(peek().value)) {
      if (match(".")) continue;
      out.push(...parseStmt());
      match(".");
    }
    return out;
  }
  function blockBody(e: Expr | undefined): Stmt[] {
    if (!e) return [];
    if (e.kind === "lambda")
      return Array.isArray(e.body) ? e.body : [{ kind: "expr", expr: e.body }];
    return [{ kind: "expr", expr: e }];
  }
  function parseStmt(): Stmt[] {
    if (match("^")) return [{ kind: "return", value: parseExpr() }];
    // assignment ident := expr
    if (peek().kind === "ident" && peek(1).value === ":=") {
      const vn = next().value; next();
      const init = parseExpr();
      if (declared.has(vn))
        return [{ kind: "assign", target: name(vn), op: "=", value: init }];
      declared.add(vn);
      return [{ kind: "let", name: vn, mutable: true, init }];
    }
    // control messages need stmt-level handling: recv ifTrue: [..] etc.
    const save = pos;
    const recv = parseBinary();
    if (peek().kind === "keyword") {
      const parts: string[] = [];
      const args: Expr[] = [];
      while (peek().kind === "keyword") {
        parts.push(next().value);
        args.push(parseBinary());
      }
      const sel = parts.join("");
      if (sel === "ifTrue:" || sel === "ifTrue:ifFalse:" || sel === "ifFalse:" ||
          sel === "ifFalse:ifTrue:") {
        const thenB = sel.startsWith("ifTrue") ? args[0] : args[1];
        const elseB = sel.startsWith("ifTrue") ? args[1] : args[0];
        return [{ kind: "if", cond: recv, then: blockBody(thenB),
                  else: elseB ? blockBody(elseB) : undefined }];
      }
      if (sel === "whileTrue:" || sel === "whileFalse:") {
        const cond = recv.kind === "lambda" && !Array.isArray(recv.body)
          ? recv.body : recv;
        return [{ kind: "while",
          cond: sel === "whileFalse:" ? { kind: "unary", op: "!", expr: cond } : cond,
          body: blockBody(args[0]) }];
      }
      if (sel === "do:") {
        const blk = args[0];
        const varName = blk?.kind === "lambda" ? blk.params[0]?.name ?? "x" : "x";
        return [{ kind: "forEach", name: varName, iter: recv, body: blockBody(blk) }];
      }
      if (sel === "to:do:" || sel === "to:by:do:") {
        const blk = args[args.length - 1];
        const varName = blk?.kind === "lambda" ? blk.params[0]?.name ?? "i" : "i";
        if (sel === "to:by:do:")
          losses.t2("smalltalk/to-by-do", "to:by:do: with step is native-only in this subset");
        return [{ kind: "forRange", name: varName, from: recv,
                  to: args[0]!, inclusive: true, body: blockBody(blk) }];
      }
      if (sel === "at:put:") {
        if (!indexNoted) { indexNoted = true;
          losses.t1("smalltalk/index-base", "Smalltalk at:put: is 1-based; indexes cross unrebased"); }
        return [{ kind: "assign",
          target: { kind: "index", object: recv, index: args[0]! },
          op: "=", value: args[1]! }];
      }
      if (sel === "timesRepeat:") {
        return [{ kind: "forRange", name: "_i", from: { kind: "int", value: 1 },
                  to: recv, inclusive: true, body: blockBody(args[0]) }];
      }
      const e = message(recv, parts, args);
      if (is(";")) {
        losses.t2("smalltalk/cascade", "message cascades (;) are native-only in this subset");
        while (match(";")) parseExpr();
      }
      return [{ kind: "expr", expr: e }];
    }
    void save;
    return [{ kind: "expr", expr: recv }];
  }

  const decls: Decl[] = [];
  const script: Stmt[] = [];
  const seenFn = new Set<string>();
  while (peek().kind !== "eof") {
    // Tonel class definition: Class { #name : #Foo, #instVars : [ 'x' ] }
    if (peek().value === "Class" && peek(1).value === "{") {
      next(); expect("{");
      let cls = "Unknown";
      const fields: { name: string; type?: Type }[] = [];
      while (!is("}") && peek().kind !== "eof") {
        const key = next().value; // symbol name/instVars/...
        expect(":");
        if (key === "name") cls = next().value;
        else if (key === "instVars" || key === "classInstVars") {
          expect("[");
          while (!is("]") && peek().kind !== "eof") {
            const f = next();
            if (f.kind === "str" || f.kind === "symbol")
              fields.push({ name: f.value, type: T.any });
          }
          expect("]");
        } else {
          // skip value (symbol/string/array)
          if (is("[")) { let d = 0; do { const v = next().value;
            if (v === "[") d++; if (v === "]") d--; } while (d > 0 && peek().kind !== "eof"); }
          else next();
          if (key === "superclass")
            losses.t1("smalltalk/superclass", "superclass dropped; struct has no inheritance");
        }
        match(",");
      }
      expect("}");
      decls.push({ kind: "struct", name: cls, fields, exported: true });
      continue;
    }
    // Tonel method: ClassName >> selector [ body ]  (or ClassName class >>)
    if (peek().kind === "ident" && (peek(1).value === ">>" ||
        (peek(1).value === "class" && peek(2).value === ">>"))) {
      const cls = next().value;
      if (is("class")) next();
      next(); // >>
      const parts: string[] = [];
      const params: Param[] = [];
      if (peek().kind === "keyword") {
        while (peek().kind === "keyword") {
          parts.push(next().value);
          params.push({ name: next().value });
        }
      } else if (peek().kind === "ident") {
        parts.push(next().value);
      } else if (peek().kind === "punct") { // binary selector + arg
        parts.push(next().value);
        params.push({ name: next().value });
      }
      const fname = selectorName(parts).replace(/[^A-Za-z0-9_]/g, "_");
      if (seenFn.has(fname))
        losses.t2("smalltalk/selector-collision",
          `selector ${parts.join("")} defined on multiple classes; host class would be lost`);
      seenFn.add(fname);
      losses.t1("smalltalk/host-class", `method on ${cls} lowered to plain fn ${fname}; host class dropped`);
      expect("[");
      for (const prm of params) declared.add(prm.name);
      const body = parseStmts(["]"]);
      expect("]");
      decls.push({ kind: "fn", name: fname, params, body, exported: true });
      continue;
    }
    script.push(...parseStmts([]));
    break;
  }
  // merge temp lets with later assignment to same name (let without init + let with init)
  const clean = (ss: Stmt[]): Stmt[] => {
    const declared = new Set<string>();
    return ss.filter((s) => {
      if (s.kind === "let" && !s.init) { declared.add(s.name); return false; }
      return true;
    }).map((s) => s);
  };
  for (const d of decls) if (d.kind === "fn") d.body = clean(d.body);
  if (script.length)
    decls.unshift({ kind: "fn", name: "_main", params: [], body: clean(script) });
  return { module: { decls }, losses };
}

function smalltalkEmit(module: Module) {
  const losses = new Losses();
  const userFns = fnNames(module);
  let indexNoted = false;
  const selectorFor = (fname: string, arity: number): string[] => {
    if (arity === 0) return [fname];
    // Inverse of lift flattening: add_with/2 -> add:with: (round-trip stable).
    const segs = fname.split("_").filter(Boolean);
    if (segs.length >= arity) {
      const head = segs.slice(0, segs.length - arity + 1).join("_");
      return [head + ":", ...segs.slice(segs.length - arity + 1).map((x) => x + ":")];
    }
    const parts = [fname + ":"];
    for (let i = 1; i < arity; i++) parts.push("with:");
    return parts;
  };
  function E(e: Expr): string {
    const h: ExprHooks = {
      lang: "smalltalk", losses,
      op: { "==": "=", "!=": "~=", "%": "\\\\", "&&": "&", "||": "|" },
      calls: {},
      nullLit: "nil", trueLit: "true", falseLit: "false",
      stringFn: (v) => `'${v.replace(/'/g, "''")}'`,
      callFn: (callee, args, self) => {
        if (callee.kind === "name" && callee.name === "print")
          return `Transcript show: ${args.map(self).join(", ")}`;
        if (callee.kind === "name" && callee.name === "len")
          return `${self(args[0]!)} size`;
        if (callee.kind === "name" && callee.name === "str")
          return `${self(args[0]!)} printString`;
        if (callee.kind === "name" && userFns.has(callee.name)) {
          const sel = selectorFor(callee.name, args.length);
          if (!args.length) return `self ${callee.name}`;
          return `self ${sel.map((s, i) => `${s} ${self(args[i]!)}`).join(" ")}`;
        }
        if (callee.kind === "member") {
          const sel = selectorFor(callee.name, args.length);
          if (!args.length) return `${self(callee.object)} ${callee.name}`;
          return `${self(callee.object)} ${sel.map((s, i) => `${s} ${self(args[i]!)}`).join(" ")}`;
        }
        return `${self(callee)} value: ${args.map(self).join(" value: ")}`;
      },
      indexFn: (o, i, self) => {
        if (!indexNoted) { indexNoted = true;
          losses.t1("smalltalk/index-base", "Smalltalk at: is 1-based; indexes cross unrebased"); }
        return `${self(o)} at: ${self(i)}`;
      },
      memberFn: (o, f, self) => `${self(o)} ${f}`,
      arrayFn: (items, self) => `{ ${items.map(self).join(". ")} }`,
      mapFn: (es, self) => {
        losses.t1("smalltalk/map", "map lowered to Dictionary newFromPairs:");
        return `(Dictionary newFromPairs: { ${es.map(({ key, value }) =>
          `${key.kind === "string" ? `#${key.value}` : self(key)}. ${self(value)}`).join(". ")} })`;
      },
      lambdaFn: (e, self) => {
        const params = e.params.map((x) => `:${x.name}`).join(" ");
        const body = Array.isArray(e.body) ? stmts(e.body) : `^ ${self(e.body)}`;
        return `[ ${params}${params ? " | " : ""}${body} ]`;
      },
      interpFn: (parts, self) => {
        losses.t1("smalltalk/interp", "interpolation lowered to , concatenation with printString");
        return parts.map((x) => typeof x === "string"
          ? `'${x.replace(/'/g, "''")}'` : `${self(x)} printString`).join(" , ");
      },
      binFn: (op, l, r, self) => {
        if (op === "&&" || op === "||") {
          losses.t1("smalltalk/eager-logic", "&& / || lowered to eager & / |");
          return `(${self(l)} ${op === "&&" ? "&" : "|"} ${self(r)})`;
        }
        return null;
      },
      // unary ! handled below via op map absence: exprWith prints !x; fix:
    };
    if (e.kind === "unary" && e.op === "!") return `${E(e.expr)} not`;
    return exprWith(e, h);
  }
  function stmts(ss: Stmt[]): string {
    return ss.map(stmt).filter(Boolean).join("\n");
  }
  function stmt(s: Stmt): string {
    switch (s.kind) {
      case "let": return s.init ? `${s.name} := ${E(s.init)}.` : "";
      case "assign": {
        if (s.target.kind === "index")
          return `${E(s.target.object)} at: ${E(s.target.index)} put: ${E(s.value)}.`;
        const t = s.target.kind === "name" ? s.target.name : E(s.target);
        if (s.op === "=") return `${t} := ${E(s.value)}.`;
        return `${t} := ${t} ${s.op[0]} ${E(s.value)}.`;
      }
      case "return": return s.value ? `^ ${E(s.value)}` : "^ self";
      case "expr": return `${E(s.expr)}.`;
      case "if":
        return `${E(s.cond)} ifTrue: [\n${indent(stmts(s.then))}\n]${
          s.else?.length ? ` ifFalse: [\n${indent(stmts(s.else))}\n]` : ""}.`;
      case "while":
        return `[ ${E(s.cond)} ] whileTrue: [\n${indent(stmts(s.body))}\n].`;
      case "forRange": {
        const to = s.inclusive ? E(s.to) : `(${E(s.to)} - 1)`;
        return `${E(s.from)} to: ${to} do: [ :${s.name} |\n${indent(stmts(s.body))}\n].`;
      }
      case "forEach":
        return `${E(s.iter)} do: [ :${s.name} |\n${indent(stmts(s.body))}\n].`;
      case "forC": {
        const init = s.init ? stmt(s.init) + "\n" : "";
        const step = s.step ? "\n" + indent(stmt(s.step).replace(/\.$/, "")) : "";
        return `${init}[ ${s.cond ? E(s.cond) : "true"} ] whileTrue: [\n${
          indent(stmts(s.body))}${step}\n].`;
      }
      case "break": case "continue":
        losses.t2("smalltalk/break", "break/continue have no Smalltalk equivalent in do: blocks");
        return "";
      case "comment": return `"${s.text}"`;
      case "native":
        losses.t2(`native/${s.lang}`, "native block stays home");
        return `"slop T2 native ${s.lang}"`;
    }
  }
  const out: string[] = [];
  for (const d of module.decls) {
    if (d.kind === "fn" && d.name === "_main") {
      const temps = [...localNames(d.body)];
      out.push(`${temps.length ? `| ${temps.join(" ")} |\n` : ""}${stmts(d.body)}`);
    } else if (d.kind === "fn") {
      const sel = selectorFor(d.name, d.params.length);
      const sig = d.params.length
        ? sel.map((s, i) => `${s} ${d.params[i]!.name}`).join(" ")
        : d.name;
      const temps = [...localNames(d.body)]
        .filter((n) => !d.params.some((x) => x.name === n));
      losses.t1("smalltalk/host-class", `fn ${d.name} emitted as method on Object; choose a real host class`);
      out.push(`Object >> ${sig} [\n${temps.length ? `  | ${temps.join(" ")} |\n` : ""}${
        indent(stmts(d.body))}\n]`);
    } else if (d.kind === "struct") {
      out.push(`Class {\n\t#name : #${d.name},\n\t#superclass : #Object,\n\t#instVars : [\n${
        d.fields.map((f) => `\t\t'${f.name}'`).join(",\n")}\n\t],\n\t#category : #'Slop'\n}`);
      losses.t1("smalltalk/struct", "struct lowered to Tonel class definition; field types dropped");
    } else if (d.kind === "enum") {
      out.push(`${d.name} := #( ${d.variants.join(" ")} ).`);
      losses.t1("smalltalk/enum", "enum lowered to literal array of symbols");
    } else if (d.kind === "const") {
      out.push(`${d.name} := ${E(d.value)}.`);
      losses.t1("smalltalk/const", "const lowered to global assignment");
    } else if (d.kind === "comment") out.push(`"${d.text}"`);
    else if (d.kind === "import") {
      out.push(`"import ${d.source} (load the package manually)"`);
      losses.t1("smalltalk/import", "import kept as comment; package loading is manual");
    } else if (d.kind === "alias") {
      out.push(`"type ${d.name} (alias dropped)"`);
      losses.t1("smalltalk/alias", "type alias has no Smalltalk equivalent; kept as comment");
    } else if (d.kind === "native") {
      losses.t2(`native/${d.lang}`, "native block stays home");
      out.push(`"slop T2 native ${d.lang}"`);
    }
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}

export const smalltalk = definePreset({
  schema: "slop.preset/1", id: "lang/smalltalk", name: "Smalltalk",
  extensions: ["st"], semantics: smalltalkSem,
  lift: smalltalkLift, emit: smalltalkEmit,
});

// ===========================================================================
// APL (Dyalog subset)
// Lift: dfns name ← { ⍺+⍵ }, tradfns ∇ r←name a b ... ∇, assignment ←,
// ⎕← print, :If/:While/:For control, strand literals, reduction +/.
// APL evaluates right-to-left with no operator precedence; the IR tree
// preserves that grouping and emit parenthesises everything.
// Outer/inner product (∘. +.), each (¨), scan (\), goto (→), ⎕ system
// functions other than ⎕←: T2. Indexing 1-based (⎕IO assumed 1), T1.
// ===========================================================================
const aplSem: Semantics = {
  intOverflow: "float53", division: "float", truthiness: "c-like",
  null: "none", string: "utf16", async: "none", memory: "gc",
};

type ATok = { kind: "name" | "num" | "str" | "glyph" | "punct" | "eof"; value: string };
function aplLex(src: string): ATok[] {
  const toks: ATok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "⍝") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (/\s/.test(c)) { if (c === "\n") toks.push({ kind: "punct", value: "⋄" }); i++; continue; }
    if (c === "'") {
      let j = i + 1, v = "";
      while (j < src.length) {
        if (src[j] === "'" && src[j + 1] === "'") { v += "'"; j += 2; continue; }
        if (src[j] === "'") break;
        v += src[j]; j++;
      }
      toks.push({ kind: "str", value: v }); i = j + 1; continue;
    }
    if (/[0-9]/.test(c) || (c === "¯" && /[0-9]/.test(src[i + 1] ?? ""))) {
      let j = i + (c === "¯" ? 1 : 0);
      while (j < src.length && /[0-9.]/.test(src[j]!)) j++;
      if (src[j] === "e" || src[j] === "E") {
        j++; if (src[j] === "¯" || src[j] === "-") j++;
        while (j < src.length && /[0-9]/.test(src[j]!)) j++;
      }
      toks.push({ kind: "num", value: src.slice(i, j).replace(/¯/g, "-") });
      i = j; continue;
    }
    if (/[A-Za-z_∆]/.test(c)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_∆]/.test(src[j]!)) j++;
      toks.push({ kind: "name", value: src.slice(i, j).replace(/∆/g, "_") });
      i = j; continue;
    }
    if (src.startsWith("⎕←", i)) { toks.push({ kind: "glyph", value: "⎕←" }); i += 2; continue; }
    if (src.startsWith("∘.", i)) { toks.push({ kind: "glyph", value: "∘." }); i += 2; continue; }
    if (src.startsWith(":If", i) || src.startsWith(":Else", i) ||
        src.startsWith(":EndIf", i) || src.startsWith(":While", i) ||
        src.startsWith(":EndWhile", i) || src.startsWith(":For", i) ||
        src.startsWith(":In", i) || src.startsWith(":EndFor", i) ||
        src.startsWith(":Return", i) || src.startsWith(":Leave", i) ||
        src.startsWith(":Continue", i) || src.startsWith(":Select", i)) {
      const m = /^:[A-Za-z]+/.exec(src.slice(i))![0];
      toks.push({ kind: "punct", value: m }); i += m.length; continue;
    }
    toks.push({ kind: "glyph", value: c }); i++;
  }
  toks.push({ kind: "eof", value: "" });
  return toks;
}

const APL_DYADIC: Record<string, string> = {
  "+": "+", "-": "-", "×": "*", "÷": "/", "*": "**", "|": "%",
  "=": "==", "≠": "!=", "<": "<", "≤": "<=", ">": ">", "≥": ">=",
  "∧": "&&", "∨": "||",
};
const APL_MONADIC_CALL: Record<string, string> = {
  "|": "abs", "⌈": "ceil", "⌊": "floor", "⍕": "str", "⌽": "reverse",
};

function aplLift(source: string) {
  const losses = new Losses();
  if (/∘\.|¨|→|⎕(?!←)/.test(source.replace(/'[^']*'/g, "''")))
    losses.t2("apl/operator", "outer product ∘. / each ¨ / goto → / ⎕ system functions are native-only in this subset");
  const toks = aplLex(source);
  let pos = 0;
  const peek = (k = 0) => toks[Math.min(pos + k, toks.length - 1)]!;
  const next = () => toks[pos++]!;
  const is = (v: string) => peek().value === v;
  const match = (v: string) => { if (is(v)) { pos++; return true; } return false; };
  const expect = (v: string) => {
    if (!match(v)) throw new Error(`apl: expected "${v}" got "${peek().value}"`);
  };
  let indexNoted = false;
  const userFns = new Set<string>();

  // APL expression: right-to-left, dyadic glyphs / user fns between nouns.
  function parseExpr(): Expr {
    // reduction +/xs  ×/xs  ⌈/xs ...
    if (peek().value in APL_DYADIC && peek(1).value === "/") {
      const g = next().value; next();
      const fn = { "+": "sum", "×": "product", "⌈": "max", "⌊": "min",
                   "∧": "all", "∨": "any" }[g];
      if (!fn) losses.t2("apl/reduce", `reduction ${g}/ is native-only in this subset`);
      losses.t1("apl/reduce", `reduction ${g}/ lowered to ${fn ?? "reduce"}() call`);
      return call(fn ?? "reduce", [parseExpr()]);
    }
    const left = parseNoun();
    // dyadic: glyph or user-fn name between nouns
    const t = peek();
    if (t.value in APL_DYADIC || t.value === "," || t.value === "⌈" ||
        t.value === "⌊" || t.value === "∊" || t.value === "⊃" ||
        t.value === "⍴" || t.value === "⍳") {
      const g = next().value;
      const right = parseExpr();
      if (g === ",") {
        losses.t1("apl/catenate", ", catenate lowered to +");
        return bin("+", left, right);
      }
      if (g === "⌈") return call("max", [left, right]);
      if (g === "⌊") return call("min", [left, right]);
      if (g === "∊") {
        losses.t1("apl/membership", "∊ membership lowered to contains() call");
        return call("contains", [right, left]);
      }
      if (g === "⊃") {
        if (!indexNoted) { indexNoted = true;
          losses.t1("apl/index-base", "APL indexing is 1-based (⎕IO=1 assumed); indexes cross unrebased"); }
        return { kind: "index", object: right, index: left };
      }
      if (g === "⍴" || g === "⍳") {
        losses.t2("apl/reshape-indexof", "dyadic ⍴ reshape / ⍳ index-of are native-only in this subset");
        return left;
      }
      return bin(APL_DYADIC[g]!, left, right);
    }
    if (t.kind === "name" && userFns.has(t.value)) {
      const fn = next().value;
      const right = parseExpr();
      return call(fn, [left, right]);
    }
    if (t.value === "∘." || t.value === "¨") {
      // already reported T2 apl/operator at lift start; consume and continue
      next();
      if (t.value === "∘.") { next(); } // function operand glyph/name
      return { kind: "call", callee: name("apl_operator"), args: [left, parseExpr()] };
    }
    if (t.value === "." && peek(1).value !== undefined) {
      // inner product f.g
      losses.t2("apl/inner-product", "inner product (f.g) is native-only in this subset");
      next(); next();
      parseExpr();
      return left;
    }
    return left;
  }
  function parseNoun(): Expr {
    const t = peek();
    // monadic glyphs
    if (t.value === "⍳") {
      next();
      losses.t1("apl/iota", "⍳n lowered to range(1, n+1) (1-based)");
      return call("range", [{ kind: "int", value: 1 },
        bin("+", parseNoun(), { kind: "int", value: 1 })]);
    }
    if (t.value === "⍴") {
      next();
      losses.t1("apl/shape", "⍴ shape lowered to len(); multi-dimensional shape not preserved");
      return call("len", [parseNoun()]);
    }
    if (t.value in APL_MONADIC_CALL) {
      const fn = APL_MONADIC_CALL[next().value]!;
      return call(fn, [parseNoun()]);
    }
    if (t.value === "-") { next(); return { kind: "unary", op: "-", expr: parseNoun() }; }
    if (t.value === "~") { next(); return { kind: "unary", op: "!", expr: parseNoun() }; }
    if (t.value === "÷") { next(); return bin("/", { kind: "int", value: 1 }, parseNoun()); }
    if (t.value === "×") { next(); return call("sign", [parseNoun()]); }
    if (t.value === "*") { next(); return call("exp", [parseNoun()]); }
    if (t.kind === "name" && userFns.has(t.value) &&
        !["⋄", "}", ")", "]", ":Else", ":EndIf", ":EndWhile", ":EndFor"].includes(peek(1).value)) {
      // monadic user call f x — only when a noun follows
      const fn = next().value;
      return call(fn, [parseNoun()]);
    }
    return parsePrimary();
  }
  function parsePrimary(): Expr {
    const t = next();
    if (t.kind === "num") {
      // strand literal: 1 2 3
      const items: Expr[] = [numExpr(t.value)];
      while (peek().kind === "num" || peek().kind === "str") {
        const n = next();
        items.push(n.kind === "num" ? numExpr(n.value) : { kind: "string", value: n.value });
      }
      return items.length === 1 ? items[0]! : { kind: "array", items };
    }
    if (t.kind === "str") {
      const items: Expr[] = [{ kind: "string", value: t.value }];
      while (peek().kind === "str") items.push({ kind: "string", value: next().value });
      if (items.length > 1) {
        losses.t1("apl/strand", "string strand lowered to array of strings");
        return { kind: "array", items };
      }
      return items[0]!;
    }
    if (t.value === "⍺") return name("a");
    if (t.value === "⍵") return name("b");
    if (t.value === "⍬") return { kind: "array", items: [] };
    if (t.value === "(") { const e = parseExpr(); expect(")"); return postfix(e); }
    if (t.value === "{") { pos--; return parseDfn(); }
    if (t.kind === "name") {
      let e: Expr = name(t.value);
      // namespace member a.b
      while (is(".") && peek(1).kind === "name") {
        next();
        e = { kind: "member", object: e, name: next().value };
        losses.t1("apl/namespace", "namespace member access lowered to member access");
      }
      return postfix(e);
    }
    throw new Error(`apl: unexpected "${t.value}"`);
  }
  const numExpr = (v: string): Expr =>
    v.includes(".") || /[eE]/.test(v)
      ? { kind: "float", value: parseFloat(v) }
      : { kind: "int", value: parseInt(v) };
  function postfix(e: Expr): Expr {
    while (is("[")) {
      next();
      if (!indexNoted) { indexNoted = true;
        losses.t1("apl/index-base", "APL indexing is 1-based (⎕IO=1 assumed); indexes cross unrebased"); }
      e = { kind: "index", object: e, index: parseExpr() };
      while (match(";")) {
        losses.t1("apl/multi-index", "multi-dimensional index lowered to nested indexes");
        e = { kind: "index", object: e, index: parseExpr() };
      }
      expect("]");
    }
    return e;
  }
  function parseDfn(): { kind: "lambda"; params: Param[]; body: Stmt[] } {
    expect("{");
    const body = parseStmts(["}"]);
    expect("}");
    const usesAlpha = JSON.stringify(body).includes('"name":"a"');
    const params: Param[] = usesAlpha ? [{ name: "a" }, { name: "b" }] : [{ name: "b" }];
    // last expr stmt is the dfn result
    const last = body[body.length - 1];
    if (last?.kind === "expr")
      body[body.length - 1] = { kind: "return",
        value: (last as Extract<Stmt, { kind: "expr" }>).expr };
    return { kind: "lambda", params, body };
  }
  function parseStmts(stops: string[]): Stmt[] {
    const out: Stmt[] = [];
    while (peek().kind !== "eof" && !stops.includes(peek().value)) {
      if (match("⋄")) continue;
      out.push(...parseStmt());
      match("⋄");
    }
    return out;
  }
  function parseStmt(): Stmt[] {
    if (match(":If")) {
      const cond = parseExpr();
      match("⋄");
      const then = parseStmts([":Else", ":EndIf"]);
      let els: Stmt[] | undefined;
      if (match(":Else")) { match("⋄"); els = parseStmts([":EndIf"]); }
      expect(":EndIf");
      return [{ kind: "if", cond, then, else: els }];
    }
    if (match(":While")) {
      const cond = parseExpr();
      match("⋄");
      const body = parseStmts([":EndWhile"]);
      expect(":EndWhile");
      return [{ kind: "while", cond, body }];
    }
    if (match(":For")) {
      const varName = next().value;
      expect(":In");
      const iter = parseExpr();
      match("⋄");
      const body = parseStmts([":EndFor"]);
      expect(":EndFor");
      // :For i :In ⍳n  -> forRange 1..n
      if (iter.kind === "call" && iter.callee.kind === "name" &&
          iter.callee.name === "range" && iter.args[1]?.kind === "binary")
        return [{ kind: "forRange", name: varName,
          from: { kind: "int", value: 1 },
          to: (iter.args[1] as Extract<Expr, { kind: "binary" }>).left,
          inclusive: true, body }];
      return [{ kind: "forEach", name: varName, iter, body }];
    }
    if (match(":Return")) return [{ kind: "return", value: parseExpr() }];
    if (match(":Leave")) return [{ kind: "break" }];
    if (match(":Continue")) return [{ kind: "continue" }];
    if (is(":Select")) {
      losses.t2("apl/select", ":Select is native-only in this subset");
      while (peek().kind !== "eof" && !is("⋄")) next();
      return [];
    }
    if (match("⎕←"))
      return [{ kind: "expr", expr: call("print", [parseExpr()]) }];
    // assignment name ← expr (dfn handled at decl level / lambda here)
    if (peek().kind === "name" && peek(1).value === "←") {
      const vn = next().value; next();
      const value = parseExpr();
      return [{ kind: "let", name: vn, mutable: true, init: value }];
    }
    if (peek().kind === "name" && peek(1).value === "[") {
      // indexed assignment a[i] ← v
      const save = pos;
      const target = parsePrimary();
      if (match("←")) return [{ kind: "assign", target, op: "=", value: parseExpr() }];
      pos = save;
    }
    return [{ kind: "expr", expr: parseExpr() }];
  }

  const decls: Decl[] = [];
  const script: Stmt[] = [];
  while (peek().kind !== "eof") {
    if (match("⋄")) continue;
    // dfn definition: name ← { ... }
    if (peek().kind === "name" && peek(1).value === "←" && peek(2).value === "{") {
      const fname = next().value; next();
      userFns.add(fname);
      const lam = parseDfn();
      decls.push({ kind: "fn", name: fname, params: lam.params,
        body: lam.body, exported: true });
      continue;
    }
    // tradfn: ∇ r←name a b ; locals ... ∇  |  ∇ name a ... ∇
    if (match("∇")) {
      let outVar: string | undefined;
      let fname: string;
      const params: Param[] = [];
      if (peek().kind === "name" && peek(1).value === "←") {
        outVar = next().value; next();
        fname = next().value;
      } else fname = next().value;
      while (peek().kind === "name") params.push({ name: next().value });
      // locals after ;
      while (match(";")) { if (peek().kind === "name") next(); }
      match("⋄");
      userFns.add(fname);
      const body = parseStmts(["∇"]);
      expect("∇");
      if (outVar) body.push({ kind: "return", value: name(outVar) });
      decls.push({ kind: "fn", name: fname, params, body, exported: true });
      continue;
    }
    script.push(...parseStmts([]));
    break;
  }
  if (script.length) decls.unshift({ kind: "fn", name: "_main", params: [], body: script });
  return { module: { decls }, losses };
}

function aplEmit(module: Module) {
  const losses = new Losses();
  const userFns = fnNames(module);
  let indexNoted = false;
  // param substitution ⍺/⍵ inside a dfn
  let subst = new Map<string, string>();
  function E(e: Expr): string {
    const h: ExprHooks = {
      lang: "apl", losses,
      op: { "*": "×", "/": "÷", "**": "*", "==": "=", "!=": "≠",
            "<=": "≤", ">=": "≥", "&&": "∧", "||": "∨", "!": "~", "%": "|" },
      calls: {},
      nullLit: "⍬", trueLit: "1", falseLit: "0",
      nameFn: (n) => subst.get(n) ?? n,
      stringFn: (v) => `'${v.replace(/'/g, "''")}'`,
      callFn: (callee, args, self) => {
        if (callee.kind !== "name") return `${self(callee)} ${args.map(self).join(" ")}`;
        const n = callee.name;
        if (n === "print") return `⎕←${args.map(self).join(" ")}`;
        if (n === "len") return `⍴${self(args[0]!)}`;
        if (n === "str") return `⍕${self(args[0]!)}`;
        if (n === "abs") return `|${self(args[0]!)}`;
        if (n === "ceil") return `⌈${self(args[0]!)}`;
        if (n === "floor") return `⌊${self(args[0]!)}`;
        if (n === "sqrt") { losses.t1("apl/sqrt", "sqrt lowered to *0.5 power");
          return `(${self(args[0]!)}*0.5)`; }
        if (n === "sin") { losses.t1("apl/trig", "sin lowered to 1○"); return `(1○${self(args[0]!)})`; }
        if (n === "cos") { losses.t1("apl/trig", "cos lowered to 2○"); return `(2○${self(args[0]!)})`; }
        if (n === "tan") { losses.t1("apl/trig", "tan lowered to 3○"); return `(3○${self(args[0]!)})`; }
        if (n === "exp") return `(*${self(args[0]!)})`;
        if (n === "log") return `(⍟${self(args[0]!)})`;
        if (n === "min") return `(${self(args[0]!)}⌊${self(args[1]!)})`;
        if (n === "max") return `(${self(args[0]!)}⌈${self(args[1]!)})`;
        if (n === "sum") { losses.t1("apl/sum", "sum lowered to +/ reduction");
          return `(+/${self(args[0]!)})`; }
        if (n === "range") {
          losses.t1("apl/range", "range lowered to ⍳ arithmetic (1-based)");
          return args.length === 1 ? `⍳${self(args[0]!)}`
            : `((${self(args[0]!)}-1)+⍳((${self(args[1]!)})-(${self(args[0]!)})))`;
        }
        if (userFns.has(n)) {
          if (args.length === 0) return `(${n} ⍬)`;
          if (args.length === 1) return `(${n} ${self(args[0]!)})`;
          if (args.length === 2) return `(${self(args[0]!)} ${n} ${self(args[1]!)})`;
          losses.t1("apl/arity", `call with ${args.length} args packed into one strand argument`);
          return `(${n} ${args.map(self).join(" ")})`;
        }
        losses.t1("apl/call", `unknown call ${n} emitted as monadic APL call`);
        return `(${n} ${args.map(self).join(" ")})`;
      },
      indexFn: (o, i, self) => {
        if (!indexNoted) { indexNoted = true;
          losses.t1("apl/index-base", "APL indexing is 1-based (⎕IO=1 assumed); indexes cross unrebased"); }
        return `${self(o)}[${self(i)}]`;
      },
      memberFn: (o, f, self) => {
        losses.t1("apl/member", "member access lowered to namespace access");
        return `${self(o)}.${f}`;
      },
      arrayFn: (items, self) => {
        if (!items.length) return "⍬";
        if (items.every((x) => x.kind === "int" || x.kind === "float" || x.kind === "string"))
          return `(${items.map(self).join(" ")})`;
        losses.t1("apl/array", "array of non-scalars lowered to catenated enclosed items");
        return `(${items.map((x) => `(⊂${self(x)})`).join(",")})`;
      },
      mapFn: () => {
        losses.t2("apl/map", "map has no APL equivalent in this subset (namespace decision needed)");
        return "⍬";
      },
      lambdaFn: (e, self) => {
        const saved = subst;
        subst = new Map(e.params.map((x, i) => [x.name, i === 0 && e.params.length > 1 ? "⍺" : "⍵"]));
        const body = Array.isArray(e.body) ? stmts(e.body) : self(e.body);
        subst = saved;
        return `{${body}}`;
      },
      interpFn: (parts, self) => {
        losses.t1("apl/interp", "interpolation lowered to catenation with ⍕");
        return `(${parts.map((x) => typeof x === "string"
          ? `'${x.replace(/'/g, "''")}'` : `(⍕${self(x)})`).join(",")})`;
      },
    };
    return exprWith(e, h);
  }
  function stmts(ss: Stmt[]): string {
    return ss.map(stmt).filter(Boolean).join("\n");
  }
  function stmt(s: Stmt): string {
    switch (s.kind) {
      case "let": return s.init ? `${subst.get(s.name) ?? s.name}←${E(s.init)}` : "";
      case "assign": {
        const t = s.target.kind === "name" ? (subst.get(s.target.name) ?? s.target.name)
                                          : E(s.target);
        if (s.op === "=") return `${t}←${E(s.value)}`;
        return `${t}←${t}${{ "+=": "+", "-=": "-", "*=": "×", "/=": "÷" }[s.op] ?? "+"}${E(s.value)}`;
      }
      case "return": return s.value ? `:Return ${E(s.value)}` : ":Return ⍬";
      case "expr": return E(s.expr);
      case "if":
        return `:If ${E(s.cond)}\n${indent(stmts(s.then))}${
          s.else?.length ? `\n:Else\n${indent(stmts(s.else))}` : ""}\n:EndIf`;
      case "while":
        return `:While ${E(s.cond)}\n${indent(stmts(s.body))}\n:EndWhile`;
      case "forRange": {
        losses.t1("apl/for-range", "for-range lowered to :For over ⍳ arithmetic (1-based)");
        const count = s.inclusive
          ? `(((${E(s.to)})-(${E(s.from)}))+1)` : `((${E(s.to)})-(${E(s.from)}))`;
        return `:For ${s.name} :In ((${E(s.from)}-1)+⍳${count})\n${
          indent(stmts(s.body))}\n:EndFor`;
      }
      case "forEach":
        return `:For ${s.name} :In ${E(s.iter)}\n${indent(stmts(s.body))}\n:EndFor`;
      case "forC": {
        const init = s.init ? stmt(s.init) + "\n" : "";
        const step = s.step ? "\n" + indent(stmt(s.step)) : "";
        return `${init}:While ${s.cond ? E(s.cond) : "1"}\n${
          indent(stmts(s.body))}${step}\n:EndWhile`;
      }
      case "break": return ":Leave";
      case "continue": return ":Continue";
      case "comment": return `⍝ ${s.text}`;
      case "native":
        losses.t2(`native/${s.lang}`, "native block stays home");
        return `⍝ slop T2 native ${s.lang}`;
    }
  }
  const out: string[] = [];
  for (const d of module.decls) {
    if (d.kind === "fn" && d.name === "_main") out.push(stmts(d.body));
    else if (d.kind === "fn") {
      if (d.params.length > 2)
        losses.t1("apl/arity", `fn with ${d.params.length} params: APL dfns take at most ⍺/⍵; extra params keep names and must be packed by caller`);
      subst = new Map(d.params.slice(0, 2).map((x, i) =>
        [x.name, d.params.length === 1 ? "⍵" : i === 0 ? "⍺" : "⍵"]));
      // single return -> {⍺+⍵} form
      if (d.body.length === 1 && d.body[0]!.kind === "return" &&
          (d.body[0] as Extract<Stmt, { kind: "return" }>).value) {
        out.push(`${d.name}←{${E((d.body[0] as Extract<Stmt, { kind: "return" }>).value!)}}`);
      } else if (!d.body.length) {
        out.push(`${d.name}←{⍬}`);
        losses.t1("apl/declaration", "declaration-only fn emitted as empty dfn; implement it");
      } else {
        out.push(`${d.name}←{\n${indent(stmts(d.body))}\n}`);
      }
      subst = new Map();
    } else if (d.kind === "struct") {
      losses.t2("apl/struct", "struct has no APL equivalent in this subset (namespace decision needed)");
      out.push(`⍝ struct ${d.name} { ${d.fields.map((f) => f.name).join(" ")} }`);
    } else if (d.kind === "enum") {
      out.push(`${d.name}←${d.variants.map((v) => `'${v}'`).join(" ")}`);
      losses.t1("apl/enum", "enum lowered to strand of strings");
    } else if (d.kind === "const") out.push(`${d.name}←${E(d.value)}`);
    else if (d.kind === "comment") out.push(`⍝ ${d.text}`);
    else if (d.kind === "import") {
      out.push(`⍝ import ${d.source} (use ]LINK / ⎕FIX manually)`);
      losses.t1("apl/import", "import kept as comment");
    } else if (d.kind === "alias") {
      out.push(`⍝ type ${d.name} (alias dropped)`);
      losses.t1("apl/alias", "type alias has no APL equivalent; kept as comment");
    } else if (d.kind === "native") {
      losses.t2(`native/${d.lang}`, "native block stays home");
      out.push(`⍝ slop T2 native ${d.lang}`);
    }
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}

export const apl = definePreset({
  schema: "slop.preset/1", id: "lang/apl", name: "APL",
  extensions: ["apl"], semantics: aplSem,
  lift: aplLift, emit: aplEmit,
});

// ===========================================================================
// Schema / IDL presets: GraphQL SDL, Protocol Buffers, Apache Thrift.
// Shared model: message/type/struct -> IR struct, enum -> enum,
// scalar/typedef -> alias, operation/rpc/service method -> fn declaration
// (empty body, T1). A fn WITH a body, or _main, emitted here is T2:
// schemas declare shapes, they do not run logic.
// ===========================================================================
const schemaSem = (over: Partial<Semantics>): Semantics => ({
  intOverflow: "wrap", division: "float", truthiness: "strict-bool",
  null: "null", string: "utf8", async: "none", memory: "gc", ...over,
});

/** Literal value parser shared by schema defaults/consts (lex-based). */
function schemaLiteral(p: Parser, losses: Losses, lang: string): Expr {
  const t = p.peek();
  if (t.kind === "num" || t.kind === "str") return p.parsePrimary();
  if (t.value === "-") { p.next(); return { kind: "unary", op: "-", expr: schemaLiteral(p, losses, lang) }; }
  if (t.value === "[") {
    p.next();
    const items: Expr[] = [];
    if (!p.is("]")) { do { items.push(schemaLiteral(p, losses, lang)); } while (p.match(",")); }
    p.expect("]");
    return { kind: "array", items };
  }
  if (t.value === "{") {
    p.next();
    const entries: { key: Expr; value: Expr }[] = [];
    if (!p.is("}")) {
      do {
        const k = p.next();
        p.expect(":");
        entries.push({ key: { kind: "string", value: k.value },
                       value: schemaLiteral(p, losses, lang) });
      } while (p.match(","));
    }
    p.expect("}");
    return { kind: "map", entries };
  }
  if (t.kind === "ident") {
    p.next();
    if (t.value === "true") return { kind: "bool", value: true };
    if (t.value === "false") return { kind: "bool", value: false };
    if (t.value === "null") return { kind: "null" };
    return { kind: "string", value: t.value }; // enum value
  }
  losses.t2(`${lang}/literal`, `unsupported literal "${t.value}"`);
  p.next();
  return { kind: "null" };
}
function literalStr(e: Expr): string {
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "bool": return e.value ? "true" : "false";
    case "string": return JSON.stringify(e.value);
    case "null": return "null";
    case "array": return `[${e.items.map(literalStr).join(", ")}]`;
    case "map": return `{${e.entries.map(({ key, value }) =>
      `${key.kind === "string" ? key.value : literalStr(key)}: ${literalStr(value)}`).join(", ")}}`;
    case "unary": return `-${literalStr(e.expr)}`;
    case "name": return e.name;
    default: return "null";
  }
}

// ---- GraphQL SDL -----------------------------------------------------------
function graphqlLift(source: string) {
  const losses = new Losses();
  // descriptions """...""" / "..." -> comment decls; # comments stripped
  const descriptions: string[] = [];
  let src = source.replace(/"""([\s\S]*?)"""/g, (_m, body: string) => {
    descriptions.push(body.trim().replace(/\s+/g, " "));
    return `\n__slop_desc_${descriptions.length - 1}__\n`;
  });
  src = stripComments(src, { line: "#", quotes: ['"'] });
  const p = new Parser(lex(src).filter((t) => t.kind !== "comment"), "graphql");
  let idNoted = false;

  function parseType(): Type {
    let t: Type;
    if (p.match("[")) {
      t = T.array(parseType());
      p.expect("]");
    } else {
      const n = p.ident();
      t = n === "Int" ? T.int : n === "Float" ? T.float :
          n === "String" ? T.string : n === "Boolean" ? T.bool :
          n === "ID" ? T.string : T.named(n);
      if (n === "ID" && !idNoted) { idNoted = true;
        losses.t1("graphql/id", "ID lowered to string; ID identity semantics dropped"); }
    }
    if (p.match("!")) return t;          // non-null -> plain
    return T.option(t);                   // nullable -> option
  }
  function directives() {
    while (p.match("@")) {
      const d = p.ident();
      losses.t1("graphql/directive", `directive @${d} dropped`);
      if (p.match("(")) {
        let depth = 1;
        while (depth > 0 && !p.eof()) {
          const v = p.next().value;
          if (v === "(") depth++;
          if (v === ")") depth--;
        }
      }
    }
  }
  function fieldArgs(): Param[] {
    const params: Param[] = [];
    if (!p.match("(")) return params;
    while (!p.is(")") && !p.eof()) {
      const argName = p.ident();
      p.expect(":");
      const type = parseType();
      let def: Expr | undefined;
      if (p.match("=")) def = schemaLiteral(p, losses, "graphql");
      directives();
      params.push({ name: argName, type, default: def });
    }
    p.expect(")");
    return params;
  }

  const decls: Decl[] = [];
  const rootTypes = new Set(["Query", "Mutation", "Subscription"]);
  while (!p.eof()) {
    const head = p.peek().value;
    if (/^__slop_desc_\d+__$/.test(head)) {
      p.next();
      const idx = Number(head.match(/\d+/)![0]);
      decls.push({ kind: "comment", text: descriptions[idx] ?? "" });
      continue;
    }
    if (head === "type" || head === "input" || head === "interface") {
      p.next();
      const typeName = p.ident();
      if (p.is("implements")) {
        p.next();
        const ifaces: string[] = [];
        if (p.match("&")) { /* leading & form */ }
        ifaces.push(p.ident());
        while (p.match("&")) ifaces.push(p.ident());
        losses.t1("graphql/implements",
          `${typeName} implements ${ifaces.join(", ")} dropped; struct has no interfaces`);
      }
      directives();
      if (head === "interface")
        losses.t1("graphql/interface", `interface ${typeName} lowered to struct`);
      if (head === "input")
        losses.t1("graphql/input", `input ${typeName} lowered to struct; input/output distinction dropped`);
      const fields: { name: string; type?: Type }[] = [];
      const fns: Decl[] = [];
      p.expect("{");
      while (!p.is("}") && !p.eof()) {
        const fh = p.peek().value;
        if (/^__slop_desc_\d+__$/.test(fh)) { p.next(); continue; }
        const fieldName = p.ident();
        const args = fieldArgs();
        p.expect(":");
        const type = parseType();
        directives();
        if (rootTypes.has(typeName) && head === "type") {
          fns.push({ kind: "fn", name: fieldName, params: args,
            ret: type, body: [], exported: true });
        } else {
          if (args.length)
            losses.t2("graphql/field-args",
              `field ${typeName}.${fieldName} has arguments; only root operation fields lift to fn declarations`);
          fields.push({ name: fieldName, type });
        }
      }
      p.expect("}");
      if (fields.length || !fns.length)
        decls.push({ kind: "struct", name: typeName, fields, exported: true });
      if (fns.length) {
        losses.t1("graphql/operation",
          `${typeName} fields lifted to fn declarations (no body); resolvers live in host code`);
        decls.push(...fns);
      }
      continue;
    }
    if (head === "enum") {
      p.next();
      const enumName = p.ident();
      directives();
      const variants: string[] = [];
      p.expect("{");
      while (!p.is("}") && !p.eof()) {
        if (/^__slop_desc_\d+__$/.test(p.peek().value)) { p.next(); continue; }
        variants.push(p.ident());
        directives();
      }
      p.expect("}");
      decls.push({ kind: "enum", name: enumName, variants, exported: true });
      continue;
    }
    if (head === "scalar") {
      p.next();
      const scalarName = p.ident();
      directives();
      losses.t1("graphql/scalar", `scalar ${scalarName} lowered to alias of any`);
      decls.push({ kind: "alias", name: scalarName, type: T.any });
      continue;
    }
    if (head === "union" || head === "directive" || head === "extend") {
      losses.t2(`graphql/${head}`, `${head} definitions are native-only in this subset`);
      // skip to next top-level keyword-ish boundary
      p.next();
      let depth = 0;
      while (!p.eof()) {
        const v = p.peek().value;
        if (depth === 0 && ["type", "input", "interface", "enum", "scalar"].includes(v)) break;
        if (v === "{") depth++;
        if (v === "}") { depth--; p.next(); if (depth <= 0) break; continue; }
        p.next();
      }
      continue;
    }
    if (head === "schema") {
      p.next();
      losses.t1("graphql/schema", "schema block dropped; Query/Mutation/Subscription names assumed");
      if (p.match("{")) {
        while (!p.is("}") && !p.eof()) {
          const k = p.ident(); p.expect(":"); const v = p.ident();
          if (["query", "mutation", "subscription"].includes(k)) rootTypes.add(v);
        }
        p.expect("}");
      }
      continue;
    }
    if (head === "query" || head === "mutation" || head === "subscription" ||
        head === "fragment" || head === "{") {
      losses.t2("graphql/executable",
        "executable documents (operations/fragments/selection sets) are not schema; refusing");
      break;
    }
    throw new Error(`graphql: unexpected "${head}"`);
  }
  return { module: { decls }, losses };
}

function graphqlEmit(module: Module) {
  const losses = new Losses();
  let needsJson = false;
  const typeStr = (t: Type | undefined, nonNull = true): string => {
    if (!t) { needsJson = true; return nonNull ? "JSON!" : "JSON"; }
    switch (t.kind) {
      case "option": return typeStr(t.of, false);
      case "array": return `[${typeStr(t.of, true)}]${nonNull ? "!" : ""}`;
      case "int": return `Int${nonNull ? "!" : ""}`;
      case "float": return `Float${nonNull ? "!" : ""}`;
      case "bool": return `Boolean${nonNull ? "!" : ""}`;
      case "string": return `String${nonNull ? "!" : ""}`;
      case "void": return `Boolean${nonNull ? "!" : ""}`;
      case "any": needsJson = true; return `JSON${nonNull ? "!" : ""}`;
      case "named": return `${t.name}${nonNull ? "!" : ""}`;
      case "map":
        losses.t2("graphql/map", "map type has no GraphQL equivalent; use a JSON scalar explicitly");
        needsJson = true; return `JSON${nonNull ? "!" : ""}`;
      case "fn":
        losses.t2("graphql/fn-type", "function type has no GraphQL equivalent");
        needsJson = true; return `JSON${nonNull ? "!" : ""}`;
    }
  };
  const out: string[] = [];
  const queryFields: string[] = [];
  for (const d of module.decls) {
    if (d.kind === "struct") {
      out.push(`type ${d.name} {\n${
        d.fields.map((f) => `  ${f.name}: ${typeStr(f.type)}`).join("\n")}\n}`);
    } else if (d.kind === "enum") {
      out.push(`enum ${d.name} {\n${d.variants.map((v) => `  ${v}`).join("\n")}\n}`);
    } else if (d.kind === "fn" && d.name !== "_main" && !d.body.length) {
      const args = d.params.length
        ? `(${d.params.map((x) => `${x.name}: ${typeStr(x.type)}${
            x.default ? ` = ${literalStr(x.default)}` : ""}`).join(", ")})` : "";
      queryFields.push(`  ${d.name}${args}: ${typeStr(d.ret)}`);
    } else if (d.kind === "fn") {
      losses.t2("graphql/fn-body",
        `fn ${d.name} has a body; GraphQL SDL declares shapes only — implement a resolver in host code`);
    } else if (d.kind === "alias") {
      out.push(`scalar ${d.name}`);
      losses.t1("graphql/alias", `alias ${d.name} lowered to custom scalar; target type dropped`);
    } else if (d.kind === "const") {
      losses.t2("graphql/const", "GraphQL SDL has no constants");
    } else if (d.kind === "comment") out.push(`# ${d.text}`);
    else if (d.kind === "import") {
      out.push(`# import ${d.source}`);
      losses.t1("graphql/import", "import kept as comment; schema stitching is manual");
    } else if (d.kind === "native") {
      losses.t2(`native/${d.lang}`, "native block stays home");
      out.push(`# slop T2 native ${d.lang}`);
    }
  }
  if (queryFields.length) {
    out.push(`type Query {\n${queryFields.join("\n")}\n}`);
    losses.t1("graphql/operation",
      "fn declarations collected under type Query; mutation/subscription split not preserved");
  }
  if (needsJson) {
    out.unshift("scalar JSON");
    losses.t1("graphql/json", "any/untyped lowered to JSON scalar");
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}

export const graphql = definePreset({
  schema: "slop.preset/1", id: "lang/graphql", name: "GraphQL",
  extensions: ["graphql", "gql"],
  semantics: schemaSem({ async: "promise" }),
  lift: graphqlLift, emit: graphqlEmit,
});

// ---- Protocol Buffers ------------------------------------------------------
const PROTO_SCALARS: Record<string, Type> = {
  double: T.float, float: T.float, int32: T.int, int64: T.int,
  uint32: T.int, uint64: T.int, sint32: T.int, sint64: T.int,
  fixed32: T.int, fixed64: T.int, sfixed32: T.int, sfixed64: T.int,
  bool: T.bool, string: T.string,
};
function protobufLift(source: string) {
  const losses = new Losses();
  const p = new Parser(lex(source).filter((t) => t.kind !== "comment"), "protobuf");
  const decls: Decl[] = [];

  function parseType(): Type {
    if (p.is("map")) {
      p.next(); p.expect("<");
      const k = parseType(); p.expect(",");
      const v = parseType(); p.expect(">");
      return T.map(k, v);
    }
    let n = p.ident();
    while (p.match(".")) {
      losses.t1("protobuf/package-type", "qualified type name lowered to simple name");
      n = p.ident();
    }
    if (n === "bytes") {
      losses.t1("protobuf/bytes", "bytes lowered to named type bytes");
      return T.named("bytes");
    }
    return PROTO_SCALARS[n] ?? T.named(n);
  }
  function skipStatement() {
    let depth = 0;
    while (!p.eof()) {
      const v = p.next().value;
      if (v === "{") depth++;
      if (v === "}") { depth--; if (depth <= 0) return; }
      if (v === ";" && depth === 0) return;
    }
  }
  function parseMessage(namePrefix: string): Decl[] {
    const msgName = p.ident();
    const fields: { name: string; type?: Type }[] = [];
    const nested: Decl[] = [];
    p.expect("{");
    while (!p.is("}") && !p.eof()) {
      const head = p.peek().value;
      if (head === "message") { p.next(); nested.push(...parseMessage(`${msgName}_`)); continue; }
      if (head === "enum") { nested.push(parseEnum(`${msgName}_`)); continue; }
      if (head === "oneof") {
        losses.t2("protobuf/oneof", "oneof is native-only in this subset");
        p.next(); p.ident(); skipStatement(); continue;
      }
      if (head === "reserved" || head === "option" || head === "extensions") {
        losses.t1(`protobuf/${head}`, `${head} dropped`);
        skipStatement(); continue;
      }
      let label: string | undefined;
      if (["repeated", "optional", "required"].includes(head)) label = p.next().value;
      const type = parseType();
      const fieldName = p.ident();
      p.expect("=");
      p.next(); // field number
      if (p.match("[")) { // field options
        let depth = 1;
        while (depth > 0 && !p.eof()) {
          const v = p.next().value;
          if (v === "[") depth++;
          if (v === "]") depth--;
        }
        losses.t1("protobuf/field-options", "field options dropped");
      }
      p.expect(";");
      const t = label === "repeated" ? T.array(type)
        : label === "optional" ? T.option(type) : type;
      fields.push({ name: fieldName, type: t });
    }
    p.expect("}");
    return [{ kind: "struct", name: namePrefix + msgName, fields, exported: true },
            ...nested];
  }
  function parseEnum(namePrefix = ""): Decl {
    p.expect("enum");
    const enumName = p.ident();
    const variants: string[] = [];
    p.expect("{");
    while (!p.is("}") && !p.eof()) {
      if (["option", "reserved"].includes(p.peek().value)) { skipStatement(); continue; }
      variants.push(p.ident());
      p.expect("=");
      if (p.is("-")) p.next();
      p.next(); // number
      if (p.match("[")) {
        let depth = 1;
        while (depth > 0 && !p.eof()) {
          const v = p.next().value;
          if (v === "[") depth++;
          if (v === "]") depth--;
        }
      }
      p.expect(";");
    }
    p.expect("}");
    losses.t1("protobuf/enum-numbers",
      "enum numeric values dropped; proto3 zero-value semantics not preserved");
    return { kind: "enum", name: namePrefix + enumName, variants, exported: true };
  }

  while (!p.eof()) {
    const head = p.peek().value;
    if (head === "syntax" || head === "package" || head === "option") {
      losses.t1(`protobuf/${head}`, `${head} statement dropped`);
      skipStatement(); continue;
    }
    if (head === "import") {
      p.next();
      if (["public", "weak"].includes(p.peek().value)) p.next();
      const srcTok = p.next();
      p.expect(";");
      decls.push({ kind: "import", source: srcTok.value });
      continue;
    }
    if (head === "message") { p.next(); decls.push(...parseMessage("")); continue; }
    if (head === "enum") { decls.push(parseEnum()); continue; }
    if (head === "service") {
      p.next();
      const svc = p.ident();
      losses.t1("protobuf/service",
        `service ${svc} flattened to fn declarations; service grouping dropped`);
      p.expect("{");
      while (!p.is("}") && !p.eof()) {
        if (p.is("option")) { skipStatement(); continue; }
        p.expect("rpc");
        const method = p.ident();
        p.expect("(");
        const streamIn = p.match("stream");
        const req = parseType();
        p.expect(")");
        p.expect("returns");
        p.expect("(");
        const streamOut = p.match("stream");
        const res = parseType();
        p.expect(")");
        if (streamIn || streamOut)
          losses.t2("protobuf/streaming", "streaming rpc is native-only in this subset");
        if (p.match(";")) { /* declaration */ }
        else if (p.is("{")) skipStatement();
        decls.push({ kind: "fn", name: method,
          params: [{ name: "request", type: req }], ret: res,
          body: [], exported: true });
      }
      p.expect("}");
      continue;
    }
    if (head === "extend") {
      losses.t2("protobuf/extend", "extend blocks are native-only in this subset");
      skipStatement(); continue;
    }
    throw new Error(`protobuf: unexpected "${head}"`);
  }
  return { module: { decls }, losses };
}

function protobufEmit(module: Module) {
  const losses = new Losses();
  const typeStr = (t: Type | undefined): { label: string; type: string } => {
    if (!t) { losses.t1("protobuf/any", "untyped lowered to bytes"); return { label: "", type: "bytes" }; }
    switch (t.kind) {
      case "int": return { label: "", type: "int64" };
      case "float": return { label: "", type: "double" };
      case "bool": return { label: "", type: "bool" };
      case "string": return { label: "", type: "string" };
      case "void": return { label: "", type: "bool" };
      case "any": losses.t1("protobuf/any", "any lowered to bytes"); return { label: "", type: "bytes" };
      case "array": { const inner = typeStr(t.of);
        return { label: "repeated ", type: inner.type }; }
      case "option": { const inner = typeStr(t.of);
        return { label: "optional ", type: inner.type }; }
      case "map": return { label: "", type: `map<${typeStr(t.key).type}, ${typeStr(t.value).type}>` };
      case "named": return { label: "", type: t.name };
      case "fn":
        losses.t2("protobuf/fn-type", "function type has no protobuf equivalent");
        return { label: "", type: "bytes" };
    }
  };
  const out: string[] = ['syntax = "proto3";'];
  const rpcs: string[] = [];
  const wrappers: string[] = [];
  for (const d of module.decls) {
    if (d.kind === "struct") {
      out.push(`message ${d.name} {\n${
        d.fields.map((f, i) => {
          const t = typeStr(f.type);
          return `  ${t.label}${t.type} ${f.name} = ${i + 1};`;
        }).join("\n")}\n}`);
      losses.t1("protobuf/field-numbers",
        `field numbers for ${d.name} synthesized from declaration order; renumbering breaks wire compat`);
    } else if (d.kind === "enum") {
      out.push(`enum ${d.name} {\n${
        d.variants.map((v, i) => `  ${v} = ${i};`).join("\n")}\n}`);
      losses.t1("protobuf/enum-numbers", "enum numbers synthesized; first variant is the proto3 zero value");
    } else if (d.kind === "fn" && d.name !== "_main" && !d.body.length) {
      const cap = d.name[0]!.toUpperCase() + d.name.slice(1);
      let req: string, res: string;
      if (d.params.length === 1 && d.params[0]!.type?.kind === "named") {
        req = d.params[0]!.type.name;
      } else {
        req = `${cap}Request`;
        wrappers.push(`message ${req} {\n${
          d.params.map((x, i) => {
            const t = typeStr(x.type);
            return `  ${t.label}${t.type} ${x.name} = ${i + 1};`;
          }).join("\n")}\n}`);
        losses.t1("protobuf/wrapper", `request message ${req} synthesized from parameters`);
      }
      if (d.ret?.kind === "named") res = d.ret.name;
      else {
        res = `${cap}Response`;
        const t = typeStr(d.ret);
        wrappers.push(`message ${res} {\n  ${t.label}${t.type} value = 1;\n}`);
        losses.t1("protobuf/wrapper", `response message ${res} synthesized from return type`);
      }
      rpcs.push(`  rpc ${cap} (${req}) returns (${res});`);
    } else if (d.kind === "fn") {
      losses.t2("protobuf/fn-body",
        `fn ${d.name} has a body; .proto declares shapes only — implement the service in host code`);
    } else if (d.kind === "alias") {
      const t = typeStr(d.type);
      out.push(`message ${d.name} {\n  ${t.label}${t.type} value = 1;\n}`);
      losses.t1("protobuf/alias", `alias ${d.name} lowered to wrapper message`);
    } else if (d.kind === "const") {
      losses.t2("protobuf/const", "protobuf has no constants");
    } else if (d.kind === "comment") out.push(`// ${d.text}`);
    else if (d.kind === "import") out.push(`import ${JSON.stringify(d.source)};`);
    else if (d.kind === "native") {
      losses.t2(`native/${d.lang}`, "native block stays home");
      out.push(`// slop T2 native ${d.lang}`);
    }
  }
  out.push(...wrappers);
  if (rpcs.length) {
    out.push(`service Slop {\n${rpcs.join("\n")}\n}`);
    losses.t1("protobuf/service", "fn declarations collected under service Slop");
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}

export const protobuf = definePreset({
  schema: "slop.preset/1", id: "lang/protobuf", name: "Protobuf",
  extensions: ["proto", "protobuf"],
  semantics: schemaSem({ null: "none" }),
  lift: protobufLift, emit: protobufEmit,
});

// ---- Apache Thrift ---------------------------------------------------------
const THRIFT_SCALARS: Record<string, Type> = {
  bool: T.bool, byte: T.int, i8: T.int, i16: T.int, i32: T.int, i64: T.int,
  double: T.float, string: T.string,
};
function thriftLift(source: string) {
  const losses = new Losses();
  const src = stripComments(source, { line: "#", block: ["/*", "*/"], quotes: ['"', "'"] });
  const p = new Parser(lex(src).filter((t) => t.kind !== "comment"), "thrift");
  const decls: Decl[] = [];

  function parseType(): Type {
    const n = p.ident();
    if (n === "list" || n === "set") {
      p.expect("<");
      const of = parseType();
      p.expect(">");
      if (n === "set") losses.t1("thrift/set", "set lowered to list/array; uniqueness dropped");
      return T.array(of);
    }
    if (n === "map") {
      p.expect("<");
      const k = parseType(); p.expect(",");
      const v = parseType(); p.expect(">");
      return T.map(k, v);
    }
    if (n === "binary") {
      losses.t1("thrift/binary", "binary lowered to named type bytes");
      return T.named("bytes");
    }
    if (n === "void") return T.void;
    return THRIFT_SCALARS[n] ?? T.named(n);
  }
  function fields(end: string): { name: string; type?: Type }[] {
    const out: { name: string; type?: Type }[] = [];
    while (!p.is(end) && !p.eof()) {
      if (p.peek().kind === "num") { p.next(); p.expect(":"); }
      let requiredness: string | undefined;
      if (["required", "optional"].includes(p.peek().value))
        requiredness = p.next().value;
      const type = parseType();
      const fieldName = p.ident();
      if (p.match("=")) {
        schemaLiteral(p, losses, "thrift");
        losses.t1("thrift/field-default", `default for ${fieldName} dropped`);
      }
      // annotations ( ... )
      if (p.match("(")) {
        let depth = 1;
        while (depth > 0 && !p.eof()) {
          const v = p.next().value;
          if (v === "(") depth++;
          if (v === ")") depth--;
        }
      }
      p.match(";"); p.match(",");
      out.push({ name: fieldName,
        type: requiredness === "optional" ? T.option(type) : type });
    }
    return out;
  }

  while (!p.eof()) {
    const head = p.peek().value;
    if (head === "namespace" || head === "cpp_include" || head === "xsd_all") {
      losses.t1(`thrift/${head}`, `${head} dropped`);
      while (!p.eof() && p.peek().span.line ===
             toksLine(p)) p.next();
      continue;
    }
    if (head === "include") {
      p.next();
      const srcTok = p.next();
      decls.push({ kind: "import", source: srcTok.value });
      continue;
    }
    if (head === "typedef") {
      p.next();
      const type = parseType();
      const aliasName = p.ident();
      decls.push({ kind: "alias", name: aliasName, type });
      continue;
    }
    if (head === "const") {
      p.next();
      const type = parseType();
      const constName = p.ident();
      p.expect("=");
      const value = schemaLiteral(p, losses, "thrift");
      p.match(";"); p.match(",");
      decls.push({ kind: "const", name: constName, type, value, exported: true });
      continue;
    }
    if (head === "enum") {
      p.next();
      const enumName = p.ident();
      const variants: string[] = [];
      p.expect("{");
      while (!p.is("}") && !p.eof()) {
        variants.push(p.ident());
        if (p.match("=")) { if (p.is("-")) p.next(); p.next(); }
        p.match(","); p.match(";");
      }
      p.expect("}");
      decls.push({ kind: "enum", name: enumName, variants, exported: true });
      continue;
    }
    if (head === "struct" || head === "union" || head === "exception") {
      p.next();
      const structName = p.ident();
      if (head !== "struct")
        losses.t1(`thrift/${head}`, `${head} ${structName} lowered to struct`);
      p.expect("{");
      const f = fields("}");
      p.expect("}");
      decls.push({ kind: "struct", name: structName, fields: f, exported: true });
      continue;
    }
    if (head === "service") {
      p.next();
      const svc = p.ident();
      if (p.is("extends")) {
        p.next(); p.ident();
        losses.t1("thrift/extends", `service ${svc} extends dropped`);
      }
      losses.t1("thrift/service",
        `service ${svc} flattened to fn declarations; service grouping dropped`);
      p.expect("{");
      while (!p.is("}") && !p.eof()) {
        if (p.is("oneway")) {
          p.next();
          losses.t1("thrift/oneway", "oneway dropped");
        }
        const ret = parseType();
        const method = p.ident();
        p.expect("(");
        const params: Param[] = fields(")").map((f) => ({ name: f.name, type: f.type }));
        p.expect(")");
        if (p.is("throws")) {
          p.next(); p.expect("(");
          fields(")");
          p.expect(")");
          losses.t1("thrift/throws", `throws clause on ${method} dropped`);
        }
        p.match(";"); p.match(",");
        decls.push({ kind: "fn", name: method, params, ret, body: [], exported: true });
      }
      p.expect("}");
      continue;
    }
    if (head === "senum") {
      losses.t2("thrift/senum", "senum is native-only in this subset");
      p.next(); p.ident();
      if (p.match("{")) { while (!p.is("}") && !p.eof()) p.next(); p.expect("}"); }
      continue;
    }
    throw new Error(`thrift: unexpected "${head}"`);
  }
  function toksLine(pp: Parser): number {
    return pp.toks[Math.max(0, pp.pos - 1)]?.span.line ?? pp.peek().span.line;
  }
  return { module: { decls }, losses };
}

function thriftEmit(module: Module) {
  const losses = new Losses();
  const typeStr = (t: Type | undefined): { req: string; type: string } => {
    if (!t) { losses.t1("thrift/any", "untyped lowered to binary"); return { req: "required ", type: "binary" }; }
    switch (t.kind) {
      case "int": return { req: "required ", type: "i64" };
      case "float": return { req: "required ", type: "double" };
      case "bool": return { req: "required ", type: "bool" };
      case "string": return { req: "required ", type: "string" };
      case "void": return { req: "", type: "void" };
      case "any": losses.t1("thrift/any", "any lowered to binary"); return { req: "required ", type: "binary" };
      case "array": return { req: "required ", type: `list<${typeStr(t.of).type}>` };
      case "option": { const inner = typeStr(t.of);
        return { req: "optional ", type: inner.type }; }
      case "map": return { req: "required ",
        type: `map<${typeStr(t.key).type}, ${typeStr(t.value).type}>` };
      case "named": return { req: "required ", type: t.name };
      case "fn":
        losses.t2("thrift/fn-type", "function type has no Thrift equivalent");
        return { req: "required ", type: "binary" };
    }
  };
  const out: string[] = [];
  const methods: string[] = [];
  for (const d of module.decls) {
    if (d.kind === "struct") {
      out.push(`struct ${d.name} {\n${
        d.fields.map((f, i) => {
          const t = typeStr(f.type);
          return `  ${i + 1}: ${t.req}${t.type} ${f.name}`;
        }).join("\n")}\n}`);
      losses.t1("thrift/field-ids",
        `field ids for ${d.name} synthesized from declaration order`);
    } else if (d.kind === "enum") {
      out.push(`enum ${d.name} {\n${d.variants.map((v) => `  ${v}`).join(",\n")}\n}`);
    } else if (d.kind === "fn" && d.name !== "_main" && !d.body.length) {
      const ret = typeStr(d.ret).type;
      const params = d.params.map((x, i) => {
        const t = typeStr(x.type);
        return `${i + 1}: ${t.req}${t.type} ${x.name}`;
      }).join(", ");
      methods.push(`  ${ret} ${d.name}(${params})`);
    } else if (d.kind === "fn") {
      losses.t2("thrift/fn-body",
        `fn ${d.name} has a body; Thrift IDL declares shapes only — implement the handler in host code`);
    } else if (d.kind === "alias") {
      out.push(`typedef ${typeStr(d.type).type} ${d.name}`);
    } else if (d.kind === "const") {
      out.push(`const ${typeStr(d.type).type} ${d.name} = ${literalStr(d.value)}`);
    } else if (d.kind === "comment") out.push(`# ${d.text}`);
    else if (d.kind === "import") out.push(`include ${JSON.stringify(d.source)}`);
    else if (d.kind === "native") {
      losses.t2(`native/${d.lang}`, "native block stays home");
      out.push(`# slop T2 native ${d.lang}`);
    }
  }
  if (methods.length) {
    out.push(`service Slop {\n${methods.join("\n")}\n}`);
    losses.t1("thrift/service", "fn declarations collected under service Slop");
  }
  return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
}

export const thrift = definePreset({
  schema: "slop.preset/1", id: "lang/thrift", name: "Thrift",
  extensions: ["thrift"],
  semantics: schemaSem({ null: "none" }),
  lift: thriftLift, emit: thriftEmit,
});

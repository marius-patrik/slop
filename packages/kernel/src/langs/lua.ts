import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt} from "../ir";
import { Losses } from "../loss";
import { lex, Parser, type Tok } from "../parse";
import { definePreset } from "../preset";
import { indent, renameCalls } from "../emit";

// Lua preset. print -> neutral print, nil -> null, #xs -> len(xs),
// a .. b -> a + b (emit puts .. back when an operand is a string),
// tables -> array (all positional) or map (all keyed).
// Truthiness: only nil/false are falsy; schema has no exact value, so
// "python" is closest (empty string/table conditions are the delta).
// Indexing is 1-based in Lua vs 0-based in most targets: NOT rebased,
// reported T1 lua/index-base wherever an index crosses.

function preprocess(src: string, losses: Losses): string {
  // long strings [[...]] -> quoted; comments -- / --[[ ]] stripped.
  // String-aware so "--" inside a string survives.
  let out = "", i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) { if (src[j] === "\\") j++; j++; }
      out += src.slice(i, j + 1); i = j + 1; continue;
    }
    if (src.startsWith("--[[", i)) {
      const end = src.indexOf("]]", i + 4);
      const stop = end < 0 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, " "); i = stop; continue;
    }
    if (src.startsWith("--", i)) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (src.startsWith("[[", i)) {
      const end = src.indexOf("]]", i + 2);
      if (end >= 0) { out += JSON.stringify(src.slice(i + 2, end)); i = end + 2; continue; }
    }
    out += c; i++;
  }
  if (/\bgoto\b|::[A-Za-z_]/.test(out)) losses.t2("lua/goto", "goto/labels are native-only");
  if (/\b(setmetatable|getmetatable|rawget|rawset)\s*\(/.test(out))
    losses.t2("lua/metatable", "metatables are native-only");
  if (/\b(load|loadstring|dofile)\s*\(/.test(out))
    losses.t2("lua/load", "dynamic code loading is native-only");
  if (/\bcoroutine\s*\./.test(out))
    losses.t2("lua/coroutine", "coroutines are native-only in this subset");
  return out;
}

function luaToks(src: string, losses: Losses): Tok[] {
  const raw = lex(src);
  const out: Tok[] = [];
  let concatNoted = false;
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i]!, n = raw[i + 1];
    if (t.value === "~" && n?.value === "=" && n.span.start === t.span.end) {
      out.push({ ...t, value: "!=", span: { ...t.span, end: n.span.end } }); i++; continue;
    }
    if (t.value === "^") { out.push({ ...t, value: "**" }); continue; } // power, not xor
    if (t.value === "..") { // concat -> IR + (emit restores .. for string operands)
      if (!concatNoted) {
        concatNoted = true;
        losses.t1("lua/concat", ".. concat lowered to +; string coercion of operands not preserved");
      }
      out.push({ ...t, value: "+" }); continue;
    }
    if (t.value === ":" && n?.kind === "ident") {
      // method call a:b(x) -> a.b(x); implicit self dropped
      losses.t1("lua/method-call", "colon method call lowered to member call; implicit self dropped");
      out.push({ ...t, value: "." }); continue;
    }
    out.push(t);
  }
  return out;
}

const BLOCK_STOPS = ["end", "elseif", "else", "until"];
const sameLine = (p: Parser, t: Tok) =>
  t.span.line === p.toks[Math.max(0, p.pos - 1)]!.span.line;

/** Expression plus Lua-only tails the shared precedence table lacks: .. */
function parseE(p: Parser, losses: Losses, scope: Set<string>): Expr {
  let e = p.parseExpr();
  // bare-string / bare-table call: print "hi", require "x", f{...}
  if ((e.kind === "name" || e.kind === "member") && sameLine(p, p.peek()) &&
      (p.peek().kind === "str" || p.is("{"))) {
    const arg = p.is("{") ? parseTable(p, losses, scope) : p.parsePrimary();
    e = { kind: "call", callee: e, args: [arg] };
  }
  while (p.is("..")) {
    p.next();
    const r = p.parseExpr();
    e = { kind: "binary", op: "+", left: e, right: r };
  }
  return e;
}

function parseTable(p: Parser, losses: Losses, scope: Set<string>): Expr {
  p.expect("{");
  const items: Expr[] = [];
  const entries: { key: Expr; value: Expr }[] = [];
  while (!p.is("}") && !p.eof()) {
    if (p.peek().kind === "ident" && p.peek(1).value === "=") {
      const key = p.next().value; p.expect("=");
      entries.push({ key: { kind: "string", value: key }, value: parseE(p, losses, scope) });
    } else if (p.is("[")) {
      p.next(); const key = parseE(p, losses, scope); p.expect("]"); p.expect("=");
      entries.push({ key, value: parseE(p, losses, scope) });
    } else items.push(parseE(p, losses, scope));
    if (!p.match(",") && !p.match(";")) break;
  }
  p.expect("}");
  if (!entries.length) return { kind: "array", items };
  if (items.length) {
    losses.t1("lua/mixed-table", "mixed positional/keyed table lowered to map with integer keys");
    items.forEach((v, idx) => entries.unshift({ key: { kind: "int", value: idx + 1 }, value: v }));
  }
  return { kind: "map", entries };
}

function parseParams(p: Parser, losses: Losses): Param[] {
  p.expect("(");
  const params: Param[] = [];
  while (!p.is(")") && !p.eof()) {
    if (p.is("...")) { p.next(); losses.t2("lua/varargs", "varargs ... are native-only"); params.push({ name: "args" }); }
    else params.push({ name: p.ident() });
    if (!p.match(",")) break;
  }
  p.expect(")");
  return params;
}

function parseBlock(p: Parser, losses: Losses, scope: Set<string>): Stmt[] {
  const body: Stmt[] = [];
  for (;;) {
    p.skipSemis();
    if (p.eof() || BLOCK_STOPS.includes(p.peek().value)) break;
    const s = parseStmt(p, losses, scope);
    if (s) body.push(s);
  }
  return body;
}

const lambdaOf = (params: Param[], body: Stmt[]): Expr =>
  body.length === 1 && body[0]!.kind === "return" && body[0]!.value
    ? { kind: "lambda", params, body: body[0]!.value }
    : { kind: "lambda", params, body };

function parseFnBody(p: Parser, losses: Losses, params: Param[]): Stmt[] {
  const body = parseBlock(p, losses, new Set(params.map((x) => x.name)));
  p.expect("end");
  return body;
}

function parseIf(p: Parser, losses: Losses, scope: Set<string>): Stmt {
  p.expect("if");
  const cond = parseE(p, losses, scope);
  p.expect("then");
  const then = parseBlock(p, losses, scope);
  let els: Stmt[] | undefined;
  if (p.is("elseif")) {
    // elseif is an if without its own end: rewrite by parsing then-block manually
    p.next();
    const c2 = parseE(p, losses, scope);
    p.expect("then");
    const t2 = parseBlock(p, losses, scope);
    let e2: Stmt[] | undefined;
    // chain further elseif/else by recursion on a synthetic if
    if (p.is("elseif") || p.is("else")) {
      // consume the rest as nested if: temporarily treat elseif as if
      if (p.is("elseif")) { p.toks[p.pos] = { ...p.peek(), value: "if" }; e2 = [parseIfTail(p, losses, scope)]; }
      else { p.next(); e2 = parseBlock(p, losses, scope); }
    }
    els = [{ kind: "if", cond: c2, then: t2, else: e2 }];
  } else if (p.match("else")) els = parseBlock(p, losses, scope);
  p.expect("end");
  return { kind: "if", cond, then, else: els };
}

/** Parse `if ...` where the closing end belongs to an outer if (elseif chain). */
function parseIfTail(p: Parser, losses: Losses, scope: Set<string>): Stmt {
  p.expect("if");
  const cond = parseE(p, losses, scope);
  p.expect("then");
  const then = parseBlock(p, losses, scope);
  let els: Stmt[] | undefined;
  if (p.is("elseif")) { p.toks[p.pos] = { ...p.peek(), value: "if" }; els = [parseIfTail(p, losses, scope)]; }
  else if (p.match("else")) els = parseBlock(p, losses, scope);
  return { kind: "if", cond, then, else: els };
}

function parseStmt(p: Parser, losses: Losses, scope: Set<string>): Stmt | null {
  p.skipSemis();
  if (p.eof() || BLOCK_STOPS.includes(p.peek().value)) return null;
  const t = p.peek();
  if (t.value === "if") return parseIf(p, losses, scope);
  if (t.value === "while") {
    p.next(); const cond = parseE(p, losses, scope); p.expect("do");
    const body = parseBlock(p, losses, scope); p.expect("end");
    return { kind: "while", cond, body };
  }
  if (t.value === "repeat") {
    p.next();
    const body = parseBlock(p, losses, scope);
    p.expect("until");
    const cond = parseE(p, losses, scope);
    losses.t1("lua/repeat", "repeat/until lowered to while not (body runs at least once in Lua)");
    return { kind: "while", cond: { kind: "unary", op: "!", expr: cond }, body };
  }
  if (t.value === "do") {
    p.next();
    const body = parseBlock(p, losses, scope); p.expect("end");
    return { kind: "if", cond: { kind: "bool", value: true }, then: body };
  }
  if (t.value === "for") {
    p.next();
    const name = p.ident();
    if (p.match("=")) { // numeric for i = from, to[, step] (inclusive)
      const from = parseE(p, losses, scope); p.expect(",");
      const to = parseE(p, losses, scope);
      if (p.match(",")) {
        const step = parseE(p, losses, scope);
        if (!(step.kind === "int" && step.value === 1))
          losses.t2("lua/for-step", "numeric for step other than 1 has no IR equivalent");
      }
      p.expect("do");
      const body = parseBlock(p, losses, new Set([...scope, name])); p.expect("end");
      return { kind: "forRange", name, from, to, inclusive: true, body };
    }
    // generic for k, v in pairs(xs) / ipairs(xs) / iter
    const names = [name];
    while (p.match(",")) names.push(p.ident());
    p.expect("in");
    let iter = parseE(p, losses, scope);
    if (iter.kind === "call" && iter.callee.kind === "name" &&
        ["pairs", "ipairs"].includes(iter.callee.name) && iter.args.length === 1)
      iter = iter.args[0]!;
    p.expect("do");
    const varName = names[names.length - 1]!;
    if (names.length > 1)
      losses.t1("lua/for-pair", `generic for key ${names.slice(0, -1).join(", ")} dropped in IR forEach`);
    const body = parseBlock(p, losses, new Set([...scope, ...names])); p.expect("end");
    return { kind: "forEach", name: varName, iter, body };
  }
  if (t.value === "return") {
    p.next();
    if (p.eof() || BLOCK_STOPS.includes(p.peek().value) || p.is(";") ||
        !sameLine(p, p.peek())) { p.match(";"); return { kind: "return" }; }
    const values = [parseE(p, losses, scope)];
    while (p.match(",")) values.push(parseE(p, losses, scope));
    p.match(";");
    if (values.length > 1) {
      losses.t1("lua/multi-return", "multiple return values lowered to an array");
      return { kind: "return", value: { kind: "array", items: values } };
    }
    return { kind: "return", value: values[0] };
  }
  if (t.value === "break") { p.next(); return { kind: "break" }; }
  if (t.value === "goto") {
    p.next();
    if (p.peek().kind === "ident") p.next();
    return { kind: "comment", text: "slop T2 lua/goto" };
  }
  if (t.value === "::") {
    p.next();
    if (p.peek().kind === "ident") p.next();
    p.match("::");
    return { kind: "comment", text: "slop T2 lua/goto label" };
  }
  if (t.value === "local") {
    p.next();
    if (p.is("function")) {
      p.next();
      const name = p.ident();
      const params = parseParams(p, losses);
      const body = parseFnBody(p, losses, params);
      scope.add(name);
      return { kind: "let", name, mutable: false, init: lambdaOf(params, body) };
    }
    const names = [p.ident()];
    while (p.match(",")) names.push(p.ident());
    const values: Expr[] = [];
    if (p.match("=")) { values.push(parseE(p, losses, scope)); while (p.match(",")) values.push(parseE(p, losses, scope)); }
    names.forEach((n) => scope.add(n));
    if (names.length === 1)
      return { kind: "let", name: names[0]!, mutable: true, init: values[0] };
    losses.t1("lua/multi-assign", "multiple assignment lowered to sequential lets");
    return { kind: "if", cond: { kind: "bool", value: true },
      then: names.map((n, idx) => ({ kind: "let", name: n, mutable: true,
        init: values[idx] ?? { kind: "null" } as Expr })) };
  }
  if (t.value === "function") {
    p.next();
    let name = p.ident();
    while (p.is(".")) { p.next(); name += "_" + p.ident(); losses.t1("lua/nested-fn", "dotted function name flattened"); }
    const params = parseParams(p, losses);
    const body = parseFnBody(p, losses, params);
    scope.add(name);
    return { kind: "let", name, mutable: false, init: lambdaOf(params, body) };
  }
  // expression / assignment (incl. multiple assignment)
  const first = parseE(p, losses, scope);
  if (p.is(",")) {
    const targets = [first];
    while (p.match(",")) targets.push(parseE(p, losses, scope));
    p.expect("=");
    const values = [parseE(p, losses, scope)];
    while (p.match(",")) values.push(parseE(p, losses, scope));
    losses.t1("lua/multi-assign", "multiple assignment lowered to sequential assignments");
    return { kind: "if", cond: { kind: "bool", value: true },
      then: targets.map((target, idx) => {
        const value = values[idx] ?? { kind: "null" } as Expr;
        if (target.kind === "name" && !scope.has(target.name)) {
          scope.add(target.name);
          return { kind: "let", name: target.name, mutable: true, init: value } as Stmt;
        }
        return { kind: "assign", target, op: "=", value } as Stmt;
      }) };
  }
  if (p.is("=")) {
    p.next();
    const value = parseE(p, losses, scope);
    if (first.kind === "name" && !scope.has(first.name)) {
      scope.add(first.name);
      losses.t1("lua/global", `assignment to undeclared ${first.name} (Lua global) lowered to let`);
      return { kind: "let", name: first.name, mutable: true, init: value };
    }
    return { kind: "assign", target: first, op: "=", value };
  }
  return { kind: "expr", expr: first };
}

function makeParser(source: string, losses: Losses): Parser {
  const p = new Parser(luaToks(preprocess(source, losses), losses), "lua");
  p.keywords = {
    true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    nil: { kind: "null" },
  };
  p.opMap = { and: "&&", or: "||" };
  p.primaryHook = (pp) => {
    if (pp.is("#")) {
      pp.next();
      return { kind: "call", callee: { kind: "name", name: "len" }, args: [pp.parseUnary()] };
    }
    if (pp.is("{")) return parseTable(pp, losses, new Set());
    if (pp.is("function")) {
      pp.next();
      const params = parseParams(pp, losses);
      const body = parseFnBody(pp, losses, params);
      return lambdaOf(params, body);
    }
    if (pp.is("...")) {
      pp.next(); losses.t2("lua/varargs", "varargs ... are native-only");
      return { kind: "name", name: "args" };
    }
    return null;
  };
  return p;
}

/** tostring -> str, tonumber -> float, string.len/table.getn -> len, index note. */
function transform<T>(node: T, losses: Losses): T {
  if (Array.isArray(node)) return node.map((n) => transform(n, losses)) as T;
  if (node && typeof node === "object") {
    const o = { ...(node as Record<string, unknown>) };
    if (o.kind === "index")
      losses.t1("lua/index-base", "Lua indexes from 1; index expression not rebased");
    for (const k of Object.keys(o)) o[k] = transform(o[k], losses);
    return o as T;
  }
  return node;
}

// ---- emit ----

const isStr = (e: Expr): boolean => e.kind === "string" || e.kind === "interp" ||
  (e.kind === "name" && strVars.has(e.name)) ||
  (e.kind === "binary" && e.op === "+" && (isStr(e.left) || isStr(e.right)));
const strVars = new Set<string>();
function scanStrVars(module: Module, isStr: (e: Expr) => boolean) {
  strVars.clear();
  const walk = (x: unknown): void => {
    if (Array.isArray(x)) { x.forEach(walk); return; }
    if (!x || typeof x !== "object") return;
    const o = x as Record<string, unknown>;
    if (o.kind === "let" && typeof o.name === "string" &&
        ((o.type as { kind?: string } | undefined)?.kind === "string" ||
         (o.init && isStr(o.init as Expr)))) strVars.add(o.name);
    if (o.kind === "assign" && o.op === "+=" &&
        (o.target as { kind?: string; name?: string })?.kind === "name" &&
        o.value && isStr(o.value as Expr))
      strVars.add((o.target as { name: string }).name);
    if (o.kind === "forEach" && typeof o.name === "string" &&
        (o.iter as { kind?: string; items?: Expr[] })?.kind === "array" &&
        (o.iter as { items: Expr[] }).items[0] &&
        isStr((o.iter as { items: Expr[] }).items[0]!))
      strVars.add(o.name);
    Object.values(o).forEach(walk);
  };
  walk(module);
}

function expr(e: Expr, losses: Losses): string {
  const self = (x: Expr) => expr(x, losses);
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "bool": return e.value ? "true" : "false";
    case "string": return JSON.stringify(e.value);
    case "null": return "nil";
    case "name": return e.name;
    case "interp":
      return e.parts.map((x) => typeof x === "string"
        ? JSON.stringify(x) : `tostring(${self(x)})`).filter((s) => s !== '""').join(" .. ") || '""';
    case "array": return `{${e.items.map(self).join(", ")}}`;
    case "map":
      return `{${e.entries.map(({ key, value }) =>
        key.kind === "string" && /^[A-Za-z_]\w*$/.test(key.value)
          ? `${key.value} = ${self(value)}` : `[${self(key)}] = ${self(value)}`).join(", ")}}`;
    case "binary": {
      if (e.op === "+" && (isStr(e.left) || isStr(e.right)))
        return `(${self(e.left)} .. ${self(e.right)})`;
      if (e.op === "*" && (isStr(e.left) || isStr(e.right) ||
          e.left.kind === "array" || e.right.kind === "array")) {
        // string repeat (IR __repeat on other lineages): "ab" * 2
        const str = isStr(e.left) ? e.left : isStr(e.right) ? e.right : null;
        if (!str) {
          losses.t2("lua/repeat", "array repetition has no Lua value form in this subset");
          return "nil";
        }
        const n = str === e.left ? e.right : e.left;
        return `string.rep(${self(str)}, math.max(${self(n)}, 0))`;
      }
      const op = { "&&": "and", "||": "or", "!=": "~=", "**": "^" }[e.op] ?? e.op;
      return `(${self(e.left)} ${op} ${self(e.right)})`;
    }
    case "unary": return e.op === "!" ? `(not ${self(e.expr)})` : `${e.op}${self(e.expr)}`;
    case "call": {
      const args = e.args.map(self);
      if (e.callee.kind === "name") {
        switch (e.callee.name) {
          case "print": return `print(${args.join(", ")})`;
          case "len": return `#(${args[0] ?? "nil"})`;
          case "str": return `tostring(${args[0] ?? "nil"})`;
          case "int": return `math.floor(${args[0] ?? "0"})`;
          case "float": return `tonumber(${args[0] ?? "0"})`;
          case "bool": return `(not not ${args[0] ?? "nil"})`;
          case "__at": {
            // xs[-1] is last; Lua is 1-based: xs[#xs], xs[#xs - 3]
            const obj = args[0]!, idx = e.args[1];
            if (idx?.kind === "unary" && idx.op === "-" && idx.expr.kind === "int")
              return idx.expr.value === 1 ? `${obj}[#${obj}]`
                : `${obj}[#${obj} - ${idx.expr.value - 1}]`;
            if (idx?.kind === "int")
              return idx.value < 0 ? `${obj}[#${obj} + ${idx.value + 1}]`
                : `${obj}[${idx.value + 1}]`;
            return `${obj}[(${args[1]} < 0 and #${obj} + ${args[1]} + 1 or ${args[1]} + 1)]`;
          }
          case "__repeat":
            return e.args[0]?.kind === "array"
              ? (losses.t2("lua/repeat", "array repetition has no Lua value form in this subset"), "nil")
              : `string.rep(${args[0]}, math.max(${args[1]}, 0))`;
          case "range":
            losses.t1("lua/range", "range() has no Lua stdlib equivalent; emitted verbatim");
            return `range(${args.join(", ")})`;
          default: return `${e.callee.name}(${args.join(", ")})`;
        }
      }
      if (e.callee.kind === "member" && e.callee.name === "join" && e.args[0]) {
        const obj = e.callee.object;
        return isStr(obj)
          ? `table.concat(${args[0]}, ${self(obj)})`
          : `table.concat(${self(obj)}, ${args[0]})`;
      }
      return `${self(e.callee)}(${args.join(", ")})`;
    }
    case "member": return `${self(e.object)}.${e.name}`;
    case "index": {
      // Negative literal index counts from the end (xs[-1] is last);
      // other indexes cross unrebased under the T1 policy above.
      const idx = e.index, obj = self(e.object);
      const neg = idx.kind === "unary" && idx.op === "-" && idx.expr.kind === "int"
        ? idx.expr.value
        : idx.kind === "int" && idx.value < 0 ? -idx.value : null;
      if (neg !== null)
        return neg === 1 ? `${obj}[#${obj}]` : `${obj}[#${obj} - ${neg - 1}]`;
      losses.t1("lua/index-base", "Lua indexes from 1; index expression not rebased");
      return `${obj}[${self(e.index)}]`;
    }
    case "lambda": {
      const params = e.params.map((x) => x.name).join(", ");
      return Array.isArray(e.body)
        ? `function(${params})\n${indent(stmts(e.body, losses))}\nend`
        : `function(${params}) return ${self(e.body)} end`;
    }
    case "await": losses.t1("lua/await", "await dropped; Lua has no async model here"); return self(e.expr);
    case "native": losses.t2(`native/${e.lang}`, "native block cannot emit as Lua"); return `-- slop T2 native ${e.lang}: ${e.source}`;
  }
}

function ifStr(s: Extract<Stmt, { kind: "if" }>, losses: Losses, kw: string): string {
  let out = `${kw} ${expr(s.cond, losses)} then\n${indent(stmts(s.then, losses))}`;
  if (s.else?.length === 1 && s.else[0]!.kind === "if")
    out += "\n" + ifStr(s.else[0] as Extract<Stmt, { kind: "if" }>, losses, "elseif");
  else if (s.else) out += `\nelse\n${indent(stmts(s.else, losses))}`;
  return kw === "if" ? out + "\nend" : out;
}

function stmt(s: Stmt, losses: Losses): string {
  switch (s.kind) {
    case "let": return `local ${s.name}${s.init ? ` = ${expr(s.init, losses)}` : ""}`;
    case "assign": {
      // string += is concat (..), not arithmetic (+ crashes/0)
      if (s.op === "+=" && (isStr(s.value) ||
          (s.target.kind === "name" && strVars.has(s.target.name))))
        return `${expr(s.target, losses)} = ${expr(s.target, losses)} .. ${expr(s.value, losses)}`;
      return `${expr(s.target, losses)} ${s.op === "=" ? "=" : `= ${expr(s.target, losses)} ${s.op[0]}`}${s.op === "=" ? ` ${expr(s.value, losses)}` : ` ${expr(s.value, losses)}`}`;
    }
    case "return": return `return${s.value ? " " + expr(s.value, losses) : ""}`;
    case "expr": return expr(s.expr, losses);
    case "if": return ifStr(s, losses, "if");
    case "while": return `while ${expr(s.cond, losses)} do\n${indent(stmts(s.body, losses))}\nend`;
    case "forRange": {
      const to = s.inclusive ? expr(s.to, losses) : `(${expr(s.to, losses)} - 1)`;
      return `for ${s.name} = ${expr(s.from, losses)}, ${to} do\n${indent(stmts(s.body, losses))}\nend`;
    }
    case "forEach":
      return `for _, ${s.name} in ipairs(${expr(s.iter, losses)}) do\n${indent(stmts(s.body, losses))}\nend`;
    case "forC": {
      const init = s.init ? stmt(s.init, losses) + "\n" : "";
      const step = s.step ? "\n" + indent(stmt(s.step, losses)) : "";
      return `${init}while ${s.cond ? expr(s.cond, losses) : "true"} do\n${indent(stmts(s.body, losses))}${step}\nend`;
    }
    case "break": return "break";
    case "continue":
      losses.t2("lua/continue", "Lua has no continue (goto-based idiom is native-only)");
      return "-- slop T2 lua/continue";
    case "comment": return `-- ${s.text}`;
    case "native": losses.t2(`native/${s.lang}`, "native block cannot emit as Lua"); return `-- slop T2 native ${s.lang}: ${s.source}`;
  }
}
const stmts = (ss: Stmt[], losses: Losses) => ss.map((s) => stmt(s, losses)).join("\n");

export const lua = definePreset({
  schema: "slop.preset/1", id: "lang/lua", name: "Lua", extensions: ["lua"],
  semantics: { intOverflow: "wrap", division: "float", truthiness: "python", null: "nil", string: "bytes", async: "coroutine", memory: "gc" },
  liftCalls: { print: "print", tostring: "str", tonumber: "float" },
  emitCalls: { print: "print", str: "tostring", float: "tonumber" },
  lift(source) {
    const losses = new Losses();
    const p = makeParser(source, losses);
    const decls: Decl[] = [];
    const scope = new Set<string>();
    const pushMain = (s: Stmt) => {
      const prev = decls[decls.length - 1];
      if (prev?.kind === "fn" && prev.name === "_main") prev.body.push(s);
      else decls.push({ kind: "fn", name: "_main", params: [], body: [s] });
    };
    while (!p.eof()) {
      p.skipSemis();
      if (p.eof()) break;
      // local x = require("mod") / require "mod" -> import
      if (p.is("local") && p.peek(1).kind === "ident" && p.peek(2).value === "=" &&
          p.peek(3).value === "require") {
        p.next(); const alias = p.next().value; p.next(); p.next();
        const arg = p.is("(") ? (p.next(), p.parsePrimary()) : p.parsePrimary();
        if (p.is(")")) p.next();
        decls.push({ kind: "import", source: arg.kind === "string" ? arg.value : alias, alias });
        scope.add(alias);
        continue;
      }
      if (p.is("require") && (p.peek(1).value === "(" || p.peek(1).kind === "str")) {
        p.next();
        const arg = p.is("(") ? (p.next(), p.parsePrimary()) : p.parsePrimary();
        if (p.is(")")) p.next();
        decls.push({ kind: "import", source: arg.kind === "string" ? arg.value : "unknown" });
        continue;
      }
      if (p.is("function")) {
        p.next();
        let name = p.ident();
        while (p.is(".")) { p.next(); name += "_" + p.ident(); losses.t1("lua/nested-fn", "dotted function name flattened"); }
        const params = parseParams(p, losses);
        decls.push({ kind: "fn", name, params, body: parseFnBody(p, losses, params), exported: true });
        scope.add(name);
        continue;
      }
      if (p.is("local") && p.peek(1).value === "function") {
        p.next(); p.next();
        const name = p.ident();
        const params = parseParams(p, losses);
        decls.push({ kind: "fn", name, params, body: parseFnBody(p, losses, params), exported: true });
        scope.add(name);
        continue;
      }
      // Point = { x = 0, y = 0 } shape is a table, not a struct decl: _main let.
      const s = parseStmt(p, losses, scope);
      if (s) pushMain(s);
    }
    const module = renameCalls<Module>(transform<Module>({ decls }, losses),
      { tostring: "str", tonumber: "float" });
    return { module, losses };
  },
  emit(module) {
    const losses = new Losses();
    scanStrVars(module, isStr);
    const out: string[] = [];
    for (const d of module.decls) {
      switch (d.kind) {
        case "import": {
          const alias = d.alias ?? d.source.split(/[./]/).pop()!.replace(/[^A-Za-z0-9_]/g, "_");
          out.push(`local ${alias} = require(${JSON.stringify(d.source)})`);
          break;
        }
        case "fn": {
          if (d.name === "_main") { out.push(stmts(d.body, losses)); break; }
          if (d.async) losses.t1("lua/async", "async fn emitted as plain function");
          const params = d.params.map((x) => x.name).join(", ");
          const defaults = d.params.filter((x) => x.default)
            .map((x) => `${x.name} = ${x.name} or ${expr(x.default!, losses)}`);
          const body = [...defaults, stmts(d.body, losses)].filter(Boolean).join("\n");
          out.push(`local function ${d.name}(${params})\n${indent(body)}\nend`);
          break;
        }
        case "struct": {
          const names = d.fields.map((f) => f.name);
          out.push(
            `local ${d.name} = {}\n` +
            `function ${d.name}.new(${names.join(", ")})\n` +
            `  return {${names.map((n) => `${n} = ${n}`).join(", ")}}\nend`);
          break;
        }
        case "enum":
          out.push(`local ${d.name} = {${d.variants.map((v) => `${v} = ${JSON.stringify(v.toLowerCase())}`).join(", ")}}`);
          break;
        case "const": out.push(`local ${d.name} = ${expr(d.value, losses)}`); break;
        case "alias": out.push(`-- type ${d.name}`); break;
        case "comment": out.push(`-- ${d.text}`); break;
        case "native": losses.t2(`native/${d.lang}`, "native block cannot emit as Lua"); out.push(`-- slop T2 native ${d.lang}: ${d.source}`); break;
      }
    }
    return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
  },
});

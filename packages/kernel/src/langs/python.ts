import type {ViewDecl as Decl, ViewExpr as Expr, ViewMethod as Method, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { lex, Parser } from "../parse";
import { definePreset } from "../preset";
import { enumValueDecls, isInterfaceClass } from "./megacook-shared";
import { canonicalizeMethods, fixAppendStmts, exprStr, indent, isSpread, isSpreadEntry, incdecAssign, mapExprs, mapStmts, spreadArg, stmtStr, stmtsStr, type StmtOpts } from "../emit";

export function parsePyType(p: Parser, losses: Losses): Type {
  const name = p.next().value;
  let t: Type;
  switch (name) {
    case "int": t = T.int; break;
    case "float": t = T.float; break;
    case "bool": t = T.bool; break;
    case "str": t = T.string; break;
    case "None": t = T.void; break;
    case "Any": t = T.any; losses.t1("python/Any", "Any has no exact equivalent in typed targets"); break;
    case "list": case "List":
      if (p.match("[")) { t = T.array(parsePyType(p, losses)); p.expect("]"); } else t = T.array(T.any);
      break;
    case "dict": case "Dict":
      if (p.match("[")) { const k = parsePyType(p, losses); p.expect(","); const v = parsePyType(p, losses); p.expect("]"); t = T.map(k, v); }
      else t = T.map(T.string, T.any);
      break;
    case "Optional":
      p.expect("["); t = T.option(parsePyType(p, losses)); p.expect("]"); break;
    default:
      if (p.match("[")) { const args = [parsePyType(p, losses)]; while (p.match(",")) args.push(parsePyType(p, losses)); p.expect("]"); t = T.named(name, args); }
      else t = T.named(name);
  }
  while (p.match("|")) {
    if (p.is("None")) { p.next(); if (t.kind !== "any") t = T.option(t); }
    else { parsePyType(p, losses); losses.t1("python/union", "union type lowered to Any"); t = T.any; }
  }
  return t;
}

export function pyType(t?: Type): string {
  if (!t) return "Any";
  switch (t.kind) {
    case "int": return "int"; case "float": return "float"; case "bool": return "bool";
    case "string": return "str"; case "void": return "None"; case "any": return "Any";
    case "array": return `list[${pyType(t.of)}]`;
    case "map": return `dict[${pyType(t.key)}, ${pyType(t.value)}]`;
    case "option": return `Optional[${pyType(t.of)}]`;
    case "named": return t.args?.length ? `${t.name}[${t.args.map(pyType).join(", ")}]` : t.name;
    case "fn": return "Callable";
  }
}

const lambdaComp = (obj: string, f: Expr | undefined, kind: "map" | "filter" | "forEach" | "find" | "some" | "every"): string => {
  if (f?.kind === "lambda" && f.params.length === 1 && !Array.isArray(f.body)) {
    const v = f.params[0]!.name, body = expr(f.body);
    switch (kind) {
      case "map": return `[${body} for ${v} in ${obj}]`;
      case "filter": return `[${v} for ${v} in ${obj} if ${body}]`;
      case "forEach": return `[${body} for ${v} in ${obj}]`;
      case "find": return `next((${v} for ${v} in ${obj} if ${body}), None)`;
      case "some": return `any(${body} for ${v} in ${obj})`;
      case "every": return `all(${body} for ${v} in ${obj})`;
    }
  }
  const call = f ? `${expr(f)}(__x)` : "__x";
  switch (kind) {
    case "map": case "forEach": return `[${call} for __x in ${obj}]`;
    case "filter": return `[__x for __x in ${obj} if ${call}]`;
    case "find": return `next((__x for __x in ${obj} if ${call}), None)`;
    case "some": return `any(${call} for __x in ${obj})`;
    case "every": return `all(${call} for __x in ${obj})`;
  }
};

// Names bound to map literals in the module being emitted: member
// access on them is dict access (expect dict get lifts to member),
// not attribute access. Set by emit() before rendering.
let pyMapVars = new Set<string>();
const expr = (e: Expr): string => {
  if (e.kind === "name" && e.name === "this") return "self";
  if (e.kind === "name" && e.name === "NaN") return "float('nan')";
  if (e.kind === "name" && e.name === "Infinity") return "float('inf')";
  if (e.kind === "binary" && ["post++", "post--", "pre++", "pre--"].includes(e.op)) {
    // member/index ++/--: exact old/new value via a lambda (Python
    // has no assignment expression for members)
    const delta = e.op.endsWith("++") ? "__v + 1" : "__v - 1";
    const result = e.op.startsWith("post") ? "__v" : delta;
    if (e.left.kind === "member")
      return `(lambda __v: (setattr(${expr(e.left.object)}, ${JSON.stringify(e.left.name)}, ${delta}), ${result})[1])(${expr(e.left)})`;
    if (e.left.kind === "index")
      return `(lambda __v: (${expr(e.left.object)}.__setitem__(${expr(e.left.index)}, ${delta}), ${result})[1])(${expr(e.left)})`;
    return expr(e.left);
  }
  if (e.kind === "binary" && e.op === "%")
    // truncating remainder (TS/Rust/Go/Java): Python % is floored,
    // so -7 % 3 must stay -1, not become 2. Zero divisor is NaN in
    // JS, ZeroDivisionError in Python — keep the JS value.
    return `(float('nan') if ${expr(e.right)} == 0 else (${expr(e.left)} - int(${expr(e.left)} / ${expr(e.right)}) * ${expr(e.right)}))`;
  if (e.kind === "call" && e.callee.kind === "name" && e.args[0]) {
    const a0 = expr(e.args[0]);
    const a1 = e.args[1] ? expr(e.args[1]) : "";
    switch (e.callee.name) {
      case "__at": return `${a0}[${a1}]`;
      case "__get":
        return `(${a0}.get(${a1}) if isinstance(${a0}, dict) else (${a0}[${a1}] if isinstance(${a1}, int) and -len(${a0}) <= ${a1} < len(${a0}) else getattr(${a0}, ${a1}, None)))`;
      case "__has": return `(${a1} in ${a0})`;
      case "__repeat": return `(${a0} * ${a1})`;
      case "__append":
        return `[${[`*${a0}`, ...e.args.slice(1).map((a) =>
          isSpread(a) ? `*${expr(spreadArg(a))}` : expr(a))].join(", ")}]`;
      case "__arrayOf": return `[${a1}] * ${a0}`;
      case "__truncDiv":
        return `(-((-(${a0})) // (${a1})) if ((${a0}) < 0) != ((${a1}) < 0) else (${a0}) // (${a1}))`;
      case "__chars": return `list(${a0})`;
      case "Number": return `float(${a0})`;
      case "String": return `str(${a0})`;
      case "Boolean":
        // JS truthiness: [] and {} are truthy, "" / 0 / null / NaN falsy
        return `(not (${a0} is None or ${a0} is False or (isinstance(${a0}, (int, float)) and (${a0} == 0 or ${a0} != ${a0})) or ${a0} == ""))`;
    }
  }
  if (e.kind === "ternary")
    return `(${expr(e.then)} if ${expr(e.cond)} else ${expr(e.else)})`;
  if (e.kind === "binary" && e.op === "??")
    return `(${expr(e.left)} if ${expr(e.left)} is not None else ${expr(e.right)})`;
  if (e.kind === "binary" && e.op === ":=")
    return `(${expr(e.left)} := ${expr(e.right)})`;
  if (e.kind === "binary" && e.op === "instanceof") {
    const t = e.right.kind === "name" ? e.right.name : "";
    const py = { string: "str", String: "str", int: "int", Integer: "int",
      float: "float", Double: "float", bool: "bool", Boolean: "bool",
      array: "list", Array: "list" }[t];
    return `isinstance(${expr(e.left)}, ${py ?? expr(e.right)})`;
  }
  if (e.kind === "unary" && e.op === "typeof") return `type(${expr(e.expr)}).__name__`;
  if (e.kind === "member" && e.optional)
    return `(${expr(e.object)}.${e.name} if ${expr(e.object)} is not None else None)`;
  if (e.kind === "member" && e.name === "length") return `len(${expr(e.object)})`;
  if (e.kind === "member" && e.object.kind === "name" &&
      pyMapVars.has(e.object.name) &&
      !["keys", "values", "items", "get", "pop", "update", "clear",
        "copy", "setdefault"].includes(e.name))
    return `${expr(e.object)}[${JSON.stringify(e.name)}]`;
  if (e.kind === "array" && e.items.some(isSpread))
    return `[${e.items.map((i) => isSpread(i) ? `*${expr(spreadArg(i))}` : expr(i)).join(", ")}]`;
  if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "slice" && e.args[0]) {
    const part = (x?: Expr) => x && x.kind !== "null" ? expr(x) : "";
    const step = e.args[3] && e.args[3].kind !== "null" ? `:${expr(e.args[3])}` : "";
    return `${expr(e.args[0])}[${part(e.args[1])}:${part(e.args[2])}${step}]`;
  }
  if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "isArray" && e.args[0])
    return `isinstance(${expr(e.args[0])}, list)`;
  if (e.kind === "call" && e.args.some(isSpread)) {
    const callee = e.callee.kind === "member"
      ? `${expr(e.callee.object)}.${e.callee.name}` : expr(e.callee);
    return `${callee}(${e.args.map((a) => isSpread(a) ? `*${expr(spreadArg(a))}` : expr(a)).join(", ")})`;
  }
  if (e.kind === "call" && e.callee.kind === "name" &&
      (e.callee.name === "parseInt" || e.callee.name === "parseFloat") && e.args[0]) {
    // JS parseInt("42px") == 42, int("42px") raises: extract the
    // leading numeric prefix like JS does (NaN when there is none)
    const pat = e.callee.name === "parseInt"
      ? String.raw`\s*[+-]?\d+` : String.raw`\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?`;
    const conv = e.callee.name === "parseInt" ? "int" : "float";
    const src = expr(e.args[0]);
    return `(${conv}(__m.group()) if (__m := __import__('re').match(r'${pat}', str(${src}))) else float('nan'))`;
  }
  if (e.kind === "call" && e.callee.kind === "member") {
    const obj = expr(e.callee.object);
    const args = e.args.map(expr);
    switch (e.callee.name) {
      case "contains": return `(${args[0]} in ${obj})`;
      case "join": return `${args[0]}.join(${obj})`;
      case "map": case "filter": case "forEach": case "find": case "some": case "every":
        // 2-arg form is static style (Enum.map(xs, f)), not canonical
        if (e.args.length !== 1) break;
        return lambdaComp(obj, e.args[0], e.callee.name);
      case "getOrDefault": return `${obj}.get(${args.join(", ")})`;
      case "flatMap": {
        const f = e.args[0];
        if (f?.kind === "lambda" && f.params.length === 1 && !Array.isArray(f.body))
          return `[__y for ${f.params[0]!.name} in ${obj} for __y in ${expr(f.body)}]`;
        return `[__y for __x in ${obj} for __y in ${f ? expr(f) : ""}(__x)]`;
      }
      case "flat": return `[__y for __x in ${obj} for __y in __x]`;
      case "reduce": return `reduce(${args[0]}, ${obj}${args[1] !== undefined ? `, ${args[1]}` : ""})`;
      case "appendVoid": return `${obj}.append(${args.join(", ")})`;
      case "sortNumeric": {
        // kwargs map arg back to keyword arguments
        const kw = e.args.flatMap((a) => a.kind === "map"
          ? a.entries.map((en) => `${en.key.kind === "string" ? en.key.value : expr(en.key)}=${expr(en.value)}`)
          : [expr(a)]);
        return `${obj}.sort(${kw.join(", ")})`;
      }
      case "at": return `${obj}[${args[0]}]`;
      case "repeat": return `(${obj} * ${args[0]})`;
      case "indexOf": return `(${obj}.index(${args[0]}) if ${args[0]} in ${obj} else -1)`;
      case "slice": {
        const a = args[0] ?? "0";
        return `${obj}[${a}${args[1] !== undefined ? `:${args[1]}` : ":"}]`;
      }
      case "substring": return `${obj}[${args[0] ?? "0"}${args[1] !== undefined ? `:${args[1]}` : ":"}]`;
      case "charAt": return `${obj}[${args[0]}]`;
      case "padStart": return `${obj}.rjust(${args.join(", ")})`;
      case "padEnd": return `${obj}.ljust(${args.join(", ")})`;
      case "replaceAll": return `${obj}.replace(${args.join(", ")})`;
      case "shift": return `${obj}.pop(0)`;
      case "unshift": return `${obj}.insert(0, ${args[0]})`;
      case "toString": return `str(${obj})`;
      case "toFixed": return `format(${obj}, ".${e.args[0]?.kind === "int" ? e.args[0].value : 0}f")`;
      case "mapEntries": {
        const f = e.args[0];
        if (f?.kind === "lambda" && f.params.length === 1 && !Array.isArray(f.body) &&
            f.body.kind === "array" && f.body.items.length === 2)
          return `{${expr(f.body.items[0]!)}: ${expr(f.body.items[1]!)} for ${f.params[0]!.name} in ${obj}}`;
        return `dict(${lambdaComp(obj, f, "map")})`;
      }
    }
    // Math.* / JSON.* statics
    if (e.callee.object.kind === "name" && e.callee.object.name === "Math") {
      const m = e.callee.name;
      if (["floor", "ceil", "trunc", "sqrt", "pow", "log", "exp", "sin", "cos", "tan"].includes(m))
        return `math.${m}(${args.join(", ")})`;
      if (["abs", "max", "min", "round"].includes(m)) return `${m}(${args.join(", ")})`;
    }
    if (e.callee.object.kind === "name" && e.callee.object.name === "JSON") {
      if (e.callee.name === "stringify") return `json.dumps(${args.join(", ")})`;
      if (e.callee.name === "parse") return `json.loads(${args.join(", ")})`;
    }
  }
  return exprStr(e, {
  recurse: expr,
  op: { "&&": "and", "||": "or", "!": "not ", "**": "**", mod: "%" },
  calls: {},
  nullLit: "None", trueLit: "True", falseLit: "False",
  interp: (parts, self) => 'f"' + parts.map((p) => typeof p === "string" ? p.replace(/"/g, '\\"') : "{" + self(p) + "}").join("") + '"',
  mapLit: (es, self) => es.length
    ? `{${es.map((en) => isSpreadEntry(en) ? `**${self(en.value)}` : `${self(en.key)}: ${self(en.value)}`).join(", ")}}` : "{}",
  lambda: (e, self) => `lambda ${e.params.map((p) => `${p.kwargs ? "**" : p.variadic ? "*" : ""}${p.name}${p.default ? `=${self(p.default)}` : ""}`).join(", ")}: ${Array.isArray(e.body) ? "None" : self(e.body)}`,
  methods: { trim: "strip", startsWith: "startswith", endsWith: "endswith", upper: "upper", lower: "lower" },
  newExpr: (e, self) => e.fields?.length
    ? `${self(e.callee)}(${e.fields.map((f, i) => `${f}=${self(e.args[i]!)}`).join(", ")})`
    : `${self(e.callee)}(${e.args.map(self).join(", ")})`,
  });
};

const stmtOpts: StmtOpts = {
  expr, type: pyType, semi: "",
  letDecl: (s) => `${s.name}${s.type ? `: ${pyType(s.type)}` : ""}${s.init ? ` = ${expr(s.init)}` : ""}`,
  ifStmt: (c, t, e) => `if ${c}:\n${indent(t || "pass")}${e ? `\nelse:\n${indent(e)}` : ""}`,
  whileStmt: (c, b) => `while ${c}:\n${indent(b || "pass")}`,
  forRange: (s, b) => `for ${s.name} in range(${expr(s.from)}, ${expr(s.to)}${s.inclusive ? " + 1" : ""}):\n${indent(b || "pass")}`,
  forEach: (s, b) => s.keyName
    ? s.keyKind === "index"
      ? `for ${s.keyName}, ${s.name} in enumerate(${expr(s.iter)}):\n${indent(b || "pass")}`
      : `for ${s.keyName}, ${s.name} in ${expr(s.iter)}.items():\n${indent(b || "pass")}`
    : `for ${s.name} in ${expr(s.iter)}:\n${indent(b || "pass")}`,
  comment: (t) => `# ${t}`,
  tryStmt: (s, b, c, f) => `try:\n${indent(b || "pass")}` +
    (c !== undefined ? `\nexcept${s.catchType ? ` ${s.catchType}` : " Exception"}${s.catchName ? ` as ${s.catchName}` : ""}:\n${indent(c || "pass")}` : "") +
    (f !== undefined ? `\nfinally:\n${indent(f || "pass")}` : ""),
  throwStmt: (s, v) => `raise ${v || "Exception(\"error\")"}` ,
  forC: (s, b, o) => {
    // init; while cond: body; step  (semantics kept, idiom T1 at lift)
    const init = s.init ? stmtStr(s.init, o) + "\n" : "";
    const step = s.step ? "\n" + indent(stmtStr(s.step, o)) : "";
    return `${init}while ${s.cond ? expr(s.cond) : "True"}:\n${indent(b || "pass")}${step}`;
  },
};

function suite(p: Parser, losses: Losses): Stmt[] {
  p.expect(":");
  if (p.peek().kind === "newline") {
    p.next();
    if (p.peek().kind !== "indent") throw new Error(`python: expected indent line ${p.peek().span.line}`);
    p.next();
    const body: Stmt[] = [];
    while (p.peek().kind !== "dedent" && !p.eof()) body.push(...parseStmt(p, losses));
    p.next(); // dedent
    return body;
  }
  return parseStmt(p, losses);
}

let pyTemp = 0;
/** a, b = expr / a, *rest = expr -> temp + index/slice lets (swap-safe). */
function unpackStmts(names: (string | null)[], value: Expr, losses: Losses,
    givenTmp?: string): Stmt[] {
  const tmp = givenTmp ?? `__u${pyTemp++}`;
  const out: Stmt[] = [{ kind: "let", name: tmp, mutable: false, init: value }];
  names.forEach((name, i) => {
    if (!name) return;
    const starred = name.startsWith("*");
    const clean = starred ? name.slice(1) : name;
    const init: Expr = starred
      ? { kind: "call", callee: { kind: "name", name: "slice" },
          args: [{ kind: "name", name: tmp }, { kind: "int", value: i },
            i < names.length - 1
              ? { kind: "binary", op: "-", left: { kind: "call", callee: { kind: "name", name: "len" }, args: [{ kind: "name", name: tmp }] }, right: { kind: "int", value: names.length - 1 - i } }
              : { kind: "null" }] }
      : { kind: "index", object: { kind: "name", name: tmp },
          index: i < 0 ? { kind: "int", value: i } : { kind: "int", value: i } };
    out.push({ kind: "let", name: clean, mutable: true, init });
  });
  void losses;
  return out;
}


/** (n := expr) in an if-condition -> pre-let + name, so brace targets
 *  don't assign to an undeclared variable. */
function hoistWalrus(e: Expr, out: Stmt[]): Expr {
  if (e.kind === "binary" && e.op === ":=" && e.left.kind === "name") {
    out.push({ kind: "let", name: e.left.name, mutable: true, init: hoistWalrus(e.right, out) });
    return e.left;
  }
  const o = { ...(e as unknown as Record<string, unknown>) };
  for (const k of Object.keys(o)) {
    const v = o[k];
    if (Array.isArray(v)) o[k] = v.map((x) => x && typeof x === "object" && "kind" in x ? hoistWalrus(x as Expr, out) : x);
    else if (v && typeof v === "object" && "kind" in v) o[k] = hoistWalrus(v as Expr, out);
  }
  return o as Expr;
}

/** Rewrite `break` targeting this loop to clear the loop-else flag
 *  first. Nested loops keep their own breaks; try bodies still break
 *  the loop, catch bodies are a different break target in IR terms
 *  only when the try is inside the loop — they still break it. */
function flagBreaks(stmts: Stmt[], flag: string): Stmt[] {
  const walk = (ss: Stmt[]): Stmt[] => ss.flatMap((st): Stmt[] => {
    switch (st.kind) {
      case "break":
        return [{ kind: "assign", target: { kind: "name", name: flag },
          op: "=", value: { kind: "bool", value: false } }, st];
      case "if": return [{ ...st, then: walk(st.then),
        else: st.else ? walk(st.else) : undefined }];
      case "try": return [{ ...st, body: walk(st.body),
        catchBody: st.catchBody ? walk(st.catchBody) : undefined,
        catches: st.catches?.map((c) => ({ ...c, body: walk(c.body) })),
        finallyBody: st.finallyBody ? walk(st.finallyBody) : undefined }];
      default: return [st]; // nested loops own their breaks
    }
  });
  return walk(stmts);
}

export function parseStmt(p: Parser, losses: Losses): Stmt[] {
  const out = parseStmtOne(p, losses);
  while (p.is(";")) { // simple statements separated by ;
    p.next();
    if (p.peek().kind === "newline" || p.peek().kind === "dedent" || p.eof()) break;
    out.push(...parseStmtOne(p, losses));
  }
  return out;
}
function parseStmtOne(p: Parser, losses: Losses): Stmt[] {
  p.skipNewlines();
  const t = p.peek();
  if (t.kind === "comment") { p.next(); p.skipNewlines(); return [{ kind: "comment", text: t.value }]; }
  if (t.value === "return") {
    p.next();
    if (p.peek().kind === "newline" || p.peek().kind === "dedent") { p.skipNewlines(); return [{ kind: "return" }]; }
    const first = p.parseExpr();
    if (p.match(",")) { // return a, b -> array (tuple bridged)
      const items = [first];
      while (p.peek().kind !== "newline" && p.peek().kind !== "dedent" && !p.eof()) {
        items.push(p.parseExpr());
        if (!p.match(",")) break;
      }
      losses.t1("python/tuple", "tuple return bridged as array");
      p.skipNewlines();
      return [{ kind: "return", value: { kind: "array", items } }];
    }
    p.skipNewlines(); return [{ kind: "return", value: first }];
  }
  if (t.value === "if" || t.value === "elif") {
    p.next();
    const pre: Stmt[] = [];
    const cond = hoistWalrus(p.parseExpr(), pre);
    const then = suite(p, losses);
    p.skipNewlines();
    let els: Stmt[] | undefined;
    if (p.is("elif")) els = parseStmt(p, losses);
    else if (p.match("else")) els = suite(p, losses);
    return [...pre, { kind: "if", cond, then, else: els }];
  }
  if (t.value === "while") {
    p.next(); const cond = p.parseExpr();
    const body = suite(p, losses);
    p.skipNewlines();
    if (p.match("else")) {
      const elseBody = suite(p, losses);
      const flag = `__loopElse${pyTemp++}`;
      return [
        { kind: "let", name: flag, mutable: true, init: { kind: "bool", value: true } },
        { kind: "while", cond, body: flagBreaks(body, flag) },
        { kind: "if", cond: { kind: "name", name: flag }, then: elseBody }];
    }
    return [{ kind: "while", cond, body }];
  }
  if (t.value === "for" || (t.value === "async" && p.peek(1).value === "for")) {
    if (t.value === "async") { p.next(); losses.t1("python/async-for", "async for lowered to for"); }
    p.next();
    // target: name | name, name | (name, name)
    const names: (string | null)[] = [];
    const paren = p.match("(");
    for (;;) {
      if (p.match("*")) names.push("*" + p.ident());
      else if (p.peek().kind === "ident") names.push(p.ident());
      else { p.next(); names.push(null); }
      if (!p.match(",")) break;
      if (p.is("in") || p.is(")")) break;
    }
    if (paren) p.expect(")");
    p.expect("in");
    const finish = (make: (body: Stmt[]) => Stmt): Stmt[] => {
      const body = suite(p, losses);
      p.skipNewlines();
      if (p.match("else")) {
        const elseBody = suite(p, losses);
        const flag = `__loopElse${pyTemp++}`;
        return [
          { kind: "let", name: flag, mutable: true, init: { kind: "bool", value: true } },
          make(flagBreaks(body, flag)),
          { kind: "if", cond: { kind: "name", name: flag }, then: elseBody }];
      }
      return [make(body)];
    };
    if (names.length === 1 && p.is("range") && p.peek(1).value === "(") {
      p.next(); p.expect("(");
      const a = p.parseExpr();
      let from: Expr = { kind: "int", value: 0 }, to = a;
      let step: Expr | undefined;
      if (p.match(",")) { from = a; to = p.parseExpr(); if (p.match(",")) step = p.parseExpr(); }
      p.expect(")");
      if (step) {
        const iter: Expr = { kind: "call", callee: { kind: "name", name: "range" },
          args: [from, to, step] };
        return finish((body) => ({ kind: "forEach", name: names[0]!, iter, body }));
      }
      return finish((body) => ({ kind: "forRange", name: names[0]!, from, to, body }));
    }
    // enumerate(xs) / d.items() with two targets -> keyName
    let iter = p.parseExpr();
    let keyName: string | undefined, keyKind: "index" | "key" | undefined;
    let name = names[0] ?? "_";
    let pre: Stmt[] = [];
    if (names.length === 2 && iter.kind === "call" && iter.callee.kind === "name" &&
        iter.callee.name === "enumerate" && iter.args[0] && iter.args.length === 1) {
      keyName = names[0] ?? undefined; keyKind = "index"; name = names[1] ?? "_";
      iter = iter.args[0];
    } else if (names.length === 2 && iter.kind === "call" && iter.callee.kind === "member" &&
               iter.callee.name === "items") {
      keyName = names[0] ?? undefined; keyKind = "key"; name = names[1] ?? "_";
      iter = iter.callee.object;
    } else if (names.length > 1) {
      const tmp = `__u${pyTemp++}`;
      name = tmp;
      // binds must read the LOOP temp (unpackStmts' own temp was
      // dropped by slice(1), leaving __uN+1 unbound)
      pre = unpackStmts(names, { kind: "name", name: tmp }, losses, tmp).slice(1);
    }
    return finish((body) => ({ kind: "forEach", name, keyName, keyKind, iter, body: [...pre, ...body] }));
  }
  if (t.value === "match") {
    p.next();
    const subject = p.parseExpr();
    p.expect(":");
    p.skipNewlines();
    if (p.peek().kind !== "indent") throw new Error(`python: expected indent after match line ${t.span.line}`);
    p.next();
    const cases: { values: Expr[] | null; body: Stmt[];
      capture?: string; guard?: Expr; t2?: boolean }[] = [];
    while (p.peek().kind !== "dedent" && !p.eof()) {
      p.skipNewlines();
      if (p.peek().kind === "dedent" || p.eof()) break;
      p.expect("case");
      // pattern: _ | literal (| literal)* | capture-name [if guard]
      let values: Expr[] | null = [];
      let capture: string | undefined;
      let guard: Expr | undefined;
      let t2Pattern = false;
      for (;;) {
        if (p.is("_")) { p.next(); values = null; }
        else if (p.peek().kind === "ident" && !["True", "False", "None"].includes(p.peek().value) &&
                 [":", "if"].includes(p.peek(1).value)) {
          capture = p.ident(); values = null;
        } else if (p.peek().kind === "ident" && p.peek(1).value === ".") {
          values!.push(p.parseUnary()); // Color.RED (parseExpr would eat |)
        } else if (["num", "str"].includes(p.peek().kind) || p.is("-")) {
          values!.push(p.parseUnary());
        } else {
          losses.t2("python/match-pattern", `match pattern at line ${p.peek().span.line} is native-only (class/sequence/mapping patterns)`);
          while (!p.is(":") && p.peek().kind !== "newline" && !p.eof()) p.next();
          values = null;
          t2Pattern = true;
          break;
        }
        if (!p.match("|")) break;
      }
      if (p.match("if")) guard = p.parseExpr();
      const body = suite(p, losses);
      p.skipNewlines();
      cases.push({ values, body, capture, guard, t2: t2Pattern });
    }
    p.next(); // dedent
    losses.t1("python/match", "match lowered to if/else chain");
    // Order-preserving chain: switchToIf treats the first values=null
    // case as the default else, which reorders a capture+guard arm
    // after later literal arms and drops the wildcard. Build the
    // chain directly: literal arms test equality, capture arms bind
    // then test the guard (falling through on false), wildcard is
    // the else. Subject evaluated once when it is not a plain name.
    const simple = ["name", "int", "float", "string", "bool", "null"]
      .includes(subject.kind);
    const subj: Expr = simple ? subject
      : { kind: "name", name: `__match${pyTemp++}` };
    let chain: Stmt[] | undefined;
    for (let i = cases.length - 1; i >= 0; i--) {
      const c = cases[i]!;
      const pre: Stmt[] = c.capture
        ? [{ kind: "let", name: c.capture, mutable: true, init: subj }] : [];
      if (c.values === null && !c.guard) {
        // wildcard / bare capture / T2 pattern (refused anyway):
        // unconditional arm; earlier arms wrap it as their else
        chain = [...pre, ...c.body];
        continue;
      }
      let cond: Expr | undefined;
      if (c.values && c.values.length)
        cond = c.values
          .map((v): Expr => ({ kind: "binary", op: "==", left: subj, right: v }))
          .reduce((a, b): Expr => ({ kind: "binary", op: "||", left: a, right: b }));
      if (c.guard)
        cond = cond ? { kind: "binary", op: "&&", left: cond, right: c.guard }
          : c.guard;
      chain = [...pre, { kind: "if", cond: cond ?? { kind: "bool", value: true },
        then: c.body, else: chain }];
    }
    const out: Stmt[] = [];
    if (!simple)
      out.push({ kind: "let", name: (subj as { name: string }).name,
        mutable: false, init: subject });
    out.push(...(chain ?? []));
    return out;
  }
  if (t.value === "with" || (t.value === "async" && p.peek(1).value === "with")) {
    if (t.value === "async") { p.next(); losses.t1("python/async-with", "async with lowered to with"); }
    p.next();
    const lets: Stmt[] = [];
    const closers: Stmt[] = [];
    for (;;) {
      const e = p.parseExpr();
      if (p.match("as")) {
        const name = p.ident();
        lets.push({ kind: "let", name, mutable: true, init: e });
        closers.push({ kind: "expr", expr: { kind: "call",
          callee: { kind: "member", object: { kind: "name", name }, name: "close" }, args: [] } });
      } else lets.push({ kind: "expr", expr: e });
      if (!p.match(",")) break;
    }
    const body = suite(p, losses);
    losses.t1("python/with", "with lowered to let + try/finally close(); context-manager protocol not in IR");
    return [...lets, { kind: "try", body, finallyBody: closers.length ? closers : undefined }];
  }
  if (t.value === "global" || t.value === "nonlocal") {
    const kw = p.next().value;
    const names: string[] = [];
    while (p.peek().kind === "ident") { names.push(p.ident()); if (!p.match(",")) break; }
    p.skipNewlines();
    losses.t1(`python/${kw}`, `${kw} ${names.join(", ")} dropped; scoping not in IR`);
    return [{ kind: "comment", text: `slop: ${kw} ${names.join(", ")}` }];
  }
  if (t.value === "assert") {
    p.next();
    const cond = p.parseExpr();
    const msg = p.match(",") ? p.parseExpr() : { kind: "string", value: "assertion failed" } as Expr;
    p.skipNewlines();
    return [{ kind: "if", cond: { kind: "unary", op: "!", expr: cond },
      then: [{ kind: "throw", value: { kind: "new", callee: { kind: "name", name: "AssertionError" }, args: [msg] } }] }];
  }
  if (t.value === "del") {
    p.next();
    const target = p.parseExpr();
    p.skipNewlines();
    losses.t1("python/del", "del lowered to assignment of None");
    return [{ kind: "assign", target, op: "=", value: { kind: "null" } }];
  }
  if (t.value === "import" || t.value === "from") {
    // function-local import: no IR stmt; keep as comment
    const line = t.span.line;
    const toks: string[] = [];
    while (!p.eof() && p.peek().span.line === line && p.peek().kind !== "newline") toks.push(p.next().value);
    p.skipNewlines();
    losses.t1("python/local-import", `local import dropped: ${toks.join(" ")}`);
    return [{ kind: "comment", text: `slop: ${toks.join(" ")}` }];
  }
  if (t.value === "raise") {
    p.next();
    const v = p.peek().kind === "newline" || p.peek().kind === "dedent" ? undefined : p.parseExpr();
    if (p.match("from")) { p.parseExpr(); losses.t1("python/raise-from", "raise-from chaining dropped"); }
    p.skipNewlines();
    return [{ kind: "throw", value: v }];
  }
  if (t.value === "try") {
    p.next();
    const body = suite(p, losses);
    p.skipNewlines();
    let finallyBody: Stmt[] | undefined;
    const catches: { name?: string; type?: string; body: Stmt[] }[] = [];
    while (p.is("except")) {
      p.next(); p.match("*");
      let catchName: string | undefined;
      const types: (string | undefined)[] = [undefined];
      if (!p.is(":")) {
        const ct = p.parseExpr();
        types.length = 0;
        if (ct.kind === "name") types.push(ct.name);
        else if (ct.kind === "array")
          for (const it of ct.items) types.push(it.kind === "name" ? it.name : undefined);
        else types.push(undefined);
        if (p.match("as")) catchName = p.ident();
      }
      const b = suite(p, losses);
      for (const ty of types) catches.push({ name: catchName, type: ty, body: b });
      p.skipNewlines();
    }
    if (p.match("else")) { losses.t1("python/try-else", "try/else lowered into try body"); body.push(...suite(p, losses)); p.skipNewlines(); }
    if (p.match("finally")) finallyBody = suite(p, losses);
    const first = catches[0];
    return [{ kind: "try", body, catchName: first?.name, catchType: first?.type,
      catchBody: first?.body, catches: catches.length > 1 ? catches : undefined,
      finallyBody }];
  }
  if (t.value === "...") { p.next(); p.skipNewlines(); return []; }
  if (t.value === "break" || t.value === "continue" || t.value === "pass") {
    p.next(); p.skipNewlines();
    return t.value === "pass" ? [] : [{ kind: t.value as "break" }];
  }
  // tuple unpack target: a, b = ... / (a, b) = ...
  if ((t.kind === "ident" && p.peek(1).value === ",") ||
      (t.value === "(" && p.peek(1).kind === "ident" && p.peek(2).value === ",")) {
    const save = p.pos;
    const paren = p.match("(");
    const names: (string | null)[] = [];
    let ok = true;
    for (;;) {
      if (p.match("*")) names.push("*" + p.ident());
      else if (p.peek().kind === "ident") names.push(p.ident());
      else if (p.is("_")) { p.next(); names.push(null); }
      else { ok = false; break; }
      if (!p.match(",")) break;
      if (p.is("=") || p.is(")")) break;
    }
    if (paren) { if (!p.match(")")) ok = false; }
    if (ok && p.match("=")) {
      const first = p.parseExpr();
      let value = first;
      if (p.match(",")) {
        const items = [first];
        while (p.peek().kind !== "newline" && p.peek().kind !== "dedent" && !p.eof()) {
          items.push(p.parseExpr());
          if (!p.match(",")) break;
        }
        value = { kind: "array", items };
      }
      p.skipNewlines();
      return unpackStmts(names, value, losses);
    }
    p.pos = save;
  }
  const e = p.parseExpr();
  if (p.is(":") && e.kind === "name") { // annotated assign
    p.next(); const type = parsePyType(p, losses);
    const init = p.match("=") ? p.parseExpr() : undefined;
    p.skipNewlines();
    return [{ kind: "let", name: e.name, type, mutable: true, init }];
  }
  const AUG = ["=", "+=", "-=", "*=", "/=", "//=", "%=", "**=", "&=", "|=", "^=", "<<=", ">>="];
  if (AUG.includes(p.peek().value)) {
    const op = p.next().value;
    let value = p.parseExpr();
    // chained assignment a = b = 1
    const chain: Expr[] = [e];
    while (op === "=" && p.is("=")) { p.next(); chain.push(value); value = p.parseExpr(); }
    if (p.match(",")) { // a = 1, 2 tuple value
      const items = [value];
      while (p.peek().kind !== "newline" && p.peek().kind !== "dedent" && !p.eof()) {
        items.push(p.parseExpr());
        if (!p.match(",")) break;
      }
      value = { kind: "array", items };
      losses.t1("python/tuple", "tuple value bridged as array");
    }
    p.skipNewlines();
    if (chain.length > 1) losses.t1("python/chained-assign", "chained assignment lowered to sequential lets");
    return chain.map((target) => {
      if (op === "=" && target.kind === "name")
        return { kind: "let", name: target.name, mutable: true, init: value } as Stmt;
      if (["%=", "//=", "**="].includes(op))
        return { kind: "assign", target, op: "=",
          value: { kind: "binary", op: op === "%=" ? "mod" : op.slice(0, -1),
            left: target, right: value } } as Stmt;
      return { kind: "assign", target, op, value } as Stmt;
    });
  }
  p.skipNewlines();
  if (e.kind === "binary" && (e.op === "+=" || e.op === "-="))
    return [{ kind: "assign", target: e.left, op: e.op, value: e.right }];
  return [incdecAssign(e) ?? { kind: "expr", expr: e }];
}

/** Rename bare `self`/`cls` to canonical `this` in a method body. */
function selfToThis<T>(node: T): T {
  if (Array.isArray(node)) return node.map(selfToThis) as T;
  if (node && typeof node === "object") {
    const o = { ...(node as Record<string, unknown>) };
    if (o.kind === "name" && (o.name === "self" || o.name === "cls")) o.name = "this";
    for (const k of Object.keys(o)) o[k] = selfToThis(o[k]);
    return o as T;
  }
  return node;
}

/** [T, U] type-parameter list (PEP 695), or undefined. */
function parsePyTypeParams(p: Parser): string[] | undefined {
  if (!p.is("[")) return undefined;
  p.next();
  const out: string[] = [];
  if (!p.is("]")) do { out.push(p.ident()); if (p.match(":")) p.ident(); } while (p.match(","));
  p.expect("]");
  return out;
}

function parsePyParams(p: Parser, losses: Losses): Param[] {
  p.expect("(");
  const params: Param[] = [];
  while (!p.is(")") && !p.eof()) {
    if (p.is("/") || (p.is("*") && p.peek(1).value === ",")) { p.next(); p.match(","); continue; }
    const kwargs = p.match("**");
    const variadic = !kwargs && p.match("*");
    if (p.is("self") || p.is("cls")) { p.next(); p.match(","); continue; }
    const pname = p.ident();
    const type = p.match(":") ? parsePyType(p, losses) : undefined;
    const def = p.match("=") ? p.parseExpr() : undefined;
    params.push({ name: pname, type, default: def, variadic, kwargs });
    if (!p.match(",")) break;
  }
  p.expect(")");
  return params;
}

/** class Name(Base)[T]: fields + def methods (self dropped, this canonical). */
function parsePyClass(p: Parser, losses: Losses): Decl[] {
  p.expect("class");
  const name = p.ident();
  const typeParams = parsePyTypeParams(p);
  let ext: string | undefined;
  const bases: string[] = [];
  if (p.match("(")) {
    if (!p.is(")")) do {
      const b = p.parseExpr();
      if (b.kind === "name") bases.push(b.name);
      if (p.match("=")) p.parseExpr(); // metaclass=...
    } while (p.match(","));
    p.expect(")");
    ext = bases.find((b) => !["object", "Generic", "Enum", "IntEnum",
      "StrEnum", "Flag", "IntFlag", "Protocol", "ABC"].includes(b));
    if (bases.length > 1 && !bases.some((b) => ["Enum", "IntEnum", "StrEnum",
        "Flag", "IntFlag", "Protocol"].includes(b)))
      losses.t1("python/multiple-inheritance", `class ${name}: extra bases dropped`);
  }
  p.expect(":");
  const fields: { name: string; type?: Type; init?: Expr }[] = [];
  const methods: Method[] = [];
  const addField = (fname: string, type?: Type, init?: Expr) => {
    if (!fields.some((f) => f.name === fname)) fields.push({ name: fname, type, init });
  };
  if (p.peek().kind === "newline") {
    p.next();
    if (p.peek().kind !== "indent") throw new Error(`python: expected indent line ${p.peek().span.line}`);
    p.next();
    while (p.peek().kind !== "dedent" && !p.eof()) {
      p.skipNewlines();
      if (p.peek().kind === "dedent" || p.eof()) break;
      let isStatic = false;
      while (p.is("@")) { // decorator
        p.next();
        const dec = p.ident();
        while (p.match(".")) p.ident();
        if (p.is("(")) { let d = 0; do { const v = p.next().value; if (v === "(") d++; else if (v === ")") d--; } while (d > 0 && !p.eof()); }
        if (dec === "staticmethod" || dec === "classmethod") isStatic = true;
        else if (dec !== "property") losses.t1("python/decorator", `@${dec} dropped`);
        p.skipNewlines();
      }
      if (p.is("def") || (p.is("async") && p.peek(1).value === "def")) {
        const isAsync = p.match("async"); p.expect("def");
        const mname = p.ident();
        const mTypeParams = parsePyTypeParams(p);
        const params = parsePyParams(p, losses);
        const ret = p.match("->") ? parsePyType(p, losses) : undefined;
        const body = selfToThis(suite(p, losses));
        methods.push({ name: mname === "__init__" ? "constructor" : mname, params, ret,
          body, async: isAsync, static: isStatic, isConstructor: mname === "__init__",
          typeParams: mTypeParams });
      } else if (p.is("pass")) { p.next(); p.skipNewlines(); }
      else {
        for (const stmt of parseStmt(p, losses)) {
          if (stmt.kind === "let") addField(stmt.name, stmt.type, stmt.init);
          else losses.t1("python/class-body", "class-body statement dropped");
        }
      }
    }
    p.next(); // dedent
  } else {
    for (const stmt of parseStmt(p, losses))
      if (stmt.kind === "let") addField(stmt.name, stmt.type, stmt.init);
  }
  // fields assigned via this.x in constructor/methods are fields too
  const scan = (n: unknown): void => {
    if (Array.isArray(n)) return n.forEach(scan);
    if (!n || typeof n !== "object") return;
    const o = n as Record<string, unknown>;
    if (o.kind === "assign") {
      const t = o.target as Expr;
      if (t.kind === "member" && t.object.kind === "name" && t.object.name === "this")
        addField(t.name);
    }
    Object.values(o).forEach(scan);
  };
  scan(methods);
  if (bases.some((b) => ["Enum", "IntEnum", "StrEnum", "Flag", "IntFlag"].includes(b)))
    return enumValueDecls(name,
      fields.map((f) => ({ name: f.name, value: f.init })), "python", losses, true);
  if (!methods.length && !ext && !bases.includes("Protocol"))
    return [{ kind: "struct", name, fields: fields.map((f) => ({ name: f.name, type: f.type })), exported: true }];
  return [{ kind: "class", name, fields, methods, extends: ext, typeParams, exported: true }];
}

/** [elt for x in iter if cond ...] -> iter.filter(..).map(..) canonical chain. */
function parseComprehension(p: Parser, losses: Losses, elt: Expr, close: string): Expr {
  type Clause = { names: (string | null)[]; iter: Expr; conds: Expr[] };
  const clauses: Clause[] = [];
  while (p.match("for")) {
    const names: (string | null)[] = [];
    const paren = p.match("(");
    for (;;) {
      if (p.peek().kind === "ident") names.push(p.ident());
      else { p.next(); names.push(null); }
      if (!p.match(",")) break;
      if (p.is("in") || p.is(")")) break;
    }
    if (paren) p.expect(")");
    p.expect("in");
    // iter stops before `for`/`if` clause keywords: parseOr-level is enough
    // because condExpr would eat `if` as ternary — parse with it disabled
    const saveCond = p.condExpr; p.condExpr = false;
    const iter = p.parseExpr();
    const conds: Expr[] = [];
    while (p.match("if")) conds.push(p.parseExpr());
    p.condExpr = saveCond;
    clauses.push({ names, iter, conds });
  }
  p.expect(close);
  const build = (i: number): Expr => {
    const c = clauses[i]!;
    const last = i === clauses.length - 1;
    let base = c.iter;
    // two-name target over items()/enumerate() -> entries are [k, v] pairs
    const varName = c.names.length === 1 ? (c.names[0] ?? "_") : `__u${pyTemp++}`;
    for (const cond of c.conds) {
      const condExpr = c.names.length > 1
        ? unpackCond(c.names, varName, cond) : cond;
      base = { kind: "call", callee: { kind: "member", object: base, name: "filter" },
        args: [{ kind: "lambda", params: [{ name: varName }], body: condExpr }] };
    }
    const inner: Expr = last ? elt : build(i + 1);
    const body: Expr = c.names.length > 1 && last
      ? unpackExpr(c.names, varName, inner) : inner;
    const method = last ? "map" : "flatMap";
    return { kind: "call", callee: { kind: "member", object: base, name: method },
      args: [{ kind: "lambda", params: [{ name: varName }], body }] };
  };
  void losses;
  return build(0);
}
/** Substitute unpacked names with pair indexing inside a comprehension elt. */
function unpackExpr(names: (string | null)[], tmp: string, e: Expr): Expr {
  const map = new Map<string, number>();
  names.forEach((n, i) => { if (n) map.set(n, i); });
  const walk = (n: unknown): unknown => {
    if (Array.isArray(n)) return n.map(walk);
    if (!n || typeof n !== "object") return n;
    const o = { ...(n as Record<string, unknown>) };
    if (o.kind === "name" && map.has(o.name as string))
      return { kind: "index", object: { kind: "name", name: tmp },
        index: { kind: "int", value: map.get(o.name as string)! } };
    for (const k of Object.keys(o)) o[k] = walk(o[k]);
    return o;
  };
  return walk(e) as Expr;
}
const unpackCond = unpackExpr;

function pyPrimaryHook(p: Parser, losses: Losses): Expr | null {
  const pp = p;
  if (pp.is("lambda")) {
    pp.next(); const params: Param[] = [];
    if (!pp.is(":")) {
      for (;;) {
        if (pp.match("*")) {
          if (pp.peek().kind === "ident") params.push({ name: pp.ident(), variadic: true });
        } else if (pp.match("**")) {
          params.push({ name: pp.ident(), kwargs: true });
        } else if (pp.is("/")) pp.next();
        else {
          const name = pp.ident();
          const def = pp.match("=") ? pp.parseExpr() : undefined;
          params.push({ name, default: def });
        }
        if (!pp.match(",")) break;
        if (pp.is(":")) break;
      }
    }
    pp.expect(":");
    return { kind: "lambda", params, body: pp.parseExpr() };
  }
  if (pp.is("yield")) {
    pp.next();
    if (pp.match("from")) {
      losses.t1("python/yield-from", "yield from lowered to yield call");
      return { kind: "call", callee: { kind: "name", name: "yield" }, args: [pp.parseExpr()] };
    }
    const hasArg = !["newline", "dedent", ")", "]", "}", ",", ":", ";"].includes(pp.peek().value) &&
      pp.peek().kind !== "newline" && pp.peek().kind !== "dedent";
    losses.t1("python/yield", "yield lowered to yield() call; generator semantics not in IR");
    return { kind: "call", callee: { kind: "name", name: "yield" },
      args: hasArg ? [pp.parseExpr()] : [] };
  }
  if (pp.is("(") && pp.peek(1).kind === "ident" && pp.peek(2).value === ":=") {
    pp.next();
    const name = pp.ident(); pp.expect(":=");
    const value = pp.parseExpr(); pp.expect(")");
    return { kind: "binary", op: ":=", left: { kind: "name", name }, right: value };
  }
  if (pp.is("[") || pp.is("{") || pp.is("(")) {
    const open = pp.peek().value;
    const close = open === "[" ? "]" : open === "{" ? "}" : ")";
    // scan for top-level `for` (comprehension) or starred/dict-spread items
    let depth = 0, isComp = false, hasStar = false;
    for (let i = pp.pos; i < pp.toks.length; i++) {
      const v = pp.toks[i]!.value;
      if (["(", "[", "{"].includes(v)) depth++;
      else if ([")", "]", "}"].includes(v)) { depth--; if (depth === 0) break; }
      else if (depth === 1 && v === "for") { isComp = true; break; }
      else if (depth === 1 && (v === "*" || v === "**")) hasStar = true;
    }
    if (isComp) {
      pp.next();
      let elt: Expr;
      let dictComp = false;
      if (open === "{") {
        const first = pp.parseExpr();
        if (pp.match(":")) {
          dictComp = true;
          elt = { kind: "array", items: [first, pp.parseExpr()] };
        } else elt = first;
      } else elt = pp.parseExpr();
      const comp = parseComprehension(pp, losses, elt, close);
      if (open === "(") {
        losses.t1("python/genexp", "generator expression lowered to eager map/filter");
        return comp;
      }
      if (dictComp) {
        // iter.map(lambda x: [k, v]) -> iter.mapEntries(...)
        if (comp.kind === "call" && comp.callee.kind === "member" && comp.callee.name === "map")
          return { ...comp, callee: { ...comp.callee, name: "mapEntries" } };
        return { kind: "call", callee: { kind: "name", name: "dict" }, args: [comp] };
      }
      if (open === "{") {
        losses.t1("python/set-comp", "set comprehension lowered to set(map(...))");
        return { kind: "call", callee: { kind: "name", name: "set" }, args: [comp] };
      }
      return comp;
    }
    if (hasStar && open !== "(") {
      pp.next();
      if (open === "[") {
        const items: Expr[] = [];
        if (!pp.is("]")) {
          do {
            if (pp.match("*"))
              items.push({ kind: "call", callee: { kind: "name", name: "__spread" }, args: [pp.parseExpr()] });
            else items.push(pp.parseExpr());
          } while (pp.match(",") && !pp.is("]"));
        }
        pp.expect("]");
        return { kind: "array", items };
      }
      const entries: { key: Expr; value: Expr }[] = [];
      if (!pp.is("}")) {
        do {
          if (pp.match("**")) entries.push({ key: { kind: "string", value: "__spread" }, value: pp.parseExpr() });
          else {
            const key = pp.parseExpr();
            pp.expect(":");
            entries.push({ key, value: pp.parseExpr() });
          }
        } while (pp.match(",") && !pp.is("}"));
      }
      pp.expect("}");
      return { kind: "map", entries };
    }
    if (open === "(") {
      // tuple literal (a, b) / () — single (a) is grouping, shared parser
      let depth = 0, isTuple = pp.peek(1).value === ")";
      for (let i = pp.pos; i < pp.toks.length; i++) {
        const v = pp.toks[i]!.value;
        if (["(", "[", "{"].includes(v)) depth++;
        else if ([")", "]", "}"].includes(v)) { depth--; if (depth === 0) break; }
        else if (depth === 1 && v === ",") { isTuple = true; break; }
      }
      if (isTuple) {
        pp.next();
        const items: Expr[] = [];
        if (!pp.is(")")) {
          do { items.push(pp.parseExpr()); } while (pp.match(",") && !pp.is(")"));
        }
        pp.expect(")");
        losses.t1("python/tuple", "tuple bridged as array");
        return { kind: "array", items };
      }
    }
    if (open === "{") {
      // set literal {1, 2} (no colon at top level)
      let depth = 0, isSet = false;
      for (let i = pp.pos; i < pp.toks.length; i++) {
        const v = pp.toks[i]!.value;
        if (["(", "[", "{"].includes(v)) depth++;
        else if ([")", "]", "}"].includes(v)) { depth--; if (depth === 0) break; }
        else if (depth === 1 && v === ":") { isSet = false; break; }
        else if (depth === 1 && v === ",") isSet = true;
      }
      if (isSet || (pp.peek(1).kind !== "str" && pp.peek(2).value === "}")) {
        pp.next();
        const items: Expr[] = [];
        if (!pp.is("}")) {
          do { items.push(pp.parseExpr()); } while (pp.match(",") && !pp.is("}"));
        }
        pp.expect("}");
        losses.t1("python/set", "set literal lowered to array; uniqueness/order semantics lost");
        return { kind: "array", items };
      }
    }
  }
  return null;
}

export const python = definePreset({
  schema: "slop.preset/1", id: "lang/python", name: "Python", extensions: ["py"],
  semantics: { intOverflow: "bigint", division: "floor", truthiness: "python", null: "none", string: "utf8", async: "coroutine", memory: "gc" },
  lift(source) {
    const losses = new Losses();
    for (const m of source.matchAll(/\b(eval|exec)\s*\(/g))
      losses.t2(`python/${m[1]}`, "dynamic evaluation is native-only");
    const p = new Parser(lex(source, { python: true }), "python");
    p.onLoss = (tier, construct, detail) => losses.add(tier, construct, detail);
    p.keywords = { True: { kind: "bool", value: true }, False: { kind: "bool", value: false }, None: { kind: "null" } };
    p.opMap = { and: "&&", or: "||", "==": "==" };
    p.condExpr = true; p.bitwise = true; p.bitwiseHigh = true; p.sliceIndex = true;
    p.primaryHook = (pp) => pyPrimaryHook(pp, losses);
    const decls: Decl[] = [];
    const pendingDeco: Expr[] = [];
    const applyDeco = (name: string) => {
      for (const d of pendingDeco.reverse()) {
        decls.push({ kind: "fn", name: "_main", params: [], body: [
          { kind: "assign", target: { kind: "name", name }, op: "=",
            value: { kind: "call", callee: d, args: [{ kind: "name", name }] } }] });
        losses.t1("python/decorator", `decorator on ${name} lowered to ${name} = deco(${name})`);
      }
      pendingDeco.length = 0;
    };
    while (!p.eof()) {
      p.skipNewlines();
      if (p.eof()) break;
      const t = p.peek();
      if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
      if (p.is("@")) {
        p.next();
        pendingDeco.push(p.parseExpr());
        p.skipNewlines();
        continue;
      }
      if (p.is("import")) {
        p.next();
        do {
          let source = p.ident();
          while (p.match(".")) source += "." + p.ident();
          let alias: string | undefined;
          if (p.match("as")) alias = p.ident();
          decls.push({ kind: "import", source, alias });
        } while (p.match(","));
        p.skipNewlines();
      } else if (p.is("from")) {
        p.next();
        let source = "";
        while (p.is(".")) { source += "."; p.next(); }
        if (p.peek().kind === "ident") {
          source += p.ident();
          while (p.match(".")) source += "." + p.ident();
        }
        p.expect("import");
        const names: string[] = [];
        const aliases: Record<string, string> = {};
        const paren = p.match("(");
        do {
          if (p.match("*")) { names.push("*"); continue; }
          const n = p.ident(); names.push(n);
          if (p.match("as")) aliases[n] = p.ident();
        } while (p.match(",") && !p.is(")"));
        if (paren) p.expect(")");
        p.skipNewlines();
        decls.push({ kind: "import", source, names,
          aliases: Object.keys(aliases).length ? aliases : undefined });
      } else if (p.is("type") && p.peek(1).kind === "ident" && p.peek(2).value === "=") {
        p.next(); const name = p.ident(); p.expect("=");
        const type = parsePyType(p, losses);
        p.skipNewlines();
        decls.push({ kind: "alias", name, type });
      } else if (p.is("def") || (p.is("async") && p.peek(1).value === "def")) {
        const isAsync = p.match("async"); p.expect("def");
        const name = p.ident();
        const typeParams = parsePyTypeParams(p);
        const params = parsePyParams(p, losses);
        const ret = p.match("->") ? parsePyType(p, losses) : undefined;
        decls.push({ kind: "fn", name, params, ret, body: suite(p, losses), async: isAsync, exported: true, typeParams });
        applyDeco(name);
      } else if (p.is("class")) {
        const cls = parsePyClass(p, losses);
        decls.push(...cls);
        if (cls[0] && "name" in cls[0]) applyDeco(cls[0].name);
      } else if (p.peek().kind === "ident" && p.peek(1).value === "=" && /^[A-Z_]+$/.test(p.peek().value)) {
        const name = p.ident(); p.expect("="); const value = p.parseExpr(); p.skipNewlines();
        decls.push({ kind: "const", name, value, exported: true });
      } else {
        const stmts = parseStmt(p, losses);
        if (stmts.length) {
          const prev = decls[decls.length - 1];
          if (prev?.kind === "fn" && prev.name === "_main") prev.body.push(...stmts);
          else decls.push({ kind: "fn", name: "_main", params: [], body: stmts });
        }
      }
    }
    const joined = mapExprs({ decls }, (e) =>
      e.kind === "call" && e.callee.kind === "member" && e.callee.name === "join" &&
      (e.callee.object.kind === "string" || e.callee.object.kind === "interp") && e.args[0]
        ? { kind: "call", callee: { kind: "member", object: e.args[0], name: "join" }, args: [e.callee.object] }
        : undefined);
    const rewritten = mapExprs(joined, (e) => {
      if (e.kind !== "call" || e.callee.kind !== "member") return undefined;
      const m = e.callee.name, obj = e.callee.object;
      const member = (name: string, args: Expr[] = e.args): Expr =>
        ({ kind: "call", callee: { kind: "member", object: obj, name }, args });
      switch (m) {
        case "get": return member("getOrDefault"); // dict get; plain get is route/list get elsewhere
        case "find": return member("indexOf"); // str.find -1 semantics = indexOf
        case "index":
          losses.t1("python/index", ".index() raises when missing; lowered to indexOf (-1)");
          return member("indexOf");
        case "startswith": return member("startsWith");
        case "endswith": return member("endsWith");
        case "lstrip": case "rstrip":
          losses.t1("python/strip-side", `.${m}() lowered to trim (both sides)`);
          return member("trim", []);
        case "zfill": return member("padStart", [e.args[0]!, { kind: "string", value: "0" }]);
        default: return undefined;
      }
    });
    // Keyword arguments to a fn declared in this module bind to its
    // parameters positionally (exact); left as a trailing map they
    // silently became a dict argument in TS/Rust/Go/Java/Perl.
    // **kwargs fns and unknown callees (sorted/print/...) keep the map.
    const fnDecls = new Map(decls.filter((d) => d.kind === "fn")
      .map((d) => { const f = d as Extract<Decl, { kind: "fn" }>;
        return [f.name, f] as const; }));
    const bound = mapExprs(rewritten, (e) => {
      if (e.kind !== "call" || e.callee.kind !== "name") return undefined;
      const fn = fnDecls.get(e.callee.name);
      if (!fn || fn.params.some((pp) => pp.kwargs || pp.variadic))
        return undefined;
      const last = e.args[e.args.length - 1];
      if (!last || last.kind !== "map" || !last.entries.length ||
          !last.entries.every((en) => en.key.kind === "string"))
        return undefined;
      const kw = new Map(last.entries.map((en) =>
        [(en.key as { value: string }).value, en.value] as const));
      const pos = e.args.slice(0, -1);
      if (pos.length > fn.params.length) return undefined;
      if (![...kw.keys()].every((k) =>
        fn.params.slice(pos.length).some((pp) => pp.name === k)))
        return undefined;
      const args = [...pos];
      for (let i = pos.length; i < fn.params.length; i++) {
        const pp = fn.params[i]!;
        if (kw.has(pp.name)) args.push(kw.get(pp.name)!);
        else if (pp.default) args.push(pp.default);
        else return undefined; // missing required: leave for refusal paths
      }
      return { ...e, args };
    });
    return { module: canonicalizeMethods(bound,
      { sort: "sortNumeric", replace: "replaceAll", append: "appendVoid" }), losses };
  },
  emit(module0) {
    const losses = new Losses();
    pyMapVars = new Set();
    const scanMapVars = (v: unknown): void => {
      if (Array.isArray(v)) { v.forEach(scanMapVars); return; }
      if (!v || typeof v !== "object") return;
      const o = v as Record<string, unknown>;
      if ((o.kind === "let" || o.kind === "const") &&
          typeof o.name === "string") {
        const init = (o.init ?? o.value) as { kind?: string } | undefined;
        if (init?.kind === "map" || (o.type as { kind?: string })?.kind === "map")
          pyMapVars.add(o.name);
      }
      Object.values(o).forEach(scanMapVars);
    };
    scanMapVars(module0);
    const expanded = mapStmts(module0, (st) =>
      st.kind === "assign" && st.op === "%="
        ? { kind: "assign", target: st.target, op: "=",
            value: { kind: "binary", op: "%", left: st.target, right: st.value } }
        : st);
    const module = mapExprs(fixAppendStmts(expanded, "drop-assign"), (e) => {
      if (e.kind === "name" && e.name === "this") return { kind: "name", name: "self" };
      if (e.kind === "member" && e.name === "length")
        return { kind: "call", callee: { kind: "name", name: "len" }, args: [e.object] };
      if (e.kind === "call" && e.callee.kind === "member" && e.callee.name === "contains" && e.args[0])
        return { kind: "binary", op: "in", left: e.args[0], right: e.callee.object };
      if (e.kind === "call" && e.callee.kind === "member" && e.callee.name === "join" && e.args[0])
        return { kind: "call", callee: { kind: "member", object: e.args[0], name: "join" }, args: [e.callee.object] };
      return undefined;
    });
    const out: string[] = [];
    // A discarded top-level call to an async fn is a coroutine that is
    // never awaited (JS main(); -> Python main() prints nothing): run it
    // with asyncio.run, which is the JS fire-and-forget equivalent here.
    const asyncFns = new Set(module.decls
      .filter((d) => d.kind === "fn" && d.async)
      .map((d) => (d as Extract<Decl, { kind: "fn" }>).name));
    let needsAsyncio = false;
    const runTopLevel = (body: Stmt[]): Stmt[] => body.map((s) => {
      if (s.kind === "expr" && s.expr.kind === "call" &&
          s.expr.callee.kind === "name" && asyncFns.has(s.expr.callee.name)) {
        needsAsyncio = true;
        return { kind: "expr", expr: { kind: "call",
          callee: { kind: "member", object: { kind: "name", name: "asyncio" }, name: "run" },
          args: [s.expr] } };
      }
      return s;
    });
    const needsAny = JSON.stringify(module).includes('"any"');
    if (needsAny) out.push("from typing import Any, Optional");
    for (const d of module.decls) {
      switch (d.kind) {
        case "import":
          out.push(d.names?.length
            ? `from ${d.source.replace(/^\.\//, ".").replace(/\//g, ".")} import ${d.names.map((n) => d.aliases?.[n] ? `${n} as ${d.aliases[n]}` : n).join(", ")}`
            : `import ${d.source.replace(/^\.\//, "").replace(/\//g, ".")}${d.alias && d.alias !== d.source ? ` as ${d.alias}` : ""}`);
          break;
        case "fn": {
          if (d.name === "_main") { out.push(stmtsStr(runTopLevel(d.body), stmtOpts)); break; }
          const params = d.params.map((pp) => `${pp.kwargs ? "**" : pp.variadic ? "*" : ""}${pp.name}${pp.type ? `: ${pyType(pp.type)}` : ""}${pp.default ? ` = ${expr(pp.default)}` : ""}`).join(", ");
          const tp = d.typeParams?.length ? `[${d.typeParams.join(", ")}]` : "";
          out.push(`${d.async ? "async " : ""}def ${d.name}${tp}(${params})${d.ret ? ` -> ${pyType(d.ret)}` : ""}:\n${indent(stmtsStr(d.body, stmtOpts) || "pass")}`);
          break;
        }
        case "class": {
          const members: string[] = [
            ...d.fields.map((f) => `${f.name}${f.type ? `: ${pyType(f.type)}` : ""}${f.init ? ` = ${expr(f.init)}` : ""}`),
            ...d.methods.map((m) => {
              const params = [m.static ? "" : "self",
                ...m.params.map((pp) => `${pp.kwargs ? "**" : pp.variadic ? "*" : ""}${pp.name}${pp.type ? `: ${pyType(pp.type)}` : ""}${pp.default ? ` = ${expr(pp.default)}` : ""}`)]
                .filter(Boolean).join(", ");
              const tp = m.typeParams?.length ? `[${m.typeParams.join(", ")}]` : "";
              const name = m.isConstructor ? "__init__" : m.name;
              const deco = m.static ? "@staticmethod\n" : "";
              return `${deco}${m.async ? "async " : ""}def ${name}${tp}(${params})${m.ret && !m.isConstructor ? ` -> ${pyType(m.ret)}` : ""}:\n${indent(stmtsStr(m.body, stmtOpts) || "pass")}`;
            }),
          ];
          const bases = [d.extends, isInterfaceClass(d) ? "Protocol" : "",
            d.typeParams?.length ? `Generic[${d.typeParams.join(", ")}]` : ""].filter(Boolean);
          out.push(`class ${d.name}${bases.length ? `(${bases.join(", ")})` : ""}:\n${indent(members.join("\n\n") || "pass")}`);
          break;
        }
        case "struct": {
          // __init__ so struct-literal kwargs P(x=1) execute
          const params = d.fields.map((f) => `${f.name}${f.init ? `=${expr(f.init)}` : ""}`).join(", ");
          const assigns = d.fields.map((f) => `        self.${f.name} = ${f.name}`).join("\n");
          out.push(d.fields.length
            ? `class ${d.name}:\n${d.fields.map((f) => `    ${f.name}: ${pyType(f.type)}`).join("\n")}\n\n    def __init__(self, ${params}):\n${assigns}`
            : `class ${d.name}:\n    pass`);
          break;
        }
        case "enum":
          out.push(`class ${d.name}(Enum):\n${d.variants.map((v, i) => `    ${v} = ${i}`).join("\n")}`);
          break;
        case "const": out.push(`${d.name}${d.type ? `: ${pyType(d.type)}` : ""} = ${expr(d.value)}`); break;
        case "alias": out.push(`${d.name} = ${pyType(d.type)}`); break;
        case "comment": out.push(`# ${d.text}`); break;
        case "native": losses.t2(`native/${d.lang}`, "native block cannot emit as Python"); out.push(`# slop T2 native ${d.lang}: ${d.source}`); break;
      }
    }
    if (needsAsyncio && !module.decls.some((d) => d.kind === "import" && d.source === "asyncio"))
      out.unshift("import asyncio");
    let code = out.join("\n\n") + "\n";
    const imports: string[] = [];
    if (/\bmath\./.test(code) && !/^import math/m.test(code)) imports.push("import math");
    if (/\bjson\./.test(code) && !/^import json/m.test(code)) imports.push("import json");
    if (/\breduce\(/.test(code) && !/from functools import/.test(code))
      imports.push("from functools import reduce");
    if (/\(Enum\)/.test(code) && !/from enum import/.test(code))
      imports.push("from enum import Enum");
    if (/\(Protocol\)/.test(code) && !/from typing import.*Protocol/.test(code))
      imports.push("from typing import Protocol");
    if (imports.length) code = imports.join("\n") + "\n\n" + code;
    return { code, losses };
  },
});

import type {ViewDecl as Decl, ViewExpr as Expr, ViewMethod as Method, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { lex, Parser } from "../parse";
import { definePreset } from "../preset";
import { enumValueDecls, isInterfaceClass } from "./megacook-shared";
import { canonicalizeMethods, fixAppendStmts, exprStr, incdecAssign, indent, isSpread, isSpreadEntry, mapExprs, renameCalls, mapStmts, spreadArg, stmtsStr, switchToIf, type StmtOpts } from "../emit";

export function parseTsType(p: Parser, losses: Losses): Type {
  let t: Type;
  if (p.is("{")) { // object type in type position: fields not in Type IR
    let depth = 0;
    do { const v = p.next().value; if (v === "{") depth++; else if (v === "}") depth--; }
    while (depth > 0 && !p.eof());
    losses.t1("typescript/object-type", "object type lowered to map<string, any>; field types dropped");
    t = T.map(T.string, T.any);
  } else if (p.is("[")) { // tuple type -> array of first/any
    p.next(); const first = p.is("]") ? T.any : parseTsType(p, losses);
    while (p.match(",")) parseTsType(p, losses);
    p.expect("]");
    losses.t1("typescript/tuple-type", "tuple type lowered to array; arity/positions dropped");
    t = T.array(first);
  } else if (p.peek().kind === "string" || p.peek().kind === "number") {
    const lit = p.next();
    losses.t1("typescript/literal-type", `literal type ${lit.value} lowered to its base type`);
    t = lit.kind === "string" ? T.string : T.float;
  } else {
  const name = p.next().value;
  switch (name) {
    case "number": t = T.float; break;
    case "string": t = T.string; break;
    case "boolean": t = T.bool; break;
    case "void": t = T.void; break;
    case "any": case "unknown": t = T.any; losses.t1("typescript/any", `${name} has no exact equivalent in typed targets`); break;
    case "Array": p.expect("<"); t = T.array(parseTsType(p, losses)); p.expect(">"); break;
    case "Map": case "Record": {
      p.expect("<"); const k = parseTsType(p, losses); p.expect(","); const v = parseTsType(p, losses); p.expect(">");
      t = T.map(k, v); break;
    }
    case "Promise": p.expect("<"); t = T.named("Promise", [parseTsType(p, losses)]); p.expect(">"); break;
    default:
      if (p.match("<")) { const args = [parseTsType(p, losses)]; while (p.match(",")) args.push(parseTsType(p, losses)); p.expect(">"); t = T.named(name, args); }
      else t = T.named(name);
  }
  }
  while (p.match("[")) { p.expect("]"); t = T.array(t); }
  for (;;) {
    if (p.match("|")) { // union: null|undefined -> option, else any+T1
      if (p.is("null") || p.is("undefined")) { p.next(); if (t.kind !== "any") t = T.option(t); }
      else { parseTsType(p, losses); losses.t1("typescript/union", "union type lowered to any"); t = T.any; }
    } else if (p.match("&")) {
      parseTsType(p, losses);
      losses.t1("typescript/intersection", "intersection type lowered to first member");
    } else break;
  }
  return t;
}

export function tsType(t?: Type): string {
  if (!t) return "any";
  switch (t.kind) {
    case "int": case "float": return "number";
    case "bool": return "boolean"; case "string": return "string";
    case "void": return "void"; case "any": return "any";
    case "array": return `${tsType(t.of)}[]`;
    case "map": return `Map<${tsType(t.key)}, ${tsType(t.value)}>`;
    case "option": return `${tsType(t.of)} | null`;
    case "named": return t.args?.length ? `${t.name}<${t.args.map(tsType).join(", ")}>` : t.name;
    case "fn": return `(${t.params.map((p, i) => `a${i}: ${tsType(p)}`).join(", ")}) => ${tsType(t.ret)}`;
  }
}

/** Trailing keyword-argument maps (Python f(k=1) lifts to a trailing
 *  {k: 1} map arg): split positional args from the keyword map. */
function splitKwargs(args: Expr[]): { pos: Expr[]; kw: Map<string, Expr> } {
  const kw = new Map<string, Expr>();
  const pos = [...args];
  while (pos.length) {
    const last = pos[pos.length - 1]!;
    if (last.kind !== "map" || !last.entries.length ||
        !last.entries.every((en) => en.key.kind === "string" && !isSpreadEntry(en)))
      break;
    pos.pop();
    for (const en of last.entries)
      kw.set((en.key as Extract<Expr, { kind: "string" }>).value, en.value);
  }
  return { pos, kw };
}

/** Python sorted()/list.sort() comparator: JS default sort stringifies
 *  ([10, 9].sort() is [10, 9]), so always compare values; key= applies
 *  the key function, reverse= negates (stable, unlike sort().reverse()
 *  which flips equal elements). */
function sortComparator(kw: Map<string, Expr>): string {
  const key = kw.get("key");
  const keyOf = (v: string) => key && key.kind !== "null"
    ? expr({ kind: "call", callee: key, args: [{ kind: "name", name: v }] }) : v;
  const cmp = `(${keyOf("__a")} < ${keyOf("__b")} ? -1 : ${keyOf("__a")} > ${keyOf("__b")} ? 1 : 0)`;
  const rev = kw.get("reverse");
  if (!rev) return `(__a, __b) => ${cmp}`;
  if (rev.kind === "bool") return rev.value
    ? `(__a, __b) => -${cmp}` : `(__a, __b) => ${cmp}`;
  return `(__a, __b) => (${expr(rev)} ? -${cmp} : ${cmp})`;
}

// Names bound to map literals in the module being emitted (set by
// emit()): len()/in on them are dict operations, not .length/includes.
let tsMapVars = new Set<string>();
const isMapish = (e: Expr): boolean =>
  e.kind === "map" || (e.kind === "name" && tsMapVars.has(e.name));
const pyTruthy = (v: string): string =>
  `!(${v} === null || ${v} === undefined || ${v} === false || ${v} === 0 || ` +
  `${v} === "" || (Array.isArray(${v}) && ${v}.length === 0) || ` +
  `(typeof ${v} === "object" && Object.keys(${v}).length === 0))`;
const expr = (e: Expr): string => {
  if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "len" && e.args[0])
    return isMapish(e.args[0])
      ? `Object.keys(${expr(e.args[0])}).length`
      : `${expr(e.args[0])}.length`;
  if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "str" && e.args[0])
    return `String(${expr(e.args[0])})`;
  if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "slice" && e.args[0]) {
    const [obj, from, to, step] = e.args;
    if (step && step.kind !== "null") {
      // Exact Python slice indices (negative step, clamping, string
      // result): the old slice().filter() form returned [] for
      // xs[::-1] and crashed on strings.
      const part = (x?: Expr) => x && x.kind !== "null" ? expr(x) : "null";
      return `((__o, __a, __b, __s) => { if (__s === 0) throw new Error("slice step cannot be zero"); const __n = __o.length; let __i = __a === null ? (__s < 0 ? __n - 1 : 0) : __a < 0 ? Math.max(__n + __a, __s < 0 ? -1 : 0) : Math.min(__a, __s < 0 ? __n - 1 : __n); const __end = __b === null ? (__s < 0 ? -1 : __n) : __b < 0 ? Math.max(__n + __b, -1) : Math.min(__b, __n); const __r = []; for (; __s > 0 ? __i < __end : __i > __end; __i += __s) __r.push(__o[__i]); return typeof __o === "string" ? __r.join("") : __r; })(${expr(obj!)}, ${part(from)}, ${part(to)}, ${expr(step)})`;
    }
    const a = from && from.kind !== "null" ? expr(from) : "0";
    return `${expr(obj!)}.slice(${a}${to && to.kind !== "null" ? `, ${expr(to)}` : ""})`;
  }
  if (e.kind === "binary" && e.op === "instanceof" && e.right.kind === "name") {
    const t = e.right.name;
    if (t === "string" || t === "String") return `(typeof ${expr(e.left)} === "string")`;
    if (["int", "float", "Integer", "Double", "Number"].includes(t))
      return `(typeof ${expr(e.left)} === "number")`;
    if (t === "bool" || t === "Boolean") return `(typeof ${expr(e.left)} === "boolean")`;
    if (t === "array" || t === "Array") return `Array.isArray(${expr(e.left)})`;
  }
  if (e.kind === "index") {
    // Canonical index is Python-style: xs[-1] is the last element, but
    // JS xs[-1] is a "-1" property lookup (undefined). Rewrite negative
    // indices length-relative (valid as an assignment target too when
    // the object is a plain name/member/index; .at() otherwise).
    const idx = e.index;
    const negLit = idx.kind === "int" && idx.value < 0 ? -idx.value
      : idx.kind === "unary" && idx.op === "-" && idx.expr.kind === "int" && idx.expr.value > 0
        ? idx.expr.value : undefined;
    const simpleObj = ["name", "member", "index"].includes(e.object.kind);
    const o = expr(e.object);
    if (negLit !== undefined)
      return simpleObj ? `${o}[${o}.length - ${negLit}]` : `${o}.at(-${negLit})`;
    if (idx.kind === "unary" && idx.op === "-") {
      const ix = expr(idx);
      return simpleObj ? `${o}[(${ix}) < 0 ? ${o}.length + (${ix}) : (${ix})]` : `${o}.at(${ix})`;
    }
  }
  if (e.kind === "binary" && (e.op === "in" || e.op === "not in")) {
    const neg = e.op === "not in" ? "!" : "";
    if (isMapish(e.right))
      return `${neg}(${expr(e.left)} in ${expr(e.right)})`;
    if (["array", "string", "interp"].includes(e.right.kind))
      return `${neg}${expr(e.right)}.includes(${expr(e.left)})`;
    // unknown receiver: dict key / list element / substring by type
    return `${neg}((__l, __r) => Array.isArray(__r) || typeof __r === "string" ` +
      `? __r.includes(__l) : __r instanceof Set || __r instanceof Map ` +
      `? __r.has(__l) : __l in Object(__r))(${expr(e.left)}, ${expr(e.right)})`;
  }
  if (e.kind === "binary" && (e.op === "is" || e.op === "is not"))
    return `(${expr(e.left)} ${e.op === "is" ? "===" : "!=="} ${expr(e.right)})`;
  if (e.kind === "binary" && e.op === ":=")
    return `(${expr(e.left)} = ${expr(e.right)})`;
  if (e.kind === "call" && e.callee.kind === "name") {
    const a0 = e.args[0] ? expr(e.args[0]) : "";
    const { pos, kw } = splitKwargs(e.args);
    switch (e.callee.name) {
      case "__at": return `${a0}.at(${expr(e.args[1]!)})`;
      case "__get": return `${a0}[${expr(e.args[1]!)}]`;
      case "__has": return `(${expr(e.args[1]!)} in ${a0})`;
      case "__repeat":
        return `((__x, __n) => typeof __x === "string" ? __x.repeat(Math.max(0, __n)) : Array.from({ length: Math.max(0, __n) }, () => __x).flat())(${a0}, ${expr(e.args[1]!)})`;
      case "__append":
        return `[...${a0}${e.args.slice(1).map((a) =>
          `, ${isSpread(a) ? `...${expr(spreadArg(a))}` : expr(a)}`).join("")}]`;
      case "__arrayOf":
        return `Array.from({ length: ${a0} }, () => ${expr(e.args[1]!)})`;
      case "__truncDiv":
        return `((${expr(e.args[1]!)}) === 0 ? (() => { throw new Error("division by zero"); })() : Math.trunc((${a0}) / (${expr(e.args[1]!)})))`;
      case "__chars": return `[...${a0}]`;
      case "sorted": return `[...${expr(pos[0]!)}].sort(${sortComparator(kw)})`;
      case "reversed":
        return `(typeof ${a0} === "string" ? [...${a0}].reverse().join("") : [...${a0}].reverse())`;
      case "sum":
        return `${expr(pos[0]!)}.reduce((__a, __b) => __a + __b, ${pos[1] ? expr(pos[1]) : "0"})`;
      case "min": case "max": {
        const isMin = e.callee.name === "min";
        if (pos.length > 1 && !kw.size)
          return `Math.${e.callee.name}(${pos.map(expr).join(", ")})`;
        const key = kw.get("key");
        const keyOf = (v: string) => key && key.kind !== "null"
          ? expr({ kind: "call", callee: key, args: [{ kind: "name", name: v }] }) : v;
        const dflt = kw.get("default");
        return `${expr(pos[0]!)}.reduce((__best, __v) => __best === undefined || ${keyOf("__v")} ${isMin ? "<" : ">"} ${keyOf("__best")} ? __v : __best, ${dflt ? expr(dflt) : "undefined"})`;
      }
      case "abs": return `Math.abs(${a0})`;
      case "pow": return `Math.pow(${pos.map(expr).join(", ")})`;
      case "round": {
        // Python round() is banker's rounding (round(2.5) == 2);
        // Math.round is half-up. Exact form, with ndigits support.
        const nd = pos[1] ? expr(pos[1]) : "0";
        return `((__x, __n) => { const __f = 10 ** __n; const __y = __x * __f; const __fl = Math.floor(__y); const __d = __y - __fl; const __r = __d > 0.5 ? __fl + 1 : __d < 0.5 ? __fl : (__fl % 2 === 0 ? __fl : __fl + 1); return __r / __f; })(${a0}, ${nd})`;
      }
      case "int": {
        if (pos[1]) return `parseInt(${a0}, ${expr(pos[1])})`;
        // Python int("zz")/int("4.5")/int("") raise ValueError;
        // Math.trunc(Number(...)) silently yields NaN/4/0.
        if (pos[0] && ["int", "float", "bool"].includes(pos[0].kind) ||
            (pos[0]?.kind === "unary" && pos[0].expr.kind !== "string"))
          return `Math.trunc(Number(${a0}))`;
        return `((__x) => typeof __x === "string" ` +
          `? (/^\\s*[+-]?\\d+\\s*$/.test(__x) ? parseInt(__x, 10) ` +
          `: (() => { throw new Error("ValueError: invalid literal for int()"); })()) ` +
          `: Math.trunc(Number(__x)))(${a0})`;
      }
      case "float": return `Number(${a0})`;
      case "bool":
        // Python truthiness: [] / {} / "" / 0 / None / False are falsy
        return `!(${a0} === null || ${a0} === undefined || ${a0} === false || ${a0} === 0 || ${a0} === "" || (Array.isArray(${a0}) && ${a0}.length === 0) || (typeof ${a0} === "object" && Object.keys(${a0}).length === 0))`;
      case "repr":
        // Python repr: strings single-quoted, True/False/None spelled
        return `(typeof ${a0} === "string" ? "'" + ${a0}.replace(/\\\\/g, "\\\\\\\\").replace(/'/g, "\\\\'") + "'" : ${a0} === null || ${a0} === undefined ? "None" : ${a0} === true ? "True" : ${a0} === false ? "False" : String(${a0}))`;
      case "format": {
        // Python format spec subset: .Nf/.Ne/.N%/g, width + align.
        // Dynamic spec (f-string nested fields f"{x:>{w}.{p}f}") must
        // not silently drop to String(x): same subset at runtime.
        if (e.args[1] && e.args[1].kind !== "string")
          return `((__v, __s) => { const m = String(__s).match(/^(?:(.)?([<>=^]))?(\d+)?(?:\.(\d+))?([fFeEgG%])?$/); if (!m) return String(__v); const align = m[2], width = m[3], prec = m[4], kind = m[5]; let core; if (kind === "f" || kind === "F") core = Number(__v).toFixed(prec ?? 6); else if (kind === "e" || kind === "E") core = Number(__v).toExponential(prec ?? 6); else if (kind === "%") core = (Number(__v) * 100).toFixed(prec ?? 6) + "%"; else if (prec !== undefined) core = Number(__v).toPrecision(prec); else core = String(__v); return width ? core[align === "<" ? "padEnd" : "padStart"](Number(width), " ") : core; })(${a0}, ${expr(e.args[1])})`;
        const spec = e.args[1]?.kind === "string" ? e.args[1].value : "";
        const m = spec.match(/^(?:(.)?([<>=^]))?(\d+)?(?:\.(\d+))?([fFeEgG%])?$/);
        if (!m) return `String(${a0})`;
        const [, , align, width, prec, kind] = m;
        let core = a0;
        if (kind === "f" || kind === "F") core = `Number(${a0}).toFixed(${prec ?? 6})`;
        else if (kind === "e" || kind === "E") core = `Number(${a0}).toExponential(${prec ?? 6})`;
        else if (kind === "%") core = `(Number(${a0}) * 100).toFixed(${prec ?? 6}) + "%"`;
        else if (prec !== undefined) core = `Number(${a0}).toPrecision(${prec})`;
        else core = `String(${a0})`;
        if (!width) return core;
        const pad = align === "<" ? "padEnd" : "padStart";
        return `(${core}).${pad}(${width}, " ")`;
      }
      case "chr": return `String.fromCodePoint(${a0})`;
      case "ord": return `${a0}.codePointAt(0)`;
      case "enumerate": {
        const start = kw.get("start") ?? pos[1];
        return `${expr(pos[0]!)}.map((__v, __i) => [__i${start ? ` + ${expr(start)}` : ""}, __v])`;
      }
      case "zip":
        // truncates to the shortest input, any arity
        return `((...__zs) => Array.from({ length: Math.min(...__zs.map((__z) => __z.length)) }, (_, __i) => __zs.map((__z) => __z[__i])))(${pos.map(expr).join(", ")})`;
      case "range": {
        const from = pos.length > 1 ? expr(pos[0]!) : "0";
        const to = expr(pos[pos.length > 1 ? 1 : 0]!);
        const step = pos[2] ? expr(pos[2]) : "1";
        return `Array.from({ length: Math.max(0, Math.ceil(((${to}) - (${from})) / (${step}))) }, (_, __i) => (${from}) + __i * (${step}))`;
      }
      case "print": {
        if (!kw.size) break; // plain console.log via calls table
        const sep = kw.get("sep") ? expr(kw.get("sep")!) : `" "`;
        const joined = `[${pos.map(expr).join(", ")}].join(${sep})`;
        const end = kw.get("end");
        return end && !(end.kind === "string" && end.value === "\n")
          ? `process.stdout.write(${joined} + ${expr(end)})`
          : `console.log(${joined})`;
      }
      case "list": return e.args[0] ? `[...${a0}]` : "[]";
      case "dict": return e.args[0] ? `Object.fromEntries(${a0})` : "{}";
      case "set": return e.args[0] ? `[...new Set(${a0})]` : "[]";
      case "any": return `[...${a0}].some((__x) => ${pyTruthy("__x")})`;
      case "all": return `[...${a0}].every((__x) => ${pyTruthy("__x")})`;
      case "divmod":
        return `((__a, __b) => { if (__b === 0) throw new Error("ZeroDivisionError"); ` +
          `const __r = ((__a % __b) + __b) % __b; ` +
          `return [Math.floor((__a - __r) / __b), __r]; })(${a0}, ${expr(pos[1]!)})`;
      case "isinstance": {
        const t = pos[1]?.kind === "name" ? pos[1].name : "";
        const check: Record<string, string> = {
          int: `(typeof ${a0} === "number" && Number.isInteger(${a0}))`,
          float: `(typeof ${a0} === "number")`,
          str: `(typeof ${a0} === "string")`,
          bool: `(typeof ${a0} === "boolean")`,
          list: `Array.isArray(${a0})`,
          tuple: `Array.isArray(${a0})`,
          dict: `(typeof ${a0} === "object" && ${a0} !== null && !Array.isArray(${a0}))`,
          set: `(${a0} instanceof Set || Array.isArray(${a0}))`,
        };
        return check[t] ?? `(${a0} instanceof ${t || expr(pos[1]!)})`;
      }
      case "input": return `prompt(${a0})`;
    }
  }
  if (e.kind === "call" && e.callee.kind === "member") {
    const obj = expr(e.callee.object);
    const args = e.args.map(expr);
    switch (e.callee.name) {
      case "sortNumeric": {
        const { kw } = splitKwargs(e.args);
        return `(${obj}.sort(${sortComparator(kw)}), null)`;
      }
      case "appendVoid": return `(${obj}.push(${args.join(", ")}), null)`;
      case "pop":
        // Python list.pop(i) / dict.pop(k): JS pop() ignores its arg
        // and always removes the last element.
        return args.length
          ? `(Array.isArray(${obj}) ? ${obj}.splice(${args[0]} < 0 ? ${obj}.length + ${args[0]} : ${args[0]}, 1)[0] : ((__v) => { delete ${obj}[${args[0]}]; return __v; })(${obj}[${args[0]}]))`
          : `${obj}.pop()`;
      case "length": return args.length ? `${obj}.length` : `${obj}.length`;
      case "equals": return `(${obj} === ${args[0]})`;
      case "getOrDefault":
        // present-but-null value must win over the default (dict.get)
        return args[1] !== undefined
          ? `(${args[0]} in ${obj} ? ${obj}[${args[0]}] : ${args[1]})`
          : `${obj}[${args[0]}]`;
      case "keys": return `Object.keys(${obj})`;
      case "values": return `Object.values(${obj})`;
      case "items": case "entries": return `Object.entries(${obj})`;
      case "title": return `${obj}.toLowerCase().split(" ").map((__w) => __w.charAt(0).toUpperCase() + __w.slice(1)).join(" ")`;
      case "capitalize": return `(${obj}.charAt(0).toUpperCase() + ${obj}.slice(1).toLowerCase())`;
      case "insert": return `${obj}.splice(${args[0]}, 0, ${args[1]})`;
      case "remove": return `${obj}.splice(${obj}.indexOf(${args[0]}), 1)`;
      case "extend": return `${obj}.push(...${args[0]})`;
      case "update": return `Object.assign(${obj}, ${args[0]})`;
      case "clear": return `(${obj}.length = 0)`;
      case "count": return `${obj}.filter((__x) => __x === ${args[0]}).length`;
      case "split": case "rsplit": {
        const rsplit = e.callee.name === "rsplit";
        if (!args.length)
          return `(${obj}.trim() === "" ? [] : ${obj}.trim().split(/\s+/))`;
        if (args.length === 1) return `${obj}.split(${args[0]})`;
        // Python maxsplit keeps the remainder in the last piece;
        // JS split(sep, limit) truncates it away.
        return `((__s, __sep, __n) => { if (__n < 0) return __s.split(__sep); ` +
          `const __p = __s.split(__sep); if (__p.length <= __n + 1) return __p; ` +
          (rsplit
            ? `return [__p.slice(0, __p.length - __n).join(__sep), ...__p.slice(__p.length - __n)]; `
            : `return [...__p.slice(0, __n), __p.slice(__n).join(__sep)]; `) +
          `})(${obj}, ${args[0]}, ${args[1]})`;
      }
      case "mapEntries": // dict comprehension canonical form
        return `Object.fromEntries(${obj}.map(${args[0]}))`;
    }
  }
  return exprStr(e, {
    recurse: expr,
  op: {}, calls: { print: "console.log" },
  binary: (e, self) => e.op === "//"
    // floor division (Python semantics): JS / is float and x/0 is
    // Infinity, so floor it and raise on zero like the source does
    ? `((${self(e.right)}) === 0 ? (() => { throw new Error("ZeroDivisionError"); })() : Math.floor((${self(e.left)}) / (${self(e.right)})))`
    : e.op === "mod"
    // floored modulo: JS % is the truncating remainder (-7 % 3 = -1,
    // Python -7 % 3 = 2); correct the sign, raise on zero
    ? `((${self(e.right)}) === 0 ? (() => { throw new Error("ZeroDivisionError"); })() : (((${self(e.left)}) % (${self(e.right)})) + (${self(e.right)})) % (${self(e.right)}))`
    : e.op === ">>>" ? `(${self(e.left)} >>> ${self(e.right)})`
    : e.op === "in" ? `${self(e.right)}.includes(${self(e.left)})` : undefined,
  methods: { upper: "toUpperCase", lower: "toLowerCase", append: "push", contains: "includes" },
  typeStr: tsType,
  nullLit: "null", trueLit: "true", falseLit: "false",
  interp: (parts, self) => "`" + parts.map((p) => typeof p === "string" ? p : "${" + self(p) + "}").join("") + "`",
  mapLit: (es, self) => es.length
    ? `{ ${es.map((en) => isSpreadEntry(en) ? `...${self(en.value)}`
        : `${en.key.kind === "string" && /^[A-Za-z_$][\w$]*$/.test(en.key.value) ? en.key.value : `[${self(en.key)}]`}: ${self(en.value)}`).join(", ")} }`
    : "{}",
  lambda: (e, self) => {
    const { text, prelude } = tsParams(e.params);
    if (prelude.length) {
      const body = Array.isArray(e.body) ? stmtsStr(e.body, stmtOpts)
        : `return ${self(e.body)};`;
      return `(${text}) => {\n${indent([...prelude, body].join("\n"))}\n}`;
    }
    return `(${e.params.map((p) => p.kwargs ? `${p.name} = {}` : `${p.variadic ? "..." : ""}${p.name}${p.default ? ` = ${self(p.default)}` : ""}`).join(", ")}) => ${Array.isArray(e.body) ? "{\n" + indent(stmtsStr(e.body, stmtOpts)) + "\n}" : self(e.body)}`;
  },
  });
};

/** Parameter list + body prelude. Python **kwargs is a trailing map
 *  parameter; *args + **kwargs together cannot both be rest params
 *  (the old emit produced invalid `...args, ...kwargs`), so they
 *  share one rest array and the prelude splits the trailing map. */
function tsParams(params: Param[]): { text: string; prelude: string[] } {
  const kw = params.find((pp) => pp.kwargs);
  const variadic = params.find((pp) => pp.variadic && !pp.kwargs);
  const render = (pp: Param) => pp.kwargs && !variadic
    ? `${pp.name}: Record<string, any> = {}`
    : `${pp.variadic ? "..." : ""}${pp.name}${pp.optional ? "?" : ""}: ${tsType(pp.type)}${pp.default ? ` = ${expr(pp.default)}` : ""}`;
  if (kw && variadic) {
    const rest = params.filter((pp) => pp !== kw && pp !== variadic).map(render);
    return {
      text: [...rest, "...__args: any[]"].join(", "),
      prelude: [
        `const ${kw.name}: Record<string, any> = __args.length && typeof __args[__args.length - 1] === "object" && __args[__args.length - 1] !== null && !Array.isArray(__args[__args.length - 1]) ? __args.pop() : {};`,
        `const ${variadic.name}: any[] = __args;`,
      ],
    };
  }
  return { text: params.map(render).join(", "), prelude: [] };
}

const stmtOpts: StmtOpts = {
  expr, type: tsType, semi: ";",
  letDecl: (s) => `${s.mutable ? "let" : "const"} ${s.name}${s.type ? `: ${tsType(s.type)}` : ""}${s.init ? ` = ${expr(s.init)}` : ""};`,
  ifStmt: (c, t, e) => `if (${c}) {\n${indent(t)}\n}${e ? ` else {\n${indent(e)}\n}` : ""}`,
  whileStmt: (c, b) => `while (${c}) {\n${indent(b)}\n}`,
  forRange: (s, b) => `for (let ${s.name} = ${expr(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to)}; ${s.name}++) {\n${indent(b)}\n}`,
  forEach: (s, b) => s.keyName
    ? s.keyKind === "index"
      ? `for (const [${s.keyName}, ${s.name}] of ${expr(s.iter)}.entries()) {\n${indent(b)}\n}`
      : `for (const [${s.keyName}, ${s.name}] of Object.entries(${expr(s.iter)})) {\n${indent(b)}\n}`
    : s.keyKind === "key"
      ? `for (const ${s.name} in ${expr(s.iter)}) {\n${indent(b)}\n}`
      : `for (const ${s.name} of ${expr(s.iter)}) {\n${indent(b)}\n}`,
  comment: (t) => `// ${t}`,
};

function parseParams(p: Parser, losses: Losses): Param[] {
  p.expect("(");
  const params: Param[] = [];
  if (!p.is(")")) do {
    const variadic = p.match("...");
    const name = p.ident();
    const optional = p.match("?");
    const type = p.match(":") ? parseTsType(p, losses) : undefined;
    const def = p.match("=") ? p.parseExpr() : undefined;
    params.push({ name, type, default: def, optional, variadic });
  } while (p.match(","));
  p.expect(")");
  return params;
}

/** <T, U extends X> -> ["T","U"] (bounds dropped, T1). */
export function parseTypeParams(p: Parser, losses: Losses): string[] | undefined {
  if (!p.is("<")) return undefined;
  p.next();
  const out: string[] = [];
  if (!p.is(">")) do {
    out.push(p.ident());
    if (p.match("extends") || p.match("=")) {
      parseTsType(p, losses);
      losses.t1("typescript/generic-bound", "generic bound/default dropped; type parameter kept");
    }
  } while (p.match(","));
  // nested >> lexes as one token in bounds; plain case ends with >
  if (!p.match(">")) { if (p.peek().value === ">>") p.next(); else p.expect(">"); }
  return out;
}

function parseBlock(p: Parser, losses: Losses): Stmt[] {
  p.expect("{");
  const body: Stmt[] = [];
  while (!p.is("}") && !p.eof()) body.push(...asStmts(parseStmt(p, losses)));
  p.expect("}");
  return body;
}

export const asStmts = (s: Stmt | Stmt[] | null): Stmt[] =>
  s === null ? [] : Array.isArray(s) ? s : [s];
const one = (p: Parser, losses: Losses): Stmt[] => asStmts(parseStmt(p, losses));

let tempSeq = 0;
type Bind = { name: string; access: (src: Expr) => Expr; def?: Expr };

/** Destructure pattern at the cursor ({...} or [...]) -> binds against a
 * source expr. Rest starts AT its position ([x, ...tail] -> slice from
 * 1, not 2); object rest is the canonical __rest(src, ...siblingKeys)
 * so named keys are excluded, not copied. */
function parsePattern(p: Parser, losses: Losses): Bind[] {
  const isObj = p.is("{");
  p.next();
  const binds: Bind[] = [];
  const keys: string[] = []; // sibling keys, complete before access() runs
  let idx = 0;
  const nestedBinds = (access: (src: Expr) => Expr) => {
    const nested = parsePattern(p, losses);
    const def = p.match("=") ? p.parseExpr() : undefined;
    if (def) { // default applies to the whole nested source, once
      const tmp = `__d${tempSeq++}`;
      binds.push({ name: tmp, def, access });
      for (const nb of nested)
        binds.push({ name: nb.name, def: nb.def,
          access: () => nb.access({ kind: "name", name: tmp }) });
    } else {
      for (const nb of nested)
        binds.push({ name: nb.name, def: nb.def,
          access: (src) => nb.access(access(src)) });
    }
  };
  while (!p.is(isObj ? "}" : "]") && !p.eof()) {
    if (p.match(",")) { idx++; continue; } // array hole
    if (p.match("...")) {
      const name = p.ident();
      const at = idx;
      binds.push({ name, access: (src) => isObj
        ? { kind: "call", callee: { kind: "name", name: "__rest" },
            args: [src, ...keys.map((k): Expr => ({ kind: "string", value: k }))] }
        : { kind: "call", callee: { kind: "name", name: "slice" },
            args: [src, { kind: "int", value: at }, { kind: "null" }] } });
      // rest consumes no further slot: idx is its start, not start + 1
    } else if (isObj) {
      const key = p.next().value;
      keys.push(key);
      // index access: IR object literals are maps, so tmp["a"] executes in
      // Python/dict targets where tmp.a would not
      // __get: missing key is undefined in TS, KeyError via tmp["a"]
      // in Python/dict targets (main); nested binds compose over it
      const access = (src: Expr): Expr =>
        ({ kind: "call", callee: { kind: "name", name: "__get" },
           args: [src, { kind: "string", value: key }] });
      if (p.match(":")) {
        if (p.is("{") || p.is("[")) nestedBinds(access);
        else {
          const name = p.ident();
          const def = p.match("=") ? p.parseExpr() : undefined;
          if (def) losses.t1("typescript/destructure-default",
            "destructuring default exact in TS (undefined-only); other targets may conflate undefined/null");
          binds.push({ name, def, access });
        }
      } else {
        const def = p.match("=") ? p.parseExpr() : undefined;
        if (def) losses.t1("typescript/destructure-default",
          "destructuring default exact in TS (undefined-only); other targets may conflate undefined/null");
        binds.push({ name: key, def, access });
      }
      idx++;
    } else if (p.is("{") || p.is("[")) {
      const at = idx;
      nestedBinds((src) =>
        ({ kind: "index", object: src, index: { kind: "int", value: at } }));
      idx++;
    } else {
      const name = p.ident();
      const def = p.match("=") ? p.parseExpr() : undefined;
      if (def) losses.t1("typescript/destructure-default",
        "destructuring default exact in TS (undefined-only); other targets may conflate undefined/null");
      const at = idx;
      binds.push({ name, def, access: (tmp) => def
        // __get: out-of-range index is undefined in TS (default
        // applies), IndexError via tmp[i] in Python
        ? { kind: "call", callee: { kind: "name", name: "__get" },
            args: [tmp, { kind: "int", value: at }] }
        : { kind: "index", object: tmp, index: { kind: "int", value: at } } });
      idx++;
    }
    if (!p.match(",")) break;
  }
  p.expect(isObj ? "}" : "]");
  return binds;
}

/** Binds -> lets. A destructure default fires only on undefined, NOT on
 * null, so `access ?? def` is a mistranslation ({a = 1} = {a: null}
 * keeps null). Bind the access to a temp once, then typeof-guard it:
 * exact in TS, and in Python type(x).__name__ is never "undefined", so
 * a present null is likewise preserved. */
function bindStmts(binds: Bind[], src: Expr, mutable: boolean): Stmt[] {
  const out: Stmt[] = [];
  for (const b of binds) {
    const access = b.access(src);
    if (!b.def) { out.push({ kind: "let", name: b.name, mutable, init: access }); continue; }
    const tmp = `__d${tempSeq++}`;
    out.push({ kind: "let", name: tmp, mutable: false, init: access });
    out.push({ kind: "let", name: b.name, mutable, init: {
      kind: "ternary",
      cond: { kind: "binary", op: "==",
        left: { kind: "unary", op: "typeof", expr: { kind: "name", name: tmp } },
        right: { kind: "string", value: "undefined" } },
      then: b.def, else: { kind: "name", name: tmp } } });
  }
  return out;
}

/** const {a, b: c = 1, ...rest} = o / const [x, , y = 2] = xs -> temp + lets */
function parseDestructure(p: Parser, losses: Losses, mutable: boolean): Stmt[] {
  const binds = parsePattern(p, losses);
  if (p.match(":")) parseTsType(p, losses);
  p.expect("=");
  const init = p.parseExpr();
  p.match(";");
  const tmp = `__d${tempSeq++}`;
  return [{ kind: "let", name: tmp, mutable: false, init },
    ...bindStmts(binds, { kind: "name", name: tmp }, mutable)];
}

// Labelled break/continue: plain break/continue is exact only when
// the label is on the innermost enclosing loop (and no switch sits
// between); targeting an outer loop must refuse T2, never retarget.
let tsLoopDepth = 0;
let tsSwitchDepth = 0;
const tsLabels: { name: string; loop: number; sw: number }[] = [];
function loopBody(p: Parser, losses: Losses): Stmt[] {
  tsLoopDepth++;
  try { return p.is("{") ? parseBlock(p, losses) : one(p, losses); }
  finally { tsLoopDepth--; }
}

export function parseStmt(p: Parser, losses: Losses): Stmt | Stmt[] | null {
  p.skipSemis();
  const t = p.peek();
  if (t.kind === "comment") { p.next(); return { kind: "comment", text: t.value }; }
  if (t.value === "const" || t.value === "let" || t.value === "var") {
    p.next();
    if (p.is("{") || p.is("[")) return parseDestructure(p, losses, t.value !== "const");
    const name = p.ident();
    const type = p.match(":") ? parseTsType(p, losses) : undefined;
    const init = p.match("=") ? p.parseExpr() : undefined;
    // multiple declarators: let a = 1, b = 2
    if (p.match(",")) {
      const out: Stmt[] = [{ kind: "let", name, type, mutable: t.value !== "const", init }];
      do {
        if (p.is("{") || p.is("[")) { out.push(...parseDestructure(p, losses, t.value !== "const")); continue; }
        const n2 = p.ident();
        const t2 = p.match(":") ? parseTsType(p, losses) : undefined;
        const i2 = p.match("=") ? p.parseExpr() : undefined;
        out.push({ kind: "let", name: n2, type: t2, mutable: t.value !== "const", init: i2 });
      } while (p.match(","));
      p.match(";");
      return out;
    }
    p.match(";");
    return { kind: "let", name, type, mutable: t.value !== "const", init };
  }
  if (t.value === "switch") {
    p.next(); p.expect("(");
    tsSwitchDepth++;
    const subject = p.parseExpr(); p.expect(")"); p.expect("{");
    const cases: { values: Expr[] | null; body: Stmt[] }[] = [];
    while (!p.is("}") && !p.eof()) {
      if (p.match("case")) {
        const v = p.parseExpr(); p.expect(":");
        cases.push({ values: [v], body: [] });
      } else if (p.match("default")) {
        p.expect(":");
        cases.push({ values: null, body: [] });
      } else {
        const body = one(p, losses);
        if (cases.length) cases[cases.length - 1]!.body.push(...body);
        else losses.t1("typescript/switch", "statement before first case dropped");
      }
    }
    p.expect("}");
    tsSwitchDepth--;
    losses.t1("typescript/switch", "switch lowered to if/else chain (fallthrough duplicated)");
    return switchToIf(subject, cases, { fallthrough: true, losses, construct: "typescript/switch" });
  }
  if (t.value === "do") {
    p.next();
    const body = loopBody(p, losses);
    p.expect("while"); p.expect("(");
    const cond = p.parseExpr(); p.expect(")"); p.match(";");
    losses.t1("typescript/do-while", "do-while lowered to body + while; break/continue in first pass target the while");
    return [...body, { kind: "while", cond, body }];
  }
  if (t.value === "return") { p.next(); const v = p.is(";") || p.is("}") ? undefined : p.parseExpr(); p.match(";"); return { kind: "return", value: v }; }
  if (t.value === "if") {
    p.next(); p.expect("("); const cond = p.parseExpr(); p.expect(")");
    const then = p.is("{") ? parseBlock(p, losses) : one(p, losses);
    let els: Stmt[] | undefined;
    if (p.match("else")) els = p.is("{") ? parseBlock(p, losses) : one(p, losses);
    return { kind: "if", cond, then, else: els };
  }
  if (t.value === "while") {
    p.next(); p.expect("("); const cond = p.parseExpr(); p.expect(")");
    return { kind: "while", cond, body: loopBody(p, losses) };
  }
  if (t.value === "for") {
    p.next(); p.expect("(");
    const declKw = ["const", "let", "var"].includes(p.peek().value);
    if (declKw && (p.peek(2).value === "of" || p.peek(2).value === "in")) {
      p.next(); const name = p.ident();
      const kw = p.next().value;
      const iter = p.parseExpr(); p.expect(")");
      const body = loopBody(p, losses);
      return kw === "in"
        ? { kind: "forEach", name, keyKind: "key" as const, iter, body }
        : { kind: "forEach", name, iter, body };
    }
    if (declKw && (p.peek(1).value === "[" || p.peek(1).value === "{")) {
      // for (const [k, v] of entries) / for (const {a} of xs)
      p.next();
      const tmp = `__d${tempSeq++}`;
      const binds = parsePattern(p, losses);
      const pre = bindStmts(binds, { kind: "name", name: tmp }, false);
      p.expect("of");
      const iter = p.parseExpr(); p.expect(")");
      const body = loopBody(p, losses);
      return { kind: "forEach", name: tmp, iter, body: [...pre, ...body] };
    }
    const initStmts = asStmts(parseStmt(p, losses));
    const init = initStmts[0];
    if (initStmts.length > 1) losses.t1("typescript/for-init", "extra for-init statements dropped");
    const cond = p.is(";") ? undefined : p.parseExpr(); p.expect(";");
    let stepExpr = p.is(")") ? undefined : p.parseExpr();
    if (stepExpr && ["+=", "-=", "="].includes(p.peek().value)) {
      const op = p.next().value; const val = p.parseExpr();
      stepExpr = { kind: "binary", op: op === "=" ? "+=" : op, left: stepExpr, right: op === "=" ? val : val };
      if (op === "=") stepExpr = { kind: "binary", op: "=", left: (stepExpr as {left:Expr}).left, right: val } as Expr;
    }
    p.expect(")");
    const step: Stmt | undefined = stepExpr
      ? incdecAssign(stepExpr) ??
        (stepExpr.kind === "binary" && (stepExpr.op === "+=" || stepExpr.op === "-=")
        ? { kind: "assign", target: stepExpr.left, op: stepExpr.op, value: stepExpr.right }
        : stepExpr.kind === "binary" && stepExpr.op === "="
          ? { kind: "assign", target: stepExpr.left, op: "=", value: stepExpr.right }
          : { kind: "expr", expr: stepExpr }) : undefined;
    return { kind: "forC", init, cond, step, body: loopBody(p, losses) };
  }
  if (t.value === "break" || t.value === "continue") {
    p.next();
    if (p.peek().kind === "ident" && p.peek().span.line === t.span.line) {
      const name = p.next().value;
      const entry = [...tsLabels].reverse().find((l) => l.name === name);
      const exact = entry !== undefined && tsSwitchDepth === entry.sw &&
        tsLoopDepth <= entry.loop + 1;
      if (!exact)
        losses.t2("typescript/label", `${t.value} ${name}: labelled ${t.value} targets an outer loop; plain ${t.value} would hit the inner loop`);
    }
    p.match(";"); return { kind: t.value };
  }
  if (t.kind === "ident" && p.peek(1).value === ":" &&
      !["case", "default"].includes(t.value)) { // label: stmt
    p.next(); p.next();
    losses.t1("typescript/label", `label ${t.value} dropped; break/continue to it lowered to plain break/continue`);
    tsLabels.push({ name: t.value, loop: tsLoopDepth, sw: tsSwitchDepth });
    try { return parseStmt(p, losses); }
    finally { tsLabels.pop(); }
  }
  if (t.value === "throw") { p.next(); const v = p.parseExpr(); p.match(";"); return { kind: "throw", value: v }; }
  if (t.value === "try") {
    p.next();
    const body = parseBlock(p, losses);
    let catchName: string | undefined, catchBody: Stmt[] | undefined, finallyBody: Stmt[] | undefined;
    if (p.match("catch")) {
      if (p.match("(")) {
        catchName = p.ident();
        if (p.match(":")) parseTsType(p, losses);
        p.expect(")");
      }
      catchBody = parseBlock(p, losses);
    }
    if (p.match("finally")) finallyBody = parseBlock(p, losses);
    return { kind: "try", body, catchName, catchBody, finallyBody };
  }
  const e = p.parseExpr();
  const AUG = ["=", "+=", "-=", "*=", "/=", "%=", "**=", "&=", "|=", "^=", "<<=", ">>="];
  if (AUG.includes(p.peek().value)) {
    const op = p.next().value; const value = p.parseExpr(); p.match(";");
    return { kind: "assign", target: e, op, value };
  }
  if (["&&=", "||=", "??="].includes(p.peek().value)) {
    const op = p.next().value.slice(0, 2); const value = p.parseExpr(); p.match(";");
    return { kind: "assign", target: e, op: "=",
      value: { kind: "binary", op, left: e, right: value } };
  }
  p.match(";");
  if (e.kind === "binary" && (e.op === "+=" || e.op === "-="))
    return { kind: "assign", target: e.left, op: e.op, value: e.right };
  return incdecAssign(e) ?? { kind: "expr", expr: e };
}

/** class Name<T> extends Base { fields; constructor(..){} methods } */
function parseClass(p: Parser, losses: Losses, exported: boolean): Decl {
  p.expect("class");
  const name = p.ident();
  const typeParams = parseTypeParams(p, losses);
  let ext: string | undefined;
  if (p.match("extends")) { ext = p.ident(); parseTypeParams(p, losses); while (p.match(".")) ext = p.ident(); }
  if (p.match("implements")) {
    losses.t1("typescript/implements", "implements clause dropped; interface conformance not in IR");
    while (!p.is("{") && !p.eof()) p.next();
  }
  p.expect("{");
  const fields: { name: string; type?: Type; init?: Expr }[] = [];
  const methods: Method[] = [];
  while (!p.is("}") && !p.eof()) {
    p.skipSemis(); if (p.is("}")) break;
    if (p.peek().kind === "comment") { p.next(); continue; }
    let isStatic = false, isAsync = false;
    for (;;) {
      if (["public", "private", "protected", "readonly", "abstract", "override", "declare",
           "let", "var", "func", "function", "fun", "final", "open", "internal"].includes(p.peek().value)) p.next();
      else if (p.is("static")) { p.next(); isStatic = true; }
      else if (p.is("async")) { p.next(); isAsync = true; }
      else if ((p.is("get") || p.is("set")) && p.peek(1).value !== "(") { losses.t1("typescript/accessor", `${p.next().value} accessor lowered to plain method`); }
      else break;
    }
    if (p.is("}")) break;
    if (isStatic && p.is("{")) { // static initialization block
      losses.t1("typescript/static-block", "static block lowered to static method __static_init; run timing differs");
      methods.push({ name: "__static_init", params: [], body: parseBlock(p, losses), static: true });
      continue;
    }
    if (p.match("*")) losses.t1("typescript/generator", "generator method lowered to plain method; yield lowered to yield() call");
    const rawName = p.ident();
    const mname = rawName === "init" ? "constructor" : rawName;
    const mTypeParams = parseTypeParams(p, losses);
    if (p.is("(")) {
      // constructor param properties: constructor(private x: number)
      const params = parseParams(p, losses);
      const ret = p.match(":") ? parseTsType(p, losses) : undefined;
      const body = p.is("{") ? parseBlock(p, losses) : (p.match(";"), [] as Stmt[]);
      methods.push({ name: mname, params, ret, body, async: isAsync, static: isStatic,
        isConstructor: mname === "constructor", typeParams: mTypeParams });
    } else {
      p.match("?"); p.match("!");
      const type = p.match(":") ? parseTsType(p, losses) : undefined;
      const init = p.match("=") ? p.parseExpr() : undefined;
      p.match(";");
      fields.push({ name: mname, type, init });
    }
  }
  p.expect("}");
  return { kind: "class", name, fields, methods, extends: ext, typeParams, exported };
}

const unwrapPromise = (t?: Type): Type | undefined =>
  t?.kind === "named" && t.name === "Promise" && t.args?.[0] ? t.args[0] : t;

export const typescript = definePreset({
  schema: "slop.preset/1", id: "lang/typescript", name: "TypeScript", extensions: ["ts", "tsx", "mts"],
  semantics: { intOverflow: "float53", division: "float", truthiness: "c-like", null: "null", string: "utf16", async: "promise", memory: "gc" },
  lift(source) {
    const losses = new Losses();
    // #private names -> _private (string/comment aware); privacy is T1.
    {
      let out = "", i = 0, quote: string | null = null, replaced = false;
      while (i < source.length) {
        const c = source[i]!;
        if (quote) {
          out += c;
          if (c === "\\" && i + 1 < source.length) { out += source[i + 1]; i += 2; continue; }
          if (c === quote) quote = null;
          i++; continue;
        }
        if (c === '"' || c === "'" || c === "`") { quote = c; out += c; i++; continue; }
        if (c === "/" && source[i + 1] === "/") {
          while (i < source.length && source[i] !== "\n") out += source[i++];
          continue;
        }
        if (c === "#" && /[A-Za-z_$]/.test(source[i + 1] ?? "")) {
          out += "_"; i++; replaced = true; continue;
        }
        out += c; i++;
      }
      if (replaced) losses.t1("typescript/private-name", "#private name lowered to _private; hard privacy not in IR");
      source = out;
    }
    const p = new Parser(lex(source), "typescript");
    p.onLoss = (tier, construct, detail) => losses.add(tier, construct, detail);
    p.keywords = { true: { kind: "bool", value: true }, false: { kind: "bool", value: false }, null: { kind: "null" }, undefined: { kind: "null" } };
    p.opMap = { "===": "==", "!==": "!=" };
    p.ternary = true; p.coalesce = true; p.bitwise = true; p.spread = true;
    p.primaryHook = (pp) => {
      if (pp.is("yield")) {
        pp.next();
        const from = pp.match("*");
        losses.t1(from ? "typescript/yield-from" : "typescript/yield",
          "yield lowered to yield() call; generator semantics not in IR");
        const arg = pp.is(";") || pp.is(")") || pp.is("}") || pp.is(",")
          ? { kind: "null" } as Expr : pp.parseExpr();
        return { kind: "call", callee: { kind: "name", name: "yield" }, args: [arg] };
      }
      if (pp.is("typeof") || pp.is("void") || pp.is("delete")) {
        const op = pp.next().value;
        return { kind: "unary", op, expr: pp.parseUnary() };
      }
      if (pp.is("(")) { // arrow fn lookahead: (a, b) => ...
        const save = pp.pos;
        try {
          const params = parseParams(pp, losses);
          const ret = pp.match(":") ? parseTsType(pp, losses) : undefined;
          if (pp.match("=>")) {
            const body = pp.is("{") ? parseBlock(pp, losses) : pp.parseExpr();
            return { kind: "lambda", params, ret, body };
          }
        } catch { /* not lambda */ }
        pp.pos = save;
      }
      if (pp.is("async") && pp.peek(1).value === "(") {
        const save = pp.pos;
        try {
          pp.next();
          const params = parseParams(pp, losses);
          const ret = pp.match(":") ? parseTsType(pp, losses) : undefined;
          if (pp.match("=>"))
            return { kind: "lambda", params, ret: unwrapPromise(ret),
              body: pp.is("{") ? parseBlock(pp, losses) : pp.parseExpr() };
        } catch { /* not async arrow */ }
        pp.pos = save;
      }
      // generic call / isConstructor: id<T>(x), new Map<K, V>() handled via
      // new -> parsePostfix -> this hook on the callee name
      if (pp.peek().kind === "ident" && pp.peek(1).value === "<") {
        const save = pp.pos;
        try {
          const name = pp.ident();
          pp.expect("<");
          const typeArgs = [parseTsType(pp, losses)];
          while (pp.match(",")) typeArgs.push(parseTsType(pp, losses));
          if (!pp.match(">")) throw new Error("not generic call");
          if (!pp.is("(")) throw new Error("not generic call");
          pp.next();
          const args: Expr[] = [];
          if (!pp.is(")")) do { args.push(pp.parseExpr()); } while (pp.match(","));
          pp.expect(")");
          return { kind: "call", callee: { kind: "name", name }, args, typeArgs };
        } catch { pp.pos = save; }
      }
      // labeled argument: Point(x: 1) -> map entry (call-arg position only)
      if (pp.peek().kind === "ident" && pp.peek(1).value === ":" &&
          ["(", ","].includes(pp.toks[pp.pos - 1]?.value ?? "")) {
        const key = pp.next().value; pp.expect(":");
        return { kind: "map", entries: [{ key: { kind: "string", value: key }, value: pp.parseExpr() }] };
      }
      if (pp.peek().kind === "ident" && pp.peek(1).value === "=>") {
        const name = pp.next().value; pp.next();
        return { kind: "lambda", params: [{ name }], body: pp.is("{") ? parseBlock(pp, losses) : pp.parseExpr() };
      }
      return null;
    };
    const decls: Decl[] = [];
    while (!p.eof()) {
      p.skipSemis();
      if (p.eof()) break;
      const t = p.peek();
      if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
      const exported = p.match("export");
      p.match("default");
      if (p.is("import")) {
        p.next();
        p.match("type");
        let names: string[] | undefined; let alias: string | undefined;
        let namespace = false; const aliases: Record<string, string> = {};
        const named = () => {
          names = [];
          do {
            p.match("type");
            const n = p.ident(); names.push(n);
            if (p.match("as")) aliases[n] = p.ident();
          } while (p.match(","));
          p.expect("}");
        };
        if (p.match("{")) named();
        else if (p.match("*")) { p.expect("as"); alias = p.ident(); namespace = true; }
        else if (p.peek().kind === "ident") {
          alias = p.ident();
          if (p.match(",")) {
            if (p.match("{")) named();
            else if (p.match("*")) { p.expect("as"); alias = p.ident(); namespace = true; }
          }
        }
        p.match("from");
        const src = p.next().value;
        p.match(";");
        decls.push({ kind: "import", source: src, names, alias, namespace,
          aliases: Object.keys(aliases).length ? aliases : undefined });
      } else if (p.is("class") || (p.is("abstract") && p.peek(1).value === "class")) {
        p.match("abstract");
        decls.push(parseClass(p, losses, exported));
      } else if (p.is("function") || (p.is("async") && p.peek(1).value === "function")) {
        const isAsync = p.match("async"); p.expect("function");
        if (p.match("*")) losses.t1("typescript/generator", "generator function lowered to plain function; yield lowered to yield() call");
        const name = p.ident();
        const typeParams = parseTypeParams(p, losses);
        const params = parseParams(p, losses);
        const ret0 = p.match(":") ? parseTsType(p, losses) : undefined;
        const ret = isAsync ? unwrapPromise(ret0) : ret0;
        decls.push({ kind: "fn", name, params, ret, body: parseBlock(p, losses), async: isAsync, exported, typeParams });
      } else if (p.is("interface") ||
          (p.is("type") && p.peek(1).kind === "ident" &&
           ["=", "<", "extends"].includes(p.peek(2).value))) {
        const isIface = p.is("interface");
        p.next(); const name = p.ident(); parseTypeParams(p, losses); p.match("=");
        if (!isIface && !p.is("{")) { // type ID = string | number / type Fn = ...
          const type = parseTsType(p, losses);
          p.match(";");
          decls.push({ kind: "alias", name, type });
          continue;
        }
        let ext: string | undefined;
        if (p.match("extends")) { ext = p.ident(); parseTypeParams(p, losses);
          while (p.match(",")) { p.ident(); parseTypeParams(p, losses);
            losses.t1("typescript/interface-extends", `interface ${name} additional base dropped`); } }
        p.expect("{"); const fields: { name: string; type?: Type }[] = [];
        const methods: Method[] = [];
        while (!p.is("}") && !p.eof()) {
          p.skipSemis(); if (p.is("}")) break;
          if (p.peek().kind === "comment") { p.next(); continue; }
          while (["public", "private", "protected", "readonly", "abstract"].includes(p.peek().value)) p.next();
          if (p.is("}")) break;
          const fname = p.ident(); p.match("?");
          if (p.is("(")) { // method signature: area(): number;
            const params = parseParams(p, losses);
            const ret = p.match(":") ? parseTsType(p, losses) : undefined;
            methods.push({ name: fname, params, ret, body: [] });
          } else {
            const ftype = p.match(":") ? parseTsType(p, losses) : undefined;
            fields.push({ name: fname, type: ftype });
          }
          p.skipSemis(); p.match(",");
        }
        p.expect("}"); p.match(";");
        // interface with methods -> interface-class (empty-body methods);
        // field-only interface / type alias stays a struct.
        if (isIface && methods.length)
          decls.push({ kind: "class", name, fields, methods, extends: ext, exported });
        else {
          if (methods.length)
            losses.t1("typescript/type-methods", `type ${name} method signatures kept as interface-class`);
          decls.push(methods.length
            ? { kind: "class", name, fields, methods, extends: ext, exported }
            : { kind: "struct", name, fields, exported });
        }
      } else if (p.is("enum") || (p.is("const") && p.peek(1).value === "enum")) {
        if (p.match("const"))
          losses.t1("typescript/const-enum", "const enum lowered to plain enum; use-site inlining not in IR");
        p.next(); const name = p.ident(); p.expect("{");
        const variants: { name: string; value?: Expr }[] = [];
        while (!p.is("}") && !p.eof()) {
          p.skipSemis(); if (p.is("}")) break;
          const vname = p.ident();
          const value = p.match("=") ? p.parseExpr() : undefined;
          variants.push({ name: vname, value }); p.match(",");
        }
        p.expect("}"); p.match(";");
        decls.push(...enumValueDecls(name, variants, "typescript", losses, exported));
      } else if (["const", "let", "var"].includes(p.peek().value)) {
        for (const s of asStmts(parseStmt(p, losses))) {
          if (s.kind === "let" && s.init && s.init.kind === "lambda")
            decls.push({ kind: "fn", name: s.name, params: s.init.params, ret: s.init.ret, body: Array.isArray(s.init.body) ? s.init.body : [{ kind: "return", value: s.init.body }], exported });
          else if (s.kind === "let" && s.init)
            decls.push({ kind: "const", name: s.name, type: s.type, value: s.init, exported });
          else if (s.kind === "let") decls.push({ kind: "const", name: s.name, type: s.type, value: { kind: "null" }, exported });
          else decls.push({ kind: "fn", name: "_main", params: [], body: [s] });
        }
      } else {
        const body = asStmts(parseStmt(p, losses));
        if (body.length) decls.push({ kind: "fn", name: "_main", params: [], body });
      }
    }
    // merge consecutive _main
    const merged: Decl[] = [];
    for (const d of decls) {
      const prev = merged[merged.length - 1];
      if (d.kind === "fn" && d.name === "_main" && prev?.kind === "fn" && prev.name === "_main") prev.body.push(...d.body);
      else merged.push(d);
    }
    const renamed = renameCalls<Module>({ decls: merged },
      { "console.log": "print", "console.error": "print" });
    // Object.keys/values/entries, Array.isArray -> canonical member calls
    const module = canonicalizeMethods(mapExprs(renamed, (e) => {
      if (e.kind !== "call" || e.callee.kind !== "member" || e.callee.object.kind !== "name" || !e.args[0])
        return undefined;
      const obj = e.callee.object.name, m = e.callee.name;
      if (obj === "Object" && ["keys", "values", "entries"].includes(m))
        return { kind: "call", callee: { kind: "member", object: e.args[0], name: m }, args: [] };
      if (obj === "Object" && m === "assign" && e.args[1])
        return { kind: "call", callee: { kind: "member", object: e.args[0], name: "update" }, args: [e.args[1]] };
      if (obj === "Array" && m === "isArray")
        return { kind: "call", callee: { kind: "name", name: "isArray" }, args: e.args };
      return undefined;
    }));
    return { module, losses };
  },
  emit(module0) {
    const losses = new Losses();
    tsMapVars = new Set();
    const scanMapVars = (v: unknown): void => {
      if (Array.isArray(v)) { v.forEach(scanMapVars); return; }
      if (!v || typeof v !== "object") return;
      const o = v as Record<string, unknown>;
      if ((o.kind === "let" || o.kind === "const") &&
          typeof o.name === "string") {
        const init = (o.init ?? o.value) as { kind?: string } | undefined;
        if (init?.kind === "map" || (o.type as { kind?: string })?.kind === "map")
          tsMapVars.add(o.name);
      }
      Object.values(o).forEach(scanMapVars);
    };
    scanMapVars(module0);
    const classNames = new Set(module0.decls
      .filter((d) => d.kind === "class").map((d) => d.name));
    const noFloorAssign = mapStmts(module0, (st) => {
      if (st.kind !== "assign") return st;
      // xs[-1] = v: .at() is not an lvalue; index from the end
      if (st.target.kind === "call" && st.target.callee.kind === "name" &&
          st.target.callee.name === "__at" && st.target.args[0] && st.target.args[1])
        return { ...st, target: { kind: "index", object: st.target.args[0],
          index: { kind: "binary", op: "+",
            left: { kind: "member", object: st.target.args[0], name: "length" },
            right: st.target.args[1] } } };
      return st.op === "//="
        ? { kind: "assign", target: st.target, op: "=",
            value: { kind: "binary", op: "//", left: st.target, right: st.value } }
        : st;
    });
    const module = mapExprs(fixAppendStmts(noFloorAssign, "drop-assign"), (e) => {
      if (e.kind === "call" && e.callee.kind === "name" && classNames.has(e.callee.name))
        return { kind: "new", callee: e.callee, args: e.args, typeArgs: e.typeArgs };
      if (e.kind === "binary" && e.op === "in" &&
          ["array", "string", "interp"].includes(e.right.kind))
        return { kind: "call", callee: { kind: "member", object: e.right, name: "contains" }, args: [e.left] };
      if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "len" &&
          e.args[0] && !isMapish(e.args[0]))
        return { kind: "member", object: e.args[0], name: "length" };
      if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "str" && e.args[0])
        return { kind: "call", callee: { kind: "name", name: "String" }, args: e.args };
      return undefined;
    });
    // Enum explicit values ride in IR as ordinal enum + following
    // Name_Variant consts (enumValueDecls). Fold that contiguous run
    // back into the enum declaration; emitting the bare enum would
    // silently renumber Red = 5 to 0. Non-constant values cannot be
    // TS enum initializers: keep the const and report T1.
    const folded = new Set<Decl>();
    const enumValues = new Map<Decl, Map<string, Expr>>();
    const foldable = (v: Expr): boolean =>
      ["int", "float", "string", "unary", "binary", "member", "name"].includes(v.kind);
    module.decls.forEach((d, i) => {
      if (d.kind !== "enum") return;
      const vals = new Map<string, Expr>();
      for (let j = i + 1; j < module.decls.length; j++) {
        const c = module.decls[j]!;
        if (c.kind !== "const") break;
        const variant = d.variants.find((v) => c.name === `${d.name}_${v}`);
        if (!variant) break;
        if (!foldable(c.value)) {
          losses.t1("typescript/enum-value",
            `enum ${d.name}.${variant} value is not a constant initializer; kept as ${c.name} const, variant is ordinal in the enum decl`);
          continue;
        }
        vals.set(variant, c.value);
        folded.add(c);
      }
      if (vals.size) enumValues.set(d, vals);
    });
    const out: string[] = [];
    for (const d of module.decls) {
      if (folded.has(d)) continue;
      switch (d.kind) {
        case "import": {
          const named = d.names?.length
            ? `{ ${d.names.map((n) => d.aliases?.[n] ? `${n} as ${d.aliases[n]}` : n).join(", ")} }` : "";
          const head = d.namespace ? `* as ${d.alias}`
            : [d.alias && !d.names?.length ? d.alias : d.alias && d.names?.length ? d.alias : "", named]
                .filter(Boolean).join(", ");
          const fallback = /^[./]/.test(d.source) ? ""
            : d.source.split(/[./]/).filter(Boolean).pop()!.replace(/[^A-Za-z0-9_$]/g, "_");
          out.push(head || fallback ? `import ${head || fallback} from ${JSON.stringify(d.source)};`
            : `import ${JSON.stringify(d.source)};`);
          break;
        }
        case "fn": {
          if (d.name === "_main") { out.push(stmtsStr(d.body, stmtOpts)); break; }
          const { text: params, prelude } = tsParams(d.params);
          const tp = d.typeParams?.length ? `<${d.typeParams.join(", ")}>` : "";
          const ret = d.ret ? (d.async && !(d.ret.kind === "named" && d.ret.name === "Promise")
            ? `Promise<${tsType(d.ret)}>` : tsType(d.ret)) : "";
          out.push(`${d.exported ? "export " : ""}${d.async ? "async " : ""}function ${d.name}${tp}(${params})${ret ? `: ${ret}` : ""} {\n${indent([...prelude, stmtsStr(d.body, stmtOpts)].filter(Boolean).join("\n"))}\n}`);
          break;
        }
        case "class": {
          if (isInterfaceClass(d)) {
            const members = [
              ...d.fields.map((f) => `  ${f.name}: ${tsType(f.type)};`),
              ...d.methods.map((m) => `  ${m.name}(${m.params.map((pp) => `${pp.name}: ${tsType(pp.type)}`).join(", ")}): ${tsType(m.ret)};`),
            ];
            out.push(`${d.exported ? "export " : ""}interface ${d.name}${d.extends ? ` extends ${d.extends}` : ""} {\n${members.join("\n")}\n}`);
            break;
          }
          const members: string[] = [
            ...d.fields.map((f) => `${f.name}: ${tsType(f.type)}${f.init ? ` = ${expr(f.init)}` : ""};`),
            ...d.methods.map((m) => {
              const { text: params, prelude } = tsParams(m.params);
              const tp = m.typeParams?.length ? `<${m.typeParams.join(", ")}>` : "";
              const ret = m.isConstructor ? "" : m.ret
                ? `: ${m.async && !(m.ret.kind === "named" && m.ret.name === "Promise") ? `Promise<${tsType(m.ret)}>` : tsType(m.ret)}` : "";
              return `${m.static ? "static " : ""}${m.async ? "async " : ""}${m.isConstructor ? "constructor" : m.name}${tp}(${params})${ret} {\n${indent([...prelude, stmtsStr(m.body, stmtOpts)].filter(Boolean).join("\n"))}\n}`;
            }),
          ];
          const tp = d.typeParams?.length ? `<${d.typeParams.join(", ")}>` : "";
          out.push(`${d.exported ? "export " : ""}class ${d.name}${tp}${d.extends ? ` extends ${d.extends}` : ""} {\n${indent(members.join("\n"))}\n}`);
          break;
        }
        case "struct":
          out.push(`export interface ${d.name} {\n${d.fields.map((f) => `  ${f.name}: ${tsType(f.type)};`).join("\n")}\n}`);
          break;
        case "enum": {
          const vals = enumValues.get(d);
          out.push(`export enum ${d.name} { ${d.variants
            .map((v) => vals?.has(v) ? `${v} = ${expr(vals.get(v)!)}` : v).join(", ")} }`);
          break;
        }
        case "const": out.push(`export const ${d.name}${d.type ? `: ${tsType(d.type)}` : ""} = ${expr(d.value)};`); break;
        case "alias": out.push(`export type ${d.name} = ${tsType(d.type)};`); break;
        case "comment": out.push(`// ${d.text}`); break;
        case "native": losses.t2(`native/${d.lang}`, "native block cannot emit as TypeScript"); out.push(`// slop T2 native ${d.lang}: ${d.source}`); break;
      }
    }
    return { code: out.join("\n\n") + "\n", losses };
  },
});

// JavaScript = TypeScript preset minus types (same lift, emit strips annotations via any->omit is lossy; reuse)
export const javascript = definePreset({
  ...typescript, id: "lang/javascript", name: "JavaScript", extensions: ["js", "mjs", "jsx"],
  emit(module) {
    const r = typescript.emit(module);
    // strip simple type annotations (best-effort, reported)
    r.losses.t1("javascript/types", "type annotations stripped");
    const code = r.code
      .replace(/: [A-Za-z_$][\w$<>,\s\[\]|]*(?=[,)=;{])/g, "")
      .replace(/export interface [\s\S]*?\n}\n?/g, "")
      .replace(/export type [^\n]*\n?/g, "");
    return { code, losses: r.losses };
  },
});

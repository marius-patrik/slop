// Go preset — lift Go to IR, emit gofmt-ish Go from IR.
// Goroutines / channels / select are native-only (T2); switch/defer lower to if/try:
// reported, never silently dropped. Pointers bridge via IR option (T1).
import type {ViewDecl as Decl, ViewExpr as Expr, ViewMethod as Method, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { lex, Parser } from "../parse";
import { definePreset } from "../preset";
import { isInterfaceClass, markerInfo } from "./megacook-shared";
import { canonicalizeMethods, fixAppendStmts, flattenName, incdecAssign, indent, isSpread, isSpreadEntry, mapExprs, mapVarNames, mergeMainDecls, splitKwargs, renameCalls, spreadArg, stmtStr, stmtsStr, switchToIf, truncIntDivLiterals, type StmtOpts } from "../emit";

// ---------------------------------------------------------------- types

export function goType(t?: Type): string {
  if (!t) return "interface{}";
  switch (t.kind) {
    case "int": return "int64";
    case "float": return "float64";
    case "bool": return "bool";
    case "string": return "string";
    case "void": return "";
    case "any": return "interface{}";
    case "array": return `[]${goType(t.of)}`;
    case "map": return `map[${goType(t.key)}]${goType(t.value)}`;
    case "option": return `*${goType(t.of)}`; // pointer bridge (T1 at lift)
    case "named":
      if (t.name === "Promise" && t.args?.[0]) return goType(t.args[0]);
      return t.args?.length ? `${t.name}[${t.args.map(goType).join(", ")}]` : t.name;
    case "fn":
      return `func(${t.params.map(goType).join(", ")})${t.ret.kind !== "void" ? " " + goType(t.ret) : ""}`;
  }
}

const INT_TYPES = ["int", "int8", "int16", "int32", "int64", "byte", "rune", "uintptr"];
const UINT_TYPES = ["uint", "uint8", "uint16", "uint32", "uint64"];

export function parseGoType(p: Parser, losses: Losses): Type {
  if (p.match("*")) {
    losses.t1("go/pointer", "pointer type bridged as option; aliasing/mutation-through-pointer not preserved");
    return T.option(parseGoType(p, losses));
  }
  if (p.match("...")) {
    losses.t1("go/variadic", "variadic parameter bridged as array");
    return T.array(parseGoType(p, losses));
  }
  if (p.is("<") && p.peek(1).value === "-") { // <-chan T
    p.next(); p.next();
    losses.t2("go/channel", "channel type is native-only");
    if (p.match("chan")) return T.named("chan", [parseGoType(p, losses)]);
    return T.named("chan");
  }
  if (p.match("[")) {
    if (p.match("]")) return T.array(parseGoType(p, losses));
    // [N]T / [...]T fixed array
    if (!p.match("...")) p.parseExpr();
    p.expect("]");
    losses.t1("go/fixed-array", "fixed-size array bridged as slice/array");
    return T.array(parseGoType(p, losses));
  }
  const name = p.next().value;
  switch (name) {
    case "map": {
      p.expect("["); const k = parseGoType(p, losses); p.expect("]");
      return T.map(k, parseGoType(p, losses));
    }
    case "chan": {
      if (p.is("<") && p.peek(1).value === "-") { p.next(); p.next(); } // chan<- T
      losses.t2("go/channel", "channel type is native-only");
      return T.named("chan", [parseGoType(p, losses)]);
    }
    case "func": {
      const params = parseParams(p, losses);
      const ret = parseRet(p, losses) ?? T.void;
      return { kind: "fn", params: params.map((x) => x.type ?? T.any), ret };
    }
    case "struct": {
      parseStructFields(p, losses);
      losses.t1("go/anon-struct", "anonymous struct type bridged as named Object; fields dropped from type");
      return T.named("Object");
    }
    case "interface": {
      if (p.is("{")) skipBalanced(p, "{", "}");
      losses.t1("go/interface", "interface type bridged as any; method set not preserved");
      return T.any;
    }
    case "string": return T.string;
    case "bool": return T.bool;
    case "float32": case "float64": case "complex64": case "complex128": return T.float;
    case "any": losses.t1("go/any", "any has no exact equivalent in typed targets"); return T.any;
    case "error": return T.named("error");
    default: {
      if (INT_TYPES.includes(name)) return T.int;
      if (UINT_TYPES.includes(name)) {
        losses.t1("go/unsigned", `${name} bridged as signed int; range differs`);
        return T.int;
      }
      let qualified = name;
      while (p.match(".")) qualified += "." + p.ident();
      if (p.match("[")) { // generic instantiation Name[T, U]
        const args = [parseGoType(p, losses)];
        while (p.match(",")) args.push(parseGoType(p, losses));
        p.expect("]");
        return T.named(qualified, args);
      }
      return T.named(qualified);
    }
  }
}

/** Parse `{ Name Type; Name2, Name3 Type; Embedded }` (braces included). */
function parseStructFields(p: Parser, losses: Losses): { name: string; type?: Type }[] {
  p.expect("{");
  const fields: { name: string; type?: Type }[] = [];
  while (!p.is("}") && !p.eof()) {
    p.skipSemis();
    if (p.is("}") || p.eof()) break;
    if (p.peek().kind === "comment") { p.next(); continue; }
    if (p.match("*")) { // embedded *S
      const t = parseGoType(p, losses);
      fields.push({ name: t.kind === "named" ? t.name.split(".").pop()! : "Embedded", type: T.option(t) });
      skipTag(p); continue;
    }
    const first = p.ident();
    const names = [first];
    while (p.is(",") && p.peek(1).kind === "ident") { p.next(); names.push(p.ident()); }
    const next = p.peek();
    // Embedded field: `Reader` / `io.Reader` alone on its line.
    if (next.value === "." || next.value === "}" || next.value === ";" ||
        next.kind === "str" || next.kind === "interp") {
      let qualified = first;
      while (p.match(".")) qualified += "." + p.ident();
      fields.push({ name: qualified.split(".").pop()!, type: T.named(qualified) });
      skipTag(p); continue;
    }
    const type = parseGoType(p, losses);
    for (const n of names) fields.push({ name: n, type });
    skipTag(p);
  }
  p.expect("}");
  return fields;
}

function skipTag(p: Parser) {
  if (p.peek().kind === "str" || p.peek().kind === "interp") p.next(); // struct tag
  p.match(";");
}

/** [T any, U comparable] -> ["T","U"] */
function parseGoTypeParams(p: Parser): string[] | undefined {
  if (!p.is("[")) return undefined;
  p.next();
  const out: string[] = [];
  let depth = 1, expectName = true;
  while (depth > 0 && !p.eof()) {
    const t = p.next();
    if (t.value === "[") depth++;
    else if (t.value === "]") depth--;
    else if (depth === 1 && expectName && t.kind === "ident") { out.push(t.value); expectName = false; }
    else if (depth === 1 && t.value === ",") expectName = true;
  }
  return out;
}

function skipBalanced(p: Parser, open: string, close: string) {
  p.expect(open);
  let depth = 1;
  while (depth > 0 && !p.eof()) {
    const v = p.next().value;
    if (v === open) depth++;
    else if (v === close) depth--;
  }
}

function tokenText(p: Parser, from: number, to: number): string {
  return p.toks.slice(from, to).map((t) => t.kind === "str" ? JSON.stringify(t.value) : t.value)
    .join(" ").replace(/\s+([.,;:)\]])/g, "$1").replace(/([(])\s+/g, "$1").trim();
}

// ---------------------------------------------------------------- parser

/** Shared parser + Go bitwise/shift level, slices, type assertions. */
class GoParser extends Parser {
  losses!: Losses;
  /** type of the most recent []T{...} / map[K]V{...} literal (for := typing) */
  compositeType?: Type;
  override parseExpr(): Expr {
    let l = super.parseExpr();
    for (;;) {
      const v = this.peek().value;
      if (v === "&" && this.peek(1).value === "^") {
        this.next(); this.next();
        this.losses.t1("go/bit-clear", "&^ (bit clear) has no direct equivalent in most targets");
        l = { kind: "binary", op: "&^", left: l, right: super.parseExpr() };
      } else if (["&", "|", "^", "<<", ">>"].includes(v)) {
        this.next();
        l = { kind: "binary", op: v, left: l, right: super.parseExpr() };
      } else return l;
    }
  }
  override parsePostfix(): Expr {
    let e = this.parsePrimary();
    for (;;) {
      if (this.match("(")) {
        const args: Expr[] = [];
        if (!this.is(")")) {
          do {
            const arg = this.parseExpr();
            if (this.match("...")) { // f(xs...) variadic spread
              if (!this.losses.entries.some((e) => e.construct === "go/variadic-spread"))
                this.losses.t1("go/variadic-spread", "variadic spread f(xs...) bridged as spread argument");
              args.push({ kind: "call", callee: { kind: "name", name: "__spread" }, args: [arg] });
            } else args.push(arg);
          } while (this.match(",") && !this.is(")"));
        }
        this.expect(")");
        e = { kind: "call", callee: e, args };
      } else if (this.is(".") && this.peek(1).value === "(") {
        this.next(); this.next(); // .(T) type assertion
        parseGoType(this, this.losses);
        this.expect(")");
        this.losses.t1("go/type-assertion", "type assertion dropped; value kept unasserted");
      } else if (this.match(".")) {
        e = { kind: "member", object: e, name: this.ident() };
      } else if (this.match("[")) {
        if (this.match(":")) { // xs[:n]
          const to: Expr = this.is("]") ? { kind: "null" } : this.parseExpr();
          this.expect("]");
          this.losses.t1("go/slice", "slice expression bridged as slice() call");
          e = { kind: "call", callee: { kind: "name", name: "slice" }, args: [e, { kind: "null" }, to] };
        } else {
          const first = this.parseExpr();
          if (this.match(":")) { // xs[a:b] / xs[a:]
            const to: Expr = this.is("]") ? { kind: "null" } : this.parseExpr();
            if (this.match(":")) this.parseExpr(); // three-index slice cap, dropped
            this.expect("]");
            this.losses.t1("go/slice", "slice expression bridged as slice() call");
            e = { kind: "call", callee: { kind: "name", name: "slice" }, args: [e, first, to] };
          } else {
            this.expect("]");
            e = { kind: "index", object: e, index: first };
          }
        }
      } else if (this.is("++") || this.is("--")) {
        const op = this.next().value;
        e = { kind: "binary", op: op === "++" ? "+=" : "-=", left: e, right: { kind: "int", value: 1 } };
      } else return e;
    }
  }
}

function parseExprList(p: Parser): Expr[] {
  const out = [p.parseExpr()];
  while (p.match(",")) out.push(p.parseExpr());
  return out;
}

/** Composite literal body `{1, 2}` / `{k: v, ...}` (braces included).
 *  Returns array expr, or map expr when entries are keyed. */
function parseCompositeBody(p: Parser, losses: Losses): Expr {
  p.expect("{");
  const items: Expr[] = [];
  const entries: { key: Expr; value: Expr }[] = [];
  let keyed = false;
  while (!p.is("}") && !p.eof()) {
    if (p.peek().kind === "ident" && p.peek(1).value === ":") {
      keyed = true;
      const key: Expr = { kind: "string", value: p.next().value };
      p.expect(":");
      entries.push({ key, value: p.parseExpr() });
    } else {
      const first = p.parseExpr();
      if (p.match(":")) {
        keyed = true;
        entries.push({ key: first, value: p.parseExpr() });
      } else items.push(first);
    }
    if (!p.match(",")) break;
  }
  p.expect("}");
  if (keyed) {
    if (items.length) losses.t1("go/keyed-literal", "mixed keyed/unkeyed composite literal; unkeyed items dropped");
    return { kind: "map", entries };
  }
  return { kind: "array", items };
}

const CONVERSIONS: Record<string, string> = {
  int: "int", int8: "int", int16: "int", int32: "int", int64: "int",
  uint: "int", uint8: "int", uint16: "int", uint32: "int", uint64: "int",
  byte: "int", rune: "int", float32: "float", float64: "float",
  string: "str", bool: "bool",
};

function primaryHook(losses: Losses) {
  return (pp: Parser): Expr | null => {
    const p = pp as GoParser;
    // <-ch receive (adjacent < - ; `a < -1` has a space and is a comparison)
    if (p.is("<") && p.peek(1).value === "-" &&
        p.peek().span.end === p.peek(1).span.start) {
      const from = p.pos;
      p.next(); p.next();
      p.parseUnary();
      losses.t2("go/channel", "channel receive is native-only");
      return { kind: "native", source: tokenText(p, from, p.pos), lang: "go" };
    }
    // &x address / *p dereference
    if (p.is("&") || p.is("*")) {
      const op = p.next().value;
      losses.t1("go/pointer", `${op === "&" ? "address-of" : "dereference"} bridged as unary ${op}; aliasing not preserved`);
      return { kind: "unary", op, expr: p.parseUnary() };
    }
    // []T{...} / [N]T{...} composite, []byte(s) conversion
    if (p.is("[")) {
      const save = p.pos, lossMark = losses.entries.length;
      try {
        p.next();
        if (!p.match("]")) { if (!p.match("...")) p.parseExpr(); p.expect("]"); }
        const elem = parseGoType(p, losses);
        if (p.is("{")) {
          p.compositeType = T.array(elem);
          const body = parseCompositeBody(p, losses);
          return body.kind === "map" ? body : { kind: "array", items: (body as { items: Expr[] }).items };
        }
        if (p.is("(")) { // []byte(s) / []rune(s)
          p.next(); const arg = p.parseExpr(); p.expect(")");
          losses.t1("go/byte-conversion", "[]byte/[]rune conversion bridged as str()");
          void elem;
          return { kind: "call", callee: { kind: "name", name: "str" }, args: [arg] };
        }
        throw new Error("not composite");
      } catch { p.pos = save; losses.entries.length = lossMark; return null; }
    }
    // map[K]V{...} composite
    if (p.is("map") && p.peek(1).value === "[") {
      const save = p.pos, lossMark = losses.entries.length;
      try {
        p.compositeType = parseGoType(p, losses);
        if (!p.is("{")) throw new Error("not composite");
        const body = parseCompositeBody(p, losses);
        return body.kind === "map" ? body : { kind: "map", entries: [] };
      } catch { p.pos = save; losses.entries.length = lossMark; return null; }
    }
    // func literal
    if (p.is("func") && p.peek(1).value === "(") {
      p.next();
      const params = parseParams(p, losses);
      const ret = parseRet(p, losses);
      const body = p.is("{") ? parseBlock(p, losses) : [];
      return { kind: "lambda", params, ret, body };
    }
    // make(chan T) T2 / make([]T, n) / make(map[K]V) bridged empty
    if (p.is("make") && p.peek(1).value === "(") {
      const from = p.pos;
      const inner = p.peek(2).value;
      p.next(); skipBalanced(p, "(", ")");
      if (inner === "chan" || inner === "<") {
        losses.t2("go/channel", "make(chan ...) is native-only");
        return { kind: "native", source: tokenText(p, from, p.pos), lang: "go" };
      }
      losses.t1("go/make", "make(...) bridged as empty literal; capacity/length dropped");
      return inner === "map" ? { kind: "map", entries: [] } : { kind: "array", items: [] };
    }
    if (p.is("new") && p.peek(1).value === "(") {
      p.next(); skipBalanced(p, "(", ")");
      losses.t1("go/pointer", "new(T) bridged as null");
      return { kind: "null" };
    }
    // elided composite element {1, 2} / {X: 1} inside []S{...}
    if (p.is("{")) return parseCompositeBody(p, losses);
    // conversions int64(x) -> int(x), string(x) -> str(x), ...
    if (p.peek().kind === "ident" && CONVERSIONS[p.peek().value] && p.peek(1).value === "(") {
      return { kind: "name", name: CONVERSIONS[p.next().value]! };
    }
    // struct composite S{X: 1} / S{1, 2} / pkg.S{...}
    // Strict lookahead so `if Ready { ... }` is not mistaken for a literal.
    if (p.peek().kind === "ident" && /^[A-Z]/.test(p.peek().value)) {
      let i = 1;
      while (p.peek(i).value === "." && p.peek(i + 1).kind === "ident") i += 2;
      const afterBrace = p.peek(i + 1);
      const looksLiteral = p.peek(i).value === "{" && (
        (afterBrace.kind === "ident" && p.peek(i + 2).value === ":") ||
        ["num", "str", "interp"].includes(afterBrace.kind) ||
        ["true", "false", "nil", "-", "[", "{"].includes(afterBrace.value));
      if (looksLiteral) {
        const name = p.ident();
        let qualified = name;
        while (p.match(".")) qualified += "." + p.ident();
        const body = parseCompositeBody(p, losses);
        if (body.kind === "map" && body.entries.every((en) => en.key.kind === "string")) {
          losses.t1("go/struct-literal", `struct literal ${qualified}{...} bridged as constructor with named fields`);
          return { kind: "new", callee: { kind: "name", name: qualified },
            fields: body.entries.map((en) => (en.key as Extract<Expr, { kind: "string" }>).value),
            args: body.entries.map((en) => en.value) };
        }
        losses.t1("go/struct-literal", `struct literal ${qualified}{...} bridged as positional constructor`);
        return body.kind === "map" ? body
          : { kind: "new", callee: { kind: "name", name: qualified }, args: (body as { items: Expr[] }).items };
      }
    }
    return null;
  };
}

function parseParams(p: Parser, losses: Losses): Param[] {
  p.expect("(");
  const params: Param[] = [];
  while (!p.is(")") && !p.eof()) {
    if (p.peek().kind === "comment") { p.next(); continue; }
    // unnamed type-only param (func types): func(int64, string), func(Point)
    // (grouped names a, b int64 are lowercase and followed by a type)
    if (["[", "*", "...", "map", "chan", "func", "struct", "interface", "<"].includes(p.peek().value) ||
        (p.peek(1).value === "," || p.peek(1).value === ")") &&
        ([...INT_TYPES, ...UINT_TYPES, "string", "bool", "float32", "float64", "any", "error"].includes(p.peek().value) ||
         /^[A-Z]/.test(p.peek().value))) {
      params.push({ name: `a${params.length}`, type: parseGoType(p, losses) });
    } else {
      const names = [p.ident()];
      while (p.is(",") && p.peek(1).kind === "ident" &&
             !["int64"].includes(p.peek(1).value) &&
             p.peek(2).value !== ")" && p.peek(2).value !== ",") {
        // grouped names a, b int64 — but a, b where b starts next group is
        // impossible in Go (every group ends with a type), so consume.
        // Stop if the ident after comma is followed by a type AND we already
        // could end the group: handled by type parse below via lookahead —
        // actually `a, b int64`: b is a name; `a int64, b string` never
        // reaches here with peek "," right after a name without a type.
        p.next(); names.push(p.ident());
        if (p.peek().value !== ",") break;
      }
      const variadic = p.is("...");
      const type = parseGoType(p, losses);
      names.forEach((n, i) => params.push(
        { name: n, type, variadic: variadic && i === names.length - 1 }));
    }
    if (!p.match(",")) break;
  }
  p.expect(")");
  return params;
}

function parseRet(p: Parser, losses: Losses): Type | undefined {
  if (p.is("{") || p.is(";") || p.is("}") || p.eof() || p.is(")")) return undefined;
  // return type must be on same line as `)` (interface methods are
  // newline-separated; next line's method name is not a return type)
  const prev = p.toks[p.pos - 1];
  if (prev && p.peek().span.line !== prev.span.line) return undefined;
  if (p.is("(")) {
    p.next();
    const types: Type[] = [];
    let named = false;
    while (!p.is(")") && !p.eof()) {
      // named result: ident followed by a type start
      if (p.peek().kind === "ident" &&
          (p.peek(1).kind === "ident" || ["[", "*", "map", "chan", "func", "struct", "interface", "<"].includes(p.peek(1).value))) {
        p.next(); named = true;
        types.push(parseGoType(p, losses));
      } else types.push(parseGoType(p, losses));
      if (!p.match(",")) break;
    }
    p.expect(")");
    if (named) losses.t1("go/named-return", "named result(s) bridged as plain return type");
    if (types.length > 1)
      losses.t1("go/multiple-return", "multiple return values bridged as first value only");
    return types[0];
  }
  return parseGoType(p, losses);
}

let deferSeq = 0;
function parseBlock(p: Parser, losses: Losses): Stmt[] {
  if (!p.is("{")) return parseStmt(p, losses); // robustness; Go requires braces
  p.expect("{");
  const body: Stmt[] = [];
  const deferred: Stmt[] = [];
  while (!p.is("}") && !p.eof()) {
    if (p.is("defer")) {
      p.next();
      const call = p.parseExpr();
      p.match(";");
      // Go evaluates the deferred call's arguments NOW, runs it at
      // exit: capture each non-trivial argument into a temp here.
      let deferredCall = call;
      if (call.kind === "call") {
        const args = call.args.map((a) => {
          // names too: the variable may be reassigned before exit
          if (["int", "float", "string", "bool", "null"].includes(a.kind))
            return a;
          const tmp = `__defer${deferSeq++}`;
          body.push({ kind: "let", name: tmp, mutable: false, init: a });
          return { kind: "name", name: tmp } as Expr;
        });
        deferredCall = { ...call, args };
      }
      deferred.unshift({ kind: "expr", expr: deferredCall }); // LIFO
      losses.t1("go/defer", "defer lowered to try/finally at block end; arguments captured at defer time");
      continue;
    }
    body.push(...parseStmt(p, losses));
  }
  p.expect("}");
  if (deferred.length)
    return [{ kind: "try", body, finallyBody: deferred }];
  return body;
}

type VarItem = { name: string; type?: Type; init?: Expr; raw?: Expr };

function zeroValue(t?: Type): Expr | undefined {
  switch (t?.kind) {
    case "int": return { kind: "int", value: 0 };
    case "float": return { kind: "float", value: 0 };
    case "bool": return { kind: "bool", value: false };
    case "string": return { kind: "string", value: "" };
    case "array": return { kind: "array", items: [] };
    case "map": return { kind: "map", entries: [] };
    default: return undefined;
  }
}

function replaceIota(e: Expr, value: number): Expr {
  if (e.kind === "name" && e.name === "iota") return { kind: "int", value };
  const o = { ...(e as unknown as Record<string, unknown>) };
  for (const k of Object.keys(o)) {
    const v = o[k];
    if (Array.isArray(v)) o[k] = v.map((x) => x && typeof x === "object" ? replaceIota(x as Expr, value) : x);
    else if (v && typeof v === "object" && "kind" in v) o[k] = replaceIota(v as Expr, value);
  }
  return o as Expr;
}

/** var/const declaration items (keyword already consumed by caller? no — here). */
function parseVarConst(p: Parser, losses: Losses, kw: "var" | "const", keepSemi = false): VarItem[] {
  p.expect(kw);
  const items: VarItem[] = [];
  const one = (index: number, prev?: VarItem[]): VarItem[] => {
    const names = [p.ident()];
    while (p.is(",") && p.peek(1).kind === "ident") { p.next(); names.push(p.ident()); }
    let type: Type | undefined;
    const next = p.peek();
    const nameLine = p.toks[p.pos - 1]!.span.line;
    if (next.value !== "=" && next.value !== ";" && next.value !== ")" &&
        next.value !== "}" && next.span.line === nameLine)
      type = parseGoType(p, losses);
    let values: Expr[] | undefined;
    (p as GoParser).compositeType = undefined;
    if (p.match("=")) values = parseExprList(p);
    if (!type && names.length === 1 && values?.length === 1 &&
        (values[0]!.kind === "array" || values[0]!.kind === "map"))
      type = (p as GoParser).compositeType;
    const rawValues = values;
    if (kw === "const" && values)
      values = values.map((v) => replaceIota(v, index));
    if (!values && prev?.length) {
      // const group: omitted expression repeats previous (iota advances)
      losses.t1("go/iota", "omitted const expression repeated from previous line");
      return names.map((name, i) => ({
        name, type: type ?? prev[i]?.type, raw: prev[i]?.raw,
        init: prev[i]?.raw ? replaceIota(prev[i]!.raw!, index) : prev[i]?.init,
      }));
    }
    if (values && values.length === 1 && names.length > 1)
      losses.t1("go/multiple-return", "multi-value assignment bridged; only first target keeps the value");
    return names.map((name, i) => ({
      name, type, raw: rawValues?.[i] ?? rawValues?.[0],
      // Go zero values: var x int is 0, not undefined/null
      init: values ? (values[i] ?? (i === 0 ? values[0] : { kind: "null" } as Expr))
        : kw === "var" ? zeroValue(type) : undefined,
    }));
  };
  if (p.match("(")) {
    let index = 0;
    let prev: VarItem[] | undefined;
    while (!p.is(")") && !p.eof()) {
      p.skipSemis();
      if (p.is(")") || p.eof()) break;
      if (p.peek().kind === "comment") { p.next(); continue; }
      const got = one(index++, prev);
      prev = got;
      items.push(...got);
      p.match(";");
    }
    p.expect(")");
  } else items.push(...one(0));
  if (!keepSemi) p.match(";");
  return items;
}

const ASSIGN_OPS = ["=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^="];

function parseStmt(p: Parser, losses: Losses, keepSemi = false): Stmt[] {
  // keepSemi: for/if init statement — the ";" is the header separator
  const semi = () => { if (!keepSemi) p.match(";"); };
  p.skipSemis();
  const t = p.peek();
  if (t.kind === "eof" || t.value === "}") return [];
  if (t.kind === "comment") { p.next(); return [{ kind: "comment", text: t.value }]; }

  if (t.value === "var" || t.value === "const") {
    const kw = t.value as "var" | "const";
    return parseVarConst(p, losses, kw, keepSemi).map((it) => ({
      kind: "let" as const, name: it.name, type: it.type,
      mutable: kw === "var", init: it.init,
    }));
  }
  if (t.value === "type") { // local type decl: no IR stmt for it
    const from = p.pos;
    p.next(); p.ident();
    if (p.match("=")) parseGoType(p, losses);
    else if (p.is("struct")) { p.next(); parseStructFields(p, losses); }
    else parseGoType(p, losses);
    losses.t1("go/local-type", "local type declaration dropped to comment");
    return [{ kind: "comment", text: `slop T1 local type: ${tokenText(p, from, p.pos)}` }];
  }
  if (t.value === "return") {
    const line = t.span.line;
    p.next();
    if (p.is(";") || p.is("}") || p.eof() || p.peek().span.line !== line)
      return [{ kind: "return" }];
    const values = parseExprList(p);
    semi();
    if (values.length > 1) {
      losses.t1("go/multiple-return", "multiple return values bridged as array");
      return [{ kind: "return", value: { kind: "array", items: values } }];
    }
    return [{ kind: "return", value: values[0] }];
  }
  if (t.value === "if") {
    p.next();
    // optional init statement: if x := f(); cond { }
    let init: Stmt[] = [];
    const save = p.pos, lossMark = losses.entries.length;
    try {
      const got = parseStmt(p, losses, true);
      if (p.match(";")) init = got;
      else { p.pos = save; losses.entries.length = lossMark; }
    } catch { p.pos = save; losses.entries.length = lossMark; }
    const cond = p.parseExpr();
    const then = parseBlock(p, losses);
    let els: Stmt[] | undefined;
    if (p.match("else")) els = p.is("if") ? parseStmt(p, losses) : parseBlock(p, losses);
    return [...init, { kind: "if", cond, then, else: els }];
  }
  if (t.value === "for") {
    p.next();
    if (p.is("{")) return [{ kind: "while", cond: { kind: "bool", value: true }, body: parseBlock(p, losses) }];
    // for _, x := range xs / for k, v := range m / for i := range xs
    let i = 0;
    const names: string[] = [];
    while (p.peek(i).kind === "ident") {
      names.push(p.peek(i).value); i++;
      if (p.peek(i).value === "," && p.peek(i + 1).kind === "ident") { i++; continue; }
      break;
    }
    if (names.length && (p.peek(i).value === ":=" || p.peek(i).value === "=") &&
        p.peek(i + 1).value === "range") {
      for (let k = 0; k < i; k++) p.next();
      p.next(); p.expect("range");
      const iter = p.parseExpr();
      const body = parseBlock(p, losses);
      if (names.length > 1)
        return [{ kind: "forEach", name: names[1]!, keyName: names[0] === "_" ? undefined : names[0],
          keyKind: "index" as const, iter, body }];
      // single-variable range yields index/key only
      return [{ kind: "forEach", name: "_", keyName: names[0], keyKind: "index" as const, iter, body }];
    }
    if (p.is("range")) { // for range n (Go 1.22)
      p.next();
      const iter = p.parseExpr();
      losses.t1("go/range-index", "for-range without variables bridged as forEach over _");
      return [{ kind: "forEach", name: "_", iter, body: parseBlock(p, losses) }];
    }
    // C-style for init; cond; step {} — or while-style for cond {}
    let init: Stmt | undefined;
    if (!p.is(";")) {
      const got = parseStmt(p, losses, true);
      init = got[0];
      if (got.length > 1) losses.t1("go/for-init", "extra for-init statements dropped");
      if (p.is("{")) { // for cond {}
        if (init?.kind !== "expr") throw new Error(`go: bad for condition line ${t.span.line}`);
        return [{ kind: "while", cond: init.expr, body: parseBlock(p, losses) }];
      }
    }
    p.expect(";");
    const cond = p.is(";") ? undefined : p.parseExpr();
    p.expect(";");
    const step = p.is("{") ? undefined : parseStmt(p, losses)[0];
    return [{ kind: "forC", init, cond, step, body: parseBlock(p, losses) }];
  }
  if (t.value === "go") {
    const from = p.pos;
    p.next();
    p.parseExpr();
    semi();
    losses.t2("go/goroutine", "goroutine launch is native-only");
    return [{ kind: "native", source: tokenText(p, from, p.pos), lang: "go" }];
  }
  if (t.value === "defer") { // defer outside a block (rare): call now, T1
    p.next();
    const call = p.parseExpr();
    semi();
    losses.t1("go/defer", "defer outside block lowered to immediate call");
    return [{ kind: "expr", expr: call }];
  }
  if (t.value === "select") {
    const from = p.pos;
    p.next();
    while (!p.is("{") && !p.eof()) p.next();
    if (p.is("{")) skipBalanced(p, "{", "}");
    losses.t2("go/select", "select statement is native-only");
    return [{ kind: "native", source: tokenText(p, from, p.pos), lang: "go" }];
  }
  if (t.value === "switch") {
    p.next();
    // optional init: switch x := f(); x { } / tagless switch { case cond: }
    let init: Stmt[] = [];
    let subject: Expr | null = null;
    let typeSwitchBind: string | undefined;
    let isTypeSwitch = false;
    if (!p.is("{")) {
      // type switch: switch v := x.(type) / switch x.(type)
      let scan = 0, depth = 0;
      while (p.peek(scan).kind !== "eof") {
        const v = p.peek(scan).value;
        if (["(", "[", "{"].includes(v)) depth++;
        else if ([")", "]", "}"].includes(v)) { if (depth === 0) break; depth--; }
        if (depth === 0 && (v === ";" )) break;
        if (v === "." && p.peek(scan + 1).value === "(" &&
            p.peek(scan + 2).value === "type" && p.peek(scan + 3).value === ")") {
          isTypeSwitch = true; break;
        }
        scan++;
        if (scan > 200) break;
      }
      if (isTypeSwitch) {
        if (p.peek().kind === "ident" && p.peek(1).value === ":=") {
          typeSwitchBind = p.ident(); p.expect(":=");
        }
        subject = p.parseExpr(); // .(type) assertion consumed by GoParser
        losses.t1("go/type-switch", "type switch lowered to instanceof if/else chain; bound variable keeps unasserted value");
      }
    }
    if (!isTypeSwitch && !p.is("{")) {
      const save = p.pos, lossMark = losses.entries.length;
      try {
        const got = parseStmt(p, losses, true);
        if (p.match(";")) {
          init = got;
          if (!p.is("{")) subject = p.parseExpr();
        } else { p.pos = save; losses.entries.length = lossMark; subject = p.parseExpr(); }
      } catch { p.pos = save; losses.entries.length = lossMark; subject = p.parseExpr(); }
    }
    p.expect("{");
    const cases: { values: Expr[] | null; body: Stmt[] }[] = [];
    while (!p.is("}") && !p.eof()) {
      p.skipSemis();
      if (p.is("}")) break;
      if (p.match("case")) {
        let values: Expr[];
        if (isTypeSwitch && subject) {
          values = [];
          do {
            if (p.match("nil")) {
              values.push({ kind: "binary", op: "==", left: subject, right: { kind: "null" } });
            } else {
              const ty = parseGoType(p, losses);
              const tname = ty.kind === "named" ? ty.name
                : ty.kind === "array" ? "[]" + (ty.of.kind === "named" ? ty.of.name : ty.of.kind)
                : ty.kind;
              values.push({ kind: "binary", op: "instanceof", left: subject,
                right: { kind: "name", name: tname } });
            }
          } while (p.match(","));
        } else values = parseExprList(p);
        p.expect(":");
        const bindBody: Stmt[] = typeSwitchBind && subject
          ? [{ kind: "let", name: typeSwitchBind, mutable: true, init: subject }] : [];
        cases.push({ values, body: bindBody });
      } else if (p.match("default")) {
        p.expect(":");
        cases.push({ values: null, body: [] });
      } else {
        const body = parseStmt(p, losses);
        if (cases.length) cases[cases.length - 1]!.body.push(...body);
      }
    }
    p.expect("}");
    // explicit fallthrough: splice next case body, drop the marker
    for (let i = cases.length - 2; i >= 0; i--) {
      const body = cases[i]!.body;
      const fi = body.findIndex((x) => x.kind === "native" && x.source.startsWith("fallthrough"));
      if (fi >= 0) {
        body.splice(fi, 1, ...cases[i + 1]!.body);
        losses.entries = losses.entries.filter((e) => e.construct !== "go/fallthrough");
        losses.t1("go/fallthrough", "fallthrough lowered by duplicating next case body");
      }
    }
    losses.t1("go/switch", "switch lowered to if/else chain");
    return [...init, ...switchToIf(isTypeSwitch ? null : subject, cases,
      { losses, construct: "go/switch" })];
  }
  if (t.value === "break" || t.value === "continue") {
    p.next();
    if (p.peek().kind === "ident" && p.peek().span.line === t.span.line) {
      p.next();
      losses.t1("go/label", "labelled break/continue bridged as unlabelled");
    }
    semi();
    return [{ kind: t.value }];
  }
  if (t.value === "fallthrough" || t.value === "goto") {
    const from = p.pos;
    p.next();
    if (p.peek().kind === "ident") p.next();
    losses.t2(`go/${t.value}`, `${t.value} is native-only`);
    return [{ kind: "native", source: tokenText(p, from, p.pos), lang: "go" }];
  }
  // channel send: ch <- v  (adjacent <-)
  if (t.kind === "ident") {
    const save = p.pos;
    const target = (p as GoParser).parsePostfix();
    if (p.is("<") && p.peek(1).value === "-" && p.peek().span.end === p.peek(1).span.start) {
      const targetText = tokenText(p, save, p.pos);
      const valueFrom = p.pos + 2;
      p.next(); p.next();
      p.parseExpr();
      const source = `${targetText} <- ${tokenText(p, valueFrom, p.pos)}`;
      semi();
      losses.t2("go/channel", "channel send is native-only");
      return [{ kind: "native", source, lang: "go" }];
    }
    p.pos = save;
  }
  // expression / assignment / short var decl
  const first = p.parseExpr();
  if (p.is(",")) { // a, b := 1, 2 / a, b = b, a
    const targets = [first];
    while (p.match(",")) targets.push(p.parseExpr());
    const op = p.next().value;
    if (op !== ":=" && op !== "=") throw new Error(`go: expected := or = got "${op}" line ${t.span.line}`);
    const values = parseExprList(p);
    semi();
    const bind = (target: Expr, value: Expr): Stmt =>
      op === ":=" && target.kind === "name"
        ? { kind: "let", name: target.name, mutable: true, init: value }
        : { kind: "assign", target, op: "=", value };
    if (values.length === 1 && targets.length === 2 &&
        values[0]!.kind === "index") {
      // map ok-idiom: v, ok := m[k] (ok was bound to null before)
      const idx = values[0] as Extract<Expr, { kind: "index" }>;
      return [bind(targets[0]!, idx),
        bind(targets[1]!, { kind: "call",
          callee: { kind: "name", name: "__has" },
          args: [idx.object, idx.index] })];
    }
    if (values.length === 1 && targets.length > 1) {
      // multi-value call bridged as array: unpack it once
      losses.t1("go/multiple-return", "multi-value assignment bridged as array unpack");
      const tmp = `__mv${deferSeq++}`;
      return [{ kind: "let", name: tmp, mutable: false, init: values[0]! },
        ...targets.map((target, idx) => bind(target,
          { kind: "index", object: { kind: "name", name: tmp },
            index: { kind: "int", value: idx } }))];
    }
    if (targets.length > 1 && values.length > 1) {
      // parallel assignment: evaluate all RHS first (swap-safe)
      const tmp = `__mv${deferSeq++}`;
      return [{ kind: "let", name: tmp, mutable: false,
          init: { kind: "array", items: values } },
        ...targets.map((target, idx) => bind(target,
          { kind: "index", object: { kind: "name", name: tmp },
            index: { kind: "int", value: idx } }))];
    }
    return targets.map((target, idx) =>
      bind(target, values[idx] ?? { kind: "null" } as Expr));
  }
  if (p.is(":=") && first.kind === "name") {
    p.next();
    (p as GoParser).compositeType = undefined;
    const init = p.parseExpr();
    semi();
    const type = (init.kind === "array" || init.kind === "map")
      ? (p as GoParser).compositeType : undefined;
    return [{ kind: "let", name: first.name, type, mutable: true, init }];
  }
  const opTok = p.peek().value;
  if (ASSIGN_OPS.includes(opTok) ||
      ((opTok === "<<" || opTok === ">>") && p.peek(1).value === "=")) {
    let op = p.next().value;
    if (op === "<<" || op === ">>") { p.next(); op += "="; }
    const value = p.parseExpr();
    semi();
    return [{ kind: "assign", target: first, op, value }];
  }
  semi();
  if (first.kind === "binary" && (first.op === "+=" || first.op === "-="))
    return [{ kind: "assign", target: first.left, op: first.op, value: first.right }];
  return [incdecAssign(first) ?? { kind: "expr", expr: first }];
}

// ---------------------------------------------------------------- emit

function inferGoType(e: Expr): string {
  switch (e.kind) {
    case "int": return "int64";
    case "float": return "float64";
    case "bool": return "bool";
    case "string": case "interp": return "string";
    case "array": return `[]${e.items[0] ? inferGoType(e.items[0]) : "interface{}"}`;
    case "map": return e.entries[0]
      ? `map[${inferGoType(e.entries[0].key)}]${inferGoType(e.entries[0].value)}`
      : "map[string]interface{}";
    case "unary": return e.op === "!" ? "bool" : inferGoType(e.expr);
    case "binary":
      return ["==", "!=", "<", "<=", ">", ">=", "&&", "||"].includes(e.op)
        ? "bool" : inferGoType(e.left);
    default: return "interface{}";
  }
}

function scanLosses(node: unknown, losses: Losses, seen = new Set<string>()) {
  if (Array.isArray(node)) { node.forEach((n) => scanLosses(n, losses, seen)); return; }
  if (!node || typeof node !== "object") return;
  const o = node as Record<string, unknown>;
  const note = (tier: "t1" | "t2", construct: string, msg: string) => {
    if (!seen.has(construct)) { seen.add(construct); losses[tier](construct, msg); }
  };
  if (o.kind === "native") note("t2", `native/${o.lang}`, `native block cannot emit as Go`);
  if (o.kind === "await") note("t1", "go/await", "await dropped; Go has no await (goroutines are native-only)");
  if (o.kind === "binary" && o.op === "**") note("t1", "go/pow", "** bridged as math.Pow (float64)");
  if (o.kind === "binary" && o.op === "//") note("t1", "go/floor-div", "// bridged as Go truncating division");
  for (const k of Object.keys(o)) scanLosses(o[k], losses, seen);
}

// ---------------------------------------------------------------- preset

export const go = definePreset({
  schema: "slop.preset/1", id: "lang/go", name: "Go", extensions: ["go"],
  semantics: {
    intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "nil", string: "utf8", async: "goroutine", memory: "gc",
  },
  liftCalls: { "fmt.Println": "print", "fmt.Print": "print", println: "print" },
  emitCalls: { print: "fmt.Println", len: "len" },

  lift(source) {
    const losses = new Losses();
    const p = new GoParser(lex(source), "go");
    p.onLoss = (tier, construct, detail) => losses.add(tier, construct, detail);
    p.losses = losses;
    p.keywords = {
      true: { kind: "bool", value: true },
      false: { kind: "bool", value: false },
      nil: { kind: "null" },
    };
    p.primaryHook = primaryHook(losses);
    const decls: Decl[] = [];
    const goMethods: { recvType: string; recvName: string; method: Method }[] = [];
    const structTypeParams = new Map<string, string[]>();
    let moduleName: string | undefined;
    const pushMain = (stmts: Stmt[]) => {
      const prev = decls[decls.length - 1];
      if (prev?.kind === "fn" && prev.name === "_main") prev.body.push(...stmts);
      else decls.push({ kind: "fn", name: "_main", params: [], body: stmts });
    };

    while (!p.eof()) {
      p.skipSemis();
      if (p.eof()) break;
      const t = p.peek();
      if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
      if (t.value === "package") { p.next(); moduleName = p.ident(); p.match(";"); continue; }
      if (t.value === "import") {
        p.next();
        const oneImport = () => {
          let alias: string | undefined;
          if (p.peek().kind === "ident" || p.is(".") || p.is("_")) alias = p.next().value;
          const src = p.next().value;
          p.match(";");
          decls.push({ kind: "import", source: src, alias });
        };
        if (p.match("(")) {
          while (!p.is(")") && !p.eof()) {
            p.skipSemis();
            if (p.is(")")) break;
            if (p.peek().kind === "comment") { p.next(); continue; }
            oneImport();
          }
          p.expect(")");
        } else oneImport();
        continue;
      }
      if (t.value === "func") {
        p.next();
        let receiver: Param | undefined;
        if (p.is("(")) { // method receiver (s S) / (s *S) / (S)
          p.next();
          if (p.peek().kind === "ident" &&
              (p.peek(1).kind === "ident" || ["*", "["].includes(p.peek(1).value))) {
            const rname = p.ident();
            receiver = { name: rname, type: parseGoType(p, losses) };
          } else {
            receiver = { name: "_recv", type: parseGoType(p, losses) };
          }
          p.expect(")");
        }
        const name = p.ident();
        const typeParams = parseGoTypeParams(p);
        if (typeParams) losses.t1("go/generics", "generic constraints bridged; type parameters kept");
        const params = parseParams(p, losses);
        const ret = parseRet(p, losses);
        let body: Stmt[] = [];
        if (p.is("{")) body = parseBlock(p, losses);
        else { losses.t1("go/external-func", `func ${name} has no body; emitted empty`); p.match(";"); }
        if (receiver) {
          const recvType = receiver.type?.kind === "named" ? receiver.type.name
            : receiver.type?.kind === "option" && receiver.type.of.kind === "named"
              ? receiver.type.of.name : "Object";
          const renamed = mapExprs(body, (e) =>
            e.kind === "name" && e.name === receiver!.name ? { kind: "name", name: "this" } : undefined);
          goMethods.push({ recvType, recvName: receiver.name,
            method: { name, params, ret, body: renamed, typeParams } });
        } else {
          decls.push({ kind: "fn", name, params, ret, body,
            exported: /^[A-Z]/.test(name), typeParams });
        }
        continue;
      }
      if (t.value === "type") {
        p.next();
        const oneType = () => {
          const name = p.ident();
          const typeParams = parseGoTypeParams(p);
          if (typeParams) losses.t1("go/generics", "generic constraints bridged; type parameters kept");
          const isAlias = p.match("=");
          if (p.is("struct")) {
            p.next();
            const fields = parseStructFields(p, losses);
            decls.push({ kind: "struct", name, fields, exported: /^[A-Z]/.test(name) });
            if (typeParams) structTypeParams.set(name, typeParams);
          } else if (p.is("interface")) {
            p.next();
            p.expect("{");
            const methods: Method[] = [];
            let extendsName: string | undefined;
            while (!p.is("}") && !p.eof()) {
              p.skipSemis();
              if (p.is("}")) break;
              if (p.peek().kind === "comment") { p.next(); continue; }
              const mname = p.ident();
              if (p.is("(")) {
                const params = parseParams(p, losses);
                const ret = parseRet(p, losses);
                methods.push({ name: mname, params, ret, body: [] });
              } else {
                // embedded interface (possibly pkg.Name / ~T / T | U)
                let embedded = mname;
                while (p.match(".")) embedded = p.ident();
                if (!extendsName) extendsName = embedded;
                else losses.t1("go/interface-embed",
                  `embedded interface ${embedded} in ${name} dropped`);
                while (!p.is(";") && !p.is("}") && !p.eof() &&
                       p.peek().span.line === p.toks[p.pos - 1]!.span.line) p.next();
              }
              p.match(";");
            }
            p.expect("}");
            decls.push({ kind: "class", name, fields: [], methods,
              extends: extendsName, exported: /^[A-Z]/.test(name) });
          } else {
            const type = parseGoType(p, losses);
            if (!isAlias) losses.t1("go/defined-type", `defined type ${name} bridged as alias`);
            decls.push({ kind: "alias", name, type });
          }
          p.match(";");
        };
        if (p.match("(")) {
          while (!p.is(")") && !p.eof()) {
            p.skipSemis();
            if (p.is(")")) break;
            if (p.peek().kind === "comment") { p.next(); continue; }
            oneType();
          }
          p.expect(")");
        } else oneType();
        continue;
      }
      if (t.value === "var" || t.value === "const") {
        const kw = t.value as "var" | "const";
        for (const it of parseVarConst(p, losses, kw)) {
          if (kw === "var")
            losses.t1("go/top-var", `package-level var ${it.name} bridged as const decl; mutability not preserved`);
          decls.push({
            kind: "const", name: it.name, type: it.type,
            value: it.init ?? { kind: "null" }, exported: /^[A-Z]/.test(it.name),
          });
        }
        continue;
      }
      pushMain(parseStmt(p, losses));
    }
    // receiver methods + their struct -> IR class
    for (const { recvType, method } of goMethods) {
      const idx = decls.findIndex((d) =>
        (d.kind === "struct" || d.kind === "class") && d.name === recvType);
      if (idx >= 0 && decls[idx]!.kind === "struct") {
        const st = decls[idx] as Extract<Decl, { kind: "struct" }>;
        decls[idx] = { kind: "class", name: st.name, fields: st.fields,
          methods: [method], typeParams: structTypeParams.get(st.name), exported: st.exported };
      } else if (idx >= 0 && decls[idx]!.kind === "class") {
        (decls[idx] as Extract<Decl, { kind: "class" }>).methods.push(method);
      } else {
        decls.push({ kind: "class", name: recvType, fields: [], methods: [method],
          exported: /^[A-Z]/.test(recvType) });
      }
    }
    const renamed = renameCalls<Module>(
      { name: moduleName, decls },
      { "fmt.Println": "print", "fmt.Print": "print", println: "print" });
    const module = canonicalizeMethods(mapExprs(renamed, (e) => {
      if (e.kind !== "call") return undefined;
      const flat = flattenName(e.callee);
      const [a, b] = e.args;
      const member = (object: Expr, name: string, args: Expr[]): Expr =>
        ({ kind: "call", callee: { kind: "member", object, name }, args });
      switch (flat) {
        case "strings.Split": return a && b ? member(a, "split", [b]) : undefined;
        case "strings.Join": return a && b ? member(a, "join", [b]) : undefined;
        case "strings.ToUpper": return a ? member(a, "upper", []) : undefined;
        case "strings.ToLower": return a ? member(a, "lower", []) : undefined;
        case "strings.TrimSpace": case "strings.Trim": return a ? member(a, "trim", []) : undefined;
        case "strings.Contains": return a && b ? member(a, "contains", [b]) : undefined;
        case "strings.HasPrefix": return a && b ? member(a, "startsWith", [b]) : undefined;
        case "strings.HasSuffix": return a && b ? member(a, "endsWith", [b]) : undefined;
        case "strings.ReplaceAll": return a && b && e.args[2] ? member(a, "replaceAll", [b, e.args[2]]) : undefined;
        case "slices.Contains": return a && b ? member(a, "contains", [b]) : undefined;
        // Go append is a VALUE (new slice): canonical __append, not
        // member append whose value is None/length in Python/TS
        case "append": return a
          ? { kind: "call", callee: { kind: "name", name: "__append" }, args: e.args }
          : undefined;
        default: return undefined;
      }
    }));
    return { module: truncIntDivLiterals(module), losses };
  },

  emit(module0) {
    const module = fixAppendStmts(module0, "assign-bare");
    const losses = new Losses();
    scanLosses(module, losses);
    const flags = { fmt: false, math: false, strings: false, sort: false };
    const goMapVars = mapVarNames(module);
    const goElemVars = new Map<string, string>();
    const scanElem = (v: unknown): void => {
      if (Array.isArray(v)) { v.forEach(scanElem); return; }
      if (!v || typeof v !== "object") return;
      const o = v as Record<string, unknown>;
      if ((o.kind === "let" || o.kind === "const") && typeof o.name === "string") {
        const init = (o.init ?? o.value) as Expr | undefined;
        if (init?.kind === "array" && init.items[0])
          goElemVars.set(o.name, inferGoType(init.items[0]));
        const t = o.type as Type | undefined;
        if (t?.kind === "array") goElemVars.set(o.name, goType(t.of));
      }
      Object.values(o).forEach(scanElem);
    };
    scanElem(module);
    const declared = new Set<string>();
    let stmtOpts: StmtOpts;

    const expr = (e: Expr): string => {
      switch (e.kind) {
        case "int": case "float": return String(e.value);
        case "bool": return e.value ? "true" : "false";
        case "string": return JSON.stringify(e.value);
        case "null": return "nil";
        case "name": return e.name;
        case "interp": {
          flags.fmt = true;
          const fmt = e.parts.map((x) =>
            typeof x === "string" ? x.replace(/%/g, "%%") : "%v").join("");
          const args = e.parts.filter((x) => typeof x !== "string") as Expr[];
          return `fmt.Sprintf(${JSON.stringify(fmt)}${args.length ? ", " + args.map(expr).join(", ") : ""})`;
        }
        case "array": {
          if (e.items.some(isSpread)) {
            losses.t1("go/spread", "spread array lowered to append chain");
            const parts: string[] = [];
            let run: Expr[] = [];
            for (const i of e.items) {
              if (isSpread(i)) {
                if (run.length) { parts.push(expr({ kind: "array", items: run })); run = []; }
                parts.push(expr(spreadArg(i)));
              } else run.push(i);
            }
            if (run.length) parts.push(expr({ kind: "array", items: run }));
            return parts.reduce((a, b) => `append(${a}, ${b}...)`);
          }
          const elem = e.items[0] ? inferGoType(e.items[0]) : "interface{}";
          return `[]${elem}{${e.items.map(expr).join(", ")}}`;
        }
        case "ternary": {
          losses.t1("go/ternary", "ternary lowered to immediately-called func; result type is interface{}");
          return `func() interface{} { if ${expr(e.cond)} { return ${expr(e.then)} }; return ${expr(e.else)} }()`;
        }
        case "map": {
          if (e.entries.some(isSpreadEntry)) {
            losses.t1("go/spread", "map spread lowered to base map; merged entries dropped");
            return expr(e.entries.find(isSpreadEntry)!.value);
          }
          const kt = e.entries[0] ? inferGoType(e.entries[0].key) : "string";
          const vt = e.entries[0] ? inferGoType(e.entries[0].value) : "interface{}";
          return `map[${kt}]${vt}{${e.entries.map(({ key, value }) => `${expr(key)}: ${expr(value)}`).join(", ")}}`;
        }
        case "binary": {
          if (e.op === "**") {
            flags.math = true;
            return `math.Pow(float64(${expr(e.left)}), float64(${expr(e.right)}))`;
          }
          if (e.op === "??")
            return `func() interface{} { if ${expr(e.left)} != nil { return ${expr(e.left)} }; return ${expr(e.right)} }()`;
          if (e.op === "in" || e.op === "not in") {
            const isMap = e.right.kind === "map" ||
              (e.right.kind === "name" && goMapVars.has(e.right.name));
            if (isMap) {
              const c = `func() bool { _, __ok := ${expr(e.right)}[${expr(e.left)}]; return __ok }()`;
              return e.op === "in" ? c : `!${c}`;
            }
            if (e.right.kind === "array") {
              const c = `func() bool { for _, __x := range ${expr(e.right)} { if __x == ${expr(e.left)} { return true } }; return false }()`;
              return e.op === "in" ? c : `!${c}`;
            }
            flags.strings = true;
            const c = `strings.Contains(${expr(e.right)}, ${expr(e.left)})`;
            return e.op === "in" ? c : `!${c}`;
          }
          if (e.op === "instanceof")
            return `func() bool { _, __ok := ${expr(e.left)}.(${expr(e.right)}); return __ok }()`;
          if (e.op === "is" || e.op === "is not")
            return `(${expr(e.left)} ${e.op === "is" ? "==" : "!="} ${expr(e.right)})`;
          if (e.op === ":=") return `(${expr(e.left)} = ${expr(e.right)})`;
          if (e.op === "mod")
            return `(((${expr(e.left)} % ${expr(e.right)}) + ${expr(e.right)}) % ${expr(e.right)})`;
          if (e.op === ">>>")
            return `((uint32(${expr(e.left)}) >> (uint32(${expr(e.right)}) % 32)))`;
          if (["post++", "post--", "pre++", "pre--"].includes(e.op))
            return `${expr(e.left)} ${e.op.endsWith("++") ? "+=" : "-="} 1`;
          const op = e.op === "//" ? "/" : e.op === "===" ? "==" : e.op === "!==" ? "!=" : e.op;
          if (op === "+=" || op === "-=") return `${expr(e.left)} ${op} ${expr(e.right)}`;
          return `(${expr(e.left)} ${op} ${expr(e.right)})`;
        }
        case "unary": return `${e.op === "~" ? "^" : e.op}${expr(e.expr)}`;
        case "call": {
          const flat = flattenName(e.callee);
          const args = e.args.map((a) => isSpread(a) ? `${expr(spreadArg(a))}...` : expr(a)).join(", ");
          if (flat === "print" || flat === "fmt.Println" || flat === "fmt.Print") {
            flags.fmt = true;
            return `fmt.Println(${args})`;
          }
          if (flat === "__append" && e.args[0])
            return `append(${expr(e.args[0])}${e.args.length > 1 ? ", " + e.args.slice(1).map((a) =>
              isSpread(a) ? `${expr(spreadArg(a))}...` : expr(a)).join(", ") : ""})`;
          if (flat === "__at" && e.args[0] && e.args[1])
            return `${expr(e.args[0])}[len(${expr(e.args[0])}) + (${expr(e.args[1])})]`;
          if (flat === "__has" && e.args[0] && e.args[1])
            return `func() bool { _, __ok := ${expr(e.args[0])}[${expr(e.args[1])}]; return __ok }()`;
          if (flat === "__repeat" && e.args[0] && e.args[1]) {
            flags.strings = true;
            return `strings.Repeat(${expr(e.args[0])}, ${expr(e.args[1])})`;
          }
          if (flat === "__arrayOf" && e.args[0])
            return `make([]interface{}, ${expr(e.args[0])})`;
          if (flat === "str") { flags.fmt = true; return `fmt.Sprint(${args})`; }
          if (flat === "int") return `int64(${args})`;
          if (flat === "float") return `float64(${args})`;
          if (flat === "bool") return e.args[0] ? expr(e.args[0]) : "false";
          if (flat === "slice" && e.args.length >= 3) {
            const part = (x: Expr) => x.kind === "null" ? "" : expr(x);
            return `${expr(e.args[0]!)}[${part(e.args[1]!)}:${part(e.args[2]!)}]`;
          }
          if (flat === "sorted" && e.args[0]) {
            const { pos, kw } = splitKwargs(e.args);
            const rev = kw.get("reverse"), key = kw.get("key");
            if (key && key.kind !== "null")
              losses.t2("go/sorted-key",
                "sorted(key=...) has no exact Go form in this subset");
            flags.sort = true;
            const elem = pos[0]?.kind === "array" && pos[0].items[0]
              ? inferGoType(pos[0].items[0])
              : pos[0]?.kind === "name"
                ? goElemVars.get(pos[0].name) ?? "interface{}"
                : "interface{}";
            if (elem === "interface{}")
              losses.t1("go/sorted", "sorted() element type unknown; result is []interface{}");
            const less = rev?.kind === "bool" && rev.value
              ? "__v[__j] < __v[__i]" : "__v[__i] < __v[__j]";
            const revCheck = rev && rev.kind !== "bool"
              ? `if ${expr(rev)} { sort.Slice(__v, func(__i, __j int) bool { return __v[__j] < __v[__i] }) } else `
              : "";
            return `func() []${elem} { __v := append([]${elem}{}, ${expr(pos[0]!)}...); ` +
              `${revCheck}sort.Slice(__v, func(__i, __j int) bool { return ${less} }); return __v }()`;
          }
          if ((flat === "any" || flat === "all") && e.args[0]) {
            losses.t1(`go/${flat}`, `${flat}() assumes bool elements`);
            return flat === "any"
              ? `func() bool { for _, __x := range ${expr(e.args[0])} { if __x { return true } }; return false }()`
              : `func() bool { for _, __x := range ${expr(e.args[0])} { if !__x { return false } }; return true }()`;
          }
          if (flat === "divmod" && e.args[0] && e.args[1])
            return `func() []int64 { __a, __b := int64(${expr(e.args[0])}), int64(${expr(e.args[1])}); ` +
              `__r := ((__a % __b) + __b) % __b; return []int64{(__a - __r) / __b, __r} }()`;
          if (flat === "isinstance") {
            losses.t2("go/isinstance",
              "isinstance() type test has no exact Go form in this subset");
            return "false";
          }
          if (flat?.startsWith("fmt.")) flags.fmt = true;
          if (flat?.startsWith("math.")) flags.math = true;
          if (e.callee.kind === "member") {
            const obj = expr(e.callee.object);
            const str = (fn: string, rest: string) => { flags.strings = true; return `strings.${fn}(${rest})`; };
            switch (e.callee.name) {
              case "split":
                if (!e.args.length) return str("Fields", obj);
                return e.args[1]
                  ? str("SplitN", `${obj}, ${expr(e.args[0]!)}, int(${expr(e.args[1])}) + 1`)
                  : str("Split", `${obj}, ${args}`);
              case "join": return str("Join", `${obj}, ${args}`);
              case "upper": return str("ToUpper", obj);
              case "lower": return str("ToLower", obj);
              case "trim": return str("TrimSpace", obj);
              case "contains": return str("Contains", `${obj}, ${args}`);
              case "startsWith": return str("HasPrefix", `${obj}, ${args}`);
              case "endsWith": return str("HasSuffix", `${obj}, ${args}`);
              case "replace": return str("ReplaceAll", `${obj}, ${args}`);
              case "append": case "appendVoid": return `append(${obj}${args ? ", " + args : ""})`;
              case "sortNumeric": flags.sort = true; return `sort.Slice(${obj}, func(__i, __j int) bool { return ${obj}[__i] < ${obj}[__j] })`;
              case "toString": flags.fmt = true; return `fmt.Sprint(${obj})`;
              case "map": case "filter": case "find": case "some": case "every": {
                losses.t1("go/iterator", `${e.callee.name} lowered to loop IIFE`);
                const f = e.args[0];
                const v = f?.kind === "lambda" && f.params[0] ? f.params[0].name : "__x";
                const body = f?.kind === "lambda" && !Array.isArray(f.body) ? expr(f.body) : `${expr(f!)}(${v})`;
                switch (e.callee.name) {
                  case "map": return `func() []interface{} { __out := []interface{}{}; for _, ${v} := range ${obj} { __out = append(__out, ${body}) }; return __out }()`;
                  case "filter": return `func() []interface{} { __out := []interface{}{}; for _, ${v} := range ${obj} { if ${body} { __out = append(__out, ${v}) } }; return __out }()`;
                  case "find": return `func() interface{} { for _, ${v} := range ${obj} { if ${body} { return ${v} } }; return nil }()`;
                  case "some": return `func() bool { for _, ${v} := range ${obj} { if ${body} { return true } }; return false }()`;
                  case "every": return `func() bool { for _, ${v} := range ${obj} { if !(${body}) { return false } }; return true }()`;
                }
                return obj;
              }
              case "getOrDefault": return e.args.length > 1
                ? `func() interface{} { if __v, __ok := ${obj}[${expr(e.args[0]!)}]; __ok { return __v }; return ${expr(e.args[1]!)} }()`
                : `${obj}[${args}]`;
              case "repeat": return str("Repeat", `${obj}, ${args}`);
              case "indexOf": return str("Index", `${obj}, ${args}`);
              case "keys": losses.t1("go/keys", "keys() lowered to map itself; iterate with range"); return obj;
              case "values": losses.t1("go/values", "values() lowered to map itself; iterate with range"); return obj;
              case "items": case "entries": losses.t1("go/items", "items() lowered to map itself; iterate with range"); return obj;
              case "slice": {
                const from = e.args[0] ? expr(e.args[0]) : "";
                const to = e.args[1] ? expr(e.args[1]) : "";
                return `${obj}[${from}:${to}]`;
              }
            }
          }
          return `${expr(e.callee)}(${args})`;
        }
        case "member":
          if (e.name === "length") return `len(${expr(e.object)})`;
          if (e.optional) {
            losses.t1("go/optional-chain", "optional chaining lowered to plain member access");
            return `${expr(e.object)}.${e.name}`;
          }
          return `${expr(e.object)}.${e.name}`;
        case "index": return `${expr(e.object)}[${expr(e.index)}]`;
        case "lambda": {
          const saved = new Set(declared);
          e.params.forEach((x) => declared.add(x.name));
          const params = e.params.map((x) => `${x.name} ${x.variadic && x.type?.kind === "array" ? `...${goType(x.type.of)}` : goType(x.type)}`).join(", ");
          const ret = e.ret && e.ret.kind !== "void" ? ` ${goType(e.ret)}` : "";
          const body = Array.isArray(e.body)
            ? (e.body.length ? `\n${indent(stmtsStr(e.body, stmtOpts))}\n` : "")
            : `\n${indent(`return ${expr(e.body)}`)}\n`;
          declared.clear(); saved.forEach((x) => declared.add(x));
          return `func(${params})${ret} {${body}}`;
        }
        case "new": {
          const name = e.callee.kind === "name" ? e.callee.name : expr(e.callee);
          losses.t1("go/new", `new ${name}(...) bridged as &${name}{...} composite literal`);
          return e.fields?.length
            ? `&${name}{${e.fields.map((f, i) => `${f}: ${expr(e.args[i]!)}`).join(", ")}}`
            : `&${name}{${e.args.map((a) => isSpread(a) ? expr(spreadArg(a)) : expr(a)).join(", ")}}`;
        }
        case "await": return expr(e.expr);
        case "native": return `/* slop T2 native ${e.lang}: ${e.source} */`;
      }
    };

    // composite literal using the declared type when it is known
    const initExpr = (init: Expr, type?: Type): string => {
      if (type?.kind === "array" && init.kind === "array")
        return `${goType(type)}{${init.items.map(expr).join(", ")}}`;
      if (type?.kind === "map" && init.kind === "map")
        return `${goType(type)}{${init.entries.map(({ key, value }) => `${expr(key)}: ${expr(value)}`).join(", ")}}`;
      return expr(init);
    };

    stmtOpts = {
      expr, type: goType, semi: "",
      letDecl: (s) => {
        if (!s.mutable && s.init)
          return `const ${s.name}${s.type ? " " + goType(s.type) : ""} = ${initExpr(s.init, s.type)}`;
        if (declared.has(s.name) && s.init && !s.type)
          return `${s.name} = ${expr(s.init)}`; // reassignment, not redeclaration
        declared.add(s.name);
        if (s.type && s.init &&
            ((s.type.kind === "array" && s.init.kind === "array") ||
             (s.type.kind === "map" && s.init.kind === "map")))
          return `${s.name} := ${initExpr(s.init, s.type)}`;
        if (s.type) return `var ${s.name} ${goType(s.type)}${s.init ? ` = ${initExpr(s.init, s.type)}` : ""}`;
        if (s.init) return `${s.name} := ${expr(s.init)}`;
        return `var ${s.name} interface{}`;
      },
      ifStmt: (c, t, e) =>
        `if ${c} {\n${indent(t)}\n}${e ? ` else {\n${indent(e)}\n}` : ""}`,
      whileStmt: (c, b) => `for ${c} {\n${indent(b)}\n}`,
      forRange: (s, b) => {
        declared.add(s.name);
        return `for ${s.name} := ${expr(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to)}; ${s.name}++ {\n${indent(b)}\n}`;
      },
      forEach: (s, b) => {
        declared.add(s.name);
        if (s.keyName) declared.add(s.keyName);
        if (s.keyName) return `for ${s.keyName}, ${s.name} := range ${expr(s.iter)} {\n${indent(b)}\n}`;
        if (s.keyKind === "key") return `for ${s.name} := range ${expr(s.iter)} {\n${indent(b)}\n}`;
        return `for _, ${s.name} := range ${expr(s.iter)} {\n${indent(b)}\n}`;
      },
      comment: (text) => `// ${text}`,
      tryStmt: (s, b, c, f) => {
        losses.t1("go/try", "try/catch bridged as deferred recover; finally runs inline after");
        const recover = c !== undefined
          ? `defer func() { if r := recover(); r != nil { ${s.catchName ?? "e"} := r; _ = ${s.catchName ?? "e"}; ${c.replace(/\n/g, "; ")} } }()\n` : "";
        return `func() {\n${indent(recover + b)}\n}()${f ? `\n${f}` : ""}`;
      },
      throwStmt: (s, v) => `panic(${v || '"error"'})`,
      forC: (s, b, o) => {
        const init = s.init ? stmtStr(s.init, o) : "";
        let step = "";
        if (s.step?.kind === "assign" && s.step.value.kind === "int" && s.step.value.value === 1 &&
            (s.step.op === "+=" || s.step.op === "-="))
          step = `${expr(s.step.target)}${s.step.op === "+=" ? "++" : "--"}`;
        else if (s.step) step = stmtStr(s.step, o);
        return `for ${init}; ${s.cond ? expr(s.cond) : ""}; ${step} {\n${indent(b)}\n}`;
      },
    };

    // split _main fragments merge into one main (never two)
    // Nested-decl markers -> Go local declarations (core generic marker
    // rendering is not Go syntax and must not leak).
    const lowerMarkers = (ss: Stmt[]): Stmt[] => ss.flatMap((s): Stmt[] => {
      const rec = (b: Stmt[]) => lowerMarkers(b);
      switch (s.kind) {
        case "expr": {
          const mk = markerInfo(s.expr);
          if (!mk) return [s];
          losses.t1(`go/nested-${mk.kind}`,
            `nested ${mk.kind} ${mk.name} lowered to local declarations`);
          if (mk.kind === "enum")
            return mk.variants.map((v, i) => ({ kind: "let" as const,
              name: v.name, mutable: false,
              init: v.value.kind !== "null" ? v.value
                : { kind: "int" as const, value: i } }));
          return [
            { kind: "comment", text: `${mk.kind} ${mk.name}${mk.extends ? ` extends ${mk.extends}` : ""}` },
            ...mk.methods.map((m) => ({ kind: "let" as const,
              name: `${mk.name}_${m.name}`, mutable: false,
              init: { ...m.lambda, body: Array.isArray(m.lambda.body) &&
                !m.lambda.body.length
                ? [{ kind: "throw" as const,
                    value: { kind: "string" as const, value: "not implemented" } }]
                : m.lambda.body } })),
          ];
        }
        case "if": return [{ ...s, then: rec(s.then),
          else: s.else ? rec(s.else) : undefined }];
        case "while": case "forRange": case "forEach": case "forC":
          return [{ ...s, body: rec(s.body) }];
        case "try": return [{ ...s, body: rec(s.body),
          catchBody: s.catchBody ? rec(s.catchBody) : undefined,
          catches: s.catches?.map((c) => ({ ...c, body: rec(c.body) })),
          finallyBody: s.finallyBody ? rec(s.finallyBody) : undefined }];
        default: return [s];
      }
    });
    const decls = mergeMainDecls(module.decls).map((d) =>
      d.kind === "fn" ? { ...d, body: lowerMarkers(d.body) }
      : d.kind === "class" ? { ...d, methods: d.methods.map((m) =>
          ({ ...m, body: lowerMarkers(m.body) })) }
      : d);

    const imports: { source: string; alias?: string; names?: string[] }[] = [];
    const out: string[] = [];
    for (const d of decls) {
      switch (d.kind) {
        case "import":
          imports.push({ source: d.source, alias: d.alias, names: d.names });
          break;
        case "fn": {
          if (d.async) losses.t1("go/async", `async func ${d.name} emitted as plain func; goroutine model is native-only`);
          declared.clear();
          d.params.forEach((x) => declared.add(x.name));
          const params = d.params.map((x) => {
            if (x.default) losses.t1("go/default-param", `default value for ${x.name} dropped; Go has no default parameters`);
            return `${x.name} ${x.variadic && x.type?.kind === "array" ? `...${goType(x.type.of)}` : goType(x.type)}`;
          }).join(", ");
          const ret = d.ret && d.ret.kind !== "void" ? ` ${goType(d.ret)}` : "";
          const name = d.name === "_main" ? "main" : d.name;
          const tp = d.typeParams?.length ? `[${d.typeParams.map((t) => `${t} any`).join(", ")}]` : "";
          out.push(d.body.length
            ? `func ${name}${tp}(${params})${ret} {\n${indent(stmtsStr(d.body, stmtOpts))}\n}`
            : `func ${name}${tp}(${params})${ret} {}`);
          break;
        }
        case "struct":
          out.push(d.fields.length
            ? `type ${d.name} struct {\n${d.fields.map((f) => `\t${f.name} ${goType(f.type)}`).join("\n")}\n}`
            : `type ${d.name} struct{}`);
          break;
        case "class": {
          if (isInterfaceClass(d)) {
            const members = [
              ...(d.extends ? [`\t${d.extends}`] : []),
              ...d.methods.map((m) => `\t${m.name}(${m.params.map((x) => `${x.name} ${x.variadic && x.type?.kind === "array" ? `...${goType(x.type.of)}` : goType(x.type)}`).join(", ")})${m.ret && m.ret.kind !== "void" ? " " + goType(m.ret) : ""}`),
            ];
            out.push(`type ${d.name} interface {\n${members.join("\n")}\n}`);
            break;
          }
          if (d.methods.some((m) => m.async))
            losses.t1("go/async", "async method emitted as plain method; goroutine model is native-only");
          const tp = d.typeParams?.length ? `[${d.typeParams.map((t) => `${t} any`).join(", ")}]` : "";
          out.push(d.fields.length
            ? `type ${d.name}${tp} struct {\n${d.fields.map((f) => `\t${f.name} ${goType(f.type)}`).join("\n")}\n}`
            : `type ${d.name}${tp} struct{}`);
          for (const m of d.methods) {
            if (m.isConstructor) {
              losses.t1("go/constructor", `constructor of ${d.name} bridged as New${d.name} factory`);
              const params = m.params.map((x) => `${x.name} ${x.variadic && x.type?.kind === "array" ? `...${goType(x.type.of)}` : goType(x.type)}`).join(", ");
              out.push(`func New${d.name}(${params}) *${d.name} {\n${indent(`this := &${d.name}{}\n${stmtsStr(m.body, stmtOpts)}\nreturn this`)}\n}`);
            } else {
              const params = m.params.map((x) => `${x.name} ${x.variadic && x.type?.kind === "array" ? `...${goType(x.type.of)}` : goType(x.type)}`).join(", ");
              const ret = m.ret && m.ret.kind !== "void" ? ` ${goType(m.ret)}` : "";
              out.push(`func (this *${d.name}) ${m.name}(${params})${ret} {\n${indent(stmtsStr(m.body, stmtOpts))}\n}`);
            }
          }
          break;
        }
        case "enum":
          out.push(`type ${d.name} int64\n\nconst (\n${d.variants.map((v, i) =>
            `\t${v} ${d.name} = ${i === 0 ? "iota" : i}`).join("\n")}\n)`);
          break;
        case "const":
          out.push(`const ${d.name}${d.type ? " " + goType(d.type) : ""} = ${initExpr(d.value, d.type)}`);
          break;
        case "alias":
          out.push(`type ${d.name} = ${goType(d.type)}`);
          break;
        case "comment":
          out.push(`// ${d.text}`);
          break;
        case "native":
          out.push(`// slop T2 native ${d.lang}: ${d.source}`);
          break;
      }
    }

    // imports: fmt/math when used; drop (with T1) unused or non-Go paths,
    // since Go refuses unused imports.
    const body = out.join("\n\n");
    if (flags.fmt && !imports.some((x) => x.source === "fmt")) imports.push({ source: "fmt" });
    if (flags.math && !imports.some((x) => x.source === "math")) imports.push({ source: "math" });
    if (flags.strings && !imports.some((x) => x.source === "strings")) imports.push({ source: "strings" });
    if (flags.sort && !imports.some((x) => x.source === "sort")) imports.push({ source: "sort" });
    const importLines: string[] = [];
    const dropped: string[] = [];
    for (const imp of imports) {
      const seg = imp.alias ?? imp.source.split("/").pop()!;
      const used = imp.source === "fmt" && flags.fmt || imp.source === "math" && flags.math ||
        imp.source === "strings" && flags.strings ||
        imp.alias === "_" || imp.alias === "." ||
        body.includes(`${seg}.`) ||
        (imp.names ?? []).some((n) => new RegExp(`\\b${n}\\b`).test(body));
      if (/^\.\.?\//.test(imp.source) || /\s/.test(imp.source)) {
        losses.t1("go/import", `import "${imp.source}" is not a Go package path; dropped`);
        dropped.push(`// slop T1 dropped import "${imp.source}"`);
      } else if (!used) {
        losses.t1("go/unused-import", `import "${imp.source}" unused in emitted Go; dropped (Go rejects unused imports)`);
        dropped.push(`// slop T1 dropped unused import "${imp.source}"`);
      } else {
        if (imp.names?.length)
          losses.t1("go/import", `named imports from "${imp.source}" bridged as package import`);
        importLines.push(`${imp.alias ? imp.alias + " " : ""}${JSON.stringify(imp.source)}`);
      }
    }
    importLines.sort();
    const header = ["package main"];
    if (importLines.length === 1) header.push(`import ${importLines[0]}`);
    else if (importLines.length > 1)
      header.push(`import (\n${importLines.map((l) => `\t${l}`).join("\n")}\n)`);
    header.push(...dropped);
    const code = header.join("\n\n") + (body ? `\n\n${body}\n` : "\n");
    return { code, losses };
  },
});

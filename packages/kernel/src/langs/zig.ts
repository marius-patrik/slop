// Zig preset. Lift: const/var/fn/pub fn/struct/enum (const X = struct/enum),
// if/while/for captures, ranges, std.debug.print <-> print, @import,
// optionals ?T, slices []const u8 = string, ArrayList/StringHashMap.
// switch / error unions / try / catch / defer / comptime / asm / unknown
// @builtins: T2 loss entries, never silent drops. No local zig compiler in
// the dev environment: emit is textually tested, compile-unverified.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { lex, Parser } from "../parse";
import { definePreset } from "../preset";
import { indent } from "../emit";

type Ctx = { losses: Losses; types: Set<string>; variants: Set<string> };

function t1(l: Losses, construct: string, message: string) {
  if (!l.entries.some((e) => e.tier === "T1" && e.construct === construct && e.message === message))
    l.t1(construct, message);
}
function t2(l: Losses, construct: string, message: string) {
  if (!l.entries.some((e) => e.tier === "T2" && e.construct === construct && e.message === message))
    l.t2(construct, message);
}

// ---------- preprocessing ----------
// Multiline strings (\\ lines) joined, @"quoted idents" sanitised, hex/bin
// decimalised (shared lexer parseInt()s 0x.. to 0), char literals to code
// points, `.*` deref and `.?` optional-unwrap normalised away (T1).
function preprocess(src: string, ctx: Ctx): string {
  const l = ctx.losses;
  const lines = src.split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.match(/^(\s*)\\\\(.*)$/);
    if (!m) { kept.push(lines[i]!); continue; }
    const parts = [m[2]!];
    while (i + 1 < lines.length) {
      const n = lines[i + 1]!.match(/^\s*\\\\(.*)$/);
      if (!n) break;
      parts.push(n[1]!); i++;
    }
    kept.push(m[1] + JSON.stringify(parts.join("\n")));
  }
  let s = kept.join("\n");
  s = s.replace(/@"([^"]*)"/g, (_m, name: string) => {
    t1(l, "zig/quoted-ident", `@"${name}" sanitised to a plain identifier`);
    return name.replace(/[^A-Za-z0-9_]/g, "_");
  });
  let out = "", code = "", i = 0;
  const flush = () => {
    let c = code;
    if (c.includes(".*")) t1(l, "zig/deref", ".* dereference bridged; aliasing not preserved");
    if (c.includes(".?")) t1(l, "zig/optional-unwrap", ".? unwrap bridged; null case not checked");
    c = c.replace(/\.\*/g, "").replace(/\.\?/g, "");
    c = c.replace(/\b0[xX]([0-9a-fA-F_]+)\b/g, (_m, h: string) => String(parseInt(h.replace(/_/g, ""), 16)));
    c = c.replace(/\b0[bB]([01_]+)\b/g, (_m, h: string) => String(parseInt(h.replace(/_/g, ""), 2)));
    c = c.replace(/\b0[oO]([0-7_]+)\b/g, (_m, h: string) => String(parseInt(h.replace(/_/g, ""), 8)));
    out += c; code = "";
  };
  while (i < s.length) {
    const rest = s.slice(i);
    let m: RegExpMatchArray | null;
    if (rest.startsWith("//")) {
      flush(); const end = s.indexOf("\n", i), stop = end < 0 ? s.length : end;
      out += s.slice(i, stop); i = stop;
    } else if (s[i] === '"') {
      flush(); let j = i + 1;
      while (j < s.length && s[j] !== '"') { if (s[j] === "\\") j++; j++; }
      out += s.slice(i, Math.min(j + 1, s.length)); i = Math.min(j + 1, s.length);
    } else if ((m = rest.match(/^'(\\.|[^'\\])'/))) {
      flush();
      const inner = m[1]!;
      const codePt = inner.startsWith("\\")
        ? ({ n: 10, t: 9, r: 13, "0": 0, "\\": 92, "'": 39, '"': 34 } as Record<string, number>)[inner[1]!] ?? inner.charCodeAt(1)
        : inner.charCodeAt(0);
      out += String(codePt); i += m[0].length;
    } else { code += s[i]; i++; }
  }
  flush();
  return out;
}

// ---------- types ----------
const INT_TYPES = new Set([
  "i8", "i16", "i32", "i64", "i128", "isize", "c_short", "c_int", "c_long", "c_longlong",
  "comptime_int",
]);
const UINT_TYPES = new Set([
  "u8", "u16", "u32", "u64", "u128", "usize", "c_ushort", "c_uint", "c_ulong", "c_ulonglong",
]);
const FLOAT_TYPES = new Set(["f16", "f32", "f64", "f80", "f128", "comptime_float", "c_longdouble"]);

function skipBalanced(p: Parser, open: string, close: string) {
  p.expect(open);
  let depth = 1;
  while (!p.eof() && depth > 0) {
    const t = p.next();
    if (t.value === open) depth++;
    else if (t.value === close) depth--;
  }
}

function parseZigType(p: Parser, ctx: Ctx): Type {
  const l = ctx.losses;
  const v = p.peek().value;
  if (p.match("?")) return T.option(parseZigType(p, ctx));
  if (p.match("!")) { // !T inferred error union
    t2(l, "zig/error-union", "error union !T is native-only; lowered to T");
    return parseZigType(p, ctx);
  }
  if (p.match("*")) {
    p.match("const"); p.match("volatile"); p.match("allowzero");
    if (p.is("align")) { p.next(); skipBalanced(p, "(", ")"); }
    const inner = parseZigType(p, ctx);
    if (inner.kind === "named" && inner.name === "char") return T.string;
    t1(l, "zig/pointer", "*T pointer bridged as option; aliasing not preserved");
    return T.option(inner);
  }
  if (p.match("[")) {
    if (p.match("*")) { // [*]T / [*c]T many-pointer
      p.match("c"); p.expect("]");
      p.match("const");
      const inner = parseZigType(p, ctx);
      if (inner.kind === "named" && inner.name === "u8") return T.string;
      t1(l, "zig/pointer", "[*]T many-pointer bridged as array; length not preserved");
      return T.array(inner);
    }
    let fixed = false;
    if (!p.is("]")) { parseZigExpr(p, ctx); fixed = true; }
    p.expect("]");
    p.match("const"); p.match("volatile");
    if (p.is("align")) { p.next(); skipBalanced(p, "(", ")"); }
    const inner = parseZigType(p, ctx);
    if (inner.kind === "named" && inner.name === "u8") return T.string;
    if (fixed) t1(l, "zig/fixed-array", "[N]T lowered to array; length dropped");
    return T.array(inner);
  }
  if (["struct", "enum", "union", "opaque", "packed", "extern"].includes(v)) {
    // anonymous type in type position: consume its body
    while (["packed", "extern"].includes(p.peek().value)) p.next();
    const kw = p.next().value;
    if (p.is("(")) skipBalanced(p, "(", ")"); // union(enum) / enum(u8)
    if (p.is("{")) skipBalanced(p, "{", "}");
    t2(l, "zig/anonymous-type", `anonymous ${kw} type is native-only`);
    return T.named(kw);
  }
  if (v === "fn") {
    p.next();
    if (p.is("callconv")) { p.next(); skipBalanced(p, "(", ")"); }
    const params = parseZigParams(p, ctx).map((pp) => pp.type ?? T.any);
    const ret = parseZigType(p, ctx);
    return { kind: "fn", params, ret };
  }
  if (v === "error") {
    p.next();
    if (p.is("{")) skipBalanced(p, "{", "}");
    t2(l, "zig/error-set", "error set type is native-only");
    if (p.match("!")) return parseZigType(p, ctx);
    return T.named("anyerror");
  }
  let name = p.next().value;
  // qualified ns.Type / std.ArrayList(T)
  const segs = [name];
  while (p.is(".") && p.peek(1).kind === "ident") { p.next(); segs.push(p.next().value); }
  name = segs.join(".");
  if (p.match("!")) { // E!T error union
    t2(l, "zig/error-union", "error union E!T is native-only; lowered to T");
    return parseZigType(p, ctx);
  }
  if (segs[0] === "std" && p.is("(")) {
    const last = segs[segs.length - 1]!;
    p.next();
    const args: Type[] = [];
    if (!p.is(")")) do {
      // non-type args (allocator/comparator) skipped
      if (p.peek().kind === "num") { p.next(); args.push(T.int); }
      else args.push(parseZigType(p, ctx));
    } while (p.match(","));
    p.expect(")");
    switch (last) {
      case "ArrayList": case "ArrayListUnmanaged": case "BoundedArray":
        if (last !== "ArrayList") t1(l, "zig/container", `std.${last} bridged as array`);
        return T.array(args[0] ?? T.any);
      case "StringHashMap": case "StringHashMapUnmanaged":
        return T.map(T.string, args[0] ?? T.any);
      case "AutoHashMap": case "AutoHashMapUnmanaged": case "HashMap":
        return T.map(args[0] ?? T.string, args[1] ?? T.any);
      default:
        t1(l, "zig/std-type", `std.${last}(...) kept as named type`);
        return T.named(name, args);
    }
  }
  if (p.is("(")) { // generic type constructor Foo(T)
    p.next();
    const args: Type[] = [];
    if (!p.is(")")) do { args.push(parseZigType(p, ctx)); } while (p.match(","));
    p.expect(")");
    t1(l, "zig/generic-type", `generic type ${name}(...) kept as named type`);
    return T.named(name, args);
  }
  if (INT_TYPES.has(name)) return T.int;
  if (UINT_TYPES.has(name)) {
    if (name !== "u8") t1(l, "zig/unsigned", `${name} lowered to signed int; range not preserved`);
    return name === "u8" ? T.named("u8") : T.int;
  }
  if (FLOAT_TYPES.has(name)) return T.float;
  switch (name) {
    case "bool": return T.bool;
    case "void": return T.void;
    case "noreturn": t1(l, "zig/noreturn", "noreturn lowered to void"); return T.void;
    case "anytype": t1(l, "zig/anytype", "anytype lowered to any"); return T.any;
    case "type": t2(l, "zig/type-type", "type as a value is native-only"); return T.any;
    case "anyerror": t2(l, "zig/error-set", "anyerror is native-only"); return T.named(name);
    default: return T.named(name);
  }
}

function zigType(t: Type | undefined, losses: Losses): string {
  if (!t) return "i64";
  switch (t.kind) {
    case "int": return "i64";
    case "float": return "f64";
    case "bool": return "bool";
    case "string": return "[]const u8";
    case "void": return "void";
    case "any": t1(losses, "zig/any", "any emitted as anytype-shaped i64"); return "i64";
    case "array": return `[]const ${zigType(t.of, losses)}`;
    case "map":
      return t.key.kind === "string"
        ? `std.StringHashMap(${zigType(t.value, losses)})`
        : `std.AutoHashMap(${zigType(t.key, losses)}, ${zigType(t.value, losses)})`;
    case "option": return `?${zigType(t.of, losses)}`;
    case "named":
      return t.args?.length
        ? `${t.name}(${t.args.map((a) => zigType(a, losses)).join(", ")})` : t.name;
    case "fn":
      return `*const fn (${t.params.map((x) => zigType(x, losses)).join(", ")}) ${zigType(t.ret, losses)}`;
  }
}

// ---------- lift: expressions ----------
const BIN_PREC: Record<string, number> = {
  "or": 1, "and": 2, "==": 3, "!=": 3, "<": 4, "<=": 4, ">": 4, ">=": 4,
  "|": 5, "^": 6, "&": 7, "<<": 8, ">>": 8, "+": 9, "-": 9, "++": 9,
  "*": 10, "/": 10, "%": 10, "**": 10, "..": 0,
};
const ASSIGN_OPS = new Set(["=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^="]);

function parseZigExpr(p: Parser, ctx: Ctx, minPrec = 0): Expr {
  let left = p.parseUnary();
  left = transformCall(left, ctx);
  for (;;) {
    const v = p.peek().value;
    if ((v === "orelse" || v === "catch") && minPrec === 0) {
      p.next();
      if (p.match("|")) { // catch |err| ...
        if (p.peek().kind === "ident") p.next();
        p.expect("|");
      }
      const lossBefore = ctx.losses.entries.length;
      const right = parseZigExpr(p, ctx, 1);
      if (right.kind === "call" && right.callee.kind === "name" && right.callee.name === "panic" &&
          right.args[0]?.kind === "string" && right.args[0].value === "unreachable") {
        ctx.losses.entries.length = lossBefore; // drop the unreachable T2
        t1(ctx.losses, `zig/${v}-unreachable`, `${v} unreachable lowered to assertion; error/null case panics`);
        continue;
      }
      if (v === "catch") t2(ctx.losses, "zig/catch", "catch error handling is native-only; lowered to orelse");
      else t1(ctx.losses, "zig/orelse", "orelse lowered to ??");
      left = { kind: "binary", op: "??", left, right };
      continue;
    }
    const assign = ASSIGN_OPS.has(v) || ((v === "<<" || v === ">>") && p.peek(1).value === "=");
    if (assign && minPrec === 0) {
      const op = ASSIGN_OPS.has(v) ? p.next().value : p.next().value + p.next().value;
      left = { kind: "binary", op, left, right: parseZigExpr(p, ctx) };
      continue;
    }
    const prec = BIN_PREC[v];
    if (prec === undefined || prec < minPrec || p.peek().kind === "eof") return left;
    if (v === ".." && minPrec > 0) return left;
    p.next();
    let right: Expr;
    if (v === ".." && (p.is(")") || p.is("]") || p.is("|") || p.is(",") || p.is(";")))
      right = { kind: "name", name: "__open_end" }; // 0.. open range
    else right = parseZigExpr(p, ctx, prec + 1);
    const op = v === "and" ? "&&" : v === "or" ? "||" : v;
    left = { kind: "binary", op, left, right };
  }
}

function parseZigArgs(p: Parser, ctx: Ctx): Expr[] {
  p.expect("(");
  const args: Expr[] = [];
  if (!p.is(")")) do { args.push(parseZigExpr(p, ctx)); } while (p.match(","));
  p.expect(")");
  return args;
}

const flatName = (e: Expr): string | null =>
  e.kind === "name" ? e.name
  : e.kind === "member" ? (flatName(e.object) ? `${flatName(e.object)}.${e.name}` : null) : null;

/** std.debug.print(fmt, .{args}) -> print(interp); ArrayList.init -> [] etc. */
function transformCall(e: Expr, ctx: Ctx): Expr {
  if (e.kind === "member" && e.name === "len")
    return { kind: "call", callee: { kind: "name", name: "len" }, args: [transformCall(e.object, ctx)] };
  if (e.kind === "member" && e.name === "items") {
    t1(ctx.losses, "zig/items", ".items slice lowered to the container itself");
    return transformCall(e.object, ctx);
  }
  if (e.kind === "index")
    return { ...e, object: transformCall(e.object, ctx) };
  if (e.kind !== "call") return e;
  const flat = flatName(e.callee);
  const l = ctx.losses;
  if ((flat === "std.debug.print" || flat?.endsWith(".print")) &&
      e.args[0]?.kind === "string" && e.args[1]?.kind === "array") {
    return printFromZigFormat(e.args[0].value, e.args[1].items, ctx);
  }
  if (flat === "std.mem.eql" && e.args.length === 3) {
    t1(l, "zig/mem-eql", "std.mem.eql lowered to ==");
    return { kind: "binary", op: "==", left: e.args[1]!, right: e.args[2]! };
  }
  if (flat === "std.math.pow" && e.args.length === 3) {
    t1(l, "zig/math-pow", "std.math.pow lowered to **");
    return { kind: "binary", op: "**", left: e.args[1]!, right: e.args[2]! };
  }
  if (flat === "std.fmt.allocPrint" && e.args[1]?.kind === "string" && e.args[2]?.kind === "array") {
    t1(l, "zig/alloc-print", "allocPrint lowered to interpolation; allocator dropped");
    const parts = zigFormatParts(e.args[1].value, e.args[2].items, ctx);
    return { kind: "interp", parts };
  }
  if (flat === "std.process.exit") {
    t1(l, "zig/exit", "std.process.exit lowered to exit");
    return { kind: "call", callee: { kind: "name", name: "exit" }, args: e.args };
  }
  if (flat === "std.testing.expect" || flat === "std.debug.assert") {
    return { kind: "call", callee: { kind: "name", name: "assert" }, args: e.args };
  }
  // std.ArrayList(T).init(alloc) / std.StringHashMap(T).init(alloc)
  if (e.callee.kind === "member" && e.callee.name === "init" &&
      e.callee.object.kind === "call") {
    const ctor = flatName(e.callee.object.callee);
    if (ctor?.includes("HashMap")) {
      t1(l, "zig/container-init", `${ctor}.init lowered to empty map; allocator dropped`);
      return { kind: "map", entries: [] };
    }
    if (ctor?.includes("ArrayList")) {
      t1(l, "zig/container-init", `${ctor}.init lowered to empty array; allocator dropped`);
      return { kind: "array", items: [] };
    }
  }
  return e;
}

function zigFormatParts(fmt: string, args: Expr[], ctx: Ctx): (string | Expr)[] {
  const parts: (string | Expr)[] = [];
  let cur = "", ai = 0, i = 0;
  while (i < fmt.length) {
    if (fmt.startsWith("{{", i)) { cur += "{"; i += 2; continue; }
    if (fmt.startsWith("}}", i)) { cur += "}"; i += 2; continue; }
    if (fmt[i] === "{") {
      const end = fmt.indexOf("}", i);
      if (end < 0) { cur += fmt[i++]; continue; }
      const spec = fmt.slice(i + 1, end);
      if (spec && !["s", "d", "any", "x", "X", "b", "o", "e", "c", "u"].includes(spec))
        t1(ctx.losses, "zig/print-format", `format spec {${spec}} dropped in print lowering`);
      parts.push(cur); cur = "";
      parts.push(args[ai++] ?? { kind: "null" });
      i = end + 1;
      continue;
    }
    cur += fmt[i++];
  }
  parts.push(cur);
  return parts;
}

function printFromZigFormat(fmt: string, args: Expr[], ctx: Ctx): Expr {
  const hadNl = fmt.endsWith("\n");
  const body = hadNl ? fmt.slice(0, -1) : fmt;
  if (!hadNl) t1(ctx.losses, "zig/print-no-newline",
    "std.debug.print without trailing newline lowered to print (adds newline)");
  const parts = zigFormatParts(body, args, ctx);
  const arg: Expr = parts.length === 1 && typeof parts[0] === "string"
    ? { kind: "string", value: parts[0] } : { kind: "interp", parts };
  return { kind: "call", callee: { kind: "name", name: "print" }, args: [arg] };
}

function primaryHook(p: Parser, ctx: Ctx): Expr | null {
  const l = ctx.losses;
  const t = p.peek(), v = t.value;

  if (v === ".") {
    if (p.peek(1).value === "{") { // .{...} anonymous literal
      p.next(); p.next();
      const items: Expr[] = [], entries: { key: Expr; value: Expr }[] = [];
      let named = false;
      if (!p.is("}")) do {
        if (p.is(".") && p.peek(1).kind === "ident" && p.peek(2).value === "=") {
          p.next(); const name = p.ident(); p.expect("=");
          named = true;
          entries.push({ key: { kind: "string", value: name }, value: parseZigExpr(p, ctx) });
        } else items.push(parseZigExpr(p, ctx));
      } while (p.match(",") && !p.is("}"));
      p.expect("}");
      return named && !items.length ? { kind: "map", entries } : { kind: "array", items };
    }
    if (p.peek(1).kind === "ident") { // .variant enum literal
      p.next();
      const name = p.ident();
      ctx.variants.add(name);
      t1(l, "zig/enum-literal", `.${name} enum literal lowered to plain name`);
      return { kind: "name", name };
    }
    return null;
  }
  if (v === "[") { // [_]T{...} / [N]T{...} / []T{...} array literal
    const save = p.pos, saveLoss = l.entries.length;
    try {
      p.next();
      if (!p.is("]")) parseZigExpr(p, ctx); // _ or N
      p.expect("]");
      p.match("const");
      parseZigType(p, ctx);
      if (!p.is("{")) throw new Error("not array literal");
      p.next();
      const items: Expr[] = [];
      if (!p.is("}")) do { items.push(parseZigExpr(p, ctx)); } while (p.match(",") && !p.is("}"));
      p.expect("}");
      return { kind: "array", items };
    } catch { p.pos = save; l.entries.length = saveLoss; return null; }
  }
  if (v === "&" || v === "*") {
    p.next();
    t1(l, "zig/pointer", `${v === "&" ? "address-of &" : "dereference *"} bridged; aliasing not preserved`);
    return { kind: "unary", op: v, expr: p.parseUnary() };
  }
  if (t.kind !== "ident") return null;

  if (v === "try" || v === "comptime" || v === "nosuspend") {
    p.next();
    if (v === "try") t2(l, "zig/try", "try error propagation is native-only");
    else t1(l, `zig/${v}`, `${v} expression marker dropped`);
    return p.parseUnary();
  }
  if (v === "undefined") {
    p.next();
    t1(l, "zig/undefined", "undefined lowered to null");
    return { kind: "null" };
  }
  if (v === "unreachable") {
    p.next();
    t2(l, "zig/unreachable", "unreachable is native-only");
    return { kind: "call", callee: { kind: "name", name: "panic" },
      args: [{ kind: "string", value: "unreachable" }] };
  }
  if (v === "switch") { // switch expression -> nested ?:
    p.next();
    t2(l, "zig/switch", "switch has no IR equivalent; lowered to conditional chain");
    p.expect("(");
    const disc = parseZigExpr(p, ctx);
    p.expect(")");
    p.expect("{");
    let result: Expr = { kind: "null" };
    const arms: { values: Expr[] | null; value: Expr }[] = [];
    while (!p.eof() && !p.is("}")) {
      if (p.match("else")) {
        p.expect("=>");
        arms.push({ values: null, value: parseZigExpr(p, ctx) });
      } else {
        const values = [parseZigExpr(p, ctx)];
        while (p.match(",")) {
          if (p.is("=>")) break;
          values.push(parseZigExpr(p, ctx));
        }
        p.expect("=>");
        // arm body: block or expression
        let value: Expr;
        if (p.is("{")) {
          const body = parseBlock(p, ctx);
          const ret = body.find((s) => s.kind === "return" || s.kind === "expr");
          value = ret?.kind === "return" ? ret.value ?? { kind: "null" }
            : ret?.kind === "expr" ? ret.expr : { kind: "null" };
          if (p.match(":")) { /* labeled break value handled in block */ }
        } else value = parseZigExpr(p, ctx);
        arms.push({ values, value });
      }
      p.match(",");
    }
    p.expect("}");
    for (let i = arms.length - 1; i >= 0; i--) {
      const arm = arms[i]!;
      if (!arm.values) { result = arm.value; continue; }
      const cond = arm.values.map((val): Expr =>
        ({ kind: "binary", op: "==", left: disc, right: val }))
        .reduce((a, b) => ({ kind: "binary", op: "||", left: a, right: b }));
      result = { kind: "binary", op: "?:", left: cond,
        right: { kind: "binary", op: ":", left: arm.value, right: result } };
    }
    return result;
  }
  if (v === "if") { // if-expression: if (c) a else b
    p.next();
    p.expect("(");
    const cond = parseZigExpr(p, ctx);
    p.expect(")");
    const then = parseZigExpr(p, ctx);
    p.expect("else");
    const els = parseZigExpr(p, ctx);
    t1(l, "zig/if-expr", "if-expression lowered to ternary");
    return { kind: "binary", op: "?:", left: cond,
      right: { kind: "binary", op: ":", left: then, right: els } };
  }
  // struct literal Type{ .field = v, ... }
  if (p.peek(1).value === "{" && (ctx.types.has(v) || /^[A-Z]/.test(v)) &&
      (p.peek(2).value === "." || p.peek(2).value === "}")) {
    const name = p.next().value;
    p.next(); // {
    const entries: { key: Expr; value: Expr }[] = [];
    if (!p.is("}")) do {
      p.expect(".");
      const field = p.ident();
      p.expect("=");
      entries.push({ key: { kind: "string", value: field }, value: parseZigExpr(p, ctx) });
    } while (p.match(",") && !p.is("}"));
    p.expect("}");
    // keep constructor shape: call with map arg is lossy; use map + type name
    return { kind: "call", callee: { kind: "name", name },
      args: [{ kind: "map", entries }] };
  }
  return null;
}

/** @builtin calls: lexer gives `@` punct + ident. */
function builtinHook(p: Parser, ctx: Ctx): Expr | null {
  if (!p.is("@")) return null;
  const l = ctx.losses;
  p.next();
  const name = p.ident();
  switch (name) {
    case "import": {
      const args = parseZigArgs(p, ctx);
      return { kind: "call", callee: { kind: "name", name: "@import" }, args };
    }
    case "intCast": case "truncate": case "floatCast": {
      const args = parseZigArgs(p, ctx);
      t1(l, `zig/@${name}`, `@${name} lowered to int()/float() cast`);
      return { kind: "call", callee: { kind: "name", name: name === "floatCast" ? "float" : "int" }, args };
    }
    case "floatFromInt": {
      const args = parseZigArgs(p, ctx);
      return { kind: "call", callee: { kind: "name", name: "float" }, args };
    }
    case "intFromFloat": {
      const args = parseZigArgs(p, ctx);
      return { kind: "call", callee: { kind: "name", name: "int" }, args };
    }
    case "as": { // @as(T, x)
      p.expect("(");
      parseZigType(p, ctx);
      p.expect(",");
      const e = parseZigExpr(p, ctx);
      p.expect(")");
      t1(l, "zig/@as", "@as cast dropped; value kept");
      return e;
    }
    case "panic": {
      const args = parseZigArgs(p, ctx);
      return { kind: "call", callee: { kind: "name", name: "panic" }, args };
    }
    case "sizeOf": case "alignOf": case "bitSizeOf": {
      p.expect("(");
      const ty = parseZigType(p, ctx);
      p.expect(")");
      t1(l, `zig/@${name}`, `@${name} kept as sizeof call; size is target-dependent`);
      return { kind: "call", callee: { kind: "name", name: "sizeof" },
        args: [{ kind: "string", value: zigType(ty, new Losses()) }] };
    }
    case "min": case "max": case "abs": {
      const args = parseZigArgs(p, ctx);
      return { kind: "call", callee: { kind: "name", name }, args };
    }
    case "sqrt": case "floor": case "ceil": case "round": case "sin": case "cos": case "exp": case "log": {
      const args = parseZigArgs(p, ctx);
      return { kind: "call", callee: { kind: "name", name }, args };
    }
    case "This": {
      if (p.is("(")) skipBalanced(p, "(", ")");
      t1(l, "zig/@This", "@This() lowered to Self name");
      return { kind: "name", name: "Self" };
    }
    case "setEvalBranchQuota": case "setFloatMode": {
      if (p.is("(")) skipBalanced(p, "(", ")");
      t1(l, `zig/@${name}`, `@${name} dropped`);
      return { kind: "null" };
    }
    default: {
      t2(l, `zig/@${name}`, `@${name} builtin is native-only`);
      const args = p.is("(") ? parseZigArgs(p, ctx) : [];
      return { kind: "call", callee: { kind: "name", name: `@${name}` }, args };
    }
  }
}

// ---------- lift: statements / declarations ----------
function parseBlock(p: Parser, ctx: Ctx): Stmt[] {
  p.expect("{");
  const out: Stmt[] = [];
  while (!p.eof() && !p.is("}")) {
    const before = p.pos;
    try { out.push(...parseStmt(p, ctx)); }
    catch (e) {
      t2(ctx.losses, "zig/parse-stmt", `could not lift statement: ${(e as Error).message}`);
      let depth = 0;
      while (!p.eof()) {
        if (depth === 0 && (p.is(";") || p.is("}"))) { p.match(";"); break; }
        const tok = p.next();
        if (tok.value === "{") depth++;
        else if (tok.value === "}") depth--;
      }
    }
    if (p.pos === before) p.next();
  }
  p.expect("}");
  return out;
}
const parseBody = (p: Parser, ctx: Ctx): Stmt[] =>
  p.is("{") ? parseBlock(p, ctx) : parseStmt(p, ctx);

function parseCapture(p: Parser): string[] | null {
  if (!p.match("|")) return null;
  const names: string[] = [];
  do { names.push(p.peek().kind === "ident" ? p.next().value : "_"); } while (p.match(","));
  p.expect("|");
  return names;
}

function exprToStmt(e: Expr): Stmt[] {
  if (e.kind === "binary" && (ASSIGN_OPS.has(e.op) || e.op === "<<=" || e.op === ">>="))
    return [{ kind: "assign", target: e.left, op: e.op, value: e.right }];
  return [{ kind: "expr", expr: e }];
}

function parseLocalDecl(p: Parser, ctx: Ctx): Stmt[] {
  const l = ctx.losses;
  const kw = p.next().value; // const | var
  const mutable = kw === "var";
  // destructuring: const a, const b = .{1, 2};
  const names = [p.ident()];
  let destructured = false;
  while (p.match(",")) {
    destructured = true;
    p.match("const"); p.match("var");
    names.push(p.ident());
  }
  let type: Type | undefined;
  if (p.match(":")) type = parseZigType(p, ctx);
  let init: Expr | undefined;
  if (p.match("=")) init = parseZigExpr(p, ctx);
  p.expect(";");
  if (destructured) {
    t2(l, "zig/destructure", "destructuring declaration is native-only; lowered to indexing");
    return names.map((name, idx) => ({ kind: "let" as const, name, mutable,
      init: init ? { kind: "index" as const, object: init, index: { kind: "int" as const, value: idx } } : undefined }));
  }
  return [{ kind: "let", name: names[0]!, type, mutable, init }];
}

function parseStmt(p: Parser, ctx: Ctx): Stmt[] {
  const l = ctx.losses;
  const t = p.peek();
  if (t.kind === "comment") { p.next(); return [{ kind: "comment", text: t.value }]; }
  if (p.match(";")) return [];
  if (p.is("{")) return parseBlock(p, ctx);
  const v = t.value;

  if (v === "const" || v === "var") return parseLocalDecl(p, ctx);
  if (v === "comptime") {
    p.next();
    t2(l, "zig/comptime", "comptime block is native-only; body kept inline");
    return parseBody(p, ctx);
  }
  if (v === "if") {
    p.next();
    p.expect("(");
    const cond = parseZigExpr(p, ctx);
    p.expect(")");
    const capture = parseCapture(p);
    const then = parseBody(p, ctx);
    let els: Stmt[] | undefined;
    if (p.match("else")) {
      const errCap = parseCapture(p);
      els = parseBody(p, ctx);
      if (errCap) {
        t2(l, "zig/catch-capture", "else |err| error capture is native-only");
        els = [{ kind: "let", name: errCap[0]!, mutable: false, init: { kind: "null" } }, ...els];
      }
    }
    if (capture) {
      t1(l, "zig/if-capture", "if (opt) |v| lowered to null check + let");
      return [{ kind: "if",
        cond: { kind: "binary", op: "!=", left: cond, right: { kind: "null" } },
        then: [{ kind: "let", name: capture[0]!, mutable: false, init: cond }, ...then],
        else: els }];
    }
    return [{ kind: "if", cond, then, else: els }];
  }
  if (v === "while") {
    p.next();
    p.expect("(");
    const cond = parseZigExpr(p, ctx);
    p.expect(")");
    let step: Stmt | undefined;
    if (p.match(":")) {
      p.expect("(");
      step = exprToStmt(parseZigExpr(p, ctx))[0];
      p.expect(")");
    }
    const capture = parseCapture(p);
    const body = parseBody(p, ctx);
    const inner = capture
      ? [{ kind: "let" as const, name: capture[0]!, mutable: false, init: cond }, ...body]
      : body;
    if (capture) t1(l, "zig/while-capture", "while capture lowered to let inside body");
    if (step) return [{ kind: "forC", cond, step, body: inner }];
    return [{ kind: "while", cond, body: inner }];
  }
  if (v === "for") {
    p.next();
    p.expect("(");
    const iter = parseZigExpr(p, ctx);
    let second: Expr | undefined;
    if (p.match(",")) second = parseZigExpr(p, ctx);
    p.expect(")");
    const capture = parseCapture(p) ?? ["_"];
    const body = parseBody(p, ctx);
    const isRange = (e: Expr) => e.kind === "binary" && e.op === "..";
    if (second && capture.length > 1) {
      // for (xs, 0..) |x, i|  ->  forRange i, let x = xs[i]
      const range = isRange(second) ? second as Extract<Expr, { kind: "binary" }> : null;
      const to: Expr = range && range.right.kind !== "name"
        ? range.right
        : { kind: "call", callee: { kind: "name", name: "len" }, args: [iter] };
      t1(l, "zig/for-index", "for (xs, 0..) |x, i| lowered to index range loop");
      return [{ kind: "forRange", name: capture[1]!,
        from: range?.left ?? { kind: "int", value: 0 }, to,
        body: [{ kind: "let", name: capture[0]!, mutable: false,
          init: { kind: "index", object: iter, index: { kind: "name", name: capture[1]! } } }, ...body] }];
    }
    if (isRange(iter)) {
      const r = iter as Extract<Expr, { kind: "binary" }>;
      if (r.right.kind === "name" && r.right.name === "__open_end") {
        t2(l, "zig/open-range", "open range a.. in for is native-only");
        return [{ kind: "while", cond: { kind: "bool", value: true }, body }];
      }
      return [{ kind: "forRange", name: capture[0]!, from: r.left, to: r.right, body }];
    }
    return [{ kind: "forEach", name: capture[0]!, iter, body }];
  }
  if (v === "switch") {
    const e = primaryHook(p, ctx)!;
    p.match(";");
    return [{ kind: "expr", expr: e }];
  }
  if (v === "return") {
    p.next();
    if (p.match(";")) return [{ kind: "return" }];
    const value = parseZigExpr(p, ctx);
    p.expect(";");
    return [{ kind: "return", value }];
  }
  if (v === "break" || v === "continue") {
    p.next();
    if (p.match(":")) {
      const label = p.ident();
      t1(l, "zig/label", `${v} :${label} label dropped`);
      // break :blk value;
      if (!p.is(";")) parseZigExpr(p, ctx);
    }
    p.expect(";");
    return [{ kind: v }];
  }
  if (v === "defer" || v === "errdefer") {
    p.next();
    t2(l, `zig/${v}`, `${v} is native-only; statement kept in place`);
    const inner = parseStmt(p, ctx);
    return [{ kind: "comment", text: `slop T2 zig/${v}: runs at scope exit, not here` }, ...inner];
  }
  if (v === "asm") {
    p.next();
    t2(l, "zig/asm", "inline asm is native-only");
    while (!p.eof() && !p.match(";")) { if (p.is("(")) skipBalanced(p, "(", ")"); else p.next(); }
    return [{ kind: "native", source: "asm(...);", lang: "zig" }];
  }
  // labeled block: blk: { ... }
  if (t.kind === "ident" && p.peek(1).value === ":" && p.peek(2).value === "{") {
    const label = p.next().value; p.next();
    t2(l, "zig/label", `labeled block ${label}: is native-only; body kept inline`);
    return parseBlock(p, ctx);
  }
  const e = parseZigExpr(p, ctx);
  p.expect(";");
  return exprToStmt(e);
}

function parseZigParams(p: Parser, ctx: Ctx): Param[] {
  p.expect("(");
  const params: Param[] = [];
  if (p.match(")")) return params;
  do {
    if (p.match("...")) {
      t2(ctx.losses, "zig/variadic", "variadic ... parameters are native-only");
      break;
    }
    if (p.match("comptime")) t1(ctx.losses, "zig/comptime-param", "comptime parameter lowered to runtime parameter");
    p.match("noalias");
    // name: type  |  bare type (fn type params)
    let name: string, type: Type;
    if (p.peek().kind === "ident" && p.peek(1).value === ":") {
      name = p.next().value; p.next();
      type = parseZigType(p, ctx);
    } else {
      name = `arg${params.length}`;
      type = parseZigType(p, ctx);
    }
    if (name === "self" && type.kind === "option" && type.of.kind === "named")
      type = type.of; // *Self receiver -> owned value
    params.push({ name, type });
  } while (p.match(","));
  p.expect(")");
  return params;
}

/** Members of const X = struct/enum/union { ... }: fields, variants, methods. */
function parseTypeBody(p: Parser, ctx: Ctx, typeName: string, kw: string): Decl[] {
  const l = ctx.losses;
  p.expect("{");
  const fields: { name: string; type?: Type }[] = [];
  const variants: string[] = [];
  const extra: Decl[] = [];
  while (!p.eof() && !p.is("}")) {
    const t = p.peek();
    if (t.kind === "comment") { p.next(); continue; }
    if (p.match(";") || p.match(",")) continue;
    let exported = false;
    if (p.match("pub")) exported = true;
    if (p.is("fn") || p.is("inline") || p.is("extern") || p.is("export")) {
      const fn = parseFnDecl(p, ctx, exported);
      fn.name = `${typeName}_${fn.name}`;
      t1(l, "zig/method", `methods of ${typeName} lowered to ${typeName}_<method> functions`);
      extra.push(fn);
      continue;
    }
    if (p.match("const") || p.match("var")) {
      const name = p.ident();
      let type: Type | undefined;
      if (p.match(":")) type = parseZigType(p, ctx);
      let value: Expr = { kind: "null" };
      if (p.match("=")) {
        if (p.is("@") && p.peek(1).value === "This") {
          p.next(); p.next(); if (p.is("(")) skipBalanced(p, "(", ")");
          t1(l, "zig/@This", `const ${name} = @This() dropped`);
          p.expect(";");
          continue;
        }
        value = parseZigExpr(p, ctx);
      }
      p.expect(";");
      extra.push({ kind: "const", name: `${typeName}_${name}`, type, value, exported });
      continue;
    }
    if (p.match("comptime")) {
      t2(l, "zig/comptime", "comptime block is native-only; body kept inline");
      if (p.is("{")) parseBlock(p, ctx);
      continue;
    }
    if (p.match("test")) {
      if (p.peek().kind === "str") p.next();
      if (p.is("{")) parseBlock(p, ctx);
      t1(l, "zig/test", "test block inside type dropped");
      continue;
    }
    // field: name: type [= default] ,   |   variant [= value] ,
    const name = p.ident();
    if (p.match(":")) {
      const type = parseZigType(p, ctx);
      if (p.match("=")) {
        parseZigExpr(p, ctx);
        t1(l, "zig/field-default", `field default for ${name} dropped`);
      }
      fields.push({ name, type });
    } else {
      variants.push(name);
      ctx.variants.add(name);
      if (p.match("=")) {
        parseZigExpr(p, ctx);
        t1(l, "zig/enum-value", "explicit enum values dropped; sequential numbering assumed");
      }
    }
    p.match(",");
  }
  p.expect("}");
  if (kw === "enum" || kw === "error")
    return [{ kind: "enum", name: typeName, variants, exported: true }, ...extra];
  return [{ kind: "struct", name: typeName, fields, exported: true }, ...extra];
}

function parseFnDecl(p: Parser, ctx: Ctx, exported: boolean): Extract<Decl, { kind: "fn" }> {
  const l = ctx.losses;
  let isExtern = false;
  for (;;) {
    if (p.match("inline") || p.match("noinline")) { t1(l, "zig/inline", "inline marker dropped"); continue; }
    if (p.match("extern")) { isExtern = true; if (p.peek().kind === "str") p.next(); continue; }
    if (p.match("export")) { exported = true; t1(l, "zig/export", "export marker dropped"); continue; }
    break;
  }
  p.expect("fn");
  const name = p.peek().kind === "ident" ? p.next().value : "_anon";
  const params = parseZigParams(p, ctx);
  if (p.is("callconv")) { p.next(); skipBalanced(p, "(", ")"); t1(l, "zig/callconv", "callconv dropped"); }
  if (p.is("align")) { p.next(); skipBalanced(p, "(", ")"); }
  if (p.is("linksection")) { p.next(); skipBalanced(p, "(", ")"); t1(l, "zig/linksection", "linksection dropped"); }
  const ret = parseZigType(p, ctx);
  if (p.match(";")) {
    if (!isExtern) t1(l, "zig/prototype", `fn ${name} declaration without body kept as prototype`);
    return { kind: "fn", name, params, ret, body: [], exported };
  }
  const body = parseBlock(p, ctx);
  return { kind: "fn", name, params, ret, body, exported };
}

function parseDecl(p: Parser, ctx: Ctx): Decl[] {
  const l = ctx.losses;
  const t = p.peek();
  if (t.kind === "comment") { p.next(); return [{ kind: "comment", text: t.value }]; }
  if (p.match(";")) return [];
  let exported = false;
  if (p.match("pub")) exported = true;
  const v = p.peek().value;

  if (v === "fn" || v === "inline" || v === "extern" || v === "export")
    return [parseFnDecl(p, ctx, exported)];
  if (v === "test") {
    p.next();
    const name = p.peek().kind === "str" ? p.next().value : p.ident();
    const body = parseBlock(p, ctx);
    t1(l, "zig/test", `test "${name}" lowered to a function`);
    return [{ kind: "fn", name: `test_${name.replace(/[^A-Za-z0-9_]/g, "_")}`,
      params: [], ret: T.void, body, exported: false }];
  }
  if (v === "comptime") {
    p.next();
    t2(l, "zig/comptime", "comptime block is native-only; body kept inline");
    if (p.is("{")) return [{ kind: "fn", name: "_comptime", params: [], body: parseBlock(p, ctx) }];
    return parseDecl(p, ctx);
  }
  if (v === "usingnamespace") {
    p.next();
    parseZigExpr(p, ctx);
    p.expect(";");
    t2(l, "zig/usingnamespace", "usingnamespace is native-only");
    return [];
  }
  if (v === "const" || v === "var" || v === "threadlocal") {
    if (p.match("threadlocal")) t1(l, "zig/threadlocal", "threadlocal dropped");
    const kw = p.next().value;
    const name = p.ident();
    let type: Type | undefined;
    if (p.match(":")) type = parseZigType(p, ctx);
    if (!p.match("=")) { p.expect(";"); return [{ kind: "const", name, type, value: { kind: "null" }, exported }]; }
    // type literal: const X = struct/enum/union/error { ... }
    const typeKw = ["packed", "extern"].includes(p.peek().value) ? p.peek(1).value : p.peek().value;
    if (["struct", "enum", "union", "opaque", "error"].includes(typeKw)) {
      while (["packed", "extern"].includes(p.peek().value)) {
        t1(l, "zig/packed-extern", `${p.next().value} layout marker dropped`);
      }
      const typeKw2 = p.next().value;
      if (typeKw2 === "union") t2(l, "zig/union", "union is native-only; lowered to struct shape");
      if (typeKw2 === "error") t2(l, "zig/error-set", "error set is native-only; lowered to enum");
      if (p.is("(")) skipBalanced(p, "(", ")"); // union(enum) / enum(u8)
      ctx.types.add(name);
      const decls = parseTypeBody(p, ctx, name, typeKw2);
      p.expect(";");
      return decls;
    }
    const init = parseZigExpr(p, ctx);
    p.expect(";");
    if (init.kind === "call" && init.callee.kind === "name" && init.callee.name === "@import" &&
        init.args[0]?.kind === "string") {
      return [{ kind: "import", source: init.args[0].value, alias: name }];
    }
    // alias: const X = OtherType;
    if (!type && /^[A-Z]/.test(name) && (init.kind === "name" || init.kind === "member")) {
      ctx.types.add(name);
      return [{ kind: "alias", name, type: T.named(flatName(init) ?? name) }];
    }
    if (kw === "var" && /^[A-Z][A-Z0-9_]*$/.test(name))
      t1(l, "zig/global-var", "ALL_CAPS var lowered to const-shaped global");
    return [{ kind: "const", name, type, value: init, exported }];
  }
  throw new Error(`zig: unexpected "${v}" at declaration level line ${p.peek().span.line}`);
}

function liftZig(source: string) {
  const losses = new Losses();
  const ctx: Ctx = { losses, types: new Set(), variants: new Set() };
  const p = new Parser(lex(preprocess(source, ctx)), "zig");
  p.keywords = {
    true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    null: { kind: "null" },
  };
  p.primaryHook = (pp) => builtinHook(pp, ctx) ?? primaryHook(pp, ctx);
  (p as { parseExpr: () => Expr }).parseExpr = () => parseZigExpr(p, ctx);
  const decls: Decl[] = [];
  while (!p.eof()) {
    const before = p.pos;
    try { decls.push(...parseDecl(p, ctx)); }
    catch (e) {
      t2(losses, "zig/parse-decl", `could not lift declaration: ${(e as Error).message}`);
      let depth = 0;
      while (!p.eof()) {
        const tok = p.next();
        if (tok.value === "{") depth++;
        else if (tok.value === "}") { if (depth === 0) break; depth--; if (depth === 0) break; }
        else if (tok.value === ";" && depth === 0) break;
      }
    }
    if (p.pos === before) p.next();
  }
  return { module: { decls } as Module, losses };
}

// ---------- emit ----------
type ECtx = { losses: Losses; structs: Map<string, string[]>; variants: Set<string> };

const ZIG_RESERVED = new Set([
  "fn", "var", "const", "struct", "enum", "union", "error", "test", "comptime",
  "inline", "noinline", "extern", "export", "pub", "usingnamespace", "threadlocal",
  "align", "addrspace", "callconv", "asm", "async", "await", "suspend", "resume",
  "cancel", "defer", "errdefer", "try", "catch", "orelse", "unreachable",
  "undefined", "null", "true", "false", "and", "or", "if", "else", "while",
  "for", "switch", "break", "continue", "return", "anytype", "anyerror",
  "anyframe", "noreturn", "void", "bool", "type", "opaque", "packed",
  "linksection", "allowzero", "noalias", "volatile", "anyopaque",
]);
function zName(name: string, ec: ECtx): string {
  let n = name.replace(/[^A-Za-z0-9_.]/g, "_");
  if (ZIG_RESERVED.has(n)) {
    t1(ec.losses, "zig/reserved-name", `name ${name} renamed ${n}_ (reserved)`);
    n += "_";
  }
  return n;
}

function inferType(e?: Expr): Type | undefined {
  if (!e) return undefined;
  switch (e.kind) {
    case "int": return T.int;
    case "float": return T.float;
    case "bool": return T.bool;
    case "string": case "interp": return T.string;
    case "array": return T.array(inferType(e.items[0]) ?? T.int);
    case "map": return T.map(inferType(e.entries[0]?.key) ?? T.string,
      inferType(e.entries[0]?.value) ?? T.int);
    default: return undefined;
  }
}

const escFmt = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
  .replace(/\n/g, "\\n").replace(/\t/g, "\\t").replace(/\{/g, "{{").replace(/\}/g, "}}");
function fmtSpec(e: Expr): string {
  return e.kind === "string" || e.kind === "interp" ? "{s}" : "{any}";
}

/** IR print(...) as std.debug.print. */
function printExpr(args: Expr[], ec: ECtx): string {
  let fmt = "";
  const fmtArgs: string[] = [];
  args.forEach((a, i) => {
    if (i) fmt += " ";
    if (a.kind === "interp") {
      for (const part of a.parts) {
        if (typeof part === "string") fmt += escFmt(part);
        else { fmt += fmtSpec(part); fmtArgs.push(exprZ(part, ec)); }
      }
    } else if (a.kind === "string") fmt += escFmt(a.value);
    else { fmt += fmtSpec(a); fmtArgs.push(exprZ(a, ec)); }
  });
  return `std.debug.print("${fmt}\\n", .{${fmtArgs.join(", ")}})`;
}

function exprZ(e: Expr, ec: ECtx): string {
  const l = ec.losses;
  const self = (x: Expr) => exprZ(x, ec);
  switch (e.kind) {
    case "int": return String(e.value);
    case "float": return Number.isInteger(e.value) ? `${e.value}.0` : String(e.value);
    case "bool": return e.value ? "true" : "false";
    case "string": return JSON.stringify(e.value);
    case "null": return "null";
    case "name":
      if (ec.variants.has(e.name)) return `.${e.name}`;
      return zName(e.name, ec);
    case "interp": {
      let fmt = "";
      const fmtArgs: string[] = [];
      for (const part of e.parts) {
        if (typeof part === "string") fmt += escFmt(part);
        else { fmt += fmtSpec(part); fmtArgs.push(self(part)); }
      }
      t1(l, "zig/interp", "interpolation lowered to allocPrint with page_allocator");
      return `std.fmt.allocPrint(std.heap.page_allocator, "${fmt}", .{${fmtArgs.join(", ")}}) catch ""`;
    }
    case "array": {
      const elem = inferType(e.items[0]) ?? T.int;
      return `[_]${zigType(elem, l)}{${e.items.map(self).join(", ")}}`;
    }
    case "map": {
      t1(l, "zig/map-literal", "map literal lowered to anonymous struct literal");
      return `.{${e.entries.map(({ key, value }) =>
        ` .${key.kind === "string" ? key.value.replace(/[^A-Za-z0-9_]/g, "_") : "key"} = ${self(value)}`).join(",")} }`;
    }
    case "binary": {
      if (e.op === "?:") {
        const r = e.right as Extract<Expr, { kind: "binary" }>;
        return `(if (${self(e.left)}) ${self(r.left)} else ${self(r.right)})`;
      }
      if (ASSIGN_OPS.has(e.op) || e.op === "<<=" || e.op === ">>=")
        return `${self(e.left)} ${e.op} ${self(e.right)}`;
      if (e.op === "**") { t1(l, "zig/pow", "** emitted as std.math.pow");
        return `std.math.pow(f64, @floatFromInt(${self(e.left)}), @floatFromInt(${self(e.right)}))`; }
      if (e.op === "//") { t1(l, "zig/floor-div", "// emitted as @divFloor");
        return `@divFloor(${self(e.left)}, ${self(e.right)})`; }
      if (e.op === "??") return `(${self(e.left)} orelse ${self(e.right)})`;
      if (e.op === "in") { t2(l, "zig/in", "membership `in` has no Zig equivalent"); return "false"; }
      if (e.op === ".." || e.op === "..=") {
        t1(l, "zig/range", "range expression kept as .. (inclusive bound adjusted by caller)");
        return `${self(e.left)}..${self(e.right)}`;
      }
      if ((e.op === "==" || e.op === "!=") &&
          (e.left.kind === "string" || e.right.kind === "string" ||
           e.left.kind === "interp" || e.right.kind === "interp"))
        return `${e.op === "!=" ? "!" : ""}std.mem.eql(u8, ${self(e.left)}, ${self(e.right)})`;
      if (e.op === "+" && (e.left.kind === "string" || e.right.kind === "string")) {
        t1(l, "zig/string-concat", "string + emitted as ++ (comptime/const slices only)");
        return `(${self(e.left)} ++ ${self(e.right)})`;
      }
      return `(${self(e.left)} ${e.op} ${self(e.right)})`;
    }
    case "unary": return `${e.op === "not" ? "!" : e.op}(${self(e.expr)})`;
    case "call": {
      const flat = flatName(e.callee);
      let cachedArgs: string[] | null = null;
      const args = () => cachedArgs ??= e.args.map(self);
      if (flat === "print") return printExpr(e.args, ec);
      if (flat === "len" && e.args[0]) return `${args()[0]}.len`;
      if (flat === "str" && e.args[0]) {
        if (e.args[0].kind === "string") return args()[0]!;
        t1(l, "zig/str", "str() lowered to allocPrint with page_allocator");
        return `std.fmt.allocPrint(std.heap.page_allocator, "{any}", .{${args()[0]}}) catch ""`;
      }
      if (flat === "int" && e.args[0])
        return e.args[0].kind === "float" ? `@intFromFloat(${args()[0]})` : `@intCast(${args()[0]})`;
      if (flat === "float" && e.args[0]) return `@floatFromInt(${args()[0]})`;
      if (flat === "bool" && e.args[0]) return `(${args()[0]} != 0)`;
      if (flat === "range") { t1(l, "zig/range", "range() kept verbatim outside for-loop"); return `range(${args().join(", ")})`; }
      if (flat === "panic")
        return `@panic(${e.args[0]?.kind === "string" ? args()[0] : '"panic"'})`;
      if (flat === "assert") return `std.debug.assert(${args().join(", ")})`;
      if (flat === "sizeof" && e.args[0])
        return e.args[0].kind === "string" ? `@sizeOf(${e.args[0].value})` : `@sizeOf(@TypeOf(${args()[0]}))`;
      if (flat === "input") { t2(l, "zig/input", "input() has no Zig equivalent here"); return `""`; }
      if (flat?.startsWith("@")) {
        t2(l, `native/${flat}`, `builtin ${flat} kept verbatim`);
        return `${flat}(${args().join(", ")})`;
      }
      if (e.callee.kind === "member") {
        const obj = self(e.callee.object), m = e.callee.name;
        if (m === "push" || m === "append") {
          t1(l, "zig/append", "append emitted with catch unreachable; allocator form is version-dependent");
          return `${obj}.append(${args().join(", ")}) catch unreachable`;
        }
        if (m === "length" || m === "size") return `${obj}.len`;
        if (m === "toString" || m === "to_string")
          return self({ kind: "call", callee: { kind: "name", name: "str" }, args: [e.callee.object] });
      }
      if (e.callee.kind === "name" && ec.structs.has(e.callee.name)) {
        const fields = ec.structs.get(e.callee.name)!;
        if (e.args.length === 1 && e.args[0]!.kind === "map") {
          const entries = e.args[0].entries;
          return `${e.callee.name}{${entries.map(({ key, value }) =>
            ` .${key.kind === "string" ? key.value : "field"} = ${self(value)}`).join(",")} }`;
        }
        return `${e.callee.name}{${e.args.map((a, i) =>
          ` .${fields[i] ?? `field${i}`} = ${self(a)}`).join(",")} }`;
      }
      return `${self(e.callee)}(${args().join(", ")})`;
    }
    case "member": {
      if (e.name === "length") return `${self(e.object)}.len`;
      return `${self(e.object)}.${zName(e.name, ec)}`;
    }
    case "index":
      if (e.index.kind === "string") {
        t1(l, "zig/map-index", "map index lowered to .get() orelse unreachable");
        return `(${self(e.object)}.get(${self(e.index)}) orelse unreachable)`;
      }
      return `${self(e.object)}[${self(e.index)}]`;
    case "lambda":
      t2(l, "zig/lambda", "lambda has no Zig equivalent");
      return "undefined";
    case "await":
      t2(l, "zig/await", "await has no Zig equivalent in this preset");
      return self(e.expr);
    case "native":
      t2(l, `native/${e.lang}`, "native block cannot emit as Zig");
      return `/* slop T2 native ${e.lang}: ${e.source.replace(/\*\//g, "* /")} */ undefined`;
  }
}

function collectNames(node: unknown, used: Set<string>, assigned: Set<string>) {
  if (Array.isArray(node)) { node.forEach((n) => collectNames(n, used, assigned)); return; }
  if (node && typeof node === "object") {
    const o = node as Record<string, unknown>;
    if (o.kind === "name" && typeof o.name === "string") used.add(o.name);
    const target = (o.kind === "assign" ? o.target
      : o.kind === "binary" && [...ASSIGN_OPS, "<<=", ">>="].includes(o.op as string) ? o.left
      : null) as Expr | null;
    if (target?.kind === "name") assigned.add(target.name);
    Object.values(o).forEach((v) => collectNames(v, used, assigned));
  }
}

function stmtsZ(stmts: Stmt[], ec: ECtx): string {
  const assigned = new Set<string>();
  collectNames(stmts, new Set(), assigned);
  const out: string[] = [];
  stmts.forEach((s, i) => {
    out.push(stmtZ(s, ec, assigned));
    if (s.kind === "let") {
      const usedLater = new Set<string>();
      collectNames(stmts.slice(i + 1), usedLater, new Set());
      if (!usedLater.has(s.name)) out.push(`_ = ${zName(s.name, ec)}; // unused`);
    }
  });
  return out.filter(Boolean).join("\n");
}

function stmtZ(s: Stmt, ec: ECtx, assigned: Set<string>): string {
  const l = ec.losses;
  const body = (ss: Stmt[]) => stmtsZ(ss, ec);
  switch (s.kind) {
    case "let": {
      // Zig: var never mutated / unused const are compile errors.
      const kw = assigned.has(s.name) ? "var" : "const";
      if (s.init?.kind === "map" && s.type?.kind === "map") {
        const mapTy = zigType(s.type, l);
        const puts = s.init.entries.map(({ key, value }) =>
          `${zName(s.name, ec)}.put(${exprZ(key, ec)}, ${exprZ(value, ec)}) catch unreachable;`);
        return [`var ${zName(s.name, ec)} = ${mapTy}.init(std.heap.page_allocator);`,
          ...puts].join("\n");
      }
      const inferred = s.type ?? (s.init && s.init.kind !== "array" ? inferType(s.init) : undefined);
      const type = inferred && inferred.kind !== "any" ? `: ${zigType(inferred, l)}` : "";
      const init = s.init ? exprZ(s.init, ec)
        : s.type?.kind === "array" ? `[_]${zigType(s.type.of, l)}{}`
        : "undefined";
      if (!s.init) t1(l, "zig/uninitialized", `uninitialized ${s.name} emitted as undefined`);
      return `${kw} ${zName(s.name, ec)}${type} = ${init};`;
    }
    case "assign": return `${exprZ(s.target, ec)} ${s.op} ${exprZ(s.value, ec)};`;
    case "return": return `return${s.value ? " " + exprZ(s.value, ec) : ""};`;
    case "expr": return `${exprZ(s.expr, ec)};`;
    case "if": {
      const els = !s.else?.length ? ""
        : s.else.length === 1 && s.else[0]!.kind === "if"
          ? ` else ${stmtZ(s.else[0]!, ec, assigned)}`
          : ` else {\n${indent(body(s.else), 2)}\n}`;
      return `if (${exprZ(s.cond, ec)}) {\n${indent(body(s.then), 2)}\n}${els}`;
    }
    case "while": return `while (${exprZ(s.cond, ec)}) {\n${indent(body(s.body), 2)}\n}`;
    case "forRange": {
      const name = zName(s.name, ec);
      return `var ${name}: i64 = ${exprZ(s.from, ec)};\n` +
        `while (${name} ${s.inclusive ? "<=" : "<"} ${exprZ(s.to, ec)}) : (${name} += 1) {\n${indent(body(s.body), 2)}\n}`;
    }
    case "forEach": {
      const used = new Set<string>();
      collectNames(s.body, used, new Set());
      const capture = used.has(s.name) ? zName(s.name, ec) : "_";
      return `for (${exprZ(s.iter, ec)}) |${capture}| {\n${indent(body(s.body), 2)}\n}`;
    }
    case "forC": {
      const parts: string[] = [];
      if (s.init) parts.push(stmtZ(s.init, ec, assigned));
      const step = s.step ? stmtZ(s.step, ec, assigned).replace(/;$/, "") : "";
      parts.push(`while (${s.cond ? exprZ(s.cond, ec) : "true"})${step ? ` : (${step})` : ""} {\n${indent(body(s.body), 2)}\n}`);
      return parts.join("\n");
    }
    case "break": return "break;";
    case "continue": return "continue;";
    case "comment": return `// ${s.text}`;
    case "native":
      t2(l, `native/${s.lang}`, "native block cannot emit as Zig");
      return `// slop T2 native ${s.lang}: ${s.source.replace(/\n/g, "\n// ")}`;
  }
}

function emitZig(module: Module) {
  const losses = new Losses();
  const ec: ECtx = { losses, structs: new Map(), variants: new Set() };
  for (const d of module.decls) {
    if (d.kind === "struct") ec.structs.set(d.name, d.fields.map((f) => f.name));
    if (d.kind === "enum") d.variants.forEach((vName) => ec.variants.add(vName));
  }
  const out: string[] = [];
  let hasStdImport = false;
  for (const d of module.decls) {
    switch (d.kind) {
      case "import": {
        if (d.source === "std") { hasStdImport = true; out.push(`const std = @import("std");`); }
        else if (d.source.endsWith(".zig")) {
          const alias = d.alias ?? d.source.replace(/.*\//, "").replace(/\.zig$/, "")
            .replace(/[^A-Za-z0-9_]/g, "_");
          out.push(`const ${alias} = @import("${d.source}");`);
        } else {
          t1(losses, "zig/import", `import "${d.source}" has no Zig equivalent; dropped`);
        }
        break;
      }
      case "comment": out.push(`// ${d.text}`); break;
      case "struct":
        out.push(`const ${d.name} = struct {\n${d.fields
          .map((f) => `    ${zName(f.name, ec)}: ${zigType(f.type, losses)},`).join("\n")}${d.fields.length ? "\n" : ""}};`);
        break;
      case "enum":
        out.push(d.variants.length
          ? `const ${d.name} = enum {\n${d.variants.map((vName) => `    ${vName},`).join("\n")}\n};`
          : (t1(losses, "zig/empty-enum", `empty enum ${d.name} emitted with a dummy variant`),
             `const ${d.name} = enum {\n    none,\n};`));
        break;
      case "alias": out.push(`const ${d.name} = ${zigType(d.type, losses)};`); break;
      case "const": {
        const type = d.type ?? inferType(d.value);
        if (d.value.kind === "null") {
          out.push(`var ${zName(d.name, ec)}: ${zigType(type, losses)} = undefined;`);
          t1(losses, "zig/uninitialized", `uninitialized global ${d.name} emitted as undefined`);
        } else {
          const kw = /^[A-Z][A-Z0-9_]*$/.test(d.name) ? "const" : "var";
          const ann = type && type.kind !== "any" ? `: ${zigType(type, losses)}` : "";
          out.push(`${kw} ${zName(d.name, ec)}${ann} = ${exprZ(d.value, ec)};`);
        }
        break;
      }
      case "fn": {
        if (d.async) t2(losses, "zig/async-fn", "async fn has no Zig equivalent in this preset; emitted synchronous");
        const isMain = d.name === "main" || d.name === "_main";
        if (d.name === "_main") t1(losses, "zig/main", "_main emitted as main");
        const name = isMain ? "main" : zName(d.name, ec);
        const params = d.params.map((pp) => {
          if (pp.default) t1(losses, "zig/default-param", "default parameter dropped (Zig has none)");
          return `${zName(pp.name, ec)}: ${zigType(pp.type, losses)}`;
        }).join(", ");
        let ret = d.ret;
        if (!ret) {
          const retStmt = d.body.find((s) => s.kind === "return" && s.value);
          ret = retStmt?.kind === "return" ? inferType(retStmt.value) ?? T.int : T.void;
        }
        const pub = isMain || d.exported !== false ? "pub " : "";
        if (!d.body.length) {
          t1(losses, "zig/prototype", `empty fn ${name} emitted as extern declaration`);
          out.push(`extern fn ${name}(${params}) ${isMain ? "void" : zigType(ret, losses)};`);
          break;
        }
        let bodyStmts = d.body;
        if (isMain) {
          // pub fn main() void: exit-code returns dropped, reported
          const strip = (ss: Stmt[]): Stmt[] => ss.map((s) => {
            if (s.kind === "return" && s.value) {
              t1(losses, "zig/main-return", "main return value dropped (void main)");
              return { kind: "return" as const };
            }
            if (s.kind === "if") return { ...s, then: strip(s.then), else: s.else ? strip(s.else) : undefined };
            if (s.kind === "while" || s.kind === "forRange" || s.kind === "forEach" || s.kind === "forC")
              return { ...s, body: strip(s.body) };
            return s;
          });
          bodyStmts = strip(bodyStmts);
        }
        const used = new Set<string>();
        collectNames(bodyStmts, used, new Set());
        const unusedParams = d.params.filter((pp) => !used.has(pp.name))
          .map((pp) => `_ = ${zName(pp.name, ec)}; // unused parameter`);
        const bodyStr = [...unusedParams, stmtsZ(bodyStmts, ec)].filter(Boolean).join("\n");
        out.push(`${pub}fn ${name}(${params}) ${isMain ? "void" : zigType(ret, losses)} {\n${bodyStr ? indent(bodyStr, 2) + "\n" : ""}}`);
        break;
      }
      case "native":
        t2(losses, `native/${d.lang}`, "native block cannot emit as Zig");
        out.push(`// slop T2 native ${d.lang}: ${d.source.replace(/\n/g, "\n// ")}`);
        break;
    }
  }
  let code = out.join("\n\n");
  if (/\bstd\./.test(code) && !hasStdImport)
    code = `const std = @import("std");\n\n${code}`;
  return { code: code + "\n", losses };
}

export const zig = definePreset({
  schema: "slop.preset/1",
  id: "lang/zig", name: "Zig", extensions: ["zig"],
  // safety-checked builds panic on overflow; async was removed from the
  // language (0.12+), hence "none"; strings are byte slices.
  semantics: { intOverflow: "panic", division: "trunc", truthiness: "strict-bool",
    null: "option", string: "bytes", async: "none", memory: "manual" },
  lift: liftZig,
  emit: emitZig,
});

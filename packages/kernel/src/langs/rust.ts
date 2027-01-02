// Rust preset. Lift: fn/let/const/struct/enum/if/for-range+each/while/return,
// println!/format!/vec!, closures, Option/HashMap/Vec types, &str borrow (T1).
// match (literal/or/range/Some patterns) lowers to if/ternary; trait ->
// interface-class; async fn/.await modelled (T1: executor/spawn not in IR);
// unsafe/spawn/Result/`?`: T2
// entries (never a crash) — translate() refuses unless allowLossy.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewMethod as Method, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { lex, Parser } from "../parse";
import { definePreset } from "../preset";
import { declToMarker, enumValueDecls, isInterfaceClass } from "./megacook-shared";
import { canonicalizeMethods, flattenName, incdecAssign, indent, isSpread, isSpreadEntry, mapExprs, mapVarNames, matchToTernary, splitKwargs, mergeMainDecls, spreadArg, switchToIf, truncIntDivLiterals } from "../emit";

type Ctx = { losses: Losses; source: string; noStruct: number; parseAdd?: () => Expr };

// Deduped loss entries: one entry per construct+message, not per occurrence.
function t1(l: Losses, construct: string, message: string) {
  if (!l.entries.some((e) => e.tier === "T1" && e.construct === construct && e.message === message))
    l.t1(construct, message);
}
function t2(l: Losses, construct: string, message: string) {
  if (!l.entries.some((e) => e.tier === "T2" && e.construct === construct && e.message === message))
    l.t2(construct, message);
}

// ---------- source preprocessing (outside strings/comments only) ----------
// Shared lexer quirks this fixes: `0..n` lexes as one number, `10u32` leaves
// `32` behind, lifetimes `'a` lex as a string start, hex parseInt()s to 0.
function codeChunk(s: string): string {
  s = s.replace(/\br#([A-Za-z_]\w*)/g, "$1"); // raw identifiers
  s = s.replace(/\b(break|continue)\s+'[a-z_]\w*/g, "$1"); // loop labels
  s = s.replace(/'[a-z_]\w*\s*:\s*(?=(?:loop|for|while)\b)/g, "");
  s = s.replace(/'[a-z_]\w*(?=[\s,>+)\]:;])/g, ""); // lifetimes (char lits are segments)
  s = s.replace(/\b0[xX]([0-9a-fA-F_]+)(?:i8|i16|i32|i64|i128|isize|u8|u16|u32|u64|u128|usize)?\b/g,
    (_m, h: string) => String(parseInt(h.replace(/_/g, ""), 16)));
  s = s.replace(/\b0[bB]([01_]+)(?:i8|i16|i32|i64|i128|isize|u8|u16|u32|u64|u128|usize)?\b/g,
    (_m, h: string) => String(parseInt(h.replace(/_/g, ""), 2)));
  s = s.replace(/\b0[oO]([0-7_]+)(?:i8|i16|i32|i64|i128|isize|u8|u16|u32|u64|u128|usize)?\b/g,
    (_m, h: string) => String(parseInt(h.replace(/_/g, ""), 8)));
  s = s.replace(/\b(\d[\d_]*(?:\.\d[\d_]*)?[eE][+-]?\d+)(?:f32|f64)?\b/g,
    (_m, n: string) => { const v = parseFloat(n.replace(/_/g, ""));
      return /e/i.test(String(v)) ? v.toFixed(20).replace(/0+$/, "").replace(/\.$/, ".0") : String(v); });
  s = s.replace(/\b(\d[\d_]*(?:\.\d[\d_]*)?)(?:i8|i16|i32|i64|i128|isize|u8|u16|u32|u64|u128|usize|f32|f64)\b/g, "$1");
  s = s.replace(/(\d)\.\.\.(?=[\dA-Za-z_(])/g, "$1 ..= ");
  s = s.replace(/(\d)\.\.(=)?(?=[\dA-Za-z_(])/g, (_m, d: string, eq?: string) => `${d} ..${eq ?? ""} `);
  s = s.replace(/(\d)\.\.(?=[}\s;,)\]])/g, "$1 .. ");
  s = s.replace(/(\d+(?:\.\d+)?)\.([A-Za-z_]\w*)/g, "($1).$2"); // 1.to_string()
  return s;
}

export function preprocessRust(src: string, losses: Losses): string {
  let out = "", code = "", i = 0;
  const flush = () => { out += codeChunk(code); code = ""; };
  while (i < src.length) {
    const rest = src.slice(i);
    let m: RegExpMatchArray | null;
    if (rest.startsWith("//")) {
      flush(); const end = src.indexOf("\n", i); const stop = end < 0 ? src.length : end;
      out += src.slice(i, stop); i = stop;
    } else if (rest.startsWith("/*")) { // nested block comments -> line comments
      flush(); let depth = 0, j = i;
      while (j < src.length) {
        if (src.startsWith("/*", j)) { depth++; j += 2; }
        else if (src.startsWith("*/", j)) { depth--; j += 2; if (!depth) break; }
        else j++;
      }
      out += "// " + src.slice(i + 2, Math.max(i + 2, j - 2)).replace(/\*\//g, "* /").replace(/\n/g, "\n// ");
      i = j;
    } else if ((m = rest.match(/^(b?r)(#*)"/))) { // raw string r".." / r#".."#
      flush(); const hashes = m[2]!, start = i + m[0].length;
      const close = '"' + hashes, end = src.indexOf(close, start);
      const stop = end < 0 ? src.length : end;
      if (m[1] === "br") t1(losses, "rust/bytes", "byte string lowered to string");
      out += JSON.stringify(src.slice(start, stop));
      i = end < 0 ? src.length : end + close.length;
    } else if ((m = rest.match(/^b"/)) || src[i] === '"') { // (byte) string, verbatim
      flush(); if (m) t1(losses, "rust/bytes", "byte string lowered to string");
      let j = i + (m ? 2 : 1);
      while (j < src.length && src[j] !== '"') { if (src[j] === "\\") j++; j++; }
      out += '"' + src.slice(i + (m ? 2 : 1), Math.min(j + 1, src.length));
      i = Math.min(j + 1, src.length);
    } else if ((m = rest.match(/^b?'(?:\\.|[^'\\])'/))) { // char / byte char literal
      flush(); if (m[0].startsWith("b")) t1(losses, "rust/bytes", "byte char lowered to string");
      out += m[0].replace(/^b/, ""); i += m[0].length;
    } else { code += src[i]; i++; }
  }
  flush();
  return out;
}

// ---------- types ----------
function expectGt(p: Parser) {
  if (p.match(">")) return;
  if (p.is(">>")) { p.peek().value = ">"; return; } // Vec<Vec<T>>: split >>
  if (p.is(">=")) { p.peek().value = "="; return; }
  p.expect(">");
}
/** <T: Clone, U> -> ["T","U"] (bounds dropped by caller T1) */
function parseAnglesNames(p: Parser): string[] {
  const out: string[] = [];
  let depth = 0, expectName = true;
  while (!p.eof()) {
    const t = p.next();
    if (t.value === "<") { depth++; continue; }
    if (t.value === ">") { depth--; if (depth <= 0) break; continue; }
    if (t.value === ">>") { depth -= 2; if (depth <= 0) break; continue; }
    if (depth === 1 && expectName && t.kind === "ident") { out.push(t.value); expectName = false; }
    else if (depth === 1 && t.value === ",") expectName = true;
  }
  return out;
}

function skipAngles(p: Parser) { // peek is "<"
  let depth = 0;
  while (!p.eof()) {
    const t = p.next();
    if (t.kind !== "punct") continue;
    if (t.value === "<") depth++;
    else if (t.value === ">") depth--;
    else if (t.value === ">>") depth -= 2;
    else if (t.value === ">=") depth--;
    if (depth <= 0) break;
  }
}

function parseType(p: Parser, ctx: Ctx): Type {
  const l = ctx.losses;
  if (p.match("&")) {
    p.match("mut");
    t1(l, "rust/borrow", "&T / &str borrow lowered to owned value; ownership/lifetimes not in IR");
    return parseType(p, ctx);
  }
  if (p.match("*")) {
    p.match("const"); p.match("mut");
    t2(l, "rust/raw-pointer", "raw pointer type is native-only");
    return parseType(p, ctx);
  }
  if (p.match("(")) {
    if (p.match(")")) return T.void;
    const first = parseType(p, ctx);
    if (p.match(",")) {
      const args = [first];
      while (!p.is(")")) { args.push(parseType(p, ctx)); if (!p.match(",")) break; }
      p.expect(")");
      t1(l, "rust/tuple-type", "tuple type lowered to named Tuple<...>");
      return T.named("Tuple", args);
    }
    p.expect(")"); return first;
  }
  if (p.match("[")) {
    const of = parseType(p, ctx);
    if (p.match(";")) { p.parseExpr(); t1(l, "rust/fixed-array", "[T; N] lowered to array; length dropped"); }
    p.expect("]"); return T.array(of);
  }
  if (p.match("!")) { t1(l, "rust/never", "never type ! lowered to void"); return T.void; }
  let name = p.next().value;
  while (p.is("::") && p.peek(1).kind === "ident") { p.next(); name = p.next().value; }
  if (name === "impl" || name === "dyn") {
    const inner = p.peek().value;
    if (["Fn", "FnMut", "FnOnce"].includes(inner)) {
      p.next(); t1(l, "rust/fn-trait", `${name} ${inner} lowered to fn type`);
      return parseFnType(p, ctx);
    }
    t1(l, "rust/trait-object", `${name} Trait lowered to any`);
    if (p.peek().kind === "ident") { p.next(); if (p.is("<")) skipAngles(p); }
    while (p.match("+")) { if (p.peek().kind === "ident") p.next(); if (p.is("<")) skipAngles(p); }
    return T.any;
  }
  if (name === "fn") return parseFnType(p, ctx);
  const generic = <R,>(f: (args: Type[]) => R): R | null => {
    if (!p.match("<")) return null;
    const args: Type[] = [];
    do {
      if (p.peek().kind === "ident" && p.peek(1).value === "=") { p.next(); p.next(); }
      args.push(parseType(p, ctx));
    } while (p.match(","));
    expectGt(p);
    return f(args);
  };
  switch (name) {
    case "i8": case "i16": case "i32": case "i64": case "i128": case "isize": return T.int;
    case "u8": case "u16": case "u32": case "u64": case "u128": case "usize":
      t1(l, "rust/unsigned", `${name} lowered to signed int; range not preserved`); return T.int;
    case "f32": case "f64": return T.float;
    case "bool": return T.bool;
    case "String": case "str": return T.string;
    case "char": t1(l, "rust/char", "char lowered to string"); return T.string;
    case "_": t1(l, "rust/inferred-type", "_ type lowered to any"); return T.any;
    case "Box": case "Rc": case "Arc": case "Cell": case "RefCell": case "Mutex": case "RwLock":
      return generic((a) => { t1(l, "rust/wrapper", `${name}<T> lowered to T; heap/rc/locking dropped`); return a[0] ?? T.any; }) ?? T.any;
    case "Vec": case "VecDeque": case "LinkedList":
      return generic((a) => T.array(a[0] ?? T.any)) ?? T.array(T.any);
    case "HashSet": case "BTreeSet":
      return generic((a) => { t1(l, "rust/set", `${name}<T> lowered to array`); return T.array(a[0] ?? T.any); }) ?? T.array(T.any);
    case "HashMap": case "BTreeMap": case "IndexMap":
      return generic((a) => T.map(a[0] ?? T.string, a[1] ?? T.any)) ?? T.map(T.string, T.any);
    case "Option":
      return generic((a) => T.option(a[0] ?? T.any)) ?? T.option(T.any);
    case "Result":
      return generic((a) => { t2(l, "rust/result", "Result<T, E> has no IR equivalent; lowered to T"); return a[0] ?? T.any; }) ?? T.any;
    default: {
      const g = generic((a) => T.named(name, a));
      return g ?? T.named(name);
    }
  }
}
function parseFnType(p: Parser, ctx: Ctx): Type {
  p.expect("(");
  const params: Type[] = [];
  if (!p.is(")")) do { params.push(parseType(p, ctx)); } while (p.match(","));
  p.expect(")");
  const ret = p.match("->") ? parseType(p, ctx) : T.void;
  return { kind: "fn", params, ret };
}
export function parseRustType(p: Parser, losses: Losses): Type {
  return parseType(p, { losses, source: "", noStruct: 0 });
}

export function rustType(t: Type | undefined, losses: Losses = new Losses()): string {
  if (!t) { t1(losses, "rust/inferred-type", "untyped value emitted as i64"); return "i64"; }
  switch (t.kind) {
    case "int": return "i64"; case "float": return "f64"; case "bool": return "bool";
    case "string": return "String"; case "void": return "()";
    case "any": t1(losses, "rust/any", "any emitted as Box<dyn std::any::Any>"); return "Box<dyn std::any::Any>";
    case "array": return `Vec<${rustType(t.of, losses)}>`;
    case "map": return `HashMap<${rustType(t.key, losses)}, ${rustType(t.value, losses)}>`;
    case "option": return `Option<${rustType(t.of, losses)}>`;
    case "named":
      if (t.name === "Promise" && t.args?.[0]) { t1(losses, "rust/future", "Promise<T> emitted as T (async fn return)"); return rustType(t.args[0], losses); }
      if (t.name === "Tuple" && t.args) return `(${t.args.map((a) => rustType(a, losses)).join(", ")})`;
      return t.args?.length ? `${t.name}<${t.args.map((a) => rustType(a, losses)).join(", ")}>` : t.name;
    case "fn":
      t1(losses, "rust/fn-type", "fn type emitted as Box<dyn Fn>");
      return `Box<dyn Fn(${t.params.map((x) => rustType(x, losses)).join(", ")}) -> ${rustType(t.ret, losses)}>`;
  }
}

// ---------- emit ----------
function fmtParts(parts: (string | Expr)[], losses: Losses): { fmt: string; args: string[] } {
  let fmt = ""; const args: string[] = [];
  for (const part of parts) {
    if (typeof part === "string")
      fmt += part.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")
        .replace(/\t/g, "\\t").replace(/\{/g, "{{").replace(/\}/g, "}}");
    else { fmt += "{}"; args.push(expr(part, losses, true)); }
  }
  return { fmt, args };
}

let rustMapVars = new Set<string>();
function expr(e: Expr, losses: Losses, plainString = false): string {
  const self = (x: Expr) => expr(x, losses);
  switch (e.kind) {
    case "int": return String(e.value);
    case "float": return Number.isInteger(e.value) ? `${e.value}.0` : String(e.value);
    case "bool": return e.value ? "true" : "false";
    case "string": return plainString ? JSON.stringify(e.value) : `${JSON.stringify(e.value)}.to_string()`;
    case "interp": { const { fmt, args } = fmtParts(e.parts, losses);
      return `format!("${fmt}"${args.length ? ", " + args.join(", ") : ""})`; }
    case "null": return "None";
    case "name": return e.name;
    case "array": {
      if (e.items.some(isSpread)) {
        t1(losses, "rust/spread", "spread array emitted as vec + extend chain");
        const parts: string[] = [];
        let run: Expr[] = [];
        for (const i of e.items) {
          if (isSpread(i)) {
            if (run.length) { parts.push(`vec![${run.map(self).join(", ")}]`); run = []; }
            parts.push(`${self(spreadArg(i))}.clone()`);
          } else run.push(i);
        }
        if (run.length) parts.push(`vec![${run.map(self).join(", ")}]`);
        return `{ let mut __v = ${parts[0]}; ${parts.slice(1).map((pp) => `__v.extend(${pp});`).join(" ")} __v }`;
      }
      return `vec![${e.items.map(self).join(", ")}]`;
    }
    case "ternary":
      return `(if ${self(e.cond)} { ${self(e.then)} } else { ${self(e.else)} })`;
    case "map": {
      if (e.entries.some(isSpreadEntry)) {
        t1(losses, "rust/spread", "map spread emitted as base map; merged entries dropped");
        return self(e.entries.find(isSpreadEntry)!.value);
      }
      return e.entries.length
        ? `HashMap::from([${e.entries.map(({ key, value }) => `(${self(key)}, ${self(value)})`).join(", ")}])`
        : "HashMap::new()";
    }
    case "binary": {
      if (e.op === "+=" || e.op === "-=") return `${self(e.left)} ${e.op} ${self(e.right)}`;
      if (e.op === ".." || e.op === "..=") return `${self(e.left)}${e.op}${self(e.right)}`;
      if (e.op === "**") { t1(losses, "rust/pow", "** emitted as .pow(.. as u32)");
        return `(${self(e.left)}).pow(${self(e.right)} as u32)`; }
      if (e.op === "??") return `${self(e.left)}.clone().unwrap_or(${self(e.right)})`;
      if (e.op === "in" || e.op === "not in") {
        const isMap = e.right.kind === "map" ||
          (e.right.kind === "name" && rustMapVars.has(e.right.name));
        const c = isMap
          ? `${self(e.right)}.contains_key(&${self(e.left)})`
          : `${self(e.right)}.contains(&${self(e.left)})`;
        return e.op === "in" ? c : `!${c}`;
      }
      if (e.op === "is" || e.op === "is not")
        return `(${self(e.left)} ${e.op === "is" ? "==" : "!="} ${self(e.right)})`;
      if (e.op === ":=") return `(${self(e.left)} = ${self(e.right)})`;
      if (e.op === "mod")
        return `(((${self(e.left)} % ${self(e.right)}) + ${self(e.right)}) % ${self(e.right)})`;
      if (e.op === ">>>")
        return `((((${self(e.left)} as i64) % 4294967296 + 4294967296) % 4294967296) >> (${self(e.right)} % 32))`;
      if (["post++", "post--", "pre++", "pre--"].includes(e.op))
        return `(${self(e.left)} ${e.op.endsWith("++") ? "+=" : "-="} 1)`;
      let op = e.op;
      if (op === "//") { t1(losses, "rust/floor-div", "// floor division emitted as truncating /"); op = "/"; }
      // string concatenation: "a" + x / x + "a" has no + impl in Rust;
      // format! is the exact equivalent (JS coerces the other side).
      if (op === "+" && (e.left.kind === "string" || e.left.kind === "interp" ||
          e.right.kind === "string" || e.right.kind === "interp"))
        return `format!("{}{}", ${self(e.left)}, ${self(e.right)})`;
      const right = e.right.kind === "string" ? expr(e.right, losses, true) : self(e.right);
      return `(${self(e.left)} ${op} ${right})`;
    }
    case "unary": return `${e.op === "~" ? "!" : e.op}${self(e.expr)}`;
    case "call": {
      const flat = flattenName(e.callee);
      const args = e.args.map(self);
      if (flat === "print") {
        if (!e.args.length) return "println!()";
        if (e.args.length === 1 && e.args[0]!.kind === "string") {
          const { fmt } = fmtParts([e.args[0].value], losses); return `println!("${fmt}")`;
        }
        if (e.args.length === 1 && e.args[0]!.kind === "interp") {
          const { fmt, args: fa } = fmtParts(e.args[0].parts, losses);
          return `println!("${fmt}"${fa.length ? ", " + fa.join(", ") : ""})`;
        }
        const parts: (string | Expr)[] = [];
        e.args.forEach((a, i) => { if (i) parts.push(" "); parts.push(a); });
        const { fmt, args: fa } = fmtParts(parts, losses);
        return `println!("${fmt}", ${fa.join(", ")})`;
      }
      if (flat === "__at" && e.args[0] && e.args[1])
        return `${self(e.args[0])}[(${self(e.args[0])}.len() as i64 + (${self(e.args[1])})) as usize]`;
      if (flat === "__append" && e.args[0])
        return `{ let mut __v = ${self(e.args[0])}.clone(); ${e.args.slice(1).map((a) =>
          isSpread(a) ? `__v.extend(${self(spreadArg(a))});` : `__v.push(${self(a)});`).join(" ")} __v }`;
      if (flat === "__repeat" && e.args[0] && e.args[1])
        return `${self(e.args[0])}.repeat(${self(e.args[1])} as usize)`;
      if (flat === "len" && e.args[0]) return `${self(e.args[0])}.len()`;
      if (flat === "sorted" && e.args[0]) {
        const { pos, kw } = splitKwargs(e.args);
        const key = kw.get("key"), rev = kw.get("reverse");
        const keyOf = (v: string) => !key || key.kind === "null" ? v
          : key.kind === "name" && key.name === "len" ? `${v}.len()`
          : `(${self(key)})(${v}.clone())`;
        const cmp = key && key.kind !== "null"
          ? `${keyOf("__a")}.cmp(&${keyOf("__b")})` : "__a.cmp(__b)";
        const rcmp = cmp.replace(/__a/g, "__tmp").replace(/__b/g, "__a")
          .replace(/__tmp/g, "__b");
        const sort = rev?.kind === "bool" && rev.value
          ? `__v.sort_by(|__a, __b| ${rcmp});`
          : rev && rev.kind !== "bool"
            ? `if ${self(rev)} { __v.sort_by(|__a, __b| ${rcmp}); } else { __v.sort_by(|__a, __b| ${cmp}); }`
            : key && key.kind !== "null"
              ? `__v.sort_by(|__a, __b| ${cmp});` : "__v.sort();";
        return `{ let mut __v = ${self(pos[0]!)}.clone(); ${sort} __v }`;
      }
      if ((flat === "any" || flat === "all") && e.args[0]) {
        t1(losses, `rust/${flat}`, `${flat}() assumes bool elements`);
        return `${self(e.args[0])}.iter().${flat}(|__x| *__x)`;
      }
      if (flat === "divmod" && e.args[0] && e.args[1])
        return `(${self(e.args[0])}.div_euclid(${self(e.args[1])}), ` +
          `${self(e.args[0])}.rem_euclid(${self(e.args[1])}))`;
      if (flat === "isinstance") {
        t2(losses, "rust/isinstance",
          "isinstance() type test has no exact Rust form in this subset");
        return "false";
      }
      if (flat === "str" && e.args[0]) return `${self(e.args[0])}.to_string()`;
      if (flat === "int" && e.args[0]) return `(${self(e.args[0])} as i64)`;
      if (flat === "float" && e.args[0]) return `(${self(e.args[0])} as f64)`;
      if (flat === "range" && e.args.length >= 2) return `${self(e.args[0]!)}..${self(e.args[1]!)}`;
      if (["panic", "assert", "assert_eq", "assert_ne"].includes(flat ?? ""))
        return `${flat}!(${e.args.map((a) => expr(a, losses, true)).join(", ")})`;
      if (flat === "slice" && e.args[0]) {
        const from = e.args[1] && e.args[1].kind !== "null" ? self(e.args[1]) : "";
        const to = e.args[2] && e.args[2].kind !== "null" ? self(e.args[2]) : "";
        t1(losses, "rust/slice", "slice emitted as &obj[from..to]; type differs for Vec/String");
        return `&${self(e.args[0])}[${from}..${to}]`;
      }
      if (e.callee.kind === "member") {
        const obj = self(e.callee.object), m = e.callee.name;
        switch (m) {
          case "upper": return `${obj}.to_uppercase()`;
          case "lower": return `${obj}.to_lowercase()`;
          case "append": case "appendVoid": return `${obj}.push(${args.join(", ")})`;
          case "sortNumeric": {
            const { kw } = splitKwargs(e.args);
            const rev = kw.get("reverse");
            if (rev?.kind === "bool" && rev.value)
              return `${obj}.sort_by(|__a, __b| __b.cmp(__a))`;
            return `${obj}.sort()`;
          }
          case "join":
            return `${obj}.join(${e.args[0] ? expr(e.args[0], losses, true) : '","'})`;
          case "split": {
            if (!e.args.length)
              return `${obj}.split_whitespace().map(|__s| __s.to_string()).collect::<Vec<_>>()`;
            const sep = expr(e.args[0]!, losses, true);
            return e.args[1]
              ? `${obj}.splitn((${self(e.args[1])} + 1) as usize, ${sep}).map(|__s| __s.to_string()).collect::<Vec<_>>()`
              : `${obj}.split(${sep}).map(|__s| __s.to_string()).collect::<Vec<_>>()`;
          }
          case "startsWith": return `${obj}.starts_with(${args.join(", ")})`;
          case "endsWith": return `${obj}.ends_with(${args.join(", ")})`;
          case "indexOf":
            t1(losses, "rust/index-of", "indexOf emitted as .find(); returns Option<usize>, not -1");
            return `${obj}.find(${args.join(", ")})`;
          case "map": return `${obj}.into_iter().map(${args.join(", ")}).collect::<Vec<_>>()`;
          case "filter": return `${obj}.into_iter().filter(${args.join(", ")}).collect::<Vec<_>>()`;
          case "flatMap": return `${obj}.into_iter().flat_map(${args.join(", ")}).collect::<Vec<_>>()`;
          case "find": return `${obj}.into_iter().find(${args.join(", ")})`;
          case "some": return `${obj}.iter().any(${args.join(", ")})`;
          case "every": return `${obj}.iter().all(${args.join(", ")})`;
          case "forEach": return `${obj}.into_iter().for_each(${args.join(", ")})`;
          case "reduce": return e.args.length > 1
            ? `${obj}.into_iter().fold(${self(e.args[1]!)}, ${self(e.args[0]!)})`
            : `${obj}.into_iter().reduce(${args.join(", ")})`;
          case "getOrDefault": return e.args.length > 1
            ? `${obj}.get(${self(e.args[0]!)}).cloned().unwrap_or(${self(e.args[1]!)})`
            : `${obj}.get(${args.join(", ")})`;
          case "keys": return `${obj}.keys().cloned().collect::<Vec<_>>()`;
          case "values": return `${obj}.values().cloned().collect::<Vec<_>>()`;
          case "items": case "entries": return `${obj}.iter().collect::<Vec<_>>()`;
          case "slice": {
            const from = e.args[0] && e.args[0].kind !== "null" ? self(e.args[0]) : "";
            const to = e.args[1] && e.args[1].kind !== "null" ? self(e.args[1]) : "";
            return `&${obj}[${from}..${to}]`;
          }
          case "extend": return `${obj}.extend(${args.join(", ")})`;
          case "update": return `${obj}.extend(${args.join(", ")})`;
          case "count": return e.args.length
            ? `${obj}.iter().filter(|__x| *__x == ${self(e.args[0]!)}).count()` : `${obj}.len()`;
          case "containsKey": return `${obj}.contains_key(${args.join(", ")})`;
          case "title": case "capitalize":
            t1(losses, "rust/title", `${m} has no Rust std equivalent; emitted as-is`);
            return `${obj}.${m}(${args.join(", ")})`;
        }
      }
      return `${self(e.callee)}(${args.join(", ")})`;
    }
    case "member": {
      if (e.name === "length") return `${self(e.object)}.len()`;
      if (e.optional) {
        t1(losses, "rust/optional-chain", "optional chaining emitted as plain member access");
        return `${self(e.object)}.${e.name}`;
      }
      const flat = flattenName(e);
      if (flat) {
        const segs = flat.split(".");
        const roots = ["std", "tokio", "crate", "super", "thread", "fs", "io", "process", "env"];
        if (/^[A-Z]/.test(segs[0]!) || roots.includes(segs[0]!)) return segs.join("::");
      }
      return `${self(e.object)}.${e.name}`;
    }
    case "index": {
      const idx = e.index.kind === "int" ? self(e.index) : `(${self(e.index)}) as usize`;
      if (e.index.kind !== "int") t1(losses, "rust/index-cast", "index cast to usize");
      return `${self(e.object)}[${idx}]`;
    }
    case "lambda": {
      const params = e.params.map((pp) => pp.type ? `${pp.name}: ${rustType(pp.type, losses)}` : pp.name).join(", ");
      const body = Array.isArray(e.body)
        ? `{\n${indent(renderStmts(e.body, losses))}\n}` : self(e.body);
      return e.async ? `|${params}| async move ${Array.isArray(e.body) ? body : `{ ${body} }`}`
        : `|${params}| ${body}`;
    }
    case "new": {
      const name = e.callee.kind === "name" ? e.callee.name : self(e.callee);
      return e.fields?.length
        ? `${name} { ${e.fields.map((f, i) => `${f}: ${self(e.args[i]!)}`).join(", ")} }`
        : `${name}::new(${e.args.map(self).join(", ")})`;
    }
    case "await": return `${self(e.expr)}.await`;
    case "native":
      t2(losses, `native/${e.lang}`, "native block cannot emit as Rust");
      return `/* slop T2 native ${e.lang}: ${e.source.replace(/\*\//g, "* /")} */ todo!()`;
  }
}

function collectAssigned(node: unknown, set: Set<string>) {
  if (Array.isArray(node)) { node.forEach((n) => collectAssigned(n, set)); return; }
  if (node && typeof node === "object") {
    const o = node as Record<string, unknown>;
    const target = (o.kind === "assign" ? o.target : o.kind === "binary" && ["+=", "-=", "*=", "/=", "%="].includes(o.op as string) ? o.left : null) as Expr | null;
    if (target?.kind === "name") set.add(target.name);
    Object.values(o).forEach((v) => collectAssigned(v, set));
  }
}

/** Render __class/__interface/__enum markers as Rust items. */
function markerDecl(e: Expr, losses: Losses): string | null {
  if (e.kind !== "call" || e.callee.kind !== "name") return null;
  const m = e.callee.name;
  if (!["__class", "__interface", "__enum"].includes(m)) return null;
  const str = (x?: Expr) => x?.kind === "string" ? x.value : "";
  const entries = (x?: Expr) => x?.kind === "map" ? x.entries : [];
  const name = str(e.args[0]);
  if (m === "__enum")
    return `enum ${name} {\n${entries(e.args[1]).map((en) =>
      `  ${str(en.key)}${en.value.kind !== "null" ? ` = ${expr(en.value, losses)}` : ""},`).join("\n")}\n}`;
  if (m === "__interface") {
    const methods = entries(e.args[3]).flatMap((en) => en.value.kind === "lambda"
      ? [`  ${en.value.async ? "async " : ""}fn ${str(en.key)}(&self${en.value.params.map((x) => `, ${x.name}: ${rustType(x.type, losses)}`).join("")})${en.value.ret && en.value.ret.kind !== "void" ? ` -> ${rustType(en.value.ret, losses)}` : ""};`] : []);
    return `trait ${name}${str(e.args[1]) ? `: ${str(e.args[1])}` : ""} {\n${methods.join("\n")}\n}`;
  }
  const fields = entries(e.args[3]);
  const structDecl = `struct ${name} {\n${fields.map((en) => `  pub ${str(en.key)}: i64,`).join("\n")}\n}`;
  const methods = entries(e.args[2]).flatMap((en) => {
    if (en.value.kind !== "lambda") return [];
    const lam = en.value, raw = str(en.key);
    const isStatic = raw.startsWith("static:");
    const mname = raw.replace(/^static:/, "");
    const params = [isStatic || mname === "constructor" ? "" : "&self",
      ...lam.params.map((x) => `${x.name}: ${rustType(x.type, losses)}`)]
      .filter(Boolean).join(", ");
    const b = Array.isArray(lam.body) ? renderStmts(lam.body, losses)
      : `return ${expr(lam.body, losses)};`;
    return [`  pub ${lam.async ? "async " : ""}fn ${mname === "constructor" ? "new" : mname}(${params}) {\n${indent(b, 2)}\n  }`];
  });
  return methods.length ? `${structDecl}\nimpl ${name} {\n${methods.join("\n\n")}\n}` : structDecl;
}

function renderStmts(stmts: Stmt[], losses: Losses): string {
  const assigned = new Set<string>();
  collectAssigned(stmts, assigned);
  return stmts.map((s) => renderStmt(s, losses, assigned)).filter(Boolean).join("\n");
}

function renderStmt(s: Stmt, losses: Losses, assigned: Set<string>): string {
  const body = (ss: Stmt[]) => renderStmts(ss, losses);
  switch (s.kind) {
    case "let": {
      const mut = s.mutable || assigned.has(s.name) || !s.init ? "mut " : "";
      const ann = s.type && s.type.kind !== "any" ? `: ${rustType(s.type, losses)}` : "";
      return `let ${mut}${s.name}${ann}${s.init ? ` = ${expr(s.init, losses)}` : ""};`;
    }
    case "assign": return `${expr(s.target, losses)} ${s.op} ${expr(s.value, losses)};`;
    case "return": return `return${s.value ? " " + expr(s.value, losses) : ""};`;
    case "expr": {
      const marker = markerDecl(s.expr, losses);
      if (marker) return marker;
      if (s.expr.kind === "lambda" && s.expr.name) {
        const lam = s.expr;
        const params = lam.params.map((pp) => `${pp.name}: ${rustType(pp.type, losses)}`).join(", ");
        const ret = lam.ret && lam.ret.kind !== "void" ? ` -> ${rustType(lam.ret, losses)}` : "";
        const b = Array.isArray(lam.body) ? renderStmts(lam.body, losses)
          : `return ${expr(lam.body, losses)};`;
        return `${lam.async ? "async " : ""}fn ${lam.name}(${params})${ret} {\n${indent(b)}\n}`;
      }
      return `${expr(s.expr, losses)};`;
    }
    case "if": {
      const els = !s.else?.length ? ""
        : s.else.length === 1 && s.else[0]!.kind === "if"
          ? ` else ${renderStmt(s.else[0]!, losses, assigned)}`
          : ` else {\n${indent(body(s.else))}\n}`;
      return `if ${expr(s.cond, losses)} {\n${indent(body(s.then))}\n}${els}`;
    }
    case "while": return `while ${expr(s.cond, losses)} {\n${indent(body(s.body))}\n}`;
    case "forRange":
      return `for ${assigned.has(s.name) ? "mut " : ""}${s.name} in ${expr(s.from, losses)}${s.inclusive ? "..=" : ".."}${expr(s.to, losses)} {\n${indent(body(s.body))}\n}`;
    case "forEach": {
      const mut = assigned.has(s.name) ? "mut " : "";
      if (s.keyName && s.keyKind === "index")
        return `for (${s.keyName}, ${mut}${s.name}) in ${expr(s.iter, losses)}.into_iter().enumerate() {\n${indent(body(s.body))}\n}`;
      if (s.keyName)
        return `for (${s.keyName}, ${mut}${s.name}) in &${expr(s.iter, losses)} {\n${indent(body(s.body))}\n}`;
      if (s.keyKind === "key")
        return `for ${s.name} in ${expr(s.iter, losses)}.keys() {\n${indent(body(s.body))}\n}`;
      return `for ${mut}${s.name} in ${expr(s.iter, losses)} {\n${indent(body(s.body))}\n}`;
    }
    case "forC": {
      // for (let i = a; i < b; i++) -> for i in a..b ; otherwise while-loop
      const init = s.init?.kind === "let" ? s.init : null;
      const cond = s.cond?.kind === "binary" && (s.cond.op === "<" || s.cond.op === "<=")
        && s.cond.left.kind === "name" && init && s.cond.left.name === init.name ? s.cond : null;
      const stepOk = s.step?.kind === "assign" && s.step.op === "+="
        && s.step.target.kind === "name" && init && s.step.target.name === init.name
        && s.step.value.kind === "int" && s.step.value.value === 1;
      if (init?.init && cond && stepOk) {
        const inner = new Set(assigned); inner.delete(init.name); // step i += 1 is the range itself
        collectAssigned(s.body, inner);
        return renderStmt({ kind: "forRange", name: init.name, from: init.init, to: cond.right,
          inclusive: cond.op === "<=", body: s.body }, losses, inner);
      }
      t1(losses, "rust/for-c", "C-style for emitted as init + while loop");
      const parts: string[] = [];
      if (s.init) parts.push(renderStmt(s.init, losses, assigned));
      const inner = [...s.body, ...(s.step ? [s.step] : [])];
      parts.push(`while ${s.cond ? expr(s.cond, losses) : "true"} {\n${indent(body(inner))}\n}`);
      return parts.join("\n");
    }
    case "try": {
      t1(losses, "rust/try", "try/catch bridged as catch_unwind; finally runs after");
      if (s.catches && s.catches.length > 1)
        t1(losses, "rust/try-catches", "multiple typed catches: only the first handler rendered (panic payload has no typed dispatch)");
      const catchArm = s.catchBody
        ? `Err(${s.catchName ?? "e"}) => {\n${indent(body(s.catchBody))}\n}` : "Err(_) => {}";
      return `match std::panic::catch_unwind(|| {\n${indent(body(s.body))}\n}) {\n  Ok(_) => {}\n  ${catchArm}\n}` +
        (s.finallyBody ? `\n${body(s.finallyBody)}` : "");
    }
    case "throw": return `panic!("{}", ${s.value ? expr(s.value, losses) : '"error"'});`;
    case "break": return "break;";
    case "continue": return "continue;";
    case "comment": return `// ${s.text}`;
    case "native":
      t2(losses, `native/${s.lang}`, "native block cannot emit as Rust");
      return `// slop T2 native ${s.lang}: ${s.source.replace(/\n/g, "\n// ")}`;
  }
}

function inferConstType(e: Expr, losses: Losses): string {
  switch (e.kind) {
    case "int": return "i64"; case "float": return "f64"; case "bool": return "bool";
    case "string": case "interp": return "&str";
    case "array": return `[${e.items[0] ? inferConstType(e.items[0], losses) : "i64"}; ${e.items.length}]`;
    default: t1(losses, "rust/const-type", "const type inferred as i64"); return "i64";
  }
}

// ---------- lift: expressions ----------
function allowed<T>(ctx: Ctx, f: () => T): T {
  const save = ctx.noStruct; ctx.noStruct = 0;
  try { return f(); } finally { ctx.noStruct = save; }
}

function formatExpr(fmt: string, positional: Expr[], named: Map<string, Expr>, ctx: Ctx): Expr {
  const parts: (string | Expr)[] = [];
  let cur = "", nextArg = 0;
  const pushExpr = (e: Expr) => { parts.push(cur); cur = ""; parts.push(e); };
  for (let i = 0; i < fmt.length; i++) {
    const c = fmt[i]!;
    if (c === "{" && fmt[i + 1] === "{") { cur += "{"; i++; continue; }
    if (c === "}" && fmt[i + 1] === "}") { cur += "}"; i++; continue; }
    if (c === "{") {
      const end = fmt.indexOf("}", i);
      if (end < 0) { cur += c; continue; }
      const spec = fmt.slice(i + 1, end); i = end;
      const [head, ...rest] = spec.split(":");
      if (rest.length || spec.includes("?"))
        t1(ctx.losses, "rust/format-spec", `format spec {${spec}} lowered to plain {}; formatting dropped`);
      if (head === "") pushExpr(positional[nextArg++] ?? { kind: "name", name: "_" });
      else if (/^\d+$/.test(head!)) pushExpr(positional[Number(head)] ?? { kind: "name", name: "_" });
      else if (/^[A-Za-z_]\w*$/.test(head!))
        pushExpr(named.get(head!) ?? { kind: "name", name: head! }); // inline capture {x}
      else pushExpr(positional[nextArg++] ?? { kind: "name", name: "_" });
      continue;
    }
    cur += c;
  }
  parts.push(cur);
  if (parts.length === 1) return { kind: "string", value: cur };
  return { kind: "interp", parts };
}

function macroArgs(p: Parser, ctx: Ctx, close: string): { args: Expr[]; named: Map<string, Expr> } {
  const args: Expr[] = []; const named = new Map<string, Expr>();
  if (!p.is(close)) do {
    if (p.peek().kind === "ident" && p.peek(1).value === "=") {
      const name = p.next().value; p.next();
      named.set(name, allowed(ctx, () => p.parseExpr()));
    } else args.push(allowed(ctx, () => p.parseExpr()));
  } while (p.match(",") && !p.is(close));
  p.expect(close);
  return { args, named };
}

function skipBalanced(p: Parser, open: string, close: string): string {
  const start = p.peek().span.start;
  p.expect(open);
  let depth = 1, end = p.peek().span.end;
  while (depth > 0 && !p.eof()) {
    const t = p.next(); end = t.span.end;
    if (t.kind !== "punct") continue;
    if (t.value === open) depth++;
    else if (t.value === close) depth--;
  }
  return ""; // caller slices via spans if needed; start kept for debugging
  void start; void end;
}

function parseMacro(p: Parser, ctx: Ctx): Expr {
  const nameTok = p.next(); const name = nameTok.value;
  p.expect("!");
  const open = p.next().value;
  const close = open === "(" ? ")" : open === "[" ? "]" : "}";
  const l = ctx.losses;
  const fmtCall = (args: Expr[], named: Map<string, Expr>): Expr => {
    const [first, ...rest] = args;
    if (!first) return { kind: "string", value: "" };
    if (first.kind === "string") return formatExpr(first.value, rest, named, ctx);
    return first;
  };
  switch (name) {
    case "println": case "print": case "eprintln": case "eprint": {
      if (name.startsWith("e")) t1(l, "rust/stderr", `${name}! lowered to print (stdout)`);
      if (name === "print" || name === "eprint") t1(l, "rust/print-newline", "print! (no newline) lowered to print");
      const { args, named } = macroArgs(p, ctx, close);
      return { kind: "call", callee: { kind: "name", name: "print" }, args: [fmtCall(args, named)] };
    }
    case "format": {
      const { args, named } = macroArgs(p, ctx, close);
      return fmtCall(args, named);
    }
    case "vec": {
      if (p.is(close)) { p.next(); return { kind: "array", items: [] }; }
      const first = allowed(ctx, () => p.parseExpr());
      if (p.match(";")) {
        p.parseExpr(); p.expect(close);
        t1(l, "rust/vec-repeat", "vec![v; n] lowered to [v]; repeat count dropped");
        return { kind: "array", items: [first] };
      }
      const items = [first];
      while (p.match(",")) { if (p.is(close)) break; items.push(allowed(ctx, () => p.parseExpr())); }
      p.expect(close);
      return { kind: "array", items };
    }
    case "panic": case "assert": case "assert_eq": case "assert_ne": {
      const { args } = macroArgs(p, ctx, close);
      if (name === "panic") t1(l, "rust/panic", "panic! lowered to panic call");
      return { kind: "call", callee: { kind: "name", name }, args };
    }
    case "write": case "writeln": {
      const { args, named } = macroArgs(p, ctx, close);
      t1(l, "rust/write", `${name}! writer dropped; lowered to print`);
      return { kind: "call", callee: { kind: "name", name: "print" },
        args: [fmtCall(args.slice(1), named)] };
    }
    case "todo": case "unimplemented": case "unreachable": {
      macroArgs(p, ctx, close);
      t2(l, `rust/${name}`, `${name}! is native-only`);
      return { kind: "native", source: `${name}!()`, lang: "rust" };
    }
    default: {
      t2(l, "rust/macro", `macro ${name}! is native-only`);
      // rewind one token (the open delim) and skip balanced
      p.pos--;
      const start = nameTok.span.start;
      skipBalanced(p, open, close);
      const end = p.toks[p.pos - 1]?.span.end ?? start;
      return { kind: "native", source: ctx.source.slice(start, end), lang: "rust" };
    }
  }
}

function parseClosure(p: Parser, ctx: Ctx): Expr {
  const params: Param[] = [];
  if (p.match("||")) { /* no params */ }
  else {
    p.expect("|");
    if (!p.is("|")) do {
      p.match("mut"); p.match("ref");
      if (p.is("(")) { skipBalanced(p, "(", ")"); t2(ctx.losses, "rust/pattern", "closure pattern param lowered to placeholder");
        params.push({ name: `arg${params.length}` }); }
      else {
        const name = p.ident();
        const type = p.match(":") ? parseType(p, ctx) : undefined;
        params.push({ name, type });
      }
    } while (p.match(","));
    p.expect("|");
  }
  const ret = p.match("->") ? parseType(p, ctx) : undefined;
  const body = p.is("{")
    ? parseBlock(p, ctx, ret?.kind !== "void")
    : allowed(ctx, () => p.parseExpr());
  return { kind: "lambda", params, ret, body };
}

function blockToExpr(stmts: Stmt[], ctx: Ctx, construct: string, forceLambda = false): Expr {
  if (!forceLambda && stmts.length === 1 && stmts[0]!.kind === "return" && stmts[0]!.value)
    return (stmts[0] as Extract<Stmt, { kind: "return" }>).value!;
  if (!stmts.length) return { kind: "null" };
  t1(ctx.losses, construct, "block expression lowered to immediately-called lambda");
  return { kind: "call", callee: { kind: "lambda", params: [], body: stmts }, args: [] };
}

type MatchCase = { values: Expr[] | null; body: Stmt[]; cond?: Expr; capture?: string };

/** match subject { pat => expr, pat if guard => { stmts } } — literal/or/
 *  range/Some(x)/Ok(x)/binding patterns; struct/tuple patterns stay T2. */
function parseMatch(p: Parser, ctx: Ctx): { subject: Expr; cases: MatchCase[] } {
  const l = ctx.losses;
  p.expect("match");
  ctx.noStruct++;
  const subject = p.parseExpr();
  ctx.noStruct--;
  p.expect("{");
  const cases: MatchCase[] = [];
  while (!p.is("}") && !p.eof()) {
    // pattern alternatives separated by |
    let values: Expr[] | null = [];
    let cond: Expr | undefined;
    let capture: string | undefined;
    for (;;) {
      const t = p.peek();
      if (t.value === "_") { p.next(); values = null; }
      else if (["Some", "Ok"].includes(t.value) && p.peek(1).value === "(") {
        p.next(); p.expect("(");
        if (p.peek().kind === "ident" && p.peek().value !== "_") capture = p.ident();
        else p.next();
        p.expect(")");
        values = null;
        cond = { kind: "binary", op: "!=", left: subject, right: { kind: "null" } };
        t1(l, "rust/match-option", `${t.value}(x) pattern lowered to subject != null with x = subject`);
      } else if (t.value === "Err" && p.peek(1).value === "(") {
        p.next(); skipBalanced(p, "(", ")");
        t2(l, "rust/result", "Err(e) match arm is native-only");
        values = null;
        cond = { kind: "bool", value: false };
      } else if (t.value === "None") {
        p.next();
        values!.push({ kind: "null" });
      } else if (t.kind === "num" || t.kind === "str" || t.value === "-") {
        // literal only: parseExpr would eat `2 | 3` / `0..=9` as operators
        let first: Expr;
        if (p.match("-")) {
          const n = p.next();
          first = { kind: n.value.includes(".") ? "float" : "int", value: -parseFloat(n.value) };
        } else {
          const tok = p.next();
          first = tok.kind === "str" ? { kind: "string", value: tok.value }
            : { kind: tok.value.includes(".") ? "float" : "int", value: parseFloat(tok.value) };
        }
        if (p.is("..=") || p.is("..")) {
          const inclusive = p.next().value === "..=";
          const hiTok = p.next();
          const hi: Expr = hiTok.value === "-"
            ? { kind: "int", value: -parseFloat(p.next().value) }
            : { kind: "int", value: parseFloat(hiTok.value) };
          const rangeCond: Expr = { kind: "binary", op: "&&",
            left: { kind: "binary", op: ">=", left: subject, right: first },
            right: { kind: "binary", op: inclusive ? "<=" : "<", left: subject, right: hi } };
          cond = cond ? { kind: "binary", op: "||", left: cond, right: rangeCond } : rangeCond;
          values = null;
        } else values!.push(first);
      } else if (t.kind === "ident" && p.peek(1).value === "::") {
        values!.push(p.parseExpr()); // Color::Red
      } else if (t.kind === "ident" && ["=>", "if", "|"].includes(p.peek(1).value)) {
        if (/^[A-Z]/.test(t.value)) values!.push(p.parseExpr()); // unit variant
        else { capture = p.ident(); values = null; }
      } else {
        t2(l, "rust/match-pattern", `match pattern at line ${t.span.line} is native-only (struct/tuple/slice patterns)`);
        // skip to =>
        let depth = 0;
        while (!p.eof() && !(depth === 0 && p.is("=>"))) {
          const v = p.next().value;
          if (["(", "[", "{"].includes(v)) depth++;
          else if ([")", "]", "}"].includes(v)) depth--;
        }
        values = null;
        cond = { kind: "bool", value: false };
        break;
      }
      if (!p.match("|")) break;
    }
    if (p.match("if")) {
      const guard = p.parseExpr();
      cond = cond ? { kind: "binary", op: "&&", left: cond, right: guard } : guard;
      if (values && values.length) {
        // literal + guard: fold literal test into cond
        const litCond = values
          .map((v): Expr => ({ kind: "binary", op: "==", left: subject, right: v }))
          .reduce((a, b): Expr => ({ kind: "binary", op: "||", left: a, right: b }));
        cond = { kind: "binary", op: "&&", left: litCond, right: cond };
        values = null;
      }
    }
    p.expect("=>");
    let body: Stmt[];
    if (p.is("{")) body = parseBlock(p, ctx, true);
    else {
      const e = allowed(ctx, () => p.parseExpr());
      body = [{ kind: "expr", expr: e }];
    }
    p.match(",");
    if (capture)
      body = [{ kind: "let", name: capture, mutable: false, init: subject }, ...body];
    cases.push({ values, body, cond, capture });
  }
  p.expect("}");
  t1(l, "rust/match", "match lowered to if/ternary chain");
  return { subject, cases };
}

function matchCasesToIf(subject: Expr, cases: MatchCase[], losses: Losses): Stmt[] {
  // cond-carrying cases (range/Some/guard) become values=null with an
  // if-wrapper; convert to switchToIf shape via subject=null trick:
  // each case becomes a boolean-valued case on a synthetic subject.
  const hasCond = cases.some((c) => c.cond);
  if (!hasCond) return switchToIf(subject, cases, { losses, construct: "rust/match" });
  const boolCases = cases.map((c) => {
    if (c.cond) return { values: [c.cond], body: c.body };
    if (c.values === null) return { values: null, body: c.body };
    const cond = c.values
      .map((v): Expr => ({ kind: "binary", op: "==", left: subject, right: v }))
      .reduce((a, b): Expr => ({ kind: "binary", op: "||", left: a, right: b }));
    return { values: [cond], body: c.body };
  });
  return switchToIf(null, boolCases, { losses, construct: "rust/match" });
}

function primaryHook(p: Parser, ctx: Ctx): Expr | null {
  const t = p.peek(), l = ctx.losses;
  if (t.value === "|" || t.value === "||") return parseClosure(p, ctx);
  if (t.value === "&") {
    p.next(); p.match("mut");
    t1(l, "rust/borrow", "&expr borrow lowered to owned value");
    return p.parseUnary();
  }
  if (t.value === "*") {
    p.next();
    t1(l, "rust/deref", "*expr deref lowered to value");
    return p.parseUnary();
  }
  if (t.value === "(") {
    p.next();
    if (p.match(")")) return { kind: "null" };
    const first = allowed(ctx, () => p.parseExpr());
    if (p.match(",")) {
      const items = [first];
      while (!p.is(")")) { items.push(allowed(ctx, () => p.parseExpr())); if (!p.match(",")) break; }
      p.expect(")");
      t1(l, "rust/tuple", "tuple lowered to array");
      return { kind: "array", items };
    }
    p.expect(")"); return first;
  }
  if (t.value === "[") {
    p.next();
    if (p.match("]")) return { kind: "array", items: [] };
    const first = allowed(ctx, () => p.parseExpr());
    if (p.match(";")) {
      p.parseExpr(); p.expect("]");
      t1(l, "rust/array-repeat", "[v; n] lowered to [v]; repeat count dropped");
      return { kind: "array", items: [first] };
    }
    const items = [first];
    while (p.match(",")) { if (p.is("]")) break; items.push(allowed(ctx, () => p.parseExpr())); }
    p.expect("]");
    return { kind: "array", items };
  }
  if (t.value === "{") return blockToExpr(parseBlock(p, ctx, true), ctx, "rust/block-expr");
  if (t.value === "::" && p.peek(1).kind === "ident") { p.next(); return parsePath(p, ctx); }
  if (t.kind !== "ident") return null;
  if (t.value === "move" && ["|", "||"].includes(p.peek(1).value)) {
    p.next(); t1(l, "rust/move-capture", "move closure capture dropped");
    return parseClosure(p, ctx);
  }
  if (t.value === "async") {
    p.next(); p.match("move");
    t1(l, "rust/async-block", "async block lifted as async lambda; executor not in IR");
    if (p.is("{")) {
      const e = blockToExpr(parseBlock(p, ctx, true), ctx, "rust/async-block", true);
      if (e.kind === "call" && e.callee.kind === "lambda")
        e.callee = { ...e.callee, async: true };
      return e;
    }
    return p.parseExpr();
  }
  if (t.value === "unsafe" && p.peek(1).value === "{") {
    p.next(); t2(l, "rust/unsafe", "unsafe block is native-only");
    return blockToExpr(parseBlock(p, ctx, true), ctx, "rust/unsafe");
  }
  if (t.value === "match") {
    // own try emit: match std::panic::catch_unwind(|| { body }) {
    //   Ok(_) => {} Err(e) => { catch } }  -> IR try
    const save = p.pos, lossMark = l.entries.length;
    try {
      p.next();
      const subj = p.parseExpr();
      const isCatchUnwind = subj.kind === "call" &&
        JSON.stringify(subj.callee).includes("catch_unwind");
      if (!isCatchUnwind) throw new Error("not catch_unwind");
      const lam = (subj as Extract<Expr, { kind: "call" }>).args[0];
      const tryBody: Stmt[] = lam?.kind === "lambda"
        ? Array.isArray(lam.body) ? lam.body
          : [{ kind: "expr", expr: lam.body }] : [];
      p.expect("{");
      let catchName: string | undefined, catchBody: Stmt[] | undefined;
      while (!p.is("}") && !p.eof()) {
        const pat = p.next().value;
        let name: string | undefined;
        if (p.match("(")) {
          if (p.peek().kind === "ident") name = p.ident(); else p.next();
          p.expect(")");
        }
        p.expect("=>");
        const armBody = p.is("{") ? parseBlock(p, ctx, false)
          : [{ kind: "expr", expr: p.parseExpr() } as Stmt];
        p.match(",");
        if (pat === "Err") { catchName = name; catchBody = armBody; }
      }
      p.expect("}");
      p.match(";");
      t1(l, "rust/try", "catch_unwind lifted as IR try");
      return [{ kind: "try", body: tryBody, catchName, catchBody }];
    } catch {
      p.pos = save; l.entries.length = lossMark;
    }
    const { subject, cases } = parseMatch(p, ctx);
    const def = cases.find((c) => c.values === null && !c.cond);
    const fallback: Expr = def && def.body.length === 1 && def.body[0]!.kind === "expr"
      ? (def.body[0] as Extract<Stmt, { kind: "expr" }>).expr
      : def ? { kind: "call", callee: { kind: "lambda", params: [], body: def.body }, args: [] }
      : { kind: "null" };
    if (!cases.some((c) => c.cond)) return matchToTernary(subject, cases, fallback);
    let out = fallback;
    for (let i = cases.length - 1; i >= 0; i--) {
      const c = cases[i]!;
      if (c.values === null && !c.cond) continue;
      const cond = c.cond ?? c.values!
        .map((v): Expr => ({ kind: "binary", op: "==", left: subject, right: v }))
        .reduce((a, b): Expr => ({ kind: "binary", op: "||", left: a, right: b }));
      const val: Expr = c.body.length === 1 && c.body[0]!.kind === "expr"
        ? (c.body[0] as Extract<Stmt, { kind: "expr" }>).expr
        : { kind: "call", callee: { kind: "lambda", params: [], body: c.body }, args: [] };
      out = { kind: "ternary", cond, then: val, else: out };
    }
    return out;
  }
  if (t.value === "if") { // if-expression (statement if handled in parseOne)
    const stmt = parseIf(p, ctx, true);
    t1(l, "rust/if-expr", "if-expression lowered to immediately-called lambda");
    return { kind: "call", callee: { kind: "lambda", params: [], body: [stmt] }, args: [] };
  }
  if (t.value === "loop") {
    p.next(); t1(l, "rust/loop", "loop lowered to while true");
    const body = parseBlock(p, ctx, false);
    return blockToExpr([{ kind: "while", cond: { kind: "bool", value: true }, body }], ctx, "rust/loop");
  }
  if (p.peek(1).value === "!" && ["(", "[", "{"].includes(p.peek(2).value))
    return parseMacro(p, ctx);
  if (p.peek(1).value === "::") return parsePath(p, ctx);
  // struct literal Point { x: 1, y } — not in if/while/for/match scrutinee
  if (ctx.noStruct === 0 && p.peek(1).value === "{"
    && !["if", "while", "for", "match", "return", "let", "else", "loop", "unsafe", "async"].includes(t.value)
    && ((p.peek(2).kind === "ident" && [":", ",", "}"].includes(p.peek(3).value))
      || p.peek(2).value === "}" || p.peek(2).value === "..")) {
    const typeName = p.next().value;
    p.expect("{");
    const entries: { key: Expr; value: Expr }[] = [];
    while (!p.is("}") && !p.eof()) {
      if (p.match("..")) { p.parseExpr(); t1(l, "rust/struct-update", "struct update ..rest dropped"); }
      else {
        const field = p.ident();
        const value = p.match(":") ? p.parseExpr() : { kind: "name", name: field } as Expr;
        entries.push({ key: { kind: "string", value: field }, value });
      }
      if (!p.match(",")) break;
    }
    p.expect("}");
    t1(l, "rust/struct-literal", `struct literal ${typeName} { .. } bridged as constructor with named fields`);
    return { kind: "new", callee: { kind: "name", name: typeName },
      fields: entries.map((en) => (en.key as Extract<Expr, { kind: "string" }>).value),
      args: entries.map((en) => en.value) };
  }
  return null;
}

function parsePath(p: Parser, ctx: Ctx): Expr {
  let e: Expr = { kind: "name", name: p.ident() };
  while (p.is("::")) {
    if (p.peek(1).value === "<") { // turbofish foo::<T>
      p.next(); skipAngles(p);
      t1(ctx.losses, "rust/turbofish", "turbofish type arguments dropped");
      continue;
    }
    if (p.peek(1).kind !== "ident") break;
    p.next();
    e = { kind: "member", object: e, name: p.ident() };
  }
  return e;
}

function rewriteCall(e: Expr, ctx: Ctx): Expr {
  if (e.kind !== "call") return e;
  const l = ctx.losses;
  const flat = flattenName(e.callee);
  const arg0 = e.args[0];
  if (flat && arg0) {
    if (["String.from", "Box.new", "Rc.new", "Arc.new"].includes(flat)) {
      t1(l, "rust/wrapper", `${flat.replace(".", "::")} lowered to its argument`);
      return arg0;
    }
    if (flat === "Some") { t1(l, "rust/option-some", "Some(x) lowered to x; Option wrapping dropped"); return arg0; }
    if (flat === "Ok") { t2(l, "rust/result", "Ok(x) / Result is native-only; lowered to x"); return arg0; }
    if (flat === "Err") { t2(l, "rust/result", "Err(e) / Result is native-only"); return e; }
  }
  if (flat === "Vec.new") return { kind: "array", items: [] };
  if (flat === "HashMap.new" || flat === "BTreeMap.new") return { kind: "map", entries: [] };
  if (flat === "String.new") return { kind: "string", value: "" };
  if (flat && (flat === "spawn" || flat.endsWith(".spawn"))) {
    t2(l, "rust/spawn", `${flat.replace(/\./g, "::")} (task/thread spawn) is native-only`);
    return e;
  }
  if (e.callee.kind === "member") {
    const m = e.callee.name, obj = e.callee.object;
    if (["to_string", "to_owned", "clone"].includes(m)) {
      t1(l, "rust/clone", `.${m}() lowered to value; ownership/clone dropped`);
      return obj;
    }
    if (m === "len") return { kind: "call", callee: { kind: "name", name: "len" }, args: [obj] };
    if (m === "unwrap" || m === "expect") {
      t1(l, "rust/unwrap", `.${m}() lowered to value; panic-on-None/Err dropped`);
      return obj;
    }
    if (m === "unwrap_or" && arg0) {
      t1(l, "rust/unwrap-or", ".unwrap_or(d) lowered to value ?? d");
      return { kind: "binary", op: "??", left: obj, right: arg0 };
    }
    if (m === "unwrap_or_else" && arg0) {
      t1(l, "rust/unwrap-or", ".unwrap_or_else(f) lowered to value ?? f()");
      return { kind: "binary", op: "??", left: obj,
        right: { kind: "call", callee: arg0, args: [] } };
    }
    if (m === "chars")
      return { kind: "call", callee: { kind: "name", name: "__chars" }, args: [obj] };
    if (["iter", "iter_mut", "into_iter", "collect", "ok", "cloned", "copied", "bytes"].includes(m)) {
      t1(l, "rust/iterator", `.${m}() lowered to value; iterator adapter dropped`);
      return obj;
    }
    if (m === "enumerate")
      return { kind: "call", callee: { kind: "name", name: "enumerate" }, args: [obj] };
    if (m === "zip" && arg0)
      return { kind: "call", callee: { kind: "name", name: "zip" }, args: [obj, arg0] };
    if (m === "fold" && arg0 && e.args[1])
      return { kind: "call", callee: { kind: "member", object: obj, name: "reduce" },
        args: [e.args[1], arg0] };
    if (m === "any") return { kind: "call", callee: { kind: "member", object: obj, name: "some" }, args: e.args };
    if (m === "all") return { kind: "call", callee: { kind: "member", object: obj, name: "every" }, args: e.args };
    if (m === "count" && !e.args.length)
      return { kind: "call", callee: { kind: "name", name: "len" }, args: [obj] };
    if (["sum", "min", "max"].includes(m) && !e.args.length)
      return { kind: "call", callee: { kind: "name", name: m }, args: [obj] };
    if (m === "rev")
      return { kind: "call", callee: { kind: "name", name: "reversed" }, args: [obj] };
    if (m === "is_empty")
      return { kind: "binary", op: "==",
        left: { kind: "call", callee: { kind: "name", name: "len" }, args: [obj] },
        right: { kind: "int", value: 0 } };
  }
  return e;
}

function parsePostfix(p: Parser, ctx: Ctx): Expr {
  let e = p.parsePrimary();
  for (;;) {
    if (p.match("(")) {
      const args: Expr[] = [];
      if (!p.is(")")) do { args.push(allowed(ctx, () => p.parseExpr())); } while (p.match(",") && !p.is(")"));
      p.expect(")");
      e = rewriteCall({ kind: "call", callee: e, args }, ctx);
    } else if (p.match(".")) {
      if (p.peek().kind === "num") { // tuple index t.0
        const n = p.next().value;
        t1(ctx.losses, "rust/tuple", "tuple index lowered to _N field");
        e = { kind: "member", object: e, name: `_${n}` };
        continue;
      }
      const name = p.ident();
      if (name === "await" && p.peek().value !== "(") {
        t1(ctx.losses, "rust/async-await", ".await lifted as IR await; future/executor not in IR");
        e = { kind: "await", expr: e };
        continue;
      }
      e = { kind: "member", object: e, name };
    } else if (p.match("[")) {
      if (p.is("..") || p.is("..=")) {
        // a[..2] / a[..] open-start slice
        const incl = p.next().value === "..=";
        const to: Expr = p.is("]") ? { kind: "null" } : allowed(ctx, () => p.parseExpr());
        p.expect("]");
        e = { kind: "call", callee: { kind: "name", name: "slice" },
          args: [e, { kind: "null" },
            incl && to.kind !== "null"
              ? { kind: "binary", op: "+", left: to, right: { kind: "int", value: 1 } } : to] };
        continue;
      }
      const index = allowed(ctx, () => p.parseExpr());
      p.expect("]");
      // a[1..3] / a[1..] / a[1..=3] is a slice, not an index by a range
      e = index.kind === "binary" && (index.op === ".." || index.op === "..=")
        ? { kind: "call", callee: { kind: "name", name: "slice" },
            args: [e, index.left,
              index.right.kind === "name" && index.right.name === "MAX"
                ? { kind: "null" }
                : index.op === "..="
                  ? { kind: "binary", op: "+", left: index.right, right: { kind: "int", value: 1 } }
                  : index.right] }
        : { kind: "index", object: e, index };
    } else if (p.is("::") && p.peek(1).value === "<") {
      p.next(); skipAngles(p);
      t1(ctx.losses, "rust/turbofish", "turbofish type arguments dropped");
    } else if (p.is("as")) {
      p.next();
      const castType = parseType(p, ctx);
      // numeric casts convert: 3.9 as i32 == 3 (truncation), not 3.9
      if (castType.kind === "int")
        e = { kind: "call", callee: { kind: "name", name: "int" }, args: [e] };
      else if (castType.kind === "float")
        e = { kind: "call", callee: { kind: "name", name: "float" }, args: [e] };
      else t1(ctx.losses, "rust/cast", "as-cast dropped; conversion not in IR");
    } else if (p.match("?")) {
      t2(ctx.losses, "rust/try-operator", "? error propagation is native-only");
    } else if (p.is("..") || p.is("..=")) {
      const op = p.next().value;
      const right = [";", ",", ")", "]", "}", "{"].includes(p.peek().value)
        ? (t1(ctx.losses, "rust/range-open", "open range end lowered to MAX"), { kind: "name", name: "MAX" } as Expr)
        : ctx.parseAdd!();
      e = { kind: "binary", op, left: e, right };
    } else return e;
  }
}

// ---------- lift: statements / declarations ----------
function transformTail(stmts: Stmt[]) {
  const last = stmts[stmts.length - 1];
  if (!last) return;
  if (last.kind === "expr") stmts[stmts.length - 1] = { kind: "return", value: last.expr };
  else if (last.kind === "if") { transformTail(last.then); if (last.else) transformTail(last.else); }
}

function parseBlock(p: Parser, ctx: Ctx, tailReturn: boolean): Stmt[] {
  p.expect("{");
  const body: Stmt[] = [];
  while (!p.is("}") && !p.eof()) body.push(...parseOne(p, ctx));
  p.expect("}");
  if (tailReturn) transformTail(body);
  return body;
}

function skipPattern(p: Parser, ctx: Ctx, construct: string, pickLast = false): string {
  // Collect binding idents from a pattern; consume balanced ()/[]/{} groups.
  // pickLast for `for (i, x) in xs.enumerate()` — the value binding matters most.
  const names: string[] = [];
  let name = "_pattern";
  const stop = ["=", ":", ";", ",", ")", "in"];
  while (!p.eof() && !stop.includes(p.peek().value) && p.peek().value !== "=>") {
    const t = p.peek();
    if (["(", "[", "{"].includes(t.value)) {
      const close = t.value === "(" ? ")" : t.value === "[" ? "]" : "}";
      // scan inside for a binding name before skipping
      let depth = 0;
      while (!p.eof()) {
        const tk = p.next();
        if (tk.kind === "punct" && tk.value === t.value) depth++;
        else if (tk.kind === "punct" && tk.value === close) { depth--; if (!depth) break; }
        else if (tk.kind === "ident" && /^[a-z_]/.test(tk.value)
          && !["mut", "ref", "Some", "Ok", "Err", "None"].includes(tk.value)) names.push(tk.value);
      }
    } else {
      if (t.kind === "ident" && /^[a-z_]/.test(t.value)
        && !["mut", "ref"].includes(t.value)) names.push(t.value);
      p.next();
    }
  }
  name = (pickLast ? names[names.length - 1] : names[0]) ?? "_pattern";
  t2(ctx.losses, construct, "pattern matching/binding is native-only; one binding kept");
  return name;
}


type PatBind = { name: string; mutable: boolean; access: (tmp: Expr) => Expr };
/** Tuple/struct/slice pattern -> binds reading from a temp, or null when the
 *  pattern is refutable/complex (caller falls back to T2 skipPattern).
 *  Consumes the pattern only on success. */
function parsePatternBinds(p: Parser, ctx: Ctx): PatBind[] | null {
  const save = p.pos, lossMark = ctx.losses.entries.length;
  const fail = (): null => { p.pos = save; ctx.losses.entries.length = lossMark; return null; };
  const parsePat = (access: (tmp: Expr) => Expr): PatBind[] | null => {
    const mutable = p.match("mut");
    p.match("ref");
    if (p.is("_")) { p.next(); return []; }
    if (p.match("(")) { // tuple pattern
      const out: PatBind[] = [];
      let i = 0;
      while (!p.is(")") && !p.eof()) {
        if (p.match("..")) { /* rest ignored */ }
        else {
          const at = i;
          const sub = parsePat((tmp) => ({ kind: "index", object: access(tmp), index: { kind: "int", value: at } }));
          if (!sub) return null;
          out.push(...sub);
        }
        i++;
        if (!p.match(",")) break;
      }
      if (!p.match(")")) return null;
      return out;
    }
    if (p.match("[")) { // slice pattern [a, b, ..rest] / [first, ..]
      const out: PatBind[] = [];
      let i = 0;
      while (!p.is("]") && !p.eof()) {
        if (p.match("..")) {
          if (p.peek().kind === "ident" && p.peek().value !== "_") {
            const at = i, name = p.ident();
            out.push({ name, mutable: false, access: (tmp) => ({ kind: "call",
              callee: { kind: "name", name: "slice" },
              args: [access(tmp), { kind: "int", value: at }, { kind: "null" }] }) });
          }
        } else {
          const at = i;
          const sub = parsePat((tmp) => ({ kind: "index", object: access(tmp), index: { kind: "int", value: at } }));
          if (!sub) return null;
          out.push(...sub);
        }
        i++;
        if (!p.match(",")) break;
      }
      if (!p.match("]")) return null;
      return out;
    }
    if (p.peek().kind === "ident") {
      const name = p.next().value;
      // Struct pattern: Point { x, y: z, .. } (capitalised, then {)
      if (/^[A-Z]/.test(name) && p.is("{")) {
        p.next();
        const out: PatBind[] = [];
        while (!p.is("}") && !p.eof()) {
          if (p.match("..")) { /* ignore rest */ }
          else {
            p.match("mut"); p.match("ref");
            if (p.peek().kind !== "ident") return null;
            const field = p.ident();
            if (p.match(":")) {
              const sub = parsePat((tmp) => ({ kind: "member", object: access(tmp), name: field }));
              if (!sub) return null;
              out.push(...sub);
            } else if (field !== "_") {
              out.push({ name: field, mutable, access: (tmp) =>
                ({ kind: "member", object: access(tmp), name: field }) });
            }
          }
          if (!p.match(",")) break;
        }
        if (!p.match("}")) return null;
        return out;
      }
      if (["Some", "Ok", "Err", "None"].includes(name)) return null; // refutable
      if (p.is("(") || p.is("@") || p.is("|")) return null;
      return name === "_" ? [] : [{ name, mutable, access }];
    }
    return null;
  };
  const binds = parsePat((tmp) => tmp);
  if (!binds || !binds.length) return fail();
  return binds;
}
let patSeq = 0;

/** Some(x) / Ok(x) / x pattern -> capture name, else null (T2 via skipPattern). */
function parseLetPattern(p: Parser, ctx: Ctx, construct: string): string | null {
  if (["Some", "Ok"].includes(p.peek().value) && p.peek(1).value === "(") {
    p.next(); p.expect("(");
    const name = p.peek().kind === "ident" && p.peek().value !== "_" ? p.ident() : (p.next(), null);
    p.expect(")");
    t1(ctx.losses, construct, "if-let/while-let lowered to != null check with binding");
    return name;
  }
  if (p.peek().kind === "ident" && p.peek(1).value === "=") {
    t1(ctx.losses, construct, "let-pattern lowered to != null check with binding");
    return p.ident();
  }
  skipPattern(p, ctx, construct);
  return null;
}

function parseIf(p: Parser, ctx: Ctx, tailReturn = false): Stmt {
  p.expect("if");
  let cond: Expr;
  let capture: string | null = null;
  let subject: Expr | undefined;
  let temp: string | undefined;
  if (p.match("let")) {
    capture = parseLetPattern(p, ctx, "rust/if-let");
    p.expect("=");
    ctx.noStruct++; subject = p.parseExpr(); ctx.noStruct--;
    // evaluate once: the old form called subject() in the condition
    // AND again for the binding (it.next() advanced twice)
    temp = `__let${patSeq++}`;
    cond = { kind: "binary", op: "!=", left: { kind: "name", name: temp },
      right: { kind: "null" } };
  } else {
    ctx.noStruct++; cond = p.parseExpr(); ctx.noStruct--;
  }
  const then0 = parseBlock(p, ctx, tailReturn);
  const then = capture && temp
    ? [{ kind: "let", name: capture, mutable: false,
        init: { kind: "name", name: temp } } as Stmt, ...then0]
    : then0;
  let els: Stmt[] | undefined;
  if (p.match("else")) {
    if (p.is("if")) els = [parseIf(p, ctx, tailReturn)];
    else els = parseBlock(p, ctx, tailReturn);
  }
  const ifStmt: Stmt = { kind: "if", cond, then, else: els };
  return temp && subject
    ? { kind: "if", cond: { kind: "bool", value: true },
        then: [{ kind: "let", name: temp, mutable: false, init: subject }, ifStmt] }
    : ifStmt;
}

const ASSIGN_OPS = ["=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<=", ">>="];

function parseOne(p: Parser, ctx: Ctx): Stmt[] {
  const l = ctx.losses;
  while (p.match(";")) { /* empty */ }
  const t = p.peek();
  if (t.kind === "comment") { p.next(); return [{ kind: "comment", text: t.value }]; }
  if (t.value === "#" && p.peek(1).value === "[") {
    p.next(); skipBalanced(p, "[", "]");
    t1(l, "rust/attribute", "attribute #[...] dropped");
    return parseOne(p, ctx);
  }
  if (t.value === "{") { // bare block: splice (scope dropped)
    const body = parseBlock(p, ctx, false);
    t1(l, "rust/block-scope", "bare block scope dropped; statements spliced");
    return body;
  }
  if (t.value === "let") {
    p.next();
    const mutable = p.match("mut");
    if (!(p.peek().kind === "ident" && [":", "=", ";"].includes(p.peek(1).value))) {
      const binds = parsePatternBinds(p, ctx);
      if (binds) {
        const type = p.match(":") ? parseType(p, ctx) : undefined;
        void type;
        const init = p.match("=") ? p.parseExpr() : undefined;
        if (p.match("else")) { t2(l, "rust/let-else", "let-else is native-only"); parseBlock(p, ctx, false); }
        p.match(";");
        if (!init) return binds.map((b) => ({ kind: "let" as const, name: b.name,
          mutable: b.mutable || mutable, init: { kind: "null" } as Expr }));
        t1(l, "rust/destructure", "tuple/struct/slice pattern lowered to temp + member/index lets");
        const tmp = `__pat${patSeq++}`;
        return [{ kind: "let", name: tmp, mutable: false, init },
          ...binds.map((b) => ({ kind: "let" as const, name: b.name,
            mutable: b.mutable || mutable,
            init: b.access({ kind: "name", name: tmp }) }))];
      }
    }
    let name: string;
    if (p.peek().kind === "ident" && [":", "=", ";"].includes(p.peek(1).value)) name = p.ident();
    else name = skipPattern(p, ctx, "rust/pattern");
    const type = p.match(":") ? parseType(p, ctx) : undefined;
    const init = p.match("=") ? p.parseExpr() : undefined;
    if (p.match("else")) { t2(l, "rust/let-else", "let-else is native-only"); parseBlock(p, ctx, false); }
    p.match(";");
    return [{ kind: "let", name, type, mutable, init }];
  }
  if (t.value === "const" && p.peek(1).value !== "fn" || t.value === "static") {
    const isStatic = t.value === "static";
    p.next(); const mutable = p.match("mut");
    if (isStatic) t1(l, "rust/static", "static lowered to let");
    const name = p.ident();
    const type = p.match(":") ? parseType(p, ctx) : undefined;
    const init = p.match("=") ? p.parseExpr() : undefined;
    p.match(";");
    return [{ kind: "let", name, type, mutable: isStatic && mutable, init }];
  }
  if (t.value === "return") {
    p.next();
    const value = p.is(";") || p.is("}") ? undefined : p.parseExpr();
    p.match(";");
    return [{ kind: "return", value }];
  }
  if (t.value === "if") return [parseIf(p, ctx)];
  if (t.value === "while") {
    p.next();
    let cond: Expr;
    let capture: string | null = null;
    let subject: Expr | undefined;
    if (p.match("let")) {
      capture = parseLetPattern(p, ctx, "rust/while-let");
      p.expect("=");
      ctx.noStruct++; subject = p.parseExpr(); ctx.noStruct--;
      const body0 = parseBlock(p, ctx, false);
      // evaluate once per iteration (old form: condition + binding
      // each called subject(), advancing iterators twice)
      const name = capture ?? `__let${patSeq++}`;
      return [{ kind: "while", cond: { kind: "bool", value: true }, body: [
        { kind: "let", name, mutable: false, init: subject },
        { kind: "if",
          cond: { kind: "binary", op: "==", left: { kind: "name", name },
            right: { kind: "null" } },
          then: [{ kind: "break" }] },
        ...body0] }];
    }
    ctx.noStruct++; cond = p.parseExpr(); ctx.noStruct--;
    const body = parseBlock(p, ctx, false);
    return [{ kind: "while", cond, body }];
  }
  if (t.value === "for") {
    p.next(); p.match("mut"); p.match("ref");
    let name: string;
    let binds: PatBind[] | null = null;
    if (p.peek().kind === "ident" && p.peek(1).value === "in") name = p.ident();
    else {
      binds = parsePatternBinds(p, ctx);
      name = binds ? `__pat${patSeq++}` : skipPattern(p, ctx, "rust/pattern", true);
    }
    p.expect("in");
    ctx.noStruct++;
    const iter = p.parseExpr();
    ctx.noStruct--;
    const body0 = parseBlock(p, ctx, false);
    if (binds) {
      // for (i, v) in xs.enumerate() -> forEach with index key
      if (binds.length === 2 && iter.kind === "call" &&
          iter.callee.kind === "name" && iter.callee.name === "enumerate" && iter.args[0]) {
        t1(l, "rust/destructure", "enumerate tuple pattern lowered to indexed forEach");
        return [{ kind: "forEach", name: binds[1]!.name, keyName: binds[0]!.name,
          keyKind: "index" as const, iter: iter.args[0], body: body0 }];
      }
      t1(l, "rust/destructure", "for pattern lowered to temp + member/index lets in body");
      const tmp: Expr = { kind: "name", name };
      const body = [...binds.map((b) => ({ kind: "let" as const, name: b.name,
        mutable: b.mutable, init: b.access(tmp) })), ...body0];
      return [{ kind: "forEach", name, iter, body }];
    }
    const body = body0;
    if (iter.kind === "binary" && (iter.op === ".." || iter.op === "..="))
      return [{ kind: "forRange", name, from: iter.left, to: iter.right, inclusive: iter.op === "..=", body }];
    return [{ kind: "forEach", name, iter, body }];
  }
  if (t.value === "loop") {
    p.next(); t1(l, "rust/loop", "loop lowered to while true");
    return [{ kind: "while", cond: { kind: "bool", value: true }, body: parseBlock(p, ctx, false) }];
  }
  if (t.value === "match") {
    // own try emit: match std::panic::catch_unwind(|| { body }) {
    //   Ok(_) => {} Err(e) => { catch } } -> IR try
    const ahead = p.toks.slice(p.pos, p.pos + 8).map((x) => x.value);
    if (ahead.includes("catch_unwind")) {
      p.next(); // match
      while (!p.is("(") && !p.eof()) p.next();
      p.expect("(");
      // closure: || { body }  (or |x| / move ||)
      p.match("move");
      if (p.is("||")) p.next();
      else if (p.match("|")) { while (!p.is("|") && !p.eof()) p.next(); p.expect("|"); }
      const tryBody = p.is("{") ? parseBlock(p, ctx, false)
        : [{ kind: "expr", expr: p.parseExpr() } as Stmt];
      p.expect(")");
      p.expect("{");
      let catchName: string | undefined, catchBody: Stmt[] | undefined;
      while (!p.is("}") && !p.eof()) {
        const pat = p.next().value;
        let name: string | undefined;
        if (p.match("(")) {
          if (p.peek().kind === "ident") name = p.ident(); else p.next();
          p.expect(")");
        }
        p.expect("=>");
        const armBody = p.is("{") ? parseBlock(p, ctx, false)
          : [{ kind: "expr", expr: p.parseExpr() } as Stmt];
        p.match(",");
        if (pat === "Err") { catchName = name; catchBody = armBody; }
      }
      p.expect("}");
      p.match(";");
      t1(l, "rust/try", "catch_unwind lifted as IR try");
      return [{ kind: "try", body: tryBody, catchName, catchBody }];
    }
    const { subject, cases } = parseMatch(p, ctx);
    p.match(";");
    // arm exprs become expr statements; return-valued arms keep return
    return matchCasesToIf(subject, cases, l);
  }
  if (t.value === "unsafe" && p.peek(1).value === "{") {
    p.next(); t2(l, "rust/unsafe", "unsafe block is native-only");
    return parseBlock(p, ctx, false);
  }
  if (t.value === "break" || t.value === "continue") {
    p.next();
    if (!p.is(";") && !p.is("}")) {
      p.parseExpr();
      t1(l, "rust/break-value", `${t.value} value/label dropped`);
    }
    p.match(";");
    return [{ kind: t.value as "break" }];
  }
  if (t.value === "use") {
    while (!p.eof() && !p.is(";")) p.next();
    p.match(";");
    t1(l, "rust/use", "use inside function dropped");
    return [];
  }
  if (t.value === "fn" || (t.value === "async" && p.peek(1).value === "fn")) {
    const isAsync = p.match("async");
    const d = parseFn(p, ctx, false, { async: isAsync });
    if (d.kind === "fn")
      return [{ kind: "let", name: d.name, mutable: false,
        init: { kind: "lambda", params: d.params, ret: d.ret, body: d.body,
          async: d.async } }];
    return [];
  }
  if (["struct", "enum", "trait"].includes(t.value)) {
    const d = parseNestedType(p, ctx);
    t1(l, "rust/nested-decl", `nested ${t.value} kept as marker declaration`);
    return d ? [{ kind: "expr", expr: declToMarker(d) }] : [];
  }
  if (t.value === "impl") {
    // nested impl (own emit shape for nested class) -> __class marker
    p.next();
    if (p.is("<")) skipAngles(p);
    const header: string[] = [];
    while (!p.eof() && !p.is("{")) {
      if (p.is("<")) { skipAngles(p); continue; }
      header.push(p.next().value);
    }
    const forIdx = header.lastIndexOf("for");
    const typeName = (forIdx >= 0 ? header.slice(forIdx + 1) : header)
      .filter((x) => /^[A-Za-z_]\w*$/.test(x)).pop() ?? "Impl";
    p.expect("{");
    const methods: Method[] = [];
    while (!p.is("}") && !p.eof()) {
      while (p.match(";")) { /* empty */ }
      if (p.is("}")) break;
      if (p.is("#")) { p.next(); skipBalanced(p, "[", "]"); continue; }
      let mAsync = false, mUnsafe = false;
      for (;;) {
        if (p.match("pub")) { if (p.is("(")) skipBalanced(p, "(", ")"); }
        else if (p.is("async") && p.peek(1).value === "fn") { p.next(); mAsync = true; }
        else if (p.is("unsafe") && p.peek(1).value === "fn") { p.next(); mUnsafe = true; }
        else if (p.is("const") && p.peek(1).value === "fn") p.next();
        else break;
      }
      if (p.is("fn")) {
        const d = parseFn(p, ctx, false, { async: mAsync, unsafe: mUnsafe });
        if (d.kind === "fn") methods.push({
          name: d.name === "new" ? "constructor" : d.name,
          params: d.params, ret: d.ret,
          body: mapExprs(d.body, (e) => e.kind === "name" && e.name === "self"
            ? { kind: "name", name: "this" } : undefined),
          async: d.async, isConstructor: d.name === "new",
          typeParams: d.typeParams });
      } else {
        t1(l, "rust/impl-item", "associated const/type in impl dropped");
        skipItem(p);
      }
    }
    p.expect("}");
    t1(l, "rust/nested-decl", `nested impl ${typeName} kept as marker declaration`);
    return [{ kind: "expr", expr: declToMarker(
      { kind: "class", name: typeName, fields: [], methods }) }];
  }
  if (["mod", "union", "type"].includes(t.value)) {
    t2(l, "rust/nested-decl", `nested ${t.value} declaration is native-only`);
    skipItem(p);
    return [{ kind: "native", source: `${t.value} …`, lang: "rust" }];
  }
  const e = p.parseExpr();
  if (ASSIGN_OPS.includes(p.peek().value) && p.peek().kind === "punct") {
    const op = p.next().value;
    const value = p.parseExpr();
    p.match(";");
    return [{ kind: "assign", target: e, op, value }];
  }
  p.match(";");
  if (e.kind === "native") return [{ kind: "native", source: e.source, lang: "rust" }];
  return [{ kind: "expr", expr: e }];
}

/** trait Name [: bounds] { fn sig; fn default() {} } -> interface-class. */
function parseTrait(p: Parser, ctx: Ctx, exported: boolean): Decl {
  p.expect("trait");
  const name = p.ident();
  if (p.is("<")) { skipAngles(p); t1(ctx.losses, "rust/generics", "trait generic parameters dropped"); }
  let extendsName: string | undefined;
  if (p.match(":")) {
    extendsName = p.ident();
    while (!p.is("{") && !p.eof()) p.next(); // further bounds dropped
    t1(ctx.losses, "rust/trait-bounds", `trait ${name} supertrait bounds beyond ${extendsName} dropped`);
  }
  if (p.is("where")) while (!p.eof() && !p.is("{")) p.next();
  p.expect("{");
  const methods: Method[] = [];
  while (!p.is("}") && !p.eof()) {
    while (p.match(";")) { /* empty */ }
    if (p.is("}")) break;
    if (p.is("#")) { p.next(); skipBalanced(p, "[", "]"); continue; }
    let mAsync = false;
    for (;;) {
      if (p.match("pub")) { if (p.is("(")) skipBalanced(p, "(", ")"); }
      else if (p.is("async") && p.peek(1).value === "fn") { p.next(); mAsync = true; }
      else if (p.is("unsafe") && p.peek(1).value === "fn") p.next();
      else if (p.is("const") && p.peek(1).value === "fn") p.next();
      else break;
    }
    if (p.is("fn")) {
      const d = parseFn(p, ctx, false, { async: mAsync });
      if (d.kind === "fn") methods.push({ name: d.name, params: d.params,
        ret: d.ret, body: d.body, async: d.async, typeParams: d.typeParams });
    } else {
      t1(ctx.losses, "rust/trait-item", "associated const/type in trait dropped");
      skipItem(p);
    }
  }
  p.expect("}");
  return { kind: "class", name, fields: [], methods, extends: extendsName, exported };
}

/** Nested struct/enum/trait inside a body -> Decl (marker at call site). */
function parseNestedType(p: Parser, ctx: Ctx): Decl | null {
  const kw = p.peek().value;
  if (kw === "trait") return parseTrait(p, ctx, false);
  p.next();
  const name = p.ident();
  if (p.is("<")) skipAngles(p);
  if (kw === "enum") {
    p.expect("{");
    const variants: { name: string; value?: Expr }[] = [];
    while (!p.is("}") && !p.eof()) {
      if (p.is("#")) { p.next(); skipBalanced(p, "[", "]"); continue; }
      const vn = p.ident();
      let value: Expr | undefined;
      if (p.is("(")) { skipBalanced(p, "(", ")"); t1(ctx.losses, "rust/enum-payload", "enum variant payload dropped"); }
      else if (p.is("{")) { skipBalanced(p, "{", "}"); t1(ctx.losses, "rust/enum-payload", "enum variant fields dropped"); }
      else if (p.match("=")) value = p.parseExpr();
      variants.push({ name: vn, value });
      if (!p.match(",")) break;
    }
    p.expect("}");
    const decls = enumValueDecls(name, variants, "rust", ctx.losses, false);
    return decls[0] ?? null;
  }
  const fields: { name: string; type?: Type }[] = [];
  if (p.match("{")) {
    while (!p.is("}") && !p.eof()) {
      if (p.is("#")) { p.next(); skipBalanced(p, "[", "]"); continue; }
      p.match("pub"); if (p.is("(")) skipBalanced(p, "(", ")");
      const fname = p.ident();
      fields.push({ name: fname, type: p.match(":") ? parseType(p, ctx) : undefined });
      if (!p.match(",")) break;
    }
    p.expect("}");
  } else if (p.match("(")) {
    let i = 0;
    while (!p.is(")")) {
      p.match("pub");
      fields.push({ name: `_${i++}`, type: parseType(p, ctx) });
      if (!p.match(",")) break;
    }
    p.expect(")"); p.match(";");
  } else p.match(";");
  return { kind: "struct", name, fields, exported: false };
}

function skipItem(p: Parser) {
  let depth = 0, sawBlock = false;
  while (!p.eof()) {
    const t = p.peek();
    if (t.kind === "punct" && ["{", "(", "["].includes(t.value)) { depth++; sawBlock = sawBlock || t.value === "{"; p.next(); continue; }
    if (t.kind === "punct" && ["}", ")", "]"].includes(t.value)) {
      if (depth === 0) return;
      depth--; p.next();
      if (depth === 0 && sawBlock) { p.match(";"); return; }
      continue;
    }
    if (depth === 0 && t.value === ";") { p.next(); return; }
    p.next();
  }
}

function parseParams(p: Parser, ctx: Ctx): Param[] {
  p.expect("(");
  const params: Param[] = [];
  while (!p.is(")") && !p.eof()) {
    if (p.is("#") && p.peek(1).value === "[") { p.next(); skipBalanced(p, "[", "]"); }
    // self / &self / &mut self / mut self: dropped (method -> free fn)
    const save = p.pos;
    p.match("&"); p.match("mut");
    if (p.is("self")) {
      p.next();
      t1(ctx.losses, "rust/self-param", "self receiver dropped; method lowered to free function");
      if (!p.match(",")) break;
      continue;
    }
    p.pos = save;
    p.match("mut"); p.match("ref");
    let name: string;
    if (p.peek().kind === "ident" && [":", ",", ")"].includes(p.peek(1).value)) name = p.ident();
    else name = skipPattern(p, ctx, "rust/pattern");
    const type = p.match(":") ? parseType(p, ctx) : undefined;
    if (p.match("=")) { p.parseExpr(); t1(ctx.losses, "rust/param-default", "param default dropped"); }
    params.push({ name, type });
    if (!p.match(",")) break;
  }
  p.expect(")");
  return params;
}

function parseFn(p: Parser, ctx: Ctx, exported: boolean,
  flags: { async?: boolean; unsafe?: boolean }): Decl {
  if (flags.async) t1(ctx.losses, "rust/async-fn", "async fn lifted as IR async; future/executor not in IR");
  if (flags.unsafe) t2(ctx.losses, "rust/unsafe-fn", "unsafe fn is native-only");
  p.expect("fn");
  const name = p.ident();
  let typeParams: string[] | undefined;
  if (p.is("<")) { typeParams = parseAnglesNames(p); t1(ctx.losses, "rust/generics", "generic bounds bridged; type parameters kept"); }
  const params = parseParams(p, ctx);
  const ret = p.match("->") ? parseType(p, ctx) : undefined;
  if (p.is("where")) { // where clause: skip to body
    t1(ctx.losses, "rust/where-clause", "where clause dropped");
    while (!p.eof() && !p.is("{") && !p.is(";")) p.next();
  }
  if (p.match(";")) return { kind: "fn", name, params, ret, body: [], async: flags.async, exported, typeParams };
  const body = parseBlock(p, ctx, !!ret && ret.kind !== "void");
  return { kind: "fn", name, params, ret, body, async: flags.async, exported, typeParams };
}

function parseUse(p: Parser, ctx: Ctx): Decl {
  p.expect("use");
  const toks: string[] = [];
  while (!p.eof() && !p.is(";")) toks.push(p.next().value);
  p.match(";");
  t1(ctx.losses, "rust/use", "use path lowered to import; crate/module structure not in IR");
  const brace = toks.indexOf("{");
  if (brace >= 0) {
    const source = toks.slice(0, brace).join("").replace(/::$/, "");
    const names = toks.slice(brace + 1, toks.lastIndexOf("}"))
      .join("").split(",").map((s) => s.trim().split(/\s+as\s+/)[0]!).filter(Boolean);
    return { kind: "import", source, names };
  }
  const asIdx = toks.indexOf("as");
  const path = (asIdx >= 0 ? toks.slice(0, asIdx) : toks).join("");
  const alias = asIdx >= 0 ? toks[asIdx + 1] : undefined;
  const cut = path.lastIndexOf("::");
  if (cut > 0) return { kind: "import", source: path.slice(0, cut), names: [path.slice(cut + 2)], alias };
  return { kind: "import", source: path, alias };
}

export const rust = definePreset({
  schema: "slop.preset/1", id: "lang/rust", name: "Rust", extensions: ["rs"],
  semantics: { intOverflow: "panic", division: "trunc", truthiness: "strict-bool",
    null: "option", string: "utf8", async: "future", memory: "ownership" },
  liftCalls: { "println!": "print", "format!": "interp", "vec!": "array" },
  emitCalls: { print: "println!" },
  lift(source) {
    const losses = new Losses();
    const noStr = source.replace(/"(?:\\.|[^"\\])*"/g, '""').replace(/\/\/.*$/gm, "");
    if (/\b(?:break|continue)\s+'[a-z_]\w*/.test(noStr) ||
        /'[a-z_]\w*\s*:\s*(?:loop|for|while)\b/.test(noStr))
      losses.t2("rust/label",
        "labelled break/continue targets an outer loop; plain break/continue would hit the inner loop");
    const src = preprocessRust(source, losses);
    const ctx: Ctx = { losses, source: src, noStruct: 0 };
    const p = new Parser(lex(src), "rust");
    p.onLoss = (tier, construct, detail) => losses.add(tier, construct, detail);
    p.keywords = {
      true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
      None: { kind: "null" },
      Self: { kind: "name", name: "Self" }, self: { kind: "name", name: "self" },
    };
    // Own precedence climbing: shared parser lacks & | ^ << >> (Rust bitwise/shift).
    const levels = [["||"], ["&&"], ["|"], ["^"], ["&"], ["==", "!="],
      ["<", "<=", ">", ">="], ["<<", ">>"], ["+", "-"], ["*", "/", "%"]];
    const parseBin = (level: number): Expr => {
      if (level >= levels.length) return p.parseUnary();
      let left = parseBin(level + 1);
      while (p.peek().kind === "punct" && levels[level]!.includes(p.peek().value)) {
        const op = p.next().value;
        left = { kind: "binary", op, left, right: parseBin(level + 1) };
      }
      return left;
    };
    ctx.parseAdd = () => parseBin(7);
    (p as unknown as { parseExpr: () => Expr }).parseExpr = () => parseBin(0);
    (p as unknown as { parsePostfix: () => Expr }).parsePostfix = () => parsePostfix(p, ctx);
    p.primaryHook = (pp) => primaryHook(pp, ctx);

    const decls: Decl[] = [];
    const structTypeParams = new Map<string, string[]>();
    const implMethods: { typeName: string; method: Method }[] = [];
    while (!p.eof()) {
      while (p.match(";")) { /* empty */ }
      if (p.eof()) break;
      const t = p.peek();
      if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
      if (t.value === "#" && p.peek(1).value === "[") {
        p.next(); skipBalanced(p, "[", "]");
        t1(losses, "rust/attribute", "attribute #[...] (derive/cfg/...) dropped");
        continue;
      }
      let exported = false, isAsync = false, isUnsafe = false;
      for (;;) {
        if (p.match("pub")) {
          exported = true;
          if (p.is("(")) skipBalanced(p, "(", ")");
        } else if (p.is("async") && p.peek(1).value === "fn") { p.next(); isAsync = true; }
        else if (p.is("unsafe") && ["fn", "impl", "trait", "extern"].includes(p.peek(1).value)) { p.next(); isUnsafe = true; }
        else if (p.is("const") && p.peek(1).value === "fn") { p.next(); t1(losses, "rust/const-fn", "const fn lowered to fn"); }
        else if (p.is("extern") && p.peek(1).kind === "str") {
          p.next(); p.next(); t2(losses, "rust/extern", "extern \"C\" / FFI is native-only");
        } else break;
      }
      const kw = p.peek().value;
      if (kw === "use") decls.push(parseUse(p, ctx));
      else if (kw === "fn") decls.push(parseFn(p, ctx, exported, { async: isAsync, unsafe: isUnsafe }));
      else if (kw === "struct") {
        p.next(); const name = p.ident();
        if (p.is("<")) { structTypeParams.set(name, parseAnglesNames(p)); t1(losses, "rust/generics", "generic bounds bridged; type parameters kept"); }
        if (p.is("where")) while (!p.eof() && !p.is("{") && !p.is("(") && !p.is(";")) p.next();
        const fields: { name: string; type?: Type }[] = [];
        if (p.match("{")) {
          while (!p.is("}") && !p.eof()) {
            if (p.is("#")) { p.next(); skipBalanced(p, "[", "]"); continue; }
            p.match("pub"); if (p.is("(")) skipBalanced(p, "(", ")");
            const fname = p.ident();
            const ftype = p.match(":") ? parseType(p, ctx) : undefined;
            fields.push({ name: fname, type: ftype });
            if (!p.match(",")) break;
          }
          p.expect("}");
        } else if (p.match("(")) { // tuple struct
          let i = 0;
          while (!p.is(")") && !p.eof()) {
            p.match("pub");
            fields.push({ name: `_${i++}`, type: parseType(p, ctx) });
            if (!p.match(",")) break;
          }
          p.expect(")"); p.match(";");
          t1(losses, "rust/tuple-struct", "tuple struct fields lowered to _0, _1, ...");
        } else p.match(";");
        decls.push({ kind: "struct", name, fields, exported });
      } else if (kw === "enum") {
        p.next(); const name = p.ident();
        if (p.is("<")) { skipAngles(p); t1(losses, "rust/generics", "generic parameters dropped"); }
        p.expect("{");
        const variants: { name: string; value?: Expr }[] = [];
        while (!p.is("}") && !p.eof()) {
          if (p.is("#")) { p.next(); skipBalanced(p, "[", "]"); continue; }
          const vn = p.ident();
          let value: Expr | undefined;
          if (p.is("(")) { skipBalanced(p, "(", ")"); t1(losses, "rust/enum-payload", "enum variant payload dropped"); }
          else if (p.is("{")) { skipBalanced(p, "{", "}"); t1(losses, "rust/enum-payload", "enum variant fields dropped"); }
          else if (p.match("=")) value = p.parseExpr();
          variants.push({ name: vn, value });
          if (!p.match(",")) break;
        }
        p.expect("}");
        decls.push(...enumValueDecls(name, variants, "rust", losses, exported));
      } else if (kw === "const" || kw === "static") {
        p.next();
        if (kw === "static") { p.match("mut"); t1(losses, "rust/static", "static lowered to const"); }
        const name = p.ident();
        const type = p.match(":") ? parseType(p, ctx) : undefined;
        p.expect("=");
        const value = p.parseExpr();
        p.match(";");
        decls.push({ kind: "const", name, type, value, exported });
      } else if (kw === "type") {
        p.next(); const name = p.ident();
        if (p.is("<")) { skipAngles(p); t1(losses, "rust/generics", "generic parameters dropped"); }
        p.expect("=");
        const type = parseType(p, ctx);
        p.match(";");
        decls.push({ kind: "alias", name, type });
      } else if (kw === "impl") {
        p.next();
        if (p.is("<")) skipAngles(p);
        // header: [Trait for] Type [<..>] [where ..] {
        const header: string[] = [];
        while (!p.eof() && !p.is("{")) {
          if (p.is("<")) { skipAngles(p); continue; }
          header.push(p.next().value);
        }
        const forIdx = header.lastIndexOf("for");
        const typeName = (forIdx >= 0 ? header.slice(forIdx + 1) : header)
          .filter((x) => /^[A-Za-z_]\w*$/.test(x)).pop() ?? "Impl";
        if (forIdx >= 0) t1(losses, "rust/impl-trait", `impl Trait for ${typeName}: methods merged into IR class`);
        if (isUnsafe) t2(losses, "rust/unsafe", "unsafe impl is native-only");
        p.expect("{");
        while (!p.is("}") && !p.eof()) {
          while (p.match(";")) { /* empty */ }
          if (p.is("}")) break;
          if (p.is("#")) { p.next(); skipBalanced(p, "[", "]"); continue; }
          let mExported = false, mAsync = false, mUnsafe = false;
          for (;;) {
            if (p.match("pub")) { mExported = true; if (p.is("(")) skipBalanced(p, "(", ")"); }
            else if (p.is("async") && p.peek(1).value === "fn") { p.next(); mAsync = true; }
            else if (p.is("unsafe") && p.peek(1).value === "fn") { p.next(); mUnsafe = true; }
            else if (p.is("const") && p.peek(1).value === "fn") p.next();
            else break;
          }
          if (p.is("fn")) {
            const d = parseFn(p, ctx, mExported, { async: mAsync, unsafe: mUnsafe });
            if (d.kind === "fn") {
              const body = mapExprs(d.body, (e) =>
                e.kind === "name" && e.name === "self" ? { kind: "name", name: "this" } : undefined);
              implMethods.push({ typeName, method: {
                name: d.name === "new" ? "constructor" : d.name,
                params: d.params, ret: d.ret, body, async: d.async,
                isConstructor: d.name === "new", typeParams: d.typeParams } });
            }
          } else {
            t1(losses, "rust/impl-item", "associated const/type in impl dropped");
            skipItem(p);
          }
        }
        p.expect("}");
      } else if (kw === "trait") decls.push(parseTrait(p, ctx, exported));
      else if (["mod", "union", "macro_rules", "macro", "extern"].includes(kw)) {
        const start = p.peek().span.start;
        t2(losses, `rust/${kw}`, `${kw} declaration is native-only`);
        skipItem(p);
        const end = p.toks[p.pos - 1]?.span.end ?? start;
        decls.push({ kind: "native", source: src.slice(start, end), lang: "rust" });
      } else {
        // top-level statement snippet -> _main (emitted back as fn main)
        const stmts = parseOne(p, ctx);
        const prev = decls[decls.length - 1];
        if (prev?.kind === "fn" && prev.name === "_main") prev.body.push(...stmts);
        else if (stmts.length) decls.push({ kind: "fn", name: "_main", params: [], body: stmts });
      }
    }
    for (const { typeName, method } of implMethods) {
      const idx = decls.findIndex((d) =>
        (d.kind === "struct" || d.kind === "class") && d.name === typeName);
      if (idx >= 0 && decls[idx]!.kind === "struct") {
        const st = decls[idx] as Extract<Decl, { kind: "struct" }>;
        decls[idx] = { kind: "class", name: st.name, fields: st.fields, methods: [method],
          typeParams: structTypeParams.get(st.name), exported: st.exported };
      } else if (idx >= 0 && decls[idx]!.kind === "class") {
        (decls[idx] as Extract<Decl, { kind: "class" }>).methods.push(method);
      } else {
        decls.push({ kind: "class", name: typeName, fields: [], methods: [method], exported: true });
      }
    }
    const rewritten = mapExprs({ decls }, (e) => {
      if (e.kind !== "call" || e.callee.kind !== "member") return undefined;
      const m = e.callee.name, obj = e.callee.object;
      if (m === "pow" || m === "abs")
        return { kind: "call", callee: { kind: "name", name: m },
          args: [obj, ...e.args] };
      if (m === "count" && !e.args.length && obj.kind === "call" &&
          obj.callee.kind === "member" && obj.callee.name === "chars")
        return { kind: "member",
          object: { kind: "call", callee: { kind: "name", name: "__chars" },
            args: [obj.callee.object] }, name: "length" };
      return undefined;
    });
    return { module: truncIntDivLiterals(canonicalizeMethods(rewritten,
      { sort: "sortNumeric", push: "appendVoid" })), losses };
  },
  emit(module) {
    const losses = new Losses();
    rustMapVars = mapVarNames(module);
    const decls = mergeMainDecls(module.decls);
    const out: string[] = [];
    for (const d of decls) {
      switch (d.kind) {
        case "import": {
          const path = d.source.replace(/^\.\//, "crate::").replace(/[/.]/g, "::").replace(/-/g, "_");
          if (path !== d.source) t1(losses, "rust/use", "import path rewritten to Rust module path");
          out.push(d.names?.length
            ? d.names.length === 1
              ? `use ${path}::${d.names[0]}${d.alias ? ` as ${d.alias}` : ""};`
              : `use ${path}::{${d.names.join(", ")}};`
            : `use ${path}${d.alias ? ` as ${d.alias}` : ""};`);
          break;
        }
        case "fn": {
          const assigned = new Set<string>();
          collectAssigned(d.body, assigned);
          const params = d.params.map((pp) => {
            if (pp.default) t1(losses, "rust/param-default", "param default dropped (Rust has none)");
            return `${assigned.has(pp.name) ? "mut " : ""}${pp.name}: ${rustType(pp.type, losses)}`;
          }).join(", ");
          const name = d.name === "_main" ? "main" : d.name;
          const ret = d.ret && d.ret.kind !== "void" ? ` -> ${rustType(d.ret, losses)}` : "";
          const body = renderStmts(d.body, losses);
          const tp = d.typeParams?.length ? `<${d.typeParams.join(", ")}>` : "";
          out.push(`${d.exported ? "pub " : ""}${d.async ? "async " : ""}fn ${name}${tp}(${params})${ret} {${body ? `\n${indent(body)}\n` : ""}}`);
          break;
        }
        case "struct":
          out.push(`${d.exported ? "pub " : ""}struct ${d.name} {\n${d.fields.map((f) => `  pub ${f.name}: ${rustType(f.type, losses)},`).join("\n")}\n}`);
          break;
        case "class": {
          if (isInterfaceClass(d)) {
            const methods = d.methods.map((m) => {
              const params = ["&self",
                ...m.params.map((pp) => `${pp.name}: ${rustType(pp.type, losses)}`)]
                .join(", ");
              const ret = m.ret && m.ret.kind !== "void" ? ` -> ${rustType(m.ret, losses)}` : "";
              return `  ${m.async ? "async " : ""}fn ${m.name}(${params})${ret};`;
            });
            out.push(`${d.exported ? "pub " : ""}trait ${d.name}${d.extends ? `: ${d.extends}` : ""} {\n${methods.join("\n")}\n}`);
            break;
          }
          const tp = d.typeParams?.length ? `<${d.typeParams.join(", ")}>` : "";
          out.push(`${d.exported ? "pub " : ""}struct ${d.name}${tp} {\n${d.fields.map((f) => `  pub ${f.name}: ${rustType(f.type, losses)},`).join("\n")}\n}`);
          const methods = d.methods.map((m) => {
            const params = [m.isConstructor || m.static ? "" : "&self",
              ...m.params.map((pp) => `${pp.name}: ${rustType(pp.type, losses)}`)]
              .filter(Boolean).join(", ");
            const ret = m.isConstructor ? ` -> Self`
              : m.ret && m.ret.kind !== "void" ? ` -> ${rustType(m.ret, losses)}` : "";
            const mtp = m.typeParams?.length ? `<${m.typeParams.join(", ")}>` : "";
            let tail = "";
            let body = mapExprs(m.body, (e) =>
              e.kind === "name" && e.name === "this" ? { kind: "name", name: "self" } : undefined);
            if (m.isConstructor && !body.some((st) => st.kind === "return")) {
              // this.f = expr assignments -> Self { f: expr, ... } tail
              const assigned = new Map<string, Expr>();
              const rest: typeof body = [];
              for (const st of body) {
                if (st.kind === "assign" && st.target.kind === "member" &&
                    st.target.object.kind === "name" && st.target.object.name === "self")
                  assigned.set(st.target.name, st.value);
                else rest.push(st);
              }
              const fields = d.fields.map((f) =>
                `${f.name}: ${assigned.has(f.name) ? expr(assigned.get(f.name)!, losses) : "Default::default()"}`);
              body = rest;
              tail = `Self { ${fields.join(", ")} }`;
            }
            const rendered = [renderStmts(body, losses), tail].filter(Boolean).join("\n");
            return `  pub ${m.async ? "async " : ""}fn ${m.isConstructor ? "new" : m.name}${mtp}(${params})${ret} {\n${indent(rendered, 2)}\n  }`;
          });
          out.push(`impl${tp} ${d.name}${tp} {\n${methods.join("\n\n")}\n}`);
          break;
        }
        case "enum":
          out.push(`${d.exported ? "pub " : ""}enum ${d.name} {\n${d.variants.map((v) => `  ${v},`).join("\n")}\n}`);
          break;
        case "const": {
          if (d.value.kind === "array") { // Vec is not const; fixed array is
            const elem = d.type?.kind === "array" ? rustType(d.type.of, losses)
              : d.value.items[0] ? inferConstType(d.value.items[0], losses) : "i64";
            out.push(`${d.exported ? "pub " : ""}const ${d.name}: [${elem}; ${d.value.items.length}] = [${d.value.items.map((i) => expr(i, losses, true)).join(", ")}];`);
          } else if (!d.type || d.type.kind === "string") {
            const ty = d.type?.kind === "string" ? "&str" : inferConstType(d.value, losses);
            out.push(`${d.exported ? "pub " : ""}const ${d.name}: ${ty} = ${expr(d.value, losses, true)};`);
          } else {
            out.push(`${d.exported ? "pub " : ""}const ${d.name}: ${rustType(d.type, losses)} = ${expr(d.value, losses)};`);
          }
          break;
        }
        case "alias": out.push(`type ${d.name} = ${rustType(d.type, losses)};`); break;
        case "comment": out.push(`// ${d.text}`); break;
        case "native":
          t2(losses, `native/${d.lang}`, "native block cannot emit as Rust");
          out.push(`// slop T2 native ${d.lang}: ${d.source.replace(/\n/g, "\n// ")}`);
          break;
      }
    }
    let code = out.join("\n\n") + "\n";
    if (/\bHashMap\b/.test(code) && !/use std::collections::\{[^}]*HashMap/.test(code)
      && !/use std::collections::HashMap/.test(code))
      code = "use std::collections::HashMap;\n\n" + code;
    return { code, losses };
  },
});

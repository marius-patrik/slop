// Java + C# presets: brace languages sharing one lift/emit core (csharp.ts is
// a thin config over defineBracePreset). Class wrapper is unwrapped on lift
// (methods -> fn decls, fields -> const decls) and rebuilt on emit
// (public class Main / class Program, static methods).
// Generics and annotations/attributes are bridged with T1 entries: erasure
// (Java) vs reified (C#) generics and annotation semantics have no IR home.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewMethod as Method, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { lex, Parser } from "../parse";
import { definePreset, type LanguagePreset, type Semantics } from "../preset";
import { declToMarker, enumValueDecls, isInterfaceClass } from "./megacook-shared";
import { canonicalizeMethods, incdecAssign, indent, isSpread, isSpreadEntry, matchToTernary, mergeMainDecls, mapVarNames, renameCalls, splitKwargs, spreadArg, stmtStr, stmtsStr, switchToIf, truncIntDivLiterals, type StmtOpts } from "../emit";

type Cfg = {
  id: string; name: string; extensions: string[]; semantics: Semantics;
  csharp?: boolean; className: string; printCall: string;
};

const MODIFIERS = new Set([
  "public", "private", "protected", "static", "final", "abstract", "virtual",
  "override", "sealed", "async", "extern", "internal", "readonly", "volatile",
  "transient", "synchronized", "native", "strictfp", "default", "partial",
  "unsafe", "new", "ref", "params", "event", "const", "implicit", "explicit",
  "operator", "fixed", "stackalloc", "required", "file", "scoped",
]);

/** T1 once per construct+message — generics/annotations would otherwise flood. */
function t1Once(losses: Losses, construct: string, message: string) {
  if (!losses.entries.some((e) => e.construct === construct && e.message === message))
    losses.t1(construct, message);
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

/** Annotations (Java @Foo) / attributes (C# [Foo]) -> skipped, T1. */
function skipAnnotations(p: Parser, losses: Losses, cs: boolean) {
  for (;;) {
    if (!cs && p.is("@") && p.peek(1).kind === "ident") {
      p.next();
      let name = p.ident();
      while (p.match(".")) name = p.ident();
      if (p.is("(")) skipBalanced(p, "(", ")");
      t1Once(losses, "java/annotation", `@${name} annotation dropped; annotation semantics have no IR equivalent`);
    } else if (cs && p.is("[") && p.peek(1).kind === "ident") {
      // attribute only if the bracket closes before any '=' / ';' (else indexer/array)
      let depth = 0, ok = false;
      for (let i = p.pos; i < p.toks.length; i++) {
        const v = p.toks[i]!.value;
        if (v === "[") depth++;
        else if (v === "]" && --depth === 0) { ok = true; break; }
        else if ((v === ";" || v === "=") && depth === 1) break;
      }
      if (!ok) return;
      const name = p.peek(1).value;
      skipBalanced(p, "[", "]");
      t1Once(losses, "csharp/attribute", `[${name}] attribute dropped; attribute semantics have no IR equivalent`);
    } else return;
  }
}

function skipModifiers(p: Parser): Set<string> {
  const mods = new Set<string>();
  while (MODIFIERS.has(p.peek().value) && p.peek().kind === "ident") mods.add(p.next().value);
  return mods;
}

/** Consume a closing '>', splitting a lexed '>>' (nested generics) if needed. */
function expectGt(p: Parser) {
  if (p.match(">")) return;
  const t = p.peek();
  if (t.value === ">>") {
    p.toks[p.pos] = { ...t, value: ">" };
    p.toks.splice(p.pos + 1, 0, { ...t, value: ">" });
    p.pos++;
    return;
  }
  p.expect(">");
}

/** <T, U extends X> -> ["T","U"] */
function parseAnglesNames(p: Parser): string[] {
  p.expect("<");
  const out: string[] = [];
  let depth = 1;
  let expectName = true;
  while (depth > 0 && !p.eof()) {
    const t = p.next();
    if (t.value === "<") depth++;
    else if (t.value === ">") depth--;
    else if (t.value === ">>") depth -= 2;
    else if (depth === 1 && expectName && t.kind === "ident") { out.push(t.value); expectName = false; }
    else if (depth === 1 && t.value === ",") expectName = true;
  }
  return out;
}

function skipAngles(p: Parser) {
  p.expect("<");
  let depth = 1;
  while (depth > 0 && !p.eof()) {
    const v = p.next().value;
    if (v === "<") depth++;
    else if (v === ">") depth--;
    else if (v === ">>") depth -= 2;
  }
}

/**
 * Parse a Java/C# type. Returns undefined for `var` (inferred).
 * int/String/boolean/double/List<T>/Map<K,V>/int[] and C# spellings.
 */
export function parseBraceType(p: Parser, losses: Losses, cs: boolean,
    allowSize = false, sizeOut?: { size?: Expr }): Type | undefined {
  skipAnnotations(p, losses, cs);
  if (p.is("(")) { // C# tuple type
    p.next();
    const args: Type[] = [];
    do {
      args.push(parseBraceType(p, losses, cs) ?? T.any);
      if (p.peek().kind === "ident") p.next(); // tuple element name
    } while (p.match(","));
    p.expect(")");
    t1Once(losses, `${cs ? "csharp" : "java"}/tuple`, "tuple type lowered to named Tuple");
    return T.named("Tuple", args);
  }
  let name = p.next().value;
  while (p.is(".") && p.peek(1).kind === "ident") { p.next(); name = p.ident(); } // java.util.List -> List
  let args: Type[] | undefined;
  if (p.is("<")) {
    p.next();
    args = [];
    if (!p.is(">")) {
      do {
        if (p.match("?")) { // wildcard: ? extends T / ? super T / ?
          if (p.match("extends") || p.match("super")) args.push(parseBraceType(p, losses, cs) ?? T.any);
          else args.push(T.any);
          t1Once(losses, `${cs ? "csharp" : "java"}/wildcard`, "wildcard type argument lowered to its bound/any");
        } else {
          p.match("out"); p.match("in"); // C# variance
          args.push(parseBraceType(p, losses, cs) ?? T.any);
        }
      } while (p.match(","));
    } else args.push(T.any); // diamond <>
    expectGt(p);
    t1Once(losses, `${cs ? "csharp" : "java"}/generics`,
      `generic type ${name}<...> bridged: Java erasure vs C# reified generics differ, bounds dropped`);
  }
  const arg = (i: number) => args?.[i] ?? T.any;
  let t: Type | undefined;
  switch (name) {
    case "var": t = undefined; break;
    case "int": case "Integer": t = T.int; break;
    case "long": case "Long": case "short": case "Short": case "byte": case "Byte":
    case "uint": case "ulong": case "ushort": case "sbyte":
      t = T.int; t1Once(losses, `${cs ? "csharp" : "java"}/int-width`, `${name} narrowed to IR int`); break;
    case "double": case "Double": case "float": case "Float": t = T.float; break;
    case "decimal": t = T.float; t1Once(losses, "csharp/decimal", "decimal lowered to float; exact decimal arithmetic lost"); break;
    case "boolean": case "Boolean": case "bool": t = T.bool; break;
    case "String": case "string": t = T.string; break;
    case "char": case "Character": t = T.string; t1Once(losses, `${cs ? "csharp" : "java"}/char`, "char lowered to string"); break;
    case "void": case "Void": t = T.void; break;
    case "Object": case "object": case "dynamic": case "any": t = T.any; break;
    case "List": case "ArrayList": case "IList": case "IEnumerable": case "ICollection":
    case "Collection": case "LinkedList": t = T.array(arg(0)); break;
    case "Set": case "HashSet": case "ISet":
      t = T.array(arg(0)); t1Once(losses, `${cs ? "csharp" : "java"}/set`, `${name} lowered to array; uniqueness/order semantics lost`); break;
    case "Map": case "HashMap": case "Dictionary": case "IDictionary": case "TreeMap":
      t = T.map(arg(0), arg(1)); break;
    case "Optional": case "Nullable": t = T.option(arg(0)); break;
    case "Task": case "ValueTask": case "CompletableFuture": case "Future":
      t = T.named("Task", args?.length ? args : [T.any]); break;
    default: t = T.named(name, args);
  }
  for (;;) {
    if (p.is("[")) { // int[] (also C# int[,], new int[3])
      p.next();
      if (allowSize && !p.is("]") && !p.is(",")) {
        const size = p.parseExpr();
        if (sizeOut && !sizeOut.size) sizeOut.size = size;
      }
      while (p.match(",")) t1Once(losses, "csharp/multidim-array", "multi-dimensional array lowered to nested array");
      p.expect("]");
      t = T.array(t ?? T.any);
    } else if (cs && p.is("?")) { p.next(); t = T.option(t ?? T.any); }
    else break;
  }
  return t;
}

const KNOWN_TYPES = new Set([
  "int", "long", "short", "byte", "double", "float", "boolean", "bool", "String",
  "string", "char", "void", "var", "Object", "object", "List", "Map", "Dictionary",
  "ArrayList", "HashMap", "HashSet", "Set", "Optional", "Task", "Integer", "Boolean",
  "Double", "uint", "ulong", "decimal", "dynamic", "IEnumerable", "IList",
]);

function parseParams(p: Parser, losses: Losses, cs: boolean): Param[] {
  p.expect("(");
  const params: Param[] = [];
  if (!p.is(")")) do {
    skipAnnotations(p, losses, cs);
    const mods = skipModifiers(p);
    if (mods.has("ref") || mods.has("out") || mods.has("in"))
      t1Once(losses, "csharp/ref-param", "ref/out/in parameter lowered to plain parameter; aliasing lost");
    let type = parseBraceType(p, losses, cs);
    const variadic = p.match("...") || mods.has("params");
    if (variadic) type = T.array(type ?? T.any); // Java varargs / C# params
    if (p.is("@")) p.next(); // C# verbatim name
    const name = p.ident();
    while (p.is("[")) { p.next(); p.expect("]"); type = T.array(type ?? T.any); } // int xs[]
    const def = p.match("=") ? p.parseExpr() : undefined;
    params.push({ name, type, default: def, variadic });
  } while (p.match(","));
  p.expect(")");
  return params;
}

function parseBlock(p: Parser, losses: Losses, cs: boolean): Stmt[] {
  p.expect("{");
  const body: Stmt[] = [];
  while (!p.is("}") && !p.eof()) body.push(...parseStmt(p, losses, cs));
  p.expect("}");
  return body;
}

function parseBody(p: Parser, losses: Losses, cs: boolean): Stmt[] {
  return p.is("{") ? parseBlock(p, losses, cs) : parseStmt(p, losses, cs);
}

/** {1, 2} array init, {"a": 1} / { ["a"] = 1 } / { X = 1 } map init. */
function parseBraceInit(p: Parser, losses: Losses, cs: boolean): Expr {
  p.expect("{");
  const items: Expr[] = [];
  const entries: { key: Expr; value: Expr }[] = [];
  let sawEntry = false;
  if (!p.is("}")) do {
    if (p.is("[")) { // C# dictionary indexer init { ["k"] = v }
      const save = p.pos;
      p.next();
      const key = p.parseExpr();
      if (p.match("]") && p.match("=")) { entries.push({ key, value: p.parseExpr() }); sawEntry = true; continue; }
      p.pos = save;
    }
    const t = p.peek();
    if ((t.kind === "ident" || t.kind === "str") && (p.peek(1).value === ":" || p.peek(1).value === "=")) {
      const key: Expr = { kind: "string", value: p.next().value };
      p.next();
      entries.push({ key, value: p.parseExpr() });
      sawEntry = true;
      continue;
    }
    items.push(p.parseExpr());
  } while (p.match(",") && !p.is("}"));
  p.expect("}");
  if (sawEntry) return { kind: "map", entries };
  // C# dictionary pair init { {"a", 1}, {"b", 2} }
  if (cs && items.length && items.every((i) => i.kind === "array" && i.items.length === 2))
    return { kind: "map", entries: items.map((i) => ({ key: (i as { items: Expr[] }).items[0]!, value: (i as { items: Expr[] }).items[1]! })) };
  return { kind: "array", items };
}

/** Speculative typed-declaration scan: `int x`, `List<String> xs`, `String[] a`. */
function tryTypedDecl(p: Parser, losses: Losses, cs: boolean):
  { type?: Type; name: string; localFn?: boolean } | null {
  const first = p.peek();
  if (first.kind !== "ident") return null;
  if (["new", "await", "this", "super", "base", "true", "false", "null", "throw"].includes(first.value))
    return null; // expression starters, not types
  if (p.peek(1).value === "<" && !KNOWN_TYPES.has(first.value) && !/^[A-Z]/.test(first.value))
    return null; // a < b > c is a comparison, not a generic declaration
  const save = p.pos;
  try {
    const type = parseBraceType(p, losses, cs);
    if (p.is("@")) p.next();
    if (p.peek().kind !== "ident") { p.pos = save; return null; }
    const name = p.ident();
    const after = p.peek().value;
    if (["=", ";", ",", ")", ":", "in"].includes(after)) return { type, name };
    if (after === "[") { // int xs[]
      let q = p.pos;
      while (p.toks[q]?.value === "[" && p.toks[q + 1]?.value === "]") q += 2;
      if (["=", ";", ","].includes(p.toks[q]?.value ?? "")) {
        let t = type;
        while (p.is("[")) { p.next(); p.expect("]"); t = T.array(t ?? T.any); }
        return { type: t, name };
      }
    }
    if (after === "(") return { type, name, localFn: true }; // local function; caller verifies body
    p.pos = save;
    return null;
  } catch { p.pos = save; return null; }
}

function parseStmt(p: Parser, losses: Losses, cs: boolean): Stmt[] {
  p.skipSemis();
  const t = p.peek();
  if (p.eof() || p.is("}")) return [];
  if (t.kind === "comment") { p.next(); return [{ kind: "comment", text: t.value }]; }
  skipAnnotations(p, losses, cs);
  if (p.is("{")) return parseBlock(p, losses, cs); // bare block, flattened
  { // local type declaration -> nested-decl marker statement
    const save = p.pos;
    skipModifiers(p);
    if (["class", "interface", "enum", "record"].includes(p.peek().value)) {
      p.pos = save;
      const decls = parseTypeDecl(p, losses, cs);
      const out: Stmt[] = [];
      for (const d of decls) {
        if (d.kind === "const") out.push({ kind: "let", name: d.name,
          mutable: false, init: d.value });
        else if (d.kind === "fn") out.push({ kind: "let", name: d.name,
          mutable: false, init: { kind: "lambda", params: d.params,
            ret: d.ret, body: d.body, async: d.async } });
        else out.push({ kind: "expr", expr: declToMarker(d) });
      }
      return out;
    }
    p.pos = save;
  }

  const kw = p.peek().value;
  if (kw === "return") {
    p.next();
    const v = p.is(";") || p.is("}") ? undefined : p.parseExpr();
    p.match(";");
    return [{ kind: "return", value: v }];
  }
  if (kw === "break" || kw === "continue") { p.next(); p.match(";"); return [{ kind: kw }]; }
  if (kw === "throw") {
    p.next();
    const v = p.is(";") ? undefined : p.parseExpr();
    p.match(";");
    return [{ kind: "throw", value: v }];
  }
  if (kw === "yield" && !cs) { // Java switch yield
    p.next();
    const v = p.parseExpr(); p.match(";");
    return [{ kind: "expr", expr: { kind: "call", callee: { kind: "name", name: "yield" }, args: [v] } }];
  }
  if (kw === "yield") { // C# yield return
    p.next(); p.match("return");
    const v = p.parseExpr(); p.match(";");
    t1Once(losses, "csharp/yield", "yield return lowered to return; iterator semantics lost");
    return [{ kind: "return", value: v }];
  }
  if (kw === "if") {
    p.next(); p.expect("(");
    const binds = ((p as unknown as { __binds?: { name: string; subject: Expr }[] })
      .__binds ??= []);
    const mark = binds.length;
    const cond = p.parseExpr(); p.expect(")");
    const pre = binds.splice(mark).map((b): Stmt =>
      ({ kind: "let", name: b.name, mutable: false, init: b.subject }));
    const then = [...pre, ...parseBody(p, losses, cs)];
    let els: Stmt[] | undefined;
    if (p.match("else")) els = parseBody(p, losses, cs);
    return [{ kind: "if", cond, then, else: els }];
  }
  if (kw === "while") {
    p.next(); p.expect("(");
    const binds = ((p as unknown as { __binds?: { name: string; subject: Expr }[] })
      .__binds ??= []);
    const mark = binds.length;
    const cond = p.parseExpr(); p.expect(")");
    const pre = binds.splice(mark).map((b): Stmt =>
      ({ kind: "let", name: b.name, mutable: false, init: b.subject }));
    return [{ kind: "while", cond, body: [...pre, ...parseBody(p, losses, cs)] }];
  }
  if (kw === "do") {
    p.next();
    const body = parseBody(p, losses, cs);
    p.expect("while"); p.expect("(");
    const cond = p.parseExpr(); p.expect(")"); p.match(";");
    t1Once(losses, `${cs ? "csharp" : "java"}/do-while`, "do-while lowered to body + while; first-iteration guarantee kept by duplication-free bridge only if body has no break/continue");
    return [...body, { kind: "while", cond, body }];
  }
  if (kw === "foreach") { // C# foreach (var x in xs)
    p.next(); p.expect("(");
    const decl = tryTypedDecl(p, losses, cs);
    const name = decl?.name ?? p.ident();
    p.expect("in");
    const iter = p.parseExpr(); p.expect(")");
    return [{ kind: "forEach", name, iter, body: parseBody(p, losses, cs) }];
  }
  if (kw === "for") {
    p.next(); p.expect("(");
    // Java for-each: for (int x : xs) — top-level ':' before any ';'
    let depth = 0, isEach = false;
    for (let i = p.pos; i < p.toks.length; i++) {
      const v = p.toks[i]!.value;
      if (v === "(" || v === "[") depth++;
      else if (v === ")" || v === "]") { if (depth === 0) break; depth--; }
      else if (depth === 0 && v === ";") break;
      else if (depth === 0 && v === ":") { isEach = true; break; }
    }
    if (isEach) {
      const decl = tryTypedDecl(p, losses, cs);
      const name = decl?.name ?? p.ident();
      p.expect(":");
      const iter = p.parseExpr(); p.expect(")");
      return [{ kind: "forEach", name, iter, body: parseBody(p, losses, cs) }];
    }
    const init = p.is(";") ? (p.next(), undefined) : parseStmt(p, losses, cs);
    if (init && init.length > 1)
      t1Once(losses, `${cs ? "csharp" : "java"}/for-init`, "multiple for-init statements lowered to the first");
    const cond = p.is(";") ? undefined : p.parseExpr();
    p.expect(";");
    let step: Stmt | undefined;
    if (!p.is(")")) {
      const steps = parseStmt(p, losses, cs); // consumes no ';' inside parens... parseStmt may match one
      step = steps[0];
      while (p.match(",")) { parseStmt(p, losses, cs); t1Once(losses, `${cs ? "csharp" : "java"}/for-step`, "extra for-step statements dropped"); }
    }
    p.expect(")");
    return [{ kind: "forC", init: init?.[0], cond, step, body: parseBody(p, losses, cs) }];
  }
  if (kw === "try") {
    p.next();
    const resources: Stmt[] = [];
    const closers: Stmt[] = [];
    if (p.is("(")) { // try-with-resources / C# using declaration in try
      p.next();
      while (!p.is(")") && !p.eof()) {
        skipAnnotations(p, losses, cs);
        const decl = tryTypedDecl(p, losses, cs);
        let name: string;
        let init: Expr | undefined;
        if (decl) {
          name = decl.name;
          if (p.match("=")) init = p.parseExpr();
          resources.push({ kind: "let", name, type: decl.type,
            mutable: false, init });
        } else {
          // Java 9: try (existingVar) — no declaration
          const e = p.parseExpr();
          name = e.kind === "name" ? e.name : "__resource";
          if (e.kind !== "name")
            resources.push({ kind: "let", name, mutable: false, init: e });
        }
        closers.unshift({ kind: "expr", expr: { kind: "call",
          callee: { kind: "member", object: { kind: "name", name },
            name: cs ? "Dispose" : "close" }, args: [] } });
        if (!p.match(";")) break;
      }
      p.expect(")");
      t1Once(losses, `${cs ? "csharp" : "java"}/try-resources`,
        "try-with-resources lowered to let + try/finally close()");
    }
    const body = parseBody(p, losses, cs);
    let finallyBody: Stmt[] | undefined;
    const catches: { name?: string; type?: string; body: Stmt[] }[] = [];
    while (p.is("catch")) {
      p.next();
      let name: string | undefined;
      const types: (string | undefined)[] = [];
      if (p.is("(")) {
        p.next();
        if (!p.is(")")) {
          const t = parseBraceType(p, losses, cs);
          types.push(t?.kind === "named" ? t.name : t?.kind);
          while (p.match("|")) { // multi-catch: one clause per type
            const t2 = parseBraceType(p, losses, cs);
            types.push(t2?.kind === "named" ? t2.name : t2?.kind);
          }
          if (p.peek().kind === "ident") name = p.ident();
        }
        p.expect(")");
      }
      const b = parseBody(p, losses, cs);
      for (const type of types.length ? types : [undefined])
        catches.push({ name, type, body: b });
    }
    if (p.match("finally")) finallyBody = parseBody(p, losses, cs);
    const first = catches[0];
    return [...resources, { kind: "try", body, catchName: first?.name, catchType: first?.type,
      catchBody: first?.body, catches: catches.length > 1 ? catches : undefined,
      finallyBody: closers.length
        ? [...closers, ...(finallyBody ?? [])] : finallyBody }];
  }
  if (kw === "switch") {
    p.next(); p.expect("(");
    const subject = p.parseExpr(); p.expect(")"); p.expect("{");
    const cases: { values: Expr[] | null; body: Stmt[] }[] = [];
    let arrow = false;
    while (!p.is("}") && !p.eof()) {
      p.skipSemis();
      if (p.is("}")) break;
      if (p.match("case")) {
        const values = [p.parseExpr()];
        while (p.match(",")) values.push(p.parseExpr());
        if (p.match("when")) { // C# guard
          const guard = p.parseExpr();
          t1Once(losses, "csharp/switch-guard", "switch guard lowered to if inside case");
          if (p.match(":")) cases.push({ values, body: [{ kind: "if", cond: guard, then: [] }] });
          else if (p.match("=>")) { arrow = true; cases.push({ values, body: [{ kind: "if", cond: guard, then: [] }] }); }
          continue;
        }
        if (p.match("->")) { // Java arrow case: expr; | { block } | throw
          arrow = true;
          const body = p.is("{") ? parseBlock(p, losses, cs)
            : p.is("throw") ? parseStmt(p, losses, cs)
            : [{ kind: "expr", expr: p.parseExpr() } as Stmt];
          p.match(";");
          cases.push({ values, body });
        } else {
          p.expect(":");
          cases.push({ values, body: [] });
        }
      } else if (p.match("default")) {
        if (p.match("->")) {
          arrow = true;
          const body = p.is("{") ? parseBlock(p, losses, cs)
            : [{ kind: "expr", expr: p.parseExpr() } as Stmt];
          p.match(";");
          cases.push({ values: null, body });
        } else { p.expect(":"); cases.push({ values: null, body: [] }); }
      } else {
        const body = parseStmt(p, losses, cs);
        const cur = cases[cases.length - 1];
        if (cur) {
          // guard wrapper: append into the if-then
          const last = cur.body[cur.body.length - 1];
          if (last?.kind === "if" && last.then.length === 0 && body.length) last.then.push(...body);
          else cur.body.push(...body);
        }
      }
    }
    p.expect("}");
    t1Once(losses, `${cs ? "csharp" : "java"}/switch`, "switch lowered to if/else chain (fallthrough duplicated)");
    return switchToIf(subject, cases, { fallthrough: !arrow, losses,
      construct: `${cs ? "csharp" : "java"}/switch` });
  }
  if (kw === "synchronized" || kw === "lock" || kw === "checked" || kw === "unchecked" || kw === "unsafe") {
    p.next();
    if (p.is("(")) skipBalanced(p, "(", ")");
    t1Once(losses, `${cs ? "csharp" : "java"}/${kw}`, `${kw} block flattened; ${kw} semantics dropped`);
    return parseBody(p, losses, cs);
  }
  if (kw === "using" && cs) {
    p.next();
    t1Once(losses, "csharp/using", "using disposal semantics dropped");
    if (p.is("(")) { skipBalanced(p, "(", ")"); return parseBody(p, losses, cs); }
    return parseStmt(p, losses, cs);
  }
  if (kw === "assert") {
    p.next();
    const e = p.parseExpr();
    if (p.match(":")) p.parseExpr();
    p.match(";");
    t1Once(losses, "java/assert", "assert lowered to expression statement");
    return [{ kind: "expr", expr: e }];
  }
  if (kw === "goto") {
    const start = p.pos;
    while (!p.is(";") && !p.eof()) p.next();
    p.match(";");
    losses.t2("csharp/goto", "goto has no IR equivalent; kept as native block");
    return [{ kind: "native", source: p.toks.slice(start, p.pos).map((x) => x.value).join(" "), lang: cs ? "csharp" : "java" }];
  }

  // final/const/var or typed declaration (incl. multiple declarators)
  const mods = new Set<string>();
  while (["final", "const"].includes(p.peek().value)) mods.add(p.next().value);
  const decl = tryTypedDecl(p, losses, cs);
  if (decl && !decl.localFn) {
    const mutable = !mods.has("final") && !mods.has("const");
    const out: Stmt[] = [];
    let { type, name } = decl;
    for (;;) {
      const init = p.match("=") ? p.parseExpr() : undefined;
      out.push({ kind: "let", name, type, mutable, init });
      if (!p.match(",")) break;
      if (p.is("@")) p.next();
      name = p.ident();
      while (p.is("[")) { p.next(); p.expect("]"); type = T.array(type ?? T.any); }
    }
    p.match(";");
    return out;
  }
  if (decl?.localFn) {
    // local function: int add(int a) { ... } / int add(int a) => a;
    const save = p.pos;
    try {
      const params = parseParams(p, losses, cs);
      if (p.is("{") || p.is("=>")) {
        const body = p.match("=>")
          ? [{ kind: "return", value: p.parseExpr() } as Stmt]
          : parseBlock(p, losses, cs);
        p.match(";");
        return [{ kind: "let", name: decl.name, mutable: false,
          init: { kind: "lambda", params, ret: decl.type, body } }];
      }
    } catch { /* not a local function */ }
    p.pos = save;
    // fall through: re-parse as expression from the type token is wrong; restore fully below
    throw new Error(`${cs ? "csharp" : "java"}: unexpected declaration-like statement line ${t.span.line}`);
  }
  if (mods.size) throw new Error(`${cs ? "csharp" : "java"}: expected declaration after ${[...mods].join(" ")} line ${t.span.line}`);

  const e = p.parseExpr();
  if (["=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^="].includes(p.peek().value)) {
    const op = p.next().value;
    const value = p.parseExpr();
    p.match(";");
    return [{ kind: "assign", target: e, op, value }];
  }
  if ((p.is("<<") || p.is(">>")) && p.peek(1).value === "=") {
    const op = p.next().value + p.next().value;
    const value = p.parseExpr();
    p.match(";");
    return [{ kind: "assign", target: e, op, value }];
  }
  p.match(";");
  return [incdecAssign(e) ?? { kind: "expr", expr: e }];
}

/** C# interpolated string body -> IR interp parts ($"hi {name}"). */
function parseInterpBody(p: Parser, losses: Losses, cs: boolean, body: string): Expr {
  const parts: (string | Expr)[] = [];
  let cur = "";
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "{" && body[i + 1] === "{") { cur += "{"; i++; continue; }
    if (body[i] === "}" && body[i + 1] === "}") { cur += "}"; i++; continue; }
    if (body[i] === "{") {
      let depth = 1, src = "";
      i++;
      while (i < body.length && depth > 0) {
        if (body[i] === "{") depth++;
        else if (body[i] === "}" && --depth === 0) break;
        src += body[i++];
      }
      // strip alignment/format: {x,10:0.00}
      const cut = src.search(/[, :]/);
      if (cut >= 0 && !/^\s*$/.test(src.slice(cut))) {
        t1Once(losses, "csharp/interp-format", "interpolation alignment/format specifier dropped");
        src = src.slice(0, cut);
      }
      parts.push(cur); cur = "";
      parts.push(makeParser(src, losses, cs).parseExpr());
      continue;
    }
    cur += body[i];
  }
  parts.push(cur);
  return { kind: "interp", parts };
}

function makeParser(source: string, losses: Losses, cs: boolean): Parser {
  const p = new Parser(lex(source), cs ? "csharp" : "java");
  p.onLoss = (tier, construct, detail) => losses.add(tier, construct, detail);
  p.keywords = {
    true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    null: { kind: "null" },
  };
  p.opMap = {};
  p.ternary = true; p.coalesce = true; p.bitwise = true; p.spread = true;
  const origExpr = p.parseExpr.bind(p);
  p.parseExpr = () => { // instanceof / is / as / C# switch-expr: no shared slot
    let e = origExpr();
    for (;;) {
      if (["instanceof", "is", "as"].includes(p.peek().value)) {
        const op = p.next().value;
        // C# patterns: is null / is not null / is > 0
        if (cs && p.match("not")) {
          const rhs = p.parseExpr();
          e = { kind: "binary", op: "!=", left: e, right: rhs };
          continue;
        }
        if (cs && ["<", ">", "<=", ">="].includes(p.peek().value)) {
          const cmp = p.next().value;
          e = { kind: "binary", op: cmp, left: e, right: p.parseExpr() };
          continue;
        }
        if (cs && (p.is("null") || p.peek().kind === "num" || p.peek().kind === "str")) {
          e = { kind: "binary", op: "==", left: e, right: p.parseExpr() };
          continue;
        }
        const type = parseBraceType(p, losses, cs);
        const typeName = type?.kind === "named" ? type.name : (type?.kind ?? "Object");
        // pattern binding: o instanceof String s / o is string s —
        // bound at the start of the if/while branch (parseStmt)
        if (p.peek().kind === "ident" && !["&&", "||", ")", ";", ",", "?", ":"].includes(p.peek().value)) {
          const bind = p.ident();
          const binds = ((p as unknown as { __binds?: { name: string; subject: Expr }[] })
            .__binds ??= []);
          binds.push({ name: bind, subject: e });
          t1Once(losses, `${cs ? "csharp" : "java"}/pattern-binding`,
            `pattern variable ${bind} bound in branch; use inside the condition itself is not bound`);
        }
        t1Once(losses, `${cs ? "csharp" : "java"}/${op}`, `${op} type test bridged as binary op`);
        e = { kind: "binary", op: cs ? "is" : "instanceof", left: e, right: { kind: "name", name: typeName } };
        continue;
      }
      if (cs && p.is("switch")) { // C# switch expression: x switch { 1 => "a", _ => "b" }
        p.next(); p.expect("{");
        const cases: { values: Expr[] | null; body: Stmt[] }[] = [];
        let fallback: Expr = { kind: "null" };
        while (!p.is("}") && !p.eof()) {
          if (p.match("_") || p.is("var")) {
            if (p.is("var")) p.next();
            p.expect("=>");
            fallback = p.parseExpr();
            cases.push({ values: null, body: [{ kind: "expr", expr: fallback }] });
          } else if (["<", ">", "<=", ">="].includes(p.peek().value)) {
            const cmp = p.next().value;
            const rhs = origExpr();
            p.expect("=>");
            const val = p.parseExpr();
            cases.push({ values: null, body: [] }); // placeholder replaced below
            cases[cases.length - 1] = { values: [{ kind: "binary", op: cmp, left: e, right: rhs } as unknown as Expr], body: [{ kind: "expr", expr: val }] };
            // relational arm encoded as values=[cond] with subject null trick:
            (cases[cases.length - 1] as { relational?: boolean }).relational = true;
          } else {
            const values = [p.parseExpr()];
            while (p.match("or")) values.push(p.parseExpr());
            if (p.match("when")) {
              p.parseExpr();
              t1Once(losses, "csharp/switch-guard", "switch-expression guard dropped");
            }
            p.expect("=>");
            cases.push({ values, body: [{ kind: "expr", expr: p.parseExpr() }] });
          }
          if (!p.match(",")) break;
        }
        p.expect("}");
        t1Once(losses, "csharp/switch-expr", "switch expression lowered to ternary chain");
        // relational arms: values[0] is already a full condition
        let out = fallback;
        for (let i = cases.length - 1; i >= 0; i--) {
          const c = cases[i]!;
          if (c.values === null) continue;
          const cond = (c as { relational?: boolean }).relational
            ? c.values[0]!
            : c.values.map((v): Expr => ({ kind: "binary", op: "==", left: e, right: v }))
                .reduce((a, b): Expr => ({ kind: "binary", op: "||", left: a, right: b }));
          const val = (c.body[0] as Extract<Stmt, { kind: "expr" }>).expr;
          out = { kind: "ternary", cond, then: val, else: out };
        }
        e = out;
        continue;
      }
      if (p.is("?")) { // ternary whose cond was an instanceof/is test
        p.next();
        const then = p.parseExpr();
        p.expect(":");
        e = { kind: "ternary", cond: e, then, else: p.parseExpr() };
        continue;
      }
      return e;
    }
  };
  p.primaryHook = (pp) => {
    const t = pp.peek();
    if (!cs && t.value === "switch" && pp.peek(1).value === "(") {
      // Java switch expression: switch (x) { case 1 -> v; default -> w; }
      pp.next(); pp.expect("(");
      const subject = pp.parseExpr(); pp.expect(")"); pp.expect("{");
      const cases: { values: Expr[] | null; body: Stmt[] }[] = [];
      let fallback: Expr = { kind: "null" };
      while (!pp.is("}") && !pp.eof()) {
        pp.skipSemis();
        if (pp.is("}")) break;
        let values: Expr[] | null;
        if (pp.match("case")) {
          values = [pp.parseExpr()];
          while (pp.match(",")) values.push(pp.parseExpr());
        } else if (pp.match("default")) values = null;
        else throw new Error(`java: expected case in switch expression line ${pp.peek().span.line}`);
        if (pp.match("->")) {
          if (pp.is("{")) {
            const body = parseBlock(pp, losses, cs);
            // yield v; inside block
            const yi = body.findIndex((x) => x.kind === "expr" &&
              x.expr.kind === "call" && x.expr.callee.kind === "name" && x.expr.callee.name === "yield");
            const val: Expr = yi >= 0
              ? (body[yi] as Extract<Stmt, { kind: "expr" }>).expr.kind === "call"
                ? ((body[yi] as Extract<Stmt, { kind: "expr" }>).expr as Extract<Expr, { kind: "call" }>).args[0]!
                : { kind: "null" }
              : { kind: "call", callee: { kind: "lambda", params: [], body }, args: [] };
            if (values === null) fallback = val;
            cases.push({ values, body: [{ kind: "expr", expr: val }] });
          } else if (pp.is("throw")) {
            cases.push({ values, body: parseStmt(pp, losses, cs) });
          } else {
            const val = pp.parseExpr(); pp.match(";");
            if (values === null) fallback = val;
            cases.push({ values, body: [{ kind: "expr", expr: val }] });
          }
        } else {
          pp.expect(":");
          // colon form with yield
          const body: Stmt[] = [];
          while (!pp.is("case") && !pp.is("default") && !pp.is("}") && !pp.eof())
            body.push(...parseStmt(pp, losses, cs));
          const yi = body.findIndex((x) => x.kind === "expr" &&
            x.expr.kind === "call" && x.expr.callee.kind === "name" && x.expr.callee.name === "yield");
          if (yi >= 0) {
            const val = ((body[yi] as Extract<Stmt, { kind: "expr" }>).expr as Extract<Expr, { kind: "call" }>).args[0]!;
            if (values === null) fallback = val;
            cases.push({ values, body: [{ kind: "expr", expr: val }] });
          } else cases.push({ values, body });
        }
      }
      pp.expect("}");
      t1Once(losses, "java/switch-expr", "switch expression lowered to ternary chain");
      return matchToTernary(subject, cases, fallback);
    }
    // C# $"..." / $@"..." / @$"..." and verbatim @"..." / @name
    if (cs && (t.value === "$" || t.value === "@")) {
      const save = pp.pos;
      let interp = false;
      while (pp.is("$") || pp.is("@")) { if (pp.next().value === "$") interp = true; }
      const s = pp.peek();
      if (s.kind === "str") {
        pp.next();
        return interp ? parseInterpBody(pp, losses, cs, s.value) : { kind: "string", value: s.value };
      }
      if (!interp && s.kind === "ident") { pp.next(); return { kind: "name", name: s.value }; }
      pp.pos = save;
      return null;
    }
    if (t.kind === "num" && /^0[xXbB]/.test(t.value)) {
      pp.next();
      const radix = /0[xX]/.test(t.value) ? 16 : 2;
      return { kind: "int", value: parseInt(t.value.slice(2), radix) };
    }
    if (t.value === "++" || t.value === "--") { // prefix increment
      pp.next();
      const target = pp.parseUnary();
      if (target.kind === "name")
        return { kind: "binary", op: ":=", left: target,
          right: { kind: "binary", op: t.value === "++" ? "+" : "-",
            left: target, right: { kind: "int", value: 1 } } };
      return { kind: "binary", op: t.value === "++" ? "pre++" : "pre--",
        left: target, right: { kind: "int", value: 1 } };
    }
    if (t.value === "default" && cs) { pp.next(); if (pp.is("(")) skipBalanced(pp, "(", ")"); return { kind: "null" }; }
    if (t.value === "new") {
      pp.next();
      if (pp.is("{")) return parseBraceInit(pp, losses, cs); // anonymous type / init
      if (pp.is("[")) { // C# new[] {1, 2}
        pp.next(); pp.expect("]");
        return pp.is("{") ? parseBraceInit(pp, losses, cs) : { kind: "array", items: [] };
      }
      const sizeOut: { size?: Expr } = {};
      const type = parseBraceType(pp, losses, cs, true, sizeOut);
      const baseName = type?.kind === "named" ? type.name
        : type?.kind === "array" ? "Array" : type?.kind === "map" ? "Map" : "Object";
      if (pp.is("{")) return parseBraceInit(pp, losses, cs); // new List<int>{...} / new Foo{...}
      if (pp.is("(")) {
        pp.next();
        const args: Expr[] = [];
        if (!pp.is(")")) do { args.push(pp.parseExpr()); } while (pp.match(","));
        pp.expect(")");
        if (pp.is("{")) { // object/collection initializer or anonymous class body
          const init = parseBraceInit(pp, losses, cs);
          if (init.kind === "array" && init.items.length === 0 && args.length === 0) {
            t1Once(losses, `${cs ? "csharp" : "java"}/anonymous-class`, "anonymous class body dropped");
            return { kind: "call", callee: { kind: "name", name: baseName }, args };
          }
          return init;
        }
        // new ArrayList<>(xs) / new HashMap<>(m): collection copy -> the collection
        if (args.length === 1 && (args[0]!.kind === "array" || args[0]!.kind === "map") &&
            /List|Map|Dictionary|Set|Collection/.test(baseName)) return args[0]!;
        return { kind: "new", callee: { kind: "name", name: baseName }, args,
          typeArgs: type?.kind === "named" ? type.args : undefined };
      }
      if (type?.kind === "array") { // new int[3]: zero-filled allocation
        if (sizeOut.size) {
          const elem = type.of;
          const fill: Expr = elem.kind === "int" || elem.kind === "float"
            ? { kind: elem.kind, value: 0 }
            : elem.kind === "bool" ? { kind: "bool", value: false }
            : { kind: "null" };
          return { kind: "call", callee: { kind: "name", name: "__arrayOf" },
            args: [sizeOut.size, fill] };
        }
        return { kind: "array", items: [] };
      }
      return { kind: "new", callee: { kind: "name", name: baseName }, args: [],
        typeArgs: type?.kind === "named" ? type.args : undefined };
    }
    if (t.value === "{") return parseBraceInit(pp, losses, cs);
    if (t.kind === "ident" || t.value === "this" || t.value === "super") {
      // method reference: String::length / this::run / a.b.C::new
      let i = 1;
      while (pp.peek(i).value === "." && pp.peek(i + 1).kind === "ident") i += 2;
      if (pp.peek(i).value === "::" &&
          (pp.peek(i + 1).kind === "ident" || pp.peek(i + 1).value === "new")) {
        const parts = [pp.next().value];
        while (pp.match(".")) parts.push(pp.ident());
        pp.expect("::");
        const mname = pp.next().value;
        const obj: Expr = parts.length === 1
          ? { kind: "name", name: parts[0] === "super" ? "this" : parts[0]! }
          : { kind: "member", object: { kind: "name", name: parts[0]! },
              name: parts.slice(1).join(".") };
        t1Once(losses, `${cs ? "csharp" : "java"}/method-reference`,
          `method reference ${parts.join(".")}::${mname} lowered to variadic lambda; arity/unbound-receiver not in IR`);
        const spread: Expr = { kind: "call", callee: { kind: "name", name: "__spread" },
          args: [{ kind: "name", name: "__args" }] };
        return { kind: "lambda", params: [{ name: "__args", variadic: true }],
          body: mname === "new"
            ? { kind: "new", callee: obj, args: [spread] }
            : { kind: "call", callee: { kind: "member", object: obj, name: mname },
                args: [spread] } };
      }
    }
    if (t.kind === "ident" && (pp.peek(1).value === "->" || pp.peek(1).value === "=>")) {
      const name = pp.next().value; pp.next(); // x -> ... / x => ...
      const body = pp.is("{") ? parseBlock(pp, losses, cs) : pp.parseExpr();
      return { kind: "lambda", params: [{ name }], body };
    }
    if (t.value === "(") {
      // lambda lookahead: (...) -> / (...) =>
      let depth = 0, close = -1;
      for (let i = pp.pos; i < pp.toks.length; i++) {
        const v = pp.toks[i]!.value;
        if (v === "(") depth++;
        else if (v === ")" && --depth === 0) { close = i; break; }
      }
      const after = close >= 0 ? pp.toks[close + 1]?.value : undefined;
      if (after === "->" || after === "=>") {
        pp.next(); // (
        const params: Param[] = [];
        if (!pp.is(")")) do {
          if (pp.peek().kind === "ident" && [",", ")"].includes(pp.peek(1).value))
            params.push({ name: pp.ident() });
          else {
            const type = parseBraceType(pp, losses, cs);
            params.push({ name: pp.ident(), type });
          }
        } while (pp.match(","));
        pp.expect(")"); pp.next(); // arrow
        const body = pp.is("{") ? parseBlock(pp, losses, cs) : pp.parseExpr();
        return { kind: "lambda", params, body };
      }
      // cast lookahead: (int) x / (String) y — only for known/capitalized types
      const save = pp.pos;
      try {
        pp.next();
        const typeTok = pp.peek();
        if (typeTok.kind === "ident" && (KNOWN_TYPES.has(typeTok.value) || /^[A-Z]/.test(typeTok.value))) {
          parseBraceType(pp, losses, cs);
          if (pp.match(")") && pp.peek().kind !== "eof" &&
              !["+", "-", "*", "/", "%", "==", "!=", "<", ">", "&&", "||", ";", ",", ")", "]", "}"].includes(pp.peek().value)) {
            t1Once(losses, `${cs ? "csharp" : "java"}/cast`, "cast dropped; conversion semantics not in IR");
            return pp.parseUnary();
          }
        }
      } catch { /* not a cast */ }
      pp.pos = save;
      return null;
    }
    return null;
  };
  return p;
}

/** Post-lift rewrites: List.of/Map.of/String.format -> IR array/map/interp. */
function rewriteCalls<T>(node: T, losses: Losses, cs: boolean): T {
  if (Array.isArray(node)) return node.map((n) => rewriteCalls(n, losses, cs)) as T;
  if (node && typeof node === "object") {
    const o = { ...(node as Record<string, unknown>) };
    for (const k of Object.keys(o)) o[k] = rewriteCalls(o[k], losses, cs);
    if (o.kind === "call") {
      const callee = o.callee as Expr;
      const args = o.args as Expr[];
      if (callee.kind === "member") {
        const m = callee.name;
        const member = (name: string, a: Expr[] = args): Expr =>
          ({ kind: "call", callee: { kind: "member", object: callee.object, name }, args: a });
        // stream / LINQ pipelines -> canonical map/filter/find/some/every
        if (["stream", "collect", "toList", "ToList", "ToArray"].includes(m)) return callee.object as T;
        if (m === "anyMatch" || m === "Any") return member("some") as T;
        if (m === "allMatch" || m === "All") return member("every") as T;
        if (m === "noneMatch") return { kind: "unary", op: "!", expr: member("some") } as T;
        if (m === "Select") return member("map") as T;
        if (m === "Where") return member("filter") as T;
        if (m === "First" || m === "FirstOrDefault" || m === "findFirst") return member("find") as T;
        if (m === "getOrDefault") return member("getOrDefault") as T;
        if (m === "length" && !args.length)
          return { kind: "member", object: callee.object, name: "length" } as T;
        if ((m === "equals" || m === "Equals") && args.length === 1)
          return { kind: "binary", op: "==", left: callee.object, right: args[0] } as T;
        if (callee.object.kind === "name") {
          const o = callee.object.name;
          if ((o === "Integer" || o === "Long" || o === "int") &&
              (m === "parseInt" || m === "Parse" || m === "valueOf"))
            return { kind: "call", callee: { kind: "name", name: "parseInt" },
              args: [args[0]!, { kind: "int", value: 10 }] } as T;
          if ((o === "Double" || o === "Float" || o === "double") &&
              (m === "parseDouble" || m === "parseFloat" || m === "Parse"))
            return { kind: "call", callee: { kind: "name", name: "parseFloat" },
              args: [args[0]!] } as T;
          if ((o === "String" || o === "string") && m === "valueOf")
            return { kind: "call", callee: { kind: "name", name: "str" }, args } as T;
        }
        if (m === "keySet") return member("keys", []) as T;
        if (m === "entrySet") return member("items", []) as T;
        if (m === "addAll") return member("extend") as T;
        if (m === "AddRange") return member("extend") as T;
        if (m === "putAll") return member("update") as T;
        if ((m === "of" || m === "asList") && callee.object.kind === "member" &&
            ["List", "Set", "Arrays"].includes(callee.object.name))
          return { kind: "array", items: args } as T;
        if (m === "of" && callee.object.kind === "member" && callee.object.name === "Map") {
          const entries = [];
          for (let i = 0; i + 1 < args.length; i += 2) entries.push({ key: args[i]!, value: args[i + 1]! });
          return { kind: "map", entries } as T;
        }
        if (m === "substring" || m === "Substring") {
          // substring(a, b) end-index = slice; C# Substring(a, len) differs
          if (cs && args.length > 1) {
            t1Once(losses, "csharp/substring", "Substring(start, length) bridged as slice(start, start+length)");
            return { kind: "call", callee: { kind: "name", name: "slice" },
              args: [callee.object, args[0]!, { kind: "binary", op: "+", left: args[0]!, right: args[1]! }] } as T;
          }
          return { kind: "call", callee: { kind: "name", name: "slice" },
            args: [callee.object, args[0] ?? { kind: "int", value: 0 }, args[1] ?? { kind: "null" }] } as T;
        }
      }
      if (callee.kind === "member" && callee.object.kind === "name") {
        const obj = callee.object.name, m = callee.name;
        if ((obj === "List" || obj === "Set" || obj === "Arrays") && (m === "of" || m === "asList" || m === "ofEntries")) {
          if (obj === "Set") t1Once(losses, "java/set", "Set.of lowered to array; uniqueness lost");
          return { kind: "array", items: args } as T;
        }
        if (obj === "Map" && m === "of") {
          const entries = [];
          for (let i = 0; i + 1 < args.length; i += 2) entries.push({ key: args[i]!, value: args[i + 1]! });
          return { kind: "map", entries } as T;
        }
        if ((obj === "String" || obj === "string") && (m === "format" || m === "Format") &&
            args[0]?.kind === "string") {
          const fmt = args[0].value;
          const parts: (string | Expr)[] = [];
          let rest = fmt, ai = 1, ok = true;
          const re = cs ? /\{(\d+)\}/ : /%[sd]/;
          for (;;) {
            const match = rest.match(re);
            if (!match || match.index === undefined) { parts.push(rest); break; }
            parts.push(rest.slice(0, match.index));
            const idx = cs ? Number(match[1]) + 1 : ai++;
            if (!args[idx]) { ok = false; break; }
            parts.push(args[idx]!);
            rest = rest.slice(match.index + match[0].length);
          }
          if (ok && parts.length > 1) return { kind: "interp", parts } as T;
        }
      }
    }
    return o as T;
  }
  return node;
}

// ---- member / declaration parsing ----

function skipThrowsWhere(p: Parser, losses: Losses, cs: boolean) {
  for (;;) {
    if (p.is("throws") || p.is("where")) {
      const kw = p.next().value;
      t1Once(losses, `${cs ? "csharp" : "java"}/${kw}`, `${kw} clause dropped; constraints/exceptions not in IR`);
      while (!p.is("{") && !p.is(";") && !p.is("=>") && !p.eof()) {
        if (p.is("(")) skipBalanced(p, "(", ")");
        else if (p.is("<")) skipAngles(p);
        else p.next();
      }
    } else if (p.is(":") && cs) { // constructor initializer : base(...) / : this(...)
      p.next();
      if (p.peek().kind === "ident") p.next();
      if (p.is("(")) skipBalanced(p, "(", ")");
      t1Once(losses, "csharp/ctor-initializer", "constructor initializer dropped");
    } else return;
  }
}

/**
 * One class member (or top-level method/field). Returns null when speculative
 * and the shape is not a member (caller re-parses as statement).
 */
function parseMember(p: Parser, losses: Losses, cs: boolean,
                     className: string | undefined, speculative: boolean): Decl[] | null {
  const save = p.pos;
  const bail = (): null => { p.pos = save; return null; };
  skipAnnotations(p, losses, cs);
  const mods = skipModifiers(p);
  if (["new", "await", "this", "super", "base"].includes(p.peek().value)) {
    if (speculative) return bail();
    throw new Error(`${cs ? "csharp" : "java"}: expected member line ${p.peek().span.line}`);
  }
  if (p.is("{")) { // static initializer block
    const body = parseBlock(p, losses, cs);
    t1Once(losses, "java/static-block", "static initializer lowered to _main statements");
    return [{ kind: "fn", name: "_main", params: [], body }];
  }
  let typeParams: string[] | undefined;
  if (p.is("<")) { // generic method <T> T id(...)
    typeParams = parseAnglesNames(p);
    t1Once(losses, `${cs ? "csharp" : "java"}/generics`, "generic method bounds bridged; type parameters kept");
  }
  if (p.is("~")) { // C# destructor/finalizer
    while (!p.is("{") && !p.is(";") && !p.eof()) p.next();
    if (p.is("{")) skipBalanced(p, "{", "}");
    else p.match(";");
    t1Once(losses, "csharp/destructor", "destructor dropped");
    return [];
  }
  // isConstructor: Name(...) with no return type
  if (className && p.peek().value === className && p.peek(1).value === "(") {
    p.next();
    const params = parseParams(p, losses, cs);
    skipThrowsWhere(p, losses, cs);
    const body = p.is("{") ? parseBlock(p, losses, cs) : (p.match(";"), []);
    t1Once(losses, `${cs ? "csharp" : "java"}/constructor`,
      `constructor ${className} lowered to a plain function; object construction not in IR`);
    return [{ kind: "fn", name: className, params, ret: T.void, body, exported: mods.has("public") }];
  }
  let type: Type | undefined;
  try { type = parseBraceType(p, losses, cs); }
  catch { if (speculative) return bail(); throw new Error(`${cs ? "csharp" : "java"}: expected member line ${p.peek().span.line}`); }
  if (p.is("@")) p.next();
  if (p.peek().kind !== "ident") {
    if (speculative) return bail();
    throw new Error(`${cs ? "csharp" : "java"}: expected member name got "${p.peek().value}" line ${p.peek().span.line}`);
  }
  let name = p.ident();
  while (p.is(".") && p.peek(1).kind === "ident") { // explicit interface impl IFoo.Bar
    p.next(); name = p.ident();
    t1Once(losses, "csharp/explicit-interface", "explicit interface implementation flattened to plain method");
  }
  if (p.is("<")) { // C# generic method Name<T>(...)
    typeParams = parseAnglesNames(p);
    t1Once(losses, "csharp/generics", "generic method bounds bridged; type parameters kept");
  }
  const exported = mods.has("public") || (!cs && !mods.has("private"));
  if (p.is("(")) { // method
    if (speculative && !mods.size && type === undefined) return bail();
    const params = parseParams(p, losses, cs);
    skipThrowsWhere(p, losses, cs);
    let body: Stmt[];
    if (p.match("=>")) { body = [{ kind: "return", value: p.parseExpr() }]; p.match(";"); }
    else if (p.is("{")) body = parseBlock(p, losses, cs);
    else { p.expect(";"); body = []; t1Once(losses, `${cs ? "csharp" : "java"}/abstract-method`, `method ${name} has no body; emitted empty`); }
    if (mods.has("operator")) {
      losses.t2("csharp/operator", `operator overload ${name} has no IR equivalent`);
      return [{ kind: "native", source: `operator ${name}`, lang: "csharp" }];
    }
    return [{ kind: "fn", name, params, ret: type, body, async: mods.has("async"), exported,
      typeParams, static: mods.has("static") }];
  }
  if (p.is("{") || p.is("=>")) { // C# property
    if (p.is("{")) skipBalanced(p, "{", "}");
    else { p.next(); p.parseExpr(); p.match(";"); }
    if (p.match("=")) { p.parseExpr(); p.match(";"); }
    t1Once(losses, "csharp/property", `property ${name} lowered to a field; accessor logic dropped`);
    return [{ kind: "const", name, type, value: { kind: "null" }, exported }];
  }
  if (p.is("[") && name === "this") { // indexer
    skipBalanced(p, "[", "]");
    if (p.is("{")) skipBalanced(p, "{", "}");
    t1Once(losses, "csharp/indexer", "indexer dropped");
    return [];
  }
  if (["=", ";", ","].includes(p.peek().value)) { // field(s)
    if (speculative && type === undefined) return bail(); // top-level `var x = ...` is a statement
    if (speculative && !mods.size && !KNOWN_TYPES.has(p.toks[save]?.value ?? "") &&
        !/^[A-Z]/.test(p.toks[save]?.value ?? "")) return bail();
    const out: Decl[] = [];
    let fieldName = name, fieldType = type;
    for (;;) {
      const value = p.match("=") ? p.parseExpr() : { kind: "null" } as Expr;
      if (!mods.has("final") && !mods.has("const") && !mods.has("readonly"))
        t1Once(losses, `${cs ? "csharp" : "java"}/mutable-field`,
          `field ${fieldName} is mutable but IR decl is const; mutability not preserved`);
      if (mods.has("event")) t1Once(losses, "csharp/event", `event ${fieldName} lowered to a field`);
      out.push({ kind: "const", name: fieldName, type: fieldType, value, exported });
      if (!p.match(",")) break;
      fieldName = p.ident();
      fieldType = type;
      while (p.is("[")) { p.next(); p.expect("]"); fieldType = T.array(fieldType ?? T.any); }
    }
    p.match(";");
    return out;
  }
  if (speculative) return bail();
  throw new Error(`${cs ? "csharp" : "java"}: unexpected member shape at "${p.peek().value}" line ${p.peek().span.line}`);
}

function parseClassBody(p: Parser, losses: Losses, cs: boolean, className: string): Decl[] {
  p.expect("{");
  const decls: Decl[] = [];
  while (!p.is("}") && !p.eof()) {
    p.skipSemis();
    if (p.is("}")) break;
    const t = p.peek();
    if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
    const save = p.pos;
    skipAnnotations(p, losses, cs);
    const mods = skipModifiers(p);
    const kw = p.peek().value;
    if (["class", "struct", "interface", "enum", "record"].includes(kw)) {
      p.pos = save;
      t1Once(losses, `${cs ? "csharp" : "java"}/nested-type`, `nested type inside ${className} flattened to top level`);
      decls.push(...parseTypeDecl(p, losses, cs));
      continue;
    }
    p.pos = save;
    void mods;
    decls.push(...(parseMember(p, losses, cs, className, false) ?? []));
  }
  p.expect("}");
  return decls;
}

/** class/struct/interface/enum/record -> unwrapped decls (wrapper) or struct/enum. */
function parseTypeDecl(p: Parser, losses: Losses, cs: boolean): Decl[] {
  skipAnnotations(p, losses, cs);
  const mods = skipModifiers(p);
  const kw = p.next().value; // class | struct | interface | enum | record
  const name = p.ident();
  let classTypeParams: string[] | undefined;
  if (p.is("<")) {
    classTypeParams = parseAnglesNames(p);
    t1Once(losses, `${cs ? "csharp" : "java"}/generics`, `generic type ${name}<...> bridged; type parameters kept, bounds dropped`);
  }
  if (kw === "enum") {
    while (!p.is("{") && !p.eof()) p.next(); // implements etc.
    p.expect("{");
    const variants: { name: string; value?: Expr }[] = [];
    while (!p.is("}") && !p.is(";") && !p.eof()) {
      skipAnnotations(p, losses, cs);
      if (p.peek().kind === "ident") {
        const vname = p.ident();
        let value: Expr | undefined;
        if (p.is("(")) { // Java enum ctor args: UP(5) -> value 5
          p.next();
          if (!p.is(")")) {
            value = p.parseExpr();
            while (p.match(",")) p.parseExpr();
          }
          p.expect(")");
        }
        if (p.is("{")) skipBalanced(p, "{", "}");
        if (p.match("=")) value = p.parseExpr();
        variants.push({ name: vname, value });
      } else p.next();
      p.match(",");
    }
    if (p.match(";")) { // enum members after ';'
      let depth = 1;
      while (depth > 0 && !p.eof()) { const v = p.next().value; if (v === "{") depth++; else if (v === "}") depth--; }
      t1Once(losses, `${cs ? "csharp" : "java"}/enum-members`, `enum ${name} members/methods dropped`);
    } else p.expect("}");
    return enumValueDecls(name, variants, cs ? "csharp" : "java", losses, mods.has("public"));
  }
  if (kw === "record") {
    let fields: { name: string; type?: Type }[] = [];
    if (p.is("(")) {
      p.next();
      if (!p.is(")")) do {
        skipAnnotations(p, losses, cs);
        skipModifiers(p);
        const type = parseBraceType(p, losses, cs);
        fields.push({ name: p.ident(), type });
        if (p.match("=")) p.parseExpr();
      } while (p.match(","));
      p.expect(")");
    }
    while (!p.is("{") && !p.is(";") && !p.eof()) p.next();
    const members = p.is("{") ? parseClassBody(p, losses, cs, name) : (p.match(";"), [] as Decl[]);
    const methods = members.filter((d) => d.kind === "fn")
      .map((d) => { const fn = d as Extract<Decl, { kind: "fn" }>;
        return { name: fn.name, params: fn.params, ret: fn.ret, body: fn.body,
          async: fn.async, static: fn.static, typeParams: fn.typeParams } as Method; });
    // A record is a class: canonical constructor + component accessors
    // (the old struct lowering lost both — new Point(1,2) and p.x()
    // had nothing to call). equals/hashCode/toString are not in IR.
    t1Once(losses, `${cs ? "csharp" : "java"}/record`,
      `record ${name} lowered to class with constructor + accessors; equals/hashCode/toString not preserved`);
    // Backing fields are __name: in JS/Python a field x and accessor
    // x() share one namespace and the field would shadow the method.
    const ctor: Method = {
      name: "constructor", isConstructor: true,
      params: fields.map((fld) => ({ name: fld.name, type: fld.type })),
      body: fields.map((fld): Stmt => ({ kind: "assign",
        target: { kind: "member", object: { kind: "name", name: "this" }, name: `__${fld.name}` },
        op: "=", value: { kind: "name", name: fld.name } })),
    };
    const accessors: Method[] = fields
      .filter((fld) => !methods.some((m) => m.name === fld.name))
      .map((fld) => ({ name: fld.name, params: [], ret: fld.type,
        body: [{ kind: "return", value: { kind: "member",
          object: { kind: "name", name: "this" }, name: `__${fld.name}` } }] }));
    return [{ kind: "class", name,
      fields: fields.map((fld) => ({ ...fld, name: `__${fld.name}` })),
      methods: [ctor, ...accessors, ...methods],
      exported: mods.has("public") }];
  }
  // class / struct / interface: skip extends/implements/:/where/permits + primary ctor
  let primaryFields: { name: string; type?: Type }[] = [];
  let extendsName: string | undefined;
  for (;;) {
    if (p.is("(")) { // C# primary constructor
      const params = parseParams(p, losses, cs);
      primaryFields = params.map((x) => ({ name: x.name, type: x.type }));
      t1Once(losses, "csharp/primary-constructor", `primary constructor of ${name} lowered to fields`);
    } else if (["extends", "implements", "permits", "where"].includes(p.peek().value) || p.is(":")) {
      const clause = p.next().value;
      if ((clause === "extends" || clause === ":") && p.peek().kind === "ident")
        extendsName = p.peek().value;
      if (clause !== "extends" && clause !== ":")
        t1Once(losses, `${cs ? "csharp" : "java"}/inheritance`, `${clause} clause of ${name} dropped`);
      while (!p.is("{") && !p.is(";") && !p.eof() &&
             !["extends", "implements", "permits", "where"].includes(p.peek().value)) {
        if (p.is("<")) skipAngles(p);
        else if (p.is("(")) skipBalanced(p, "(", ")");
        else p.next();
      }
    } else break;
  }
  if (p.match(";")) return [{ kind: "struct", name, fields: primaryFields, exported: mods.has("public") }];
  const members = parseClassBody(p, losses, cs, name);
  if (kw === "interface") {
    const methods: Method[] = members
      .filter((d) => d.kind === "fn")
      .map((d) => { const f = d as Extract<Decl, { kind: "fn" }>;
        return { name: f.name, params: f.params, ret: f.ret, body: f.body,
          async: f.async, static: f.static, typeParams: f.typeParams }; });
    const fields = members.filter((d) => d.kind === "const")
      .map((d) => { const c = d as Extract<Decl, { kind: "const" }>;
        return { name: c.name, type: c.type,
          init: c.value.kind === "null" ? undefined : c.value }; });
    const others = members.filter((d) => d.kind !== "fn" && d.kind !== "const");
    if (!methods.length && !fields.length && !others.length)
      return [{ kind: "class", name, fields, methods, extends: extendsName,
        typeParams: classTypeParams, exported: mods.has("public") }];
    return [{ kind: "class", name, fields, methods, extends: extendsName,
      typeParams: classTypeParams, exported: mods.has("public") }, ...others];
  }
  const methods = members.filter((d) => d.kind === "fn");
  const fields = members.filter((d) => d.kind === "const") as Extract<Decl, { kind: "const" }>[];
  const others = members.filter((d) => d.kind !== "fn" && d.kind !== "const");
  // Non-wrapper class with methods -> IR class (fields + methods + ctor).
  const isWrapper = name === "Main" || name === "Program" || name === "MainClass";
  if (methods.length && !isWrapper) {
    const classMethods: Method[] = methods.map((d) => {
      const f = d as Extract<Decl, { kind: "fn" }>;
      return { name: f.name === name ? "constructor" : f.name, params: f.params, ret: f.ret, body: f.body,
        async: f.async, static: f.static, isConstructor: f.name === name, typeParams: f.typeParams };
    });
    return [{
      kind: "class", name, exported: mods.has("public"), extends: extendsName,
      typeParams: classTypeParams,
      fields: [...primaryFields, ...fields.map((f) => ({
        name: f.name, type: f.type, init: f.value.kind === "null" ? undefined : f.value }))],
      methods: classMethods,
    }, ...others];
  }
  // Data-only class -> struct; wrapper class: unwrap.
  if (!methods.length && (fields.length || primaryFields.length) && !isWrapper) {
    if (fields.some((f) => f.value.kind !== "null"))
      t1Once(losses, `${cs ? "csharp" : "java"}/field-initializer`, `field initializers of ${name} dropped in struct lowering`);
    return [{
      kind: "struct", name, exported: mods.has("public"),
      fields: [...primaryFields, ...fields.map((f) => ({ name: f.name, type: f.type }))],
    }, ...others];
  }
  if (!methods.length && !fields.length && !primaryFields.length && !members.length && !isWrapper)
    return [{ kind: "struct", name, fields: [], exported: mods.has("public") }];
  return [...primaryFields.map((f): Decl => ({ kind: "const", name: f.name, type: f.type, value: { kind: "null" } })),
    ...members];
}

function parseDecls(p: Parser, losses: Losses, cs: boolean, untilBrace: boolean): Decl[] {
  const decls: Decl[] = [];
  const pushMain = (stmts: Stmt[]) => {
    if (!stmts.length) return;
    const prev = decls[decls.length - 1];
    if (prev?.kind === "fn" && prev.name === "_main") prev.body.push(...stmts);
    else decls.push({ kind: "fn", name: "_main", params: [], body: [...stmts] });
  };
  while (!p.eof() && !(untilBrace && p.is("}"))) {
    p.skipSemis();
    if (p.eof() || (untilBrace && p.is("}"))) break;
    const t = p.peek();
    if (t.kind === "comment") { p.next(); decls.push({ kind: "comment", text: t.value }); continue; }
    const kw = t.value;
    if (kw === "package" || kw === "namespace") {
      p.next();
      let source = p.ident();
      while (p.match(".")) source += "." + p.ident();
      t1Once(losses, `${cs ? "csharp" : "java"}/namespace`, `${kw} ${source} dropped; namespaces not in IR`);
      if (p.match(";")) continue;
      if (p.is("{")) { p.next(); decls.push(...parseDecls(p, losses, cs, true)); p.expect("}"); }
      continue;
    }
    if (kw === "import" || (cs && kw === "using")) {
      p.next();
      p.match("static");
      let alias: string | undefined;
      // C# using Alias = Some.Type;
      if (cs && p.peek().kind === "ident" && p.peek(1).value === "=") { alias = p.ident(); p.next(); }
      let source = p.next().value;
      while (p.is(".") && (p.peek(1).kind === "ident" || p.peek(1).value === "*")) {
        p.next(); source += "." + p.next().value;
      }
      p.match(";");
      decls.push({ kind: "import", source, alias });
      continue;
    }
    // type declaration? (annotations/modifiers then class/struct/...)
    const save = p.pos;
    skipAnnotations(p, losses, cs);
    skipModifiers(p);
    if (["class", "struct", "interface", "enum", "record"].includes(p.peek().value)) {
      p.pos = save;
      decls.push(...parseTypeDecl(p, losses, cs));
      continue;
    }
    p.pos = save;
    const member = parseMember(p, losses, cs, undefined, true);
    if (member) { decls.push(...member); continue; }
    pushMain(parseStmt(p, losses, cs)); // top-level statement (C#) / snippet
  }
  return decls;
}

// ---- emit ----

function boxed(t: Type, cs: boolean): string {
  if (!cs) {
    if (t.kind === "int") return "Integer";
    if (t.kind === "float") return "Double";
    if (t.kind === "bool") return "Boolean";
  }
  return fmtType(t, cs);
}

export function fmtType(t: Type | undefined, cs: boolean, losses?: Losses): string {
  if (!t) return cs ? "object" : "Object";
  switch (t.kind) {
    case "int": return "int";
    case "float": return "double";
    case "bool": return cs ? "bool" : "boolean";
    case "string": return cs ? "string" : "String";
    case "void": return "void";
    case "any":
      if (losses) t1Once(losses, `${cs ? "csharp" : "java"}/any`, `any lowered to ${cs ? "object" : "Object"}`);
      return cs ? "object" : "Object";
    case "array": return `${fmtType(t.of, cs, losses)}[]`;
    case "map": return cs
      ? `Dictionary<${fmtType(t.key, cs, losses)}, ${fmtType(t.value, cs, losses)}>`
      : `Map<${boxed(t.key, cs)}, ${boxed(t.value, cs)}>`;
    case "option": return cs ? `${fmtType(t.of, cs, losses)}?` : `Optional<${boxed(t.of, cs)}>`;
    case "named": {
      const name = t.name === "Promise" || t.name === "Task"
        ? (cs ? "Task" : "CompletableFuture")
        : t.name === "List" ? "List" : t.name;
      return t.args?.length ? `${name}<${t.args.map((a) => boxed(a, cs)).join(", ")}>` : name;
    }
    case "fn": return cs
      ? `Func<${[...t.params, t.ret].map((x) => fmtType(x, cs, losses)).join(", ")}>`
      : `Function<${boxed(t.params[0] ?? T.any, cs)}, ${boxed(t.ret, cs)}>`;
  }
}

function inferType(e: Expr): Type | undefined {
  switch (e.kind) {
    case "int": return T.int;
    case "float": return T.float;
    case "bool": return T.bool;
    case "string": case "interp": return T.string;
    case "array": return T.array(e.items.map(inferType).find(Boolean) ?? T.any);
    case "map": return T.map(T.string, e.entries.map((x) => inferType(x.value)).find(Boolean) ?? T.any);
    default: return undefined;
  }
}

const METHOD_RENAMES: Record<string, [string, string]> = { // [java, csharp]
  append: ["add", "Add"], push: ["add", "Add"], includes: ["contains", "Contains"],
  contains: ["contains", "Contains"], indexOf: ["indexOf", "IndexOf"],
  toUpperCase: ["toUpperCase", "ToUpper"], upper: ["toUpperCase", "ToUpper"],
  toLowerCase: ["toLowerCase", "ToLower"], lower: ["toLowerCase", "ToLower"],
  trim: ["trim", "Trim"], strip: ["strip", "Trim"],
  toString: ["toString", "ToString"], split: ["split", "Split"],
  startsWith: ["startsWith", "StartsWith"], endsWith: ["endsWith", "EndsWith"],
  replace: ["replace", "Replace"],
};

let javaMapVars = new Set<string>();
let javaArrayVars = new Set<string>();
function makeExpr(losses: Losses, cs: boolean, printCall: string) {
  const self = (e: Expr): string => {
    switch (e.kind) {
      case "int": return String(e.value);
      case "float": return Number.isInteger(e.value) ? `${e.value}.0` : String(e.value);
      case "bool": return e.value ? "true" : "false";
      case "string": return JSON.stringify(e.value);
      case "null": return "null";
      case "name": return e.name;
      case "interp": {
        if (cs) return '$"' + e.parts.map((x) =>
          typeof x === "string" ? x.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\{/g, "{{").replace(/\}/g, "}}")
            : `{${self(x)}}`).join("") + '"';
        const segs = e.parts.filter((x) => x !== "")
          .map((x) => typeof x === "string" ? JSON.stringify(x) : self(x));
        if (!segs.length) return '""';
        if (typeof e.parts[0] !== "string") segs.unshift('""');
        return `(${segs.join(" + ")})`; // string concatenation
      }
      case "array": {
        if (e.items.some(isSpread)) {
          if (cs) return `[${e.items.map((i) => isSpread(i) ? `..${self(spreadArg(i))}` : self(i)).join(", ")}]`;
          t1Once(losses, "java/spread", "spread array lowered to Stream.concat(...).toList()");
          const parts = e.items.map((i) => isSpread(i)
            ? `${self(spreadArg(i))}.stream()` : `java.util.stream.Stream.of(${self(i)})`);
          return parts.reduce((a, b) => `java.util.stream.Stream.concat(${a}, ${b})`) + ".toList()";
        }
        const items = e.items.map(self).join(", ");
        if (cs) return e.items.length ? `new[] { ${items} }` : "new object[] { }";
        const elem = inferType(e);
        const elemName = elem?.kind === "array" ? fmtType(elem.of, cs) : "Object";
        return `new ${elemName}[] { ${items} }`;
      }
      case "map": {
        if (e.entries.some(isSpreadEntry)) {
          t1Once(losses, `${cs ? "csharp" : "java"}/spread`, "map spread lowered to base map; merged entries dropped");
          const base = e.entries.find(isSpreadEntry)!;
          return self(base.value);
        }
        if (!e.entries.length) return cs ? "new Dictionary<object, object>()" : "Map.of()";
        if (cs) return `new Dictionary<object, object> { ${e.entries.map(({ key, value }) => `[${self(key)}] = ${self(value)}`).join(", ")} }`;
        return `Map.of(${e.entries.map(({ key, value }) => `${self(key)}, ${self(value)}`).join(", ")})`;
      }
      case "ternary": return `(${self(e.cond)} ? ${self(e.then)} : ${self(e.else)})`;
      case "binary": {
        if (e.op === "**") return `${cs ? "Math.Pow" : "Math.pow"}(${self(e.left)}, ${self(e.right)})`;
        if (e.op === "//") return cs
          ? `(${self(e.left)} / ${self(e.right)})`
          : `Math.floorDiv(${self(e.left)}, ${self(e.right)})`;
        if (e.op === "mod")
          return `(((${self(e.left)} % ${self(e.right)}) + ${self(e.right)}) % ${self(e.right)})`;
        if (["post++", "post--", "pre++", "pre--"].includes(e.op))
          return e.op.startsWith("post")
            ? `${self(e.left)}${e.op.slice(4)}` : `${e.op.slice(3)}${self(e.left)}`;
        if (e.op === "??") return cs
          ? `(${self(e.left)} ?? ${self(e.right)})`
          : `(${self(e.left)} != null ? ${self(e.left)} : ${self(e.right)})`;
        if (e.op === "in" || e.op === "not in") {
          const neg = e.op === "not in" ? "!" : "";
          const isMap = e.right.kind === "map" ||
            (e.right.kind === "name" && javaMapVars.has(e.right.name));
          if (isMap) return cs
            ? `${neg}${self(e.right)}.ContainsKey(${self(e.left)})`
            : `${neg}${self(e.right)}.containsKey(${self(e.left)})`;
          if (e.right.kind === "string" || e.right.kind === "interp")
            return `${neg}${self(e.right)}.contains(${self(e.left)})`;
          return cs
            ? `${neg}${self(e.right)}.Contains(${self(e.left)})`
            : `${neg}java.util.Arrays.asList(${self(e.right)}).contains(${self(e.left)})`;
        }
        if (e.op === "is" || e.op === "is not")
          return cs ? `(${self(e.left)} ${e.op === "is" ? "is" : "is not"} ${self(e.right)})`
            : `(${self(e.left)} instanceof ${self(e.right)})`;
        if (e.op === ":=") return `(${self(e.left)} = ${self(e.right)})`;
        if (e.op === "+=" || e.op === "-=") return `${self(e.left)} ${e.op} ${self(e.right)}`;
        return `(${self(e.left)} ${e.op} ${self(e.right)})`;
      }
      case "unary": return `${e.op}${self(e.expr)}`;
      case "call": {
        const args = e.args.map((a) => isSpread(a) ? self(spreadArg(a)) : self(a)).join(", ");
        if (e.callee.kind === "name") {
          switch (e.callee.name) {
            case "print": return `${printCall}(${args})`;
            case "len":
              t1Once(losses, `${cs ? "csharp" : "java"}/len`, `len(x) lowered to ${cs ? "x.Count" : "x.size()"}; wrong for arrays/strings`);
              return cs ? `${self(e.args[0]!)}.Count` : `${self(e.args[0]!)}.size()`;
            case "str": return cs ? `Convert.ToString(${args})` : `String.valueOf(${args})`;
            case "int": return `(int) ${self(e.args[0]!)}`;
            case "float": return `(double) ${self(e.args[0]!)}`;
            case "throw": return `throw ${args}`;
            case "range":
              t1Once(losses, `${cs ? "csharp" : "java"}/range`, "range() call has no direct equivalent");
              return `range(${args})`;
            case "__at":
              return `${self(e.args[0]!)}[${self(e.args[0]!)}.${cs ? "Length" : "length"} + (${self(e.args[1]!)})]`;
            case "__has":
              return cs ? `${self(e.args[0]!)}.ContainsKey(${self(e.args[1]!)})`
                : `${self(e.args[0]!)}.containsKey(${self(e.args[1]!)})`;
            case "__append":
              t1Once(losses, `${cs ? "csharp" : "java"}/append-value`,
                "append value bridged as the list itself; mutation timing differs");
              return self(e.args[0]!);
            case "__arrayOf":
              return cs ? `new object[${self(e.args[0]!)}]`
                : `new Object[${self(e.args[0]!)}]`;
            case "__repeat":
              return cs ? `string.Concat(System.Linq.Enumerable.Repeat(${self(e.args[0]!)}, ${self(e.args[1]!)}))`
                : `${self(e.args[0]!)}.repeat(${self(e.args[1]!)})`;
            case "sorted": {
              const { pos, kw } = splitKwargs(e.args);
              const rev = kw.get("reverse"), key = kw.get("key");
              if (key && key.kind !== "null")
                t1Once(losses, `${cs ? "csharp" : "java"}/sorted-key`,
                  "sorted(key=...) key function dropped");
              const src = self(pos[0]!);
              if (cs)
                return rev?.kind === "bool" && rev.value
                  ? `${src}.OrderByDescending(__x => __x).ToList()`
                  : `${src}.OrderBy(__x => __x).ToList()`;
              const stream = pos[0]?.kind === "array"
                ? `java.util.stream.Stream.of(${pos[0].items.map(self).join(", ")})`
                : pos[0]?.kind === "name" && javaArrayVars.has(pos[0].name)
                  ? `java.util.Arrays.stream(${src}).boxed()`
                  : `${src}.stream()`;
              return rev?.kind === "bool" && rev.value
                ? `${stream}.sorted(java.util.Comparator.reverseOrder()).toArray()`
                : `${stream}.sorted().toArray()`;
            }
            case "any": case "all": {
              const src = self(e.args[0]!);
              if (cs) return e.callee.name === "any"
                ? `${src}.Any(__x => __x)` : `${src}.All(__x => __x)`;
              const stream = e.args[0]?.kind === "array"
                ? `java.util.stream.Stream.of(${e.args[0].items.map(self).join(", ")})`
                : `${src}.stream()`;
              return e.callee.name === "any"
                ? `${stream}.anyMatch(__x -> __x)` : `${stream}.allMatch(__x -> __x)`;
            }
            case "divmod":
              return cs
                ? `new long[] { (long)Math.Floor((double)${self(e.args[0]!)} / ${self(e.args[1]!)}), (((${self(e.args[0]!)} % ${self(e.args[1]!)}) + ${self(e.args[1]!)}) % ${self(e.args[1]!)} ) }`
                : `new long[] { Math.floorDiv(${self(e.args[0]!)}, ${self(e.args[1]!)}), Math.floorMod(${self(e.args[0]!)}, ${self(e.args[1]!)} ) }`;
            case "isinstance": {
              const t = e.args[1]?.kind === "name" ? e.args[1].name : "";
              const jt: Record<string, string> = { int: "Integer", float: "Double",
                str: "String", bool: "Boolean", list: "java.util.List",
                dict: "java.util.Map", set: "java.util.Set" };
              return cs ? `(${self(e.args[0]!)} is ${jt[t] ?? t})`
                : `(${self(e.args[0]!)} instanceof ${jt[t] ?? t})`;
            }
          }
        }
        if (e.callee.kind === "name" && e.callee.name === "slice" && e.args[0]) {
          const obj = self(e.args[0]);
          const from = e.args[1] && e.args[1].kind !== "null" ? self(e.args[1]) : "0";
          const to = e.args[2] && e.args[2].kind !== "null" ? self(e.args[2]) : undefined;
          if (e.args[3] && e.args[3].kind !== "null")
            t1Once(losses, `${cs ? "csharp" : "java"}/slice-step`, "slice step dropped");
          if (cs) return `${obj}[${from}..${to ?? ""}]`;
          t1Once(losses, "java/slice", "slice emitted as substring; wrong for lists (subList)");
          return `${obj}.substring(${from}${to ? `, ${to}` : ""})`;
        }
        if (e.callee.kind === "member") {
          const obj = self(e.callee.object);
          const opt = e.callee.optional ? "?." : ".";
          switch (e.callee.name) {
            case "map": return cs ? `${obj}.Select(${args}).ToList()`
              : `${obj}.stream().map(${args}).collect(java.util.stream.Collectors.toList())`;
            case "filter": return cs ? `${obj}.Where(${args}).ToList()`
              : `${obj}.stream().filter(${args}).collect(java.util.stream.Collectors.toList())`;
            case "find": return cs ? `${obj}.FirstOrDefault(${args})`
              : `${obj}.stream().filter(${args}).findFirst().orElse(null)`;
            case "some": return cs ? `${obj}.Any(${args})` : `${obj}.stream().anyMatch(${args})`;
            case "every": return cs ? `${obj}.All(${args})` : `${obj}.stream().allMatch(${args})`;
            case "forEach": return cs ? `${obj}.ForEach(${args})` : `${obj}.forEach(${args})`;
            case "getOrDefault": return e.args.length > 1
              ? cs ? `(${obj}.TryGetValue(${self(e.args[0]!)}, out var __v) ? __v : ${self(e.args[1]!)})`
                : `${obj}.getOrDefault(${args})`
              : cs ? `${obj}[${args}]` : `${obj}.get(${args})`;
            case "keys": return cs ? `${obj}.Keys` : `${obj}.keySet()`;
            case "values": return cs ? `${obj}.Values` : `${obj}.values()`;
            case "items": case "entries": return cs ? obj : `${obj}.entrySet()`;
            case "appendVoid": return cs ? `${obj}.Add(${args})` : `${obj}.add(${args})`;
            case "sortNumeric":
              return cs ? `${obj}.Sort()` : `java.util.Collections.sort(${obj})`;
            case "insert": return cs ? `${obj}.Insert(${args})` : `${obj}.add(${args})`;
            case "remove": return cs ? `${obj}.Remove(${args})` : `${obj}.remove(${args})`;
            case "extend": return cs ? `${obj}.AddRange(${args})` : `${obj}.addAll(${args})`;
            case "update": return cs ? `${args}` : `${obj}.putAll(${args})`;
            case "pop": return cs ? `${obj}[^1]` : `${obj}.remove(${obj}.size() - 1)`;
            case "repeat": return cs
              ? `string.Concat(System.Linq.Enumerable.Repeat(${obj}, ${args}))`
              : `${obj}.repeat(${args})`;
            case "padStart": return cs ? `${obj}.PadLeft(${args})` : `${obj}.repeat(0) + ${obj}`;
            case "padEnd": return cs ? `${obj}.PadRight(${args})` : obj;
            case "title": case "capitalize":
              t1Once(losses, `${cs ? "csharp" : "java"}/title`, "title/capitalize emitted as-is (no stdlib equivalent)");
              return `${obj}.${e.callee.name}(${args})`;
            case "count": return cs ? `${obj}.Count(__x => __x.Equals(${args}))`
              : `${obj}.stream().filter(__x -> __x.equals(${args})).count()`;
            case "containsKey": return cs ? `${obj}.ContainsKey(${args})` : `${obj}.containsKey(${args})`;
            case "slice": {
              const from = e.args[0] ? self(e.args[0]) : "0";
              const to = e.args[1] ? self(e.args[1]) : undefined;
              if (cs) return `${obj}[${from}..${to ?? ""}]`;
              t1Once(losses, "java/slice", "slice emitted as substring; wrong for lists (subList)");
              return `${obj}.substring(${from}${to ? `, ${to}` : ""})`;
            }
          }
          if (e.callee.name === "split") {
            if (!e.args.length)
              return cs ? `${obj}.Split(new char[0], StringSplitOptions.RemoveEmptyEntries)`
                : `${obj}.trim().split("\\s+")`;
            // Java split(regex, limit): limit = maxsplit + 1 keeps remainder
            return e.args[1]
              ? `${obj}.split(java.util.regex.Pattern.quote(${self(e.args[0]!)}), ${self(e.args[1])} + 1)`
              : cs ? `${obj}.Split(${args})`
              : `${obj}.split(java.util.regex.Pattern.quote(${self(e.args[0]!)}), -1)`;
          }
          const rename = METHOD_RENAMES[e.callee.name];
          if (rename) return `${obj}${opt}${rename[cs ? 1 : 0]}(${args})`;
          if (e.callee.name === "join" && e.args.length === 1) // xs.join(sep)
            return cs ? `string.Join(${args}, ${obj})`
              : `String.join(${args}, ${obj})`;
        }
        return `${self(e.callee)}(${args})`;
      }
      case "member": return e.optional && !cs
        ? `(${self(e.object)} != null ? ${self(e.object)}.${e.name} : null)`
        : `${self(e.object)}${e.optional ? "?." : "."}${e.name}`;
      case "index": return `${self(e.object)}[${self(e.index)}]`;
      case "lambda": {
        const params = e.params.map((x) => x.type ? `${fmtType(x.type, cs, losses)} ${x.name}` : x.name).join(", ");
        const arrow = cs ? "=>" : "->";
        return `(${params}) ${arrow} ${Array.isArray(e.body) ? `{\n${indent(stmtsStr(e.body, makeStmtOpts(losses, cs, printCall)))}\n}` : self(e.body)}`;
      }
      case "new": {
        const name = e.callee.kind === "name" ? e.callee.name : self(e.callee);
        const targs = e.typeArgs?.length ? `<${e.typeArgs.map((t) => boxed(t, cs)).join(", ")}>` : "";
        if (e.fields?.length && cs)
          return `new ${name}${targs} { ${e.fields.map((f, i) => `${f} = ${self(e.args[i]!)}`).join(", ")} }`;
        return `new ${name}${targs}(${e.args.map((a) => isSpread(a) ? self(spreadArg(a)) : self(a)).join(", ")})`;
      }
      case "await":
        if (!cs) t1Once(losses, "java/await", "await dropped; Java has no async/await in this preset");
        return cs ? `await ${self(e.expr)}` : self(e.expr);
      case "native": return `/* slop T2 native ${e.lang}: ${e.source} */`;
    }
  };
  return self;
}

function initStr(type: Type | undefined, init: Expr, expr: (e: Expr) => string, cs: boolean): string {
  if (init.kind === "array" && type?.kind === "array")
    return `{ ${init.items.map(expr).join(", ")} }`;
  if (init.kind === "map" && type?.kind === "map") {
    if (!cs) return expr(init); // Map.of(...) assigned to Map<K, V>
    return `new ${fmtType(type, cs)} { ${init.entries.map(({ key, value }) => `[${expr(key)}] = ${expr(value)}`).join(", ")} }`;
  }
  return expr(init);
}

function makeStmtOpts(losses: Losses, cs: boolean, printCall: string): StmtOpts {
  const expr = makeExpr(losses, cs, printCall);
  const brace = (head: string, body: string) => `${head} {\n${indent(body)}\n}`;
  return {
    expr, type: (t) => fmtType(t, cs, losses), semi: ";",
    letDecl: (s) => {
      const init = s.init ? ` = ${initStr(s.type, s.init, expr, cs)}` : "";
      if (!s.mutable && cs) {
        const literal = s.init && ["int", "float", "bool", "string"].includes(s.init.kind);
        if (literal) return `const ${fmtType(s.type ?? inferType(s.init!), cs, losses)} ${s.name}${init};`;
        t1Once(losses, "csharp/const-local", "immutable local lowered to plain var; C# const requires a compile-time literal");
        return s.type ? `${fmtType(s.type, cs, losses)} ${s.name}${init};` : `var ${s.name}${init};`;
      }
      const fin = !s.mutable && !cs ? "final " : "";
      if (s.type) return `${fin}${fmtType(s.type, cs, losses)} ${s.name}${init};`;
      return s.init ? `${fin}var ${s.name}${init};` : `${cs ? "object" : "Object"} ${s.name};`;
    },
    ifStmt: (c, t, e) => `${brace(`if (${c})`, t)}${e ? ` else {\n${indent(e)}\n}` : ""}`,
    whileStmt: (c, b) => brace(`while (${c})`, b),
    forRange: (s, b) => brace(`for (int ${s.name} = ${expr(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to)}; ${s.name}++)`, b),
    forEach: (s, b) => {
      if (s.keyName && s.keyKind === "index")
        return brace(`for (int ${s.keyName} = 0; ${s.keyName} < ${expr(s.iter)}.${cs ? "Count" : "size()"}; ${s.keyName}++)`,
          `var ${s.name} = ${expr(s.iter)}[${s.keyName}];\n${b}`);
      if (s.keyName)
        return cs
          ? brace(`foreach (var __kv in ${expr(s.iter)})`,
              `var ${s.keyName} = __kv.Key;\nvar ${s.name} = __kv.Value;\n${b}`)
          : brace(`for (var __kv : ${expr(s.iter)}.entrySet())`,
              `var ${s.keyName} = __kv.getKey();\nvar ${s.name} = __kv.getValue();\n${b}`);
      if (s.keyKind === "key")
        return brace(cs ? `foreach (var ${s.name} in ${expr(s.iter)}.Keys)`
          : `for (var ${s.name} : ${expr(s.iter)}.keySet())`, b);
      return brace(cs ? `foreach (var ${s.name} in ${expr(s.iter)})` : `for (var ${s.name} : ${expr(s.iter)})`, b);
    },
    comment: (t) => `// ${t}`,
    tryStmt: (s, b, c, f) => `try {\n${indent(b)}\n}` +
      (c !== undefined ? ` catch (${s.catchType ?? (cs ? "Exception" : "Exception")} ${s.catchName ?? "e"}) {\n${indent(c)}\n}` : "") +
      (f !== undefined ? ` finally {\n${indent(f)}\n}` : ""),
  };
}

/** Untyped parameter used arithmetically / as string: object/Object
 *  cannot do n * 2, so infer int/double/string from the body usage. */
function inferParamType(body: Stmt[], name: string): Type | undefined {
  let found: Type | undefined;
  const isName = (e: Expr) => e.kind === "name" && e.name === name;
  const walk = (n: unknown): void => {
    if (found || !n || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach(walk);
    const o = n as Record<string, unknown>;
    if (o.kind === "binary") {
      const l = o.left as Expr, r = o.right as Expr, op = o.op as string;
      const other = isName(l) ? r : isName(r) ? l : undefined;
      if (other) {
        if (op === "+" && (other.kind === "string" || other.kind === "interp"))
          found = T.string;
        else if (["+", "-", "*", "/", "%", "<", "<=", ">", ">="].includes(op) &&
                 (other.kind === "int" || other.kind === "float"))
          found = other.kind === "float" ? T.float : T.int;
      }
    }
    Object.values(o).forEach(walk);
  };
  walk(body);
  return found;
}

function returnsValue(stmts: Stmt[]): boolean {
  return stmts.some((s) =>
    (s.kind === "return" && s.value !== undefined) ||
    (s.kind === "if" && (returnsValue(s.then) || returnsValue(s.else ?? []))) ||
    ((s.kind === "while" || s.kind === "forEach" || s.kind === "forRange" || s.kind === "forC") && returnsValue(s.body)));
}

function typeVars(d: Extract<Decl, { kind: "fn" }>): string[] {
  const vars = new Set<string>();
  const scan = (t?: Type) => {
    if (!t) return;
    if (t.kind === "named" && /^[A-Z]$/.test(t.name)) vars.add(t.name);
    if (t.kind === "array" || t.kind === "option") scan(t.of);
    if (t.kind === "map") { scan(t.key); scan(t.value); }
    if (t.kind === "named") t.args?.forEach(scan);
  };
  d.params.forEach((x) => scan(x.type));
  scan(d.ret);
  return [...vars];
}

function emitModule(module: Module, cfg: Cfg): { code: string; losses: Losses } {
  const cs = !!cfg.csharp;
  const losses = new Losses();
  javaMapVars = mapVarNames(module);
  javaArrayVars = new Set();
  const scanArrayVars = (v: unknown): void => {
    if (Array.isArray(v)) { v.forEach(scanArrayVars); return; }
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if ((o.kind === "let" || o.kind === "const") && typeof o.name === "string") {
      const init = (o.init ?? o.value) as { kind?: string } | undefined;
      if (init?.kind === "array") javaArrayVars.add(o.name);
    }
    Object.values(o).forEach(scanArrayVars);
  };
  scanArrayVars(module);
  const expr = makeExpr(losses, cs, cfg.printCall);
  const stmtOpts = makeStmtOpts(losses, cs, cfg.printCall);

  // merge _main into an explicit main/Main when both exist (split
  // top-level fragments must not emit two mains)
  // Strip the top-level entry invocation before merging: mergeMainDecls
  // folds _main into user main, after which `main();` is indistinguishable
  // from recursion and would call the entry point from inside itself.
  const hasUserMain = module.decls.some((d) => d.kind === "fn" &&
    (d.name === "main" || d.name === "Main"));
  const preDecls = hasUserMain ? module.decls.map((d) =>
    d.kind === "fn" && d.name === "_main"
      ? { ...d, body: d.body.filter((s) => !(s.kind === "expr" &&
          s.expr.kind === "call" && s.expr.callee.kind === "name" &&
          (s.expr.callee.name === "main" || s.expr.callee.name === "Main"))) }
      : d) : module.decls;
  const decls = mergeMainDecls(preDecls)
    .map((d) => d.kind === "fn" ? { ...d, body: [...d.body] } : d);
  const mainFn = decls.find((d) => d.kind === "fn" && (d.name === "main" || d.name === "Main")) as
    Extract<Decl, { kind: "fn" }> | undefined;
  const topLevel = decls.filter((d) => d.kind === "fn" && d.name === "_main") as Extract<Decl, { kind: "fn" }>[];
  if (mainFn && topLevel.length)
    // drop the entry invocation itself (JS `main();`): mainFn IS the
    // entry point now, calling it again would recurse / not compile
    mainFn.body.push(...topLevel.flatMap((d) => d.body).filter((s) =>
      !(s.kind === "expr" && s.expr.kind === "call" &&
        s.expr.callee.kind === "name" &&
        (s.expr.callee.name === "main" || s.expr.callee.name === "Main"))));

  const members: string[] = [];
  const siblings: string[] = [];
  const importLines: string[] = [];

  for (const d of decls) {
    switch (d.kind) {
      case "import": {
        if (cs) {
          if (d.source.startsWith("System")) importLines.push(`using ${d.source};`);
          else if (d.source.startsWith("java.util")) importLines.push("using System.Collections.Generic;");
          else if (d.source.startsWith("java.")) { /* covered by System */ }
          else { t1Once(losses, "csharp/import", `import ${d.source} has no C# equivalent; dropped`); importLines.push(`// slop: import ${d.source} has no C# equivalent`); }
        } else {
          if (d.source.startsWith("java.") || d.source.startsWith("javax.")) importLines.push(`import ${d.source};`);
          else if (d.source.startsWith("System")) { /* java.lang covers the basics */ }
          else { t1Once(losses, "java/import", `import ${d.source} has no Java equivalent; dropped`); importLines.push(`// slop: import ${d.source} has no Java equivalent`); }
        }
        break;
      }
      case "fn": {
        if (d.name === "_main" && mainFn) break; // merged above
        const isMain = d.name === "_main" || d.name === "main" || d.name === "Main";
        const body = d.name === "_main"
          ? d.body.map((s) => s.kind === "return" && s.value ? { kind: "expr", expr: s.value } as Stmt : s)
          : d.body;
        const params = d.params.map((x) => {
          const def = x.default
            ? cs ? ` = ${expr(x.default)}`
              : (t1Once(losses, "java/default-param", "default parameter value dropped; Java has no defaults"), "")
            : "";
          return `${fmtType(x.type ?? inferParamType(d.body, x.name), cs, losses)} ${x.name}${def}`;
        }).join(", ");
        const vars = d.typeParams?.length ? d.typeParams : typeVars(d);
        let head: string;
        if (isMain && (cs || !d.ret || d.ret.kind === "void")) {
          const argName = d.params[0]?.name ?? "args";
          const ret = cs && d.ret && d.ret.kind !== "void" ? fmtType(d.ret, cs, losses) : "void";
          head = cs
            ? `public static ${d.async ? "async " : ""}${d.async && ret === "void" ? "Task" : ret} Main(string[] ${argName})`
            : `public static void main(String[] ${argName})`;
        } else {
          let ret = d.ret ? fmtType(d.ret, cs, losses) : returnsValue(d.body) ? (cs ? "object" : "Object") : "void";
          let asyncKw = "";
          if (d.async) {
            if (cs) {
              asyncKw = "async ";
              if (d.ret?.kind === "named" && (d.ret.name === "Promise" || d.ret.name === "Task"))
                ret = `Task<${fmtType(d.ret.args?.[0] ?? T.any, cs, losses)}>`;
              else ret = ret === "void" ? "Task" : `Task<${ret}>`;
            } else t1Once(losses, "java/async", "async dropped; Java preset async model is none");
          }
          const generics = vars.length
            ? cs ? `<${vars.join(", ")}>` : `<${vars.join(", ")}> `
            : "";
          head = cs
            ? `public static ${asyncKw}${ret} ${d.name}${generics}(${params})`
            : `public static ${generics}${ret} ${d.name}(${params})`;
        }
        members.push(`${head} {\n${indent(stmtsStr(body, stmtOpts))}\n}`);
        break;
      }
      case "const": {
        const type = d.type ?? inferType(d.value);
        const init = ` = ${initStr(type, d.value, expr, cs)}`;
        if (cs) {
          const literal = ["int", "float", "bool", "string"].includes(d.value.kind);
          members.push(literal
            ? `public const ${fmtType(type, cs, losses)} ${d.name}${init};`
            : `public static readonly ${fmtType(type, cs, losses)} ${d.name}${init};`);
        } else {
          members.push(`public static final ${fmtType(type, cs, losses)} ${d.name}${init};`);
        }
        break;
      }
      case "struct":
        siblings.push(`class ${d.name} {\n${d.fields.map((f) => `  public ${fmtType(f.type, cs, losses)} ${f.name};`).join("\n")}\n}`);
        break;
      case "class": {
        if (isInterfaceClass(d)) {
          const members = [
            ...d.fields.map((f) => `  ${fmtType(f.type, cs, losses)} ${f.name}${cs ? " { get; set; }" : ";"} ` .trimEnd()),
            ...d.methods.map((m) => `  ${cs && m.async ? "async " : ""}${fmtType(m.ret, cs, losses)} ${m.name}(${m.params.map((x) => `${fmtType(x.type, cs, losses)} ${x.name}`).join(", ")});`),
          ];
          if (!cs && d.methods.some((m) => m.async))
            t1Once(losses, "java/async", "async interface method dropped; Java preset async model is none");
          siblings.push(`interface ${d.name}${d.extends ? (cs ? ` : ${d.extends}` : ` extends ${d.extends}`) : ""} {\n${members.join("\n")}\n}`);
          break;
        }
        const members = [
          ...d.fields.map((f) => `  public ${fmtType(f.type, cs, losses)} ${f.name}${f.init ? ` = ${expr(f.init)}` : ""};`),
          ...d.methods.map((m) => {
            const params = m.params.map((x) => `${fmtType(x.type ?? inferParamType(m.body, x.name), cs, losses)} ${x.name}`).join(", ");
            const tp = m.typeParams?.length ? `<${m.typeParams.join(", ")}>` : "";
            const head = m.isConstructor ? `public ${d.name}(${params})`
              : cs ? `public ${m.static ? "static " : ""}${m.async ? "async " : ""}${fmtType(m.ret, cs, losses)} ${m.name}${tp}(${params})`
              : `public ${m.static ? "static " : ""}${tp ? tp + " " : ""}${fmtType(m.ret, cs, losses)} ${m.name}(${params})`;
            return `  ${head} {\n${indent(stmtsStr(m.body, stmtOpts), 2)}\n  }`;
          }),
        ];
        const tp = d.typeParams?.length ? `<${d.typeParams.join(", ")}>` : "";
        siblings.push(`class ${d.name}${tp}${d.extends ? (cs ? ` : ${d.extends}` : ` extends ${d.extends}`) : ""} {\n${members.join("\n")}\n}`);
        break;
      }
      case "enum":
        siblings.push(`enum ${d.name} { ${d.variants.join(", ")} }`);
        break;
      case "alias":
        if (cs) importLines.push(`using ${d.name} = ${fmtType(d.type, cs, losses)};`);
        else { t1Once(losses, "java/alias", `type alias ${d.name} dropped; Java has no type aliases`); siblings.push(`// slop: type alias ${d.name} = ${fmtType(d.type, cs, losses)}`); }
        break;
      case "comment": members.push(`// ${d.text}`); break;
      case "native":
        losses.t2(`native/${d.lang}`, `native block cannot emit as ${cfg.name}`);
        members.push(`// slop T2 native ${d.lang}: ${d.source}`);
        break;
    }
  }

  const wrapper = cs
    ? `class ${cfg.className} {\n${indent(members.join("\n\n"))}\n}`
    : `public class ${cfg.className} {\n${indent(members.join("\n\n"))}\n}`;
  let code = [wrapper, ...siblings].join("\n\n");

  // imports implied by emitted code
  if (cs) {
    importLines.unshift("using System;");
    if (/Dictionary<|List</.test(code)) importLines.push("using System.Collections.Generic;");
    if (/Task</.test(code) || /\basync\b/.test(code)) importLines.push("using System.Threading.Tasks;");
    if (/\.(Where|Select|Any|All|FirstOrDefault)\(/.test(code)) importLines.push("using System.Linq;");
  } else {
    const needed: [RegExp, string][] = [
      [/\bMap[.<]/, "import java.util.Map;"], [/\bList[.<]/, "import java.util.List;"],
      [/\bHashMap</, "import java.util.HashMap;"], [/\bOptional</, "import java.util.Optional;"],
      [/\bCompletableFuture</, "import java.util.concurrent.CompletableFuture;"],
      [/\bFunction</, "import java.util.function.Function;"],
    ];
    for (const [re, line] of needed) if (re.test(code)) importLines.push(line);
  }
  const imports = [...new Set(importLines)];
  code = (imports.length ? imports.join("\n") + "\n\n" : "") + code + "\n";
  return { code, losses };
}

/** Java text blocks / C# raw strings: """...""" -> ordinary string
 *  literal. The shared lexer otherwise reads them as "" + "..." + ""
 *  and the content becomes garbage statements. Indidental indentation
 *  (the closing delimiter's indent) is stripped per spec. */
export function preprocessTextBlocks(src: string, cs: boolean): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"' && src.startsWith('"""', i)) {
      let quotes = 0;
      while (src[i + quotes] === '"') quotes++;
      const close = src.indexOf('"'.repeat(quotes), i + quotes);
      if (close < 0) { out += src.slice(i); break; }
      let content = src.slice(i + quotes, close);
      if (content.startsWith("\r\n")) content = content.slice(2);
      else if (content.startsWith("\n")) content = content.slice(1);
      const lines = content.split("\n");
      const last = lines[lines.length - 1]!;
      if (lines.length > 1 && /^\s*$/.test(last)) {
        const indent = last;
        content = lines.slice(0, -1)
          .map((l) => l.startsWith(indent) ? l.slice(indent.length) : l)
          .join("\n") + "\n";
      }
      if (!cs) {
        // Java escape sequences still apply inside text blocks
        content = content.replace(/\\\n\s*/g, "")
          .replace(/\\(.)/g, (_m, ch: string) =>
            ({ n: "\n", t: "\t", r: "\r", '"': '"', "'": "'", "\\": "\\" } as Record<string, string>)[ch] ?? ch);
      }
      out += JSON.stringify(content);
      i = close + quotes;
      continue;
    }
    if (c === '"' || c === "'") {
      // copy ordinary string/char literal whole
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== "\n") {
        if (src[j] === "\\") j++;
        j++;
      }
      out += src.slice(i, Math.min(j + 1, src.length));
      i = j + 1;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      const end = src.indexOf("\n", i);
      const stop = end < 0 ? src.length : end;
      out += src.slice(i, stop); i = stop; continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      out += src.slice(i, stop); i = stop; continue;
    }
    out += c; i++;
  }
  return out;
}

export function defineBracePreset(cfg: Cfg): LanguagePreset {
  const cs = !!cfg.csharp;
  return definePreset({
    schema: "slop.preset/1", id: cfg.id, name: cfg.name, extensions: cfg.extensions,
    semantics: cfg.semantics,
    liftCalls: cs
      ? { "Console.WriteLine": "print", "Console.Write": "print" }
      : { "System.out.println": "print", "System.out.print": "print", "System.err.println": "print" },
    emitCalls: { print: cfg.printCall },
    lift(source) {
      const losses = new Losses();
      const p = makeParser(preprocessTextBlocks(source, cs), losses, cs);
      const decls = parseDecls(p, losses, cs, false);
      const module = rewriteCalls<Module>({ decls }, losses, cs);
      const renamed = renameCalls<Module>(module, cs
        ? { "Console.WriteLine": "print", "Console.Write": "print", WriteLine: "print" }
        : { "System.out.println": "print", "System.out.print": "print", "System.err.println": "print", println: "print" });
      return { module: truncIntDivLiterals(canonicalizeMethods(renamed)), losses };
    },
    emit(module) { return emitModule(module, cfg); },
  });
}

export const java = defineBracePreset({
  id: "lang/java", name: "Java", extensions: ["java"],
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "null", string: "utf16", async: "none", memory: "gc" },
  className: "Main", printCall: "System.out.println",
});

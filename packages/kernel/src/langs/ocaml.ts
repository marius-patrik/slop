import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { lex, Parser, type Tok } from "../parse";
import { definePreset } from "../preset";
import { indent } from "../emit";
import { markerInfo } from "./megacook-shared";

// OCaml preset. let rec f a b = ... (let-in sequences, tail expr = return),
// reassigned variables become refs (let x = ref v in ... !x ... x := v),
// arrays [| |] 0-based like IR, maps are Hashtbl, struct -> record type,
// enum -> variant type, print_endline + string_of_* chosen by a small type
// inference (unknown-typed print/arithmetic assumes int, reported T1 —
// a wrong guess is a loud compile error, never silent). break/continue are
// encoded with local exceptions Slop_break/Slop_continue.
// objects/classes, functors, external: T2. Match/modules/labeled
// args/cons/if-expressions lower with T1 where semantics differ.

const KW = new Set(["let", "rec", "in", "if", "then", "else", "fun", "function",
  "match", "with", "try", "begin", "end", "do", "done", "while", "for", "to",
  "downto", "and", "or", "not", "mod", "land", "lor", "lxor", "lsl", "lsr",
  "asr", "open", "module", "type", "exception", "raise", "as", "assert",
  "lazy", "object", "class", "method", "val", "mutable", "of", "when",
  "true", "false"]);
const RESERVED = new Set([...KW, "sig", "struct", "functor", "include",
  "inherit", "initializer", "new", "private", "virtual", "constraint",
  "external", "nonrec"]);
const vName = (n: string) => {
  let s = n.replace(/[^A-Za-z0-9_']/g, "_");
  s = s[0]!.toLowerCase() + s.slice(1);
  return RESERVED.has(s) ? s + "_" : s;
};
const capName = (n: string) => n[0]!.toUpperCase() + n.slice(1);

function preprocess(src: string, losses: Losses): string {
  let out = "", i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') { if (src[j] === "\\") j++; j++; }
      out += src.slice(i, j + 1); i = j + 1; continue;
    }
    if (src.startsWith("(*", i)) {
      let depth = 1; i += 2;
      while (i < src.length && depth > 0) {
        if (src.startsWith("(*", i)) { depth++; i += 2; }
        else if (src.startsWith("*)", i)) { depth--; i += 2; }
        else { if (src[i] === "\n") out += "\n"; i++; }
      }
      out += " ";
      continue;
    }
    if (/[0-9]/.test(c) && src[i + 1] === "." && !/[0-9.]/.test(src[i + 2] ?? " ")) {
      out += c + ".0"; i += 2; continue; // 1. float literal
    }
    out += c; i++;
  }
  if (/'[a-z][\w]*(?![\w'])/.test(out)) {
    losses.t1("ocaml/type-var", "polymorphic type variable bridged as any");
    out = out.replace(/'[a-z][\w]*(?![\w'])/g, "any");
  }
  if (/\b(object|class|method|inherit)\b/.test(out))
    losses.t2("ocaml/object", "objects/classes are native-only");
  if (/\bexternal\b/.test(out)) losses.t2("ocaml/external", "external declarations are native-only");
  return out;
}

function ocamlToks(src: string, losses: Losses): Tok[] {
  const raw = lex(src);
  const out: Tok[] = [];
  // .(...) array index / .[...] string index -> [ ... ] with paren matching
  const bracketStack: boolean[] = [];
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i]!, n = raw[i + 1];
    if (t.value === "." && (n?.value === "(" || n?.value === "[") &&
        n.span.start === t.span.end) {
      out.push({ ...t, value: "[" });
      bracketStack.push(true);
      i++; continue;
    }
    if (t.value === "(" || t.value === "[") { bracketStack.push(false); out.push(t); continue; }
    if (t.value === ")" || t.value === "]") {
      const wasIndex = bracketStack.pop();
      out.push(wasIndex ? { ...t, value: "]" } : t);
      continue;
    }
    if (t.value === ";" && n?.value === ";" && n.span.start === t.span.end) {
      out.push({ ...t, value: ";;", span: { ...t.span, end: n.span.end } }); i++; continue;
    }
    if (["+", "-", "*", "/"].includes(t.value) && n?.value === "." &&
        n.span.start === t.span.end) { // +. -. *. /. float ops
      out.push(t); i++; continue;
    }
    if (t.value === "<" && n?.value === ">" && n.span.start === t.span.end) {
      out.push({ ...t, value: "!=" }); i++; continue;
    }
    if (t.value === "<" && n?.value === "-" && n.span.start === t.span.end) {
      out.push({ ...t, value: ":=" }); i++; continue; // xs.(i) <- v / p.x <- v
    }
    if (t.value === "|" && n?.value === ">" && n.span.start === t.span.end) {
      out.push({ ...t, value: "|>" }); i++; continue;
    }
    if (t.value === "!") continue; // deref !x -> x (OCaml not is a keyword)
    if (t.value === "==") losses.t1("ocaml/physical-eq", "== physical equality lowered to structural ==");
    out.push(t);
  }
  return out;
}

/** Expression plus OCaml tails: = equality, ^ concat, @ append, :: cons,
 *  mod/land/lor, |> pipe. (Binding = is consumed by the let parser first.) */
function parseE(p: Parser, losses: Losses): Expr {
  let e = p.parseExpr();
  if (e.kind === "lambda" && atomStart(p)) {
    const args: Expr[] = [];
    while (atomStart(p)) args.push(parseAtom(p, losses));
    e = { kind: "call", callee: e, args };
  }
  for (;;) {
    if (p.is("=")) {
      p.next();
      e = { kind: "binary", op: "==", left: e, right: parseE(p, losses) };
    } else if (p.is("^")) {
      p.next();
      e = { kind: "binary", op: "+", left: e, right: parseE(p, losses) };
    } else if (p.is("@")) {
      p.next();
      losses.t1("ocaml/append", "@ list append lowered to +");
      e = { kind: "binary", op: "+", left: e, right: parseE(p, losses) };
    } else if (p.is("::")) {
      p.next();
      losses.t1("ocaml/cons", ":: cons lowered to [head] + tail");
      e = { kind: "binary", op: "+",
        left: { kind: "array", items: [e] }, right: parseE(p, losses) };
    } else if (p.is("mod")) {
      p.next();
      e = { kind: "binary", op: "%", left: e, right: parseE(p, losses) };
    } else if (p.is("land") || p.is("lor") || p.is("lxor")) {
      const op = p.next().value === "land" ? "&" : "|";
      e = { kind: "binary", op, left: e, right: parseE(p, losses) };
    } else if (p.is("lsl") || p.is("lsr") || p.is("asr")) {
      const kw = p.next().value;
      losses.t1("ocaml/shift", `${kw} lowered to ${kw === "lsl" ? "<<" : ">>"}`);
      e = { kind: "binary", op: kw === "lsl" ? "<<" : ">>", left: e, right: parseE(p, losses) };
    } else if (p.is("|>")) {
      p.next();
      const f = parseE(p, losses);
      e = f.kind === "call" ? { ...f, args: [...f.args, e] }
        : { kind: "call", callee: f, args: [e] };
    } else return e;
  }
}

const ATOM_STOP = KW;
function atomStart(p: Parser): boolean {
  const t = p.peek();
  if (t.kind === "num" || t.kind === "str") return true;
  if (t.kind === "ident") return !ATOM_STOP.has(t.value);
  return ["(", "[", "{", "!"].includes(t.value);
}

/** One application argument: an atom (no nested juxtaposition). */
function parseAtom(p: Parser, losses: Losses): Expr {
  if (p.is("!")) {
    p.next();
    const inner = parseAtom(p, losses);
    return inner; // deref !x -> x (ref-ness tracked at the let)
  }
  return p.parsePostfix();
}

function parseType(p: Parser, losses: Losses): Type {
  if (p.is("'")) { // 'a type variable
    p.next();
    p.ident();
    losses.t1("ocaml/type-var", "polymorphic type variable bridged as any");
    return T.any;
  }
  if (p.is("(")) {
    p.next();
    const first = parseType(p, losses);
    if (p.match(",")) {
      const second = parseType(p, losses);
      p.expect(")");
      if (p.is("Hashtbl") || (p.peek().value === "Hashtbl")) { /* handled below */ }
      if (p.peek().kind === "ident" && p.peek(1).value === ".") {
        // (k, v) Hashtbl.t
        p.next(); p.next(); p.ident();
        return T.map(first, second);
      }
      losses.t1("ocaml/tuple-type", "tuple type lowered to array of first element type");
      return T.array(first);
    }
    p.expect(")");
    return first;
  }
  let name = p.ident();
  while (p.match(".")) name += "." + p.ident();
  // postfix type constructors: int list / string array / int option
  if (p.is("list") || p.is("array")) { p.next(); return T.array(typeOfName(name)); }
  if (p.is("option")) { p.next(); return T.option(typeOfName(name)); }
  if (p.is("ref")) { p.next(); return typeOfName(name); }
  return typeOfName(name);
}
function typeOfName(name: string): Type {
  switch (name) {
    case "int": return T.int;
    case "float": return T.float;
    case "bool": return T.bool;
    case "string": case "char": return T.string;
    case "unit": return T.void;
    default: return T.named(capName(name.split(".").pop()!));
  }
}

const SEQ_END = ["in", "end", "done", "else", "with", ";;", ")", "]", "}", "|"];

/** Statement sequence: let-in chains flattened, ; separated. */
function parseSeq(p: Parser, losses: Losses, scope: Set<string>): Stmt[] {
  const body: Stmt[] = [];
  for (;;) {
    while (p.match(";")) { /* separators */ }
    if (p.eof() || SEQ_END.includes(p.peek().value)) break;
    const before = p.pos;
    if (p.is("let")) {
      // A let without `in` ends this sequence: it is the next structure
      // item (top-level let), not part of the enclosing body.
      const scopeSnap = new Set(scope);
      const lossSnap = losses.entries.length;
      const state = { hadIn: false };
      const stmts = parseLet(p, losses, scope, false, state);
      if (!state.hadIn) {
        p.pos = before;
        scope.clear();
        scopeSnap.forEach((n) => scope.add(n));
        losses.entries.length = lossSnap;
        break;
      }
      body.push(...stmts);
    } else {
      const s = parseStmt(p, losses, scope);
      if (s) body.push(s);
    }
    if (p.pos === before)
      throw new Error(`ocaml: unexpected "${p.peek().value}" line ${p.peek().span.line}`);
  }
  return body;
}

/** let binding(s) in a sequence; consumes trailing `in` if present.
 *  Returns stmts (let / expr / if-wrapper for nested fn). */
let patSeq = 0;
function parseLet(p: Parser, losses: Losses, scope: Set<string>, top: boolean,
  state?: { hadIn: boolean }): Stmt[] {
  p.expect("let");
  const isRec = p.match("rec");
  void isRec;
  const out: Stmt[] = [];
  for (;;) {
    if (p.is("(")) {
      // let () = e  |  let (a, b) = e
      p.next();
      if (p.is(")")) {
        p.next();
        p.expect("=");
        if (["for", "while", "if", "begin", "try"].includes(p.peek().value)) {
          const stmt = parseStmt(p, losses, scope);
          if (stmt) out.push(stmt);
        } else out.push(exprStmt(parseE(p, losses), losses));
      } else {
        p.pos--; // rewind to '(' for pattern parser
        const tmp = `__pat${String.fromCharCode(97 + (patSeq++ % 26))}`;
        const pat = parseOCamlPattern(p, losses, { kind: "name", name: tmp });
        p.expect("=");
        const value = parseE(p, losses);
        losses.t1("ocaml/destructure", "tuple destructuring lowered to temp + index lets");
        out.push({ kind: "let", name: tmp, mutable: false, init: value });
        for (const b of pat.binds) {
          scope.add(b.name);
          out.push({ kind: "let", name: b.name, mutable: true, init: b.value });
        }
      }
    } else if (p.is("{")) {
      const tmp = `__pat${String.fromCharCode(97 + (patSeq++ % 26))}`;
      const pat = parseOCamlPattern(p, losses, { kind: "name", name: tmp });
      p.expect("=");
      const value = parseE(p, losses);
      losses.t1("ocaml/destructure", "record pattern lowered to temp + member lets");
      out.push({ kind: "let", name: tmp, mutable: false, init: value });
      for (const b of pat.binds) {
        scope.add(b.name);
        out.push({ kind: "let", name: b.name, mutable: true, init: b.value });
      }
    } else if (p.is("_")) {
      p.next();
      p.expect("=");
      out.push(exprStmt(parseE(p, losses), losses));
    } else {
      const name = p.ident();
      const params: Param[] = [];
      while ((atomStart(p) && !p.is("=") &&
          (p.peek().kind === "ident" || p.is("("))) || p.is("~") || p.is("?")) {
        if (p.is("~") || p.is("?")) {
          const optional = p.next().value === "?";
          losses.t1("ocaml/labeled-arg", "labeled/optional parameter bridged as positional parameter");
          if (p.is("(")) {
            p.next();
            const pname = p.ident();
            const type = p.match(":") ? parseType(p, losses) : undefined;
            let def: Expr | undefined;
            if (p.match("=")) def = parseE(p, losses);
            p.expect(")");
            params.push({ name: pname, type, default: def, optional });
          } else params.push({ name: p.ident(), optional });
        } else if (p.is("(")) {
          p.next();
          if (p.is(")")) { p.next(); continue; } // unit param
          const pname = p.ident();
          const type = p.match(":") ? parseType(p, losses) : undefined;
          p.expect(")");
          params.push({ name: pname, type });
        } else {
          const pname = p.next().value;
          if (KW.has(pname)) { p.pos--; break; }
          params.push({ name: pname });
        }
        if (p.is("=") || p.is(":")) break;
      }
      const ret = p.match(":") ? parseType(p, losses) : undefined;
      p.expect("=");
      scope.add(name);
      if (params.length || ret) {
        const inner = new Set([...scope, ...params.map((x) => x.name)]);
        const body = tailReturns(parseSeq(p, losses, inner));
        out.push({ kind: "let", name, mutable: false,
          init: { kind: "lambda", params, ret, body } });
      } else {
        // let x = ref e -> mutable; let x = fun ... -> lambda
        let mutable = false;
        if (p.is("ref") && atomStartAt(p, 1)) { p.next(); mutable = true; }
        const value = parseE(p, losses);
        out.push({ kind: "let", name, mutable, init: value });
      }
    }
    if (p.match("and")) continue; // let ... and ... (mutual)
    break;
  }
  if (!top && p.match("in") && state) state.hadIn = true;
  return out;
}
function atomStartAt(p: Parser, k: number): boolean {
  const t = p.peek(k);
  return t.kind === "num" || t.kind === "str" ||
    (t.kind === "ident" && !KW.has(t.value)) || ["(", "[", "{"].includes(t.value);
}

function exprStmt(e: Expr, losses: Losses): Stmt {
  if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "__forEach") {
    const [lambda, iter] = e.args as [Expr, Expr];
    if (lambda.kind === "lambda" && Array.isArray(lambda.body)) {
      const param = lambda.params[lambda.params.length - 1];
      if (lambda.params.length > 1)
        losses.t1("ocaml/iter-pair", "Hashtbl.iter key parameter dropped in IR forEach");
      return { kind: "forEach", name: param?.name ?? "_", iter, body: lambda.body };
    }
  }
  if (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "__assignIndex") {
    const [obj, key, value] = e.args as [Expr, Expr, Expr];
    return { kind: "assign", target: { kind: "index", object: obj, index: key }, op: "=", value };
  }
  return { kind: "expr", expr: e };
}

/** Last expr stmt of a fn body is the return value; if-branches likewise. */
function tailReturns(body: Stmt[]): Stmt[] {
  const last = body[body.length - 1];
  if (!last) return body;
  if (last.kind === "expr") {
    if (last.expr.kind === "name" && last.expr.name === "__unit")
      body[body.length - 1] = { kind: "return" };
    else body[body.length - 1] = { kind: "return", value: last.expr };
  } else if (last.kind === "if") {
    body[body.length - 1] = { ...last,
      then: tailReturns([...last.then]),
      else: last.else ? tailReturns([...last.else]) : undefined };
  }
  return body;
}

function parseBranch(p: Parser, losses: Losses, scope: Set<string>): Stmt[] {
  if (p.is("begin")) {
    p.next();
    const body = parseSeq(p, losses, scope);
    p.expect("end");
    return body;
  }
  if (p.is("let")) return parseLet(p, losses, scope, false);
  const s = parseStmt(p, losses, scope);
  return s ? [s] : [];
}

function parseStmt(p: Parser, losses: Losses, scope: Set<string>): Stmt | null {
  if (p.eof() || SEQ_END.includes(p.peek().value)) return null;
  const t = p.peek();
  if (t.value === "(" && !["fun", "function", "match"].includes(p.peek(1).value)) {
    // parenthesised sequence / let-in / try (own emit shape): (a; b), (let x = e in b)
    let depth = 0, isSeq = ["let", "try", "raise", "if", "while", "for", "begin"]
      .includes(p.peek(1).value);
    if (!isSeq) for (let k = p.pos; k < p.toks.length; k++) {
      const v = p.toks[k]!.value;
      if (v === "(" || v === "[" || v === "{") depth++;
      else if (v === ")" || v === "]" || v === "}") { depth--; if (!depth) break; }
      else if (v === ";" && depth === 1) { isSeq = true; break; }
    }
    if (isSeq) {
      p.next();
      const body = parseSeq(p, losses, scope);
      p.expect(")");
      return body.length === 1 ? body[0]!
        : { kind: "if", cond: { kind: "bool", value: true }, then: body };
    }
  }
  if (t.value === "if") {
    p.next();
    const cond = parseE(p, losses);
    p.expect("then");
    const then = parseBranch(p, losses, new Set(scope));
    let els: Stmt[] | undefined;
    if (p.match("else")) els = parseBranch(p, losses, new Set(scope));
    return { kind: "if", cond, then, else: els };
  }
  if (t.value === "while") {
    p.next();
    const cond = parseE(p, losses);
    p.expect("do");
    const body = parseSeq(p, losses, new Set(scope));
    p.expect("done");
    return { kind: "while", cond, body };
  }
  if (t.value === "for") {
    p.next();
    const name = p.ident();
    p.expect("=");
    const from = parseE(p, losses);
    const downto = p.match("downto");
    if (!downto) p.expect("to");
    const to = parseE(p, losses);
    p.expect("do");
    const body = parseSeq(p, losses, new Set([...scope, name]));
    p.expect("done");
    if (downto) {
      losses.t1("ocaml/downto", "for ... downto lowered to C-style descending loop");
      return { kind: "forC",
        init: { kind: "let", name, mutable: true, init: from },
        cond: { kind: "binary", op: ">=", left: { kind: "name", name }, right: to },
        step: { kind: "assign", target: { kind: "name", name }, op: "-=",
          value: { kind: "int", value: 1 } },
        body };
    }
    return { kind: "forRange", name, from, to, inclusive: true, body };
  }
  if (t.value === "begin") {
    p.next();
    const body = parseSeq(p, losses, scope);
    p.expect("end");
    return { kind: "if", cond: { kind: "bool", value: true }, then: body };
  }
  if (t.value === "try") {
    p.next();
    const body = parseSeq(p, losses, scope);
    p.expect("with");
    const catches: { name?: string; type?: string; body: Stmt[] }[] = [];
    let slopOnly = true;
    for (;;) {
      p.match("|");
      if (p.peek().kind !== "ident" && !p.is("_")) break;
      const exc = p.next().value;
      let catchName: string | undefined;
      if (p.is("(")) {
        p.next();
        if (p.peek().kind === "ident") catchName = p.next().value;
        let depth = 1;
        while (!p.eof() && depth > 0) {
          const v = p.next().value;
          if (v === "(") depth++; else if (v === ")") depth--;
        }
      } else if (p.peek().kind === "ident" && !SEQ_END.includes(p.peek().value)
          && p.peek().value !== "when")
        catchName = p.next().value;
      if (p.match("when")) {
        losses.t1("ocaml/try-guard", "try arm guard dropped");
        while (!p.eof() && !p.is("->")) p.next();
      }
      p.expect("->");
      const armBody = parseSeq(p, losses, new Set([...scope,
        ...(catchName ? [catchName] : [])]));
      if (!exc.startsWith("Slop_")) {
        slopOnly = false;
        catches.push({ name: catchName,
          type: exc === "_" ? undefined : exc, body: armBody });
      }
      if (!p.is("|")) break;
    }
    if (slopOnly && !catches.length)
      return { kind: "if", cond: { kind: "bool", value: true }, then: body };
    const first = catches[0];
    return { kind: "try", body, catchName: first?.name, catchType: first?.type,
      catchBody: first?.body, catches: catches.length > 1 ? catches : undefined };
  }
  if (t.value === "raise") {
    p.next();
    const name = p.peek().kind === "ident" ? p.next().value : "";
    if (name === "Slop_break") return { kind: "break" };
    if (name === "Slop_continue") return { kind: "continue" };
    let value: Expr = { kind: "name", name };
    if (name && atomStart(p) && !SEQ_END.includes(p.peek().value))
      value = { kind: "call", callee: { kind: "name", name },
        args: [parseAtom(p, losses)] };
    return { kind: "throw", value };
  }
  const first = parseE(p, losses);
  if (p.is(":=")) {
    p.next();
    const value = parseE(p, losses);
    if (first.kind === "name" && !scope.has(first.name))
      losses.t1("ocaml/assign-undeclared",
        `assignment to ${first.name} whose ref declaration is out of scope here`);
    return { kind: "assign", target: first, op: "=", value };
  }
  return exprStmt(first, losses);
}


type OPatBind = { name: string; value: Expr };
function parseOCamlPattern(p: Parser, losses: Losses, subject: Expr):
    { cond: Expr | null; binds: OPatBind[] } {
  const t = p.peek();
  if (p.match("_")) return { cond: null, binds: [] };
  if (p.match("[")) { // [] empty list / [a; b] list pattern
    if (p.match("]"))
      return { cond: { kind: "binary", op: "==",
        left: { kind: "call", callee: { kind: "name", name: "len" }, args: [subject] },
        right: { kind: "int", value: 0 } }, binds: [] };
    const binds: OPatBind[] = [];
    const conds: Expr[] = [];
    let i = 0;
    while (!p.is("]") && !p.eof()) {
      const sub = parseOCamlPattern(p, losses, { kind: "index", object: subject,
        index: { kind: "int", value: i } });
      if (sub.cond) conds.push(sub.cond);
      binds.push(...sub.binds);
      i++;
      if (!p.match(";")) break;
    }
    p.expect("]");
    return { cond: conds.length
      ? conds.reduce((a, b): Expr => ({ kind: "binary", op: "&&", left: a, right: b }))
      : null, binds };
  }
  if (p.match("{")) { // record pattern { x; y = z }
    const binds: OPatBind[] = [];
    while (!p.is("}") && !p.eof()) {
      const field = p.ident();
      if (p.match("=")) {
        const sub = parseOCamlPattern(p, losses,
          { kind: "member", object: subject, name: field });
        binds.push(...sub.binds);
      } else binds.push({ name: field,
        value: { kind: "member", object: subject, name: field } });
      if (!p.match(";")) break;
    }
    p.expect("}");
    return { cond: null, binds };
  }
  if (p.match("(")) { // tuple pattern / parenthesised
    if (p.match(")"))
      return { cond: { kind: "binary", op: "==", left: subject,
        right: { kind: "name", name: "__unit" } }, binds: [] };
    const first = parseOCamlPattern(p, losses,
      { kind: "index", object: subject, index: { kind: "int", value: 0 } });
    if (!p.match(",")) { p.expect(")"); return first; }
    const binds = [...first.binds];
    const conds: Expr[] = first.cond ? [first.cond] : [];
    let i = 1;
    for (;;) {
      const sub = parseOCamlPattern(p, losses, { kind: "index", object: subject,
        index: { kind: "int", value: i } });
      if (sub.cond) conds.push(sub.cond);
      binds.push(...sub.binds);
      i++;
      if (!p.match(",")) break;
    }
    p.expect(")");
    return { cond: conds.length
      ? conds.reduce((a, b): Expr => ({ kind: "binary", op: "&&", left: a, right: b }))
      : null, binds };
  }
  if (t.kind === "num" || t.kind === "str" || ["true", "false"].includes(t.value) ||
      (t.value === "-" && p.peek(1).kind === "num")) {
    const neg = p.match("-");
    const tok = p.next();
    const v: Expr = tok.kind === "num"
      ? { kind: tok.value.includes(".") ? "float" : "int",
          value: (neg ? -1 : 1) * Number(tok.value) }
      : tok.kind === "str" ? { kind: "string", value: tok.value }
      : { kind: "bool", value: tok.value === "true" };
    return { cond: { kind: "binary", op: "==", left: subject, right: v }, binds: [] };
  }
  if (t.kind === "ident") {
    const name = p.next().value;
    if (name === "None")
      return { cond: { kind: "binary", op: "==", left: subject,
        right: { kind: "null" } }, binds: [] };
    if (/^[A-Z]/.test(name)) {
      // constructor pattern: Some x / Circle r / Point (a, b)
      if (atomStart(p) && !p.is("->") && !p.is("when") && !p.is("|")) {
        const sub = parseOCamlPattern(p, losses, subject);
        const cond: Expr = name === "Some"
          ? { kind: "binary", op: "!=", left: subject, right: { kind: "null" } }
          : { kind: "binary", op: "is", left: subject,
              right: { kind: "name", name } };
        return { cond: sub.cond
          ? { kind: "binary", op: "&&", left: cond, right: sub.cond } : cond,
          binds: sub.binds };
      }
      return { cond: { kind: "binary", op: "==", left: subject,
        right: { kind: "name", name } }, binds: [] };
    }
    if (p.is("::")) { // head :: tail (handled by caller too)
      p.next();
      const tail = parseOCamlPattern(p, losses, { kind: "call",
        callee: { kind: "name", name: "slice" },
        args: [subject, { kind: "int", value: 1 }, { kind: "null" }] });
      const cond: Expr = { kind: "binary", op: ">",
        left: { kind: "call", callee: { kind: "name", name: "len" }, args: [subject] },
        right: { kind: "int", value: 0 } };
      return { cond: tail.cond
        ? { kind: "binary", op: "&&", left: cond, right: tail.cond } : cond,
        binds: [{ name, value: { kind: "index", object: subject,
          index: { kind: "int", value: 0 } } }, ...tail.binds] };
    }
    return { cond: null, binds: [{ name, value: subject }] };
  }
  const v = parseE(p, losses);
  return { cond: { kind: "binary", op: "==", left: subject, right: v }, binds: [] };
}

/** match arms after `with` (or function): | pat when guard -> seq ... */
function parseMatchArms(p: Parser, losses: Losses, subject: Expr,
                         scope: Set<string>): Expr {
  const arms: { cond: Expr | null; binds: OPatBind[]; body: Expr }[] = [];
  for (;;) {
    p.match("|");
    if (SEQ_END.includes(p.peek().value) && p.peek().value !== "|") break;
    if (p.eof()) break;
    const pat = parseOCamlPattern(p, losses, subject);
    let cond = pat.cond;
    if (p.match("when")) {
      let guard = parseE(p, losses);
      // guard may reference pattern binds; substitute their values
      const subst = (e: Expr): Expr => {
        if (e.kind === "name") {
          const b = pat.binds.find((x) => x.name === e.name);
          return b ? b.value : e;
        }
        const o = { ...e } as Record<string, unknown>;
        for (const k of Object.keys(o)) {
          const v = o[k];
          if (v && typeof v === "object" && "kind" in (v as object))
            o[k] = subst(v as Expr);
          else if (Array.isArray(v))
            o[k] = v.map((x) => x && typeof x === "object" && "kind" in x ? subst(x as Expr) : x);
        }
        return o as Expr;
      };
      guard = subst(guard);
      cond = cond ? { kind: "binary", op: "&&", left: cond, right: guard } : guard;
    }
    p.expect("->");
    const stmts = parseSeq(p, losses,
      new Set([...scope, ...pat.binds.map((b) => b.name)]));
    const last = stmts[stmts.length - 1];
    const body: Expr = stmts.length === 1 && last?.kind === "expr" ? last.expr
      : { kind: "call", callee: { kind: "lambda", params: [],
          body: tailReturns([...stmts]) }, args: [] };
    arms.push({ cond, binds: pat.binds, body });
    if (!p.is("|")) break;
  }
  losses.t1("ocaml/match", "match lowered to ternary chain; exhaustiveness/Match_failure not preserved");
  let out: Expr = { kind: "call", callee: { kind: "name", name: "throw" },
    args: [{ kind: "string", value: "Match_failure" }] };
  for (let i = arms.length - 1; i >= 0; i--) {
    const arm = arms[i]!;
    const body = arm.binds.length
      ? { kind: "call",
          callee: { kind: "lambda",
            params: arm.binds.map((b) => ({ name: b.name })), body: arm.body },
          args: arm.binds.map((b) => b.value) } as Expr
      : arm.body;
    out = arm.cond ? { kind: "ternary", cond: arm.cond, then: body, else: out } : body;
  }
  return out;
}

function makeParser(source: string, losses: Losses): Parser {
  const p = new Parser(ocamlToks(preprocess(source, losses), losses), "ocaml");
  p.keywords = {
    true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    None: { kind: "null" },
  };
  let someNoted = false;
  p.primaryHook = (pp) => {
    if (pp.is("(") && ["for", "while", "begin", "try", "let", "ignore"].includes(pp.peek(1).value)) {
      pp.next();
      const body = parseSeq(pp, losses, new Set());
      pp.expect(")");
      const last = body[body.length - 1];
      if (body.length === 1 && last?.kind === "expr") return last.expr;
      return { kind: "call", callee: { kind: "lambda", params: [],
        body: tailReturns([...body]) }, args: [] };
    }
    if (pp.is("[")) { // [| a; b |] array / [a; b] list literal
      pp.next();
      const bar = pp.match("|");
      const items: Expr[] = [];
      while (!pp.is("]") && !(bar && pp.is("|")) && !pp.eof()) {
        items.push(parseE(pp, losses));
        if (!pp.match(";") && !pp.match(",")) break;
      }
      if (bar) pp.expect("|");
      pp.expect("]");
      return { kind: "array", items };
    }
    if (pp.is("fun")) {
      pp.next();
      const params: Param[] = [];
      while ((atomStart(pp) && !pp.is("->")) || pp.is("~") || pp.is("?")) {
        if (pp.is("~") || pp.is("?")) {
          pp.next();
          losses.t1("ocaml/labeled-arg", "labeled/optional parameter bridged as positional parameter");
          params.push({ name: pp.ident() });
        } else if (pp.is("(")) {
          pp.next();
          if (pp.is(")")) { pp.next(); continue; }
          const pname = pp.ident();
          const type = pp.match(":") ? parseType(pp, losses) : undefined;
          pp.expect(")");
          params.push({ name: pname, type });
        } else params.push({ name: pp.next().value });
      }
      pp.expect("->");
      const body = parseSeq(pp, losses, new Set(params.map((x) => x.name)));
      const done = tailReturns(body);
      return done.length === 1 && done[0]!.kind === "return" && done[0]!.value
        ? { kind: "lambda", params, body: done[0]!.value }
        : { kind: "lambda", params, body: done };
    }
    if (pp.is("match")) {
      pp.next();
      const subject = parseE(pp, losses);
      pp.expect("with");
      return parseMatchArms(pp, losses, subject, new Set());
    }
    if (pp.is("function")) {
      pp.next();
      return { kind: "lambda", params: [{ name: "__match" }],
        body: parseMatchArms(pp, losses, { kind: "name", name: "__match" }, new Set()) };
    }
    if (pp.is("lazy")) {
      pp.next();
      losses.t1("ocaml/lazy", "lazy value lowered to eager value; deferred evaluation not preserved");
      return parseAtom(pp, losses);
    }
    if (pp.is("if")) {
      pp.next();
      const cond = parseE(pp, losses);
      pp.expect("then");
      const then = parseE(pp, losses);
      let els: Expr = { kind: "null" };
      if (pp.match("else")) els = parseE(pp, losses);
      return { kind: "ternary", cond, then, else: els };
    }
    if (pp.is("begin")) {
      pp.next();
      const body = parseSeq(pp, losses, new Set());
      pp.expect("end");
      const last = body[body.length - 1];
      if (body.length === 1 && last?.kind === "expr") return last.expr;
      losses.t1("ocaml/begin-expr", "begin/end block lowered to immediately-invoked lambda");
      return { kind: "call", callee: { kind: "lambda", params: [],
        body: tailReturns([...body]) }, args: [] };
    }
    if (pp.is("!")) {
      pp.next();
      return parseAtom(pp, losses);
    }
    if (pp.is("(")) {
      pp.next();
      if (pp.is(")")) { pp.next(); return { kind: "name", name: "__unit" }; }
      const first = parseE(pp, losses);
      if (pp.is(",")) {
        const items = [first];
        while (pp.match(",")) items.push(parseE(pp, losses));
        pp.expect(")");
        losses.t1("ocaml/tuple", "tuple lowered to an array");
        return { kind: "array", items };
      }
      if (pp.is(":")) { // (expr : type) ascription
        pp.next();
        parseType(pp, losses);
      }
      pp.expect(")");
      return first;
    }
    if (pp.is("[")) {
      if (pp.peek(1).value === "|") { // [| array |]
        pp.next(); pp.next();
        const items: Expr[] = [];
        while (!pp.is("|") && !pp.eof()) {
          items.push(parseE(pp, losses));
          if (!pp.match(";")) break;
        }
        pp.expect("|"); pp.expect("]");
        return { kind: "array", items };
      }
      pp.next(); // [ list ]
      const items: Expr[] = [];
      while (!pp.is("]") && !pp.eof()) {
        items.push(parseE(pp, losses));
        if (!pp.match(";")) break;
      }
      pp.expect("]");
      return { kind: "array", items };
    }
    if (pp.is("{")) { // record literal { x = 1; y = 2 }
      pp.next();
      const entries: { key: Expr; value: Expr }[] = [];
      while (!pp.is("}") && !pp.eof()) {
        if (pp.peek().kind === "ident" && pp.peek(1).value === "with") {
          losses.t1("ocaml/record-update", "{ r with ... } lowered to spread map with overridden fields");
          entries.push({ key: { kind: "string", value: "__spread" },
            value: { kind: "name", name: pp.next().value } });
          pp.next();
          continue;
        }
        const field = pp.ident();
        pp.expect("=");
        entries.push({ key: { kind: "string", value: field }, value: parseE(pp, losses) });
        if (!pp.match(";")) break;
      }
      pp.expect("}");
      return { kind: "map", entries };
    }
    if (pp.peek().kind === "ident" && !KW.has(pp.peek().value)) {
      // application by juxtaposition: f x y, Module.f x, print_endline "hi"
      let callee: Expr = { kind: "name", name: pp.next().value };
      while (pp.is(".") && pp.peek(1).kind === "ident") {
        pp.next();
        callee = { kind: "member", object: callee, name: pp.next().value };
      }
      if (!atomStart(pp) && !pp.is("~") && !pp.is("?")) return callee;
      // xs.(i) / xs.[i] became xs[i]: adjacent [ is indexing, not an arg
      if (pp.is("[") && pp.peek().span.start === pp.toks[pp.pos - 1]!.span.end)
        return callee;
      const args: Expr[] = [];
      while (atomStart(pp) || pp.is("~") || pp.is("?")) {
        if (pp.is("~") || pp.is("?")) {
          pp.next();
          const label = pp.ident();
          losses.t1("ocaml/labeled-arg", `labeled argument ~${label} positional-ised; label not in IR`);
          if (pp.match(":")) args.push(parseAtom(pp, losses));
          else args.push({ kind: "name", name: label }); // punning ~x
        } else args.push(parseAtom(pp, losses));
      }
      return applyCall(callee, args, losses, () => { someNoted = true; }, () => someNoted);
    }
    return null;
  };
  return p;
}

function applyCall(callee: Expr, args: Expr[], losses: Losses,
  noteSome: () => void, someNoted: () => boolean): Expr {
  const flat = callee.kind === "name" ? callee.name
    : callee.kind === "member" && callee.object.kind === "name"
      ? `${callee.object.name}.${callee.name}` : null;
  const call = (name: string, a: Expr[]): Expr =>
    ({ kind: "call", callee: { kind: "name", name }, args: a });
  switch (flat) {
    case "print_endline":
      // print_endline (string_of_int x) -> print(x), not print(str(x))
      return call("print", args.map((a) =>
        a.kind === "call" && a.callee.kind === "name" && a.callee.name === "str" &&
        a.args.length === 1 ? a.args[0]! : a));
    case "print_string":
      losses.t1("ocaml/print-newline", "print_string adds no newline; neutral print does");
      return call("print", args);
    case "print_int": case "print_float": return call("print", args);
    case "string_of_int": case "string_of_float": case "string_of_bool":
      return call("str", args);
    case "int_of_string": case "int_of_float": return call("int", args);
    case "float_of_int": case "float_of_string": return call("float", args);
    case "bool_of_string": return call("bool", args);
    case "Array.length": case "List.length": case "String.length":
    case "Hashtbl.length": return call("len", args);
    case "Some":
      if (!someNoted()) { noteSome(); losses.t1("ocaml/option", "Some x lowered to x; option wrapper dropped"); }
      return args[0] ?? { kind: "null" };
    case "ref": return args[0] ?? { kind: "null" };
    case "ignore": return args[0] ?? { kind: "null" };
    case "incr":
      return { kind: "binary", op: "+=", left: args[0]!, right: { kind: "int", value: 1 } };
    case "decr":
      return { kind: "binary", op: "-=", left: args[0]!, right: { kind: "int", value: 1 } };
    case "Array.iter": case "List.iter": case "String.iter": case "Hashtbl.iter":
      return call("__forEach", args);
    case "Hashtbl.find":
      return { kind: "index", object: args[0]!, index: args[1] ?? { kind: "null" } };
    case "Hashtbl.replace": case "Hashtbl.add":
      return call("__assignIndex", args);
    case "Array.append": case "List.append":
      losses.t1("ocaml/append", "Array/List.append lowered to +");
      return { kind: "binary", op: "+", left: args[0]!, right: args[1]! };
    case "failwith": case "invalid_arg":
      return call("die", args);
    default:
      return { kind: "call", callee, args: args.filter(
        (a) => !(a.kind === "name" && a.name === "__unit")) };
  }
}

/** Drop __unit markers, unwrap unit returns. */
function cleanup<T>(node: T): T {
  if (Array.isArray(node)) return node.map((n) => cleanup(n)) as T;
  if (node && typeof node === "object") {
    const o = { ...(node as Record<string, unknown>) };
    for (const k of Object.keys(o)) o[k] = cleanup(o[k]);
    if (o.kind === "return" && (o.value as Expr | undefined)?.kind === "name" &&
        (o.value as Extract<Expr, { kind: "name" }>).name === "__unit")
      delete o.value;
    if (o.kind === "expr" && (o.expr as Expr)?.kind === "name" &&
        (o.expr as Extract<Expr, { kind: "name" }>).name === "__unit")
      return { kind: "comment", text: "()" } as T;
    return o as T;
  }
  return node;
}

// ---- emit ----

type Kind = "int" | "float" | "bool" | "string" | "array" | "map" | "unknown";
type Env = { declared: Set<string>; refs: Set<string>; types: Map<string, Kind> };
type Ctx = {
  losses: Losses;
  structs: Map<string, { name: string; type?: Type }[]>;
  enums: Map<string, string[]>;
  variants: Set<string>;
  fnRets: Map<string, Kind>;
  noted: Set<string>;
};
const note = (ctx: Ctx, construct: string, message: string) => {
  if (!ctx.noted.has(construct)) { ctx.noted.add(construct); ctx.losses.t1(construct, message); }
};
const kindOfType = (t?: Type): Kind => {
  if (!t) return "unknown";
  switch (t.kind) {
    case "int": return "int";
    case "float": return "float";
    case "bool": return "bool";
    case "string": return "string";
    case "array": return "array";
    case "map": return "map";
    case "option": return kindOfType(t.of);
    default: return "unknown";
  }
};
function ocamlType(t: Type | undefined, ctx: Ctx): string {
  if (!t) { note(ctx, "ocaml/field-type", "untyped struct field emitted as int"); return "int"; }
  switch (t.kind) {
    case "int": return "int";
    case "float": return "float";
    case "bool": return "bool";
    case "string": return "string";
    case "void": return "unit";
    case "any": note(ctx, "ocaml/field-type", "any-typed field emitted as int"); return "int";
    case "array": return `${ocamlType(t.of, ctx)} array`;
    case "map": return `(${ocamlType(t.key, ctx)}, ${ocamlType(t.value, ctx)}) Hashtbl.t`;
    case "option": return `${ocamlType(t.of, ctx)} option`;
    case "named": return vName(t.name);
    case "fn": return "unit -> unit";
  }
}

function infer(e: Expr, env: Env, ctx: Ctx): Kind {
  switch (e.kind) {
    case "int": return "int";
    case "float": return "float";
    case "bool": return "bool";
    case "string": case "interp": return "string";
    case "array": return "array";
    case "map": return "map";
    case "name": return env.types.get(e.name) ?? "unknown";
    case "binary": {
      if (["==", "!=", "<", "<=", ">", ">=", "&&", "||"].includes(e.op)) return "bool";
      const l = infer(e.left, env, ctx), r = infer(e.right, env, ctx);
      if (e.op === "+" && (l === "string" || r === "string")) return "string";
      if (e.op === "/") return "float";
      if (l === "float" || r === "float") return "float";
      if (l === "int" && r === "int") return "int";
      return "unknown";
    }
    case "unary": return e.op === "!" ? "bool" : infer(e.expr, env, ctx);
    case "call": {
      if (e.callee.kind === "name") {
        switch (e.callee.name) {
          case "len": case "int": return "int";
          case "str": return "string";
          case "float": return "float";
          case "bool": return "bool";
          case "print": return "unknown";
          default: return ctx.fnRets.get(e.callee.name) ?? "unknown";
        }
      }
      return "unknown";
    }
    case "index": {
      const o = infer(e.object, env, ctx);
      return o === "string" ? "string" : "unknown";
    }
    default: return "unknown";
  }
}

function expr(e: Expr, env: Env, ctx: Ctx): string {
  const self = (x: Expr) => expr(x, env, ctx);
  switch (e.kind) {
    case "int": return String(e.value);
    case "float": return Number.isInteger(e.value) ? e.value.toFixed(1) : String(e.value);
    case "bool": return e.value ? "true" : "false";
    case "string": return JSON.stringify(e.value);
    case "null": return "None";
    case "name":
      if (ctx.variants.has(e.name) && !env.declared.has(e.name)) return capName(e.name);
      return env.refs.has(e.name) ? `!${vName(e.name)}` : vName(e.name);
    case "interp":
      return "(" + (e.parts.map((x) => typeof x === "string"
        ? JSON.stringify(x) : show(x, env, ctx)).filter((s) => s !== '""').join(" ^ ") || '""') + ")";
    case "array": return e.items.length ? `[|${e.items.map(self).join("; ")}|]` : "[| |]";
    case "map": {
      if (!e.entries.length) return "(Hashtbl.create 16)";
      const adds = e.entries.map(({ key, value }) =>
        `Hashtbl.add __h ${self(key)} ${self(value)}`).join("; ");
      return `(let __h = Hashtbl.create 16 in ${adds}; __h)`;
    }
    case "binary": {
      const lk = infer(e.left, env, ctx), rk = infer(e.right, env, ctx);
      const l = self(e.left), r = self(e.right);
      if (e.op === "+" && (lk === "string" || rk === "string" || isStr(e.left) || isStr(e.right)))
        return `(${show(e.left, env, ctx)} ^ ${show(e.right, env, ctx)})`;
      if (["+", "-", "*", "%"].includes(e.op)) {
        if (lk === "float" || rk === "float") {
          if (e.op === "%") return `(mod_float ${l} ${r})`;
          return `(${l} ${e.op}. ${r})`;
        }
        if (lk === "unknown" || rk === "unknown")
          note(ctx, "ocaml/arith-type",
            "arithmetic on unknown-typed operands emitted with int operators (compile error if float)");
        if (e.op === "%") return `(${l} mod ${r})`;
        return `(${l} ${e.op} ${r})`;
      }
      if (e.op === "/") {
        if (lk === "float" && rk === "float") return `(${l} /. ${r})`;
        if (lk === "float") return `(${l} /. float_of_int ${r})`;
        if (rk === "float") return `(float_of_int ${l} /. ${r})`;
        return `(float_of_int ${l} /. float_of_int ${r})`;
      }
      if (e.op === "//") {
        if (lk === "float" || rk === "float") return `(floor (${l} /. ${r}))`;
        note(ctx, "ocaml/floordiv", "// floor division lowered to OCaml / (truncates toward zero)");
        return `(${l} / ${r})`;
      }
      if (e.op === "**") {
        if (lk === "int" && rk === "int")
          return `(int_of_float (float_of_int ${l} ** float_of_int ${r}))`;
        return `(${l} ** ${r})`;
      }
      if (e.op === "??") return `(match ${l} with Some __v -> __v | None -> ${r})`;
      const op = { "==": "=", "!=": "<>" }[e.op] ?? e.op;
      // int/float comparison: convert the int side
      if (["=", "<>", "<", "<=", ">", ">="].includes(op)) {
        if (lk === "int" && rk === "float") return `(float_of_int ${l} ${op} ${r})`;
        if (lk === "float" && rk === "int") return `(${l} ${op} float_of_int ${r})`;
      }
      return `(${l} ${op} ${r})`;
    }
    case "unary":
      return e.op === "!" ? `(not ${self(e.expr)})` : `(${e.op}${self(e.expr)})`;
    case "ternary":
      return `(if ${self(e.cond)} then ${self(e.then)} else ${self(e.else)})`;
    case "call": {
      if (e.callee.kind === "name") {
        const name = e.callee.name;
        const args = e.args;
        switch (name) {
          case "print": {
            if (!args.length) return `print_endline ""`;
            return `print_endline (${args.map((a) => show(a, env, ctx)).join(' ^ " " ^ ')})`;
          }
          case "len": {
            const k = args[0] ? infer(args[0], env, ctx) : "unknown";
            const f = k === "string" ? "String.length"
              : k === "map" ? "Hashtbl.length" : "Array.length";
            if (k === "unknown")
              note(ctx, "ocaml/len-type", "len of unknown-typed value emitted as Array.length");
            return `(${f} ${args[0] ? self(args[0]) : "[||]"})`;
          }
          case "str": return show(args[0] ?? { kind: "string", value: "" }, env, ctx);
          case "throw":
            return `(raise (Failure ${args[0] ? self(args[0]) : '""'}))`;
          case "int": {
            const k = args[0] ? infer(args[0], env, ctx) : "unknown";
            const a = args[0] ? self(args[0]) : "0";
            if (k === "int") return a;
            if (k === "string") return `(int_of_string ${a})`;
            if (k === "bool") return `(if ${a} then 1 else 0)`;
            if (k === "unknown")
              note(ctx, "ocaml/int-type", "int(x) on unknown-typed x emitted as int_of_float");
            return `(int_of_float ${a})`;
          }
          case "float": {
            const k = args[0] ? infer(args[0], env, ctx) : "unknown";
            const a = args[0] ? self(args[0]) : "0";
            if (k === "float") return a;
            if (k === "string") return `(float_of_string ${a})`;
            if (k === "unknown")
              note(ctx, "ocaml/float-type", "float(x) on unknown-typed x emitted as float_of_int");
            return `(float_of_int ${a})`;
          }
          case "bool": {
            const k = args[0] ? infer(args[0], env, ctx) : "unknown";
            const a = args[0] ? self(args[0]) : "false";
            if (k === "bool") return a;
            if (k === "string") return `(${a} <> "")`;
            if (k === "float") return `(${a} <> 0.0)`;
            if (k === "unknown")
              note(ctx, "ocaml/bool-type", "bool(x) on unknown-typed x emitted as x <> 0");
            return `(${a} <> 0)`;
          }
          case "range": {
            const [a, b] = args;
            const from = a && b ? self(a) : "0";
            const to = b ? self(b) : a ? self(a) : "0";
            return `(Array.init (max 0 ((${to}) - (${from}))) (fun __i -> __i + (${from})))`;
          }
          default: {
            if (ctx.structs.has(name)) {
              const fields = ctx.structs.get(name)!;
              return `{ ${fields.map((f, idx) =>
                `${vName(f.name)} = ${args[idx] ? self(args[idx]) : "0"}`).join("; ")} }`;
            }
            return args.length
              ? `(${vName(name)} ${args.map((a) => atom(a, env, ctx)).join(" ")})`
              : `(${vName(name)} ())`;
          }
        }
      }
      if (e.callee.kind === "member") {
        const obj = e.callee.object;
        if (e.callee.name === "append" && obj.kind === "name" && env.refs.has(obj.name) &&
            e.args.length === 1)
          return `(${vName(obj.name)} := Array.append !${vName(obj.name)} [|${self(e.args[0]!)}|])`;
        ctx.losses.t2("ocaml/method-call",
          `method call .${e.callee.name}() has no OCaml equivalent in this subset`);
        return `(${self(e.callee)} ${e.args.map((a) => atom(a, env, ctx)).join(" ")})`;
      }
      return `(${self(e.callee)} ${e.args.map((a) => atom(a, env, ctx)).join(" ")})`;
    }
    case "member": {
      if (e.object.kind === "name" && ctx.enums.has(e.object.name))
        return capName(e.name);
      return `${self(e.object)}.${vName(e.name)}`;
    }
    case "index": {
      const ok = infer(e.object, env, ctx);
      if (ok === "map" || e.index.kind === "string")
        return `(Hashtbl.find ${self(e.object)} ${self(e.index)})`;
      if (ok === "string")
        return `(String.make 1 (String.get ${self(e.object)} ${self(e.index)}))`;
      return `${self(e.object)}.(${self(e.index)})`;
    }
    case "lambda": {
      const assigned = assignedNames(Array.isArray(e.body) ? e.body : []);
      const inner: Env = { declared: new Set(e.params.map((x) => x.name)),
        refs: new Set(env.refs), types: new Map(env.types) };
      for (const prm of e.params) inner.types.set(prm.name, kindOfType(prm.type));
      const params = e.params.length
        ? e.params.map((x) => x.type && kindOfType(x.type) !== "unknown"
            ? `(${vName(x.name)} : ${ocamlType(x.type, ctx)})` : vName(x.name)).join(" ")
        : "()";
      let body = Array.isArray(e.body) ? bodyExpr(e.body, inner, ctx, false)
        : self2(e.body, inner, ctx);
      for (const prm of e.params)
        if (assigned.has(prm.name)) {
          inner.refs.add(prm.name);
          body = `(let ${vName(prm.name)} = ref ${vName(prm.name)} in ${body})`;
        }
      return `(fun ${params} -> ${body})`;
    }
    case "await":
      note(ctx, "ocaml/await", "await dropped; OCaml has no async model here");
      return self(e.expr);
    case "native":
      ctx.losses.t2(`native/${e.lang}`, "native block cannot emit as OCaml");
      return `(* slop T2 native ${e.lang}: ${e.source} *)`;
  }
}
const isStr = (e: Expr) => e.kind === "string" || e.kind === "interp";
const self2 = (e: Expr, env: Env, ctx: Ctx) => expr(e, env, ctx);
function atom(e: Expr, env: Env, ctx: Ctx): string {
  const s = expr(e, env, ctx);
  return e.kind === "name" || e.kind === "int" || e.kind === "float" ||
    e.kind === "string" || e.kind === "bool" || s.startsWith("(") || s.startsWith("[|")
    ? s : `(${s})`;
}

/** Stringify by inferred kind; unknown assumes int (T1, loud if wrong). */
function show(e: Expr, env: Env, ctx: Ctx): string {
  const k = infer(e, env, ctx);
  const s = expr(e, env, ctx);
  switch (k) {
    case "string": return s;
    case "int": return `(string_of_int ${s})`;
    case "float": return `(string_of_float ${s})`;
    case "bool": return `(string_of_bool ${s})`;
    case "array": {
      const elem = e.kind === "array" && e.items[0]
        ? infer(e.items[0], env, ctx) : "unknown";
      const f = elem === "string" ? "(fun __x -> __x)"
        : elem === "float" ? "string_of_float"
        : elem === "bool" ? "string_of_bool" : "string_of_int";
      if (elem === "unknown")
        note(ctx, "ocaml/print-type", "printing array of unknown element type assumes int elements");
      return `("[" ^ String.concat ", " (List.map ${f} (Array.to_list ${s})) ^ "]")`;
    }
    case "map":
      ctx.losses.t2("ocaml/print-map", "printing a map has no OCaml equivalent in this subset");
      return s;
    default:
      note(ctx, "ocaml/print-type",
        "printing unknown-typed value emitted as string_of_int (compile error if not int)");
      return `(string_of_int ${s})`;
  }
}

/** Names that need refs: assigned, or let more than once in the body. */
function assignedNames(body: Stmt[]): Set<string> {
  const assigned = new Set<string>();
  const letCount = new Map<string, number>();
  const walk = (ss: Stmt[]) => {
    for (const s of ss) {
      if (s.kind === "assign" && s.target.kind === "name") assigned.add(s.target.name);
      if (s.kind === "let") letCount.set(s.name, (letCount.get(s.name) ?? 0) + 1);
      if (s.kind === "if") { walk(s.then); walk(s.else ?? []); }
      if (s.kind === "while" || s.kind === "forRange" || s.kind === "forEach") walk(s.body);
      if (s.kind === "forC") {
        if (s.init) walk([s.init]);
        if (s.step) walk([s.step]);
        walk(s.body);
      }
    }
  };
  walk(body);
  for (const [n, c] of letCount) if (c > 1) assigned.add(n);
  return assigned;
}

function containsOwn(ss: Stmt[], kind: "break" | "continue" | "return"): boolean {
  return ss.some((s) => s.kind === kind ||
    (s.kind === "if" && (containsOwn(s.then, kind) || containsOwn(s.else ?? [], kind))));
}

const cloneEnv = (env: Env): Env => ({
  declared: new Set(env.declared), refs: new Set(env.refs), types: new Map(env.types),
});

/** Statement sequence as an OCaml expression; tail return = value.
 *  inLoop: return is T2 there. final: value when sequence falls through. */
function bodyExpr(ss: Stmt[], env: Env, ctx: Ctx, inLoop: boolean,
  final = "()"): string {
  if (!ss.length) return final;
  const [s, ...rest] = ss as [Stmt, ...Stmt[]];
  const restExpr = (e: Env) => bodyExpr(rest, e, ctx, inLoop, final);
  switch (s.kind) {
    case "let": {
      const initKind = s.init ? infer(s.init, env, ctx) : "unknown";
      if (env.declared.has(s.name)) { // re-let -> assign to ref
        const value = s.init ? expr(s.init, env, ctx) : "0";
        env.types.set(s.name, initKind);
        return `(${vName(s.name)} := ${value}; ${restExpr(env)})`;
      }
      const needsRef = s.mutable && assignedNames(ss).has(s.name);
      const init = s.init ? expr(s.init, env, ctx)
        : (note(ctx, "ocaml/uninit", `let ${s.name} without initializer emitted as ref 0`), "0");
      const inner = cloneEnv(env);
      inner.declared.add(s.name);
      inner.types.set(s.name, s.type ? kindOfType(s.type) : initKind);
      if (needsRef || !s.init) inner.refs.add(s.name); else inner.refs.delete(s.name);
      const decl = needsRef || !s.init
        ? `let ${vName(s.name)} = ref ${atom2(init)} in`
        : `let ${vName(s.name)}${s.type && kindOfType(s.type) !== "unknown"
            ? ` : ${ocamlType(s.type, ctx)}` : ""} = ${init} in`;
      return `(${decl} ${restExpr(inner)})`;
    }
    case "assign": {
      const value = s.op === "=" ? s.value
        : { kind: "binary", op: s.op[0]!, left: s.target, right: s.value } as Expr;
      return `(${assignExpr(s.target, value, env, ctx)}; ${restExpr(env)})`;
    }
    case "return": {
      if (inLoop) {
        ctx.losses.t2("ocaml/return-in-loop",
          "return inside a loop cannot emit as OCaml in this subset");
        return `(${s.value ? `ignore ${atom(s.value, env, ctx)}` : "()"}; ${restExpr(env)})`;
      }
      if (rest.length)
        note(ctx, "ocaml/unreachable", "statements after return dropped");
      return s.value ? expr(s.value, env, ctx) : "()";
    }
    case "expr": {
      const mk = markerInfo(s.expr);
      if (mk) {
        note(ctx, `ocaml/nested-${mk.kind}`,
          `nested ${mk.kind} ${mk.name} lowered to local lets; type identity not preserved`);
        const lets: Stmt[] = mk.kind === "enum"
          ? mk.variants.map((v, i) => ({ kind: "let" as const, name: v.name,
              mutable: false, init: v.value.kind !== "null" ? v.value
                : { kind: "int" as const, value: i } }))
          : mk.methods.map((m) => ({ kind: "let" as const,
              name: `${mk.name}_${m.name}`, mutable: false,
              init: { ...m.lambda, body: Array.isArray(m.lambda.body) &&
                !m.lambda.body.length
                ? [{ kind: "throw" as const,
                    value: { kind: "string" as const, value: "not implemented" } }]
                : m.lambda.body } }));
        return bodyExpr([...lets, ...rest], cloneEnv(env), ctx, inLoop, final);
      }
      if (s.expr.kind === "lambda" && s.expr.name)
        return bodyExpr([{ kind: "let", name: s.expr.name, mutable: false,
          init: s.expr }, ...rest], cloneEnv(env), ctx, inLoop, final);
      return `(ignore ${atom(s.expr, env, ctx)}; ${restExpr(env)})`;
    }
    case "if": {
      const cond = condExpr(s.cond, env, ctx);
      const thenE = bodyExpr([...s.then, ...rest], cloneEnv(env), ctx, inLoop, final);
      const elseE = bodyExpr([...(s.else ?? []), ...rest], cloneEnv(env), ctx, inLoop, final);
      return `(if ${cond} then ${thenE} else ${elseE})`;
    }
    case "while": case "forRange": case "forEach": case "forC": {
      const loop = loopExpr(s, env, ctx);
      return `(${loop}; ${restExpr(env)})`;
    }
    case "try": {
      const clauses = s.catches?.length ? s.catches
        : s.catchBody ? [{ name: s.catchName, type: s.catchType, body: s.catchBody }] : [];
      const arm = (c: { name?: string; type?: string; body: Stmt[] }) => {
        let exc = "_";
        if (c.type && /^[A-Z]/.test(c.type)) exc = c.type;
        else if (c.type) {
          note(ctx, "ocaml/exception-type",
            `${c.type} caught as Failure (not an OCaml exception constructor)`);
          exc = "Failure";
        }
        const pat = exc === "_" ? "_"
          : c.name ? `${exc} ${vName(c.name)}` : exc;
        const inner = cloneEnv(env);
        if (c.name) { inner.declared.add(c.name); inner.refs.delete(c.name); }
        return `| ${pat} -> ${bodyExpr([...c.body, ...(s.finallyBody ?? []), ...rest], inner, ctx, inLoop, final)}`;
      };
      if (s.finallyBody)
        note(ctx, "ocaml/finally", "finally appended to try and catch paths; not run on raise/return exit");
      return `(try ${bodyExpr([...s.body, ...(s.finallyBody ?? []), ...rest], cloneEnv(env), ctx, inLoop, final)} with ${
        clauses.length ? clauses.map(arm).join(" ") : `| _ -> ${bodyExpr([...(s.finallyBody ?? []), ...rest], cloneEnv(env), ctx, inLoop, final)}`})`;
    }
    case "throw": {
      const v = s.value;
      const exc = v?.kind === "call" && v.callee.kind === "name" &&
          /^[A-Z]/.test(v.callee.name)
        ? `(raise (${v.callee.name} ${v.args[0] ? atom(v.args[0], env, ctx) : '""'}))`
        : v?.kind === "name" && /^[A-Z]/.test(v.name)
          ? `(raise ${v.name})`
          : `(raise (Failure ${v ? atom(v, env, ctx) : '""'}))`;
      return `(${exc}; ${restExpr(env)})`;
    }
    case "break": return `(raise Slop_break; ${restExpr(env)})`;
    case "continue": return `(raise Slop_continue; ${restExpr(env)})`;
    case "comment": return `((* ${s.text} *) ${restExpr(env)})`;
    case "native":
      ctx.losses.t2(`native/${s.lang}`, "native block cannot emit as OCaml");
      return `((* slop T2 native ${s.lang}: ${s.source} *) ${restExpr(env)})`;
  }
}
const atom2 = (s: string) => (s.startsWith("(") || s.startsWith("[|") ? s : `(${s})`);

function condExpr(e: Expr, env: Env, ctx: Ctx): string {
  const k = infer(e, env, ctx);
  const s = expr(e, env, ctx);
  if (k === "int") return `(${s} <> 0)`;
  if (k === "float") return `(${s} <> 0.0)`;
  if (k === "string") return `(${s} <> "")`;
  if (k === "unknown")
    note(ctx, "ocaml/cond-type", "condition of unknown type emitted as bool (compile error if not)");
  return s;
}

function assignExpr(target: Expr, value: Expr, env: Env, ctx: Ctx): string {
  const v = expr(value, env, ctx);
  if (target.kind === "name") {
    if (!env.refs.has(target.name)) env.refs.add(target.name);
    return `${vName(target.name)} := ${v}`;
  }
  if (target.kind === "index") {
    const ok = infer(target.object, env, ctx);
    if (ok === "map" || target.index.kind === "string")
      return `Hashtbl.replace ${expr(target.object, env, ctx)} ${expr(target.index, env, ctx)} ${atom(value, env, ctx)}`;
    return `${expr(target.object, env, ctx)}.(${expr(target.index, env, ctx)}) <- ${v}`;
  }
  if (target.kind === "member")
    return `${expr(target.object, env, ctx)}.${vName(target.name)} <- ${v}`;
  ctx.losses.t2("ocaml/assign-target", "assignment target has no OCaml equivalent in this subset");
  return `ignore ${atom(value, env, ctx)}`;
}

function loopExpr(s: Stmt, env: Env, ctx: Ctx): string {
  let core: string;
  let body: Stmt[] = [];
  const wrapCont = (bodyE: string) => containsOwn(body, "continue")
    ? `(try ${bodyE} with Slop_continue -> ())` : bodyE;
  if (s.kind === "while") {
    body = s.body;
    core = `while ${condExpr(s.cond, env, ctx)} do ${wrapCont(bodyExpr(body, cloneEnv(env), ctx, true))} done`;
  } else if (s.kind === "forRange") {
    body = s.body;
    const inner = cloneEnv(env);
    inner.declared.add(s.name);
    inner.refs.delete(s.name);
    inner.types.set(s.name, "int");
    const to = s.inclusive ? expr(s.to, env, ctx) : `((${expr(s.to, env, ctx)}) - 1)`;
    core = `for ${vName(s.name)} = ${expr(s.from, env, ctx)} to ${to} do ${wrapCont(bodyExpr(body, inner, ctx, true))} done`;
  } else if (s.kind === "forEach") {
    body = s.body;
    if (containsOwn(body, "return"))
      ctx.losses.t2("ocaml/return-in-loop",
        "return inside for-each cannot emit as OCaml in this subset");
    const inner = cloneEnv(env);
    inner.declared.add(s.name);
    inner.refs.delete(s.name);
    const iterKind = infer(s.iter, env, ctx);
    const bodyE = wrapCont(bodyExpr(body, inner, ctx, true));
    if (s.iter.kind === "call" && s.iter.callee.kind === "name" &&
        s.iter.callee.name === "range") {
      const [a, b] = s.iter.args;
      const from = a && b ? expr(a, env, ctx) : "0";
      const to = b ? expr(b, env, ctx) : a ? expr(a, env, ctx) : "0";
      inner.types.set(s.name, "int");
      core = `for ${vName(s.name)} = ${from} to ((${to}) - 1) do ${wrapCont(bodyExpr(body, inner, ctx, true))} done`;
    } else if (iterKind === "map") {
      core = `Hashtbl.iter (fun _ ${vName(s.name)} -> ${bodyE}) ${atom(s.iter, env, ctx)}`;
    } else if (iterKind === "string") {
      core = `String.iter (fun ${vName(s.name)} -> ${bodyE}) ${atom(s.iter, env, ctx)}`;
    } else {
      core = `Array.iter (fun ${vName(s.name)} -> ${bodyE}) ${atom(s.iter, env, ctx)}`;
    }
  } else if (s.kind === "forC" && s.init?.kind === "let" && s.init.init &&
      s.cond?.kind === "binary" && s.cond.op === ">=" &&
      s.cond.left.kind === "name" && s.cond.left.name === s.init.name &&
      s.step?.kind === "assign" && s.step.op === "-=") {
    body = s.body;
    const inner = cloneEnv(env);
    inner.declared.add(s.init.name);
    inner.refs.delete(s.init.name);
    core = `for ${vName(s.init.name)} = ${expr(s.init.init, env, ctx)} downto ` +
      `${expr(s.cond.right, env, ctx)} do ${wrapCont(bodyExpr(body, inner, ctx, true))} done`;
  } else if (s.kind === "forC") {
    body = s.body;
    const inner = cloneEnv(env);
    const init = s.init ? bodyExpr([s.init], inner, ctx, true, "()") : "()";
    const step = s.step ? [s.step] : [];
    core = `(${init}; while ${s.cond ? condExpr(s.cond, inner, ctx) : "true"} do ` +
      `${wrapCont(bodyExpr([...body, ...step], inner, ctx, true))} done)`;
  } else return "()";
  if (containsOwn(body, "break"))
    return `(try ${core} with Slop_break -> ())`;
  return core;
}

export const ocaml = definePreset({
  schema: "slop.preset/1", id: "lang/ocaml", name: "OCaml", extensions: ["ml"],
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "option", string: "bytes", async: "none", memory: "gc" },
  liftCalls: { print_endline: "print", string_of_int: "str", int_of_string: "int", float_of_int: "float" },
  emitCalls: { print: "print_endline", str: "string_of_int", int: "int_of_string", float: "float_of_int" },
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
    const processDecls = (untilEnd: boolean): void => {
    while (!p.eof()) {
      while (p.match(";;") || p.match(";")) { /* separators */ }
      if (p.eof()) break;
      if (untilEnd && p.is("end")) { p.next(); return; }
      if (p.is("module")) {
        p.next();
        if (p.match("type")) {
          losses.t2("ocaml/module-type", "module types/signatures are native-only");
          const nm = p.ident();
          if (p.match("=")) { // sig ... end
            let depth = 0;
            while (!p.eof()) {
              if (p.is("sig") || p.is("struct") || p.is("begin") || p.is("object")) depth++;
              if (p.is("end")) { depth--; p.next(); if (depth <= 0) break; continue; }
              p.next();
            }
          }
          decls.push({ kind: "native", name: nm, source: `module type ${nm}` });
          continue;
        }
        const modName = p.ident();
        // functor params (X : S) -> native
        if (p.is("(")) {
          losses.t2("ocaml/functor", "functors are native-only");
          let depth = 0;
          while (!p.eof()) {
            if (["struct", "sig", "begin", "object", "("].includes(p.peek().value)) depth++;
            if (p.is("end") || p.is(")")) { depth--; p.next(); if (depth <= 0 && !p.is("=")) break; continue; }
            p.next();
          }
          decls.push({ kind: "native", name: modName, source: `module ${modName} (functor)` });
          continue;
        }
        p.expect("=");
        if (p.match("struct")) {
          losses.t1("ocaml/module", `module ${modName} flattened into top level; namespace and name collisions not preserved`);
          processDecls(true);
        } else {
          losses.t1("ocaml/module", `module alias ${modName} dropped`);
          while (!p.eof() && !p.is(";;") && !p.is("let") && !p.is("type") &&
                 !p.is("module") && !p.is("open")) p.next();
        }
        continue;
      }
      if (p.is("class") || p.is("object") || p.is("external")) {
        const kw = p.next().value;
        losses.t2(`ocaml/${kw}`, `${kw} declarations are native-only`);
        const nm = p.peek().kind === "ident" ? p.ident() : kw;
        let depth = 0;
        while (!p.eof()) {
          if (["struct", "sig", "begin", "object", "class"].includes(p.peek().value)) depth++;
          if (p.is("end")) { depth--; p.next(); if (depth <= 0) break; continue; }
          if (depth === 0 && p.is(";;")) break;
          p.next();
        }
        decls.push({ kind: "native", name: nm, source: `${kw} ${nm}` });
        continue;
      }
      if (p.is("open")) {
        p.next();
        let mod = p.ident();
        while (p.match(".")) mod += "." + p.ident();
        decls.push({ kind: "import", source: mod });
        continue;
      }
      if (p.is("exception")) {
        p.next();
        const name = p.ident();
        if (p.match("of")) parseType(p, losses);
        if (!name.startsWith("Slop_")) {
          losses.t1("ocaml/exception", `exception ${name} lowered to string constant; raise/catch by identity not preserved`);
          decls.push({ kind: "const", name, exported: true,
            value: { kind: "string", value: name } });
        }
        continue;
      }
      if (p.is("type")) {
        p.next();
        while (p.is("any") && p.peek(1).kind === "ident" &&
               !["=", "of"].includes(p.peek(1).value)) {
          // type 'a name (type var bridged to any in preprocess)
          losses.t1("ocaml/parametric-type", "parametric type declaration lowered without type parameters");
          p.next();
          p.match(",");
        }
        while (p.is("'")) { // type 'a name = ...
          losses.t1("ocaml/parametric-type", "parametric type declaration lowered without type parameters");
          p.next(); p.ident();
          p.match(",");
        }
        if (p.match("(")) { // type ('a, 'b) name
          losses.t1("ocaml/parametric-type", "parametric type declaration lowered without type parameters");
          while (!p.is(")") && !p.eof()) p.next();
          p.expect(")");
        }
        const name = capName(p.ident());
        p.expect("=");
        if (p.is("{")) {
          p.next();
          const fields: { name: string; type?: Type }[] = [];
          while (!p.is("}") && !p.eof()) {
            p.match("mutable");
            const fname = p.ident();
            p.expect(":");
            fields.push({ name: fname, type: parseType(p, losses) });
            if (!p.match(";")) break;
          }
          p.expect("}");
          decls.push({ kind: "struct", name, fields, exported: true });
        } else if (p.peek().kind === "ident" && /^[A-Z]/.test(p.peek().value)) {
          const variants: string[] = [];
          for (;;) {
            p.match("|");
            variants.push(p.ident());
            if (p.match("of")) {
              losses.t1("ocaml/variant-payload", "variant constructor payload type dropped; enum case kept");
              parseType(p, losses);
              while (p.match("*")) parseType(p, losses);
            }
            if (!p.is("|")) break;
          }
          decls.push({ kind: "enum", name, variants, exported: true });
        } else {
          const type = parseType(p, losses);
          decls.push({ kind: "alias", name, type });
        }
        scope.add(name);
        continue;
      }
      if (p.is("let")) {
        const stmts = parseLet(p, losses, scope, true);
        for (const s of stmts) {
          if (s.kind === "let" && s.init?.kind === "lambda" && Array.isArray(s.init.body))
            decls.push({ kind: "fn", name: s.name, params: s.init.params,
              ret: s.init.ret, body: s.init.body, exported: true });
          else if (s.kind === "let" && /^[A-Z_]+$/.test(s.name) && s.init)
            decls.push({ kind: "const", name: s.name, value: s.init, exported: true });
          else pushMain(s);
        }
        continue;
      }
      const before = p.pos;
      const s = parseStmt(p, losses, scope);
      if (s) pushMain(s);
      if (p.pos === before)
        throw new Error(`ocaml: unexpected "${p.peek().value}" line ${p.peek().span.line}`);
    }
    };
    processDecls(false);
    return { module: cleanup<Module>({ decls }), losses };
  },
  emit(module) {
    const losses = new Losses();
    const ctx: Ctx = {
      losses,
      structs: new Map(module.decls.filter((d) => d.kind === "struct")
        .map((d) => [(d as Extract<Decl, { kind: "struct" }>).name,
          (d as Extract<Decl, { kind: "struct" }>).fields])),
      enums: new Map(module.decls.filter((d) => d.kind === "enum")
        .map((d) => [(d as Extract<Decl, { kind: "enum" }>).name,
          (d as Extract<Decl, { kind: "enum" }>).variants])),
      variants: new Set(module.decls.filter((d) => d.kind === "enum")
        .flatMap((d) => (d as Extract<Decl, { kind: "enum" }>).variants)),
      fnRets: new Map(module.decls.filter((d) => d.kind === "fn")
        .map((d) => [(d as Extract<Decl, { kind: "fn" }>).name,
          kindOfType((d as Extract<Decl, { kind: "fn" }>).ret)])),
      noted: new Set(),
    };
    const out: string[] = [];
    const src = JSON.stringify(module);
    if (src.includes('"break"')) out.push("exception Slop_break");
    if (src.includes('"continue"')) out.push("exception Slop_continue");

    // topo-sort fn decls by call dependencies (OCaml is define-before-use)
    const fns = module.decls.filter((d) => d.kind === "fn" && d.name !== "_main") as
      Extract<Decl, { kind: "fn" }>[];
    const fnNames = new Set(fns.map((f) => f.name));
    const ordered: typeof fns = [];
    const visiting = new Set<string>();
    const visit = (f: (typeof fns)[number]) => {
      if (ordered.includes(f)) return;
      if (visiting.has(f.name)) {
        note(ctx, "ocaml/mutual-recursion",
          "mutually recursive functions emitted in source order with let rec (needs `and` grouping)");
        return;
      }
      visiting.add(f.name);
      const calls = JSON.stringify(f.body).match(/"kind":"call","callee":\{"kind":"name","name":"([^"]+)"/g) ?? [];
      for (const c of calls) {
        const dep = /"name":"([^"]+)"/.exec(c)?.[1];
        if (dep && dep !== f.name && fnNames.has(dep))
          visit(fns.find((x) => x.name === dep)!);
      }
      visiting.delete(f.name);
      ordered.push(f);
    };
    fns.forEach(visit);

    const globalEnv: Env = { declared: new Set(), refs: new Set(), types: new Map() };
    let fnIdx = 0;
    for (const d of module.decls) {
      switch (d.kind) {
        case "import": {
          const mod = d.source.split(/[./]/).filter(Boolean)
            .map((x) => capName(x.replace(/[^A-Za-z0-9_]/g, "_"))).join(".");
          if (d.names?.length)
            note(ctx, "ocaml/import-names", `named imports from ${d.source} lowered to open ${mod}`);
          out.push(`open ${mod}`);
          break;
        }
        case "fn": {
          if (d.name === "_main") {
            // top-level sequence: lets stay top-level, rest as let () = ...
            const assigned = assignedNames(d.body);
            for (const s of d.body) {
              if (s.kind === "let" && !globalEnv.declared.has(s.name)) {
                const needsRef = s.mutable && assigned.has(s.name);
                const init = s.init ? expr(s.init, globalEnv, ctx) : "0";
                globalEnv.declared.add(s.name);
                globalEnv.types.set(s.name, s.type ? kindOfType(s.type)
                  : s.init ? infer(s.init, globalEnv, ctx) : "unknown");
                if (needsRef || !s.init) globalEnv.refs.add(s.name);
                out.push(needsRef || !s.init
                  ? `let ${vName(s.name)} = ref ${atom2(init)}`
                  : `let ${vName(s.name)} = ${init}`);
              } else {
                out.push(`let () = ${bodyExpr([s], globalEnv, ctx, false)}`);
              }
            }
            break;
          }
          const f = ordered[fnIdx++]!;
          if (f.async) note(ctx, "ocaml/async", "async fn emitted as plain function");
          const env: Env = { declared: new Set(f.params.map((x) => x.name)),
            refs: new Set(globalEnv.refs), types: new Map(globalEnv.types) };
          for (const prm of f.params) env.types.set(prm.name, kindOfType(prm.type));
          const assigned = assignedNames(f.body);
          let body = bodyExpr(f.body, env, ctx, false);
          for (const prm of f.params)
            if (assigned.has(prm.name)) {
              env.refs.add(prm.name);
              body = `(let ${vName(prm.name)} = ref ${vName(prm.name)} in ${body})`;
            }
          const params = f.params.length
            ? f.params.map((x) => {
                const def = x.default;
                const base = x.type && kindOfType(x.type) !== "unknown"
                  ? `(${vName(x.name)} : ${ocamlType(x.type, ctx)})` : vName(x.name);
                if (def)
                  note(ctx, "ocaml/default-arg",
                    "parameter defaults have no plain OCaml equivalent; emitted without default");
                return base;
              }).join(" ")
            : "()";
          const ret = f.ret && kindOfType(f.ret) !== "unknown"
            ? ` : ${ocamlType(f.ret, ctx)}` : "";
          out.push(`let rec ${vName(f.name)} ${params}${ret} =\n${indent(body)}`);
          break;
        }
        case "struct":
          out.push(`type ${vName(d.name)} = {\n` +
            indent(d.fields.map((f) =>
              `mutable ${vName(f.name)} : ${ocamlType(f.type, ctx)};`).join("\n")) +
            "\n}");
          break;
        case "enum":
          out.push(`type ${vName(d.name)} = ${d.variants.map(capName).join(" | ")}`);
          break;
        case "const":
          globalEnv.declared.add(d.name);
          globalEnv.types.set(d.name, infer(d.value, globalEnv, ctx));
          out.push(`let ${vName(d.name)} = ${expr(d.value, globalEnv, ctx)}`);
          break;
        case "alias":
          out.push(`type ${vName(d.name)} = ${ocamlType(d.type, ctx)}`);
          break;
        case "comment": out.push(`(* ${d.text} *)`); break;
        case "native":
          losses.t2(`native/${d.lang}`, "native block cannot emit as OCaml");
          out.push(`(* slop T2 native ${d.lang}: ${d.source} *)`);
          break;
      }
    }
    return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
  },
});

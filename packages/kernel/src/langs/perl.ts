import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt} from "../ir";
import { Losses } from "../loss";
import { lex, Parser, type Tok } from "../parse";
import { definePreset } from "../preset";
import { indent, renameCalls, splitKwargs } from "../emit";
import { markerInfo } from "./megacook-shared";

// Perl preset. $x/@xs/%m sigils -> plain IR names (array/hash values are
// arrayrefs/hashrefs in IR terms), sub + my (...) = @_ -> fn, print/say ->
// neutral print (emit adds the newline Python-style; a bare Perl print
// without trailing "\n" is T1), . concat -> + (emit restores . for string
// operands), eq/ne -> ==/!= (emit restores eq/ne for string operands),
// scalar(@xs)/length -> len, qw(...) -> string array.
// Truthiness: undef/0/""/"0" falsy; schema "c-like" is closest ("0" delta).
// goto, eval-string, tie: T2. Regex/bless/heredoc/references: T1.

const BARE_CALLS = ["print", "say", "die", "warn", "push", "pop", "shift",
  "unshift", "chomp", "return", "last", "next"];
const BUILTINS = new Set(["abs", "sqrt", "exp", "log", "sin", "cos", "atan2",
  "rand", "srand", "join", "split", "keys", "values", "exists", "delete",
  "substr", "index", "rindex", "sprintf", "printf", "uc", "lc", "ucfirst",
  "lcfirst", "reverse", "sort", "grep", "map", "defined", "ref", "time",
  "localtime", "gmtime", "sleep", "exit", "open", "close", "readline",
  "die", "warn", "push", "pop", "shift", "unshift", "splice", "chomp",
  "chop", "wantarray", "caller", "bless"]);

/** Strip # comments (string-aware); rewrite "...$x..." interpolation to
 *  backtick templates the shared lexer understands; qw(a b) -> ["a","b"]. */
function preprocess(src: string, losses: Losses): string {
  // heredoc: <<EOF / <<~EOF / <<'EOF' ... EOF -> quoted string in place
  src = src.replace(/<<(~)?(['"]?)([A-Za-z_]\w*)\2([^\n]*)\n([\s\S]*?)\n([ \t]*)\3(?=\n|;|$)/g,
    (_m, squiggly: string, q: string, _tag: string, rest: string,
     body: string, indentStr: string) => {
      losses.t1("perl/heredoc", "heredoc lowered to quoted string");
      let lines = body.split("\n");
      if (squiggly) {
        const indents = lines.filter((l) => l.trim())
          .map((l) => l.match(/^[ \t]*/)![0].length);
        const cut = indents.length ? Math.min(...indents) : 0;
        lines = lines.map((l) => l.slice(cut));
      } else if (indentStr)
        lines = lines.map((l) => l.startsWith(indentStr) ? l.slice(indentStr.length) : l);
      const text = lines.join("\n") + "\n";
      const lit = q === "'"
        ? text.split("$").map((part) => JSON.stringify(part)).join(' . "$" . ')
        : '"' + text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
            .replace(/\n/g, "\\n") + '"';
      return lit + rest;
    });
  let out = "", i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "'") { // single-quoted: literal, only \\ and \' escapes
      let j = i + 1, val = "";
      while (j < src.length && src[j] !== "'") {
        if (src[j] === "\\" && (src[j + 1] === "'" || src[j + 1] === "\\")) { val += src[j + 1]; j += 2; }
        else val += src[j++];
      }
      out += JSON.stringify(val); i = j + 1; continue;
    }
    if (c === '"') {
      let j = i + 1, body = "", interp = false;
      while (j < src.length && src[j] !== '"') {
        if (src[j] === "\\") { body += src.slice(j, j + 2); j += 2; continue; }
        if (src[j] === "$" && src[j + 1] === "{") {
          const end = src.indexOf("}", j + 2);
          if (end > 0) { body += "${" + src.slice(j + 2, end).replace(/^\$/, "") + "}"; interp = true; j = end + 1; continue; }
        }
        if (src[j] === "$" && /[A-Za-z_]/.test(src[j + 1] ?? "")) {
          let k = j + 1;
          while (k < src.length && /[A-Za-z0-9_]/.test(src[k]!)) k++;
          body += "${" + src.slice(j + 1, k) + "}"; interp = true; j = k; continue;
        }
        if (src[j] === "@" && src[j + 1] === "{" && src[j + 2] === "[") {
          const end = src.indexOf("]}", j + 3);
          if (end > 0) { body += "${" + src.slice(j + 3, end).replace(/\$([A-Za-z_]\w*)/g, "$1") + "}"; interp = true; j = end + 2; continue; }
        }
        body += src[j++];
      }
      out += interp ? "`" + body.replace(/`/g, "\\`") + "`" : '"' + body + '"';
      i = j + 1; continue;
    }
    if (c === "#") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "\\" && "$@%&".includes(src[i + 1] ?? "")) {
      losses.t1("perl/reference", "explicit reference lowered to the referenced value; aliasing not preserved");
      i++; continue;
    }
    {
      const rest = src.slice(i);
      const prevCh = i > 0 ? src[i - 1]! : " ";
      const m = /^(s|tr|y|m|qr)\//.exec(rest);
      if (m && !/[A-Za-z0-9_$]/.test(prevCh)) {
        const kind = m[1]!;
        let j = i + kind.length + 1;
        const readPart = (): string | null => {
          let part = "";
          while (j < src.length && src[j] !== "/") {
            if (src[j] === "\n") return null;
            if (src[j] === "\\" && j + 1 < src.length) { part += src.slice(j, j + 2); j += 2; continue; }
            part += src[j++];
          }
          if (j >= src.length) return null;
          j++;
          return part;
        };
        const first = readPart();
        const second = first !== null && ["s", "tr", "y"].includes(kind) ? readPart() : "";
        if (first !== null && second !== null) {
          let flags = "";
          while (j < src.length && /[a-z]/.test(src[j]!)) flags += src[j++];
          losses.t1("perl/regex", "regex match/substitute lowered to regexMatch/replace; capture variables and regex flavour not preserved");
          out += ["s", "tr", "y"].includes(kind)
            ? `__subst(${JSON.stringify(first)}, ${JSON.stringify(second)}, ${JSON.stringify(flags)})`
            : `__regex(${JSON.stringify(first)}, ${JSON.stringify(flags)})`;
          i = j;
          continue;
        }
      }
    }
    if (c === "$" && /[A-Za-z_]/.test(src[i + 1] ?? "")) { i++; continue; } // $name -> name
    if (c === "$" && src[i + 1] === "@") { out += "__error"; i += 2; continue; } // $@ error var
    if (src.startsWith("qw", i) && !/[A-Za-z0-9_]/.test(src[i - 1] ?? " ") &&
        "([{</|!#".includes(src[i + 2] ?? "")) {
      const open = src[i + 2]!;
      const close = { "(": ")", "[": "]", "{": "}", "<": ">" }[open] ?? open;
      const end = src.indexOf(close, i + 3);
      if (end > 0) {
        const words = src.slice(i + 3, end).trim().split(/\s+/).filter(Boolean);
        out += "[" + words.map((w) => JSON.stringify(w)).join(", ") + "]";
        i = end + 1; continue;
      }
    }
    out += c; i++;
  }
  if (/\b(tie|tied)\b/.test(out)) losses.t2("perl/tie", "tie object system is native-only");
  if (/\bgoto\b/.test(out)) losses.t2("perl/goto", "goto is native-only");
  if (/\beval\s*[(\"]/.test(out)) losses.t2("perl/eval", "eval string/expr is native-only; eval {} is try");
  if (/\b__(?:DATA|END)__\b/.test(out)) losses.t2("perl/data", "__DATA__/__END__ sections are native-only");
  return out;
}

/** Token rewrites: sigils, -> deref, . concat, eq/ne, // defined-or, .. range. */
function perlToks(src: string, losses: Losses): Tok[] {
  const raw = lex(src);
  const out: Tok[] = [];
  let concatNoted = false, rangeNoted = false;
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i]!, n = raw[i + 1];
    // $#xs -> len(xs) - 1 handled in primaryHook via marker token
    if (t.value === "$" && n?.value === "#") { out.push({ ...t, value: "$#" }); i++; continue; }
    // sigil + name -> name (but $_/@_ keep as _ / args marker)
    if ((t.value === "$" || t.value === "@" || t.value === "%") && n?.kind === "ident" &&
        n.span.start === t.span.end) {
      out.push({ ...n, value: n.value === "_" && t.value === "@" ? "__args" : n.value });
      i++; continue;
    }
    if (t.value === "$" && n?.value === "_") { out.push({ ...t, kind: "ident", value: "_" }); i++; continue; }
    if (t.value === "->" && (n?.value === "[" || n?.value === "{" || n?.value === "(")) continue; // $xs->[0] / $f->(x)
    if (t.value === "->") { out.push({ ...t, value: "." }); continue; } // method call
    if (t.value === "." && n?.value === "=") { out.push({ ...t, value: "+=" }); i++; continue; }
    if (t.value === ".") { // concat (member access is -> in Perl)
      if (!concatNoted) {
        concatNoted = true;
        losses.t1("perl/concat", ". concat lowered to +; string coercion of operands not preserved");
      }
      out.push({ ...t, value: "+" }); continue;
    }
    if (t.value === "..") { out.push({ ...t, value: ".." }); continue; }
    if (t.kind === "ident") {
      const map: Record<string, string> = {
        eq: "==", ne: "!=", lt: "<", gt: ">", le: "<=", ge: ">=",
        and: "&&", or: "||", not: "!",
      };
      if (t.value === "x" && out.length &&
          (["str", "num", "ident"].includes(out[out.length - 1]!.kind) ||
           [")", "]"].includes(out[out.length - 1]!.value)) &&
          (n?.kind === "num" || n?.value === "(") &&
          !["my", "our", "return", "if", "while", "print", "say"].includes(out[out.length - 1]!.value)) {
        losses.t1("perl/repeat", "x repetition operator lowered to *; string/list repetition semantics not preserved");
        out.push({ ...t, value: "*" }); continue;
      }
      if (map[t.value] && out.length && !["(", ",", "=", "==", "!=", "&&", "||", "return", "if", "while", "elsif", "unless", "until"].includes(out[out.length - 1]!.value)) {
        if (["lt", "gt", "le", "ge"].includes(t.value))
          losses.t1("perl/string-cmp", `${t.value} string comparison lowered to numeric ${map[t.value]}`);
        out.push({ ...t, kind: "punct", value: map[t.value]! }); continue;
      }
    }
    if (t.value === "//") { out.push({ ...t, value: "??" }); continue; } // defined-or
    if ((t.value === "=" || t.value === "!") && n?.value === "~" &&
        n.span.start === t.span.end) {
      out.push({ ...t, value: t.value === "=" ? "=~" : "!~",
        span: { ...t.span, end: n.span.end } }); i++; continue;
    }
    out.push(t);
  }
  void rangeNoted;
  return out;
}

const sameLine = (p: Parser, t: Tok) =>
  t.span.line === p.toks[Math.max(0, p.pos - 1)]!.span.line;

/** Expression plus Perl tails: a .. b range, bareword => pairs handled by caller. */
function parseE(p: Parser, losses: Losses): Expr {
  let e = p.parseExpr();
  if (p.is("=") && ["name", "member", "index"].includes(e.kind)) {
    p.next();
    e = { kind: "binary", op: "=", left: e, right: parseE(p, losses) };
  }
  if (p.is("=~") || p.is("!~")) {
    const neg = p.next().value === "!~";
    const rhs = p.parseExpr();
    losses.t1("perl/regex", "regex match/substitute lowered to regexMatch/replace; capture variables and regex flavour not preserved");
    if (rhs.kind === "call" && rhs.callee.kind === "name" &&
        rhs.callee.name === "__subst") {
      const [oldPat, newPat, flags] = rhs.args;
      const replaced: Expr = { kind: "call",
        callee: { kind: "member", object: e, name: "replace" },
        args: [oldPat!, newPat!] };
      return flags?.kind === "string" && flags.value.includes("r") ? replaced
        : { kind: "binary", op: "=~s", left: e, right: replaced };
    }
    if ((rhs.kind === "call" && rhs.callee.kind === "name" &&
         rhs.callee.name === "__regex") ||
        (rhs.kind === "new" && rhs.callee.kind === "name" &&
         rhs.callee.name === "RegExp")) {
      const m: Expr = { kind: "call", callee: { kind: "name", name: "regexMatch" },
        args: [e, rhs.args[0]!] };
      return neg ? { kind: "unary", op: "!", expr: m } : m;
    }
    const m: Expr = { kind: "call", callee: { kind: "name", name: "regexMatch" },
      args: [e, rhs] };
    return neg ? { kind: "unary", op: "!", expr: m } : m;
  }
  if (p.is("..")) {
    p.next();
    const to = p.parseExpr();
    losses.t1("perl/range", ".. range lowered to range(from, to + 1)");
    e = { kind: "call", callee: { kind: "name", name: "range" },
      args: [e, { kind: "binary", op: "+", left: to, right: { kind: "int", value: 1 } }] };
  }
  return e;
}

/** Argument list without parens (print "hi", $x;) — stops at ; } or block kw. */
function parseBareArgs(p: Parser, losses: Losses): Expr[] {
  const args: Expr[] = [];
  if (p.is(";") || p.is("}") || p.eof()) return args;
  // filehandle: print STDERR "..." — drop handle, note it
  if (p.peek().kind === "ident" && ["STDOUT", "STDERR"].includes(p.peek().value)) {
    if (p.peek().value === "STDERR")
      losses.t1("perl/filehandle", "print to STDERR lowered to plain print");
    p.next();
  }
  args.push(parseE(p, losses));
  while (p.match(",")) args.push(parseE(p, losses));
  return args;
}

function parseCallArgs(p: Parser, losses: Losses): Expr[] {
  p.expect("(");
  const args: Expr[] = [];
  if (!p.is(")")) {
    do { args.push(parseE(p, losses)); } while (p.match(","));
  }
  p.expect(")");
  return args;
}

/** (a, b) list / (k => v) hash / single parenthesised expr. */
function parseList(p: Parser, losses: Losses): Expr {
  p.expect("(");
  if (p.is(")")) { p.next(); return { kind: "array", items: [] }; }
  const first = parseE(p, losses);
  if (p.is("=>")) {
    const entries: { key: Expr; value: Expr }[] = [];
    let key = first;
    for (;;) {
      p.expect("=>");
      entries.push({ key: key.kind === "name" ? { kind: "string", value: key.name } : key,
        value: parseE(p, losses) });
      if (!p.match(",")) break;
      if (p.is(")")) break;
      key = parseE(p, losses);
      if (!p.is("=>")) { losses.t1("perl/list", "mixed list lowered to map entries"); break; }
    }
    p.expect(")");
    return { kind: "map", entries };
  }
  if (!p.is(",")) { p.expect(")"); return first; }
  const items = [first];
  while (p.match(",")) {
    if (p.is(")")) break;
    items.push(parseE(p, losses));
  }
  p.expect(")");
  return { kind: "array", items };
}

function parseBlock(p: Parser, losses: Losses, scope: Set<string>): Stmt[] {
  p.expect("{");
  const body: Stmt[] = [];
  while (!p.is("}") && !p.eof()) {
    p.skipSemis();
    if (p.is("}")) break;
    const before = p.pos;
    const s = parseStmt(p, losses, scope);
    if (s) body.push(s);
    if (p.pos === before)
      throw new Error(`perl: unexpected "${p.peek().value}" line ${p.peek().span.line}`);
  }
  p.expect("}");
  return body;
}

/** Statement modifier: stmt if/unless/while/until cond; (postfix). */
function modifier(p: Parser, losses: Losses, s: Stmt): Stmt {
  const kw = p.peek().value;
  if (!["if", "unless", "while", "until"].includes(kw) || !sameLine(p, p.peek())) return s;
  p.next();
  const cond = parseE(p, losses);
  if (kw === "if") return { kind: "if", cond, then: [s] };
  if (kw === "unless") return { kind: "if", cond: { kind: "unary", op: "!", expr: cond }, then: [s] };
  if (kw === "while") return { kind: "while", cond, body: [s] };
  return { kind: "while", cond: { kind: "unary", op: "!", expr: cond }, body: [s] };
}

function parseSubBody(p: Parser, losses: Losses, name?: string):
  { params: Param[]; body: Stmt[] } {
  let params: Param[] = [];
  if (p.is("(")) { // signature sub f ($a, $b = 1) { }
    p.next();
    while (!p.is(")") && !p.eof()) {
      let variadic = false;
      if (p.is("@") || p.is("%")) {
        p.next(); variadic = true;
        losses.t1("perl/slurpy", "slurpy signature parameter bridged as variadic parameter");
      }
      params.push({ name: p.ident(), variadic: variadic || undefined });
      if (p.match("=")) params[params.length - 1]!.default = parseE(p, losses);
      if (!p.match(",")) break;
    }
    p.expect(")");
  }
  const scope = new Set(params.map((x) => x.name));
  const raw = parseBlock(p, losses, scope);
  const body: Stmt[] = [];
  for (const s of raw) {
    // my ($a, $b) = @_;  -> params (encoded as multi-let of __args)
    if (s.kind === "let" && s.name === "__params") {
      const names = (s.init as unknown as { names: string[] }).names;
      if (!params.length) params = names.map((n) => ({ name: n }));
      continue;
    }
    body.push(s);
  }
  void name;
  return { params, body };
}

function parseStmt(p: Parser, losses: Losses, scope: Set<string>): Stmt | null {
  p.skipSemis();
  if (p.eof() || p.is("}")) return null;
  const t = p.peek();

  if (t.value === "eval" && p.peek(1).value === "{") {
    p.next();
    const body = parseBlock(p, losses, new Set(scope));
    p.match(";");
    let catchName: string | undefined, catchBody: Stmt[] | undefined;
    let finallyBody: Stmt[] | undefined;
    if (p.is("if")) {
      let isCatch = false;
      for (let k = p.pos; k < Math.min(p.pos + 16, p.toks.length); k++) {
        if (p.toks[k]!.value === "{") break;
        if (p.toks[k]!.value === "__error") { isCatch = true; break; }
      }
      if (isCatch) {
        const ifStmt = parseStmt(p, losses, scope) as Extract<Stmt, { kind: "if" }>;
        catchBody = [...ifStmt.then];
        const first = catchBody[0];
        if (first?.kind === "let" && first.init?.kind === "name" &&
            first.init.name === "__error") {
          catchName = first.name; catchBody.shift();
        }
      }
    }
    if (p.is("{")) finallyBody = parseBlock(p, losses, new Set(scope));
    return { kind: "try", body, catchName, catchBody, finallyBody };
  }
  if (t.value === "{") { // bare block
    const body = parseBlock(p, losses, new Set(scope));
    return { kind: "if", cond: { kind: "bool", value: true }, then: body };
  }
  if (t.value === "if" || t.value === "unless") {
    p.next(); p.expect("(");
    const cond = parseE(p, losses); p.expect(")");
    const then = parseBlock(p, losses, new Set(scope));
    let els: Stmt[] | undefined;
    if (p.is("elsif")) {
      p.toks[p.pos] = { ...p.peek(), value: "if" };
      els = [parseStmt(p, losses, scope)!];
    } else if (p.match("else")) els = parseBlock(p, losses, new Set(scope));
    const c = t.value === "unless" ? { kind: "unary", op: "!", expr: cond } as Expr : cond;
    return { kind: "if", cond: c, then, else: els };
  }
  if (t.value === "while" || t.value === "until") {
    p.next(); p.expect("(");
    let cond: Expr;
    if (["my", "our", "local"].includes(p.peek().value)) {
      p.next();
      const vname = p.ident();
      scope.add(vname);
      p.expect("=");
      const init = parseE(p, losses);
      losses.t1("perl/while-decl", "while (my $x = ...) lowered to assignment tested against undef");
      cond = { kind: "binary", op: "!=",
        left: { kind: "binary", op: "=", left: { kind: "name", name: vname }, right: init },
        right: { kind: "null" } };
    } else {
      cond = parseE(p, losses);
      if (p.is("=") && cond.kind === "name") {
        p.next();
        cond = { kind: "binary", op: "!=",
          left: { kind: "binary", op: "=", left: cond, right: parseE(p, losses) },
          right: { kind: "null" } };
      }
    }
    p.expect(")");
    const body = parseBlock(p, losses, new Set(scope));
    const c = t.value === "until" ? { kind: "unary", op: "!", expr: cond } as Expr : cond;
    return { kind: "while", cond: c, body };
  }
  if (t.value === "for" || t.value === "foreach") {
    p.next();
    const isMy = p.match("my") || p.match("our") || p.match("local");
    void isMy;
    if (p.is("(")) {
      // could be C-style for (init; cond; step) or foreach (list) with $_
      const save = p.pos;
      p.next();
      // lookahead for ';' at depth 1 before ')'
      let depth = 1, cStyle = false;
      for (let k = p.pos; k < p.toks.length; k++) {
        const v = p.toks[k]!.value;
        if (v === "(") depth++;
        if (v === ")") { depth--; if (!depth) break; }
        if (v === ";" && depth === 1) { cStyle = true; break; }
      }
      if (cStyle) {
        const init = p.is(";") ? undefined : parseStmt(p, losses, scope) ?? undefined;
        p.skipSemis();
        const cond = p.is(";") ? undefined : parseE(p, losses);
        p.expect(";");
        const step = p.is(")") ? undefined : parseStmt(p, losses, scope) ?? undefined;
        p.expect(")");
        const body = parseBlock(p, losses, new Set(scope));
        return { kind: "forC", init, cond, step, body };
      }
      p.pos = save;
      const iter = parseList(p, losses);
      const body = parseBlock(p, losses, new Set([...scope, "_"]));
      losses.t1("perl/topic", "foreach without variable uses $_, lowered to _");
      return { kind: "forEach", name: "_", iter, body };
    }
    const name = p.ident();
    scope.add(name);
    p.expect("(");
    // range form: 1..10 or $a..$b
    const first = parseE(p, losses);
    p.expect(")");
    const body = parseBlock(p, losses, new Set([...scope, name]));
    if (first.kind === "call" && first.callee.kind === "name" && first.callee.name === "range" &&
        first.args[1]?.kind === "binary" && first.args[1].op === "+")
      return { kind: "forRange", name, from: first.args[0]!, to: first.args[1].left, inclusive: true, body };
    return { kind: "forEach", name, iter: first, body };
  }
  if (t.value === "return") {
    p.next();
    if (p.is(";") || p.is("}") || p.eof() || !sameLine(p, p.peek()))
      return modifier(p, losses, { kind: "return" });
    const values = p.is("(") ? [parseList(p, losses)] : parseBareArgs(p, losses);
    const value = values.length > 1 ? { kind: "array", items: values } as Expr : values[0];
    if (values.length > 1)
      losses.t1("perl/multi-return", "list return lowered to an array");
    return modifier(p, losses, { kind: "return", value });
  }
  if (t.value === "last") { p.next(); if (p.peek().kind === "ident") { losses.t1("perl/label", "labelled last/next lowered to plain break/continue; outer-loop target not in IR"); p.next(); } return modifier(p, losses, { kind: "break" }); }
  if (t.value === "next") { p.next(); if (p.peek().kind === "ident") { losses.t1("perl/label", "labelled last/next lowered to plain break/continue; outer-loop target not in IR"); p.next(); } return modifier(p, losses, { kind: "continue" }); }
  if (t.value === "redo") { p.next(); losses.t2("perl/redo", "redo is native-only"); return { kind: "comment", text: "slop T2 perl/redo" }; }

  if (["my", "our", "local", "state"].includes(t.value)) {
    const kw = p.next().value;
    if (kw === "state") losses.t1("perl/state", "state variable lowered to lexical let; persistence across calls not preserved");
    if (kw === "local") losses.t1("perl/local", "local (dynamic scope) lowered to lexical let");
    if (p.is("(")) { // my ($a, $b) = ...;
      p.next();
      const names: string[] = [];
      while (!p.is(")") && !p.eof()) { names.push(p.ident()); if (!p.match(",")) break; }
      p.expect(")");
      let value: Expr | undefined;
      if (p.match("=")) value = p.is("(") ? parseList(p, losses) : parseE(p, losses);
      names.forEach((n) => scope.add(n));
      if (value?.kind === "name" && value.name === "__args")
        return { kind: "let", name: "__params", mutable: false,
          init: { names } as unknown as Expr };
      if (value?.kind === "array" && value.items.length === names.length)
        return { kind: "if", cond: { kind: "bool", value: true },
          then: names.map((n, idx) => ({ kind: "let", name: n, mutable: true, init: value.items[idx] })) };
      losses.t1("perl/multi-assign", "list assignment lowered to sequential lets from one value");
      return { kind: "if", cond: { kind: "bool", value: true },
        then: names.map((n) => ({ kind: "let", name: n, mutable: true, init: value })) };
    }
    const name = p.ident();
    scope.add(name);
    let init: Expr | undefined;
    if (p.match("=")) init = p.is("(") ? parseList(p, losses) : parseE(p, losses);
    return modifier(p, losses, { kind: "let", name, mutable: true, init });
  }

  if (t.value === "sub") { // nested sub -> let lambda
    p.next();
    const name = p.peek().kind === "ident" ? p.next().value : undefined;
    const { params, body } = parseSubBody(p, losses, name);
    const lambda: Expr = { kind: "lambda", params, body };
    if (name) { scope.add(name); return { kind: "let", name, mutable: false, init: lambda }; }
    return { kind: "expr", expr: lambda };
  }

  // bare calls: print/say/die/push/... without parens
  if (t.kind === "ident" && BARE_CALLS.includes(t.value) && p.peek(1).value !== "(" &&
      p.peek(1).value !== "=" && p.peek().span.line === p.peek(1).span.line) {
    const name = p.next().value;
    const args = parseBareArgs(p, losses);
    return modifier(p, losses, bareCall(name, args, losses));
  }

  if (t.kind === "ident" && p.peek(1).value === ":" && p.peek(2).value !== ":") {
    const label = p.ident();
    p.expect(":");
    losses.t2("perl/label", `label ${label}: is native-only (goto target)`);
    return { kind: "comment", text: `slop: label ${label}` };
  }
  if (t.value === "package") {
    p.next();
    let mod = p.ident();
    while (p.match("::")) mod += "::" + p.ident();
    p.match(";");
    losses.t1("perl/package", `package ${mod} dropped; module namespace not modelled`);
    return { kind: "comment", text: `slop: package ${mod}` };
  }
  // expression / assignment
  const first = p.is("(") ? parseList(p, losses) : parseE(p, losses);
  if (first.kind === "binary" && ["=", "+=", "-=", "*=", "/="].includes(first.op))
    return modifier(p, losses, { kind: "assign", target: first.left, op: first.op, value: first.right });
  if (first.kind === "binary" && first.op === "=~s")
    return modifier(p, losses, { kind: "assign", target: first.left, op: "=", value: first.right });
  if (first.kind === "call" && first.callee.kind === "name" &&
      first.callee.name === "__subst") {
    // bare s/old/new/ applies to $_
    const [oldPat, newPat] = first.args;
    losses.t1("perl/regex", "bare substitution on $_ lowered to replace assignment");
    return modifier(p, losses, { kind: "assign",
      target: { kind: "name", name: "_" }, op: "=",
      value: { kind: "call",
        callee: { kind: "member", object: { kind: "name", name: "_" }, name: "replace" },
        args: [oldPat!, newPat!] } });
  }
  if (["=", "+=", "-=", "*=", "/=", "%=", "**="].includes(p.peek().value)) {
    const op = p.next().value;
    const value = p.is("(") ? parseList(p, losses) : parseE(p, losses);
    if (first.kind === "array") { // ($a, $b) = (1, 2)
      const items = value.kind === "array" ? value.items : [value];
      losses.t1("perl/multi-assign", "list assignment lowered to sequential assignments");
      return { kind: "if", cond: { kind: "bool", value: true },
        then: first.items.map((target, idx) => ({
          kind: "assign", target, op: "=", value: items[idx] ?? { kind: "null" } as Expr })) };
    }
    if (op === "=" && first.kind === "name" && !scope.has(first.name)) {
      scope.add(first.name);
      losses.t1("perl/global", `assignment to undeclared $${first.name} lowered to let`);
      return modifier(p, losses, { kind: "let", name: first.name, mutable: true, init: value });
    }
    return modifier(p, losses, { kind: "assign", target: first, op, value });
  }
  if (first.kind === "call" && first.callee.kind === "name" && first.callee.name === "die")
    return modifier(p, losses, { kind: "throw", value: first.args[0] });
  return modifier(p, losses, { kind: "expr", expr: first });
}

/** Strip one trailing "\n" from a print argument (string/interp/concat). */
function stripNewline(e: Expr): Expr | null {
  if (e.kind === "string" && e.value.endsWith("\n")) {
    const t = e.value.slice(0, -1);
    return t ? { kind: "string", value: t } : null;
  }
  if (e.kind === "interp") {
    const parts = [...e.parts];
    const last = parts[parts.length - 1];
    if (typeof last === "string" && last.endsWith("\n")) {
      const t = last.slice(0, -1);
      if (t) parts[parts.length - 1] = t; else parts.pop();
      return parts.length ? { kind: "interp", parts } : null;
    }
  }
  if (e.kind === "binary" && e.op === "+") {
    const r = stripNewline(e.right);
    if (r !== e.right) return r ? { ...e, right: r } : e.left;
  }
  return e;
}

function bareCall(name: string, args: Expr[], losses: Losses): Stmt {
  if (name === "die") return { kind: "throw", value: args[0] };
  if (name === "print" || name === "say") {
    let a = args;
    if (name === "print" && a.length) {
      const stripped = stripNewline(a[a.length - 1]!);
      if (stripped !== a[a.length - 1])
        a = stripped ? [...a.slice(0, -1), stripped] : a.slice(0, -1);
      else losses.t1("perl/print-newline", "Perl print adds no newline; neutral print does");
    }
    return { kind: "expr", expr: { kind: "call", callee: { kind: "name", name: "print" }, args: a } };
  }
  return { kind: "expr", expr: { kind: "call", callee: { kind: "name", name }, args } };
}

function makeParser(source: string, losses: Losses): Parser {
  const p = new Parser(perlToks(preprocess(source, losses), losses), "perl");
  p.keywords = { undef: { kind: "null" } };
  p.primaryHook = (pp) => {
    if (pp.is("$#")) {
      pp.next();
      const name = pp.ident();
      return { kind: "binary", op: "-",
        left: { kind: "call", callee: { kind: "name", name: "len" }, args: [{ kind: "name", name }] },
        right: { kind: "int", value: 1 } };
    }
    if (pp.is("sub")) {
      pp.next();
      if (pp.peek().kind === "ident") pp.next();
      const { params, body } = parseSubBody(pp, losses);
      return { kind: "lambda", params, body };
    }
    if (pp.is("bless")) {
      pp.next();
      const obj = parseE(pp, losses);
      if (pp.match(",")) parseE(pp, losses); // class name dropped
      losses.t1("perl/bless", "bless lowered to plain hashref; class/method dispatch not in IR");
      return obj;
    }
    if (pp.is("<") && pp.peek(1).kind === "ident" && pp.peek(2).value === ">") {
      pp.next();
      const handle = pp.ident();
      pp.expect(">");
      losses.t1("perl/diamond", `<${handle}> lowered to readline(${handle})`);
      return { kind: "call", callee: { kind: "name", name: "readline" },
        args: [{ kind: "name", name: handle }] };
    }
    if (pp.is("<") && pp.peek(1).value === ">") {
      pp.next(); pp.next();
      losses.t1("perl/diamond", "<> lowered to readline()");
      return { kind: "call", callee: { kind: "name", name: "readline" }, args: [] };
    }
    if (pp.is("{")) { // hashref { k => v } (block context handled by stmt parser)
      pp.next();
      const entries: { key: Expr; value: Expr }[] = [];
      while (!pp.is("}") && !pp.eof()) {
        let key = parseE(pp, losses);
        if (key.kind === "name") key = { kind: "string", value: key.name }; // bareword key
        pp.expect("=>");
        entries.push({ key, value: parseE(pp, losses) });
        if (!pp.match(",")) break;
      }
      pp.expect("}");
      return { kind: "map", entries };
    }
    if (pp.is("(")) return parseList(pp, losses);
    if (pp.peek().kind === "ident" && pp.peek(1).value === "{" &&
        !BARE_CALLS.includes(pp.peek().value)) {
      // $m{key} / $m->{key} hash access (bareword key -> string)
      const name = pp.next().value;
      pp.next();
      let key = parseE(pp, losses);
      if (key.kind === "name") key = { kind: "string", value: key.name };
      pp.expect("}");
      return { kind: "index", object: { kind: "name", name }, index: key };
    }
    if (pp.peek().kind === "ident" && pp.peek(1).value === "(" &&
        ["print", "say"].includes(pp.peek().value)) {
      const name = pp.next().value;
      const args = parseCallArgs(pp, losses);
      const s = bareCall(name, args, losses);
      return (s as Extract<Stmt, { kind: "expr" }>).expr;
    }
    return null;
  };
  return p;
}

// ---- emit ----

type Ctx = { losses: Losses; fns: Set<string>; declared: Set<string>;
  classes: Set<string>; strVars: Set<string>; mapVars?: Set<string>;
  numArrVars?: Set<string>; fnRets: Map<string, string | undefined>;
  inFn: boolean; trySeq: { n: number };
  inTry?: { ret: string; has: string } };
/** String-shaped expr, recursively: ("hello" . "-") + $name is concat,
 *  not numeric addition (the nested case used to emit + and yield 0). */
const isStr = (e: Expr, ctx?: Ctx): boolean =>
  e.kind === "string" || e.kind === "interp" ||
  (e.kind === "binary" && e.op === "+" && (isStr(e.left, ctx) || isStr(e.right, ctx))) ||
  (e.kind === "name" && !!ctx?.strVars.has(e.name)) ||
  (e.kind === "call" && e.callee.kind === "name" &&
    (e.callee.name === "str" || ctx?.fnRets.get(e.callee.name) === "string"));
/** Known all-numeric array (literal, or var last bound to one): sorted()
 *  on it is a plain numeric sort, no per-element cmp/<=> dispatch. */
const isNumArr = (e: Expr | undefined, ctx: Ctx): boolean =>
  !!e && (e.kind === "array"
    ? e.items.every((x) => x.kind === "int" || x.kind === "float" ||
        (x.kind === "unary" && x.op === "-" &&
          (x.expr.kind === "int" || x.expr.kind === "float")))
    : e.kind === "name" && !!ctx.numArrVars?.has(e.name));
/** Bool-shaped expr: canonical print is true/false, never Perl 1/"" . */
const isBool = (e: Expr): boolean =>
  e.kind === "bool" ||
  (e.kind === "binary" && ["==", "!=", "<", "<=", ">", ">=", "&&", "||", "in"].includes(e.op)) ||
  (e.kind === "unary" && e.op === "!") ||
  (e.kind === "call" && e.callee.kind === "name" && e.callee.name === "bool");

function expr(e: Expr, ctx: Ctx): string {
  const self = (x: Expr) => expr(x, ctx);
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "bool": return e.value ? "1" : "0";
    case "string": return JSON.stringify(e.value);
    case "null": return "undef";
    case "name": return ctx.fns.has(e.name) ? `\\&${e.name}` : `$${e.name}`;
    case "interp":
      return "(" + (e.parts.map((x) => typeof x === "string"
        ? JSON.stringify(x)
        : isBool(x) ? `((${self(x)}) ? "true" : "false")` : `(${self(x)})`)
        .filter((s) => s !== '""').join(" . ") || '""') + ")";
    case "array": return `[${e.items.map(self).join(", ")}]`;
    case "map":
      return `{${e.entries.map(({ key, value }) => `${self(key)} => ${self(value)}`).join(", ")}}`;
    case "ternary": return `((${self(e.cond)}) ? (${self(e.then)}) : (${self(e.else)}))`;
    case "binary": {
      if (e.op === "+" && (isStr(e.left, ctx) || isStr(e.right, ctx)))
        return `(${self(e.left)} . ${self(e.right)})`;
      if ((e.op === "==" || e.op === "!=") && (isStr(e.left, ctx) || isStr(e.right, ctx)))
        return `(${self(e.left)} ${e.op === "==" ? "eq" : "ne"} ${self(e.right)})`;
      if (e.op === "//") {
        ctx.losses.t1("perl/floordiv", "// floor division lowered to int(a / b) (truncates toward zero)");
        return `int((${self(e.left)}) / (${self(e.right)}))`;
      }
      if (e.op === "in" || e.op === "not in") {
        // membership: hash key / array element / substring by ref type
        const l = self(e.left), r = self(e.right);
        const c = `(ref(${r}) eq "HASH" ? exists ${r}->{${l}} : ` +
          `ref(${r}) eq "ARRAY" ? (grep { $_ eq ${l} } @{${r}}) : ` +
          `index(${r}, ${l}) >= 0)`;
        return e.op === "in" ? c : `(!${c})`;
      }
      if (e.op === ">>>") return `((((${self(e.left)} % 4294967296) + 4294967296) % 4294967296) >> (${self(e.right)} % 32))`;
      if (e.op === "post++" || e.op === "post--") return `${self(e.left)}${e.op.slice(4)}`;
      if (e.op === "pre++" || e.op === "pre--") return `${e.op.slice(3)}${self(e.left)}`;
      const op = e.op === "??" ? "//" : e.op === "mod" ? "%" : e.op === ":=" ? "=" : e.op;
      return `(${self(e.left)} ${op} ${self(e.right)})`;
    }
    case "unary": return e.op === "!" ? `(!${self(e.expr)})` : `${e.op}${self(e.expr)}`;
    case "call": {
      const args = e.args.map(self);
      if (e.callee.kind === "name") {
        switch (e.callee.name) {
          case "print": {
            const shown = e.args.map((a, i) => isBool(a) ? `((${args[i]}) ? "true" : "false")` : args[i]);
            return shown.length
              ? `print(join(" ", ${shown.join(", ")}), "\\n")`
              : `print("\\n")`;
          }
          case "len": {
            const a = e.args[0];
            if (a?.kind === "map") return `scalar(keys %{${args[0]}})`;
            if (a?.kind === "name" && ctx.mapVars?.has(a.name))
              return `scalar(keys %$${a.name})`;
            if (a?.kind === "name" && !ctx.strVars.has(a.name))
              return `scalar(@$${a.name})`;
            if (isStr(a, ctx)) return `length(${args[0]})`;
            return `scalar(@{${args[0] ?? "[]"}})`;
          }
          case "str": return e.args[0] && isBool(e.args[0])
            ? `((${args[0]}) ? "true" : "false")` : `("" . (${args[0] ?? '""'}))`;
          case "int": return `int(${args[0] ?? "0"})`;
          case "float": return `(0 + (${args[0] ?? "0"}))`;
          case "bool": return `((${args[0] ?? "undef"}) ? 1 : 0)`;
          case "regexMatch": {
            const pat = e.args[1]?.kind === "string" ? e.args[1].value : null;
            return pat !== null
              ? `(${args[0]} =~ /${pat.replace(/\//g, "\\/")}/)`
              : `(${args[0]} =~ ${args[1]})`;
          }
          case "__at": return `${args[0]}->[${args[1]}]`;
          case "__get": return `${args[0]}->{${args[1]}}`;
          case "__has": return `exists ${args[0]}->{${args[1]}}`;
          case "__repeat": {
            const a = e.args[0];
            if (a?.kind === "array")
              return `[((${a.items.map(self).join(", ")}) x ${args[1]})]`;
            if (isStr(a, ctx)) return `(${args[0]} x ${args[1]})`;
            ctx.losses.t1("perl/repeat",
              "sequence repetition emitted as x; non-string receivers differ");
            return `(${args[0]} x ${args[1]})`;
          }
          case "sorted": {
            if (ctx.fns.has("sorted")) return `sorted(${args.join(", ")})`;
            const { pos, kw } = splitKwargs(e.args);
            const src = pos[0];
            const list = !src ? "()"
              : src.kind === "string" || isStr(src, ctx)
                ? `split(//, ${self(src)})` : `@{${self(src)}}`;
            const numRe = "/^-?\\d+(\\.\\d+)?([eE][-+]?\\d+)?$/";
            const cmpOf = (x: string, y: string) =>
              `((${x} =~ ${numRe} && ${y} =~ ${numRe}) ? (${x} <=> ${y}) : (${x} cmp ${y}))`;
            const key = kw.get("key");
            const rev = kw.get("reverse");
            // Known-numeric, no key: real reverse sort (reverse of the
            // ascending numeric sort), not a negated hybrid comparator.
            const numeric = !(key && key.kind !== "null") && isNumArr(src, ctx);
            const sortWith = (neg: boolean) => key && key.kind !== "null"
              ? `do { my $__k = ${key.kind === "name" && key.name === "len"
                  ? "sub { ref($_[0]) eq \"ARRAY\" ? scalar(@{$_[0]}) : length($_[0]) }"
                  : self(key)}; ` +
                `[sort { ${neg ? "-" : ""}${cmpOf("$__k->($a)", "$__k->($b)")} } ${list}] }`
              : numeric ? `[sort { $a <=> $b } ${list}]`
              : `[sort { ${neg ? "-" : ""}${cmpOf("$a", "$b")} } ${list}]`;
            if (!rev || (rev.kind === "bool" && !rev.value)) return sortWith(false);
            if (rev.kind === "bool" && rev.value)
              return numeric ? `[reverse @{${sortWith(false)}}]` : sortWith(true);
            return numeric
              ? `((${self(rev)}) ? [reverse @{${sortWith(false)}}] : ${sortWith(false)})`
              : `((${self(rev)}) ? ${sortWith(true)} : ${sortWith(false)})`;
          }
          case "any": case "all": {
            if (ctx.fns.has(e.callee.name)) return `${e.callee.name}(${args.join(", ")})`;
            ctx.losses.t1(`perl/${e.callee.name}`,
              `${e.callee.name}() truthiness is Perl's (\"0\" is falsy)`);
            const list = e.args[0]?.kind === "string" || isStr(e.args[0], ctx)
              ? `split(//, ${args[0]})` : `@{${args[0] ?? "[]"}}`;
            return e.callee.name === "any"
              ? `((grep { $_ } ${list}) ? 1 : 0)`
              : `((grep { !$_ } ${list}) ? 0 : 1)`;
          }
          case "divmod":
            return `do { my $__a = ${args[0]}; my $__b = ${args[1]}; ` +
              `my $__r = $__a % $__b; [($__a - $__r) / $__b, $__r] }`;
          case "isinstance":
            ctx.losses.t2("perl/isinstance",
              "isinstance() type test has no exact Perl form in this subset");
            return "0";
          case "__append": return `[@{${args[0]}}, ${args.slice(1).join(", ")}]`;
          case "__arrayOf": return `[(${args[1]}) x ${args[0]}]`;
          case "__chars": return `[split //, ${args[0]}]`;
          case "__truncDiv": return `int((${args[0]}) / (${args[1]}))`;
          case "range": {
            const [a, b] = e.args;
            if (a && b) return `[(${self(a)}) .. ((${self(b)}) - 1)]`;
            return `[0 .. ((${args[0] ?? "0"}) - 1)]`;
          }
          default:
            if (ctx.classes.has(e.callee.name))
              return `${e.callee.name}->new(${args.join(", ")})`;
            if (ctx.fns.has(e.callee.name) || BUILTINS.has(e.callee.name))
              return `${e.callee.name}(${args.join(", ")})`;
            return `$${e.callee.name}->(${args.join(", ")})`;
        }
      }
      if (e.callee.kind === "member" && e.callee.name === "sortNumeric")
        return `do { my $__a = ${self(e.callee.object)}; @$__a = sort { $a <=> $b } @$__a; undef }`;
      if (e.callee.kind === "member" && e.callee.name === "appendVoid")
        return `do { push @{${self(e.callee.object)}}, ${args.join(", ")}; undef }`;
      if (e.callee.kind === "member" && (e.callee.name === "replace" || e.callee.name === "replaceAll") &&
          e.args[0]?.kind === "string" && e.args[1]?.kind === "string") {
        const oldPat = e.args[0].value.replace(/\//g, "\\/");
        const newPat = e.args[1].value.replace(/\//g, "\\/");
        return `(${self(e.callee.object)} =~ s/${oldPat}/${newPat}/gr)`;
      }
      if (e.callee.kind === "member") {
        const obj = self(e.callee.object), m = e.callee.name;
        switch (m) {
          case "join": return `join(${args[0] ?? '","'}, @{${obj}})`;
          case "split": {
            const sep = e.args[0];
            const pat = !sep ? '" "'
              : sep.kind === "string"
                ? `/\Q${sep.value.replace(/\//g, "\\/")}\E/` : args[0];
            const lim = e.args[1] && !(e.args[1].kind === "unary")
              ? `, (${args[1]}) + 1` : "";
            return `[split(${pat}, ${obj}${lim})]`;
          }
          case "keys": return `[keys %{${obj}}]`;
          case "values": return `[values %{${obj}}]`;
          case "getOrDefault":
            return args[1] !== undefined
              ? `(exists ${obj}->{${args[0]}} ? ${obj}->{${args[0]}} : ${args[1]})`
              : `${obj}->{${args[0]}}`;
          case "upper": case "toUpperCase": return `uc(${obj})`;
          case "lower": case "toLowerCase": return `lc(${obj})`;
          case "trim": return `(${obj} =~ s/^\\s+|\\s+$//gr)`;
          case "startsWith": return `(index(${obj}, ${args[0]}) == 0)`;
          case "endsWith":
            return `(substr(${obj}, length(${obj}) - length(${args[0]})) eq ${args[0]})`;
          case "contains": case "includes":
            return `(ref(${obj}) eq "ARRAY" ? (grep { $_ eq ${args[0]} } @{${obj}}) ` +
              `: index(${obj}, ${args[0]}) >= 0)`;
          case "indexOf": return `index(${obj}, ${args[0]})`;
        }
        return `${obj}->${m}(${args.join(", ")})`;
      }
      return `${self(e.callee)}->(${args.join(", ")})`;
    }
    case "member": return `${self(e.object)}->{${JSON.stringify(e.name)}}`;
    case "index": {
      const idx = e.index;
      return idx.kind === "string"
        ? `${self(e.object)}->{${JSON.stringify(idx.value)}}`
        : `${self(e.object)}->[${self(idx)}]`;
    }
    case "lambda": {
      const params = e.params.map((x) => x.name);
      const inner: Ctx = { ...ctx, declared: new Set(params), inFn: true, inTry: undefined };
      const head = params.length ? `my (${params.map((n) => "$" + n).join(", ")}) = @_;\n` : "";
      return Array.isArray(e.body)
        ? `sub {\n${indent(head + stmts(e.body, inner))}\n}`
        : `sub {\n${indent(head + `return ${expr(e.body, inner)};`)}\n}`;
    }
    case "new": {
      const name = e.callee.kind === "name" ? e.callee.name : self(e.callee);
      return `${name}->new(${e.args.map(self).join(", ")})`;
    }
    case "await":
      ctx.losses.t1("perl/await", "await dropped; Perl has no async model here");
      return self(e.expr);
    case "native":
      ctx.losses.t2(`native/${e.lang}`, "native block cannot emit as Perl");
      return `# slop T2 native ${e.lang}: ${e.source}`;
  }
}

function stmt(s: Stmt, ctx: Ctx): string {
  const self = (x: Expr) => expr(x, ctx);
  switch (s.kind) {
    case "let": {
      if (s.type?.kind === "string" || (s.init && isStr(s.init, ctx)))
        ctx.strVars.add(s.name);
      if (s.type?.kind === "map" || s.init?.kind === "map")
        (ctx.mapVars ??= new Set()).add(s.name);
      if (s.init && isNumArr(s.init, ctx))
        (ctx.numArrVars ??= new Set()).add(s.name);
      else if (s.init) ctx.numArrVars?.delete(s.name);
      if (ctx.declared.has(s.name)) // re-let (Python reassignment) -> assign
        return `$${s.name} = ${s.init ? self(s.init) : "undef"};`;
      ctx.declared.add(s.name);
      return `my $${s.name}${s.init ? ` = ${self(s.init)}` : ""};`;
    }
    case "assign": {
      if (s.op === "=" && s.target.kind === "name") {
        if (isNumArr(s.value, ctx)) (ctx.numArrVars ??= new Set()).add(s.target.name);
        else ctx.numArrVars?.delete(s.target.name);
      }
      const op = s.op === "+=" && (isStr(s.value, ctx) ||
        (s.target.kind === "name" && ctx.strVars.has(s.target.name))) ? ".=" : s.op;
      return `${self(s.target)} ${op} ${self(s.value)};`;
    }
    case "return":
      // return inside eval{} only exits the eval, not the sub: capture
      // the value and die with a sentinel the try wrapper recognises
      if (ctx.inTry && ctx.inFn)
        return `$${ctx.inTry.ret} = ${s.value ? self(s.value) : "undef"}; ` +
          `$${ctx.inTry.has} = 1; die "__SLOP_RETURN__\\n";`;
      return `return${s.value ? " " + self(s.value) : ""};`;
    case "expr": {
      const mk = markerInfo(s.expr);
      if (mk) {
        ctx.losses.t1(`perl/nested-${mk.kind}`,
          `nested ${mk.kind} ${mk.name} lowered to package/hashref`);
        if (mk.kind === "enum")
          return `my $${mk.name} = {${mk.variants.map((v) =>
            `${JSON.stringify(v.name)} => ${v.value.kind !== "null" ? self(v.value) : JSON.stringify(v.name.toLowerCase())}`).join(", ")}};`;
        const subs = mk.methods.map((m) => {
          const inner: Ctx = { ...ctx, declared: new Set(["this", ...m.lambda.params.map((x) => x.name)]),
            inFn: true, inTry: undefined };
          const body = Array.isArray(m.lambda.body) ? m.lambda.body
            : [{ kind: "return", value: m.lambda.body } as Stmt];
          const head = m.static ? "" :
            `my (${["$this", ...m.lambda.params.map((x) => "$" + x.name)].join(", ")}) = @_;\n`;
          const stub = mk.kind === "interface" && !body.length
            ? `die "not implemented";` : stmts(body, inner);
          return `sub ${m.name} {\n${indent(head + stub)}\n}`;
        });
        return `package ${mk.name};\n${subs.join("\n\n")}\npackage main;`;
      }
      if (s.expr.kind === "lambda" && s.expr.name) {
        const inner: Ctx = { ...ctx, declared: new Set(s.expr.params.map((x) => x.name)),
          inFn: true, inTry: undefined };
        const body = Array.isArray(s.expr.body) ? s.expr.body
          : [{ kind: "return", value: s.expr.body } as Stmt];
        const head = s.expr.params.length
          ? `my (${s.expr.params.map((x) => "$" + x.name).join(", ")}) = @_;\n` : "";
        return `sub ${s.expr.name} {\n${indent(head + stmts(body, inner))}\n}`;
      }
      return `${self(s.expr)};`;
    }
    case "if": {
      let out = `if (${self(s.cond)}) {\n${indent(stmts(s.then, blockCtx(ctx)))}\n}`;
      if (s.else?.length === 1 && s.else[0]!.kind === "if") {
        const inner = s.else[0] as Extract<Stmt, { kind: "if" }>;
        out += ` elsif (${self(inner.cond)}) {\n${indent(stmts(inner.then, blockCtx(ctx)))}\n}`;
        let els = inner.else;
        while (els?.length === 1 && els[0]!.kind === "if") {
          const n = els[0] as Extract<Stmt, { kind: "if" }>;
          out += ` elsif (${self(n.cond)}) {\n${indent(stmts(n.then, blockCtx(ctx)))}\n}`;
          els = n.else;
        }
        if (els) out += ` else {\n${indent(stmts(els, blockCtx(ctx)))}\n}`;
      } else if (s.else) out += ` else {\n${indent(stmts(s.else, blockCtx(ctx)))}\n}`;
      return out;
    }
    case "while":
      return `while (${self(s.cond)}) {\n${indent(stmts(s.body, blockCtx(ctx)))}\n}`;
    case "forRange": {
      const inner = blockCtx(ctx); inner.declared.add(s.name);
      return `for (my $${s.name} = ${self(s.from)}; $${s.name} ${s.inclusive ? "<=" : "<"} ${self(s.to)}; $${s.name}++) {\n${indent(stmts(s.body, inner))}\n}`;
    }
    case "forEach": {
      const inner = blockCtx(ctx); inner.declared.add(s.name);
      const iter = s.iter.kind === "name" ? `@$${s.iter.name}`
        : s.iter.kind === "call" && s.iter.callee.kind === "name" && s.iter.callee.name === "range"
          ? expr(s.iter, ctx).slice(1, -1)
          : `@{${self(s.iter)}}`;
      return `for my $${s.name} (${iter}) {\n${indent(stmts(s.body, inner))}\n}`;
    }
    case "forC": {
      const inner = blockCtx(ctx);
      const init = s.init ? stmt(s.init, inner).replace(/;$/, "") : "";
      const step = s.step ? stmt(s.step, inner).replace(/;$/, "") : "";
      return `for (${init}; ${s.cond ? self(s.cond) : "1"}; ${step}) {\n${indent(stmts(s.body, inner))}\n}`;
    }
    case "try": {
      const n = ctx.trySeq.n++;
      const ret = `__slop_ret_${n}`, has = `__slop_has_ret_${n}`;
      const inner = blockCtx(ctx);
      inner.inTry = ctx.inFn ? { ret, has } : undefined;
      let out = `my $${ret}; my $${has} = 0;\n` +
        `eval {\n${indent(stmts(s.body, inner))}\n};`;
      if (s.catches && s.catches.length > 1)
        ctx.losses.t1("perl/try-catches", "multiple catch clauses: only first emitted (eval/$@ has no typed dispatch)");
      if (s.catchBody)
        out += `\nif ($@ && !$${has}) {\n${indent(`my $${s.catchName ?? "e"} = $@;\n${stmts(s.catchBody, blockCtx(ctx))}`)}\n}`;
      if (s.finallyBody) out += `\n{\n${indent(stmts(s.finallyBody, blockCtx(ctx)))}\n}`;
      if (ctx.inFn) out += `\nif ($${has}) { return $${ret}; }`;
      return out;
    }
    case "throw": return `die ${s.value ? self(s.value) : '"error"'};`;
    case "break": return "last;";
    case "continue": return "next;";
    case "comment": return `# ${s.text}`;
    case "native":
      ctx.losses.t2(`native/${s.lang}`, "native block cannot emit as Perl");
      return `# slop T2 native ${s.lang}: ${s.source}`;
  }
}
const blockCtx = (ctx: Ctx): Ctx => ({ ...ctx, declared: new Set(ctx.declared) });
const stmts = (ss: Stmt[], ctx: Ctx) => ss.map((s) => stmt(s, ctx)).join("\n");

export const perl = definePreset({
  schema: "slop.preset/1", id: "lang/perl", name: "Perl", extensions: ["pl", "pm"],
  semantics: { intOverflow: "float53", division: "float", truthiness: "c-like", null: "null", string: "bytes", async: "none", memory: "rc" },
  liftCalls: { print: "print", say: "print", length: "len", scalar: "len" },
  emitCalls: { print: "print", len: "scalar" },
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
      if (p.is("use") || p.is("require")) {
        const kw = p.next().value;
        let mod = p.ident();
        while (p.is("::")) { p.next(); mod += "::" + p.ident(); }
        // skip import list / version / qw(...) until ;
        let depth = 0;
        while (!p.eof() && !(p.is(";") && depth === 0)) {
          if (p.is("(") || p.is("[")) depth++;
          if (p.is(")") || p.is("]")) depth--;
          p.next();
        }
        p.match(";");
        if (["strict", "warnings", "feature", "utf8", "constant"].includes(mod) && kw === "use") {
          if (mod === "constant") losses.t2("perl/constant", "use constant is native-only in this subset");
          continue; // pragmas: no IR decl
        }
        decls.push({ kind: "import", source: mod });
        continue;
      }
      if (p.is("package")) {
        p.next();
        let mod = p.ident();
        while (p.is("::")) { p.next(); mod += "::" + p.ident(); }
        p.match(";");
        losses.t1("perl/package", `package ${mod} dropped; module namespace not modelled`);
        continue;
      }
      if (p.is("sub") && p.peek(1).kind === "ident") {
        p.next();
        const name = p.next().value;
        const { params, body } = parseSubBody(p, losses, name);
        decls.push({ kind: "fn", name, params, body, exported: true });
        scope.add(name);
        continue;
      }
      if (p.is("1") && p.peek(1).value === ";") { p.next(); p.next(); continue; } // pm trailer
      const before = p.pos;
      const s = parseStmt(p, losses, scope);
      if (s) pushMain(s);
      if (p.pos === before)
        throw new Error(`perl: unexpected "${p.peek().value}" line ${p.peek().span.line}`);
    }
    const module = renameCalls<Module>({ decls },
      { length: "len", scalar: "len", say: "print" });
    return { module, losses };
  },
  emit(module) {
    const losses = new Losses();
    const fns = new Set(module.decls.filter((d) => d.kind === "fn" && d.name !== "_main")
      .map((d) => (d as Extract<Decl, { kind: "fn" }>).name));
    const classes = new Set(module.decls.filter((d) => d.kind === "class")
      .map((d) => (d as Extract<Decl, { kind: "class" }>).name));
    const fnRets = new Map(module.decls.filter((d) => d.kind === "fn")
      .map((d) => { const f = d as Extract<Decl, { kind: "fn" }>;
        return [f.name, f.ret?.kind] as [string, string | undefined]; }));
    const ctx: Ctx = { losses, fns, declared: new Set(), classes, fnRets,
      strVars: new Set(), inFn: false, trySeq: { n: 0 } };
    const out: string[] = ["use strict;", "use warnings;"];
    for (const d of module.decls) {
      switch (d.kind) {
        case "import": {
          const mod = d.source.split(/[./]/).filter(Boolean)
            .map((x) => x.replace(/[^A-Za-z0-9_]/g, "_"))
            .map((x) => x[0]!.toUpperCase() + x.slice(1)).join("::");
          losses.t1("perl/import", `import ${d.source} emitted as use ${mod}; export list not modelled`);
          out.push(`use ${mod};`);
          break;
        }
        case "fn": {
          if (d.name === "_main") { out.push(stmts(d.body, ctx)); break; }
          if (d.async) losses.t1("perl/async", "async fn emitted as plain sub");
          const inner: Ctx = { ...ctx, declared: new Set(d.params.map((x) => x.name)),
            strVars: new Set(d.params.filter((x) => x.type?.kind === "string").map((x) => x.name)),
            inFn: true, inTry: undefined };
          const head = d.params.length
            ? `my (${d.params.map((x) => "$" + x.name).join(", ")}) = @_;` : "";
          const defaults = d.params.filter((x) => x.default)
            .map((x) => `$${x.name} //= ${expr(x.default!, inner)};`);
          const body = [head, ...defaults, stmts(d.body, inner)].filter(Boolean).join("\n");
          out.push(`sub ${d.name} {\n${indent(body)}\n}`);
          break;
        }
        case "struct": {
          losses.t1("perl/struct", `struct ${d.name} lowered to hashref constructor sub`);
          fns.add(d.name);
          const names = d.fields.map((f) => f.name);
          out.push(
            `sub ${d.name} {\n` +
            `  my (${names.map((n) => "$" + n).join(", ")}) = @_;\n` +
            `  return {${names.map((n) => `${JSON.stringify(n)} => $${n}`).join(", ")}};\n}`);
          break;
        }
        case "class": {
          losses.t1("perl/class", `class ${d.name} lowered to package + blessed hashref`);
          if (d.methods.some((m) => m.async))
            losses.t1("perl/async", "async method emitted as plain sub");
          const subs = d.methods.map((m) => {
            const inner: Ctx = { ...ctx, declared: new Set(["this", ...m.params.map((x) => x.name)]),
              strVars: new Set(m.params.filter((x) => x.type?.kind === "string").map((x) => x.name)),
              inFn: true, inTry: undefined };
            const head = `my (${["$this", ...m.params.map((x) => "$" + x.name)].join(", ")}) = @_;`;
            const body = m.isConstructor
              ? `my (${["$class", ...m.params.map((x) => "$" + x.name)].join(", ")}) = @_;\nmy $this = bless {${d.fields.map((f) => `${JSON.stringify(f.name)} => undef`).join(", ")}}, $class;\n${stmts(m.body, inner)}\nreturn $this;`
              : `${head}\n${stmts(m.body, inner)}`;
            return `sub ${m.isConstructor ? "new" : m.name} {\n${indent(body)}\n}`;
          });
          out.push(`package ${d.name};\n${subs.join("\n\n")}\npackage main;`);
          break;
        }
        case "enum":
          losses.t1("perl/enum", `enum ${d.name} lowered to a hashref of strings`);
          out.push(`my $${d.name} = {${d.variants.map((v) => `${JSON.stringify(v)} => ${JSON.stringify(v.toLowerCase())}`).join(", ")}};`);
          ctx.declared.add(d.name);
          break;
        case "const":
          out.push(`my $${d.name} = ${expr(d.value, ctx)};`);
          ctx.declared.add(d.name);
          break;
        case "alias": out.push(`# type ${d.name}`); break;
        case "comment": out.push(`# ${d.text}`); break;
        case "native":
          losses.t2(`native/${d.lang}`, "native block cannot emit as Perl");
          out.push(`# slop T2 native ${d.lang}: ${d.source}`);
          break;
      }
    }
    return { code: out.filter(Boolean).join("\n\n") + "\n", losses };
  },
});

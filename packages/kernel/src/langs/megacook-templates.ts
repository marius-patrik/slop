// Template presets (17): Jinja, Twig, Nunjucks, Liquid, Handlebars,
// Mustache, EJS, ERB, Smarty, Velocity, FreeMarker, Razor, Blade,
// Thymeleaf, Pug, Haml, Slim.
//
// Shared model: a template lifts to one fn `_render` whose body builds the
// output string explicitly —
//   let out = ""; out += "<p>Hello "; out += escapeHtml(name); ...
//   if/forEach/while/set/comment statements keep their shape.
// Escaping is IN the IR: `escapeHtml(x)` appends are escaped interpolation
// ({{x}} in Mustache/Blade, <%= x %> in EJS, th:text in Thymeleaf);
// a bare `out += x` append is raw ({{{x}}}, <%- x %>, $x in Velocity,
// {{ x }} in Liquid). Filters lift to plain calls (x|upper -> upper(x),
// x|length -> len(x)); ternary -> ifElse(c,a,b), a ?? b -> coalesce(a,b),
// a..b -> range(a,b) inclusive. Anything outside the named subset
// (extends/include/block/macro/partial/component, context-pushing
// sections, host code blocks) is a named T2, never silently dropped.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewStmt as Stmt} from "../ir";
import { Losses } from "../loss";
import { lex, Parser } from "../parse";
import { definePreset, type Semantics } from "../preset";

// ------------------------------------------------------------------- model
type TNode =
  | { kind: "text"; text: string }
  | { kind: "interp"; expr: Expr; raw: boolean }
  | { kind: "if"; branches: { cond: Expr; body: TNode[] }[]; else?: TNode[] }
  | { kind: "for"; var: string; iter: Expr; body: TNode[]; else?: TNode[] }
  | { kind: "while"; cond: Expr; body: TNode[] }
  | { kind: "set"; name: string; expr: Expr }
  | { kind: "comment"; text: string }
  | { kind: "break" } | { kind: "continue" }
  | { kind: "native"; source: string }; // T2 already recorded at lift

const name = (n: string): Expr => ({ kind: "name", name: n });
const str = (v: string): Expr => ({ kind: "string", value: v });
const call = (fn: string, args: Expr[]): Expr =>
  ({ kind: "call", callee: name(fn), args });
const not = (e: Expr): Expr => ({ kind: "unary", op: "!", expr: e });
const isCall = (e: Expr, fn?: string): e is Extract<Expr, { kind: "call" }> =>
  e.kind === "call" && e.callee.kind === "name" && (!fn || e.callee.name === fn);

/** Merge adjacent text nodes; drop empty text. */
function tidy(nodes: TNode[]): TNode[] {
  const out: TNode[] = [];
  for (const n of nodes) {
    if (n.kind === "text") {
      if (!n.text) continue;
      const prev = out[out.length - 1];
      if (prev?.kind === "text") { prev.text += n.text; continue; }
    }
    out.push(n);
  }
  return out;
}

// ------------------------------------------------------------ expr parsing
// Split on a top-level operator (outside quotes/brackets). Returns parts.
function splitTop(src: string, ops: string[]): { parts: string[]; ops: string[] } | null {
  const parts: string[] = [], found: string[] = [];
  let depth = 0, quote = "", start = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quote) { if (c === "\\") i++; else if (c === quote) quote = ""; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (depth === 0) {
      const op = ops.find((o) => src.startsWith(o, i) &&
        // word operators need word boundaries
        (!/^[a-z]/.test(o) || (!/[\w$]/.test(src[i - 1] ?? " ") &&
          !/[\w$]/.test(src[i + o.length] ?? " "))));
      if (op) {
        parts.push(src.slice(start, i)); found.push(op);
        i += op.length - 1; start = i + 1;
      }
    }
  }
  if (!found.length) return null;
  parts.push(src.slice(start));
  return { parts, ops: found };
}

const FILTER_ALIAS: Record<string, string> = {
  upcase: "upper", uppercase: "upper", downcase: "lower", lowercase: "lower",
  length: "len", size: "len", count: "len", escape: "escapeHtml",
  e: "escapeHtml", html: "escapeHtml", safe: "__raw", raw: "__raw",
  no_esc: "__raw", default: "default", d: "default", join: "join",
  trim: "trim", strip: "trim", capitalize: "capitalize", title: "title",
  reverse: "reverse", first: "first", last: "last", sort: "sort",
  date: "date", replace: "replace", split: "split", append: "append",
  prepend: "prepend", plus: "plus", minus: "minus", times: "times",
  divided_by: "dividedBy", modulo: "modulo", round: "round",
  url_encode: "urlEncode", urlencode: "urlEncode", json_encode: "jsonEncode",
  striptags: "stripTags", nl2br: "nl2br", upper_case: "upper",
  lower_case: "lower", cap_first: "capitalize", string: "str",
  // megacook7 sync with templates.ts canonical names
  date_format: "date", cat: "append", count_words: "wordcount",
  merge: "concat", chunk: "batch", uniq: "unique",
  strip_newlines: "stripNewlines", remove_first: "removeFirst",
  replace_first: "replaceFirst", wordcount: "wordcount",
  has_content: "hasContent",
};

/** Parse one template expression (dialect surface already stripped of its
 *  delimiters) into IR. Throws on syntax outside the subset. */
export function parseTemplateExpr(
  srcIn: string, lang: string, losses: Losses,
): Expr {
  let src = srcIn.trim().replace(/;$/, "").trim();
  if (!src) throw new Error(`${lang}: empty expression`);
  // host-language surface normalisation (outside string literals only
  // where it matters; $-/@-prefixes and -> never appear in our strings
  // in the supported subset)
  src = src.replace(/->/g, ".").replace(/::/g, ".")
    .replace(/\$([A-Za-z_])/g, "$1")          // $var -> var (PHP/Smarty/Velocity)
    .replace(/(^|[^\w@])@([A-Za-z_])/g, "$1$2"); // @var -> var (Ruby)
  // ternary / elvis / coalesce
  const tern = splitTop(src, ["??", "?:"]);
  if (tern && tern.parts.length === 2)
    return call("coalesce", tern.parts.map((p) => parseTemplateExpr(p, lang, losses)));
  const q = splitTop(src, ["?"]);
  if (q && q.parts.length === 2 && !src.includes("?.") ) {
    const rest = splitTop(q.parts[1]!, [":"]);
    if (rest && rest.parts.length === 2)
      return call("ifElse", [q.parts[0]!, rest.parts[0]!, rest.parts[1]!]
        .map((p) => parseTemplateExpr(p, lang, losses)));
  }
  // filters: a | upper | replace: "x", "y"   (single |, not ||)
  const pipe = splitTop(src.replace(/\|\|/g, "\u0001\u0001"), ["|"]);
  if (pipe) {
    let expr = parseTemplateExpr(pipe.parts[0]!.replace(/\u0001\u0001/g, "||"), lang, losses);
    for (const seg of pipe.parts.slice(1)) {
      const m = /^\s*([A-Za-z_][\w]*)\s*(?:\((.*)\)|:(.*))?\s*$/s.exec(seg);
      if (!m) throw new Error(`${lang}: unsupported filter "${seg.trim()}"`);
      const fname = FILTER_ALIAS[m[1]!] ?? m[1]!;
      const argSrc = m[2] ?? m[3];
      // Smarty filter args are colon-separated: truncate:5:'...'
      const argSep = lang === "smarty" && m[3] !== undefined ? ":" : ",";
      const args = argSrc?.trim()
        ? (splitTop(argSrc, [argSep])?.parts ?? [argSrc])
            .map((a) => parseTemplateExpr(a, lang, losses))
        : [];
      expr = fname === "__raw" ? call("__raw", [expr]) : call(fname, [expr, ...args]);
    }
    return expr;
  }
  // word operators with no shared-parser form
  const contains = splitTop(src, ["contains", "in"]);
  if (contains && contains.parts.length === 2) {
    const [a, b] = contains.parts.map((p) => parseTemplateExpr(p, lang, losses));
    return contains.ops[0] === "contains"
      ? call("contains", [a!, b!])
      : { kind: "binary", op: "in", left: a!, right: b! };
  }
  const defined = /^(.*?)\s+is\s+(not\s+)?(defined|none|null|empty|iterable)\s*$/.exec(src);
  if (defined) {
    const inner = parseTemplateExpr(defined[1]!, lang, losses);
    const test = defined[3] === "defined" ? call("defined", [inner])
      : defined[3] === "empty" ? call("empty", [inner])
      : defined[3] === "iterable" ? call("iterable", [inner])
      : { kind: "binary", op: "==", left: inner, right: { kind: "null" } } as Expr;
    return defined[2] ? not(test) : test;
  }
  // concat / range (host spellings)
  const tilde = splitTop(src, ["~"]);
  if (tilde && tilde.parts.length >= 2 && !src.startsWith("~"))
    return tilde.parts.map((p) => parseTemplateExpr(p, lang, losses))
      .reduce((l, r) => ({ kind: "binary", op: "+", left: l, right: r } as Expr));
  const range = splitTop(src, [".."]);
  if (range && range.parts.length === 2 && !range.parts[0]!.includes("("))
    return call("range", range.parts.map((p) => parseTemplateExpr(p, lang, losses)));
  // PHP array literal [k => v] -> map
  src = src.replace(/=>/g, ":");
  const p = new Parser(lex(src), lang);
  p.keywords = {
    true: { kind: "bool", value: true }, True: { kind: "bool", value: true },
    false: { kind: "bool", value: false }, False: { kind: "bool", value: false },
    null: { kind: "null" }, None: { kind: "null" }, none: { kind: "null" },
    nil: { kind: "null" }, empty: { kind: "null" }, blank: { kind: "null" },
    undefined: { kind: "null" },
  };
  p.opMap = { and: "&&", or: "||", "===": "==", "!==": "!=", eq: "==",
    ne: "!=", neq: "!=", gt: ">", lt: "<", gte: ">=", lte: "<=",
    ge: ">=", le: "<=", mod: "%", div: "//" };
  const expr = p.parseExpr();
  if (!p.eof())
    throw new Error(`${lang}: unsupported expression tail "${p.peek().value}" in "${srcIn.trim()}"`);
  return expr;
}

/** Unwrap __raw marker produced by |safe/|raw filters. */
function unwrapRaw(e: Expr): { expr: Expr; raw: boolean } {
  return isCall(e, "__raw") ? { expr: e.args[0]!, raw: true } : { expr: e, raw: false };
}

// ----------------------------------------------------------- expr rendering
type ExprCfg = {
  andOr: "word" | "symbol";        // and/or vs &&/||
  notOp: string;                   // "not " vs "!"
  nullLit: string; trueLit: string; falseLit: string;
  varPrefix: string;               // "$" for Blade/Smarty/Velocity
  memberSep: string;               // "." or "->"
  filters: boolean;                // pipe-filter syntax exists
  filterNames?: Record<string, string>;
  concatOp: string;                // "+" | "~" | "."
  rangeStyle: "dots" | "call" | "jinja";
  definedStyle: "test" | "call";
  coalesceStyle: "??" | "call" | "elvis";
  filterArgs?: "paren" | "colon";
  ternary: boolean;
};
const FILTERS = new Set(Object.values(FILTER_ALIAS));

function renderExpr(e: Expr, cfg: ExprCfg, lang: string, losses: Losses): string {
  const self = (x: Expr) => renderExpr(x, cfg, lang, losses);
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "bool": return e.value ? cfg.trueLit : cfg.falseLit;
    case "string": return JSON.stringify(e.value);
    case "null": return cfg.nullLit;
    case "name": return cfg.varPrefix + e.name;
    case "interp":
      return e.parts.map((p) => typeof p === "string"
        ? JSON.stringify(p) : self(p)).join(` ${cfg.concatOp} `) || '""';
    case "array": return `[${e.items.map(self).join(", ")}]`;
    case "map":
      return `{${e.entries.map((en) =>
        `${en.key.kind === "string" ? JSON.stringify(en.key.value) : self(en.key)}: ${self(en.value)}`).join(", ")}}`;
    case "binary": {
      let op = e.op;
      if (op === "&&") op = cfg.andOr === "word" ? "and" : "&&";
      else if (op === "||") op = cfg.andOr === "word" ? "or" : "||";
      else if (op === "+" && cfg.concatOp !== "+") op = cfg.concatOp;
      else if (op === "in") {
        if (lang === "liquid") return `${self(e.right)} contains ${self(e.left)}`;
        if (!["jinja", "twig", "nunjucks", "erb", "haml", "slim"].includes(lang)) {
          losses.t1(`${lang}/in`, "`in` emitted as contains() call; host has no in-operator");
          return `contains(${self(e.right)}, ${self(e.left)})`;
        }
        op = "in";
      }
      return `(${self(e.left)} ${op} ${self(e.right)})`;
    }
    case "unary": return e.op === "!" ? `${cfg.notOp}${self(e.expr)}` : `${e.op}${self(e.expr)}`;
    case "member": return `${self(e.object)}${cfg.memberSep}${e.name}`;
    case "index": return `${self(e.object)}[${self(e.index)}]`;
    case "await": losses.t1(`${lang}/await`, "await dropped in template expression"); return self(e.expr);
    case "lambda":
      losses.t2(`${lang}/lambda`, "lambda has no template-expression form in this subset");
      return cfg.nullLit;
    case "native":
      losses.t2(`native/${e.lang}`, `native ${e.lang} expression cannot emit as ${lang}`);
      return cfg.nullLit;
    case "call": {
      const fn = e.callee.kind === "name" ? e.callee.name : null;
      if (fn === "ifElse" && e.args.length === 3)
        return cfg.ternary
          ? `(${self(e.args[0]!)} ? ${self(e.args[1]!)} : ${self(e.args[2]!)})`
          : `ifElse(${e.args.map(self).join(", ")})`;
      if (fn === "coalesce" && e.args.length === 2)
        return cfg.coalesceStyle === "??"
          ? `(${self(e.args[0]!)} ?? ${self(e.args[1]!)})`
          : cfg.coalesceStyle === "elvis"
            ? `(${self(e.args[0]!)} ?: ${self(e.args[1]!)})`
            : `coalesce(${e.args.map(self).join(", ")})`;
      if (fn === "range" && e.args.length === 2) {
        if (cfg.rangeStyle === "dots") return `(${self(e.args[0]!)}..${self(e.args[1]!)})`;
        if (cfg.rangeStyle === "jinja")
          return `range(${self(e.args[0]!)}, ${self(e.args[1]!)} + 1)`;
        return `range(${e.args.map(self).join(", ")})`;
      }
      if ((fn === "defined" || fn === "empty" || fn === "iterable") && e.args.length === 1)
        return cfg.definedStyle === "test"
          ? `${self(e.args[0]!)} is ${fn}` : `${fn}(${self(e.args[0]!)})`;
      if (fn === "contains" && e.args.length === 2 && lang === "liquid")
        return `${self(e.args[0]!)} contains ${self(e.args[1]!)}`;
      if (fn && FILTERS.has(fn) && e.args.length >= 1 && cfg.filters) {
        const fname = cfg.filterNames?.[fn] ?? fn;
        const rest = e.args.slice(1);
        return `${self(e.args[0]!)} | ${fname}` +
          (rest.length ? (cfg.filterArgs === "colon"
            ? `: ${rest.map(self).join(", ")}`
            : `(${rest.map(self).join(", ")})`) : "");
      }
      if (fn === "len" && e.args.length === 1 && !cfg.filters) {
        if (["ejs", "erb", "pug", "haml", "slim", "razor"].includes(lang))
          return `${self(e.args[0]!)}.length`;
        if (lang === "blade" || lang === "smarty")
          return `count(${self(e.args[0]!)})`;
        if (lang === "velocity") return `${self(e.args[0]!)}.size()`;
        if (lang === "freemarker") return `${self(e.args[0]!)}?size`;
      }
      if (fn && FILTERS.has(fn) && e.args.length >= 1 && lang === "freemarker") {
        const bname = { upper: "upper_case", lower: "lower_case",
          capitalize: "cap_first", len: "size", escapeHtml: "html" }[fn] ?? fn;
        const rest = e.args.slice(1);
        return `${self(e.args[0]!)}?${bname}` +
          (rest.length ? `(${rest.map(self).join(", ")})` : "");
      }
      if (fn === "escapeHtml" && e.args.length === 1) {
        if (lang === "freemarker") return `${self(e.args[0]!)}?html`;
        if (cfg.filters) return `${self(e.args[0]!)} | ${cfg.filterNames?.escapeHtml ?? "escape"}`;
      }
      const callee = fn ? cfg.varPrefix + fn : self(e.callee);
      return `${callee}(${e.args.map(self).join(", ")})`;
    }
    default:
      losses.t2(`${lang}/expr`, `expression form ${e.kind} has no ${lang} spelling`);
      return "null";
  }
}

// ------------------------------------------------------------- IR <-> nodes
function nodesToStmts(nodes: TNode[]): Stmt[] {
  const out: Stmt[] = [];
  for (const n of tidy(nodes)) {
    switch (n.kind) {
      case "text":
        out.push({ kind: "assign", target: name("out"), op: "+=", value: str(n.text) });
        break;
      case "interp":
        out.push({ kind: "assign", target: name("out"), op: "+=",
          value: n.raw ? n.expr : call("escapeHtml", [n.expr]) });
        break;
      case "if": {
        let elseStmts = n.else ? nodesToStmts(n.else) : undefined;
        for (let i = n.branches.length - 1; i >= 0; i--)
          elseStmts = [{ kind: "if", cond: n.branches[i]!.cond,
            then: nodesToStmts(n.branches[i]!.body), else: elseStmts }];
        out.push(elseStmts![0]!);
        break;
      }
      case "for":
        if (n.else) {
          // for/else has no IR stmt: guard with a length check (T1 at lift)
          out.push({ kind: "if",
            cond: { kind: "binary", op: ">",
              left: call("len", [n.iter]), right: { kind: "int", value: 0 } },
            then: [{ kind: "forEach", name: n.var, iter: n.iter,
              body: nodesToStmts(n.body) }],
            else: nodesToStmts(n.else) });
        } else
          out.push({ kind: "forEach", name: n.var, iter: n.iter,
            body: nodesToStmts(n.body) });
        break;
      case "while":
        out.push({ kind: "while", cond: n.cond, body: nodesToStmts(n.body) });
        break;
      case "set":
        out.push({ kind: "let", name: n.name, mutable: true, init: n.expr });
        break;
      case "comment": out.push({ kind: "comment", text: n.text }); break;
      case "break": out.push({ kind: "break" }); break;
      case "continue": out.push({ kind: "continue" }); break;
      case "native":
        out.push({ kind: "native", source: n.source, lang: "template" });
        break;
    }
  }
  return out;
}

function liftTemplate(nodes: TNode[], losses: Losses): { module: Module; losses: Losses } {
  const scanForElse = (ns: TNode[]) => {
    for (const n of ns) {
      if (n.kind === "for" && n.else)
        losses.t1("template/for-else",
          "for/else lifted as a len(iter) > 0 guard; iter is evaluated twice and must be sized");
      if (n.kind === "if") { n.branches.forEach((br) => scanForElse(br.body));
        if (n.else) scanForElse(n.else); }
      if (n.kind === "for" || n.kind === "while") scanForElse(n.body);
      if (n.kind === "for" && n.else) scanForElse(n.else);
    }
  };
  scanForElse(nodes);
  const body: Stmt[] = [
    { kind: "let", name: "out", mutable: true, init: str("") },
    ...nodesToStmts(nodes),
    { kind: "return", value: name("out") },
  ];
  return { module: { decls: [{ kind: "fn", name: "_render", params: [], body }] }, losses };
}

/** IR module -> template nodes. Recognises the _render accumulator shape
 *  (any fn/_main works); everything else is named T2, never dropped. */
function moduleToNodes(module: Module, lang: string, losses: Losses): TNode[] {
  const fns = module.decls.filter((d) => d.kind === "fn");
  const main = fns.find((d) => d.kind === "fn" &&
    ["_render", "render", "_main", "main"].includes(d.name)) ?? fns[0];
  const nodes: TNode[] = [];
  for (const d of module.decls) {
    if (d === main) continue;
    if (d.kind === "const")
      nodes.push({ kind: "set", name: d.name, expr: d.value });
    else if (d.kind === "comment")
      nodes.push({ kind: "comment", text: d.text });
    else {
      losses.t2(`${lang}/decl`, `${d.kind} declaration has no ${lang} template form`);
      nodes.push({ kind: "comment", text: `slop T2 ${lang}/decl: ${d.kind}` });
    }
  }
  if (!main || main.kind !== "fn") {
    if (!nodes.length)
      losses.t2(`${lang}/empty`, `no render function to emit as ${lang}`);
    return nodes;
  }
  if (main.params.length)
    losses.t1(`${lang}/params`,
      `render parameters (${main.params.map((p) => p.name).join(", ")}) become template context variables`);
  return [...nodes, ...stmtsToNodes(main.body, lang, losses)];
}

function stmtsToNodes(stmts: Stmt[], lang: string, losses: Losses): TNode[] {
  const out: TNode[] = [];
  for (const s of stmts) {
    switch (s.kind) {
      case "let":
        if (s.name === "out" && s.init?.kind === "string" && s.init.value === "")
          break; // accumulator init
        out.push({ kind: "set", name: s.name, expr: s.init ?? { kind: "null" } });
        break;
      case "assign": {
        const target = s.target.kind === "name" ? s.target.name : null;
        if (target === "out" && s.op === "+=") {
          if (s.value.kind === "string")
            out.push({ kind: "text", text: s.value.value });
          else if (isCall(s.value, "escapeHtml"))
            out.push({ kind: "interp", expr: s.value.args[0]!, raw: false });
          else out.push({ kind: "interp", expr: s.value, raw: true });
        } else if (target && s.op === "=")
          out.push({ kind: "set", name: target, expr: s.value });
        else if (target && s.op === "+=")
          out.push({ kind: "set", name: target,
            expr: { kind: "binary", op: "+", left: name(target), right: s.value } });
        else {
          losses.t2(`${lang}/assign`, "assignment to a non-variable has no template form");
          out.push({ kind: "comment", text: `slop T2 ${lang}/assign` });
        }
        break;
      }
      case "expr": {
        const e = s.expr;
        if (isCall(e, "print") && e.args.length === 1) {
          const a = e.args[0]!;
          if (a.kind === "string") out.push({ kind: "text", text: a.value });
          else if (a.kind === "interp") {
            for (const p of a.parts)
              out.push(typeof p === "string"
                ? { kind: "text", text: p }
                : { kind: "interp", expr: p, raw: false });
          } else out.push({ kind: "interp", expr: a, raw: false });
        } else {
          losses.t2(`${lang}/expr-stmt`,
            "expression statement has no template form (only print/append do)");
          out.push({ kind: "comment", text: `slop T2 ${lang}/expr-stmt` });
        }
        break;
      }
      case "if": {
        const branches = [{ cond: s.cond, body: stmtsToNodes(s.then, lang, losses) }];
        let els = s.else;
        while (els?.length === 1 && els[0]!.kind === "if") {
          const inner = els[0] as Extract<Stmt, { kind: "if" }>;
          branches.push({ cond: inner.cond, body: stmtsToNodes(inner.then, lang, losses) });
          els = inner.else;
        }
        out.push({ kind: "if", branches,
          else: els ? stmtsToNodes(els, lang, losses) : undefined });
        break;
      }
      case "forEach":
        out.push({ kind: "for", var: s.name, iter: s.iter,
          body: stmtsToNodes(s.body, lang, losses) });
        break;
      case "forRange":
        out.push({ kind: "for", var: s.name,
          iter: call("range", [s.from,
            s.inclusive ? s.to
              : { kind: "binary", op: "-", left: s.to, right: { kind: "int", value: 1 } }]),
          body: stmtsToNodes(s.body, lang, losses) });
        break;
      case "while":
        out.push({ kind: "while", cond: s.cond, body: stmtsToNodes(s.body, lang, losses) });
        break;
      case "forC":
        losses.t2(`${lang}/for-c`, "C-style for has no template form in this subset");
        out.push({ kind: "comment", text: `slop T2 ${lang}/for-c` });
        break;
      case "return":
        if (!(s.value?.kind === "name" && s.value.name === "out")) {
          losses.t2(`${lang}/return`, "returning a value other than the output has no template form");
          out.push({ kind: "comment", text: `slop T2 ${lang}/return` });
        }
        break;
      case "comment": out.push({ kind: "comment", text: s.text }); break;
      case "break": out.push({ kind: "break" }); break;
      case "continue": out.push({ kind: "continue" }); break;
      case "native":
        losses.t2(`native/${s.lang}`, `native ${s.lang} block cannot emit as ${lang}`);
        out.push({ kind: "comment", text: `slop T2 native/${s.lang}: ${s.source}` });
        break;
    }
  }
  return tidy(out);
}

// ------------------------------------------------------------------ builder
type Frame =
  | { kind: "root"; body: TNode[] }
  | { kind: "if"; branches: { cond: Expr; body: TNode[] }[]; else?: TNode[] }
  | { kind: "for"; var: string; iter: Expr; body: TNode[]; else?: TNode[] }
  | { kind: "while"; cond: Expr; body: TNode[] }
  | { kind: "skip"; tag: string }; // T2 block being skipped to its end tag

class Builder {
  stack: Frame[] = [{ kind: "root", body: [] }];
  constructor(public lang: string, public losses: Losses) {}
  cur(): TNode[] {
    const f = this.stack[this.stack.length - 1]!;
    switch (f.kind) {
      case "root": case "while": return f.body;
      case "for": return f.else ?? f.body;
      case "if":
        return f.else ?? f.branches[f.branches.length - 1]!.body;
      case "skip": return [];
    }
  }
  push(n: TNode) { if (this.stack[this.stack.length - 1]!.kind !== "skip") this.cur().push(n); }
  text(t: string) { if (t) this.push({ kind: "text", text: t }); }
  interp(src: string, raw: boolean) {
    const { expr, raw: filterRaw } = unwrapRaw(parseTemplateExpr(src, this.lang, this.losses));
    if (isCall(expr, "escapeHtml"))
      this.push({ kind: "interp", expr: expr.args[0]!, raw: false });
    else this.push({ kind: "interp", expr, raw: raw || filterRaw });
  }
  openIf(condSrc: string) {
    this.stack.push({ kind: "if",
      branches: [{ cond: parseTemplateExpr(condSrc, this.lang, this.losses), body: [] }] });
  }
  elif(condSrc: string) {
    const f = this.top("if", "elif");
    if (f.else) throw new Error(`${this.lang}: elif after else`);
    f.branches.push({ cond: parseTemplateExpr(condSrc, this.lang, this.losses), body: [] });
  }
  else() {
    const f = this.stack[this.stack.length - 1]!;
    if ((f.kind === "if" || f.kind === "for") && !f.else) f.else = [];
    else if (f.kind !== "skip")
      throw new Error(`${this.lang}: else without matching if/for`);
  }
  openFor(varName: string, iterSrc: string) {
    this.stack.push({ kind: "for", var: varName,
      iter: parseTemplateExpr(iterSrc, this.lang, this.losses), body: [] });
  }
  openWhile(condSrc: string) {
    this.stack.push({ kind: "while",
      cond: parseTemplateExpr(condSrc, this.lang, this.losses), body: [] });
  }
  /** Record a named T2 and skip to the matching end tag (block form). */
  skipBlock(construct: string, message: string, endTag: string, source: string) {
    this.losses.t2(construct, message);
    this.push({ kind: "native", source });
    this.stack.push({ kind: "skip", tag: endTag });
  }
  /** Record a named T2 for a single tag (no block to skip). */
  nativeTag(construct: string, message: string, source: string) {
    this.losses.t2(construct, message);
    this.push({ kind: "native", source });
  }
  private top<K extends Frame["kind"]>(kind: K, what: string):
    Extract<Frame, { kind: K }> {
    const f = this.stack[this.stack.length - 1]!;
    if (f.kind !== kind)
      throw new Error(`${this.lang}: ${what} without matching ${kind}`);
    return f as Extract<Frame, { kind: K }>;
  }
  close(kind: "if" | "for" | "while", what: string) {
    const f = this.stack.pop()!;
    if (f.kind === "skip") return; // end tag of a T2 block
    if (f.kind !== kind)
      throw new Error(`${this.lang}: ${what} closes ${f.kind}, expected ${kind}`);
    this.push(f.kind === "if"
      ? { kind: "if", branches: f.branches, else: f.else }
      : f.kind === "for"
        ? { kind: "for", var: f.var, iter: f.iter, body: f.body, else: f.else }
        : { kind: "while", cond: (f as Extract<Frame, { kind: "while" }>).cond,
            body: (f as Extract<Frame, { kind: "while" }>).body });
  }
  /** Close a skip frame when its end tag arrives; true if consumed. */
  closeSkip(tag: string): boolean {
    const f = this.stack[this.stack.length - 1]!;
    if (f.kind === "skip" && f.tag === tag) { this.stack.pop(); return true; }
    return false;
  }
  get skipping() { return this.stack[this.stack.length - 1]!.kind === "skip"; }
  finish(): TNode[] {
    if (this.stack.length !== 1) {
      const f = this.stack[this.stack.length - 1]!;
      throw new Error(`${this.lang}: unclosed ${f.kind} block`);
    }
    return tidy((this.stack[0] as Extract<Frame, { kind: "root" }>).body);
  }
}

/** `x in xs` / `x of xs` / `$x as $xs` style loop headers. */
function parseForHeader(src: string, lang: string):
  { var: string; iter: string } {
  const m = /^\s*(?:var|let|const)?\s*\$?([A-Za-z_][\w]*)\s+(?:in|of)\s+(.+)$/s.exec(src) ??
    /^\s*(.+?)\s+as\s+(?:\$?([A-Za-z_][\w]*)\s*=>\s*)?\$?([A-Za-z_][\w]*)\s*$/s.exec(src);
  if (!m) throw new Error(`${lang}: unsupported for header "${src.trim()}"`);
  if (m.length === 4) { // PHP-style: iter as [k =>] v
    if (m[2]) throw new Error(`${lang}: key=>value foreach is outside the subset (key ${m[2]})`);
    return { var: m[3]!, iter: m[1]! };
  }
  return { var: m[1]!, iter: m[2]! };
}

/** `x = expr` assignment header. */
function parseAssign(src: string, lang: string): { name: string; expr: string } {
  const m = /^\s*(?:var|let|const)?\s*\$?([A-Za-z_][\w]*)\s*=(?![=>])\s*(.+)$/s.exec(src);
  if (!m) throw new Error(`${lang}: unsupported assignment "${src.trim()}"`);
  return { name: m[1]!, expr: m[2]! };
}

// ------------------------------------------- {{ }} / {% %} family (jinja…)
type BraceCfg = {
  lang: string;
  elifKw: string[];                    // elif / elsif
  rawBlock: string[];                  // raw / verbatim
  t2Blocks: Record<string, string>;    // tag -> end tag
  t2Tags: string[];
  assignKw: string[];                  // set / assign
  commentTags: boolean;                // {% comment %}…{% endcomment %}
  interpRaw?: boolean;                 // {{ }} does not escape (Liquid)
};

function liftBrace(source: string, cfg: BraceCfg) {
  const losses = new Losses();
  const b = new Builder(cfg.lang, losses);
  const re = /\{#-?([\s\S]*?)-?#\}|\{\{-?([\s\S]*?)-?\}\}|\{%-?([\s\S]*?)-?%\}/g;
  let last = 0, m: RegExpExecArray | null;
  let rawUntil: string | null = null;
  while ((m = re.exec(source))) {
    const textBefore = source.slice(last, m.index);
    last = m.index + m[0].length;
    if (rawUntil) {
      // inside {% raw %}: everything literal until the end tag
      const tag = (m[3] ?? "").trim();
      if (tag === rawUntil) { b.text(textBefore); rawUntil = null; }
      else b.text(textBefore + m[0]);
      continue;
    }
    b.text(textBefore);
    if (m[1] !== undefined) { b.push({ kind: "comment", text: m[1].trim() }); continue; }
    if (m[2] !== undefined) { if (!b.skipping) b.interp(m[2], !!cfg.interpRaw); continue; }
    const tag = m[3]!.trim();
    const [kw, ...rest] = tag.split(/\s+/);
    const arg = tag.slice(kw!.length).trim();
    if (b.closeSkip(kw)) continue;
    if (b.skipping) continue;
    switch (kw) {
      case "if": b.openIf(arg); break;
      case "unless":
        b.stack.push({ kind: "if", branches: [{ cond:
          not(parseTemplateExpr(arg, cfg.lang, losses)), body: [] }] });
        break;
      case "else": b.else(); break;
      case "endif": case "endunless": b.close("if", kw); break;
      case "for": {
        const h = parseForHeader(arg.replace(/\s+reversed$/, ""), cfg.lang);
        if (/\breversed$/.test(arg))
          losses.t1(`${cfg.lang}/for-reversed`, "reversed loop lifted as reverse(iter)");
        b.stack.push({ kind: "for", var: h.var, body: [],
          iter: /\breversed$/.test(arg)
            ? call("reverse", [parseTemplateExpr(h.iter, cfg.lang, losses)])
            : parseTemplateExpr(h.iter, cfg.lang, losses) });
        break;
      }
      case "endfor": b.close("for", kw); break;
      case "break": b.push({ kind: "break" }); break;
      case "continue": b.push({ kind: "continue" }); break;
      case "comment":
        if (cfg.commentTags) {
          const end = source.indexOf("{% endcomment %}", last);
          const endAlt = source.indexOf("{%- endcomment -%}", last);
          const at = end >= 0 ? end : endAlt;
          if (at < 0) throw new Error(`${cfg.lang}: unclosed comment tag`);
          b.push({ kind: "comment", text: source.slice(last, at).trim() });
          re.lastIndex = source.indexOf("%}", at) + 2;
          last = re.lastIndex;
        } else b.nativeTag(`${cfg.lang}/comment`, "comment tag outside subset", m[0]);
        break;
      default:
        if (cfg.elifKw.includes(kw!)) b.elif(arg);
        else if (cfg.assignKw.includes(kw!)) {
          if (!arg.includes("="))
            b.skipBlock(`${cfg.lang}/set-block`,
              "block assignment ({% set x %}…{% endset %}) captures rendered output; no IR form",
              "endset", m[0]);
          else {
            const a = parseAssign(arg, cfg.lang);
            b.push({ kind: "set", name: a.name,
              expr: parseTemplateExpr(a.expr, cfg.lang, losses) });
          }
        } else if (cfg.rawBlock.includes(kw!)) rawUntil = `end${kw}`;
        else if (cfg.t2Blocks[kw!])
          b.skipBlock(`${cfg.lang}/${kw}`,
            `{% ${kw} %} is native-only in this subset (inheritance/include/macro/filter blocks do not lift)`,
            cfg.t2Blocks[kw!]!, m[0]);
        else if (cfg.t2Tags.includes(kw!) || /^end/.test(kw!))
          b.nativeTag(`${cfg.lang}/${kw}`,
            `{% ${kw} %} is native-only in this subset`, m[0]);
        else
          b.nativeTag(`${cfg.lang}/tag-${kw}`,
            `unknown {% ${kw} %} tag; refusing instead of guessing`, m[0]);
    }
    void rest;
  }
  if (rawUntil) throw new Error(`${cfg.lang}: unclosed raw block`);
  b.text(source.slice(last));
  return liftTemplate(b.finish(), losses);
}

// ------------------------------------------------- Handlebars / Mustache
function handlebarsExpr(src: string, lang: string, losses: Losses): Expr {
  // space-separated helper call: {{upper name}} {{join xs ", "}} {{f x k=v}}
  const toks: string[] = [];
  let depth = 0, quote = "", cur = "";
  for (const c of src.trim()) {
    if (quote) { cur += c; if (c === quote) quote = ""; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if ("([{".includes(c)) depth++;
    if (")]}".includes(c)) depth--;
    if (/\s/.test(c) && depth === 0) { if (cur) toks.push(cur); cur = ""; }
    else cur += c;
  }
  if (cur) toks.push(cur);
  if (toks.length <= 1) return parseTemplateExpr(src, lang, losses);
  const [head, ...args] = toks;
  const positional: Expr[] = [], hash: { key: Expr; value: Expr }[] = [];
  for (const a of args) {
    const hm = /^([A-Za-z_][\w]*)=(.+)$/s.exec(a);
    if (hm) hash.push({ key: str(hm[1]!),
      value: parseTemplateExpr(hm[2]!, lang, losses) });
    else positional.push(a.startsWith("(") && a.endsWith(")")
      ? handlebarsExpr(a.slice(1, -1), lang, losses)
      : parseTemplateExpr(a, lang, losses));
  }
  if (hash.length) positional.push({ kind: "map", entries: hash });
  return call(head!, positional);
}

function liftHandlebars(source: string, mustache: boolean) {
  const lang = mustache ? "mustache" : "handlebars";
  const losses = new Losses();
  const b = new Builder(lang, losses);
  const re = /\{\{\{([\s\S]*?)\}\}\}|\{\{!--([\s\S]*?)--\}\}|\{\{!([\s\S]*?)\}\}|\{\{([#\/^>&=]?)([\s\S]*?)\}\}/g;
  let last = 0, m: RegExpExecArray | null;
  const pathExpr = (src: string): Expr => {
    const s = src.trim();
    if (s === "." || s === "this") return name("item");
    if (s.startsWith("../") || s.startsWith("@"))
      throw new Error(`${lang}: context-stack path "${s}" has no IR form (../ and @vars)`);
    if (s.startsWith("this."))
      return parseTemplateExpr(`item.${s.slice(5)}`, lang, losses);
    return mustache ? parseTemplateExpr(s, lang, losses)
      : handlebarsExpr(s, lang, losses);
  };
  while ((m = re.exec(source))) {
    b.text(source.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1] !== undefined) { // {{{raw}}}
      if (!b.skipping) b.push({ kind: "interp", expr: pathExpr(m[1]), raw: true });
      continue;
    }
    if (m[2] !== undefined || m[3] !== undefined) {
      b.push({ kind: "comment", text: (m[2] ?? m[3])!.trim() });
      continue;
    }
    const sigil = m[4]!, body = m[5]!.trim();
    if (sigil === "&") {
      if (!b.skipping) b.push({ kind: "interp", expr: pathExpr(body), raw: true });
      continue;
    }
    if (sigil === ">" || sigil === "=") {
      b.nativeTag(`${lang}/${sigil === ">" ? "partial" : "set-delimiter"}`,
        sigil === ">" ? "partials are native-only (no include graph in IR)"
          : "delimiter changes are native-only", m[0]);
      continue;
    }
    if (sigil === "/") {
      const kw = body.split(/\s+/)[0]!;
      if (b.closeSkip(kw)) continue;
      if (b.skipping) continue;
      if (mustache) {
        const f = b.stack[b.stack.length - 1]!;
        b.close(f.kind === "if" ? "if" : "for", `{{/${kw}}}`);
      } else b.close(kw === "each" ? "for" : "if", `{{/${kw}}}`);
      continue;
    }
    if (b.skipping) continue;
    if (sigil === "#" || sigil === "^") {
      const [kw, ...rest] = body.split(/\s+/);
      const arg = rest.join(" ");
      if (mustache) {
        // section: list iteration assumed (T1 — bool/object sections differ)
        losses.t1("mustache/section",
          `{{#${kw}}} lifted as iteration over ${kw}; boolean/object section semantics are not preserved`);
        if (sigil === "^")
          b.stack.push({ kind: "if", branches: [{ cond: not(pathExpr(kw!)), body: [] }] });
        else
          b.stack.push({ kind: "for", var: "item", iter: pathExpr(kw!), body: [] });
        continue;
      }
      switch (kw) {
        case "if": b.stack.push({ kind: "if", branches: [{ cond: pathExpr(arg), body: [] }] }); break;
        case "unless":
          b.stack.push({ kind: "if", branches: [{ cond: not(pathExpr(arg)), body: [] }] });
          break;
        case "each": {
          const bp = /^(.+?)\s+as\s+\|([A-Za-z_][\w]*)(?:\s+([A-Za-z_][\w]*))?\|$/.exec(arg);
          if (bp?.[3])
            losses.t1("handlebars/each-index", "each index block param dropped");
          b.stack.push({ kind: "for", var: bp?.[2] ?? "item",
            iter: pathExpr(bp?.[1] ?? arg), body: [] });
          break;
        }
        case "with":
          b.skipBlock("handlebars/with",
            "{{#with}} pushes a new context; IR has no context stack", "with", m[0]);
          break;
        default:
          b.skipBlock(`handlebars/block-${kw}`,
            `block helper {{#${kw}}} is native-only in this subset`, kw!, m[0]);
      }
      continue;
    }
    if (body === "else" || body.startsWith("else ")) {
      const rest = body.slice(4).trim();
      if (rest.startsWith("if "))
        b.elif(rest.slice(3));
      else if (rest) throw new Error(`${lang}: unsupported {{${body}}}`);
      else b.else();
      continue;
    }
    b.push({ kind: "interp", expr: pathExpr(body), raw: false });
  }
  b.text(source.slice(last));
  return liftTemplate(b.finish(), losses);
}

// ------------------------------------------------------------- EJS / ERB
function liftAngle(source: string, lang: "ejs" | "erb") {
  const losses = new Losses();
  const b = new Builder(lang, losses);
  const re = /<%([=#-]?)([\s\S]*?)(-?%>)|<%([\s\S]*?)%>/g;
  let last = 0, m: RegExpExecArray | null;
  const stmt = (raw: string) => {
    const s = raw.trim().replace(/;$/, "");
    if (!s) return;
    let mm: RegExpExecArray | null;
    if ((mm = /^}\s*else\s+if\s*\((.*)\)\s*\{$/s.exec(s)) ||
        (mm = /^elsif\s+(.+)$/s.exec(s))) return b.elif(mm[1]!);
    if (/^}\s*else\s*\{$/.test(s) || s === "else") return b.else();
    if (s === "}" || s === "end") {
      const f = b.stack[b.stack.length - 1]!;
      if (f.kind === "skip") { b.stack.pop(); return; }
      return b.close(f.kind === "for" ? "for" : f.kind === "while" ? "while" : "if", s);
    }
    if ((mm = /^if\s*\((.*)\)\s*\{$/s.exec(s)) || (mm = /^if\s+(.+)$/s.exec(s)))
      return b.openIf(mm[1]!);
    if ((mm = /^unless\s+(.+)$/s.exec(s)))
      return b.stack.push({ kind: "if", branches: [{ cond:
        not(parseTemplateExpr(mm[1]!, lang, losses)), body: [] }] });
    if ((mm = /^while\s*\((.*)\)\s*\{$/s.exec(s)) || (mm = /^while\s+(.+)$/s.exec(s)))
      return b.openWhile(mm[1]!);
    if ((mm = /^for\s*\(\s*(?:const|let|var)?\s*([A-Za-z_][\w]*)\s+of\s+(.+)\)\s*\{$/s.exec(s)) ||
        (mm = /^for\s+([A-Za-z_][\w]*)\s+in\s+(.+)$/s.exec(s)))
      return b.openFor(mm[1]!, mm[2]!);
    if ((mm = /^(.+?)\.forEach\(\s*(?:function\s*\(\s*([A-Za-z_][\w]*)\s*\)|\(?\s*([A-Za-z_][\w]*)\s*\)?\s*=>)\s*\{$/s.exec(s)) ||
        (mm = /^(.+?)\.each\s+do\s*\|\s*([A-Za-z_][\w]*)\s*\|$/s.exec(s)))
      return b.openFor(mm[2] ?? mm[3]!, mm[1]!);
    if (/^}\)$/.test(s) || s === "end") return b.close("for", s);
    if (s === "break" || s === "continue") return b.push({ kind: s });
    if (/^(?:const|let|var)?\s*\$?[A-Za-z_][\w]*\s*=(?![=>])/.test(s)) {
      const a = parseAssign(s, lang);
      return b.push({ kind: "set", name: a.name,
        expr: parseTemplateExpr(a.expr, lang, losses) });
    }
    if (/^(?:case|when|begin|rescue|ensure|switch|try|catch|function|class|return|yield|render)\b/.test(s) ||
        /\binclude\s*\(/.test(s))
      return b.nativeTag(`${lang}/${s.split(/[\s(]/)[0]}`,
        `host statement "${s.slice(0, 40)}" is native-only in this subset`, raw);
    throw new Error(`${lang}: unsupported scriptlet "${s.slice(0, 60)}"`);
  };
  while ((m = re.exec(source))) {
    b.text(source.slice(last, m.index));
    last = m.index + m[0].length;
    const sigil = m[1] ?? "", body = (m[2] ?? m[4] ?? "").trim();
    if (b.skipping) { if (body === "}" || body === "end") stmt(body); continue; }
    if (sigil === "#") b.push({ kind: "comment", text: body });
    else if (sigil === "=" || sigil === "-") {
      if (/^render\b/.test(body) || /\binclude\s*\(/.test(body))
        b.nativeTag(`${lang}/render`, "partial rendering is native-only (no include graph in IR)", m[0]);
      else b.interp(body, sigil === "-");
    } else if (body) {
      // a scriptlet may hold several ;-separated simple statements
      for (const part of splitTop(body, [";"])?.parts ?? [body]) stmt(part);
    }
  }
  b.text(source.slice(last));
  return liftTemplate(b.finish(), losses);
}

// ------------------------------------------------------------------- Blade
const BLADE_T2_BLOCKS: Record<string, string> = {
  section: "endsection", component: "endcomponent", slot: "endslot",
  push: "endpush", prepend: "endprepend", once: "endonce",
  verbatim: "endverbatim", forelse: "endforelse", switch: "endswitch",
  auth: "endauth", guest: "endguest", can: "endcan", cannot: "endcannot",
  env: "endenv", production: "endproduction", error: "enderror",
};
const BLADE_T2_TAGS = ["extends", "include", "includeIf", "includeWhen",
  "includeFirst", "yield", "csrf", "method", "stack", "vite", "livewire",
  "props", "aware", "inject", "parent", "show", "stop", "append",
  "overwrite", "json", "class", "style", "checked", "selected", "disabled",
  "readonly", "required", "dump", "dd", "lang", "choice", "each"];

/** Balanced (...) starting at index i (which points at "("). */
function balancedParens(src: string, i: number): { inner: string; end: number } {
  let depth = 0, quote = "";
  for (let j = i; j < src.length; j++) {
    const c = src[j]!;
    if (quote) { if (c === "\\") j++; else if (c === quote) quote = ""; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0)
      return { inner: src.slice(i + 1, j), end: j + 1 };
  }
  throw new Error("unbalanced parentheses in directive");
}

function liftBlade(source: string) {
  const losses = new Losses();
  const b = new Builder("blade", losses);
  const re = /\{\{--([\s\S]*?)--\}\}|\{!!([\s\S]*?)!!\}|\{\{([\s\S]*?)\}\}|@@|@([A-Za-z]+)/g;
  let last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    b.text(source.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[0] === "@@") { b.text("@"); continue; }
    if (m[1] !== undefined) { b.push({ kind: "comment", text: m[1].trim() }); continue; }
    if (m[2] !== undefined) { if (!b.skipping) b.interp(m[2], true); continue; }
    if (m[3] !== undefined) { if (!b.skipping) b.interp(m[3], false); continue; }
    const dir = m[4]!;
    let arg = "";
    if (source[last] === "(") {
      const bp = balancedParens(source, last);
      arg = bp.inner; re.lastIndex = bp.end; last = bp.end;
    }
    if (b.closeSkip(dir)) continue;
    if (b.skipping) continue;
    switch (dir) {
      case "if": b.openIf(arg); break;
      case "elseif": b.elif(arg); break;
      case "else": b.else(); break;
      case "endif": case "endisset": case "endempty": b.close("if", dir); break;
      case "isset":
        b.stack.push({ kind: "if", branches: [{ cond:
          call("defined", [parseTemplateExpr(arg, "blade", losses)]), body: [] }] });
        break;
      case "empty":
        b.stack.push({ kind: "if", branches: [{ cond:
          call("empty", [parseTemplateExpr(arg, "blade", losses)]), body: [] }] });
        break;
      case "foreach": {
        const h = parseForHeader(arg, "blade");
        b.openFor(h.var, h.iter);
        break;
      }
      case "endforeach": b.close("for", dir); break;
      case "for": {
        const fm = /^\s*\$?([A-Za-z_][\w]*)\s*=\s*(.+?)\s*;\s*\$?\1\s*(<=|<)\s*(.+?)\s*;\s*\$?\1\+\+\s*$/.exec(arg);
        if (!fm) throw new Error(`blade: unsupported @for header "${arg}"`);
        b.stack.push({ kind: "for", var: fm[1]!, body: [], iter: call("range", [
          parseTemplateExpr(fm[2]!, "blade", losses),
          fm[3] === "<="
            ? parseTemplateExpr(fm[4]!, "blade", losses)
            : { kind: "binary", op: "-", right: { kind: "int", value: 1 },
                left: parseTemplateExpr(fm[4]!, "blade", losses) }]) });
        break;
      }
      case "endfor": b.close("for", dir); break;
      case "while": b.openWhile(arg); break;
      case "endwhile": b.close("while", dir); break;
      case "break": b.push({ kind: "break" }); break;
      case "continue": b.push({ kind: "continue" }); break;
      case "php": {
        if (!arg) {
          b.skipBlock("blade/php", "@php block is native-only in this subset",
            "endphp", m[0]);
          break;
        }
        const a = parseAssign(arg, "blade");
        b.push({ kind: "set", name: a.name,
          expr: parseTemplateExpr(a.expr, "blade", losses) });
        break;
      }
      default:
        if (BLADE_T2_BLOCKS[dir])
          b.skipBlock(`blade/${dir}`, `@${dir} is native-only in this subset`,
            BLADE_T2_BLOCKS[dir]!, m[0]);
        else if (BLADE_T2_TAGS.includes(dir))
          b.nativeTag(`blade/${dir}`, `@${dir} is native-only in this subset`, m[0]);
        else b.text(m[0] + (arg ? `(${arg})` : "")); // @media, emails, CSS
    }
  }
  b.text(source.slice(last));
  return liftTemplate(b.finish(), losses);
}

// ------------------------------------------------------------------ Smarty
function liftSmarty(source: string) {
  const losses = new Losses();
  const b = new Builder("smarty", losses);
  const re = /\{\*([\s\S]*?)\*\}|\{literal\}([\s\S]*?)\{\/literal\}|\{(\/?)([A-Za-z_][\w]*|\$[^\s{}]*)([^}]*)\}/g;
  let last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    b.text(source.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1] !== undefined) { b.push({ kind: "comment", text: m[1].trim() }); continue; }
    if (m[2] !== undefined) { b.text(m[2]); continue; }
    const closing = m[3] === "/", kw = m[4]!, arg = (m[5] ?? "").trim();
    if (closing && b.closeSkip(kw)) continue;
    if (b.skipping) continue;
    if (kw.startsWith("$")) { b.interp(kw + arg, true); continue; }
    if (closing) {
      b.close(kw === "if" ? "if" : kw === "while" ? "while" : "for", `/${kw}`);
      continue;
    }
    switch (kw) {
      case "if": b.openIf(arg); break;
      case "elseif": b.elif(arg); break;
      case "else": case "foreachelse": b.else(); break;
      case "foreach": {
        const h = parseForHeader(arg, "smarty");
        b.openFor(h.var, h.iter);
        break;
      }
      case "for": {
        const fm = /^\s*\$?([A-Za-z_][\w]*)\s*=\s*(.+?)\s+to\s+(.+)$/.exec(arg);
        if (!fm) throw new Error(`smarty: unsupported {for ${arg}}`);
        b.stack.push({ kind: "for", var: fm[1]!, body: [], iter: call("range", [
          parseTemplateExpr(fm[2]!, "smarty", losses),
          parseTemplateExpr(fm[3]!, "smarty", losses)]) });
        break;
      }
      case "while": b.openWhile(arg); break;
      case "assign": {
        const am = /var\s*=\s*"?([A-Za-z_][\w]*)"?\s+value\s*=\s*(.+)$/.exec(arg) ??
          /^([A-Za-z_][\w]*)\s*=\s*(.+)$/.exec(arg);
        if (!am) throw new Error(`smarty: unsupported {assign ${arg}}`);
        b.push({ kind: "set", name: am[1]!,
          expr: parseTemplateExpr(am[2]!, "smarty", losses) });
        break;
      }
      case "break": b.push({ kind: "break" }); break;
      case "continue": b.push({ kind: "continue" }); break;
      case "include": case "extends": case "config_load":
        b.nativeTag(`smarty/${kw}`, `{${kw}} is native-only in this subset`, m[0]);
        break;
      case "block": case "function": case "capture": case "section":
        b.skipBlock(`smarty/${kw}`, `{${kw}} is native-only in this subset`, kw, m[0]);
        break;
      default:
        // {counter}, {html_options}, plugin calls: function-style output
        if (arg && !arg.includes("="))
          b.nativeTag(`smarty/${kw}`, `Smarty plugin {${kw}} is native-only in this subset`, m[0]);
        else b.text(m[0]); // JS/CSS braces that are not Smarty tags
    }
  }
  b.text(source.slice(last));
  return liftTemplate(b.finish(), losses);
}

// ---------------------------------------------------------------- Velocity
function liftVelocity(source: string) {
  const losses = new Losses();
  const b = new Builder("velocity", losses);
  const re = /#\*([\s\S]*?)\*#|##([^\n]*)|#([A-Za-z]+)|\$\{([^}]*)\}|\$!?(?:[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*(?:\([^)]*\))?)*)/g;
  let last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    b.text(source.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1] !== undefined || m[2] !== undefined) {
      b.push({ kind: "comment", text: (m[1] ?? m[2])!.trim() });
      continue;
    }
    if (m[3] === undefined) { // $ref / ${ref} — Velocity does not escape
      if (!b.skipping) b.interp(m[4] ?? m[0].slice(1).replace(/^!/, ""), true);
      continue;
    }
    const dir = m[3];
    let arg = "";
    if (source[last] === "(") {
      const bp = balancedParens(source, last);
      arg = bp.inner; re.lastIndex = bp.end; last = bp.end;
    }
    if (b.skipping) {
      if (dir === "end") b.stack.pop();
      continue;
    }
    switch (dir) {
      case "if": b.openIf(arg); break;
      case "elseif": b.elif(arg); break;
      case "else": case "foreachelse": b.else(); break;
      case "foreach": {
        const h = parseForHeader(arg, "velocity");
        b.openFor(h.var, h.iter);
        break;
      }
      case "set": {
        const a = parseAssign(arg, "velocity");
        b.push({ kind: "set", name: a.name,
          expr: parseTemplateExpr(a.expr, "velocity", losses) });
        break;
      }
      case "break": b.push({ kind: "break" }); break;
      case "end": {
        const f = b.stack[b.stack.length - 1]!;
        b.close(f.kind === "for" ? "for" : "if", "#end");
        break;
      }
      case "macro": case "define":
        b.skipBlock(`velocity/${dir}`, `#${dir} is native-only in this subset`, "end", m[0]);
        break;
      case "parse": case "include": case "evaluate": case "stop":
        b.nativeTag(`velocity/${dir}`, `#${dir} is native-only in this subset`, m[0]);
        break;
      default: b.text(m[0] + (arg ? `(${arg})` : ""));
    }
  }
  b.text(source.slice(last));
  return liftTemplate(b.finish(), losses);
}

// -------------------------------------------------------------- FreeMarker
function liftFreemarker(source: string) {
  const losses = new Losses();
  const b = new Builder("freemarker", losses);
  const re = /<#--([\s\S]*?)-->|<\/#([A-Za-z]+)\s*>|<#([A-Za-z]+)([^>]*)>|\$\{([^}]*)\}|<@([A-Za-z_][\w.]*)/g;
  let last = 0, m: RegExpExecArray | null;
  const fmExpr = (src: string): Expr => {
    // ?builtin / ?? / !default surface
    let s = src.trim();
    const builtin = /^(.+?)\?([A-Za-z_]+)(?:\((.*)\))?$/.exec(s);
    if (builtin && !s.includes("??"))
      return call(FILTER_ALIAS[builtin[2]!] ?? builtin[2]!,
        [fmExpr(builtin[1]!),
         ...(builtin[3] ? [parseTemplateExpr(builtin[3], "freemarker", losses)] : [])]);
    if (s.endsWith("??"))
      return call("defined", [fmExpr(s.slice(0, -2))]);
    const def = splitTop(s, ["!"]);
    if (def && def.parts.length === 2 && def.parts[1]!.trim())
      return call("coalesce", def.parts.map((p) => fmExpr(p)));
    return parseTemplateExpr(s, "freemarker", losses);
  };
  while ((m = re.exec(source))) {
    b.text(source.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1] !== undefined) { b.push({ kind: "comment", text: m[1].trim() }); continue; }
    if (m[6] !== undefined) {
      b.nativeTag("freemarker/user-directive",
        `<@${m[6]}> user directive is native-only in this subset`, m[0]);
      continue;
    }
    if (m[5] !== undefined) {
      if (!b.skipping) {
        const { expr, raw } = unwrapRaw(fmExpr(m[5]));
        // ${} escaping depends on output format; subset assumes autoescape
        b.push({ kind: "interp", expr, raw });
      }
      continue;
    }
    const closing = m[2] !== undefined;
    const dir = (m[2] ?? m[3])!, arg = (m[4] ?? "").trim().replace(/\/$/, "");
    if (closing && b.closeSkip(dir)) continue;
    if (b.skipping) continue;
    if (closing) {
      b.close(dir === "if" ? "if" : "for", `</#${dir}>`);
      continue;
    }
    switch (dir) {
      case "if": b.stack.push({ kind: "if", branches: [{ cond: fmExpr(arg), body: [] }] }); break;
      case "elseif":
        b.stack[b.stack.length - 1]!.kind === "if"
          ? (b.stack[b.stack.length - 1] as Extract<Frame, { kind: "if" }>)
              .branches.push({ cond: fmExpr(arg), body: [] })
          : (() => { throw new Error("freemarker: elseif without if"); })();
        break;
      case "else": b.else(); break;
      case "list": {
        const lm = /^(.+?)\s+as\s+([A-Za-z_][\w]*)$/.exec(arg);
        if (!lm) throw new Error(`freemarker: unsupported <#list ${arg}>`);
        b.stack.push({ kind: "for", var: lm[2]!, iter: fmExpr(lm[1]!), body: [] });
        break;
      }
      case "assign": case "local": case "global": {
        const a = parseAssign(arg, "freemarker");
        if (dir !== "assign")
          losses.t1(`freemarker/${dir}`, `<#${dir}> scope flattened to template set`);
        b.push({ kind: "set", name: a.name, expr: fmExpr(a.expr) });
        break;
      }
      case "break": b.push({ kind: "break" }); break;
      case "continue": b.push({ kind: "continue" }); break;
      case "include": case "import": case "setting": case "ftl":
        b.nativeTag(`freemarker/${dir}`, `<#${dir}> is native-only in this subset`, m[0]);
        break;
      case "macro": case "function": case "attempt": case "switch":
      case "compress": case "escape": case "noescape":
        b.skipBlock(`freemarker/${dir}`, `<#${dir}> is native-only in this subset`, dir, m[0]);
        break;
      default:
        b.nativeTag(`freemarker/${dir}`, `<#${dir}> is native-only in this subset`, m[0]);
    }
  }
  b.text(source.slice(last));
  return liftTemplate(b.finish(), losses);
}

// ------------------------------------------------------------------- Razor
function liftRazor(source: string) {
  const losses = new Losses();
  // Recursive descent over @-transitions; blocks are { … } regions whose
  // content is itself Razor markup.
  function parse(src: string): TNode[] {
    const nodes: TNode[] = [];
    let i = 0, textStart = 0;
    const flush = (end: number) => {
      if (end > textStart) nodes.push({ kind: "text", text: src.slice(textStart, end) });
    };
    const block = (openBrace: number): { body: TNode[]; end: number } => {
      let depth = 0, j = openBrace;
      for (; j < src.length; j++) {
        if (src[j] === "{") depth++;
        else if (src[j] === "}" && --depth === 0) break;
      }
      if (depth !== 0) throw new Error("razor: unbalanced { } block");
      return { body: parse(src.slice(openBrace + 1, j)), end: j + 1 };
    };
    const skipWs = (j: number) => { while (/\s/.test(src[j] ?? "")) j++; return j; };
    while (i < src.length) {
      if (src[i] !== "@") { i++; continue; }
      const rest = src.slice(i);
      let m: RegExpExecArray | null;
      if (rest.startsWith("@@")) { flush(i); nodes.push({ kind: "text", text: "@" }); i += 2; textStart = i; continue; }
      if ((m = /^@\*([\s\S]*?)\*@/.exec(rest))) {
        flush(i); nodes.push({ kind: "comment", text: m[1]!.trim() });
        i += m[0].length; textStart = i; continue;
      }
      if (rest.startsWith("@{")) {
        flush(i);
        const { end } = block(i + 1);
        const code = src.slice(i + 2, end - 1);
        for (const part of splitTop(code, [";"])?.parts ?? [code]) {
          const s = part.trim();
          if (!s) continue;
          if (/^(?:var|int|string|bool|double|decimal|long|float)\s+[A-Za-z_][\w]*\s*=/.test(s)) {
            const a = parseAssign(s.replace(/^[A-Za-z_][\w<>\[\]]*\s+/, ""), "razor");
            nodes.push({ kind: "set", name: a.name,
              expr: parseTemplateExpr(a.expr, "razor", losses) });
          } else {
            losses.t2("razor/code-block",
              `C# statement "${s.slice(0, 40)}" in @{ } is native-only in this subset`);
            nodes.push({ kind: "native", source: s });
          }
        }
        i = end; textStart = i; continue;
      }
      if ((m = /^@(if|foreach|for|while)\s*\(/.exec(rest))) {
        flush(i);
        const kw = m[1]!;
        const bp = balancedParens(src, i + m[0].length - 1);
        let j = skipWs(bp.end);
        if (src[j] !== "{") throw new Error(`razor: @${kw} without { } block`);
        const first = block(j);
        j = first.end;
        if (kw === "if") {
          const branches = [{ cond: parseTemplateExpr(bp.inner, "razor", losses),
            body: first.body }];
          let els: TNode[] | undefined;
          for (;;) {
            const k = skipWs(j);
            const em = /^else\s+if\s*\(/.exec(src.slice(k));
            if (em) {
              const ebp = balancedParens(src, k + em[0].length - 1);
              const bstart = skipWs(ebp.end);
              const blk = block(bstart);
              branches.push({ cond: parseTemplateExpr(ebp.inner, "razor", losses),
                body: blk.body });
              j = blk.end; continue;
            }
            if (/^else\s*\{/.test(src.slice(k))) {
              const blk = block(src.indexOf("{", k));
              els = blk.body; j = blk.end;
            }
            break;
          }
          nodes.push({ kind: "if", branches, else: els });
        } else if (kw === "foreach") {
          const h = parseForHeader(bp.inner.replace(/\s+in\s+/, " in "), "razor");
          nodes.push({ kind: "for", var: h.var,
            iter: parseTemplateExpr(h.iter, "razor", losses), body: first.body });
        } else if (kw === "while") {
          nodes.push({ kind: "while",
            cond: parseTemplateExpr(bp.inner, "razor", losses), body: first.body });
        } else {
          const fm = /^\s*(?:var|int)\s+([A-Za-z_][\w]*)\s*=\s*(.+?)\s*;\s*\1\s*(<=|<)\s*(.+?)\s*;\s*\1\+\+\s*$/.exec(bp.inner);
          if (!fm) throw new Error(`razor: unsupported @for header "${bp.inner}"`);
          nodes.push({ kind: "for", var: fm[1]!, body: first.body,
            iter: call("range", [parseTemplateExpr(fm[2]!, "razor", losses),
              fm[3] === "<=" ? parseTemplateExpr(fm[4]!, "razor", losses)
                : { kind: "binary", op: "-", right: { kind: "int", value: 1 },
                    left: parseTemplateExpr(fm[4]!, "razor", losses) }]) });
        }
        i = j; textStart = i; continue;
      }
      if ((m = /^@(section|functions|code|switch)\b/.exec(rest))) {
        flush(i);
        losses.t2(`razor/${m[1]}`, `@${m[1]} is native-only in this subset`);
        nodes.push({ kind: "native", source: m[0] });
        const brace = src.indexOf("{", i);
        i = brace >= 0 ? block(brace).end : i + m[0].length;
        textStart = i; continue;
      }
      if ((m = /^@(model|using|inject|page|namespace|layout|addTagHelper|removeTagHelper)\b[^\n]*/.exec(rest))) {
        flush(i);
        losses.t1(`razor/${m[1]}`, `@${m[1]} directive dropped; page type/host wiring is not in IR`);
        i += m[0].length; textStart = i; continue;
      }
      if ((m = /^@Html\.Raw\s*\(/.exec(rest))) {
        flush(i);
        const bp = balancedParens(src, i + m[0].length - 1);
        nodes.push({ kind: "interp", raw: true,
          expr: parseTemplateExpr(bp.inner, "razor", losses) });
        i = bp.end; textStart = i; continue;
      }
      if (rest.startsWith("@(")) {
        flush(i);
        const bp = balancedParens(src, i + 1);
        nodes.push({ kind: "interp", raw: false,
          expr: parseTemplateExpr(bp.inner, "razor", losses) });
        i = bp.end; textStart = i; continue;
      }
      if ((m = /^@([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*)/.exec(rest))) {
        // implicit expression; a following (...) is a call
        flush(i);
        let exprSrc = m[1]!, end = i + m[0].length;
        if (src[end] === "(") {
          const bp = balancedParens(src, end);
          exprSrc += `(${bp.inner})`; end = bp.end;
        }
        nodes.push({ kind: "interp", raw: false,
          expr: parseTemplateExpr(exprSrc, "razor", losses) });
        i = end; textStart = i; continue;
      }
      i++; // lone @ in text (email etc.)
    }
    flush(src.length);
    return tidy(nodes);
  }
  return liftTemplate(parse(source), losses);
}

// --------------------------------------------------------------- Thymeleaf
function liftThymeleaf(source: string) {
  const losses = new Losses();
  type El = { tag: string; attrs: string; children: (El | string)[]; selfClose: boolean };
  const roots: (El | string)[] = [];
  const stack: El[] = [];
  const re = /<!--([\s\S]*?)-->|<(\/?)([A-Za-z][\w:-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>/g;
  let last = 0, m: RegExpExecArray | null;
  const add = (n: El | string) =>
    (stack[stack.length - 1]?.children ?? roots).push(n);
  while ((m = re.exec(source))) {
    if (m.index > last) add(source.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1] !== undefined) { add(`\u0002comment:${m[1].trim()}`); continue; }
    const [, , closing, tag, attrs, selfClose] = m as unknown as
      [string, string, string, string, string, string];
    if (closing) {
      // pop to the matching open tag (tolerant of optional closes)
      for (let k = stack.length - 1; k >= 0; k--)
        if (stack[k]!.tag === tag) { stack.length = k; break; }
      continue;
    }
    const el: El = { tag: tag!, attrs: attrs ?? "", children: [],
      selfClose: selfClose === "/" || /^(br|hr|img|input|meta|link|area|base|col|embed|source|track|wbr)$/.test(tag!) };
    add(el);
    if (!el.selfClose) stack.push(el);
  }
  if (last < source.length) add(source.slice(last));

  const thAttr = (attrs: string, nameAttr: string): string | null => {
    const mm = new RegExp(`\\bth:${nameAttr}\\s*=\\s*"([^"]*)"`).exec(attrs) ??
      new RegExp(`\\bth:${nameAttr}\\s*=\\s*'([^']*)'`).exec(attrs);
    return mm ? mm[1]! : null;
  };
  const stripTh = (attrs: string) =>
    attrs.replace(/\s+th:[\w-]+\s*=\s*(?:"[^"]*"|'[^']*')/g, "");
  const unwrap = (v: string): string => {
    const mm = /^\$\{([\s\S]*)\}$/.exec(v.trim());
    if (!mm)
      throw new Error(`thymeleaf: unsupported expression "${v}" (only \${…} in subset)`);
    return mm[1]!;
  };
  const inlineText = (t: string): TNode[] => {
    const out: TNode[] = [];
    const ire = /\[\[\$\{([^}]*)\}\]\]|\[\(\$\{([^}]*)\}\)\]/g;
    let l = 0, im: RegExpExecArray | null;
    while ((im = ire.exec(t))) {
      if (im.index > l) out.push({ kind: "text", text: t.slice(l, im.index) });
      out.push({ kind: "interp", raw: im[2] !== undefined,
        expr: parseTemplateExpr((im[1] ?? im[2])!, "thymeleaf", losses) });
      l = im.index + im[0].length;
    }
    if (l < t.length) out.push({ kind: "text", text: t.slice(l) });
    return out;
  };
  const convert = (nodes: (El | string)[]): TNode[] => {
    const out: TNode[] = [];
    for (const n of nodes) {
      if (typeof n === "string") {
        if (n.startsWith("\u0002comment:"))
          out.push({ kind: "comment", text: n.slice(9) });
        else out.push(...inlineText(n));
        continue;
      }
      const thNames = [...n.attrs.matchAll(/\bth:([\w-]+)\s*=/g)].map((x) => x[1]!);
      const known = ["text", "utext", "if", "unless", "each", "with"];
      const unknown = thNames.filter((t) => !known.includes(t));
      if (unknown.length) {
        losses.t2(`thymeleaf/th-${unknown[0]}`,
          `th:${unknown[0]} is native-only in this subset`);
        out.push({ kind: "native", source: `<${n.tag} th:${unknown[0]}>` });
        continue;
      }
      let inner: TNode[];
      const textAttr = thAttr(n.attrs, "text");
      const utextAttr = thAttr(n.attrs, "utext");
      if (textAttr !== null || utextAttr !== null) {
        inner = [{ kind: "interp", raw: utextAttr !== null,
          expr: parseTemplateExpr(unwrap((textAttr ?? utextAttr)!), "thymeleaf", losses) }];
        const placeholder = n.children.filter((c) => typeof c === "string").join("").trim();
        if (placeholder)
          losses.t1("thymeleaf/placeholder",
            `static placeholder text "${placeholder.slice(0, 30)}" inside th:text element dropped`);
      } else inner = convert(n.children);
      let wrapped: TNode[];
      if (n.tag === "th:block") wrapped = inner;
      else {
        const open = `<${n.tag}${stripTh(n.attrs)}${n.selfClose ? " /" : ""}>`;
        wrapped = n.selfClose
          ? [{ kind: "text", text: open }]
          : [{ kind: "text", text: open }, ...inner,
             { kind: "text", text: `</${n.tag}>` }];
      }
      const withAttr = thAttr(n.attrs, "with");
      if (withAttr !== null) {
        const sets: TNode[] = (splitTop(withAttr, [","])?.parts ?? [withAttr])
          .map((part) => {
            const a = parseAssign(part.replace(/=\$\{/, "=${"), "thymeleaf");
            return { kind: "set", name: a.name,
              expr: parseTemplateExpr(unwrap(a.expr), "thymeleaf", losses) } as TNode;
          });
        wrapped = [...sets, ...wrapped];
        losses.t1("thymeleaf/with-scope", "th:with scope flattened to preceding sets");
      }
      const eachAttr = thAttr(n.attrs, "each");
      if (eachAttr !== null) {
        const em = /^\s*([A-Za-z_][\w]*)\s*(?:,\s*([A-Za-z_][\w]*))?\s*:\s*(.+)$/s.exec(eachAttr);
        if (!em) throw new Error(`thymeleaf: unsupported th:each "${eachAttr}"`);
        if (em[2])
          losses.t1("thymeleaf/each-status", "th:each status variable dropped");
        wrapped = [{ kind: "for", var: em[1]!,
          iter: parseTemplateExpr(unwrap(em[3]!), "thymeleaf", losses),
          body: wrapped }];
      }
      const ifAttr = thAttr(n.attrs, "if");
      const unlessAttr = thAttr(n.attrs, "unless");
      if (ifAttr !== null)
        wrapped = [{ kind: "if", branches: [{ cond:
          parseTemplateExpr(unwrap(ifAttr), "thymeleaf", losses), body: wrapped }] }];
      if (unlessAttr !== null)
        wrapped = [{ kind: "if", branches: [{ cond:
          not(parseTemplateExpr(unwrap(unlessAttr), "thymeleaf", losses)), body: wrapped }] }];
      out.push(...wrapped);
    }
    // merge adjacent if(c) / if(!c) into if/else (our own emit shape)
    const merged: TNode[] = [];
    for (const n of tidy(out)) {
      const prev = merged[merged.length - 1];
      if (n.kind === "if" && prev?.kind === "if" && !prev.else &&
          prev.branches.length === 1 && n.branches.length === 1 &&
          n.branches[0]!.cond.kind === "unary" &&
          JSON.stringify((n.branches[0]!.cond as Extract<Expr, { kind: "unary" }>).expr) ===
            JSON.stringify(prev.branches[0]!.cond)) {
        prev.else = n.branches[0]!.body;
      } else merged.push(n);
    }
    return merged;
  };
  return liftTemplate(convert(roots), losses);
}

// ---------------------------------------------------------- Pug/Haml/Slim
type Line = { indent: number; text: string; children: Line[] };
function indentTree(source: string): Line[] {
  const roots: Line[] = [];
  const stack: Line[] = [];
  for (const raw of source.split("\n")) {
    if (!raw.trim()) continue;
    const indent = raw.length - raw.trimStart().length;
    const line: Line = { indent, text: raw.trim(), children: [] };
    while (stack.length && stack[stack.length - 1]!.indent >= indent) stack.pop();
    (stack[stack.length - 1]?.children ?? roots).push(line);
    stack.push(line);
  }
  return roots;
}
const VOID_TAGS = new Set(["br", "hr", "img", "input", "meta", "link",
  "area", "base", "col", "embed", "source", "track", "wbr"]);

/** Text with #{expr} / !{expr} interpolation (Pug/Haml/Slim). */
function interpText(t: string, lang: string, losses: Losses): TNode[] {
  const out: TNode[] = [];
  const re = /([#!])\{([^}]*)\}/g;
  let l = 0, m: RegExpExecArray | null;
  while ((m = re.exec(t))) {
    if (m.index > l) out.push({ kind: "text", text: t.slice(l, m.index) });
    out.push({ kind: "interp", raw: m[1] === "!",
      expr: parseTemplateExpr(m[2]!, lang, losses) });
    l = m.index + m[0].length;
  }
  if (l < t.length) out.push({ kind: "text", text: t.slice(l) });
  return out;
}

function elementNodes(tag: string, attrs: string, content: TNode[],
  children: TNode[]): TNode[] {
  const open = `<${tag}${attrs ? " " + attrs : ""}${VOID_TAGS.has(tag) ? " /" : ""}>`;
  if (VOID_TAGS.has(tag)) return [{ kind: "text", text: open + "\n" }];
  return [{ kind: "text", text: open }, ...content, ...children,
    { kind: "text", text: `</${tag}>\n` }];
}

/** attr list -> HTML attr string; dynamic values become interp nodes
 *  spliced into the open tag via a placeholder-free node sequence. */
function attrsToNodes(
  pairs: { key: string; value?: string; expr?: string }[],
  lang: string, losses: Losses,
): { text: string; dyn: Map<string, Expr> } {
  const dyn = new Map<string, Expr>();
  const parts = pairs.map((p, i) => {
    if (p.expr !== undefined) {
      const ph = `\u0003${i}\u0003`;
      dyn.set(ph, parseTemplateExpr(p.expr, lang, losses));
      return `${p.key}="${ph}"`;
    }
    return p.value !== undefined ? `${p.key}="${p.value}"` : p.key;
  });
  return { text: parts.join(" "), dyn };
}
function spliceAttrs(nodes: TNode[], dyn: Map<string, Expr>): TNode[] {
  if (!dyn.size) return nodes;
  const out: TNode[] = [];
  for (const n of nodes) {
    if (n.kind !== "text") { out.push(n); continue; }
    let rest = n.text;
    for (const [ph, expr] of dyn) {
      const at = rest.indexOf(ph);
      if (at < 0) continue;
      if (at > 0) out.push({ kind: "text", text: rest.slice(0, at) });
      out.push({ kind: "interp", expr, raw: false });
      rest = rest.slice(at + ph.length);
    }
    if (rest) out.push({ kind: "text", text: rest });
  }
  return out;
}

function liftIndent(source: string, lang: "pug" | "haml" | "slim") {
  const losses = new Losses();
  const convertLines = (lines: Line[]): TNode[] => {
    const out: TNode[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!, t = line.text;
      const kids = () => convertLines(line.children);
      let m: RegExpExecArray | null;
      // control flow shared shapes
      if ((m = /^(?:- )?(?:if|unless)\s+(.+)$/.exec(t)) &&
          (lang !== "pug" || !t.startsWith("- ") || true)) {
        const cond = parseTemplateExpr(m[1]!, lang, losses);
        const branches = [{ cond: t.includes("unless") ? not(cond) : cond,
          body: kids() }];
        let els: TNode[] | undefined;
        while (i + 1 < lines.length &&
               /^(?:- )?(?:else if|elsif|else)\b/.test(lines[i + 1]!.text)) {
          const nt = lines[++i]!.text;
          const em = /^(?:- )?(?:else if|elsif)\s+(.+)$/.exec(nt);
          if (em) branches.push({ cond: parseTemplateExpr(em[1]!, lang, losses),
            body: convertLines(lines[i]!.children) });
          else els = convertLines(lines[i]!.children);
        }
        out.push({ kind: "if", branches, else: els });
        continue;
      }
      if ((m = /^each\s+([A-Za-z_][\w]*)(?:\s*,\s*([A-Za-z_][\w]*))?\s+in\s+(.+)$/.exec(t)) && lang === "pug") {
        if (m[2]) losses.t1("pug/each-index", "each index variable dropped");
        out.push({ kind: "for", var: m[1]!,
          iter: parseTemplateExpr(m[3]!, lang, losses), body: kids() });
        continue;
      }
      if ((m = /^- (.+?)\.each\s+do\s*\|\s*([A-Za-z_][\w]*)\s*\|$/.exec(t))) {
        out.push({ kind: "for", var: m[2]!,
          iter: parseTemplateExpr(m[1]!, lang, losses), body: kids() });
        continue;
      }
      if ((m = /^(?:- )?while\s+(.+)$/.exec(t))) {
        out.push({ kind: "while", cond: parseTemplateExpr(m[1]!, lang, losses),
          body: kids() });
        continue;
      }
      if ((m = /^for\s+([A-Za-z_][\w]*)\s+in\s+(.+)$/.exec(t)) && lang === "pug") {
        out.push({ kind: "for", var: m[1]!,
          iter: parseTemplateExpr(m[2]!, lang, losses), body: kids() });
        continue;
      }
      if (/^(?:- )?(?:break|continue)$/.test(t)) {
        out.push({ kind: t.includes("break") ? "break" : "continue" });
        continue;
      }
      if ((m = /^- (?:var|let|const)?\s*([A-Za-z_][\w]*)\s*=(?![=>])\s*(.+)$/.exec(t))) {
        out.push({ kind: "set", name: m[1]!,
          expr: parseTemplateExpr(m[2]!, lang, losses) });
        out.push(...kids());
        continue;
      }
      if (/^(?:doctype|!!!)/.test(t)) {
        out.push({ kind: "text", text: "<!DOCTYPE html>\n" });
        continue;
      }
      if (/^(?:\/\/-?|\/)\s/.test(t) || t.startsWith("//") ||
          (lang !== "pug" && t.startsWith("/"))) {
        out.push({ kind: "comment", text: t.replace(/^(?:\/\/-?|\/)\s?/, "") });
        continue;
      }
      if ((m = /^(mixin|include|extends|block|append|prepend|case|when|filter|yield|render|partial)\b/.exec(t)) ||
          (lang === "haml" && t.startsWith(":"))) {
        const kw = m?.[1] ?? "filter";
        losses.t2(`${lang}/${kw}`, `${kw} is native-only in this subset`);
        out.push({ kind: "native", source: t });
        continue;
      }
      if ((m = /^(!=|==|=)\s*(.+)$/.exec(t))) {
        if (/^render\b/.test(m[2]!)) {
          losses.t2(`${lang}/render`, "partial rendering is native-only");
          out.push({ kind: "native", source: t });
        } else
          out.push({ kind: "interp", raw: m[1] !== "=",
            expr: parseTemplateExpr(m[2]!, lang, losses) },
            { kind: "text", text: "\n" });
        out.push(...kids());
        continue;
      }
      if (t.startsWith("|")) {
        out.push(...interpText(t.slice(1).replace(/^ /, ""), lang, losses),
          { kind: "text", text: "\n" });
        out.push(...kids());
        continue;
      }
      // element line
      const el = parseElementLine(t, lang, losses);
      if (el) {
        const content = el.content
          ? [...interpText(el.content, lang, losses)] : [];
        const nodes = elementNodes(el.tag, el.attrs.text, content, kids());
        out.push(...spliceAttrs(nodes, el.attrs.dyn));
        continue;
      }
      // plain text line
      out.push(...interpText(t, lang, losses), { kind: "text", text: "\n" });
      out.push(...kids());
    }
    return tidy(out);
  };
  return liftTemplate(convertLines(indentTree(source)), losses);
}

function parseElementLine(t: string, lang: "pug" | "haml" | "slim",
  losses: Losses):
  { tag: string; attrs: { text: string; dyn: Map<string, Expr> };
    content: string } | null {
  const pairs: { key: string; value?: string; expr?: string }[] = [];
  let tag = "", rest = "";
  if (lang === "haml") {
    const m = /^%([A-Za-z][\w-]*)((?:[.#][\w-]+)*)(\{.*\})?\s*(.*)$/.exec(t) ??
      /^([.#][\w-]+(?:[.#][\w-]+)*)(\{.*\})?\s*(.*)$/.exec(t);
    if (!m) return null;
    if (m.length === 5) { tag = m[1]!; rest = m[4]!; addShorthand(pairs, m[2]!);
      if (m[3]) addHashAttrs(pairs, m[3]); }
    else { tag = "div"; rest = m[3]!; addShorthand(pairs, m[1]!);
      if (m[2]) addHashAttrs(pairs, m[2]); }
    if (rest.startsWith("!=")) rest = `!{${rest.slice(2).trim()}}`;
    else if (rest.startsWith("=")) rest = `#{${rest.slice(1).trim()}}`;
  } else if (lang === "pug") {
    const m = /^([A-Za-z][\w-]*)?((?:[.#][\w-]+)*)/.exec(t);
    if (!m || (!m[1] && !m[2])) return null;
    tag = m[1] ?? "div";
    addShorthand(pairs, m[2] ?? "");
    rest = t.slice(m[0].length);
    if (rest.startsWith("(")) {
      const bp = balancedParens(rest, 0);
      for (const part of splitTop(bp.inner, [","])?.parts ?? [bp.inner]) {
        const am = /^\s*([\w-]+)\s*(?:=\s*(.+))?$/.exec(part);
        if (!am) continue;
        const v = am[2]?.trim();
        if (v === undefined) pairs.push({ key: am[1]! });
        else if (/^"[^"]*"$/.test(v) || /^'[^']*'$/.test(v))
          pairs.push({ key: am[1]!, value: v.slice(1, -1) });
        else pairs.push({ key: am[1]!, expr: v });
      }
      rest = rest.slice(bp.end);
    }
    rest = rest.trimStart();
    if (rest.startsWith("!=")) rest = `!{${rest.slice(2).trim()}}`;
    else if (rest.startsWith("=")) rest = `#{${rest.slice(1).trim()}}`;
  } else { // slim: tag.class#id attr="v" attr=expr content
    const m = /^([A-Za-z][\w-]*)((?:[.#][\w-]+)*)\s*(.*)$/.exec(t) ??
      /^([.#][\w-]+(?:[.#][\w-]+)*)\s*(.*)$/.exec(t);
    if (!m) return null;
    if (m.length === 4) { tag = m[1]!; addShorthand(pairs, m[2]!); rest = m[3]!; }
    else { tag = "div"; addShorthand(pairs, m[1]!); rest = m[2]!; }
    for (;;) {
      const am = /^([\w-]+)=("[^"]*"|'[^']*'|[^\s]+)\s*(.*)$/.exec(rest);
      if (!am) break;
      const v = am[2]!;
      if (/^["']/.test(v)) pairs.push({ key: am[1]!, value: v.slice(1, -1) });
      else pairs.push({ key: am[1]!, expr: v });
      rest = am[3]!;
    }
    if (rest.startsWith("=") || rest.startsWith("==")) {
      rest = rest.startsWith("==") ? `!{${rest.slice(2).trim()}}`
        : `#{${rest.slice(1).trim()}}`;
    }
  }
  return { tag, attrs: attrsToNodes(pairs, lang, losses), content: rest };
}
function addShorthand(pairs: { key: string; value?: string }[], s: string) {
  const classes: string[] = [];
  for (const m of s.matchAll(/([.#])([\w-]+)/g))
    if (m[1] === ".") classes.push(m[2]!);
    else pairs.push({ key: "id", value: m[2]! });
  if (classes.length) pairs.push({ key: "class", value: classes.join(" ") });
}
function addHashAttrs(pairs: { key: string; value?: string; expr?: string }[],
  hash: string) {
  const inner = hash.slice(1, -1);
  for (const part of splitTop(inner, [","])?.parts ?? [inner]) {
    const m = /^\s*(?::([\w-]+)|"([^"]+)"|([\w-]+):)\s*=>?\s*(.+)$/.exec(part) ??
      /^\s*([\w-]+):\s*(.+)$/.exec(part);
    if (!m) continue;
    const key = m[1] ?? m[2] ?? m[3] ?? m[1]!;
    const v = (m[4] ?? m[2] ?? "").trim();
    if (/^"[^"]*"$/.test(v) || /^'[^']*'$/.test(v))
      pairs.push({ key, value: v.slice(1, -1) });
    else pairs.push({ key, expr: v });
  }
}

// ----------------------------------------------------------------- emitters
const JS_EXPR: ExprCfg = { andOr: "symbol", notOp: "!", nullLit: "null",
  trueLit: "true", falseLit: "false", varPrefix: "", memberSep: ".",
  filters: false, concatOp: "+", rangeStyle: "call", definedStyle: "call",
  coalesceStyle: "??", ternary: true };
const RUBY_EXPR: ExprCfg = { ...JS_EXPR, andOr: "word", notOp: "not ",
  nullLit: "nil", rangeStyle: "dots" };
const PHP_EXPR: ExprCfg = { ...JS_EXPR, varPrefix: "$", memberSep: "->",
  concatOp: "." };

type Render = (nodes: TNode[], losses: Losses) => string;
const t2comment = (losses: Losses, lang: string, construct: string,
  msg: string, comment: (s: string) => string) => {
  losses.t2(construct, msg);
  return comment(`slop T2 ${construct}: ${msg}`);
};

function braceRender(lang: string, cfg: ExprCfg, o: {
  elif: string; assign: string; comment: (s: string) => string;
  rawInterp: (e: string) => string; escInterp: (e: string) => string;
}): Render {
  const render: Render = (nodes, losses) => nodes.map((n) => {
    const e = (x: Expr) => renderExpr(x, cfg, lang, losses);
    switch (n.kind) {
      case "text": return n.text;
      case "interp": return n.raw ? o.rawInterp(e(n.expr)) : o.escInterp(e(n.expr));
      case "comment": return o.comment(n.text);
      case "set": return `{% ${o.assign} ${n.name} = ${e(n.expr)} %}`;
      case "if":
        return n.branches.map((br, i) =>
          `{% ${i === 0 ? "if" : o.elif} ${e(br.cond)} %}${render(br.body, losses)}`).join("") +
          (n.else ? `{% else %}${render(n.else, losses)}` : "") + "{% endif %}";
      case "for":
        return `{% for ${n.var} in ${e(n.iter)} %}${render(n.body, losses)}` +
          (n.else ? `{% else %}${render(n.else, losses)}` : "") + "{% endfor %}";
      case "while":
        return t2comment(losses, lang, `${lang}/while`,
          "while loops have no form in this template language", o.comment) +
          render(n.body, losses);
      case "break": case "continue":
        if (lang === "liquid") return `{% ${n.kind} %}`;
        return t2comment(losses, lang, `${lang}/${n.kind}`,
          `${n.kind} needs a loop-controls extension`, o.comment);
      case "native":
        return t2comment(losses, lang, "native/template",
          `native template block: ${n.source}`, o.comment);
    }
  }).join("");
  return render;
}

function handlebarsRender(mustache: boolean): Render {
  const lang = mustache ? "mustache" : "handlebars";
  const cfg: ExprCfg = { ...JS_EXPR, ternary: false, coalesceStyle: "call" };
  const isPath = (e: Expr): boolean =>
    e.kind === "name" || (e.kind === "member" && isPath(e.object));
  const rewriteItem = (nodes: TNode[]): TNode[] => nodes.map((n) => {
    const rw = (e: Expr): Expr =>
      e.kind === "member" && e.object.kind === "name" && e.object.name === "item"
        ? name(e.name)
        : e.kind === "name" && e.name === "item" ? name(".")
        : e;
    switch (n.kind) {
      case "interp": return { ...n, expr: rw(n.expr) };
      case "if": return { ...n, branches: n.branches.map((br) =>
        ({ cond: rw(br.cond), body: rewriteItem(br.body) })),
        else: n.else ? rewriteItem(n.else) : undefined };
      case "for": return { ...n, body: rewriteItem(n.body) };
      default: return n;
    }
  });
  const render: Render = (nodes, losses) => nodes.map((n) => {
    const e = (x: Expr) => renderExpr(x, cfg, lang, losses);
    const comment = (s: string) => mustache ? `{{! ${s} }}` : `{{!-- ${s} --}}`;
    switch (n.kind) {
      case "text": return n.text;
      case "comment": return comment(n.text);
      case "interp": {
        if (mustache && !isPath(n.expr))
          return t2comment(losses, lang, "mustache/expression",
            "Mustache is logic-less: only dotted paths interpolate", comment);
        const s = n.expr.kind === "name" && n.expr.name === "." ? "." : e(n.expr);
        return n.raw ? `{{{${s}}}}` : `{{${s}}}`;
      }
      case "if": {
        if (mustache) {
          const br = n.branches[0]!;
          if (n.branches.length > 1)
            return t2comment(losses, lang, "mustache/elif",
              "Mustache has no elif", comment);
          const cond = br.cond;
          const neg = cond.kind === "unary" && cond.op === "!";
          const inner = neg ? (cond as Extract<Expr, { kind: "unary" }>).expr : cond;
          if (!isPath(inner))
            return t2comment(losses, lang, "mustache/condition",
              "Mustache sections test a path only", comment);
          const p = e(inner);
          return `{{${neg ? "^" : "#"}${p}}}${render(rewriteItem(br.body), losses)}{{/${p}}}` +
            (n.else ? `{{${neg ? "#" : "^"}${p}}}${render(n.else, losses)}{{/${p}}}` : "");
        }
        for (const br of n.branches)
          if (br.cond.kind === "binary")
            return t2comment(losses, lang, "handlebars/condition",
              "#if takes a path/helper call, not a binary expression", comment);
        return n.branches.map((br, i) =>
          i === 0 ? `{{#if ${e(br.cond)}}}${render(br.body, losses)}`
            : `{{else if ${e(br.cond)}}}${render(br.body, losses)}`).join("") +
          (n.else ? `{{else}}${render(n.else, losses)}` : "") + "{{/if}}";
      }
      case "for": {
        if (mustache) {
          if (!isPath(n.iter))
            return t2comment(losses, lang, "mustache/section-expr",
              "Mustache sections iterate a path only", comment);
          const p = e(n.iter);
          return `{{#${p}}}${render(rewriteItem(n.body), losses)}{{/${p}}}` +
            (n.else ? `{{^${p}}}${render(n.else, losses)}{{/${p}}}` : "");
        }
        return `{{#each ${e(n.iter)} as |${n.var}|}}${render(n.body, losses)}` +
          (n.else ? `{{else}}${render(n.else, losses)}` : "") + "{{/each}}";
      }
      case "set":
        return t2comment(losses, lang, `${lang}/set`,
          "logic-less templates have no assignment", comment);
      case "while": case "break": case "continue":
        return t2comment(losses, lang, `${lang}/${n.kind}`,
          `${n.kind} has no form in ${lang}`, comment);
      case "native":
        return t2comment(losses, lang, "native/template",
          `native template block: ${n.source}`, comment);
    }
  }).join("");
  return render;
}

function angleRender(lang: "ejs" | "erb"): Render {
  const cfg = lang === "ejs" ? JS_EXPR : RUBY_EXPR;
  const render: Render = (nodes, losses) => nodes.map((n) => {
    const e = (x: Expr) => renderExpr(x, cfg, lang, losses);
    const comment = (s: string) => `<%# ${s} %>`;
    switch (n.kind) {
      case "text": return n.text;
      case "comment": return comment(n.text);
      case "interp":
        return n.raw ? (lang === "ejs" ? `<%- ${e(n.expr)} %>` : `<%== ${e(n.expr)} %>`)
          : `<%= ${e(n.expr)} %>`;
      case "set":
        return lang === "ejs" ? `<% let ${n.name} = ${e(n.expr)}; %>`
          : `<% ${n.name} = ${e(n.expr)} %>`;
      case "if":
        return n.branches.map((br, i) => lang === "ejs"
          ? `<% ${i === 0 ? `if (${e(br.cond)}) {` : `} else if (${e(br.cond)}) {`} %>${render(br.body, losses)}`
          : `<% ${i === 0 ? "if" : "elsif"} ${e(br.cond)} %>${render(br.body, losses)}`).join("") +
          (n.else ? (lang === "ejs" ? `<% } else { %>${render(n.else, losses)}`
            : `<% else %>${render(n.else, losses)}`) : "") +
          (lang === "ejs" ? "<% } %>" : "<% end %>");
      case "for":
        if (n.else)
          return t2comment(losses, lang, `${lang}/for-else`,
            "for/else has no form here", comment) + render(n.body, losses);
        return (lang === "ejs" ? `<% for (const ${n.var} of ${e(n.iter)}) { %>`
          : `<% ${e(n.iter)}.each do |${n.var}| %>`) +
          render(n.body, losses) + (lang === "ejs" ? "<% } %>" : "<% end %>");
      case "while":
        return (lang === "ejs" ? `<% while (${e(n.cond)}) { %>`
          : `<% while ${e(n.cond)} %>`) + render(n.body, losses) +
          (lang === "ejs" ? "<% } %>" : "<% end %>");
      case "break": case "continue":
        return lang === "ejs" ? `<% ${n.kind}; %>` : `<% ${n.kind} %>`;
      case "native":
        return t2comment(losses, lang, "native/template",
          `native template block: ${n.source}`, comment);
    }
  }).join("");
  return render;
}

function bladeRender(): Render {
  const cfg = PHP_EXPR;
  const render: Render = (nodes, losses) => nodes.map((n) => {
    const e = (x: Expr) => renderExpr(x, cfg, "blade", losses);
    const comment = (s: string) => `{{-- ${s} --}}`;
    switch (n.kind) {
      case "text": return n.text.replace(/@/g, "@@");
      case "comment": return comment(n.text);
      case "interp": return n.raw ? `{!! ${e(n.expr)} !!}` : `{{ ${e(n.expr)} }}`;
      case "set": return `@php($${n.name} = ${e(n.expr)})`;
      case "if":
        return n.branches.map((br, i) =>
          `@${i === 0 ? "if" : "elseif"}(${e(br.cond)})${render(br.body, losses)}`).join("") +
          (n.else ? `@else${render(n.else, losses)}` : "") + "@endif";
      case "for":
        if (n.else)
          return `@forelse(${e(n.iter)} as $${n.var})${render(n.body, losses)}` +
            `@empty${render(n.else, losses)}@endforelse`;
        return `@foreach(${e(n.iter)} as $${n.var})${render(n.body, losses)}@endforeach`;
      case "while":
        return `@while(${e(n.cond)})${render(n.body, losses)}@endwhile`;
      case "break": return "@break";
      case "continue": return "@continue";
      case "native":
        return t2comment(losses, "blade", "native/template",
          `native template block: ${n.source}`, comment);
    }
  }).join("");
  return render;
}

function smartyRender(): Render {
  const cfg: ExprCfg = { ...JS_EXPR, varPrefix: "$", filters: true, filterArgs: "colon",
    ternary: true, coalesceStyle: "??" };
  const render: Render = (nodes, losses) => nodes.map((n) => {
    const e = (x: Expr) => renderExpr(x, cfg, "smarty", losses);
    const comment = (s: string) => `{* ${s} *}`;
    switch (n.kind) {
      case "text": return n.text;
      case "comment": return comment(n.text);
      case "interp": return n.raw ? `{${e(n.expr)}}` : `{${e(n.expr)}|escape}`;
      case "set": return `{assign var=${n.name} value=${e(n.expr)}}`;
      case "if":
        return n.branches.map((br, i) =>
          `{${i === 0 ? "if" : "elseif"} ${e(br.cond)}}${render(br.body, losses)}`).join("") +
          (n.else ? `{else}${render(n.else, losses)}` : "") + "{/if}";
      case "for":
        return `{foreach ${e(n.iter)} as $${n.var}}${render(n.body, losses)}` +
          (n.else ? `{foreachelse}${render(n.else, losses)}` : "") + "{/foreach}";
      case "while":
        return `{while ${e(n.cond)}}${render(n.body, losses)}{/while}`;
      case "break": return "{break}";
      case "continue": return "{continue}";
      case "native":
        return t2comment(losses, "smarty", "native/template",
          `native template block: ${n.source}`, comment);
    }
  }).join("");
  return render;
}

function velocityRender(): Render {
  const cfg: ExprCfg = { ...JS_EXPR, varPrefix: "$", ternary: false,
    coalesceStyle: "call" };
  const render: Render = (nodes, losses) => nodes.map((n) => {
    const e = (x: Expr) => renderExpr(x, cfg, "velocity", losses);
    const comment = (s: string) => `#* ${s} *#`;
    switch (n.kind) {
      case "text": return n.text;
      case "comment": return comment(n.text);
      case "interp":
        if (n.raw) return n.expr.kind === "name" || n.expr.kind === "member"
          ? e(n.expr) : `\${${e(n.expr).replace(/^\$/, "")}}`;
        losses.t1("velocity/escaping",
          "Velocity does not autoescape; emitted via $esc.html (Velocity Tools) — verify it is configured");
        return `$esc.html(${e(n.expr)})`;
      case "set": return `#set($${n.name} = ${e(n.expr)})`;
      case "if":
        return n.branches.map((br, i) =>
          `#${i === 0 ? "if" : "elseif"}(${e(br.cond)})${render(br.body, losses)}`).join("") +
          (n.else ? `#else${render(n.else, losses)}` : "") + "#end";
      case "for":
        if (n.else)
          return t2comment(losses, "velocity", "velocity/for-else",
            "#foreach has no else branch", comment) + render(n.body, losses);
        return `#foreach($${n.var} in ${e(n.iter)})${render(n.body, losses)}#end`;
      case "while": case "continue":
        return t2comment(losses, "velocity", `velocity/${n.kind}`,
          `#${n.kind} does not exist in Velocity`, comment) +
          (n.kind === "while" ? render(n.body, losses) : "");
      case "break": return "#break";
      case "native":
        return t2comment(losses, "velocity", "native/template",
          `native template block: ${n.source}`, comment);
    }
  }).join("");
  return render;
}

function freemarkerRender(): Render {
  const cfg: ExprCfg = { ...JS_EXPR, ternary: false };
  const render: Render = (nodes, losses) => nodes.map((n) => {
    const e = (x: Expr) => renderExpr(x, cfg, "freemarker", losses);
    const comment = (s: string) => `<#-- ${s} -->`;
    switch (n.kind) {
      case "text": return n.text;
      case "comment": return comment(n.text);
      case "interp": return n.raw ? `\${${e(n.expr)}?no_esc}` : `\${${e(n.expr)}}`;
      case "set": return `<#assign ${n.name} = ${e(n.expr)}>`;
      case "if":
        return n.branches.map((br, i) =>
          `<#${i === 0 ? "if" : "elseif"} ${e(br.cond)}>${render(br.body, losses)}`).join("") +
          (n.else ? `<#else>${render(n.else, losses)}` : "") + "</#if>";
      case "for":
        return `<#list ${e(n.iter)} as ${n.var}>${render(n.body, losses)}` +
          (n.else ? `<#else>${render(n.else, losses)}` : "") + "</#list>";
      case "while":
        return t2comment(losses, "freemarker", "freemarker/while",
          "FreeMarker has no while directive", comment) + render(n.body, losses);
      case "break": return "<#break>";
      case "continue": return "<#continue>";
      case "native":
        return t2comment(losses, "freemarker", "native/template",
          `native template block: ${n.source}`, comment);
    }
  }).join("");
  return render;
}

function razorRender(): Render {
  const cfg = JS_EXPR;
  const render: Render = (nodes, losses) => nodes.map((n) => {
    const e = (x: Expr) => renderExpr(x, cfg, "razor", losses);
    const comment = (s: string) => `@* ${s} *@`;
    const isPath = (x: Expr): boolean =>
      x.kind === "name" || (x.kind === "member" && isPath(x.object));
    switch (n.kind) {
      case "text": return n.text.replace(/@/g, "@@");
      case "comment": return comment(n.text);
      case "interp":
        return n.raw ? `@Html.Raw(${e(n.expr)})`
          : isPath(n.expr) ? `@${e(n.expr)}` : `@(${e(n.expr)})`;
      case "set": return `@{ var ${n.name} = ${e(n.expr)}; }`;
      case "if":
        return n.branches.map((br, i) =>
          `${i === 0 ? "@if" : "else if"} (${e(br.cond)}) {${render(br.body, losses)}}`).join("") +
          (n.else ? `else {${render(n.else, losses)}}` : "");
      case "for":
        if (n.else)
          return t2comment(losses, "razor", "razor/for-else",
            "@foreach has no else branch", comment) + render(n.body, losses);
        return `@foreach (var ${n.var} in ${e(n.iter)}) {${render(n.body, losses)}}`;
      case "while":
        return `@while (${e(n.cond)}) {${render(n.body, losses)}}`;
      case "break": case "continue":
        return t2comment(losses, "razor", `razor/${n.kind}`,
          `${n.kind} needs a C# code block in Razor`, comment);
      case "native":
        return t2comment(losses, "razor", "native/template",
          `native template block: ${n.source}`, comment);
    }
  }).join("");
  return render;
}

function thymeleafRender(): Render {
  const cfg: ExprCfg = { ...JS_EXPR, andOr: "word", notOp: "not ",
    coalesceStyle: "elvis" };
  const render: Render = (nodes, losses) => nodes.map((n) => {
    const e = (x: Expr) => renderExpr(x, cfg, "thymeleaf", losses);
    const comment = (s: string) => `<!-- ${s} -->`;
    switch (n.kind) {
      case "text": return n.text;
      case "comment": return comment(n.text);
      case "interp":
        return `<span th:${n.raw ? "utext" : "text"}="\${${e(n.expr)}}"></span>`;
      case "set":
        losses.t1("thymeleaf/with-scope",
          "set emitted as th:with on an empty block; scope does not extend to siblings");
        return `<th:block th:with="${n.name}=\${${e(n.expr)}}"></th:block>`;
      case "if": {
        // else-if chains nest: if(c1) A else if(c2) B  =>
        // th:if c1 A / th:unless c1 [th:if c2 B / th:unless c2 else]
        const chain = (i: number): string => {
          const br = n.branches[i]!;
          const rest = i + 1 < n.branches.length ? chain(i + 1)
            : n.else ? render(n.else, losses) : "";
          return `<th:block th:if="\${${e(br.cond)}}">${render(br.body, losses)}</th:block>` +
            (rest ? `<th:block th:unless="\${${e(br.cond)}}">${rest}</th:block>` : "");
        };
        return chain(0);
      }
      case "for":
        if (n.else)
          return t2comment(losses, "thymeleaf", "thymeleaf/for-else",
            "th:each has no else branch", comment) + render(n.body, losses);
        return `<th:block th:each="${n.var} : \${${e(n.iter)}}">${render(n.body, losses)}</th:block>`;
      case "while": case "break": case "continue":
        return t2comment(losses, "thymeleaf", `thymeleaf/${n.kind}`,
          `${n.kind} has no Thymeleaf form`, comment) +
          (n.kind === "while" ? render(n.body, losses) : "");
      case "native":
        return t2comment(losses, "thymeleaf", "native/template",
          `native template block: ${n.source}`, comment);
    }
  }).join("");
  return render;
}

function indentRender(lang: "pug" | "haml" | "slim"): Render {
  const cfg = lang === "pug" ? JS_EXPR : RUBY_EXPR;
  const renderLines = (nodes: TNode[], depth: number, losses: Losses): string[] => {
    const pad = "  ".repeat(depth);
    const lines: string[] = [];
    const e = (x: Expr) => renderExpr(x, cfg, lang, losses);
    let inline = "";
    const flushInline = () => {
      if (!inline) return;
      lines.push(pad + (lang === "haml" && !/^[%#.\-=]/.test(inline)
        ? inline : `| ${inline}`));
      inline = "";
    };
    for (const n of nodes) {
      switch (n.kind) {
        case "text": {
          const parts = n.text.split("\n");
          parts.forEach((part, i) => {
            if (i > 0) flushInline();
            inline += part;
          });
          if (n.text.endsWith("\n")) flushInline();
          break;
        }
        case "interp":
          inline += `${n.raw ? "!" : "#"}{${e(n.expr)}}`;
          break;
        case "comment":
          flushInline();
          lines.push(pad + (lang === "pug" ? `// ${n.text}` : `/ ${n.text}`));
          break;
        case "set":
          flushInline();
          lines.push(pad + (lang === "pug" ? `- var ${n.name} = ${e(n.expr)}`
            : `- ${n.name} = ${e(n.expr)}`));
          break;
        case "if":
          flushInline();
          n.branches.forEach((br, i) => {
            lines.push(pad + (lang === "pug"
              ? `${i === 0 ? "if" : "else if"} ${e(br.cond)}`
              : `- ${i === 0 ? "if" : "elsif"} ${e(br.cond)}`));
            lines.push(...renderLines(br.body, depth + 1, losses));
          });
          if (n.else) {
            lines.push(pad + (lang === "pug" ? "else" : "- else"));
            lines.push(...renderLines(n.else, depth + 1, losses));
          }
          break;
        case "for":
          flushInline();
          if (n.else)
            lines.push(pad + t2comment(losses, lang, `${lang}/for-else`,
              "for/else has no form here", (s) => lang === "pug" ? `// ${s}` : `/ ${s}`));
          lines.push(pad + (lang === "pug" ? `each ${n.var} in ${e(n.iter)}`
            : `- ${e(n.iter)}.each do |${n.var}|`));
          lines.push(...renderLines(n.body, depth + 1, losses));
          break;
        case "while":
          flushInline();
          lines.push(pad + (lang === "pug" ? `while ${e(n.cond)}`
            : `- while ${e(n.cond)}`));
          lines.push(...renderLines(n.body, depth + 1, losses));
          break;
        case "break": case "continue":
          flushInline();
          lines.push(pad + `- ${n.kind}`);
          break;
        case "native":
          flushInline();
          lines.push(pad + t2comment(losses, lang, "native/template",
            `native template block: ${n.source}`,
            (s) => lang === "pug" ? `// ${s}` : `/ ${s}`));
          break;
      }
    }
    flushInline();
    return lines;
  };
  return (nodes, losses) => renderLines(nodes, 0, losses).join("\n") + "\n";
}

// ------------------------------------------------------------------ presets
const SEM = {
  python: { intOverflow: "bigint", division: "floor", truthiness: "python",
    null: "none", string: "utf8", async: "none", memory: "gc" },
  php: { intOverflow: "float53", division: "float", truthiness: "c-like",
    null: "null", string: "bytes", async: "none", memory: "gc" },
  js: { intOverflow: "float53", division: "float", truthiness: "c-like",
    null: "null", string: "utf16", async: "none", memory: "gc" },
  ruby: { intOverflow: "bigint", division: "floor", truthiness: "strict-bool",
    null: "nil", string: "utf8", async: "none", memory: "gc" },
  java: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "null", string: "utf16", async: "none", memory: "gc" },
  csharp: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "null", string: "utf16", async: "future", memory: "gc" },
  logicless: { intOverflow: "float53", division: "float", truthiness: "c-like",
    null: "null", string: "utf8", async: "none", memory: "gc" },
} as const satisfies Record<string, Semantics>;

function templatePreset(
  id: string, presetName: string, extensions: string[],
  semantics: Semantics, lift: (src: string) => { module: Module; losses: Losses },
  render: Render,
) {
  return definePreset({
    schema: "slop.preset/1", id: `lang/${id}`, name: presetName,
    extensions, semantics, lift,
    emit(module) {
      const losses = new Losses();
      const nodes = moduleToNodes(module, id, losses);
      return { code: render(nodes, losses), losses };
    },
  });
}

const JINJA_EXPR: ExprCfg = { andOr: "word", notOp: "not ", nullLit: "none",
  trueLit: "true", falseLit: "false", varPrefix: "", memberSep: ".",
  filters: true, filterNames: { len: "length", escapeHtml: "escape" },
  concatOp: "~", rangeStyle: "jinja", definedStyle: "test",
  coalesceStyle: "call", ternary: false };
const TWIG_EXPR: ExprCfg = { ...JINJA_EXPR, nullLit: "null",
  rangeStyle: "dots", coalesceStyle: "??", ternary: true };
const NUNJUCKS_EXPR: ExprCfg = { ...JINJA_EXPR, nullLit: "null",
  concatOp: "+", rangeStyle: "call", ternary: true };
const LIQUID_EXPR: ExprCfg = { ...JINJA_EXPR, nullLit: "nil", filterArgs: "colon",
  filterNames: { len: "size", upper: "upcase", lower: "downcase",
    escapeHtml: "escape" },
  concatOp: "+", rangeStyle: "dots", definedStyle: "call" };

const T2_INHERIT = { block: "endblock",
  macro: "endmacro", import: "endimport", filter: "endfilter",
  call: "endcall", with: "endwith", autoescape: "endautoescape",
  trans: "endtrans", embed: "endembed", apply: "endapply",
  sandbox: "endsandbox", asyncEach: "endasyncEach", asyncAll: "endasyncAll" };

export const jinja = templatePreset("jinja", "Jinja", ["jinja", "jinja2", "j2"],
  SEM.python,
  (s) => liftBrace(s, { lang: "jinja", elifKw: ["elif"], rawBlock: ["raw"],
    t2Blocks: T2_INHERIT, t2Tags: ["include", "from", "do", "namespace", "extends"],
    assignKw: ["set"], commentTags: false }),
  braceRender("jinja", JINJA_EXPR, { elif: "elif", assign: "set",
    comment: (t) => `{# ${t} #}`,
    rawInterp: (e) => `{{ ${e} | safe }}`, escInterp: (e) => `{{ ${e} }}` }));

export const twig = templatePreset("twig", "Twig", ["twig"], SEM.php,
  (s) => liftBrace(s, { lang: "twig", elifKw: ["elseif"], rawBlock: ["verbatim"],
    t2Blocks: T2_INHERIT, t2Tags: ["include", "use", "do", "flush", "deprecated", "extends"],
    assignKw: ["set"], commentTags: false }),
  braceRender("twig", TWIG_EXPR, { elif: "elseif", assign: "set",
    comment: (t) => `{# ${t} #}`,
    rawInterp: (e) => `{{ ${e} | raw }}`, escInterp: (e) => `{{ ${e} }}` }));

export const nunjucks = templatePreset("nunjucks", "Nunjucks", ["njk"], SEM.js,
  (s) => liftBrace(s, { lang: "nunjucks", elifKw: ["elif"], rawBlock: ["raw"],
    t2Blocks: T2_INHERIT, t2Tags: ["include", "from", "extends"],
    assignKw: ["set"], commentTags: false }),
  braceRender("nunjucks", NUNJUCKS_EXPR, { elif: "elif", assign: "set",
    comment: (t) => `{# ${t} #}`,
    rawInterp: (e) => `{{ ${e} | safe }}`, escInterp: (e) => `{{ ${e} }}` }));

export const liquid = templatePreset("liquid", "Liquid", ["liquid"], SEM.ruby,
  (s) => liftBrace(s, { lang: "liquid", elifKw: ["elsif"], rawBlock: ["raw"],
    t2Blocks: { capture: "endcapture", case: "endcase", tablerow: "endtablerow",
      form: "endform", paginate: "endpaginate", schema: "endschema",
      style: "endstyle", javascript: "endjavascript" },
    t2Tags: ["include", "render", "section", "layout", "cycle",
      "increment", "decrement"],
    assignKw: ["assign"], commentTags: true, interpRaw: true }),
  braceRender("liquid", LIQUID_EXPR, { elif: "elsif", assign: "assign",
    comment: (t) => `{% comment %}${t}{% endcomment %}`,
    rawInterp: (e) => `{{ ${e} }}`,
    escInterp: (e) => `{{ ${e} | escape }}` }));

export const handlebars = templatePreset("handlebars", "Handlebars",
  ["hbs", "handlebars"], SEM.js,
  (s) => liftHandlebars(s, false), handlebarsRender(false));
export const mustache = templatePreset("mustache", "Mustache", ["mustache"],
  SEM.logicless, (s) => liftHandlebars(s, true), handlebarsRender(true));
export const ejs = templatePreset("ejs", "EJS", ["ejs"], SEM.js,
  (s) => liftAngle(s, "ejs"), angleRender("ejs"));
export const erb = templatePreset("erb", "ERB", ["erb"], SEM.ruby,
  (s) => liftAngle(s, "erb"), angleRender("erb"));
export const smarty = templatePreset("smarty", "Smarty", ["tpl"], SEM.php,
  liftSmarty, smartyRender());
export const velocity = templatePreset("velocity", "Velocity", ["vm", "vtl"],
  SEM.java, liftVelocity, velocityRender());
export const freemarker = templatePreset("freemarker", "FreeMarker", ["ftl"],
  SEM.java, liftFreemarker, freemarkerRender());
export const razor = templatePreset("razor", "Razor", ["cshtml", "razor"],
  SEM.csharp, liftRazor, razorRender());
export const blade = templatePreset("blade", "Blade", ["blade.php"], SEM.php,
  liftBlade, bladeRender());
export const thymeleaf = templatePreset("thymeleaf", "Thymeleaf", [],
  SEM.java, liftThymeleaf, thymeleafRender());
export const pug = templatePreset("pug", "Pug", ["pug", "jade"], SEM.js,
  (s) => liftIndent(s, "pug"), indentRender("pug"));
export const haml = templatePreset("haml", "Haml", ["haml"], SEM.ruby,
  (s) => liftIndent(s, "haml"), indentRender("haml"));
export const slim = templatePreset("slim", "Slim", ["slim"], SEM.ruby,
  (s) => liftIndent(s, "slim"), indentRender("slim"));

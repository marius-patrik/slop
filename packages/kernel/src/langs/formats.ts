// Remaining-format presets: markup (BBCode/Creole/Textile/Wikitext/POD),
// data (JSON5/JSONC/JSON Lines/INI/Properties/CSV/TSV/EDN), schema
// (Avro/JSON Schema/OpenAPI/Cap'n Proto), config (dotenv/EditorConfig/
// Dockerfile/nginx/systemd), build (Makefile/CMake/Bazel/just), shell
// (Zsh/Nushell/Elvish/xonsh), stylesheet (Less/Sass/Stylus), hardware
// (Amaranth/SpinalHDL/Bluespec), proof (TLA+/Alloy/Why3/K Framework).
//
// Shared cores, one per family, so any->any goes through the IR:
//  - doc presets lift to Decl{kind:"doc"} over src/doc-ir.ts (same contract
//    as src/langs/markup.ts: raw constructs verbatim same-format, T2 cross).
//  - data/config/build presets lift to a DocData value (data block), so
//    they interconvert with JSON/YAML/TOML and each other. Build formats
//    share one shape: {vars:{}, targets:[{name,deps,commands,...}]}.
//  - schema/proof/hardware presets lift to struct/enum/alias/fn/import
//    decls (like GraphQL/Protobuf in misc.ts); theorems, rules, facts,
//    configurations and other native-only constructs are native decls
//    with a T2 loss — never silently dropped or approximated.
//  - shell presets lift commands as explicit call exprs; pipelines and
//    redirection are native T2 in this subset (quoting/word-splitting are
//    the semantics, so they are not faked as function calls).
//  - stylesheet presets lift to rule/var blocks (CSS/SCSS contract).
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T, canonical} from "../ir";
import {
  blocksToData, dataToBlocks, docDecls, emitYaml, isDocMarker,
  normalizeInlines, parseYaml, plainText,
  type DocBlock, type DocData, type DocInline, type DocListItem,
} from "../doc-ir";
import { Losses } from "../loss";
import { definePreset, getPreset, type Semantics } from "../preset";

const DOC_SEM: Semantics = {
  intOverflow: "bigint", division: "float", truthiness: "strict-bool",
  null: "null", string: "utf8", async: "none", memory: "gc",
};
const SCHEMA_SEM: Semantics = {
  intOverflow: "wrap", division: "float", truthiness: "strict-bool",
  null: "null", string: "utf8", async: "none", memory: "gc",
};
const SHELL_SEM: Semantics = {
  intOverflow: "wrap", division: "trunc", truthiness: "c-like",
  null: "none", string: "bytes", async: "none", memory: "manual",
};
const PROOF_SEM: Semantics = {
  intOverflow: "bigint", division: "floor", truthiness: "strict-bool",
  null: "option", string: "utf8", async: "none", memory: "gc",
};
const HDL_SEM: Semantics = {
  intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
  null: "none", string: "bytes", async: "none", memory: "manual",
};

const isObj = (v: DocData): v is Record<string, DocData> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const lines = (s: string) => s.replace(/\r\n?/g, "\n").split("\n");
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ------------------------------------------------------------ module -> blocks
function moduleBlocks(module: Module, lang: string, losses: Losses): DocBlock[] {
  const blocks: DocBlock[] = [];
  const codeDecls: Decl[] = [];
  let codeAt = -1;
  const hasDoc = module.decls.some((d) => d.kind === "doc");
  for (const d of module.decls) {
    switch (d.kind) {
      case "doc": blocks.push(...d.blocks); break;
      case "comment": blocks.push({ kind: "comment", text: d.text }); break;
      case "native":
        if (isDocMarker(d) && hasDoc) break;
        blocks.push({ kind: "raw", lang: d.lang, source: d.source });
        break;
      default:
        if (codeAt < 0) codeAt = blocks.length;
        codeDecls.push(d);
    }
  }
  if (codeDecls.length) {
    losses.t1("doc/code-decl",
      `${codeDecls.length} code declaration(s) (${codeDecls.map((d) => d.kind).join(", ")}) ` +
      `bridged as a code listing in ${lang}`);
    let listing: DocBlock;
    try {
      const emitted = getPreset("typescript").emit({ decls: codeDecls });
      listing = { kind: "code", lang: "typescript", text: emitted.code.replace(/\n$/, "") };
    } catch {
      listing = { kind: "code", lang: "slop-ir",
        text: codeDecls.map((d) => canonical(d)).join("\n") };
    }
    blocks.splice(codeAt, 0, listing);
  }
  return blocks;
}

function docPreset(id: string, name: string, extensions: string[],
  lift: (src: string, losses: Losses) => DocBlock[],
  emit: (blocks: DocBlock[], losses: Losses) => string,
  semantics: Semantics = DOC_SEM) {
  return definePreset({
    schema: "slop.preset/1", id, name, extensions, semantics,
    lift(source) {
      const losses = new Losses();
      return { module: { decls: docDecls(lift(source, losses)) }, losses };
    },
    emit(module) {
      const losses = new Losses();
      const lang = id.replace("lang/", "");
      return { code: emit(moduleBlocks(module, lang, losses), losses), losses };
    },
  });
}

/** Data/config/build preset: value <-> DocData data block. */
function dataPreset(id: string, name: string, extensions: string[],
  parse: (src: string, losses: Losses) => DocData,
  serialize: (value: DocData, losses: Losses) => string) {
  const lang = id.replace("lang/", "");
  return docPreset(id, name, extensions,
    (s, l) => dataToBlocks(parse(s, l)),
    (b, l) => serialize(blocksToData(b, lang, l), l));
}

/** Raw block policy: verbatim same-format, T2 cross-format. */
function rawText(lang: string, source: string, target: string,
  losses: Losses, comment: (s: string) => string): string {
  if (lang === target) return source;
  losses.t2(`raw/${lang}`, `raw ${lang} construct cannot emit as ${target}: ${source.slice(0, 80)}`);
  return comment(`slop T2 raw ${lang}: ${source.replace(/\n/g, " ").slice(0, 120)}`);
}

function blockPlain(b: DocBlock): string {
  switch (b.kind) {
    case "heading": case "para": return plainText(b.children);
    case "code": return b.text;
    case "list": return b.items.map((it) => it.blocks.map(blockPlain).join(" ")).join("\n");
    case "quote": case "footnoteDef": case "element":
      return b.blocks.map(blockPlain).join("\n");
    case "table": return [...(b.header ? [b.header] : []), ...b.rows]
      .map((r) => r.map(plainText).join(" | ")).join("\n");
    case "meta": return Object.entries(b.entries)
      .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join("\n");
    case "data": return JSON.stringify(b.value, null, 2);
    case "rule": return `${b.selector} { ${b.declarations.map((d) => `${d.prop}: ${d.value};`).join(" ")} }`;
    case "var": return `$${b.name}: ${b.value};`;
    case "comment": return b.text;
    case "math": return b.tex;
    case "hr": return "---";
    case "raw": return b.source;
  }
}

/** Doc-embed value from blocksToData: code/document bridged into a data
 *  format. Serializers for formats whose syntax cannot hold it as data
 *  (makefile, systemd-unit) render it as a commented listing instead of
 *  invalid variables (`$slop = doc`, `blocks = [object Object]`). */
const isDocEmbed = (v: DocData): v is Record<string, DocData> =>
  isObj(v) && v.$slop === "doc" && Array.isArray(v.blocks);
function docEmbedComments(v: Record<string, DocData>, comment: string): string[] {
  const out = [`${comment} slop doc embed: source document/code listing ` +
    `(not executable in this format; see loss report)`];
  for (const b of v.blocks as unknown as DocBlock[])
    for (const line of blockPlain(b).split("\n"))
      out.push(line ? `${comment} ${line}` : comment);
  return out;
}

// ------------------------------------------------------------ inline core
type InlineRule = {
  re: RegExp;
  make: (m: RegExpExecArray, parse: (s: string) => DocInline[]) => DocInline[];
};
const pairRule = (open: string, close: string,
  kind: "strong" | "emphasis" | "strike"): InlineRule => ({
  re: new RegExp(`^${escRe(open)}(.+?)${escRe(close)}`, "s"),
  make: (m, parse) => [{ kind, children: parse(m[1]!) }],
});
const codeRule = (open: string, close: string): InlineRule => ({
  re: new RegExp(`^${escRe(open)}(.+?)${escRe(close)}`, "s"),
  make: (m) => [{ kind: "code", text: m[1]! }],
});

function parseInlines(src: string, rules: InlineRule[]): DocInline[] {
  const out: DocInline[] = [];
  let buf = "";
  const flush = () => {
    if (buf) out.push({ kind: "text", text: buf });
    buf = "";
  };
  let i = 0;
  while (i < src.length) {
    let hit = false;
    for (const r of rules) {
      const m = r.re.exec(src.slice(i));
      if (m && m[0].length > 0) {
        flush();
        out.push(...r.make(m, (s) => parseInlines(s, rules)));
        i += m[0].length;
        hit = true;
        break;
      }
    }
    if (!hit) { buf += src[i]; i++; }
  }
  flush();
  return normalizeInlines(out);
}

type InlineEmitCfg = {
  lang: string;
  strong: [string, string]; em: [string, string]; code: [string, string];
  strike?: [string, string];
  link: (href: string, text: string) => string;
  image: (src: string, alt: string) => string;
  escape?: (s: string) => string;
};
function emitInlines(nodes: DocInline[], cfg: InlineEmitCfg, losses: Losses): string {
  const esc = cfg.escape ?? ((s: string) => s);
  return nodes.map((n): string => {
    switch (n.kind) {
      case "text": return esc(n.text);
      case "strong": return cfg.strong[0] + emitInlines(n.children, cfg, losses) + cfg.strong[1];
      case "emphasis": return cfg.em[0] + emitInlines(n.children, cfg, losses) + cfg.em[1];
      case "strike": {
        const d = cfg.strike ?? cfg.em;
        if (!cfg.strike) losses.t1(`${cfg.lang}/strike`, "strikethrough bridged as emphasis");
        return d[0] + emitInlines(n.children, cfg, losses) + d[1];
      }
      case "code": return cfg.code[0] + n.text + cfg.code[1];
      case "link": return cfg.link(n.href, emitInlines(n.children, cfg, losses));
      case "image": return cfg.image(n.src, n.alt);
      case "math":
        losses.t1(`${cfg.lang}/math`, "inline math kept as TeX text");
        return esc(n.tex);
      case "footnoteRef":
        losses.t1(`${cfg.lang}/footnote`, `footnote reference [${n.id}] kept as text`);
        return `[${n.id}]`;
      case "break": return "\n";
      case "raw":
        return rawText(n.lang, n.source, cfg.lang, losses, (s) => esc(s));
    }
  }).join("");
}

// ------------------------------------------------------------ block helpers
type FlatItem = { level: number; ordered: boolean; checked?: boolean;
  children: DocInline[] };
function nestList(items: FlatItem[]): DocBlock {
  const root: DocListItem[] = [];
  const stack: { level: number; items: DocListItem[] }[] =
    [{ level: items[0]?.level ?? 0, items: root }];
  for (const it of items) {
    while (stack.length > 1 && it.level < stack[stack.length - 1]!.level) stack.pop();
    if (it.level > stack[stack.length - 1]!.level) {
      const parent = stack[stack.length - 1]!.items;
      const last = parent[parent.length - 1];
      if (last) {
        const nested: DocBlock = { kind: "list", ordered: it.ordered, items: [] };
        last.blocks.push(nested);
        stack.push({ level: it.level, items: nested.items });
      }
    }
    stack[stack.length - 1]!.items.push({
      blocks: [{ kind: "para", children: it.children }],
      ...(it.checked !== undefined ? { checked: it.checked } : {}),
    });
  }
  return { kind: "list", ordered: items[0]?.ordered ?? false, items: root };
}

/** Emit list items flattened with (level, ordered, checked, inlines). */
function flatItems(b: Extract<DocBlock, { kind: "list" }>, level = 0,
  out: FlatItem[] = []): FlatItem[] {
  for (const it of b.items) {
    const first = it.blocks.find((x) => x.kind === "para" || x.kind === "heading");
    out.push({ level, ordered: b.ordered, checked: it.checked,
      children: first && "children" in first ? first.children : [] });
    for (const sub of it.blocks)
      if (sub.kind === "list") flatItems(sub, level + 1, out);
  }
  return out;
}

type BlockEmitCfg = {
  lang: string;
  inline: InlineEmitCfg;
  heading: (level: number, text: string) => string;
  listItem: (level: number, ordered: boolean, checked: boolean | undefined,
    text: string) => string;
  quote: (inner: string) => string;
  code: (text: string, lang?: string) => string;
  hr: string;
  table?: (header: string[] | undefined, rows: string[][]) => string;
  comment: (text: string) => string;
  meta?: (entries: Record<string, DocData>) => string;
};
function emitBlocks(blocks: DocBlock[], cfg: BlockEmitCfg, losses: Losses): string {
  const inl = (ns: DocInline[]) => emitInlines(ns, cfg.inline, losses);
  const render = (b: DocBlock): string => {
    switch (b.kind) {
      case "heading": return cfg.heading(Math.min(6, Math.max(1, b.level)), inl(b.children));
      case "para": return inl(b.children);
      case "list":
        return flatItems(b)
          .map((it) => cfg.listItem(it.level, it.ordered, it.checked, inl(it.children)))
          .join("\n");
      case "quote": return cfg.quote(emitBlocks(b.blocks, cfg, losses).trimEnd());
      case "code": return cfg.code(b.text, b.lang);
      case "hr": return cfg.hr;
      case "table": {
        const header = b.header?.map(inl);
        const rows = b.rows.map((r) => r.map(inl));
        if (cfg.table) return cfg.table(header, rows);
        losses.t1(`${cfg.lang}/table`, "table bridged as pipe-separated text");
        return [...(header ? [header] : []), ...rows].map((r) => r.join(" | ")).join("\n");
      }
      case "math":
        losses.t1(`${cfg.lang}/math`, "display math kept as TeX text");
        return b.tex;
      case "meta":
        if (cfg.meta) return cfg.meta(b.entries);
        losses.t1(`${cfg.lang}/meta`, "document metadata kept as a comment");
        return cfg.comment(blockPlain(b).replace(/\n/g, "; "));
      case "data":
        losses.t1(`${cfg.lang}/data`, "data value bridged as a JSON code block");
        return cfg.code(JSON.stringify(b.value, null, 2), "json");
      case "rule": case "var":
        losses.t1(`${cfg.lang}/stylesheet`, "stylesheet rule kept as text");
        return cfg.code(blockPlain(b), "css");
      case "element":
        losses.t1(`${cfg.lang}/element`, `<${b.tag}> element flattened to its contents`);
        return emitBlocks(b.blocks, cfg, losses).trimEnd();
      case "footnoteDef":
        losses.t1(`${cfg.lang}/footnote`, `footnote [${b.id}] kept as a paragraph`);
        return `[${b.id}] ${emitBlocks(b.blocks, cfg, losses).trimEnd()}`;
      case "comment": return cfg.comment(b.text);
      case "raw": return rawText(b.lang, b.source, cfg.lang, losses, cfg.comment);
    }
  };
  return blocks.map(render).filter((s) => s.length > 0).join("\n\n") + "\n";
}

/** Paragraph accumulator for line-based markup lifters. */
class BlockBuilder {
  blocks: DocBlock[] = [];
  private para: string[] = [];
  constructor(private parse: (s: string) => DocInline[]) {}
  addPara(line: string) { this.para.push(line); }
  flush() {
    if (this.para.length) {
      const children = this.parse(this.para.join(" ").trim());
      if (children.length) this.blocks.push({ kind: "para", children });
      this.para = [];
    }
  }
  push(b: DocBlock) { this.flush(); this.blocks.push(b); }
  done(): DocBlock[] { this.flush(); return this.blocks; }
}

// ------------------------------------------------------------ expression core
// Small precedence parser shared by shell/proof/hardware subsets.
const BIN_PREC: Record<string, number> = {
  "=>": 1, "||": 2, "??": 2, "&&": 3, "==": 4, "!=": 4, "<": 5, "<=": 5, ">": 5,
  ">=": 5, "+": 6, "-": 6, "*": 7, "/": 7, "%": 7, "//": 7, "::": 8, "**": 9,
};
type Tok = { kind: "num" | "str" | "ident" | "punct"; value: string };
function lexExpr(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (/[0-9]/.test(c)) {
      const m = /^[0-9][0-9_]*(?:\.[0-9]+)?/.exec(src.slice(i))!;
      toks.push({ kind: "num", value: m[0] }); i += m[0].length; continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1, out = "";
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\" && j + 1 < src.length) {
          const n = src[j + 1]!;
          out += n === "n" ? "\n" : n === "t" ? "\t" : n;
          j += 2;
        } else { out += src[j]; j++; }
      }
      toks.push({ kind: "str", value: out }); i = j + 1; continue;
    }
    const multi = ["**", "//", "??", "=>", "==", "!=", "<=", ">=", "&&", "||", "::", ":=", "->"]
      .find((op) => src.startsWith(op, i));
    if (multi) { toks.push({ kind: "punct", value: multi }); i += multi.length; continue; }
    if (/[A-Za-z_$]/.test(c)) {
      const m = /^[A-Za-z_$][A-Za-z0-9_$']*/.exec(src.slice(i))!;
      toks.push({ kind: "ident", value: m[0] }); i += m[0].length; continue;
    }
    toks.push({ kind: "punct", value: c }); i++;
  }
  return toks;
}

class ExprParser {
  pos = 0;
  constructor(public toks: Tok[]) {}
  peek(k = 0): Tok | undefined { return this.toks[this.pos + k]; }
  next(): Tok | undefined { return this.toks[this.pos++]; }
  eof() { return this.pos >= this.toks.length; }
  is(v: string) { return this.peek()?.value === v; }
  match(v: string) { if (this.is(v)) { this.pos++; return true; } return false; }
  expect(v: string) {
    if (!this.match(v)) throw new Error(`expected "${v}", got "${this.peek()?.value ?? "EOF"}"`);
  }
  ident(): string {
    const t = this.next();
    if (!t || t.kind !== "ident") throw new Error(`expected identifier, got "${t?.value ?? "EOF"}"`);
    return t.value;
  }
  expr(minPrec = 0): Expr {
    let left = this.unary();
    for (;;) {
      const op = this.peek()?.value ?? "";
      const prec = BIN_PREC[op];
      if (prec === undefined || prec < minPrec) break;
      this.next();
      const right = this.expr(prec + 1);
      left = { kind: "binary", op, left, right };
    }
    if (minPrec === 0 && this.is("?")) {
      this.next();
      const then = this.expr();
      this.expect(":");
      return { kind: "ternary", cond: left, then, else: this.expr() };
    }
    return left;
  }
  unary(): Expr {
    if (this.is("-") || this.is("!") || this.is("~")) {
      const op = this.next()!.value === "~" ? "!" : this.toks[this.pos - 1]!.value;
      return { kind: "unary", op, expr: this.unary() };
    }
    return this.postfix();
  }
  postfix(): Expr {
    let e = this.primary();
    for (;;) {
      if (this.match(".")) {
        e = { kind: "member", object: e, name: this.ident() };
      } else if (this.is("(")) {
        this.next();
        const args: Expr[] = [];
        if (!this.is(")")) {
          args.push(this.expr());
          while (this.match(",")) args.push(this.expr());
        }
        this.expect(")");
        e = { kind: "call", callee: e, args };
      } else if (this.is("[")) {
        this.next();
        const index = this.expr();
        this.expect("]");
        e = { kind: "index", object: e, index };
      } else break;
    }
    return e;
  }
  primary(): Expr {
    const t = this.next();
    if (!t) throw new Error("unexpected end of expression");
    if (t.kind === "num")
      return t.value.includes(".")
        ? { kind: "float", value: parseFloat(t.value.replace(/_/g, "")) }
        : { kind: "int", value: parseInt(t.value.replace(/_/g, ""), 10) };
    if (t.kind === "str") return { kind: "string", value: t.value };
    if (t.kind === "ident") {
      if (["true", "True", "TRUE"].includes(t.value)) return { kind: "bool", value: true };
      if (["false", "False", "FALSE"].includes(t.value)) return { kind: "bool", value: false };
      if (["null", "nil", "None", "NULL"].includes(t.value)) return { kind: "null" };
      return { kind: "name", name: t.value.replace(/^\$/, "") };
    }
    if (t.value === "(") {
      if (this.match(")")) return { kind: "null" };
      const e = this.expr();
      if (this.match(",")) { // tuple -> array
        const items = [e];
        while (!this.is(")") && !this.eof()) {
          items.push(this.expr());
          if (!this.match(",")) break;
        }
        this.expect(")");
        return { kind: "array", items };
      }
      this.expect(")");
      return e;
    }
    if (t.value === "[") {
      const items: Expr[] = [];
      if (!this.is("]")) {
        items.push(this.expr());
        while (this.match(",")) { if (this.is("]")) break; items.push(this.expr()); }
      }
      this.expect("]");
      return { kind: "array", items };
    }
    if (t.value === "{") {
      const entries: { key: Expr; value: Expr }[] = [];
      if (!this.is("}")) {
        for (;;) {
          const key = this.expr();
          this.expect(":");
          entries.push({ key, value: this.expr() });
          if (!this.match(",")) break;
          if (this.is("}")) break;
        }
      }
      this.expect("}");
      return { kind: "map", entries };
    }
    throw new Error(`unexpected token "${t.value}" in expression`);
  }
}
function parseExpr(src: string): Expr {
  const p = new ExprParser(lexExpr(src));
  const e = p.expr();
  if (!p.eof()) throw new Error(`trailing tokens in expression: ${src}`);
  return e;
}

/** Generic expression emission; nameRef/printName adapt per language. */
function emitExpr(e: Expr, lang: string, losses: Losses,
  nameRef: (n: string) => string = (n) => n): string {
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "bool": return String(e.value);
    case "string": return JSON.stringify(e.value);
    case "interp":
      return JSON.stringify(e.parts.map((p) =>
        typeof p === "string" ? p
          : `\${${p.kind === "name" ? p.name : emitExpr(p, lang, losses, nameRef)}}`).join(""));
    case "null": return "null";
    case "name": return nameRef(e.name);
    case "array": return `[${e.items.map((x) => emitExpr(x, lang, losses, nameRef)).join(", ")}]`;
    case "map":
      return `{${e.entries.map((en) =>
        `${emitExpr(en.key, lang, losses, nameRef)}: ${emitExpr(en.value, lang, losses, nameRef)}`).join(", ")}}`;
    case "binary":
      return `(${emitExpr(e.left, lang, losses, nameRef)} ${e.op} ${emitExpr(e.right, lang, losses, nameRef)})`;
    case "unary": return `${e.op}${emitExpr(e.expr, lang, losses, nameRef)}`;
    case "ternary":
      return `(${emitExpr(e.cond, lang, losses, nameRef)} ? ` +
        `${emitExpr(e.then, lang, losses, nameRef)} : ` +
        `${emitExpr(e.else, lang, losses, nameRef)})`;
    case "call": {
      const callee = e.callee.kind === "name" ? e.callee.name
        : emitExpr(e.callee, lang, losses, nameRef);
      return `${callee}(${e.args.map((a) => emitExpr(a, lang, losses, nameRef)).join(", ")})`;
    }
    case "member": return `${emitExpr(e.object, lang, losses, nameRef)}.${e.name}`;
    case "index":
      return `${emitExpr(e.object, lang, losses, nameRef)}[${emitExpr(e.index, lang, losses, nameRef)}]`;
    case "lambda":
      losses.t1(`${lang}/lambda`, "lambda bridged as a parenthesised expression");
      return `(${e.params.map((p) => p.name).join(", ")}) => ${
        Array.isArray(e.body) ? "null" : emitExpr(e.body, lang, losses, nameRef)}`;
    case "await":
      losses.t1(`${lang}/await`, "await dropped; expression kept");
      return emitExpr(e.expr, lang, losses, nameRef);
    case "native":
      if (e.lang === lang) return e.source;
      losses.t2(`native/${e.lang}`, `native ${e.lang} expression cannot emit as ${lang}`);
      return "null";
  }
}

/** Type name -> IR type, shared scalar table + array/option/map wrappers. */
function typeFromName(name: string, scalars: Record<string, Type>): Type {
  const s = name.trim();
  const arr = /^(?:list|array|seq|vec|List|Array|Seq|Vec|set|Set)<(.+)>$/s.exec(s) ??
    /^\[(.+)\]$/.exec(s) ?? /^(.+)\[\]$/.exec(s);
  if (arr) return T.array(typeFromName(arr[1]!, scalars));
  const opt = /^(?:option|Option|optional|Optional)<(.+)>$/s.exec(s) ??
    /^(.+)\?$/.exec(s);
  if (opt) return T.option(typeFromName(opt[1]!, scalars));
  const map = /^(?:map|Map|dict|Dict|record)<(.+)>$/s.exec(s);
  if (map) {
    let depth = 0, split = -1;
    for (let i = 0; i < map[1]!.length; i++) {
      if ("<([".includes(map[1]![i]!)) depth++;
      if (">)]".includes(map[1]![i]!)) depth--;
      if (depth === 0 && map[1]![i] === ",") { split = i; break; }
    }
    if (split > 0) return T.map(
      typeFromName(map[1]!.slice(0, split), scalars),
      typeFromName(map[1]!.slice(split + 1), scalars));
  }
  return scalars[s] ?? T.named(s.replace(/<.*>$/s, ""));
}
function typeToName(t: Type | undefined, scalars: Record<string, string>,
  wrap: { array: (s: string) => string; option: (s: string) => string;
    map: (k: string, v: string) => string }): string {
  if (!t) return scalars.any ?? "any";
  switch (t.kind) {
    case "array": return wrap.array(typeToName(t.of, scalars, wrap));
    case "option": return wrap.option(typeToName(t.of, scalars, wrap));
    case "map": return wrap.map(typeToName(t.key, scalars, wrap),
      typeToName(t.value, scalars, wrap));
    case "named": return t.name;
    case "fn": return scalars.any ?? "any";
    default: return scalars[t.kind] ?? t.kind;
  }
}
const ANGLE_WRAP = {
  array: (s: string) => `list<${s}>`,
  option: (s: string) => `option<${s}>`,
  map: (k: string, v: string) => `map<${k}, ${v}>`,
};

// ================================================================ markup
// ---- BBCode ---------------------------------------------------------------
function liftBbcode(src: string, losses: Losses): DocBlock[] {
  const rules: InlineRule[] = [
    { re: /^\[url=([^\]]+)\](.+?)\[\/url\]/is,
      make: (m, p) => [{ kind: "link", href: m[1]!, children: p(m[2]!) }] },
    { re: /^\[url\](.+?)\[\/url\]/is,
      make: (m, p) => [{ kind: "link", href: m[1]!.trim(), children: p(m[1]!.trim()) }] },
    { re: /^\[img\](.+?)\[\/img\]/is,
      make: (m) => [{ kind: "image", src: m[1]!.trim(), alt: "" }] },
    pairRule("[b]", "[/b]", "strong"), pairRule("[strong]", "[/strong]", "strong"),
    pairRule("[i]", "[/i]", "emphasis"), pairRule("[em]", "[/em]", "emphasis"),
    pairRule("[s]", "[/s]", "strike"),
    { re: /^\[u\](.+?)\[\/u\]/is, make: (m, p) => {
        losses.t1("bbcode/underline", "[u] underline bridged as emphasis");
        return [{ kind: "emphasis", children: p(m[1]!) }];
      } },
    codeRule("[code]", "[/code]"),
    { re: /^\[([a-z]+)(?:=[^\]]*)?\](.+?)\[\/\1\]/is, make: (m, p) => {
        losses.t1(`bbcode/${m[1]}`, `[${m[1]}] tag dropped, contents kept`);
        return p(m[2]!);
      } },
  ];
  const parse = (s: string) => parseInlines(s, rules);
  const blocks: DocBlock[] = [];
  let rest = src.replace(/\r\n?/g, "\n");
  // Block-level tags first, splitting the document around them.
  const blockRe = /\[(h[1-6]|quote|code|list(?:=[^\]]*)?|table|hr)\]([\s\S]*?)\[\/(?:h[1-6]|quote|code|list|table)\]|\[hr\]/gi;
  let last = 0;
  const pushParas = (text: string) => {
    for (const chunk of text.split(/\n\s*\n/)) {
      const t = chunk.trim();
      if (t) blocks.push({ kind: "para", children: parse(t.replace(/\n/g, " ")) });
    }
  };
  for (const m of rest.matchAll(blockRe)) {
    pushParas(rest.slice(last, m.index));
    const tag = (m[1] ?? "hr").toLowerCase();
    const inner = m[2] ?? "";
    if (tag === "hr") blocks.push({ kind: "hr" });
    else if (/^h[1-6]$/.test(tag))
      blocks.push({ kind: "heading", level: Number(tag[1]), children: parse(inner.trim()) });
    else if (tag === "code")
      blocks.push({ kind: "code", text: inner.replace(/^\n|\n$/g, "") });
    else if (tag === "quote")
      blocks.push({ kind: "quote", blocks: liftBbcode(inner, losses) });
    else if (tag.startsWith("list")) {
      const ordered = /\[list=(?:1|a|A|i|I)\]/.test(m[0]);
      const items = inner.split(/\[\*\]/).map((s) => s.trim()).filter(Boolean);
      blocks.push(nestList(items.map((t) =>
        ({ level: 0, ordered, children: parse(t.replace(/\n/g, " ")) }))));
    } else if (tag === "table") {
      const rows = [...inner.matchAll(/\[tr\]([\s\S]*?)\[\/tr\]/gi)].map((r) =>
        [...r[1]!.matchAll(/\[t[dh]\]([\s\S]*?)\[\/t[dh]\]/gi)]
          .map((c) => parse(c[1]!.trim())));
      blocks.push({ kind: "table", rows });
    }
    last = m.index! + m[0].length;
  }
  pushParas(rest.slice(last));
  return blocks;
}
const BB_INLINE: InlineEmitCfg = {
  lang: "bbcode", strong: ["[b]", "[/b]"], em: ["[i]", "[/i]"],
  code: ["[code]", "[/code]"], strike: ["[s]", "[/s]"],
  link: (href, text) => `[url=${href}]${text}[/url]`,
  image: (src, alt) => alt ? `[img alt="${alt}"]${src}[/img]` : `[img]${src}[/img]`,
};
export const bbcode = docPreset("lang/bbcode", "BBCode", ["bbcode"],
  liftBbcode,
  (blocks, losses) => emitBlocks(blocks, {
    lang: "bbcode", inline: BB_INLINE,
    heading: (level, text) => `[h${level}]${text}[/h${level}]`,
    listItem: (_l, ordered, checked, text) =>
      `[*]${checked !== undefined ? (checked ? "[x] " : "[ ] ") : ""}${text}`,
    quote: (inner) => `[quote]${inner}[/quote]`,
    code: (text) => `[code]${text}[/code]`,
    hr: "[hr]",
    table: (header, rows) => "[table]\n" +
      [...(header ? [header] : []), ...rows]
        .map((r) => `[tr]${r.map((c) => `[td]${c}[/td]`).join("")}[/tr]`).join("\n") +
      "\n[/table]",
    comment: (t) => `[i]${t}[/i]`,
  }, losses).replace(/(\[\*\][^\n]*(?:\n\[\*\][^\n]*)*)/g,
    (list) => `[list]\n${list}\n[/list]`));

// ---- Creole ---------------------------------------------------------------
const CREOLE_RULES: InlineRule[] = [
  { re: /^\{\{\{(.+?)\}\}\}/s, make: (m) => [{ kind: "code", text: m[1]! }] },
  { re: /^\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/,
    make: (m, p) => [{ kind: "link", href: m[1]!.trim(),
      children: p((m[2] ?? m[1])!.trim()) }] },
  { re: /^\{\{([^}|]+)(?:\|([^}]*))?\}\}/,
    make: (m) => [{ kind: "image", src: m[1]!.trim(), alt: (m[2] ?? "").trim() }] },
  pairRule("**", "**", "strong"),
  { re: /^\/\/(.+?)\/\//, make: (m, p) =>
      /:/.test(m[1]!) && !/\s/.test(m[1]!)
        ? [{ kind: "text", text: m[0] }]
        : [{ kind: "emphasis", children: p(m[1]!) }] },
  codeRule("##", "##"),
  { re: /^\\\\/, make: () => [{ kind: "break" }] },
];
function liftCreole(src: string, losses: Losses): DocBlock[] {
  const parse = (s: string) => parseInlines(s, CREOLE_RULES);
  const bb = new BlockBuilder(parse);
  const ls = lines(src);
  let i = 0;
  while (i < ls.length) {
    const line = ls[i]!;
    const t = line.trim();
    if (!t) { bb.flush(); i++; continue; }
    const h = /^(={1,6})\s*(.+?)\s*=*$/.exec(t);
    if (h) { bb.push({ kind: "heading", level: h[1]!.length, children: parse(h[2]!) }); i++; continue; }
    if (/^-{4,}$/.test(t)) { bb.push({ kind: "hr" }); i++; continue; }
    if (t === "{{{") {
      const buf: string[] = [];
      i++;
      while (i < ls.length && ls[i]!.trim() !== "}}}") buf.push(ls[i++]!);
      i++;
      bb.push({ kind: "code", text: buf.join("\n") });
      continue;
    }
    if (/^[*#]+/.test(t) && !t.startsWith("**")) {
      const items: FlatItem[] = [];
      while (i < ls.length && /^[*#]/.test(ls[i]!.trim()) &&
             !ls[i]!.trim().startsWith("**")) {
        const m = /^([*#]+)\s*(.*)$/.exec(ls[i]!.trim())!;
        items.push({ level: m[1]!.length - 1, ordered: m[1]!.endsWith("#"),
          children: parse(m[2]!) });
        i++;
      }
      bb.push(nestList(items));
      continue;
    }
    if (t.startsWith("|")) {
      const rows: DocInline[][][] = [];
      let header: DocInline[][] | undefined;
      while (i < ls.length && ls[i]!.trim().startsWith("|")) {
        const cells = ls[i]!.trim().replace(/^\||\|$/g, "").split("|");
        const isHeader = cells.some((c) => c.trim().startsWith("="));
        const parsed = cells.map((c) => parse(c.trim().replace(/^=/, "").trim()));
        if (isHeader && !header) header = parsed; else rows.push(parsed);
        i++;
      }
      bb.push({ kind: "table", header, rows });
      continue;
    }
    if (t.startsWith(">")) {
      const buf: string[] = [];
      while (i < ls.length && ls[i]!.trim().startsWith(">"))
        buf.push(ls[i++]!.trim().replace(/^>\s?/, ""));
      bb.push({ kind: "quote", blocks: liftCreole(buf.join("\n"), losses) });
      continue;
    }
    bb.addPara(t);
    i++;
  }
  return bb.done();
}
export const creole = docPreset("lang/creole", "Creole", ["creole"],
  liftCreole,
  (blocks, losses) => emitBlocks(blocks, {
    lang: "creole",
    inline: { lang: "creole", strong: ["**", "**"], em: ["//", "//"],
      code: ["##", "##"],
      link: (href, text) => text === href ? `[[${href}]]` : `[[${href}|${text}]]`,
      image: (src, alt) => alt ? `{{${src}|${alt}}}` : `{{${src}}}` },
    heading: (level, text) => `${"=".repeat(level)} ${text}`,
    listItem: (level, ordered, checked, text) =>
      `${(ordered ? "#" : "*").repeat(level + 1)} ${checked !== undefined ? (checked ? "[x] " : "[ ] ") : ""}${text}`,
    quote: (inner) => inner.split("\n").map((l) => `> ${l}`).join("\n"),
    code: (text) => `{{{\n${text}\n}}}`,
    hr: "----",
    table: (header, rows) => [
      ...(header ? [`|${header.map((c) => `= ${c}`).join(" | ")} |`] : []),
      ...rows.map((r) => `| ${r.join(" | ")} |`),
    ].join("\n"),
    comment: (t) => `// ${t}`,
  }, losses));

// ---- Textile --------------------------------------------------------------
const TEXTILE_RULES: InlineRule[] = [
  { re: /^"([^"]+)":(\S+)/,
    make: (m, p) => [{ kind: "link", href: m[2]!, children: p(m[1]!) }] },
  { re: /^!([^\s(!]+)(?:\(([^)]*)\))?!/,
    make: (m) => [{ kind: "image", src: m[1]!, alt: m[2] ?? "" }] },
  codeRule("@", "@"),
  pairRule("**", "**", "strong"),
  { re: /^\*([^*\s][^*]*)\*/, make: (m, p) => [{ kind: "strong", children: p(m[1]!) }] },
  pairRule("__", "__", "emphasis"),
  { re: /^_([^_\s][^_]*)_/, make: (m, p) => [{ kind: "emphasis", children: p(m[1]!) }] },
  pairRule("-", "-", "strike"),
];
function liftTextile(src: string, losses: Losses): DocBlock[] {
  const parse = (s: string) => parseInlines(s, TEXTILE_RULES);
  const bb = new BlockBuilder(parse);
  const ls = lines(src);
  let i = 0;
  while (i < ls.length) {
    const t = ls[i]!.trim();
    if (!t) { bb.flush(); i++; continue; }
    const h = /^h([1-6])\.\s*(.*)$/.exec(t);
    if (h) { bb.push({ kind: "heading", level: Number(h[1]), children: parse(h[2]!) }); i++; continue; }
    if (/^-{3,}$/.test(t)) { bb.push({ kind: "hr" }); i++; continue; }
    const bc = /^bc\.\s*(.*)$/.exec(t);
    if (bc) {
      const buf = bc[1] ? [bc[1]] : [];
      i++;
      while (i < ls.length && ls[i]!.trim() && !/^(h[1-6]|bq|bc|p)\./.test(ls[i]!.trim()))
        buf.push(ls[i++]!);
      bb.push({ kind: "code", text: buf.join("\n") });
      continue;
    }
    const bq = /^bq\.\s*(.*)$/.exec(t);
    if (bq) {
      bb.push({ kind: "quote",
        blocks: [{ kind: "para", children: parse(bq[1]!) }] });
      i++; continue;
    }
    if (/^[*#]+ /.test(t)) {
      const items: FlatItem[] = [];
      while (i < ls.length && /^[*#]+ /.test(ls[i]!.trim())) {
        const m = /^([*#]+)\s+(.*)$/.exec(ls[i]!.trim())!;
        items.push({ level: m[1]!.length - 1, ordered: m[1]!.endsWith("#"),
          children: parse(m[2]!) });
        i++;
      }
      bb.push(nestList(items));
      continue;
    }
    if (t.startsWith("|")) {
      const rows: DocInline[][][] = [];
      let header: DocInline[][] | undefined;
      while (i < ls.length && ls[i]!.trim().startsWith("|")) {
        const cells = ls[i]!.trim().replace(/^\||\|$/g, "").split("|");
        const isHeader = cells.some((c) => c.trim().startsWith("_."));
        const parsed = cells.map((c) => parse(c.trim().replace(/^_\.\s*/, "")));
        if (isHeader && !header) header = parsed; else rows.push(parsed);
        i++;
      }
      bb.push({ kind: "table", header, rows });
      continue;
    }
    bb.addPara(t.replace(/^p\.\s*/, ""));
    i++;
  }
  void losses;
  return bb.done();
}
export const textile = docPreset("lang/textile", "Textile", ["textile"],
  liftTextile,
  (blocks, losses) => emitBlocks(blocks, {
    lang: "textile",
    inline: { lang: "textile", strong: ["*", "*"], em: ["_", "_"],
      code: ["@", "@"], strike: ["-", "-"],
      link: (href, text) => `"${text}":${href}`,
      image: (src, alt) => alt ? `!${src}(${alt})!` : `!${src}!` },
    heading: (level, text) => `h${level}. ${text}`,
    listItem: (level, ordered, checked, text) =>
      `${(ordered ? "#" : "*").repeat(level + 1)} ${checked !== undefined ? (checked ? "[x] " : "[ ] ") : ""}${text}`,
    quote: (inner) => `bq. ${inner.replace(/\n+/g, " ")}`,
    code: (text) => `bc. ${text}`,
    hr: "---",
    table: (header, rows) => [
      ...(header ? [`|${header.map((c) => `_. ${c}`).join("|")}|`] : []),
      ...rows.map((r) => `|${r.join("|")}|`),
    ].join("\n"),
    comment: (t) => `p. ${t}`,
  }, losses));

// ---- Wikitext (MediaWiki) ---------------------------------------------------
function liftWikitext(src: string, losses: Losses): DocBlock[] {
  const rules: InlineRule[] = [
    { re: /^\[\[(?:File|Image):([^\]|]+)(?:\|([^\]]*))?\]\]/i,
      make: (m) => [{ kind: "image", src: m[1]!.trim(),
        alt: (m[2] ?? "").split("|").pop()!.trim() }] },
    { re: /^\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/,
      make: (m, p) => [{ kind: "link", href: m[1]!.trim(),
        children: p((m[2] ?? m[1])!.trim()) }] },
    { re: /^\[(https?:\/\/\S+)(?:\s+([^\]]*))?\]/,
      make: (m, p) => [{ kind: "link", href: m[1]!,
        children: p(m[2] ?? m[1]!) }] },
    { re: /^\{\{[^}]*\}\}/, make: (m) => {
        losses.t2("wikitext/template", `template ${m[0].slice(0, 40)} is native-only`);
        return [{ kind: "raw", lang: "wikitext", source: m[0] }];
      } },
    pairRule("'''''", "'''''", "strong"),
    pairRule("'''", "'''", "strong"),
    pairRule("''", "''", "emphasis"),
    codeRule("<code>", "</code>"),
    pairRule("<s>", "</s>", "strike"),
    pairRule("<del>", "</del>", "strike"),
  ];
  const parse = (s: string) => parseInlines(s, rules);
  const bb = new BlockBuilder(parse);
  const ls = lines(src);
  let i = 0;
  while (i < ls.length) {
    const raw = ls[i]!;
    const t = raw.trim();
    if (!t) { bb.flush(); i++; continue; }
    const h = /^(={2,6})\s*(.+?)\s*\1$/.exec(t);
    if (h) { bb.push({ kind: "heading", level: h[1]!.length, children: parse(h[2]!) }); i++; continue; }
    if (/^-{4,}$/.test(t)) { bb.push({ kind: "hr" }); i++; continue; }
    if (/^<pre/i.test(t)) {
      const buf: string[] = [];
      const first = t.replace(/^<pre[^>]*>/i, "");
      if (first && !/<\/pre>/i.test(first)) buf.push(first);
      i++;
      while (i < ls.length && !/<\/pre>/i.test(ls[i]!)) buf.push(ls[i++]!);
      i++;
      bb.push({ kind: "code", text: buf.join("\n") });
      continue;
    }
    if (t.startsWith("{|")) {
      const rows: DocInline[][][] = [];
      let header: DocInline[][] | undefined;
      let cur: DocInline[][] | null = null;
      let curHeader = false;
      i++;
      const flushRow = () => {
        if (cur && cur.length) {
          if (curHeader && !header) header = cur; else rows.push(cur);
        }
        cur = null; curHeader = false;
      };
      while (i < ls.length && !ls[i]!.trim().startsWith("|}")) {
        const row = ls[i]!.trim();
        if (row.startsWith("|-")) flushRow();
        else if (row.startsWith("!")) {
          if (!cur) { cur = []; curHeader = true; }
          cur.push(...row.slice(1).split("!!").map((c) => parse(c.trim())));
        } else if (row.startsWith("|")) {
          if (!cur) cur = [];
          cur.push(...row.slice(1).split("||").map((c) => parse(c.trim())));
        }
        i++;
      }
      i++;
      flushRow();
      bb.push({ kind: "table", header, rows });
      continue;
    }
    if (/^[*#]+/.test(t)) {
      const items: FlatItem[] = [];
      while (i < ls.length && /^[*#]/.test(ls[i]!.trim())) {
        const m = /^([*#]+)\s*(.*)$/.exec(ls[i]!.trim())!;
        items.push({ level: m[1]!.length - 1, ordered: m[1]!.endsWith("#"),
          children: parse(m[2]!) });
        i++;
      }
      bb.push(nestList(items));
      continue;
    }
    if (raw.startsWith(" ") && t) { // indented preformatted
      const buf: string[] = [];
      while (i < ls.length && ls[i]!.startsWith(" ") && ls[i]!.trim())
        buf.push(ls[i++]!.slice(1));
      bb.push({ kind: "code", text: buf.join("\n") });
      continue;
    }
    bb.addPara(t);
    i++;
  }
  return bb.done();
}
export const wikitext = docPreset("lang/wikitext", "Wikitext",
  ["wiki", "mediawiki"], liftWikitext,
  (blocks, losses) => emitBlocks(blocks, {
    lang: "wikitext",
    inline: { lang: "wikitext", strong: ["'''", "'''"], em: ["''", "''"],
      code: ["<code>", "</code>"], strike: ["<s>", "</s>"],
      link: (href, text) => /^https?:\/\//.test(href)
        ? `[${href} ${text}]`
        : text === href ? `[[${href}]]` : `[[${href}|${text}]]`,
      image: (src, alt) => alt ? `[[File:${src}|${alt}]]` : `[[File:${src}]]` },
    heading: (level, text) => {
      const eq = "=".repeat(Math.max(2, level));
      return `${eq} ${text} ${eq}`;
    },
    listItem: (level, ordered, checked, text) =>
      `${(ordered ? "#" : "*").repeat(level + 1)} ${checked !== undefined ? (checked ? "[x] " : "[ ] ") : ""}${text}`,
    quote: (inner) => `<blockquote>${inner}</blockquote>`,
    code: (text) => `<pre>\n${text}\n</pre>`,
    hr: "----",
    table: (header, rows) => [
      '{| class="wikitable"',
      ...(header ? ["|-", `! ${header.join(" !! ")}`] : []),
      ...rows.flatMap((r) => ["|-", `| ${r.join(" || ")}`]),
      "|}",
    ].join("\n"),
    comment: (t) => `<!-- ${t} -->`,
  }, losses));

// ---- POD (Perl) -------------------------------------------------------------
function liftPod(src: string, losses: Losses): DocBlock[] {
  const rules: InlineRule[] = [
    { re: /^L<([^|>]+)\|([^>]+)>/,
      make: (m, p) => [{ kind: "link", href: m[2]!.trim(), children: p(m[1]!.trim()) }] },
    { re: /^L<([^>]+)>/,
      make: (m, p) => [{ kind: "link", href: m[1]!.trim(), children: p(m[1]!.trim()) }] },
    { re: /^([BICFS])<([^>]*)>/, make: (m, p) => {
        if (m[1] === "B") return [{ kind: "strong", children: p(m[2]!) }];
        if (m[1] === "I" || m[1] === "F") return [{ kind: "emphasis", children: p(m[2]!) }];
        if (m[1] === "C") return [{ kind: "code", text: m[2]! }];
        losses.t1("pod/space", "S<...> non-breaking spaces bridged as plain text");
        return p(m[2]!);
      } },
    { re: /^([XZ])<([^>]*)>/, make: (m) => {
        losses.t1(`pod/${m[1]!.toLowerCase()}`,
          `${m[1]}<...> ${m[1] === "X" ? "index entry" : "zero-width"} dropped`);
        return [];
      } },
    { re: /^E<([^>]+)>/, make: (m) => [{
        kind: "text",
        text: { lt: "<", gt: ">", amp: "&", quot: '"' }[m[1]!] ?? m[1]!,
      }] },
  ];
  const parse = (s: string) => parseInlines(s, rules);
  const bb = new BlockBuilder(parse);
  const ls = lines(src);
  let i = 0;
  let listItems: FlatItem[] | null = null;
  let listOrdered = false;
  const flushList = () => {
    if (listItems?.length) bb.push(nestList(listItems));
    listItems = null;
  };
  while (i < ls.length) {
    const raw = ls[i]!;
    const t = raw.trim();
    if (!t) { bb.flush(); i++; continue; }
    const head = /^=head([1-6])\s+(.*)$/.exec(t);
    if (head) {
      flushList();
      bb.push({ kind: "heading", level: Number(head[1]), children: parse(head[2]!) });
      i++; continue;
    }
    if (/^=over\b/.test(t)) { flushList(); listItems = []; listOrdered = false; i++; continue; }
    if (/^=back\b/.test(t)) { flushList(); i++; continue; }
    const item = /^=item\s+(?:(\d+)[.)]?|[*•-])?\s*(.*)$/.exec(t);
    if (item) {
      if (!listItems) listItems = [];
      if (item[1]) listOrdered = true;
      listItems.push({ level: 0, ordered: listOrdered, children: parse(item[2]!) });
      i++; continue;
    }
    if (/^=(pod|cut)\b/.test(t)) { i++; continue; }
    const begin = /^=begin\s+(\S+)/.exec(t);
    if (begin) {
      flushList();
      const buf: string[] = [];
      i++;
      while (i < ls.length && !/^=end\b/.test(ls[i]!.trim())) buf.push(ls[i++]!);
      i++;
      losses.t2("pod/begin", `=begin ${begin[1]} raw region is native-only`);
      bb.push({ kind: "raw", lang: "pod",
        source: `=begin ${begin[1]}\n${buf.join("\n")}\n=end ${begin[1]}` });
      continue;
    }
    if (/^=for\b/.test(t)) {
      losses.t1("pod/for", "=for region dropped");
      i++; continue;
    }
    if (/^=encoding\b/.test(t)) { i++; continue; }
    if (/^[ \t]/.test(raw)) {
      flushList();
      const buf: string[] = [];
      while (i < ls.length && (/^[ \t]/.test(ls[i]!) || !ls[i]!.trim())) {
        if (ls[i]!.trim()) buf.push(ls[i]!.replace(/^[ \t]+/, "    "));
        i++;
      }
      bb.push({ kind: "code", text: buf.join("\n") });
      continue;
    }
    if (listItems && listItems.length) {
      // continuation paragraph of the last item
      const lastItem = listItems[listItems.length - 1]!;
      lastItem.children = normalizeInlines(
        [...lastItem.children, { kind: "text", text: " " }, ...parse(t)]);
      i++; continue;
    }
    bb.addPara(t);
    i++;
  }
  flushList();
  return bb.done();
}
export const pod = docPreset("lang/pod", "POD", ["pod"], liftPod,
  (blocks, losses) => {
    const body = emitBlocks(blocks, {
      lang: "pod",
      inline: { lang: "pod", strong: ["B<", ">"], em: ["I<", ">"],
        code: ["C<", ">"],
        link: (href, text) => text === href ? `L<${href}>` : `L<${text}|${href}>`,
        image: (src, alt) => {
          losses.t1("pod/image", "POD has no images; kept as a link");
          return `L<${alt || src}|${src}>`;
        } },
      heading: (level, text) => `=head${level} ${text}`,
      listItem: (_l, ordered, checked, text) =>
        `=item ${ordered ? "1" : "*"} ${checked !== undefined ? (checked ? "[x] " : "[ ] ") : ""}${text}`,
      quote: (inner) => inner,
      code: (text) => text.split("\n").map((l) => `    ${l}`).join("\n"),
      hr: "=for comment ---",
      comment: (t) => `=for comment ${t}`,
    }, losses);
    // POD lists need =over/=back wrappers around =item runs.
    return body.replace(/(^=item [^\n]*(?:\n+=item [^\n]*)*)/gm,
      (run) => `=over\n\n${run.trimEnd()}\n\n=back\n`);
  });

// ================================================================ data
// ---- relaxed-JSON value parser (JSON5 / JSONC / EDN / Starlark literals) --
type ValueOpts = {
  lang: string;
  comments: boolean;       // // and /* */
  unquotedKeys: boolean;
  singleQuotes: boolean;
  trailingCommas: boolean;
  edn?: boolean;           // keywords, symbols, sets, lists, nil, tagged
  python?: boolean;        // True/False/None, tuples
};
class ValueParser {
  pos = 0;
  private noted = new Set<string>();
  constructor(private src: string, private opts: ValueOpts,
    private losses: Losses) {}
  private note(kind: string, msg: string) {
    if (this.noted.has(kind)) return;
    this.noted.add(kind);
    this.losses.t1(`${this.opts.lang}/${kind}`, msg);
  }
  private ws() {
    for (;;) {
      while (this.pos < this.src.length && /[\s,]/.test(this.src[this.pos]!) &&
             (this.opts.edn || !this.src.startsWith(",", this.pos) ||
              /[\s]/.test(this.src[this.pos]!)))
        this.pos++;
      // EDN treats commas as whitespace; handled above. Comments:
      if (this.opts.comments && this.src.startsWith("//", this.pos)) {
        while (this.pos < this.src.length && this.src[this.pos] !== "\n") this.pos++;
        continue;
      }
      if (this.opts.comments && this.src.startsWith("/*", this.pos)) {
        const end = this.src.indexOf("*/", this.pos + 2);
        this.pos = end < 0 ? this.src.length : end + 2;
        continue;
      }
      if (this.opts.edn && this.src[this.pos] === ";") {
        while (this.pos < this.src.length && this.src[this.pos] !== "\n") this.pos++;
        continue;
      }
      if (this.opts.python && this.src[this.pos] === "#") {
        while (this.pos < this.src.length && this.src[this.pos] !== "\n") this.pos++;
        continue;
      }
      break;
    }
  }
  private peek(): string { this.ws(); return this.src[this.pos] ?? ""; }
  parse(): DocData {
    const v = this.value();
    this.ws();
    if (this.pos < this.src.length)
      throw new Error(`trailing content at offset ${this.pos}: ${this.src.slice(this.pos, this.pos + 30)}`);
    return v;
  }
  private string(): string {
    const q = this.src[this.pos]!;
    let i = this.pos + 1, out = "";
    while (i < this.src.length && this.src[i] !== q) {
      const c = this.src[i]!;
      if (c === "\\") {
        const n = this.src[i + 1] ?? "";
        if (n === "\n") { i += 2; continue; }
        if (n === "u") {
          out += String.fromCharCode(parseInt(this.src.slice(i + 2, i + 6), 16));
          i += 6; continue;
        }
        if (n === "x") {
          out += String.fromCharCode(parseInt(this.src.slice(i + 2, i + 4), 16));
          i += 4; continue;
        }
        out += { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" }[n] ?? n;
        i += 2; continue;
      }
      out += c; i++;
    }
    if (i >= this.src.length) throw new Error("unterminated string");
    this.pos = i + 1;
    return out;
  }
  private number(): DocData {
    const rest = this.src.slice(this.pos);
    const hex = /^[+-]?0[xX][0-9a-fA-F]+/.exec(rest);
    if (hex) {
      this.pos += hex[0].length;
      return parseInt(hex[0].replace(/^[+-]?0[xX]/, ""), 16) *
        (hex[0].startsWith("-") ? -1 : 1);
    }
    const m = /^[+-]?(?:[0-9][0-9_]*(?:\.[0-9_]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?/.exec(rest);
    if (!m) throw new Error(`bad value at offset ${this.pos}: ${rest.slice(0, 30)}`);
    this.pos += m[0].length;
    // EDN ratios / BigInt suffixes
    if (this.opts.edn && this.src[this.pos] === "/") {
      const den = /^[0-9]+/.exec(this.src.slice(this.pos + 1));
      if (den) {
        this.pos += 1 + den[0].length;
        this.note("ratio", "EDN ratio bridged as a float");
        return parseFloat(m[0]) / parseInt(den[0], 10);
      }
    }
    if (this.opts.edn && /[NM]/.test(this.src[this.pos] ?? "")) {
      this.note("bigint", "EDN BigInt/BigDecimal suffix dropped; value is a float");
      this.pos++;
    }
    return parseFloat(m[0].replace(/_/g, ""));
  }
  value(): DocData {
    const c = this.peek();
    if (c === "") throw new Error("unexpected end of input");
    if (c === "{" || (this.opts.edn && this.src.startsWith("#{", this.pos))) {
      const isSet = this.src.startsWith("#{", this.pos);
      this.pos += isSet ? 2 : 1;
      if (isSet) {
        this.note("set", "EDN set bridged as an array (order/dedup not preserved)");
        const items: DocData[] = [];
        while (this.peek() !== "}") items.push(this.value());
        this.pos++;
        return items;
      }
      const obj: Record<string, DocData> = {};
      while (this.peek() !== "}") {
        let key: string;
        const kc = this.peek();
        if (kc === '"' || (kc === "'" && this.opts.singleQuotes)) key = this.string();
        else if (this.opts.edn) {
          const k = this.value();
          key = typeof k === "string" ? k : JSON.stringify(k);
          if (typeof k !== "string")
            this.note("map-key", "non-string EDN map key stringified");
        } else if (this.opts.unquotedKeys || this.opts.python) {
          const m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(this.src.slice(this.pos));
          if (!m) throw new Error(`bad object key at offset ${this.pos}`);
          key = m[0]; this.pos += m[0].length;
        } else throw new Error(`object key must be a string at offset ${this.pos}`);
        const sep = this.peek();
        if (sep === ":" || sep === "=") this.pos++;
        else if (!this.opts.edn) throw new Error(`expected ":" after key "${key}"`);
        obj[key] = this.value();
        this.ws();
        if (this.src[this.pos] === ",") {
          this.pos++;
          if (this.peek() === "}" && !this.opts.trailingCommas)
            throw new Error("trailing comma");
        }
      }
      this.pos++;
      return obj;
    }
    if (c === "[" || (this.opts.edn && c === "(") || (this.opts.python && c === "(")) {
      const close = c === "[" ? "]" : ")";
      if (c === "(") this.note("list", "list/tuple bridged as an array");
      this.pos++;
      const items: DocData[] = [];
      while (this.peek() !== close) {
        items.push(this.value());
        this.ws();
        if (this.src[this.pos] === ",") {
          this.pos++;
          if (this.peek() === close && !this.opts.trailingCommas && !this.opts.python)
            throw new Error("trailing comma");
        }
      }
      this.pos++;
      return items;
    }
    if (c === '"' || (c === "'" && (this.opts.singleQuotes || this.opts.python)))
      return this.string();
    if (this.opts.edn && c === "#") {
      // tagged literal #inst "..." / #uuid "..." / discard #_
      const m = /^#([A-Za-z][\w.-]*)/.exec(this.src.slice(this.pos));
      if (m) {
        this.pos += m[0].length;
        const v = this.value();
        this.note("tagged", `EDN tagged literal #${m[1]} bridged as its value`);
        return v;
      }
      if (this.src.startsWith("#_", this.pos)) {
        this.pos += 2;
        this.value();
        this.note("discard", "EDN #_ discarded form dropped");
        return this.value();
      }
    }
    if (this.opts.edn && c === ":") {
      const m = /^:([A-Za-z0-9_.*+!?'$%&=<>/-]+)/.exec(this.src.slice(this.pos));
      if (m) {
        this.pos += m[0].length;
        this.note("keyword", "EDN keyword bridged as a string (keyword/string distinction lost)");
        return m[1]!;
      }
    }
    if (this.opts.edn && c === "\\") {
      const m = /^\\(newline|space|tab|return|.)/.exec(this.src.slice(this.pos));
      if (m) {
        this.pos += m[0].length;
        this.note("char", "EDN character bridged as a one-character string");
        return { newline: "\n", space: " ", tab: "\t", return: "\r" }[m[1]!] ?? m[1]!;
      }
    }
    if (/[0-9]/.test(c) || ((c === "+" || c === "-" || c === ".") &&
        /[0-9.]/.test(this.src[this.pos + 1] ?? "")))
      return this.number();
    const word = /^[A-Za-z_$][A-Za-z0-9_$./-]*/.exec(this.src.slice(this.pos));
    if (word) {
      const w = word[0];
      this.pos += w.length;
      if (["true", "True"].includes(w)) return true;
      if (["false", "False"].includes(w)) return false;
      if (["null", "nil", "None"].includes(w)) return null;
      if (w === "Infinity" || w === "NaN") {
        this.note("non-finite", `${w} has no DocData representation; bridged as null`);
        return null;
      }
      if (this.opts.edn) {
        this.note("symbol", "EDN symbol bridged as a string");
        return w;
      }
      if (this.opts.python) {
        this.note("name", `bare name ${w} bridged as a string`);
        return w;
      }
      throw new Error(`unexpected identifier "${w}"`);
    }
    throw new Error(`unexpected character "${c}" at offset ${this.pos}`);
  }
}

const JSON5_OPTS: ValueOpts = { lang: "json5", comments: true,
  unquotedKeys: true, singleQuotes: true, trailingCommas: true };
const JSONC_OPTS: ValueOpts = { lang: "jsonc", comments: true,
  unquotedKeys: false, singleQuotes: false, trailingCommas: true };
const EDN_OPTS: ValueOpts = { lang: "edn", comments: false,
  unquotedKeys: false, singleQuotes: false, trailingCommas: true, edn: true };

function emitEdn(v: DocData, losses: Losses, indent = 0,
  noted = { keyword: false }): string {
  const pad = " ".repeat(indent);
  if (v === null) return "nil";
  if (typeof v === "boolean" || typeof v === "number") return String(v);
  if (typeof v === "string") {
    if (/^[A-Za-z][A-Za-z0-9_-]*$/.test(v)) {
      if (!noted.keyword) {
        noted.keyword = true;
        losses.t1("edn/keyword", "bare-word strings emitted as EDN keywords");
      }
      return `:${v}`;
    }
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) {
    if (!v.length) return "[]";
    return `[\n${v.map((x) => `${pad}  ${emitEdn(x, losses, indent + 2, noted)}`).join("\n")}\n${pad}]`;
  }
  const entries = Object.entries(v);
  if (!entries.length) return "{}";
  return `{\n${entries.map(([k, x]) =>
    `${pad}  ${/^[A-Za-z][A-Za-z0-9_-]*$/.test(k) ? `:${k}` : JSON.stringify(k)} ${emitEdn(x, losses, indent + 2, noted)}`
  ).join("\n")}\n${pad}}`;
}

export const json5 = dataPreset("lang/json5", "JSON5", ["json5"],
  (s, l) => new ValueParser(s, JSON5_OPTS, l).parse(),
  (v) => JSON.stringify(v, null, 2) + "\n");
export const jsonc = dataPreset("lang/jsonc", "JSONC", ["jsonc"],
  (s, l) => new ValueParser(s, JSONC_OPTS, l).parse(),
  (v) => JSON.stringify(v, null, 2) + "\n");
export const edn = dataPreset("lang/edn", "EDN", ["edn"],
  (s, l) => new ValueParser(s, EDN_OPTS, l).parse(),
  (v, l) => emitEdn(v, l) + "\n");
export const jsonLines = dataPreset("lang/json-lines", "JSON Lines",
  ["jsonl", "ndjson"],
  (s) => lines(s).filter((x) => x.trim()).map((x, i) => {
    try { return JSON.parse(x) as DocData; }
    catch (e) { throw new Error(`invalid JSON on line ${i + 1}: ${(e as Error).message}`); }
  }),
  (v, l) => {
    if (Array.isArray(v)) return v.map((x) => JSON.stringify(x)).join("\n") + "\n";
    l.t1("json-lines/single", "non-array value emitted as a single JSON line");
    return JSON.stringify(v) + "\n";
  });

// ---- INI family (INI / EditorConfig / systemd unit) -------------------------
function parseIni(src: string, lang: string, losses: Losses): DocData {
  const root: Record<string, DocData> = {};
  let section: Record<string, DocData> = root;
  let comments = 0;
  const raw = lines(src);
  for (let i = 0; i < raw.length; i++) {
    let line = raw[i]!.trim();
    // systemd line continuation
    while (line.endsWith("\\") && i + 1 < raw.length)
      line = line.slice(0, -1) + raw[++i]!.trim();
    if (!line) continue;
    if (line.startsWith(";") || line.startsWith("#")) { comments++; continue; }
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) {
      const name = sec[1]!.trim();
      if (!isObj(root[name])) root[name] = {};
      section = root[name] as Record<string, DocData>;
      continue;
    }
    const kv = /^([^=:]+?)\s*[=:]\s*(.*)$/.exec(line) ??
      /^(\S+)\s+(.*)$/.exec(line);
    if (!kv) {
      losses.t1(`${lang}/line`, `unparseable line kept as a key with empty value: ${line}`);
      section[line] = "";
      continue;
    }
    const key = kv[1]!.trim();
    let value = kv[2]!.trim();
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
      value = value.slice(1, -1);
    if (key in section) {
      const prev = section[key]!;
      section[key] = Array.isArray(prev) ? [...prev, value] : [prev, value];
    } else section[key] = value;
  }
  if (comments)
    losses.t1(`${lang}/comment`, `${comments} comment line(s) dropped (INI family has no comment IR)`);
  return root;
}
function emitIni(v: DocData, lang: string, losses: Losses): string {
  if (!isObj(v)) {
    losses.t1(`${lang}/scalar`, "non-object value wrapped as value=...");
    return `value = ${typeof v === "string" ? v : JSON.stringify(v)}\n`;
  }
  const scalar = (x: DocData): string => {
    if (typeof x === "string") return x;
    losses.t1(`${lang}/type`, `${typeof x} value stringified (${lang} values are strings)`);
    return x === null ? "" : typeof x === "object" ? JSON.stringify(x) : String(x);
  };
  const out: string[] = [];
  const section = (name: string | null, obj: Record<string, DocData>) => {
    if (name !== null) out.push(`[${name}]`);
    for (const [k, x] of Object.entries(obj)) {
      if (Array.isArray(x)) {
        for (const item of x) out.push(`${k} = ${scalar(item)}`);
      } else if (isObj(x)) {
        losses.t1(`${lang}/nested`, `nested object ${k} flattened with dotted keys`);
        for (const [k2, x2] of Object.entries(x))
          out.push(`${k}.${k2} = ${scalar(x2)}`);
      } else out.push(`${k} = ${scalar(x)}`);
    }
    out.push("");
  };
  const flat: Record<string, DocData> = {};
  const sections: [string, Record<string, DocData>][] = [];
  for (const [k, x] of Object.entries(v)) {
    if (isObj(x)) sections.push([k, x]);
    else flat[k] = x;
  }
  if (Object.keys(flat).length || !sections.length) section(null, flat);
  for (const [name, obj] of sections) section(name, obj);
  return out.join("\n").trimEnd() + "\n";
}
export const ini = dataPreset("lang/ini", "INI", ["ini", "cfg"],
  (s, l) => parseIni(s, "ini", l), (v, l) => emitIni(v, "ini", l));
export const editorconfig = dataPreset("lang/editorconfig", "EditorConfig",
  ["editorconfig"],
  (s, l) => parseIni(s, "editorconfig", l),
  (v, l) => emitIni(v, "editorconfig", l));
/** systemd-analyze verify refuses a .service with assignments outside a
 *  section or no ExecStart=/ExecStop=/SuccessAction=. Emit a loadable
 *  unit always: doc embeds become a commented listing over a no-op
 *  service; flat keys move into [Unit]; a missing service command
 *  defaults to /bin/true. Every invention is a named T1. */
function emitSystemdUnit(v: DocData, losses: Losses): string {
  if (isDocEmbed(v)) {
    losses.t1("systemd-unit/doc-embed",
      "document/code listing kept as comments over a no-op service " +
      "(ExecStart=/bin/true); it does not run the source");
    return [...docEmbedComments(v, ";"), "",
      "[Unit]", "Description=slop doc embed (see comments above)", "",
      "[Service]", "ExecStart=/bin/true", "",
      "[Install]", "WantedBy=multi-user.target", ""].join("\n");
  }
  const root: Record<string, DocData> = {};
  if (isObj(v)) {
    const flat: Record<string, DocData> = {};
    for (const [k, x] of Object.entries(v))
      if (isObj(x)) root[k] = { ...x }; else flat[k] = x;
    if (Object.keys(flat).length) {
      losses.t1("systemd-unit/flat-keys",
        "top-level keys moved into [Unit] (assignments outside a section are invalid)");
      root.Unit = { ...flat, ...(isObj(root.Unit) ? root.Unit : {}) };
    }
  } else {
    losses.t1("systemd-unit/scalar", "non-object value kept as [Unit] Description");
    root.Unit = { Description: typeof v === "string" ? v : JSON.stringify(v) };
  }
  const service = isObj(root.Service) ? root.Service : {};
  if (!("ExecStart" in service) && !("ExecStop" in service) &&
      !("SuccessAction" in service)) {
    losses.t1("systemd-unit/exec-start-default",
      "no ExecStart=/ExecStop=/SuccessAction= in source; ExecStart=/bin/true " +
      "added so the unit loads (it runs nothing)");
    service.ExecStart = "/bin/true";
  }
  root.Service = service;
  return emitIni(root, "systemd-unit", losses);
}
export const systemdUnit = dataPreset("lang/systemd-unit", "systemd Unit",
  ["service", "unit"],
  (s, l) => parseIni(s, "systemd-unit", l),
  (v, l) => emitSystemdUnit(v, l));

// ---- Java Properties --------------------------------------------------------
function parseProperties(src: string, losses: Losses): DocData {
  const obj: Record<string, DocData> = {};
  const raw = lines(src);
  let comments = 0;
  for (let i = 0; i < raw.length; i++) {
    let line = raw[i]!;
    while (/\\$/.test(line) && !/\\\\$/.test(line) && i + 1 < raw.length)
      line = line.slice(0, -1) + raw[++i]!.trimStart();
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith("#") || t.startsWith("!")) { comments++; continue; }
    const m = /^((?:\\.|[^=:\s])+)\s*(?:[=:]|\s)\s*(.*)$/.exec(t) ??
      /^(\S+)$/.exec(t);
    if (!m) continue;
    const unesc = (s: string) => s
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\(.)/g, (_, c) => ({ n: "\n", t: "\t", r: "\r" }[c as string] ?? c));
    obj[unesc(m[1]!)] = unesc(m[2] ?? "");
  }
  if (comments)
    losses.t1("properties/comment", `${comments} comment line(s) dropped`);
  return obj;
}
export const properties = dataPreset("lang/properties", "Java Properties",
  ["properties"], parseProperties,
  (v, l) => {
    if (!isObj(v)) {
      l.t1("properties/scalar", "non-object value wrapped as value=...");
      return `value=${typeof v === "string" ? v : JSON.stringify(v)}\n`;
    }
    const out: string[] = [];
    const walk = (prefix: string, obj: Record<string, DocData>) => {
      for (const [k, x] of Object.entries(obj)) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (isObj(x)) walk(key, x);
        else if (Array.isArray(x)) {
          l.t1("properties/array", `array ${key} joined with commas`);
          out.push(`${key}=${x.map(String).join(",")}`);
        } else {
          if (typeof x !== "string")
            l.t1("properties/type", `${typeof x} value stringified`);
          out.push(`${key}=${String(x ?? "").replace(/\n/g, "\\n")}`);
        }
      }
    };
    walk("", v);
    return out.join("\n") + "\n";
  });

// ---- dotenv -----------------------------------------------------------------
export const dotenv = dataPreset("lang/dotenv", "dotenv", ["env"],
  (src, losses) => {
    const obj: Record<string, DocData> = {};
    let comments = 0;
    for (const raw of lines(src)) {
      const t = raw.trim();
      if (!t) continue;
      if (t.startsWith("#")) { comments++; continue; }
      const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/.exec(t);
      if (!m) {
        losses.t1("dotenv/line", `unparseable line dropped: ${t}`);
        continue;
      }
      let value = m[2]!.trim();
      if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
        try { value = JSON.parse(value) as string; }
        catch { value = value.slice(1, -1); }
      } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
        value = value.slice(1, -1);
      } else {
        value = value.replace(/\s+#.*$/, "").trim();
      }
      if (/\$\{?[A-Za-z_]/.test(value))
        losses.t1("dotenv/interpolation",
          `variable reference in ${m[1]} kept literal, not expanded`);
      obj[m[1]!] = value;
    }
    if (comments) losses.t1("dotenv/comment", `${comments} comment line(s) dropped`);
    return obj;
  },
  (v, l) => {
    if (!isObj(v)) {
      l.t1("dotenv/scalar", "non-object value wrapped as VALUE=...");
      return `VALUE=${typeof v === "string" ? v : JSON.stringify(v)}\n`;
    }
    const out: string[] = [];
    for (const [k, x] of Object.entries(v)) {
      const key = k.replace(/[^A-Za-z0-9_]/g, "_").toUpperCase();
      if (key !== k) l.t1("dotenv/key", `key ${k} normalised to ${key}`);
      let value: string;
      if (typeof x === "string") value = x;
      else if (isObj(x) || Array.isArray(x)) {
        l.t1("dotenv/nested", `nested value ${k} JSON-encoded`);
        value = JSON.stringify(x);
      } else {
        l.t1("dotenv/type", `${typeof x} value stringified`);
        value = String(x ?? "");
      }
      out.push(`${key}=${/[\s#"'$]/.test(value) ? JSON.stringify(value) : value}`);
    }
    return out.join("\n") + "\n";
  });

// ---- CSV / TSV ----------------------------------------------------------------
function parseDelimited(src: string, delim: string, lang: string,
  losses: Losses): DocData {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", inQuotes = false;
  const s = src.replace(/\r\n?/g, "\n");
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') { cell += '"'; i++; }
        else inQuotes = false;
      } else cell += c;
    } else if (c === '"' && cell === "") inQuotes = true;
    else if (c === delim) { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  const data = rows.filter((r) => r.length > 1 || (r[0] ?? "").trim() !== "");
  if (!data.length) return [];
  const header = data[0]!;
  const out: DocData[] = [];
  for (const r of data.slice(1)) {
    if (r.length !== header.length)
      losses.t1(`${lang}/ragged`,
        `row has ${r.length} cells, header has ${header.length}; padded/truncated`);
    const obj: Record<string, DocData> = {};
    header.forEach((h, idx) => { obj[h] = r[idx] ?? ""; });
    out.push(obj);
  }
  return out;
}
function emitDelimited(v: DocData, delim: string, lang: string,
  losses: Losses): string {
  const cell = (x: DocData): string => {
    let s: string;
    if (typeof x === "string") s = x;
    else if (x === null) s = "";
    else if (typeof x === "number" || typeof x === "boolean") {
      losses.t1(`${lang}/type`, `${typeof x} cell stringified (${lang} cells are strings)`);
      s = String(x);
    } else {
      losses.t1(`${lang}/nested`, "nested cell JSON-encoded");
      s = JSON.stringify(x);
    }
    return delim === "," && /[",\n]/.test(s)
      ? `"${s.replace(/"/g, '""')}"`
      : s.replace(/[\t\n]/g, " ");
  };
  if (Array.isArray(v) && v.length && v.every(isObj)) {
    const header = [...new Set(v.flatMap((o) => Object.keys(o as object)))];
    return [header.map(cell).join(delim),
      ...v.map((o) => header.map((h) => cell((o as Record<string, DocData>)[h] ?? null)).join(delim)),
    ].join("\n") + "\n";
  }
  if (Array.isArray(v)) {
    if (v.length)
      losses.t1(`${lang}/header`,
        "array-of-arrays written without a header; lifting it back treats row 1 as the header");
    return v.map((r) => Array.isArray(r) ? r.map(cell).join(delim) : cell(r))
      .join("\n") + (v.length ? "\n" : "");
  }
  if (isObj(v)) {
    losses.t1(`${lang}/object`, "object written as key/value rows");
    return [["key", "value"].join(delim),
      ...Object.entries(v).map(([k, x]) => [cell(k), cell(x)].join(delim)),
    ].join("\n") + "\n";
  }
  return cell(v) + "\n";
}
export const csv = dataPreset("lang/csv", "CSV", ["csv"],
  (s, l) => parseDelimited(s, ",", "csv", l),
  (v, l) => emitDelimited(v, ",", "csv", l));
export const tsv = dataPreset("lang/tsv", "TSV", ["tsv"],
  (s, l) => parseDelimited(s, "\t", "tsv", l),
  (v, l) => emitDelimited(v, "\t", "tsv", l));

// ================================================================ config
// ---- Dockerfile ---------------------------------------------------------------
export const dockerfile = dataPreset("lang/dockerfile", "Dockerfile",
  ["dockerfile"],
  (src, losses) => {
    const instructions: DocData[] = [];
    const raw = lines(src);
    let comments = 0;
    for (let i = 0; i < raw.length; i++) {
      let line = raw[i]!.trim();
      while (line.endsWith("\\") && i + 1 < raw.length)
        line = line.slice(0, -1).trimEnd() + " " + raw[++i]!.trim();
      if (!line) continue;
      if (line.startsWith("#")) {
        comments++;
        if (/^#\s*(syntax|escape|check)=/.test(line))
          losses.t1("dockerfile/directive", `parser directive dropped: ${line}`);
        continue;
      }
      const m = /^([A-Za-z]+)\s*(.*)$/.exec(line);
      if (!m) {
        losses.t1("dockerfile/line", `unparseable line kept as RUN: ${line}`);
        instructions.push({ instruction: "RUN", args: line });
        continue;
      }
      instructions.push({ instruction: m[1]!.toUpperCase(), args: m[2]!.trim() });
    }
    if (comments)
      losses.t1("dockerfile/comment", `${comments} comment line(s) dropped`);
    return { instructions };
  },
  (v, l) => {
    if (isObj(v) && Array.isArray(v.instructions)) {
      const out: string[] = [];
      for (const [k, x] of Object.entries(v)) {
        if (k === "instructions") continue;
        l.t1("dockerfile/extra", `extra key ${k} kept as a comment`);
        out.push(`# ${k}: ${JSON.stringify(x)}`);
      }
      for (const ins of v.instructions) {
        if (isObj(ins))
          out.push(`${String(ins.instruction ?? "RUN").toUpperCase()} ${String(ins.args ?? "")}`.trimEnd());
        else out.push(`RUN ${String(ins)}`);
      }
      return out.join("\n") + "\n";
    }
    if (isObj(v)) {
      l.t1("dockerfile/object", "object bridged as ENV instructions");
      return Object.entries(v)
        .map(([k, x]) => `ENV ${k.replace(/[^A-Za-z0-9_]/g, "_").toUpperCase()}=${typeof x === "string" ? x : JSON.stringify(x)}`)
        .join("\n") + "\n";
    }
    l.t1("dockerfile/scalar", "scalar value kept as a comment");
    return `# ${JSON.stringify(v)}\n`;
  });

// ---- nginx --------------------------------------------------------------------
function parseNginx(src: string, losses: Losses): DocData {
  let comments = 0;
  const noComments = src.replace(/(^|\s)#.*$/gm, (m, p1) => { comments++; return p1; });
  if (comments) losses.t1("nginx/comment", `${comments} comment(s) dropped`);
  let pos = 0;
  const s = noComments;
  function block(): Record<string, DocData> {
    const obj: Record<string, DocData> = {};
    const put = (key: string, value: DocData) => {
      if (key in obj) {
        const prev = obj[key]!;
        obj[key] = Array.isArray(prev) ? [...prev, value] : [prev, value];
      } else obj[key] = value;
    };
    for (;;) {
      while (pos < s.length && /\s/.test(s[pos]!)) pos++;
      if (pos >= s.length || s[pos] === "}") { pos++; return obj; }
      // read a statement head up to ; or {
      let head = "", inStr = "";
      while (pos < s.length) {
        const c = s[pos]!;
        if (inStr) {
          head += c;
          if (c === inStr) inStr = "";
          pos++; continue;
        }
        if (c === '"' || c === "'") { inStr = c; head += c; pos++; continue; }
        if (c === ";" || c === "{" || c === "}") break;
        head += c; pos++;
      }
      head = head.trim().replace(/\s+/g, " ");
      if (s[pos] === "{") {
        pos++;
        const inner = block();
        if (head) put(head, inner);
      } else {
        if (s[pos] === ";") pos++;
        if (head) {
          const sp = head.indexOf(" ");
          if (sp < 0) put(head, "");
          else put(head.slice(0, sp), head.slice(sp + 1));
        }
      }
    }
  }
  return block();
}
function emitNginx(v: DocData, losses: Losses, indent = 0): string {
  const pad = "    ".repeat(indent);
  if (!isObj(v)) {
    losses.t1("nginx/scalar", "non-object value kept as a comment");
    return `${pad}# ${JSON.stringify(v)}\n`;
  }
  const out: string[] = [];
  for (const [k, x] of Object.entries(v)) {
    const values = Array.isArray(x) ? x : [x];
    for (const item of values) {
      if (isObj(item)) {
        out.push(`${pad}${k} {`);
        out.push(emitNginx(item, losses, indent + 1).trimEnd());
        out.push(`${pad}}`);
      } else if (Array.isArray(item)) {
        losses.t1("nginx/array", `nested array under ${k} JSON-encoded`);
        out.push(`${pad}${k} ${JSON.stringify(item)};`);
      } else {
        if (typeof item !== "string")
          losses.t1("nginx/type", `${typeof item} value stringified`);
        out.push(item === "" || item === null
          ? `${pad}${k};` : `${pad}${k} ${String(item)};`);
      }
    }
  }
  return out.join("\n") + "\n";
}
export const nginxConfig = dataPreset("lang/nginx-config",
  "nginx Configuration", ["conf"],
  (s, l) => parseNginx(s, l), (v, l) => emitNginx(v, l));

// ================================================================ build
// Shared build shape: {vars: {NAME: "value"}, targets: [{name, deps: [],
// commands: [], kind?, srcs?}], extra?: [{name, args}]} — extra holds
// format-specific commands (CMake) that other build formats report T1.
type BuildTarget = { name: string; deps: string[]; commands: string[];
  kind?: string; srcs?: string[] };
function buildValue(vars: Record<string, DocData>, targets: BuildTarget[],
  extra: DocData[] = []): DocData {
  return {
    vars,
    targets: targets.map((t) => ({
      name: t.name, deps: t.deps, commands: t.commands,
      ...(t.kind ? { kind: t.kind } : {}),
      ...(t.srcs?.length ? { srcs: t.srcs } : {}),
    })) as unknown as DocData,
    ...(extra.length ? { extra: extra as unknown as DocData } : {}),
  };
}
function readBuild(v: DocData, lang: string, losses: Losses):
  { vars: Record<string, DocData>; targets: BuildTarget[]; extra: DocData[] } {
  if (!isObj(v) || !Array.isArray(v.targets)) {
    if (isObj(v)) {
      losses.t1(`${lang}/object`, "plain object bridged as build variables");
      return { vars: v, targets: [], extra: [] };
    }
    losses.t1(`${lang}/scalar`, "scalar value has no build meaning; dropped");
    return { vars: {}, targets: [], extra: [] };
  }
  const targets: BuildTarget[] = [];
  for (const t of v.targets) {
    if (!isObj(t)) continue;
    const strs = (x: DocData) => Array.isArray(x) ? x.map(String) : [];
    targets.push({
      name: String(t.name ?? "all"), deps: strs(t.deps ?? []),
      commands: strs(t.commands ?? []),
      kind: typeof t.kind === "string" ? t.kind : undefined,
      srcs: strs(t.srcs ?? []),
    });
  }
  return {
    vars: isObj(v.vars) ? v.vars : {},
    targets,
    extra: Array.isArray(v.extra) ? v.extra : [],
  };
}

// ---- Makefile -----------------------------------------------------------------
export const makefile = dataPreset("lang/makefile", "Makefile", ["mk"],
  (src, losses) => {
    const vars: Record<string, DocData> = {};
    const targets: BuildTarget[] = [];
    let current: BuildTarget | null = null;
    let comments = 0;
    const raw = lines(src);
    for (let i = 0; i < raw.length; i++) {
      let line = raw[i]!;
      while (line.endsWith("\\") && i + 1 < raw.length)
        line = line.slice(0, -1) + " " + raw[++i]!.trim();
      if (line.startsWith("\t")) {
        if (current) current.commands.push(line.trim());
        else losses.t1("makefile/recipe", "recipe line without a target dropped");
        continue;
      }
      const t = line.trim();
      if (!t) continue;
      if (t.startsWith("#")) { comments++; continue; }
      const varM = /^([A-Za-z_][A-Za-z0-9_]*)\s*([:?+]?=)\s*(.*)$/.exec(t);
      if (varM && !t.includes(":")) {
        if (/\$\(/.test(varM[3]!))
          losses.t1("makefile/function",
            `make function in ${varM[1]} kept literal, not evaluated`);
        vars[varM[1]!] = varM[3]!.trim();
        current = null;
        continue;
      }
      if (/^(ifeq|ifneq|ifdef|ifndef|else|endif|include|define|endef|export|unexport)\b/.test(t)) {
        losses.t2("makefile/conditional",
          `make conditional/include is native-only: ${t.slice(0, 60)}`);
        current = null;
        continue;
      }
      const rule = /^([^:=#]+?)\s*:\s*([^#]*)$/.exec(t);
      if (rule) {
        const names = rule[1]!.trim().split(/\s+/);
        const deps = rule[2]!.trim() ? rule[2]!.trim().split(/\s+/) : [];
        if (names.some((n) => n.includes("%")))
          losses.t1("makefile/pattern", "pattern rule kept with % in the target name");
        if (names[0] === ".PHONY") {
          losses.t1("makefile/phony", ".PHONY declaration dropped");
          current = null;
          continue;
        }
        current = { name: names[0]!, deps, commands: [] };
        if (names.length > 1)
          losses.t1("makefile/multi-target",
            `extra targets ${names.slice(1).join(" ")} share the recipe; only ${names[0]} kept`);
        targets.push(current);
        continue;
      }
      losses.t1("makefile/line", `unparseable line dropped: ${t.slice(0, 60)}`);
    }
    if (comments) losses.t1("makefile/comment", `${comments} comment line(s) dropped`);
    return buildValue(vars, targets);
  },
  (v, l) => {
    // `make -n` refuses a makefile with no target ("No targets"), and a
    // doc embed is not make data: render it as a commented listing over
    // a no-op default target instead of `$slop = doc` / JSON variables.
    if (isDocEmbed(v)) {
      l.t1("makefile/doc-embed",
        "document/code listing kept as comments over a no-op `all` target; " +
        "it does not build or run the source");
      return [...docEmbedComments(v, "#"), "",
        ".PHONY: all", "all:", "\t@true", ""].join("\n");
    }
    const { vars, targets, extra } = readBuild(v, "makefile", l);
    if (extra.length)
      l.t1("makefile/extra", `${extra.length} foreign build command(s) dropped`);
    const out: string[] = [];
    for (const [k, x] of Object.entries(vars)) {
      // Plain-object keys/values are not necessarily make syntax: a key
      // with spaces/`:`/`#`/`=` breaks the assignment, `#` in a value
      // starts a comment, and `$(...)` would expand if the var is used.
      const name = k.replace(/[^A-Za-z0-9_.-]/g, "_");
      if (name !== k)
        l.t1("makefile/var-name", `variable name ${JSON.stringify(k)} sanitized to ${name}`);
      let value = typeof x === "string" ? x : JSON.stringify(x);
      if (/[#\n]|\$\(|\$\{/.test(value)) {
        l.t1("makefile/var-escape",
          `value of ${name} escaped for make (#, newline, $(...) expansion)`);
        value = value.replace(/\$/g, "$$$$").replace(/#/g, "\\#")
          .replace(/\s*\n\s*/g, " ");
      }
      out.push(`${name} = ${value}`);
    }
    if (Object.keys(vars).length) out.push("");
    if (!targets.length) {
      l.t1("makefile/default-target",
        "no targets in source; no-op `all` target added (make refuses " +
        "a target-less makefile)");
      out.push(".PHONY: all", "all:", "\t@true", "");
    }
    for (const t of targets) {
      const deps = [...t.deps, ...(t.srcs ?? [])];
      if (t.srcs?.length)
        l.t1("makefile/srcs", `sources of ${t.name} bridged as prerequisites`);
      if (t.kind)
        l.t1("makefile/kind", `target kind ${t.kind} has no make equivalent`);
      out.push(`${t.name}:${deps.length ? " " + deps.join(" ") : ""}`);
      for (const c of t.commands) out.push(`\t${c}`);
      out.push("");
    }
    return out.join("\n").trimEnd() + "\n";
  });

// ---- CMake ----------------------------------------------------------------------
export const cmake = dataPreset("lang/cmake", "CMake", ["cmake"],
  (src, losses) => {
    const vars: Record<string, DocData> = {};
    const targets: BuildTarget[] = [];
    const extra: DocData[] = [];
    const byName = new Map<string, BuildTarget>();
    const noComments = src.replace(/(^|\s)#.*$/gm, "$1");
    const cmdRe = /([A-Za-z_][A-Za-z0-9_]*)\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g;
    const argsOf = (s: string): string[] =>
      [...s.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!);
    for (const m of noComments.matchAll(cmdRe)) {
      const cmd = m[1]!.toLowerCase();
      const args = argsOf(m[2]!);
      if (cmd === "set" && args.length >= 2) {
        vars[args[0]!] = args.slice(1).join(" ");
      } else if (cmd === "project" && args.length) {
        vars.PROJECT_NAME = args[0]!;
      } else if (cmd === "cmake_minimum_required") {
        vars.CMAKE_MINIMUM_REQUIRED = args.join(" ");
      } else if (["add_executable", "add_library", "add_custom_target"].includes(cmd)
                 && args.length) {
        const t: BuildTarget = {
          name: args[0]!, deps: [], commands: [],
          kind: cmd === "add_library" ? "library" : "binary",
          srcs: args.slice(1).filter((a) => !/^(STATIC|SHARED|MODULE|INTERFACE|OBJECT)$/.test(a)),
        };
        targets.push(t);
        byName.set(t.name, t);
      } else if (cmd === "target_link_libraries" && args.length >= 2) {
        const t = byName.get(args[0]!);
        const deps = args.slice(1).filter((a) => !/^(PUBLIC|PRIVATE|INTERFACE)$/.test(a));
        if (t) t.deps.push(...deps);
        else extra.push({ name: cmd, args: args.join(" ") });
      } else if (cmd === "add_dependencies" && args.length >= 2) {
        const t = byName.get(args[0]!);
        if (t) t.deps.push(...args.slice(1));
        else extra.push({ name: cmd, args: args.join(" ") });
      } else if (/^(if|elseif|else|endif|foreach|endforeach|while|endwhile|function|endfunction|macro|endmacro)$/.test(cmd)) {
        losses.t2("cmake/control", `CMake ${cmd}() control flow is native-only`);
      } else {
        extra.push({ name: cmd, args: args.join(" ") });
      }
    }
    if (/\$\{/.test(src))
      losses.t1("cmake/variable", "${VAR} references kept literal, not evaluated");
    return buildValue(vars, targets, extra);
  },
  (v, l) => {
    const { vars, targets, extra } = readBuild(v, "cmake", l);
    const out: string[] = [];
    const min = vars.CMAKE_MINIMUM_REQUIRED;
    out.push(`cmake_minimum_required(VERSION ${
      typeof min === "string" ? min.replace(/^VERSION\s*/i, "") : "3.16"})`);
    if (typeof vars.PROJECT_NAME === "string")
      out.push(`project(${vars.PROJECT_NAME})`);
    for (const [k, x] of Object.entries(vars)) {
      if (k === "CMAKE_MINIMUM_REQUIRED" || k === "PROJECT_NAME") continue;
      const raw = typeof x === "string" ? x : JSON.stringify(x);
      // Unquoted JSON / ${...} in a set() argument is parsed by CMake
      // (variable expansion, syntax errors on ${fib(10)}); a bracket
      // argument is literal. Plain tokens keep the plain form.
      if (/^[A-Za-z0-9_./:+-]+$/.test(raw)) out.push(`set(${k} ${raw})`);
      else {
        let eq = "=";
        while (raw.includes(`]${eq}]`)) eq += "=";
        out.push(`set(${k} [${eq}[${raw}]${eq}])`);
      }
    }
    for (const t of targets) {
      const srcDeps = t.srcs?.length ? []
        : t.deps.filter((d) => /\.(c|cc|cpp|cxx|rs|go|java)$/.test(d));
      const srcs = t.srcs?.length ? t.srcs : srcDeps;
      const linkDeps = t.deps.filter((d) => !srcDeps.includes(d));
      if (t.commands.length)
        l.t1("cmake/commands",
          `recipe commands of ${t.name} have no direct CMake form; kept as a comment`);
      out.push(t.kind === "library"
        ? `add_library(${t.name}${srcs.length ? " " + srcs.join(" ") : ""})`
        : `add_executable(${t.name}${srcs.length ? " " + srcs.join(" ") : " main.c"})`);
      if (linkDeps.length)
        out.push(`target_link_libraries(${t.name} ${linkDeps.join(" ")})`);
      for (const c of t.commands) out.push(`# recipe: ${c}`);
    }
    for (const e of extra)
      if (isObj(e)) out.push(`${String(e.name)}(${String(e.args ?? "")})`);
    return out.join("\n") + "\n";
  });

// ---- Bazel BUILD ------------------------------------------------------------------
export const bazel = dataPreset("lang/bazel", "Bazel BUILD", ["bazel", "bzl"],
  (src, losses) => {
    const vars: Record<string, DocData> = {};
    const targets: BuildTarget[] = [];
    const extra: DocData[] = [];
    // Split top-level calls name(...) with balanced parens.
    let i = 0;
    const s = src.replace(/(^|\s)#.*$/gm, "$1");
    while (i < s.length) {
      const m = /([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(s.slice(i));
      if (!m) break;
      const start = i + m.index;
      let depth = 0, j = start + m[0].length - 1;
      let inStr = "";
      for (; j < s.length; j++) {
        const c = s[j]!;
        if (inStr) { if (c === inStr && s[j - 1] !== "\\") inStr = ""; continue; }
        if (c === '"' || c === "'") inStr = c;
        else if (c === "(") depth++;
        else if (c === ")") { depth--; if (depth === 0) break; }
      }
      const callText = s.slice(start, j + 1);
      i = j + 1;
      const rule = m[1]!;
      if (rule === "load") { extra.push({ name: "load", args: callText.slice(5, -1).trim() }); continue; }
      // kwargs via the python-literal value parser on a dict-ified body
      const body = callText.slice(callText.indexOf("(") + 1, -1);
      let kwargs: Record<string, DocData> = {};
      try {
        const parsed = new ValueParser(`{${body}}`,
          { lang: "bazel", comments: false, unquotedKeys: true,
            singleQuotes: true, trailingCommas: true, python: true },
          losses).parse();
        if (isObj(parsed)) kwargs = parsed;
      } catch {
        losses.t1("bazel/rule", `${rule}(...) arguments not literal; kept as extra`);
        extra.push({ name: rule, args: body.trim() });
        continue;
      }
      const name = typeof kwargs.name === "string" ? kwargs.name : rule;
      const strs = (x: DocData) => Array.isArray(x) ? x.map(String)
        : typeof x === "string" ? [x] : [];
      const rest = Object.keys(kwargs).filter((k) =>
        !["name", "srcs", "deps", "hdrs"].includes(k));
      if (rest.length)
        losses.t1("bazel/attrs",
          `${rule} attributes ${rest.join(", ")} dropped (not in the build shape)`);
      targets.push({
        name, kind: rule,
        deps: strs(kwargs.deps ?? []).map((d) => d.replace(/^:/, "")),
        commands: [],
        srcs: [...strs(kwargs.srcs ?? []), ...strs(kwargs.hdrs ?? [])],
      });
    }
    return buildValue(vars, targets, extra);
  },
  (v, l) => {
    const { vars, targets, extra } = readBuild(v, "bazel", l);
    const out: string[] = [];
    for (const e of extra)
      if (isObj(e)) out.push(`${String(e.name)}(${String(e.args ?? "")})`);
    if (Object.keys(vars).length)
      l.t1("bazel/vars", "build variables have no BUILD-file form; kept as comments"),
      out.push(...Object.entries(vars).map(([k, x]) => `# ${k} = ${JSON.stringify(x)}`));
    for (const t of targets) {
      if (t.commands.length)
        l.t1("bazel/commands",
          `recipe commands of ${t.name} dropped (Bazel rules are declarative)`);
      const rule = t.kind === "binary" ? "cc_binary"
        : t.kind === "library" ? "cc_library"
        : t.kind && /^[a-z_]+$/.test(t.kind) ? t.kind : "cc_binary";
      const parts = [`    name = ${JSON.stringify(t.name)},`];
      if (t.srcs?.length)
        parts.push(`    srcs = [${t.srcs.map((x) => JSON.stringify(x)).join(", ")}],`);
      if (t.deps.length)
        parts.push(`    deps = [${t.deps.map((d) =>
          JSON.stringify(d.startsWith("//") || d.startsWith("@") ? d : `:${d}`)).join(", ")}],`);
      out.push(`${rule}(\n${parts.join("\n")}\n)`);
    }
    return out.join("\n\n") + "\n";
  });

// ---- justfile ---------------------------------------------------------------------
export const just = dataPreset("lang/just", "justfile", ["just"],
  (src, losses) => {
    const vars: Record<string, DocData> = {};
    const targets: BuildTarget[] = [];
    let current: BuildTarget | null = null;
    let comments = 0;
    for (const raw of lines(src)) {
      if (/^[ \t]/.test(raw) && raw.trim()) {
        if (current) current.commands.push(raw.trim());
        continue;
      }
      const t = raw.trim();
      if (!t) continue;
      if (t.startsWith("#")) { comments++; continue; }
      if (t.startsWith("[")) {
        losses.t1("just/attribute", `recipe attribute dropped: ${t}`);
        continue;
      }
      const setM = /^set\s+([\w-]+)(?:\s*:=\s*(.+))?$/.exec(t);
      if (setM) { vars[`set ${setM[1]}`] = (setM[2] ?? "true").replace(/^"|"$/g, ""); continue; }
      const aliasM = /^alias\s+(\S+)\s*:=\s*(\S+)$/.exec(t);
      if (aliasM) {
        targets.push({ name: aliasM[1]!, deps: [aliasM[2]!], commands: [] });
        current = null;
        continue;
      }
      const varM = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:=\s*(.+)$/.exec(t);
      if (varM) {
        vars[varM[1]!] = varM[2]!.trim().replace(/^"|"$/g, "");
        current = null;
        continue;
      }
      const recipe = /^@?([A-Za-z_][A-Za-z0-9_-]*)((?:\s+[^:]+?)?)\s*:\s*(.*)$/.exec(t);
      if (recipe) {
        const params = (recipe[2] ?? "").trim();
        if (params)
          losses.t1("just/params",
            `recipe parameters (${params}) dropped from ${recipe[1]}`);
        current = {
          name: recipe[1]!,
          deps: recipe[3]!.trim() ? recipe[3]!.trim().split(/\s+/) : [],
          commands: [],
        };
        targets.push(current);
        continue;
      }
      losses.t1("just/line", `unparseable line dropped: ${t.slice(0, 60)}`);
    }
    if (comments) losses.t1("just/comment", `${comments} comment line(s) dropped`);
    return buildValue(vars, targets);
  },
  (v, l) => {
    const { vars, targets, extra } = readBuild(v, "just", l);
    if (extra.length)
      l.t1("just/extra", `${extra.length} foreign build command(s) dropped`);
    const out: string[] = [];
    for (const [k, x] of Object.entries(vars)) {
      if (k.startsWith("set ")) out.push(`${k} := ${JSON.stringify(String(x))}`);
      else out.push(`${k} := ${JSON.stringify(typeof x === "string" ? x : JSON.stringify(x))}`);
    }
    if (Object.keys(vars).length) out.push("");
    for (const t of targets) {
      if (t.srcs?.length)
        l.t1("just/srcs", `sources of ${t.name} bridged as dependencies`);
      if (t.kind) l.t1("just/kind", `target kind ${t.kind} has no just equivalent`);
      const deps = [...t.deps, ...(t.srcs ?? [])];
      out.push(`${t.name}:${deps.length ? " " + deps.join(" ") : ""}`);
      for (const c of t.commands) out.push(`    ${c}`);
      out.push("");
    }
    return out.join("\n").trimEnd() + "\n";
  });

// ================================================================ stylesheet
// Brace core (Less) + indented core (Sass/Stylus) over rule/var blocks.
function liftBraceStyle(src: string, lang: string, losses: Losses): DocBlock[] {
  let s = src;
  if (lang === "less")
    s = s.replace(/\/\/.*$/gm, ""); // line comments
  let pos = 0;
  function parseLevel(): DocBlock[] {
    const blocks: DocBlock[] = [];
    for (;;) {
      while (pos < s.length && /\s/.test(s[pos]!)) pos++;
      if (pos >= s.length || s[pos] === "}") { pos++; return blocks; }
      if (s.startsWith("/*", pos)) {
        const end = s.indexOf("*/", pos + 2);
        const text = s.slice(pos + 2, end < 0 ? s.length : end).trim();
        blocks.push({ kind: "comment", text });
        pos = end < 0 ? s.length : end + 2;
        continue;
      }
      // read prelude up to { ; or }
      let prelude = "", depth = 0;
      while (pos < s.length) {
        const c = s[pos]!;
        if (c === "(") depth++;
        if (c === ")") depth--;
        if (depth === 0 && (c === "{" || c === ";" || c === "}")) break;
        prelude += c; pos++;
      }
      prelude = prelude.trim().replace(/\s+/g, " ");
      const term = s[pos];
      if (term === "{") {
        pos++;
        // mixin definition .name(@a) { } / .name() { } is native in Less
        if (/^[.#][\w-]+\s*\(/.test(prelude)) {
          losses.t2(`${lang}/mixin`, `mixin definition ${prelude} is native-only`);
          let d = 1, body = "";
          while (pos < s.length && d > 0) {
            const c = s[pos++]!;
            if (c === "{") d++;
            if (c === "}") { d--; if (d === 0) break; }
            body += c;
          }
          blocks.push({ kind: "raw", lang, source: `${prelude} {${body}}` });
          continue;
        }
        const inner = parseLevel();
        const declarations = inner
          .filter((b): b is Extract<DocBlock, { kind: "var" }> => b.kind === "var")
          .map((b) => ({ prop: b.name, value: b.value }));
        const children = inner.filter((b) => b.kind !== "var");
        blocks.push({ kind: "rule", selector: prelude, declarations,
          ...(children.length ? { children } : {}) });
      } else {
        if (term === ";") pos++;
        if (!prelude) continue;
        const varM = /^@([\w-]+)\s*:\s*(.+)$/.exec(prelude);
        const declM = /^([-\w]+)\s*:\s*(.+)$/.exec(prelude);
        if (varM) blocks.push({ kind: "var", name: varM[1]!, value: varM[2]!.trim() });
        else if (prelude.startsWith("@"))
          blocks.push({ kind: "rule", selector: prelude, declarations: [],
            statement: true });
        else if (/^[.#][\w-]+\s*\(/.test(prelude)) {
          losses.t2(`${lang}/mixin-call`, `mixin call ${prelude} is native-only`);
          blocks.push({ kind: "raw", lang, source: `${prelude};` });
        } else if (declM)
          // declaration at this level: encode as var so the parent rule
          // (or top level) can collect it; top-level ones become rules.
          blocks.push({ kind: "var", name: declM[1]!, value: declM[2]!.trim() });
        else {
          losses.t1(`${lang}/statement`, `unparseable statement kept as comment: ${prelude}`);
          blocks.push({ kind: "comment", text: prelude });
        }
      }
      if (term === "}") return blocks;
    }
  }
  const blocks = parseLevel();
  const varNames = new Set(blocks.filter((b) => b.kind === "var")
    .map((b) => (b as { name: string }).name));
  const fix = (bs: DocBlock[]) => {
    for (const b of bs) {
      if (b.kind === "rule") {
        for (const d of b.declarations)
          d.value = d.value.replace(/@([\w-]+)/g,
            (m, n: string) => varNames.has(n) ? `$${n}` : m);
        if (b.children) fix(b.children);
      }
    }
  };
  fix(blocks);
  return blocks;
}

function liftIndentedStyle(src: string, lang: string, losses: Losses): DocBlock[] {
  type Node = { indent: number; text: string; children: Node[] };
  const roots: Node[] = [];
  const stack: Node[] = [];
  for (const raw of lines(src)) {
    if (!raw.trim()) continue;
    const indent = raw.length - raw.trimStart().length;
    const node: Node = { indent, text: raw.trim(), children: [] };
    while (stack.length && stack[stack.length - 1]!.indent >= indent) stack.pop();
    if (stack.length) stack[stack.length - 1]!.children.push(node);
    else roots.push(node);
    stack.push(node);
  }
  const isDecl = (text: string): { prop: string; value: string } | null => {
    // Sass: prop: value   Stylus: prop value / prop: value
    const colon = /^([-\w]+)\s*:\s+(\S.*)$/.exec(text) ??
      /^([-\w]+):(\S.*)$/.exec(text);
    if (colon && !text.startsWith("@") && !/[{}]/.test(text))
      return { prop: colon[1]!, value: colon[2]!.trim() };
    if (lang === "stylus") {
      const space = /^([a-z-]+)\s+(\S.*)$/.exec(text);
      if (space && !text.includes("(") || (space && /^[a-z-]+$/.test(space[1]!) &&
          !/[.#:&]/.test(text)))
        return { prop: space[1]!, value: space[2]!.trim() };
    }
    return null;
  };
  const toBlocks = (nodes: Node[]): DocBlock[] => {
    const blocks: DocBlock[] = [];
    for (const n of nodes) {
      const t = n.text;
      if (t.startsWith("//") || t.startsWith("/*")) {
        blocks.push({ kind: "comment", text: t.replace(/^\/\/\s?|^\/\*\s?|\*\/$/g, "") });
        continue;
      }
      const varM = /^\$?([\w-]+)\s*[:=]\s*(.+)$/.exec(t);
      if ((t.startsWith("$") || (lang === "stylus" && /^[a-z][\w-]*\s*=/.test(t))) &&
          varM && !n.children.length) {
        blocks.push({ kind: "var", name: varM[1]!, value: varM[2]!.trim() });
        continue;
      }
      if (/^(@mixin|=|@function|@include|\+)/.test(t)) {
        losses.t2(`${lang}/mixin`, `mixin/function ${t.slice(0, 50)} is native-only`);
        blocks.push({ kind: "raw", lang,
          source: [t, ...n.children.map((c) => `  ${c.text}`)].join("\n") });
        continue;
      }
      if (t.startsWith("@import") || t.startsWith("@charset") ||
          t.startsWith("@use") || t.startsWith("@forward")) {
        blocks.push({ kind: "rule", selector: t, declarations: [], statement: true });
        continue;
      }
      // selector (possibly @media etc.) with children
      const declarations: { prop: string; value: string }[] = [];
      const childBlocks: DocBlock[] = [];
      for (const c of n.children) {
        const d = !c.children.length ? isDecl(c.text) : null;
        if (d) declarations.push(d);
        else childBlocks.push(...toBlocks([c]));
      }
      if (!n.children.length) {
        const d = isDecl(t);
        if (d) {
          blocks.push({ kind: "var", name: d.prop, value: d.value });
          continue;
        }
      }
      blocks.push({ kind: "rule", selector: t, declarations,
        ...(childBlocks.length ? { children: childBlocks } : {}) });
    }
    return blocks;
  };
  const blocks = toBlocks(roots);
  const varNames = new Set(blocks.filter((b) => b.kind === "var")
    .map((b) => (b as { name: string }).name));
  const fix = (bs: DocBlock[]) => {
    for (const b of bs) {
      if (b.kind === "rule") {
        for (const d of b.declarations)
          if (varNames.has(d.value.trim())) d.value = `$${d.value.trim()}`;
        if (b.children) fix(b.children);
      }
    }
  };
  fix(blocks);
  return blocks;
}

function dataToStyleBlocks(v: DocData, lang: string, losses: Losses): DocBlock[] {
  if (!isObj(v)) {
    losses.t1(`${lang}/data`, "non-object data kept as a comment");
    return [{ kind: "comment", text: JSON.stringify(v) }];
  }
  const blocks: DocBlock[] = [];
  for (const [key, x] of Object.entries(v)) {
    if (key.startsWith("$") && typeof x === "string")
      blocks.push({ kind: "var", name: key.slice(1), value: x });
    else if (isObj(x)) {
      const declarations: { prop: string; value: string }[] = [];
      const children: DocBlock[] = [];
      for (const [prop, val] of Object.entries(x)) {
        if (isObj(val)) children.push(...dataToStyleBlocks({ [prop]: val }, lang, losses));
        else declarations.push({ prop, value: String(val) });
      }
      blocks.push({ kind: "rule", selector: key, declarations,
        ...(children.length ? { children } : {}) });
    } else {
      losses.t1(`${lang}/data`, `data entry ${key} kept as a comment`);
      blocks.push({ kind: "comment", text: `${key}: ${JSON.stringify(x)}` });
    }
  }
  return blocks;
}

function emitStyle(blocks: DocBlock[], lang: string, losses: Losses): string {
  const flat: DocBlock[] = [];
  for (const b of blocks) {
    if (b.kind === "data") flat.push(...dataToStyleBlocks(b.value, lang, losses));
    else flat.push(b);
  }
  const indented = lang === "sass" || lang === "stylus";
  const varPrefix = lang === "less" ? "@" : "$";
  const value = (v: string) => lang === "less"
    ? v.replace(/\$([\w-]+)/g, "@$1") : v;
  const render = (b: DocBlock, depth: number): string[] => {
    const pad = "  ".repeat(depth);
    switch (b.kind) {
      case "var":
        return [`${pad}${varPrefix}${b.name}: ${value(b.value)}${indented ? "" : ";"}`];
      case "comment":
        return [`${pad}${indented ? "//" : "/*"} ${b.text.replace(/\n/g, " ")}${indented ? "" : " */"}`];
      case "raw":
        return [rawText(b.lang, b.source, lang, losses,
          (s) => `${pad}${indented ? "//" : "/*"} ${s}${indented ? "" : " */"}`)];
      case "rule": {
        if (b.statement) return [`${pad}${b.selector}${indented ? "" : ";"}`];
        if (indented) {
          return [
            `${pad}${b.selector}`,
            ...b.declarations.map((d) => `${pad}  ${d.prop}: ${value(d.value)}`),
            ...(b.children ?? []).flatMap((c) => render(c, depth + 1)),
          ];
        }
        return [
          `${pad}${b.selector} {`,
          ...b.declarations.map((d) => `${pad}  ${d.prop}: ${value(d.value)};`),
          ...(b.children ?? []).flatMap((c) => render(c, depth + 1)),
          `${pad}}`,
        ];
      }
      default:
        losses.t1(`${lang}/prose`, `${b.kind} block kept as a comment in ${lang}`);
        return [`${pad}${indented ? "//" : "/*"} ${blockPlain(b).replace(/\n/g, " ")}${indented ? "" : " */"}`];
    }
  };
  return flat.flatMap((b) => render(b, 0)).join("\n") + "\n";
}

export const less = docPreset("lang/less", "Less", ["less"],
  (s, l) => liftBraceStyle(s, "less", l),
  (b, l) => emitStyle(b, "less", l));
export const sass = docPreset("lang/sass", "Sass (indented)", ["sass"],
  (s, l) => liftIndentedStyle(s, "sass", l),
  (b, l) => emitStyle(b, "sass", l));
export const stylus = docPreset("lang/stylus", "Stylus", ["styl"],
  (s, l) => liftIndentedStyle(s, "stylus", l),
  (b, l) => emitStyle(b, "stylus", l));

// ================================================================ schema
// Decl-based presets. Emit side: struct/enum/alias/fn/import/const/comment
// map to schema constructs; doc/native/other decls refuse T2 (native
// verbatim only in its home format). Fn bodies are not schema: a body
// beyond a single return is T2 on emit, never silently dropped.
function declPreset(id: string, name: string, extensions: string[],
  semantics: Semantics,
  lift: (src: string, losses: Losses) => Decl[],
  emit: (decls: Decl[], losses: Losses) => string) {
  return definePreset({
    schema: "slop.preset/1", id, name, extensions, semantics,
    lift(source) {
      const losses = new Losses();
      return { module: { decls: lift(source, losses) }, losses };
    },
    emit(module) {
      const losses = new Losses();
      return { code: emit(module.decls, losses), losses };
    },
  });
}
function nativeDecl(lang: string, construct: string, source: string,
  msg: string, losses: Losses): Decl {
  losses.t2(`${lang}/${construct}`, msg);
  return { kind: "native", source: source.trim(), lang };
}
/** Shared emit guard: returns comment text for decls a schema can't hold. */
function schemaGuard(d: Decl, lang: string, losses: Losses,
  comment: (s: string) => string, allowFnBody = false): string | null {
  switch (d.kind) {
    case "comment": return comment(d.text);
    case "native":
      return d.lang === lang ? d.source
        : (losses.t2(`native/${d.lang}`,
            `native ${d.lang} block cannot emit as ${lang}`),
          comment(`slop T2 native ${d.lang}: ${d.source.replace(/\n/g, " ").slice(0, 100)}`));
    case "doc":
      losses.t2(`${lang}/document`, "document decl has no schema form");
      return comment("slop T2 document");
    case "fn":
      if (!allowFnBody && (d.body.length > 1 ||
          (d.body.length === 1 && d.body[0]!.kind !== "return")))
        losses.t2(`${lang}/fn-body`,
          `function body of ${d.name} is not schema; only the signature emits`);
      return null;
    default:
      return null;
  }
}

// ---- Avro ---------------------------------------------------------------------
const AVRO_SCALARS: Record<string, Type> = {
  boolean: T.bool, int: T.int, long: T.int, float: T.float,
  double: T.float, string: T.string, null: T.named("null"),
};
function avroType(v: DocData, losses: Losses): Type {
  if (typeof v === "string") {
    if (v === "bytes" || v === "fixed") {
      losses.t1("avro/bytes", "bytes/fixed lowered to a named type");
      return T.named(v);
    }
    return AVRO_SCALARS[v] ?? T.named(v.split(".").pop()!);
  }
  if (Array.isArray(v)) {
    const nonNull = v.filter((x) => x !== "null");
    if (nonNull.length === 1 && v.length === 2)
      return T.option(avroType(nonNull[0]!, losses));
    losses.t1("avro/union", "non-nullable union lowered to any");
    return T.any;
  }
  if (isObj(v)) {
    if (v.logicalType)
      losses.t1("avro/logical-type", `logicalType ${String(v.logicalType)} dropped`);
    if (v.type === "array") return T.array(avroType(v.items ?? "string", losses));
    if (v.type === "map")
      return T.map(T.string, avroType(v.values ?? "string", losses));
    if (typeof v.type === "string") return avroType(v.type, losses);
    if (Array.isArray(v.type)) return avroType(v.type, losses);
  }
  return T.any;
}
function avroDecls(v: DocData, losses: Losses): Decl[] {
  if (Array.isArray(v)) return v.flatMap((x) => avroDecls(x, losses));
  if (!isObj(v)) {
    losses.t1("avro/scalar", "bare primitive schema has no decl form");
    return [];
  }
  if (typeof v.protocol === "string" || Array.isArray(v.types) ||
      isObj(v.messages)) {
    const decls: Decl[] = [];
    if (Array.isArray(v.types))
      decls.push(...v.types.flatMap((x) => avroDecls(x, losses)));
    if (isObj(v.messages)) {
      for (const [name, msg] of Object.entries(v.messages)) {
        if (!isObj(msg)) continue;
        const params: Param[] = Array.isArray(msg.request)
          ? msg.request.filter(isObj).map((p) => ({
              name: String(p.name ?? "arg"),
              type: avroType(p.type ?? "string", losses),
            }))
          : [];
        decls.push({ kind: "fn", name, params,
          ret: avroType(msg.response ?? "null", losses), body: [],
          exported: true });
      }
    }
    return decls;
  }
  const name = typeof v.name === "string" ? v.name.split(".").pop()! : "Record";
  if (v.type === "record" && Array.isArray(v.fields)) {
    const fields = v.fields.filter(isObj).map((f) => {
      if ("default" in f)
        losses.t1("avro/default", `default for field ${String(f.name)} dropped`);
      return { name: String(f.name ?? "field"),
        type: avroType(f.type ?? "string", losses) };
    });
    return [{ kind: "struct", name, fields, exported: true }];
  }
  if (v.type === "enum" && Array.isArray(v.symbols))
    return [{ kind: "enum", name, variants: v.symbols.map(String),
      exported: true }];
  if (v.type === "fixed")
    return [{ kind: "alias", name, type: T.named("fixed") }];
  if (typeof v.type === "string")
    return [{ kind: "alias", name, type: avroType(v, losses) }];
  losses.t1("avro/schema", "unrecognised Avro schema shape dropped");
  return [];
}
function typeToAvro(t: Type | undefined): DocData {
  if (!t) return "string";
  switch (t.kind) {
    case "int": return "long";
    case "float": return "double";
    case "bool": return "boolean";
    case "string": return "string";
    case "void": return "null";
    case "any": return "string";
    case "array": return { type: "array", items: typeToAvro(t.of) };
    case "map": return { type: "map", values: typeToAvro(t.value) };
    case "option": return ["null", typeToAvro(t.of)];
    case "named": return t.name;
    case "fn": return "string";
  }
}
export const avro = declPreset("lang/avro", "Apache Avro", ["avsc"],
  SCHEMA_SEM,
  (src, losses) => {
    let v: DocData;
    try { v = JSON.parse(src) as DocData; }
    catch (e) { throw new Error(`invalid Avro JSON: ${(e as Error).message}`); }
    return avroDecls(v, losses);
  },
  (decls, losses) => {
    const types: DocData[] = [];
    const messages: Record<string, DocData> = {};
    for (const d of decls) {
      const guard = schemaGuard(d, "avro", losses, () => "");
      if (guard !== null) {
        if (guard) losses.t1("avro/comment", "comment/native text cannot live in Avro JSON");
        continue;
      }
      if (d.kind === "struct")
        types.push({ type: "record", name: d.name,
          fields: d.fields.map((f) => ({ name: f.name, type: typeToAvro(f.type) })) });
      else if (d.kind === "enum")
        types.push({ type: "enum", name: d.name, symbols: d.variants });
      else if (d.kind === "alias")
        types.push({ type: "record", name: d.name, fields: [] }),
        losses.t1("avro/alias", `alias ${d.name} emitted as an empty record`);
      else if (d.kind === "fn")
        messages[d.name] = {
          request: d.params.map((p) => ({ name: p.name, type: typeToAvro(p.type) })),
          response: typeToAvro(d.ret),
        };
      else if (d.kind === "import")
        losses.t1("avro/import", `import ${d.source} dropped (Avro names are global)`);
      else if (d.kind === "const")
        losses.t2("avro/const", `const ${d.name} has no Avro form`);
    }
    if (Object.keys(messages).length)
      return JSON.stringify({ protocol: "Slop", types, messages }, null, 2) + "\n";
    return JSON.stringify(types.length === 1 ? types[0] : types, null, 2) + "\n";
  });

// ---- JSON Schema ----------------------------------------------------------------
function jsonSchemaType(v: DocData, losses: Losses): Type {
  if (!isObj(v)) return T.any;
  if (typeof v.$ref === "string")
    return T.named(v.$ref.split("/").pop()!);
  if (Array.isArray(v.enum)) return T.string;
  if (Array.isArray(v.type)) {
    const nonNull = v.type.filter((x) => x !== "null");
    if (nonNull.length === 1)
      return T.option(jsonSchemaType({ ...v, type: nonNull[0] }, losses));
    losses.t1("json-schema/union", "multi-type union lowered to any");
    return T.any;
  }
  if (v.format)
    losses.t1("json-schema/format", `format ${String(v.format)} dropped`);
  switch (v.type) {
    case "integer": case "number": return v.type === "integer" ? T.int : T.float;
    case "boolean": return T.bool;
    case "string": return T.string;
    case "array": return T.array(jsonSchemaType(v.items ?? {}, losses));
    case "object":
      if (isObj(v.additionalProperties))
        return T.map(T.string, jsonSchemaType(v.additionalProperties, losses));
      return T.any;
    case "null": return T.named("null");
    default:
      if (Array.isArray(v.anyOf) || Array.isArray(v.oneOf) || Array.isArray(v.allOf)) {
        const list = (v.anyOf ?? v.oneOf ?? v.allOf) as DocData[];
        const refs = list.filter((x) => isObj(x) && typeof x.$ref === "string");
        if (refs.length === list.length && refs.length === 1)
          return jsonSchemaType(refs[0]!, losses);
        losses.t1("json-schema/composition",
          "anyOf/oneOf/allOf composition lowered to any");
        return T.any;
      }
      return T.any;
  }
}
function jsonSchemaDecl(name: string, v: DocData, losses: Losses): Decl | null {
  if (!isObj(v)) return null;
  if (Array.isArray(v.enum) && v.enum.every((x) => typeof x === "string"))
    return { kind: "enum", name, variants: v.enum as string[], exported: true };
  if (v.type === "object" && isObj(v.properties)) {
    const required = new Set(Array.isArray(v.required) ? v.required.map(String) : []);
    const fields = Object.entries(v.properties).map(([fname, ftype]) => {
      const t = jsonSchemaType(ftype, losses);
      return { name: fname,
        type: required.has(fname) || t.kind === "option" ? t : T.option(t) };
    });
    return { kind: "struct", name, fields, exported: true };
  }
  return { kind: "alias", name, type: jsonSchemaType(v, losses) };
}
function typeToJsonSchema(t: Type | undefined): DocData {
  if (!t) return {};
  switch (t.kind) {
    case "int": return { type: "integer" };
    case "float": return { type: "number" };
    case "bool": return { type: "boolean" };
    case "string": return { type: "string" };
    case "void": return { type: "null" };
    case "any": return {};
    case "array": return { type: "array", items: typeToJsonSchema(t.of) };
    case "map": return { type: "object",
      additionalProperties: typeToJsonSchema(t.value) };
    case "option": {
      const inner = typeToJsonSchema(t.of);
      return isObj(inner) && typeof inner.type === "string"
        ? { ...inner, type: [inner.type, "null"] }
        : { anyOf: [inner, { type: "null" }] };
    }
    case "named": return { $ref: `#/$defs/${t.name}` };
    case "fn": return {};
  }
}
export const jsonSchema = declPreset("lang/json-schema", "JSON Schema",
  ["jsonschema"], SCHEMA_SEM,
  (src, losses) => {
    let v: DocData;
    try { v = JSON.parse(src) as DocData; }
    catch (e) { throw new Error(`invalid JSON Schema JSON: ${(e as Error).message}`); }
    if (!isObj(v)) throw new Error("JSON Schema must be an object");
    const decls: Decl[] = [];
    const defs = isObj(v.$defs) ? v.$defs
      : isObj(v.definitions) ? v.definitions : {};
    for (const [name, def] of Object.entries(defs)) {
      const d = jsonSchemaDecl(name, def, losses);
      if (d) decls.push(d);
    }
    const { $defs: _a, definitions: _b, $schema: _c, ...root } = v;
    if (Object.keys(root).length && !(typeof root.$ref === "string" &&
        Object.keys(root).length === 1)) {
      const title = typeof root.title === "string" ? root.title : "Root";
      const d = jsonSchemaDecl(title, root as DocData, losses);
      if (d && !decls.some((x) => "name" in x && x.name === title))
        decls.unshift(d);
    }
    return decls;
  },
  (decls, losses) => {
    const defs: Record<string, DocData> = {};
    for (const d of decls) {
      const guard = schemaGuard(d, "json-schema", losses, () => "");
      if (guard !== null) {
        if (guard) losses.t1("json-schema/comment", "comment/native text dropped");
        continue;
      }
      if (d.kind === "struct") {
        const properties: Record<string, DocData> = {};
        const required: string[] = [];
        for (const f of d.fields) {
          properties[f.name] = typeToJsonSchema(f.type);
          if (f.type?.kind !== "option") required.push(f.name);
        }
        defs[d.name] = { type: "object", properties,
          ...(required.length ? { required } : {}) };
      } else if (d.kind === "enum")
        defs[d.name] = { type: "string", enum: d.variants };
      else if (d.kind === "alias")
        defs[d.name] = typeToJsonSchema(d.type);
      else if (d.kind === "fn")
        losses.t2("json-schema/fn", `fn ${d.name} has no JSON Schema form`);
      else if (d.kind === "import")
        losses.t1("json-schema/import", `import ${d.source} dropped`);
      else if (d.kind === "const")
        defs[d.name] = { const: d.value.kind === "string" || d.value.kind === "int" ||
          d.value.kind === "float" || d.value.kind === "bool" ? d.value.value : null };
    }
    const names = Object.keys(defs);
    return JSON.stringify({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      ...(names.length ? { $ref: `#/$defs/${names[0]}` } : {}),
      $defs: defs,
    }, null, 2) + "\n";
  });

// ---- OpenAPI ---------------------------------------------------------------------
export const openapi = declPreset("lang/openapi", "OpenAPI", ["openapi"],
  { ...SCHEMA_SEM, async: "promise" },
  (src, losses) => {
    let v: DocData;
    if (src.trimStart().startsWith("{")) {
      try { v = JSON.parse(src) as DocData; }
      catch (e) { throw new Error(`invalid OpenAPI JSON: ${(e as Error).message}`); }
    } else v = parseYaml(src, losses);
    if (!isObj(v)) throw new Error("OpenAPI document must be an object");
    const decls: Decl[] = [];
    const components = isObj(v.components) ? v.components : {};
    const schemas = isObj(components.schemas) ? components.schemas : {};
    for (const [name, def] of Object.entries(schemas)) {
      const d = jsonSchemaDecl(name, def, losses);
      if (d) decls.push(d);
    }
    for (const section of ["security", "webhooks", "callbacks"])
      if (v[section] !== undefined)
        losses.t2(`openapi/${section}`, `${section} is native-only in this subset`);
    const paths = isObj(v.paths) ? v.paths : {};
    for (const [path, item] of Object.entries(paths)) {
      if (!isObj(item)) continue;
      for (const method of ["get", "post", "put", "patch", "delete"]) {
        const op = item[method];
        if (!isObj(op)) continue;
        const name = typeof op.operationId === "string" ? op.operationId
          : `${method}${path.replace(/[^A-Za-z0-9]+(.)/g,
              (_, c: string) => c.toUpperCase()).replace(/[^A-Za-z0-9]/g, "")}`;
        const params: Param[] = [];
        if (Array.isArray(op.parameters))
          for (const p of op.parameters)
            if (isObj(p) && typeof p.name === "string")
              params.push({ name: p.name,
                type: jsonSchemaType(isObj(p.schema) ? p.schema : {}, losses) });
        if (isObj(op.requestBody) && isObj(op.requestBody.content)) {
          const json = op.requestBody.content["application/json"];
          if (isObj(json) && isObj(json.schema))
            params.push({ name: "body",
              type: jsonSchemaType(json.schema, losses) });
        }
        let ret: Type = T.void;
        if (isObj(op.responses)) {
          for (const code of ["200", "201", "default"]) {
            const resp = op.responses[code];
            if (isObj(resp) && isObj(resp.content)) {
              const json = resp.content["application/json"];
              if (isObj(json) && isObj(json.schema))
                ret = jsonSchemaType(json.schema, losses);
              break;
            }
          }
        }
        losses.t1("openapi/route",
          `${method.toUpperCase()} ${path} lowered to fn ${name}; route/method not in IR`);
        decls.push({ kind: "fn", name, params, ret, body: [], async: true,
          exported: true });
      }
    }
    return decls;
  },
  (decls, losses) => {
    const schemas: Record<string, DocData> = {};
    const paths: Record<string, DocData> = {};
    for (const d of decls) {
      const guard = schemaGuard(d, "openapi", losses, () => "");
      if (guard !== null) {
        if (guard) losses.t1("openapi/comment", "comment/native text dropped");
        continue;
      }
      if (d.kind === "struct") {
        const properties: Record<string, DocData> = {};
        const required: string[] = [];
        for (const f of d.fields) {
          const s = typeToJsonSchema(f.type);
          properties[f.name] = isObj(s) && typeof s.$ref === "string"
            ? { $ref: s.$ref.replace("#/$defs/", "#/components/schemas/") } : s;
          if (f.type?.kind !== "option") required.push(f.name);
        }
        schemas[d.name] = { type: "object", properties,
          ...(required.length ? { required } : {}) };
      } else if (d.kind === "enum")
        schemas[d.name] = { type: "string", enum: d.variants };
      else if (d.kind === "alias")
        schemas[d.name] = typeToJsonSchema(d.type);
      else if (d.kind === "fn") {
        losses.t1("openapi/route",
          `fn ${d.name} emitted as GET /${d.name}; original route not in IR`);
        paths[`/${d.name}`] = { get: {
          operationId: d.name,
          parameters: d.params.map((p) => ({
            name: p.name, in: "query", required: p.type?.kind !== "option",
            schema: typeToJsonSchema(p.type),
          })),
          responses: { "200": { description: "OK",
            content: { "application/json": {
              schema: typeToJsonSchema(d.ret) } } } },
        } };
      } else if (d.kind === "import")
        losses.t1("openapi/import", `import ${d.source} dropped`);
      else if (d.kind === "const")
        losses.t2("openapi/const", `const ${d.name} has no OpenAPI form`);
    }
    return emitYaml({
      openapi: "3.0.3",
      info: { title: "Slop", version: "0.1.0" },
      paths,
      components: { schemas },
    } as DocData);
  });

// ---- Cap'n Proto -------------------------------------------------------------------
const CAPNP_SCALARS: Record<string, Type> = {
  Bool: T.bool, Int8: T.int, Int16: T.int, Int32: T.int, Int64: T.int,
  UInt8: T.int, UInt16: T.int, UInt32: T.int, UInt64: T.int,
  Float32: T.float, Float64: T.float, Text: T.string, Data: T.named("Data"),
  Void: T.void, AnyPointer: T.any,
};
function capnpType(s: string, losses: Losses): Type {
  const t = s.trim();
  const list = /^List\((.+)\)$/.exec(t);
  if (list) return T.array(capnpType(list[1]!, losses));
  if (t.includes("("))
    losses.t1("capnproto/generic", `generic type ${t} lowered to its head`);
  return CAPNP_SCALARS[t] ?? T.named(t.split(".").pop()!.replace(/\(.*\)$/, ""));
}
export const capnproto = declPreset("lang/capnproto", "Cap'n Proto",
  ["capnp"], SCHEMA_SEM,
  (src, losses) => {
    const decls: Decl[] = [];
    const s = src.replace(/#.*$/gm, "");
    let i = 0;
    const skipBlock = () => {
      let depth = 0;
      while (i < s.length) {
        if (s[i] === "{") depth++;
        if (s[i] === "}") { depth--; if (depth <= 0) { i++; return; } }
        i++;
      }
    };
    while (i < s.length) {
      const rest = s.slice(i);
      const wsM = /^\s+/.exec(rest);
      if (wsM) { i += wsM[0].length; continue; }
      let m: RegExpExecArray | null;
      if ((m = /^using\s+(?:(\w+)\s*=\s*)?import\s+"([^"]+)";/.exec(rest))) {
        decls.push({ kind: "import", source: m[2]!,
          ...(m[1] ? { alias: m[1] } : {}) });
        i += m[0].length; continue;
      }
      if ((m = /^using\s+(\w+)\s*=\s*([\w.()]+);/.exec(rest))) {
        decls.push({ kind: "alias", name: m[1]!, type: capnpType(m[2]!, losses) });
        i += m[0].length; continue;
      }
      if ((m = /^const\s+(\w+)\s*:\s*([\w.()]+)\s*=\s*([^;]+);/.exec(rest))) {
        let value: Expr;
        try { value = parseExpr(m[3]!.trim()); }
        catch { value = { kind: "string", value: m[3]!.trim() }; }
        decls.push({ kind: "const", name: m[1]!,
          type: capnpType(m[2]!, losses), value, exported: true });
        i += m[0].length; continue;
      }
      if ((m = /^(struct|enum|interface|annotation)\s+(\w+)(?:\s*\([^)]*\))?\s*\{/.exec(rest))) {
        const kind = m[1]!, name = m[2]!;
        i += m[0].length;
        if (kind === "annotation") {
          losses.t2("capnproto/annotation", `annotation ${name} is native-only`);
          i--; skipBlock();
          decls.push({ kind: "native", source: m[0], lang: "capnproto" });
          continue;
        }
        // collect body with brace balance
        let depth = 1, body = "";
        while (i < s.length && depth > 0) {
          const c = s[i++]!;
          if (c === "{") depth++;
          if (c === "}") { depth--; if (depth === 0) break; }
          body += c;
        }
        if (/\bunion\s*\{/.test(body))
          losses.t2("capnproto/union", `union in ${name} is native-only`);
        if (kind === "enum") {
          const variants = [...body.matchAll(/(\w+)\s*@\d+\s*;/g)].map((x) => x[1]!);
          decls.push({ kind: "enum", name, variants, exported: true });
        } else if (kind === "struct") {
          const fields: { name: string; type?: Type }[] = [];
          for (const f of body.matchAll(/(\w+)\s*@(\d+)\s*:\s*([\w.()]+)\s*(?:=[^;]*)?;/g))
            fields.push({ name: f[1]!, type: capnpType(f[3]!, losses) });
          losses.t1("capnproto/ordinal",
            `field ordinals in ${name} dropped; emit renumbers sequentially`);
          decls.push({ kind: "struct", name, fields, exported: true });
        } else { // interface: methods -> fns
          for (const f of body.matchAll(
              /(\w+)\s*@\d+\s*\(([^)]*)\)\s*(?:->\s*\(([^)]*)\))?\s*;/g)) {
            const params: Param[] = f[2]!.trim()
              ? f[2]!.split(",").map((p) => {
                  const pm = /(\w+)\s*:\s*([\w.()]+)/.exec(p.trim());
                  return pm ? { name: pm[1]!, type: capnpType(pm[2]!, losses) }
                    : { name: p.trim() };
                })
              : [];
            let ret: Type = T.void;
            if (f[3]) {
              const rm = /(\w+)\s*:\s*([\w.()]+)/.exec(f[3]);
              if (rm) ret = capnpType(rm[2]!, losses);
            }
            decls.push({ kind: "fn", name: f[1]!, params, ret, body: [],
              async: true, exported: true });
          }
          losses.t1("capnproto/interface",
            `interface ${name} lowered to its methods; grouping not in IR`);
        }
        continue;
      }
      // unknown top-level: skip to ; or block
      const semi = rest.indexOf(";");
      const brace = rest.indexOf("{");
      if (brace >= 0 && (semi < 0 || brace < semi)) {
        losses.t1("capnproto/decl", `unknown declaration dropped: ${rest.slice(0, brace).trim()}`);
        i += brace; skipBlock();
      } else if (semi >= 0) {
        const stmt = rest.slice(0, semi).trim();
        if (stmt && !stmt.startsWith("$"))
          losses.t1("capnproto/decl", `unknown declaration dropped: ${stmt.slice(0, 60)}`);
        i += semi + 1;
      } else break;
    }
    return decls;
  },
  (decls, losses) => {
    const typeName = (t: Type | undefined) => typeToName(t,
      { int: "Int64", float: "Float64", bool: "Bool", string: "Text",
        void: "Void", any: "AnyPointer" },
      { array: (s) => `List(${s})`, option: (s) => s,
        map: (k, v) => `List(${v})` });
    const out: string[] = [];
    const methods: string[] = [];
    for (const d of decls) {
      const guard = schemaGuard(d, "capnproto", losses, (s) => `# ${s}`);
      if (guard !== null) { if (guard) out.push(guard); continue; }
      if (d.kind === "import")
        out.push(`using ${d.alias ?? "Import"} = import "${d.source}";`);
      else if (d.kind === "struct") {
        out.push(`struct ${d.name} {`);
        d.fields.forEach((f, idx) => {
          if (f.type?.kind === "option")
            losses.t1("capnproto/option",
              `option field ${f.name} emitted as a plain field (presence is implicit)`);
          if (f.type?.kind === "map")
            losses.t1("capnproto/map", `map field ${f.name} emitted as a List`);
          out.push(`  ${f.name} @${idx} :${typeName(f.type)};`);
        });
        out.push("}");
      } else if (d.kind === "enum") {
        out.push(`enum ${d.name} {`);
        d.variants.forEach((v, idx) => out.push(`  ${v} @${idx};`));
        out.push("}");
      } else if (d.kind === "alias")
        out.push(`using ${d.name} = ${typeName(d.type)};`);
      else if (d.kind === "const")
        out.push(`const ${d.name} :${typeName(d.type)} = ${emitExpr(d.value, "capnproto", losses)};`);
      else if (d.kind === "fn") {
        const params = d.params.map((p) => `${p.name} :${typeName(p.type)}`).join(", ");
        const ret = d.ret && d.ret.kind !== "void"
          ? ` -> (result :${typeName(d.ret)})` : "";
        methods.push(`  ${d.name} @${methods.length} (${params})${ret};`);
      }
      out.push("");
    }
    if (methods.length)
      out.push("interface Slop {", ...methods, "}", "");
    return out.join("\n").trimEnd() + "\n";
  });

// ================================================================ shell
// Subset: assignments, echo/print, simple commands as call exprs, fn,
// if/for/while, return. Pipelines, redirection, job control, globbing and
// process substitution are native T2 — quoting/word-splitting are the
// semantics and are not faked.
type ShellLang = "zsh" | "nushell" | "elvish" | "xonsh";
const SHELL_SEMS: Record<ShellLang, Semantics> = {
  zsh: SHELL_SEM,
  nushell: { ...SHELL_SEM, string: "utf8", memory: "gc", truthiness: "strict-bool" },
  elvish: { ...SHELL_SEM, string: "utf8", memory: "gc" },
  xonsh: { intOverflow: "bigint", division: "floor", truthiness: "python",
    null: "none", string: "utf8", async: "none", memory: "gc" },
};

/** One ${...} expansion -> IR, or null if not an expansion form.
 * Throws on forms outside the subset (caller names the T2). zsh arrays
 * are 1-based: ${xs[2]} is IR xs[1]; ${#xs} is element count in zsh. */
function shellExpansion(inner: string, lang: ShellLang,
  losses?: Losses): Expr | null {
  let m: RegExpExecArray | null;
  const wordVal = (w: string): Expr =>
    /^\$([A-Za-z_]\w*)$/.test(w) ? { kind: "name", name: w.slice(1) }
    : /^-?\d+$/.test(w) ? { kind: "int", value: parseInt(w, 10) }
    : { kind: "string", value: w.replace(/^['"]|['"]$/g, "") };
  if ((m = /^#([A-Za-z_]\w*)(\[@\])?$/.exec(inner)))
    return { kind: "call", callee: { kind: "name", name: "len" },
      args: [{ kind: "name", name: m[1]! }] };
  if ((m = /^([A-Za-z_]\w*)\[([@*]|[^\]]+)\]$/.exec(inner))) {
    if (m[2] === "@" || m[2] === "*") return { kind: "name", name: m[1]! };
    const lenOf = (): Expr => ({ kind: "call",
      callee: { kind: "name", name: "len" },
      args: [{ kind: "name", name: m![1]! }] });
    // zsh subscript range ${xs[2,3]} / ${xs[2,-1]}: slice (1-based incl.)
    const rangeM = /^(-?\d+),(-?\d+)$/.exec(m[2]!);
    if (rangeM && lang === "zsh") {
      const a = parseInt(rangeM[1]!, 10), b = parseInt(rangeM[2]!, 10);
      losses?.t1("zsh/subscript-range",
        `\${${m[1]}[${a},${b}]} lowered to slice()`);
      const start: Expr = a > 0 ? { kind: "int", value: a - 1 }
        : { kind: "binary", op: "+", left: lenOf(),
            right: { kind: "int", value: a } };
      const end: Expr = b > 0 ? { kind: "int", value: b }
        : { kind: "binary", op: "+", left: lenOf(),
            right: { kind: "int", value: b + 1 } };
      return { kind: "call", callee: { kind: "name", name: "slice" },
        args: [{ kind: "name", name: m[1]! }, start, end] };
    }
    if (/^-?\d+$/.test(m[2]!)) {
      const n = parseInt(m[2]!, 10);
      if (n < 0 && lang === "zsh") {
        losses?.t1("zsh/negative-index",
          `\${${m[1]}[${n}]} lowered to ${m[1]}[len${n}]`);
        return { kind: "index", object: { kind: "name", name: m[1]! },
          index: { kind: "binary", op: "+", left: lenOf(),
            right: { kind: "int", value: n } } };
      }
      return { kind: "index", object: { kind: "name", name: m[1]! },
        index: { kind: "int", value: lang === "zsh" ? n - 1 : n } };
    }
    if (/[()]/.test(m[2]!))
      throw new Error(`param-expansion: \${${inner}}`);
    return { kind: "index", object: { kind: "name", name: m[1]! },
      index: /^[A-Za-z_]\w*$/.test(m[2]!)
        ? { kind: "string", value: m[2]! } : wordVal(m[2]!) };
  }
  if ((m = /^([A-Za-z_]\w*)(:-|-|:\+|\+)(.*)$/.exec(inner))) {
    const self: Expr = { kind: "name", name: m[1]! };
    const w = wordVal(m[3]!);
    if (m[2] === ":-" || m[2] === "-") {
      losses?.t1(`${lang}/param-default`,
        `\${${m[1]}${m[2]}...} lowered to ${m[2] === ":-" ? "||" : "??"}`);
      return { kind: "binary", op: m[2] === ":-" ? "||" : "??",
        left: self, right: w };
    }
    losses?.t1(`${lang}/param-alt`, `\${${m[1]}${m[2]}...} lowered to a ternary`);
    return { kind: "ternary",
      cond: { kind: "binary", op: "!=", left: self,
        right: m[2] === ":+" ? { kind: "string", value: "" } : { kind: "null" } },
      then: w, else: { kind: "string", value: "" } };
  }
  if ((m = /^([A-Za-z_]\w*)(\/\/)([^/]*)\/(.*)$/.exec(inner)) ||
      (m = /^([A-Za-z_]\w*)(\/)([^/]*)\/(.*)$/.exec(inner))) {
    losses?.t1(`${lang}/param-replace`,
      `\${${m[1]}${m[2]}a/b} lowered to ${m[2] === "//" ? "replaceAll" : "replace"} (literal pattern)`);
    return { kind: "call",
      callee: { kind: "member", object: { kind: "name", name: m[1]! },
        name: m[2] === "//" ? "replaceAll" : "replace" },
      args: [{ kind: "string", value: m[3]! }, { kind: "string", value: m[4]! }] };
  }
  if ((m = /^([A-Za-z_]\w*)(\^\^|,,|:u|:l)$/.exec(inner))) {
    losses?.t1(`${lang}/param-case`, "parameter case change lowered to a method call");
    return { kind: "call",
      callee: { kind: "member", object: { kind: "name", name: m[1]! },
        name: m[2] === "^^" || m[2] === ":u" ? "upper" : "lower" }, args: [] };
  }
  if ((m = /^([A-Za-z_]\w*):\s*(-?\d+)(?::(-?\d+))?$/.exec(inner))) {
    const off = parseInt(m[2]!, 10);
    losses?.t1(`${lang}/param-substring`, "${x:off:len} lowered to slice()");
    return { kind: "call", callee: { kind: "name", name: "slice" },
      args: [{ kind: "name", name: m[1]! }, { kind: "int", value: off },
        m[3] !== undefined
          ? { kind: "int", value: off + parseInt(m[3], 10) }
          : { kind: "null" }] };
  }
  if (/^[A-Za-z_]\w*[#%@]/.test(inner) || /^!/.test(inner) ||
      /^[A-Za-z_]\w*[:](\?|=)/.test(inner) || /^[A-Za-z_]\w*:/.test(inner))
    throw new Error(`param-expansion: \${${inner}}`);
  return null;
}

/** Shell expression text -> IR expr ($x, ${x}, $((..)), [[ ]], [ -eq ]). */
function parseShellExpr(text: string, lang: ShellLang = "zsh",
  losses?: Losses): Expr {
  let s = text.trim();
  if (lang === "nushell" &&
      (splitShellPipeline(s) !== null || /^\(?\s*if\s/.test(s)))
    return parseShellValue(s, lang, losses);
  // [[ a && b ]] / [ a ] test forms, incl. -z/-n and glob ==; file tests
  // and regex tests throw (caller names the T2), never silently pass.
  const testM = /^\[\[\s*(.*)\s*\]\]$/.exec(s) ?? /^\[\s+(.*)\s+\]$/.exec(s);
  if (testM) {
    const inner = testM[1]!.trim();
    for (const op of ["&&", "||"]) {
      const idx = inner.indexOf(` ${op} `);
      if (idx > 0)
        return { kind: "binary", op,
          left: parseShellExpr(`[[ ${inner.slice(0, idx)} ]]`, lang, losses),
          right: parseShellExpr(`[[ ${inner.slice(idx + 4)} ]]`, lang, losses) };
    }
    if (inner.startsWith("! "))
      return { kind: "unary", op: "!",
        expr: parseShellExpr(`[[ ${inner.slice(2)} ]]`, lang, losses) };
    let m: RegExpExecArray | null;
    if ((m = /^(-z|-n)\s+(.+)$/.exec(inner)))
      return { kind: "binary", op: m[1] === "-z" ? "==" : "!=",
        left: shellArg(m[2]!.trim(), lang, losses),
        right: { kind: "string", value: "" } };
    if (/^-([a-zA-Z])\s+/.test(inner))
      throw new Error(`file-test: ${inner}`);
    if (/\s=~\s/.test(inner)) throw new Error(`regex-test: ${inner}`);
    if ((m = /^(.+?)\s+(==|!=|=)\s+(\S+)$/.exec(inner)) &&
        /[*?]/.test(m[3]!) && !/^["']/.test(m[3]!)) {
      const pat = m[3]!;
      const core = pat.replace(/^\*/, "").replace(/\*$/, "");
      const method = pat.startsWith("*") && pat.endsWith("*") && pat.length > 1
        ? "contains" : pat.endsWith("*") ? "startsWith"
        : pat.startsWith("*") ? "endsWith" : null;
      if (!method || /[*?[\]]/.test(core))
        throw new Error(`glob-test: ${pat}`);
      losses?.t1(`${lang}/glob-test`, `glob test ${pat} lowered to ${method}()`);
      const pred: Expr = { kind: "call",
        callee: { kind: "member",
          object: shellArg(m[1]!.trim(), lang, losses), name: method },
        args: [{ kind: "string", value: core }] };
      return m[2] === "!=" ? { kind: "unary", op: "!", expr: pred } : pred;
    }
    s = inner;
  }
  const arith = /^\$\(\((.*)\)\)$/.exec(s);
  if (arith) s = arith[1]!;
  // elvish prefix arithmetic / count: (+ 1 2), (count $xs), (== $a $b)
  if (lang === "elvish") {
    const pm = /^\((\+|-|\*|\/|%|==|!=|<=|>=|<|>)\s+(.+)\)$/.exec(s);
    if (pm) {
      const args = shellWords(pm[2]!);
      if (args.length === 2)
        return { kind: "binary", op: pm[1]!,
          left: shellArg(args[0]!, lang, losses),
          right: shellArg(args[1]!, lang, losses) };
      if (args.length > 2 && ["+", "*"].includes(pm[1]!))
        return args.map((a) => shellArg(a, lang, losses))
          .reduce((l, r) => ({ kind: "binary", op: pm[1]!, left: l, right: r }));
      throw new Error(`arithmetic: ${text}`);
    }
    const cm = /^\(count\s+(.+)\)$/.exec(s);
    if (cm)
      return { kind: "call", callee: { kind: "name", name: "len" },
        args: [shellArg(cm[1]!.trim(), lang, losses)] };
  }
  if (lang === "nushell") {
    if (/\s=~\s/.test(s)) throw new Error(`regex-test: ${text}`);
    s = s.replace(/\s+mod\s+/g, " % ")
      .replace(/\s+and\s+/g, " && ").replace(/\s+or\s+/g, " || ")
      .replace(/\s+not\s+/g, " !");
    const inM = /^(.+?)\s+(not-in|in)\s+(.+)$/.exec(s);
    if (inM && !/[<>=!&|]/.test(inM[1]!)) {
      losses?.t1("nushell/contains", "in lowered to contains()");
      const pred: Expr = { kind: "call",
        callee: { kind: "member",
          object: parseShellExpr(inM[3]!, lang, losses), name: "contains" },
        args: [parseShellExpr(inM[1]!, lang, losses)] };
      return inM[2] === "not-in" ? { kind: "unary", op: "!", expr: pred } : pred;
    }
  }
  if (lang === "elvish")
    s = s.replace(/\s+and\s+/g, " && ").replace(/\s+or\s+/g, " || ");
  // xonsh/python conditional expression: a if cond else b
  if (lang === "xonsh") {
    const tm = /^(.+?)\s+if\s+(.+?)\s+else\s+(.+)$/.exec(s);
    if (tm && !/^(if|for|while)\b/.test(s))
      return { kind: "ternary",
        cond: parseShellExpr(tm[2]!, lang, losses),
        then: parseShellExpr(tm[1]!, lang, losses),
        else: parseShellExpr(tm[3]!, lang, losses) };
  }
  s = s.replace(/\s-(eq|ne|lt|le|gt|ge)\s/g, (_, op: string) =>
    ` ${{ eq: "==", ne: "!=", lt: "<", le: "<=", gt: ">", ge: ">=" }[op]} `);
  if (/\s-[a-z]\s/.test(s) || /^-[a-z]\s/.test(s))
    throw new Error(`file-test: ${text}`);
  // whole-word ${...} expansion anywhere an atom is expected
  const wholeExp = /^\$\{([^}]*)\}$/.exec(s);
  if (wholeExp) {
    const e = shellExpansion(wholeExp[1]!, lang, losses);
    if (e) return e;
  }
  if (/\$\{[^}]*[:#%@\/]/.test(s.replace(/\$\{#[A-Za-z_]\w*(\[@\])?\}/g, "")))
    throw new Error(`param-expansion: ${text}`);
  s = s.replace(/\$(\d)/g, "__arg$1")
       .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, "$1")
       .replace(/\$([A-Za-z_][A-Za-z0-9_]*)\.(\d+)/g, "$1[$2]")
       .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, "$1");
  // nushell record keys are bare: {a: 1} -> {"a": 1}
  if (lang === "nushell")
    s = s.replace(/([{,]\s*)([A-Za-z_]\w*)\s*:/g, '$1"$2":');
  // bare words in comparisons are strings: x == foo -> x == "foo"
  s = s.replace(/(==|!=)\s*([A-Za-z_][A-Za-z0-9_.-]*)(?=\s*(?:&&|\|\||\)|$))/g,
    (_, op: string, w: string) =>
      ["true", "false", "null"].includes(w) ? `${op} ${w}` : `${op} "${w}"`);
  return parseExpr(s);
}

/** Split a command line into words, respecting quotes. */
function shellWords(line: string): string[] {
  const words: string[] = [];
  let cur = "", inStr = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (inStr) {
      cur += c;
      if (c === inStr && line[i - 1] !== "\\") inStr = "";
      continue;
    }
    // $(( ... )) / ${ ... } / $( ... ) are one word even with spaces:
    // echo $(( 2 ** 10 )) is one argument, not five.
    if (c === "$" && (line[i + 1] === "(" || line[i + 1] === "{")) {
      const open = line[i + 1]!, close = open === "(" ? ")" : "}";
      let depth = 0;
      while (i < line.length) {
        const ch = line[i]!;
        cur += ch; i++;
        if (ch === open) depth++;
        else if (ch === close) { depth--; if (!depth) break; }
      }
      i--;
      continue;
    }
    if (c === '"' || c === "'") { inStr = c; cur += c; continue; }
    if (/\s/.test(c)) {
      if (cur) { words.push(cur); cur = ""; }
      continue;
    }
    cur += c;
  }
  if (cur) words.push(cur);
  return words;
}
/** Blank out quotes and balanced $((..))/${..}/[[..]] spans (same length,
 * so offsets stay valid) for pipeline/and-or scanning. */
function shellBlank(t: string): string {
  const out = t.split("");
  let i = 0;
  const blank = (a: number, b: number) => {
    for (let k = a; k < b && k < out.length; k++) out[k] = " ";
  };
  while (i < t.length) {
    const c = t[i]!;
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < t.length && t[j] !== c) j++;
      blank(i, Math.min(j + 1, t.length)); i = j + 1; continue;
    }
    const open = t.startsWith("$(( ", i) || t.startsWith("$((", i) ? "(("
      : t.startsWith("${", i) ? "{"
      : t.startsWith("[[", i) ? "[["
      : t.startsWith("((", i) ? "((" : null;
    if (open) {
      const close = open === "[[" ? "]]" : open === "((" ? "))" : "}";
      let depth = 0, j = i;
      while (j < t.length) {
        if (t.startsWith(open === "{" ? "{" : open, j)) { depth++; j += open.length; continue; }
        if (t.startsWith(close, j)) {
          depth--; j += close.length;
          if (!depth) break;
          continue;
        }
        j++;
      }
      blank(i, j); i = j; continue;
    }
    i++;
  }
  return out.join("");
}
/** zsh brace expansion: {a,b,c}, pre{a,b}post, {1..3}, {a..c} (bounded). */
function braceExpand(word: string): string[] | null {
  const m = /^([^{}]*)\{([^{}]+)\}([^{}]*)$/.exec(word);
  if (!m || /[$"'\\]/.test(word)) return null;
  const [, pre, inner, post] = m as unknown as [string, string, string, string];
  let items: string[] | null = null;
  const range = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(inner);
  const alpha = /^([a-zA-Z])\.\.([a-zA-Z])$/.exec(inner);
  if (range) {
    const a = parseInt(range[1]!, 10), b = parseInt(range[2]!, 10);
    const step = Math.abs(range[3] ? parseInt(range[3], 10) : 1) || 1;
    if (Math.abs(b - a) / step > 100) return null;
    items = [];
    for (let v = a; a <= b ? v <= b : v >= b; v += a <= b ? step : -step)
      items.push(String(v));
  } else if (alpha) {
    const a = alpha[1]!.charCodeAt(0), b = alpha[2]!.charCodeAt(0);
    if (Math.abs(b - a) > 52) return null;
    items = [];
    for (let v = a; a <= b ? v <= b : v >= b; v += a <= b ? 1 : -1)
      items.push(String.fromCharCode(v));
  } else if (inner.includes(","))
    items = inner.split(",");
  if (!items) return null;
  return items.flatMap((x) => braceExpand(pre + x + post) ?? [pre + x + post]);
}
function shellArg(word: string, lang: ShellLang = "zsh",
  losses?: Losses): Expr {
  if (/^\$\d$/.test(word)) return { kind: "name", name: `__arg${word[1]}` };
  // nushell $"..." interpolation / xonsh f"..." as a command argument
  if ((lang === "nushell" && /^\$"/.test(word)) ||
      (lang === "xonsh" && /^f['"]/.test(word)))
    return parseShellValue(word, lang, losses);
  // zsh ANSI-C quoting $'a\nb'
  if (/^\$'.*'$/.test(word)) {
    losses?.t1(`${lang}/ansi-c-quote`, "$'...' lowered to a plain string");
    return { kind: "string", value: word.slice(2, -1)
      .replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\r/g, "\r")
      .replace(/\\'/g, "'").replace(/\\\\/g, "\\") };
  }
  // concatenation "hi "$name / pre${x}post / 'a'"b" (elvish/zsh word join)
  if (/["']/.test(word) &&
      !/^"[^"]*"$/.test(word) && !/^'[^']*'$/.test(word)) {
    const parts: (string | Expr)[] = [];
    let rest = word, ok = true;
    while (rest) {
      const qm = /^"([^"]*)"|^'([^']*)'/.exec(rest);
      if (qm) {
        const inner = qm[1] ?? qm[2]!;
        if (qm[1] !== undefined && /\$/.test(inner))
          parts.push(shellArg(`"${inner}"`, lang, losses));
        else if (inner) parts.push(inner);
        rest = rest.slice(qm[0].length); continue;
      }
      const vm = /^\$\{[^}]*\}|^\$[A-Za-z_]\w*(?:\[[^\]]+\])?|^\$\d/.exec(rest);
      if (vm) { parts.push(shellArg(vm[0], lang, losses));
        rest = rest.slice(vm[0].length); continue; }
      const bm = /^[^"'$]+/.exec(rest);
      if (bm) { parts.push(bm[0]); rest = rest.slice(bm[0].length); continue; }
      ok = false; break;
    }
    if (ok && parts.length)
      return parts.length === 1 && typeof parts[0] !== "string"
        ? parts[0]! : { kind: "interp", parts };
  }
  const expM = /^\$\{([^}]*)\}$/.exec(word);
  if (expM) {
    const e = shellExpansion(expM[1]!, lang, losses);
    if (e) return e;
  }
  // $xs[2] / $m[key] (zsh 1-based, elvish 0-based)
  const idxM = /^\$([A-Za-z_]\w*)\[([^\]]+)\]$/.exec(word);
  if (idxM) {
    if (idxM[2] === "@" || idxM[2] === "*")
      return { kind: "name", name: idxM[1]! };
    if (/^-?\d+$/.test(idxM[2]!)) {
      const n = parseInt(idxM[2]!, 10);
      return { kind: "index", object: { kind: "name", name: idxM[1]! },
        index: { kind: "int", value: lang === "zsh" ? n - 1 : n } };
    }
    return { kind: "index", object: { kind: "name", name: idxM[1]! },
      index: /^[A-Za-z_]\w*$/.test(idxM[2]!)
        ? { kind: "string", value: idxM[2]! }
        : shellArg(idxM[2]!, lang, losses) };
  }
  // $m.a / $xs.0 cell paths (nushell; harmless elsewhere)
  const cellM = /^\$([A-Za-z_]\w*)\.([A-Za-z_]\w*|\d+)$/.exec(word);
  if (cellM)
    return /^\d+$/.test(cellM[2]!)
      ? { kind: "index", object: { kind: "name", name: cellM[1]! },
          index: { kind: "int", value: parseInt(cellM[2]!, 10) } }
      : { kind: "member", object: { kind: "name", name: cellM[1]! },
          name: cellM[2]! };
  if (/^\$\(\(.*\)\)$/.test(word)) return parseShellExpr(word, lang, losses);
  if (/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(word))
    return { kind: "name", name: word.replace(/^\$\{?|\}$/g, "") };
  if (/^-?[0-9]+$/.test(word)) return { kind: "int", value: parseInt(word, 10) };
  if (/^-?[0-9]*\.[0-9]+$/.test(word)) return { kind: "float", value: parseFloat(word) };
  if ((word.startsWith('"') && word.endsWith('"')) ||
      (word.startsWith("'") && word.endsWith("'"))) {
    const inner = word.slice(1, -1);
    if (word.startsWith('"') && /\$[A-Za-z_{0-9]/.test(inner)) {
      const parts: (string | Expr)[] = [];
      let last = 0;
      for (const m of inner.matchAll(/\$\{([^}]*)\}|\$\{?([A-Za-z_][A-Za-z0-9_]*|\d)\}?/g)) {
        if (m.index! > last) parts.push(inner.slice(last, m.index));
        if (m[1] !== undefined) {
          const e = shellExpansion(m[1], lang, losses);
          parts.push(e ?? (/^[A-Za-z_]\w*$/.test(m[1])
            ? { kind: "name", name: m[1] } as Expr
            : (() => { throw new Error(`param-expansion: ${m[0]}`); })()));
        } else
          parts.push({ kind: "name",
            name: /^\d$/.test(m[2]!) ? `__arg${m[2]}` : m[2]! });
        last = m.index! + m[0].length;
      }
      if (last < inner.length) parts.push(inner.slice(last));
      return parts.length === 1 && typeof parts[0] !== "string"
        ? parts[0]! : { kind: "interp", parts };
    }
    return { kind: "string", value: inner };
  }
  return { kind: "string", value: word };
}
function shellStmt(line: string, lang: ShellLang, known: Set<string>,
  losses: Losses): Stmt | null {
  const t = line.trim().replace(/;$/, "");
  if (!t) return null;
  if (t.startsWith("#")) return { kind: "comment", text: t.replace(/^#\s?/, "") };
  const native = (construct: string, msg: string): Stmt => {
    losses.t2(`${lang}/${construct}`, msg);
    return { kind: "native", source: t, lang };
  };
  // and-or chains (zsh/xonsh): make && echo ok / cmd || exit 1 lower to
  // if / if-not over the command call; exit status is the truth value.
  if (lang === "zsh" || lang === "xonsh") {
    const bare0 = shellBlank(t);
    const ao = /\s(&&|\|\|)\s/.exec(bare0);
    if (ao && !/^(if|while|until)\b/.test(t)) {
      const idx = ao.index;
      const left = shellStmt(t.slice(0, idx).trim(), lang, known, losses);
      const right = shellStmt(t.slice(idx + ao[0].length).trim(), lang,
        known, losses);
      if (left?.kind === "expr" && right) {
        // [[ a || b ]] && cmd: the || was inside [[ ]], blanked above
        losses.t1(`${lang}/and-or`,
          `${ao[1]} chain lowered to a conditional; exit status is the truth value`);
        return { kind: "if",
          cond: ao[1] === "&&" ? left.expr
            : { kind: "unary", op: "!", expr: left.expr },
          then: [right] };
      }
      return native("and-or", `and-or chain outside subset: ${t.slice(0, 60)}`);
    }
  }
  // nushell/elvish pipeline subset: $xs | length, "hi" | str upcase,
  // $xs | each {|x| ... } — value stages in parseShellValue, each here.
  if ((lang === "nushell" || lang === "elvish") && /\s\|\s/.test(shellBlank(t))) {
    const eachM = /^(.+?)\s*\|\s*each\s+\{\|(\w+)\|\s*(.+?)\s*\}$/.exec(t);
    // only value iterables ($xs, [..], (..)); `ls | each` is a command
    // pipeline and stays T2 elvish/nushell/pipeline
    if (eachM && /^[$[(]/.test(eachM[1]!.trim())) {
      try {
        const iter = parseShellValue(eachM[1]!.trim(), lang, losses);
        losses.t1(`${lang}/pipeline-each`, "pipeline each lowered to a for-each loop");
        const inner = shellStmt(eachM[3]!, lang,
          new Set([...known, eachM[2]!]), losses);
        return { kind: "forEach", name: eachM[2]!, iter,
          body: inner ? [inner] : [] };
      } catch { /* fall through to native pipeline */ }
    } else if (!/^(let|mut|var|set|print|put|echo)\b/.test(t) &&
        !/^\$?\w+\s*=/.test(t)) {
      try {
        const v = parseShellValue(t, lang, losses);
        return { kind: "expr", expr: v };
      } catch { /* fall through to native pipeline */ }
    }
  }
  {
    // strip arithmetic/test expansions: $(( a > b )) and [[ a > b ]] are
    // comparisons, not redirection; $(cmd) substitution stays T2.
    const bare = shellBlank(t);
    const redirect = lang === "nushell" ? /(^|\s)(o>|e>|out>|err>|>>)/.test(bare)
      : lang === "elvish" ? /(^|\s)>>?\s*\S/.test(bare) &&
          !/^(if|while|var|set)\b/.test(t) && !t.startsWith("(")
      : /(^|\s)(>>?|<|2>|&>)/.test(bare) && !/^\$?\w+\s*[+\-*/]?=/.test(t) &&
          !/^(if|while|return)\b/.test(t) && !/^\(\(/.test(t);
    if (/(^|\s)\|(?!\|)/.test(bare) || redirect ||
        /\$\(|<\(|>\(/.test(bare)) {
      // nushell value pipeline in let/assign/print position parses below
      let pipelineOk = false;
      if ((lang === "nushell" || lang === "elvish") && !redirect) {
        const rhs = t.replace(/^(?:let|mut|var|set)\s+\$?\w+\s*=\s*/, "")
          .replace(/^\$?\w+\s*\+?=\s*/, "")
          .replace(/^(?:print|put|echo)\s+/, "");
        try { parseShellValue(rhs, lang, undefined); pipelineOk = true; }
        catch { pipelineOk = false; }
      }
      if (!pipelineOk)
        return native("pipeline", "pipeline/redirection/substitution is native-only in this subset");
    }
  }
  // set -e / setopt / unsetopt: error-mode flags, dropped but named (T1);
  // the IR has no fail-fast mode to bridge to.
  if (lang === "zsh" && (/^set\s+[-+][a-zA-Z]/.test(t) ||
      /^(setopt|unsetopt|emulate)\b/.test(t))) {
    losses.t1("zsh/set",
      `shell option setting dropped, not modelled: ${t.slice(0, 60)}`);
    return { kind: "comment", text: `slop T1 zsh/set: ${t}` };
  }
  if (lang === "zsh" &&
      /^(trap|select|getopts|shift|read|coproc|autoload|zmodload)\b/.test(t)) {
    const kw = t.split(/\s/)[0]!;
    return native(kw, `${kw} is native-only in this subset`);
  }
  if (lang === "nushell" && /^\$env\.([A-Za-z_]\w*)\s*=\s*(.+)$/.test(t)) {
    const em = /^\$env\.([A-Za-z_]\w*)\s*=\s*(.+)$/.exec(t)!;
    losses.t1("nushell/env-var",
      `$env.${em[1]} lowered to a plain variable; environment is not modelled`);
    known.add(em[1]!);
    try {
      return { kind: "let", name: em[1]!, mutable: true,
        init: parseShellValue(em[2]!, lang, losses) };
    } catch { return native("value", `unparseable value: ${em[2]}`); }
  }
  if (lang === "xonsh" && /^\$[A-Z_][A-Z0-9_]*\s*=/.test(t))
    losses.t1("xonsh/env-var",
      "xonsh $NAME is an environment variable; lowered to a plain variable");
  // zsh arithmetic command: (( x += 2 )) / (( x++ ))
  if (lang === "zsh") {
    const am = /^\(\(\s*([A-Za-z_]\w*)\s*(\+\+|--|\+=|-=|\*=|\/=|=)\s*(.*?)\s*\)\)$/.exec(t);
    if (am) {
      known.add(am[1]!);
      if (am[2] === "++" || am[2] === "--")
        return { kind: "assign", target: { kind: "name", name: am[1]! },
          op: am[2] === "++" ? "+=" : "-=", value: { kind: "int", value: 1 } };
      try {
        return { kind: "assign", target: { kind: "name", name: am[1]! },
          op: am[2]!, value: parseShellExpr(am[3]!, lang, losses) };
      } catch { return native("arithmetic", `arithmetic outside subset: ${t}`); }
    }
    const arithM = /^\(\(\s*(.+?)\s*\)\)$/.exec(t);
    if (arithM) {
      try {
        return { kind: "expr",
          expr: parseShellExpr(arithM[1]!, lang, losses) };
      } catch { /* native below */ }
    }
    if (/^\(\(/.test(t))
      return native("arithmetic", `arithmetic command outside subset: ${t.slice(0, 60)}`);
  }
  if (lang === "xonsh" && /(@\(|\$\(|\$\[|!\[)/.test(t))
    return native("subprocess-capture", "xonsh capture syntax is native-only");
  if (lang === "xonsh" && t === "pass") return { kind: "comment", text: "pass" };
  if (lang === "xonsh" && /^raise\b/.test(t)) {
    const rm = /^raise\s+(?:\w+\s*\(\s*(.+?)\s*\)|(.+))$/.exec(t);
    try {
      return { kind: "throw",
        value: parseShellValue(rm?.[1] ?? rm?.[2] ?? '""', lang, losses) };
    } catch { return native("raise", `raise outside subset: ${t.slice(0, 60)}`); }
  }
  let m: RegExpExecArray | null;
  // declarations: local/export/let/mut/var/set NAME = value
  if ((m = /^(local|export|readonly|typeset|declare|let|mut|var|set)\s+((?:-\w+\s+)*)\$?([A-Za-z_][A-Za-z0-9_]*)(?:\s*=\s*(.+))?$/.exec(t))) {
    const kw = m[1]!, name = m[3]!;
    const assoc = /-A\b/.test(m[2]!);
    if (m[2]!.trim() && !assoc)
      losses.t1(`${lang}/declare`,
        `${kw} ${m[2]!.trim()} ${name} lowered to a plain variable; attributes are not modelled`);
    if (kw === "export")
      losses.t1(`${lang}/export`,
        `export ${name} lowered to a plain variable; environment export is not modelled`);
    const mutable = kw !== "let" && kw !== "readonly";
    const isNew = !known.has(name);
    known.add(name);
    if (!m[4]) return { kind: "let", name, mutable };
    let init: Expr;
    try {
      if (assoc && /^\(.*\)$/.test(m[4]!.trim())) {
        const words = shellWords(m[4]!.trim().slice(1, -1));
        if (words.length % 2)
          return native("assoc-array", `odd word count in ${kw} -A ${name}`);
        const entries: { key: Expr; value: Expr }[] = [];
        for (let k = 0; k < words.length; k += 2)
          entries.push({ key: { kind: "string",
              value: words[k]!.replace(/^['"]|['"]$/g, "") },
            value: shellArg(words[k + 1]!, lang, losses) });
        init = { kind: "map", entries };
        losses.t1(`${lang}/assoc-array`,
          `${kw} -A ${name} lowered to a map`);
      } else init = parseShellValue(m[4]!, lang, losses);
    } catch (e) {
      return native("value", `unparseable value: ${m[4]} (${(e as Error).message})`);
    }
    return isNew || kw === "let" || kw === "mut" || kw === "var"
      ? { kind: "let", name, mutable, init }
      : { kind: "assign", target: { kind: "name", name }, op: "=", value: init };
  }
  // index assignment: xs[1]=v / m[key]=v / $xs.0 = v (zsh 1-based)
  if ((m = /^\$?([A-Za-z_]\w*)\[([^\]]+)\]\s*=\s*(.+)$/.exec(t)) ||
      (lang === "nushell" &&
       (m = /^\$([A-Za-z_]\w*)\.(\d+|[A-Za-z_]\w*)\s*=\s*(.+)$/.exec(t)))) {
    const name = m[1]!;
    known.add(name);
    let value: Expr;
    try { value = parseShellValue(m[3]!, lang, losses); }
    catch { return native("value", `unparseable value: ${m[3]}`); }
    const index: Expr = /^-?\d+$/.test(m[2]!)
      ? { kind: "int",
          value: parseInt(m[2]!, 10) - (lang === "zsh" && t.includes("[") ? 1 : 0) }
      : /^[A-Za-z_]\w*$/.test(m[2]!)
        ? { kind: "string", value: m[2]! }
        : shellArg(m[2]!, lang, losses);
    return { kind: "assign",
      target: { kind: "index", object: { kind: "name", name }, index },
      op: "=", value };
  }
  // append: xs+=(a b) / xs+=word (zsh array append vs string append:
  // parenthesised form is unambiguously array push)
  if (lang === "zsh" && (m = /^([A-Za-z_]\w*)\+=\((.*)\)$/.exec(t))) {
    known.add(m[1]!);
    try {
      const items = m[2]!.trim()
        ? shellWords(m[2]!).map((w) => shellArg(w, lang, losses)) : [];
      return { kind: "expr", expr: { kind: "call",
        callee: { kind: "member", object: { kind: "name", name: m[1]! },
          name: "push" }, args: items } };
    } catch (e) {
      return native("param-expansion", (e as Error).message);
    }
  }
  // assignment NAME=value / $NAME = value / NAME += value
  if ((m = /^\$?([A-Za-z_][A-Za-z0-9_]*)\s*(\+?=)\s*(.+)$/.exec(t)) &&
      (lang !== "zsh" || !/\s/.test(t.split("=")[0]!.trim()) || m[2] === "+=")) {
    const name = m[1]!;
    let value: Expr;
    try { value = parseShellValue(m[3]!, lang, losses); }
    catch (e) {
      const msg = (e as Error).message;
      return native(msg.split(":")[0]!.includes("-") ? msg.split(":")[0]! : "value",
        `unparseable value: ${m[3]} (${msg})`);
    }
    if (m[2] === "=" && !known.has(name)) {
      known.add(name);
      return { kind: "let", name, mutable: true, init: value };
    }
    known.add(name);
    return { kind: "assign", target: { kind: "name", name },
      op: m[2]!, value };
  }
  if (lang === "xonsh" && (m = /^print\((.*)\)$/.exec(t))) {
    try {
      const inner = m[1]!.trim();
      const argTexts: string[] = [];
      let cur = "", quote = "", depth = 0;
      for (let k = 0; k < inner.length; k++) {
        const c = inner[k]!;
        if (quote) { cur += c; if (c === quote) quote = ""; continue; }
        if (c === '"' || c === "'") { quote = c; cur += c; continue; }
        if ("([{".includes(c)) depth++;
        if (")]}".includes(c)) depth--;
        if (c === "," && depth === 0) { argTexts.push(cur); cur = ""; continue; }
        cur += c;
      }
      if (cur.trim()) argTexts.push(cur);
      return { kind: "expr", expr: { kind: "call",
        callee: { kind: "name", name: "print" },
        args: argTexts.map((a) => parseShellValue(a.trim(), lang, losses)) } };
    } catch { return native("statement", `print outside subset: ${t.slice(0, 60)}`); }
  }
  if ((m = /^(echo|print|put|printf)\b\s*(.*)$/.exec(t)) &&
      !(lang === "xonsh" && t.startsWith("print("))) {
    try {
      const cmd = m[1]!;
      let rest = m[2]!.trim();
      // echo -n/-e, print -l/-n/-r: output-mode flags, named T1
      const flagM = /^(-[a-zA-Z]+)\s+/.exec(rest);
      if (flagM && cmd !== "printf" && lang === "zsh") {
        losses.t1(`zsh/${cmd}-flag`,
          `${cmd} ${flagM[1]} flag dropped; newline/escape mode is not modelled`);
        rest = rest.slice(flagM[0].length);
      }
      const words = shellWords(rest).flatMap((w) => {
        if (lang !== "zsh") return [w];
        const ex = braceExpand(w);
        if (ex) losses.t1("zsh/brace-expansion",
          `${w} expanded to ${ex.length} words`);
        return ex ?? [w];
      });
      let args = /^\(.*\)$/.test(rest) && lang !== "zsh"
        ? [parseShellExpr(rest, lang, losses)]
        : words.length
          ? words.map((w) => shellArg(w, lang, losses)) : [];
      if (cmd === "printf" && args[0]?.kind === "string") {
        // printf "%s=%d\n" name 5 -> interp; %% literal, trailing \n dropped
        const fmt = args[0].value;
        const specs = [...fmt.matchAll(/%([sdif%])/g)]
          .filter((x) => x[1] !== "%");
        if (specs.length === args.length - 1) {
          const parts: (string | Expr)[] = [];
          let last = 0, ai = 1;
          for (const sm of fmt.matchAll(/%([sdif%])/g)) {
            if (sm.index! > last) parts.push(fmt.slice(last, sm.index));
            if (sm[1] === "%") parts.push("%");
            else parts.push(args[ai++]!);
            last = sm.index! + sm[0].length;
          }
          const tail = fmt.slice(last).replace(/\\n$/, "");
          if (tail) parts.push(tail);
          losses.t1(`${lang}/printf-format`,
            "printf format lowered to string interpolation");
          args = [{ kind: "interp", parts }];
        } else
          losses.t1(`${lang}/printf-format`,
            "printf format/argument count mismatch; format kept as an argument");
      }
      return { kind: "expr", expr: { kind: "call",
        callee: { kind: "name", name: "print" }, args } };
    } catch (e) {
      return native("param-expansion", (e as Error).message);
    }
  }
  if ((m = /^return\b\s*(.*)$/.exec(t)) || (m = /^exit\b\s*(.*)$/.exec(t))) {
    if (!m[1]) return { kind: "return" };
    try { return { kind: "return", value: parseShellExpr(m[1]!, lang, losses) }; }
    catch {
      try { return { kind: "return", value: shellArg(m[1]!.trim(), lang, losses) }; }
      catch (e) { return native("param-expansion", (e as Error).message); }
    }
  }
  if (t === "break" || t === "continue") return { kind: t };
  // elvish each {|f| body } [a b] / $xs
  if (lang === "elvish" &&
      (m = /^each\s+\{\|(\w+)\|\s*(.+?)\s*\}\s+(.+)$/.exec(t))) {
    let iter: Expr;
    try { iter = parseShellValue(m[3]!, lang, losses); }
    catch { return native("each", `each iterable outside subset: ${m[3]}`); }
    losses.t1("elvish/each", "each lowered to a for-each loop");
    const inner = shellStmt(m[2]!, lang, new Set([...known, m[1]!]), losses);
    return { kind: "forEach", name: m[1]!, iter,
      body: inner ? [inner] : [] };
  }
  // xonsh xs.append(v) is a push; other method calls stay calls
  if (lang === "xonsh" &&
      (m = /^([A-Za-z_]\w*)\.append\((.+)\)$/.exec(t))) {
    try {
      return { kind: "expr", expr: { kind: "call",
        callee: { kind: "member", object: { kind: "name", name: m[1]! },
          name: "push" },
        args: [parseShellValue(m[2]!, lang, losses)] } };
    } catch { return native("value", `unparseable append argument: ${m[2]}`); }
  }
  // command: word args... (args are bare words / quoted / $vars)
  const words = shellWords(t);
  if (words.length >= 1 && /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(words[0]!) &&
      !t.includes("(") && !/[=<>]/.test(t.replace(/"[^"]*"|'[^']*'/g, "")) &&
      (words.length > 1 || lang !== "xonsh")) {
    try {
      return { kind: "expr", expr: { kind: "call",
        callee: { kind: "name", name: words[0]!.replace(/-/g, "_") },
        args: words.slice(1).flatMap((w) => {
          if (lang !== "zsh") return [shellArg(w, lang, losses)];
          const ex = braceExpand(w);
          if (ex) losses.t1("zsh/brace-expansion",
            `${w} expanded to ${ex.length} words`);
          return (ex ?? [w]).map((x) => shellArg(x, lang, losses));
        }) } };
    } catch (e) {
      return native("param-expansion", (e as Error).message);
    }
  }
  try {
    return { kind: "expr", expr: parseShellExpr(t, lang, losses) };
  } catch (e) {
    const msg = (e as Error).message;
    const construct = /^(param-expansion|file-test|regex-test|glob-test|arithmetic):/
      .exec(msg)?.[1];
    return native(construct ?? "statement",
      `statement outside the ${lang} subset: ${t.slice(0, 60)}`);
  }
}
/** Split on top-level `|` (not ||, not inside quotes/brackets/closures). */
function splitShellPipeline(tIn: string): string[] | null {
  let t = tIn.trim();
  // unwrap one balanced outer paren pair: ($xs | length)
  if (t.startsWith("(") && t.endsWith(")")) {
    let depth = 0, wraps = true;
    for (let i = 0; i < t.length; i++) {
      if (t[i] === "(") depth++;
      else if (t[i] === ")") { depth--; if (!depth && i < t.length - 1) wraps = false; }
    }
    if (wraps && !depth) t = t.slice(1, -1).trim();
  }
  const blank = shellBlank(t);
  const parts: string[] = [];
  let depth = 0, last = 0;
  for (let i = 0; i < t.length; i++) {
    const c = blank[i]!;
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "|" && depth === 0 && blank[i + 1] !== "|" &&
        blank[i - 1] !== "|") {
      parts.push(t.slice(last, i)); last = i + 1;
    }
  }
  if (!parts.length) return null;
  parts.push(t.slice(last));
  return parts.map((x) => x.trim().replace(/^\((.*)\)$/s, "$1").trim());
}
function parseShellValue(text: string, lang: ShellLang,
  losses?: Losses): Expr {
  const t = text.trim();
  // nushell if-expression: if $x > 1 { 10 } else { 20 } -> ternary
  if (lang === "nushell") {
    const ifM = /^\(?\s*if\s+(.+?)\s*\{\s*(.+?)\s*\}\s*else\s*\{\s*(.+?)\s*\}\)?$/.exec(t);
    if (ifM)
      return { kind: "ternary",
        cond: parseShellExpr(ifM[1]!, lang, losses),
        then: parseShellValue(ifM[2]!, lang, losses),
        else: parseShellValue(ifM[3]!, lang, losses) };
    // pipeline value stages: ($xs | length), "hi" | str upcase, ...
    const pipe = splitShellPipeline(t);
    if (pipe && pipe.length > 1) {
      let v = parseShellValue(pipe[0]!, lang, losses);
      for (const stage of pipe.slice(1)) {
        const st = stage.trim();
        const member = (name: string, args: Expr[] = []): Expr =>
          ({ kind: "call",
            callee: { kind: "member", object: v, name }, args });
        if (st === "length") v = { kind: "call",
          callee: { kind: "name", name: "len" }, args: [v] };
        else if (st === "str upcase") v = member("upper");
        else if (st === "str downcase") v = member("lower");
        else if (st === "str trim") v = member("trim");
        else if (st === "str length") v = { kind: "call",
          callee: { kind: "name", name: "len" }, args: [v] };
        else if (st === "reverse") v = member("reverse");
        else if (st === "sort") v = member("sort");
        else if (st === "uniq") v = member("unique");
        else if (st === "first") v = { kind: "index", object: v,
          index: { kind: "int", value: 0 } };
        else if (st === "last") v = { kind: "index", object: v,
          index: { kind: "binary", op: "-",
            left: { kind: "call", callee: { kind: "name", name: "len" },
              args: [v] }, right: { kind: "int", value: 1 } } };
        else if (/^str join\b/.test(st)) {
          const sep = st.replace(/^str join\s*/, "").trim();
          v = member("join", [sep ? shellArg(sep, lang, losses)
            : { kind: "string", value: "" }]);
        } else if (/^split row\b/.test(st)) {
          const sep = st.replace(/^split row\s*/, "").trim();
          v = member("split", [sep ? shellArg(sep, lang, losses)
            : { kind: "string", value: "\n" }]);
        } else if (/^where\s+\{\|(\w+)\|\s*(.+?)\s*\}$/.test(st)) {
          const wm = /^where\s+\{\|(\w+)\|\s*(.+?)\s*\}$/.exec(st)!;
          v = member("filter", [{ kind: "lambda",
            params: [{ name: wm[1]! }],
            body: parseShellExpr(wm[2]!, lang, losses) }]);
        } else if (/^each\s+\{\|(\w+)\|\s*(.+?)\s*\}$/.test(st)) {
          const em = /^each\s+\{\|(\w+)\|\s*(.+?)\s*\}$/.exec(st)!;
          v = member("map", [{ kind: "lambda",
            params: [{ name: em[1]! }],
            body: parseShellValue(em[2]!, lang, losses) }]);
        } else
          throw new Error(`pipeline: stage "${st}" is native-only in this subset`);
        losses?.t1("nushell/pipeline-stage",
          `pipeline stage "${st}" lowered to a method/len call`);
      }
      return v;
    }
  }
  // xonsh list comprehension [i * 2 for i in xs if i > 0] -> map/filter
  if (lang === "xonsh") {
    const compM = /^\[\s*(.+?)\s+for\s+(\w+)\s+in\s+(.+?)(?:\s+if\s+(.+?))?\]$/.exec(t);
    if (compM) {
      losses?.t1("xonsh/list-comprehension",
        "list comprehension lowered to map/filter");
      let iter = parseShellValue(compM[3]!, lang, losses);
      if (compM[4])
        iter = { kind: "call",
          callee: { kind: "member", object: iter, name: "filter" },
          args: [{ kind: "lambda", params: [{ name: compM[2]! }],
            body: parseShellExpr(compM[4], lang, losses) }] };
      return { kind: "call",
        callee: { kind: "member", object: iter, name: "map" },
        args: [{ kind: "lambda", params: [{ name: compM[2]! }],
          body: parseShellExpr(compM[1]!, lang, losses) }] };
    }
    const dictM = /^\{\s*(.+?)\s*:\s*(.+?)\s+for\s+(\w+)\s+in\s+(.+?)\}$/.exec(t);
    if (dictM)
      throw new Error("dict-comprehension: native-only in this subset");
  }
  if (/^\(.*\)$/.test(t) && lang === "zsh") {
    const inner = t.slice(1, -1).trim();
    return { kind: "array",
      items: inner ? shellWords(inner).map((w) => shellArg(w, lang, losses)) : [] };
  }
  // elvish map literal [&a=1 &b=2]
  if (lang === "elvish" && /^\[&/.test(t)) {
    const inner = t.slice(1, -1).trim();
    const entries = shellWords(inner).map((w) => {
      const em = /^&([^=]+)=(.*)$/.exec(w);
      if (!em) throw new Error(`map entry outside subset: ${w}`);
      return { key: { kind: "string", value: em[1]! } as Expr,
        value: shellArg(em[2]!, lang, losses) };
    });
    return { kind: "map", entries };
  }
  // nushell/elvish list literal [a b c] (space-separated bare words)
  if ((lang === "nushell" || lang === "elvish") && /^\[.*\]$/.test(t)) {
    const inner = t.slice(1, -1).trim();
    if (!inner) return { kind: "array", items: [] };
    if (!inner.includes(","))
      return { kind: "array",
        items: shellWords(inner).map((w) => shellArg(w, lang, losses)) };
  }
  // integer range 1..3 / 1..<3: expanded when literal+bounded (named T1),
  // refused otherwise rather than faked as a call.
  const rangeM = /^(-?\d+)\.\.(<?)(-?\d+)$/.exec(t);
  if (rangeM && (lang === "nushell" || lang === "elvish")) {
    const from = parseInt(rangeM[1]!, 10);
    let to = parseInt(rangeM[3]!, 10);
    if (rangeM[2] === "<") to -= 1;
    if (Math.abs(to - from) > 1000)
      throw new Error(`range: ${t} too large to expand`);
    losses?.t1(`${lang}/range`, `range ${t} expanded to a list literal`);
    const items: Expr[] = [];
    for (let v = from; from <= to ? v <= to : v >= to; v += from <= to ? 1 : -1)
      items.push({ kind: "int", value: v });
    return { kind: "array", items };
  }
  if (/^-?\d+\.\./.test(t) || /\.\./.test(t) && lang === "nushell")
    throw new Error(`range: non-literal range ${t} is native-only in this subset`);
  // nushell string interpolation $"hi ($name) and (1 + 2)"
  if (lang === "nushell" && /^\$"/.test(t)) {
    const inner = t.slice(2, t.endsWith('"') ? -1 : undefined);
    const parts: (string | Expr)[] = [];
    let last = 0;
    for (const pm of inner.matchAll(/\(([^()]*)\)/g)) {
      if (pm.index! > last) parts.push(inner.slice(last, pm.index));
      parts.push(parseShellExpr(pm[1]!, lang, losses));
      last = pm.index! + pm[0].length;
    }
    if (last < inner.length) parts.push(inner.slice(last));
    return { kind: "interp", parts };
  }
  // xonsh f-string f'hi {name}' / f"hi {x + 1}"
  if (lang === "xonsh" && /^f(['"])/.test(t)) {
    const inner = t.slice(2, -1);
    const parts: (string | Expr)[] = [];
    let last = 0;
    for (const pm of inner.matchAll(/\{([^{}]*)\}/g)) {
      if (pm.index! > last) parts.push(inner.slice(last, pm.index));
      parts.push(parseShellExpr(pm[1]!, lang, losses));
      last = pm.index! + pm[0].length;
    }
    if (last < inner.length) parts.push(inner.slice(last));
    return { kind: "interp", parts };
  }
  if (/^\$/.test(t) && !/^["']/.test(t)) {
    // $x / ${...} / $xs[1] / $m.a are atoms; anything richer is an expr
    if (/^\$\{[^}]*\}$/.test(t) || /^\$[A-Za-z_]\w*(\[[^\]]+\]|\.[\w]+)?$/.test(t) ||
        /^\$\d$/.test(t))
      return shellArg(t, lang, losses);
    return parseShellExpr(t, lang, losses);
  }
  if (/^["']/.test(t)) return shellArg(t, lang, losses);
  if (/^[A-Za-z0-9_./-]+$/.test(t) && !/^-?[0-9]/.test(t) &&
      !["true", "false", "null"].includes(t) && lang !== "xonsh")
    return { kind: "string", value: t };
  return parseShellExpr(t, lang, losses);
}
function shellMainDecls(stmts: Stmt[], decls: Decl[]): Decl[] {
  const body = stmts.filter((s) => s.kind !== "comment");
  const comments = stmts.filter((s) => s.kind === "comment")
    .map((s) => ({ kind: "comment", text: (s as { text: string }).text } as Decl));
  return [...comments, ...decls,
    ...(body.length ? [{ kind: "fn", name: "main", params: [], body,
      exported: true } as Decl] : [])];
}

// ---- zsh ---------------------------------------------------------------------
function liftZsh(src: string, losses: Losses): Decl[] {
  // split top-level `;` so one-line for/if/while parse like multi-line
  const ls = lines(src).flatMap((line) => {
    const out: string[] = [];
    let cur = "", quote = "", depth = 0;
    for (let k = 0; k < line.length; k++) {
      const c = line[k]!;
      if (quote) { cur += c; if (c === quote) quote = ""; continue; }
      if (c === '"' || c === "'") { quote = c; cur += c; continue; }
      if (c === "(") depth++;
      if (c === ")") depth = Math.max(0, depth - 1);
      if (c === ";" && depth === 0) {
        if (cur.trim()) out.push(cur.trim());
        cur = ""; continue;
      }
      cur += c;
    }
    if (cur.trim()) out.push(cur.trim());
    return out.length ? out : [line];
  });
  let i = 0;
  function block(known: Set<string>, stops: string[]): Stmt[] {
    const out: Stmt[] = [];
    while (i < ls.length) {
      let t = ls[i]!.trim();
      if (!t) { i++; continue; }
      const head = t.split(/[\s;]/)[0]!;
      if (stops.includes(head)) return out;
      if (!stops.length &&
          /^(?:function\s+[A-Za-z_]\w*|[A-Za-z_]\w*\s*\(\s*\))\s*\{/.test(t))
        return out; // top-level fn: caller (liftZsh loop) owns it
      i++;
      if (t === "do" || t === "then") continue;
      t = t.replace(/^(?:do|then)\s+/, "");
      let m: RegExpExecArray | null;
      if ((m = /^if\s+(.+?)(?:;\s*then)?$/.exec(t))) {
        let condText = m[1]!;
        if (!/;\s*then$/.test(t) && ls[i]?.trim() === "then") i++;
        let cond: Expr;
        try { cond = parseShellExpr(condText, "zsh", losses); }
        catch (e) {
          const construct = /^(file-test|regex-test|glob-test):/
            .exec((e as Error).message)?.[1] ?? "condition";
          losses.t2(`zsh/${construct}`, `condition outside subset: ${condText}`);
          cond = { kind: "bool", value: true };
        }
        const then = block(new Set(known), ["elif", "else", "fi"]);
        let els: Stmt[] | undefined;
        if (ls[i]?.trim().startsWith("elif")) {
          const elifLine = ls[i]!.trim().replace(/^elif/, "if");
          ls[i] = elifLine;
          els = block(new Set(known), ["fi"]);
          // the inner if consumed its fi; do not consume another
          out.push({ kind: "if", cond, then, else: els });
          continue;
        }
        if (/^else\b/.test(ls[i]?.trim() ?? "")) {
          const rest = ls[i]!.trim().replace(/^else\s*/, "");
          i++;
          if (rest) ls.splice(i, 0, rest);
          els = block(new Set(known), ["fi"]);
        }
        if (ls[i]?.trim() === "fi") i++;
        out.push({ kind: "if", cond, then, else: els });
        continue;
      }
      if ((m = /^for\s+(\w+)\s+in\s+(.+?)(?:;\s*do)?$/.exec(t))) {
        if (!/;\s*do$/.test(t) && ls[i]?.trim() === "do") i++;
        const iterText = m[2]!.trim();
        let iter: Expr;
        if (/^\$\{?([A-Za-z_]\w*)(\[@\])?\}?$/.test(iterText) &&
            iterText.includes("["))
          iter = { kind: "name",
            name: iterText.replace(/^\$\{?|\[@\]\}?$/g, "") };
        else if (shellWords(iterText).length > 1)
          iter = { kind: "array",
            items: shellWords(iterText).map((w) => shellArg(w, "zsh", losses)) };
        else try { iter = parseShellValue(iterText, "zsh", losses); }
        catch { iter = { kind: "array",
          items: shellWords(iterText).map((w) => shellArg(w, "zsh", losses)) }; }
        const body = block(new Set([...known, m[1]!]), ["done"]);
        if (ls[i]?.trim() === "done") i++;
        out.push({ kind: "forEach", name: m[1]!, iter, body });
        continue;
      }
      if ((m = /^for\s+\(\(\s*([^;]*);([^;]*);([^\)]*)\)\)\s*$/.exec(t))) {
        if (ls[i]?.trim() === "do") i++;
        const body = block(new Set(known), ["done"]);
        if (ls[i]?.trim() === "done") i++;
        const initM = /^\s*(?:local\s+)?([A-Za-z_]\w*)\s*=\s*(.+)$/.exec(m[1]!);
        const stepM = /^\s*([A-Za-z_]\w*)\s*(\+\+|--|\+=|-=)\s*(.*)$/.exec(m[3]!);
        try {
          if (!initM || !stepM) throw new Error("for-c form");
          out.push({ kind: "forC",
            init: { kind: "let", name: initM[1]!, mutable: true,
              init: parseShellExpr(initM[2]!, "zsh", losses) },
            cond: parseShellExpr(m[2]!, "zsh", losses),
            step: { kind: "assign",
              target: { kind: "name", name: stepM[1]! },
              op: stepM[2] === "++" ? "+=" : stepM[2] === "--" ? "-=" : stepM[2]!,
              value: stepM[3]!.trim()
                ? parseShellExpr(stepM[3]!, "zsh", losses)
                : { kind: "int", value: 1 } },
            body });
        } catch {
          losses.t2("zsh/for-c", `C-style for outside subset: ${t}`);
          out.push({ kind: "native", source: t, lang: "zsh" });
        }
        continue;
      }
      if ((m = /^repeat\s+(\S+)(?:;\s*do)?$/.exec(t))) {
        if (ls[i]?.trim() === "do") i++;
        const body = block(new Set(known), ["done"]);
        if (ls[i]?.trim() === "done") i++;
        losses.t1("zsh/repeat", "repeat lowered to a counted range loop");
        out.push({ kind: "forRange", name: "_i",
          from: { kind: "int", value: 0 },
          to: shellArg(m[1]!, "zsh", losses), body });
        continue;
      }
      if ((m = /^(while|until)\s+(.+?)(?:;\s*do)?$/.exec(t))) {
        if (!/;\s*do$/.test(t) && ls[i]?.trim() === "do") i++;
        let cond: Expr;
        try { cond = parseShellExpr(m[2]!, "zsh", losses); }
        catch (e) {
          const construct = /^(file-test|regex-test|glob-test):/
            .exec((e as Error).message)?.[1] ?? "condition";
          losses.t2(`zsh/${construct}`, `condition outside subset: ${m[2]}`);
          cond = { kind: "bool", value: true };
        }
        if (m[1] === "until") cond = { kind: "unary", op: "!", expr: cond };
        const body = block(new Set(known), ["done"]);
        if (ls[i]?.trim() === "done") i++;
        out.push({ kind: "while", cond, body });
        continue;
      }
      if ((m = /^case\s+(.+?)\s+in\s*$/.exec(t))) {
        const subject = shellArg(shellWords(m[1]!)[0] ?? m[1]!, "zsh", losses);
        const patRe = /^\(?([\w*?'\"|.\-/[\]]+)\)\s*(.*)$/;
        const cases: { cond: Expr | null; body: Stmt[] }[] = [];
        while (i < ls.length) {
          const headLine = ls[i]!.trim();
          if (!headLine || headLine === ";;") { i++; continue; }
          if (/^esac\b/.test(headLine)) { i++; break; }
          const pm = patRe.exec(headLine);
          if (!pm) { i++; continue; }
          i++;
          const bodyLines: string[] = [];
          if (pm[2] && pm[2] !== ";;") bodyLines.push(pm[2]);
          while (i < ls.length) {
            const l = ls[i]!.trim();
            if (/^esac\b/.test(l) || patRe.test(l)) break;
            if (l !== ";;") bodyLines.push(ls[i]!);
            i++;
          }
          const saveLs = ls.splice(0, ls.length, ...bodyLines);
          const saveI = i;
          i = 0;
          const body = block(new Set(known), []);
          ls.splice(0, ls.length, ...saveLs);
          i = saveI;
          const pats = pm[1]!.split("|")
            .map((x) => x.replace(/^['"]|['"]$/g, ""));
          const conds: (Expr | null)[] = pats.map((pat) => {
            if (pat === "*") return null;
            if (/[*?[\]]/.test(pat)) {
              const core = pat.replace(/^\*/, "").replace(/\*$/, "");
              const method = pat.startsWith("*") && pat.endsWith("*") &&
                  pat.length > 1 ? "contains"
                : pat.endsWith("*") ? "startsWith"
                : pat.startsWith("*") ? "endsWith" : null;
              if (!method || /[*?[\]]/.test(core)) {
                losses.t2("zsh/case-glob",
                  `case glob pattern ${pat} is native-only in this subset`);
                return { kind: "bool", value: false } as Expr;
              }
              losses.t1("zsh/case-glob",
                `case ${pat} lowered to ${method}()`);
              return { kind: "call",
                callee: { kind: "member", object: subject, name: method },
                args: [{ kind: "string", value: core }] } as Expr;
            }
            return { kind: "binary", op: "==", left: subject,
              right: /^-?\d+$/.test(pat)
                ? { kind: "int", value: parseInt(pat, 10) }
                : { kind: "string", value: pat } } as Expr;
          });
          cases.push({
            cond: conds.includes(null) ? null
              : conds.reduce((a, b) => ({ kind: "binary", op: "||",
                  left: a!, right: b! }) as Expr),
            body });
        }
        losses.t1("zsh/case", "case/esac lowered to an if/else chain");
        let chain: Stmt[] | undefined =
          cases.find((c) => c.cond === null)?.body;
        for (let ci = cases.length - 1; ci >= 0; ci--) {
          const c = cases[ci]!;
          if (c.cond === null) continue;
          chain = [{ kind: "if", cond: c.cond, then: c.body, else: chain }];
        }
        out.push(...(chain ?? []));
        continue;
      }
      if (/^(source|\.)\s+/.test(t)) {
        losses.t1("zsh/source", "source lowered to an import call");
        const file = shellWords(t)[1] ?? "";
        out.push({ kind: "expr", expr: { kind: "call",
          callee: { kind: "name", name: "__import" },
          args: [shellArg(file, "zsh", losses)] } });
        continue;
      }
      const s = shellStmt(t, "zsh", known, losses);
      if (s) out.push(s);
    }
    return out;
  }
  const decls: Decl[] = [];
  const top: Stmt[] = [];
  const knownTop = new Set<string>();
  while (i < ls.length) {
    const t = ls[i]!.trim();
    if (!t) { i++; continue; }
    const fnM = /^(?:function\s+)?([A-Za-z_][A-Za-z0-9_-]*)\s*(?:\(\s*\))?\s*\{\s*(.*)$/.exec(t);
    if (fnM && (t.includes("(") || t.startsWith("function"))) {
      i++;
      const known = new Set<string>();
      const body: Stmt[] = [];
      // one-line tail: greet() { echo hi; } (segments already split on ;)
      const inner: string[] = [];
      let tail = fnM[2]!.trim();
      if (tail.endsWith("}")) {
        tail = tail.slice(0, -1).trim();
        if (tail) inner.push(tail);
      } else {
        if (tail) inner.push(tail);
        let depth = 1;
        while (i < ls.length && depth > 0) {
          const l = ls[i]!;
          if (l.trim() === "}") { depth--; if (depth === 0) { i++; break; } }
          if (/\{\s*$/.test(l.trim())) depth++;
          inner.push(l);
          i++;
        }
      }
      const saveLs = ls.splice(0, ls.length, ...inner);
      const saveI = i;
      i = 0;
      body.push(...block(known, []));
      ls.splice(0, ls.length, ...saveLs);
      i = saveI;
      // $1..$n params recovered from __arg-style references in body text
      const bodyStr = JSON.stringify(body);
      const maxArg = Math.max(0,
        ...[...bodyStr.matchAll(/__arg(\d+)/g)].map((x) => Number(x[1])));
      const params: Param[] = Array.from({ length: maxArg },
        (_, k) => ({ name: `arg${k + 1}` }));
      decls.push({ kind: "fn", name: fnM[1]!.replace(/-/g, "_"), params,
        body: JSON.parse(bodyStr.replace(/__arg(\d+)/g, "arg$1")) as Stmt[],
        exported: true });
      continue;
    }
    const before = i;
    const stmts = block(knownTop, []);
    top.push(...stmts);
    if (i === before) i++;
  }
  return shellMainDecls(top, decls);
}

// ---- brace shells (nushell / elvish) -------------------------------------------
function collectBraced(ls: string[], start: number):
  { body: string[]; next: number; trail?: string } {
  // ls[start] contains the opening brace; collect until balance closes.
  // A closing line like `} catch {` / `} else {` returns the clause as
  // trail so the caller can reinsert it as its own header line.
  const body: string[] = [];
  let depth = 0;
  let i = start;
  let first = true;
  while (i < ls.length) {
    const line = ls[i]!;
    if (first) {
      const opens = (line.match(/\{/g) ?? []).length;
      const closes = (line.match(/\}/g) ?? []).length;
      depth = opens - closes;
      const after = line.slice(line.indexOf("{") + 1).trim()
        .replace(/^\|[^|]*\|/, "").trim();
      if (after && after !== "}") body.push(after.replace(/\}$/, "").trim());
      first = false;
      i++;
      if (depth <= 0) break;
      continue;
    }
    // scan for the point where depth returns to 0
    let quote = "", closedAt = -1;
    for (let k = 0; k < line.length; k++) {
      const c = line[k]!;
      if (quote) { if (c === quote && line[k - 1] !== "\\") quote = ""; continue; }
      if (c === '"' || c === "'") { quote = c; continue; }
      if (c === "{") depth++;
      if (c === "}") { depth--; if (depth === 0) { closedAt = k; break; } }
    }
    if (closedAt >= 0) {
      const before = line.slice(0, closedAt).trim();
      if (before) body.push(before);
      const trail = line.slice(closedAt + 1).trim();
      i++;
      return { body, next: i, ...(trail ? { trail } : {}) };
    }
    body.push(line);
    i++;
  }
  return { body, next: i };
}

/** Split `... { inner } rest` at the brace at braceIdx (quote-aware). */
function bracedAt(t: string, braceIdx: number):
  { inner: string; rest: string } | null {
  let depth = 0, quote = "";
  for (let k = braceIdx; k < t.length; k++) {
    const c = t[k]!;
    if (quote) { if (c === quote && t[k - 1] !== "\\") quote = ""; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === "{") depth++;
    if (c === "}") {
      depth--;
      if (depth === 0)
        return { inner: t.slice(braceIdx + 1, k), rest: t.slice(k + 1).trim() };
    }
  }
  return null;
}

function liftBraceShell(src: string, lang: "nushell" | "elvish",
  losses: Losses): Decl[] {
  const parseMatchArms = (subjectText: string, inner: string,
    known: Set<string>): Stmt[] => {
    let subject: Expr;
    try { subject = parseShellValue(subjectText.trim(), lang, losses); }
    catch { subject = shellArg(subjectText.trim(), lang, losses); }
    const cases: { cond: Expr | null; body: Stmt[] }[] = [];
    let rest = inner.trim();
    while (rest) {
      const am = /^([\s\S]+?)\s*=>\s*\{/.exec(rest);
      if (!am) {
        losses.t2(`${lang}/match`, `match arm outside subset: ${rest.slice(0, 60)}`);
        break;
      }
      const patText = am[1]!.trim();
      const bodyParts = bracedAt(rest, rest.indexOf("{", am[1]!.length));
      if (!bodyParts) break;
      const body = parseBlock(
        bodyParts.inner.split(";").map((x) => x.trim()).filter(Boolean),
        new Set(known));
      rest = bodyParts.rest.replace(/^,/, "").trim();
      if (patText === "_") { cases.push({ cond: null, body }); continue; }
      if (/\bif\b/.test(patText) || /^\$/.test(patText)) {
        losses.t2(`${lang}/match-pattern`,
          `match pattern ${patText} (guard/binding) is native-only in this subset`);
        cases.push({ cond: { kind: "bool", value: false }, body });
        continue;
      }
      const conds = patText.split("|").map((pat): Expr => {
        const p = pat.trim();
        let value: Expr;
        try { value = parseShellValue(p, lang, losses); }
        catch { value = shellArg(p, lang, losses); }
        return { kind: "binary", op: "==", left: subject, right: value };
      });
      cases.push({ cond: conds.reduce((a, b) => ({ kind: "binary", op: "||",
        left: a, right: b }) as Expr), body });
    }
    losses.t1(`${lang}/match`, "match lowered to an if/else chain");
    let chain: Stmt[] | undefined = cases.find((c) => c.cond === null)?.body;
    for (let ci = cases.length - 1; ci >= 0; ci--) {
      const c = cases[ci]!;
      if (c.cond === null) continue;
      chain = [{ kind: "if", cond: c.cond, then: c.body, else: chain }];
    }
    return chain ?? [];
  };
  const parseBlock = (ls: string[], known: Set<string>): Stmt[] => {
    const out: Stmt[] = [];
    let i = 0;
    while (i < ls.length) {
      const t = ls[i]!.trim();
      if (!t) { i++; continue; }
      let m: RegExpExecArray | null;
      const braceCond = (text: string): Expr => {
        // elvish comparison is a call: (> $x 0), (== $a $b)
        const pm = /^\((==|!=|<=|>=|<|>)\s+(\S+)\s+(.+)\)$/.exec(text.trim());
        if (pm)
          return { kind: "binary", op: pm[1]!,
            left: shellArg(pm[2]!), right: shellArg(pm[3]!.trim()) };
        return parseShellExpr(text, lang, losses);
      };
      // one-line brace forms: if/while/for/try/match/loop with the whole
      // construct on one line (else-if/elif/catch chains included).
      if (!t.endsWith("{") && t.includes("{") &&
          /^(if|while|for|try|match|loop)\b/.test(t)) {
        const braceIdx = t.indexOf("{");
        const head = t.slice(0, braceIdx).trim();
        const parts = bracedAt(t, braceIdx);
        if (parts) {
          const bodyLines = parts.inner.split(";").map((x) => x.trim())
            .filter(Boolean);
          let hm: RegExpExecArray | null;
          if ((hm = /^if\s+(.+)$/.exec(head))) {
            let cond: Expr;
            try { cond = braceCond(hm[1]!); }
            catch (e) {
              const construct = /^(file-test|regex-test|glob-test):/
                .exec((e as Error).message)?.[1] ?? "condition";
              losses.t2(`${lang}/${construct}`,
                `condition outside subset: ${hm[1]}`);
              cond = { kind: "bool", value: true };
            }
            let els: Stmt[] | undefined;
            const rest = parts.rest.replace(/^,/, "").trim();
            if (/^(else\s+if|elif)\b/.test(rest))
              els = parseBlock(
                [rest.replace(/^else\s+/, "").replace(/^elif\b/, "if")],
                new Set(known));
            else if (/^else\s*\{/.test(rest)) {
              const eb = bracedAt(rest, rest.indexOf("{"));
              if (eb) els = parseBlock(
                eb.inner.split(";").map((x) => x.trim()).filter(Boolean),
                new Set(known));
            } else if (rest) {
              losses.t2(`${lang}/statement`,
                `trailing text after if block: ${rest.slice(0, 60)}`);
            }
            i++;
            out.push({ kind: "if", cond,
              then: parseBlock(bodyLines, new Set(known)), else: els });
            continue;
          }
          if ((hm = /^while\s+(.+)$/.exec(head))) {
            let cond: Expr;
            try { cond = braceCond(hm[1]!); }
            catch {
              losses.t2(`${lang}/condition`,
                `condition outside subset: ${hm[1]}`);
              cond = { kind: "bool", value: true };
            }
            i++;
            out.push({ kind: "while", cond,
              body: parseBlock(bodyLines, new Set(known)) });
            continue;
          }
          if (lang === "nushell" && head === "loop") {
            losses.t1("nushell/loop", "loop lowered to while true");
            i++;
            out.push({ kind: "while", cond: { kind: "bool", value: true },
              body: parseBlock(bodyLines, new Set(known)) });
            continue;
          }
          if ((hm = lang === "nushell"
              ? /^for\s+\$?(\w+)\s+in\s+(.+)$/.exec(head)
              : /^for\s+(\w+)\s+(.+)$/.exec(head))) {
            let iter: Expr;
            try { iter = parseShellValue(hm[2]!.trim(), lang, losses); }
            catch {
              losses.t2(`${lang}/for-iter`,
                `for iterable outside subset: ${hm[2]}`);
              iter = { kind: "array", items: [] };
            }
            i++;
            out.push({ kind: "forEach", name: hm[1]!, iter,
              body: parseBlock(bodyLines,
                new Set([...known, hm[1]!])) });
            continue;
          }
          if (head === "try") {
            let catchName: string | undefined;
            let catchBody: Stmt[] | undefined;
            let finallyBody: Stmt[] | undefined;
            let rest = parts.rest.replace(/^,/, "").trim();
            const clause = (re: RegExp): string[] | null => {
              const cm = re.exec(rest);
              if (!cm) return null;
              if (cm[1]) catchName = cm[1].replace(/^\$/, "");
              const cb = bracedAt(rest, rest.indexOf("{"));
              if (!cb) return null;
              rest = cb.rest.replace(/^,/, "").trim();
              return cb.inner.replace(/^\|[^|]*\|/, "")
                .split(";").map((x) => x.trim()).filter(Boolean);
            };
            const catchLines = clause(
              /^(?:catch|except)(?:\s+\$?(\w+))?\s*(?:\{\s*\|(\w+)\|)?\s*\{/);
            if (catchLines)
              catchBody = parseBlock(catchLines, new Set(known));
            const finLines = clause(/^finally\s*\{/);
            if (finLines)
              finallyBody = parseBlock(finLines, new Set(known));
            if (rest)
              losses.t2(`${lang}/try`,
                `try clause outside subset: ${rest.slice(0, 60)}`);
            i++;
            out.push({ kind: "try",
              body: parseBlock(bodyLines, new Set(known)),
              ...(catchBody ? { catchName, catchBody } : {}),
              ...(finallyBody ? { finallyBody } : {}) });
            continue;
          }
          if (lang === "nushell" && (hm = /^match\s+(.+)$/.exec(head))) {
            i++;
            out.push(...parseMatchArms(hm[1]!, parts.inner, known));
            continue;
          }
        }
      }
      if ((m = /^if\s+(.+?)\s*\{\s*(.+?)\s*\}\s*else\s*\{\s*(.+?)\s*\}$/.exec(t)) ||
          (m = /^if\s+(.+?)\s*\{\s*(.+?)\s*\}$/.exec(t))) {
        let cond: Expr;
        try { cond = braceCond(m[1]!); }
        catch {
          losses.t2(`${lang}/condition`, `condition outside subset: ${m[1]}`);
          cond = { kind: "bool", value: true };
        }
        i++;
        out.push({ kind: "if", cond,
          then: parseBlock([m[2]!], new Set(known)),
          ...(m[3] ? { else: parseBlock([m[3]], new Set(known)) } : {}) });
        continue;
      }
      if ((m = /^if\s+(.+?)\s*\{\s*$/.exec(t))) {
        const collected = collectBraced(ls, i);
        const body = collected.body;
        i = collected.next;
        if (collected.trail) ls.splice(i, 0, collected.trail);
        let cond: Expr;
        try { cond = braceCond(m[1]!); }
        catch {
          losses.t2(`${lang}/condition`, `condition outside subset: ${m[1]}`);
          cond = { kind: "bool", value: true };
        }
        const then = parseBlock(body, new Set(known));
        let els: Stmt[] | undefined;
        const elseLine = ls[i]?.trim() ?? "";
        const elseIf = /^(?:else if|elif)\s+(.+?)\s*\{\s*$/.exec(elseLine);
        if (elseIf) {
          const nested = parseBlock(
            [`if ${elseIf[1]} {`, ...collectBraced(ls, i).body, "}"],
            new Set(known));
          i = collectBraced(ls, i).next;
          els = nested;
        } else if (/^else\s*\{\s*$/.test(elseLine)) {
          const b2 = collectBraced(ls, i);
          i = b2.next;
          els = parseBlock(b2.body, new Set(known));
        }
        out.push({ kind: "if", cond, then, else: els });
        continue;
      }
      if (lang === "nushell" &&
          (m = /^for\s+\$?(\w+)\s+in\s+(.+?)\s*\{\s*$/.exec(t))) {
        const { body, next } = collectBraced(ls, i);
        i = next;
        const iterText = m[2]!.trim();
        let iter: Expr;
        try { iter = parseShellValue(iterText, lang, losses); }
        catch {
          losses.t2(`${lang}/for-iter`,
            `for iterable outside subset: ${iterText}`);
          iter = { kind: "array", items: [] };
        }
        out.push({ kind: "forEach", name: m[1]!, iter,
          body: parseBlock(body, new Set([...known, m[1]!])) });
        continue;
      }
      if (lang === "elvish" &&
          (m = /^for\s+(\w+)\s+(.+?)\s*\{\s*$/.exec(t))) {
        const { body, next } = collectBraced(ls, i);
        i = next;
        const iterText = m[2]!.trim();
        let iter: Expr;
        try { iter = parseShellValue(iterText, lang, losses); }
        catch {
          losses.t2(`${lang}/for-iter`,
            `for iterable outside subset: ${iterText}`);
          iter = { kind: "array", items: [] };
        }
        out.push({ kind: "forEach", name: m[1]!, iter,
          body: parseBlock(body, new Set([...known, m[1]!])) });
        continue;
      }
      if ((m = /^while\s+(.+?)\s*\{\s*$/.exec(t))) {
        const { body, next } = collectBraced(ls, i);
        i = next;
        let cond: Expr;
        try { cond = braceCond(m[1]!); }
        catch {
          losses.t2(`${lang}/condition`, `condition outside subset: ${m[1]}`);
          cond = { kind: "bool", value: true };
        }
        out.push({ kind: "while", cond, body: parseBlock(body, new Set(known)) });
        continue;
      }
      if (/^try\s*\{\s*$/.test(t)) {
        const collected = collectBraced(ls, i);
        const body = collected.body;
        i = collected.next;
        if (collected.trail) ls.splice(i, 0, collected.trail);
        let catchName: string | undefined;
        let catchBody: Stmt[] | undefined;
        let finallyBody: Stmt[] | undefined;
        for (let guard = 0; guard < 2; guard++) {
          const clauseLine = ls[i]?.trim() ?? "";
          const cm = /^(?:catch|except)(?:\s+\$?(\w+))?\s*(?:\{\s*\|(\w+)\|)?\s*\{\s*$/
            .exec(clauseLine);
          if (cm) {
            catchName = cm[2] ?? cm[1];
            const b2 = collectBraced(ls, i);
            i = b2.next;
            if (b2.trail) ls.splice(i, 0, b2.trail);
            catchBody = parseBlock(b2.body, new Set(known));
            continue;
          }
          if (/^finally\s*\{\s*$/.test(clauseLine)) {
            const b2 = collectBraced(ls, i);
            i = b2.next;
            finallyBody = parseBlock(b2.body, new Set(known));
            continue;
          }
          break;
        }
        out.push({ kind: "try", body: parseBlock(body, new Set(known)),
          ...(catchBody ? { catchName, catchBody } : {}),
          ...(finallyBody ? { finallyBody } : {}) });
        continue;
      }
      if (lang === "nushell" && (m = /^match\s+(.+?)\s*\{\s*$/.exec(t))) {
        const { body, next } = collectBraced(ls, i);
        i = next;
        out.push(...parseMatchArms(m[1]!, body.join("\n"), known));
        continue;
      }
      if (lang === "nushell" && /^loop\s*\{\s*$/.test(t)) {
        const { body, next } = collectBraced(ls, i);
        i = next;
        losses.t1("nushell/loop", "loop lowered to while true");
        out.push({ kind: "while", cond: { kind: "bool", value: true },
          body: parseBlock(body, new Set(known)) });
        continue;
      }
      if (/^(match|do)\b/.test(t) && t.includes("{")) {
        losses.t2(`${lang}/${t.split(/\s/)[0]}`,
          `${t.split(/\s/)[0]} is native-only in this subset`);
        const { body, next } = collectBraced(ls, i);
        out.push({ kind: "native",
          source: [t, ...body, "}"].join("\n"), lang });
        i = next;
        continue;
      }
      i++;
      const s = shellStmt(t, lang, known, losses);
      if (s) out.push(s);
    }
    return out;
  };

  const ls = lines(src);
  const decls: Decl[] = [];
  const top: string[] = [];
  let i = 0;
  while (i < ls.length) {
    const t = ls[i]!.trim();
    let m: RegExpExecArray | null;
    if (lang === "nushell" &&
        (m = /^(?:export\s+)?def\s+([\w-]+)\s*\[([^\]]*)\](?:\s*:\s*[\w<> ]+)?\s*\{\s*(.*)$/.exec(t))) {
      const tail = m[3]!.trim();
      let body: string[];
      if (tail) {
        const bp = bracedAt(t, t.indexOf("{", t.indexOf("]")));
        body = bp ? bp.inner.split(";").map((x) => x.trim()).filter(Boolean)
          : [tail];
        i++;
      } else {
        const collected = collectBraced(ls, i);
        body = collected.body;
        i = collected.next;
      }
      const params: Param[] = m[2]!.trim()
        ? m[2]!.split(",").map((p) => {
            const pm = /^\s*\$?(\w+)(?:\s*:\s*([\w<>]+))?/.exec(p);
            return pm ? { name: pm[1]!,
              ...(pm[2] ? { type: typeFromName(pm[2], {
                int: T.int, float: T.float, bool: T.bool, string: T.string,
                nothing: T.void, any: T.any, list: T.array(T.any),
                record: T.map(T.string, T.any),
              }) } : {}) } : { name: p.trim() };
          })
        : [];
      decls.push({ kind: "fn", name: m[1]!.replace(/-/g, "_"), params,
        body: parseBlock(body, new Set(params.map((p) => p.name))),
        exported: true });
      continue;
    }
    if (lang === "elvish" &&
        (m = /^fn\s+([\w-]+)\s*\{\s*(?:\|([^|]*)\|)?\s*(.*)$/.exec(t))) {
      const tail = m[3]!.trim();
      let body: string[];
      if (tail) {
        const bp = bracedAt(t, t.indexOf("{"));
        const inner = bp ? bp.inner.replace(/^\s*\|[^|]*\|/, "") : tail;
        body = inner.split(";").map((x) => x.trim()).filter(Boolean);
        i++;
      } else {
        const collected = collectBraced(ls, i);
        body = collected.body;
        i = collected.next;
      }
      const params: Param[] = (m[2] ?? "").trim()
        ? m[2]!.trim().split(/\s+/).map((p) => ({ name: p.replace(/^\$/, "") }))
        : [];
      decls.push({ kind: "fn", name: m[1]!.replace(/-/g, "_"), params,
        body: parseBlock(body, new Set(params.map((p) => p.name))),
        exported: true });
      continue;
    }
    if (/^(use|source)\s+/.test(t)) {
      decls.push({ kind: "import",
        source: shellWords(t)[1]?.replace(/["']/g, "") ?? "" });
      i++;
      continue;
    }
    top.push(ls[i]!);
    i++;
  }
  return shellMainDecls(parseBlock(top, new Set()), decls);
}

// ---- xonsh ---------------------------------------------------------------------
function liftXonsh(src: string, losses: Losses): Decl[] {
  const ls = lines(src);
  const parseBlock = (start: number, indent: number, known: Set<string>):
    { stmts: Stmt[]; decls: Decl[]; next: number } => {
    const stmts: Stmt[] = [];
    const decls: Decl[] = [];
    let i = start;
    while (i < ls.length) {
      const raw = ls[i]!;
      if (!raw.trim()) { i++; continue; }
      const ind = raw.length - raw.trimStart().length;
      if (ind < indent) break;
      const t = raw.trim();
      let m: RegExpExecArray | null;
      if ((m = /^def\s+(\w+)\s*\(([^)]*)\)\s*:$/.exec(t))) {
        i++;
        const params: Param[] = m[2]!.trim()
          ? m[2]!.split(",").map((p) => ({
              name: p.trim().split(/[:=]/)[0]!.trim() }))
          : [];
        const inner = parseBlock(i, ind + 1,
          new Set(params.map((p) => p.name)));
        i = inner.next;
        decls.push({ kind: "fn", name: m[1]!, params, body: inner.stmts,
          exported: true });
        continue;
      }
      if ((m = /^(if|elif)\s+(.+):$/.exec(t))) {
        i++;
        let cond: Expr;
        try { cond = parseShellExpr(m[2]!, "xonsh", losses); }
        catch {
          losses.t2("xonsh/condition", `condition outside subset: ${m[2]}`);
          cond = { kind: "bool", value: true };
        }
        const inner = parseBlock(i, ind + 1, new Set(known));
        i = inner.next;
        let els: Stmt[] | undefined;
        const nextT = ls[i]?.trim() ?? "";
        if (/^elif\s+/.test(nextT)) {
          const nested = parseBlock(i, ind, new Set(known));
          i = nested.next;
          els = nested.stmts;
        } else if (nextT === "else:") {
          i++;
          const e = parseBlock(i, ind + 1, new Set(known));
          i = e.next;
          els = e.stmts;
        }
        stmts.push({ kind: "if", cond, then: inner.stmts, else: els });
        continue;
      }
      if ((m = /^for\s+(\w+)\s+in\s+(.+):$/.exec(t))) {
        i++;
        let iter: Expr;
        try { iter = parseShellExpr(m[2]!, "xonsh", losses); }
        catch { iter = { kind: "name", name: m[2]!.trim() }; }
        const inner = parseBlock(i, ind + 1, new Set([...known, m[1]!]));
        i = inner.next;
        stmts.push({ kind: "forEach", name: m[1]!, iter, body: inner.stmts });
        continue;
      }
      if ((m = /^while\s+(.+):$/.exec(t))) {
        i++;
        let cond: Expr;
        try { cond = parseShellExpr(m[1]!, "xonsh", losses); }
        catch {
          losses.t2("xonsh/condition", `condition outside subset: ${m[1]}`);
          cond = { kind: "bool", value: true };
        }
        const inner = parseBlock(i, ind + 1, new Set(known));
        i = inner.next;
        stmts.push({ kind: "while", cond, body: inner.stmts });
        continue;
      }
      if (t === "try:") {
        i++;
        const inner = parseBlock(i, ind + 1, new Set(known));
        i = inner.next;
        let catchName: string | undefined;
        let catchBody: Stmt[] | undefined;
        let finallyBody: Stmt[] | undefined;
        for (let guard = 0; guard < 3; guard++) {
          const nextT = ls[i]?.trim() ?? "";
          const em = /^except(?:\s+[\w.]+(?:\s+as\s+(\w+))?)?\s*:$/.exec(nextT);
          if (em && !catchBody) {
            catchName = em[1];
            i++;
            const e = parseBlock(i, ind + 1, new Set(known));
            i = e.next;
            catchBody = e.stmts;
            continue;
          }
          if (nextT === "finally:" && !finallyBody) {
            i++;
            const f = parseBlock(i, ind + 1, new Set(known));
            i = f.next;
            finallyBody = f.stmts;
            continue;
          }
          if (nextT === "else:") {
            losses.t2("xonsh/try-else",
              "try/else is native-only in this subset");
            i++;
            i = parseBlock(i, ind + 1, new Set(known)).next;
            continue;
          }
          break;
        }
        stmts.push({ kind: "try", body: inner.stmts,
          ...(catchBody ? { catchName, catchBody } : {}),
          ...(finallyBody ? { finallyBody } : {}) });
        continue;
      }
      if ((m = /^match\s+(.+):$/.exec(t))) {
        i++;
        let subject: Expr;
        try { subject = parseShellExpr(m[1]!, "xonsh", losses); }
        catch { subject = shellArg(m[1]!.trim(), "xonsh", losses); }
        const cases: { cond: Expr | null; body: Stmt[] }[] = [];
        while (i < ls.length) {
          const rawCase = ls[i]!;
          if (!rawCase.trim()) { i++; continue; }
          const caseInd = rawCase.length - rawCase.trimStart().length;
          if (caseInd <= ind) break;
          const cm = /^case\s+(.+):$/.exec(rawCase.trim());
          if (!cm) break;
          i++;
          const inner = parseBlock(i, caseInd + 1, new Set(known));
          i = inner.next;
          const patText = cm[1]!.trim();
          if (patText === "_") {
            cases.push({ cond: null, body: inner.stmts });
            continue;
          }
          if (/\bif\b/.test(patText) || /^[A-Za-z_]\w*$/.test(patText)) {
            losses.t2("xonsh/match-pattern",
              `match pattern ${patText} (guard/capture) is native-only in this subset`);
            cases.push({ cond: { kind: "bool", value: false },
              body: inner.stmts });
            continue;
          }
          const conds = patText.split("|").map((pat): Expr => ({
            kind: "binary", op: "==", left: subject,
            right: parseShellValue(pat.trim(), "xonsh", losses) }));
          cases.push({ cond: conds.reduce((a, b) => ({ kind: "binary",
            op: "||", left: a, right: b }) as Expr), body: inner.stmts });
        }
        losses.t1("xonsh/match", "match lowered to an if/else chain");
        let chain: Stmt[] | undefined =
          cases.find((c) => c.cond === null)?.body;
        for (let ci = cases.length - 1; ci >= 0; ci--) {
          const c = cases[ci]!;
          if (c.cond === null) continue;
          chain = [{ kind: "if", cond: c.cond, then: c.body, else: chain }];
        }
        stmts.push(...(chain ?? []));
        continue;
      }
      if (/^(with|class)\b/.test(t) && t.endsWith(":")) {
        const kw = t.split(/\s/)[0]!;
        losses.t2(`xonsh/${kw}`, `${kw} is native-only in this subset`);
        i++;
        const inner = parseBlock(i, ind + 1, new Set(known));
        i = inner.next;
        stmts.push({ kind: "native", source: t, lang: "xonsh" });
        continue;
      }
      if (/^(import|from)\s+/.test(t) && indent === 0) {
        const im = /^(?:from\s+(\S+)\s+import\s+(.+)|import\s+(\S+))/.exec(t);
        decls.push({ kind: "import",
          source: im?.[1] ?? im?.[3] ?? t,
          ...(im?.[2] ? { names: im[2].split(",").map((x) => x.trim()) } : {}) });
        i++;
        continue;
      }
      i++;
      const s = shellStmt(t, "xonsh", known, losses);
      if (s) stmts.push(s);
    }
    return { stmts, decls, next: i };
  };
  const { stmts, decls } = parseBlock(0, 0, new Set());
  return shellMainDecls(stmts, decls);
}

// ---- shell emit ------------------------------------------------------------------
// Zsh emit: function return value via stdout (echo + return, like bash),
// arithmetic in (( )), string concat via interpolation, 1-based arrays,
// associative arrays for maps. The generic shell emit produced
// `return $(( a + b ))` (exit status), `echo add(2, 3)` (parse error),
// and `[[ ($x % 2) == 0 ]]` (parse error) — none of it ran.
function emitZsh(decls: Decl[], losses: Losses): string {
  const fnNames = new Set(decls.filter((d) => d.kind === "fn")
    .map((d) => (d as Extract<Decl, { kind: "fn" }>).name));
  const fnRets = new Map(decls.filter((d) => d.kind === "fn")
    .map((d) => { const f = d as Extract<Decl, { kind: "fn" }>;
      return [f.name, f.ret?.kind] as [string, string | undefined]; }));
  const strVars = new Set<string>();
  const arrayVars = new Set<string>();
  const mapVars = new Set<string>();
  let inFn = false;
  const isStr = (e: Expr): boolean =>
    e.kind === "string" || e.kind === "interp" ||
    (e.kind === "binary" && e.op === "+" && (isStr(e.left) || isStr(e.right))) ||
    (e.kind === "name" && strVars.has(e.name)) ||
    (e.kind === "call" && e.callee.kind === "name" &&
      (e.callee.name === "str" || fnRets.get(e.callee.name) === "string"));
  const callArg = (e: Expr): string =>
    // zsh has no namerefs: array arguments expand to positional params
    e.kind === "name" && arrayVars.has(e.name) ? `"\${${e.name}[@]}"` : val(e);
  const callStr = (name: string, args: Expr[]): string =>
    `${name}${args.length ? " " + args.map(callArg).join(" ") : ""}`;
  /** arithmetic context: bare names, calls via $(...) */
  const arith = (e: Expr): string => {
    switch (e.kind) {
      case "int": case "float": return String(Math.trunc(e.value));
      case "bool": return e.value ? "1" : "0";
      case "name": return e.name;
      case "binary": {
        const op = e.op === "//" ? "/" : e.op;
        return `(${arith(e.left)} ${op} ${arith(e.right)})`;
      }
      case "unary": return `${e.op}${arith(e.expr)}`;
      case "call": {
        const flat = e.callee.kind === "name" ? e.callee.name : null;
        if (flat === "len" && e.args[0]?.kind === "name")
          return `\${#${e.args[0].name}[@]}`;
        if (flat === "__at" && e.args[0]?.kind === "name" && e.args[1])
          return `\${${e.args[0].name}[${arith(e.args[1])}]}`;
        if (flat && fnNames.has(flat)) return `$(${callStr(flat, e.args)})`;
        return `$(${val(e)})`;
      }
      case "index":
        if (e.object.kind === "name" && mapVars.has(e.object.name))
          return `${e.object.name}[${e.index.kind === "string" ? e.index.value : arith(e.index)}]`;
        return e.object.kind === "name"
          ? `${e.object.name}[${e.index.kind === "int" ? e.index.value + 1 : `${arith(e.index)} + 1`}]`
          : "0";
      case "await": return arith(e.expr);
      default: return val(e);
    }
  };
  /** expansion inside double quotes */
  const expand = (e: Expr): string => {
    switch (e.kind) {
      case "string": return e.value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$");
      case "name": return `\${${e.name}}`;
      case "int": case "float": return String(e.value);
      case "call": {
        const flat = e.callee.kind === "name" ? e.callee.name : null;
        if (flat && fnNames.has(flat)) return `$(${callStr(flat, e.args)})`;
        if (flat === "str") return expand(e.args[0]!);
        return `$(${val(e)})`;
      }
      case "interp": return e.parts.map((p) =>
        typeof p === "string" ? expand({ kind: "string", value: p }) : expand(p)).join("");
      case "binary":
        if (e.op === "+" && isStr(e)) return expand(e.left) + expand(e.right);
        return `$(( ${arith(e)} ))`;
      case "index": return val(e).replace(/^"|"$/g, "");
      default: return `$(( ${arith(e)} ))`;
    }
  };
  /** value context */
  const val = (e: Expr): string => {
    switch (e.kind) {
      case "int": case "float": return String(e.value);
      case "bool": return e.value ? "1" : "0";
      case "string": return JSON.stringify(e.value);
      case "null": return '""';
      case "name": return `"$${e.name}"`;
      case "interp": return `"${expand(e)}"`;
      case "array": return `(${e.items.map(val).join(" ")})`;
      case "map": return `(${e.entries.map(({ key, value }) =>
        `${val(key)} ${val(value)}`).join(" ")})`;
      case "binary":
        if (e.op === "+" && isStr(e)) return `"${expand(e)}"`;
        return `"$(( ${arith(e)} ))"`;
      case "unary": return `"$(( ${arith(e)} ))"`;
      case "ternary":
        if (isStr(e.then) || isStr(e.else)) {
          losses.t2("zsh/ternary",
            "string ternary has no zsh value form in this subset");
          return '""';
        }
        return `"$(( ${arith(e.cond)} ? ${arith(e.then)} : ${arith(e.else)} ))"`;
      case "call": {
        // Canonical exact forms: __at (zsh negative subscript counts
        // from the end; do NOT rebase +1 like a 0-based index),
        // __repeat (string loop), member join (loop, any separator).
        // sorted/any/all/divmod/isinstance: named T2, never an
        // undefined command.
        const flat0 = e.callee.kind === "name" ? e.callee.name : null;
        if (flat0 === "__at" && e.args[0] && e.args[1]) {
          const obj = e.args[0], idx = e.args[1];
          if (obj.kind === "array" && idx.kind === "unary" && idx.expr.kind === "int") {
            const item = obj.items[obj.items.length - idx.expr.value];
            if (item) return val(item);
          }
          if (obj.kind === "name")
            return `"\${${obj.name}[${arith(idx)}]}"`;
          losses.t2("zsh/negative-index",
            "negative index on a non-name receiver has no zsh form in this subset");
          return '""';
        }
        if (flat0 === "__repeat" && e.args[0] && e.args[1]) {
          if (e.args[0].kind === "array" ||
              (e.args[0].kind === "name" && arrayVars.has(e.args[0].name))) {
            losses.t2("zsh/repeat-array",
              "array repetition has no zsh value form in this subset");
            return '""';
          }
          return `"$(__v=${val(e.args[0])}; __s=''; __i=0; __n=$(( ${arith(e.args[1])} )); ` +
            `while [ $__i -lt $__n ]; do __s="$__s$__v"; __i=$((__i + 1)); done; printf %s "$__s")"`;
        }
        if (e.callee.kind === "member" && e.callee.name === "join") {
          const obj = e.callee.object;
          const sep = e.args[0] ? val(e.args[0]) : '","';
          const items = obj.kind === "array"
            ? obj.items.map(val).join(" ")
            : obj.kind === "name" ? `"\${${obj.name}[@]}"` : null;
          if (items === null) {
            losses.t2("zsh/join",
              "join on a non-name/non-literal receiver has no zsh form in this subset");
            return '""';
          }
          if (obj.kind === "array" && !obj.items.length) return '""';
          return `"$(__s=''; __f=1; for __x in ${items}; do ` +
            `if [ $__f = 1 ]; then __s="$__x"; __f=0; else __s="$__s"${sep}"$__x"; fi; ` +
            `done; printf %s "$__s")"`;
        }
        if (flat0 && ["sorted", "any", "all", "divmod", "isinstance"].includes(flat0) &&
            !fnNames.has(flat0)) {
          losses.t2(`zsh/${flat0}`, `${flat0}() has no exact zsh value form in this subset`);
          return '""';
        }
        if (e.callee.kind === "member" && e.callee.object.kind === "name") {
          const obj = e.callee.object.name, method = e.callee.name;
          if (method === "upper" || method === "toUpperCase")
            return `"\${${obj}^^}"`;
          if (method === "lower" || method === "toLowerCase")
            return `"\${${obj},,}"`;
          if ((method === "replace" || method === "replaceAll") &&
              e.args[0]?.kind === "string" && e.args[1]?.kind === "string")
            return `"\${${obj}${method === "replaceAll" ? "//" : "/"}${e.args[0].value}/${e.args[1].value}}"`;
          if (method === "trim") {
            losses.t2("zsh/trim", "trim has no zsh parameter-expansion form in this subset");
            return `"$${obj}"`;
          }
        }
        const flat = e.callee.kind === "name" ? e.callee.name : null;
        if (flat === "slice" && e.args[0]?.kind === "name" &&
            e.args[1]?.kind === "int")
          return e.args[2]?.kind === "int"
            ? `"\${${e.args[0].name}:${e.args[1].value}:${e.args[2].value - e.args[1].value}}"`
            : `"\${${e.args[0].name}:${e.args[1].value}}"`;
        if (flat === "print") return `echo ${e.args.map(val).join(" ")}`;
        if (flat === "len" && e.args[0]?.kind === "name")
          return arrayVars.has(e.args[0].name)
            ? `"\${#${e.args[0].name}[@]}"` : `"\${#${e.args[0].name}}"`;
        if (flat === "str") return `"${expand(e.args[0]!)}"`;
        if (flat && fnNames.has(flat)) return `"$(${callStr(flat, e.args)})"`;
        return `"$(${flat ?? val(e.callee)}${e.args.length ? " " + e.args.map(callArg).join(" ") : ""})"`;
      }
      case "index": {
        if (e.object.kind === "name" && mapVars.has(e.object.name))
          return e.index.kind === "string"
            ? `"\${${e.object.name}[${e.index.value}]}"`
            : `"\${${e.object.name}[$${e.index.kind === "name" ? e.index.name : ""}]}"`;
        if (e.object.kind === "name")
          return `"\${${e.object.name}[${e.index.kind === "int" ? e.index.value + 1 : `$(( ${arith(e.index)} + 1 ))`}]}"`;
        return '""';
      }
      case "member":
        if (["length", "count"].includes(e.name) && e.object.kind === "name")
          return arrayVars.has(e.object.name)
            ? `"\${#${e.object.name}[@]}"` : `"\${#${e.object.name}}"`;
        return `"\${${e.object.kind === "name" ? e.object.name : ""}[${e.name}]}"`;
      case "await": return val(e.expr);
      default: return '""';
    }
  };
  const cond = (e: Expr): string => {
    if (e.kind === "binary" && (e.op === "&&" || e.op === "||"))
      return `${cond(e.left)} ${e.op} ${cond(e.right)}`;
    if (e.kind === "unary" && e.op === "!") return `! ${cond(e.expr)}`;
    if (e.kind === "binary" && ["==", "!="].includes(e.op) &&
        (isStr(e.left) || isStr(e.right)))
      return `[[ ${val(e.left)} ${e.op} ${val(e.right)} ]]`;
    if (e.kind === "call" && e.callee.kind === "member" &&
        ["startsWith", "endsWith", "contains"].includes(e.callee.name) &&
        e.args[0]?.kind === "string") {
      const pat = e.args[0].value;
      const glob = e.callee.name === "startsWith" ? `${pat}*`
        : e.callee.name === "endsWith" ? `*${pat}` : `*${pat}*`;
      return `[[ ${val(e.callee.object)} == ${glob} ]]`;
    }
    if (e.kind === "bool") return e.value ? "true" : "false";
    return `(( ${arith(e)} ))`;
  };
  const stmt = (s: Stmt, depth: number): string[] => {
    const ind = "  ".repeat(depth);
    switch (s.kind) {
      case "comment": return [`${ind}# ${s.text}`];
      case "let": {
        if (s.type?.kind === "string" || (s.init && isStr(s.init))) strVars.add(s.name);
        if (s.init?.kind === "array") {
          arrayVars.add(s.name);
          return [`${ind}${s.name}=(${s.init.items.map(val).join(" ")})`];
        }
        if (s.init?.kind === "map") {
          mapVars.add(s.name);
          return [`${ind}typeset -A ${s.name}=(` +
            s.init.entries.map(({ key, value }) => `${val(key)} ${val(value)}`).join(" ") + ")"];
        }
        if (s.type?.kind === "array") arrayVars.add(s.name);
        if (s.type?.kind === "map") mapVars.add(s.name);
        return [`${ind}${s.name}=${s.init ? val(s.init) : '""'}`];
      }
      case "assign": {
        if (s.target.kind === "index" && s.target.object.kind === "name") {
          const name = s.target.object.name;
          const idx = mapVars.has(name)
            ? (s.target.index.kind === "string" ? s.target.index.value : val(s.target.index))
            : s.target.index.kind === "int" ? String(s.target.index.value + 1)
            : `$(( ${arith(s.target.index)} + 1 ))`;
          return [`${ind}${name}[${idx}]=${val(s.value)}`];
        }
        const target = s.target.kind === "name" ? s.target.name : val(s.target);
        if (s.op !== "=") {
          if (isStr(s.value) || strVars.has(target))
            return [`${ind}${target}+=${val(s.value)}`];
          return [`${ind}(( ${target} ${s.op} ${arith(s.value)} ))`];
        }
        return [`${ind}${target}=${val(s.value)}`];
      }
      case "return":
        if (!inFn) return s.value ? [`${ind}echo ${val(s.value)}`] : [];
        losses.t1("zsh/return-stdout",
          "function return value emitted via stdout; call sites capture with $(...)");
        return s.value ? [`${ind}echo ${val(s.value)}`, `${ind}return 0`]
          : [`${ind}return 0`];
      case "break": case "continue": return [`${ind}${s.kind}`];
      case "expr": {
        const e = s.expr;
        if (e.kind === "call" && e.callee.kind === "member" &&
            ["push", "append"].includes(e.callee.name) &&
            e.callee.object.kind === "name")
          return [`${ind}${e.callee.object.name}+=(${e.args.map(val).join(" ")})`];
        if (e.kind === "call" && e.callee.kind === "name") {
          if (e.callee.name === "print")
            return [`${ind}echo${e.args.length ? " " + e.args.map(val).join(" ") : ""}`];
          return [`${ind}${callStr(e.callee.name, e.args)}`];
        }
        return [`${ind}${val(e)}`];
      }
      case "if": {
        const lines = [`${ind}if ${cond(s.cond)}; then`,
          ...s.then.flatMap((x) => stmt(x, depth + 1))];
        if (s.else?.length === 1 && s.else[0]!.kind === "if") {
          const inner = stmt(s.else[0]!, depth);
          lines.push(inner[0]!.replace("if ", "elif "), ...inner.slice(1, -1));
        } else if (s.else?.length) {
          lines.push(`${ind}else`, ...s.else.flatMap((x) => stmt(x, depth + 1)));
        }
        lines.push(`${ind}fi`);
        return lines;
      }
      case "while":
        return [`${ind}while ${cond(s.cond)}; do`,
          ...s.body.flatMap((x) => stmt(x, depth + 1)), `${ind}done`];
      case "forRange":
        // C-style for: continue still increments (while+tail-incr
        // looped forever on continue)
        return [`${ind}for (( ${s.name} = ${arith(s.from)}; ${s.name} ${s.inclusive ? "<=" : "<"} ${arith(s.to)}; ${s.name}++ )); do`,
          ...s.body.flatMap((x) => stmt(x, depth + 1)),
          `${ind}done`];
      case "forEach": {
        const iter = s.iter.kind === "name"
          ? `"\${${s.iter.name}[@]}"`
          : s.iter.kind === "array" ? s.iter.items.map(val).join(" ")
          : val(s.iter);
        return [`${ind}for ${s.name} in ${iter}; do`,
          ...s.body.flatMap((x) => stmt(x, depth + 1)), `${ind}done`];
      }
      case "forC": {
        const init = s.init?.kind === "let"
          ? `${s.init.name} = ${s.init.init ? arith(s.init.init) : "0"}`
          : s.init?.kind === "assign" && s.init.target.kind === "name"
            ? `${s.init.target.name} = ${arith(s.init.value)}` : "i = 0";
        const step = s.step?.kind === "assign" &&
            s.step.target.kind === "name"
          ? `${s.step.target.name} ${s.step.op} ${arith(s.step.value)}`
          : "i += 1";
        return [`${ind}for (( ${init}; ${s.cond ? arith(s.cond) : "1"}; ${step} )); do`,
          ...s.body.flatMap((x) => stmt(x, depth + 1)), `${ind}done`];
      }
      case "try":
        losses.t2("zsh/try",
          "try/catch has no zsh form in this subset (trap ERR is not equivalent)");
        return [`${ind}# slop T2 try`,
          ...s.body.flatMap((x) => stmt(x, depth))];
      case "throw":
        losses.t1("zsh/throw", "throw emitted as echo to stderr + return 1");
        return [...(s.value ? [`${ind}echo ${val(s.value)} >&2`] : []),
          `${ind}return 1`];
      case "native":
        if (s.lang === "zsh") return s.source.split("\n").map((l) => ind + l);
        losses.t2(`native/${s.lang}`, `native ${s.lang} statement cannot emit as zsh`);
        return [`${ind}# slop T2 native ${s.lang}`];
      default:
        losses.t2(`zsh/${s.kind}`, `${s.kind} statement has no zsh form in this subset`);
        return [`${ind}# slop T2 ${s.kind}`];
    }
  };
  const out: string[] = [];
  // a user main() that top-level code calls stays a function; otherwise
  // main/_main bodies are the top level
  const mainCalled = decls.some((d) => d.kind === "fn" && d.name === "_main" &&
    d.body.some((s) => s.kind === "expr" && s.expr.kind === "call" &&
      s.expr.callee.kind === "name" && s.expr.callee.name === "main"));
  for (const d of decls) {
    switch (d.kind) {
      case "comment": out.push(`# ${d.text}`); break;
      case "import": out.push(`source ${d.source}`); break;
      case "const":
        out.push(...stmt({ kind: "let", name: d.name, mutable: false, init: d.value }, 0));
        break;
      case "fn": {
        if (d.name === "_main" || (d.name === "main" && d.params.length === 0 && !mainCalled)) {
          inFn = false;
          out.push(...d.body.flatMap((s) => stmt(s, 0)));
          break;
        }
        if (d.params.some((p) => p.type))
          losses.t1("zsh/param-types", "parameter types dropped (untyped shell)");
        if (d.params.length)
          losses.t1("zsh/params", `parameters of ${d.name} are positional ($1..) in zsh`);
        const savedStr = new Set(strVars);
        for (const p of d.params) {
          if (p.type?.kind === "string") strVars.add(p.name);
          if (p.type?.kind === "array") arrayVars.add(p.name);
          if (p.type?.kind === "map") mapVars.add(p.name);
        }
        inFn = true;
        out.push(`${d.name}() {`,
          ...d.params.map((p, i) => p.type?.kind === "array"
            ? `  local -a ${p.name}=("$@")`
            : `  local ${p.name}="$${i + 1}"`),
          ...d.body.flatMap((s) => stmt(s, 1)), "}");
        inFn = false;
        strVars.clear(); for (const v of savedStr) strVars.add(v);
        break;
      }
      case "native":
        if (d.lang === "zsh") out.push(d.source);
        else { losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as zsh`);
          out.push(`# slop T2 native ${d.lang}`); }
        break;
      default:
        losses.t2(`zsh/${d.kind}`, `${d.kind} decl has no shell form`);
        out.push(`# slop T2 ${d.kind}`);
    }
  }
  return out.join("\n").trimEnd() + "\n";
}

/** continue in a while-bridged loop must run the step first, else it
 * loops forever. Nested loops keep their own continue. */
function continueWithStep(ss: Stmt[], step: Stmt): Stmt[] {
  return ss.flatMap((s): Stmt[] => {
    if (s.kind === "continue") return [step, s];
    if (s.kind === "if") return [{ ...s, then: continueWithStep(s.then, step),
      else: s.else ? continueWithStep(s.else, step) : undefined }];
    if (s.kind === "try") return [{ ...s, body: continueWithStep(s.body, step),
      catchBody: s.catchBody ? continueWithStep(s.catchBody, step) : undefined,
      finallyBody: s.finallyBody ? continueWithStep(s.finallyBody, step) : undefined }];
    return [s];
  });
}
function emitShell(decls: Decl[], lang: ShellLang, losses: Losses): string {
  if (lang === "zsh") return emitZsh(decls, losses);
  const nameRef = lang === "xonsh" ? (n: string) => n : (n: string) => `$${n}`;
  const expr = (e: Expr): string => {
    switch (e.kind) {
      case "array":
        return lang === "xonsh"
          ? `[${e.items.map(expr).join(", ")}]`
          : `[${e.items.map(arg).join(" ")}]`;
      case "map":
        if (lang === "nushell")
          return `{${e.entries.map((en) =>
            `${en.key.kind === "string" && /^[A-Za-z_]\w*$/.test(en.key.value)
              ? en.key.value : expr(en.key)}: ${expr(en.value)}`).join(", ")}}`;
        if (lang === "elvish")
          return `[${e.entries.map((en) =>
            `&${en.key.kind === "string" ? en.key.value : expr(en.key)}=${arg(en.value)}`).join(" ")}]`;
        break;
      case "interp":
        if (lang === "nushell")
          return `$"${e.parts.map((x) => typeof x === "string"
            ? x.replace(/"/g, '\\"')
            : `(${expr(x)})`).join("")}"`;
        if (lang === "elvish")
          return e.parts.map((x) => typeof x === "string"
            ? JSON.stringify(x) : arg(x)).join("");
        if (lang === "xonsh")
          return `f"${e.parts.map((x) => typeof x === "string"
            ? x.replace(/"/g, '\\"')
            : `{${expr(x)}}`).join("")}"`;
        break;
      case "index":
        if (lang === "nushell" && e.object.kind === "name") {
          if (e.index.kind === "int") return `$${e.object.name}.${e.index.value}`;
          if (e.index.kind === "string" && /^[A-Za-z_]\w*$/.test(e.index.value))
            return `$${e.object.name}.${e.index.value}`;
        }
        if (lang === "elvish" && e.object.kind === "name" &&
            e.index.kind === "string")
          return `$${e.object.name}[${e.index.value}]`;
        break;
      case "member":
        if (["length", "count"].includes(e.name))
          return expr({ kind: "call",
            callee: { kind: "name", name: "len" }, args: [e.object] });
        if (lang === "elvish" && e.object.kind === "name")
          return `$${e.object.name}[${e.name}]`;
        break;
      case "ternary":
        if (lang === "nushell")
          return `(if ${expr(e.cond)} { ${expr(e.then)} } else { ${expr(e.else)} })`;
        if (lang === "xonsh")
          return `(${expr(e.then)} if ${expr(e.cond)} else ${expr(e.else)})`;
        if (lang === "elvish") {
          losses.t2("elvish/ternary",
            "ternary has no elvish value form in this subset");
          return '""';
        }
        break;
      case "call": {
        const flat = e.callee.kind === "name" ? e.callee.name : null;
        if (flat === "len" && e.args[0]) {
          if (lang === "nushell") return `(${expr(e.args[0])} | length)`;
          if (lang === "elvish") return `(count ${arg(e.args[0])})`;
        }
        if (flat === "slice" && e.args[0] && e.args[1]?.kind === "int") {
          if (lang === "nushell")
            return `(${expr(e.args[0])} | str substring ${e.args[1].value}..${e.args[2]?.kind === "int" ? e.args[2].value : ""})`;
          if (lang === "xonsh")
            return `${expr(e.args[0])}[${e.args[1].value}:${e.args[2]?.kind === "int" ? e.args[2].value : ""}]`;
          losses.t2(`${lang}/slice`, "slice has no form in this subset");
          return '""';
        }
        if (e.callee.kind === "member") {
          const obj = e.callee.object, method = e.callee.name;
          if (lang === "nushell") {
            const strCmd: Record<string, string> = {
              upper: "str upcase", toUpperCase: "str upcase",
              lower: "str downcase", toLowerCase: "str downcase",
              trim: "str trim",
            };
            if (strCmd[method]) return `(${expr(obj)} | ${strCmd[method]})`;
            if (method === "replace" || method === "replaceAll")
              return `(${expr(obj)} | str replace ${method === "replaceAll" ? "-a " : ""}${e.args.map(arg).join(" ")})`;
            if (method === "join")
              return `(${expr(obj)} | str join ${e.args[0] ? arg(e.args[0]) : '","'})`;
            if (method === "split")
              return `(${expr(obj)} | split row ${e.args[0] ? arg(e.args[0]) : '","'})`;
            if (method === "contains" || method === "includes")
              return `(${e.args[0] ? expr(e.args[0]) : '""'} in ${expr(obj)})`;
            if (method === "startsWith")
              return `(${expr(obj)} | str starts-with ${e.args[0] ? arg(e.args[0]) : '""'})`;
            if (method === "endsWith")
              return `(${expr(obj)} | str ends-with ${e.args[0] ? arg(e.args[0]) : '""'})`;
          }
          if (lang === "elvish") {
            const strFn: Record<string, string> = {
              upper: "str:to-upper", toUpperCase: "str:to-upper",
              lower: "str:to-lower", toLowerCase: "str:to-lower",
              trim: "str:trim-space",
            };
            if (strFn[method]) {
              losses.t1("elvish/str-module",
                `${method} emitted as ${strFn[method]} (needs use str)`);
              return `(${strFn[method]} ${arg(obj)})`;
            }
            if (method === "contains" || method === "includes")
              return `(has-value ${arg(obj)} ${e.args[0] ? arg(e.args[0]) : '""'})`;
          }
          if (lang === "xonsh") {
            const py: Record<string, string> = {
              upper: "upper", toUpperCase: "upper", lower: "lower",
              toLowerCase: "lower", trim: "strip", replaceAll: "replace",
            };
            if (py[method])
              return `${expr(obj)}.${py[method]}(${e.args.map(expr).join(", ")})`;
            if (method === "contains" || method === "includes")
              return `(${e.args[0] ? expr(e.args[0]) : '""'} in ${expr(obj)})`;
          }
        }
        break;
      }
      default: break;
    }
    return emitExpr(e, lang, losses, nameRef);
  };
  const arg = (e: Expr): string => {
    if (e.kind === "string")
      return /^[A-Za-z0-9_./:=@%+-]+$/.test(e.value) ? e.value
        : JSON.stringify(e.value);
    if (e.kind === "name") return nameRef(e.name);
    if (e.kind === "int" || e.kind === "float") return String(e.value);
    if (e.kind === "interp") return expr(e);
    return expr(e);
  };
  const printName = lang === "zsh" ? "echo" : lang === "elvish" ? "put" : "print";
  const stmt = (s: Stmt, depth: number): string[] => {
    const pad = "  ".repeat(depth) + (lang === "xonsh" ? "  ".repeat(depth) : "");
    const indent = lang === "xonsh" ? "    ".repeat(depth) : "  ".repeat(depth);
    void pad;
    switch (s.kind) {
      case "comment": return [`${indent}# ${s.text}`];
      case "let": {
        const value = s.init ? expr(s.init) : lang === "xonsh" ? "None" : '""';
        if (lang === "zsh") return [`${indent}${s.name}=${value}`];
        if (lang === "nushell")
          return [`${indent}${s.mutable ? "mut" : "let"} ${s.name} = ${value}`];
        if (lang === "elvish") return [`${indent}var ${s.name} = ${value}`];
        return [`${indent}${s.name} = ${value}`];
      }
      case "assign": {
        const target = s.target.kind === "name" ? s.target.name
          : expr(s.target);
        if (s.op !== "=") {
          losses.t1(`${lang}/compound-assign`,
            `${s.op} bridged as a plain assignment of the combined value`);
          const combined: Expr = { kind: "binary",
            op: s.op[0]!, left: { kind: "name", name: target }, right: s.value };
          return stmt({ kind: "assign", target: s.target, op: "=",
            value: combined }, depth);
        }
        if (lang === "zsh") return [`${indent}${target}=${expr(s.value)}`];
        if (lang === "nushell") return [`${indent}$${target} = ${expr(s.value)}`];
        if (lang === "elvish") return [`${indent}set ${target} = ${expr(s.value)}`];
        return [`${indent}${target} = ${expr(s.value)}`];
      }
      case "return":
        return [`${indent}return${s.value ? " " + expr(s.value) : ""}`];
      case "break": case "continue": return [`${indent}${s.kind}`];
      case "expr": {
        const e = s.expr;
        if (e.kind === "call" && e.callee.kind === "member" &&
            ["push", "append"].includes(e.callee.name) &&
            e.callee.object.kind === "name") {
          const name = e.callee.object.name;
          if (lang === "xonsh")
            return e.args.map((a) => `${indent}${name}.append(${expr(a)})`);
          if (lang === "elvish")
            return [`${indent}set ${name} = [$@` + name +
              (e.args.length ? " " + e.args.map(arg).join(" ") : "") + "]"];
          if (lang === "nushell") {
            losses.t1("nushell/push",
              "push emitted as append reassignment (needs mut)");
            return [`${indent}$${name} = ($${name} | append ` +
              `${e.args.map(arg).join(" ")})`];
          }
        }
        if (e.kind === "call" && e.callee.kind === "name") {
          const name = e.callee.name;
          if (name === "print")
            return [lang === "xonsh"
              ? `${indent}print(${e.args.map(expr).join(", ")})`
              : `${indent}${printName}${e.args.length ? " " + e.args.map(arg).join(" ") : ""}`];
          if (name === "__import") {
            losses.t1(`${lang}/import`, "import bridged as source/use");
            return [`${indent}${lang === "nushell" ? "use" : "source"} ${e.args.map(arg).join(" ")}`];
          }
          if (lang === "xonsh" && e.args.length &&
              e.args.every((a) => a.kind === "string"))
            return [`${indent}${name} ${e.args.map(arg).join(" ")}`];
          return [lang === "xonsh"
            ? `${indent}${name}(${e.args.map(expr).join(", ")})`
            : `${indent}${name.replace(/_/g, "-")}${e.args.length ? " " + e.args.map(arg).join(" ") : ""}`];
        }
        return [`${indent}${expr(e)}`];
      }
      case "if": {
        const cond = lang === "elvish" && s.cond.kind === "binary"
          ? `(${s.cond.op} ${arg(s.cond.left)} ${arg(s.cond.right)})`
          : expr(s.cond);
        if (lang === "zsh")
          return [`${indent}if [[ ${cond} ]]; then`,
            ...s.then.flatMap((x) => stmt(x, depth + 1)),
            ...(s.else?.length ? [`${indent}else`,
              ...s.else.flatMap((x) => stmt(x, depth + 1))] : []),
            `${indent}fi`];
        if (lang === "xonsh")
          return [`${indent}if ${cond}:`,
            ...s.then.flatMap((x) => stmt(x, depth + 1)),
            ...(s.else?.length ? [`${indent}else:`,
              ...s.else.flatMap((x) => stmt(x, depth + 1))] : [])];
        return [`${indent}if ${cond} {`,
          ...s.then.flatMap((x) => stmt(x, depth + 1)),
          ...(s.else?.length ? [`${indent}} else {`,
            ...s.else.flatMap((x) => stmt(x, depth + 1))] : []),
          `${indent}}`];
      }
      case "while": {
        const cond = lang === "elvish" && s.cond.kind === "binary"
          ? `(${s.cond.op} ${arg(s.cond.left)} ${arg(s.cond.right)})`
          : expr(s.cond);
        if (lang === "zsh")
          return [`${indent}while [[ ${cond} ]]; do`,
            ...s.body.flatMap((x) => stmt(x, depth + 1)), `${indent}done`];
        if (lang === "xonsh")
          return [`${indent}while ${cond}:`,
            ...s.body.flatMap((x) => stmt(x, depth + 1))];
        return [`${indent}while ${cond} {`,
          ...s.body.flatMap((x) => stmt(x, depth + 1)), `${indent}}`];
      }
      case "forEach": {
        const iter = s.iter.kind === "array"
          ? (lang === "nushell" || lang === "elvish"
              ? `[${s.iter.items.map(arg).join(" ")}]`
              : s.iter.items.map(arg).join(" "))
          : expr(s.iter);
        if (lang === "zsh")
          return [`${indent}for ${s.name} in ${iter}; do`,
            ...s.body.flatMap((x) => stmt(x, depth + 1)), `${indent}done`];
        if (lang === "xonsh")
          return [`${indent}for ${s.name} in ${expr(s.iter)}:`,
            ...s.body.flatMap((x) => stmt(x, depth + 1))];
        if (lang === "elvish")
          return [`${indent}for ${s.name} ${iter} {`,
            ...s.body.flatMap((x) => stmt(x, depth + 1)), `${indent}}`];
        return [`${indent}for $${s.name} in ${iter} {`,
          ...s.body.flatMap((x) => stmt(x, depth + 1)), `${indent}}`];
      }
      case "forRange": {
        losses.t1(`${lang}/for-range`, "range loop bridged as a while loop");
        const step: Stmt = { kind: "assign",
          target: { kind: "name", name: s.name }, op: "+=",
          value: { kind: "int", value: 1 } };
        return stmt({ kind: "while",
          cond: { kind: "binary", op: s.inclusive ? "<=" : "<",
            left: { kind: "name", name: s.name }, right: s.to },
          body: [...continueWithStep(s.body, step), step] }, depth);
      }
      case "forC": {
        losses.t1(`${lang}/for-c`, "C-style for bridged as init + while + step");
        return [
          ...(s.init ? stmt(s.init, depth) : []),
          ...stmt({ kind: "while",
            cond: s.cond ?? { kind: "bool", value: true },
            body: [...(s.step ? continueWithStep(s.body, s.step) : s.body),
            ...(s.step ? [s.step] : [])] }, depth)];
      }
      case "try": {
        if (lang === "xonsh")
          return [`${indent}try:`,
            ...s.body.flatMap((x) => stmt(x, depth + 1)),
            ...(s.catchBody ? [`${indent}except Exception${s.catchName ? ` as ${s.catchName}` : ""}:`,
              ...(s.catchBody.length
                ? s.catchBody.flatMap((x) => stmt(x, depth + 1))
                : [`${indent}    pass`])] : []),
            ...(s.finallyBody ? [`${indent}finally:`,
              ...s.finallyBody.flatMap((x) => stmt(x, depth + 1))] : [])];
        const catchKw = lang === "elvish" ? "except" : "catch";
        return [`${indent}try {`,
          ...s.body.flatMap((x) => stmt(x, depth + 1)),
          ...(s.catchBody
            ? [`${indent}} ${catchKw}${lang === "elvish" && s.catchName ? ` ${s.catchName}` : lang === "nushell" && s.catchName ? ` {|${s.catchName}|` : ""} {`,
               ...s.catchBody.flatMap((x) => stmt(x, depth + 1))]
            : []),
          ...(s.finallyBody
            ? [`${indent}} finally {`,
               ...s.finallyBody.flatMap((x) => stmt(x, depth + 1))]
            : []),
          `${indent}}`];
      }
      case "throw":
        if (lang === "xonsh")
          return [`${indent}raise Exception(${s.value ? expr(s.value) : '""'})`];
        if (lang === "elvish")
          return [`${indent}fail ${s.value ? arg(s.value) : "error"}`];
        losses.t2(`${lang}/throw`,
          "throw has no form in this subset (error make is not equivalent)");
        return [`${indent}# slop T2 throw`];
      case "native":
        if (s.lang === lang) return s.source.split("\n").map((l) => indent + l);
        losses.t2(`native/${s.lang}`,
          `native ${s.lang} statement cannot emit as ${lang}`);
        return [`${indent}# slop T2 native ${s.lang}: ${s.source.replace(/\n/g, " ").slice(0, 100)}`];
    }
  };
  const out: string[] = [];
  let typedParams = false;
  for (const d of decls) {
    switch (d.kind) {
      case "comment": out.push(`# ${d.text}`); break;
      case "import":
        out.push(lang === "xonsh" ? `import ${d.source}`
          : lang === "nushell" ? `use ${d.source}` : `source ${d.source}`);
        break;
      case "const":
        out.push(...stmt({ kind: "let", name: d.name, mutable: false,
          init: d.value }, 0));
        break;
      case "fn": {
        if (d.params.some((p) => p.type) && lang !== "nushell") typedParams = true;
        if (d.name === "main" && d.params.length === 0) {
          out.push(...d.body.flatMap((s) => stmt(s, 0)));
          break;
        }
        if (lang === "zsh") {
          if (d.params.length)
            losses.t1("zsh/params",
              `parameters of ${d.name} are positional ($1..) in zsh`);
          out.push(`${d.name}() {`,
            ...d.params.map((p, idx) => `  local ${p.name}="$${idx + 1}"`),
            ...d.body.flatMap((s) => stmt(s, 1)), "}");
        } else if (lang === "nushell") {
          const params = d.params.map((p) =>
            `${p.name}${p.type ? `: ${typeToName(p.type,
              { int: "int", float: "float", bool: "bool", string: "string",
                void: "nothing", any: "any" },
              { array: (s) => `list<${s}>`, option: (s) => s,
                map: () => "record" })}` : ""}`).join(", ");
          out.push(`def ${d.name.replace(/_/g, "-")} [${params}] {`,
            ...d.body.flatMap((s) => stmt(s, 1)), "}");
        } else if (lang === "elvish") {
          out.push(`fn ${d.name.replace(/_/g, "-")} {${d.params.length
            ? `|${d.params.map((p) => p.name).join(" ")}|` : ""}`,
            ...d.body.flatMap((s) => stmt(s, 1)), "}");
        } else {
          out.push(`def ${d.name}(${d.params.map((p) => p.name).join(", ")}):`,
            ...(d.body.length ? d.body.flatMap((s) => stmt(s, 1)) : ["    pass"]));
        }
        out.push("");
        break;
      }
      case "native":
        if (d.lang === lang) out.push(d.source);
        else {
          losses.t2(`native/${d.lang}`,
            `native ${d.lang} block cannot emit as ${lang}`);
          out.push(`# slop T2 native ${d.lang}`);
        }
        break;
      case "doc":
        losses.t2(`${lang}/document`, "document decl has no shell form");
        out.push("# slop T2 document");
        break;
      default:
        losses.t2(`${lang}/${d.kind}`, `${d.kind} decl has no shell form`);
        out.push(`# slop T2 ${d.kind}`);
    }
  }
  if (typedParams)
    losses.t1(`${lang}/param-types`, "parameter types dropped (untyped shell)");
  return out.join("\n").trimEnd() + "\n";
}

export const zsh = declPreset("lang/zsh", "Zsh", ["zsh"], SHELL_SEMS.zsh,
  liftZsh, (d, l) => emitShell(d, "zsh", l));
export const nushell = declPreset("lang/nushell", "Nushell", ["nu"],
  SHELL_SEMS.nushell,
  (s, l) => liftBraceShell(s, "nushell", l),
  (d, l) => emitShell(d, "nushell", l));
export const elvish = declPreset("lang/elvish", "Elvish", ["elv"],
  SHELL_SEMS.elvish,
  (s, l) => liftBraceShell(s, "elvish", l),
  (d, l) => emitShell(d, "elvish", l));
export const xonsh = declPreset("lang/xonsh", "xonsh", ["xsh"],
  SHELL_SEMS.xonsh, liftXonsh, (d, l) => emitShell(d, "xonsh", l));

// ================================================================ hardware
// Module = fn decl (params = inputs, body = combinational assignments,
// return = output), interface = struct, like Chisel in hardware.ts.
// Clocking/FSM/rules are native T2 or T1-noted, never invented.
function hdlGuard(d: Decl, lang: string, losses: Losses): string | null {
  return schemaGuard(d, lang, losses,
    (s) => lang === "amaranth" ? `# ${s}` : `// ${s}`, true);
}

// ---- Amaranth (Python-embedded) -------------------------------------------------
function liftAmaranth(src: string, losses: Losses): Decl[] {
  const decls: Decl[] = [];
  const ls = lines(src);
  let i = 0;
  while (i < ls.length) {
    const t = ls[i]!.trim();
    let m: RegExpExecArray | null;
    if ((m = /^(?:from\s+(\S+)\s+import|import\s+(\S+))/.exec(t))) {
      decls.push({ kind: "import", source: m[1] ?? m[2]! });
      i++; continue;
    }
    if ((m = /^class\s+(\w+)\s*\(([^)]*)\)\s*:$/.exec(t))) {
      const name = m[1]!;
      i++;
      const params: Param[] = [];
      const body: Stmt[] = [];
      const known = new Set<string>();
      let sawSync = false;
      while (i < ls.length && (ls[i]!.trim() === "" || /^\s/.test(ls[i]!))) {
        const line = ls[i]!.trim();
        i++;
        if (!line || line.startsWith("#")) continue;
        let mm: RegExpExecArray | null;
        if ((mm = /^def\s+__init__\s*\(([^)]*)\)/.exec(line))) {
          for (const p of mm[1]!.split(",").map((x) => x.trim())
              .filter((x) => x && x !== "self"))
            params.push({ name: p.split(/[:=]/)[0]!.trim() });
          continue;
        }
        if (/^def\s+elaborate\b/.test(line)) continue;
        if (/^def\s+/.test(line)) {
          losses.t2("amaranth/method", `method outside elaborate is native-only: ${line}`);
          continue;
        }
        if ((mm = /^self\.(\w+)\s*=\s*Signal\((\d+)?/.exec(line))) {
          body.push({ kind: "let", name: mm[1]!, mutable: true,
            type: T.named(`Signal${mm[2] ?? "1"}`) });
          known.add(mm[1]!);
          continue;
        }
        if ((mm = /^(\w+)\s*=\s*Signal\((\d+)?/.exec(line))) {
          body.push({ kind: "let", name: mm[1]!, mutable: true,
            type: T.named(`Signal${mm[2] ?? "1"}`) });
          known.add(mm[1]!);
          continue;
        }
        if ((mm = /^m\.d\.(comb|sync)\s*\+=\s*(.+)$/.exec(line))) {
          if (mm[1] === "sync") sawSync = true;
          const assign = /^([\w.]+)\.eq\((.+)\)$/.exec(mm[2]!.trim());
          if (assign) {
            try {
              body.push({ kind: "assign",
                target: { kind: "name",
                  name: assign[1]!.replace(/^self\./, "") },
                op: "=", value: parseShellExpr(assign[2]!
                  .replace(/self\.(\w+)/g, "$1")) });
            } catch {
              losses.t2("amaranth/assign", `assignment outside subset: ${line}`);
              body.push({ kind: "native", source: line, lang: "amaranth" });
            }
          } else {
            losses.t2("amaranth/domain", `domain statement is native-only: ${line}`);
            body.push({ kind: "native", source: line, lang: "amaranth" });
          }
          continue;
        }
        if (/^(m\s*=\s*Module\(\)|return\s+m|super\(\))/.test(line)) continue;
        if (/^(with\s+m\.|m\.submodules|FSM|m\.d\.sync\s*\+=\s*\[\])/.test(line) ||
            /\bFSM\b/.test(line)) {
          losses.t2("amaranth/fsm", `FSM/submodule construct is native-only: ${line}`);
          body.push({ kind: "native", source: line, lang: "amaranth" });
          continue;
        }
        const s = shellStmt(line.replace(/self\.(\w+)/g, "$1"),
          "xonsh", known, losses);
        if (s) body.push(s);
      }
      if (body.some((x) => x.kind === "let"))
        losses.t1("amaranth/interface",
          "Signal declarations lifted as lets; port direction not in IR");
      if (sawSync)
        losses.t1("amaranth/clocking",
          "m.d.sync assignments lifted as plain assignments; clocking not in IR");
      decls.push({ kind: "fn", name, params, body, exported: true });
      continue;
    }
    if (t) {
      losses.t1("amaranth/line", `top-level line dropped: ${t.slice(0, 60)}`);
    }
    i++;
  }
  return decls;
}
function emitAmaranth(decls: Decl[], losses: Losses): string {
  const out: string[] = ["from amaranth import *", ""];
  for (const d of decls) {
    const guard = hdlGuard(d, "amaranth", losses);
    if (guard !== null) { if (guard) out.push(guard); continue; }
    if (d.kind === "import") {
      if (!d.source.startsWith("amaranth"))
        out.push(`import ${d.source}`);
    } else if (d.kind === "struct") {
      out.push(`class ${d.name}(Elaboratable):`);
      out.push("    def __init__(self):");
      for (const f of d.fields)
        out.push(`        self.${f.name} = Signal()`);
      out.push("    def elaborate(self, platform):",
        "        m = Module()", "        return m", "");
      losses.t1("amaranth/interface",
        `struct ${d.name} emitted as a Signal bundle; widths not in IR`);
    } else if (d.kind === "enum") {
      out.push(`# enum ${d.name}: ${d.variants.join(", ")}`);
      losses.t1("amaranth/enum", `enum ${d.name} kept as a comment`);
    } else if (d.kind === "alias") {
      out.push(`# alias ${d.name}`);
      losses.t1("amaranth/alias", `alias ${d.name} kept as a comment`);
    } else if (d.kind === "const")
      out.push(`${d.name} = ${emitExpr(d.value, "amaranth", losses)}`);
    else if (d.kind === "fn") {
      out.push(`class ${d.name}(Elaboratable):`);
      if (d.params.length) {
        out.push(`    def __init__(self, ${d.params.map((p) => p.name).join(", ")}):`);
        for (const p of d.params) out.push(`        self.${p.name} = ${p.name}`);
      }
      out.push("    def elaborate(self, platform):", "        m = Module()");
      for (const s of d.body) {
        if (s.kind === "let")
          out.push(`        ${s.name} = Signal()`);
        else if (s.kind === "assign" && s.target.kind === "name")
          out.push(`        m.d.comb += ${s.target.name}.eq(${emitExpr(s.value, "amaranth", losses)})`);
        else if (s.kind === "return")
          losses.t1("amaranth/return", "return value has no Amaranth module form");
        else if (s.kind === "native" && s.lang === "amaranth")
          out.push(`        ${s.source}`);
        else {
          losses.t2(`amaranth/${s.kind}`,
            `${s.kind} statement has no Amaranth subset form`);
          out.push(`        # slop T2 ${s.kind}`);
        }
      }
      losses.t1("amaranth/combinational",
        `fn ${d.name} emitted as a combinational Elaboratable; clocking not synthesized`);
      out.push("        return m", "");
    }
  }
  return out.join("\n").trimEnd() + "\n";
}
export const amaranth = declPreset("lang/amaranth", "Amaranth HDL",
  ["amaranth"], HDL_SEM, liftAmaranth, emitAmaranth);

// ---- SpinalHDL (Scala-embedded) ---------------------------------------------------
function liftSpinal(src: string, losses: Losses): Decl[] {
  const decls: Decl[] = [];
  const s = src.replace(/\/\/.*$/gm, "");
  for (const m of s.matchAll(/^import\s+([\w.]+)/gm))
    decls.push({ kind: "import", source: m[1]! });
  const classRe = /class\s+(\w+)(?:\s*\(([^)]*)\))?\s+extends\s+Component\s*\{/g;
  let matched = false;
  for (const m of s.matchAll(classRe)) {
    matched = true;
    const name = m[1]!;
    // body by brace balance
    let depth = 1, i = m.index! + m[0].length, body = "";
    while (i < s.length && depth > 0) {
      const c = s[i++]!;
      if (c === "{") depth++;
      if (c === "}") { depth--; if (depth === 0) break; }
      body += c;
    }
    const params: Param[] = [];
    const stmts: Stmt[] = [];
    const ioM = /val\s+io\s*=\s*new\s+Bundle\s*\{([\s\S]*?)\n\s*\}/.exec(body) ??
      /val\s+io\s*=\s*new\s+Bundle\s*\{([\s\S]*?)\}/.exec(body);
    if (ioM) {
      for (const f of ioM[1]!.matchAll(
          /val\s+(\w+)\s*=\s*(in|out)\s+(\w+)(?:\((\d+)\s*bits\))?/g)) {
        const type = T.named(`${f[3]}${f[4] ?? ""}`);
        if (f[2] === "in") params.push({ name: f[1]!, type });
        else stmts.push({ kind: "let", name: f[1]!, mutable: true, type });
      }
    }
    for (const a of body.matchAll(/io\.(\w+)\s*:=\s*([^\n;]+)/g)) {
      try {
        stmts.push({ kind: "assign",
          target: { kind: "name", name: a[1]! }, op: "=",
          value: parseShellExpr(a[2]!.trim().replace(/io\.(\w+)/g, "$1")) });
      } catch {
        losses.t2("spinalhdl/assign", `assignment outside subset: io.${a[1]}`);
        stmts.push({ kind: "native", source: a[0], lang: "spinalhdl" });
      }
    }
    for (const r of body.matchAll(/val\s+(\w+)\s*=\s*Reg\((\w+)(?:\((\d+)\s*bits\))?\)/g)) {
      stmts.unshift({ kind: "let", name: r[1]!, mutable: true,
        type: T.named(`Reg${r[3] ?? ""}`) });
      losses.t1("spinalhdl/register",
        `Reg ${r[1]} lifted as a plain let; clocking not in IR`);
    }
    if (/\bwhen\s*\(|\bswitch\s*\(|ClockDomain|Area\b/.test(body))
      losses.t2("spinalhdl/control",
        "when/switch/clock-domain construct is native-only");
    decls.push({ kind: "fn", name, params, body: stmts, exported: true });
  }
  if (!matched && s.trim())
    losses.t1("spinalhdl/module", "no Component class found; nothing lifted");
  return decls;
}
function emitSpinal(decls: Decl[], losses: Losses): string {
  const out: string[] = ["import spinal.core._", ""];
  for (const d of decls) {
    const guard = hdlGuard(d, "spinalhdl", losses);
    if (guard !== null) { if (guard) out.push(guard); continue; }
    if (d.kind === "import") {
      if (!d.source.startsWith("spinal")) out.push(`import ${d.source}`);
    } else if (d.kind === "struct") {
      out.push(`case class ${d.name}() extends Bundle {`);
      for (const f of d.fields) out.push(`  val ${f.name} = Bool()`);
      out.push("}", "");
      losses.t1("spinalhdl/interface",
        `struct ${d.name} emitted as a Bundle of Bool; widths not in IR`);
    } else if (d.kind === "enum") {
      out.push(`object ${d.name} extends SpinalEnum {`,
        `  val ${d.variants.join(", ")} = newElement()`, "}", "");
    } else if (d.kind === "alias")
      losses.t1("spinalhdl/alias", `alias ${d.name} dropped`);
    else if (d.kind === "const")
      out.push(`val ${d.name} = ${emitExpr(d.value, "spinalhdl", losses)}`);
    else if (d.kind === "fn") {
      const inputs = d.params;
      const outputs = d.body.filter((x) => x.kind === "let");
      out.push(`class ${d.name} extends Component {`);
      out.push("  val io = new Bundle {");
      for (const p of inputs) out.push(`    val ${p.name} = in Bool()`);
      for (const o of outputs)
        out.push(`    val ${(o as { name: string }).name} = out Bool()`);
      out.push("  }");
      for (const st of d.body) {
        if (st.kind === "assign" && st.target.kind === "name")
          out.push(`  io.${st.target.name} := ${emitExpr(st.value, "spinalhdl", losses,
            (n) => inputs.some((p) => p.name === n) ? `io.${n}` : n)}`);
        else if (st.kind === "let") continue;
        else if (st.kind === "return")
          losses.t1("spinalhdl/return", "return value has no Component form");
        else if (st.kind === "native" && st.lang === "spinalhdl")
          out.push(`  ${st.source}`);
        else {
          losses.t2(`spinalhdl/${st.kind}`,
            `${st.kind} statement has no SpinalHDL subset form`);
          out.push(`  // slop T2 ${st.kind}`);
        }
      }
      losses.t1("spinalhdl/combinational",
        `fn ${d.name} emitted as a combinational Component; widths/clocking not in IR`);
      out.push("}", "");
    }
  }
  return out.join("\n").trimEnd() + "\n";
}
export const spinalhdl = declPreset("lang/spinalhdl", "SpinalHDL",
  ["spinalhdl"], HDL_SEM, liftSpinal, emitSpinal);

// ---- Bluespec SystemVerilog ---------------------------------------------------------
function liftBluespec(src: string, losses: Losses): Decl[] {
  const decls: Decl[] = [];
  const s = src.replace(/\/\/.*$/gm, "");
  for (const m of s.matchAll(/^import\s+(\w+)\s*;/gm))
    decls.push({ kind: "import", source: m[1]! });
  // interface X; method T name(args); endinterface
  for (const m of s.matchAll(
      /interface\s+(\w+)\s*;([\s\S]*?)endinterface/g)) {
    const fields: { name: string; type?: Type }[] = [];
    for (const meth of m[2]!.matchAll(
        /method\s+([\w#()]+)\s+(\w+)\s*(?:\(([^)]*)\))?\s*;/g)) {
      fields.push({ name: meth[2]!,
        type: T.named(meth[1]!) });
      losses.t1("bluespec/method",
        `method ${meth[2]} lowered to an interface field; ready/enable not in IR`);
    }
    decls.push({ kind: "struct", name: m[1]!, fields, exported: true });
  }
  for (const m of s.matchAll(
      /typedef\s+enum\s*\{([^}]*)\}\s*(\w+)\s*;/g)) {
    decls.push({ kind: "enum", name: m[2]!,
      variants: m[1]!.split(",").map((x) => x.trim()).filter(Boolean),
      exported: true });
  }
  for (const m of s.matchAll(
      /module\s+(\w+)\s*(?:\(([^)]*)\))?\s*;([\s\S]*?)endmodule/g)) {
    const name = m[1]!;
    const body = m[3]!;
    const params: Param[] = [];
    const stmts: Stmt[] = [];
    for (const r of body.matchAll(
        /Reg#\(([\w#()]+)\)\s+(\w+)\s*<-\s*mkReg\(([^)]*)\)\s*;/g)) {
      stmts.push({ kind: "let", name: r[2]!, mutable: true,
        type: T.named(r[1]!) });
      losses.t1("bluespec/register",
        `register ${r[2]} lifted as a plain let; clocking not in IR`);
    }
    for (const w of body.matchAll(
        /Wire#\(([\w#()]+)\)\s+(\w+)\s*<-\s*mkWire\s*;/g))
      stmts.push({ kind: "let", name: w[2]!, mutable: true,
        type: T.named(w[1]!) });
    for (const rule of body.matchAll(
        /rule\s+(\w+)(?:\s*\(([^)]*)\))?\s*;([\s\S]*?)endrule/g)) {
      losses.t2("bluespec/rule",
        `rule ${rule[1]} is native-only (guarded atomic actions are the semantics)`);
      stmts.push({ kind: "native",
        source: `rule ${rule[1]};${rule[3]}endrule`, lang: "bluespec" });
    }
    for (const meth of body.matchAll(
        /method\s+([\w#()]+)\s+(\w+)\s*(?:\(([^)]*)\))?\s*;([\s\S]*?)endmethod/g)) {
      const retM = /return\s+([^;]+);/.exec(meth[4]!);
      let value: Expr | undefined;
      if (retM) {
        try { value = parseShellExpr(retM[1]!.trim()); }
        catch { value = undefined; }
      }
      stmts.push({ kind: "assign",
        target: { kind: "name", name: meth[2]! }, op: "=",
        value: value ?? { kind: "name", name: meth[2]! } });
      losses.t1("bluespec/method",
        `method ${meth[2]} lowered to an assignment; ready/enable not in IR`);
    }
    decls.push({ kind: "fn", name, params, body: stmts, exported: true });
  }
  if (!decls.length && s.trim())
    losses.t1("bluespec/module", "no interface/module found; nothing lifted");
  return decls;
}
function emitBluespec(decls: Decl[], losses: Losses): string {
  const out: string[] = [];
  for (const d of decls) {
    const guard = hdlGuard(d, "bluespec", losses);
    if (guard !== null) { if (guard) out.push(guard); continue; }
    if (d.kind === "import") out.push(`import ${d.source}::*;`);
    else if (d.kind === "struct") {
      out.push(`interface ${d.name};`);
      for (const f of d.fields)
        out.push(`  method ${f.type?.kind === "named" ? f.type.name : "Bit#(1)"} ${f.name}();`);
      out.push("endinterface", "");
      losses.t1("bluespec/interface",
        `struct ${d.name} emitted as an interface of methods`);
    } else if (d.kind === "enum")
      out.push(`typedef enum { ${d.variants.join(", ")} } ${d.name} deriving (Bits, Eq);`, "");
    else if (d.kind === "alias")
      losses.t1("bluespec/alias", `alias ${d.name} dropped`);
    else if (d.kind === "const")
      out.push(`Integer ${d.name} = ${emitExpr(d.value, "bluespec", losses)};`);
    else if (d.kind === "fn") {
      out.push(`module ${d.name}(Empty);`);
      for (const st of d.body) {
        if (st.kind === "let")
          out.push(`  Reg#(Bit#(32)) ${st.name} <- mkReg(0);`);
        else if (st.kind === "assign" && st.target.kind === "name")
          out.push(`  method Bit#(32) ${st.target.name}();`,
            `    return ${emitExpr(st.value, "bluespec", losses)};`,
            "  endmethod");
        else if (st.kind === "native" && st.lang === "bluespec")
          out.push(st.source);
        else if (st.kind === "return")
          losses.t1("bluespec/return", "return value has no module form");
        else {
          losses.t2(`bluespec/${st.kind}`,
            `${st.kind} statement has no Bluespec subset form`);
          out.push(`  // slop T2 ${st.kind}`);
        }
      }
      losses.t1("bluespec/combinational",
        `fn ${d.name} emitted as a module with methods; rules/clocking not synthesized`);
      out.push("endmodule", "");
    }
  }
  return out.join("\n").trimEnd() + "\n";
}
export const bluespec = declPreset("lang/bluespec", "Bluespec SystemVerilog",
  ["bsv"], HDL_SEM, liftBluespec, emitBluespec);

// ================================================================ proof
// Definitions lift to fn/const/struct/enum; theorems, facts, rules,
// configurations and assertions are native T2.
function proofGuard(d: Decl, lang: string, losses: Losses): string | null {
  return schemaGuard(d, lang, losses, (s) =>
    lang === "tla" ? `\\* ${s}` : lang === "k-framework" ? `// ${s}` : `(* ${s} *)`,
    true);
}
const PROOF_SCALARS: Record<string, Type> = {
  int: T.int, Int: T.int, nat: T.int, Nat: T.int, bool: T.bool,
  Bool: T.bool, string: T.string, String: T.string, real: T.float,
  Real: T.float, unit: T.void, Unit: T.void, Prop: T.bool,
};

// ---- TLA+ -------------------------------------------------------------------------
function liftTla(src: string, losses: Losses): Decl[] {
  const decls: Decl[] = [];
  let s = src.replace(/\(\*[\s\S]*?\*\)/g, "").replace(/\\\*.*$/gm, "");
  const modM = /----\s*MODULE\s+(\w+)\s*----/.exec(s);
  if (modM) s = s.slice(modM.index + modM[0].length);
  s = s.replace(/====+.*$/s, "");
  // split into top-level chunks by blank lines / keywords
  const chunks = s.split(/\n(?=(?:EXTENDS|CONSTANTS?|VARIABLES?|ASSUME|THEOREM|LEMMA|PROPOSITION|COROLLARY|INSTANCE|[A-Za-z_][\w']*(?:\([^)]*\))?\s*==))/);
  for (const chunk of chunks) {
    const t = chunk.trim();
    if (!t) continue;
    let m: RegExpExecArray | null;
    if ((m = /^EXTENDS\s+(.+)$/s.exec(t))) {
      for (const name of m[1]!.split(",").map((x) => x.trim()).filter(Boolean))
        decls.push({ kind: "import", source: name });
      continue;
    }
    if ((m = /^CONSTANTS?\s+(.+)$/s.exec(t))) {
      for (const name of m[1]!.split(",").map((x) => x.trim())
          .filter((x) => /^\w+$/.test(x)))
        decls.push({ kind: "const", name, type: T.any,
          value: { kind: "null" }, exported: true });
      losses.t1("tla/constants", "CONSTANTS lifted as untyped consts");
      continue;
    }
    if ((m = /^VARIABLES?\s+(.+)$/s.exec(t))) {
      for (const name of m[1]!.split(",").map((x) => x.trim())
          .filter((x) => /^\w+$/.test(x)))
        decls.push({ kind: "const", name, type: T.any,
          value: { kind: "null" }, exported: true });
      losses.t1("tla/variables",
        "VARIABLES lifted as consts; state/priming not in IR");
      continue;
    }
    if (/^(THEOREM|LEMMA|PROPOSITION|COROLLARY|ASSUME|AXIOM)\b/.test(t)) {
      decls.push(nativeDecl("tla", "theorem", t,
        "theorem/assumption is proof, native-only", losses));
      continue;
    }
    if (/^INSTANCE\b/.test(t)) {
      decls.push(nativeDecl("tla", "instance", t,
        "module instantiation with substitution is native-only", losses));
      continue;
    }
    if ((m = /^([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?\s*==\s*([\s\S]+)$/.exec(t))) {
      const name = m[1]!;
      const params: Param[] = m[2]
        ? m[2].split(",").map((p) => ({ name: p.trim() })) : [];
      const bodyText = m[3]!.trim();
      if (/'/.test(bodyText) || /\\\[\]|<<?|>>?|\[\]/.test(bodyText) ||
          /\\in\b|\\A\b|\\E\b|CHOOSE/.test(bodyText)) {
        decls.push(nativeDecl("tla", "action", t,
          `definition ${name} uses priming/temporal/quantifier operators, native-only`,
          losses));
        continue;
      }
      const exprText = bodyText
        .replace(/\/\\/g, " && ").replace(/\\\//g, " || ")
        .replace(/~/g, "!").replace(/=>/g, "=>")
        .replace(/\bTRUE\b/g, "true").replace(/\bFALSE\b/g, "false")
        .replace(/(?<![<>=!])=(?!=)/g, "==");
      try {
        const value = parseExpr(exprText.replace(/\n/g, " "));
        if (params.length)
          decls.push({ kind: "fn", name, params, body: [
            { kind: "return", value }], exported: true });
        else
          decls.push({ kind: "const", name, value, exported: true });
      } catch {
        decls.push(nativeDecl("tla", "definition", t,
          `definition ${name} is outside the expression subset`, losses));
      }
      continue;
    }
    losses.t1("tla/chunk", `unrecognised chunk dropped: ${t.slice(0, 60)}`);
  }
  return decls;
}
function emitTla(decls: Decl[], losses: Losses): string {
  const out: string[] = ["---- MODULE Slop ----"];
  const imports = decls.filter((d) => d.kind === "import")
    .map((d) => (d as { source: string }).source);
  if (imports.length) out.push(`EXTENDS ${imports.join(", ")}`);
  out.push("");
  for (const d of decls) {
    const guard = proofGuard(d, "tla", losses);
    if (guard !== null) { if (guard) out.push(guard, ""); continue; }
    if (d.kind === "import") continue;
    if (d.kind === "const")
      out.push(`${d.name} == ${emitExpr(d.value, "tla", losses)
        .replace(/&&/g, "/\\").replace(/\|\|/g, "\\/")
        .replace(/\btrue\b/g, "TRUE").replace(/\bfalse\b/g, "FALSE")
        .replace(/\bnull\b/g, "0")}`, "");
    else if (d.kind === "fn") {
      const ret = d.body.find((x) => x.kind === "return") as
        { value?: Expr } | undefined;
      if (!ret?.value)
        losses.t2("tla/fn-body", `fn ${d.name} has no single return to emit`);
      out.push(`${d.name}(${d.params.map((p) => p.name).join(", ")}) == ${
        ret?.value ? emitExpr(ret.value, "tla", losses)
          .replace(/&&/g, "/\\").replace(/\|\|/g, "\\/") : "TRUE"}`, "");
    } else if (d.kind === "struct") {
      losses.t1("tla/struct", `struct ${d.name} emitted as a record-valued definition`);
      out.push(`${d.name} == [${d.fields.map((f) => `${f.name} |-> 0`).join(", ")}]`, "");
    } else if (d.kind === "enum") {
      losses.t1("tla/enum", `enum ${d.name} emitted as a set definition`);
      out.push(`${d.name} == {${d.variants.map((v) => `"${v}"`).join(", ")}}`, "");
    } else if (d.kind === "alias")
      losses.t1("tla/alias", `alias ${d.name} dropped`);
  }
  out.push("====");
  return out.join("\n") + "\n";
}
export const tla = declPreset("lang/tla", "TLA+", ["tla"], PROOF_SEM,
  liftTla, emitTla);

// ---- Alloy ---------------------------------------------------------------------------
function liftAlloy(src: string, losses: Losses): Decl[] {
  const decls: Decl[] = [];
  const s = src.replace(/\/\/.*$/gm, "").replace(/--.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  let i = 0;
  while (i < s.length) {
    const rest = s.slice(i);
    const wsM = /^\s+/.exec(rest);
    if (wsM) { i += wsM[0].length; continue; }
    let m: RegExpExecArray | null;
    if ((m = /^module\s+([\w/]+)/.exec(rest))) { i += m[0].length; continue; }
    if ((m = /^open\s+([\w/]+)(?:\s+as\s+\w+)?/.exec(rest))) {
      decls.push({ kind: "import", source: m[1]! });
      i += m[0].length; continue;
    }
    if ((m = /^(?:abstract\s+)?(one\s+|lone\s+|some\s+)?sig\s+(\w+)(?:\s+extends\s+\w+)?\s*\{([^}]*)\}/.exec(rest))) {
      const fields: { name: string; type?: Type }[] = [];
      for (const f of m[3]!.split(",").map((x) => x.trim()).filter(Boolean)) {
        const fm = /^(\w+)\s*:\s*(one\s+|lone\s+|some\s+|set\s+)?([\w.]+)/.exec(f);
        if (fm) {
          let type = typeFromName(fm[3]!, PROOF_SCALARS);
          if (fm[2]?.trim() === "lone") type = T.option(type);
          else if (fm[2] && fm[2].trim() !== "one") {
            type = T.array(type);
            losses.t1("alloy/multiplicity",
              `${fm[2].trim()} multiplicity on ${fm[1]} bridged as an array`);
          }
          fields.push({ name: fm[1]!, type });
        }
      }
      if (m[1]) losses.t1("alloy/multiplicity",
        `${m[1].trim()} sig ${m[2]} multiplicity dropped`);
      decls.push({ kind: "struct", name: m[2]!, fields, exported: true });
      i += m[0].length; continue;
    }
    if ((m = /^enum\s+(\w+)\s*\{([^}]*)\}/.exec(rest))) {
      decls.push({ kind: "enum", name: m[1]!,
        variants: m[2]!.split(",").map((x) => x.trim()).filter(Boolean),
        exported: true });
      i += m[0].length; continue;
    }
    if ((m = /^(fun|pred)\s+(\w+)\s*(?:\[([^\]]*)\])?\s*(?::\s*([\w.]+))?\s*\{/.exec(rest))) {
      const kind = m[1]!, name = m[2]!;
      // body by brace balance
      let depth = 1, j = i + m[0].length, body = "";
      while (j < s.length && depth > 0) {
        const c = s[j++]!;
        if (c === "{") depth++;
        if (c === "}") { depth--; if (depth === 0) break; }
        body += c;
      }
      const params: Param[] = (m[3] ?? "").trim()
        ? m[3]!.split(",").map((p) => {
            const pm = /(\w+)\s*:\s*([\w.]+)/.exec(p.trim());
            return pm ? { name: pm[1]!,
              type: typeFromName(pm[2]!, PROOF_SCALARS) }
              : { name: p.trim() };
          })
        : [];
      const ret = kind === "pred" ? T.bool
        : m[4] ? typeFromName(m[4], PROOF_SCALARS) : T.any;
      const exprText = body.trim()
        .replace(/\band\b/g, "&&").replace(/\bor\b/g, "||")
        .replace(/\bnot\b/g, "!").replace(/\n/g, " ")
        .replace(/(?<![<>=!])=(?!=)/g, "==");
      try {
        const value = parseExpr(exprText);
        decls.push({ kind: "fn", name, params, ret,
          body: [{ kind: "return", value }], exported: true });
      } catch {
        decls.push(nativeDecl("alloy", kind, rest.slice(0, j - i),
          `${kind} ${name} body is outside the expression subset (relational operators are native)`,
          losses));
      }
      i = j; continue;
    }
    if ((m = /^(fact|assert|run|check)\b[^{]*(\{[\s\S]*?\})?/.exec(rest))) {
      // capture balanced block if present
      let end = m[0].length;
      if (m[2]) {
        let depth = 0;
        const braceAt = rest.indexOf("{");
        for (let j = braceAt; j < rest.length; j++) {
          if (rest[j] === "{") depth++;
          if (rest[j] === "}") { depth--; if (depth === 0) { end = j + 1; break; } }
        }
      }
      decls.push(nativeDecl("alloy", m[1]!, rest.slice(0, end),
        `${m[1]} is a model constraint/command, native-only`, losses));
      i += end; continue;
    }
    // unknown: skip a line
    const nl = rest.indexOf("\n");
    const line = (nl < 0 ? rest : rest.slice(0, nl)).trim();
    if (line) losses.t1("alloy/decl", `unrecognised declaration dropped: ${line.slice(0, 60)}`);
    i += nl < 0 ? rest.length : nl + 1;
  }
  return decls;
}
function emitAlloy(decls: Decl[], losses: Losses): string {
  const typeName = (t: Type | undefined) => typeToName(t,
    { int: "Int", float: "Int", bool: "Bool", string: "String",
      void: "univ", any: "univ" },
    { array: (s) => `set ${s}`, option: (s) => `lone ${s}`,
      map: (k, v) => `${k} -> ${v}` });
  const out: string[] = ["module slop", ""];
  for (const d of decls) {
    const guard = proofGuard(d, "alloy", losses);
    if (guard !== null) { if (guard) out.push(guard, ""); continue; }
    if (d.kind === "import") out.push(`open ${d.source}`, "");
    else if (d.kind === "struct") {
      out.push(`sig ${d.name} {`);
      out.push(d.fields.map((f) => `  ${f.name}: ${typeName(f.type)}`).join(",\n"));
      out.push("}", "");
    } else if (d.kind === "enum")
      out.push(`enum ${d.name} { ${d.variants.join(", ")} }`, "");
    else if (d.kind === "alias")
      losses.t1("alloy/alias", `alias ${d.name} dropped`);
    else if (d.kind === "const") {
      losses.t1("alloy/const", `const ${d.name} emitted as a one sig`);
      out.push(`one sig ${d.name} {}`, "");
    } else if (d.kind === "fn") {
      const ret = d.body.find((x) => x.kind === "return") as
        { value?: Expr } | undefined;
      if (!ret?.value)
        losses.t2("alloy/fn-body", `fn ${d.name} has no single return to emit`);
      const params = d.params.map((p) =>
        `${p.name}: ${typeName(p.type)}`).join(", ");
      if (d.ret?.kind === "bool")
        out.push(`pred ${d.name}${params ? `[${params}]` : ""} {`,
          `  ${ret?.value ? emitExpr(ret.value, "alloy", losses)
            .replace(/&&/g, " and ").replace(/\|\|/g, " or ") : "true"}`,
          "}", "");
      else
        out.push(`fun ${d.name}${params ? `[${params}]` : ""}: ${typeName(d.ret)} {`,
          `  ${ret?.value ? emitExpr(ret.value, "alloy", losses) : "none"}`,
          "}", "");
    }
  }
  return out.join("\n").trimEnd() + "\n";
}
export const alloy = declPreset("lang/alloy", "Alloy", ["als"], PROOF_SEM,
  liftAlloy, emitAlloy);

// ---- Why3 --------------------------------------------------------------------------------
function liftWhy3(src: string, losses: Losses): Decl[] {
  const decls: Decl[] = [];
  const s = src.replace(/\(\*[\s\S]*?\*\)/g, "");
  // module ... end wrappers: keep inner text, imports from use
  for (const m of s.matchAll(/^\s*use\s+(?:import\s+)?([\w.]+)/gm))
    decls.push({ kind: "import", source: m[1]! });
  const inner = s.replace(/^\s*module\s+\w+\s*$/gm, "")
    .replace(/^\s*end\s*$/gm, "")
    .replace(/^\s*use\s+.*$/gm, "");
  const chunks = inner.split(/\n(?=\s*(?:type|function|let|predicate|lemma|theorem|axiom|val|constant|exception)\b)/);
  for (const chunk of chunks) {
    const t = chunk.trim();
    if (!t) continue;
    let m: RegExpExecArray | null;
    if (/^(lemma|theorem|axiom|goal)\b/.test(t)) {
      decls.push(nativeDecl("why3", "lemma", t,
        "lemma/theorem/axiom is proof, native-only", losses));
      continue;
    }
    if ((m = /^type\s+(\w+)(?:\s+'\w+)*\s*=\s*\{([^}]*)\}/s.exec(t))) {
      const fields = m[2]!.split(";").map((x) => x.trim()).filter(Boolean)
        .map((f) => {
          const fm = /^(?:mutable\s+)?(\w+)\s*:\s*(.+)$/.exec(f);
          return fm ? { name: fm[1]!,
            type: typeFromName(fm[2]!.trim(), PROOF_SCALARS) }
            : { name: f };
        });
      decls.push({ kind: "struct", name: m[1]!, fields, exported: true });
      continue;
    }
    if ((m = /^type\s+(\w+)(?:\s+'\w+)*\s*=\s*([\s\S]+)$/.exec(t))) {
      const rhs = m[2]!.trim();
      if (rhs.includes("|") && !rhs.includes("->")) {
        const variants = rhs.split("|").map((v) =>
          v.trim().split(/\s/)[0]!).filter((v) => /^[A-Z]\w*$/.test(v));
        if (variants.length)
          decls.push({ kind: "enum", name: m[1]!, variants, exported: true });
        else
          decls.push({ kind: "alias", name: m[1]!,
            type: typeFromName(rhs, PROOF_SCALARS) });
      } else {
        decls.push({ kind: "alias", name: m[1]!,
          type: typeFromName(rhs.replace(/\s+/g, " "), PROOF_SCALARS) });
      }
      continue;
    }
    if ((m = /^(function|let|predicate|val)\s+(\w+)\s*((?:\([^)]*\)\s*)*)(?::\s*([\w. ]+?))?\s*(?:=\s*([\s\S]+))?$/.exec(t))) {
      const kind = m[1]!, name = m[2]!;
      const params: Param[] = [...m[3]!.matchAll(/\((\w+)\s*:\s*([\w.]+)\)/g)]
        .map((p) => ({ name: p[1]!,
          type: typeFromName(p[2]!, PROOF_SCALARS) }));
      const ret = kind === "predicate" ? T.bool
        : m[4] ? typeFromName(m[4].trim(), PROOF_SCALARS) : undefined;
      const bodyText = (m[5] ?? "").trim();
      if (/\b(requires|ensures|variant|assert|assume)\b/.test(bodyText) ||
          /\b(requires|ensures)\b/.test(t)) {
        decls.push(nativeDecl("why3", "spec", t,
          `spec clauses on ${name} are proof, native-only`, losses));
        continue;
      }
      if (!bodyText) {
        losses.t1("why3/val", `val ${name} lifted as a bodyless fn`);
        decls.push({ kind: "fn", name, params, ret, body: [], exported: true });
        continue;
      }
      try {
        const value = parseExpr(bodyText.replace(/\n/g, " ")
          .replace(/\bnot\b/g, "!"));
        decls.push({ kind: "fn", name, params, ret,
          body: [{ kind: "return", value }], exported: true });
      } catch {
        decls.push(nativeDecl("why3", "function", t,
          `function ${name} body is outside the expression subset`, losses));
      }
      continue;
    }
    if ((m = /^constant\s+(\w+)\s*:\s*([\w.]+)/.exec(t))) {
      decls.push({ kind: "const", name: m[1]!,
        type: typeFromName(m[2]!, PROOF_SCALARS),
        value: { kind: "null" }, exported: true });
      continue;
    }
    losses.t1("why3/chunk", `unrecognised chunk dropped: ${t.slice(0, 60)}`);
  }
  return decls;
}
function emitWhy3(decls: Decl[], losses: Losses): string {
  const typeName = (t: Type | undefined) => typeToName(t,
    { int: "int", float: "real", bool: "bool", string: "string",
      void: "unit", any: "int" },
    { array: (s) => `list ${s}`, option: (s) => `option ${s}`,
      map: (k, v) => `map ${k} ${v}` });
  const out: string[] = ["module Slop", ""];
  for (const d of decls) {
    const guard = proofGuard(d, "why3", losses);
    if (guard !== null) { if (guard) out.push(guard, ""); continue; }
    if (d.kind === "import") out.push(`  use ${d.source}`);
    else if (d.kind === "struct") {
      out.push(`  type ${d.name} = { ${
        d.fields.map((f) => `${f.name}: ${typeName(f.type)}`).join("; ")} }`, "");
    } else if (d.kind === "enum")
      out.push(`  type ${d.name} = ${d.variants.join(" | ")}`, "");
    else if (d.kind === "alias")
      out.push(`  type ${d.name} = ${typeName(d.type)}`, "");
    else if (d.kind === "const")
      out.push(`  constant ${d.name}: ${typeName(d.type)}`, "");
    else if (d.kind === "fn") {
      const ret = d.body.find((x) => x.kind === "return") as
        { value?: Expr } | undefined;
      const params = d.params.map((p) =>
        `(${p.name}: ${typeName(p.type)})`).join(" ");
      if (d.ret?.kind === "bool" && ret?.value)
        out.push(`  predicate ${d.name} ${params} =`,
          `    ${emitExpr(ret.value, "why3", losses)}`, "");
      else if (ret?.value)
        out.push(`  function ${d.name} ${params}: ${typeName(d.ret)} =`,
          `    ${emitExpr(ret.value, "why3", losses)}`, "");
      else {
        losses.t1("why3/val", `bodyless fn ${d.name} emitted as val`);
        out.push(`  val ${d.name} ${params}: ${typeName(d.ret)}`, "");
      }
    }
  }
  out.push("end");
  return out.join("\n") + "\n";
}
export const why3 = declPreset("lang/why3", "Why3", ["why", "mlw"],
  PROOF_SEM, liftWhy3, emitWhy3);

// ---- K Framework ----------------------------------------------------------------------------
function liftKFramework(src: string, losses: Losses): Decl[] {
  const decls: Decl[] = [];
  const s = src.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
  for (const m of s.matchAll(/module\s+([\w-]+)/g))
    void m;
  for (const m of s.matchAll(/^\s*imports\s+([\w-]+)/gm))
    decls.push({ kind: "import", source: m[1]! });
  // syntax Sort ::= ... [function] etc, one declaration per line-ish chunk
  for (const m of s.matchAll(/syntax\s+(\w+)\s*::=\s*([^\n]+)/g)) {
    const sort = m[1]!;
    const rhs = m[2]!.trim();
    const isFunction = /\[function\]/.test(rhs);
    const alternatives = rhs.replace(/\[[^\]]*\]/g, "").split("|")
      .map((x) => x.trim()).filter(Boolean);
    const literals = alternatives
      .map((a) => /^"([^"]+)"$/.exec(a)?.[1] ??
        (/^[A-Z][\w]*$/.test(a) ? a : null))
      .filter((x): x is string => x !== null);
    if (isFunction) {
      losses.t1("k-framework/function",
        `syntax function ${sort} lifted as a bodyless fn; its rules are native`);
      decls.push({ kind: "fn", name: sort.toLowerCase(), params: [],
        ret: T.named(sort), body: [], exported: true });
    } else if (literals.length === alternatives.length && literals.length > 1) {
      decls.push({ kind: "enum", name: sort,
        variants: literals.map((v) =>
          v.replace(/[^A-Za-z0-9]+(.)/g, (_, c: string) => c.toUpperCase())
           .replace(/^./, (c) => c.toUpperCase())),
        exported: true });
    } else {
      decls.push({ kind: "alias", name: sort, type: T.any });
      losses.t1("k-framework/syntax",
        `syntax ${sort} productions lowered to an opaque alias`);
    }
  }
  for (const m of s.matchAll(/^\s*rule\s+([^\n]+(?:\n(?!\s*(?:rule|syntax|configuration|endmodule|module|imports)\b)[^\n]*)*)/gm)) {
    decls.push(nativeDecl("k-framework", "rule", `rule ${m[1]!.trim()}`,
      "rewrite rule is the semantics, native-only", losses));
  }
  for (const m of s.matchAll(/configuration\s+([\s\S]*?)(?=\n\s*(?:rule|syntax|endmodule)\b|$)/g)) {
    decls.push(nativeDecl("k-framework", "configuration",
      `configuration ${m[1]!.trim()}`,
      "cell configuration is native-only", losses));
  }
  if (!decls.length && s.trim())
    losses.t1("k-framework/module", "no syntax/rule/configuration found");
  return decls;
}
function emitKFramework(decls: Decl[], losses: Losses): string {
  const out: string[] = ["module SLOP", ""];
  for (const d of decls) {
    const guard = proofGuard(d, "k-framework", losses);
    if (guard !== null) { if (guard) out.push(guard, ""); continue; }
    if (d.kind === "import") out.push(`  imports ${d.source}`, "");
    else if (d.kind === "enum")
      out.push(`  syntax ${d.name} ::= ${d.variants.map((v) => `"${v}"`).join(" | ")}`, "");
    else if (d.kind === "alias") {
      out.push(`  syntax ${d.name} ::= Int`, "");
      losses.t1("k-framework/alias", `alias ${d.name} emitted as Int syntax`);
    } else if (d.kind === "struct") {
      losses.t1("k-framework/struct",
        `struct ${d.name} emitted as a syntax sort; fields dropped`);
      out.push(`  syntax ${d.name} ::= "${d.name}"`, "");
    } else if (d.kind === "const") {
      losses.t1("k-framework/const", `const ${d.name} emitted as syntax`);
      out.push(`  syntax ${d.name} ::= "${d.name}"`, "");
    } else if (d.kind === "fn") {
      const sort = d.name.replace(/^./, (c) => c.toUpperCase());
      out.push(`  syntax ${d.ret?.kind === "named" ? d.ret.name : sort} ::= ${sort}(${d.params.map(() => "Int").join(", ")}) [function]`, "");
      if (d.body.length)
        losses.t2("k-framework/fn-body",
          `fn ${d.name} body needs rewrite rules, which are native-only`);
    }
  }
  out.push("endmodule");
  return out.join("\n") + "\n";
}
export const kFramework = declPreset("lang/k-framework", "K Framework",
  ["kframework"], PROOF_SEM, liftKFramework, emitKFramework);

export const formatsPresets = [
  bbcode, creole, textile, wikitext, pod,
  json5, jsonc, jsonLines, ini, properties, csv, tsv, edn,
  avro, jsonSchema, openapi, capnproto,
  dotenv, editorconfig, dockerfile, nginxConfig, systemdUnit,
  makefile, cmake, bazel, just,
  zsh, nushell, elvish, xonsh,
  less, sass, stylus,
  amaranth, spinalhdl, bluespec,
  tla, alloy, why3, kFramework,
];

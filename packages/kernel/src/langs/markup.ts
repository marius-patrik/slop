// Markup / document / data / style presets: Markdown, HTML, LaTeX, Typst,
// reStructuredText, AsciiDoc, Org-mode, XML, CSS, SCSS, JSON, YAML, TOML.
// All lift to one Decl{kind:"doc"} over the shared Doc IR (src/doc-ir.ts)
// and emit from it, so any markup -> any markup is lift+emit.
// Unsupported constructs become raw blocks/inlines: verbatim same-format,
// T2 (refused) cross-format. Nothing is silently dropped: code decls
// emitted to markup bridge as a code listing (T1), document decls emitted
// to code languages refuse via the native marker in docDecls() (T2).
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module} from "../ir";
import type { TplNode } from "../template-ir";
import {canonical} from "../ir";
import {
  blocksToData, dataToBlocks, docDecls, emitToml, emitYaml, isDocMarker,
  normalizeInlines, parseToml, parseYaml, plainText,
  type DocBlock, type DocData, type DocInline, type DocListItem,
} from "../doc-ir";
import { Losses } from "../loss";
import { definePreset, getPreset, type Semantics } from "../preset";

// Identical for every markup preset: markup->markup has no semantics delta,
// and the combination matches no code preset, so document->code always
// reports at least the semantics T1 on top of the marker T2.
const MARKUP_SEMANTICS: Semantics = {
  intOverflow: "bigint", division: "float", truthiness: "strict-bool",
  null: "null", string: "utf8", async: "none", memory: "gc",
};

type Ctx = { losses: Losses; lang: string; footnotes: Map<string, DocBlock> };
const ctx = (lang: string, losses: Losses, blocks: DocBlock[] = []): Ctx => ({
  lang, losses,
  footnotes: new Map(blocks.filter((b) => b.kind === "footnoteDef")
    .map((b) => [(b as Extract<DocBlock, { kind: "footnoteDef" }>).id, b])),
});

// ------------------------------------------------- template -> doc bridge
/** Mini expression printer for template placeholders in documents. */
function tplExprStr(e: Expr): string {
  switch (e.kind) {
    case "int": case "float": case "bool": return String(e.value);
    case "string": return JSON.stringify(e.value);
    case "null": return "null";
    case "name": return e.name;
    case "member": return `${tplExprStr(e.object)}.${e.name}`;
    case "index": return `${tplExprStr(e.object)}[${tplExprStr(e.index)}]`;
    case "call": return `${tplExprStr(e.callee)}(${e.args.map(tplExprStr).join(", ")})`;
    case "binary": return `${tplExprStr(e.left)} ${e.op} ${tplExprStr(e.right)}`;
    case "unary": return `${e.op}${tplExprStr(e.expr)}`;
    case "ternary":
      return `${tplExprStr(e.cond)} ? ${tplExprStr(e.then)} : ${tplExprStr(e.else)}`;
    case "array": return `[${e.items.map(tplExprStr).join(", ")}]`;
    case "map":
      return `{${e.entries.map((en) =>
        `${tplExprStr(en.key)}: ${tplExprStr(en.value)}`).join(", ")}}`;
    case "lambda":
      return `(${e.params.map((x) => x.name).join(", ")}) => ` +
        (Array.isArray(e.body) ? "..." : tplExprStr(e.body));
    case "interp":
      return e.parts.map((x) => typeof x === "string" ? x
        : `\${${tplExprStr(x)}}`).join("");
    case "await": return `await ${tplExprStr(e.expr)}`;
    case "yield": return "yield";
    case "new": return `new ${tplExprStr(e.callee)}(${e.args.map(tplExprStr).join(", ")})`;
    case "native": return e.source;
  }
}

/**
 * Template nodes -> document blocks (cross-kind bridge, T1 reported by
 * caller): literal text keeps its structure (HTML text lifts to blocks,
 * plain text to paragraphs), outputs become visible {{ expr }}
 * placeholders, control constructs become named comments around their
 * body blocks. Content is preserved; it is not executed.
 */
function templateToBlocks(nodes: TplNode[], losses: Losses): DocBlock[] {
  const blocks: DocBlock[] = [];
  let stream = "";
  const flush = () => {
    const text = stream;
    stream = "";
    if (!text.trim()) return;
    if (/<[A-Za-z][^>]*>/.test(text)) {
      const lifted = liftHtmlFragment(text, losses);
      if (lifted && lifted.length) { blocks.push(...lifted); return; }
    }
    // plain-text template stream: Markdown structure (headings/lists)
    // is document structure; {{ }} placeholders survive as text
    blocks.push(...liftMarkdown(text, losses));
  };
  const comment = (text: string) => {
    flush();
    blocks.push({ kind: "comment", text: `slop template: ${text}` });
  };
  const walk = (ns: TplNode[]) => {
    for (const n of ns) {
      switch (n.kind) {
        case "text": stream += n.text; break;
        case "output": {
          const filters = (n.filters ?? []).map((f) =>
            ` | ${f.name}${f.args.length
              ? `(${f.args.map(tplExprStr).join(", ")})` : ""}`).join("");
          stream += `{{ ${tplExprStr(n.expr)}${filters} }}`;
          break;
        }
        case "comment": comment(n.text); break;
        case "raw":
          flush();
          blocks.push({ kind: "raw", lang: n.lang, source: n.source });
          break;
        case "if":
          n.branches.forEach((b, i) => {
            comment(`${i === 0 ? "if" : "elif"} ${tplExprStr(b.cond)}`);
            walk(b.body);
          });
          if (n.else) { comment("else"); walk(n.else); }
          comment("endif");
          break;
        case "for":
          comment(`for ${n.keyName ? `${n.keyName}, ` : ""}${n.name ?? "item"} in ${tplExprStr(n.iter)}`);
          walk(n.body);
          if (n.else) { comment("for-else (empty)"); walk(n.else); }
          comment("endfor");
          break;
        case "while":
          comment(`while ${tplExprStr(n.cond)}`);
          walk(n.body);
          comment("endwhile");
          break;
        case "section":
          comment(`${n.inverted ? "unless" : "section"} ${tplExprStr(n.path)}`);
          walk(n.body);
          comment("endsection");
          break;
        case "set":
          comment(`set ${n.name}${n.expr ? ` = ${tplExprStr(n.expr)}` : ""}`);
          if (n.body) walk(n.body);
          break;
        case "include":
          comment(`include ${JSON.stringify(n.path)}` +
            (n.args && Object.keys(n.args).length
              ? ` with ${Object.entries(n.args).map(([k, v]) =>
                  `${k}=${tplExprStr(v)}`).join(", ")}` : ""));
          break;
        case "extends": comment(`extends ${JSON.stringify(n.path)}`); break;
        case "block":
          comment(`block ${n.name}`);
          walk(n.body);
          comment(`endblock ${n.name}`);
          break;
        case "yield": comment(`yield ${n.name}`); break;
        case "macro":
          comment(`macro ${n.name}(${n.params.map((x) => x.name).join(", ")})`);
          walk(n.body);
          comment(`endmacro ${n.name}`);
          break;
        case "import":
          comment(`import ${JSON.stringify(n.path)}` +
            (n.alias ? ` as ${n.alias}` : "") +
            (n.names?.length
              ? ` (${n.names.map((x) => x.name).join(", ")})` : ""));
          break;
        case "break": case "continue": comment(n.kind); break;
        case "fragment": walk(n.body); break;
      }
    }
  };
  walk(nodes);
  flush();
  return blocks;
}

// ------------------------------------------------------------ module -> blocks
/** Extract doc blocks from a module; bridge/refuse everything else loudly. */
function moduleBlocks(module: Module, lang: string, losses: Losses): DocBlock[] {
  const blocks: DocBlock[] = [];
  const codeDecls: Decl[] = [];
  let codeAt = -1;
  const hasDoc = module.decls.some((d) => d.kind === "doc");
  const hasTemplate = module.decls.some((d) => d.kind === "template");
  for (const d of module.decls) {
    switch (d.kind) {
      case "doc": blocks.push(...d.blocks); break;
      case "template":
        losses.t1("template/doc",
          `template bridged as document in ${lang}: literal structure kept, ` +
          `outputs as {{ }} placeholders, control as named comments (not executed)`);
        blocks.push(...templateToBlocks(d.nodes, losses));
        break;
      case "comment": blocks.push({ kind: "comment", text: d.text }); break;
      case "native":
        if (isDocMarker(d) && hasDoc) break; // our marker, see docDecls()
        if (d.lang === "template" && hasTemplate) break; // template marker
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
      const ts = getPreset("typescript");
      const emitted = ts.emit({ decls: codeDecls });
      listing = { kind: "code", lang: "typescript", text: emitted.code.replace(/\n$/, "") };
    } catch {
      listing = { kind: "code", lang: "slop-ir",
        text: codeDecls.map((d) => canonical(d)).join("\n") };
    }
    blocks.splice(codeAt, 0, listing);
  }
  return blocks;
}

/** Raw block/inline cross-format policy. Returns verbatim text or null (T2). */
function rawVerbatim(lang: string, source: string, target: string, losses: Losses): string | null {
  if (lang === target) return source;
  if (lang === "css" && target === "scss") return source; // CSS is valid SCSS
  if (lang === "html" && target === "markdown") {
    losses.t1("markdown/raw-html", "raw HTML block kept verbatim in Markdown");
    return source;
  }
  losses.t2(`raw/${lang}`, `raw ${lang} construct cannot emit as ${target}: ${source.slice(0, 80)}`);
  return null;
}

// ------------------------------------------------------------ inline scanner
type InlineCfg = {
  lang: string;
  losses: Losses;
  escape?: string;
  strong?: string[]; em?: string[]; strike?: string[]; code?: string[];
  math?: [string, string][];
  /** footnote defs collected while scanning (inline-footnote formats) */
  footnoteDefs?: DocBlock[];
  special?: (src: string, pos: number,
    parse: (s: string) => DocInline[]) => { nodes: DocInline[]; end: number } | null;
  unescapeText?: (s: string) => string;
};

const ALNUM = /[A-Za-z0-9]/;

function parseInlines(src: string, cfg: InlineCfg): DocInline[] {
  const out: DocInline[] = [];
  let buf = "";
  const flush = () => {
    if (buf) out.push({ kind: "text", text: cfg.unescapeText ? cfg.unescapeText(buf) : buf });
    buf = "";
  };
  const parse = (s: string) => parseInlines(s, cfg);
  const delims: { d: string; kind: "strong" | "emphasis" | "strike" | "code" }[] = [
    ...(cfg.code ?? []).map((d) => ({ d, kind: "code" as const })),
    ...(cfg.strong ?? []).map((d) => ({ d, kind: "strong" as const })),
    ...(cfg.strike ?? []).map((d) => ({ d, kind: "strike" as const })),
    ...(cfg.em ?? []).map((d) => ({ d, kind: "emphasis" as const })),
  ].sort((a, b) => b.d.length - a.d.length);

  let i = 0;
  while (i < src.length) {
    if (cfg.special) {
      const hit = cfg.special(src, i, parse);
      if (hit) { flush(); out.push(...hit.nodes); i = hit.end; continue; }
    }
    let matched = false;
    for (const [open, close] of cfg.math ?? []) {
      if (!cfg.escape || !open.startsWith(cfg.escape)) continue;
      if (!src.startsWith(open, i)) continue;
      const end = src.indexOf(close, i + open.length);
      if (end <= i + open.length) continue;
      flush();
      out.push({ kind: "math", tex: src.slice(i + open.length, end).trim() });
      i = end + close.length; matched = true; break;
    }
    if (matched) continue;
    if (cfg.escape && src[i] === cfg.escape && i + 1 < src.length &&
        !ALNUM.test(src[i + 1]!)) {
      buf += src[i + 1]; i += 2; continue;
    }
    for (const [open, close] of cfg.math ?? []) {
      if (!src.startsWith(open, i)) continue;
      if (open === "$" && (src[i + 1] === " " || src[i + 1] === "$")) continue;
      const end = src.indexOf(close, i + open.length);
      if (end <= i + open.length) continue;
      flush();
      out.push({ kind: "math", tex: src.slice(i + open.length, end).trim() });
      i = end + close.length; matched = true; break;
    }
    if (matched) continue;
    for (const { d, kind } of delims) {
      if (!src.startsWith(d, i)) continue;
      const after = src[i + d.length];
      if (after === undefined || /\s/.test(after)) continue;
      // word-boundary: intraword delimiters (a*b, snake_case) are literal
      const prev = i > 0 ? src[i - 1]! : "";
      if (kind !== "code" && prev && ALNUM.test(prev)) continue;
      if (kind === "code" && d === "`" && after === "`") continue;
      // find closer: non-space before it, non-alnum after it (non-code)
      let end = -1;
      for (let j = src.indexOf(d, i + d.length); j >= 0; j = src.indexOf(d, j + 1)) {
        const before = src[j - 1]!;
        const next = src[j + d.length] ?? "";
        if (kind === "code") { if (j > i + d.length) { end = j; break; } continue; }
        if (/\s/.test(before)) continue;
        if (next && ALNUM.test(next)) continue;
        if (j === i + d.length) continue;
        end = j; break;
      }
      if (end < 0) continue;
      flush();
      const inner = src.slice(i + d.length, end);
      if (kind === "code") {
        let t = inner.replace(/\n/g, " ");
        if (t.length > 2 && t.startsWith(" ") && t.endsWith(" ") && t.trim()) t = t.slice(1, -1);
        out.push({ kind: "code", text: t });
      } else {
        out.push({ kind, children: parse(inner) });
      }
      i = end + d.length; matched = true; break;
    }
    if (matched) continue;
    buf += src[i]; i++;
  }
  flush();
  return normalizeInlines(out);
}

/** Balanced [...] starting at src[pos]==='['; returns inner + end index. */
function bracket(src: string, pos: number): { inner: string; end: number } | null {
  if (src[pos] !== "[") return null;
  let depth = 0;
  for (let i = pos; i < src.length; i++) {
    if (src[i] === "\\") { i++; continue; }
    if (src[i] === "[") depth++;
    else if (src[i] === "]") { depth--; if (!depth) return { inner: src.slice(pos + 1, i), end: i + 1 }; }
  }
  return null;
}

/** Balanced {...} starting at src[pos]==='{'. */
function brace(src: string, pos: number): { inner: string; end: number } | null {
  if (src[pos] !== "{") return null;
  let depth = 0;
  for (let i = pos; i < src.length; i++) {
    if (src[i] === "\\") { i++; continue; }
    if (src[i] === "{") depth++;
    else if (src[i] === "}") { depth--; if (!depth) return { inner: src.slice(pos + 1, i), end: i + 1 }; }
  }
  return null;
}

// ------------------------------------------------------------ inline emit
type InlineFmt = {
  text(s: string): string;
  strong(inner: string): string;
  emphasis(inner: string): string;
  strike(inner: string): string;
  code(s: string): string;
  link(href: string, inner: string, title?: string): string;
  image(src: string, alt: string, title?: string): string;
  math(tex: string): string;
  footnoteRef(id: string, c: Ctx): string;
  break: string;
};

function inlineStr(nodes: DocInline[], fmt: InlineFmt, c: Ctx): string {
  return nodes.map((n) => {
    switch (n.kind) {
      case "text": return fmt.text(n.text);
      case "strong": return fmt.strong(inlineStr(n.children, fmt, c));
      case "emphasis": return fmt.emphasis(inlineStr(n.children, fmt, c));
      case "strike": return fmt.strike(inlineStr(n.children, fmt, c));
      case "code": return fmt.code(n.text);
      case "link": return fmt.link(n.href, inlineStr(n.children, fmt, c), n.title);
      case "image": return fmt.image(n.src, n.alt, n.title);
      case "math": return fmt.math(n.tex);
      case "footnoteRef": return fmt.footnoteRef(n.id, c);
      case "break": return fmt.break;
      case "raw": {
        const v = rawVerbatim(n.lang, n.source, c.lang, c.losses);
        return v ?? fmt.text(n.source);
      }
    }
  }).join("");
}

/** Footnote def content as inlines (for inline-footnote formats). */
function footnoteInlines(id: string, c: Ctx): DocInline[] | null {
  const def = c.footnotes.get(id);
  if (!def || def.kind !== "footnoteDef") {
    c.losses.t1(`${c.lang}/footnote`, `footnote [${id}] has no definition; reference kept as text`);
    return null;
  }
  const parts: DocInline[] = [];
  def.blocks.forEach((b, idx) => {
    if (idx) parts.push({ kind: "text", text: " " });
    if (b.kind === "para" || b.kind === "heading") parts.push(...b.children);
    else {
      c.losses.t1(`${c.lang}/footnote`, `footnote [${id}] block content flattened to text`);
      parts.push({ kind: "text", text: blockPlainText(b) });
    }
  });
  return normalizeInlines(parts);
}

function blockPlainText(b: DocBlock): string {
  switch (b.kind) {
    case "heading": case "para": return plainText(b.children);
    case "code": return b.text;
    case "math": return b.tex;
    case "quote": case "footnoteDef": case "element":
      return b.blocks.map(blockPlainText).join("\n");
    case "list": return b.items.map((it) => it.blocks.map(blockPlainText).join("\n")).join("\n");
    case "table": return [...(b.header ?? []), ...b.rows.flat()]
      .map((cell) => plainText(cell)).join(" | ");
    case "data": return JSON.stringify(b.value);
    case "rule": return `${b.selector} { ${b.declarations.map((d) => `${d.prop}: ${d.value};`).join(" ")} }`;
    case "var": return `$${b.name}: ${b.value};`;
    case "comment": case "raw": return b.kind === "comment" ? b.text : b.source;
    case "meta": return Object.entries(b.entries).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join("\n");
    case "hr": return "---";
  }
}

// ------------------------------------------------- cross-category conversions
/** Data value -> prose blocks (table/list/para), T1 reported by caller. */
function dataToProse(value: DocData): DocBlock[] {
  const scalar = (v: DocData) => v === null || typeof v !== "object";
  const cell = (v: DocData): DocInline[] =>
    [{ kind: "text", text: v === null ? "null" : String(v) }];
  if (scalar(value)) return [{ kind: "para", children: cell(value) }];
  if (Array.isArray(value)) {
    if (value.length && value.every((v) => v && typeof v === "object" && !Array.isArray(v))) {
      const keys = [...new Set(value.flatMap((v) => Object.keys(v as object)))];
      if (keys.length && value.every((v) =>
          Object.values(v as object).every(scalar))) {
        return [{ kind: "table",
          header: keys.map((k) => cell(k)),
          rows: value.map((v) => keys.map((k) =>
            cell((v as Record<string, DocData>)[k] ?? null))) }];
      }
    }
    return [{ kind: "list", ordered: false, items: value.map((v) => ({
      blocks: scalar(v)
        ? [{ kind: "para" as const, children: cell(v) }]
        : dataToProse(v),
    })) }];
  }
  const entries = Object.entries(value);
  if (entries.every(([, v]) => scalar(v))) {
    return [{ kind: "table",
      header: [cell("key"), cell("value")],
      rows: entries.map(([k, v]) => [cell(k), cell(v)]) }];
  }
  return [{ kind: "list", ordered: false, items: entries.map(([k, v]) => ({
    blocks: scalar(v)
      ? [{ kind: "para" as const, children: [
          { kind: "strong" as const, children: cell(k) },
          { kind: "text" as const, text: ": " }, ...cell(v)] }]
      : [{ kind: "para" as const, children: [
          { kind: "strong" as const, children: cell(k) }] },
         ...dataToProse(v)],
  })) }];
}

/**
 * Normalise blocks for a prose target: data -> table/list (T1), stylesheet
 * -> code listing (T1, or <style> raw for html), generic element -> its
 * children (T1) except html/xml which render elements faithfully.
 */
function proseBlocks(blocks: DocBlock[], c: Ctx): DocBlock[] {
  const out: DocBlock[] = [];
  let i = 0;
  while (i < blocks.length) {
    const b = blocks[i]!;
    if (b.kind === "data") {
      c.losses.t1(`${c.lang}/data`, `data value rendered as document structure in ${c.lang}`);
      out.push(...dataToProse(b.value)); i++; continue;
    }
    if (b.kind === "rule" || b.kind === "var") {
      const sheet: DocBlock[] = [];
      while (i < blocks.length &&
             (blocks[i]!.kind === "rule" || blocks[i]!.kind === "var")) sheet.push(blocks[i++]!);
      const css = emitStylesheet(sheet, "css", new Losses());
      if (c.lang === "html" || c.lang === "xml") {
        c.losses.t1(`${c.lang}/style`, "stylesheet bridged as <style> element");
        out.push({ kind: "element", tag: "style", attrs: {},
          blocks: [{ kind: "code", lang: "css", text: css.replace(/\n$/, "") }] });
      } else {
        c.losses.t1(`${c.lang}/stylesheet`, `stylesheet bridged as CSS code listing in ${c.lang}`);
        out.push({ kind: "code", lang: "css", text: css.replace(/\n$/, "") });
      }
      continue;
    }
    if (b.kind === "element" && c.lang !== "html" && c.lang !== "xml") {
      if (b.tag === "style") {
        const code = b.blocks.find((x) => x.kind === "code");
        c.losses.t1(`${c.lang}/style`, `<style> bridged as CSS code listing in ${c.lang}`);
        out.push({ kind: "code", lang: "css",
          text: code?.kind === "code" ? code.text : blockPlainText(b) });
      } else {
        c.losses.t1(`${c.lang}/element`,
          `<${b.tag}> element flattened to its content in ${c.lang}` +
          (Object.keys(b.attrs).length ? `; attributes dropped (${Object.keys(b.attrs).join(", ")})` : ""));
        out.push(...proseBlocks(b.blocks, c));
      }
      i++; continue;
    }
    if (b.kind === "quote") { out.push({ ...b, blocks: proseBlocks(b.blocks, c) }); i++; continue; }
    if (b.kind === "list") {
      out.push({ ...b, items: b.items.map((it) => ({ ...it, blocks: proseBlocks(it.blocks, c) })) });
      i++; continue;
    }
    if (b.kind === "footnoteDef") {
      out.push({ ...b, blocks: proseBlocks(b.blocks, c) }); i++; continue;
    }
    out.push(b); i++;
  }
  return out;
}

/** Meta entries not native to a format ride in a comment, T1, and lift back. */
const META_COMMENT = "slop-meta: ";
function metaCommentBlock(entries: Record<string, DocData>): DocBlock {
  return { kind: "comment", text: META_COMMENT + JSON.stringify(entries) };
}
function readMetaComment(text: string): Record<string, DocData> | null {
  const t = text.trim();
  if (!t.startsWith(META_COMMENT)) return null;
  try {
    const v = JSON.parse(t.slice(META_COMMENT.length)) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v))
      return v as Record<string, DocData>;
  } catch { /* fall through */ }
  return null;
}
/** Split meta into native keys (kept) and the rest (comment block + T1). */
function splitMeta(blocks: DocBlock[], nativeKeys: string[], c: Ctx):
    { meta: Record<string, DocData>; blocks: DocBlock[] } {
  const meta: Record<string, DocData> = {};
  const out: DocBlock[] = [];
  for (const b of blocks) {
    if (b.kind !== "meta") { out.push(b); continue; }
    const rest: Record<string, DocData> = {};
    for (const [k, v] of Object.entries(b.entries))
      if (nativeKeys.includes(k.toLowerCase())) meta[k.toLowerCase()] = v;
      else rest[k] = v;
    if (Object.keys(rest).length) {
      c.losses.t1(`${c.lang}/meta`,
        `metadata keys ${Object.keys(rest).join(", ")} have no native ${c.lang} form; kept in a comment`);
      out.push(metaCommentBlock(rest));
    }
  }
  return { meta, blocks: out };
}
const metaString = (meta: Record<string, DocData>, key: string): string | undefined => {
  const v = meta[key];
  if (v === undefined) return undefined;
  return Array.isArray(v)
    ? v.map((x) => x && typeof x === "object" ? JSON.stringify(x) : String(x)).join(", ")
    : v && typeof v === "object" ? JSON.stringify(v) : String(v);
};

// ------------------------------------------------------------------ Markdown
const MD_ESCAPE = /([\\`*_[\]<>~$|])/g;
const mdEscape = (s: string) => s.replace(MD_ESCAPE, "\\$1");

type MdRefs = Map<string, { href: string; title?: string }>;
const mdRefKey = (label: string) =>
  label.trim().replace(/\s+/g, " ").toLowerCase();

function mdInlineCfg(losses: Losses, refs: MdRefs = new Map()): InlineCfg {
  return {
    lang: "markdown", losses, escape: "\\",
    unescapeText: decodeEntities,
    strong: ["**", "__"], em: ["*", "_"], strike: ["~~"], code: ["``", "`"],
    math: [["\\(", "\\)"], ["\\[", "\\]"], ["$$", "$$"], ["$", "$"]],
    special(src, pos, parse) {
      const rest = src.slice(pos);
      let m: RegExpExecArray | null;
      if ((m = /^\*\*\*([\s\S]+?)\*\*\*/.exec(rest)) ||
          (m = /^___([\s\S]+?)___/.exec(rest)))
        return { nodes: [{ kind: "strong", children: [
          { kind: "emphasis", children: parse(m[1]!) }] }],
          end: pos + m[0].length };
      if (rest.startsWith("![")) {
        const b = bracket(src, pos + 1);
        if (b) {
          const after = src.slice(b.end);
          const im = /^\(([^)\s]+)(?:\s+["']([^"']*)["'])?\)/.exec(after);
          if (im) return { nodes: [{ kind: "image",
            src: decodeEntities(im[1]!), alt: decodeEntities(b.inner),
            title: im[2] ? decodeEntities(im[2]) : undefined }],
            end: b.end + im[0].length };
          const rm = /^\[([^\]]*)\]/.exec(after);
          const label = rm ? (rm[1] || b.inner) : b.inner;
          const ref = refs.get(mdRefKey(label));
          if (ref) return { nodes: [{ kind: "image", src: ref.href,
            alt: b.inner, title: ref.title }],
            end: b.end + (rm ? rm[0].length : 0) };
          if (rm) {
            losses.t1("markdown/reference-link",
              `undefined image reference [${label}] kept as literal text`);
            return { nodes: [{ kind: "text",
              text: src.slice(pos, b.end + rm[0].length) }],
              end: b.end + rm[0].length };
          }
        }
      }
      if ((m = /^\[\^([^\]]+)\]/.exec(rest)))
        return { nodes: [{ kind: "footnoteRef", id: m[1]! }], end: pos + m[0].length };
      if (rest.startsWith("[")) {
        const b = bracket(src, pos);
        if (b && src[b.end] === "(") {
          let depth = 0, close = -1;
          for (let j = b.end; j < src.length; j++) {
            if (src[j] === "\\") { j++; continue; }
            if (src[j] === "(") depth++;
            else if (src[j] === ")") { depth--; if (!depth) { close = j; break; } }
          }
          if (close > 0) {
            const inside = src.slice(b.end + 1, close).trim();
            const lm = /^<([^>]+)>(?:\s+["'(]([\s\S]*?)["')])?$/.exec(inside) ??
              /^(\S+)(?:\s+["']([^"']*)["'])?$/.exec(inside);
            if (lm) return { nodes: [{ kind: "link",
              href: decodeEntities(lm[1]!),
              title: lm[2] ? decodeEntities(lm[2]) : undefined,
              children: parse(b.inner) }], end: close + 1 };
          }
        }
        if (b && src[b.end] === "[") {
          const b2 = bracket(src, b.end);
          const label = b2 && b2.inner ? b2.inner : b.inner;
          const ref = refs.get(mdRefKey(label));
          if (ref) return { nodes: [{ kind: "link", href: ref.href,
            title: ref.title, children: parse(b.inner) }],
            end: b2 ? b2.end : b.end };
          losses.t1("markdown/reference-link",
            `undefined reference [${label}] kept as literal text`);
          const end = b2 ? b2.end : b.end;
          return { nodes: [{ kind: "text", text: src.slice(pos, end) }], end };
        }
        if (b) {
          const ref = refs.get(mdRefKey(b.inner));
          if (ref) return { nodes: [{ kind: "link", href: ref.href,
            title: ref.title, children: parse(b.inner) }], end: b.end };
        }
      }
      if ((m = /^<((?:https?|ftp):[^>\s]+|[^>\s]+@[^>\s]+)>/.exec(rest)))
        return { nodes: [{ kind: "link", href: m[1]!.includes("@") && !m[1]!.includes(":")
          ? `mailto:${m[1]}` : m[1]!, children: [{ kind: "text", text: m[1]! }] }],
          end: pos + m[0].length };
      if ((m = /^<(strong|b|em|i|code)>([\s\S]*?)<\/\1>/.exec(rest))) {
        const kind = m[1] === "strong" || m[1] === "b" ? "strong"
          : m[1] === "code" ? "code" : "emphasis";
        return { nodes: [kind === "code"
          ? { kind: "code", text: decodeEntities(m[2]!) }
          : { kind, children: parse(m[2]!) }], end: pos + m[0].length };
      }
      if ((m = /^<br\s*\/?>/.exec(rest)))
        return { nodes: [{ kind: "break" }], end: pos + m[0].length };
      if ((m = /^<\/?[A-Za-z][^>]*>/.exec(rest))) {
        losses.t1("markdown/raw-html", `inline HTML ${m[0]} kept verbatim`);
        return { nodes: [{ kind: "raw", lang: "html", source: m[0] }], end: pos + m[0].length };
      }
      return null;
    },
  };
}
const mdInlines = (s: string, losses: Losses, refs: MdRefs = new Map()) =>
  parseInlines(s, mdInlineCfg(losses, refs));

function splitTableRow(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  const t = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  for (let i = 0; i < t.length; i++) {
    if (t[i] === "\\" && t[i + 1] === "|") { cur += "|"; i++; }
    else if (t[i] === "|") { cells.push(cur.trim()); cur = ""; }
    else if (t[i] === "`") { // keep pipes inside code spans
      const end = t.indexOf("`", i + 1);
      if (end > i) { cur += t.slice(i, end + 1); i = end; } else cur += t[i];
    } else cur += t[i];
  }
  cells.push(cur.trim());
  return cells;
}

function liftMarkdown(src: string, losses: Losses): DocBlock[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const blocks: DocBlock[] = [];
  let i = 0;
  // YAML frontmatter
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((l, idx) => idx > 0 && /^(---|\.\.\.)\s*$/.test(l));
    if (end > 0) {
      const value = parseYaml(lines.slice(1, end).join("\n"), losses);
      if (value && typeof value === "object" && !Array.isArray(value))
        blocks.push({ kind: "meta", entries: value as Record<string, DocData> });
      else losses.t1("markdown/frontmatter", "frontmatter is not a mapping; kept as data");
      if (!(value && typeof value === "object" && !Array.isArray(value)))
        blocks.push({ kind: "data", value });
      i = end + 1;
    }
  }
  const refs: MdRefs = new Map();
  let inFence = false;
  for (const l of lines.slice(i)) {
    if (/^\s{0,3}(```|~~~)/.test(l)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const rm = /^ {0,3}\[([^\]]+)\]:\s*(<[^>]+>|\S+)(?:\s+["'(]([\s\S]*?)["')])?\s*$/
      .exec(l);
    if (rm && !rm[1]!.startsWith("^")) {
      const key = mdRefKey(rm[1]!);
      if (!refs.has(key))
        refs.set(key, { href: rm[2]!.replace(/^<|>$/g, ""), title: rm[3] });
    }
  }
  blocks.push(...mdBlocks(lines.slice(i), losses, refs));
  return blocks;
}

function mdBlocks(lines: string[], losses: Losses, refs: MdRefs = new Map()): DocBlock[] {
  const blocks: DocBlock[] = [];
  let i = 0;
  const isBlank = (l: string) => !l.trim();
  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlank(line)) { i++; continue; }
    let m: RegExpExecArray | null;
    // fenced code
    if ((m = /^(\s{0,3})(```+|~~~+)\s*([^\s`~]*)\s*$/.exec(line))) {
      const fence = m[2]![0]!.repeat(3);
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trimStart().startsWith(fence)) body.push(lines[i++]!);
      i++; // closing fence
      blocks.push({ kind: "code", lang: m[3] || undefined, text: body.join("\n") });
      continue;
    }
    // display math
    if (/^\s*\$\$\s*$/.test(line) || /^\s*\\\[\s*$/.test(line)) {
      const closer = line.includes("$$") ? "$$" : "\\]";
      const body: string[] = [];
      i++;
      while (i < lines.length && lines[i]!.trim() !== closer) body.push(lines[i++]!);
      i++;
      blocks.push({ kind: "math", tex: body.join("\n").trim() });
      continue;
    }
    if ((m = /^\s*\$\$(.+)\$\$\s*$/.exec(line))) {
      blocks.push({ kind: "math", tex: m[1]!.trim() }); i++; continue;
    }
    // ATX heading
    if ((m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line))) {
      let text = m[2]!;
      let attrs: Record<string, string> | undefined;
      const attrM = /\s*\{([^{}]+)\}\s*$/.exec(text);
      if (attrM && /^[#.]|\w+=/.test(attrM[1]!.trim())) {
        attrs = {};
        for (const tok of attrM[1]!.trim().split(/\s+/)) {
          if (tok.startsWith("#") || tok.startsWith(".")) {
            // combined forms: #id.cls1.cls2 / .cls#id
            for (const part of tok.match(/[#.]?[\w-]+/g) ?? []) {
              if (part.startsWith("#")) attrs.id = part.slice(1);
              else if (part.startsWith("."))
                attrs.class = attrs.class
                  ? `${attrs.class} ${part.slice(1)}` : part.slice(1);
            }
          }
          else {
            const kv = /^([\w-]+)=(?:"([^"]*)"|'([^']*)'|(\S+))$/.exec(tok);
            if (kv) attrs[kv[1]!] = kv[2] ?? kv[3] ?? kv[4]!;
          }
        }
        text = text.slice(0, attrM.index).trim();
      }
      blocks.push({ kind: "heading", level: m[1]!.length,
        children: mdInlines(text, losses, refs),
        ...(attrs && Object.keys(attrs).length ? { attrs } : {}) });
      i++; continue;
    }
    // hr
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ kind: "hr" }); i++; continue;
    }
    // footnote def
    if ((m = /^\[\^([^\]]+)\]:\s?(.*)$/.exec(line))) {
      const body = [m[2]!];
      i++;
      while (i < lines.length && (/^ {4}\S/.test(lines[i]!) || isBlank(lines[i]!))) {
        body.push(lines[i]!.replace(/^ {4}/, "")); i++;
      }
      while (body.length && !body[body.length - 1]!.trim()) body.pop();
      blocks.push({ kind: "footnoteDef", id: m[1]!, blocks: mdBlocks(body, losses, refs) });
      continue;
    }
    // link reference def
    if (/^ {0,3}\[[^\]]+\]:\s*\S+/.test(line)) {
      const lm = /^ {0,3}\[([^\]]+)\]:/.exec(line);
      if (!lm || !refs.has(mdRefKey(lm[1]!)))
        losses.t1("markdown/reference-link",
          `link reference definition dropped: ${line.trim()}`);
      i++; continue;
    }
    // HTML comment / block
    if (/^\s*<!--/.test(line)) {
      const body: string[] = [];
      while (i < lines.length) {
        body.push(lines[i]!);
        if (lines[i]!.includes("-->")) { i++; break; }
        i++;
      }
      const text = body.join("\n").replace(/^\s*<!--/, "").replace(/-->\s*$/, "").trim();
      const meta = readMetaComment(text);
      blocks.push(meta ? { kind: "meta", entries: meta } : { kind: "comment", text });
      continue;
    }
    if (/^\s*<\/?[A-Za-z]/.test(line) && !/^\s*<(https?|ftp):/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && !isBlank(lines[i]!)) body.push(lines[i++]!);
      const html = body.join("\n");
      const lifted = liftHtmlFragment(html, losses);
      if (lifted) {
        losses.t1("markdown/raw-html", "HTML block lifted to document blocks");
        blocks.push(...lifted);
      } else blocks.push({ kind: "raw", lang: "html", source: html });
      continue;
    }
    // blockquote
    if (/^\s{0,3}>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && (/^\s{0,3}>/.test(lines[i]!) || !isBlank(lines[i]!))) {
        if (isBlank(lines[i]!) && !(lines[i + 1] && /^\s{0,3}>/.test(lines[i + 1]!))) break;
        body.push(lines[i]!.replace(/^\s{0,3}>\s?/, "")); i++;
      }
      blocks.push({ kind: "quote", blocks: mdBlocks(body, losses, refs) });
      continue;
    }
    // table: header row + separator row
    if (line.includes("|") && i + 1 < lines.length &&
        /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1]!) && lines[i + 1]!.includes("-")) {
      const header = splitTableRow(line).map((c) => mdInlines(c, losses, refs));
      const align = splitTableRow(lines[i + 1]!).map((c) =>
        c.startsWith(":") && c.endsWith(":") ? "center" as const
        : c.endsWith(":") ? "right" as const
        : c.startsWith(":") ? "left" as const : null);
      i += 2;
      const rows: DocInline[][][] = [];
      while (i < lines.length && lines[i]!.includes("|") && !isBlank(lines[i]!)) {
        rows.push(splitTableRow(lines[i]!).map((c) => mdInlines(c, losses, refs)));
        i++;
      }
      const width = header.length;
      while (align.length < width) align.push(null);
      let ragged = align.length > width;
      align.length = width;
      for (const row of rows) {
        if (row.length !== width) ragged = true;
        while (row.length < width) row.push([]);
        row.length = width;
      }
      if (ragged)
        losses.t1("markdown/table-ragged",
          "table rows padded/truncated to header width");
      blocks.push({ kind: "table", header, align, rows });
      continue;
    }
    // list
    if (/^\s*([-*+]|\d{1,9}[.)])\s+/.test(line)) {
      const [list, next] = mdList(lines, i, losses, refs);
      blocks.push(list); i = next; continue;
    }
    // indented code
    if (/^( {4}|\t)/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && (/^( {4}|\t)/.test(lines[i]!) || isBlank(lines[i]!))) {
        body.push(lines[i]!.replace(/^( {4}|\t)/, "")); i++;
      }
      while (body.length && !body[body.length - 1]!.trim()) body.pop();
      blocks.push({ kind: "code", text: body.join("\n") });
      continue;
    }
    // definition list: Term\n: Definition
    if (i + 1 < lines.length && /^:\s+\S/.test(lines[i + 1]!) &&
        !/^\s*([-*+]|\d{1,9}[.)])\s+/.test(line)) {
      const items: DocListItem[] = [];
      while (i < lines.length && lines[i]!.trim() &&
             i + 1 < lines.length && /^:\s+\S/.test(lines[i + 1]!)) {
        const term = lines[i]!.trim();
        i++;
        const defs: DocBlock[] = [{ kind: "para", children: [
          { kind: "strong", children: mdInlines(term, losses, refs) }] }];
        while (i < lines.length && /^:\s+/.test(lines[i]!)) {
          const defLines = [lines[i]!.replace(/^:\s+/, "")];
          i++;
          while (i < lines.length && /^ {2,}\S/.test(lines[i]!)) {
            defLines.push(lines[i]!.trim()); i++;
          }
          defs.push({ kind: "para",
            children: mdParaInlines(defLines, losses, refs) });
        }
        items.push({ blocks: defs });
        while (i < lines.length && isBlank(lines[i]!)) i++;
      }
      losses.t1("markdown/definition-list",
        "definition list bridged as list with strong term");
      blocks.push({ kind: "list", ordered: false, items });
      continue;
    }
    // paragraph (setext heading if next line is === / ---)
    const para: string[] = [line.trim()];
    i++;
    if (i < lines.length && /^\s*(=+|-+)\s*$/.test(lines[i]!) && para.length === 1) {
      blocks.push({ kind: "heading", level: lines[i]!.trim().startsWith("=") ? 1 : 2,
        children: mdInlines(para[0]!, losses, refs) });
      i++; continue;
    }
    while (i < lines.length && !isBlank(lines[i]!) &&
           !/^(#{1,6})\s/.test(lines[i]!) && !/^\s{0,3}>/.test(lines[i]!) &&
           !/^(\s{0,3})(```|~~~)/.test(lines[i]!) &&
           !/^\s*([-*+]|\d{1,9}[.)])\s+/.test(lines[i]!)) {
      para.push(lines[i]!.trimEnd()); i++;
    }
    blocks.push({ kind: "para", children: mdParaInlines(para, losses, refs) });
  }
  return blocks;
}

/** Paragraph lines: hard breaks (trailing \\ or two spaces) become break nodes. */
function mdParaInlines(paraLines: string[], losses: Losses, refs: MdRefs = new Map()): DocInline[] {
  const segments: { text: string; hardBreak: boolean }[] = [];
  let cur = "";
  for (const l of paraLines) {
    const hard = /\\$/.test(l) || / {2}$/.test(l);
    cur += (cur ? " " : "") + l.replace(/\\$/, "").trim();
    if (hard) { segments.push({ text: cur, hardBreak: true }); cur = ""; }
  }
  if (cur) segments.push({ text: cur, hardBreak: false });
  const out: DocInline[] = [];
  segments.forEach((s, idx) => {
    if (idx) out.push({ kind: "break" });
    out.push(...mdInlines(s.text, losses, refs));
  });
  return normalizeInlines(out);
}

function mdList(lines: string[], start: number, losses: Losses, refs: MdRefs = new Map()): [DocBlock, number] {
  const first = /^(\s*)([-*+]|\d{1,9}[.)])\s+/.exec(lines[start]!)!;
  const baseIndent = first[1]!.length;
  const ordered = /\d/.test(first[2]!);
  const startNum = ordered ? parseInt(first[2]!, 10) : undefined;
  const items: DocListItem[] = [];
  let i = start;
  const itemRe = new RegExp(`^ {${baseIndent}}([-*+]|\\d{1,9}[.)])\\s+(.*)$`);
  while (i < lines.length) {
    const m = itemRe.exec(lines[i]!);
    if (!m || /\d/.test(m[1]!) !== ordered) break;
    const contentIndent = baseIndent + m[1]!.length + 1;
    const body = [m[2]!];
    i++;
    while (i < lines.length) {
      const l = lines[i]!;
      if (!l.trim()) {
        // blank: part of item only if followed by indented content
        const next = lines[i + 1];
        if (next && next.trim() && (next.length - next.trimStart().length) > baseIndent &&
            !itemRe.test(next)) { body.push(""); i++; continue; }
        break;
      }
      if (itemRe.test(l)) break;
      const indent = l.length - l.trimStart().length;
      if (indent >= contentIndent) { body.push(l.slice(contentIndent)); i++; continue; }
      if (indent > baseIndent) { body.push(l.slice(baseIndent + 2)); i++; continue; }
      break;
    }
    let checked: boolean | undefined;
    const task = /^\[([ xX])\]\s+(.*)$/.exec(body[0]!);
    if (task) { checked = task[1]!.toLowerCase() === "x"; body[0] = task[2]!; }
    items.push({ blocks: mdBlocks(body, losses, refs), checked });
    // skip blank lines between items
    let j = i;
    while (j < lines.length && !lines[j]!.trim()) j++;
    if (j < lines.length && itemRe.test(lines[j]!) &&
        /\d/.test(itemRe.exec(lines[j]!)![1]!) === ordered) i = j;
    else break;
  }
  return [{ kind: "list", ordered, start: ordered && startNum !== 1 ? startNum : undefined, items }, i];
}

const mdFmt = (c: Ctx): InlineFmt => ({
  text: mdEscape,
  strong: (s) => `**${s}**`,
  emphasis: (s) => `*${s}*`,
  strike: (s) => `~~${s}~~`,
  code: (s) => s.includes("`") ? `\`\` ${s} \`\`` : `\`${s}\``,
  link: (href, inner, title) => `[${inner}](${href}${title ? ` "${title}"` : ""})`,
  image: (src, alt, title) => `![${alt}](${src}${title ? ` "${title}"` : ""})`,
  math: (tex) => `$${tex}$`,
  footnoteRef: (id) => `[^${id}]`,
  break: "\\\n",
});

function emitMarkdown(blocksIn: DocBlock[], losses: Losses): string {
  const c = ctx("markdown", losses, blocksIn);
  const blocks = proseBlocks(blocksIn, c);
  const fmt = mdFmt(c);
  const inl = (n: DocInline[]) => inlineStr(n, fmt, c);
  const render = (bs: DocBlock[]): string[] => bs.map((b) => {
    switch (b.kind) {
      case "meta": {
        const yaml = emitYaml(b.entries as DocData).replace(/\n$/, "");
        return `---\n${yaml}\n---`;
      }
      case "heading": {
        const a = b.attrs;
        const attrStr = a && Object.keys(a).length
          ? ` {${Object.entries(a).map(([k, v]) =>
              k === "id" ? `#${v}`
              : k === "class" ? v.split(/\s+/).map((c) => `.${c}`).join(" ")
              : `${k}="${v}"`).join(" ")}}` : "";
        return `${"#".repeat(Math.min(6, b.level))} ${inl(b.children)}${attrStr}`;
      }
      case "para": {
        const t = inl(b.children);
        return /^(#{1,6}\s|[-+>]\s|\d+[.)]\s)/.test(t) ? "\\" + t : t;
      }
      case "hr": return "---";
      case "code": {
        const fence = b.text.includes("```") ? "````" : "```";
        return `${fence}${b.lang ?? ""}\n${b.text}\n${fence}`;
      }
      case "math": return `$$\n${b.tex}\n$$`;
      case "quote":
        return render(b.blocks).join("\n\n").split("\n")
          .map((l) => l ? `> ${l}` : ">").join("\n");
      case "list": return renderList(b, 0);
      case "table": {
        const cols = Math.max(b.header?.length ?? 0, ...b.rows.map((r) => r.length), 0);
        const row = (cells: DocInline[][]) =>
          `| ${Array.from({ length: cols }, (_, k) =>
            cells[k] ? inl(cells[k]!).replace(/\|/g, "\\|") : "").join(" | ")} |`;
        const sep = `| ${Array.from({ length: cols }, (_, k) => {
          const a = b.align?.[k];
          return a === "center" ? ":---:" : a === "right" ? "---:" : a === "left" ? ":---" : "---";
        }).join(" | ")} |`;
        const head = b.header ?? Array.from({ length: cols }, () => []);
        if (!b.header) losses.t1("markdown/table", "headerless table given an empty header row");
        return [row(head), sep, ...b.rows.map(row)].join("\n");
      }
      case "footnoteDef":
        return `[^${b.id}]: ${render(b.blocks).join("\n\n").replace(/\n/g, "\n    ")}`;
      case "comment": return `<!-- ${b.text} -->`;
      case "raw": return rawVerbatim(b.lang, b.source, "markdown", losses) ??
        `<!-- slop T2 raw ${b.lang}: ${b.source.replace(/-->/g, "-- >")} -->`;
      default: return inl([{ kind: "text", text: blockPlainText(b) }]);
    }
  });
  const renderList = (b: Extract<DocBlock, { kind: "list" }>, depth: number): string =>
    b.items.map((item, idx) => {
      const marker = b.ordered ? `${(b.start ?? 1) + idx}.` : "-";
      const check = item.checked === undefined ? "" : item.checked ? "[x] " : "[ ] ";
      const body = item.blocks.map((x) =>
        x.kind === "list" ? renderList(x, 0) : render([x])[0]!)
        .join(item.blocks.some((x) => x.kind === "list") ? "\n" : "\n\n");
      const indented = body.split("\n").map((l, li) =>
        li === 0 ? l : l ? " ".repeat(marker.length + 1) + l : l).join("\n");
      void depth;
      return `${marker} ${check}${indented}`;
    }).join("\n");
  return render(blocks).join("\n\n") + "\n";
}

// ----------------------------------------------------------------- HTML / XML
type HtmlNode =
  | { tag: string; attrs: Record<string, string>; children: HtmlNode[] }
  | { text: string };
const isEl = (n: HtmlNode): n is Extract<HtmlNode, { tag: string }> => "tag" in n;

const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img",
  "input", "link", "meta", "param", "source", "track", "wbr"]);

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[A-Za-z][A-Za-z0-9]+);/g, (m, e: string) => {
    if (e.startsWith("#x")) return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith("#")) return String.fromCodePoint(parseInt(e.slice(1), 10));
    const named: Record<string, string> = {
      amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0",
      copy: "©", reg: "®", trade: "™", hellip: "…", mdash: "—", ndash: "–",
      lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»",
      deg: "°", plusmn: "±", times: "×", divide: "÷", frac12: "½", sup2: "²",
      sup3: "³", micro: "µ", para: "¶", middot: "·", bull: "•", dagger: "†",
      euro: "€", pound: "£", yen: "¥", cent: "¢", sect: "§", uml: "¨",
      eacute: "é", egrave: "è", agrave: "à", ccedil: "ç", szlig: "ß",
      alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", lambda: "λ",
      mu: "μ", pi: "π", sigma: "σ", omega: "ω", infin: "∞", ne: "≠", le: "≤",
      ge: "≥", approx: "≈", rarr: "→", larr: "←", uarr: "↑", darr: "↓",
      harr: "↔", minus: "−", radic: "√", part: "∂", int: "∫", sum: "∑",
      prod: "∏", empty: "∅", isin: "∈", forall: "∀", exist: "∃", nabla: "∇",
    };
    return named[e] ?? m;
  });
}
const htmlEscape = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const attrEscape = (s: string) => htmlEscape(s).replace(/"/g, "&quot;");

/** Small forgiving tag-tree parser shared by HTML and XML lift. */
function parseTagTree(src: string, losses: Losses, lang: string): HtmlNode[] {
  const root: Extract<HtmlNode, { tag: string }> = { tag: "#root", attrs: {}, children: [] };
  const stack = [root];
  let i = 0;
  const pushText = (t: string) => {
    if (t) stack[stack.length - 1]!.children.push({ text: decodeEntities(t) });
  };
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt < 0) { pushText(src.slice(i)); break; }
    pushText(src.slice(i, lt));
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      const text = src.slice(lt + 4, end < 0 ? src.length : end).trim();
      stack[stack.length - 1]!.children.push(
        { tag: "#comment", attrs: {}, children: [{ text }] });
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    if (src.startsWith("<![CDATA[", lt)) {
      const end = src.indexOf("]]>", lt + 9);
      pushText(src.slice(lt + 9, end < 0 ? src.length : end));
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    const gt = findTagEnd(src, lt);
    if (gt < 0) { pushText(src.slice(lt)); break; }
    const inside = src.slice(lt + 1, gt);
    i = gt + 1;
    if (inside.startsWith("!") || inside.startsWith("?")) continue; // doctype / PI
    const close = /^\/\s*([A-Za-z][\w:.-]*)/.exec(inside);
    if (close) {
      const tag = close[1]!.toLowerCase();
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k]!.tag === tag) { stack.length = k; break; }
      }
      continue;
    }
    const open = /^([A-Za-z][\w:.-]*)/.exec(inside);
    if (!open) { pushText(src.slice(lt, gt + 1)); continue; }
    const tag = open[1]!.toLowerCase();
    const attrs: Record<string, string> = {};
    const attrSrc = inside.slice(open[0].length);
    const attrRe = /([A-Za-z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+)))?/g;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(attrSrc))) {
      if (am[1] === "/") continue;
      attrs[am[1]!.toLowerCase()] = decodeEntities(am[2] ?? am[3] ?? am[4] ?? "");
    }
    const node: Extract<HtmlNode, { tag: string }> = { tag, attrs, children: [] };
    stack[stack.length - 1]!.children.push(node);
    const selfClose = /\/\s*$/.test(inside) || VOID_TAGS.has(tag);
    if (selfClose) continue;
    if (tag === "script" || tag === "style" || tag === "pre" || tag === "textarea") {
      const closeTag = `</${tag}>`;
      const end = src.toLowerCase().indexOf(closeTag, i);
      const body = end < 0 ? src.slice(i) : src.slice(i, end);
      // pre may contain markup; only script/style/textarea are raw text
      if (tag === "pre") {
        node.children = parseTagTree(body, losses, lang);
      } else node.children = [{ text: body }];
      i = end < 0 ? src.length : end + closeTag.length;
      continue;
    }
    // implied closes: <p>..<p>, <li>..<li>, <td>..<td>, <tr>..<tr>
    const top = stack[stack.length - 1]!;
    if ((tag === "p" && top.tag === "p") || (tag === "li" && top.tag === "li") ||
        ((tag === "td" || tag === "th") && (top.tag === "td" || top.tag === "th")) ||
        (tag === "tr" && top.tag === "tr"))
      stack.pop();
    stack.push(node);
  }
  if (stack.length > 1 && lang === "xml")
    losses.t1("xml/unclosed", `unclosed XML elements: ${stack.slice(1).map((n) => n.tag).join(", ")}`);
  return root.children;
}

function findTagEnd(src: string, lt: number): number {
  let inS = false, inD = false;
  for (let i = lt + 1; i < src.length; i++) {
    const c = src[i]!;
    if (inD) { if (c === '"') inD = false; }
    else if (inS) { if (c === "'") inS = false; }
    else if (c === '"') inD = true;
    else if (c === "'") inS = true;
    else if (c === ">") return i;
  }
  return -1;
}

const INLINE_TAGS = new Set(["a", "abbr", "b", "br", "cite", "code", "del", "em",
  "i", "img", "input", "kbd", "mark", "q", "s", "samp", "small", "span", "strike",
  "strong", "sub", "sup", "time", "u", "var", "wbr", "math", "picture", "source"]);
const CONTAINER_TAGS = new Set(["html", "body", "main", "article", "section", "div",
  "header", "footer", "nav", "aside", "figure", "figcaption", "details", "summary",
  "address", "hgroup", "search"]);

function nodeText(n: HtmlNode): string {
  return isEl(n) ? n.children.map(nodeText).join("") : n.text;
}

/** Attributes with no Doc IR form: named T1 drop, never silent. */
function droppedAttrs(
  n: Extract<HtmlNode, { tag: string }>, allowed: string[],
  losses: Losses, lang: string,
) {
  const dropped = Object.keys(n.attrs).filter((k) => !allowed.includes(k));
  if (dropped.length)
    losses.t1(`${lang}/attrs`,
      `<${n.tag}> attributes dropped (${dropped.map((k) => `${k}="${n.attrs[k]}"`).join(", ")})`);
}
function htmlInlines(nodes: HtmlNode[], losses: Losses, lang: string): DocInline[] {
  const out: DocInline[] = [];
  for (const n of nodes) {
    if (!isEl(n)) { out.push({ kind: "text", text: n.text }); continue; }
    const kids = () => htmlInlines(n.children, losses, lang);
    switch (n.tag) {
      case "strong": case "b": out.push({ kind: "strong", children: kids() }); break;
      case "em": case "i": out.push({ kind: "emphasis", children: kids() }); break;
      case "s": case "strike": case "del":
        out.push({ kind: "strike", children: kids() }); break;
      case "code": case "kbd": case "samp":
        out.push({ kind: "code", text: nodeText(n) }); break;
      case "a": {
        droppedAttrs(n, ["href", "title", "class"], losses, lang);
        const href = n.attrs["href"] ?? "";
        const fn = /^#fn-?(.+)$/.exec(href);
        if (fn && n.attrs["class"]?.includes("footnote")) {
          out.push({ kind: "footnoteRef", id: fn[1]! }); break;
        }
        out.push({ kind: "link", href, title: n.attrs["title"] || undefined, children: kids() });
        break;
      }
      case "img":
        droppedAttrs(n, ["src", "alt", "title"], losses, lang);
        out.push({ kind: "image", src: n.attrs["src"] ?? "", alt: n.attrs["alt"] ?? "",
          title: n.attrs["title"] || undefined });
        break;
      case "picture": {
        const img = n.children.find((x) => isEl(x) && x.tag === "img") as
          Extract<HtmlNode, { tag: string }> | undefined;
        const source = n.children.find((x) => isEl(x) && x.tag === "source") as
          Extract<HtmlNode, { tag: string }> | undefined;
        losses.t1(`${lang}/picture`,
          "<picture> responsive sources bridged as single image");
        out.push({ kind: "image",
          src: img?.attrs["src"] ?? source?.attrs["srcset"]?.split(",")[0]?.trim().split(/\s+/)[0] ?? "",
          alt: img?.attrs["alt"] ?? "", title: img?.attrs["title"] || undefined });
        break;
      }
      case "source": break;
      case "br": out.push({ kind: "break" }); break;
      case "math":
        losses.t1(`${lang}/mathml`, "MathML bridged as TeX text");
        out.push({ kind: "math", tex: n.attrs["alttext"] ?? nodeText(n).trim() });
        break;
      case "span": case "small": case "mark": case "abbr": case "cite":
      case "time": case "var": case "q": case "u": case "sub": case "sup": {
        droppedAttrs(n, n.tag === "abbr" ? ["title"] : [], losses, lang);
        const isFootnoteSup = n.tag === "sup" && n.children.some((x) =>
          isEl(x) && x.tag === "a" && x.attrs["class"]?.includes("footnote"));
        if (!isFootnoteSup && n.tag !== "span")
          losses.t1(`${lang}/${n.tag}`,
            `<${n.tag}> flattened to plain text (no document-IR equivalent)`);
        if (n.tag === "abbr" && n.attrs["title"])
          losses.t1(`${lang}/abbr-title`,
            `abbreviation expansion "${n.attrs["title"]}" dropped`);
        if (n.tag === "q") {
          out.push({ kind: "text", text: "\u201c" }, ...kids(),
            { kind: "text", text: "\u201d" });
        } else out.push(...kids());
        break;
      }
      case "input": {
        if (n.attrs["type"] === "checkbox") {
          losses.t1(`${lang}/checkbox`,
            "standalone checkbox bridged as [x]/[ ] text");
          out.push({ kind: "text",
            text: "checked" in n.attrs ? "[x] " : "[ ] " });
        } else {
          losses.t1(`${lang}/input`,
            `<input type="${n.attrs["type"] ?? "text"}"> bridged as bracketed placeholder text`);
          out.push({ kind: "text",
            text: `[input:${n.attrs["name"] ?? n.attrs["type"] ?? "text"}]` });
        }
        break;
      }
      case "#comment": break;
      default:
        losses.t1(`${lang}/element`, `inline <${n.tag}> kept as raw ${lang}`);
        out.push({ kind: "raw", lang, source: serializeNode(n) });
    }
  }
  return normalizeInlines(out);
}

function serializeNode(n: HtmlNode): string {
  if (!isEl(n)) return htmlEscape(n.text);
  const attrs = Object.entries(n.attrs)
    .map(([k, v]) => ` ${k}="${attrEscape(v)}"`).join("");
  if (VOID_TAGS.has(n.tag)) return `<${n.tag}${attrs}>`;
  return `<${n.tag}${attrs}>${n.children.map(serializeNode).join("")}</${n.tag}>`;
}

function htmlBlocks(nodes: HtmlNode[], losses: Losses, lang: string,
    titleAsMeta = lang === "html"): DocBlock[] {
  const blocks: DocBlock[] = [];
  let inlineRun: HtmlNode[] = [];
  const flushInline = () => {
    if (!inlineRun.length) return;
    const inlines = htmlInlines(inlineRun, losses, lang);
    inlineRun = [];
    if (inlines.length) blocks.push({ kind: "para", children: inlines });
  };
  for (const n of nodes) {
    if (!isEl(n)) {
      if (n.text.trim()) inlineRun.push(n);
      continue;
    }
    if (n.tag === "math" && n.attrs["display"] === "block") {
      flushInline();
      losses.t1(`${lang}/mathml`, "MathML bridged as TeX text");
      blocks.push({ kind: "math", tex: n.attrs["alttext"] ?? nodeText(n).trim() });
      continue;
    }
    if (INLINE_TAGS.has(n.tag)) { inlineRun.push(n); continue; }
    flushInline();
    const heading = /^h([1-6])$/.exec(n.tag);
    if (heading) {
      blocks.push({ kind: "heading", level: parseInt(heading[1]!, 10),
        children: htmlInlines(n.children, losses, lang),
        ...(Object.keys(n.attrs).length ? { attrs: n.attrs } : {}) });
      continue;
    }
    switch (n.tag) {
      case "#comment": {
        const text = nodeText(n).trim();
        const meta = readMetaComment(text);
        blocks.push(meta ? { kind: "meta", entries: meta } : { kind: "comment", text });
        break;
      }
      case "head": blocks.push(...htmlBlocks(n.children, losses, lang, titleAsMeta)); break;
      case "title":
        if (titleAsMeta)
          blocks.push({ kind: "meta", entries: { title: nodeText(n).trim() } });
        else
          blocks.push({ kind: "element", tag: "title", attrs: n.attrs,
            blocks: htmlBlocks(n.children, losses, lang, false) });
        break;
      case "meta": {
        const name = n.attrs["name"] ?? n.attrs["property"];
        if (name) blocks.push({ kind: "meta", entries: { [name]: n.attrs["content"] ?? "" } });
        // charset / http-equiv are boilerplate, not document content
        break;
      }
      case "link": case "base":
        losses.t1(`${lang}/link`, `<link ${n.attrs["rel"] ?? ""} ${n.attrs["href"] ?? ""}> dropped`);
        break;
      case "style":
        blocks.push(...liftStylesheet(nodeText(n), "css", losses));
        break;
      case "script":
        blocks.push({ kind: "raw", lang: "html", source: serializeNode(n) });
        break;
      case "p": {
        droppedAttrs(n, [], losses, lang);
        const inlines = htmlInlines(n.children, losses, lang);
        if (inlines.length) blocks.push({ kind: "para", children: inlines });
        break;
      }
      case "hr":
        droppedAttrs(n, [], losses, lang);
        blocks.push({ kind: "hr" }); break;
      case "blockquote":
        droppedAttrs(n, [], losses, lang);
        blocks.push({ kind: "quote", blocks: htmlBlocks(n.children, losses, lang, titleAsMeta) });
        break;
      case "pre": {
        droppedAttrs(n, ["class"], losses, lang);
        const codeEl = n.children.find((x) => isEl(x) && x.tag === "code") as
          Extract<HtmlNode, { tag: string }> | undefined;
        const cls = codeEl?.attrs["class"] ?? n.attrs["class"] ?? "";
        const langM = /language-([\w-]+)/.exec(cls);
        blocks.push({ kind: "code", lang: langM?.[1],
          text: nodeText(codeEl ?? n).replace(/\n$/, "") });
        break;
      }
      case "ul": case "ol": {
        droppedAttrs(n, ["start"], losses, lang);
        const items: DocListItem[] = [];
        for (const li of n.children) {
          if (!isEl(li) || li.tag !== "li") continue;
          droppedAttrs(li, [], losses, lang);
          const checkbox = li.children.find((x) => isEl(x) && x.tag === "input" &&
            x.attrs["type"] === "checkbox") as Extract<HtmlNode, { tag: string }> | undefined;
          items.push({ blocks: htmlBlocks(
              checkbox ? li.children.filter((x) => x !== checkbox) : li.children,
              losses, lang),
            checked: checkbox ? "checked" in checkbox.attrs : undefined });
        }
        const start = n.attrs["start"] ? parseInt(n.attrs["start"], 10) : undefined;
        blocks.push({ kind: "list", ordered: n.tag === "ol",
          start: start && start !== 1 ? start : undefined, items });
        break;
      }
      case "dl": {
        droppedAttrs(n, [], losses, lang);
        losses.t1(`${lang}/dl`, "definition list bridged as bullet list");
        const items: DocListItem[] = [];
        let terms: DocInline[][] = [];
        let seenDef = false;
        for (const child of n.children) {
          if (!isEl(child)) continue;
          if (child.tag === "dt") {
            if (seenDef) { terms = []; seenDef = false; }
            terms.push(htmlInlines(child.children, losses, lang));
          } else if (child.tag === "dd") {
            seenDef = true;
            const termInlines: DocInline[] = [];
            terms.forEach((t, idx) => {
              if (idx) termInlines.push({ kind: "text", text: ", " });
              termInlines.push({ kind: "strong", children: t });
            });
            items.push({ blocks: [{ kind: "para", children: [
              ...(termInlines.length
                ? [...termInlines, { kind: "text" as const, text: ": " }] : []),
              ...htmlInlines(child.children, losses, lang)] }] });
          }
        }
        blocks.push({ kind: "list", ordered: false, items });
        break;
      }
      case "table": {
        droppedAttrs(n, [], losses, lang);
        let header: DocInline[][] | undefined;
        const rows: DocInline[][][] = [];
        const align: ("left" | "center" | "right" | null)[] = [];
        const occupied = new Map<number, Set<number>>();
        let rowIdx = 0;
        const cellInlines = (cell: Extract<HtmlNode, { tag: string }>): DocInline[] => {
          const hasBlocks = cell.children.some((x) => isEl(x) &&
            ["p", "ul", "ol", "div", "blockquote", "pre", "table"].includes(x.tag));
          if (!hasBlocks) return htmlInlines(cell.children, losses, lang);
          losses.t1(`${lang}/table-cell-blocks`,
            "block content in table cell flattened with line breaks");
          const out: DocInline[] = [];
          for (const b of htmlBlocks(cell.children, losses, lang)) {
            if (out.length) out.push({ kind: "break" });
            if (b.kind === "para" || b.kind === "heading") out.push(...b.children);
            else if (b.kind === "list")
              b.items.forEach((item, idx) => {
                if (idx) out.push({ kind: "break" });
                const first = item.blocks[0];
                if (first?.kind === "para") out.push(...first.children);
                else out.push({ kind: "text", text: blockPlainText(
                  { kind: "quote", blocks: item.blocks }) });
              });
            else out.push({ kind: "text", text: blockPlainText(b) });
          }
          return normalizeInlines(out);
        };
        const walkRows = (nodes2: HtmlNode[], inHead: boolean) => {
          for (const r of nodes2) {
            if (!isEl(r)) continue;
            if (r.tag === "thead") walkRows(r.children, true);
            else if (r.tag === "tbody" || r.tag === "tfoot") walkRows(r.children, false);
            else if (r.tag === "caption") {
              blocks.push({ kind: "para", children: htmlInlines(r.children, losses, lang) });
              losses.t1(`${lang}/caption`, "table caption bridged as paragraph before the table");
            } else if (r.tag === "tr") {
              const cells = r.children.filter((x) => isEl(x) && (x.tag === "td" || x.tag === "th")) as
                Extract<HtmlNode, { tag: string }>[];
              const row: DocInline[][] = [];
              let col = 0;
              const taken = occupied.get(rowIdx) ?? new Set<number>();
              for (const cell of cells) {
                droppedAttrs(cell, ["colspan", "rowspan", "align", "style"],
                  losses, lang);
                while (taken.has(col)) { row[col] = []; col++; }
                const colspan = Math.max(1, parseInt(cell.attrs["colspan"] ?? "1", 10) || 1);
                const rowspan = Math.max(1, parseInt(cell.attrs["rowspan"] ?? "1", 10) || 1);
                if (colspan > 1 || rowspan > 1)
                  losses.t1(`${lang}/table-span`,
                    "colspan/rowspan bridged with empty filler cells");
                const a = cell.attrs["align"] ??
                  /text-align:\s*(left|center|right)/.exec(cell.attrs["style"] ?? "")?.[1];
                if (a === "left" || a === "center" || a === "right") align[col] = a;
                else if (align[col] === undefined) align[col] = null;
                row[col] = cellInlines(cell);
                for (let dc = 1; dc < colspan; dc++) row[col + dc] = [];
                for (let dr = 1; dr < rowspan; dr++) {
                  const set = occupied.get(rowIdx + dr) ?? new Set<number>();
                  for (let dc = 0; dc < colspan; dc++) set.add(col + dc);
                  occupied.set(rowIdx + dr, set);
                }
                col += colspan;
              }
              while (taken.has(col)) { row[col] = []; col++; }
              for (let c2 = 0; c2 < row.length; c2++) row[c2] ??= [];
              rowIdx++;
              const isHeader = inHead || cells.every((x) => x.tag === "th");
              if (isHeader && !header && !rows.length) header = row;
              else rows.push(row);
            }
          }
        };
        walkRows(n.children, false);
        blocks.push({ kind: "table", header,
          align: align.some((a) => a) ? align : undefined, rows });
        break;
      }
      case "section": case "div": case "article": case "main": case "body":
      case "html": case "header": case "footer": case "nav": case "aside":
      case "figure": case "figcaption": case "details": case "summary":
      case "address": case "hgroup": {
        // footnote section emitted by us: <section class="footnotes">
        if (n.attrs["class"]?.includes("footnotes")) {
          const fnItems: Extract<HtmlNode, { tag: string }>[] = [];
          for (const child of n.children) {
            if (isEl(child) && (child.tag === "ol" || child.tag === "ul")) {
              for (const li of child.children)
                if (isEl(li) && li.tag === "li") fnItems.push(li);
            } else if (isEl(child)) fnItems.push(child);
          }
          for (const child of fnItems) {
            const idM = /^fn-?(.+)$/.exec(child.attrs["id"] ?? "");
            if (idM && (child.tag === "p" || child.tag === "li")) {
              const kids = child.children.filter((x) =>
                !(isEl(x) && x.tag === "a" &&
                  (x.attrs["class"]?.includes("footnote-backref") ||
                   x.attrs["class"]?.includes("footnote-back"))));
              const innerBlocks = htmlBlocks(kids, losses, lang);
              blocks.push({ kind: "footnoteDef", id: idM[1]!,
                blocks: innerBlocks.length ? innerBlocks
                  : [{ kind: "para",
                      children: htmlInlines(kids, losses, lang) }] });
            }
          }
          break;
        }
        if (n.tag === "figure" || n.tag === "details")
          losses.t1(`${lang}/${n.tag}`,
            `<${n.tag}> flattened to its content blocks`);
        if (n.tag === "summary") {
          blocks.push({ kind: "para", children: [
            { kind: "strong",
              children: htmlInlines(n.children, losses, lang) }] });
          break;
        }
        const inner = htmlBlocks(n.children, losses, lang, titleAsMeta);
        if (Object.keys(n.attrs).length)
          losses.t1(`${lang}/element`,
            `<${n.tag}> wrapper flattened; attributes dropped (${Object.entries(n.attrs).map(([k, v]) => `${k}="${v}"`).join(", ")})`);
        blocks.push(...inner);
        break;
      }
      default: {
        // generic element (XML vocabulary / unknown HTML): preserve structure
        const inner = htmlBlocks(n.children, losses, lang, false);
        blocks.push({ kind: "element", tag: n.tag, attrs: n.attrs, blocks: inner });
      }
    }
  }
  flushInline();
  return blocks;
}

function liftHtmlFragment(html: string, losses: Losses): DocBlock[] | null {
  const nodes = parseTagTree(html, losses, "html");
  const first = nodes.find(isEl);
  if (!first) return null;
  if (INLINE_TAGS.has(first.tag) && !["a", "img"].includes(first.tag)) return null;
  return htmlBlocks(nodes, losses, "html");
}

function liftHtml(src: string, losses: Losses): DocBlock[] {
  return htmlBlocks(parseTagTree(src, losses, "html"), losses, "html");
}

function liftXml(src: string, losses: Losses): DocBlock[] {
  const nodes = parseTagTree(src, losses, "xml");
  const roots = nodes.filter(isEl);
  if (roots.length === 1 && roots[0]!.tag === "document")
    return htmlBlocks(roots[0]!.children, losses, "xml", true);
  if (roots.length === 1) {
    const root = roots[0]!;
    // a lone semantic element is a document; anything else is preserved
    if (CONTAINER_TAGS.has(root.tag) || /^h[1-6]$/.test(root.tag) ||
        ["p", "ul", "ol", "table", "blockquote", "pre", "hr"].includes(root.tag))
      return htmlBlocks(nodes, losses, "xml");
    return [{ kind: "element", tag: root.tag, attrs: root.attrs,
      blocks: htmlBlocks(root.children, losses, "xml", false) }];
  }
  if (!roots.length && src.trim()) {
    losses.t2("xml/parse", "no XML root element found");
    return [{ kind: "raw", lang: "xml", source: src.trim() }];
  }
  losses.t1("xml/multi-root", `${roots.length} root elements; wrapped in <document> on emit`);
  return htmlBlocks(nodes, losses, "xml");
}

const htmlFmt = (c: Ctx, xml: boolean): InlineFmt => ({
  text: htmlEscape,
  strong: (s) => `<strong>${s}</strong>`,
  emphasis: (s) => `<em>${s}</em>`,
  strike: (s) => `<s>${s}</s>`,
  code: (s) => `<code>${htmlEscape(s)}</code>`,
  link: (href, inner, title) =>
    `<a href="${attrEscape(href)}"${title ? ` title="${attrEscape(title)}"` : ""}>${inner}</a>`,
  image: (src, alt, title) =>
    `<img src="${attrEscape(src)}" alt="${attrEscape(alt)}"${title ? ` title="${attrEscape(title)}"` : ""}${xml ? " /" : ""}>`,
  math: (tex) => {
    c.losses.t1(`${c.lang}/math`, "TeX math bridged as <math alttext> in HTML/XML");
    return `<math alttext="${attrEscape(tex)}">${htmlEscape(tex)}</math>`;
  },
  footnoteRef: (id) =>
    `<sup><a href="#fn-${attrEscape(id)}" class="footnote-ref">${htmlEscape(id)}</a></sup>`,
  break: xml ? "<br />" : "<br>",
});

function emitHtmlBlocks(blocks: DocBlock[], c: Ctx, xml: boolean): string[] {
  const fmt = htmlFmt(c, xml);
  const inl = (n: DocInline[]) => inlineStr(n, fmt, c);
  const out: string[] = [];
  const footnoteDefs: Extract<DocBlock, { kind: "footnoteDef" }>[] = [];
  for (const b of blocks) {
    switch (b.kind) {
      case "meta":
        for (const [k, v] of Object.entries(b.entries)) {
          if (k.toLowerCase() === "title" && !xml) continue; // in <head>
          if (k.toLowerCase() === "title" && xml) {
            out.push(`<title>${htmlEscape(String(v))}</title>`); continue;
          }
          out.push(`<meta name="${attrEscape(k)}" content="${attrEscape(
            metaString({ [k]: v }, k) ?? "")}"${xml ? " /" : ""}>`);
        }
        break;
      case "heading": {
        const at = b.attrs ? Object.entries(b.attrs)
          .map(([k, v]) => ` ${k}="${attrEscape(v)}"`).join("") : "";
        out.push(`<h${Math.min(6, b.level)}${at}>${inl(b.children)}</h${Math.min(6, b.level)}>`);
        break;
      }
      case "para": out.push(`<p>${inl(b.children)}</p>`); break;
      case "hr": out.push(xml ? "<hr />" : "<hr>"); break;
      case "code":
        out.push(`<pre><code${b.lang ? ` class="language-${attrEscape(b.lang)}"` : ""}>${htmlEscape(b.text)}\n</code></pre>`);
        break;
      case "math":
        c.losses.t1(`${c.lang}/math`, "display TeX math bridged as <math alttext>");
        out.push(`<math display="block" alttext="${attrEscape(b.tex)}">${htmlEscape(b.tex)}</math>`);
        break;
      case "quote":
        out.push(`<blockquote>\n${emitHtmlBlocks(b.blocks, c, xml).join("\n")}\n</blockquote>`);
        break;
      case "list": {
        const tag = b.ordered ? "ol" : "ul";
        const start = b.ordered && b.start && b.start !== 1 ? ` start="${b.start}"` : "";
        const items = b.items.map((item) => {
          const check = item.checked === undefined ? ""
            : `<input type="checkbox"${item.checked ? " checked" : ""} disabled${xml ? " /" : ""}> `;
          const inner = item.blocks.map((x) =>
            x.kind === "para" ? inl(x.children)
            : emitHtmlBlocks([x], c, xml).join("\n")).join("\n");
          return `<li>${check}${inner}</li>`;
        });
        out.push(`<${tag}${start}>\n${items.join("\n")}\n</${tag}>`);
        break;
      }
      case "table": {
        const cell = (tag: string, cells: DocInline[][], ) => cells.map((x, idx) => {
          const a = b.align?.[idx];
          return `<${tag}${a ? ` align="${a}"` : ""}>${inl(x)}</${tag}>`;
        }).join("");
        const parts = ["<table>"];
        if (b.header) parts.push(`<thead><tr>${cell("th", b.header)}</tr></thead>`);
        parts.push("<tbody>",
          ...b.rows.map((r) => `<tr>${cell("td", r)}</tr>`), "</tbody>", "</table>");
        out.push(parts.join("\n"));
        break;
      }
      case "footnoteDef": footnoteDefs.push(b); break;
      case "comment": out.push(`<!-- ${b.text.replace(/-->/g, "-- >")} -->`); break;
      case "element": {
        if (b.tag === "style") {
          const code = b.blocks.find((x) => x.kind === "code");
          out.push(`<style>\n${code?.kind === "code" ? code.text : blockPlainText(b)}\n</style>`);
          break;
        }
        const attrs = Object.entries(b.attrs)
          .map(([k, v]) => ` ${k}="${attrEscape(v)}"`).join("");
        const inner = emitHtmlBlocks(b.blocks, c, xml).join("\n");
        out.push(inner
          ? `<${b.tag}${attrs}>\n${inner}\n</${b.tag}>`
          : xml ? `<${b.tag}${attrs} />` : `<${b.tag}${attrs}></${b.tag}>`);
        break;
      }
      case "raw": {
        const v = rawVerbatim(b.lang, b.source, c.lang, c.losses);
        out.push(v ?? `<!-- slop T2 raw ${b.lang}: ${b.source.replace(/-->/g, "-- >")} -->`);
        break;
      }
      default:
        out.push(`<p>${htmlEscape(blockPlainText(b))}</p>`);
    }
  }
  if (footnoteDefs.length) {
    for (const d of footnoteDefs)
      if (d.blocks.length !== 1 || d.blocks[0]!.kind !== "para")
        c.losses.t1(`${c.lang}/footnote`,
          `footnote [${d.id}] block content flattened in ${c.lang}`);
    const defs = footnoteDefs.map((d) =>
      `<p id="fn-${attrEscape(d.id)}">${d.blocks.map((x) =>
        x.kind === "para" ? inl(x.children) : emitHtmlBlocks([x], c, xml).join("\n")).join("\n")} ` +
      `<a href="#fnref-${attrEscape(d.id)}" class="footnote-backref">↩</a></p>`);
    out.push(`<section class="footnotes">\n${defs.join("\n")}\n</section>`);
  }
  return out;
}

function emitHtml(blocksIn: DocBlock[], losses: Losses): string {
  const c = ctx("html", losses, blocksIn);
  const blocks = proseBlocks(blocksIn, c);
  const titleBlock = blocks.find((b) => b.kind === "meta" &&
    Object.keys(b.entries).some((k) => k.toLowerCase() === "title"));
  const title = titleBlock?.kind === "meta"
    ? metaString(Object.fromEntries(Object.entries(titleBlock.entries)
        .map(([k, v]) => [k.toLowerCase(), v])), "title") : undefined;
  const body = emitHtmlBlocks(blocks, c, false).join("\n");
  return `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n` +
    (title ? `<title>${htmlEscape(title)}</title>\n` : "") +
    `</head>\n<body>\n${body}\n</body>\n</html>\n`;
}

/** Document blocks as an HTML fragment (doc -> template bridge in
 * src/langs/templates.ts). Metadata rides in a slop-meta comment. */
export function docBlocksToHtmlFragment(
  blocksIn: DocBlock[], losses: Losses,
): string {
  const c = ctx("html", losses, blocksIn);
  const blocks = proseBlocks(blocksIn, c).map((b) =>
    b.kind === "meta" ? metaCommentBlock(b.entries) : b);
  return emitHtmlBlocks(blocks, c, false).join("\n");
}

function emitXml(blocksIn: DocBlock[], losses: Losses): string {
  const c = ctx("xml", losses, blocksIn);
  const blocks = proseBlocks(blocksIn, c);
  // a lone preserved element stays the root; anything else gets <document>
  if (blocks.length === 1 && blocks[0]!.kind === "element" &&
      blocks[0]!.tag !== "style") {
    return `<?xml version="1.0" encoding="UTF-8"?>\n` +
      emitHtmlBlocks(blocks, c, true).join("\n") + "\n";
  }
  const inner = emitHtmlBlocks(blocks, c, true).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<document>\n${inner}\n</document>\n`;
}

// --------------------------------------------------------------------- LaTeX
const LATEX_ESCAPES: Record<string, string> = {
  "\\": "\\textbackslash{}", "{": "\\{", "}": "\\}", "$": "\\$", "&": "\\&",
  "#": "\\#", "^": "\\textasciicircum{}", "_": "\\_", "~": "\\textasciitilde{}",
  "%": "\\%", "<": "\\textless{}", ">": "\\textgreater{}",
};
const latexEscape = (s: string) => s.replace(/[\\{}$&#^_~%<>]/g, (ch) => LATEX_ESCAPES[ch]!);

function latexInlineCfg(losses: Losses, footnoteDefs: DocBlock[]): InlineCfg {
  let fnCount = 0;
  return {
    lang: "latex", losses, escape: "\\",
    math: [["\\[", "\\]"], ["\\(", "\\)"], ["$$", "$$"], ["$", "$"]],
    footnoteDefs,
    unescapeText: (s) => s
      .replace(/---/g, "—").replace(/--/g, "–")
      .replace(/``/g, "“").replace(/''/g, "”")
      .replace(/~/g, "\u00a0"),
    special(src, pos, parse) {
      const rest = src.slice(pos);
      let m: RegExpExecArray | null;
      if ((m = /^\\\\(\[[^\]]*\])?/.exec(rest)))
        return { nodes: [{ kind: "break" }], end: pos + m[0].length };
      if ((m = /^\\(textbf|textit|emph|texttt|textsc|underline|text|sout|st)(?![a-zA-Z])\s*/.exec(rest))) {
        const b = brace(src, pos + m[0].length);
        if (!b) return null;
        const cmd = m[1]!;
        if (cmd === "textsc" || cmd === "underline")
          losses.t1(`latex/${cmd}`, `\\${cmd} bridged as emphasis`);
        const node: DocInline = cmd === "textbf" ? { kind: "strong", children: parse(b.inner) }
          : cmd === "texttt" ? { kind: "code", text: latexUnescape(b.inner) }
          : cmd === "sout" || cmd === "st" ? { kind: "strike", children: parse(b.inner) }
          : cmd === "text" ? { kind: "text", text: latexUnescape(b.inner) }
          : { kind: "emphasis", children: parse(b.inner) };
        return { nodes: [node], end: b.end };
      }
      if ((m = /^\\href(?![a-zA-Z])\s*/.exec(rest))) {
        const url = brace(src, pos + m[0].length);
        if (!url) return null;
        const label = brace(src, url.end);
        if (!label) return null;
        return { nodes: [{ kind: "link", href: latexUnescape(url.inner),
          children: parse(label.inner) }], end: label.end };
      }
      if ((m = /^\\url(?![a-zA-Z])\s*/.exec(rest))) {
        const url = brace(src, pos + m[0].length);
        if (!url) return null;
        const href = latexUnescape(url.inner);
        return { nodes: [{ kind: "link", href, children: [{ kind: "text", text: href }] }],
          end: url.end };
      }
      if ((m = /^\\includegraphics(\[[^\]]*\])?\s*/.exec(rest))) {
        const file = brace(src, pos + m[0].length);
        if (!file) return null;
        if (m[1]) losses.t1("latex/includegraphics", `image options ${m[1]} dropped`);
        return { nodes: [{ kind: "image", src: latexUnescape(file.inner), alt: "" }],
          end: file.end };
      }
      if ((m = /^\\verb\*?(.)/.exec(rest))) {
        const delim = m[1]!;
        const end = rest.indexOf(delim, m[0].length);
        if (end > 0)
          return { nodes: [{ kind: "code",
            text: rest.slice(m[0].length, end) }], end: pos + end + 1 };
      }
      if ((m = /^\\label(?![a-zA-Z])\s*/.exec(rest))) {
        const b = brace(src, pos + m[0].length);
        if (b) {
          losses.t1("latex/label",
            `\\label{${b.inner}} anchor dropped (no document-IR equivalent)`);
          return { nodes: [], end: b.end };
        }
      }
      if ((m = /^\\(eqref|pageref|autoref|cref|Cref|ref)(?![a-zA-Z])\s*/.exec(rest))) {
        const b = brace(src, pos + m[0].length);
        if (b) {
          losses.t1(`latex/${m[1]}`,
            `\\${m[1]}{${b.inner}} bridged as link to #${b.inner}`);
          return { nodes: [{ kind: "link", href: `#${b.inner}`,
            children: [{ kind: "text", text: b.inner }] }], end: b.end };
        }
      }
      if ((m = /^\\(parencite|textcite|autocite|footcite|citep|citet|cite|nocite)(?![a-zA-Z])(\[[^\]]*\]){0,2}\s*/.exec(rest))) {
        const b = brace(src, pos + m[0].length);
        if (b) {
          losses.t1(`latex/${m[1]}`,
            `\\${m[1]}{${b.inner}} bridged as pandoc-style citation [@${b.inner}]`);
          return { nodes: [{ kind: "text",
            text: `[@${b.inner.split(",").map((k) => k.trim()).join("; @")}]` }],
            end: b.end };
        }
      }
      if ((m = /^\\(usepackage|RequirePackage|documentclass)(\[[^\]]*\])?\s*/.exec(rest))) {
        const b = brace(src, pos + m[0].length);
        if (b) {
          losses.t1(`latex/${m[1]}`,
            `\\${m[1]}{${b.inner}} is preamble; dropped`);
          return { nodes: [], end: b.end };
        }
      }
      if ((m = /^\\caption(?![a-zA-Z])(\[[^\]]*\])?\s*/.exec(rest))) {
        const b = brace(src, pos + m[0].length);
        if (b) return { nodes: parse(b.inner), end: b.end };
      }
      if ((m = /^\\(textcolor|colorbox|fcolorbox)(?![a-zA-Z])\s*/.exec(rest))) {
        let cur = pos + m[0].length;
        let b = brace(src, cur);
        while (b && src[b.end] === "{") { cur = b.end; b = brace(src, cur); }
        if (b) {
          losses.t1(`latex/${m[1]}`, `\\${m[1]} colour dropped`);
          return { nodes: parse(b.inner), end: b.end };
        }
      }
      if ((m = /^\\(textsuperscript|textsubscript|fbox|mbox|enquote)(?![a-zA-Z])\s*/.exec(rest))) {
        const b = brace(src, pos + m[0].length);
        if (b) {
          if (m[1] === "textsuperscript" || m[1] === "textsubscript")
            losses.t1(`latex/${m[1]}`,
              `\\${m[1]} flattened to plain text`);
          const inner = parse(b.inner);
          return { nodes: m[1] === "enquote"
            ? [{ kind: "text", text: "\u201c" }, ...inner,
               { kind: "text", text: "\u201d" }]
            : inner, end: b.end };
        }
      }
      if ((m = /^\\footnote(?![a-zA-Z])\s*/.exec(rest))) {
        const b = brace(src, pos + m[0].length);
        if (!b) return null;
        const id = `fn${++fnCount}`;
        footnoteDefs.push({ kind: "footnoteDef", id,
          blocks: [{ kind: "para", children: parse(b.inner) }] });
        return { nodes: [{ kind: "footnoteRef", id }], end: b.end };
      }
      if ((m = /^\\(textbackslash|textasciitilde|textasciicircum|textless|textgreater|ldots|dots|LaTeX|TeX|copyright|S|P|dag|ddag|pounds|euro)\b(\{\})?/.exec(rest))) {
        const sym: Record<string, string> = {
          textbackslash: "\\", textasciitilde: "~", textasciicircum: "^",
          textless: "<", textgreater: ">", ldots: "…", dots: "…",
          LaTeX: "LaTeX", TeX: "TeX", copyright: "©", S: "§", P: "¶",
          dag: "†", ddag: "‡", pounds: "£", euro: "€",
        };
        return { nodes: [{ kind: "text", text: sym[m[1]!] ?? m[1]! }], end: pos + m[0].length };
      }
      if ((m = /^\\([a-zA-Z]+)\*?(\[[^\]]*\])?/.exec(rest))) {
        // known no-op / spacing commands
        if (["noindent", "centering", "small", "large", "Large", "huge", "normalsize",
             "footnotesize", "scriptsize", "tiny", "bfseries", "itshape", "em",
             "bf", "it", "rm", "tt", "sc", "sl", "sf", "md", "up", "normalfont",
             "raggedright", "raggedleft", "justifying", "color",
             "maketitle", "tableofcontents", "newpage", "clearpage", "pagebreak",
             "hline", "toprule", "midrule", "bottomrule", "centering"].includes(m[1]!)) {
          if (m[1] === "color") {
            const cb = brace(src, pos + m[0].length);
            losses.t1("latex/color", "\\color declaration dropped");
            return { nodes: [], end: cb ? cb.end : pos + m[0].length };
          }
          if (!["hline", "toprule", "midrule", "bottomrule"].includes(m[1]!))
            losses.t1(`latex/${m[1]}`, `\\${m[1]} is presentation; dropped`);
          return { nodes: [], end: pos + m[0].length };
        }
        const b = brace(src, pos + m[0].length);
        const source = src.slice(pos, b ? b.end : pos + m[0].length);
        return { nodes: [{ kind: "raw", lang: "latex", source }],
          end: pos + source.length };
      }
      return null;
    },
  };
}
function latexUnescape(s: string): string {
  return s.replace(/\\([\\{}$&#^_%~])/g, "$1")
    .replace(/\\textbackslash\{\}/g, "\\")
    .replace(/\\textasciitilde\{\}/g, "~")
    .replace(/\\textasciicircum\{\}/g, "^");
}
const latexInlines = (s: string, losses: Losses, defs: DocBlock[] = []) =>
  parseInlines(s, latexInlineCfg(losses, defs));

const LATEX_SECTIONS: Record<string, number> = {
  part: 1, chapter: 1, section: 1, subsection: 2, subsubsection: 3,
  paragraph: 4, subparagraph: 5,
};

/**
 * Expand same-file \\newcommand/\\renewcommand/\\providecommand definitions
 * (simple #1..#9 substitution, iterated for nested macros). Definitions
 * are removed; expansion is T1 because macro semantics (catcodes,
 * optional-arg defaults beyond a literal default) are not modelled.
 * Optional argument with default: [n][default] is supported.
 */
function expandLatexMacros(src: string, losses: Losses): string {
  type Macro = { name: string; nargs: number; def?: string; body: string };
  const macros = new Map<string, Macro>();
  let out = "";
  let i = 0;
  const defRe = /\\(newcommand|renewcommand|providecommand)\*?\s*/y;
  while (i < src.length) {
    defRe.lastIndex = i;
    const m = defRe.exec(src);
    if (!m) { out += src[i]; i++; continue; }
    let cur = i + m[0].length;
    let name: string | null = null;
    const nameBrace = brace(src, cur);
    if (nameBrace) {
      const nm = /^\\([a-zA-Z@]+)$/.exec(nameBrace.inner.trim());
      if (nm) { name = nm[1]!; cur = nameBrace.end; }
    } else {
      const nm = /^\\([a-zA-Z@]+)/.exec(src.slice(cur));
      if (nm) { name = nm[1]!; cur += nm[0].length; }
    }
    if (!name) { out += src[i]; i++; continue; }
    let nargs = 0, def: string | undefined;
    const nargsM = /^\s*\[(\d+)\]/.exec(src.slice(cur));
    if (nargsM) {
      nargs = parseInt(nargsM[1]!, 10);
      cur += nargsM[0].length;
      const defM = /^\s*\[([^\]]*)\]/.exec(src.slice(cur));
      if (defM) { def = defM[1]!; cur += defM[0].length; }
    }
    while (cur < src.length && /\s/.test(src[cur]!)) cur++;
    const bodyBrace = brace(src, cur);
    if (!bodyBrace) { out += src[i]; i++; continue; }
    if (m[1] !== "providecommand" || !macros.has(name))
      macros.set(name, { name, nargs, def, body: bodyBrace.inner });
    i = bodyBrace.end;
  }
  if (!macros.size) return src;
  losses.t1("latex/newcommand",
    `expanded ${macros.size} same-file macro(s): ${[...macros.keys()].map((n) => "\\" + n).join(", ")}`);
  let text = out;
  for (let round = 0; round < 8; round++) {
    let changed = false;
    let next = "";
    let j = 0;
    while (j < text.length) {
      const um = /^\\([a-zA-Z@]+)/.exec(text.slice(j));
      const macro = um ? macros.get(um[1]!) : undefined;
      if (!um || !macro) { next += text[j]; j++; continue; }
      let cur = j + um[0].length;
      const args: string[] = [];
      let ok = true;
      for (let a = 0; a < macro.nargs; a++) {
        while (cur < text.length && /[ \t]/.test(text[cur]!)) cur++;
        if (a === 0 && macro.def !== undefined && text[cur] === "[") {
          const close = text.indexOf("]", cur);
          if (close < 0) { ok = false; break; }
          args.push(text.slice(cur + 1, close));
          cur = close + 1;
          continue;
        }
        if (a === 0 && macro.def !== undefined && text[cur] !== "{") {
          args.push(macro.def);
          continue;
        }
        const b = brace(text, cur);
        if (b) { args.push(b.inner); cur = b.end; }
        else if (cur < text.length) { args.push(text[cur]!); cur++; }
        else { ok = false; break; }
      }
      if (!ok) { next += text[j]; j++; continue; }
      // gobble one following space for zero-arg macros (TeX rule)
      if (macro.nargs === 0 && text[cur] === " ") cur++;
      next += macro.body.replace(/#([1-9])/g,
        (_w, d: string) => args[parseInt(d, 10) - 1] ?? "");
      j = cur;
      changed = true;
    }
    text = next;
    if (!changed) break;
  }
  return text;
}

function liftLatex(src: string, losses: Losses): DocBlock[] {
  const footnoteDefs: DocBlock[] = [];
  const blocks: DocBlock[] = [];
  let body = expandLatexMacros(src.replace(/\r\n?/g, "\n"), losses);
  // preamble: title/author/date -> meta; other custom commands -> raw
  const docBegin = body.indexOf("\\begin{document}");
  if (docBegin >= 0) {
    const preamble = body.slice(0, docBegin);
    body = body.slice(docBegin + "\\begin{document}".length);
    const docEnd = body.lastIndexOf("\\end{document}");
    if (docEnd >= 0) body = body.slice(0, docEnd);
    const meta: Record<string, DocData> = {};
    for (const cmd of ["title", "author", "date"]) {
      const m = new RegExp(`\\\\${cmd}\\s*`).exec(preamble);
      if (m) {
        const b = brace(preamble, m.index + m[0].length);
        if (b) meta[cmd] = plainText(latexInlines(b.inner, losses, footnoteDefs));
      }
    }
    if (Object.keys(meta).length) blocks.push({ kind: "meta", entries: meta });
    for (const line of preamble.split("\n")) {
      const t = line.trim();
      if (/^\\(def|let|Declare)/.test(t))
        blocks.push({ kind: "raw", lang: "latex", source: t });
      else if (/^\\(usepackage|RequirePackage|documentclass)\b/.test(t))
        losses.t1("latex/preamble", `preamble line dropped: ${t.slice(0, 60)}`);
    }
  }
  blocks.push(...latexBlocks(body, losses, footnoteDefs));
  blocks.push(...footnoteDefs);
  return blocks;
}

function latexBlocks(src: string, losses: Losses, footnoteDefs: DocBlock[]): DocBlock[] {
  const blocks: DocBlock[] = [];
  const lines = src.split("\n");
  let i = 0;
  let para: string[] = [];
  const flushPara = () => {
    const text = para.join("\n").trim();
    para = [];
    if (!text) return;
    // a paragraph that is only a raw command stays raw at block level
    const inlines = latexInlines(text.replace(/\n/g, " "), losses, footnoteDefs);
    if (inlines.length === 1 && inlines[0]!.kind === "raw")
      blocks.push({ kind: "raw", lang: "latex", source: inlines[0]!.source });
    else if (inlines.length) blocks.push({ kind: "para", children: inlines });
  };
  const envEnd = (name: string, from: number): number => {
    let depth = 0;
    for (let j = from; j < lines.length; j++) {
      if (lines[j]!.includes(`\\begin{${name}}`)) depth++;
      if (lines[j]!.includes(`\\end{${name}}`)) { depth--; if (!depth) return j; }
    }
    return lines.length;
  };
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    let m: RegExpExecArray | null;
    if (!trimmed) { flushPara(); i++; continue; }
    if (trimmed.startsWith("%")) {
      flushPara();
      const text = trimmed.replace(/^%\s?/, "");
      const meta = readMetaComment(text);
      blocks.push(meta ? { kind: "meta", entries: meta } : { kind: "comment", text });
      i++; continue;
    }
    if ((m = /^\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph)(\*)?\s*(\[[^\]]*\])?\s*/.exec(trimmed))) {
      flushPara();
      const b = brace(trimmed, m[0].length);
      if (m[2])
        losses.t1("latex/section-star",
          `\\${m[1]}* is unnumbered; numbering state dropped`);
      if (m[1] === "part" || m[1] === "chapter")
        losses.t1(`latex/${m[1]}`, `\\${m[1]} bridged as level-1 heading`);
      if (m[3])
        losses.t1("latex/heading-short",
          `short heading ${m[3]} dropped`);
      blocks.push({ kind: "heading", level: LATEX_SECTIONS[m[1]!]!,
        children: latexInlines(b?.inner ?? "", losses, footnoteDefs) });
      const remainder = b ? trimmed.slice(b.end).trim() : "";
      if (remainder) para.push(remainder);
      i++; continue;
    }
    if (/^\\(maketitle|tableofcontents|newpage|clearpage|pagebreak)\b/.test(trimmed)) {
      flushPara();
      losses.t1("latex/presentation", `${trimmed.split(/\s/)[0]} is presentation; dropped`);
      i++; continue;
    }
    if (/^(\\hrule|\\rule\{|\\noindent\\rule)/.test(trimmed)) {
      flushPara(); blocks.push({ kind: "hr" }); i++; continue;
    }
    if ((m = /^\\begin\{([a-zA-Z*]+)\}(.*)$/.exec(trimmed))) {
      flushPara();
      const env = m[1]!.replace(/\*$/, "");
      let rest = m[2]!.trim();
      const end = envEnd(m[1]!, i);
      // content may share the \begin / \end lines:
      // \begin{itemize}\item a\end{itemize} on one line is one env.
      // Leading [options] and, for envs taking a mandatory argument
      // (tabular cols, minted lang, minipage width...), leading {..}
      // groups are the spec; anything after them is inner content.
      let spec = "";
      let innerHead = "";
      {
        let r = rest;
        const optM = /^\[[^\]]*\]\s*/.exec(r);
        if (optM && !["itemize", "enumerate", "description"].includes(env) ||
            optM && /start\s*=/.test(optM[0])) {
          spec += optM[0]; r = r.slice(optM[0].length);
        } else if (optM && ["itemize", "enumerate", "description"].includes(env)) {
          spec += optM[0]; r = r.slice(optM[0].length);
        }
        if (["tabular", "longtable", "minted", "minipage", "adjustbox",
             "tcolorbox", "mdframed"].includes(env)) {
          for (;;) {
            const b = brace(r, 0);
            if (!b) break;
            spec += r.slice(0, b.end);
            r = r.slice(b.end).trimStart();
            if (env !== "tabular" && env !== "longtable") break;
            if (!r.startsWith("{")) break;
          }
        }
        rest = spec.trim();
        innerHead = r;
      }
      const endLine = lines[end] ?? "";
      const endAt = endLine.indexOf(`\\end{${m[1]}}`);
      const innerTail = end === i ? "" :
        endAt >= 0 ? endLine.slice(0, endAt).trim() : "";
      const afterEnd = endAt >= 0
        ? endLine.slice(endAt + `\\end{${m[1]}}`.length).trim() : "";
      let inner: string;
      if (end === i) {
        // whole env on one line: innerHead runs to \end{env}
        const cut = innerHead.indexOf(`\\end{${m[1]}}`);
        inner = cut >= 0 ? innerHead.slice(0, cut) : innerHead;
      } else {
        inner = [innerHead, ...lines.slice(i + 1, end), innerTail]
          .filter((x, idx, a) => x !== "" || (idx > 0 && idx < a.length - 1))
          .join("\n");
      }
      i = end + 1;
      if (afterEnd) para.push(afterEnd);
      switch (env) {
        case "itemize": case "enumerate":
          blocks.push(latexList(inner, env === "enumerate", rest, losses, footnoteDefs));
          break;
        case "description":
          losses.t1("latex/description", "description list bridged as bullet list");
          blocks.push(latexList(inner, false, rest, losses, footnoteDefs));
          break;
        case "quote": case "quotation":
          blocks.push({ kind: "quote", blocks: latexBlocks(inner, losses, footnoteDefs) });
          break;
        case "verbatim": case "lstlisting": case "minted": case "Verbatim": {
          const langM = /language\s*=\s*([A-Za-z0-9_+-]+)/.exec(rest) ??
            (env === "minted" ? /^\{([^}]+)\}/.exec(rest) : null);
          blocks.push({ kind: "code", lang: langM?.[1]?.toLowerCase(),
            text: inner.replace(/\n$/, "") });
          break;
        }
        case "equation": case "displaymath": case "align": case "gather":
        case "multline": case "eqnarray": case "flalign": case "alignat":
          if (!["equation", "displaymath"].includes(env))
            losses.t1(`latex/${env}`, `${env} bridged as display math`);
          blocks.push({ kind: "math", tex: inner.trim() });
          break;
        case "abstract":
          blocks.push({ kind: "meta", entries: {
            abstract: plainText(latexInlines(inner.replace(/\n/g, " "), losses, footnoteDefs)) } });
          break;
        case "figure": case "table": {
          const innerBlocks = latexBlocks(inner, losses, footnoteDefs);
          // \caption{...} lines become raw/para; convert caption to para
          blocks.push(...innerBlocks.map((b) => {
            if (b.kind === "raw" && b.source.startsWith("\\caption")) {
              const optM = /^\\caption(\[[^\]]*\])?\s*/.exec(b.source);
              const cb = brace(b.source, optM?.[0].length ?? "\\caption".length);
              return { kind: "para" as const,
                children: latexInlines(cb?.inner ?? "", losses, footnoteDefs) };
            }
            return b;
          }));
          losses.t1(`latex/${env}`, `${env} float bridged as its content in place`);
          break;
        }
        case "tabular": case "longtable":
          blocks.push(latexTable(rest, inner, losses, footnoteDefs));
          break;
        case "document":
          blocks.push(...latexBlocks(inner, losses, footnoteDefs));
          break;
        case "minipage": case "flushleft": case "flushright":
        case "framed": case "mdframed": case "tcolorbox": case "adjustbox":
        case "landscape": case "appendices": case "center":
          losses.t1(`latex/${env}`,
            `${env} environment bridged as its content blocks`);
          blocks.push(...latexBlocks(inner, losses, footnoteDefs));
          break;
        case "thebibliography": {
          const items: DocListItem[] = [];
          for (const part of inner.split(/\\bibitem(?:\[[^\]]*\])?\s*\{[^}]*\}/).slice(1)) {
            const text = part.trim();
            if (text) items.push({ blocks: latexBlocks(text, losses, footnoteDefs) });
          }
          losses.t1("latex/thebibliography",
            "bibliography bridged as ordered list; citation keys dropped");
          blocks.push({ kind: "list", ordered: true, items });
          break;
        }
        default:
          blocks.push({ kind: "raw", lang: "latex",
            source: `\\begin{${m[1]}}${rest}\n${inner}\n\\end{${m[1]}}` });
      }
      continue;
    }
    if (trimmed.startsWith("$$")) {
      flushPara();
      const rest = trimmed.slice(2);
      const close = rest.indexOf("$$");
      if (close >= 0) {
        blocks.push({ kind: "math", tex: rest.slice(0, close).trim() });
        const tail = rest.slice(close + 2).trim();
        if (tail) para.push(tail);
        i++; continue;
      }
      const bodyLines = [rest];
      i++;
      while (i < lines.length && !lines[i]!.includes("$$"))
        bodyLines.push(lines[i++]!);
      if (i < lines.length) {
        bodyLines.push(lines[i]!.slice(0, lines[i]!.indexOf("$$")));
        i++;
      }
      blocks.push({ kind: "math", tex: bodyLines.join("\n").trim() });
      continue;
    }
    if (/^\\\[/.test(trimmed)) {
      flushPara();
      const bodyLines: string[] = [];
      let cur = trimmed.slice(2);
      while (true) {
        if (cur.includes("\\]")) { bodyLines.push(cur.slice(0, cur.indexOf("\\]"))); i++; break; }
        bodyLines.push(cur); i++;
        if (i >= lines.length) break;
        cur = lines[i]!.trim();
      }
      blocks.push({ kind: "math", tex: bodyLines.join("\n").trim() });
      continue;
    }
    if (/^\\(newcommand|renewcommand|def|let|bibliography|addbibresource)\b/.test(trimmed) ||
        /^\\(input|include)\{/.test(trimmed)) {
      flushPara();
      blocks.push({ kind: "raw", lang: "latex", source: trimmed });
      i++; continue;
    }
    // strip trailing % comment (unescaped)
    para.push(line.replace(/(?<!\\)%.*$/, ""));
    i++;
  }
  flushPara();
  return blocks;
}

function latexList(inner: string, ordered: boolean, rest: string,
    losses: Losses, footnoteDefs: DocBlock[]): DocBlock {
  let start: number | undefined;
  const startM = /start\s*=\s*(\d+)/.exec(rest);
  if (startM) start = parseInt(startM[1]!, 10);
  // split on top-level \item
  const items: DocListItem[] = [];
  const parts: string[] = [];
  {
    let depth = 0, last = 0;
    const re = /\\(begin|end)\{[^}]+\}|\\item\b/g;
    let mm: RegExpExecArray | null;
    while ((mm = re.exec(inner))) {
      if (mm[1] === "begin") depth++;
      else if (mm[1] === "end") depth--;
      else if (depth === 0) { parts.push(inner.slice(last, mm.index)); last = mm.index + mm[0].length; }
    }
    parts.push(inner.slice(last));
  }
  for (const part of parts.slice(1)) {
    let text = part.trim();
    let checked: boolean | undefined;
    const label = /^\[([^\]]*)\]\s*/.exec(text);
    if (label) {
      if (/boxtimes|checkmark|\\x/.test(label[1]!)) checked = true;
      else if (/square|\\o/.test(label[1]!)) checked = false;
      else {
        losses.t1("latex/item-label", `\\item[${label[1]}] label bridged as bold text`);
        text = `\\textbf{${label[1]}} ${text.slice(label[0].length)}`;
        items.push({ blocks: latexBlocks(text, losses, footnoteDefs), checked });
        continue;
      }
      text = text.slice(label[0].length);
    }
    items.push({ blocks: latexBlocks(text, losses, footnoteDefs), checked });
  }
  if (items.some((it) => it.checked !== undefined))
    losses.t1("latex/task-list", "task list checkboxes bridged via \\item labels");
  return { kind: "list", ordered, start: start && start !== 1 ? start : undefined, items };
}

function latexTable(colsSpec: string, inner: string,
    losses: Losses, footnoteDefs: DocBlock[]): DocBlock {
  const spec = brace(colsSpec, colsSpec.indexOf("{"))?.inner ?? colsSpec;
  const align = [...spec.replace(/\|/g, "")]
    .filter((ch) => "lcr".includes(ch))
    .map((ch) => ch === "l" ? "left" as const : ch === "c" ? "center" as const : "right" as const);
  const rawRows = inner.split(/\\\\(?:\[[^\]]*\])?/).map((r) => r.trim()).filter(Boolean);
  let header: DocInline[][] | undefined;
  const rows: DocInline[][][] = [];
  // header iff a \midrule/\hline starts the chunk after the first row
  const headerAfterFirst = rawRows.length > 1 &&
    /^\\(midrule|hline)/.test(rawRows[1]!);
  rawRows.forEach((raw, idx) => {
    const cleaned = raw
      .replace(/\\(hline|toprule|midrule|bottomrule)/g, "")
      .replace(/\\(cmidrule|cline)(\([^)]*\))?\{[^}]*\}/g, "")
      .replace(/\\(rowcolor|cellcolor)(\[[^\]]*\])?\{[^}]*\}/g, "")
      .trim();
    if (!cleaned) return;
    const cells: DocInline[][] = [];
    for (const c of cleaned.split(/(?<!\\)&/)) {
      const spanM = /^\s*\\(multicolumn|multirow)\s*\{(\d+)\}\s*(\{[^}]*\})?\s*/.exec(c);
      if (spanM) {
        const b = brace(c, spanM[0].length);
        const span = Math.max(1, parseInt(spanM[2]!, 10) || 1);
        losses.t1(`latex/${spanM[1]}`,
          `\\${spanM[1]}{${span}} bridged with empty filler cells`);
        cells.push(latexInlines(b?.inner ?? "", losses, footnoteDefs));
        for (let k = 1; k < span; k++) cells.push([]);
      } else cells.push(latexInlines(c.trim(), losses, footnoteDefs));
    }
    if (idx === 0 && headerAfterFirst) header = cells;
    else rows.push(cells);
  });
  return { kind: "table", header, align: align.length ? align : undefined, rows };
}

const LATEX_HEADINGS = ["section", "subsection", "subsubsection", "paragraph", "subparagraph"];
function emitLatex(blocksIn: DocBlock[], losses: Losses): string {
  const c = ctx("latex", losses, blocksIn);
  const { meta, blocks } = splitMeta(proseBlocks(blocksIn, c),
    ["title", "author", "date", "abstract"], c);
  const fmt: InlineFmt = {
    text: latexEscape,
    strong: (s) => `\\textbf{${s}}`,
    emphasis: (s) => `\\emph{${s}}`,
    strike: (s) => {
      losses.t1("latex/strike", "strikethrough bridged as \\sout (ulem)");
      return `\\sout{${s}}`;
    },
    code: (s) => `\\texttt{${latexEscape(s)}}`,
    link: (href, inner, title) => {
      if (title) losses.t1("latex/link-title", "link title dropped in LaTeX");
      return plainText([{ kind: "text", text: inner }]) === href || inner === latexEscape(href)
        ? `\\url{${href}}` : `\\href{${href}}{${inner}}`;
    },
    image: (src, alt, title) => {
      if (alt || title) losses.t1("latex/image-alt", "image alt/title text dropped in LaTeX");
      return `\\includegraphics{${src}}`;
    },
    math: (tex) => `$${tex}$`,
    footnoteRef: (id) => {
      if (!/^fn\d+$/.test(id))
        losses.t1("latex/footnote-id", `footnote id "${id}" is not preserved in latex; renumbered on re-lift`);
      const inlines = footnoteInlines(id, c);
      return inlines ? `\\footnote{${inlineStr(inlines, fmt, c)}}` : `\\footnote{${id}}`;
    },
    break: "\\\\\n",
  };
  const inl = (n: DocInline[]) => inlineStr(n, fmt, c);
  const render = (bs: DocBlock[]): string[] => {
    const out: string[] = [];
    for (const b of bs) {
      switch (b.kind) {
        case "heading": {
          const level = Math.min(5, b.level);
          if (b.attrs && Object.keys(b.attrs).length)
            losses.t1("latex/heading-attrs",
              `heading attributes dropped (${Object.keys(b.attrs).join(", ")})`);
          if (b.level > 5) losses.t1("latex/heading", "heading level 6 clamped to subparagraph");
          out.push(`\\${LATEX_HEADINGS[level - 1]}{${inl(b.children)}}`);
          break;
        }
        case "para": out.push(inl(b.children)); break;
        case "hr": out.push("\\noindent\\rule{\\textwidth}{0.4pt}"); break;
        case "code":
          out.push(b.lang
            ? `\\begin{lstlisting}[language=${b.lang}]\n${b.text}\n\\end{lstlisting}`
            : `\\begin{verbatim}\n${b.text}\n\\end{verbatim}`);
          break;
        case "math": out.push(`\\begin{equation}\n${b.tex}\n\\end{equation}`); break;
        case "quote":
          out.push(`\\begin{quote}\n${render(b.blocks).join("\n\n")}\n\\end{quote}`);
          break;
        case "list": {
          const env = b.ordered ? "enumerate" : "itemize";
          const opts = b.ordered && b.start && b.start !== 1 ? `[start=${b.start}]` : "";
          if (b.items.some((it) => it.checked !== undefined))
            losses.t1("latex/task-list", "task list checkboxes bridged via \\item labels");
          const items = b.items.map((item) => {
            const label = item.checked === undefined ? ""
              : item.checked ? "[$\\boxtimes$]" : "[$\\square$]";
            return `\\item${label} ${render(item.blocks).join("\n\n")}`;
          });
          out.push(`\\begin{${env}}${opts}\n${items.join("\n")}\n\\end{${env}}`);
          break;
        }
        case "table": {
          const cols = Math.max(b.header?.length ?? 0, ...b.rows.map((r) => r.length), 0);
          const spec = Array.from({ length: cols }, (_, k) =>
            b.align?.[k] === "center" ? "c" : b.align?.[k] === "right" ? "r" : "l").join("");
          const row = (cells: DocInline[][]) =>
            `${Array.from({ length: cols }, (_, k) =>
              cells[k] ? inl(cells[k]!) : "").join(" & ")} \\\\`;
          const lines = [`\\begin{tabular}{${spec}}`, "\\toprule"];
          if (b.header) lines.push(row(b.header), "\\midrule");
          lines.push(...b.rows.map(row), "\\bottomrule", "\\end{tabular}");
          out.push(lines.join("\n"));
          break;
        }
        case "footnoteDef": break; // inlined at the reference
        case "comment": out.push(`% ${b.text.replace(/\n/g, "\n% ")}`); break;
        case "meta": break; // handled via splitMeta
        case "raw": {
          const v = rawVerbatim(b.lang, b.source, "latex", losses);
          out.push(v ?? `% slop T2 raw ${b.lang}: ${b.source.replace(/\n/g, "\n% ")}`);
          break;
        }
        default: out.push(latexEscape(blockPlainText(b)));
      }
    }
    return out;
  };
  const title = metaString(meta, "title");
  const author = metaString(meta, "author");
  const date = metaString(meta, "date");
  const abstract = metaString(meta, "abstract");
  const preamble = [
    "\\documentclass{article}",
    "\\usepackage[utf8]{inputenc}",
    "\\usepackage{hyperref}",
    "\\usepackage{graphicx}",
    "\\usepackage{booktabs}",
    "\\usepackage{listings}",
    "\\usepackage{amsmath}",
    "\\usepackage[normalem]{ulem}",
    "\\usepackage{enumitem}",
    ...(title ? [`\\title{${latexEscape(title)}}`] : []),
    ...(author ? [`\\author{${latexEscape(author)}}`] : []),
    ...(date ? [`\\date{${latexEscape(date)}}`] : []),
  ];
  const body = [
    ...(title ? ["\\maketitle"] : []),
    ...(abstract ? [`\\begin{abstract}\n${latexEscape(abstract)}\n\\end{abstract}`] : []),
    ...render(blocks),
  ];
  return `${preamble.join("\n")}\n\n\\begin{document}\n\n${body.join("\n\n")}\n\n\\end{document}\n`;
}

// --------------------------------------------------------------------- Typst
const typstEscape = (s: string) => s.replace(/([\\#$*_`[\]@<>~])/g, "\\$1");

let typstVars: Map<string, string> | null = null;
function typstInlineCfg(losses: Losses, footnoteDefs: DocBlock[]): InlineCfg {
  let fnCount = 0;
  return {
    lang: "typst", losses, escape: "\\",
    strong: ["*"], em: ["_"], code: ["`"],
    math: [["$", "$"]],
    footnoteDefs,
    unescapeText: (s) => s.replace(/---/g, "—").replace(/--/g, "–")
      .replace(/\.\.\./g, "…").replace(/~/g, "\u00a0"),
    special(src, pos, parse) {
      const rest = src.slice(pos);
      let m: RegExpExecArray | null;
      if ((m = /^#link\("([^"]*)"\)/.exec(rest))) {
        const b = bracket(src, pos + m[0].length);
        if (b) return { nodes: [{ kind: "link", href: m[1]!, children: parse(b.inner) }],
          end: b.end };
        return { nodes: [{ kind: "link", href: m[1]!,
          children: [{ kind: "text", text: m[1]! }] }], end: pos + m[0].length };
      }
      if ((m = /^#image\(([^)]*)\)/.exec(rest))) {
        const srcM = /"([^"]*)"/.exec(m[1]!);
        const altM = /alt:\s*"([^"]*)"/.exec(m[1]!);
        if (srcM) return { nodes: [{ kind: "image", src: srcM[1]!,
          alt: altM?.[1] ?? "" }], end: pos + m[0].length };
      }
      if ((m = /^#footnote/.exec(rest))) {
        const b = bracket(src, pos + m[0].length);
        if (!b) return null;
        const id = `fn${++fnCount}`;
        footnoteDefs.push({ kind: "footnoteDef", id,
          blocks: [{ kind: "para", children: parse(b.inner) }] });
        return { nodes: [{ kind: "footnoteRef", id }], end: b.end };
      }
      if ((m = /^#(strong|emph|strike|underline)\b/.exec(rest))) {
        const b = bracket(src, pos + m[0].length);
        if (!b) return null;
        if (m[1] === "underline") losses.t1("typst/underline", "#underline bridged as emphasis");
        const kind = m[1] === "strong" ? "strong" as const
          : m[1] === "strike" ? "strike" as const : "emphasis" as const;
        return { nodes: [{ kind, children: parse(b.inner) }], end: b.end };
      }
      if ((m = /^#raw\(([^)]*)\)/.exec(rest))) {
        const strings = [...m[1]!.matchAll(/"([^"]*)"/g)].map((x) => x[1]!);
        const text = /lang:\s*"/.test(m[1]!)
          ? strings[strings.length - 1] ?? "" : strings[0] ?? "";
        return { nodes: [{ kind: "code", text }], end: pos + m[0].length };
      }
      if ((m = /^#ref\(<([A-Za-z0-9_:-]+)>\)/.exec(rest))) {
        const b = bracket(src, pos + m[0].length);
        losses.t1("typst/ref", `#ref(<${m[1]}>) bridged as link to #${m[1]}`);
        return { nodes: [{ kind: "link", href: `#${m[1]}`,
          children: b ? parse(b.inner) : [{ kind: "text", text: m[1]! }] }],
          end: b ? b.end : pos + m[0].length };
      }
      if ((m = /^#(text|highlight|smallcaps|sub|super|upper|lower|overline|underline)\b/.exec(rest))) {
        let cur = pos + m[0].length;
        if (src[cur] === "(") {
          let depth = 0;
          for (let j = cur; j < src.length; j++) {
            if (src[j] === "(") depth++;
            else if (src[j] === ")") { depth--; if (!depth) { cur = j + 1; break; } }
          }
        }
        const b = bracket(src, cur);
        if (b) {
          losses.t1(`typst/${m[1]}`,
            `#${m[1]} presentation bridged as plain content`);
          return { nodes: parse(b.inner), end: b.end };
        }
      }
      if ((m = /^<([A-Za-z0-9_:-]+)>/.exec(rest))) {
        losses.t1("typst/label",
          `label <${m[1]}> dropped (no document-IR equivalent)`);
        return { nodes: [], end: pos + m[0].length };
      }
      if ((m = /^https?:\/\/[^\s[\]()]+/.exec(rest)))
        return { nodes: [{ kind: "link", href: m[0],
          children: [{ kind: "text", text: m[0] }] }], end: pos + m[0].length };
      if ((m = /^@([A-Za-z0-9_:-]+)/.exec(rest))) {
        losses.t1("typst/citation",
          `reference/citation @${m[1]} bridged as link to #${m[1]}`);
        return { nodes: [{ kind: "link", href: `#${m[1]}`,
          children: [{ kind: "text", text: m[1]! }] }],
          end: pos + m[0].length };
      }
      if ((m = /^#cite\(<([A-Za-z0-9_:-]+)>\)/.exec(rest))) {
        losses.t1("typst/cite", `#cite(<${m[1]}>) bridged as [@${m[1]}]`);
        return { nodes: [{ kind: "text", text: `[@${m[1]}]` }],
          end: pos + m[0].length };
      }
      if ((m = /^#([a-zA-Z][\w-]*)/.exec(rest))) {
        if (typstVars?.has(m[1]!) && src[pos + m[0].length] !== "(" &&
            src[pos + m[0].length] !== "[") {
          losses.t1("typst/let",
            `#${m[1]} substituted from same-file #let literal`);
          return { nodes: parse(typstVars.get(m[1]!)!),
            end: pos + m[0].length };
        }
        // unknown function call: capture (..) and/or [..] verbatim
        let end = pos + m[0].length;
        if (src[end] === "(") {
          let depth = 0;
          for (let j = end; j < src.length; j++) {
            if (src[j] === "(") depth++;
            else if (src[j] === ")") { depth--; if (!depth) { end = j + 1; break; } }
          }
        }
        const b = bracket(src, end);
        if (b) end = b.end;
        return { nodes: [{ kind: "raw", lang: "typst", source: src.slice(pos, end) }], end };
      }
      return null;
    },
  };
}
const typstInlines = (s: string, losses: Losses, defs: DocBlock[] = []) =>
  parseInlines(s, typstInlineCfg(losses, defs));

function liftTypst(src: string, losses: Losses): DocBlock[] {
  const footnoteDefs: DocBlock[] = [];
  const prevVars = typstVars;
  typstVars = new Map();
  try {
    const blocks = typstBlocks(src.replace(/\r\n?/g, "\n").split("\n"), losses, footnoteDefs);
    blocks.push(...footnoteDefs);
    return blocks;
  } finally { typstVars = prevVars; }
}

function typstBlocks(lines: string[], losses: Losses, footnoteDefs: DocBlock[]): DocBlock[] {
  const blocks: DocBlock[] = [];
  let i = 0;
  let para: string[] = [];
  const flushPara = () => {
    const paraLines = para;
    para = [];
    if (!paraLines.join(" ").trim()) return;
    let inlines: DocInline[];
    if (paraLines.some((l) => l.endsWith("\\"))) {
      const out: DocInline[] = [];
      let segment: string[] = [];
      const flushSegment = () => {
        if (segment.length) out.push(...typstInlines(segment.join(" "), losses, footnoteDefs));
        segment = [];
      };
      for (const l of paraLines) {
        if (l.endsWith("\\")) { segment.push(l.slice(0, -1)); flushSegment(); out.push({ kind: "break" }); }
        else segment.push(l);
      }
      flushSegment();
      inlines = normalizeInlines(out);
    } else {
      inlines = typstInlines(paraLines.join(" ").trim(), losses, footnoteDefs);
    }
    if (inlines.length === 1 && inlines[0]!.kind === "raw")
      blocks.push({ kind: "raw", lang: "typst", source: inlines[0]!.source });
    else if (inlines.length) blocks.push({ kind: "para", children: inlines });
  };
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    let m: RegExpExecArray | null;
    if (!trimmed) { flushPara(); i++; continue; }
    if (trimmed.startsWith("//")) {
      flushPara();
      const text = trimmed.replace(/^\/\/\s?/, "");
      const meta = readMetaComment(text);
      blocks.push(meta ? { kind: "meta", entries: meta } : { kind: "comment", text });
      i++; continue;
    }
    if ((m = /^(={1,6})\s+(.*)$/.exec(trimmed))) {
      flushPara();
      blocks.push({ kind: "heading", level: m[1]!.length,
        children: typstInlines(m[2]!, losses, footnoteDefs) });
      i++; continue;
    }
    if (/^```/.test(trimmed)) {
      flushPara();
      const lang = trimmed.slice(3).trim() || undefined;
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) body.push(lines[i++]!);
      i++;
      blocks.push({ kind: "code", lang, text: body.join("\n") });
      continue;
    }
    if (/^\$\s/.test(trimmed) || trimmed === "$") {
      flushPara();
      const body: string[] = [];
      let cur = trimmed;
      while (true) {
        const close = cur.indexOf("$", 1);
        if (close > 0 && /\s\$$/.test(cur.slice(0, close + 1)) || cur.endsWith(" $")) {
          body.push(cur.slice(1, cur.lastIndexOf("$")).trim()); i++; break;
        }
        body.push(cur.replace(/^\$\s?/, ""));
        i++;
        if (i >= lines.length) break;
        cur = lines[i]!.trim();
        if (cur.endsWith("$")) { body.push(cur.slice(0, -1).trim()); i++; break; }
      }
      blocks.push({ kind: "math", tex: body.join("\n").trim() });
      continue;
    }
    if ((m = /^#set\s+document\((.*)\)\s*$/.exec(trimmed))) {
      flushPara();
      const entries: Record<string, DocData> = {};
      const title = /title:\s*"([^"]*)"/.exec(m[1]!);
      const author = /author:\s*(?:"([^"]*)"|\(([^)]*)\))/.exec(m[1]!);
      if (title) entries["title"] = title[1]!;
      if (author) entries["author"] = author[1] ??
        [...author[2]!.matchAll(/"([^"]*)"/g)].map((x) => x[1]!);
      if (Object.keys(entries).length) blocks.push({ kind: "meta", entries });
      else blocks.push({ kind: "raw", lang: "typst", source: trimmed });
      i++; continue;
    }
    if ((m = /^#heading(?:\(([^)]*)\))?\s*/.exec(trimmed))) {
      flushPara();
      let text = trimmed;
      while (!typstCallComplete(text) && i + 1 < lines.length)
        text += "\n" + lines[++i]!;
      i++;
      const levelM = /level:\s*(\d+)/.exec(text);
      const b = bracket(text, text.indexOf("["));
      blocks.push({ kind: "heading",
        level: Math.min(6, levelM ? parseInt(levelM[1]!, 10) : 1),
        children: typstInlines(b?.inner ?? "", losses, footnoteDefs) });
      continue;
    }
    if (/^#(list|enum|terms)\b/.test(trimmed)) {
      flushPara();
      let text = trimmed;
      while (!typstCallComplete(text) && i + 1 < lines.length)
        text += "\n" + lines[++i]!;
      i++;
      const kind = /^#(list|enum|terms)/.exec(text)![1]!;
      const items: DocListItem[] = [];
      const argsText = text.slice(0, text.indexOf("["));
      const startM = /\bstart:\s*(\d+)/.exec(argsText);
      const start = kind === "enum" && startM
        ? parseInt(startM[1]!, 10) : undefined;
      for (const arg of ["numbering", "marker", "tight", "spacing", "indent", "body-indent"])
        if (new RegExp(`\\b${arg}:`).test(argsText))
          losses.t1(`typst/${arg}`, `#${kind} ${arg}: argument dropped`);
      let cur = text.indexOf("[");
      while (cur >= 0) {
        const b = bracket(text, cur);
        if (!b) break;
        if (kind === "terms" && items.length &&
            items[items.length - 1]!.blocks.length === 1) {
          items[items.length - 1]!.blocks.push(
            ...typstBlocks(b.inner.split("\n"), losses, footnoteDefs));
        } else if (kind === "terms") {
          items.push({ blocks: [{ kind: "para", children: [
            { kind: "strong",
              children: typstInlines(b.inner, losses, footnoteDefs) }] }] });
        } else {
          items.push({ blocks:
            typstBlocks(b.inner.split("\n"), losses, footnoteDefs) });
        }
        cur = text.indexOf("[", b.end);
      }
      if (kind === "terms")
        losses.t1("typst/terms", "#terms bridged as list with strong term");
      blocks.push({ kind: "list", ordered: kind === "enum",
        start: start && start !== 1 ? start : undefined, items });
      continue;
    }
    if (/^#(parbreak|pagebreak|colbreak|outline)\b/.test(trimmed)) {
      flushPara();
      const name = /^#(\w+)/.exec(trimmed)![1]!;
      losses.t1(`typst/${name}`, `#${name} is presentation; dropped`);
      if (name === "pagebreak" || name === "colbreak")
        blocks.push({ kind: "hr" });
      i++; continue;
    }
    if ((m = /^#let\s+([A-Za-z_][\w-]*)\s*=\s*([\s\S]+)$/.exec(trimmed))) {
      const value = m[2]!.trim();
      const strM = /^"((?:[^"\\]|\\.)*)"$/.exec(value);
      const contentB = value.startsWith("[") ? bracket(value, 0) : null;
      if (strM || contentB || /^-?[\d.]+(pt|em|mm|cm|in|%)?$/.test(value) ||
          /^(true|false)$/.test(value)) {
        flushPara();
        typstVars?.set(m[1]!, strM ? strM[1]! : contentB ? contentB.inner : value);
        losses.t1("typst/let",
          `#let ${m[1]} literal recorded for substitution; definition dropped`);
        i++; continue;
      }
    }
    if (/^#set\s+(text|page|par|heading|list|enum|table|figure|math|document)\b/.test(trimmed) &&
        !/^#set\s+document\(/.test(trimmed)) {
      flushPara();
      losses.t1("typst/set", `#set presentation rule dropped: ${trimmed.slice(0, 60)}`);
      i++; continue;
    }
    if (/^#(set|show|let|import|include)\b/.test(trimmed)) {
      flushPara();
      blocks.push({ kind: "raw", lang: "typst", source: trimmed });
      i++; continue;
    }
    if (/^#line\(/.test(trimmed)) { flushPara(); blocks.push({ kind: "hr" }); i++; continue; }
    if (/^#table\(/.test(trimmed)) {
      flushPara();
      let text = trimmed;
      while (!typstCallComplete(text) && i + 1 < lines.length) text += "\n" + lines[++i]!;
      i++;
      blocks.push(typstTable(text, losses, footnoteDefs));
      continue;
    }
    if (/^#quote\b/.test(trimmed)) {
      flushPara();
      let text = trimmed;
      while (!typstCallComplete(text) && i + 1 < lines.length)
        text += "\n" + lines[++i]!;
      i++;
      // #quote(attribution: [Author])[body] — body bracket follows parens
      let cur = "#quote".length;
      let attribution: string | null = null;
      if (text[cur] === "(") {
        let depth = 0, end = cur;
        for (let j = cur; j < text.length; j++) {
          if (text[j] === "(") depth++;
          else if (text[j] === ")") { depth--; if (!depth) { end = j; break; } }
        }
        const attrAt = text.indexOf("attribution:", cur);
        if (attrAt >= 0 && attrAt < end) {
          const ab = bracket(text, text.indexOf("[", attrAt));
          if (ab) attribution = ab.inner;
        }
        cur = end + 1;
      }
      const b = bracket(text, text.indexOf("[", cur));
      const quoteBlocks = typstBlocks((b?.inner ?? "").split("\n"),
        losses, footnoteDefs);
      if (attribution) {
        losses.t1("typst/quote-attribution",
          "quote attribution bridged as paragraph inside the quote");
        quoteBlocks.push({ kind: "para",
          children: typstInlines(attribution, losses, footnoteDefs) });
      }
      blocks.push({ kind: "quote", blocks: quoteBlocks });
      continue;
    }
    if (/^#(align|block|box|pad|stack|place|move|scale|rotate)\b/.test(trimmed)) {
      flushPara();
      let text = trimmed;
      while (!typstCallComplete(text) && i + 1 < lines.length)
        text += "\n" + lines[++i]!;
      i++;
      const name = /^#(\w+)/.exec(text)![1]!;
      // content brackets are the top-level [..] groups after any (..)
      const bodies: string[] = [];
      let cur = text.indexOf("[");
      while (cur >= 0) {
        const b = bracket(text, cur);
        if (!b) break;
        bodies.push(b.inner);
        cur = text.indexOf("[", b.end);
      }
      losses.t1(`typst/${name}`,
        `#${name} layout bridged as its content blocks`);
      for (const body of bodies)
        blocks.push(...typstBlocks(body.split("\n"), losses, footnoteDefs));
      continue;
    }
    if (/^#grid\(/.test(trimmed)) {
      flushPara();
      let text = trimmed;
      while (!typstCallComplete(text) && i + 1 < lines.length)
        text += "\n" + lines[++i]!;
      i++;
      losses.t1("typst/grid", "#grid bridged as table");
      blocks.push(typstTable(text, losses, footnoteDefs));
      continue;
    }
    if (/^\/\s+[^:]+:\s+\S/.test(trimmed)) {
      flushPara();
      const items: DocListItem[] = [];
      while (i < lines.length) {
        const tm = /^\/\s+([^:]+):\s+([\s\S]+)$/.exec(lines[i]!.trim());
        if (!tm) break;
        items.push({ blocks: [
          { kind: "para", children: [{ kind: "strong",
            children: typstInlines(tm[1]!.trim(), losses, footnoteDefs) }] },
          { kind: "para",
            children: typstInlines(tm[2]!.trim(), losses, footnoteDefs) }] });
        i++;
      }
      losses.t1("typst/terms", "terms list bridged as list with strong term");
      blocks.push({ kind: "list", ordered: false, items });
      continue;
    }
    if (/^#figure\(/.test(trimmed)) {
      flushPara();
      let text = trimmed;
      while (!typstCallComplete(text) && i + 1 < lines.length) text += "\n" + lines[++i]!;
      i++;
      const img = /image\("([^"]*)"(?:\s*,\s*alt:\s*"([^"]*)")?/.exec(text);
      const captionAt = text.indexOf("caption:");
      const caption = captionAt >= 0 ? bracket(text, text.indexOf("[", captionAt)) : null;
      if (img) blocks.push({ kind: "para", children: [
        { kind: "image", src: img[1]!, alt: img[2] ?? "" }] });
      if (caption) blocks.push({ kind: "para",
        children: typstInlines(caption.inner, losses, footnoteDefs) });
      if (!img && !caption) blocks.push({ kind: "raw", lang: "typst", source: text });
      else losses.t1("typst/figure", "#figure bridged as image + caption paragraph");
      continue;
    }
    if (/^(-|\+|\d+\.)\s+/.test(trimmed)) {
      flushPara();
      const [list, next] = typstList(lines, i, losses, footnoteDefs);
      blocks.push(list); i = next; continue;
    }
    para.push(trimmed);
    i++;
  }
  flushPara();
  return blocks;
}

function typstCallComplete(text: string): boolean {
  let paren = 0, brack = 0, inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inStr) { if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "(") paren++;
    else if (c === ")") paren--;
    else if (c === "[") brack++;
    else if (c === "]") brack--;
  }
  return paren <= 0 && brack <= 0;
}

function typstTable(text: string, losses: Losses, footnoteDefs: DocBlock[]): DocBlock {
  const colsM = /columns:\s*(\d+)/.exec(text);
  const colsTuple = /columns:\s*\(([^)]*)\)/.exec(text);
  const cols = colsM ? parseInt(colsM[1]!, 10)
    : colsTuple ? colsTuple[1]!.split(",").filter((x) => x.trim()).length : 1;
  const alignM = /align:\s*\(([^)]*)\)/.exec(text);
  const align = alignM ? alignM[1]!.split(",").map((a) => {
    const t = a.trim();
    return t === "center" ? "center" as const : t === "right" ? "right" as const
      : t === "left" ? "left" as const : null;
  }) : undefined;
  // cells: [..] content blocks in order; table.header(..) marks header cells
  const headerAt = text.indexOf("table.header");
  const cells: { inlines: DocInline[]; header: boolean }[] = [];
  let i = text.indexOf("(");
  while (i < text.length) {
    const cellM = /^table\.cell\(([^)]*)\)\s*/.exec(text.slice(i));
    if (cellM) {
      const b = bracket(text, i + cellM[0].length);
      if (!b) break;
      const spanM = /colspan:\s*(\d+)/.exec(cellM[1]!);
      const span = spanM ? Math.max(1, parseInt(spanM[1]!, 10) || 1) : 1;
      if (span > 1 || /rowspan:/.test(cellM[1]!))
        losses.t1("typst/table-cell-span",
          "table.cell span bridged with empty filler cells");
      cells.push({ inlines: typstInlines(b.inner, losses, footnoteDefs),
        header: false });
      for (let k = 1; k < span; k++)
        cells.push({ inlines: [], header: false });
      i = b.end;
      continue;
    }
    if (text[i] === "[") {
      const b = bracket(text, i);
      if (!b) break;
      const inHeader = headerAt >= 0 && i > headerAt &&
        (text.indexOf(")", headerAt) < 0 || i < headerAt + 200) &&
        cells.length < cols;
      cells.push({ inlines: typstInlines(b.inner, losses, footnoteDefs), header: inHeader });
      i = b.end;
    } else i++;
  }
  const headerCells = cells.filter((x) => x.header).map((x) => x.inlines);
  const bodyCells = cells.filter((x) => !x.header).map((x) => x.inlines);
  const rows: DocInline[][][] = [];
  for (let r = 0; r < bodyCells.length; r += cols) rows.push(bodyCells.slice(r, r + cols));
  return { kind: "table", header: headerCells.length ? headerCells : undefined,
    align: align?.some((a) => a) ? align : undefined, rows };
}

function typstList(lines: string[], start: number,
    losses: Losses, footnoteDefs: DocBlock[]): [DocBlock, number] {
  const first = /^(\s*)(-|\+|\d+\.)\s+/.exec(lines[start]!)!;
  const baseIndent = first[1]!.length;
  const ordered = first[2] !== "-";
  const startNum = /^\d+/.test(first[2]!) ? parseInt(first[2]!, 10) : undefined;
  const items: DocListItem[] = [];
  let i = start;
  const itemRe = new RegExp(`^ {${baseIndent}}(-|\\+|\\d+\\.)\\s+(.*)$`);
  while (i < lines.length) {
    const m = itemRe.exec(lines[i]!);
    if (!m || (m[1] !== "-") !== ordered) break;
    const body = [m[2]!];
    i++;
    while (i < lines.length && !itemRe.test(lines[i]!)) {
      const l = lines[i]!;
      if (!l.trim()) {
        const next = lines[i + 1];
        if (next?.trim() && (next.length - next.trimStart().length) > baseIndent &&
            !itemRe.test(next)) { body.push(""); i++; continue; }
        break;
      }
      if ((l.length - l.trimStart().length) <= baseIndent) break;
      body.push(l.slice(baseIndent + 2)); i++;
    }
    let checked: boolean | undefined;
    const task = /^\[([ xX])\]\s+(.*)$/.exec(body[0]!);
    if (task) { checked = task[1]!.toLowerCase() === "x"; body[0] = task[2]!; }
    items.push({ blocks: typstBlocks(body, losses, footnoteDefs), checked });
    let j = i;
    while (j < lines.length && !lines[j]!.trim()) j++;
    if (j < lines.length && itemRe.test(lines[j]!) &&
        (itemRe.exec(lines[j]!)![1] !== "-") === ordered) i = j;
    else break;
  }
  return [{ kind: "list", ordered, start: startNum && startNum !== 1 ? startNum : undefined, items }, i];
}

function emitTypst(blocksIn: DocBlock[], losses: Losses): string {
  const c = ctx("typst", losses, blocksIn);
  const { meta, blocks } = splitMeta(proseBlocks(blocksIn, c), ["title", "author"], c);
  const mathNote = (tex: string) => {
    if (tex.includes("\\"))
      losses.t1("typst/math", "TeX math kept verbatim; Typst math syntax differs");
  };
  const fmt: InlineFmt = {
    text: typstEscape,
    strong: (s) => `*${s}*`,
    emphasis: (s) => `_${s}_`,
    strike: (s) => `#strike[${s}]`,
    code: (s) => `\`${s}\``,
    link: (href, inner, title) => {
      if (title) losses.t1("typst/link-title", "link title dropped in Typst");
      return inner === typstEscape(href) ? `#link("${href}")` : `#link("${href}")[${inner}]`;
    },
    image: (src, alt, title) => {
      if (title) losses.t1("typst/image-title", "image title dropped in Typst");
      return `#image("${src}"${alt ? `, alt: "${alt.replace(/"/g, '\\"')}"` : ""})`;
    },
    math: (tex) => { mathNote(tex); return `$${tex}$`; },
    footnoteRef: (id) => {
      if (!/^fn\d+$/.test(id))
        losses.t1("typst/footnote-id", `footnote id "${id}" is not preserved in typst; renumbered on re-lift`);
      const inlines = footnoteInlines(id, c);
      return inlines ? `#footnote[${inlineStr(inlines, fmt, c)}]` : `#footnote[${id}]`;
    },
    break: "\\\n",
  };
  const inl = (n: DocInline[]) => inlineStr(n, fmt, c);
  const render = (bs: DocBlock[]): string[] => bs.flatMap((b): string[] => {
    switch (b.kind) {
      case "heading": {
        if (b.attrs && Object.keys(b.attrs).length)
          losses.t1("typst/heading-attrs",
            `heading attributes dropped (${Object.keys(b.attrs).join(", ")})`);
        return [`${"=".repeat(Math.min(6, b.level))} ${inl(b.children)}`];
      }
      case "para": {
        const t = inl(b.children);
        return [/^(=|-|\+|\d+\.)\s/.test(t) ? `\\${t}` : t];
      }
      case "hr": return ["#line(length: 100%)"];
      case "code": return [`\`\`\`${b.lang ?? ""}\n${b.text}\n\`\`\``];
      case "math": mathNote(b.tex); return [`$ ${b.tex} $`];
      case "quote": return [`#quote(block: true)[\n${render(b.blocks).join("\n\n")}\n]`];
      case "list": return [b.items.map((item, idx) => {
        if (item.checked !== undefined)
          losses.t1("typst/task-list", "task list checkbox bridged as [x]/[ ] text");
        const marker = b.ordered ? `${(b.start ?? 1) + idx}.` : "-";
        const check = item.checked === undefined ? "" : item.checked ? "[x] " : "[ ] ";
        const body = render(item.blocks)
          .join(item.blocks.some((x) => x.kind === "list") ? "\n" : "\n\n");
        return `${marker} ${check}${body.replace(/\n/g, "\n  ")}`;
      }).join("\n")];
      case "table": {
        const cols = Math.max(b.header?.length ?? 0, ...b.rows.map((r) => r.length), 0);
        const cell = (cells: DocInline[][]) => Array.from({ length: cols }, (_, k) =>
          `[${cells[k] ? inl(cells[k]!) : ""}]`).join(", ");
        const align = b.align?.some((a) => a)
          ? `, align: (${Array.from({ length: cols }, (_, k) =>
              b.align?.[k] ?? "left").join(", ")})` : "";
        const parts = [`columns: ${cols}${align}`];
        if (b.header) parts.push(`table.header(${cell(b.header)})`);
        parts.push(...b.rows.map(cell));
        return [`#table(\n  ${parts.join(",\n  ")},\n)`];
      }
      case "footnoteDef": return [];
      case "comment": return [`// ${b.text.replace(/\n/g, "\n// ")}`];
      case "meta": return [];
      case "raw": {
        const v = rawVerbatim(b.lang, b.source, "typst", losses);
        return [v ?? `// slop T2 raw ${b.lang}: ${b.source.replace(/\n/g, "\n// ")}`];
      }
      default: return [typstEscape(blockPlainText(b))];
    }
  });
  const title = metaString(meta, "title");
  const author = meta["author"];
  const header: string[] = [];
  if (title || author) {
    const parts: string[] = [];
    if (title) parts.push(`title: "${title.replace(/"/g, '\\"')}"`);
    if (author) parts.push(Array.isArray(author)
      ? `author: (${author.map((a) => `"${String(a).replace(/"/g, '\\"')}"`).join(", ")})`
      : `author: "${String(author).replace(/"/g, '\\"')}"`);
    header.push(`#set document(${parts.join(", ")})`);
  }
  return [...header, ...render(blocks)].join("\n\n") + "\n";
}

// ---------------------------------------------------------- reStructuredText
const rstEscape = (s: string) => s.replace(/([\\`*_[\]<>|])/g, "\\$1");

type RstState = { n: number; targets: Map<string, string>;
  anon: string[]; subs: Map<string, string> };
const rstKey = (label: string) =>
  label.trim().replace(/\s+/g, " ").toLowerCase();

function rstInlineCfg(losses: Losses, fnState: RstState): InlineCfg {
  return {
    lang: "rst", losses, escape: "\\",
    strong: ["**"], em: ["*"], code: ["``"],
    special(src, pos, parse) {
      const rest = src.slice(pos);
      let m: RegExpExecArray | null;
      if ((m = /^:(math|code|emphasis|strong|literal):`([^`]*)`/.exec(rest))) {
        const role = m[1]!;
        if (role === "math") return { nodes: [{ kind: "math", tex: m[2]!.trim() }],
          end: pos + m[0].length };
        if (role === "code" || role === "literal")
          return { nodes: [{ kind: "code", text: m[2]! }], end: pos + m[0].length };
        return { nodes: [{ kind: role === "strong" ? "strong" as const : "emphasis" as const,
          children: parse(m[2]!) }], end: pos + m[0].length };
      }
      if ((m = /^:([a-zA-Z][\w-]*):`([^`]*)`/.exec(rest))) {
        const role = m[1]!.toLowerCase();
        const inner = m[2]!;
        const titled = /^(.*)<([^>]+)>$/.exec(inner.trim());
        if (role === "ref" || role === "doc" || role === "term") {
          const target = titled ? titled[2]!.trim() : inner.trim();
          losses.t1(`rst/${role}`,
            `:${role}: bridged as link to ${role === "doc" ? target : `#${target}`}`);
          return { nodes: [{ kind: "link",
            href: role === "doc" ? target : `#${target}`,
            children: parse(titled ? titled[1]!.trim() : inner) }],
            end: pos + m[0].length };
        }
        if (role === "kbd" || role === "file" || role === "samp")
          return { nodes: [{ kind: "code", text: inner }],
            end: pos + m[0].length };
        if (["abbr", "sup", "sub", "guilabel", "menuselection",
             "command", "option", "program", "dfn"].includes(role)) {
          losses.t1(`rst/${role}`, `:${role}: flattened to plain text`);
          const text = role === "abbr"
            ? inner.replace(/\s*\([^)]*\)\s*$/, "") : inner;
          return { nodes: role === "guilabel"
            ? [{ kind: "strong", children: parse(text) }]
            : parse(text), end: pos + m[0].length };
        }
        losses.t1("rst/role", `interpreted role :${m[1]}: kept as raw RST`);
        return { nodes: [{ kind: "raw", lang: "rst", source: m[0] }],
          end: pos + m[0].length };
      }
      if ((m = /^\[(#|[0-9]+|[^\]]+)\]_/.exec(rest))) {
        const id = m[1] === "#" ? `fn${++fnState.n}` : m[1]!;
        return { nodes: [{ kind: "footnoteRef", id }], end: pos + m[0].length };
      }
      if (rest.startsWith("`")) {
        const end = src.indexOf("`", pos + 1);
        if (end > pos + 1) {
          const inner = src.slice(pos + 1, end);
          const after = src.slice(end + 1);
          const linkM = /^<([^>]+)>`_/.exec(inner + "`_") ??
            null;
          const embedded = /^(.*)<([^>]+)>$/.exec(inner.trim());
          if (after.startsWith("_") && embedded) {
            return { nodes: [{ kind: "link", href: embedded[2]!.trim(),
              children: parse(embedded[1]!.trim()) }], end: end + 2 };
          }
          if (after.startsWith("__")) {
            const href = fnState.anon.shift();
            if (href) return { nodes: [{ kind: "link", href,
              children: parse(inner) }], end: end + 3 };
          }
          if (after.startsWith("_")) {
            const href = fnState.targets.get(rstKey(inner));
            if (href) return { nodes: [{ kind: "link", href,
              children: parse(inner) }], end: end + 2 };
            losses.t1("rst/reference", `reference \`${inner}\`_ has no target; kept as text link`);
            return { nodes: [{ kind: "link", href: inner, children: parse(inner) }],
              end: end + 2 };
          }
          void linkM;
        }
      }
      if ((m = /^https?:\/\/[^\s<>()[\]]+/.exec(rest)))
        return { nodes: [{ kind: "link", href: m[0],
          children: [{ kind: "text", text: m[0] }] }], end: pos + m[0].length };
      if ((m = /^\|([^|]+)\|/.exec(rest))) {
        const sub = fnState.subs.get(rstKey(m[1]!));
        if (sub !== undefined)
          return { nodes: parse(sub), end: pos + m[0].length };
        losses.t1("rst/substitution", `substitution |${m[1]}| kept as literal text`);
        return { nodes: [{ kind: "text", text: m[0] }], end: pos + m[0].length };
      }
      if ((m = /^([A-Za-z][\w.-]*)_(?![\w])/.exec(rest))) {
        const href = fnState.targets.get(rstKey(m[1]!));
        if (href) return { nodes: [{ kind: "link", href,
          children: [{ kind: "text", text: m[1]! }] }],
          end: pos + m[0].length };
      }
      return null;
    },
  };
}

function liftRst(src: string, losses: Losses): DocBlock[] {
  const fnState: RstState = { n: 0, targets: new Map(), anon: [],
    subs: new Map() };
  const adornmentLevels = new Map<string, number>();
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  for (const l of lines) {
    const t = l.trim();
    let m: RegExpExecArray | null;
    if ((m = /^\.\.\s+_([^:]+):\s*(\S+)\s*$/.exec(t)))
      fnState.targets.set(rstKey(m[1]!), m[2]!);
    else if ((m = /^\.\.\s+__:\s*(\S+)\s*$/.exec(t)))
      fnState.anon.push(m[1]!);
    else if ((m = /^\.\.\s+\|([^|]+)\|\s+replace::\s*(.*)$/.exec(t)))
      fnState.subs.set(rstKey(m[1]!), m[2]!);
    else if ((m = /^\.\.\s+\|([^|]+)\|\s+image::\s*(\S+)\s*$/.exec(t)))
      fnState.subs.set(rstKey(m[1]!), `\`${m[1]} <${m[2]}>\`_`);
    else if ((m = /^\.\.\s+\|([^|]+)\|\s+unicode::\s*(.*)$/.exec(t)))
      fnState.subs.set(rstKey(m[1]!), m[2]!);
  }
  const blocks = rstBlocks(lines, losses, fnState, adornmentLevels, true);
  return blocks;
}

function rstBlocks(lines: string[], losses: Losses, fnState: RstState,
    adornments: Map<string, number>, top = false): DocBlock[] {
  const blocks: DocBlock[] = [];
  const inl = (s: string) => parseInlines(s, rstInlineCfg(losses, fnState));
  let i = 0;
  const indentOf = (l: string) => l.length - l.trimStart().length;
  const isAdorn = (l: string) => /^([=\-~^"'#*+_])\1+\s*$/.test(l.trim());
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) { i++; continue; }
    let m: RegExpExecArray | null;
    // overline + title + underline
    if (isAdorn(line) && lines[i + 1]?.trim() && lines[i + 2] &&
        isAdorn(lines[i + 2]!) && lines[i + 2]!.trim()[0] === trimmed[0]) {
      const ch = trimmed[0]!;
      if (!adornments.has(ch)) adornments.set(ch, adornments.size + 1);
      blocks.push({ kind: "heading", level: Math.min(6, adornments.get(ch)!),
        children: inl(lines[i + 1]!.trim()) });
      i += 3; continue;
    }
    // transition
    if (/^-{4,}\s*$/.test(trimmed) && (i + 1 >= lines.length || !lines[i + 1]!.trim())) {
      blocks.push({ kind: "hr" }); i++; continue;
    }
    // directive / comment / footnote / target
    if (trimmed.startsWith("..")) {
      const rest = trimmed.slice(2).trim();
      // indented body
      let j = i + 1;
      const body: string[] = [];
      while (j < lines.length && (!lines[j]!.trim() || indentOf(lines[j]!) >= 3)) {
        body.push(lines[j]!.replace(/^ {3}/, "")); j++;
      }
      while (body.length && !body[body.length - 1]!.trim()) body.pop();
      if ((m = /^\[(#|[0-9]+|[^\]]+)\]\s*(.*)$/.exec(rest))) {
        const id = m[1] === "#" ? `fn${++fnState.n}` : m[1]!;
        const content = [m[2]!, ...body].join("\n").trim();
        blocks.push({ kind: "footnoteDef", id,
          blocks: rstBlocks(content.split("\n"), losses, fnState, adornments) });
        i = j; continue;
      }
      if ((m = /^_([^:]+):\s*(\S+)\s*$/.exec(rest))) {
        if (!fnState.targets.has(rstKey(m[1]!)))
          losses.t1("rst/target", `hyperlink target .. _${m[1]}: ${m[2]} not resolved`);
        i = j; continue;
      }
      if (/^__:\s*\S+/.test(rest) || /^\|[^|]+\|\s+(replace|image|unicode)::/.test(rest)) {
        i = j; continue; // resolved in pre-scan
      }
      if ((m = /^([a-zA-Z][\w-]*)::\s*(.*)$/.exec(rest))) {
        const directive = m[1]!.toLowerCase();
        const arg = m[2]!.trim();
        i = j;
        switch (directive) {
          case "code-block": case "code": case "sourcecode": {
            const bodyLines = body.filter((l) => !/^:(linenos|caption|name|emphasize-lines):/.test(l.trim()));
            const dedent = Math.min(...bodyLines.filter((l) => l.trim())
              .map((l) => indentOf(l)), 0);
            blocks.push({ kind: "code", lang: arg || undefined,
              text: bodyLines.map((l) => l.slice(dedent)).join("\n").replace(/^\n+|\n+$/g, "") });
            break;
          }
          case "math":
            blocks.push({ kind: "math",
              tex: [arg, ...body].join("\n").trim() });
            break;
          case "image": case "figure": {
            const alt = body.find((l) => l.trim().startsWith(":alt:"))
              ?.replace(/^\s*:alt:\s*/, "") ?? "";
            blocks.push({ kind: "para", children: [
              { kind: "image", src: arg, alt }] });
            const caption = body.filter((l) => l.trim() && !l.trim().startsWith(":"));
            if (caption.length)
              blocks.push({ kind: "para", children: inl(caption.join(" ")) });
            break;
          }
          case "epigraph": {
            const content = [arg, ...body].join("\n").trim();
            blocks.push({ kind: "quote",
              blocks: rstBlocks(content.split("\n"), losses, fnState, adornments) });
            break;
          }
          case "note": case "warning": case "tip": case "important":
          case "caution": case "admonition": case "highlights": {
            losses.t1(`rst/${directive}`, `${directive} admonition bridged as block quote`);
            const content = [arg, ...body].join("\n").trim();
            blocks.push({ kind: "quote", blocks: [
              { kind: "para", children: [
                { kind: "strong", children: [{ kind: "text",
                  text: directive[0]!.toUpperCase() + directive.slice(1) }] }] },
              ...rstBlocks(content.split("\n"), losses, fnState, adornments)] });
            break;
          }
          case "list-table": {
            blocks.push(rstListTable(body, losses, fnState, adornments));
            break;
          }
          case "csv-table": {
            const rows = body.filter((l) => l.trim() && !l.trim().startsWith(":"))
              .map((l) => l.split(",").map((c) => inl(c.trim().replace(/^"|"$/g, ""))));
            const hasHeader = body.some((l) => l.trim().startsWith(":header:"));
            blocks.push({ kind: "table",
              header: hasHeader ? rows[0] : undefined,
              rows: hasHeader ? rows.slice(1) : rows });
            break;
          }
          case "meta": {
            const entries: Record<string, DocData> = {};
            for (const l of body) {
              const fm = /^:([^:]+):\s*(.*)$/.exec(l.trim());
              if (fm) entries[fm[1]!.trim()] = fm[2]!.trim();
            }
            if (Object.keys(entries).length) blocks.push({ kind: "meta", entries });
            break;
          }
          case "contents": case "include": case "raw": case "toctree":
          default:
            blocks.push({ kind: "raw", lang: "rst",
              source: [line, ...body.map((l) => l ? `   ${l}` : "")].join("\n") });
        }
        continue;
      }
      // plain comment
      const text = [rest, ...body].join("\n").trim();
      const meta = readMetaComment(text);
      blocks.push(meta ? { kind: "meta", entries: meta } : { kind: "comment", text });
      i = j; continue;
    }
    // field list at top -> meta
    if (top && /^:[^:]+:\s/.test(trimmed) && blocks.every((b) => b.kind === "meta")) {
      const entries: Record<string, DocData> = {};
      while (i < lines.length && /^:([^:]+):\s*(.*)$/.test(lines[i]!.trim())) {
        const fm = /^:([^:]+):\s*(.*)$/.exec(lines[i]!.trim())!;
        entries[fm[1]!.trim()] = fm[2]!.trim();
        i++;
      }
      blocks.push({ kind: "meta", entries });
      continue;
    }
    // grid table
    if (/^\+[-=+]+\+\s*$/.test(trimmed)) {
      const tableLines: string[] = [];
      while (i < lines.length && /^[+|]/.test(lines[i]!.trim())) tableLines.push(lines[i++]!);
      blocks.push(rstGridTable(tableLines, losses, fnState));
      continue;
    }
    // simple table
    if (/^={3,}(\s+={3,})+\s*$/.test(trimmed)) {
      const tableLines: string[] = [];
      while (i < lines.length && lines[i]!.trim()) tableLines.push(lines[i++]!);
      blocks.push(rstSimpleTable(tableLines, losses, fnState));
      continue;
    }
    // list
    if (/^(\s*)([-*+]|\d+[.)]|#\.)\s+/.test(line)) {
      const [list, next] = rstList(lines, i, losses, fnState, adornments);
      blocks.push(list); i = next; continue;
    }
    // block quote (indented)
    if (indentOf(line) >= 3) {
      const body: string[] = [];
      while (i < lines.length && (!lines[i]!.trim() || indentOf(lines[i]!) >= 3)) {
        body.push(lines[i]!.replace(/^ {3}/, "")); i++;
      }
      while (body.length && !body[body.length - 1]!.trim()) body.pop();
      blocks.push({ kind: "quote",
        blocks: rstBlocks(body, losses, fnState, adornments) });
      continue;
    }
    // field list (not at top): :field: value
    if (/^:[^:]+:\s+\S/.test(trimmed) &&
        !(top && blocks.every((b) => b.kind === "meta"))) {
      const items: DocListItem[] = [];
      while (i < lines.length) {
        const fm = /^:([^:]+):\s+([\s\S]+)$/.exec(lines[i]!.trim());
        if (!fm) break;
        items.push({ blocks: [{ kind: "para", children: [
          { kind: "strong", children: inl(fm[1]!.trim()) },
          { kind: "text", text: ": " }, ...inl(fm[2]!.trim())] }] });
        i++;
      }
      losses.t1("rst/field-list", "field list bridged as list with strong field");
      blocks.push({ kind: "list", ordered: false, items });
      continue;
    }
    // definition list: term line + indented definition
    if (indentOf(line) === 0 && i + 1 < lines.length &&
        lines[i + 1]!.trim() && indentOf(lines[i + 1]!) >= 2 &&
        !trimmed.endsWith("::") && !isAdorn(lines[i + 1]!)) {
      const items: DocListItem[] = [];
      while (i < lines.length && lines[i]!.trim() &&
             indentOf(lines[i]!) === 0 && i + 1 < lines.length &&
             lines[i + 1]!.trim() && indentOf(lines[i + 1]!) >= 2) {
        const termLine = lines[i]!.trim();
        i++;
        const defLines: string[] = [];
        while (i < lines.length &&
               (!lines[i]!.trim() || indentOf(lines[i]!) >= 2)) {
          defLines.push(lines[i]!.replace(/^ {2,3}/, "")); i++;
        }
        while (defLines.length && !defLines[defLines.length - 1]!.trim())
          defLines.pop();
        const classifier = /^(.+?)\s+:\s+(.+)$/.exec(termLine);
        items.push({ blocks: [
          { kind: "para", children: [{ kind: "strong",
            children: inl(classifier ? classifier[1]! : termLine) },
            ...(classifier
              ? [{ kind: "text" as const, text: ` (${classifier[2]})` }]
              : [])] },
          ...rstBlocks(defLines, losses, fnState, adornments)] });
        while (i < lines.length && !lines[i]!.trim()) i++;
      }
      losses.t1("rst/definition-list",
        "definition list bridged as list with strong term");
      blocks.push({ kind: "list", ordered: false, items });
      continue;
    }
    // paragraph / heading underline / literal block
    const para: string[] = [trimmed];
    i++;
    if (i < lines.length && isAdorn(lines[i]!) &&
        lines[i]!.trim().length >= Math.max(2, trimmed.length - 2)) {
      const ch = lines[i]!.trim()[0]!;
      if (!adornments.has(ch)) adornments.set(ch, adornments.size + 1);
      blocks.push({ kind: "heading", level: Math.min(6, adornments.get(ch)!),
        children: inl(trimmed) });
      i++; continue;
    }
    while (i < lines.length && lines[i]!.trim() &&
           !lines[i]!.trim().startsWith("..") &&
           !/^(\s*)([-*+]|\d+[.)]|#\.)\s+/.test(lines[i]!)) {
      if (isAdorn(lines[i]!)) break;
      para.push(lines[i]!.trim()); i++;
    }
    const text = para.join(" ");
    if (text.endsWith("::")) {
      // literal block follows
      const body: string[] = [];
      let j = i;
      while (j < lines.length && (!lines[j]!.trim() || indentOf(lines[j]!) >= 3)) {
        body.push(lines[j]!.replace(/^ {3}/, "")); j++;
      }
      while (body.length && !body[body.length - 1]!.trim()) body.pop();
      const intro = text.slice(0, -1).trim();
      if (intro && intro !== ":") blocks.push({ kind: "para", children: inl(intro) });
      if (body.length) {
        blocks.push({ kind: "code", text: body.join("\n").replace(/^\n+/, "") });
        i = j;
        continue;
      }
    }
    if (para.some((l) => l.startsWith("| "))) {
      const out: DocInline[] = [];
      let segment: string[] = [];
      const flushSegment = () => {
        if (segment.length) out.push(...inl(segment.join(" ")));
        segment = [];
      };
      for (const l of para) {
        if (l.startsWith("| ")) { flushSegment(); out.push({ kind: "break" }); segment = [l.slice(2)]; }
        else segment.push(l);
      }
      flushSegment();
      blocks.push({ kind: "para", children: normalizeInlines(out) });
      continue;
    }
    blocks.push({ kind: "para", children: inl(text) });
  }
  return blocks;
}

function rstListTable(body: string[], losses: Losses, fnState: RstState,
    adornments: Map<string, number>): DocBlock {
  const hasHeader = body.some((l) => /:header-rows:\s*1/.test(l));
  const rows: DocInline[][][] = [];
  let row: DocInline[][] | null = null;
  for (const l of body) {
    const t = l.trim();
    if (t.startsWith(":") && !t.startsWith(":header")) continue;
    const cellM = /^[-*]\s+-\s+(.*)$/.exec(t) ?? /^\s*-\s+(.*)$/.exec(t);
    if (/^[-*]\s+-/.test(t)) {
      row = [];
      rows.push(row);
      row.push(parseInlines(cellM![1]!, rstInlineCfg(losses, fnState)));
    } else if (row && /^-\s+/.test(t)) {
      row.push(parseInlines(t.replace(/^-\s+/, ""), rstInlineCfg(losses, fnState)));
    }
  }
  void adornments;
  return { kind: "table", header: hasHeader ? rows[0] : undefined,
    rows: hasHeader ? rows.slice(1) : rows };
}

function rstGridTable(tableLines: string[], losses: Losses,
    fnState: RstState): DocBlock {
  const inl = (s: string) => parseInlines(s, rstInlineCfg(losses, fnState));
  let header: DocInline[][] | undefined;
  const rows: DocInline[][][] = [];
  let pending: string[] | null = null;
  const flush = (isHeader: boolean) => {
    if (!pending) return;
    const cells = pending.map((c) => inl(c.trim()));
    if (isHeader && !header) header = cells;
    else rows.push(cells);
    pending = null;
  };
  for (const l of tableLines) {
    const t = l.trim();
    if (/^\+=/.test(t)) { flush(true); continue; }
    if (/^\+-/.test(t)) { flush(false); continue; }
    const cells = t.replace(/^\|/, "").replace(/\|$/, "").split("|");
    if (!pending) pending = cells;
    else cells.forEach((c, idx) => { pending![idx] = `${pending![idx] ?? ""} ${c}`; });
  }
  flush(false);
  return { kind: "table", header, rows };
}

function rstSimpleTable(tableLines: string[], losses: Losses,
    fnState: RstState): DocBlock {
  const inl = (s: string) => parseInlines(s, rstInlineCfg(losses, fnState));
  const spans: [number, number][] = [];
  const first = tableLines[0]!;
  for (const m of first.matchAll(/={3,}/g)) spans.push([m.index!, m.index! + m[0].length]);
  const sliceRow = (l: string) => spans.map(([a, b], idx) =>
    inl(l.slice(a, idx === spans.length - 1 ? undefined : b).trim()));
  let header: DocInline[][] | undefined;
  const rows: DocInline[][][] = [];
  let seenSep = 0;
  for (const l of tableLines.slice(1)) {
    if (/^={3,}(\s+={3,})*\s*$/.test(l.trim())) { seenSep++; continue; }
    if (!l.trim()) continue;
    if (seenSep === 0 && !header) header = sliceRow(l);
    else if (seenSep >= 1) rows.push(sliceRow(l));
    else rows.push(sliceRow(l));
  }
  // header only if a second separator followed it
  if (header && seenSep < 2) { rows.unshift(header); header = undefined; }
  return { kind: "table", header, rows };
}

function rstList(lines: string[], start: number, losses: Losses,
    fnState: RstState, adornments: Map<string, number>): [DocBlock, number] {
  const first = /^(\s*)([-*+]|\d+[.)]|#\.)\s+/.exec(lines[start]!)!;
  const baseIndent = first[1]!.length;
  const ordered = /\d|#/.test(first[2]!);
  const startNum = /^\d+/.test(first[2]!) ? parseInt(first[2]!, 10) : undefined;
  const items: DocListItem[] = [];
  let i = start;
  const itemRe = new RegExp(`^ {${baseIndent}}([-*+]|\\d+[.)]|#\\.)\\s+(.*)$`);
  while (i < lines.length) {
    const m = itemRe.exec(lines[i]!);
    if (!m || /\d|#/.test(m[1]!) !== ordered) break;
    const body = [m[2]!];
    i++;
    while (i < lines.length) {
      const l = lines[i]!;
      if (!l.trim()) {
        const next = lines[i + 1];
        if (next?.trim() && (next.length - next.trimStart().length) > baseIndent &&
            !itemRe.test(next)) { body.push(""); i++; continue; }
        break;
      }
      if (itemRe.test(l)) break;
      const indent = l.length - l.trimStart().length;
      if (indent > baseIndent) { body.push(l.slice(baseIndent + 2)); i++; continue; }
      break;
    }
    let checked: boolean | undefined;
    const task = /^\[([ xX])\]\s+(.*)$/.exec(body[0]!);
    if (task) { checked = task[1]!.toLowerCase() === "x"; body[0] = task[2]!; }
    items.push({ blocks: rstBlocks(body, losses, fnState, adornments), checked });
    let j = i;
    while (j < lines.length && !lines[j]!.trim()) j++;
    if (j < lines.length && itemRe.test(lines[j]!) &&
        /\d|#/.test(itemRe.exec(lines[j]!)![1]!) === ordered) i = j;
    else break;
  }
  return [{ kind: "list", ordered, start: startNum && startNum !== 1 ? startNum : undefined, items }, i];
}

const RST_ADORN = ["=", "-", "~", "^", '"', "'"];
function emitRst(blocksIn: DocBlock[], losses: Losses): string {
  const c = ctx("rst", losses, blocksIn);
  const blocks = proseBlocks(blocksIn, c);
  const fmt: InlineFmt = {
    text: rstEscape,
    strong: (s) => `**${s}**`,
    emphasis: (s) => `*${s}*`,
    strike: (s) => {
      losses.t1("rst/strike", "strikethrough has no RST form; bridged as emphasis");
      return `*${s}*`;
    },
    code: (s) => `\`\`${s}\`\``,
    link: (href, inner, title) => {
      if (title) losses.t1("rst/link-title", "link title dropped in RST");
      return inner === rstEscape(href) ? href : `\`${inner} <${href}>\`_`;
    },
    image: (src, alt, title) => {
      losses.t1("rst/image", "inline image bridged as link with alt text in RST");
      if (title) losses.t1("rst/image-title", "image title dropped in RST");
      return `\`${alt || src} <${src}>\`_`;
    },
    math: (tex) => `:math:\`${tex}\``,
    footnoteRef: (id) => `[${id}]_`,
    break: "\n| ",
  };
  const inl = (n: DocInline[]) => inlineStr(n, fmt, c);
  const render = (bs: DocBlock[]): string[] => bs.flatMap((b): string[] => {
    switch (b.kind) {
      case "meta":
        return [Object.entries(b.entries)
          .map(([k, v]) => `:${k}: ${Array.isArray(v) ? v.map(String).join(", ") : String(v)}`)
          .join("\n")];
      case "heading": {
        if (b.attrs && Object.keys(b.attrs).length)
          losses.t1("rst/heading-attrs",
            `heading attributes dropped (${Object.keys(b.attrs).join(", ")})`);
        const t = inl(b.children);
        const adorn = RST_ADORN[Math.min(6, b.level) - 1]!
          .repeat(Math.max(3, plainText(b.children).length));
        return [`${t}\n${adorn}`];
      }
      case "para": {
        // lone image -> image directive (round-trips)
        if (b.children.length === 1 && b.children[0]!.kind === "image") {
          const img = b.children[0]!;
          return [`.. image:: ${img.src}${img.alt ? `\n   :alt: ${img.alt}` : ""}`];
        }
        return [inl(b.children)];
      }
      case "hr": return ["----"];
      case "code":
        return [`.. code-block:: ${b.lang ?? ""}\n\n${b.text.split("\n")
          .map((l) => l ? `   ${l}` : "").join("\n")}`];
      case "math":
        return [`.. math::\n\n${b.tex.split("\n").map((l) => `   ${l}`).join("\n")}`];
      case "quote":
        // epigraph directive, not indentation: an indented quote after a
        // list would be swallowed as list continuation
        return [`.. epigraph::\n\n${render(b.blocks).join("\n\n").split("\n")
          .map((l) => l ? `   ${l}` : "").join("\n")}`];
      case "list": return [b.items.map((item, idx) => {
        if (item.checked !== undefined)
          losses.t1("rst/task-list", "task list checkbox bridged as [x]/[ ] text");
        const marker = b.ordered ? `${(b.start ?? 1) + idx}.` : "-";
        const check = item.checked === undefined ? "" : item.checked ? "[x] " : "[ ] ";
        const body = render(item.blocks)
          .join(item.blocks.some((x) => x.kind === "list") ? "\n" : "\n\n");
        return `${marker} ${check}${body.replace(/\n/g, "\n  ")}`;
      }).join("\n")];
      case "table": {
        if (b.align?.some((a) => a && a !== "left"))
          losses.t1("rst/table-align", "table alignment dropped in RST grid table");
        const cols = Math.max(b.header?.length ?? 0, ...b.rows.map((r) => r.length), 0);
        const rendered = (cells: DocInline[][]) => Array.from({ length: cols },
          (_, k) => cells[k] ? inl(cells[k]!) : "");
        const all = [...(b.header ? [rendered(b.header)] : []), ...b.rows.map(rendered)];
        const widths = Array.from({ length: cols }, (_, k) =>
          Math.max(3, ...all.map((r) => r[k]!.length)));
        const border = (ch: string) =>
          `+${widths.map((w) => ch.repeat(w + 2)).join("+")}+`;
        const row = (cells: string[]) =>
          `| ${cells.map((x, k) => x.padEnd(widths[k]!)).join(" | ")} |`;
        const lines = [border("-")];
        if (b.header) lines.push(row(all[0]!), border("="));
        lines.push(...all.slice(b.header ? 1 : 0)
          .flatMap((r) => [row(r), border("-")]));
        return [lines.join("\n")];
      }
      case "footnoteDef":
        return [`.. [${b.id}] ${render(b.blocks).join("\n\n").replace(/\n/g, "\n   ")}`];
      case "comment":
        return [`.. ${b.text.replace(/\n/g, "\n   ")}`];
      case "raw": {
        const v = rawVerbatim(b.lang, b.source, "rst", losses);
        return [v ?? `.. slop T2 raw ${b.lang}: ${b.source.replace(/\n/g, "\n   ")}`];
      }
      default: return [rstEscape(blockPlainText(b))];
    }
  });
  return render(blocks).join("\n\n") + "\n";
}

// ------------------------------------------------------------------ AsciiDoc
const adocEscape = (s: string) => s.replace(/([\\*_`[\]])/g, "\\$1");

function adocInlineCfg(losses: Losses, footnoteDefs: DocBlock[]): InlineCfg {
  let fnCount = 0;
  return {
    lang: "asciidoc", losses, escape: "\\",
    strong: ["**", "*"], em: ["__", "_"], code: ["`"],
    footnoteDefs,
    special(src, pos, parse) {
      const rest = src.slice(pos);
      let m: RegExpExecArray | null;
      if ((m = /^link:(?!:)([^\s[]+)\[/.exec(rest))) {
        const b = bracket(src, pos + m[0].length - 1);
        if (b) return { nodes: [{ kind: "link", href: m[1]!, children: parse(b.inner) }],
          end: b.end };
      }
      if ((m = /^(https?:\/\/[^\s[]+)\[/.exec(rest))) {
        const b = bracket(src, pos + m[0].length - 1);
        if (b) return { nodes: [{ kind: "link", href: m[1]!,
          children: b.inner ? parse(b.inner) : [{ kind: "text", text: m[1]! }] }],
          end: b.end };
      }
      if ((m = /^image:(?!:)([^\s[]+)\[/.exec(rest))) {
        const b = bracket(src, pos + m[0].length - 1);
        if (b) return { nodes: [{ kind: "image", src: m[1]!,
          alt: b.inner.split(",")[0]!.trim() }], end: b.end };
      }
      if ((m = /^<<([^,>]+)(?:,([^>]*))?>>/.exec(rest))) {
        losses.t1("asciidoc/xref",
          `cross-reference <<${m[1]}>> bridged as link to #${m[1]!.trim()}`);
        return { nodes: [{ kind: "link", href: `#${m[1]!.trim()}`,
          children: m[2] ? parse(m[2].trim())
            : [{ kind: "text", text: m[1]!.trim() }] }],
          end: pos + m[0].length };
      }
      if ((m = /^\[\[([^\]]+)\]\]/.exec(rest))) {
        losses.t1("asciidoc/anchor",
          `anchor [[${m[1]}]] dropped (no document-IR equivalent)`);
        return { nodes: [], end: pos + m[0].length };
      }
      if ((m = /^mailto:([^\s[]+)\[/.exec(rest))) {
        const b = bracket(src, pos + m[0].length - 1);
        if (b) return { nodes: [{ kind: "link", href: `mailto:${m[1]}`,
          children: b.inner ? parse(b.inner)
            : [{ kind: "text", text: m[1]! }] }], end: b.end };
      }
      if ((m = /^(kbd|btn|menu):/.exec(rest))) {
        const b = bracket(src, pos + m[0].length);
        if (b) {
          losses.t1(`asciidoc/${m[1]}`,
            `${m[1]}: macro bridged as ${m[1] === "kbd" ? "code" : "text"}`);
          return { nodes: m[1] === "kbd"
            ? [{ kind: "code", text: b.inner }]
            : parse(b.inner), end: b.end };
        }
      }
      if ((m = /^icon:([^\s[]+)\[/.exec(rest))) {
        const b = bracket(src, pos + m[0].length - 1);
        if (b) {
          losses.t1("asciidoc/icon", `icon:${m[1]} bridged as image`);
          return { nodes: [{ kind: "image", src: m[1]!,
            alt: b.inner.split(",")[0]!.trim() }], end: b.end };
        }
      }
      if ((m = /^footnote:([A-Za-z0-9_-]+)\[/.exec(rest))) {
        const b = bracket(src, pos + m[0].length - 1);
        if (b) {
          if (b.inner)
            footnoteDefs.push({ kind: "footnoteDef", id: m[1]!,
              blocks: [{ kind: "para", children: parse(b.inner) }] });
          return { nodes: [{ kind: "footnoteRef", id: m[1]! }], end: b.end };
        }
      }
      if ((m = /^footnote:\[/.exec(rest))) {
        const b = bracket(src, pos + m[0].length - 1);
        if (b) {
          const id = `fn${++fnCount}`;
          footnoteDefs.push({ kind: "footnoteDef", id,
            blocks: [{ kind: "para", children: parse(b.inner) }] });
          return { nodes: [{ kind: "footnoteRef", id }], end: b.end };
        }
      }
      if ((m = /^(?:stem|latexmath):\[/.exec(rest))) {
        const b = bracket(src, pos + m[0].length - 1);
        if (b) return { nodes: [{ kind: "math", tex: b.inner.trim() }], end: b.end };
      }
      if ((m = /^\[line-through\]#/.exec(rest))) {
        const end = src.indexOf("#", pos + m[0].length);
        if (end > 0) return { nodes: [{ kind: "strike",
          children: parse(src.slice(pos + m[0].length, end)) }], end: end + 1 };
      }
      if ((m = /^pass:\[([^\]]*)\]/.exec(rest)))
        return { nodes: [{ kind: "raw", lang: "asciidoc", source: m[0] }],
          end: pos + m[0].length };
      if ((m = /^https?:\/\/[^\s[\]()]+/.exec(rest)))
        return { nodes: [{ kind: "link", href: m[0],
          children: [{ kind: "text", text: m[0] }] }], end: pos + m[0].length };
      return null;
    },
  };
}
const adocInlines = (s: string, losses: Losses, defs: DocBlock[] = []) =>
  parseInlines(s, adocInlineCfg(losses, defs));

function liftAsciiDoc(src: string, losses: Losses): DocBlock[] {
  const footnoteDefs: DocBlock[] = [];
  const blocks = adocBlocks(src.replace(/\r\n?/g, "\n").split("\n"), losses, footnoteDefs);
  blocks.push(...footnoteDefs);
  return blocks;
}

function adocBlocks(lines: string[], losses: Losses, footnoteDefs: DocBlock[]): DocBlock[] {
  const blocks: DocBlock[] = [];
  let i = 0;
  const fenced = (marker: string, from: number): [string[], number] => {
    const body: string[] = [];
    let j = from;
    while (j < lines.length && lines[j]!.trim() !== marker) body.push(lines[j++]!);
    return [body, Math.min(j + 1, lines.length)];
  };
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) { i++; continue; }
    let m: RegExpExecArray | null;
    // document attributes -> meta
    if ((m = /^:([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed)) &&
        blocks.every((b) => b.kind === "meta" || b.kind === "heading")) {
      const entries: Record<string, DocData> = {};
      while (i < lines.length &&
             (m = /^:([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i]!.trim()))) {
        entries[m[1]!] = m[2]!.trim();
        i++;
      }
      blocks.push({ kind: "meta", entries });
      continue;
    }
    if (trimmed.startsWith("//") && !trimmed.startsWith("////")) {
      const text = trimmed.replace(/^\/\/\s?/, "");
      const meta = readMetaComment(text);
      blocks.push(meta ? { kind: "meta", entries: meta } : { kind: "comment", text });
      i++; continue;
    }
    if ((m = /^(={1,6})\s+(.*)$/.exec(trimmed))) {
      blocks.push({ kind: "heading", level: m[1]!.length,
        children: adocInlines(m[2]!, losses, footnoteDefs) });
      i++; continue;
    }
    if (/^'{3,}$/.test(trimmed) || /^-{3,}$/.test(trimmed) && lines[i - 1]?.trim() === "") {
      // ''' thematic break; --- only when not a listing fence context
      if (/^'{3,}$/.test(trimmed)) { blocks.push({ kind: "hr" }); i++; continue; }
    }
    // block attribute line: [source,lang] / [stem] / [quote] / [options="header"]
    let attr: string | null = null;
    if (/^\[.*\]$/.test(trimmed) && lines[i + 1] !== undefined) {
      attr = trimmed.slice(1, -1);
      i++;
      if (i >= lines.length) break;
    }
    if (/^\.[^\s.]/.test(trimmed) && attr === null) {
      losses.t1("asciidoc/block-title",
        "block title bridged as paragraph before the block");
      blocks.push({ kind: "para",
        children: adocInlines(trimmed.slice(1), losses, footnoteDefs) });
      i++; continue;
    }
    const cur = lines[i]!.trim();
    if (/^(-{4,}|\.{4,}|\+{4,}|_{4,}|={4,}|\*{4,})$/.test(cur)) {
      const marker = cur;
      const [body, next] = fenced(marker, i + 1);
      i = next;
      const kind = marker[0]!;
      if (kind === "-" || kind === ".") {
        const lang = attr ? /source\s*,\s*([A-Za-z0-9_+-]+)/.exec(attr)?.[1] : undefined;
        if (attr && !/^source/.test(attr))
          losses.t1("asciidoc/block-attr", `block attributes [${attr}] dropped`);
        blocks.push({ kind: "code", lang, text: body.join("\n") });
      } else if (kind === "+") {
        if (attr && /stem|latexmath/.test(attr))
          blocks.push({ kind: "math", tex: body.join("\n").trim() });
        else blocks.push({ kind: "raw", lang: "asciidoc",
          source: `${attr ? `[${attr}]\n` : ""}${marker}\n${body.join("\n")}\n${marker}` });
      } else if (kind === "_") {
        blocks.push({ kind: "quote", blocks: adocBlocks(body, losses, footnoteDefs) });
      } else if (attr && /^(NOTE|TIP|IMPORTANT|WARNING|CAUTION)$/.test(attr.trim())) {
        losses.t1("asciidoc/admonition",
          `${attr.trim()} admonition bridged as block quote`);
        blocks.push({ kind: "quote", blocks: [
          { kind: "para", children: [{ kind: "strong",
            children: [{ kind: "text", text: attr.trim() }] }] },
          ...adocBlocks(body, losses, footnoteDefs)] });
      } else {
        losses.t1("asciidoc/example-sidebar",
          `${kind === "=" ? "example" : "sidebar"} block bridged as block quote`);
        const inner = adocBlocks(body, losses, footnoteDefs);
        const quoteAttr = attr ? /^quote\s*,\s*(.+)$/.exec(attr) : null;
        if (quoteAttr)
          inner.push({ kind: "para", children: [
            { kind: "text", text: `— ${quoteAttr[1]!.trim()}` }] });
        blocks.push({ kind: "quote", blocks: inner });
      }
      continue;
    }
    if (attr !== null) {
      // attribute line not followed by a fence: reprocess current line with attr noted
      if (cur.startsWith("|===")) {
        // handled by table below via attr
      } else {
        losses.t1("asciidoc/block-attr", `block attributes [${attr}] dropped`);
        attr = null;
      }
    }
    if (cur.startsWith("|===") || (attr && cur.startsWith("|==="))) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith("|===")) body.push(lines[i++]!);
      i++;
      blocks.push(adocTable(body, attr, losses, footnoteDefs));
      continue;
    }
    if ((m = /^image::([^\s[]+)\[([^\]]*)\]\s*$/.exec(cur))) {
      blocks.push({ kind: "para", children: [
        { kind: "image", src: m[1]!, alt: m[2]!.split(",")[0]!.trim() }] });
      i++; continue;
    }
    if (/^(include|ifdef|ifndef|endif)::/.test(cur)) {
      blocks.push({ kind: "raw", lang: "asciidoc", source: cur });
      i++; continue;
    }
    if ((m = /^(NOTE|TIP|IMPORTANT|WARNING|CAUTION):\s+(.*)$/.exec(cur))) {
      losses.t1("asciidoc/admonition", `${m[1]} admonition bridged as block quote`);
      blocks.push({ kind: "quote", blocks: [{ kind: "para", children: [
        { kind: "strong", children: [{ kind: "text", text: m[1]! }] },
        { kind: "text", text: ": " },
        ...adocInlines(m[2]!, losses, footnoteDefs)] }] });
      i++; continue;
    }
    if (/^(\*+|-|\.+|\d+\.)\s+/.test(cur)) {
      const [list, next] = adocList(lines, i, losses, footnoteDefs);
      blocks.push(list); i = next; continue;
    }
    // description list: term:: definition (consecutive)
    if (/^[^:]{1,60}::\s+\S/.test(cur) &&
        !/^(https?|link|image|footnote|stem|include):/.test(cur)) {
      const items: DocListItem[] = [];
      while (i < lines.length) {
        const dm = /^([^:]{1,60})::\s+([\s\S]+)$/.exec(lines[i]!.trim());
        if (!dm || /^(https?|link|image|footnote|stem|include):/.test(dm[1]!))
          break;
        items.push({ blocks: [{ kind: "para", children: [
          { kind: "strong",
            children: adocInlines(dm[1]!.trim(), losses, footnoteDefs) },
          { kind: "text", text: ": " },
          ...adocInlines(dm[2]!.trim(), losses, footnoteDefs)] }] });
        i++;
      }
      losses.t1("asciidoc/description",
        "description list bridged as bullet list");
      blocks.push({ kind: "list", ordered: false, items });
      continue;
    }
    // paragraph
    const para: string[] = [cur];
    i++;
    while (i < lines.length && lines[i]!.trim() &&
           !/^(={1,6})\s+/.test(lines[i]!.trim()) &&
           !/^(\*+|-|\.+|\d+\.)\s+/.test(lines[i]!.trim()) &&
           !/^\[.*\]$/.test(lines[i]!.trim()) &&
           !/^image::/.test(lines[i]!.trim()) &&
           !/^\.[^\s.]/.test(lines[i]!.trim()) &&
           !/^(NOTE|TIP|IMPORTANT|WARNING|CAUTION):\s/.test(lines[i]!.trim()) &&
           !lines[i]!.trim().startsWith("|===")) {
      para.push(lines[i]!.trim()); i++;
    }
    const text = para.join(" ");
    const desc = /^([^:]{1,60})::\s+(.*)$/.exec(text);
    if (desc && !/^(https?|link|image|footnote|stem)/.test(desc[1]!)) {
      losses.t1("asciidoc/description", "description list bridged as bullet list");
      blocks.push({ kind: "list", ordered: false, items: [{ blocks: [
        { kind: "para", children: [
          { kind: "strong", children: adocInlines(desc[1]!, losses, footnoteDefs) },
          { kind: "text", text: ": " },
          ...adocInlines(desc[2]!, losses, footnoteDefs)] }] }] });
      continue;
    }
    if (para.some((l) => l.endsWith(" +"))) {
      const out: DocInline[] = [];
      let segment: string[] = [];
      const flushSegment = () => {
        if (segment.length) out.push(...adocInlines(segment.join(" "), losses, footnoteDefs));
        segment = [];
      };
      for (const l of para) {
        if (l.endsWith(" +")) { segment.push(l.slice(0, -2)); flushSegment(); out.push({ kind: "break" }); }
        else segment.push(l);
      }
      flushSegment();
      blocks.push({ kind: "para", children: normalizeInlines(out) });
      continue;
    }
    blocks.push({ kind: "para", children: adocInlines(text, losses, footnoteDefs) });
  }
  return blocks;
}

function adocTable(body: string[], attr: string | null,
    losses: Losses, footnoteDefs: DocBlock[]): DocBlock {
  const hasHeader = !!attr && /header/.test(attr);
  const colsAttr = attr ? /cols\s*=\s*"?([^",]+(?:,[^"]*)?)"?/.exec(attr) : null;
  const attrCols = colsAttr
    ? (/^\d+$/.test(colsAttr[1]!.trim())
        ? parseInt(colsAttr[1]!, 10)
        : colsAttr[1]!.split(",").filter((x) => x.trim()).length)
    : 0;
  const rows: DocInline[][][] = [];
  let current: DocInline[][] = [];
  let cols = attrCols;
  const flushRow = () => { if (current.length) { rows.push(current); current = []; } };
  for (const l of body) {
    const t = l.trim();
    if (!t) { flushRow(); continue; }
    if (!t.startsWith("|")) {
      // continuation of last cell
      if (current.length) {
        const last = current[current.length - 1]!;
        last.push({ kind: "text", text: ` ${t}` });
      }
      continue;
    }
    const cells = t.slice(1).split("|").map((c) => c.trim());
    let pendingSpan = 1;
    for (const cell of cells) {
      const spanM = /^(?:\d+)?\.(\d+)\+$/.exec(cell) ??
        /^(\d+)\+$/.exec(cell);
      if (spanM) { pendingSpan = parseInt(spanM[1]!, 10) || 1; continue; }
      current.push(adocInlines(cell, losses, footnoteDefs));
      if (pendingSpan > 1) {
        losses.t1("asciidoc/table-span",
          "cell span bridged with empty filler cells");
        for (let k = 1; k < pendingSpan; k++) current.push([]);
        pendingSpan = 1;
      }
      if (cols && current.length >= cols) flushRow();
    }
    if (!cols && rows.length === 0 && current.length) {
      // first row width unknown until blank line or header attr; assume
      // one source line = one row when it has multiple cells
      if (cells.length > 1) { cols = cells.length; flushRow(); }
    }
  }
  flushRow();
  if (hasHeader && rows.length) return { kind: "table", header: rows[0], rows: rows.slice(1) };
  return { kind: "table", rows };
}

function adocList(lines: string[], start: number,
    losses: Losses, footnoteDefs: DocBlock[]): [DocBlock, number] {
  const first = /^(\*+|-|\.+|\d+\.)\s+/.exec(lines[start]!.trim())!;
  const marker = first[1]!;
  const ordered = marker.startsWith(".") || /\d/.test(marker);
  const startNum = /^\d+/.test(marker) ? parseInt(marker, 10) : undefined;
  const items: DocListItem[] = [];
  let i = start;
  const itemRe = new RegExp(
    `^${marker.replace(/[*+.]/g, "\\$&")}\\s+(.*)$`);
  const anyItem = /^(\*+|-|\.+|\d+\.)\s+/;
  while (i < lines.length) {
    const m = itemRe.exec(lines[i]!.trim());
    if (!m) break;
    const body = [m[1]!];
    i++;
    while (i < lines.length && !itemRe.test(lines[i]!.trim())) {
      if (!lines[i]!.trim()) {
        const next = lines[i + 1]?.trim() ?? "";
        const deeper = next.startsWith(marker + marker[0]!) &&
          anyItem.test(next);
        if (deeper) { i++; continue; }
        break;
      }
      const t = lines[i]!.trim();
      if (anyItem.test(t) && !t.startsWith(marker)) {
        // nested list: keep marker, dedent handled by recursion
        body.push(t); i++;
        while (i < lines.length && lines[i]!.trim() && anyItem.test(lines[i]!.trim()) &&
               !itemRe.test(lines[i]!.trim())) body.push(lines[i++]!.trim());
        continue;
      }
      if (t === "+") { i++; continue; } // list continuation marker
      body.push(t); i++;
    }
    let checked: boolean | undefined;
    const task = /^\[([ xX*])\]\s+(.*)$/.exec(body[0]!);
    if (task) { checked = task[1]!.toLowerCase() === "x" || task[1] === "*"; body[0] = task[2]!; }
    items.push({ blocks: adocBlocks(body, losses, footnoteDefs), checked });
    let j = i;
    while (j < lines.length && !lines[j]!.trim()) j++;
    if (j < lines.length && itemRe.test(lines[j]!.trim())) i = j;
    else break;
  }
  return [{ kind: "list", ordered, start: startNum && startNum !== 1 ? startNum : undefined, items }, i];
}

function emitAsciiDoc(blocksIn: DocBlock[], losses: Losses): string {
  const c = ctx("asciidoc", losses, blocksIn);
  const blocks = proseBlocks(blocksIn, c);
  const fmt: InlineFmt = {
    text: adocEscape,
    strong: (s) => `**${s}**`,
    emphasis: (s) => `_${s}_`,
    strike: (s) => `[line-through]#${s}#`,
    code: (s) => `\`${s}\``,
    link: (href, inner, title) => {
      if (title) losses.t1("asciidoc/link-title", "link title dropped in AsciiDoc");
      return inner === adocEscape(href) ? `${href}[${href}]` : `link:${href}[${inner}]`;
    },
    image: (src, alt, title) => {
      if (title) losses.t1("asciidoc/image-title", "image title dropped in AsciiDoc");
      return `image:${src}[${alt}]`;
    },
    math: (tex) => `stem:[${tex}]`,
    footnoteRef: (id) => {
      if (!/^fn\d+$/.test(id))
        losses.t1("asciidoc/footnote-id", `footnote id "${id}" is not preserved in asciidoc; renumbered on re-lift`);
      const inlines = footnoteInlines(id, c);
      return inlines ? `footnote:[${inlineStr(inlines, fmt, c)}]` : `footnote:[${id}]`;
    },
    break: " +\n",
  };
  const inl = (n: DocInline[]) => inlineStr(n, fmt, c);
  const render = (bs: DocBlock[], listDepth = 0): string[] => bs.flatMap((b): string[] => {
    switch (b.kind) {
      case "meta":
        return [Object.entries(b.entries)
          .map(([k, v]) => `:${k}: ${Array.isArray(v) ? v.map(String).join(", ") : String(v)}`)
          .join("\n")];
      case "heading": {
        if (b.attrs && Object.keys(b.attrs).length)
          losses.t1("asciidoc/heading-attrs",
            `heading attributes dropped (${Object.keys(b.attrs).join(", ")})`);
        return [`${"=".repeat(Math.min(6, b.level))} ${inl(b.children)}`];
      }
      case "para": {
        if (b.children.length === 1 && b.children[0]!.kind === "image") {
          const img = b.children[0]!;
          return [`image::${img.src}[${img.alt}]`];
        }
        return [inl(b.children)];
      }
      case "hr": return ["'''"];
      case "code":
        return [`${b.lang ? `[source,${b.lang}]\n` : ""}----\n${b.text}\n----`];
      case "math": return [`[stem]\n++++\n${b.tex}\n++++`];
      case "quote": return [`____\n${render(b.blocks).join("\n\n")}\n____`];
      case "list": return [b.items.map((item, idx) => {
        const marker = b.ordered
          ? (b.start && b.start !== 1 && idx === 0 ? `${b.start}.` : ".".repeat(listDepth + 1))
          : "*".repeat(listDepth + 1);
        const check = item.checked === undefined ? "" : item.checked ? "[x] " : "[ ] ";
        const body = item.blocks.map((x) =>
          x.kind === "list" ? render([x], listDepth + 1)[0]! : render([x])[0]!)
          .join(item.blocks.some((x) => x.kind === "list") ? "\n" : "\n\n");
        return `${marker} ${check}${body}`;
      }).join("\n")];
      case "table": {
        if (b.align?.some((a) => a && a !== "left"))
          losses.t1("asciidoc/table-align", "table alignment dropped in AsciiDoc");
        const cols = Math.max(b.header?.length ?? 0, ...b.rows.map((r) => r.length), 0);
        const row = (cells: DocInline[][]) =>
          `| ${Array.from({ length: cols }, (_, k) =>
            cells[k] ? inl(cells[k]!) : "").join(" | ")}`;
        const lines = [
          ...(b.header ? ['[options="header"]'] : []),
          "|===",
          ...(b.header ? [row(b.header), ""] : []),
          ...b.rows.map(row),
          "|===",
        ];
        return [lines.join("\n")];
      }
      case "footnoteDef": return [];
      case "comment": return [`// ${b.text.replace(/\n/g, "\n// ")}`];
      case "raw": {
        const v = rawVerbatim(b.lang, b.source, "asciidoc", losses);
        return [v ?? `// slop T2 raw ${b.lang}: ${b.source.replace(/\n/g, "\n// ")}`];
      }
      default: return [adocEscape(blockPlainText(b))];
    }
  });
  // meta attributes belong in the document header: right after a leading
  // level-1 title, otherwise first. render() order already has meta where
  // it was; lift accepts attributes after title or at top.
  return render(blocks).join("\n\n") + "\n";
}

// ------------------------------------------------------------------ Org-mode
const orgEscape = (s: string) => s.replace(/([\\[\]])/g, "\\$1");
const IMAGE_EXT = /\.(png|jpe?g|gif|svg|webp|bmp|tiff?)$/i;

function orgInlineCfg(losses: Losses, footnoteDefs: DocBlock[]): InlineCfg {
  let fnCount = 0;
  return {
    lang: "org", losses, escape: "\\",
    strong: ["*"], em: ["/", "_"], strike: ["+"], code: ["=", "~"],
    math: [["\\[", "\\]"], ["\\(", "\\)"], ["$$", "$$"], ["$", "$"]],
    footnoteDefs,
    special(src, pos, parse) {
      const rest = src.slice(pos);
      let m: RegExpExecArray | null;
      if ((m = /^\[fn:([^\]:]+)\]/.exec(rest)))
        return { nodes: [{ kind: "footnoteRef", id: m[1]! }], end: pos + m[0].length };
      if ((m = /^\[fn::/.exec(rest))) {
        const b = bracket(src, pos);
        if (b) {
          const id = `fn${++fnCount}`;
          footnoteDefs.push({ kind: "footnoteDef", id,
            blocks: [{ kind: "para", children: parse(b.inner.slice(4)) }] });
          return { nodes: [{ kind: "footnoteRef", id }], end: b.end };
        }
      }
      if (rest.startsWith("[[")) {
        const close = src.indexOf("]]", pos + 2);
        if (close > 0) {
          const inner = src.slice(pos + 2, close);
          const sep = inner.indexOf("][");
          let href = (sep >= 0 ? inner.slice(0, sep) : inner).replace(/^file:/, "");
          let defaultLabel = href;
          if (href.startsWith("*")) {
            losses.t1("org/heading-link",
              `heading link [[${href}]] bridged as link to #${href.slice(1)}`);
            defaultLabel = href.slice(1);
            href = `#${href.slice(1)}`;
          }
          const label = sep >= 0 ? inner.slice(sep + 2) : defaultLabel;
          if (IMAGE_EXT.test(href))
            return { nodes: [{ kind: "image", src: href, alt: label ?? "" }],
              end: close + 2 };
          return { nodes: [{ kind: "link", href,
            children: label ? parse(label) : [{ kind: "text", text: href }] }],
            end: close + 2 };
        }
      }
      if ((m = /^<<<([^>]+)>>>/.exec(rest))) {
        losses.t1("org/radio-target",
          `radio target <<<${m[1]}>>> bridged as plain text`);
        return { nodes: [{ kind: "text", text: m[1]! }],
          end: pos + m[0].length };
      }
      if ((m = /^<<([^>]+)>>/.exec(rest))) {
        losses.t1("org/target",
          `target <<${m[1]}>> bridged as plain text`);
        return { nodes: [{ kind: "text", text: m[1]! }],
          end: pos + m[0].length };
      }
      if ((m = /^https?:\/\/[^\s[\]()]+/.exec(rest)))
        return { nodes: [{ kind: "link", href: m[0],
          children: [{ kind: "text", text: m[0] }] }], end: pos + m[0].length };
      return null;
    },
  };
}
const orgInlines = (s: string, losses: Losses, defs: DocBlock[] = []) =>
  parseInlines(s, orgInlineCfg(losses, defs));

function liftOrg(src: string, losses: Losses): DocBlock[] {
  const footnoteDefs: DocBlock[] = [];
  const blocks = orgBlocks(src.replace(/\r\n?/g, "\n").split("\n"), losses, footnoteDefs);
  blocks.push(...footnoteDefs);
  return blocks;
}

function orgBlocks(lines: string[], losses: Losses, footnoteDefs: DocBlock[]): DocBlock[] {
  const blocks: DocBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) { i++; continue; }
    let m: RegExpExecArray | null;
    if ((m = /^#\+([A-Za-z_]+):\s*(.*)$/.exec(trimmed)) &&
        !/^(BEGIN|END)_/.test(m[1]!.toUpperCase())) {
      const key = m[1]!.toLowerCase();
      if (["options", "startup", "property", "tblfm", "name",
           "attr_html", "attr_latex", "bind", "macro"].includes(key)) {
        losses.t1(`org/${key}`, `#+${m[1]}: is export configuration; dropped`);
        i++; continue;
      }
      if (key === "caption") {
        losses.t1("org/caption", "#+CAPTION: bridged as paragraph");
        blocks.push({ kind: "para", children: orgInlines(m[2]!, losses, footnoteDefs) });
        i++; continue;
      }
      const entries: Record<string, DocData> = { [key]: m[2]!.trim() };
      i++;
      while (i < lines.length &&
             (m = /^#\+([A-Za-z_]+):\s*(.*)$/.exec(lines[i]!.trim())) &&
             !/^(BEGIN|END)_/.test(m[1]!.toUpperCase()) &&
             !["options", "startup", "property", "caption", "tblfm", "name",
               "attr_html", "attr_latex", "bind", "macro"]
               .includes(m[1]!.toLowerCase())) {
        entries[m[1]!.toLowerCase()] = m[2]!.trim();
        i++;
      }
      blocks.push({ kind: "meta", entries });
      continue;
    }
    if ((m = /^#\+BEGIN_([A-Za-z]+)\s*(.*)$/i.exec(trimmed))) {
      const kind = m[1]!.toUpperCase();
      const arg = m[2]!.trim();
      const body: string[] = [];
      i++;
      while (i < lines.length &&
             !new RegExp(`^#\\+END_${kind}\\s*$`, "i").test(lines[i]!.trim()))
        body.push(lines[i++]!);
      i++;
      if (kind === "SRC" || kind === "EXAMPLE")
        blocks.push({ kind: "code", lang: arg.split(/\s/)[0] || undefined,
          text: body.join("\n") });
      else if (kind === "QUOTE")
        blocks.push({ kind: "quote", blocks: orgBlocks(body, losses, footnoteDefs) });
      else if (kind === "COMMENT")
        blocks.push({ kind: "comment", text: body.join("\n") });
      else if (kind === "CENTER" || kind === "VERSE") {
        losses.t1(`org/${kind.toLowerCase()}`, `${kind} block bridged as block quote`);
        if (kind === "VERSE") {
          const children: DocInline[] = [];
          body.forEach((l, idx) => {
            if (idx) children.push({ kind: "break" });
            children.push(...orgInlines(l.trim(), losses, footnoteDefs));
          });
          blocks.push({ kind: "quote",
            blocks: [{ kind: "para", children: normalizeInlines(children) }] });
        } else
          blocks.push({ kind: "quote", blocks: orgBlocks(body, losses, footnoteDefs) });
      } else if (kind === "EXPORT") {
        const backend = arg.split(/\s/)[0]?.toLowerCase() ?? "";
        losses.t1("org/export",
          `export block (${backend || "?"}) kept raw`);
        blocks.push({ kind: "raw",
          lang: backend === "html" ? "html" : "org",
          source: body.join("\n") });
      } else
        blocks.push({ kind: "raw", lang: "org",
          source: `#+BEGIN_${kind}${arg ? ` ${arg}` : ""}\n${body.join("\n")}\n#+END_${kind}` });
      continue;
    }
    if (/^#\s/.test(trimmed) || trimmed === "#") {
      const text = trimmed.replace(/^#\s?/, "");
      const meta = readMetaComment(text);
      blocks.push(meta ? { kind: "meta", entries: meta } : { kind: "comment", text });
      i++; continue;
    }
    if ((m = /^(\*{1,6})\s+(.*)$/.exec(line))) {
      let title = m[2]!.trim();
      const todo = /^(TODO|DONE|NEXT|WAITING|CANCELLED)\s+/.exec(title);
      if (todo) {
        losses.t1("org/todo", `TODO keyword ${todo[1]} dropped from heading`);
        title = title.slice(todo[0].length);
      }
      const priority = /^\[#([A-Z])\]\s+/.exec(title);
      if (priority) {
        losses.t1("org/priority", `priority [#${priority[1]}] dropped`);
        title = title.slice(priority[0].length);
      }
      const tags = /\s+:([A-Za-z0-9_@:]+):\s*$/.exec(title);
      if (tags) {
        losses.t1("org/tags", `heading tags :${tags[1]}: dropped`);
        title = title.slice(0, tags.index).trim();
      }
      blocks.push({ kind: "heading", level: m[1]!.length,
        children: orgInlines(title, losses, footnoteDefs) });
      i++; continue;
    }
    if (/^-{5,}\s*$/.test(trimmed)) { blocks.push({ kind: "hr" }); i++; continue; }
    if ((m = /^\[fn:([^\]]+)\]\s*(.*)$/.exec(trimmed))) {
      const body = [m[2]!];
      i++;
      while (i < lines.length && lines[i]!.trim() &&
             !/^(\*{1,6})\s+/.test(lines[i]!) && !/^\[fn:/.test(lines[i]!.trim()))
        body.push(lines[i++]!.trim());
      blocks.push({ kind: "footnoteDef", id: m[1]!,
        blocks: [{ kind: "para",
          children: orgInlines(body.join(" "), losses, footnoteDefs) }] });
      continue;
    }
    if (trimmed.startsWith("|")) {
      const tableLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith("|"))
        tableLines.push(lines[i++]!.trim());
      blocks.push(orgTable(tableLines, losses, footnoteDefs));
      continue;
    }
    if (/^\\\[\s*$/.test(trimmed) || /^\$\$\s*$/.test(trimmed)) {
      const closer = trimmed.startsWith("\\") ? "\\]" : "$$";
      const body: string[] = [];
      i++;
      while (i < lines.length && lines[i]!.trim() !== closer) body.push(lines[i++]!);
      i++;
      blocks.push({ kind: "math", tex: body.join("\n").trim() });
      continue;
    }
    if (/^(\s*)([-+]|\d+[.)])\s+/.test(line)) {
      const [list, next] = orgList(lines, i, losses, footnoteDefs);
      blocks.push(list); i = next; continue;
    }
    if (/^(SCHEDULED|DEADLINE|CLOSED):/.test(trimmed)) {
      losses.t1("org/planning",
        `planning line bridged as paragraph: ${trimmed.slice(0, 60)}`);
      blocks.push({ kind: "para",
        children: orgInlines(trimmed, losses, footnoteDefs) });
      i++; continue;
    }
    if (/^:[A-Za-z]+:\s*$/.test(trimmed)) {
      // drawer
      const drawerName = trimmed.slice(1, -1).toUpperCase();
      const body = [trimmed];
      i++;
      while (i < lines.length && !/^:END:\s*$/i.test(lines[i]!.trim()))
        body.push(lines[i++]!.trim());
      if (i < lines.length) body.push(lines[i++]!.trim());
      if (drawerName === "PROPERTIES") {
        const entries: Record<string, DocData> = {};
        for (const l of body.slice(1, -1)) {
          const pm = /^:([^:]+):\s*(.*)$/.exec(l);
          if (pm) entries[pm[1]!.toLowerCase()] = pm[2]!.trim();
        }
        losses.t1("org/properties",
          "PROPERTIES drawer bridged as metadata");
        if (Object.keys(entries).length)
          blocks.push({ kind: "meta", entries });
      } else {
        losses.t1("org/drawer", `${drawerName} drawer kept raw`);
        blocks.push({ kind: "raw", lang: "org", source: body.join("\n") });
      }
      continue;
    }
    const para: string[] = [trimmed];
    i++;
    while (i < lines.length && lines[i]!.trim() &&
           !/^(\*{1,6})\s+/.test(lines[i]!) &&
           !/^#\+/.test(lines[i]!.trim()) &&
           !lines[i]!.trim().startsWith("|") &&
           !/^(\s*)([-+]|\d+[.)])\s+/.test(lines[i]!)) {
      para.push(lines[i]!.trim()); i++;
    }
    if (para.some((l) => l.endsWith("\\\\"))) {
      const out: DocInline[] = [];
      let segment: string[] = [];
      const flushSegment = () => {
        if (segment.length) out.push(...orgInlines(segment.join(" "), losses, footnoteDefs));
        segment = [];
      };
      for (const l of para) {
        if (l.endsWith("\\\\")) { segment.push(l.slice(0, -2)); flushSegment(); out.push({ kind: "break" }); }
        else segment.push(l);
      }
      flushSegment();
      blocks.push({ kind: "para", children: normalizeInlines(out) });
      continue;
    }
    blocks.push({ kind: "para",
      children: orgInlines(para.join(" "), losses, footnoteDefs) });
  }
  return blocks;
}

function orgTable(tableLines: string[], losses: Losses,
    footnoteDefs: DocBlock[]): DocBlock {
  let header: DocInline[][] | undefined;
  const rows: DocInline[][][] = [];
  tableLines.forEach((l, idx) => {
    if (/^\|[-+|]+\|?$/.test(l)) {
      if (idx === 1 && rows.length === 1 && !header) header = rows.pop();
      return;
    }
    const cells = l.replace(/^\|/, "").replace(/\|$/, "").split("|")
      .map((c) => orgInlines(c.trim(), losses, footnoteDefs));
    rows.push(cells);
  });
  return { kind: "table", header, rows };
}

function orgList(lines: string[], start: number,
    losses: Losses, footnoteDefs: DocBlock[]): [DocBlock, number] {
  const first = /^(\s*)([-+]|\d+[.)])\s+/.exec(lines[start]!)!;
  const baseIndent = first[1]!.length;
  const ordered = /\d/.test(first[2]!);
  const startNum = ordered ? parseInt(first[2]!, 10) : undefined;
  const items: DocListItem[] = [];
  let i = start;
  const itemRe = new RegExp(`^ {${baseIndent}}([-+]|\\d+[.)])\\s+(.*)$`);
  while (i < lines.length) {
    const m = itemRe.exec(lines[i]!);
    if (!m || /\d/.test(m[1]!) !== ordered) break;
    const body = [m[2]!];
    i++;
    while (i < lines.length) {
      const l = lines[i]!;
      if (!l.trim()) {
        const next = lines[i + 1];
        if (next?.trim() && (next.length - next.trimStart().length) > baseIndent &&
            !itemRe.test(next)) { body.push(""); i++; continue; }
        break;
      }
      if (itemRe.test(l)) break;
      const indent = l.length - l.trimStart().length;
      if (indent > baseIndent) { body.push(l.slice(baseIndent + 2)); i++; continue; }
      break;
    }
    let checked: boolean | undefined;
    const task = /^\[([ Xx-])\]\s+(.*)$/.exec(body[0]!);
    if (task) {
      checked = task[1]!.toLowerCase() === "x";
      if (task[1] === "-")
        losses.t1("org/checkbox-partial",
          "partial checkbox [-] bridged as unchecked");
      body[0] = task[2]!;
    }
    const desc = /^([^:]{1,60}) ::\s+(.*)$/.exec(body[0]!);
    if (desc && body.length === 1) {
      losses.t1("org/description", "description list item bridged as bold term");
      body[0] = `*${desc[1]}*: ${desc[2]}`;
    }
    items.push({ blocks: orgBlocks(body, losses, footnoteDefs), checked });
    let j = i;
    while (j < lines.length && !lines[j]!.trim()) j++;
    if (j < lines.length && itemRe.test(lines[j]!) &&
        /\d/.test(itemRe.exec(lines[j]!)![1]!) === ordered) i = j;
    else break;
  }
  return [{ kind: "list", ordered, start: startNum && startNum !== 1 ? startNum : undefined, items }, i];
}

function emitOrg(blocksIn: DocBlock[], losses: Losses): string {
  const c = ctx("org", losses, blocksIn);
  const blocks = proseBlocks(blocksIn, c);
  const fmt: InlineFmt = {
    text: orgEscape,
    strong: (s) => `*${s}*`,
    emphasis: (s) => `/${s}/`,
    strike: (s) => `+${s}+`,
    code: (s) => s.includes("=") ? `~${s}~` : `=${s}=`,
    link: (href, inner, title) => {
      if (title) losses.t1("org/link-title", "link title dropped in Org");
      return inner === orgEscape(href) ? `[[${href}]]` : `[[${href}][${inner}]]`;
    },
    image: (src, alt, title) => {
      if (title) losses.t1("org/image-title", "image title dropped in Org");
      return alt ? `[[${src}][${alt}]]` : `[[${src}]]`;
    },
    math: (tex) => `$${tex}$`,
    footnoteRef: (id) => `[fn:${id}]`,
    break: "\\\\\n",
  };
  const inl = (n: DocInline[]) => inlineStr(n, fmt, c);
  const render = (bs: DocBlock[]): string[] => bs.flatMap((b): string[] => {
    switch (b.kind) {
      case "meta":
        return [Object.entries(b.entries)
          .map(([k, v]) => `#+${k.toUpperCase()}: ${Array.isArray(v) ? v.map(String).join(", ") : String(v)}`)
          .join("\n")];
      case "heading": {
        if (b.attrs && Object.keys(b.attrs).length)
          losses.t1("org/heading-attrs",
            `heading attributes dropped (${Object.keys(b.attrs).join(", ")})`);
        return [`${"*".repeat(Math.min(6, b.level))} ${inl(b.children)}`];
      }
      case "para": return [inl(b.children)];
      case "hr": return ["-----"];
      case "code":
        return [`#+BEGIN_SRC${b.lang ? ` ${b.lang}` : ""}\n${b.text}\n#+END_SRC`];
      case "math": return [`\\[\n${b.tex}\n\\]`];
      case "quote": return [`#+BEGIN_QUOTE\n${render(b.blocks).join("\n\n")}\n#+END_QUOTE`];
      case "list": return [b.items.map((item, idx) => {
        const marker = b.ordered ? `${(b.start ?? 1) + idx}.` : "-";
        const check = item.checked === undefined ? "" : item.checked ? "[X] " : "[ ] ";
        const body = render(item.blocks)
          .join(item.blocks.some((x) => x.kind === "list") ? "\n" : "\n\n");
        return `${marker} ${check}${body.replace(/\n/g, "\n  ")}`;
      }).join("\n")];
      case "table": {
        if (b.align?.some((a) => a && a !== "left"))
          losses.t1("org/table-align", "table alignment dropped in Org");
        const cols = Math.max(b.header?.length ?? 0, ...b.rows.map((r) => r.length), 0);
        const row = (cells: DocInline[][]) =>
          `| ${Array.from({ length: cols }, (_, k) =>
            cells[k] ? inl(cells[k]!) : "").join(" | ")} |`;
        const sep = `|${Array.from({ length: cols }, () => "---").join("+")}|`;
        return [[
          ...(b.header ? [row(b.header), sep] : []),
          ...b.rows.map(row),
        ].join("\n")];
      }
      case "footnoteDef":
        return [`[fn:${b.id}] ${render(b.blocks).join("\n\n")}`];
      case "comment": return [`# ${b.text.replace(/\n/g, "\n# ")}`];
      case "raw": {
        const v = rawVerbatim(b.lang, b.source, "org", losses);
        return [v ?? `# slop T2 raw ${b.lang}: ${b.source.replace(/\n/g, "\n# ")}`];
      }
      default: return [orgEscape(blockPlainText(b))];
    }
  });
  return render(blocks).join("\n\n") + "\n";
}

// ----------------------------------------------------------------- CSS / SCSS
function liftStylesheet(src: string, lang: "css" | "scss", losses: Losses): DocBlock[] {
  let i = 0;
  const n = src.length;
  const parseBlocks = (nested: boolean): DocBlock[] => {
    const blocks: DocBlock[] = [];
    const declarations: { prop: string; value: string }[] = [];
    const flushDecls = () => {
      // declarations inside a rule body are collected by the caller via
      // a sentinel: they are returned as a rule with empty selector
      if (declarations.length) {
        blocks.push({ kind: "rule", selector: "", declarations: [...declarations] });
        declarations.length = 0;
      }
    };
    while (i < n) {
      // whitespace + comments
      while (i < n && /\s/.test(src[i]!)) i++;
      if (i >= n) break;
      if (src.startsWith("/*", i)) {
        const end = src.indexOf("*/", i + 2);
        const text = src.slice(i + 2, end < 0 ? n : end).trim()
          .split("\n").map((l) => l.trim()).join("\n");
        i = end < 0 ? n : end + 2;
        const meta = readMetaComment(text);
        flushDecls();
        blocks.push(meta ? { kind: "meta", entries: meta } : { kind: "comment", text });
        continue;
      }
      if (lang === "scss" && src.startsWith("//", i)) {
        const end = src.indexOf("\n", i);
        const text = src.slice(i + 2, end < 0 ? n : end).trim();
        i = end < 0 ? n : end + 1;
        const meta = readMetaComment(text);
        flushDecls();
        blocks.push(meta ? { kind: "meta", entries: meta } : { kind: "comment", text });
        continue;
      }
      if (src[i] === "}") { i++; if (nested) break; continue; }
      // read prelude up to { ; or } at depth 0
      const start = i;
      let depth = 0, inS = false, inD = false;
      while (i < n) {
        const c = src[i]!;
        if (inD) { if (c === "\\") i++; else if (c === '"') inD = false; }
        else if (inS) { if (c === "'") inS = false; }
        else if (c === '"') inD = true;
        else if (c === "'") inS = true;
        else if (c === "(" || c === "[") depth++;
        else if (c === ")" || c === "]") depth--;
        else if (c === "#" && src[i + 1] === "{") {
          // SCSS interpolation #{...} is part of the prelude
          let d = 1; i += 2;
          while (i < n && d > 0) {
            if (src[i] === "{") d++;
            else if (src[i] === "}") d--;
            i++;
          }
          continue;
        }
        else if (depth === 0 && (c === "{" || c === ";" || c === "}")) break;
        i++;
      }
      const prelude = src.slice(start, i).trim().replace(/\s+/g, " ");
      const term = src[i];
      if (term === ";") {
        i++;
        if (!prelude) continue;
        const varM = /^\$([\w-]+)\s*:\s*([\s\S]+)$/.exec(prelude);
        if (lang === "scss" && varM) {
          flushDecls();
          blocks.push({ kind: "var", name: varM[1]!, value: varM[2]!.trim() });
          continue;
        }
        if (prelude.startsWith("@")) {
          if (/^@(mixin|function|include|extend|if|else|for|each|while|return|debug|warn|error|use|forward)\b/.test(prelude)) {
            flushDecls();
            blocks.push({ kind: "raw", lang: "scss", source: `${prelude};` });
          } else {
            flushDecls();
            blocks.push({ kind: "rule", selector: prelude, declarations: [], statement: true });
          }
          continue;
        }
        const decl = /^([-\w]+)\s*:\s*([\s\S]+)$/.exec(prelude);
        if (decl && nested) {
          declarations.push({ prop: decl[1]!, value: decl[2]!.trim().replace(/\s+/g, " ") });
          continue;
        }
        if (decl && !nested)
          losses.t1(`${lang}/declaration`, `top-level declaration ${prelude} kept as raw`);
        flushDecls();
        blocks.push({ kind: "raw", lang, source: `${prelude};` });
        continue;
      }
      if (term === "{") {
        i++;
        if (/^@(mixin|function|if|else|for|each|while|at-root)\b/.test(prelude)) {
          // capture balanced body verbatim
          let d = 1;
          const bodyStart = i;
          while (i < n && d > 0) {
            if (src[i] === "{") d++;
            else if (src[i] === "}") { d--; if (!d) break; }
            i++;
          }
          const body = src.slice(bodyStart, i);
          i++; // closing }
          flushDecls();
          blocks.push({ kind: "raw", lang: "scss",
            source: `${prelude} {${body}}` });
          continue;
        }
        const inner = parseBlocks(true);
        const decls: { prop: string; value: string }[] = [];
        const children: DocBlock[] = [];
        for (const b of inner) {
          if (b.kind === "rule" && b.selector === "") decls.push(...b.declarations);
          else children.push(b);
        }
        flushDecls();
        blocks.push({ kind: "rule", selector: prelude, declarations: decls,
          children: children.length ? children : undefined });
        continue;
      }
      // } or EOF with pending prelude (last declaration without ;)
      if (prelude) {
        const decl = /^([-\w]+)\s*:\s*([\s\S]+)$/.exec(prelude);
        if (decl && nested)
          declarations.push({ prop: decl[1]!, value: decl[2]!.trim().replace(/\s+/g, " ") });
        else if (prelude) {
          flushDecls();
          blocks.push({ kind: "raw", lang, source: prelude });
        }
      }
      if (term === "}") { i++; if (nested) break; }
    }
    flushDecls();
    return blocks;
  };
  const top = parseBlocks(false);
  if (lang !== "scss") return top;
  // ---- SCSS mixin/include/extend expansion (same-file, honest subset)
  type Mixin = { params: { name: string; def?: string }[]; body: DocBlock[] };
  const mixins = new Map<string, Mixin>();
  const vars = new Map<string, string>();
  for (const b of top) {
    if (b.kind === "var") vars.set(b.name, b.value);
    if (b.kind === "raw") {
      const mm = /^@mixin\s+([\w-]+)\s*(?:\(([^)]*)\))?\s*\{([\s\S]*)\}$/
        .exec(b.source.trim());
      if (mm) {
        const params = (mm[2] ?? "").split(",").map((x) => x.trim())
          .filter(Boolean).map((x) => {
            const pm = /^\$([\w-]+)\s*(?::\s*([\s\S]+))?$/.exec(x);
            return { name: pm?.[1] ?? x, def: pm?.[2]?.trim() };
          });
        const wrapped = liftStylesheet(
          `__slop_mixin__ {${mm[3]!}}`, "scss", losses);
        const holder = wrapped.find((b) => b.kind === "rule");
        mixins.set(mm[1]!, { params,
          body: holder?.kind === "rule"
            ? [{ kind: "rule", selector: "",
                declarations: holder.declarations },
               ...(holder.children ?? [])]
            : [] });
      }
    }
  }

  // ---- SCSS functions / control flow / arithmetic (same-file subset)
  type ScssFn = { params: { name: string; def?: string }[]; body: string };
  const scssFns = new Map<string, ScssFn>();
  const parseParams = (src: string) => splitScssArgs(src).map((x) => {
    const pm = /^\$([\w-]+)\s*(?::\s*([\s\S]+))?$/.exec(x.trim());
    return { name: pm?.[1] ?? x.trim(), def: pm?.[2]?.trim() };
  }).filter((x) => x.name);
  function splitScssArgs(src: string): string[] {
    const out: string[] = [];
    let depth = 0, cur = "", quote = "";
    for (let k = 0; k < src.length; k++) {
      const c = src[k]!;
      if (quote) { cur += c; if (c === quote) quote = ""; continue; }
      if (c === '"' || c === "'") { quote = c; cur += c; continue; }
      if ("([{".includes(c)) depth++;
      if (")]}".includes(c)) depth--;
      if (c === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
      cur += c;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }
  for (const b of top) {
    if (b.kind !== "raw") continue;
    const fm = /^@function\s+([\w-]+)\s*(?:\(([^)]*)\))?\s*\{([\s\S]*)\}$/
      .exec(b.source.trim());
    if (fm) scssFns.set(fm[1]!, { params: parseParams(fm[2] ?? ""), body: fm[3]! });
  }
  const noted = new Set<string>();
  const noteOnce = (construct: string, msg: string) => {
    if (noted.has(construct) ||
        losses.entries.some((e) => e.construct === construct)) return;
    noted.add(construct);
    losses.t1(construct, msg);
  };
  const fmtNum = (v: number) =>
    String(Math.round(v * 1e6) / 1e6);
  const evalArith = (text: string, allowDiv = false): string => {
    let out = text;
    const numRe = /(-?\d+(?:\.\d+)?)(px|em|rem|%|vh|vw|vmin|vmax|svw|svh|s|ms|deg|rad|fr|ch|ex|cm|mm|in|pt|pc)?\s*([+\-*\/])\s*(-?\d+(?:\.\d+)?)(px|em|rem|%|vh|vw|vmin|vmax|svw|svh|s|ms|deg|rad|fr|ch|ex|cm|mm|in|pt|pc)?/;
    for (let round = 0; round < 12; round++) {
      const m = numRe.exec(out);
      if (!m) break;
      // do not touch calc()/var() interiors or font shorthand slash:
      const before = out.slice(0, m.index);
      if (/(calc|var|min|max|clamp)\([^)]*$/.test(before)) break;
      const [whole, av, au, op, bv, bu] = m as unknown as
        [string, string, string | undefined, string, string, string | undefined];
      if (op === "/" && !allowDiv) break; // font/grid slash is a separator, not division
      if ((op === "+" || op === "-") && au && bu && au !== bu) {
        // incompatible units: bridge the whole value as calc() at caller
        return `calc(${out})`;
      }
      const a = parseFloat(av), b2 = parseFloat(bv);
      const v = op === "+" ? a + b2 : op === "-" ? a - b2
        : op === "*" ? a * b2 : b2 === 0 ? NaN : a / b2;
      if (!Number.isFinite(v)) break;
      const unit = op === "*" ? (au ?? bu ?? "") : (au ?? "");
      out = out.slice(0, m.index) + fmtNum(v) + unit +
        out.slice(m.index + whole.length);
      noteOnce("scss/arithmetic",
        "SCSS arithmetic evaluated at lift (compile-time semantics)");
    }
    return out.replace(/\(\s*(-?[\d.]+[a-z%]*)\s*\)/g, "$1");
  };
  const resolveVar = (name: string, bindings: Map<string, string>) =>
    bindings.get(name) ?? vars.get(name);
  const subst = (text: string, bindings: Map<string, string>): string => {
    let out = text.replace(/#\{([^{}]+)\}/g, (_w, expr: string) => {
      const inner = expr.trim().replace(/\$([\w-]+)/g,
        (w, name: string) => resolveVar(name, bindings) ?? w);
      noteOnce("scss/interpolation", "SCSS #{...} interpolation evaluated at lift");
      return evalArith(inner, true).replace(/^["']|["']$/g, "");
    });
    // user + sass:* function calls
    out = out.replace(/([\w-]+(?:\.[\w-]+)?)\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g,
      (whole, fname: string, argSrc: string) => {
        const args = splitScssArgs(argSrc).map((a) =>
          subst(a, bindings).replace(/\$([\w-]+)/g,
            (w, name: string) => resolveVar(name, bindings) ?? w));
        const userFn = scssFns.get(fname);
        if (userFn) {
          const local = new Map(bindings);
          userFn.params.forEach((param, idx) => {
            const named = args.find((a) => a.startsWith(`$${param.name}:`));
            const value = named ? named.slice(param.name.length + 2).trim()
              : args[idx] ?? param.def;
            if (value !== undefined) local.set(param.name, value);
          });
          let body = userFn.body;
          for (const lm of body.matchAll(/\$([\w-]+)\s*:\s*([^;]+);/g))
            local.set(lm[1]!, subst(lm[2]!.trim(), local));
          const ret = /@return\s+([^;]+?);?\s*$/.exec(body.trim()) ?? /@return\s+([^;]+);/.exec(body);
          if (!ret) {
            losses.t2("scss/function",
              `@function ${fname} has no simple @return to evaluate`);
            return whole;
          }
          noteOnce("scss/function",
            "same-file @function calls evaluated at lift; definitions dropped");
          return evalArith(subst(ret[1]!.trim(), local)
            .replace(/\$([\w-]+)/g,
              (w, name: string) => resolveVar(name, local) ?? w), true);
        }
        const num = (a: string) => parseFloat(a);
        const unitOf = (a: string) => /[a-z%]+$/i.exec(a.trim())?.[0] ?? "";
        switch (fname) {
          case "math.div":
            noteOnce("scss/builtin-function", "sass:math functions evaluated at lift");
            return args.length === 2 && num(args[1]!) !== 0
              ? fmtNum(num(args[0]!) / num(args[1]!)) + unitOf(args[0]!)
              : `calc(${args[0]} / ${args[1]})`;
          case "math.percentage":
            noteOnce("scss/builtin-function", "sass:math functions evaluated at lift");
            return fmtNum(num(args[0]!) * 100) + "%";
          case "math.round": case "math.ceil": case "math.floor":
          case "math.abs": {
            noteOnce("scss/builtin-function", "sass:math functions evaluated at lift");
            const f = fname === "math.round" ? Math.round
              : fname === "math.ceil" ? Math.ceil
              : fname === "math.floor" ? Math.floor : Math.abs;
            return fmtNum(f(num(args[0]!))) + unitOf(args[0]!);
          }
          case "math.min": case "math.max":
            return `${fname.slice(5)}(${args.join(", ")})`;
          case "string.unquote":
            return (args[0] ?? "").replace(/^["']|["']$/g, "");
          case "string.quote":
            return JSON.stringify((args[0] ?? "").replace(/^["']|["']$/g, ""));
          case "list.length": {
            const items = splitScssArgs((args[0] ?? "").replace(/^\(|\)$/g, ""));
            return String(items.filter(Boolean).length);
          }
          case "list.nth": {
            const items = splitScssArgs((args[0] ?? "").replace(/^\(|\)$/g, ""));
            return items[num(args[1]!) - 1] ?? whole;
          }
        }
        if (fname.includes(".")) {
          noteOnce("scss/builtin-function",
            `namespaced SCSS function ${fname}(...) kept verbatim; it may not be valid CSS`);
        }
        return whole;
      });
    out = out.replace(/\$([\w-]+)/g, (whole, name: string) =>
      bindings.get(name) ?? whole);
    // arithmetic with $var operands resolved from top-level vars
    if (/[\d%a-z)]\s*[+*]\s*[\d$(]/.test(out) ||
        /\d[a-z%]*\s+-\s+[\d$(]/.test(out) ||
        /\$[\w-]+\s*[+\-*]\s*[\d$(]/.test(out)) {
      const resolved = out.replace(/\$([\w-]+)/g,
        (w, name: string) => vars.get(name) ?? w);
      if (!resolved.includes("$")) out = evalArith(resolved);
      else out = evalArith(out);
    }
    return out;
  };
  const evalCond = (cond: string, bindings: Map<string, string>): boolean | null => {
    const c = cond.trim()
      .replace(/\$([\w-]+)/g, (_w, name: string) =>
        resolveVar(name, bindings) ?? "null");
    const orParts = c.split(/\s+or\s+/);
    if (orParts.length > 1) {
      const vals = orParts.map((x) => evalCond(x, bindings));
      return vals.some((v) => v === true) ? true
        : vals.every((v) => v === false) ? false : null;
    }
    const andParts = c.split(/\s+and\s+/);
    if (andParts.length > 1) {
      const vals = andParts.map((x) => evalCond(x, bindings));
      return vals.every((v) => v === true) ? true
        : vals.some((v) => v === false) ? false : null;
    }
    if (/^not\s+/.test(c)) {
      const v = evalCond(c.slice(4), bindings);
      return v === null ? null : !v;
    }
    const cmp = /^(.+?)\s*(==|!=|>=|<=|>|<)\s*(.+)$/.exec(c);
    if (cmp) {
      const norm = (x: string) => x.trim().replace(/^["']|["']$/g, "");
      const a = norm(cmp[1]!), b = norm(cmp[3]!);
      const na = parseFloat(a), nb = parseFloat(b);
      const numeric = !Number.isNaN(na) && !Number.isNaN(nb) &&
        /^-?[\d.]+[a-z%]*$/i.test(a) && /^-?[\d.]+[a-z%]*$/i.test(b);
      switch (cmp[2]) {
        case "==": return numeric ? na === nb : a === b;
        case "!=": return numeric ? na !== nb : a !== b;
        case ">": return numeric ? na > nb : null;
        case "<": return numeric ? na < nb : null;
        case ">=": return numeric ? na >= nb : null;
        case "<=": return numeric ? na <= nb : null;
      }
    }
    if (/^(true|1)$/.test(c)) return true;
    if (/^(false|null|0)$/.test(c)) return false;
    if (/^[\w-]+$/.test(c) || /^["']/.test(c)) return true;
    return null;
  };
  /** Lift a control-flow body with bindings substituted in source. */
  const liftScssBody = (body: string, bindings: Map<string, string>): DocBlock[] => {
    const substituted = body.replace(/\$([\w-]+)/g,
      (w, name: string) => bindings.get(name) ?? vars.get(name) ?? w);
    const wrapped = liftStylesheet(
      `__slop_wrap__ {${substituted}}`, "scss", losses);
    const holder = wrapped.find((b) => b.kind === "rule" &&
      b.selector === "__slop_wrap__");
    if (holder?.kind !== "rule") return wrapped;
    const out: DocBlock[] = [];
    if (holder.declarations.length)
      out.push({ kind: "rule", selector: "",
        declarations: holder.declarations });
    out.push(...(holder.children ?? []));
    out.push(...wrapped.filter((b) => b !== holder));
    return out;
  };

  const expandBlocks = (blocks: DocBlock[],
      bindings: Map<string, string>, content: DocBlock[]): DocBlock[] => {
    const out: DocBlock[] = [];
    for (let bi = 0; bi < blocks.length; bi++) {
      const b = blocks[bi]!;
      if (b.kind === "raw") {
        const rawSrc = b.source.trim();
        const ctrl = /^@(if|else\s+if|else|for|each|while|at-root)\b([^{]*)\{([\s\S]*)\}$/
          .exec(rawSrc);
        if (ctrl && ctrl[1]!.startsWith("if")) {
          // gather @else if / @else siblings
          const branches: { cond: string | null; body: string }[] =
            [{ cond: ctrl[2]!.trim(), body: ctrl[3]! }];
          while (bi + 1 < blocks.length) {
            const nxt = blocks[bi + 1]!;
            if (nxt.kind !== "raw") break;
            const em = /^@(else\s+if|else)\b([^{]*)\{([\s\S]*)\}$/
              .exec(nxt.source.trim());
            if (!em) break;
            branches.push({ cond: em[1]!.includes("if") ? em[2]!.trim() : null,
              body: em[3]! });
            bi++;
            if (em[1] === "else") break;
          }
          let decided = false;
          for (const br of branches) {
            const v = br.cond === null ? true : evalCond(br.cond, bindings);
            if (v === null) {
              losses.t2("scss/if",
                `@if condition "${br.cond}" cannot be evaluated at lift`);
              out.push(b);
              decided = true;
              break;
            }
            if (v) {
              noteOnce("scss/if", "@if/@else evaluated at lift from same-file variables");
              out.push(...expandBlocks(
                liftScssBody(br.body, bindings), bindings, content));
              decided = true;
              break;
            }
          }
          if (!decided)
            noteOnce("scss/if", "@if/@else evaluated at lift from same-file variables");
          continue;
        }
        if (ctrl && ctrl[1] === "for") {
          const fm = /^\$([\w-]+)\s+from\s+(-?\d+)\s+(through|to)\s+(-?\d+)$/
            .exec(ctrl[2]!.trim());
          if (!fm) {
            losses.t2("scss/for", `@for header "${ctrl[2]!.trim()}" is not a literal range`);
            out.push(b);
            continue;
          }
          const from = parseInt(fm[2]!, 10), to = parseInt(fm[4]!, 10);
          const step = from <= to ? 1 : -1;
          noteOnce("scss/for", "@for loop unrolled at lift");
          for (let v = from; fm[3] === "through" ? (step > 0 ? v <= to : v >= to)
              : (step > 0 ? v < to : v > to); v += step) {
            const local = new Map(bindings);
            local.set(fm[1]!, String(v));
            out.push(...expandBlocks(
              liftScssBody(ctrl[3]!, local), local, content));
            if (Math.abs(v - from) > 1000) {
              losses.t2("scss/for", "@for range too large to unroll (>1000)");
              break;
            }
          }
          continue;
        }
        if (ctrl && ctrl[1] === "each") {
          const em = /^\$([\w-]+)(?:\s*,\s*\$([\w-]+))?\s+in\s+([\s\S]+)$/
            .exec(ctrl[2]!.trim());
          if (!em) {
            losses.t2("scss/each", `@each header "${ctrl[2]!.trim()}" is not modelled`);
            out.push(b);
            continue;
          }
          let listSrc = em[3]!.trim()
            .replace(/\$([\w-]+)/g, (w, name: string) =>
              resolveVar(name, bindings) ?? w);
          noteOnce("scss/each", "@each loop unrolled at lift");
          if (em[2] && listSrc.startsWith("(") && listSrc.includes(":")) {
            // map iteration $k, $v in (a: 1, b: 2)
            for (const pair of splitScssArgs(listSrc.slice(1, -1))) {
              const kv = /^([^:]+):\s*([\s\S]+)$/.exec(pair);
              if (!kv) continue;
              const local = new Map(bindings);
              local.set(em[1]!, kv[1]!.trim());
              local.set(em[2]!, kv[2]!.trim());
              out.push(...expandBlocks(
                liftScssBody(ctrl[3]!, local), local, content));
            }
          } else {
            listSrc = listSrc.replace(/^\(|\)$/g, "");
            for (const item of splitScssArgs(listSrc)) {
              const local = new Map(bindings);
              local.set(em[1]!, item.trim());
              out.push(...expandBlocks(
                liftScssBody(ctrl[3]!, local), local, content));
            }
          }
          continue;
        }
        if (ctrl && ctrl[1] === "while") {
          const local = new Map([...vars, ...bindings]);
          noteOnce("scss/while", "@while loop unrolled at lift (bounded)");
          let guard = 0;
          while (evalCond(ctrl[2]!.trim(), local) === true && guard++ < 100) {
            // body may mutate $vars: $i: $i + 1; (applied after the body)
            const mutations: [string, string][] = [];
            const body = ctrl[3]!.replace(/\$([\w-]+)\s*:\s*([^;]+);/g,
              (_w, name: string, expr: string) => {
                mutations.push([name, expr]);
                return "";
              });
            out.push(...expandBlocks(
              liftScssBody(body, local), local, content));
            for (const [name, expr] of mutations) {
              const val = subst(expr.trim(), local)
                .replace(/\$([\w-]+)/g, (w2, n2: string) =>
                  resolveVar(n2, local) ?? w2);
              local.set(name, evalArith(val, true));
            }
          }
          if (guard >= 100)
            losses.t2("scss/while", "@while did not terminate within 100 iterations at lift");
          continue;
        }
        if (ctrl && ctrl[1] === "at-root") {
          noteOnce("scss/at-root", "@at-root content hoisted to top level");
          out.push(...expandBlocks(
            liftScssBody(ctrl[3]!, bindings), bindings, content));
          continue;
        }
        if (/^@(use|forward)\s+["']sass:/.test(rawSrc)) {
          noteOnce("scss/use", "@use/@forward of sass:* modules dropped after evaluating built-ins");
          continue;
        }
        if (/^@(debug|warn)\b/.test(rawSrc)) {
          noteOnce("scss/debug", "@debug/@warn dropped (compile-time output only)");
          continue;
        }
        if (/^@error\b/.test(rawSrc)) {
          losses.t2("scss/error", `@error would fail SCSS compilation: ${rawSrc.slice(0, 80)}`);
          continue;
        }
        if (/^@(mixin|function)\b/.test(rawSrc)) {
          noteOnce("scss/mixin",
            "@mixin/@function definitions are not preserved; same-file uses are expanded/evaluated");
          continue;
        }
        const inc = /^@include\s+([\w-]+)\s*(?:\(([^)]*)\))?\s*;?$/
          .exec(b.source.trim());
        if (inc && mixins.has(inc[1]!)) {
          const mixin = mixins.get(inc[1]!)!;
          const args = (inc[2] ?? "").split(",").map((x) => x.trim())
            .filter(Boolean);
          const local = new Map(bindings);
          mixin.params.forEach((param, idx) => {
            const named = args.find((a) =>
              a.startsWith(`$${param.name}:`));
            const value = named
              ? named.slice(param.name.length + 2).trim()
              : args[idx] && !/^\$[\w-]+:/.test(args[idx]!)
                ? args[idx] : param.def;
            if (value !== undefined) local.set(param.name, subst(value, bindings));
          });
          losses.t1("scss/include",
            `@include ${inc[1]} expanded from same-file @mixin`);
          out.push(...expandBlocks(mixin.body, local, content));
          continue;
        }
        if (/^@content\s*;?$/.test(b.source.trim())) {
          out.push(...content);
          continue;
        }
        out.push(b);
        continue;
      }
      if (b.kind === "rule") {
        const inc = /^@include\s+([\w-]+)\s*(?:\(([^)]*)\))?$/
          .exec(b.selector.trim());
        if (inc && mixins.has(inc[1]!)) {
          const mixin = mixins.get(inc[1]!)!;
          const args = (inc[2] ?? "").split(",").map((x) => x.trim())
            .filter(Boolean);
          const local = new Map(bindings);
          mixin.params.forEach((param, idx) => {
            const value = args[idx] ?? param.def;
            if (value !== undefined) local.set(param.name, subst(value, bindings));
          });
          losses.t1("scss/include",
            `@include ${inc[1]} expanded from same-file @mixin`);
          out.push(...expandBlocks(mixin.body, local,
            expandBlocks(b.children ?? [], bindings, content)));
          continue;
        }
        const expandedChildren = b.children
          ? expandBlocks(b.children, bindings, content) : undefined;
        const hoisted = (expandedChildren ?? [])
          .filter((c) => c.kind === "rule" && c.selector === "")
          .flatMap((c) => c.kind === "rule" ? c.declarations : []);
        const keptChildren = (expandedChildren ?? [])
          .filter((c) => !(c.kind === "rule" && c.selector === ""));
        out.push({ ...b,
          selector: subst(b.selector, bindings),
          declarations: [...hoisted, ...b.declarations.map((d) => ({
            prop: d.prop, value: subst(d.value, bindings) }))],
          children: keptChildren.length ? keptChildren : undefined });
        continue;
      }
      out.push(b);
    }
    return out;
  };
  const usedMixins = new Set<string>();
  const scanIncludes = (blocks: DocBlock[]) => {
    for (const b of blocks) {
      if (b.kind === "raw") {
        const inc = /^@include\s+([\w-]+)/.exec(b.source.trim());
        if (inc) usedMixins.add(inc[1]!);
      }
      if (b.kind === "rule") {
        const inc = /^@include\s+([\w-]+)/.exec(b.selector.trim());
        if (inc) usedMixins.add(inc[1]!);
        if (b.children) scanIncludes(b.children);
      }
    }
  };
  scanIncludes(top);
  let expanded = expandBlocks(top, new Map(), []);
  if ([...usedMixins].some((name) => mixins.has(name)) &&
      !losses.entries.some((e) => e.construct === "scss/mixin"))
    losses.t1("scss/mixin",
      "@mixin definitions expanded at @include sites and dropped");
  // @extend of a simple same-file selector: copy declarations
  const ruleBySelector = new Map<string, Extract<DocBlock, { kind: "rule" }>>();
  for (const b of expanded)
    if (b.kind === "rule" && !b.selector.includes(","))
      ruleBySelector.set(b.selector.trim(), b);
  const applyExtend = (blocks: DocBlock[]): DocBlock[] => blocks.map((b) => {
    if (b.kind !== "rule") return b;
    const children: DocBlock[] = [];
    let declarations = [...b.declarations];
    for (const child of b.children ?? []) {
      const ext = child.kind === "raw"
        ? /^@extend\s+([^;]+);?$/.exec(child.source.trim()) : null;
      const target = ext ? ruleBySelector.get(ext[1]!.trim()) : undefined;
      if (ext && target) {
        losses.t1("scss/extend",
          `@extend ${ext[1]!.trim()} bridged by copying its declarations`);
        declarations = [...target.declarations, ...declarations];
      } else children.push(child);
    }
    return { ...b, declarations,
      children: children.length ? applyExtend(children) : undefined };
  });
  expanded = applyExtend(expanded);
  const dropPlaceholders = (blocks: DocBlock[]): DocBlock[] =>
    blocks.filter((b) => {
      if (b.kind === "rule" && /^%[\w-]+$/.test(b.selector.trim())) {
        noteOnce("scss/placeholder",
          "placeholder %selector rules emit only via @extend; definition dropped");
        return false;
      }
      return true;
    }).map((b) => b.kind === "rule" && b.children
      ? { ...b, children: dropPlaceholders(b.children) } : b);
  expanded = dropPlaceholders(expanded);
  return expanded;
}

function emitStylesheet(blocksIn: DocBlock[], lang: "css" | "scss",
    losses: Losses): string {
  const c = ctx(lang, losses, blocksIn);
  // data -> rules; prose -> comment + T1; meta -> comment + T1 (or native-ish)
  const blocks: DocBlock[] = [];
  for (const b of blocksIn) {
    if (b.kind === "data") {
      losses.t1(`${lang}/data`, `data value bridged as stylesheet rules in ${lang}`);
      blocks.push(...dataToRules(b.value, losses, lang));
    } else if (b.kind === "meta") {
      losses.t1(`${lang}/meta`, `metadata kept in a comment in ${lang}`);
      blocks.push(metaCommentBlock(b.entries));
    } else if (b.kind === "rule" || b.kind === "var" || b.kind === "comment" ||
               b.kind === "raw") {
      blocks.push(b);
    } else if (b.kind === "element" && b.tag === "style") {
      const code = b.blocks.find((x) => x.kind === "code");
      blocks.push(...liftStylesheet(code?.kind === "code" ? code.text : "", "css", losses));
    } else {
      losses.t1(`${lang}/prose`,
        `${b.kind} block has no ${lang} form; kept as a comment`);
      blocks.push({ kind: "comment", text: blockPlainText(b) });
    }
  }
  const vars = new Map<string, string>();
  for (const b of blocks) if (b.kind === "var") vars.set(b.name, b.value);
  let substituted = false;
  const value = (v: string): string => {
    if (lang !== "css") return v;
    return v.replace(/\$([\w-]+)/g, (_m, name: string) => {
      substituted = true;
      return `var(--${name})`;
    });
  };
  const splitSelectors = (sel: string): string[] => {
    const out: string[] = [];
    let depth = 0, cur = "";
    for (const ch of sel) {
      if ("([".includes(ch)) depth++;
      if (")]".includes(ch)) depth--;
      if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
      cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };
  const combineSelectors = (parent: string, child: string): string =>
    splitSelectors(parent).flatMap((par) =>
      splitSelectors(child).map((ch) =>
        ch.includes("&") ? ch.replace(/&/g, par) : `${par} ${ch}`))
      .join(", ");
  const renderRule = (b: Extract<DocBlock, { kind: "rule" }>,
      parentSelector: string | null, indent: number): string[] => {
    const pad = "  ".repeat(indent);
    if (b.statement) return [`${pad}${b.selector};`];
    const isAtRule = b.selector.startsWith("@");
    if (lang === "css" && parentSelector && !isAtRule) {
      // flatten nesting (handled by caller for style rules)
    }
    const lines: string[] = [];
    const declLines = b.declarations.map((d) => `${pad}  ${d.prop}: ${value(d.value)};`);
    if (lang === "scss" || isAtRule || !b.children?.length) {
      lines.push(`${pad}${b.selector} {`);
      if (lang === "css" && isAtRule && parentSelector && declLines.length) {
        losses.t1("css/nesting",
          `declarations under ${b.selector} wrapped in ${parentSelector}`);
        lines.push(`${pad}  ${parentSelector} {`,
          ...b.declarations.map((d) => `${pad}    ${d.prop}: ${value(d.value)};`),
          `${pad}  }`);
      } else lines.push(...declLines);
      for (const child of b.children ?? []) {
        if (lang === "css" && isAtRule && parentSelector &&
            child.kind === "rule" && !child.selector.startsWith("@")) {
          const combined = combineSelectors(parentSelector, child.selector);
          losses.t1("css/nesting",
            `nested rule ${child.selector} flattened to ${combined}`);
          lines.push(...renderRule({ ...child, selector: combined },
            null, indent + 1));
        } else lines.push(...renderBlock(child,
          isAtRule ? parentSelector : b.selector, indent + 1));
      }
      lines.push(`${pad}}`);
      return lines;
    }
    // CSS: own declarations in one rule, nested rules flattened after
    if (declLines.length || !b.children?.length)
      lines.push(`${pad}${b.selector} {`, ...declLines, `${pad}}`);
    for (const child of b.children ?? []) {
      if (child.kind === "rule" && !child.selector.startsWith("@")) {
        const combined = combineSelectors(b.selector, child.selector);
        losses.t1("css/nesting", `nested rule ${child.selector} flattened to ${combined}`);
        lines.push(...renderRule({ ...child, selector: combined }, null, indent));
      } else lines.push(...renderBlock(child, b.selector, indent));
    }
    return lines;
  };
  const renderBlock = (b: DocBlock, parentSelector: string | null,
      indent: number): string[] => {
    const pad = "  ".repeat(indent);
    switch (b.kind) {
      case "var":
        if (lang === "scss") return [`${pad}$${b.name}: ${b.value};`];
        losses.t1("css/var", `SCSS variable $${b.name} bridged as CSS custom property --${b.name}`);
        return [`${pad}:root {`, `${pad}  --${b.name}: ${b.value};`, `${pad}}`];
      case "rule": return renderRule(b, parentSelector, indent);
      case "comment":
        return [`${pad}/* ${b.text.replace(/\*\//g, "* /").replace(/\n/g, `\n${pad}   `)} */`];
      case "raw": {
        const v = rawVerbatim(b.lang, b.source, lang, losses);
        return [v ?? `${pad}/* slop T2 raw ${b.lang}: ${b.source.replace(/\*\//g, "* /")} */`];
      }
      default:
        losses.t1(`${lang}/prose`, `${b.kind} block kept as a comment in ${lang}`);
        return [`${pad}/* ${blockPlainText(b).replace(/\*\//g, "* /")} */`];
    }
  };
  void c;
  const out = blocks.flatMap((b) => renderBlock(b, null, 0));
  if (substituted)
    losses.t1("css/var", "SCSS $variable references bridged as var(--name)");
  return out.join("\n") + "\n";
}

function dataToRules(value: DocData, losses: Losses, lang: string): DocBlock[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    losses.t1(`${lang}/data`, "non-object data kept as a comment in stylesheet");
    return [{ kind: "comment", text: JSON.stringify(value) }];
  }
  const blocks: DocBlock[] = [];
  for (const [key, v] of Object.entries(value)) {
    if (key.startsWith("$") && typeof v === "string") {
      blocks.push({ kind: "var", name: key.slice(1), value: v });
      continue;
    }
    if (key.startsWith("@") && typeof v === "string") {
      blocks.push({ kind: "rule", selector: v ? `${key} ${v}` : key,
        declarations: [], statement: true });
      continue;
    }
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const declarations: { prop: string; value: string }[] = [];
      const children: DocBlock[] = [];
      for (const [prop, val] of Object.entries(v)) {
        if (val && typeof val === "object")
          children.push(...dataToRules({ [prop]: val }, losses, lang));
        else declarations.push({ prop, value: String(val) });
      }
      blocks.push({ kind: "rule", selector: key, declarations,
        children: children.length ? children : undefined });
    } else {
      losses.t1(`${lang}/data`, `data entry ${key} kept as a comment in stylesheet`);
      blocks.push({ kind: "comment", text: `${key}: ${JSON.stringify(v)}` });
    }
  }
  return blocks;
}

// ------------------------------------------------------------------ presets
function mergeAdjacentMeta(blocks: DocBlock[]): DocBlock[] {
  const out: DocBlock[] = [];
  for (const b of blocks) {
    const prev = out[out.length - 1];
    if (b.kind === "meta" && prev?.kind === "meta")
      prev.entries = { ...prev.entries, ...b.entries };
    else out.push(b.kind === "meta" ? { ...b, entries: { ...b.entries } } : b);
  }
  return out;
}

type MarkupPreset = {
  id: string; name: string; extensions: string[];
  lift(source: string, losses: Losses): DocBlock[];
  emit(blocks: DocBlock[], losses: Losses): string;
};

function defineMarkup(p: MarkupPreset) {
  return definePreset({
    schema: "slop.preset/1",
    id: p.id, name: p.name, extensions: p.extensions,
    semantics: MARKUP_SEMANTICS,
    lift(source) {
      const losses = new Losses();
      const blocks = mergeAdjacentMeta(p.lift(source, losses));
      return { module: { decls: docDecls(blocks) }, losses };
    },
    emit(module) {
      const losses = new Losses();
      const lang = p.id.replace("lang/", "");
      const blocks = moduleBlocks(module, lang, losses);
      return { code: p.emit(blocks, losses), losses };
    },
  });
}

defineMarkup({ id: "lang/markdown", name: "Markdown", extensions: ["md", "markdown"],
  lift: liftMarkdown, emit: emitMarkdown });
defineMarkup({ id: "lang/html", name: "HTML", extensions: ["html", "htm"],
  lift: liftHtml, emit: emitHtml });
defineMarkup({ id: "lang/latex", name: "LaTeX", extensions: ["tex", "latex"],
  lift: liftLatex, emit: emitLatex });
defineMarkup({ id: "lang/typst", name: "Typst", extensions: ["typ"],
  lift: liftTypst, emit: emitTypst });
defineMarkup({ id: "lang/rst", name: "reStructuredText", extensions: ["rst"],
  lift: liftRst, emit: emitRst });
defineMarkup({ id: "lang/asciidoc", name: "AsciiDoc", extensions: ["adoc", "asciidoc"],
  lift: liftAsciiDoc, emit: emitAsciiDoc });
defineMarkup({ id: "lang/org", name: "Org-mode", extensions: ["org"],
  lift: liftOrg, emit: emitOrg });
defineMarkup({ id: "lang/xml", name: "XML", extensions: ["xml"],
  lift: liftXml, emit: emitXml });
defineMarkup({ id: "lang/css", name: "CSS", extensions: ["css"],
  lift: (s, l) => liftStylesheet(s, "css", l),
  emit: (b, l) => emitStylesheet(b, "css", l) });
defineMarkup({ id: "lang/scss", name: "SCSS", extensions: ["scss"],
  lift: (s, l) => liftStylesheet(s, "scss", l),
  emit: (b, l) => emitStylesheet(b, "scss", l) });
/** Scan JSON text for what JSON.parse silently loses: integers beyond
 * float53 precision and duplicate object keys (last wins). */
function scanJsonLosses(src: string, losses: Losses) {
  let i = 0;
  const stack: (Set<string> | null)[] = [];
  const readString = (): string => {
    let out = "";
    i++; // opening quote
    while (i < src.length && src[i] !== '"') {
      if (src[i] === "\\") {
        const n = src[i + 1];
        if (n === "u") {
          out += String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16));
          i += 6;
        } else { out += n ?? ""; i += 2; }
      } else out += src[i++];
    }
    i++; // closing quote
    return out;
  };
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"') {
      const str = readString();
      // a string followed by ':' inside an object is a key
      let j = i;
      while (j < src.length && /\s/.test(src[j]!)) j++;
      const top = stack[stack.length - 1];
      if (src[j] === ":" && top) {
        if (top.has(str))
          losses.t1("json/duplicate-key",
            `duplicate key ${JSON.stringify(str)}; last value wins`);
        top.add(str);
      }
      continue;
    }
    if (c === "{") { stack.push(new Set()); i++; continue; }
    if (c === "[") { stack.push(null); i++; continue; }
    if (c === "}" || c === "]") { stack.pop(); i++; continue; }
    if (/[-0-9]/.test(c)) {
      const m = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(src.slice(i));
      if (m) {
        const lit = m[0];
        if (/^-?\d+$/.test(lit) &&
            Math.abs(Number(lit)) > Number.MAX_SAFE_INTEGER)
          losses.t1("json/bigint",
            `integer ${lit} exceeds float53 precision; value may round`);
        i += lit.length;
        continue;
      }
    }
    i++;
  }
}
defineMarkup({ id: "lang/json", name: "JSON", extensions: ["json"],
  lift: (s, l) => {
    let value: DocData;
    try { value = JSON.parse(s) as DocData; }
    catch (e) { throw new Error(`invalid JSON: ${(e as Error).message}`); }
    scanJsonLosses(s, l);
    return dataToBlocks(value);
  },
  emit: (b, l) => JSON.stringify(blocksToData(b, "json", l), null, 2) + "\n" });
defineMarkup({ id: "lang/yaml", name: "YAML", extensions: ["yaml", "yml"],
  lift: (s, l) => dataToBlocks(parseYaml(s, l)),
  emit: (b, l) => emitYaml(blocksToData(b, "yaml", l)) });
defineMarkup({ id: "lang/toml", name: "TOML", extensions: ["toml"],
  lift: (s, l) => dataToBlocks(parseToml(s, l)),
  emit: (b, l) => emitToml(blocksToData(b, "toml", l), l) });
